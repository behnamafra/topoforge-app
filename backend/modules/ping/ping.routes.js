const express = require('express');
const { requireAuth, requireAdmin } = require('../../middleware/auth');
const {
  getPingSnapshot,
  updatePingConfig,
  runPingCycle,
  getPingHistory
} = require('./pingMonitor.service');

const router = express.Router();

// Get current live ping status for all nodes + probe bandwidth metrics
router.get('/status', requireAuth, (req, res) => {
  res.json(getPingSnapshot());
});

// 9.6.1: ping history of one node (1h: per minute, 24h: per 10 minutes); every signed-in user
router.get('/history/:nodeId', requireAuth, (req, res) => {
  try {
    res.json(getPingHistory(req.params.nodeId, req.query.range));
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// Trigger an immediate ping sweep across all configured nodes (Admin)
router.post('/run', requireAuth, requireAdmin, async (req, res) => {
  await runPingCycle();
  res.json(getPingSnapshot());
});

// Update polling interval, probe mode, or enable/disable monitor (Admin)
router.put('/config', requireAuth, requireAdmin, (req, res) => {
  updatePingConfig(req.body || {});
  res.json(getPingSnapshot());
});

module.exports = router;
