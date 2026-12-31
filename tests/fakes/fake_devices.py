"""Fake devices for the Phase 1 end-to-end test (one IP per device, SSH on :2222)."""
import json, sys, threading, time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import os
COL = Path(os.environ.get('TF_ROOT', str(Path(__file__).resolve().parents[2]))) / 'collector' / 'tests'
sys.path.insert(0, str(COL))
from fakes.fake_ssh_device import FakeDevice  # noqa
REC = COL / 'recorded'
JUNOS_PREP = {"set cli screen-width 511": "Screen width set to 511", "set cli screen-length 0": "Screen length set to 0", "set cli complete-on-space off": "Disabling complete-on-space"}

import re
IFC = {'ios': ('show interfaces', 'show interfaces switchport', 'show etherchannel summary', 'show ip interface', 'show vlan brief', 'show cdp neighbors detail', 'show lldp neighbors detail'),
       'nxos': ('show interface | json', 'show interface switchport | json', 'show port-channel summary | json', 'show ip interface vrf all | json', 'show vlan brief | json', 'show cdp neighbors detail | json', 'show lldp neighbors detail | json'),
       'junos': ('show interfaces terse | display json', 'show interfaces descriptions | display json', 'show lldp neighbors | display json')}
def outs(case, cmds, suffix=''):
    o = {}
    plat = 'ios' if case.startswith('ios') else case.split('_')[0]
    for c in (*cmds, *IFC.get(plat, ())):
        for fn in (c.replace(' ', '_') + '.txt', re.sub(r'[^a-z0-9-]+', '_', c.lower()).strip('_') + '.txt'):
            f = REC / case / fn
            if f.exists():
                o[c + suffix] = f.read_text().replace('\n', '\r\n')
                break
    return o

IOS = ('show version', 'show inventory', 'show switch')
devs = [
    FakeDevice('DIST-B1-01#', outs('ios_3750e_stack', IOS), legacy=True, port=2222, bind='127.0.0.11'),
    FakeDevice('ACC-FL2-01#', outs('ios_2960g', IOS), port=2222, bind='127.0.0.12'),
    FakeDevice('N9K-CORE-01#', outs('nxos_9k_fex', ('show version', 'show inventory', 'show fex')), port=2222, bind='127.0.0.13'),
    FakeDevice('netops@SRX-EDGE-01> ', {**JUNOS_PREP, **outs('junos_srx_cluster', ('show version', 'show chassis hardware', 'show chassis cluster status'), ' | no-more')}, port=2222, bind='127.0.0.14'),
]

class F(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        files = {'/api/v2/monitor/system/status': 'system_status.json', '/api/v2/monitor/system/ha-peer': 'ha_peer.json', '/api/v2/cmdb/system/interface?vdom=*': 'cmdb_system_interface.json', '/api/v2/monitor/network/lldp/neighbors': 'lldp_neighbors.json'}
        n = files.get(self.path)
        if self.headers.get('Authorization') != 'Bearer fgt-lab-token' or not n:
            self.send_response(401); self.end_headers(); return
        self.send_response(200); self.send_header('Content-Type', 'application/json'); self.end_headers()
        self.wfile.write((REC / 'fortios_ha' / n).read_bytes())

srv = HTTPServer(('127.0.0.15', 8443), F)
threading.Thread(target=srv.serve_forever, daemon=True).start()
print('fakes up', flush=True)
while True:
    time.sleep(60)
