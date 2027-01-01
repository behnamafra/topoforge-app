/**
 * Phase 6: automation settings (Device Discovery › Schedules).
 *   staleDays           a target not read successfully for this long raises a "stale" alert
 *   alertRetentionDays  resolved alerts are deleted after this long
 *   historyDays         runs, jobs, schedule history and device reads older than this are deleted
 *                       (the 30 newest runs are always kept)
 */
const { getSetting, setSetting } = require('../../services/settings.service');
const { DiscoveryError } = require('./discovery.service');

// 9.7.0: configKeepDays / configKeepMin - configuration versions older than configKeepDays are deleted,
//        but the newest configKeepMin of each device always stay
const LIMITS = { staleDays: [1, 365, 30], alertRetentionDays: [7, 730, 90], historyDays: [7, 365, 30], configKeepDays: [7, 3650, 90], configKeepMin: [1, 1000, 10] };

function getAutomation() {
  let raw = {};
  try { raw = JSON.parse(getSetting('discovery_automation', '{}')) || {}; } catch (_) { raw = {}; }
  const out = {};
  for (const [k, [min, max, def]] of Object.entries(LIMITS)) {
    const n = Number(raw[k]);
    out[k] = Number.isInteger(n) && n >= min && n <= max ? n : def;
  }
  return out;
}

function updateAutomation(body = {}) {
  const cur = getAutomation();
  for (const [k, [min, max]] of Object.entries(LIMITS)) {
    if (body[k] === undefined) continue;
    const n = Number(body[k]);
    if (!Number.isInteger(n) || n < min || n > max) throw new DiscoveryError(`${k} must be a whole number from ${min} to ${max}`);
    cur[k] = n;
  }
  setSetting('discovery_automation', JSON.stringify(cur));
  return getAutomation();
}

module.exports = { getAutomation, updateAutomation, LIMITS };
