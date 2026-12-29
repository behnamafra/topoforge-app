"""VLAN IDs NetBox cannot store are dropped by the schema (8.0.1)."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
def test_interface_drops_vlan_zero_and_out_of_range():
    from topoforge_collector.normalize.schema import Interface  # noqa: E402
    i = Interface(name="Ethernet1/1", mode="tagged", native_vlan=0, access_vlan="4095", allowed_vlans=[0, 10, "20", 4095, 10, "x"])
    assert i.native_vlan is None and i.access_vlan is None and i.allowed_vlans == [10, 20]
    assert Interface(name="Ethernet1/2", mode="access", access_vlan=1).access_vlan == 1
