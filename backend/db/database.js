const Database = require('better-sqlite3');
const path = require('path');

// Always resolve database.db in the root of topoforge-backend/
const db = new Database(path.join(__dirname, '..', 'database.db'));

// Create Core Tables
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS sites (
    id TEXT PRIMARY KEY,
    name TEXT,
    createdAt INTEGER,
    netboxSiteSlug TEXT DEFAULT '',
    netboxSiteId INTEGER DEFAULT NULL
  );
  CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY,
    siteId TEXT,
    type TEXT,
    name TEXT,
    description TEXT,
    url TEXT,
    x REAL,
    y REAL,
    netboxDeviceId INTEGER DEFAULT NULL,
    netboxStatus TEXT DEFAULT '',
    netboxIp TEXT DEFAULT '',
    netboxRack TEXT DEFAULT '',
    netboxModel TEXT DEFAULT '',
    remoteSiteId TEXT DEFAULT '',
    remoteSiteName TEXT DEFAULT '',
    remoteSiteSlug TEXT DEFAULT '',
    remoteNodeId TEXT DEFAULT '',
    remoteDeviceType TEXT DEFAULT 'router'
  );
  CREATE TABLE IF NOT EXISTS links (
    id TEXT PRIMARY KEY,
    siteId TEXT,
    sourceId TEXT,
    targetId TEXT,
    type TEXT DEFAULT 'standard',
    sourcePort TEXT DEFAULT '',
    targetPort TEXT DEFAULT '',
    capacity TEXT DEFAULT '',
    label TEXT DEFAULT '',
    netboxCableId INTEGER DEFAULT NULL
  );
  CREATE TABLE IF NOT EXISTS zones (
    id TEXT PRIMARY KEY,
    siteId TEXT,
    title TEXT,
    color TEXT DEFAULT 'blue',
    borderStyle TEXT DEFAULT 'dashed',
    x REAL,
    y REAL,
    width REAL,
    height REAL
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT UNIQUE NOT NULL,
    passwordHash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'viewer',
    createdAt INTEGER
  );
  CREATE TABLE IF NOT EXISTS annotations (
    id TEXT PRIMARY KEY,
    siteId TEXT,
    text TEXT DEFAULT '',
    color TEXT DEFAULT 'amber',
    fontSize INTEGER DEFAULT 13,
    borderStyle TEXT DEFAULT 'solid',
    x REAL,
    y REAL,
    width REAL DEFAULT 220,
    height REAL DEFAULT 90
  );
`);

// Safe migrations helper for existing SQLite databases & future modules
const ensureColumn = (table, column, definition) => {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
};

ensureColumn('sites', 'netboxSiteSlug', "TEXT DEFAULT ''");
ensureColumn('sites', 'netboxSiteId', 'INTEGER DEFAULT NULL');

ensureColumn('nodes', 'netboxDeviceId', 'INTEGER DEFAULT NULL');
ensureColumn('nodes', 'netboxStatus', "TEXT DEFAULT ''");
ensureColumn('nodes', 'netboxIp', "TEXT DEFAULT ''");
ensureColumn('nodes', 'netboxRack', "TEXT DEFAULT ''");
ensureColumn('nodes', 'netboxModel', "TEXT DEFAULT ''");
ensureColumn('nodes', 'remoteSiteId', "TEXT DEFAULT ''");
ensureColumn('nodes', 'remoteSiteName', "TEXT DEFAULT ''");
ensureColumn('nodes', 'remoteSiteSlug', "TEXT DEFAULT ''");
ensureColumn('nodes', 'remoteNodeId', "TEXT DEFAULT ''");
ensureColumn('nodes', 'remoteDeviceType', "TEXT DEFAULT 'router'");

ensureColumn('links', 'type', "TEXT DEFAULT 'standard'");
ensureColumn('links', 'sourcePort', "TEXT DEFAULT ''");
ensureColumn('links', 'targetPort', "TEXT DEFAULT ''");
ensureColumn('links', 'capacity', "TEXT DEFAULT ''");
ensureColumn('links', 'label', "TEXT DEFAULT ''");
ensureColumn('links', 'netboxCableId', 'INTEGER DEFAULT NULL');
ensureColumn('links', 'lineStyle', "TEXT DEFAULT 'straight'");
ensureColumn('links', 'color', "TEXT DEFAULT ''");
ensureColumn('links', 'dashStyle', "TEXT DEFAULT 'solid'");
ensureColumn('links', 'usedBandwidth', "TEXT DEFAULT ''");
ensureColumn('links', 'sourceMemberPorts', "TEXT DEFAULT ''");
ensureColumn('links', 'targetMemberPorts', "TEXT DEFAULT ''");
ensureColumn('links', 'netboxCableIds', "TEXT DEFAULT ''");

// Sync safety (race guard + soft-delete):
//  updatedAt    -> last time a user (or a sync) wrote the row; sync never deletes rows touched after it started
//  missingSince -> first sync that did not find the row in NetBox; row is deleted only after a grace period
//  origin       -> 'user' (created in TopoForge) | 'netbox' (created by import/sync) | '' (legacy)
ensureColumn('nodes', 'updatedAt', 'INTEGER DEFAULT 0');
ensureColumn('nodes', 'missingSince', 'INTEGER DEFAULT NULL');
ensureColumn('nodes', 'origin', "TEXT DEFAULT ''");
ensureColumn('links', 'updatedAt', 'INTEGER DEFAULT 0');
ensureColumn('links', 'missingSince', 'INTEGER DEFAULT NULL');
// 9.4.0: custom sites (devices from any NetBox site, nothing written to NetBox)
ensureColumn('sites', 'kind', "TEXT DEFAULT ''");
ensureColumn('nodes', 'netboxSiteName', "TEXT DEFAULT ''");

db.exec(`
  CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    createdAt INTEGER NOT NULL,
    username TEXT NOT NULL,
    userRole TEXT DEFAULT '',
    ipAddress TEXT DEFAULT '',
    category TEXT NOT NULL,
    action TEXT NOT NULL,
    targetName TEXT DEFAULT '',
    siteName TEXT DEFAULT '',
    details TEXT DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_audit_logs_createdAt ON audit_logs(createdAt DESC);
  CREATE INDEX IF NOT EXISTS idx_audit_logs_category ON audit_logs(category);
  CREATE INDEX IF NOT EXISTS idx_nodes_siteId ON nodes(siteId);
  CREATE INDEX IF NOT EXISTS idx_links_siteId ON links(siteId);
  CREATE INDEX IF NOT EXISTS idx_zones_siteId ON zones(siteId);
  CREATE INDEX IF NOT EXISTS idx_annotations_siteId ON annotations(siteId);
`);


// Backfill remote_peer netboxDeviceId from matching local devices for inter-site NetBox cable sync
try {
  db.exec(`
    UPDATE nodes
    SET netboxDeviceId = (
      SELECT t.netboxDeviceId FROM nodes AS t
      WHERE t.id = nodes.remoteNodeId AND t.netboxDeviceId IS NOT NULL
    )
    WHERE type = 'remote_peer' AND netboxDeviceId IS NULL AND remoteNodeId != '';

    UPDATE nodes
    SET netboxDeviceId = (
      SELECT t.netboxDeviceId FROM nodes AS t
      WHERE t.type != 'remote_peer' AND t.netboxDeviceId IS NOT NULL
        AND LOWER(TRIM(t.name)) = LOWER(TRIM(nodes.name))
      LIMIT 1
    )
    WHERE type = 'remote_peer' AND netboxDeviceId IS NULL;
  `);
} catch (_) {}

module.exports = { db, ensureColumn };