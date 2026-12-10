const express = require('express');
const crypto = require('crypto');
const { db } = require('../db/database');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { getNetboxConfig, setSetting } = require('../services/settings.service');
const { netboxRequest, netboxFetchAll, buildTopologyFromNetbox, fetchNetboxDeviceMetadata, clearNetboxMetadataCache, checkDeviceNameInNetbox } = require('../services/netbox.service');

const router = express.Router();

// All NetBox management endpoints require Admin privileges
router.use(requireAuth, requireAdmin);

// GET /api/netbox/config
router.get('/config', (req, res) => {
  const { url, token, autoSyncEnabled, syncIntervalSec } = getNetboxConfig();
  res.json({
    url,
    hasToken: Boolean(token),
    maskedToken: token ? `${token.slice(0, 4)}••••••••${token.slice(-4)}` : '',
    autoSyncEnabled,
    syncIntervalSec
  });
});

// POST /api/netbox/config
router.post('/config', (req, res) => {
  const url = (req.body.url || '').trim().replace(/\/+$/, '');
  const token = (req.body.token || '').trim();

  setSetting('netbox_url', url);
  if (token) {
    setSetting('netbox_token', token);
  }
  if (req.body.autoSyncEnabled !== undefined) {
    setSetting('netbox_auto_sync_enabled', req.body.autoSyncEnabled ? '1' : '0');
  }
  if (req.body.syncIntervalSec !== undefined) {
    const sec = Math.min(3600, Math.max(5, Number(req.body.syncIntervalSec) || 10));
    setSetting('netbox_sync_interval_sec', String(sec));
  }

  clearNetboxMetadataCache();
  if (typeof restartNetboxAutoSyncLoop === 'function') {
    restartNetboxAutoSyncLoop();
  }
  const saved = getNetboxConfig();
  res.json({
    success: true,
    url: saved.url,
    hasToken: Boolean(saved.token),
    maskedToken: saved.token ? `${saved.token.slice(0, 4)}••••••••${saved.token.slice(-4)}` : '',
    autoSyncEnabled: saved.autoSyncEnabled,
    syncIntervalSec: saved.syncIntervalSec
  });
});

// POST /api/netbox/test
router.post('/test', async (req, res) => {
  try {
    const current = getNetboxConfig();
    const testUrl = (req.body.url || current.url || '').trim().replace(/\/+$/, '');
    const testToken = (req.body.token || current.token || '').trim();

    const data = await netboxRequest('/dcim/sites/?limit=1', { url: testUrl, token: testToken });
    res.json({
      success: true,
      siteCount: data.count ?? (Array.isArray(data.results) ? data.results.length : 0)
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// GET /api/netbox/devices/:deviceId/interfaces
router.get('/devices/:deviceId/interfaces', async (req, res) => {
  try {
    const deviceId = parseInt(req.params.deviceId, 10);
    if (!Number.isFinite(deviceId) || deviceId <= 0) {
      return res.status(400).json({ error: 'Invalid NetBox device ID' });
    }

    const rawInterfaces = await netboxFetchAll(`/dcim/interfaces/?device_id=${deviceId}`);

    const formatSpeed = (iface) => {
      if (typeof iface.speed === 'number' && iface.speed > 0) {
        if (iface.speed >= 1000000) return `${Math.round(iface.speed / 1000000)}G`;
        if (iface.speed >= 1000) return `${Math.round(iface.speed / 1000)}M`;
      }
      const tv = (iface.type?.value || '').toLowerCase();
      if (tv.includes('100gbase')) return '100G';
      if (tv.includes('40gbase')) return '40G';
      if (tv.includes('25gbase')) return '25G';
      if (tv.includes('10gbase')) return '10G';
      if (tv.includes('1000base')) return '1G';
      if (tv.includes('100base')) return '100M';
      return '';
    };

    const interfaces = rawInterfaces
      .map((iface) => {
        let connectedTo = '';
        if (Array.isArray(iface.connected_endpoints) && iface.connected_endpoints.length > 0) {
          const ep = iface.connected_endpoints[0];
          const devPrefix = ep.device?.name ? `${ep.device.name}:` : '';
          connectedTo = `${devPrefix}${ep.name || ''}`;
        }

        return {
          id: iface.id,
          name: iface.name,
          label: iface.label || '',
          description: iface.description || '',
          enabled: iface.enabled !== false,
          mgmtOnly: Boolean(iface.mgmt_only),
          isLag: iface.type?.value === 'lag',
          typeLabel: iface.type?.label || '',
          speedLabel: formatSpeed(iface),
          hasCable: Boolean(iface.cable),
          connectedTo
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

    res.json({ interfaces });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to load NetBox interfaces' });
  }
});

// GET /api/netbox/metadata
router.get('/metadata', async (req, res) => {
  try {
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const metadata = await fetchNetboxDeviceMetadata(forceRefresh);
    res.json(metadata);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to load NetBox metadata' });
  }
});

// GET /api/netbox/check-device-name?name=...&site_id=...
router.get('/check-device-name', async (req, res) => {
  try {
    const name = (req.query.name || '').trim();
    const siteId = req.query.site_id ? Number(req.query.site_id) : null;
    const result = await checkDeviceNameInNetbox(name, siteId);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to validate device name in NetBox' });
  }
});

// GET /api/netbox/sites
router.get('/sites', async (req, res) => {
  try {
    const nbSites = await netboxFetchAll('/dcim/sites/');
    const formatted = nbSites.map(s => ({
      id: s.id,
      name: s.name,
      slug: s.slug,
      description: s.description || '',
      deviceCount: s.device_count ?? 0,
      status: s.status?.value || 'active'
    }));
    res.json(formatted);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// POST /api/netbox/import-site
router.post('/import-site', async (req, res) => {
  try {
    const { netboxSiteId, netboxSiteName, netboxSiteSlug } = req.body;
    if (!netboxSiteId) return res.status(400).json({ error: 'netboxSiteId is required' });

    const { url: baseUrl } = getNetboxConfig();
    const { extractedNodes, extractedLinks } = await buildTopologyFromNetbox(netboxSiteId, baseUrl);

    const newSiteId = crypto.randomUUID();
    const newSite = {
      id: newSiteId,
      name: netboxSiteName || `NetBox Site ${netboxSiteId}`,
      createdAt: Date.now(),
      netboxSiteSlug: netboxSiteSlug || '',
      netboxSiteId: Number(netboxSiteId)
    };

    const nbDevToNodeId = {};
    const createdNodes = extractedNodes.map(n => {
      const nodeId = crypto.randomUUID();
      nbDevToNodeId[n.nbDeviceId] = nodeId;
      return {
        id: nodeId,
        siteId: newSiteId,
        type: n.type,
        name: n.name,
        description: n.description,
        url: n.url,
        x: n.x,
        y: n.y,
        netboxDeviceId: n.nbDeviceId,
        netboxStatus: n.netboxStatus,
        netboxIp: n.netboxIp,
        netboxRack: n.netboxRack,
        netboxModel: n.netboxModel,
        remoteSiteId: n.remoteSiteId || '',
        remoteSiteName: n.remoteSiteName || '',
        remoteSiteSlug: n.remoteSiteSlug || '',
        remoteNodeId: n.remoteNodeId || '',
        remoteDeviceType: n.remoteDeviceType || 'router'
      };
    });

    const createdLinks = extractedLinks
      .filter(l => nbDevToNodeId[l.sourceNbDeviceId] && nbDevToNodeId[l.targetNbDeviceId])
      .map(l => ({
        id: crypto.randomUUID(),
        siteId: newSiteId,
        sourceId: nbDevToNodeId[l.sourceNbDeviceId],
        targetId: nbDevToNodeId[l.targetNbDeviceId],
        type: l.type,
        sourcePort: l.sourcePort,
        targetPort: l.targetPort,
        capacity: l.capacity,
        label: l.label,
        netboxCableId: l.netboxCableId
      }));

    const insertTx = db.transaction(() => {
      db.prepare('INSERT INTO sites (id, name, createdAt, netboxSiteSlug, netboxSiteId) VALUES (?, ?, ?, ?, ?)').run(
        newSite.id,
        newSite.name,
        newSite.createdAt,
        newSite.netboxSiteSlug,
        newSite.netboxSiteId
      );

      const insertNodeStmt = db.prepare(`
        INSERT INTO nodes (
          id, siteId, type, name, description, url, x, y,
          netboxDeviceId, netboxStatus, netboxIp, netboxRack, netboxModel,
          remoteSiteId, remoteSiteName, remoteSiteSlug, remoteNodeId, remoteDeviceType
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      createdNodes.forEach(n => {
        insertNodeStmt.run(
          n.id, n.siteId, n.type, n.name, n.description, n.url, n.x, n.y,
          n.netboxDeviceId, n.netboxStatus, n.netboxIp, n.netboxRack, n.netboxModel,
          n.remoteSiteId, n.remoteSiteName, n.remoteSiteSlug, n.remoteNodeId, n.remoteDeviceType
        );
      });

      // Back-link any existing remote_peer nodes in other sites that point to this newly imported site/devices
      createdNodes.forEach(n => {
        if (n.type !== 'remote_peer' && n.netboxDeviceId) {
          db.prepare(`
            UPDATE nodes
            SET remoteSiteId = ?, remoteSiteName = ?, remoteNodeId = ?
            WHERE type = 'remote_peer' AND netboxDeviceId = ?
          `).run(newSite.id, newSite.name, n.id, n.netboxDeviceId);
        }
      });

      const insertLinkStmt = db.prepare(`
        INSERT INTO links (id, siteId, sourceId, targetId, type, sourcePort, targetPort, capacity, label, netboxCableId)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      createdLinks.forEach(l => {
        insertLinkStmt.run(
          l.id, l.siteId, l.sourceId, l.targetId, l.type,
          l.sourcePort, l.targetPort, l.capacity, l.label, l.netboxCableId
        );
      });
    });

    insertTx();
    res.json({ success: true, site: newSite, nodes: createdNodes, links: createdLinks });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Reusable helper to synchronize a single TopoForge site with NetBox
async function performSiteNetboxSync(siteId) {
  const site = db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId);
  if (!site) {
    const err = new Error('Site not found');
    err.statusCode = 404;
    throw err;
  }

    let nbSiteId = site.netboxSiteId;
    if (!nbSiteId && site.netboxSiteSlug) {
      const matchingSites = await netboxFetchAll(`/dcim/sites/?slug=${encodeURIComponent(site.netboxSiteSlug)}`);
      if (matchingSites.length > 0) {
        nbSiteId = matchingSites[0].id;
        db.prepare('UPDATE sites SET netboxSiteId = ? WHERE id = ?').run(nbSiteId, site.id);
      }
    }

    if (!nbSiteId) {
      const err = new Error('This site is not linked to a NetBox site.');
      err.statusCode = 400;
      throw err;
    }

    const { url: baseUrl } = getNetboxConfig();
    const { extractedNodes, extractedLinks } = await buildTopologyFromNetbox(nbSiteId, baseUrl);

    const existingNodes = db.prepare('SELECT * FROM nodes WHERE siteId = ?').all(site.id);
    const existingByNbId = new Map();
    existingNodes.forEach(n => {
      if (n.netboxDeviceId) existingByNbId.set(Number(n.netboxDeviceId), n);
    });

    const nbDevToNodeId = {};
    const finalSiteNodes = [];
    let newNodeOffsetIndex = 0;

    const syncTx = db.transaction(() => {
      extractedNodes.forEach(nbNode => {
        const existing = existingByNbId.get(Number(nbNode.nbDeviceId));
        if (existing) {
          db.prepare(`
            UPDATE nodes
            SET name = ?, description = ?, url = ?, netboxStatus = ?, netboxIp = ?, netboxRack = ?, netboxModel = ?
            WHERE id = ?
          `).run(
            nbNode.name,
            nbNode.description,
            nbNode.url,
            nbNode.netboxStatus,
            nbNode.netboxIp,
            nbNode.netboxRack,
            nbNode.netboxModel,
            existing.id
          );
          nbDevToNodeId[nbNode.nbDeviceId] = existing.id;
          finalSiteNodes.push({
            ...existing,
            name: nbNode.name,
            description: nbNode.description,
            url: nbNode.url,
            netboxStatus: nbNode.netboxStatus,
            netboxIp: nbNode.netboxIp,
            netboxRack: nbNode.netboxRack,
            netboxModel: nbNode.netboxModel
          });
        } else {
          const newId = crypto.randomUUID();
          const newX = 120 + (newNodeOffsetIndex % 5) * 150;
          const newY = 620 + Math.floor(newNodeOffsetIndex / 5) * 120;
          newNodeOffsetIndex += 1;

          const created = {
            id: newId,
            siteId: site.id,
            type: nbNode.type,
            name: nbNode.name,
            description: nbNode.description,
            url: nbNode.url,
            x: newX,
            y: newY,
            netboxDeviceId: nbNode.nbDeviceId,
            netboxStatus: nbNode.netboxStatus,
            netboxIp: nbNode.netboxIp,
            netboxRack: nbNode.netboxRack,
            netboxModel: nbNode.netboxModel,
            remoteSiteId: nbNode.remoteSiteId || '',
            remoteSiteName: nbNode.remoteSiteName || '',
            remoteSiteSlug: nbNode.remoteSiteSlug || '',
            remoteNodeId: nbNode.remoteNodeId || '',
            remoteDeviceType: nbNode.remoteDeviceType || 'router'
          };

          db.prepare(`
            INSERT INTO nodes (
              id, siteId, type, name, description, url, x, y,
              netboxDeviceId, netboxStatus, netboxIp, netboxRack, netboxModel,
              remoteSiteId, remoteSiteName, remoteSiteSlug, remoteNodeId, remoteDeviceType
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            created.id, created.siteId, created.type, created.name, created.description, created.url, created.x, created.y,
            created.netboxDeviceId, created.netboxStatus, created.netboxIp, created.netboxRack, created.netboxModel,
            created.remoteSiteId, created.remoteSiteName, created.remoteSiteSlug, created.remoteNodeId, created.remoteDeviceType
          );

          nbDevToNodeId[nbNode.nbDeviceId] = newId;
          finalSiteNodes.push(created);
        }
      });

      // Keep ONLY purely manual nodes (not linked to NetBox); stale NetBox devices & stale remote_peers are removed
      const finalNodeIdSet = new Set(finalSiteNodes.map((n) => n.id));
      existingNodes.forEach(n => {
        const isManualOnly = !n.netboxDeviceId && !(n.type === 'remote_peer' && n.remoteSiteSlug);
        if (!finalNodeIdSet.has(n.id) && isManualOnly) {
          finalSiteNodes.push(n);
          finalNodeIdSet.add(n.id);
        } else if (!finalNodeIdSet.has(n.id)) {
          db.prepare('DELETE FROM links WHERE sourceId = ? OR targetId = ?').run(n.id, n.id);
          db.prepare('DELETE FROM nodes WHERE id = ?').run(n.id);
        }
      });

      // Preserve custom visual styles (color, lineStyle, dashStyle, usedBandwidth) on NetBox-managed links
      const existingNbLinks = db
        .prepare('SELECT * FROM links WHERE siteId = ? AND netboxCableId IS NOT NULL')
        .all(site.id);
      const savedLinkStylesByKey = new Map();
      existingNbLinks.forEach((oldL) => {
        const pairKey = [oldL.sourceId, oldL.targetId].sort().join('::');
        const portsKey = [
          `${oldL.sourceId}:${(oldL.sourcePort || '').trim().toLowerCase()}`,
          `${oldL.targetId}:${(oldL.targetPort || '').trim().toLowerCase()}`
        ].sort().join('::');
        const styleObj = {
          lineStyle: oldL.lineStyle || 'straight',
          color: oldL.color || '',
          dashStyle: oldL.dashStyle || 'solid',
          usedBandwidth: oldL.usedBandwidth || '',
          sourceMemberPorts: oldL.sourceMemberPorts || '',
          targetMemberPorts: oldL.targetMemberPorts || '',
          swappedPorts: false
        };
        if (oldL.netboxCableId && oldL.netboxCableId !== 1) {
          savedLinkStylesByKey.set(`cable:${oldL.netboxCableId}`, styleObj);
        }
        savedLinkStylesByKey.set(`ports:${portsKey}`, styleObj);
        if (!savedLinkStylesByKey.has(`pair:${pairKey}:${oldL.type || 'standard'}`)) {
          savedLinkStylesByKey.set(`pair:${pairKey}:${oldL.type || 'standard'}`, styleObj);
        }
      });

      // Replace ALL NetBox-managed links (intra-site & inter-site) so deleted NetBox cables disappear from both sites
      db.prepare('DELETE FROM links WHERE siteId = ? AND netboxCableId IS NOT NULL').run(site.id);

      const insertLinkStmt = db.prepare(`
        INSERT INTO links (id, siteId, sourceId, targetId, type, sourcePort, targetPort, capacity, label, netboxCableId, lineStyle, color, dashStyle, usedBandwidth, sourceMemberPorts, targetMemberPorts)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      extractedLinks.forEach(l => {
        const srcId = nbDevToNodeId[l.sourceNbDeviceId];
        const dstId = nbDevToNodeId[l.targetNbDeviceId];
        if (!srcId || !dstId) return;

        const pairKey = [srcId, dstId].sort().join('::');
        const portsKey = [
          `${srcId}:${(l.sourcePort || '').trim().toLowerCase()}`,
          `${dstId}:${(l.targetPort || '').trim().toLowerCase()}`
        ].sort().join('::');

        const prevStyle =
          (l.netboxCableId && savedLinkStylesByKey.get(`cable:${l.netboxCableId}`)) ||
          savedLinkStylesByKey.get(`ports:${portsKey}`) ||
          savedLinkStylesByKey.get(`pair:${pairKey}:${l.type || 'standard'}`) ||
          {};

        const defaultMembersSrc = l.type === 'port-channel' ? (l.sourcePort || '') : '';
        const defaultMembersDst = l.type === 'port-channel' ? (l.targetPort || '') : '';

        insertLinkStmt.run(
          crypto.randomUUID(),
          site.id,
          srcId,
          dstId,
          l.type,
          l.sourcePort,
          l.targetPort,
          l.capacity,
          l.label,
          l.netboxCableId || 1,
          prevStyle.lineStyle || 'straight',
          prevStyle.color || '',
          prevStyle.dashStyle || 'solid',
          prevStyle.usedBandwidth || '',
          prevStyle.sourceMemberPorts || defaultMembersSrc,
          prevStyle.targetMemberPorts || defaultMembersDst
        );
      });
    });

    syncTx();
    const updatedLinks = db.prepare('SELECT * FROM links WHERE siteId = ?').all(site.id);
    return { siteId: site.id, nodes: finalSiteNodes, links: updatedLinks };
}

// POST /api/netbox/sync-site/:siteId
// Smart Re-Sync: preserves manual (x, y) coordinates & zones while updating NetBox statuses, metadata, and new devices/cables
router.post('/sync-site/:siteId', async (req, res) => {
  try {
    const result = await performSiteNetboxSync(req.params.siteId);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

let isAutoSyncAllRunning = false;
let lastAutoSyncAllAt = 0;
let autoSyncTimer = null;

async function syncAllNetboxLinkedSites() {
  if (isAutoSyncAllRunning) return;
  const cfg = getNetboxConfig();
  if (!cfg.autoSyncEnabled || !cfg.url || !cfg.token) return;

  isAutoSyncAllRunning = true;
  try {
    const linkedSites = db
      .prepare("SELECT id FROM sites WHERE netboxSiteId IS NOT NULL OR (netboxSiteSlug IS NOT NULL AND netboxSiteSlug != '')")
      .all();

    for (const s of linkedSites) {
      try {
        await performSiteNetboxSync(s.id);
      } catch (_) {
        // Skip individual site error and continue with remaining sites
      }
    }
    lastAutoSyncAllAt = Date.now();
  } finally {
    isAutoSyncAllRunning = false;
  }
}

function restartNetboxAutoSyncLoop() {
  if (autoSyncTimer) {
    clearInterval(autoSyncTimer);
    autoSyncTimer = null;
  }
  const cfg = getNetboxConfig();
  if (!cfg.autoSyncEnabled) return;
  const intervalMs = Math.min(3600, Math.max(5, cfg.syncIntervalSec || 10)) * 1000;
  autoSyncTimer = setInterval(() => {
    syncAllNetboxLinkedSites().catch(() => {});
  }, intervalMs);
}

router.get('/auto-sync-status', (req, res) => {
  const cfg = getNetboxConfig();
  res.json({
    enabled: cfg.autoSyncEnabled,
    intervalSec: cfg.syncIntervalSec,
    isRunning: isAutoSyncAllRunning,
    lastAutoSyncAllAt
  });
});

// Start dynamic background NetBox synchronization loop
restartNetboxAutoSyncLoop();

// Initial background sync 4 seconds after server startup
setTimeout(() => {
  syncAllNetboxLinkedSites().catch(() => {});
}, 4000);

router.performSiteNetboxSync = performSiteNetboxSync;
router.syncAllNetboxLinkedSites = syncAllNetboxLinkedSites;
module.exports = router;