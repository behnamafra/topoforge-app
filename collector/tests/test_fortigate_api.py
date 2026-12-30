"""8.2.0 FortiGate REST API: several VDOMs, VDOM-limited admins, proxies, clear errors."""
import json
import socket
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))
from topoforge_collector.drivers.base import Credential, DriverError  # noqa: E402
from topoforge_collector.drivers.fortigate import FortiGateDriver, merge_vdoms  # noqa: E402
from topoforge_collector.runner import run_job  # noqa: E402

TOKEN = "fgt-token"
STATUS = {"results": {"model_name": "FortiGate", "model": "FG100F", "hostname": "FW-BR-01"}, "serial": "FG100FTK1", "version": "v7.4.4"}
IF_ROOT = {"name": "port1", "type": "physical", "status": "up", "ip": "10.0.0.1 255.255.255.0", "vdom": "root"}
IF_DMZ = {"name": "dmz-vl20", "type": "vlan", "status": "up", "ip": "10.20.0.1 255.255.255.0", "vlanid": 20, "interface": "port2"}


def handler_for(mode):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, code, body):
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(body).encode())

        def do_GET(self):
            if self.headers.get("Authorization") != f"Bearer {TOKEN}":
                return self._send(401, {})
            if self.path.startswith("/api/v2/monitor/system/status"):
                return self._send(200, STATUS)
            if self.path.startswith("/api/v2/monitor/system/ha-peer"):
                return self._send(200, {"results": []})
            if self.path.startswith("/api/v2/cmdb/system/interface"):
                if "vdom=*" in self.path:
                    if mode == "multi":  # VDOMs on: one object per VDOM
                        return self._send(200, [{"vdom": "root", "results": [IF_ROOT]}, {"vdom": "DMZ", "results": [IF_DMZ]}])
                    if mode == "limited":  # admin limited to its VDOM
                        return self._send(403, {})
                return self._send(200, {"vdom": "root", "results": [IF_ROOT]})
            return self._send(404, {})
    return H


@pytest.fixture(params=["multi", "limited"])
def fgt(request):
    srv = HTTPServer(("127.0.0.1", 0), handler_for(request.param))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield request.param, srv.server_address[1]
    srv.shutdown()


def cred(port, token=TOKEN):
    return Credential("api_token", "", {"port": port, "scheme": "http"}, {"token": token})


def test_merge_vdoms():
    assert merge_vdoms({"results": [1]}) == {"results": [1]}
    m = merge_vdoms([{"vdom": "root", "results": [{"name": "a"}]}, {"vdom": "B", "results": [{"name": "b", "vdom": "B"}]}, "junk"])
    assert m == {"results": [{"name": "a", "vdom": "root"}, {"name": "b", "vdom": "B"}]}
    assert merge_vdoms(None) == {"results": []}


def test_interfaces_every_vdom_or_own_vdom(fgt):
    mode, port = fgt
    r = FortiGateDriver("127.0.0.1", cred(port), timeout=5).facts()
    names = sorted(i.name for i in r.interfaces)
    assert r.device.hostname == "FW-BR-01" and r.device.serial == "FG100FTK1"
    if mode == "multi":
        assert names == ["dmz-vl20", "port1"]
        assert next(i for i in r.interfaces if i.name == "dmz-vl20").vrf == "DMZ"
    else:
        assert names == ["port1"]
    assert not any("interface" in w for w in r.warnings)


def test_proxy_environment_is_ignored(fgt, monkeypatch):
    _, port = fgt
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:9")
    monkeypatch.delenv("NO_PROXY", raising=False)
    monkeypatch.delenv("no_proxy", raising=False)
    assert FortiGateDriver("127.0.0.1", cred(port), timeout=5).probe().device.hostname == "FW-BR-01"


def test_wrong_token_names_trusted_hosts(fgt):
    _, port = fgt
    with pytest.raises(DriverError, match="Trusted Hosts"):
        FortiGateDriver("127.0.0.1", cred(port, "bad"), timeout=5).probe()


def test_refused_port_names_admin_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    with pytest.raises(DriverError, match="admin HTTPS port"):
        FortiGateDriver("127.0.0.1", cred(port), timeout=3).probe()


def _job(primary, driver, snmp=None):
    return {"job": {"id": "j1", "kind": "facts", "attempt": 1},
            "target": {"id": "t1", "name": "FW", "mgmt_ip": "127.0.0.1", "driver": driver, "netbox_device_id": None},
            "credentials": {"primary": primary, "snmp": snmp}, "timeout_sec": 5}


def test_ssh_credential_on_fortigate_says_what_to_do():
    ssh = {"kind": "ssh", "username": "admin", "params": {"port": 22}, "secret": {"password": "x"}}
    with pytest.raises(DriverError, match="API token"):
        run_job(_job(ssh, "fortigate"))
