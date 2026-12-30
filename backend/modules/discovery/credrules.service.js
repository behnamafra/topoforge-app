/**
 * 8.2.0: credentials and driver by brand.
 *
 * A site often mixes Cisco IOS, Cisco NX-OS, Juniper and FortiGate. Each needs its own driver and its
 * own kind of credential (SSH for the CLI drivers, an API token for FortiGate). The admin sets one rule
 * per driver; the brand of each target comes from its NetBox device (platform, else manufacturer and
 * model), else from what the collector last read from it (SNMP / CLI).
 */
const { db } = require('./discovery.db');
const svc = require('./discovery.service');
const { getSetting, setSetting } = require('../../services/settings.service');
const { netboxFetchAll } = require('../../services/netbox.service');
const { detectDriver } = require('./credrules.detect');

const { DiscoveryError } = svc;
const KEY = 'discovery_credential_rules';
const DRIVERS = ['ios', 'nxos', 'junos', 'fortigate'];
const PRIMARY_KIND = { ios: 'ssh', nxos: 'ssh', junos: 'ssh', fortigate: 'api_token' };
const LABEL = { ios: 'Cisco IOS / IOS-XE', nxos: 'Cisco NX-OS', junos: 'Juniper Junos', fortigate: 'FortiGate (FortiOS)' };

function getRules() {
  let saved = {};
  try {
    saved = JSON.parse(getSetting(KEY, '{}')) || {};
  } catch (_) {
    saved = {};
  }
  const rules = {};
  for (const d of DRIVERS) {
    const r = saved.rules?.[d] || {};
    rules[d] = { credentialId: r.credentialId || null, snmpCredentialId: r.snmpCredentialId || null };
  }
  return { rules, labels: LABEL, primaryKind: PRIMARY_KIND, applyOnImport: saved.applyOnImport !== false };
}

const configured = (rules) => DRIVERS.some((d) => rules[d].credentialId || rules[d].snmpCredentialId);

function updateRules(body = {}) {
  const cur = getRules();
  const next = { rules: { ...cur.rules }, applyOnImport: body.applyOnImport ?? cur.applyOnImport };
  for (const d of DRIVERS) {
    const r = body.rules?.[d];
    if (!r) continue;
    const kindOf = (id) => (id ? db.prepare('SELECT kind FROM discovery_credentials WHERE id = ?').get(id)?.kind : null);
    if (r.credentialId) {
      const k = kindOf(r.credentialId);
      if (!k) throw new DiscoveryError(`${LABEL[d]}: credential not found`);
      if (k !== PRIMARY_KIND[d]) throw new DiscoveryError(`${LABEL[d]} needs ${PRIMARY_KIND[d] === 'ssh' ? 'an SSH' : 'an API token'} credential`);
    }
    if (r.snmpCredentialId) {
      const k = kindOf(r.snmpCredentialId);
      if (!k || !k.startsWith('snmp')) throw new DiscoveryError(`${LABEL[d]}: the SNMP credential must be SNMP v2c or v3`);
    }
    next.rules[d] = { credentialId: r.credentialId || null, snmpCredentialId: r.snmpCredentialId || null };
  }
  setSetting(KEY, JSON.stringify(next));
  return getRules();
}

/** NetBox platform, manufacturer and model of these device IDs */
async function netboxBrands(ids) {
  const out = new Map();
  const list = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < list.length; i += 50) {
    const part = list.slice(i, i + 50);
    for (const d of await netboxFetchAll(`/dcim/devices/?${part.map((x) => `id=${x}`).join('&')}`)) {
      out.set(d.id, {
        platform: d.platform?.slug || d.platform?.name || '',
        platformName: d.platform?.name || '',
        manufacturer: d.device_type?.manufacturer?.name || '',
        model: d.device_type?.model || ''
      });
    }
  }
  return out;
}

/** what the collector last read from each target (device.platform) */
function readPlatforms(targetIds) {
  const out = new Map();
  for (const id of targetIds) {
    const row = db.prepare('SELECT data_json FROM discovery_results WHERE target_id = ? ORDER BY collected_at DESC LIMIT 1').get(id);
    if (!row) continue;
    try {
      const p = JSON.parse(row.data_json)?.device?.platform;
      if (p) out.set(id, p);
    } catch (_) {
      /* ignore */
    }
  }
  return out;
}

const credName = (id) => (id ? db.prepare('SELECT name FROM discovery_credentials WHERE id = ?').get(id)?.name || '(deleted)' : null);

/**
 * Preview: what the rules would change on these targets (none = every target, or a site's).
 * Only fields a rule sets are changed; a rule without a credential leaves the target's one.
 */
async function plan({ siteId = null, targetIds = null } = {}) {
  const { rules } = getRules();
  let targets = db.prepare('SELECT * FROM discovery_targets ORDER BY name').all();
  if (siteId) targets = targets.filter((t) => t.site_id === siteId);
  if (Array.isArray(targetIds)) targets = targets.filter((t) => targetIds.includes(t.id));
  let brands = new Map();
  let netboxError = null;
  try {
    brands = await netboxBrands(targets.map((t) => t.netbox_device_id));
  } catch (err) {
    netboxError = err.message;
  }
  const read = readPlatforms(targets.map((t) => t.id));
  const rows = targets.map((t) => {
    const b = brands.get(t.netbox_device_id) || {};
    const det = detectDriver({ platform: b.platform || b.platformName, manufacturer: b.manufacturer, model: b.model, read: read.get(t.id) });
    const rule = det.driver ? rules[det.driver] : null;
    const to = {
      driver: det.driver || t.driver,
      credentialId: rule?.credentialId || t.credential_id || null,
      snmpCredentialId: rule?.snmpCredentialId || t.snmp_credential_id || null
    };
    const from = { driver: t.driver, credentialId: t.credential_id || null, snmpCredentialId: t.snmp_credential_id || null };
    // a credential kept from before that no longer fits the driver (SSH on a FortiGate, a token on Cisco)
    const kind = to.credentialId ? db.prepare('SELECT kind FROM discovery_credentials WHERE id = ?').get(to.credentialId)?.kind : null;
    const mismatch = det.driver && kind && kind !== PRIMARY_KIND[det.driver]
      ? `${LABEL[det.driver]} needs ${PRIMARY_KIND[det.driver] === 'ssh' ? 'an SSH' : 'an API token'} credential; set one in the rule for ${LABEL[det.driver]}`
      : null;
    if (mismatch) to.credentialId = from.credentialId; // never assign a wrong kind; the row explains it
    const changes = ['driver', 'credentialId', 'snmpCredentialId'].filter((k) => (from[k] || null) !== (to[k] || null));
    return {
      targetId: t.id,
      name: t.name,
      mgmtIp: t.mgmt_ip,
      brand: [b.manufacturer, b.platformName || b.platform, b.model].filter(Boolean).join(' · ') || (read.get(t.id) ? `read: ${read.get(t.id)}` : ''),
      detected: det.driver,
      by: det.by,
      from: { ...from, credentialName: credName(from.credentialId), snmpCredentialName: credName(from.snmpCredentialId) },
      to: { ...to, credentialName: credName(to.credentialId), snmpCredentialName: credName(to.snmpCredentialId) },
      changes,
      problem: mismatch || (!det.driver ? `No rule: ${det.by}` : !rule?.credentialId && !t.credential_id ? `No credential for ${LABEL[det.driver]}: set it in the rules` : null)
    };
  });
  return { rows, netboxError, configured: configured(rules) };
}

/** apply the preview to these targets (same calculation again, so a stale preview cannot write) */
async function apply({ siteId = null, targetIds } = {}) {
  if (!Array.isArray(targetIds) || !targetIds.length) throw new DiscoveryError('Choose the targets to change');
  const p = await plan({ siteId, targetIds });
  let changed = 0;
  const errors = [];
  for (const r of p.rows) {
    if (!r.changes.length) continue;
    try {
      svc.saveTarget({ driver: r.to.driver, credentialId: r.to.credentialId, snmpCredentialId: r.to.snmpCredentialId }, r.targetId);
      changed++;
    } catch (err) {
      errors.push(`${r.name}: ${err.message}`);
    }
  }
  return { changed, errors, rows: (await plan({ siteId, targetIds })).rows };
}

/** Import site: apply the rules to the targets just created (when rules exist and the option is on) */
async function applyAfterImport(targetIds) {
  const { rules, applyOnImport } = getRules();
  if (!applyOnImport || !configured(rules) || !targetIds.length) return { changed: 0, errors: [] };
  try {
    const r = await apply({ targetIds });
    return { changed: r.changed, errors: r.errors };
  } catch (err) {
    return { changed: 0, errors: [err.message] };
  }
}

module.exports = { detectDriver, getRules, updateRules, plan, apply, applyAfterImport, PRIMARY_KIND, DRIVERS };
