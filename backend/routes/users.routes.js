const express = require('express');
const crypto = require('crypto');
const { db } = require('../db/database');
const { hashPassword, requireAuth, requireAdmin, endUserSessions, listUserSessions } = require('../middleware/auth');
const { recordAuditLog } = require('../services/auditLog.service');

const clientIp = (req) => req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.socket?.remoteAddress || '';

const router = express.Router();

// All routes under /api/users require Admin privileges
router.use(requireAuth, requireAdmin);

// GET /api/users
router.get('/', (req, res) => {
  const users = db
    .prepare('SELECT id, username, role, createdAt FROM users ORDER BY createdAt ASC')
    .all();
  // 9.6.0: how many devices each user is signed in on
  res.json(users.map((u) => ({ ...u, activeSessions: listUserSessions(u.id).length })));
});

// POST /api/users
router.post('/', (req, res) => {
  const username = (req.body.username || '').trim();
  const password = req.body.password || '';
  const role = req.body.role === 'admin' ? 'admin' : 'viewer';

  if (!username || username.length < 2) {
    return res.status(400).json({ error: 'Username must be at least 2 characters' });
  }
  if (!password || password.length < 4) {
    return res.status(400).json({ error: 'Password must be at least 4 characters' });
  }
  if (req.body.confirmPassword !== undefined && req.body.confirmPassword !== password) {
    return res.status(400).json({ error: 'Passwords do not match' });
  }

  const existing = db.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?)').get(username);
  if (existing) {
    return res.status(409).json({ error: 'Username already exists' });
  }

  const newUser = {
    id: crypto.randomUUID(),
    username,
    role,
    createdAt: Date.now()
  };

  db.prepare(
    'INSERT INTO users (id, username, passwordHash, role, createdAt) VALUES (?, ?, ?, ?, ?)'
  ).run(newUser.id, newUser.username, hashPassword(password), newUser.role, newUser.createdAt);

  res.json({ success: true, user: newUser });
});

// PUT /api/users/:id
router.put('/:id', (req, res) => {
  const targetUser = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!targetUser) {
    return res.status(404).json({ error: 'User not found' });
  }

  const newRole = req.body.role ? (req.body.role === 'admin' ? 'admin' : 'viewer') : targetUser.role;
  const newPassword = req.body.password;

  if (targetUser.role === 'admin' && newRole !== 'admin') {
    const adminCount = db.prepare("SELECT COUNT(*) as count FROM users WHERE role = 'admin'").get().count;
    if (adminCount <= 1) {
      return res.status(400).json({ error: 'Cannot demote the last remaining admin' });
    }
  }

  if (newPassword && newPassword.trim().length > 0) {
    if (newPassword.length < 4) {
      return res.status(400).json({ error: 'Password must be at least 4 characters' });
    }
    if (req.body.confirmPassword !== undefined && req.body.confirmPassword !== newPassword) {
      return res.status(400).json({ error: 'Passwords do not match' });
    }
    db.prepare('UPDATE users SET role = ?, passwordHash = ? WHERE id = ?').run(
      newRole,
      hashPassword(newPassword),
      req.params.id
    );
    // 9.6.0: a new password ends the user's other sessions (the admin's own current session stays)
    const ended = endUserSessions(req.params.id, { exceptSid: req.user.id === req.params.id ? req.session.id : null, reason: 'password_changed' });
    if (ended) res.locals.sessionsEnded = ended;
  } else {
    db.prepare('UPDATE users SET role = ? WHERE id = ?').run(newRole, req.params.id);
  }

  res.json({ success: true, sessionsEnded: res.locals.sessionsEnded || 0 });
});

// 9.6.0: GET /api/users/:id/sessions - open sessions of a user
router.get('/:id/sessions', (req, res) => {
  const u = db.prepare('SELECT id FROM users WHERE id = ?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'User not found' });
  res.json({ sessions: listUserSessions(u.id).map((s) => ({ ...s, current: s.id === req.session.id })) });
});

// 9.6.0: POST /api/users/:id/end-sessions - sign the user out everywhere (never the caller's own current session)
router.post('/:id/end-sessions', (req, res) => {
  const u = db.prepare('SELECT id, username FROM users WHERE id = ?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'User not found' });
  const ended = endUserSessions(u.id, { exceptSid: req.session.id, reason: 'ended_by_admin' });
  recordAuditLog({
    username: req.user.username, userRole: req.user.role, ipAddress: clientIp(req), category: 'auth',
    action: 'SESSIONS_ENDED', targetName: u.username, details: `${ended} session(s) ended by an administrator`
  });
  res.json({ ended });
});

// DELETE /api/users/:id
router.delete('/:id', (req, res) => {
  if (req.user.id === req.params.id) {
    return res.status(400).json({ error: 'You cannot delete your own active account' });
  }

  const targetUser = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!targetUser) {
    return res.status(404).json({ error: 'User not found' });
  }

  if (targetUser.role === 'admin') {
    const adminCount = db.prepare("SELECT COUNT(*) as count FROM users WHERE role = 'admin'").get().count;
    if (adminCount <= 1) {
      return res.status(400).json({ error: 'Cannot delete the last remaining admin' });
    }
  }

  db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  res.json({ success: true });
});

module.exports = router;