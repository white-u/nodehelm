#!/usr/bin/env python3
"""The hub side of quick-deploy.sh, sent over SSH and run as root; nothing is installed.

The first quick deploy keeps a restore point: the program that was running and a
copy of its database. Later deploys keep that point until the hub runs something
else (an official update), when the next deploy takes a new one. Every switch is
the packaged upgrade, and a hub that fails the checks after it is switched back.
"""
import hashlib
import json
import os
import pathlib
import shutil
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request

UNIT = 'node-manager-hub'
BINARY = pathlib.Path('/opt/node-manager-hub/monitor-hub')
LIFECYCLE = pathlib.Path('/opt/node-manager-hub/tools/hub-lifecycle.py')
DATABASE = pathlib.Path('/var/lib/node-manager-hub/hub.db')
POINT = pathlib.Path('/var/lib/node-manager-hub-quick')
STATE = POINT / 'state.json'


def sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(1 << 20), b''):
            digest.update(block)
    return digest.hexdigest()


def state():
    return json.loads(STATE.read_text()) if STATE.is_file() else None


def save(record):
    STATE.with_suffix('.new').write_text(json.dumps(record))
    os.replace(STATE.with_suffix('.new'), STATE)


def listen():
    out = subprocess.run(('systemctl', 'show', '-p', 'ExecStart', '--value', UNIT),
                         capture_output=True, text=True, check=True).stdout.split()
    address = out[out.index('--listen') + 1]
    host, port = address.rsplit(':', 1)
    return f'127.0.0.1:{port}' if host in ('[::]', '0.0.0.0') else address


def check(timeout=60):
    """The hub answers its API, both pages and the agent download; the problem, or None."""
    base = f'http://{listen()}'
    deadline = time.monotonic() + timeout
    problem = '后台未响应'
    while time.monotonic() < deadline:
        problem = None
        for path, want in (('/api/me', (200, 401)), ('/admin/', (200,)), ('/', (200,)), ('/agent/x86_64', (200,))):
            try:
                with urllib.request.urlopen(base + path, timeout=10) as reply:
                    status, body = reply.status, reply.read(4)
            except urllib.error.HTTPError as error:
                status, body = error.code, b''
            except OSError as error:
                status, body = None, str(error)
            if status not in want or (path.startswith('/agent/') and body != b'\x7fELF'):
                problem = f'{path} 返回 {status}'
                break
        if problem is None:
            return None
        time.sleep(3)
    return problem


def switch(candidate):
    """The packaged upgrade: backup, switch, health check, rollback on failure."""
    return subprocess.run(('python3', str(LIFECYCLE), 'upgrade', '--candidate', str(candidate),
                           '--sha256', sha256(candidate))).returncode == 0


def take_point(current):
    if shutil.disk_usage(POINT.parent).free < 3 * DATABASE.stat().st_size + BINARY.stat().st_size:
        raise SystemExit('磁盘空间不足以保留恢复点')
    if POINT.exists():
        shutil.rmtree(POINT)
    POINT.mkdir(mode=0o700)
    shutil.copy2(BINARY, POINT / 'monitor-hub')
    os.chmod(POINT / 'monitor-hub', 0o700)
    # SQLite's online backup: a consistent copy while the hub keeps writing.
    source = sqlite3.connect(f'file:{DATABASE}?mode=ro', uri=True)
    target = sqlite3.connect(POINT / 'hub.db')
    with target:
        source.backup(target)
    source.close()
    target.close()
    os.chmod(POINT / 'hub.db', 0o600)
    record = {'baseline': current, 'deployed': None, 'taken': time.strftime('%Y-%m-%d %H:%M:%S')}
    save(record)
    print(f'已保留恢复点（{record["taken"]}，原程序 {current[:12]}）')
    return record


def deploy(candidate):
    try:
        current = sha256(BINARY)
        record = state()
        if record is None or current not in (record['baseline'], record['deployed']):
            record = take_point(current)
        problem = check(10)
        if problem:
            raise SystemExit(f'更新前后台已不正常（{problem}），未更新')
        if not switch(candidate):
            raise SystemExit('更新失败，后台已回退到原程序')
        record['deployed'] = sha256(BINARY)
        save(record)
        problem = check()
        if problem:
            print(f'更新后检查失败（{problem}），换回恢复点的程序', file=sys.stderr)
            revert(False)
            raise SystemExit(1)
        print('检查通过：接口、管理页、公开页、Agent 下载')
    finally:
        # Only the directory quick-deploy.sh made with mktemp for the upload.
        if candidate.parent.parent == pathlib.Path('/tmp') and candidate.parent.name.startswith('tmp.'):
            shutil.rmtree(candidate.parent, ignore_errors=True)


def revert(data):
    record = state()
    if record is None:
        raise SystemExit('没有恢复点')
    if data:
        revert_data(record)
    elif sha256(BINARY) == record['baseline']:
        print('已是恢复点的程序')
    elif not switch(POINT / 'monitor-hub'):
        raise SystemExit('换回失败，后台仍运行测试构建；可加 --data 连同数据换回')
    problem = check()
    if problem:
        raise SystemExit(f'换回后检查失败（{problem}）；可加 --data 连同数据换回')
    shutil.rmtree(POINT)
    print('已换回恢复点' + ('（含数据）' if data else '') + '，恢复点已删除')


def revert_data(record):
    """Stops the hub and puts back the program and database of the restore point.

    What it replaces is kept beside the point until the hub passes the checks,
    and put back if it does not.
    """
    aside = POINT / 'replaced'
    shutil.rmtree(aside, ignore_errors=True)
    aside.mkdir(mode=0o700)
    meta, bin_meta = DATABASE.stat(), BINARY.stat()
    subprocess.run(('systemctl', 'stop', UNIT), check=True)
    try:
        shutil.copy2(BINARY, aside / 'monitor-hub')
        for name in ('hub.db', 'hub.db-wal', 'hub.db-shm'):
            if (DATABASE.parent / name).exists():
                os.replace(DATABASE.parent / name, aside / name)
        place(POINT / 'hub.db', DATABASE, meta)
        place(POINT / 'monitor-hub', BINARY, bin_meta)
        subprocess.run(('systemctl', 'start', UNIT), check=True)
        problem = check()
        if problem:
            raise RuntimeError(problem)
    except Exception as error:
        subprocess.run(('systemctl', 'stop', UNIT))
        for name in ('hub.db-wal', 'hub.db-shm'):
            (DATABASE.parent / name).unlink(missing_ok=True)
        for name in ('hub.db', 'hub.db-wal', 'hub.db-shm'):
            if (aside / name).exists():
                os.replace(aside / name, DATABASE.parent / name)
        place(aside / 'monitor-hub', BINARY, bin_meta)
        subprocess.run(('systemctl', 'start', UNIT))
        raise SystemExit(f'连同数据换回失败（{error}），已恢复为换回前的状态')


def place(source, target, meta):
    new = target.with_name(target.name + '.quick')
    shutil.copyfile(source, new)
    os.chown(new, meta.st_uid, meta.st_gid)
    os.chmod(new, meta.st_mode & 0o7777)
    os.replace(new, target)


def status():
    record = state()
    if record is None:
        print('没有恢复点')
        return
    current = sha256(BINARY)
    running = '恢复点的程序' if current == record['baseline'] else '测试构建' if current == record['deployed'] else '其他程序'
    print(f'恢复点：{record["taken"]}；当前运行：{running}')


def finish():
    if POINT.exists():
        shutil.rmtree(POINT)
    print('恢复点已删除')


if __name__ == '__main__':
    if os.geteuid() != 0:
        raise SystemExit('需要 root')
    command, args = sys.argv[1], sys.argv[2:]
    if command == 'deploy':
        deploy(pathlib.Path(args[0]))
    elif command == 'revert':
        revert(args == ['--data'])
    elif command == 'status':
        status()
    elif command == 'finish':
        finish()
    else:
        raise SystemExit(f'未知命令：{command}')
