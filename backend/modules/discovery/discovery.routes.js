const express = require('express');
const crypto = require('crypto');
const { requireAuth, requireAdmin } = require('../../middleware/auth');
const { getOrCreateConfigSecret } = require('../../services/crypto.service');
const svc = require('./discovery.service');
const inventory = require('./inventory.service');
const { searchNetboxDevices } = require('./netboxLookup');
const newdev = require('./newdevices.service');
const applyJobs = require('./applyjobs.service');
const credrules = require('./credrules.service');
const devicesync = require('./devicesync.service');
const schedules = require('./schedule.service');
const alerts = require('./alerts.service');
const automation = require('./automation.settings');

// Phase 6: the schedule clock and the alert checks run in the backend
schedules.start();
alerts.start();

// ------------------------------------------------------------------ admin API (/api/discovery)
const router = express.Router();
router.use(requireAuth, requireAdmin);

const wrap = (fn) => (req, res) => {
  try {
    res.json(fn(req));
  } catch (err) {
    const status = err instanceof svc.DiscoveryError ? err.status : 500;
    if (status === 500) console.error('[Discovery]', err);
    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message });
  }
};

router.get('/status', wrap(() => svc.getStatus()));

router.get('/credentials', wrap(() => svc.listCredentials()));
router.post('/credentials', wrap((req) => svc.saveCredential(req.body || {})));
router.put('/credentials/:id', wrap((req) => svc.saveCredential(req.body || {}, req.params.id)));
router.delete('/credentials/:id', wrap((req) => svc.deleteCredential(req.params.id)));

router.get('/targets', wrap((req) => svc.listTargets(req.query.siteId)));
router.post('/targets', wrap((req) => svc.saveTarget(req.body || {})));
router.put('/targets/:id', wrap((req) => svc.saveTarget(req.body || {}, req.params.id)));
router.delete('/targets/:id', wrap((req) => svc.deleteTarget(req.params.id)));
router.post('/targets/:id/probe', wrap((req) => svc.enqueueJob(req.params.id, 'probe', req.user?.username)));

// ---- Phase 1: inventory runs + drift report (read-only)
const wrapAsync = (fn) => async (req, res) => {
  try {
    const out = await fn(req, res);
    if (out !== undefined) res.json(out);
  } catch (err) {
    const status = err instanceof svc.DiscoveryError ? err.status : 500;
    if (status === 500) console.error('[Discovery]', err);
    res.status(status).json({ error: status === 500 ? 'Internal error' : err.message });
  }
};

router.post('/targets/import-site/:siteId', wrapAsync(async (req) => {
  const r = svc.importTargetsFromSite(req.params.siteId, req.body || {});
  // 8.2.0: the brand rules then set driver and credentials of the new targets
  const ruled = await credrules.applyAfterImport(r.createdIds);
  return { ...r, ruled: ruled.changed, errors: [...r.errors, ...ruled.errors] };
}));

// 8.2.0: credentials and driver by brand
router.get('/credential-rules', wrap(() => credrules.getRules()));
router.put('/credential-rules', wrap((req) => credrules.updateRules(req.body || {})));
router.post('/credential-rules/plan', wrapAsync((req) => credrules.plan({ siteId: req.body?.siteId || null, targetIds: req.body?.targetIds || null })));
router.post('/credential-rules/apply', wrapAsync((req) => credrules.apply({ siteId: req.body?.siteId || null, targetIds: req.body?.targetIds })));
// NetBox device search for linking a target by hand (read-only)
router.get('/netbox-devices', wrapAsync(async (req) => {
  try {
    return await searchNetboxDevices(req.query.q);
  } catch (err) {
    throw new svc.DiscoveryError(err.status === 400 ? err.message : `NetBox search failed: ${err.message}`, err.status === 400 ? 400 : 502);
  }
}));
router.get('/runs', wrap((req) => inventory.listRuns(req.query.limit)));
router.post('/runs', wrap((req) => inventory.startRun(req.body || {}, req.user?.username)));
router.get('/runs/:id', wrap((req) => inventory.getRun(req.params.id)));
router.post('/runs/:id/cancel', wrap((req) => inventory.cancelRun(req.params.id)));
router.get('/runs/:id/report', wrapAsync((req) => inventory.buildReport(req.params.id, { refresh: req.query.refresh === '1' })));
router.get('/runs/:id/report.csv', wrapAsync(async (req, res) => {
  const report = await inventory.buildReport(req.params.id);
  const stamp = new Date(report.generatedAt).toISOString().slice(0, 16).replace(/[:T]/g, '-');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="topoforge-inventory-${stamp}.csv"`);
  res.send(inventory.reportToCsv(report));
  return undefined;
}));

// ---- Phase 2: change sets (review, approve, apply to NetBox)
const changesets = require('./changeset.service');
router.get('/policies', wrap(() => changesets.getPolicies()));
router.put('/policies', wrap((req) => changesets.updatePolicies(req.body || {})));
router.get('/changesets', wrap((req) => changesets.listChangesets(req.query.limit)));
router.post('/changesets', wrapAsync((req) => changesets.createChangeset(String(req.body?.runId || ''), req.user?.username)));
router.get('/changesets/:id', wrap((req) => changesets.getChangeset(req.params.id)));
router.post('/changesets/:id/decide', wrap((req) => changesets.decide(req.params.id, req.body || {}, req.user?.username)));
router.post('/changesets/:id/discard', wrap((req) => changesets.discard(req.params.id)));
// 8.1.0: Apply in the background (progress, retries, next sets of the run)
router.post('/changesets/:id/apply-job', wrap((req) =>
  applyJobs.startJob(req.params.id, { continueSets: Boolean(req.body?.continueSets) }, { username: req.user?.username, role: req.user?.role, ip: req.ip })
));
router.get('/apply-jobs', wrap((req) => applyJobs.listJobs(req.query.limit)));
router.get('/apply-jobs/:id', wrap((req) => applyJobs.getJob(req.params.id)));
router.post('/apply-jobs/:id/cancel', wrap((req) => applyJobs.cancelJob(req.params.id)));

// 8.1.0: everything running (or finished in the last 15 minutes), for the activity bar
router.get('/activity', wrap(() => {
  const since = Date.now() - 15 * 60 * 1000;
  const recent = (status, at) => ['running', 'queued'].includes(status) || (at || 0) >= since;
  return {
    applies: applyJobs.listJobs(5).filter((j) => recent(j.status, j.finishedAt || j.updatedAt)),
    runs: inventory.listRuns(5).filter((r) => recent(r.status, r.finishedAt || r.createdAt)),
    sweeps: newdev.listSweeps(5).filter((s) => recent(s.status, s.finishedAt || s.createdAt)),
    deviceReads: devicesync.list(10).filter((d) => recent(['reading', 'applying', 'refreshing'].includes(d.status) ? 'running' : d.status, d.finishedAt || d.updatedAt)),
    siteSyncs: require('../../services/siteSync.service').recentForActivity(),
    scheduleRuns: schedules.recentRuns(),
    at: Date.now()
  };
}));

// ---- Phase 6: schedules, alerts, automation settings
router.get('/schedules', wrap(() => schedules.list()));
router.put('/schedules/:siteId', wrap((req) => schedules.update(req.params.siteId, req.body || {}, req.user?.username)));
router.post('/schedules/:siteId/run', wrap((req) => schedules.runSite(req.params.siteId, 'manual', req.user?.username)));
router.get('/schedules/:siteId/history', wrap((req) => schedules.history(req.params.siteId, req.query.limit)));
router.get('/automation', wrap(() => automation.getAutomation()));
router.put('/automation', wrap((req) => {
  const out = automation.updateAutomation(req.body || {});
  alerts.checkStale();
  // 9.7.1: new config retention applies at once
  if (req.body?.configKeepDays !== undefined || req.body?.configKeepMin !== undefined) {
    try { require('../configs/configs.service').prune(); } catch (err) { console.error('[Configs] retention:', err.message); }
  }
  return out;
}));
router.get('/alerts', wrap((req) => alerts.list({ status: req.query.status || 'active', limit: req.query.limit })));
router.get('/alerts/summary', wrap(() => alerts.summary()));
router.post('/alerts/ack-all', wrap((req) => alerts.ackAll(req.user?.username)));
router.post('/alerts/check', wrap(() => {
  alerts.checkStale();
  alerts.checkNewDevices();
  return alerts.summary();
}));
router.post('/alerts/:id/ack', wrap((req) => alerts.ack(req.params.id, req.user?.username)));

// 8.4.0: "Read device now" from the topology
router.post('/device-reads', wrap((req) => devicesync.start(req.body?.nodeId, { username: req.user?.username, role: req.user?.role, ip: req.ip })));
router.get('/device-reads', wrap((req) => devicesync.list(req.query.limit)));
router.get('/device-reads/:id', wrap((req) => devicesync.get(req.params.id)));

router.post('/changesets/:id/apply', wrapAsync((req) =>
  changesets.applyChangeset(req.params.id, { username: req.user?.username, role: req.user?.role, ip: req.ip })
));

// ---- Phase 5: new devices (inbox, allowed subnets, sweeps, approval)
const who = (req) => ({ username: req.user?.username, role: req.user?.role, ip: req.ip });
router.get('/newdevices/scope', wrap(() => newdev.getScope()));
router.put('/newdevices/scope', wrap((req) => newdev.updateScope(req.body || {})));
router.get('/newdevices/candidates', wrap((req) => newdev.listCandidates(req.query.status || 'pending')));
router.post('/newdevices/candidates/:id/ignore', wrap((req) => newdev.setStatus(req.params.id, 'ignored', req.user?.username)));
router.post('/newdevices/candidates/:id/unignore', wrap((req) => newdev.setStatus(req.params.id, 'pending', req.user?.username)));
router.post('/newdevices/candidates/:id/probe', wrap((req) => newdev.probeCandidate(req.params.id, req.user?.username)));
router.get('/newdevices/candidates/:id/suggest', wrapAsync(async (req) => {
  try {
    return await newdev.suggest(req.params.id);
  } catch (err) {
    if (err instanceof svc.DiscoveryError) throw err;
    throw new svc.DiscoveryError(`NetBox read failed: ${err.message}`, 502);
  }
}));
router.post('/newdevices/candidates/:id/approve', wrapAsync(async (req) => {
  try {
    return await newdev.approve(req.params.id, req.body || {}, who(req));
  } catch (err) {
    if (err instanceof svc.DiscoveryError) throw err;
    throw new svc.DiscoveryError(`NetBox error: ${err.message}`, 502);
  }
}));
router.get('/newdevices/netbox-options', wrapAsync(async (req) => {
  try {
    return await newdev.netboxOptions({ refresh: req.query.refresh === '1' });
  } catch (err) {
    throw new svc.DiscoveryError(`NetBox read failed: ${err.message}`, 502);
  }
}));
router.get('/newdevices/sweeps', wrap((req) => newdev.listSweeps(req.query.limit)));
router.get('/newdevices/sweeps/:id', wrap((req) => newdev.getSweep(req.params.id)));
router.post('/newdevices/sweeps', wrap((req) => newdev.startSweep({ cidr: req.body?.cidr, siteId: req.body?.siteId }, req.user?.username)));
router.post('/newdevices/sweeps/:id/cancel', wrap((req) => newdev.cancelSweep(req.params.id)));

router.get('/jobs', wrap((req) => svc.listJobs({ targetId: req.query.targetId, limit: req.query.limit })));
router.get('/jobs/:id', wrap((req) => {
  const job = svc.getJob(req.params.id, { withResult: true });
  if (!job) throw new svc.DiscoveryError('Job not found', 404);
  return job;
}));

// ------------------------------------------------------------------ collector API (/api/internal/collector)
// Only the local collector process may call this:
//  * shared token (env TOPOFORGE_COLLECTOR_TOKEN or <config dir>/collector.token, 0600)
//  * direct loopback connection - requests relayed by nginx carry X-Real-IP/X-Forwarded-For and are refused,
//    so the endpoint is unreachable from the network even though nginx proxies /api/.
const collectorRouter = express.Router();
let collectorToken = null;
function getCollectorToken() {
  if (!collectorToken) {
    collectorToken = process.env.TOPOFORGE_COLLECTOR_TOKEN || getOrCreateConfigSecret('collector.token');
  }
  return collectorToken;
}
try {
  getCollectorToken(); // create the token file at startup so the collector can read it
} catch (err) {
  console.error('[Discovery] Cannot create collector token:', err.message);
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
function requireLocalCollector(req, res, next) {
  const remote = req.socket?.remoteAddress || '';
  const proxied = req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['forwarded'];
  const sent = Buffer.from(String(req.headers['x-collector-token'] || ''));
  const expected = Buffer.from(getCollectorToken());
  const tokenOk = sent.length === expected.length && crypto.timingSafeEqual(sent, expected);
  if (!LOOPBACK.has(remote) || proxied || !tokenOk) {
    return res.status(404).json({ error: 'Not found' }); // do not advertise the endpoint
  }
  return next();
}
collectorRouter.use(requireLocalCollector);

collectorRouter.post('/lease', (req, res) => {
  const collectorId = String(req.body?.collector_id || '').slice(0, 120);
  if (!collectorId) return res.status(400).json({ error: 'collector_id required' });
  const caps = Array.isArray(req.body?.capabilities) ? req.body.capabilities.map(String) : [];
  svc.touchCollector(collectorId, req.body?.version, caps);
  let payload = svc.leaseJob(collectorId, caps);
  // 9.7.0: configuration backups (collector >= 0.6.0 advertises "config")
  if (!payload && caps.includes('config')) payload = require('../configs/configs.service').lease(collectorId);
  // Phase 5: device jobs first, then a subnet sweep (collector >= 0.5.0 advertises "sweep")
  if (!payload && caps.includes('sweep')) payload = newdev.leaseSweep(collectorId);
  return res.json({ job_payload: payload });
});

collectorRouter.post('/jobs/:id/result', (req, res) => {
  try {
    const collectorId = String(req.body?.collector_id || '');
    svc.touchCollector(collectorId);
    const configs = require('../configs/configs.service');
    if (configs.isConfigJob(req.params.id)) {
      const cj = configs.complete(req.params.id, collectorId, {
        status: req.body?.status === 'done' ? 'done' : 'failed',
        data: req.body?.data,
        error: req.body?.error
      });
      return res.json({ success: true, status: cj.status });
    }
    const job = svc.completeJob(req.params.id, collectorId, {
      status: req.body?.status === 'done' ? 'done' : 'failed',
      data: req.body?.data,
      error: req.body?.error
    });
    res.json({ success: true, status: job.status });
  } catch (err) {
    const status = err instanceof svc.DiscoveryError ? err.status : 500;
    if (status === 500) console.error('[Discovery] result', err);
    res.status(status).json({ error: err.message });
  }
});

collectorRouter.post('/sweeps/:id/result', async (req, res) => {
  try {
    const collectorId = String(req.body?.collector_id || '');
    svc.touchCollector(collectorId);
    const sweep = await newdev.completeSweep(req.params.id, collectorId, {
      status: req.body?.status === 'done' ? 'done' : 'failed',
      data: req.body?.data,
      error: req.body?.error
    });
    res.json({ success: true, status: sweep.status });
  } catch (err) {
    const status = err instanceof svc.DiscoveryError ? err.status : 500;
    if (status === 500) console.error('[Discovery] sweep result', err);
    res.status(status).json({ error: err.message });
  }
});

module.exports = { router, collectorRouter };
