const http = require('http');
const https = require('https');
const { URL } = require('url');
const { db } = require('../../db/database');
const { getSetting, setSetting } = require('../../services/settings.service');

db.exec(`
  CREATE TABLE IF NOT EXISTS zabbix_node_status (
    nodeId TEXT PRIMARY KEY,
    zabbixHostId TEXT DEFAULT '',
    zabbixHostName TEXT DEFAULT '',
    matchedBy TEXT DEFAULT '',
    maxPriority INTEGER DEFAULT 0,
    severity TEXT DEFAULT 'ok',
    triggerCount INTEGER DEFAULT 0,
    triggersJson TEXT DEFAULT '[]',
    hostAvailable TEXT DEFAULT '0',
    interfaceError TEXT DEFAULT '',
    updatedAt INTEGER DEFAULT 0
  );
`);

const PRIORITY_META = {
  0: { key: 'not_classified', label: 'Not Classified' },
  1: { key: 'info', label: 'Information' },
  2: { key: 'warning', label: 'Warning' },
  3: { key: 'average', label: 'Average' },
  4: { key: 'high', label: 'High' },
  5: { key: 'disaster', label: 'Disaster' }
};

let cachedSessionAuth = { cacheKey: '', token: '', expiresAt: 0 };
let zabbixTimer = null;
let isSyncing = false;
let lastSyncMeta = {
  lastSyncAt: 0,
  lastError: '',
  zabbixVersion: '',
  totalHosts: 0,
  matchedNodes: 0
};

function normalizeZabbixApiUrl(rawUrl) {
  let clean = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!clean) return '';
  if (!clean.endsWith('/api_jsonrpc.php')) {
    clean = `${clean}/api_jsonrpc.php`;
  }
  return clean;
}

function getZabbixConfig() {
  return {
    url: getSetting('zabbix_url', '').replace(/\/+$/, ''),
    authMode: getSetting('zabbix_auth_mode', 'token') === 'credentials' ? 'credentials' : 'token',
    token: getSetting('zabbix_token', ''),
    username: getSetting('zabbix_username', ''),
    password: getSetting('zabbix_password', ''),
    enabled: getSetting('zabbix_enabled', '1') !== '0',
    intervalSec: Math.min(3600, Math.max(10, Number(getSetting('zabbix_interval_sec', '30')) || 30)),
    minSeverity: Math.min(5, Math.max(1, Number(getSetting('zabbix_min_severity', '2')) || 2)),
    ignoreTlsErrors: getSetting('zabbix_ignore_tls', '1') !== '0'
  };
}

function updateZabbixConfig(patch = {}) {
  if (patch.url !== undefined) {
    setSetting('zabbix_url', String(patch.url || '').trim().replace(/\/+$/, ''));
  }
  if (patch.authMode !== undefined) {
    setSetting('zabbix_auth_mode', patch.authMode === 'credentials' ? 'credentials' : 'token');
  }
  if (patch.token !== undefined && String(patch.token).trim() !== '') {
    setSetting('zabbix_token', String(patch.token).trim());
  }
  if (patch.username !== undefined) {
    setSetting('zabbix_username', String(patch.username || '').trim());
  }
  if (patch.password !== undefined && String(patch.password) !== '') {
    setSetting('zabbix_password', String(patch.password));
  }
  if (patch.enabled !== undefined) {
    setSetting('zabbix_enabled', patch.enabled ? '1' : '0');
  }
  if (patch.intervalSec !== undefined) {
    const sec = Math.min(3600, Math.max(10, Number(patch.intervalSec) || 30));
    setSetting('zabbix_interval_sec', String(sec));
  }
  if (patch.minSeverity !== undefined) {
    const sev = Math.min(5, Math.max(1, Number(patch.minSeverity) || 2));
    setSetting('zabbix_min_severity', String(sev));
  }
  if (patch.ignoreTlsErrors !== undefined) {
    setSetting('zabbix_ignore_tls', patch.ignoreTlsErrors ? '1' : '0');
  }

  cachedSessionAuth = { cacheKey: '', token: '', expiresAt: 0 };
  restartZabbixLoop();
  return getZabbixConfig();
}

function postJsonRpc(apiUrl, payloadObj, bearerToken = '', ignoreTlsErrors = true, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(apiUrl);
    } catch {
      return reject(new Error('Invalid Zabbix URL format.'));
    }

    const bodyStr = JSON.stringify(payloadObj);
    const headers = {
      'Content-Type': 'application/json-rpc',
      'Content-Length': Buffer.byteLength(bodyStr)
    };
    if (bearerToken) {
      headers.Authorization = `Bearer ${bearerToken}`;
    }

    const isHttps = parsed.protocol === 'https:';
    const transport = isHttps ? https : http;
    const reqOptions = {
      hostname: parsed.hostname,
      port: parsed.port || (isHttps ? 443 : 80),
      path: `${parsed.pathname}${parsed.search || ''}`,
      method: 'POST',
      headers,
      timeout: timeoutMs
    };

    if (isHttps) {
      reqOptions.rejectUnauthorized = !ignoreTlsErrors;
      // 9.6.0: your own CA (NetBox > Connection settings > CA file) when the certificate is checked
      if (!ignoreTlsErrors) Object.assign(reqOptions, require('../../services/tls.service').caOptions());
    }

    const req = transport.request(reqOptions, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        raw += chunk;
      });
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 400) {
          return reject(new Error(`Zabbix HTTP ${res.statusCode}: ${raw.slice(0, 180)}`));
        }
        try {
          const parsedJson = JSON.parse(raw);
          if (parsedJson.error) {
            const errData = parsedJson.error.data || parsedJson.error.message || 'Zabbix RPC error';
            const rpcErr = new Error(errData);
            rpcErr.rpcCode = parsedJson.error.code;
            return reject(rpcErr);
          }
          resolve(parsedJson.result);
        } catch {
          reject(new Error('Invalid JSON response from Zabbix endpoint (check URL path).'));
        }
      });
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Zabbix API request timed out.'));
    });

    req.on('error', (err) => {
      reject(new Error(`Zabbix connection failed: ${err.message}${require('../../services/tls.service').tlsHint(err, 'Zabbix')}`));
    });

    req.write(bodyStr);
    req.end();
  });
}

async function resolveZabbixAuthToken(cfg, apiUrl) {
  if (cfg.authMode === 'token') {
    if (!cfg.token) throw new Error('Zabbix API token is not configured.');
    return cfg.token;
  }

  if (!cfg.username || !cfg.password) {
    throw new Error('Zabbix username and password are required.');
  }

  const cacheKey = `${apiUrl}|${cfg.username}|${cfg.password}`;
  if (cachedSessionAuth.cacheKey === cacheKey && cachedSessionAuth.token && Date.now() < cachedSessionAuth.expiresAt) {
    return cachedSessionAuth.token;
  }

  let sessionToken;
  try {
    sessionToken = await postJsonRpc(
      apiUrl,
      {
        jsonrpc: '2.0',
        method: 'user.login',
        params: { username: cfg.username, password: cfg.password },
        id: 1
      },
      '',
      cfg.ignoreTlsErrors
    );
  } catch (err) {
    // Fallback for older Zabbix 5.x API expecting "user" instead of "username"
    if (String(err.message).toLowerCase().includes('username') || String(err.message).toLowerCase().includes('user')) {
      sessionToken = await postJsonRpc(
        apiUrl,
        {
          jsonrpc: '2.0',
          method: 'user.login',
          params: { user: cfg.username, password: cfg.password },
          id: 1
        },
        '',
        cfg.ignoreTlsErrors
      );
    } else {
      throw err;
    }
  }

  cachedSessionAuth = {
    cacheKey,
    token: sessionToken,
    expiresAt: Date.now() + 10 * 60 * 1000
  };
  return sessionToken;
}

async function zabbixRpcCall(method, params, overrideCfg = null) {
  const cfg = overrideCfg ? { ...getZabbixConfig(), ...overrideCfg } : getZabbixConfig();
  const apiUrl = normalizeZabbixApiUrl(cfg.url);
  if (!apiUrl) throw new Error('Zabbix Server URL is not configured.');

  if (method === 'apiinfo.version') {
    return postJsonRpc(
      apiUrl,
      { jsonrpc: '2.0', method: 'apiinfo.version', params: {}, id: 1 },
      '',
      cfg.ignoreTlsErrors
    );
  }

  const authToken = await resolveZabbixAuthToken(cfg, apiUrl);

  try {
    // Zabbix 6.4 / 7.x standard Authorization: Bearer header
    return await postJsonRpc(
      apiUrl,
      { jsonrpc: '2.0', method, params, id: 2 },
      authToken,
      cfg.ignoreTlsErrors
    );
  } catch (err) {
    // Fallback for Zabbix 6.0 / 6.2 expecting top-level "auth" parameter
    const msg = String(err.message || '').toLowerCase();
    if (msg.includes('not authorized') || msg.includes('re-login') || msg.includes('auth')) {
      cachedSessionAuth = { cacheKey: '', token: '', expiresAt: 0 };
      return await postJsonRpc(
        apiUrl,
        { jsonrpc: '2.0', method, params, auth: authToken, id: 3 },
        '',
        cfg.ignoreTlsErrors
      );
    }
    throw err;
  }
}

async function testZabbixConnection(testInput = {}) {
  const current = getZabbixConfig();
  const merged = {
    ...current,
    ...testInput,
    url: (testInput.url !== undefined ? testInput.url : current.url).trim().replace(/\/+$/, ''),
    token: testInput.token && String(testInput.token).trim() ? String(testInput.token).trim() : current.token,
    password: testInput.password && String(testInput.password) !== '' ? String(testInput.password) : current.password
  };

  const version = await zabbixRpcCall('apiinfo.version', {}, merged);
  const hosts = await zabbixRpcCall(
    'host.get',
    {
      output: ['hostid', 'host', 'name'],
      filter: { status: 0 }
    },
    merged
  );

  return {
    success: true,
    version: String(version || 'Unknown'),
    hostCount: Array.isArray(hosts) ? hosts.length : 0
  };
}

function extractNodeIps(node) {
  const ips = new Set();
  if (node.netboxIp) {
    const clean = String(node.netboxIp).trim().split('/')[0].trim();
    if (clean) ips.add(clean);
  }
  const textBlob = `${node.url || ''} ${node.description || ''}`;
  const matches = textBlob.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g);
  if (matches) {
    for (const ip of matches) {
      if (ip !== '0.0.0.0' && ip !== '127.0.0.1') ips.add(ip);
    }
  }
  return Array.from(ips);
}

async function syncZabbixData() {
  if (isSyncing) return getZabbixSnapshot();
  const cfg = getZabbixConfig();
  if (!cfg.url) {
    return getZabbixSnapshot();
  }

  isSyncing = true;
  try {
    const version = await zabbixRpcCall('apiinfo.version', {}, cfg);
    const zabbixHosts = await zabbixRpcCall(
      'host.get',
      {
        output: ['hostid', 'host', 'name', 'status', 'available'],
        filter: { status: 0 },
        selectInterfaces: ['interfaceid', 'ip', 'dns', 'main', 'type', 'available', 'error']
      },
      cfg
    );

    const activeTriggers = await zabbixRpcCall(
      'trigger.get',
      {
        output: ['triggerid', 'description', 'priority', 'lastchange', 'value', 'comments'],
        filter: { value: 1 },
        only_true: true,
        monitored: true,
        active: true,
        skipDependent: true,
        selectHosts: ['hostid', 'host', 'name'],
        sortfield: 'priority',
        sortorder: 'DESC'
      },
      cfg
    );

    // Index Zabbix hosts by IP and lowercase host/visible name
    const hostByIp = new Map();
    const hostByExactName = new Map();
    const hostByShortName = new Map();

    for (const zh of zabbixHosts || []) {
      const hTechnical = String(zh.host || '').trim().toLowerCase();
      const hVisible = String(zh.name || '').trim().toLowerCase();

      if (hTechnical) {
        hostByExactName.set(hTechnical, zh);
        const shortTech = hTechnical.split('.')[0];
        if (shortTech && !hostByShortName.has(shortTech)) hostByShortName.set(shortTech, zh);
      }
      if (hVisible) {
        hostByExactName.set(hVisible, zh);
        const shortVis = hVisible.split('.')[0];
        if (shortVis && !hostByShortName.has(shortVis)) hostByShortName.set(shortVis, zh);
      }

      for (const iface of zh.interfaces || []) {
        const ip = String(iface.ip || '').trim();
        if (ip && ip !== '127.0.0.1' && ip !== '0.0.0.0') {
          if (!hostByIp.has(ip) || String(iface.main) === '1') {
            hostByIp.set(ip, zh);
          }
        }
        const dns = String(iface.dns || '').trim().toLowerCase();
        if (dns) {
          hostByExactName.set(dns, zh);
        }
      }
    }

    // Group active triggers by Zabbix hostid
    const triggersByHostId = new Map();
    for (const trig of activeTriggers || []) {
      const priority = Number(trig.priority) || 0;
      if (priority < cfg.minSeverity) continue;

      const formattedTrig = {
        triggerid: String(trig.triggerid),
        description: String(trig.description || 'Active Trigger'),
        priority,
        severity: PRIORITY_META[priority]?.key || 'warning',
        severityLabel: PRIORITY_META[priority]?.label || 'Warning',
        lastchange: Number(trig.lastchange || 0) * 1000
      };

      for (const h of trig.hosts || []) {
        const hid = String(h.hostid);
        if (!triggersByHostId.has(hid)) triggersByHostId.set(hid, []);
        triggersByHostId.get(hid).push(formattedTrig);
      }
    }

    // Match TopoForge nodes against Zabbix hosts
    const nodes = db.prepare('SELECT id, siteId, type, name, description, url, netboxIp FROM nodes').all();
    const validNodeIds = new Set();
    let matchedCount = 0;
    const now = Date.now();

    const upsertStmt = db.prepare(`
      INSERT INTO zabbix_node_status
        (nodeId, zabbixHostId, zabbixHostName, matchedBy, maxPriority, severity, triggerCount, triggersJson, hostAvailable, interfaceError, updatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(nodeId) DO UPDATE SET
        zabbixHostId = excluded.zabbixHostId,
        zabbixHostName = excluded.zabbixHostName,
        matchedBy = excluded.matchedBy,
        maxPriority = excluded.maxPriority,
        severity = excluded.severity,
        triggerCount = excluded.triggerCount,
        triggersJson = excluded.triggersJson,
        hostAvailable = excluded.hostAvailable,
        interfaceError = excluded.interfaceError,
        updatedAt = excluded.updatedAt
    `);

    const syncTx = db.transaction(() => {
      for (const node of nodes) {
        if (node.type === 'remote_peer') continue;

        let matchedHost = null;
        let matchedBy = '';

        // 1. Match by IP first
        const candidateIps = extractNodeIps(node);
        for (const ip of candidateIps) {
          if (hostByIp.has(ip)) {
            matchedHost = hostByIp.get(ip);
            matchedBy = `IP (${ip})`;
            break;
          }
        }

        // 2. Fallback to Hostname match
        if (!matchedHost && node.name) {
          const cleanName = String(node.name).trim().toLowerCase();
          const shortName = cleanName.split('.')[0];
          if (hostByExactName.has(cleanName)) {
            matchedHost = hostByExactName.get(cleanName);
            matchedBy = 'Hostname';
          } else if (shortName && hostByShortName.has(shortName)) {
            matchedHost = hostByShortName.get(shortName);
            matchedBy = 'Hostname (Short)';
          }
        }

        if (!matchedHost) continue;

        validNodeIds.add(node.id);
        matchedCount += 1;

        const hostId = String(matchedHost.hostid);
        const hostTriggers = triggersByHostId.get(hostId) || [];
        let maxPriority = 0;
        for (const t of hostTriggers) {
          if (t.priority > maxPriority) maxPriority = t.priority;
        }

        // Check interface availability errors (Zabbix available === "2" means unavailable)
        const unavailableIface = (matchedHost.interfaces || []).find(
          (ifc) => String(ifc.available) === '2' && ifc.error
        );
        const hostAvailable = unavailableIface
          ? '2'
          : String(matchedHost.available || '0');
        const interfaceError = unavailableIface ? String(unavailableIface.error) : '';

        const severity = maxPriority > 0 ? PRIORITY_META[maxPriority]?.key || 'warning' : 'ok';

        upsertStmt.run(
          node.id,
          hostId,
          String(matchedHost.name || matchedHost.host || ''),
          matchedBy,
          maxPriority,
          severity,
          hostTriggers.length,
          JSON.stringify(hostTriggers),
          hostAvailable,
          interfaceError,
          now
        );
      }

      // Remove stale rows for nodes no longer present or no longer matched
      const existing = db.prepare('SELECT nodeId FROM zabbix_node_status').all();
      for (const row of existing) {
        if (!validNodeIds.has(row.nodeId)) {
          db.prepare('DELETE FROM zabbix_node_status WHERE nodeId = ?').run(row.nodeId);
        }
      }
    });

    syncTx();

    lastSyncMeta = {
      lastSyncAt: now,
      lastError: '',
      zabbixVersion: String(version || ''),
      totalHosts: Array.isArray(zabbixHosts) ? zabbixHosts.length : 0,
      matchedNodes: matchedCount
    };
  } catch (err) {
    lastSyncMeta = {
      ...lastSyncMeta,
      lastError: err.message || 'Zabbix sync failed'
    };
  } finally {
    isSyncing = false;
  }

  return getZabbixSnapshot();
}

function getZabbixSnapshot() {
  const cfg = getZabbixConfig();
  const rows = db.prepare('SELECT * FROM zabbix_node_status').all();
  const nodesMap = new Map(
    db.prepare('SELECT id, name, siteId FROM nodes').all().map((n) => [n.id, n])
  );
  const sitesMap = new Map(
    db.prepare('SELECT id, name FROM sites').all().map((s) => [s.id, s.name])
  );

  const statuses = {};
  const activeProblems = [];
  let disasterHighCount = 0;
  let warningAvgCount = 0;

  for (const r of rows) {
    let triggers = [];
    try {
      triggers = JSON.parse(r.triggersJson || '[]');
    } catch {
      triggers = [];
    }

    const nodeMeta = nodesMap.get(r.nodeId);
    const siteName = nodeMeta ? sitesMap.get(nodeMeta.siteId) || '' : '';

    statuses[r.nodeId] = {
      nodeId: r.nodeId,
      zabbixHostId: r.zabbixHostId,
      zabbixHostName: r.zabbixHostName,
      matchedBy: r.matchedBy,
      maxPriority: r.maxPriority,
      severity: r.severity,
      severityLabel: PRIORITY_META[r.maxPriority]?.label || 'OK',
      triggerCount: r.triggerCount,
      triggers,
      hostAvailable: r.hostAvailable,
      interfaceError: r.interfaceError,
      updatedAt: r.updatedAt
    };

    for (const trig of triggers) {
      if (trig.priority >= 4) disasterHighCount += 1;
      else if (trig.priority >= 2) warningAvgCount += 1;

      activeProblems.push({
        ...trig,
        nodeId: r.nodeId,
        nodeName: nodeMeta?.name || r.zabbixHostName,
        siteId: nodeMeta?.siteId || '',
        siteName,
        zabbixHostName: r.zabbixHostName,
        matchedBy: r.matchedBy
      });
    }
  }

  activeProblems.sort((a, b) => b.priority - a.priority || b.lastchange - a.lastchange);

  return {
    configured: Boolean(cfg.url && (cfg.token || (cfg.username && cfg.password))),
    config: {
      url: cfg.url,
      authMode: cfg.authMode,
      hasToken: Boolean(cfg.token),
      maskedToken: cfg.token ? `${cfg.token.slice(0, 4)}••••••••${cfg.token.slice(-4)}` : '',
      username: cfg.username,
      hasPassword: Boolean(cfg.password),
      enabled: cfg.enabled,
      intervalSec: cfg.intervalSec,
      minSeverity: cfg.minSeverity,
      ignoreTlsErrors: cfg.ignoreTlsErrors
    },
    isSyncing,
    meta: lastSyncMeta,
    statuses,
    activeProblems,
    summary: {
      matchedHosts: rows.length,
      totalProblems: activeProblems.length,
      disasterHighCount,
      warningAvgCount
    }
  };
}

function restartZabbixLoop() {
  if (zabbixTimer) {
    clearInterval(zabbixTimer);
    zabbixTimer = null;
  }
  const cfg = getZabbixConfig();
  if (!cfg.enabled || !cfg.url) return;

  zabbixTimer = setInterval(() => {
    syncZabbixData();
  }, cfg.intervalSec * 1000);
}

function startZabbixMonitor() {
  restartZabbixLoop();
  const cfg = getZabbixConfig();
  if (cfg.enabled && cfg.url) {
    setTimeout(() => {
      syncZabbixData();
    }, 2500);
  }
}

module.exports = {
  getZabbixConfig,
  updateZabbixConfig,
  testZabbixConnection,
  syncZabbixData,
  getZabbixSnapshot,
  startZabbixMonitor,
  // 9.1.0: device panel
  zabbixRpcCall,
  normalizeZabbixApiUrl,
  extractNodeIps,
  PRIORITY_META
};
