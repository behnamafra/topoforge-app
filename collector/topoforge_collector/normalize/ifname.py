"""Interface name normalization.

Every name the collector emits goes through canonical(): the backend never normalizes again,
so CLI short forms (Gi1/0/1), SNMP ifDescr and LLDP/CDP remote port names all land on the
same string NetBox uses (devicetype-library naming).

Platform matters:
  IOS / IOS-XE : Port-channel1, Vlan10, Loopback0, GigabitEthernet1/0/1 ...
  NX-OS        : port-channel1, Vlan10, loopback0, Ethernet1/1, mgmt0
  Junos        : ge-0/0/0, xe-0/0/1, ae0, irb.10, lo0  (already canonical)
  FortiOS      : port1, wan1, mgmt, internal1          (already canonical)
"""
from __future__ import annotations

import re

# Cisco long names (IOS / IOS-XE). Order is irrelevant: lookups are exact on the alias.
_CISCO_ALIASES = {
    "FastEthernet": ["fa", "fas", "fast", "fastethernet"],
    "GigabitEthernet": ["gi", "gig", "gige", "gigabitethernet"],
    "TwoGigabitEthernet": ["tw", "two", "twogig", "twogigabitethernet"],
    "FiveGigabitEthernet": ["fi", "fiv", "fivegig", "fivegigabitethernet"],
    "TenGigabitEthernet": ["te", "ten", "tengig", "tengige", "tengigabitethernet"],
    "TwentyFiveGigE": ["twe", "twentyfivegige", "twentyfivegigabitethernet"],
    "FortyGigabitEthernet": ["fo", "for", "forty", "fortygig", "fortygige", "fortygigabitethernet"],
    "HundredGigE": ["hu", "hun", "hundredgige", "hundredgigabitethernet"],
    "AppGigabitEthernet": ["ap", "app", "appgigabitethernet"],
    "Port-channel": ["po", "port-channel", "portchannel", "port-chan"],
    "Vlan": ["vl", "vlan"],
    "Loopback": ["lo", "loopback"],
    "Tunnel": ["tu", "tun", "tunnel"],
    "Null": ["nu", "null"],
    "BDI": ["bdi"],
    "Ethernet": ["e", "et", "eth", "ethernet"],
    "mgmt": ["mgmt"],
}

# NX-OS spells some of them differently
_NXOS_OVERRIDES = {
    "Port-channel": "port-channel",
    "Loopback": "loopback",
}

_ALIAS_TO_CANONICAL = {alias: canon for canon, aliases in _CISCO_ALIASES.items() for alias in aliases}

_SPLIT_RE = re.compile(r"^([A-Za-z][A-Za-z\-]*?)\s*(\d.*)$")

_PASSTHROUGH_PLATFORMS = {"junos", "fortios"}

_LAG_RE = re.compile(r"^(port-channel\d|ae\d|reth\d|bond\d|agg\d)", re.I)
_VIRTUAL_RE = re.compile(r"^(vlan\d|loopback\d|lo\d|tunnel\d|null\d|irb|bdi\d|nve\d|st0|ssl\.|vme|em\d)", re.I)


def canonical(name: str, platform: str | None = None) -> str:
    """Return the canonical interface name for the given platform."""
    if not name:
        return name
    raw = name.strip()
    plat = (platform or "").lower()
    if plat in _PASSTHROUGH_PLATFORMS:
        return raw

    m = _SPLIT_RE.match(raw)
    if not m:
        # e.g. "mgmt0" handled below, otherwise unknown -> unchanged
        return "mgmt0" if raw.lower() == "mgmt0" else raw
    prefix, rest = m.group(1), m.group(2)
    canon = _ALIAS_TO_CANONICAL.get(prefix.lower())
    if not canon:
        return raw
    if plat == "nxos":
        canon = _NXOS_OVERRIDES.get(canon, canon)
    return f"{canon}{rest}"


def short(name: str) -> str:
    """Compact display form: GigabitEthernet1/0/1 -> Gi1/0/1 (for labels only, never for matching)."""
    m = _SPLIT_RE.match(name or "")
    if not m:
        return name
    prefix, rest = m.group(1), m.group(2)
    canon = _ALIAS_TO_CANONICAL.get(prefix.lower())
    if not canon:
        return name
    abbrev = {"Port-channel": "Po", "TwentyFiveGigE": "Twe", "Ethernet": "Eth", "mgmt": "mgmt"}.get(canon)
    return f"{abbrev or canon[:2]}{rest}"


def kind_of(name: str) -> str:
    """physical | virtual | lag | other  (subinterfaces like Gi1/0/1.100 are virtual)."""
    if not name:
        return "other"
    if _LAG_RE.match(name):
        return "lag" if "." not in name else "virtual"
    if _VIRTUAL_RE.match(name) or "." in name:
        return "virtual"
    return "physical"


def same_interface(a: str, b: str, platform: str | None = None) -> bool:
    return canonical(a, platform).lower() == canonical(b, platform).lower()
