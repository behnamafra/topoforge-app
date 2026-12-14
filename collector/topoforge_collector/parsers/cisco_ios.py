"""Cisco IOS / IOS-XE inventory (Catalyst 2960G, 3750E, 3850, 9k, ISR).

Commands: show version, show inventory, show switch (stacks; rejected on non-stack models).
"""
from __future__ import annotations

import re

from ..normalize.schema import ChassisMember, DeviceFacts
from .common import clean, is_cli_error, parse_show_inventory, parse_uptime

COMMANDS = ("show version", "show inventory", "show switch")

_STACK_NAME = re.compile(r"^(?:switch\s*)?(\d{1,2})$", re.I)


def parse_show_version(text: str) -> dict:
    t = text or ""
    out: dict = {}
    m = re.search(r"Cisco IOS[ -]XE Software,\s*Version\s+(\S+)", t) or re.search(
        r"Cisco IOS Software.*?Version\s+([^\s,]+)", t
    )
    if m:
        out["os_version"] = m.group(1).rstrip(",")
    m = re.search(r"^(\S+)\s+uptime is\s+(.+)$", t, re.M)
    if m:
        out["hostname"] = m.group(1)
        out["uptime_sec"] = parse_uptime(m.group(2))
    m = re.search(r"^Model [Nn]umber\s*:\s*(\S+)", t, re.M)
    if m:
        out["model"] = m.group(1)
    else:
        m = re.search(r"^[Cc]isco\s+(\S+)\s+\(.*?\)\s+processor", t, re.M)
        if m:
            out["model"] = m.group(1)
    m = re.search(r"^System [Ss]erial [Nn]umber\s*:\s*(\S+)", t, re.M) or re.search(
        r"Processor board ID\s+(\S+)", t
    )
    if m:
        out["serial"] = m.group(1).rstrip(",")
    return out


def parse_show_switch(text: str) -> list[dict]:
    """Stack table -> [{position, role, mac, priority, state, local}]."""
    if is_cli_error(text):
        return []
    rows = []
    for line in (text or "").splitlines():
        m = re.match(
            r"^\s*(\*?)\s*(\d{1,2})\s+(Active|Standby|Member|Master|Provisioned|Removed)\s+([0-9a-f.]+)\s+(\d+)\s+\S+\s+(.+?)\s*$",
            line,
            re.I,
        )
        if m:
            rows.append(
                {
                    "local": m.group(1) == "*",
                    "position": int(m.group(2)),
                    "role": m.group(3).lower(),
                    "mac": m.group(4),
                    "priority": int(m.group(5)),
                    "state": m.group(6).strip(),
                }
            )
    return rows


def build_facts(outputs: dict[str, str]) -> tuple[DeviceFacts, list[str]]:
    """outputs: command -> raw text. Returns (facts, warnings)."""
    warnings: list[str] = []
    ver = parse_show_version(outputs.get("show version", ""))
    inv = [] if is_cli_error(outputs.get("show inventory", "")) else parse_show_inventory(outputs.get("show inventory", ""))
    stack = parse_show_switch(outputs.get("show switch", ""))
    roles = {s["position"]: s["role"] for s in stack}

    chassis = []
    for e in inv:
        m = _STACK_NAME.match(e["name"])
        if m and e["sn"]:
            chassis.append({"position": int(m.group(1)), "model": e["pid"] or e["descr"], "serial": e["sn"]})
    chassis.sort(key=lambda c: c["position"])

    model, serial = None, None
    members: list[ChassisMember] = []
    if len(chassis) >= 2:
        members = [
            ChassisMember(position=c["position"], serial=c["serial"], model=c["model"], role=roles.get(c["position"]))
            for c in chassis
        ]
        active = next((c for c in chassis if roles.get(c["position"]) in ("active", "master")), chassis[0])
        model, serial = active["model"], active["serial"]
        provisioned = [s["position"] for s in stack if s["role"] == "provisioned" or s["state"].lower() == "provisioned"]
        if provisioned:
            warnings.append(f"stack positions provisioned but not present: {', '.join(map(str, provisioned))}")
    elif len(chassis) == 1:
        model, serial = chassis[0]["model"], chassis[0]["serial"]
    else:
        top = next((e for e in inv if e["name"].lower() in ("chassis", "")), inv[0] if inv else None)
        if top:
            model, serial = clean(top["pid"]) or clean(top["descr"]), clean(top["sn"])
    if not inv and outputs.get("show inventory") is not None:
        warnings.append("show inventory returned nothing usable; model/serial taken from show version")

    facts = DeviceFacts(
        hostname=ver.get("hostname"),
        vendor="Cisco",
        platform="ios",
        model=model or ver.get("model"),
        serial=serial or ver.get("serial"),
        os_version=ver.get("os_version"),
        uptime_sec=ver.get("uptime_sec"),
        members=members,
    )
    return facts, warnings
