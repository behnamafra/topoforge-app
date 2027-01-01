# Changelog

## 9.8.0 - 2027-01-01

### Changed
- Frontend restructure, no change in behaviour: shared helpers (api/request.js, utils/time.js,
  components/ui/styles.js), folders by feature (features/...), App.jsx split into AppModals.jsx and
  hooks (about 700 lines instead of 2558).

## 9.7.1 - 2027-01-01

### Changed
- Deleting a Discovery target keeps its configuration versions (Configs > Deleted devices: view, compare,
  download) until the retention time; each version and deleted device shows when it will be deleted;
  a new target with the same name continues the history; 'Delete history' ends it (audit log).

## 9.7.0 - 2027-01-01

### Added
- Configuration archive (collector 0.6.0): IOS/IOS-XE, NX-OS, Junos over SSH and FortiGate over the API;
  encrypted versions kept only when the configuration changed; secrets hidden in the page and the diff;
  Device Discovery > Configs (versions, diff, view, download), device panel section, right-click backup,
  'Back up configs' in Schedules, config_changed / config_failed alerts, retention in Automation.

## 9.6.2 - 2027-01-01

### Fixed
- Tests: the test server always runs with the same node as the tests (e2e961 failed on GitHub
  because its PATH picked the runner's other Node version).

## 9.6.1 - 2027-01-01

### Changed
- Ping: 3 pings per check (real packet loss), 'down' after 2 failed checks in a row, TCP fallback
  ports as a setting (default 443, 80, 22), one check per address per cycle.

### Added
- Ping history per address (per minute, 24 h) and a 'Ping (TopoForge)' chart in the device panel.

## 9.6.0 - 2027-01-01

### Security
- Sessions: a password change ends the user's other sessions; admins see and end a user's sessions;
  'Sign Out Other Devices' in the user menu; a signed-out device is told why.
- The backend listens on 127.0.0.1 by default (TOPOFORGE_HOST to change it).
- NetBox: optional TLS certificate check; a CA file (PEM) for NetBox and Zabbix; clearer TLS errors.
- scripts/check-secrets.sh (repository scan, optional pre-commit hook), run by tests/run.sh and CI;
  .gitignore covers databases, .env, secret.key, backups and the collector venv.

## 9.5.2 - 2026-12-31

### Added
- GitHub Actions workflow (.github/workflows/tests.yml): unit and API tests on every push and pull request,
  logs attached to failed runs.

## 9.5.1 - 2026-12-31

### Added
- tests/: unit and API tests in the repository with fake NetBox, Zabbix and devices; one command
  (bash tests/run.sh), each test against a throw-away copy of the backend on port 3998.

## 9.5.0 - 2026-12-31

### Added
- Link traffic layer (weathermap): live traffic from Zabbix on every link with ports, coloured by
  utilisation with admin-set thresholds; Port-Channels use the LAG interface or the sum of members;
  one Zabbix call per 50 hosts, cached 30 s per site.

## 9.4.0 - 2026-12-31

### Added
- Custom sites: a topology drawn by hand from devices of every NetBox site. Add devices by search,
  then pick which of a device's NetBox connections (cables, LAGs, patch-panel paths) to draw. Nothing
  is written to NetBox; manual devices and dashed manual links are allowed; devices and cables gone
  from NetBox are marked, not removed.

## 9.3.0 - 2026-12-31

### Added
- Device panel: item mapping per Zabbix template for custom templates (Zabbix > Device panel items,
  with an item browser), acknowledge problems from the panel (message, close when allowed), and a
  resizable panel width.

## 9.2.0 - 2026-12-31

### Added
- Device panel: Interfaces from Zabbix (traffic, utilisation, status, errors, search and filters,
  In / Out chart for 1 h / 24 h / 7 d) and Links (neighbours, ports, LAG, live traffic of the local
  port; click to select the neighbour).

## 9.1.0 - 2026-12-31

### Added
- Device panel (click a device; viewers too): Zabbix health (CPU, memory, temperature, ping, latency,
  loss, uptime) with 1 h / 24 h / 7 d charts, current problems, and inventory from NetBox, Device
  Discovery and Zabbix; SSH, Read now, open in Zabbix / NetBox.
- Right-click > Device details; the activity bar moves left of the panel.

## 9.0.2 - 2026-12-30

### Fixed
- Background Auto-Sync never ran: every POST under /api (the collector polls every second or two)
  counted as a topology edit and kept it paused. Only real topology edits pause it now.
- NetBox Integration: typing in Connection Settings no longer jumps to Import site topology.
- Network Map: links inside a site keep their style (straight, curved, 90 degrees, LAG, colour, dashes).

## 9.0.1 - 2026-12-30

### Fixed
- Topology: the last update of the site sits in the row of the tool dock, left of it (shorter when
  room is short, under the dock when there is none).
- Schedules: 24-hour hour and minute pickers instead of the browser's AM/PM time field; times shown in
  24-hour form.

## 9.0.0 - 2026-12-30

### Added
- Device Discovery Phase 6: a schedule per site (daily, weekly, every N hours). A scheduled run reads
  the site, writes the Automatic changes to NetBox, leaves the rest for review and updates the topology.
- Alerts inside TopoForge (Device Discovery > Alerts, bell in the top bar): devices that could not be
  read, stale devices (default 30 days), schedules that could not run or write, changes to review, new
  devices. They close by themselves when the cause is gone.
- Retention settings: resolved alerts, runs, jobs and history.

### Changed
- Inventory runs are kept by age (history setting) instead of only the 30 newest.

## 8.4.0 - 2026-12-30

### Added
- Topology: the last update of each site from NetBox (when, how, what changed, errors) at the top of
  the canvas, with "Sync now" for admins.
- Right-click on a device: "Read device now" (collector read, automatic changes to NetBox, topology
  update) and "Refresh from NetBox".
- Activity bar: device reads, manual site syncs and failed automatic syncs.

### Fixed
- Right-clicking a device did not always open its menu (it started a drag).

## 8.3.0 - 2026-12-30

### Added
- Device Discovery: "Reassign IP from another device". An address the device reports but NetBox has
  on another device is moved to the right interface after approval (never automatic); the primary /
  OOB IP of the old device is cleared first when needed.

### Changed
- Addresses reported by two devices in the same run are shown as ip_duplicate (fix the network);
  shared roles (anycast, VIP, VRRP, HSRP, GLBP, CARP), VM interfaces and FHRP groups are left alone.

## 8.2.0 - 2026-12-30

### Added
- Device Discovery: credentials and driver by brand (Cisco IOS, Cisco NX-OS, Juniper, FortiGate), from
  the NetBox platform / manufacturer / model or what the collector read; preview and apply on targets,
  used by Import site.

### Fixed
- FortiGate: interfaces of every VDOM are read (the read crashed on FortiGates with VDOMs); a
  VDOM-limited API admin falls back to its own VDOM; FortiGates are never reached through a proxy;
  clear errors for token, trusted hosts, profile, port and SSH credentials. Collector 0.5.2.
- Targets: a driver chosen by hand must get the kind of credential it can use.

## 8.1.0 - 2026-12-30

### Added
- Device Discovery: Apply runs as a background job with progress (set, whole run, time left), Stop,
  and automatic retries when NetBox is busy (429/502/503/504, timeouts). Optionally it goes on with the
  next sets of the same run until all changes are in NetBox (cable replacement and name/IP target
  links are always left for a person). It keeps running when the window closes.
- Activity panel at the bottom of the page: inventory runs, applies and sweeps with progress.

### Changed
- A change that is still failing because NetBox is busy stays approved, so the next Apply retries it.

## 8.0.1 - 2026-12-29

### Fixed
- Device Discovery: VLAN 0 (and any ID outside 1-4094) no longer reaches a change set; it is reported
  once as info. Collector 0.5.1 drops such IDs too.
- Device Discovery: a VLAN whose name is already used in the site VLAN group is created as
  "name (vid)" instead of failing.
- Device Discovery: a NetBox 500 on one change fails only that change; Apply goes on.
- Inventory: Re-compare shows that it ran and what changed; compare and device-read times are shown.
- Changes: the per-set limit text said 200; it is 500.

### Added
- Inventory: "Re-read devices" starts a new run over the same scope.

## 8.0.0 - 2026-12-15

### Added
- Device Discovery phase 5: "New devices" inbox for devices that are not in NetBox yet: LLDP/CDP
  neighbours of linked targets (crawl up to a set number of hops), subnet sweeps by the collector
  (0.5.0: ping, TCP 22/443, SNMP identity; only inside allowed subnets, rate limited) and targets that
  match no NetBox device. Filters by kind; ignore list.
- Approving a row creates the NetBox device (site, role, type, platform suggested and editable; new
  device types can be created), optionally a target inside the allowed subnets and an inventory run.
  Nothing is created without approval; duplicates by name or serial are refused. Audit:
  DISCOVERY_DEVICE_CREATE.

## 7.3.2 - 2026-12-15

### Fixed
- Device Discovery: approved changes that were never written because Apply was not pressed or writing
  to NetBox was off. The Changes tab now says so as soon as changes are approved, can turn writing on
  (after confirmation) and apply from the same place, and shows the result of each apply.
- Device Discovery: targets added by hand stayed "not linked to a NetBox device". Targets can be linked
  in the target form (NetBox search by name, serial, IP or ID); a link is proposed by serial, name or
  management IP (name/IP always need approval); importing a site links existing targets.

### Changed
- Target links can be applied while writing to NetBox is off (they only change TopoForge).

## 7.3.1 - 2026-12-15

### Changed
- Network Map: sites can be dragged by any empty part of their box (snap 10 px); every box position
  is stored after a move so the layout is identical after a refresh; zoom/pan remembered per browser;
  new sites are placed below the saved layout; save status shown; reset asks for confirmation.

### Fixed
- Network Map: a late server answer could overwrite a move made right after opening the map.

## 7.3.0 - 2026-12-15

### Added
- Network Map: all sites with all their devices on one page, links inside sites and
  device-to-device links between sites (remote peers matched to the real device in the other site;
  unmatched ends drawn to the site box or to an external box). Search, zoom/pan, link details,
  jump to device, SVG export. Site boxes are draggable; the admin layout is shared
  (GET/PUT /api/global-map-layout).

## 7.2.0 - 2026-12-15

### Added
- Device Discovery phase 4: LLDP/CDP neighbours (collector 0.4.0) compared with NetBox cables.
  New cables and replacements of direct cables are proposed in change sets and need approval;
  cable replacement can never be automatic. Patch-panel cabling is reported, never changed.
- Neighbours that are not NetBox devices, unknown ports and shared segments are listed in the report.

## 7.1.0 - 2026-12-14

### Added
- Sign out after inactivity: default 30 minutes, set by an admin in User Management (0 = never).
  A dialog warns one minute before; all open tabs sign out together; the login screen says why.
- Server-side sessions: the server ends idle sessions too, and Sign Out ends the session on the
  server (the token used to stay valid for 7 days). Audit: LOGOUT, SESSION_IDLE.

### Changed
- Everyone has to sign in once after upgrading (older tokens have no session).

## 7.0.0 - 2026-12-14

### Added
- Device Discovery: collector service (Python), credentials and targets (phase 0)
- Inventory runs and drift report against NetBox, CSV export (phase 1)
- Change sets: review, approve and apply to NetBox with policies, stale check and audit (phase 2)
- Interfaces, LAG, VLAN (per-site VLAN group) and IPv4 to NetBox (phase 3); collector 0.3.0
- Orthogonal link routing on the canvas

### Changed
- Web-SSH: admin-only by default, allowed subnets and ports, host key trust on first use,
  one-time WebSocket ticket instead of the session token in the URL, session limits
  (breaking: pages from older versions must be reloaded)

### Fixed
- NetBox sync: delete handling and a race between concurrent syncs
- Offline bundle for servers without internet access
