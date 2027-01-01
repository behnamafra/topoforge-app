'use strict';
/**
 * Phase 13 (9.7.0): /api/configs
 *   admin:        device list, versions, one version (secrets hidden), diff, download (full text, audit log), back up now
 *   signed in:    GET /node/:nodeId/summary (times and counts for the device panel, no text)
 */
const express = require('express');
const { requireAuth, requireAdmin } = require('../../middleware/auth');
const { recordAuditLog, normalizeIp } = require('../../services/auditLog.service');
const svc = require('./configs.service');
const { DiscoveryError } = require('../discovery/discovery.service');

svc.start();

const router = express.Router();
const wrap = (fn) => (req, res) => {
  try {
    res.json(fn(req));
  } catch (err) {
    const status = err instanceof DiscoveryError ? err.status : 500;
    if (status === 500) console.error('[Configs]', err);
    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message });
  }
};

router.get('/node/:nodeId/summary', requireAuth, wrap((req) => svc.nodeSummary(req.params.nodeId)));

router.use(requireAuth, requireAdmin);
router.get('/targets', wrap((req) => ({ targets: svc.listTargets(req.query.siteId || null), deleted: svc.listDeleted(req.query.siteId || null) })));
router.get('/targets/:id/snapshots', wrap((req) => svc.listSnapshots(req.params.id)));
router.get('/snapshots/:id', wrap((req) => svc.getSnapshot(req.params.id)));
router.get('/diff', wrap((req) => svc.diff(String(req.query.a || ''), req.query.b ? String(req.query.b) : null)));
router.get('/jobs/:id', wrap((req) => svc.getJob(req.params.id)));
router.post('/backup', wrap((req) => {
  const b = req.body || {};
  if (b.nodeId) return { queued: 1, skipped: [], jobs: [svc.backupNode(b.nodeId, req.user?.username)] };
  return svc.enqueueMany({ targetIds: b.targetIds, siteId: b.siteId }, req.user?.username);
}));

// 9.7.1: end the kept history of a deleted device (audit log)
router.delete('/deleted/:id', wrap((req) => {
  const r = svc.deleteHistory(req.params.id);
  recordAuditLog({
    username: req.user?.username || '', userRole: req.user?.role || '', ipAddress: req.headers['x-real-ip'] || req.ip || '',
    category: 'discovery', action: 'CONFIG_HISTORY_DELETED', targetName: r.name,
    details: `Deleted the configuration history of the deleted device ${r.name}${r.mgmtIp ? ` (${r.mgmtIp})` : ''}: ${r.versions} version(s)`
  });
  return r;
}));

router.get('/snapshots/:id/download', (req, res) => {
  try {
    const f = svc.rawSnapshot(req.params.id);
    recordAuditLog({
      username: req.user?.username || '', userRole: req.user?.role || '', ipAddress: normalizeIp(req.headers['x-real-ip'] || req.ip || ''),
      category: 'discovery', action: 'CONFIG_DOWNLOAD', targetName: f.name,
      details: `Downloaded the configuration of ${f.name} from ${new Date(f.collectedAt).toISOString()} (full text)`
    });
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(f.text);
  } catch (err) {
    const status = err instanceof DiscoveryError ? err.status : 500;
    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message });
  }
});

module.exports = router;
