# TopoForge – Network Topology & Automation

![Version](https://img.shields.io/badge/Version-v9.8.0-2563EB)
![Node.js](https://img.shields.io/badge/Node.js-v20%2B-339933?logo=nodedotjs&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![SQLite](https://img.shields.io/badge/SQLite-better--sqlite3-003B57?logo=sqlite&logoColor=white)
![Python](https://img.shields.io/badge/Collector-Python%203.10%2B%20%C2%B7%20v0.6.0-3776AB?logo=python&logoColor=white)
![NetBox](https://img.shields.io/badge/NetBox-4.2%2B%20Bidirectional%20Sync-00A4EF)
![Zabbix](https://img.shields.io/badge/Zabbix-Monitoring-D40000)
![Web-SSH](https://img.shields.io/badge/Web--SSH-xterm.js%20%2B%20ssh2-10B981)
![tests](https://github.com/behnamafra/topoforge-app/actions/workflows/tests.yml/badge.svg)

**TopoForge** is a full-stack network topology, data-centre visualisation and live-operations platform. Network engineers design multi-site diagrams, model physical and logical links (Port-Channels with member ports, parallel links, bandwidth, failover paths), lay them out automatically, keep them in **bidirectional sync with NetBox**, overlay live **Ping**, **Zabbix** health and **link traffic**, open **in-browser SSH** sessions from the canvas, **discover devices** over SNMP, SSH and REST, and keep an encrypted **archive of device configurations** with diffs and change alerts.

---

## Table of Contents

- [Screenshots](#-screenshots)
- [Key Features](#-key-features)
- [What's New Since 6.8.1](#-whats-new-since-681)
- [Architecture](#-architecture)
- [Repository Structure](#-repository-structure)
- [Installation](#-installation)
- [Updating an Installation](#-updating-an-installation)
- [Device Discovery Collector](#-device-discovery-collector)
- [Configuration Reference](#-configuration-reference)
- [Data, Secrets, Backup & Migration](#-data-secrets-backup--migration)
- [NetBox Synchronisation Behaviour](#-netbox-synchronisation-behaviour)
- [SSH Access](#-ssh-access-web-ssh--desktop-clients)
- [API Overview](#-api-overview)
- [Tests & CI](#-tests--ci)
- [Keyboard Shortcuts](#-keyboard-shortcuts)
- [Security Notes](#-security-notes)
- [Troubleshooting](#-troubleshooting)
- [Documentation](#-documentation)
- [License](#-license)

---

## 📸 Screenshots


| Main Topology Canvas & Boundary Zones | Parallel Links & Line Styles (Straight / Curved / 90°) |
| :---: | :---: |
| ![Main Topology Canvas](docs/screenshots/main-canvas.png) | ![Parallel Links & Line Styles](docs/screenshots/link-styles.png) |

| NetBox Site Import | Global Quick Search (`Ctrl + K`) |
| :---: | :---: |
| ![NetBox Integration](docs/screenshots/netbox-import.png) | ![Quick Search](docs/screenshots/quick-search.png) |

| Device Discovery | Device Panel: Zabbix Health, Ping History, Configuration |
| :---: | :---: |
| ![Device Discovery](docs/screenshots/discovery.png) | ![Device Panel](docs/screenshots/device-panel.png) |

| Configuration History: Diff Between Two Versions | History of a Deleted Device (Time Left) |
| :---: | :---: |
| ![Configuration diff](docs/screenshots/configs-diff.png) | ![Configuration history of a deleted device](docs/screenshots/config-history.png) |

| Link Traffic Layer on a Custom Site |
| :---: |
| ![Link Traffic](docs/screenshots/link-traffic.png) |

---

## ✨ Key Features

### 🗺️ Interactive Topology Canvas
- **Drag-and-drop palette:** Cloud/WAN, Firewall, Router, L3 Switch, L2 Switch, FEX, Server and End Device nodes, plus Remote Site Peers.
- **Auto-layout engine** (selection or whole site, results snap to the grid):
  - **Hierarchical:** six tiers top-down (`Cloud → Router/Firewall → Switch L3 → Switch L2 → FEX → Servers/PCs`) with crossing reduction.
  - **Ring / WAN:** elliptical layout that places connected peers next to each other.
  - **Force-directed:** deterministic Fruchterman-Reingold simulation for meshes.
- **Context menus:** copy name / IP, open NetBox or management URL, open Web GUI, **Web SSH**, **External SSH (`ssh://`)**, device details, **Read device now**, **Refresh from NetBox**, **Back up config now**, duplicate, edit, delete; for links: colour, pattern and geometry switchers.
- **Smart guides and snap-to-grid** (24 units, hold `Alt` to bypass), **Align & Distribute** toolbar for multi-selections.
- **Per-site undo / redo** (50 steps, `Ctrl + Z` / `Ctrl + Y`), replayed to the backend, including NetBox cable changes.
- **Boundary zones and text notes** for DMZ, Core, VLAN and routing documentation.
- **Layers menu** to show or hide port labels, link labels, zones, notes, NetBox badges, Ping, Zabbix and **Link Traffic** overlays.
- **Custom sites:** draw a site from devices of **any** NetBox site (for example one service across the data centre and the branches); devices are found by search, their cabled connections are picked from NetBox, manual devices and links are allowed, and **nothing is written to NetBox**.
- **Last active site memory**, per-site pan / zoom memory and deep links (`?site=<id>`, `?site_slug=<netbox-slug>`).

### 🔗 Links, Port-Channels & Routing
- **Parallel links** between the same devices fan out automatically and never overlap.
- **Three geometries:** Straight, Curved (Bezier) and **90° Orthogonal**.
- **Global 90° router:** all orthogonal links of a site are routed together, with separate ports per link on each node edge, links between rows leaving vertically, parallel corridor tracks ordered to minimise crossings, U-shaped detours around devices, **line jumps** at the remaining crossings and collision-free port labels. Routes about 300 nodes / 525 links in roughly 13 ms; SVG and PNG exports use the same routes.
- **Port-Channels (LAG):** double-line rendering, member ports per side (picked from NetBox interfaces or typed), `Po1 (2x)` badges.
- **Capacity and utilisation:** nominal speed (`100M`-`100G`) and used bandwidth with a utilisation percentage on the canvas.
- **Seven colours** (Primary, Active, Failover, Critical, WAN, Tunnel, Default) and **Solid / Dashed / Dotted** patterns.

### 🔄 Bidirectional NetBox Integration
- **Site import:** devices, status, primary IPs, rack positions, cables and LAGs, with an automatic layered layout.
- **Background auto-sync** (default every 60 s) that is **safe while you edit**:
  - links are updated **in place** (stable IDs; open editors and undo history keep working),
  - a **snapshot guard** never removes objects changed after the sync started,
  - devices deleted in NetBox are **soft-deleted** first and removed only after a grace period (default 2 min) and two syncs,
  - auto-sync pauses for 45 s after any admin edit, and syncs of the same site never run in parallel.
- **Per-site sync status** on the canvas (last update, who or what triggered it, errors).
- **Device provisioning:** create devices in NetBox from TopoForge with duplicate-name protection, **rack capacity meters** (`Free U / Total U`), a **rack-unit picker** that locks occupied units based on device height, and front / rear mounting.
- **Cable sync:** creating, editing or deleting links writes NetBox cables, including **one cable per Port-Channel member pair** and **inter-site cables** through Remote Site Peers.
- **TLS verification** of the NetBox certificate (optional) with an internal **CA file**.

### 🛰️ Device Discovery
- Reads real devices over **SNMP v2c / v3**, **SSH** (Netmiko) and the **FortiGate REST API**: Cisco **IOS-XE** (Catalyst 9300 / 9500 / 3650 / 3850), legacy **IOS** (2960G / 2960X / 3750E, including old SSH algorithms), **NX-OS** (Nexus 5600 / 9300), **Junos** (SRX) and **FortiOS** (FortiGate, several VDOMs).
- **Credential profiles** encrypted at rest and write-only from the UI, **credential rules by brand**; **targets** created by hand or imported from a site.
- **Inventory runs and drift report** against NetBox: model, serial, OS, stack / HA / cluster members, interfaces, LAGs, VLANs, IP addresses, LLDP / CDP neighbours.
- **Change sets** with per-field policies: reviewed changes (devices, interfaces, IPs, VLANs, cables, IP re-assignment) are applied to NetBox as **background jobs** with retries and progress.
- **New devices inbox:** devices found by neighbour crawling or **subnet sweeps**, created in NetBox after approval.
- **Read device now** from the canvas: read → automatic NetBox changes → topology update.
- **Continuous operation:** per-site **schedules**, stale marking, in-app **alerts** (bell in the top bar), retention settings.
- A Python **collector** that pulls jobs from the backend (no listening ports), with leases, retries, one session per device and strict, versioned data contracts (`facts/v1`, `config/v1`).

### 🗄️ Configuration Archive & Config History
- **Backups** of IOS / IOS-XE and NX-OS (`show running-config`, enable mode when an enable secret is set), Junos (`show configuration | display set`) and FortiGate (REST backup of all VDOMs), read-only.
- A **new version only when the configuration changed**: secrets hidden and volatile lines (timestamps, `ntp clock-period`, re-encrypted FortiOS `ENC` values…) ignored before comparing.
- Versions stored **encrypted** (AES-256-GCM) in TopoForge's own database; **no Ansible or other server** needed.
- **Config history of every device** (Device Discovery › Configs):
  - a list of **versions** with the time, lines added / removed against the previous version (`+3 −1`), size, how often it was seen again, and **Kept until** (or *kept* for the newest versions);
  - **compare any two versions** (one column or side by side, changed lines paired) and **view** any version;
  - **download** a version; passwords, keys and communities are shown as `•••`, the full text only in the admin download (audit log);
  - the **device panel** shows the last change (`+added −removed`), last backup and number of versions, with **History & diff** and **Back up now** buttons.
- **Schedules › Back up configs**, alerts **`config_changed`** (+added −removed) and **`config_failed`**, **Back up config now** from the canvas and the device panel.
- **Retention:** 90 days, always the newest 10 per device (both settings); every version shows when it will be deleted.
- **History of deleted devices:** removing a device from Discovery keeps its config history under **Deleted devices** (view, compare, download) with **"gone in N days"** and the exact date; a new target with the **same name continues the history**; **Delete history** (admin, audited) ends it at once.

### 📡 Live Monitoring
- **Ping:** ICMP (3 echoes per check: real packet loss and average latency) with TCP fallback (URL port, then **configurable ports**, default 443, 80, 22) or pure TCP mode; **down after N failed checks** in a row (no flapping); one check per address; **24 h history**; probe-traffic estimate.
- **Zabbix:** active problems matched to nodes by IP, hostname or short name; red and amber colouring of nodes **and attached links**; problems list across all sites; API token or username / password.
- **Link traffic layer (weathermap):** every link with ports coloured by its utilisation from Zabbix (Port-Channels: LAG interface or sum of members), rate / speed badges, thresholds set by admins.
- **Device panel:** select a device to see Zabbix health (CPU, memory, temperature, uptime, latency, loss) with 1 h / 24 h / 7 d charts, open problems with **acknowledge / close**, interface traffic, canvas links, inventory, **TopoForge ping history** and **configuration backups**; item-mapping rules per Zabbix template.

### 🖥️ SSH Console Access
- **Multi-tab Web-SSH** (`xterm.js` + `ssh2` over an authenticated WebSocket): password, keyboard-interactive and PEM key authentication, modern and legacy algorithms, minimise-to-dock while sessions stay alive; admin-only by default with subnet / port allow-lists and trust-on-first-use host keys.
- **External SSH** via the `ssh://` protocol handler (MobaXterm, Windows OpenSSH, Terminal.app, xdg-open).

### 🌐 Multi-Site
- **Multi-Site Overview:** graph of all sites and inter-site circuits (reciprocal links merged into `↔` paths), draggable cards, zoom; layout saved on the server for everyone.
- **Network Map:** every site with all of its devices and the links between sites.
- **Remote Site Peers** with jump-to-peer navigation and optional reciprocal links.

### 🛡️ Security, Audit & Export
- **Admin / Viewer roles**, enforced on the server for every request.
- **Sessions that can be ended:** a password change, an admin, or **Sign Out Other Devices** ends sessions; idle sign-out; the user list shows how many devices each user is signed in on.
- **Encrypted secrets:** NetBox token, Zabbix credentials, session signing key, device credentials and configuration backups are stored with **AES-256-GCM**; the key lives outside the application folder.
- **Backend on 127.0.0.1** by default: only nginx and the local collector reach it.
- **Audit log** of logins (including failures), topology changes, NetBox operations, Web-SSH sessions, discovery actions, session ends and configuration downloads; never contains secrets.
- **Secrets check** (`scripts/check-secrets.sh`) for the repository, as a git hook and in CI.
- **Export:** PNG (2x), SVG and portable JSON layouts (re-importable as a new site).
- **Quick Search** (`Ctrl + K`) across devices, IPs, ports, links, zones and sites.

---

## 🆕 What's New Since 6.8.1

| Version | Change |
| :--- | :--- |
| up to 8.4.0 | Device Discovery phases 1-5 (inventory and drift report, change sets, interfaces / VLANs / IPs, cabling from LLDP / CDP, new devices and sweeps), apply as background jobs, credential rules by brand, IP re-assignment, **Read device now**, **Refresh from NetBox**, per-site sync status |
| 9.0.x | Discovery phase 6: per-site **schedules**, **alerts** (bell), stale marking, retention |
| 9.1.0 – 9.3.0 | **Device panel:** Zabbix health and charts, problems with acknowledge, interfaces and links, item mapping rules |
| 9.4.0 | **Custom sites** drawn from devices of any NetBox site (nothing written to NetBox) |
| 9.5.0 | **Link traffic layer** (weathermap) from Zabbix |
| 9.5.1 / 9.5.2 | **Tests in the repository** (`tests/run.sh`) and **GitHub Actions** |
| 9.6.0 | Security: sessions can be ended, backend on 127.0.0.1, NetBox **TLS verification** and CA file, **secrets check** |
| 9.6.1 / 9.6.2 | **Ping:** several echoes per check, down after N failures, configurable TCP ports, one check per address, 24 h history |
| 9.7.0 / 9.7.1 | **Configuration archive and config history** (collector 0.6.0): versions only on change, diff, alerts, retention; deleted devices keep their history, same name continues it |
| 9.8.0 | **Frontend restructure:** shared helpers, folders by feature, `App.jsx` split from ~2,550 to ~700 lines (no change in behaviour) |

Full history: [`CHANGELOG.md`](CHANGELOG.md).

---

## 🏗️ Architecture

```text
 Browser (React SPA)
      │  HTTP(S) / WebSocket
      ▼
 nginx :8080 ──── /            → static files (/var/www/topoforge)
      │        └─ /api/, /api/ssh-ws → 127.0.0.1:3001
      ▼
 Node.js backend (Express 5, better-sqlite3), listens on 127.0.0.1:3001
   ├─ REST API, auth, sessions, audit  ┌──────────────► NetBox (REST, optional TLS check)
   ├─ NetBox sync loop  ───────────────┤
   ├─ Ping monitor + history ───────── │ ──────────────► devices (ICMP / TCP)
   ├─ Zabbix poller, link traffic ─────┴──────────────► Zabbix (JSON-RPC)
   ├─ Web-SSH bridge ─────────────────────────────────► devices (SSH)
   ├─ Discovery: queue, schedules, alerts, change sets
   ├─ Configuration archive (encrypted versions, diff)
   └─ Internal collector API (loopback only)
          ▲  lease jobs (probe, facts, config, sweep) / post results
          │
 Python collector 0.6.0 (systemd) ────────────────────► devices (SNMP / SSH / REST)

 SQLite: backend/database.db          Key + token: /etc/topoforge or ~/.config/topoforge
```

- **Node** owns all state, the job queues and every NetBox write. **Python** only collects from devices and never talks to NetBox.
- The collector opens no ports: it leases jobs from the backend over loopback.

---

## 📁 Repository Structure

```text
topoforge-app/
├── install.sh                           # Installer (online / --offline, nginx, systemd, collector)
├── CHANGELOG.md
├── deploy/
│   ├── topoforge.service.template       # Backend systemd unit
│   └── nginx-topoforge.conf.template    # nginx site (SPA, /api/ proxy, WebSocket)
├── scripts/
│   ├── export-offline.sh                # Offline bundle (--include-db, --include-key)
│   └── check-secrets.sh                 # Finds databases, keys and tokens in the repository (--staged, --install-hook)
├── .github/workflows/tests.yml          # CI: secrets check, build, unit and API tests on every push
├── tests/
│   ├── run.sh                           # Test runner (own backend copy on port 3998, empty database)
│   ├── e2e/                             # API tests, one per release (e2e5 … e2e971)
│   └── fakes/                           # Fake NetBox, Zabbix, SSH / FortiGate devices, ping
├── docs/
│   └── screenshots/
├── backend/
│   ├── server.js                        # Express + WebSocket (/api/ssh-ws); TOPOFORGE_HOST:PORT
│   ├── db/database.js                   # Schema, auto-initialisation, additive migrations
│   ├── middleware/auth.js               # Tokens, sessions (auth_sessions), role guards
│   ├── services/
│   │   ├── netbox.service.js            # NetBox client, layout, cable / device sync
│   │   ├── customSite.service.js        # Custom sites (no NetBox writes)
│   │   ├── settings.service.js          # Settings store with transparent encryption
│   │   ├── crypto.service.js            # AES-256-GCM, key and collector-token files
│   │   ├── tls.service.js               # NetBox TLS verification, CA file
│   │   ├── auditLog.service.js          # Audit middleware and events
│   │   └── sshTerminal.service.js       # WebSocket-to-SSH PTY bridge
│   ├── routes/                          # auth, users, topology, netbox, audit, webssh
│   └── modules/
│       ├── ping/                        # Ping monitor, history, output parser
│       ├── zabbix/                      # Zabbix poller, device panel, link traffic
│       ├── discovery/                   # Credentials, targets, jobs, runs, change sets, schedules, alerts
│       └── configs/                     # Configuration archive (jobs, versions, secrets, diff, retention)
├── collector/
│   ├── topoforge_collector/             # main, client, runner, sweep, drivers/, parsers/, normalize/
│   ├── tests/                           # 121 tests incl. fake SSH devices and recorded outputs
│   ├── deploy/topoforge-collector.service.template
│   ├── install-collector.sh             # Online, --bundle (download wheels), --offline
│   └── requirements.txt
└── frontend/src/                        # see frontend/src/README.md
    ├── App.jsx, AppModals.jsx           # Shared state and layout; every dialog
    ├── api/                             # client.js (token, 401), request.js (makeApi, getJson)
    ├── components/                      # Shared: layout, auth, icons, ui/styles.js
    ├── features/
    │   ├── topology/                    # canvas/, modals/, hooks/ (mouse, keyboard, pan/zoom, layers, export…)
    │   ├── discovery/  configs/         # Device Discovery dialog and tabs; configuration archive
    │   ├── zabbix/  ping/  netbox/      # Integrations and their state hooks
    │   └── admin/  webssh/              # Users, audit log; Web-SSH
    ├── hooks/                           # useAuth, useIdleSignOut, useTopology, useUndoRedo
    ├── utils/                           # time, autoLayout, alignment, linkGeometry, orthoRouter, exportDiagram, bandwidth
    └── constants/
```

---

## 🚀 Installation

### Prerequisites

| Item | Requirement |
| :--- | :--- |
| OS | Linux with systemd (Ubuntu / Debian recommended), `sudo` access |
| Node.js | v20 or v22 |
| Build tools | `build-essential`, `python3` (only to compile `better-sqlite3`) |
| Python | 3.10+ with `python3-venv` (for the discovery collector) |
| nginx | Recommended (skipped automatically if missing); must run on the same server as the backend |
| Network | Clients → nginx; server → NetBox / Zabbix (HTTPS); server → devices (SSH 22, SNMP 161/udp, ICMP, FortiGate HTTPS) |

```bash
sudo apt update && sudo apt install -y git nginx build-essential python3 python3-venv
```

### Option 1: Online Installation (Recommended)

```bash
git clone https://github.com/behnamafra/topoforge-app.git ~/topoforge-app
cd ~/topoforge-app
./install.sh --port 8080
```

`install.sh` installs backend and frontend dependencies, builds the frontend into `/var/www/topoforge`, creates and starts `topoforge.service`, configures nginx, and installs the discovery collector.

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--port <PORT>` | `8080` | nginx listening port |
| `--server-name <HOST>` | `_` | nginx `server_name` |
| `--offline` | off | Use bundled `node_modules`, `dist/` and collector wheels; no downloads |
| `--skip-nginx` | off | Do not configure nginx (own reverse proxy) |
| `--skip-collector` | off | Do not install the discovery collector |

```bash
sudo systemctl status topoforge topoforge-collector
```

Open `http://<server>:8080`, log in with **`admin` / `admin123`** and **change the password immediately** (Users panel).

### Option 2: Offline / Air-Gapped Server

Build the bundle on a connected machine with the **same OS, CPU architecture, Node.js major version and Python minor version**:

```bash
cd ~/topoforge-app
bash collector/install-collector.sh --bundle          # download Python wheels into collector/wheels/
(cd frontend && npm install && npm run build)          # make sure dist/ is current
```

| Command | Bundle contains | Output |
| :--- | :--- | :--- |
| `scripts/export-offline.sh` | Application only (fresh install) | `~/topoforge-offline-v<version>.tar.gz` |
| `scripts/export-offline.sh --include-db` | + database; encrypted secrets need the key copied separately | same name |
| `scripts/export-offline.sh --include-db --include-key` | + encryption key: everything works on the target | `~/topoforge-offline-v<version>-WITH-SECRETS.tar.gz` (mode 0600) |

Stop the service before exporting with a database so the SQLite WAL is flushed:

```bash
sudo systemctl stop topoforge
~/topoforge-app/scripts/export-offline.sh --include-db --include-key
sudo systemctl start topoforge
```

On the offline server:

```bash
tar -xzf topoforge-offline-v*.tar.gz
cd topoforge-app
./install.sh --offline --port 8080
rm ../topoforge-offline-v*.tar.gz       # especially a WITH-SECRETS bundle
```

`install.sh` restores a bundled key into the config directory before the backend starts. It never overwrites a different existing key; in that case it stops and asks you to decide. If Node.js on the target has a different ABI, `better-sqlite3` is rebuilt from local headers without internet access.


### Option 3: Manual Installation

<details>
<summary>Backend, systemd, frontend and nginx by hand</summary>

```bash
cd ~/topoforge-app/backend && npm install
cd ~/topoforge-app/frontend && npm install && npm run build
sudo mkdir -p /var/www/topoforge && sudo cp -r dist/. /var/www/topoforge/
```

`/etc/systemd/system/topoforge.service`:

```ini
[Unit]
Description=TopoForge Network Topology Backend
After=network.target

[Service]
Type=simple
User=netbox
WorkingDirectory=/home/netbox/topoforge-app/backend
ExecStart=/usr/bin/node /home/netbox/topoforge-app/backend/server.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production
Environment=PORT=3001
# Environment=TOPOFORGE_HOST=127.0.0.1   (default; 0.0.0.0 only for a collector on another server)

[Install]
WantedBy=multi-user.target
```

`/etc/nginx/sites-available/topoforge`:

```nginx
server {
    listen 8080;
    server_name _;

    root /var/www/topoforge;
    index index.html;
    client_max_body_size 20M;

    location / {
        try_files $uri $uri/ /index.html;
    }

    # In-browser SSH terminal (long-lived WebSocket)
    location /api/ssh-ws {
        access_log off;
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    location /api/ {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
    }
}
```

```bash
sudo ln -sf /etc/nginx/sites-available/topoforge /etc/nginx/sites-enabled/topoforge
sudo systemctl daemon-reload && sudo systemctl enable --now topoforge
sudo nginx -t && sudo systemctl reload nginx
```

Then install the collector as described below.
</details>

---

## ⬆️ Updating an Installation

Releases are delivered as self-contained **patch scripts** (dry run, backup to `.patch-backup-*`, apply, syntax checks and self-tests, frontend build, version bump, CHANGELOG entry). Apply them **in order**, first on the test server, then on the offline server:

```bash
cd ~/topoforge-app
bash topoforge-<name>-<version>.sh        # prints "Already applied" if run twice
sudo cp -r frontend/dist/. /var/www/topoforge/
sudo systemctl restart topoforge          # and topoforge-collector when the script says so
bash tests/run.sh                         # optional but recommended
git add -A && git commit -m "..." && git tag -a v<version> -m "TopoForge <version>"
```

The offline server cannot build the frontend: copy the built `frontend/dist` from the test server. Schema migrations are additive and run at startup; to roll back, `git revert` the release commits, rebuild and restart (the database is not rolled back; older versions ignore newer tables).

---

## 🛰️ Device Discovery Collector

The collector is installed by `install.sh`. To install or reinstall it on its own:

```bash
cd ~/topoforge-app
bash collector/install-collector.sh                  # online: creates collector/.venv and the systemd service
bash collector/install-collector.sh --bundle         # on an online machine: download wheels for offline use
bash collector/install-collector.sh --offline        # on the offline server: install from collector/wheels/
```

| Option | Effect |
| :--- | :--- |
| `--user <name>` | Service user (must be the same user as `topoforge.service`; default: the installing user) |
| `--no-service` | Install the virtual environment only, without the systemd unit |

Capabilities of collector **0.6.0**: `probe`, `facts` (inventory), `sweep` (subnet sweeps), `config` (configuration backups). After updating the code, restart it: `sudo systemctl restart topoforge-collector`.

### First Connectivity Test

1. **User menu → Device Discovery** (admins). The header badge must show the collector **online**.
2. **Credentials:** create profiles, for example `campus-snmp-v3`, `campus-ssh-ro`, `fortigate-api`. Secrets are write-only.
3. **Targets:** add devices by hand, or **Import \<site\>** to create a target for every device with a NetBox primary IP.
4. Keep the driver on `auto`: with an SNMP credential the platform is detected automatically.
5. Press **Test**. Hostname, vendor, platform, OS version, model and serial appear within seconds; failed transports are listed as warnings.
6. **Configs › Back up \<site\>** stores the first configuration versions; tick **Back up configs** in **Schedules** to keep them current.

### Device-Side Prerequisites

| Device | Requirement |
| :--- | :--- |
| Cisco IOS / IOS-XE | SNMP read-only community or v3 user; SSH user (privilege 15, or privilege 1 + enable secret on the credential; configuration backups need privilege 15 or the enable secret); VTY ACL allowing the TopoForge server |
| Cisco NX-OS | SNMP; SSH user with role `network-operator` |
| Juniper SRX | `set system services ssh`; SNMP |
| FortiGate | REST API admin with a read-only profile that can read System (needed for the configuration backup), not limited to one VDOM; trusted host = TopoForge server |

---

## ⚙️ Configuration Reference

Settings made in the UI (NetBox, Zabbix, Ping, Discovery, users) are stored in the database. Environment variables:

| Variable | Component | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `PORT` | Backend | `3001` | Backend HTTP port (update nginx `proxy_pass` too) |
| `TOPOFORGE_HOST` | Backend | `127.0.0.1` | Listening address; `0.0.0.0` only for a collector on another server (with a firewall) |
| `TOPOFORGE_CONFIG_DIR` | Backend, collector | `/etc/topoforge` if writable, else `~/.config/topoforge` | Location of `secret.key` and `collector.token` |
| `TOPOFORGE_SECRET_KEY` | Backend | – | Encryption key (32 bytes, base64 or 64 hex chars); overrides `secret.key` |
| `TOPOFORGE_COLLECTOR_TOKEN` | Backend, collector | – | Shared collector token; overrides `collector.token` |
| `TOPOFORGE_SYNC_GRACE_MS` | Backend | `120000` | Grace period before a device missing from NetBox is removed |
| `TOPOFORGE_BACKEND_URL` | Collector | `http://127.0.0.1:3001` | Backend address (set by the unit file) |
| `TOPOFORGE_COLLECTOR_WORKERS` | Collector | `4` | Devices processed in parallel |
| `TOPOFORGE_COLLECTOR_POLL_SEC` | Collector | `2` | Lease polling interval |
| `TOPOFORGE_COLLECTOR_LOG` | Collector | `INFO` | Log level |

Backend variables go into `topoforge.service` (`Environment=...`, then `systemctl daemon-reload`); collector overrides can be placed in `/etc/topoforge/collector.env`.

| UI setting | Default | Range |
| :--- | :--- | :--- |
| NetBox auto-sync interval | 60 s | 5–3600 s |
| NetBox TLS verification / CA file | off / – | on, off / absolute path of a PEM file |
| Ping interval / timeout / mode | 30 s / 2000 ms / auto | 5–3600 s / 500–10000 ms / auto, icmp, tcp |
| Ping echoes per check / down after / TCP ports / history | 3 / 2 failed checks / 443, 80, 22 / 24 h | 1–5 / 1–5 / up to 5 ports / 1–168 h |
| Zabbix interval / minimum severity | 30 s / Warning | 10–3600 s / 0–5 |
| Link traffic thresholds | warning 50 %, critical 80 % | – |
| Sign-out after inactivity | 30 min | 0 (off) or 5–1440 min |
| Keep config versions / but always the newest | 90 days / 10 | 7–3650 days / 1–1000 |
| Stale after / keep resolved alerts / keep history | 30 / 90 / 30 days | Discovery › Schedules |

---

## 💾 Data, Secrets, Backup & Migration

| What | Where | In Git? |
| :--- | :--- | :--- |
| Source code, templates, scripts, tests | repository | ✅ |
| Database (`database.db`, `-wal`, `-shm`) incl. encrypted configuration backups | `backend/` | ❌ |
| Encryption key `secret.key`, `collector.token` | `/etc/topoforge/` or `~/.config/topoforge/` | ❌ |
| `node_modules/`, `frontend/dist/`, `collector/.venv/`, `collector/wheels/`, `.patch-backup*/`, bundles | local | ❌ |

`bash scripts/check-secrets.sh` reports anything from the ❌ rows that ended up in the repository; `--install-hook` runs it before every commit.

**Fresh start:** the database, all tables, the encryption key and the default `admin` / `admin123` account are created automatically on first start. Schema migrations are additive and run at every start.

**Encryption key:** the database and `secret.key` belong together. Without the key, the NetBox token, Zabbix credentials, device credentials and **configuration backups** cannot be decrypted (topology and users are not affected). Back the key up **separately** from the database.

**Backup (online, consistent):**

```bash
DEST=/var/backups/topoforge; sudo mkdir -p $DEST
sqlite3 ~/topoforge-app/backend/database.db ".backup '$DEST/topoforge-$(date +%F).db'"
sudo cp /etc/topoforge/secret.key $DEST/ 2>/dev/null || cp ~/.config/topoforge/secret.key $DEST/
sudo chmod 600 $DEST/*
```

**Migration to a new server:** use `export-offline.sh --include-db --include-key` (see [Option 2](#option-2-offline--air-gapped-server)), or copy the database **and** `secret.key` by hand with both services stopped. JSON export is a per-site layout copy, not a backup.

---

## 🔄 NetBox Synchronisation Behaviour

| Situation | Result |
| :--- | :--- |
| Device or cable added in NetBox | Appears at the next sync |
| Device deleted in NetBox | Marked missing, removed after the grace period **and** two syncs |
| Device reappears before removal | Mark cleared automatically |
| You edit while a sync runs | Your change wins: rows changed after the sync started are never removed |
| Manual (non-NetBox) devices, user-created remote peers | Never removed by sync |
| Link edited in TopoForge between NetBox devices with ports | NetBox cable created / updated / deleted immediately |
| Canvas positions, zones, notes, link styles | TopoForge only; never overwritten by sync |
| Custom site | Device data refreshed from NetBox; missing devices / cables only marked; **nothing written to NetBox** |

Name NetBox **device roles** clearly (`core`, `access`, `firewall`, …): the role is the main signal for the node type and the hierarchical layout.

---

## 🔐 SSH Access (Web-SSH & Desktop Clients)

### In-Browser Web-SSH

1. Right-click a device → **Web SSH (In-Browser)**. The NetBox primary IP is pre-filled.
2. Enter username and password, or expand **Authenticate with Private Key (PEM)**.
3. `+` opens more tabs; `-` minimises the console to a dock while sessions stay alive; `Ctrl + Shift + C` copies.

Connections are made **from the TopoForge server**. Credentials are never stored. Web-SSH is admin-only by default; **Web-SSH Security** sets the allowed subnets and ports and whether viewers may use it. Host keys are trusted on first use and changed keys are refused. Every session is recorded in the audit log (`SSH_CONNECT`, `SSH_DISCONNECT`, `SSH_FAILED`, `SSH_DENIED`).

### External SSH (`ssh://`)

**macOS** handles `ssh://` natively; **Linux** uses `xdg-open` and the registered client.

**Windows** needs a per-user protocol handler. Use the validated handler below: it accepts only a host name or IP address, so a crafted `ssh://` link from a web page cannot inject commands.

```powershell
# 1) Save as %LOCALAPPDATA%\TopoForge\ssh-handler.ps1
param([string]$Url)
$h = ($Url -replace '^ssh://', '') -replace '/+$', ''
if ($h -notmatch '^[A-Za-z0-9.\-]+(:[0-9]{1,5})?$' -and $h -notmatch '^\[[0-9A-Fa-f:]+\]$') {
    Write-Host "Rejected URL: $Url"; Read-Host 'Press Enter'; exit 1
}
$port = 22
if ($h -match '^(.+):([0-9]{1,5})$' -and $h -notmatch '^\[') { $h = $Matches[1]; $port = $Matches[2] }
$u = Read-Host "Username for $h"
ssh -p $port "$u@$h"
# MobaXterm instead: & "C:\Tools\MobaXterm.exe" -newtab "ssh -p $port $u@$h"
```

```powershell
# 2) Register the handler (current user, no admin rights)
$ps1 = "$env:LOCALAPPDATA\TopoForge\ssh-handler.ps1"
New-Item -Path 'HKCU:\Software\Classes\ssh\shell\open\command' -Force | Out-Null
Set-ItemProperty -Path 'HKCU:\Software\Classes\ssh' -Name '(Default)' -Value 'URL:SSH Protocol'
New-ItemProperty -Path 'HKCU:\Software\Classes\ssh' -Name 'URL Protocol' -Value '' -PropertyType String -Force | Out-Null
Set-ItemProperty -Path 'HKCU:\Software\Classes\ssh\shell\open\command' -Name '(Default)' -Value ("powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$ps1`" `"%1`"")
```

To remove it: `Remove-Item -Recurse HKCU:\Software\Classes\ssh`.

---

## 🔌 API Overview

All endpoints are under `/api`; send `Authorization: Bearer <token>`. Errors are returned as `{ "error": "..." }`.

| Method | Endpoint | Access | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/auth/login` | Public | Log in, returns `{ token, user }` (token valid 7 days unless the session is ended) |
| `GET` | `/api/auth/me` | Auth | Current user |
| `GET / POST` | `/api/auth/sessions`, `/api/auth/logout-others` | Auth | Your sessions; sign out other devices |
| `GET` | `/api/sites`, `/nodes`, `/links`, `/zones`, `/annotations` | Auth | Topology data of all sites |
| `POST / PUT / DELETE` | `/api/sites`, `/nodes`, `/links`, `/zones`, `/annotations` | Admin | Manage topology (nodes with optional NetBox registration; links with cable sync) |
| `GET / POST` | `/api/sites/:id/custom/*` | Admin | Custom sites: search NetBox devices, add devices, connections |
| `GET / PUT` | `/api/overview-layout` | Auth / Admin | Multi-Site Overview positions and zoom |
| `GET / POST` | `/api/netbox/*` | Admin | Config (incl. TLS), test, sites, import, sync, interfaces, rack metadata, name check |
| `GET / POST / PUT` | `/api/ping/*` | Auth / Admin | Status, history per node; run; configuration |
| `GET / POST / PUT` | `/api/zabbix/*` | Auth / Admin | Status, device panel, link traffic; config, test, sync, item mapping, acknowledge |
| `GET / POST / PUT / DELETE` | `/api/discovery/*` | Admin | Collector status, credentials, targets, runs, change sets, new devices, schedules, alerts |
| `GET / POST / DELETE` | `/api/configs/*` | Admin (panel summary: Auth) | Configuration archive: devices, versions, diff, download, back up, deleted devices |
| `POST` | `/api/internal/collector/*` | Collector only | Lease jobs, post results (loopback + token; 404 otherwise) |
| `GET / POST / PUT / DELETE` | `/api/users` | Admin | Users and roles; sessions and end sessions |
| `GET / DELETE` | `/api/audit-logs` | Admin | Search / purge audit log |
| `WS / WSS` | `/api/ssh-ws?ticket=...` | Auth | Web-SSH terminal stream (one-time ticket) |

Full reference: **TF-02 Data Model & Backend API**.

---

## 🧪 Tests & CI

```bash
bash tests/run.sh              # unit tests + all API tests (about 6 minutes)
bash tests/run.sh --unit       # unit tests only
bash tests/run.sh e2e970       # one test; --list shows them all; --keep keeps the logs
```

- The runner uses its own copy of the backend on port **3998** with an empty database and fake **NetBox**, **Zabbix**, SSH / FortiGate **devices** and `ping`; the real database and services are never touched.
- **Unit tests:** pure backend logic (`backend/**/*.test.js`), collector pytest (`collector/.venv/bin/pip install pytest` once), secrets check.
- **API tests:** one per release in `tests/e2e/` (18 today), including the real collector where needed.
- **GitHub Actions** (`.github/workflows/tests.yml`) runs the secrets check, builds the frontend and runs all tests on every push and pull request; failed runs attach their logs.

Details: **TF-13 Testing & CI** and [`tests/README.md`](tests/README.md).

---

## ⌨️ Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Ctrl + K` / `Cmd + K` | Quick Search |
| `Ctrl + Z` / `Cmd + Z` | Undo (admin) |
| `Ctrl + Y` / `Ctrl + Shift + Z` | Redo (admin) |
| `Ctrl + Shift + C` | Copy selection in Web-SSH |
| `Space + Drag` | Pan |
| `Alt + Drag / Resize` | Bypass snap-to-grid and guides |
| `Ctrl + Scroll` | Zoom |
| `Shift + Click` | Add to / remove from selection |
| `Delete` / `Backspace` | Delete selection (admin) |
| `Esc` | Clear selection, close dialogs and the device panel, cancel link drawing |

---

## 🛡️ Security Notes

| Area | Behaviour |
| :--- | :--- |
| Passwords | scrypt hashes; default `admin` / `admin123` must be changed after first login |
| Sessions | HMAC-signed tokens with a server-side session; ended on password change, by an admin or with Sign Out Other Devices; idle sign-out; role re-checked on every request |
| Secrets | AES-256-GCM, key outside the application folder; write-only in the UI |
| Configuration backups | Encrypted; secrets hidden in pages and diffs; full text only through the admin download (audited) |
| Backend | Listens on 127.0.0.1 (`TOPOFORGE_HOST`) |
| NetBox TLS | Certificate check and CA file available (off by default) |
| Web-SSH | Admin-only by default, subnet / port allow-lists, trust-on-first-use host keys, one-time WebSocket ticket |
| Collector API | Loopback only, rejected when proxy headers are present, shared token |
| Repository | `scripts/check-secrets.sh` as a git hook and in CI |
| Audit | Logins, changes, NetBox, SSH sessions, discovery actions, session ends, configuration downloads; no secrets |

**Hardening checklist:**

- Terminate **TLS** on nginx; without it, tokens and SSH passwords cross the network in clear text.
- Keep the backend on **127.0.0.1** (check with `ss -ltnp | grep 3001`) and nginx on the same server.
- Turn on **Verify TLS certificate** for NetBox (with a CA file for an internal CA).
- Give every person a named account; use **Viewer** wherever possible; keep Web-SSH for viewers off unless needed.
- Back up `secret.key` separately; keep it and the database backups at mode 600.
- Use least-privilege NetBox / Zabbix tokens and read-only device accounts for discovery; limit the FortiGate API admin's Trusted Hosts to the TopoForge server.
- Install the secrets check: `bash scripts/check-secrets.sh --install-hook`.

**Known limitations:** there is no login throttling; CORS is open; the token is kept in `localStorage`; NetBox TLS verification is off until you turn it on. See **TF-08 Security, Auth & Audit**.

---

## 🧰 Troubleshooting

| Symptom | Fix |
| :--- | :--- |
| `502 Bad Gateway` | `journalctl -u topoforge -n 50`; check `PORT`, `TOPOFORGE_HOST` and that nginx `proxy_pass` is `http://127.0.0.1:3001` |
| Backend exits at start: port in use | Another process has port 3001 (`ss -ltnp \| grep 3001`) |
| `better-sqlite3` error after a Node upgrade | `cd backend && npm rebuild better-sqlite3` |
| Device deleted in NetBox stays on the canvas | Check auto-sync is enabled; wait two syncs and the grace period |
| Link has no NetBox cable | Both ends must be NetBox devices with ports set; check the toast or audit log (custom sites never write cables) |
| NetBox test: certificate not trusted | Add the CA file in NetBox settings › TLS, or turn verification off |
| Web-SSH drops after ~60 s idle | `proxy_read_timeout 3600s` on the WebSocket location |
| Collector shows offline | Both services must run as the same user: `systemctl status topoforge-collector` |
| Configs: "No collector 0.6.0 or newer is online" | Update the code and `sudo systemctl restart topoforge-collector` |
| Config backup refused on IOS | SSH user needs privilege 15, or an enable secret on the credential |
| Config backup refused on FortiGate (HTTP 403) | API admin profile needs read access to System and must not be limited to one VDOM |
| Switches log "login failed" from the TopoForge server | Ping TCP fallback reached port 22: remove 22 from Ping › TCP ports, or allow ICMP |
| `no matching key exchange` on old switches | Reinstall the collector (paramiko must be 3.x) |
| NetBox / Zabbix fail after migration; log shows `Cannot decrypt` | `secret.key` was not copied: copy it or re-enter the secrets |
| `install.sh` stops: different encryption key | Decide which key belongs to the database; move the other aside and re-run |
| A patch script says "the patch does not fit these files" | Nothing was changed; send its output (a local edit differs from the release) |


---

## 📚 Documentation

The technical documentation set (Word and PDF) covers the system in 13 documents:

| # | Document | # | Document |
| :--- | :--- | :--- | :--- |
| TF-01 | System Overview & Architecture | TF-08 | Security, Auth & Audit |
| TF-02 | Data Model & Backend API | TF-09 | Deployment & Operations |
| TF-03 | Topology Canvas & Frontend | TF-10 | Device Discovery |
| TF-04 | Links & Routing | TF-11 | Device Panel |
| TF-05 | NetBox Integration (incl. custom sites) | TF-12 | Configuration Archive |
| TF-06 | Monitoring: Ping, Zabbix, Link Traffic | TF-13 | Testing & CI |
| TF-07 | Web-SSH & Remote Access | | |

---

## 📄 License

This project is maintained by [@behnamafra](https://github.com/behnamafra).
