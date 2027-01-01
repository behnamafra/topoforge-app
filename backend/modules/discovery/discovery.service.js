/**
 * Discovery service (Phase 0): credentials, targets, job queue with leases, results.
 */
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { db } = require('./discovery.db');
const { encryptJson, decryptJson } = require('../../services/crypto.service');
const { validate } = require('./schemaValidator');

const LEASE_MS = 5 * 60 * 1000;
const JOB_TIMEOUT_SEC = { probe: 15, facts: 30 }; // per-command timeout handed to the collector
const MAX_ATTEMPTS = 3;
const RESULTS_KEEP_PER_TARGET = 20;
const DRIVERS = ['auto', 'snmp', 'ios', 'nxos', 'junos', 'fortigate'];
const CREDENTIAL_KINDS = ['ssh', 'snmp_v2c', 'snmp_v3', 'api_token'];

// Which secret fields each credential kind accepts (everything else is rejected)
const SECRET_FIELDS = {
  ssh: ['password', 'enable_secret'],
  snmp_v2c: ['community'],
  snmp_v3: ['auth_key', 'priv_key'],
  api_token: ['token']
};
const PARAM_FIELDS = {
  ssh: ['port'],
  snmp_v2c: ['port'],
  snmp_v3: ['port', 'auth_protocol', 'priv_protocol'],
  api_token: ['port', 'scheme', 'verify_tls']
};

const FACTS_SCHEMA = JSON.parse(fs.readFileSync(path.join(__dirname, 'facts.v1.schema.json'), 'utf8'));

const now = () => Date.now();
const uuid = () => crypto.randomUUID();

class DiscoveryError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------- credentials
const pick = (obj, keys) => {
  const out = {};
  for (const k of keys) if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== '') out[k] = obj[k];
  return out;
};

function credentialToPublic(row) {
  const secretFields = SECRET_FIELDS[row.kind] || [];
  let present = {};
  try {
    const s = decryptJson(row.secret_enc);
    present = Object.fromEntries(secretFields.map((f) => [f, Boolean(s[f])]));
  } catch (_) {
    present = Object.fromEntries(secretFields.map((f) => [f, false]));
  }
  const usedBy = db
    .prepare('SELECT COUNT(*) AS c FROM discovery_targets WHERE credential_id = ? OR snmp_credential_id = ?')
    .get(row.id, row.id).c;
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    username: row.username || '',
    params: JSON.parse(row.params_json || '{}'),
    secretsSet: present, // { password: true, enable_secret: false } - values never leave the server
    usedBy,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function listCredentials() {
  return db.prepare('SELECT * FROM discovery_credentials ORDER BY name').all().map(credentialToPublic);
}

function saveCredential(input, id = null) {
  const existing = id ? db.prepare('SELECT * FROM discovery_credentials WHERE id = ?').get(id) : null;
  if (id && !existing) throw new DiscoveryError('Credential not found', 404);

  const kind = existing ? existing.kind : String(input.kind || '');
  if (!CREDENTIAL_KINDS.includes(kind)) throw new DiscoveryError(`kind must be one of ${CREDENTIAL_KINDS.join(', ')}`);
  const name = String(input.name ?? existing?.name ?? '').trim();
  if (!name) throw new DiscoveryError('name is required');

  const params = { ...(existing ? JSON.parse(existing.params_json || '{}') : {}), ...pick(input.params, PARAM_FIELDS[kind]) };
  if (params.port !== undefined) {
    const p = Number(params.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new DiscoveryError('port must be 1-65535');
    params.port = p;
  }
  if (params.verify_tls !== undefined) params.verify_tls = Boolean(params.verify_tls);

  // Secrets: only overwrite fields that were sent (empty string keeps the old value)
  const oldSecret = existing ? decryptJson(existing.secret_enc) : {};
  const newSecret = { ...oldSecret, ...pick(input.secret, SECRET_FIELDS[kind]) };
  const required = { ssh: ['password'], snmp_v2c: ['community'], snmp_v3: [], api_token: ['token'] }[kind];
  for (const f of required) if (!newSecret[f]) throw new DiscoveryError(`${f} is required for ${kind}`);
  const username = String(input.username ?? existing?.username ?? '').trim();
  if ((kind === 'ssh' || kind === 'snmp_v3') && !username) throw new DiscoveryError('username is required');

  const t = now();
  try {
    if (existing) {
      db.prepare(
        'UPDATE discovery_credentials SET name = ?, username = ?, params_json = ?, secret_enc = ?, updated_at = ? WHERE id = ?'
      ).run(name, username, JSON.stringify(params), encryptJson(newSecret), t, id);
    } else {
      id = uuid();
      db.prepare(
        'INSERT INTO discovery_credentials (id, name, kind, username, params_json, secret_enc, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(id, name, kind, username, JSON.stringify(params), encryptJson(newSecret), t, t);
    }
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) throw new DiscoveryError(`A credential named "${name}" already exists`, 409);
    throw err;
  }
  return credentialToPublic(db.prepare('SELECT * FROM discovery_credentials WHERE id = ?').get(id));
}

function deleteCredential(id) {
  const row = db.prepare('SELECT * FROM discovery_credentials WHERE id = ?').get(id);
  if (!row) throw new DiscoveryError('Credential not found', 404);
  const used = credentialToPublic(row).usedBy;
  if (used) throw new DiscoveryError(`Credential is used by ${used} target(s); reassign them first`, 409);
  db.prepare('DELETE FROM discovery_credentials WHERE id = ?').run(id);
  return { success: true, name: row.name };
}

function credentialForCollector(id) {
  if (!id) return null;
  const row = db.prepare('SELECT * FROM discovery_credentials WHERE id = ?').get(id);
  if (!row) return null;
  return {
    kind: row.kind,
    username: row.username || '',
    params: JSON.parse(row.params_json || '{}'),
    secret: decryptJson(row.secret_enc)
  };
}

// ---------------------------------------------------------------- targets
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

function normalizeIp(raw) {
  const ip = String(raw || '').trim().split('/')[0];
  if (!IPV4.test(ip)) throw new DiscoveryError(`Invalid management IPv4 address: ${raw}`);
  return ip;
}

function targetToPublic(row) {
  const lastJob = db
    .prepare('SELECT id, kind, status, error, created_at, finished_at FROM discovery_jobs WHERE target_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(row.id);
  return {
    id: row.id,
    siteId: row.site_id,
    nodeId: row.node_id,
    netboxDeviceId: row.netbox_device_id,
    name: row.name,
    mgmtIp: row.mgmt_ip,
    driver: row.driver,
    credentialId: row.credential_id,
    snmpCredentialId: row.snmp_credential_id,
    enabled: Boolean(row.enabled),
    lastStatus: row.last_status,
    lastSeenAt: row.last_seen_at,
    lastError: row.last_error,
    lastJob: lastJob || null
  };
}

function listTargets(siteId) {
  const rows = siteId
    ? db.prepare('SELECT * FROM discovery_targets WHERE site_id = ? ORDER BY name').all(siteId)
    : db.prepare('SELECT * FROM discovery_targets ORDER BY name').all();
  return rows.map(targetToPublic);
}

function assertCredential(id, allowedKinds, label) {
  if (!id) return null;
  const row = db.prepare('SELECT kind FROM discovery_credentials WHERE id = ?').get(id);
  if (!row) throw new DiscoveryError(`${label} not found`);
  if (!allowedKinds.includes(row.kind)) throw new DiscoveryError(`${label} must be ${allowedKinds.join(' or ')}`);
  return id;
}

function saveTarget(input, id = null) {
  const existing = id ? db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(id) : null;
  if (id && !existing) throw new DiscoveryError('Target not found', 404);
  const merged = { ...(existing ? targetToPublic(existing) : {}), ...input };

  const name = String(merged.name || '').trim();
  if (!name) throw new DiscoveryError('name is required');
  const mgmtIp = normalizeIp(merged.mgmtIp);
  const driver = String(merged.driver || 'auto');
  if (!DRIVERS.includes(driver)) throw new DiscoveryError(`driver must be one of ${DRIVERS.join(', ')}`);
  if (merged.netboxDeviceId !== undefined && merged.netboxDeviceId !== null && merged.netboxDeviceId !== '') {
    const nbId = Number(String(merged.netboxDeviceId).replace('#', ''));
    if (!Number.isInteger(nbId) || nbId <= 0) throw new DiscoveryError('NetBox device must be a NetBox device ID');
    merged.netboxDeviceId = nbId;
  } else {
    merged.netboxDeviceId = null;
  }
  const credentialId = assertCredential(merged.credentialId || null, ['ssh', 'api_token'], 'Primary credential');
  // 8.2.0: a driver chosen by hand must get the kind of credential it can use
  if (credentialId && merged.driver && merged.driver !== 'auto' && merged.driver !== 'snmp') {
    const kind = db.prepare('SELECT kind FROM discovery_credentials WHERE id = ?').get(credentialId).kind;
    const need = merged.driver === 'fortigate' ? 'api_token' : 'ssh';
    if (kind !== need) {
      throw new DiscoveryError(merged.driver === 'fortigate'
        ? 'The FortiGate driver reads the REST API: give this target an API token credential, not SSH'
        : `The ${merged.driver} driver uses SSH: give this target an SSH credential, not an API token`);
    }
  }
  const snmpCredentialId = assertCredential(merged.snmpCredentialId || null, ['snmp_v2c', 'snmp_v3'], 'SNMP credential');

  const t = now();
  try {
    if (existing) {
      db.prepare(
        `UPDATE discovery_targets SET name = ?, mgmt_ip = ?, driver = ?, credential_id = ?, snmp_credential_id = ?,
         enabled = ?, site_id = ?, node_id = ?, netbox_device_id = ?, updated_at = ? WHERE id = ?`
      ).run(
        name, mgmtIp, driver, credentialId, snmpCredentialId, merged.enabled === false ? 0 : 1,
        merged.siteId || null, merged.nodeId || null, merged.netboxDeviceId || null, t, id
      );
    } else {
      id = uuid();
      db.prepare(
        `INSERT INTO discovery_targets (id, site_id, node_id, netbox_device_id, name, mgmt_ip, driver, credential_id,
         snmp_credential_id, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        id, merged.siteId || null, merged.nodeId || null, merged.netboxDeviceId || null, name, mgmtIp, driver,
        credentialId, snmpCredentialId, merged.enabled === false ? 0 : 1, t, t
      );
    }
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) throw new DiscoveryError(`Another target already uses ${mgmtIp}`, 409);
    throw err;
  }
  // 9.7.1: a device deleted earlier with the same name: its configuration history continues here
  try {
    require('../configs/configs.service').reattachByName(id);
  } catch (err) {
    console.error('[Discovery] config history:', err.message);
  }
  return targetToPublic(db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(id));
}

function deleteTarget(id) {
  const row = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(id);
  if (!row) throw new DiscoveryError('Target not found', 404);
  const open = db.prepare("SELECT id FROM discovery_jobs WHERE target_id = ? AND status IN ('queued', 'running')").all(id).map((r) => r.id);
  db.transaction(() => {
    db.prepare("UPDATE discovery_jobs SET status = 'cancelled', finished_at = ? WHERE target_id = ? AND status IN ('queued', 'running')").run(now(), id);
    db.prepare('DELETE FROM discovery_results WHERE target_id = ?').run(id);
    // Phase 13 / 9.7.1: its configuration versions stay (Configs > Deleted devices) until retention removes them;
    // a new target with the same name continues the history
    db.prepare("UPDATE config_jobs SET status = 'cancelled', finished_at = ? WHERE target_id = ? AND status IN ('queued', 'running')").run(now(), id);
    if (db.prepare('SELECT 1 FROM config_snapshots WHERE target_id = ? LIMIT 1').get(id)) {
      db.prepare(
        `INSERT INTO config_devices (target_id, name, mgmt_ip, site_id, deleted_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(target_id) DO UPDATE SET name = excluded.name, mgmt_ip = excluded.mgmt_ip, site_id = excluded.site_id, deleted_at = excluded.deleted_at`
      ).run(id, row.name, row.mgmt_ip, row.site_id, now());
    } else {
      db.prepare('DELETE FROM config_state WHERE target_id = ?').run(id);
    }
    db.prepare('DELETE FROM discovery_targets WHERE id = ?').run(id);
  })();
  notifyFinished(open);
  return { success: true, name: row.name };
}

/** Create targets for every device of a site that has a primary IP (NetBox-synced nodes). */
function importTargetsFromSite(siteId, defaults = {}) {
  const site = db.prepare('SELECT id, name FROM sites WHERE id = ?').get(siteId);
  if (!site) throw new DiscoveryError('Site not found', 404);
  const nodes = db
    .prepare("SELECT id, name, netboxDeviceId, netboxIp, type FROM nodes WHERE siteId = ? AND type != 'remote_peer' AND COALESCE(netboxIp, '') != ''")
    .all(siteId);
  let created = 0;
  let skipped = 0;
  let linked = 0;
  const createdIds = [];
  const errors = [];
  for (const n of nodes) {
    let ip;
    try {
      ip = normalizeIp(n.netboxIp);
    } catch (e) {
      errors.push(`${n.name}: ${e.message}`);
      continue;
    }
    const existing = db.prepare('SELECT id, netbox_device_id, node_id, site_id FROM discovery_targets WHERE mgmt_ip = ?').get(ip);
    if (existing) {
      // an existing target (e.g. added by hand) gets the NetBox device of this node if it has none
      if (!existing.netbox_device_id && n.netboxDeviceId) {
        db.prepare('UPDATE discovery_targets SET netbox_device_id = ?, node_id = COALESCE(node_id, ?), site_id = COALESCE(site_id, ?), updated_at = ? WHERE id = ?')
          .run(n.netboxDeviceId, n.id, siteId, now(), existing.id);
        linked++;
      } else {
        skipped++;
      }
      continue;
    }
    const t = saveTarget({
      name: n.name,
      mgmtIp: ip,
      siteId,
      nodeId: n.id,
      netboxDeviceId: n.netboxDeviceId || null,
      driver: defaults.driver || 'auto',
      credentialId: defaults.credentialId || null,
      snmpCredentialId: defaults.snmpCredentialId || null
    });
    createdIds.push(t.id);
    created++;
  }
  return { site: site.name, created, skipped, linked, errors, createdIds };
}

// ---------------------------------------------------------------- jobs
// Phase 1 registers a hook to close inventory runs when their last job ends (avoids a require cycle)
// Phase 6: several listeners (inventory runs, alerts)
const jobsFinishedHooks = [];
function onJobsFinished(fn) {
  jobsFinishedHooks.push(fn);
}
function notifyFinished(jobIds) {
  if (!jobIds.length) return;
  for (const hook of jobsFinishedHooks) {
    try {
      hook(jobIds);
    } catch (err) {
      console.error('[Discovery] job-finished hook failed:', err.message);
    }
  }
}

function enqueueJob(targetId, kind, requestedBy) {
  if (!['probe', 'facts'].includes(kind)) throw new DiscoveryError(`Unknown job kind ${kind}`);
  const target = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(targetId);
  if (!target) throw new DiscoveryError('Target not found', 404);
  if (!target.credential_id && !target.snmp_credential_id) throw new DiscoveryError('Assign at least one credential to this target first');
  const pending = db
    .prepare("SELECT id FROM discovery_jobs WHERE target_id = ? AND kind = ? AND status IN ('queued', 'running')")
    .get(targetId, kind);
  if (pending) return getJob(pending.id); // idempotent: double-click does not queue twice
  const id = uuid();
  db.prepare(
    "INSERT INTO discovery_jobs (id, target_id, kind, status, requested_by, created_at) VALUES (?, ?, ?, 'queued', ?, ?)"
  ).run(id, targetId, kind, requestedBy || '', now());
  return getJob(id);
}

function getJob(id, { withResult = false } = {}) {
  const job = db.prepare('SELECT * FROM discovery_jobs WHERE id = ?').get(id);
  if (!job) return null;
  const out = {
    id: job.id,
    targetId: job.target_id,
    kind: job.kind,
    status: job.status,
    attempts: job.attempts,
    error: job.error,
    requestedBy: job.requested_by,
    createdAt: job.created_at,
    startedAt: job.started_at,
    finishedAt: job.finished_at
  };
  if (withResult) {
    const r = db.prepare('SELECT data_json, collected_at FROM discovery_results WHERE job_id = ?').get(id);
    out.result = r ? JSON.parse(r.data_json) : null;
  }
  return out;
}

function listJobs({ targetId, limit = 50 } = {}) {
  const lim = Math.min(200, Math.max(1, Number(limit) || 50));
  const rows = targetId
    ? db.prepare('SELECT id FROM discovery_jobs WHERE target_id = ? ORDER BY created_at DESC LIMIT ?').all(targetId, lim)
    : db.prepare('SELECT id FROM discovery_jobs ORDER BY created_at DESC LIMIT ?').all(lim);
  return rows.map((r) => getJob(r.id));
}

/**
 * Atomically lease the oldest runnable job.
 * Runnable = queued, or running with an expired lease (collector crashed) and attempts left.
 * Never hands out a job for a host that already has a running (unexpired) job.
 */
const leaseTx = db.transaction((collectorId, capabilities) => {
  const t = now();
  // Jobs whose lease expired too many times -> failed
  const expired = db
    .prepare("SELECT id FROM discovery_jobs WHERE status = 'running' AND lease_until < ? AND attempts >= ?")
    .all(t, MAX_ATTEMPTS)
    .map((r) => r.id);
  db.prepare(
    `UPDATE discovery_jobs SET status = 'failed', finished_at = ?, error = 'Collector lease expired ' || attempts || ' times'
     WHERE status = 'running' AND lease_until < ? AND attempts >= ?`
  ).run(t, t, MAX_ATTEMPTS);
  leaseTx.expired = expired;

  const kinds = capabilities.length ? capabilities : ['probe'];
  const job = db
    .prepare(
      `SELECT j.* FROM discovery_jobs j JOIN discovery_targets tg ON tg.id = j.target_id
       WHERE tg.enabled = 1
         AND j.kind IN (${kinds.map(() => '?').join(',')})
         AND (j.status = 'queued' OR (j.status = 'running' AND j.lease_until < ?))
         AND NOT EXISTS (
           SELECT 1 FROM discovery_jobs r JOIN discovery_targets rt ON rt.id = r.target_id
           WHERE r.status = 'running' AND r.lease_until >= ? AND rt.mgmt_ip = tg.mgmt_ip AND r.id != j.id)
         AND NOT EXISTS (
           SELECT 1 FROM config_jobs c JOIN discovery_targets ct ON ct.id = c.target_id
           WHERE c.status = 'running' AND c.lease_until >= ? AND ct.mgmt_ip = tg.mgmt_ip)
       ORDER BY j.created_at LIMIT 1`
    )
    .get(...kinds, t, t, t);
  if (!job) return null;

  db.prepare(
    `UPDATE discovery_jobs SET status = 'running', lease_owner = ?, lease_until = ?, attempts = attempts + 1,
     started_at = COALESCE(started_at, ?) WHERE id = ?`
  ).run(collectorId, t + LEASE_MS, t, job.id);
  return job;
});

function leaseJob(collectorId, capabilities = []) {
  leaseTx.expired = [];
  const job = leaseTx(collectorId, capabilities);
  notifyFinished(leaseTx.expired);
  if (!job) return null;
  const target = db.prepare('SELECT * FROM discovery_targets WHERE id = ?').get(job.target_id);
  return {
    job: { id: job.id, kind: job.kind, attempt: job.attempts + 1 },
    target: {
      id: target.id,
      name: target.name,
      mgmt_ip: target.mgmt_ip,
      driver: target.driver,
      netbox_device_id: target.netbox_device_id
    },
    credentials: {
      primary: credentialForCollector(target.credential_id),
      snmp: credentialForCollector(target.snmp_credential_id)
    },
    timeout_sec: JOB_TIMEOUT_SEC[job.kind] || 15
  };
}

function completeJob(jobId, collectorId, { status, data, error }) {
  const job = db.prepare('SELECT * FROM discovery_jobs WHERE id = ?').get(jobId);
  if (!job) throw new DiscoveryError('Job not found', 404);
  if (job.status !== 'running' || job.lease_owner !== collectorId) {
    // Lease expired and was handed to someone else, or the job was cancelled: drop silently
    throw new DiscoveryError('Job is not leased by this collector', 409);
  }
  const t = now();
  if (status === 'done') {
    const errors = validate(FACTS_SCHEMA, data);
    if (errors.length) {
      status = 'failed';
      error = `Result does not match facts/v1: ${errors.slice(0, 5).join('; ')}`;
    } else if (data.target?.target_id !== job.target_id) {
      status = 'failed';
      error = 'Result target does not match job target';
    }
  }

  db.transaction(() => {
    if (status === 'done') {
      db.prepare(
        'INSERT INTO discovery_results (id, job_id, target_id, schema, data_json, collected_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(uuid(), jobId, job.target_id, data.schema || 'facts/v1', JSON.stringify(data), t);
      // keep the last N results per target
      db.prepare(
        `DELETE FROM discovery_results WHERE target_id = ? AND id NOT IN (
           SELECT id FROM discovery_results WHERE target_id = ? ORDER BY collected_at DESC LIMIT ?)`
      ).run(job.target_id, job.target_id, RESULTS_KEEP_PER_TARGET);
      db.prepare("UPDATE discovery_targets SET last_status = 'ok', last_seen_at = ?, last_error = '' WHERE id = ?").run(
        t,
        job.target_id
      );
    } else {
      db.prepare("UPDATE discovery_targets SET last_status = 'error', last_error = ? WHERE id = ?").run(
        String(error || 'failed').slice(0, 1000),
        job.target_id
      );
    }
    db.prepare(
      "UPDATE discovery_jobs SET status = ?, error = ?, finished_at = ?, lease_until = NULL WHERE id = ?"
    ).run(status === 'done' ? 'done' : 'failed', status === 'done' ? '' : String(error || 'failed').slice(0, 2000), t, jobId);
  })();
  notifyFinished([jobId]);
  return getJob(jobId, { withResult: true });
}

// ---------------------------------------------------------------- collector health
const collectorSeen = new Map(); // collectorId -> { lastSeenAt, version, capabilities }

function touchCollector(collectorId, version, capabilities) {
  if (!collectorId) return;
  const prev = collectorSeen.get(collectorId);
  collectorSeen.set(collectorId, {
    lastSeenAt: now(),
    version: version || prev?.version || '',
    capabilities: Array.isArray(capabilities) ? capabilities.slice(0, 20) : prev?.capabilities || []
  });
}

function getStatus() {
  const t = now();
  const collectors = [...collectorSeen.entries()]
    .filter(([, v]) => t - v.lastSeenAt < 5 * 60 * 1000)
    .map(([id, v]) => ({ id, ...v, online: t - v.lastSeenAt < 30 * 1000 }));
  const counts = Object.fromEntries(
    db.prepare('SELECT status, COUNT(*) AS c FROM discovery_jobs GROUP BY status').all().map((r) => [r.status, r.c])
  );
  const online = collectors.filter((c) => c.online);
  return {
    collectors,
    jobs: counts,
    drivers: DRIVERS,
    credentialKinds: CREDENTIAL_KINDS,
    // Phase 1 needs a collector that advertises "facts" (collector >= 0.2.0)
    inventorySupported: online.some((c) => (c.capabilities || []).includes('facts')),
    // Phase 5 subnet sweeps need collector >= 0.5.0
    sweepSupported: online.some((c) => (c.capabilities || []).includes('sweep')),
    // Phase 13 configuration backups need collector >= 0.6.0
    configSupported: online.some((c) => (c.capabilities || []).includes('config'))
  };
}

module.exports = {
  DiscoveryError,
  listCredentials,
  saveCredential,
  deleteCredential,
  listTargets,
  saveTarget,
  deleteTarget,
  importTargetsFromSite,
  enqueueJob,
  getJob,
  listJobs,
  leaseJob,
  completeJob,
  touchCollector,
  getStatus,
  onJobsFinished,
  credentialForCollector,
  collectorsOnline: () => [...collectorSeen.values()].filter((c) => Date.now() - c.lastSeenAt < 60000)
};
