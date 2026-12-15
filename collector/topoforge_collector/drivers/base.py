"""Driver contract.

A driver talks to ONE device over ONE transport and returns normalized data.
Drivers never talk to NetBox and never log secrets.
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any, Optional

from ..normalize.schema import DeviceFacts


class DriverError(Exception):
    """Expected, user-facing failure (auth failed, timeout, unsupported). Message is shown in the UI."""


@dataclass
class Credential:
    kind: str  # ssh | snmp_v2c | snmp_v3 | api_token
    username: str = ""
    params: dict[str, Any] = field(default_factory=dict)
    secret: dict[str, Any] = field(default_factory=dict)

    @classmethod
    def from_wire(cls, data: Optional[dict]) -> Optional["Credential"]:
        if not data:
            return None
        return cls(
            kind=data.get("kind", ""),
            username=data.get("username", "") or "",
            params=data.get("params") or {},
            secret=data.get("secret") or {},
        )

    def __repr__(self) -> str:  # never print secrets, even by accident
        return f"Credential(kind={self.kind!r}, username={self.username!r}, secret=***)"


@dataclass
class ProbeResult:
    device: DeviceFacts
    transport: str  # snmp | ssh | api
    driver: str
    warnings: list[str] = field(default_factory=list)
    interfaces: list = field(default_factory=list)  # Phase 3: list[Interface]
    vlans: list = field(default_factory=list)  # Phase 3: list[Vlan]
    neighbors: list = field(default_factory=list)  # Phase 4: list[Neighbor]


class Driver(ABC):
    name: str = "base"
    transport: str = ""

    def __init__(self, host: str, credential: Credential, timeout: float = 10.0):
        self.host = host
        self.credential = credential
        self.timeout = timeout

    @abstractmethod
    def probe(self) -> ProbeResult:
        """Cheap reachability + identity check (hostname, platform). Phase 0."""

    def facts(self) -> ProbeResult:
        """Read-only inventory: model, serial, OS version, stack / HA members. Phase 1."""
        raise DriverError(f"{self.name} does not support inventory collection")

    # Phase 3+ (interfaces, neighbors) are added to concrete drivers later.
