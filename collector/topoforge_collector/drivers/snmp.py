"""SNMP driver (v2c / v3) - works on every device in the fleet and is the cheapest transport.

Uses numeric OIDs only (no MIB loading), so it works offline and fast.
"""
from __future__ import annotations

import asyncio
import re
from typing import Any

from pysnmp.hlapi.v3arch.asyncio import (
    CommunityData,
    ContextData,
    ObjectIdentity,
    ObjectType,
    SnmpEngine,
    UdpTransportTarget,
    UsmUserData,
    bulk_walk_cmd,
    get_cmd,
    usmAesCfb128Protocol,
    usmAesCfb192Protocol,
    usmAesCfb256Protocol,
    usmDESPrivProtocol,
    usmHMAC128SHA224AuthProtocol,
    usmHMAC192SHA256AuthProtocol,
    usmHMAC256SHA384AuthProtocol,
    usmHMAC384SHA512AuthProtocol,
    usmHMACMD5AuthProtocol,
    usmHMACSHAAuthProtocol,
    usmNoAuthProtocol,
    usmNoPrivProtocol,
)

from ..normalize.schema import DeviceFacts
from ..parsers import entity_mib, iface_snmp, nbr_snmp
from .base import Driver, DriverError, ProbeResult

WALK_MAX_ROWS = 5000  # per column; a Nexus with many FEX has a few thousand entities

OID_SYS_DESCR = "1.3.6.1.2.1.1.1.0"
OID_SYS_OBJECT_ID = "1.3.6.1.2.1.1.2.0"
OID_SYS_UPTIME = "1.3.6.1.2.1.1.3.0"
OID_SYS_NAME = "1.3.6.1.2.1.1.5.0"

_AUTH = {
    "none": usmNoAuthProtocol,
    "md5": usmHMACMD5AuthProtocol,
    "sha": usmHMACSHAAuthProtocol,
    "sha224": usmHMAC128SHA224AuthProtocol,
    "sha256": usmHMAC192SHA256AuthProtocol,
    "sha384": usmHMAC256SHA384AuthProtocol,
    "sha512": usmHMAC384SHA512AuthProtocol,
}
_PRIV = {
    "none": usmNoPrivProtocol,
    "des": usmDESPrivProtocol,
    "aes": usmAesCfb128Protocol,
    "aes128": usmAesCfb128Protocol,
    "aes192": usmAesCfb192Protocol,
    "aes256": usmAesCfb256Protocol,
}

# Enterprise OID prefixes -> (vendor, platform)
_ENTERPRISES = {
    "1.3.6.1.4.1.9.": ("Cisco", None),  # refined from sysDescr (ios vs nxos)
    "1.3.6.1.4.1.2636.": ("Juniper", "junos"),
    "1.3.6.1.4.1.12356.": ("Fortinet", "fortios"),
}


def identify(sys_descr: str, sys_object_id: str) -> dict[str, Any]:
    """Best-effort vendor / platform / version from sysDescr + sysObjectID."""
    vendor, platform = None, None
    for prefix, (v, p) in _ENTERPRISES.items():
        if sys_object_id.startswith(prefix):
            vendor, platform = v, p
    d = sys_descr or ""
    if "NX-OS" in d:
        vendor, platform = "Cisco", "nxos"
    elif "Cisco IOS" in d or "IOS-XE" in d or "IOSXE" in d:
        vendor, platform = "Cisco", "ios"
    elif "JUNOS" in d.upper() or "Juniper" in d:
        vendor, platform = "Juniper", "junos"
    elif "FortiGate" in d or "Fortinet" in d:
        vendor, platform = "Fortinet", "fortios"

    version = None
    m = re.search(r"Version\s+([0-9][^\s,]*)", d) or re.search(r"JUNOS\s+([0-9][^\s,\]]*)", d, re.I)
    if m:
        version = m.group(1).rstrip(",")
    return {"vendor": vendor, "platform": platform, "os_version": version}


class SnmpDriver(Driver):
    name = "snmp"
    transport = "snmp"

    def _auth_data(self):
        c = self.credential
        if c.kind == "snmp_v2c":
            community = c.secret.get("community")
            if not community:
                raise DriverError("SNMP v2c credential has no community")
            return CommunityData(community, mpModel=1)
        if c.kind == "snmp_v3":
            p = c.params
            auth = _AUTH.get(str(p.get("auth_protocol", "sha")).lower())
            priv = _PRIV.get(str(p.get("priv_protocol", "aes")).lower())
            if auth is None or priv is None:
                raise DriverError("Unsupported SNMPv3 auth/priv protocol")
            return UsmUserData(
                c.username,
                authKey=c.secret.get("auth_key") or None,
                privKey=c.secret.get("priv_key") or None,
                authProtocol=auth,
                privProtocol=priv,
            )
        raise DriverError(f"Credential kind {c.kind!r} is not an SNMP credential")

    async def _get(self, oids: list[str]) -> dict[str, Any]:
        engine = SnmpEngine()
        try:
            port = int(self.credential.params.get("port", 161))
            transport = await UdpTransportTarget.create((self.host, port), timeout=min(self.timeout, 5), retries=1)
            err_ind, err_stat, err_idx, var_binds = await get_cmd(
                engine, self._auth_data(), transport, ContextData(), *[ObjectType(ObjectIdentity(o)) for o in oids]
            )
        finally:
            engine.close_dispatcher()
        if err_ind:
            raise DriverError(f"SNMP: {err_ind}")
        if err_stat:
            raise DriverError(f"SNMP error: {err_stat.prettyPrint()}")
        out = {}
        for name, val in var_binds:
            cls = val.__class__.__name__
            if cls in ("NoSuchObject", "NoSuchInstance", "EndOfMibView"):
                continue
            out[str(name)] = val
        return out

    def get(self, oids: list[str]) -> dict[str, Any]:
        return asyncio.run(self._get(oids))

    async def _walk(self, roots: list[str]) -> dict[str, str]:
        """GETBULK walk of each root (subtree only). Returns {oid: value-as-text}."""
        engine = SnmpEngine()
        out: dict[str, str] = {}
        try:
            port = int(self.credential.params.get("port", 161))
            transport = await UdpTransportTarget.create((self.host, port), timeout=min(self.timeout, 5), retries=1)
            auth = self._auth_data()
            for root in roots:
                count = 0
                async for err_ind, err_stat, _idx, var_binds in bulk_walk_cmd(
                    engine, auth, transport, ContextData(), 0, 25, ObjectType(ObjectIdentity(root)), lexicographicMode=False
                ):
                    if err_ind:
                        raise DriverError(f"SNMP walk: {err_ind}")
                    if err_stat:
                        break  # e.g. noSuchName on v1-only agents: treat as empty
                    for name, val in var_binds:
                        if val.__class__.__name__ in ("NoSuchObject", "NoSuchInstance", "EndOfMibView"):
                            continue
                        out[str(name)] = val.prettyPrint() if hasattr(val, "prettyPrint") else str(val)
                        count += 1
                    if count >= WALK_MAX_ROWS:
                        break
        finally:
            engine.close_dispatcher()
        return out

    def walk(self, roots: list[str]) -> dict[str, str]:
        return asyncio.run(self._walk(roots))

    def probe(self) -> ProbeResult:
        vals = self.get([OID_SYS_NAME, OID_SYS_DESCR, OID_SYS_OBJECT_ID, OID_SYS_UPTIME])
        sys_name = str(vals.get(OID_SYS_NAME, "") or "").strip() or None
        sys_descr = str(vals.get(OID_SYS_DESCR, "") or "")
        sys_oid = str(vals.get(OID_SYS_OBJECT_ID, "") or "")
        uptime = vals.get(OID_SYS_UPTIME)
        ident = identify(sys_descr, sys_oid)
        device = DeviceFacts(
            hostname=sys_name.split(".")[0] if sys_name else None,  # drop domain suffix
            vendor=ident["vendor"],
            platform=ident["platform"],
            os_version=ident["os_version"],
            sys_object_id=sys_oid or None,
            uptime_sec=int(int(uptime) / 100) if uptime is not None else None,
        )
        return ProbeResult(device=device, transport="snmp", driver=self.name)

    def facts(self) -> ProbeResult:
        base = self.probe().device
        warnings: list[str] = []
        cols = [f"{entity_mib.ENT_PHYSICAL}.{c}" for c in entity_mib.COLUMNS]
        try:
            rows = entity_mib.rows_from_varbinds(self.walk(cols))
        except DriverError as e:
            rows = {}
            warnings.append(f"ENTITY-MIB: {e}")
        ent = entity_mib.build_facts(rows)
        if not rows:
            warnings.append("ENTITY-MIB is empty or not in the SNMP view; model/serial need SSH or API")
        data = base.model_dump()
        for k, v in ent.model_dump().items():
            if v not in (None, "", []) and k in ("model", "serial", "members"):
                data[k] = v
            elif v not in (None, "", []) and not data.get(k):
                data[k] = v
        interfaces = []
        try:
            interfaces = iface_snmp.build_interfaces(self.walk(iface_snmp.ROOTS), data.get("platform"))
        except DriverError as e:
            warnings.append(f"IF-MIB: {e}")
        neighbors = []
        try:  # Phase 4: LLDP-MIB / CDP-MIB; an agent without them simply returns nothing
            neighbors = nbr_snmp.build_neighbors(self.walk(nbr_snmp.ROOTS), data.get("platform"))
        except DriverError as e:
            warnings.append(f"LLDP/CDP-MIB: {e}")
        return ProbeResult(device=DeviceFacts(**data), transport="snmp", driver=self.name, warnings=warnings,
                           interfaces=interfaces, neighbors=neighbors)
