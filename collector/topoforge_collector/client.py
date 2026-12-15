"""HTTP client for the TopoForge backend internal collector API (localhost only)."""
from __future__ import annotations

import os
from pathlib import Path

import requests


def _config_dirs() -> list[Path]:
    dirs = []
    if os.environ.get("TOPOFORGE_CONFIG_DIR"):
        dirs.append(Path(os.environ["TOPOFORGE_CONFIG_DIR"]))
    dirs += [Path("/etc/topoforge"), Path.home() / ".config" / "topoforge"]
    return dirs


def load_token() -> str:
    """TOPOFORGE_COLLECTOR_TOKEN env, else collector.token written by the backend (same lookup order)."""
    if os.environ.get("TOPOFORGE_COLLECTOR_TOKEN"):
        return os.environ["TOPOFORGE_COLLECTOR_TOKEN"].strip()
    for d in _config_dirs():
        f = d / "collector.token"
        if f.is_file():
            return f.read_text().strip()
    raise RuntimeError(
        "Collector token not found: set TOPOFORGE_COLLECTOR_TOKEN or start the backend once "
        "(it creates collector.token in its config dir)"
    )


class BackendClient:
    def __init__(self, base_url: str, token: str, collector_id: str, version: str, timeout: float = 10):
        self.base = base_url.rstrip("/") + "/api/internal/collector"
        self.session = requests.Session()
        self.session.headers.update({"X-Collector-Token": token, "Content-Type": "application/json"})
        self.collector_id = collector_id
        self.version = version
        self.timeout = timeout

    def lease(self, capabilities: list[str]) -> dict | None:
        r = self.session.post(
            f"{self.base}/lease",
            json={"collector_id": self.collector_id, "version": self.version, "capabilities": capabilities},
            timeout=self.timeout,
        )
        r.raise_for_status()
        return r.json().get("job_payload")

    def report(self, job_id: str, ok: bool, data: dict | None = None, error: str = "") -> None:
        r = self.session.post(
            f"{self.base}/jobs/{job_id}/result",
            json={"collector_id": self.collector_id, "status": "done" if ok else "failed", "data": data, "error": error[:2000]},
            timeout=self.timeout,
        )
        if r.status_code >= 400:
            raise RuntimeError(f"Backend rejected result for job {job_id}: HTTP {r.status_code} {r.text[:300]}")

    def report_sweep(self, sweep_id: str, ok: bool, data: dict | None = None, error: str = "") -> None:
        r = self.session.post(
            f"{self.base}/sweeps/{sweep_id}/result",
            json={"collector_id": self.collector_id, "status": "done" if ok else "failed", "data": data, "error": error[:2000]},
            timeout=max(self.timeout, 60),  # the backend checks the addresses against NetBox
        )
        if r.status_code >= 400:
            raise RuntimeError(f"Backend rejected result for sweep {sweep_id}: HTTP {r.status_code} {r.text[:300]}")
