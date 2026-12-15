"""NX-OS neighbours from JSON: `show cdp neighbors detail | json`, `show lldp neighbors detail | json`."""
from __future__ import annotations

import json

from .iface_nxos import rows
from .nbr_common import dedupe, make

COMMANDS = ("show cdp neighbors detail | json", "show lldp neighbors detail | json")
OPTIONAL = set(COMMANDS)


def _load(text):
    try:
        return json.loads(text) if (text or "").strip() else {}
    except ValueError:
        return {}


def build_neighbors(outputs: dict[str, str], platform: str = "nxos"):
    items, warnings = [], []
    cdp = _load(outputs.get("show cdp neighbors detail | json"))
    for r in rows(cdp, "TABLE_cdp_neighbor_detail_info", "ROW_cdp_neighbor_detail_info"):
        ips = [r.get("v4mgmtaddr"), r.get("v4addr")]
        caps = r.get("capability") or []
        nb = make("cdp", r.get("intf_id", ""), platform, name=r.get("device_id") or r.get("sysname"),
                  port_id=r.get("port_id"), mgmt=ips, platform_text=r.get("platform_id"),
                  caps=caps if isinstance(caps, list) else [caps])
        if nb:
            items.append(nb)
    lldp = _load(outputs.get("show lldp neighbors detail | json"))
    for r in rows(lldp, "TABLE_nbor_detail", "ROW_nbor_detail"):
        nb = make("lldp", r.get("l_port_id") or r.get("local_port_id", ""), platform, name=r.get("sys_name"),
                  port_id=r.get("port_id"), port_desc=r.get("port_desc"), chassis=r.get("chassis_id"),
                  mgmt=[r.get("mgmt_addr"), r.get("mgmt_addr_ipv4")], platform_text=r.get("sys_desc"),
                  caps=str(r.get("enabled_capability") or "").replace(",", " ").split())
        if nb:
            items.append(nb)
    return dedupe(items), warnings
