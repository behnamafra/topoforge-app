#!/usr/bin/env bash
# TopoForge 8.0.1 - Stage 1 fixes: VLAN 0, NetBox 500s during Apply, Re-compare
#
#  VLAN 0      VLAN IDs NetBox cannot store (0 = priority tag / "no VLAN", 4095, junk) never reach a
#              change set: dropped in the collector schema (0.5.1) and again in the backend compare and
#              planner, from any device or driver. The report names them once as info
#              ("vlan_out_of_range"); the device status does not change because of them.
#  VLAN names  NetBox wants VLAN names unique inside a VLAN group. A VLAN whose name another VLAN of the
#              group already has is created as "<name> (<vid>)" instead of failing.
#  Apply       A NetBox 500 on one change now fails only that change and Apply goes on (five 500s in a row
#              still stop, as NetBox itself is then broken). 502/503/504 and network errors still stop;
#              stage 2 adds automatic retries for them.
#  Re-compare  Spinner while it runs and a result line ("Re-compared: Drift 120 -> 95 ..."); the compare
#              time and the time the devices were read are shown at the top. Re-compare never reads the
#              devices again: the new "Re-read devices" button starts a new run over the same scope.
#  Label       "N more after this set (max 200)" said the wrong limit: a set holds 500 changes.
#  Version     backend + frontend 8.0.1 + CHANGELOG.md; collector 0.5.1. No new packages, no DB change.
#
# Requires: topoforge-discovery-phase5.sh (8.0.0) applied.
# Usage:    cd ~/topoforge-app && bash topoforge-stage1-fixes.sh
set -euo pipefail
cd "${1:-$(pwd)}"
NEW_VERSION="8.0.1"

[[ -f backend/server.js && -d frontend/src && -d collector/topoforge_collector ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
[[ -f backend/modules/discovery/newdevices.service.js ]] \
  || { echo "ERROR: apply topoforge-discovery-phase5.sh (8.0.0) first." >&2; exit 1; }
if [[ -f backend/modules/discovery/vlan.range.test.js ]]; then echo "Already applied (vlan.range.test.js exists)."; exit 0; fi

BACKUP_DIR=".patch-backup-stage1-$(date +%Y%m%d-%H%M%S)"
FILES=(backend/modules/discovery/changeset.plan.js
       backend/modules/discovery/changeset.service.js
       backend/modules/discovery/interfaces.compare.js
       backend/modules/discovery/inventory.compare.js
       collector/topoforge_collector/__init__.py
       collector/topoforge_collector/normalize/schema.py
       frontend/src/components/modals/ChangesTab.jsx
       frontend/src/components/modals/InventoryTab.jsx)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff --git a/backend/modules/discovery/changeset.plan.js b/backend/modules/discovery/changeset.plan.js
index 733c13c..9a732e3 100644
--- a/backend/modules/discovery/changeset.plan.js
+++ b/backend/modules/discovery/changeset.plan.js
@@ -190,7 +190,7 @@ function planChanges(rows, policies, vlanSites = {}) {
     if (ifc) {
       const site = nb.siteRef;
       const need = (vid, name) => {
-        if (!site || !vid) return;
+        if (!site || !Number.isInteger(Number(vid)) || Number(vid) < 1 || Number(vid) > 4094) return; // NetBox VLAN IDs: 1-4094
         if (!vlanNeeds.has(site.id)) vlanNeeds.set(site.id, { site, names: new Map() });
         const names = vlanNeeds.get(site.id).names;
         if (!names.get(vid)) names.set(vid, name || null);
diff --git a/backend/modules/discovery/changeset.service.js b/backend/modules/discovery/changeset.service.js
index ce914b9..08046c5 100644
--- a/backend/modules/discovery/changeset.service.js
+++ b/backend/modules/discovery/changeset.service.js
@@ -16,7 +16,7 @@ const crypto = require('crypto');
 const { db } = require('./discovery.db');
 const svc = require('./discovery.service');
 const inventory = require('./inventory.service');
-const { planChanges, normalizePolicies, KINDS, POLICY_KEYS, NEVER_AUTO } = require('./changeset.plan');
+const { planChanges, normalizePolicies, KINDS, POLICY_KEYS, NEVER_AUTO, MAX_CHANGES } = require('./changeset.plan');
 const { nbView } = require('./interfaces.compare');
 const { netboxRequest, netboxFetchAll, clearNetboxMetadataCache } = require('../../services/netbox.service');
 const { getSetting, setSetting } = require('../../services/settings.service');
@@ -97,6 +97,7 @@ function setToPublic(row) {
     policies: P(row.policies_json),
     ignored: row.ignored,
     truncated: row.truncated,
+    maxChanges: MAX_CHANGES,
     counts: {
       pending: counts.pending || 0,
       approved: counts.approved || 0,
@@ -328,10 +329,16 @@ async function applyPhase3(c, cur, next, ctx) {
   if (c.kind === 'vlan.create') {
     const g = (await netboxFetchAll(`/ipam/vlan-groups/?slug=${q(next.groupSlug)}`))[0];
     if (!g) throw new Blocked(`VLAN group "${next.groupSlug}" does not exist (approve "Create site VLAN group")`);
-    const found = (await netboxFetchAll(`/ipam/vlans/?group_id=${g.id}&vid=${next.vid}`))[0];
+    const vid = Number(next.vid);
+    if (!Number.isInteger(vid) || vid < 1 || vid > 4094) throw new Blocked(`VLAN ID ${next.vid} cannot be stored in NetBox (valid 1-4094)`);
+    const found = (await netboxFetchAll(`/ipam/vlans/?group_id=${g.id}&vid=${vid}`))[0];
     if (found) return `already exists (#${found.id})`;
-    const v = await nbWrite('/ipam/vlans/', 'POST', { vid: next.vid, name: next.name, group: g.id, status: 'active' });
-    return `VLAN ${v.vid} "${v.name}" (#${v.id}) created in ${g.name}`;
+    // NetBox wants VLAN names unique inside a group: a name another VLAN already has gets its ID appended
+    let name = String(next.name || `VLAN${vid}`).trim().slice(0, 64) || `VLAN${vid}`;
+    const sameName = (await netboxFetchAll(`/ipam/vlans/?group_id=${g.id}&name=${q(name)}`)).find((x) => x.vid !== vid);
+    if (sameName) name = `${name.slice(0, 56)} (${vid})`;
+    const v = await nbWrite('/ipam/vlans/', 'POST', { vid, name, group: g.id, status: 'active' });
+    return `VLAN ${v.vid} "${v.name}" (#${v.id}) created in ${g.name}${sameName ? ` (name "${next.name}" is used by VLAN ${sameName.vid})` : ''}`;
   }
 
   const device = await nbGet(`/dcim/devices/${next.deviceId}/`);
@@ -581,11 +588,13 @@ async function applyChangeset(id, user = {}) {
   db.prepare("UPDATE discovery_changesets SET status = 'applying' WHERE id = ?").run(id);
   const mark = db.prepare('UPDATE discovery_changes SET status = ?, result = ?, applied_at = ? WHERE id = ?');
   let stoppedBy = null;
+  let serverErrors = 0; // NetBox 500s in a row
   const ctx = new Map();
   try {
     for (const c of todo) {
       try {
         const result = await applyOne(c, ctx);
+        serverErrors = 0;
         mark.run('applied', result, now(), c.id);
         recordAuditLog({
           username: user.username,
@@ -602,6 +611,10 @@ async function applyChangeset(id, user = {}) {
         } else if (err instanceof Blocked || (err.statusCode >= 400 && err.statusCode < 500 && ![401, 403, 404, 429].includes(err.statusCode))) {
           // a refused value (e.g. NetBox validation 400) fails this change only; the rest go on
           mark.run('failed', err.message, null, c.id);
+        } else if (err.statusCode === 500 && ++serverErrors < 5) {
+          // NetBox 500 = its own error on this object (often a uniqueness clash): fail this change, go on;
+          // five in a row means NetBox itself is broken and we stop
+          mark.run('failed', err.message, null, c.id);
         } else {
           // NetBox or network error: stop here, the rest stays approved for a later retry
           mark.run('failed', err.message, null, c.id);
diff --git a/backend/modules/discovery/interfaces.compare.js b/backend/modules/discovery/interfaces.compare.js
index 7180422..5e1670c 100644
--- a/backend/modules/discovery/interfaces.compare.js
+++ b/backend/modules/discovery/interfaces.compare.js
@@ -23,6 +23,8 @@ const NB_TYPE_BY_NAME = [
 const lc = (s) => String(s ?? '').toLowerCase();
 const host = (cidr) => String(cidr).split('/')[0];
 const skipIp = (cidr) => /^(127\.|169\.254\.|0\.)/.test(cidr);
+// NetBox accepts VLAN IDs 1-4094 only; 0 (priority tag / "no VLAN") and 4095 are dropped everywhere
+const validVid = (v) => Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 4094;
 
 function nbType(i) {
   if (i.kind === 'lag') return 'lag';
@@ -54,8 +56,11 @@ function devView(i) {
     mtu: i.mtu ?? null,
     lag: i.lag || null,
     mode,
-    untagged: mode === 'access' ? i.access_vlan ?? null : mode ? i.native_vlan ?? null : null,
-    tagged: mode === 'tagged' ? [...(i.allowed_vlans || [])].sort((a, b) => a - b) : []
+    untagged: (() => {
+      const u = mode === 'access' ? i.access_vlan ?? null : mode ? i.native_vlan ?? null : null;
+      return u === null || validVid(u) ? (u === null ? null : Number(u)) : null;
+    })(),
+    tagged: mode === 'tagged' ? [...new Set((i.allowed_vlans || []).filter(validVid).map(Number))].sort((a, b) => a - b) : []
   };
 }
 
@@ -176,4 +181,4 @@ function compareInterfaces({ facts, nb, owners, ifacesByDevice, ipsByHost }) {
   };
 }
 
-module.exports = { compareInterfaces, nbType, nbView, devView };
+module.exports = { compareInterfaces, nbType, nbView, devView, validVid };
diff --git a/backend/modules/discovery/inventory.compare.js b/backend/modules/discovery/inventory.compare.js
index b39ba73..71103f9 100644
--- a/backend/modules/discovery/inventory.compare.js
+++ b/backend/modules/discovery/inventory.compare.js
@@ -13,7 +13,7 @@
  * Nothing here writes to NetBox: Phase 1 only reports.
  */
 
-const { compareInterfaces } = require('./interfaces.compare');
+const { compareInterfaces, validVid } = require('./interfaces.compare');
 const { compareNeighbors } = require('./neighbors.compare');
 
 const OS_VERSION_FIELDS = ['os_version', 'software_version', 'sw_version', 'firmware_version', 'version'];
@@ -146,7 +146,16 @@ function compareDevice({ target, job, facts, nb, index, netboxError = null }) {
     site: nb.site?.name || null,
     siteRef: nb.site ? { id: nb.site.id, name: nb.site.name, slug: nb.site.slug } : null
   };
-  row.vlans = facts?.vlans || [];
+  // VLAN IDs NetBox cannot store (0 = priority tag / no VLAN, 4095, junk) are left out and reported once
+  const badVids = new Set();
+  for (const v of facts?.vlans || []) if (!validVid(v.vid)) badVids.add(v.vid);
+  for (const i of facts?.interfaces || []) {
+    for (const v of [i.access_vlan, i.native_vlan, ...(i.allowed_vlans || [])]) if (v !== null && v !== undefined && !validVid(v)) badVids.add(v);
+  }
+  row.vlans = (facts?.vlans || []).filter((v) => validVid(v.vid));
+  if (badVids.size) {
+    add('vlan_out_of_range', 'info', 'vlans', [...badVids].join(', '), null, `VLAN ID ${[...badVids].join(', ')} cannot be stored in NetBox (valid 1-4094) and is left out`);
+  }
 
   // --- serial
   const nbSerial = (nb.serial || '').trim();
diff --git a/backend/modules/discovery/vlan.range.test.js b/backend/modules/discovery/vlan.range.test.js
new file mode 100644
index 0000000..76f6f5a
--- /dev/null
+++ b/backend/modules/discovery/vlan.range.test.js
@@ -0,0 +1,38 @@
+// 8.0.1: VLAN IDs outside 1-4094 never reach a change set (node vlan.range.test.js)
+const { devView, validVid } = require('./interfaces.compare');
+const { planChanges } = require('./changeset.plan');
+let pass = 0, fail = 0;
+const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('FAIL', n, JSON.stringify(x ?? '').slice(0, 300)); } };
+
+ok('validVid', validVid(1) && validVid(4094) && validVid('20') && !validVid(0) && !validVid(4095) && !validVid('x') && !validVid(null));
+let v = devView({ name: 'Ethernet1/1', mode: 'tagged', native_vlan: 0, allowed_vlans: [0, 10, 20, 4095] });
+ok('trunk: native 0 dropped, allowed filtered', v.untagged === null && JSON.stringify(v.tagged) === '[10,20]', v);
+v = devView({ name: 'Ethernet1/2', mode: 'access', access_vlan: 0 });
+ok('access 0 -> no untagged VLAN', v.untagged === null, v);
+v = devView({ name: 'Ethernet1/3', mode: 'access', access_vlan: 30 });
+ok('access 30 kept', v.untagged === 30, v);
+
+// planner: vlans list with 0 and an interface needing 0 -> no VLAN 0 change
+const site = { id: 7, name: 'HQ', slug: 'hq' };
+const row = {
+  targetId: 't1', name: 'N5K', status: 'drift', netboxDeviceId: 1, issues: [],
+  netbox: { id: 1, name: 'N5K', siteRef: site },
+  vlans: [{ vid: 0, name: 'VLAN0000' }, { vid: 10, name: 'VLAN0010' }],
+  interfaces: { items: [{ kind: 'create', name: 'Ethernet1/1', deviceId: 1, deviceName: 'N5K', proposed: { untagged: 0, tagged: [0, 10] } }], skipped: [] }
+};
+const p = planChanges([row], {});
+const vl = p.changes.filter((c) => c.kind === 'vlan.create').map((c) => c.proposed.vid);
+ok('only VLAN 10 is created', JSON.stringify(vl) === '[10]', p.changes.map((c) => [c.kind, c.proposed?.vid]));
+
+// report: the dropped IDs are named once, as info (status unchanged)
+const { compareDevice } = require('./inventory.compare');
+const nb = { id: 1, name: 'N5K', serial: 'FOC1', device_type: { model: 'N5K-C5672UP', part_number: 'N5K-C5672UP' }, site: site, custom_fields: {} };
+const r = compareDevice({ target: { id: 't1', name: 'N5K', mgmtIp: '10.0.0.1', netboxDeviceId: 1 }, job: { status: 'done' },
+  facts: { kind: 'facts', device: { hostname: 'N5K', serial: 'FOC1', model: 'N5K-C5672UP', members: [] }, vlans: [{ vid: 0 }, { vid: 10 }], interfaces: [{ name: 'Ethernet1/1', mode: 'tagged', native_vlan: 0, allowed_vlans: [4095] }] },
+  nb, index: { devices: new Map([[1, nb]]), bySerial: new Map([['FOC1', [nb]]]), vcMembers: new Map() } });
+const iss = r.issues.find((i) => i.code === 'vlan_out_of_range');
+ok('report names VLAN 0 and 4095 as info', iss && iss.severity === 'info' && /0, 4095|4095, 0/.test(iss.device), r.issues);
+ok('row.vlans keeps only 10', JSON.stringify(r.vlans.map((x) => x.vid)) === '[10]', r.vlans);
+
+console.log(`${pass} passed, ${fail} failed`);
+process.exit(fail ? 1 : 0);
diff --git a/collector/tests/test_vlan_range.py b/collector/tests/test_vlan_range.py
new file mode 100644
index 0000000..68ebd17
--- /dev/null
+++ b/collector/tests/test_vlan_range.py
@@ -0,0 +1,10 @@
+"""VLAN IDs NetBox cannot store are dropped by the schema (8.0.1)."""
+import sys
+from pathlib import Path
+
+sys.path.insert(0, str(Path(__file__).parent.parent))
+def test_interface_drops_vlan_zero_and_out_of_range():
+    from topoforge_collector.normalize.schema import Interface  # noqa: E402
+    i = Interface(name="Ethernet1/1", mode="tagged", native_vlan=0, access_vlan="4095", allowed_vlans=[0, 10, "20", 4095, 10, "x"])
+    assert i.native_vlan is None and i.access_vlan is None and i.allowed_vlans == [10, 20]
+    assert Interface(name="Ethernet1/2", mode="access", access_vlan=1).access_vlan == 1
diff --git a/collector/topoforge_collector/__init__.py b/collector/topoforge_collector/__init__.py
index 8f78937..8297a04 100644
--- a/collector/topoforge_collector/__init__.py
+++ b/collector/topoforge_collector/__init__.py
@@ -1,2 +1,2 @@
 """TopoForge device collector."""
-__version__ = "0.5.0"
+__version__ = "0.5.1"
diff --git a/collector/topoforge_collector/normalize/schema.py b/collector/topoforge_collector/normalize/schema.py
index a3f69e5..5939b44 100644
--- a/collector/topoforge_collector/normalize/schema.py
+++ b/collector/topoforge_collector/normalize/schema.py
@@ -12,7 +12,7 @@ from __future__ import annotations
 
 from typing import Literal, Optional
 
-from pydantic import BaseModel, ConfigDict, Field
+from pydantic import BaseModel, ConfigDict, Field, field_validator
 
 SCHEMA_ID = "facts/v1"
 
@@ -66,6 +66,29 @@ class Interface(_Strict):
     ipv4: list[str] = Field(default_factory=list, description="CIDR, primary first")
     ipv6: list[str] = Field(default_factory=list)
 
+    # VLAN 0 (priority tag / "no VLAN") and anything outside 1-4094 cannot be a NetBox VLAN: drop it here
+    @field_validator("access_vlan", "native_vlan", mode="before")
+    @classmethod
+    def _one_vlan(cls, v):
+        try:
+            n = int(v)
+        except (TypeError, ValueError):
+            return None
+        return n if 1 <= n <= 4094 else None
+
+    @field_validator("allowed_vlans", mode="before")
+    @classmethod
+    def _vlan_list(cls, v):
+        out = []
+        for x in v or []:
+            try:
+                n = int(x)
+            except (TypeError, ValueError):
+                continue
+            if 1 <= n <= 4094 and n not in out:
+                out.append(n)
+        return sorted(out)
+
 
 class Vlan(_Strict):
     """A VLAN defined on the device (Phase 3). Names come from `show vlan` where available."""
diff --git a/frontend/src/components/modals/ChangesTab.jsx b/frontend/src/components/modals/ChangesTab.jsx
index f3e8c2a..498b331 100644
--- a/frontend/src/components/modals/ChangesTab.jsx
+++ b/frontend/src/components/modals/ChangesTab.jsx
@@ -361,7 +361,7 @@ export default function ChangesTab({ onToast, focusId }) {
               <span key={k} className={`px-2 py-0.5 rounded border ${STATUS_CLS[k]}`}>{k} {n}</span>
             ))}
             {cs.ignored > 0 && <span className="px-2 py-0.5 rounded border border-neutral-700 text-neutral-500">ignored by policy {cs.ignored}</span>}
-            {cs.truncated > 0 && <span className="px-2 py-0.5 rounded border border-amber-500/40 text-amber-300">{cs.truncated} more after this set (max 200)</span>}
+            {cs.truncated > 0 && <span className="px-2 py-0.5 rounded border border-amber-500/40 text-amber-300">{cs.truncated} more after this set (at most {cs.maxChanges || 500} per set): apply this one, then Create change set again</span>}
           </div>
 
           {cs.changes.length > 0 && (
diff --git a/frontend/src/components/modals/InventoryTab.jsx b/frontend/src/components/modals/InventoryTab.jsx
index ec9e942..41852ad 100644
--- a/frontend/src/components/modals/InventoryTab.jsx
+++ b/frontend/src/components/modals/InventoryTab.jsx
@@ -11,7 +11,8 @@ import {
   AlertTriangle,
   Info,
   Search,
-  GitPullRequestArrow
+  GitPullRequestArrow,
+  RotateCw
 } from 'lucide-react';
 import { apiFetch } from '../../api/client';
 
@@ -256,6 +257,8 @@ export default function InventoryTab({ activeSite, targets, status, onToast, onC
   const [scope, setScope] = useState(activeSite ? 'site' : 'all');
   const [targetId, setTargetId] = useState('');
   const [busy, setBusy] = useState(false);
+  const [comparing, setComparing] = useState(false);
+  const [compareNote, setCompareNote] = useState(null);
   const [filter, setFilter] = useState('all');
   const [query, setQuery] = useState('');
   const [open, setOpen] = useState({});
@@ -286,13 +289,54 @@ export default function InventoryTab({ activeSite, targets, status, onToast, onC
       } else {
         setRuns((list) => list.map((x) => (x.id === r.id ? r : x)));
       }
+      return rep;
     } catch (err) {
       onToast?.(err.message, 'error');
+      return null;
     }
   }, [onToast]);
 
+  // Re-compare: the same device data as this run, against NetBox as it is now
+  const countBy = (rep) => {
+    const m = {};
+    for (const r of rep?.rows || []) m[r.status] = (m[r.status] || 0) + 1;
+    return m;
+  };
+  const recompare = async () => {
+    const before = countBy(report);
+    setComparing(true);
+    setCompareNote(null);
+    const rep = await loadReport(runId, true);
+    setComparing(false);
+    if (!rep) return;
+    const after = countBy(rep);
+    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => (before[k] || 0) !== (after[k] || 0));
+    const changed = keys.map((k) => `${STATUS[k]?.label || k} ${before[k] || 0} → ${after[k] || 0}`).join(' · ');
+    const note = { at: rep.generatedAt, text: changed || 'no status changed' };
+    setCompareNote(note);
+    onToast?.(`Compared again with NetBox: ${note.text}`, 'success');
+  };
+
+  // Re-read devices: a new run over the same scope (the collector reads every device again)
+  const rereadDevices = async () => {
+    if (!run) return;
+    const body = run.scope === 'site' ? { scope: 'site', siteId: run.scopeId } : run.scope === 'target' ? { scope: 'target', targetId: run.scopeId } : { scope: 'all' };
+    setBusy(true);
+    try {
+      const r = await api('/runs', { method: 'POST', body });
+      onToast?.(`New run started for ${r.total} target(s): the devices are read again`, 'success');
+      await loadRuns(true);
+      setRunId(r.id);
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    } finally {
+      setBusy(false);
+    }
+  };
+
   useEffect(() => {
     clearTimeout(timer.current);
+    setCompareNote(null);
     setReport(null);
     setRun(null);
     setOpen({});
@@ -421,8 +465,11 @@ export default function InventoryTab({ activeSite, targets, status, onToast, onC
               <Square className="w-3.5 h-3.5" /> Cancel
             </button>
           )}
-          <button type="button" title="Compare again with the current NetBox data" disabled={!run || run.status === 'running'} onClick={() => loadReport(runId, true)} className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`}>
-            <RefreshCw className="w-3.5 h-3.5" /> Re-compare
+          <button type="button" title="Compare this run's device data again with NetBox as it is now (the devices are not read again)" disabled={!run || run.status === 'running' || comparing} onClick={recompare} className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`}>
+            {comparing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />} {comparing ? 'Comparing…' : 'Re-compare'}
+          </button>
+          <button type="button" title="Start a new run over the same scope: the collector reads every device again" disabled={!run || run.status === 'running' || busy} onClick={rereadDevices} className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`}>
+            <RotateCw className="w-3.5 h-3.5" /> Re-read devices
           </button>
           <button type="button" disabled={!report} onClick={exportCsv} className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`}>
             <FileDown className="w-3.5 h-3.5" /> CSV
@@ -452,6 +499,16 @@ export default function InventoryTab({ activeSite, targets, status, onToast, onC
         </div>
       )}
 
+      {report && (
+        <div className="flex items-center gap-2 text-[11px] text-neutral-400" data-testid="compare-note">
+          <span>
+            Compared with NetBox {fmtTime(report.generatedAt)}
+            {run?.finishedAt ? ` · devices read ${fmtTime(run.finishedAt)}` : ''}
+          </span>
+          {compareNote && <span className="px-1.5 py-0.5 rounded border border-emerald-500/40 bg-emerald-500/10 text-emerald-200">Re-compared: {compareNote.text}</span>}
+        </div>
+      )}
+
       {report?.netbox?.error && (
         <div className="text-[11px] text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">{report.netbox.error}</div>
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

### Fixed
- Device Discovery: VLAN 0 (and any ID outside 1-4094) no longer reaches a change set; it is reported
  once as info. Collector 0.5.1 drops such IDs too.
- Device Discovery: a VLAN whose name is already used in the site VLAN group is created as
  \"name (vid)\" instead of failing.
- Device Discovery: a NetBox 500 on one change fails only that change; Apply goes on.
- Inventory: Re-compare shows that it ran and what changed; compare and device-read times are shown.
- Changes: the per-set limit text said 200; it is 500.

### Added
- Inventory: \"Re-read devices\" starts a new run over the same scope.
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

 1) Deploy frontend, restart backend and collector (collector goes to 0.5.1)
      sudo cp -r frontend/dist/. /var/www/topoforge/
      sudo systemctl restart topoforge topoforge-collector
    Collector on another (offline) server: run this script there too, or copy collector/ over.

 2) Inventory > Re-read devices (new run with the 0.5.1 collector) > Create change set.
    VLAN 0 is gone from the set; the report lists it under the device as
    "VLAN ID 0 cannot be stored in NetBox ... left out".
    A change set made before this update can still hold the old VLAN 0 change: Reject it, or Discard
    that set and create a new one.

 3) Commit and push
      git add -A
      git status --short | grep -Ei "\.db$|\.db-|\.sqlite|\.env$|patch-backup|dist/|wheels/|\.venv/" || echo clean
      git commit -m "Stage 1 fixes: VLAN 0, NetBox 500 during apply, re-compare feedback (8.0.1)"
      git tag -a v8.0.1 -m "TopoForge 8.0.1"
      git pull --rebase origin main && git push origin main --follow-tags

Rollback: copy the 8 files back from the backup folder, delete backend/modules/discovery/vlan.range.test.js
and collector/tests/test_vlan_range.py, rebuild, restart both services.
MSG
