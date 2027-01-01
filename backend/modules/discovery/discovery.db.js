/**
 * Discovery module schema (Phase 0).
 * Created on module load; safe to run on every start.
 */
const { db } = require('../../db/database');

db.exec(`
  CREATE TABLE IF NOT EXISTS discovery_credentials (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('ssh', 'snmp_v2c', 'snmp_v3', 'api_token')),
    username TEXT DEFAULT '',
    params_json TEXT DEFAULT '{}',     -- non-secret options (port, snmp v3 protocols, ...)
    secret_enc TEXT DEFAULT '',        -- AES-GCM encrypted JSON (password, community, keys, token)
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS discovery_targets (
    id TEXT PRIMARY KEY,
    site_id TEXT,
    node_id TEXT,
    netbox_device_id INTEGER,
    name TEXT NOT NULL,
    mgmt_ip TEXT NOT NULL,
    driver TEXT NOT NULL DEFAULT 'auto',
    credential_id TEXT,
    snmp_credential_id TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    last_status TEXT DEFAULT '',
    last_seen_at INTEGER,
    last_error TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_discovery_targets_ip ON discovery_targets(mgmt_ip);

  CREATE TABLE IF NOT EXISTS discovery_jobs (
    id TEXT PRIMARY KEY,
    target_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('probe', 'facts')),
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
    requested_by TEXT DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_owner TEXT DEFAULT '',
    lease_until INTEGER,
    error TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_discovery_jobs_status ON discovery_jobs(status, created_at);
  CREATE INDEX IF NOT EXISTS idx_discovery_jobs_target ON discovery_jobs(target_id, created_at);

  CREATE TABLE IF NOT EXISTS discovery_results (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    schema TEXT NOT NULL,
    data_json TEXT NOT NULL,
    collected_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_discovery_results_target ON discovery_results(target_id, collected_at);

  -- Phase 1: an inventory run = one 'facts' job per target, reported together
  CREATE TABLE IF NOT EXISTS discovery_runs (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK (scope IN ('all', 'site', 'target')),
    scope_id TEXT,
    scope_label TEXT DEFAULT '',
    requested_by TEXT DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('running', 'done', 'cancelled')),
    total INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    finished_at INTEGER,
    report_json TEXT,
    report_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_discovery_runs_created ON discovery_runs(created_at);

  CREATE TABLE IF NOT EXISTS discovery_run_jobs (
    run_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    PRIMARY KEY (run_id, job_id)
  );
  CREATE INDEX IF NOT EXISTS idx_discovery_run_jobs_job ON discovery_run_jobs(job_id);

  -- Phase 2: proposed NetBox changes built from a run's report, applied after approval
  CREATE TABLE IF NOT EXISTS discovery_changesets (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('draft', 'applying', 'applied', 'partial', 'discarded')),
    created_by TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    applied_by TEXT DEFAULT '',
    applied_at INTEGER,
    policies_json TEXT NOT NULL DEFAULT '{}',
    skipped_json TEXT NOT NULL DEFAULT '[]',
    ignored INTEGER NOT NULL DEFAULT 0,
    truncated INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_discovery_changesets_created ON discovery_changesets(created_at);

  CREATE TABLE IF NOT EXISTS discovery_changes (
    id TEXT PRIMARY KEY,
    changeset_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    policy TEXT NOT NULL,
    target_id TEXT,
    target_name TEXT DEFAULT '',
    netbox_device_id INTEGER,
    netbox_name TEXT DEFAULT '',
    field TEXT DEFAULT '',
    current_json TEXT,
    proposed_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'applied', 'failed', 'stale')),
    decided_by TEXT DEFAULT '',
    decided_at INTEGER,
    applied_at INTEGER,
    result TEXT DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_discovery_changes_set ON discovery_changes(changeset_id, seq);
`);
// Phase 5: devices that are not in NetBox yet (from LLDP/CDP neighbours, subnet sweeps and unlinked targets)
db.exec(`
  CREATE TABLE IF NOT EXISTS discovery_candidates (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL UNIQUE,            -- sn:SERIAL | ip:A.B.C.D | name:host
    ip TEXT DEFAULT '',
    name TEXT DEFAULT '',
    vendor TEXT DEFAULT '',
    platform TEXT DEFAULT '',
    model TEXT DEFAULT '',
    serial TEXT DEFAULT '',
    os_version TEXT DEFAULT '',
    sys_object_id TEXT DEFAULT '',
    sys_descr TEXT DEFAULT '',
    caps_json TEXT DEFAULT '[]',
    category TEXT NOT NULL DEFAULT 'other',
    source TEXT NOT NULL CHECK (source IN ('neighbor', 'sweep', 'target')),
    found_via TEXT DEFAULT '',
    source_target_id TEXT,
    source_netbox_device_id INTEGER,
    site_id TEXT,
    depth INTEGER NOT NULL DEFAULT 1,
    snmp_credential_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'ignored', 'created', 'failed')),
    netbox_device_id INTEGER,
    target_id TEXT,
    result TEXT DEFAULT '',
    decided_by TEXT DEFAULT '',
    decided_at INTEGER,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    seen_count INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS idx_discovery_candidates_status ON discovery_candidates(status, last_seen);

  CREATE TABLE IF NOT EXISTS discovery_sweeps (
    id TEXT PRIMARY KEY,
    cidr TEXT NOT NULL,
    site_id TEXT,
    candidate_id TEXT,                   -- set when the sweep is a one-address probe of a candidate
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
    requested_by TEXT DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_owner TEXT DEFAULT '',
    lease_until INTEGER,
    error TEXT DEFAULT '',
    scanned INTEGER NOT NULL DEFAULT 0,
    alive INTEGER NOT NULL DEFAULT 0,
    snmp INTEGER NOT NULL DEFAULT 0,
    added INTEGER NOT NULL DEFAULT 0,
    result_json TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_discovery_sweeps_status ON discovery_sweeps(status, created_at);
`);
try {
  db.exec('ALTER TABLE discovery_targets ADD COLUMN crawl_depth INTEGER NOT NULL DEFAULT 0');
} catch (err) {
  if (!/duplicate column/i.test(err.message)) throw err;
}
db.prepare("UPDATE discovery_sweeps SET status = 'queued', lease_owner = '', lease_until = NULL WHERE status = 'running'").run();

// 8.1.0: Apply as a background job (progress, retries, next sets of the same run)
db.exec(`
  CREATE TABLE IF NOT EXISTS discovery_apply_jobs (
    id TEXT PRIMARY KEY,
    changeset_id TEXT NOT NULL,          -- the set being applied now
    first_changeset_id TEXT NOT NULL,
    run_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('running', 'done', 'stopped', 'cancelled', 'failed')),
    continue_sets INTEGER NOT NULL DEFAULT 0,
    sets_done INTEGER NOT NULL DEFAULT 0,
    set_number INTEGER NOT NULL DEFAULT 1,
    set_total INTEGER NOT NULL DEFAULT 0,
    set_done INTEGER NOT NULL DEFAULT 0,
    applied INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    stale INTEGER NOT NULL DEFAULT 0,
    retries INTEGER NOT NULL DEFAULT 0,
    remaining_after INTEGER NOT NULL DEFAULT 0, -- changes of the run not in any set yet
    to_review INTEGER NOT NULL DEFAULT 0,       -- changes left for a person (never automatic)
    message TEXT DEFAULT '',
    stopped_by TEXT DEFAULT '',
    created_by TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_discovery_apply_jobs_created ON discovery_apply_jobs(created_at);
`);
db.prepare(
  "UPDATE discovery_apply_jobs SET status = 'stopped', message = 'TopoForge restarted during the apply; press Apply to go on (approved changes are kept)', finished_at = ? WHERE status = 'running'"
).run(Date.now());

// 8.4.0: "Read device now" from the topology (read -> automatic changes to NetBox -> topology refresh)
db.exec(`
  CREATE TABLE IF NOT EXISTS discovery_device_syncs (
    id TEXT PRIMARY KEY,
    node_id TEXT,
    node_name TEXT DEFAULT '',
    site_id TEXT,
    target_id TEXT,
    run_id TEXT,
    changeset_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('reading', 'applying', 'refreshing', 'done', 'failed')),
    step_message TEXT DEFAULT '',
    applied INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    to_review INTEGER NOT NULL DEFAULT 0,
    warn TEXT DEFAULT '',
    error TEXT DEFAULT '',
    created_by TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_discovery_device_syncs_created ON discovery_device_syncs(created_at);
`);
db.prepare(
  "UPDATE discovery_device_syncs SET status = 'failed', error = 'TopoForge restarted during the read', finished_at = ? WHERE status IN ('reading', 'applying', 'refreshing')"
).run(Date.now());

// Phase 6: site schedules, their runs, and alerts
db.exec(`
  CREATE TABLE IF NOT EXISTS discovery_schedules (
    site_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    mode TEXT NOT NULL DEFAULT 'daily' CHECK (mode IN ('daily', 'weekly', 'interval')),
    time TEXT NOT NULL DEFAULT '02:00',      -- HH:MM, server time zone
    weekdays TEXT NOT NULL DEFAULT '[]',      -- JSON [0..6], 0 = Sunday
    interval_hours INTEGER NOT NULL DEFAULT 24,
    write_auto INTEGER NOT NULL DEFAULT 1,    -- write the "Automatic" changes to NetBox after the run
    next_run_at INTEGER,
    last_run_at INTEGER,
    updated_by TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS discovery_schedule_runs (
    id TEXT PRIMARY KEY,
    site_id TEXT NOT NULL,
    run_id TEXT,
    changeset_id TEXT,
    trigger TEXT NOT NULL DEFAULT 'schedule',   -- schedule | catch-up | manual
    status TEXT NOT NULL CHECK (status IN ('reading', 'applying', 'refreshing', 'done', 'failed', 'skipped')),
    step_message TEXT DEFAULT '',
    targets INTEGER NOT NULL DEFAULT 0,
    read_ok INTEGER NOT NULL DEFAULT 0,
    read_failed INTEGER NOT NULL DEFAULT 0,
    applied INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    to_review INTEGER NOT NULL DEFAULT 0,
    warn TEXT DEFAULT '',
    error TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_discovery_schedule_runs_site ON discovery_schedule_runs(site_id, created_at);

  CREATE TABLE IF NOT EXISTS discovery_alerts (
    id TEXT PRIMARY KEY,
    key TEXT NOT NULL,                          -- one open alert per key (kind:object)
    kind TEXT NOT NULL,                         -- read_failed | stale | review | new_devices | schedule
    severity TEXT NOT NULL CHECK (severity IN ('error', 'warning', 'info')),
    site_id TEXT,
    target_id TEXT,
    title TEXT NOT NULL,
    detail TEXT DEFAULT '',
    count INTEGER NOT NULL DEFAULT 1,
    first_at INTEGER NOT NULL,
    last_at INTEGER NOT NULL,
    acked_at INTEGER,
    acked_by TEXT DEFAULT '',
    acked_count INTEGER,
    resolved_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_discovery_alerts_key ON discovery_alerts(key, resolved_at);
  CREATE INDEX IF NOT EXISTS idx_discovery_alerts_last ON discovery_alerts(last_at);
`);
// Phase 13 (9.7.0): configuration backups. Own job queue (discovery_jobs only allows probe/facts);
// the lease of either queue never gives out a device that is busy in the other one.
db.exec(`
  CREATE TABLE IF NOT EXISTS config_jobs (
    id TEXT PRIMARY KEY,
    target_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
    requested_by TEXT DEFAULT '',
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_owner TEXT DEFAULT '',
    lease_until INTEGER,
    error TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_config_jobs_status ON config_jobs(status, created_at);
  CREATE INDEX IF NOT EXISTS idx_config_jobs_target ON config_jobs(target_id, created_at);

  CREATE TABLE IF NOT EXISTS config_snapshots (
    id TEXT PRIMARY KEY,
    target_id TEXT NOT NULL,
    collected_at INTEGER NOT NULL,      -- first read with this content
    last_seen_at INTEGER NOT NULL,      -- last read that still had this content
    reads INTEGER NOT NULL DEFAULT 1,
    hash TEXT NOT NULL,                 -- sha256 of the normalized text (secrets hidden, volatile lines removed)
    format TEXT NOT NULL,
    size INTEGER NOT NULL,
    line_count INTEGER NOT NULL,
    added INTEGER,                      -- against the version before it (NULL for the first one)
    removed INTEGER,
    driver TEXT DEFAULT '',
    text_enc TEXT NOT NULL              -- the device's output, AES-256-GCM like every secret
  );
  CREATE INDEX IF NOT EXISTS idx_config_snapshots_target ON config_snapshots(target_id, collected_at);

  CREATE TABLE IF NOT EXISTS config_state (
    target_id TEXT PRIMARY KEY,
    last_attempt_at INTEGER,
    last_ok_at INTEGER,
    last_error TEXT DEFAULT '',
    last_changed_at INTEGER
  );
`);
try { db.exec('ALTER TABLE discovery_schedules ADD COLUMN backup_configs INTEGER NOT NULL DEFAULT 0'); } catch (_) { /* exists */ }
// 9.7.1: devices deleted from Discovery whose configuration versions are still kept
db.exec(`
  CREATE TABLE IF NOT EXISTS config_devices (
    target_id TEXT PRIMARY KEY,         -- the deleted target's id (config_snapshots.target_id)
    name TEXT NOT NULL,
    mgmt_ip TEXT DEFAULT '',
    site_id TEXT,
    deleted_at INTEGER NOT NULL
  );
`);
db.prepare("UPDATE config_jobs SET status = 'queued', lease_owner = '', lease_until = NULL WHERE status = 'running'").run();

db.prepare(
  "UPDATE discovery_schedule_runs SET status = 'failed', error = 'TopoForge restarted during the scheduled run', finished_at = ? WHERE status IN ('reading', 'applying', 'refreshing')"
).run(Date.now());

// a crash or restart during apply leaves 'applying': nothing is running any more
db.prepare("UPDATE discovery_changesets SET status = 'partial' WHERE status = 'applying'").run();

module.exports = { db };
