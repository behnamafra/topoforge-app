/**
 * 9.4.0: custom sites.
 *
 * A custom site is a topology the admin draws by hand from devices of any NetBox site. It is never
 * linked to a NetBox site and NOTHING in it is written to NetBox:
 *   - devices are added from NetBox (search over all sites) and keep their netboxDeviceId, so ping,
 *     Zabbix, Web-SSH, the device panel and Device Discovery work as on normal sites
 *   - for a device, the admin sees its cabled interfaces (from NetBox) and picks which connections to
 *     put on the canvas; the other end is added when it is not there yet
 *   - manual devices and links (not in NetBox) are allowed; they are stored only in TopoForge
 *   - refresh (Sync, Refresh from NetBox, Read device now, the background loop) updates names, IPs,
 *     status, model and rack of NetBox devices; a device or cable that is gone from NetBox is only
 *     marked (missingSince), never removed. It is cleared again when it comes back.
 *
 * The routes that write to NetBox (cables, device creation, device deletion side effects) check
 * isCustomSite() and skip NetBox for these sites; see topology.routes.js and netbox.service.js.
 */
const { db } = require('../db/database');
const { getNetboxConfig } = require('./settings.service');
const { netboxRequest, netboxFetchAll, mapNetboxDeviceType, formatInterfaceSpeed } = require('./netbox.service');

const KIND = 'custom';
const NODE_SIZE = 64;
const MAX_ADD = 50; // devices per request

class CustomSiteError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.statusCode = status;
  }
}

const now = () => Date.now();
const uuid = () => require('crypto').randomUUID();
const lc = (s) => String(s || '').trim().toLowerCase();

function isCustomSite(siteId) {
  if (!siteId) return false;
  const row = db.prepare('SELECT kind FROM sites WHERE id = ?').get(String(siteId));
  return Boolean(row && row.kind === KIND);
}

function customSite(siteId) {
  const site = db.prepare('SELECT * FROM sites WHERE id = ?').get(String(siteId));
  if (!site) throw new CustomSiteError('Site not found', 404);
  if (site.kind !== KIND) throw new CustomSiteError(`"${site.name}" is not a custom site`);
  return site;
}

function requireNetbox() {
  const cfg = getNetboxConfig();
  if (!cfg.url || !cfg.token) throw new CustomSiteError('NetBox is not set up (NetBox > Connection settings)', 409);
  return cfg;
}

const chunks = (arr, n) => {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};

async function devicesByIds(ids) {
  const uniq = [...new Set(ids.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  const out = [];
  for (const part of chunks(uniq, 50)) {
    const q = part.map((id) => `id=${id}`).join('&');
    out.push(...(await netboxFetchAll(`/dcim/devices/?${q}`)));
  }
  return out;
}

/** the node fields TopoForge keeps for a NetBox device */
function nodeFields(d, baseUrl) {
  const ip = d.primary_ip?.address || d.primary_ip4?.address || d.primary_ip6?.address || '';
  const rack = d.rack?.name ? `${d.rack.name}${d.position ? ` (U${d.position})` : ''}` : '';
  const model = d.device_type?.display || d.device_type?.model || '';
  const siteName = d.site?.name || '';
  const desc = [siteName && `NetBox site: ${siteName}`, model && `Model: ${model}`, ip && `IP: ${ip}`, rack && `Rack: ${rack}`].filter(Boolean).join(' | ');
  return {
    type: mapNetboxDeviceType(d),
    name: d.name || `Device-${d.id}`,
    description: desc,
    url: `${String(baseUrl || '').replace(/\/+$/, '')}/dcim/devices/${d.id}/`,
    netboxStatus: d.status?.value || 'active',
    netboxIp: ip,
    netboxRack: rack,
    netboxModel: model,
    netboxSiteName: siteName
  };
}

function deviceSummary(d, siteId) {
  const f = nodeFields(d, '');
  const onCanvas = siteId ? db.prepare('SELECT id FROM nodes WHERE siteId = ? AND netboxDeviceId = ?').get(siteId, d.id) : null;
  return {
    id: d.id,
    name: f.name,
    site: f.netboxSiteName,
    role: d.role?.name || d.device_role?.name || '',
    model: f.netboxModel,
    ip: f.netboxIp,
    status: f.netboxStatus,
    type: f.type,
    nodeId: onCanvas ? onCanvas.id : null
  };
}

/**
 * a free spot near (x, y). With around=true the point itself is taken (it is the source device) and
 * the spot is on a ring around it, preferring below, then left / right alternately.
 */
const MIN_GAP = 175; // centre to centre: node (64 px) plus its name and badges
function freeSpot(siteId, x, y, taken = [], around = false) {
  const others = db.prepare('SELECT x, y FROM nodes WHERE siteId = ?').all(siteId).concat(taken);
  const free = (px, py) => others.every((o) => Math.hypot((Number(o.x) || 0) - px, (Number(o.y) || 0) - py) >= MIN_GAP);
  if (!around && free(x, y)) return { x, y };
  for (let ring = 1; ring <= 8; ring++) {
    const r = ring * 230;
    const steps = 8 * ring;
    const order = [0];
    for (let k = 1; k <= steps / 2; k++) order.push(k, -k);
    for (const k of order.slice(0, steps)) {
      const a = Math.PI / 2 + (2 * Math.PI * k) / steps; // 90 deg = below on screen
      const px = Math.round(x + r * Math.cos(a));
      const py = Math.round(y + r * Math.sin(a));
      if (px < 0 || py < 0) continue;
      if (free(px, py)) return { x: px, y: py };
    }
  }
  return { x: x + 60 * (taken.length + 1), y: y + 60 * (taken.length + 1) };
}

/** a name that is unique in the site (the same name can exist in two NetBox sites) */
function uniqueName(siteId, name, siteName) {
  const taken = (n) => db.prepare('SELECT 1 FROM nodes WHERE siteId = ? AND LOWER(TRIM(name)) = LOWER(TRIM(?))').get(siteId, n);
  if (!taken(name)) return name;
  const withSite = siteName ? `${name} (${siteName})` : name;
  if (!taken(withSite)) return withSite;
  for (let i = 2; i < 100; i++) if (!taken(`${withSite} ${i}`)) return `${withSite} ${i}`;
  return `${withSite} ${uuid().slice(0, 4)}`;
}

function insertNode(siteId, d, baseUrl, pos) {
  const f = nodeFields(d, baseUrl);
  const id = uuid();
  const t = now();
  db.prepare(`
    INSERT INTO nodes (id, siteId, type, name, description, url, x, y, netboxDeviceId, netboxStatus, netboxIp, netboxRack, netboxModel,
                       netboxSiteName, origin, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'custom', ?)
  `).run(id, siteId, f.type, uniqueName(siteId, f.name, f.netboxSiteName), f.description, f.url, pos.x, pos.y, d.id,
    f.netboxStatus, f.netboxIp, f.netboxRack, f.netboxModel, f.netboxSiteName, t);
  return db.prepare('SELECT * FROM nodes WHERE id = ?').get(id);
}

// ------------------------------------------------------------------ search and add devices
async function search(siteId, q) {
  customSite(siteId);
  requireNetbox();
  const text = String(q || '').trim();
  if (text.length < 2) return { devices: [] };
  const data = await netboxRequest(`/dcim/devices/?q=${encodeURIComponent(text)}&limit=40`);
  const list = Array.isArray(data?.results) ? data.results : [];
  return { devices: list.map((d) => deviceSummary(d, siteId)), more: Boolean(data?.next) };
}

async function addDevices(siteId, { deviceIds = [], x = 300, y = 220 } = {}) {
  customSite(siteId);
  const cfg = requireNetbox();
  const ids = [...new Set((Array.isArray(deviceIds) ? deviceIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) throw new CustomSiteError('Choose at least one device');
  if (ids.length > MAX_ADD) throw new CustomSiteError(`At most ${MAX_ADD} devices at a time`);
  const found = await devicesByIds(ids);
  const byId = new Map(found.map((d) => [Number(d.id), d]));
  const added = [];
  const skipped = [];
  const taken = [];
  const baseX = Number.isFinite(Number(x)) ? Number(x) : 300;
  const baseY = Number.isFinite(Number(y)) ? Number(y) : 220;
  db.transaction(() => {
    for (const id of ids) {
      const d = byId.get(id);
      if (!d) { skipped.push({ id, reason: 'not found in NetBox' }); continue; }
      const existing = db.prepare('SELECT id, name FROM nodes WHERE siteId = ? AND netboxDeviceId = ?').get(siteId, id);
      if (existing) { skipped.push({ id, name: existing.name, nodeId: existing.id, reason: 'already on the canvas' }); continue; }
      const pos = freeSpot(siteId, baseX, baseY, taken);
      taken.push(pos);
      added.push(insertNode(siteId, d, cfg.url, pos));
    }
  })();
  return { added, skipped };
}

// ------------------------------------------------------------------ connections of one device
function peerOf(iface) {
  const viaPanel = iface.link_peers_type && iface.link_peers_type !== 'dcim.interface';
  if (iface.connected_endpoints_type === 'dcim.interface' && Array.isArray(iface.connected_endpoints) && iface.connected_endpoints[0]?.device) {
    const ep = iface.connected_endpoints[0];
    return { deviceId: Number(ep.device.id), deviceName: ep.device.name || ep.device.display || '', port: ep.name || '', via: viaPanel ? 'patch panel' : '' };
  }
  if (iface.link_peers_type === 'dcim.interface' && Array.isArray(iface.link_peers) && iface.link_peers[0]?.device) {
    const lp = iface.link_peers[0];
    return { deviceId: Number(lp.device.id), deviceName: lp.device.name || lp.device.display || '', port: lp.name || '', via: '' };
  }
  return null;
}

function otherEndLabel(iface) {
  const t = String(iface.link_peers_type || '');
  if (t.includes('circuittermination')) return 'circuit';
  if (t.includes('frontport') || t.includes('rearport')) return 'patch panel, no device at the far end';
  if (t.includes('powerfeed')) return 'power feed';
  return 'not connected to a device interface';
}

async function connections(siteId, nodeId) {
  customSite(siteId);
  requireNetbox();
  const node = db.prepare('SELECT * FROM nodes WHERE id = ? AND siteId = ?').get(String(nodeId), siteId);
  if (!node) throw new CustomSiteError('Device not found in this site', 404);
  if (!node.netboxDeviceId) throw new CustomSiteError(`"${node.name}" is not a NetBox device; draw its links by hand`);

  const ifaces = (await netboxFetchAll(`/dcim/interfaces/?device_id=${Number(node.netboxDeviceId)}&cabled=True`))
    .filter((i) => i.cable && i.cable.id && Number(i.device?.id ?? node.netboxDeviceId) === Number(node.netboxDeviceId));

  const raw = [];
  const other = [];
  for (const i of ifaces) {
    const peer = peerOf(i);
    if (!peer || !peer.deviceId || peer.deviceId === Number(node.netboxDeviceId)) {
      other.push({ port: i.name, cableId: Number(i.cable.id), what: peer ? 'loop to the same device' : otherEndLabel(i) });
      continue;
    }
    raw.push({ port: i.name, lag: i.lag?.name || '', speed: Number(i.speed) || 0, cableId: Number(i.cable.id), peer });
  }

  // one row per cable, or one row per LAG towards the same device (Port-Channel)
  const groups = new Map();
  for (const r of raw) {
    const key = r.lag ? `lag:${lc(r.lag)}:${r.peer.deviceId}` : `cable:${r.cableId}`;
    if (!groups.has(key)) groups.set(key, { key, lag: r.lag, peer: r.peer, members: [] });
    groups.get(key).members.push(r);
  }

  const peerDevices = await devicesByIds([...new Set(raw.map((r) => r.peer.deviceId))]).catch(() => []);
  const peerById = new Map(peerDevices.map((d) => [Number(d.id), d]));
  const siteLinks = db.prepare('SELECT * FROM links WHERE siteId = ?').all(siteId);
  const cableOnCanvas = new Map();
  for (const l of siteLinks) {
    const ids = String(l.netboxCableIds || '').split(',').map((s) => Number(s.trim())).filter(Boolean);
    if (l.netboxCableId) ids.push(Number(l.netboxCableId));
    for (const id of ids) cableOnCanvas.set(id, l.id);
  }

  const rows = [...groups.values()].map((g) => {
    const isLag = Boolean(g.lag) && g.members.length > 0;
    const peerDev = peerById.get(g.peer.deviceId);
    const peerNode = db.prepare('SELECT id, name FROM nodes WHERE siteId = ? AND netboxDeviceId = ?').get(siteId, g.peer.deviceId);
    const cableIds = g.members.map((m) => m.cableId);
    const linkId = cableIds.map((c) => cableOnCanvas.get(c)).find(Boolean) || null;
    const total = g.members.reduce((a, m) => a + (m.speed || 0), 0);
    return {
      key: g.key,
      type: isLag ? 'port-channel' : 'standard',
      label: isLag ? g.lag : '',
      localPorts: g.members.map((m) => m.port),
      peerPorts: g.members.map((m) => m.peer.port),
      via: g.members.find((m) => m.peer.via)?.peer.via || '',
      capacity: formatInterfaceSpeed(isLag ? total : g.members[0].speed),
      cableIds,
      peer: {
        id: g.peer.deviceId,
        name: peerDev?.name || g.peer.deviceName || `Device-${g.peer.deviceId}`,
        site: peerDev?.site?.name || '',
        role: peerDev?.role?.name || peerDev?.device_role?.name || '',
        model: peerDev?.device_type?.model || '',
        type: peerDev ? mapNetboxDeviceType(peerDev) : 'switch_l2',
        nodeId: peerNode ? peerNode.id : null
      },
      linkId,
      onCanvas: Boolean(linkId)
    };
  });
  rows.sort((a, b) => Number(a.onCanvas) - Number(b.onCanvas) || a.peer.name.localeCompare(b.peer.name, undefined, { numeric: true }) ||
    a.localPorts[0].localeCompare(b.localPorts[0], undefined, { numeric: true }));
  return {
    node: { id: node.id, name: node.name, netboxDeviceId: node.netboxDeviceId, site: node.netboxSiteName || '' },
    rows,
    other
  };
}

async function addConnections(siteId, nodeId, { keys = [] } = {}) {
  const cfg = requireNetbox();
  const want = new Set((Array.isArray(keys) ? keys : []).map(String));
  if (!want.size) throw new CustomSiteError('Choose at least one connection');
  const { rows } = await connections(siteId, nodeId);
  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(String(nodeId));
  const chosen = rows.filter((r) => want.has(r.key));
  const missingKeys = [...want].filter((k) => !rows.some((r) => r.key === k));

  const needPeers = chosen.filter((r) => !r.onCanvas && !r.peer.nodeId).map((r) => r.peer.id);
  const peerDevs = new Map((await devicesByIds(needPeers)).map((d) => [Number(d.id), d]));

  const addedNodes = [];
  const addedLinks = [];
  const skipped = missingKeys.map((k) => ({ key: k, reason: 'no longer in NetBox' }));
  const taken = [];
  db.transaction(() => {
    for (const r of chosen) {
      if (r.onCanvas) { skipped.push({ key: r.key, reason: 'already on the canvas' }); continue; }
      let peerId = r.peer.nodeId || db.prepare('SELECT id FROM nodes WHERE siteId = ? AND netboxDeviceId = ?').get(siteId, r.peer.id)?.id;
      if (!peerId) {
        const d = peerDevs.get(r.peer.id);
        if (!d) { skipped.push({ key: r.key, reason: `${r.peer.name} not found in NetBox` }); continue; }
        const pos = freeSpot(siteId, Number(node.x) || 300, Number(node.y) || 220, taken, true);
        taken.push(pos);
        const created = insertNode(siteId, d, cfg.url, pos);
        addedNodes.push(created);
        peerId = created.id;
      }
      const id = uuid();
      const isPc = r.type === 'port-channel';
      const src = r.localPorts.join(', ');
      const dst = r.peerPorts.join(', ');
      db.prepare(`
        INSERT INTO links (id, siteId, sourceId, targetId, type, sourcePort, targetPort, capacity, label, netboxCableId, netboxCableIds,
                           lineStyle, color, dashStyle, usedBandwidth, sourceMemberPorts, targetMemberPorts, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'straight', '', 'solid', '', ?, ?, ?)
      `).run(id, siteId, node.id, peerId, r.type, src, dst, r.capacity || '', r.label || '', r.cableIds[0], r.cableIds.join(','),
        isPc ? src : '', isPc ? dst : '', now());
      addedLinks.push(db.prepare('SELECT * FROM links WHERE id = ?').get(id));
    }
  })();
  return { nodes: addedNodes, links: addedLinks, skipped };
}

// ------------------------------------------------------------------ refresh (read only)
const NODE_KEYS = ['name', 'description', 'url', 'netboxStatus', 'netboxIp', 'netboxRack', 'netboxModel', 'netboxSiteName'];

async function refresh(siteId) {
  const site = customSite(siteId);
  const cfg = requireNetbox();
  const nodes = db.prepare('SELECT * FROM nodes WHERE siteId = ? AND netboxDeviceId IS NOT NULL').all(site.id);
  const links = db.prepare("SELECT * FROM links WHERE siteId = ? AND (netboxCableId IS NOT NULL OR COALESCE(netboxCableIds, '') != '')").all(site.id);

  const devs = await devicesByIds(nodes.map((n) => n.netboxDeviceId));
  const devById = new Map(devs.map((d) => [Number(d.id), d]));

  const cableIdsOf = (l) => {
    const ids = String(l.netboxCableIds || '').split(',').map((s) => Number(s.trim())).filter(Boolean);
    if (!ids.length && l.netboxCableId) ids.push(Number(l.netboxCableId));
    return [...new Set(ids)];
  };
  const allCableIds = [...new Set(links.flatMap(cableIdsOf))];
  const cables = [];
  for (const part of chunks(allCableIds, 50)) {
    cables.push(...(await netboxFetchAll(`/dcim/cables/?${part.map((id) => `id=${id}`).join('&')}`)));
  }
  const cableById = new Map(cables.map((c) => [Number(c.id), c]));
  const nbIdOfNode = new Map(db.prepare('SELECT id, netboxDeviceId FROM nodes WHERE siteId = ?').all(site.id).map((n) => [n.id, Number(n.netboxDeviceId) || null]));

  const t = now();
  let missingNodes = 0;
  let missingLinks = 0;
  db.transaction(() => {
    for (const n of nodes) {
      const d = devById.get(Number(n.netboxDeviceId));
      if (!d) {
        missingNodes++;
        if (!n.missingSince) db.prepare('UPDATE nodes SET missingSince = ? WHERE id = ?').run(t, n.id);
        continue;
      }
      const f = nodeFields(d, cfg.url);
      // keep a name the admin made unique for this site ("SW-01 (Branch)"); follow renames otherwise
      const keepName = lc(n.name).startsWith(lc(f.name)) && lc(n.name) !== lc(f.name) ? n.name : null;
      const next = { ...f, name: keepName || uniqueNameFor(site.id, n.id, f.name, f.netboxSiteName) };
      const changed = NODE_KEYS.some((k) => String(n[k] ?? '') !== String(next[k] ?? '')) || n.missingSince;
      if (changed) {
        db.prepare(`UPDATE nodes SET name = ?, description = ?, url = ?, netboxStatus = ?, netboxIp = ?, netboxRack = ?, netboxModel = ?,
                    netboxSiteName = ?, missingSince = NULL WHERE id = ?`)
          .run(next.name, next.description, next.url, next.netboxStatus, next.netboxIp, next.netboxRack, next.netboxModel, next.netboxSiteName, n.id);
      }
    }
    for (const l of links) {
      const ids = cableIdsOf(l);
      const present = ids.filter((id) => cableById.has(id));
      let ok = present.length > 0;
      // a cable that now joins other devices no longer stands for this link
      if (ok) {
        const ends = new Set([nbIdOfNode.get(l.sourceId), nbIdOfNode.get(l.targetId)].filter(Boolean));
        for (const id of present) {
          const c = cableById.get(id);
          const devIds = [...(c.a_terminations || []), ...(c.b_terminations || [])].map((x) => Number(x?.object?.device?.id)).filter(Boolean);
          if (devIds.length && ends.size && !devIds.some((dId) => ends.has(dId))) ok = false;
        }
      }
      if (!ok) {
        missingLinks++;
        if (!l.missingSince) db.prepare('UPDATE links SET missingSince = ? WHERE id = ?').run(t, l.id);
      } else if (l.missingSince) {
        db.prepare('UPDATE links SET missingSince = NULL WHERE id = ?').run(l.id);
      }
    }
  })();

  return {
    siteId: site.id,
    custom: true,
    missingNodes,
    missingLinks,
    nodes: db.prepare('SELECT * FROM nodes WHERE siteId = ?').all(site.id),
    links: db.prepare('SELECT * FROM links WHERE siteId = ?').all(site.id)
  };
}

function uniqueNameFor(siteId, nodeId, name, siteName) {
  const clash = (n) => db.prepare('SELECT 1 FROM nodes WHERE siteId = ? AND id != ? AND LOWER(TRIM(name)) = LOWER(TRIM(?))').get(siteId, nodeId, n);
  if (!clash(name)) return name;
  const withSite = siteName ? `${name} (${siteName})` : `${name} 2`;
  return clash(withSite) ? `${withSite} ${nodeId.slice(0, 4)}` : withSite;
}

// last automatic refresh per site (the NetBox loop runs every few seconds; custom sites need less)
const lastAuto = new Map();
const AUTO_MIN_MS = Number(process.env.TOPOFORGE_CUSTOM_REFRESH_MS) || 60 * 1000;
function dueForAuto(siteId) {
  const last = lastAuto.get(siteId) || 0;
  if (now() - last < AUTO_MIN_MS) return false;
  lastAuto.set(siteId, now());
  return true;
}

module.exports = { KIND, isCustomSite, search, addDevices, connections, addConnections, refresh, dueForAuto, CustomSiteError, nodeFields };
