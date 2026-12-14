"""Offline IP locations and province access ranges for PM."""
from contextlib import closing, contextmanager
import fcntl
from functools import lru_cache
import ipaddress
import mmap
import os
import pathlib
import struct
import stat
import sys
import time
import urllib.parse
import urllib.request

from core_driver import stream
from protocol import Rejected
from storage import sync


PROVINCES = (
    '北京市', '天津市', '河北省', '山西省', '内蒙古', '辽宁省', '吉林省', '黑龙江省',
    '上海市', '江苏省', '浙江省', '安徽省', '福建省', '江西省', '山东省', '河南省',
    '湖北省', '湖南省', '广东省', '广西', '海南省', '重庆市', '四川省', '贵州省',
    '云南省', '西藏', '陕西省', '甘肃省', '青海省', '宁夏', '新疆', '香港特别行政区',
    '澳门特别行政区', '台湾省',
)
PROVINCE_SET = frozenset(PROVINCES)

DATA_URL = 'https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data'
FILES = {4: 'ip2region_v4.xdb', 6: 'ip2region_v6.xdb'}
MAX_DATABASE = 64 << 20
MAX_DOWNLOAD_SECONDS = 120
REFRESH_SECONDS = 30 * 86400
RETRY_SECONDS = 3600
HEADER_SIZE = 256
VECTOR_SIZE = 256 * 256 * 8
INDEX_START = HEADER_SIZE + VECTOR_SIZE


def provinces(value):
    if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
        raise Rejected('省级白名单格式无效')
    if len(set(value)) != len(value):
        raise Rejected('省级白名单不能包含重复省份')
    if any(item not in PROVINCE_SET for item in value):
        raise Rejected('省级白名单包含未知省份')
    return sorted(value)


def _names(root, family):
    filename = FILES[family]
    path = pathlib.Path(root) / filename
    return path, path.with_name(f'.{filename}.part'), path.with_name(f'.{filename}.failed')


def _file_signature(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


class Database:
    def __init__(self, path, family):
        self.path = pathlib.Path(path)
        self.family = family
        self.file = None
        self.data = None
        try:
            flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
            fd = os.open(self.path, flags)
            self.file = os.fdopen(fd, 'rb')
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_DATABASE:
                raise ValueError('invalid XDB file type or size')
            self.signature = _file_signature(info)
            self.data = mmap.mmap(fd, 0, access=mmap.ACCESS_READ)
            self._validate()
        except Exception:
            self.close()
            raise

    def close(self):
        if self.data is not None:
            self.data.close()
            self.data = None
        if self.file is not None:
            self.file.close()
            self.file = None

    def _validate(self):
        data = self.data
        if len(data) <= INDEX_START:
            raise ValueError('short XDB database')
        version, policy, _, first, last, family, pointer_width = struct.unpack_from('<HHIIIHH', data)
        record_size = 14 if family == 4 else 38
        if (version != 3 or policy not in (1, 2) or family != self.family or pointer_width != 4
                or first < INDEX_START or last < first or last + record_size != len(data)
                or (last - first) % record_size):
            raise ValueError('unsupported XDB header or index bounds')
        self.first = first
        self.last = last
        self.record_size = record_size
        for offset in range(HEADER_SIZE, INDEX_START, 8):
            start, end = struct.unpack_from('<II', data, offset)
            if start == 0 and end == 0:
                continue
            valid_end = end <= last or (offset == INDEX_START - 8 and end == len(data))
            if (start < first or start > last or end < start or not valid_end
                    or (start - first) % record_size or (end - start) % record_size):
                raise ValueError('invalid XDB vector index')

    def _lookup(self, address):
        if not isinstance(address, (ipaddress.IPv4Address, ipaddress.IPv6Address)):
            return None
        if address.version != self.family:
            return None
        packed = address.packed
        vector = HEADER_SIZE + int.from_bytes(packed[:2], 'big') * 8
        start, end = struct.unpack_from('<II', self.data, vector)
        if not start or not end or end < start:
            return None
        low, high = 0, (end - start) // self.record_size
        while low <= high:
            middle = (low + high) // 2
            offset = start + middle * self.record_size
            if offset < self.first or offset > self.last:
                return None
            row = self.data[offset:offset + self.record_size]
            width = 4 if self.family == 4 else 16
            first, last = row[:width], row[width:width * 2]
            if self.family == 4:
                first, last = first[::-1], last[::-1]
            if packed < first:
                high = middle - 1
            elif packed > last:
                low = middle + 1
            else:
                try:
                    return self._fields(row)
                except ValueError:
                    # The old counter treats a malformed lookup as unknown.
                    return None
        return None

    def _fields(self, row):
        width = 4 if self.family == 4 else 16
        data_length, pointer = struct.unpack_from('<HI', row, width * 2)
        if not data_length or pointer < INDEX_START or pointer + data_length > self.first:
            raise ValueError('invalid XDB region pointer')
        try:
            return self.data[pointer:pointer + data_length].decode('utf-8').split('|')
        except UnicodeDecodeError as error:
            raise ValueError('invalid XDB region encoding') from error

    def location(self, address):
        fields = self._lookup(address)
        if not fields or len(fields) < 5:
            return None
        country, province, city, isp, code = fields[:5]
        if len(code) == 2 and code.isascii() and code.isalpha():
            country = code.upper()

        def clean(value):
            value = value.strip()
            if (value.lower() in ('0', 'reserved', '内网ip', '局域网') or not value.isprintable()
                    or len(value.encode()) > 64):
                return ''
            return value

        parts = [clean(value) for value in (country, province, city, isp)]
        return parts if any(parts) else None

    def province(self, address):
        return self._province(self._lookup(address))

    @staticmethod
    def _province(fields):
        if not fields or len(fields) < 5 or fields[0] != '中国' or fields[4] != 'CN':
            return None
        province = fields[1]
        return province if province in PROVINCE_SET else None

    def selected_ranges(self, selected):
        """Return exact, adjacent-coalesced source intervals for selected provinces."""
        width = 4 if self.family == 4 else 16
        previous_end = -1
        ranges = []
        for offset in range(self.first, self.last + 1, self.record_size):
            row = self.data[offset:offset + self.record_size]
            first, last = row[:width], row[width:width * 2]
            if self.family == 4:
                first, last = first[::-1], last[::-1]
            start = int.from_bytes(first, 'big')
            end = int.from_bytes(last, 'big')
            if start > end or start <= previous_end:
                raise ValueError('unordered or overlapping XDB ranges')
            previous_end = end
            province = self._province(self._fields(row))
            if province not in selected:
                continue
            if ranges and start <= ranges[-1][1] + 1:
                ranges[-1] = (ranges[-1][0], max(ranges[-1][1], end))
            else:
                ranges.append((start, end))
        return ranges


@contextmanager
def load(root):
    opened = {}
    for family in FILES:
        path, _, _ = _names(root, family)
        try:
            opened[family] = Database(path, family)
        except FileNotFoundError:
            continue
        except (OSError, ValueError, struct.error) as error:
            print(f'PM 省份数据库不可用（{path.name}）：{error}', file=sys.stderr, flush=True)
    try:
        yield opened
    finally:
        for database in opened.values():
            database.close()


def access_ranges(root, selected):
    """Map selected province data to exact IPv4 and IPv6 nft interval values.

    Both family databases are required. A partial result could leave a family
    with a broader or stale policy, so callers must keep the previous policy
    until a complete result is available.
    """
    selected = frozenset(provinces(selected))
    result = {'v4': [], 'v6': []}
    try:
        with load(root) as databases:
            if set(databases) != set(FILES):
                raise ValueError('one or more XDB databases are unavailable')
            for family, key in ((4, 'v4'), (6, 'v6')):
                ranges = databases[family].selected_ranges(selected)
                result[key] = [
                    str(ipaddress.ip_address(start)) if start == end else
                    f'{ipaddress.ip_address(start)}-{ipaddress.ip_address(end)}'
                    for start, end in ranges
                ]
    except (OSError, ValueError, struct.error) as error:
        print(f'PM 省份访问范围无法生成：{error}', file=sys.stderr, flush=True)
        raise Rejected('归属库尚未就绪', 'pm_geo_unavailable') from error
    return result


@lru_cache(maxsize=8)
def _validated_cache(path, family, signature):
    # The refresh thread and the poller share this result. A change to the file
    # invalidates the result, including same-size writes with a restored mtime.
    try:
        with closing(Database(path, family)) as database:
            return database.signature == signature
    except (ValueError, struct.error):
        return False


def _validated_mtime(path, family):
    try:
        info = path.lstat()
        if stat.S_ISREG(info.st_mode) and _validated_cache(path, family, _file_signature(info)):
            return info.st_mtime
    except OSError:
        pass
    return None


def ready(root):
    """Return whether the same reader used by PM can open both family caches."""
    return all(_validated_mtime(pathlib.Path(root) / name, family) is not None for family, name in FILES.items())


class _RestrictedRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, file, code, message, headers, new_url):
        parsed = urllib.parse.urlsplit(new_url)
        if parsed.scheme != 'https' or parsed.hostname not in {
                'raw.githubusercontent.com', 'github.com', 'objects.githubusercontent.com'}:
            raise ValueError('XDB redirect leaves the official GitHub hosts')
        return super().redirect_request(request, file, code, message, headers, new_url)


def _timestamp(path):
    try:
        info = path.lstat()
        return info.st_mtime if stat.S_ISREG(info.st_mode) else 0.0
    except OSError:
        return 0.0


def _stamp_failure(path, now):
    flags = os.O_WRONLY | os.O_CREAT | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
    fd = os.open(path, flags, 0o600)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError('failure stamp is not a regular file')
        os.ftruncate(fd, 0)
        os.utime(fd, (now, now))
        os.fsync(fd)
    finally:
        os.close(fd)


def _fetch(root, family, opener, now):
    path, temporary, failed = _names(root, family)
    mtime = _validated_mtime(path, family)
    if mtime is not None and now - mtime < REFRESH_SECONDS:
        return
    if now - _timestamp(failed) < RETRY_SECONDS:
        return
    try:
        parsed = urllib.parse.urlsplit(DATA_URL)
        url = f'{parsed.scheme}://{parsed.netloc}/{parsed.path.strip("/")}/{FILES[family]}'
        request = urllib.request.Request(url, headers={'User-Agent': 'NodeHelm/1', 'Accept': 'application/octet-stream'})
        deadline = time.monotonic() + MAX_DOWNLOAD_SECONDS
        if temporary.is_symlink():
            raise ValueError('temporary XDB path is a symbolic link')
        flags = (os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, 'O_NOFOLLOW', 0)
                 | getattr(os, 'O_NONBLOCK', 0))
        fd = os.open(temporary, flags, 0o600)
        with os.fdopen(fd, 'wb') as target:
            if not stat.S_ISREG(os.fstat(target.fileno()).st_mode):
                raise ValueError('temporary XDB path is not a regular file')
            with opener.open(request, timeout=15) as response:
                stream(response, target, MAX_DATABASE, deadline)
            target.flush()
            os.fsync(target.fileno())
        Database(temporary, family).close()
        os.chmod(temporary, 0o600)
        os.replace(temporary, path)
        sync(path.parent)
        failed.unlink(missing_ok=True)
    except Exception as error:
        try:
            temporary.unlink(missing_ok=True)
        except OSError as cleanup_error:
            print(f'PM 省份数据库临时文件清理失败（{temporary.name}）：{cleanup_error}',
                  file=sys.stderr, flush=True)
        print(f'PM 省份数据库更新失败（{path.name}）：{error}', file=sys.stderr, flush=True)
        try:
            _stamp_failure(failed, now)
        except (OSError, ValueError) as stamp_error:
            print(f'PM 省份数据库失败时间未保存（{failed.name}）：{stamp_error}', file=sys.stderr, flush=True)


def refresh(root):
    """Refresh stale IPv4 and IPv6 caches independently, retaining valid files."""
    root = pathlib.Path(root)
    try:
        if root.is_symlink():
            raise ValueError('PM state directory is a symbolic link')
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        lock_path = root / '.geo-refresh.lock'
        if lock_path.is_symlink():
            raise ValueError('refresh lock is a symbolic link')
        fd = os.open(lock_path, os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0)
                      | getattr(os, 'O_NONBLOCK', 0), 0o600)
        with os.fdopen(fd, 'r+b') as lock:
            if not stat.S_ISREG(os.fstat(lock.fileno()).st_mode):
                raise ValueError('refresh lock is not a regular file')
            try:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return
            now = time.time()
            opener = urllib.request.build_opener(_RestrictedRedirect())
            for family in FILES:
                _fetch(root, family, opener, now)
    except Exception as error:
        print(f'PM 省份数据库目录不可用：{error}', file=sys.stderr, flush=True)
