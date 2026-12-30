"""Owned port policies, with nftables transactions and reboot checkpoints."""
import calendar
from contextlib import ExitStack, contextmanager
import datetime as dt
import fcntl
from functools import lru_cache
import ipaddress
import json
import os
import pathlib
import re
import secrets
import subprocess
import sys
import threading
import time

from controller import Controller
from core_driver import (PM_ACCESS_DEPENDENCY, PM_ACCESS_DROPIN, PM_ACCESS_UNIT,
                         access_dropin_directory_owned, access_dropin_owned, access_unit_owned, atomic, command)
from pm_access import Access, InvalidRanges, address_sets, owner_prefix
import pm_geo
from protocol import Rejected, Spec, fields, name, port, revision
from storage import private_directory, read, remove, write


ROOT = pathlib.Path('/var/lib/node-manager/pm')
SYSTEMD = pathlib.Path('/etc/systemd/system')
SERVICE_NAME = 'node-manager-pm.service'
TIMER_NAME = 'node-manager-pm.timer'
ACCESS_NAME = PM_ACCESS_UNIT
ACCESS_UNIT = """[Unit]
Description=Node Manager business port access policy
After=nftables.service
Before=node-manager-pm.service node-manager-agent.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/bin/python3 -B /opt/node-manager/pm.py access-boot
CapabilityBoundingSet=CAP_NET_ADMIN
NoNewPrivileges=yes
[Install]
WantedBy=multi-user.target
"""
SERVICE_UNIT = """[Unit]
Description=Node Manager port policy maintenance
After=nftables.service
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 /opt/node-manager/pm.py
CapabilityBoundingSet=CAP_NET_ADMIN
NoNewPrivileges=yes
ProtectHome=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/node-manager/pm
"""
TIMER_UNIT = """[Unit]
Description=Maintain Node Manager port policies
[Timer]
OnBootSec=1s
OnUnitInactiveSec=60s
AccuracySec=1s
Unit=node-manager-pm.service
[Install]
WantedBy=timers.target
"""
TABLE = 'inet node_manager_pm'
# Rules from before IPv6 was covered, moved to `TABLE` once an upgrade is final.
LEGACY_TABLE = 'ip node_manager_pm'
# Blocked client addresses per port, in a table of their own: its elements come
# and go every minute, which the PM table's fingerprint must not see.
BLOCK_TABLE = 'inet node_manager_pm_block'
BLOCK_TIMEOUT = '30m'
BLOCK_LOOPBACK_RULE = 'iifname "lo" return'
BLOCK_LOOPBACK_EXPR = [
    {'match': {'op': '==', 'left': {'meta': {'key': 'iifname'}}, 'right': 'lo'}},
    {'return': None},
]
# The source of a connection that failed REALITY authentication, in sing-box's log.
REALITY_PROBE = re.compile(r'process connection from \[?([0-9A-Fa-f:.]+?)\]?:\d+: .*REALITY: processed invalid connection')
GB = 1_000_000_000
BYTES_PER_MEGABIT = 125000
MAX_COUNTER = (1 << 63) - 1
# The rule layout `batch` writes. A checkpoint of another layout has its rules rebuilt.
LAYOUT = 4
# Addresses kept per port for the next minute's comparison.
IP_SEEN = 4096


def alarm_at(limit):
    return limit.get('alarm_ips', limit['max_ips'] + 2)


def block_at(limit):
    return limit.get('block_ips', limit['max_ips'] + 3)


def address_list(items):
    """Addresses and CIDR networks, normalized, sorted and without duplicates."""
    try:
        if any(not isinstance(item, str) or '%' in item for item in items):
            raise ValueError()
        found = set()
        for item in items:
            # Only a numeric prefix, as the Hub accepts; never a netmask.
            if '/' in item and not re.fullmatch(r'[0-9]{1,3}', item.split('/', 1)[1]):
                raise ValueError()
            network = ipaddress.ip_network(item, strict=False)
            mapped = getattr(network.network_address, 'ipv4_mapped', None)
            if mapped and network.prefixlen >= 96:
                network = ipaddress.ip_network((mapped, network.prefixlen - 96))
            found.add(network)
    except ValueError:
        raise Rejected('白名单只能填写 IP 地址或 CIDR 网段') from None
    return sorted(found, key=lambda n: (n.version, n.network_address, n.prefixlen))


def address_text(networks):
    # A single address (or /32, /128) is written bare, keeping earlier revisions.
    return [str(n.network_address) if n.prefixlen == n.max_prefixlen else str(n) for n in networks]


def source_list(value):
    """The only addresses let in to a port. Present only when it is restricted."""
    if not isinstance(value, list) or not 1 <= len(value) <= 32:
        raise Rejected('允许的来源须为 1–32 个 IP 地址或 CIDR 网段')
    networks = address_list(value)
    # nft refuses overlapping intervals in one set.
    merged = [n for version in (4, 6)
              for n in ipaddress.collapse_addresses(n for n in networks if n.version == version)]
    if any(n.prefixlen == 0 for n in merged):
        raise Rejected('允许的来源不能包含全部地址，不限制请留空')
    return address_text(merged)


def ip_limit(value):
    """Present only when on: rules without it keep their earlier revision, and
    so does `block`, present only as true. `alarm_ips` and `block_ips` are present
    only when they differ from the defaults of `alarm_at` and `block_at`."""
    if (not isinstance(value, dict)
            or set(value) - {'block', 'alarm_ips', 'block_ips'} != {'max_ips', 'cooldown_min', 'whitelist'}
            or value.get('block', True) is not True or ('block_ips' in value and 'block' not in value)):
        raise Rejected('IP 告警设置格式错误')
    limit, cooldown, allowed = value['max_ips'], value['cooldown_min'], value['whitelist']
    if (type(limit) is not int or not 1 <= limit <= 65535 or type(cooldown) is not int
            or not 1 <= cooldown <= 525600 or not isinstance(allowed, list) or len(allowed) > 32):
        raise Rejected('IP 上限须为 1–65535，冷却 1–525600 分钟，白名单最多 32 个')
    alarm, blocked = alarm_at(value), block_at(value)
    # At most IP_SEEN addresses are ever counted.
    if (any(key in value and (type(value[key]) is not int or value[key] >= IP_SEEN) for key in ('alarm_ips', 'block_ips'))
            or alarm < limit or ('block' in value and blocked < alarm)):
        raise Rejected(f'IP 阈值最大 {IP_SEEN - 1}，且须满足告警 ≤ 报警 ≤ 阻断')
    return dict(max_ips=limit, cooldown_min=cooldown, whitelist=address_text(address_list(allowed)),
                **{key: value[key] for key in ('alarm_ips', 'block_ips', 'block') if key in value})


def resource(value):
    fields(value, {'port', 'name', 'quota_gb', 'quota_mode', 'reset_day', 'expiry_date', 'egress_mbps', 'ip_limit', 'sources'})
    listen = port(value.get('port'))
    label = name(value.get('name', ''))
    quota, reset_day, rate = (value.get(key) for key in ('quota_gb', 'reset_day', 'egress_mbps'))
    mode, expiry = value.get('quota_mode'), value.get('expiry_date')
    if (listen < 1024 or type(quota) is not int or not 0 <= quota <= 8589934591
            or type(reset_day) is not int or not 0 <= reset_day <= 31
            or type(rate) is not int or not 0 <= rate <= 10000
            or mode not in ('in_out', 'out_only') or not isinstance(expiry, str)):
        raise Rejected('PM 端口或策略值无效')
    if expiry:
        try:
            if dt.date.fromisoformat(expiry).isoformat() != expiry:
                raise ValueError()
        except ValueError:
            raise Rejected('PM 到期日期须为 YYYY-MM-DD') from None
    rule = dict(port=listen, name=label, quota_gb=quota, quota_mode=mode, reset_day=reset_day,
                expiry_date=expiry, egress_mbps=rate)
    if 'ip_limit' in value:
        rule['ip_limit'] = ip_limit(value['ip_limit'])
    if 'sources' in value:
        rule['sources'] = source_list(value['sources'])
    return rule


def configure(value):
    fields(value, {'access_provinces'})
    return {'access_provinces': pm_geo.provinces(value.get('access_provinces'))}


SPEC = Spec('pm', frozenset({'install', 'apply', 'delete', 'reset', 'configure', 'core_uninstall'}),
            resource, configure)


def period_start(today, day):
    if not day:
        return ''
    candidate = today.replace(day=min(day, calendar.monthrange(today.year, today.month)[1]))
    if candidate > today:
        previous = today.replace(day=1) - dt.timedelta(days=1)
        candidate = previous.replace(day=min(day, previous.day))
    return candidate.isoformat()


def quota_bytes(rule):
    """The quota in this port's own bytes. A provider billing both directions counts
    relayed traffic twice, to and from the upstream; the port sees only the client side."""
    total = rule['quota_gb'] * GB
    return total if rule['quota_mode'] == 'out_only' else total // 2


def plan(state, today):
    # `suspended` is always false now; kept so saved plans still compare equal.
    return {
        str(rule['port']): {
            'suspended': False,
            'period': period_start(today, rule['reset_day']),
            'expired': bool(rule['expiry_date'] and today.isoformat() > rule['expiry_date']),
            'quota_bytes': quota_bytes(rule),
            'mode': rule['quota_mode'],
            'rate': rule['egress_mbps'] * BYTES_PER_MEGABIT,
            # Left out when open to all, so earlier plans still compare equal.
            **({'sources': rule['sources']} if 'sources' in rule else {}),
        } for rule in state['resources']
    }


def counted(values, mode):
    return values['tx'] if mode == 'out_only' else values['tx'] + values['rx']


def client_address(value):
    address = ipaddress.ip_address(value)
    return getattr(address, 'ipv4_mapped', None) or address


def peers(output, ports):
    """Peer addresses per watched local port in `ss -Hnt state established`."""
    found = {}
    for line in output.splitlines():
        fields = line.split()
        if len(fields) < 4:
            continue
        port = fields[2].rpartition(':')[2]
        if port not in ports:
            continue
        host = fields[3].rpartition(':')[0].strip('[]').partition('%')[0]
        try:
            ip = client_address(host)
        except ValueError:
            continue
        if not ip.is_loopback:
            found.setdefault(port, set()).add(str(ip))
    return found


def address_order(value):
    ip = ipaddress.ip_address(value)
    return ip.version, ip


def whitelisted(address, networks, legacy_match=None):
    ip = client_address(address)
    return (ip.is_loopback or any(ip in network for network in networks)
            or (legacy_match is not None and legacy_match(ip)))


def whitelist_networks(items):
    return tuple(ipaddress.ip_network(item, strict=False) for item in items)


def watch(rules, output, previous, now, excluded=None, legacy_match=None, blocked=()):
    """Online addresses of every rule's port. An address counts only once seen
    in two consecutive minutes, so a port scan or a single short visit does not;
    `excluded` (blocked, or failed authentication) does not count at all, nor does
    one outside the rule's `sources`, whose cut connection may linger in `ss`.
    A rule with an IP limit adds the original PM's check: level 1 over the
    limit, 2 over `alarm_at`; an alert on a rise or after the cooldown, a silent
    reset at or under the limit. With `block`, the addresses past `block_at` that
    came online last are returned in `block`, the earliest keep their place.
    Those leave the count, so a port in `blocked` that is still full keeps its
    level: with equal thresholds it would otherwise alert at every newcomer."""
    current = peers(output, {str(rule['port']) for rule in rules})
    result = {}
    for rule in rules:
        port, limit = str(rule['port']), rule.get('ip_limit')
        old = previous.get(port, {})
        allowed = whitelist_networks(limit['whitelist'] if limit else ())
        skipped = (excluded or {}).get(port, set())
        if 'sources' in rule:
            sources = whitelist_networks(rule['sources'])
            skipped = skipped | {ip for ip in current.get(port, ()) if not whitelisted(ip, sources)}
        # Each address with the minute it was first seen; 1.1.4 kept a list.
        before = old.get('seen', {})
        before = before if isinstance(before, dict) else dict.fromkeys(before, now)
        seen = {ip: before.get(ip, now)
                for ip in sorted(current.get(port, set()) - skipped, key=address_order)
                if not whitelisted(ip, allowed, legacy_match)}
        seen = dict(list(seen.items())[:IP_SEEN])
        online = [ip for ip in seen if ip in before]
        count = len(online)
        level = 0 if not limit else 2 if count > alarm_at(limit) else 1 if count > limit['max_ips'] else 0
        if limit and limit.get('block') and port in blocked and count >= block_at(limit):
            level = max(level, old.get('level', 0))
        entry = {'seen': seen, 'count': count, 'level': level, 'ips': online[:15],
                 'seq': old.get('seq', 0), 'last': old.get('last', 0) if level else 0}
        if limit:
            entry.update(max_ips=limit['max_ips'], block_at=block_at(limit))
        if limit and limit.get('block') and count > block_at(limit):
            order = sorted(online, key=lambda ip: (seen[ip], address_order(ip)))
            entry['block'] = order[block_at(limit):]
        if level and (level > old.get('level', 0) or now - entry['last'] >= limit['cooldown_min'] * 60):
            entry.update(seq=entry['seq'] + 1, last=now)
        result[port] = entry
    return result


def connections():
    try:
        result = subprocess.run(
            ['ss', '-Hnt', 'state', 'established'], text=True, capture_output=True, timeout=15,
            env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C'},
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    return None if result.returncode else result.stdout


def reality_probes(ports, units):
    """Sources of failed REALITY handshakes on managed SB ports in the last few
    minutes. REALITY hands such a connection to its cover site, where it can
    stay established long enough to count as a client."""
    sources = {}
    for port in sorted(ports):
        path = units / f'node-manager-sb-{port}.service'
        if path.is_file() and not path.is_symlink():
            sources[path.name] = port
    if not sources:
        return {}
    try:
        result = subprocess.run(
            ['journalctl', '--since', '-3min', '-o', 'json', '--output-fields=_SYSTEMD_UNIT,MESSAGE',
             '-q', '--no-pager', *(f'_SYSTEMD_UNIT={unit}' for unit in sources)],
            text=True, capture_output=True, timeout=15, env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C'},
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        print(f'PM REALITY 日志读取失败：{error}', file=sys.stderr, flush=True)
        return {}
    if result.returncode:
        diagnostic = result.stderr.strip()[:512] or f'journalctl 返回 {result.returncode}'
        print(f'PM REALITY 日志读取失败：{diagnostic}', file=sys.stderr, flush=True)
        return {}

    found = {}
    invalid = 0
    for line in result.stdout.splitlines():
        try:
            record = json.loads(line)
            if not isinstance(record, dict):
                raise ValueError('日志记录格式无效')
        except ValueError:
            invalid += 1
            continue
        unit, message = record.get('_SYSTEMD_UNIT'), record.get('MESSAGE')
        if not isinstance(unit, str) or unit not in sources or not isinstance(message, str):
            continue
        for match in REALITY_PROBE.finditer(message):
            try:
                ip = client_address(match[1])
            except ValueError:
                continue
            found.setdefault(sources[unit], set()).add(str(ip))
    if invalid:
        print(f'PM 无法解析 {invalid} 条 REALITY 日志记录', file=sys.stderr, flush=True)
    return found


def block_set(ip):
    return 'v6' if ':' in ip else 'v4'


def block_script(owner, exists, add, drop, keep, *, repair_loopback=False):
    """Create the table at the first block, then delete and add (address, port)
    elements; without `keep` the whole table goes. Every rule is created once:
    `add rule` on a table that exists would repeat it."""
    if not keep:
        return f'delete table {BLOCK_TABLE}\n' if exists else ''
    if not exists and not add:
        return ''
    lines = [] if exists else [
        f'add table {BLOCK_TABLE} {{ comment "{owner}"; }}',
        f'add set {BLOCK_TABLE} v4 {{ type ipv4_addr . inet_service; flags timeout; }}',
        f'add set {BLOCK_TABLE} v6 {{ type ipv6_addr . inet_service; flags timeout; }}',
        # Before the PM counters at priority 10: blocked traffic is not metered.
        f'add chain {BLOCK_TABLE} input {{ type filter hook input priority 0; policy accept; }}',
        f'add rule {BLOCK_TABLE} input {BLOCK_LOOPBACK_RULE}',
        f'add rule {BLOCK_TABLE} input meta l4proto {{ tcp, udp }} ip saddr . th dport @v4 drop',
        f'add rule {BLOCK_TABLE} input meta l4proto {{ tcp, udp }} ip6 saddr . th dport @v6 drop',
    ]
    if exists and repair_loopback:
        # Insert before either legacy drop rule, keeping its live sets and timers.
        lines.append(f'insert rule {BLOCK_TABLE} input {BLOCK_LOOPBACK_RULE}')
    lines += [f'delete element {BLOCK_TABLE} {block_set(ip)} {{ {ip} . {port} }}' for ip, port in sorted(drop)]
    lines += [f'add element {BLOCK_TABLE} {block_set(ip)} {{ {ip} . {port} timeout {BLOCK_TIMEOUT} }}'
              for ip, port in sorted(add)]
    return '\n'.join(lines) + '\n' if lines else ''


def nft(*args, script=None):
    try:
        result = subprocess.run(
            ['nft', *args], input=script, text=True, capture_output=True, timeout=15,
            env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C'},
        )
    except (OSError, subprocess.TimeoutExpired):
        raise Rejected('无法执行 nftables，请检查软件包、内核和权限', 'pm_nft') from None
    if result.returncode:
        print('PM nftables: ' + result.stderr.strip()[:512], file=sys.stderr, flush=True)
        raise Rejected('nftables 检查或应用失败，请查看本机日志', 'pm_nft')
    return result.stdout


def entries(*args):
    try:
        return json.loads(nft('-j', '-n', *args))['nftables']
    except (ValueError, KeyError, TypeError):
        raise Rejected('无法识别 nftables 状态', 'pm_nft') from None


def table_comment(table):
    """nft 1.0.6 (Debian 12) leaves table comments out of its JSON; its text output keeps them."""
    if 'comment' in table:
        return table['comment']
    for line in nft('-t', 'list', 'table', table['family'], table['name']).splitlines()[1:]:
        line = line.strip()
        if line.endswith('{') or line == '}':
            # Only the table's own lines come before its first chain or set.
            return None
        match = re.fullmatch(r'comment "(.*)"', line)
        if match:
            return match[1]
    return None


def teardown(live):
    # The epoch must still exist in the same atomic transaction.
    return f'delete chain {live["table"]} epoch_{live["epoch"]}\ndelete table {live["table"]}\n'


def source_drops(sources, table):
    """Matches of the packets a port restricted to `sources` refuses, per IP family.
    The legacy table sees IPv4 alone and takes no expression naming a family."""
    legacy = table == LEGACY_TABLE
    for family, every in (('ip', '' if legacy else 'meta nfproto ipv4 '), ('ip6', 'meta nfproto ipv6 ')):
        if legacy and family == 'ip6':
            continue
        allowed = [item for item in sources if (':' in item) == (family == 'ip6')]
        yield f'{family} saddr != {{ {", ".join(allowed)} }} drop' if allowed else f'{every}drop'


def batch(owner, generation, old, new, values, reset_ports, exists, quotas=(), table=TABLE):
    """Keep counters and unchanged quota objects in place across rule edits. A
    quota created anew starts from its counters or, if higher, its use in `quotas`."""
    lines = []
    if exists:
        lines.extend(f'flush chain {table} {direction}' for direction in ('input', 'output'))
        lines.append(f'delete chain {table} epoch_{exists}')
    else:
        lines.append(f'create table {table} {{ comment "{owner}"; }}')
        for direction in ('input', 'output'):
            lines.append(f'add chain {table} {direction} {{ type filter hook {direction} priority 10; policy accept; }}')
    lines.append(f'add chain {table} epoch_{generation}')
    for port in sorted(set(old) | set(new), key=int):
        previous, current = old.get(port), new.get(port)
        reset = port in reset_ports
        old_quota = previous and previous['quota_bytes']
        new_quota = current and current['quota_bytes']
        keep_quota = old_quota and new_quota and not reset and all(
            previous[key] == current[key] for key in ('quota_bytes', 'mode')
        ) and (not previous['expired'] or current['expired'])
        if previous and (not current or reset):
            for kind in ('rx', 'tx'):
                lines.append(f'delete counter {table} {kind}_{port}')
        if old_quota and not keep_quota:
            lines.append(f'delete quota {table} quota_{port}')
        if not current:
            continue
        value = values[port]
        if not previous or reset:
            for kind in ('rx', 'tx'):
                lines.append(f'add counter {table} {kind}_{port} {{ packets 0 bytes {value[kind]}; }}')
        if new_quota and not keep_quota:
            used = min(new_quota, max(counted(value, current['mode']), dict(quotas).get(port, 0)))
            lines.append(f'add quota {table} quota_{port} {{ over {new_quota} bytes used {used} bytes; }}')
        # By port alone: conntrack may take a connection older than the rules for
        # the opposite direction and leave all of it unmetered.
        for chain, iface, field, counter in (
            ('input', 'iifname', 'dport', 'rx'),
            ('output', 'oifname', 'sport', 'tx'),
        ):
            match = f'{iface} != "lo" meta l4proto {{ tcp, udp }} th {field} {port}'
            # Every drop comes first: what is dropped uses no quota and is not metered.
            if current['expired']:
                lines.append(f'add rule {table} {chain} {match} drop')
                continue
            if counter == 'rx' and 'sources' in current:
                lines.extend(f'add rule {table} {chain} {match} {refused}'
                             for refused in source_drops(current['sources'], table))
            if counter == 'tx' and current['rate']:
                lines.append(f'add rule {table} {chain} {match} limit rate over {current["rate"]} bytes/second drop')
            if new_quota and (counter == 'tx' or current['mode'] == 'in_out'):
                lines.append(f'add rule {table} {chain} {match} quota name "quota_{port}" drop')
            lines.append(f'add rule {table} {chain} {match} counter name "{counter}_{port}"')
    return '\n'.join(lines) + '\n'


class Driver:
    def __init__(self, root=ROOT, units=SYSTEMD):
        self.root = private_directory(root)
        self.units = units
        self.checkpoint = self.root / 'checkpoint.json'
        self.transition = self.root / 'nft-transition.json'
        self.ip_watch = self.root / 'ip-watch.json'
        self.access_plan = self.root / 'access-plan.json'
        self.geo_refresh = None
        self.boot_id = pathlib.Path('/proc/sys/kernel/random/boot_id')
        self.owner = read(self.root / 'owner.json')

    def unit_files(self):
        return ((self.units / SERVICE_NAME, SERVICE_UNIT), (self.units / TIMER_NAME, TIMER_UNIT))

    def business_inventory(self, prospective=None):
        """Include confirmed and in-flight listeners, even without a PM meter."""
        for name in ('snell', 'sb', 'fw'):
            parent = self.root.parent
            module_root = parent if name == 'snell' else parent / name
            current = read(module_root / 'state.json', {})
            journal = read(module_root / 'recovery.json', {})
            states = current, journal.get('before', {}), journal.get('after', {})
            items = [item for state in states for item in state.get('resources', ())]
            if prospective is not None and prospective[0] == name:
                items.append(prospective[1])
            for item in items:
                yield name, port(item['port']), item.get('protocol')

    def business_ports(self, prospective=None):
        ports = {tag: set() for tag in ('tcp4', 'tcp6', 'udp4', 'udp6')}
        for name, listen, protocol in self.business_inventory(prospective):
            ports['tcp4'].add(listen)
            if name == 'fw':
                ports['udp4'].add(listen)
                continue
            ports['tcp6'].add(listen)
            if name == 'sb' and protocol == 'ss2022':
                ports['udp4'].add(listen)
                ports['udp6'].add(listen)
        return ports

    def access_dependencies(self, prospective=None):
        return {self.units / f'node-manager-{name}-{listen}.service.d' / PM_ACCESS_DROPIN
                for name, listen, _ in self.business_inventory(prospective)}

    def owned_access_dropins(self):
        owned = set()
        for directory in self.units.glob('node-manager-*.service.d'):
            if not re.fullmatch(r'node-manager-(snell|sb|fw)-[0-9]+\.service\.d', directory.name):
                continue
            path = directory / PM_ACCESS_DROPIN
            if path.exists() or path.is_symlink():
                if not access_dropin_owned(path):
                    raise Rejected('无法确认业务服务的 PM 访问依赖文件归属', 'pm_access')
                owned.add(path)
        return owned

    def access_dropins(self, active, prospective=None, *, reload=False):
        expected = self.access_dependencies(prospective) if active else set()
        owned = self.owned_access_dropins()
        for path in sorted(expected - owned):
            if path.parent.is_symlink():
                raise Rejected('业务服务覆盖目录为符号链接，拒绝写入访问依赖', 'pm_access')
            path.parent.mkdir(mode=0o755, exist_ok=True)
            if not access_dropin_directory_owned(path.parent):
                raise Rejected('无法确认业务服务覆盖目录归属', 'pm_access')
            atomic(path, PM_ACCESS_DEPENDENCY.encode(), 0o644)
        for path in sorted(owned - expected):
            remove(path)
            if not any(path.parent.iterdir()):
                path.parent.rmdir()
        if reload or expected != owned:
            command('systemctl', 'daemon-reload')

    def access_runtime(self):
        return Access(nft, entries, table_comment)

    def access_source(self):
        signatures = []
        for file in pm_geo.FILES.values():
            info = (self.root / file).lstat()
            signatures.append([info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns])
        return signatures

    def compile_access(self, selected):
        try:
            source = self.access_source()
            ranges = pm_geo.access_ranges(self.root, selected)
            if self.access_source() != source:
                raise Rejected('归属库正在更新，请稍后重试', 'pm_geo_unavailable')
        except OSError as error:
            raise Rejected('归属库尚未就绪', 'pm_geo_unavailable') from error
        if not any(ranges.values()):
            raise Rejected('归属库没有所选省份的地址范围', 'pm_geo_unavailable')
        return {'provinces': selected, 'source': source, 'ranges': ranges}

    def prepare_access_data(self):
        # Download before the PM writer lock so existing policy and accounting
        # continue to run while preparing the first province selection.
        if not pm_geo.ready(self.root):
            pm_geo.refresh(self.root)
        if not pm_geo.ready(self.root):
            raise Rejected('归属库尚未就绪', 'pm_geo_unavailable')

    def saved_access(self, state):
        selected = state.get('access_provinces')
        if not selected:
            return None
        plan = read(self.access_plan, {})
        if not isinstance(plan, dict) or plan.get('provinces') != selected or 'source' not in plan:
            raise Rejected('已确认的省级访问规则文件不可用', 'pm_access')
        address_sets(plan)
        return plan

    def access_unit_exists(self):
        path = self.units / ACCESS_NAME
        present = path.exists()
        if path.is_symlink() or (present and not access_unit_owned(path, ACCESS_UNIT)):
            raise Rejected('PM 访问规则启动单元已被外部修改', 'pm_access')
        info = self.unit_info(ACCESS_NAME)
        expected = ('loaded', str(path)) if present else ('not-found', '')
        if info['DropInPaths'] or (info['LoadState'], info['FragmentPath']) != expected:
            raise Rejected('PM 访问规则启动单元的归属无法核实', 'pm_access')
        return present

    def ensure_access_boot(self):
        if not self.access_unit_exists():
            atomic(self.units / ACCESS_NAME, ACCESS_UNIT.encode(), 0o644)
            command('systemctl', 'daemon-reload')
            self.access_unit_exists()
        command('systemctl', 'enable', ACCESS_NAME)

    def set_access(self, plan, *, remove_unit=False, keep_dependencies=False):
        if plan is not None:
            self.ensure_access_boot()
        unit = self.units / ACCESS_NAME
        self.access_runtime().sync(self.owner, plan, self.business_ports())
        if plan is not None:
            if read(self.access_plan) != plan:
                write(self.access_plan, plan)
            command('systemctl', 'start', ACCESS_NAME)
            self.access_dropins(True)
        else:
            if not keep_dependencies:
                self.access_dropins(False)
            remove(self.access_plan)
            if remove_unit and (unit.exists() or unit.is_symlink()) and self.access_unit_exists():
                command('systemctl', 'disable', '--now', ACCESS_NAME)
                remove(unit)
                command('systemctl', 'daemon-reload')

    def sync_access(self, state, prospective=None, *, refresh=False):
        selected = state.get('access_provinces')
        if not selected:
            return
        try:
            plan = self.saved_access(state)
        except (OSError, ValueError) as error:
            # A missing policy file after an unexpected local failure must not
            # open the managed ports. Maintain an empty allow set until fixed.
            self.fail_closed_access(self.business_ports(prospective), error)
        if refresh:
            try:
                if plan['source'] != self.access_source():
                    plan = self.compile_access(selected)
            except (OSError, Rejected) as error:
                print(f'PM 访问归属更新失败，保留原规则：{error}', file=sys.stderr, flush=True)
        self.sync_access_rules(plan, self.business_ports(prospective))
        if not refresh:
            self.access_dropins(True, prospective)
        if refresh and read(self.access_plan) != plan:
            write(self.access_plan, plan)

    def fail_closed_access(self, ports, error):
        self.access_runtime().sync(read(self.root / 'owner.json'), {'ranges': {'v4': [], 'v6': []}}, ports)
        raise Rejected('省级访问规则文件不可用，已拒绝受管端口的外部连接', 'pm_access') from error

    def sync_access_rules(self, plan, ports):
        try:
            self.access_runtime().sync(read(self.root / 'owner.json'), plan, ports)
        except InvalidRanges as error:
            self.fail_closed_access(ports, error)

    @contextmanager
    def protect_business(self, prospective=None):
        # Serialize reservation with PM maintenance so it cannot drop a port
        # between reservation and the business controller committing it.
        if not read(self.root / 'state.json', {}).get('access_provinces'):
            yield None
            return
        with (self.root / 'write.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if (self.root / 'recovery.json').exists():
                raise Rejected('PM 有未完成的操作，请先恢复', 'pm_access')
            state = read(self.root / 'state.json', {})
            self.sync_access(state)

            def reserve():
                self.sync_access(state, prospective)

            try:
                # Only reserve after the business driver confirms the port is
                # available or already owned by that instance.
                yield reserve if prospective is not None and state.get('access_provinces') else None
            finally:
                try:
                    self.sync_access(state)
                except (OSError, ValueError) as error:
                    print(f'PM 受管端口访问规则待重新核实：{error}', file=sys.stderr, flush=True)

    def access_boot(self):
        with (self.root / 'write.lock').open('a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                writable = True
            except BlockingIOError:
                # systemd may start this dependency while a transaction holds
                # the lock and waits for the business service. In that case
                # use only the already-confirmed live policy; never wait back.
                writable = False
            journal = read(self.root / 'recovery.json', {})
            state = read(self.root / 'state.json', {})
            prepared = journal.get('phase') == 'prepared' and 'access_before' in journal['backup']
            if writable and not prepared:
                self.sync_access(state)
                return
            plan = journal['backup']['access_before'] if prepared else self.saved_access(state)
            ports = self.business_ports()
            if writable:
                self.sync_access_rules(plan, ports)
                if plan is not None:
                    if read(self.access_plan) != plan:
                        write(self.access_plan, plan)
                    self.access_dropins(True)
            else:
                # The controller can be starting the boot dependency after a
                # new plan was already installed but before it commits state.
                owner = read(self.root / 'owner.json')
                after = journal['after'].get('access_provinces') if prepared else None
                if plan is None and not after:
                    return
                access = self.access_runtime()
                if plan is not None and access.ready(owner, plan, ports):
                    return
                candidate = read(self.access_plan) if after else None
                if isinstance(candidate, dict) and candidate.get('provinces') == after and access.ready(owner, candidate, ports):
                    return
                raise Rejected('受管端口的省级访问规则尚未应用，拒绝启动服务', 'pm_access')

    def inspect(self):
        tables = {(row['table'].get('family'), row['table'].get('name'))
                  for row in entries('list', 'tables') if 'table' in row}
        found = [table for table in (TABLE, LEGACY_TABLE) if tuple(table.split()) in tables]
        if not found:
            return None
        if len(found) > 1:
            raise Rejected('存在无法确认归属的 nftables 表，已拒绝修改', 'pm_conflict')
        fingerprint, values, quotas, epochs = [], {}, {}, []
        owned = False
        for row in entries('list', 'table', *found[0].split()):
            kind, value = next(iter(row.items()))
            if kind == 'metainfo':
                continue
            if kind == 'table':
                owned = bool(self.owner and table_comment(value) == self.owner)
            if kind == 'chain' and re.fullmatch(r'epoch_[0-9a-f]{16}', value['name']):
                epochs.append(value['name'][6:])
            if kind == 'counter':
                match = re.fullmatch(r'(rx|tx)_([1-9][0-9]{0,4})', value['name'])
                if match:
                    counter, port = match.groups()
                    values.setdefault(port, {})[counter] = min(value['bytes'], MAX_COUNTER)
            ignored = {'handle'}
            if kind == 'counter':
                ignored.update(('packets', 'bytes'))
            if kind == 'quota':
                ignored.add('used')
                match = re.fullmatch(r'quota_([1-9][0-9]{0,4})', value['name'])
                if match:
                    quotas[match[1]] = value.get('used', 0)
            fingerprint.append({kind: {key: v for key, v in value.items() if key not in ignored}})
        if not owned or len(epochs) != 1:
            raise Rejected('存在无法确认归属的 nftables 表，已拒绝修改', 'pm_conflict')
        return {'table': found[0], 'fingerprint': revision(fingerprint), 'epoch': epochs[0], 'values': values, 'quotas': quotas}

    def table(self, live):
        """Where rules belong now. A failed upgrade rolls back to code that may know
        only the legacy table, so rules move there only after the upgrade is final."""
        if not (self.root.parent / 'component-recovery.json').exists():
            return TABLE
        return live['table'] if live else LEGACY_TABLE

    def sample(self, live, checkpoint):
        if not live or not checkpoint or live['fingerprint'] != checkpoint['fingerprint']:
            raise Rejected('PM 表缺失或被外部修改，请先核实本机规则', 'pm_drift')
        if set(live['values']) != set(checkpoint['plan']) or any(
            set(value) != {'rx', 'tx'} for value in live['values'].values()
        ):
            raise Rejected('PM 计数对象不完整', 'pm_drift')
        if any(value[key] < checkpoint['values'][port][key]
               for port, value in live['values'].items() for key in ('rx', 'tx')):
            raise Rejected('PM 计数器被外部重置，请先核实本机规则', 'pm_drift')
        limits = {port: rule['quota_bytes'] for port, rule in checkpoint['plan'].items() if rule['quota_bytes']}
        if set(live['quotas']) != set(limits) or any(
            type(used) is not int or not checkpoint.get('quotas', {}).get(port, 0) <= used <= limits[port]
            for port, used in live['quotas'].items()
        ):
            raise Rejected('PM 配额用量被外部重置，请先核实本机规则', 'pm_drift')
        return {**checkpoint, 'values': live['values'], 'quotas': live['quotas'], 'sampled_at': int(time.time())}

    def settle(self, live):
        """Finish an interrupted nft transaction only if its generation committed."""
        pending = read(self.transition)
        saved = read(self.checkpoint)
        if pending:
            if live and live['epoch'] == pending['epoch']:
                if set(live['values']) != set(pending['plan']) or any(
                    set(value) != {'rx', 'tx'} for value in live['values'].values()
                ):
                    raise Rejected('PM 新规则的计数对象不完整', 'pm_drift')
                saved = {**pending, **live, 'sampled_at': int(time.time())}
                write(self.checkpoint, saved)
            elif live and (not saved or live['fingerprint'] != saved['fingerprint']):
                raise Rejected('PM 待恢复事务与当前 nftables 表不一致', 'pm_drift')
            remove(self.transition)
        return saved

    def replace(self, live, saved, target, rebuild=(), zero=(), rollback_of=None, quotas=None):
        if not isinstance(self.owner, str) or not re.fullmatch(r'node-manager/pm/[0-9a-f]{32}', self.owner):
            raise Rejected('PM 表的本机所有权记录缺失或损坏', 'pm_drift')
        table = self.table(live)
        moved = live and live['table'] != table
        old = saved['plan'] if live and not moved else {}
        values = {
            port: {'rx': 0, 'tx': 0} if port in zero else
            (saved['values'].get(port, {'rx': 0, 'tx': 0}) if saved else {'rx': 0, 'tx': 0})
            for port in target
        }
        if quotas is None:
            # The packet that reached a quota was dropped, so counters stop just short of it.
            before = saved['plan'] if saved else {}
            quotas = {port: used for port, used in (saved or {}).get('quotas', {}).items()
                      if port in target and port in before and port not in zero
                      and all(before[port][key] == target[port][key] for key in ('quota_bytes', 'mode'))}
        generation = secrets.token_hex(8)
        script = (teardown(live) if moved else '') + batch(
            self.owner, generation, old, target, values, rebuild, None if moved else live and live['epoch'], quotas, table)
        nft('-c', '-f', '-', script=script)
        write(self.transition, {'epoch': generation, 'plan': target, 'values': values, 'layout': LAYOUT,
                                'boot': self.boot_id.read_text().strip(), 'rollback_of': rollback_of})
        nft('-f', '-', script=script)
        applied = self.inspect()
        if not applied or applied['epoch'] != generation:
            raise Rejected('无法核实 PM 新规则已应用', 'pm_drift')
        return self.settle(applied)

    def reconcile(self, state, reset_port=None, keep_period_port=None, allow_missing=False, bootstrap=False):
        live = self.inspect()
        saved = self.settle(live)
        boot = self.boot_id.read_text().strip()
        if live:
            saved = self.sample(live, saved)
        elif saved:
            if saved['boot'] == boot and not allow_missing:
                raise Rejected('本次开机期间 PM 表被删除，请先核实本机规则', 'pm_drift')
            self.check_saved_state(state, saved)
        elif not bootstrap:
            raise Rejected('PM 检查点缺失，禁止以零用量重建', 'pm_drift')
        previous = saved['plan'] if saved else {}
        target = self.expected_plan(state)
        resets = {
            port for port in previous.keys() & target.keys()
            if previous[port]['period'] != target[port]['period'] and port != keep_period_port
        }
        if reset_port is not None:
            resets.add(str(reset_port))
        if (not live or previous != target or resets or saved.get('layout') != LAYOUT
                or live['table'] != self.table(live)):
            return self.replace(live, saved, target, resets, resets)
        write(self.checkpoint, saved)
        return saved

    @staticmethod
    def expected_plan(state):
        return plan(state, dt.datetime.now(dt.timezone.utc).date())

    @staticmethod
    def unit_states():
        """Both PM units in one systemctl call, for the status every poll reads."""
        keys = ('Id', 'LoadState', 'FragmentPath', 'DropInPaths', 'ActiveState', 'UnitFileState')
        result = command('systemctl', 'show', '--all', '--property=' + ','.join(keys),
                         SERVICE_NAME, TIMER_NAME, check=False)
        states = {}
        for block in result.stdout.decode().split('\n\n'):
            info = dict(line.split('=', 1) for line in block.splitlines() if '=' in line)
            if info:
                states[info.get('Id')] = info
        if set(states) != {SERVICE_NAME, TIMER_NAME} or any(
                key not in info for info in states.values() for key in keys):
            raise Rejected('无法核实 PM 定时单元归属', 'pm_timer')
        return states

    @staticmethod
    def unit_info(name):
        keys = 'LoadState,FragmentPath,DropInPaths,ActiveState'
        result = command('systemctl', 'show', '--all', f'--property={keys}', name, check=False)
        info = dict(line.split('=', 1) for line in result.stdout.decode().splitlines() if '=' in line)
        if any(key not in info for key in keys.split(',')):
            raise Rejected('无法核实 PM 定时单元归属', 'pm_timer')
        return info

    @staticmethod
    def complete(item, _existing):
        return item

    def prepare(self, action, before, after, payload):
        if action == 'install':
            for path, _ in self.unit_files():
                info = self.unit_info(path.name)
                if (path.exists() or path.is_symlink() or info['LoadState'] != 'not-found'
                        or info['FragmentPath'] or info['DropInPaths']):
                    raise Rejected('检测到同名 PM 单元，已拒绝接管', 'pm_conflict')
            if self.inspect() or read(self.checkpoint) or read(self.transition):
                raise Rejected('检测到已有 PM 状态，已拒绝接管', 'pm_conflict')
            return {'installed': False}
        if action == 'configure':
            if self.transition.exists():
                raise Rejected('计量事务待恢复，请先核实 PM 状态', 'pm_drift')
            owner_prefix(self.owner)
            self.access_runtime().inspect(self.owner)
            after.pop('provinces', None)
            if not after['access_provinces']:
                after.pop('access_provinces')
            backup = {'kind': 'access'}
        else:
            saved = self.verify(before, {})
            backup = {'installed': True, 'state': before, 'checkpoint': saved,
                      'uninstall': action == 'core_uninstall',
                      'reset_port': str(payload['port']) if action == 'reset' else None}
        if action == 'core_uninstall':
            if before['resources'] or saved['plan']:
                raise Rejected('请先删除所有受管 PM 规则', 'core_in_use')
            if before.get('access_provinces') and any(self.business_ports().values()):
                raise Rejected('请先明确关闭省级访问白名单，再卸载流量与访问控制', 'pm_access')
            after.pop('access_provinces', None)
            after.pop('provinces', None)
        if action in ('configure', 'core_uninstall'):
            unit = self.units / ACCESS_NAME
            prior_unit = unit.exists() or unit.is_symlink()
            if prior_unit or action == 'configure':
                self.access_unit_exists()
            self.owned_access_dropins()
            try:
                prior_access = self.saved_access(before)
            except (OSError, ValueError):
                # A replacement or explicit disable can repair this state;
                # rollback remains closed if the old allow ranges were lost.
                prior_access = {'provinces': before['access_provinces'], 'source': None,
                                'ranges': {'v4': [], 'v6': []}}
            backup.update(access_before=prior_access, access_unit_before=prior_unit)
        return backup

    def apply(self, action, before, after, payload):
        if action == 'install':
            if self.owner is None:
                self.owner = 'node-manager/pm/' + secrets.token_hex(16)
                write(self.root / 'owner.json', self.owner)
            self.reconcile(after, bootstrap=True)
            for path, content in self.unit_files():
                atomic(path, content.encode(), 0o644)
            command('systemctl', 'daemon-reload')
            # The oneshot waits on write.lock. Do not synchronously start it here.
            command('systemctl', 'enable', '--now', TIMER_NAME)
            return
        if action == 'core_uninstall':
            self.set_access(None, remove_unit=True)
            self.restore({'installed': False})
            return
        if action == 'configure':
            selected = after.get('access_provinces')
            if selected:
                self.set_access(self.compile_access(selected))
            else:
                self.set_access(None, keep_dependencies=True)
            return
        port = payload['port']
        old = next((rule for rule in before['resources'] if rule['port'] == port), None)
        new_period = action == 'apply' and old and old['reset_day'] != payload['reset_day']
        self.reconcile(after, port if action == 'reset' else None, str(port) if new_period else None)

    def access_ready(self, state):
        plan = self.saved_access(state)
        if plan is not None:
            if (plan['source'] is None or not self.access_unit_exists()
                    or command('systemctl', 'is-enabled', '--quiet', ACCESS_NAME, check=False).returncode
                    or not all(access_dropin_owned(path) for path in self.access_dependencies())):
                return False
        return self.access_runtime().ready(self.owner, plan, self.business_ports())

    def verify(self, state, payload):
        if payload and 'access_provinces' in payload:
            if not self.access_ready(state):
                raise Rejected('无法核实省级访问规则', 'pm_access')
            return
        if not state['installed']:
            if self.inspect() or self.blocked() is not None or read(self.checkpoint) or read(self.transition):
                raise Rejected('PM 规则表、阻断表或检查点仍然存在', 'pm_conflict')
            for path, _ in self.unit_files():
                info = self.unit_info(path.name)
                if (path.exists() or path.is_symlink() or info['LoadState'] != 'not-found'
                        or info['FragmentPath'] or info['DropInPaths']):
                    raise Rejected('PM 定时单元仍然存在', 'pm_conflict')
            return
        if not self.units_match() or not self.timer_active():
            raise Rejected('PM 定时单元未正常启用，请查看本机服务', 'pm_timer')
        return self.sample(self.inspect(), read(self.checkpoint))

    def refresh(self, state):
        if not state['installed']:
            return
        stale = [(path, content) for path, content in self.unit_files()
                 if not path.exists() or path.read_text() != content]
        for path, content in stale:
            atomic(path, content.encode(), 0o644)
        if stale:
            command('systemctl', 'daemon-reload')
        # Rebuilds the table to the current layout; counters carry over as on any rule edit.
        self.reconcile(state)

    def units_match(self, states=None):
        try:
            for path, content in self.unit_files():
                if path.is_symlink() or path.read_text() != content:
                    return False
                info = states[path.name] if states else self.unit_info(path.name)
                if (info['LoadState'] != 'loaded' or info['FragmentPath'] != str(path)
                        or info['DropInPaths']):
                    return False
            return True
        except OSError:
            return False

    def recover_committed(self, state, backup):
        if backup.get('kind') == 'access':
            self.sync_access(state)
            self.verify(state, {'access_provinces': state.get('access_provinces', [])})
            return
        checkpoint = read(self.checkpoint)
        if checkpoint and checkpoint['boot'] != self.boot_id.read_text().strip() and not self.inspect():
            self.reconcile(state)
        self.verify(state, {})
        self.sync_access(state)

    @staticmethod
    def timer_active(states=None):
        if states:
            # The states for which `systemctl is-enabled` exits 0.
            timer = states[TIMER_NAME]
            return timer['ActiveState'] == 'active' and timer['UnitFileState'] in (
                'enabled', 'enabled-runtime', 'static', 'alias', 'indirect', 'generated', 'transient')
        return all(command('systemctl', action, '--quiet', TIMER_NAME, check=False).returncode == 0
                   for action in ('is-active', 'is-enabled'))

    def restore(self, backup):
        if 'access_before' in backup:
            self.set_access(backup['access_before'], remove_unit=not backup['access_unit_before'])
            if backup.get('kind') == 'access':
                return
        live = self.inspect()
        saved = self.settle(live)
        if not backup['installed']:
            if live:
                self.sample(live, saved)
            for path, content in self.unit_files():
                if path.is_symlink() or (path.exists() and path.read_text() != content):
                    raise Rejected('PM 定时单元已被外部修改', 'pm_conflict')
            for path, _ in self.unit_files():
                info = self.unit_info(path.name)
                if info['DropInPaths'] or (info['FragmentPath'] and info['FragmentPath'] != str(path)):
                    raise Rejected('PM 定时单元的实际加载路径不匹配', 'pm_conflict')
            if (self.units / TIMER_NAME).exists():
                command('systemctl', 'disable', '--now', TIMER_NAME)
            if (self.units / SERVICE_NAME).exists():
                # A queued oneshot may be waiting for our writer lock.
                command('systemctl', 'stop', SERVICE_NAME)
            for path, _ in self.unit_files():
                remove(path)
            command('systemctl', 'daemon-reload')
            if live:
                nft('-f', '-', script=teardown(live))
            # Unlike the minute's check, uninstall fails rather than leave it behind.
            if self.blocked() is not None:
                nft('-f', '-', script=block_script(self.owner, True, (), (), False))
            remove(self.checkpoint)
            remove(self.ip_watch)
            return
        prior = backup['checkpoint']
        if backup.get('uninstall'):
            self.restore_empty_runtime(live, saved, prior)
            self.verify(backup['state'], {})
            return
        target = prior['plan']
        reset_port = backup.get('reset_port')
        if saved and saved.get('rollback_of') == prior['epoch']:
            if not live and saved['boot'] != self.boot_id.read_text().strip():
                self.replace(None, saved, target, rollback_of=prior['epoch'])
            self.verify(backup['state'], {})
            return
        if live:
            saved = self.sample(live, saved)
            if (not reset_port or saved['epoch'] == prior['epoch']) and saved['plan'] == target and all(
                port in saved['values'] and
                all(saved['values'][port][key] >= value[key] for key in ('rx', 'tx'))
                for port, value in prior['values'].items()
            ):
                self.verify(backup['state'], {})
                return
        else:
            saved = None
        # A failed delete or reset can remove counters. Restore their durable pre-change values.
        changed = set()
        merged = dict(saved['values']) if saved else {}
        for port, value in prior['values'].items():
            if not saved or port not in saved['plan'] or saved['plan'][port]['period'] != target[port]['period']:
                merged[port] = value
                changed.add(port)
            elif port == reset_port and saved['epoch'] != prior['epoch']:
                merged[port] = {key: min(MAX_COUNTER, merged[port][key] + value[key]) for key in ('rx', 'tx')}
                changed.add(port)
            elif any(merged[port][key] < value[key] for key in ('rx', 'tx')):
                merged[port] = {key: max(merged[port][key], value[key]) for key in ('rx', 'tx')}
                changed.add(port)
        self.replace(live, {'plan': saved['plan'] if saved else {}, 'values': merged}, target, changed,
                     rollback_of=prior['epoch'], quotas=prior.get('quotas', {}))
        self.verify(backup['state'], {})

    def restore_empty_runtime(self, live, saved, prior):
        for path, content in self.unit_files():
            info = self.unit_info(path.name)
            if (path.is_symlink() or (path.exists() and path.read_text() != content)
                    or info['DropInPaths'] or (info['FragmentPath'] and info['FragmentPath'] != str(path))):
                raise Rejected('PM 定时单元归属发生变化，禁止自动恢复', 'pm_conflict')
        if live:
            if self.sample(live, saved)['plan']:
                raise Rejected('存在非空 PM 规则，禁止自动恢复', 'pm_conflict')
        else:
            self.replace(None, prior, {})
        for path, content in self.unit_files():
            if not path.exists():
                atomic(path, content.encode(), 0o644)
        command('systemctl', 'daemon-reload')
        if not self.units_match():
            raise Rejected('PM 定时单元恢复后归属不一致', 'pm_conflict')
        if not self.timer_active():
            command('systemctl', 'enable', '--now', TIMER_NAME)

    def status(self, state):
        if not state['installed']:
            return False, {}
        try:
            states = self.unit_states()
            if not self.units_match(states) or not self.timer_active(states):
                raise Rejected('PM 定时单元不可用', 'pm_timer')
            saved = read(self.checkpoint)
            data = self.sample(self.inspect(), saved)
            failed = states[SERVICE_NAME]['ActiveState'] == 'failed'
        except (Rejected, OSError, ValueError, subprocess.TimeoutExpired):
            return True, {}
        usage = {}
        expected = self.expected_plan(state)
        limited = {str(rule['port']) for rule in state['resources'] if 'ip_limit' in rule}
        try:
            recent = read(self.ip_watch, {})
        except ValueError:
            recent = {}
        # A stopped check must not keep showing its last count as current.
        ips = recent.get('ports', {}) if time.time() - recent.get('sampled_at', 0) <= 150 else {}
        for port, values in data['values'].items():
            rule = data['plan'][port]
            used = data['quotas'].get(port, 0)
            quota = rule['quota_bytes']
            if expected.get(port) != rule:
                alert = 'maintenance_pending'
            elif rule['expired']:
                alert = 'expired'
            elif quota and used >= quota:
                alert = 'quota_reached'
            elif quota and used * 100 >= quota * 80:
                alert = 'quota_warning'
            else:
                alert = 'normal'
            usage[port] = {**values, 'sampled_at': data['sampled_at'], 'period_start': rule['period'], 'alert': alert}
            if port in ips:
                entry = ips[port]
                usage[port].update(ip_count=entry['count'], ip_list=entry['ips'])
                if entry.get('ip_info'):
                    usage[port]['ip_info'] = entry['ip_info']
                if port in limited:
                    usage[port].update(ip_level=entry['level'], ip_alert=entry['seq'])
        return failed or time.time() - saved['sampled_at'] > 150, usage

    @staticmethod
    def check_saved_state(state, saved):
        try:
            policies = plan({'resources': [resource(rule) for rule in state['resources']]},
                            dt.datetime.now(dt.timezone.utc).date())
            if set(policies) != set(saved['plan']) or set(policies) != set(saved['values']):
                raise ValueError()
            if not re.fullmatch(r'[0-9a-f]{64}', saved['fingerprint']):
                raise ValueError()
            # Another layout may have converted the quota differently; its rules are rebuilt.
            keys = ('mode', 'rate') + (('quota_bytes',) if saved.get('layout') == LAYOUT else ())
            for port, policy in policies.items():
                if any(saved['plan'][port][key] != policy[key] for key in keys):
                    raise ValueError()
                values = saved['values'][port]
                if set(values) != {'rx', 'tx'} or any(type(n) is not int or not 0 <= n <= MAX_COUNTER for n in values.values()):
                    raise ValueError()
        except (KeyError, TypeError, ValueError):
            raise Rejected('PM 检查点与确认的规则不一致，禁止自动恢复', 'pm_drift') from None

    @contextmanager
    def local_lock(self, *, lock_writer=True):
        from install import LIFECYCLE_LOCK, PURGE_JOURNAL, lock, present

        with ExitStack() as locks:
            if self.root == ROOT:
                locks.enter_context(lock(LIFECYCLE_LOCK))
                if present(PURGE_JOURNAL):
                    raise Rejected('组件清理尚未完成，请使用相同安装器重试 uninstall --purge')
            locks.enter_context(lock(self.root.parent / 'lifecycle.lock'))
            if lock_writer:
                writer = locks.enter_context((self.root / 'write.lock').open('a'))
                fcntl.flock(writer, fcntl.LOCK_EX)
            if (self.root.parent / 'component-recovery.json').exists():
                raise Rejected('有未完成的组件升级，再运行 nodehelm 完成')
            if (self.root / 'recovery.json').exists():
                raise Rejected('PM 有未完成的操作，再运行 nodehelm 完成')
            yield

    def disable_empty(self):
        # The controller takes the writer lock. Keep the outer lifecycle locks
        # here so local uninstall cannot run during component maintenance.
        with self.local_lock(lock_writer=False):
            state = read(self.root / 'state.json', {'installed': False, 'resources': []})
            if not state['installed']:
                if any(path.exists() or path.is_symlink() for path, _ in self.unit_files()):
                    raise Rejected('存在无法确认归属的 PM 单元，请核实本机状态')
                return
            controller = Controller(self.root, self, SPEC)
            result = controller.execute({'id': secrets.token_hex(16), 'module': 'pm',
                                         'action': 'core_uninstall', 'revision': revision(state),
                                         'payload': {}}, local=True)
            if result['status'] != 'succeeded':
                raise Rejected(result['message'], result.get('code', 'pm_conflict'))

    def repair_missing(self):
        with self.local_lock():
            state = read(self.root / 'state.json')
            saved = read(self.checkpoint)
            if not state or not state['installed'] or not saved or self.transition.exists():
                raise Rejected('没有可安全恢复的 PM 已确认状态，或有待核实的规则事务')
            if self.inspect():
                raise Rejected('PM 表仍然存在，请核实外部修改；此操作只重建完全缺失的表', 'pm_drift')
            if not self.units_match() or not self.timer_active():
                raise Rejected('PM 定时单元归属或运行状态异常', 'pm_timer')
            self.reconcile(state, allow_missing=True)
            self.verify(state, {})

    def maintain(self):
        with (self.root / 'write.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if read(self.root.parent / 'component-recovery.json', {}).get('phase') == 'switching':
                raise Rejected('组件文件正在切换，暂停 PM 维护直至升级恢复')
            if (self.root / 'recovery.json').exists():
                print('PM 等待恢复，请运行 nodehelm', file=sys.stderr)
                return
            state = read(self.root / 'state.json')
            if state and state['installed']:
                try:
                    self.sync_access(state, refresh=True)
                except (OSError, ValueError) as error:
                    print(f'PM 省级访问白名单检查失败：{error}', file=sys.stderr, flush=True)
                try:
                    self.reconcile(state)
                finally:
                    self.watch_ips(state)

    def upkeep(self, state):
        if (state['installed'] and (state['resources'] or state.get('access_provinces') or state.get('provinces'))
                and (self.geo_refresh is None or not self.geo_refresh.is_alive())):
            # Neither the Hub poller nor the PM timer waits for network I/O.
            self.geo_refresh = threading.Thread(target=pm_geo.refresh, args=(self.root,), daemon=True,
                                                name='pm-province-data')
            self.geo_refresh.start()

    def blocked(self, *, inspect_loopback=False):
        """(address, port) pairs in our block table, None without one. A table
        of that name that is not ours is never read or changed. The watcher
        additionally asks whether the first rule already exempts loopback."""
        family, name = BLOCK_TABLE.split()
        if not any(row.get('table', {}).get('family') == family and row['table'].get('name') == name
                   for row in entries('list', 'tables')):
            return None
        rows = entries('list', 'table', family, name)
        table = next((row['table'] for row in rows if 'table' in row), None)
        if not (table and self.owner and table_comment(table) == self.owner):
            raise Rejected('存在同名但不属于 PM 的阻断表，已跳过阻断', 'pm_conflict')

        found = set()
        for row in rows:
            for item in row.get('set', {}).get('elem', []):
                value = item.get('elem', {}).get('val', item) if isinstance(item, dict) else item
                pair = value.get('concat') if isinstance(value, dict) else None
                if isinstance(pair, list) and len(pair) == 2:
                    # Keep the original address family for deleting legacy
                    # IPv4-mapped entries from their IPv6 set.
                    found.add((str(ipaddress.ip_address(pair[0])), str(pair[1])))
        if inspect_loopback:
            first = next((row['rule'] for row in rows if row.get('rule', {}).get('chain') == 'input'), {})
            return found, first.get('expr') == BLOCK_LOOPBACK_EXPR
        return found

    def unblock_all(self):
        try:
            if self.blocked() is not None:
                nft('-f', '-', script=block_script(self.owner, True, (), (), False))
        except (Rejected, ValueError) as error:
            print(f'PM 阻断表未删除：{error}', file=sys.stderr, flush=True)

    def clear_port_ips(self, port):
        port = str(port)
        drop = {(ip, listen) for ip, listen in self.blocked() or () if listen == port}
        if drop:
            nft('-f', '-', script=block_script(self.owner, True, (), drop, True))
        try:
            recent = read(self.ip_watch, {})
        except (json.JSONDecodeError, UnicodeDecodeError):
            # A corrupt sample already has no usable per-port history.
            remove(self.ip_watch)
            return
        ports = recent.get('ports', {}) if isinstance(recent, dict) else None
        if not isinstance(ports, dict):
            remove(self.ip_watch)
            return
        if port in ports:
            del ports[port]
            write(self.ip_watch, recent)

    def update_blocks(self, exists, add, drop, keep, repair_loopback):
        script = block_script(self.owner, exists, add, drop, keep, repair_loopback=repair_loopback)
        if script:
            try:
                nft('-f', '-', script=script)
            except Rejected as error:
                print(f'PM 阻断未生效：{error}', file=sys.stderr, flush=True)

    def watch_ips(self, state):
        rules = state['resources']
        if not rules:
            remove(self.ip_watch)
            self.unblock_all()
            return
        # Blocking is best effort: it never stops the count or the alerts.
        try:
            live = self.blocked(inspect_loopback=True)
            current, guarded = live if live is not None else (None, True)
        except (Rejected, ValueError) as error:
            print(f'PM 阻断状态不可读：{error}', file=sys.stderr, flush=True)
            current, guarded = False, True
        output = connections()
        if output is None:
            if current is not None and current is not False:
                loopback = {(ip, port) for ip, port in current if client_address(ip).is_loopback}
                self.update_blocks(True, (), loopback, True, not guarded)
            print('PM 无法读取 TCP 连接，跳过本轮 IP 检查', file=sys.stderr, flush=True)
            return
        now = int(time.time())
        try:
            previous = read(self.ip_watch, {}).get('ports', {})
        except ValueError:
            previous = {}
        watched_ports = {str(rule['port']) for rule in rules}
        try:
            singbox = read(self.root.parent / 'sb' / 'state.json', {})
            reality_ports = {str(item['port']) for item in singbox.get('resources', ())
                             if item.get('protocol', 'reality') == 'reality'}
        except (OSError, ValueError, TypeError, KeyError, AttributeError) as error:
            print(f'PM 无法读取 sing-box Reality 实例：{error}', file=sys.stderr, flush=True)
            reality_ports = set()
        excluded = reality_probes(watched_ports & reality_ports, self.units)
        for ip, port in current or ():
            excluded.setdefault(port, set()).add(str(client_address(ip)))
        blocking = {str(rule['port']): whitelist_networks(rule['ip_limit']['whitelist'])
                    for rule in rules if rule.get('ip_limit', {}).get('block')}
        # The earlier release counted selected provinces differently. Preserve
        # that old policy only until the operator saves the new access policy.
        legacy = frozenset(state.get('provinces', ()))
        with ExitStack() as stack:
            databases = stack.enter_context(pm_geo.load(self.root)) if legacy else {}

            @lru_cache(maxsize=IP_SEEN)
            def legacy_match(ip):
                database = databases.get(ip.version)
                return database is not None and database.province(ip) in legacy

            match = legacy_match if databases else None
            ports = watch(rules, output, previous, now, excluded, match, {port for _, port in current or ()})
            drop = {(ip, port) for ip, port in current or ()
                    if port not in blocking or whitelisted(ip, blocking[port], match)}
            # Only enrich the display sample, never the counting or block decisions.
            if not legacy and any(entry['ips'] for entry in ports.values()):
                databases = stack.enter_context(pm_geo.load(self.root))
            for entry in ports.values():
                info = {}
                for ip in entry['ips']:
                    address = client_address(ip)
                    database = databases.get(address.version)
                    if database and (location := database.location(address)):
                        info[ip] = location
                if info:
                    entry['ip_info'] = info
        changes = {port: entry.pop('block', []) for port, entry in ports.items()}
        write(self.ip_watch, {'sampled_at': now, 'ports': ports})
        if current is False:
            return
        # A changed limit is judged again from scratch: raising it frees the port at once.
        changed = {port for port, entry in ports.items()
                   if entry.get('max_ips') != previous.get(port, {}).get('max_ips')
                   or entry.get('block_at') != previous.get(port, {}).get('block_at', entry.get('block_at'))}
        drop.update((ip, port) for ip, port in current or () if port in changed)
        add = {(ip, port) for port, ips in changes.items() if port in blocking for ip in ips}
        self.update_blocks(current is not None, add, drop, bool(blocking), not guarded)


class PMController(Controller):
    def _commit(self, journal, receipt, message):
        after = journal['after']
        backup = journal.get('backup', {})
        remaining = {rule['port'] for rule in after['resources']}
        deleted = {rule['port'] for rule in journal.get('before', {}).get('resources', [])} - remaining
        if deleted:
            # Keep the old IP state through rollback. Finish cleanup under the
            # writer lock before acknowledging deletion or allowing port reuse.
            try:
                for port in deleted:
                    self.driver.clear_port_ips(port)
            except (OSError, ValueError, subprocess.TimeoutExpired) as error:
                write(self.root / 'last-error.json', {'id': journal['id'], 'stage': 'commit', 'reason': str(error)})
                return {'id': journal['id'], 'status': 'recovery_failed',
                        'message': 'PM 端口 IP 状态待清理，请在 VPS 运行 nodehelm'}
        if after['installed'] and not after.get('access_provinces') and 'access_before' in backup:
            # Keep the boot dependencies until a disable is durable. A reboot
            # during a prepared operation can still restore the previous ACL.
            try:
                # A previous reload may have failed after all files were removed.
                self.driver.access_dropins(False, reload=backup['access_before'] is not None)
            except (OSError, ValueError, subprocess.TimeoutExpired) as error:
                write(self.root / 'last-error.json', {'id': journal['id'], 'stage': 'commit', 'reason': str(error)})
                return {'id': journal['id'], 'status': 'recovery_failed',
                        'message': '访问限制已关闭，启动依赖清理待恢复，请在 VPS 运行 nodehelm'}
        return super()._commit(journal, receipt, message)

    def snapshot(self):
        with (self.root / 'write.lock').open('a') as lock:
            fcntl.flock(lock, fcntl.LOCK_SH)
            state = read(self.state, {'installed': False, 'resources': []})
            drift, usage = self.driver.status(state)
            provinces = state.get('access_provinces', [])
            access_status = {}
            if (drift and state['installed'] and not self.journal.exists()
                    and not self.driver.transition.exists() and self.driver.owner):
                access_status['access_only'] = True
            if provinces:
                try:
                    healthy = self.driver.access_ready(state)
                except (OSError, ValueError, KeyError, subprocess.TimeoutExpired):
                    healthy = False
                access_status['access_ready'] = healthy
            return {**state, 'revision': revision(state), 'blocked': self.journal.exists() or drift,
                    'usage': usage, 'access_provinces': provinces, **access_status,
                    'core': {'version': None, 'sha256': None, 'previous_version': None, 'candidates': []}}


def controller(root):
    directory = root / SPEC.name
    return PMController(directory, Driver(directory), SPEC)


if __name__ == '__main__':
    try:
        if os.geteuid() != 0:
            raise Rejected('PM 操作需要 root 权限')
        # As under the PM unit: state written from a shell must stay private.
        os.umask(0o077)
        if sys.argv[1:] == ['disable-empty']:
            Driver().disable_empty()
            print('PM 独立定时单元和空规则表已移除。')
        elif sys.argv[1:] == ['repair', '--confirm-checkpoint-loss']:
            Driver().repair_missing()
            print('PM 表已从最近一次持久检查点恢复；检查点之后的用量可能丢失。')
        elif sys.argv[1:] == ['access-boot']:
            Driver().access_boot()
        elif len(sys.argv) == 1:
            Driver().maintain()
        else:
            raise Rejected('未知 PM 操作')
    except (Rejected, OSError, ValueError, subprocess.TimeoutExpired) as error:
        print(f'PM 维护失败：{error}', file=sys.stderr)
        sys.exit(1)

