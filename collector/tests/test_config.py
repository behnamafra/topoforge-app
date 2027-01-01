"""Phase 13 (collector 0.6.0): configuration backup jobs (config/v1)."""
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parent.parent))
from fakes.fake_ssh_device import PASSWORD, USERNAME, FakeDevice  # noqa: E402

from topoforge_collector.drivers.base import DriverError  # noqa: E402
from topoforge_collector.drivers.ssh_cli import clean_config  # noqa: E402
from topoforge_collector.normalize.config_schema import ConfigResult  # noqa: E402
from topoforge_collector.runner import run_job  # noqa: E402

REC = Path(__file__).parent / "recorded_config"
IOS_CFG = (REC / "ios_running.txt").read_text()
JUNOS_CFG = (REC / "junos_set.txt").read_text()
FGT_CFG = (REC / "fortios_backup.conf").read_text()
TOKEN = "fgt-cfg-token"


def crlf(s):
    return s.replace("\n", "\r\n")


def job(ip, driver, primary, snmp=None, port=None):
    params = {"port": port} if port else {}
    if primary == "ssh":
        cred = {"kind": "ssh", "username": USERNAME, "params": params, "secret": {"password": PASSWORD}}
    elif primary == "api":
        cred = {"kind": "api_token", "params": {**params, "scheme": "http"}, "secret": {"token": TOKEN}}
    else:
        cred = None
    return {
        "job": {"id": "j1", "kind": "config"},
        "target": {"id": "t1", "name": "x", "mgmt_ip": ip, "driver": driver},
        "credentials": {"primary": cred, "snmp": snmp},
        "timeout_sec": 10,
    }


def test_ios_running_config():
    dev = FakeDevice("ACC-FL2-01#", {"show running-config": crlf(IOS_CFG)})
    try:
        r = run_job(job("127.0.0.1", "ios", "ssh", port=dev.port))
    finally:
        dev.close()
    ConfigResult.model_validate(r)
    assert r["schema"] == "config/v1" and r["format"] == "ios" and r["transport"] == "ssh"
    assert "hostname ACC-FL2-01" in r["text"] and r["text"].rstrip().endswith("end")
    assert "\r" not in r["text"]


def test_junos_display_set():
    dev = FakeDevice("netops@SRX-EDGE-01> ", {
        "set cli screen-width 511": "Screen width set to 511", "set cli screen-length 0": "Screen length set to 0",
        "set cli complete-on-space off": "Disabling complete-on-space",
        "show configuration | display set | no-more": crlf(JUNOS_CFG)})
    try:
        r = run_job(job("127.0.0.1", "junos", "ssh", port=dev.port))
    finally:
        dev.close()
    assert r["format"] == "junos-set" and "set system host-name SRX-EDGE-01" in r["text"]


def test_ios_refused_says_privilege():
    dev = FakeDevice("ACC-FL2-01#", {"show running-config": "% Invalid input detected at '^' marker."})
    try:
        with pytest.raises(DriverError, match="privilege 15"):
            run_job(job("127.0.0.1", "ios", "ssh", port=dev.port))
    finally:
        dev.close()


def test_snmp_only_target_cannot_back_up():
    with pytest.raises(DriverError, match="SSH or API credential"):
        run_job(job("127.0.0.1", "auto", None, snmp={"kind": "snmp_v2c", "secret": {"community": "x"}}))
    with pytest.raises(DriverError, match="SNMP only"):
        run_job(job("127.0.0.1", "snmp", "ssh"))


def fgt_handler(mode):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _text(self, code, body, ctype="text/plain"):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.end_headers()
            self.wfile.write(body.encode())

        def do_GET(self):
            if self.headers.get("Authorization") != f"Bearer {TOKEN}":
                return self._text(401, "{}", "application/json")
            if self.path == "/api/v2/monitor/system/config/backup?scope=global":
                if mode == "get":
                    return self._text(200, crlf(FGT_CFG), "application/octet-stream")
                if mode == "forbidden":
                    return self._text(403, "{}", "application/json")
                return self._text(405, '{"status":"error"}', "application/json")  # 7.6: POST only
            return self._text(404, "{}", "application/json")

        def do_POST(self):
            if self.headers.get("Authorization") != f"Bearer {TOKEN}":
                return self._text(401, "{}", "application/json")
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length).decode()
            if self.path == "/api/v2/monitor/system/config/backup" and '"scope": "global"' in body and mode == "post":
                return self._text(200, FGT_CFG)
            return self._text(404, "{}", "application/json")
    return H


@pytest.mark.parametrize("mode", ["get", "post"])
def test_fortigate_backup(mode):
    srv = HTTPServer(("127.0.0.1", 0), fgt_handler(mode))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        r = run_job(job("127.0.0.1", "fortigate", "api", port=srv.server_address[1]))
    finally:
        srv.shutdown()
    assert r["format"] == "fortios" and r["transport"] == "api"
    assert r["text"].startswith("#config-version=") and "\r" not in r["text"]


def test_fortigate_backup_forbidden_explains():
    srv = HTTPServer(("127.0.0.1", 0), fgt_handler("forbidden"))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        with pytest.raises(DriverError, match="sysgrp"):
            run_job(job("127.0.0.1", "fortigate", "api", port=srv.server_address[1]))
    finally:
        srv.shutdown()


def test_clean_config_trims_blank_edges():
    assert clean_config("\r\n\r\nhostname X\r\nend\r\n\r\n", "ios") == "hostname X\nend\n"
