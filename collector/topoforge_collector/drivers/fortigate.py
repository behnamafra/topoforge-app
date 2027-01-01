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


class FortiApiError(DriverError):
    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status


def merge_vdoms(data) -> dict:
    """`?vdom=*` answers one object per VDOM when VDOMs are on: merge them into one result list."""
    if isinstance(data, list):
        rows = []
        for part in data:
            if not isinstance(part, dict):
                continue
            vdom = part.get("vdom")
            for row in part.get("results") or []:
                if isinstance(row, dict):
                    rows.append({**row, "vdom": row.get("vdom") or vdom})
        return {"results": rows}
    return data if isinstance(data, dict) else {"results": []}


class FortiGateDriver(Driver):
    name = "api:fortios"
    transport = "api"
    _session = None

    def _http(self) -> requests.Session:
        if self._session is None:
            s = requests.Session()
            s.trust_env = False  # devices are reached directly, never through HTTP(S)_PROXY of the host
            self._session = s
        return self._session

    def _send(self, path: str, method: str = "GET", body: dict | None = None) -> requests.Response:
        c = self.credential
        if c.kind != "api_token":
            raise DriverError(
                f"The FortiGate driver reads the REST API, but this target's credential is {c.kind!r}: "
                "give the target an API token credential (System > Administrators > REST API Admin)"
            )
        token = c.secret.get("token")
        if not token:
            raise DriverError("API token credential is empty")
        scheme = c.params.get("scheme", "https")
        port = int(c.params.get("port", 443))
        verify = bool(c.params.get("verify_tls", False))
        if not verify:
            urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
        url = f"{scheme}://{self.host}:{port}{path}"
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
        try:
            r = self._http().request(method, url, headers=headers, json=body, timeout=self.timeout, verify=verify, allow_redirects=False)
        except requests.exceptions.SSLError as e:
            raise FortiApiError("TLS verification failed (untick 'verify TLS' on the credential or install the CA)") from e
        except requests.exceptions.ConnectTimeout as e:
            raise FortiApiError(f"No answer on {self.host}:{port} (firewall in between, wrong admin HTTPS port, or the "
                                "interface does not allow HTTPS administrative access)") from e
        except requests.exceptions.ConnectionError as e:
            text = str(e).lower()
            if "refused" in text:
                raise FortiApiError(f"{self.host}:{port} refused the connection: the admin HTTPS port is probably different "
                                    "(System > Settings > Administration port, often 8443/10443); set Port on the credential") from e
            raise FortiApiError(f"FortiGate API unreachable on {self.host}:{port}: {type(e).__name__}") from e
        except requests.exceptions.RequestException as e:
            raise FortiApiError(f"FortiGate API unreachable: {type(e).__name__}") from e
        if r.status_code in (301, 302, 303, 307, 308):
            raise FortiApiError(f"FortiGate redirected to {r.headers.get('location', '?')}: use scheme https and the admin HTTPS port", r.status_code)
        if r.status_code == 401:
            raise FortiApiError("FortiGate rejected the token (HTTP 401): wrong token, or this collector's IP is not in the API "
                                "admin's Trusted Hosts", 401)
        if r.status_code == 403:
            raise FortiApiError(f"FortiGate refused {path.split('?')[0]} (HTTP 403): the API admin's profile has no read access "
                                "to it, or the admin is limited to other VDOMs", 403)
        if r.status_code >= 400:
            raise FortiApiError(f"FortiGate API HTTP {r.status_code} on {path.split('?')[0]}", r.status_code)
        return r

    def _get(self, path: str):
        r = self._send(path)
        try:
            return r.json()
        except ValueError as e:
            raise FortiApiError("FortiGate answered without JSON (is this the admin HTTPS port of a FortiGate?)") from e

    def _get_all_vdoms(self, path: str) -> dict:
        """Every VDOM the token may see; an admin limited to its own VDOM gets that one."""
        sep = "&" if "?" in path else "?"
        try:
            return merge_vdoms(self._get(f"{path}{sep}vdom=*"))
        except FortiApiError as e:
            if e.status in (400, 403, 404, 424):
                return merge_vdoms(self._get(path))
            raise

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
            interfaces, vlans, if_w = iface_fortios.build_interfaces(self._get_all_vdoms("/api/v2/cmdb/system/interface"))
            warnings += if_w
        except DriverError as e:
            warnings.append(f"interfaces: {e}")
        except Exception as e:  # noqa: BLE001 - one odd answer must not lose the device facts
            warnings.append(f"interface parser failed: {type(e).__name__}: {e}")
        neighbors = []
        try:  # Phase 4, best effort: FortiOS 7.x only, and only where LLDP reception is on
            neighbors = nbr_fortios.build_neighbors(merge_vdoms(self._get(nbr_fortios.PATH)))
        except DriverError:
            pass
        except Exception as e:  # noqa: BLE001
            warnings.append(f"neighbour parser failed: {type(e).__name__}: {e}")
        return ProbeResult(device=device, transport="api", driver=self.name, warnings=warnings + parse_warnings,
                           interfaces=interfaces, vlans=vlans, neighbors=neighbors)

    BACKUP_PATH = "/api/v2/monitor/system/config/backup"

    def config(self) -> tuple[str, str, list[str]]:
        """Phase 13: the full configuration backup (all VDOMs with scope=global), read through the API.

        FortiOS up to 7.4 answers GET; 7.6 wants POST with a JSON body. The answer is the backup file itself.
        """
        warnings: list[str] = []
        self.timeout = max(self.timeout, 120)  # a big config takes a while to build
        r = None
        try:
            r = self._send(f"{self.BACKUP_PATH}?scope=global")
        except FortiApiError as e:
            if e.status not in (400, 404, 405):
                if e.status == 403:
                    raise FortiApiError("FortiGate refused the configuration backup (HTTP 403): the API admin's profile needs "
                                        "read access to System (sysgrp), and the admin must not be limited to one VDOM", 403) from e
                raise
        text = self._backup_text(r) if r is not None else ""
        if not text:
            r = self._send(self.BACKUP_PATH, method="POST", body={"destination": "file", "scope": "global"})
            text = self._backup_text(r)
        if not text:
            raise FortiApiError("The FortiGate answered the backup request without a configuration file")
        text = text.replace("\r\n", "\n")
        if not text.endswith("\n"):
            text += "\n"
        return text, "fortios", warnings

    @staticmethod
    def _backup_text(r: requests.Response) -> str:
        body = r.content.decode("utf-8", errors="replace")
        head = body.lstrip()[:200]
        if head.startswith("#config-version") or head.startswith("config "):
            return body
        return ""  # JSON (an error or a newer API's answer) is not a configuration

