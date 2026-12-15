"""Phase 5 subnet sweep (no network needed except the optional live SNMP test)."""
import os
import sys
import threading
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))
from topoforge_collector.drivers.base import DriverError  # noqa: E402
from topoforge_collector.sweep import PingUnavailable, RateLimiter, hosts_of, run_sweep, snmp_identify, tcp_alive  # noqa: E402


class NoWait:
    def acquire(self):
        pass


def payload(cidr, creds=None, tcp=True, max_hosts=1024):
    return {"job": {"id": "s1", "kind": "sweep"}, "sweep": {"id": "s1", "cidr": cidr, "rate_pps": 50, "tcp_check": tcp, "max_hosts": max_hosts},
            "credentials": {"snmp": creds or []}, "timeout_sec": 1}


def test_hosts_of_skips_network_and_broadcast():
    h = hosts_of("10.0.0.0/29", 1024)
    assert h[0] == "10.0.0.1" and h[-1] == "10.0.0.6" and len(h) == 6
    assert hosts_of("10.0.0.5/32", 1024) == ["10.0.0.5"]
    assert hosts_of("10.0.0.4/31", 1024) == ["10.0.0.4", "10.0.0.5"]


def test_hosts_of_limits():
    with pytest.raises(DriverError):
        hosts_of("10.0.0.0/21", 1024)
    with pytest.raises(DriverError):
        hosts_of("2001:db8::/120", 1024)
    with pytest.raises(DriverError):
        hosts_of("nonsense", 1024)


def test_rate_limiter_paces_calls():
    t = [0.0]
    slept = []
    lim = RateLimiter(10, clock=lambda: t[0], sleep=lambda s: slept.append(s))
    for _ in range(5):
        lim.acquire()
    assert [round(s, 2) for s in slept] == [0.1, 0.2, 0.3, 0.4]


def test_sweep_order_icmp_tcp_snmp():
    alive_icmp = {"10.0.0.1"}
    alive_tcp = {("10.0.0.2", 443)}
    calls = {"snmp": []}

    def snmp(ip, creds, timeout):
        calls["snmp"].append(ip)
        return {"credential_id": "c1", "sys_name": "sw1", "sys_descr": "Cisco IOS Software", "sys_object_id": "1.3.6.1.4.1.9.1.1"} if ip == "10.0.0.1" else None

    out = run_sweep(payload("10.0.0.0/29", creds=[{"id": "c1", "kind": "snmp_v2c", "secret": {"community": "x"}}]),
                    ping_fn=lambda ip, t: ip in alive_icmp, tcp_fn=lambda ip, port, t: (ip, port) in alive_tcp,
                    snmp_fn=snmp, limiter=NoWait())
    assert out["schema"] == "sweep/v1" and out["scanned"] == 6
    by = {h["ip"]: h for h in out["hosts"]}
    assert set(by) == {"10.0.0.1", "10.0.0.2"}
    assert by["10.0.0.1"]["via"] == "icmp" and by["10.0.0.1"]["snmp"]["sys_name"] == "sw1"
    assert by["10.0.0.2"]["via"] == "tcp443" and by["10.0.0.2"]["snmp"] is None
    assert sorted(calls["snmp"]) == ["10.0.0.1", "10.0.0.2"]  # only addresses that answered


def test_ping_unavailable_falls_back_to_tcp_and_warns():
    def no_ping(ip, t):
        raise PingUnavailable("ping is not installed")

    out = run_sweep(payload("10.0.0.0/30"), ping_fn=no_ping, tcp_fn=lambda ip, port, t: ip == "10.0.0.2" and port == 22,
                    snmp_fn=lambda *a: None, limiter=NoWait())
    assert [h["ip"] for h in out["hosts"]] == ["10.0.0.2"] and out["hosts"][0]["via"] == "tcp22"
    assert out["methods"]["icmp"] is False and any("ICMP not used" in w for w in out["warnings"])
    assert any("No SNMP credential" in w for w in out["warnings"])


def test_tcp_check_off_and_single_address_probe_uses_snmp():
    out = run_sweep(payload("10.0.0.9/32", creds=[{"id": "c1", "kind": "snmp_v2c"}], tcp=False),
                    ping_fn=lambda ip, t: False, tcp_fn=lambda *a: pytest.fail("tcp must not run"),
                    snmp_fn=lambda ip, c, t: {"credential_id": "c1", "sys_name": "fw"}, limiter=NoWait())
    assert out["hosts"] == [{"ip": "10.0.0.9", "via": "snmp", "snmp": {"credential_id": "c1", "sys_name": "fw"}}]


def test_tcp_alive_refused_counts_as_up():
    import socket
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()  # nothing listens now: connection refused -> host is up
    assert tcp_alive("127.0.0.1", port, 1) is True
    srv = socket.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    try:
        assert tcp_alive("127.0.0.1", srv.getsockname()[1], 1) is True
    finally:
        srv.close()


SNMP = os.environ.get("TOPOFORGE_TEST_SNMP")  # host:port:community


@pytest.mark.skipif(not SNMP, reason="set TOPOFORGE_TEST_SNMP=host:port:community to test against snmpd")
def test_snmp_identify_live():
    host, port, community = SNMP.split(":")
    creds = [{"id": "bad", "kind": "snmp_v2c", "params": {"port": int(port)}, "secret": {"community": "wrong-community"}},
             {"id": "good", "kind": "snmp_v2c", "params": {"port": int(port)}, "secret": {"community": community}}]
    r = snmp_identify(host, creds, 1)
    assert r and r["credential_id"] == "good" and r["sys_descr"]
