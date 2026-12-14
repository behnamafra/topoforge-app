"""Cisco IOS / IOS-XE interfaces, LAGs, switchport VLANs, IPv4 and VRF (Phase 3).

Commands (read-only):
  show interfaces             name, admin/oper state, description, MAC, MTU, bandwidth
  show interfaces switchport  access / trunk, access VLAN, native VLAN, allowed VLANs
  show etherchannel summary   Port-channel members
  show ip interface           IPv4 addresses (primary + secondary) and VRF
  show vlan brief             VLAN IDs and names
"""
from __future__ import annotations

import re

from ..normalize.ifname import canonical
from ..normalize.schema import Interface, Vlan
from .common import is_cli_error
from .iface_common import cidr, mac_norm, merge_interfaces, new_iface, vlan_list

COMMANDS = ("show interfaces", "show interfaces switchport", "show etherchannel summary", "show ip interface", "show vlan brief")
OPTIONAL = {"show interfaces switchport", "show etherchannel summary", "show vlan brief"}
P = "ios"
_HEAD = re.compile(r"^(\S+) is (administratively down|up|down|deleted)(?:\s*\([^)]*\))?, line protocol is (\w+)", re.M)


def _blocks(text: str):
    """Split per-interface blocks of `show interfaces` / `show ip interface`."""
    heads = list(_HEAD.finditer(text or ""))
    for n, h in enumerate(heads):
        end = heads[n + 1].start() if n + 1 < len(heads) else len(text)
        yield h, text[h.end() : end]


def parse_interfaces(text: str) -> dict[str, dict]:
    out = {}
    for h, body in _blocks(text):
        if h.group(2) == "deleted":
            continue
        d = {"admin_enabled": h.group(2) != "administratively down", "oper_up": h.group(3) == "up"}
        m = re.search(r"^\s*Description:\s*(.*?)\s*$", body, re.M)
        if m:
            d["description"] = m.group(1)
        m = re.search(r"address is ([0-9a-fA-F.:]+)", body)
        if m:
            d["mac"] = mac_norm(m.group(1))
        m = re.search(r"MTU (\d+) bytes", body)
        if m:
            d["mtu"] = int(m.group(1))
        m = re.search(r"BW (\d+) Kbit", body)
        if m:
            d["speed_mbps"] = int(m.group(1)) // 1000 or None
        out[canonical(h.group(1), P)] = d
    return out


def parse_ip_interface(text: str) -> dict[str, dict]:
    out = {}
    for h, body in _blocks(text):
        ips = [cidr(*a.split("/")) for a in re.findall(r"Internet address is (\d+\.\d+\.\d+\.\d+/\d+)", body)]
        ips += [cidr(*a.split("/")) for a in re.findall(r"Secondary address (\d+\.\d+\.\d+\.\d+/\d+)", body)]
        m = re.search(r'VPN Routing/Forwarding "([^"]+)"', body)
        d = {"ipv4": [i for i in ips if i]}
        if m:
            d["vrf"] = m.group(1)
        out[canonical(h.group(1), P)] = d
    return out


def parse_switchport(text: str) -> dict[str, dict]:
    if is_cli_error(text):
        return {}
    out = {}
    for block in re.split(r"^Name:\s*", text or "", flags=re.M)[1:]:
        name = canonical(block.split()[0], P)
        def field(label):
            m = re.search(rf"^{label}:\s*(.*?)\s*$", block, re.M)
            return m.group(1) if m else ""
        if field("Switchport").lower() == "disabled":
            continue
        admin, oper = field("Administrative Mode").lower(), field("Operational Mode").lower()
        d: dict = {}
        acc = re.match(r"(\d+)", field("Access Mode VLAN"))
        nat = re.match(r"(\d+)", field("Trunking Native Mode VLAN"))
        # allowed list may wrap onto following lines that start with digits
        m = re.search(r"^Trunking VLANs Enabled:\s*(.*?)(?=^\S[^\n]*:)", block + "\nEnd:", re.M | re.S)
        allowed, is_all = vlan_list(re.sub(r"\s+", "", m.group(1)) if m else "")
        if "trunk" in oper or ("trunk" in admin and "access" not in oper):
            d["mode"] = "tagged-all" if is_all else "tagged"
            d["native_vlan"] = int(nat.group(1)) if nat else None
            d["allowed_vlans"] = [] if is_all else allowed
        else:
            d["mode"] = "access"
            d["access_vlan"] = int(acc.group(1)) if acc else None
        out[name] = d
    return out


def parse_etherchannel(text: str) -> dict[str, str]:
    """`show etherchannel summary` -> {member: Port-channel}. Members may wrap onto indented lines."""
    if is_cli_error(text):
        return {}
    out: dict[str, str] = {}
    current = None
    for line in (text or "").splitlines():
        m = re.match(r"^\s*\d+\s+(Po\d+)\([A-Za-z]+\)\s+\S+\s*(.*)$", line)
        if m:
            current, rest = canonical(m.group(1), P), m.group(2)
        elif current and line[:1].isspace() and "(" in line:
            rest = line
        else:
            current = None
            continue
        for mem in re.findall(r"([A-Za-z][\w/.-]*\d)\([A-Za-z]+\)", rest):
            out[canonical(mem, P)] = current
    return out


def parse_vlan_brief(text: str) -> list[Vlan]:
    if is_cli_error(text):
        return []
    out = []
    for vid, name in re.findall(r"^(\d{1,4})\s+(\S+)\s+(?:active|act/lshut|act/unsup|suspended|sus/lshut)", text or "", re.M):
        v = int(vid)
        if 1 <= v <= 4094 and not (1002 <= v <= 1005):
            out.append(Vlan(vid=v, name=name))
    return out


def build_interfaces(outputs: dict[str, str]) -> tuple[list[Interface], list[Vlan], list[str]]:
    base = parse_interfaces(outputs.get("show interfaces", ""))
    ip = parse_ip_interface(outputs.get("show ip interface", ""))
    sw = parse_switchport(outputs.get("show interfaces switchport", ""))
    lag = parse_etherchannel(outputs.get("show etherchannel summary", ""))
    warnings = []
    if not base:
        warnings.append("show interfaces returned no interfaces")
    ifaces = []
    for name, d in base.items():
        data = {**d, **ip.get(name, {}), **sw.get(name, {})}
        if name in lag:
            data["lag"] = lag[name]
        ifaces.append(new_iface(name, P, **{k: v for k, v in data.items() if v is not None}))
    return ifaces, parse_vlan_brief(outputs.get("show vlan brief", "")), warnings


__all__ = ["COMMANDS", "OPTIONAL", "build_interfaces", "merge_interfaces"]
