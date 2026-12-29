"""facts/v1 - the contract between the collector (Python) and TopoForge backend (Node).

This module is the single source of truth. The backend validates against the JSON schema
generated from it (scripts/export_schema.py -> backend/modules/discovery/facts.v1.schema.json).
Changing a field here without regenerating the schema makes tests/test_schema.py fail.

Phase 0 fills: target, device.hostname (+ whatever the probe sees cheaply).
Phase 1 fills: device.* and members (stack / HA / chassis cluster).
Phase 3 fills: interfaces and vlans.  Phase 4 fills: neighbors.
"""
from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator

SCHEMA_ID = "facts/v1"


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Target(_Strict):
    target_id: str
    mgmt_ip: str
    netbox_device_id: Optional[int] = None


class ChassisMember(_Strict):
    """One physical box behind a single management IP (switch stack, FortiGate HA, SRX cluster)."""

    position: Optional[int] = None
    serial: str
    model: Optional[str] = None
    role: Optional[str] = Field(default=None, description="e.g. active/standby, master/member")


class DeviceFacts(_Strict):
    hostname: Optional[str] = None
    vendor: Optional[str] = None
    model: Optional[str] = None
    serial: Optional[str] = None
    os_version: Optional[str] = None
    platform: Optional[str] = Field(default=None, description="driver family, e.g. ios, nxos, junos, fortios")
    uptime_sec: Optional[int] = Field(default=None, ge=0)
    sys_object_id: Optional[str] = None
    members: list[ChassisMember] = Field(default_factory=list)


class Interface(_Strict):
    name: str = Field(description="Canonical long name, e.g. GigabitEthernet1/0/1")
    kind: Literal["physical", "virtual", "lag", "other"] = "physical"
    description: Optional[str] = None
    admin_enabled: Optional[bool] = None
    oper_up: Optional[bool] = None
    mtu: Optional[int] = None
    speed_mbps: Optional[int] = None
    mac: Optional[str] = Field(default=None, description="AA:BB:CC:DD:EE:FF")
    lag: Optional[str] = Field(default=None, description="Canonical name of the parent LAG")
    mode: Optional[Literal["access", "tagged", "tagged-all"]] = None
    access_vlan: Optional[int] = None
    native_vlan: Optional[int] = None
    allowed_vlans: list[int] = Field(default_factory=list)
    vrf: Optional[str] = None
    ipv4: list[str] = Field(default_factory=list, description="CIDR, primary first")
    ipv6: list[str] = Field(default_factory=list)

    # VLAN 0 (priority tag / "no VLAN") and anything outside 1-4094 cannot be a NetBox VLAN: drop it here
    @field_validator("access_vlan", "native_vlan", mode="before")
    @classmethod
    def _one_vlan(cls, v):
        try:
            n = int(v)
        except (TypeError, ValueError):
            return None
        return n if 1 <= n <= 4094 else None

    @field_validator("allowed_vlans", mode="before")
    @classmethod
    def _vlan_list(cls, v):
        out = []
        for x in v or []:
            try:
                n = int(x)
            except (TypeError, ValueError):
                continue
            if 1 <= n <= 4094 and n not in out:
                out.append(n)
        return sorted(out)


class Vlan(_Strict):
    """A VLAN defined on the device (Phase 3). Names come from `show vlan` where available."""

    vid: int = Field(ge=1, le=4094)
    name: Optional[str] = None


class Neighbor(_Strict):
    """A directly connected device seen with LLDP or CDP (Phase 4).

    remote_name is the system name without domain; remote_if is canonicalized for the remote
    platform when it can be guessed (falls back to IOS rules). When LLDP sends a MAC address as
    port id, remote_if comes from the port description if that looks like an interface name.
    """

    protocol: Literal["lldp", "cdp"]
    local_if: str
    remote_name: Optional[str] = None
    remote_if: Optional[str] = None
    remote_port_desc: Optional[str] = None
    remote_chassis_id: Optional[str] = None
    remote_serial: Optional[str] = None
    remote_mgmt_ip: Optional[str] = None
    remote_platform: Optional[str] = None
    remote_caps: list[str] = Field(default_factory=list)


class Facts(_Strict):
    schema_: Literal["facts/v1"] = Field(default=SCHEMA_ID, alias="schema")
    kind: Literal["probe", "facts"]
    target: Target
    collected_at: str = Field(description="ISO-8601 UTC")
    driver: str
    transport: Literal["snmp", "ssh", "api"]
    duration_ms: int = Field(ge=0)
    device: DeviceFacts
    interfaces: list[Interface] = Field(default_factory=list)
    vlans: list[Vlan] = Field(default_factory=list)
    neighbors: list[Neighbor] = Field(default_factory=list)
    warnings: list[str] = Field(default_factory=list)

    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    def to_wire(self) -> dict:
        return self.model_dump(by_alias=True, mode="json")


def json_schema() -> dict:
    schema = Facts.model_json_schema(by_alias=True, mode="serialization")
    schema["$id"] = SCHEMA_ID
    return schema
