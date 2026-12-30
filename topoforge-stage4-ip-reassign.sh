#!/usr/bin/env bash
# TopoForge 8.3.0 - Stage 4: reassign an IP that NetBox has on another device
#
#  Before: an address the device reports but NetBox has on another device's interface was only
#  reported as "ip_conflict" and never changed, so it had to be fixed in NetBox by hand.
#  Now: new change "Reassign IP from another device" (policy "Reassign IPs from other devices")
#    - moves the NetBox IP object (same id: VRF, tenant, DNS name, tags, journal stay) to the
#      interface the device reports it on; shows from (device + interface) -> to
#    - always needs approval: the policy can be "Needs approval" or "Ignore", never automatic;
#      "go on with the next sets" of an apply job never approves it
#    - if the address is the primary IPv4 or OOB IP of the old device, that field is cleared first
#      (NetBox refuses to move it otherwise); the result says so
#    - stale-safe: if the address moved in NetBox after the inventory, nothing is written
#  Left alone (still reported, never changed):
#    - both devices report the address in the same run -> "ip_duplicate": a real duplicate address
#      in the network, fix the device, not NetBox
#    - NetBox role anycast / VIP / VRRP / HSRP / GLBP / CARP (shared addresses)
#    - address on a VM interface or FHRP group
#  The change row also says when the old device was not read in this run (replaced, off, not a target).
#  Version   backend + frontend 8.3.0 + CHANGELOG.md. Collector unchanged (0.5.2). No DB change.
#
# Requires: topoforge-stage3-brand-credentials.sh (8.2.0) applied.
# Usage:    cd ~/topoforge-app && bash topoforge-stage4-ip-reassign.sh
set -euo pipefail
cd "${1:-$(pwd)}"
NEW_VERSION="8.3.0"

[[ -f backend/server.js && -d frontend/src && -d collector/topoforge_collector ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
[[ -f backend/modules/discovery/credrules.service.js ]] \
  || { echo "ERROR: apply topoforge-stage3-brand-credentials.sh (8.2.0) first." >&2; exit 1; }
if [[ -f backend/modules/discovery/ip.reassign.test.js ]]; then echo "Already applied (ip.reassign.test.js exists)."; exit 0; fi

BACKUP_DIR=".patch-backup-stage4-$(date +%Y%m%d-%H%M%S)"
FILES=(backend/modules/discovery/changeset.plan.js
       backend/modules/discovery/changeset.service.js
       backend/modules/discovery/interfaces.compare.js
       backend/modules/discovery/interfaces.compare.test.js
       backend/modules/discovery/inventory.compare.js
       backend/modules/discovery/inventory.service.js
       frontend/src/components/modals/ChangesTab.jsx)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff --git a/backend/modules/discovery/changeset.plan.js b/backend/modules/discovery/changeset.plan.js
index 570cb6c..c2e1a92 100644
--- a/backend/modules/discovery/changeset.plan.js
+++ b/backend/modules/discovery/changeset.plan.js
@@ -26,13 +26,15 @@ const KINDS = {
   'ip.assign': { order: 91, policy: 'ip', label: 'Assign IP address' },
   'ip.move': { order: 92, policy: 'ip', label: 'Move IP address' },
   'ip.update': { order: 93, policy: 'ip', label: 'Change IP prefix length' },
+  // 8.3.0: an IP that NetBox has on another device (old device, replaced box, typo)
+  'ip.reassign': { order: 94, policy: 'ip_reassign', label: 'Reassign IP from another device' },
   // Phase 4 (interfaces must exist first; replacements free their ports before new cables)
   'cable.replace': { order: 95, policy: 'cable_replace', label: 'Replace cable' },
   'cable.create': { order: 96, policy: 'cable_create', label: 'Create cable' }
 };
 
 const POLICY_KEYS = ['os_version', 'serial', 'device_type', 'members', 'fex', 'link',
-  'vlan', 'iface_create', 'iface_description', 'iface_attrs', 'iface_lag', 'iface_vlan', 'ip',
+  'vlan', 'iface_create', 'iface_description', 'iface_attrs', 'iface_lag', 'iface_vlan', 'ip', 'ip_reassign',
   'cable_create', 'cable_replace'];
 const POLICY_VALUES = ['auto', 'approve', 'ignore'];
 // Decided 2026-12-14: OS version automatic; serial, model and new members need approval.
@@ -40,11 +42,12 @@ const DEFAULT_POLICIES = {
   os_version: 'auto', serial: 'approve', device_type: 'approve', members: 'approve', fex: 'approve', link: 'approve',
   // Phase 3 (decided 2026-12-14: new interfaces and descriptions need approval; device is the source)
   vlan: 'approve', iface_create: 'approve', iface_description: 'approve', iface_attrs: 'approve', iface_lag: 'approve', iface_vlan: 'approve', ip: 'approve',
+  ip_reassign: 'approve', // 8.3.0: takes the address away from another device, never automatic
   // Phase 4 (decided 2026-12-14: new cables and replacements need approval)
   cable_create: 'approve', cable_replace: 'approve'
 };
-// Deleting a cable is never automatic
-const NEVER_AUTO = new Set(['cable_replace']);
+// Deleting a cable and taking an IP away from another device are never automatic
+const NEVER_AUTO = new Set(['cable_replace', 'ip_reassign']);
 const MAX_CHANGES = Number(process.env.TOPOFORGE_CHANGESET_MAX) || 500; // changes per set (env for tests and very large networks)
 
 function normalizePolicies(input = {}) {
@@ -223,9 +226,11 @@ function planChanges(rows, policies, vlanSites = {}) {
           push(row, it.kind === 'ip_assign' ? 'ip.assign' : 'ip.move', it.name, it.current, { ...ref, ipId: it.ipId, address: it.address }, shown(it));
         } else if (it.kind === 'ip_update') {
           push(row, 'ip.update', it.name, it.current, { ...ref, ipId: it.ipId, address: it.address }, shown(it));
+        } else if (it.kind === 'ip_reassign') {
+          push(row, 'ip.reassign', it.name, it.current, { ...ref, ipId: it.ipId, address: it.address, from: it.from, fromRead: it.fromRead }, shown(it));
         }
       }
-      for (const x of ifc.skipped.filter((k) => k.code === 'ip_conflict')) skip(row, 'ip_conflict', `${x.name}: ${x.reason}`);
+      for (const x of ifc.skipped.filter((k) => ['ip_conflict', 'ip_duplicate'].includes(k.code))) skip(row, x.code, `${x.name}: ${x.reason}`);
     }
 
     // ---- Phase 4: cables from LLDP/CDP
diff --git a/backend/modules/discovery/changeset.service.js b/backend/modules/discovery/changeset.service.js
index a5e49ff..2374efd 100644
--- a/backend/modules/discovery/changeset.service.js
+++ b/backend/modules/discovery/changeset.service.js
@@ -48,7 +48,7 @@ function updatePolicies(body = {}) {
     for (const [k, v] of Object.entries(body.policies)) {
       if (!POLICY_KEYS.includes(k)) throw new DiscoveryError(`Unknown policy "${k}"`);
       if (!['auto', 'approve', 'ignore'].includes(v)) throw new DiscoveryError(`Policy "${k}" must be auto, approve or ignore`);
-      if (v === 'auto' && NEVER_AUTO.has(k)) throw new DiscoveryError(`Policy "${k}" deletes cables and cannot be automatic`);
+      if (v === 'auto' && NEVER_AUTO.has(k)) throw new DiscoveryError(`Policy "${k}" ${k === 'ip_reassign' ? 'takes IP addresses away from other devices' : 'deletes cables'} and cannot be automatic`);
     }
     setSetting('discovery_policies', JSON.stringify(normalizePolicies({ ...getPolicies().policies, ...body.policies })));
   }
@@ -402,6 +402,27 @@ async function applyPhase3(c, cur, next, ctx) {
     await nbWrite(`/ipam/ip-addresses/${ip.id}/`, 'PATCH', assign);
     return `${ip.address} ${was ? `moved from ${was}` : 'assigned'} to ${device.name} ${iface.name}`;
   }
+  if (c.kind === 'ip.reassign') {
+    if (ip.assigned_object_id === iface.id) return 'already assigned';
+    const from = next.from || {};
+    if (ip.assigned_object_type !== 'dcim.interface' || Number(ip.assigned_object_id) !== Number(from.interfaceId)) {
+      throw new Stale(`${ip.address} is now on ${ip.assigned_object?.device?.name || ''} ${ip.assigned_object?.name || 'nothing'}`.replace(/\s+/g, ' ').trim());
+    }
+    // NetBox refuses to move an address that is the primary / OOB IP of its device: clear that first
+    const notes = [];
+    const owner = await nbGet(`/dcim/devices/${from.deviceId}/`);
+    const clear = {};
+    for (const f of ['primary_ip4', 'primary_ip', 'oob_ip']) {
+      const ref = owner?.[f];
+      if (ref && Number(ref.id ?? ref) === Number(ip.id)) clear[f === 'primary_ip' ? 'primary_ip4' : f] = null;
+    }
+    if (Object.keys(clear).length) {
+      await nbWrite(`/dcim/devices/${owner.id}/`, 'PATCH', clear);
+      notes.push(`cleared ${Object.keys(clear).map((f) => (f === 'oob_ip' ? 'OOB IP' : 'primary IPv4')).join(' and ')} of ${owner.name}`);
+    }
+    await nbWrite(`/ipam/ip-addresses/${ip.id}/`, 'PATCH', assign);
+    return `${ip.address} moved from ${from.deviceName} ${from.interfaceName || ''}`.trim() + ` to ${device.name} ${iface.name}${notes.length ? ` (${notes.join('; ')})` : ''}`;
+  }
   if (c.kind === 'ip.update') {
     if (ip.address === next.address) return 'already set';
     if (ip.address !== cur) throw new Stale(`NetBox now has ${ip.address}`);
diff --git a/backend/modules/discovery/interfaces.compare.js b/backend/modules/discovery/interfaces.compare.js
index 5e1670c..32a5f2d 100644
--- a/backend/modules/discovery/interfaces.compare.js
+++ b/backend/modules/discovery/interfaces.compare.js
@@ -22,6 +22,8 @@ const NB_TYPE_BY_NAME = [
 ];
 const lc = (s) => String(s ?? '').toLowerCase();
 const host = (cidr) => String(cidr).split('/')[0];
+// NetBox roles meant for addresses that live on several interfaces at once
+const SHARED_ROLES = new Set(['anycast', 'vip', 'vrrp', 'hsrp', 'glbp', 'carp']);
 const skipIp = (cidr) => /^(127\.|169\.254\.|0\.)/.test(cidr);
 // NetBox accepts VLAN IDs 1-4094 only; 0 (priority tag / "no VLAN") and 4095 are dropped everywhere
 const validVid = (v) => Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 4094;
@@ -73,8 +75,9 @@ const FIELD_GROUP = { description: 'iface_description', enabled: 'iface_attrs',
  * @param {Array}  p.owners     NetBox devices that may own interfaces: nb, VC members, FEX devices
  * @param {Map}    p.ifacesByDevice  deviceId -> NetBox interfaces
  * @param {Map}    p.ipsByHost  '10.0.0.1' -> NetBox ip-address objects
+ * @param {Map}    [p.readHosts] NetBox device id -> Set of IPv4 hosts its own target reported in this run
  */
-function compareInterfaces({ facts, nb, owners, ifacesByDevice, ipsByHost }) {
+function compareInterfaces({ facts, nb, owners, ifacesByDevice, ipsByHost, readHosts = new Map() }) {
   const platform = facts.device?.platform;
   const members = facts.device?.members || [];
   const items = [];
@@ -155,8 +158,25 @@ function compareInterfaces({ facts, nb, owners, ifacesByDevice, ipsByHost }) {
       if (elsewhere) {
         const otherDev = elsewhere.assigned_object?.device;
         const sameUnit = otherDev && ownerById.has(otherDev.id);
-        if (sameUnit) items.push({ kind: 'ip_move', name: i.name, ...ref, ipId: elsewhere.id, address: cidr, current: `${elsewhere.assigned_object?.name || '?'}` });
-        else skipped.push({ name: i.name, reason: `IP ${cidr} is on ${otherDev ? `"${otherDev.name}" ` : ''}${elsewhere.assigned_object?.name || 'another object'} in NetBox (conflict)`, code: 'ip_conflict' });
+        if (sameUnit) {
+          items.push({ kind: 'ip_move', name: i.name, ...ref, ipId: elsewhere.id, address: cidr, current: `${elsewhere.assigned_object?.name || '?'}` });
+          continue;
+        }
+        const where = `${otherDev ? `"${otherDev.name}" ` : ''}${elsewhere.assigned_object?.name || 'another object'}`;
+        const role = String(elsewhere.role?.value ?? elsewhere.role ?? '').toLowerCase();
+        if (elsewhere.assigned_object_type !== 'dcim.interface' || !otherDev?.id) {
+          // VM interface, FHRP group, ...: never taken away automatically
+          skipped.push({ name: i.name, reason: `IP ${cidr} is on ${where} (${elsewhere.assigned_object_type || 'not an interface'}) in NetBox; change it by hand`, code: 'ip_conflict' });
+        } else if (SHARED_ROLES.has(role)) {
+          skipped.push({ name: i.name, reason: `IP ${cidr} is on ${where} in NetBox with role "${role}" (a shared address); left alone`, code: 'ip_conflict' });
+        } else if (readHosts.get(otherDev.id)?.has(host(cidr))) {
+          // both devices answered with this address in the same run: a real duplicate in the network
+          skipped.push({ name: i.name, reason: `IP ${cidr} is also configured on ${where} (read in this run): duplicate address in the network; fix the device, not NetBox`, code: 'ip_duplicate' });
+        } else {
+          items.push({ kind: 'ip_reassign', name: i.name, ...ref, ipId: elsewhere.id, address: cidr, current: where,
+            from: { deviceId: otherDev.id, deviceName: otherDev.name, interfaceId: elsewhere.assigned_object_id, interfaceName: elsewhere.assigned_object?.name || null },
+            fromRead: readHosts.has(otherDev.id) });
+        }
         continue;
       }
       const free = found.find((a) => !a.assigned_object_id);
@@ -174,7 +194,8 @@ function compareInterfaces({ facts, nb, owners, ifacesByDevice, ipsByHost }) {
     matched,
     create: count('create'),
     update: count('update'),
-    ips: items.filter((x) => x.kind.startsWith('ip_')).length,
+    ips: items.filter((x) => x.kind.startsWith('ip_') && x.kind !== 'ip_reassign').length,
+    reassign: count('ip_reassign'),
     notSeen,
     skipped,
     items
diff --git a/backend/modules/discovery/interfaces.compare.test.js b/backend/modules/discovery/interfaces.compare.test.js
index b4a9f4f..af5be60 100644
--- a/backend/modules/discovery/interfaces.compare.test.js
+++ b/backend/modules/discovery/interfaces.compare.test.js
@@ -42,8 +42,8 @@ r = compareInterfaces({
   nb: master, owners: [master], ifacesByDevice: new Map([[1, [nbIf(12, 'Vlan10')]]]), ipsByHost
 });
 const k = r.items.map((i) => i.kind).join();
-ok('mask change -> ip_update; unassigned -> ip_assign', k === 'ip_update,ip_assign', r.items);
-ok('IP on another device -> conflict skip', r.skipped.some((s) => s.code === 'ip_conflict' && /OTHER/.test(s.reason)));
+ok('mask change -> ip_update; other device -> ip_reassign (8.3.0); unassigned -> ip_assign', k === 'ip_update,ip_reassign,ip_assign', r.items);
+ok('IP on another device -> reassign from OTHER, not a skip', r.items.some((i) => i.kind === 'ip_reassign' && i.from.deviceName === 'OTHER') && !r.skipped.some((s) => s.code === 'ip_conflict'));
 
 // FEX ownership (NX-OS)
 const n9k = { id: 5, name: 'N9K', serial: 'X', site: { id: 7 } };
diff --git a/backend/modules/discovery/inventory.compare.js b/backend/modules/discovery/inventory.compare.js
index 71103f9..44fc62a 100644
--- a/backend/modules/discovery/inventory.compare.js
+++ b/backend/modules/discovery/inventory.compare.js
@@ -218,13 +218,18 @@ function compareDevice({ target, job, facts, nb, index, netboxError = null }) {
   if ((facts.interfaces || []).length && index.ifacesByDevice) {
     const fexOwners = (dev.members || []).filter((m) => m.role === 'fex').flatMap((m) => serialOwners(m.serial));
     const owners = [nb, ...vcMembers.filter((m) => m.id !== nb.id), ...fexOwners.filter((f) => f.id !== nb.id)];
-    const ifc = compareInterfaces({ facts, nb, owners, ifacesByDevice: index.ifacesByDevice, ipsByHost: index.ipsByHost || new Map() });
+    const ifc = compareInterfaces({ facts, nb, owners, ifacesByDevice: index.ifacesByDevice, ipsByHost: index.ipsByHost || new Map(), readHosts: index.readHosts || new Map() });
     row.interfaces = ifc;
     const changes = ifc.create + ifc.update + ifc.ips;
     if (changes) add('interfaces_diff', 'drift', 'interfaces', `${ifc.seen} on device`, null, `${ifc.create} interface(s) to create, ${ifc.update} to update, ${ifc.ips} IP change(s)`);
     const conflicts = ifc.skipped.filter((x) => x.code === 'ip_conflict');
     if (conflicts.length) add('ip_conflict', 'conflict', 'ipv4', conflicts.map((x) => x.name).join(', '), null, `${conflicts.length} IP address(es) are on other devices in NetBox: ${conflicts[0].reason}${conflicts.length > 1 ? ' …' : ''}`);
-    const waiting = ifc.skipped.filter((x) => x.code !== 'ip_conflict');
+    const moves = ifc.items.filter((x) => x.kind === 'ip_reassign');
+    if (moves.length) add('ip_reassign', 'drift', 'ipv4', moves.map((x) => `${x.name} ${x.address}`).join(', '), moves.map((x) => x.current).join(', '),
+      `${moves.length} IP address(es) are on another device in NetBox; "Reassign IP" moves them here (needs approval)`);
+    const dups = ifc.skipped.filter((x) => x.code === 'ip_duplicate');
+    if (dups.length) add('ip_duplicate', 'conflict', 'ipv4', dups.map((x) => x.name).join(', '), null, `${dups.length} IP address(es) are configured on two devices: ${dups[0].reason}${dups.length > 1 ? ' …' : ''}`);
+    const waiting = ifc.skipped.filter((x) => !['ip_conflict', 'ip_duplicate'].includes(x.code));
     if (waiting.length) add('interfaces_waiting', 'info', 'interfaces', null, null, `${waiting.length} interface(s) wait for their stack member / FEX to exist in NetBox`);
     if (ifc.notSeen) add('interfaces_not_seen', 'info', 'interfaces', null, `${ifc.notSeen}`, `${ifc.notSeen} NetBox interface(s) were not seen on the device (not deleted)`);
 
diff --git a/backend/modules/discovery/inventory.service.js b/backend/modules/discovery/inventory.service.js
index 3df6108..ec50fd1 100644
--- a/backend/modules/discovery/inventory.service.js
+++ b/backend/modules/discovery/inventory.service.js
@@ -246,6 +246,19 @@ async function fetchInterfaceIndex(index, items) {
     if (nb.site?.slug) sites.set(nb.site.id, nb.site);
     for (const f of i.facts.interfaces) for (const c of f.ipv4 || []) hosts.add(String(c).split('/')[0]);
   }
+  // what each device's own target reported: an address reported by two devices is a real duplicate
+  index.readHosts = new Map();
+  for (const i of withIfaces) {
+    const nb = index.devices.get(Number(i.target.netboxDeviceId));
+    if (!nb) continue;
+    const mine = new Set();
+    for (const f of i.facts.interfaces) for (const c of f.ipv4 || []) mine.add(String(c).split('/')[0]);
+    const ids = [nb.id, ...(nb.virtual_chassis ? (index.vcMembers.get(nb.virtual_chassis.id) || []).map((m) => m.id) : [])];
+    for (const id of ids) {
+      if (!index.readHosts.has(id)) index.readHosts.set(id, new Set());
+      for (const h of mine) index.readHosts.get(id).add(h);
+    }
+  }
   index.ifacesByDevice = new Map();
   for (const part of chunks([...ownerIds], 20)) {
     for (const n of await netboxFetchAll(`/dcim/interfaces/?${qs('device_id', part)}`)) {
diff --git a/backend/modules/discovery/ip.reassign.test.js b/backend/modules/discovery/ip.reassign.test.js
new file mode 100644
index 0000000..6bad682
--- /dev/null
+++ b/backend/modules/discovery/ip.reassign.test.js
@@ -0,0 +1,45 @@
+// 8.3.0: an IP that NetBox has on another device becomes "Reassign IP" (needs approval), except
+// when the other device also reports it (real duplicate), when it is a shared role or not on an interface.
+const { compareInterfaces } = require('./interfaces.compare');
+const { planChanges, normalizePolicies, KINDS, NEVER_AUTO } = require('./changeset.plan');
+let pass = 0, fail = 0;
+const ok = (n, c, x = '') => { if (c) { pass++; console.log(`  PASS ${n}`); } else { fail++; console.log(`  FAIL ${n} ${JSON.stringify(x).slice(0, 600)}`); } };
+const nbIf = (id, name) => ({ id, name, type: { value: 'virtual' }, enabled: true, mtu: null, description: '', lag: null, mode: null, untagged_vlan: null, tagged_vlans: [] });
+const master = { id: 1, name: 'SW-NEW', serial: 'A', site: { id: 7, slug: 'hq' } };
+const facts = (ipv4) => ({ device: { platform: 'ios', members: [] }, interfaces: [{ name: 'Vlan10', kind: 'virtual', admin_enabled: true, ipv4, allowed_vlans: [] }], vlans: [] });
+const on = (id, addr, dev, ifId, ifName, extra = {}) => ({ id, address: addr, assigned_object_type: 'dcim.interface', assigned_object_id: ifId, assigned_object: { id: ifId, name: ifName, device: { id: dev.id, name: dev.name } }, ...extra });
+const OLD = { id: 50, name: 'SW-OLD' };
+const ipsByHost = new Map([
+  ['10.1.1.1', [on(901, '10.1.1.1/24', OLD, 500, 'Vlan10')]],
+  ['10.1.1.2', [on(902, '10.1.1.2/24', OLD, 501, 'Vlan20')]],
+  ['10.1.1.3', [on(903, '10.1.1.3/24', OLD, 502, 'Vlan30', { role: { value: 'hsrp' } })]],
+  ['10.1.1.4', [{ id: 904, address: '10.1.1.4/24', assigned_object_type: 'virtualization.vminterface', assigned_object_id: 77, assigned_object: { id: 77, name: 'eth0', virtual_machine: { id: 3, name: 'VM1' } } }]]
+]);
+const r = compareInterfaces({
+  facts: facts(['10.1.1.1/24', '10.1.1.2/24', '10.1.1.3/24', '10.1.1.4/24']),
+  nb: master, owners: [master], ifacesByDevice: new Map([[1, [nbIf(12, 'Vlan10')]]]), ipsByHost,
+  readHosts: new Map([[50, new Set(['10.1.1.2'])]])
+});
+const re = r.items.filter((i) => i.kind === 'ip_reassign');
+ok('IP on another device -> ip_reassign', re.length === 1 && re[0].ipId === 901 && re[0].from.deviceId === 50 && re[0].from.interfaceId === 500 && re[0].from.interfaceName === 'Vlan10', r.items);
+ok('old device was read in this run -> fromRead true', re[0]?.fromRead === true);
+ok('both devices report it -> ip_duplicate, no change', r.skipped.some((s) => s.code === 'ip_duplicate' && /10\.1\.1\.2/.test(s.reason)) && !r.items.some((i) => i.ipId === 902));
+ok('shared role (hsrp) -> left alone', r.skipped.some((s) => s.code === 'ip_conflict' && /hsrp/.test(s.reason)));
+ok('VM interface -> by hand', r.skipped.some((s) => s.code === 'ip_conflict' && /vminterface/.test(s.reason)));
+ok('counted apart from other IP changes', r.reassign === 1 && r.ips === 0, { reassign: r.reassign, ips: r.ips });
+
+// old device not read at all
+const r2 = compareInterfaces({ facts: facts(['10.1.1.2/24']), nb: master, owners: [master], ifacesByDevice: new Map([[1, [nbIf(12, 'Vlan10')]]]), ipsByHost });
+ok('old device not read -> reassign with fromRead false', r2.items[0]?.kind === 'ip_reassign' && r2.items[0].fromRead === false, r2.items);
+
+// planner
+const row = { targetId: 't1', name: 'SW-NEW', status: 'drift', issues: [], netbox: { id: 1, name: 'SW-NEW', site: { id: 7, slug: 'hq' } }, device: {}, vlans: [], interfaces: r };
+const plan = planChanges([row], {}, {});
+const ch = plan.changes.find((c) => c.kind === 'ip.reassign');
+ok('planner: ip.reassign change with from + needs approval', ch && ch.policy === 'approve' && ch.proposed.from.deviceName === 'SW-OLD' && /SW-OLD/.test(ch.current), plan.changes);
+ok('planner: duplicate goes to skipped', plan.skipped.some((s) => s.code === 'ip_duplicate'));
+ok('policy can never be automatic', normalizePolicies({ ip_reassign: 'auto' }).ip_reassign === 'approve' && NEVER_AUTO.has('ip_reassign'));
+ok('ignore policy drops it', !planChanges([row], { ip_reassign: 'ignore' }, {}).changes.some((c) => c.kind === 'ip.reassign'));
+ok('kind order after the other IP changes, before cables', KINDS['ip.reassign'].order > KINDS['ip.update'].order && KINDS['ip.reassign'].order < KINDS['cable.replace'].order);
+console.log(`${pass} passed, ${fail} failed`);
+process.exit(fail ? 1 : 0);
diff --git a/frontend/src/components/modals/ChangesTab.jsx b/frontend/src/components/modals/ChangesTab.jsx
index 215e202..4231061 100644
--- a/frontend/src/components/modals/ChangesTab.jsx
+++ b/frontend/src/components/modals/ChangesTab.jsx
@@ -19,11 +19,12 @@ const POLICY_LABELS = {
   iface_lag: 'LAG membership',
   iface_vlan: 'Access / trunk VLANs',
   ip: 'IP addresses',
+  ip_reassign: 'Reassign IPs from other devices',
   cable_create: 'New cables (LLDP/CDP)',
   cable_replace: 'Replace cables (deletes the old one)'
 };
-// deleting cables is never automatic (server enforces it too)
-const NEVER_AUTO = new Set(['cable_replace']);
+// deleting cables and taking IPs from other devices are never automatic (server enforces it too)
+const NEVER_AUTO = new Set(['cable_replace', 'ip_reassign']);
 const STATUS_CLS = {
   pending: 'bg-neutral-700/40 border-neutral-600 text-neutral-300',
   approved: 'bg-sky-500/15 border-sky-500/40 text-sky-300',
@@ -78,6 +79,8 @@ function proposedText(c) {
     case 'ip.move':
     case 'ip.update':
       return `${p.address} on ${p.interface}`;
+    case 'ip.reassign':
+      return `${p.address}: ${p.from?.deviceName || '?'} ${p.from?.interfaceName || ''} → ${p.deviceName} ${p.interface}${p.fromRead === false ? ' · old device not read in this run' : ''}`;
     case 'cable.create':
     case 'cable.replace':
       return `${p.a.deviceName}:${p.a.ifaceName} ↔ ${p.b.deviceName}:${p.b.ifaceName} (${String(p.protocol || '').toUpperCase()})`;
@@ -139,7 +142,7 @@ function PolicyPanel({ onToast }) {
             ))}
           </div>
           <p className="text-[10px] text-neutral-500">
-            Automatic changes are pre-approved but still written only when you press Apply. Hostname, platform and serial conflicts are never changed. The only deletion is an approved cable replacement; patch-panel cabling is never touched.
+            Automatic changes are pre-approved but still written only when you press Apply. Hostname, platform and serial conflicts are never changed. The only deletion is an approved cable replacement; patch-panel cabling is never touched. Reassigning an IP from another device always needs approval (it also clears that device's primary / OOB IP when it was that address).
           </p>
         </div>
       )}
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
node backend/modules/discovery/ip.reassign.test.js | tail -1
node backend/modules/discovery/credrules.detect.test.js | tail -1
node backend/modules/discovery/vlan.range.test.js | tail -1
node backend/modules/discovery/newdevices.classify.test.js | tail -1
node backend/modules/discovery/neighbors.compare.test.js | tail -1
node backend/modules/discovery/link.compare.test.js | tail -1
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
- Device Discovery: \"Reassign IP from another device\". An address the device reports but NetBox has
  on another device is moved to the right interface after approval (never automatic); the primary /
  OOB IP of the old device is cleared first when needed.

### Changed
- Addresses reported by two devices in the same run are shown as ip_duplicate (fix the network);
  shared roles (anycast, VIP, VRRP, HSRP, GLBP, CARP), VM interfaces and FHRP groups are left alone.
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

 1) Deploy frontend and restart the backend (the collector is unchanged)
      sudo cp -r frontend/dist/. /var/www/topoforge/
      sudo systemctl restart topoforge

 2) Device Discovery > Inventory: open the run > Re-compare (or Re-read devices).
    Rows with an address on another device now show "ip_reassign".

 3) Changes > Create change set. "Reassign IP from another device" rows show
    address: old device + interface -> new device + interface.
    Check them (the old device may really still use it), approve, Apply.
    "Policies > Reassign IPs from other devices" = Ignore hides them.

 4) Commit and push
      git add -A
      git status --short | grep -Ei "\.db$|\.db-|\.sqlite|\.env$|patch-backup|dist/|wheels/|\.venv/" || echo clean
      git commit -m "Stage 4: reassign IP from another device (8.3.0)"
      git tag -a v8.3.0 -m "TopoForge 8.3.0"
      git pull --rebase origin main && git push origin main --follow-tags

Rollback: copy the 7 files back from the backup folder, delete
backend/modules/discovery/ip.reassign.test.js, rebuild, restart topoforge.
MSG
