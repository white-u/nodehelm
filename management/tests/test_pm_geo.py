import ipaddress
import io
import os
import pathlib
import struct
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import pm_geo
from protocol import Rejected


def database(path, family, address, province='广东省', country='中国', code='CN'):
    packed = address.packed
    width = len(packed)
    record_size = 14 if family == 4 else 38
    lower, upper = int.from_bytes(packed, 'big'), int.from_bytes(packed, 'big')
    first_ip = lower.to_bytes(width, 'big')
    last_ip = upper.to_bytes(width, 'big')
    if family == 4:
        first_ip, last_ip = first_ip[::-1], last_ip[::-1]
    region = f'{country}|{province}|深圳市|电信|{code}'.encode()
    index_start = pm_geo.INDEX_START + len(region)
    header = struct.pack('<HHIIIHH', 3, 1, 0, index_start, index_start, family, 4)
    vectors = bytearray(pm_geo.VECTOR_SIZE)
    prefix = int.from_bytes(packed[:2], 'big')
    struct.pack_into('<II', vectors, prefix * 8, index_start, index_start)
    row = first_ip + last_ip + struct.pack('<HI', len(region), pm_geo.INDEX_START)
    assert len(row) == record_size
    path.write_bytes(header + bytes(pm_geo.HEADER_SIZE - len(header)) + vectors + region + row)


class ProvinceListTests(unittest.TestCase):
    def test_provinces_validate_and_sort(self):
        self.assertEqual(pm_geo.provinces(['浙江省', '北京市']), ['北京市', '浙江省'])
        self.assertEqual(pm_geo.provinces([]), [])
        for value in (None, '广东省', [1], ['未知省份'], ['广东省', '广东省']):
            with self.subTest(value=value), self.assertRaises(Rejected):
                pm_geo.provinces(value)


class XdbLookupTests(unittest.TestCase):
    def test_v4_and_v6_lookup_and_country_filter(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            v4 = ipaddress.ip_address('203.0.113.7')
            v6 = ipaddress.ip_address('2001:db8::7')
            database(root / pm_geo.FILES[4], 4, v4)
            database(root / pm_geo.FILES[6], 6, v6)
            self.assertTrue(pm_geo.ready(root))
            with pm_geo.load(root) as loaded:
                self.assertEqual(loaded[4].province(v4), '广东省')
                self.assertEqual(loaded[6].province(v6), '广东省')
                self.assertIsNone(loaded[4].province(ipaddress.ip_address('198.51.100.2')))
                self.assertIsNone(loaded[4].province(v6))

    def test_foreign_or_unknown_province_is_not_returned(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            address = ipaddress.ip_address('203.0.113.7')
            database(root / pm_geo.FILES[4], 4, address, country='United States', code='US')
            database(root / pm_geo.FILES[6], 6, ipaddress.ip_address('2001:db8::7'), province='广东', code='CN')
            with pm_geo.load(root) as loaded:
                self.assertIsNone(loaded[4].province(address))
                self.assertIsNone(loaded[6].province(ipaddress.ip_address('2001:db8::7')))

    def test_corrupt_database_is_omitted_and_ready_requires_both_families(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            (root / pm_geo.FILES[4]).write_bytes(b'bad')
            self.assertFalse(pm_geo.ready(root))
            with pm_geo.load(root) as loaded:
                self.assertNotIn(4, loaded)
                self.assertNotIn(6, loaded)

    def test_damaged_vector_invalidates_ready_and_refresh_replaces_fresh_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            v4 = ipaddress.ip_address('203.0.113.7')
            path = root / pm_geo.FILES[4]
            database(path, 4, v4)
            database(root / pm_geo.FILES[6], 6, ipaddress.ip_address('2001:db8::7'))
            valid = path.read_bytes()
            with patch.object(pm_geo.Database, '_validate', autospec=True,
                              side_effect=pm_geo.Database._validate) as validate:
                self.assertTrue(pm_geo.ready(root))
                self.assertTrue(pm_geo.ready(root))
                self.assertEqual(validate.call_count, 2)

            info = path.stat()
            vector = pm_geo.HEADER_SIZE + int.from_bytes(v4.packed[:2], 'big') * 8
            with path.open('r+b') as file:
                file.seek(vector)
                file.write(struct.pack('<I', pm_geo.INDEX_START - 1))
            os.utime(path, ns=(info.st_atime_ns, info.st_mtime_ns))
            self.assertFalse(pm_geo.ready(root))
            with pm_geo.load(root) as loaded:
                self.assertEqual(set(loaded), {6})

            opener = Mock()
            opener.open.return_value = io.BytesIO(valid)
            with patch.object(pm_geo.urllib.request, 'build_opener', return_value=opener):
                pm_geo.refresh(root)
            opener.open.assert_called_once()
            self.assertTrue(opener.open.call_args.args[0].full_url.endswith('/ip2region_v4.xdb'))
            self.assertTrue(pm_geo.ready(root))
            with pm_geo.load(root) as loaded:
                self.assertEqual(loaded[4].province(v4), '广东省')

    def test_readiness_retries_transient_read_error_for_the_same_file(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            database(root / pm_geo.FILES[4], 4, ipaddress.ip_address('203.0.113.7'))
            database(root / pm_geo.FILES[6], 6, ipaddress.ip_address('2001:db8::7'))
            with patch.object(pm_geo, 'Database', side_effect=OSError('temporarily unavailable')):
                self.assertFalse(pm_geo.ready(root))
            self.assertTrue(pm_geo.ready(root))


if __name__ == '__main__':
    unittest.main()
