# TopoForge

![Node.js](https://img.shields.io/badge/Node.js-v22+-339933?logo=nodedotjs&logoColor=white)
![React](https://img.shields.io/badge/React-18+-61DAFB?logo=react&logoColor=black)
![SQLite](https://img.shields.io/badge/SQLite-better--sqlite3-003B57?logo=sqlite&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-3+-06B6D4?logo=tailwindcss&logoColor=white)
![NetBox](https://img.shields.io/badge/NetBox-Integration-00A4EF)

**TopoForge** is a modern, full-stack network topology mapping and data center visualization platform. Built with a modular React frontend and a lightweight Node.js/SQLite backend, it enables network engineers to design multi-site diagrams, model physical/logical links (including Port-Channels and parallel links), and synchronize infrastructure directly from **NetBox**.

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

### 🗺️ Interactive Topology Canvas
* **Drag-and-Drop Network Palette:** Routers, Switches, Firewalls, Servers, Load Balancers, Cloud/WAN nodes, and custom devices.
* **Boundary Zones:** Resizable, color-coded logical zones (e.g., DMZ, Core, Access) with solid or dashed borders.
* **Fluid Navigation:** Smooth pan, zoom (`Ctrl + Scroll`), **Fit to Screen**, and marquee multi-selection for moving or deleting groups of items.

### 🔗 Advanced Link & Port Modeling
* **Parallel Links Auto-Fanout:** Draw multiple independent links between the same pair of devices without overlap.
* **Selectable Line Styles:** Switch any link between **Straight**, **Curved (Bezier)**, and **90° Orthogonal (Manhattan)** routing.
* **Port-Channel (LAG) Support:** Visual double-line bundling with interface labels (`sourcePort` / `targetPort`), link capacity badges (`10G`, `40G`, `100G`), and custom notes.

### 🌐 Multi-Site & Inter-Site Connectivity
* **Multi-Site Architecture:** Manage separate data centers, branches, and campuses in a single workspace.
* **Remote Peers:** Connect local devices to remote sites with one-click jump-to-peer navigation and optional reciprocal return links.
* **Deep Linking:** Share direct URLs (`?site=...` or `?site_slug=...`) to open specific topologies immediately.

### 🔄 NetBox Integration
* **One-Click Topology Import:** Discover NetBox sites and automatically generate devices, status indicators, primary IPs, rack metadata, cables, and LAGs.
* **Live Sync:** Re-sync imported sites with NetBox to keep device statuses and metadata up to date.

### 🔐 Security, Search & Export
* **Role-Based Access Control (RBAC):** Built-in authentication supporting **Admin** (full read/write + user management) and **Viewer** (read-only inspection) roles.
* **Global Quick Search (`Ctrl + K`):** Instantly locate devices, IPs, ports, links, zones, or sites across the entire workspace.
* **Multi-Format Export & Backup:** Export diagrams as **High-DPI PNG (2x)**, **Vector SVG**, or **Portable JSON** (with full JSON re-import support).

---

## 🏗️ Monorepo Structure

```text
topoforge-app/
├── docs/
│   └── screenshots/              # Screenshots referenced in README.md
├── backend/
│   ├── server.js                 # Express server entry point
│   ├── db/
│   │   └── database.js           # SQLite schema & automatic migrations
│   ├── middleware/               # Session auth & RBAC guards
│   └── routes/
│       ├── auth.routes.js        # Login, logout, session validation
│       ├── topology.routes.js    # Sites, nodes, links, zones & JSON import
│       ├── netbox.routes.js      # NetBox API client & site discovery
│       └── users.routes.js       # Admin user & role management
└── frontend/
    └── src/
        ├── api/                  # Centralized HTTP client
        ├── constants/            # Canvas dimensions, colors & presets
        ├── hooks/                # useAuth, useTopology, useHistory
        ├── utils/                # Link geometry engine & PNG/SVG/JSON exporters
        └── components/
            ├── auth/             # Login screen
            ├── canvas/           # TopologyCanvas, ZonesLayer, LinksLayer, NodesLayer
            ├── icons/            # Custom SVG network device icons
            ├── layout/           # Navbar & collapsible Sidebar
            └── modals/           # Node, Link, Zone, RemotePeer, NetBox, Users & Search modals
```

---

## 🚀 Installation & Deployment

### 1. Backend Setup
```bash
cd backend
npm install
node server.js
```
For production Linux deployments, run the backend via `systemd` (`topoforge.service`). SQLite automatically initializes `database.db` and applies schema migrations on startup.

### 2. Frontend Build
```bash
cd frontend
npm install
npm run build
sudo cp -r dist/* /var/www/topoforge/
```

---

## ⌨️ Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Ctrl + K` / `Cmd + K` | Open Global Quick Search |
| `Space + Drag` | Pan across the canvas |
| `Ctrl + Scroll` | Zoom in / out |
| `Shift + Click` | Add/remove items from selection |
| `Delete` / `Backspace` | Delete selected nodes, zones, or link (Admin) |
| `Esc` | Clear selection or cancel active link drawing |

---

## 📄 License

This project is maintained by [@behnamafra](https://github.com/behnamafra).
