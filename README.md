# TopoForge

![Version](https://img.shields.io/badge/Version-v6.8.1-2563EB)
![Node.js](https://img.shields.io/badge/Node.js-v22+-339933?logo=nodedotjs&logoColor=white)
![React](https://img.shields.io/badge/React-18+-61DAFB?logo=react&logoColor=black)
![SQLite](https://img.shields.io/badge/SQLite-better--sqlite3-003B57?logo=sqlite&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-3+-06B6D4?logo=tailwindcss&logoColor=white)
![NetBox](https://img.shields.io/badge/NetBox-Bidirectional%20Sync-00A4EF)
![Zabbix](https://img.shields.io/badge/Zabbix-Monitoring-D40000)
![Web-SSH](https://img.shields.io/badge/Web--SSH-xterm.js%20%2B%20ssh2-10B981)

**TopoForge** is a modern, full-stack network topology mapping, data center visualization, and live operations platform. Built with a modular React frontend and a lightweight Node.js/SQLite backend, it enables network engineers to design multi-site diagrams, model physical and logical links (including Port-Channels with member ports, parallel links, bandwidth utilization, and failover paths), run automated graph layouts, annotate routing/VLAN details, synchronize infrastructure bidirectionally with **NetBox**, overlay live **Ping** and **Zabbix** health telemetry, and open concurrent **in-browser or desktop SSH sessions** straight from the topology canvas.

---

## 📸 Screenshots

> **Tip:** Place your screenshots inside `docs/screenshots/` with the filenames below, or drag and drop images directly into this section in the GitHub editor.

| Main Topology Canvas & Boundary Zones | Parallel Links & Line Styles (Straight / Curved / 90°) |
| :---: | :---: |
| ![Main Topology Canvas](docs/screenshots/main-canvas.png) | ![Parallel Links & Line Styles](docs/screenshots/link-styles.png) |

| NetBox Auto-Discovery & Site Import | Global Quick Search (`Ctrl + K`) |
| :---: | :---: |
| ![NetBox Integration](docs/screenshots/netbox-import.png) | ![Quick Search Modal](docs/screenshots/quick-search.png) |

---

## ✨ Key Features

### 🗺️ Interactive Topology Canvas, Auto-Layout & Context Menus
- **Drag-and-Drop Network Palette:** Cloud/WAN nodes, Firewalls, Routers, L3 Switches, L2 Switches, FEX (Fabric Extenders), Servers, Load Balancers, PCs, and custom devices.
- **Automated Graph Layout Engine (`Auto-Layout`):**
  - **Hierarchical (Spine-Leaf):** 6-tier top-down layout (`WAN/Cloud → Router/Firewall → Switch L3 → Switch L2 → FEX → Servers/PC`) with edge-crossing minimization.
  - **Ring / WAN Topology:** Elliptical ring layout ordering connected WAN/ring peers adjacently to eliminate perimeter link crossings.
  - **Force-Directed (Mesh):** Deterministic Fruchterman-Reingold spring simulation for untangling complex mesh topologies and large NetBox imports.
- **Interactive Right-Click Context Menu:**
  - **Devices:** Copy device name, copy management IP, open NetBox/Management URL, open Web GUI (`HTTPS`), launch **Web SSH (In-Browser)**, launch **External SSH (`ssh://`)**, duplicate device (`Duplicate Device`), or edit/delete.
  - **Links:** Instant 7-color swatch picker, line pattern switcher (`Solid` / `Dashed` / `Dotted`), routing geometry switcher (`Straight` / `Curved` / `90° Ortho`), and edit/delete.
- **Clean Hover Tooltips:** Hovering over devices shows concise operational details (name, NetBox status, live Ping, Zabbix alerts, IP, and rack position) without cluttered description text.
- **Last Active Site Memory:** Automatically remembers and reopens the last active site across browser refreshes (while keeping direct deep-link URLs `?site=` / `?site_slug=` highest priority).
- **Boundary Zones & Free-Form Text Annotations:** Resizable, color-coded logical zones (e.g., DMZ, Core, Access) and customizable **Text Notes** (multiple color themes, font sizes, and solid/dashed/borderless styles) for documenting VLANs, BGP policies, and failover rules.
- **Smart Alignment & Snap-to-Grid:** Real-time edge and center alignment guide lines while dragging items, optional magnetic `24px` **Snap-to-Grid** (hold `Alt` while dragging or resizing to bypass temporarily), and a floating multi-selection **Align & Distribute** toolbar (`Left`, `Center`, `Right`, `Top`, `Middle`, `Bottom`, `Distribute H/V`).
- **Per-Site Undo / Redo History:** 50-step per-site history stack (`Ctrl + Z` / `Ctrl + Y`) with automatic background SQLite synchronization across moves, resizes, auto-layouts, alignments, and CRUD actions.
- **Minimal Top Navbar & Floating Docks:** Uncluttered top header with compact site and user dropdown menus, a top-center floating design dock (`Select`, `Pan`, `Link`, `LAG`, `Grid`, `Auto-Layout`, `Undo/Redo`), and a bottom-center floating viewport & **Layers** dock.

### 🔗 Advanced Link, Port-Channel & Bandwidth Modeling
- **Parallel Links Auto-Fanout:** Draw multiple independent links between the same pair of devices without visual overlap.
- **Custom Geometry, Colors & Failover Patterns:** Switch any link between **Straight**, **Curved (Bezier)**, and **90° Orthogonal** routing, assign custom link colors (`Default`, `Blue / Primary`, `Green / Active`, `Amber / Failover`, `Red / Critical`, `Purple / WAN`, `Cyan / Tunnel`), and choose **Solid**, **Dashed (Failover)**, or **Dotted** line patterns.
- **Port-Channel (LAG) & Member Ports:** Visual double-line bundling with dedicated **Port-Channel Member Ports** management for both source and target devices (select directly from NetBox interfaces or enter manually), member count badges (e.g., `Po1 (2x)`), NetBox interface auto-complete, and custom labels.
- **Link Capacity & Bandwidth Utilization:** Configure nominal link speed (`100M` to `100G`) alongside used bandwidth to display real-time utilization percentages on the canvas and in the link inspector.

### 📡 Live Operational Monitoring (Ping & Zabbix)
- **Live Reachability & Latency:** Built-in Ping monitoring directly on topology devices showing live `UP`/`DOWN` state and response latency.
- **Zabbix Alert Integration:** Connect to your Zabbix server to pull active host triggers and highlight affected devices and attached links with severity indicators (`Warning` / `Critical`) directly on the map.

### 🖥️ Dual SSH Console Access (In-Browser Multi-Tab & Desktop Client)
- **Multi-Tab Web-SSH (In-Browser):**
  - Powered by `@xterm/xterm` + `@xterm/addon-fit` on the frontend and `ssh2` + `ws` on the backend over an authenticated WebSocket (`/api/ssh-ws`).
  - Available to both **Admin** and **Viewer** accounts for day-to-day network troubleshooting.
  - Open multiple concurrent SSH sessions in separate tabs (`+`), switch between devices seamlessly, or **minimize (`-`)** the terminal window into a floating bottom dock while keeping all sessions alive.
  - Supports **Password**, **Keyboard-Interactive** (Cisco IOS/NX-OS, Juniper Junos, FortiGate, MikroTik), and **PEM Private Key** authentication, plus legacy & modern SSH ciphers/KEX algorithms.
- **External Desktop SSH (`ssh://`):**
  - One-click launch into **MobaXterm**, **Windows Terminal / OpenSSH**, **Termius**, or native macOS/Linux terminals.

### 🌐 Multi-Site & Inter-Site Connectivity
- **Multi-Site Topology Overview (`Overview`):** Interactive global graph visualizing all sites and inter-site `Remote Site Peer` circuits (automatically merging reciprocal links into bidirectional `↔` paths), draggable site cards, zoom, auto-layout reset, search/filtering, circuit inspection, and one-click navigation to any site or device.
- **Persistent Overview Layout:** Site card positions and zoom levels in Multi-Site Overview are automatically saved to the SQLite backend (`/api/overview-layout`) and browser storage so custom global layouts persist across sessions and refreshes.
- **Remote Peers & Deep Linking:** Connect local devices to remote sites with one-click jump-to-peer navigation, optional reciprocal return links, and shareable direct URLs (`?site=...` or `?site_slug=...`).

### 🔄 Bidirectional NetBox Integration
- **One-Click Topology Import & Smart Sync:** Discover NetBox sites and automatically generate devices, status indicators, primary IPs, rack metadata, cables, and LAGs. Re-sync anytime while preserving manual canvas positions.
- **Direct Device Provisioning with Rack Capacity & Unit Placement:** Register new devices in NetBox straight from TopoForge with duplicate-hostname protection, live **Rack Capacity** meters (`Free U / Total U`, used U, device count, and low-space warnings), a **Rack Unit (`Position / U`)** picker that automatically locks `(Occupied)` units based on device height, and **Mount Face (`Front` / `Rear`)** placement.
- **Intra-Site & Inter-Site Cable Sync:** Creating, updating, or deleting links between NetBox devices—including cross-site links connected through `Remote Site Peer` nodes—automatically synchronizes the corresponding cable terminations in NetBox and loads remote peer port lists.

### 👁️ View Controls, Security & Export
- **View & Layer Toggles (`Layers`):** Instantly show or hide Port Labels, Link Labels & Capacity, Zone Boxes, Text Annotations, and NetBox Status/Link badges (persisted per browser).
- **Role-Based Access Control (RBAC) & Audit Logging:** Built-in authentication supporting **Admin** (full read/write, user management, integrations) and **Viewer** (read-only topology inspection + Web-SSH console access), password confirmation checks on user management, and activity auditing.
- **Global Quick Search (`Ctrl + K`):** Instantly locate devices, IPs, ports, links, zones, or sites across the entire workspace.
- **Multi-Format Export & Backup:** Export diagrams (including zones, links, and text annotations) as **High-DPI PNG (2x)**, **Vector SVG**, or **Portable JSON** (with full JSON re-import support).

---

## 🏗️ Monorepo Structure

```text
topoforge-app/
├── install.sh                                  # Automated installer (online & --offline modes)
├── deploy/
│   ├── topoforge.service.template              # systemd service template
│   └── nginx-topoforge.conf.template           # Nginx reverse proxy & WebSocket config template
├── scripts/
│   └── export-offline.sh                       # Offline/air-gapped deployment bundle generator
├── docs/
│   └── screenshots/                            # Screenshots referenced in README.md
├── backend/
│   ├── server.js                               # Express HTTP + WebSocket (/api/ssh-ws) entry point
│   ├── db/
│   │   └── database.js                         # SQLite schema, auto-initialization & migrations
│   ├── middleware/
│   │   └── auth.js                             # Session token signing/verification & RBAC guards
│   ├── services/
│   │   ├── netbox.service.js                   # NetBox REST client, rack capacity & cable/device sync
│   │   ├── settings.service.js                 # Persistent app, NetBox & Zabbix configuration store
│   │   └── sshTerminal.service.js              # Authenticated WebSocket-to-SSH2 PTY bridge
│   └── routes/
│       ├── auth.routes.js                      # Login, logout, session validation
│       ├── topology.routes.js                  # Sites, nodes, links, zones, annotations, overview layout & JSON import
│       ├── netbox.routes.js                    # NetBox discovery, interfaces, metadata & site sync
│       └── users.routes.js                     # Admin user & role management
└── frontend/
    └── src/
        ├── api/                                # Centralized HTTP client
        ├── constants/                          # Canvas dimensions, themes & link/zone presets
        ├── hooks/                              # useAuth, useTopology, useUndoRedo
        ├── utils/                              # Link geometry, autoLayout, bandwidth, smart alignment & PNG/SVG/JSON exporters
        └── components/
            ├── auth/                           # Login screen
            ├── canvas/                         # TopologyCanvas, ZonesLayer, AnnotationsLayer, LinksLayer, NodesLayer, FloatingCanvasControls, CanvasContextMenu
            ├── icons/                          # Custom SVG network device icons (including FEX)
            ├── layout/                         # Minimal Navbar & collapsible Sidebar
            └── modals/                         # Node, Link, Zone, Annotation, RemotePeer, MultiSiteOverview, NetBox, Zabbix, Users, Search & WebSshModal
```

---

## 🚀 Installation & Deployment

### Prerequisites
- **Linux Server** (Ubuntu/Debian recommended) with `sudo` access.
- **Node.js `v20+` or `v22+`** (recommended: `v22.22.0`).
- **Nginx** (for serving the frontend static files and proxying `/api/` + WebSocket traffic).
- **Build Tools** (`build-essential` and `python3`) if compiling native `better-sqlite3` bindings.

```bash
sudo apt update && sudo apt install -y git nginx build-essential python3
```

---

### Option 1: Automated Installation on a New Online Server (Recommended)

Clone the repository from GitHub and run `install.sh`. The script automatically installs backend/frontend dependencies, builds the production React bundle, deploys it to `/var/www/topoforge`, creates and starts the `systemd` service (`topoforge.service`), and configures Nginx:

```bash
git clone [https://github.com/behnamafra/topoforge-app.git](https://github.com/behnamafra/topoforge-app.git) ~/topoforge-app
cd ~/topoforge-app
./install.sh --port 8080
```

**Supported `install.sh` flags:**

| Flag | Default | Description |
| :--- | :--- | :--- |
| `--port <PORT>` | `8080` | Nginx listening port (e.g., `80` or `8080`) |
| `--server-name <HOST>` | `_` | Nginx `server_name` (domain or IP) |
| `--offline` | Disabled | Skip `npm install` and deploy using pre-bundled `node_modules` & `dist/` (rebuilds `better-sqlite3` offline if needed) |
| `--skip-nginx` | Disabled | Skip Nginx configuration (useful if you manage your own reverse proxy) |

Verify deployment status:

```bash
sudo systemctl status topoforge
```

---

### Option 2: Deploying to an Offline / Air-Gapped Server

Cloning directly from GitHub is not enough on an air-gapped server because `npm install` requires internet access. Instead, generate a self-contained offline bundle on an existing/connected machine (with matching OS architecture and Node.js major version):

1. **Create the offline archive on the source server:**
   - **Fresh installation (without existing database):**
     ```bash
     ~/topoforge-app/scripts/export-offline.sh
     ```
   - **Full migration (including your current SQLite database, sites, users & settings):**
     ```bash
     sudo systemctl stop topoforge
     ~/topoforge-app/scripts/export-offline.sh --include-db
     sudo systemctl start topoforge
     ```
   *(Stopping `topoforge` briefly ensures SQLite WAL journals are flushed cleanly into the main `.db` file.)*

2. **Copy `~/topoforge-offline-v6.8.1.tar.gz` to the offline server, extract, and install:**
   ```bash
   tar -xzf topoforge-offline-v6.8.1.tar.gz
   cd topoforge-app
   ./install.sh --offline --port 8080
   ```

If the offline server runs a different Node.js minor/ABI version than the build server, `install.sh --offline` automatically detects it and runs `npm rebuild better-sqlite3` using local Node headers without needing internet access.

---

### Option 3: Manual Installation (Backend, Systemd, Frontend & Nginx)

#### 1. Backend Setup & Systemd Service
```bash
cd ~/topoforge-app/backend
npm install
node server.js
```

Create `/etc/systemd/system/topoforge.service` (adjust `User`, `WorkingDirectory`, and `ExecStart` Node path as needed):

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

Enable and start the service:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now topoforge
```

#### 2. Frontend Build & Nginx Configuration
```bash
cd ~/topoforge-app/frontend
npm install
npm run build
sudo mkdir -p /var/www/topoforge
sudo rm -rf /var/www/topoforge/*
sudo cp -r dist/* /var/www/topoforge/
```

Configure Nginx (`/etc/nginx/sites-available/topoforge`) to serve static files, proxy `/api/`, and keep WebSocket SSH sessions alive (`3600s` timeouts prevent idle sessions from dropping after 60 seconds):

```nginx
server {
    listen 80;
    server_name _;

    root /var/www/topoforge;
    index index.html;

    client_max_body_size 20M;

    # 1. Serve React Single-Page Application
    location / {
        try_files $uri $uri/ /index.html;
    }

    # 2. Dedicated Long-Lived WebSocket Proxy for In-Browser SSH Terminal
    location /api/ssh-ws {
        proxy_pass [http://127.0.0.1:3001/api/ssh-ws](http://127.0.0.1:3001/api/ssh-ws);
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }

    # 3. Proxy REST API Requests to Local Node.js Backend
    location /api/ {
        proxy_pass [http://127.0.0.1:3001/api/](http://127.0.0.1:3001/api/);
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

Enable, test, and reload Nginx:

```bash
sudo ln -sf /etc/nginx/sites-available/topoforge /etc/nginx/sites-enabled/topoforge
sudo nginx -t && sudo systemctl reload nginx
```

---

## 💾 Database Auto-Initialization, Backup & Migration

### What Is Tracked in GitHub vs. Kept Local?
For security and repository cleanliness (`.gitignore`), **only application source code and deployment templates** are stored in GitHub:
- **In GitHub:** `backend/`, `frontend/`, `deploy/`, `scripts/`, `install.sh`, and release tags (e.g., `v6.8.1`).
- **Local Only (Ignored by Git):** `node_modules/`, `frontend/dist/`, `.env`, SQLite database files (`*.db`, `*.db-wal`, `*.db-shm`), and offline `.tar.gz` bundles.

### Fresh Server Startup (No Database Required)
If you deploy TopoForge on a brand-new server **without copying an existing database**, you do not need to create anything manually:
- On first startup, `backend/db/database.js` automatically creates a fresh SQLite database file and initializes all tables (`sites`, `nodes`, `links`, `zones`, `annotations`, `users`, `settings`, `audit_logs`) along with all schema migrations up to the current release.
- It seeds the default administrator account (`admin` / `admin123`) so you can log in immediately.
- Sites, topologies, custom users, Overview layouts, and NetBox/Zabbix credentials will start empty (you can re-import sites from NetBox or import JSON backups at any time).

### Migrating Existing Data to Another Server
To preserve all existing sites, layouts, users, and integration settings when moving servers:
1. Stop the backend service on the old server so SQLite flushes pending `-wal` / `-shm` writes:
   ```bash
   sudo systemctl stop topoforge
   ```
2. Copy the SQLite `.db` file from `~/topoforge-app/backend/` to the same path on the new server (or use `scripts/export-offline.sh --include-db`).
3. Start the service on both/target servers:
   ```bash
   sudo systemctl start topoforge
   ```

---

## 🔐 Enabling SSH Access (Web-SSH & Desktop Clients)

### Part A: In-Browser Multi-Tab Web-SSH Setup
1. Log in to TopoForge (Web-SSH is available for both **Admin** and **Viewer** accounts).
2. Verify that `ws` and `ssh2` are installed in `backend/` and that the `/api/ssh-ws` WebSocket proxy is active in Nginx.
3. **Right-click** any device on the topology canvas and select **Web SSH (In-Browser)**.
4. The device IP address is pre-filled automatically (if synced from NetBox or specified in the device URL). Enter your **Username** and **Password** (or expand **Authenticate with Private Key (PEM)**) and click **Connect SSH**.
5. **Concurrent Sessions & Minimize Dock:**
   - Click **`+`** in the terminal tab bar to open additional SSH tabs to any host.
   - Click **`-` (Minimize)** in the top-right window controls to dock the terminal bar at the bottom-left of the screen while inspecting the map or right-clicking additional devices to open them in new tabs without dropping active sessions.

---

### Part B: Desktop Client SSH Setup (`External SSH` via `ssh://`)
When clicking **External SSH (`<IP>`)** in the device context menu, TopoForge invokes the operating system's `ssh://` URL protocol handler.

#### 1. Windows — Option A: Connect via MobaXterm (Recommended)
Run the following script in **Windows PowerShell** (no Administrator privileges required). It automatically locates `MobaXterm*.exe`, registers the `ssh://` protocol under `HKCU`, strips the `ssh://` prefix and trailing `/` added by browsers, prompts for your **Username**, and opens the SSH session in a new **MobaXterm** tab:

```powershell
$moba = Get-ChildItem -Path "$env:ProgramFiles", "${env:ProgramFiles(x86)}", "$env:LOCALAPPDATA", "$env:USERPROFILE\Desktop", "$env:USERPROFILE\Downloads" -Filter "MobaXterm*.exe" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName

if ($moba) {
    $cmd = "`"$moba`" -newtab `"h=`$(echo '%1' | sed 's|^ssh://||; s|/$||'); read -p 'Username: ' u && ssh `$u@`$h`""
    New-Item -Path "HKCU:\Software\Classes\ssh\shell\open\command" -Force | Out-Null
    Set-ItemProperty -Path "HKCU:\Software\Classes\ssh" -Name "(Default)" -Value "URL:SSH Protocol"
    New-ItemProperty -Path "HKCU:\Software\Classes\ssh" -Name "URL Protocol" -Value "" -PropertyType String -Force | Out-Null
    Set-ItemProperty -Path "HKCU:\Software\Classes\ssh\shell\open\command" -Name "(Default)" -Value $cmd
    Write-Host "Registered MobaXterm successfully: $moba" -ForegroundColor Green
} else {
    Write-Host "MobaXterm.exe not found automatically. Set path manually below." -ForegroundColor Yellow
}
```

*(If MobaXterm is installed in a custom path such as `D:\Tools\MobaXterm.exe`, register it manually with:)*

```powershell
Set-ItemProperty -Path "HKCU:\Software\Classes\ssh\shell\open\command" -Name "(Default)" -Value '"D:\Tools\MobaXterm.exe" -newtab "h=$(echo ''%1'' | sed ''s|^ssh://||; s|/$||''); read -p ''Username: '' u && ssh $u@$h"'
```

#### 2. Windows — Option B: Connect via Built-in Windows OpenSSH & PowerShell
If you prefer using Windows' built-in OpenSSH client without third-party software, run this in **Windows PowerShell** (strips `ssh://` and trailing `/`, prompts for `Username`, and connects via `ssh`):

```powershell
New-Item -Path "HKCU:\Software\Classes\ssh\shell\open\command" -Force | Out-Null
Set-ItemProperty -Path "HKCU:\Software\Classes\ssh" -Name "(Default)" -Value "URL:SSH Protocol"
New-ItemProperty -Path "HKCU:\Software\Classes\ssh" -Name "URL Protocol" -Value "" -PropertyType String -Force | Out-Null
Set-ItemProperty -Path "HKCU:\Software\Classes\ssh\shell\open\command" -Name "(Default)" -Value 'powershell.exe -NoExit -Command "$ip=''%1'' -replace ''^ssh://'','''' -replace ''/$'',''''; $u = Read-Host ''Username''; ssh \"$u@$ip\""'
```

#### 3. macOS & Linux Desktop
- **macOS:** Supports `ssh://` natively out of the box via **Terminal.app** or **iTerm2**.
- **Linux:** Handled automatically by `xdg-open` using your desktop environment's default terminal or registered SSH client (e.g., Remmina, Termius).

---

## 🔌 Core API & WebSocket Overview

| Method / Protocol | Endpoint | Access | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/auth/login` | Public | Authenticate user and issue session token |
| `GET` | `/api/sites`, `/api/nodes`, `/api/links`, `/api/zones`, `/api/annotations` | Authenticated | Fetch topology data across all sites |
| `POST / PUT / DELETE` | `/api/sites` | Admin | Create, rename, or delete topology sites |
| `POST / PUT / DELETE` | `/api/nodes` | Admin | Manage devices (with optional NetBox registration, rack U & face) and Remote Site Peers |
| `POST / PUT / DELETE` | `/api/links` | Admin | Manage links, Port-Channel member ports, bandwidth, colors, dash patterns & NetBox cable sync |
| `GET / PUT` | `/api/overview-layout` | Auth / Admin | Load and persist Multi-Site Overview card coordinates and zoom level |
| `POST / PUT / DELETE` | `/api/zones` | Admin | Manage boundary zones |
| `POST / PUT / DELETE` | `/api/annotations` | Admin | Manage free-form text annotations |
| `GET / POST` | `/api/netbox/*` | Admin | Configure NetBox credentials, fetch rack capacities/interfaces, discover sites, and sync |
| `GET / POST / PUT / DELETE` | `/api/users` | Admin | Manage application users and `admin`/`viewer` roles |
| `WS / WSS` | `/api/ssh-ws?token=...` | Authenticated | Bidirectional WebSocket PTY stream for in-browser SSH sessions |

---

## ⌨️ Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Ctrl + K` / `Cmd + K` | Open Global Quick Search |
| `Ctrl + Z` / `Cmd + Z` | Undo last canvas/topology change (Admin) |
| `Ctrl + Y` / `Ctrl + Shift + Z` | Redo undone change (Admin) |
| `Ctrl + Shift + C` | Copy selected text inside active Web-SSH terminal |
| `Space + Drag` | Pan across the canvas |
| `Alt + Drag / Resize` | Temporarily bypass Snap-to-Grid & smart guides |
| `Ctrl + Scroll` | Zoom in / out |
| `Shift + Click` | Add/remove items from multi-selection |
| `Delete` / `Backspace` | Delete selected nodes, zones, notes, or link (Admin) |
| `Esc` | Clear selection, close modals, or cancel active link drawing |

---

## 🛡️ Default Credentials & Security Notes
- On first startup with an empty database, TopoForge seeds a default administrator account:
  - **Username:** `admin`
  - **Password:** `admin123`
- Change the default password immediately via the **Users** panel after your first login.
- Never commit `.db`, `.db-wal`, `.db-shm`, or `.env` files to Git; use `scripts/export-offline.sh --include-db` for encrypted/private server backups and migrations.

---

## 📄 License

This project is maintained by [@behnamafra](https://github.com/behnamafra).
