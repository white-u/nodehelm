"""Read the actual offline archive without installing anything."""
import hashlib
import pathlib
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]


class OfflineBundle(unittest.TestCase):
    def test_installer_files_modes_and_checksums(self):
        executables = {'monitor-hub', 'install-hub.sh', 'update-hub.sh', 'nodehelm.sh',
                       'scripts/hub-install.py', 'scripts/hub-lifecycle.py', 'scripts/hub_health.py'}
        files = executables | {'NODE_MANAGEMENT_DEPLOY.md', 'LICENSE'}
        with tempfile.TemporaryDirectory() as folder:
            binary = pathlib.Path(folder) / 'candidate'
            binary.write_bytes(b'test hub')
            output = binary.with_suffix('.tar.gz')
            digest = subprocess.check_output(
                [sys.executable, ROOT / 'scripts/package-release.py', '--binary', binary, '--output', output],
                text=True)
            self.assertEqual(digest, f'{hashlib.sha256(output.read_bytes()).hexdigest()}  {output.name}\n')
            with tarfile.open(output, 'r:gz') as archive:
                self.assertCountEqual(archive.getnames(),
                                      ['node-manager/' + name for name in files | {'sha256sums.txt'}])
                checksums = []
                for name in files:
                    item = archive.getmember('node-manager/' + name)
                    self.assertTrue(item.isfile(), name)
                    self.assertEqual(item.mode, 0o755 if name in executables else 0o644, name)
                    body = archive.extractfile(item).read()
                    self.assertEqual(body, (binary if name == 'monitor-hub' else ROOT / name).read_bytes(), name)
                    checksums.append(f'{hashlib.sha256(body).hexdigest()}  {name}')
                manifest = archive.extractfile('node-manager/sha256sums.txt').read().decode()
                self.assertCountEqual(manifest.splitlines(), checksums)
