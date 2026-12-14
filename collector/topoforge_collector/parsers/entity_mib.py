"""ENTITY-MIB (RFC 6933) chassis inventory - works on every SNMP device in the fleet.

Only these columns of entPhysicalTable (1.3.6.1.2.1.47.1.1.1.1) are walked:
  .4 ContainedIn  .5 Class  .7 Name  .10 SoftwareRev  .11 SerialNum  .13 ModelName
"""
from __future__ import annotations

import re

from ..normalize.schema import ChassisMember, DeviceFacts

ENT_PHYSICAL = "1.3.6.1.2.1.47.1.1.1.1"
COLUMNS = {4: "contained_in", 5: "class", 7: "name", 10: "sw_rev", 11: "serial", 13: "model"}
CLASS_CHASSIS = 3


def rows_from_varbinds(varbinds: dict[str, str]) -> dict[int, dict]:
    """{'1.3.6.1.2.1.47.1.1.1.1.11.1001': 'FOC...'} -> {1001: {'serial': 'FOC...'}}."""
    rows: dict[int, dict] = {}
    prefix = ENT_PHYSICAL + "."
    for oid, value in varbinds.items():
        oid = oid.lstrip(".")
        if not oid.startswith(prefix):
            continue
        col, _, idx = oid[len(prefix):].partition(".")
        if not idx.isdigit() or int(col) not in COLUMNS:
            continue
        rows.setdefault(int(idx), {})[COLUMNS[int(col)]] = str(value).strip()
    return rows


def build_facts(rows: dict[int, dict]) -> DeviceFacts:
    chassis = [
        (idx, r)
        for idx, r in sorted(rows.items())
        if str(r.get("class", "")) == str(CLASS_CHASSIS) and r.get("serial")
    ]
    fex = [(i, r) for i, r in chassis if "fex" in r.get("name", "").lower()]
    boxes = [(i, r) for i, r in chassis if "fex" not in r.get("name", "").lower()]

    members: list[ChassisMember] = []
    if len(boxes) >= 2:
        for n, (idx, r) in enumerate(boxes, start=1):
            m = re.search(r"(\d+)", r.get("name", ""))
            members.append(ChassisMember(position=int(m.group(1)) if m else n, serial=r["serial"], model=r.get("model") or None))
    for idx, r in fex:
        m = re.search(r"(\d+)", r.get("name", ""))
        members.append(ChassisMember(position=int(m.group(1)) if m else None, serial=r["serial"], model=r.get("model") or None, role="fex"))

    main = boxes[0][1] if boxes else (chassis[0][1] if chassis else {})
    return DeviceFacts(
        model=main.get("model") or None,
        serial=main.get("serial") or None,
        os_version=main.get("sw_rev") or None,
        members=members,
    )
