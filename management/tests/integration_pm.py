"""Run only as root in a fresh network namespace: unshare -n python3 integration_pm.py."""
import datetime as dt
import os
import pathlib
import socket
import subprocess
import sys
import tempfile
from unittest.mock import Mock, patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from modules import SPECS
from protocol import Rejected, revision
import pm
from pm import Driver, LEGACY_TABLE, TABLE, batch, entries, nft, plan, teardown
from pm_access import TABLE as ACCESS_TABLE
from storage import read, remove, write


def ip(*args, pid=None):
    prefix = ['nsenter', '-t', str(pid), '-n'] if pid else []
    subprocess.run([*prefix, 'ip', *args], check=True)


def task(controller, action, payload, number):
    state = read(controller.state, {'installed': False, 'resources': []})
    return controller.execute(dict(id=f'{number:032x}', module='pm', action=action,
                                   payload=payload, revision=revision(state)))


def main():
    if os.stat('/proc/self/ns/net').st_ino == os.stat('/proc/1/ns/net').st_ino:
        raise SystemExit('Refusing to run outside a separate network namespace')
    if any(row.get('table') for row in entries('list', 'tables')):
        raise SystemExit('Refusing to run outside a clean network namespace')
    port = 23456
    peer = subprocess.Popen(['unshare', '-n', sys.executable, '-u', '-c', """
import socket, sys
print('ready')
for line in sys.stdin:
    size, host = line.split()
    with socket.socket(socket.AF_INET6 if ':' in host else socket.AF_INET, socket.SOCK_DGRAM) as client:
        client.settimeout(1)
        client.sendto(b'x' * int(size), (host, 23456))
        try: print(client.recv(1024).decode())
        except socket.timeout: print('timeout')
"""], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        assert peer.stdout.readline().strip() == 'ready'
        ip('link', 'set', 'lo', 'up')
        ip('link', 'add', 'pm-host', 'type', 'veth', 'peer', 'name', 'pm-peer')
        ip('link', 'set', 'pm-peer', 'netns', str(peer.pid))
        ip('addr', 'add', '192.0.2.1/24', 'dev', 'pm-host')
        ip('addr', 'add', '2001:db8::1/64', 'dev', 'pm-host', 'nodad')
        ip('link', 'set', 'pm-host', 'up')
        ip('addr', 'add', '192.0.2.2/24', 'dev', 'pm-peer', pid=peer.pid)
        ip('addr', 'add', '2001:db8::2/64', 'dev', 'pm-peer', 'nodad', pid=peer.pid)
        ip('link', 'set', 'pm-peer', 'up', pid=peer.pid)
        nft('add', 'table', 'inet', 'port_monitor')
        nft('add', 'counter', 'inet', 'port_monitor', 'original')
        legacy = entries('list', 'table', 'inet', 'port_monitor')[1:]
        with tempfile.TemporaryDirectory() as temporary, socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as server, \
                socket.socket(socket.AF_INET6, socket.SOCK_DGRAM) as server6:
            root = pathlib.Path(temporary)
            units = root / 'units'
            units.mkdir()
            driver = Driver(root / 'pm', units)
            controller = pm.PMController(root / 'pm', driver, SPECS['pm'])
            server.bind(('192.0.2.1', port))
            server.settimeout(0.3)
            server6.bind(('2001:db8::1', port))
            server6.settimeout(0.3)

            def traffic(size, blocked=False, reply_blocked=False, ipv6=False):
                receiver = server6 if ipv6 else server
                peer.stdin.write(f'{size} {"2001:db8::1" if ipv6 else "192.0.2.1"}\n')
                peer.stdin.flush()
                try:
                    data, address = receiver.recvfrom(2048)
                    assert not blocked and len(data) == size
                    try:
                        receiver.sendto(b'ok', address)
                    except PermissionError:
                        assert reply_blocked, 'unexpected egress policy rejection'
                except socket.timeout:
                    assert blocked
                assert peer.stdout.readline().strip() == ('timeout' if blocked or reply_blocked else 'ok')

            def unit_info(name):
                path = units / name
                return {'LoadState': 'loaded' if path.exists() else 'not-found',
                        'FragmentPath': str(path) if path.exists() else '', 'DropInPaths': '', 'ActiveState': 'inactive'}

            def unit_states():
                return {name: {**unit_info(name), 'UnitFileState': 'enabled'} for name in ('node-manager-pm.service', 'node-manager-pm.timer')}

            with patch('pm.command', return_value=Mock(returncode=0)), patch.object(driver, 'timer_active', return_value=True), patch.object(driver, 'unit_info', side_effect=unit_info), \
                    patch.object(driver, 'unit_states', side_effect=unit_states):
                assert task(controller, 'install', {}, 1)['status'] == 'succeeded'
                # An active listener without an individual meter still uses
                # the node's managed-port access policy, including after boot.
                v4_access = {'provinces': ['广东省'], 'source': [],
                             'ranges': {'v4': ['192.0.2.2'], 'v6': ['2001:db8::3']}}
                v6_access = {'provinces': ['浙江省'], 'source': [],
                             'ranges': {'v4': ['192.0.2.3'], 'v6': ['2001:db8::2']}}
                # Shadowsocks accepts native UDP over both families.
                sb = root / 'sb'
                sb.mkdir(mode=0o700)
                write(sb / 'state.json', {'resources': [{'port': port, 'protocol': 'ss2022'}]})
                with patch.object(driver, 'compile_access', return_value=v4_access):
                    assert task(controller, 'configure', {'access_provinces': ['广东省']}, 100)['status'] == 'succeeded'
                assert read(controller.state)['resources'] == []
                dependency = units / f'node-manager-sb-{port}.service.d' / pm.PM_ACCESS_DROPIN
                assert dependency.read_text() == pm.PM_ACCESS_DEPENDENCY
                traffic(40)
                traffic(40, blocked=True, ipv6=True)
                nft('delete', 'table', *ACCESS_TABLE.split())
                driver.access_boot()
                traffic(40, blocked=True, ipv6=True)
                write(driver.access_plan, {**v4_access, 'ranges': {'v4': ['bad-range'], 'v6': []}})
                nft('delete', 'table', *ACCESS_TABLE.split())
                try:
                    driver.access_boot()
                    raise AssertionError('corrupt boot policy was reported as usable')
                except Rejected as error:
                    assert error.code == 'pm_access'
                traffic(40, blocked=True)
                traffic(40, blocked=True, ipv6=True)
                write(driver.access_plan, v4_access)
                driver.access_boot()
                traffic(40)
                with patch.object(driver, 'compile_access', return_value=v6_access):
                    assert task(controller, 'configure', {'access_provinces': ['浙江省']}, 101)['status'] == 'succeeded'
                traffic(40, blocked=True)
                traffic(40, ipv6=True)
                # An interrupted disable keeps the startup dependency and
                # still restores the old access plan on the next boot.
                write(controller.journal, {'phase': 'prepared', 'backup': {'access_before': v6_access}})
                driver.set_access(None, keep_dependencies=True)
                assert dependency.exists()
                driver.access_boot()
                traffic(40, blocked=True)
                assert read(driver.access_plan) == v6_access
                remove(controller.journal)
                assert task(controller, 'configure', {'access_provinces': []}, 102)['status'] == 'succeeded'
                assert not dependency.exists()
                traffic(40)
                traffic(40, ipv6=True)
                (sb / 'state.json').unlink()
                print('PASS isolated PM access: unmetered listener, IPv4/IPv6 decisions, boot restore and fallback, disable', flush=True)
                rule = dict(port=port, name='Test', quota_gb=0, quota_mode='in_out',
                            reset_day=0, expiry_date='', egress_mbps=0)
                assert task(controller, 'apply', rule, 2)['status'] == 'succeeded'
                traffic(100)
                initial = driver.inspect()['values'][str(port)]
                assert initial['rx'] >= 100 and initial['tx'] > 0, initial
                assert task(controller, 'apply', {**rule, 'name': 'Renamed'}, 3)['status'] == 'succeeded'
                assert driver.inspect()['values'][str(port)] == initial

                # Blocking with the kernel: limit 1 alarms at 4, so the 5th address to come
                # online (the peer) is dropped from its own table, before the PM counters.
                clock = Mock(time=Mock(side_effect=range(1000, 10 ** 6, 60)))

                def minutes(rule, *rounds):
                    write(controller.state, {**read(controller.state), 'resources': [rule]})
                    with patch.object(pm, 'time', clock), patch('pm.reality_probes', return_value={}):
                        for hosts in rounds:
                            ss = ''.join(f'0 0 192.0.2.1:{port} {host}:40000\n' for host in hosts)
                            with patch('pm.connections', return_value=ss):
                                driver.watch_ips(read(controller.state))

                others = [f'198.51.100.{n}' for n in range(1, 5)]
                limit = {'max_ips': 1, 'cooldown_min': 30, 'whitelist': [], 'block': True}
                blocking = {**rule, 'name': 'Renamed', 'ip_limit': limit}
                assert task(controller, 'apply', blocking, 30)['status'] == 'succeeded'
                minutes(read(controller.state)['resources'][0], others, others, others + ['192.0.2.2'], others + ['192.0.2.2'])
                assert driver.blocked() == {('192.0.2.2', str(port))}, driver.blocked()

                # Simulate an older rule chain and preserve its external
                # block while migrating three forms of loopback addresses.
                block_table = pm.BLOCK_TABLE.split()
                guard = next(row['rule'] for row in entries('list', 'table', *block_table)
                             if row.get('rule', {}).get('expr') == pm.BLOCK_LOOPBACK_EXPR)
                nft('delete', 'rule', *block_table, 'input', 'handle', str(guard['handle']))
                nft('-f', '-', script=f'add element {pm.BLOCK_TABLE} v4 '
                    f'{{ 127.0.0.1 . {port} timeout 30m, 192.0.2.1 . {port} timeout 30m }}\n'
                    f'add element {pm.BLOCK_TABLE} v6 '
                    f'{{ ::1 . {port} timeout 30m, ::ffff:127.0.0.3 . {port} timeout 30m }}\n')
                minutes(read(controller.state)['resources'][0], others, others)
                assert driver.blocked(inspect_loopback=True) == ({('192.0.2.1', str(port)),
                                                                    ('192.0.2.2', str(port))}, True)
                # A local packet routed through lo may use the node's public
                # address. The kernel exemption covers it even with a set hit.
                with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as local:
                    local.sendto(b'local', ('192.0.2.1', port))
                    assert server.recvfrom(2048)[0] == b'local'
                nft('-f', '-', script=f'delete element {pm.BLOCK_TABLE} v4 {{ 192.0.2.1 . {port} }}\n')

                before = driver.inspect()['values'][str(port)]
                traffic(100, blocked=True)
                assert driver.inspect()['values'][str(port)] == before, 'blocked traffic is not metered'
                driver.sample(driver.inspect(), read(driver.checkpoint))  # the PM table is unchanged

                # Deletion releases both families immediately, even if an
                # identical blocking policy is recreated before the timer runs.
                other_port = port + 1
                assert task(controller, 'apply', {**blocking, 'port': other_port}, 35)['status'] == 'succeeded'
                nft('-f', '-', script=f'add element {pm.BLOCK_TABLE} v6 '
                    f'{{ 2001:db8::2 . {port} timeout 30m, 2001:db8::2 . {other_port} timeout 30m }}\n')
                recent = read(driver.ip_watch)
                recent['ports'][str(other_port)] = recent['ports'][str(port)].copy()
                write(driver.ip_watch, recent)
                traffic(100, blocked=True, ipv6=True)
                assert task(controller, 'delete', {'port': port}, 36)['status'] == 'succeeded'
                assert driver.blocked() == {('2001:db8::2', str(other_port))}
                assert read(driver.ip_watch)['ports'] == {str(other_port): recent['ports'][str(other_port)]}
                assert task(controller, 'apply', blocking, 37)['status'] == 'succeeded'
                assert str(port) not in read(driver.ip_watch)['ports']
                traffic(100)
                traffic(100, ipv6=True)
                assert task(controller, 'delete', {'port': other_port}, 38)['status'] == 'succeeded'
                minutes(blocking, others, others, others + ['192.0.2.2'], others + ['192.0.2.2'])
                assert driver.blocked() == {('192.0.2.2', str(port))}

                listed = {**blocking, 'ip_limit': {**limit, 'whitelist': ['192.0.2.2']}}
                assert task(controller, 'apply', listed, 31)['status'] == 'succeeded'
                minutes(read(controller.state)['resources'][0], others + ['192.0.2.2'])
                assert driver.blocked() == set(), 'a whitelisted address is let go at once'
                traffic(100)
                assert task(controller, 'apply', blocking, 32)['status'] == 'succeeded'
                minutes(read(controller.state)['resources'][0], others + ['192.0.2.2'], others + ['192.0.2.2'])
                assert driver.blocked() == {('192.0.2.2', str(port))}, driver.blocked()
                raised = {**blocking, 'ip_limit': {**limit, 'max_ips': 2}}
                assert task(controller, 'apply', raised, 33)['status'] == 'succeeded'
                minutes(read(controller.state)['resources'][0], others + ['192.0.2.2'])
                assert driver.blocked() == set(), 'a raised limit lets the port go at once'
                assert task(controller, 'apply', {**rule, 'name': 'Renamed'}, 34)['status'] == 'succeeded'
                minutes(read(controller.state)['resources'][0], others)
                assert driver.blocked() is None, 'no blocking rule, no table'
                # Only listed sources reach the port; refused packets are not metered.
                number = 40
                for sources, v4, v6 in ((['192.0.2.2'], True, False), (['2001:db8::/64'], False, True),
                                        (['192.0.2.0/24', '2001:db8::2'], True, True), (['198.51.100.1'], False, False)):
                    assert task(controller, 'apply', {**rule, 'name': 'Renamed', 'sources': sources}, number)['status'] == 'succeeded'
                    number += 1
                    for allowed, ipv6 in ((v4, False), (v6, True)):
                        before = driver.inspect()['values'][str(port)]
                        traffic(100, blocked=not allowed, ipv6=ipv6)
                        assert (driver.inspect()['values'][str(port)] == before) is (not allowed)
                    # A reboot during an upgrade builds the same rules in the legacy table.
                    nft('-c', '-f', '-', script=batch(driver.owner, 'a' * 16, {}, driver.expected_plan(read(controller.state)),
                                                      {str(port): {'rx': 0, 'tx': 0}}, (), None, table=LEGACY_TABLE))
                assert task(controller, 'apply', {**rule, 'name': 'Renamed'}, number)['status'] == 'succeeded'
                traffic(100)
                traffic(100, ipv6=True)
                initial = driver.inspect()['values'][str(port)]
                assert task(controller, 'reset', {'port': port}, 4)['status'] == 'succeeded'
                assert driver.inspect()['values'][str(port)] == {'rx': 0, 'tx': 0}

                # Use a small byte limit to test the actual kernel enforcement without 1 GB of traffic.
                current = read(controller.state)
                live = driver.inspect()
                saved = driver.sample(live, read(driver.checkpoint))
                current['resources'][0]['quota_gb'] = 1
                with patch('pm.GB', 160):
                    driver.replace(live, saved, plan(current, dt.datetime.now(dt.timezone.utc).date()))
                    write(controller.state, current)
                    traffic(100, blocked=True)
                    assert driver.status(current)[1][str(port)]['alert'] == 'quota_reached'
                assert task(controller, 'reset', {'port': port}, 5)['status'] == 'succeeded'
                traffic(100)

                # Force a verify failure after a real kernel mutation. The controller must restore.
                original_verify = driver.verify
                verify_calls = 0

                def fail_once(state, payload):
                    nonlocal verify_calls
                    verify_calls += 1
                    if verify_calls == 2:
                        raise Rejected('forced post-apply verification failure')
                    return original_verify(state, payload)

                for number, action in ((6, 'reset'), (7, 'delete')):
                    before = driver.inspect()['values'][str(port)]
                    verify_calls = 0
                    with patch.object(driver, 'verify', side_effect=fail_once):
                        assert task(controller, action, {'port': port}, number)['status'] == 'rolled_back'
                    assert not controller.journal.exists()
                    assert driver.inspect()['values'][str(port)] == before, action
                    traffic(100)
                # A rollback can commit its kernel change before final verification is interrupted.
                old_usage = driver.inspect()['values'][str(port)]
                verify_calls = 0

                def fail_before_receipt(state, payload):
                    nonlocal verify_calls
                    verify_calls += 1
                    if verify_calls in (2, 3):
                        raise Rejected('forced failure before durable rollback receipt')
                    return original_verify(state, payload)

                with patch.object(driver, 'verify', side_effect=fail_before_receipt):
                    assert task(controller, 'reset', {'port': port}, 8)['status'] == 'recovery_failed'
                assert controller.recover()['status'] == 'rolled_back'
                assert driver.inspect()['values'][str(port)] == old_usage

                # Reboot after persisting a successful operation, before acknowledging its journal.
                state = read(controller.state)
                driver.boot_id = root / 'fake-boot-id'
                driver.boot_id.write_text('boot after committed journal')
                write(controller.journal, {'id': 'f' * 32, 'digest': 'committed-test', 'after': state, 'phase': 'committed'})
                nft('delete', 'table', *TABLE.split())
                assert controller.recover()['status'] == 'succeeded'
                assert driver.inspect()['values'][str(port)] == old_usage
                traffic(100)

                with patch('pm.GB', 160):
                    quota_rule = {**rule, 'quota_gb': 1}
                    assert task(controller, 'apply', {**quota_rule, 'expiry_date': '2000-01-01'}, 9)['status'] == 'succeeded'
                    assert task(controller, 'reset', {'port': port}, 10)['status'] == 'succeeded'
                    traffic(100, blocked=True)
                    assert driver.status(read(controller.state))[1][str(port)]['alert'] == 'expired'
                    assert driver.inspect()['values'][str(port)] == {'rx': 0, 'tx': 0}, 'dropped traffic is not metered'
                    assert task(controller, 'apply', quota_rule, 11)['status'] == 'succeeded'
                    assert driver.status(read(controller.state))[1][str(port)]['alert'] == 'normal'
                    traffic(100, blocked=True)
                    assert driver.status(read(controller.state))[1][str(port)]['alert'] == 'quota_reached'
                    assert driver.inspect()['values'][str(port)] == {'rx': 0, 'tx': 0}, 'nor is traffic over the quota'

                    # Detect an external quota reset even though rule structure and counters are unchanged.
                    driver.maintain()
                    nft('reset', 'quota', *TABLE.split(), f'quota_{port}')
                    assert driver.status(state) == (True, {})
                    # Explicit repair never overwrites an existing table, including a drifted owned table.
                    try:
                        driver.repair_missing()
                    except Rejected:
                        pass
                    else:
                        raise AssertionError('existing PM table must be left intact')
                    nft('delete', 'table', *TABLE.split())
                    driver.repair_missing()
                    assert driver.status(read(controller.state))[1][str(port)]['alert'] == 'quota_reached', 'a rebuild keeps a reached quota'
                    traffic(100, blocked=True)
                with patch('pm.GB', 20):
                    out_only = {**rule, 'quota_gb': 1, 'quota_mode': 'out_only'}
                    assert task(controller, 'apply', out_only, 12)['status'] == 'succeeded'
                    assert task(controller, 'reset', {'port': port}, 13)['status'] == 'succeeded'
                    traffic(100, reply_blocked=True)
                    assert driver.status(read(controller.state))[1][str(port)]['alert'] == 'quota_reached'
                with patch('pm.BYTES_PER_MEGABIT', 1):
                    assert task(controller, 'apply', {**rule, 'egress_mbps': 1}, 14)['status'] == 'succeeded'
                    before = driver.inspect()['values'][str(port)]['tx']
                    traffic(100, reply_blocked=True)
                    assert driver.inspect()['values'][str(port)]['tx'] == before, 'nor is traffic over the rate'

                # Rules of the earlier layout are rebuilt once, keeping their counters.
                usage = driver.inspect()
                write(driver.checkpoint, {key: value for key, value in read(driver.checkpoint).items() if key != 'layout'})
                driver.reconcile(read(controller.state))
                assert driver.inspect()['epoch'] != usage['epoch'] and driver.inspect()['values'] == usage['values']
                assert read(driver.checkpoint)['layout'] == pm.LAYOUT

                # IPv6 shares the counters and the quota of IPv4.
                assert task(controller, 'apply', {**rule, 'quota_gb': 1}, 16)['status'] == 'succeeded'
                before = driver.inspect()
                traffic(100, ipv6=True)
                after = driver.inspect()
                assert after['values'][str(port)]['rx'] >= before['values'][str(port)]['rx'] + 100
                assert after['values'][str(port)]['tx'] > before['values'][str(port)]['tx']
                assert after['quotas'][str(port)] > before['quotas'][str(port)]
                with patch('pm.GB', (after['quotas'][str(port)] + 100) * 2):
                    assert task(controller, 'apply', {**rule, 'quota_gb': 1}, 17)['status'] == 'succeeded'
                    traffic(100, blocked=True, ipv6=True)
                    assert driver.status(read(controller.state))[1][str(port)]['alert'] == 'quota_reached'
                assert task(controller, 'apply', {**rule, 'quota_gb': 1}, 18)['status'] == 'succeeded'
                assert task(controller, 'reset', {'port': port}, 19)['status'] == 'succeeded'

                # A node upgraded from IPv4-only rules keeps them until the upgrade is final.
                traffic(100)
                live, saved = driver.inspect(), read(driver.checkpoint)
                nft('-f', '-', script=teardown(live) + batch(driver.owner, 'a' * 16, {}, saved['plan'], live['values'], (),
                                                             None, live['quotas'], LEGACY_TABLE))
                write(driver.checkpoint, {**saved, **driver.inspect()})
                usage = driver.inspect()
                assert usage['table'] == LEGACY_TABLE and usage['values'] == live['values']
                journal = root / 'component-recovery.json'
                write(journal, {'phase': 'starting'})
                driver.reconcile(read(controller.state))
                assert driver.inspect()['epoch'] == usage['epoch'], 'a rollback must find the rules it knows'
                traffic(100, ipv6=True)
                assert driver.inspect()['values'] == usage['values'], 'the legacy table does not see IPv6'
                journal.unlink()
                driver.maintain()
                moved = driver.inspect()
                assert moved['table'] == TABLE and moved['values'] == usage['values'] and moved['quotas'] == usage['quotas']
                assert ('ip', 'node_manager_pm') not in {(row['table']['family'], row['table']['name'])
                                                         for row in entries('list', 'tables') if 'table' in row}
                driver.sample(driver.inspect(), read(driver.checkpoint))
                traffic(100, ipv6=True)
                assert driver.inspect()['values'][str(port)]['rx'] >= usage['values'][str(port)]['rx'] + 100
                assert task(controller, 'delete', {'port': port}, 15)['status'] == 'succeeded'
                traffic(100)
                driver.disable_empty()
                assert driver.inspect() is None
                assert not read(controller.state)['installed']
        assert entries('list', 'table', 'inet', 'port_monitor')[1:] == legacy
        print('PASS isolated Linux PM: install, counters, counter continuity, blocking (drop before metering, whitelist release, table removal), bidirectional/outbound quota, outbound policing, IPv6 metering and quota, legacy table move, reset, rollback retry, reboot, expiry/renewal, legacy coexistence and cleanup')
    finally:
        peer.kill()
        peer.wait()


if __name__ == '__main__':
    main()
