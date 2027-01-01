const express = require('express');
const crypto = require('crypto');
const { db } = require('../db/database');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { getNetboxConfig, setSetting } = require('../services/settings.service');
const { netboxRequest, netboxFetchAll, buildTopologyFromNetbox, fetchNetboxDeviceMetadata, clearNetboxMetadataCache, checkDeviceNameInNetbox } = require('../services/netbox.service');

const siteSync = require('../services/siteSync.service');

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
    syncIntervalSec,
    ...require('../services/tls.service').getTlsSettings()
  });
});

// POST /api/netbox/config
router.post('/config', (req, res) => {
  const url = (req.body.url || '').trim().replace(/\/+$/, '');
  const token = (req.body.token || '').trim();
  // 9.6.0: certificate check and CA file (checked first: a CA path that cannot be read saves nothing)
  let tlsSaved;
  try {
    tlsSaved = require('../services/tls.service').setTlsSettings({ verifyTls: req.body.verifyTls, caFile: req.body.caFile });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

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
    syncIntervalSec: saved.syncIntervalSec,
    ...tlsSaved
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
        netboxCableId: l.netboxCableId,
        netboxCableIds: l.netboxCableIds || ''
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
      db.prepare("UPDATE nodes SET origin = 'netbox', updatedAt = ? WHERE siteId = ?").run(Date.now(), newSite.id);
      db.prepare('UPDATE links SET updatedAt = ? WHERE siteId = ?').run(Date.now(), newSite.id);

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
        INSERT INTO links (id, siteId, sourceId, targetId, type, sourcePort, targetPort, capacity, label, netboxCableId, netboxCableIds)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      createdLinks.forEach(l => {
        insertLinkStmt.run(
          l.id, l.siteId, l.sourceId, l.targetId, l.type,
          l.sourcePort, l.targetPort, l.capacity, l.label, l.netboxCableId, l.netboxCableIds
        );
      });
    });

    insertTx();
    res.json({ success: true, site: newSite, nodes: createdNodes, links: createdLinks });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// --- Sync safety knobs ---
// Rows written by a user after a sync started are never deleted by that sync (stale snapshot guard).
const SYNC_CLOCK_SKEW_MS = 2000;
// A NetBox-linked row missing from NetBox is only deleted after it was missing in >= 2 syncs AND this long.
const SYNC_DELETE_GRACE_MS = Number.isFinite(Number(process.env.TOPOFORGE_SYNC_GRACE_MS)) && process.env.TOPOFORGE_SYNC_GRACE_MS !== ''
  ? Number(process.env.TOPOFORGE_SYNC_GRACE_MS)
  : 2 * 60 * 1000;

// One sync per site at a time (manual + auto sync used to race and could duplicate nodes)
const siteSyncLocks = new Map();
// 8.4.0: meta = { trigger: 'auto' | 'manual' | 'device' | 'read', by, device }; every sync is recorded per site
function performSiteNetboxSync(siteId, meta = {}) {
  const prev = siteSyncLocks.get(siteId) || Promise.resolve();
  const run = prev.catch(() => {}).then(() => recordedSiteSync(siteId, meta));
  siteSyncLocks.set(siteId, run);
  run.finally(() => {
    if (siteSyncLocks.get(siteId) === run) siteSyncLocks.delete(siteId);
  }).catch(() => {});
  return run;
}

async function recordedSiteSync(siteId, meta) {
  const exists = db.prepare('SELECT id FROM sites WHERE id = ?').get(siteId);
  if (!exists) return performSiteNetboxSyncUnlocked(siteId); // 404, nothing to record
  const startedAt = Date.now();
  const info = { trigger: meta.trigger || 'manual', by: meta.by || '', device: meta.device || '' };
  let before = null;
  try {
    siteSync.markRunning(siteId, info);
    before = siteSync.snapshot(siteId);
  } catch (_) { /* status is best effort: never blocks a sync */ }
  try {
    const result = await performSiteNetboxSyncUnlocked(siteId);
    try {
      const summary = before ? siteSync.diff(before, siteId) : {};
      siteSync.record(siteId, { ok: true, ...info, startedAt, summary });
      result.syncStatus = siteSync.getStatus(siteId);
    } catch (_) { /* ignore */ }
    return result;
  } catch (err) {
    try {
      siteSync.record(siteId, { ok: false, error: err.message, ...info, startedAt });
    } catch (_) { /* ignore */ }
    throw err;
  }
}

// Reusable helper to synchronize a single TopoForge site with NetBox
async function performSiteNetboxSyncUnlocked(siteId) {
  const syncStartedAt = Date.now(); // taken BEFORE the NetBox snapshot
  const protectedAfter = syncStartedAt - SYNC_CLOCK_SKEW_MS;
  const site = db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId);
  if (!site) {
    const err = new Error('Site not found');
    err.statusCode = 404;
    throw err;
  }
  // 9.4.0: a custom site is refreshed read-only (names, IPs, status; gone devices and cables are marked)
  if (site.kind === 'custom') return require('../services/customSite.service').refresh(site.id);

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
            SET name = ?, description = ?, url = ?, netboxStatus = ?, netboxIp = ?, netboxRack = ?, netboxModel = ?, missingSince = NULL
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
          db.prepare("UPDATE nodes SET origin = 'netbox', updatedAt = ? WHERE id = ?").run(syncStartedAt, newId);

          nbDevToNodeId[nbNode.nbDeviceId] = newId;
          finalSiteNodes.push(created);
        }
      });

      // Keep ONLY purely manual nodes (not linked to NetBox); stale NetBox devices & stale remote_peers are removed
      const draftLinks = db.prepare('SELECT sourceId, targetId FROM links WHERE siteId = ? AND netboxCableId IS NULL').all(site.id);
      const draftConnectedNodeIds = new Set();
      draftLinks.forEach((dl) => {
        draftConnectedNodeIds.add(dl.sourceId);
        draftConnectedNodeIds.add(dl.targetId);
      });

      // Re-read inside the transaction: rows created while we were waiting on NetBox must be seen here
      const currentNodes = db.prepare('SELECT * FROM nodes WHERE siteId = ?').all(site.id);
      const finalNodeIdSet = new Set(finalSiteNodes.map((n) => n.id));
      const keepNode = (n) => {
        finalSiteNodes.push(n);
        finalNodeIdSet.add(n.id);
      };
      currentNodes.forEach(n => {
        if (finalNodeIdSet.has(n.id)) return;
        const isManualOnly = !n.netboxDeviceId && !(n.type === 'remote_peer' && n.remoteSiteSlug);
        const hasDraftLink = draftConnectedNodeIds.has(n.id);
        const isUserPeer = n.type === 'remote_peer' && n.origin === 'user';
        const touchedDuringSync = Number(n.updatedAt || 0) >= protectedAfter;

        // A draft link (no NetBox cable) only protects remote peers. A real NetBox device that was
        // deleted in NetBox must go away even if it still has port-less draft links attached.
        const draftProtects = hasDraftLink && n.type === 'remote_peer';

        if (isManualOnly || draftProtects || isUserPeer || touchedDuringSync) {
          keepNode(n);
          return;
        }

        // Missing from NetBox: soft-delete first, hard-delete only after grace period
        if (!n.missingSince) {
          db.prepare('UPDATE nodes SET missingSince = ? WHERE id = ?').run(syncStartedAt, n.id);
          keepNode({ ...n, missingSince: syncStartedAt });
        } else if (syncStartedAt - Number(n.missingSince) < SYNC_DELETE_GRACE_MS) {
          keepNode(n);
        } else {
          db.prepare('DELETE FROM links WHERE sourceId = ? OR targetId = ?').run(n.id, n.id);
          db.prepare('DELETE FROM nodes WHERE id = ?').run(n.id);
        }
      });

      // Upsert NetBox-managed links IN PLACE so link ids stay stable across syncs.
      // (Previously every sync deleted & re-inserted all links with new UUIDs, which broke
      //  open LinkModals, undo/redo history, and silently dropped user edits.)
      const parseIds = (raw, single) => {
        const set = new Set();
        String(raw || '').split(',').forEach((p) => {
          const n = Number(p.trim());
          if (Number.isFinite(n) && n > 0) set.add(n);
        });
        const s1 = Number(single);
        if (Number.isFinite(s1) && s1 > 0) set.add(s1);
        return set;
      };
      const normPort = (p) => (p || '').trim().toLowerCase();
      const portsKeyOf = (aId, aPort, bId, bPort) =>
        [`${aId}:${normPort(aPort)}`, `${bId}:${normPort(bPort)}`].sort().join('::');
      const pairKeyOf = (aId, bId) => [aId, bId].sort().join('::');

      const existingNbLinks = db
        .prepare('SELECT * FROM links WHERE siteId = ? AND netboxCableId IS NOT NULL')
        .all(site.id);
      const existingInfo = existingNbLinks.map((oldL) => ({
        row: oldL,
        cableIds: parseIds(oldL.netboxCableIds, oldL.netboxCableId),
        portsKey: portsKeyOf(oldL.sourceId, oldL.sourcePort, oldL.targetId, oldL.targetPort),
        pairTypeKey: `${pairKeyOf(oldL.sourceId, oldL.targetId)}:${oldL.type || 'standard'}`
      }));
      const claimedIds = new Set();

      const findMatch = (cableIds, portsKey, pairTypeKey) => {
        const free = existingInfo.filter((e) => !claimedIds.has(e.row.id));
        // 1) Same NetBox cable(s)  2) Same endpoints+ports  3) Same device pair & link type
        return (
          free.find((e) => [...cableIds].some((c) => e.cableIds.has(c))) ||
          free.find((e) => e.portsKey === portsKey) ||
          free.find((e) => e.pairTypeKey === pairTypeKey) ||
          null
        );
      };

      const insertLinkStmt = db.prepare(`
        INSERT INTO links (id, siteId, sourceId, targetId, type, sourcePort, targetPort, capacity, label, netboxCableId, netboxCableIds, lineStyle, color, dashStyle, usedBandwidth, sourceMemberPorts, targetMemberPorts, updatedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const updateLinkStmt = db.prepare(`
        UPDATE links
        SET sourceId = ?, targetId = ?, type = ?, sourcePort = ?, targetPort = ?, capacity = ?, label = ?,
            netboxCableId = ?, netboxCableIds = ?, sourceMemberPorts = ?, targetMemberPorts = ?, missingSince = NULL
        WHERE id = ?
      `);

      extractedLinks.forEach((l) => {
        const srcId = nbDevToNodeId[l.sourceNbDeviceId];
        const dstId = nbDevToNodeId[l.targetNbDeviceId];
        if (!srcId || !dstId) return;

        const cableIds = parseIds(l.netboxCableIds, l.netboxCableId);
        const primaryCableId = Number(l.netboxCableId) || [...cableIds][0] || null;
        if (!primaryCableId) return; // never invent a cable id (old code used a fake "1")
        const cableIdsStr = [...cableIds].join(',');
        const linkType = l.type || 'standard';
        const match = findMatch(
          cableIds,
          portsKeyOf(srcId, l.sourcePort, dstId, l.targetPort),
          `${pairKeyOf(srcId, dstId)}:${linkType}`
        );

        if (match) {
          claimedIds.add(match.row.id);
          const old = match.row;
          // Keep the orientation the user drew; swap NetBox's canonical ends if reversed
          const reversed = old.sourceId === dstId && old.targetId === srcId;
          const sId = reversed ? dstId : srcId;
          const tId = reversed ? srcId : dstId;
          const sPort = reversed ? l.targetPort : l.sourcePort;
          const tPort = reversed ? l.sourcePort : l.targetPort;
          const sMembers = old.sourceMemberPorts || (linkType === 'port-channel' ? sPort || '' : '');
          const tMembers = old.targetMemberPorts || (linkType === 'port-channel' ? tPort || '' : '');
          const label = l.label || old.label || '';

          const unchanged =
            old.sourceId === sId && old.targetId === tId && (old.type || 'standard') === linkType &&
            (old.sourcePort || '') === (sPort || '') && (old.targetPort || '') === (tPort || '') &&
            (old.capacity || '') === (l.capacity || '') && (old.label || '') === label &&
            Number(old.netboxCableId) === primaryCableId && (old.netboxCableIds || '') === cableIdsStr &&
            (old.sourceMemberPorts || '') === sMembers && (old.targetMemberPorts || '') === tMembers &&
            !old.missingSince;

          if (!unchanged) {
            updateLinkStmt.run(
              sId, tId, linkType, sPort || '', tPort || '', l.capacity || '', label,
              primaryCableId, cableIdsStr, sMembers, tMembers, old.id
            );
          }
          return;
        }

        insertLinkStmt.run(
          crypto.randomUUID(),
          site.id,
          srcId,
          dstId,
          linkType,
          l.sourcePort || '',
          l.targetPort || '',
          l.capacity || '',
          l.label || '',
          primaryCableId,
          cableIdsStr,
          'straight',
          '',
          'solid',
          '',
          linkType === 'port-channel' ? l.sourcePort || '' : '',
          linkType === 'port-channel' ? l.targetPort || '' : '',
          syncStartedAt
        );
      });

      // NetBox-managed links whose cables are gone: protect fresh edits, soft-delete, then delete after grace
      const deleteLinkStmt = db.prepare('DELETE FROM links WHERE id = ?');
      const markMissingStmt = db.prepare('UPDATE links SET missingSince = ? WHERE id = ?');
      existingInfo.forEach((e) => {
        if (claimedIds.has(e.row.id)) return;
        if (Number(e.row.updatedAt || 0) >= protectedAfter) return; // written while we were syncing
        if (!e.row.missingSince) {
          markMissingStmt.run(syncStartedAt, e.row.id);
        } else if (syncStartedAt - Number(e.row.missingSince) >= SYNC_DELETE_GRACE_MS) {
          deleteLinkStmt.run(e.row.id);
        }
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
    const result = await performSiteNetboxSync(req.params.siteId, { trigger: 'manual', by: req.user?.username || '' });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

let isAutoSyncAllRunning = false;
let lastAutoSyncAllAt = 0;
let autoSyncTimer = null;

let autoSyncAllStartedAt = 0;
let lastAutoSyncSkip = '';
async function syncAllNetboxLinkedSites() {
  // 9.0.2: a pass that hangs (NetBox never answers) must not stop automatic sync for good
  if (isAutoSyncAllRunning && Date.now() - autoSyncAllStartedAt < 15 * 60 * 1000) return;
  if (global.__topoforgeLastAdminEditAt && Date.now() - global.__topoforgeLastAdminEditAt < 45000) {
    lastAutoSyncSkip = 'paused: the topology was edited in the last 45 s';
    return;
  }
  const cfg = getNetboxConfig();
  if (!cfg.autoSyncEnabled || !cfg.url || !cfg.token) {
    lastAutoSyncSkip = !cfg.autoSyncEnabled ? 'off' : 'NetBox URL or token missing';
    return;
  }

  isAutoSyncAllRunning = true;
  autoSyncAllStartedAt = Date.now();
  lastAutoSyncSkip = '';
  try {
    const linkedSites = db
      .prepare("SELECT id FROM sites WHERE COALESCE(kind, '') != 'custom' AND (netboxSiteId IS NOT NULL OR (netboxSiteSlug IS NOT NULL AND netboxSiteSlug != ''))")
      .all();
    // 9.4.0: custom sites are refreshed too, at most once a minute each
    const customSvc = require('../services/customSite.service');
    for (const s of db.prepare("SELECT id FROM sites WHERE kind = 'custom'").all()) {
      if (customSvc.dueForAuto(s.id)) linkedSites.push(s);
    }

    for (const s of linkedSites) {
      try {
        await performSiteNetboxSync(s.id, { trigger: 'auto' });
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

// POST /api/netbox/sync-node/:nodeId  (8.4.0: "Refresh from NetBox" on a device)
// Reads the device's site from NetBox again (devices, statuses, cables); the canvas layout is kept.
router.post('/sync-node/:nodeId', async (req, res) => {
  try {
    const node = db.prepare('SELECT * FROM nodes WHERE id = ?').get(req.params.nodeId);
    if (!node) return res.status(404).json({ error: 'Device not found' });
    if (!node.netboxDeviceId) return res.status(400).json({ error: `"${node.name}" is not linked to a NetBox device` });
    const result = await performSiteNetboxSync(node.siteId, { trigger: 'device', by: req.user?.username || '', device: node.name });
    const now = result.nodes.find((n) => n.id === node.id || Number(n.netboxDeviceId) === Number(node.netboxDeviceId));
    res.json({ success: true, ...result, node: now || null, gone: !now });
  } catch (err) {
    res.status(err.statusCode || 400).json({ error: err.message });
  }
});

router.get('/auto-sync-status', (req, res) => {
  const cfg = getNetboxConfig();
  res.json({
    enabled: cfg.autoSyncEnabled,
    intervalSec: cfg.syncIntervalSec,
    isRunning: isAutoSyncAllRunning,
    lastAutoSyncAllAt,
    lastSkip: lastAutoSyncSkip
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