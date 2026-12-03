const express = require('express');
const { db } = require('../db/database');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();

// --- Sites ---
router.get('/sites', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM sites').all());
});

router.post('/sites', requireAuth, requireAdmin, (req, res) => {
  const { id, name, createdAt, netboxSiteSlug = '', netboxSiteId = null } = req.body;
  db.prepare('INSERT INTO sites (id, name, createdAt, netboxSiteSlug, netboxSiteId) VALUES (?, ?, ?, ?, ?)').run(
    id,
    name,
    createdAt,
    netboxSiteSlug,
    netboxSiteId
  );
  res.json({ success: true });
});

router.put('/sites/:id', requireAuth, requireAdmin, (req, res) => {
  const name = req.body.name?.trim();
  if (!name) return res.status(400).json({ error: 'Site name is required' });

  const result = db.prepare('UPDATE sites SET name = ? WHERE id = ?').run(name, req.params.id);
  if (result.changes === 0) return res.status(404).json({ error: 'Site not found' });

  res.json({ success: true });
});

router.delete('/sites/:id', requireAuth, requireAdmin, (req, res) => {
  db.prepare('DELETE FROM links WHERE siteId = ?').run(req.params.id);
  db.prepare('DELETE FROM nodes WHERE siteId = ?').run(req.params.id);
  db.prepare('DELETE FROM zones WHERE siteId = ?').run(req.params.id);
  db.prepare('DELETE FROM sites WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

// --- Nodes ---
router.get('/nodes', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM nodes').all());
});

router.post('/nodes', requireAuth, requireAdmin, (req, res) => {
  const {
    id,
    siteId,
    type,
    name,
    description,
    url,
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
    remoteDeviceType = 'router'
  } = req.body;

  db.prepare(`
    INSERT INTO nodes (
      id, siteId, type, name, description, url, x, y,
      netboxDeviceId, netboxStatus, netboxIp, netboxRack, netboxModel,
      remoteSiteId, remoteSiteName, remoteSiteSlug, remoteNodeId, remoteDeviceType
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, siteId, type, name, description, url, x, y,
    netboxDeviceId, netboxStatus, netboxIp, netboxRack, netboxModel,
    remoteSiteId, remoteSiteName, remoteSiteSlug, remoteNodeId, remoteDeviceType
  );
  res.json({ success: true });
});

router.put('/nodes/:id', requireAuth, requireAdmin, (req, res) => {
  const {
    x,
    y,
    name,
    description,
    url,
    remoteSiteId,
    remoteSiteName,
    remoteSiteSlug,
    remoteNodeId,
    remoteDeviceType
  } = req.body;

  if (x !== undefined && y !== undefined) {
    db.prepare('UPDATE nodes SET x = ?, y = ? WHERE id = ?').run(x, y, req.params.id);
  } else if (remoteSiteName !== undefined || remoteSiteId !== undefined) {
    db.prepare(`
      UPDATE nodes
      SET name = ?, description = ?, url = ?, remoteSiteId = ?, remoteSiteName = ?, remoteSiteSlug = ?, remoteNodeId = ?, remoteDeviceType = ?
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
      req.params.id
    );
  } else {
    db.prepare('UPDATE nodes SET name = ?, description = ?, url = ? WHERE id = ?').run(name, description, url, req.params.id);
  }
  res.json({ success: true });
});

router.delete('/nodes/:id', requireAuth, requireAdmin, (req, res) => {
  db.prepare('DELETE FROM links WHERE sourceId = ? OR targetId = ?').run(req.params.id, req.params.id);
  db.prepare('DELETE FROM nodes WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

// --- Links ---
router.get('/links', requireAuth, (req, res) => {
  res.json(db.prepare('SELECT * FROM links').all());
});

router.post('/links', requireAuth, requireAdmin, (req, res) => {
  const {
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
    lineStyle = 'straight'
  } = req.body;

  db.prepare(`
    INSERT INTO links (id, siteId, sourceId, targetId, type, sourcePort, targetPort, capacity, label, netboxCableId, lineStyle)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, siteId, sourceId, targetId, type, sourcePort, targetPort, capacity, label, netboxCableId, lineStyle);
  res.json({ success: true });
});

router.put('/links/:id', requireAuth, requireAdmin, (req, res) => {
  const { type = 'standard', sourcePort = '', targetPort = '', capacity = '', label = '', lineStyle = 'straight' } = req.body;
  db.prepare(`
    UPDATE links SET type = ?, sourcePort = ?, targetPort = ?, capacity = ?, label = ?, lineStyle = ? WHERE id = ?
  `).run(type, sourcePort, targetPort, capacity, label, lineStyle, req.params.id);
  res.json({ success: true });
});

router.delete('/links/:id', requireAuth, requireAdmin, (req, res) => {
  db.prepare('DELETE FROM links WHERE id = ?').run(req.params.id);
  res.json({ success: true });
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

module.exports = router;