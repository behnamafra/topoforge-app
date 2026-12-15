"""FortiGate REST API driver (FortiOS 6.4+/7.x) - read-only API token.

Create on the FortiGate:  System > Administrators > REST API Admin, with a read-only profile
and trusted hosts limited to the TopoForge server IP.
"""
from __future__ import annotations

import requests
import urllib3

from ..normalize.schema import DeviceFacts
from ..parsers import fortios, iface_fortios, nbr_fortios
from .base import Driver, DriverError, ProbeResult


class FortiGateDriver(Driver):
    name = "api:fortios"
    transport = "api"

    def _get(self, path: str) -> dict:
        c = self.credential
        if c.kind != "api_token":
            raise DriverError(f"Credential kind {c.kind!r} is not an API token")
        token = c.secret.get("token")
        if not token:
            raise DriverError("API token credential is empty")
        scheme = c.params.get("scheme", "https")
        port = int(c.params.get("port", 443))
        verify = bool(c.params.get("verify_tls", False))
        if not verify:
            urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
        url = f"{scheme}://{self.host}:{port}{path}"
        try:
            r = requests.get(url, headers={"Authorization": f"Bearer {token}"}, timeout=self.timeout, verify=verify)
        except requests.exceptions.SSLError as e:
            raise DriverError("TLS verification failed (set verify_tls=false or install the CA)") from e
        except requests.exceptions.RequestException as e:
            raise DriverError(f"FortiGate API unreachable: {type(e).__name__}") from e
        if r.status_code in (401, 403):
            raise DriverError(f"FortiGate API rejected the token (HTTP {r.status_code}); check trusted hosts / profile")
        if r.status_code >= 400:
            raise DriverError(f"FortiGate API HTTP {r.status_code}")
        try:
            return r.json()
        except ValueError as e:
            raise DriverError("FortiGate API returned non-JSON") from e

    def probe(self) -> ProbeResult:
        data = self._get("/api/v2/monitor/system/status")
        res = data.get("results") or {}
        device = DeviceFacts(
            hostname=res.get("hostname"),
            vendor="Fortinet",
            platform="fortios",
            model=res.get("model_name") or res.get("model"),
            serial=data.get("serial"),
            os_version=(data.get("version") or "").lstrip("v") or None,
        )
        return ProbeResult(device=device, transport="api", driver=self.name)

    def facts(self) -> ProbeResult:
        status = self._get("/api/v2/monitor/system/status")
        warnings: list[str] = []
        try:
            ha = self._get("/api/v2/monitor/system/ha-peer")
        except DriverError as e:
            ha = None
            warnings.append(f"ha-peer: {e}")
        device, parse_warnings = fortios.build_facts(status, ha)
        interfaces, vlans = [], []
        try:
            interfaces, vlans, if_w = iface_fortios.build_interfaces(self._get("/api/v2/cmdb/system/interface?vdom=*"))
            warnings += if_w
        except DriverError as e:
            warnings.append(f"interfaces: {e}")
        neighbors = []
        try:  # Phase 4, best effort: FortiOS 7.x only, and only where LLDP reception is on
            neighbors = nbr_fortios.build_neighbors(self._get(nbr_fortios.PATH))
        except DriverError:
            pass
        except Exception as e:  # noqa: BLE001
            warnings.append(f"neighbour parser failed: {type(e).__name__}: {e}")
        return ProbeResult(device=device, transport="api", driver=self.name, warnings=warnings + parse_warnings,
                           interfaces=interfaces, vlans=vlans, neighbors=neighbors)
