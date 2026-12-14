"""Cisco NX-OS inventory (Nexus 9k/7k/5k/3k, with FEX).

Commands: show version, show inventory, show fex (rejected when feature fex is off).
Each FEX is reported as a member with role "fex": it is a separate box with its own serial.
"""
from __future__ import annotations

import re

from ..normalize.schema import ChassisMember, DeviceFacts
from .common import is_cli_error, parse_show_inventory, parse_uptime

COMMANDS = ("show version", "show inventory", "show fex")


def parse_show_version(text: str) -> dict:
    t = text or ""
    out: dict = {}
    for key in ("NXOS", "system", "kickstart"):
        m = re.search(rf"^\s*{key}:\s+version\s+(\S+)", t, re.M | re.I)
        if m:
            out["os_version"] = m.group(1)
            break
    m = re.search(r"Device name:\s*(\S+)", t)
    if m:
        out["hostname"] = m.group(1)
    m = re.search(r"^\s*cisco\s+(.+?)\s+[Cc]hassis", t, re.M)
    if m:
        out["chassis_descr"] = m.group(1).strip()
    m = re.search(r"Processor [Bb]oard ID\s+(\S+)", t)
    if m:
        out["serial"] = m.group(1)
    m = re.search(r"Kernel uptime is\s+(.+)$", t, re.M)
    if m:
        out["uptime_sec"] = parse_uptime(m.group(1))
    return out


def parse_show_fex(text: str) -> list[dict]:
    if is_cli_error(text):
        return []
    rows = []
    for line in (text or "").splitlines():
        tok = line.split()
        if len(tok) >= 5 and tok[0].isdigit():
            rows.append({"number": int(tok[0]), "state": tok[-3], "model": tok[-2], "serial": tok[-1]})
    return rows


def build_facts(outputs: dict[str, str]) -> tuple[DeviceFacts, list[str]]:
    warnings: list[str] = []
    ver = parse_show_version(outputs.get("show version", ""))
    inv_text = outputs.get("show inventory", "")
    inv = [] if is_cli_error(inv_text) else parse_show_inventory(inv_text)
    fex = parse_show_fex(outputs.get("show fex", ""))

    chassis = next((e for e in inv if e["name"].lower() == "chassis"), None)
    model = chassis["pid"] if chassis and chassis["pid"] else None
    serial = chassis["sn"] if chassis and chassis["sn"] else ver.get("serial")

    if not fex:  # fall back to inventory "FEX 101 CHASSIS"
        for e in inv:
            m = re.match(r"^FEX\s*(\d+)\s+CHASSIS$", e["name"], re.I)
            if m and e["sn"]:
                fex.append({"number": int(m.group(1)), "state": "", "model": e["pid"], "serial": e["sn"]})
    members = [
        ChassisMember(position=f["number"], serial=f["serial"], model=f["model"] or None, role="fex")
        for f in sorted(fex, key=lambda f: f["number"])
        if f["serial"] and f["serial"] != "--"
    ]
    offline = [str(f["number"]) for f in fex if f["state"] and f["state"].lower() not in ("online", "")]
    if offline:
        warnings.append(f"FEX not online: {', '.join(offline)}")

    facts = DeviceFacts(
        hostname=ver.get("hostname"),
        vendor="Cisco",
        platform="nxos",
        model=model,
        serial=serial,
        os_version=ver.get("os_version"),
        uptime_sec=ver.get("uptime_sec"),
        members=members,
    )
    return facts, warnings
