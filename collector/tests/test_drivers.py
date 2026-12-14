"""Driver + runner tests against local fakes (no real network devices needed).

SNMP tests use a local snmpd if TOPOFORGE_TEST_SNMP=host:port:community is set; otherwise skipped.
"""
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
from fakes.fake_ssh_device import PASSWORD, USERNAME, FakeDevice  # noqa: E402

from topoforge_collector.drivers.base import Credential, DriverError  # noqa: E402
from topoforge_collector.drivers.fortigate import FortiGateDriver  # noqa: E402
from topoforge_collector.drivers.snmp import identify  # noqa: E402
from topoforge_collector.drivers.ssh_cli import SshCliDriver, hostname_from_prompt  # noqa: E402
from topoforge_collector.normalize.schema import Facts  # noqa: E402
from topoforge_collector.runner import run_job  # noqa: E402

FGT_TOKEN = "fgt-test-token"


class _FortiHandler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        if self.headers.get("Authorization") != f"Bearer {FGT_TOKEN}":
            self.send_response(401)
            self.end_headers()
            return
        body = {
            "http_method": "GET",
            "results": {"model_name": "FortiGate", "model": "FGT1100F", "hostname": "FW-LAB-01"},
            "serial": "FG110FTK00000001",
            "version": "v7.2.8",
            "status": "success",
        }
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())


@pytest.fixture(scope="module")
def fortigate():
    srv = HTTPServer(("127.0.0.1", 0), _FortiHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield srv.server_address[1]
    srv.shutdown()


@pytest.fixture
def cisco():
    dev = FakeDevice("CORE-LAB-02#")
    yield dev
    dev.close()


def _fgt_cred(port, token=FGT_TOKEN):
    return Credential("api_token", "", {"port": port, "scheme": "http"}, {"token": token})


def test_identify_from_sysdescr():
    assert identify("Cisco NX-OS(tm) n9000, Software (n9000-dk9), Version 9.3(10)", "1.3.6.1.4.1.9.12.3.1.3.1812")["platform"] == "nxos"
    xe = identify("Cisco IOS Software [Cupertino], Catalyst L3 Switch Software (CAT9K_IOSXE), Version 17.9.4, RELEASE", "1.3.6.1.4.1.9.1.2494")
    assert (xe["platform"], xe["os_version"]) == ("ios", "17.9.4")
    old = identify("Cisco IOS Software, C2960 Software (C2960-LANBASEK9-M), Version 12.2(55)SE12, RELEASE SOFTWARE (fc2)", "1.3.6.1.4.1.9.1.950")
    assert (old["platform"], old["os_version"]) == ("ios", "12.2(55)SE12")
    srx = identify("Juniper Networks, Inc. srx1500 internet router, kernel JUNOS 21.4R3-S5.4", "1.3.6.1.4.1.2636.1.1.1.2.135")
    assert (srx["vendor"], srx["platform"], srx["os_version"]) == ("Juniper", "junos", "21.4R3-S5.4")
    assert identify("", "1.3.6.1.4.1.12356.101.1.1100")["platform"] == "fortios"


@pytest.mark.parametrize(
    "prompt,platform,expected",
    [("CORE-01#", "ios", "CORE-01"), ("N5K-01(config)#", "nxos", "N5K-01"), ("admin@SRX-01>", "junos", "SRX-01"),
     ("{primary:node0}\nadmin@SRX-01> ", "junos", "SRX-01")],
)
def test_hostname_from_prompt(prompt, platform, expected):
    assert hostname_from_prompt(prompt, platform) == expected


def test_fortigate_probe(fortigate):
    r = FortiGateDriver("127.0.0.1", _fgt_cred(fortigate), timeout=5).probe()
    assert (r.device.hostname, r.device.serial, r.device.os_version, r.device.model) == ("FW-LAB-01", "FG110FTK00000001", "7.2.8", "FortiGate")


def test_fortigate_bad_token(fortigate):
    with pytest.raises(DriverError, match="rejected the token"):
        FortiGateDriver("127.0.0.1", _fgt_cred(fortigate, "nope"), timeout=5).probe()


def test_ssh_probe_and_legacy_kex():
    for legacy in (False, True):
        dev = FakeDevice("ACC-OLD-01#", legacy=legacy)
        try:
            cred = Credential("ssh", USERNAME, {"port": dev.port}, {"password": PASSWORD})
            assert SshCliDriver("127.0.0.1", cred, "ios", timeout=10).probe().device.hostname == "ACC-OLD-01"
        finally:
            dev.close()


def test_ssh_wrong_password(cisco):
    cred = Credential("ssh", USERNAME, {"port": cisco.port}, {"password": "wrong"})
    with pytest.raises(DriverError, match="authentication failed"):
        SshCliDriver("127.0.0.1", cred, "ios", timeout=8).probe()


def _job(primary=None, snmp=None, driver="auto"):
    return {
        "job": {"id": "j1", "kind": "probe", "attempt": 1},
        "target": {"id": "t1", "name": "X", "mgmt_ip": "127.0.0.1", "driver": driver, "netbox_device_id": 42},
        "credentials": {"primary": primary, "snmp": snmp},
        "timeout_sec": 10,
    }


def _wire(c: Credential):
    return {"kind": c.kind, "username": c.username, "params": c.params, "secret": c.secret}


def test_runner_output_matches_contract(fortigate):
    out = run_job(_job(primary=_wire(_fgt_cred(fortigate)), driver="fortigate"))
    Facts.model_validate(out)  # round-trips through the contract
    assert out["schema"] == "facts/v1" and out["device"]["hostname"] == "FW-LAB-01" and out["target"]["netbox_device_id"] == 42


def test_runner_partial_failure_is_a_warning(cisco):
    bad_snmp = {"kind": "snmp_v2c", "username": "", "params": {"port": 9}, "secret": {"community": "x"}}
    ssh = _wire(Credential("ssh", USERNAME, {"port": cisco.port}, {"password": PASSWORD}))
    out = run_job(_job(primary=ssh, snmp=bad_snmp, driver="ios"))
    assert out["device"]["hostname"] == "CORE-LAB-02"
    assert any(w.startswith("snmp:") for w in out["warnings"])


def test_runner_all_fail_raises():
    ssh = _wire(Credential("ssh", USERNAME, {"port": 1}, {"password": "x"}))
    with pytest.raises(DriverError, match="ssh"):
        run_job(_job(primary=ssh, driver="ios"))


def test_runner_auto_without_snmp_needs_platform(cisco):
    ssh = _wire(Credential("ssh", USERNAME, {"port": cisco.port}, {"password": PASSWORD}))
    with pytest.raises(DriverError, match="set the target driver"):
        run_job(_job(primary=ssh, driver="auto"))


@pytest.mark.skipif(not os.environ.get("TOPOFORGE_TEST_SNMP"), reason="set TOPOFORGE_TEST_SNMP=host:port:community")
def test_runner_snmp_identifies_platform_then_ssh(cisco):
    host, port, community = os.environ["TOPOFORGE_TEST_SNMP"].split(":")
    snmp = {"kind": "snmp_v2c", "username": "", "params": {"port": int(port)}, "secret": {"community": community}}
    ssh = _wire(Credential("ssh", USERNAME, {"port": cisco.port}, {"password": PASSWORD}))
    out = run_job(_job(primary=ssh, snmp=snmp, driver="auto"))
    # SNMP said "ios" -> SSH used cisco_ios; CLI hostname wins, SNMP extras merged in
    assert out["device"]["hostname"] == "CORE-LAB-02" and out["device"]["os_version"] == "17.9.4"
    assert out["driver"] == "ssh:ios+snmp" and out["warnings"] == []
