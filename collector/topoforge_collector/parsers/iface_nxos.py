"""Cisco NX-OS interfaces from structured JSON (Phase 3).

  show interface | json              state, description, MAC, MTU, speed
  show interface switchport | json   access / trunk and VLANs
  show port-channel summary | json   port-channel members
  show ip interface vrf all | json   IPv4 and VRF
  show vlan brief | json             VLAN IDs and names
NX-OS returns a single object instead of a list when there is one row: rows() handles both.
"""
from __future__ import annotations

import json
import re

from ..normalize.ifname import canonical
from ..normalize.schema import Interface, Vlan
from .iface_common import cidr, mac_norm, new_iface, vlan_list

COMMANDS = (
    "show interface | json",
    "show interface switchport | json",
    "show port-channel summary | json",
    "show ip interface vrf all | json",
    "show vlan brief | json",
)
OPTIONAL = {"show port-channel summary | json", "show interface switchport | json", "show vlan brief | json"}
P = "nxos"


def load(text: str) -> dict:
    t = (text or "").strip()
    i = t.find("{")
    if i < 0:
        return {}
    try:
        return json.loads(t[i:])
    except ValueError:
        return {}


def rows(obj, table: str, row: str) -> list[dict]:
    r = ((obj or {}).get(table) or {}).get(row)
    if r is None:
        return []
    return r if isinstance(r, list) else [r]


def _speed(r: dict) -> int | None:
    if str(r.get("eth_bw", "")).isdigit():
        return int(r["eth_bw"]) // 1000 or None
    m = re.match(r"(\d+)\s*Gb", str(r.get("eth_speed", "")))
    return int(m.group(1)) * 1000 if m else None


def build_interfaces(outputs: dict[str, str]) -> tuple[list[Interface], list[Vlan], list[str]]:
    warnings: list[str] = []
    base = rows(load(outputs.get("show interface | json", "")), "TABLE_interface", "ROW_interface")
    if not base:
        warnings.append("show interface | json returned no interfaces (NX-OS without JSON support?)")
    sw = {canonical(r["interface"], P): r for r in rows(load(outputs.get("show interface switchport | json", "")), "TABLE_interface", "ROW_interface") if r.get("interface")}
    lag = {}
    for ch in rows(load(outputs.get("show port-channel summary | json", "")), "TABLE_channel", "ROW_channel"):
        po = canonical(ch.get("port-channel", ""), P)
        for mem in rows(ch, "TABLE_member", "ROW_member"):
            if mem.get("port"):
                lag[canonical(mem["port"], P)] = po
    ipdoc = load(outputs.get("show ip interface vrf all | json", ""))
    vrfs = rows(ipdoc, "TABLE_vrf", "ROW_vrf")
    intfs = rows(ipdoc, "TABLE_intf", "ROW_intf")
    ip: dict[str, dict] = {}
    for n, r in enumerate(intfs):
        name = canonical(r.get("intf-name", ""), P)
        vrf = r.get("vrf-name-out") or (vrfs[n].get("vrf-name-out") if len(vrfs) == len(intfs) else None)
        addrs = [cidr(r.get("prefix", ""), r.get("masklen", ""))]
        for sec in rows(r, "TABLE_secondary_address", "ROW_secondary_address"):
            addrs.append(cidr(sec.get("prefix1", "") or sec.get("prefix", ""), sec.get("masklen1", "") or sec.get("masklen", "")))
        ip[name] = {"ipv4": [a for a in addrs if a], "vrf": None if vrf in (None, "default") else vrf}

    ifaces = []
    for r in base:
        name = canonical(r.get("interface", ""), P)
        if not name:
            continue
        admin = r.get("admin_state") or r.get("svi_admin_state")
        oper = r.get("state") or r.get("svi_line_proto")
        d = {
            "description": r.get("desc") or r.get("svi_desc") or None,
            "admin_enabled": None if admin is None else str(admin).lower() == "up",
            "oper_up": None if oper is None else str(oper).lower() == "up",
            "mac": mac_norm(r.get("eth_hw_addr") or r.get("svi_mac")),
            "mtu": int(r.get("eth_mtu") or r.get("svi_mtu") or 0) or None,
            "speed_mbps": _speed(r),
        }
        s = sw.get(name)
        if s:
            mode = str(s.get("oper_mode") or s.get("mode") or "").lower()
            if "trunk" in mode:
                allowed, is_all = vlan_list(str(s.get("trunk_vlans", "")))
                d.update(mode="tagged-all" if is_all else "tagged", native_vlan=int(s.get("native_vlan") or 0) or None, allowed_vlans=allowed)
            elif "access" in mode:
                d.update(mode="access", access_vlan=int(s.get("access_vlan") or 0) or None)
        if name in lag:
            d["lag"] = lag[name]
        d.update(ip.get(name, {}))
        ifaces.append(new_iface(name, P, **{k: v for k, v in d.items() if v not in (None, [])}))
    vlans = []
    for r in rows(load(outputs.get("show vlan brief | json", "")), "TABLE_vlanbriefxbrief", "ROW_vlanbriefxbrief"):
        vid = int(r.get("vlanshowbr-vlanid") or r.get("vlanshowbr-vlanid-utf") or 0)
        if 1 <= vid <= 4094:
            vlans.append(Vlan(vid=vid, name=r.get("vlanshowbr-vlanname") or None))
    return ifaces, vlans, warnings
