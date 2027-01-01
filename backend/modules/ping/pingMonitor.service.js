const { execFile } = require('child_process');
const { parsePingOutput } = require('./ping.parse');
const net = require('net');
const { URL } = require('url');
const { db } = require('../../db/database');
const { getSetting, setSetting } = require('../../services/settings.service');

db.exec(`
  CREATE TABLE IF NOT EXISTS node_ping_status (
    nodeId TEXT PRIMARY KEY,
    targetIp TEXT DEFAULT '',
    status TEXT DEFAULT 'unknown',
    method TEXT DEFAULT '',
    latencyMs REAL DEFAULT NULL,
    packetLoss INTEGER DEFAULT 0,
    checkedAt INTEGER DEFAULT 0,
    lastUpAt INTEGER DEFAULT 0,
    error TEXT DEFAULT ''
  );
`);
// 9.6.1: consecutive failed checks (a device is "down" only after downAfter of them) and a short history
try { db.exec('ALTER TABLE node_ping_status ADD COLUMN failCount INTEGER DEFAULT 0'); } catch (_) { /* exists */ }
db.exec(`
  CREATE TABLE IF NOT EXISTS ping_history (
    host TEXT NOT NULL,
    minute INTEGER NOT NULL,
    samples INTEGER DEFAULT 0,
    upSamples INTEGER DEFAULT 0,
    latSum REAL DEFAULT 0,
    latN INTEGER DEFAULT 0,
    latMin REAL DEFAULT NULL,
    latMax REAL DEFAULT NULL,
    lossSum REAL DEFAULT 0,
    PRIMARY KEY (host, minute)
  );
`);

const DEFAULT_PING_CONFIG = {
  enabled: true,
  intervalSec: 30,
  probeMode: 'auto', // 'auto' | 'icmp' | 'tcp'
  timeoutMs: 2000,
  // 9.6.1
  probes: 3, // ICMP echo requests per check (loss = lost / sent)
  downAfter: 2, // failed checks in a row before a device shows "down"
  tcpPorts: [443, 80, 22], // TCP fallback order; SSH last (a TCP check on 22 is logged as a failed login on many switches)
  historyHours: 24
};

const cleanPorts = (v, fallback) => {
  const list = (Array.isArray(v) ? v : String(v ?? '').split(/[\s,]+/)).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n <= 65535);
  const uniq = [...new Set(list)].slice(0, 5);
  return uniq.length ? uniq : fallback;
};
const clampInt = (v, lo, hi, fallback) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
};

// In-memory bandwidth & probe telemetry counters
const probeMetrics = {
  startedAt: Date.now(),
  totalProbes: 0,
  successfulProbes: 0,
  failedProbes: 0,
  bytesSent: 0,
  bytesReceived: 0,
  lastCycleDurationMs: 0,
  lastCycleBytes: 0,
  lastCycleAt: 0,
  monitoredTargetCount: 0
};

let monitorTimer = null;
let isCycleRunning = false;

function getPingConfig() {
  const saved = getSetting('ping_monitor_config', '');
  if (!saved) return { ...DEFAULT_PING_CONFIG };
  try {
    return { ...DEFAULT_PING_CONFIG, ...JSON.parse(saved) };
  } catch {
    return { ...DEFAULT_PING_CONFIG };
  }
}

function updatePingConfig(patch = {}) {
  const current = getPingConfig();
  const next = {
    enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
    intervalSec: Math.min(3600, Math.max(5, Number(patch.intervalSec) || current.intervalSec)),
    probeMode: ['auto', 'icmp', 'tcp'].includes(patch.probeMode)
      ? patch.probeMode
      : current.probeMode,
    timeoutMs: Math.min(10000, Math.max(500, Number(patch.timeoutMs) || current.timeoutMs)),
    probes: patch.probes !== undefined ? clampInt(patch.probes, 1, 5, current.probes) : current.probes,
    downAfter: patch.downAfter !== undefined ? clampInt(patch.downAfter, 1, 5, current.downAfter) : current.downAfter,
    tcpPorts: patch.tcpPorts !== undefined ? cleanPorts(patch.tcpPorts, current.tcpPorts) : cleanPorts(current.tcpPorts, DEFAULT_PING_CONFIG.tcpPorts),
    historyHours: patch.historyHours !== undefined ? clampInt(patch.historyHours, 1, 168, current.historyHours) : current.historyHours
  };
  setSetting('ping_monitor_config', JSON.stringify(next));
  restartMonitorLoop();
  return next;
}

function extractTargetFromNode(node) {
  if (!node || node.type === 'remote_peer') return null;

  let host = '';
  let customPort = null;

  if (node.netboxIp && String(node.netboxIp).trim()) {
    host = String(node.netboxIp).trim().split('/')[0].trim();
  }

  if (!host && node.url && String(node.url).trim()) {
    const rawUrl = String(node.url).trim();
    try {
      const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl)
        ? rawUrl
        : `https://${rawUrl}`;
      const parsed = new URL(normalized);
      host = parsed.hostname || '';
      if (parsed.port) customPort = Number(parsed.port);
    } catch {
      host = rawUrl.split('/')[0].split(':')[0].trim();
    }
  } else if (node.url && String(node.url).trim()) {
    try {
      const rawUrl = String(node.url).trim();
      const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl)
        ? rawUrl
        : `https://${rawUrl}`;
      const parsed = new URL(normalized);
      if (parsed.port) customPort = Number(parsed.port);
    } catch (_) {}
  }

  if (!host) return null;
  // Basic safety filter against invalid characters
  if (!/^[a-zA-Z0-9._:-]+$/.test(host)) return null;

  return { host, customPort };
}

function probeIcmp(host, timeoutMs = 2000, count = 1) {
  return new Promise((resolve) => {
    const waitSec = Math.max(1, Math.ceil(timeoutMs / 1000));
    const n = Math.min(5, Math.max(1, Number(count) || 1));
    const startNs = process.hrtime.bigint();
    // Standard ICMP Echo Request (56 payload + 8 ICMP + 20 IPv4 = 84 bytes TX/RX)
    const txBytes = 84 * n;
    // 9.6.1: n echo requests 0.2 s apart; loss and average latency from the summary lines
    execFile('ping', ['-n', '-c', String(n), '-i', '0.2', '-W', String(waitSec), host], { timeout: n * (waitSec * 1000 + 200) + 800 }, (err, stdout) => {
      const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      const p = parsePingOutput(stdout, n, Boolean(err));
      const received = p.received;
      const loss = p.loss;
      if (received > 0) {
        const avg = p.avg != null ? p.avg : Math.round((elapsedMs / n) * 100) / 100;
        resolve({
          up: true,
          method: 'ICMP',
          latencyMs: Math.round(avg * 100) / 100,
          latMin: p.min,
          latMax: p.max,
          loss,
          txBytes,
          rxBytes: 84 * received,
          error: loss > 0 ? `${loss}% packet loss` : ''
        });
      } else {
        resolve({
          up: false,
          method: 'ICMP',
          latencyMs: null,
          loss: 100,
          txBytes,
          rxBytes: 0,
          error: 'ICMP timeout / unreachable'
        });
      }
    });
  });
}

function probeTcpSinglePort(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const startNs = process.hrtime.bigint();
    let settled = false;
    // TCP SYN (74B) + SYN/ACK + RST (~74B)
    const txBytes = 74;

    const finish = (up, error = '') => {
      if (settled) return;
      settled = true;
      const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      try {
        socket.destroy();
      } catch (_) {}
      resolve({
        up,
        method: `TCP:${port}`,
        latencyMs: up ? Math.round(elapsedMs * 100) / 100 : null,
        txBytes,
        rxBytes: up ? 74 : 0,
        error
      });
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false, `TCP:${port} timeout`));
    socket.once('error', (err) => finish(false, err.code || err.message || `TCP:${port} error`));

    try {
      socket.connect(port, host);
    } catch (err) {
      finish(false, err.message);
    }
  });
}

async function probeTcpFallback(host, customPort, timeoutMs = 1800, ports = DEFAULT_PING_CONFIG.tcpPorts) {
  // 9.6.1: the port from the node URL first, then the configured order (default 443, 80, 22)
  const candidatePorts = Array.from(
    new Set([customPort, ...(ports || [])].filter((p) => Number.isInteger(p) && p > 0 && p <= 65535))
  );

  let totalTx = 0;
  let totalRx = 0;
  let lastError = 'All TCP ports unreachable';

  for (const port of candidatePorts) {
    const res = await probeTcpSinglePort(host, port, Math.min(timeoutMs, 1400));
    totalTx += res.txBytes;
    totalRx += res.rxBytes;
    if (res.up) {
      return {
        ...res,
        txBytes: totalTx,
        rxBytes: totalRx
      };
    }
    lastError = res.error;
  }

  return {
    up: false,
    method: `TCP(${candidatePorts.join(',')})`,
    latencyMs: null,
    txBytes: totalTx,
    rxBytes: totalRx,
    error: lastError
  };
}

async function probeHost(target, config) {
  const { host, customPort } = target;
  if (config.probeMode === 'tcp') {
    return probeTcpFallback(host, customPort, config.timeoutMs, config.tcpPorts);
  }
  if (config.probeMode === 'icmp') {
    return probeIcmp(host, config.timeoutMs, config.probes);
  }

  // 'auto': ICMP first, then TCP fallback if ICMP is blocked or fails
  const icmpRes = await probeIcmp(host, config.timeoutMs, config.probes);
  if (icmpRes.up) return icmpRes;

  const tcpRes = await probeTcpFallback(host, customPort, config.timeoutMs, config.tcpPorts);
  return {
    ...tcpRes,
    txBytes: icmpRes.txBytes + tcpRes.txBytes,
    rxBytes: icmpRes.rxBytes + tcpRes.rxBytes
  };
}

async function runPingCycle() {
  if (isCycleRunning) return;
  isCycleRunning = true;
  const cycleStart = Date.now();

  try {
    const config = getPingConfig();
    const nodes = db.prepare('SELECT id, name, type, netboxIp, url FROM nodes').all();
    const targets = [];

    for (const node of nodes) {
      const target = extractTargetFromNode(node);
      if (target) {
        targets.push({ node, target });
      }
    }

    probeMetrics.monitoredTargetCount = targets.length;

    // Clean up status rows for deleted or unconfigured nodes
    const validIds = new Set(targets.map((t) => t.node.id));
    const existingRows = db.prepare('SELECT nodeId, lastUpAt, status, failCount FROM node_ping_status').all();
    const lastUpMap = new Map();
    const prevMap = new Map();
    for (const row of existingRows) {
      if (!validIds.has(row.nodeId)) {
        db.prepare('DELETE FROM node_ping_status WHERE nodeId = ?').run(row.nodeId);
      } else {
        lastUpMap.set(row.nodeId, row.lastUpAt || 0);
        prevMap.set(row.nodeId, row);
      }
    }

    if (targets.length === 0) {
      probeMetrics.lastCycleAt = Date.now();
      probeMetrics.lastCycleDurationMs = Date.now() - cycleStart;
      probeMetrics.lastCycleBytes = 0;
      return;
    }

    // Run probes in bounded concurrency batches of 15
    const BATCH_SIZE = 15;
    let cycleBytes = 0;

    const upsertStmt = db.prepare(`
      INSERT INTO node_ping_status
        (nodeId, targetIp, status, method, latencyMs, packetLoss, checkedAt, lastUpAt, error, failCount)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(nodeId) DO UPDATE SET
        targetIp = excluded.targetIp,
        status = excluded.status,
        method = excluded.method,
        latencyMs = excluded.latencyMs,
        packetLoss = excluded.packetLoss,
        checkedAt = excluded.checkedAt,
        lastUpAt = excluded.lastUpAt,
        error = excluded.error,
        failCount = excluded.failCount
    `);
    const histStmt = db.prepare(`
      INSERT INTO ping_history (host, minute, samples, upSamples, latSum, latN, latMin, latMax, lossSum)
      VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(host, minute) DO UPDATE SET
        samples = samples + 1,
        upSamples = upSamples + excluded.upSamples,
        latSum = latSum + excluded.latSum,
        latN = latN + excluded.latN,
        latMin = CASE WHEN excluded.latMin IS NULL THEN latMin WHEN latMin IS NULL OR excluded.latMin < latMin THEN excluded.latMin ELSE latMin END,
        latMax = CASE WHEN excluded.latMax IS NULL THEN latMax WHEN latMax IS NULL OR excluded.latMax > latMax THEN excluded.latMax ELSE latMax END,
        lossSum = lossSum + excluded.lossSum
    `);

    // 9.6.1: one check per address, even when several nodes share it (custom sites, the same box in two sites)
    const groups = new Map();
    for (const t of targets) {
      const key = `${t.target.host}|${t.target.customPort || ''}`;
      if (!groups.has(key)) groups.set(key, { target: t.target, nodes: [] });
      groups.get(key).nodes.push(t.node);
    }
    const unique = [...groups.values()];
    const downAfter = Math.max(1, Number(config.downAfter) || 1);
    const minute = Math.floor(Date.now() / 60000);

    for (let i = 0; i < unique.length; i += BATCH_SIZE) {
      const batch = unique.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(
        batch.map(async (g) => ({ ...g, res: await probeHost(g.target, config) }))
      );

      const now = Date.now();
      const writeTx = db.transaction((items) => {
        for (const { target, nodes, res } of items) {
          for (const node of nodes) {
            const prev = prevMap.get(node.id);
            const prevLastUp = lastUpMap.get(node.id) || 0;
            const lastUpAt = res.up ? now : prevLastUp;
            const failCount = res.up ? 0 : (Number(prev?.failCount) || 0) + 1;
            // down only after downAfter failed checks in a row; until then the last known status stays
            const status = res.up ? 'up' : failCount >= downAfter ? 'down' : prev?.status === 'up' ? 'up' : 'unknown';
            const error = res.up ? res.error || '' : failCount < downAfter ? `${res.error || 'check failed'} (${failCount} of ${downAfter} before "down")` : res.error || '';
            upsertStmt.run(node.id, target.host, status, res.method, res.latencyMs, Number.isFinite(res.loss) ? res.loss : res.up ? 0 : 100, now, lastUpAt, error, failCount);
          }
          histStmt.run(target.host, minute, res.up ? 1 : 0, res.up && res.latencyMs != null ? res.latencyMs : 0, res.up && res.latencyMs != null ? 1 : 0,
            res.up ? res.latMin ?? res.latencyMs : null, res.up ? res.latMax ?? res.latencyMs : null, Number.isFinite(res.loss) ? res.loss : res.up ? 0 : 100);

          probeMetrics.totalProbes += 1;
          if (res.up) probeMetrics.successfulProbes += 1;
          else probeMetrics.failedProbes += 1;

          probeMetrics.bytesSent += res.txBytes || 0;
          probeMetrics.bytesReceived += res.rxBytes || 0;
          cycleBytes += (res.txBytes || 0) + (res.rxBytes || 0);
        }
      });

      writeTx(results);
    }
    pruneHistory(config);

    probeMetrics.lastCycleAt = Date.now();
    probeMetrics.lastCycleDurationMs = Date.now() - cycleStart;
    probeMetrics.lastCycleBytes = cycleBytes;
  } catch (err) {
    console.error('[PingMonitor] Cycle error:', err.message);
  } finally {
    isCycleRunning = false;
  }
}

let lastPrune = 0;
function pruneHistory(config) {
  if (Date.now() - lastPrune < 10 * 60 * 1000) return;
  lastPrune = Date.now();
  const hours = Math.max(1, Number(config.historyHours) || 24);
  db.prepare('DELETE FROM ping_history WHERE minute < ?').run(Math.floor(Date.now() / 60000) - hours * 60);
}

const HIST_RANGES = { '1h': { ms: 3600e3, bucketMin: 1 }, '24h': { ms: 86400e3, bucketMin: 10 } };

/** 9.6.1: ping history of one node -> { latency, loss } in the device panel's chart format */
function getPingHistory(nodeId, range = '1h') {
  const r = HIST_RANGES[range] || HIST_RANGES['1h'];
  const node = db.prepare('SELECT id, name, type, netboxIp, url FROM nodes WHERE id = ?').get(String(nodeId));
  if (!node) { const e = new Error('Node not found'); e.statusCode = 404; throw e; }
  const target = extractTargetFromNode(node);
  const to = Date.now();
  const from = to - r.ms;
  const empty = { host: target?.host || null, range, latency: { units: 'ms', from, to, series: [] }, loss: { units: '%', from, to, series: [] }, availability: null, samples: 0 };
  if (!target) return empty;
  const rows = db.prepare('SELECT * FROM ping_history WHERE host = ? AND minute >= ? ORDER BY minute').all(target.host, Math.floor(from / 60000));
  if (!rows.length) return empty;
  const buckets = new Map();
  for (const row of rows) {
    const b = Math.floor(row.minute / r.bucketMin) * r.bucketMin;
    if (!buckets.has(b)) buckets.set(b, { samples: 0, up: 0, latSum: 0, latN: 0, min: null, max: null, loss: 0 });
    const a = buckets.get(b);
    a.samples += row.samples; a.up += row.upSamples; a.latSum += row.latSum; a.latN += row.latN; a.loss += row.lossSum;
    if (row.latMin != null) a.min = a.min == null ? row.latMin : Math.min(a.min, row.latMin);
    if (row.latMax != null) a.max = a.max == null ? row.latMax : Math.max(a.max, row.latMax);
  }
  const lat = [], loss = [];
  let samples = 0, up = 0;
  for (const [b, a] of [...buckets.entries()].sort((x, y) => x[0] - y[0])) {
    const t = b * 60000;
    samples += a.samples; up += a.up;
    if (a.latN) { const avg = +(a.latSum / a.latN).toFixed(2); lat.push([t, avg, a.min ?? avg, a.max ?? avg]); }
    const l = +(a.loss / a.samples).toFixed(1);
    loss.push([t, l, l, l]);
  }
  return {
    host: target.host,
    range,
    latency: { units: 'ms', from, to, series: lat.length ? [{ name: 'Latency', points: lat }] : [] },
    loss: { units: '%', from, to, series: [{ name: 'Loss', points: loss }] },
    availability: samples ? +((up / samples) * 100).toFixed(1) : null,
    samples
  };
}

function getPingSnapshot() {
  const config = getPingConfig();
  const rows = db.prepare('SELECT * FROM node_ping_status').all();
  const statuses = {};
  let upCount = 0;
  let downCount = 0;
  let latencySum = 0;
  let latencySamples = 0;

  for (const r of rows) {
    statuses[r.nodeId] = r;
    if (r.status === 'up') {
      upCount += 1;
      if (typeof r.latencyMs === 'number' && Number.isFinite(r.latencyMs)) {
        latencySum += r.latencyMs;
        latencySamples += 1;
      }
    } else if (r.status === 'down') {
      downCount += 1;
    }
  }

  const avgLatencyMs =
    latencySamples > 0 ? Math.round((latencySum / latencySamples) * 100) / 100 : null;

  // Calculate probe bandwidth rate (bits/sec) & estimated monthly traffic (bytes)
  const totalBytes = probeMetrics.bytesSent + probeMetrics.bytesReceived;
  const effectiveCycleBytes =
    probeMetrics.lastCycleBytes > 0
      ? probeMetrics.lastCycleBytes
      : probeMetrics.monitoredTargetCount * 168;
  const probeBitrateBps = config.enabled
    ? Math.round(((effectiveCycleBytes * 8) / Math.max(1, config.intervalSec)) * 100) / 100
    : 0;
  const estimatedMonthlyBytes = config.enabled
    ? Math.round((effectiveCycleBytes / Math.max(1, config.intervalSec)) * 86400 * 30)
    : 0;

  return {
    config,
    isRunning: isCycleRunning,
    statuses,
    summary: {
      monitoredCount: rows.length,
      upCount,
      downCount,
      avgLatencyMs,
      probeBandwidth: {
        bytesSent: probeMetrics.bytesSent,
        bytesReceived: probeMetrics.bytesReceived,
        totalBytes,
        lastCycleBytes: probeMetrics.lastCycleBytes,
        lastCycleDurationMs: probeMetrics.lastCycleDurationMs,
        lastCycleAt: probeMetrics.lastCycleAt,
        bitrateBps: probeBitrateBps,
        estimatedMonthlyBytes,
        totalProbes: probeMetrics.totalProbes,
        successfulProbes: probeMetrics.successfulProbes,
        failedProbes: probeMetrics.failedProbes
      }
    }
  };
}

function restartMonitorLoop() {
  if (monitorTimer) {
    clearInterval(monitorTimer);
    monitorTimer = null;
  }
  const config = getPingConfig();
  if (!config.enabled) return;

  monitorTimer = setInterval(() => {
    runPingCycle();
  }, config.intervalSec * 1000);
}

function startPingMonitor() {
  restartMonitorLoop();
  const config = getPingConfig();
  if (config.enabled) {
    setTimeout(() => {
      runPingCycle();
    }, 1500);
  }
}

module.exports = {
  getPingConfig,
  updatePingConfig,
  runPingCycle,
  getPingSnapshot,
  startPingMonitor,
  getPingHistory,
  probeIcmp
};
