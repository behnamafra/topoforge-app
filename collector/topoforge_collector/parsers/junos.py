"""Juniper Junos inventory (SRX standalone and chassis cluster).

Commands: show version, show chassis hardware, show chassis cluster status.
A cluster prints one section per node ("node0:", "node1:"); each node is a member.
"""
from __future__ import annotations

import re

from ..normalize.schema import ChassisMember, DeviceFacts
from .common import is_cli_error

COMMANDS = ("show version", "show chassis hardware", "show chassis cluster status")


def split_nodes(text: str) -> dict[str, str]:
    """'node0:\n----\n...' sections -> {'node0': text}. No sections -> {'': text}."""
    parts = re.split(r"^(node\d+):\s*$", text or "", flags=re.M)
    if len(parts) == 1:
        return {"": text or ""}
    return {parts[i]: parts[i + 1] for i in range(1, len(parts) - 1, 2)}


def parse_show_version(text: str) -> dict:
    out: dict = {}
    m = re.search(r"^Hostname:\s*(\S+)", text or "", re.M)
    if m:
        out["hostname"] = m.group(1)
    m = re.search(r"^Model:\s*(\S+)", text or "", re.M)
    if m:
        out["model"] = m.group(1).upper()
    m = re.search(r"^Junos:\s*(\S+)", text or "", re.M) or re.search(r"JUNOS (?:Software Release|Base OS boot) \[([^\]]+)\]", text or "")
    if m:
        out["os_version"] = m.group(1)
    return out


def parse_chassis(text: str) -> dict | None:
    m = re.search(r"^Chassis\s+(\S+)\s+(.+?)\s*$", text or "", re.M)
    if not m:
        return None
    return {"serial": m.group(1), "model": m.group(2).strip().upper()}


def parse_cluster_status(text: str) -> dict[int, str]:
    """Redundancy group 0 roles -> {0: 'primary', 1: 'secondary'}."""
    if is_cli_error(text):
        return {}
    block = re.split(r"Redundancy group:\s*0\b", text or "", maxsplit=1)
    if len(block) < 2:
        return {}
    rg0 = re.split(r"Redundancy group:\s*\d+", block[1], maxsplit=1)[0]
    return {int(n): role.lower() for n, role in re.findall(r"^\s*node(\d+)\s+\d+\s+(\S+)", rg0, re.M)}


def build_facts(outputs: dict[str, str]) -> tuple[DeviceFacts, list[str]]:
    warnings: list[str] = []
    ver_nodes = split_nodes(outputs.get("show version", ""))
    ver = next(iter(ver_nodes.values()), "")
    v = parse_show_version(ver)
    hw_nodes = split_nodes(outputs.get("show chassis hardware", ""))
    roles = parse_cluster_status(outputs.get("show chassis cluster status", ""))

    chassis = {}
    for node, txt in hw_nodes.items():
        c = parse_chassis(txt)
        if c:
            chassis[int(node[4:]) if node else 0] = c

    members: list[ChassisMember] = []
    if len(chassis) >= 2:
        members = [
            ChassisMember(position=n, serial=c["serial"], model=c["model"], role=roles.get(n))
            for n, c in sorted(chassis.items())
        ]
        main_node = next((n for n, r in roles.items() if r == "primary"), min(chassis))
        main = chassis[main_node]
        down = [f"node{n}" for n, r in roles.items() if r in ("lost", "disabled", "ineligible")]
        if down:
            warnings.append(f"cluster nodes not healthy: {', '.join(down)}")
    else:
        main = next(iter(chassis.values()), None)

    facts = DeviceFacts(
        hostname=v.get("hostname"),
        vendor="Juniper",
        platform="junos",
        model=(main or {}).get("model") or v.get("model"),
        serial=(main or {}).get("serial"),
        os_version=v.get("os_version"),
        members=members,
    )
    return facts, warnings
