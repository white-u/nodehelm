import os
import pathlib
import platform
import subprocess
import tempfile
import unittest


class MonitorAgentInstallTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = pathlib.Path(self.tmp.name)
        self.bin = self.root / 'opt/monitor/monitor-agent'
        self.env = self.bin.with_name('agent.env')
        self.unit = self.root / 'etc/systemd/system/monitor-agent.service'
        self.running = self.root / 'running'
        self.installer = self.root / 'install.sh'
        self.new = self.root / 'new-agent'
        self.mocks = self.root / 'mocks'

        # The script installs into a disposable filesystem tree, with no real
        # init or system user operations. mv still uses the OS implementation.
        source = pathlib.Path(__file__).resolve().parents[2] / 'install.sh'
        script = source.read_text()
        for path in ('/opt/monitor', '/etc/systemd/system', '/etc/init.d', '/run/systemd/system', '/run/openrc'):
            script = script.replace(path, str(self.root) + path)
        self.installer.write_text(script)
        for directory in (self.bin.parent, self.unit.parent, self.root / 'run/systemd/system', self.mocks):
            directory.mkdir(parents=True)
        self.mock('id', 'printf "0\\n"\n')
        self.mock('sleep', ':\n')
        self.mock('systemctl', '''
case "$1" in
    stop) rm -f "$TEST_RUNNING" ;;
    restart)
        if [ "$TEST_FAULT" = restart ] && cmp -s "$TEST_BIN" "$TEST_NEW"; then exit 1; fi
        touch "$TEST_RUNNING" ;;
    is-active) test -f "$TEST_RUNNING" ;;
    daemon-reload|enable) : ;;
    *) exit 1 ;;
esac
''')
        self.mock('mv', '''
case "$TEST_FAULT:${2##*/}:${3##*/}" in
    backup:old:monitor-agent.old|binary:monitor-agent:monitor-agent|env:agent.env:agent.env|\
    unit:monitor-agent.service.install-*:monitor-agent.service|\
    recovery:monitor-agent.service.install-*:monitor-agent.service|recovery:agent.env.old:agent.env)
        echo "injected rename failure" >&2
        exit 1 ;;
esac
exec /bin/mv "$@"
''')
        machine = {'x86_64': 62, 'amd64': 62, 'aarch64': 183, 'arm64': 183}.get(platform.machine())
        if machine is None:
            self.skipTest('installer supports x86-64 and ARM64')
        elf = b'\x7fELF' + bytes(14) + machine.to_bytes(2, 'little')
        self.new.write_bytes(elf + b'new')
        self.old_files = {
            self.bin: elf + b'old',
            self.env: b'MONITOR_SERVER=https://old.example.test\nMONITOR_TOKEN=old\n',
            self.unit: b'previous service definition\n',
        }

    def mock(self, command, body):
        path = self.mocks / command
        path.write_text('#!/bin/sh\n' + body)
        path.chmod(0o755)

    def install(self, fault):
        for path, data in self.old_files.items():
            path.write_bytes(data)
        self.running.touch()
        return subprocess.run(
            ['sh', str(self.installer), '--server', 'https://new.example.test', '--token', 'new',
             '--binary', str(self.new)],
            env={**os.environ, 'PATH': f'{self.mocks}:{os.environ["PATH"]}', 'TEST_FAULT': fault,
                 'TEST_RUNNING': str(self.running), 'TEST_BIN': str(self.bin), 'TEST_NEW': str(self.new)},
            capture_output=True, text=True, timeout=15,
        )

    def test_upgrade_failure_restarts_with_previous_files(self):
        for fault in ('backup', 'binary', 'env', 'unit', 'restart'):
            with self.subTest(fault=fault):
                self.bin.with_suffix('.old').unlink(missing_ok=True)
                result = self.install(fault)
                self.assertEqual(result.returncode, 1, result.stderr)
                self.assertIn('restart command succeeded', result.stderr)
                self.assertTrue(self.running.exists())
                for path, data in self.old_files.items():
                    self.assertEqual(path.read_bytes(), data, path)

    def test_failed_restoration_keeps_previous_configuration(self):
        result = self.install('recovery')
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('remaining backups were kept', result.stderr)
        backup, = self.bin.parent.glob('.install-*/agent.env.old')
        self.assertEqual(backup.read_bytes(), self.old_files[self.env])
