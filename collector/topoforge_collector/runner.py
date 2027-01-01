"""Execute one leased job -> facts/v1 dict (or raise DriverError)."""
from __future__ import annotations

import time
from datetime import datetime, timezone

from .parsers.iface_common import merge_interfaces
from .drivers.base import Credential, DriverError, ProbeResult
from .drivers.fortigate import FortiGateDriver
from .drivers.snmp import SnmpDriver
from .drivers.ssh_cli import NETMIKO_TYPES, SshCliDriver
from .normalize.config_schema import MAX_CHARS, ConfigResult
from .normalize.schema import DeviceFacts, Facts, Target

SUPPORTED_DRIVERS = ("auto", "snmp", "ios", "nxos", "junos", "fortigate")


def _merge(primary: DeviceFacts, extra: DeviceFacts) -> DeviceFacts:
    """Fill empty fields of `primary` from `extra`."""
    data = primary.model_dump()
    for k, v in extra.model_dump().items():
        if data.get(k) in (None, "", []) and v not in (None, "", []):
            data[k] = v
    return DeviceFacts(**data)


def _primary_driver(driver: str, host: str, cred: Credential | None, platform_hint: str | None, timeout: float):
    if cred is None:
        return None
    if driver == "fortigate" or cred.kind == "api_token":
        return FortiGateDriver(host, cred, timeout)
    if cred.kind == "ssh":
        platform = driver if driver in NETMIKO_TYPES else platform_hint
        if platform == "fortios" or driver == "fortigate":
            raise DriverError("This is a FortiGate: TopoForge reads FortiGates through the REST API, not SSH. "
                              "Give the target an API token credential (driver fortigate)")
        if platform not in NETMIKO_TYPES:
            raise DriverError("Cannot pick an SSH platform: set the target driver (ios/nxos/junos) or add an SNMP credential")
        return SshCliDriver(host, cred, platform, timeout)
    return None


def run_probe(job: dict) -> dict:
    """Probe = test every configured credential; succeed if at least one transport works."""
    target = job["target"]
    creds = job.get("credentials") or {}
    host = target["mgmt_ip"]
    driver = target.get("driver") or "auto"
    if driver not in SUPPORTED_DRIVERS:
        raise DriverError(f"Unknown driver {driver!r}")
    timeout = float(job.get("timeout_sec") or 15)

    snmp_cred = Credential.from_wire(creds.get("snmp"))
    primary_cred = Credential.from_wire(creds.get("primary"))
    if snmp_cred is None and primary_cred is None:
        raise DriverError("Target has no credentials assigned")

    started = time.monotonic()
    results: list[ProbeResult] = []
    warnings: list[str] = []
    platform_hint = None

    if snmp_cred is not None:
        try:
            r = SnmpDriver(host, snmp_cred, timeout=min(timeout, 5)).probe()
            results.append(r)
            platform_hint = r.device.platform
        except DriverError as e:
            msg = str(e)
            if "timeout" in msg.lower():
                msg += " (wrong community/user, ACL, or UDP/161 blocked)"
            warnings.append(f"snmp: {msg}")

    if driver != "snmp" and primary_cred is not None:
        try:
            d = _primary_driver(driver, host, primary_cred, platform_hint, timeout)
            if d is not None:
                results.append(d.probe())
        except DriverError as e:
            warnings.append(f"{primary_cred.kind}: {e}")

    if not results:
        raise DriverError("; ".join(warnings) or "No transport succeeded")

    # Prefer CLI/API identity (exact hostname), enrich with SNMP extras
    results.sort(key=lambda r: 0 if r.transport != "snmp" else 1)
    device = results[0].device
    for r in results[1:]:
        device = _merge(device, r.device)

    facts = Facts(
        kind="probe",
        target=Target(target_id=target["id"], mgmt_ip=host, netbox_device_id=target.get("netbox_device_id")),
        collected_at=datetime.now(timezone.utc).isoformat(timespec="seconds"),
        driver="+".join(r.driver for r in results),
        transport=results[0].transport,
        duration_ms=int((time.monotonic() - started) * 1000),
        device=device,
        warnings=warnings,
    )
    return facts.to_wire()


def _merge_facts(results: list[ProbeResult]) -> DeviceFacts:
    """SSH/API facts win; SNMP fills empty scalar fields.

    Members are never mixed: when SSH/API succeeded, its member list is authoritative even if
    empty (it ran `show switch` / ha-peer and saw a single box); SNMP members are used only alone.
    """
    ordered = sorted(results, key=lambda r: 0 if r.transport != "snmp" else 1)
    device = ordered[0].device
    for r in ordered[1:]:
        members = device.members
        device = _merge(device, r.device).model_copy(update={"members": members})
    return device


def run_facts(job: dict) -> dict:
    """Phase 1 inventory: every configured transport, read-only. Fails only if all transports fail."""
    target = job["target"]
    creds = job.get("credentials") or {}
    host = target["mgmt_ip"]
    driver = target.get("driver") or "auto"
    if driver not in SUPPORTED_DRIVERS:
        raise DriverError(f"Unknown driver {driver!r}")
    timeout = float(job.get("timeout_sec") or 30)

    snmp_cred = Credential.from_wire(creds.get("snmp"))
    primary_cred = Credential.from_wire(creds.get("primary"))
    if snmp_cred is None and primary_cred is None:
        raise DriverError("Target has no credentials assigned")

    started = time.monotonic()
    results: list[ProbeResult] = []
    warnings: list[str] = []
    platform_hint = driver if driver in NETMIKO_TYPES else None

    if snmp_cred is not None:
        try:
            r = SnmpDriver(host, snmp_cred, timeout=min(timeout, 5)).facts()
            results.append(r)
            warnings += [f"snmp: {w}" for w in r.warnings]
            platform_hint = platform_hint or r.device.platform
        except DriverError as e:
            warnings.append(f"snmp: {e}")

    if driver != "snmp" and primary_cred is not None:
        try:
            d = _primary_driver(driver, host, primary_cred, platform_hint, timeout)
            if d is not None:
                r = d.facts()
                results.append(r)
                warnings += [f"{r.transport}: {w}" for w in r.warnings]
        except DriverError as e:
            warnings.append(f"{primary_cred.kind}: {e}")

    if not results:
        raise DriverError("; ".join(warnings) or "No transport succeeded")

    device = _merge_facts(results)
    best = sorted(results, key=lambda r: 0 if r.transport != "snmp" else 1)[0]
    # Phase 3: the SSH/API interface list is authoritative; SNMP only fills empty fields
    snmp_ifaces = next((r.interfaces for r in results if r.transport == "snmp"), [])
    primary_ifaces = next((r.interfaces for r in results if r.transport != "snmp" and r.interfaces), [])
    interfaces = merge_interfaces(primary_ifaces, snmp_ifaces)
    vlans = next((r.vlans for r in results if r.vlans), [])
    # Phase 4: neighbours from the CLI/API driver; SNMP (LLDP/CDP-MIB) only when that found none
    neighbors = next((r.neighbors for r in results if r.transport != "snmp" and r.neighbors), None) \
        or next((r.neighbors for r in results if r.neighbors), [])
    facts = Facts(
        kind="facts",
        target=Target(target_id=target["id"], mgmt_ip=host, netbox_device_id=target.get("netbox_device_id")),
        collected_at=datetime.now(timezone.utc).isoformat(timespec="seconds"),
        driver="+".join(r.driver for r in results),
        transport=best.transport,
        duration_ms=int((time.monotonic() - started) * 1000),
        device=device,
        interfaces=interfaces,
        vlans=vlans,
        neighbors=neighbors,
        warnings=warnings,
    )
    return facts.to_wire()


def run_config(job: dict) -> dict:
    """Phase 13: the device's configuration as text (config/v1). Needs the SSH or API credential."""
    target = job["target"]
    creds = job.get("credentials") or {}
    host = target["mgmt_ip"]
    driver = target.get("driver") or "auto"
    if driver not in SUPPORTED_DRIVERS:
        raise DriverError(f"Unknown driver {driver!r}")
    if driver == "snmp":
        raise DriverError("This target is read over SNMP only: a configuration backup needs an SSH or API credential")
    timeout = float(job.get("timeout_sec") or 60)
    primary_cred = Credential.from_wire(creds.get("primary"))
    if primary_cred is None:
        raise DriverError("A configuration backup needs the target's SSH or API credential (SNMP cannot read it)")

    started = time.monotonic()
    warnings: list[str] = []
    platform_hint = driver if driver in NETMIKO_TYPES else target.get("platform_hint")
    if platform_hint not in NETMIKO_TYPES and primary_cred.kind == "ssh":
        snmp_cred = Credential.from_wire(creds.get("snmp"))
        if snmp_cred is not None:
            try:
                platform_hint = SnmpDriver(host, snmp_cred, timeout=5).probe().device.platform
            except DriverError as e:
                warnings.append(f"snmp: {e}")
    d = _primary_driver(driver, host, primary_cred, platform_hint, timeout)
    if d is None or not hasattr(d, "config"):
        raise DriverError("No driver can read the configuration of this target")
    text, fmt, w = d.config()
    if len(text) > MAX_CHARS:
        raise DriverError(f"The configuration is larger than {MAX_CHARS // (1024 * 1024)} MB")
    result = ConfigResult(
        target=Target(target_id=target["id"], mgmt_ip=host, netbox_device_id=target.get("netbox_device_id")),
        collected_at=datetime.now(timezone.utc).isoformat(timespec="seconds"),
        driver=d.name,
        transport=d.transport,
        duration_ms=int((time.monotonic() - started) * 1000),
        format=fmt,
        text=text,
        warnings=warnings + w,
    )
    return result.to_wire()


def run_job(job: dict) -> dict:
    kind = job.get("job", {}).get("kind")
    if kind == "config":
        return run_config(job)
    if kind == "probe":
        return run_probe(job)
    if kind == "facts":
        return run_facts(job)
    raise DriverError(f"Job kind {kind!r} is not implemented in this collector version")
