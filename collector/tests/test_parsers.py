"""Parsers against recorded device outputs (tests/recorded/<case>/)."""
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))
from topoforge_collector.parsers import cisco_ios, cisco_nxos, entity_mib, fortios, junos  # noqa: E402
from topoforge_collector.parsers.common import is_cli_error, parse_show_inventory, parse_uptime  # noqa: E402

REC = Path(__file__).parent / "recorded"
CLI = {"ios": cisco_ios, "nxos": cisco_nxos, "junos": junos}


def _outputs(case: Path, module) -> dict:
    out = {}
    for cmd in module.COMMANDS:
        f = case / (cmd.replace(" ", "_") + ".txt")
        if f.exists():
            out[cmd] = "" if is_cli_error(f.read_text()) else f.read_text()
    return out


def _case_list():
    for case in sorted(p for p in REC.iterdir() if p.is_dir()):
        yield pytest.param(case, id=case.name)


def _cases():
    return list(_case_list())


@pytest.mark.parametrize("case", _cases())
def test_recorded_case(case):
    expected = json.loads((case / "expected.json").read_text())
    want_warnings = expected.pop("warnings", [])
    if case.name.startswith("fortios"):
        status = json.loads((case / "system_status.json").read_text())
        ha = json.loads((case / "ha_peer.json").read_text())
        facts, warnings = fortios.build_facts(status, ha)
    else:
        module = CLI[case.name.split("_")[0].replace("iosxe", "ios")]
        facts, warnings = module.build_facts(_outputs(case, module))
    got = facts.model_dump()
    got.pop("sys_object_id")
    assert got == expected
    assert warnings == want_warnings


def test_uptime_units():
    assert parse_uptime("1 year, 2 weeks, 3 days, 4 hours, 5 minutes") == 31536000 + 2 * 604800 + 3 * 86400 + 4 * 3600 + 300
    assert parse_uptime("120 day(s), 3 hour(s), 22 minute(s), 10 second(s)") == 120 * 86400 + 3 * 3600 + 22 * 60 + 10
    assert parse_uptime("") is None


def test_inventory_handles_empty_pid_and_double_spaces():
    items = parse_show_inventory(
        'NAME: "Gi0/1", DESCR: "SFP"\nPID:                     , VID:      , SN: FNS1\n\n'
        'NAME: "Chassis",  DESCR: "N9K"\nPID: N9K-X  ,  VID: V01  ,  SN: FDO9\n'
    )
    assert items == [
        {"name": "Gi0/1", "descr": "SFP", "pid": "", "vid": "", "sn": "FNS1"},
        {"name": "Chassis", "descr": "N9K", "pid": "N9K-X", "vid": "V01", "sn": "FDO9"},
    ]


def test_cli_error_detection():
    assert is_cli_error("% Invalid input detected at '^' marker.")
    assert is_cli_error("error: Chassis cluster is not enabled.")
    assert is_cli_error("   ")
    assert not is_cli_error("Hostname: SRX-01")


def test_ios_without_inventory_falls_back_to_show_version():
    ver = (REC / "ios_2960g" / "show_version.txt").read_text()
    facts, warnings = cisco_ios.build_facts({"show version": ver, "show inventory": ""})
    assert (facts.model, facts.serial) == ("WS-C2960G-24TC-L", "FOC1150Z0AB")
    assert warnings and "show version" in warnings[0]


def test_ios_stack_with_provisioned_member_warns():
    case = REC / "iosxe_3850_stack"
    outputs = _outputs(case, cisco_ios)
    outputs["show switch"] += " 4       Member   0000.0000.0000     0      V07     Provisioned          \n"
    facts, warnings = cisco_ios.build_facts(outputs)
    assert len(facts.members) == 3
    assert warnings == ["stack positions provisioned but not present: 4"]


def test_nxos_fex_fallback_from_inventory():
    case = REC / "nxos_9k_fex"
    outputs = _outputs(case, cisco_nxos)
    outputs["show fex"] = ""
    facts, _ = cisco_nxos.build_facts(outputs)
    assert [m.position for m in facts.members] == [101, 102]


def test_junos_cluster_lost_node_warns():
    case = REC / "junos_srx_cluster"
    outputs = _outputs(case, junos)
    outputs["show chassis cluster status"] = outputs["show chassis cluster status"].replace(
        "node1  100      secondary", "node1  100      lost     ", 1
    )
    _, warnings = junos.build_facts(outputs)
    assert warnings == ["cluster nodes not healthy: node1"]


ENT = entity_mib.ENT_PHYSICAL


def _vb(rows):
    out = {}
    for idx, r in rows.items():
        for col, key in entity_mib.COLUMNS.items():
            if key in r:
                out[f"{ENT}.{col}.{idx}"] = r[key]
    return out


def test_entity_mib_stack():
    rows = entity_mib.rows_from_varbinds(_vb({
        1: {"class": "11", "name": "c37xx Stack", "serial": "", "model": ""},
        1001: {"class": "3", "name": "1", "serial": "FDO1234A1BC", "model": "WS-C3750E-48PD-S", "sw_rev": "15.0(2)SE11", "contained_in": "1"},
        1002: {"class": "10", "name": "GigabitEthernet1/0/1", "serial": "", "model": ""},
        2001: {"class": "3", "name": "2", "serial": "FDO1234B2CD", "model": "WS-C3750E-48PD-S", "contained_in": "1"},
    }))
    facts = entity_mib.build_facts(rows)
    assert (facts.model, facts.serial, facts.os_version) == ("WS-C3750E-48PD-S", "FDO1234A1BC", "15.0(2)SE11")
    assert [(m.position, m.serial) for m in facts.members] == [(1, "FDO1234A1BC"), (2, "FDO1234B2CD")]


def test_entity_mib_nexus_with_fex_and_single():
    rows = entity_mib.rows_from_varbinds(_vb({
        10: {"class": "3", "name": "Nexus9000 C93180YC-EX chassis", "serial": "FDO22150ABC", "model": "N9K-C93180YC-EX"},
        101: {"class": "3", "name": "Fex-101 Nexus2248 Chassis", "serial": "SSI15200ABC", "model": "N2K-C2248TP-1GE"},
    }))
    facts = entity_mib.build_facts(rows)
    assert facts.serial == "FDO22150ABC"
    assert [(m.position, m.role) for m in facts.members] == [(101, "fex")]
    assert entity_mib.build_facts({}).serial is None
