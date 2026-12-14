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
// a crash or restart during apply leaves 'applying': nothing is running any more
db.prepare("UPDATE discovery_changesets SET status = 'partial' WHERE status = 'applying'").run();

module.exports = { db };
