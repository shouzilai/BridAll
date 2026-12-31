"""I2S no-audio regression decisions, without hardware."""
import sys, unittest
from pathlib import Path
sys.path[:0]=[str(Path(__file__).resolve().parents[1]/p) for p in ('tools/webconsole','targets')]
from telink_i2s_tests import check_registers, check_progress, Run, ObservationError
class Tests(unittest.TestCase):
 def test_bad_enable_is_rejected(self):
  with self.assertRaises(ValueError):check_registers({1:0xa5a5,0x1d:0x201a})
 def test_wrong_role_is_rejected(self):
  with self.assertRaises(ValueError):check_registers({1:0xfd6,0x1d:0x2012})
 def test_missing_register_is_not_pass(self):
  with self.assertRaises(ValueError):check_registers({1:0xfd6})
 def test_good_registers(self):check_registers({1:0xfd6,0x1d:0x201a})
 def test_spk_alone_is_not_progress(self):
  with self.assertRaises(ValueError):check_progress((0,100,0),(0,300,0),2)
 def test_drop_is_not_pass(self):
  with self.assertRaises(ValueError):check_progress((100,100,0),(300,300,1),2)
 def test_counter_reset_is_not_pass(self):
  with self.assertRaises(ValueError):check_progress((100,100,0),(0,300,0),2)
 def test_good_progress(self):check_progress((100,100,0),(300,300,0),2)
 def test_timeout_fails(self):
  class C:
   def now(self):return 10
   def stage(self,*a):pass
   def done(self,*a):self.result=a
   def send(self,*a):pass
  r=Run();r.phase='registers';r.deadline=1;c=C();r.tick(c)
  self.assertEqual(c.result[0],'FAIL')

from unittest.mock import patch
from telink_i2s_tests import SoakRun
class Context:
 def __init__(self):self.time=0;self.sent=[];self.result=None;self.stages=[]
 def now(self):return self.time
 def send(self,s):self.sent.append(s)
 def stage(self,*a):self.stages.append(a)
 def done(self,*a):self.result=a
class FakeCapture:
 def __init__(self,*a):self.state={'samples':{},'gaps':0,'error':''};self.closed=False
 def close(self):self.closed=True
class Lifecycle(unittest.TestCase):
 def setup_audio(self,cls=Run):
  r,c=cls(),Context()
  with patch.dict('os.environ',{'PW_I2S_DATA_PORT':'FAKE_DATA'}),patch('telink_i2s_tests.Capture',FakeCapture):
   r.begin(c);r.line('WAV record OFF',c)
   r.line('0000  0000 0FD6 ---- 805B 1881 00BC 0008 0010 1000 6900 0031 26E9 ---- C000 ---- 0000',c)
   r.line('0010  0000 0000 FFFF 0000 ---- ---- ---- ---- ---- ---- 0000 0000 0002 201A 2000 0000',c)
   r.line('nauall: 88 registers, 0 read errors',c)
   r.line('I2S1 cfg=04/40/18 route=22',c);r.line('RX=00001000 TX=00002000',c)
   c.time=.4;r.tick(c);r.line('I2S1 cfg=04/40/18 route=22',c);r.line('RX=00001004 TX=00002004',c)
   r.line('WAV record ON',c)
  return r,c
 def report(self,r,c):
  c.time=2.6;r.capture.state['samples']={3:35000,1:35000};r.tick(c)
  r.line('WAV mic produced=220 sent=220 dropped=0',c)
  r.line('WAV spk produced=220 sent=220 dropped=0',c)
 def test_stop_ack_required(self):
  r,c=self.setup_audio();self.report(r,c);self.assertIsNone(c.result)
  r.line('WAV record OFF',c);self.assertEqual(c.result[0],'PASS')
 def test_soak_cannot_pass_after_two_seconds(self):
  r,c=self.setup_audio(SoakRun);self.report(r,c)
  self.assertIsNone(c.result);self.assertEqual(r.phase,'audio')
 def test_missing_actual_mic_samples_fails(self):
  r,c=self.setup_audio();c.time=2.6;r.capture.state['samples']={1:35000};r.tick(c)
  r.line('WAV mic produced=220 sent=220 dropped=0',c);r.line('WAV spk produced=220 sent=220 dropped=0',c)
  self.assertEqual(c.result[0],'FAIL')
 def test_real_packet_gap_fails(self):
  r,c=self.setup_audio();r.capture.state['gaps']=1;self.report(r,c)
  self.assertEqual(c.result[0],'FAIL')
 def test_cancel_stops_and_closes(self):
  r,c=self.setup_audio();cap=r.capture;r.cancel(c)
  self.assertEqual(c.sent[-1],'wavpair 0');self.assertTrue(cap.closed)
class PortSelection(unittest.TestCase):
 def test_scope_is_subset(self):
  from sniff_service import select_ports
  self.assertEqual(select_ports(('FAKE_A','FAKE_B'),['FAKE_B']),('FAKE_B',))
 def test_unknown_or_empty_rejected(self):
  from sniff_service import select_ports
  for ports in ([],['OTHER'],'FAKE_A'):
   with self.assertRaises(ValueError):select_ports(('FAKE_A',),ports)
class BrokenMatrix(unittest.TestCase):
 def test_missing_r01_is_observation_error(self):
  with self.assertRaises(ObservationError):check_registers({29:8218})
 def test_corrupted_real_row_is_not_register_failure(self):
  r,c=Run(),Context();r.phase='registers'
  r.line('0000---- 805B 1881 00BC  ???? 0FD6 ---- 805B 1881 00BC 0008 0010 1000 6900 0031 26E9 ---- C000 ---- 0000',c)
  r.line('0010  0000 0000 FFFF 0000 ---- ---- ---- ---- ---- ---- 0000 0000 0002 201A 2000 0000',c)
  r.line('nauall: 88 registers, 1 read errors',c)
  self.assertEqual(c.result[0],'ERROR')
  self.assertIn('不完整',c.result[1])
class ConsoleIntegrity(unittest.TestCase):
 def test_drop_marker_is_observation_error(self):
  r,c=Run(),Context();r.phase='registers'
  r.line('@CONSOLE_TX_DROP',c)
  self.assertEqual(c.result[0],'ERROR')
 def test_soak_stats_timeout_does_not_wait_two_hours(self):
  r,c=SoakRun(),Context();r.phase='audio';r.mode='stats';r.deadline=7215;r.reply_deadline=5;c.time=10
  r.tick(c);self.assertEqual(c.result[0],'FAIL')





class SoakDuration(unittest.TestCase):
 def test_default_and_bounds(self):
  from telink_i2s_tests import CATALOG, SOAK_ID
  case=next(x for x in CATALOG.cases if x.case_id==SOAK_ID)
  spec=case.parameters['duration_seconds']
  self.assertEqual(spec.default,7200)
  self.assertEqual(spec.validate(120,'duration_seconds'),120)
  for value in (0,59,7201,True):
   with self.assertRaises(ValueError):spec.validate(value,'duration_seconds')
 def test_requested_duration_uses_same_runner(self):
  c=Context();c.parameters={'duration_seconds':120}
  r=SoakRun()
  with patch.dict('os.environ',{'PW_I2S_DATA_PORT':'FAKE_DATA'}):r.begin(c)
  self.assertEqual(r.duration,120)
  self.assertEqual(c.sent,['wavpair 0'])

class ShortSoakLifecycle(unittest.TestCase):
 def test_short_soak_checks_multiple_windows_then_waits_for_stop_ack(self):
  r,c=Lifecycle().setup_audio(SoakRun);r.duration=120
  for elapsed in (2.2,32.4,62.6,92.8,120.2):
   c.time=r.started+elapsed
   samples=int(elapsed*16000)
   r.capture.state['samples']={3:samples,1:samples}
   r.tick(c)
   packets=int(elapsed*100)
   r.line(f'WAV mic produced={packets} sent={packets} dropped=0',c)
   r.line(f'WAV spk produced={packets} sent={packets} dropped=0',c)
   self.assertIsNone(c.result)
  cap=r.capture
  self.assertEqual(r.phase,'stop');self.assertFalse(cap.closed)
  r.line('WAV record OFF',c)
  self.assertTrue(cap.closed);self.assertEqual(c.result[0],'PASS')

if __name__=='__main__':unittest.main()
