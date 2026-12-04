const { execFile } = require('child_process');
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

const DEFAULT_PING_CONFIG = {
  enabled: true,
  intervalSec: 30,
  probeMode: 'auto', // 'auto' | 'icmp' | 'tcp'
  timeoutMs: 2000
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
    timeoutMs: Math.min(10000, Math.max(500, Number(patch.timeoutMs) || current.timeoutMs))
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

function probeIcmp(host, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const waitSec = Math.max(1, Math.ceil(timeoutMs / 1000));
    const startNs = process.hrtime.bigint();
    // Standard ICMP Echo Request (56 payload + 8 ICMP + 20 IPv4 = 84 bytes TX/RX)
    const txBytes = 84;

    execFile('ping', ['-c', '1', '-W', String(waitSec), host], { timeout: timeoutMs + 600 }, (err, stdout) => {
      const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
      if (!err) {
        const match = String(stdout || '').match(/time[=<]\s*([\d.]+)\s*ms/i);
        const rtt = match ? parseFloat(match[1]) : Math.round(elapsedMs * 100) / 100;
        resolve({
          up: true,
          method: 'ICMP',
          latencyMs: Math.round(rtt * 100) / 100,
          txBytes,
          rxBytes: 84,
          error: ''
        });
      } else {
        resolve({
          up: false,
          method: 'ICMP',
          latencyMs: null,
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

async function probeTcpFallback(host, customPort, timeoutMs = 1800) {
  const candidatePorts = Array.from(
    new Set([customPort, 22, 443, 80].filter((p) => Number.isInteger(p) && p > 0 && p <= 65535))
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
    return probeTcpFallback(host, customPort, config.timeoutMs);
  }
  if (config.probeMode === 'icmp') {
    return probeIcmp(host, config.timeoutMs);
  }

  // 'auto': ICMP first, then TCP fallback if ICMP is blocked or fails
  const icmpRes = await probeIcmp(host, config.timeoutMs);
  if (icmpRes.up) return icmpRes;

  const tcpRes = await probeTcpFallback(host, customPort, config.timeoutMs);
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
    const existingRows = db.prepare('SELECT nodeId, lastUpAt FROM node_ping_status').all();
    const lastUpMap = new Map();
    for (const row of existingRows) {
      if (!validIds.has(row.nodeId)) {
        db.prepare('DELETE FROM node_ping_status WHERE nodeId = ?').run(row.nodeId);
      } else {
        lastUpMap.set(row.nodeId, row.lastUpAt || 0);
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
        (nodeId, targetIp, status, method, latencyMs, packetLoss, checkedAt, lastUpAt, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(nodeId) DO UPDATE SET
        targetIp = excluded.targetIp,
        status = excluded.status,
        method = excluded.method,
        latencyMs = excluded.latencyMs,
        packetLoss = excluded.packetLoss,
        checkedAt = excluded.checkedAt,
        lastUpAt = excluded.lastUpAt,
        error = excluded.error
    `);

    for (let i = 0; i < targets.length; i += BATCH_SIZE) {
      const batch = targets.slice(i, i + BATCH_SIZE);
      const results = await Promise.all(
        batch.map(async ({ node, target }) => {
          const res = await probeHost(target, config);
          return { node, target, res };
        })
      );

      const now = Date.now();
      const writeTx = db.transaction((items) => {
        for (const { node, target, res } of items) {
          const prevLastUp = lastUpMap.get(node.id) || 0;
          const lastUpAt = res.up ? now : prevLastUp;

          upsertStmt.run(
            node.id,
            target.host,
            res.up ? 'up' : 'down',
            res.method,
            res.latencyMs,
            res.up ? 0 : 100,
            now,
            lastUpAt,
            res.error || ''
          );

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

    probeMetrics.lastCycleAt = Date.now();
    probeMetrics.lastCycleDurationMs = Date.now() - cycleStart;
    probeMetrics.lastCycleBytes = cycleBytes;
  } catch (err) {
    console.error('[PingMonitor] Cycle error:', err.message);
  } finally {
    isCycleRunning = false;
  }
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
  startPingMonitor
};
