"""TL UART API host scenario; Shell writes and evidence anchors belong to Core."""
import json
import os
import serial
import threading
import time
from embedded_test_model import TestCase, TestCatalog
from live_test_host import HostCase
from step_lifecycle import TestStep

CASE_ID = 'uart.api_contract'
ORDER = ((4, 'uart.setup', '清理上轮测试实例'), (1, 'uart.init', '初始化接口'),
         (6, 'uart.duplicate', '拒绝重复初始化'), (5, 'uart.invalid', '非法参数检查'),
         (2, 'uart.write', '发送并核对对端字节'), (3, 'uart.read', '接收并核对内容'),
         (4, 'uart.deinit', '反初始化及关闭后读写'))
STEPS = tuple(TestStep(stage_id=s, label=label, expected='设备结果与错误计数符合接口约定', timeout_s=5.0)
              for _, s, label in ORDER)
STRESS_ID = 'uart.loopback_stress'
STRESS_STEPS = tuple(TestStep(stage_id='uart.stress.' + key, label=label,
    expected=expected, timeout_s=timeout) for key, label, expected, timeout in (
    ('init', '初始化回环压测', '独占UART并打开对端', 5),
    ('stream', '120秒数据回环', '26字节/帧，12ms最小间隔，序号与内容完全一致', 125),
    ('verify', '核对收发与错误统计', '主机与设备字节数一致，所有错误为零', 5),
    ('stop', '关闭压测实例', '释放UART和对端', 5)))
CATALOG = TestCatalog(cases=(TestCase(case_id=CASE_ID, version=1, label='UART标准接口验收',
    suite='smoke', kind='host_scenario', requires=('device.mesh_audio_uart_v1',), timeout_s=40, expected_duration_s=5), TestCase(case_id=STRESS_ID, version=1, label='UART数据回环压测（120秒）',
    suite='stress', kind='host_scenario', requires=('device.mesh_audio_uart_v1',), timeout_s=145, expected_duration_s=120),))

class Run:
    def __init__(self):
        self.index = 0
        self.peer = None
        self.deadline = 0
        self.read_pending = False
        self.read_ready_at = 0

    def close(self):
        if self.peer is not None:
            self.peer.close()
            self.peer = None

    def __del__(self):
        self.close()

    def begin(self, ctx):
        # The peer port is supplied explicitly by this machine, never inferred.
        self.port = os.environ.get('PW_UART_TEST_PEER', '')
        if not self.port:
            ctx.done('ERROR', '未配置PW_UART_TEST_PEER对端端口')
            return
        self.advance(ctx)

    def advance(self, ctx):
        if self.index == len(ORDER):
            self.close()
            ctx.done('PASS', '六个接口用例及对端双向15字节核对通过')
            return
        number, stage, _ = ORDER[self.index]
        ctx.stage(stage, 'running', '等待设备结果')
        self.deadline = ctx.now() + 5
        if number == 2:
            self.peer = serial.Serial(self.port, 115200, timeout=1, write_timeout=1)
            self.peer.reset_input_buffer()
        if number == 3:
            self.read_pending = True
            self.read_ready_at = ctx.now() + 0.2
        else:
            ctx.send(f'uarttest {number}')

    def fail(self, ctx, reason):
        self.close()
        ctx.stage(ORDER[self.index][1], 'FAIL', reason)
        ctx.send('uarttest 4')
        ctx.done('FAIL', reason)

    def line(self, text, ctx):
        marker = '@UARTTEST '
        if marker not in text:
            return
        try:
            result = json.loads(text.split(marker, 1)[1].strip())
        except ValueError:
            self.fail(ctx, '设备测试结果不是有效JSON')
            return
        number, stage, _ = ORDER[self.index]
        if result.get('case') != number:
            self.fail(ctx, '设备结果用例编号不匹配')
            return
        if self.index != 0 and (result.get('pass') != 1 or any(result.get(k) != 0 for k in ('drop','rxerr','guard','txerr'))):
            self.fail(ctx, '设备检查失败或出现收发错误')
            return
        detail = '设备结果已核对'
        if number == 2:
            payload = b'POV_UART_TEST\r\n'
            actual = self.peer.read(len(payload))
            if actual != payload:
                self.fail(ctx, '对端实际接收字节与预期不符')
                return
            if self.peer.write(payload) != len(payload):
                self.fail(ctx, '对端未完整提交测试数据')
                return
            self.peer.flush()
            detail = '对端实收15字节一致，并已回送15字节'
        if number == 3:
            if result.get('received') != 15 or result.get('bytes') != 15:
                self.fail(ctx, '设备接收字节数错误')
                return
            self.close()
            detail = '设备接收15字节且内容一致'
        ctx.stage(stage, 'PASS', detail)
        self.index += 1
        self.advance(ctx)

    def tick(self, ctx):
        if self.read_pending and ctx.now() >= self.read_ready_at:
            self.read_pending = False
            ctx.send('uarttest 3')
        if ctx.now() > self.deadline:
            self.fail(ctx, '等待设备结果超时')


class StressRun:
    """Only the worker owns the peer; only Core callbacks send Shell commands."""
    def __init__(self):
        self.stop_event = threading.Event()
        self.worker = None
        self.transfer_state = {'packets': 0, 'error': ''}
        self.phase = 'init'
        self.next_report = 0

    def __del__(self):
        self.stop_event.set()

    @property
    def packets(self):
        return self.transfer_state['packets']

    @property
    def error(self):
        return self.transfer_state['error']

    def begin(self, ctx):
        self.port = os.environ.get('PW_UART_TEST_PEER', '')
        if not self.port:
            ctx.done('ERROR', '未配置PW_UART_TEST_PEER')
            return
        self.deadline = ctx.now() + 5
        ctx.stage('uart.stress.init', 'running', '启动独立回环实例')
        ctx.send('uartstress 1')

    @staticmethod
    def transfer(state, stop_event, port):
        try:
            with serial.Serial(port, 115200, timeout=0.05, write_timeout=0.5) as peer:
                peer.reset_input_buffer()
                start = time.monotonic()
                while not stop_event.is_set() and time.monotonic() - start < 120:
                    packet_start = time.monotonic()
                    payload = state['packets'].to_bytes(4, 'little') + bytes(
                        (state['packets'] + i) & 255 for i in range(22))
                    if peer.write(payload) != 26:
                        raise ValueError('对端提交长度不足')
                    actual = bytearray()
                    until = time.monotonic() + 0.5
                    while len(actual) < 26 and time.monotonic() < until and not stop_event.is_set():
                        actual.extend(peer.read(26 - len(actual)))
                    if stop_event.is_set():
                        return
                    if actual != payload:
                        raise ValueError(f"第{state['packets']}帧回环不符: {actual.hex()} != {payload.hex()}")
                    state['packets'] += 1
                    stop_event.wait(max(0, 0.012 - (time.monotonic() - packet_start)))
                if peer.read(1):
                    raise ValueError('收到额外回环字节')
        except Exception as exc:
            state['error'] = str(exc)

    def fail(self, ctx, reason):
        self.stop_event.set()
        ctx.stage('uart.stress.' + self.phase, 'FAIL', reason)
        ctx.send('uartstress 0')
        ctx.done('FAIL', reason)

    def line(self, text, ctx):
        if '@UARTSTRESS ' not in text:
            return
        try:
            result = json.loads(text.split('@UARTSTRESS ', 1)[1].strip())
        except ValueError:
            self.fail(ctx, '压测结果JSON无效')
            return
        expected_action = {'init': 1, 'stream': 2, 'verify': 3, 'stop': 0}[self.phase]
        if result.get('action') != expected_action or result.get('pass') != 1:
            self.fail(ctx, '压测命令失败或响应编号不符')
            return
        if any(result.get(k) != 0 for k in ('drop', 'rxerr', 'guard', 'txerr')):
            self.fail(ctx, '设备压测错误计数非零')
            return
        if self.phase == 'init':
            ctx.stage('uart.stress.init', 'PASS', '独立回环实例已启动')
            self.phase = 'stream'
            self.deadline = ctx.now() + 125
            self.next_report = ctx.now() + 10
            ctx.stage('uart.stress.stream', 'running', '持续120秒，26字节/帧，12ms最小间隔')
            self.worker = threading.Thread(target=self.transfer,
                args=(self.transfer_state, self.stop_event, self.port), daemon=True)
            self.worker.start()
        elif self.phase == 'stream':
            # Progress snapshots are already retained as timestamped raw evidence.
            # The lifecycle forbids running -> running transitions.
            pass
        elif self.phase == 'verify':
            count = self.packets * 26
            if not count or result.get('received') != count or result.get('sent') != count:
                self.fail(ctx, f'收发总量不一致，主机期望{count}字节')
                return
            ctx.stage('uart.stress.verify', 'PASS', f'{self.packets}帧/{count}字节双向一致，错误计数0')
            self.phase = 'stop'
            self.deadline = ctx.now() + 5
            ctx.stage('uart.stress.stop', 'running', '释放压测UART')
            ctx.send('uartstress 0')
        elif self.phase == 'stop':
            ctx.stage('uart.stress.stop', 'PASS', 'UART与对端已关闭')
            ctx.done('PASS', f'120秒回环通过：{self.packets}帧，每帧26字节')

    def tick(self, ctx):
        if self.phase == 'stream':
            if self.error:
                self.fail(ctx, self.error)
                return
            if self.worker is not None and not self.worker.is_alive():
                ctx.stage('uart.stress.stream', 'PASS', f'120秒完成，逐帧核对{self.packets}帧')
                self.phase = 'verify'
                self.deadline = ctx.now() + 5
                ctx.stage('uart.stress.verify', 'running', '读取设备最终统计')
                ctx.send('uartstress 3')
            elif ctx.now() >= self.next_report:
                self.next_report = ctx.now() + 10
                ctx.send('uartstress 2')
        if ctx.now() > self.deadline:
            self.fail(ctx, '压测阶段超时')

class Protocol:
    def host_case(self, case_id):
        if case_id == STRESS_ID:
            return HostCase(steps=STRESS_STEPS, runner=StressRun)
        return HostCase(steps=STEPS, runner=Run) if case_id == CASE_ID else None
    def steps_for(self, case):
        if case.case_id == STRESS_ID:
            return STRESS_STEPS
        return STEPS if case.case_id == CASE_ID else ()
    def list_command(self):
        return ''
    def run_command(self, *args):
        raise ValueError('UART用例只允许宿主场景执行')
    def cancel_command(self, run_id):
        return 'uarttest 4\r\nuartstress 0'
    def parse_line(self, line):
        return None
    def validate_listing(self, events):
        return []

PROTOCOL = Protocol()
