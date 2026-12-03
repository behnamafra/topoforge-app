# TopoForge

![Node.js](https://img.shields.io/badge/Node.js-v22+-339933?logo=nodedotjs&logoColor=white)
![React](https://img.shields.io/badge/React-18+-61DAFB?logo=react&logoColor=black)
![SQLite](https://img.shields.io/badge/SQLite-better--sqlite3-003B57?logo=sqlite&logoColor=white)
![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-3+-06B6D4?logo=tailwindcss&logoColor=white)
![NetBox](https://img.shields.io/badge/NetBox-Integration-00A4EF)

**TopoForge** is a modern, full-stack network topology mapping and data center visualization platform. Built with a modular React frontend and a lightweight Node.js/SQLite backend, it enables network engineers to design multi-site diagrams, model physical and logical links (including Port-Channels, parallel links, and failover paths), annotate routing/VLAN details, and synchronize infrastructure directly from **NetBox**.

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

### 🗺️ Interactive Topology Canvas & Precision Layout
- **Drag-and-Drop Network Palette:** Routers, L2/L3 Switches, Firewalls, Servers, Load Balancers, Cloud/WAN nodes, and custom devices.
- **Boundary Zones & Free-Form Text Annotations:** Resizable, color-coded logical zones (e.g., DMZ, Core, Access) and customizable **Text Notes** (multiple color themes, font sizes, and solid/dashed/borderless styles) for documenting VLANs, BGP policies, and failover rules.
- **Smart Alignment & Snap-to-Grid:** Real-time edge and center alignment guide lines while dragging items, optional magnetic `24px` **Snap-to-Grid** (hold `Alt` while dragging or resizing to bypass temporarily), and a floating multi-selection **Align & Distribute** toolbar (`Left`, `Center`, `Right`, `Top`, `Middle`, `Bottom`, `Distribute H/V`).
- **Per-Site Undo / Redo History:** 50-step per-site history stack (`Ctrl + Z` / `Ctrl + Y`) with automatic background SQLite synchronization across moves, resizes, alignments, and CRUD actions.
- **Minimal Top Navbar & Floating Docks:** Uncluttered top header with compact site and user dropdown menus, a top-center floating design dock (`Select`, `Pan`, `Link`, `LAG`, `Grid`, `Undo/Redo`), and a bottom-center floating viewport & **Layers** dock.

### 🔗 Advanced Link & Port Modeling
- **Parallel Links Auto-Fanout:** Draw multiple independent links between the same pair of devices without visual overlap.
- **Custom Geometry, Colors & Failover Patterns:** Switch any link between **Straight**, **Curved (Bezier)**, and **90° Orthogonal** routing, assign custom link colors (`Default`, `Blue / Primary`, `Green / Active`, `Amber / Failover`, `Red / Critical`, `Purple / WAN`, `Cyan / Tunnel`), and choose **Solid**, **Dashed (Failover)**, or **Dotted** line patterns.
- **Port-Channel (LAG) Support:** Visual double-line bundling with interface labels (`sourcePort` / `targetPort`), NetBox interface auto-complete, link capacity badges (`100M` to `100G`), and custom notes.

### 🌐 Multi-Site & Inter-Site Connectivity
- **Multi-Site Topology Overview (`Overview`):** Interactive global graph visualizing all sites and inter-site `Remote Site Peer` circuits (automatically merging reciprocal links into bidirectional `↔` paths), draggable site cards, zoom, auto-layout reset, search/filtering, circuit inspection, and one-click navigation to any site or device.
- **Remote Peers & Deep Linking:** Connect local devices to remote sites with one-click jump-to-peer navigation, optional reciprocal return links, and shareable direct URLs (`?site=...` or `?site_slug=...`).

### 🔄 NetBox Integration
- **One-Click Topology Import:** Discover NetBox sites and automatically generate devices, status indicators, primary IPs, rack metadata, cables, and LAGs.
- **Live Sync:** Re-sync imported sites with NetBox to keep device statuses and metadata up to date while preserving manual canvas positions.

### 👁️ View Controls, Security & Export
- **View & Layer Toggles (`Layers`):** Instantly show or hide Port Labels, Link Labels & Capacity, Zone Boxes, Text Annotations, and NetBox Status/Link badges (persisted per browser).
- **Role-Based Access Control (RBAC):** Built-in authentication supporting **Admin** (full read/write + user management) and **Viewer** (read-only inspection) roles.
- **Global Quick Search (`Ctrl + K`):** Instantly locate devices, IPs, ports, links, zones, or sites across the entire workspace.
- **Multi-Format Export & Backup:** Export diagrams (including zones, links, and text annotations) as **High-DPI PNG (2x)**, **Vector SVG**, or **Portable JSON** (with full JSON re-import support).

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
│       ├── topology.routes.js    # Sites, nodes, links, zones, annotations & JSON import
│       ├── netbox.routes.js      # NetBox API client & site discovery
│       └── users.routes.js       # Admin user & role management
└── frontend/
    └── src/
        ├── api/                  # Centralized HTTP client
        ├── constants/            # Canvas dimensions, themes & link/zone presets
        ├── hooks/                # useAuth, useTopology, useUndoRedo
        ├── utils/                # Link geometry, smart alignment & PNG/SVG/JSON exporters
        └── components/
            ├── auth/             # Login screen
            ├── canvas/           # TopologyCanvas, ZonesLayer, AnnotationsLayer, LinksLayer, NodesLayer, FloatingCanvasControls
            ├── icons/            # Custom SVG network device icons
            ├── layout/           # Minimal Navbar & collapsible Sidebar
            └── modals/           # Node, Link, Zone, Annotation, RemotePeer, MultiSiteOverview, NetBox, Users & Search modals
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

### 2. Frontend Build & Nginx Static Hosting
```bash
cd frontend
npm install
npm run build
sudo cp -r dist/* /var/www/topoforge/
```
Configure Nginx to serve static files from `/var/www/topoforge/` and reverse-proxy `/api/` requests to the Node.js backend service.

---

## 🔌 Core API Overview

| Method | Endpoint | Access | Description |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/auth/login` | Public | Authenticate user and issue session token |
| `GET` | `/api/topology` | Authenticated | Fetch all sites, nodes, links, zones, and annotations |
| `POST / PUT / DELETE` | `/api/sites` | Admin | Create, rename, or delete topology sites |
| `POST / PUT / DELETE` | `/api/nodes` | Admin | Manage devices and Remote Site Peer nodes |
| `POST / PUT / DELETE` | `/api/links` | Admin | Manage links, Port-Channels, colors, and dash patterns |
| `POST / PUT / DELETE` | `/api/zones` | Admin | Manage boundary zones |
| `POST / PUT / DELETE` | `/api/annotations` | Admin | Manage free-form text annotations |
| `POST` | `/api/sites/import-json` | Admin | Import a full site topology from JSON |
| `GET / POST` | `/api/netbox/*` | Admin | Configure NetBox credentials, discover sites, and sync |
| `GET / POST / PUT / DELETE` | `/api/users` | Admin | Manage application users and `admin`/`viewer` roles |

---

## ⌨️ Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Ctrl + K` / `Cmd + K` | Open Global Quick Search |
| `Ctrl + Z` / `Cmd + Z` | Undo last canvas/topology change (Admin) |
| `Ctrl + Y` / `Ctrl + Shift + Z` | Redo undone change (Admin) |
| `Space + Drag` | Pan across the canvas |
| `Alt + Drag / Resize` | Temporarily bypass Snap-to-Grid & smart guides |
| `Ctrl + Scroll` | Zoom in / out |
| `Shift + Click` | Add/remove items from multi-selection |
| `Delete` / `Backspace` | Delete selected nodes, zones, notes, or link (Admin) |
| `Esc` | Clear selection, close modals, or cancel active link drawing |

---

## 📄 License

This project is maintained by [@behnamafra](https://github.com/behnamafra).
