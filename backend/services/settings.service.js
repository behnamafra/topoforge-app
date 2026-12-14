const { db } = require('../db/database');
const { encrypt, decrypt, isEncrypted } = require('./crypto.service');

// Settings that are stored encrypted at rest (transparent for callers)
const SECRET_SETTING_KEYS = new Set(['netbox_token', 'zabbix_token', 'zabbix_password', 'auth_secret']);
const warnedUndecryptable = new Set();

const getSetting = (key, fallback = '') => {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  if (!isEncrypted(row.value)) return row.value;
  try {
    return decrypt(row.value);
  } catch (err) {
    if (!warnedUndecryptable.has(key)) {
      warnedUndecryptable.add(key);
      console.error(`[Settings] Cannot decrypt "${key}" (wrong or missing secret key?). Treating as empty; re-enter it in the UI.`);
    }
    return fallback;
  }
};

const setSetting = (key, value) => {
  const raw = String(value ?? '');
  const stored = SECRET_SETTING_KEYS.has(key) && raw ? encrypt(raw) : raw;
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, stored);
};

// One-time migration: encrypt secrets that were saved in plaintext by older versions
(function encryptLegacyPlaintextSecrets() {
  try {
    const rows = db.prepare(`SELECT key, value FROM settings WHERE key IN (${[...SECRET_SETTING_KEYS].map(() => '?').join(',')})`).all(...SECRET_SETTING_KEYS);
    let migrated = 0;
    for (const r of rows) {
      if (r.value && !isEncrypted(r.value)) {
        db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(encrypt(r.value), r.key);
        migrated++;
      }
    }
    if (migrated) console.log(`[Settings] Encrypted ${migrated} plaintext secret setting(s) at rest.`);
  } catch (err) {
    console.error('[Settings] Secret migration failed:', err.message);
  }
})();

const getNetboxConfig = () => ({
  url: getSetting('netbox_url', '').replace(/\/+$/, ''),
  token: getSetting('netbox_token', ''),
  autoSyncEnabled: getSetting('netbox_auto_sync_enabled', '1') !== '0',
  syncIntervalSec: Math.min(3600, Math.max(5, Number(getSetting('netbox_sync_interval_sec', '60')) || 60))
});

// Feature flag helper for optional future modules (zabbix, ping, audit)
const isModuleEnabled = (moduleName, defaultEnabled = false) => {
  const val = getSetting(`module_${moduleName}_enabled`, '');
  if (val === '') return defaultEnabled;
  return val === 'true' || val === '1';
};

module.exports = {
  getSetting,
  setSetting,
  getNetboxConfig,
  isModuleEnabled
};