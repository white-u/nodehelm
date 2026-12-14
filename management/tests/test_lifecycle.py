import contextlib
import io
import importlib.util
import json
import pathlib
import sqlite3
import sys
import tempfile
import time
import types
import unittest
from unittest.mock import Mock, patch

MANAGEMENT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MANAGEMENT))
import install

sys.path.insert(0, str(MANAGEMENT.parent / 'scripts'))
spec = importlib.util.spec_from_file_location('hub_lifecycle', MANAGEMENT.parent / 'scripts/hub-lifecycle.py')
hub_lifecycle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hub_lifecycle)


COMPONENT_FILES = frozenset(path.name for path in MANAGEMENT.iterdir() if path.suffix in ('.py', '.json') and not path.name.startswith('.'))
OLDER_FILES = COMPONENT_FILES - {'core_assets.json'}


class ComponentLifecycleTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = pathlib.Path(temp.name) / 'state'
        self.code = pathlib.Path(temp.name) / 'code'
        install.prepare_directories(self.root, self.code, self.root.parent.stat().st_uid)
        self.purge_journal = self.root.parent / 'purge.json'
        self.units = self.root.parent / 'units'
        self.units.mkdir()
        # Every system path the component touches, so a root test run on a real node changes nothing.
        context = patch.multiple(install, ROOT=self.root, CODE=self.code, UNITS=self.units,
                                 PURGE_JOURNAL=self.purge_journal, COMMAND=self.units / 'nodehelm',
                                 LIFECYCLE_LOCK=self.units / 'lifecycle-run.lock')
        context.start()
        self.addCleanup(context.stop)
        self.before = {name: b'# previous\n' for name in OLDER_FILES}
        self.after = {name: b'# next\n' for name in COMPONENT_FILES}
        self.before_manifest = {name: install.digest(data) for name, data in self.before.items()}
        self.after_manifest = {name: install.digest(data) for name, data in self.after.items()}
        install.write_version(self.before_manifest, self.before)
        self.binding = {'server': 'https://panel.example.com', 'credential': 'test'}

    def test_unknown_manifest_entry_and_symlink_are_refused(self):
        with self.assertRaises(ValueError):
            install.manifest({**self.after_manifest, '../other': 'a' * 64})
        path = self.code / 'pm.py'
        path.unlink()
        path.symlink_to(self.code / 'agent.py')
        with self.assertRaises(ValueError):
            install.check_current(self.before_manifest)

    def test_downgrade_to_a_component_without_provinces_requires_clearing_selection(self):
        path = self.root / 'pm' / 'state.json'
        path.parent.mkdir(mode=0o700)
        old = {name: digest for name, digest in self.before_manifest.items() if name != 'pm_geo.py'}
        install.write_json(path, {'installed': True, 'provinces': ['广东省'], 'resources': []})
        with self.assertRaisesRegex(ValueError, '清空并确认省级白名单'):
            install.check_province_downgrade(self.after_manifest, old)
        install.check_province_downgrade(self.after_manifest, self.after_manifest)
        install.write_json(path, {'installed': True, 'resources': []})
        install.check_province_downgrade(self.after_manifest, old)

    def test_downgrade_removes_province_cache_before_the_old_component_runs(self):
        pm = self.root / 'pm'
        pm.mkdir(mode=0o700)
        cache = ('ip2region_v4.xdb', 'ip2region_v6.xdb', '.ip2region_v4.xdb.part',
                 '.ip2region_v6.xdb.failed', '.geo-refresh.lock')
        persistent = {'state.json': b'{"installed":true,"resources":[{"port":10086}]}',
                      'checkpoint.json': b'{"counters":{"10086":42}}', 'local-note': b'keep'}
        for name in cache:
            install.write_file(pm / name, b'cache')
        for name, data in persistent.items():
            install.write_file(pm / name, data)
        old = {name: data for name, data in self.before.items() if name != 'pm_geo.py'}
        old_manifest = {name: install.digest(data) for name, data in old.items()}

        def stop(_record):
            self.assertTrue(all((pm / name).is_file() for name in cache))

        def refresh():
            install.check_current(old_manifest)
            self.assertEqual({path.name: path.read_bytes() for path in pm.iterdir()}, persistent)

        with patch.object(install, 'check_agent_unit', return_value={'ActiveState': 'active'}), \
                patch.object(install, 'pm_info', return_value=({}, False)), \
                patch.object(install, 'maintenance', return_value={'owned': True}), \
                patch.object(install, 'stop_runtimes', side_effect=stop) as stopped, \
                patch.object(install, 'refresh_instances', side_effect=refresh) as refreshed, \
                patch.object(install, 'start_runtimes'), contextlib.redirect_stdout(io.StringIO()):
            install.change(self.binding, self.before_manifest, old_manifest, old)
        stopped.assert_called_once()
        refreshed.assert_called_once()

    def test_province_cache_cleanup_refuses_symlinks_before_removing_files(self):
        pm = self.root / 'pm'
        pm.mkdir(mode=0o700)
        cache = pm / 'ip2region_v4.xdb'
        install.write_file(cache, b'cache')
        target = self.root / 'external'
        install.write_file(target, b'keep')
        symlink = pm / 'ip2region_v6.xdb'
        symlink.symlink_to(target)

        with self.assertRaisesRegex(ValueError, '独立普通文件'):
            install.remove_pm_geo_cache()

        self.assertEqual(cache.read_bytes(), b'cache')
        self.assertTrue(symlink.is_symlink())
        self.assertEqual(target.read_bytes(), b'keep')

    def test_component_switch_inventories_access_unit_without_stopping_it(self):
        pm = types.SimpleNamespace(SERVICE_UNIT='service', TIMER_UNIT='timer', ACCESS_UNIT='access')
        units = {install.PM_SERVICE: pm.SERVICE_UNIT, install.PM_TIMER: pm.TIMER_UNIT,
                 install.PM_ACCESS_SERVICE: pm.ACCESS_UNIT}
        for name, body in units.items():
            install.write_file(self.units / name, body.encode(), 0o644)
        current = {'pm.py': 'a' * 64, 'pm_access.py': 'b' * 64}

        def info(name):
            return {'LoadState': 'loaded' if (self.units / name).is_file() else 'not-found',
                    'ActiveState': 'active' if name == install.PM_TIMER else 'inactive'}

        with patch.dict(sys.modules, {'pm': pm}), patch.object(install, 'unit_info', side_effect=info), \
                patch.object(install, 'ctl') as ctl:
            expected, timer = install.pm_info(current)
            self.assertEqual(expected, {name: install.digest(body.encode()) for name, body in units.items()})
            record = {'pm_units': expected, 'pm_timer': timer}
            install.stop_runtimes(record)
            install.start_pm(record)
            self.assertEqual([call.args for call in ctl.call_args_list], [
                ('stop', install.PM_TIMER), ('stop', install.SERVICE), ('start', install.PM_TIMER)])
            with self.assertRaisesRegex(ValueError, install.PM_ACCESS_SERVICE):
                install.check_pm_units({name: sha for name, sha in expected.items()
                                        if name != install.PM_ACCESS_SERVICE})
            install.write_file(self.units / install.PM_ACCESS_SERVICE, b'changed', 0o644)
            with self.assertRaisesRegex(ValueError, install.PM_ACCESS_SERVICE):
                install.check_pm_units(expected)
            (self.units / install.PM_ACCESS_SERVICE).unlink()
            without_access, _ = install.pm_info(current)
            self.assertNotIn(install.PM_ACCESS_SERVICE, without_access)

    def test_access_downgrade_waits_for_confirmed_clear(self):
        directory = self.root / 'pm'
        directory.mkdir(mode=0o700)
        state = directory / 'state.json'
        plan = directory / install.PM_ACCESS_PLAN
        before, after = {'pm_access.py': 'a' * 64}, {}
        install.write_json(state, {'installed': True, 'access_provinces': ['广东省']})
        with self.assertRaisesRegex(ValueError, '清空并确认省级访问规则'):
            install.check_access_downgrade(before, after)
        install.write_json(state, {'installed': True})
        install.write_json(plan, {'provinces': ['广东省']})
        with self.assertRaisesRegex(ValueError, '清空并确认省级访问规则'):
            install.check_access_downgrade(before, after)
        self.assertEqual(install.read_json(plan), {'provinces': ['广东省']})

    def test_orphaned_access_drop_in_blocks_downgrade_and_purge(self):
        directory = self.units / 'node-manager-fw-12345.service.d'
        directory.mkdir()
        local = directory / '10-local.conf'
        local.write_text('# keep')
        access = directory / install.PM_ACCESS_DROP_IN
        access.symlink_to(directory / 'missing')
        before, after = {'pm_access.py': 'a' * 64}, {}

        with patch.object(install, 'unit_info', return_value={'LoadState': 'not-found'}), \
                patch.object(install, 'ctl', return_value=types.SimpleNamespace(stdout='')):
            with self.assertRaisesRegex(ValueError, '仍有 PM 访问控制启动依赖'):
                install.check_access_downgrade(before, after)
            with self.assertRaisesRegex(ValueError, '仍有 PM 访问控制启动依赖'):
                install.check_purge_runtimes(False)
            self.assertTrue(access.is_symlink())
            access.unlink()
            self.assertTrue(install.check_access_downgrade(before, after))
            install.check_purge_runtimes(False)
        self.assertEqual(local.read_text(), '# keep')

    def test_downgrade_removes_cleared_access_unit_before_starting_old_code(self):
        unit = self.units / install.PM_ACCESS_SERVICE
        body = b'owned PM boot unit'
        install.write_file(unit, body, 0o644)
        expected = {unit.name: install.digest(body)}
        old = {name: data for name, data in self.before.items() if name != 'pm_access.py'}
        old_manifest = {name: install.digest(data) for name, data in old.items()}

        def stop(_record):
            self.assertTrue(unit.is_file())

        def command(*args):
            if args == ('disable', '--now', unit.name):
                self.assertEqual(install.read_json(self.root / install.JOURNAL)['phase'], 'switching')
                install.check_current(self.before_manifest)

        def refresh():
            install.check_current(old_manifest)
            self.assertFalse(unit.exists())

        with patch.object(install, 'check_agent_unit', return_value={'ActiveState': 'active'}), \
                patch.object(install, 'pm_info', return_value=(expected, False)), \
                patch.object(install, 'maintenance', return_value={'owned': True}), \
                patch.object(install, 'stop_runtimes', side_effect=stop), \
                patch.object(install, 'refresh_instances', side_effect=refresh), \
                patch.object(install, 'unit_info', side_effect=lambda _: {'LoadState': 'loaded' if unit.exists() else 'not-found'}), \
                patch.object(install, 'nft_table_names', return_value={('inet', 'node_manager_pm')}), \
                patch.object(install, 'ctl', side_effect=command) as ctl, \
                patch.object(install, 'start_runtimes'), contextlib.redirect_stdout(io.StringIO()):
            install.change(self.binding, self.before_manifest, old_manifest, old)
        self.assertEqual([call.args for call in ctl.call_args_list], [
            ('disable', '--now', unit.name), ('daemon-reload',)])

    def test_access_plan_is_accepted_in_purge_preflight(self):
        directory = self.root / 'pm'
        directory.mkdir(mode=0o700)
        install.write_json(directory / 'state.json', {'installed': True, 'resources': []})
        install.write_json(directory / install.PM_ACCESS_PLAN, {'provinces': ['广东省']})
        install.purge_plan(preflight=True)

    def test_unverified_receipt_refuses_before_service_changes(self):
        install.write_json(self.root / 'pending-result.json', {'id': 'still-pending'})
        with patch.object(install, 'check_agent_unit', return_value={'ActiveState': 'active'}), \
                patch.object(install, 'stop_runtimes') as stop:
            with self.assertRaisesRegex(ValueError, '回执'):
                install.change(self.binding, self.before_manifest, self.after_manifest, self.after)
        stop.assert_not_called()

    def test_failed_start_restores_previous_release_and_drops_its_backup(self):
        phases = []

        def start(_record, _binding):
            phases.append(install.read_json(self.root / install.JOURNAL)['phase'])
            if len(phases) == 1:
                install.check_current(self.after_manifest)
                raise ValueError('new agent unhealthy')
            install.check_current(self.before_manifest)

        with patch.object(install, 'check_agent_unit', return_value={'ActiveState': 'active'}), \
                patch.object(install, 'pm_info', return_value=({}, False)), \
                patch.object(install, 'maintenance', return_value={'owned': True}), \
                patch.object(install, 'stop_runtimes'), \
                patch.object(install, 'start_runtimes', side_effect=start):
            with self.assertRaisesRegex(ValueError, '已恢复原版本'):
                install.change(self.binding, self.before_manifest, self.after_manifest, self.after)
        self.assertEqual(phases, ['starting', 'starting'])
        self.assertFalse((self.root / install.JOURNAL).exists())
        self.assertEqual(list((self.root / 'component-backups').iterdir()), [])
        self.assertEqual(install.read_json(self.root / install.MANIFEST), self.before_manifest)

    def test_successful_upgrade_keeps_no_backup(self):
        with patch.object(install, 'check_agent_unit', return_value={'ActiveState': 'active'}), \
                patch.object(install, 'pm_info', return_value=({}, False)), \
                patch.object(install, 'maintenance', return_value={'owned': True}), \
                patch.object(install, 'stop_runtimes'), patch.object(install, 'start_runtimes'), \
                contextlib.redirect_stdout(io.StringIO()) as shown:
            install.change(self.binding, self.before_manifest, self.after_manifest, self.after)
        self.assertIn('已升级', shown.getvalue())
        self.assertFalse((self.root / install.JOURNAL).exists())
        self.assertEqual(list((self.root / 'component-backups').iterdir()), [])
        self.assertEqual(install.read_json(self.root / install.MANIFEST), self.after_manifest)

    def test_failed_instance_refresh_restores_previous_release(self):
        refreshed = []

        def refresh():
            refreshed.append(install.read_json(self.root / install.MANIFEST))
            if len(refreshed) == 1:
                raise ValueError('template rejected')

        with patch.object(install, 'check_agent_unit', return_value={'ActiveState': 'active'}), \
                patch.object(install, 'pm_info', return_value=({}, False)), \
                patch.object(install, 'maintenance', return_value={'owned': True}), \
                patch.object(install, 'stop_runtimes'), patch.object(install, 'start_runtimes') as start, \
                patch.object(install, 'refresh_instances', side_effect=refresh):
            with self.assertRaisesRegex(ValueError, '已恢复原版本'):
                install.change(self.binding, self.before_manifest, self.after_manifest, self.after)
        # The second pass rewrites instances for the restored code, then only that starts.
        self.assertEqual(refreshed, [self.after_manifest, self.before_manifest])
        self.assertEqual(start.call_count, 1)
        install.check_current(self.before_manifest)

    def test_failed_upgrade_keeps_original_instance_set_until_verified(self):
        driver = Mock(module='snell')
        driver.runtime_ports.return_value = [12345]
        driver.running.return_value = False
        driver.unit.side_effect = lambda port: f'node-manager-snell-{port}.service'
        unit_path = self.units / driver.unit(12345)
        metadata = {'LoadState': 'loaded', 'FragmentPath': str(unit_path),
                    'DropInPaths': str(self.units / (unit_path.name + '.d') / install.PM_ACCESS_DROP_IN)}
        driver.unit_metadata.return_value = {12345: metadata}
        driver.unit_matches.return_value = True
        driver.verify.side_effect = OSError('not ready')
        state = {'resources': [{'port': 12345}, {'port': 12346}]}
        with patch.object(install, 'managed_states', return_value=[(driver, state)]), \
                patch.object(install, 'check_agent_unit', return_value={'ActiveState': 'active'}), \
                patch.object(install, 'pm_info', return_value=({}, False)), \
                patch.object(install, 'maintenance', return_value={'owned': True}), \
                patch.object(install, 'stop_runtimes'), patch.object(install, 'start_runtimes') as start, \
                patch.object(install, 'unit_info', return_value={'LoadState': 'loaded'}), \
                patch.object(install, 'ctl') as ctl, \
                patch.object(install, 'refresh_instances', side_effect=[ValueError('bind failed'), None, None]):
            with self.assertRaisesRegex(ValueError, '升级未完成'):
                install.change(self.binding, self.before_manifest, self.after_manifest, self.after)
            record = install.read_json(self.root / install.JOURNAL)
            self.assertEqual(record['active_instances'], {'snell': [12345]})
            self.assertEqual(record['phase'], 'starting')
            start.assert_not_called()
            driver.verify.side_effect = None
            install.restore_before(record, self.binding)
        self.assertEqual([call.args for call in ctl.call_args_list], [
            (action, 'node-manager-snell-12345.service')
            for _ in range(2) for action in ('stop', 'reset-failed', 'start')
        ])
        driver.unit_metadata.assert_called_with([12345])
        driver.unit_matches.assert_called_with(12345, metadata, True)
        driver.verify.assert_called_with({'resources': [{'port': 12345}]}, {'port': 12345})
        self.assertFalse((self.root / install.JOURNAL).exists())
        self.assertEqual((self.code / 'install.py').read_bytes(), self.before['install.py'])
        start.assert_called_once()

    def test_manual_instance_edit_stops_the_upgrade_before_anything_changes(self):
        with patch.object(install, 'check_agent_unit', return_value={'ActiveState': 'active'}), \
                patch.object(install, 'pm_info', return_value=({}, False)), \
                patch.object(install, 'check_unmodified', side_effect=ValueError('实例配置被手工修改')), \
                patch.object(install, 'stop_runtimes') as stop, patch.object(install, 'maintenance') as lease:
            with self.assertRaisesRegex(ValueError, '手工修改'):
                install.change(self.binding, self.before_manifest, self.after_manifest, self.after)
        stop.assert_not_called()
        lease.assert_not_called()
        install.check_current(self.before_manifest)

    def test_manifest_follows_the_release_without_an_installer_change(self):
        added = {**self.after_manifest, 'new_module.py': 'a' * 64}
        self.assertEqual(install.manifest(added), added)
        for invalid in ({'new_module.py': 'a' * 64}, {'agent.py': 'short'}, {'agent.py': 'a' * 64, 'a/b.py': 'a' * 64}, {'agent.py': 'a' * 64, 'run.sh': 'a' * 64}, []):
            with self.assertRaises(ValueError):
                install.manifest(invalid)

    def test_switch_removes_files_the_new_release_dropped(self):
        added = {'agent.py': b'# a\n', 'new_module.py': b'# n\n'}
        added_manifest = {name: install.digest(data) for name, data in added.items()}
        install.write_version(added_manifest, added)
        self.assertEqual(sorted(path.name for path in self.code.iterdir()), ['agent.py', 'new_module.py'])
        install.write_version(self.before_manifest, self.before)
        self.assertFalse((self.code / 'new_module.py').exists())
        install.check_current(self.before_manifest)

    def test_lost_lease_response_retains_prepared_token(self):
        with patch.object(install, 'check_agent_unit', return_value={'ActiveState': 'active'}), \
                patch.object(install, 'pm_info', return_value=({}, False)), \
                patch.object(install, 'maintenance', side_effect=[TimeoutError(), {'owned': True}]), \
                patch.object(install, 'stop_runtimes') as stop:
            with self.assertRaises(TimeoutError):
                install.change(self.binding, self.before_manifest, self.after_manifest, self.after)
        stop.assert_not_called()
        record = install.read_json(self.root / install.JOURNAL)
        self.assertEqual(record['phase'], 'prepared')
        self.assertRegex(record['token'], r'^[0-9a-f]{64}$')

    def test_uninstall_default_preserves_business_files_and_state(self):
        units = self.root / 'units'
        units.mkdir()
        install.write_file(units / install.SERVICE, install.SERVICE_UNIT.encode(), 0o644)
        business = self.code / 'snell-server'
        business.write_bytes(b'preserve me')
        state = self.root / 'state.json'
        install.write_json(state, {'installed': True, 'resources': [{'port': 1234}]})
        with patch.object(install, 'UNITS', units), \
                patch.object(install, 'unit_info', return_value={}), patch.object(install, 'ctl') as ctl:
            install.uninstall(types.SimpleNamespace(purge=False))
        self.assertEqual(business.read_bytes(), b'preserve me')
        self.assertTrue(state.exists())
        self.assertFalse((units / install.SERVICE).exists())
        self.assertNotIn(install.PM_TIMER, [arg for call in ctl.call_args_list for arg in call.args])

    def test_purge_retries_partial_deletion_after_legacy_rollback_with_disabled_pm(self):
        legacy = {name: (MANAGEMENT / name).read_bytes() for name in OLDER_FILES}
        install.write_version({name: install.digest(data) for name, data in legacy.items()}, legacy)
        pm = self.root / 'pm'
        pm.mkdir(mode=0o700)
        install.write_json(pm / 'owner.json', 'previous pm owner')
        install.write_json(pm / 'state.json', {'installed': False, 'resources': []})
        absent_pm = {'nftables': [{'table': {'family': 'inet', 'name': 'unrelated'}}]}
        live_pm = {'nftables': [{'table': {'family': 'ip', 'name': 'node_manager_pm'}}]}
        nft = types.SimpleNamespace(returncode=0, stdout=json.dumps(live_pm))
        args = types.SimpleNamespace(purge=True)
        real_remove = install.remove

        def interrupt(path):
            real_remove(path)
            if path == self.code / 'agent.py':
                raise KeyboardInterrupt

        with patch.object(install, 'unit_info', return_value={}), \
                patch.object(install, 'ctl', return_value=types.SimpleNamespace(stdout='')), \
                patch.object(install.subprocess, 'run', return_value=nft) as command:
            with self.assertRaisesRegex(ValueError, '仍存在受管 PM 表'):
                install.uninstall(args)
            for name in ('node_manager_pm', 'node_manager_pm_block', 'node_manager_pm_access'):
                nft.stdout = json.dumps({'nftables': [{'table': {'family': 'inet', 'name': name}}]})
                with self.assertRaisesRegex(ValueError, '仍存在受管 PM 表'):
                    install.uninstall(args)
            self.assertFalse(self.purge_journal.exists())
            self.assertTrue((self.code / 'agent.py').exists())
            nft.stdout = json.dumps(absent_pm)
            with patch.object(install, 'remove', side_effect=interrupt):
                with self.assertRaises(KeyboardInterrupt):
                    install.uninstall(args)
            self.assertFalse((self.code / 'agent.py').exists())
            self.assertTrue(self.purge_journal.is_file())
            # On retry the retained PM owner still has to be checked against nftables.
            nft.stdout = json.dumps(live_pm)
            with self.assertRaisesRegex(ValueError, '仍存在受管 PM 表'):
                install.uninstall(args)
            nft.stdout = json.dumps(absent_pm)
            install.uninstall(args)
        command.assert_called_with(('nft', '-j', '-n', 'list', 'tables'),
                                   capture_output=True, text=True, stdin=install.subprocess.DEVNULL,
                                   timeout=15, env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C'})
        self.assertFalse(self.code.exists())
        self.assertFalse(self.root.exists())
        self.assertFalse(self.purge_journal.exists())

    def test_pm_transition_during_pause_restores_old_runtimes_without_switching(self):
        pm = self.root / 'pm'
        pm.mkdir(mode=0o700)
        pending = pm / 'nft-transition.json'

        def stop(_record):
            self.assertEqual(install.read_json(self.root / install.JOURNAL)['phase'], 'paused')
            install.write_json(pending, {'epoch': 'keep for module recovery'})

        with patch.object(install, 'check_agent_unit', return_value={'ActiveState': 'active'}), \
                patch.object(install, 'pm_info', return_value=({}, False)), \
                patch.object(install, 'check_pm_units'), \
                patch.object(install, 'maintenance', return_value={'owned': True}), \
                patch.object(install, 'stop_runtimes', side_effect=stop), \
                patch.object(install, 'start_runtimes') as start:
            with self.assertRaisesRegex(ValueError, '已恢复原版本'):
                install.change(self.binding, self.before_manifest, self.after_manifest, self.after)
        start.assert_called_once()
        self.assertTrue(pending.exists())
        self.assertFalse((self.root / install.JOURNAL).exists())
        install.check_current(self.before_manifest)

    def test_recover_discards_interrupted_unpublished_version_backup(self):
        write_file = install.write_file

        def interrupt(path, data, mode=0o600):
            write_file(path, data, mode)
            if path.parent.name == 'before':
                raise KeyboardInterrupt

        with patch.object(install, 'check_agent_unit', return_value={'ActiveState': 'active'}), \
                patch.object(install, 'pm_info', return_value=({}, False)), \
                patch.object(install, 'write_file', side_effect=interrupt), \
                patch.object(install, 'maintenance') as maintenance:
            with self.assertRaises(KeyboardInterrupt):
                install.change(self.binding, self.before_manifest, self.after_manifest, self.after)
        maintenance.assert_not_called()
        self.assertEqual(install.read_json(self.root / install.JOURNAL)['phase'], 'backing_up')
        install.component_action(types.SimpleNamespace(action='recover', offline=False))
        self.assertFalse((self.root / install.JOURNAL).exists())
        self.assertEqual(list((self.root / 'component-backups').iterdir()), [])
        install.check_current(self.before_manifest)


class HubListenTests(unittest.TestCase):
    def test_follows_the_port_the_service_was_installed_with(self):
        shown = 'ExecStart={ path=/opt/x/monitor-hub ; argv[]=/opt/x/monitor-hub --listen 127.0.0.1:39911 --db /d ; }\n'
        with patch.object(hub_lifecycle, 'ctl', return_value=shown):
            self.assertEqual(hub_lifecycle.service_listen('node-manager-hub.service'), '127.0.0.1:39911')

    def test_falls_back_to_the_default_port_before_installation(self):
        with patch.object(hub_lifecycle, 'ctl', return_value='ExecStart=\n'):
            self.assertEqual(hub_lifecycle.service_listen('node-manager-hub.service'), '127.0.0.1:9911')


class HubPurgeTests(unittest.TestCase):
    def hub(self, root):
        hub = object.__new__(hub_lifecycle.Hub)
        hub.database = root / 'data' / 'hub.db'
        hub.database.parent.mkdir()
        (hub.database.parent / 'themes').mkdir()
        (hub.database.parent / 'themes' / 'index.html').write_text('x')
        return hub

    def test_data_directory_and_themes_go_together(self):
        with tempfile.TemporaryDirectory() as directory:
            hub = self.hub(pathlib.Path(directory))
            hub.remove_data_directories()
            self.assertFalse(hub.database.parent.exists())
            hub.remove_data_directories()

    def test_real_directory_behind_a_systemd_symlink_also_goes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            hub = self.hub(root)
            real = hub.database.parent.rename(root / 'private')
            (root / 'data').symlink_to(real)
            hub.remove_data_directories()
            self.assertFalse(real.exists())
            self.assertFalse((root / 'data').is_symlink())

    def test_files_it_does_not_own_are_kept(self):
        with tempfile.TemporaryDirectory() as directory:
            hub = self.hub(pathlib.Path(directory))
            other = hub.database.parent / 'other.txt'
            other.write_text('mine')
            hub.remove_data_directories()
            self.assertEqual(other.read_text(), 'mine')
            self.assertFalse((hub.database.parent / 'themes').exists())

    def test_tools_go_with_their_bytecode_cache_but_not_foreign_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            hub = object.__new__(hub_lifecycle.Hub)
            hub.binary = root / 'monitor-hub'
            cache = root / 'tools' / '__pycache__'
            cache.mkdir(parents=True)
            (cache / 'hub_health.cpython-313.pyc').write_bytes(b'x')
            with patch.object(hub_lifecycle, 'COMMAND_LINK', root / 'nodehelm-hub'):
                hub.remove_local_command()
                self.assertFalse((root / 'tools').exists())
                cache.mkdir(parents=True)
                (cache / 'hub_health.cpython-313.pyc').write_bytes(b'x')
                (cache / 'other.cpython-313.pyc').write_bytes(b'mine')
                with contextlib.redirect_stdout(io.StringIO()):
                    hub.remove_local_command()
            self.assertEqual(sorted(path.name for path in cache.iterdir()), ['other.cpython-313.pyc'])


class HubLifecycleTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = pathlib.Path(temp.name).resolve()
        self.binary = self.root / 'monitor-hub'
        self.binary.write_bytes(b'backup binary')
        self.database = self.root / 'live.db'
        self.connection = sqlite3.connect(self.database)
        self.addCleanup(self.connection.close)
        self.connection.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE setting (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            INSERT INTO setting VALUES ('test', 'committed in WAL');
            CREATE TABLE managed_node (snapshot TEXT);
            INSERT INTO managed_node VALUES ('encrypted');
            CREATE TABLE managed_operation (status TEXT, expires INTEGER);
            CREATE TABLE managed_maintenance (expires INTEGER);
        """)
        self.key = self.database.with_name(self.database.name + '.management.key')

    def test_snapshot_keeps_committed_wal_and_rejects_key_tampering(self):
        hub_lifecycle.replace_file(self.key, data=b'k' * 32)
        backup = hub_lifecycle.snapshot(self.root, self.binary, self.database, 'node-manager-test.service')
        self.assertEqual(hub_lifecycle.verify_backup(backup)['unit'], 'node-manager-test.service')
        with contextlib.closing(hub_lifecycle.read_only(backup / 'hub.db')) as db:
            self.assertEqual(db.execute("SELECT value FROM setting WHERE key='test'").fetchone(), ('committed in WAL',))
        hub_lifecycle.replace_file(backup / 'hub.db.management.key', data=b'z' * 32)
        with self.assertRaisesRegex(ValueError, '校验失败'):
            hub_lifecycle.verify_backup(backup)

    def test_full_removal_deletes_verified_backups_and_keeps_the_rest(self):
        hub_lifecycle.replace_file(self.key, data=b'k' * 32)
        workspace = self.root / 'backups'
        workspace.mkdir(mode=0o700)
        backups = [hub_lifecycle.snapshot(workspace, self.binary, self.database, 'node-manager-test.service')
                   for _ in range(2)]
        hub = object.__new__(hub_lifecycle.Hub)
        hub.workspace, hub.unit = workspace, 'node-manager-test.service'
        hub.remove_backups()
        self.assertFalse(workspace.exists())
        workspace.mkdir(mode=0o700)
        tampered = hub_lifecycle.snapshot(workspace, self.binary, self.database, 'node-manager-test.service')
        (tampered / 'hub.db').write_bytes(b'changed')
        other = workspace / 'notes.txt'
        other.write_text('mine')
        verified = hub_lifecycle.snapshot(workspace, self.binary, self.database, 'node-manager-test.service')
        foreign = hub_lifecycle.snapshot(workspace, self.binary, self.database, 'node-manager-other.service')
        with contextlib.redirect_stdout(io.StringIO()) as shown:
            hub.remove_backups()
        self.assertFalse(verified.exists())
        self.assertTrue(tampered.exists() and other.exists() and foreign.exists())
        self.assertIn('notes.txt', shown.getvalue())
        self.assertFalse(any(path.exists() for path in backups))

    def test_snapshot_rejects_missing_key_when_encrypted_data_exists(self):
        with self.assertRaisesRegex(ValueError, '配套密钥'):
            hub_lifecycle.snapshot(self.root, self.binary, self.database, 'node-manager-test.service')

    def test_idle_refuses_delivered_task_and_active_node_lease(self):
        with self.connection:
            self.connection.execute('INSERT INTO managed_operation VALUES (?,?)', ('delivered', 0))
        with self.assertRaisesRegex(ValueError, '未完成'):
            hub_lifecycle.ensure_idle(self.database)
        with self.connection:
            self.connection.execute('DELETE FROM managed_operation')
            self.connection.execute('INSERT INTO managed_maintenance VALUES (?)', (int(time.time()) + 60,))
        with self.assertRaisesRegex(ValueError, '正在维护'):
            hub_lifecycle.ensure_idle(self.database)

    def test_failed_upgrade_restores_binary_key_and_stopped_database(self):
        args = types.SimpleNamespace(unit='node-manager-test.service', binary=self.binary,
                                     db=self.database, health='http://127.0.0.1:9911/api/me', backups=self.root,
                                     action='upgrade', candidate=self.root / 'new-monitor-hub')
        with patch.object(hub_lifecycle, 'STATE', self.root):
            hub = hub_lifecycle.Hub(args)
        hub.state.mkdir()
        hub_lifecycle.replace_file(self.key, data=b'k' * 32)
        args.candidate.write_bytes(b'#!/bin/sh\nprintf "node-manager-hub-lifecycle-v1\\n"\n')
        args.sha256 = hub_lifecycle.sha256(args.candidate)
        # Simulate an inactive service while using the real files and SQLite backup path.
        self.connection.close()
        regular = hub_lifecycle.regular

        def binary_owner(path, private=False):
            meta = regular(path, private)
            return types.SimpleNamespace(st_uid=0, st_gid=meta.st_gid, st_mode=meta.st_mode) if path == self.binary else meta

        observations = []

        def start():
            with contextlib.closing(hub_lifecycle.read_only(self.database)) as db:
                value = db.execute('SELECT value FROM setting WHERE key=?', (hub_lifecycle.GATE,)).fetchone()
            observations.append((self.binary.read_bytes(), value, self.key.read_bytes()))
            if value:
                raise ValueError('candidate could not bind')

        with patch.object(hub_lifecycle, 'regular', side_effect=binary_owner), \
                patch.object(hub_lifecycle.os, 'fchown'), patch.object(hub, 'info', return_value={'ActiveState': 'active'}), \
                patch.object(hub, 'prepare_guard'), patch.object(hub, 'check_stopped'), \
                patch.object(hub, 'stop'), patch.object(hub, 'start', side_effect=start):
            with self.assertRaisesRegex(ValueError, '更新失败，已回退'):
                hub.upgrade(args)
        self.assertEqual(observations, [(args.candidate.read_bytes(), ('on',), b'k' * 32),
                                        (b'backup binary', None, b'k' * 32)])
        self.assertFalse(hub.journal.exists())
        # Rolled back, the pre-update copy has nothing left to restore.
        self.assertEqual(list(self.root.glob('backup-*')), [])

    def test_interrupted_rollback_recovery_preserves_new_live_writes(self):
        args = types.SimpleNamespace(unit='node-manager-test.service', binary=self.binary,
                                     db=self.database, health='http://127.0.0.1:9911/api/me', backups=self.root)
        with patch.object(hub_lifecycle, 'STATE', self.root):
            hub = hub_lifecycle.Hub(args)
        hub.state.mkdir()
        hub_lifecycle.replace_file(self.key, data=b'k' * 32)
        backup = hub_lifecycle.snapshot(self.root, self.binary, self.database, hub.unit)
        checksum = hub_lifecycle.sha256(self.binary)
        db_stat = self.database.stat()
        bin_stat = self.binary.stat()
        self.connection.close()
        record = {'identity': hub.identity(), 'phase': 'switching', 'backup': backup.name,
                  'before_binary': checksum, 'after_binary': checksum,
                  'db_owner': [db_stat.st_uid, db_stat.st_gid],
                  'binary_owner': [bin_stat.st_uid, bin_stat.st_gid], 'binary_mode': 0o755}
        hub_lifecycle.write_json(hub.journal, record)
        leftovers = [hub_lifecycle.switch_temporary(path) for path in (self.binary, self.database, self.key)]
        for path in leftovers:
            hub_lifecycle.replace_file(path, data=b'interrupted replacement')

        def start_then_interrupt():
            self.assertEqual(hub_lifecycle.load_json(hub.journal)['phase'], 'rolled_back')
            with contextlib.closing(sqlite3.connect(self.database)) as db, db:
                db.execute("INSERT INTO setting VALUES ('post-rollback', 'keep')")
            raise KeyboardInterrupt

        with patch.object(hub_lifecycle.os, 'fchown'), patch.object(hub, 'prepare_guard'), \
                patch.object(hub, 'stop'), patch.object(hub, 'start', side_effect=start_then_interrupt):
            with self.assertRaises(KeyboardInterrupt):
                hub.rollback(record)
        self.assertFalse(any(path.exists() for path in leftovers))

        with patch.object(hub, 'start') as start, patch.object(hub, 'install') as install:
            hub.recover(hub_lifecycle.load_json(hub.journal))
        start.assert_called_once()
        install.assert_not_called()
        self.assertFalse(hub.journal.exists())
        self.assertFalse(backup.exists())
        with contextlib.closing(hub_lifecycle.read_only(self.database)) as db:
            self.assertEqual(db.execute("SELECT value FROM setting WHERE key='post-rollback'").fetchone(), ('keep',))

    def test_pause_journal_precedes_stop_and_can_resume_old_service(self):
        args = types.SimpleNamespace(unit='node-manager-test.service', binary=self.binary,
                                     db=self.database, health='http://127.0.0.1:9911/api/me', backups=self.root)
        with patch.object(hub_lifecycle, 'STATE', self.root):
            hub = hub_lifecycle.Hub(args)
        hub.state.mkdir()
        with patch.object(hub, 'prepare_guard'), patch.object(hub, 'stop', side_effect=TimeoutError()):
            with self.assertRaises(TimeoutError):
                hub.pause(True)
        self.assertEqual(hub_lifecycle.load_json(hub.journal)['phase'], 'paused')
        with patch.object(hub, 'start') as start:
            hub.resume_paused(True)
        start.assert_called_once()
        self.assertFalse(hub.journal.exists())


if __name__ == '__main__':
    unittest.main()
