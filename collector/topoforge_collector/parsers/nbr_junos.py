"""Junos neighbours: `show lldp neighbors | display json` (summary; Junos has no CDP).

The summary has local port, chassis id, remote port and system name. It has no management
address, so the backend matches Junos neighbours by name (or chassis MAC when NetBox knows it).
Chassis clusters nest the table per node: find() walks the whole document.
"""
from __future__ import annotations

import re

from .iface_junos import find, load, val
from .nbr_common import dedupe, make

COMMANDS = ("show lldp neighbors | display json",)
OPTIONAL = set(COMMANDS)


def build_neighbors(outputs: dict[str, str], platform: str = "junos"):
    doc = load(outputs.get("show lldp neighbors | display json", ""))
    items = []
    for n in find(doc, "lldp-neighbor-information"):
        local = val(n, "lldp-local-port-id") or val(n, "lldp-local-interface") or ""
        local = re.sub(r"\.0$", "", local)  # EX (non-ELS) reports ge-0/0/0.0
        nb = make("lldp", local, platform, name=val(n, "lldp-remote-system-name"),
                  port_id=val(n, "lldp-remote-port-id"), port_desc=val(n, "lldp-remote-port-description"),
                  chassis=val(n, "lldp-remote-chassis-id"),
                  platform_text=val(n, "lldp-remote-system-description"))
        if nb:
            items.append(nb)
    return dedupe(items), []
