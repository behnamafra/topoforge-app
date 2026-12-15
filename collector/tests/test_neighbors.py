"""Phase 4 neighbour parsers (LLDP/CDP) against recorded outputs (tests/recorded/<case>/expected_neighbors.json)."""
import json
import re
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))
from topoforge_collector.normalize.schema import Neighbor  # noqa: E402
from topoforge_collector.parsers import nbr_fortios, nbr_ios, nbr_junos, nbr_nxos, nbr_snmp  # noqa: E402
from topoforge_collector.parsers.common import is_cli_error  # noqa: E402
from topoforge_collector.parsers.nbr_common import dedupe, guess_platform, make, remote_port, split_name  # noqa: E402

REC = Path(__file__).parent / "recorded"
CLI = {"ios": nbr_ios, "iosxe": nbr_ios, "nxos": nbr_nxos, "junos": nbr_junos}


def slug(cmd: str) -> str:
    return re.sub(r"[^a-z0-9-]+", "_", cmd.lower()).strip("_") + ".txt"


def compact(n: Neighbor) -> dict:
    return {k: v for k, v in n.model_dump().items() if v not in (None, [])}


def parse_case(case: Path):
    if case.name.startswith("fortios"):
        return nbr_fortios.build_neighbors(json.loads((case / "lldp_neighbors.json").read_text())), []
    plat = case.name.split("_")[0]
    module = CLI[plat]
    out = {}
    for cmd in module.COMMANDS:
        f = case / slug(cmd)
        if f.exists():
            t = f.read_text()
            out[cmd] = "" if is_cli_error(t) else t
    return module.build_neighbors(out, "ios" if plat == "iosxe" else plat)


CASES = [p.parent for p in sorted(REC.glob("*/expected_neighbors.json"))]


@pytest.mark.parametrize("case", CASES, ids=[c.name for c in CASES])
def test_recorded_neighbors(case):
    got, warnings = parse_case(case)
    assert warnings == []
    assert [compact(n) for n in got] == json.loads((case / "expected_neighbors.json").read_text())


def test_disabled_cdp_and_lldp_are_not_errors():
    got, warnings = parse_case(REC / "ios_2960g")
    assert got == [] and warnings == []


def test_helpers():
    assert split_name("N9K-CORE-01(FDO22150ABC)") == ("N9K-CORE-01", "FDO22150ABC")
    assert split_name("SW1.corp.local") == ("SW1", None)
    assert split_name("10.0.0.5") == ("10.0.0.5", None)
    assert split_name("00:11:22:33:44:55") == (None, None)
    assert remote_port("Gi1/0/1", None, "ios") == "GigabitEthernet1/0/1"
    assert remote_port("Eth1/1", None, "nxos") == "Ethernet1/1"
    assert remote_port("0011.2233.4455", "Gi0/1", "ios") == "GigabitEthernet0/1"  # MAC as port id
    assert remote_port("10149", "GigabitEthernet2/0/1", "ios") == "GigabitEthernet2/0/1"  # ifIndex as port id
    assert remote_port("10149", "uplink to core", "ios") is None
    assert remote_port("ge-0/0/1", None, "junos") == "ge-0/0/1"
    assert guess_platform("Juniper Networks, Inc. srx1500") == "junos"
    assert guess_platform("N9K-C93180YC-EX") == "nxos"
    assert guess_platform("cisco WS-C2960G-24TC-L") == "ios"
    # nothing to identify the neighbour -> dropped
    assert make("lldp", "Gi1/0/1", "ios", port_id="1") is None
    a = make("cdp", "Gi1/0/1", "ios", name="X", port_id="Gi0/1", mgmt=["10.0.0.1"])
    b = make("lldp", "Gi1/0/1", "ios", name="X.corp", port_id="Gi0/1", chassis="0011.2233.4455")
    merged = dedupe([b, a])
    assert len(merged) == 1 and merged[0].protocol == "cdp" and merged[0].remote_chassis_id == "00:11:22:33:44:55"


def test_snmp_lldp_and_cdp_mibs():
    rem, loc, man, cdp = nbr_snmp.LLDP_REM, nbr_snmp.LLDP_LOC, nbr_snmp.LLDP_MAN, nbr_snmp.CDP
    vb = {
        f"{loc}.3.49": "Gi1/0/49", f"{loc}.4.49": "GigabitEthernet1/0/49",
        f"{rem}.5.0.49.1": "0x00defb112201", f"{rem}.7.0.49.1": "Ethernet1/1",
        f"{rem}.8.0.49.1": "UPLINK", f"{rem}.9.0.49.1": "N9K-CORE-01.corp.local",
        f"{rem}.10.0.49.1": "Cisco Nexus Operating System (NX-OS) Software",
        f"{man}.0.49.1.1.4.10.255.0.13": "2",
        # LLDP port id as hex bytes of text ("Gi0/24")
        f"{loc}.3.50": "Gi1/0/50", f"{rem}.7.0.50.3": "0x4769302f3234", f"{rem}.9.0.50.3": "ACC-FL2-01",
        "1.3.6.1.2.1.31.1.1.1.1.10102": "Gi1/0/2",
        f"{cdp}.4.10102.1": "0x0a0a0a4d", f"{cdp}.6.10102.1": "SEP001122334455",
        f"{cdp}.7.10102.1": "Port 1", f"{cdp}.8.10102.1": "Cisco IP Phone 7841",
    }
    got = {n.local_if: n for n in nbr_snmp.build_neighbors(vb, "ios")}
    n = got["GigabitEthernet1/0/49"]
    assert (n.remote_name, n.remote_if, n.remote_mgmt_ip, n.remote_chassis_id) == ("N9K-CORE-01", "Ethernet1/1", "10.255.0.13", "00:DE:FB:11:22:01")
    assert got["GigabitEthernet1/0/50"].remote_if == "GigabitEthernet0/24"
    phone = got["GigabitEthernet1/0/2"]
    assert (phone.protocol, phone.remote_name, phone.remote_mgmt_ip) == ("cdp", "SEP001122334455", "10.10.10.77")
