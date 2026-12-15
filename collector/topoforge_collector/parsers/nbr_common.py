"""Helpers shared by the Phase 4 neighbour (LLDP/CDP) parsers."""
from __future__ import annotations

import ipaddress
import re

from ..normalize.ifname import canonical
from ..normalize.schema import Neighbor
from .iface_common import mac_norm

_SERIAL_RE = re.compile(r"^(?P<name>[^()]+?)\s*\((?P<serial>[A-Za-z0-9]{6,})\)\s*$")
_IFACE_LIKE = re.compile(r"^[A-Za-z][A-Za-z\-]*\s?\d+([/:.]\d+)*$")


def guess_platform(text: str | None) -> str:
    """Remote platform from CDP platform / LLDP system description (used only to canonicalize names)."""
    t = (text or "").lower()
    if "junos" in t or "juniper" in t:
        return "junos"
    if "nx-os" in t or "nexus" in t or re.search(r"\bn[3579]k\b|\bn\d{4}", t):
        return "nxos"
    if "fortigate" in t or "fortios" in t:
        return "fortios"
    return "ios"


def split_name(raw: str | None) -> tuple[str | None, str | None]:
    """'N9K-CORE-01(FDO21120U8N)' -> ('N9K-CORE-01', 'FDO21120U8N');  'SW1.corp.local' -> ('SW1', None)."""
    s = (raw or "").strip().strip('"')
    if not s:
        return None, None
    serial = None
    m = _SERIAL_RE.match(s)
    if m:
        s, serial = m.group("name").strip(), m.group("serial")
    try:  # an IP address as system name stays as it is
        ipaddress.ip_address(s)
        return s, serial
    except ValueError:
        pass
    if mac_norm(s):  # some phones/APs send only a MAC
        return None, serial
    return s.split(".")[0] or None, serial


def remote_port(port_id: str | None, port_desc: str | None, platform: str) -> str | None:
    """Port id unless it is a MAC / number; then the description if it looks like an interface."""
    pid = (port_id or "").strip()
    desc = (port_desc or "").strip()
    usable = pid and not mac_norm(pid) and not pid.isdigit()
    if usable:
        return canonical(pid, platform)
    if desc and _IFACE_LIKE.match(desc):
        return canonical(desc, platform)
    return None


def first_ipv4(values) -> str | None:
    for v in values or []:
        try:
            ip = ipaddress.ip_address(str(v).strip())
        except ValueError:
            continue
        if ip.version == 4 and not ip.is_unspecified:
            return str(ip)
    return None


def make(protocol: str, local_if: str, local_platform: str, *, name=None, port_id=None, port_desc=None,
         chassis=None, mgmt=None, platform_text=None, caps=None) -> Neighbor | None:
    if not local_if:
        return None
    rname, serial = split_name(name)
    rplat = guess_platform(platform_text)
    nb = Neighbor(
        protocol=protocol,
        local_if=canonical(local_if.strip(), local_platform),
        remote_name=rname,
        remote_if=remote_port(port_id, port_desc, rplat),
        remote_port_desc=(port_desc or "").strip() or None,
        remote_chassis_id=(mac_norm(chassis) or (str(chassis).strip() if chassis else None)) or None,
        remote_serial=serial,
        remote_mgmt_ip=first_ipv4([mgmt] if isinstance(mgmt, str) else mgmt),
        remote_platform=(platform_text or "").strip()[:120] or None,
        remote_caps=[c for c in (caps or []) if c],
    )
    if not (nb.remote_name or nb.remote_chassis_id or nb.remote_mgmt_ip):
        return None
    return nb


def dedupe(items: list[Neighbor]) -> list[Neighbor]:
    """One entry per (local port, remote device, remote port). CDP first: it names Cisco ports exactly."""
    out: dict[tuple, Neighbor] = {}
    for n in sorted(items, key=lambda n: 0 if n.protocol == "cdp" else 1):
        key = (n.local_if.lower(), (n.remote_name or n.remote_chassis_id or "").lower(), (n.remote_if or "").lower())
        if key in out:
            have = out[key]
            for f in ("remote_mgmt_ip", "remote_serial", "remote_chassis_id", "remote_port_desc", "remote_platform"):
                if not getattr(have, f) and getattr(n, f):
                    setattr(have, f, getattr(n, f))
            continue
        out[key] = n
    return list(out.values())
