import ast
import base64
from contextlib import ExitStack
import errno
import hashlib
import json
import pathlib
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, Mock, patch
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from modules import request
from protocol import Rejected
from controller import Controller
from modules import SPECS
import fw
import sb
from core_driver import CoreDriver
from snell import Driver as SnellDriver
from core_driver import atomic, occupied, wait_listening
from test_controller import Driver as FakeDriver

class TemplateRefreshTests(unittest.TestCase):
    def driver(self, directory, rendered):
        driver = SnellDriver()
        driver.configs = directory / 'configs'
        driver.units = directory / 'units'
        driver.configs.mkdir();driver.units.mkdir()
        driver.config = lambda item: rendered[item['port']]
        driver.service = lambda port: f'unit {port}\n'
        for port in rendered:
            (driver.configs / f'{port}.conf').write_text(f'old {port}\n')
            (driver.units / driver.unit(port)).write_text(f'unit {port}\n')
        return driver

    def test_only_changed_instances_are_rewritten_and_only_running_ones_restart(self):
        with tempfile.TemporaryDirectory() as directory:
            driver = self.driver(pathlib.Path(directory), {1: 'new 1\n', 2: 'old 2\n', 3: 'new 3\n'})
            driver.running = lambda port: port == 1
            driver.verify = Mock()
            state = {'installed': True, 'resources': [{'port': 1}, {'port': 2}, {'port': 3}]}
            with patch('core_driver.command') as command:
                driver.refresh(state)
                self.assertEqual((driver.configs / '3.conf').read_text(), 'new 3\n')
                self.assertEqual([call.args for call in command.call_args_list],
                                 [('systemctl', 'daemon-reload'), ('systemctl', 'restart', driver.unit(1))])
                driver.verify.assert_called_once_with(state, {'port': 1})
                # Everything now matches, so an interrupted upgrade can safely repeat this.
                command.reset_mock();driver.verify.reset_mock()
                driver.refresh(state)
                command.assert_not_called()

    def test_saving_a_name_restarts_only_a_stopped_instance(self):
        with tempfile.TemporaryDirectory() as directory:
            driver = self.driver(pathlib.Path(directory), {1: 'old 1\n'})
            driver.service = lambda item: 'unit 1\n'
            driver.enabled = lambda port: True
            driver.unit_matches = lambda *args: True
            driver.unit_metadata = lambda ports: {1: {}}
            before, after = ({'resources': [{'port': 1, 'name': name}]} for name in ('old', 'new'))
            for running in (True, False):
                driver.running = lambda port: running
                with patch('core_driver.command') as command:
                    driver.apply('apply', before, after, {'port': 1})
                restart = ('systemctl', 'restart', driver.unit(1))
                self.assertEqual(restart in [call.args for call in command.call_args_list], not running)

    def test_a_new_port_that_fails_leaves_the_old_one_running(self):
        with tempfile.TemporaryDirectory() as directory:
            driver = self.driver(pathlib.Path(directory), {1: 'old 1\n', 2: 'old 2\n'})
            for path in driver.files(2): path.unlink()
            driver.service = lambda item: f"unit {item['port']}\n"
            driver.running = driver.enabled = lambda port: port == 1
            driver.unit_matches = lambda *args: True
            driver.unit_metadata = lambda ports: {port: {} for port in ports}
            driver.require_platform = Mock()
            driver.verify_listener = Mock(side_effect=Rejected('not listening'))
            before, after = ({'resources': [{'port': port}]} for port in (1, 2))
            payload = {'port': 1, 'new_port': 2}
            with patch('core_driver.command') as command, patch('core_driver.occupied', return_value=False):
                backup = driver.prepare('apply', before, after, payload)
                with self.assertRaises(Rejected): driver.apply('apply', before, after, payload)
                driver.restore(backup)
            self.assertFalse(any(driver.unit(1) in call.args for call in command.call_args_list))
            self.assertEqual([path.exists() for port in (1, 2) for path in driver.files(port)], [True, True, False, False])

    def test_a_config_the_core_refuses_changes_nothing(self):
        with tempfile.TemporaryDirectory() as directory:
            driver = self.driver(pathlib.Path(directory), {1: 'new 1\n'})
            driver.check_config = Mock(side_effect=Rejected('invalid'))
            with patch('core_driver.command') as command, self.assertRaises(Rejected):
                driver.refresh({'installed': True, 'resources': [{'port': 1}]})
            command.assert_not_called()
            self.assertEqual((driver.configs / '1.conf').read_text(), 'old 1\n')

    def test_refresh_rollback_restores_files_and_only_restarts_previous_live_units(self):
        with tempfile.TemporaryDirectory() as directory:
            driver = self.driver(pathlib.Path(directory), {1: 'new 1\n', 2: 'new 2\n'})
            driver.running = lambda port: port == 1
            driver.verify = Mock()
            driver.verify_listener = Mock()
            driver.unit_metadata = lambda ports: {
                port: {'LoadState': 'loaded', 'FragmentPath': str(driver.files(port)[1]), 'DropInPaths': ''}
                for port in ports
            }
            state = {'resources': [{'port': 1}, {'port': 2}]}
            with patch('core_driver.command') as command, self.assertRaisesRegex(Rejected, 'later module'):
                with ExitStack() as rollback:
                    driver.refresh(state, rollback=rollback)
                    self.assertEqual((driver.configs / '1.conf').read_text(), 'new 1\n')
                    raise Rejected('later module failed')
            self.assertEqual((driver.configs / '1.conf').read_text(), 'old 1\n')
            self.assertEqual((driver.configs / '2.conf').read_text(), 'old 2\n')
            self.assertEqual([call.args for call in command.call_args_list], [
                ('systemctl', 'daemon-reload'), ('systemctl', 'restart', driver.unit(1)),
                ('systemctl', 'daemon-reload'), ('systemctl', 'stop', driver.unit(1)),
                ('systemctl', 'reset-failed', driver.unit(1)), ('systemctl', 'start', driver.unit(1)),
            ])
            driver.verify_listener.assert_called_once_with(1)

    def test_state_missing_a_field_the_template_needs_reads_as_drift(self):
        with tempfile.TemporaryDirectory() as directory:
            driver = self.driver(pathlib.Path(directory), {1: 'old 1\n'})
            driver.config = lambda item: item['added_later']
            self.assertFalse(driver.consistent({'installed': True, 'resources': [{'port': 1}]}, core_valid=True))


class ModuleTests(unittest.TestCase):
    def test_check_is_read_only_and_deduplicated(self):
        from storage import write
        class Probe(FakeDriver):
            def check_target(self,item): self.calls += 1
        with tempfile.TemporaryDirectory() as root:
            d=Probe();c=Controller(root,d,SPECS['fw'])
            write(c.state,{'installed':True,'resources':[{'name':'test','port':12345,'target_host':'127.0.0.1','target_port':12346}]})
            before=c.state.read_bytes();req={'module':'fw','id':'c'*32,'action':'check','revision':c.snapshot()['revision'],'payload':{'port':12345}}
            self.assertEqual(c.execute(req)['status'],'checked');self.assertEqual(c.execute(req)['status'],'checked')
            self.assertEqual(d.calls,1);self.assertEqual(c.state.read_bytes(),before)
    def test_other_modules_reserved_ports_cannot_be_reused(self):
        from agent import execute_module_task
        from storage import write
        import time
        with tempfile.TemporaryDirectory() as root:
            a=Controller(pathlib.Path(root)/'snell',FakeDriver(),SPECS['snell']);b=Controller(pathlib.Path(root)/'fw',FakeDriver(),SPECS['fw'])
            write(a.state,{'installed':True,'resources':[{'name':'Snell','port':12345,'host':'example.com','public_port':12345,'psk':'x'*32,'mode':'default'}]})
            task={'expires':time.time()+60,'request':{'id':'d'*32,'module':'fw','action':'apply','revision':b.snapshot()['revision'],'payload':{'name':'FW','port':12345,'target_host':'192.0.2.1','target_port':23456}}}
            self.assertEqual(execute_module_task({'snell':a,'fw':b},task)['status'],'rejected')
            self.assertEqual(b.driver.calls,0)
    def test_port_change_respects_other_modules_and_traffic_rules(self):
        from agent import execute_module_task
        from storage import write
        import time
        with tempfile.TemporaryDirectory() as root:
            c={name:Controller(pathlib.Path(root)/name,FakeDriver(),SPECS[name]) for name in ('snell','fw','pm')}
            item={'name':'FW','port':12345,'target_host':'192.0.2.1','target_port':23456}
            write(c['fw'].state,{'installed':True,'resources':[item]})
            write(c['snell'].state,{'installed':True,'resources':[{'name':'Snell','port':12346,'host':'example.com','public_port':12346,'psk':'x'*32,'mode':'default'}]})
            def move(ident,port): return execute_module_task(c,{'expires':time.time()+60,'request':{'id':ident*32,'module':'fw','action':'apply','intent':'update','revision':c['fw'].snapshot()['revision'],'payload':{**item,'new_port':port}}})
            self.assertEqual(move('a',12346)['code'],'port_in_use')
            write(c['pm'].state,{'installed':True,'resources':[{'port':12345}]})
            self.assertEqual(move('b',12347)['code'],'pm_dependency')
            self.assertEqual(c['fw'].driver.calls,0)
    def test_fixed_inputs_and_defaults(self):
        base={'id':'a'*32,'revision':'b'*64,'action':'apply','module':'fw','payload':{'name':'转发','port':12345,'target_host':'192.0.2.1'}}
        self.assertEqual(request(base)['payload']['target_port'],12345)
        for change in ({'target_host':'x;id'},{'target_host':'169.254.169.254'},{'target_port':0},{'command':'id'}):
            with self.assertRaises(Rejected):request({**base,'payload':{**base['payload'],**change}})
        with self.assertRaises(Rejected):request({**base,'module':'pm'})
    def test_ss2022_generates_and_preserves_keys(self):
        d=sb.Driver(); item={'protocol':'ss2022','psk':'','port':12345}
        first=d.complete(dict(item),None)
        self.assertEqual(len(base64.b64decode(first['psk'])),16)
        self.assertEqual(d.complete(dict(item),first)['psk'],first['psk'])
        rotated=d.complete({**item,'rotate':True},first)
        self.assertNotEqual(rotated['psk'],first['psk']);self.assertNotIn('rotate',rotated)
        tls={'protocol':'tls','psk':'','port':12346};old=d.complete(dict(tls),None)
        self.assertEqual(d.complete(dict(tls),old)['uuid'],old['uuid'])
        self.assertNotEqual(d.complete({**tls,'rotate':True},old)['uuid'],old['uuid'])
        reality={'protocol':'reality','uuid':'11111111-1111-4111-8111-111111111111','private_key':'k','public_key':'p','short_id':'1234abcd'}
        rotated=d.complete({'protocol':'reality','psk':'','port':12347,'rotate':True},reality)
        self.assertNotEqual(rotated['uuid'],reality['uuid'])
        self.assertEqual([rotated[k] for k in ('private_key','public_key','short_id')],['k','p','1234abcd'],'the Reality key pair stays')
        with self.assertRaises(Rejected):d.complete({'protocol':'reality'},first)

    def test_sb_uses_dual_stack_listen_address_for_both_protocols(self):
        driver = sb.Driver()
        resources = (
            {'protocol': 'reality', 'port': 12345, 'uuid': '11111111-1111-4111-8111-111111111111',
             'sni': 'example.com', 'private_key': 'key', 'short_id': '12345678'},
            {'protocol': 'ss2022', 'port': 12346, 'psk': base64.b64encode(b'a' * 16).decode()},
        )
        for item in resources:
            with self.subTest(protocol=item['protocol']):
                inbound, = json.loads(driver.config(item))['inbounds']
                self.assertEqual((inbound['listen'], inbound['listen_port']), ('::', item['port']))

    def test_configs_do_not_enable_remote_management_or_change_system_routing(self):
        d=sb.Driver()
        text=d.config({'protocol':'ss2022','port':12345,'psk':base64.b64encode(b'a'*16).decode()})
        cfg=json.loads(text)
        self.assertEqual(cfg['inbounds'][0]['listen_port'],12345)
        self.assertEqual(cfg['route']['rules'],[{'ip_is_private':True,'action':'reject'}])
        self.assertNotIn('experimental',cfg)
        fw_config=fw.Driver().config({'port':12345,'target_host':'192.0.2.1','target_port':23456})
        self.assertIn('use_udp = true',fw_config)
        self.assertIn('remote = "192.0.2.1:23456"',fw_config)
    def test_module_identity_cannot_reuse_another_controllers_journal(self):
        with tempfile.TemporaryDirectory() as root:
            c=Controller(root,FakeDriver(),SPECS['fw'])
            req={'id':'a'*32,'action':'install','revision':c.snapshot()['revision'],'payload':{}}
            with self.assertRaises(Rejected):c.execute(req)
            self.assertEqual(c.execute({**req,'module':'fw'})['status'],'succeeded')
    def test_fw_rejects_all_same_port_loopback_targets(self):
        d = fw.Driver()
        item = {'port': 12345, 'target_port': 12345, 'target_host': '127.0.0.2'}
        before, after = {'resources': []}, {'resources': [item]}
        with patch.object(CoreDriver, 'prepare', return_value={}), patch('fw.command') as command:
            with self.assertRaises(Rejected) as failure:
                d.prepare('apply', before, after, item)
            self.assertEqual(failure.exception.code, 'target_loop')
            item['target_port'] = 12346
            self.assertEqual(d.prepare('apply', before, after, item), {})
            command.assert_not_called()

    def test_fw_applies_domain_lookup_checks_and_keeps_the_hostname(self):
        driver = fw.Driver()
        item = fw.resource({'name': 'FW', 'port': 12345, 'target_port': 12345, 'target_host': 'Relay.Example.com'})
        before, after = {'resources': []}, {'resources': [item]}
        with patch.object(CoreDriver, 'prepare', return_value={}), patch('fw.command') as command, \
                patch('fw.socket.getaddrinfo') as resolve:
            command.return_value.stdout = b'192.0.2.2'
            resolve.return_value = [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('192.0.2.1', 12345))]
            self.assertEqual(driver.prepare('apply', before, after, item), {})
            resolve.assert_called_once_with('relay.example.com', 12345, type=socket.SOCK_STREAM)
            self.assertIn('remote = "relay.example.com:12345"', driver.config(item))
            for answer, code in [('192.0.2.2', 'target_loop'), ('169.254.169.254', 'target_address')]:
                with self.subTest(answer=answer):
                    # A later valid-looking answer can still be unsafe even if the first is usable.
                    resolve.return_value = [resolve.return_value[0], (socket.AF_INET, socket.SOCK_STREAM, 6, '', (answer, 12345))]
                    with self.assertRaises(Rejected) as failure:
                        driver.prepare('apply', before, after, item)
                    self.assertEqual(failure.exception.code, code)
            resolve.side_effect = socket.gaierror(socket.EAI_NONAME, 'lookup failed')
            with self.assertRaises(Rejected) as failure:
                driver.prepare('apply', before, after, item)
            self.assertEqual(failure.exception.code, 'target_dns')

    def test_fw_tcp_check_uses_the_current_domain_address(self):
        driver = fw.Driver()
        item = {'port': 12345, 'target_port': 12346, 'target_host': 'relay.example.com'}
        with patch('fw.socket.getaddrinfo', side_effect=[
            [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('192.0.2.1', 12346))],
            [(socket.AF_INET6, socket.SOCK_STREAM, 6, '', ('2001:db8::2', 12346, 0, 0))],
        ]), patch('fw.socket.create_connection') as connect:
            driver.check_target(item)
            driver.check_target(item)
        self.assertEqual([call.args[0] for call in connect.call_args_list], [('192.0.2.1', 12346), ('2001:db8::2', 12346)])
        with patch('fw.socket.getaddrinfo', return_value=[
            (socket.AF_INET6, socket.SOCK_STREAM, 6, '', ('2001:db8::2', 12346, 0, 0)),
            (socket.AF_INET, socket.SOCK_STREAM, 6, '', ('192.0.2.1', 12346)),
        ]), patch('fw.socket.create_connection', side_effect=[OSError, MagicMock()]) as connect:
            driver.check_target(item)
        self.assertEqual([call.args[0] for call in connect.call_args_list], [('192.0.2.1', 12346), ('2001:db8::2', 12346)])

    def test_tls_keeps_uuid_and_hands_certificates_to_the_sandbox(self):
        d=sb.Driver(); item={'protocol':'tls','port':443,'sni':'node.example.com','psk':''}
        first=d.complete(dict(item),None)
        self.assertEqual(d.complete(dict(item),first)['uuid'],first['uuid'])
        inbound,=json.loads(d.config(first))['inbounds']
        self.assertEqual(inbound['users'],[{'uuid':first['uuid'],'flow':'xtls-rprx-vision'}])
        self.assertEqual(inbound['tls']['server_name'],'node.example.com')
        self.assertEqual(inbound['tls']['certificate_path'],'/run/credentials/node-manager-sb-443.service/cert')
        self.assertNotIn('reality',inbound['tls'])
        unit=d.service(first)
        self.assertIn('LoadCredential=cert:/home/ssl/fullchain.pem\n',unit)
        self.assertIn('LoadCredential=key:/home/ssl/privkey.pem\n',unit)
        self.assertIn('ProtectHome=yes',unit)
        self.assertNotIn('LoadCredential=cert',d.service({'protocol':'ss2022','port':443}))
        for sni in ('', '203.0.113.5', 'localhost', '../etc', 'a/b.example.com'):
            with self.assertRaises(Rejected):sb.resource({**item,'name':'TLS','host':'203.0.113.5','sni':sni})
        self.assertEqual(sb.resource({**item,'name':'TLS','host':'203.0.113.5','sni':'Node.Example.com'})['sni'],'node.example.com')

    @unittest.skipUnless(shutil.which('openssl'), 'openssl creates the test certificates')
    def test_certificate_problems_have_their_own_codes(self):
        def issue(directory, names):
            directory.mkdir(parents=True, exist_ok=True)
            subprocess.run(['openssl','req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes',
                            '-keyout',str(directory/'privkey.pem'),'-out',str(directory/'fullchain.pem'),'-days','30',
                            '-subj','/CN='+names[0],'-addext','subjectAltName='+','.join('DNS:'+n for n in names)],
                           check=True,capture_output=True)
        with tempfile.TemporaryDirectory() as root, patch.object(sb,'CERTIFICATES',pathlib.Path(root)):
            root=pathlib.Path(root)
            def code(domain):
                try: sb.Driver.check_certificate(domain)
                except Rejected as error: return error.code
            self.assertEqual(code('a.example.com'),'cert_missing')
            issue(root,['a.example.com'])
            self.assertIsNone(code('a.example.com'))
            self.assertEqual(code('b.example.com'),'cert_domain')
            with patch('sb.time.time',return_value=4102444800):
                self.assertEqual(code('a.example.com'),'cert_expired')
            issue(root,['*.example.com'])
            self.assertIsNone(code('c.example.com'))
            self.assertEqual(code('x.c.example.com'),'cert_domain','a wildcard covers one label')
            (root/'fullchain.pem').write_text('junk')
            self.assertEqual(code('a.example.com'),'cert_invalid')

    def test_tls_restarts_only_on_a_valid_changed_certificate(self):
        with tempfile.TemporaryDirectory() as root:
            root=pathlib.Path(root)
            source=root/'ssl'; loaded=root/'run'/'node-manager-sb-443.service'
            source.mkdir(parents=True); loaded.mkdir(parents=True)
            for name,copy in (('fullchain.pem','cert'),('privkey.pem','key')):
                (source/name).write_text(name); (loaded/copy).write_text(name)
            d=sb.Driver(); d.running=Mock(return_value=True); d.consistent=Mock(return_value=True)
            d.check_certificate=Mock(); d.check_config=Mock()
            state={'resources':[{'protocol':'tls','port':443,'sni':'node.example.com'},
                                {'protocol':'ss2022','port':444}]}
            with patch.object(sb,'CERTIFICATES',root/'ssl'), patch.object(sb,'CREDENTIALS',root/'run'), \
                    patch('sb.command') as command, patch('sys.stderr'):
                d.upkeep(state)
                command.assert_not_called()
                (source/'fullchain.pem').write_text('renewed')
                d.check_config.side_effect=Rejected('bad pair','cert_invalid')
                d.upkeep(state); d.upkeep(state)
                command.assert_not_called()
                self.assertEqual(d.check_config.call_count,1,'a refused renewal is checked once')
                (source/'privkey.pem').write_text('renewed')
                d.check_config.side_effect=None
                d.upkeep(state)
                command.assert_called_once_with('systemctl','restart','node-manager-sb-443.service')
                d.consistent.return_value=False; (source/'privkey.pem').write_text('again')
                d.upkeep(state); command.assert_called_once()
                d.consistent.reset_mock(); d.running.return_value=False
                d.upkeep(state); d.consistent.assert_not_called()

    def test_reality_dns_failure_is_actionable(self):
        import socket
        with patch('sb.socket.getaddrinfo', side_effect=socket.gaierror('sensitive text')):
            with self.assertRaises(Rejected) as failure:
                sb.Driver.check_reality('bad.example')
            self.assertEqual(failure.exception.code, 'target_dns')
            self.assertNotIn('sensitive text', str(failure.exception))

    def test_listener_check_waits_for_a_launcher_still_starting_the_core(self):
        with patch('core_driver.socket.create_connection',
                   side_effect=[ConnectionRefusedError, ConnectionRefusedError, MagicMock()]) as connect, \
                patch('core_driver.time.sleep'):
            wait_listening(12345)
        self.assertEqual(connect.call_count, 3)
        with patch('core_driver.socket.create_connection', side_effect=ConnectionRefusedError), \
                patch('core_driver.time.sleep'), self.assertRaises(ConnectionRefusedError):
            wait_listening(12345, attempts=2)

    def test_port_check_covers_ipv6_only_for_cores_listening_there(self):
        try:
            holder = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
            holder.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
            holder.bind(('::', 0))
        except OSError:
            self.skipTest('IPv6 unavailable')
        with holder:
            holder.listen()
            port = holder.getsockname()[1]
            self.assertTrue(occupied(port, True))
            self.assertFalse(occupied(port, False))
        self.assertFalse(fw.Driver.dual_stack)
        self.assertTrue(SnellDriver.dual_stack and sb.Driver.dual_stack)

    def test_port_check_passes_on_a_host_without_ipv6(self):
        real = socket.socket
        def without_ipv6(family, kind):
            if family == socket.AF_INET6:
                raise OSError(errno.EAFNOSUPPORT, 'unsupported')
            return real(family, kind)
        with real() as free:
            free.bind(('127.0.0.1', 0))
            port = free.getsockname()[1]
        with patch('core_driver.socket.socket', side_effect=without_ipv6):
            self.assertFalse(occupied(port, True))

    def test_verify_scopes_health_but_checks_all_config_ownership(self):
        with tempfile.TemporaryDirectory() as root:
            d = SnellDriver()
            d.binary = pathlib.Path(root) / 'snell'
            d.binary.write_bytes(b'test core')
            d.identity = lambda state: {'version': 'test', 'sha256': hashlib.sha256(b'test core').hexdigest(),
                                        'previous_version': None}
            d.configs = d.units = pathlib.Path(root)
            active, stopped = 12345, 12346
            state = {'installed': True, 'resources': [
                {'port': port, 'mode': 'default', 'psk': 'p' * 32} for port in (active, stopped)
            ]}
            def metadata(ports):
                return {port: {'LoadState': 'loaded', 'FragmentPath': str(d.files(port)[1]), 'DropInPaths': ''}
                        if d.files(port)[1].exists() else {'LoadState': 'not-found', 'FragmentPath': '', 'DropInPaths': ''}
                        for port in ports}
            for item in state['resources']:
                config, unit = d.files(item['port'])
                atomic(config, d.config(item).encode())
                atomic(unit, d.service(item).encode())
            d.unit_metadata = Mock(side_effect=metadata)
            d.running = Mock(side_effect=lambda port: port == active)
            with patch('core_driver.socket.create_connection') as connect, patch('core_driver.time.sleep'):
                d.verify(state, {'port': active})
                d.running.assert_called_once_with(active)
                connect.assert_called_once_with(('127.0.0.1', active), timeout=2)
                with self.assertRaisesRegex(Rejected, '实例未正常运行'):
                    d.verify(state, {'port': stopped})
                config, unit = d.files(stopped)
                config.write_text('changed by administrator')
                with self.assertRaisesRegex(Rejected, '实际配置'):
                    d.verify(state, {'port': active})
                config.unlink()
                unit.unlink()
                state['resources'].pop()
                d.verify(state, {'port': stopped})
                fields = metadata([active])
                fields[active]['DropInPaths'] = '/etc/systemd/system/foreign.conf'
                d.unit_metadata.side_effect = None
                d.unit_metadata.return_value = fields
                with self.assertRaisesRegex(Rejected, '实际配置'):
                    d.verify(state, {'port': active})

    def test_reality_does_not_probe_private_targets(self):
        with patch('sb.socket.getaddrinfo',return_value=[(2,1,6,'',('127.0.0.1',443))]):
            with self.assertRaises(Rejected):sb.Driver.check_reality('target.example')

if __name__=='__main__':unittest.main()


class ModuleListTests(unittest.TestCase):
    """install.py, lifecycle.py and menu.py run without the module files, so each
    keeps its own list; this holds them to the registry."""

    def test_every_module_list_matches_the_registry(self):
        import install, lifecycle, menu, modules
        self.assertEqual(set(lifecycle.MODULES), set(modules.MODULES))
        self.assertEqual(set(menu.MODULES), set(modules.MODULES))
        # Snell keeps its state in the root, every other module in its own directory.
        self.assertEqual(set(install.MODULES), set(modules.MODULES) - {'snell'})

    def test_installer_core_table_matches_each_core_driver(self):
        import install, modules
        expected = {name: module.Driver.binary_name
                    for name, module in modules.MODULES.items() if issubclass(module.Driver, CoreDriver)}
        self.assertEqual(install.CORES, expected)

class SharedListTests(unittest.TestCase):
    """Lists kept by the component, the hub, the pages and the docs, where an
    entry missing on one side raises no error of its own."""
    root = pathlib.Path(__file__).resolve().parents[2]

    def text(self, path):
        return (self.root / path).read_text()

    def test_hub_explains_every_refusal_code(self):
        sent = set()
        for path in (self.root / 'management').glob('*.py'):
            for call in ast.walk(ast.parse(path.read_text())):
                if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Name):
                    continue
                at = {'Rejected': 1, 'reject_module': 2}.get(call.func.id)
                # A literal, or a choice of two; anything else passes on a code sent elsewhere.
                code = call.args[at] if at is not None and len(call.args) > at else None
                for part in (code.body, code.orelse) if isinstance(code, ast.IfExp) else (code,):
                    if isinstance(part, ast.Constant):
                        sent.add(part.value)
        tasks = self.text('src/management/tasks.rs')
        table = tasks[tasks.index('let detail = match result.code'):]
        known = set(re.findall(r'Some\("(\w+)"\)', table[:table.index('_ => ""')]))
        self.assertIn('port_in_use', sent)
        self.assertEqual(sent, known)

    def test_hub_distributes_every_component_file(self):
        served = set(re.findall(r'include_str!\("../../management/([^"/]+)"\)', self.text('src/management/enroll.rs')))
        folder = self.root / 'management'
        self.assertEqual(served, {path.name for kind in ('*.py', '*.json') for path in folder.glob(kind)})

    def test_protocol_and_headers_agree(self):
        import protocol
        hub = self.text('src/management/mod.rs')
        self.assertEqual(int(re.search(r'const PROTOCOL: i64 = (\d+);', hub)[1]), protocol.PROTOCOL)
        sides = []
        for folder, kind in (('management', '*.py'), ('src/management', '*.rs')):
            # Tests are left out: one naming a header would hide its absence.
            source = ''.join(path.read_text() for path in (self.root / folder).glob(kind) if 'tests' not in path.name)
            sides.append({name.lower() for name in re.findall(r'x-node-manager-[a-z-]*[a-z]', source, re.I)})
        self.assertEqual(*sides)

    def test_provinces_agree(self):
        import pm_geo
        hub = re.search(r'const PROVINCES[^=]*= &\[(.*?)\];', self.text('src/management/models.rs'), re.S)[1]
        page = re.search(r'pmProvinces = \[(.*?)\]', self.text('web-admin/src/features/services/model.ts'), re.S)[1]
        for listed in (hub, page):
            self.assertEqual(re.findall(r'"([^"]+)"', listed), list(pm_geo.PROVINCES))

    def test_pages_word_every_link_issue(self):
        found = set()
        for name in ('graph.rs', 'watch.rs'):
            source = self.text(f'src/management/links/{name}')
            for block in re.findall(r'let issue = .*?;|\.issue = [^;]+;', source, re.S):
                found |= set(re.findall(r'Some\("(\w+)"\)', block))
        page = self.text('web-admin/src/features/links/linkLayout.ts')
        worded = set(re.findall(r'^  (\w+):', re.search(r'const ISSUES[^{]*\{(.*?)\n\}', page, re.S)[1], re.M))
        # The paused probe has its own wording in `handshake`.
        self.assertEqual(found, worded | {'over_limit'})

    def test_operations_lists_every_notification_event(self):
        sent = set()
        for path in (self.root / 'src').rglob('*.rs'):
            source = path.read_text()
            sent |= set(re.findall(r'\bevent: "(\w+)"', source))
            # `batch`, `note` and the route pair give the name, then its emoji.
            sent |= set(re.findall(r'"([a-z_]+)", "[\u2300-\u2bff\U0001f300-\U0001faff]', source))
        table = self.text('OPERATIONS.md').split('| 事件 | 事件名 |')[1].split('\n\n')[0]
        listed = {name for row in table.splitlines()[2:] for name in re.findall(r'`(\w+)`', row.split('|')[2])}
        # `test` is the settings page's own trial message.
        self.assertEqual(sent - {'test'}, listed)
