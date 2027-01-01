const crypto = require('crypto');
const { db } = require('../db/database');

function normalizeIp(rawIp) {
  if (!rawIp) return '';
  const first = String(rawIp).split(',')[0].trim();
  return first.startsWith('::ffff:') ? first.slice(7) : first;
}

function getClientIp(req) {
  return normalizeIp(
    req.headers['x-forwarded-for'] ||
      req.headers['x-real-ip'] ||
      req.ip ||
      req.socket?.remoteAddress ||
      ''
  );
}

function recordAuditLog({
  username = 'system',
  userRole = '',
  ipAddress = '',
  category = 'system',
  action = 'INFO',
  targetName = '',
  siteName = '',
  details = ''
}) {
  try {
    db.prepare(
      `INSERT INTO audit_logs
       (id, createdAt, username, userRole, ipAddress, category, action, targetName, siteName, details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      crypto.randomUUID(),
      Date.now(),
      String(username || 'system'),
      String(userRole || ''),
      normalizeIp(ipAddress),
      String(category || 'system'),
      String(action || 'INFO'),
      String(targetName || ''),
      String(siteName || ''),
      String(details || '')
    );
  } catch (err) {
    console.error('[AuditLog] Failed to write entry:', err.message);
  }
}

function lookupSiteName(siteId) {
  if (!siteId) return '';
  try {
    const row = db.prepare('SELECT name FROM sites WHERE id = ?').get(siteId);
    return row?.name || '';
  } catch {
    return '';
  }
}

function lookupNodeName(nodeId) {
  if (!nodeId) return '';
  try {
    const row = db.prepare('SELECT name FROM nodes WHERE id = ?').get(nodeId);
    return row?.name || nodeId;
  } catch {
    return nodeId;
  }
}

function capturePreState(method, pathname, body) {
  const parts = pathname.replace(/^\/api\//, '').split('/').filter(Boolean);
  const resource = parts[0] || '';
  const entityId = parts[1] || '';

  try {
    if (resource === 'sites' && entityId && entityId !== 'import-json') {
      const site = db.prepare('SELECT name FROM sites WHERE id = ?').get(entityId);
      return { siteName: site?.name || '', targetName: site?.name || entityId };
    }

    if (resource === 'nodes' && entityId && entityId !== 'batch') {
      const node = db
        .prepare('SELECT name, type, siteId FROM nodes WHERE id = ?')
        .get(entityId);
      if (node) {
        return {
          targetName: node.name || entityId,
          siteName: lookupSiteName(node.siteId),
          oldType: node.type
        };
      }
    }

    if (resource === 'links' && entityId) {
      const link = db
        .prepare('SELECT siteId, sourceId, targetId, type FROM links WHERE id = ?')
        .get(entityId);
      if (link) {
        const src = lookupNodeName(link.sourceId);
        const dst = lookupNodeName(link.targetId);
        return {
          targetName: `${src} ↔ ${dst}`,
          siteName: lookupSiteName(link.siteId)
        };
      }
    }

    if (resource === 'zones' && entityId) {
      const zone = db
        .prepare('SELECT title, siteId FROM zones WHERE id = ?')
        .get(entityId);
      if (zone) {
        return {
          targetName: zone.title || 'Zone',
          siteName: lookupSiteName(zone.siteId)
        };
      }
    }

    if (resource === 'annotations' && entityId) {
      const note = db
        .prepare('SELECT text, siteId FROM annotations WHERE id = ?')
        .get(entityId);
      if (note) {
        const preview = String(note.text || 'Note').slice(0, 40);
        return {
          targetName: preview,
          siteName: lookupSiteName(note.siteId)
        };
      }
    }

    if (resource === 'users' && entityId) {
      const user = db.prepare('SELECT username, role FROM users WHERE id = ?').get(entityId);
      if (user) {
        return { targetName: user.username, oldRole: user.role };
      }
    }
  } catch (_) {}

  return {
    siteName: body?.siteId ? lookupSiteName(body.siteId) : body?.siteName || ''
  };
}

function buildAuditEvent(req, res, preState) {
  const method = req.method.toUpperCase();
  const pathname = req.originalUrl.split('?')[0];
  if (pathname.startsWith('/api/audit-logs')) return null;

  const parts = pathname.replace(/^\/api\//, '').split('/').filter(Boolean);
  const resource = parts[0] || '';
  const subPath = parts[1] || '';
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  // Authentication events
  if (resource === 'auth' && subPath === 'activity') return null; // heartbeat, not an event
  if (resource === 'auth' && subPath === 'logout') {
    if (res.statusCode >= 400) return null;
    const idle = body.reason === 'idle';
    return {
      category: 'auth',
      action: idle ? 'SESSION_IDLE' : 'LOGOUT',
      targetName: req.user?.username || '',
      details: idle ? 'Signed out after inactivity' : 'Signed out'
    };
  }
  if (resource === 'auth' && subPath === 'session-settings') {
    if (res.statusCode >= 400) return null;
    const m = Number(body.idleMinutes);
    return {
      category: 'settings',
      action: 'UPDATE',
      targetName: 'Session timeout',
      details: m === 0 ? 'Sign-out after inactivity turned off' : `Sign-out after inactivity set to ${m} min`
    };
  }
  if (resource === 'auth' && subPath === 'login') {
    const attemptedUser = String(body.username || 'unknown').trim();
    if (res.statusCode < 400) {
      return {
        username: attemptedUser,
        userRole: 'authenticated',
        category: 'auth',
        action: 'LOGIN',
        targetName: attemptedUser,
        details: `Successful sign-in for ${attemptedUser}`
      };
    }
    if (res.statusCode === 401) {
      return {
        username: attemptedUser,
        userRole: 'anonymous',
        category: 'auth',
        action: 'LOGIN_FAILED',
        targetName: attemptedUser,
        details: `Failed sign-in attempt for ${attemptedUser}`
      };
    }
    return null;
  }

  if (res.statusCode >= 400) return null;

  const actionMap = {
    POST: 'CREATE',
    PUT: 'UPDATE',
    PATCH: 'UPDATE',
    DELETE: 'DELETE'
  };
  const action = actionMap[method] || method;
  const siteName = preState.siteName || lookupSiteName(body.siteId) || '';

  // Sites
  if (resource === 'sites') {
    if (subPath === 'import-json') {
      const importedName = body.site?.name || body.name || 'Imported Site';
      return {
        category: 'site',
        action: 'IMPORT',
        targetName: importedName,
        siteName: importedName,
        details: `Imported site topology from JSON (${importedName})`
      };
    }
    const name = body.name || preState.targetName || subPath || 'Site';
    return {
      category: 'site',
      action,
      targetName: name,
      siteName: name,
      details:
        action === 'CREATE'
          ? `Created site "${name}"`
          : action === 'UPDATE'
          ? `Updated site "${preState.targetName || name}" → "${name}"`
          : `Deleted site "${name}"`
    };
  }

  // Devices / Nodes
  if (resource === 'nodes') {
    if (subPath === 'batch' || Array.isArray(body.updates) || Array.isArray(body.nodes)) {
      const count = body.updates?.length || body.nodes?.length || 'multiple';
      return {
        category: 'node',
        action: 'LAYOUT_UPDATE',
        targetName: `${count} devices`,
        siteName,
        details: `Updated positions for ${count} devices on canvas`
      };
    }
    const name = body.name || preState.targetName || subPath || 'Device';
    const bodyKeys = Object.keys(body);
    const isMoveOnly =
      action === 'UPDATE' &&
      bodyKeys.length > 0 &&
      bodyKeys.every((k) => k === 'x' || k === 'y');

    return {
      category: 'node',
      action: isMoveOnly ? 'MOVE' : action,
      targetName: name,
      siteName,
      details:
        action === 'CREATE'
          ? `Added ${body.type || 'device'} "${name}"`
          : isMoveOnly
          ? `Moved "${name}" to (${Math.round(body.x)}, ${Math.round(body.y)})`
          : action === 'UPDATE'
          ? `Updated device "${name}"`
          : `Deleted device "${name}"`
    };
  }

  // Links
  if (resource === 'links') {
    const pair =
      preState.targetName ||
      (body.sourceId && body.targetId
        ? `${lookupNodeName(body.sourceId)} ↔ ${lookupNodeName(body.targetId)}`
        : subPath || 'Link');
    return {
      category: 'link',
      action,
      targetName: pair,
      siteName,
      details:
        action === 'CREATE'
          ? `Connected link ${pair}${body.type === 'port-channel' ? ' (Port-Channel)' : ''}`
          : action === 'UPDATE'
          ? `Updated link ${pair}`
          : `Removed link ${pair}`
    };
  }

  // Boundary Zones
  if (resource === 'zones') {
    const title = body.title || preState.targetName || 'Zone';
    return {
      category: 'zone',
      action,
      targetName: title,
      siteName,
      details:
        action === 'CREATE'
          ? `Created boundary zone "${title}"`
          : action === 'UPDATE'
          ? `Updated boundary zone "${title}"`
          : `Deleted boundary zone "${title}"`
    };
  }

  // Text Annotations
  if (resource === 'annotations') {
    const label = String(body.text || preState.targetName || 'Note').slice(0, 40);
    return {
      category: 'annotation',
      action,
      targetName: label,
      siteName,
      details:
        action === 'CREATE'
          ? `Added text note "${label}"`
          : action === 'UPDATE'
          ? `Updated text note "${label}"`
          : `Deleted text note "${label}"`
    };
  }

  // Zabbix Integration
  if (resource === 'zabbix') {
    if (subPath === 'test') return null;
    return {
      category: 'system',
      action: subPath === 'config' ? 'ZABBIX_CONFIG' : 'ZABBIX_SYNC',
      targetName: 'Zabbix Server',
      details:
        subPath === 'config'
          ? 'Updated Zabbix JSON-RPC integration settings'
          : 'Synchronized hosts and active triggers from Zabbix'
    };
  }

  // Web-SSH security settings (tickets are not logged; sessions are logged by the terminal bridge)
  if (resource === 'webssh') {
    if (subPath === 'ticket') return null;
    if (subPath === 'known-hosts') {
      const target = `${parts[2] || ''}:${parts[3] || ''}`;
      return {
        category: 'ssh',
        action: 'HOSTKEY_RESET',
        targetName: target,
        details: `Removed trusted SSH host key for ${target}`
      };
    }
    return {
      category: 'ssh',
      action: 'CONFIG',
      targetName: 'Web-SSH',
      details: 'Updated Web-SSH security settings'
    };
  }

  // Device discovery (names only - credential secrets are never logged)
  if (resource === 'internal') return null;
  // 9.7.0 configuration archive (downloads are logged by the route itself)
  if (resource === 'configs') {
    if (res.statusCode >= 400 || subPath !== 'backup') return null;
    const scope = body.nodeId ? `device ${body.nodeId}` : body.siteId ? `site ${body.siteId}` : `${(body.targetIds || []).length} device(s)`;
    return { category: 'discovery', action: 'CONFIG_BACKUP', targetName: scope, details: `Configuration backup started (${scope})` };
  }
  if (resource === 'discovery') {
    const what = subPath || 'discovery';
    if (subPath === 'policies') {
      return { category: 'discovery', action: 'CONFIG', targetName: 'discovery policies', details: `Discovery policies updated${body.writeEnabled !== undefined ? ` (writing to NetBox ${body.writeEnabled ? 'ON' : 'OFF'})` : ''}` };
    }
    if (subPath === 'changesets') {
      const step = parts[3] || 'create';
      const action = { create: 'CHANGESET_CREATE', decide: 'CHANGESET_REVIEW', apply: 'CHANGESET_APPLY', discard: 'CHANGESET_DISCARD' }[step] || 'CHANGESET';
      const detail = step === 'decide' ? `${body.decision || ''} ${Array.isArray(body.ids) ? body.ids.length : 0} change(s)` : step;
      return { category: 'discovery', action, targetName: parts[2] || 'change set', details: `Discovery change set: ${detail}` };
    }
    if (subPath === 'runs') {
      const cancel = parts[3] === 'cancel';
      const scope = body.scope || (cancel ? 'run' : 'inventory');
      return {
        category: 'discovery',
        action: cancel ? 'RUN_CANCEL' : 'INVENTORY_RUN',
        targetName: cancel ? parts[2] || 'run' : scope,
        details: cancel ? `Discovery inventory run ${parts[2] || ''} cancelled` : `Discovery inventory run started (scope: ${scope})`
      };
    }
    const target = body.name || preState.targetName || what;
    return {
      category: 'discovery',
      action: parts[3] === 'probe' ? 'PROBE' : parts[2] === 'import-site' ? 'IMPORT' : action,
      targetName: target,
      details: `Discovery ${what}: ${action.toLowerCase()} ${target}`.trim()
    };
  }

  // NetBox Integration
  if (resource === 'netbox') {
    const target = body.siteName || body.siteSlug || subPath || 'NetBox';
    return {
      category: 'netbox',
      action: subPath.toUpperCase() || 'SYNC',
      targetName: target,
      siteName: body.siteName || siteName,
      details: `NetBox operation (${subPath || method}) on ${target}`
    };
  }

  // User Management
  if (resource === 'users') {
    const targetUser = body.username || preState.targetName || subPath || 'user';
    return {
      category: 'user',
      action,
      targetName: targetUser,
      details:
        action === 'CREATE'
          ? `Created user "${targetUser}" (role: ${body.role || 'viewer'})`
          : action === 'UPDATE'
          ? `Updated user "${targetUser}"`
          : `Deleted user "${targetUser}"`
    };
  }

  return null;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function auditMiddleware(req, res, next) {
  const method = (req.method || '').toUpperCase();
  if (!MUTATING_METHODS.has(method)) {
    return next();
  }

  const pathname = req.originalUrl.split('?')[0];
  const preState = capturePreState(method, pathname, req.body);
  const ipAddress = getClientIp(req);

  res.on('finish', () => {
    const event = buildAuditEvent(req, res, preState);
    if (!event) return;

    recordAuditLog({
      username: req.user?.username || event.username || 'system',
      userRole: req.user?.role || event.userRole || '',
      ipAddress,
      category: event.category,
      action: event.action,
      targetName: event.targetName,
      siteName: event.siteName,
      details: event.details
    });
  });

  next();
}

module.exports = {
  recordAuditLog,
  auditMiddleware,
  normalizeIp
};
