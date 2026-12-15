#!/usr/bin/env bash
# TopoForge 7.2.0 - Device Discovery Phase 4: LLDP/CDP neighbours -> NetBox cables (with approval)
#
#  What      Collector 0.4.0 reads neighbours: IOS/IOS-XE (show cdp/lldp neighbors detail), NX-OS (JSON),
#            Junos (show lldp neighbors), FortiOS 7.x REST (best effort), SNMP LLDP-MIB / CDP-MIB.
#            The inventory report matches each neighbour to NetBox (device by name, CDP serial or
#            management IP; port by name, stack members included) and compares with NetBox cables:
#              match     cable already there (directly or through patch panels)
#              create    both ports free                        -> cable.create   (policy cable_create)
#              replace   a port has a DIRECT cable elsewhere   -> cable.replace  (policy cable_replace)
#              conflict  the other cable runs via patch panel   -> reported only, never changed
#            Neighbours that are not NetBox devices, unknown ports, and ports that see several
#            neighbours (shared segment) are reported and change nothing.
#  Safety    New policies start at "needs approval"; cable_replace can NEVER be automatic.
#            Apply re-reads both ports: cabled meanwhile -> stale; replace deletes exactly the cable(s)
#            seen in the report and only if they are interface-to-interface cables.
#            Canvas links follow through the usual NetBox site sync (decided 2026-12-14).
#  Version   backend + frontend 7.2.0 + CHANGELOG.md entry; collector 0.4.0.
#
# Requires: topoforge-discovery-phase3.sh applied. No new packages (backend or collector).
# Usage:    cd ~/topoforge-app && bash topoforge-discovery-phase4.sh
set -euo pipefail
cd "${1:-$(pwd)}"
NEW_VERSION="7.2.0"

[[ -f backend/server.js && -d frontend/src && -d collector/topoforge_collector ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
[[ -f backend/modules/discovery/interfaces.compare.js ]] \
  || { echo "ERROR: apply topoforge-discovery-phase3.sh first (interfaces.compare.js missing)." >&2; exit 1; }
if [[ -f backend/modules/discovery/neighbors.compare.js ]]; then echo "Already applied (neighbors.compare.js exists)."; exit 0; fi

BACKUP_DIR=".patch-backup-phase4-$(date +%Y%m%d-%H%M%S)"
FILES=(
       backend/modules/discovery/changeset.plan.js
       backend/modules/discovery/changeset.service.js
       backend/modules/discovery/facts.v1.schema.json
       backend/modules/discovery/inventory.compare.js
       backend/modules/discovery/inventory.service.js
       collector/tests/test_facts.py
       collector/topoforge_collector/__init__.py
       collector/topoforge_collector/drivers/base.py
       collector/topoforge_collector/drivers/fortigate.py
       collector/topoforge_collector/drivers/snmp.py
       collector/topoforge_collector/drivers/ssh_cli.py
       collector/topoforge_collector/normalize/schema.py
       collector/topoforge_collector/parsers/iface_junos.py
       collector/topoforge_collector/runner.py
       frontend/src/components/modals/ChangesTab.jsx
       frontend/src/components/modals/DiscoveryModal.jsx
       frontend/src/components/modals/InventoryTab.jsx)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff --git a/backend/modules/discovery/changeset.plan.js b/backend/modules/discovery/changeset.plan.js
index 44a04ee..4df6ac5 100644
--- a/backend/modules/discovery/changeset.plan.js
+++ b/backend/modules/discovery/changeset.plan.js
@@ -3,7 +3,9 @@
  *
  * Every change carries what NetBox had when the report was built ("current"), so the apply step
  * can refuse to overwrite something a person changed in the meantime (status "stale").
- * Nothing is ever deleted. Serial conflicts, hostname and platform differences are never changed.
+ * Nothing is deleted, with one exception: cable.replace (Phase 4) removes the old direct cable(s)
+ * of a port, and only after explicit approval (its policy can never be "auto").
+ * Serial conflicts, hostname and platform differences are never changed.
  */
 
 // Apply order follows NetBox dependencies: link first, plain fields, type, then VC, then new devices.
@@ -23,23 +25,32 @@ const KINDS = {
   'ip.create': { order: 90, policy: 'ip', label: 'Create IP address' },
   'ip.assign': { order: 91, policy: 'ip', label: 'Assign IP address' },
   'ip.move': { order: 92, policy: 'ip', label: 'Move IP address' },
-  'ip.update': { order: 93, policy: 'ip', label: 'Change IP prefix length' }
+  'ip.update': { order: 93, policy: 'ip', label: 'Change IP prefix length' },
+  // Phase 4 (interfaces must exist first; replacements free their ports before new cables)
+  'cable.replace': { order: 95, policy: 'cable_replace', label: 'Replace cable' },
+  'cable.create': { order: 96, policy: 'cable_create', label: 'Create cable' }
 };
 
 const POLICY_KEYS = ['os_version', 'serial', 'device_type', 'members', 'fex', 'link',
-  'vlan', 'iface_create', 'iface_description', 'iface_attrs', 'iface_lag', 'iface_vlan', 'ip'];
+  'vlan', 'iface_create', 'iface_description', 'iface_attrs', 'iface_lag', 'iface_vlan', 'ip',
+  'cable_create', 'cable_replace'];
 const POLICY_VALUES = ['auto', 'approve', 'ignore'];
 // Decided 2026-12-14: OS version automatic; serial, model and new members need approval.
 const DEFAULT_POLICIES = {
   os_version: 'auto', serial: 'approve', device_type: 'approve', members: 'approve', fex: 'approve', link: 'approve',
   // Phase 3 (decided 2026-12-14: new interfaces and descriptions need approval; device is the source)
-  vlan: 'approve', iface_create: 'approve', iface_description: 'approve', iface_attrs: 'approve', iface_lag: 'approve', iface_vlan: 'approve', ip: 'approve'
+  vlan: 'approve', iface_create: 'approve', iface_description: 'approve', iface_attrs: 'approve', iface_lag: 'approve', iface_vlan: 'approve', ip: 'approve',
+  // Phase 4 (decided 2026-12-14: new cables and replacements need approval)
+  cable_create: 'approve', cable_replace: 'approve'
 };
+// Deleting a cable is never automatic
+const NEVER_AUTO = new Set(['cable_replace']);
 const MAX_CHANGES = 500;
 
 function normalizePolicies(input = {}) {
   const out = { ...DEFAULT_POLICIES };
   for (const k of POLICY_KEYS) if (POLICY_VALUES.includes(input[k])) out[k] = input[k];
+  for (const k of NEVER_AUTO) if (out[k] === 'auto') out[k] = 'approve';
   return out;
 }
 
@@ -99,6 +110,7 @@ function planChanges(rows, policies, vlanSites = {}) {
   }
 
   const vlanNeeds = new Map(); // siteId -> { site, names: Map(vid -> name) }
+  const cableKeys = new Set(); // both ends of a link report it: one change
 
   for (const row of rows) {
     if (['pending', 'unreachable', 'netbox_error'].includes(row.status)) continue;
@@ -208,6 +220,24 @@ function planChanges(rows, policies, vlanSites = {}) {
       }
       for (const x of ifc.skipped.filter((k) => k.code === 'ip_conflict')) skip(row, 'ip_conflict', `${x.name}: ${x.reason}`);
     }
+
+    // ---- Phase 4: cables from LLDP/CDP
+    const nbr = row.neighbors;
+    if (nbr) {
+      for (const it of nbr.items) {
+        if (cableKeys.has(it.key)) continue;
+        cableKeys.add(it.key);
+        const label = `${it.a.deviceName}:${it.a.ifaceName} ↔ ${it.b.deviceName}:${it.b.ifaceName}`;
+        const shown = { netboxDeviceId: it.a.deviceId, netboxName: it.a.deviceName };
+        if (it.kind === 'create') {
+          push(row, 'cable.create', label, null, { a: it.a, b: it.b, protocol: it.protocol }, shown);
+        } else if (it.kind === 'replace') {
+          push(row, 'cable.replace', label, it.oldCables, { a: it.a, b: it.b, protocol: it.protocol, deleteCableIds: it.oldCables.map((c) => c.id) }, shown);
+        } else if (it.kind === 'conflict') {
+          skip(row, 'cable_conflict', it.reason);
+        }
+      }
+    }
   }
 
   // VLANs per site: one group per site, VLANs the devices define or use that the group lacks
@@ -230,4 +260,4 @@ function planChanges(rows, policies, vlanSites = {}) {
   return { changes: changes.slice(0, MAX_CHANGES), skipped, ignored, truncated };
 }
 
-module.exports = { planChanges, normalizePolicies, masterPosition, KINDS, POLICY_KEYS, POLICY_VALUES, DEFAULT_POLICIES, MAX_CHANGES };
+module.exports = { planChanges, normalizePolicies, masterPosition, KINDS, POLICY_KEYS, POLICY_VALUES, DEFAULT_POLICIES, MAX_CHANGES, NEVER_AUTO };
diff --git a/backend/modules/discovery/changeset.service.js b/backend/modules/discovery/changeset.service.js
index 6bfb749..fd63357 100644
--- a/backend/modules/discovery/changeset.service.js
+++ b/backend/modules/discovery/changeset.service.js
@@ -16,7 +16,7 @@ const crypto = require('crypto');
 const { db } = require('./discovery.db');
 const svc = require('./discovery.service');
 const inventory = require('./inventory.service');
-const { planChanges, normalizePolicies, KINDS, POLICY_KEYS } = require('./changeset.plan');
+const { planChanges, normalizePolicies, KINDS, POLICY_KEYS, NEVER_AUTO } = require('./changeset.plan');
 const { nbView } = require('./interfaces.compare');
 const { netboxRequest, netboxFetchAll, clearNetboxMetadataCache } = require('../../services/netbox.service');
 const { getSetting, setSetting } = require('../../services/settings.service');
@@ -48,6 +48,7 @@ function updatePolicies(body = {}) {
     for (const [k, v] of Object.entries(body.policies)) {
       if (!POLICY_KEYS.includes(k)) throw new DiscoveryError(`Unknown policy "${k}"`);
       if (!['auto', 'approve', 'ignore'].includes(v)) throw new DiscoveryError(`Policy "${k}" must be auto, approve or ignore`);
+      if (v === 'auto' && NEVER_AUTO.has(k)) throw new DiscoveryError(`Policy "${k}" deletes cables and cannot be automatic`);
     }
     setSetting('discovery_policies', JSON.stringify(normalizePolicies({ ...getPolicies().policies, ...body.policies })));
   }
@@ -404,11 +405,68 @@ async function applyPhase3(c, cur, next, ctx) {
 }
 
 /** Returns a short result text. Throws Stale (someone changed NetBox) or Blocked (needs a person). */
+// ------------------------------------------------------------------ Phase 4: cables
+const cableIdOf = (n) => (n?.cable ? Number(n.cable.id ?? n.cable) : null);
+const peerIdsOf = (n) => (Array.isArray(n?.link_peers) ? n.link_peers.map((p) => Number(p.id)) : []);
+
+async function applyPhase4(c, cur, next) {
+  const [ia, ib] = await Promise.all([nbGet(`/dcim/interfaces/${next.a.ifaceId}/`), nbGet(`/dcim/interfaces/${next.b.ifaceId}/`)]);
+  const ca = cableIdOf(ia);
+  const cb = cableIdOf(ib);
+  // somebody may have cabled them meanwhile
+  if (ca && ca === cb) return `already connected (cable #${ca})`;
+  if (ca && peerIdsOf(ia).includes(ib.id)) return `already connected (cable #${ca})`;
+  const body = {
+    a_terminations: [{ object_type: 'dcim.interface', object_id: ia.id }],
+    b_terminations: [{ object_type: 'dcim.interface', object_id: ib.id }],
+    status: 'connected',
+    description: `TopoForge discovery (${String(next.protocol || 'lldp').toUpperCase()})`
+  };
+  const name = (n, side) => `${side.deviceName}:${n.name}`;
+
+  if (c.kind === 'cable.create') {
+    if (ca || cb) {
+      throw new Stale(`${ca ? name(ia, next.a) : name(ib, next.b)} got a cable meanwhile (#${ca || cb}); run the inventory again`);
+    }
+    const created = await nbWrite('/dcim/cables/', 'POST', body);
+    return `cable #${created.id}: ${name(ia, next.a)} ↔ ${name(ib, next.b)}`;
+  }
+
+  if (c.kind === 'cable.replace') {
+    // exactly the cables seen in the report, and nothing else, may be deleted
+    const expected = new Set((next.deleteCableIds || []).map(Number));
+    const present = [...new Set([ca, cb].filter(Boolean))];
+    if (present.some((id) => !expected.has(id)) || [...expected].some((id) => !present.includes(id))) {
+      throw new Stale(`cables on these ports changed since the report (now ${present.map((id) => `#${id}`).join(', ') || 'none'}); run the inventory again`);
+    }
+    for (const id of present) {
+      const cable = await nbGet(`/dcim/cables/${id}/`);
+      const types = [...(cable.a_terminations || []), ...(cable.b_terminations || [])].map((t) => t.object_type);
+      if (types.some((t) => t !== 'dcim.interface')) throw new Blocked(`cable #${id} is no longer a direct interface cable; not deleted`);
+    }
+    const removed = [];
+    for (const id of present) {
+      await nbWrite(`/dcim/cables/${id}/`, 'DELETE');
+      const old = (cur || []).find((x) => Number(x.id) === id);
+      removed.push(old ? `#${id} (${old.from} ↔ ${old.to})` : `#${id}`);
+    }
+    try {
+      const created = await nbWrite('/dcim/cables/', 'POST', body);
+      return `removed ${removed.join(', ')}; cable #${created.id}: ${name(ia, next.a)} ↔ ${name(ib, next.b)}`;
+    } catch (err) {
+      err.message = `removed ${removed.join(', ')} but creating the new cable failed: ${err.message}`;
+      throw err;
+    }
+  }
+  throw new Blocked(`Unknown change kind ${c.kind}`);
+}
+
 async function applyOne(c, ctx = new Map()) {
   const cur = P(c.current_json);
   const next = P(c.proposed_json);
   const notes = [];
   if (/^(vlangroup|vlan|iface|ip)\./.test(c.kind)) return applyPhase3(c, cur, next, ctx);
+  if (/^cable\./.test(c.kind)) return applyPhase4(c, cur, next);
 
   if (c.kind === 'target.link') {
     const t = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(c.target_id);
diff --git a/backend/modules/discovery/facts.v1.schema.json b/backend/modules/discovery/facts.v1.schema.json
index 0cdafe3..d6d9ed9 100644
--- a/backend/modules/discovery/facts.v1.schema.json
+++ b/backend/modules/discovery/facts.v1.schema.json
@@ -353,6 +353,7 @@
     },
     "Neighbor": {
       "additionalProperties": false,
+      "description": "A directly connected device seen with LLDP or CDP (Phase 4).\n\nremote_name is the system name without domain; remote_if is canonicalized for the remote\nplatform when it can be guessed (falls back to IOS rules). When LLDP sends a MAC address as\nport id, remote_if comes from the port description if that looks like an interface name.",
       "properties": {
         "local_if": {
           "title": "Local If",
@@ -373,6 +374,18 @@
           "title": "Remote Caps",
           "type": "array"
         },
+        "remote_chassis_id": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Remote Chassis Id"
+        },
         "remote_if": {
           "anyOf": [
             {
@@ -420,6 +433,30 @@
           ],
           "default": null,
           "title": "Remote Platform"
+        },
+        "remote_port_desc": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Remote Port Desc"
+        },
+        "remote_serial": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Remote Serial"
         }
       },
       "required": [
diff --git a/backend/modules/discovery/inventory.compare.js b/backend/modules/discovery/inventory.compare.js
index 3390b36..ce0d886 100644
--- a/backend/modules/discovery/inventory.compare.js
+++ b/backend/modules/discovery/inventory.compare.js
@@ -14,6 +14,7 @@
  */
 
 const { compareInterfaces } = require('./interfaces.compare');
+const { compareNeighbors } = require('./neighbors.compare');
 
 const OS_VERSION_FIELDS = ['os_version', 'software_version', 'sw_version', 'firmware_version', 'version'];
 const PLATFORM_TOKENS = { ios: ['ios', 'iosxe'], nxos: ['nxos'], junos: ['junos'], fortios: ['fortios', 'fortigate'] };
@@ -197,6 +198,17 @@ function compareDevice({ target, job, facts, nb, index, netboxError = null }) {
     const waiting = ifc.skipped.filter((x) => x.code !== 'ip_conflict');
     if (waiting.length) add('interfaces_waiting', 'info', 'interfaces', null, null, `${waiting.length} interface(s) wait for their stack member / FEX to exist in NetBox`);
     if (ifc.notSeen) add('interfaces_not_seen', 'info', 'interfaces', null, `${ifc.notSeen}`, `${ifc.notSeen} NetBox interface(s) were not seen on the device (not deleted)`);
+
+    // --- Phase 4: LLDP/CDP neighbours vs NetBox cables
+    if ((facts.neighbors || []).length && index.remote) {
+      const nbr = compareNeighbors({ facts, owners, ifacesByDevice: index.ifacesByDevice, remote: index.remote });
+      row.neighbors = nbr;
+      if (nbr.create || nbr.replace) add('cables_diff', 'drift', 'cables', `${nbr.seen} neighbour(s)`, null, `${nbr.create} cable(s) to create, ${nbr.replace} to replace`);
+      if (nbr.conflict) add('cable_conflict', 'conflict', 'cables', null, null, nbr.items.find((i) => i.kind === 'conflict').reason + (nbr.conflict > 1 ? ` (+${nbr.conflict - 1} more)` : ''));
+      if (nbr.unknown) add('neighbors_unknown', 'info', 'cables', null, null, `${nbr.unknown} neighbour(s) are not NetBox devices: ${nbr.unresolved.filter((u) => u.code === 'remote_unknown').slice(0, 3).map((u) => u.remote).join(', ')}${nbr.unknown > 3 ? ' …' : ''}`);
+      const waiting = nbr.unresolved.length - nbr.unknown;
+      if (waiting) add('neighbors_unresolved', 'info', 'cables', null, null, `${waiting} neighbour(s) could not be matched to NetBox interfaces`);
+    }
   }
 
   const sev = new Set(issues.map((i) => i.severity));
diff --git a/backend/modules/discovery/inventory.service.js b/backend/modules/discovery/inventory.service.js
index a30f302..5be4a5e 100644
--- a/backend/modules/discovery/inventory.service.js
+++ b/backend/modules/discovery/inventory.service.js
@@ -249,6 +249,72 @@ async function fetchInterfaceIndex(index, items) {
   }
 }
 
+/**
+ * Phase 4 reads: the NetBox devices LLDP/CDP neighbours point at (by name, serial or management IP),
+ * their VC members, and the interfaces of all of them (with cable / link peer fields).
+ */
+async function fetchNeighborIndex(index, items) {
+  const remote = { byName: new Map(), bySerial: new Map(), byIp: new Map(), vcMembers: new Map(index.vcMembers || []) };
+  index.remote = remote;
+  const withNb = items.filter((i) => i.facts && (i.facts.neighbors || []).length && i.target.netboxDeviceId);
+  if (!withNb.length || !index.ifacesByDevice) return;
+  const names = new Set();
+  const serials = new Set();
+  const ips = new Set();
+  for (const i of withNb) {
+    for (const n of i.facts.neighbors) {
+      if (n.remote_name) names.add(String(n.remote_name).split('.')[0]);
+      if (n.remote_serial) serials.add(String(n.remote_serial).toUpperCase());
+      if (n.remote_mgmt_ip) ips.add(n.remote_mgmt_ip);
+    }
+  }
+  const found = new Map();
+  for (const part of chunks([...names], NETBOX_BATCH)) {
+    for (const d of await netboxFetchAll(`/dcim/devices/?${qs('name__ie', part)}`)) found.set(d.id, d);
+  }
+  for (const part of chunks([...serials], NETBOX_BATCH)) {
+    for (const d of await netboxFetchAll(`/dcim/devices/?${qs('serial', part)}`)) found.set(d.id, d);
+  }
+  const ipOwner = new Map();
+  for (const part of chunks([...ips], NETBOX_BATCH)) {
+    for (const a of await netboxFetchAll(`/ipam/ip-addresses/?${qs('address', part)}`)) {
+      const devId = a.assigned_object?.device?.id;
+      if (devId) ipOwner.set(String(a.address).split('/')[0], devId);
+    }
+  }
+  const missingIds = [...new Set(ipOwner.values())].filter((id) => !found.has(id));
+  for (const part of chunks(missingIds, NETBOX_BATCH)) {
+    for (const d of await netboxFetchAll(`/dcim/devices/?${qs('id', part)}`)) found.set(d.id, d);
+  }
+  const vcIds = [...new Set([...found.values()].map((d) => d.virtual_chassis?.id).filter((id) => id && !remote.vcMembers.has(id)))];
+  for (const part of chunks(vcIds, NETBOX_BATCH)) {
+    for (const d of await netboxFetchAll(`/dcim/devices/?${qs('virtual_chassis_id', part)}`)) {
+      remote.vcMembers.set(d.virtual_chassis.id, [...(remote.vcMembers.get(d.virtual_chassis.id) || []), d]);
+    }
+  }
+  const add = (map, key, d) => {
+    if (!key) return;
+    const list = map.get(key) || [];
+    if (!list.some((x) => x.id === d.id)) list.push(d);
+    map.set(key, list);
+  };
+  for (const d of found.values()) {
+    add(remote.byName, String(d.name || '').toLowerCase().split('.')[0], d);
+    add(remote.bySerial, String(d.serial || '').trim().toUpperCase(), d);
+  }
+  for (const [ip, id] of ipOwner) if (found.has(id)) remote.byIp.set(ip, found.get(id));
+  const ifaceIds = new Set([...found.keys()]);
+  for (const list of remote.vcMembers.values()) for (const d of list) ifaceIds.add(d.id);
+  const todo = [...ifaceIds].filter((id) => !index.ifacesByDevice.has(id));
+  for (const part of chunks(todo, 20)) {
+    for (const n of await netboxFetchAll(`/dcim/interfaces/?${qs('device_id', part)}`)) {
+      const id = n.device?.id;
+      if (!index.ifacesByDevice.has(id)) index.ifacesByDevice.set(id, []);
+      index.ifacesByDevice.get(id).push(n);
+    }
+  }
+}
+
 // ------------------------------------------------------------------ report
 function runJobs(runId) {
   return db
@@ -295,6 +361,7 @@ async function buildReport(runId, { refresh = false } = {}) {
     try {
       index = await fetchNetboxIndex(ids, serials);
       await fetchInterfaceIndex(index, items);
+      await fetchNeighborIndex(index, items);
     } catch (err) {
       netboxError = `NetBox read failed: ${err.message}`;
     }
diff --git a/backend/modules/discovery/neighbors.compare.js b/backend/modules/discovery/neighbors.compare.js
new file mode 100644
index 0000000..d9feb4c
--- /dev/null
+++ b/backend/modules/discovery/neighbors.compare.js
@@ -0,0 +1,172 @@
+/**
+ * Phase 4: LLDP/CDP neighbours vs NetBox cables (pure, no I/O).
+ *
+ * For every neighbour the collector saw:
+ *   local port  -> NetBox interface on the device, its VC members or FEX (same owners as Phase 3)
+ *   remote dev  -> NetBox device by name (domain stripped), then serial (CDP "NAME(SERIAL)"),
+ *                  then management IP (the device owning that IP in NetBox)
+ *   remote port -> NetBox interface of that device or its VC members (case-insensitive name)
+ * Then the cable state of both interfaces decides:
+ *   match    a cable already joins them (directly, or through patch panels: connected_endpoints)
+ *   create   neither interface has a cable
+ *   replace  one or both have a cable to somewhere else, and those cables are direct
+ *            interface-to-interface cables (decided 2026-12-14: replace with approval)
+ *   conflict the other cable runs through a patch panel / circuit: reported, never changed
+ * Neighbours that cannot be resolved are reported (not in NetBox, port unknown) and change nothing.
+ */
+
+const lc = (s) => String(s || '').trim().toLowerCase();
+const short = (s) => lc(s).split('.')[0];
+// NetBox interface types that cannot take a cable
+const NO_CABLE = new Set(['virtual', 'lag', 'bridge']);
+const typeOf = (n) => (n?.type && typeof n.type === 'object' ? n.type.value : n?.type) || '';
+
+const ref = (device, n) => ({ deviceId: device.id, deviceName: device.name, ifaceId: n.id, ifaceName: n.name });
+const peerText = (p) => {
+  if (!p) return '?';
+  const dev = p.device?.name || p.circuit?.cid || '';
+  return dev ? `${dev}:${p.name || p.term_side || ''}` : String(p.name || p.display || p.id);
+};
+
+/** Cable seen from one interface: id, direct?, where it goes. */
+function cableOf(n) {
+  if (!n?.cable) return null;
+  const peers = Array.isArray(n.link_peers) ? n.link_peers : [];
+  const ends = Array.isArray(n.connected_endpoints) ? n.connected_endpoints : [];
+  return {
+    id: Number(n.cable.id ?? n.cable),
+    direct: (n.link_peers_type || 'dcim.interface') === 'dcim.interface',
+    peerIds: peers.map((p) => Number(p.id)),
+    endpointIds: n.connected_endpoints_type === 'dcim.interface' || !n.connected_endpoints_type ? ends.map((p) => Number(p.id)) : [],
+    to: peers.map(peerText).join(', ') || '?',
+    via: (n.link_peers_type || '').replace('dcim.', '')
+  };
+}
+
+/**
+ * @param {object} p
+ * @param {object} p.facts           facts/v1 with neighbors
+ * @param {Array}  p.owners          NetBox devices owning this device's interfaces (Phase 3 owners)
+ * @param {Map}    p.ifacesByDevice  deviceId -> NetBox interfaces (with cable fields)
+ * @param {object} p.remote          { byName: Map, bySerial: Map, byIp: Map, devices: Map, vcMembers: Map }
+ */
+function compareNeighbors({ facts, owners, ifacesByDevice, remote }) {
+  const items = [];
+  const unresolved = [];
+  const localByName = new Map();
+  for (const d of owners) for (const n of ifacesByDevice.get(d.id) || []) localByName.set(lc(n.name), { n, device: d });
+
+  const remoteDevice = (nb) => {
+    const byName = nb.remote_name ? remote.byName.get(short(nb.remote_name)) || [] : [];
+    if (byName.length === 1) return byName[0];
+    if (nb.remote_serial) {
+      const s = remote.bySerial.get(String(nb.remote_serial).toUpperCase()) || [];
+      if (s.length === 1) return s[0];
+    }
+    if (nb.remote_mgmt_ip && remote.byIp.has(nb.remote_mgmt_ip)) return remote.byIp.get(nb.remote_mgmt_ip);
+    if (byName.length > 1) return { ambiguous: byName.map((d) => d.name) };
+    return null;
+  };
+  const remoteIface = (device, name) => {
+    const family = device.virtual_chassis ? remote.vcMembers.get(device.virtual_chassis.id) || [device] : [device];
+    for (const d of family) {
+      const n = (ifacesByDevice.get(d.id) || []).find((x) => lc(x.name) === lc(name));
+      if (n) return { n, device: d };
+    }
+    return null;
+  };
+
+  // A port with several different neighbours sits on a shared segment (unmanaged switch, hub,
+  // hypervisor): no single cable can be right, so it is only reported.
+  // (An entry with only a chassis MAC next to a named one is usually the same box: it is not counted.)
+  const perPort = new Map();
+  for (const nb of facts.neighbors || []) {
+    if (!perPort.has(lc(nb.local_if))) perPort.set(lc(nb.local_if), { named: new Set(), anon: new Set() });
+    const p = perPort.get(lc(nb.local_if));
+    if (nb.remote_name) p.named.add(short(nb.remote_name));
+    else p.anon.add(nb.remote_chassis_id || nb.remote_mgmt_ip || '?');
+  }
+  for (const [k, p] of perPort) perPort.set(k, p.named.size ? p.named : p.anon);
+
+  let matched = 0;
+  const seenKeys = new Set();
+  const reportedShared = new Set();
+  for (const nb of facts.neighbors || []) {
+    const who = nb.remote_name || nb.remote_mgmt_ip || nb.remote_chassis_id || '?';
+    const base = { local: nb.local_if, remote: who, remoteIf: nb.remote_if || null, protocol: nb.protocol };
+    const others = perPort.get(lc(nb.local_if));
+    if (others.size > 1) {
+      if (!reportedShared.has(lc(nb.local_if))) {
+        reportedShared.add(lc(nb.local_if));
+        unresolved.push({ ...base, remote: [...others].join(', '), code: 'multiple_neighbors', reason: `${nb.local_if} sees ${others.size} neighbours (${[...others].join(', ')}): shared segment, no cable proposed` });
+      }
+      continue;
+    }
+    const local = localByName.get(lc(nb.local_if));
+    if (!local) {
+      unresolved.push({ ...base, code: 'local_unknown', reason: `Local port ${nb.local_if} is not in NetBox yet (apply its interface first)` });
+      continue;
+    }
+    if (NO_CABLE.has(typeOf(local.n))) continue; // LLDP on a LAG / virtual port: the members carry the cables
+    const dev = remoteDevice(nb);
+    if (!dev) {
+      unresolved.push({ ...base, code: 'remote_unknown', mgmtIp: nb.remote_mgmt_ip || null, platform: nb.remote_platform || null, reason: `${who} is not a NetBox device` });
+      continue;
+    }
+    if (dev.ambiguous) {
+      unresolved.push({ ...base, code: 'remote_ambiguous', reason: `Several NetBox devices are named ${who}: ${dev.ambiguous.join(', ')}` });
+      continue;
+    }
+    if (!nb.remote_if) {
+      unresolved.push({ ...base, code: 'remote_port_unknown', reason: `${dev.name} did not say which port (LLDP port id is a MAC or number)` });
+      continue;
+    }
+    const rem = remoteIface(dev, nb.remote_if);
+    if (!rem) {
+      unresolved.push({ ...base, code: 'remote_port_unknown', reason: `${dev.name} has no interface ${nb.remote_if} in NetBox (run inventory on it too)` });
+      continue;
+    }
+    if (NO_CABLE.has(typeOf(rem.n))) continue;
+    if (rem.n.id === local.n.id) continue;
+
+    const a = ref(local.device, local.n);
+    const b = ref(rem.device, rem.n);
+    const key = [a.ifaceId, b.ifaceId].sort((x, y) => x - y).join('-');
+    if (seenKeys.has(key)) continue; // CDP and LLDP both reported it
+    seenKeys.add(key);
+
+    const ca = cableOf(local.n);
+    const cb = cableOf(rem.n);
+    if (ca && (ca.peerIds.includes(b.ifaceId) || ca.endpointIds.includes(b.ifaceId))) {
+      matched++;
+      continue;
+    }
+    const old = [ca, cb].filter(Boolean).filter((c, i, arr) => arr.findIndex((x) => x.id === c.id) === i);
+    const describe = (c, side) => ({ id: c.id, from: `${side.deviceName}:${side.ifaceName}`, to: c.to, direct: c.direct, via: c.via });
+    const oldCables = [ca && describe(ca, a), cb && cb.id !== ca?.id && describe(cb, b)].filter(Boolean);
+    const item = { key, a, b, protocol: nb.protocol, oldCables };
+    if (!old.length) items.push({ kind: 'create', ...item });
+    else if (old.every((c) => c.direct)) items.push({ kind: 'replace', ...item });
+    else {
+      items.push({
+        kind: 'conflict',
+        ...item,
+        reason: `NetBox runs ${oldCables.map((c) => `${c.from} through ${c.via || 'a patch panel'} to ${c.to}`).join(' and ')}; ${nb.protocol.toUpperCase()} sees ${b.deviceName}:${b.ifaceName}. Patch cabling is never changed.`
+      });
+    }
+  }
+
+  const count = (k) => items.filter((i) => i.kind === k).length;
+  return {
+    seen: (facts.neighbors || []).length,
+    matched,
+    create: count('create'),
+    replace: count('replace'),
+    conflict: count('conflict'),
+    unknown: unresolved.filter((u) => u.code === 'remote_unknown').length,
+    items,
+    unresolved
+  };
+}
+
+module.exports = { compareNeighbors, cableOf };
diff --git a/backend/modules/discovery/neighbors.compare.test.js b/backend/modules/discovery/neighbors.compare.test.js
new file mode 100644
index 0000000..3e574a0
--- /dev/null
+++ b/backend/modules/discovery/neighbors.compare.test.js
@@ -0,0 +1,107 @@
+/* Phase 4 unit tests: node backend/modules/discovery/neighbors.compare.test.js */
+const { compareNeighbors } = require('./neighbors.compare');
+const { planChanges, normalizePolicies } = require('./changeset.plan');
+
+let pass = 0;
+let fail = 0;
+const ok = (n, c, x = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, JSON.stringify(x)); } };
+
+const D = (id, name, extra = {}) => ({ id, name, serial: '', ...extra });
+const I = (id, devId, name, extra = {}) => ({ id, name, device: { id: devId }, type: { value: '1000base-t' }, cable: null, link_peers: [], ...extra });
+const cable = (id, peer, type = 'dcim.interface', endpoints = null) => ({
+  cable: { id }, link_peers_type: type, link_peers: [peer],
+  connected_endpoints_type: endpoints ? 'dcim.interface' : type === 'dcim.interface' ? 'dcim.interface' : null,
+  connected_endpoints: endpoints || (type === 'dcim.interface' ? [peer] : [])
+});
+
+const dist = D(101, 'DIST-B1-01', { virtual_chassis: { id: 10 } });
+const dist2 = D(102, 'DIST-B1-01-2', { virtual_chassis: { id: 10 } });
+const core = D(301, 'N9K-CORE-01', { serial: 'FDO22150ABC' });
+const fw = D(501, 'FW-DC-01');
+const acc = D(201, 'ACC-FL2-01');
+const spare = D(402, 'SRX-OLD-SPARE');
+const twinA = D(601, 'TWIN'); const twinB = D(602, 'twin.corp');
+const ifaces = new Map([
+  [101, [I(1, 101, 'GigabitEthernet1/0/49'), I(2, 101, 'GigabitEthernet1/0/1', cable(900, { id: 60, name: 'ge-0/0/5', device: { name: 'SRX-OLD-SPARE' } })),
+    I(3, 101, 'GigabitEthernet1/0/2'), I(4, 101, 'Port-channel1', { type: { value: 'lag' } }), I(5, 101, 'GigabitEthernet1/0/10', cable(910, { id: 70, name: '1', device: { name: 'PP-01' } }, 'dcim.frontport', [{ id: 31, name: 'Ethernet1/10' }])),
+    I(6, 101, 'GigabitEthernet1/0/11', cable(911, { id: 71, name: '2', device: { name: 'PP-01' } }, 'dcim.frontport', [{ id: 99, name: 'x' }])),
+    I(7, 101, 'GigabitEthernet1/0/12'), I(8, 101, 'GigabitEthernet1/0/3'), I(9, 101, 'GigabitEthernet1/0/4'), I(10, 101, 'GigabitEthernet1/0/5'),
+    I(11, 101, 'GigabitEthernet1/0/6'), I(12, 101, 'GigabitEthernet1/0/7'), I(13, 101, 'GigabitEthernet1/0/8')]],
+  [102, [I(20, 102, 'GigabitEthernet2/0/49')]],
+  [301, [I(30, 301, 'Ethernet1/1'), I(31, 301, 'Ethernet1/10'), I(32, 301, 'Ethernet1/11'), I(33, 301, 'Ethernet1/12', cable(920, { id: 80, name: 'Gi0/2', device: { name: 'ACC-FL2-01' } }))]],
+  [501, [I(50, 501, 'port1')]],
+  [201, [I(40, 201, 'GigabitEthernet0/24', cable(930, { id: 20, name: 'GigabitEthernet2/0/49', device: { name: 'DIST-B1-01-2' } })), I(80, 201, 'GigabitEthernet0/2', cable(920, { id: 33, name: 'Ethernet1/12', device: { name: 'N9K-CORE-01' } }))]],
+  [402, [I(60, 402, 'ge-0/0/5', cable(900, { id: 2, name: 'GigabitEthernet1/0/1', device: { name: 'DIST-B1-01' } }))]]
+]);
+// Gi2/0/49 <-> ACC Gi0/24 already cabled (930)
+ifaces.get(102)[0] = I(20, 102, 'GigabitEthernet2/0/49', cable(930, { id: 40, name: 'GigabitEthernet0/24', device: { name: 'ACC-FL2-01' } }));
+
+const remote = {
+  byName: new Map([['dist-b1-01', [dist]], ['n9k-core-01', [core]], ['fw-dc-01', [fw]], ['acc-fl2-01', [acc]], ['twin', [twinA, twinB]]]),
+  bySerial: new Map([['FDO22150ABC', [core]]]),
+  byIp: new Map([['10.0.0.1', fw]]),
+  vcMembers: new Map([[10, [dist, dist2]]])
+};
+const N = (local_if, remote_name, remote_if, extra = {}) => ({ protocol: 'cdp', local_if, remote_name, remote_if, ...extra });
+const facts = {
+  device: { platform: 'ios' },
+  neighbors: [
+    N('GigabitEthernet1/0/49', 'N9K-CORE-01', 'Ethernet1/1'),
+    { ...N('GigabitEthernet1/0/49', 'N9K-CORE-01', 'Ethernet1/1'), protocol: 'lldp' }, // same link twice
+    N('GigabitEthernet2/0/49', 'ACC-FL2-01', 'GigabitEthernet0/24'), // already cabled, member port
+    N('GigabitEthernet1/0/1', 'FW-DC-01', 'port1'), // has direct cable to spare -> replace
+    N('GigabitEthernet1/0/10', 'N9K-CORE-01', 'Ethernet1/10'), // through patch panel, right end -> match
+    N('GigabitEthernet1/0/11', 'N9K-CORE-01', 'Ethernet1/11'), // patch panel to elsewhere -> conflict
+    N('GigabitEthernet1/0/12', 'N9K-CORE-01', 'Ethernet1/12'), // remote has direct cable to ACC -> replace (remote side)
+    N('GigabitEthernet1/0/2', 'AP-LOBBY-01', 'GigabitEthernet0', { remote_mgmt_ip: '10.10.20.31' }),
+    N('GigabitEthernet1/0/3', 'N9K-CORE-02', 'Ethernet1/9', { remote_serial: 'FDO22150ABC' }), // name unknown, serial known
+    N('GigabitEthernet1/0/4', 'fw-unknown-name', 'port1', { remote_mgmt_ip: '10.0.0.1' }), // IP fallback
+    N('GigabitEthernet1/0/5', 'N9K-CORE-01', 'Ethernet9/9'),
+    N('GigabitEthernet1/0/6', 'TWIN', 'Gi0/1'),
+    N('GigabitEthernet1/0/7', 'ESX-01', 'vmnic0'), N('GigabitEthernet1/0/7', 'ESX-02', 'vmnic0'), // shared segment
+    N('Port-channel1', 'N9K-CORE-01', 'port-channel10'),
+    N('GigabitEthernet3/0/1', 'N9K-CORE-01', 'Ethernet1/1')
+  ]
+};
+const r = compareNeighbors({ facts, owners: [dist, dist2], ifacesByDevice: ifaces, remote });
+const byLocal = (name, kind) => r.items.find((i) => i.a.ifaceName === name && (!kind || i.kind === kind));
+console.log('compareNeighbors');
+ok('create when both ports are free (one item for CDP + LLDP)', byLocal('GigabitEthernet1/0/49', 'create') && r.items.filter((i) => i.a.ifaceName === 'GigabitEthernet1/0/49').length === 1);
+ok('existing direct cable on a stack member port = match', !byLocal('GigabitEthernet2/0/49'));
+const rep = byLocal('GigabitEthernet1/0/1', 'replace');
+ok('direct cable to another device -> replace with old cable described', rep && rep.oldCables[0].id === 900 && rep.oldCables[0].to === 'SRX-OLD-SPARE:ge-0/0/5', rep);
+ok('patch panel leading to the right port = match', !byLocal('GigabitEthernet1/0/10'));
+const pc = byLocal('GigabitEthernet1/0/11');
+ok('patch panel to another port = conflict, never replace', pc?.kind === 'conflict' && /Patch cabling is never changed/.test(pc.reason), pc);
+const rr = byLocal('GigabitEthernet1/0/12');
+ok('remote side cabled elsewhere -> replace that cable', rr?.kind === 'replace' && rr.oldCables.map((c) => c.id).join() === '920', rr);
+ok('serial fallback when name is unknown', r.unresolved.some((u) => u.remote === 'N9K-CORE-02' && u.code === 'remote_port_unknown'));
+ok('management IP fallback finds FW-DC-01', r.items.some((i) => i.a.ifaceName === 'GigabitEthernet1/0/4' && i.b.deviceName === 'FW-DC-01'));
+ok('two neighbours on one port = shared segment, reported once, nothing proposed', r.unresolved.filter((u) => u.code === 'multiple_neighbors').length === 1 && !r.items.some((i) => i.a.ifaceName === 'GigabitEthernet1/0/7'));
+ok('device not in NetBox reported, nothing proposed', r.unresolved.some((u) => u.code === 'remote_unknown' && u.remote === 'AP-LOBBY-01' && u.mgmtIp === '10.10.20.31'));
+ok('unknown remote port reported', r.unresolved.some((u) => u.code === 'remote_port_unknown' && /Ethernet9\/9/.test(u.reason)));
+ok('two NetBox devices with the same short name = ambiguous', r.unresolved.some((u) => u.code === 'remote_ambiguous'));
+ok('LAG ports are skipped (members carry the cables)', !r.items.some((i) => i.a.ifaceName === 'Port-channel1') && !r.unresolved.some((u) => u.local === 'Port-channel1'));
+ok('local port not in NetBox yet', r.unresolved.some((u) => u.code === 'local_unknown' && u.local === 'GigabitEthernet3/0/1'));
+ok('counts', r.create === 2 && r.replace === 2 && r.conflict === 1 && r.matched === 2 && r.unknown === 1, { c: r.create, rp: r.replace, cf: r.conflict, m: r.matched, u: r.unknown });
+
+console.log('planner');
+const row = (name, id, items) => ({ targetId: `t-${id}`, name, status: 'drift', issues: [], device: {}, netbox: { id, name }, neighbors: { items } });
+const other = compareNeighbors({
+  facts: { device: { platform: 'nxos' }, neighbors: [N('Ethernet1/1', 'DIST-B1-01', 'GigabitEthernet1/0/49')] },
+  owners: [core], ifacesByDevice: ifaces, remote
+});
+ok('the other end proposes the same link', other.items[0]?.key === byLocal('GigabitEthernet1/0/49').key);
+const plan = planChanges([row('DIST-B1-01', 101, r.items), row('N9K-CORE-01', 301, other.items)], {});
+const kinds = plan.changes.map((c) => c.kind);
+ok('one change per physical link', kinds.filter((k) => k === 'cable.create').length === 2 && kinds.filter((k) => k === 'cable.replace').length === 2, kinds);
+ok('replacements before creations', kinds.indexOf('cable.replace') < kinds.indexOf('cable.create'));
+const pr = plan.changes.find((c) => c.kind === 'cable.replace' && c.proposed.a.ifaceName === 'GigabitEthernet1/0/1');
+ok('replace carries the cable ids to delete and the old cables as "current"', pr.proposed.deleteCableIds.join() === '900' && pr.current[0].id === 900 && pr.policy === 'approve');
+ok('conflict goes to skipped', plan.skipped.some((s) => s.code === 'cable_conflict'));
+ok('cable_replace can never be auto', normalizePolicies({ cable_replace: 'auto' }).cable_replace === 'approve' && normalizePolicies({ cable_create: 'auto' }).cable_create === 'auto');
+const ign = planChanges([row('DIST-B1-01', 101, r.items)], { cable_replace: 'ignore' });
+ok('ignore policy drops replacements', !ign.changes.some((c) => c.kind === 'cable.replace') && ign.ignored === 2);
+
+console.log(`\n${pass} passed, ${fail} failed`);
+process.exit(fail ? 1 : 0);
diff --git a/collector/tests/recorded/fortios_ha/expected_neighbors.json b/collector/tests/recorded/fortios_ha/expected_neighbors.json
new file mode 100644
index 0000000..44fbc21
--- /dev/null
+++ b/collector/tests/recorded/fortios_ha/expected_neighbors.json
@@ -0,0 +1,22 @@
+[
+ {
+  "protocol": "lldp",
+  "local_if": "port1",
+  "remote_name": "DIST-B1-01",
+  "remote_if": "GigabitEthernet1/0/1",
+  "remote_port_desc": "GigabitEthernet1/0/1",
+  "remote_chassis_id": "00:1E:F7:AA:BB:00",
+  "remote_mgmt_ip": "10.10.99.2",
+  "remote_platform": "Cisco IOS Software, C3750E Software, Version 15.0(2)SE11",
+  "remote_caps": [
+   "bridge",
+   "router"
+  ]
+ },
+ {
+  "protocol": "lldp",
+  "local_if": "port9",
+  "remote_if": "TenGigabitEthernet1/1/4",
+  "remote_chassis_id": "58:8D:09:00:00:09"
+ }
+]
diff --git a/collector/tests/recorded/fortios_ha/lldp_neighbors.json b/collector/tests/recorded/fortios_ha/lldp_neighbors.json
new file mode 100644
index 0000000..de5ac4c
--- /dev/null
+++ b/collector/tests/recorded/fortios_ha/lldp_neighbors.json
@@ -0,0 +1,42 @@
+{
+ "http_method": "GET",
+ "results": [
+  {
+   "mac": "00:1e:f7:aa:bb:01",
+   "chassis_id": "00:1e:f7:aa:bb:00",
+   "port": "port1",
+   "port_id": "Gi1/0/1",
+   "port_description": "GigabitEthernet1/0/1",
+   "system_name": "DIST-B1-01.corp.local",
+   "system_description": "Cisco IOS Software, C3750E Software, Version 15.0(2)SE11",
+   "enabled_capabilities": [
+    "bridge",
+    "router"
+   ],
+   "management_address": [
+    {
+     "address": "10.10.99.2",
+     "type": "ipv4"
+    }
+   ]
+  },
+  {
+   "mac": "58:8d:09:00:00:09",
+   "chassis_id": "58:8d:09:00:00:09",
+   "port": "port9",
+   "port_id": "Te1/1/4",
+   "port_description": "",
+   "system_name": "",
+   "system_description": "",
+   "management_address": []
+  }
+ ],
+ "vdom": "root",
+ "path": "network",
+ "name": "lldp",
+ "action": "neighbors",
+ "status": "success",
+ "serial": "FG1K1FTB00000001",
+ "version": "v7.2.8",
+ "build": 1639
+}
\ No newline at end of file
diff --git a/collector/tests/recorded/ios_2960g/show_cdp_neighbors_detail.txt b/collector/tests/recorded/ios_2960g/show_cdp_neighbors_detail.txt
new file mode 100644
index 0000000..9696204
--- /dev/null
+++ b/collector/tests/recorded/ios_2960g/show_cdp_neighbors_detail.txt
@@ -0,0 +1 @@
+% CDP is not enabled
diff --git a/collector/tests/recorded/ios_2960g/show_lldp_neighbors_detail.txt b/collector/tests/recorded/ios_2960g/show_lldp_neighbors_detail.txt
new file mode 100644
index 0000000..60ab287
--- /dev/null
+++ b/collector/tests/recorded/ios_2960g/show_lldp_neighbors_detail.txt
@@ -0,0 +1 @@
+% LLDP is not enabled
diff --git a/collector/tests/recorded/ios_3750e_stack/expected_neighbors.json b/collector/tests/recorded/ios_3750e_stack/expected_neighbors.json
new file mode 100644
index 0000000..403f589
--- /dev/null
+++ b/collector/tests/recorded/ios_3750e_stack/expected_neighbors.json
@@ -0,0 +1,73 @@
+[
+ {
+  "protocol": "cdp",
+  "local_if": "GigabitEthernet1/0/49",
+  "remote_name": "N9K-CORE-01",
+  "remote_if": "Ethernet1/1",
+  "remote_port_desc": "UPLINK-DIST-B1",
+  "remote_chassis_id": "00:DE:FB:11:22:01",
+  "remote_serial": "FDO22150ABC",
+  "remote_mgmt_ip": "10.255.0.13",
+  "remote_platform": "N9K-C93180YC-EX",
+  "remote_caps": [
+   "Router",
+   "Switch",
+   "IGMP",
+   "Filtering",
+   "Supports-STP-Dispute"
+  ]
+ },
+ {
+  "protocol": "cdp",
+  "local_if": "GigabitEthernet2/0/49",
+  "remote_name": "ACC-FL2-01",
+  "remote_if": "GigabitEthernet0/24",
+  "remote_mgmt_ip": "10.10.99.21",
+  "remote_platform": "cisco WS-C2960G-24TC-L",
+  "remote_caps": [
+   "Switch",
+   "IGMP"
+  ]
+ },
+ {
+  "protocol": "cdp",
+  "local_if": "GigabitEthernet1/0/2",
+  "remote_name": "SEP001122334455",
+  "remote_if": "Port 1",
+  "remote_mgmt_ip": "10.10.10.77",
+  "remote_platform": "Cisco IP Phone 7841",
+  "remote_caps": [
+   "Host",
+   "Phone",
+   "Two-port",
+   "Mac",
+   "Relay"
+  ]
+ },
+ {
+  "protocol": "lldp",
+  "local_if": "GigabitEthernet1/0/1",
+  "remote_name": "FW-DC-01",
+  "remote_if": "port1",
+  "remote_port_desc": "port1",
+  "remote_chassis_id": "00:09:0F:09:00:01",
+  "remote_mgmt_ip": "10.0.0.1",
+  "remote_platform": "FortiGate-1000F v7.2.8,build1639,240313 (GA.M)",
+  "remote_caps": [
+   "R"
+  ]
+ },
+ {
+  "protocol": "lldp",
+  "local_if": "GigabitEthernet1/0/48",
+  "remote_name": "AP-LOBBY-01",
+  "remote_if": "GigabitEthernet0",
+  "remote_port_desc": "Gi0",
+  "remote_chassis_id": "70:69:5A:11:22:33",
+  "remote_mgmt_ip": "10.10.20.31",
+  "remote_platform": "Cisco AP Software, ap3g2-k9w8 Version: 15.3(3)JF15",
+  "remote_caps": [
+   "B"
+  ]
+ }
+]
diff --git a/collector/tests/recorded/ios_3750e_stack/show_cdp_neighbors_detail.txt b/collector/tests/recorded/ios_3750e_stack/show_cdp_neighbors_detail.txt
new file mode 100644
index 0000000..4e34b9d
--- /dev/null
+++ b/collector/tests/recorded/ios_3750e_stack/show_cdp_neighbors_detail.txt
@@ -0,0 +1,47 @@
+-------------------------
+Device ID: N9K-CORE-01(FDO22150ABC)
+Entry address(es): 
+  IP address: 10.255.0.13
+Platform: N9K-C93180YC-EX,  Capabilities: Router Switch IGMP Filtering Supports-STP-Dispute 
+Interface: GigabitEthernet1/0/49,  Port ID (outgoing port): Ethernet1/1
+Holdtime : 151 sec
+
+Version :
+Cisco Nexus Operating System (NX-OS) Software, Version 9.3(10)
+
+advertisement version: 2
+Native VLAN: 99
+Duplex: full
+Management address(es): 
+  IP address: 10.255.0.13
+
+-------------------------
+Device ID: ACC-FL2-01.corp.local
+Entry address(es): 
+  IP address: 10.10.99.21
+Platform: cisco WS-C2960G-24TC-L,  Capabilities: Switch IGMP 
+Interface: GigabitEthernet2/0/49,  Port ID (outgoing port): GigabitEthernet0/24
+Holdtime : 172 sec
+
+Version :
+Cisco IOS Software, C2960 Software (C2960-LANBASEK9-M), Version 12.2(55)SE10, RELEASE SOFTWARE (fc1)
+
+advertisement version: 2
+Native VLAN: 99
+Duplex: full
+Management address(es): 
+  IP address: 10.10.99.21
+
+-------------------------
+Device ID: SEP001122334455
+Entry address(es): 
+  IP address: 10.10.10.77
+Platform: Cisco IP Phone 7841,  Capabilities: Host Phone Two-port Mac Relay 
+Interface: GigabitEthernet1/0/2,  Port ID (outgoing port): Port 1
+Holdtime : 133 sec
+
+Version :
+sip78xx.14-1-1-0001-136
+
+advertisement version: 2
+
diff --git a/collector/tests/recorded/ios_3750e_stack/show_lldp_neighbors_detail.txt b/collector/tests/recorded/ios_3750e_stack/show_lldp_neighbors_detail.txt
new file mode 100644
index 0000000..cf6b465
--- /dev/null
+++ b/collector/tests/recorded/ios_3750e_stack/show_lldp_neighbors_detail.txt
@@ -0,0 +1,55 @@
+------------------------------------------------
+Local Intf: Gi1/0/1
+Chassis id: 0009.0f09.0001
+Port id: port1
+Port Description: port1
+System Name: FW-DC-01
+
+System Description: 
+FortiGate-1000F v7.2.8,build1639,240313 (GA.M)
+
+Time remaining: 98 seconds
+System Capabilities: B,R
+Enabled Capabilities: R
+Management Addresses:
+    IP: 10.0.0.1
+Auto Negotiation - not supported
+Physical media capabilities - not advertised
+Media Attachment Unit type - not advertised
+Vlan ID: - not advertised
+
+------------------------------------------------
+Local Intf: Gi1/0/49
+Chassis id: 00de.fb11.2201
+Port id: Ethernet1/1
+Port Description: UPLINK-DIST-B1
+System Name: N9K-CORE-01
+
+System Description: 
+Cisco Nexus Operating System (NX-OS) Software 9.3(10)
+TAC support: http://www.cisco.com/tac
+
+Time remaining: 101 seconds
+System Capabilities: B,R
+Enabled Capabilities: B,R
+Management Addresses:
+    IP: 10.255.0.13
+
+------------------------------------------------
+Local Intf: Gi1/0/48
+Chassis id: 7069.5a11.2233
+Port id: 7069.5a11.2233
+Port Description: Gi0
+System Name: AP-LOBBY-01.corp.local
+
+System Description: 
+Cisco AP Software, ap3g2-k9w8 Version: 15.3(3)JF15
+
+Time remaining: 110 seconds
+System Capabilities: B
+Enabled Capabilities: B
+Management Addresses:
+    IP: 10.10.20.31
+
+Total entries displayed: 3
+
diff --git a/collector/tests/recorded/junos_srx_cluster/expected_neighbors.json b/collector/tests/recorded/junos_srx_cluster/expected_neighbors.json
new file mode 100644
index 0000000..215011b
--- /dev/null
+++ b/collector/tests/recorded/junos_srx_cluster/expected_neighbors.json
@@ -0,0 +1,24 @@
+[
+ {
+  "protocol": "lldp",
+  "local_if": "ge-0/0/2",
+  "remote_name": "FW-DC-01",
+  "remote_if": "port3",
+  "remote_chassis_id": "00:09:0F:09:00:01"
+ },
+ {
+  "protocol": "lldp",
+  "local_if": "ge-0/0/1",
+  "remote_name": "DIST-B1-01",
+  "remote_if": "GigabitEthernet2/0/1",
+  "remote_port_desc": "GigabitEthernet2/0/1",
+  "remote_chassis_id": "00:1E:F7:AA:BB:00"
+ },
+ {
+  "protocol": "lldp",
+  "local_if": "ge-7/0/1",
+  "remote_name": "DIST-B1-01",
+  "remote_if": "GigabitEthernet2/0/2",
+  "remote_chassis_id": "00:1E:F7:AA:BB:00"
+ }
+]
diff --git a/collector/tests/recorded/junos_srx_cluster/show_lldp_neighbors_display_json.txt b/collector/tests/recorded/junos_srx_cluster/show_lldp_neighbors_display_json.txt
new file mode 100644
index 0000000..ea4a467
--- /dev/null
+++ b/collector/tests/recorded/junos_srx_cluster/show_lldp_neighbors_display_json.txt
@@ -0,0 +1,136 @@
+{primary:node0}
+{
+ "multi-routing-engine-results": [
+  {
+   "multi-routing-engine-item": [
+    {
+     "re-name": [
+      {
+       "data": "node0"
+      }
+     ],
+     "lldp-neighbors-information": [
+      {
+       "lldp-neighbor-information": [
+        {
+         "lldp-local-port-id": [
+          {
+           "data": "ge-0/0/2"
+          }
+         ],
+         "lldp-local-parent-interface-name": [
+          {
+           "data": "-"
+          }
+         ],
+         "lldp-remote-chassis-id-subtype": [
+          {
+           "data": "Mac address"
+          }
+         ],
+         "lldp-remote-chassis-id": [
+          {
+           "data": "00:09:0f:09:00:01"
+          }
+         ],
+         "lldp-remote-port-id-subtype": [
+          {
+           "data": "Interface name"
+          }
+         ],
+         "lldp-remote-port-id": [
+          {
+           "data": "port3"
+          }
+         ],
+         "lldp-remote-system-name": [
+          {
+           "data": "FW-DC-01"
+          }
+         ]
+        },
+        {
+         "lldp-local-port-id": [
+          {
+           "data": "ge-0/0/1.0"
+          }
+         ],
+         "lldp-local-parent-interface-name": [
+          {
+           "data": "reth0"
+          }
+         ],
+         "lldp-remote-chassis-id-subtype": [
+          {
+           "data": "Mac address"
+          }
+         ],
+         "lldp-remote-chassis-id": [
+          {
+           "data": "00:1e:f7:aa:bb:00"
+          }
+         ],
+         "lldp-remote-port-id-subtype": [
+          {
+           "data": "Locally assigned"
+          }
+         ],
+         "lldp-remote-port-id": [
+          {
+           "data": "10149"
+          }
+         ],
+         "lldp-remote-port-description": [
+          {
+           "data": "GigabitEthernet2/0/1"
+          }
+         ],
+         "lldp-remote-system-name": [
+          {
+           "data": "DIST-B1-01"
+          }
+         ]
+        }
+       ]
+      }
+     ]
+    },
+    {
+     "re-name": [
+      {
+       "data": "node1"
+      }
+     ],
+     "lldp-neighbors-information": [
+      {
+       "lldp-neighbor-information": [
+        {
+         "lldp-local-port-id": [
+          {
+           "data": "ge-7/0/1"
+          }
+         ],
+         "lldp-remote-chassis-id": [
+          {
+           "data": "00:1e:f7:aa:bb:00"
+          }
+         ],
+         "lldp-remote-port-id": [
+          {
+           "data": "Gi2/0/2"
+          }
+         ],
+         "lldp-remote-system-name": [
+          {
+           "data": "DIST-B1-01"
+          }
+         ]
+        }
+       ]
+      }
+     ]
+    }
+   ]
+  }
+ ]
+}
\ No newline at end of file
diff --git a/collector/tests/recorded/nxos_9k_fex/expected_neighbors.json b/collector/tests/recorded/nxos_9k_fex/expected_neighbors.json
new file mode 100644
index 0000000..dcdeabd
--- /dev/null
+++ b/collector/tests/recorded/nxos_9k_fex/expected_neighbors.json
@@ -0,0 +1,43 @@
+[
+ {
+  "protocol": "cdp",
+  "local_if": "Ethernet1/1",
+  "remote_name": "DIST-B1-01",
+  "remote_if": "GigabitEthernet1/0/49",
+  "remote_port_desc": "UPLINK-CORE-A",
+  "remote_chassis_id": "00:1E:F7:AA:BB:00",
+  "remote_mgmt_ip": "10.10.99.2",
+  "remote_platform": "cisco WS-C3750E-48PD-S",
+  "remote_caps": [
+   "router",
+   "switch",
+   "IGMP_cnd_filtering"
+  ]
+ },
+ {
+  "protocol": "cdp",
+  "local_if": "mgmt0",
+  "remote_name": "OOB-SW-01",
+  "remote_if": "GigabitEthernet1/0/13",
+  "remote_mgmt_ip": "10.255.0.1",
+  "remote_platform": "cisco WS-C2960X-48TS-L",
+  "remote_caps": [
+   "switch",
+   "IGMP_cnd_filtering"
+  ]
+ },
+ {
+  "protocol": "lldp",
+  "local_if": "Ethernet1/49",
+  "remote_name": "N9K-CORE-02",
+  "remote_if": "Ethernet1/49",
+  "remote_port_desc": "VPC-PEER",
+  "remote_chassis_id": "00:DE:FB:11:33:01",
+  "remote_mgmt_ip": "10.255.0.14",
+  "remote_platform": "Cisco Nexus Operating System (NX-OS) Software 9.3(10)",
+  "remote_caps": [
+   "B",
+   "R"
+  ]
+ }
+]
diff --git a/collector/tests/recorded/nxos_9k_fex/show_cdp_neighbors_detail_json.txt b/collector/tests/recorded/nxos_9k_fex/show_cdp_neighbors_detail_json.txt
new file mode 100644
index 0000000..b9ffd21
--- /dev/null
+++ b/collector/tests/recorded/nxos_9k_fex/show_cdp_neighbors_detail_json.txt
@@ -0,0 +1,38 @@
+{
+ "TABLE_cdp_neighbor_detail_info": {
+  "ROW_cdp_neighbor_detail_info": [
+   {
+    "ifindex": "436207616",
+    "device_id": "DIST-B1-01.corp.local",
+    "sysname": "DIST-B1-01",
+    "v4addr": "10.10.99.2",
+    "platform_id": "cisco WS-C3750E-48PD-S",
+    "capability": [
+     "router",
+     "switch",
+     "IGMP_cnd_filtering"
+    ],
+    "intf_id": "Ethernet1/1",
+    "port_id": "GigabitEthernet1/0/49",
+    "ttl": "151",
+    "version": "Cisco IOS Software, C3750E Software, Version 15.0(2)SE11",
+    "v4mgmtaddr": "10.10.99.2",
+    "duplexmode": "full",
+    "nativevlan": "99"
+   },
+   {
+    "ifindex": "83886080",
+    "device_id": "OOB-SW-01",
+    "v4mgmtaddr": "10.255.0.1",
+    "platform_id": "cisco WS-C2960X-48TS-L",
+    "capability": [
+     "switch",
+     "IGMP_cnd_filtering"
+    ],
+    "intf_id": "mgmt0",
+    "port_id": "GigabitEthernet1/0/13",
+    "ttl": "170"
+   }
+  ]
+ }
+}
\ No newline at end of file
diff --git a/collector/tests/recorded/nxos_9k_fex/show_lldp_neighbors_detail_json.txt b/collector/tests/recorded/nxos_9k_fex/show_lldp_neighbors_detail_json.txt
new file mode 100644
index 0000000..7274bfc
--- /dev/null
+++ b/collector/tests/recorded/nxos_9k_fex/show_lldp_neighbors_detail_json.txt
@@ -0,0 +1,34 @@
+{
+ "TABLE_nbor_detail": {
+  "ROW_nbor_detail": [
+   {
+    "chassis_type": "Mac Address",
+    "chassis_id": "00de.fb11.3301",
+    "p_type": "Interface Name",
+    "port_id": "Ethernet1/49",
+    "l_port_id": "Eth1/49",
+    "port_desc": "VPC-PEER",
+    "sys_name": "N9K-CORE-02",
+    "sys_desc": "Cisco Nexus Operating System (NX-OS) Software 9.3(10)",
+    "ttl": "112",
+    "system_capability": "B, R",
+    "enabled_capability": "B, R",
+    "mgmt_addr_type": "IPV4",
+    "mgmt_addr": "10.255.0.14",
+    "vlan_id": "1"
+   },
+   {
+    "chassis_type": "Mac Address",
+    "chassis_id": "001e.f7aa.bb00",
+    "p_type": "Interface Name",
+    "port_id": "Gi1/0/49",
+    "l_port_id": "Eth1/1",
+    "port_desc": "UPLINK-CORE-A",
+    "sys_name": "DIST-B1-01.corp.local",
+    "sys_desc": "Cisco IOS Software, C3750E Software (C3750E-UNIVERSALK9-M), Version 15.0(2)SE11",
+    "enabled_capability": "B, R",
+    "mgmt_addr": "10.10.99.2"
+   }
+  ]
+ }
+}
\ No newline at end of file
diff --git a/collector/tests/test_facts.py b/collector/tests/test_facts.py
index d7239b2..3e218de 100644
--- a/collector/tests/test_facts.py
+++ b/collector/tests/test_facts.py
@@ -25,10 +25,13 @@ JUNOS_PREP = {
 
 
 IFACE = {
-    "ios": ("show interfaces", "show interfaces switchport", "show etherchannel summary", "show ip interface", "show vlan brief"),
+    "ios": ("show interfaces", "show interfaces switchport", "show etherchannel summary", "show ip interface", "show vlan brief",
+            "show cdp neighbors detail", "show lldp neighbors detail"),
     "nxos": ("show interface | json", "show interface switchport | json", "show port-channel summary | json",
-             "show ip interface vrf all | json", "show vlan brief | json"),
-    "junos": ("show interfaces terse | display json", "show interfaces descriptions | display json"),
+             "show ip interface vrf all | json", "show vlan brief | json",
+             "show cdp neighbors detail | json", "show lldp neighbors detail | json"),
+    "junos": ("show interfaces terse | display json", "show interfaces descriptions | display json",
+              "show lldp neighbors | display json"),
 }
 
 
@@ -79,6 +82,10 @@ def test_ios_stack_over_legacy_ssh():
     by = {i["name"]: i for i in out["interfaces"]}
     assert by["GigabitEthernet2/0/49"]["lag"] == "Port-channel1" and by["Vlan10"]["ipv4"] == ["10.10.10.2/24", "10.10.11.2/24"]
     assert [v["vid"] for v in out["vlans"]] == [1, 10, 20, 99, 200]
+    # Phase 4: CDP + LLDP, the same link seen by both is one entry
+    nb = {n["local_if"]: n for n in out["neighbors"]}
+    assert (nb["GigabitEthernet1/0/49"]["remote_name"], nb["GigabitEthernet1/0/49"]["remote_if"]) == ("N9K-CORE-01", "Ethernet1/1")
+    assert nb["GigabitEthernet1/0/49"]["remote_serial"] == "FDO22150ABC" and len(out["neighbors"]) == 5
 
 
 def test_ios_single_switch_rejecting_show_switch():
@@ -103,6 +110,8 @@ def test_nxos_with_fex():
     assert [m["position"] for m in out["device"]["members"]] == [101, 102, 103]
     assert out["warnings"] == ["ssh: FEX not online: 103"]
     assert {i["name"] for i in out["interfaces"]} >= {"Ethernet101/1/1", "port-channel10", "Vlan100"}
+    assert {(n["local_if"], n["remote_name"]) for n in out["neighbors"]} == {
+        ("Ethernet1/1", "DIST-B1-01"), ("mgmt0", "OOB-SW-01"), ("Ethernet1/49", "N9K-CORE-02")}
 
 
 def test_junos_cluster():
@@ -117,6 +126,7 @@ def test_junos_cluster():
     assert (d["hostname"], d["model"], d["serial"]) == ("SRX-EDGE-01", "SRX1500", "DB4419AF0123")
     assert [(m["position"], m["role"]) for m in d["members"]] == [(0, "primary"), (1, "secondary")]
     assert next(i for i in out["interfaces"] if i["name"] == "reth0.100")["ipv4"] == ["10.100.0.1/24"]
+    assert [n["local_if"] for n in out["neighbors"]] == ["ge-0/0/2", "ge-0/0/1", "ge-7/0/1"]
 
 
 class _Forti(BaseHTTPRequestHandler):
@@ -127,7 +137,8 @@ class _Forti(BaseHTTPRequestHandler):
 
     def do_GET(self):
         files = {"/api/v2/monitor/system/status": "system_status.json", "/api/v2/monitor/system/ha-peer": "ha_peer.json",
-                 "/api/v2/cmdb/system/interface?vdom=*": "cmdb_system_interface.json"}
+                 "/api/v2/cmdb/system/interface?vdom=*": "cmdb_system_interface.json",
+                 "/api/v2/monitor/network/lldp/neighbors": "lldp_neighbors.json"}
         name = files.get(self.path)
         if self.headers.get("Authorization") != "Bearer t0k" or not name:
             self.send_response(401 if name else 404)
@@ -152,6 +163,7 @@ def test_fortigate_ha_over_api():
     assert (d["model"], d["serial"], d["os_version"]) == ("FG-1100F", "FG1K1FTB00000001", "7.2.8")
     assert [m["role"] for m in d["members"]] == ["primary", "secondary"]
     assert next(i for i in out["interfaces"] if i["name"] == "LAG-IN")["ipv4"] == ["10.0.0.1/24", "10.0.1.1/24"]
+    assert [(n["local_if"], n["remote_name"], n["remote_if"]) for n in out["neighbors"]][0] == ("port1", "DIST-B1-01", "GigabitEthernet1/0/1")
 
 
 @pytest.mark.skipif(not os.environ.get("TOPOFORGE_TEST_SNMP"), reason="set TOPOFORGE_TEST_SNMP=host:port:community")
diff --git a/collector/tests/test_neighbors.py b/collector/tests/test_neighbors.py
new file mode 100644
index 0000000..61f26ae
--- /dev/null
+++ b/collector/tests/test_neighbors.py
@@ -0,0 +1,97 @@
+"""Phase 4 neighbour parsers (LLDP/CDP) against recorded outputs (tests/recorded/<case>/expected_neighbors.json)."""
+import json
+import re
+import sys
+from pathlib import Path
+
+import pytest
+
+sys.path.insert(0, str(Path(__file__).parent.parent))
+from topoforge_collector.normalize.schema import Neighbor  # noqa: E402
+from topoforge_collector.parsers import nbr_fortios, nbr_ios, nbr_junos, nbr_nxos, nbr_snmp  # noqa: E402
+from topoforge_collector.parsers.common import is_cli_error  # noqa: E402
+from topoforge_collector.parsers.nbr_common import dedupe, guess_platform, make, remote_port, split_name  # noqa: E402
+
+REC = Path(__file__).parent / "recorded"
+CLI = {"ios": nbr_ios, "iosxe": nbr_ios, "nxos": nbr_nxos, "junos": nbr_junos}
+
+
+def slug(cmd: str) -> str:
+    return re.sub(r"[^a-z0-9-]+", "_", cmd.lower()).strip("_") + ".txt"
+
+
+def compact(n: Neighbor) -> dict:
+    return {k: v for k, v in n.model_dump().items() if v not in (None, [])}
+
+
+def parse_case(case: Path):
+    if case.name.startswith("fortios"):
+        return nbr_fortios.build_neighbors(json.loads((case / "lldp_neighbors.json").read_text())), []
+    plat = case.name.split("_")[0]
+    module = CLI[plat]
+    out = {}
+    for cmd in module.COMMANDS:
+        f = case / slug(cmd)
+        if f.exists():
+            t = f.read_text()
+            out[cmd] = "" if is_cli_error(t) else t
+    return module.build_neighbors(out, "ios" if plat == "iosxe" else plat)
+
+
+CASES = [p.parent for p in sorted(REC.glob("*/expected_neighbors.json"))]
+
+
+@pytest.mark.parametrize("case", CASES, ids=[c.name for c in CASES])
+def test_recorded_neighbors(case):
+    got, warnings = parse_case(case)
+    assert warnings == []
+    assert [compact(n) for n in got] == json.loads((case / "expected_neighbors.json").read_text())
+
+
+def test_disabled_cdp_and_lldp_are_not_errors():
+    got, warnings = parse_case(REC / "ios_2960g")
+    assert got == [] and warnings == []
+
+
+def test_helpers():
+    assert split_name("N9K-CORE-01(FDO22150ABC)") == ("N9K-CORE-01", "FDO22150ABC")
+    assert split_name("SW1.corp.local") == ("SW1", None)
+    assert split_name("10.0.0.5") == ("10.0.0.5", None)
+    assert split_name("00:11:22:33:44:55") == (None, None)
+    assert remote_port("Gi1/0/1", None, "ios") == "GigabitEthernet1/0/1"
+    assert remote_port("Eth1/1", None, "nxos") == "Ethernet1/1"
+    assert remote_port("0011.2233.4455", "Gi0/1", "ios") == "GigabitEthernet0/1"  # MAC as port id
+    assert remote_port("10149", "GigabitEthernet2/0/1", "ios") == "GigabitEthernet2/0/1"  # ifIndex as port id
+    assert remote_port("10149", "uplink to core", "ios") is None
+    assert remote_port("ge-0/0/1", None, "junos") == "ge-0/0/1"
+    assert guess_platform("Juniper Networks, Inc. srx1500") == "junos"
+    assert guess_platform("N9K-C93180YC-EX") == "nxos"
+    assert guess_platform("cisco WS-C2960G-24TC-L") == "ios"
+    # nothing to identify the neighbour -> dropped
+    assert make("lldp", "Gi1/0/1", "ios", port_id="1") is None
+    a = make("cdp", "Gi1/0/1", "ios", name="X", port_id="Gi0/1", mgmt=["10.0.0.1"])
+    b = make("lldp", "Gi1/0/1", "ios", name="X.corp", port_id="Gi0/1", chassis="0011.2233.4455")
+    merged = dedupe([b, a])
+    assert len(merged) == 1 and merged[0].protocol == "cdp" and merged[0].remote_chassis_id == "00:11:22:33:44:55"
+
+
+def test_snmp_lldp_and_cdp_mibs():
+    rem, loc, man, cdp = nbr_snmp.LLDP_REM, nbr_snmp.LLDP_LOC, nbr_snmp.LLDP_MAN, nbr_snmp.CDP
+    vb = {
+        f"{loc}.3.49": "Gi1/0/49", f"{loc}.4.49": "GigabitEthernet1/0/49",
+        f"{rem}.5.0.49.1": "0x00defb112201", f"{rem}.7.0.49.1": "Ethernet1/1",
+        f"{rem}.8.0.49.1": "UPLINK", f"{rem}.9.0.49.1": "N9K-CORE-01.corp.local",
+        f"{rem}.10.0.49.1": "Cisco Nexus Operating System (NX-OS) Software",
+        f"{man}.0.49.1.1.4.10.255.0.13": "2",
+        # LLDP port id as hex bytes of text ("Gi0/24")
+        f"{loc}.3.50": "Gi1/0/50", f"{rem}.7.0.50.3": "0x4769302f3234", f"{rem}.9.0.50.3": "ACC-FL2-01",
+        "1.3.6.1.2.1.31.1.1.1.1.10102": "Gi1/0/2",
+        f"{cdp}.4.10102.1": "0x0a0a0a4d", f"{cdp}.6.10102.1": "SEP001122334455",
+        f"{cdp}.7.10102.1": "Port 1", f"{cdp}.8.10102.1": "Cisco IP Phone 7841",
+    }
+    got = {n.local_if: n for n in nbr_snmp.build_neighbors(vb, "ios")}
+    n = got["GigabitEthernet1/0/49"]
+    assert (n.remote_name, n.remote_if, n.remote_mgmt_ip, n.remote_chassis_id) == ("N9K-CORE-01", "Ethernet1/1", "10.255.0.13", "00:DE:FB:11:22:01")
+    assert got["GigabitEthernet1/0/50"].remote_if == "GigabitEthernet0/24"
+    phone = got["GigabitEthernet1/0/2"]
+    assert (phone.protocol, phone.remote_name, phone.remote_mgmt_ip) == ("cdp", "SEP001122334455", "10.10.10.77")
diff --git a/collector/topoforge_collector/__init__.py b/collector/topoforge_collector/__init__.py
index 87724c2..9802d7b 100644
--- a/collector/topoforge_collector/__init__.py
+++ b/collector/topoforge_collector/__init__.py
@@ -1,2 +1,2 @@
 """TopoForge device collector."""
-__version__ = "0.3.0"
+__version__ = "0.4.0"
diff --git a/collector/topoforge_collector/drivers/base.py b/collector/topoforge_collector/drivers/base.py
index a1a232f..18ca731 100644
--- a/collector/topoforge_collector/drivers/base.py
+++ b/collector/topoforge_collector/drivers/base.py
@@ -46,6 +46,7 @@ class ProbeResult:
     warnings: list[str] = field(default_factory=list)
     interfaces: list = field(default_factory=list)  # Phase 3: list[Interface]
     vlans: list = field(default_factory=list)  # Phase 3: list[Vlan]
+    neighbors: list = field(default_factory=list)  # Phase 4: list[Neighbor]
 
 
 class Driver(ABC):
diff --git a/collector/topoforge_collector/drivers/fortigate.py b/collector/topoforge_collector/drivers/fortigate.py
index 6024e8c..2be55ae 100644
--- a/collector/topoforge_collector/drivers/fortigate.py
+++ b/collector/topoforge_collector/drivers/fortigate.py
@@ -9,7 +9,7 @@ import requests
 import urllib3
 
 from ..normalize.schema import DeviceFacts
-from ..parsers import fortios, iface_fortios
+from ..parsers import fortios, iface_fortios, nbr_fortios
 from .base import Driver, DriverError, ProbeResult
 
 
@@ -73,5 +73,12 @@ class FortiGateDriver(Driver):
             warnings += if_w
         except DriverError as e:
             warnings.append(f"interfaces: {e}")
+        neighbors = []
+        try:  # Phase 4, best effort: FortiOS 7.x only, and only where LLDP reception is on
+            neighbors = nbr_fortios.build_neighbors(self._get(nbr_fortios.PATH))
+        except DriverError:
+            pass
+        except Exception as e:  # noqa: BLE001
+            warnings.append(f"neighbour parser failed: {type(e).__name__}: {e}")
         return ProbeResult(device=device, transport="api", driver=self.name, warnings=warnings + parse_warnings,
-                           interfaces=interfaces, vlans=vlans)
+                           interfaces=interfaces, vlans=vlans, neighbors=neighbors)
diff --git a/collector/topoforge_collector/drivers/snmp.py b/collector/topoforge_collector/drivers/snmp.py
index 0fa706e..69b6fc0 100644
--- a/collector/topoforge_collector/drivers/snmp.py
+++ b/collector/topoforge_collector/drivers/snmp.py
@@ -33,7 +33,7 @@ from pysnmp.hlapi.v3arch.asyncio import (
 )
 
 from ..normalize.schema import DeviceFacts
-from ..parsers import entity_mib, iface_snmp
+from ..parsers import entity_mib, iface_snmp, nbr_snmp
 from .base import Driver, DriverError, ProbeResult
 
 WALK_MAX_ROWS = 5000  # per column; a Nexus with many FEX has a few thousand entities
@@ -214,4 +214,10 @@ class SnmpDriver(Driver):
             interfaces = iface_snmp.build_interfaces(self.walk(iface_snmp.ROOTS), data.get("platform"))
         except DriverError as e:
             warnings.append(f"IF-MIB: {e}")
-        return ProbeResult(device=DeviceFacts(**data), transport="snmp", driver=self.name, warnings=warnings, interfaces=interfaces)
+        neighbors = []
+        try:  # Phase 4: LLDP-MIB / CDP-MIB; an agent without them simply returns nothing
+            neighbors = nbr_snmp.build_neighbors(self.walk(nbr_snmp.ROOTS), data.get("platform"))
+        except DriverError as e:
+            warnings.append(f"LLDP/CDP-MIB: {e}")
+        return ProbeResult(device=DeviceFacts(**data), transport="snmp", driver=self.name, warnings=warnings,
+                           interfaces=interfaces, neighbors=neighbors)
diff --git a/collector/topoforge_collector/drivers/ssh_cli.py b/collector/topoforge_collector/drivers/ssh_cli.py
index 13cadc3..f594da3 100644
--- a/collector/topoforge_collector/drivers/ssh_cli.py
+++ b/collector/topoforge_collector/drivers/ssh_cli.py
@@ -11,12 +11,13 @@ from netmiko import ConnectHandler
 from netmiko.exceptions import NetmikoAuthenticationException, NetmikoTimeoutException
 
 from ..normalize.schema import DeviceFacts
-from ..parsers import cisco_ios, cisco_nxos, iface_ios, iface_junos, iface_nxos, junos
+from ..parsers import cisco_ios, cisco_nxos, iface_ios, iface_junos, iface_nxos, junos, nbr_ios, nbr_junos, nbr_nxos
 from ..parsers.common import is_cli_error
 from .base import Driver, DriverError, ProbeResult
 
 PARSERS = {"ios": cisco_ios, "nxos": cisco_nxos, "junos": junos}
 IFACE_PARSERS = {"ios": iface_ios, "nxos": iface_nxos, "junos": iface_junos}  # Phase 3
+NBR_PARSERS = {"ios": nbr_ios, "nxos": nbr_nxos, "junos": nbr_junos}  # Phase 4
 # Commands whose rejection is expected on some models (no stack / no FEX / no cluster)
 OPTIONAL = {"show switch", "show fex", "show chassis cluster status"}
 
@@ -100,10 +101,11 @@ class SshCliDriver(Driver):
         outputs: dict[str, str] = {}
         warnings: list[str] = []
         ifp = IFACE_PARSERS[self.platform]
-        optional = OPTIONAL | set(ifp.OPTIONAL)
+        nbp = NBR_PARSERS[self.platform]
+        optional = OPTIONAL | set(ifp.OPTIONAL) | set(nbp.OPTIONAL)
         try:
             prompt = conn.find_prompt()
-            for cmd in (*parser.COMMANDS, *ifp.COMMANDS):
+            for cmd in (*parser.COMMANDS, *ifp.COMMANDS, *nbp.COMMANDS):
                 full = f"{cmd} | no-more" if self.platform == "junos" else cmd
                 # interface tables of a big stack or Nexus with FEX can take a while
                 budget = max(30, self.timeout * 2) if cmd in parser.COMMANDS else max(120, self.timeout * 4)
@@ -132,5 +134,10 @@ class SshCliDriver(Driver):
             interfaces, vlans, if_warnings = ifp.build_interfaces(outputs)
         except Exception as e:  # noqa: BLE001 - a parser bug must not lose the inventory
             interfaces, vlans, if_warnings = [], [], [f"interface parser failed: {type(e).__name__}: {e}"]
-        return ProbeResult(device=device, transport="ssh", driver=self.name, warnings=warnings + parse_warnings + if_warnings,
-                           interfaces=interfaces, vlans=vlans)
+        try:
+            neighbors, nb_warnings = nbp.build_neighbors(outputs, self.platform)
+        except Exception as e:  # noqa: BLE001
+            neighbors, nb_warnings = [], [f"neighbour parser failed: {type(e).__name__}: {e}"]
+        return ProbeResult(device=device, transport="ssh", driver=self.name,
+                           warnings=warnings + parse_warnings + if_warnings + nb_warnings,
+                           interfaces=interfaces, vlans=vlans, neighbors=neighbors)
diff --git a/collector/topoforge_collector/normalize/schema.py b/collector/topoforge_collector/normalize/schema.py
index d34ff74..a3f69e5 100644
--- a/collector/topoforge_collector/normalize/schema.py
+++ b/collector/topoforge_collector/normalize/schema.py
@@ -75,10 +75,20 @@ class Vlan(_Strict):
 
 
 class Neighbor(_Strict):
+    """A directly connected device seen with LLDP or CDP (Phase 4).
+
+    remote_name is the system name without domain; remote_if is canonicalized for the remote
+    platform when it can be guessed (falls back to IOS rules). When LLDP sends a MAC address as
+    port id, remote_if comes from the port description if that looks like an interface name.
+    """
+
     protocol: Literal["lldp", "cdp"]
     local_if: str
     remote_name: Optional[str] = None
     remote_if: Optional[str] = None
+    remote_port_desc: Optional[str] = None
+    remote_chassis_id: Optional[str] = None
+    remote_serial: Optional[str] = None
     remote_mgmt_ip: Optional[str] = None
     remote_platform: Optional[str] = None
     remote_caps: list[str] = Field(default_factory=list)
diff --git a/collector/topoforge_collector/parsers/iface_junos.py b/collector/topoforge_collector/parsers/iface_junos.py
index 20c861e..e28cd2b 100644
--- a/collector/topoforge_collector/parsers/iface_junos.py
+++ b/collector/topoforge_collector/parsers/iface_junos.py
@@ -10,6 +10,7 @@ Only physical ports, ae bundles and logical units that carry an address are repo
 from __future__ import annotations
 
 import json
+import re
 
 from ..normalize.schema import Interface, Vlan
 from .iface_common import new_iface
@@ -23,9 +24,10 @@ _SKIP = ("bme", "cbp", "dsc", "esi", "fti", "gre", "ipip", "jsrv", "lsi", "mtun"
 
 def load(text: str):
     t = (text or "").strip()
-    i = t.find("{")
+    # skip banners like "{primary:node0}" that cluster members print before the JSON
+    m = re.search(r'\{\s*"', t)
     try:
-        return json.loads(t[i:]) if i >= 0 else {}
+        return json.loads(t[m.start():]) if m else {}
     except ValueError:
         return {}
 
diff --git a/collector/topoforge_collector/parsers/nbr_common.py b/collector/topoforge_collector/parsers/nbr_common.py
new file mode 100644
index 0000000..78bc534
--- /dev/null
+++ b/collector/topoforge_collector/parsers/nbr_common.py
@@ -0,0 +1,104 @@
+"""Helpers shared by the Phase 4 neighbour (LLDP/CDP) parsers."""
+from __future__ import annotations
+
+import ipaddress
+import re
+
+from ..normalize.ifname import canonical
+from ..normalize.schema import Neighbor
+from .iface_common import mac_norm
+
+_SERIAL_RE = re.compile(r"^(?P<name>[^()]+?)\s*\((?P<serial>[A-Za-z0-9]{6,})\)\s*$")
+_IFACE_LIKE = re.compile(r"^[A-Za-z][A-Za-z\-]*\s?\d+([/:.]\d+)*$")
+
+
+def guess_platform(text: str | None) -> str:
+    """Remote platform from CDP platform / LLDP system description (used only to canonicalize names)."""
+    t = (text or "").lower()
+    if "junos" in t or "juniper" in t:
+        return "junos"
+    if "nx-os" in t or "nexus" in t or re.search(r"\bn[3579]k\b|\bn\d{4}", t):
+        return "nxos"
+    if "fortigate" in t or "fortios" in t:
+        return "fortios"
+    return "ios"
+
+
+def split_name(raw: str | None) -> tuple[str | None, str | None]:
+    """'N9K-CORE-01(FDO21120U8N)' -> ('N9K-CORE-01', 'FDO21120U8N');  'SW1.corp.local' -> ('SW1', None)."""
+    s = (raw or "").strip().strip('"')
+    if not s:
+        return None, None
+    serial = None
+    m = _SERIAL_RE.match(s)
+    if m:
+        s, serial = m.group("name").strip(), m.group("serial")
+    try:  # an IP address as system name stays as it is
+        ipaddress.ip_address(s)
+        return s, serial
+    except ValueError:
+        pass
+    if mac_norm(s):  # some phones/APs send only a MAC
+        return None, serial
+    return s.split(".")[0] or None, serial
+
+
+def remote_port(port_id: str | None, port_desc: str | None, platform: str) -> str | None:
+    """Port id unless it is a MAC / number; then the description if it looks like an interface."""
+    pid = (port_id or "").strip()
+    desc = (port_desc or "").strip()
+    usable = pid and not mac_norm(pid) and not pid.isdigit()
+    if usable:
+        return canonical(pid, platform)
+    if desc and _IFACE_LIKE.match(desc):
+        return canonical(desc, platform)
+    return None
+
+
+def first_ipv4(values) -> str | None:
+    for v in values or []:
+        try:
+            ip = ipaddress.ip_address(str(v).strip())
+        except ValueError:
+            continue
+        if ip.version == 4 and not ip.is_unspecified:
+            return str(ip)
+    return None
+
+
+def make(protocol: str, local_if: str, local_platform: str, *, name=None, port_id=None, port_desc=None,
+         chassis=None, mgmt=None, platform_text=None, caps=None) -> Neighbor | None:
+    if not local_if:
+        return None
+    rname, serial = split_name(name)
+    rplat = guess_platform(platform_text)
+    nb = Neighbor(
+        protocol=protocol,
+        local_if=canonical(local_if.strip(), local_platform),
+        remote_name=rname,
+        remote_if=remote_port(port_id, port_desc, rplat),
+        remote_port_desc=(port_desc or "").strip() or None,
+        remote_chassis_id=(mac_norm(chassis) or (str(chassis).strip() if chassis else None)) or None,
+        remote_serial=serial,
+        remote_mgmt_ip=first_ipv4([mgmt] if isinstance(mgmt, str) else mgmt),
+        remote_platform=(platform_text or "").strip()[:120] or None,
+        remote_caps=[c for c in (caps or []) if c],
+    )
+    if not (nb.remote_name or nb.remote_chassis_id or nb.remote_mgmt_ip):
+        return None
+    return nb
+
+
+def dedupe(items: list[Neighbor]) -> list[Neighbor]:
+    """One entry per (local port, remote device, remote port). CDP first: it names Cisco ports exactly."""
+    out: dict[tuple, Neighbor] = {}
+    for n in sorted(items, key=lambda n: 0 if n.protocol == "cdp" else 1):
+        key = (n.local_if.lower(), (n.remote_name or n.remote_chassis_id or "").lower(), (n.remote_if or "").lower())
+        if key in out:
+            have = out[key]
+            for f in ("remote_mgmt_ip", "remote_serial", "remote_chassis_id", "remote_port_desc", "remote_platform"):
+                if not getattr(have, f) and getattr(n, f):
+                    setattr(have, f, getattr(n, f))
+            continue
+        out[key] = n
+    return list(out.values())
diff --git a/collector/topoforge_collector/parsers/nbr_fortios.py b/collector/topoforge_collector/parsers/nbr_fortios.py
new file mode 100644
index 0000000..fb55eb0
--- /dev/null
+++ b/collector/topoforge_collector/parsers/nbr_fortios.py
@@ -0,0 +1,31 @@
+"""FortiOS neighbours: GET /api/v2/monitor/network/lldp/neighbors (FortiOS 7.x, LLDP reception on).
+
+Best effort: older FortiOS has no such endpoint and FortiGates send/receive LLDP only on
+interfaces with lldp-reception enabled. A missing endpoint is not a warning.
+"""
+from __future__ import annotations
+
+from .nbr_common import dedupe, make
+
+PATH = "/api/v2/monitor/network/lldp/neighbors"
+
+
+def build_neighbors(doc) -> list:
+    results = doc.get("results") if isinstance(doc, dict) else doc
+    items = []
+    for r in results or []:
+        if not isinstance(r, dict):
+            continue
+        mgmt = r.get("management_address") or r.get("management_addresses") or []
+        if isinstance(mgmt, dict):
+            mgmt = [mgmt]
+        addrs = [m.get("address") if isinstance(m, dict) else m for m in mgmt]
+        caps = r.get("enabled_capabilities") or r.get("capabilities") or []
+        nb = make("lldp", r.get("port") or r.get("interface") or "", "fortios", name=r.get("system_name"),
+                  port_id=r.get("port_id"), port_desc=r.get("port_description"),
+                  chassis=r.get("chassis_id") or r.get("mac"), mgmt=addrs,
+                  platform_text=r.get("system_description"),
+                  caps=caps if isinstance(caps, list) else str(caps).split(","))
+        if nb:
+            items.append(nb)
+    return dedupe(items)
diff --git a/collector/topoforge_collector/parsers/nbr_ios.py b/collector/topoforge_collector/parsers/nbr_ios.py
new file mode 100644
index 0000000..b7c2002
--- /dev/null
+++ b/collector/topoforge_collector/parsers/nbr_ios.py
@@ -0,0 +1,55 @@
+"""IOS / IOS-XE neighbours: `show cdp neighbors detail` and `show lldp neighbors detail`.
+
+Both are optional: CDP or LLDP may be disabled ("% CDP is not enabled", "% LLDP is not enabled").
+"""
+from __future__ import annotations
+
+import re
+
+from .nbr_common import dedupe, make
+
+COMMANDS = ("show cdp neighbors detail", "show lldp neighbors detail")
+OPTIONAL = set(COMMANDS)
+
+
+def parse_cdp(text: str, platform: str = "ios"):
+    out = []
+    for block in re.split(r"^-{5,}\s*$", text or "", flags=re.M):
+        dev = re.search(r"^Device ID:\s*(.+?)\s*$", block, re.M)
+        intf = re.search(r"^Interface:\s*([^,]+),\s*Port ID \(outgoing port\):\s*(.+?)\s*$", block, re.M)
+        if not dev or not intf:
+            continue
+        plat = re.search(r"^Platform:\s*([^,]+),\s*Capabilities:\s*(.*?)\s*$", block, re.M)
+        ips = re.findall(r"IP(?:v4)? address:\s*([\d.]+)", block)
+        nb = make("cdp", intf.group(1), platform, name=dev.group(1), port_id=intf.group(2),
+                  mgmt=ips, platform_text=plat.group(1) if plat else None,
+                  caps=(plat.group(2).split() if plat else []))
+        if nb:
+            out.append(nb)
+    return out
+
+
+def parse_lldp(text: str, platform: str = "ios"):
+    out = []
+    for block in re.split(r"^-{5,}\s*$", text or "", flags=re.M):
+        local = re.search(r"^Local Int(?:f|erface):\s*(\S+)", block, re.M)
+        if not local:
+            continue
+        g = lambda rx: (m.group(1).strip() if (m := re.search(rx, block, re.M)) else None)  # noqa: E731
+        sys_desc = re.search(r"^System Description:\s*\n(.+?)\n\s*\n", block, re.M | re.S)
+        mgmt = re.findall(r"^\s*IP(?:v4)?:\s*([\d.]+)", block, re.M)
+        caps = g(r"^Enabled Capabilities:\s*(.+)$")
+        nb = make("lldp", local.group(1), platform, name=g(r"^System Name:\s*(.+)$"),
+                  port_id=g(r"^Port id:\s*(.+)$"), port_desc=g(r"^Port Description:\s*(.+)$"),
+                  chassis=g(r"^Chassis id:\s*(.+)$"), mgmt=mgmt,
+                  platform_text=sys_desc.group(1).strip() if sys_desc else None,
+                  caps=[c.strip() for c in (caps or "").split(",") if c.strip() and caps.lower() != "not advertised"])
+        if nb:
+            out.append(nb)
+    return out
+
+
+def build_neighbors(outputs: dict[str, str], platform: str = "ios"):
+    items = parse_cdp(outputs.get("show cdp neighbors detail", ""), platform)
+    items += parse_lldp(outputs.get("show lldp neighbors detail", ""), platform)
+    return dedupe(items), []
diff --git a/collector/topoforge_collector/parsers/nbr_junos.py b/collector/topoforge_collector/parsers/nbr_junos.py
new file mode 100644
index 0000000..a1669b0
--- /dev/null
+++ b/collector/topoforge_collector/parsers/nbr_junos.py
@@ -0,0 +1,30 @@
+"""Junos neighbours: `show lldp neighbors | display json` (summary; Junos has no CDP).
+
+The summary has local port, chassis id, remote port and system name. It has no management
+address, so the backend matches Junos neighbours by name (or chassis MAC when NetBox knows it).
+Chassis clusters nest the table per node: find() walks the whole document.
+"""
+from __future__ import annotations
+
+import re
+
+from .iface_junos import find, load, val
+from .nbr_common import dedupe, make
+
+COMMANDS = ("show lldp neighbors | display json",)
+OPTIONAL = set(COMMANDS)
+
+
+def build_neighbors(outputs: dict[str, str], platform: str = "junos"):
+    doc = load(outputs.get("show lldp neighbors | display json", ""))
+    items = []
+    for n in find(doc, "lldp-neighbor-information"):
+        local = val(n, "lldp-local-port-id") or val(n, "lldp-local-interface") or ""
+        local = re.sub(r"\.0$", "", local)  # EX (non-ELS) reports ge-0/0/0.0
+        nb = make("lldp", local, platform, name=val(n, "lldp-remote-system-name"),
+                  port_id=val(n, "lldp-remote-port-id"), port_desc=val(n, "lldp-remote-port-description"),
+                  chassis=val(n, "lldp-remote-chassis-id"),
+                  platform_text=val(n, "lldp-remote-system-description"))
+        if nb:
+            items.append(nb)
+    return dedupe(items), []
diff --git a/collector/topoforge_collector/parsers/nbr_nxos.py b/collector/topoforge_collector/parsers/nbr_nxos.py
new file mode 100644
index 0000000..5d766d1
--- /dev/null
+++ b/collector/topoforge_collector/parsers/nbr_nxos.py
@@ -0,0 +1,39 @@
+"""NX-OS neighbours from JSON: `show cdp neighbors detail | json`, `show lldp neighbors detail | json`."""
+from __future__ import annotations
+
+import json
+
+from .iface_nxos import rows
+from .nbr_common import dedupe, make
+
+COMMANDS = ("show cdp neighbors detail | json", "show lldp neighbors detail | json")
+OPTIONAL = set(COMMANDS)
+
+
+def _load(text):
+    try:
+        return json.loads(text) if (text or "").strip() else {}
+    except ValueError:
+        return {}
+
+
+def build_neighbors(outputs: dict[str, str], platform: str = "nxos"):
+    items, warnings = [], []
+    cdp = _load(outputs.get("show cdp neighbors detail | json"))
+    for r in rows(cdp, "TABLE_cdp_neighbor_detail_info", "ROW_cdp_neighbor_detail_info"):
+        ips = [r.get("v4mgmtaddr"), r.get("v4addr")]
+        caps = r.get("capability") or []
+        nb = make("cdp", r.get("intf_id", ""), platform, name=r.get("device_id") or r.get("sysname"),
+                  port_id=r.get("port_id"), mgmt=ips, platform_text=r.get("platform_id"),
+                  caps=caps if isinstance(caps, list) else [caps])
+        if nb:
+            items.append(nb)
+    lldp = _load(outputs.get("show lldp neighbors detail | json"))
+    for r in rows(lldp, "TABLE_nbor_detail", "ROW_nbor_detail"):
+        nb = make("lldp", r.get("l_port_id") or r.get("local_port_id", ""), platform, name=r.get("sys_name"),
+                  port_id=r.get("port_id"), port_desc=r.get("port_desc"), chassis=r.get("chassis_id"),
+                  mgmt=[r.get("mgmt_addr"), r.get("mgmt_addr_ipv4")], platform_text=r.get("sys_desc"),
+                  caps=str(r.get("enabled_capability") or "").replace(",", " ").split())
+        if nb:
+            items.append(nb)
+    return dedupe(items), warnings
diff --git a/collector/topoforge_collector/parsers/nbr_snmp.py b/collector/topoforge_collector/parsers/nbr_snmp.py
new file mode 100644
index 0000000..316d94d
--- /dev/null
+++ b/collector/topoforge_collector/parsers/nbr_snmp.py
@@ -0,0 +1,80 @@
+"""Neighbours from LLDP-MIB and CISCO-CDP-MIB - fallback when there is no SSH/API.
+
+LLDP-MIB  lldpRemTable    1.0.8802.1.1.2.1.4.1.1  index timeMark.localPortNum.remIndex
+                          .5 chassisId  .7 portId  .8 portDesc  .9 sysName  .10 sysDesc
+          lldpLocPortTable 1.0.8802.1.1.2.1.3.7.1  index localPortNum  .3 portId  .4 portDesc
+          lldpRemManAddrTable 1.0.8802.1.1.2.1.4.2.1.3 index ...remIndex.addrSubtype.len.addr...
+CDP-MIB   cdpCacheTable   1.3.6.1.4.1.9.9.23.1.2.1.1 index ifIndex.deviceIndex
+                          .4 address  .6 deviceId  .7 devicePort  .8 platform
+Local CDP ports come from IF-MIB ifName (walked for interfaces anyway).
+"""
+from __future__ import annotations
+
+from .iface_snmp import IFX, _col
+from .nbr_common import dedupe, make
+
+LLDP_REM = "1.0.8802.1.1.2.1.4.1.1"
+LLDP_LOC = "1.0.8802.1.1.2.1.3.7.1"
+LLDP_MAN = "1.0.8802.1.1.2.1.4.2.1.3"
+CDP = "1.3.6.1.4.1.9.9.23.1.2.1.1"
+ROOTS = [f"{LLDP_REM}.{c}" for c in (5, 7, 8, 9, 10)] + [f"{LLDP_LOC}.{c}" for c in (3, 4)] + [LLDP_MAN] + \
+        [f"{CDP}.{c}" for c in (4, 6, 7, 8)] + [f"{IFX}.1"]
+
+
+def _text(v) -> str:
+    """pysnmp prettyPrint gives '0x...' for non-printable octets."""
+    s = str(v or "").strip()
+    if s.startswith("0x") and len(s) > 2:
+        try:
+            b = bytes.fromhex(s[2:])
+            if all(32 <= c < 127 for c in b):
+                return b.decode()
+        except ValueError:
+            pass
+    return s
+
+
+def _ipv4_from_hex(v) -> str | None:
+    s = str(v or "")
+    if s.startswith("0x") and len(s) == 10:
+        b = bytes.fromhex(s[2:])
+        return ".".join(str(x) for x in b)
+    return None
+
+
+def build_neighbors(varbinds: dict[str, str], platform: str | None) -> list:
+    vb = {k.lstrip("."): v for k, v in varbinds.items()}
+    col = lambda root: _col(vb, root)  # noqa: E731
+    plat = platform or "ios"
+    items = []
+    # LLDP
+    chassis, pid, pdesc, sname, sdesc = (col(f"{LLDP_REM}.{c}") for c in (5, 7, 8, 9, 10))
+    loc_id, loc_desc = col(f"{LLDP_LOC}.3"), col(f"{LLDP_LOC}.4")
+    mgmt: dict[str, str] = {}
+    for idx in col(LLDP_MAN):
+        parts = idx.split(".")
+        # timeMark.localPort.remIndex.subtype(1=ipv4).len(4).a.b.c.d
+        if len(parts) >= 9 and parts[3] == "1" and parts[4] == "4":
+            mgmt.setdefault(".".join(parts[:3]), ".".join(parts[5:9]))
+    for idx in set(sname) | set(pid):
+        parts = idx.split(".")
+        if len(parts) < 3:
+            continue
+        lport = parts[1]
+        local = _text(loc_id.get(lport)) or _text(loc_desc.get(lport))
+        nb = make("lldp", local, plat, name=_text(sname.get(idx)), port_id=_text(pid.get(idx)),
+                  port_desc=_text(pdesc.get(idx)), chassis=chassis.get(idx), mgmt=[mgmt.get(idx)] if mgmt.get(idx) else [],
+                  platform_text=_text(sdesc.get(idx)))
+        if nb:
+            items.append(nb)
+    # CDP
+    ifname = col(f"{IFX}.1")
+    addr, dev, dport, dplat = (col(f"{CDP}.{c}") for c in (4, 6, 7, 8))
+    for idx in dev:
+        ifindex = idx.split(".")[0]
+        nb = make("cdp", _text(ifname.get(ifindex)), plat, name=_text(dev.get(idx)), port_id=_text(dport.get(idx)),
+                  mgmt=[_ipv4_from_hex(addr.get(idx))] if _ipv4_from_hex(addr.get(idx)) else [],
+                  platform_text=_text(dplat.get(idx)))
+        if nb:
+            items.append(nb)
+    return dedupe(items)
diff --git a/collector/topoforge_collector/runner.py b/collector/topoforge_collector/runner.py
index 29fe589..2ad7621 100644
--- a/collector/topoforge_collector/runner.py
+++ b/collector/topoforge_collector/runner.py
@@ -160,6 +160,9 @@ def run_facts(job: dict) -> dict:
     primary_ifaces = next((r.interfaces for r in results if r.transport != "snmp" and r.interfaces), [])
     interfaces = merge_interfaces(primary_ifaces, snmp_ifaces)
     vlans = next((r.vlans for r in results if r.vlans), [])
+    # Phase 4: neighbours from the CLI/API driver; SNMP (LLDP/CDP-MIB) only when that found none
+    neighbors = next((r.neighbors for r in results if r.transport != "snmp" and r.neighbors), None) \
+        or next((r.neighbors for r in results if r.neighbors), [])
     facts = Facts(
         kind="facts",
         target=Target(target_id=target["id"], mgmt_ip=host, netbox_device_id=target.get("netbox_device_id")),
@@ -170,6 +173,7 @@ def run_facts(job: dict) -> dict:
         device=device,
         interfaces=interfaces,
         vlans=vlans,
+        neighbors=neighbors,
         warnings=warnings,
     )
     return facts.to_wire()
diff --git a/frontend/src/components/modals/ChangesTab.jsx b/frontend/src/components/modals/ChangesTab.jsx
index 0e7d5db..6f64f4c 100644
--- a/frontend/src/components/modals/ChangesTab.jsx
+++ b/frontend/src/components/modals/ChangesTab.jsx
@@ -17,8 +17,12 @@ const POLICY_LABELS = {
   iface_attrs: 'Interface enabled / MTU',
   iface_lag: 'LAG membership',
   iface_vlan: 'Access / trunk VLANs',
-  ip: 'IP addresses'
+  ip: 'IP addresses',
+  cable_create: 'New cables (LLDP/CDP)',
+  cable_replace: 'Replace cables (deletes the old one)'
 };
+// deleting cables is never automatic (server enforces it too)
+const NEVER_AUTO = new Set(['cable_replace']);
 const STATUS_CLS = {
   pending: 'bg-neutral-700/40 border-neutral-600 text-neutral-300',
   approved: 'bg-sky-500/15 border-sky-500/40 text-sky-300',
@@ -73,6 +77,9 @@ function proposedText(c) {
     case 'ip.move':
     case 'ip.update':
       return `${p.address} on ${p.interface}`;
+    case 'cable.create':
+    case 'cable.replace':
+      return `${p.a.deviceName}:${p.a.ifaceName} ↔ ${p.b.deviceName}:${p.b.ifaceName} (${String(p.protocol || '').toUpperCase()})`;
     default:
       return typeof p === 'object' ? JSON.stringify(p) : String(p);
   }
@@ -123,7 +130,7 @@ function PolicyPanel({ onToast }) {
               <label key={k} className="flex items-center justify-between gap-2 text-xs text-neutral-300">
                 {label}
                 <select className={inputCls} value={data.policies[k]} disabled={busy} onChange={(e) => save({ policies: { [k]: e.target.value } })}>
-                  <option value="auto">Automatic</option>
+                  {!NEVER_AUTO.has(k) && <option value="auto">Automatic</option>}
                   <option value="approve">Needs approval</option>
                   <option value="ignore">Ignore</option>
                 </select>
@@ -131,7 +138,7 @@ function PolicyPanel({ onToast }) {
             ))}
           </div>
           <p className="text-[10px] text-neutral-500">
-            Automatic changes are pre-approved but still written only when you press Apply. Hostname, platform and serial conflicts are never changed. Nothing is ever deleted.
+            Automatic changes are pre-approved but still written only when you press Apply. Hostname, platform and serial conflicts are never changed. The only deletion is an approved cable replacement; patch-panel cabling is never touched.
           </p>
         </div>
       )}
@@ -321,6 +328,12 @@ export default function ChangesTab({ onToast, focusId }) {
                       <td className="py-2 pr-2 font-mono text-neutral-400">
                         {c.kind.startsWith('vc.') || c.kind.endsWith('.create')
                           ? '–'
+                          : c.kind === 'cable.replace' && Array.isArray(c.current)
+                            ? c.current.map((x) => (
+                                <div key={x.id} className="text-red-300/90">
+                                  delete #{x.id}: {x.from} ↔ {x.to}
+                                </div>
+                              ))
                           : c.current && typeof c.current === 'object'
                             ? Object.entries(c.current).map(([k, v]) => `${k}=${Array.isArray(v) ? `[${v.join(',')}]` : v ?? '–'}`).join(' ')
                             : show(c.current)}
diff --git a/frontend/src/components/modals/DiscoveryModal.jsx b/frontend/src/components/modals/DiscoveryModal.jsx
index 3d73c12..970ef35 100644
--- a/frontend/src/components/modals/DiscoveryModal.jsx
+++ b/frontend/src/components/modals/DiscoveryModal.jsx
@@ -528,7 +528,7 @@ export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast })
             </div>
             <div>
               <h2 className="text-sm font-bold text-white tracking-wide">Device Discovery</h2>
-              <p className="text-[11px] text-neutral-400">Credentials, targets, inventory and NetBox changes · Phase 2</p>
+              <p className="text-[11px] text-neutral-400">Credentials, targets, inventory and NetBox changes · Phase 4</p>
             </div>
           </div>
           <div className="flex items-center gap-3">
diff --git a/frontend/src/components/modals/InventoryTab.jsx b/frontend/src/components/modals/InventoryTab.jsx
index 28a758d..ec9e942 100644
--- a/frontend/src/components/modals/InventoryTab.jsx
+++ b/frontend/src/components/modals/InventoryTab.jsx
@@ -126,6 +126,62 @@ function InterfaceDiff({ ifc }) {
   );
 }
 
+function NeighborDiff({ nbr }) {
+  const [all, setAll] = useState(false);
+  const items = nbr.items || [];
+  const shown = all ? items : items.slice(0, 40);
+  const label = { create: 'new cable', replace: 'replace', conflict: 'conflict' };
+  const cls = { create: 'text-amber-300', replace: 'text-orange-300', conflict: 'text-red-300' };
+  const end = (e) => `${e.deviceName}:${e.ifaceName}`;
+  return (
+    <div>
+      <div className="text-neutral-500 mb-1">
+        Neighbours (LLDP/CDP): {nbr.seen} seen · {nbr.matched} cable(s) match · <span className="text-amber-300">{nbr.create} to create</span> ·{' '}
+        <span className="text-orange-300">{nbr.replace} to replace</span>
+        {nbr.conflict ? <span className="text-red-300"> · {nbr.conflict} conflict(s)</span> : ''}
+        {nbr.unknown ? ` · ${nbr.unknown} not in NetBox` : ''}
+      </div>
+      {items.length > 0 && (
+        <table className="w-full">
+          <thead>
+            <tr className="text-neutral-500 text-left">
+              <th className="font-normal pb-1 w-20">Change</th>
+              <th className="font-normal pb-1">This side</th>
+              <th className="font-normal pb-1">Neighbour</th>
+              <th className="font-normal pb-1">NetBox now</th>
+            </tr>
+          </thead>
+          <tbody>
+            {shown.map((it) => (
+              <tr key={it.key} className="align-top border-t border-neutral-800">
+                <td className={`py-1 pr-2 ${cls[it.kind]}`}>{label[it.kind] || it.kind}</td>
+                <td className="py-1 pr-2 font-mono text-neutral-200">{end(it.a)}</td>
+                <td className="py-1 pr-2 font-mono text-neutral-200">
+                  {end(it.b)} <span className="text-neutral-500">({String(it.protocol).toUpperCase()})</span>
+                </td>
+                <td className="py-1 font-mono text-neutral-400">
+                  {it.oldCables.length ? it.oldCables.map((c) => <div key={c.id}>#{c.id}: {c.from} → {c.to}{c.direct ? '' : ` (via ${c.via})`}</div>) : 'no cable'}
+                </td>
+              </tr>
+            ))}
+          </tbody>
+        </table>
+      )}
+      {items.length > 40 && (
+        <button type="button" className="mt-1 text-[10px] text-violet-300 hover:text-violet-200" onClick={() => setAll(!all)}>
+          {all ? 'Show first 40' : `Show all ${items.length}`}
+        </button>
+      )}
+      {(nbr.unresolved || []).length > 0 && (
+        <div className="mt-1 text-neutral-500">
+          Not matched: {nbr.unresolved.slice(0, 6).map((u) => `${u.local} → ${u.remote}${u.remoteIf ? `:${u.remoteIf}` : ''} (${u.reason})`).join('; ')}
+          {nbr.unresolved.length > 6 ? ` … +${nbr.unresolved.length - 6}` : ''}
+        </div>
+      )}
+    </div>
+  );
+}
+
 function RowDetails({ row }) {
   const d = row.device || {};
   const nb = row.netbox;
@@ -178,6 +234,7 @@ function RowDetails({ row }) {
         </div>
       )}
       {row.interfaces && <InterfaceDiff ifc={row.interfaces} />}
+      {row.neighbors && <NeighborDiff nbr={row.neighbors} />}
       {(row.warnings || []).map((w) => (
         <div key={w} className="text-amber-300/90">⚠ {w}</div>
       ))}
@@ -324,7 +381,7 @@ export default function InventoryTab({ activeSite, targets, status, onToast, onC
       )}
 
       <div className="p-3 rounded-xl bg-[#1e1e22] border border-neutral-800 flex flex-wrap items-center gap-2">
-        <span className="text-[11px] text-neutral-400">Collect model, serial, OS version and stack/HA members from</span>
+        <span className="text-[11px] text-neutral-400">Collect device facts, interfaces and LLDP/CDP neighbours from</span>
         <select className={inputCls} value={scope} onChange={(e) => setScope(e.target.value)}>
           {activeSite && <option value="site">Site “{activeSite.name}”</option>}
           <option value="all">All targets</option>
@@ -372,7 +429,7 @@ export default function InventoryTab({ activeSite, targets, status, onToast, onC
           </button>
           <button
             type="button"
-            title="Turn the differences of this run into proposed NetBox changes (Phase 2)"
+            title="Turn the differences of this run into proposed NetBox changes"
             disabled={busy || !run || run.status === 'running'}
             onClick={createChangeset}
             className={`${btnCls} bg-violet-600/80 hover:bg-violet-500 text-white`}
@@ -456,6 +513,9 @@ export default function InventoryTab({ activeSite, targets, status, onToast, onC
                           {r.interfaces && r.interfaces.create + r.interfaces.update + r.interfaces.ips > 0 && (
                             <div className="text-[10px] text-amber-300/80">{r.interfaces.create + r.interfaces.update + r.interfaces.ips} interface/IP change(s)</div>
                           )}
+                          {r.neighbors && r.neighbors.create + r.neighbors.replace > 0 && (
+                            <div className="text-[10px] text-orange-300/80">{r.neighbors.create + r.neighbors.replace} cable change(s)</div>
+                          )}
                         </td>
                         <td className="py-2 pr-2"><Cell device={d.model} netbox={nb ? nb.partNumber || nb.model : undefined} differs={differs(r, 'model_mismatch')} /></td>
                         <td className="py-2 pr-2"><Cell device={d.serial} netbox={nb ? nb.serial : undefined} differs={differs(r, 'serial_mismatch') || differs(r, 'serial_empty')} /></td>
PATCH_EOF

echo "==> Dry run..."
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git apply --whitespace=nowarn --check "$PATCH_FILE"; MODE=git
else
  command -v patch >/dev/null 2>&1 || { echo "ERROR: install 'patch' (sudo apt install patch)." >&2; exit 1; }
  patch -p1 --dry-run --forward < "$PATCH_FILE" >/dev/null; MODE=patch
fi
echo "    OK"

mkdir -p "$BACKUP_DIR"
for f in "${FILES[@]}" backend/package.json backend/package-lock.json frontend/package.json frontend/package-lock.json CHANGELOG.md; do
  [[ -f "$f" ]] || continue
  mkdir -p "$BACKUP_DIR/$(dirname "$f")"; cp -p "$f" "$BACKUP_DIR/$f"
done
echo "==> Applying patch (backup: $BACKUP_DIR)"
if [[ $MODE == git ]]; then git apply --whitespace=nowarn "$PATCH_FILE"; else patch -p1 --forward --no-backup-if-mismatch < "$PATCH_FILE" >/dev/null; fi

echo "==> Syntax check (backend)"
for f in backend/modules/discovery/*.js; do node --check "$f"; done
echo "    OK"
echo "==> Self-tests"
node backend/modules/discovery/neighbors.compare.test.js | tail -1
node backend/modules/discovery/interfaces.compare.test.js | tail -1
node backend/modules/discovery/changeset.plan.test.js | tail -1

PY=""
for c in collector/.venv/bin/python python3; do command -v "$c" >/dev/null 2>&1 && { PY="$c"; break; }; done
if [[ -n "$PY" ]]; then
  echo "==> Syntax check (collector, $PY)"
  "$PY" - <<'PYEOF'
import pathlib
for p in pathlib.Path('collector/topoforge_collector').rglob('*.py'):
    compile(p.read_text(encoding='utf-8'), str(p), 'exec')
print('    OK')
PYEOF
  if [[ -x collector/.venv/bin/python ]]; then
    (cd collector && .venv/bin/python -c "import topoforge_collector as t, topoforge_collector.runner; print('    collector', t.__version__, 'imports OK')")
    if (cd collector && .venv/bin/python -c "import pytest" 2>/dev/null); then
      (cd collector && .venv/bin/python -m pytest -q tests 2>&1 | tail -1)
    fi
  fi
else
  echo "    python3 not found: collector syntax not checked."
fi

echo "==> Version $NEW_VERSION"
NEW_VERSION="$NEW_VERSION" node - <<'NODE'
const fs = require('fs');
for (const dir of ['backend', 'frontend']) {
  for (const name of ['package.json', 'package-lock.json']) {
    const f = `${dir}/${name}`;
    if (!fs.existsSync(f)) continue;
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    const old = j.version;
    j.version = process.env.NEW_VERSION;
    if (j.packages && j.packages['']) j.packages[''].version = process.env.NEW_VERSION;
    fs.writeFileSync(f, JSON.stringify(j, null, 2) + '\n');
    if (name === 'package.json') console.log(`    ${f}: ${old} -> ${j.version}`);
  }
}
NODE

ENTRY="## $NEW_VERSION - $(date +%Y-%m-%d)

### Added
- Device Discovery phase 4: LLDP/CDP neighbours (collector 0.4.0) compared with NetBox cables.
  New cables and replacements of direct cables are proposed in change sets and need approval;
  cable replacement can never be automatic. Patch-panel cabling is reported, never changed.
- Neighbours that are not NetBox devices, unknown ports and shared segments are listed in the report.
"
if [[ -f CHANGELOG.md ]] && grep -q "^# Changelog" CHANGELOG.md; then
  ENTRY="$ENTRY" node -e '
    const fs = require("fs"); const s = fs.readFileSync("CHANGELOG.md", "utf8");
    fs.writeFileSync("CHANGELOG.md", s.replace(/^# Changelog\s*\n/m, (h) => h.trimEnd() + "\n\n" + process.env.ENTRY + "\n"));'
else
  printf '# Changelog\n\n%s' "$ENTRY" > CHANGELOG.md
fi
echo "    CHANGELOG.md updated"

if [[ -d frontend/node_modules ]]; then
  echo "==> Building frontend"
  if (cd frontend && npm run build >/dev/null); then
    echo "    OK"
  else
    echo "ERROR: frontend build failed (the patch IS applied). Run 'cd frontend && npm run build' to see why." >&2
    exit 1
  fi
else
  echo "    frontend/node_modules not found: run 'cd frontend && npm install && npm run build' yourself."
fi

cat <<'MSG'

Done. Next steps:

 1) Deploy frontend, restart backend AND collector (collector goes to 0.4.0)
      sudo cp -r frontend/dist/. /var/www/topoforge/
      sudo systemctl restart topoforge topoforge-collector
      sudo journalctl -u topoforge-collector -n 5 --no-pager     # expect: collector 0.4.0 started
    Collector on another (offline) server: run this script there too, or copy collector/ over
    (keep its .venv and wheels), then restart it.

 2) Devices must speak CDP or LLDP. IOS: "cdp run" / "lldp run"; NX-OS: "feature lldp";
    Junos: "set protocols lldp interface all"; FortiGate 7.x: lldp-reception enable on ports.
    The NetBox token needs add + delete on dcim.cable (delete only for approved replacements).

 3) Test on ONE site: Run inventory (twice if Phase 3 interfaces were created in the first run:
    cables need both ports in NetBox) > row details "Neighbours (LLDP/CDP)" > Create change set >
    Changes: "Create cable" / "Replace cable" (shows the cable that will be deleted) > Apply >
    Sync the site from NetBox: canvas links appear for the new cables.

 4) Commit and push
      git add -A
      git status --short | grep -Ei "\.db$|\.db-|\.sqlite|\.env$|patch-backup|dist/|wheels/|\.venv/" || echo clean
      git commit -m "Device discovery phase 4: LLDP/CDP neighbours to NetBox cables (7.2.0)"
      git tag -a v7.2.0 -m "TopoForge 7.2.0"
      git pull --rebase origin main && git push origin main --follow-tags

Rollback: copy the files back from the backup folder, delete backend/modules/discovery/neighbors.compare*.js,
collector/topoforge_collector/parsers/nbr_*.py, collector/tests/test_neighbors.py and the new recorded files
(git status shows them), rebuild and restart both services. Cables written to NetBox stay (audit log,
action DISCOVERY_APPLY; replaced cables are listed there with both ends).
MSG
