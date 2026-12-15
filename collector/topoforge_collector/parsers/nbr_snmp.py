"""Neighbours from LLDP-MIB and CISCO-CDP-MIB - fallback when there is no SSH/API.

LLDP-MIB  lldpRemTable    1.0.8802.1.1.2.1.4.1.1  index timeMark.localPortNum.remIndex
                          .5 chassisId  .7 portId  .8 portDesc  .9 sysName  .10 sysDesc
          lldpLocPortTable 1.0.8802.1.1.2.1.3.7.1  index localPortNum  .3 portId  .4 portDesc
          lldpRemManAddrTable 1.0.8802.1.1.2.1.4.2.1.3 index ...remIndex.addrSubtype.len.addr...
CDP-MIB   cdpCacheTable   1.3.6.1.4.1.9.9.23.1.2.1.1 index ifIndex.deviceIndex
                          .4 address  .6 deviceId  .7 devicePort  .8 platform
Local CDP ports come from IF-MIB ifName (walked for interfaces anyway).
"""
from __future__ import annotations

from .iface_snmp import IFX, _col
from .nbr_common import dedupe, make

LLDP_REM = "1.0.8802.1.1.2.1.4.1.1"
LLDP_LOC = "1.0.8802.1.1.2.1.3.7.1"
LLDP_MAN = "1.0.8802.1.1.2.1.4.2.1.3"
CDP = "1.3.6.1.4.1.9.9.23.1.2.1.1"
ROOTS = [f"{LLDP_REM}.{c}" for c in (5, 7, 8, 9, 10)] + [f"{LLDP_LOC}.{c}" for c in (3, 4)] + [LLDP_MAN] + \
        [f"{CDP}.{c}" for c in (4, 6, 7, 8)] + [f"{IFX}.1"]


def _text(v) -> str:
    """pysnmp prettyPrint gives '0x...' for non-printable octets."""
    s = str(v or "").strip()
    if s.startswith("0x") and len(s) > 2:
        try:
            b = bytes.fromhex(s[2:])
            if all(32 <= c < 127 for c in b):
                return b.decode()
        except ValueError:
            pass
    return s


def _ipv4_from_hex(v) -> str | None:
    s = str(v or "")
    if s.startswith("0x") and len(s) == 10:
        b = bytes.fromhex(s[2:])
        return ".".join(str(x) for x in b)
    return None


def build_neighbors(varbinds: dict[str, str], platform: str | None) -> list:
    vb = {k.lstrip("."): v for k, v in varbinds.items()}
    col = lambda root: _col(vb, root)  # noqa: E731
    plat = platform or "ios"
    items = []
    # LLDP
    chassis, pid, pdesc, sname, sdesc = (col(f"{LLDP_REM}.{c}") for c in (5, 7, 8, 9, 10))
    loc_id, loc_desc = col(f"{LLDP_LOC}.3"), col(f"{LLDP_LOC}.4")
    mgmt: dict[str, str] = {}
    for idx in col(LLDP_MAN):
        parts = idx.split(".")
        # timeMark.localPort.remIndex.subtype(1=ipv4).len(4).a.b.c.d
        if len(parts) >= 9 and parts[3] == "1" and parts[4] == "4":
            mgmt.setdefault(".".join(parts[:3]), ".".join(parts[5:9]))
    for idx in set(sname) | set(pid):
        parts = idx.split(".")
        if len(parts) < 3:
            continue
        lport = parts[1]
        local = _text(loc_id.get(lport)) or _text(loc_desc.get(lport))
        nb = make("lldp", local, plat, name=_text(sname.get(idx)), port_id=_text(pid.get(idx)),
                  port_desc=_text(pdesc.get(idx)), chassis=chassis.get(idx), mgmt=[mgmt.get(idx)] if mgmt.get(idx) else [],
                  platform_text=_text(sdesc.get(idx)))
        if nb:
            items.append(nb)
    # CDP
    ifname = col(f"{IFX}.1")
    addr, dev, dport, dplat = (col(f"{CDP}.{c}") for c in (4, 6, 7, 8))
    for idx in dev:
        ifindex = idx.split(".")[0]
        nb = make("cdp", _text(ifname.get(ifindex)), plat, name=_text(dev.get(idx)), port_id=_text(dport.get(idx)),
                  mgmt=[_ipv4_from_hex(addr.get(idx))] if _ipv4_from_hex(addr.get(idx)) else [],
                  platform_text=_text(dplat.get(idx)))
        if nb:
            items.append(nb)
    return dedupe(items)
