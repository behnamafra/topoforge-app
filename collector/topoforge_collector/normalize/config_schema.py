"""config/v1 - a device's configuration as text (Phase 13, collector >= 0.6.0).

Sent by the collector for a job of kind "config". The text is the device's own output, unchanged:
the backend stores it encrypted, hides secrets when showing it, and compares versions.
"""
from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from .schema import Target

SCHEMA_ID = "config/v1"
MAX_CHARS = 40 * 1024 * 1024  # the backend accepts up to 50 MB of JSON on the collector API

# ios: show running-config (IOS / IOS-XE) · nxos: show running-config · junos-set: show configuration | display set
# fortios: the REST API backup (the same file as System > Configuration > Backup)
FORMATS = ("ios", "nxos", "junos-set", "fortios")


class ConfigResult(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)

    schema_: Literal["config/v1"] = Field(default=SCHEMA_ID, alias="schema")
    kind: Literal["config"] = "config"
    target: Target
    collected_at: str = Field(description="ISO-8601 UTC")
    driver: str
    transport: Literal["ssh", "api"]
    duration_ms: int = Field(ge=0)
    format: Literal["ios", "nxos", "junos-set", "fortios"]
    text: str = Field(max_length=MAX_CHARS)
    warnings: list[str] = Field(default_factory=list)

    def to_wire(self) -> dict:
        return self.model_dump(by_alias=True, mode="json")
