/**
 * 9.1.0: what TopoForge itself knows about one device, for the device panel (every signed-in user):
 * NetBox fields, the Device Discovery target and its last read, the links on the canvas.
 */
const { db } = require('../db/database');
const { getNetboxConfig } = require('./settings.service');

const P = (s, d) => { try { return JSON.parse(s); } catch (_) { return d; } };

function discoveryOf(node) {
  let target = null;
  try {
    target = require('../modules/discovery/devicesync.service').targetForNode(node);
  } catch (_) {
    return null; // Device Discovery not installed
  }
  if (!target) return null;
  const res = db.prepare('SELECT data_json, collected_at FROM discovery_results WHERE target_id = ? ORDER BY collected_at DESC LIMIT 1').get(target.id);
  const d = res ? P(res.data_json, {}).device || {} : null;
  return {
    targetId: target.id,
    name: target.name,
    mgmtIp: target.mgmt_ip,
    driver: target.driver,
    enabled: Boolean(target.enabled),
    lastSeenAt: target.last_seen_at || null,
    lastStatus: target.last_status || '',
    lastError: target.last_error || '',
    facts: d && {
      hostname: d.hostname || null,
      vendor: d.vendor || null,
      model: d.model || null,
      serial: d.serial || null,
      osVersion: d.os_version || null,
      platform: d.platform || null,
      uptimeSec: d.uptime_sec ?? null,
      members: (d.members || []).length,
      collectedAt: res.collected_at
    }
  };
}

function details(nodeId) {
  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(String(nodeId));
  if (!node) {
    const err = new Error('Device not found');
    err.statusCode = 404;
    throw err;
  }
  const site = db.prepare('SELECT id, name, netboxSiteSlug FROM sites WHERE id = ?').get(node.siteId);
  const cfg = getNetboxConfig();
  const nbBase = String(cfg.url || '').replace(/\/+$/, '');
  const links = db.prepare('SELECT * FROM links WHERE sourceId = ? OR targetId = ?').all(node.id, node.id);
  const ids = [...new Set(links.map((l) => (l.sourceId === node.id ? l.targetId : l.sourceId)))];
  const others = new Map(ids.length ? db.prepare(`SELECT id, name, type, remoteSiteName FROM nodes WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids).map((n) => [n.id, n]) : []);
  return {
    node: { id: node.id, name: node.name, type: node.type, description: node.description || '', url: node.url || '' },
    site: site ? { id: site.id, name: site.name } : null,
    netbox: node.netboxDeviceId
      ? {
          deviceId: node.netboxDeviceId,
          status: node.netboxStatus || '',
          ip: node.netboxIp || '',
          rack: node.netboxRack || '',
          model: node.netboxModel || '',
          url: nbBase ? `${nbBase}/dcim/devices/${node.netboxDeviceId}/` : null
        }
      : null,
    discovery: discoveryOf(node),
    neighbors: links.map((l) => {
      const mine = l.sourceId === node.id;
      const o = others.get(mine ? l.targetId : l.sourceId);
      return {
        linkId: l.id,
        nodeId: o?.id || null,
        name: o ? (o.type === 'remote_peer' && o.remoteSiteName ? `${o.name} (${o.remoteSiteName})` : o.name) : '?',
        type: o?.type || '',
        localPort: (mine ? l.sourcePort : l.targetPort) || '',
        remotePort: (mine ? l.targetPort : l.sourcePort) || '',
        capacity: l.capacity || '',
        lag: l.type === 'port-channel'
      };
    }).sort((a, b) => a.name.localeCompare(b.name))
  };
}

module.exports = { details };
