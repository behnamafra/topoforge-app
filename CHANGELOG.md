# Changelog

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
