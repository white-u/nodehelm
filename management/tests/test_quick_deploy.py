import contextlib
import importlib.util
import io
import os
import pathlib
import sqlite3
import subprocess
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch


SCRIPTS = pathlib.Path(__file__).resolve().parents[2] / 'scripts'
spec = importlib.util.spec_from_file_location('quick_deploy_hub', SCRIPTS / 'quick-deploy-hub.py')
quick = importlib.util.module_from_spec(spec)
spec.loader.exec_module(quick)
with patch.object(quick, 'LIFECYCLE', SCRIPTS / 'hub-lifecycle.py'):
    lifecycle = quick.load_lifecycle()


class QuickDeployRestoreTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        directory = pathlib.Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        point = directory / 'point'
        db = directory / 'hub.db'
        binary = directory / 'monitor-hub'
        workspace = directory / 'backups'
        state = directory / 'lifecycle'
        stack.enter_context(patch.multiple(quick, POINT=point, STATE=point / 'state.json',
                                         DATABASE=db, BINARY=binary, BACKUPS=workspace,
                                         INSTALL_LOCK=directory / 'install.lock',
                                         INSTALL_JOURNAL=directory / 'install.json'))
        stack.enter_context(patch.object(lifecycle, 'STATE', state))
        stack.enter_context(patch.object(lifecycle, 'default_health', return_value='http://127.0.0.1:9911/api/me'))
        stack.enter_context(patch.object(lifecycle, 'trusted_parents'))
        stack.enter_context(patch.object(lifecycle, 'ctl'))
        stack.enter_context(patch.object(quick.subprocess, 'run', return_value=subprocess.CompletedProcess(
            [], 0, b'node-manager-hub-lifecycle-v1\n')))
        # The tests use actual SQLite files and maintenance operations, with
        # the root ownership and service calls simulated on local hosts.
        real_regular = lifecycle.regular

        def owned_by_root(path, private=False):
            meta = real_regular(path, private)
            return SimpleNamespace(st_uid=0 if path == binary else meta.st_uid, st_gid=meta.st_gid,
                                   st_mode=meta.st_mode, st_size=meta.st_size)

        stack.enter_context(patch.object(lifecycle, 'regular', side_effect=owned_by_root))
        stack.enter_context(patch.object(os, 'fchown'))
        self.active = True
        stack.enter_context(patch.object(lifecycle.Hub, 'info',
                                         side_effect=lambda: {'ActiveState': 'active' if self.active else 'inactive'}))
        stack.enter_context(patch.object(lifecycle.Hub, 'prepare_guard', autospec=True,
                                         side_effect=lambda hub: lifecycle.replace_file(hub.blocked, data=b'test')))
        stack.enter_context(patch.object(lifecycle.Hub, 'check_stopped',
                                         side_effect=lambda: self.assertFalse(self.active)))
        stack.enter_context(patch.object(lifecycle.Hub, 'stop', side_effect=lambda: self.set_active(False)))
        stack.enter_context(patch.object(lifecycle.Hub, 'start', side_effect=lambda: self.set_active(True)))
        self.health = stack.enter_context(patch.object(quick, 'check', return_value=None))
        stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        with contextlib.closing(sqlite3.connect(db)) as conn, conn:
            conn.execute('CREATE TABLE setting (key TEXT PRIMARY KEY, value TEXT)')
            conn.execute('CREATE TABLE reports (id INTEGER)')
            conn.execute('INSERT INTO reports VALUES (42)')
        key = db.with_name('hub.db.management.key')
        key.write_bytes(b'a' * 32)
        key.chmod(0o600)
        binary.write_text('baseline')
        binary.chmod(0o700)
        with quick.maintenance(lifecycle):
            self.record = quick.take_point(lifecycle.sha256(binary), lifecycle, None)
        binary.write_text('test build')
        key.write_bytes(b'b' * 32)
        with contextlib.closing(sqlite3.connect(db)) as conn, conn:
            conn.execute('INSERT INTO reports VALUES (43)')

    def set_active(self, active):
        self.active = active

    def reports(self):
        with contextlib.closing(sqlite3.connect(quick.DATABASE)) as conn:
            return [row[0] for row in conn.execute('SELECT id FROM reports ORDER BY id')]

    def test_restore_rejects_corrupt_program_and_mismatched_baseline_before_stop(self):
        point = quick.POINT / self.record['backup']
        with quick.maintenance(lifecycle) as hub, patch.object(hub, 'pause') as pause:
            lifecycle.write_json(quick.STATE, dict(self.record, baseline='0' * 64))
            with self.assertRaisesRegex(ValueError, '摘要'):
                quick.revert(True, lifecycle, hub)
            lifecycle.write_json(quick.STATE, self.record)
            (point / 'monitor-hub').write_text('corrupt')
            with self.assertRaisesRegex(ValueError, '校验'):
                quick.revert(True, lifecycle, hub)
            pause.assert_not_called()

    def test_snapshot_copy_failure_retains_committed_wal_and_restarts(self):
        replace_file = lifecycle.replace_file

        def fail_binary_backup(destination, **kwargs):
            if (destination.name == 'monitor-hub' and destination.parent.parent == quick.BACKUPS
                    and destination.parent.name.startswith('backup-')):
                raise OSError('disk full')
            return replace_file(destination, **kwargs)

        with contextlib.closing(sqlite3.connect(quick.DATABASE)) as conn:
            conn.execute('PRAGMA journal_mode=WAL')
            conn.execute('PRAGMA wal_checkpoint(TRUNCATE)')
            with conn:
                conn.execute('INSERT INTO reports VALUES (44)')
            wal = quick.DATABASE.with_name('hub.db-wal')
            wal_before = wal.read_bytes()
            self.assertGreater(len(wal_before), 32)
            with patch.object(lifecycle, 'replace_file', side_effect=fail_binary_backup):
                with quick.maintenance(lifecycle) as hub:
                    with self.assertRaisesRegex(ValueError, 'disk full.*已恢复'):
                        quick.revert(True, lifecycle, hub)
                    self.assertFalse(hub.journal.exists())
            self.assertEqual(wal_before, wal.read_bytes())
            self.assertEqual(self.reports(), [42, 43, 44])
            self.assertTrue(self.active)
            self.assertEqual(quick.BINARY.read_text(), 'test build')

    def test_failed_health_check_rolls_back_the_program_data_and_key(self):
        self.health.return_value = 'injected health failure'
        with quick.maintenance(lifecycle) as hub:
            with self.assertRaisesRegex(ValueError, 'injected health failure.*已恢复'):
                quick.revert(True, lifecycle, hub)
            self.assertFalse(hub.journal.exists())
            self.assertEqual(hub.key.read_bytes(), b'b' * 32)
        self.assertEqual(self.reports(), [42, 43])
        self.assertTrue(self.active)
        self.assertEqual(quick.BINARY.read_text(), 'test build')
        self.assertTrue(quick.STATE.exists())

    def test_interrupted_switch_is_recoverable_by_the_packaged_tool(self):
        install = lifecycle.Hub.install

        def interrupt_after_install(hub, *args):
            install(hub, *args)
            raise KeyboardInterrupt

        with patch.object(lifecycle.Hub, 'install', autospec=True, side_effect=interrupt_after_install):
            with quick.maintenance(lifecycle) as hub:
                with self.assertRaises(KeyboardInterrupt):
                    quick.revert(True, lifecycle, hub)
        self.assertFalse(self.active)
        self.assertEqual(self.reports(), [42])
        self.assertEqual(lifecycle.load_json(hub.journal)['phase'], 'switching')
        with self.assertRaisesRegex(ValueError, 'sudo nodehelm-hub'):
            with quick.maintenance(lifecycle):
                self.fail('started another quick operation during recovery')
        hub.recover(lifecycle.load_json(hub.journal))
        self.assertTrue(self.active)
        self.assertEqual(self.reports(), [42, 43])
        self.assertEqual(quick.BINARY.read_text(), 'test build')
        self.assertFalse(hub.journal.exists())

    def test_successful_restore_restores_paired_key_and_removes_gate(self):
        with quick.maintenance(lifecycle) as hub:
            quick.revert(True, lifecycle, hub)
            self.assertFalse(hub.journal.exists())
            self.assertEqual(hub.key.read_bytes(), b'a' * 32)
        self.assertEqual(self.reports(), [42])
        self.assertTrue(self.active)
        self.assertEqual(quick.BINARY.read_text(), 'baseline')
        self.assertFalse(quick.POINT.exists())
        with contextlib.closing(sqlite3.connect(quick.DATABASE)) as conn:
            self.assertIsNone(conn.execute('SELECT value FROM setting WHERE key=?', (lifecycle.GATE,)).fetchone())

    def test_upgrade_reports_the_underlying_recovery_failure(self):
        with quick.maintenance(lifecycle) as hub:
            with patch.object(hub, 'upgrade', side_effect=ValueError('更新未完成，再运行 sudo nodehelm-hub 继续')):
                with self.assertRaisesRegex(ValueError, '^更新未完成，再运行 sudo nodehelm-hub 继续$'):
                    quick.deploy(quick.BINARY, lifecycle, hub)

    def test_interrupted_deploy_keeps_original_restore_point(self):
        quick.BINARY.write_text('baseline')
        candidate = quick.BINARY.with_name('candidate')
        candidate.write_text('test one')
        with quick.maintenance(lifecycle) as hub:
            def interrupt_after_switch(args):
                quick.BINARY.write_bytes(args.candidate.read_bytes())
                raise KeyboardInterrupt

            with patch.object(hub, 'upgrade', side_effect=interrupt_after_switch):
                with self.assertRaises(KeyboardInterrupt):
                    quick.deploy(candidate, lifecycle, hub)
            interrupted = quick.state(lifecycle)
            self.assertEqual(interrupted['pending'], lifecycle.sha256(quick.BINARY))
            candidate.write_text('test two')
            with patch.object(hub, 'upgrade', side_effect=lambda args: quick.BINARY.write_bytes(args.candidate.read_bytes())):
                quick.deploy(candidate, lifecycle, hub)
        record = quick.state(lifecycle)
        self.assertEqual(record['baseline'], self.record['baseline'])
        self.assertEqual(record['backup'], self.record['backup'])
        self.assertEqual(record['deployed'], lifecycle.sha256(quick.BINARY))

    def test_interruption_after_data_restore_cannot_replay_the_snapshot(self):
        with quick.maintenance(lifecycle) as hub:
            with patch.object(quick, 'finish', side_effect=KeyboardInterrupt):
                with self.assertRaises(KeyboardInterrupt):
                    quick.revert(True, lifecycle, hub)
            self.assertFalse(hub.journal.exists())
        self.assertTrue(self.active)
        with contextlib.closing(sqlite3.connect(quick.DATABASE)) as conn, conn:
            conn.execute('INSERT INTO reports VALUES (44)')
        with quick.maintenance(lifecycle) as hub:
            with self.assertRaisesRegex(ValueError, '恢复点不能重复使用'):
                quick.revert(True, lifecycle, hub)
        self.assertEqual(self.reports(), [42, 44])

    def test_no_restore_point_is_published_with_outstanding_tasks(self):
        self.insert_delivered_task(quick.DATABASE)
        with quick.maintenance(lifecycle):
            with self.assertRaisesRegex(ValueError, '未完成管理任务'):
                quick.take_point(lifecycle.sha256(quick.BINARY), lifecycle, None)
        self.assertEqual(quick.state(lifecycle), self.record)
        self.assertEqual(sorted(path.name for path in quick.POINT.iterdir()), [self.record['backup'], 'state.json'])

    def test_legacy_restore_point_with_outstanding_task_is_refused(self):
        legacy = {name: value for name, value in self.record.items() if name != 'backup'}
        point = quick.point_files(self.record, lifecycle)
        lifecycle.replace_file(quick.POINT / 'monitor-hub', source=point / 'monitor-hub', mode=0o700)
        lifecycle.copy_db(point / 'hub.db', quick.POINT / 'hub.db')
        self.insert_delivered_task(quick.POINT / 'hub.db')
        lifecycle.write_json(quick.STATE, legacy)
        with quick.maintenance(lifecycle) as hub:
            with self.assertRaisesRegex(ValueError, '未完成管理任务'):
                quick.revert(True, lifecycle, hub)
            self.assertFalse(hub.journal.exists())
        self.assertTrue(self.active)
        self.assertEqual(self.reports(), [42, 43])

    def insert_delivered_task(self, database):
        with contextlib.closing(sqlite3.connect(database)) as conn, conn:
            conn.execute('CREATE TABLE managed_operation (status TEXT, expires INTEGER)')
            conn.execute("INSERT INTO managed_operation VALUES ('delivered', 0)")


class QuickDeployHealthTests(unittest.TestCase):
    def test_rejects_x86_agent_at_arm_endpoint(self):
        calls = []

        def answer(url, timeout):
            calls.append(url)
            reply = io.BytesIO(b'\x7fELF' + bytes(14) + (62).to_bytes(2, 'little'))
            reply.status = 200
            return reply

        with patch.object(quick.urllib.request, 'urlopen', side_effect=answer), \
                patch.object(quick.time, 'monotonic', side_effect=(0, 0, 61)), \
                patch.object(quick.time, 'sleep'):
            self.assertEqual(quick.check('http://127.0.0.1:9911/api/me'), '/agent/aarch64 返回的 Agent 架构不符')
        self.assertTrue(calls[-2].endswith('/agent/x86_64'))
        self.assertTrue(calls[-1].endswith('/agent/aarch64'))


if __name__ == '__main__':
    unittest.main()
