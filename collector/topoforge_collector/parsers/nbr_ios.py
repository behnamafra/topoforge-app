"""IOS / IOS-XE neighbours: `show cdp neighbors detail` and `show lldp neighbors detail`.

Both are optional: CDP or LLDP may be disabled ("% CDP is not enabled", "% LLDP is not enabled").
"""
from __future__ import annotations

import re

from .nbr_common import dedupe, make

COMMANDS = ("show cdp neighbors detail", "show lldp neighbors detail")
OPTIONAL = set(COMMANDS)


def parse_cdp(text: str, platform: str = "ios"):
    out = []
    for block in re.split(r"^-{5,}\s*$", text or "", flags=re.M):
        dev = re.search(r"^Device ID:\s*(.+?)\s*$", block, re.M)
        intf = re.search(r"^Interface:\s*([^,]+),\s*Port ID \(outgoing port\):\s*(.+?)\s*$", block, re.M)
        if not dev or not intf:
            continue
        plat = re.search(r"^Platform:\s*([^,]+),\s*Capabilities:\s*(.*?)\s*$", block, re.M)
        ips = re.findall(r"IP(?:v4)? address:\s*([\d.]+)", block)
        nb = make("cdp", intf.group(1), platform, name=dev.group(1), port_id=intf.group(2),
                  mgmt=ips, platform_text=plat.group(1) if plat else None,
                  caps=(plat.group(2).split() if plat else []))
        if nb:
            out.append(nb)
    return out


def parse_lldp(text: str, platform: str = "ios"):
    out = []
    for block in re.split(r"^-{5,}\s*$", text or "", flags=re.M):
        local = re.search(r"^Local Int(?:f|erface):\s*(\S+)", block, re.M)
        if not local:
            continue
        g = lambda rx: (m.group(1).strip() if (m := re.search(rx, block, re.M)) else None)  # noqa: E731
        sys_desc = re.search(r"^System Description:\s*\n(.+?)\n\s*\n", block, re.M | re.S)
        mgmt = re.findall(r"^\s*IP(?:v4)?:\s*([\d.]+)", block, re.M)
        caps = g(r"^Enabled Capabilities:\s*(.+)$")
        nb = make("lldp", local.group(1), platform, name=g(r"^System Name:\s*(.+)$"),
                  port_id=g(r"^Port id:\s*(.+)$"), port_desc=g(r"^Port Description:\s*(.+)$"),
                  chassis=g(r"^Chassis id:\s*(.+)$"), mgmt=mgmt,
                  platform_text=sys_desc.group(1).strip() if sys_desc else None,
                  caps=[c.strip() for c in (caps or "").split(",") if c.strip() and caps.lower() != "not advertised"])
        if nb:
            out.append(nb)
    return out


def build_neighbors(outputs: dict[str, str], platform: str = "ios"):
    items = parse_cdp(outputs.get("show cdp neighbors detail", ""), platform)
    items += parse_lldp(outputs.get("show lldp neighbors detail", ""), platform)
    return dedupe(items), []
