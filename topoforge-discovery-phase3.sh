#!/usr/bin/env bash
# TopoForge - Device Discovery Phase 3: interfaces, LAG, VLAN, IP -> NetBox (with approval)
#
#  What      Collector 0.3.0 reads interfaces from every device (IOS/IOS-XE, NX-OS, Junos,
#            FortiOS REST, SNMP IF-MIB fallback): name, type, description, enabled, MTU,
#            LAG membership, access/trunk VLANs, IPv4/IPv6 with VRF, plus the VLAN table.
#            The inventory report compares them with NetBox; a change set proposes:
#              VLAN group per site (<site-slug>-vlans) + missing VLANs      policy: vlan
#              create interface                                           iface_create
#              description | enabled/MTU | LAG | mode+VLANs                iface_description,
#                                                                          iface_attrs, iface_lag, iface_vlan
#              create / assign / move IP address                          ip
#            All new policies start at "needs approval".
#            Stack member ports (Gi2/0/x) go to the member device, FEX ports (Eth101/1/x) to the
#            FEX device. Never: delete interfaces/IPs, take an IP from another device (conflict),
#            create VRFs, write MAC addresses, touch global VLANs.
#  Safety    Same as Phase 2: write switch, re-read before every write (stale), audit
#            DISCOVERY_APPLY. A 4xx from NetBox now fails only that change; the rest continue.
#
# Requires: topoforge-discovery-phase2.sh applied first. No new packages (backend or collector).
# Usage:    cd ~/topoforge-app && bash topoforge-discovery-phase3.sh
set -euo pipefail
cd "${1:-$(pwd)}"

[[ -f backend/server.js && -d frontend/src && -d collector/topoforge_collector ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
[[ -f backend/modules/discovery/changeset.service.js ]] \
  || { echo "ERROR: apply topoforge-discovery-phase2.sh first (changeset.service.js missing)." >&2; exit 1; }
if [[ -f backend/modules/discovery/interfaces.compare.js ]]; then echo "Already applied (interfaces.compare.js exists)."; exit 0; fi

BACKUP_DIR=".patch-backup-phase3-$(date +%Y%m%d-%H%M%S)"
FILES=(
       backend/modules/discovery/changeset.plan.js
       backend/modules/discovery/changeset.plan.test.js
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
       collector/topoforge_collector/runner.py
       frontend/src/components/modals/ChangesTab.jsx
       frontend/src/components/modals/InventoryTab.jsx)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff --git a/backend/modules/discovery/changeset.plan.js b/backend/modules/discovery/changeset.plan.js
index 4f2227e..44a04ee 100644
--- a/backend/modules/discovery/changeset.plan.js
+++ b/backend/modules/discovery/changeset.plan.js
@@ -14,14 +14,28 @@ const KINDS = {
   'device.device_type': { order: 40, policy: 'device_type', label: 'Device type (model)' },
   'vc.create': { order: 50, policy: 'members', label: 'Create virtual chassis' },
   'vc.member_create': { order: 60, policy: 'members', label: 'Add member to virtual chassis' },
-  'device.create': { order: 70, policy: 'fex', label: 'Create device (FEX)' }
+  'device.create': { order: 70, policy: 'fex', label: 'Create device (FEX)' },
+  // Phase 3
+  'vlangroup.create': { order: 72, policy: 'vlan', label: 'Create site VLAN group' },
+  'vlan.create': { order: 74, policy: 'vlan', label: 'Create VLAN' },
+  'iface.create': { order: 80, policy: 'iface_create', label: 'Create interface' },
+  'iface.update': { order: 85, policy: null, label: 'Update interface' }, // policy = the field group
+  'ip.create': { order: 90, policy: 'ip', label: 'Create IP address' },
+  'ip.assign': { order: 91, policy: 'ip', label: 'Assign IP address' },
+  'ip.move': { order: 92, policy: 'ip', label: 'Move IP address' },
+  'ip.update': { order: 93, policy: 'ip', label: 'Change IP prefix length' }
 };
 
-const POLICY_KEYS = ['os_version', 'serial', 'device_type', 'members', 'fex', 'link'];
+const POLICY_KEYS = ['os_version', 'serial', 'device_type', 'members', 'fex', 'link',
+  'vlan', 'iface_create', 'iface_description', 'iface_attrs', 'iface_lag', 'iface_vlan', 'ip'];
 const POLICY_VALUES = ['auto', 'approve', 'ignore'];
 // Decided 2026-12-14: OS version automatic; serial, model and new members need approval.
-const DEFAULT_POLICIES = { os_version: 'auto', serial: 'approve', device_type: 'approve', members: 'approve', fex: 'approve', link: 'approve' };
-const MAX_CHANGES = 200;
+const DEFAULT_POLICIES = {
+  os_version: 'auto', serial: 'approve', device_type: 'approve', members: 'approve', fex: 'approve', link: 'approve',
+  // Phase 3 (decided 2026-12-14: new interfaces and descriptions need approval; device is the source)
+  vlan: 'approve', iface_create: 'approve', iface_description: 'approve', iface_attrs: 'approve', iface_lag: 'approve', iface_vlan: 'approve', ip: 'approve'
+};
+const MAX_CHANGES = 500;
 
 function normalizePolicies(input = {}) {
   const out = { ...DEFAULT_POLICIES };
@@ -44,13 +58,14 @@ function masterPosition(members, nbSerial) {
  * @param {object} policies field policies (normalizePolicies)
  * @returns {{changes: Array, skipped: Array, ignored: number, truncated: number}}
  */
-function planChanges(rows, policies) {
+function planChanges(rows, policies, vlanSites = {}) {
   const pol = normalizePolicies(policies);
   const changes = [];
   const skipped = [];
   let ignored = 0;
   const push = (row, kind, field, current, proposed, extra = {}) => {
-    const policy = pol[KINDS[kind].policy];
+    const policy = pol[extra.policyKey || KINDS[kind].policy];
+    delete extra.policyKey;
     if (policy === 'ignore') {
       ignored++;
       return;
@@ -83,6 +98,8 @@ function planChanges(rows, policies) {
     if (row.status === 'unlinked' && row.suggestedLink) suggested.set(row.suggestedLink.id, [...(suggested.get(row.suggestedLink.id) || []), row.name]);
   }
 
+  const vlanNeeds = new Map(); // siteId -> { site, names: Map(vid -> name) }
+
   for (const row of rows) {
     if (['pending', 'unreachable', 'netbox_error'].includes(row.status)) continue;
     const dupes = row.netbox?.id ? linkedBy.get(row.netbox.id) : null;
@@ -148,6 +165,64 @@ function planChanges(rows, policies) {
         push(row, 'device.create', 'fex', null, { name: `${base}-FEX${m.position}`, serial: m.serial, model: m.model || null, fex: m.position });
       }
     }
+
+    // ---- Phase 3: interfaces, IPs, VLANs
+    const ifc = row.interfaces;
+    if (ifc) {
+      const site = nb.siteRef;
+      const need = (vid, name) => {
+        if (!site || !vid) return;
+        if (!vlanNeeds.has(site.id)) vlanNeeds.set(site.id, { site, names: new Map() });
+        const names = vlanNeeds.get(site.id).names;
+        if (!names.get(vid)) names.set(vid, name || null);
+      };
+      for (const v of row.vlans || []) need(v.vid, v.name);
+      const shown = (x) => ({ policyKey: undefined, netboxDeviceId: x.deviceId, netboxName: x.deviceName });
+      for (const it of ifc.items) {
+        const ref = { deviceId: it.deviceId, deviceName: it.deviceName, interface: it.name, siteId: site?.id ?? null };
+        if (it.kind === 'create') {
+          need(it.proposed.untagged);
+          (it.proposed.tagged || []).forEach((v) => need(v));
+          push(row, 'iface.create', it.name, null, { ...ref, ...it.proposed }, shown(it));
+        } else if (it.kind === 'update') {
+          const groups = new Map();
+          for (const f of it.fields) {
+            if (f.field === 'untagged') need(f.device);
+            if (f.field === 'tagged') (f.device || []).forEach((v) => need(v));
+            if (!groups.has(f.group)) groups.set(f.group, []);
+            groups.get(f.group).push(f);
+          }
+          for (const [group, fields] of groups) {
+            push(row, 'iface.update', it.name,
+              Object.fromEntries(fields.map((f) => [f.field, f.netbox])),
+              { ...ref, interfaceId: it.interfaceId, set: Object.fromEntries(fields.map((f) => [f.field, f.device])) },
+              { ...shown(it), policyKey: group });
+          }
+        } else if (it.kind === 'ip_create') {
+          push(row, 'ip.create', it.name, null, { ...ref, address: it.address, vrf: it.vrf }, shown(it));
+        } else if (it.kind === 'ip_assign' || it.kind === 'ip_move') {
+          push(row, it.kind === 'ip_assign' ? 'ip.assign' : 'ip.move', it.name, it.current, { ...ref, ipId: it.ipId, address: it.address }, shown(it));
+        } else if (it.kind === 'ip_update') {
+          push(row, 'ip.update', it.name, it.current, { ...ref, ipId: it.ipId, address: it.address }, shown(it));
+        }
+      }
+      for (const x of ifc.skipped.filter((k) => k.code === 'ip_conflict')) skip(row, 'ip_conflict', `${x.name}: ${x.reason}`);
+    }
+  }
+
+  // VLANs per site: one group per site, VLANs the devices define or use that the group lacks
+  for (const [siteId, { site, names }] of vlanNeeds) {
+    const existing = vlanSites?.[siteId] || vlanSites?.[String(siteId)];
+    const vids = new Set(existing?.vids || []);
+    const missing = [...names].filter(([vid]) => !vids.has(vid)).sort((a, b) => a[0] - b[0]);
+    if (!missing.length) continue;
+    const pseudo = { targetId: null, name: site.name };
+    const groupName = `${site.name} VLANs`;
+    const slug = `${site.slug}-vlans`;
+    if (!existing?.group) push(pseudo, 'vlangroup.create', 'vlan_group', null, { siteId: site.id, siteName: site.name, name: groupName, slug }, { netboxName: site.name });
+    for (const [vid, name] of missing) {
+      push(pseudo, 'vlan.create', `VLAN ${vid}`, null, { siteId: site.id, siteName: site.name, groupSlug: slug, vid, name: name || `VLAN${vid}` }, { netboxName: site.name });
+    }
   }
 
   changes.sort((a, b) => KINDS[a.kind].order - KINDS[b.kind].order);
diff --git a/backend/modules/discovery/changeset.plan.test.js b/backend/modules/discovery/changeset.plan.test.js
index f83d146..c1ed524 100644
--- a/backend/modules/discovery/changeset.plan.test.js
+++ b/backend/modules/discovery/changeset.plan.test.js
@@ -44,7 +44,32 @@ ok('masterPosition falls back to role', masterPosition([{ position: 1, serial: '
 r = planChanges([row('P', 'pending', [], null, null), row('U', 'unreachable', [], null, nb(5, 'X')), row('N', 'netbox_error', [], {}, null)], {});
 ok('pending/unreachable/netbox_error produce nothing', r.changes.length === 0 && r.skipped.length === 0);
 // cap
-const many = Array.from({ length: 250 }, (_, i) => row(`D${i}`, 'drift', [I('os_version_mismatch')], { os_version: 'v' }, nb(i + 1, `D${i}`)));
+const many = Array.from({ length: 650 }, (_, i) => row(`D${i}`, 'drift', [I('os_version_mismatch')], { os_version: 'v' }, nb(i + 1, `D${i}`)));
 r = planChanges(many, {});
-ok('cap at 200 changes', r.changes.length === 200 && r.truncated === 50);
+ok('cap at 500 changes', r.changes.length === 500 && r.truncated === 150);
+
+// ---- Phase 3
+const site = { id: 7, name: 'HQ', slug: 'hq' };
+const ifRow = (name, id, items, vlans = [], extra = {}) => row(name, 'drift', [I('interfaces_diff')], { os_version: null }, nb(id, name, { siteRef: site }), {
+  vlans, interfaces: { seen: 1, matched: 0, create: 0, update: 0, ips: 0, notSeen: 0, skipped: [], items }, ...extra });
+r = planChanges([
+  ifRow('SW1', 1, [
+    { kind: 'create', name: 'Port-channel1', deviceId: 1, deviceName: 'SW1', proposed: { type: 'lag', mode: 'tagged', untagged: 99, tagged: [10, 20] } },
+    { kind: 'update', name: 'Gi1/0/1', deviceId: 1, deviceName: 'SW1', interfaceId: 55, fields: [
+      { field: 'description', device: 'PC', netbox: '', group: 'iface_description' },
+      { field: 'mode', device: 'access', netbox: null, group: 'iface_vlan' }, { field: 'untagged', device: 10, netbox: null, group: 'iface_vlan' }, { field: 'tagged', device: [], netbox: [], group: 'iface_vlan' }] },
+    { kind: 'ip_create', name: 'Vlan10', deviceId: 1, deviceName: 'SW1', address: '10.0.0.1/24', vrf: null }
+  ], [{ vid: 10, name: 'USERS' }, { vid: 30, name: 'SPARE' }]),
+  ifRow('SW2', 2, [{ kind: 'update', name: 'Gi2', deviceId: 2, deviceName: 'SW2', interfaceId: 66, fields: [{ field: 'untagged', device: 20, netbox: 10, group: 'iface_vlan' }] }], [{ vid: 20, name: 'PRINTERS' }])
+], { iface_description: 'ignore' }, { 7: { site, group: { id: 3, name: 'HQ VLANs', slug: 'hq-vlans' }, vids: [10] } });
+const kinds = r.changes.map((c) => c.kind);
+ok('phase 3 order: VLANs, interfaces, IPs', kinds.join() === 'vlan.create,vlan.create,vlan.create,iface.create,iface.update,iface.update,ip.create', kinds);
+ok('VLANs missing from the existing site group only (10 exists)', r.changes.filter((c) => c.kind === 'vlan.create').map((c) => `${c.proposed.vid}:${c.proposed.name}`).join() === '20:PRINTERS,30:SPARE,99:VLAN99', r.changes.filter((c) => c.kind === 'vlan.create').map((c) => c.proposed));
+ok('no group create when the site group exists', !kinds.includes('vlangroup.create'));
+ok('update split by field group; ignored description dropped', r.changes.filter((c) => c.kind === 'iface.update').every((c) => c.policy === 'approve' && !('description' in c.proposed.set)) && r.ignored === 1);
+ok('interface change shows the owner device', r.changes.find((c) => c.kind === 'iface.create').netboxName === 'SW1' && r.changes.find((c) => c.kind === 'iface.create').proposed.siteId === 7);
+r = planChanges([ifRow('SW1', 1, [{ kind: 'create', name: 'Gi1', deviceId: 1, deviceName: 'SW1', proposed: { type: '1000base-t', mode: 'access', untagged: 5, tagged: [] } }])], {}, {});
+ok('no site group yet -> group create first, then VLAN', r.changes.slice(0, 2).map((c) => c.kind).join() === 'vlangroup.create,vlan.create' && r.changes[0].proposed.slug === 'hq-vlans');
+r = planChanges([ifRow('SW1', 1, [], [], { interfaces: { seen: 1, matched: 1, create: 0, update: 0, ips: 0, notSeen: 0, skipped: [{ name: 'Vlan5', reason: 'IP x on other', code: 'ip_conflict' }], items: [] } })], {}, {});
+ok('IP conflict is skipped, not changed', r.changes.length === 0 && r.skipped.some((s) => s.code === 'ip_conflict'));
 console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
diff --git a/backend/modules/discovery/changeset.service.js b/backend/modules/discovery/changeset.service.js
index 484d153..6bfb749 100644
--- a/backend/modules/discovery/changeset.service.js
+++ b/backend/modules/discovery/changeset.service.js
@@ -17,6 +17,7 @@ const { db } = require('./discovery.db');
 const svc = require('./discovery.service');
 const inventory = require('./inventory.service');
 const { planChanges, normalizePolicies, KINDS, POLICY_KEYS } = require('./changeset.plan');
+const { nbView } = require('./interfaces.compare');
 const { netboxRequest, netboxFetchAll, clearNetboxMetadataCache } = require('../../services/netbox.service');
 const { getSetting, setSetting } = require('../../services/settings.service');
 const { recordAuditLog } = require('../../services/auditLog.service');
@@ -140,7 +141,7 @@ async function createChangeset(runId, username) {
   const report = await inventory.buildReport(runId, { refresh: true });
   if (report.netbox.error) throw new DiscoveryError(report.netbox.error, 502);
   const { policies } = getPolicies();
-  const plan = planChanges(report.rows, policies);
+  const plan = planChanges(report.rows, policies, report.vlanSites || {});
 
   const id = crypto.randomUUID();
   const t = now();
@@ -262,11 +263,152 @@ async function assertSerialFree(serial, allow = () => false) {
   return owners;
 }
 
+// ---- Phase 3 helpers (ctx caches lookups for one apply run)
+const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
+
+async function siteGroup(ctx, siteId) {
+  const key = `g${siteId}`;
+  if (!ctx.has(key)) {
+    const site = await nbGet(`/dcim/sites/${siteId}/`);
+    const g = (await netboxFetchAll(`/ipam/vlan-groups/?slug=${q(`${site.slug}-vlans`)}`))[0] || null;
+    ctx.set(key, { site, group: g });
+  }
+  return ctx.get(key);
+}
+
+async function vlanId(ctx, siteId, vid) {
+  if (vid === null || vid === undefined) return null;
+  const key = `v${siteId}:${vid}`;
+  if (!ctx.has(key)) {
+    const { group, site } = await siteGroup(ctx, siteId);
+    if (!group) throw new Blocked(`VLAN group "${site.slug}-vlans" does not exist (approve "Create site VLAN group")`);
+    const v = (await netboxFetchAll(`/ipam/vlans/?group_id=${group.id}&vid=${vid}`))[0];
+    if (!v) throw new Blocked(`VLAN ${vid} is not in group "${group.name}" (approve "Create VLAN ${vid}")`);
+    ctx.set(key, v.id);
+  }
+  return ctx.get(key);
+}
+
+async function findInterface(deviceId, name, { vc = null } = {}) {
+  const scope = vc ? `virtual_chassis_id=${vc}` : `device_id=${deviceId}`;
+  return (await netboxFetchAll(`/dcim/interfaces/?${scope}&name=${q(name)}`))[0] || null;
+}
+
+/** device values (set) -> NetBox PATCH/POST body; resolves LAG, VLAN and parent ids */
+async function ifaceBody(ctx, next, set, device) {
+  const body = {};
+  if ('description' in set) body.description = set.description || '';
+  if ('enabled' in set) body.enabled = set.enabled;
+  if ('mtu' in set) body.mtu = set.mtu;
+  if ('lag' in set) {
+    if (!set.lag) body.lag = null;
+    else {
+      const lag = await findInterface(device.id, set.lag, { vc: device.virtual_chassis?.id });
+      if (!lag) throw new Blocked(`LAG "${set.lag}" does not exist in NetBox (approve its "Create interface" first)`);
+      body.lag = lag.id;
+    }
+  }
+  if ('mode' in set && set.mode) {
+    body.mode = set.mode;
+    body.untagged_vlan = await vlanId(ctx, next.siteId, set.untagged);
+    body.tagged_vlans = set.mode === 'tagged' ? await Promise.all((set.tagged || []).map((v) => vlanId(ctx, next.siteId, v))) : [];
+  }
+  return body;
+}
+
+async function applyPhase3(c, cur, next, ctx) {
+  if (c.kind === 'vlangroup.create') {
+    const found = (await netboxFetchAll(`/ipam/vlan-groups/?slug=${q(next.slug)}`))[0];
+    if (found) return `already exists (#${found.id})`;
+    const g = await nbWrite('/ipam/vlan-groups/', 'POST', { name: next.name, slug: next.slug, scope_type: 'dcim.site', scope_id: next.siteId });
+    ctx.delete(`g${next.siteId}`);
+    return `VLAN group "${g.name}" (#${g.id}) created for site ${next.siteName}`;
+  }
+  if (c.kind === 'vlan.create') {
+    const g = (await netboxFetchAll(`/ipam/vlan-groups/?slug=${q(next.groupSlug)}`))[0];
+    if (!g) throw new Blocked(`VLAN group "${next.groupSlug}" does not exist (approve "Create site VLAN group")`);
+    const found = (await netboxFetchAll(`/ipam/vlans/?group_id=${g.id}&vid=${next.vid}`))[0];
+    if (found) return `already exists (#${found.id})`;
+    const v = await nbWrite('/ipam/vlans/', 'POST', { vid: next.vid, name: next.name, group: g.id, status: 'active' });
+    return `VLAN ${v.vid} "${v.name}" (#${v.id}) created in ${g.name}`;
+  }
+
+  const device = await nbGet(`/dcim/devices/${next.deviceId}/`);
+  if (c.kind === 'iface.create') {
+    const existing = await findInterface(device.id, next.interface);
+    if (existing) return `already exists (#${existing.id})`;
+    const set = { description: next.description, enabled: next.enabled, lag: next.lag, mode: next.mode, untagged: next.untagged, tagged: next.tagged };
+    if (next.mtu && next.mtu !== 1500) set.mtu = next.mtu;
+    const body = { device: device.id, name: next.interface, type: next.type, ...(await ifaceBody(ctx, next, set, device)) };
+    if (!body.lag) delete body.lag;
+    if (!next.mode) delete body.mode;
+    if (next.parent) {
+      const parent = await findInterface(device.id, next.parent);
+      if (parent) body.parent = parent.id;
+    }
+    const n = await nbWrite('/dcim/interfaces/', 'POST', body);
+    return `interface ${n.name} (#${n.id}) created on ${device.name}`;
+  }
+  if (c.kind === 'iface.update') {
+    const n = await nbGet(`/dcim/interfaces/${next.interfaceId}/`);
+    const now = nbView(n);
+    const todo = {};
+    for (const [f, want] of Object.entries(next.set)) {
+      if (same(now[f], want)) continue;
+      if (!same(now[f], cur[f])) throw new Stale(`${f} is now ${JSON.stringify(now[f])} in NetBox`);
+      todo[f] = want;
+    }
+    if (!Object.keys(todo).length) return 'already set';
+    // the VLAN fields always travel together
+    if ('untagged' in todo || 'tagged' in todo || 'mode' in todo) Object.assign(todo, { mode: next.set.mode, untagged: next.set.untagged, tagged: next.set.tagged });
+    const body = await ifaceBody(ctx, next, todo, device);
+    if ('mode' in todo && !todo.mode) Object.assign(body, { mode: null, untagged_vlan: null, tagged_vlans: [] });
+    await nbWrite(`/dcim/interfaces/${n.id}/`, 'PATCH', body);
+    return `${n.name}: ${Object.keys(todo).map((f) => `${f} ${JSON.stringify(cur[f] ?? null)} → ${JSON.stringify(todo[f])}`).join(', ')}`;
+  }
+
+  // ---- IP addresses
+  const iface = await findInterface(device.id, next.interface);
+  if (!iface) throw new Blocked(`Interface ${next.interface} does not exist on ${device.name} (approve its "Create interface")`);
+  const assign = { assigned_object_type: 'dcim.interface', assigned_object_id: iface.id };
+  if (c.kind === 'ip.create') {
+    const found = await netboxFetchAll(`/ipam/ip-addresses/?address=${q(next.address.split('/')[0])}`);
+    const mine = found.find((a) => a.assigned_object_id === iface.id);
+    if (mine) return `already assigned (#${mine.id})`;
+    const busy = found.find((a) => a.assigned_object_id);
+    if (busy) throw new Blocked(`${next.address} is already on ${busy.assigned_object?.device?.name || ''} ${busy.assigned_object?.name || ''}`.trim());
+    let vrf = null;
+    if (next.vrf) {
+      vrf = (await netboxFetchAll(`/ipam/vrfs/?name=${q(next.vrf)}`))[0];
+      if (!vrf) throw new Blocked(`VRF "${next.vrf}" does not exist in NetBox; create it, then apply again`);
+    }
+    const a = await nbWrite('/ipam/ip-addresses/', 'POST', { address: next.address, status: 'active', ...(vrf ? { vrf: vrf.id } : {}), ...assign });
+    return `${a.address} (#${a.id}) created on ${device.name} ${iface.name}`;
+  }
+  const ip = await nbGet(`/ipam/ip-addresses/${next.ipId}/`);
+  if (c.kind === 'ip.assign' || c.kind === 'ip.move') {
+    if (ip.assigned_object_id === iface.id) return 'already assigned';
+    const was = ip.assigned_object?.name || null;
+    if (c.kind === 'ip.assign' && ip.assigned_object_id) throw new Stale(`${ip.address} is now assigned to ${was}`);
+    if (c.kind === 'ip.move' && was !== cur) throw new Stale(`${ip.address} is now on ${was || 'nothing'}`);
+    await nbWrite(`/ipam/ip-addresses/${ip.id}/`, 'PATCH', assign);
+    return `${ip.address} ${was ? `moved from ${was}` : 'assigned'} to ${device.name} ${iface.name}`;
+  }
+  if (c.kind === 'ip.update') {
+    if (ip.address === next.address) return 'already set';
+    if (ip.address !== cur) throw new Stale(`NetBox now has ${ip.address}`);
+    await nbWrite(`/ipam/ip-addresses/${ip.id}/`, 'PATCH', { address: next.address });
+    return `${cur} → ${next.address}`;
+  }
+  throw new Blocked(`Unknown change kind ${c.kind}`);
+}
+
 /** Returns a short result text. Throws Stale (someone changed NetBox) or Blocked (needs a person). */
-async function applyOne(c) {
+async function applyOne(c, ctx = new Map()) {
   const cur = P(c.current_json);
   const next = P(c.proposed_json);
   const notes = [];
+  if (/^(vlangroup|vlan|iface|ip)\./.test(c.kind)) return applyPhase3(c, cur, next, ctx);
 
   if (c.kind === 'target.link') {
     const t = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(c.target_id);
@@ -377,10 +519,11 @@ async function applyChangeset(id, user = {}) {
   db.prepare("UPDATE discovery_changesets SET status = 'applying' WHERE id = ?").run(id);
   const mark = db.prepare('UPDATE discovery_changes SET status = ?, result = ?, applied_at = ? WHERE id = ?');
   let stoppedBy = null;
+  const ctx = new Map();
   try {
     for (const c of todo) {
       try {
-        const result = await applyOne(c);
+        const result = await applyOne(c, ctx);
         mark.run('applied', result, now(), c.id);
         recordAuditLog({
           username: user.username,
@@ -394,7 +537,8 @@ async function applyChangeset(id, user = {}) {
       } catch (err) {
         if (err instanceof Stale) {
           mark.run('stale', `Not applied: ${err.message}`, null, c.id);
-        } else if (err instanceof Blocked) {
+        } else if (err instanceof Blocked || (err.statusCode >= 400 && err.statusCode < 500 && ![401, 403, 404, 429].includes(err.statusCode))) {
+          // a refused value (e.g. NetBox validation 400) fails this change only; the rest go on
           mark.run('failed', err.message, null, c.id);
         } else {
           // NetBox or network error: stop here, the rest stays approved for a later retry
diff --git a/backend/modules/discovery/facts.v1.schema.json b/backend/modules/discovery/facts.v1.schema.json
index 96a19b6..0cdafe3 100644
--- a/backend/modules/discovery/facts.v1.schema.json
+++ b/backend/modules/discovery/facts.v1.schema.json
@@ -459,6 +459,35 @@
       ],
       "title": "Target",
       "type": "object"
+    },
+    "Vlan": {
+      "additionalProperties": false,
+      "description": "A VLAN defined on the device (Phase 3). Names come from `show vlan` where available.",
+      "properties": {
+        "name": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Name"
+        },
+        "vid": {
+          "maximum": 4094,
+          "minimum": 1,
+          "title": "Vid",
+          "type": "integer"
+        }
+      },
+      "required": [
+        "vid"
+      ],
+      "title": "Vlan",
+      "type": "object"
     }
   },
   "$id": "facts/v1",
@@ -521,6 +550,13 @@
       "title": "Transport",
       "type": "string"
     },
+    "vlans": {
+      "items": {
+        "$ref": "#/$defs/Vlan"
+      },
+      "title": "Vlans",
+      "type": "array"
+    },
     "warnings": {
       "items": {
         "type": "string"
diff --git a/backend/modules/discovery/interfaces.compare.js b/backend/modules/discovery/interfaces.compare.js
new file mode 100644
index 0000000..7180422
--- /dev/null
+++ b/backend/modules/discovery/interfaces.compare.js
@@ -0,0 +1,179 @@
+/**
+ * Phase 3: interfaces, LAG, VLAN and IPv4 of one device vs NetBox (pure, no I/O).
+ *
+ * Which NetBox device owns an interface (a stack or FEX spreads one CLI over several devices):
+ *   1. a NetBox interface with the same name on the device, its virtual chassis members or its FEXes
+ *   2. NX-OS EthernetNNN/1/x  -> the FEX device NNN (found by the FEX serial)
+ *   3. IOS   Xxx<n>/0/y       -> the virtual chassis member at vc_position n
+ *   4. otherwise the device itself
+ * When rule 2 or 3 points at a member that is not in NetBox yet, the interface is skipped until
+ * the member exists (Phase 2 creates it), so it never lands on the wrong device.
+ * Nothing is deleted: NetBox interfaces not seen on the device are only counted.
+ */
+
+const NB_TYPE_BY_SPEED = { 10: '10base-t', 100: '100base-tx', 1000: '1000base-t', 2500: '2.5gbase-t', 5000: '5gbase-t', 10000: '10gbase-x-sfpp', 25000: '25gbase-x-sfp28', 40000: '40gbase-x-qsfpp', 100000: '100gbase-x-qsfp28' };
+const NB_TYPE_BY_NAME = [
+  [/^HundredGig/i, '100gbase-x-qsfp28'],
+  [/^FortyGig/i, '40gbase-x-qsfpp'],
+  [/^TwentyFiveGig/i, '25gbase-x-sfp28'],
+  [/^TenGig|^xe-/i, '10gbase-x-sfpp'],
+  [/^GigabitEthernet|^ge-/i, '1000base-t'],
+  [/^FastEthernet/i, '100base-tx']
+];
+const lc = (s) => String(s ?? '').toLowerCase();
+const host = (cidr) => String(cidr).split('/')[0];
+const skipIp = (cidr) => /^(127\.|169\.254\.|0\.)/.test(cidr);
+
+function nbType(i) {
+  if (i.kind === 'lag') return 'lag';
+  if (i.kind === 'virtual') return 'virtual';
+  const byName = NB_TYPE_BY_NAME.find(([re]) => re.test(i.name));
+  if (byName) return byName[1];
+  return NB_TYPE_BY_SPEED[i.speed_mbps] || 'other';
+}
+
+/** The NetBox interface values Phase 3 compares, in one flat object. */
+function nbView(n) {
+  return {
+    description: n.description || '',
+    enabled: n.enabled !== false,
+    mtu: n.mtu ?? null,
+    lag: n.lag?.name || null,
+    mode: n.mode?.value || n.mode || null,
+    untagged: n.untagged_vlan?.vid ?? null,
+    tagged: (n.tagged_vlans || []).map((v) => v.vid).sort((a, b) => a - b)
+  };
+}
+
+/** What the device says, in the same shape. */
+function devView(i) {
+  const mode = i.mode || null;
+  return {
+    description: i.description || '',
+    enabled: i.admin_enabled !== false,
+    mtu: i.mtu ?? null,
+    lag: i.lag || null,
+    mode,
+    untagged: mode === 'access' ? i.access_vlan ?? null : mode ? i.native_vlan ?? null : null,
+    tagged: mode === 'tagged' ? [...(i.allowed_vlans || [])].sort((a, b) => a - b) : []
+  };
+}
+
+const FIELD_GROUP = { description: 'iface_description', enabled: 'iface_attrs', mtu: 'iface_attrs', lag: 'iface_lag', mode: 'iface_vlan', untagged: 'iface_vlan', tagged: 'iface_vlan' };
+
+/**
+ * @param {object} p
+ * @param {object} p.facts      facts/v1 (interfaces, vlans, device.platform, device.members)
+ * @param {object} p.nb         the linked NetBox device
+ * @param {Array}  p.owners     NetBox devices that may own interfaces: nb, VC members, FEX devices
+ * @param {Map}    p.ifacesByDevice  deviceId -> NetBox interfaces
+ * @param {Map}    p.ipsByHost  '10.0.0.1' -> NetBox ip-address objects
+ */
+function compareInterfaces({ facts, nb, owners, ifacesByDevice, ipsByHost }) {
+  const platform = facts.device?.platform;
+  const members = facts.device?.members || [];
+  const items = [];
+  const skipped = [];
+  const ownerById = new Map(owners.map((d) => [d.id, d]));
+  const nbByName = new Map();
+  for (const d of owners) for (const n of ifacesByDevice.get(d.id) || []) nbByName.set(`${lc(n.name)}`, { n, device: d });
+
+  const vcByPos = new Map(owners.filter((d) => d.virtual_chassis && d.virtual_chassis.id === nb.virtual_chassis?.id && d.vc_position != null).map((d) => [Number(d.vc_position), d]));
+  const fexDevice = (num) => {
+    const m = members.find((x) => x.role === 'fex' && Number(x.position) === num);
+    return m ? owners.find((d) => lc(d.serial) === lc(m.serial)) || null : undefined;
+  };
+
+  function ownerOf(name) {
+    const hit = nbByName.get(lc(name));
+    if (hit) return { device: hit.device, nbIface: hit.n };
+    let m;
+    if (platform === 'nxos' && (m = /^Ethernet(\d{3})\/\d+\/\d+$/i.exec(name))) {
+      const d = fexDevice(Number(m[1]));
+      if (d === null) return { missing: `FEX ${m[1]} is not in NetBox yet` };
+      if (d) return { device: d };
+    }
+    if (platform === 'ios' && nb.virtual_chassis && (m = /^[A-Za-z-]+(\d+)\/\d+\/\d+/.exec(name))) {
+      const d = vcByPos.get(Number(m[1]));
+      if (!d) return { missing: `stack member ${m[1]} is not in the virtual chassis yet` };
+      return { device: d };
+    }
+    return { device: nb };
+  }
+
+  const seen = new Set();
+  let matched = 0;
+  const ifaces = [...(facts.interfaces || [])].filter((i) => i.kind !== 'other');
+  // LAG parents first so members can point at them when both are created
+  ifaces.sort((a, b) => (a.kind === 'lag' ? 0 : 1) - (b.kind === 'lag' ? 0 : 1));
+
+  for (const i of ifaces) {
+    const own = ownerOf(i.name);
+    if (own.missing) {
+      skipped.push({ name: i.name, reason: own.missing });
+      continue;
+    }
+    const dv = devView(i);
+    const ref = { deviceId: own.device.id, deviceName: own.device.name };
+    if (!own.nbIface) {
+      const parent = i.kind === 'virtual' && i.name.includes('.') ? i.name.split('.')[0] : null;
+      items.push({ kind: 'create', name: i.name, ...ref, proposed: { ...dv, type: nbType(i), parent }, ipv4: i.ipv4 || [], vrf: i.vrf || null });
+    } else {
+      seen.add(own.nbIface.id);
+      const nv = nbView(own.nbIface);
+      const fields = [];
+      if (dv.description !== nv.description) fields.push({ field: 'description', device: dv.description, netbox: nv.description });
+      if (dv.enabled !== nv.enabled) fields.push({ field: 'enabled', device: dv.enabled, netbox: nv.enabled });
+      // MTU only when NetBox has one or the device runs a non-default MTU (avoids 1500-everywhere noise)
+      if (dv.mtu != null && dv.mtu !== nv.mtu && (nv.mtu != null || dv.mtu !== 1500)) fields.push({ field: 'mtu', device: dv.mtu, netbox: nv.mtu });
+      if (lc(dv.lag) !== lc(nv.lag) && (dv.lag || nv.lag)) fields.push({ field: 'lag', device: dv.lag, netbox: nv.lag });
+      if (dv.mode && (dv.mode !== nv.mode || dv.untagged !== nv.untagged || dv.tagged.join(',') !== nv.tagged.join(','))) {
+        // the three VLAN fields are written together so NetBox never sees a half-changed port
+        fields.push({ field: 'mode', device: dv.mode, netbox: nv.mode });
+        fields.push({ field: 'untagged', device: dv.untagged, netbox: nv.untagged });
+        fields.push({ field: 'tagged', device: dv.tagged, netbox: nv.tagged });
+      }
+      if (fields.length) items.push({ kind: 'update', name: i.name, ...ref, interfaceId: own.nbIface.id, fields: fields.map((f) => ({ ...f, group: FIELD_GROUP[f.field] })) });
+      else matched++;
+    }
+
+    // ---- IPv4 on this interface
+    for (const cidr of i.ipv4 || []) {
+      if (skipIp(cidr)) continue;
+      const found = ipsByHost.get(host(cidr)) || [];
+      const here = own.nbIface ? found.find((a) => a.assigned_object_type === 'dcim.interface' && a.assigned_object_id === own.nbIface.id) : null;
+      if (here) {
+        if (here.address !== cidr) items.push({ kind: 'ip_update', name: i.name, ...ref, ipId: here.id, current: here.address, address: cidr });
+        continue;
+      }
+      const elsewhere = found.find((a) => a.assigned_object_id && !(own.nbIface && a.assigned_object_id === own.nbIface.id));
+      if (elsewhere) {
+        const otherDev = elsewhere.assigned_object?.device;
+        const sameUnit = otherDev && ownerById.has(otherDev.id);
+        if (sameUnit) items.push({ kind: 'ip_move', name: i.name, ...ref, ipId: elsewhere.id, address: cidr, current: `${elsewhere.assigned_object?.name || '?'}` });
+        else skipped.push({ name: i.name, reason: `IP ${cidr} is on ${otherDev ? `"${otherDev.name}" ` : ''}${elsewhere.assigned_object?.name || 'another object'} in NetBox (conflict)`, code: 'ip_conflict' });
+        continue;
+      }
+      const free = found.find((a) => !a.assigned_object_id);
+      if (free) items.push({ kind: 'ip_assign', name: i.name, ...ref, ipId: free.id, address: cidr, current: free.address });
+      else items.push({ kind: 'ip_create', name: i.name, ...ref, address: cidr, vrf: i.vrf || null });
+    }
+  }
+
+  let notSeen = 0;
+  for (const d of owners) for (const n of ifacesByDevice.get(d.id) || []) if (!seen.has(n.id) && !ifaces.some((i) => lc(i.name) === lc(n.name))) notSeen++;
+
+  const count = (k) => items.filter((x) => x.kind === k).length;
+  return {
+    seen: ifaces.length,
+    matched,
+    create: count('create'),
+    update: count('update'),
+    ips: items.filter((x) => x.kind.startsWith('ip_')).length,
+    notSeen,
+    skipped,
+    items
+  };
+}
+
+module.exports = { compareInterfaces, nbType, nbView, devView };
diff --git a/backend/modules/discovery/interfaces.compare.test.js b/backend/modules/discovery/interfaces.compare.test.js
new file mode 100644
index 0000000..b4a9f4f
--- /dev/null
+++ b/backend/modules/discovery/interfaces.compare.test.js
@@ -0,0 +1,59 @@
+// Unit tests of the Phase 3 interface comparison. Run: node backend/modules/discovery/interfaces.compare.test.js
+const { compareInterfaces, nbType } = require('./interfaces.compare');
+let pass = 0, fail = 0;
+const ok = (n, c, x = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, JSON.stringify(x)); } };
+const vc = { id: 10, name: 'ST' };
+const master = { id: 1, name: 'ST', serial: 'A', virtual_chassis: vc, vc_position: 1, site: { id: 7 } };
+const member2 = { id: 2, name: 'ST-2', serial: 'B', virtual_chassis: vc, vc_position: 2 };
+const nbIf = (id, name, extra = {}) => ({ id, name, description: '', enabled: true, mtu: null, lag: null, mode: null, untagged_vlan: null, tagged_vlans: [], ...extra });
+const f = (name, extra = {}) => ({ name, kind: 'physical', admin_enabled: true, ipv4: [], allowed_vlans: [], ...extra });
+const facts = (interfaces, extra = {}) => ({ device: { platform: 'ios', members: [{ position: 1, serial: 'A' }, { position: 2, serial: 'B' }, { position: 3, serial: 'C' }], ...extra }, interfaces });
+
+let r = compareInterfaces({
+  facts: facts([
+    f('GigabitEthernet1/0/1', { description: 'PC', mode: 'access', access_vlan: 10 }),
+    f('GigabitEthernet2/0/49', { lag: 'Port-channel1', mode: 'tagged', native_vlan: 99, allowed_vlans: [20, 10] }),
+    f('GigabitEthernet3/0/1'),
+    { name: 'Port-channel1', kind: 'lag', admin_enabled: true, ipv4: [], allowed_vlans: [] },
+    { name: 'Vlan10', kind: 'virtual', admin_enabled: true, ipv4: ['10.0.0.1/24', '127.0.0.1/8'], allowed_vlans: [] }
+  ]),
+  nb: master,
+  owners: [master, member2],
+  ifacesByDevice: new Map([[1, [nbIf(11, 'GigabitEthernet1/0/1', { mode: { value: 'access' }, untagged_vlan: { vid: 10 } }), nbIf(12, 'Vlan10'), nbIf(13, 'GigabitEthernet1/0/2')]], [2, []]]),
+  ipsByHost: new Map()
+});
+const by = Object.fromEntries(r.items.map((i) => [`${i.kind}:${i.name}`, i]));
+ok('LAG created first', r.items[0].name === 'Port-channel1' && r.items[0].kind === 'create' && r.items[0].proposed.type === 'lag', r.items[0]);
+ok('description difference -> update with group', by['update:GigabitEthernet1/0/1']?.fields.map((x) => `${x.field}/${x.group}`).join() === 'description/iface_description');
+ok('stack member 2 interface goes to member device ST-2', by['create:GigabitEthernet2/0/49']?.deviceId === 2 && by['create:GigabitEthernet2/0/49'].proposed.tagged.join() === '10,20' && by['create:GigabitEthernet2/0/49'].proposed.untagged === 99);
+ok('member 3 not in NetBox -> skipped, not put on master', r.skipped.some((s) => s.name === 'GigabitEthernet3/0/1' && /member 3/.test(s.reason)) && !by['create:GigabitEthernet3/0/1']);
+ok('IP create on existing SVI, loopback 127 ignored', by['ip_create:Vlan10']?.address === '10.0.0.1/24' && r.ips === 1);
+ok('not seen counted (Gi1/0/2), nothing deleted', r.notSeen === 1);
+ok('matched Vlan10 itself', r.matched === 1);
+
+// IP cases
+const ipsByHost = new Map([
+  ['10.0.0.1', [{ id: 90, address: '10.0.0.1/16', assigned_object_type: 'dcim.interface', assigned_object_id: 12, assigned_object: { name: 'Vlan10', device: { id: 1, name: 'ST' } } }]],
+  ['10.9.9.9', [{ id: 91, address: '10.9.9.9/24', assigned_object_type: 'dcim.interface', assigned_object_id: 777, assigned_object: { name: 'Gi0/1', device: { id: 99, name: 'OTHER' } } }]],
+  ['10.8.8.8', [{ id: 92, address: '10.8.8.8/24', assigned_object_id: null }]]
+]);
+r = compareInterfaces({
+  facts: facts([{ name: 'Vlan10', kind: 'virtual', admin_enabled: true, ipv4: ['10.0.0.1/24', '10.9.9.9/24', '10.8.8.8/24'], allowed_vlans: [] }]),
+  nb: master, owners: [master], ifacesByDevice: new Map([[1, [nbIf(12, 'Vlan10')]]]), ipsByHost
+});
+const k = r.items.map((i) => i.kind).join();
+ok('mask change -> ip_update; unassigned -> ip_assign', k === 'ip_update,ip_assign', r.items);
+ok('IP on another device -> conflict skip', r.skipped.some((s) => s.code === 'ip_conflict' && /OTHER/.test(s.reason)));
+
+// FEX ownership (NX-OS)
+const n9k = { id: 5, name: 'N9K', serial: 'X', site: { id: 7 } };
+const fex101 = { id: 6, name: 'N9K-FEX101', serial: 'S101' };
+r = compareInterfaces({
+  facts: { device: { platform: 'nxos', members: [{ position: 101, serial: 'S101', role: 'fex' }, { position: 102, serial: 'S102', role: 'fex' }] },
+    interfaces: [f('Ethernet101/1/1'), f('Ethernet102/1/1'), f('Ethernet1/1')] },
+  nb: n9k, owners: [n9k, fex101], ifacesByDevice: new Map(), ipsByHost: new Map()
+});
+ok('FEX 101 port -> FEX device, FEX 102 missing -> skipped', r.items.find((i) => i.name === 'Ethernet101/1/1')?.deviceId === 6 && r.skipped.some((s) => /FEX 102/.test(s.reason)) && r.items.find((i) => i.name === 'Ethernet1/1')?.deviceId === 5);
+ok('MTU 1500 vs empty NetBox is not a difference', compareInterfaces({ facts: facts([f('Gi9', { mtu: 1500 })]), nb: { ...master, virtual_chassis: null }, owners: [master], ifacesByDevice: new Map([[1, [nbIf(1, 'Gi9')]]]), ipsByHost: new Map() }).matched === 1);
+ok('nbType by name/speed', nbType({ name: 'TenGigabitEthernet1/1/1', kind: 'physical' }) === '10gbase-x-sfpp' && nbType({ name: 'port1', kind: 'physical', speed_mbps: 1000 }) === '1000base-t' && nbType({ name: 'x', kind: 'lag' }) === 'lag');
+console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
diff --git a/backend/modules/discovery/inventory.compare.js b/backend/modules/discovery/inventory.compare.js
index 01c99a8..3390b36 100644
--- a/backend/modules/discovery/inventory.compare.js
+++ b/backend/modules/discovery/inventory.compare.js
@@ -13,6 +13,8 @@
  * Nothing here writes to NetBox: Phase 1 only reports.
  */
 
+const { compareInterfaces } = require('./interfaces.compare');
+
 const OS_VERSION_FIELDS = ['os_version', 'software_version', 'sw_version', 'firmware_version', 'version'];
 const PLATFORM_TOKENS = { ios: ['ios', 'iosxe'], nxos: ['nxos'], junos: ['junos'], fortios: ['fortios', 'fortigate'] };
 const STATUS_ORDER = ['pending', 'unreachable', 'netbox_error', 'unlinked', 'conflict', 'drift', 'missing', 'match'];
@@ -120,8 +122,10 @@ function compareDevice({ target, job, facts, nb, index, netboxError = null }) {
     osVersionField: osField,
     osVersion: osField ? nb.custom_fields[osField] ?? null : null,
     virtualChassis: vcId ? { id: vcId, name: nb.virtual_chassis.name, members: vcMembers.map((m) => ({ id: m.id, name: m.name, serial: m.serial || '', position: m.vc_position ?? null })) } : null,
-    site: nb.site?.name || null
+    site: nb.site?.name || null,
+    siteRef: nb.site ? { id: nb.site.id, name: nb.site.name, slug: nb.site.slug } : null
   };
+  row.vlans = facts?.vlans || [];
 
   // --- serial
   const nbSerial = (nb.serial || '').trim();
@@ -180,6 +184,21 @@ function compareDevice({ target, job, facts, nb, index, netboxError = null }) {
     }
   }
 
+  // --- Phase 3: interfaces, LAG, VLAN, IPv4 (only when the collector sent interfaces)
+  if ((facts.interfaces || []).length && index.ifacesByDevice) {
+    const fexOwners = (dev.members || []).filter((m) => m.role === 'fex').flatMap((m) => serialOwners(m.serial));
+    const owners = [nb, ...vcMembers.filter((m) => m.id !== nb.id), ...fexOwners.filter((f) => f.id !== nb.id)];
+    const ifc = compareInterfaces({ facts, nb, owners, ifacesByDevice: index.ifacesByDevice, ipsByHost: index.ipsByHost || new Map() });
+    row.interfaces = ifc;
+    const changes = ifc.create + ifc.update + ifc.ips;
+    if (changes) add('interfaces_diff', 'drift', 'interfaces', `${ifc.seen} on device`, null, `${ifc.create} interface(s) to create, ${ifc.update} to update, ${ifc.ips} IP change(s)`);
+    const conflicts = ifc.skipped.filter((x) => x.code === 'ip_conflict');
+    if (conflicts.length) add('ip_conflict', 'conflict', 'ipv4', conflicts.map((x) => x.name).join(', '), null, `${conflicts.length} IP address(es) are on other devices in NetBox: ${conflicts[0].reason}${conflicts.length > 1 ? ' …' : ''}`);
+    const waiting = ifc.skipped.filter((x) => x.code !== 'ip_conflict');
+    if (waiting.length) add('interfaces_waiting', 'info', 'interfaces', null, null, `${waiting.length} interface(s) wait for their stack member / FEX to exist in NetBox`);
+    if (ifc.notSeen) add('interfaces_not_seen', 'info', 'interfaces', null, `${ifc.notSeen}`, `${ifc.notSeen} NetBox interface(s) were not seen on the device (not deleted)`);
+  }
+
   const sev = new Set(issues.map((i) => i.severity));
   const status = sev.has('conflict') ? 'conflict' : sev.has('drift') ? 'drift' : sev.has('missing') ? 'missing' : 'match';
   return { ...row, status };
diff --git a/backend/modules/discovery/inventory.service.js b/backend/modules/discovery/inventory.service.js
index 50b4ede..a30f302 100644
--- a/backend/modules/discovery/inventory.service.js
+++ b/backend/modules/discovery/inventory.service.js
@@ -201,6 +201,54 @@ async function fetchNetboxIndex(deviceIds, serials) {
   return { devices, bySerial, vcMembers };
 }
 
+/** Phase 3 reads: interfaces of every device that may own a collected interface, IPs, site VLAN groups. */
+async function fetchInterfaceIndex(index, items) {
+  const withIfaces = items.filter((i) => i.facts && (i.facts.interfaces || []).length && i.target.netboxDeviceId);
+  if (!withIfaces.length) return;
+  const ownerIds = new Set();
+  const hosts = new Set();
+  const sites = new Map();
+  for (const i of withIfaces) {
+    const nb = index.devices.get(Number(i.target.netboxDeviceId));
+    if (!nb) continue;
+    ownerIds.add(nb.id);
+    if (nb.virtual_chassis) for (const m of index.vcMembers.get(nb.virtual_chassis.id) || []) ownerIds.add(m.id);
+    for (const m of i.facts.device.members || []) {
+      if (m.role === 'fex') for (const d of index.bySerial.get(String(m.serial).toUpperCase()) || []) ownerIds.add(d.id);
+    }
+    if (nb.site?.slug) sites.set(nb.site.id, nb.site);
+    for (const f of i.facts.interfaces) for (const c of f.ipv4 || []) hosts.add(String(c).split('/')[0]);
+  }
+  index.ifacesByDevice = new Map();
+  for (const part of chunks([...ownerIds], 20)) {
+    for (const n of await netboxFetchAll(`/dcim/interfaces/?${qs('device_id', part)}`)) {
+      const id = n.device?.id;
+      if (!index.ifacesByDevice.has(id)) index.ifacesByDevice.set(id, []);
+      index.ifacesByDevice.get(id).push(n);
+    }
+  }
+  index.ipsByHost = new Map();
+  for (const part of chunks([...hosts], NETBOX_BATCH)) {
+    for (const a of await netboxFetchAll(`/ipam/ip-addresses/?${qs('address', part)}`)) {
+      const h = String(a.address).split('/')[0];
+      if (!index.ipsByHost.has(h)) index.ipsByHost.set(h, []);
+      index.ipsByHost.get(h).push(a);
+    }
+  }
+  // decided 2026-12-14: discovered VLANs live in one VLAN group per site, slug "<site-slug>-vlans"
+  index.vlanGroups = new Map();
+  const slugs = [...sites.values()].map((s) => `${s.slug}-vlans`);
+  const groups = [];
+  for (const part of chunks(slugs, NETBOX_BATCH)) groups.push(...(await netboxFetchAll(`/ipam/vlan-groups/?${qs('slug', part)}`)));
+  for (const [siteId, site] of sites) {
+    const g = groups.find((x) => x.slug === `${site.slug}-vlans`);
+    index.vlanGroups.set(siteId, { site, group: g ? { id: g.id, name: g.name, slug: g.slug } : null, vids: [] });
+  }
+  for (const entry of index.vlanGroups.values()) {
+    if (entry.group) entry.vids = (await netboxFetchAll(`/ipam/vlans/?group_id=${entry.group.id}`)).map((v) => v.vid);
+  }
+}
+
 // ------------------------------------------------------------------ report
 function runJobs(runId) {
   return db
@@ -246,6 +294,7 @@ async function buildReport(runId, { refresh = false } = {}) {
     const serials = items.flatMap((i) => (i.facts ? [i.facts.device.serial, ...(i.facts.device.members || []).map((m) => m.serial)] : []));
     try {
       index = await fetchNetboxIndex(ids, serials);
+      await fetchInterfaceIndex(index, items);
     } catch (err) {
       netboxError = `NetBox read failed: ${err.message}`;
     }
@@ -265,8 +314,12 @@ async function buildReport(runId, { refresh = false } = {}) {
     .sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || a.name.localeCompare(b.name));
 
   const osFields = [...new Set(rows.map((r) => r.netbox?.osVersionField).filter(Boolean))];
+  const vlanSites = index.vlanGroups
+    ? Object.fromEntries([...index.vlanGroups].map(([id, v]) => [id, { site: v.site, group: v.group, vids: v.vids }]))
+    : {};
   const report = {
     run: runToPublic(runRow),
+    vlanSites,
     generatedAt: now(),
     netbox: { configured: Boolean(nbCfg.url && nbCfg.token), error: netboxError, osVersionField: osFields[0] || null },
     summary: summarize(rows),
diff --git a/collector/tests/recorded/fortios_ha/cmdb_system_interface.json b/collector/tests/recorded/fortios_ha/cmdb_system_interface.json
new file mode 100644
index 0000000..7351b07
--- /dev/null
+++ b/collector/tests/recorded/fortios_ha/cmdb_system_interface.json
@@ -0,0 +1,9 @@
+{"http_method": "GET", "results": [
+ {"name": "port1", "vdom": "root", "type": "physical", "status": "up", "ip": "203.0.113.10 255.255.255.248", "description": "ISP-A", "macaddr": "e0:23:ff:00:00:01", "mtu-override": "disable", "mtu": 1500},
+ {"name": "port2", "vdom": "root", "type": "physical", "status": "up", "ip": "0.0.0.0 0.0.0.0", "macaddr": "e0:23:ff:00:00:02"},
+ {"name": "port3", "vdom": "root", "type": "physical", "status": "up", "ip": "0.0.0.0 0.0.0.0", "macaddr": "e0:23:ff:00:00:03"},
+ {"name": "port9", "vdom": "root", "type": "physical", "status": "down", "ip": "0.0.0.0 0.0.0.0", "alias": "spare", "macaddr": "e0:23:ff:00:00:09"},
+ {"name": "LAG-IN", "vdom": "root", "type": "aggregate", "status": "up", "ip": "10.0.0.1 255.255.255.0", "member": [{"interface-name": "port2"}, {"interface-name": "port3"}],
+  "secondaryip": [{"id": 1, "ip": "10.0.1.1 255.255.255.0"}], "mtu-override": "enable", "mtu": 9000, "macaddr": "e0:23:ff:00:00:02"},
+ {"name": "VLAN100", "vdom": "DMZ", "type": "vlan", "status": "up", "ip": "172.16.100.1 255.255.255.0", "vlanid": 100, "interface": "LAG-IN", "description": "DMZ servers"}
+], "vdom": "root", "status": "success"}
diff --git a/collector/tests/recorded/fortios_ha/expected_interfaces.json b/collector/tests/recorded/fortios_ha/expected_interfaces.json
new file mode 100644
index 0000000..a741853
--- /dev/null
+++ b/collector/tests/recorded/fortios_ha/expected_interfaces.json
@@ -0,0 +1,8 @@
+{"interfaces": [
+ {"name": "port1", "kind": "physical", "description": "ISP-A", "admin_enabled": true, "mac": "E0:23:FF:00:00:01", "ipv4": ["203.0.113.10/29"]},
+ {"name": "port2", "kind": "physical", "admin_enabled": true, "mac": "E0:23:FF:00:00:02", "lag": "LAG-IN"},
+ {"name": "port3", "kind": "physical", "admin_enabled": true, "mac": "E0:23:FF:00:00:03", "lag": "LAG-IN"},
+ {"name": "port9", "kind": "physical", "description": "spare", "admin_enabled": false, "mac": "E0:23:FF:00:00:09"},
+ {"name": "LAG-IN", "kind": "lag", "admin_enabled": true, "mtu": 9000, "mac": "E0:23:FF:00:00:02", "ipv4": ["10.0.0.1/24", "10.0.1.1/24"]},
+ {"name": "VLAN100", "kind": "virtual", "description": "DMZ servers", "admin_enabled": true, "vrf": "DMZ", "ipv4": ["172.16.100.1/24"]}
+], "vlans": []}
diff --git a/collector/tests/recorded/ios_2960g/expected_interfaces.json b/collector/tests/recorded/ios_2960g/expected_interfaces.json
new file mode 100644
index 0000000..03c36bf
--- /dev/null
+++ b/collector/tests/recorded/ios_2960g/expected_interfaces.json
@@ -0,0 +1,5 @@
+{"interfaces": [
+ {"name": "Vlan1", "kind": "virtual", "admin_enabled": true, "oper_up": true, "mtu": 1500, "speed_mbps": 1000, "mac": "00:1B:D5:11:22:40", "ipv4": ["10.20.2.11/24"]},
+ {"name": "GigabitEthernet0/1", "kind": "physical", "description": "PRINTER-2F", "admin_enabled": true, "oper_up": true, "mtu": 1500, "speed_mbps": 100, "mac": "00:1B:D5:11:22:01", "mode": "access", "access_vlan": 20},
+ {"name": "GigabitEthernet0/24", "kind": "physical", "description": "UPLINK", "admin_enabled": true, "oper_up": true, "mtu": 1500, "speed_mbps": 1000, "mac": "00:1B:D5:11:22:18", "mode": "tagged-all", "native_vlan": 1}
+], "vlans": [{"vid": 1, "name": "default"}, {"vid": 20, "name": "PRINTERS"}]}
diff --git a/collector/tests/recorded/ios_2960g/show_etherchannel_summary.txt b/collector/tests/recorded/ios_2960g/show_etherchannel_summary.txt
new file mode 100644
index 0000000..8726907
--- /dev/null
+++ b/collector/tests/recorded/ios_2960g/show_etherchannel_summary.txt
@@ -0,0 +1,6 @@
+Flags:  D - down        P - bundled in port-channel
+Number of channel-groups in use: 0
+Number of aggregators:           0
+
+Group  Port-channel  Protocol    Ports
+------+-------------+-----------+-----------------------------------------------
diff --git a/collector/tests/recorded/ios_2960g/show_interfaces.txt b/collector/tests/recorded/ios_2960g/show_interfaces.txt
new file mode 100644
index 0000000..71bc801
--- /dev/null
+++ b/collector/tests/recorded/ios_2960g/show_interfaces.txt
@@ -0,0 +1,12 @@
+Vlan1 is up, line protocol is up 
+  Hardware is EtherSVI, address is 001b.d511.2240 (bia 001b.d511.2240)
+  Internet address is 10.20.2.11/24
+  MTU 1500 bytes, BW 1000000 Kbit/sec, DLY 10 usec, 
+GigabitEthernet0/1 is up, line protocol is up (connected) 
+  Hardware is Gigabit Ethernet, address is 001b.d511.2201 (bia 001b.d511.2201)
+  Description: PRINTER-2F
+  MTU 1500 bytes, BW 100000 Kbit/sec, DLY 100 usec, 
+GigabitEthernet0/24 is up, line protocol is up (connected) 
+  Hardware is Gigabit Ethernet, address is 001b.d511.2218 (bia 001b.d511.2218)
+  Description: UPLINK
+  MTU 1500 bytes, BW 1000000 Kbit/sec, DLY 10 usec, 
diff --git a/collector/tests/recorded/ios_2960g/show_interfaces_switchport.txt b/collector/tests/recorded/ios_2960g/show_interfaces_switchport.txt
new file mode 100644
index 0000000..4f5e67f
--- /dev/null
+++ b/collector/tests/recorded/ios_2960g/show_interfaces_switchport.txt
@@ -0,0 +1,15 @@
+Name: Gi0/1
+Switchport: Enabled
+Administrative Mode: static access
+Operational Mode: static access
+Access Mode VLAN: 20 (PRINTERS)
+Trunking Native Mode VLAN: 1 (default)
+Trunking VLANs Enabled: ALL
+
+Name: Gi0/24
+Switchport: Enabled
+Administrative Mode: trunk
+Operational Mode: trunk
+Access Mode VLAN: 1 (default)
+Trunking Native Mode VLAN: 1 (default)
+Trunking VLANs Enabled: ALL
diff --git a/collector/tests/recorded/ios_2960g/show_ip_interface.txt b/collector/tests/recorded/ios_2960g/show_ip_interface.txt
new file mode 100644
index 0000000..ca44290
--- /dev/null
+++ b/collector/tests/recorded/ios_2960g/show_ip_interface.txt
@@ -0,0 +1,6 @@
+Vlan1 is up, line protocol is up
+  Internet address is 10.20.2.11/24
+GigabitEthernet0/1 is up, line protocol is up
+  Internet protocol processing disabled
+GigabitEthernet0/24 is up, line protocol is up
+  Internet protocol processing disabled
diff --git a/collector/tests/recorded/ios_2960g/show_vlan_brief.txt b/collector/tests/recorded/ios_2960g/show_vlan_brief.txt
new file mode 100644
index 0000000..6226290
--- /dev/null
+++ b/collector/tests/recorded/ios_2960g/show_vlan_brief.txt
@@ -0,0 +1,4 @@
+VLAN Name                             Status    Ports
+---- -------------------------------- --------- -------------------------------
+1    default                          active    
+20   PRINTERS                         active    Gi0/1
diff --git a/collector/tests/recorded/ios_3750e_stack/expected_interfaces.json b/collector/tests/recorded/ios_3750e_stack/expected_interfaces.json
new file mode 100644
index 0000000..e44248c
--- /dev/null
+++ b/collector/tests/recorded/ios_3750e_stack/expected_interfaces.json
@@ -0,0 +1,10 @@
+{"interfaces": [
+ {"name": "Vlan10", "kind": "virtual", "description": "USERS", "admin_enabled": true, "oper_up": true, "mtu": 1500, "speed_mbps": 1000, "mac": "00:1E:F7:AA:BB:41", "ipv4": ["10.10.10.2/24", "10.10.11.2/24"]},
+ {"name": "Vlan99", "kind": "virtual", "admin_enabled": false, "oper_up": false, "mtu": 1500, "speed_mbps": 1000, "mac": "00:1E:F7:AA:BB:42", "vrf": "MGMT", "ipv4": ["192.168.99.2/24"]},
+ {"name": "GigabitEthernet1/0/1", "kind": "physical", "description": "PC-ROOM-101", "admin_enabled": true, "oper_up": true, "mtu": 1500, "speed_mbps": 1000, "mac": "00:1E:F7:AA:BB:01", "mode": "access", "access_vlan": 10},
+ {"name": "GigabitEthernet1/0/2", "kind": "physical", "admin_enabled": true, "oper_up": false, "mtu": 1500, "speed_mbps": 10, "mac": "00:1E:F7:AA:BB:02", "mode": "access", "access_vlan": 1},
+ {"name": "GigabitEthernet1/0/49", "kind": "physical", "description": "UPLINK-CORE-A", "admin_enabled": true, "oper_up": true, "mtu": 1500, "speed_mbps": 1000, "mac": "00:1E:F7:AA:BB:31", "lag": "Port-channel1", "mode": "tagged", "native_vlan": 99, "allowed_vlans": [10, 20, 99, 200, 201, 202, 300]},
+ {"name": "GigabitEthernet2/0/49", "kind": "physical", "description": "UPLINK-CORE-B", "admin_enabled": true, "oper_up": true, "mtu": 1500, "speed_mbps": 1000, "mac": "00:1E:F7:AA:CC:31", "lag": "Port-channel1", "mode": "tagged", "native_vlan": 99, "allowed_vlans": [10, 20, 99, 200, 201, 202, 300]},
+ {"name": "Port-channel1", "kind": "lag", "description": "TO-CORE", "admin_enabled": true, "oper_up": true, "mtu": 1500, "speed_mbps": 2000, "mac": "00:1E:F7:AA:BB:31", "mode": "tagged", "native_vlan": 99, "allowed_vlans": [10, 20, 99, 200, 201, 202, 300]}
+],
+ "vlans": [{"vid": 1, "name": "default"}, {"vid": 10, "name": "USERS"}, {"vid": 20, "name": "PRINTERS"}, {"vid": 99, "name": "MGMT"}, {"vid": 200, "name": "CAMERAS"}]}
diff --git a/collector/tests/recorded/ios_3750e_stack/show_etherchannel_summary.txt b/collector/tests/recorded/ios_3750e_stack/show_etherchannel_summary.txt
new file mode 100644
index 0000000..6835559
--- /dev/null
+++ b/collector/tests/recorded/ios_3750e_stack/show_etherchannel_summary.txt
@@ -0,0 +1,11 @@
+Flags:  D - down        P - bundled in port-channel
+        I - stand-alone s - suspended
+        U - in use      f - failed to allocate aggregator
+
+Number of channel-groups in use: 1
+Number of aggregators:           1
+
+Group  Port-channel  Protocol    Ports
+------+-------------+-----------+-----------------------------------------------
+1      Po1(SU)         LACP      Gi1/0/49(P) 
+                                 Gi2/0/49(P) 
diff --git a/collector/tests/recorded/ios_3750e_stack/show_interfaces.txt b/collector/tests/recorded/ios_3750e_stack/show_interfaces.txt
new file mode 100644
index 0000000..a76b156
--- /dev/null
+++ b/collector/tests/recorded/ios_3750e_stack/show_interfaces.txt
@@ -0,0 +1,28 @@
+Vlan10 is up, line protocol is up 
+  Hardware is EtherSVI, address is 001e.f7aa.bb41 (bia 001e.f7aa.bb41)
+  Description: USERS
+  Internet address is 10.10.10.2/24
+  MTU 1500 bytes, BW 1000000 Kbit/sec, DLY 10 usec, 
+     reliability 255/255, txload 1/255, rxload 1/255
+Vlan99 is administratively down, line protocol is down 
+  Hardware is EtherSVI, address is 001e.f7aa.bb42 (bia 001e.f7aa.bb42)
+  MTU 1500 bytes, BW 1000000 Kbit/sec, DLY 10 usec, 
+GigabitEthernet1/0/1 is up, line protocol is up (connected) 
+  Hardware is Gigabit Ethernet, address is 001e.f7aa.bb01 (bia 001e.f7aa.bb01)
+  Description: PC-ROOM-101
+  MTU 1500 bytes, BW 1000000 Kbit/sec, DLY 10 usec, 
+GigabitEthernet1/0/2 is down, line protocol is down (notconnect) 
+  Hardware is Gigabit Ethernet, address is 001e.f7aa.bb02 (bia 001e.f7aa.bb02)
+  MTU 1500 bytes, BW 10000 Kbit/sec, DLY 1000 usec, 
+GigabitEthernet1/0/49 is up, line protocol is up (connected) 
+  Hardware is Gigabit Ethernet, address is 001e.f7aa.bb31 (bia 001e.f7aa.bb31)
+  Description: UPLINK-CORE-A
+  MTU 1500 bytes, BW 1000000 Kbit/sec, DLY 10 usec, 
+GigabitEthernet2/0/49 is up, line protocol is up (connected) 
+  Hardware is Gigabit Ethernet, address is 001e.f7aa.cc31 (bia 001e.f7aa.cc31)
+  Description: UPLINK-CORE-B
+  MTU 1500 bytes, BW 1000000 Kbit/sec, DLY 10 usec, 
+Port-channel1 is up, line protocol is up (connected) 
+  Hardware is EtherChannel, address is 001e.f7aa.bb31 (bia 001e.f7aa.bb31)
+  Description: TO-CORE
+  MTU 1500 bytes, BW 2000000 Kbit/sec, DLY 10 usec, 
diff --git a/collector/tests/recorded/ios_3750e_stack/show_interfaces_switchport.txt b/collector/tests/recorded/ios_3750e_stack/show_interfaces_switchport.txt
new file mode 100644
index 0000000..fff26ba
--- /dev/null
+++ b/collector/tests/recorded/ios_3750e_stack/show_interfaces_switchport.txt
@@ -0,0 +1,48 @@
+Name: Gi1/0/1
+Switchport: Enabled
+Administrative Mode: static access
+Operational Mode: static access
+Administrative Trunking Encapsulation: negotiate
+Negotiation of Trunking: Off
+Access Mode VLAN: 10 (USERS)
+Trunking Native Mode VLAN: 1 (default)
+Voice VLAN: none
+Trunking VLANs Enabled: ALL
+
+Name: Gi1/0/2
+Switchport: Enabled
+Administrative Mode: dynamic auto
+Operational Mode: down
+Access Mode VLAN: 1 (default)
+Trunking Native Mode VLAN: 1 (default)
+Trunking VLANs Enabled: ALL
+
+Name: Gi1/0/49
+Switchport: Enabled
+Administrative Mode: trunk
+Operational Mode: trunk (member of bundle Po1)
+Access Mode VLAN: 1 (default)
+Trunking Native Mode VLAN: 99 (MGMT)
+Trunking VLANs Enabled: 10,20,99,200-202,
+     300
+Pruning VLANs Enabled: 2-1001
+
+Name: Gi2/0/49
+Switchport: Enabled
+Administrative Mode: trunk
+Operational Mode: trunk (member of bundle Po1)
+Access Mode VLAN: 1 (default)
+Trunking Native Mode VLAN: 99 (MGMT)
+Trunking VLANs Enabled: 10,20,99,200-202,
+     300
+Pruning VLANs Enabled: 2-1001
+
+Name: Po1
+Switchport: Enabled
+Administrative Mode: trunk
+Operational Mode: trunk
+Access Mode VLAN: 1 (default)
+Trunking Native Mode VLAN: 99 (MGMT)
+Trunking VLANs Enabled: 10,20,99,200-202,
+     300
+Pruning VLANs Enabled: 2-1001
diff --git a/collector/tests/recorded/ios_3750e_stack/show_ip_interface.txt b/collector/tests/recorded/ios_3750e_stack/show_ip_interface.txt
new file mode 100644
index 0000000..f4bb5a9
--- /dev/null
+++ b/collector/tests/recorded/ios_3750e_stack/show_ip_interface.txt
@@ -0,0 +1,19 @@
+Vlan10 is up, line protocol is up
+  Internet address is 10.10.10.2/24
+  Broadcast address is 255.255.255.255
+  Secondary address 10.10.11.2/24
+  MTU is 1500 bytes
+Vlan99 is administratively down, line protocol is down
+  Internet address is 192.168.99.2/24
+  Broadcast address is 255.255.255.255
+  VPN Routing/Forwarding "MGMT"
+GigabitEthernet1/0/1 is up, line protocol is up
+  Internet protocol processing disabled
+GigabitEthernet1/0/2 is down, line protocol is down
+  Internet protocol processing disabled
+GigabitEthernet1/0/49 is up, line protocol is up
+  Internet protocol processing disabled
+GigabitEthernet2/0/49 is up, line protocol is up
+  Internet protocol processing disabled
+Port-channel1 is up, line protocol is up
+  Internet protocol processing disabled
diff --git a/collector/tests/recorded/ios_3750e_stack/show_vlan_brief.txt b/collector/tests/recorded/ios_3750e_stack/show_vlan_brief.txt
new file mode 100644
index 0000000..de800a3
--- /dev/null
+++ b/collector/tests/recorded/ios_3750e_stack/show_vlan_brief.txt
@@ -0,0 +1,10 @@
+
+VLAN Name                             Status    Ports
+---- -------------------------------- --------- -------------------------------
+1    default                          active    Gi1/0/2
+10   USERS                            active    Gi1/0/1
+20   PRINTERS                         active    
+99   MGMT                             active    
+200  CAMERAS                          active    
+1002 fddi-default                     act/unsup 
+1003 token-ring-default               act/unsup 
diff --git a/collector/tests/recorded/junos_srx_cluster/expected_interfaces.json b/collector/tests/recorded/junos_srx_cluster/expected_interfaces.json
new file mode 100644
index 0000000..6ce943c
--- /dev/null
+++ b/collector/tests/recorded/junos_srx_cluster/expected_interfaces.json
@@ -0,0 +1,10 @@
+{"interfaces": [
+ {"name": "ge-0/0/0", "kind": "physical", "description": "ISP-A", "admin_enabled": true, "oper_up": true, "ipv4": ["203.0.113.2/30"]},
+ {"name": "ge-0/0/1", "kind": "physical", "admin_enabled": true, "oper_up": true, "lag": "reth0"},
+ {"name": "ge-0/0/2", "kind": "physical", "admin_enabled": false, "oper_up": false},
+ {"name": "reth0", "kind": "lag", "description": "INSIDE", "admin_enabled": true, "oper_up": true},
+ {"name": "reth0.100", "kind": "virtual", "description": "SERVERS-GW", "admin_enabled": true, "oper_up": true, "ipv4": ["10.100.0.1/24"]},
+ {"name": "fxp0", "kind": "physical", "admin_enabled": true, "oper_up": true, "ipv4": ["10.255.0.14/24"]},
+ {"name": "lo0", "kind": "virtual", "admin_enabled": true, "oper_up": true},
+ {"name": "ge-7/0/1", "kind": "physical", "admin_enabled": true, "oper_up": true, "lag": "reth0"}
+], "vlans": []}
diff --git a/collector/tests/recorded/junos_srx_cluster/show_interfaces_descriptions_display_json.txt b/collector/tests/recorded/junos_srx_cluster/show_interfaces_descriptions_display_json.txt
new file mode 100644
index 0000000..84dedc4
--- /dev/null
+++ b/collector/tests/recorded/junos_srx_cluster/show_interfaces_descriptions_display_json.txt
@@ -0,0 +1,4 @@
+{"multi-routing-engine-results": [{"multi-routing-engine-item": [{"re-name": [{"data": "node0"}], "interface-information": [{
+ "physical-interface": [{"name": [{"data": "ge-0/0/0"}], "admin-status": [{"data": "up"}], "oper-status": [{"data": "up"}], "description": [{"data": "ISP-A"}]},
+                        {"name": [{"data": "reth0"}], "description": [{"data": "INSIDE"}]}],
+ "logical-interface": [{"name": [{"data": "reth0.100"}], "description": [{"data": "SERVERS-GW"}]}]}]}]}]}
diff --git a/collector/tests/recorded/junos_srx_cluster/show_interfaces_terse_display_json.txt b/collector/tests/recorded/junos_srx_cluster/show_interfaces_terse_display_json.txt
new file mode 100644
index 0000000..d7f19b6
--- /dev/null
+++ b/collector/tests/recorded/junos_srx_cluster/show_interfaces_terse_display_json.txt
@@ -0,0 +1,25 @@
+{"multi-routing-engine-results": [{"multi-routing-engine-item": [
+ {"re-name": [{"data": "node0"}], "interface-information": [{"physical-interface": [
+   {"name": [{"data": "ge-0/0/0"}], "admin-status": [{"data": "up"}], "oper-status": [{"data": "up"}],
+    "logical-interface": [{"name": [{"data": "ge-0/0/0.0"}], "admin-status": [{"data": "up"}], "oper-status": [{"data": "up"}],
+      "address-family": [{"address-family-name": [{"data": "inet"}], "interface-address": [{"ifa-local": [{"data": "203.0.113.2/30"}]}]}]}]},
+   {"name": [{"data": "ge-0/0/1"}], "admin-status": [{"data": "up"}], "oper-status": [{"data": "up"}],
+    "logical-interface": [{"name": [{"data": "ge-0/0/1.0"}], "admin-status": [{"data": "up"}], "oper-status": [{"data": "up"}],
+      "address-family": [{"address-family-name": [{"data": "aenet"}], "ae-bundle-name": [{"data": "reth0.0"}]}]}]},
+   {"name": [{"data": "ge-0/0/2"}], "admin-status": [{"data": "down"}], "oper-status": [{"data": "down"}]},
+   {"name": [{"data": "reth0"}], "admin-status": [{"data": "up"}], "oper-status": [{"data": "up"}],
+    "logical-interface": [
+     {"name": [{"data": "reth0.100"}], "admin-status": [{"data": "up"}], "oper-status": [{"data": "up"}],
+      "address-family": [{"address-family-name": [{"data": "inet"}], "interface-address": [{"ifa-local": [{"data": "10.100.0.1/24"}]}]}]}]},
+   {"name": [{"data": "fxp0"}], "admin-status": [{"data": "up"}], "oper-status": [{"data": "up"}],
+    "logical-interface": [{"name": [{"data": "fxp0.0"}], "address-family": [{"address-family-name": [{"data": "inet"}], "interface-address": [{"ifa-local": [{"data": "10.255.0.14/24"}]}]}]}]},
+   {"name": [{"data": "lo0"}], "admin-status": [{"data": "up"}], "oper-status": [{"data": "up"}],
+    "logical-interface": [{"name": [{"data": "lo0.16384"}], "address-family": [{"address-family-name": [{"data": "inet"}], "interface-address": [{"ifa-local": [{"data": "127.0.0.1"}]}]}]}]},
+   {"name": [{"data": "gr-0/0/0"}], "admin-status": [{"data": "up"}], "oper-status": [{"data": "up"}]},
+   {"name": [{"data": "fab0"}], "admin-status": [{"data": "up"}], "oper-status": [{"data": "up"}]}
+ ]}]},
+ {"re-name": [{"data": "node1"}], "interface-information": [{"physical-interface": [
+   {"name": [{"data": "ge-7/0/1"}], "admin-status": [{"data": "up"}], "oper-status": [{"data": "up"}],
+    "logical-interface": [{"name": [{"data": "ge-7/0/1.0"}], "address-family": [{"address-family-name": [{"data": "aenet"}], "ae-bundle-name": [{"data": "reth0.0"}]}]}]}
+ ]}]}
+]}]}
diff --git a/collector/tests/recorded/nxos_9k_fex/expected_interfaces.json b/collector/tests/recorded/nxos_9k_fex/expected_interfaces.json
new file mode 100644
index 0000000..63592f2
--- /dev/null
+++ b/collector/tests/recorded/nxos_9k_fex/expected_interfaces.json
@@ -0,0 +1,9 @@
+{"interfaces": [
+ {"name": "mgmt0", "kind": "physical", "description": "OOB", "admin_enabled": true, "oper_up": true, "mtu": 1500, "speed_mbps": 1000, "mac": "52:54:00:11:22:33", "vrf": "management", "ipv4": ["10.255.0.13/24"]},
+ {"name": "Ethernet1/1", "kind": "physical", "description": "SERVER-01", "admin_enabled": true, "oper_up": true, "mtu": 9216, "speed_mbps": 10000, "mac": "00:DE:FB:11:22:01", "mode": "access", "access_vlan": 100},
+ {"name": "Ethernet1/49", "kind": "physical", "description": "VPC-PEER", "admin_enabled": true, "oper_up": true, "mtu": 9216, "speed_mbps": 100000, "mac": "00:DE:FB:11:22:49", "mode": "tagged-all", "native_vlan": 1, "lag": "port-channel10"},
+ {"name": "Ethernet101/1/1", "kind": "physical", "admin_enabled": true, "oper_up": false, "mtu": 1500, "speed_mbps": 1000, "mac": "00:DE:FB:11:33:01", "mode": "access", "access_vlan": 100},
+ {"name": "port-channel10", "kind": "lag", "description": "VPC-PEER-LINK", "admin_enabled": true, "oper_up": true, "mtu": 9216, "speed_mbps": 100000, "mac": "00:DE:FB:11:22:49", "mode": "tagged", "native_vlan": 999, "allowed_vlans": [100, 200, 201]},
+ {"name": "Vlan100", "kind": "virtual", "description": "SERVERS", "admin_enabled": true, "oper_up": true, "mtu": 1500, "mac": "00:DE:FB:11:22:FF", "ipv4": ["10.100.0.2/24", "10.100.1.2/24"]}
+],
+ "vlans": [{"vid": 1, "name": "default"}, {"vid": 100, "name": "SERVERS"}, {"vid": 200, "name": "STORAGE"}]}
diff --git a/collector/tests/recorded/nxos_9k_fex/show_interface_json.txt b/collector/tests/recorded/nxos_9k_fex/show_interface_json.txt
new file mode 100644
index 0000000..7cab747
--- /dev/null
+++ b/collector/tests/recorded/nxos_9k_fex/show_interface_json.txt
@@ -0,0 +1,8 @@
+{"TABLE_interface": {"ROW_interface": [
+ {"interface": "mgmt0", "state": "up", "admin_state": "up", "eth_hw_addr": "5254.0011.2233", "eth_mtu": "1500", "eth_bw": "1000000", "desc": "OOB"},
+ {"interface": "Ethernet1/1", "state": "up", "admin_state": "up", "eth_hw_addr": "00de.fb11.2201", "eth_mtu": "9216", "eth_bw": "10000000", "desc": "SERVER-01"},
+ {"interface": "Ethernet1/49", "state": "up", "admin_state": "up", "eth_hw_addr": "00de.fb11.2249", "eth_mtu": "9216", "eth_bw": "100000000", "desc": "VPC-PEER"},
+ {"interface": "Ethernet101/1/1", "state": "down", "admin_state": "up", "eth_hw_addr": "00de.fb11.3301", "eth_mtu": "1500", "eth_bw": "1000000"},
+ {"interface": "port-channel10", "state": "up", "admin_state": "up", "eth_hw_addr": "00de.fb11.2249", "eth_mtu": "9216", "eth_bw": "100000000", "desc": "VPC-PEER-LINK"},
+ {"interface": "Vlan100", "svi_line_proto": "up", "svi_admin_state": "up", "svi_mac": "00de.fb11.22ff", "svi_mtu": "1500", "svi_desc": "SERVERS"}
+]}}
diff --git a/collector/tests/recorded/nxos_9k_fex/show_interface_switchport_json.txt b/collector/tests/recorded/nxos_9k_fex/show_interface_switchport_json.txt
new file mode 100644
index 0000000..9513f9e
--- /dev/null
+++ b/collector/tests/recorded/nxos_9k_fex/show_interface_switchport_json.txt
@@ -0,0 +1,6 @@
+{"TABLE_interface": {"ROW_interface": [
+ {"interface": "Ethernet1/1", "oper_mode": "access", "access_vlan": "100", "native_vlan": "1", "trunk_vlans": "1-4094"},
+ {"interface": "Ethernet1/49", "oper_mode": "trunk", "access_vlan": "1", "native_vlan": "1", "trunk_vlans": "1-4094"},
+ {"interface": "port-channel10", "oper_mode": "trunk", "access_vlan": "1", "native_vlan": "999", "trunk_vlans": "100,200-201"},
+ {"interface": "Ethernet101/1/1", "oper_mode": "access", "access_vlan": "100", "native_vlan": "1", "trunk_vlans": "1-4094"}
+]}}
diff --git a/collector/tests/recorded/nxos_9k_fex/show_ip_interface_vrf_all_json.txt b/collector/tests/recorded/nxos_9k_fex/show_ip_interface_vrf_all_json.txt
new file mode 100644
index 0000000..eb1cd28
--- /dev/null
+++ b/collector/tests/recorded/nxos_9k_fex/show_ip_interface_vrf_all_json.txt
@@ -0,0 +1,6 @@
+{"TABLE_vrf": {"ROW_vrf": [{"vrf-name-out": "management"}, {"vrf-name-out": "default"}]},
+ "TABLE_intf": {"ROW_intf": [
+  {"intf-name": "mgmt0", "proto-state": "up", "prefix": "10.255.0.13", "masklen": "24"},
+  {"intf-name": "Vlan100", "proto-state": "up", "prefix": "10.100.0.2", "masklen": "24",
+   "TABLE_secondary_address": {"ROW_secondary_address": {"prefix1": "10.100.1.2", "masklen1": "24"}}}
+ ]}}
diff --git a/collector/tests/recorded/nxos_9k_fex/show_port-channel_summary_json.txt b/collector/tests/recorded/nxos_9k_fex/show_port-channel_summary_json.txt
new file mode 100644
index 0000000..c351306
--- /dev/null
+++ b/collector/tests/recorded/nxos_9k_fex/show_port-channel_summary_json.txt
@@ -0,0 +1,2 @@
+{"TABLE_channel": {"ROW_channel": {"group": "10", "port-channel": "port-channel10", "layer": "S", "status": "U", "type": "Eth", "prtcl": "LACP",
+  "TABLE_member": {"ROW_member": {"port": "Ethernet1/49", "port-status": "P"}}}}}
diff --git a/collector/tests/recorded/nxos_9k_fex/show_vlan_brief_json.txt b/collector/tests/recorded/nxos_9k_fex/show_vlan_brief_json.txt
new file mode 100644
index 0000000..f26b1bf
--- /dev/null
+++ b/collector/tests/recorded/nxos_9k_fex/show_vlan_brief_json.txt
@@ -0,0 +1,5 @@
+{"TABLE_vlanbriefxbrief": {"ROW_vlanbriefxbrief": [
+ {"vlanshowbr-vlanid": "1", "vlanshowbr-vlanname": "default", "vlanshowbr-vlanstate": "active"},
+ {"vlanshowbr-vlanid": "100", "vlanshowbr-vlanname": "SERVERS", "vlanshowbr-vlanstate": "active"},
+ {"vlanshowbr-vlanid": "200", "vlanshowbr-vlanname": "STORAGE", "vlanshowbr-vlanstate": "active"}
+]}}
diff --git a/collector/tests/test_facts.py b/collector/tests/test_facts.py
index 49154e2..d7239b2 100644
--- a/collector/tests/test_facts.py
+++ b/collector/tests/test_facts.py
@@ -1,6 +1,7 @@
 """Phase 1 inventory through the real drivers + runner, against local fakes."""
 import json
 import os
+import re
 import sys
 import threading
 from http.server import BaseHTTPRequestHandler, HTTPServer
@@ -23,12 +24,24 @@ JUNOS_PREP = {
 }
 
 
+IFACE = {
+    "ios": ("show interfaces", "show interfaces switchport", "show etherchannel summary", "show ip interface", "show vlan brief"),
+    "nxos": ("show interface | json", "show interface switchport | json", "show port-channel summary | json",
+             "show ip interface vrf all | json", "show vlan brief | json"),
+    "junos": ("show interfaces terse | display json", "show interfaces descriptions | display json"),
+}
+
+
 def _cli_outputs(case, commands, suffix=""):
+    """Recorded outputs; Phase 3 interface commands are added from their slug-named files."""
     out = {}
-    for cmd in commands:
-        f = REC / case / (cmd.replace(" ", "_") + ".txt")
-        if f.exists():
-            out[cmd + suffix] = f.read_text().replace("\n", "\r\n")
+    plat = "ios" if case.startswith("ios") else case.split("_")[0]
+    for cmd in (*commands, *IFACE.get(plat, ())):
+        for fname in (cmd.replace(" ", "_") + ".txt", re.sub(r"[^a-z0-9-]+", "_", cmd.lower()).strip("_") + ".txt"):
+            f = REC / case / fname
+            if f.exists():
+                out[cmd + suffix] = f.read_text().replace("\n", "\r\n")
+                break
     return out
 
 
@@ -62,6 +75,10 @@ def test_ios_stack_over_legacy_ssh():
     assert (d["hostname"], d["model"], d["serial"], d["os_version"]) == ("DIST-B1-01", "WS-C3750E-48PD-S", "FDO1234A1BC", "15.0(2)SE11")
     assert [m["serial"] for m in d["members"]] == ["FDO1234A1BC", "FDO1234B2CD"]
     assert out["warnings"] == []
+    # Phase 3: interfaces + VLANs travel in the same facts job
+    by = {i["name"]: i for i in out["interfaces"]}
+    assert by["GigabitEthernet2/0/49"]["lag"] == "Port-channel1" and by["Vlan10"]["ipv4"] == ["10.10.10.2/24", "10.10.11.2/24"]
+    assert [v["vid"] for v in out["vlans"]] == [1, 10, 20, 99, 200]
 
 
 def test_ios_single_switch_rejecting_show_switch():
@@ -85,6 +102,7 @@ def test_nxos_with_fex():
     assert out["device"]["model"] == "N9K-C93180YC-EX"
     assert [m["position"] for m in out["device"]["members"]] == [101, 102, 103]
     assert out["warnings"] == ["ssh: FEX not online: 103"]
+    assert {i["name"] for i in out["interfaces"]} >= {"Ethernet101/1/1", "port-channel10", "Vlan100"}
 
 
 def test_junos_cluster():
@@ -98,6 +116,7 @@ def test_junos_cluster():
     d = out["device"]
     assert (d["hostname"], d["model"], d["serial"]) == ("SRX-EDGE-01", "SRX1500", "DB4419AF0123")
     assert [(m["position"], m["role"]) for m in d["members"]] == [(0, "primary"), (1, "secondary")]
+    assert next(i for i in out["interfaces"] if i["name"] == "reth0.100")["ipv4"] == ["10.100.0.1/24"]
 
 
 class _Forti(BaseHTTPRequestHandler):
@@ -107,7 +126,8 @@ class _Forti(BaseHTTPRequestHandler):
         pass
 
     def do_GET(self):
-        files = {"/api/v2/monitor/system/status": "system_status.json", "/api/v2/monitor/system/ha-peer": "ha_peer.json"}
+        files = {"/api/v2/monitor/system/status": "system_status.json", "/api/v2/monitor/system/ha-peer": "ha_peer.json",
+                 "/api/v2/cmdb/system/interface?vdom=*": "cmdb_system_interface.json"}
         name = files.get(self.path)
         if self.headers.get("Authorization") != "Bearer t0k" or not name:
             self.send_response(401 if name else 404)
@@ -131,6 +151,7 @@ def test_fortigate_ha_over_api():
     d = out["device"]
     assert (d["model"], d["serial"], d["os_version"]) == ("FG-1100F", "FG1K1FTB00000001", "7.2.8")
     assert [m["role"] for m in d["members"]] == ["primary", "secondary"]
+    assert next(i for i in out["interfaces"] if i["name"] == "LAG-IN")["ipv4"] == ["10.0.0.1/24", "10.0.1.1/24"]
 
 
 @pytest.mark.skipif(not os.environ.get("TOPOFORGE_TEST_SNMP"), reason="set TOPOFORGE_TEST_SNMP=host:port:community")
diff --git a/collector/tests/test_interfaces.py b/collector/tests/test_interfaces.py
new file mode 100644
index 0000000..a0204e0
--- /dev/null
+++ b/collector/tests/test_interfaces.py
@@ -0,0 +1,106 @@
+"""Phase 3 interface parsers against recorded outputs (tests/recorded/<case>/expected_interfaces.json)."""
+import json
+import re
+import sys
+from pathlib import Path
+
+import pytest
+
+sys.path.insert(0, str(Path(__file__).parent.parent))
+from topoforge_collector.normalize.schema import Interface  # noqa: E402
+from topoforge_collector.parsers import iface_fortios, iface_ios, iface_junos, iface_nxos, iface_snmp  # noqa: E402
+from topoforge_collector.parsers.common import is_cli_error  # noqa: E402
+from topoforge_collector.parsers.iface_common import cidr, mac_norm, merge_interfaces, vlan_list  # noqa: E402
+
+REC = Path(__file__).parent / "recorded"
+CLI = {"ios": iface_ios, "iosxe": iface_ios, "nxos": iface_nxos, "junos": iface_junos}
+
+
+def slug(cmd: str) -> str:
+    return re.sub(r"[^a-z0-9-]+", "_", cmd.lower()).strip("_") + ".txt"
+
+
+def outputs(case: Path, module) -> dict:
+    out = {}
+    for cmd in module.COMMANDS:
+        f = case / slug(cmd)
+        if f.exists():
+            t = f.read_text()
+            out[cmd] = "" if is_cli_error(t) else t
+    return out
+
+
+def compact(i: Interface) -> dict:
+    return {k: v for k, v in i.model_dump().items() if v not in (None, [])}
+
+
+CASES = [p.parent for p in sorted(REC.glob("*/expected_interfaces.json"))]
+
+
+@pytest.mark.parametrize("case", CASES, ids=[c.name for c in CASES])
+def test_recorded_interfaces(case):
+    want = json.loads((case / "expected_interfaces.json").read_text())
+    if case.name.startswith("fortios"):
+        ifaces, vlans, _ = iface_fortios.build_interfaces(json.loads((case / "cmdb_system_interface.json").read_text()))
+    else:
+        module = CLI[case.name.split("_")[0]]
+        ifaces, vlans, warnings = module.build_interfaces(outputs(case, module))
+        assert warnings == []
+    assert [compact(i) for i in ifaces] == want["interfaces"]
+    assert [v.model_dump() for v in vlans] == want["vlans"]
+
+
+def test_helpers():
+    assert mac_norm("001e.f7aa.bb41") == "00:1E:F7:AA:BB:41"
+    assert mac_norm("0x001ef7aabb41") == "00:1E:F7:AA:BB:41"
+    assert mac_norm("00 1E F7 AA BB 41") == "00:1E:F7:AA:BB:41"
+    assert mac_norm("0000.0000.0000") is None and mac_norm("") is None
+    assert vlan_list("10,20-22") == ([10, 20, 21, 22], False)
+    assert vlan_list("ALL") == ([], True) and vlan_list("1-4094") == ([], True)
+    assert vlan_list("none") == ([], False)
+    assert cidr("10.0.0.1", "255.255.255.0") == "10.0.0.1/24" and cidr("0.0.0.0", "0.0.0.0") is None and cidr("x", "24") is None
+
+
+def test_ios_without_switchport_and_lag_still_works():
+    case = REC / "ios_3750e_stack"
+    out = outputs(case, iface_ios)
+    out["show interfaces switchport"] = ""
+    out["show etherchannel summary"] = ""
+    ifaces, _, _ = iface_ios.build_interfaces(out)
+    gi = next(i for i in ifaces if i.name == "GigabitEthernet1/0/49")
+    assert gi.mode is None and gi.lag is None and gi.description == "UPLINK-CORE-A"
+
+
+def test_ios_empty_show_interfaces_warns():
+    assert iface_ios.build_interfaces({})[2] == ["show interfaces returned no interfaces"]
+
+
+def test_nxos_single_row_objects():
+    # NX-OS returns an object, not a list, for one row
+    doc = '{"TABLE_interface": {"ROW_interface": {"interface": "Ethernet1/1", "state": "up", "admin_state": "up"}}}'
+    ifaces, _, _ = iface_nxos.build_interfaces({"show interface | json": doc})
+    assert [i.name for i in ifaces] == ["Ethernet1/1"]
+    assert iface_nxos.build_interfaces({"show interface | json": "% Invalid command"})[2]
+
+
+def test_snmp_interfaces_and_merge():
+    IF, IFX, IPAD, LAG = iface_snmp.IF, iface_snmp.IFX, iface_snmp.IPAD, iface_snmp.LAG
+    vb = {
+        f"{IF}.2.1": "GigabitEthernet1/0/1", f"{IF}.3.1": "6", f"{IF}.4.1": "1500", f"{IF}.6.1": "0x001ef7aabb01", f"{IF}.7.1": "1", f"{IF}.8.1": "1",
+        f"{IFX}.1.1": "Gi1/0/1", f"{IFX}.15.1": "1000", f"{IFX}.18.1": "PC",
+        f"{IF}.2.2": "Port-channel1", f"{IF}.3.2": "161", f"{IFX}.1.2": "Po1", f"{IF}.7.2": "1",
+        f"{IF}.2.3": "Vlan10", f"{IF}.3.3": "53", f"{IFX}.1.3": "Vl10",
+        f"{IF}.2.4": "Null0", f"{IF}.3.4": "1",
+        f"{IPAD}.2.10.10.10.2": "3", f"{IPAD}.3.10.10.10.2": "255.255.255.0",
+        f"{LAG}.1": "2",
+    }
+    ifaces = iface_snmp.build_interfaces(vb, "ios")
+    by = {i.name: i for i in ifaces}
+    assert set(by) == {"GigabitEthernet1/0/1", "Port-channel1", "Vlan10"}
+    assert by["GigabitEthernet1/0/1"].lag == "Port-channel1" and by["GigabitEthernet1/0/1"].mac == "00:1E:F7:AA:BB:01"
+    assert by["Port-channel1"].kind == "lag" and by["Vlan10"].ipv4 == ["10.10.10.2/24"]
+    # merge: CLI list wins, SNMP fills MAC/speed only on known names, never adds interfaces
+    cli = [Interface(name="GigabitEthernet1/0/1", description="FROM-CLI")]
+    merged = merge_interfaces(cli, ifaces)
+    assert len(merged) == 1 and merged[0].description == "FROM-CLI" and merged[0].speed_mbps == 1000
+    assert merge_interfaces([], ifaces) == ifaces
diff --git a/collector/topoforge_collector/__init__.py b/collector/topoforge_collector/__init__.py
index 7a1be10..87724c2 100644
--- a/collector/topoforge_collector/__init__.py
+++ b/collector/topoforge_collector/__init__.py
@@ -1,2 +1,2 @@
 """TopoForge device collector."""
-__version__ = "0.2.0"
+__version__ = "0.3.0"
diff --git a/collector/topoforge_collector/drivers/base.py b/collector/topoforge_collector/drivers/base.py
index dd5e3b9..a1a232f 100644
--- a/collector/topoforge_collector/drivers/base.py
+++ b/collector/topoforge_collector/drivers/base.py
@@ -44,6 +44,8 @@ class ProbeResult:
     transport: str  # snmp | ssh | api
     driver: str
     warnings: list[str] = field(default_factory=list)
+    interfaces: list = field(default_factory=list)  # Phase 3: list[Interface]
+    vlans: list = field(default_factory=list)  # Phase 3: list[Vlan]
 
 
 class Driver(ABC):
diff --git a/collector/topoforge_collector/drivers/fortigate.py b/collector/topoforge_collector/drivers/fortigate.py
index 6a6ddb7..6024e8c 100644
--- a/collector/topoforge_collector/drivers/fortigate.py
+++ b/collector/topoforge_collector/drivers/fortigate.py
@@ -9,7 +9,7 @@ import requests
 import urllib3
 
 from ..normalize.schema import DeviceFacts
-from ..parsers import fortios
+from ..parsers import fortios, iface_fortios
 from .base import Driver, DriverError, ProbeResult
 
 
@@ -67,4 +67,11 @@ class FortiGateDriver(Driver):
             ha = None
             warnings.append(f"ha-peer: {e}")
         device, parse_warnings = fortios.build_facts(status, ha)
-        return ProbeResult(device=device, transport="api", driver=self.name, warnings=warnings + parse_warnings)
+        interfaces, vlans = [], []
+        try:
+            interfaces, vlans, if_w = iface_fortios.build_interfaces(self._get("/api/v2/cmdb/system/interface?vdom=*"))
+            warnings += if_w
+        except DriverError as e:
+            warnings.append(f"interfaces: {e}")
+        return ProbeResult(device=device, transport="api", driver=self.name, warnings=warnings + parse_warnings,
+                           interfaces=interfaces, vlans=vlans)
diff --git a/collector/topoforge_collector/drivers/snmp.py b/collector/topoforge_collector/drivers/snmp.py
index e45b9e0..0fa706e 100644
--- a/collector/topoforge_collector/drivers/snmp.py
+++ b/collector/topoforge_collector/drivers/snmp.py
@@ -33,7 +33,7 @@ from pysnmp.hlapi.v3arch.asyncio import (
 )
 
 from ..normalize.schema import DeviceFacts
-from ..parsers import entity_mib
+from ..parsers import entity_mib, iface_snmp
 from .base import Driver, DriverError, ProbeResult
 
 WALK_MAX_ROWS = 5000  # per column; a Nexus with many FEX has a few thousand entities
@@ -209,4 +209,9 @@ class SnmpDriver(Driver):
                 data[k] = v
             elif v not in (None, "", []) and not data.get(k):
                 data[k] = v
-        return ProbeResult(device=DeviceFacts(**data), transport="snmp", driver=self.name, warnings=warnings)
+        interfaces = []
+        try:
+            interfaces = iface_snmp.build_interfaces(self.walk(iface_snmp.ROOTS), data.get("platform"))
+        except DriverError as e:
+            warnings.append(f"IF-MIB: {e}")
+        return ProbeResult(device=DeviceFacts(**data), transport="snmp", driver=self.name, warnings=warnings, interfaces=interfaces)
diff --git a/collector/topoforge_collector/drivers/ssh_cli.py b/collector/topoforge_collector/drivers/ssh_cli.py
index 88e540c..13cadc3 100644
--- a/collector/topoforge_collector/drivers/ssh_cli.py
+++ b/collector/topoforge_collector/drivers/ssh_cli.py
@@ -11,11 +11,12 @@ from netmiko import ConnectHandler
 from netmiko.exceptions import NetmikoAuthenticationException, NetmikoTimeoutException
 
 from ..normalize.schema import DeviceFacts
-from ..parsers import cisco_ios, cisco_nxos, junos
+from ..parsers import cisco_ios, cisco_nxos, iface_ios, iface_junos, iface_nxos, junos
 from ..parsers.common import is_cli_error
 from .base import Driver, DriverError, ProbeResult
 
 PARSERS = {"ios": cisco_ios, "nxos": cisco_nxos, "junos": junos}
+IFACE_PARSERS = {"ios": iface_ios, "nxos": iface_nxos, "junos": iface_junos}  # Phase 3
 # Commands whose rejection is expected on some models (no stack / no FEX / no cluster)
 OPTIONAL = {"show switch", "show fex", "show chassis cluster status"}
 
@@ -98,17 +99,21 @@ class SshCliDriver(Driver):
         conn = self._connect()
         outputs: dict[str, str] = {}
         warnings: list[str] = []
+        ifp = IFACE_PARSERS[self.platform]
+        optional = OPTIONAL | set(ifp.OPTIONAL)
         try:
             prompt = conn.find_prompt()
-            for cmd in parser.COMMANDS:
+            for cmd in (*parser.COMMANDS, *ifp.COMMANDS):
                 full = f"{cmd} | no-more" if self.platform == "junos" else cmd
+                # interface tables of a big stack or Nexus with FEX can take a while
+                budget = max(30, self.timeout * 2) if cmd in parser.COMMANDS else max(120, self.timeout * 4)
                 try:
-                    out = conn.send_command(full, read_timeout=max(30, self.timeout * 2), strip_command=True, strip_prompt=True)
+                    out = conn.send_command(full, read_timeout=budget, strip_command=True, strip_prompt=True)
                 except Exception as e:  # noqa: BLE001 - one slow command must not lose the others
                     warnings.append(f"{cmd}: {type(e).__name__}")
                     continue
                 if is_cli_error(out):
-                    if cmd not in OPTIONAL:
+                    if cmd not in optional:
                         warnings.append(f"{cmd}: rejected by device")
                     outputs[cmd] = ""
                 else:
@@ -123,4 +128,9 @@ class SshCliDriver(Driver):
         device, parse_warnings = parser.build_facts(outputs)
         if not device.hostname:
             device = device.model_copy(update={"hostname": hostname_from_prompt(prompt, self.platform)})
-        return ProbeResult(device=device, transport="ssh", driver=self.name, warnings=warnings + parse_warnings)
+        try:
+            interfaces, vlans, if_warnings = ifp.build_interfaces(outputs)
+        except Exception as e:  # noqa: BLE001 - a parser bug must not lose the inventory
+            interfaces, vlans, if_warnings = [], [], [f"interface parser failed: {type(e).__name__}: {e}"]
+        return ProbeResult(device=device, transport="ssh", driver=self.name, warnings=warnings + parse_warnings + if_warnings,
+                           interfaces=interfaces, vlans=vlans)
diff --git a/collector/topoforge_collector/normalize/schema.py b/collector/topoforge_collector/normalize/schema.py
index 4c56255..d34ff74 100644
--- a/collector/topoforge_collector/normalize/schema.py
+++ b/collector/topoforge_collector/normalize/schema.py
@@ -6,7 +6,7 @@ Changing a field here without regenerating the schema makes tests/test_schema.py
 
 Phase 0 fills: target, device.hostname (+ whatever the probe sees cheaply).
 Phase 1 fills: device.* and members (stack / HA / chassis cluster).
-Phase 3 fills: interfaces.  Phase 4 fills: neighbors.
+Phase 3 fills: interfaces and vlans.  Phase 4 fills: neighbors.
 """
 from __future__ import annotations
 
@@ -67,6 +67,13 @@ class Interface(_Strict):
     ipv6: list[str] = Field(default_factory=list)
 
 
+class Vlan(_Strict):
+    """A VLAN defined on the device (Phase 3). Names come from `show vlan` where available."""
+
+    vid: int = Field(ge=1, le=4094)
+    name: Optional[str] = None
+
+
 class Neighbor(_Strict):
     protocol: Literal["lldp", "cdp"]
     local_if: str
@@ -87,6 +94,7 @@ class Facts(_Strict):
     duration_ms: int = Field(ge=0)
     device: DeviceFacts
     interfaces: list[Interface] = Field(default_factory=list)
+    vlans: list[Vlan] = Field(default_factory=list)
     neighbors: list[Neighbor] = Field(default_factory=list)
     warnings: list[str] = Field(default_factory=list)
 
diff --git a/collector/topoforge_collector/parsers/iface_common.py b/collector/topoforge_collector/parsers/iface_common.py
new file mode 100644
index 0000000..f8a5f45
--- /dev/null
+++ b/collector/topoforge_collector/parsers/iface_common.py
@@ -0,0 +1,75 @@
+"""Helpers shared by the Phase 3 interface parsers."""
+from __future__ import annotations
+
+import ipaddress
+import re
+
+from ..normalize.ifname import canonical, kind_of
+from ..normalize.schema import Interface
+
+
+def mac_norm(value) -> str | None:
+    """'0011.2233.4455' | '00:11:22:33:44:55' | '0x001122334455' | '00 11 22 ...' -> 'AA:BB:CC:DD:EE:FF'."""
+    if value is None:
+        return None
+    s = str(value).strip()
+    if s.lower().startswith("0x"):
+        s = s[2:]
+    hexs = re.sub(r"[^0-9a-fA-F]", "", s)
+    if len(hexs) != 12 or hexs == "000000000000":
+        return None
+    return ":".join(hexs[i : i + 2] for i in range(0, 12, 2)).upper()
+
+
+def vlan_list(text: str | None, limit: int = 4094) -> tuple[list[int], bool]:
+    """'1-3,10,20-22' -> ([1,2,3,10,20,21,22], all?)  'ALL' / '1-4094' -> ([], True)."""
+    t = (text or "").strip().lower().replace(" ", "")
+    if not t or t in ("none",):
+        return [], False
+    if t in ("all", "1-4094", "1-4095", "1-4093"):
+        return [], True
+    out: set[int] = set()
+    for part in t.split(","):
+        m = re.fullmatch(r"(\d+)(?:-(\d+))?", part)
+        if not m:
+            continue
+        a, b = int(m.group(1)), int(m.group(2) or m.group(1))
+        for v in range(a, min(b, limit) + 1):
+            if 1 <= v <= 4094:
+                out.add(v)
+    return sorted(out), False
+
+
+def cidr(address: str, mask_or_len) -> str | None:
+    """('10.0.0.1', '255.255.255.0' | '24' | 24) -> '10.0.0.1/24'."""
+    try:
+        ml = str(mask_or_len).strip()
+        if "." in ml:
+            ml = str(ipaddress.IPv4Network(f"0.0.0.0/{ml}").prefixlen)
+        iface = ipaddress.ip_interface(f"{address.strip()}/{ml}")
+        return str(iface) if not iface.ip.is_unspecified else None
+    except (ValueError, AttributeError):
+        return None
+
+
+def new_iface(name: str, platform: str, **kw) -> Interface:
+    canon = canonical(name, platform)
+    return Interface(name=canon, kind=kw.pop("kind", None) or kind_of(canon), **kw)
+
+
+def merge_interfaces(primary: list[Interface], extra: list[Interface]) -> list[Interface]:
+    """Primary list is authoritative; extra (SNMP) only fills empty fields of the same names."""
+    if not primary:
+        return extra
+    by = {i.name.lower(): i for i in extra}
+    out = []
+    for i in primary:
+        e = by.get(i.name.lower())
+        if e:
+            data = i.model_dump()
+            for k, v in e.model_dump().items():
+                if data.get(k) in (None, "", []) and v not in (None, "", []):
+                    data[k] = v
+            i = Interface(**data)
+        out.append(i)
+    return out
diff --git a/collector/topoforge_collector/parsers/iface_fortios.py b/collector/topoforge_collector/parsers/iface_fortios.py
new file mode 100644
index 0000000..7d1dc14
--- /dev/null
+++ b/collector/topoforge_collector/parsers/iface_fortios.py
@@ -0,0 +1,47 @@
+"""FortiGate interfaces from the REST API (Phase 3).
+
+GET /api/v2/cmdb/system/interface   name, type, status, ip, secondary IPs, members, vlanid, parent,
+                                    description/alias, MTU, MAC, VDOM
+FortiOS uses 'status' for the admin state; link state is not in cmdb and is left empty.
+"""
+from __future__ import annotations
+
+from ..normalize.schema import Interface, Vlan
+from .iface_common import cidr, mac_norm, new_iface
+
+KIND = {"physical": "physical", "aggregate": "lag", "redundant": "lag", "vlan": "virtual", "loopback": "virtual", "tunnel": "virtual",
+        "vap-switch": "virtual", "hard-switch": "virtual", "switch": "virtual", "emac-vlan": "virtual", "ssl": "virtual"}
+
+
+def _ip(text) -> str | None:
+    parts = str(text or "").split()
+    return cidr(parts[0], parts[1]) if len(parts) == 2 else None
+
+
+def build_interfaces(cmdb: dict) -> tuple[list[Interface], list[Vlan], list[str]]:
+    rows = cmdb.get("results") or []
+    lag_of = {}
+    for r in rows:
+        if r.get("type") in ("aggregate", "redundant"):
+            for m in r.get("member", []) or []:
+                if m.get("interface-name"):
+                    lag_of[m["interface-name"]] = r["name"]
+    out = []
+    for r in rows:
+        name = r.get("name")
+        if not name:
+            continue
+        ips = [_ip(r.get("ip"))] + [_ip(s.get("ip")) for s in r.get("secondaryip", []) or []]
+        mtu = r.get("mtu") if r.get("mtu-override") == "enable" else None
+        d = {
+            "kind": KIND.get(r.get("type"), "other"),
+            "description": r.get("description") or r.get("alias") or None,
+            "admin_enabled": None if r.get("status") is None else r.get("status") == "up",
+            "mac": mac_norm(r.get("macaddr")),
+            "mtu": int(mtu) if mtu else None,
+            "lag": lag_of.get(name),
+            "vrf": None if r.get("vdom") in (None, "root") else r.get("vdom"),
+            "ipv4": [i for i in ips if i],
+        }
+        out.append(new_iface(name, "fortios", **{k: v for k, v in d.items() if v not in (None, [])}))
+    return out, [], []
diff --git a/collector/topoforge_collector/parsers/iface_ios.py b/collector/topoforge_collector/parsers/iface_ios.py
new file mode 100644
index 0000000..cdf6334
--- /dev/null
+++ b/collector/topoforge_collector/parsers/iface_ios.py
@@ -0,0 +1,145 @@
+"""Cisco IOS / IOS-XE interfaces, LAGs, switchport VLANs, IPv4 and VRF (Phase 3).
+
+Commands (read-only):
+  show interfaces             name, admin/oper state, description, MAC, MTU, bandwidth
+  show interfaces switchport  access / trunk, access VLAN, native VLAN, allowed VLANs
+  show etherchannel summary   Port-channel members
+  show ip interface           IPv4 addresses (primary + secondary) and VRF
+  show vlan brief             VLAN IDs and names
+"""
+from __future__ import annotations
+
+import re
+
+from ..normalize.ifname import canonical
+from ..normalize.schema import Interface, Vlan
+from .common import is_cli_error
+from .iface_common import cidr, mac_norm, merge_interfaces, new_iface, vlan_list
+
+COMMANDS = ("show interfaces", "show interfaces switchport", "show etherchannel summary", "show ip interface", "show vlan brief")
+OPTIONAL = {"show interfaces switchport", "show etherchannel summary", "show vlan brief"}
+P = "ios"
+_HEAD = re.compile(r"^(\S+) is (administratively down|up|down|deleted)(?:\s*\([^)]*\))?, line protocol is (\w+)", re.M)
+
+
+def _blocks(text: str):
+    """Split per-interface blocks of `show interfaces` / `show ip interface`."""
+    heads = list(_HEAD.finditer(text or ""))
+    for n, h in enumerate(heads):
+        end = heads[n + 1].start() if n + 1 < len(heads) else len(text)
+        yield h, text[h.end() : end]
+
+
+def parse_interfaces(text: str) -> dict[str, dict]:
+    out = {}
+    for h, body in _blocks(text):
+        if h.group(2) == "deleted":
+            continue
+        d = {"admin_enabled": h.group(2) != "administratively down", "oper_up": h.group(3) == "up"}
+        m = re.search(r"^\s*Description:\s*(.*?)\s*$", body, re.M)
+        if m:
+            d["description"] = m.group(1)
+        m = re.search(r"address is ([0-9a-fA-F.:]+)", body)
+        if m:
+            d["mac"] = mac_norm(m.group(1))
+        m = re.search(r"MTU (\d+) bytes", body)
+        if m:
+            d["mtu"] = int(m.group(1))
+        m = re.search(r"BW (\d+) Kbit", body)
+        if m:
+            d["speed_mbps"] = int(m.group(1)) // 1000 or None
+        out[canonical(h.group(1), P)] = d
+    return out
+
+
+def parse_ip_interface(text: str) -> dict[str, dict]:
+    out = {}
+    for h, body in _blocks(text):
+        ips = [cidr(*a.split("/")) for a in re.findall(r"Internet address is (\d+\.\d+\.\d+\.\d+/\d+)", body)]
+        ips += [cidr(*a.split("/")) for a in re.findall(r"Secondary address (\d+\.\d+\.\d+\.\d+/\d+)", body)]
+        m = re.search(r'VPN Routing/Forwarding "([^"]+)"', body)
+        d = {"ipv4": [i for i in ips if i]}
+        if m:
+            d["vrf"] = m.group(1)
+        out[canonical(h.group(1), P)] = d
+    return out
+
+
+def parse_switchport(text: str) -> dict[str, dict]:
+    if is_cli_error(text):
+        return {}
+    out = {}
+    for block in re.split(r"^Name:\s*", text or "", flags=re.M)[1:]:
+        name = canonical(block.split()[0], P)
+        def field(label):
+            m = re.search(rf"^{label}:\s*(.*?)\s*$", block, re.M)
+            return m.group(1) if m else ""
+        if field("Switchport").lower() == "disabled":
+            continue
+        admin, oper = field("Administrative Mode").lower(), field("Operational Mode").lower()
+        d: dict = {}
+        acc = re.match(r"(\d+)", field("Access Mode VLAN"))
+        nat = re.match(r"(\d+)", field("Trunking Native Mode VLAN"))
+        # allowed list may wrap onto following lines that start with digits
+        m = re.search(r"^Trunking VLANs Enabled:\s*(.*?)(?=^\S[^\n]*:)", block + "\nEnd:", re.M | re.S)
+        allowed, is_all = vlan_list(re.sub(r"\s+", "", m.group(1)) if m else "")
+        if "trunk" in oper or ("trunk" in admin and "access" not in oper):
+            d["mode"] = "tagged-all" if is_all else "tagged"
+            d["native_vlan"] = int(nat.group(1)) if nat else None
+            d["allowed_vlans"] = [] if is_all else allowed
+        else:
+            d["mode"] = "access"
+            d["access_vlan"] = int(acc.group(1)) if acc else None
+        out[name] = d
+    return out
+
+
+def parse_etherchannel(text: str) -> dict[str, str]:
+    """`show etherchannel summary` -> {member: Port-channel}. Members may wrap onto indented lines."""
+    if is_cli_error(text):
+        return {}
+    out: dict[str, str] = {}
+    current = None
+    for line in (text or "").splitlines():
+        m = re.match(r"^\s*\d+\s+(Po\d+)\([A-Za-z]+\)\s+\S+\s*(.*)$", line)
+        if m:
+            current, rest = canonical(m.group(1), P), m.group(2)
+        elif current and line[:1].isspace() and "(" in line:
+            rest = line
+        else:
+            current = None
+            continue
+        for mem in re.findall(r"([A-Za-z][\w/.-]*\d)\([A-Za-z]+\)", rest):
+            out[canonical(mem, P)] = current
+    return out
+
+
+def parse_vlan_brief(text: str) -> list[Vlan]:
+    if is_cli_error(text):
+        return []
+    out = []
+    for vid, name in re.findall(r"^(\d{1,4})\s+(\S+)\s+(?:active|act/lshut|act/unsup|suspended|sus/lshut)", text or "", re.M):
+        v = int(vid)
+        if 1 <= v <= 4094 and not (1002 <= v <= 1005):
+            out.append(Vlan(vid=v, name=name))
+    return out
+
+
+def build_interfaces(outputs: dict[str, str]) -> tuple[list[Interface], list[Vlan], list[str]]:
+    base = parse_interfaces(outputs.get("show interfaces", ""))
+    ip = parse_ip_interface(outputs.get("show ip interface", ""))
+    sw = parse_switchport(outputs.get("show interfaces switchport", ""))
+    lag = parse_etherchannel(outputs.get("show etherchannel summary", ""))
+    warnings = []
+    if not base:
+        warnings.append("show interfaces returned no interfaces")
+    ifaces = []
+    for name, d in base.items():
+        data = {**d, **ip.get(name, {}), **sw.get(name, {})}
+        if name in lag:
+            data["lag"] = lag[name]
+        ifaces.append(new_iface(name, P, **{k: v for k, v in data.items() if v is not None}))
+    return ifaces, parse_vlan_brief(outputs.get("show vlan brief", "")), warnings
+
+
+__all__ = ["COMMANDS", "OPTIONAL", "build_interfaces", "merge_interfaces"]
diff --git a/collector/topoforge_collector/parsers/iface_junos.py b/collector/topoforge_collector/parsers/iface_junos.py
new file mode 100644
index 0000000..20c861e
--- /dev/null
+++ b/collector/topoforge_collector/parsers/iface_junos.py
@@ -0,0 +1,98 @@
+"""Juniper Junos interfaces from `| display json` (Phase 3).
+
+  show interfaces terse | display json         admin/oper, logical units, IPv4, ae membership
+  show interfaces descriptions | display json  descriptions
+Chassis clusters wrap the output per node; find() walks any nesting.
+MAC, MTU and speed are not in terse: SNMP fills them when an SNMP credential is assigned.
+Only physical ports, ae bundles and logical units that carry an address are reported
+(unit .0 of a plain L2/L3 port is folded into its physical port).
+"""
+from __future__ import annotations
+
+import json
+
+from ..normalize.schema import Interface, Vlan
+from .iface_common import new_iface
+
+COMMANDS = ("show interfaces terse | display json", "show interfaces descriptions | display json")
+OPTIONAL = {"show interfaces descriptions | display json"}
+P = "junos"
+_SKIP = ("bme", "cbp", "dsc", "esi", "fti", "gre", "ipip", "jsrv", "lsi", "mtun", "pimd", "pime", "pp0", "ppd", "ppe",
+         "rbeb", "tap", "vtep", "fxp1", "fab", "swfab", ".local.", "em", "gr-", "ip-", "lt-", "mt-", "pd-", "pe-", "sp-", "ut-", "vt-", "pfe-", "pfh-")
+
+
+def load(text: str):
+    t = (text or "").strip()
+    i = t.find("{")
+    try:
+        return json.loads(t[i:]) if i >= 0 else {}
+    except ValueError:
+        return {}
+
+
+def find(obj, key):
+    """All values of `key` anywhere in obj (Junos JSON nests everything in lists)."""
+    if isinstance(obj, dict):
+        for k, v in obj.items():
+            if k == key:
+                yield from v if isinstance(v, list) else [v]
+            else:
+                yield from find(v, key)
+    elif isinstance(obj, list):
+        for x in obj:
+            yield from find(x, key)
+
+
+def val(node, key):
+    v = (node or {}).get(key)
+    if isinstance(v, list) and v and isinstance(v[0], dict):
+        return v[0].get("data")
+    return None
+
+
+def build_interfaces(outputs: dict[str, str]) -> tuple[list[Interface], list[Vlan], list[str]]:
+    warnings: list[str] = []
+    doc = load(outputs.get("show interfaces terse | display json", ""))
+    desc = {}
+    for node in find(load(outputs.get("show interfaces descriptions | display json", "")), "physical-interface"):
+        if val(node, "name"):
+            desc[val(node, "name")] = val(node, "description")
+    for node in find(load(outputs.get("show interfaces descriptions | display json", "")), "logical-interface"):
+        if val(node, "name"):
+            desc[val(node, "name")] = val(node, "description")
+
+    ifaces: dict[str, dict] = {}
+    for phys in find(doc, "physical-interface"):
+        name = val(phys, "name")
+        if not name or name.startswith(_SKIP) or any(s in name for s in (".local.",)):
+            continue
+        d = {"admin_enabled": val(phys, "admin-status") == "up", "oper_up": val(phys, "oper-status") == "up", "description": desc.get(name)}
+        ifaces.setdefault(name, {}).update({k: v for k, v in d.items() if v is not None})
+        for log in phys.get("logical-interface", []) or []:
+            lname = val(log, "name")
+            if not lname:
+                continue
+            addrs, lag = [], None
+            for fam in log.get("address-family", []) or []:
+                fname = val(fam, "address-family-name")
+                if fname == "aenet":
+                    lag = (val(fam, "ae-bundle-name") or "").split(".")[0] or None
+                if fname == "inet":
+                    for a in fam.get("interface-address", []) or []:
+                        local = val(a, "ifa-local")
+                        if local and "/" in local:
+                            addrs.append(local)
+            if lag:
+                ifaces[name]["lag"] = lag
+            unit = lname.split(".", 1)[1] if "." in lname else "0"
+            if unit == "0" and not name.startswith(("irb", "lo0", "vlan")):
+                if addrs:
+                    ifaces[name].setdefault("ipv4", []).extend(addrs)
+                continue
+            if addrs or desc.get(lname) or name.startswith(("irb", "reth")):
+                ld = {"admin_enabled": val(log, "admin-status") == "up", "oper_up": val(log, "oper-status") == "up", "description": desc.get(lname), "ipv4": addrs}
+                ifaces[lname] = {k: v for k, v in ld.items() if v not in (None, [])}
+    if not ifaces:
+        warnings.append("show interfaces terse | display json returned no interfaces")
+    out = [new_iface(n, P, **d) for n, d in ifaces.items()]
+    return out, [], warnings
diff --git a/collector/topoforge_collector/parsers/iface_nxos.py b/collector/topoforge_collector/parsers/iface_nxos.py
new file mode 100644
index 0000000..c6ed885
--- /dev/null
+++ b/collector/topoforge_collector/parsers/iface_nxos.py
@@ -0,0 +1,111 @@
+"""Cisco NX-OS interfaces from structured JSON (Phase 3).
+
+  show interface | json              state, description, MAC, MTU, speed
+  show interface switchport | json   access / trunk and VLANs
+  show port-channel summary | json   port-channel members
+  show ip interface vrf all | json   IPv4 and VRF
+  show vlan brief | json             VLAN IDs and names
+NX-OS returns a single object instead of a list when there is one row: rows() handles both.
+"""
+from __future__ import annotations
+
+import json
+import re
+
+from ..normalize.ifname import canonical
+from ..normalize.schema import Interface, Vlan
+from .iface_common import cidr, mac_norm, new_iface, vlan_list
+
+COMMANDS = (
+    "show interface | json",
+    "show interface switchport | json",
+    "show port-channel summary | json",
+    "show ip interface vrf all | json",
+    "show vlan brief | json",
+)
+OPTIONAL = {"show port-channel summary | json", "show interface switchport | json", "show vlan brief | json"}
+P = "nxos"
+
+
+def load(text: str) -> dict:
+    t = (text or "").strip()
+    i = t.find("{")
+    if i < 0:
+        return {}
+    try:
+        return json.loads(t[i:])
+    except ValueError:
+        return {}
+
+
+def rows(obj, table: str, row: str) -> list[dict]:
+    r = ((obj or {}).get(table) or {}).get(row)
+    if r is None:
+        return []
+    return r if isinstance(r, list) else [r]
+
+
+def _speed(r: dict) -> int | None:
+    if str(r.get("eth_bw", "")).isdigit():
+        return int(r["eth_bw"]) // 1000 or None
+    m = re.match(r"(\d+)\s*Gb", str(r.get("eth_speed", "")))
+    return int(m.group(1)) * 1000 if m else None
+
+
+def build_interfaces(outputs: dict[str, str]) -> tuple[list[Interface], list[Vlan], list[str]]:
+    warnings: list[str] = []
+    base = rows(load(outputs.get("show interface | json", "")), "TABLE_interface", "ROW_interface")
+    if not base:
+        warnings.append("show interface | json returned no interfaces (NX-OS without JSON support?)")
+    sw = {canonical(r["interface"], P): r for r in rows(load(outputs.get("show interface switchport | json", "")), "TABLE_interface", "ROW_interface") if r.get("interface")}
+    lag = {}
+    for ch in rows(load(outputs.get("show port-channel summary | json", "")), "TABLE_channel", "ROW_channel"):
+        po = canonical(ch.get("port-channel", ""), P)
+        for mem in rows(ch, "TABLE_member", "ROW_member"):
+            if mem.get("port"):
+                lag[canonical(mem["port"], P)] = po
+    ipdoc = load(outputs.get("show ip interface vrf all | json", ""))
+    vrfs = rows(ipdoc, "TABLE_vrf", "ROW_vrf")
+    intfs = rows(ipdoc, "TABLE_intf", "ROW_intf")
+    ip: dict[str, dict] = {}
+    for n, r in enumerate(intfs):
+        name = canonical(r.get("intf-name", ""), P)
+        vrf = r.get("vrf-name-out") or (vrfs[n].get("vrf-name-out") if len(vrfs) == len(intfs) else None)
+        addrs = [cidr(r.get("prefix", ""), r.get("masklen", ""))]
+        for sec in rows(r, "TABLE_secondary_address", "ROW_secondary_address"):
+            addrs.append(cidr(sec.get("prefix1", "") or sec.get("prefix", ""), sec.get("masklen1", "") or sec.get("masklen", "")))
+        ip[name] = {"ipv4": [a for a in addrs if a], "vrf": None if vrf in (None, "default") else vrf}
+
+    ifaces = []
+    for r in base:
+        name = canonical(r.get("interface", ""), P)
+        if not name:
+            continue
+        admin = r.get("admin_state") or r.get("svi_admin_state")
+        oper = r.get("state") or r.get("svi_line_proto")
+        d = {
+            "description": r.get("desc") or r.get("svi_desc") or None,
+            "admin_enabled": None if admin is None else str(admin).lower() == "up",
+            "oper_up": None if oper is None else str(oper).lower() == "up",
+            "mac": mac_norm(r.get("eth_hw_addr") or r.get("svi_mac")),
+            "mtu": int(r.get("eth_mtu") or r.get("svi_mtu") or 0) or None,
+            "speed_mbps": _speed(r),
+        }
+        s = sw.get(name)
+        if s:
+            mode = str(s.get("oper_mode") or s.get("mode") or "").lower()
+            if "trunk" in mode:
+                allowed, is_all = vlan_list(str(s.get("trunk_vlans", "")))
+                d.update(mode="tagged-all" if is_all else "tagged", native_vlan=int(s.get("native_vlan") or 0) or None, allowed_vlans=allowed)
+            elif "access" in mode:
+                d.update(mode="access", access_vlan=int(s.get("access_vlan") or 0) or None)
+        if name in lag:
+            d["lag"] = lag[name]
+        d.update(ip.get(name, {}))
+        ifaces.append(new_iface(name, P, **{k: v for k, v in d.items() if v not in (None, [])}))
+    vlans = []
+    for r in rows(load(outputs.get("show vlan brief | json", "")), "TABLE_vlanbriefxbrief", "ROW_vlanbriefxbrief"):
+        vid = int(r.get("vlanshowbr-vlanid") or r.get("vlanshowbr-vlanid-utf") or 0)
+        if 1 <= vid <= 4094:
+            vlans.append(Vlan(vid=vid, name=r.get("vlanshowbr-vlanname") or None))
+    return ifaces, vlans, warnings
diff --git a/collector/topoforge_collector/parsers/iface_snmp.py b/collector/topoforge_collector/parsers/iface_snmp.py
new file mode 100644
index 0000000..74ad8b1
--- /dev/null
+++ b/collector/topoforge_collector/parsers/iface_snmp.py
@@ -0,0 +1,59 @@
+"""Interfaces from standard MIBs - fallback for every device and filler for Junos MAC/MTU/speed.
+
+IF-MIB ifTable/ifXTable, RFC1213 ipAddrTable (IPv4), IEEE8023-LAG-MIB (LAG membership).
+"""
+from __future__ import annotations
+
+from ..normalize.schema import Interface
+from .iface_common import cidr, mac_norm, new_iface
+
+IF = "1.3.6.1.2.1.2.2.1"        # 2 descr 3 type 4 mtu 6 phys 7 admin 8 oper
+IFX = "1.3.6.1.2.1.31.1.1.1"    # 1 name 15 highspeed 18 alias
+IPAD = "1.3.6.1.2.1.4.20.1"     # 1 addr 2 ifindex 3 mask
+LAG = "1.2.840.10006.300.43.1.2.1.1.13"  # dot3adAggPortAttachedAggID: member ifIndex -> agg ifIndex
+ROOTS = [f"{IF}.{c}" for c in (2, 3, 4, 6, 7, 8)] + [f"{IFX}.{c}" for c in (1, 15, 18)] + [f"{IPAD}.{c}" for c in (2, 3)] + [LAG]
+TYPES = {6: "physical", 117: "physical", 62: "physical", 161: "lag", 53: "virtual", 135: "virtual", 136: "virtual", 24: "virtual", 131: "virtual"}
+SKIP_TYPES = {1, 33}  # other, rs232 (stack ports, consoles, null)
+
+
+def _col(vb: dict, root: str) -> dict[str, str]:
+    p = root + "."
+    return {k[len(p):]: v for k, v in vb.items() if k.lstrip(".").startswith(p)}
+
+
+def build_interfaces(varbinds: dict[str, str], platform: str | None) -> list[Interface]:
+    vb = {k.lstrip("."): v for k, v in varbinds.items()}
+    col = lambda root: _col(vb, root)  # noqa: E731
+    descr, typ, mtu, phys, admin, oper = (col(f"{IF}.{c}") for c in (2, 3, 4, 6, 7, 8))
+    name, speed, alias = (col(f"{IFX}.{c}") for c in (1, 15, 18))
+    ip_if, ip_mask = col(f"{IPAD}.2"), col(f"{IPAD}.3")
+    lag = col(LAG)
+    names = {i: (name.get(i) or descr.get(i) or "").strip() for i in set(descr) | set(name)}
+    ips: dict[str, list[str]] = {}
+    for addr, idx in ip_if.items():
+        c = cidr(addr, ip_mask.get(addr, ""))
+        if c:
+            ips.setdefault(str(idx), []).append(c)
+    out = []
+    for idx, nm in sorted(names.items(), key=lambda x: int(x[0]) if x[0].isdigit() else 0):
+        t = int(typ.get(idx, 0) or 0)
+        if not nm or t in SKIP_TYPES or nm.lower().startswith(("null", "stackport", "stacksub", "unrouted")):
+            continue
+        d = {
+            "kind": TYPES.get(t),
+            "description": alias.get(idx) or None,
+            "admin_enabled": None if idx not in admin else str(admin[idx]) == "1",
+            "oper_up": None if idx not in oper else str(oper[idx]) == "1",
+            "mtu": int(mtu[idx]) if str(mtu.get(idx, "")).isdigit() and int(mtu[idx]) > 0 else None,
+            "speed_mbps": int(speed[idx]) if str(speed.get(idx, "")).isdigit() and int(speed[idx]) > 0 else None,
+            "mac": mac_norm(phys.get(idx)),
+            "ipv4": ips.get(idx, []),
+        }
+        agg = lag.get(idx)
+        if agg and str(agg) not in ("0", idx) and names.get(str(agg)):
+            d["lag"] = names[str(agg)]
+        out.append(new_iface(nm, platform or "", **{k: v for k, v in d.items() if v not in (None, [])}))
+    for i in out:  # LAG names must be canonical too
+        if i.lag:
+            i.lag = new_iface(i.lag, platform or "").name
+    return out
diff --git a/collector/topoforge_collector/runner.py b/collector/topoforge_collector/runner.py
index 529a22d..29fe589 100644
--- a/collector/topoforge_collector/runner.py
+++ b/collector/topoforge_collector/runner.py
@@ -4,6 +4,7 @@ from __future__ import annotations
 import time
 from datetime import datetime, timezone
 
+from .parsers.iface_common import merge_interfaces
 from .drivers.base import Credential, DriverError, ProbeResult
 from .drivers.fortigate import FortiGateDriver
 from .drivers.snmp import SnmpDriver
@@ -154,6 +155,11 @@ def run_facts(job: dict) -> dict:
 
     device = _merge_facts(results)
     best = sorted(results, key=lambda r: 0 if r.transport != "snmp" else 1)[0]
+    # Phase 3: the SSH/API interface list is authoritative; SNMP only fills empty fields
+    snmp_ifaces = next((r.interfaces for r in results if r.transport == "snmp"), [])
+    primary_ifaces = next((r.interfaces for r in results if r.transport != "snmp" and r.interfaces), [])
+    interfaces = merge_interfaces(primary_ifaces, snmp_ifaces)
+    vlans = next((r.vlans for r in results if r.vlans), [])
     facts = Facts(
         kind="facts",
         target=Target(target_id=target["id"], mgmt_ip=host, netbox_device_id=target.get("netbox_device_id")),
@@ -162,6 +168,8 @@ def run_facts(job: dict) -> dict:
         transport=best.transport,
         duration_ms=int((time.monotonic() - started) * 1000),
         device=device,
+        interfaces=interfaces,
+        vlans=vlans,
         warnings=warnings,
     )
     return facts.to_wire()
diff --git a/frontend/src/components/modals/ChangesTab.jsx b/frontend/src/components/modals/ChangesTab.jsx
index 00ba9b7..0e7d5db 100644
--- a/frontend/src/components/modals/ChangesTab.jsx
+++ b/frontend/src/components/modals/ChangesTab.jsx
@@ -10,7 +10,14 @@ const POLICY_LABELS = {
   device_type: 'Device type (model)',
   members: 'Stack / HA members (virtual chassis)',
   fex: 'FEX as new devices',
-  link: 'Link unlinked targets'
+  link: 'Link unlinked targets',
+  vlan: 'Site VLAN group + VLANs',
+  iface_create: 'New interfaces',
+  iface_description: 'Interface description',
+  iface_attrs: 'Interface enabled / MTU',
+  iface_lag: 'LAG membership',
+  iface_vlan: 'Access / trunk VLANs',
+  ip: 'IP addresses'
 };
 const STATUS_CLS = {
   pending: 'bg-neutral-700/40 border-neutral-600 text-neutral-300',
@@ -52,6 +59,20 @@ function proposedText(c) {
       return `${p.name} · ${p.serial} · position ${p.position}${p.model ? ` · ${p.model}` : ''}`;
     case 'device.create':
       return `${p.name} · ${p.serial}${p.model ? ` · ${p.model}` : ''}`;
+    case 'vlangroup.create':
+      return `group “${p.name}” (${p.slug})`;
+    case 'vlan.create':
+      return `VLAN ${p.vid} “${p.name}” in ${p.groupSlug}`;
+    case 'iface.create':
+      return `${p.interface} · ${p.type}${p.description ? ` · ${p.description}` : ''}${p.lag ? ` · in ${p.lag}` : ''}${p.mode ? ` · ${p.mode}${p.untagged ? ` ${p.untagged}` : ''}${p.tagged?.length ? ` [${p.tagged.join(',')}]` : ''}` : ''}`;
+    case 'iface.update':
+      return `${p.interface}: ${Object.entries(p.set || {}).map(([k, v]) => `${k}=${Array.isArray(v) ? `[${v.join(',')}]` : v === '' ? '(empty)' : v}`).join(' ')}`;
+    case 'ip.create':
+      return `${p.address}${p.vrf ? ` vrf ${p.vrf}` : ''} on ${p.interface}`;
+    case 'ip.assign':
+    case 'ip.move':
+    case 'ip.update':
+      return `${p.address} on ${p.interface}`;
     default:
       return typeof p === 'object' ? JSON.stringify(p) : String(p);
   }
@@ -297,7 +318,13 @@ export default function ChangesTab({ onToast, focusId }) {
                         {c.label}
                         <div className="text-[10px] text-neutral-500">{c.policy === 'auto' ? 'automatic' : 'needs approval'}</div>
                       </td>
-                      <td className="py-2 pr-2 font-mono text-neutral-400">{c.kind.startsWith('vc.') || c.kind === 'device.create' ? '–' : show(c.current)}</td>
+                      <td className="py-2 pr-2 font-mono text-neutral-400">
+                        {c.kind.startsWith('vc.') || c.kind.endsWith('.create')
+                          ? '–'
+                          : c.current && typeof c.current === 'object'
+                            ? Object.entries(c.current).map(([k, v]) => `${k}=${Array.isArray(v) ? `[${v.join(',')}]` : v ?? '–'}`).join(' ')
+                            : show(c.current)}
+                      </td>
                       <td className="py-2 pr-2 font-mono text-neutral-100">{proposedText(c)}</td>
                       <td className="py-2 pr-2">
                         <span className={`inline-block px-1.5 py-0.5 rounded border text-[10px] ${STATUS_CLS[c.status]}`}>{c.status}</span>
diff --git a/frontend/src/components/modals/InventoryTab.jsx b/frontend/src/components/modals/InventoryTab.jsx
index dd3b8af..28a758d 100644
--- a/frontend/src/components/modals/InventoryTab.jsx
+++ b/frontend/src/components/modals/InventoryTab.jsx
@@ -66,6 +66,66 @@ function Cell({ device, netbox, differs }) {
   );
 }
 
+const fmtVal = (v) => (v === null || v === undefined || v === '' ? '–' : Array.isArray(v) ? (v.length ? v.join(',') : '–') : String(v));
+
+function InterfaceDiff({ ifc }) {
+  const [all, setAll] = useState(false);
+  const items = ifc.items || [];
+  const shown = all ? items : items.slice(0, 40);
+  const label = { create: 'create', update: 'update', ip_create: 'new IP', ip_assign: 'assign IP', ip_move: 'move IP', ip_update: 'IP prefix' };
+  return (
+    <div>
+      <div className="text-neutral-500 mb-1">
+        Interfaces: {ifc.seen} on device · {ifc.matched} match · <span className="text-amber-300">{ifc.create} to create</span> ·{' '}
+        <span className="text-amber-300">{ifc.update} to update</span> · <span className="text-amber-300">{ifc.ips} IP change(s)</span>
+        {ifc.notSeen ? ` · ${ifc.notSeen} in NetBox only (kept)` : ''}
+      </div>
+      {items.length > 0 && (
+        <table className="w-full">
+          <thead>
+            <tr className="text-neutral-500 text-left">
+              <th className="font-normal pb-1 w-20">Change</th>
+              <th className="font-normal pb-1">Interface</th>
+              <th className="font-normal pb-1">NetBox device</th>
+              <th className="font-normal pb-1">Device → NetBox</th>
+            </tr>
+          </thead>
+          <tbody>
+            {shown.map((it, k) => (
+              <tr key={k} className="align-top border-t border-neutral-800">
+                <td className="py-1 pr-2 text-amber-300">{label[it.kind] || it.kind}</td>
+                <td className="py-1 pr-2 font-mono text-neutral-200">{it.name}</td>
+                <td className="py-1 pr-2 text-neutral-400">{it.deviceName}</td>
+                <td className="py-1 font-mono text-neutral-300">
+                  {it.kind === 'update' &&
+                    it.fields.map((f) => (
+                      <div key={f.field}>
+                        {f.field}: {fmtVal(f.device)} <span className="text-neutral-500">(NetBox {fmtVal(f.netbox)})</span>
+                      </div>
+                    ))}
+                  {it.kind === 'create' && `${it.proposed.type}${it.proposed.description ? ` · ${it.proposed.description}` : ''}${it.proposed.lag ? ` · in ${it.proposed.lag}` : ''}${it.proposed.mode ? ` · ${it.proposed.mode}` : ''}`}
+                  {it.kind.startsWith('ip_') && `${it.address}${it.current ? ` (NetBox ${it.current})` : ''}`}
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
+      {(ifc.skipped || []).length > 0 && (
+        <div className="mt-1 text-neutral-500">
+          Not compared: {ifc.skipped.slice(0, 5).map((x) => `${x.name} (${x.reason})`).join('; ')}
+          {ifc.skipped.length > 5 ? ` … +${ifc.skipped.length - 5}` : ''}
+        </div>
+      )}
+    </div>
+  );
+}
+
 function RowDetails({ row }) {
   const d = row.device || {};
   const nb = row.netbox;
@@ -117,6 +177,7 @@ function RowDetails({ row }) {
           {nb.virtualChassis.members.map((m) => `${m.name} (${m.serial || 'no serial'})`).join(', ')}
         </div>
       )}
+      {row.interfaces && <InterfaceDiff ifc={row.interfaces} />}
       {(row.warnings || []).map((w) => (
         <div key={w} className="text-amber-300/90">⚠ {w}</div>
       ))}
@@ -392,6 +453,9 @@ export default function InventoryTab({ activeSite, targets, status, onToast, onC
                         <td className="py-2 pr-2">
                           <StatusBadge status={r.status} />
                           {r.issues.length > 0 && <div className="text-[10px] text-neutral-500 mt-0.5">{r.issues.length} note(s)</div>}
+                          {r.interfaces && r.interfaces.create + r.interfaces.update + r.interfaces.ips > 0 && (
+                            <div className="text-[10px] text-amber-300/80">{r.interfaces.create + r.interfaces.update + r.interfaces.ips} interface/IP change(s)</div>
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
for f in "${FILES[@]}"; do mkdir -p "$BACKUP_DIR/$(dirname "$f")"; cp -p "$f" "$BACKUP_DIR/$f"; done
echo "==> Applying patch (backup: $BACKUP_DIR)"
if [[ $MODE == git ]]; then git apply --whitespace=nowarn "$PATCH_FILE"; else patch -p1 --forward --no-backup-if-mismatch < "$PATCH_FILE" >/dev/null; fi

echo "==> Syntax check (backend)"
for f in backend/modules/discovery/*.js; do node --check "$f"; done
echo "    OK"
echo "==> Self-tests"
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

 1) Deploy frontend, restart backend AND collector (collector goes to 0.3.0)
      sudo cp -r frontend/dist/. /var/www/topoforge/
      sudo systemctl restart topoforge topoforge-collector
      sudo journalctl -u topoforge-collector -n 5 --no-pager     # expect: collector 0.3.0 started
    If the collector runs on another (offline) server, run this script there too, or copy
    the collector/ folder over it (keep its .venv and wheels), then restart it.

 2) Before the first apply:
      - Stop your own Python script from writing interfaces/IPs for the test site.
      - Create in NetBox the VRFs the devices use (names exactly as on the device);
        IPs in a missing VRF are not created ("VRF ... does not exist").
      - Back up NetBox:  sudo -u postgres pg_dump netbox > ~/netbox-before-phase3.sql

 3) Test on ONE site: Inventory > Run inventory (scope = that site) > open a device row:
    "Interfaces: N on device ..." lists creates, updates, IPs and skipped ports.
    Create change set > Changes tab: VLAN group + VLANs first, then interfaces, then IPs.
    Approve a few, Apply, then run the inventory again: applied items must not come back.

 4) When the site looks right, remove interfaces/IPs from your Python script for that site
    and repeat site by site.

Rollback: copy the files back from the backup folder, delete
backend/modules/discovery/interfaces.compare.js, interfaces.compare.test.js,
collector/topoforge_collector/parsers/iface_*.py, collector/tests/test_interfaces.py and the
new recorded test files (git status shows them), rebuild and restart both services.
Objects already written to NetBox stay (audit log, action DISCOVERY_APPLY).
MSG
