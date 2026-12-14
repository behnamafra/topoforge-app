#!/usr/bin/env bash
# TopoForge - Device Discovery Phase 2: change sets (review, approve, apply to NetBox)
#
#  What      A finished inventory run (Phase 1) becomes a change set: proposed NetBox changes,
#            each with the value NetBox had and the value from the device.
#              OS version   custom field os_version       policy: automatic
#              Serial                                     policy: needs approval
#              Device type  find by part number / model, create if missing   approval
#              Stack / HA   create virtual chassis, add missing members      approval
#              FEX          create the FEX as its own device                 approval
#              Link         link an unlinked target to the NetBox device with its serial
#            Never changed: hostname, platform, serial conflicts, two targets on one device.
#            Nothing is ever deleted.
#  Safety    Writing is OFF until an admin turns on "Allow writing to NetBox" (Changes tab).
#            Before every write the NetBox value is read again; if a person changed it since
#            the report, the change is "stale" and not written. A NetBox error stops the apply;
#            the change set can be applied again later. Every write -> audit DISCOVERY_APPLY.
#  UI        Inventory > "Create change set"; new Changes tab: policies, write switch,
#            approve / reject, apply with confirmation, results per change, skipped list.
#
# Requires: topoforge-discovery-phase1.sh applied first. No new packages.
# Usage:    cd ~/topoforge-app && bash topoforge-discovery-phase2.sh
set -euo pipefail
cd "${1:-$(pwd)}"

[[ -f backend/server.js && -d frontend/src ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
[[ -f backend/modules/discovery/inventory.service.js ]] \
  || { echo "ERROR: apply topoforge-discovery-phase1.sh first (inventory.service.js missing)." >&2; exit 1; }
if [[ -f backend/modules/discovery/changeset.service.js ]]; then echo "Already applied (changeset.service.js exists)."; exit 0; fi

BACKUP_DIR=".patch-backup-phase2-$(date +%Y%m%d-%H%M%S)"
FILES=(backend/modules/discovery/discovery.db.js backend/modules/discovery/discovery.routes.js
       backend/modules/discovery/inventory.compare.js backend/services/auditLog.service.js
       frontend/src/components/modals/DiscoveryModal.jsx frontend/src/components/modals/InventoryTab.jsx)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff --git a/backend/modules/discovery/changeset.plan.js b/backend/modules/discovery/changeset.plan.js
new file mode 100644
index 0000000..4f2227e
--- /dev/null
+++ b/backend/modules/discovery/changeset.plan.js
@@ -0,0 +1,158 @@
+/**
+ * Phase 2 planner: Phase 1 report rows + field policies -> proposed NetBox changes (pure, no I/O).
+ *
+ * Every change carries what NetBox had when the report was built ("current"), so the apply step
+ * can refuse to overwrite something a person changed in the meantime (status "stale").
+ * Nothing is ever deleted. Serial conflicts, hostname and platform differences are never changed.
+ */
+
+// Apply order follows NetBox dependencies: link first, plain fields, type, then VC, then new devices.
+const KINDS = {
+  'target.link': { order: 10, policy: 'link', label: 'Link target to NetBox device' },
+  'device.custom_field': { order: 20, policy: 'os_version', label: 'OS version' },
+  'device.serial': { order: 30, policy: 'serial', label: 'Serial' },
+  'device.device_type': { order: 40, policy: 'device_type', label: 'Device type (model)' },
+  'vc.create': { order: 50, policy: 'members', label: 'Create virtual chassis' },
+  'vc.member_create': { order: 60, policy: 'members', label: 'Add member to virtual chassis' },
+  'device.create': { order: 70, policy: 'fex', label: 'Create device (FEX)' }
+};
+
+const POLICY_KEYS = ['os_version', 'serial', 'device_type', 'members', 'fex', 'link'];
+const POLICY_VALUES = ['auto', 'approve', 'ignore'];
+// Decided 2026-12-14: OS version automatic; serial, model and new members need approval.
+const DEFAULT_POLICIES = { os_version: 'auto', serial: 'approve', device_type: 'approve', members: 'approve', fex: 'approve', link: 'approve' };
+const MAX_CHANGES = 200;
+
+function normalizePolicies(input = {}) {
+  const out = { ...DEFAULT_POLICIES };
+  for (const k of POLICY_KEYS) if (POLICY_VALUES.includes(input[k])) out[k] = input[k];
+  return out;
+}
+
+const sameSerial = (a, b) => Boolean(a) && Boolean(b) && String(a).trim().toUpperCase() === String(b).trim().toUpperCase();
+
+/** Which member of a stack / cluster / HA pair the existing NetBox device is. */
+function masterPosition(members, nbSerial) {
+  const bySerial = members.find((m) => sameSerial(m.serial, nbSerial));
+  if (bySerial) return bySerial.position;
+  const lead = members.find((m) => ['active', 'master', 'primary'].includes(m.role));
+  return (lead || members[0]).position;
+}
+
+/**
+ * @param {Array} rows      Phase 1 report rows
+ * @param {object} policies field policies (normalizePolicies)
+ * @returns {{changes: Array, skipped: Array, ignored: number, truncated: number}}
+ */
+function planChanges(rows, policies) {
+  const pol = normalizePolicies(policies);
+  const changes = [];
+  const skipped = [];
+  let ignored = 0;
+  const push = (row, kind, field, current, proposed, extra = {}) => {
+    const policy = pol[KINDS[kind].policy];
+    if (policy === 'ignore') {
+      ignored++;
+      return;
+    }
+    changes.push({
+      kind,
+      policy,
+      targetId: row.targetId,
+      targetName: row.name,
+      netboxDeviceId: row.netbox?.id ?? null,
+      netboxName: row.netbox?.name ?? null,
+      field,
+      current: current ?? null,
+      proposed,
+      ...extra
+    });
+  };
+  const skip = (row, code, message) => skipped.push({ targetId: row.targetId, targetName: row.name, code, message });
+
+  // Two targets on one NetBox device = one physical box reached twice (or a wrong link).
+  // Their facts could disagree, so nothing is written for that device until a person fixes it.
+  const linkedBy = new Map();
+  for (const row of rows) {
+    const id = row.netbox?.id;
+    if (id) linkedBy.set(id, [...(linkedBy.get(id) || []), row.name]);
+  }
+
+  const suggested = new Map();
+  for (const row of rows) {
+    if (row.status === 'unlinked' && row.suggestedLink) suggested.set(row.suggestedLink.id, [...(suggested.get(row.suggestedLink.id) || []), row.name]);
+  }
+
+  for (const row of rows) {
+    if (['pending', 'unreachable', 'netbox_error'].includes(row.status)) continue;
+    const dupes = row.netbox?.id ? linkedBy.get(row.netbox.id) : null;
+    if (dupes && dupes.length > 1) {
+      skip(row, 'duplicate_link', `Targets ${dupes.map((n) => `"${n}"`).join(' and ')} are all linked to NetBox device "${row.netbox.name}"; keep one, then run again`);
+      continue;
+    }
+    const dev = row.device || {};
+    const nb = row.netbox;
+    const codes = new Set(row.issues.map((i) => i.code));
+
+    if (row.status === 'unlinked') {
+      const taken = row.suggestedLink ? linkedBy.get(row.suggestedLink.id) : null;
+      const rivals = row.suggestedLink ? suggested.get(row.suggestedLink.id) : null;
+      if (!taken && rivals && rivals.length > 1) skip(row, 'duplicate_target', `Targets ${rivals.map((n) => `"${n}"`).join(' and ')} all have the serial of NetBox device "${row.suggestedLink.name}"; keep one target, then run again`);
+      else if (taken) skip(row, 'duplicate_target', `NetBox device "${row.suggestedLink.name}" (same serial) is already linked to target "${taken[0]}"; this target is probably a duplicate`);
+      else if (row.suggestedLink) push(row, 'target.link', 'netbox_device_id', row.netboxDeviceId, { id: row.suggestedLink.id, name: row.suggestedLink.name });
+      else skip(row, 'unlinked', 'Not linked and no NetBox device has its serial; link it by hand or wait for Phase 5');
+      continue;
+    }
+    if (!nb) continue;
+
+    // conflicts are reported, never changed
+    for (const i of row.issues.filter((x) => ['serial_conflict', 'member_conflict'].includes(x.code))) skip(row, i.code, i.message);
+    for (const i of row.issues.filter((x) => x.code === 'vc_member_not_seen')) skip(row, i.code, `${i.message}. Nothing is deleted; check the stack by hand.`);
+
+    if ((codes.has('os_version_mismatch') || codes.has('os_version_empty')) && nb.osVersionField && dev.os_version) {
+      push(row, 'device.custom_field', nb.osVersionField, nb.osVersion ?? null, dev.os_version);
+    }
+    if ((codes.has('serial_empty') || codes.has('serial_mismatch')) && dev.serial) {
+      if (codes.has('serial_conflict')) skip(row, 'serial_blocked', `Serial ${dev.serial} is on another NetBox device; resolve the conflict first`);
+      else push(row, 'device.serial', 'serial', nb.serial || '', dev.serial);
+    }
+    if (codes.has('model_mismatch') && dev.model) {
+      push(row, 'device.device_type', 'device_type', nb.partNumber || nb.model, { model: dev.model, manufacturer: dev.vendor || nb.manufacturer || null });
+    }
+
+    const missing = row.issues.filter((i) => i.code === 'member_missing');
+    if (missing.length) {
+      const members = dev.members || [];
+      const missingSerials = new Set(
+        members.filter((m) => missing.some((i) => String(i.device || '').includes(m.serial))).map((m) => m.serial)
+      );
+      const stackMissing = members.filter((m) => m.role !== 'fex' && missingSerials.has(m.serial));
+      const fexMissing = members.filter((m) => m.role === 'fex' && missingSerials.has(m.serial));
+      const base = nb.name;
+
+      if (stackMissing.length) {
+        const vc = nb.virtualChassis;
+        const masterPos = masterPosition(members, nb.serial);
+        if (!vc) push(row, 'vc.create', 'virtual_chassis', null, { name: base, masterPosition: masterPos });
+        for (const m of stackMissing) {
+          const taken = vc?.members.find((x) => x.position === m.position);
+          if (taken) {
+            skip(row, 'position_taken', `Position ${m.position} in virtual chassis "${vc.name}" belongs to "${taken.name}" (${taken.serial || 'no serial'}); fix by hand`);
+            continue;
+          }
+          if (!vc && m.position === masterPos) continue; // the existing device becomes this position
+          push(row, 'vc.member_create', 'members', null, { name: `${base}-${m.position}`, serial: m.serial, model: m.model || null, position: m.position, role: m.role || null });
+        }
+      }
+      for (const m of fexMissing) {
+        push(row, 'device.create', 'fex', null, { name: `${base}-FEX${m.position}`, serial: m.serial, model: m.model || null, fex: m.position });
+      }
+    }
+  }
+
+  changes.sort((a, b) => KINDS[a.kind].order - KINDS[b.kind].order);
+  const truncated = Math.max(0, changes.length - MAX_CHANGES);
+  return { changes: changes.slice(0, MAX_CHANGES), skipped, ignored, truncated };
+}
+
+module.exports = { planChanges, normalizePolicies, masterPosition, KINDS, POLICY_KEYS, POLICY_VALUES, DEFAULT_POLICIES, MAX_CHANGES };
diff --git a/backend/modules/discovery/changeset.plan.test.js b/backend/modules/discovery/changeset.plan.test.js
new file mode 100644
index 0000000..f83d146
--- /dev/null
+++ b/backend/modules/discovery/changeset.plan.test.js
@@ -0,0 +1,50 @@
+// Unit tests of the Phase 2 planner. Run: node backend/modules/discovery/changeset.plan.test.js
+const { planChanges, masterPosition, normalizePolicies } = require('./changeset.plan');
+let pass = 0, fail = 0;
+const ok = (n, c, x = '') => { if (c) { pass++; console.log('  PASS', n); } else { fail++; console.log('  FAIL', n, JSON.stringify(x)); } };
+const nb = (id, name, extra = {}) => ({ id, name, serial: '', model: 'M', partNumber: 'P', manufacturer: 'Cisco', osVersionField: 'os_version', osVersion: null, virtualChassis: null, ...extra });
+const row = (name, status, issues, device, netbox, extra = {}) => ({ targetId: `t-${name}`, name, status, issues, device, netbox, netboxDeviceId: netbox?.id ?? null, ...extra });
+const I = (code, severity = 'drift', device = null) => ({ code, severity, device, message: code });
+
+// duplicates
+let r = planChanges([
+  row('A', 'drift', [I('os_version_mismatch')], { os_version: '1' }, nb(5, 'SW')),
+  row('B', 'drift', [I('os_version_mismatch')], { os_version: '2' }, nb(5, 'SW'))
+], {});
+ok('two targets on one device -> no change, both skipped', r.changes.length === 0 && r.skipped.filter((s) => s.code === 'duplicate_link').length === 2, r);
+r = planChanges([
+  row('A', 'match', [], { serial: 'S1' }, nb(5, 'SW')),
+  row('U', 'unlinked', [I('unlinked', 'info')], { serial: 'S1' }, null, { suggestedLink: { id: 5, name: 'SW' } })
+], {});
+ok('link suggestion to an already linked device -> duplicate_target', r.changes.length === 0 && r.skipped[0]?.code === 'duplicate_target', r);
+r = planChanges([row('U', 'unlinked', [I('unlinked', 'info')], { serial: 'S1' }, null, { suggestedLink: { id: 5, name: 'SW' } })], {});
+ok('free link suggestion -> target.link', r.changes[0]?.kind === 'target.link' && r.changes[0].policy === 'approve');
+r = planChanges([
+  row('U1', 'unlinked', [I('unlinked', 'info')], { serial: 'S1' }, null, { suggestedLink: { id: 5, name: 'SW' } }),
+  row('U2', 'unlinked', [I('unlinked', 'info')], { serial: 'S1' }, null, { suggestedLink: { id: 5, name: 'SW' } })
+], {});
+ok('two unlinked targets suggesting one device -> both skipped', r.changes.length === 0 && r.skipped.filter((s) => s.code === 'duplicate_target').length === 2, r);
+// policies
+r = planChanges([row('A', 'drift', [I('os_version_empty', 'info'), I('serial_empty')], { os_version: '1', serial: 'S' }, nb(5, 'SW'))], { serial: 'ignore' });
+ok('ignore policy drops serial, OS auto stays', r.changes.length === 1 && r.changes[0].kind === 'device.custom_field' && r.ignored === 1, r);
+ok('normalizePolicies rejects junk', normalizePolicies({ serial: 'x', os_version: 'approve' }).serial === 'approve' && normalizePolicies({ os_version: 'approve' }).os_version === 'approve');
+// conflicts block serial
+r = planChanges([row('A', 'conflict', [I('serial_mismatch'), I('serial_conflict', 'conflict')], { serial: 'S' }, nb(5, 'SW', { serial: 'OLD' }))], {});
+ok('serial conflict blocks the serial change', !r.changes.length && r.skipped.some((s) => s.code === 'serial_blocked') && r.skipped.some((s) => s.code === 'serial_conflict'), r);
+// stack into existing VC, position taken
+const members = [{ position: 1, serial: 'S1', role: 'active' }, { position: 2, serial: 'S2', role: 'member' }, { position: 3, serial: 'S3', role: 'member' }];
+r = planChanges([row('ST', 'missing', [I('member_missing', 'missing', 'member 2: S2'), I('member_missing', 'missing', 'member 3: S3')], { serial: 'S1', members },
+  nb(5, 'ST', { serial: 'S1', virtualChassis: { id: 9, name: 'ST', members: [{ name: 'ST', serial: 'S1', position: 1 }, { name: 'OLD', serial: 'SX', position: 3 }] } }))], {});
+ok('existing VC: member 2 added, position 3 taken -> skipped', r.changes.length === 1 && r.changes[0].kind === 'vc.member_create' && r.changes[0].proposed.name === 'ST-2' && r.skipped.some((s) => s.code === 'position_taken'), r);
+// no VC yet: create VC, master keeps its position
+r = planChanges([row('HA', 'missing', [I('member_missing', 'missing', 'member 1 (secondary): B')], { serial: 'A', members: [{ position: 0, serial: 'A', role: 'primary' }, { position: 1, serial: 'B', role: 'secondary' }] }, nb(5, 'HA', { serial: 'A' }))], {});
+ok('no VC: vc.create then member', r.changes.map((c) => c.kind).join() === 'vc.create,vc.member_create' && r.changes[0].proposed.masterPosition === 0 && r.changes[1].proposed.position === 1, r);
+ok('masterPosition falls back to role', masterPosition([{ position: 1, serial: 'X', role: 'member' }, { position: 2, serial: 'Y', role: 'active' }], 'Z') === 2);
+// skip states
+r = planChanges([row('P', 'pending', [], null, null), row('U', 'unreachable', [], null, nb(5, 'X')), row('N', 'netbox_error', [], {}, null)], {});
+ok('pending/unreachable/netbox_error produce nothing', r.changes.length === 0 && r.skipped.length === 0);
+// cap
+const many = Array.from({ length: 250 }, (_, i) => row(`D${i}`, 'drift', [I('os_version_mismatch')], { os_version: 'v' }, nb(i + 1, `D${i}`)));
+r = planChanges(many, {});
+ok('cap at 200 changes', r.changes.length === 200 && r.truncated === 50);
+console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
diff --git a/backend/modules/discovery/changeset.service.js b/backend/modules/discovery/changeset.service.js
new file mode 100644
index 0000000..484d153
--- /dev/null
+++ b/backend/modules/discovery/changeset.service.js
@@ -0,0 +1,416 @@
+/**
+ * Discovery Phase 2: change sets - review, approve and apply Phase 1 differences to NetBox.
+ *
+ * Safety rules
+ *  - Writing to NetBox is OFF until an admin turns on "Allow writing to NetBox" (setting
+ *    discovery_netbox_write). Change sets can be built and reviewed while it is off.
+ *  - Only changes with status 'approved' are applied ('auto' policy = approved when created).
+ *  - Before each write the current NetBox value is read again. If it is no longer what the report
+ *    saw, the change is marked 'stale' and not applied. If it already has the new value, the
+ *    change is marked applied without writing (idempotent).
+ *  - The first NetBox error stops the run; the change set becomes 'partial' and can be applied
+ *    again later (applied changes are not repeated).
+ *  - Nothing is ever deleted. Every write is recorded in the audit log (DISCOVERY_APPLY).
+ */
+const crypto = require('crypto');
+const { db } = require('./discovery.db');
+const svc = require('./discovery.service');
+const inventory = require('./inventory.service');
+const { planChanges, normalizePolicies, KINDS, POLICY_KEYS } = require('./changeset.plan');
+const { netboxRequest, netboxFetchAll, clearNetboxMetadataCache } = require('../../services/netbox.service');
+const { getSetting, setSetting } = require('../../services/settings.service');
+const { recordAuditLog } = require('../../services/auditLog.service');
+
+const { DiscoveryError } = svc;
+const KEEP = 30;
+const now = () => Date.now();
+const J = (v) => JSON.stringify(v ?? null);
+const P = (s) => {
+  try {
+    return JSON.parse(s);
+  } catch (_) {
+    return null;
+  }
+};
+
+// ------------------------------------------------------------------ policies + write switch
+function getPolicies() {
+  return {
+    policies: normalizePolicies(P(getSetting('discovery_policies', '{}')) || {}),
+    writeEnabled: getSetting('discovery_netbox_write', '0') === '1'
+  };
+}
+
+function updatePolicies(body = {}) {
+  if (body.policies !== undefined) {
+    if (typeof body.policies !== 'object' || body.policies === null) throw new DiscoveryError('policies must be an object');
+    for (const [k, v] of Object.entries(body.policies)) {
+      if (!POLICY_KEYS.includes(k)) throw new DiscoveryError(`Unknown policy "${k}"`);
+      if (!['auto', 'approve', 'ignore'].includes(v)) throw new DiscoveryError(`Policy "${k}" must be auto, approve or ignore`);
+    }
+    setSetting('discovery_policies', JSON.stringify(normalizePolicies({ ...getPolicies().policies, ...body.policies })));
+  }
+  if (body.writeEnabled !== undefined) setSetting('discovery_netbox_write', body.writeEnabled ? '1' : '0');
+  return getPolicies();
+}
+
+// ------------------------------------------------------------------ change sets
+function changeToPublic(c) {
+  return {
+    id: c.id,
+    seq: c.seq,
+    kind: c.kind,
+    label: KINDS[c.kind]?.label || c.kind,
+    policy: c.policy,
+    targetId: c.target_id,
+    targetName: c.target_name,
+    netboxDeviceId: c.netbox_device_id,
+    netboxName: c.netbox_name,
+    field: c.field,
+    current: P(c.current_json),
+    proposed: P(c.proposed_json),
+    status: c.status,
+    decidedBy: c.decided_by,
+    decidedAt: c.decided_at,
+    appliedAt: c.applied_at,
+    result: c.result
+  };
+}
+
+function setToPublic(row) {
+  if (!row) return null;
+  const counts = Object.fromEntries(
+    db.prepare('SELECT status, COUNT(*) AS c FROM discovery_changes WHERE changeset_id = ? GROUP BY status').all(row.id).map((r) => [r.status, r.c])
+  );
+  const run = db.prepare('SELECT scope_label, created_at FROM discovery_runs WHERE id = ?').get(row.run_id);
+  return {
+    id: row.id,
+    runId: row.run_id,
+    runLabel: run ? `${run.scope_label} · ${new Date(run.created_at).toISOString().slice(0, 16).replace('T', ' ')}` : '(deleted run)',
+    status: row.status,
+    createdBy: row.created_by,
+    createdAt: row.created_at,
+    appliedBy: row.applied_by,
+    appliedAt: row.applied_at,
+    policies: P(row.policies_json),
+    ignored: row.ignored,
+    truncated: row.truncated,
+    counts: {
+      pending: counts.pending || 0,
+      approved: counts.approved || 0,
+      rejected: counts.rejected || 0,
+      applied: counts.applied || 0,
+      failed: counts.failed || 0,
+      stale: counts.stale || 0
+    },
+    total: Object.values(counts).reduce((a, b) => a + b, 0)
+  };
+}
+
+function getChangeset(id) {
+  const row = db.prepare('SELECT * FROM discovery_changesets WHERE id = ?').get(id);
+  if (!row) throw new DiscoveryError('Change set not found', 404);
+  return {
+    ...setToPublic(row),
+    skipped: P(row.skipped_json) || [],
+    changes: db.prepare('SELECT * FROM discovery_changes WHERE changeset_id = ? ORDER BY seq').all(id).map(changeToPublic)
+  };
+}
+
+function listChangesets(limit = 20) {
+  const lim = Math.min(KEEP, Math.max(1, Number(limit) || 20));
+  return db.prepare('SELECT * FROM discovery_changesets ORDER BY created_at DESC LIMIT ?').all(lim).map(setToPublic);
+}
+
+function pruneChangesets() {
+  const old = db.prepare('SELECT id FROM discovery_changesets ORDER BY created_at DESC LIMIT -1 OFFSET ?').all(KEEP);
+  db.transaction(() => {
+    for (const { id } of old) {
+      db.prepare('DELETE FROM discovery_changes WHERE changeset_id = ?').run(id);
+      db.prepare('DELETE FROM discovery_changesets WHERE id = ?').run(id);
+    }
+  })();
+}
+
+async function createChangeset(runId, username) {
+  const run = db.prepare('SELECT * FROM discovery_runs WHERE id = ?').get(runId);
+  if (!run) throw new DiscoveryError('Run not found', 404);
+  if (run.status === 'running') throw new DiscoveryError('Wait until the run has finished', 409);
+  // compare again with current NetBox data: the change set must start from what NetBox has now
+  const report = await inventory.buildReport(runId, { refresh: true });
+  if (report.netbox.error) throw new DiscoveryError(report.netbox.error, 502);
+  const { policies } = getPolicies();
+  const plan = planChanges(report.rows, policies);
+
+  const id = crypto.randomUUID();
+  const t = now();
+  db.transaction(() => {
+    // an older draft of any run would propose the same writes twice: retire it
+    db.prepare("UPDATE discovery_changesets SET status = 'discarded' WHERE status = 'draft'").run();
+    db.prepare(
+      `INSERT INTO discovery_changesets (id, run_id, status, created_by, created_at, policies_json, skipped_json, ignored, truncated)
+       VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?)`
+    ).run(id, runId, username || '', t, J(policies), J(plan.skipped), plan.ignored, plan.truncated);
+    const ins = db.prepare(
+      `INSERT INTO discovery_changes (id, changeset_id, seq, kind, policy, target_id, target_name, netbox_device_id, netbox_name, field,
+        current_json, proposed_json, status, decided_by, decided_at)
+       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
+    );
+    plan.changes.forEach((c, i) => {
+      const auto = c.policy === 'auto';
+      ins.run(
+        crypto.randomUUID(), id, i + 1, c.kind, c.policy, c.targetId, c.targetName || '', c.netboxDeviceId, c.netboxName || '',
+        c.field || '', J(c.current), J(c.proposed), auto ? 'approved' : 'pending', auto ? 'policy:auto' : '', auto ? t : null
+      );
+    });
+  })();
+  pruneChangesets();
+  return getChangeset(id);
+}
+
+function decide(changesetId, { ids, decision }, username) {
+  const set = db.prepare('SELECT * FROM discovery_changesets WHERE id = ?').get(changesetId);
+  if (!set) throw new DiscoveryError('Change set not found', 404);
+  if (!['draft', 'partial'].includes(set.status)) throw new DiscoveryError(`Change set is ${set.status}`, 409);
+  const status = { approve: 'approved', reject: 'rejected', reset: 'pending' }[decision];
+  if (!status) throw new DiscoveryError('decision must be approve, reject or reset');
+  if (!Array.isArray(ids) || !ids.length) throw new DiscoveryError('ids must be a non-empty array');
+  const t = now();
+  const upd = db.prepare(
+    `UPDATE discovery_changes SET status = ?, decided_by = ?, decided_at = ?
+     WHERE id = ? AND changeset_id = ? AND status IN ('pending', 'approved', 'rejected', 'stale', 'failed')`
+  );
+  let changed = 0;
+  db.transaction(() => {
+    for (const cid of ids.slice(0, 500)) changed += upd.run(status, username || '', t, String(cid), changesetId).changes;
+  })();
+  return { ...getChangeset(changesetId), changed };
+}
+
+function discard(changesetId) {
+  const set = db.prepare('SELECT * FROM discovery_changesets WHERE id = ?').get(changesetId);
+  if (!set) throw new DiscoveryError('Change set not found', 404);
+  if (set.status === 'applying') throw new DiscoveryError('Change set is being applied', 409);
+  db.prepare("UPDATE discovery_changesets SET status = 'discarded' WHERE id = ?").run(changesetId);
+  return getChangeset(changesetId);
+}
+
+// ------------------------------------------------------------------ NetBox writes
+const nbGet = (path) => netboxRequest(path);
+const nbWrite = (path, method, body) => netboxRequest(path, null, 0, { method, body });
+const slugify = (s) =>
+  String(s)
+    .toLowerCase()
+    .replace(/[^a-z0-9]+/g, '-')
+    .replace(/^-+|-+$/g, '')
+    .slice(0, 100) || 'item';
+const q = encodeURIComponent;
+const sameSerial = (a, b) => String(a || '').trim().toUpperCase() === String(b || '').trim().toUpperCase();
+
+class Stale extends Error {}
+class Blocked extends Error {}
+
+async function findDeviceType(model) {
+  for (const f of ['part_number__ie', 'model__ie', 'slug']) {
+    const v = f === 'slug' ? slugify(model) : model;
+    const list = await netboxFetchAll(`/dcim/device-types/?${f}=${q(v)}`);
+    if (list.length === 1) return list[0];
+    if (list.length > 1) throw new Blocked(`${list.length} NetBox device types match "${model}"; choose by hand`);
+  }
+  return null;
+}
+
+async function ensureDeviceType(model, manufacturerName, notes) {
+  const found = await findDeviceType(model);
+  if (found) return { type: found, created: false };
+  if (!manufacturerName) throw new Blocked(`No NetBox device type matches "${model}" and the manufacturer is unknown`);
+  let man = (await netboxFetchAll(`/dcim/manufacturers/?name__ie=${q(manufacturerName)}`))[0];
+  if (!man) {
+    man = await nbWrite('/dcim/manufacturers/', 'POST', { name: manufacturerName, slug: slugify(manufacturerName) });
+    notes.push(`manufacturer "${manufacturerName}" created (#${man.id})`);
+  }
+  const type = await nbWrite('/dcim/device-types/', 'POST', {
+    manufacturer: man.id,
+    model,
+    slug: slugify(model),
+    part_number: model,
+    u_height: 1,
+    comments: 'Created by TopoForge Discovery. Add interface templates if you need them.'
+  });
+  notes.push(`device type "${model}" created (#${type.id})`);
+  return { type, created: true };
+}
+
+async function createDevice(payload) {
+  try {
+    return await nbWrite('/dcim/devices/', 'POST', payload);
+  } catch (err) {
+    // NetBox < 3.6 calls the field device_role
+    if (/(^|\W)role\b/.test(err.message) && /device_role/.test(err.message)) {
+      const legacy = { ...payload, device_role: payload.role };
+      delete legacy.role;
+      return nbWrite('/dcim/devices/', 'POST', legacy);
+    }
+    throw err;
+  }
+}
+
+async function assertSerialFree(serial, allow = () => false) {
+  const owners = await netboxFetchAll(`/dcim/devices/?serial=${q(serial)}`);
+  const other = owners.find((d) => !allow(d));
+  if (other) throw new Blocked(`Serial ${serial} is already on NetBox device "${other.name}" (#${other.id})`);
+  return owners;
+}
+
+/** Returns a short result text. Throws Stale (someone changed NetBox) or Blocked (needs a person). */
+async function applyOne(c) {
+  const cur = P(c.current_json);
+  const next = P(c.proposed_json);
+  const notes = [];
+
+  if (c.kind === 'target.link') {
+    const t = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(c.target_id);
+    if (!t) throw new Blocked('Target no longer exists');
+    if (Number(t.netbox_device_id) === Number(next.id)) return 'already linked';
+    if ((t.netbox_device_id ?? null) !== (cur ?? null)) throw new Stale('Target was linked to another device meanwhile');
+    await nbGet(`/dcim/devices/${next.id}/`); // must still exist
+    db.prepare('UPDATE discovery_targets SET netbox_device_id = ?, updated_at = ? WHERE id = ?').run(next.id, now(), t.id);
+    return `linked to "${next.name}" (#${next.id})`;
+  }
+
+  const dev = await nbGet(`/dcim/devices/${c.netbox_device_id}/`);
+
+  if (c.kind === 'device.custom_field') {
+    const have = dev.custom_fields?.[c.field] ?? null;
+    if (String(have ?? '') === String(next)) return 'already set';
+    if (String(have ?? '') !== String(cur ?? '')) throw new Stale(`NetBox now has "${have ?? ''}"`);
+    await nbWrite(`/dcim/devices/${dev.id}/`, 'PATCH', { custom_fields: { [c.field]: next } });
+    return `${c.field}: "${cur ?? ''}" → "${next}"`;
+  }
+
+  if (c.kind === 'device.serial') {
+    if (sameSerial(dev.serial, next)) return 'already set';
+    if (String(dev.serial || '') !== String(cur || '')) throw new Stale(`NetBox now has serial "${dev.serial || ''}"`);
+    await assertSerialFree(next, (d) => d.id === dev.id);
+    await nbWrite(`/dcim/devices/${dev.id}/`, 'PATCH', { serial: next });
+    return `serial: "${cur || ''}" → "${next}"`;
+  }
+
+  if (c.kind === 'device.device_type') {
+    const { type } = await ensureDeviceType(next.model, next.manufacturer, notes);
+    if (dev.device_type?.id === type.id) return ['already set', ...notes].join('; ');
+    const t = (await netboxFetchAll(`/dcim/device-types/?id=${dev.device_type?.id}`))[0];
+    const haveText = t?.part_number || t?.model || dev.device_type?.model;
+    if (String(haveText || '') !== String(cur || '')) throw new Stale(`NetBox device type is now "${haveText}"`);
+    await nbWrite(`/dcim/devices/${dev.id}/`, 'PATCH', { device_type: type.id });
+    return [`device type → "${type.model}" (#${type.id})`, ...notes].join('; ');
+  }
+
+  if (c.kind === 'vc.create') {
+    if (dev.virtual_chassis) {
+      if (String(dev.virtual_chassis.name).toLowerCase() === String(next.name).toLowerCase()) return 'already in this virtual chassis';
+      throw new Stale(`Device is now in virtual chassis "${dev.virtual_chassis.name}"`);
+    }
+    let vc = (await netboxFetchAll(`/dcim/virtual-chassis/?name__ie=${q(next.name)}`))[0];
+    if (vc && vc.member_count > 0) throw new Blocked(`A virtual chassis named "${next.name}" already exists with members`);
+    if (!vc) vc = await nbWrite('/dcim/virtual-chassis/', 'POST', { name: next.name });
+    await nbWrite(`/dcim/devices/${dev.id}/`, 'PATCH', { virtual_chassis: vc.id, vc_position: next.masterPosition });
+    await nbWrite(`/dcim/virtual-chassis/${vc.id}/`, 'PATCH', { master: dev.id });
+    return `virtual chassis "${next.name}" (#${vc.id}) created; "${dev.name}" is position ${next.masterPosition} and master`;
+  }
+
+  if (c.kind === 'vc.member_create' || c.kind === 'device.create') {
+    const inVc = c.kind === 'vc.member_create';
+    if (inVc && !dev.virtual_chassis) throw new Blocked('Device is not in a virtual chassis (approve and apply "Create virtual chassis" first)');
+    const owners = await netboxFetchAll(`/dcim/devices/?serial=${q(next.serial)}`);
+    if (owners.length) {
+      const same = owners.find((d) => d.name === next.name && (!inVc || d.virtual_chassis?.id === dev.virtual_chassis.id));
+      if (same) return `already exists (#${same.id})`;
+      throw new Blocked(`Serial ${next.serial} is already on NetBox device "${owners[0].name}" (#${owners[0].id})`);
+    }
+    const sameName = await netboxFetchAll(`/dcim/devices/?name=${q(next.name)}&site_id=${dev.site?.id}`);
+    if (sameName.length) throw new Blocked(`A device named "${next.name}" already exists in this site`);
+    let typeId = dev.device_type?.id;
+    if (next.model) {
+      const found = await findDeviceType(next.model);
+      if (found) typeId = found.id;
+      else if (!inVc) typeId = (await ensureDeviceType(next.model, dev.device_type?.manufacturer?.name, notes)).type.id;
+      else notes.push(`no device type for "${next.model}", used the master's type`);
+    }
+    const role = dev.role || dev.device_role;
+    const payload = {
+      name: next.name,
+      device_type: typeId,
+      role: role?.id,
+      site: dev.site?.id,
+      status: 'active',
+      serial: next.serial,
+      comments: `Created by TopoForge Discovery from "${dev.name}"${inVc ? ` (member ${next.position})` : ` (FEX ${next.fex})`}.`
+    };
+    if (dev.platform?.id && inVc) payload.platform = dev.platform.id;
+    if (dev.tenant?.id) payload.tenant = dev.tenant.id;
+    if (dev.location?.id) payload.location = dev.location.id;
+    if (inVc) {
+      payload.virtual_chassis = dev.virtual_chassis.id;
+      payload.vc_position = next.position;
+    }
+    const created = await createDevice(payload);
+    return [`device "${next.name}" (#${created.id}) created${inVc ? ` at position ${next.position}` : ''}`, ...notes].join('; ');
+  }
+
+  throw new Blocked(`Unknown change kind ${c.kind}`);
+}
+
+const applying = new Set();
+
+async function applyChangeset(id, user = {}) {
+  if (!getPolicies().writeEnabled) {
+    throw new DiscoveryError('Writing to NetBox is turned off. Turn on "Allow writing to NetBox" in the Changes tab first.', 409);
+  }
+  const set = db.prepare('SELECT * FROM discovery_changesets WHERE id = ?').get(id);
+  if (!set) throw new DiscoveryError('Change set not found', 404);
+  if (!['draft', 'partial'].includes(set.status) || applying.has(id)) throw new DiscoveryError(`Change set is ${set.status}`, 409);
+  const todo = db.prepare("SELECT * FROM discovery_changes WHERE changeset_id = ? AND status = 'approved' ORDER BY seq").all(id);
+  if (!todo.length) throw new DiscoveryError('No approved changes to apply');
+
+  applying.add(id);
+  db.prepare("UPDATE discovery_changesets SET status = 'applying' WHERE id = ?").run(id);
+  const mark = db.prepare('UPDATE discovery_changes SET status = ?, result = ?, applied_at = ? WHERE id = ?');
+  let stoppedBy = null;
+  try {
+    for (const c of todo) {
+      try {
+        const result = await applyOne(c);
+        mark.run('applied', result, now(), c.id);
+        recordAuditLog({
+          username: user.username,
+          userRole: user.role,
+          ipAddress: user.ip,
+          category: 'discovery',
+          action: 'DISCOVERY_APPLY',
+          targetName: c.netbox_name || c.target_name,
+          details: `${KINDS[c.kind]?.label || c.kind}: ${result}`
+        });
+      } catch (err) {
+        if (err instanceof Stale) {
+          mark.run('stale', `Not applied: ${err.message}`, null, c.id);
+        } else if (err instanceof Blocked) {
+          mark.run('failed', err.message, null, c.id);
+        } else {
+          // NetBox or network error: stop here, the rest stays approved for a later retry
+          mark.run('failed', err.message, null, c.id);
+          stoppedBy = err.message;
+          break;
+        }
+      }
+    }
+  } finally {
+    applying.delete(id);
+    clearNetboxMetadataCache();
+    const open = db.prepare("SELECT COUNT(*) AS c FROM discovery_changes WHERE changeset_id = ? AND status IN ('pending', 'approved', 'failed', 'stale')").get(id).c;
+    db.prepare('UPDATE discovery_changesets SET status = ?, applied_by = ?, applied_at = ? WHERE id = ?').run(open ? 'partial' : 'applied', user.username || '', now(), id);
+  }
+  return { ...getChangeset(id), stoppedBy };
+}
+
+module.exports = { getPolicies, updatePolicies, createChangeset, getChangeset, listChangesets, decide, discard, applyChangeset, applyOne, Stale, Blocked };
diff --git a/backend/modules/discovery/discovery.db.js b/backend/modules/discovery/discovery.db.js
index 7ba3c81..bf48983 100644
--- a/backend/modules/discovery/discovery.db.js
+++ b/backend/modules/discovery/discovery.db.js
@@ -85,6 +85,45 @@ db.exec(`
     PRIMARY KEY (run_id, job_id)
   );
   CREATE INDEX IF NOT EXISTS idx_discovery_run_jobs_job ON discovery_run_jobs(job_id);
+
+  -- Phase 2: proposed NetBox changes built from a run's report, applied after approval
+  CREATE TABLE IF NOT EXISTS discovery_changesets (
+    id TEXT PRIMARY KEY,
+    run_id TEXT NOT NULL,
+    status TEXT NOT NULL CHECK (status IN ('draft', 'applying', 'applied', 'partial', 'discarded')),
+    created_by TEXT DEFAULT '',
+    created_at INTEGER NOT NULL,
+    applied_by TEXT DEFAULT '',
+    applied_at INTEGER,
+    policies_json TEXT NOT NULL DEFAULT '{}',
+    skipped_json TEXT NOT NULL DEFAULT '[]',
+    ignored INTEGER NOT NULL DEFAULT 0,
+    truncated INTEGER NOT NULL DEFAULT 0
+  );
+  CREATE INDEX IF NOT EXISTS idx_discovery_changesets_created ON discovery_changesets(created_at);
+
+  CREATE TABLE IF NOT EXISTS discovery_changes (
+    id TEXT PRIMARY KEY,
+    changeset_id TEXT NOT NULL,
+    seq INTEGER NOT NULL,
+    kind TEXT NOT NULL,
+    policy TEXT NOT NULL,
+    target_id TEXT,
+    target_name TEXT DEFAULT '',
+    netbox_device_id INTEGER,
+    netbox_name TEXT DEFAULT '',
+    field TEXT DEFAULT '',
+    current_json TEXT,
+    proposed_json TEXT NOT NULL,
+    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'applied', 'failed', 'stale')),
+    decided_by TEXT DEFAULT '',
+    decided_at INTEGER,
+    applied_at INTEGER,
+    result TEXT DEFAULT ''
+  );
+  CREATE INDEX IF NOT EXISTS idx_discovery_changes_set ON discovery_changes(changeset_id, seq);
 `);
+// a crash or restart during apply leaves 'applying': nothing is running any more
+db.prepare("UPDATE discovery_changesets SET status = 'partial' WHERE status = 'applying'").run();
 
 module.exports = { db };
diff --git a/backend/modules/discovery/discovery.routes.js b/backend/modules/discovery/discovery.routes.js
index 85ba580..b7edf4d 100644
--- a/backend/modules/discovery/discovery.routes.js
+++ b/backend/modules/discovery/discovery.routes.js
@@ -58,6 +58,19 @@ router.get('/runs/:id/report.csv', wrapAsync(async (req, res) => {
   return undefined;
 }));
 
+// ---- Phase 2: change sets (review, approve, apply to NetBox)
+const changesets = require('./changeset.service');
+router.get('/policies', wrap(() => changesets.getPolicies()));
+router.put('/policies', wrap((req) => changesets.updatePolicies(req.body || {})));
+router.get('/changesets', wrap((req) => changesets.listChangesets(req.query.limit)));
+router.post('/changesets', wrapAsync((req) => changesets.createChangeset(String(req.body?.runId || ''), req.user?.username)));
+router.get('/changesets/:id', wrap((req) => changesets.getChangeset(req.params.id)));
+router.post('/changesets/:id/decide', wrap((req) => changesets.decide(req.params.id, req.body || {}, req.user?.username)));
+router.post('/changesets/:id/discard', wrap((req) => changesets.discard(req.params.id)));
+router.post('/changesets/:id/apply', wrapAsync((req) =>
+  changesets.applyChangeset(req.params.id, { username: req.user?.username, role: req.user?.role, ip: req.ip })
+));
+
 router.get('/jobs', wrap((req) => svc.listJobs({ targetId: req.query.targetId, limit: req.query.limit })));
 router.get('/jobs/:id', wrap((req) => {
   const job = svc.getJob(req.params.id, { withResult: true });
diff --git a/backend/modules/discovery/inventory.compare.js b/backend/modules/discovery/inventory.compare.js
index 65c036d..01c99a8 100644
--- a/backend/modules/discovery/inventory.compare.js
+++ b/backend/modules/discovery/inventory.compare.js
@@ -88,6 +88,8 @@ function compareDevice({ target, job, facts, nb, index, netboxError = null }) {
 
   if (!nb) {
     const owners = serialOwners(dev.serial);
+    // Phase 2 can link the target when exactly one NetBox device has this serial
+    if (owners.length === 1) row.suggestedLink = { id: owners[0].id, name: owners[0].name };
     const hint = owners.length ? ` NetBox device "${owners[0].name}" (#${owners[0].id}) has this serial; link the target to it.` : '';
     add(
       'unlinked',
diff --git a/backend/services/auditLog.service.js b/backend/services/auditLog.service.js
index 6449930..4ed1882 100644
--- a/backend/services/auditLog.service.js
+++ b/backend/services/auditLog.service.js
@@ -347,6 +347,15 @@ function buildAuditEvent(req, res, preState) {
   if (resource === 'internal') return null;
   if (resource === 'discovery') {
     const what = subPath || 'discovery';
+    if (subPath === 'policies') {
+      return { category: 'discovery', action: 'CONFIG', targetName: 'discovery policies', details: `Discovery policies updated${body.writeEnabled !== undefined ? ` (writing to NetBox ${body.writeEnabled ? 'ON' : 'OFF'})` : ''}` };
+    }
+    if (subPath === 'changesets') {
+      const step = parts[3] || 'create';
+      const action = { create: 'CHANGESET_CREATE', decide: 'CHANGESET_REVIEW', apply: 'CHANGESET_APPLY', discard: 'CHANGESET_DISCARD' }[step] || 'CHANGESET';
+      const detail = step === 'decide' ? `${body.decision || ''} ${Array.isArray(body.ids) ? body.ids.length : 0} change(s)` : step;
+      return { category: 'discovery', action, targetName: parts[2] || 'change set', details: `Discovery change set: ${detail}` };
+    }
     if (subPath === 'runs') {
       const cancel = parts[3] === 'cancel';
       const scope = body.scope || (cancel ? 'run' : 'inventory');
diff --git a/frontend/src/components/modals/ChangesTab.jsx b/frontend/src/components/modals/ChangesTab.jsx
new file mode 100644
index 0000000..00ba9b7
--- /dev/null
+++ b/frontend/src/components/modals/ChangesTab.jsx
@@ -0,0 +1,348 @@
+import React, { useCallback, useEffect, useMemo, useState } from 'react';
+import { Loader2, Check, X, Upload, Trash2, ShieldAlert, Settings2, ChevronDown, ChevronRight, RotateCcw } from 'lucide-react';
+import { apiFetch } from '../../api/client';
+
+// Phase 2: review and apply change sets built from an inventory run. Writes to NetBox only
+// after approval, only while "Allow writing to NetBox" is on, and never deletes anything.
+const POLICY_LABELS = {
+  os_version: 'OS version (custom field)',
+  serial: 'Serial',
+  device_type: 'Device type (model)',
+  members: 'Stack / HA members (virtual chassis)',
+  fex: 'FEX as new devices',
+  link: 'Link unlinked targets'
+};
+const STATUS_CLS = {
+  pending: 'bg-neutral-700/40 border-neutral-600 text-neutral-300',
+  approved: 'bg-sky-500/15 border-sky-500/40 text-sky-300',
+  rejected: 'bg-neutral-800 border-neutral-700 text-neutral-500 line-through',
+  applied: 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300',
+  failed: 'bg-red-500/15 border-red-500/40 text-red-300',
+  stale: 'bg-amber-500/15 border-amber-500/40 text-amber-300'
+};
+const SET_CLS = {
+  draft: 'text-sky-300',
+  applying: 'text-violet-300',
+  applied: 'text-emerald-300',
+  partial: 'text-amber-300',
+  discarded: 'text-neutral-500'
+};
+const inputCls = 'px-2.5 py-1.5 rounded-lg bg-[#1b1b1e] border border-neutral-700 text-xs text-neutral-100 focus:outline-none focus:border-violet-500';
+const btn = 'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-40';
+const btnGrey = `${btn} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`;
+
+async function api(path, options = {}) {
+  const resp = await apiFetch(`/discovery${path}`, { ...options, body: options.body ? JSON.stringify(options.body) : undefined });
+  const data = await resp.json().catch(() => ({}));
+  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
+  return data;
+}
+
+const show = (v) => (v === null || v === undefined || v === '' ? <span className="text-neutral-600">(empty)</span> : String(v));
+function proposedText(c) {
+  const p = c.proposed || {};
+  switch (c.kind) {
+    case 'target.link':
+      return `${p.name} (#${p.id})`;
+    case 'device.device_type':
+      return `${p.model}${p.manufacturer ? ` · ${p.manufacturer}` : ''}`;
+    case 'vc.create':
+      return `VC “${p.name}”, this device at position ${p.masterPosition}`;
+    case 'vc.member_create':
+      return `${p.name} · ${p.serial} · position ${p.position}${p.model ? ` · ${p.model}` : ''}`;
+    case 'device.create':
+      return `${p.name} · ${p.serial}${p.model ? ` · ${p.model}` : ''}`;
+    default:
+      return typeof p === 'object' ? JSON.stringify(p) : String(p);
+  }
+}
+
+function PolicyPanel({ onToast }) {
+  const [open, setOpen] = useState(false);
+  const [data, setData] = useState(null);
+  const [busy, setBusy] = useState(false);
+  const load = useCallback(() => api('/policies').then(setData).catch((e) => onToast?.(e.message, 'error')), [onToast]);
+  useEffect(() => {
+    load();
+  }, [load]);
+  if (!data) return null;
+  const save = async (patch) => {
+    setBusy(true);
+    try {
+      setData(await api('/policies', { method: 'PUT', body: patch }));
+      onToast?.('Discovery policies saved', 'success');
+    } catch (e) {
+      onToast?.(e.message, 'error');
+    } finally {
+      setBusy(false);
+    }
+  };
+  return (
+    <div className="rounded-xl bg-[#1e1e22] border border-neutral-800">
+      <button type="button" onClick={() => setOpen(!open)} className="w-full flex items-center gap-2 px-3 py-2.5 text-xs text-neutral-200">
+        {open ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
+        <Settings2 className="w-3.5 h-3.5 text-neutral-400" /> Policies & safety
+        <span className={`ml-auto px-2 py-0.5 rounded border text-[10px] ${data.writeEnabled ? 'border-emerald-500/40 text-emerald-300 bg-emerald-500/10' : 'border-neutral-600 text-neutral-400'}`}>
+          Writing to NetBox: {data.writeEnabled ? 'ON' : 'OFF'}
+        </span>
+      </button>
+      {open && (
+        <div className="px-3 pb-3 space-y-3">
+          <label className="flex items-start gap-2 text-xs text-neutral-200">
+            <input type="checkbox" className="mt-0.5" checked={data.writeEnabled} disabled={busy} onChange={(e) => save({ writeEnabled: e.target.checked })} />
+            <span>
+              Allow writing to NetBox
+              <span className="block text-[10px] text-neutral-500">
+                Off: change sets can be built and reviewed, but Apply is refused. Turn it on after Phase 1 reports have been checked against the devices.
+              </span>
+            </span>
+          </label>
+          <div className="grid grid-cols-2 gap-x-4 gap-y-2">
+            {Object.entries(POLICY_LABELS).map(([k, label]) => (
+              <label key={k} className="flex items-center justify-between gap-2 text-xs text-neutral-300">
+                {label}
+                <select className={inputCls} value={data.policies[k]} disabled={busy} onChange={(e) => save({ policies: { [k]: e.target.value } })}>
+                  <option value="auto">Automatic</option>
+                  <option value="approve">Needs approval</option>
+                  <option value="ignore">Ignore</option>
+                </select>
+              </label>
+            ))}
+          </div>
+          <p className="text-[10px] text-neutral-500">
+            Automatic changes are pre-approved but still written only when you press Apply. Hostname, platform and serial conflicts are never changed. Nothing is ever deleted.
+          </p>
+        </div>
+      )}
+    </div>
+  );
+}
+
+export default function ChangesTab({ onToast, focusId }) {
+  const [sets, setSets] = useState([]);
+  const [setId, setSetId] = useState(focusId || '');
+  const [cs, setCs] = useState(null);
+  const [sel, setSel] = useState({});
+  const [busy, setBusy] = useState(false);
+  const [confirm, setConfirm] = useState(false);
+  const [writeEnabled, setWriteEnabled] = useState(false);
+
+  const loadList = useCallback(async () => {
+    try {
+      const [list, pol] = await Promise.all([api('/changesets'), api('/policies')]);
+      setSets(list);
+      setWriteEnabled(pol.writeEnabled);
+      setSetId((cur) => cur || list[0]?.id || '');
+    } catch (e) {
+      onToast?.(e.message, 'error');
+    }
+  }, [onToast]);
+  useEffect(() => {
+    loadList();
+  }, [loadList]);
+  useEffect(() => {
+    if (focusId) setSetId(focusId);
+  }, [focusId]);
+
+  const load = useCallback(async (id) => {
+    if (!id) return setCs(null);
+    try {
+      setCs(await api(`/changesets/${id}`));
+    } catch (e) {
+      onToast?.(e.message, 'error');
+    }
+  }, [onToast]);
+  useEffect(() => {
+    setSel({});
+    setConfirm(false);
+    load(setId);
+  }, [setId, load]);
+
+  const editable = cs && ['draft', 'partial'].includes(cs.status);
+  const selected = useMemo(() => Object.keys(sel).filter((k) => sel[k]), [sel]);
+  const pendingIds = useMemo(() => (cs?.changes || []).filter((c) => c.status === 'pending').map((c) => c.id), [cs]);
+  const approvedCount = cs?.counts.approved || 0;
+
+  const decide = async (ids, decision) => {
+    if (!ids.length) return;
+    try {
+      setCs(await api(`/changesets/${cs.id}/decide`, { method: 'POST', body: { ids, decision } }));
+      setSel({});
+    } catch (e) {
+      onToast?.(e.message, 'error');
+    }
+  };
+  const apply = async () => {
+    setBusy(true);
+    setConfirm(false);
+    try {
+      const r = await api(`/changesets/${cs.id}/apply`, { method: 'POST' });
+      setCs(r);
+      const msg = `${r.counts.applied} applied${r.counts.stale ? ` · ${r.counts.stale} stale` : ''}${r.counts.failed ? ` · ${r.counts.failed} failed` : ''}`;
+      onToast?.(r.stoppedBy ? `Stopped on a NetBox error: ${r.stoppedBy}` : msg, r.stoppedBy || r.counts.failed ? 'error' : 'success');
+      loadList();
+    } catch (e) {
+      onToast?.(e.message, 'error');
+      load(cs.id);
+    } finally {
+      setBusy(false);
+    }
+  };
+  const discard = async () => {
+    try {
+      setCs(await api(`/changesets/${cs.id}/discard`, { method: 'POST' }));
+      loadList();
+    } catch (e) {
+      onToast?.(e.message, 'error');
+    }
+  };
+
+  return (
+    <div className="space-y-3">
+      <PolicyPanel onToast={(m, t) => { onToast?.(m, t); api('/policies').then((p) => setWriteEnabled(p.writeEnabled)).catch(() => {}); }} />
+
+      {!sets.length && (
+        <div className="text-xs text-neutral-500 py-8 text-center">
+          No change set yet. Open the Inventory tab, pick a finished run and press “Create change set”.
+        </div>
+      )}
+
+      {sets.length > 0 && (
+        <div className="flex flex-wrap items-center gap-2">
+          <select className={`${inputCls} min-w-[320px]`} value={setId} onChange={(e) => setSetId(e.target.value)}>
+            {sets.map((s) => (
+              <option key={s.id} value={s.id}>
+                {new Date(s.createdAt).toLocaleString()} · {s.runLabel} · {s.status} · {s.total} change(s)
+              </option>
+            ))}
+          </select>
+          {cs && <span className={`text-xs font-medium ${SET_CLS[cs.status]}`}>{cs.status}</span>}
+          {editable && (
+            <div className="flex items-center gap-1.5 ml-auto">
+              <button type="button" className={btnGrey} disabled={!selected.length} onClick={() => decide(selected, 'approve')}><Check className="w-3.5 h-3.5" /> Approve selected</button>
+              <button type="button" className={btnGrey} disabled={!selected.length} onClick={() => decide(selected, 'reject')}><X className="w-3.5 h-3.5" /> Reject selected</button>
+              <button type="button" className={btnGrey} disabled={!pendingIds.length} onClick={() => decide(pendingIds, 'approve')}><Check className="w-3.5 h-3.5" /> Approve all pending</button>
+              <button type="button" className={btnGrey} onClick={discard}><Trash2 className="w-3.5 h-3.5" /> Discard</button>
+              <button
+                type="button"
+                disabled={busy || !approvedCount || !writeEnabled}
+                title={writeEnabled ? '' : 'Turn on “Allow writing to NetBox” in Policies & safety'}
+                onClick={() => setConfirm(true)}
+                className={`${btn} bg-violet-600 hover:bg-violet-500 text-white`}
+              >
+                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />} Apply {approvedCount} approved
+              </button>
+            </div>
+          )}
+        </div>
+      )}
+
+      {confirm && (
+        <div className="flex items-center gap-3 text-xs text-amber-100 bg-amber-500/10 border border-amber-500/40 rounded-lg px-3 py-2">
+          <ShieldAlert className="w-4 h-4 text-amber-300" />
+          This writes {approvedCount} change(s) to NetBox. Each value is checked again before it is written.
+          <button type="button" className={`${btn} bg-amber-500 text-black hover:bg-amber-400 ml-auto`} onClick={apply}>Write to NetBox</button>
+          <button type="button" className={btnGrey} onClick={() => setConfirm(false)}>Cancel</button>
+        </div>
+      )}
+      {cs && !writeEnabled && editable && approvedCount > 0 && (
+        <p className="text-[11px] text-neutral-400">Writing to NetBox is off, so Apply is disabled. You can still review and approve.</p>
+      )}
+
+      {cs && (
+        <>
+          <div className="flex flex-wrap gap-1.5 text-[11px]">
+            {Object.entries(cs.counts).filter(([, n]) => n).map(([k, n]) => (
+              <span key={k} className={`px-2 py-0.5 rounded border ${STATUS_CLS[k]}`}>{k} {n}</span>
+            ))}
+            {cs.ignored > 0 && <span className="px-2 py-0.5 rounded border border-neutral-700 text-neutral-500">ignored by policy {cs.ignored}</span>}
+            {cs.truncated > 0 && <span className="px-2 py-0.5 rounded border border-amber-500/40 text-amber-300">{cs.truncated} more after this set (max 200)</span>}
+          </div>
+
+          {cs.changes.length > 0 && (
+            <div className="rounded-xl border border-neutral-800 overflow-hidden">
+              <table className="w-full text-[11px]">
+                <thead className="bg-[#1b1b1e] text-neutral-500 text-left">
+                  <tr>
+                    <th className="px-3 py-2 w-6">
+                      {editable && (
+                        <input
+                          type="checkbox"
+                          checked={selected.length > 0 && selected.length === cs.changes.filter((c) => !['applied'].includes(c.status)).length}
+                          onChange={(e) => setSel(e.target.checked ? Object.fromEntries(cs.changes.filter((c) => c.status !== 'applied').map((c) => [c.id, true])) : {})}
+                        />
+                      )}
+                    </th>
+                    <th className="font-normal py-2 pr-2">Device</th>
+                    <th className="font-normal py-2 pr-2">Change</th>
+                    <th className="font-normal py-2 pr-2">NetBox now</th>
+                    <th className="font-normal py-2 pr-2">Proposed</th>
+                    <th className="font-normal py-2 pr-2">Status</th>
+                    <th className="font-normal py-2 pr-3 w-16" />
+                  </tr>
+                </thead>
+                <tbody>
+                  {cs.changes.map((c) => (
+                    <tr key={c.id} className="border-t border-neutral-800 align-top">
+                      <td className="px-3 py-2">
+                        {editable && c.status !== 'applied' && (
+                          <input type="checkbox" checked={Boolean(sel[c.id])} onChange={(e) => setSel((s) => ({ ...s, [c.id]: e.target.checked }))} />
+                        )}
+                      </td>
+                      <td className="py-2 pr-2">
+                        <div className="text-white font-medium">{c.netboxName || c.targetName}</div>
+                        {c.netboxName && c.targetName !== c.netboxName && <div className="text-[10px] text-neutral-500">target {c.targetName}</div>}
+                      </td>
+                      <td className="py-2 pr-2 text-neutral-300">
+                        {c.label}
+                        <div className="text-[10px] text-neutral-500">{c.policy === 'auto' ? 'automatic' : 'needs approval'}</div>
+                      </td>
+                      <td className="py-2 pr-2 font-mono text-neutral-400">{c.kind.startsWith('vc.') || c.kind === 'device.create' ? '–' : show(c.current)}</td>
+                      <td className="py-2 pr-2 font-mono text-neutral-100">{proposedText(c)}</td>
+                      <td className="py-2 pr-2">
+                        <span className={`inline-block px-1.5 py-0.5 rounded border text-[10px] ${STATUS_CLS[c.status]}`}>{c.status}</span>
+                        {c.result && <div className={`text-[10px] mt-0.5 ${c.status === 'applied' ? 'text-neutral-500' : 'text-amber-300'}`}>{c.result}</div>}
+                      </td>
+                      <td className="py-2 pr-3">
+                        {editable && !['applied'].includes(c.status) && (
+                          <div className="flex gap-1">
+                            {c.status !== 'approved' && (
+                              <button type="button" title="Approve" onClick={() => decide([c.id], 'approve')} className="p-1 rounded hover:bg-neutral-700 text-sky-300"><Check className="w-3.5 h-3.5" /></button>
+                            )}
+                            {c.status !== 'rejected' && (
+                              <button type="button" title="Reject" onClick={() => decide([c.id], 'reject')} className="p-1 rounded hover:bg-neutral-700 text-neutral-400"><X className="w-3.5 h-3.5" /></button>
+                            )}
+                            {['rejected', 'stale', 'failed'].includes(c.status) && (
+                              <button type="button" title="Back to pending" onClick={() => decide([c.id], 'reset')} className="p-1 rounded hover:bg-neutral-700 text-neutral-400"><RotateCcw className="w-3.5 h-3.5" /></button>
+                            )}
+                          </div>
+                        )}
+                      </td>
+                    </tr>
+                  ))}
+                </tbody>
+              </table>
+            </div>
+          )}
+          {cs.changes.length === 0 && <div className="text-xs text-neutral-500 py-4 text-center">Nothing to change: NetBox already matches this run.</div>}
+
+          {cs.skipped.length > 0 && (
+            <div className="rounded-xl border border-neutral-800 p-3">
+              <div className="text-xs text-neutral-300 mb-1.5">Not changed automatically ({cs.skipped.length}) — needs a person</div>
+              <ul className="space-y-1 text-[11px]">
+                {cs.skipped.map((s, i) => (
+                  <li key={i} className="text-neutral-400">
+                    <span className="text-white">{s.targetName}</span> · <span className="font-mono text-fuchsia-300">{s.code}</span> · {s.message}
+                  </li>
+                ))}
+              </ul>
+            </div>
+          )}
+          <p className="text-[10px] text-neutral-500">
+            After applying, run the inventory again: a correct apply leaves nothing to change for those devices.
+          </p>
+        </>
+      )}
+    </div>
+  );
+}
diff --git a/frontend/src/components/modals/DiscoveryModal.jsx b/frontend/src/components/modals/DiscoveryModal.jsx
index 7fa12e3..3d73c12 100644
--- a/frontend/src/components/modals/DiscoveryModal.jsx
+++ b/frontend/src/components/modals/DiscoveryModal.jsx
@@ -14,10 +14,12 @@ import {
   Download,
   Save,
   ShieldCheck,
-  ClipboardList
+  ClipboardList,
+  GitPullRequestArrow
 } from 'lucide-react';
 import { apiFetch } from '../../api/client';
 import InventoryTab from './InventoryTab';
+import ChangesTab from './ChangesTab';
 
 const KIND_LABELS = { ssh: 'SSH', snmp_v2c: 'SNMP v2c', snmp_v3: 'SNMP v3', api_token: 'API token' };
 const DRIVER_LABELS = {
@@ -490,6 +492,7 @@ function TargetsTab({ targets, credentials, activeSite, reload, onToast }) {
 // ------------------------------------------------------------------ modal
 export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast }) {
   const [tab, setTab] = useState('targets');
+  const [focusChangeset, setFocusChangeset] = useState('');
   const [credentials, setCredentials] = useState([]);
   const [targets, setTargets] = useState([]);
   const [status, setStatus] = useState(null);
@@ -525,7 +528,7 @@ export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast })
             </div>
             <div>
               <h2 className="text-sm font-bold text-white tracking-wide">Device Discovery</h2>
-              <p className="text-[11px] text-neutral-400">Credentials, targets and read-only inventory · Phase 1</p>
+              <p className="text-[11px] text-neutral-400">Credentials, targets, inventory and NetBox changes · Phase 2</p>
             </div>
           </div>
           <div className="flex items-center gap-3">
@@ -544,7 +547,8 @@ export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast })
           {[
             ['targets', `Targets (${targets.length})`, Server],
             ['credentials', `Credentials (${credentials.length})`, KeyRound],
-            ['inventory', 'Inventory', ClipboardList]
+            ['inventory', 'Inventory', ClipboardList],
+            ['changes', 'Changes', GitPullRequestArrow]
           ].map(([key, label, Icon]) => (
             <button
               key={key}
@@ -562,7 +566,20 @@ export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast })
             <TargetsTab targets={targets} credentials={credentials} activeSite={activeSite} reload={reload} onToast={onToast} />
           )}
           {tab === 'credentials' && <CredentialsTab credentials={credentials} reload={reload} onToast={onToast} />}
-          {tab === 'inventory' && <InventoryTab activeSite={activeSite} targets={targets} status={status} onToast={onToast} />}
+          {tab === 'inventory' && (
+            <InventoryTab
+              activeSite={activeSite}
+              targets={targets}
+              status={status}
+              onToast={onToast}
+              onChangesetCreated={(id) => {
+                setFocusChangeset(id);
+                setTab('changes');
+                reload();
+              }}
+            />
+          )}
+          {tab === 'changes' && <ChangesTab onToast={onToast} focusId={focusChangeset} />}
         </div>
       </div>
     </div>
diff --git a/frontend/src/components/modals/InventoryTab.jsx b/frontend/src/components/modals/InventoryTab.jsx
index 2e163bb..dd3b8af 100644
--- a/frontend/src/components/modals/InventoryTab.jsx
+++ b/frontend/src/components/modals/InventoryTab.jsx
@@ -10,7 +10,8 @@ import {
   ExternalLink,
   AlertTriangle,
   Info,
-  Search
+  Search,
+  GitPullRequestArrow
 } from 'lucide-react';
 import { apiFetch } from '../../api/client';
 
@@ -129,7 +130,7 @@ function RowDetails({ row }) {
   );
 }
 
-export default function InventoryTab({ activeSite, targets, status, onToast }) {
+export default function InventoryTab({ activeSite, targets, status, onToast, onChangesetCreated }) {
   const [runs, setRuns] = useState([]);
   const [runId, setRunId] = useState('');
   const [run, setRun] = useState(null);
@@ -207,6 +208,19 @@ export default function InventoryTab({ activeSite, targets, status, onToast }) {
     }
   };
 
+  const createChangeset = async () => {
+    setBusy(true);
+    try {
+      const cs = await api('/changesets', { method: 'POST', body: { runId } });
+      onToast?.(`Change set created: ${cs.total} change(s), ${cs.counts.approved} automatic, ${cs.skipped.length} need a person`, 'success');
+      onChangesetCreated?.(cs.id);
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    } finally {
+      setBusy(false);
+    }
+  };
+
   const exportCsv = async () => {
     try {
       const resp = await apiFetch(`/discovery/runs/${runId}/report.csv`);
@@ -273,8 +287,8 @@ export default function InventoryTab({ activeSite, targets, status, onToast }) {
         </button>
       </div>
       <p className="text-[10px] text-neutral-500">
-        Read-only: the collector runs only <span className="font-mono">show</span> commands, SNMP reads and API GETs, and nothing is written to NetBox. Applying
-        changes comes in Phase 2.
+        Read-only: the collector runs only <span className="font-mono">show</span> commands, SNMP reads and API GETs. NetBox is changed only from the
+        Changes tab, after review.
       </p>
 
       {runs.length > 0 && (
@@ -295,6 +309,15 @@ export default function InventoryTab({ activeSite, targets, status, onToast }) {
           <button type="button" disabled={!report} onClick={exportCsv} className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`}>
             <FileDown className="w-3.5 h-3.5" /> CSV
           </button>
+          <button
+            type="button"
+            title="Turn the differences of this run into proposed NetBox changes (Phase 2)"
+            disabled={busy || !run || run.status === 'running'}
+            onClick={createChangeset}
+            className={`${btnCls} bg-violet-600/80 hover:bg-violet-500 text-white`}
+          >
+            <GitPullRequestArrow className="w-3.5 h-3.5" /> Create change set
+          </button>
           {run && (
             <div className="flex items-center gap-2 ml-auto text-[11px] text-neutral-400">
               {run.status === 'running' && <Loader2 className="w-3.5 h-3.5 animate-spin text-violet-400" />}
PATCH_EOF

echo "==> Dry run..."
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git apply --check "$PATCH_FILE"; MODE=git
else
  command -v patch >/dev/null 2>&1 || { echo "ERROR: install 'patch' (sudo apt install patch)." >&2; exit 1; }
  patch -p1 --dry-run --forward < "$PATCH_FILE" >/dev/null; MODE=patch
fi
echo "    OK"

mkdir -p "$BACKUP_DIR"
for f in "${FILES[@]}"; do mkdir -p "$BACKUP_DIR/$(dirname "$f")"; cp -p "$f" "$BACKUP_DIR/$f"; done
echo "==> Applying patch (backup: $BACKUP_DIR)"
if [[ $MODE == git ]]; then git apply "$PATCH_FILE"; else patch -p1 --forward --no-backup-if-mismatch < "$PATCH_FILE" >/dev/null; fi

echo "==> Syntax check"
for f in backend/modules/discovery/discovery.db.js backend/modules/discovery/discovery.routes.js \
         backend/modules/discovery/inventory.compare.js backend/modules/discovery/changeset.plan.js \
         backend/modules/discovery/changeset.service.js backend/services/auditLog.service.js; do node --check "$f"; done
echo "    OK"
echo "==> Planner self-test"
node backend/modules/discovery/changeset.plan.test.js | tail -1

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

 1) Deploy frontend + restart backend (the collector does not change in Phase 2)
      sudo cp -r frontend/dist/. /var/www/topoforge/
      sudo systemctl restart topoforge

 2) Writing to NetBox starts OFF. Build and review change sets first:
      Device Discovery > Inventory > pick a finished run > Create change set > Changes tab

 3) Only when the Phase 1 report has been checked against real devices:
      Changes > Policies & safety > Allow writing to NetBox
    Then approve, press Apply, confirm. A NetBox backup before the first real apply is wise:
      sudo -u postgres pg_dump netbox > ~/netbox-before-discovery.sql

 4) After applying, run the inventory again: applied devices should show Match and a new
    change set must not propose the same changes again.

Rollback: copy the files back from the backup folder, delete
backend/modules/discovery/changeset.plan.js, changeset.service.js, changeset.plan.test.js and
frontend/src/components/modals/ChangesTab.jsx, rebuild and restart. Changes already written to
NetBox stay (see the audit log, action DISCOVERY_APPLY, for what was written).
MSG
