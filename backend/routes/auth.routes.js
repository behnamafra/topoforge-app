const express = require('express');
const { db } = require('../db/database');
const {
  verifyPassword, signToken, requireAuth, requireAdmin,
  getIdleMinutes, setIdleMinutes, createSession, touchSession, endSession, endUserSessions, listUserSessions
} = require('../middleware/auth');
const { normalizeIp } = require('../services/auditLog.service');

const clientIp = (req) => normalizeIp(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.socket?.remoteAddress || '');
const sessionInfo = (lastActivity) => ({ idleMinutes: getIdleMinutes(), lastActivity });

const router = express.Router();

// POST /api/auth/login
router.post('/login', (req, res) => {
  const username = (req.body.username || '').trim();
  const password = req.body.password || '';

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required' });
  }

  const user = db.prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?)').get(username);
  if (!user || !verifyPassword(password, user.passwordHash)) {
    return res.status(401).json({ error: 'Invalid username or password' });
  }

  const sid = createSession(user, clientIp(req));
  const token = signToken(user, sid);
  res.json({
    token,
    user: { id: user.id, username: user.username, role: user.role },
    session: sessionInfo(Date.now())
  });
});

// GET /api/auth/me  (opening or reloading the page counts as activity)
router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user, session: sessionInfo(touchSession(req.session.id)) });
});

// POST /api/auth/activity  - the browser saw keyboard/mouse/touch input (sent at most once a minute)
router.post('/activity', requireAuth, (req, res) => {
  res.json(sessionInfo(touchSession(req.session.id)));
});

// POST /api/auth/logout  { reason?: 'idle' }
router.post('/logout', requireAuth, (req, res) => {
  const reason = req.body?.reason === 'idle' ? 'idle' : 'logout';
  endSession(req.session.id, reason);
  res.json({ ok: true });
});

// 9.6.0: the caller's own open sessions, and "sign out other devices"
router.get('/sessions', requireAuth, (req, res) => {
  res.json({ sessions: listUserSessions(req.user.id).map((s) => ({ ...s, current: s.id === req.session.id })) });
});

router.post('/logout-others', requireAuth, (req, res) => {
  const ended = endUserSessions(req.user.id, { exceptSid: req.session.id, reason: 'signed_out_elsewhere' });
  require('../services/auditLog.service').recordAuditLog({
    username: req.user.username, userRole: req.user.role,
    ipAddress: req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.socket?.remoteAddress || '',
    category: 'auth', action: 'SESSIONS_ENDED', targetName: req.user.username, details: `Signed out ${ended} other session(s)`
  });
  res.json({ ended });
});

// Admin: sign-out after inactivity
router.get('/session-settings', requireAuth, requireAdmin, (req, res) => {
  res.json({ idleMinutes: getIdleMinutes() });
});

router.put('/session-settings', requireAuth, requireAdmin, (req, res) => {
  try {
    res.json({ idleMinutes: setIdleMinutes(req.body?.idleMinutes) });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;