const { db } = require('../db/database');

const getSetting = (key, fallback = '') => {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
};

const setSetting = (key, value) => {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value ?? ''));
};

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