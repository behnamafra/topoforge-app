const express = require('express');
const { db } = require('../db/database');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { syncLinkCableToNetbox, deleteLinkCableFromNetbox, createDeviceInNetbox, checkDeviceNameInNetbox } = require('../services/netbox.service');

const siteSync = require('../services/siteSync.service');
const customSites = require('../services/customSite.service');
const router = express.Router();

// Track last topology edit timestamp so Background Auto-Sync pauses during active editing.
// 9.0.2: only edits of the topology itself count. This router is mounted on /api before the modules,
// so it also saw every POST of the collector (job leases every second or two), the ping and Zabbix
// modules and Device Discovery: the pause never ended and the automatic sync never ran.
const TOPOLOGY_EDIT = /^\/(nodes|links|sites|zones|annotations)(\/|$)/;
router.use((req, res, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && TOPOLOGY_EDIT.test(req.path)) {
    global.__topoforgeLastAdminEditAt = Date.now();
  }
  next();
});

// netboxCableIds column is now created by db/database.js (ensureColumn)

// Lazy accessor to avoid load-order coupling with netbox.routes.js
const getNetboxRouter = () => {
  try {
    return require('./netbox.routes');
  } catch (_) {
    return null;
  }
};

// --- Sites ---
router.get('/sites', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM sites').all());
});

// 9.1.0: the device panel (all users)
router.get('/nodes/:id/details', requireAuth, (req, res) => {
  try {
    res.json(require('../services/nodeDetails.service').details(req.params.id));
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// 8.4.0: when each site's topology was last updated from NetBox (all users)
router.get('/sites/sync-status', requireAuth, (req, res) => {
  const { getNetboxConfig } = require('../services/settings.service');
  const cfg = getNetboxConfig();
  const auto = { enabled: cfg.autoSyncEnabled !== false && Boolean(cfg.url && cfg.token), intervalSec: cfg.syncIntervalSec || 10 };
  if (req.query.siteId) return res.json({ ...siteSync.getStatus(req.query.siteId), auto, at: Date.now() });
  res.json({ sites: siteSync.listStatus(), auto, at: Date.now() });
});

router.post('/sites', requireAuth, requireAdmin, (req, res) => {
  const { id, name, createdAt, netboxSiteSlug = '', netboxSiteId = null } = req.body;
  // 9.4.0: a custom site is never linked to a NetBox site
  const kind = req.body.kind === customSites.KIND ? customSites.KIND : '';
  db.prepare('INSERT INTO sites (id, name, createdAt, netboxSiteSlug, netboxSiteId, kind) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    name,
    createdAt,
    kind ? '' : netboxSiteSlug,
    kind ? null : netboxSiteId,
    kind
  );
  res.json({ success: true, site: db.prepare('SELECT * FROM sites WHERE id = ?').get(id) });
});

router.put('/sites/:id', requireAuth, requireAdmin, (req, res) => {
  const name = req.body.name?.trim();
  if (!name) return res.status(400).json({ error: 'Site name is required' });

  const result = db.prepare('UPDATE sites SET name = ? WHERE id = ?').run(name, req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Site not found' });

  res.json({ success: true });
});

router.delete('/sites/:id', requireAuth, requireAdmin, (req, res) => {
  const deletedLinkIds = [];
  const deletedNodeIds = [];

  const deleteSiteTx = db.transaction((siteId) => {
    const siteRow = db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId);
    // 9.4.0: a custom site holds copies of devices of other sites: deleting it touches nothing else
    const isCustom = siteRow?.kind === customSites.KIND;
    const siteNodes = db.prepare('SELECT * FROM nodes WHERE siteId = ?').all(siteId);
    const siteNodeIds = siteNodes.map((n) => n.id);
    const siteNodeNames = siteNodes.map((n) => (n.name || '').trim().toLowerCase()).filter(Boolean);
    const siteNbDeviceIds = siteNodes.map((n) => n.netboxDeviceId).filter(Boolean);

    // Find all remote_peer nodes in OTHER sites that point to this deleted site or any of its devices
    const otherPeers = isCustom ? [] : db.prepare("SELECT * FROM nodes WHERE siteId != ? AND type = 'remote_peer'").all(siteId);
    for (const peer of otherPeers) {
      const pointsToSite =
        (peer.remoteSiteId && peer.remoteSiteId === siteId) ||
        (siteRow?.netboxSiteSlug && peer.remoteSiteSlug && peer.remoteSiteSlug === siteRow.netboxSiteSlug) ||
        (siteRow?.name && peer.remoteSiteName && peer.remoteSiteName.trim().toLowerCase() === siteRow.name.trim().toLowerCase()) ||
        (peer.remoteNodeId && siteNodeIds.includes(peer.remoteNodeId)) ||
        (peer.netboxDeviceId && siteNbDeviceIds.includes(peer.netboxDeviceId)) ||
        (peer.name && siteNodeNames.includes(peer.name.trim().toLowerCase()));

      if (pointsToSite) {
        const peerLinks = db
          .prepare('SELECT id FROM links WHERE sourceId = ? OR targetId = ?')
          .all(peer.id, peer.id);
        peerLinks.forEach((l) => {
          if (!deletedLinkIds.includes(l.id)) deletedLinkIds.push(l.id);
        });
        db.prepare('DELETE FROM links WHERE sourceId = ? OR targetId = ?').run(peer.id, peer.id);
        db.prepare('DELETE FROM nodes WHERE id = ?').run(peer.id);
        if (!deletedNodeIds.includes(peer.id)) deletedNodeIds.push(peer.id);
      }
    }

    db.prepare('DELETE FROM links WHERE siteId = ?').run(siteId);
    db.prepare('DELETE FROM nodes WHERE siteId = ?').run(siteId);
    db.prepare('DELETE FROM zones WHERE siteId = ?').run(siteId);
    db.prepare('DELETE FROM annotations WHERE siteId = ?').run(siteId);
    db.prepare('DELETE FROM sites WHERE id = ?').run(siteId);
  });

  deleteSiteTx(req.params.id);
  try { siteSync.forget(req.params.id); } catch (_) { /* ignore */ }
  res.json({ success: true, deletedLinkIds, deletedNodeIds });
});

// --- 9.4.0: custom sites (devices from any NetBox site; nothing is written to NetBox) ---
const customRoute = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
};
router.get('/sites/:id/custom/search', requireAuth, requireAdmin, customRoute((req) => customSites.search(req.params.id, req.query.q)));
router.post('/sites/:id/custom/devices', requireAuth, requireAdmin, customRoute((req) => customSites.addDevices(req.params.id, req.body || {})));
router.get('/sites/:id/custom/nodes/:nodeId/connections', requireAuth, requireAdmin, customRoute((req) => customSites.connections(req.params.id, req.params.nodeId)));
router.post('/sites/:id/custom/nodes/:nodeId/connections', requireAuth, requireAdmin, customRoute((req) => customSites.addConnections(req.params.id, req.params.nodeId, req.body || {})));

// --- Nodes ---
router.get('/nodes', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM nodes').all());
});

router.post('/nodes', requireAuth, requireAdmin, async (req, res) => {
  const {
    id,
    siteId,
    type,
    name,
    description = '',
    url = '',
    x,
    y,
    netboxDeviceId = null,
    netboxStatus = '',
    netboxIp = '',
    netboxRack = '',
    netboxModel = '',
    remoteSiteId = '',
    remoteSiteName = '',
    remoteSiteSlug = '',
    remoteNodeId = '',
    remoteDeviceType = 'router',
    createInNetbox = null
  } = req.body;

  const cleanName = (name || '').trim();
  if (!cleanName) {
    return res.status(400).json({ error: 'Device name is required.' });
  }

  // Reject duplicate device names in the same site topology
  const existingLocal = db
    .prepare('SELECT id, name FROM nodes WHERE siteId = ? AND LOWER(TRIM(name)) = LOWER(?)')
    .get(siteId, cleanName);
  if (existingLocal) {
    return res.status(409).json({
      error: `A device named "${existingLocal.name}" already exists in this site topology.`
    });
  }

  let finalDescription = (description || '').trim();
  let finalUrl = (url || '').trim();
  let finalNbDeviceId = netboxDeviceId;
  let finalNbStatus = netboxStatus;
  let finalNbIp = netboxIp;
  let finalNbRack = netboxRack;
  let finalNbModel = netboxModel;
  let netboxSync = { status: 'skipped' };

  const inCustomSite = customSites.isCustomSite(siteId);
  if (inCustomSite && createInNetbox && createInNetbox.enabled) {
    return res.status(400).json({ error: 'A custom site never writes to NetBox. Use "Add from NetBox" for devices that are in NetBox.' });
  }
  if (createInNetbox && createInNetbox.enabled && type !== 'remote_peer') {
    try {
      const nbResult = await createDeviceInNetbox({
        name: cleanName,
        netboxSiteId: createInNetbox.netboxSiteId,
        roleId: createInNetbox.roleId,
        deviceTypeId: createInNetbox.deviceTypeId,
        status: createInNetbox.status || 'active',
        rackId: createInNetbox.rackId || null,
        position: createInNetbox.position ?? createInNetbox.rackPosition ?? null,
        face: createInNetbox.face || createInNetbox.rackFace || 'front',
        comments: finalDescription
      });

      const dev = nbResult.device;
      finalUrl = finalUrl || dev.url;
      finalDescription = finalDescription || dev.autoDescription;
      finalNbDeviceId = dev.netboxDeviceId;
      finalNbStatus = dev.netboxStatus;
      finalNbIp = dev.netboxIp;
      finalNbRack = dev.netboxRack;
      finalNbModel = dev.netboxModel;
      netboxSync = {
        status: 'created',
        deviceId: dev.netboxDeviceId
      };
    } catch (err) {
      return res.status(err.statusCode || 400).json({
        error: err.message || 'Failed to register device in NetBox.'
      });
    }
  } else if (type === 'remote_peer') {
    if (!finalNbDeviceId && remoteNodeId) {
      const targetDev = db.prepare('SELECT netboxDeviceId FROM nodes WHERE id = ?').get(remoteNodeId);
      if (targetDev?.netboxDeviceId) {
        finalNbDeviceId = targetDev.netboxDeviceId;
      }
    }
  } else if (type !== 'remote_peer') {
    // Also prevent adding a device whose hostname already exists in NetBox
    try {
      const nbCheck = await checkDeviceNameInNetbox(cleanName);
      if (nbCheck.exists) {
        const first = nbCheck.matches[0];
        return res.status(409).json({
          error: inCustomSite
            ? `Device "${cleanName}" is in NetBox (Site: ${first.siteName}). Use "Add from NetBox" to add it with its connections.`
            : `Device "${cleanName}" already exists in NetBox (Site: ${first.siteName}, ID #${first.id}).`
        });
      }
    } catch (_) {
      // Ignore if NetBox is unreachable when NetBox registration is unchecked
    }
  }

  db.prepare(`
    INSERT INTO nodes (
      id, siteId, type, name, description, url, x, y,
      netboxDeviceId, netboxStatus, netboxIp, netboxRack, netboxModel,
      remoteSiteId, remoteSiteName, remoteSiteSlug, remoteNodeId, remoteDeviceType
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, siteId, type, cleanName, finalDescription, finalUrl, x, y,
    finalNbDeviceId, finalNbStatus, finalNbIp, finalNbRack, finalNbModel,
    remoteSiteId, remoteSiteName, remoteSiteSlug, remoteNodeId, remoteDeviceType
  );

  // Created in TopoForge by a user -> protected from sync race & never auto-removed if it's a remote peer
  db.prepare("UPDATE nodes SET updatedAt = ?, origin = 'user' WHERE id = ?").run(Date.now(), id);

  const savedNode = db.prepare('SELECT * FROM nodes WHERE id = ?').get(id);
  res.json({ success: true, node: savedNode, netboxSync });
});

router.put('/nodes/:id', requireAuth, requireAdmin, (req, res) => {
  const {
    x,
    y,
    name,
    description,
    url,
    type,
    remoteSiteId,
    remoteSiteName,
    remoteSiteSlug,
    remoteNodeId,
    remoteDeviceType
  } = req.body;

  if (x !== undefined && y !== undefined) {
    db.prepare('UPDATE nodes SET x = ?, y = ? WHERE id = ?').run(x, y, req.params.id);
  } else if (remoteSiteName !== undefined || remoteSiteId !== undefined) {
    let resolvedRemoteNbId = req.body.netboxDeviceId ?? null;
    if (!resolvedRemoteNbId && remoteNodeId) {
      const targetDev = db.prepare('SELECT netboxDeviceId FROM nodes WHERE id = ?').get(remoteNodeId);
      if (targetDev?.netboxDeviceId) resolvedRemoteNbId = targetDev.netboxDeviceId;
    }
    db.prepare(`
      UPDATE nodes
      SET name = ?, description = ?, url = ?, remoteSiteId = ?, remoteSiteName = ?, remoteSiteSlug = ?, remoteNodeId = ?, remoteDeviceType = ?, netboxDeviceId = ?
      WHERE id = ?
    `).run(
      name,
      description,
      url,
      remoteSiteId || '',
      remoteSiteName || '',
      remoteSiteSlug || '',
      remoteNodeId || '',
      remoteDeviceType || 'router',
      resolvedRemoteNbId,
      req.params.id
    );
  } else {
    if (type) {
      db.prepare('UPDATE nodes SET name = ?, description = ?, url = ?, type = ? WHERE id = ?').run(
        name,
        description,
        url,
        type,
        req.params.id
      );
    } else {
      db.prepare('UPDATE nodes SET name = ?, description = ?, url = ? WHERE id = ?').run(
        name,
        description,
        url,
        req.params.id
      );
    }
  }
  db.prepare('UPDATE nodes SET updatedAt = ? WHERE id = ?').run(Date.now(), req.params.id);
  res.json({ success: true });
});

router.delete('/nodes/:id', requireAuth, requireAdmin, async (req, res) => {
  const deletedLinkIds = [];
  const deletedNodeIds = [req.params.id];
  const affectedSiteIds = new Set();

  let customDelete = false;
  const deleteNodeTx = db.transaction((nodeId) => {
    const targetNode = db.prepare('SELECT * FROM nodes WHERE id = ?').get(nodeId);
    // 9.4.0: in a custom site only this node and its links go; no peers elsewhere, no NetBox sync
    customDelete = Boolean(targetNode && customSites.isCustomSite(targetNode.siteId));
    if (targetNode && !customDelete) {
      affectedSiteIds.add(targetNode.siteId);
      if (targetNode.remoteSiteId) affectedSiteIds.add(targetNode.remoteSiteId);

      // Also remove mirrored remote_peer nodes in other sites pointing to this device
      const mirrorPeers = db
        .prepare("SELECT * FROM nodes WHERE siteId != ? AND type = 'remote_peer'")
        .all(targetNode.siteId);
      for (const peer of mirrorPeers) {
        const isMatch =
          peer.remoteNodeId === targetNode.id ||
          (targetNode.netboxDeviceId && Number(peer.netboxDeviceId) === Number(targetNode.netboxDeviceId)) ||
          (targetNode.name && peer.name && peer.name.trim().toLowerCase() === targetNode.name.trim().toLowerCase());
        if (isMatch) {
          affectedSiteIds.add(peer.siteId);
          const pLinks = db.prepare('SELECT id FROM links WHERE sourceId = ? OR targetId = ?').all(peer.id, peer.id);
          pLinks.forEach((l) => {
            if (!deletedLinkIds.includes(l.id)) deletedLinkIds.push(l.id);
          });
          db.prepare('DELETE FROM links WHERE sourceId = ? OR targetId = ?').run(peer.id, peer.id);
          db.prepare('DELETE FROM nodes WHERE id = ?').run(peer.id);
          if (!deletedNodeIds.includes(peer.id)) deletedNodeIds.push(peer.id);
        }
      }
    }

    const ownLinks = db.prepare('SELECT id FROM links WHERE sourceId = ? OR targetId = ?').all(nodeId, nodeId);
    ownLinks.forEach((l) => {
      if (!deletedLinkIds.includes(l.id)) deletedLinkIds.push(l.id);
    });
    db.prepare('DELETE FROM links WHERE sourceId = ? OR targetId = ?').run(nodeId, nodeId);
    db.prepare('DELETE FROM nodes WHERE id = ?').run(nodeId);
  });

  deleteNodeTx(req.params.id);

  const syncedSites = [];
  const netboxRouter = getNetboxRouter();
  if (!customDelete && netboxRouter && typeof netboxRouter.performSiteNetboxSync === 'function') {
    for (const sId of affectedSiteIds) {
      try {
        const syncRes = await netboxRouter.performSiteNetboxSync(sId, { trigger: 'manual', by: req.user?.username || '' });
        syncedSites.push(syncRes);
      } catch (_) {}
    }
  }

  res.json({ success: true, deletedLinkIds, deletedNodeIds, syncedSites });
});

// --- Links ---
router.get('/links', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM links').all());
});

router.post('/links', requireAuth, requireAdmin, async (req, res) => {
  let {
    id,
    siteId,
    sourceId,
    targetId,
    type = 'standard',
    sourcePort = '',
    targetPort = '',
    capacity = '',
    label = '',
    netboxCableId = null,
    lineStyle = 'straight',
    color = '',
    dashStyle = 'solid',
    usedBandwidth = '',
    sourceMemberPorts = '',
    targetMemberPorts = ''
  } = req.body;
  // 9.4.0: links drawn by hand in a custom site stay in TopoForge (dashed unless a style was chosen)
  const inCustomSite = customSites.isCustomSite(siteId);
  if (inCustomSite && !netboxCableId && dashStyle === 'solid' && !req.body.keepSolid) dashStyle = 'dashed';

  db.prepare(`
    INSERT INTO links (id, siteId, sourceId, targetId, type, sourcePort, targetPort, capacity, label, netboxCableId, lineStyle, color, dashStyle, usedBandwidth, sourceMemberPorts, targetMemberPorts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, siteId, sourceId, targetId, type, sourcePort, targetPort, capacity, label, netboxCableId, lineStyle, color, dashStyle, usedBandwidth, sourceMemberPorts, targetMemberPorts);
  db.prepare('UPDATE links SET updatedAt = ? WHERE id = ?').run(Date.now(), id);

  let finalCableId = netboxCableId;
  let netboxSync = { status: 'skipped' };

  try {
    const createdLink = db.prepare('SELECT * FROM links WHERE id = ?').get(id);
    netboxSync = inCustomSite ? { status: 'skipped', reason: 'custom_site' } : await syncLinkCableToNetbox(createdLink);
    if (netboxSync.cableId) {
      finalCableId = netboxSync.cableId;
      const allCableIdsStr = Array.isArray(netboxSync.cableIds) ? netboxSync.cableIds.join(',') : String(finalCableId);
      db.prepare('UPDATE links SET netboxCableId = ?, netboxCableIds = ?, updatedAt = ? WHERE id = ?').run(finalCableId, allCableIdsStr, Date.now(), id);
    }
  } catch (err) {
    netboxSync = { status: 'error', message: err.message };
  }

  res.json({ success: true, netboxCableId: finalCableId, netboxSync });
});

router.put('/links/:id', requireAuth, requireAdmin, async (req, res) => {
  const {
    type = 'standard',
    sourcePort = '',
    targetPort = '',
    capacity = '',
    label = '',
    lineStyle = 'straight',
    color = '',
    dashStyle = 'solid',
    usedBandwidth = '',
    sourceMemberPorts = '',
    targetMemberPorts = ''
  } = req.body;

  const updateResult = db.prepare(`
    UPDATE links SET type = ?, sourcePort = ?, targetPort = ?, capacity = ?, label = ?, lineStyle = ?, color = ?, dashStyle = ?, usedBandwidth = ?, sourceMemberPorts = ?, targetMemberPorts = ? WHERE id = ?
  `).run(type, sourcePort, targetPort, capacity, label, lineStyle, color, dashStyle, usedBandwidth, sourceMemberPorts, targetMemberPorts, req.params.id);

  // Never report success for an edit that touched nothing (e.g. stale link id)
  if (updateResult.changes === 0) {
    return res.status(404).json({ error: 'Link not found. It may have been changed by NetBox sync; reload and try again.' });
  }
  db.prepare('UPDATE links SET updatedAt = ?, missingSince = NULL WHERE id = ?').run(Date.now(), req.params.id);

  const updatedLink = db.prepare('SELECT * FROM links WHERE id = ?').get(req.params.id);
  let finalCableId = updatedLink?.netboxCableId || null;
  let netboxSync = { status: 'skipped' };

  if (updatedLink && customSites.isCustomSite(updatedLink.siteId)) {
    netboxSync = { status: 'skipped', reason: 'custom_site' };
  } else if (updatedLink) {
    try {
      netboxSync = await syncLinkCableToNetbox(updatedLink);
      if (netboxSync.cableId) {
        finalCableId = netboxSync.cableId;
        const allCableIdsStr = Array.isArray(netboxSync.cableIds) ? netboxSync.cableIds.join(',') : String(finalCableId);
        db.prepare('UPDATE links SET netboxCableId = ?, netboxCableIds = ?, updatedAt = ? WHERE id = ?').run(finalCableId, allCableIdsStr, Date.now(), req.params.id);
      }
    } catch (err) {
      netboxSync = { status: 'error', message: err.message };
    }
  }

  res.json({ success: true, netboxCableId: finalCableId, netboxSync });
});

router.delete('/links/:id', requireAuth, requireAdmin, async (req, res) => {
  const existingLink = db.prepare('SELECT * FROM links WHERE id = ?').get(req.params.id);
  db.prepare('DELETE FROM links WHERE id = ?').run(req.params.id);

  let netboxSync = { status: 'skipped' };
  if (existingLink && customSites.isCustomSite(existingLink.siteId)) {
    netboxSync = { status: 'skipped', reason: 'custom_site' };
  } else if (existingLink?.netboxCableId || existingLink?.netboxCableIds || existingLink?.type === 'port-channel') {
    try {
      netboxSync = await deleteLinkCableFromNetbox(existingLink);
    } catch (err) {
      netboxSync = { status: 'error', message: err.message };
    }
  }

  res.json({ success: true, netboxSync });
});

// --- Zones (Boundary Boxes) ---
router.get('/zones', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM zones').all());
});

router.post('/zones', requireAuth, requireAdmin, (req, res) => {
  const { id, siteId, title, color = 'blue', borderStyle = 'dashed', x, y, width, height } = req.body;
  db.prepare(`
    INSERT INTO zones (id, siteId, title, color, borderStyle, x, y, width, height)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, siteId, title, color, borderStyle, x, y, width, height);
  res.json({ success: true });
});

router.put('/zones/:id', requireAuth, requireAdmin, (req, res) => {
  const { x, y, width, height, title, color, borderStyle } = req.body;
  if (x !== undefined && y !== undefined && width !== undefined && height !== undefined) {
    db.prepare('UPDATE zones SET x = ?, y = ?, width = ?, height = ? WHERE id = ?').run(x, y, width, height, req.params.id);
  } else {
    db.prepare('UPDATE zones SET title = ?, color = ?, borderStyle = ? WHERE id = ?').run(title, color, borderStyle, req.params.id);
  }
  res.json({ success: true });
});

router.delete('/zones/:id', requireAuth, requireAdmin, (req, res) => {
  db.prepare('DELETE FROM zones WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});


// --- Text Annotations ---
router.get('/annotations', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM annotations').all());
});

router.post('/annotations', requireAuth, requireAdmin, (req, res) => {
  const {
    id,
    siteId,
    text = 'Routing / VLAN Note',
    color = 'amber',
    fontSize = 13,
    borderStyle = 'solid',
    x,
    y,
    width = 220,
    height = 90
  } = req.body;

  db.prepare(`
    INSERT INTO annotations (id, siteId, text, color, fontSize, borderStyle, x, y, width, height)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, siteId, text, color, Number(fontSize) || 13, borderStyle, x, y, width, height);

  res.json({ success: true });
});

router.put('/annotations/:id', requireAuth, requireAdmin, (req, res) => {
  const { x, y, width, height, text, color, fontSize, borderStyle } = req.body;
  if (x !== undefined && y !== undefined && width !== undefined && height !== undefined) {
    db.prepare('UPDATE annotations SET x = ?, y = ?, width = ?, height = ? WHERE id = ?').run(
      x,
      y,
      width,
      height,
      req.params.id
    );
  } else {
    db.prepare(
      'UPDATE annotations SET text = ?, color = ?, fontSize = ?, borderStyle = ? WHERE id = ?'
    ).run(
      text ?? '',
      color || 'amber',
      Number(fontSize) || 13,
      borderStyle || 'solid',
      req.params.id
    );
  }
  res.json({ success: true });
});

router.delete('/annotations/:id', requireAuth, requireAdmin, (req, res) => {
  db.prepare('DELETE FROM annotations WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

// --- Multi-Site Overview Layout Persistence ---
router.get('/overview-layout', requireAuth, (req, res) => {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'multisite_overview_layout'").get();
  if (!row || !row.value) {
    return res.json({ positions: {}, zoom: 1 });
  }
  try {
    const parsed = JSON.parse(row.value);
    res.json({
      positions: parsed && typeof parsed.positions === 'object' ? parsed.positions : {},
      zoom: typeof parsed.zoom === 'number' ? parsed.zoom : 1
    });
  } catch {
    res.json({ positions: {}, zoom: 1 });
  }
});

router.put('/overview-layout', requireAuth, requireAdmin, (req, res) => {
  const positions = req.body && typeof req.body.positions === 'object' ? req.body.positions : {};
  const zoom = typeof req.body?.zoom === 'number' ? req.body.zoom : 1;
  db.prepare(`
    INSERT INTO settings (key, value) VALUES ('multisite_overview_layout', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(JSON.stringify({ positions, zoom, updatedAt: Date.now() }));
  res.json({ success: true });
});

// --- Network Map (all sites with their devices): positions of the site boxes ---
router.get('/global-map-layout', requireAuth, (req, res) => {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'global_map_layout'").get();
  try {
    const parsed = row && row.value ? JSON.parse(row.value) : {};
    res.json({ positions: parsed && typeof parsed.positions === 'object' ? parsed.positions : {} });
  } catch {
    res.json({ positions: {} });
  }
});

router.put('/global-map-layout', requireAuth, requireAdmin, (req, res) => {
  const input = req.body && typeof req.body.positions === 'object' && req.body.positions ? req.body.positions : {};
  const positions = {};
  for (const [id, p] of Object.entries(input).slice(0, 2000)) {
    if (p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y))) {
      positions[String(id).slice(0, 200)] = { x: Math.round(Number(p.x)), y: Math.round(Number(p.y)) };
    }
  }
  db.prepare(`
    INSERT INTO settings (key, value) VALUES ('global_map_layout', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(JSON.stringify({ positions, updatedAt: Date.now() }));
  res.json({ success: true });
});

module.exports = router;