"""FortiGate interfaces from the REST API (Phase 3).

GET /api/v2/cmdb/system/interface   name, type, status, ip, secondary IPs, members, vlanid, parent,
                                    description/alias, MTU, MAC, VDOM
FortiOS uses 'status' for the admin state; link state is not in cmdb and is left empty.
"""
from __future__ import annotations

from ..normalize.schema import Interface, Vlan
from .iface_common import cidr, mac_norm, new_iface

KIND = {"physical": "physical", "aggregate": "lag", "redundant": "lag", "vlan": "virtual", "loopback": "virtual", "tunnel": "virtual",
        "vap-switch": "virtual", "hard-switch": "virtual", "switch": "virtual", "emac-vlan": "virtual", "ssl": "virtual"}


def _ip(text) -> str | None:
    parts = str(text or "").split()
    return cidr(parts[0], parts[1]) if len(parts) == 2 else None


def build_interfaces(cmdb: dict) -> tuple[list[Interface], list[Vlan], list[str]]:
    rows = cmdb.get("results") or []
    lag_of = {}
    for r in rows:
        if r.get("type") in ("aggregate", "redundant"):
            for m in r.get("member", []) or []:
                if m.get("interface-name"):
                    lag_of[m["interface-name"]] = r["name"]
    out = []
    for r in rows:
        name = r.get("name")
        if not name:
            continue
        ips = [_ip(r.get("ip"))] + [_ip(s.get("ip")) for s in r.get("secondaryip", []) or []]
        mtu = r.get("mtu") if r.get("mtu-override") == "enable" else None
        d = {
            "kind": KIND.get(r.get("type"), "other"),
            "description": r.get("description") or r.get("alias") or None,
            "admin_enabled": None if r.get("status") is None else r.get("status") == "up",
            "mac": mac_norm(r.get("macaddr")),
            "mtu": int(mtu) if mtu else None,
            "lag": lag_of.get(name),
            "vrf": None if r.get("vdom") in (None, "root") else r.get("vdom"),
            "ipv4": [i for i in ips if i],
        }
        out.append(new_iface(name, "fortios", **{k: v for k, v in d.items() if v not in (None, [])}))
    return out, [], []
