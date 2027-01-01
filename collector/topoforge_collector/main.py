"""topoforge-collector main loop.

Pull model: the collector opens no ports. It leases jobs from the backend over localhost,
runs them with bounded concurrency (max 1 session per device), and posts results back.
"""
from __future__ import annotations

import argparse
import logging
import os
import signal
import socket
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from . import __version__
from .client import BackendClient, load_token
from .drivers.base import DriverError
from .runner import run_job
from .sweep import run_sweep

log = logging.getLogger("topoforge.collector")
CAPABILITIES = ["probe", "facts", "sweep", "config"]  # config: Phase 13 (0.6.0)


class Collector:
    def __init__(self, client: BackendClient, workers: int, poll_sec: float):
        self.client = client
        self.pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="job")
        self.slots = threading.Semaphore(workers)
        self.busy_hosts: set[str] = set()
        self.busy_lock = threading.Lock()
        self.poll_sec = poll_sec
        self.stop = threading.Event()

    def _execute_sweep(self, payload: dict) -> None:
        sweep_id = payload["job"]["id"]
        cidr = payload["sweep"]["cidr"]
        started = time.monotonic()
        try:
            data = run_sweep(payload)
            self.client.report_sweep(sweep_id, True, data=data)
            log.info("sweep %s %s: %d of %d answered in %.1fs", sweep_id[:8], cidr, len(data["hosts"]), data["scanned"], time.monotonic() - started)
        except DriverError as e:
            log.warning("sweep %s %s failed: %s", sweep_id[:8], cidr, e)
            self._safe_report_sweep(sweep_id, str(e))
        except Exception as e:  # noqa: BLE001
            log.exception("sweep %s %s crashed", sweep_id[:8], cidr)
            self._safe_report_sweep(sweep_id, f"collector error: {type(e).__name__}: {e}")
        finally:
            self.slots.release()

    def _safe_report_sweep(self, sweep_id: str, error: str) -> None:
        try:
            self.client.report_sweep(sweep_id, False, error=error)
        except Exception as e:  # noqa: BLE001
            log.error("could not report sweep failure %s: %s", sweep_id[:8], e)

    def _execute(self, payload: dict) -> None:
        job_id = payload["job"]["id"]
        host = payload["target"]["mgmt_ip"]
        started = time.monotonic()
        try:
            data = run_job(payload)
            self.client.report(job_id, True, data=data)
            log.info("job %s %s ok in %.1fs", job_id[:8], host, time.monotonic() - started)
        except DriverError as e:
            log.warning("job %s %s failed: %s", job_id[:8], host, e)
            self._safe_report(job_id, str(e))
        except Exception as e:  # noqa: BLE001 - never let one device kill the collector
            log.exception("job %s %s crashed", job_id[:8], host)
            self._safe_report(job_id, f"collector error: {type(e).__name__}: {e}")
        finally:
            with self.busy_lock:
                self.busy_hosts.discard(host)
            self.slots.release()

    def _safe_report(self, job_id: str, error: str) -> None:
        try:
            self.client.report(job_id, False, error=error)
        except Exception as e:  # noqa: BLE001
            log.error("could not report failure for %s: %s (lease will expire and retry)", job_id[:8], e)

    def run(self) -> None:
        log.info("collector %s started (id=%s)", __version__, self.client.collector_id)
        backoff = self.poll_sec
        while not self.stop.is_set():
            if not self.slots.acquire(timeout=1):
                continue
            try:
                payload = self.client.lease(CAPABILITIES)
                backoff = self.poll_sec
            except Exception as e:  # noqa: BLE001 - backend restarting, etc.
                self.slots.release()
                log.warning("lease failed: %s (retry in %.0fs)", e, backoff)
                self.stop.wait(backoff)
                backoff = min(backoff * 2, 60)
                continue
            if not payload:
                self.slots.release()
                self.stop.wait(self.poll_sec)
                continue
            if payload["job"].get("kind") == "sweep":
                self.pool.submit(self._execute_sweep, payload)
                continue
            host = payload["target"]["mgmt_ip"]
            with self.busy_lock:
                if host in self.busy_hosts:
                    # backend should not hand this out, but never open 2 sessions to one device
                    self.slots.release()
                    self._safe_report(payload["job"]["id"], "device busy with another job; retry later")
                    continue
                self.busy_hosts.add(host)
            self.pool.submit(self._execute, payload)
        self.pool.shutdown(wait=True, cancel_futures=False)
        log.info("collector stopped")


def main() -> None:
    ap = argparse.ArgumentParser(description="TopoForge device collector")
    ap.add_argument("--backend", default=os.environ.get("TOPOFORGE_BACKEND_URL", "http://127.0.0.1:3001"))
    ap.add_argument("--workers", type=int, default=int(os.environ.get("TOPOFORGE_COLLECTOR_WORKERS", "4")))
    ap.add_argument("--poll", type=float, default=float(os.environ.get("TOPOFORGE_COLLECTOR_POLL_SEC", "2")))
    ap.add_argument("--log-level", default=os.environ.get("TOPOFORGE_COLLECTOR_LOG", "INFO"))
    args = ap.parse_args()

    logging.basicConfig(level=args.log_level.upper(), format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    logging.getLogger("paramiko").setLevel(logging.WARNING)
    logging.getLogger("netmiko").setLevel(logging.WARNING)

    client = BackendClient(args.backend, load_token(), collector_id=f"{socket.gethostname()}:{os.getpid()}", version=__version__)
    collector = Collector(client, workers=max(1, args.workers), poll_sec=max(0.5, args.poll))

    def _stop(*_):
        log.info("stopping (finishing running jobs)...")
        collector.stop.set()

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    collector.run()


if __name__ == "__main__":
    main()
