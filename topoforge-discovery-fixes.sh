#!/usr/bin/env bash
# TopoForge 7.3.2 - Discovery fixes: approved changes reach NetBox, targets link to NetBox devices
#
#  Problem 1  "I approve but nothing changes in NetBox": Approve only marks a change; Apply writes it,
#             and only while "Allow writing to NetBox" is on (default OFF, hidden in a closed panel).
#  Fix        - Banner as soon as there are approved changes: "N approved change(s) are not in NetBox
#               yet", with "Turn on writing to NetBox" (asks first) and "Apply" right there.
#             - After Apply: result panel (applied / stale / failed / waiting), the NetBox error if it
#               stopped (403 -> token lacks write permission), and the reminder that the old Inventory
#               report still shows the old differences until the inventory runs again.
#             - Target links can be applied while writing is OFF (they only change TopoForge).
#  Problem 2  "Target is not linked to a NetBox device" although the device is in NetBox: a target
#             added by hand never got a NetBox device, and a link was only proposed by serial.
#  Fix        - Targets > Edit: "NetBox device" field with search (name, serial, IP or #ID) + unlink.
#             - Target list shows "NetBox #id" or "not linked to NetBox · link".
#             - Link proposed by serial, then by name, then by management IP. Name/IP matches always
#               need approval, even if the link policy is Automatic.
#             - Import "site" also links existing targets that have no NetBox device.
#             - Clear "What it means" text: which device matched and how, or what to do by hand.
#  New API    GET /api/discovery/netbox-devices?q=  (admin, NetBox read-only)
#  Version    backend + frontend 7.3.2 + CHANGELOG.md entry. No new packages, no DB migration.
#
# Requires: topoforge-discovery-phase4.sh applied (7.2.0 or later).
# Usage:    cd ~/topoforge-app && bash topoforge-discovery-fixes.sh
set -euo pipefail
cd "${1:-$(pwd)}"
NEW_VERSION="7.3.2"

[[ -f backend/server.js && -d frontend/src ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
[[ -f backend/modules/discovery/neighbors.compare.js ]] \
  || { echo "ERROR: apply topoforge-discovery-phase4.sh first (neighbors.compare.js missing)." >&2; exit 1; }
if [[ -f backend/modules/discovery/netboxLookup.js ]]; then echo "Already applied (netboxLookup.js exists)."; exit 0; fi

BACKUP_DIR=".patch-backup-discovery-fixes-$(date +%Y%m%d-%H%M%S)"
FILES=(backend/modules/discovery/changeset.plan.js
       backend/modules/discovery/changeset.service.js
       backend/modules/discovery/discovery.routes.js
       backend/modules/discovery/discovery.service.js
       backend/modules/discovery/inventory.compare.js
       backend/modules/discovery/inventory.service.js
       frontend/src/components/modals/ChangesTab.jsx
       frontend/src/components/modals/DiscoveryModal.jsx)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff --git a/backend/modules/discovery/changeset.plan.js b/backend/modules/discovery/changeset.plan.js
index 4df6ac5..733c13c 100644
--- a/backend/modules/discovery/changeset.plan.js
+++ b/backend/modules/discovery/changeset.plan.js
@@ -75,8 +75,13 @@ function planChanges(rows, policies, vlanSites = {}) {
   const skipped = [];
   let ignored = 0;
   const push = (row, kind, field, current, proposed, extra = {}) => {
-    const policy = pol[extra.policyKey || KINDS[kind].policy];
+    let policy = pol[extra.policyKey || KINDS[kind].policy];
     delete extra.policyKey;
+    // a link found by name or IP (not by serial) is never automatic
+    if (extra.forceApprove) {
+      if (policy === 'auto') policy = 'approve';
+      delete extra.forceApprove;
+    }
     if (policy === 'ignore') {
       ignored++;
       return;
@@ -128,8 +133,10 @@ function planChanges(rows, policies, vlanSites = {}) {
       const rivals = row.suggestedLink ? suggested.get(row.suggestedLink.id) : null;
       if (!taken && rivals && rivals.length > 1) skip(row, 'duplicate_target', `Targets ${rivals.map((n) => `"${n}"`).join(' and ')} all have the serial of NetBox device "${row.suggestedLink.name}"; keep one target, then run again`);
       else if (taken) skip(row, 'duplicate_target', `NetBox device "${row.suggestedLink.name}" (same serial) is already linked to target "${taken[0]}"; this target is probably a duplicate`);
-      else if (row.suggestedLink) push(row, 'target.link', 'netbox_device_id', row.netboxDeviceId, { id: row.suggestedLink.id, name: row.suggestedLink.name });
-      else skip(row, 'unlinked', 'Not linked and no NetBox device has its serial; link it by hand or wait for Phase 5');
+      else if (row.suggestedLink) {
+        const by = row.suggestedLink.by || 'serial';
+        push(row, 'target.link', 'netbox_device_id', row.netboxDeviceId, { id: row.suggestedLink.id, name: row.suggestedLink.name, by }, by === 'serial' ? {} : { forceApprove: true });
+      } else skip(row, 'unlinked', row.linkHelp || 'Not linked and no NetBox device matches its serial, name or IP; link it in Targets > Edit > NetBox device');
       continue;
     }
     if (!nb) continue;
diff --git a/backend/modules/discovery/changeset.service.js b/backend/modules/discovery/changeset.service.js
index fd63357..659af86 100644
--- a/backend/modules/discovery/changeset.service.js
+++ b/backend/modules/discovery/changeset.service.js
@@ -564,14 +564,18 @@ async function applyOne(c, ctx = new Map()) {
 const applying = new Set();
 
 async function applyChangeset(id, user = {}) {
-  if (!getPolicies().writeEnabled) {
-    throw new DiscoveryError('Writing to NetBox is turned off. Turn on "Allow writing to NetBox" in the Changes tab first.', 409);
-  }
+  const writeEnabled = getPolicies().writeEnabled;
   const set = db.prepare('SELECT * FROM discovery_changesets WHERE id = ?').get(id);
   if (!set) throw new DiscoveryError('Change set not found', 404);
   if (!['draft', 'partial'].includes(set.status) || applying.has(id)) throw new DiscoveryError(`Change set is ${set.status}`, 409);
-  const todo = db.prepare("SELECT * FROM discovery_changes WHERE changeset_id = ? AND status = 'approved' ORDER BY seq").all(id);
-  if (!todo.length) throw new DiscoveryError('No approved changes to apply');
+  const approved = db.prepare("SELECT * FROM discovery_changes WHERE changeset_id = ? AND status = 'approved' ORDER BY seq").all(id);
+  if (!approved.length) throw new DiscoveryError('No approved changes to apply');
+  // linking a target only changes TopoForge, so it is allowed while writing to NetBox is off
+  const todo = writeEnabled ? approved : approved.filter((c) => c.kind === 'target.link');
+  if (!todo.length) {
+    throw new DiscoveryError('Writing to NetBox is turned off. Turn on "Allow writing to NetBox" in the Changes tab first.', 409);
+  }
+  const heldBack = approved.length - todo.length;
 
   applying.add(id);
   db.prepare("UPDATE discovery_changesets SET status = 'applying' WHERE id = ?").run(id);
@@ -612,7 +616,7 @@ async function applyChangeset(id, user = {}) {
     const open = db.prepare("SELECT COUNT(*) AS c FROM discovery_changes WHERE changeset_id = ? AND status IN ('pending', 'approved', 'failed', 'stale')").get(id).c;
     db.prepare('UPDATE discovery_changesets SET status = ?, applied_by = ?, applied_at = ? WHERE id = ?').run(open ? 'partial' : 'applied', user.username || '', now(), id);
   }
-  return { ...getChangeset(id), stoppedBy };
+  return { ...getChangeset(id), stoppedBy, heldBack };
 }
 
 module.exports = { getPolicies, updatePolicies, createChangeset, getChangeset, listChangesets, decide, discard, applyChangeset, applyOne, Stale, Blocked };
diff --git a/backend/modules/discovery/discovery.routes.js b/backend/modules/discovery/discovery.routes.js
index b7edf4d..3b3437a 100644
--- a/backend/modules/discovery/discovery.routes.js
+++ b/backend/modules/discovery/discovery.routes.js
@@ -4,6 +4,7 @@ const { requireAuth, requireAdmin } = require('../../middleware/auth');
 const { getOrCreateConfigSecret } = require('../../services/crypto.service');
 const svc = require('./discovery.service');
 const inventory = require('./inventory.service');
+const { searchNetboxDevices } = require('./netboxLookup');
 
 // ------------------------------------------------------------------ admin API (/api/discovery)
 const router = express.Router();
@@ -44,6 +45,14 @@ const wrapAsync = (fn) => async (req, res) => {
     res.status(status).json({ error: status === 500 ? 'Internal error' : err.message });
   }
 };
+// NetBox device search for linking a target by hand (read-only)
+router.get('/netbox-devices', wrapAsync(async (req) => {
+  try {
+    return await searchNetboxDevices(req.query.q);
+  } catch (err) {
+    throw new svc.DiscoveryError(err.status === 400 ? err.message : `NetBox search failed: ${err.message}`, err.status === 400 ? 400 : 502);
+  }
+}));
 router.get('/runs', wrap((req) => inventory.listRuns(req.query.limit)));
 router.post('/runs', wrap((req) => inventory.startRun(req.body || {}, req.user?.username)));
 router.get('/runs/:id', wrap((req) => inventory.getRun(req.params.id)));
diff --git a/backend/modules/discovery/discovery.service.js b/backend/modules/discovery/discovery.service.js
index b8898d8..379b9a0 100644
--- a/backend/modules/discovery/discovery.service.js
+++ b/backend/modules/discovery/discovery.service.js
@@ -198,6 +198,13 @@ function saveTarget(input, id = null) {
   const mgmtIp = normalizeIp(merged.mgmtIp);
   const driver = String(merged.driver || 'auto');
   if (!DRIVERS.includes(driver)) throw new DiscoveryError(`driver must be one of ${DRIVERS.join(', ')}`);
+  if (merged.netboxDeviceId !== undefined && merged.netboxDeviceId !== null && merged.netboxDeviceId !== '') {
+    const nbId = Number(String(merged.netboxDeviceId).replace('#', ''));
+    if (!Number.isInteger(nbId) || nbId <= 0) throw new DiscoveryError('NetBox device must be a NetBox device ID');
+    merged.netboxDeviceId = nbId;
+  } else {
+    merged.netboxDeviceId = null;
+  }
   const credentialId = assertCredential(merged.credentialId || null, ['ssh', 'api_token'], 'Primary credential');
   const snmpCredentialId = assertCredential(merged.snmpCredentialId || null, ['snmp_v2c', 'snmp_v3'], 'SNMP credential');
 
@@ -250,6 +257,7 @@ function importTargetsFromSite(siteId, defaults = {}) {
     .all(siteId);
   let created = 0;
   let skipped = 0;
+  let linked = 0;
   const errors = [];
   for (const n of nodes) {
     let ip;
@@ -259,8 +267,16 @@ function importTargetsFromSite(siteId, defaults = {}) {
       errors.push(`${n.name}: ${e.message}`);
       continue;
     }
-    if (db.prepare('SELECT 1 FROM discovery_targets WHERE mgmt_ip = ?').get(ip)) {
-      skipped++;
+    const existing = db.prepare('SELECT id, netbox_device_id, node_id, site_id FROM discovery_targets WHERE mgmt_ip = ?').get(ip);
+    if (existing) {
+      // an existing target (e.g. added by hand) gets the NetBox device of this node if it has none
+      if (!existing.netbox_device_id && n.netboxDeviceId) {
+        db.prepare('UPDATE discovery_targets SET netbox_device_id = ?, node_id = COALESCE(node_id, ?), site_id = COALESCE(site_id, ?), updated_at = ? WHERE id = ?')
+          .run(n.netboxDeviceId, n.id, siteId, now(), existing.id);
+        linked++;
+      } else {
+        skipped++;
+      }
       continue;
     }
     saveTarget({
@@ -275,7 +291,7 @@ function importTargetsFromSite(siteId, defaults = {}) {
     });
     created++;
   }
-  return { site: site.name, created, skipped, errors };
+  return { site: site.name, created, skipped, linked, errors };
 }
 
 // ---------------------------------------------------------------- jobs
diff --git a/backend/modules/discovery/inventory.compare.js b/backend/modules/discovery/inventory.compare.js
index ce0d886..b39ba73 100644
--- a/backend/modules/discovery/inventory.compare.js
+++ b/backend/modules/discovery/inventory.compare.js
@@ -90,10 +90,30 @@ function compareDevice({ target, job, facts, nb, index, netboxError = null }) {
   const memberSerials = (dev.members || []).map((m) => m.serial);
 
   if (!nb) {
+    // Phase 2 can link the target: one NetBox device with this serial, else one with this name, else this IP
     const owners = serialOwners(dev.serial);
-    // Phase 2 can link the target when exactly one NetBox device has this serial
-    if (owners.length === 1) row.suggestedLink = { id: owners[0].id, name: owners[0].name };
-    const hint = owners.length ? ` NetBox device "${owners[0].name}" (#${owners[0].id}) has this serial; link the target to it.` : '';
+    const uniq = (list) => [...new Map((list || []).map((d) => [d.id, d])).values()];
+    const short = (n) => String(n || '').trim().split('.')[0].toLowerCase();
+    const byName = uniq([...(index.byName?.get(short(dev.hostname)) || []), ...(index.byName?.get(short(target.name)) || [])]);
+    const byIp = uniq(index.byIp?.get(String(target.mgmtIp || '').trim()) || []);
+    let hint = '';
+    if (owners.length === 1) {
+      row.suggestedLink = { id: owners[0].id, name: owners[0].name, by: 'serial' };
+      hint = ` NetBox device "${owners[0].name}" (#${owners[0].id}) has this serial; "Create change set" proposes the link.`;
+    } else if (owners.length > 1) {
+      hint = ` ${owners.length} NetBox devices have serial ${dev.serial}; link it by hand (Targets > Edit > NetBox device).`;
+    } else if (byName.length === 1) {
+      row.suggestedLink = { id: byName[0].id, name: byName[0].name, by: 'name' };
+      hint = ` NetBox device "${byName[0].name}" (#${byName[0].id}) has the same name${dev.serial ? (byName[0].serial ? ` (its serial ${byName[0].serial} differs from the device's ${dev.serial})` : ` (NetBox has no serial for it; the device reports ${dev.serial})`) : ''}; "Create change set" proposes the link (needs approval).`;
+    } else if (byIp.length === 1) {
+      row.suggestedLink = { id: byIp[0].id, name: byIp[0].name, by: 'ip' };
+      hint = ` NetBox device "${byIp[0].name}" (#${byIp[0].id}) has ${target.mgmtIp}; "Create change set" proposes the link (needs approval).`;
+    } else if (byName.length > 1 || byIp.length > 1) {
+      hint = ` Several NetBox devices match its name or IP; link it by hand (Targets > Edit > NetBox device).`;
+    } else {
+      hint = ` No NetBox device has its serial${dev.serial ? ` ${dev.serial}` : ''}, name "${short(dev.hostname) || target.name}" or IP ${target.mgmtIp}; link it by hand (Targets > Edit > NetBox device).`;
+    }
+    row.linkHelp = hint.trim();
     add(
       'unlinked',
       'info',
diff --git a/backend/modules/discovery/inventory.service.js b/backend/modules/discovery/inventory.service.js
index 5be4a5e..9a8ae2c 100644
--- a/backend/modules/discovery/inventory.service.js
+++ b/backend/modules/discovery/inventory.service.js
@@ -162,7 +162,7 @@ function cancelRun(id) {
 const chunks = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));
 const qs = (key, values) => values.map((v) => `${key}=${encodeURIComponent(v)}`).join('&');
 
-async function fetchNetboxIndex(deviceIds, serials) {
+async function fetchNetboxIndex(deviceIds, serials, unlinked = { names: [], ips: [] }) {
   const devices = new Map();
   for (const part of chunks([...new Set(deviceIds)], NETBOX_BATCH)) {
     for (const d of await netboxFetchAll(`/dcim/devices/?${qs('id', part)}`)) devices.set(d.id, d);
@@ -178,6 +178,29 @@ async function fetchNetboxIndex(deviceIds, serials) {
   for (const part of chunks([...new Set(serials.filter(Boolean))], NETBOX_BATCH)) {
     for (const d of await netboxFetchAll(`/dcim/devices/?${qs('serial', part)}`)) remember(d);
   }
+  // unlinked targets: candidates by name (case-insensitive) and by management IP
+  const byName = new Map();
+  const byIp = new Map();
+  const names = [...new Set((unlinked.names || []).filter(Boolean))];
+  for (const part of chunks(names, NETBOX_BATCH)) {
+    for (const d of await netboxFetchAll(`/dcim/devices/?${qs('name__ie', part)}`)) {
+      const key = String(d.name || '').split('.')[0].toLowerCase();
+      byName.set(key, [...(byName.get(key) || []), d]);
+      const full = String(d.name || '').toLowerCase();
+      if (full !== key) byName.set(full, [...(byName.get(full) || []), d]);
+    }
+  }
+  const ips = [...new Set((unlinked.ips || []).filter(Boolean))];
+  for (const part of chunks(ips, NETBOX_BATCH)) {
+    for (const a of await netboxFetchAll(`/ipam/ip-addresses/?${qs('address', part)}`)) {
+      const devRef = a.assigned_object?.device;
+      if (!devRef?.id) continue;
+      const host = String(a.address || '').split('/')[0];
+      const list = byIp.get(host) || [];
+      if (!list.some((x) => x.id === devRef.id)) list.push({ id: devRef.id, name: devRef.name || devRef.display || `#${devRef.id}` });
+      byIp.set(host, list);
+    }
+  }
   const vcIds = [...new Set([...devices.values()].map((d) => d.virtual_chassis?.id).filter(Boolean))];
   const vcMembers = new Map();
   for (const part of chunks(vcIds, NETBOX_BATCH)) {
@@ -198,7 +221,7 @@ async function fetchNetboxIndex(deviceIds, serials) {
     const t = types.get(d.device_type?.id);
     if (t) d.device_type = { ...d.device_type, part_number: t.part_number || '', model: t.model, slug: t.slug };
   }
-  return { devices, bySerial, vcMembers };
+  return { devices, bySerial, vcMembers, byName, byIp };
 }
 
 /** Phase 3 reads: interfaces of every device that may own a collected interface, IPs, site VLAN groups. */
@@ -359,7 +382,12 @@ async function buildReport(runId, { refresh = false } = {}) {
     const ids = items.map((i) => i.target.netboxDeviceId).filter(Boolean);
     const serials = items.flatMap((i) => (i.facts ? [i.facts.device.serial, ...(i.facts.device.members || []).map((m) => m.serial)] : []));
     try {
-      index = await fetchNetboxIndex(ids, serials);
+      const loose = items.filter((i) => i.facts && !i.target.netboxDeviceId);
+      const unlinked = {
+        names: loose.flatMap((i) => [i.target.name, i.facts.device.hostname].map((n) => String(n || '').trim().split('.')[0]).filter(Boolean)),
+        ips: loose.map((i) => i.target.mgmtIp)
+      };
+      index = await fetchNetboxIndex(ids, serials, unlinked);
       await fetchInterfaceIndex(index, items);
       await fetchNeighborIndex(index, items);
     } catch (err) {
diff --git a/backend/modules/discovery/link.compare.test.js b/backend/modules/discovery/link.compare.test.js
new file mode 100644
index 0000000..38ee790
--- /dev/null
+++ b/backend/modules/discovery/link.compare.test.js
@@ -0,0 +1,42 @@
+// Unlinked targets: link suggestion by serial, then name, then management IP (node link.compare.test.js)
+const { compareDevice } = require('./inventory.compare');
+const { planChanges } = require('./changeset.plan');
+let pass = 0, fail = 0;
+const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('FAIL', n, JSON.stringify(x || '').slice(0, 400)); } };
+const target = (extra = {}) => ({ id: 't1', name: 'acc-fl2-01', mgmtIp: '10.0.0.12', netboxDeviceId: null, ...extra });
+const facts = (dev) => ({ kind: 'facts', device: { hostname: 'ACC-FL2-01.corp.local', serial: 'FOC1', members: [], ...dev } });
+const idx = (o = {}) => ({ devices: new Map(), bySerial: new Map(), vcMembers: new Map(), byName: new Map(), byIp: new Map(), ...o });
+const run = (t, f, index) => compareDevice({ target: t, job: { status: 'done' }, facts: f, nb: null, index });
+const D = (id, name, serial = '') => ({ id, name, serial });
+
+let r = run(target(), facts(), idx({ bySerial: new Map([['FOC1', [D(5, 'ACC-FL2-01', 'FOC1')]]]) }));
+ok('serial match', r.status === 'unlinked' && r.suggestedLink?.by === 'serial' && r.suggestedLink.id === 5, r.suggestedLink);
+
+r = run(target(), facts(), idx({ byName: new Map([['acc-fl2-01', [D(7, 'ACC-FL2-01')]]]) }));
+ok('name match (short hostname, case-insensitive)', r.suggestedLink?.by === 'name' && r.suggestedLink.id === 7, r.suggestedLink);
+ok('name match message', /same name/.test(r.issues[0].message) && /NetBox has no serial/.test(r.issues[0].message), r.issues[0].message);
+
+r = run(target({ name: 'x' }), facts({ hostname: 'y' }), idx({ byIp: new Map([['10.0.0.12', [D(9, 'EDGE-1')]]]) }));
+ok('IP match', r.suggestedLink?.by === 'ip' && r.suggestedLink.id === 9, r.suggestedLink);
+
+r = run(target(), facts(), idx({ byName: new Map([['acc-fl2-01', [D(7, 'ACC-FL2-01'), D(8, 'acc-fl2-01')]]]) }));
+ok('two devices with the name -> no suggestion', !r.suggestedLink && /Several/.test(r.issues[0].message), r.issues[0].message);
+
+r = run(target(), facts(), idx({ bySerial: new Map([['FOC1', [D(5, 'A', 'FOC1'), D(6, 'B', 'FOC1')]]]), byName: new Map([['acc-fl2-01', [D(7, 'ACC-FL2-01')]]]) }));
+ok('serial ambiguous wins over name -> no suggestion', !r.suggestedLink && /2 NetBox devices have serial/.test(r.issues[0].message), r.issues[0].message);
+
+r = run(target(), facts(), idx());
+ok('nothing matches -> tells where to link by hand', !r.suggestedLink && /Targets > Edit > NetBox device/.test(r.issues[0].message), r.issues[0].message);
+
+// planner: name / IP links never automatic, serial follows the policy
+const rowName = run(target(), facts(), idx({ byName: new Map([['acc-fl2-01', [D(7, 'ACC-FL2-01')]]]) }));
+const rowSerial = { ...run(target({ id: 't2', name: 'b' }), facts({ hostname: 'b', serial: 'S2' }), idx({ bySerial: new Map([['S2', [D(11, 'B', 'S2')]]]) })) };
+let p = planChanges([rowName, rowSerial], { link: 'auto' });
+const byT = (id) => p.changes.find((c) => c.targetId === id);
+ok('name link stays approve even with policy auto', byT('t1')?.policy === 'approve' && byT('t1').proposed.by === 'name', p.changes);
+ok('serial link follows policy auto', byT('t2')?.policy === 'auto', p.changes);
+p = planChanges([run(target(), facts(), idx())], {});
+ok('no match -> skipped with help text', p.skipped[0]?.code === 'unlinked' && /Targets > Edit/.test(p.skipped[0].message), p.skipped);
+
+console.log(`${pass} passed, ${fail} failed`);
+process.exit(fail ? 1 : 0);
diff --git a/backend/modules/discovery/netboxLookup.js b/backend/modules/discovery/netboxLookup.js
new file mode 100644
index 0000000..b31182c
--- /dev/null
+++ b/backend/modules/discovery/netboxLookup.js
@@ -0,0 +1,49 @@
+/**
+ * NetBox device lookup for linking a discovery target by hand (GET only).
+ * q = a device ID ("123" or "#123"), a management IPv4 address, or part of a name / serial.
+ */
+const { netboxRequest } = require('../../services/netbox.service');
+const { getNetboxConfig } = require('../../services/settings.service');
+
+const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
+const LIMIT = 15;
+
+const toPublic = (d) => ({
+  id: d.id,
+  name: d.name || `#${d.id}`,
+  site: d.site?.name || d.site?.display || '',
+  model: d.device_type?.model || d.device_type?.display || '',
+  serial: d.serial || '',
+  primaryIp: d.primary_ip4?.address || d.primary_ip?.address || ''
+});
+
+async function searchNetboxDevices(rawQuery) {
+  const cfg = getNetboxConfig();
+  if (!cfg.url || !cfg.token) {
+    const e = new Error('NetBox is not configured');
+    e.status = 400;
+    throw e;
+  }
+  const q = String(rawQuery || '').trim().slice(0, 100);
+  if (!q) return [];
+  const id = /^#?\d+$/.test(q) ? Number(q.replace('#', '')) : null;
+  if (id) {
+    try {
+      return [toPublic(await netboxRequest(`/dcim/devices/${id}/`))];
+    } catch (err) {
+      if (err.statusCode === 404) return [];
+      throw err;
+    }
+  }
+  if (IPV4.test(q)) {
+    const ips = await netboxRequest(`/ipam/ip-addresses/?address=${encodeURIComponent(q)}&limit=${LIMIT}`);
+    const ids = [...new Set((ips.results || []).map((a) => a.assigned_object?.device?.id).filter(Boolean))];
+    if (!ids.length) return [];
+    const devs = await netboxRequest(`/dcim/devices/?${ids.map((x) => `id=${x}`).join('&')}&limit=${LIMIT}`);
+    return (devs.results || []).map(toPublic);
+  }
+  const devs = await netboxRequest(`/dcim/devices/?q=${encodeURIComponent(q)}&limit=${LIMIT}&ordering=name`);
+  return (devs.results || []).map(toPublic);
+}
+
+module.exports = { searchNetboxDevices };
diff --git a/frontend/src/components/modals/ChangesTab.jsx b/frontend/src/components/modals/ChangesTab.jsx
index 6f64f4c..f3e8c2a 100644
--- a/frontend/src/components/modals/ChangesTab.jsx
+++ b/frontend/src/components/modals/ChangesTab.jsx
@@ -1,5 +1,5 @@
 import React, { useCallback, useEffect, useMemo, useState } from 'react';
-import { Loader2, Check, X, Upload, Trash2, ShieldAlert, Settings2, ChevronDown, ChevronRight, RotateCcw } from 'lucide-react';
+import { Loader2, Check, X, Upload, Trash2, ShieldAlert, Settings2, ChevronDown, ChevronRight, RotateCcw, CheckCircle2, AlertTriangle, Info } from 'lucide-react';
 import { apiFetch } from '../../api/client';
 
 // Phase 2: review and apply change sets built from an inventory run. Writes to NetBox only
@@ -54,7 +54,7 @@ function proposedText(c) {
   const p = c.proposed || {};
   switch (c.kind) {
     case 'target.link':
-      return `${p.name} (#${p.id})`;
+      return `${p.name} (#${p.id})${p.by && p.by !== 'serial' ? ` · matched by ${p.by === 'ip' ? 'IP' : 'name'}` : ''}`;
     case 'device.device_type':
       return `${p.model}${p.manufacturer ? ` · ${p.manufacturer}` : ''}`;
     case 'vc.create':
@@ -154,6 +154,9 @@ export default function ChangesTab({ onToast, focusId }) {
   const [busy, setBusy] = useState(false);
   const [confirm, setConfirm] = useState(false);
   const [writeEnabled, setWriteEnabled] = useState(false);
+  const [policyKey, setPolicyKey] = useState(0); // remounts the policy panel after the switch changes here
+  const [confirmWrite, setConfirmWrite] = useState(false);
+  const [lastApply, setLastApply] = useState(null);
 
   const loadList = useCallback(async () => {
     try {
@@ -183,6 +186,8 @@ export default function ChangesTab({ onToast, focusId }) {
   useEffect(() => {
     setSel({});
     setConfirm(false);
+    setConfirmWrite(false);
+    setLastApply(null);
     load(setId);
   }, [setId, load]);
 
@@ -190,6 +195,21 @@ export default function ChangesTab({ onToast, focusId }) {
   const selected = useMemo(() => Object.keys(sel).filter((k) => sel[k]), [sel]);
   const pendingIds = useMemo(() => (cs?.changes || []).filter((c) => c.status === 'pending').map((c) => c.id), [cs]);
   const approvedCount = cs?.counts.approved || 0;
+  const approvedLinks = useMemo(() => (cs?.changes || []).filter((c) => c.status === 'approved' && c.kind === 'target.link').length, [cs]);
+  const canApply = approvedCount > 0 && (writeEnabled || approvedLinks > 0);
+  const applyCount = writeEnabled ? approvedCount : approvedLinks;
+
+  const turnOnWriting = async () => {
+    setConfirmWrite(false);
+    try {
+      const pol = await api('/policies', { method: 'PUT', body: { writeEnabled: true } });
+      setWriteEnabled(pol.writeEnabled);
+      setPolicyKey((k) => k + 1);
+      onToast?.('Writing to NetBox is ON. Press Apply to write the approved changes.', 'success');
+    } catch (e) {
+      onToast?.(e.message, 'error');
+    }
+  };
 
   const decide = async (ids, decision) => {
     if (!ids.length) return;
@@ -206,6 +226,7 @@ export default function ChangesTab({ onToast, focusId }) {
     try {
       const r = await api(`/changesets/${cs.id}/apply`, { method: 'POST' });
       setCs(r);
+      setLastApply({ applied: r.counts.applied || 0, stale: r.counts.stale || 0, failed: r.counts.failed || 0, stoppedBy: r.stoppedBy || null, heldBack: r.heldBack || 0, at: Date.now() });
       const msg = `${r.counts.applied} applied${r.counts.stale ? ` · ${r.counts.stale} stale` : ''}${r.counts.failed ? ` · ${r.counts.failed} failed` : ''}`;
       onToast?.(r.stoppedBy ? `Stopped on a NetBox error: ${r.stoppedBy}` : msg, r.stoppedBy || r.counts.failed ? 'error' : 'success');
       loadList();
@@ -227,7 +248,7 @@ export default function ChangesTab({ onToast, focusId }) {
 
   return (
     <div className="space-y-3">
-      <PolicyPanel onToast={(m, t) => { onToast?.(m, t); api('/policies').then((p) => setWriteEnabled(p.writeEnabled)).catch(() => {}); }} />
+      <PolicyPanel key={policyKey} onToast={(m, t) => { onToast?.(m, t); api('/policies').then((p) => setWriteEnabled(p.writeEnabled)).catch(() => {}); }} />
 
       {!sets.length && (
         <div className="text-xs text-neutral-500 py-8 text-center">
@@ -253,12 +274,12 @@ export default function ChangesTab({ onToast, focusId }) {
               <button type="button" className={btnGrey} onClick={discard}><Trash2 className="w-3.5 h-3.5" /> Discard</button>
               <button
                 type="button"
-                disabled={busy || !approvedCount || !writeEnabled}
-                title={writeEnabled ? '' : 'Turn on “Allow writing to NetBox” in Policies & safety'}
+                disabled={busy || !canApply}
+                title={writeEnabled ? 'Write the approved changes to NetBox' : approvedLinks ? 'Writing to NetBox is off: only target links are applied' : 'Turn on “Allow writing to NetBox” first'}
                 onClick={() => setConfirm(true)}
-                className={`${btn} bg-violet-600 hover:bg-violet-500 text-white`}
+                className={`${btn} bg-violet-600 hover:bg-violet-500 text-white disabled:opacity-40`}
               >
-                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />} Apply {approvedCount} approved
+                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />} Apply {applyCount} approved
               </button>
             </div>
           )}
@@ -268,13 +289,69 @@ export default function ChangesTab({ onToast, focusId }) {
       {confirm && (
         <div className="flex items-center gap-3 text-xs text-amber-100 bg-amber-500/10 border border-amber-500/40 rounded-lg px-3 py-2">
           <ShieldAlert className="w-4 h-4 text-amber-300" />
-          This writes {approvedCount} change(s) to NetBox. Each value is checked again before it is written.
-          <button type="button" className={`${btn} bg-amber-500 text-black hover:bg-amber-400 ml-auto`} onClick={apply}>Write to NetBox</button>
+          {writeEnabled
+            ? <>This writes {approvedCount} change(s) to NetBox. Each value is checked again before it is written.</>
+            : <>This links {approvedLinks} target(s) to their NetBox device (TopoForge only). The other {approvedCount - approvedLinks} approved change(s) wait until writing to NetBox is on.</>}
+          <button type="button" className={`${btn} bg-amber-500 text-black hover:bg-amber-400 ml-auto`} onClick={apply}>{writeEnabled ? 'Write to NetBox' : 'Link targets'}</button>
           <button type="button" className={btnGrey} onClick={() => setConfirm(false)}>Cancel</button>
         </div>
       )}
-      {cs && !writeEnabled && editable && approvedCount > 0 && (
-        <p className="text-[11px] text-neutral-400">Writing to NetBox is off, so Apply is disabled. You can still review and approve.</p>
+      {cs && editable && approvedCount > 0 && !confirm && !busy && (
+        <div data-testid="approved-waiting" className={`rounded-lg border px-3 py-2.5 text-xs ${writeEnabled ? 'border-violet-500/40 bg-violet-500/10 text-violet-100' : 'border-amber-500/40 bg-amber-500/10 text-amber-100'}`}>
+          <div className="flex items-start gap-2">
+            <Info className={`w-4 h-4 mt-0.5 shrink-0 ${writeEnabled ? 'text-violet-300' : 'text-amber-300'}`} />
+            <div className="flex-1 space-y-1">
+              <div>
+                <b>{approvedCount} approved change(s) are not in NetBox yet.</b> Approve only marks a change; nothing is written until you press <b>Apply</b>.
+              </div>
+              {!writeEnabled && (
+                <div className="text-amber-200/90">
+                  Writing to NetBox is <b>OFF</b>, so Apply cannot write to NetBox.
+                  {approvedLinks > 0 && <> The {approvedLinks} target link(s) can be applied now: they only change TopoForge.</>}
+                </div>
+              )}
+            </div>
+            <div className="flex items-center gap-1.5 shrink-0">
+              {!writeEnabled && !confirmWrite && (
+                <button type="button" className={`${btn} bg-amber-500 text-black hover:bg-amber-400`} onClick={() => setConfirmWrite(true)}>Turn on writing to NetBox</button>
+              )}
+              {!writeEnabled && confirmWrite && (
+                <>
+                  <span className="text-[11px] text-amber-200">NetBox is changed only by Apply. Turn on?</span>
+                  <button type="button" className={`${btn} bg-amber-500 text-black hover:bg-amber-400`} onClick={turnOnWriting}>Turn on</button>
+                  <button type="button" className={btnGrey} onClick={() => setConfirmWrite(false)}>Cancel</button>
+                </>
+              )}
+              {canApply && (
+                <button type="button" className={`${btn} bg-violet-600 hover:bg-violet-500 text-white`} onClick={() => setConfirm(true)}>
+                  <Upload className="w-3.5 h-3.5" /> Apply {applyCount}
+                </button>
+              )}
+            </div>
+          </div>
+        </div>
+      )}
+
+      {lastApply && (
+        <div data-testid="apply-result" className={`rounded-lg border px-3 py-2.5 text-xs ${lastApply.stoppedBy || lastApply.failed ? 'border-red-500/40 bg-red-500/10 text-red-100' : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-100'}`}>
+          <div className="flex items-start gap-2">
+            {lastApply.stoppedBy || lastApply.failed ? <AlertTriangle className="w-4 h-4 mt-0.5 text-red-300 shrink-0" /> : <CheckCircle2 className="w-4 h-4 mt-0.5 text-emerald-300 shrink-0" />}
+            <div className="flex-1 space-y-1">
+              <div>
+                <b>Apply finished:</b> {lastApply.applied} applied
+                {lastApply.stale > 0 && <> · {lastApply.stale} stale (NetBox changed since the run; nothing written)</>}
+                {lastApply.failed > 0 && <> · {lastApply.failed} failed</>}
+                {lastApply.heldBack > 0 && <> · {lastApply.heldBack} still approved, waiting for writing to NetBox</>}
+              </div>
+              {lastApply.stoppedBy && <div>Stopped on a NetBox error: <span className="font-mono">{lastApply.stoppedBy}</span>{/40[13]/.test(lastApply.stoppedBy) ? ' — the NetBox token probably lacks write permission for this object.' : ''}</div>}
+              {(lastApply.failed > 0 || lastApply.stale > 0) && <div>The reason for each change is in its Status column below.</div>}
+              <div className="text-[11px] opacity-80">
+                The Inventory report you created this set from still shows the old differences. Run the inventory again to compare with NetBox as it is now.
+              </div>
+            </div>
+            <button type="button" title="Close" onClick={() => setLastApply(null)} className="p-0.5 opacity-70 hover:opacity-100"><X className="w-3.5 h-3.5" /></button>
+          </div>
+        </div>
       )}
 
       {cs && (
diff --git a/frontend/src/components/modals/DiscoveryModal.jsx b/frontend/src/components/modals/DiscoveryModal.jsx
index 970ef35..31ed766 100644
--- a/frontend/src/components/modals/DiscoveryModal.jsx
+++ b/frontend/src/components/modals/DiscoveryModal.jsx
@@ -15,7 +15,9 @@ import {
   Save,
   ShieldCheck,
   ClipboardList,
-  GitPullRequestArrow
+  GitPullRequestArrow,
+  Link2,
+  Search
 } from 'lucide-react';
 import { apiFetch } from '../../api/client';
 import InventoryTab from './InventoryTab';
@@ -236,6 +238,86 @@ function CredentialsTab({ credentials, reload, onToast }) {
 }
 
 // ------------------------------------------------------------------ targets
+/** Pick the NetBox device a target belongs to: search by name, serial, IP or ID. */
+function NetboxDevicePicker({ value, onChange, defaultQuery }) {
+  const [label, setLabel] = useState(null);
+  const [query, setQuery] = useState('');
+  const [results, setResults] = useState(null);
+  const [error, setError] = useState('');
+  const [busy, setBusy] = useState(false);
+
+  // show the name of the linked device
+  useEffect(() => {
+    let alive = true;
+    if (!value) { setLabel(null); return undefined; }
+    if (label && label.id === Number(value)) return undefined;
+    api(`/netbox-devices?q=${encodeURIComponent(String(value))}`)
+      .then((r) => { if (alive) setLabel(r[0] || { id: Number(value), name: `#${value}`, missing: true }); })
+      .catch(() => { if (alive) setLabel({ id: Number(value), name: `#${value}` }); });
+    return () => { alive = false; };
+  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
+
+  const search = async (q) => {
+    const text = String(q ?? query).trim();
+    if (!text) return;
+    setBusy(true);
+    setError('');
+    try {
+      setResults(await api(`/netbox-devices?q=${encodeURIComponent(text)}`));
+    } catch (e) {
+      setError(e.message);
+      setResults(null);
+    } finally {
+      setBusy(false);
+    }
+  };
+
+  return (
+    <div className="col-span-3 rounded-lg border border-neutral-800 bg-[#18181b] p-2.5 space-y-2" data-testid="netbox-picker">
+      <div className="flex items-center gap-2 text-[11px] text-neutral-400">
+        <Link2 className="w-3.5 h-3.5" /> NetBox device
+        {value ? (
+          <span className={`px-1.5 py-0.5 rounded border text-[11px] ${label?.missing ? 'border-red-500/40 text-red-300' : 'border-emerald-500/40 text-emerald-200 bg-emerald-500/10'}`}>
+            {label ? `${label.name} (#${label.id})${label.site ? ` · ${label.site}` : ''}${label.missing ? ' · not found in NetBox' : ''}` : `#${value}`}
+          </span>
+        ) : (
+          <span className="px-1.5 py-0.5 rounded border border-sky-500/40 text-sky-300 text-[11px]">not linked: Inventory cannot compare this target</span>
+        )}
+        {value && <button type="button" onClick={() => onChange(null)} className="text-neutral-500 hover:text-red-300 text-[11px] underline">unlink</button>}
+      </div>
+      <div className="flex gap-2">
+        <input
+          className={inputCls}
+          value={query}
+          placeholder={`Search NetBox: name, serial, IP or #ID${defaultQuery ? ` (e.g. ${defaultQuery})` : ''}`}
+          onChange={(e) => setQuery(e.target.value)}
+          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); search(); } }}
+        />
+        <button type="button" disabled={busy} onClick={() => search(query || defaultQuery)} className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700 shrink-0`}>
+          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />} Search
+        </button>
+      </div>
+      {error && <div className="text-[11px] text-red-300">{error}</div>}
+      {results && results.length === 0 && <div className="text-[11px] text-neutral-500">No NetBox device found.</div>}
+      {results && results.length > 0 && (
+        <div className="max-h-44 overflow-y-auto rounded border border-neutral-800 divide-y divide-neutral-800">
+          {results.map((d) => (
+            <button
+              type="button"
+              key={d.id}
+              onClick={() => { onChange(d.id); setLabel(d); setResults(null); setQuery(''); }}
+              className={`w-full text-left px-2.5 py-1.5 text-[11px] hover:bg-neutral-800 ${Number(value) === d.id ? 'bg-emerald-500/10' : ''}`}
+            >
+              <span className="text-white font-medium">{d.name}</span>
+              <span className="text-neutral-500"> #{d.id}{d.site ? ` · ${d.site}` : ''}{d.model ? ` · ${d.model}` : ''}{d.primaryIp ? ` · ${d.primaryIp}` : ''}{d.serial ? ` · SN ${d.serial}` : ''}</span>
+            </button>
+          ))}
+        </div>
+      )}
+    </div>
+  );
+}
+
 function TargetForm({ initial, credentials, onSaved, onCancel, onToast }) {
   const [form, setForm] = useState({
     name: initial?.name || '',
@@ -243,7 +325,8 @@ function TargetForm({ initial, credentials, onSaved, onCancel, onToast }) {
     driver: initial?.driver || 'auto',
     credentialId: initial?.credentialId || '',
     snmpCredentialId: initial?.snmpCredentialId || '',
-    enabled: initial?.enabled !== false
+    enabled: initial?.enabled !== false,
+    netboxDeviceId: initial?.netboxDeviceId || null
   });
   const [busy, setBusy] = useState(false);
   const primary = credentials.filter((c) => c.kind === 'ssh' || c.kind === 'api_token');
@@ -293,6 +376,7 @@ function TargetForm({ initial, credentials, onSaved, onCancel, onToast }) {
         <label className="text-[11px] text-neutral-400 flex items-center gap-2 pt-5">
           <input type="checkbox" checked={form.enabled} onChange={set('enabled')} /> <span>Enabled</span>
         </label>
+        <NetboxDevicePicker value={form.netboxDeviceId} defaultQuery={form.name || form.mgmtIp} onChange={(id) => setForm((f) => ({ ...f, netboxDeviceId: id }))} />
       </div>
       <div className="flex justify-end gap-2">
         <button type="button" onClick={onCancel} className={`${btnCls} text-neutral-300 hover:bg-neutral-800`}>Cancel</button>
@@ -383,7 +467,7 @@ function TargetsTab({ targets, credentials, activeSite, reload, onToast }) {
   const importSite = async () => {
     try {
       const r = await api(`/targets/import-site/${activeSite.id}`, { method: 'POST', body: importCreds });
-      onToast?.(`Imported ${r.created} target(s) from ${r.site}${r.skipped ? `, ${r.skipped} already existed` : ''}`, 'success');
+      onToast?.(`Imported ${r.created} target(s) from ${r.site}${r.linked ? `, linked ${r.linked} existing target(s) to NetBox` : ''}${r.skipped ? `, ${r.skipped} already existed` : ''}`, 'success');
       if (r.errors?.length) onToast?.(r.errors.slice(0, 3).join(' | '), 'error');
       setImporting(false);
       reload();
@@ -464,6 +548,11 @@ function TargetsTab({ targets, credentials, activeSite, reload, onToast }) {
                   <span className="text-xs font-semibold text-white">{t.name}</span>
                   <span className="font-mono text-[11px] text-neutral-300">{t.mgmtIp}</span>
                   <span className="px-1.5 py-0.5 rounded bg-neutral-800 border border-neutral-700 text-[10px] text-neutral-300">{DRIVER_LABELS[t.driver] || t.driver}</span>
+                  {t.netboxDeviceId ? (
+                    <span className="px-1.5 py-0.5 rounded border border-emerald-500/30 text-[10px] text-emerald-300" title="Linked NetBox device">NetBox #{t.netboxDeviceId}</span>
+                  ) : (
+                    <button type="button" onClick={() => setEditing(t)} className="px-1.5 py-0.5 rounded border border-sky-500/40 text-[10px] text-sky-300 hover:bg-sky-500/10" title="Inventory cannot compare a target without a NetBox device">not linked to NetBox · link</button>
+                  )}
                 </div>
                 <div className="text-[11px] text-neutral-500 mt-1">
                   {credName(t.credentialId) ? <span className="mr-3">primary: {credName(t.credentialId)}</span> : <span className="mr-3">primary: –</span>}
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
node backend/modules/discovery/link.compare.test.js | tail -1
node backend/modules/discovery/changeset.plan.test.js | tail -1
node backend/modules/discovery/interfaces.compare.test.js | tail -1
node backend/modules/discovery/neighbors.compare.test.js | tail -1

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

### Fixed
- Device Discovery: approved changes that were never written because Apply was not pressed or writing
  to NetBox was off. The Changes tab now says so as soon as changes are approved, can turn writing on
  (after confirmation) and apply from the same place, and shows the result of each apply.
- Device Discovery: targets added by hand stayed \"not linked to a NetBox device\". Targets can be linked
  in the target form (NetBox search by name, serial, IP or ID); a link is proposed by serial, name or
  management IP (name/IP always need approval); importing a site links existing targets.

### Changed
- Target links can be applied while writing to NetBox is off (they only change TopoForge).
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

 1) Deploy frontend and restart backend (new API route)
      sudo cp -r frontend/dist/. /var/www/topoforge/
      sudo systemctl restart topoforge
    Hard-refresh the browser (Ctrl+Shift+R). The collector does not change.

 2) Link the target: Device Discovery > Targets > "not linked to NetBox · link" > search > pick > Save.
    Or Inventory > Run inventory > Create change set: a link is proposed by serial, name or IP.

 3) Changes tab: Approve > yellow banner "approved change(s) are not in NetBox yet" >
    "Turn on writing to NetBox" (once) > Apply > Write to NetBox.
    Then Run inventory again: the differences that were written are gone.
    If the result says 403: the NetBox token needs write permission (dcim, ipam objects).

 4) Commit and push
      git add -A
      git status --short | grep -Ei "\.db$|\.db-|\.sqlite|\.env$|patch-backup|dist/|wheels/|\.venv/" || echo clean
      git commit -m "Discovery fixes: apply approved changes, link targets to NetBox devices (7.3.2)"
      git tag -a v7.3.2 -m "TopoForge 7.3.2"
      git pull --rebase origin main && git push origin main --follow-tags

Rollback: copy the 8 files back from the backup folder, delete backend/modules/discovery/netboxLookup.js
and link.compare.test.js, rebuild, restart topoforge. Targets linked meanwhile keep their NetBox device.
MSG
