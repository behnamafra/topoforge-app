"""Subnet sweep (Phase 5): which addresses of a subnet answer, and what SNMP says about them.

Liveness per address, in this order, every packet paced by one rate limiter (default 50/s):
  1. ICMP echo with the system `ping` (no raw sockets needed in the collector process)
  2. TCP connect to 22 and 443 (a refused connection also means the host is up), if enabled
SNMP (sysName, sysDescr, sysObjectID) is asked of every address that answered, trying each
SNMP credential in turn, and of a single-address probe even when nothing else answered.
The backend only hands out subnets inside the admin's allowed list; this module refuses more than
`max_hosts` addresses and anything that is not IPv4.
"""
from __future__ import annotations

import ipaddress
import shutil
import socket
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Callable, Optional

from .drivers.base import Credential, DriverError
from .drivers.snmp import OID_SYS_DESCR, OID_SYS_NAME, OID_SYS_OBJECT_ID, SnmpDriver, identify

SCHEMA = "sweep/v1"
TCP_PORTS = (22, 443)
MAX_WORKERS = 32


class RateLimiter:
    """At most `rate` acquisitions per second, shared by all threads."""

    def __init__(self, rate: float, clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], None] = time.sleep):
        self.interval = 1.0 / max(0.1, float(rate))
        self.clock = clock
        self.sleep = sleep
        self.next_at = clock()
        self.lock = threading.Lock()

    def acquire(self) -> None:
        with self.lock:
            t = self.clock()
            wait = self.next_at - t
            self.next_at = max(t, self.next_at) + self.interval
        if wait > 0:
            self.sleep(wait)


def hosts_of(cidr: str, max_hosts: int) -> list[str]:
    try:
        net = ipaddress.ip_network(str(cidr), strict=False)
    except ValueError as e:
        raise DriverError(f"Invalid subnet {cidr!r}: {e}") from e
    if net.version != 4:
        raise DriverError("Only IPv4 subnets can be swept")
    hosts = list(net.hosts()) if net.prefixlen < 31 else list(net)
    if len(hosts) > max_hosts:
        raise DriverError(f"{net} has {len(hosts)} addresses; at most {max_hosts} per sweep")
    return [str(h) for h in hosts]


class PingUnavailable(Exception):
    pass


def ping(ip: str, timeout: float) -> bool:
    exe = shutil.which("ping")
    if not exe:
        raise PingUnavailable("ping is not installed")
    try:
        r = subprocess.run([exe, "-c", "1", "-W", str(max(1, int(round(timeout)))), "-n", ip],
                           stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=timeout + 3)
    except subprocess.TimeoutExpired:
        return False
    if r.returncode == 0:
        return True
    err = (r.stderr or b"").decode(errors="replace").lower()
    if "permitted" in err or "permission" in err or "socket:" in err:
        raise PingUnavailable(f"ping cannot run here: {err.strip()[:120]}")
    return False


def tcp_alive(ip: str, port: int, timeout: float) -> bool:
    try:
        with socket.create_connection((ip, port), timeout=timeout):
            return True
    except ConnectionRefusedError:
        return True  # RST: something is there
    except OSError:
        return False


def snmp_identify(ip: str, creds: list[dict], timeout: float) -> Optional[dict]:
    for c in creds:
        cred = Credential.from_wire(c)
        if cred is None or not cred.kind.startswith("snmp"):
            continue
        try:
            vals = SnmpDriver(ip, cred, timeout).get([OID_SYS_NAME, OID_SYS_DESCR, OID_SYS_OBJECT_ID])
        except DriverError:
            continue
        if not vals:
            continue
        sys_name = str(vals.get(OID_SYS_NAME, "") or "").strip()
        sys_descr = str(vals.get(OID_SYS_DESCR, "") or "").strip()
        sys_oid = str(vals.get(OID_SYS_OBJECT_ID, "") or "").strip()
        ident = identify(sys_descr, sys_oid)
        return {
            "credential_id": c.get("id"),
            "sys_name": sys_name.split(".")[0] or None,
            "sys_descr": sys_descr[:1000] or None,
            "sys_object_id": sys_oid or None,
            "vendor": ident["vendor"],
            "platform": ident["platform"],
            "os_version": ident["os_version"],
        }
    return None


def run_sweep(payload: dict, ping_fn=ping, tcp_fn=tcp_alive, snmp_fn=snmp_identify, limiter: Optional[RateLimiter] = None) -> dict:
    sw = payload["sweep"]
    creds = (payload.get("credentials") or {}).get("snmp") or []
    timeout = float(payload.get("timeout_sec") or 2)
    hosts = hosts_of(sw["cidr"], int(sw.get("max_hosts") or 1024))
    limiter = limiter or RateLimiter(float(sw.get("rate_pps") or 50))
    single = len(hosts) == 1
    state = {"ping": True}
    warnings: list[str] = []
    wlock = threading.Lock()
    started = time.monotonic()

    def warn(msg: str) -> None:
        with wlock:
            if msg not in warnings:
                warnings.append(msg)

    def check(ip: str) -> Optional[dict]:
        via = None
        if state["ping"]:
            limiter.acquire()
            try:
                if ping_fn(ip, timeout):
                    via = "icmp"
            except PingUnavailable as e:
                state["ping"] = False
                warn(f"ICMP not used: {e}")
        if not via and sw.get("tcp_check", True):
            for port in TCP_PORTS:
                limiter.acquire()
                if tcp_fn(ip, port, timeout):
                    via = f"tcp{port}"
                    break
        snmp = None
        if creds and (via or single):
            limiter.acquire()
            snmp = snmp_fn(ip, creds, timeout)
            if snmp and not via:
                via = "snmp"
        return {"ip": ip, "via": via, "snmp": snmp} if via else None

    if not creds:
        warn("No SNMP credential for sweeps: addresses only, no names or models")
    with ThreadPoolExecutor(max_workers=max(1, min(MAX_WORKERS, len(hosts)))) as ex:
        results = list(ex.map(check, hosts))
    found = [r for r in results if r]
    return {
        "schema": SCHEMA,
        "cidr": sw["cidr"],
        "scanned": len(hosts),
        "hosts": found,
        "duration_ms": int((time.monotonic() - started) * 1000),
        "methods": {"icmp": state["ping"], "tcp": bool(sw.get("tcp_check", True)), "snmp_credentials": len(creds)},
        "warnings": warnings,
    }
