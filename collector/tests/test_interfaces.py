"""Phase 3 interface parsers against recorded outputs (tests/recorded/<case>/expected_interfaces.json)."""
import json
import re
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))
from topoforge_collector.normalize.schema import Interface  # noqa: E402
from topoforge_collector.parsers import iface_fortios, iface_ios, iface_junos, iface_nxos, iface_snmp  # noqa: E402
from topoforge_collector.parsers.common import is_cli_error  # noqa: E402
from topoforge_collector.parsers.iface_common import cidr, mac_norm, merge_interfaces, vlan_list  # noqa: E402

REC = Path(__file__).parent / "recorded"
CLI = {"ios": iface_ios, "iosxe": iface_ios, "nxos": iface_nxos, "junos": iface_junos}


def slug(cmd: str) -> str:
    return re.sub(r"[^a-z0-9-]+", "_", cmd.lower()).strip("_") + ".txt"


def outputs(case: Path, module) -> dict:
    out = {}
    for cmd in module.COMMANDS:
        f = case / slug(cmd)
        if f.exists():
            t = f.read_text()
            out[cmd] = "" if is_cli_error(t) else t
    return out


def compact(i: Interface) -> dict:
    return {k: v for k, v in i.model_dump().items() if v not in (None, [])}


CASES = [p.parent for p in sorted(REC.glob("*/expected_interfaces.json"))]


@pytest.mark.parametrize("case", CASES, ids=[c.name for c in CASES])
def test_recorded_interfaces(case):
    want = json.loads((case / "expected_interfaces.json").read_text())
    if case.name.startswith("fortios"):
        ifaces, vlans, _ = iface_fortios.build_interfaces(json.loads((case / "cmdb_system_interface.json").read_text()))
    else:
        module = CLI[case.name.split("_")[0]]
        ifaces, vlans, warnings = module.build_interfaces(outputs(case, module))
        assert warnings == []
    assert [compact(i) for i in ifaces] == want["interfaces"]
    assert [v.model_dump() for v in vlans] == want["vlans"]


def test_helpers():
    assert mac_norm("001e.f7aa.bb41") == "00:1E:F7:AA:BB:41"
    assert mac_norm("0x001ef7aabb41") == "00:1E:F7:AA:BB:41"
    assert mac_norm("00 1E F7 AA BB 41") == "00:1E:F7:AA:BB:41"
    assert mac_norm("0000.0000.0000") is None and mac_norm("") is None
    assert vlan_list("10,20-22") == ([10, 20, 21, 22], False)
    assert vlan_list("ALL") == ([], True) and vlan_list("1-4094") == ([], True)
    assert vlan_list("none") == ([], False)
    assert cidr("10.0.0.1", "255.255.255.0") == "10.0.0.1/24" and cidr("0.0.0.0", "0.0.0.0") is None and cidr("x", "24") is None


def test_ios_without_switchport_and_lag_still_works():
    case = REC / "ios_3750e_stack"
    out = outputs(case, iface_ios)
    out["show interfaces switchport"] = ""
    out["show etherchannel summary"] = ""
    ifaces, _, _ = iface_ios.build_interfaces(out)
    gi = next(i for i in ifaces if i.name == "GigabitEthernet1/0/49")
    assert gi.mode is None and gi.lag is None and gi.description == "UPLINK-CORE-A"


def test_ios_empty_show_interfaces_warns():
    assert iface_ios.build_interfaces({})[2] == ["show interfaces returned no interfaces"]


def test_nxos_single_row_objects():
    # NX-OS returns an object, not a list, for one row
    doc = '{"TABLE_interface": {"ROW_interface": {"interface": "Ethernet1/1", "state": "up", "admin_state": "up"}}}'
    ifaces, _, _ = iface_nxos.build_interfaces({"show interface | json": doc})
    assert [i.name for i in ifaces] == ["Ethernet1/1"]
    assert iface_nxos.build_interfaces({"show interface | json": "% Invalid command"})[2]


def test_snmp_interfaces_and_merge():
    IF, IFX, IPAD, LAG = iface_snmp.IF, iface_snmp.IFX, iface_snmp.IPAD, iface_snmp.LAG
    vb = {
        f"{IF}.2.1": "GigabitEthernet1/0/1", f"{IF}.3.1": "6", f"{IF}.4.1": "1500", f"{IF}.6.1": "0x001ef7aabb01", f"{IF}.7.1": "1", f"{IF}.8.1": "1",
        f"{IFX}.1.1": "Gi1/0/1", f"{IFX}.15.1": "1000", f"{IFX}.18.1": "PC",
        f"{IF}.2.2": "Port-channel1", f"{IF}.3.2": "161", f"{IFX}.1.2": "Po1", f"{IF}.7.2": "1",
        f"{IF}.2.3": "Vlan10", f"{IF}.3.3": "53", f"{IFX}.1.3": "Vl10",
        f"{IF}.2.4": "Null0", f"{IF}.3.4": "1",
        f"{IPAD}.2.10.10.10.2": "3", f"{IPAD}.3.10.10.10.2": "255.255.255.0",
        f"{LAG}.1": "2",
    }
    ifaces = iface_snmp.build_interfaces(vb, "ios")
    by = {i.name: i for i in ifaces}
    assert set(by) == {"GigabitEthernet1/0/1", "Port-channel1", "Vlan10"}
    assert by["GigabitEthernet1/0/1"].lag == "Port-channel1" and by["GigabitEthernet1/0/1"].mac == "00:1E:F7:AA:BB:01"
    assert by["Port-channel1"].kind == "lag" and by["Vlan10"].ipv4 == ["10.10.10.2/24"]
    # merge: CLI list wins, SNMP fills MAC/speed only on known names, never adds interfaces
    cli = [Interface(name="GigabitEthernet1/0/1", description="FROM-CLI")]
    merged = merge_interfaces(cli, ifaces)
    assert len(merged) == 1 and merged[0].description == "FROM-CLI" and merged[0].speed_mbps == 1000
    assert merge_interfaces([], ifaces) == ifaces
