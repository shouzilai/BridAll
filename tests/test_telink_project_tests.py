"""Project composition and capability gating, fake devices only."""
import sys,unittest
from pathlib import Path
sys.path[:0]=[str(Path(__file__).resolve().parents[1]/p) for p in ('targets','tools/webconsole')]
from telink_project_tests import CATALOG,PROTOCOL
import telink_uart_tests as uart
import telink_i2s_tests as i2s
from live_test_catalog import requirement_checks,SessionFacts,live_test_catalog,binding_for,verify_start
from target_profile import Capabilities
class Tests(unittest.TestCase):
 def test_uart_is_independent(self):
  self.assertEqual({c.case_id for c in uart.CATALOG.cases},{'uart.api_contract','uart.loopback_stress'})
 def test_all_cases_have_one_runner_and_steps(self):
  self.assertEqual(len(CATALOG.cases),4)
  for c in CATALOG.cases:
   self.assertIsNotNone(PROTOCOL.host_case(c.case_id))
   self.assertTrue(PROTOCOL.steps_for(c))
 def test_unknown_case_is_not_routed(self):self.assertIsNone(PROTOCOL.host_case('unknown'))
 def test_old_firmware_cannot_run_any_case(self):
  for c in CATALOG.cases:
   self.assertTrue(c.requires)
   checks=requirement_checks(c.requires,capabilities=Capabilities(declared={}),protocols={})
   self.assertTrue(any(not x.satisfied for x in checks))
 def test_uart_only_firmware_cannot_run_audio(self):
  for c in i2s.CATALOG.cases:
   checks=requirement_checks(c.requires,capabilities=Capabilities(declared={}),protocols={'mesh_audio_uart_v1':1})
   self.assertTrue(any(not x.satisfied for x in checks))
 def test_supported_firmware_can_run(self):
  for c in CATALOG.cases:
   checks=requirement_checks(c.requires,capabilities=Capabilities(declared={}),protocols={'mesh_audio_uart_v1':1,'mesh_audio_i2s_master_v1':1,'wav3':1})
   self.assertTrue(all(x.satisfied for x in checks))
class GateTests(unittest.TestCase):
 def facts(self,protocols):return SessionFacts(session_id='fake-session',device_key='fake-device',firmware_id='fake-firmware',project_package_id='fake-project',protocols=protocols)
 def test_catalog_disables_old_firmware_with_reason(self):
  entries=live_test_catalog(CATALOG.cases,facts=self.facts({}),capabilities=Capabilities(declared={}))
  self.assertTrue(all(not e.selectable and e.reason for e in entries))
 def test_direct_start_cannot_bypass_requires(self):
  facts=self.facts({})
  for case in CATALOG.cases:
   verdict=verify_start(binding_for(facts,case),facts=facts,case=case,capabilities=Capabilities(declared={}))
   self.assertFalse(verdict.allowed);self.assertEqual(verdict.code,'requires_unsatisfied')
 def test_disabled_audio_capability_cannot_start(self):
  facts=self.facts({'mesh_audio_uart_v1':1,'mesh_audio_i2s_master_v1':0,'wav3':1})
  for case in i2s.CATALOG.cases:
   verdict=verify_start(binding_for(facts,case),facts=facts,case=case,capabilities=Capabilities(declared={}))
   self.assertFalse(verdict.allowed)
 def test_supported_catalog_and_start_agree(self):
  facts=self.facts({'mesh_audio_uart_v1':1,'mesh_audio_i2s_master_v1':1,'wav3':1})
  self.assertTrue(all(e.selectable for e in live_test_catalog(CATALOG.cases,facts=facts,capabilities=Capabilities(declared={}))))
  for case in CATALOG.cases:
   self.assertTrue(verify_start(binding_for(facts,case),facts=facts,case=case,capabilities=Capabilities(declared={})).allowed)
if __name__=='__main__':unittest.main()
