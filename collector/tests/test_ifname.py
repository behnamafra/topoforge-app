import pytest

from topoforge_collector.normalize.ifname import canonical, kind_of, same_interface, short

CASES = [
    # (input, platform, expected)
    ("Gi1/0/1", "ios", "GigabitEthernet1/0/1"),
    ("Gi0/1", "ios", "GigabitEthernet0/1"),                 # 2960G / 3750E style
    ("GigabitEthernet1/0/1", "ios", "GigabitEthernet1/0/1"),
    ("Te1/1/1", "ios", "TenGigabitEthernet1/1/1"),
    ("Tw1/0/1", "ios", "TwoGigabitEthernet1/0/1"),           # 9300 mGig
    ("Twe1/0/1", "ios", "TwentyFiveGigE1/0/1"),
    ("Fo1/1/1", "ios", "FortyGigabitEthernet1/1/1"),
    ("Hu1/0/49", "ios", "HundredGigE1/0/49"),
    ("Ap1/0/1", "ios", "AppGigabitEthernet1/0/1"),           # 9300 app-hosting port
    ("Po1", "ios", "Port-channel1"),
    ("port-channel1", "ios", "Port-channel1"),
    ("Vl10", "ios", "Vlan10"),
    ("Lo0", "ios", "Loopback0"),
    ("Tu10", "ios", "Tunnel10"),
    ("Gi1/0/1.100", "ios", "GigabitEthernet1/0/1.100"),
    ("Eth1/1", "nxos", "Ethernet1/1"),
    ("Eth101/1/1", "nxos", "Ethernet101/1/1"),               # FEX host port
    ("Po10", "nxos", "port-channel10"),
    ("Port-channel10", "nxos", "port-channel10"),
    ("Lo0", "nxos", "loopback0"),
    ("mgmt0", "nxos", "mgmt0"),
    ("ge-0/0/0", "junos", "ge-0/0/0"),
    ("ae0", "junos", "ae0"),
    ("port1", "fortios", "port1"),
    ("SomethingWeird7", "ios", "SomethingWeird7"),
    ("", "ios", ""),
]


@pytest.mark.parametrize("raw,platform,expected", CASES)
def test_canonical(raw, platform, expected):
    assert canonical(raw, platform) == expected


@pytest.mark.parametrize(
    "name,kind",
    [
        ("GigabitEthernet1/0/1", "physical"),
        ("Ethernet1/1", "physical"),
        ("Port-channel1", "lag"),
        ("port-channel10", "lag"),
        ("ae0", "lag"),
        ("reth0", "lag"),
        ("Vlan10", "virtual"),
        ("Loopback0", "virtual"),
        ("loopback0", "virtual"),
        ("Tunnel10", "virtual"),
        ("irb.10", "virtual"),
        ("GigabitEthernet1/0/1.100", "virtual"),
        ("Port-channel1.200", "virtual"),
        ("port1", "physical"),
    ],
)
def test_kind_of(name, kind):
    assert kind_of(name) == kind


def test_same_interface_lldp_vs_cli():
    assert same_interface("Te1/1/1", "TenGigabitEthernet1/1/1", "ios")
    assert same_interface("Eth1/49", "Ethernet1/49", "nxos")
    assert not same_interface("Gi1/0/1", "Gi1/0/2", "ios")


def test_short_roundtrip():
    for long_name in ["GigabitEthernet1/0/1", "TenGigabitEthernet1/1/1", "Port-channel1", "TwentyFiveGigE1/0/1"]:
        assert canonical(short(long_name), "ios") == long_name
