/**
 * 9.1.0: data of one device for the device panel (Zabbix 7 LTS; 6.x works too).
 *
 *   health   CPU, memory, temperature, uptime, ICMP reachability / latency / loss, read only when the
 *            panel asks (cached 15 s per device), never for all devices at once
 *   problems the device's current Zabbix problems
 *   history  one metric over 1 h / 24 h / 7 d (history for 1 h and 24 h, hourly trends for 7 d),
 *            down to at most 240 points
 *
 * Items are found by key first (the keys of the Zabbix templates: system.cpu.util*, vm.memory.util*,
 * sensor.temp.value*, system.*uptime, icmpping*), then by the template tags component:cpu /
 * component:memory. The Zabbix token never leaves the server.
 */
const { db } = require('../../db/database');
const zbx = require('./zabbix.service');

const now = () => Date.now();
const S = 1000;
const HEALTH_TTL = 15 * S;
const HISTORY_TTL = 60 * S;
const HOST_TTL = 5 * 60 * S;
const MAX_POINTS = 240;
const RANGES = { '1h': 3600, '24h': 86400, '7d': 7 * 86400 };
const METRICS = ['cpu', 'memory', 'temperature', 'latency', 'loss'];

const cache = new Map(); // key -> { at, value }
const cached = async (key, ttl, fn) => {
  const c = cache.get(key);
  if (c && now() - c.at < ttl) return c.value;
  const value = await fn();
  cache.set(key, { at: now(), value });
  if (cache.size > 2000) cache.delete(cache.keys().next().value);
  return value;
};

class PanelError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.statusCode = status;
  }
}

function configured() {
  const cfg = zbx.getZabbixConfig();
  return Boolean(cfg.url && cfg.enabled !== false && (cfg.authMode === 'credentials' ? cfg.username : cfg.token));
}

function zabbixWebBase() {
  const api = zbx.normalizeZabbixApiUrl(zbx.getZabbixConfig().url) || '';
  return api.replace(/\/api_jsonrpc\.php$/i, '');
}

function nodeOf(nodeId) {
  const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(String(nodeId));
  if (!node) throw new PanelError('Device not found', 404);
  return node;
}

/** the Zabbix host of a node: the match the Zabbix sync made, else by IP, else by name */
async function hostOf(node) {
  return cached(`host:${node.id}`, HOST_TTL, async () => {
    const row = db.prepare('SELECT zabbixHostId, matchedBy FROM zabbix_node_status WHERE nodeId = ?').get(node.id);
    if (row?.zabbixHostId) return { hostid: String(row.zabbixHostId), matchedBy: row.matchedBy || 'sync' };
    const ips = zbx.extractNodeIps(node);
    if (ips.length) {
      const ifs = await zbx.zabbixRpcCall('hostinterface.get', { output: ['hostid', 'ip', 'main'], filter: { ip: ips } });
      const pick = (ifs || []).find((i) => String(i.main) === '1') || (ifs || [])[0];
      if (pick) return { hostid: String(pick.hostid), matchedBy: `ip ${pick.ip}` };
    }
    const name = String(node.name || '').trim();
    if (name) {
      for (const field of ['host', 'name']) {
        const hs = await zbx.zabbixRpcCall('host.get', { output: ['hostid'], filter: { [field]: [name] } });
        if (hs?.length) return { hostid: String(hs[0].hostid), matchedBy: `name ${name}` };
      }
    }
    return { hostid: null, tried: { ips, name } };
  });
}

// ------------------------------------------------------------------ items
const KEY_PREFIXES = ['system.cpu.util', 'vm.memory.util', 'vm.memory.pused', 'sensor.temp.value', 'system.uptime', 'system.hw.uptime', 'system.net.uptime', 'icmpping', 'system.hw.model', 'system.hw.serialnumber', 'system.sw.os', 'system.hw.firmware'];
const ITEM_OUT = ['itemid', 'name', 'key_', 'lastvalue', 'lastclock', 'units', 'value_type', 'state'];

const tagOf = (it, tag) => (it.tags || []).find((t) => t.tag === tag)?.value;
const num = (v) => (v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));

/** which metric an item is (or null) */
function classify(it) {
  const k = String(it.key_ || '');
  if (k.startsWith('system.cpu.util')) return 'cpu';
  if (k.startsWith('vm.memory.util') || k.startsWith('vm.memory.pused')) return 'memory';
  if (k.startsWith('sensor.temp.value')) return 'temperature';
  if (k.startsWith('system.hw.uptime') || k.startsWith('system.uptime') || k.startsWith('system.net.uptime')) return 'uptime';
  if (k.startsWith('icmppingsec')) return 'latency';
  if (k.startsWith('icmppingloss')) return 'loss';
  if (k === 'icmpping' || k.startsWith('icmpping[')) return 'ping';
  if (k.startsWith('system.hw.model')) return 'model';
  if (k.startsWith('system.hw.serialnumber')) return 'serial';
  if (k.startsWith('system.sw.os') || k.startsWith('system.hw.firmware')) return 'os';
  const comp = tagOf(it, 'component');
  if (comp === 'cpu' && it.units === '%') return 'cpu';
  if (comp === 'memory' && it.units === '%') return 'memory';
  return null;
}

async function itemsOf(hostid) {
  const base = { hostids: [hostid], output: ITEM_OUT, selectTags: ['tag', 'value'], monitored: true, limit: 500 };
  const byKey = await zbx.zabbixRpcCall('item.get', { ...base, search: { key_: KEY_PREFIXES }, searchByAny: true, startSearch: true });
  let items = byKey || [];
  const have = new Set(items.map(classify));
  if (!have.has('cpu') || !have.has('memory')) {
    // custom templates: the standard tags still say what an item is
    const byTag = await zbx.zabbixRpcCall('item.get', {
      ...base,
      evaltype: 2,
      tags: [{ tag: 'component', value: 'cpu', operator: 1 }, { tag: 'component', value: 'memory', operator: 1 }]
    });
    const seen = new Set(items.map((i) => i.itemid));
    items = items.concat((byTag || []).filter((i) => !seen.has(i.itemid)));
  }
  return items.filter((i) => String(i.state ?? '0') === '0');
}

/** one value per metric (the worst of several: e.g. the busiest CPU, the hottest sensor) */
function summarize(items) {
  const groups = {};
  for (const it of items) {
    const m = classify(it);
    if (!m) continue;
    (groups[m] = groups[m] || []).push(it);
  }
  const pickMax = (list) => list.filter((i) => num(i.lastvalue) !== null).sort((a, b) => num(b.lastvalue) - num(a.lastvalue))[0];
  const metric = (m, scale = 1) => {
    const list = groups[m] || [];
    const it = pickMax(list);
    if (!it) return null;
    return { value: num(it.lastvalue) * scale, units: m === 'latency' ? 'ms' : it.units || '', name: it.name, itemid: it.itemid, lastclock: Number(it.lastclock) * 1000 || null, count: list.length };
  };
  const text = (m) => {
    const it = (groups[m] || []).find((i) => String(i.lastvalue || '').trim());
    return it ? String(it.lastvalue).trim().slice(0, 300) : null;
  };
  const uptimeIt = (groups.uptime || []).sort((a, b) => (String(a.key_).startsWith('system.hw.uptime') ? -1 : 1) - (String(b.key_).startsWith('system.hw.uptime') ? -1 : 1))[0];
  const pingIt = (groups.ping || [])[0];
  return {
    cpu: metric('cpu'),
    memory: metric('memory'),
    temperature: metric('temperature'),
    latency: metric('latency', 1000),
    loss: metric('loss'),
    uptimeSec: uptimeIt ? num(uptimeIt.lastvalue) : null,
    reachable: pingIt ? num(pingIt.lastvalue) === 1 : null,
    inventory: { model: text('model'), serial: text('serial'), os: text('os') }
  };
}

// ------------------------------------------------------------------ public
async function health(nodeId) {
  const node = nodeOf(nodeId);
  if (!configured()) return { configured: false };
  return cached(`health:${node.id}`, HEALTH_TTL, async () => {
    const h = await hostOf(node);
    if (!h.hostid) {
      return { configured: true, matched: false, reason: `No Zabbix host with ${h.tried.ips.length ? `IP ${h.tried.ips.join(', ')} or ` : ''}name "${h.tried.name}"` };
    }
    const [hosts, items, problems] = await Promise.all([
      zbx.zabbixRpcCall('host.get', {
        hostids: [h.hostid],
        output: ['hostid', 'host', 'name', 'status', 'maintenance_status'],
        selectInterfaces: ['type', 'ip', 'dns', 'main', 'available', 'error']
      }),
      itemsOf(h.hostid),
      zbx.zabbixRpcCall('problem.get', {
        hostids: [h.hostid],
        output: ['eventid', 'name', 'severity', 'clock', 'acknowledged', 'suppressed'],
        recent: false,
        sortfield: ['eventid'],
        sortorder: 'DESC',
        limit: 50
      })
    ]);
    const host = (hosts || [])[0];
    if (!host) {
      cache.delete(`host:${node.id}`);
      return { configured: true, matched: false, reason: `Zabbix host ${h.hostid} no longer exists` };
    }
    const ifs = host.interfaces || [];
    const main = ifs.find((i) => String(i.main) === '1') || ifs[0];
    // interface availability: 1 available, 2 not available, 0 unknown
    const avail = ifs.length ? (ifs.some((i) => String(i.available) === '1') ? 'up' : ifs.some((i) => String(i.available) === '2') ? 'down' : 'unknown') : 'unknown';
    const sum = summarize(items);
    const web = zabbixWebBase();
    return {
      configured: true,
      matched: true,
      matchedBy: h.matchedBy,
      host: {
        id: host.hostid,
        host: host.host,
        name: host.name,
        monitored: String(host.status) === '0',
        maintenance: String(host.maintenance_status) === '1',
        availability: avail,
        interfaceError: ifs.map((i) => i.error).filter(Boolean)[0] || '',
        ip: main?.ip || ''
      },
      ...sum,
      problems: (problems || []).map((p) => ({
        id: p.eventid,
        name: p.name,
        severity: Number(p.severity),
        severityLabel: zbx.PRIORITY_META[Number(p.severity)]?.label || 'Unknown',
        since: Number(p.clock) * 1000,
        acknowledged: String(p.acknowledged) === '1',
        suppressed: String(p.suppressed) === '1'
      // worst first, then newest; suppressed ones last
      })).sort((a, b) => Number(a.suppressed) - Number(b.suppressed) || b.severity - a.severity || b.since - a.since),
      links: web
        ? {
            latest: `${web}/zabbix.php?action=latest.view&hostids%5B%5D=${host.hostid}`,
            problems: `${web}/zabbix.php?action=problem.view&hostids%5B%5D=${host.hostid}`
          }
        : null,
      at: now()
    };
  });
}

/** reduce [[t, v]] / trend rows to at most MAX_POINTS buckets of [t, avg, min, max] */
function bucket(rows, from, to) {
  if (!rows.length) return [];
  const size = Math.max(1, Math.ceil((to - from) / MAX_POINTS));
  const out = new Map();
  for (const [t, avg, min, max] of rows) {
    const b = Math.floor((t - from) / size);
    const cur = out.get(b) || { t: 0, n: 0, sum: 0, min: Infinity, max: -Infinity };
    cur.t += t;
    cur.n += 1;
    cur.sum += avg;
    cur.min = Math.min(cur.min, min);
    cur.max = Math.max(cur.max, max);
    out.set(b, cur);
  }
  return [...out.values()].map((c) => [Math.round(c.t / c.n), +(c.sum / c.n).toFixed(3), +c.min.toFixed(3), +c.max.toFixed(3)]).sort((a, b) => a[0] - b[0]);
}

async function history(nodeId, metric, range) {
  const node = nodeOf(nodeId);
  if (!METRICS.includes(metric)) throw new PanelError(`metric must be one of ${METRICS.join(', ')}`);
  if (!RANGES[range]) throw new PanelError('range must be 1h, 24h or 7d');
  if (!configured()) return { configured: false };
  return cached(`hist:${node.id}:${metric}:${range}`, HISTORY_TTL, async () => {
    const h = await hostOf(node);
    if (!h.hostid) return { configured: true, matched: false, series: [] };
    const items = (await itemsOf(h.hostid)).filter((i) => classify(i) === metric && ['0', '3'].includes(String(i.value_type)));
    // the busiest first, at most 4 lines
    items.sort((a, b) => (num(b.lastvalue) || 0) - (num(a.lastvalue) || 0));
    const pick = items.slice(0, 4);
    const to = Math.floor(now() / 1000);
    const from = to - RANGES[range];
    const scale = metric === 'latency' ? 1000 : 1;
    const series = [];
    for (const it of pick) {
      let rows = [];
      if (range !== '7d') {
        const hist = await zbx.zabbixRpcCall('history.get', {
          history: Number(it.value_type),
          itemids: [it.itemid],
          time_from: from,
          time_till: to,
          output: ['clock', 'value'],
          sortfield: 'clock',
          sortorder: 'ASC',
          limit: range === '1h' ? 4000 : 20000
        });
        rows = (hist || []).map((r) => {
          const v = Number(r.value) * scale;
          return [Number(r.clock), v, v, v];
        });
      }
      if (!rows.length) {
        // 7 d, or history already gone: hourly trends
        const tr = await zbx.zabbixRpcCall('trend.get', {
          itemids: [it.itemid],
          time_from: from,
          time_till: to,
          output: ['clock', 'value_min', 'value_avg', 'value_max']
        });
        rows = (tr || []).map((r) => [Number(r.clock), Number(r.value_avg) * scale, Number(r.value_min) * scale, Number(r.value_max) * scale]);
      }
      series.push({ itemid: it.itemid, name: it.name, points: bucket(rows, from, to).map(([t, a, mi, ma]) => [t * 1000, a, mi, ma]) });
    }
    return {
      configured: true,
      matched: true,
      metric,
      range,
      units: metric === 'latency' ? 'ms' : pick[0]?.units || '',
      from: from * 1000,
      to: to * 1000,
      series
    };
  });
}

module.exports = { health, history, PanelError, classify, summarize, bucket, METRICS, RANGES };
