"""Apply the PM province allowlist at the managed business listeners."""
import ipaddress
import re

from protocol import Rejected, revision


TABLE_NAME = 'node_manager_pm_access'
TABLE = f'inet {TABLE_NAME}'
PORT_GROUPS = ('tcp4', 'udp4', 'tcp6', 'udp6')
PRIORITY = -5


class InvalidRanges(Rejected):
    def __init__(self):
        super().__init__('省级访问规则的地址范围无效', 'pm_access')


def owner_prefix(owner):
    if not isinstance(owner, str) or not re.fullmatch(r'node-manager/pm/[0-9a-f]{32}', owner):
        raise Rejected('无法确认 PM 访问规则的归属', 'pm_access')
    return owner + '/access/'


def port_groups(ports):
    if not isinstance(ports, dict) or set(ports) != set(PORT_GROUPS):
        raise Rejected('受管业务端口配置无效', 'pm_access')
    groups = {}
    for key in PORT_GROUPS:
        values = tuple(ports[key])
        if any(type(port) is not int or not 1 <= port <= 65535 for port in values):
            raise Rejected('受管业务端口配置无效', 'pm_access')
        groups[key] = sorted(set(values))
    return groups


def address_sets(plan):
    ranges = plan.get('ranges') if isinstance(plan, dict) else None
    if (not isinstance(ranges, dict) or set(ranges) != {'v4', 'v6'}
            or any(not isinstance(items, list) or any(not isinstance(item, str) for item in items)
                   for items in ranges.values())):
        raise InvalidRanges()
    return ranges


def range_commands(ranges):
    for version in (4, 6):
        name = f'v{version}'
        yield f'add set {TABLE} allowed_{name} {{ type ipv{version}_addr; flags constant, interval; }}'
        values = []
        for item in ranges[name]:
            first, sep, last = item.partition('-')
            try:
                lower = ipaddress.ip_address(first)
                upper = ipaddress.ip_address(last) if sep else lower
                if (lower.version != version or upper.version != version or lower > upper
                        or '%' in item):
                    raise ValueError(item)
            except ValueError:
                raise InvalidRanges() from None
            values.append(str(lower) if lower == upper else f'{lower}-{upper}')
            if len(values) == 256:
                yield f'add element {TABLE} allowed_{name} {{ {", ".join(values)} }}'
                values = []
        if values:
            yield f'add element {TABLE} allowed_{name} {{ {", ".join(values)} }}'


def _match(left, right, op='=='):
    return {'match': {'op': op, 'left': left, 'right': right}}


def input_rules(groups):
    # Generate the text and the selectors used for readback together. Under
    # nft's numeric JSON output the reply direction is 1.
    yield 'pm-access-loopback', 'iifname "lo" return', [
        _match({'meta': {'key': 'iifname'}}, 'lo'), {'return': None}]
    yield 'pm-access-reply', 'ct direction reply return', [
        _match({'ct': {'key': 'direction'}}, 1), {'return': None}]
    for group, ports in groups.items():
        if not ports:
            continue
        protocol, family = group[:3], group[3]
        ip = 'ip' if family == '4' else 'ip6'
        destination = str(ports[0]) if len(ports) == 1 else '{ ' + ', '.join(map(str, ports)) + ' }'
        selector = ports[0] if len(ports) == 1 else {'set': ports}
        allowed = f'@allowed_v{family}'
        tag = f'pm-access-{group}-{revision(ports)}'
        # Typed payload matches supply nft's implicit L4 and IP family guards.
        yield tag, f'{protocol} dport {destination} {ip} saddr != {allowed} drop', [
            _match({'payload': {'protocol': protocol, 'field': 'dport'}}, selector),
            _match({'payload': {'protocol': ip, 'field': 'saddr'}}, allowed, '!='),
            {'drop': None}]


class Access:
    def __init__(self, nft, entries, table_comment):
        self.nft = nft
        self.entries = entries
        self.table_comment = table_comment

    def inspect(self, owner):
        for row in self.entries('list', 'tables'):
            table = row.get('table', {})
            if (table.get('family'), table.get('name')) == ('inet', TABLE_NAME):
                prefix = owner_prefix(owner)
                comment = self.table_comment(table)
                if (not isinstance(comment, str) or not comment.startswith(prefix)
                        or not re.fullmatch(r'[0-9a-f]{64}', comment[len(prefix):])):
                    raise Rejected('检测到不属于本组件的省级访问规则，拒绝修改', 'pm_access')
                return comment
        return None

    def _ruleset(self):
        """Inspect the chain and sets without reading every geographic range."""
        sets, chains, rules = [], [], []
        for row in self.entries('-t', 'list', 'table', 'inet', TABLE_NAME):
            if 'set' in row:
                item = row['set']
                sets.append((item.get('name'), item.get('type'), item.get('flags')))
            elif 'chain' in row:
                item = row['chain']
                chains.append(tuple(item.get(key) for key in ('name', 'type', 'hook', 'prio', 'policy')))
            elif 'rule' in row:
                item = row['rule']
                rules.append((item.get('chain'), item.get('comment'), item.get('expr')))
            elif 'table' not in row and 'metainfo' not in row:
                return None
        expected_sets = {'allowed_v4': 'ipv4_addr', 'allowed_v6': 'ipv6_addr'}
        if (len(sets) != 2 or {name: kind for name, kind, _ in sets} != expected_sets
                or any(not isinstance(flags, list) or set(flags) != {'constant', 'interval'} for _, _, flags in sets)
                or chains != [('input', 'filter', 'input', PRIORITY, 'accept')]):
            return None
        return rules

    def ready(self, owner, plan, ports):
        try:
            live = self.inspect(owner)
            if plan is None:
                return live is None
            groups = port_groups(ports)
            expected = owner_prefix(owner) + revision({'layout': 1, 'sets': address_sets(plan)})
            rules = [('input', name, expr) for name, _, expr in input_rules(groups)]
            return live == expected and self._ruleset() == rules
        except Rejected:
            return False

    def sync(self, owner, plan, ports):
        live = self.inspect(owner)
        if plan is None:
            if live is not None:
                self.nft('-f', '-', script=f'delete table {TABLE}\n')
            return

        groups = port_groups(ports)
        ranges = address_sets(plan)
        comment = owner_prefix(owner) + revision({'layout': 1, 'sets': ranges})
        rules = list(input_rules(groups))
        shape = self._ruleset() if live == comment else None
        if shape == [('input', name, expr) for name, _, expr in rules]:
            return
        if shape is not None:
            # A different listener set only changes the small dispatch chain.
            commands = [f'flush chain {TABLE} input']
        else:
            commands = [f'delete table {TABLE}'] if live else []
            commands.append(f'add table {TABLE} {{ comment "{comment}"; }}')
            commands.extend(range_commands(ranges))
            commands.append(f'add chain {TABLE} input {{ type filter hook input priority {PRIORITY}; policy accept; }}')
        commands.extend(f'add rule {TABLE} input {rule} comment "{name}"' for name, rule, _ in rules)
        self.nft('-f', '-', script='\n'.join(commands) + '\n')
