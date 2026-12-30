from contextlib import nullcontext, redirect_stderr
import datetime as dt
import io
import json
import pathlib
import sys
import tempfile
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from agent import execute_module_task, execute_task
from controller import Controller
from core_driver import access_dropin_owned
from modules import SPECS
from protocol import Rejected, revision
import pm
from pm import Driver, GB, batch, block_script, peers, period_start, plan, reality_probes, watch
from storage import read, write
from test_controller import Driver as FakeDriver


# No test reads the host's nftables: those for the block table ask for the real one.
_blocked = Driver.blocked


def setUpModule():
    patcher = patch.object(Driver, 'blocked', return_value=None)
    patcher.start()
    unittest.addModuleCleanup(patcher.stop)


def policy(**change):
    return dict(port=23456, name='Example', quota_gb=1, quota_mode='in_out', reset_day=31,
                expiry_date='', egress_mbps=0) | change


SS = '''0 0 192.0.2.10:23456 203.0.113.1:50000
0 0 192.0.2.10:23456 203.0.113.1:50001
0 0 [::ffff:192.0.2.10]:23456 [::ffff:203.0.113.2]:50002
0 0 [2001:db8::10]:23456 [2001:db8::2]:50003
0 0 [fe80::10%eth0]:23456 [fe80::3%eth0]:50004
0 0 192.0.2.10:22 198.51.100.9:50005
0 0 192.0.2.10:123456 198.51.100.8:50006
garbage
'''


def limited(max_ips=1, cooldown_min=30, whitelist=()):
    return policy(ip_limit={'max_ips': max_ips, 'cooldown_min': cooldown_min, 'whitelist': list(whitelist)})


class PmIpTests(unittest.TestCase):
    def test_access_configuration_migrates_only_after_explicit_save(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            driver = Driver(root / 'pm', root / 'units')
            controller = pm.PMController(driver.root, driver, SPECS['pm'])
            before = {'installed': True, 'provinces': ['浙江省'],
                      'resources': [limited(whitelist=['203.0.113.9']), policy(port=34567)]}
            compiled = {'provinces': ['广东省'], 'source': [1], 'ranges': {'v4': ['203.0.113.0/24'], 'v6': []}}
            write(controller.state, before)
            request = dict(id='a' * 32, module='pm', action='configure', revision=revision(before),
                           payload={'access_provinces': ['广东省']})
            driver.owner = 'node-manager/pm/' + 'a' * 32
            with patch.object(driver, 'access_runtime'), patch.object(driver, 'reconcile') as reconcile, \
                    patch.object(driver, 'access_ready', return_value=True), patch('pm.command'), patch.object(driver, 'access_unit_exists', return_value=False), \
                    patch.object(driver, 'compile_access', return_value=compiled), patch.object(driver, 'set_access') as apply:
                result = controller.execute(request)
                reconcile.assert_not_called()
                apply.assert_called_once_with(compiled)
                state = read(controller.state)
                self.assertEqual(result['status'], 'succeeded')
                self.assertEqual(state['resources'], before['resources'])
                self.assertNotIn('provinces', state)
                self.assertEqual(state['access_provinces'], request['payload']['access_provinces'])
                self.assertEqual(controller.execute(request), result)
                clear = {**request, 'id': 'b' * 32, 'payload': {'access_provinces': []}}
                with self.assertRaisesRegex(Rejected, '配置已变化'):
                    controller.execute(clear)
                write(driver.access_plan, compiled)
                controller.execute({**clear, 'revision': revision(state)})
                apply.assert_called_with(None, keep_dependencies=True)
                self.assertNotIn('access_provinces', read(controller.state))

    def test_disable_retry_reloads_after_commit_even_when_accounting_is_broken(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            units = root / 'units'
            units.mkdir()
            driver = Driver(root / 'pm', units)
            driver.owner = 'node-manager/pm/' + 'a' * 32
            controller = pm.PMController(driver.root, driver, SPECS['pm'])
            before = {'installed': True, 'resources': [policy()], 'access_provinces': ['广东省']}
            write(controller.state, before)
            write(root / 'state.json', {'resources': [{'port': 443}]})
            write(driver.access_plan, {'provinces': ['广东省'], 'source': [],
                                       'ranges': {'v4': ['203.0.113.1'], 'v6': []}})
            with patch('pm.command'):
                driver.access_dropins(True)
            request = dict(id='d' * 32, module='pm', action='configure', revision=revision(before),
                           payload={'access_provinces': []})
            task = {'request': request, 'expires': time.time() + 60}
            with patch.object(driver, 'access_unit_exists', return_value=True), patch('pm.entries', return_value=[]), \
                    patch.object(driver, 'inspect', side_effect=AssertionError('access must not read meters')), \
                    patch.object(driver, 'status', return_value=(True, {})), patch('pm.command') as command:
                self.assertTrue(controller.snapshot()['access_only'])
                write(driver.transition, {})
                self.assertNotIn('access_only', controller.snapshot())
                self.assertEqual(execute_task(controller, task)['code'], 'pm_drift')
                driver.transition.unlink()
                command.reset_mock()
                command.side_effect = Rejected('reload failed')
                self.assertEqual(execute_task(controller, task)['status'], 'recovery_failed')
                command.assert_called_once_with('systemctl', 'daemon-reload')
                self.assertEqual(read(controller.journal)['phase'], 'committed')
                self.assertNotIn('access_only', controller.snapshot())
                self.assertNotIn('access_provinces', read(controller.state))
                self.assertFalse(driver.owned_access_dropins())
                command.reset_mock()
                command.side_effect = None
                result = controller.recover()
                command.assert_called_once_with('systemctl', 'daemon-reload')
                self.assertEqual(result['status'], 'succeeded')
                self.assertEqual(execute_task(controller, task), result)
                self.assertFalse(controller.journal.exists())

    def test_boot_orders_policy_before_both_writers_and_rejects_writable_unit(self):
        before = next(line for line in pm.ACCESS_UNIT.splitlines() if line.startswith('Before='))
        self.assertTrue({pm.SERVICE_NAME, 'node-manager-agent.service'} <= set(before[7:].split()))
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            driver = Driver(root / 'pm', root)
            unit = root / pm.ACCESS_NAME
            unit.write_text(pm.ACCESS_UNIT)
            unit.chmod(0o666)
            with patch.object(driver, 'unit_info') as info, self.assertRaises(Rejected):
                driver.access_unit_exists()
            info.assert_not_called()

    def test_first_access_boot_requires_verified_rule_while_writer_is_busy(self):
        with tempfile.TemporaryDirectory() as directory:
            driver = Driver(directory)
            selected = ['广东省']
            candidate = {'provinces': selected, 'source': [], 'ranges': {'v4': ['203.0.113.0/24'], 'v6': []}}
            write(driver.access_plan, candidate)
            write(driver.root / 'recovery.json', {'phase': 'prepared', 'backup': {'access_before': None},
                                                   'after': {'access_provinces': selected}})
            runtime = Mock()
            with patch('pm.fcntl.flock', side_effect=BlockingIOError), \
                    patch.object(driver, 'access_runtime', return_value=runtime):
                runtime.ready.return_value = False
                with self.assertRaisesRegex(Rejected, '尚未应用'):
                    driver.access_boot()
                runtime.ready.assert_called_once_with(None, candidate, driver.business_ports())
                runtime.ready.return_value = True
                driver.access_boot()
                write(driver.access_plan, {**candidate, 'provinces': ['海南省']})
                with self.assertRaisesRegex(Rejected, '尚未应用'):
                    driver.access_boot()

    def test_insecure_access_dropin_directory_is_not_owned(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            (root / 'units').mkdir()
            driver = Driver(root / 'pm', root / 'units')
            path = next(iter(driver.access_dependencies(('snell', {'port': 443}))))
            path.parent.mkdir()
            path.write_text(pm.PM_ACCESS_DEPENDENCY)
            self.assertTrue(access_dropin_owned(path))
            path.parent.chmod(0o777)
            self.assertFalse(access_dropin_owned(path))
            with self.assertRaisesRegex(Rejected, '归属'):
                driver.owned_access_dropins()

    def test_online_locations_without_access_policy_and_partial_database(self):
        from test_pm_geo import database
        state = {'installed': True, 'resources': [policy()]}
        with tempfile.TemporaryDirectory() as directory:
            driver = Driver(directory)
            with patch('pm.pm_geo.refresh') as refresh:
                driver.upkeep(state)
                driver.geo_refresh.join()
                refresh.assert_called_once_with(driver.root)
            with patch('pm.connections', return_value=SS), patch('pm.reality_probes', return_value={}):
                driver.watch_ips(state)
                driver.watch_ips(state)
                initial = read(driver.ip_watch)['ports']['23456']
                self.assertNotIn('ip_info', initial)
                database(driver.root / pm.pm_geo.FILES[6], 6, pm.ipaddress.ip_address('2001:db8::2'))
                driver.watch_ips(state)
                current = read(driver.ip_watch)['ports']['23456']
                self.assertEqual(current['ip_info'], {'2001:db8::2': ['CN', '广东省', '深圳市', '电信']})
                self.assertEqual(current['ips'], initial['ips'])
                self.assertEqual(current['count'], initial['count'])

    def test_province_selection_does_not_exempt_statistics_or_threshold_blocks(self):
        state = {'installed': True, 'resources': [limited(whitelist=['203.0.113.1'])],
                 'access_provinces': ['江苏省']}
        with tempfile.TemporaryDirectory() as directory:
            driver = Driver(directory)
            with patch('pm.connections', return_value=SS), patch('pm.reality_probes', return_value={}):
                driver.watch_ips(state)
                driver.watch_ips(state)
            self.assertEqual(read(driver.ip_watch)['ports']['23456']['ips'],
                             ['203.0.113.2', '2001:db8::2', 'fe80::3'])

    def test_legacy_province_keeps_statistical_exemption_until_migration(self):
        state = {'installed': True, 'resources': [limited()], 'provinces': ['广东省']}
        data = Mock(location=lambda ip: None, province=lambda ip: '广东省' if str(ip) == '203.0.113.2' else None)
        with tempfile.TemporaryDirectory() as directory:
            driver = Driver(directory)
            with patch('pm.connections', return_value=SS), patch('pm.reality_probes', return_value={}), \
                    patch('pm.pm_geo.load', side_effect=lambda _: nullcontext({4: data})):
                driver.watch_ips(state)
                driver.watch_ips(state)
            self.assertEqual(read(driver.ip_watch)['ports']['23456']['ips'],
                             ['203.0.113.1', '2001:db8::2', 'fe80::3'])

    def test_business_inventory_protects_low_unmetered_ports_and_recovery_union(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            driver = Driver(root / 'pm')
            write(root / 'state.json', {'resources': [{'port': 443}]})
            for module, resources in [('sb', [{'port': 8443, 'protocol': 'tls'},
                                              {'port': 11443, 'protocol': 'ss2022'}]),
                                      ('fw', [{'port': 10086}])]:
                (root / module).mkdir()
                write(root / module / 'state.json', {'resources': resources})
            write(root / 'fw' / 'recovery.json', {'before': {'resources': [{'port': 10085}]},
                                                 'after': {'resources': [{'port': 10087}]}})
            self.assertEqual(driver.business_ports(('sb', {'port': 10443, 'protocol': 'reality'})), {
                'tcp4': {443, 8443, 11443, 10443, 10085, 10086, 10087},
                'tcp6': {443, 8443, 11443, 10443},
                'udp4': {11443, 10085, 10086, 10087},
                'udp6': {11443},
            })

    def test_agent_protects_new_unmetered_rule_before_executing_business_operation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            core = Controller(root / 'fw', FakeDriver(), SPECS['fw'])
            units = root / 'units'
            units.mkdir()
            driver = Driver(root / 'pm', units)
            meter = pm.PMController(driver.root, driver, SPECS['pm'])
            write(core.state, {'installed': True, 'resources': []})
            write(meter.state, {'installed': True, 'resources': [], 'access_provinces': ['广东省']})
            write(driver.access_plan, {'provinces': ['广东省'], 'source': [1],
                                      'ranges': {'v4': ['203.0.113.0/24'], 'v6': []}})
            request = {'id': 'b' * 32, 'module': 'fw', 'action': 'apply', 'intent': 'create',
                       'revision': core.snapshot()['revision'],
                       'payload': {'name': 'test', 'port': 444, 'target_host': '127.0.0.1', 'target_port': 443}}
            runtime = Mock()
            apply = core.driver.apply
            def checked(*args):
                self.assertEqual(runtime.sync.call_count, 2)
                ports = runtime.sync.call_args.args[2]
                self.assertEqual(ports['tcp4'], {444})
                self.assertEqual(ports['udp4'], {444})
                return apply(*args)
            with patch('pm.command'), patch.object(driver, 'status', return_value=(False, {})), \
                    patch.object(driver, 'access_runtime', return_value=runtime), \
                    patch.object(core.driver, 'complete', side_effect=lambda item, _: item), \
                    patch.object(core.driver, 'apply', side_effect=checked):
                answer = execute_module_task({'fw': core, 'pm': meter}, {'request': request, 'expires': time.time() + 60})
            self.assertEqual(answer['status'], 'succeeded')
            self.assertEqual(runtime.sync.call_count, 3)
            self.assertEqual(runtime.sync.call_args.args[2]['tcp4'], {444})
            runtime.sync.reset_mock()
            occupied = {**request, 'id': 'c' * 32, 'revision': core.snapshot()['revision'],
                        'payload': {**request['payload'], 'port': 22}}
            with patch('pm.command'), patch.object(driver, 'status', return_value=(False, {})), \
                    patch.object(driver, 'access_runtime', return_value=runtime), \
                    patch.object(core.driver, 'complete', side_effect=lambda item, _: item), \
                    patch.object(core.driver, 'prepare', side_effect=Rejected('监听端口被占用', 'port_in_use')):
                result = execute_module_task({'fw': core, 'pm': meter}, {'request': occupied, 'expires': time.time() + 60})
            self.assertEqual(result['code'], 'port_in_use')
            self.assertEqual([call.args[2]['tcp4'] for call in runtime.sync.call_args_list], [{444}, {444}])

    def test_peers_are_distinct_normalized_addresses_on_watched_ports(self):
        self.assertEqual(peers(SS, {'23456'}), {'23456': {'203.0.113.1', '203.0.113.2', '2001:db8::2', 'fe80::3'}})
        self.assertEqual(peers(SS, {'80'}), {})

    def test_loopback_peers_and_ipv4_mapped_loopback_do_not_count(self):
        loopback = '[::1]', '127.0.0.2', '[::ffff:127.0.0.3]'
        output = SS + ''.join(f'0 0 192.0.2.10:23456 {host}:50000\n' for host in loopback)
        old = watch([blocking()], SS, {}, 1000)
        old['23456']['seen'].update({'::1': 1000, '127.0.0.2': 1000, '127.0.0.3': 1000})
        sample = watch([blocking()], output, old, 1060)['23456']
        self.assertEqual(sample['count'], 4)
        self.assertNotIn('block', sample)
        self.assertEqual(set(sample['seen']), peers(SS, {'23456'})['23456'])

    def test_addresses_count_from_their_second_minute_and_whitelist_is_skipped(self):
        rules = [limited(whitelist=['2001:db8::2'])]
        first = watch(rules, SS, {}, 1000)['23456']
        self.assertEqual((first['count'], first['level'], first['seq']), (0, 0, 0))
        second = watch(rules, SS, {'23456': first}, 1060)['23456']
        self.assertEqual(second['ips'], ['203.0.113.1', '203.0.113.2', 'fe80::3'])
        self.assertNotIn('2001:db8::2', second['seen'])
        # 3 over a limit of 1 is level 1; over limit + 2 would be level 2.
        self.assertEqual((second['count'], second['level'], second['seq'], second['last']), (3, 1, 1, 1060))
        # An address seen once, as by a scan, is not counted.
        scan = SS + '0 0 192.0.2.10:23456 198.51.100.77:40000\n'
        third = watch(rules, scan, {'23456': second}, 1120)['23456']
        self.assertEqual(third['count'], 3)

    def test_whitelist_networks_exclude_v4_v6_and_mapped_peers(self):
        rules = [limited(whitelist=['203.0.113.0/24', '2001:db8::/64'])]
        first = watch(rules, SS, {}, 1000)['23456']
        second = watch(rules, SS, {'23456': first}, 1060)['23456']
        self.assertEqual(second['ips'], ['fe80::3'])
        self.assertEqual(second['count'], 1)

    def test_alerts_repeat_after_cooldown_or_on_a_rise_and_reset_silently(self):
        rules = [limited(max_ips=1, cooldown_min=2)]
        state = {'23456': {'seen': ['203.0.113.1', '203.0.113.2'], 'level': 1, 'seq': 4, 'last': 1000}}
        two = '0 0 192.0.2.10:23456 203.0.113.1:1\n0 0 192.0.2.10:23456 203.0.113.2:1\n'
        same = watch(rules, two, state, 1060)['23456']
        self.assertEqual((same['level'], same['seq'], same['last']), (1, 4, 1000))
        again = watch(rules, two, {'23456': same}, 1120)['23456']
        self.assertEqual((again['seq'], again['last']), (5, 1120))
        many = ''.join(f'0 0 192.0.2.10:23456 203.0.113.{n}:1\n' for n in range(1, 6))
        primed = {'23456': {**again, 'seen': [f'203.0.113.{n}' for n in range(1, 6)]}}
        rise = watch(rules, many, primed, 1130)['23456']
        self.assertEqual((rise['count'], rise['level'], rise['seq']), (5, 2, 6))
        calm = watch(rules, '0 0 192.0.2.10:23456 203.0.113.1:1\n', {'23456': rise}, 1190)['23456']
        self.assertEqual((calm['level'], calm['seq'], calm['last'], calm['ips']), (0, 6, 0, ['203.0.113.1']))

    def test_rules_without_a_limit_are_counted_but_never_alert(self):
        many = ''.join(f'0 0 192.0.2.10:23456 203.0.113.{n}:1\n' for n in range(1, 21))
        first = watch([policy()], many, {}, 1000)
        second = watch([policy()], many, first, 1060)['23456']
        self.assertEqual((second['count'], second['level'], second['seq']), (20, 0, 0))
        self.assertEqual(len(second['ips']), 15)

    def test_maintenance_reads_connections_only_while_rules_exist(self):
        with tempfile.TemporaryDirectory() as directory:
            driver = Driver(directory)
            with patch('pm.connections', return_value=SS) as connections:
                driver.watch_ips({'installed': True, 'resources': []})
                connections.assert_not_called()
                self.assertFalse(driver.ip_watch.exists())
                driver.watch_ips({'installed': True, 'resources': [policy()]})
                self.assertEqual(read(driver.ip_watch)['ports']['23456']['count'], 0)
                driver.ip_watch.write_text('{broken')
                driver.watch_ips({'installed': True, 'resources': [limited()]})
                driver.watch_ips({'installed': True, 'resources': []})
                self.assertFalse(driver.ip_watch.exists())
            with patch('pm.connections', return_value=None):
                driver.watch_ips({'installed': True, 'resources': [limited()]})
            self.assertFalse(driver.ip_watch.exists())

    def test_status_reports_a_recent_check_and_alert_state_for_limited_rules_only(self):
        with tempfile.TemporaryDirectory() as directory:
            driver = Driver(directory)
            now = int(time.time())
            rule = plan({'resources': [policy()]}, dt.date.today())['23456']
            data = {'plan': {'23456': rule}, 'values': {'23456': {'rx': 1, 'tx': 2}}, 'quotas': {}, 'sampled_at': now}
            write(driver.checkpoint, data)
            entry = {'seen': [], 'count': 4, 'level': 1, 'ips': ['203.0.113.1'], 'seq': 2, 'last': now}
            entry['ip_info'] = {'203.0.113.1': ['CN', '广东省', '深圳市', '电信']}
            states = {'node-manager-pm.service': {'ActiveState': 'inactive'}}
            with patch.object(driver, 'units_match', return_value=True), \
                    patch.object(driver, 'timer_active', return_value=True), \
                    patch.object(driver, 'inspect'), patch.object(driver, 'sample', return_value=data), \
                    patch.object(driver, 'unit_states', return_value=states), \
                    patch.object(driver, 'expected_plan', return_value={'23456': rule}):
                for sampled, rules, counted, alerting in ((now, [limited()], True, True),
                                                          (now - 300, [limited()], False, False),
                                                          (now, [policy()], True, False)):
                    write(driver.ip_watch, {'sampled_at': sampled, 'ports': {'23456': entry}})
                    usage = driver.status({'installed': True, 'resources': rules})[1]['23456']
                    self.assertEqual(usage.get('ip_info'), entry['ip_info'] if counted else None)
                    self.assertEqual(('ip_count' in usage, 'ip_alert' in usage, 'ip_level' in usage),
                                     (counted, alerting, alerting))
                write(driver.ip_watch, {'sampled_at': now, 'ports': {'23456': entry}})
                usage = driver.status({'installed': True, 'resources': [limited()]})[1]['23456']
                self.assertEqual({key: usage[key] for key in ('ip_count', 'ip_level', 'ip_alert', 'ip_list')},
                                 {'ip_count': 4, 'ip_level': 1, 'ip_alert': 2, 'ip_list': ['203.0.113.1']})

    def test_sources_are_normalized_and_left_out_when_open(self):
        self.assertNotIn('sources', pm.resource(policy()))
        self.assertNotIn('sources', plan({'resources': [policy()]}, dt.date(2026, 4, 1))['23456'])
        rule = pm.resource(policy(sources=['2001:db8::1', '10.1.0.0/16', '10.0.0.0/8', '172.31.11.2/32', '::ffff:192.0.2.2']))
        self.assertEqual(rule['sources'], ['10.0.0.0/8', '172.31.11.2', '192.0.2.2', '2001:db8::1'])
        self.assertEqual(pm.resource(rule), rule)
        for bad in ([], None, '192.0.2.1', ['0.0.0.0/0'], ['::/0'], ['0.0.0.0/1', '128.0.0.0/1'], ['x'], ['192.0.2.1'] * 33):
            with self.assertRaises(Rejected, msg=bad):
                pm.resource(policy(sources=bad))

    def test_sources_drop_both_families_before_metering_input_only(self):
        def rules(sources, table=pm.TABLE):
            target = plan({'resources': [policy(sources=sources)]}, dt.date(2026, 4, 1))
            script = batch('o', 'b' * 16, {}, target, {'23456': {'rx': 0, 'tx': 0}}, (), None, table=table)
            return [[line for line in script.splitlines() if line.startswith('add rule') and f' {chain} ' in line]
                    for chain in ('input', 'output')]
        received, sent = rules(['172.31.11.2'])
        self.assertTrue(received[0].endswith('th dport 23456 ip saddr != { 172.31.11.2 } drop'))
        self.assertTrue(received[1].endswith('th dport 23456 meta nfproto ipv6 drop'))
        self.assertNotIn('saddr', ''.join(received[2:] + sent))
        received, _ = rules(['2001:db8::1'])
        self.assertTrue(received[0].endswith('meta nfproto ipv4 drop'))
        self.assertTrue(received[1].endswith('ip6 saddr != { 2001:db8::1 } drop'))
        received, _ = rules(['172.31.11.2', '2001:db8::1'], pm.LEGACY_TABLE)
        self.assertIn('ip saddr != { 172.31.11.2 } drop', received[0])
        self.assertNotIn('ip6', ''.join(received), 'the IPv4 table of an unfinished upgrade')
        received, _ = rules(['2001:db8::1'], pm.LEGACY_TABLE)
        self.assertTrue(received[0].endswith('th dport 23456 drop'))

    def test_a_lingering_connection_from_a_refused_source_does_not_count(self):
        rule = limited() | {'sources': ['203.0.113.1']}
        first = watch([rule], SS, {}, 0)
        self.assertEqual(watch([rule], SS, first, 60)['23456']['ips'], ['203.0.113.1'])

    def test_rule_format_without_ip_limit_is_unchanged(self):
        from pm import resource
        self.assertNotIn('ip_limit', resource(policy()))
        rule = resource(limited(whitelist=['::ffff:203.0.113.7', '2001:DB8::1', '203.0.113.7']))
        self.assertEqual(rule['ip_limit']['whitelist'], ['203.0.113.7', '2001:db8::1'])
        networks = resource(limited(whitelist=['203.0.113.7/24', '2001:DB8::1/64', '::ffff:198.51.100.7/120']))
        self.assertEqual(networks['ip_limit']['whitelist'], ['198.51.100.0/24', '203.0.113.0/24', '2001:db8::/64'])
        self.assertTrue(resource(limited() | {'ip_limit': limited()['ip_limit'] | {'block': True}})['ip_limit']['block'])
        self.assertNotIn('block', resource(limited())['ip_limit'], 'off is left out, keeping old revisions')
        for bad in ({'whitelist': ['203.0.113.0/33']}, {'whitelist': ['2001:db8::/129']}, {'max_ips': 0}, {'action': 'block'}, {'block': False}, {'whitelist': ['fe80::1%eth0']}):
            with self.assertRaises(Rejected):
                resource(policy(ip_limit={'max_ips': 1, 'cooldown_min': 30, 'whitelist': []} | bad))


def blocking(max_ips=2, whitelist=()):
    return policy(ip_limit={'max_ips': max_ips, 'cooldown_min': 30, 'whitelist': list(whitelist), 'block': True})


def online(*hosts):
    return ''.join(f'0 0 192.0.2.10:23456 203.0.113.{n}:1\n' for n in hosts)


class PmBlockTests(unittest.TestCase):
    def test_the_addresses_past_limit_plus_three_that_came_last_are_blocked(self):
        # Limit 2: 3 warns, 5 alarms, the 6th and later are blocked.
        state = watch([blocking()], online(1, 2, 3, 4, 5), {}, 1000)
        state = watch([blocking()], online(1, 2, 3, 4, 5), state, 1060)
        self.assertNotIn('block', state['23456'])
        self.assertEqual(state['23456']['level'], 2)
        state = watch([blocking()], online(1, 2, 3, 4, 5, 6, 7), state, 1120)
        self.assertNotIn('block', state['23456'], 'new addresses wait for their second minute')
        state = watch([blocking()], online(1, 2, 3, 4, 5, 6, 7), state, 1180)
        self.assertEqual(state['23456']['block'], ['203.0.113.6', '203.0.113.7'])
        self.assertEqual(state['23456']['seen']['203.0.113.1'], 1000)
        # Blocked addresses stay established for a while but are no longer counted.
        state.pop('block', None)
        after = watch([blocking()], online(1, 2, 3, 4, 5, 6, 7), state, 1240,
                      {'23456': {'203.0.113.6', '203.0.113.7'}})['23456']
        self.assertEqual((after['count'], 'block' in after), (5, False))

    def test_chosen_alarm_and_block_counts_replace_the_defaults(self):
        rule = policy(ip_limit={'max_ips': 1, 'alarm_ips': 3, 'block_ips': 4, 'cooldown_min': 30, 'whitelist': [], 'block': True})
        self.assertEqual(pm.resource(rule)['ip_limit'], rule['ip_limit'])
        levels = {}
        for hosts in (2, 3, 4, 5, 6):
            state = watch([rule], online(*range(1, hosts + 1)), {}, 1000)
            levels[hosts] = watch([rule], online(*range(1, hosts + 1)), state, 1060)['23456']
        self.assertEqual({hosts: entry['level'] for hosts, entry in levels.items()}, {2: 1, 3: 1, 4: 2, 5: 2, 6: 2})
        self.assertNotIn('block', levels[4])
        self.assertEqual(levels[6]['block'], ['203.0.113.5', '203.0.113.6'])

    def test_equal_thresholds_alert_once_while_the_port_stays_full(self):
        rule = policy(ip_limit={'max_ips': 2, 'alarm_ips': 2, 'block_ips': 2, 'cooldown_min': 30, 'whitelist': [], 'block': True})
        state = watch([rule], online(1, 2, 3), {}, 1000)
        state = watch([rule], online(1, 2, 3), state, 1060)
        entry = state['23456']
        self.assertEqual((entry['level'], entry['seq'], entry.pop('block')), (2, 1, ['203.0.113.3']))
        excluded = {'23456': {'203.0.113.3'}}
        # Another newcomer is blocked in turn, without a second alert.
        for now in (1120, 1180):
            state = watch([rule], online(1, 2, 3, 4), state, now, excluded, blocked={'23456'})
        entry = state['23456']
        self.assertEqual((entry['level'], entry['seq'], entry.pop('block')), (2, 1, ['203.0.113.4']))
        excluded['23456'].add('203.0.113.4')
        state = watch([rule], online(1, 2), state, 1240, excluded, blocked={'23456'})
        self.assertEqual((state['23456']['count'], state['23456']['level'], state['23456']['seq']), (2, 2, 1))
        # A place becoming free ends it.
        state = watch([rule], online(1), state, 1300, excluded, blocked={'23456'})
        self.assertEqual(state['23456']['level'], 0)

    def test_alarm_and_block_counts_must_rise_with_the_warning_count(self):
        limit = {'max_ips': 4, 'cooldown_min': 30, 'whitelist': [], 'block': True}
        for good in ({'alarm_ips': 4, 'block_ips': 4}, {'alarm_ips': 8, 'block_ips': 8}, {'block_ips': 6}, {'alarm_ips': 6}, {'block_ips': 4095}):
            pm.resource(policy(ip_limit=limit | good))
        for bad in ({'alarm_ips': 3}, {'alarm_ips': 8}, {'alarm_ips': 8, 'block_ips': 7},
                    {'block_ips': 4096}, {'alarm_ips': True}, {'block_ips': '9'}):
            with self.assertRaises(Rejected, msg=bad):
                pm.resource(policy(ip_limit=limit | bad))
        off = {key: value for key, value in limit.items() if key != 'block'}
        pm.resource(policy(ip_limit=off | {'alarm_ips': 9}))
        with self.assertRaises(Rejected):
            pm.resource(policy(ip_limit=off | {'block_ips': 9}))

    def test_a_changed_block_count_is_judged_again_and_an_upgrade_is_not_a_change(self):
        with tempfile.TemporaryDirectory() as directory:
            driver = Driver(directory)
            rule = blocking(max_ips=1)
            rule['ip_limit']['block_ips'] = 9
            base = {'seen': {}, 'count': 0, 'level': 0, 'ips': [], 'seq': 0, 'last': 0, 'max_ips': 1}
            for previous, released in (({**base, 'block_at': 4}, True), (base, False), ({**base, 'block_at': 9}, False)):
                write(driver.ip_watch, {'sampled_at': 1, 'ports': {'23456': previous}})
                with patch('pm.connections', return_value=''), patch('pm.reality_probes', return_value={}), \
                        patch.object(driver, 'blocked', return_value=({('203.0.113.9', '23456')}, True)), \
                        patch('pm.nft') as nft:
                    driver.watch_ips({'installed': True, 'resources': [rule]})
                self.assertEqual(nft.called, released, previous)

    def test_no_block_without_the_switch_or_for_whitelisted_addresses(self):
        hosts = online(*range(1, 9))
        state = watch([limited(max_ips=2)], hosts, {}, 1000)
        self.assertNotIn('block', watch([limited(max_ips=2)], hosts, state, 1060)['23456'])
        # Whitelisted addresses are not counted: 5 of 8 is an alarm, not yet a block.
        rule = blocking(whitelist=[f'203.0.113.{n}' for n in range(1, 4)])
        state = watch([rule], hosts, {}, 1000)
        self.assertNotIn('block', watch([rule], hosts, state, 1060)['23456'])

    def test_block_script_creates_once_and_changes_elements(self):
        owner = 'node-manager/pm/' + '0' * 32
        created = block_script(owner, False, {('203.0.113.6', '23456'), ('2001:db8::6', '23456')}, set(), True)
        self.assertIn(f'add table {pm.BLOCK_TABLE} {{ comment "{owner}"; }}', created)
        self.assertEqual(created.count('add rule'), 3)
        self.assertLess(created.index('iifname "lo" return'), created.index('@v4 drop'))
        self.assertIn('add element inet node_manager_pm_block v4 { 203.0.113.6 . 23456 timeout 30m }', created)
        self.assertIn('add element inet node_manager_pm_block v6 { 2001:db8::6 . 23456 timeout 30m }', created)
        changed = block_script(owner, True, set(), {('203.0.113.6', '23456')}, True)
        self.assertEqual(changed, 'delete element inet node_manager_pm_block v4 { 203.0.113.6 . 23456 }\n')
        self.assertEqual(block_script(owner, True, set(), set(), True), '')
        self.assertEqual(block_script(owner, False, set(), set(), True), '', 'no table before the first block')
        self.assertEqual(block_script(owner, True, set(), set(), False), 'delete table inet node_manager_pm_block\n')
        self.assertEqual(block_script(owner, False, set(), set(), False), '')

    def test_delete_clears_only_its_port_after_the_delete_is_durable(self):
        with tempfile.TemporaryDirectory() as directory:
            driver = Driver(directory)
            controller = pm.PMController(driver.root, driver, SPECS['pm'])
            before = {'installed': True, 'resources': [blocking(), policy(port=34567)]}
            sample = {'sampled_at': 1000, 'ports': {'23456': {'count': 4}, '34567': {'count': 2}}}
            write(controller.state, before)
            write(driver.ip_watch, sample)
            request = {'id': 'a' * 32, 'module': 'pm', 'action': 'delete',
                       'revision': revision(before), 'payload': {'port': 23456}}
            with patch.object(driver, 'reconcile'), patch.object(driver, 'restore') as restore, \
                    patch.object(driver, 'verify', side_effect=[{}, Rejected('verify failed')]), patch('pm.nft') as nft:
                result = controller.execute(request)
            self.assertEqual(result['status'], 'rolled_back')
            self.assertEqual(read(controller.state), before)
            self.assertEqual(read(driver.ip_watch), sample)
            restore.assert_called_once()
            nft.assert_not_called()

            request['id'] = 'b' * 32
            blocked = {('203.0.113.6', '23456'), ('2001:db8::6', '23456'), ('203.0.113.6', '34567')}
            with patch.object(driver, 'reconcile'), patch.object(driver, 'verify', return_value={}), \
                    patch.object(driver, 'recover_committed'), patch.object(driver, 'blocked', return_value=blocked), \
                    patch('pm.nft', side_effect=[Rejected('nft failed'), None]) as nft:
                result = controller.execute(request)
                self.assertEqual(result['status'], 'recovery_failed')
                self.assertEqual(read(controller.journal)['phase'], 'committed')
                self.assertEqual(read(controller.state)['resources'], [policy(port=34567)])
                self.assertEqual(read(driver.ip_watch), sample)
                self.assertFalse((controller.receipts / (request['id'] + '.json')).exists())

                result = controller.recover()
                self.assertEqual(result['status'], 'succeeded')
                self.assertFalse(controller.journal.exists())
                self.assertEqual(read(driver.ip_watch), {'sampled_at': 1000, 'ports': {'34567': {'count': 2}}})
                self.assertEqual(set(nft.call_args.kwargs['script'].splitlines()), {
                    f'delete element {pm.BLOCK_TABLE} v4 {{ 203.0.113.6 . 23456 }}',
                    f'delete element {pm.BLOCK_TABLE} v6 {{ 2001:db8::6 . 23456 }}',
                })
                self.assertEqual(controller.execute(request), result)
                self.assertEqual(nft.call_count, 2)

    def test_old_loopback_blocks_are_migrated_without_tcp_connection_data(self):
        with tempfile.TemporaryDirectory() as directory:
            driver = Driver(directory)
            driver.owner = 'node-manager/pm/' + '0' * 32
            blocked = {('::1', '23456'), ('127.0.0.2', '23456'), ('::ffff:7f00:3', '23456'),
                       ('203.0.113.6', '23456')}
            with patch('pm.connections', return_value=None), \
                    patch.object(driver, 'blocked', return_value=(blocked, False)), patch('pm.nft') as nft:
                driver.watch_ips({'installed': True, 'resources': [blocking()]})
            script = nft.call_args.kwargs['script']
            self.assertEqual(script.splitlines()[0], f'insert rule {pm.BLOCK_TABLE} input iifname "lo" return')
            self.assertIn('v4 { 127.0.0.2 . 23456 }', script)
            self.assertIn('v6 { ::1 . 23456 }', script)
            self.assertIn('v6 { ::ffff:7f00:3 . 23456 }', script)
            self.assertNotIn('203.0.113.6', script)

    def test_only_our_table_is_read(self):
        driver = Driver.__new__(Driver)
        driver.owner = 'node-manager/pm/' + '0' * 32
        tables = [{'table': {'family': 'inet', 'name': 'node_manager_pm_block'}}]
        table = [{'table': {'family': 'inet', 'name': 'node_manager_pm_block', 'comment': driver.owner}},
                 {'set': {'name': 'v4', 'elem': [{'elem': {'val': {'concat': ['203.0.113.6', 23456]}, 'timeout': 1800}}]}},
                 {'set': {'name': 'v6', 'elem': [{'concat': ['2001:db8::6', 23456]}]}}]
        with patch('pm.entries', side_effect=[tables, table]):
            self.assertEqual(_blocked(driver), {('203.0.113.6', '23456'), ('2001:db8::6', '23456')})
        with patch('pm.entries', return_value=[]):
            self.assertIsNone(_blocked(driver))
        foreign = [{'table': {'family': 'inet', 'name': 'node_manager_pm_block', 'comment': 'someone else'}}]
        with patch('pm.entries', side_effect=[tables, foreign]), self.assertRaises(Rejected):
            _blocked(driver)

    def test_ownership_falls_back_to_text_when_json_omits_table_comments(self):
        # nft 1.0.6 on Debian 12: no "comment" in -j output, present in text output.
        owner = 'node-manager/pm/' + '0' * 32
        text = (f'table inet node_manager_pm {{\n\tcomment "{owner}"\n\tchain input {{\n'
                '\t\ttype filter hook input priority filter + 10; policy accept;\n\t}\n}\n')
        bare = {'family': 'inet', 'name': 'node_manager_pm'}
        with patch('pm.nft', return_value=text) as nft:
            self.assertEqual(pm.table_comment(bare), owner)
        nft.assert_called_once_with('-t', 'list', 'table', 'inet', 'node_manager_pm')
        chain_only = 'table inet node_manager_pm {\n\tchain input {\n\t\tcomment "x"\n\t}\n}\n'
        with patch('pm.nft', return_value=chain_only):
            self.assertIsNone(pm.table_comment(bare), 'a chain comment is not the table comment')
        with patch('pm.nft') as nft:
            self.assertEqual(pm.table_comment({**bare, 'comment': owner}), owner)
        nft.assert_not_called()

    def test_failed_reality_handshakes_are_read_from_managed_sb_units_only(self):
        def event(port, address):
            return json.dumps({'_SYSTEMD_UNIT': f'node-manager-sb-{port}.service',
                               'MESSAGE': f'process connection from {address}:40000: TLS handshake: '
                                          'REALITY: processed invalid connection'})

        log = '\n'.join((event(23456, '203.0.113.9'), event(34567, '[2001:db8::9]'),
                         event(23456, '[::ffff:203.0.113.8]'), event(45678, '203.0.113.3')))
        with tempfile.TemporaryDirectory() as directory:
            units = pathlib.Path(directory)
            (units / 'node-manager-sb-23456.service').write_text('')
            (units / 'node-manager-sb-34567.service').write_text('')
            done = type('Result', (), {'returncode': 0, 'stdout': log})()
            with patch('pm.subprocess.run', return_value=done) as run:
                self.assertEqual(reality_probes({'23456', '34567', '45678'}, units),
                                 {'23456': {'203.0.113.8', '203.0.113.9'}, '34567': {'2001:db8::9'}})
                run.assert_called_once()
                self.assertEqual([arg for arg in run.call_args.args[0] if arg.startswith('_SYSTEMD_UNIT=')],
                                 ['_SYSTEMD_UNIT=node-manager-sb-23456.service',
                                  '_SYSTEMD_UNIT=node-manager-sb-34567.service'])

    def test_watch_requests_reality_logs_only_for_reality_ports_under_pm(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            sb = root / 'sb'
            sb.mkdir()
            write(sb / 'state.json', {'resources': [{'port': 23456, 'protocol': 'reality'},
                                                    {'port': 34567, 'protocol': 'tls'},
                                                    {'port': 45678, 'protocol': 'ss2022'},
                                                    {'port': 56789, 'protocol': 'reality'}]})
            driver = Driver(root / 'pm', root / 'units')
            watched = [policy(port=port) for port in (23456, 34567, 45678)]
            with patch('pm.connections', return_value=SS), patch('pm.reality_probes', return_value={}) as probes:
                driver.watch_ips({'installed': True, 'resources': watched})
            probes.assert_called_once_with({'23456'}, driver.units)

    def test_reality_log_query_errors_are_reported_without_returning_probes(self):
        with tempfile.TemporaryDirectory() as directory:
            units = pathlib.Path(directory)
            (units / 'node-manager-sb-23456.service').write_text('')
            diagnostics = io.StringIO()
            failed = Mock(returncode=1, stderr='journal unavailable', stdout='')
            with patch('pm.subprocess.run', return_value=failed), redirect_stderr(diagnostics):
                self.assertEqual(reality_probes({'23456'}, units), {})
            self.assertIn('journal unavailable', diagnostics.getvalue())

    def test_adding_a_whitelist_network_releases_existing_blocks(self):
        with tempfile.TemporaryDirectory() as directory:
            driver = Driver(directory)
            driver.owner = 'node-manager/pm/' + 'a' * 32
            with patch('pm.connections', return_value=online(*range(1, 8))), \
                    patch('pm.nft') as nft, \
                    patch.object(Driver, 'blocked', return_value=({('203.0.113.6', '23456')}, True)):
                driver.watch_ips({'installed': True, 'resources': [blocking(whitelist=['203.0.113.0/24'])]})
                self.assertIn('delete element inet node_manager_pm_block v4 { 203.0.113.6 . 23456 }', nft.call_args.kwargs['script'])
                self.assertEqual(read(driver.ip_watch)['ports']['23456']['count'], 0)

    def test_maintenance_blocks_drops_and_never_touches_a_foreign_table(self):
        hosts = online(*range(1, 8))
        with tempfile.TemporaryDirectory() as directory:
            driver = Driver(directory)
            driver.owner = 'node-manager/pm/' + '0' * 32
            rule = blocking(whitelist=['203.0.113.9'])
            with patch('pm.connections', return_value=hosts), patch('pm.reality_probes', return_value={}), \
                    patch('pm.nft') as nft:
                with patch.object(Driver, 'blocked', return_value=None):
                    driver.watch_ips({'installed': True, 'resources': [rule]})
                    nft.assert_not_called()
                    driver.watch_ips({'installed': True, 'resources': [rule]})
                script = nft.call_args.kwargs['script']
                self.assertIn('add table', script)
                self.assertIn('{ 203.0.113.6 . 23456 timeout 30m }', script)
                self.assertNotIn('block', read(driver.ip_watch)['ports']['23456'])
                nft.reset_mock()
                # A whitelisted address is let go, and so is every address once blocking is off.
                blocked = {('203.0.113.9', '23456'), ('203.0.113.6', '23456')}
                with patch.object(Driver, 'blocked', return_value=(blocked, True)):
                    driver.watch_ips({'installed': True, 'resources': [rule]})
                    self.assertIn('delete element inet node_manager_pm_block v4 { 203.0.113.9 . 23456 }', nft.call_args.kwargs['script'])
                    driver.watch_ips({'installed': True, 'resources': [limited()]})
                    self.assertEqual(nft.call_args.kwargs['script'], 'delete table inet node_manager_pm_block\n')
                nft.reset_mock()
                # A changed limit lets the port's blocks go and judges again.
                driver.watch_ips({'installed': True, 'resources': [rule]})
                raised = blocking(max_ips=3, whitelist=['203.0.113.9'])
                with patch.object(Driver, 'blocked', return_value=({('203.0.113.6', '23456')}, True)):
                    driver.watch_ips({'installed': True, 'resources': [raised]})
                    self.assertIn('delete element inet node_manager_pm_block v4 { 203.0.113.6 . 23456 }', nft.call_args.kwargs['script'])
                    nft.reset_mock()
                    driver.watch_ips({'installed': True, 'resources': [raised]})
                    nft.assert_not_called()
                with patch.object(Driver, 'blocked', side_effect=Rejected('foreign', 'pm_conflict')):
                    driver.watch_ips({'installed': True, 'resources': [rule]})
                nft.assert_not_called()
                self.assertIn('23456', read(driver.ip_watch)['ports'], 'counting goes on')


class PmUnitStateTests(unittest.TestCase):
    SHOW = (b'Id=node-manager-pm.service\nLoadState=loaded\nActiveState=inactive\nFragmentPath=/etc/systemd/system/node-manager-pm.service\n'
            b'UnitFileState=static\nDropInPaths=\n\nId=node-manager-pm.timer\nLoadState=loaded\nActiveState=active\n'
            b'FragmentPath=/etc/systemd/system/node-manager-pm.timer\nUnitFileState=enabled\nDropInPaths=\n')

    def test_status_reads_both_units_in_one_call(self):
        with patch('pm.command') as command:
            command.return_value.stdout = self.SHOW
            states = Driver.unit_states()
        command.assert_called_once()
        self.assertEqual(states['node-manager-pm.timer']['UnitFileState'], 'enabled')
        self.assertEqual(states['node-manager-pm.service']['FragmentPath'], '/etc/systemd/system/node-manager-pm.service')
        self.assertTrue(Driver.timer_active(states))
        for state, enabled in (('disabled', False), ('masked', False), ('linked', False), ('enabled-runtime', True)):
            changed = {**states, 'node-manager-pm.timer': {**states['node-manager-pm.timer'], 'UnitFileState': state}}
            self.assertEqual(Driver.timer_active(changed), enabled, state)
        stopped = {**states, 'node-manager-pm.timer': {**states['node-manager-pm.timer'], 'ActiveState': 'inactive'}}
        self.assertFalse(Driver.timer_active(stopped))

    def test_units_match_uses_the_given_states(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            driver = Driver(root, root)
            for path, content in driver.unit_files():
                path.write_text(content)
            states = {path.name: {'LoadState': 'loaded', 'FragmentPath': str(path), 'DropInPaths': ''} for path, _ in driver.unit_files()}
            with patch.object(driver, 'unit_info') as unit_info:
                self.assertTrue(driver.units_match(states))
                states['node-manager-pm.timer']['DropInPaths'] = '/etc/systemd/system/node-manager-pm.timer.d/x.conf'
                self.assertFalse(driver.units_match(states))
            unit_info.assert_not_called()

    def test_a_missing_or_renamed_unit_is_refused(self):
        with patch('pm.command') as command:
            command.return_value.stdout = self.SHOW.split(b'\n\n')[0]
            with self.assertRaises(Rejected):
                Driver.unit_states()


class PmRefreshTests(unittest.TestCase):
    def test_changed_units_are_rewritten_and_the_table_rebuilt(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            driver = Driver(root, root)
            keep, stale = root / 'keep.service', root / 'stale.service'
            keep.write_text('keep\n');stale.write_text('old\n')
            driver.unit_files = lambda: [(keep, 'keep\n'), (stale, 'new\n')]
            state = {'installed': True, 'resources': []}
            with patch('pm.command') as command, patch.object(driver, 'reconcile') as reconcile:
                driver.refresh(state)
                self.assertEqual(stale.read_text(), 'new\n')
                command.assert_called_once_with('systemctl', 'daemon-reload')
                reconcile.assert_called_once_with(state)
                command.reset_mock();reconcile.reset_mock()
                driver.refresh({'installed': False, 'resources': []})
                command.assert_not_called();reconcile.assert_not_called()


class PmTests(unittest.TestCase):
    def test_month_end_and_expiry_use_utc_calendar_days(self):
        self.assertEqual(period_start(dt.date(2028, 2, 29), 31), '2028-02-29')
        self.assertEqual(period_start(dt.date(2026, 3, 30), 31), '2026-02-28')
        self.assertEqual(period_start(dt.date(2026, 3, 31), 31), '2026-03-31')
        self.assertEqual(period_start(dt.date(2026, 3, 31), 0), '')
        state = {'resources': [policy(expiry_date='2026-03-31')]}
        self.assertFalse(plan(state, dt.date(2026, 3, 31))['23456']['expired'])
        self.assertTrue(plan(state, dt.date(2026, 4, 1))['23456']['expired'])

    def test_existing_counters_preserved_and_renewal_reseeds_quota(self):
        today = dt.date(2026, 4, 1)
        active = plan({'resources': [policy()]}, today)
        expired = plan({'resources': [policy(expiry_date='2026-03-31')]}, today)
        values = {'23456': {'rx': GB, 'tx': 120}}
        name, epoch = 'node-manager/pm/' + 'a' * 32, 'b' * 16
        unchanged = batch(name, epoch, active, active, values, (), 'c' * 16)
        self.assertNotIn('add counter', unchanged)
        self.assertNotIn('delete quota', unchanged)
        renewed = batch(name, epoch, expired, active, values, (), 'c' * 16)
        self.assertNotIn('add counter', renewed)
        self.assertIn(f'over {GB // 2} bytes used {GB // 2} bytes', renewed)

    def test_a_quota_in_both_directions_is_reached_at_half_of_it_on_the_port(self):
        today = dt.date(2026, 4, 1)
        both = plan({'resources': [policy(quota_gb=300)]}, today)['23456']
        outbound = plan({'resources': [policy(quota_gb=300, quota_mode='out_only')]}, today)['23456']
        self.assertEqual((both['quota_bytes'], outbound['quota_bytes']), (150 * GB, 300 * GB))

    def test_a_checkpoint_of_an_earlier_quota_conversion_survives_a_reboot(self):
        state = {'installed': True, 'resources': [policy()]}
        old = plan(state, dt.date(2026, 4, 1))
        old['23456']['quota_bytes'] = GB
        saved = {'plan': old, 'layout': pm.LAYOUT - 1, 'fingerprint': 'a' * 64,
                 'values': {'23456': {'rx': 5, 'tx': 6}}}
        Driver.check_saved_state(state, saved)
        with self.assertRaises(Rejected):
            Driver.check_saved_state(state, {**saved, 'layout': pm.LAYOUT})

    def test_drops_come_before_quota_use_and_metering(self):
        today = dt.date(2026, 4, 1)
        name, epoch = 'node-manager/pm/' + 'a' * 32, 'b' * 16
        values = {'23456': {'rx': 0, 'tx': 0}}

        def rules(**change):
            script = batch(name, epoch, {}, plan({'resources': [policy(**change)]}, today), values, (), None)
            return [line for line in script.splitlines() if line.startswith('add rule') and ' output ' in line]

        limited = rules(egress_mbps=10)
        self.assertEqual(len(limited), 3)
        self.assertIn('limit rate over', limited[0])
        self.assertIn('quota name "quota_23456" drop', limited[1])
        self.assertTrue(limited[2].endswith('counter name "tx_23456"'))
        expired = rules(expiry_date='2026-03-31', egress_mbps=10)
        self.assertEqual(len(expired), 1)
        self.assertTrue(expired[0].endswith(' drop'))
        self.assertNotIn('counter', expired[0])

    def test_rules_of_an_earlier_layout_are_rebuilt_keeping_their_counters(self):
        state = {'installed': True, 'resources': [policy()]}
        target = plan(state, dt.date(2026, 4, 1))
        live = {'table': pm.TABLE, 'epoch': 'b' * 16}
        saved = {'plan': target, 'values': {'23456': {'rx': 5, 'tx': 6}}, 'boot': 'boot'}
        with tempfile.TemporaryDirectory() as directory:
            driver = Driver(pathlib.Path(directory))
            driver.boot_id = pathlib.Path(directory) / 'boot-id'
            driver.boot_id.write_text('boot')
            with patch.object(driver, 'inspect', return_value=live), patch.object(driver, 'settle', return_value=saved), \
                    patch.object(driver, 'sample', side_effect=lambda _live, current: current), \
                    patch.object(driver, 'expected_plan', return_value=target), \
                    patch.object(driver, 'replace') as replace:
                driver.reconcile(state)
                replace.assert_called_once_with(live, saved, target, set(), set())
                replace.reset_mock()
                saved['layout'] = pm.LAYOUT
                driver.reconcile(state)
                replace.assert_not_called()

    def test_legacy_rules_move_with_their_usage_only_after_an_upgrade_is_final(self):
        state = {'installed': True, 'resources': [policy()]}
        target = plan(state, dt.date(2026, 4, 1))
        live = {'table': pm.LEGACY_TABLE, 'epoch': 'b' * 16}
        saved = {'plan': target, 'layout': pm.LAYOUT, 'boot': 'boot',
                 'values': {'23456': {'rx': 5, 'tx': 6}}, 'quotas': {'23456': 900}}
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            driver = Driver(root / 'pm')
            driver.owner = 'node-manager/pm/' + 'a' * 32
            driver.boot_id = root / 'boot-id'
            driver.boot_id.write_text('boot')
            journal = root / 'component-recovery.json'
            journal.write_text('{}')
            with patch('pm.nft') as nft, patch('pm.secrets.token_hex', return_value='e' * 16), \
                    patch.object(driver, 'inspect', return_value=live), patch.object(driver, 'settle', return_value=saved), \
                    patch.object(driver, 'sample', side_effect=lambda _live, current: current), \
                    patch.object(driver, 'expected_plan', return_value=target):
                driver.reconcile(state)
                nft.assert_not_called()
                # An edit during the upgrade stays in the table a rollback can read.
                with patch.object(driver, 'inspect', return_value={'epoch': 'e' * 16}):
                    driver.replace(live, saved, target)
                script = nft.call_args.kwargs['script']
                self.assertIn(f'flush chain {pm.LEGACY_TABLE} input', script)
                self.assertNotIn(pm.TABLE, script)
                nft.reset_mock()
                journal.unlink()
                with patch.object(driver, 'inspect', side_effect=[live, {'epoch': 'e' * 16}]):
                    driver.reconcile(state)
            script = nft.call_args.kwargs['script'].splitlines()
            self.assertEqual(script[:3], [f'delete chain {pm.LEGACY_TABLE} epoch_{"b" * 16}', f'delete table {pm.LEGACY_TABLE}',
                                          f'create table {pm.TABLE} {{ comment "{driver.owner}"; }}'])
            self.assertIn(f'add counter {pm.TABLE} rx_23456 {{ packets 0 bytes 5; }}', script)
            self.assertIn(f'add counter {pm.TABLE} tx_23456 {{ packets 0 bytes 6; }}', script)
            self.assertIn(f'add quota {pm.TABLE} quota_23456 {{ over {GB // 2} bytes used 900 bytes; }}', script)
            self.assertFalse([line for line in script[2:] if pm.LEGACY_TABLE in line])

    def test_new_rules_wait_in_the_legacy_table_during_an_upgrade(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            driver = Driver(root / 'pm')
            self.assertEqual(driver.table(None), pm.TABLE)
            (root / 'component-recovery.json').write_text('{}')
            self.assertEqual(driver.table(None), pm.LEGACY_TABLE)
            self.assertEqual(driver.table({'table': pm.TABLE}), pm.TABLE)

    def test_both_tables_at_once_are_refused(self):
        tables = [{'table': {'family': family, 'name': 'node_manager_pm'}} for family in ('ip', 'inet')]
        with tempfile.TemporaryDirectory() as directory, patch('pm.entries', return_value=tables):
            with self.assertRaises(Rejected) as refused:
                Driver(pathlib.Path(directory)).inspect()
        self.assertEqual(refused.exception.code, 'pm_conflict')

    def test_a_reached_quota_survives_a_rebuild_unless_reset_or_changed(self):
        today = dt.date(2026, 4, 1)
        target = plan({'resources': [policy()]}, today)
        saved = {'plan': target, 'values': {'23456': {'rx': GB // 2 - 1400, 'tx': 0}}, 'quotas': {'23456': GB // 2}}

        def rebuilt(new, zero=()):
            with tempfile.TemporaryDirectory() as directory:
                driver = Driver(pathlib.Path(directory))
                driver.owner = 'node-manager/pm/' + 'a' * 32
                driver.boot_id = pathlib.Path(directory) / 'boot-id'
                driver.boot_id.write_text('boot')
                with patch('pm.nft') as nft, patch('pm.secrets.token_hex', return_value='e' * 16), \
                        patch.object(driver, 'inspect', return_value={'epoch': 'e' * 16}), patch.object(driver, 'settle'):
                    driver.replace(None, saved, new, zero, zero)
            return next(line for line in nft.call_args.kwargs['script'].splitlines() if 'add quota' in line)

        self.assertIn(f'used {GB // 2} bytes', rebuilt(target))
        self.assertIn('used 0 bytes', rebuilt(target, {'23456'}))
        self.assertIn(f'used {GB // 2 - 1400} bytes', rebuilt(plan({'resources': [policy(quota_gb=2)]}, today)))

    def test_retry_does_not_add_already_restored_usage_again(self):
        with tempfile.TemporaryDirectory() as directory:
            driver = Driver(pathlib.Path(directory))
            before = {'epoch': 'b' * 16, 'plan': {}}
            restored = {'epoch': 'c' * 16, 'rollback_of': before['epoch']}
            backup = {'installed': True, 'state': {'installed': True, 'resources': []},
                      'checkpoint': before, 'reset_port': '23456'}
            with patch.object(driver, 'inspect', return_value={'epoch': restored['epoch']}), \
                    patch.object(driver, 'settle', return_value=restored), \
                    patch.object(driver, 'verify') as verify, patch.object(driver, 'replace') as replace:
                driver.restore(backup)
            verify.assert_called_once_with(backup['state'], {})
            replace.assert_not_called()

    def test_maintenance_does_not_create_empty_usage_when_checkpoint_is_missing(self):
        with tempfile.TemporaryDirectory() as directory:
            driver = Driver(directory)
            boot = pathlib.Path(directory) / 'boot'
            boot.write_text('test boot')
            driver.boot_id = boot
            with patch.object(driver, 'inspect', return_value=None), patch.object(driver, 'replace') as replace:
                with self.assertRaises(Rejected) as error:
                    driver.reconcile({'installed': True, 'resources': [policy()]})
            self.assertEqual(error.exception.code, 'pm_drift')
            replace.assert_not_called()

    def test_local_disable_empty_uses_recoverable_controller_journal(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            driver = Driver(root, root)
            state = {'installed': True, 'resources': []}
            write(root / 'state.json', state)
            prior = {'epoch': 'b' * 16, 'plan': {}}

            def interrupt(_before):
                raise KeyboardInterrupt

            with patch.object(driver, 'local_lock', return_value=nullcontext()) as lock, \
                    patch('pm.entries', return_value=[]), \
                    patch.object(driver, 'verify', return_value=prior), \
                    patch.object(driver, 'restore', side_effect=interrupt):
                with self.assertRaises(KeyboardInterrupt):
                    driver.disable_empty()
            lock.assert_called_once_with(lock_writer=False)
            controller = Controller(root, driver, SPECS['pm'])
            journal = read(controller.journal)
            self.assertTrue(journal['local'])
            self.assertEqual(journal['phase'], 'prepared')
            self.assertEqual(read(controller.state), state)
            with patch('pm.entries', return_value=[]), patch.object(driver, 'inspect', return_value=None), \
                    patch.object(driver, 'settle', return_value=prior), \
                    patch.object(driver, 'restore_empty_runtime') as restore, \
                    patch.object(driver, 'verify', return_value=prior):
                self.assertEqual(controller.recover()['status'], 'rolled_back')
            restore.assert_called_once_with(None, prior, prior)
            self.assertEqual(read(controller.state), state)
            self.assertFalse(controller.journal.exists())

    def test_install_refuses_a_unit_from_another_systemd_search_path(self):
        with tempfile.TemporaryDirectory() as directory:
            driver = Driver(directory, pathlib.Path(directory))
            info = {'LoadState': 'loaded', 'FragmentPath': '/run/systemd/system/node-manager-pm.service',
                    'DropInPaths': '', 'ActiveState': 'inactive'}
            with patch.object(driver, 'unit_info', return_value=info), patch.object(driver, 'inspect') as inspect:
                with self.assertRaises(Rejected) as error:
                    driver.prepare('install', {}, {}, {})
            self.assertEqual(error.exception.code, 'pm_conflict')
            inspect.assert_not_called()

    def test_agent_checks_listener_ownership_and_managed_pm_dependencies(self):
        class Probe(FakeDriver):
            def runtime(self, state):
                return {str(r['port']): 'active' for r in state['resources']}

        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            snell = Controller(root / 'snell', Probe(), SPECS['snell'])
            pm = Controller(root / 'pm', FakeDriver(), SPECS['pm'])
            snell_state = {'installed': True, 'resources': []}
            pm_state = {'installed': True, 'resources': []}
            write(snell.state, snell_state)
            write(pm.state, pm_state)
            controllers = {'snell': snell, 'pm': pm}
            apply = {'expires': time.time() + 60, 'request': {
                'id': 'a' * 32, 'module': 'pm', 'action': 'apply',
                'payload': policy(), 'revision': revision(pm_state),
            }}
            self.assertEqual(execute_module_task(controllers, apply)['code'], 'pm_port')
            snell_state['resources'] = [{'port': 23456}]
            write(snell.state, snell_state)
            with patch('agent.execute_task', return_value={'status': 'succeeded'}) as execute:
                self.assertEqual(execute_module_task(controllers, apply)['status'], 'succeeded')
                execute.assert_called_once_with(pm, apply)
            pm_state['resources'] = [policy()]
            write(pm.state, pm_state)
            delete = {'expires': time.time() + 60, 'request': {
                'id': 'b' * 32, 'action': 'delete', 'payload': {'port': 23456}, 'revision': revision(snell_state),
            }}
            self.assertEqual(execute_module_task(controllers, delete)['code'], 'pm_dependency')
            self.assertEqual(read(snell.state), snell_state)

    def test_agent_deletes_unmetered_business_only_during_isolated_metering_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            snell = Controller(root, FakeDriver(), SPECS['snell'])
            sb = Controller(root / 'sb', FakeDriver(), SPECS['sb'])
            driver = Driver(root / 'pm', root / 'units')
            driver.owner = 'node-manager/pm/' + 'a' * 32
            meter = pm.PMController(driver.root, driver, SPECS['pm'])
            controllers = {'pm': meter, 'snell': snell, 'sb': sb}
            listeners = {'installed': True, 'resources': [{'port': 443}, {'port': 23456}]}
            rules = {'installed': True, 'resources': [policy()], 'access_provinces': ['广东省']}
            write(snell.state, listeners)
            write(meter.state, rules)

            def task(port=443, **payload):
                return {'expires': time.time() + 60, 'request': {
                    'id': 'c' * 32, 'action': 'delete', 'payload': {'port': port, **payload},
                    'revision': revision(listeners),
                }}

            def execute(port=443, **payload):
                return execute_module_task(controllers, task(port, **payload), allow_unmetered_delete=True)

            def check_access(state):
                self.assertEqual(state, rules)
                checked.append([r['port'] for r in read(snell.state)['resources']])

            checked = []
            with patch.object(driver, 'status', return_value=(True, {})), \
                    patch.object(driver, 'access_ready', return_value=False) as access_ready, \
                    patch.object(driver, 'sync_access', side_effect=check_access) as sync_access:
                self.assertEqual(execute()['code'], 'config_changed')
                access_ready.return_value = True
                self.assertEqual(execute_module_task(controllers, task())['code'], 'config_changed')
                self.assertEqual(execute(23456)['code'], 'config_changed')
                self.assertEqual(execute(pm_revision=revision(rules))['code'], 'config_changed')
                for pending in (meter.journal, driver.transition, sb.journal, snell.journal):
                    write(pending, {'id': 'd' * 32})
                    self.assertEqual(execute()['status'], 'rejected')
                    pending.unlink()
                sync_access.assert_not_called()
                self.assertEqual(read(snell.state), listeners)
                sync_access.side_effect = Rejected('访问规则已变化', 'pm_access')
                self.assertEqual(execute()['code'], 'pm_access')
                self.assertEqual(read(snell.state), listeners)
                sync_access.side_effect = check_access
                self.assertEqual(execute()['status'], 'succeeded')
                self.assertEqual(checked, [[443, 23456], [23456]])
                self.assertEqual(read(meter.state), rules)

    def test_agent_keeps_existing_rules_editable_while_their_service_is_down(self):
        class Stopped(FakeDriver):
            def runtime(self, state):
                return {str(r['port']): 'inactive' for r in state['resources']}

        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            snell = Controller(root / 'snell', Stopped(), SPECS['snell'])
            pm = Controller(root / 'pm', FakeDriver(), SPECS['pm'])
            write(snell.state, {'installed': True, 'resources': [{'port': 23456}]})
            pm_state = {'installed': True, 'resources': []}
            write(pm.state, pm_state)
            controllers = {'snell': snell, 'pm': pm}
            apply = {'expires': time.time() + 60, 'request': {
                'id': 'a' * 32, 'module': 'pm', 'action': 'apply',
                'payload': policy(), 'revision': revision(pm_state),
            }}
            self.assertEqual(execute_module_task(controllers, apply)['code'], 'pm_port')
            write(pm.state, {'installed': True, 'resources': [policy()]})
            with patch('agent.execute_task', return_value={'status': 'succeeded'}) as execute:
                self.assertEqual(execute_module_task(controllers, apply)['status'], 'succeeded')
                execute.assert_called_once_with(pm, apply)
            write(snell.state, {'installed': True, 'resources': []})
            self.assertEqual(execute_module_task(controllers, apply)['code'], 'pm_port')
