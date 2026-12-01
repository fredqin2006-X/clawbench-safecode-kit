"""Simulated ACP HTTP and CloudCLI events. No provider process is started."""
from contextlib import closing
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from importlib.machinery import SourceFileLoader
import importlib.util
import json
from pathlib import Path
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import uuid


path = Path(sys.argv.pop(1)).resolve()
loader = SourceFileLoader('gateway_fixture', str(path))
spec = importlib.util.spec_from_loader(loader.name, loader)
gateway = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = gateway
with patch.dict(sys.modules, {'fcntl': SimpleNamespace()} if sys.platform == 'win32' else {}):
    spec.loader.exec_module(gateway)

SESSION = str(uuid.UUID(int=31))
SCOPE = str(uuid.UUID(int=42))
MODEL = 'claude-opus-4-8'
TOKEN = 'mock-gateway-only'
WS = SimpleNamespace(OPCODE_CLOSE=8, OPCODE_PING=9, OPCODE_PONG=10)
ADAPTER = Path(__file__).resolve().parents[1] / 'acp' / 'gateway-steering.mjs'


class MockTimeout(OSError):
    pass


class MockSocket:
    def __init__(self, send):
        self.on_send = send
        self.events = queue.Queue()
        self.timeout = 2

    def send(self, wire):
        self.on_send(self, json.loads(wire))

    def receive(self, kind, **fields):
        self.events.put(json.dumps({'kind': kind, 'sessionId': SESSION, **fields}))

    def settimeout(self, timeout):
        self.timeout = min(2, timeout) if timeout is not None else 2

    def recv(self):
        try:
            return self.events.get(timeout=self.timeout)
        except queue.Empty:
            raise MockTimeout from None

    def recv_data(self, **_):
        return (1, event.encode()) if (event := self.recv()) else (WS.OPCODE_CLOSE, b'')

    def close(self):
        pass


class Steering(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.backend = gateway.CloudCliBackend(
            Path(directory.name), {'hostControl': None, 'models': [MODEL], 'projectPath': directory.name,
                                   'port': 1, 'apiKey': 'cloudcli-fixture', 'desktopQuestions': {'token': TOKEN}})
        self.manager = SimpleNamespace(cloudcli=self.backend, config={'token': TOKEN},
                                       review_prompt=lambda text: 'reviewed: ' + text)
        self.progress = gateway.CloudCliProgress(
            SimpleNamespace(disconnected=lambda: False, text=lambda _: None,
                            wire_lock=threading.Lock(), send_events=False),
            None, None, MODEL)
        self.turn = gateway.ActiveCloudCliTurn('fixture')
        self.turn.progress = self.progress
        self.progress.resume_turn = self.turn
        self.backend.active_conversations[self.backend.identity + ':' + SCOPE] = self.turn
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), gateway.Handler)
        self.server.manager = self.manager
        self.addCleanup(self.server.server_close)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.shutdown)
        self.state = []
        self.commands = []
        self.turn_results = queue.Queue()
        self.mode = 'bash'
        self.steered_text = None
        self.ack = 'chat_steer_accepted'
        self.socket = MockSocket(self.send)
        self.started = threading.Event()
        self.background = threading.Event()
        self.worker = None
        self.use_patch(patch.dict(sys.modules, {'websocket': SimpleNamespace(
            ABNF=WS, WebSocketTimeoutException=MockTimeout)}))
        self.use_patch(patch.object(gateway, 'cloudcli_websocket', return_value=(None, MockTimeout)))
        self.use_patch(patch.object(gateway.CloudCliStopWatch, 'watch', lambda _: None))
        self.use_patch(patch.object(gateway.CloudCliSocketEvents, 'BACKGROUND_POLL_SECONDS', .03))
        self.use_patch(patch.object(gateway.CloudCliSocketEvents, 'BACKGROUND_QUIET_SECONDS', .03))
        self.use_patch(patch.object(self.backend, 'running_sessions', lambda: self.state))
        self.use_patch(patch.object(self.backend, 'read_followup_history', return_value=[]))
        self.use_patch(patch.object(self.backend, 'web_socket',
                                    side_effect=lambda _, timeout: self.socket if timeout == 90
                                    else MockSocket(self.send)))
        # This guard also makes known-invalid controls safe against the unpatched baseline.
        def unexpected_dispatch(*_args, **_kwargs):
            raise gateway.GatewayError('ACP control mixed with Messages dispatch', 400)
        self.manager.run = unexpected_dispatch

    def use_patch(self, fixture):
        fixture.start()
        self.addCleanup(fixture.stop)

    def post(self, *, scope=SCOPE, token=TOKEN, message_id=None, text='the new instruction'):
        headers = {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json',
                   'x-claude-code-session-id': scope}
        data = {'messageId': message_id or str(uuid.uuid4()), 'content': text}
        with closing(HTTPConnection('127.0.0.1', self.server.server_port, timeout=5)) as conn:
            conn.request('POST', '/v1/messages?safecode_acp=steer', json.dumps(data), headers)
            with conn.getresponse() as response:
                return response.status, json.load(response)

    def running(self, **extra):
        self.state = [{'provider': 'claude', 'sessionId': SESSION,
                       'startedAt': int(time.time() * 1000), **extra}]

    def send(self, socket, command):
        self.commands.append(command)
        if command['type'] == 'chat.steer':
            if self.ack == 'chat_steer_accepted':
                self.steered_text = command['content']
            socket.receive(self.ack, messageId=command['messageId'])
            return
        if command['type'] != 'chat.send':
            return
        if command['content'] == 'original':
            self.running(canInterrupt=False)
            socket.receive('tool_use', toolName='Bash', toolUseId='bash')
            self.started.set()
            if self.mode == 'background':
                self.state[0]['background'] = True
                self.state[0]['tasks'] = [{'taskId': 'bg'}]
                socket.receive('text', role='assistant', content='Original reply.')
                socket.receive('complete', exitCode=0)
        else:
            socket.receive('text', role='assistant', content='Continued: ' + command['content'])
            socket.receive('complete', exitCode=0)

    def start_turn(self, mode='bash'):
        self.mode = mode
        self.progress.notice = lambda title, *_a, **_kw: (
            self.background.set() if title.startswith('\u540e\u53f0\u4efb\u52a1\u4ecd') else None)

        def consume():
            events = self.backend.call_chat(
                {'sessionId': SESSION, 'message': 'original', 'model': MODEL},
                self.progress, [], False, title_text='fixture')
            try:
                next(events)
            except StopIteration as result:
                self.turn_results.put(result.value)
            except Exception as error:
                self.turn_results.put(error)

        self.worker = threading.Thread(target=consume, daemon=True)
        self.worker.start()
        self.addCleanup(self.worker.join, 3)
        self.assertTrue(self.started.wait(2))
        if mode == 'background':
            if not self.background.wait(2):
                self.assert_reply('Original reply.')
                self.fail('No background status')
        else:
            limit = time.monotonic() + 2
            while self.progress.session is None and time.monotonic() < limit:
                time.sleep(.005)
            self.assertEqual(self.progress.session, SESSION)

    def assert_reply(self, *texts):
        result = self.turn_results.get(timeout=3)
        if isinstance(result, Exception):
            raise result from result.__context__
        session, blocks, _ = result
        self.assertEqual(session, SESSION)
        reply = ''.join(block.get('text', '') for block in blocks)
        last = -1
        for text in texts:
            last = reply.find(text, last + 1)
            self.assertGreaterEqual(last, 0, reply)

    def test_bash_content_is_steered_without_interrupting_the_tool(self):
        self.start_turn()
        message_id = str(uuid.uuid4())
        self.assertEqual(self.post(message_id=message_id), (200, {'injected': True}))
        self.assertEqual(self.post(message_id=message_id), (200, {'injected': True}))
        self.assertEqual([entry['type'] for entry in self.commands], ['chat.send', 'chat.steer'])
        self.socket.receive('tool_result', toolUseId='bash', content='bash finished')
        self.socket.receive('text', role='assistant', content='After Bash: ' + self.steered_text)
        self.socket.receive('complete', exitCode=0)
        self.assert_reply('After Bash: reviewed: the new instruction')

    def test_background_waits_then_continues_on_the_same_stream(self):
        self.start_turn('background')
        message_id = str(uuid.uuid4())
        self.assertEqual(self.post(message_id=message_id), (200, {'injected': True}))
        self.assertEqual(self.post(message_id=message_id), (200, {'injected': True}))
        self.assertEqual(self.post(text='another message'), (200, {'injected': False}))
        self.assertEqual(len(self.commands), 1)
        self.socket.receive('text', role='assistant', content='Background result.')
        self.state = []
        self.assert_reply('Original reply.', 'Background result.', 'Continued: reviewed: the new instruction')
        self.assertEqual([(c['type'], c['sessionId']) for c in self.commands],
                         [('chat.send', SESSION), ('chat.send', SESSION)])

    def test_cancelled_background_does_not_dispatch_a_continuation(self):
        self.start_turn('background')
        self.assertEqual(self.post(), (200, {'injected': True}))
        self.turn.stop_requested.set()
        self.state = []
        self.assert_reply('Original reply.')
        self.assertEqual(len(self.commands), 1)

    def test_disconnect_does_not_dispatch_a_continuation(self):
        self.start_turn('background')
        self.assertEqual(self.post(), (200, {'injected': True}))
        self.socket.events.put('')
        self.assert_reply('Original reply.')
        self.assertEqual(len(self.commands), 1)

    def test_an_external_user_turn_is_not_overwritten(self):
        self.start_turn('background')
        self.assertEqual(self.post(), (200, {'injected': True}))
        self.socket.receive('text', role='user', content='External turn.')
        self.assert_reply('Original reply.')
        self.assertEqual(len(self.commands), 1)

    def test_idle_wrong_session_and_unauthorized_requests_are_not_dispatched(self):
        self.assertEqual(self.post(), (200, {'injected': False}))
        self.assertEqual(self.post(scope=str(uuid.uuid4())), (200, {'injected': False}))
        self.assertEqual(self.post(token='bad-token')[0], 401)
        self.assertEqual(self.post(text=' ')[0], 400)
        self.assertEqual(self.commands, [])

    def test_upstream_decline_keeps_the_message_host_owned(self):
        self.start_turn()
        self.ack = 'protocol_error'
        self.assertEqual(self.post(), (200, {'injected': False}))
        self.socket.receive('text', role='assistant', content='Original reply.')
        self.socket.receive('complete', exitCode=0)
        self.assert_reply('Original reply.')

    @unittest.skipUnless(shutil.which('node') and ADAPTER.is_file(), 'Requires Node and the ACP adapter')
    def test_real_adapter_reports_injected_for_the_background_continuation(self):
        self.start_turn('background')
        script = """
const { installGatewaySteering } = await import(process.argv[1]);
const [baseUrl, token, sessionId] = process.argv.slice(2);
const adapter = { sessions: { [sessionId]: { turnQueue: [{}] } } };
installGatewaySteering(adapter, { baseUrl, token });
const reply = await adapter.steer({ sessionId, prompt: [{ type: 'text', text: 'adapter instruction' }] });
console.log(JSON.stringify(reply));
"""
        result = subprocess.run(
            ['node', '--input-type=module', '-e', script, ADAPTER.as_uri(),
             f'http://127.0.0.1:{self.server.server_port}', TOKEN, SCOPE],
            check=True, capture_output=True, text=True, timeout=5)
        self.assertEqual(json.loads(result.stdout), {'outcome': 'injected'})
        self.assertEqual(len(self.commands), 1)
        self.state = []
        self.assert_reply('Continued: reviewed: adapter instruction')


if __name__ == '__main__':
    unittest.main()
