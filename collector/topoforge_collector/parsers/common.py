"""Helpers shared by the inventory parsers."""
from __future__ import annotations

import re

_UNITS = {
    "year": 365 * 86400,
    "week": 7 * 86400,
    "day": 86400,
    "hour": 3600,
    "minute": 60,
    "second": 1,
}

INVALID_MARKERS = (
    "% invalid input",
    "% incomplete command",
    "% ambiguous command",
    "invalid command",
    "syntax error",
    "unknown command",
    "error: chassis cluster is not enabled",
    "is not supported",
)


def is_cli_error(output: str) -> bool:
    """True when a command was rejected (unsupported on this model / not configured)."""
    low = (output or "").strip().lower()
    return not low or any(m in low for m in INVALID_MARKERS)


def parse_uptime(text: str) -> int | None:
    """'2 years, 14 weeks, 3 days, 5 hours, 12 minutes' or '120 day(s), 3 hour(s)' -> seconds."""
    total = 0
    found = False
    for num, unit in re.findall(r"(\d+)\s+(year|week|day|hour|minute|second)", text or "", re.I):
        total += int(num) * _UNITS[unit.lower()]
        found = True
    return total if found else None


INVENTORY_RE = re.compile(
    r'NAME:\s*"(?P<name>[^"]*)"\s*,\s*DESCR:\s*"(?P<descr>[^"]*)"\s*[\r\n]+\s*'
    r"PID:\s*(?P<pid>[^,]*?)\s*,\s*VID:\s*(?P<vid>[^,]*?)\s*,\s*SN:\s*(?P<sn>\S*)",
    re.I,
)


def parse_show_inventory(text: str) -> list[dict]:
    """Cisco IOS / IOS-XE / NX-OS `show inventory` -> [{name, descr, pid, vid, sn}]."""
    out = []
    for m in INVENTORY_RE.finditer(text or ""):
        out.append({k: (m.group(k) or "").strip() for k in ("name", "descr", "pid", "vid", "sn")})
    return out


def clean(value: str | None) -> str | None:
    v = (value or "").strip().strip(",").strip()
    return v or None
