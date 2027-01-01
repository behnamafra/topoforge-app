# TopoForge tests

Run them on the **test server** after applying a patch, before moving the release to the offline server.

```bash
cd ~/topoforge-app
bash tests/run.sh            # unit tests + all API tests (about 6 minutes)
bash tests/run.sh --unit     # unit tests only (under a minute)
bash tests/run.sh e2e940     # one API test
bash tests/run.sh --list     # what each test covers
bash tests/run.sh --keep     # keep logs (server, fake NetBox / Zabbix, test output) in /tmp
```

The last line says `Result: N passed, M failed, K skipped`. For a failed test the first failing checks are printed;
send that output (no secrets in it: the tests use their own fake tokens).

## On GitHub (CI)

`.github/workflows/tests.yml` runs the same `bash tests/run.sh` on GitHub for every push to `main`, every pull
request, and on demand (Actions > tests > Run workflow). It installs the backend and collector dependencies,
snmpd, builds the frontend, then runs all tests (about 10 minutes). The result shows as a green tick or a red cross
next to the commit; for a red cross, the logs of the failed run are attached to it as `test-logs` (kept 7 days).
No secrets are needed: every test uses fake NetBox, Zabbix and devices inside the runner.

To show the status in the repository README:
`![tests](https://github.com/<owner>/<repo>/actions/workflows/tests.yml/badge.svg)`

## What runs where

| Part | Folder | Needs |
|---|---|---|
| Unit tests | `backend/**/*.test.js`, `collector/tests` | Node.js; pytest in `collector/.venv` (skipped if missing) |
| API tests | `tests/e2e/e2e*.js` | `backend/node_modules` (`npm ci` in `backend/`) |
| Tests that use the collector | marked `// @needs collector` | `collector/.venv` (from `install-collector.sh`) |
| Sweep test (`e2e5`) | marked `// @needs snmpd` | `sudo apt install snmpd` (the test starts its own copy on 127.0.0.1:16161) |

A test whose needs are missing is reported as `SKIP`, not as a failure.

## Safety

- Every API test runs a **copy** of `backend/` from a temporary folder, on port **3998**, with an **empty database**
  and its own secret key. `backend/database.db`, `secret.key`, the `topoforge` service (port 3001) and the real
  NetBox / Zabbix are never used.
- Fake servers: NetBox on 127.0.0.1:8099, Zabbix on 127.0.0.1:8098, SSH / FortiGate devices on 127.0.0.11-16.
  If one of these ports is busy the run stops before starting anything.
- Each test starts with fresh servers, so tests do not depend on each other or on their order.
- The temporary folder is deleted at the end (unless `--keep`).

## Files

| File | Purpose |
|---|---|
| `run.sh` | Runs everything (see above) |
| `fakes/fake_netbox.js` | NetBox 4.x API with two sites (HQ, Branch), devices, interfaces, cables, VLANs, IPs; writable |
| `fakes/fake_zabbix.js` | Zabbix 7 JSON-RPC: hosts, items, history, trends, problems, acknowledge |
| `fakes/fake_devices.py` | SSH devices (IOS, NX-OS, Junos) from `collector/tests/recorded`, FortiGate REST |
| `e2e/e2e*.js` | One file per release; the header says what it covers (`// @title`), what it needs (`// @needs`) and extra server settings (`// @env`; `@FAKES@`, `@TMP@` and `@PATH@` are replaced with the fakes folder, the temporary folder and the current PATH; the server always runs with the same node as the tests) |

## Writing a new test

Copy the newest `e2e/e2e*.js`, keep the header lines, use `BASE` (http://127.0.0.1:3998), log in as
`admin` / `admin123` (fresh database) and end with `process.exit(fail ? 1 : 0)`. Paths come from the environment
`run.sh` sets: `TF_ROOT` (repository), `TF_BACKEND` (the backend copy), `TF_CFG`, `TF_TMP`, `TF_PY`.
