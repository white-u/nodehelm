#!/usr/bin/env python3
"""Optional outbound-only manager. Root authority is deliberately separate from monitor-agent."""
import argparse
from contextlib import ExitStack, nullcontext
import functools
import hashlib
import http.client
import io
import json
import os
import pathlib
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.parse
from core_driver import command
import modules
from modules import request
from protocol import PROTOCOL, Rejected
from storage import read, write, remove, private_directory

ROOT = pathlib.Path('/var/lib/node-manager')

def base_url(value):
    u = urllib.parse.urlsplit(value)
    if u.scheme != 'https' or not u.hostname or u.username or u.password or u.query or u.fragment or u.path not in ('', '/'):
        raise Rejected('后台地址须为 HTTPS 根地址')
    return value.rstrip('/')


def files_digest(directory, names):
    lines = ''.join(f'{name} {hashlib.sha256((directory / name).read_bytes()).hexdigest()}\n' for name in sorted(names))
    return hashlib.sha256(lines.encode()).hexdigest()


@functools.lru_cache(maxsize=1)
def component_digest():
    # What actually runs. Files change only through an upgrade, which restarts this process.
    try:
        names = read(ROOT / 'component-manifest.json')
        return files_digest(pathlib.Path(__file__).resolve().parent, names) if names else ''
    except OSError:
        return ''


@functools.lru_cache(maxsize=1)
def tls():
    return ssl.create_default_context()


# One kept-alive connection for the poll loop: a new TLS handshake every five
# seconds cost about fifteen times the CPU of the request itself. http.client
# follows no redirect and reads no proxy variable, as this channel requires.
_connection = {}


def exchange(binding, path, payload):
    base = base_url(binding['server'])
    server = urllib.parse.urlsplit(base)
    target = (server.hostname, server.port or 443)
    route = '/api/management-agent/v1/' + path
    body = json.dumps(payload).encode()
    if path == 'poll' and len(body) > 512 * 1024:
        # Optional display data must never crowd out the receipt or counters.
        pm = payload['snapshot'].get('modules', {}).get('pm', {})
        for usage in pm.get('usage', {}).values():
            usage.pop('ip_info', None)
        body = json.dumps(payload).encode()
    headers = {'User-Agent': 'NodeManager/1', 'Content-Type': 'application/json', 'Authorization':'Bearer ' + binding['credential'], 'X-Node-Manager-Protocol':str(PROTOCOL), 'X-Node-Manager-Component':component_digest()}
    headers['X-Node-Manager-Linked-Delete'] = '1'
    headers['X-Node-Manager-Unmetered-Delete'] = '1'
    for attempt in (0, 1):
        reused = _connection.get('target') == target
        if not reused:
            close_connection()
            _connection.update(target=target, conn=http.client.HTTPSConnection(*target, timeout=20, context=tls()))
        conn = _connection['conn']
        try:
            conn.request('POST', route, body, headers)
            response = conn.getresponse()
            data = response.read(256 * 1024 + 1)
            if len(data) > 256 * 1024:
                close_connection()
                raise Rejected('后台响应过大')
        except (http.client.RemoteDisconnected, BrokenPipeError, ConnectionResetError) as error:
            close_connection()
            # A kept-alive connection the hub or a proxy closed while idle; the
            # same exchange on a fresh one is what the next round would send.
            if reused and attempt == 0:
                continue
            raise urllib.error.URLError(error) from None
        except (OSError, http.client.HTTPException) as error:
            close_connection()
            raise urllib.error.URLError(error) from None
        if 300 <= response.status < 400:
            close_connection()
            raise Rejected('管理地址发生跳转，请核实反向代理')
        if response.status >= 400:
            raise urllib.error.HTTPError(base + route, response.status, response.reason, response.headers, io.BytesIO(data))
        return json.loads(data)


def close_connection():
    conn = _connection.pop('conn', None)
    _connection.pop('target', None)
    if conn is not None:
        conn.close()


def confirm_connection(binding):
    confirmation = read(ROOT / 'connection-request.json')
    if confirmation is not None:
        expected = {'server': binding['server'], 'node': binding['node'],
                    'credential_sha256': hashlib.sha256(binding['credential'].encode()).hexdigest()}
        nonce = confirmation.get('nonce') if isinstance(confirmation, dict) else None
        if (not isinstance(nonce, str) or len(nonce) != 32 or any(c not in '0123456789abcdef' for c in nonce)
                or confirmation != {**expected, 'nonce': nonce}):
            raise Rejected('安装确认记录与当前绑定不一致')
        if read(ROOT / 'connection-confirmed.json') != confirmation:
            write(ROOT / 'connection-confirmed.json', confirmation)


def execute_task(controller, task, *, before_apply=None):
    req = task['request']
    # A completed receipt wins over transport expiry: only a new request expires.
    receipt = read(controller.receipts / (req['id'] + '.json')) if isinstance(req.get('id'), str) and len(req['id']) == 32 and all(c in '0123456789abcdef' for c in req['id']) else None
    if receipt is None and not controller.journal.exists() and task['expires'] <= time.time():
        return {'id': req['id'], 'status': 'expired', 'message': '操作已过期，未执行'}
    try:
        return controller.execute(req, before_apply=before_apply) if before_apply is not None else controller.execute(req)
    except Rejected as error:
        write(controller.root / 'last-error.json', {'id': req.get('id', ''), 'stage': 'prepare', 'reason': str(error)})
        return {'id': req.get('id', ''), 'status': 'rejected', 'code': error.code, 'message': '请求被拒绝，请刷新并检查本机配置'}


def business_access(controllers, prospective=None):
    pm = controllers.get('pm')
    protect = getattr(pm.driver, 'protect_business', None) if pm is not None else None
    return protect(prospective) if protect is not None else nullcontext()


def execute_module_task(controllers, task, *, allow_unmetered_delete=False):
    raw = task['request']
    try:
        req = request(raw)
    except Rejected:
        # Use the same expiry and rejection handling as local validation.
        if not isinstance(raw, dict):
            raise
        name = raw.get('module', 'snell')
        controller = controllers.get(name) if isinstance(name, str) else None
        return execute_task(controller or controllers['snell'], task)
    name = req.get('module', 'snell')
    controller = controllers.get(name)
    if controller is None:
        return reject_module(controllers['snell'], req, 'unsupported_module', '后台请求了不支持的模块')
    if (controller.receipts / (req['id'] + '.json')).exists() or controller.journal.exists() or task['expires'] <= time.time():
        return execute_task(controller, task)
    port, action = req['payload'].get('port'), req['action']
    related = {module: other.snapshot() for module, other in controllers.items() if module != name}
    owners = {module for module, state in related.items() if any(r['port'] == port for r in state['resources'])}
    blocked = {module for module, state in related.items() if state['blocked']}
    if blocked:
        pm = related.get('pm', {})
        provinces = pm.get('access_provinces')
        isolated_delete = (allow_unmetered_delete and blocked == {'pm'} and action == 'delete'
                           and name in ('snell', 'sb', 'fw')
                           and 'pm_revision' not in req['payload'] and 'pm' not in owners
                           and pm.get('access_only') is True and isinstance(provinces, list)
                           and (not provinces or pm.get('access_ready') is True))
        if not isolated_delete or controller.snapshot()['blocked']:
            return reject_module(controller, req, 'config_changed', '模块有未恢复状态')
    if name == 'pm' and action == 'apply':
        # A rule already in place stays editable while its service is down.
        ruled = any(r['port'] == port for r in read(controller.state, {}).get('resources', ()))
        if not owners or not (ruled or any(related[module]['runtime'].get(str(port)) == 'active' for module in owners)):
            return reject_module(controllers[name], req, 'pm_port', 'PM 只允许管理受管业务端口，新规则需业务正在运行')
    if name != 'pm' and action == 'apply' and owners - {'pm'}:
        return reject_module(controllers[name], req, 'port_in_use', '监听端口已被其他模块保留')
    if name != 'pm' and action == 'apply' and 'pm' in owners:
        if not any(r['port'] == port for r in read(controller.state, {}).get('resources', ())):
            return reject_module(controller, req, 'pm_dependency', '请先清理该端口遗留的 PM 规则')
    target = req['payload'].get('new_port')
    if target is not None:
        if 'pm' in owners:
            return reject_module(controller, req, 'pm_dependency', '请先删除该端口的流量统计规则，再修改监听端口')
        if any(r['port'] == target for state in related.values() for r in state['resources']):
            return reject_module(controller, req, 'port_in_use', '监听端口已被其他模块保留')
    if name != 'pm' and action in ('delete', 'core_uninstall'):
        if action == 'delete':
            confirmed = req['payload'].get('pm_revision')
            if 'pm' in owners and not confirmed:
                return reject_module(controller, req, 'pm_dependency', '请确认关联 PM 规则后再删除')
            if confirmed and ('pm' not in owners or confirmed != related['pm']['revision']):
                return reject_module(controller, req, 'revision_changed', '关联 PM 规则已变化，请刷新')
        if action == 'core_uninstall':
            other_ports = {r['port'] for module, state in related.items() if module != 'pm'
                           for r in state['resources']}
            if any(rule['port'] not in other_ports for rule in related.get('pm', {}).get('resources', [])):
                return reject_module(controller, req, 'pm_dependency', '存在无法关联到其他业务的 PM 规则，请先核实')
    try:
        if name == 'pm':
            if action == 'configure' and req['payload']['access_provinces']:
                controller.driver.prepare_access_data()
            return execute_task(controller, task)
        if action not in ('apply', 'delete'):
            return execute_task(controller, task)
        prospective = (name, {**req['payload'], 'port': target or port}) if action == 'apply' else None
        with business_access(controllers, prospective) as reserve:
            return execute_task(controller, task, before_apply=reserve)
    except Rejected as error:
        return reject_module(controller, req, error.code, str(error))


def reject_module(controller, req, code, message):
    write(controller.root / 'last-error.json', {'id': req['id'], 'stage': 'prepare', 'reason': message})
    return {'id': req['id'], 'status': 'rejected', 'code': code, 'message': message}


def recover_idle(receipt_path):
    from install import SERVICE, check_agent_unit, ctl, lock

    if receipt_path.exists() and read(receipt_path) is None:
        try:
            with lock(ROOT / 'agent.lock'):
                if receipt_path.exists() and read(receipt_path) is None:
                    remove(receipt_path)
        except ValueError as error:
            print(f'暂未清理旧空回执：{error}', file=sys.stderr, flush=True)
    if read(ROOT / 'binding.json'):
        info = check_agent_unit()
        if info['LoadState'] == 'loaded' and info.get('ActiveState') != 'active':
            ctl('start', SERVICE)
    return {'status': 'idle', 'message': '没有待恢复操作'}


def stop_owned_agent():
    from install import SERVICE, check_agent_unit, ctl

    try:
        info = check_agent_unit()
        if info['LoadState'] == 'not-found':
            if info.get('FragmentPath') != '' or info.get('DropInPaths') != '':
                raise ValueError('检测到同名管理服务或额外配置，拒绝解绑')
        else:
            ctl('stop', SERVICE)
    except ValueError as error:
        raise Rejected(str(error)) from None


def revocation():
    """None once the Hub explicitly revoked this binding, else why that is unknown."""
    binding = read(ROOT / 'binding.json')
    if not binding:
        return '缺少可核实的原绑定或不支持此卸载范围'
    try:
        # Read-only: never poll here, since polling can claim work.
        exchange(binding, 'maintenance', {'action': 'status', 'token': '0' * 64})
        return '后台仍接受原绑定'
    except urllib.error.HTTPError as error:
        with error:
            if error.code == 401 and (error.headers or {}).get('X-Node-Manager-Binding') == 'revoked':
                return None
            return f'后台未明确确认撤权（HTTP {error.code}）'
    except (urllib.error.URLError, OSError, ValueError) as error:
        return f'绑定状态探测失败（{type(error).__name__}）'


def unlink_check():
    """The local uninstall record, once nothing in it still needs the current binding."""
    from install import present
    from lifecycle import ACTIVE, JOB, RECOVERY

    job = read(ROOT / JOB)
    if present(RECOVERY):
        raise Rejected('节点卸载尚未完成，禁止清除身份；请从后台继续生命周期操作')
    if job and job.get('status') in ACTIVE:
        # A Hub that gave up on this node can never continue the job.
        if job.get('local') or revocation() is not None:
            raise Rejected('节点卸载尚未完成，禁止清除身份；请从后台继续生命周期操作')
    elif job and job.get('status') == 'succeeded' and job.get('confirmed') is not True:
        reason = '缺少可核实的原绑定或不支持此卸载范围' if job.get('scope') == 'all' else revocation()
        if reason is not None:
            raise Rejected(f'卸载回执尚未得到后台确认，请恢复连接后重试；{reason}')
    return job


def release(snapshot, replacement=None):
    """Drops the current binding, or swaps in `replacement`, with the poller stopped."""
    from install import lock, write_json
    from lifecycle import ACTIVE, JOB

    unlink_check()
    stop_owned_agent()
    with lock(ROOT / 'agent.lock'):
        # The poller may have advanced after the first check, before it stopped.
        job = unlink_check()
        if snapshot()['blocked']:
            raise Rejected('仍有未恢复操作或配置漂移，禁止重新绑定；请先运行 nodehelm')
        # Terminal transport state belongs to the old binding. Preserve module
        # receipts and audit history, but never send this job to a new identity.
        if job and (job.get('status') == 'succeeded' or job.get('status') in ACTIVE):
            remove(ROOT / JOB)
        remove(ROOT / 'pending-result.json')
        if replacement:
            write_json(ROOT / 'binding.json', replacement)
        else:
            remove(ROOT / 'binding.json')
        remove(ROOT / 'enrollment.json')


class NeedsCode(Rejected):
    pass


def same_hub(binding, server):
    """Whether `server` is the Hub holding this binding, proven before the credential goes there."""
    import hmac
    import secrets
    from install import request

    nonce = secrets.token_hex(32)
    try:
        reply = json.loads(request(server, '/api/management-agent/v1/identify', {'node': binding['node'], 'nonce': nonce}))
    except urllib.error.HTTPError as error:
        with error:
            return False
    except (urllib.error.URLError, OSError) as error:
        raise Rejected(f'无法连接 {server}（{type(error).__name__}）') from None
    key = hashlib.sha256(binding['credential'].encode()).hexdigest().encode()
    expected = hmac.new(key, f"nodehelm-identify\n{binding['node']}\n{nonce}\n{server.lower()}".encode(),
                        hashlib.sha256).hexdigest()
    return isinstance(reply, dict) and isinstance(reply.get('proof'), str) and hmac.compare_digest(reply['proof'], expected)


MONITOR_ENV = pathlib.Path('/opt/monitor/agent.env')


def move_monitor(old, new):
    """Points the monitor agent that reported to the old address at the new one."""
    from install import owned_file, write_file

    if not MONITOR_ENV.exists():
        return
    lines = owned_file(MONITOR_ENV, private=True).read_text().splitlines()
    moved = [f'MONITOR_SERVER={new}' if line.startswith('MONITOR_SERVER=')
             and line.removeprefix('MONITOR_SERVER=').rstrip('/').lower() == old.lower() else line for line in lines]
    if moved != lines:
        write_file(MONITOR_ENV, ('\n'.join(moved) + '\n').encode())
        command('systemctl', 'try-restart', 'monitor-agent.service')


def rebind(snapshot, server):
    import re
    import install
    from lifecycle import ACTIVE, JOB, RECOVERY

    server = base_url(server).lower()
    binding = read(ROOT / 'binding.json')
    if not binding:
        raise Rejected('尚未绑定，请使用后台生成的接入命令')
    failure = '已换绑，但首次上报未确认；请检查后台与日志后重试'
    if same_hub(binding, server):
        job = read(ROOT / JOB)
        if install.present(RECOVERY) or (job and job.get('status') in ACTIVE):
            raise Rejected('节点卸载尚未完成，请先完成卸载')
        if server != binding['server']:
            stop_owned_agent()
            with install.lock(ROOT / 'agent.lock'):
                install.write_json(ROOT / 'binding.json', {**binding, 'server': server})
        install.start_confirmed(failure)
        print(f'已换绑到 {server}')
        try:
            move_monitor(binding['server'], server)
        except (OSError, ValueError, Rejected) as error:
            print(f'监控 Agent 地址未更新：{error}', file=sys.stderr)
        return
    text = '' if sys.stdin.isatty() else sys.stdin.read(4096).strip()
    enrollment = json.loads(text).get('enrollment') if text else None
    if not enrollment:
        raise NeedsCode('需要接入码')
    if not isinstance(enrollment, str) or not re.fullmatch('[0-9a-f]{64}', enrollment):
        raise Rejected('接入码无效')
    # Checked before the code is spent, and again once the poller has stopped.
    unlink_check()
    release(snapshot, install.register(server, enrollment))
    install.start_confirmed(failure)
    print(f'已换绑到 {server}')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=['run', 'recover', 'status', 'unlink', 'rebind', 'uninstall', 'refresh'])
    parser.add_argument('--server')
    args = parser.parse_args()
    if (args.action == 'rebind') != (args.server is not None):
        parser.error('--server 只用于 rebind，且 rebind 必须提供')
    if os.geteuid() != 0:
        raise Rejected('管理组件需要 root 权限')
    # The unit's UMask=0077, also from a shell: files created here are checked as private later.
    os.umask(0o077)
    from install import LIFECYCLE_LOCK, PURGE_JOURNAL, lock, present

    try:
        if args.action == 'uninstall':
            from lifecycle import RECOVERY, await_local_cleanup
            if present(RECOVERY) and read(RECOVERY / 'state.json', {}).get('local'):
                return await_local_cleanup()
        with ExitStack() as locks:
            # refresh runs on behalf of install.py, which already holds this lock.
            if args.action not in ('run', 'refresh'):
                locks.enter_context(lock(LIFECYCLE_LOCK))
            if present(PURGE_JOURNAL):
                raise Rejected('组件清理尚未完成，请使用相同安装器重试 uninstall --purge')
            if args.action in ('recover', 'unlink', 'rebind', 'uninstall'):
                # A local uninstall takes this one step by step, as a Hub-driven one does.
                if args.action != 'uninstall':
                    locks.enter_context(lock(private_directory(ROOT) / 'lifecycle.lock'))
                if (ROOT / 'component-recovery.json').exists():
                    raise Rejected('有未完成的组件升级，再运行 nodehelm 完成')
            if args.action == 'run':
                locks.enter_context(lock(ROOT / 'agent.lock'))
                if present(PURGE_JOURNAL):
                    raise Rejected('组件清理尚未完成，请使用相同安装器重试 uninstall --purge')
            run_action(args.action, args)
        if args.action == 'uninstall':
            # The cleanup executor waits on the lifecycle lock released just above.
            await_local_cleanup()
    except Rejected:
        raise
    except ValueError as error:
        raise Rejected(str(error)) from None


def run_action(action, args=None):
    if action == 'run' and read(ROOT / 'component-recovery.json', {}).get('phase') == 'switching':
        raise Rejected('组件文件正在切换，暂停轮询直至升级恢复')
    controllers = modules.controllers(ROOT)
    controller = controllers['snell']
    if action == 'refresh':
        with ExitStack() as rollback:
            for module, current in controllers.items():
                if module == 'pm':
                    current.refresh()
                else:
                    with business_access(controllers):
                        current.refresh(rollback=rollback)
            rollback.pop_all()
        # An upgrade runs the old installer, which reaches the new code only here.
        from install import place_command
        try:
            place_command()
        except (OSError, ValueError) as error:
            print(f'未安装 nodehelm 命令：{error}', file=sys.stderr)
        return
    def snapshot(*, include_access=False, include_ip_info=False):
        state = controller.snapshot()
        state['modules'] = {name:c.snapshot() for name,c in controllers.items() if name != 'snell'}
        pm_state = state['modules'].get('pm', {})
        if state['blocked'] or any(m['blocked'] for name, m in state['modules'].items() if name != 'pm'):
            pm_state.pop('access_only', None)
        if not include_ip_info:
            for usage in pm_state.get('usage', {}).values():
                usage.pop('ip_info', None)
        if not include_access:
            # Older Hubs strictly validate snapshots. The independent cleanup
            # worker also uses this baseline shape across Hub rollbacks.
            for key in ('access_only', 'provinces', 'access_provinces', 'access_ready'):
                pm_state.pop(key, None)
        state['blocked'] = state['blocked'] or any(v['blocked'] for v in state['modules'].values())
        return state
    if action == 'status':
        state = snapshot(include_access=True, include_ip_info=True)
        for current in [state, *state['modules'].values()]:
            for item in current['resources']:
                for key in ('psk', 'uuid', 'private_key'): item.pop(key, None)
        state['last_error'] = {name:read(c.root / 'last-error.json') for name,c in controllers.items()}
        print(json.dumps(state, ensure_ascii=False)); return
    if action == 'recover':
        pm = controllers['pm']
        if read(pm.journal, {}).get('local'):
            # The PM writer lock serializes local recovery. No Hub task owns
            # the local operation, so leave the poller and its receipt alone.
            print(json.dumps(pm.recover(), ensure_ascii=False))
            return
        receipt_path = ROOT / 'pending-result.json'
        lifecycle_job = read(ROOT / 'lifecycle-job.json')
        current = lifecycle_job.get('current') if lifecycle_job else None
        if current and any(c.journal.exists() for c in controllers.values()):
            command('systemctl', 'stop', 'node-manager-agent.service')
            owner = controllers.get(current['module'])
            pending = [c for c in controllers.values() if c.journal.exists()]
            if len(pending) != 1 or owner not in pending or read(owner.journal).get('id') != current['id']:
                raise Rejected('恢复事务不属于当前生命周期步骤，请保留现场')
            with business_access(controllers) if owner is not pm else nullcontext():
                result = owner.recover()
            if result['status'] == 'succeeded':
                lifecycle_job.update(index=lifecycle_job['index'] + 1, current=None)
            lifecycle_job.update(status='paused', message='lifecycle_recovery')
            write(ROOT / 'lifecycle-job.json', lifecycle_job)
            print(json.dumps(result, ensure_ascii=False))
            if result['status'] != 'recovery_failed': command('systemctl', 'start', 'node-manager-agent.service')
            return
        if not any(c.journal.exists() for c in controllers.values()):
            print(json.dumps(recover_idle(receipt_path), ensure_ascii=False))
            return
        # Stop the poller before selecting the module because its operation
        # can complete and a different task can arrive during this command.
        command('systemctl', 'stop', 'node-manager-agent.service')
        pending = [c for c in controllers.values() if c.journal.exists()]
        if len(pending) > 1: raise Rejected('多个模块有未恢复操作，请保留现场检查')
        owner = pending[0] if pending else controller
        with business_access(controllers) if owner is not pm else nullcontext():
            result = owner.recover()
        if result.get('id'):
            write(receipt_path, result)
        print(json.dumps(result, ensure_ascii=False))
        if result['status'] != 'recovery_failed': command('systemctl', 'start', 'node-manager-agent.service')
        return
    if action == 'unlink':
        release(snapshot)
        print('本机已解绑；业务服务和监控保留。旧后台若离线，请恢复后撤销原绑定。')
        return
    if action == 'rebind':
        return rebind(snapshot, args.server)
    if action == 'uninstall':
        from lifecycle import local_uninstall
        return local_uninstall(controllers, execute_module_task, snapshot, read(ROOT / 'binding.json'),
                               revocation, stop_owned_agent)
    binding = read(ROOT / 'binding.json')
    if not binding: raise Rejected('尚未绑定，请运行安装命令')
    from lifecycle import Lifecycle
    lifecycle = Lifecycle(controllers, execute_module_task, snapshot, binding, ROOT)
    # Never automatically erase an unresolved journal on boot.
    upkept = 0
    access_snapshots = ip_info_snapshots = False
    while True:
        executed = False
        if time.monotonic() - upkept >= 60 and not lifecycle.active():
            upkept = time.monotonic()
            # Driver upkeep, such as restarting SB TLS instances on a renewed certificate.
            for name, current in controllers.items():
                if not hasattr(current.driver, 'upkeep'): continue
                try:
                    with business_access(controllers) if name != 'pm' else nullcontext():
                        current.upkeep()
                # Outside the poll's own handler: nothing here may stop the poller.
                except (OSError, Rejected, subprocess.TimeoutExpired, KeyError, ValueError) as error:
                    print(f'{name} 定时检查失败：{error}', file=sys.stderr, flush=True)
        try:
            receipt_path = ROOT / 'pending-result.json'
            pending = read(receipt_path)
            payload = {'snapshot': snapshot(include_access=access_snapshots, include_ip_info=ip_info_snapshots),
                       'result': pending}
            lifecycle_result = lifecycle.receipt()
            if lifecycle_result:
                payload['lifecycle_result'] = lifecycle_result
            reply = exchange(binding, 'poll', payload)
            access_snapshots = reply.get('pm_access_supported') is True
            ip_info_snapshots = reply.get('pm_ip_info_supported') is True
            lifecycle.acknowledge(reply.get('lifecycle_ack'))
            confirm_connection(binding)
            if receipt_path.exists():
                remove(receipt_path)
            if reply.get('lifecycle'):
                lifecycle.advance(reply['lifecycle'])
            elif reply.get('task') and lifecycle.active():
                raise Rejected('生命周期卸载尚未完成，拒绝普通操作')
            elif reply.get('task'):
                result = execute_module_task(controllers, reply['task'], allow_unmetered_delete=True)
                write(ROOT / 'pending-result.json', result)
                # The Hub sends a failed recovery again until it is resolved on the node.
                executed = result['status'] != 'recovery_failed'
        except urllib.error.HTTPError as error:
            headers = error.headers or {}
            if error.code == 422 and (
                    (ip_info_snapshots and headers.get('X-Node-Manager-Pm-Ip-Info') != '1')
                    or (access_snapshots and headers.get('X-Node-Manager-Pm-Access') != '1')):
                # A Hub rolled back in place may have rejected the extended
                # snapshot. Retry in baseline format with the same pending receipt.
                access_snapshots = ip_info_snapshots = False
                error.close()
                continue
            if error.code == 409:
                # Nothing was exchanged, so pending results survive until both sides match.
                print('管理组件与后台协议不一致，暂停任务；请升级管理组件或后台。', file=sys.stderr, flush=True)
                time.sleep(5)
                continue
            print(f'后台拒绝管理请求（HTTP {error.code}）；检查绑定是否撤销、接口版本及反向代理；403 还需检查 CDN 是否拦截机器请求。', file=sys.stderr, flush=True)
        except urllib.error.URLError as error:
            print(f'HTTPS 连接失败（{type(error.reason).__name__}）；检查证书、DNS 和后台可达性。', file=sys.stderr, flush=True)
        except (OSError, ValueError, KeyError) as error:
            print(f'本地状态或响应异常（{type(error).__name__}）；保留操作记录，请运行 nodehelm logs 检查。', file=sys.stderr, flush=True)
        # A finished task is reported at once with the state after it: the page
        # waits on that result. Lifecycle steps keep the interval, as a step can
        # be waiting on the Hub without doing anything.
        if not executed:
            time.sleep(5)

if __name__ == '__main__':
    try: main()
    except (Rejected, OSError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(3 if isinstance(error, NeedsCode) else 1)
