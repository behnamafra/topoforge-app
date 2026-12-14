const express = require('express');
const net = require('net');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const policy = require('../services/webSshPolicy.service');

const router = express.Router();

// Any logged-in user: may I use Web-SSH? (drives whether the UI shows it)
router.get('/status', requireAuth, (req, res) => {
  res.json({ allowed: policy.canUseWebSsh(req.user) });
});

// One-time, short-lived ticket for the WebSocket upgrade (keeps the session token out of URLs and logs)
router.post('/ticket', requireAuth, (req, res) => {
  if (!policy.canUseWebSsh(req.user)) {
    return res.status(403).json({ error: 'Web-SSH is restricted to administrators.' });
  }
  res.json(policy.issueTicket(req.user));
});

router.get('/config', requireAuth, requireAdmin, (_req, res) => {
  res.json(policy.getConfig());
});

router.put('/config', requireAuth, requireAdmin, (req, res) => {
  try {
    res.json(policy.updateConfig(req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/known-hosts', requireAuth, requireAdmin, (_req, res) => {
  res.json({ hosts: policy.listKnownHosts() });
});

router.delete('/known-hosts/:host/:port', requireAuth, requireAdmin, (req, res) => {
  const host = String(req.params.host || '');
  const port = Number(req.params.port);
  if (!net.isIP(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    return res.status(400).json({ error: 'Invalid host or port.' });
  }
  const removed = policy.deleteKnownHost(host, port);
  if (!removed) return res.status(404).json({ error: 'Host key not found.' });
  res.json({ success: true });
});

module.exports = router;
