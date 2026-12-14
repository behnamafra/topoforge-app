# TopoForge Collector

Python worker that talks to network devices for TopoForge Device Discovery.
It **only collects**: diffing and writing to NetBox happen in the Node backend.

```
collector (this)                           backend (Node)
SSH / SNMP / REST  ->  facts/v1 JSON  ->   validate -> store -> (Phase 1+) diff -> approve -> NetBox
```

* Pull model: opens no ports; leases jobs from `http://127.0.0.1:<backend port>/api/internal/collector`.
* Auth: shared token in `collector.token` (created by the backend, mode 0600) in
  `$TOPOFORGE_CONFIG_DIR`, `/etc/topoforge` or `~/.config/topoforge` of the service user.
* At most one session per device; credentials arrive per job and are never logged.

## Supported devices

| Driver | Devices | Transport |
|---|---|---|
| `snmp` / `auto` | everything (v2c / v3) | SNMP, numeric OIDs, no MIBs |
| `ios` | Catalyst 9300/9500/3650/3850 (IOS-XE), 2960G/2960X/3750E (IOS) | SSH (Netmiko) |
| `nxos` | Nexus 5672UP/5696Q, 93180YC-FX | SSH (Netmiko) |
| `junos` | SRX1500 | SSH (Netmiko) |
| `fortigate` | FortiGate 200F/1100F/1200F | REST API token (read-only) |

## Phase 1: read-only inventory (job kind `facts`, collector 0.2.0+)

Every configured transport is tried; SSH / API results win, SNMP fills the gaps.
Only `show` commands, SNMP GET / GETBULK and HTTP GET are used: nothing is configured on a device.

| Driver | Commands / requests | Members reported |
|---|---|---|
| `snmp` (all) | ENTITY-MIB `entPhysicalTable` columns 4, 5, 7, 10, 11, 13 | chassis entries (stack units, FEX) |
| `ios` | `show version`, `show inventory`, `show switch` | stack units with role (active/standby/member) |
| `nxos` | `show version`, `show inventory`, `show fex` | each FEX, role `fex` |
| `junos` | `show version`, `show chassis hardware`, `show chassis cluster status` | cluster nodes, role primary/secondary (RG 0) |
| `fortigate` | `/api/v2/monitor/system/status`, `/api/v2/monitor/system/ha-peer` | HA units, role primary/secondary |

A rejected optional command (`show switch` on a 2960G, `show fex` without FEX, cluster status
on a standalone SRX) is normal and produces no warning.

Parsers live in `topoforge_collector/parsers/` and are pure functions. They are tested against
recorded outputs in `tests/recorded/<case>/`; add a sanitized output from your own device there
to lock its format in (`pytest tests/test_parsers.py`).

`paramiko` is pinned `<4`: version 4+ removed `diffie-hellman-group1/14-sha1` and `ssh-rsa`,
which IOS 12.2/15.0 (2960G, 3750E) require.

## Install

```bash
# online
bash collector/install-collector.sh

# offline: on an online machine with the SAME OS / arch / Python minor version
bash collector/install-collector.sh --bundle        # -> collector/wheels/
# copy collector/wheels/ to the offline server, then
bash collector/install-collector.sh --offline
```

The service runs as the same user as `topoforge.service` (it needs to read `collector.token`).

```bash
sudo systemctl status topoforge-collector
sudo journalctl -u topoforge-collector -f
```

Optional overrides in `/etc/topoforge/collector.env`:

```
TOPOFORGE_COLLECTOR_WORKERS=4      # parallel devices
TOPOFORGE_COLLECTOR_POLL_SEC=2
TOPOFORGE_COLLECTOR_LOG=INFO
```

## Device-side prerequisites

| Device | What to enable |
|---|---|
| Cisco IOS / IOS-XE / NX-OS | SNMP read-only community or v3 user; SSH user (privilege 15 or enable secret) |
| Juniper SRX | `set system services ssh`, SNMP (later phases: `set system services netconf ssh`) |
| FortiGate | System > Administrators > REST API Admin, read-only profile, trusted host = TopoForge server |

## Develop / test

```bash
cd collector
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt pytest
.venv/bin/python -m pytest -q tests
# optional, against a local snmpd:  TOPOFORGE_TEST_SNMP=127.0.0.1:1161:<community> pytest ...
```

If you change `topoforge_collector/normalize/schema.py`, regenerate the backend schema:

```bash
.venv/bin/python -m scripts.export_schema   # writes backend/modules/discovery/facts.v1.schema.json
```
