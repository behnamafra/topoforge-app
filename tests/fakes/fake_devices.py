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

# 9.7.0: configuration backups. $TF_TMP/fakedev/<ip>.cfg replaces a device's configuration while the test runs.
CFG = COL / 'recorded_config'
LIVE = Path(os.environ.get('TF_TMP', '/tmp')) / 'fakedev'


class Live(dict):
    """Command outputs; the configuration command answers from the override file when there is one."""
    def __init__(self, ip, cfg_cmd, cfg_file, base):
        super().__init__(base)
        self.ip, self.cfg_cmd, self.cfg_file = ip, cfg_cmd, cfg_file

    def get(self, key, default=None):
        if key == self.cfg_cmd:
            f = LIVE / f'{self.ip}.cfg'
            src = f if f.exists() else CFG / self.cfg_file
            return src.read_text().replace('\n', '\r\n') if src.exists() else ''
        return super().get(key, default)


def live(ip, cfg_cmd, cfg_file, base):
    return Live(ip, cfg_cmd, cfg_file, base)

devs = [
    FakeDevice('DIST-B1-01#', live('127.0.0.11', 'show running-config', 'ios_running.txt', outs('ios_3750e_stack', IOS)), legacy=True, port=2222, bind='127.0.0.11'),
    FakeDevice('ACC-FL2-01#', live('127.0.0.12', 'show running-config', 'ios_running.txt', outs('ios_2960g', IOS)), port=2222, bind='127.0.0.12'),
    FakeDevice('N9K-CORE-01#', live('127.0.0.13', 'show running-config', 'nxos_running.txt', outs('nxos_9k_fex', ('show version', 'show inventory', 'show fex'))), port=2222, bind='127.0.0.13'),
    FakeDevice('netops@SRX-EDGE-01> ', live('127.0.0.14', 'show configuration | display set | no-more', 'junos_set.txt', {**JUNOS_PREP, **outs('junos_srx_cluster', ('show version', 'show chassis hardware', 'show chassis cluster status'), ' | no-more')}), port=2222, bind='127.0.0.14'),
]

class F(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path == '/api/v2/monitor/system/config/backup?scope=global':  # 9.7.0
            if self.headers.get('Authorization') != 'Bearer fgt-lab-token':
                self.send_response(401); self.end_headers(); return
            f = LIVE / '127.0.0.15.cfg'
            body = (f if f.exists() else CFG / 'fortios_backup.conf').read_bytes()
            self.send_response(200); self.send_header('Content-Type', 'application/octet-stream'); self.end_headers()
            self.wfile.write(body); return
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
