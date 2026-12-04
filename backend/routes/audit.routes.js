const express = require('express');
const { db } = require('../db/database');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { recordAuditLog } = require('../services/auditLog.service');

const router = express.Router();

router.get('/', requireAuth, requireAdmin, (req, res) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    const category = String(req.query.category || 'all').trim().toLowerCase();
    const limit = Math.min(500, Math.max(10, Number(req.query.limit) || 100));
    const offset = Math.max(0, Number(req.query.offset) || 0);

    const conditions = [];
    const params = [];

    if (category && category !== 'all') {
      conditions.push('LOWER(category) = ?');
      params.push(category);
    }

    if (q) {
      conditions.push(
        '(LOWER(username) LIKE ? OR LOWER(targetName) LIKE ? OR LOWER(siteName) LIKE ? OR LOWER(details) LIKE ? OR LOWER(ipAddress) LIKE ? OR LOWER(action) LIKE ?)'
      );
      const pattern = `%${q}%`;
      params.push(pattern, pattern, pattern, pattern, pattern, pattern);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const total = db
      .prepare(`SELECT COUNT(*) as count FROM audit_logs ${whereClause}`)
      .get(...params).count;

    const logs = db
      .prepare(
        `SELECT * FROM audit_logs ${whereClause} ORDER BY createdAt DESC LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset);

    const since24h = Date.now() - 24 * 60 * 60 * 1000;
    const stats = {
      totalAll: db.prepare('SELECT COUNT(*) as count FROM audit_logs').get().count,
      last24h: db
        .prepare('SELECT COUNT(*) as count FROM audit_logs WHERE createdAt >= ?')
        .get(since24h).count,
      sshSessions: db
        .prepare("SELECT COUNT(*) as count FROM audit_logs WHERE category = 'ssh' AND action = 'SSH_CONNECT'")
        .get().count
    };

    res.json({ logs, total, stats });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to fetch audit logs' });
  }
});

router.delete('/', requireAuth, requireAdmin, (req, res) => {
  try {
    db.prepare('DELETE FROM audit_logs').run();
    recordAuditLog({
      username: req.user.username,
      userRole: req.user.role,
      ipAddress: req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '',
      category: 'system',
      action: 'PURGE',
      targetName: 'audit_logs',
      details: `Cleared audit log history`
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to clear audit logs' });
  }
});

module.exports = router;
