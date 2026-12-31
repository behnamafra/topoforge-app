const express = require('express');
const { requireAuth, requireAdmin } = require('../../middleware/auth');
const {
  updateZabbixConfig,
  testZabbixConnection,
  syncZabbixData,
  getZabbixSnapshot
} = require('./zabbix.service');

const panel = require('./devicepanel.service');

const router = express.Router();

// 9.1.0: device panel (every signed-in user, viewers too; read only)
const panelRoute = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    res.status(err.statusCode || 502).json({ error: err.message });
  }
};
router.get('/node/:nodeId/health', requireAuth, panelRoute((req) => panel.health(req.params.nodeId)));
router.get('/node/:nodeId/interfaces', requireAuth, panelRoute((req) => panel.interfaces(req.params.nodeId)));
router.get('/node/:nodeId/interface-history', requireAuth, panelRoute((req) => panel.interfaceHistory(req.params.nodeId, String(req.query.key || ''), String(req.query.range || '1h'))));
// 9.3.0: item mapping, item browser, acknowledge (admins)
router.get('/panel-items', requireAuth, requireAdmin, panelRoute(() => panel.getItemMap()));
router.put('/panel-items', requireAuth, requireAdmin, panelRoute((req) => panel.setItemMap(req.body || {})));
router.get('/node/:nodeId/items', requireAuth, requireAdmin, panelRoute((req) => panel.browseItems(req.params.nodeId, req.query.q)));
router.post('/problems/:eventId/ack', requireAuth, requireAdmin, panelRoute((req) => panel.acknowledge(req.params.eventId, req.body || {}, req.user?.username)));
// 9.5.0: traffic on the links of a site (every signed-in user); thresholds (admins change them)
const traffic = require('./linktraffic.service');
router.get('/site/:siteId/link-traffic', requireAuth, panelRoute((req) => traffic.siteTraffic(req.params.siteId)));
router.get('/link-traffic/thresholds', requireAuth, panelRoute(() => traffic.getThresholds()));
router.put('/link-traffic/thresholds', requireAuth, requireAdmin, panelRoute((req) => traffic.setThresholds(req.body || {})));
router.get('/node/:nodeId/history', requireAuth, panelRoute((req) => panel.history(req.params.nodeId, String(req.query.metric || 'cpu'), String(req.query.range || '1h'))));

// Get Zabbix integration status, matched nodes & active triggers (All authenticated users)
router.get('/status', requireAuth, (req, res) => {
  res.json(getZabbixSnapshot());
});

// Get Zabbix configuration (Admin)
router.get('/config', requireAuth, requireAdmin, (req, res) => {
  const snap = getZabbixSnapshot();
  res.json({ configured: snap.configured, config: snap.config, meta: snap.meta });
});

// Save Zabbix configuration and trigger immediate sync (Admin)
router.post('/config', requireAuth, requireAdmin, async (req, res) => {
  try {
    const updated = updateZabbixConfig(req.body || {});
    if (updated.enabled && updated.url) {
      await syncZabbixData();
    }
    res.json(getZabbixSnapshot());
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to save Zabbix configuration' });
  }
});

// Test Zabbix JSON-RPC API connection (Admin)
router.post('/test', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await testZabbixConnection(req.body || {});
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message || 'Zabbix connection test failed' });
  }
});

// Manually trigger Zabbix host & trigger synchronization (Admin)
router.post('/sync', requireAuth, requireAdmin, async (req, res) => {
  try {
    const snap = await syncZabbixData();
    if (snap.meta?.lastError) {
      return res.status(400).json({ error: snap.meta.lastError, ...snap });
    }
    res.json(snap);
  } catch (err) {
    res.status(400).json({ error: err.message || 'Failed to sync with Zabbix' });
  }
});

module.exports = router;
