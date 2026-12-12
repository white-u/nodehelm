#!/usr/bin/env python3
"""The hub side of quick-deploy.sh, sent over SSH and run as root; nothing is installed.

The first quick deploy keeps a restore point: the program that was running and a
copy of its database. Later deploys keep that point until the hub runs something
else (an official update), when the next deploy takes a new one. Every switch is
the packaged upgrade. If the additional checks fail, try to restore the original program.
"""
import contextlib
import importlib.util
import os
import pathlib
import re
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from types import SimpleNamespace

UNIT = 'node-manager-hub.service'
BINARY = pathlib.Path('/opt/node-manager-hub/monitor-hub')
LIFECYCLE = pathlib.Path('/opt/node-manager-hub/tools/hub-lifecycle.py')
DATABASE = pathlib.Path('/var/lib/node-manager-hub/hub.db')
BACKUPS = pathlib.Path('/var/backups/node-manager-hub')
INSTALL_LOCK = pathlib.Path('/run/node-manager-hub-install.lock')
INSTALL_JOURNAL = pathlib.Path('/opt/.node-manager-hub-install.json')
POINT = pathlib.Path('/var/lib/node-manager-hub-quick')
STATE = POINT / 'state.json'


def load_lifecycle():
    spec = importlib.util.spec_from_file_location('hub_lifecycle', LIFECYCLE)
    lifecycle = importlib.util.module_from_spec(spec)
    sys.path.insert(0, str(LIFECYCLE.parent))
    try:
        spec.loader.exec_module(lifecycle)
    finally:
        sys.path.pop(0)
    return lifecycle


@contextlib.contextmanager
def maintenance(lifecycle):
    with lifecycle.exclusive_lock(INSTALL_LOCK):
        if lifecycle.exists(INSTALL_JOURNAL):
            raise ValueError('安装仍有待恢复记录，请先使用安装器 --resume')
        args = SimpleNamespace(unit=UNIT, binary=BINARY, db=DATABASE, backups=BACKUPS,
                               health=lifecycle.default_health(UNIT, 'upgrade'))
        hub = lifecycle.Hub(args)
        lifecycle.trusted_parents(hub.workspace)
        for directory in (hub.workspace, lifecycle.STATE, hub.state):
            directory.mkdir(mode=0o700, exist_ok=True)
            lifecycle.private_dir(directory)
        with lifecycle.exclusive_lock(hub.state / 'lock'):
            if lifecycle.exists(hub.journal):
                raise ValueError('上次后台操作中断，请先运行 sudo nodehelm-hub 继续')
            yield hub


def state(lifecycle):
    if lifecycle.exists(POINT):
        lifecycle.private_dir(POINT)
        if lifecycle.exists(POINT / 'replaced'):
            raise ValueError(f'发现旧版快速回退留下的 {POINT / "replaced"}，请先核实其中的程序和数据库')
    return lifecycle.load_json(STATE) if lifecycle.exists(STATE) else None


def point_files(record, lifecycle):
    if record.get('data_restore_pending'):
        raise ValueError('上次连同数据换回已进入最终确认，恢复点不能重复使用。'
                         '请核实后台和数据后用 --finish 清除恢复点')
    if 'backup' in record:
        if not re.fullmatch(r'backup-[a-z0-9_]+', record['backup']):
            raise ValueError('快速恢复点记录中的备份路径无效')
        directory = POINT / record['backup']
        # verify_backup has already hashed every file against this manifest.
        manifest = lifecycle.verify_backup(directory)
        if manifest['unit'] != UNIT:
            raise ValueError('快速恢复点不属于当前后台服务')
        digest = manifest['files']['monitor-hub']
    else:
        # Earlier restore points have no manifest, only a program digest.
        directory = POINT
        binary = directory / 'monitor-hub'
        lifecycle.regular(binary, private=True)
        digest = lifecycle.sha256(binary)
    if digest != record['baseline']:
        raise ValueError('恢复点程序摘要校验失败')
    return directory


def check(health, timeout=60):
    """Check the API, both pages and the two Agent download architectures."""
    base = health.removesuffix('/api/me')
    deadline = time.monotonic() + timeout
    problem = '后台未响应'
    paths = (
        ('/api/me', (200, 401), None), ('/admin/', (200,), None), ('/', (200,), None),
        ('/agent/x86_64', (200,), 62), ('/agent/aarch64', (200,), 183),
    )
    while time.monotonic() < deadline:
        problem = None
        for path, want, machine in paths:
            try:
                with urllib.request.urlopen(base + path, timeout=10) as reply:
                    status, body = reply.status, reply.read(20) if machine else b''
            except urllib.error.HTTPError as error:
                with error:
                    status, body = error.code, b''
            except OSError as error:
                status, body = None, str(error)
            if status not in want:
                problem = f'{path} 返回 {status if status is not None else body}'
                break
            if machine and (not body.startswith(b'\x7fELF') or body[18:20] != machine.to_bytes(2, 'little')):
                problem = f'{path} 返回的 Agent 架构不符'
                break
        if problem is None:
            return None
        time.sleep(3)
    return problem


def switch(candidate, checksum, hub):
    hub.upgrade(SimpleNamespace(candidate=candidate, sha256=checksum))


def take_point(current, lifecycle, previous):
    if shutil.disk_usage(POINT.parent).free < 3 * DATABASE.stat().st_size + BINARY.stat().st_size:
        raise SystemExit('磁盘空间不足以保留恢复点')
    POINT.mkdir(mode=0o700, exist_ok=True)
    lifecycle.sync(POINT.parent)
    backup = lifecycle.snapshot(POINT, BINARY, DATABASE, UNIT)
    try:
        lifecycle.ensure_idle(backup / 'hub.db')
    except Exception:
        shutil.rmtree(backup)
        lifecycle.sync(POINT)
        raise
    record = {'baseline': current, 'deployed': None, 'taken': time.strftime('%Y-%m-%d %H:%M:%S'),
              'backup': backup.name}
    lifecycle.write_json(STATE, record)
    if previous is not None and previous != POINT:
        shutil.rmtree(previous)
        lifecycle.sync(POINT)
    print(f'已保留恢复点（{record["taken"]}，原程序 {current[:12]}）')
    return record


def deploy(candidate, lifecycle, hub):
    hub.info()
    problem = check(hub.health, 10)
    if problem:
        raise SystemExit(f'更新前后台已不正常（{problem}），未更新')
    current = lifecycle.sha256(BINARY)
    record = state(lifecycle)
    previous = point_files(record, lifecycle) if record else None
    if record is None or current not in (record['baseline'], record['deployed'], record.get('pending')):
        record = take_point(current, lifecycle, previous)
    elif current == record.get('pending'):
        record['deployed'] = current
    # A process can die after the official switch returns and before
    # saving the result. Keep its target recognizable as a test build.
    record['pending'] = lifecycle.sha256(candidate)
    lifecycle.write_json(STATE, record)
    switch(candidate, record['pending'], hub)
    record['deployed'] = record.pop('pending')
    lifecycle.write_json(STATE, record)
    problem = check(hub.health)
    if problem:
        print(f'更新后检查失败（{problem}），尝试换回恢复点的程序', file=sys.stderr)
        revert(False, lifecycle, hub)
        raise SystemExit(1)
    print('检查通过：接口、管理页、公开页、Agent 下载')


def revert(data, lifecycle, hub):
    record = state(lifecycle)
    if record is None:
        raise SystemExit('没有恢复点')
    point = point_files(record, lifecycle)
    if data:
        revert_data(point, record, lifecycle, hub)
    elif lifecycle.sha256(BINARY) == record['baseline']:
        print('已是恢复点的程序')
    else:
        switch(point / 'monitor-hub', record['baseline'], hub)
    if not data and (problem := check(hub.health)):
        raise SystemExit(f'换回后检查失败（{problem}）；可加 --data 连同数据换回')
    finish(lifecycle, report=False)
    print('已换回恢复点' + ('（含数据）' if data else '') + '，恢复点已删除')


def revert_data(point, record, lifecycle, hub):
    """Use the same service guard and journal as the packaged upgrade."""
    db_meta = lifecycle.regular(DATABASE)
    bin_meta = lifecycle.regular(BINARY)
    if bin_meta.st_uid != 0:
        raise ValueError('后台程序须归 root 所有')
    if hub.info().get('ActiveState') != 'active':
        raise ValueError('后台未运行')
    lifecycle.ensure_idle(DATABASE)
    with tempfile.TemporaryDirectory(prefix='candidate-', dir=hub.workspace) as name:
        stage = pathlib.Path(name)
        lifecycle.copy_db(point / 'hub.db', stage / 'hub.db')
        lifecycle.ensure_idle(stage / 'hub.db')
        key = point / 'hub.db.management.key'
        lifecycle.check_key(stage / 'hub.db', key)
        if lifecycle.exists(key):
            lifecycle.replace_file(stage / key.name, source=key)
        lifecycle.replace_file(stage / 'monitor-hub', source=point / 'monitor-hub', mode=0o700)
        if lifecycle.sha256(stage / 'monitor-hub') != record['baseline']:
            raise ValueError('恢复点程序在准备期间发生变化')
        protocol = subprocess.run((str(stage / 'monitor-hub'), '--lifecycle-protocol'),
                                  capture_output=True, stdin=subprocess.DEVNULL, timeout=15)
        if protocol.returncode or protocol.stdout.strip() != b'node-manager-hub-lifecycle-v1':
            raise ValueError('恢复点程序不支持维护切换协议')
        lifecycle.gate(stage / 'hub.db', True)
        lifecycle.sync(stage / 'hub.db')
        try:
            hub.pause(True)
            lifecycle.ensure_idle(DATABASE)
            old = lifecycle.snapshot(hub.workspace, BINARY, DATABASE, UNIT)
            operation = {'identity': hub.identity(), 'phase': 'switching', 'backup': old.name,
                         'db_owner': [db_meta.st_uid, db_meta.st_gid],
                         'binary_owner': [bin_meta.st_uid, bin_meta.st_gid],
                         'binary_mode': stat.S_IMODE(bin_meta.st_mode),
                         'before_binary': lifecycle.sha256(old / 'monitor-hub'),
                         'after_binary': record['baseline']}
            lifecycle.write_json(hub.journal, operation)
            hub.check_stopped()
            hub.install(stage, True, operation)
            lifecycle.remove(hub.blocked)
            hub.start()
            if problem := check(hub.health):
                raise ValueError(problem)
        except Exception as error:
            if lifecycle.exists(hub.journal):
                try:
                    hub.recover(lifecycle.load_json(hub.journal))
                except Exception as recovery_error:
                    raise ValueError(f'连同数据换回失败（{error}），恢复未完成（{recovery_error}）。'
                                     '请运行 sudo nodehelm-hub 继续') from recovery_error
                raise ValueError(f'连同数据换回失败（{error}），已恢复换回前的程序和数据') from error
            raise
        # From ready onward, the restored database may accept writes. If the
        # process is interrupted before removing the point, never replay it.
        record['data_restore_pending'] = True
        lifecycle.write_json(STATE, record)
        operation['phase'] = 'ready'
        lifecycle.write_json(hub.journal, operation)
        lifecycle.gate(DATABASE, False)
        lifecycle.remove(hub.journal)
        hub.discard(operation)


def status(lifecycle):
    record = state(lifecycle)
    if record is None:
        print('没有恢复点')
        return
    current = lifecycle.sha256(BINARY)
    if current == record['baseline']:
        running = '恢复点的程序'
    elif current in (record['deployed'], record.get('pending')):
        running = '测试构建'
    else:
        running = '其他程序'
    print(f'恢复点：{record["taken"]}；当前运行：{running}')
    if record.get('data_restore_pending'):
        print('连同数据换回已进入最终确认；请核实后台和数据后用 --finish 清除')


def finish(lifecycle, report=True):
    state(lifecycle)
    if POINT.exists():
        shutil.rmtree(POINT)
        lifecycle.sync(POINT.parent)
    if report:
        print('恢复点已删除')


def main():
    if os.geteuid() != 0 or not pathlib.Path('/run/systemd/system').is_dir():
        raise SystemExit('请在 Linux systemd 后台主机上使用 root 执行')
    if len(sys.argv) < 2:
        raise SystemExit('缺少快速部署命令')
    os.umask(0o077)
    sys.dont_write_bytecode = True
    command, args = sys.argv[1], sys.argv[2:]
    candidate = pathlib.Path(args[0]) if command == 'deploy' and len(args) == 1 else None
    try:
        lifecycle = load_lifecycle()
        with maintenance(lifecycle) as hub:
            if candidate is not None:
                deploy(candidate, lifecycle, hub)
            elif command == 'revert' and args in ([], ['--data']):
                revert(bool(args), lifecycle, hub)
            elif command == 'status' and not args:
                status(lifecycle)
            elif command == 'finish' and not args:
                finish(lifecycle)
            else:
                raise ValueError(f'不支持的快速部署命令或参数：{command}')
    finally:
        # Only the directory quick-deploy.sh made with mktemp for the upload.
        if (candidate is not None and candidate.name == 'monitor-hub'
                and candidate.parent.parent == pathlib.Path('/tmp')
                and re.fullmatch(r'tmp\.[a-zA-Z0-9]+', candidate.parent.name)):
            try:
                directory = candidate.parent.lstat()
                if stat.S_ISDIR(directory.st_mode) and directory.st_uid == 0 and not directory.st_mode & 0o077:
                    candidate.unlink(missing_ok=True)
                    candidate.parent.rmdir()
            except OSError as error:
                print(f'未能清理上传临时目录（{error}）', file=sys.stderr)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, sqlite3.Error, subprocess.SubprocessError) as error:
        print(f'快速部署未完成（{error}）', file=sys.stderr)
        sys.exit(1)
