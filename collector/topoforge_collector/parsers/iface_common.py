"""Helpers shared by the Phase 3 interface parsers."""
from __future__ import annotations

import ipaddress
import re

from ..normalize.ifname import canonical, kind_of
from ..normalize.schema import Interface


def mac_norm(value) -> str | None:
    """'0011.2233.4455' | '00:11:22:33:44:55' | '0x001122334455' | '00 11 22 ...' -> 'AA:BB:CC:DD:EE:FF'."""
    if value is None:
        return None
    s = str(value).strip()
    if s.lower().startswith("0x"):
        s = s[2:]
    hexs = re.sub(r"[^0-9a-fA-F]", "", s)
    if len(hexs) != 12 or hexs == "000000000000":
        return None
    return ":".join(hexs[i : i + 2] for i in range(0, 12, 2)).upper()


def vlan_list(text: str | None, limit: int = 4094) -> tuple[list[int], bool]:
    """'1-3,10,20-22' -> ([1,2,3,10,20,21,22], all?)  'ALL' / '1-4094' -> ([], True)."""
    t = (text or "").strip().lower().replace(" ", "")
    if not t or t in ("none",):
        return [], False
    if t in ("all", "1-4094", "1-4095", "1-4093"):
        return [], True
    out: set[int] = set()
    for part in t.split(","):
        m = re.fullmatch(r"(\d+)(?:-(\d+))?", part)
        if not m:
            continue
        a, b = int(m.group(1)), int(m.group(2) or m.group(1))
        for v in range(a, min(b, limit) + 1):
            if 1 <= v <= 4094:
                out.add(v)
    return sorted(out), False


def cidr(address: str, mask_or_len) -> str | None:
    """('10.0.0.1', '255.255.255.0' | '24' | 24) -> '10.0.0.1/24'."""
    try:
        ml = str(mask_or_len).strip()
        if "." in ml:
            ml = str(ipaddress.IPv4Network(f"0.0.0.0/{ml}").prefixlen)
        iface = ipaddress.ip_interface(f"{address.strip()}/{ml}")
        return str(iface) if not iface.ip.is_unspecified else None
    except (ValueError, AttributeError):
        return None


def new_iface(name: str, platform: str, **kw) -> Interface:
    canon = canonical(name, platform)
    return Interface(name=canon, kind=kw.pop("kind", None) or kind_of(canon), **kw)


def merge_interfaces(primary: list[Interface], extra: list[Interface]) -> list[Interface]:
    """Primary list is authoritative; extra (SNMP) only fills empty fields of the same names."""
    if not primary:
        return extra
    by = {i.name.lower(): i for i in extra}
    out = []
    for i in primary:
        e = by.get(i.name.lower())
        if e:
            data = i.model_dump()
            for k, v in e.model_dump().items():
                if data.get(k) in (None, "", []) and v not in (None, "", []):
                    data[k] = v
            i = Interface(**data)
        out.append(i)
    return out
