"""UART stress lifecycle checks without hardware."""
import json
import sys
import unittest
from pathlib import Path
sys.path[:0] = [str(Path(__file__).resolve().parents[1] / p) for p in ('tools/webconsole', 'targets')]
from telink_uart_tests import StressRun

class Context:
    def __init__(self):
        self.sent = []
        self.stages = []
        self.result = None
    def now(self): return 0
    def send(self, text): self.sent.append(text)
    def stage(self, *args): self.stages.append(args)
    def done(self, *args): self.result = args

class StressTests(unittest.TestCase):
    def response(self, run, ctx, **changes):
        result = dict(action=2, pass_=1, received=260, sent=260, drop=0, rxerr=0, guard=0, txerr=0)
        result['pass'] = result.pop('pass_')
        result.update(changes)
        run.line('@UARTSTRESS ' + json.dumps(result), ctx)
    def test_count_mismatch_fails_and_stops(self):
        run, ctx = StressRun(), Context()
        run.phase = 'verify'
        run.transfer_state['packets'] = 10
        self.response(run, ctx, action=3, received=259)
        self.assertEqual(ctx.result[0], 'FAIL')
        self.assertEqual(ctx.sent[-1], 'uartstress 0')
    def test_error_counter_fails(self):
        run, ctx = StressRun(), Context()
        run.phase = 'stream'
        self.response(run, ctx, drop=1)
        self.assertEqual(ctx.result[0], 'FAIL')
    def test_verified_then_stop_ack_required(self):
        run, ctx = StressRun(), Context()
        run.phase = 'verify'
        run.transfer_state['packets'] = 10
        self.response(run, ctx, action=3)
        self.assertIsNone(ctx.result)
        self.assertEqual(run.phase, 'stop')
        self.response(run, ctx, action=0)
        self.assertEqual(ctx.result[0], 'PASS')
    def test_progress_does_not_repeat_stage_transition(self):
        run, ctx = StressRun(), Context()
        run.phase = 'stream'
        self.response(run, ctx)
        self.response(run, ctx)
        self.assertEqual(ctx.stages, [])
        self.assertIsNone(ctx.result)
    def test_bad_json_fails(self):
        run, ctx = StressRun(), Context()
        run.line('@UARTSTRESS broken', ctx)
        self.assertEqual(ctx.result[0], 'FAIL')

if __name__ == '__main__': unittest.main()
