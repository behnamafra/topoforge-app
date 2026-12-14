#!/usr/bin/env bash
# TopoForge - Device Discovery, Phase 0 (foundations)
#
#  Backend (Node)
#   - AES-256-GCM encryption at rest for secrets; existing plaintext NetBox token, Zabbix
#     token/password and auth secret are encrypted automatically on first start
#   - Discovery module: credential profiles, targets, job queue with leases, results
#   - Internal collector API (token + loopback only, refused when relayed by nginx)
#   - facts/v1 contract validation (no new npm dependencies)
#  Frontend
#   - User menu > Device Discovery (admin): credentials, targets, import site, Test
#  Collector (Python, new folder collector/)
#   - SNMP v2c/v3, Cisco IOS/IOS-XE/NX-OS + Junos over SSH, FortiGate REST
#   - systemd service, online and offline (wheels) installer
#
# Requires: topoforge-fix-sync.sh, topoforge-fix-sync-race.sh, topoforge-fix-netbox-delete.sh,
#           topoforge-ortho-routing.sh applied first.
# Usage:    cd ~/topoforge-app && bash topoforge-discovery-phase0.sh
set -euo pipefail
cd "${1:-$(pwd)}"

[[ -f backend/server.js && -d frontend/src ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
grep -q "const draftProtects" backend/routes/netbox.routes.js || { echo "ERROR: apply the three sync fix scripts first." >&2; exit 1; }
[[ -f frontend/src/utils/orthoRouter.js ]] || { echo "ERROR: apply topoforge-ortho-routing.sh first." >&2; exit 1; }
if [[ -f backend/services/crypto.service.js || -d collector ]]; then echo "Already applied (crypto.service.js or collector/ exists)."; exit 0; fi

BACKUP_DIR=".patch-backup-discovery-p0-$(date +%Y%m%d-%H%M%S)"
FILES=(backend/services/settings.service.js backend/services/auditLog.service.js backend/modules/index.js
       frontend/src/App.jsx frontend/src/components/layout/Navbar.jsx)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/backend/modules/discovery/discovery.db.js B/backend/modules/discovery/discovery.db.js
--- A/backend/modules/discovery/discovery.db.js	1970-01-01 00:00:00.000000000 +0000
+++ B/backend/modules/discovery/discovery.db.js	2026-12-10 20:44:37.736638149 +0000
@@ -0,0 +1,66 @@
+/**
+ * Discovery module schema (Phase 0).
+ * Created on module load; safe to run on every start.
+ */
+const { db } = require('../../db/database');
+
+db.exec(`
+  CREATE TABLE IF NOT EXISTS discovery_credentials (
+    id TEXT PRIMARY KEY,
+    name TEXT NOT NULL UNIQUE,
+    kind TEXT NOT NULL CHECK (kind IN ('ssh', 'snmp_v2c', 'snmp_v3', 'api_token')),
+    username TEXT DEFAULT '',
+    params_json TEXT DEFAULT '{}',     -- non-secret options (port, snmp v3 protocols, ...)
+    secret_enc TEXT DEFAULT '',        -- AES-GCM encrypted JSON (password, community, keys, token)
+    created_at INTEGER NOT NULL,
+    updated_at INTEGER NOT NULL
+  );
+
+  CREATE TABLE IF NOT EXISTS discovery_targets (
+    id TEXT PRIMARY KEY,
+    site_id TEXT,
+    node_id TEXT,
+    netbox_device_id INTEGER,
+    name TEXT NOT NULL,
+    mgmt_ip TEXT NOT NULL,
+    driver TEXT NOT NULL DEFAULT 'auto',
+    credential_id TEXT,
+    snmp_credential_id TEXT,
+    enabled INTEGER NOT NULL DEFAULT 1,
+    last_status TEXT DEFAULT '',
+    last_seen_at INTEGER,
+    last_error TEXT DEFAULT '',
+    created_at INTEGER NOT NULL,
+    updated_at INTEGER NOT NULL
+  );
+  CREATE UNIQUE INDEX IF NOT EXISTS idx_discovery_targets_ip ON discovery_targets(mgmt_ip);
+
+  CREATE TABLE IF NOT EXISTS discovery_jobs (
+    id TEXT PRIMARY KEY,
+    target_id TEXT NOT NULL,
+    kind TEXT NOT NULL CHECK (kind IN ('probe', 'facts')),
+    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
+    requested_by TEXT DEFAULT '',
+    attempts INTEGER NOT NULL DEFAULT 0,
+    lease_owner TEXT DEFAULT '',
+    lease_until INTEGER,
+    error TEXT DEFAULT '',
+    created_at INTEGER NOT NULL,
+    started_at INTEGER,
+    finished_at INTEGER
+  );
+  CREATE INDEX IF NOT EXISTS idx_discovery_jobs_status ON discovery_jobs(status, created_at);
+  CREATE INDEX IF NOT EXISTS idx_discovery_jobs_target ON discovery_jobs(target_id, created_at);
+
+  CREATE TABLE IF NOT EXISTS discovery_results (
+    id TEXT PRIMARY KEY,
+    job_id TEXT NOT NULL,
+    target_id TEXT NOT NULL,
+    schema TEXT NOT NULL,
+    data_json TEXT NOT NULL,
+    collected_at INTEGER NOT NULL
+  );
+  CREATE INDEX IF NOT EXISTS idx_discovery_results_target ON discovery_results(target_id, collected_at);
+`);
+
+module.exports = { db };
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/backend/modules/discovery/discovery.routes.js B/backend/modules/discovery/discovery.routes.js
--- A/backend/modules/discovery/discovery.routes.js	1970-01-01 00:00:00.000000000 +0000
+++ B/backend/modules/discovery/discovery.routes.js	2026-12-10 20:44:37.748572119 +0000
@@ -0,0 +1,100 @@
+const express = require('express');
+const crypto = require('crypto');
+const { requireAuth, requireAdmin } = require('../../middleware/auth');
+const { getOrCreateConfigSecret } = require('../../services/crypto.service');
+const svc = require('./discovery.service');
+
+// ------------------------------------------------------------------ admin API (/api/discovery)
+const router = express.Router();
+router.use(requireAuth, requireAdmin);
+
+const wrap = (fn) => (req, res) => {
+  try {
+    res.json(fn(req));
+  } catch (err) {
+    const status = err instanceof svc.DiscoveryError ? err.status : 500;
+    if (status === 500) console.error('[Discovery]', err);
+    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message });
+  }
+};
+
+router.get('/status', wrap(() => svc.getStatus()));
+
+router.get('/credentials', wrap(() => svc.listCredentials()));
+router.post('/credentials', wrap((req) => svc.saveCredential(req.body || {})));
+router.put('/credentials/:id', wrap((req) => svc.saveCredential(req.body || {}, req.params.id)));
+router.delete('/credentials/:id', wrap((req) => svc.deleteCredential(req.params.id)));
+
+router.get('/targets', wrap((req) => svc.listTargets(req.query.siteId)));
+router.post('/targets', wrap((req) => svc.saveTarget(req.body || {})));
+router.put('/targets/:id', wrap((req) => svc.saveTarget(req.body || {}, req.params.id)));
+router.delete('/targets/:id', wrap((req) => svc.deleteTarget(req.params.id)));
+router.post('/targets/import-site/:siteId', wrap((req) => svc.importTargetsFromSite(req.params.siteId, req.body || {})));
+router.post('/targets/:id/probe', wrap((req) => svc.enqueueJob(req.params.id, 'probe', req.user?.username)));
+
+router.get('/jobs', wrap((req) => svc.listJobs({ targetId: req.query.targetId, limit: req.query.limit })));
+router.get('/jobs/:id', wrap((req) => {
+  const job = svc.getJob(req.params.id, { withResult: true });
+  if (!job) throw new svc.DiscoveryError('Job not found', 404);
+  return job;
+}));
+
+// ------------------------------------------------------------------ collector API (/api/internal/collector)
+// Only the local collector process may call this:
+//  * shared token (env TOPOFORGE_COLLECTOR_TOKEN or <config dir>/collector.token, 0600)
+//  * direct loopback connection - requests relayed by nginx carry X-Real-IP/X-Forwarded-For and are refused,
+//    so the endpoint is unreachable from the network even though nginx proxies /api/.
+const collectorRouter = express.Router();
+let collectorToken = null;
+function getCollectorToken() {
+  if (!collectorToken) {
+    collectorToken = process.env.TOPOFORGE_COLLECTOR_TOKEN || getOrCreateConfigSecret('collector.token');
+  }
+  return collectorToken;
+}
+try {
+  getCollectorToken(); // create the token file at startup so the collector can read it
+} catch (err) {
+  console.error('[Discovery] Cannot create collector token:', err.message);
+}
+
+const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
+function requireLocalCollector(req, res, next) {
+  const remote = req.socket?.remoteAddress || '';
+  const proxied = req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['forwarded'];
+  const sent = Buffer.from(String(req.headers['x-collector-token'] || ''));
+  const expected = Buffer.from(getCollectorToken());
+  const tokenOk = sent.length === expected.length && crypto.timingSafeEqual(sent, expected);
+  if (!LOOPBACK.has(remote) || proxied || !tokenOk) {
+    return res.status(404).json({ error: 'Not found' }); // do not advertise the endpoint
+  }
+  return next();
+}
+collectorRouter.use(requireLocalCollector);
+
+collectorRouter.post('/lease', (req, res) => {
+  const collectorId = String(req.body?.collector_id || '').slice(0, 120);
+  if (!collectorId) return res.status(400).json({ error: 'collector_id required' });
+  svc.touchCollector(collectorId, req.body?.version);
+  const caps = Array.isArray(req.body?.capabilities) ? req.body.capabilities.map(String) : [];
+  return res.json({ job_payload: svc.leaseJob(collectorId, caps) });
+});
+
+collectorRouter.post('/jobs/:id/result', (req, res) => {
+  try {
+    const collectorId = String(req.body?.collector_id || '');
+    svc.touchCollector(collectorId);
+    const job = svc.completeJob(req.params.id, collectorId, {
+      status: req.body?.status === 'done' ? 'done' : 'failed',
+      data: req.body?.data,
+      error: req.body?.error
+    });
+    res.json({ success: true, status: job.status });
+  } catch (err) {
+    const status = err instanceof svc.DiscoveryError ? err.status : 500;
+    if (status === 500) console.error('[Discovery] result', err);
+    res.status(status).json({ error: err.message });
+  }
+});
+
+module.exports = { router, collectorRouter };
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/backend/modules/discovery/discovery.service.js B/backend/modules/discovery/discovery.service.js
--- A/backend/modules/discovery/discovery.service.js	1970-01-01 00:00:00.000000000 +0000
+++ B/backend/modules/discovery/discovery.service.js	2026-12-10 20:44:37.742662582 +0000
@@ -0,0 +1,462 @@
+/**
+ * Discovery service (Phase 0): credentials, targets, job queue with leases, results.
+ */
+const crypto = require('crypto');
+const path = require('path');
+const fs = require('fs');
+const { db } = require('./discovery.db');
+const { encryptJson, decryptJson } = require('../../services/crypto.service');
+const { validate } = require('./schemaValidator');
+
+const LEASE_MS = 5 * 60 * 1000;
+const MAX_ATTEMPTS = 3;
+const RESULTS_KEEP_PER_TARGET = 20;
+const DRIVERS = ['auto', 'snmp', 'ios', 'nxos', 'junos', 'fortigate'];
+const CREDENTIAL_KINDS = ['ssh', 'snmp_v2c', 'snmp_v3', 'api_token'];
+
+// Which secret fields each credential kind accepts (everything else is rejected)
+const SECRET_FIELDS = {
+  ssh: ['password', 'enable_secret'],
+  snmp_v2c: ['community'],
+  snmp_v3: ['auth_key', 'priv_key'],
+  api_token: ['token']
+};
+const PARAM_FIELDS = {
+  ssh: ['port'],
+  snmp_v2c: ['port'],
+  snmp_v3: ['port', 'auth_protocol', 'priv_protocol'],
+  api_token: ['port', 'scheme', 'verify_tls']
+};
+
+const FACTS_SCHEMA = JSON.parse(fs.readFileSync(path.join(__dirname, 'facts.v1.schema.json'), 'utf8'));
+
+const now = () => Date.now();
+const uuid = () => crypto.randomUUID();
+
+class DiscoveryError extends Error {
+  constructor(message, status = 400) {
+    super(message);
+    this.status = status;
+  }
+}
+
+// ---------------------------------------------------------------- credentials
+const pick = (obj, keys) => {
+  const out = {};
+  for (const k of keys) if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== '') out[k] = obj[k];
+  return out;
+};
+
+function credentialToPublic(row) {
+  const secretFields = SECRET_FIELDS[row.kind] || [];
+  let present = {};
+  try {
+    const s = decryptJson(row.secret_enc);
+    present = Object.fromEntries(secretFields.map((f) => [f, Boolean(s[f])]));
+  } catch (_) {
+    present = Object.fromEntries(secretFields.map((f) => [f, false]));
+  }
+  const usedBy = db
+    .prepare('SELECT COUNT(*) AS c FROM discovery_targets WHERE credential_id = ? OR snmp_credential_id = ?')
+    .get(row.id, row.id).c;
+  return {
+    id: row.id,
+    name: row.name,
+    kind: row.kind,
+    username: row.username || '',
+    params: JSON.parse(row.params_json || '{}'),
+    secretsSet: present, // { password: true, enable_secret: false } - values never leave the server
+    usedBy,
+    createdAt: row.created_at,
+    updatedAt: row.updated_at
+  };
+}
+
+function listCredentials() {
+  return db.prepare('SELECT * FROM discovery_credentials ORDER BY name').all().map(credentialToPublic);
+}
+
+function saveCredential(input, id = null) {
+  const existing = id ? db.prepare('SELECT * FROM discovery_credentials WHERE id = ?').get(id) : null;
+  if (id && !existing) throw new DiscoveryError('Credential not found', 404);
+
+  const kind = existing ? existing.kind : String(input.kind || '');
+  if (!CREDENTIAL_KINDS.includes(kind)) throw new DiscoveryError(`kind must be one of ${CREDENTIAL_KINDS.join(', ')}`);
+  const name = String(input.name ?? existing?.name ?? '').trim();
+  if (!name) throw new DiscoveryError('name is required');
+
+  const params = { ...(existing ? JSON.parse(existing.params_json || '{}') : {}), ...pick(input.params, PARAM_FIELDS[kind]) };
+  if (params.port !== undefined) {
+    const p = Number(params.port);
+    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new DiscoveryError('port must be 1-65535');
+    params.port = p;
+  }
+  if (params.verify_tls !== undefined) params.verify_tls = Boolean(params.verify_tls);
+
+  // Secrets: only overwrite fields that were sent (empty string keeps the old value)
+  const oldSecret = existing ? decryptJson(existing.secret_enc) : {};
+  const newSecret = { ...oldSecret, ...pick(input.secret, SECRET_FIELDS[kind]) };
+  const required = { ssh: ['password'], snmp_v2c: ['community'], snmp_v3: [], api_token: ['token'] }[kind];
+  for (const f of required) if (!newSecret[f]) throw new DiscoveryError(`${f} is required for ${kind}`);
+  const username = String(input.username ?? existing?.username ?? '').trim();
+  if ((kind === 'ssh' || kind === 'snmp_v3') && !username) throw new DiscoveryError('username is required');
+
+  const t = now();
+  try {
+    if (existing) {
+      db.prepare(
+        'UPDATE discovery_credentials SET name = ?, username = ?, params_json = ?, secret_enc = ?, updated_at = ? WHERE id = ?'
+      ).run(name, username, JSON.stringify(params), encryptJson(newSecret), t, id);
+    } else {
+      id = uuid();
+      db.prepare(
+        'INSERT INTO discovery_credentials (id, name, kind, username, params_json, secret_enc, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
+      ).run(id, name, kind, username, JSON.stringify(params), encryptJson(newSecret), t, t);
+    }
+  } catch (err) {
+    if (String(err.message).includes('UNIQUE')) throw new DiscoveryError(`A credential named "${name}" already exists`, 409);
+    throw err;
+  }
+  return credentialToPublic(db.prepare('SELECT * FROM discovery_credentials WHERE id = ?').get(id));
+}
+
+function deleteCredential(id) {
+  const row = db.prepare('SELECT * FROM discovery_credentials WHERE id = ?').get(id);
+  if (!row) throw new DiscoveryError('Credential not found', 404);
+  const used = credentialToPublic(row).usedBy;
+  if (used) throw new DiscoveryError(`Credential is used by ${used} target(s); reassign them first`, 409);
+  db.prepare('DELETE FROM discovery_credentials WHERE id = ?').run(id);
+  return { success: true, name: row.name };
+}
+
+function credentialForCollector(id) {
+  if (!id) return null;
+  const row = db.prepare('SELECT * FROM discovery_credentials WHERE id = ?').get(id);
+  if (!row) return null;
+  return {
+    kind: row.kind,
+    username: row.username || '',
+    params: JSON.parse(row.params_json || '{}'),
+    secret: decryptJson(row.secret_enc)
+  };
+}
+
+// ---------------------------------------------------------------- targets
+const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
+
+function normalizeIp(raw) {
+  const ip = String(raw || '').trim().split('/')[0];
+  if (!IPV4.test(ip)) throw new DiscoveryError(`Invalid management IPv4 address: ${raw}`);
+  return ip;
+}
+
+function targetToPublic(row) {
+  const lastJob = db
+    .prepare('SELECT id, kind, status, error, created_at, finished_at FROM discovery_jobs WHERE target_id = ? ORDER BY created_at DESC LIMIT 1')
+    .get(row.id);
+  return {
+    id: row.id,
+    siteId: row.site_id,
+    nodeId: row.node_id,
+    netboxDeviceId: row.netbox_device_id,
+    name: row.name,
+    mgmtIp: row.mgmt_ip,
+    driver: row.driver,
+    credentialId: row.credential_id,
+    snmpCredentialId: row.snmp_credential_id,
+    enabled: Boolean(row.enabled),
+    lastStatus: row.last_status,
+    lastSeenAt: row.last_seen_at,
+    lastError: row.last_error,
+    lastJob: lastJob || null
+  };
+}
+
+function listTargets(siteId) {
+  const rows = siteId
+    ? db.prepare('SELECT * FROM discovery_targets WHERE site_id = ? ORDER BY name').all(siteId)
+    : db.prepare('SELECT * FROM discovery_targets ORDER BY name').all();
+  return rows.map(targetToPublic);
+}
+
+function assertCredential(id, allowedKinds, label) {
+  if (!id) return null;
+  const row = db.prepare('SELECT kind FROM discovery_credentials WHERE id = ?').get(id);
+  if (!row) throw new DiscoveryError(`${label} not found`);
+  if (!allowedKinds.includes(row.kind)) throw new DiscoveryError(`${label} must be ${allowedKinds.join(' or ')}`);
+  return id;
+}
+
+function saveTarget(input, id = null) {
+  const existing = id ? db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(id) : null;
+  if (id && !existing) throw new DiscoveryError('Target not found', 404);
+  const merged = { ...(existing ? targetToPublic(existing) : {}), ...input };
+
+  const name = String(merged.name || '').trim();
+  if (!name) throw new DiscoveryError('name is required');
+  const mgmtIp = normalizeIp(merged.mgmtIp);
+  const driver = String(merged.driver || 'auto');
+  if (!DRIVERS.includes(driver)) throw new DiscoveryError(`driver must be one of ${DRIVERS.join(', ')}`);
+  const credentialId = assertCredential(merged.credentialId || null, ['ssh', 'api_token'], 'Primary credential');
+  const snmpCredentialId = assertCredential(merged.snmpCredentialId || null, ['snmp_v2c', 'snmp_v3'], 'SNMP credential');
+
+  const t = now();
+  try {
+    if (existing) {
+      db.prepare(
+        `UPDATE discovery_targets SET name = ?, mgmt_ip = ?, driver = ?, credential_id = ?, snmp_credential_id = ?,
+         enabled = ?, site_id = ?, node_id = ?, netbox_device_id = ?, updated_at = ? WHERE id = ?`
+      ).run(
+        name, mgmtIp, driver, credentialId, snmpCredentialId, merged.enabled === false ? 0 : 1,
+        merged.siteId || null, merged.nodeId || null, merged.netboxDeviceId || null, t, id
+      );
+    } else {
+      id = uuid();
+      db.prepare(
+        `INSERT INTO discovery_targets (id, site_id, node_id, netbox_device_id, name, mgmt_ip, driver, credential_id,
+         snmp_credential_id, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
+      ).run(
+        id, merged.siteId || null, merged.nodeId || null, merged.netboxDeviceId || null, name, mgmtIp, driver,
+        credentialId, snmpCredentialId, merged.enabled === false ? 0 : 1, t, t
+      );
+    }
+  } catch (err) {
+    if (String(err.message).includes('UNIQUE')) throw new DiscoveryError(`Another target already uses ${mgmtIp}`, 409);
+    throw err;
+  }
+  return targetToPublic(db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(id));
+}
+
+function deleteTarget(id) {
+  const row = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(id);
+  if (!row) throw new DiscoveryError('Target not found', 404);
+  db.transaction(() => {
+    db.prepare("UPDATE discovery_jobs SET status = 'cancelled', finished_at = ? WHERE target_id = ? AND status IN ('queued', 'running')").run(now(), id);
+    db.prepare('DELETE FROM discovery_results WHERE target_id = ?').run(id);
+    db.prepare('DELETE FROM discovery_targets WHERE id = ?').run(id);
+  })();
+  return { success: true, name: row.name };
+}
+
+/** Create targets for every device of a site that has a primary IP (NetBox-synced nodes). */
+function importTargetsFromSite(siteId, defaults = {}) {
+  const site = db.prepare('SELECT id, name FROM sites WHERE id = ?').get(siteId);
+  if (!site) throw new DiscoveryError('Site not found', 404);
+  const nodes = db
+    .prepare("SELECT id, name, netboxDeviceId, netboxIp, type FROM nodes WHERE siteId = ? AND type != 'remote_peer' AND COALESCE(netboxIp, '') != ''")
+    .all(siteId);
+  let created = 0;
+  let skipped = 0;
+  const errors = [];
+  for (const n of nodes) {
+    let ip;
+    try {
+      ip = normalizeIp(n.netboxIp);
+    } catch (e) {
+      errors.push(`${n.name}: ${e.message}`);
+      continue;
+    }
+    if (db.prepare('SELECT 1 FROM discovery_targets WHERE mgmt_ip = ?').get(ip)) {
+      skipped++;
+      continue;
+    }
+    saveTarget({
+      name: n.name,
+      mgmtIp: ip,
+      siteId,
+      nodeId: n.id,
+      netboxDeviceId: n.netboxDeviceId || null,
+      driver: defaults.driver || 'auto',
+      credentialId: defaults.credentialId || null,
+      snmpCredentialId: defaults.snmpCredentialId || null
+    });
+    created++;
+  }
+  return { site: site.name, created, skipped, errors };
+}
+
+// ---------------------------------------------------------------- jobs
+function enqueueJob(targetId, kind, requestedBy) {
+  const target = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(targetId);
+  if (!target) throw new DiscoveryError('Target not found', 404);
+  if (!target.credential_id && !target.snmp_credential_id) throw new DiscoveryError('Assign at least one credential to this target first');
+  const pending = db
+    .prepare("SELECT id FROM discovery_jobs WHERE target_id = ? AND kind = ? AND status IN ('queued', 'running')")
+    .get(targetId, kind);
+  if (pending) return getJob(pending.id); // idempotent: double-click does not queue twice
+  const id = uuid();
+  db.prepare(
+    "INSERT INTO discovery_jobs (id, target_id, kind, status, requested_by, created_at) VALUES (?, ?, ?, 'queued', ?, ?)"
+  ).run(id, targetId, kind, requestedBy || '', now());
+  return getJob(id);
+}
+
+function getJob(id, { withResult = false } = {}) {
+  const job = db.prepare('SELECT * FROM discovery_jobs WHERE id = ?').get(id);
+  if (!job) return null;
+  const out = {
+    id: job.id,
+    targetId: job.target_id,
+    kind: job.kind,
+    status: job.status,
+    attempts: job.attempts,
+    error: job.error,
+    requestedBy: job.requested_by,
+    createdAt: job.created_at,
+    startedAt: job.started_at,
+    finishedAt: job.finished_at
+  };
+  if (withResult) {
+    const r = db.prepare('SELECT data_json, collected_at FROM discovery_results WHERE job_id = ?').get(id);
+    out.result = r ? JSON.parse(r.data_json) : null;
+  }
+  return out;
+}
+
+function listJobs({ targetId, limit = 50 } = {}) {
+  const lim = Math.min(200, Math.max(1, Number(limit) || 50));
+  const rows = targetId
+    ? db.prepare('SELECT id FROM discovery_jobs WHERE target_id = ? ORDER BY created_at DESC LIMIT ?').all(targetId, lim)
+    : db.prepare('SELECT id FROM discovery_jobs ORDER BY created_at DESC LIMIT ?').all(lim);
+  return rows.map((r) => getJob(r.id));
+}
+
+/**
+ * Atomically lease the oldest runnable job.
+ * Runnable = queued, or running with an expired lease (collector crashed) and attempts left.
+ * Never hands out a job for a host that already has a running (unexpired) job.
+ */
+const leaseTx = db.transaction((collectorId, capabilities) => {
+  const t = now();
+  // Jobs whose lease expired too many times -> failed
+  db.prepare(
+    `UPDATE discovery_jobs SET status = 'failed', finished_at = ?, error = 'Collector lease expired ' || attempts || ' times'
+     WHERE status = 'running' AND lease_until < ? AND attempts >= ?`
+  ).run(t, t, MAX_ATTEMPTS);
+
+  const kinds = capabilities.length ? capabilities : ['probe'];
+  const job = db
+    .prepare(
+      `SELECT j.* FROM discovery_jobs j JOIN discovery_targets tg ON tg.id = j.target_id
+       WHERE tg.enabled = 1
+         AND j.kind IN (${kinds.map(() => '?').join(',')})
+         AND (j.status = 'queued' OR (j.status = 'running' AND j.lease_until < ?))
+         AND NOT EXISTS (
+           SELECT 1 FROM discovery_jobs r JOIN discovery_targets rt ON rt.id = r.target_id
+           WHERE r.status = 'running' AND r.lease_until >= ? AND rt.mgmt_ip = tg.mgmt_ip AND r.id != j.id)
+       ORDER BY j.created_at LIMIT 1`
+    )
+    .get(...kinds, t, t);
+  if (!job) return null;
+
+  db.prepare(
+    `UPDATE discovery_jobs SET status = 'running', lease_owner = ?, lease_until = ?, attempts = attempts + 1,
+     started_at = COALESCE(started_at, ?) WHERE id = ?`
+  ).run(collectorId, t + LEASE_MS, t, job.id);
+  return job;
+});
+
+function leaseJob(collectorId, capabilities = []) {
+  const job = leaseTx(collectorId, capabilities);
+  if (!job) return null;
+  const target = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(job.target_id);
+  return {
+    job: { id: job.id, kind: job.kind, attempt: job.attempts + 1 },
+    target: {
+      id: target.id,
+      name: target.name,
+      mgmt_ip: target.mgmt_ip,
+      driver: target.driver,
+      netbox_device_id: target.netbox_device_id
+    },
+    credentials: {
+      primary: credentialForCollector(target.credential_id),
+      snmp: credentialForCollector(target.snmp_credential_id)
+    },
+    timeout_sec: 15
+  };
+}
+
+function completeJob(jobId, collectorId, { status, data, error }) {
+  const job = db.prepare('SELECT * FROM discovery_jobs WHERE id = ?').get(jobId);
+  if (!job) throw new DiscoveryError('Job not found', 404);
+  if (job.status !== 'running' || job.lease_owner !== collectorId) {
+    // Lease expired and was handed to someone else, or the job was cancelled: drop silently
+    throw new DiscoveryError('Job is not leased by this collector', 409);
+  }
+  const t = now();
+  if (status === 'done') {
+    const errors = validate(FACTS_SCHEMA, data);
+    if (errors.length) {
+      status = 'failed';
+      error = `Result does not match facts/v1: ${errors.slice(0, 5).join('; ')}`;
+    } else if (data.target?.target_id !== job.target_id) {
+      status = 'failed';
+      error = 'Result target does not match job target';
+    }
+  }
+
+  db.transaction(() => {
+    if (status === 'done') {
+      db.prepare(
+        'INSERT INTO discovery_results (id, job_id, target_id, schema, data_json, collected_at) VALUES (?, ?, ?, ?, ?, ?)'
+      ).run(uuid(), jobId, job.target_id, data.schema || 'facts/v1', JSON.stringify(data), t);
+      // keep the last N results per target
+      db.prepare(
+        `DELETE FROM discovery_results WHERE target_id = ? AND id NOT IN (
+           SELECT id FROM discovery_results WHERE target_id = ? ORDER BY collected_at DESC LIMIT ?)`
+      ).run(job.target_id, job.target_id, RESULTS_KEEP_PER_TARGET);
+      db.prepare("UPDATE discovery_targets SET last_status = 'ok', last_seen_at = ?, last_error = '' WHERE id = ?").run(
+        t,
+        job.target_id
+      );
+    } else {
+      db.prepare("UPDATE discovery_targets SET last_status = 'error', last_error = ? WHERE id = ?").run(
+        String(error || 'failed').slice(0, 1000),
+        job.target_id
+      );
+    }
+    db.prepare(
+      "UPDATE discovery_jobs SET status = ?, error = ?, finished_at = ?, lease_until = NULL WHERE id = ?"
+    ).run(status === 'done' ? 'done' : 'failed', status === 'done' ? '' : String(error || 'failed').slice(0, 2000), t, jobId);
+  })();
+  return getJob(jobId, { withResult: true });
+}
+
+// ---------------------------------------------------------------- collector health
+const collectorSeen = new Map(); // collectorId -> { lastSeenAt, version }
+
+function touchCollector(collectorId, version) {
+  if (!collectorId) return;
+  const prev = collectorSeen.get(collectorId);
+  collectorSeen.set(collectorId, { lastSeenAt: now(), version: version || prev?.version || '' });
+}
+
+function getStatus() {
+  const t = now();
+  const collectors = [...collectorSeen.entries()]
+    .filter(([, v]) => t - v.lastSeenAt < 5 * 60 * 1000)
+    .map(([id, v]) => ({ id, ...v, online: t - v.lastSeenAt < 30 * 1000 }));
+  const counts = Object.fromEntries(
+    db.prepare('SELECT status, COUNT(*) AS c FROM discovery_jobs GROUP BY status').all().map((r) => [r.status, r.c])
+  );
+  return { collectors, jobs: counts, drivers: DRIVERS, credentialKinds: CREDENTIAL_KINDS };
+}
+
+module.exports = {
+  DiscoveryError,
+  listCredentials,
+  saveCredential,
+  deleteCredential,
+  listTargets,
+  saveTarget,
+  deleteTarget,
+  importTargetsFromSite,
+  enqueueJob,
+  getJob,
+  listJobs,
+  leaseJob,
+  completeJob,
+  touchCollector,
+  getStatus
+};
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/backend/modules/discovery/facts.v1.schema.json B/backend/modules/discovery/facts.v1.schema.json
--- A/backend/modules/discovery/facts.v1.schema.json	1970-01-01 00:00:00.000000000 +0000
+++ B/backend/modules/discovery/facts.v1.schema.json	2026-12-10 20:44:37.760425794 +0000
@@ -0,0 +1,543 @@
+{
+  "$defs": {
+    "ChassisMember": {
+      "additionalProperties": false,
+      "description": "One physical box behind a single management IP (switch stack, FortiGate HA, SRX cluster).",
+      "properties": {
+        "model": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Model"
+        },
+        "position": {
+          "anyOf": [
+            {
+              "type": "integer"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Position"
+        },
+        "role": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "description": "e.g. active/standby, master/member",
+          "title": "Role"
+        },
+        "serial": {
+          "title": "Serial",
+          "type": "string"
+        }
+      },
+      "required": [
+        "serial"
+      ],
+      "title": "ChassisMember",
+      "type": "object"
+    },
+    "DeviceFacts": {
+      "additionalProperties": false,
+      "properties": {
+        "hostname": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Hostname"
+        },
+        "members": {
+          "items": {
+            "$ref": "#/$defs/ChassisMember"
+          },
+          "title": "Members",
+          "type": "array"
+        },
+        "model": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Model"
+        },
+        "os_version": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Os Version"
+        },
+        "platform": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "description": "driver family, e.g. ios, nxos, junos, fortios",
+          "title": "Platform"
+        },
+        "serial": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Serial"
+        },
+        "sys_object_id": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Sys Object Id"
+        },
+        "uptime_sec": {
+          "anyOf": [
+            {
+              "minimum": 0,
+              "type": "integer"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Uptime Sec"
+        },
+        "vendor": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Vendor"
+        }
+      },
+      "title": "DeviceFacts",
+      "type": "object"
+    },
+    "Interface": {
+      "additionalProperties": false,
+      "properties": {
+        "access_vlan": {
+          "anyOf": [
+            {
+              "type": "integer"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Access Vlan"
+        },
+        "admin_enabled": {
+          "anyOf": [
+            {
+              "type": "boolean"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Admin Enabled"
+        },
+        "allowed_vlans": {
+          "items": {
+            "type": "integer"
+          },
+          "title": "Allowed Vlans",
+          "type": "array"
+        },
+        "description": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Description"
+        },
+        "ipv4": {
+          "description": "CIDR, primary first",
+          "items": {
+            "type": "string"
+          },
+          "title": "Ipv4",
+          "type": "array"
+        },
+        "ipv6": {
+          "items": {
+            "type": "string"
+          },
+          "title": "Ipv6",
+          "type": "array"
+        },
+        "kind": {
+          "default": "physical",
+          "enum": [
+            "physical",
+            "virtual",
+            "lag",
+            "other"
+          ],
+          "title": "Kind",
+          "type": "string"
+        },
+        "lag": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "description": "Canonical name of the parent LAG",
+          "title": "Lag"
+        },
+        "mac": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "description": "AA:BB:CC:DD:EE:FF",
+          "title": "Mac"
+        },
+        "mode": {
+          "anyOf": [
+            {
+              "enum": [
+                "access",
+                "tagged",
+                "tagged-all"
+              ],
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Mode"
+        },
+        "mtu": {
+          "anyOf": [
+            {
+              "type": "integer"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Mtu"
+        },
+        "name": {
+          "description": "Canonical long name, e.g. GigabitEthernet1/0/1",
+          "title": "Name",
+          "type": "string"
+        },
+        "native_vlan": {
+          "anyOf": [
+            {
+              "type": "integer"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Native Vlan"
+        },
+        "oper_up": {
+          "anyOf": [
+            {
+              "type": "boolean"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Oper Up"
+        },
+        "speed_mbps": {
+          "anyOf": [
+            {
+              "type": "integer"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Speed Mbps"
+        },
+        "vrf": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Vrf"
+        }
+      },
+      "required": [
+        "name"
+      ],
+      "title": "Interface",
+      "type": "object"
+    },
+    "Neighbor": {
+      "additionalProperties": false,
+      "properties": {
+        "local_if": {
+          "title": "Local If",
+          "type": "string"
+        },
+        "protocol": {
+          "enum": [
+            "lldp",
+            "cdp"
+          ],
+          "title": "Protocol",
+          "type": "string"
+        },
+        "remote_caps": {
+          "items": {
+            "type": "string"
+          },
+          "title": "Remote Caps",
+          "type": "array"
+        },
+        "remote_if": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Remote If"
+        },
+        "remote_mgmt_ip": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Remote Mgmt Ip"
+        },
+        "remote_name": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Remote Name"
+        },
+        "remote_platform": {
+          "anyOf": [
+            {
+              "type": "string"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Remote Platform"
+        }
+      },
+      "required": [
+        "protocol",
+        "local_if"
+      ],
+      "title": "Neighbor",
+      "type": "object"
+    },
+    "Target": {
+      "additionalProperties": false,
+      "properties": {
+        "mgmt_ip": {
+          "title": "Mgmt Ip",
+          "type": "string"
+        },
+        "netbox_device_id": {
+          "anyOf": [
+            {
+              "type": "integer"
+            },
+            {
+              "type": "null"
+            }
+          ],
+          "default": null,
+          "title": "Netbox Device Id"
+        },
+        "target_id": {
+          "title": "Target Id",
+          "type": "string"
+        }
+      },
+      "required": [
+        "target_id",
+        "mgmt_ip"
+      ],
+      "title": "Target",
+      "type": "object"
+    }
+  },
+  "$id": "facts/v1",
+  "additionalProperties": false,
+  "properties": {
+    "collected_at": {
+      "description": "ISO-8601 UTC",
+      "title": "Collected At",
+      "type": "string"
+    },
+    "device": {
+      "$ref": "#/$defs/DeviceFacts"
+    },
+    "driver": {
+      "title": "Driver",
+      "type": "string"
+    },
+    "duration_ms": {
+      "minimum": 0,
+      "title": "Duration Ms",
+      "type": "integer"
+    },
+    "interfaces": {
+      "items": {
+        "$ref": "#/$defs/Interface"
+      },
+      "title": "Interfaces",
+      "type": "array"
+    },
+    "kind": {
+      "enum": [
+        "probe",
+        "facts"
+      ],
+      "title": "Kind",
+      "type": "string"
+    },
+    "neighbors": {
+      "items": {
+        "$ref": "#/$defs/Neighbor"
+      },
+      "title": "Neighbors",
+      "type": "array"
+    },
+    "schema": {
+      "const": "facts/v1",
+      "default": "facts/v1",
+      "title": "Schema",
+      "type": "string"
+    },
+    "target": {
+      "$ref": "#/$defs/Target"
+    },
+    "transport": {
+      "enum": [
+        "snmp",
+        "ssh",
+        "api"
+      ],
+      "title": "Transport",
+      "type": "string"
+    },
+    "warnings": {
+      "items": {
+        "type": "string"
+      },
+      "title": "Warnings",
+      "type": "array"
+    }
+  },
+  "required": [
+    "kind",
+    "target",
+    "collected_at",
+    "driver",
+    "transport",
+    "duration_ms",
+    "device"
+  ],
+  "title": "Facts",
+  "type": "object"
+}
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/backend/modules/discovery/schemaValidator.js B/backend/modules/discovery/schemaValidator.js
--- A/backend/modules/discovery/schemaValidator.js	1970-01-01 00:00:00.000000000 +0000
+++ B/backend/modules/discovery/schemaValidator.js	2026-12-10 20:44:37.753885982 +0000
@@ -0,0 +1,76 @@
+/**
+ * Minimal JSON Schema validator for the subset pydantic v2 emits
+ * (type, properties, required, items, $ref to #/$defs, anyOf, enum, const,
+ *  additionalProperties:false, minimum/maximum, minLength/maxLength).
+ * Keeps the backend free of new npm dependencies (offline installs).
+ */
+function typeOf(v) {
+  if (v === null) return 'null';
+  if (Array.isArray(v)) return 'array';
+  if (Number.isInteger(v)) return 'integer';
+  return typeof v;
+}
+
+function matchesType(v, t) {
+  const actual = typeOf(v);
+  if (t === 'number') return actual === 'number' || actual === 'integer';
+  return actual === t;
+}
+
+function resolveRef(root, ref) {
+  if (!ref.startsWith('#/')) throw new Error(`Unsupported $ref ${ref}`);
+  return ref
+    .slice(2)
+    .split('/')
+    .reduce((node, key) => (node ? node[key] : undefined), root);
+}
+
+function validate(schema, value, root = schema, path = '$', errors = [], maxErrors = 20) {
+  if (errors.length >= maxErrors) return errors;
+  if (schema.$ref) return validate(resolveRef(root, schema.$ref), value, root, path, errors, maxErrors);
+
+  if (schema.anyOf) {
+    const ok = schema.anyOf.some((s) => validate(s, value, root, path, [], 1).length === 0);
+    if (!ok) errors.push(`${path}: does not match any allowed shape`);
+    return errors;
+  }
+  if (schema.const !== undefined && value !== schema.const) {
+    errors.push(`${path}: must be ${JSON.stringify(schema.const)}`);
+    return errors;
+  }
+  if (schema.enum && !schema.enum.includes(value)) {
+    errors.push(`${path}: must be one of ${schema.enum.join(', ')}`);
+    return errors;
+  }
+  if (schema.type) {
+    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
+    if (!types.some((t) => matchesType(value, t))) {
+      errors.push(`${path}: expected ${types.join('|')}, got ${typeOf(value)}`);
+      return errors;
+    }
+  }
+  if (typeof value === 'string') {
+    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: too short`);
+    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: too long`);
+  }
+  if (typeof value === 'number') {
+    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: < ${schema.minimum}`);
+    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: > ${schema.maximum}`);
+  }
+  if (typeOf(value) === 'object') {
+    const props = schema.properties || {};
+    for (const req of schema.required || []) {
+      if (!(req in value)) errors.push(`${path}.${req}: required`);
+    }
+    for (const [k, v] of Object.entries(value)) {
+      if (props[k]) validate(props[k], v, root, `${path}.${k}`, errors, maxErrors);
+      else if (schema.additionalProperties === false) errors.push(`${path}.${k}: unexpected property`);
+    }
+  }
+  if (Array.isArray(value) && schema.items) {
+    value.forEach((item, i) => validate(schema.items, item, root, `${path}[${i}]`, errors, maxErrors));
+  }
+  return errors;
+}
+
+module.exports = { validate };
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/backend/modules/index.js B/backend/modules/index.js
--- A/backend/modules/index.js	2026-12-10 20:44:37.682268509 +0000
+++ B/backend/modules/index.js	2026-12-10 20:44:37.730747524 +0000
@@ -6,6 +6,7 @@
 const { startPingMonitor } = require('./ping/pingMonitor.service');
 const zabbixRoutes = require('./zabbix/zabbix.routes');
 const { startZabbixMonitor } = require('./zabbix/zabbix.service');
+const discovery = require('./discovery/discovery.routes');
 
 function registerModules(app) {
   app.use('/api/ping', pingRoutes);
@@ -13,6 +14,9 @@
 
   app.use('/api/zabbix', zabbixRoutes);
   startZabbixMonitor();
+
+  app.use('/api/discovery', discovery.router);
+  app.use('/api/internal/collector', discovery.collectorRouter);
 }
 
 module.exports = { registerModules };
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/backend/services/auditLog.service.js B/backend/services/auditLog.service.js
--- A/backend/services/auditLog.service.js	2026-12-10 20:44:37.689253449 +0000
+++ B/backend/services/auditLog.service.js	2026-12-10 20:44:37.725453846 +0000
@@ -323,6 +323,19 @@
     };
   }
 
+  // Device discovery (names only - credential secrets are never logged)
+  if (resource === 'internal') return null;
+  if (resource === 'discovery') {
+    const what = subPath || 'discovery';
+    const target = body.name || preState.targetName || what;
+    return {
+      category: 'discovery',
+      action: parts[3] === 'probe' ? 'PROBE' : parts[2] === 'import-site' ? 'IMPORT' : action,
+      targetName: target,
+      details: `Discovery ${what}: ${action.toLowerCase()} ${target}`.trim()
+    };
+  }
+
   // NetBox Integration
   if (resource === 'netbox') {
     const target = body.siteName || body.siteSlug || subPath || 'NetBox';
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/backend/services/crypto.service.js B/backend/services/crypto.service.js
--- A/backend/services/crypto.service.js	1970-01-01 00:00:00.000000000 +0000
+++ B/backend/services/crypto.service.js	2026-12-10 20:44:37.715132955 +0000
@@ -0,0 +1,123 @@
+/**
+ * Secret encryption at rest (AES-256-GCM).
+ *
+ * Key resolution (first match wins):
+ *   1. TOPOFORGE_SECRET_KEY            env, 32 bytes as base64 or 64 hex chars
+ *   2. <config dir>/secret.key         file (created 0600 on first start if missing)
+ *
+ * Config dir: TOPOFORGE_CONFIG_DIR env, else /etc/topoforge if writable, else ~/.config/topoforge.
+ * The key is deliberately kept OUTSIDE the app folder, so copying backend/ (DB included)
+ * never carries the key with it.
+ *
+ * Ciphertext format: "enc:v1:<iv b64>:<tag b64>:<data b64>"
+ */
+const crypto = require('crypto');
+const fs = require('fs');
+const os = require('os');
+const path = require('path');
+
+const PREFIX = 'enc:v1:';
+
+function isWritableDir(dir) {
+  try {
+    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
+    fs.accessSync(dir, fs.constants.W_OK);
+    return true;
+  } catch (_) {
+    return false;
+  }
+}
+
+function resolveConfigDir() {
+  if (process.env.TOPOFORGE_CONFIG_DIR) return process.env.TOPOFORGE_CONFIG_DIR;
+  if (fs.existsSync('/etc/topoforge') && isWritableDir('/etc/topoforge')) return '/etc/topoforge';
+  return path.join(os.homedir(), '.config', 'topoforge');
+}
+
+function parseKey(raw) {
+  const s = String(raw || '').trim();
+  if (/^[0-9a-fA-F]{64}$/.test(s)) return Buffer.from(s, 'hex');
+  const b = Buffer.from(s, 'base64');
+  return b.length === 32 ? b : null;
+}
+
+let cachedKey = null;
+let keySource = '';
+
+function loadKey() {
+  if (cachedKey) return cachedKey;
+
+  if (process.env.TOPOFORGE_SECRET_KEY) {
+    const k = parseKey(process.env.TOPOFORGE_SECRET_KEY);
+    if (!k) throw new Error('TOPOFORGE_SECRET_KEY must be 32 bytes (base64) or 64 hex chars');
+    cachedKey = k;
+    keySource = 'env:TOPOFORGE_SECRET_KEY';
+    return cachedKey;
+  }
+
+  const dir = resolveConfigDir();
+  const file = path.join(dir, 'secret.key');
+  if (fs.existsSync(file)) {
+    const k = parseKey(fs.readFileSync(file, 'utf8'));
+    if (!k) throw new Error(`Invalid secret key file: ${file}`);
+    cachedKey = k;
+  } else {
+    if (!isWritableDir(dir)) throw new Error(`Cannot create secret key directory: ${dir}`);
+    cachedKey = crypto.randomBytes(32);
+    fs.writeFileSync(file, cachedKey.toString('base64') + '\n', { mode: 0o600 });
+    console.warn(`[Crypto] Generated new secret key at ${file} - back it up; without it, stored secrets cannot be decrypted.`);
+  }
+  keySource = file;
+  return cachedKey;
+}
+
+const isEncrypted = (value) => typeof value === 'string' && value.startsWith(PREFIX);
+
+function encrypt(plaintext) {
+  if (plaintext === null || plaintext === undefined || plaintext === '') return '';
+  const iv = crypto.randomBytes(12);
+  const cipher = crypto.createCipheriv('aes-256-gcm', loadKey(), iv);
+  const data = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
+  const tag = cipher.getAuthTag();
+  return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${data.toString('base64')}`;
+}
+
+/** Returns plaintext; throws if the value was encrypted with a different key or tampered. */
+function decrypt(value) {
+  if (!isEncrypted(value)) return value || '';
+  const [ivB64, tagB64, dataB64] = value.slice(PREFIX.length).split(':');
+  const decipher = crypto.createDecipheriv('aes-256-gcm', loadKey(), Buffer.from(ivB64, 'base64'));
+  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
+  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
+}
+
+const encryptJson = (obj) => encrypt(JSON.stringify(obj || {}));
+const decryptJson = (value) => {
+  const s = decrypt(value);
+  return s ? JSON.parse(s) : {};
+};
+
+/** Read a small secret file from the config dir, creating it with random content if missing. */
+function getOrCreateConfigSecret(fileName, bytes = 32) {
+  const dir = resolveConfigDir();
+  const file = path.join(dir, fileName);
+  if (fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
+  if (!isWritableDir(dir)) throw new Error(`Cannot create ${file}`);
+  const value = crypto.randomBytes(bytes).toString('base64url');
+  fs.writeFileSync(file, value + '\n', { mode: 0o600 });
+  return value;
+}
+
+module.exports = {
+  encrypt,
+  decrypt,
+  encryptJson,
+  decryptJson,
+  isEncrypted,
+  resolveConfigDir,
+  getOrCreateConfigSecret,
+  getKeySource: () => {
+    loadKey();
+    return keySource;
+  }
+};
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/backend/services/settings.service.js B/backend/services/settings.service.js
--- A/backend/services/settings.service.js	2026-12-10 20:44:37.689536535 +0000
+++ B/backend/services/settings.service.js	2026-12-10 20:44:37.720463474 +0000
@@ -1,17 +1,51 @@
 const { db } = require('../db/database');
+const { encrypt, decrypt, isEncrypted } = require('./crypto.service');
+
+// Settings that are stored encrypted at rest (transparent for callers)
+const SECRET_SETTING_KEYS = new Set(['netbox_token', 'zabbix_token', 'zabbix_password', 'auth_secret']);
+const warnedUndecryptable = new Set();
 
 const getSetting = (key, fallback = '') => {
   const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
-  return row ? row.value : fallback;
+  if (!row) return fallback;
+  if (!isEncrypted(row.value)) return row.value;
+  try {
+    return decrypt(row.value);
+  } catch (err) {
+    if (!warnedUndecryptable.has(key)) {
+      warnedUndecryptable.add(key);
+      console.error(`[Settings] Cannot decrypt "${key}" (wrong or missing secret key?). Treating as empty; re-enter it in the UI.`);
+    }
+    return fallback;
+  }
 };
 
 const setSetting = (key, value) => {
+  const raw = String(value ?? '');
+  const stored = SECRET_SETTING_KEYS.has(key) && raw ? encrypt(raw) : raw;
   db.prepare(`
     INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value
-  `).run(key, String(value ?? ''));
+  `).run(key, stored);
 };
 
+// One-time migration: encrypt secrets that were saved in plaintext by older versions
+(function encryptLegacyPlaintextSecrets() {
+  try {
+    const rows = db.prepare(`SELECT key, value FROM settings WHERE key IN (${[...SECRET_SETTING_KEYS].map(() => '?').join(',')})`).all(...SECRET_SETTING_KEYS);
+    let migrated = 0;
+    for (const r of rows) {
+      if (r.value && !isEncrypted(r.value)) {
+        db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(encrypt(r.value), r.key);
+        migrated++;
+      }
+    }
+    if (migrated) console.log(`[Settings] Encrypted ${migrated} plaintext secret setting(s) at rest.`);
+  } catch (err) {
+    console.error('[Settings] Secret migration failed:', err.message);
+  }
+})();
+
 const getNetboxConfig = () => ({
   url: getSetting('netbox_url', '').replace(/\/+$/, ''),
   token: getSetting('netbox_token', ''),
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/README.md B/collector/README.md
--- A/collector/README.md	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/README.md	2026-12-10 20:44:37.797441234 +0000
@@ -0,0 +1,77 @@
+# TopoForge Collector
+
+Python worker that talks to network devices for TopoForge Device Discovery.
+It **only collects**: diffing and writing to NetBox happen in the Node backend.
+
+```
+collector (this)                           backend (Node)
+SSH / SNMP / REST  ->  facts/v1 JSON  ->   validate -> store -> (Phase 1+) diff -> approve -> NetBox
+```
+
+* Pull model: opens no ports; leases jobs from `http://127.0.0.1:<backend port>/api/internal/collector`.
+* Auth: shared token in `collector.token` (created by the backend, mode 0600) in
+  `$TOPOFORGE_CONFIG_DIR`, `/etc/topoforge` or `~/.config/topoforge` of the service user.
+* At most one session per device; credentials arrive per job and are never logged.
+
+## Supported devices (Phase 0: connectivity probe)
+
+| Driver | Devices | Transport |
+|---|---|---|
+| `snmp` / `auto` | everything (v2c / v3) | SNMP, numeric OIDs, no MIBs |
+| `ios` | Catalyst 9300/9500/3650/3850 (IOS-XE), 2960G/2960X/3750E (IOS) | SSH (Netmiko) |
+| `nxos` | Nexus 5672UP/5696Q, 93180YC-FX | SSH (Netmiko) |
+| `junos` | SRX1500 | SSH (Netmiko) |
+| `fortigate` | FortiGate 200F/1100F/1200F | REST API token (read-only) |
+
+`paramiko` is pinned `<4`: version 4+ removed `diffie-hellman-group1/14-sha1` and `ssh-rsa`,
+which IOS 12.2/15.0 (2960G, 3750E) require.
+
+## Install
+
+```bash
+# online
+bash collector/install-collector.sh
+
+# offline: on an online machine with the SAME OS / arch / Python minor version
+bash collector/install-collector.sh --bundle        # -> collector/wheels/
+# copy collector/wheels/ to the offline server, then
+bash collector/install-collector.sh --offline
+```
+
+The service runs as the same user as `topoforge.service` (it needs to read `collector.token`).
+
+```bash
+sudo systemctl status topoforge-collector
+sudo journalctl -u topoforge-collector -f
+```
+
+Optional overrides in `/etc/topoforge/collector.env`:
+
+```
+TOPOFORGE_COLLECTOR_WORKERS=4      # parallel devices
+TOPOFORGE_COLLECTOR_POLL_SEC=2
+TOPOFORGE_COLLECTOR_LOG=INFO
+```
+
+## Device-side prerequisites
+
+| Device | What to enable |
+|---|---|
+| Cisco IOS / IOS-XE / NX-OS | SNMP read-only community or v3 user; SSH user (privilege 15 or enable secret) |
+| Juniper SRX | `set system services ssh`, SNMP (later phases: `set system services netconf ssh`) |
+| FortiGate | System > Administrators > REST API Admin, read-only profile, trusted host = TopoForge server |
+
+## Develop / test
+
+```bash
+cd collector
+python3 -m venv .venv && .venv/bin/pip install -r requirements.txt pytest
+.venv/bin/python -m pytest -q tests
+# optional, against a local snmpd:  TOPOFORGE_TEST_SNMP=127.0.0.1:1161:<community> pytest ...
+```
+
+If you change `topoforge_collector/normalize/schema.py`, regenerate the backend schema:
+
+```bash
+.venv/bin/python -m scripts.export_schema   # writes backend/modules/discovery/facts.v1.schema.json
+```
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/deploy/topoforge-collector.service.template B/collector/deploy/topoforge-collector.service.template
--- A/collector/deploy/topoforge-collector.service.template	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/deploy/topoforge-collector.service.template	2026-12-10 20:44:37.795683796 +0000
@@ -0,0 +1,23 @@
+[Unit]
+Description=TopoForge Device Collector
+After=network-online.target topoforge.service
+Wants=network-online.target
+
+[Service]
+Type=simple
+# Must be the same user as topoforge.service: it reads collector.token from that user's config dir
+User=__USER__
+WorkingDirectory=__COLLECTOR_DIR__
+Environment=TOPOFORGE_BACKEND_URL=http://127.0.0.1:__BACKEND_PORT__
+Environment=PYTHONUNBUFFERED=1
+EnvironmentFile=-/etc/topoforge/collector.env
+ExecStart=__COLLECTOR_DIR__/.venv/bin/python -m topoforge_collector
+Restart=always
+RestartSec=5
+NoNewPrivileges=yes
+PrivateTmp=yes
+ProtectSystem=full
+ProtectHome=read-only
+
+[Install]
+WantedBy=multi-user.target
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/install-collector.sh B/collector/install-collector.sh
--- A/collector/install-collector.sh	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/install-collector.sh	2026-12-10 20:44:37.797412502 +0000
@@ -0,0 +1,67 @@
+#!/usr/bin/env bash
+# Install / upgrade the TopoForge collector (Python venv + systemd service).
+#
+#   Online :  bash collector/install-collector.sh
+#   Offline:  (on an online machine with the same OS/arch/Python minor version)
+#               bash collector/install-collector.sh --bundle      -> creates collector/wheels/
+#             copy the repo (incl. collector/wheels/) to the offline server, then:
+#               bash collector/install-collector.sh --offline
+#
+# Options: --user <name>  service user (default: same User= as topoforge.service)
+#          --no-service   only build the venv
+set -euo pipefail
+HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
+MODE=online; SVC_USER=""; WITH_SERVICE=1
+while [[ $# -gt 0 ]]; do
+  case "$1" in
+    --offline) MODE=offline ;;
+    --bundle) MODE=bundle ;;
+    --user) SVC_USER="$2"; shift ;;
+    --no-service) WITH_SERVICE=0 ;;
+    *) echo "unknown option: $1" >&2; exit 1 ;;
+  esac
+  shift
+done
+
+PY="${PYTHON:-python3}"
+"$PY" - <<'PYCHK' || { echo "ERROR: Python >= 3.10 required" >&2; exit 1; }
+import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)
+PYCHK
+"$PY" -m venv --help >/dev/null 2>&1 || { echo "ERROR: python venv module missing (sudo apt install python3-venv)" >&2; exit 1; }
+
+if [[ $MODE == bundle ]]; then
+  mkdir -p "$HERE/wheels"
+  "$PY" -m pip download --dest "$HERE/wheels" -r "$HERE/requirements.txt"
+  echo "Wheels saved to $HERE/wheels (Python $("$PY" -c 'import sys;print(sys.version.split()[0])'))."
+  exit 0
+fi
+
+echo "==> Creating venv in $HERE/.venv"
+"$PY" -m venv "$HERE/.venv"
+if [[ $MODE == offline ]]; then
+  [[ -d "$HERE/wheels" ]] || { echo "ERROR: $HERE/wheels not found (run --bundle on an online machine first)" >&2; exit 1; }
+  "$HERE/.venv/bin/pip" install --no-index --find-links "$HERE/wheels" -r "$HERE/requirements.txt"
+else
+  "$HERE/.venv/bin/pip" install --upgrade pip >/dev/null
+  "$HERE/.venv/bin/pip" install -r "$HERE/requirements.txt"
+fi
+"$HERE/.venv/bin/python" -c "import paramiko, netmiko, pysnmp, pydantic; assert int(paramiko.__version__.split('.')[0]) < 4, 'paramiko must be <4 for legacy IOS'; print('    deps OK: paramiko', paramiko.__version__, '| netmiko', netmiko.__version__)"
+
+[[ $WITH_SERVICE == 1 ]] || { echo "Done (venv only)."; exit 0; }
+
+if [[ -z "$SVC_USER" ]]; then
+  SVC_USER="$(systemctl show -p User --value topoforge 2>/dev/null || true)"
+  SVC_USER="${SVC_USER:-$(id -un)}"
+fi
+BACKEND_PORT="$(systemctl show -p Environment --value topoforge 2>/dev/null | tr ' ' '\n' | sed -n 's/^PORT=//p')"
+BACKEND_PORT="${BACKEND_PORT:-3001}"
+
+echo "==> Installing systemd unit (user=$SVC_USER, backend port=$BACKEND_PORT)"
+sed -e "s#__USER__#$SVC_USER#g" -e "s#__COLLECTOR_DIR__#$HERE#g" -e "s#__BACKEND_PORT__#$BACKEND_PORT#g" \
+  "$HERE/deploy/topoforge-collector.service.template" | sudo tee /etc/systemd/system/topoforge-collector.service >/dev/null
+sudo systemctl daemon-reload
+sudo systemctl enable --now topoforge-collector
+sleep 2
+sudo systemctl --no-pager --lines=5 status topoforge-collector || true
+echo
+echo "Logs:  sudo journalctl -u topoforge-collector -f"
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/requirements.txt B/collector/requirements.txt
--- A/collector/requirements.txt	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/requirements.txt	2026-12-10 20:44:37.796677774 +0000
@@ -0,0 +1,7 @@
+# TopoForge collector - pinned for reproducible offline installs
+pydantic>=2.6,<3
+netmiko>=4.3,<5
+# paramiko 4+ removed diffie-hellman-group1/14-sha1 and ssh-rsa: required by IOS 12.2/15.0 (2960G, 3750E)
+paramiko>=3.4,<4
+pysnmp>=7.1,<8
+requests>=2.31,<3
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/scripts/__init__.py B/collector/scripts/__init__.py
--- A/collector/scripts/__init__.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/scripts/__init__.py	2026-12-10 20:45:41.012886113 +0000
@@ -0,0 +1 @@
+"""Export helpers for the facts/v1 contract."""
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/scripts/export_schema.py B/collector/scripts/export_schema.py
--- A/collector/scripts/export_schema.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/scripts/export_schema.py	2026-12-10 20:44:37.792534415 +0000
@@ -0,0 +1,21 @@
+"""Write facts/v1 JSON schema for the backend validator.
+
+Usage (from collector/):  python -m scripts.export_schema [output_path]
+"""
+import json
+import sys
+from pathlib import Path
+
+from topoforge_collector.normalize.schema import json_schema
+
+DEFAULT_OUT = Path(__file__).resolve().parents[2] / "backend" / "modules" / "discovery" / "facts.v1.schema.json"
+
+
+def render() -> str:
+    return json.dumps(json_schema(), indent=2, sort_keys=True) + "\n"
+
+
+if __name__ == "__main__":
+    out = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_OUT
+    out.write_text(render())
+    print(f"wrote {out}")
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/tests/fakes/fake_ssh_device.py B/collector/tests/fakes/fake_ssh_device.py
--- A/collector/tests/fakes/fake_ssh_device.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/tests/fakes/fake_ssh_device.py	2026-12-10 20:44:37.792271911 +0000
@@ -0,0 +1,95 @@
+"""Minimal fake network device over SSH (paramiko server) for driver tests.
+
+Serves a prompt and canned command outputs. `legacy=True` restricts the server to
+diffie-hellman-group1-sha1 + ssh-rsa, like IOS 12.2 on a Catalyst 2960G/3750E.
+"""
+from __future__ import annotations
+
+import socket
+import threading
+
+import paramiko
+
+USERNAME, PASSWORD = "netops", "lab-pass"
+
+
+class _Server(paramiko.ServerInterface):
+    def check_auth_password(self, username, password):
+        return paramiko.AUTH_SUCCESSFUL if (username, password) == (USERNAME, PASSWORD) else paramiko.AUTH_FAILED
+
+    def get_allowed_auths(self, username):
+        return "password"
+
+    def check_channel_request(self, kind, chanid):
+        return paramiko.OPEN_SUCCEEDED if kind == "session" else paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED
+
+    def check_channel_pty_request(self, *a, **k):
+        return True
+
+    def check_channel_shell_request(self, channel):
+        return True
+
+
+class FakeDevice:
+    def __init__(self, prompt: str, outputs: dict[str, str] | None = None, legacy: bool = False, port: int = 0, bind: str = "127.0.0.1"):
+        self.prompt = prompt
+        self.outputs = outputs or {}
+        self.legacy = legacy
+        self.host_key = paramiko.RSAKey.generate(2048)
+        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
+        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
+        self.sock.bind((bind, port))
+        self.sock.listen(5)
+        self.port = self.sock.getsockname()[1]
+        self.negotiated_kex: list[str] = []
+        self._stop = False
+        threading.Thread(target=self._accept_loop, daemon=True).start()
+
+    def _accept_loop(self):
+        while not self._stop:
+            try:
+                client, _ = self.sock.accept()
+            except OSError:
+                return
+            threading.Thread(target=self._handle, args=(client,), daemon=True).start()
+
+    def _handle(self, client):
+        t = paramiko.Transport(client)
+        if self.legacy:
+            opts = t.get_security_options()
+            opts.kex = ("diffie-hellman-group1-sha1",)
+            opts.key_types = ("ssh-rsa",)
+        t.add_server_key(self.host_key)
+        try:
+            t.start_server(server=_Server())
+        except Exception:
+            return
+        chan = t.accept(20)
+        if chan is None:
+            return
+        self.negotiated_kex.append(t.kex_engine.__class__.__name__ if t.kex_engine else "?")
+        chan.send(f"\r\n{self.prompt}")
+        buf = ""
+        try:
+            while True:
+                data = chan.recv(1024)
+                if not data:
+                    break
+                buf += data.decode(errors="ignore")
+                while "\n" in buf or "\r" in buf:
+                    idx = min(i for i in (buf.find("\n"), buf.find("\r")) if i >= 0)
+                    line, buf = buf[:idx].strip(), buf[idx + 1:].lstrip("\r\n")
+                    out = self.outputs.get(line, "")
+                    chan.send(f"{line}\r\n{out}{chr(13) + chr(10) if out else ''}{self.prompt}")
+        except Exception:
+            pass
+        finally:
+            for closer in (chan.close, t.close):
+                try:
+                    closer()
+                except Exception:  # client already gone
+                    pass
+
+    def close(self):
+        self._stop = True
+        self.sock.close()
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/tests/test_drivers.py B/collector/tests/test_drivers.py
--- A/collector/tests/test_drivers.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/tests/test_drivers.py	2026-12-10 20:44:37.785285712 +0000
@@ -0,0 +1,161 @@
+"""Driver + runner tests against local fakes (no real network devices needed).
+
+SNMP tests use a local snmpd if TOPOFORGE_TEST_SNMP=host:port:community is set; otherwise skipped.
+"""
+import json
+import os
+import sys
+import threading
+from http.server import BaseHTTPRequestHandler, HTTPServer
+from pathlib import Path
+
+import pytest
+
+sys.path.insert(0, str(Path(__file__).parent))
+from fakes.fake_ssh_device import PASSWORD, USERNAME, FakeDevice  # noqa: E402
+
+from topoforge_collector.drivers.base import Credential, DriverError  # noqa: E402
+from topoforge_collector.drivers.fortigate import FortiGateDriver  # noqa: E402
+from topoforge_collector.drivers.snmp import identify  # noqa: E402
+from topoforge_collector.drivers.ssh_cli import SshCliDriver, hostname_from_prompt  # noqa: E402
+from topoforge_collector.normalize.schema import Facts  # noqa: E402
+from topoforge_collector.runner import run_job  # noqa: E402
+
+FGT_TOKEN = "fgt-test-token"
+
+
+class _FortiHandler(BaseHTTPRequestHandler):
+    def log_message(self, *a):
+        pass
+
+    def do_GET(self):
+        if self.headers.get("Authorization") != f"Bearer {FGT_TOKEN}":
+            self.send_response(401)
+            self.end_headers()
+            return
+        body = {
+            "http_method": "GET",
+            "results": {"model_name": "FortiGate", "model": "FGT1100F", "hostname": "FW-LAB-01"},
+            "serial": "FG110FTK00000001",
+            "version": "v7.2.8",
+            "status": "success",
+        }
+        self.send_response(200)
+        self.send_header("Content-Type", "application/json")
+        self.end_headers()
+        self.wfile.write(json.dumps(body).encode())
+
+
+@pytest.fixture(scope="module")
+def fortigate():
+    srv = HTTPServer(("127.0.0.1", 0), _FortiHandler)
+    threading.Thread(target=srv.serve_forever, daemon=True).start()
+    yield srv.server_address[1]
+    srv.shutdown()
+
+
+@pytest.fixture
+def cisco():
+    dev = FakeDevice("CORE-LAB-02#")
+    yield dev
+    dev.close()
+
+
+def _fgt_cred(port, token=FGT_TOKEN):
+    return Credential("api_token", "", {"port": port, "scheme": "http"}, {"token": token})
+
+
+def test_identify_from_sysdescr():
+    assert identify("Cisco NX-OS(tm) n9000, Software (n9000-dk9), Version 9.3(10)", "1.3.6.1.4.1.9.12.3.1.3.1812")["platform"] == "nxos"
+    xe = identify("Cisco IOS Software [Cupertino], Catalyst L3 Switch Software (CAT9K_IOSXE), Version 17.9.4, RELEASE", "1.3.6.1.4.1.9.1.2494")
+    assert (xe["platform"], xe["os_version"]) == ("ios", "17.9.4")
+    old = identify("Cisco IOS Software, C2960 Software (C2960-LANBASEK9-M), Version 12.2(55)SE12, RELEASE SOFTWARE (fc2)", "1.3.6.1.4.1.9.1.950")
+    assert (old["platform"], old["os_version"]) == ("ios", "12.2(55)SE12")
+    srx = identify("Juniper Networks, Inc. srx1500 internet router, kernel JUNOS 21.4R3-S5.4", "1.3.6.1.4.1.2636.1.1.1.2.135")
+    assert (srx["vendor"], srx["platform"], srx["os_version"]) == ("Juniper", "junos", "21.4R3-S5.4")
+    assert identify("", "1.3.6.1.4.1.12356.101.1.1100")["platform"] == "fortios"
+
+
+@pytest.mark.parametrize(
+    "prompt,platform,expected",
+    [("CORE-01#", "ios", "CORE-01"), ("N5K-01(config)#", "nxos", "N5K-01"), ("admin@SRX-01>", "junos", "SRX-01"),
+     ("{primary:node0}\nadmin@SRX-01> ", "junos", "SRX-01")],
+)
+def test_hostname_from_prompt(prompt, platform, expected):
+    assert hostname_from_prompt(prompt, platform) == expected
+
+
+def test_fortigate_probe(fortigate):
+    r = FortiGateDriver("127.0.0.1", _fgt_cred(fortigate), timeout=5).probe()
+    assert (r.device.hostname, r.device.serial, r.device.os_version, r.device.model) == ("FW-LAB-01", "FG110FTK00000001", "7.2.8", "FortiGate")
+
+
+def test_fortigate_bad_token(fortigate):
+    with pytest.raises(DriverError, match="rejected the token"):
+        FortiGateDriver("127.0.0.1", _fgt_cred(fortigate, "nope"), timeout=5).probe()
+
+
+def test_ssh_probe_and_legacy_kex():
+    for legacy in (False, True):
+        dev = FakeDevice("ACC-OLD-01#", legacy=legacy)
+        try:
+            cred = Credential("ssh", USERNAME, {"port": dev.port}, {"password": PASSWORD})
+            assert SshCliDriver("127.0.0.1", cred, "ios", timeout=10).probe().device.hostname == "ACC-OLD-01"
+        finally:
+            dev.close()
+
+
+def test_ssh_wrong_password(cisco):
+    cred = Credential("ssh", USERNAME, {"port": cisco.port}, {"password": "wrong"})
+    with pytest.raises(DriverError, match="authentication failed"):
+        SshCliDriver("127.0.0.1", cred, "ios", timeout=8).probe()
+
+
+def _job(primary=None, snmp=None, driver="auto"):
+    return {
+        "job": {"id": "j1", "kind": "probe", "attempt": 1},
+        "target": {"id": "t1", "name": "X", "mgmt_ip": "127.0.0.1", "driver": driver, "netbox_device_id": 42},
+        "credentials": {"primary": primary, "snmp": snmp},
+        "timeout_sec": 10,
+    }
+
+
+def _wire(c: Credential):
+    return {"kind": c.kind, "username": c.username, "params": c.params, "secret": c.secret}
+
+
+def test_runner_output_matches_contract(fortigate):
+    out = run_job(_job(primary=_wire(_fgt_cred(fortigate)), driver="fortigate"))
+    Facts.model_validate(out)  # round-trips through the contract
+    assert out["schema"] == "facts/v1" and out["device"]["hostname"] == "FW-LAB-01" and out["target"]["netbox_device_id"] == 42
+
+
+def test_runner_partial_failure_is_a_warning(cisco):
+    bad_snmp = {"kind": "snmp_v2c", "username": "", "params": {"port": 9}, "secret": {"community": "x"}}
+    ssh = _wire(Credential("ssh", USERNAME, {"port": cisco.port}, {"password": PASSWORD}))
+    out = run_job(_job(primary=ssh, snmp=bad_snmp, driver="ios"))
+    assert out["device"]["hostname"] == "CORE-LAB-02"
+    assert any(w.startswith("snmp:") for w in out["warnings"])
+
+
+def test_runner_all_fail_raises():
+    ssh = _wire(Credential("ssh", USERNAME, {"port": 1}, {"password": "x"}))
+    with pytest.raises(DriverError, match="ssh"):
+        run_job(_job(primary=ssh, driver="ios"))
+
+
+def test_runner_auto_without_snmp_needs_platform(cisco):
+    ssh = _wire(Credential("ssh", USERNAME, {"port": cisco.port}, {"password": PASSWORD}))
+    with pytest.raises(DriverError, match="set the target driver"):
+        run_job(_job(primary=ssh, driver="auto"))
+
+
+@pytest.mark.skipif(not os.environ.get("TOPOFORGE_TEST_SNMP"), reason="set TOPOFORGE_TEST_SNMP=host:port:community")
+def test_runner_snmp_identifies_platform_then_ssh(cisco):
+    host, port, community = os.environ["TOPOFORGE_TEST_SNMP"].split(":")
+    snmp = {"kind": "snmp_v2c", "username": "", "params": {"port": int(port)}, "secret": {"community": community}}
+    ssh = _wire(Credential("ssh", USERNAME, {"port": cisco.port}, {"password": PASSWORD}))
+    out = run_job(_job(primary=ssh, snmp=snmp, driver="auto"))
+    # SNMP said "ios" -> SSH used cisco_ios; CLI hostname wins, SNMP extras merged in
+    assert out["device"]["hostname"] == "CORE-LAB-02" and out["device"]["os_version"] == "17.9.4"
+    assert out["driver"] == "ssh:ios+snmp" and out["warnings"] == []
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/tests/test_ifname.py B/collector/tests/test_ifname.py
--- A/collector/tests/test_ifname.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/tests/test_ifname.py	2026-12-10 20:44:37.782176153 +0000
@@ -0,0 +1,72 @@
+import pytest
+
+from topoforge_collector.normalize.ifname import canonical, kind_of, same_interface, short
+
+CASES = [
+    # (input, platform, expected)
+    ("Gi1/0/1", "ios", "GigabitEthernet1/0/1"),
+    ("Gi0/1", "ios", "GigabitEthernet0/1"),                 # 2960G / 3750E style
+    ("GigabitEthernet1/0/1", "ios", "GigabitEthernet1/0/1"),
+    ("Te1/1/1", "ios", "TenGigabitEthernet1/1/1"),
+    ("Tw1/0/1", "ios", "TwoGigabitEthernet1/0/1"),           # 9300 mGig
+    ("Twe1/0/1", "ios", "TwentyFiveGigE1/0/1"),
+    ("Fo1/1/1", "ios", "FortyGigabitEthernet1/1/1"),
+    ("Hu1/0/49", "ios", "HundredGigE1/0/49"),
+    ("Ap1/0/1", "ios", "AppGigabitEthernet1/0/1"),           # 9300 app-hosting port
+    ("Po1", "ios", "Port-channel1"),
+    ("port-channel1", "ios", "Port-channel1"),
+    ("Vl10", "ios", "Vlan10"),
+    ("Lo0", "ios", "Loopback0"),
+    ("Tu10", "ios", "Tunnel10"),
+    ("Gi1/0/1.100", "ios", "GigabitEthernet1/0/1.100"),
+    ("Eth1/1", "nxos", "Ethernet1/1"),
+    ("Eth101/1/1", "nxos", "Ethernet101/1/1"),               # FEX host port
+    ("Po10", "nxos", "port-channel10"),
+    ("Port-channel10", "nxos", "port-channel10"),
+    ("Lo0", "nxos", "loopback0"),
+    ("mgmt0", "nxos", "mgmt0"),
+    ("ge-0/0/0", "junos", "ge-0/0/0"),
+    ("ae0", "junos", "ae0"),
+    ("port1", "fortios", "port1"),
+    ("SomethingWeird7", "ios", "SomethingWeird7"),
+    ("", "ios", ""),
+]
+
+
+@pytest.mark.parametrize("raw,platform,expected", CASES)
+def test_canonical(raw, platform, expected):
+    assert canonical(raw, platform) == expected
+
+
+@pytest.mark.parametrize(
+    "name,kind",
+    [
+        ("GigabitEthernet1/0/1", "physical"),
+        ("Ethernet1/1", "physical"),
+        ("Port-channel1", "lag"),
+        ("port-channel10", "lag"),
+        ("ae0", "lag"),
+        ("reth0", "lag"),
+        ("Vlan10", "virtual"),
+        ("Loopback0", "virtual"),
+        ("loopback0", "virtual"),
+        ("Tunnel10", "virtual"),
+        ("irb.10", "virtual"),
+        ("GigabitEthernet1/0/1.100", "virtual"),
+        ("Port-channel1.200", "virtual"),
+        ("port1", "physical"),
+    ],
+)
+def test_kind_of(name, kind):
+    assert kind_of(name) == kind
+
+
+def test_same_interface_lldp_vs_cli():
+    assert same_interface("Te1/1/1", "TenGigabitEthernet1/1/1", "ios")
+    assert same_interface("Eth1/49", "Ethernet1/49", "nxos")
+    assert not same_interface("Gi1/0/1", "Gi1/0/2", "ios")
+
+
+def test_short_roundtrip():
+    for long_name in ["GigabitEthernet1/0/1", "TenGigabitEthernet1/1/1", "Port-channel1", "TwentyFiveGigE1/0/1"]:
+        assert canonical(short(long_name), "ios") == long_name
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/tests/test_schema.py B/collector/tests/test_schema.py
--- A/collector/tests/test_schema.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/tests/test_schema.py	2026-12-10 20:44:37.785500708 +0000
@@ -0,0 +1,14 @@
+"""The backend validates collector output with facts.v1.schema.json.
+If the pydantic model changes, that file must be regenerated - this test enforces it."""
+from pathlib import Path
+
+import pytest
+
+from scripts.export_schema import render
+
+SCHEMA_FILE = Path(__file__).resolve().parents[2] / "backend" / "modules" / "discovery" / "facts.v1.schema.json"
+
+
+@pytest.mark.skipif(not SCHEMA_FILE.exists(), reason="backend not next to collector")
+def test_backend_schema_is_up_to_date():
+    assert SCHEMA_FILE.read_text() == render(), "run: python -m scripts.export_schema"
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/topoforge_collector/__init__.py B/collector/topoforge_collector/__init__.py
--- A/collector/topoforge_collector/__init__.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/topoforge_collector/__init__.py	2026-12-10 20:44:37.777990483 +0000
@@ -0,0 +1,2 @@
+"""TopoForge device collector."""
+__version__ = "0.1.0"
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/topoforge_collector/__main__.py B/collector/topoforge_collector/__main__.py
--- A/collector/topoforge_collector/__main__.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/topoforge_collector/__main__.py	2026-12-10 20:44:37.781830250 +0000
@@ -0,0 +1,3 @@
+from .main import main
+
+main()
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/topoforge_collector/client.py B/collector/topoforge_collector/client.py
--- A/collector/topoforge_collector/client.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/topoforge_collector/client.py	2026-12-10 20:44:37.779572658 +0000
@@ -0,0 +1,57 @@
+"""HTTP client for the TopoForge backend internal collector API (localhost only)."""
+from __future__ import annotations
+
+import os
+from pathlib import Path
+
+import requests
+
+
+def _config_dirs() -> list[Path]:
+    dirs = []
+    if os.environ.get("TOPOFORGE_CONFIG_DIR"):
+        dirs.append(Path(os.environ["TOPOFORGE_CONFIG_DIR"]))
+    dirs += [Path("/etc/topoforge"), Path.home() / ".config" / "topoforge"]
+    return dirs
+
+
+def load_token() -> str:
+    """TOPOFORGE_COLLECTOR_TOKEN env, else collector.token written by the backend (same lookup order)."""
+    if os.environ.get("TOPOFORGE_COLLECTOR_TOKEN"):
+        return os.environ["TOPOFORGE_COLLECTOR_TOKEN"].strip()
+    for d in _config_dirs():
+        f = d / "collector.token"
+        if f.is_file():
+            return f.read_text().strip()
+    raise RuntimeError(
+        "Collector token not found: set TOPOFORGE_COLLECTOR_TOKEN or start the backend once "
+        "(it creates collector.token in its config dir)"
+    )
+
+
+class BackendClient:
+    def __init__(self, base_url: str, token: str, collector_id: str, version: str, timeout: float = 10):
+        self.base = base_url.rstrip("/") + "/api/internal/collector"
+        self.session = requests.Session()
+        self.session.headers.update({"X-Collector-Token": token, "Content-Type": "application/json"})
+        self.collector_id = collector_id
+        self.version = version
+        self.timeout = timeout
+
+    def lease(self, capabilities: list[str]) -> dict | None:
+        r = self.session.post(
+            f"{self.base}/lease",
+            json={"collector_id": self.collector_id, "version": self.version, "capabilities": capabilities},
+            timeout=self.timeout,
+        )
+        r.raise_for_status()
+        return r.json().get("job_payload")
+
+    def report(self, job_id: str, ok: bool, data: dict | None = None, error: str = "") -> None:
+        r = self.session.post(
+            f"{self.base}/jobs/{job_id}/result",
+            json={"collector_id": self.collector_id, "status": "done" if ok else "failed", "data": data, "error": error[:2000]},
+            timeout=self.timeout,
+        )
+        if r.status_code >= 400:
+            raise RuntimeError(f"Backend rejected result for job {job_id}: HTTP {r.status_code} {r.text[:300]}")
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/topoforge_collector/drivers/__init__.py B/collector/topoforge_collector/drivers/__init__.py
--- A/collector/topoforge_collector/drivers/__init__.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/topoforge_collector/drivers/__init__.py	2026-12-10 20:45:41.012886113 +0000
@@ -0,0 +1 @@
+"""Device drivers: one transport per driver, no NetBox access."""
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/topoforge_collector/drivers/base.py B/collector/topoforge_collector/drivers/base.py
--- A/collector/topoforge_collector/drivers/base.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/topoforge_collector/drivers/base.py	2026-12-10 20:44:37.770966837 +0000
@@ -0,0 +1,62 @@
+"""Driver contract.
+
+A driver talks to ONE device over ONE transport and returns normalized data.
+Drivers never talk to NetBox and never log secrets.
+"""
+from __future__ import annotations
+
+from abc import ABC, abstractmethod
+from dataclasses import dataclass, field
+from typing import Any, Optional
+
+from ..normalize.schema import DeviceFacts
+
+
+class DriverError(Exception):
+    """Expected, user-facing failure (auth failed, timeout, unsupported). Message is shown in the UI."""
+
+
+@dataclass
+class Credential:
+    kind: str  # ssh | snmp_v2c | snmp_v3 | api_token
+    username: str = ""
+    params: dict[str, Any] = field(default_factory=dict)
+    secret: dict[str, Any] = field(default_factory=dict)
+
+    @classmethod
+    def from_wire(cls, data: Optional[dict]) -> Optional["Credential"]:
+        if not data:
+            return None
+        return cls(
+            kind=data.get("kind", ""),
+            username=data.get("username", "") or "",
+            params=data.get("params") or {},
+            secret=data.get("secret") or {},
+        )
+
+    def __repr__(self) -> str:  # never print secrets, even by accident
+        return f"Credential(kind={self.kind!r}, username={self.username!r}, secret=***)"
+
+
+@dataclass
+class ProbeResult:
+    device: DeviceFacts
+    transport: str  # snmp | ssh | api
+    driver: str
+    warnings: list[str] = field(default_factory=list)
+
+
+class Driver(ABC):
+    name: str = "base"
+    transport: str = ""
+
+    def __init__(self, host: str, credential: Credential, timeout: float = 10.0):
+        self.host = host
+        self.credential = credential
+        self.timeout = timeout
+
+    @abstractmethod
+    def probe(self) -> ProbeResult:
+        """Cheap reachability + identity check (hostname, platform). Phase 0."""
+
+    # Phase 1+ (facts, interfaces, neighbors) are added to concrete drivers later.
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/topoforge_collector/drivers/fortigate.py B/collector/topoforge_collector/drivers/fortigate.py
--- A/collector/topoforge_collector/drivers/fortigate.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/topoforge_collector/drivers/fortigate.py	2026-12-10 20:44:37.774959253 +0000
@@ -0,0 +1,58 @@
+"""FortiGate REST API driver (FortiOS 6.4+/7.x) - read-only API token.
+
+Create on the FortiGate:  System > Administrators > REST API Admin, with a read-only profile
+and trusted hosts limited to the TopoForge server IP.
+"""
+from __future__ import annotations
+
+import requests
+import urllib3
+
+from ..normalize.schema import DeviceFacts
+from .base import Driver, DriverError, ProbeResult
+
+
+class FortiGateDriver(Driver):
+    name = "api:fortios"
+    transport = "api"
+
+    def _get(self, path: str) -> dict:
+        c = self.credential
+        if c.kind != "api_token":
+            raise DriverError(f"Credential kind {c.kind!r} is not an API token")
+        token = c.secret.get("token")
+        if not token:
+            raise DriverError("API token credential is empty")
+        scheme = c.params.get("scheme", "https")
+        port = int(c.params.get("port", 443))
+        verify = bool(c.params.get("verify_tls", False))
+        if not verify:
+            urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)
+        url = f"{scheme}://{self.host}:{port}{path}"
+        try:
+            r = requests.get(url, headers={"Authorization": f"Bearer {token}"}, timeout=self.timeout, verify=verify)
+        except requests.exceptions.SSLError as e:
+            raise DriverError("TLS verification failed (set verify_tls=false or install the CA)") from e
+        except requests.exceptions.RequestException as e:
+            raise DriverError(f"FortiGate API unreachable: {type(e).__name__}") from e
+        if r.status_code in (401, 403):
+            raise DriverError(f"FortiGate API rejected the token (HTTP {r.status_code}); check trusted hosts / profile")
+        if r.status_code >= 400:
+            raise DriverError(f"FortiGate API HTTP {r.status_code}")
+        try:
+            return r.json()
+        except ValueError as e:
+            raise DriverError("FortiGate API returned non-JSON") from e
+
+    def probe(self) -> ProbeResult:
+        data = self._get("/api/v2/monitor/system/status")
+        res = data.get("results") or {}
+        device = DeviceFacts(
+            hostname=res.get("hostname"),
+            vendor="Fortinet",
+            platform="fortios",
+            model=res.get("model_name") or res.get("model"),
+            serial=data.get("serial"),
+            os_version=(data.get("version") or "").lstrip("v") or None,
+        )
+        return ProbeResult(device=device, transport="api", driver=self.name)
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/topoforge_collector/drivers/snmp.py B/collector/topoforge_collector/drivers/snmp.py
--- A/collector/topoforge_collector/drivers/snmp.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/topoforge_collector/drivers/snmp.py	2026-12-10 20:44:37.772654736 +0000
@@ -0,0 +1,157 @@
+"""SNMP driver (v2c / v3) - works on every device in the fleet and is the cheapest transport.
+
+Uses numeric OIDs only (no MIB loading), so it works offline and fast.
+"""
+from __future__ import annotations
+
+import asyncio
+import re
+from typing import Any
+
+from pysnmp.hlapi.v3arch.asyncio import (
+    CommunityData,
+    ContextData,
+    ObjectIdentity,
+    ObjectType,
+    SnmpEngine,
+    UdpTransportTarget,
+    UsmUserData,
+    get_cmd,
+    usmAesCfb128Protocol,
+    usmAesCfb192Protocol,
+    usmAesCfb256Protocol,
+    usmDESPrivProtocol,
+    usmHMAC128SHA224AuthProtocol,
+    usmHMAC192SHA256AuthProtocol,
+    usmHMAC256SHA384AuthProtocol,
+    usmHMAC384SHA512AuthProtocol,
+    usmHMACMD5AuthProtocol,
+    usmHMACSHAAuthProtocol,
+    usmNoAuthProtocol,
+    usmNoPrivProtocol,
+)
+
+from ..normalize.schema import DeviceFacts
+from .base import Driver, DriverError, ProbeResult
+
+OID_SYS_DESCR = "1.3.6.1.2.1.1.1.0"
+OID_SYS_OBJECT_ID = "1.3.6.1.2.1.1.2.0"
+OID_SYS_UPTIME = "1.3.6.1.2.1.1.3.0"
+OID_SYS_NAME = "1.3.6.1.2.1.1.5.0"
+
+_AUTH = {
+    "none": usmNoAuthProtocol,
+    "md5": usmHMACMD5AuthProtocol,
+    "sha": usmHMACSHAAuthProtocol,
+    "sha224": usmHMAC128SHA224AuthProtocol,
+    "sha256": usmHMAC192SHA256AuthProtocol,
+    "sha384": usmHMAC256SHA384AuthProtocol,
+    "sha512": usmHMAC384SHA512AuthProtocol,
+}
+_PRIV = {
+    "none": usmNoPrivProtocol,
+    "des": usmDESPrivProtocol,
+    "aes": usmAesCfb128Protocol,
+    "aes128": usmAesCfb128Protocol,
+    "aes192": usmAesCfb192Protocol,
+    "aes256": usmAesCfb256Protocol,
+}
+
+# Enterprise OID prefixes -> (vendor, platform)
+_ENTERPRISES = {
+    "1.3.6.1.4.1.9.": ("Cisco", None),  # refined from sysDescr (ios vs nxos)
+    "1.3.6.1.4.1.2636.": ("Juniper", "junos"),
+    "1.3.6.1.4.1.12356.": ("Fortinet", "fortios"),
+}
+
+
+def identify(sys_descr: str, sys_object_id: str) -> dict[str, Any]:
+    """Best-effort vendor / platform / version from sysDescr + sysObjectID."""
+    vendor, platform = None, None
+    for prefix, (v, p) in _ENTERPRISES.items():
+        if sys_object_id.startswith(prefix):
+            vendor, platform = v, p
+    d = sys_descr or ""
+    if "NX-OS" in d:
+        vendor, platform = "Cisco", "nxos"
+    elif "Cisco IOS" in d or "IOS-XE" in d or "IOSXE" in d:
+        vendor, platform = "Cisco", "ios"
+    elif "JUNOS" in d.upper() or "Juniper" in d:
+        vendor, platform = "Juniper", "junos"
+    elif "FortiGate" in d or "Fortinet" in d:
+        vendor, platform = "Fortinet", "fortios"
+
+    version = None
+    m = re.search(r"Version\s+([0-9][^\s,]*)", d) or re.search(r"JUNOS\s+([0-9][^\s,\]]*)", d, re.I)
+    if m:
+        version = m.group(1).rstrip(",")
+    return {"vendor": vendor, "platform": platform, "os_version": version}
+
+
+class SnmpDriver(Driver):
+    name = "snmp"
+    transport = "snmp"
+
+    def _auth_data(self):
+        c = self.credential
+        if c.kind == "snmp_v2c":
+            community = c.secret.get("community")
+            if not community:
+                raise DriverError("SNMP v2c credential has no community")
+            return CommunityData(community, mpModel=1)
+        if c.kind == "snmp_v3":
+            p = c.params
+            auth = _AUTH.get(str(p.get("auth_protocol", "sha")).lower())
+            priv = _PRIV.get(str(p.get("priv_protocol", "aes")).lower())
+            if auth is None or priv is None:
+                raise DriverError("Unsupported SNMPv3 auth/priv protocol")
+            return UsmUserData(
+                c.username,
+                authKey=c.secret.get("auth_key") or None,
+                privKey=c.secret.get("priv_key") or None,
+                authProtocol=auth,
+                privProtocol=priv,
+            )
+        raise DriverError(f"Credential kind {c.kind!r} is not an SNMP credential")
+
+    async def _get(self, oids: list[str]) -> dict[str, Any]:
+        engine = SnmpEngine()
+        try:
+            port = int(self.credential.params.get("port", 161))
+            transport = await UdpTransportTarget.create((self.host, port), timeout=min(self.timeout, 5), retries=1)
+            err_ind, err_stat, err_idx, var_binds = await get_cmd(
+                engine, self._auth_data(), transport, ContextData(), *[ObjectType(ObjectIdentity(o)) for o in oids]
+            )
+        finally:
+            engine.close_dispatcher()
+        if err_ind:
+            raise DriverError(f"SNMP: {err_ind}")
+        if err_stat:
+            raise DriverError(f"SNMP error: {err_stat.prettyPrint()}")
+        out = {}
+        for name, val in var_binds:
+            cls = val.__class__.__name__
+            if cls in ("NoSuchObject", "NoSuchInstance", "EndOfMibView"):
+                continue
+            out[str(name)] = val
+        return out
+
+    def get(self, oids: list[str]) -> dict[str, Any]:
+        return asyncio.run(self._get(oids))
+
+    def probe(self) -> ProbeResult:
+        vals = self.get([OID_SYS_NAME, OID_SYS_DESCR, OID_SYS_OBJECT_ID, OID_SYS_UPTIME])
+        sys_name = str(vals.get(OID_SYS_NAME, "") or "").strip() or None
+        sys_descr = str(vals.get(OID_SYS_DESCR, "") or "")
+        sys_oid = str(vals.get(OID_SYS_OBJECT_ID, "") or "")
+        uptime = vals.get(OID_SYS_UPTIME)
+        ident = identify(sys_descr, sys_oid)
+        device = DeviceFacts(
+            hostname=sys_name.split(".")[0] if sys_name else None,  # drop domain suffix
+            vendor=ident["vendor"],
+            platform=ident["platform"],
+            os_version=ident["os_version"],
+            sys_object_id=sys_oid or None,
+            uptime_sec=int(int(uptime) / 100) if uptime is not None else None,
+        )
+        return ProbeResult(device=device, transport="snmp", driver=self.name)
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/topoforge_collector/drivers/ssh_cli.py B/collector/topoforge_collector/drivers/ssh_cli.py
--- A/collector/topoforge_collector/drivers/ssh_cli.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/topoforge_collector/drivers/ssh_cli.py	2026-12-10 20:44:37.773471161 +0000
@@ -0,0 +1,87 @@
+"""SSH CLI driver (Cisco IOS / IOS-XE / NX-OS, Juniper Junos) via Netmiko.
+
+Old Catalysts (2960G, 3750E on IOS 12.2/15.0) only speak diffie-hellman-group1/14-sha1 and
+ssh-rsa host keys. paramiko 4+ removed those, so requirements.txt pins paramiko<4.
+"""
+from __future__ import annotations
+
+import re
+
+from netmiko import ConnectHandler
+from netmiko.exceptions import NetmikoAuthenticationException, NetmikoTimeoutException
+
+from ..normalize.schema import DeviceFacts
+from .base import Driver, DriverError, ProbeResult
+
+NETMIKO_TYPES = {
+    "ios": "cisco_ios",  # IOS and IOS-XE share the CLI for everything we read
+    "nxos": "cisco_nxos",
+    "junos": "juniper_junos",
+}
+VENDORS = {"ios": "Cisco", "nxos": "Cisco", "junos": "Juniper"}
+
+
+def hostname_from_prompt(prompt: str, platform: str) -> str | None:
+    p = (prompt or "").strip()
+    if platform == "junos":
+        # user@SRX-01>  or  {primary:node0}\nuser@SRX-01>
+        m = re.search(r"@([^>#\s]+)[>#]\s*$", p)
+        return m.group(1) if m else None
+    m = re.match(r"^([^\s#>(]+)", p)  # CORE-01#  CORE-01(config)#  N5K-01#
+    return m.group(1) if m else None
+
+
+class SshCliDriver(Driver):
+    transport = "ssh"
+
+    def __init__(self, host, credential, platform: str, timeout: float = 15.0):
+        super().__init__(host, credential, timeout)
+        if platform not in NETMIKO_TYPES:
+            raise DriverError(f"Unsupported SSH platform {platform!r}")
+        self.platform = platform
+        self.name = f"ssh:{platform}"
+
+    def _connect(self):
+        c = self.credential
+        if c.kind != "ssh":
+            raise DriverError(f"Credential kind {c.kind!r} is not an SSH credential")
+        kwargs = dict(
+            device_type=NETMIKO_TYPES[self.platform],
+            host=self.host,
+            port=int(c.params.get("port", 22)),
+            username=c.username,
+            password=c.secret.get("password") or "",
+            secret=c.secret.get("enable_secret") or "",
+            timeout=self.timeout,
+            conn_timeout=min(self.timeout, 10),
+            auth_timeout=min(self.timeout, 10),
+            banner_timeout=min(self.timeout, 10),
+            allow_agent=False,
+            use_keys=False,
+            system_host_keys=False,
+            fast_cli=False,  # old 2960/3750 CPUs are slow; correctness over speed
+        )
+        try:
+            return ConnectHandler(**kwargs)
+        except NetmikoAuthenticationException as e:
+            raise DriverError("SSH authentication failed") from e
+        except NetmikoTimeoutException as e:
+            raise DriverError("SSH timeout / host unreachable") from e
+        except Exception as e:  # noqa: BLE001 - surface the reason, never the credentials
+            raise DriverError(f"SSH connection failed: {type(e).__name__}: {e}") from e
+
+    def probe(self) -> ProbeResult:
+        conn = self._connect()
+        try:
+            prompt = conn.find_prompt()
+        finally:
+            try:
+                conn.disconnect()
+            except Exception:  # noqa: BLE001
+                pass
+        device = DeviceFacts(
+            hostname=hostname_from_prompt(prompt, self.platform),
+            vendor=VENDORS.get(self.platform),
+            platform=self.platform,
+        )
+        return ProbeResult(device=device, transport="ssh", driver=self.name)
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/topoforge_collector/main.py B/collector/topoforge_collector/main.py
--- A/collector/topoforge_collector/main.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/topoforge_collector/main.py	2026-12-10 20:44:37.781650030 +0000
@@ -0,0 +1,118 @@
+"""topoforge-collector main loop.
+
+Pull model: the collector opens no ports. It leases jobs from the backend over localhost,
+runs them with bounded concurrency (max 1 session per device), and posts results back.
+"""
+from __future__ import annotations
+
+import argparse
+import logging
+import os
+import signal
+import socket
+import threading
+import time
+from concurrent.futures import ThreadPoolExecutor
+
+from . import __version__
+from .client import BackendClient, load_token
+from .drivers.base import DriverError
+from .runner import run_job
+
+log = logging.getLogger("topoforge.collector")
+CAPABILITIES = ["probe"]
+
+
+class Collector:
+    def __init__(self, client: BackendClient, workers: int, poll_sec: float):
+        self.client = client
+        self.pool = ThreadPoolExecutor(max_workers=workers, thread_name_prefix="job")
+        self.slots = threading.Semaphore(workers)
+        self.busy_hosts: set[str] = set()
+        self.busy_lock = threading.Lock()
+        self.poll_sec = poll_sec
+        self.stop = threading.Event()
+
+    def _execute(self, payload: dict) -> None:
+        job_id = payload["job"]["id"]
+        host = payload["target"]["mgmt_ip"]
+        started = time.monotonic()
+        try:
+            data = run_job(payload)
+            self.client.report(job_id, True, data=data)
+            log.info("job %s %s ok in %.1fs", job_id[:8], host, time.monotonic() - started)
+        except DriverError as e:
+            log.warning("job %s %s failed: %s", job_id[:8], host, e)
+            self._safe_report(job_id, str(e))
+        except Exception as e:  # noqa: BLE001 - never let one device kill the collector
+            log.exception("job %s %s crashed", job_id[:8], host)
+            self._safe_report(job_id, f"collector error: {type(e).__name__}: {e}")
+        finally:
+            with self.busy_lock:
+                self.busy_hosts.discard(host)
+            self.slots.release()
+
+    def _safe_report(self, job_id: str, error: str) -> None:
+        try:
+            self.client.report(job_id, False, error=error)
+        except Exception as e:  # noqa: BLE001
+            log.error("could not report failure for %s: %s (lease will expire and retry)", job_id[:8], e)
+
+    def run(self) -> None:
+        log.info("collector %s started (id=%s)", __version__, self.client.collector_id)
+        backoff = self.poll_sec
+        while not self.stop.is_set():
+            if not self.slots.acquire(timeout=1):
+                continue
+            try:
+                payload = self.client.lease(CAPABILITIES)
+                backoff = self.poll_sec
+            except Exception as e:  # noqa: BLE001 - backend restarting, etc.
+                self.slots.release()
+                log.warning("lease failed: %s (retry in %.0fs)", e, backoff)
+                self.stop.wait(backoff)
+                backoff = min(backoff * 2, 60)
+                continue
+            if not payload:
+                self.slots.release()
+                self.stop.wait(self.poll_sec)
+                continue
+            host = payload["target"]["mgmt_ip"]
+            with self.busy_lock:
+                if host in self.busy_hosts:
+                    # backend should not hand this out, but never open 2 sessions to one device
+                    self.slots.release()
+                    self._safe_report(payload["job"]["id"], "device busy with another job; retry later")
+                    continue
+                self.busy_hosts.add(host)
+            self.pool.submit(self._execute, payload)
+        self.pool.shutdown(wait=True, cancel_futures=False)
+        log.info("collector stopped")
+
+
+def main() -> None:
+    ap = argparse.ArgumentParser(description="TopoForge device collector")
+    ap.add_argument("--backend", default=os.environ.get("TOPOFORGE_BACKEND_URL", "http://127.0.0.1:3001"))
+    ap.add_argument("--workers", type=int, default=int(os.environ.get("TOPOFORGE_COLLECTOR_WORKERS", "4")))
+    ap.add_argument("--poll", type=float, default=float(os.environ.get("TOPOFORGE_COLLECTOR_POLL_SEC", "2")))
+    ap.add_argument("--log-level", default=os.environ.get("TOPOFORGE_COLLECTOR_LOG", "INFO"))
+    args = ap.parse_args()
+
+    logging.basicConfig(level=args.log_level.upper(), format="%(asctime)s %(levelname)s %(name)s: %(message)s")
+    logging.getLogger("paramiko").setLevel(logging.WARNING)
+    logging.getLogger("netmiko").setLevel(logging.WARNING)
+
+    client = BackendClient(args.backend, load_token(), collector_id=f"{socket.gethostname()}:{os.getpid()}", version=__version__)
+    collector = Collector(client, workers=max(1, args.workers), poll_sec=max(0.5, args.poll))
+
+    def _stop(*_):
+        log.info("stopping (finishing running jobs)...")
+        collector.stop.set()
+
+    signal.signal(signal.SIGTERM, _stop)
+    signal.signal(signal.SIGINT, _stop)
+    collector.run()
+
+
+if __name__ == "__main__":
+    main()
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/topoforge_collector/normalize/__init__.py B/collector/topoforge_collector/normalize/__init__.py
--- A/collector/topoforge_collector/normalize/__init__.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/topoforge_collector/normalize/__init__.py	2026-12-10 20:45:41.012886113 +0000
@@ -0,0 +1 @@
+"""Normalization: interface names and the facts/v1 schema."""
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/topoforge_collector/normalize/ifname.py B/collector/topoforge_collector/normalize/ifname.py
--- A/collector/topoforge_collector/normalize/ifname.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/topoforge_collector/normalize/ifname.py	2026-12-10 20:44:37.776974930 +0000
@@ -0,0 +1,101 @@
+"""Interface name normalization.
+
+Every name the collector emits goes through canonical(): the backend never normalizes again,
+so CLI short forms (Gi1/0/1), SNMP ifDescr and LLDP/CDP remote port names all land on the
+same string NetBox uses (devicetype-library naming).
+
+Platform matters:
+  IOS / IOS-XE : Port-channel1, Vlan10, Loopback0, GigabitEthernet1/0/1 ...
+  NX-OS        : port-channel1, Vlan10, loopback0, Ethernet1/1, mgmt0
+  Junos        : ge-0/0/0, xe-0/0/1, ae0, irb.10, lo0  (already canonical)
+  FortiOS      : port1, wan1, mgmt, internal1          (already canonical)
+"""
+from __future__ import annotations
+
+import re
+
+# Cisco long names (IOS / IOS-XE). Order is irrelevant: lookups are exact on the alias.
+_CISCO_ALIASES = {
+    "FastEthernet": ["fa", "fas", "fast", "fastethernet"],
+    "GigabitEthernet": ["gi", "gig", "gige", "gigabitethernet"],
+    "TwoGigabitEthernet": ["tw", "two", "twogig", "twogigabitethernet"],
+    "FiveGigabitEthernet": ["fi", "fiv", "fivegig", "fivegigabitethernet"],
+    "TenGigabitEthernet": ["te", "ten", "tengig", "tengige", "tengigabitethernet"],
+    "TwentyFiveGigE": ["twe", "twentyfivegige", "twentyfivegigabitethernet"],
+    "FortyGigabitEthernet": ["fo", "for", "forty", "fortygig", "fortygige", "fortygigabitethernet"],
+    "HundredGigE": ["hu", "hun", "hundredgige", "hundredgigabitethernet"],
+    "AppGigabitEthernet": ["ap", "app", "appgigabitethernet"],
+    "Port-channel": ["po", "port-channel", "portchannel", "port-chan"],
+    "Vlan": ["vl", "vlan"],
+    "Loopback": ["lo", "loopback"],
+    "Tunnel": ["tu", "tun", "tunnel"],
+    "Null": ["nu", "null"],
+    "BDI": ["bdi"],
+    "Ethernet": ["e", "et", "eth", "ethernet"],
+    "mgmt": ["mgmt"],
+}
+
+# NX-OS spells some of them differently
+_NXOS_OVERRIDES = {
+    "Port-channel": "port-channel",
+    "Loopback": "loopback",
+}
+
+_ALIAS_TO_CANONICAL = {alias: canon for canon, aliases in _CISCO_ALIASES.items() for alias in aliases}
+
+_SPLIT_RE = re.compile(r"^([A-Za-z][A-Za-z\-]*?)\s*(\d.*)$")
+
+_PASSTHROUGH_PLATFORMS = {"junos", "fortios"}
+
+_LAG_RE = re.compile(r"^(port-channel\d|ae\d|reth\d|bond\d|agg\d)", re.I)
+_VIRTUAL_RE = re.compile(r"^(vlan\d|loopback\d|lo\d|tunnel\d|null\d|irb|bdi\d|nve\d|st0|ssl\.|vme|em\d)", re.I)
+
+
+def canonical(name: str, platform: str | None = None) -> str:
+    """Return the canonical interface name for the given platform."""
+    if not name:
+        return name
+    raw = name.strip()
+    plat = (platform or "").lower()
+    if plat in _PASSTHROUGH_PLATFORMS:
+        return raw
+
+    m = _SPLIT_RE.match(raw)
+    if not m:
+        # e.g. "mgmt0" handled below, otherwise unknown -> unchanged
+        return "mgmt0" if raw.lower() == "mgmt0" else raw
+    prefix, rest = m.group(1), m.group(2)
+    canon = _ALIAS_TO_CANONICAL.get(prefix.lower())
+    if not canon:
+        return raw
+    if plat == "nxos":
+        canon = _NXOS_OVERRIDES.get(canon, canon)
+    return f"{canon}{rest}"
+
+
+def short(name: str) -> str:
+    """Compact display form: GigabitEthernet1/0/1 -> Gi1/0/1 (for labels only, never for matching)."""
+    m = _SPLIT_RE.match(name or "")
+    if not m:
+        return name
+    prefix, rest = m.group(1), m.group(2)
+    canon = _ALIAS_TO_CANONICAL.get(prefix.lower())
+    if not canon:
+        return name
+    abbrev = {"Port-channel": "Po", "TwentyFiveGigE": "Twe", "Ethernet": "Eth", "mgmt": "mgmt"}.get(canon)
+    return f"{abbrev or canon[:2]}{rest}"
+
+
+def kind_of(name: str) -> str:
+    """physical | virtual | lag | other  (subinterfaces like Gi1/0/1.100 are virtual)."""
+    if not name:
+        return "other"
+    if _LAG_RE.match(name):
+        return "lag" if "." not in name else "virtual"
+    if _VIRTUAL_RE.match(name) or "." in name:
+        return "virtual"
+    return "physical"
+
+
+def same_interface(a: str, b: str, platform: str | None = None) -> bool:
+    return canonical(a, platform).lower() == canonical(b, platform).lower()
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/topoforge_collector/normalize/schema.py B/collector/topoforge_collector/normalize/schema.py
--- A/collector/topoforge_collector/normalize/schema.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/topoforge_collector/normalize/schema.py	2026-12-10 20:44:37.775692615 +0000
@@ -0,0 +1,102 @@
+"""facts/v1 - the contract between the collector (Python) and TopoForge backend (Node).
+
+This module is the single source of truth. The backend validates against the JSON schema
+generated from it (scripts/export_schema.py -> backend/modules/discovery/facts.v1.schema.json).
+Changing a field here without regenerating the schema makes tests/test_schema.py fail.
+
+Phase 0 fills: target, device.hostname (+ whatever the probe sees cheaply).
+Phase 1 fills: device.* and members (stack / HA / chassis cluster).
+Phase 3 fills: interfaces.  Phase 4 fills: neighbors.
+"""
+from __future__ import annotations
+
+from typing import Literal, Optional
+
+from pydantic import BaseModel, ConfigDict, Field
+
+SCHEMA_ID = "facts/v1"
+
+
+class _Strict(BaseModel):
+    model_config = ConfigDict(extra="forbid")
+
+
+class Target(_Strict):
+    target_id: str
+    mgmt_ip: str
+    netbox_device_id: Optional[int] = None
+
+
+class ChassisMember(_Strict):
+    """One physical box behind a single management IP (switch stack, FortiGate HA, SRX cluster)."""
+
+    position: Optional[int] = None
+    serial: str
+    model: Optional[str] = None
+    role: Optional[str] = Field(default=None, description="e.g. active/standby, master/member")
+
+
+class DeviceFacts(_Strict):
+    hostname: Optional[str] = None
+    vendor: Optional[str] = None
+    model: Optional[str] = None
+    serial: Optional[str] = None
+    os_version: Optional[str] = None
+    platform: Optional[str] = Field(default=None, description="driver family, e.g. ios, nxos, junos, fortios")
+    uptime_sec: Optional[int] = Field(default=None, ge=0)
+    sys_object_id: Optional[str] = None
+    members: list[ChassisMember] = Field(default_factory=list)
+
+
+class Interface(_Strict):
+    name: str = Field(description="Canonical long name, e.g. GigabitEthernet1/0/1")
+    kind: Literal["physical", "virtual", "lag", "other"] = "physical"
+    description: Optional[str] = None
+    admin_enabled: Optional[bool] = None
+    oper_up: Optional[bool] = None
+    mtu: Optional[int] = None
+    speed_mbps: Optional[int] = None
+    mac: Optional[str] = Field(default=None, description="AA:BB:CC:DD:EE:FF")
+    lag: Optional[str] = Field(default=None, description="Canonical name of the parent LAG")
+    mode: Optional[Literal["access", "tagged", "tagged-all"]] = None
+    access_vlan: Optional[int] = None
+    native_vlan: Optional[int] = None
+    allowed_vlans: list[int] = Field(default_factory=list)
+    vrf: Optional[str] = None
+    ipv4: list[str] = Field(default_factory=list, description="CIDR, primary first")
+    ipv6: list[str] = Field(default_factory=list)
+
+
+class Neighbor(_Strict):
+    protocol: Literal["lldp", "cdp"]
+    local_if: str
+    remote_name: Optional[str] = None
+    remote_if: Optional[str] = None
+    remote_mgmt_ip: Optional[str] = None
+    remote_platform: Optional[str] = None
+    remote_caps: list[str] = Field(default_factory=list)
+
+
+class Facts(_Strict):
+    schema_: Literal["facts/v1"] = Field(default=SCHEMA_ID, alias="schema")
+    kind: Literal["probe", "facts"]
+    target: Target
+    collected_at: str = Field(description="ISO-8601 UTC")
+    driver: str
+    transport: Literal["snmp", "ssh", "api"]
+    duration_ms: int = Field(ge=0)
+    device: DeviceFacts
+    interfaces: list[Interface] = Field(default_factory=list)
+    neighbors: list[Neighbor] = Field(default_factory=list)
+    warnings: list[str] = Field(default_factory=list)
+
+    model_config = ConfigDict(extra="forbid", populate_by_name=True)
+
+    def to_wire(self) -> dict:
+        return self.model_dump(by_alias=True, mode="json")
+
+
+def json_schema() -> dict:
+    schema = Facts.model_json_schema(by_alias=True, mode="serialization")
+    schema["$id"] = SCHEMA_ID
+    return schema
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/collector/topoforge_collector/runner.py B/collector/topoforge_collector/runner.py
--- A/collector/topoforge_collector/runner.py	1970-01-01 00:00:00.000000000 +0000
+++ B/collector/topoforge_collector/runner.py	2026-12-10 20:44:37.778684020 +0000
@@ -0,0 +1,103 @@
+"""Execute one leased job -> facts/v1 dict (or raise DriverError)."""
+from __future__ import annotations
+
+import time
+from datetime import datetime, timezone
+
+from .drivers.base import Credential, DriverError, ProbeResult
+from .drivers.fortigate import FortiGateDriver
+from .drivers.snmp import SnmpDriver
+from .drivers.ssh_cli import NETMIKO_TYPES, SshCliDriver
+from .normalize.schema import DeviceFacts, Facts, Target
+
+SUPPORTED_DRIVERS = ("auto", "snmp", "ios", "nxos", "junos", "fortigate")
+
+
+def _merge(primary: DeviceFacts, extra: DeviceFacts) -> DeviceFacts:
+    """Fill empty fields of `primary` from `extra`."""
+    data = primary.model_dump()
+    for k, v in extra.model_dump().items():
+        if data.get(k) in (None, "", []) and v not in (None, "", []):
+            data[k] = v
+    return DeviceFacts(**data)
+
+
+def _primary_driver(driver: str, host: str, cred: Credential | None, platform_hint: str | None, timeout: float):
+    if cred is None:
+        return None
+    if driver == "fortigate" or cred.kind == "api_token":
+        return FortiGateDriver(host, cred, timeout)
+    if cred.kind == "ssh":
+        platform = driver if driver in NETMIKO_TYPES else platform_hint
+        if platform not in NETMIKO_TYPES:
+            raise DriverError("Cannot pick an SSH platform: set the target driver (ios/nxos/junos) or add an SNMP credential")
+        return SshCliDriver(host, cred, platform, timeout)
+    return None
+
+
+def run_probe(job: dict) -> dict:
+    """Probe = test every configured credential; succeed if at least one transport works."""
+    target = job["target"]
+    creds = job.get("credentials") or {}
+    host = target["mgmt_ip"]
+    driver = target.get("driver") or "auto"
+    if driver not in SUPPORTED_DRIVERS:
+        raise DriverError(f"Unknown driver {driver!r}")
+    timeout = float(job.get("timeout_sec") or 15)
+
+    snmp_cred = Credential.from_wire(creds.get("snmp"))
+    primary_cred = Credential.from_wire(creds.get("primary"))
+    if snmp_cred is None and primary_cred is None:
+        raise DriverError("Target has no credentials assigned")
+
+    started = time.monotonic()
+    results: list[ProbeResult] = []
+    warnings: list[str] = []
+    platform_hint = None
+
+    if snmp_cred is not None:
+        try:
+            r = SnmpDriver(host, snmp_cred, timeout=min(timeout, 5)).probe()
+            results.append(r)
+            platform_hint = r.device.platform
+        except DriverError as e:
+            msg = str(e)
+            if "timeout" in msg.lower():
+                msg += " (wrong community/user, ACL, or UDP/161 blocked)"
+            warnings.append(f"snmp: {msg}")
+
+    if driver != "snmp" and primary_cred is not None:
+        try:
+            d = _primary_driver(driver, host, primary_cred, platform_hint, timeout)
+            if d is not None:
+                results.append(d.probe())
+        except DriverError as e:
+            warnings.append(f"{primary_cred.kind}: {e}")
+
+    if not results:
+        raise DriverError("; ".join(warnings) or "No transport succeeded")
+
+    # Prefer CLI/API identity (exact hostname), enrich with SNMP extras
+    results.sort(key=lambda r: 0 if r.transport != "snmp" else 1)
+    device = results[0].device
+    for r in results[1:]:
+        device = _merge(device, r.device)
+
+    facts = Facts(
+        kind="probe",
+        target=Target(target_id=target["id"], mgmt_ip=host, netbox_device_id=target.get("netbox_device_id")),
+        collected_at=datetime.now(timezone.utc).isoformat(timespec="seconds"),
+        driver="+".join(r.driver for r in results),
+        transport=results[0].transport,
+        duration_ms=int((time.monotonic() - started) * 1000),
+        device=device,
+        warnings=warnings,
+    )
+    return facts.to_wire()
+
+
+def run_job(job: dict) -> dict:
+    kind = job.get("job", {}).get("kind")
+    if kind == "probe":
+        return run_probe(job)
+    raise DriverError(f"Job kind {kind!r} is not implemented in this collector version")
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/frontend/src/App.jsx B/frontend/src/App.jsx
--- A/frontend/src/App.jsx	2026-12-10 20:44:37.695157041 +0000
+++ B/frontend/src/App.jsx	2026-12-10 20:44:37.763392193 +0000
@@ -19,6 +19,7 @@
 import WebSshModal from './components/modals/WebSshModal';
 import AuditLogModal from './components/modals/AuditLogModal';
 import ZabbixModal from './components/modals/ZabbixModal';
+import DiscoveryModal from './components/modals/DiscoveryModal';
 import { exportSiteAsJson, exportSiteAsSvg, exportSiteAsPng } from './utils/exportDiagram';
 import { GRID_SIZE, snapValueToGrid, computeSmartSnap, computeAlignedUpdates } from './utils/alignment';
 
@@ -1268,6 +1269,7 @@
   });
   const [auditLogOpen, setAuditLogOpen] = useState(false);
   const [zabbixModalOpen, setZabbixModalOpen] = useState(false);
+  const [discoveryModalOpen, setDiscoveryModalOpen] = useState(false);
   const [zabbixData, setZabbixData] = useState(null);
   const [zabbixSyncing, setZabbixSyncing] = useState(false);
 
@@ -1855,6 +1857,7 @@
         zabbixData={zabbixData}
         onOpenZabbix={() => setZabbixModalOpen(true)}
         onOpenAuditLog={() => setAuditLogOpen(true)}
+        onOpenDiscovery={() => setDiscoveryModalOpen(true)}
         onLogout={handleLogout}
       />
 
@@ -2278,6 +2281,15 @@
         onClose={() => setZabbixModalOpen(false)}
       />
 
+      {isAdmin && (
+        <DiscoveryModal
+          isOpen={discoveryModalOpen}
+          activeSite={activeSite}
+          onToast={showToast}
+          onClose={() => setDiscoveryModalOpen(false)}
+        />
+      )}
+
       <AuditLogModal
         isOpen={auditLogOpen}
         onClose={() => setAuditLogOpen(false)}
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/frontend/src/components/layout/Navbar.jsx B/frontend/src/components/layout/Navbar.jsx
--- A/frontend/src/components/layout/Navbar.jsx	2026-12-10 20:44:37.697076535 +0000
+++ B/frontend/src/components/layout/Navbar.jsx	2026-12-10 20:44:37.765124745 +0000
@@ -24,6 +24,7 @@
   X,
   Info,
   History,
+  Radar,
   BellRing
 } from 'lucide-react';
 import pkg from '../../../package.json';
@@ -55,6 +56,7 @@
   onImportJsonFile,
   onOpenUsers,
   onOpenAuditLog,
+  onOpenDiscovery,
   onLogout
 }) {
   const [siteMenuOpen, setSiteMenuOpen] = useState(false);
@@ -460,6 +462,19 @@
                 </button>
               )}
 
+              {isAdmin && (
+                <button
+                  onClick={() => {
+                    setUserMenuOpen(false);
+                    onOpenDiscovery?.();
+                  }}
+                  className="w-full px-3.5 py-2 text-left text-xs text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5"
+                >
+                  <Radar className="w-4 h-4 text-violet-400" />
+                  <span>Device Discovery</span>
+                </button>
+              )}
+
               <button
                 onClick={() => {
                   setUserMenuOpen(false);
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/frontend/src/components/modals/DiscoveryModal.jsx B/frontend/src/components/modals/DiscoveryModal.jsx
--- A/frontend/src/components/modals/DiscoveryModal.jsx	1970-01-01 00:00:00.000000000 +0000
+++ B/frontend/src/components/modals/DiscoveryModal.jsx	2026-12-10 20:44:37.761960718 +0000
@@ -0,0 +1,567 @@
+import React, { useCallback, useEffect, useRef, useState } from 'react';
+import {
+  Radar,
+  X,
+  KeyRound,
+  Server,
+  Plus,
+  Trash2,
+  Pencil,
+  Play,
+  Loader2,
+  CheckCircle2,
+  AlertTriangle,
+  Download,
+  Save,
+  ShieldCheck
+} from 'lucide-react';
+import { apiFetch } from '../../api/client';
+
+const KIND_LABELS = { ssh: 'SSH', snmp_v2c: 'SNMP v2c', snmp_v3: 'SNMP v3', api_token: 'API token' };
+const DRIVER_LABELS = {
+  auto: 'Auto (via SNMP)',
+  snmp: 'SNMP only',
+  ios: 'Cisco IOS / IOS-XE',
+  nxos: 'Cisco NX-OS',
+  junos: 'Juniper Junos',
+  fortigate: 'FortiGate (REST API)'
+};
+const SECRET_FIELDS = {
+  ssh: [['password', 'Password'], ['enable_secret', 'Enable secret (optional)']],
+  snmp_v2c: [['community', 'Community']],
+  snmp_v3: [['auth_key', 'Auth key'], ['priv_key', 'Priv key']],
+  api_token: [['token', 'API token']]
+};
+const DEFAULT_PORTS = { ssh: 22, snmp_v2c: 161, snmp_v3: 161, api_token: 443 };
+
+const inputCls =
+  'w-full px-2.5 py-1.5 rounded-lg bg-[#1b1b1e] border border-neutral-700 text-xs text-neutral-100 focus:outline-none focus:border-violet-500';
+const btnCls = 'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-50';
+
+async function api(path, options = {}) {
+  const resp = await apiFetch(`/discovery${path}`, {
+    ...options,
+    body: options.body ? JSON.stringify(options.body) : undefined
+  });
+  const data = await resp.json().catch(() => ({}));
+  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
+  return data;
+}
+
+const timeAgo = (ts) => {
+  if (!ts) return 'never';
+  const s = Math.round((Date.now() - ts) / 1000);
+  if (s < 60) return `${s}s ago`;
+  if (s < 3600) return `${Math.round(s / 60)}m ago`;
+  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
+  return `${Math.round(s / 86400)}d ago`;
+};
+
+// ------------------------------------------------------------------ credentials
+function CredentialForm({ initial, onSaved, onCancel, onToast }) {
+  const editing = Boolean(initial?.id);
+  const [kind, setKind] = useState(initial?.kind || 'ssh');
+  const [name, setName] = useState(initial?.name || '');
+  const [username, setUsername] = useState(initial?.username || '');
+  const [params, setParams] = useState(initial?.params || {});
+  const [secret, setSecret] = useState({});
+  const [busy, setBusy] = useState(false);
+
+  const save = async () => {
+    setBusy(true);
+    try {
+      const body = { kind, name, username, params, secret };
+      const saved = editing
+        ? await api(`/credentials/${initial.id}`, { method: 'PUT', body })
+        : await api('/credentials', { method: 'POST', body });
+      onToast?.(`Credential "${saved.name}" saved`, 'success');
+      onSaved(saved);
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    } finally {
+      setBusy(false);
+    }
+  };
+
+  const needsUser = kind === 'ssh' || kind === 'snmp_v3';
+  return (
+    <div className="p-3.5 rounded-xl bg-[#1e1e22] border border-violet-500/30 space-y-2.5">
+      <div className="grid grid-cols-2 gap-2.5">
+        <label className="text-[11px] text-neutral-400 space-y-1">
+          <span>Name</span>
+          <input className={inputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. core-ssh-readonly" />
+        </label>
+        <label className="text-[11px] text-neutral-400 space-y-1">
+          <span>Type</span>
+          <select className={inputCls} value={kind} disabled={editing} onChange={(e) => { setKind(e.target.value); setParams({}); setSecret({}); }}>
+            {Object.entries(KIND_LABELS).map(([k, l]) => (
+              <option key={k} value={k}>{l}</option>
+            ))}
+          </select>
+        </label>
+        {needsUser && (
+          <label className="text-[11px] text-neutral-400 space-y-1">
+            <span>{kind === 'ssh' ? 'Username' : 'SNMPv3 user'}</span>
+            <input className={inputCls} value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" />
+          </label>
+        )}
+        <label className="text-[11px] text-neutral-400 space-y-1">
+          <span>Port</span>
+          <input
+            className={inputCls}
+            type="number"
+            value={params.port ?? ''}
+            placeholder={String(DEFAULT_PORTS[kind])}
+            onChange={(e) => setParams({ ...params, port: e.target.value ? Number(e.target.value) : undefined })}
+          />
+        </label>
+        {kind === 'snmp_v3' && (
+          <>
+            <label className="text-[11px] text-neutral-400 space-y-1">
+              <span>Auth protocol</span>
+              <select className={inputCls} value={params.auth_protocol || 'sha'} onChange={(e) => setParams({ ...params, auth_protocol: e.target.value })}>
+                {['md5', 'sha', 'sha224', 'sha256', 'sha384', 'sha512', 'none'].map((p) => <option key={p}>{p}</option>)}
+              </select>
+            </label>
+            <label className="text-[11px] text-neutral-400 space-y-1">
+              <span>Priv protocol</span>
+              <select className={inputCls} value={params.priv_protocol || 'aes'} onChange={(e) => setParams({ ...params, priv_protocol: e.target.value })}>
+                {['des', 'aes', 'aes192', 'aes256', 'none'].map((p) => <option key={p}>{p}</option>)}
+              </select>
+            </label>
+          </>
+        )}
+        {kind === 'api_token' && (
+          <label className="text-[11px] text-neutral-400 flex items-center gap-2 pt-5">
+            <input type="checkbox" checked={Boolean(params.verify_tls)} onChange={(e) => setParams({ ...params, verify_tls: e.target.checked })} />
+            <span>Verify TLS certificate</span>
+          </label>
+        )}
+        {SECRET_FIELDS[kind].map(([field, label]) => (
+          <label key={field} className="text-[11px] text-neutral-400 space-y-1">
+            <span>
+              {label}
+              {editing && initial?.secretsSet?.[field] && <span className="ml-1 text-emerald-400">(set - leave empty to keep)</span>}
+            </span>
+            <input
+              className={inputCls}
+              type="password"
+              autoComplete="new-password"
+              value={secret[field] || ''}
+              onChange={(e) => setSecret({ ...secret, [field]: e.target.value })}
+            />
+          </label>
+        ))}
+      </div>
+      <div className="flex items-center justify-between pt-1">
+        <p className="text-[10px] text-neutral-500 flex items-center gap-1">
+          <ShieldCheck className="w-3 h-3 text-emerald-500" /> Encrypted at rest. Secrets are never sent back to the browser.
+        </p>
+        <div className="flex gap-2">
+          <button type="button" onClick={onCancel} className={`${btnCls} text-neutral-300 hover:bg-neutral-800`}>Cancel</button>
+          <button type="button" disabled={busy} onClick={save} className={`${btnCls} bg-violet-600 hover:bg-violet-500 text-white`}>
+            {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} Save
+          </button>
+        </div>
+      </div>
+    </div>
+  );
+}
+
+function CredentialsTab({ credentials, reload, onToast }) {
+  const [editing, setEditing] = useState(null); // null | {} (new) | credential
+
+  const remove = async (c) => {
+    if (!window.confirm(`Delete credential "${c.name}"?`)) return;
+    try {
+      await api(`/credentials/${c.id}`, { method: 'DELETE' });
+      onToast?.(`Deleted "${c.name}"`, 'success');
+      reload();
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    }
+  };
+
+  return (
+    <div className="space-y-3">
+      <div className="flex justify-between items-center">
+        <p className="text-[11px] text-neutral-400">Reusable credential profiles. Assign one primary (SSH / API) and one SNMP credential per target.</p>
+        {!editing && (
+          <button type="button" onClick={() => setEditing({})} className={`${btnCls} bg-violet-600/20 border border-violet-500/40 text-violet-200 hover:bg-violet-600/30`}>
+            <Plus className="w-3.5 h-3.5" /> New credential
+          </button>
+        )}
+      </div>
+      {editing && (
+        <CredentialForm
+          initial={editing.id ? editing : null}
+          onToast={onToast}
+          onCancel={() => setEditing(null)}
+          onSaved={() => {
+            setEditing(null);
+            reload();
+          }}
+        />
+      )}
+      {credentials.length === 0 && !editing && <div className="text-xs text-neutral-500 py-8 text-center">No credentials yet.</div>}
+      {credentials.map((c) => (
+        <div key={c.id} className="p-3 rounded-xl bg-[#202024] border border-neutral-800 flex items-center justify-between gap-3">
+          <div className="min-w-0">
+            <div className="flex items-center gap-2">
+              <KeyRound className="w-3.5 h-3.5 text-violet-400" />
+              <span className="text-xs font-semibold text-white">{c.name}</span>
+              <span className="px-1.5 py-0.5 rounded bg-neutral-800 border border-neutral-700 text-[10px] text-neutral-300">{KIND_LABELS[c.kind]}</span>
+            </div>
+            <div className="text-[11px] text-neutral-400 mt-1">
+              {c.username && <span className="mr-3">user: <span className="font-mono text-neutral-300">{c.username}</span></span>}
+              {c.params?.port && <span className="mr-3">port {c.params.port}</span>}
+              {Object.entries(c.secretsSet || {}).map(([f, set]) => (
+                <span key={f} className={`mr-2 ${set ? 'text-emerald-400' : 'text-neutral-600'}`}>{f} {set ? '✓' : '–'}</span>
+              ))}
+              <span className="text-neutral-500">· used by {c.usedBy} target(s)</span>
+            </div>
+          </div>
+          <div className="flex gap-1">
+            <button type="button" title="Edit" onClick={() => setEditing(c)} className="p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-neutral-800"><Pencil className="w-3.5 h-3.5" /></button>
+            <button type="button" title="Delete" onClick={() => remove(c)} className="p-1.5 rounded-lg text-neutral-400 hover:text-red-400 hover:bg-neutral-800"><Trash2 className="w-3.5 h-3.5" /></button>
+          </div>
+        </div>
+      ))}
+    </div>
+  );
+}
+
+// ------------------------------------------------------------------ targets
+function TargetForm({ initial, credentials, onSaved, onCancel, onToast }) {
+  const [form, setForm] = useState({
+    name: initial?.name || '',
+    mgmtIp: initial?.mgmtIp || '',
+    driver: initial?.driver || 'auto',
+    credentialId: initial?.credentialId || '',
+    snmpCredentialId: initial?.snmpCredentialId || '',
+    enabled: initial?.enabled !== false
+  });
+  const [busy, setBusy] = useState(false);
+  const primary = credentials.filter((c) => c.kind === 'ssh' || c.kind === 'api_token');
+  const snmp = credentials.filter((c) => c.kind.startsWith('snmp'));
+
+  const save = async () => {
+    setBusy(true);
+    try {
+      const saved = initial?.id
+        ? await api(`/targets/${initial.id}`, { method: 'PUT', body: form })
+        : await api('/targets', { method: 'POST', body: form });
+      onToast?.(`Target "${saved.name}" saved`, 'success');
+      onSaved(saved);
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    } finally {
+      setBusy(false);
+    }
+  };
+  const set = (k) => (e) => setForm({ ...form, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value });
+
+  return (
+    <div className="p-3.5 rounded-xl bg-[#1e1e22] border border-violet-500/30 space-y-2.5">
+      <div className="grid grid-cols-3 gap-2.5">
+        <label className="text-[11px] text-neutral-400 space-y-1"><span>Name</span><input className={inputCls} value={form.name} onChange={set('name')} /></label>
+        <label className="text-[11px] text-neutral-400 space-y-1"><span>Management IP</span><input className={inputCls} value={form.mgmtIp} onChange={set('mgmtIp')} placeholder="10.10.1.1" /></label>
+        <label className="text-[11px] text-neutral-400 space-y-1">
+          <span>Driver</span>
+          <select className={inputCls} value={form.driver} onChange={set('driver')}>
+            {Object.entries(DRIVER_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
+          </select>
+        </label>
+        <label className="text-[11px] text-neutral-400 space-y-1">
+          <span>Primary credential (SSH / API)</span>
+          <select className={inputCls} value={form.credentialId} onChange={set('credentialId')}>
+            <option value="">— none —</option>
+            {primary.map((c) => <option key={c.id} value={c.id}>{c.name} ({KIND_LABELS[c.kind]})</option>)}
+          </select>
+        </label>
+        <label className="text-[11px] text-neutral-400 space-y-1">
+          <span>SNMP credential</span>
+          <select className={inputCls} value={form.snmpCredentialId} onChange={set('snmpCredentialId')}>
+            <option value="">— none —</option>
+            {snmp.map((c) => <option key={c.id} value={c.id}>{c.name} ({KIND_LABELS[c.kind]})</option>)}
+          </select>
+        </label>
+        <label className="text-[11px] text-neutral-400 flex items-center gap-2 pt-5">
+          <input type="checkbox" checked={form.enabled} onChange={set('enabled')} /> <span>Enabled</span>
+        </label>
+      </div>
+      <div className="flex justify-end gap-2">
+        <button type="button" onClick={onCancel} className={`${btnCls} text-neutral-300 hover:bg-neutral-800`}>Cancel</button>
+        <button type="button" disabled={busy} onClick={save} className={`${btnCls} bg-violet-600 hover:bg-violet-500 text-white`}>
+          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} Save
+        </button>
+      </div>
+    </div>
+  );
+}
+
+function ProbeResult({ job }) {
+  if (!job) return null;
+  if (job.status === 'failed') {
+    return <div className="mt-2 text-[11px] text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-2.5 py-1.5">{job.error}</div>;
+  }
+  const r = job.result;
+  if (job.status !== 'done' || !r) return null;
+  const d = r.device || {};
+  return (
+    <div className="mt-2 text-[11px] bg-emerald-500/10 border border-emerald-500/30 rounded-lg px-2.5 py-1.5 space-y-0.5">
+      <div className="text-emerald-200">
+        <span className="font-semibold">{d.hostname || '(no hostname)'}</span>
+        {d.vendor && <span className="ml-2">{d.vendor}</span>}
+        {d.platform && <span className="ml-1 text-emerald-300/80">({d.platform})</span>}
+        {d.os_version && <span className="ml-2 font-mono">v{d.os_version}</span>}
+        {d.model && <span className="ml-2">{d.model}</span>}
+        {d.serial && <span className="ml-2 font-mono">SN {d.serial}</span>}
+        <span className="ml-2 text-neutral-400">via {r.driver} · {r.duration_ms} ms</span>
+      </div>
+      {(r.warnings || []).map((w) => <div key={w} className="text-amber-300">⚠ {w}</div>)}
+    </div>
+  );
+}
+
+function TargetsTab({ targets, credentials, activeSite, reload, onToast }) {
+  const [editing, setEditing] = useState(null);
+  const [probing, setProbing] = useState({}); // targetId -> job
+  const [importing, setImporting] = useState(false);
+  const [importCreds, setImportCreds] = useState({ credentialId: '', snmpCredentialId: '', driver: 'auto' });
+  const pollers = useRef({});
+
+  useEffect(() => () => Object.values(pollers.current).forEach(clearTimeout), []);
+
+  const poll = useCallback(
+    (targetId, jobId, startedAt) => {
+      pollers.current[targetId] = setTimeout(async () => {
+        try {
+          const job = await api(`/jobs/${jobId}`);
+          setProbing((p) => ({ ...p, [targetId]: job }));
+          if (job.status === 'queued' || job.status === 'running') {
+            if (Date.now() - startedAt > 120000) {
+              setProbing((p) => ({ ...p, [targetId]: { ...job, status: 'failed', error: 'No collector picked up the job (is topoforge-collector running?)' } }));
+              return;
+            }
+            poll(targetId, jobId, startedAt);
+          } else {
+            reload();
+          }
+        } catch (err) {
+          onToast?.(err.message, 'error');
+        }
+      }, 700);
+    },
+    [reload, onToast]
+  );
+
+  const probe = async (t) => {
+    try {
+      const job = await api(`/targets/${t.id}/probe`, { method: 'POST' });
+      setProbing((p) => ({ ...p, [t.id]: job }));
+      poll(t.id, job.id, Date.now());
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    }
+  };
+
+  const remove = async (t) => {
+    if (!window.confirm(`Remove target "${t.name}"? (Only the discovery target; nothing changes in NetBox.)`)) return;
+    try {
+      await api(`/targets/${t.id}`, { method: 'DELETE' });
+      reload();
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    }
+  };
+
+  const importSite = async () => {
+    try {
+      const r = await api(`/targets/import-site/${activeSite.id}`, { method: 'POST', body: importCreds });
+      onToast?.(`Imported ${r.created} target(s) from ${r.site}${r.skipped ? `, ${r.skipped} already existed` : ''}`, 'success');
+      if (r.errors?.length) onToast?.(r.errors.slice(0, 3).join(' | '), 'error');
+      setImporting(false);
+      reload();
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    }
+  };
+
+  const credName = (id) => credentials.find((c) => c.id === id)?.name;
+  const isBusy = (j) => j && (j.status === 'queued' || j.status === 'running');
+
+  return (
+    <div className="space-y-3">
+      <div className="flex justify-between items-center gap-2">
+        <p className="text-[11px] text-neutral-400">Devices the collector talks to. <span className="text-neutral-500">Test</span> checks every assigned credential.</p>
+        <div className="flex gap-2 shrink-0">
+          {activeSite && !importing && (
+            <button type="button" onClick={() => setImporting(true)} className={`${btnCls} bg-neutral-800 border border-neutral-700 text-neutral-200 hover:bg-neutral-700`}>
+              <Download className="w-3.5 h-3.5" /> Import “{activeSite.name}”
+            </button>
+          )}
+          {!editing && (
+            <button type="button" onClick={() => setEditing({})} className={`${btnCls} bg-violet-600/20 border border-violet-500/40 text-violet-200 hover:bg-violet-600/30`}>
+              <Plus className="w-3.5 h-3.5" /> New target
+            </button>
+          )}
+        </div>
+      </div>
+
+      {importing && (
+        <div className="p-3.5 rounded-xl bg-[#1e1e22] border border-sky-500/30 space-y-2.5">
+          <p className="text-[11px] text-neutral-300">Create a target for every device of <b>{activeSite.name}</b> that has a NetBox primary IP, using:</p>
+          <div className="grid grid-cols-3 gap-2.5">
+            <select className={inputCls} value={importCreds.driver} onChange={(e) => setImportCreds({ ...importCreds, driver: e.target.value })}>
+              {Object.entries(DRIVER_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
+            </select>
+            <select className={inputCls} value={importCreds.credentialId} onChange={(e) => setImportCreds({ ...importCreds, credentialId: e.target.value })}>
+              <option value="">Primary: none</option>
+              {credentials.filter((c) => c.kind === 'ssh' || c.kind === 'api_token').map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
+            </select>
+            <select className={inputCls} value={importCreds.snmpCredentialId} onChange={(e) => setImportCreds({ ...importCreds, snmpCredentialId: e.target.value })}>
+              <option value="">SNMP: none</option>
+              {credentials.filter((c) => c.kind.startsWith('snmp')).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
+            </select>
+          </div>
+          <div className="flex justify-end gap-2">
+            <button type="button" onClick={() => setImporting(false)} className={`${btnCls} text-neutral-300 hover:bg-neutral-800`}>Cancel</button>
+            <button type="button" onClick={importSite} className={`${btnCls} bg-sky-600 hover:bg-sky-500 text-white`}><Download className="w-3.5 h-3.5" /> Import</button>
+          </div>
+        </div>
+      )}
+
+      {editing && (
+        <TargetForm
+          initial={editing.id ? editing : null}
+          credentials={credentials}
+          onToast={onToast}
+          onCancel={() => setEditing(null)}
+          onSaved={() => {
+            setEditing(null);
+            reload();
+          }}
+        />
+      )}
+
+      {targets.length === 0 && !editing && !importing && (
+        <div className="text-xs text-neutral-500 py-8 text-center">No targets yet. Create credentials first, then import a site or add a target.</div>
+      )}
+
+      {targets.map((t) => {
+        const job = probing[t.id];
+        return (
+          <div key={t.id} className={`p-3 rounded-xl bg-[#202024] border ${t.enabled ? 'border-neutral-800' : 'border-neutral-800 opacity-60'}`}>
+            <div className="flex items-center justify-between gap-3">
+              <div className="min-w-0">
+                <div className="flex items-center gap-2">
+                  {t.lastStatus === 'ok' ? <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" /> : t.lastStatus === 'error' ? <AlertTriangle className="w-3.5 h-3.5 text-amber-400" /> : <Server className="w-3.5 h-3.5 text-neutral-500" />}
+                  <span className="text-xs font-semibold text-white">{t.name}</span>
+                  <span className="font-mono text-[11px] text-neutral-300">{t.mgmtIp}</span>
+                  <span className="px-1.5 py-0.5 rounded bg-neutral-800 border border-neutral-700 text-[10px] text-neutral-300">{DRIVER_LABELS[t.driver] || t.driver}</span>
+                </div>
+                <div className="text-[11px] text-neutral-500 mt-1">
+                  {credName(t.credentialId) ? <span className="mr-3">primary: {credName(t.credentialId)}</span> : <span className="mr-3">primary: –</span>}
+                  {credName(t.snmpCredentialId) ? <span className="mr-3">snmp: {credName(t.snmpCredentialId)}</span> : <span className="mr-3">snmp: –</span>}
+                  <span>last seen {timeAgo(t.lastSeenAt)}</span>
+                  {t.lastStatus === 'error' && !job && <span className="ml-2 text-amber-400/90">{t.lastError}</span>}
+                </div>
+              </div>
+              <div className="flex gap-1 shrink-0">
+                <button type="button" disabled={isBusy(job)} onClick={() => probe(t)} className={`${btnCls} bg-emerald-600/20 border border-emerald-500/40 text-emerald-200 hover:bg-emerald-600/30`}>
+                  {isBusy(job) ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
+                  {isBusy(job) ? (job.status === 'queued' ? 'Queued' : 'Testing') : 'Test'}
+                </button>
+                <button type="button" title="Edit" onClick={() => setEditing(t)} className="p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-neutral-800"><Pencil className="w-3.5 h-3.5" /></button>
+                <button type="button" title="Remove" onClick={() => remove(t)} className="p-1.5 rounded-lg text-neutral-400 hover:text-red-400 hover:bg-neutral-800"><Trash2 className="w-3.5 h-3.5" /></button>
+              </div>
+            </div>
+            <ProbeResult job={job} />
+          </div>
+        );
+      })}
+    </div>
+  );
+}
+
+// ------------------------------------------------------------------ modal
+export default function DiscoveryModal({ isOpen, onClose, activeSite, onToast }) {
+  const [tab, setTab] = useState('targets');
+  const [credentials, setCredentials] = useState([]);
+  const [targets, setTargets] = useState([]);
+  const [status, setStatus] = useState(null);
+
+  const reload = useCallback(async () => {
+    try {
+      const [c, t, s] = await Promise.all([api('/credentials'), api('/targets'), api('/status')]);
+      setCredentials(c);
+      setTargets(t);
+      setStatus(s);
+    } catch (err) {
+      onToast?.(err.message, 'error');
+    }
+  }, [onToast]);
+
+  useEffect(() => {
+    if (!isOpen) return undefined;
+    reload();
+    const id = setInterval(() => api('/status').then(setStatus).catch(() => {}), 10000);
+    return () => clearInterval(id);
+  }, [isOpen, reload]);
+
+  if (!isOpen) return null;
+  const online = (status?.collectors || []).filter((c) => c.online);
+
+  return (
+    <div className="fixed inset-0 z-[145] bg-black/75 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
+      <div className="w-full max-w-4xl max-h-[88vh] bg-[#232326] border border-neutral-700/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-neutral-200">
+        <div className="px-5 py-3.5 bg-[#1b1b1e] border-b border-neutral-800 flex items-center justify-between gap-3 shrink-0">
+          <div className="flex items-center gap-3">
+            <div className="w-9 h-9 rounded-xl bg-violet-500/15 border border-violet-500/35 flex items-center justify-center">
+              <Radar className="w-5 h-5 text-violet-400" />
+            </div>
+            <div>
+              <h2 className="text-sm font-bold text-white tracking-wide">Device Discovery</h2>
+              <p className="text-[11px] text-neutral-400">Collector credentials & targets · Phase 0 (connectivity test)</p>
+            </div>
+          </div>
+          <div className="flex items-center gap-3">
+            <span
+              className={`flex items-center gap-1.5 px-2 py-1 rounded-lg border text-[11px] ${online.length ? 'bg-emerald-500/10 border-emerald-500/35 text-emerald-300' : 'bg-red-500/10 border-red-500/35 text-red-300'}`}
+              title={online.length ? online.map((c) => `${c.id} v${c.version}`).join('\n') : 'No collector has contacted the backend in the last 30s'}
+            >
+              <span className={`w-2 h-2 rounded-full ${online.length ? 'bg-emerald-400' : 'bg-red-500 animate-pulse'}`} />
+              {online.length ? `Collector online${online[0].version ? ` · v${online[0].version}` : ''}` : 'Collector offline'}
+            </span>
+            <button type="button" onClick={onClose} className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg"><X className="w-4 h-4" /></button>
+          </div>
+        </div>
+
+        <div className="px-5 pt-2.5 bg-[#1e1e22] border-b border-neutral-800 flex gap-2 shrink-0">
+          {[
+            ['targets', `Targets (${targets.length})`, Server],
+            ['credentials', `Credentials (${credentials.length})`, KeyRound]
+          ].map(([key, label, Icon]) => (
+            <button
+              key={key}
+              type="button"
+              onClick={() => setTab(key)}
+              className={`flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 -mb-px ${tab === key ? 'border-violet-500 text-white' : 'border-transparent text-neutral-400 hover:text-neutral-200'}`}
+            >
+              <Icon className="w-3.5 h-3.5" /> {label}
+            </button>
+          ))}
+        </div>
+
+        <div className="p-5 overflow-y-auto">
+          {tab === 'targets' ? (
+            <TargetsTab targets={targets} credentials={credentials} activeSite={activeSite} reload={reload} onToast={onToast} />
+          ) : (
+            <CredentialsTab credentials={credentials} reload={reload} onToast={onToast} />
+          )}
+        </div>
+      </div>
+    </div>
+  );
+}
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
chmod +x collector/install-collector.sh

echo "==> Syntax check"
for f in backend/services/crypto.service.js backend/services/settings.service.js backend/services/auditLog.service.js \
         backend/modules/index.js backend/modules/discovery/*.js; do node --check "$f"; done
echo "    OK"

for p in 'collector/.venv/' '__pycache__/' '.patch-backup-*/'; do
  grep -qxF "$p" .gitignore 2>/dev/null || echo "$p" >> .gitignore
done

if [[ -d frontend/node_modules ]]; then
  echo "==> Building frontend"
  (cd frontend && npm run build >/dev/null) && echo "    OK"
else
  echo "    frontend/node_modules not found: run 'cd frontend && npm install && npm run build' yourself."
fi

cat <<'MSG'

Done. Next steps:

 1) Deploy frontend + restart backend
      sudo cp -r frontend/dist/. /var/www/topoforge/
      sudo systemctl restart topoforge
      sudo journalctl -u topoforge -n 20 --no-pager | grep -E "Crypto|Settings|running"
    On first start the backend creates its encryption key and prints where it is, e.g.
      [Crypto] Generated new secret key at /home/<user>/.config/topoforge/secret.key
    BACK THAT FILE UP. Without it the stored secrets (NetBox token, device credentials)
    cannot be decrypted. It is intentionally NOT inside the app folder.

 2) Install the collector
      online : bash collector/install-collector.sh
      offline: bash collector/install-collector.sh --bundle   (on an online machine, same OS/Python)
               copy collector/wheels/ here, then: bash collector/install-collector.sh --offline

 3) In TopoForge: user menu > Device Discovery
      Credentials: add an SNMP and an SSH / FortiGate API credential
      Targets    : "Import <site>" then press Test on a device

Rollback: copy the files back from the backup folder, delete backend/services/crypto.service.js,
backend/modules/discovery/, frontend/src/components/modals/DiscoveryModal.jsx and collector/,
then rebuild/restart. Note: secrets already encrypted stay encrypted, so after a rollback
re-enter the NetBox token and Zabbix password in the UI.
MSG
