"""Phase 1 inventory through the real drivers + runner, against local fakes."""
import json
import os
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
from fakes.fake_ssh_device import PASSWORD, USERNAME, FakeDevice  # noqa: E402

from topoforge_collector.drivers.base import Credential  # noqa: E402
from topoforge_collector.normalize.schema import Facts  # noqa: E402
from topoforge_collector.runner import run_job  # noqa: E402

REC = Path(__file__).parent / "recorded"
JUNOS_PREP = {
    "set cli screen-width 511": "Screen width set to 511",
    "set cli screen-length 0": "Screen length set to 0",
    "set cli complete-on-space off": "Disabling complete-on-space",
}


IFACE = {
    "ios": ("show interfaces", "show interfaces switchport", "show etherchannel summary", "show ip interface", "show vlan brief",
            "show cdp neighbors detail", "show lldp neighbors detail"),
    "nxos": ("show interface | json", "show interface switchport | json", "show port-channel summary | json",
             "show ip interface vrf all | json", "show vlan brief | json",
             "show cdp neighbors detail | json", "show lldp neighbors detail | json"),
    "junos": ("show interfaces terse | display json", "show interfaces descriptions | display json",
              "show lldp neighbors | display json"),
}


def _cli_outputs(case, commands, suffix=""):
    """Recorded outputs; Phase 3 interface commands are added from their slug-named files."""
    out = {}
    plat = "ios" if case.startswith("ios") else case.split("_")[0]
    for cmd in (*commands, *IFACE.get(plat, ())):
        for fname in (cmd.replace(" ", "_") + ".txt", re.sub(r"[^a-z0-9-]+", "_", cmd.lower()).strip("_") + ".txt"):
            f = REC / case / fname
            if f.exists():
                out[cmd + suffix] = f.read_text().replace("\n", "\r\n")
                break
    return out


def _wire(c: Credential):
    return {"kind": c.kind, "username": c.username, "params": c.params, "secret": c.secret}


def _job(primary=None, snmp=None, driver="auto"):
    return {
        "job": {"id": "j1", "kind": "facts", "attempt": 1},
        "target": {"id": "t1", "name": "X", "mgmt_ip": "127.0.0.1", "driver": driver, "netbox_device_id": 7},
        "credentials": {"primary": primary, "snmp": snmp},
        "timeout_sec": 15,
    }


def _ssh(dev):
    return _wire(Credential("ssh", USERNAME, {"port": dev.port}, {"password": PASSWORD}))


def test_ios_stack_over_legacy_ssh():
    cmds = ("show version", "show inventory", "show switch")
    dev = FakeDevice("DIST-B1-01#", outputs=_cli_outputs("ios_3750e_stack", cmds), legacy=True)
    try:
        out = run_job(_job(primary=_ssh(dev), driver="ios"))
    finally:
        dev.close()
    Facts.model_validate(out)
    d = out["device"]
    assert out["kind"] == "facts" and out["driver"] == "ssh:ios"
    assert (d["hostname"], d["model"], d["serial"], d["os_version"]) == ("DIST-B1-01", "WS-C3750E-48PD-S", "FDO1234A1BC", "15.0(2)SE11")
    assert [m["serial"] for m in d["members"]] == ["FDO1234A1BC", "FDO1234B2CD"]
    assert out["warnings"] == []
    # Phase 3: interfaces + VLANs travel in the same facts job
    by = {i["name"]: i for i in out["interfaces"]}
    assert by["GigabitEthernet2/0/49"]["lag"] == "Port-channel1" and by["Vlan10"]["ipv4"] == ["10.10.10.2/24", "10.10.11.2/24"]
    assert [v["vid"] for v in out["vlans"]] == [1, 10, 20, 99, 200]
    # Phase 4: CDP + LLDP, the same link seen by both is one entry
    nb = {n["local_if"]: n for n in out["neighbors"]}
    assert (nb["GigabitEthernet1/0/49"]["remote_name"], nb["GigabitEthernet1/0/49"]["remote_if"]) == ("N9K-CORE-01", "Ethernet1/1")
    assert nb["GigabitEthernet1/0/49"]["remote_serial"] == "FDO22150ABC" and len(out["neighbors"]) == 5


def test_ios_single_switch_rejecting_show_switch():
    cmds = ("show version", "show inventory", "show switch")
    dev = FakeDevice("ACC-FL2-01#", outputs=_cli_outputs("ios_2960g", cmds))
    try:
        out = run_job(_job(primary=_ssh(dev), driver="ios"))
    finally:
        dev.close()
    assert out["device"]["serial"] == "FOC1150Z0AB" and out["device"]["members"] == []
    assert out["warnings"] == []  # show switch is optional


def test_nxos_with_fex():
    cmds = ("show version", "show inventory", "show fex")
    dev = FakeDevice("N9K-CORE-01#", outputs=_cli_outputs("nxos_9k_fex", cmds))
    try:
        out = run_job(_job(primary=_ssh(dev), driver="nxos"))
    finally:
        dev.close()
    assert out["device"]["model"] == "N9K-C93180YC-EX"
    assert [m["position"] for m in out["device"]["members"]] == [101, 102, 103]
    assert out["warnings"] == ["ssh: FEX not online: 103"]
    assert {i["name"] for i in out["interfaces"]} >= {"Ethernet101/1/1", "port-channel10", "Vlan100"}
    assert {(n["local_if"], n["remote_name"]) for n in out["neighbors"]} == {
        ("Ethernet1/1", "DIST-B1-01"), ("mgmt0", "OOB-SW-01"), ("Ethernet1/49", "N9K-CORE-02")}


def test_junos_cluster():
    cmds = ("show version", "show chassis hardware", "show chassis cluster status")
    outputs = {**JUNOS_PREP, **_cli_outputs("junos_srx_cluster", cmds, " | no-more")}
    dev = FakeDevice(f"{USERNAME}@SRX-EDGE-01> ", outputs=outputs)
    try:
        out = run_job(_job(primary=_ssh(dev), driver="junos"))
    finally:
        dev.close()
    d = out["device"]
    assert (d["hostname"], d["model"], d["serial"]) == ("SRX-EDGE-01", "SRX1500", "DB4419AF0123")
    assert [(m["position"], m["role"]) for m in d["members"]] == [(0, "primary"), (1, "secondary")]
    assert next(i for i in out["interfaces"] if i["name"] == "reth0.100")["ipv4"] == ["10.100.0.1/24"]
    assert [n["local_if"] for n in out["neighbors"]] == ["ge-0/0/2", "ge-0/0/1", "ge-7/0/1"]


class _Forti(BaseHTTPRequestHandler):
    case = "fortios_ha"

    def log_message(self, *a):
        pass

    def do_GET(self):
        files = {"/api/v2/monitor/system/status": "system_status.json", "/api/v2/monitor/system/ha-peer": "ha_peer.json",
                 "/api/v2/cmdb/system/interface?vdom=*": "cmdb_system_interface.json",
                 "/api/v2/monitor/network/lldp/neighbors": "lldp_neighbors.json"}
        name = files.get(self.path)
        if self.headers.get("Authorization") != "Bearer t0k" or not name:
            self.send_response(401 if name else 404)
            self.end_headers()
            return
        body = (REC / self.case / name).read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(body)


def test_fortigate_ha_over_api():
    srv = HTTPServer(("127.0.0.1", 0), _Forti)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        cred = _wire(Credential("api_token", "", {"port": srv.server_address[1], "scheme": "http"}, {"token": "t0k"}))
        out = run_job(_job(primary=cred, driver="fortigate"))
    finally:
        srv.shutdown()
    d = out["device"]
    assert (d["model"], d["serial"], d["os_version"]) == ("FG-1100F", "FG1K1FTB00000001", "7.2.8")
    assert [m["role"] for m in d["members"]] == ["primary", "secondary"]
    assert next(i for i in out["interfaces"] if i["name"] == "LAG-IN")["ipv4"] == ["10.0.0.1/24", "10.0.1.1/24"]
    assert [(n["local_if"], n["remote_name"], n["remote_if"]) for n in out["neighbors"]][0] == ("port1", "DIST-B1-01", "GigabitEthernet1/0/1")


@pytest.mark.skipif(not os.environ.get("TOPOFORGE_TEST_SNMP"), reason="set TOPOFORGE_TEST_SNMP=host:port:community")
def test_snmp_entity_walk_then_ssh_merge():
    """snmpd serves an ENTITY-MIB 2-member stack (override lines); SSH output wins where it has data."""
    host, port, community = os.environ["TOPOFORGE_TEST_SNMP"].split(":")
    snmp = {"kind": "snmp_v2c", "username": "", "params": {"port": int(port)}, "secret": {"community": community}}
    out = run_job(_job(snmp=snmp, driver="snmp"))
    d = out["device"]
    assert out["transport"] == "snmp" and d["platform"] == "ios"
    assert (d["model"], d["serial"]) == ("WS-C3750E-48PD-S", "FDO1234A1BC")
    assert [m["serial"] for m in d["members"]] == ["FDO1234A1BC", "FDO1234B2CD"]

    cmds = ("show version", "show inventory", "show switch")
    dev = FakeDevice("ACC-FL2-01#", outputs=_cli_outputs("ios_2960g", cmds))
    try:
        merged = run_job(_job(primary=_ssh(dev), snmp=snmp, driver="auto"))
    finally:
        dev.close()
    # SSH says single 2960G: its model/serial AND its (empty) member list win over SNMP
    assert merged["device"]["serial"] == "FOC1150Z0AB" and merged["device"]["members"] == []
    assert merged["driver"] == "snmp+ssh:ios" and merged["device"]["uptime_sec"] == 45214860
