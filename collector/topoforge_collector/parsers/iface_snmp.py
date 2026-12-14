"""Interfaces from standard MIBs - fallback for every device and filler for Junos MAC/MTU/speed.

IF-MIB ifTable/ifXTable, RFC1213 ipAddrTable (IPv4), IEEE8023-LAG-MIB (LAG membership).
"""
from __future__ import annotations

from ..normalize.schema import Interface
from .iface_common import cidr, mac_norm, new_iface

IF = "1.3.6.1.2.1.2.2.1"        # 2 descr 3 type 4 mtu 6 phys 7 admin 8 oper
IFX = "1.3.6.1.2.1.31.1.1.1"    # 1 name 15 highspeed 18 alias
IPAD = "1.3.6.1.2.1.4.20.1"     # 1 addr 2 ifindex 3 mask
LAG = "1.2.840.10006.300.43.1.2.1.1.13"  # dot3adAggPortAttachedAggID: member ifIndex -> agg ifIndex
ROOTS = [f"{IF}.{c}" for c in (2, 3, 4, 6, 7, 8)] + [f"{IFX}.{c}" for c in (1, 15, 18)] + [f"{IPAD}.{c}" for c in (2, 3)] + [LAG]
TYPES = {6: "physical", 117: "physical", 62: "physical", 161: "lag", 53: "virtual", 135: "virtual", 136: "virtual", 24: "virtual", 131: "virtual"}
SKIP_TYPES = {1, 33}  # other, rs232 (stack ports, consoles, null)


def _col(vb: dict, root: str) -> dict[str, str]:
    p = root + "."
    return {k[len(p):]: v for k, v in vb.items() if k.lstrip(".").startswith(p)}


def build_interfaces(varbinds: dict[str, str], platform: str | None) -> list[Interface]:
    vb = {k.lstrip("."): v for k, v in varbinds.items()}
    col = lambda root: _col(vb, root)  # noqa: E731
    descr, typ, mtu, phys, admin, oper = (col(f"{IF}.{c}") for c in (2, 3, 4, 6, 7, 8))
    name, speed, alias = (col(f"{IFX}.{c}") for c in (1, 15, 18))
    ip_if, ip_mask = col(f"{IPAD}.2"), col(f"{IPAD}.3")
    lag = col(LAG)
    names = {i: (name.get(i) or descr.get(i) or "").strip() for i in set(descr) | set(name)}
    ips: dict[str, list[str]] = {}
    for addr, idx in ip_if.items():
        c = cidr(addr, ip_mask.get(addr, ""))
        if c:
            ips.setdefault(str(idx), []).append(c)
    out = []
    for idx, nm in sorted(names.items(), key=lambda x: int(x[0]) if x[0].isdigit() else 0):
        t = int(typ.get(idx, 0) or 0)
        if not nm or t in SKIP_TYPES or nm.lower().startswith(("null", "stackport", "stacksub", "unrouted")):
            continue
        d = {
            "kind": TYPES.get(t),
            "description": alias.get(idx) or None,
            "admin_enabled": None if idx not in admin else str(admin[idx]) == "1",
            "oper_up": None if idx not in oper else str(oper[idx]) == "1",
            "mtu": int(mtu[idx]) if str(mtu.get(idx, "")).isdigit() and int(mtu[idx]) > 0 else None,
            "speed_mbps": int(speed[idx]) if str(speed.get(idx, "")).isdigit() and int(speed[idx]) > 0 else None,
            "mac": mac_norm(phys.get(idx)),
            "ipv4": ips.get(idx, []),
        }
        agg = lag.get(idx)
        if agg and str(agg) not in ("0", idx) and names.get(str(agg)):
            d["lag"] = names[str(agg)]
        out.append(new_iface(nm, platform or "", **{k: v for k, v in d.items() if v not in (None, [])}))
    for i in out:  # LAG names must be canonical too
        if i.lag:
            i.lag = new_iface(i.lag, platform or "").name
    return out
