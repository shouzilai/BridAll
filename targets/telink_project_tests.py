"""Compose mesh-audio cases at the target package boundary, never in a case module."""
from embedded_test_model import TestCatalog
from telink_uart_tests import CATALOG as UART_CATALOG, PROTOCOL as UART_PROTOCOL
from telink_i2s_tests import CATALOG as I2S_CATALOG, PROTOCOL as I2S_PROTOCOL

PACKAGES = ((UART_CATALOG, UART_PROTOCOL), (I2S_CATALOG, I2S_PROTOCOL))
CATALOG = TestCatalog(cases=tuple(case for catalog, _ in PACKAGES for case in catalog.cases))
_OWNERS = {}
for catalog, protocol in PACKAGES:
    for case in catalog.cases:
        if case.case_id in _OWNERS:
            raise ValueError("Duplicate target case: " + case.case_id)
        _OWNERS[case.case_id] = protocol

class Protocol:
    def host_case(self, case_id):
        owner = _OWNERS.get(case_id)
        return owner.host_case(case_id) if owner else None
    def steps_for(self, case):
        owner = _OWNERS.get(case.case_id)
        return owner.steps_for(case) if owner else ()
    def list_command(self):
        return ''
    def run_command(self, *args):
        raise ValueError('项目包仅登记宿主场景')
    def cancel_command(self, run_id):
        return ''
    def parse_line(self, line):
        return None
    def validate_listing(self, events):
        return []

PROTOCOL = Protocol()
