/**
 * 9.5.0: traffic on the links of a site (the "Link traffic" layer, a weathermap).
 *
 *   - the Zabbix hosts of the site's devices are found as the device panel finds them
 *   - ONE item.get per 50 hosts reads in / out / speed of every interface (not one call per link)
 *   - each link end is matched to an interface by port name (Gi1/0/1 = GigabitEthernet1/0/1)
 *   - a link gets its traffic from its source end; when that device has no data, from its target
 *     end (in and out swapped); a Port-Channel sums its member ports, or uses the LAG interface
 *   - utilisation = the busier direction / speed (Zabbix speed, else the link's capacity)
 *   - cached 30 s per site; every signed-in user may read it; thresholds are an admin setting
 */
const { db } = require('../../db/database');
const { getSetting, setSetting } = require('../../services/settings.service');
const zbx = require('./zabbix.service');
const panel = require('./devicepanel.service');
const { computeLinkTraffic, interfacesFromItems, capacityBps, endTraffic, DEFAULT_THRESHOLDS } = require('./linktraffic.calc');

const TTL = Number(process.env.TOPOFORGE_LINK_TRAFFIC_TTL_MS) || 30 * 1000;
const HOSTS_PER_CALL = 50;
const IF_KEYS = ['net.if.in[', 'net.if.out[', 'net.if.speed[', 'net.if.status['];

class TrafficError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.statusCode = status;
  }
}


// ------------------------------------------------------------------ thresholds
function getThresholds() {
  let raw = {};
  try { raw = JSON.parse(getSetting('link_traffic_thresholds', '{}')) || {}; } catch (_) { raw = {}; }
  const warn = Number(raw.warn), crit = Number(raw.crit);
  if (Number.isInteger(warn) && Number.isInteger(crit) && warn >= 1 && crit <= 99 && warn < crit) return { warn, crit };
  return { ...DEFAULT_THRESHOLDS };
}

function setThresholds(body = {}) {
  const warn = Number(body.warn), crit = Number(body.crit);
  if (!Number.isInteger(warn) || !Number.isInteger(crit)) throw new TrafficError('warn and crit must be whole percentages');
  if (warn < 1 || crit > 99 || warn >= crit) throw new TrafficError('Use 1 <= warn < crit <= 99 (percent)');
  setSetting('link_traffic_thresholds', JSON.stringify({ warn, crit }));
  cache.clear();
  return getThresholds();
}

// ------------------------------------------------------------------ Zabbix part
const cache = new Map(); // siteId -> { at, value, pending }

async function readSite(siteId) {
  const site = db.prepare('SELECT id FROM sites WHERE id = ?').get(String(siteId));
  if (!site) throw new TrafficError('Site not found', 404);
  const th = getThresholds();
  if (!panel.configured()) return { configured: false, thresholds: th, links: {} };

  const links = db.prepare('SELECT * FROM links WHERE siteId = ?').all(site.id);
  const withPorts = links.filter((l) => String(l.sourcePort || l.targetPort || l.sourceMemberPorts || l.targetMemberPorts).trim());
  const nodeIds = [...new Set(withPorts.flatMap((l) => [l.sourceId, l.targetId]))];
  const nodes = nodeIds.map((id) => db.prepare('SELECT * FROM nodes WHERE id = ?').get(id)).filter(Boolean);

  const hostOfNode = new Map();
  for (const n of nodes) {
    try {
      const h = await panel.hostIdOf(n);
      if (h.hostid) hostOfNode.set(n.id, String(h.hostid));
    } catch (_) { /* a host that cannot be found just has no traffic */ }
  }
  const hostIds = [...new Set(hostOfNode.values())];
  const itemsByHost = new Map();
  let calls = 0;
  for (let i = 0; i < hostIds.length; i += HOSTS_PER_CALL) {
    const part = hostIds.slice(i, i + HOSTS_PER_CALL);
    const items = (await zbx.zabbixRpcCall('item.get', {
      hostids: part,
      output: ['itemid', 'hostid', 'name', 'key_', 'lastvalue', 'lastclock', 'state'],
      selectTags: ['tag', 'value'],
      monitored: true,
      search: { key_: IF_KEYS },
      searchByAny: true,
      startSearch: true,
      limit: 100000
    })) || [];
    calls++;
    for (const it of items) {
      const k = String(it.hostid);
      if (!itemsByHost.has(k)) itemsByHost.set(k, []);
      itemsByHost.get(k).push(it);
    }
  }
  const ifsByHost = new Map([...itemsByHost.entries()].map(([h, items]) => [h, interfacesFromItems(items)]));
  const ifsByNode = new Map([...hostOfNode.entries()].map(([n, h]) => [n, ifsByHost.get(h)]));
  const result = computeLinkTraffic(withPorts, ifsByNode, th);
  return {
    configured: true,
    thresholds: th,
    links: result,
    counts: { links: links.length, withPorts: withPorts.length, withData: Object.keys(result).length, hosts: hostIds.length, calls },
    at: Date.now()
  };
}

async function siteTraffic(siteId) {
  const key = String(siteId);
  const c = cache.get(key);
  if (c && c.value && Date.now() - c.at < TTL) return c.value;
  if (c && c.pending) return c.pending; // several browsers asking at once: one read
  const pending = readSite(key).then((value) => {
    // "Zabbix not set up" is not kept: the answer changes as soon as it is set up
    if (!value.configured) { cache.delete(key); return value; }
    cache.set(key, { at: Date.now(), value });
    if (cache.size > 500) cache.delete(cache.keys().next().value);
    return value;
  }).catch((err) => {
    cache.delete(key);
    throw err;
  });
  cache.set(key, { ...(c || {}), pending });
  return pending;
}

module.exports = { siteTraffic, getThresholds, setThresholds, computeLinkTraffic, interfacesFromItems, capacityBps, endTraffic, TrafficError };
