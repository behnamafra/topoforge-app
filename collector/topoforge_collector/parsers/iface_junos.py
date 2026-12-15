"""Juniper Junos interfaces from `| display json` (Phase 3).

  show interfaces terse | display json         admin/oper, logical units, IPv4, ae membership
  show interfaces descriptions | display json  descriptions
Chassis clusters wrap the output per node; find() walks any nesting.
MAC, MTU and speed are not in terse: SNMP fills them when an SNMP credential is assigned.
Only physical ports, ae bundles and logical units that carry an address are reported
(unit .0 of a plain L2/L3 port is folded into its physical port).
"""
from __future__ import annotations

import json
import re

from ..normalize.schema import Interface, Vlan
from .iface_common import new_iface

COMMANDS = ("show interfaces terse | display json", "show interfaces descriptions | display json")
OPTIONAL = {"show interfaces descriptions | display json"}
P = "junos"
_SKIP = ("bme", "cbp", "dsc", "esi", "fti", "gre", "ipip", "jsrv", "lsi", "mtun", "pimd", "pime", "pp0", "ppd", "ppe",
         "rbeb", "tap", "vtep", "fxp1", "fab", "swfab", ".local.", "em", "gr-", "ip-", "lt-", "mt-", "pd-", "pe-", "sp-", "ut-", "vt-", "pfe-", "pfh-")


def load(text: str):
    t = (text or "").strip()
    # skip banners like "{primary:node0}" that cluster members print before the JSON
    m = re.search(r'\{\s*"', t)
    try:
        return json.loads(t[m.start():]) if m else {}
    except ValueError:
        return {}


def find(obj, key):
    """All values of `key` anywhere in obj (Junos JSON nests everything in lists)."""
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k == key:
                yield from v if isinstance(v, list) else [v]
            else:
                yield from find(v, key)
    elif isinstance(obj, list):
        for x in obj:
            yield from find(x, key)


def val(node, key):
    v = (node or {}).get(key)
    if isinstance(v, list) and v and isinstance(v[0], dict):
        return v[0].get("data")
    return None


def build_interfaces(outputs: dict[str, str]) -> tuple[list[Interface], list[Vlan], list[str]]:
    warnings: list[str] = []
    doc = load(outputs.get("show interfaces terse | display json", ""))
    desc = {}
    for node in find(load(outputs.get("show interfaces descriptions | display json", "")), "physical-interface"):
        if val(node, "name"):
            desc[val(node, "name")] = val(node, "description")
    for node in find(load(outputs.get("show interfaces descriptions | display json", "")), "logical-interface"):
        if val(node, "name"):
            desc[val(node, "name")] = val(node, "description")

    ifaces: dict[str, dict] = {}
    for phys in find(doc, "physical-interface"):
        name = val(phys, "name")
        if not name or name.startswith(_SKIP) or any(s in name for s in (".local.",)):
            continue
        d = {"admin_enabled": val(phys, "admin-status") == "up", "oper_up": val(phys, "oper-status") == "up", "description": desc.get(name)}
        ifaces.setdefault(name, {}).update({k: v for k, v in d.items() if v is not None})
        for log in phys.get("logical-interface", []) or []:
            lname = val(log, "name")
            if not lname:
                continue
            addrs, lag = [], None
            for fam in log.get("address-family", []) or []:
                fname = val(fam, "address-family-name")
                if fname == "aenet":
                    lag = (val(fam, "ae-bundle-name") or "").split(".")[0] or None
                if fname == "inet":
                    for a in fam.get("interface-address", []) or []:
                        local = val(a, "ifa-local")
                        if local and "/" in local:
                            addrs.append(local)
            if lag:
                ifaces[name]["lag"] = lag
            unit = lname.split(".", 1)[1] if "." in lname else "0"
            if unit == "0" and not name.startswith(("irb", "lo0", "vlan")):
                if addrs:
                    ifaces[name].setdefault("ipv4", []).extend(addrs)
                continue
            if addrs or desc.get(lname) or name.startswith(("irb", "reth")):
                ld = {"admin_enabled": val(log, "admin-status") == "up", "oper_up": val(log, "oper-status") == "up", "description": desc.get(lname), "ipv4": addrs}
                ifaces[lname] = {k: v for k, v in ld.items() if v not in (None, [])}
    if not ifaces:
        warnings.append("show interfaces terse | display json returned no interfaces")
    out = [new_iface(n, P, **d) for n, d in ifaces.items()]
    return out, [], warnings
