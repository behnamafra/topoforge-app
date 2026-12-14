"""FortiGate inventory from the REST API (FortiOS 6.4 / 7.x).

/api/v2/monitor/system/status  -> serial, version, model, hostname
/api/v2/monitor/system/ha-peer -> one entry per HA unit (empty / one entry when HA is off)
"""
from __future__ import annotations

from ..normalize.schema import ChassisMember, DeviceFacts


def model_of(results: dict) -> str | None:
    number = (results.get("model_number") or "").strip()
    if number:
        return f"FG-{number}"  # Fortinet SKU style, e.g. FG-1100F
    return results.get("model") or results.get("model_name")


def build_facts(status: dict, ha_peers: dict | None) -> tuple[DeviceFacts, list[str]]:
    warnings: list[str] = []
    res = status.get("results") or {}
    members: list[ChassisMember] = []
    peers = (ha_peers or {}).get("results") or []
    if isinstance(peers, list) and len(peers) >= 2:
        for i, p in enumerate(sorted(peers, key=lambda p: -(p.get("priority") or 0))):
            serial = p.get("serial_no") or p.get("serial")
            if not serial:
                continue
            primary = p.get("primary", p.get("master"))
            members.append(
                ChassisMember(
                    position=i,
                    serial=serial,
                    model=model_of(res),
                    role="primary" if primary else "secondary" if primary is not None else None,
                )
            )
    facts = DeviceFacts(
        hostname=res.get("hostname"),
        vendor="Fortinet",
        platform="fortios",
        model=model_of(res),
        serial=status.get("serial"),
        os_version=(status.get("version") or "").lstrip("v") or None,
        members=members,
    )
    return facts, warnings
