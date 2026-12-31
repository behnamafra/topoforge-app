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
const { getSetting, setSetting } = require('../../services/settings.service');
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
  const h = await hostIdOf(node);
  if (!h.hostid) return h;
  // 9.3.0: the host's templates decide which item mapping rules apply
  const templates = await cached(`tpl:${h.hostid}`, HOST_TTL, async () => {
    const hs = await zbx.zabbixRpcCall('host.get', { hostids: [h.hostid], output: ['hostid'], selectParentTemplates: ['templateid', 'name'] });
    return ((hs || [])[0]?.parentTemplates || []).map((t) => t.name);
  });
  return { ...h, templates };
}

async function hostIdOf(node) {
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

// ------------------------------------------------------------------ 9.3.0 item mapping
const MAP_METRICS = ['cpu', 'memory', 'temperature', 'latency', 'loss', 'uptime', 'ping'];

function getItemMap() {
  let raw = {};
  try { raw = JSON.parse(getSetting('zabbix_panel_item_map', '{}')) || {}; } catch (_) { raw = {}; }
  return { rules: Array.isArray(raw.rules) ? raw.rules : [] };
}

function setItemMap(body = {}) {
  const rules = Array.isArray(body.rules) ? body.rules : null;
  if (!rules) throw new PanelError('rules must be a list');
  if (rules.length > 200) throw new PanelError('At most 200 rules');
  const clean = rules.map((r, i) => {
    const metric = String(r.metric || '');
    const key = String(r.key || '').trim();
    const template = String(r.template || '').trim();
    if (!MAP_METRICS.includes(metric)) throw new PanelError(`Rule ${i + 1}: metric must be one of ${MAP_METRICS.join(', ')}`);
    if (!key || key.length > 255) throw new PanelError(`Rule ${i + 1}: an item key (or a pattern with *) is needed`);
    if (template.length > 255) throw new PanelError(`Rule ${i + 1}: template name too long`);
    return { metric, key, template };
  });
  setSetting('zabbix_panel_item_map', JSON.stringify({ rules: clean }));
  cache.clear();
  return getItemMap();
}

const globRe = (p) => new RegExp(`^${p.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);

/** rules for a host with these templates: no template = every host */
function rulesFor(templates = []) {
  const names = new Set(templates.map((t) => t.toLowerCase()));
  return getItemMap().rules.filter((r) => !r.template || names.has(r.template.toLowerCase())).map((r) => ({ ...r, re: globRe(r.key) }));
}

/** a classifier: a mapped item is that metric; a metric with mapped items takes only those */
function makeClassifier(rules) {
  if (!rules.length) return classify;
  const mapped = new Set(rules.map((r) => r.metric));
  return (it) => {
    const hit = rules.find((r) => r.re.test(String(it.key_ || '')));
    if (hit) return hit.metric;
    const auto = classify(it);
    return auto && mapped.has(auto) ? null : auto;
  };
}

async function itemsOf(hostid, rules = []) {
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
  if (rules.length) {
    const byRule = await zbx.zabbixRpcCall('item.get', { ...base, search: { key_: [...new Set(rules.map((r) => r.key))] }, searchByAny: true, searchWildcardsEnabled: true });
    const seen = new Set(items.map((i) => i.itemid));
    items = items.concat((byRule || []).filter((i) => !seen.has(i.itemid)));
  }
  return items.filter((i) => String(i.state ?? '0') === '0');
}

/** one value per metric (the worst of several: e.g. the busiest CPU, the hottest sensor) */
function summarize(items, cls = classify) {
  const groups = {};
  for (const it of items) {
    const m = cls(it);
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
      itemsOf(h.hostid, rulesFor(h.templates)),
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
    const rules = rulesFor(h.templates);
    const sum = summarize(items, makeClassifier(rules));
    const web = zabbixWebBase();
    return {
      configured: true,
      matched: true,
      matchedBy: h.matchedBy,
      templates: h.templates || [],
      mapped: Object.fromEntries([...new Set(rules.map((r) => r.metric))].map((m) => [m, true])),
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
    const rules = rulesFor(h.templates);
    const cls = makeClassifier(rules);
    const items = (await itemsOf(h.hostid, rules)).filter((i) => cls(i) === metric && ['0', '3'].includes(String(i.value_type)));
    // the busiest first, at most 4 lines
    items.sort((a, b) => (num(b.lastvalue) || 0) - (num(a.lastvalue) || 0));
    const pick = items.slice(0, 4);
    const scale = metric === 'latency' ? 1000 : 1;
    const { from, to, series } = await seriesFor(pick, range, scale);
    return {
      configured: true,
      matched: true,
      metric,
      range,
      units: metric === 'latency' ? 'ms' : pick[0]?.units || '',
      from,
      to,
      series
    };
  });
}

/** history (1 h, 24 h) or hourly trends (7 d, or when history is gone) of some items, bucketed */
async function seriesFor(items, range, scale = 1, names = null) {
  const to = Math.floor(now() / 1000);
  const from = to - RANGES[range];
  const series = [];
  for (const it of items) {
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
      const tr = await zbx.zabbixRpcCall('trend.get', {
        itemids: [it.itemid],
        time_from: from,
        time_till: to,
        output: ['clock', 'value_min', 'value_avg', 'value_max']
      });
      rows = (tr || []).map((r) => [Number(r.clock), Number(r.value_avg) * scale, Number(r.value_min) * scale, Number(r.value_max) * scale]);
    }
    series.push({ itemid: it.itemid, name: names?.[it.itemid] || it.name, points: bucket(rows, from, to).map(([t, a, mi, ma]) => [t * 1000, a, mi, ma]) });
  }
  return { from: from * 1000, to: to * 1000, series };
}

// ------------------------------------------------------------------ 9.2.0 interfaces
const IF_PREFIXES = ['net.if.in', 'net.if.out', 'net.if.status', 'net.if.speed'];
const OPER = { 1: 'up', 2: 'down', 3: 'testing', 4: 'unknown', 5: 'dormant', 6: 'notPresent', 7: 'lowerLayerDown' };

/** what an interface item measures */
function ifField(key) {
  const k = String(key || '');
  if (k.startsWith('net.if.in.errors')) return 'inErrors';
  if (k.startsWith('net.if.out.errors')) return 'outErrors';
  if (k.startsWith('net.if.in.discards')) return 'inDiscards';
  if (k.startsWith('net.if.out.discards')) return 'outDiscards';
  if (k.startsWith('net.if.in[')) return 'in';
  if (k.startsWith('net.if.out[')) return 'out';
  if (k.startsWith('net.if.status[')) return 'status';
  if (k.startsWith('net.if.speed[')) return 'speed';
  return null;
}

/** which interface an item belongs to: the template's "interface" tag, else the key's index / name */
function ifIdOf(it) {
  const t = tagOf(it, 'interface');
  if (t) return `t:${t}`;
  const m = /\[([^\],]*)/.exec(String(it.key_ || ''));
  let arg = (m ? m[1] : '').replace(/^"|"$/g, '').trim();
  const oid = /^[A-Za-z][A-Za-z0-9]*\.(\d+(?:\.\d+)*)$/.exec(arg); // ifHCInOctets.12 -> 12
  if (oid) arg = oid[1];
  return arg ? `k:${arg}` : null;
}

/** "Interface Gi1/0/1(Uplink to core): Bits received" -> name Gi1/0/1, alias Uplink to core */
function ifNameOf(it) {
  const tag = tagOf(it, 'interface');
  const m = /^Interface\s+(.+?)(?:\((.*)\))?:\s/.exec(String(it.name || ''));
  const alias = tagOf(it, 'description') || (m && m[2]) || '';
  if (tag) return { name: tag, alias };
  if (m) return { name: m[1].trim(), alias };
  const k = /\[([^\],]*)/.exec(String(it.key_ || ''));
  return { name: k ? k[1].replace(/^"|"$/g, '') : it.name, alias };
}

async function interfaces(nodeId) {
  const node = nodeOf(nodeId);
  if (!configured()) return { configured: false };
  return cached(`ifs:${node.id}`, 30 * S, async () => {
    const h = await hostOf(node);
    if (!h.hostid) return { configured: true, matched: false, interfaces: [] };
    const items = (await zbx.zabbixRpcCall('item.get', {
      hostids: [h.hostid],
      output: ITEM_OUT,
      selectTags: ['tag', 'value'],
      monitored: true,
      search: { key_: IF_PREFIXES },
      searchByAny: true,
      startSearch: true,
      limit: 20000
    })) || [];
    const byIf = new Map();
    for (const it of items) {
      if (String(it.state ?? '0') !== '0') continue;
      const field = ifField(it.key_);
      const id = field && ifIdOf(it);
      if (!id) continue;
      if (!byIf.has(id)) byIf.set(id, { key: id, ...ifNameOf(it), items: {} });
      const e = byIf.get(id);
      if (!e.alias) e.alias = ifNameOf(it).alias;
      e.items[field] = it;
    }
    const v = (it) => (it ? num(it.lastvalue) : null);
    const list = [...byIf.values()]
      .filter((e) => e.items.in || e.items.out || e.items.status)
      .map((e) => {
        const inBps = v(e.items.in), outBps = v(e.items.out), speedBps = v(e.items.speed);
        const st = v(e.items.status);
        const peak = Math.max(inBps || 0, outBps || 0);
        return {
          key: e.key,
          name: e.name,
          alias: e.alias || '',
          status: st === null ? null : OPER[st] || String(st),
          inBps,
          outBps,
          speedBps,
          util: speedBps ? Math.min(100, +(peak / speedBps * 100).toFixed(1)) : null,
          inErrors: v(e.items.inErrors),
          outErrors: v(e.items.outErrors),
          inDiscards: v(e.items.inDiscards),
          outDiscards: v(e.items.outDiscards),
          hasChart: Boolean(e.items.in || e.items.out)
        };
      })
      .sort((a, b) => Math.max(b.inBps || 0, b.outBps || 0) - Math.max(a.inBps || 0, a.outBps || 0) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    cache.set(`ifitems:${node.id}`, { at: now(), value: byIf });
    return { configured: true, matched: true, interfaces: list, at: now() };
  });
}

async function interfaceHistory(nodeId, key, range) {
  const node = nodeOf(nodeId);
  if (!RANGES[range]) throw new PanelError('range must be 1h, 24h or 7d');
  if (!configured()) return { configured: false };
  return cached(`ifhist:${node.id}:${key}:${range}`, HISTORY_TTL, async () => {
    let byIf = cache.get(`ifitems:${node.id}`)?.value;
    if (!byIf) {
      cache.delete(`ifs:${node.id}`);
      await interfaces(nodeId);
      byIf = cache.get(`ifitems:${node.id}`)?.value;
    }
    const e = byIf?.get(String(key));
    if (!e) throw new PanelError('Interface not found', 404);
    const pick = [e.items.in, e.items.out].filter((it) => it && ['0', '3'].includes(String(it.value_type)));
    const names = {};
    if (e.items.in) names[e.items.in.itemid] = 'In';
    if (e.items.out) names[e.items.out.itemid] = 'Out';
    const { from, to, series } = await seriesFor(pick, range, 1, names);
    return { configured: true, matched: true, name: e.name, range, units: 'bps', speedBps: num(e.items.speed?.lastvalue), from, to, series };
  });
}

/** 9.3.0: numeric items of a device, to pick from when mapping (admins) */
async function browseItems(nodeId, q = '') {
  const node = nodeOf(nodeId);
  if (!configured()) return { configured: false };
  const h = await hostOf(node);
  if (!h.hostid) return { configured: true, matched: false, items: [] };
  const params = { hostids: [h.hostid], output: ['itemid', 'name', 'key_', 'lastvalue', 'units', 'value_type'], monitored: true, filter: { value_type: [0, 3] }, sortfield: 'name', limit: 300 };
  const text = String(q || '').trim();
  if (text) Object.assign(params, { search: { name: text, key_: text }, searchByAny: true });
  const items = (await zbx.zabbixRpcCall('item.get', params)) || [];
  const rules = rulesFor(h.templates);
  const cls = makeClassifier(rules);
  return {
    configured: true,
    matched: true,
    host: h.hostid,
    templates: h.templates,
    items: items.map((i) => ({ itemid: i.itemid, name: i.name, key: i.key_, lastvalue: i.lastvalue, units: i.units, metric: cls(i) || null }))
  };
}

/** 9.3.0: acknowledge a problem (and add a message, optionally close it) */
async function acknowledge(eventId, { message = '', close = false } = {}, username = '') {
  if (!configured()) throw new PanelError('Zabbix is not set up', 409);
  const id = String(eventId || '').trim();
  if (!/^\d+$/.test(id)) throw new PanelError('Bad problem id');
  const msg = String(message || '').trim().slice(0, 2048);
  // 1 close, 2 acknowledge, 4 add message
  const action = 2 | (msg ? 4 : 0) | (close ? 1 : 0);
  const params = { eventids: [id], action };
  if (msg) params.message = username ? `${msg} (TopoForge: ${username})` : msg;
  try {
    await zbx.zabbixRpcCall('event.acknowledge', params);
  } catch (err) {
    const m = String(err.message || '');
    if (/permission|No permissions/i.test(m)) throw new PanelError('The Zabbix API user may read but not acknowledge: give it read-write on the host group', 403);
    if (close && /close/i.test(m)) throw new PanelError('This problem cannot be closed by hand (the trigger does not allow manual close)', 409);
    throw new PanelError(`Zabbix: ${m}`, 502);
  }
  for (const k of [...cache.keys()]) if (k.startsWith('health:')) cache.delete(k);
  return { ok: true, eventId: id, closed: Boolean(close) };
}

module.exports = { health, history, interfaces, interfaceHistory, browseItems, acknowledge, getItemMap, setItemMap, makeClassifier, globRe, MAP_METRICS, PanelError, classify, summarize, bucket, ifField, ifIdOf, ifNameOf, METRICS, RANGES };
