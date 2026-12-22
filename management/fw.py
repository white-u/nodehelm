"""FW (Realm): TCP/UDP forwarding fields, instance config and service template."""
import ipaddress
import re
import socket
import time
from controller import Controller
from core_driver import CoreDriver, command
from protocol import Rejected, Spec, address, fields, name, port, relocation
from storage import private_directory


def resource(value):
    fields(value, {'port', 'name', 'target_host', 'target_port', 'new_port'})
    listen = port(value.get('port'))
    label = name(value.get('name', ''))
    try:
        target = address(value.get('target_host', ''))
    except Rejected:
        raise Rejected('目标必须为有效的域名或 IPv4 地址') from None
    if ':' in target:
        raise Rejected('目标必须为有效的域名或 IPv4 地址')
    try:
        ip = ipaddress.IPv4Address(target)
    except ValueError:
        # Keep alternate IPv4 notations out of the domain name path.
        if re.fullmatch(r'(?:[0-9]+|0x[0-9a-f]+)(?:\.(?:[0-9]+|0x[0-9a-f]+))*', target):
            raise Rejected('目标必须为有效的域名或 IPv4 地址') from None
    else:
        check_address(ip)
    target_port = port(value.get('target_port', listen), '目标端口须为 1–65535')
    return dict(port=listen, name=label, target_host=target, target_port=target_port, **relocation(value))


def check_address(ip):
    if ip.is_unspecified or ip.is_multicast or ip.is_link_local:
        raise Rejected('目标不能为未指定、组播或链路本地地址', 'target_address')


def checked_targets(item):
    host, target_port = item['target_host'], item['target_port']
    try:
        targets = [ipaddress.IPv4Address(host)]
    except ValueError:
        try:
            answers = socket.getaddrinfo(host, target_port, type=socket.SOCK_STREAM)
        except socket.gaierror:
            raise Rejected('转发目标域名无法解析，请检查域名与 VPS DNS', 'target_dns') from None
        if not answers:
            raise Rejected('转发目标域名无法解析，请检查域名与 VPS DNS', 'target_dns')
        targets = []
        for answer in answers:
            ip = ipaddress.ip_address(answer[4][0])
            if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
                ip = ip.ipv4_mapped
            check_address(ip)
            targets.append(ip)

    if target_port == item['port']:
        # The listener binds IPv4 only. Check every IPv4 answer for a loop.
        ipv4 = [ip for ip in targets if isinstance(ip, ipaddress.IPv4Address)]
        local = any(ip.is_loopback for ip in ipv4)
        if not local and ipv4:
            interfaces = command('hostname', '-I').stdout.decode().split()
            local = any(str(ip) in interfaces for ip in ipv4)
        if local:
            raise Rejected('转发目标不能指向自身同一监听端口', 'target_loop')
    return targets


SPEC = Spec('fw', frozenset({'install', 'apply', 'delete', 'check', 'core_upgrade', 'core_rollback', 'core_uninstall'}),
            resource)


class Driver(CoreDriver):
    module = SPEC.name
    title = 'FW'
    binary_name = 'realm'
    subdirectory = SPEC.name
    base_version = '2.9.6'
    dual_stack = False

    def complete(self, item, existing):
        return item

    def config(self, item):
        return f'[network]\nuse_udp = true\n\n[[endpoints]]\nlisten = "0.0.0.0:{item["port"]}"\nremote = "{item["target_host"]}:{item["target_port"]}"\n'

    def service(self, item):
        port = item['port']
        cap = 'AmbientCapabilities=CAP_NET_BIND_SERVICE\nCapabilityBoundingSet=CAP_NET_BIND_SERVICE\n' if port < 1024 else 'CapabilityBoundingSet=\n'
        return f'''[Unit]
Description=Node Manager {self.module} {port}
After=network-online.target
Wants=network-online.target
[Service]
DynamicUser=yes
{cap}LoadCredential=config:{self.configs}/{port}.conf
ExecStart={self.binary} -c %d/config
Restart=on-failure
RestartSec=3
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
MemoryMax=256M
TasksMax=128
[Install]
WantedBy=multi-user.target
'''

    def prepare(self, action, before, after, payload):
        backup = super().prepare(action, before, after, payload)
        if action == 'apply':
            item = next(r for r in after['resources'] if r['port'] == payload.get('new_port', payload['port']))
            checked_targets(item)
        return backup

    def check_target(self, item):
        # Try IPv4 first so a stalled IPv6 answer cannot use the whole time budget.
        targets = sorted(dict.fromkeys(checked_targets(item)), key=lambda ip: ip.version)
        deadline = time.monotonic() + 5
        for ip in targets:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            try:
                with socket.create_connection((str(ip), item['target_port']), timeout=remaining):
                    return
            except OSError:
                continue
        raise Rejected('目标 TCP 连接失败，请检查目标服务或网络', 'target_unreachable')


def controller(root):
    directory = private_directory(root / SPEC.name)
    private_directory(directory / 'configs')
    return Controller(directory, Driver(root), SPEC)
