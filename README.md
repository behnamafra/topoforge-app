# TopoForge

![Version](https://img.shields.io/badge/Version-v6.8.1-2563EB)
![Node.js](https://img.shields.io/badge/Node.js-v20%2B-339933?logo=nodedotjs&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![SQLite](https://img.shields.io/badge/SQLite-better--sqlite3-003B57?logo=sqlite&logoColor=white)
![Python](https://img.shields.io/badge/Collector-Python%203.10%2B-3776AB?logo=python&logoColor=white)
![NetBox](https://img.shields.io/badge/NetBox-4.2%2B%20Bidirectional%20Sync-00A4EF)
![Zabbix](https://img.shields.io/badge/Zabbix-Monitoring-D40000)
![Web-SSH](https://img.shields.io/badge/Web--SSH-xterm.js%20%2B%20ssh2-10B981)

**TopoForge** is a full-stack network topology, data-centre visualisation and live-operations platform. Network engineers design multi-site diagrams, model physical and logical links (Port-Channels with member ports, parallel links, bandwidth, failover paths), lay them out automatically, keep them in **bidirectional sync with NetBox**, overlay live **Ping** and **Zabbix** health, open **in-browser SSH** sessions from the canvas, and, from this release, **discover devices** directly over SNMP, SSH and REST.

---

## Table of Contents

- [Screenshots](#-screenshots)
- [Key Features](#-key-features)
- [What's New in This Release](#-whats-new-in-this-release)
- [Architecture](#-architecture)
- [Repository Structure](#-repository-structure)
- [Installation](#-installation)
- [Device Discovery Collector](#-device-discovery-collector)
- [Configuration Reference](#-configuration-reference)
- [Data, Secrets, Backup & Migration](#-data-secrets-backup--migration)
- [NetBox Synchronisation Behaviour](#-netbox-synchronisation-behaviour)
- [SSH Access](#-ssh-access-web-ssh--desktop-clients)
- [API Overview](#-api-overview)
- [Keyboard Shortcuts](#-keyboard-shortcuts)
- [Security Notes](#-security-notes)
- [Troubleshooting](#-troubleshooting)
- [Documentation Set](#-documentation-set)
- [License](#-license)

---

## 📸 Screenshots

> Place screenshots in `docs/screenshots/` with the file names below.

| Main Topology Canvas & Boundary Zones | Parallel Links & Line Styles (Straight / Curved / 90°) |
| :---: | :---: |
| ![Main Topology Canvas](docs/screenshots/main-canvas.png) | ![Parallel Links & Line Styles](docs/screenshots/link-styles.png) |

| NetBox Site Import | Global Quick Search (`Ctrl + K`) |
| :---: | :---: |
| ![NetBox Integration](docs/screenshots/netbox-import.png) | ![Quick Search](docs/screenshots/quick-search.png) |

| Device Discovery |
| :---: |
| ![Device Discovery](docs/screenshots/discovery.png) |

---

## ✨ Key Features

### 🗺️ Interactive Topology Canvas
- **Drag-and-drop palette:** Cloud/WAN, Firewall, Router, L3 Switch, L2 Switch, FEX, Server and End Device nodes, plus Remote Site Peers.
- **Auto-layout engine** (selection or whole site, results snap to the grid):
  - **Hierarchical:** six tiers top-down (`Cloud → Router/Firewall → Switch L3 → Switch L2 → FEX → Servers/PCs`) with crossing reduction.
  - **Ring / WAN:** elliptical layout that places connected peers next to each other.
  - **Force-directed:** deterministic Fruchterman-Reingold simulation for meshes.
- **Context menus:** copy name / IP, open NetBox or management URL, open Web GUI, **Web SSH**, **External SSH (`ssh://`)**, duplicate, edit, delete; for links: colour, pattern and geometry switchers.
- **Smart guides and snap-to-grid** (24 units, hold `Alt` to bypass), **Align & Distribute** toolbar for multi-selections.
- **Per-site undo / redo** (50 steps, `Ctrl + Z` / `Ctrl + Y`), replayed to the backend, including NetBox cable changes.
- **Boundary zones and text notes** for DMZ, Core, VLAN and routing documentation.
- **Layers menu** to show or hide port labels, link labels, zones, notes, NetBox badges, Ping and Zabbix overlays.
- **Last active site memory** and deep links (`?site=<id>`, `?site_slug=<netbox-slug>`).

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
- **Device provisioning:** create devices in NetBox from TopoForge with duplicate-name protection, **rack capacity meters** (`Free U / Total U`), a **rack-unit picker** that locks occupied units based on device height, and front / rear mounting.
- **Cable sync:** creating, editing or deleting links writes NetBox cables, including **one cable per Port-Channel member pair** and **inter-site cables** through Remote Site Peers.

### 🛰️ Device Discovery
- Connectivity probes against real devices over **SNMP v2c / v3**, **SSH** (Netmiko) and the **FortiGate REST API**.
- Supported platforms: Cisco **IOS-XE** (Catalyst 9300 / 9500 / 3650 / 3850), legacy **IOS** (2960G / 2960X / 3750E, including old SSH algorithms), **NX-OS** (Nexus 5600 / 9300), **Junos** (SRX) and **FortiOS** (FortiGate).
- **Credential profiles** encrypted at rest and write-only from the UI; **targets** created by hand or imported from a site.
- A Python **collector** that pulls jobs from the backend (no listening ports), with leases, retries, one session per device and a strict, versioned data contract (`facts/v1`).
- Device discovery, credential profiles, targets, job queue, Python collector, connectivity probing, and NetBox integration with admin-approved creation of new devices and change set proposals for interfaces, IP addresses, and cable connections 

### 📡 Live Monitoring
- **Ping:** ICMP with automatic TCP fallback (URL port, 22, 443, 80) or pure TCP mode; latency and up / down state on every node; probe-traffic estimate.
- **Zabbix:** active problems matched to nodes by IP, hostname or short name; red and amber colouring of nodes **and attached links**; problems list across all sites; API token or username / password.

### 🖥️ SSH Console Access
- **Multi-tab Web-SSH** (`xterm.js` + `ssh2` over an authenticated WebSocket): password, keyboard-interactive and PEM key authentication, modern and legacy algorithms, minimise-to-dock while sessions stay alive.
- **External SSH** via the `ssh://` protocol handler (MobaXterm, Windows OpenSSH, Terminal.app, xdg-open).

### 🌐 Multi-Site
- **Multi-Site Overview:** graph of all sites and inter-site circuits (reciprocal links merged into `↔` paths), draggable cards, zoom; layout saved on the server for everyone.
- **Remote Site Peers** with jump-to-peer navigation and optional reciprocal links.

### 🛡️ Security, Audit & Export
- **Admin / Viewer roles**, enforced on the server for every request.
- **Encrypted secrets:** NetBox token, Zabbix credentials, session signing key and device credentials are stored with **AES-256-GCM**; the key lives outside the application folder.
- **Audit log** of logins (including failures), topology changes, NetBox operations, Web-SSH sessions and discovery actions; never contains secrets.
- **Export:** PNG (2x), SVG and portable JSON layouts (re-importable as a new site).
- **Quick Search** (`Ctrl + K`) across devices, IPs, ports, links, zones and sites.

---

## 🆕 What's New in This Release

| Area | Change |
| :--- | :--- |
| NetBox sync | In-place link upsert, snapshot guard, soft-delete with grace period, per-site sync lock, 60 s default interval, fixes for devices deleted in NetBox, fake cable IDs, `PUT /api/links/:id` on unknown IDs (now 404) |
| Routing | New global 90° orthogonal router with port distribution, corridor tracks, detours, line jumps and label collision handling |
| Discovery | Device discovery, credential profiles, targets, job queue, Python collector, connectivity probing, and NetBox integration with admin-approved creation of new devices and change set proposals for interfaces, IP addresses, and cable connections  |
| Security | AES-256-GCM encryption of all stored secrets, with automatic migration of plaintext values from older databases |
| Deployment | `install.sh` installs the collector (`--skip-collector` to opt out); `export-offline.sh --include-db --include-key` migrates the encryption key with the database; `collector/.venv`, caches and patch backups are excluded from bundles |
| Docs | Ten technical documents (TF-01 … TF-10), see [Documentation Set](#-documentation-set) |

---

## 🏗️ Architecture

```text
 Browser (React SPA)
      │  HTTP(S) / WebSocket
      ▼
 nginx :8080 ──── /            → static files (/var/www/topoforge)
      │        └─ /api/, /api/ssh-ws → 127.0.0.1:3001
      ▼
 Node.js backend (Express 5, better-sqlite3)
   ├─ REST API, auth, audit           ┌──────────────► NetBox (REST)
   ├─ NetBox sync loop  ──────────────┤
   ├─ Ping monitor  ───────────────── │ ──────────────► devices (ICMP / TCP)
   ├─ Zabbix poller ──────────────────┴──────────────► Zabbix (JSON-RPC)
   ├─ Web-SSH bridge ─────────────────────────────────► devices (SSH)
   └─ Discovery API + internal collector API (loopback only)
          ▲  lease jobs / post results
          │
 Python collector (systemd) ──────────────────────────► devices (SNMP / SSH / REST)

 SQLite: backend/database.db          Key + token: /etc/topoforge or ~/.config/topoforge
```

- **Node** owns all state, the job queue and every NetBox write. **Python** only collects from devices and never talks to NetBox.
- The collector opens no ports: it leases jobs from the backend over loopback.

---

## 📁 Repository Structure

```text
topoforge-app/
├── install.sh                           # Installer (online / --offline, nginx, systemd, collector)
├── deploy/
│   ├── topoforge.service.template       # Backend systemd unit
│   └── nginx-topoforge.conf.template    # nginx site (SPA, /api/ proxy, WebSocket)
├── scripts/
│   └── export-offline.sh                # Offline bundle (--include-db, --include-key)
├── docs/
│   ├── screenshots/
│   └── TF-01 … TF-10 (PDF / DOCX)       # Technical documentation set
├── backend/
│   ├── server.js                        # Express + WebSocket (/api/ssh-ws) entry point
│   ├── db/database.js                   # Schema, auto-initialisation, additive migrations
│   ├── middleware/auth.js               # Token signing / verification, role guards
│   ├── services/
│   │   ├── netbox.service.js            # NetBox client, layout, cable / device sync
│   │   ├── settings.service.js          # Settings store with transparent encryption
│   │   ├── crypto.service.js            # AES-256-GCM, key and collector-token files
│   │   ├── auditLog.service.js          # Audit middleware and events
│   │   └── sshTerminal.service.js       # WebSocket-to-SSH PTY bridge
│   ├── routes/                          # auth, users, topology, netbox, audit
│   └── modules/
│       ├── ping/                        # Ping monitor
│       ├── zabbix/                      # Zabbix poller
│       └── discovery/                   # Credentials, targets, job queue, facts/v1 schema
├── collector/
│   ├── topoforge_collector/             # main, client, runner, drivers/, normalize/
│   ├── tests/                           # 57 tests incl. fake SSH device
│   ├── deploy/topoforge-collector.service.template
│   ├── install-collector.sh             # Online, --bundle (download wheels), --offline
│   └── requirements.txt
└── frontend/src/
    ├── api/  constants/  hooks/         # apiFetch, presets, useAuth / useTopology / useUndoRedo
    ├── utils/                           # autoLayout, alignment, linkGeometry, orthoRouter, exportDiagram, bandwidth
    └── components/                      # auth, canvas, icons, layout, modals (incl. DiscoveryModal, WebSshModal)
```

---

## 🚀 Installation

### Prerequisites

| Item | Requirement |
| :--- | :--- |
| OS | Linux with systemd (Ubuntu / Debian recommended), `sudo` access |
| Node.js | v20 or v22 (v22 recommended) |
| Build tools | `build-essential`, `python3` (only to compile `better-sqlite3`) |
| Python | 3.10+ with `python3-venv` (for the discovery collector) |
| nginx | Recommended (skipped automatically if missing) |
| Network | Clients → nginx; server → NetBox / Zabbix (HTTPS); server → devices (SSH 22, SNMP 161/udp, ICMP) |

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
| `scripts/export-offline.sh` | Application only (fresh install) | `~/topoforge-offline-v6.8.1.tar.gz` |
| `scripts/export-offline.sh --include-db` | + database; encrypted secrets need the key copied separately | same name |
| `scripts/export-offline.sh --include-db --include-key` | + encryption key: everything works on the target | `~/topoforge-offline-v6.8.1-WITH-SECRETS.tar.gz` (mode 0600) |

Stop the service before exporting with a database so the SQLite WAL is flushed:

```bash
sudo systemctl stop topoforge
~/topoforge-app/scripts/export-offline.sh --include-db --include-key
sudo systemctl start topoforge
```

On the offline server:

```bash
tar -xzf topoforge-offline-v6.8.1*.tar.gz
cd topoforge-app
./install.sh --offline --port 8080
rm ../topoforge-offline-v6.8.1*.tar.gz       # especially a WITH-SECRETS bundle
```

`install.sh` restores a bundled key into the config directory before the backend starts. It never overwrites a different existing key; in that case it stops and asks you to decide. If Node.js on the target has a different ABI, `better-sqlite3` is rebuilt from local headers without internet access.

> ⚠️ A **WITH-SECRETS** bundle contains the database **and** the key that decrypts the NetBox token and device passwords. Treat it like a password file and delete it after installation.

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

    # In-browser SSH terminal (long-lived WebSocket; token is in the URL, so do not log it)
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

> `paramiko` is pinned to `>=3.4,<4`: paramiko 4 removed `diffie-hellman-group1/14-sha1` and `ssh-rsa`, which IOS 12.2 / 15.0 on Catalyst 2960G and 3750E require. The installer checks the installed version.

### First Connectivity Test

1. **User menu → Device Discovery** (admins). The header badge must show the collector **online**.
2. **Credentials:** create profiles, for example `campus-snmp-v3`, `campus-ssh-ro`, `fortigate-api`. Secrets are write-only.
3. **Targets:** add devices by hand, or **Import \<site\>** to create a target for every device with a NetBox primary IP.
4. Keep the driver on `auto`: with an SNMP credential the platform is detected automatically.
5. Press **Test**. Hostname, vendor, platform, OS version, model and serial appear within seconds; failed transports are listed as warnings.

### Device-Side Prerequisites

| Device | Requirement |
| :--- | :--- |
| Cisco IOS / IOS-XE | SNMP read-only community or v3 user; SSH user (privilege 15, or privilege 1 + enable secret); VTY ACL allowing the TopoForge server |
| Cisco NX-OS | SNMP; SSH user with role `network-operator` |
| Juniper SRX | `set system services ssh`; SNMP |
| FortiGate | REST API admin with a read-only profile; trusted host = TopoForge server |

---

## ⚙️ Configuration Reference

Settings made in the UI (NetBox, Zabbix, Ping, users) are stored in the database. Environment variables:

| Variable | Component | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `PORT` | Backend | `3001` | Backend HTTP port (update nginx `proxy_pass` too) |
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
| Ping interval / timeout / mode | 30 s / 2000 ms / auto | 5–3600 s / 500–10000 ms / auto, icmp, tcp |
| Zabbix interval / minimum severity | 30 s / Warning | 10–3600 s / 0–5 |

---

## 💾 Data, Secrets, Backup & Migration

| What | Where | In Git? |
| :--- | :--- | :--- |
| Source code, templates, scripts | repository | ✅ |
| Database (`database.db`, `-wal`, `-shm`) | `backend/` | ❌ |
| Encryption key `secret.key`, `collector.token` | `/etc/topoforge/` or `~/.config/topoforge/` | ❌ |
| `node_modules/`, `frontend/dist/`, `collector/.venv/`, `collector/wheels/`, bundles | local | ❌ |

**Fresh start:** the database, all tables, the encryption key and the default `admin` / `admin123` account are created automatically on first start. Schema migrations are additive and run at every start.

**Encryption key:** the database and `secret.key` belong together. Without the key, the NetBox token, Zabbix credentials and device credentials cannot be decrypted and must be re-entered (topology and users are not affected). Back the key up **separately** from the database.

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

Name NetBox **device roles** clearly (`core`, `access`, `firewall`, …): the role is the main signal for the node type and the hierarchical layout.

---

## 🔐 SSH Access (Web-SSH & Desktop Clients)

### In-Browser Web-SSH

1. Right-click a device → **Web SSH (In-Browser)**. The NetBox primary IP is pre-filled.
2. Enter username and password, or expand **Authenticate with Private Key (PEM)**.
3. `+` opens more tabs; `-` minimises the console to a dock while sessions stay alive; `Ctrl + Shift + C` copies.

Connections are made **from the TopoForge server**. Credentials are never stored. Every session is recorded in the audit log (`SSH_CONNECT`, `SSH_DISCONNECT`, `SSH_FAILED`).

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

> The handlers in earlier README versions placed the URL directly inside a shell command line. Replace them with the handler above.

---

## 🔌 API Overview

All endpoints are under `/api`; send `Authorization: Bearer <token>`. Errors are returned as `{ "error": "..." }`.

| Method | Endpoint | Access | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/auth/login` | Public | Log in, returns `{ token, user }` (token valid 7 days) |
| `GET` | `/api/auth/me` | Auth | Current user |
| `GET` | `/api/sites`, `/nodes`, `/links`, `/zones`, `/annotations` | Auth | Topology data of all sites |
| `POST / PUT / DELETE` | `/api/sites`, `/nodes`, `/links`, `/zones`, `/annotations` | Admin | Manage topology (nodes with optional NetBox registration; links with cable sync) |
| `GET / PUT` | `/api/overview-layout` | Auth / Admin | Multi-Site Overview positions and zoom |
| `GET / POST` | `/api/netbox/*` | Admin | Config, test, sites, import, sync, interfaces, rack metadata, name check |
| `GET / POST / PUT` | `/api/ping/*` | Auth / Admin | Status; run; configuration |
| `GET / POST` | `/api/zabbix/*` | Auth / Admin | Status; config, test, sync |
| `GET / POST / PUT / DELETE` | `/api/discovery/*` | Admin | Collector status, credentials, targets, site import, probes, jobs |
| `POST` | `/api/internal/collector/*` | Collector only | Lease jobs, post results (loopback + token; 404 otherwise) |
| `GET / POST / PUT / DELETE` | `/api/users` | Admin | Users and roles |
| `GET / DELETE` | `/api/audit-logs` | Admin | Search / purge audit log |
| `WS / WSS` | `/api/ssh-ws?token=...` | Auth | Web-SSH terminal stream |

Full reference: **TF-02 Data Model & Backend API**.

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
| `Esc` | Clear selection, close dialogs, cancel link drawing |

---

## 🛡️ Security Notes

| Area | Behaviour |
| :--- | :--- |
| Passwords | scrypt hashes; default `admin` / `admin123` must be changed after first login |
| Sessions | HMAC-signed tokens, 7 days; role re-checked on every request |
| Secrets | AES-256-GCM, key outside the application folder; write-only in the UI |
| Collector API | Loopback only, rejected when proxy headers are present, shared token |
| Audit | Logins, changes, NetBox, SSH sessions and discovery actions; no secrets |

**Hardening checklist:**

- Terminate **TLS** on nginx; without it, tokens and SSH passwords cross the network in clear text.
- **Block port 3001** from the network (the backend listens on all interfaces): `sudo ufw deny 3001/tcp`.
- Disable access logging for `/api/ssh-ws` (shown in the nginx example above).
- Give every person a named account; use **Viewer** wherever possible.
- Back up `secret.key` separately; keep it and the database backups at mode 600.
- Use least-privilege NetBox / Zabbix tokens and read-only device accounts for discovery.

**Known limitations:** Web-SSH is available to Viewers and can reach any host the server can reach; SSH host keys are not verified; a password change does not revoke existing sessions; there is no login throttling; TLS certificates of NetBox are not verified (Zabbix: configurable). These are tracked for an upcoming security release; see **TF-08 Security, Auth & Audit**.

---

## 🧰 Troubleshooting

| Symptom | Fix |
| :--- | :--- |
| `502 Bad Gateway` | `journalctl -u topoforge -n 50`; check `PORT` and nginx `proxy_pass` |
| `better-sqlite3` error after a Node upgrade | `cd backend && npm rebuild better-sqlite3` |
| Device deleted in NetBox stays on the canvas | Check auto-sync is enabled; wait two syncs and the grace period |
| Link has no NetBox cable | Both ends must be NetBox devices with ports set; check the toast or audit log |
| Web-SSH drops after ~60 s idle | `proxy_read_timeout 3600s` on the WebSocket location |
| Collector shows offline | Both services must run as the same user: `systemctl status topoforge-collector` |
| `no matching key exchange` on old switches | Reinstall the collector (paramiko must be 3.x) |
| NetBox / Zabbix fail after migration; log shows `Cannot decrypt` | `secret.key` was not copied: copy it or re-enter the secrets |
| `install.sh` stops: different encryption key | Decide which key belongs to the database; move the other aside and re-run |

---

## 📚 Documentation Set

| Document | Content |
| :--- | :--- |
| TF-01 System Overview & Architecture | Components, runtime, data ownership, architectural decisions |
| TF-02 Data Model & Backend API | Tables, settings keys, full endpoint reference |
| TF-03 Topology Canvas & Frontend | React architecture, data flow, canvas, layouts, undo / redo |
| TF-04 Links & Routing | Link model, Port-Channels, bandwidth, 90° router |
| TF-05 NetBox Integration | Import, sync engine and protection rules, provisioning, cable sync |
| TF-06 Monitoring: Ping & Zabbix | Probes, host matching, map display |
| TF-07 Web-SSH & Remote Access | Bridge protocol, SSH algorithms, `ssh://` handlers |
| TF-08 Security, Auth & Audit | Authentication, encryption, audit, threat model, findings |
| TF-09 Deployment & Operations | Install, offline bundles, migration, backup, upgrades |
| TF-10 Device Discovery | Architecture, `facts/v1`, collector, roadmap, operator guide |

Stored in `docs/` as PDF and Word.

---

## 📄 License

This project is maintained by [@behnamafra](https://github.com/behnamafra).
