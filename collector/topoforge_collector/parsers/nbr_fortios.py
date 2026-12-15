"""FortiOS neighbours: GET /api/v2/monitor/network/lldp/neighbors (FortiOS 7.x, LLDP reception on).

Best effort: older FortiOS has no such endpoint and FortiGates send/receive LLDP only on
interfaces with lldp-reception enabled. A missing endpoint is not a warning.
"""
from __future__ import annotations

from .nbr_common import dedupe, make

PATH = "/api/v2/monitor/network/lldp/neighbors"


def build_neighbors(doc) -> list:
    results = doc.get("results") if isinstance(doc, dict) else doc
    items = []
    for r in results or []:
        if not isinstance(r, dict):
            continue
        mgmt = r.get("management_address") or r.get("management_addresses") or []
        if isinstance(mgmt, dict):
            mgmt = [mgmt]
        addrs = [m.get("address") if isinstance(m, dict) else m for m in mgmt]
        caps = r.get("enabled_capabilities") or r.get("capabilities") or []
        nb = make("lldp", r.get("port") or r.get("interface") or "", "fortios", name=r.get("system_name"),
                  port_id=r.get("port_id"), port_desc=r.get("port_description"),
                  chassis=r.get("chassis_id") or r.get("mac"), mgmt=addrs,
                  platform_text=r.get("system_description"),
                  caps=caps if isinstance(caps, list) else str(caps).split(","))
        if nb:
            items.append(nb)
    return dedupe(items)
