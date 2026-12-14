import pathlib
import sys
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from pm_access import Access, PORT_GROUPS, PRIORITY, TABLE, TABLE_NAME
from protocol import Rejected, revision


OWNER = 'node-manager/pm/' + 'a' * 32
PLAN = {'provinces': ['北京市'], 'ranges': {'v4': ['192.0.2.1-192.0.2.10'], 'v6': ['2001:db8::1']}}
PORTS = {key: [] for key in PORT_GROUPS} | {'tcp4': [443, 10086], 'tcp6': [443], 'udp4': [10086]}


def table_rows(ports=PORTS):
    rules = [
        ('pm-access-loopback', [{'match': {'op': '==', 'left': {'meta': {'key': 'iifname'}}, 'right': 'lo'}},
                                {'return': None}]),
        ('pm-access-reply', [{'match': {'op': '==', 'left': {'ct': {'key': 'direction'}}, 'right': 1}},
                             {'return': None}]),
    ]
    for group, numbers in ports.items():
        if not numbers:
            continue
        family = 'ip' if group[-1] == '4' else 'ip6'
        expression = [
            {'match': {'op': '==', 'left': {'payload': {'protocol': group[:3], 'field': 'dport'}},
                       'right': numbers[0] if len(numbers) == 1 else {'set': numbers}}},
            {'match': {'op': '!=', 'left': {'payload': {'protocol': family, 'field': 'saddr'}},
                       'right': f'@allowed_v{group[-1]}'}},
            {'drop': None},
        ]
        rules.append((f'pm-access-{group}-{revision(numbers)}', expression))
    return [
        {'table': {'family': 'inet', 'name': TABLE_NAME}},
        {'set': {'name': 'allowed_v4', 'type': 'ipv4_addr', 'flags': ['constant', 'interval']}},
        {'set': {'name': 'allowed_v6', 'type': 'ipv6_addr', 'flags': ['interval', 'constant']}},
        {'chain': {'name': 'input', 'type': 'filter', 'hook': 'input', 'prio': PRIORITY, 'policy': 'accept'}},
        *({'rule': {'chain': 'input', 'comment': name, 'expr': expression}} for name, expression in rules),
    ]


class AccessTests(unittest.TestCase):
    def setUp(self):
        self.nft = Mock()
        self.entries = Mock(return_value=[])
        self.table_comment = Mock(return_value=OWNER + '/access/' + revision({'layout': 1, 'sets': PLAN['ranges']}))
        self.access = Access(self.nft, self.entries, self.table_comment)

    def live_table(self, rows=None):
        current = table_rows() if rows is None else rows
        self.entries.side_effect = lambda *args: current[:1] if args == ('list', 'tables') else current

    def test_positive_family_protocol_scope_before_dropping_nonmembers(self):
        self.access.sync(OWNER, PLAN, PORTS)
        self.nft.assert_called_once()
        script = self.nft.call_args.kwargs['script']
        self.assertIn(f'add element {TABLE} allowed_v4 {{ 192.0.2.1-192.0.2.10 }}', script)
        self.assertIn(f'add element {TABLE} allowed_v6 {{ 2001:db8::1 }}', script)
        self.assertIn('iifname "lo" return', script)
        self.assertIn('ct direction reply return', script)
        self.assertIn('tcp dport { 443, 10086 } ip saddr != @allowed_v4 drop', script)
        self.assertIn('tcp dport 443 ip6 saddr != @allowed_v6 drop', script)
        self.assertIn('udp dport 10086 ip saddr != @allowed_v4 drop', script)
        self.assertNotIn('udp dport 10086 ip6 saddr', script)
        self.assertNotIn('flush ruleset', script)

    def test_unchanged_policy_skips_write_and_port_change_updates_only_chain(self):
        self.live_table()
        self.assertTrue(self.access.ready(OWNER, PLAN, PORTS))
        self.access.sync(OWNER, PLAN, PORTS)
        self.nft.assert_not_called()
        changed = PORTS | {'udp6': [12443]}
        self.assertFalse(self.access.ready(OWNER, PLAN, changed))
        self.access.sync(OWNER, PLAN, changed)
        self.nft.assert_called_once()
        script = self.nft.call_args.kwargs['script']
        self.assertTrue(script.startswith(f'flush chain {TABLE} input\n'))
        self.assertIn('udp dport 12443 ip6 saddr != @allowed_v6 drop', script)
        self.assertNotIn('add set', script)

    def test_missing_rule_is_neither_ready_nor_unchanged(self):
        self.live_table(table_rows()[:-1])
        self.assertFalse(self.access.ready(OWNER, PLAN, PORTS))
        self.access.sync(OWNER, PLAN, PORTS)
        self.nft.assert_called_once()
        self.assertIn('pm-access-udp4-', self.nft.call_args.kwargs['script'])

    def test_drifted_selector_is_repaired_even_with_same_comment_and_verdict(self):
        changed_selectors = (
            ('pm-access-loopback', 0, 'right', 'eth0'),
            ('pm-access-reply', 0, 'right', 0),
            ('pm-access-tcp4-', 0, 'right', {'set': [443, 10443]}),
            ('pm-access-udp4-', 1, 'op', '=='),
            ('pm-access-tcp6-', 1, 'right', '@allowed_v4'),
        )
        for tag, position, field, value in changed_selectors:
            with self.subTest(tag=tag):
                rows = table_rows()
                rule = next(row['rule'] for row in rows if row.get('rule', {}).get('comment', '').startswith(tag))
                rule['expr'][position]['match'][field] = value
                self.live_table(rows)
                self.nft.reset_mock()
                self.assertFalse(self.access.ready(OWNER, PLAN, PORTS))
                self.access.sync(OWNER, PLAN, PORTS)
                self.nft.assert_called_once()
                self.assertTrue(self.nft.call_args.kwargs['script'].startswith(f'flush chain {TABLE} input\n'))

    def test_address_change_replaces_owned_table_in_one_transaction(self):
        self.live_table()
        changed = PLAN | {'ranges': {'v4': [], 'v6': ['2001:db8::2']}}
        self.access.sync(OWNER, changed, PORTS)
        self.nft.assert_called_once()
        script = self.nft.call_args.kwargs['script']
        self.assertTrue(script.startswith(f'delete table {TABLE}\nadd table {TABLE} '))
        self.assertIn(f'add set {TABLE} allowed_v4', script)
        self.assertIn('ip saddr != @allowed_v4 drop', script)
        self.assertNotIn('add element ' + TABLE + ' allowed_v4', script)

    def test_foreign_table_never_modified_even_when_disabling(self):
        self.live_table()
        self.table_comment.return_value = OWNER + 'other'
        for plan in (PLAN, None):
            with self.subTest(plan=plan), self.assertRaises(Rejected):
                self.access.sync(OWNER, plan, PORTS)
            self.assertFalse(self.access.ready(OWNER, plan, PORTS))
        self.nft.assert_not_called()

    def test_disable_removes_owned_table_only(self):
        self.live_table()
        self.access.sync(OWNER, None, PORTS)
        self.nft.assert_called_once_with('-f', '-', script=f'delete table {TABLE}\n')

    def test_malformed_ranges_are_rejected_before_any_nft_mutation(self):
        for value in ('2001:db8::1', '192.0.2.2-192.0.2.1', '192.0.2.1; flush ruleset'):
            with self.subTest(value=value), self.assertRaises(Rejected):
                self.access.sync(OWNER, PLAN | {'ranges': {'v4': [value], 'v6': []}}, PORTS)
        self.nft.assert_not_called()


if __name__ == '__main__':
    unittest.main()
