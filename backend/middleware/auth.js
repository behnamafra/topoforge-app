const crypto = require('crypto');
const { db } = require('../db/database');
const { getSetting, setSetting } = require('../services/settings.service');

const getAuthSecret = () => {
  let secret = getSetting('auth_secret', '');
  if (!secret) {
    secret = crypto.randomBytes(32).toString('hex');
    setSetting('auth_secret', secret);
  }
  return secret;
};

const AUTH_SECRET = getAuthSecret();

// ---- Sessions: sign-out after inactivity -------------------------------------------------
// Every sign-in creates a row; the token carries its id (sid). The browser reports real user
// activity (keyboard, mouse, touch) at most once a minute via POST /api/auth/activity; background
// polling does not count. requireAuth ends a session that has been idle longer than the limit.
db.exec(`
  CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY,
    userId TEXT NOT NULL,
    createdAt INTEGER NOT NULL,
    lastActivity INTEGER NOT NULL,
    endedAt INTEGER DEFAULT NULL,
    endReason TEXT DEFAULT NULL,
    ipAddress TEXT DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(userId);
`);

const TOKEN_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const IDLE_DEFAULT_MIN = 30;
const IDLE_MAX_MIN = 1440;
// The browser signs out at the limit; the server allows this much more, because activity is
// reported at most once a minute and a request may already be on its way.
const SERVER_GRACE_MS = 2 * 60 * 1000;

/** Minutes of inactivity before sign-out; 0 = never. */
const getIdleMinutes = () => {
  const raw = getSetting('session_idle_minutes', '');
  if (raw === '') return IDLE_DEFAULT_MIN;
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n < 0) return IDLE_DEFAULT_MIN;
  return Math.min(n, IDLE_MAX_MIN);
};

const setIdleMinutes = (minutes) => {
  const n = Math.floor(Number(minutes));
  if (!Number.isFinite(n) || n < 0 || n > IDLE_MAX_MIN || (n > 0 && n < 5)) {
    throw new Error(`Inactivity limit must be 0 (never) or 5-${IDLE_MAX_MIN} minutes`);
  }
  setSetting('session_idle_minutes', String(n));
  return n;
};

const createSession = (user, ipAddress = '') => {
  const now = Date.now();
  // housekeeping: sessions whose tokens have expired anyway
  db.prepare('DELETE FROM auth_sessions WHERE createdAt < ?').run(now - TOKEN_LIFETIME_MS - 24 * 60 * 60 * 1000);
  const id = crypto.randomUUID();
  db.prepare('INSERT INTO auth_sessions (id, userId, createdAt, lastActivity, ipAddress) VALUES (?, ?, ?, ?, ?)')
    .run(id, user.id, now, now, String(ipAddress || ''));
  return id;
};

const touchSession = (sid) => {
  const now = Date.now();
  db.prepare('UPDATE auth_sessions SET lastActivity = ? WHERE id = ? AND endedAt IS NULL').run(now, sid);
  return now;
};

const endSession = (sid, reason) => {
  db.prepare('UPDATE auth_sessions SET endedAt = ?, endReason = ? WHERE id = ? AND endedAt IS NULL')
    .run(Date.now(), String(reason || 'logout'), sid);
};

// 9.6.0: end every open session of a user (password changed, admin action, "sign out other devices")
const endUserSessions = (userId, { exceptSid = null, reason = 'ended' } = {}) => {
  const r = db.prepare('UPDATE auth_sessions SET endedAt = ?, endReason = ? WHERE userId = ? AND endedAt IS NULL AND id != ?')
    .run(Date.now(), String(reason), String(userId), String(exceptSid || ''));
  return r.changes;
};

/** open sessions of a user whose token has not expired yet, newest activity first */
const listUserSessions = (userId) => {
  const since = Date.now() - TOKEN_LIFETIME_MS;
  return db.prepare('SELECT id, createdAt, lastActivity, ipAddress FROM auth_sessions WHERE userId = ? AND endedAt IS NULL AND createdAt > ? ORDER BY lastActivity DESC')
    .all(String(userId), since);
};

const hashPassword = (password) => {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
};

const verifyPassword = (password, storedHash) => {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const keyBuf = Buffer.from(keyHex, 'hex');
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  if (keyBuf.length !== derivedBuf.length) return false;
  return crypto.timingSafeEqual(keyBuf, derivedBuf);
};

const signToken = (user, sid) => {
  const payload = {
    id: user.id,
    username: user.username,
    role: user.role,
    sid,
    exp: Date.now() + TOKEN_LIFETIME_MS // 7 days, unless idle sign-out ends it earlier
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', AUTH_SECRET)
    .update(encodedPayload)
    .digest('base64url');
  return `${encodedPayload}.${signature}`;
};

const verifyToken = (token) => {
  if (!token || !token.includes('.')) return null;
  const [encodedPayload, signature] = token.split('.');
  const expectedSig = crypto
    .createHmac('sha256', AUTH_SECRET)
    .update(encodedPayload)
    .digest('base64url');

  const sigBuf = Buffer.from(signature);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
    if (!payload.exp || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
};

// Seed default admin account on first startup if users table is empty
const seedDefaultAdmin = () => {
  const existingUserCount = db.prepare('SELECT COUNT(*) as count FROM users').get().count;
  if (existingUserCount === 0) {
    db.prepare(
      'INSERT INTO users (id, username, passwordHash, role, createdAt) VALUES (?, ?, ?, ?, ?)'
    ).run(crypto.randomUUID(), 'admin', hashPassword('admin123'), 'admin', Date.now());
    console.log('Seeded default admin account -> username: admin | password: admin123');
  }
};

const requireAuth = (req, res, next) => {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  const decoded = verifyToken(token);

  if (!decoded) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  // tokens from before 7.1.0 carry no session id: sign in once more
  if (!decoded.sid) {
    return res.status(401).json({ error: 'Please sign in again', code: 'SESSION_ENDED' });
  }

  const dbUser = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(decoded.id);
  if (!dbUser) {
    return res.status(401).json({ error: 'User account no longer exists' });
  }

  const session = db.prepare('SELECT * FROM auth_sessions WHERE id = ? AND userId = ?').get(decoded.sid, decoded.id);
  if (!session || session.endedAt) {
    const idle = session?.endReason === 'idle';
    const why = {
      password_changed: 'Your password was changed. Please sign in again.',
      ended_by_admin: 'An administrator ended your session. Please sign in again.',
      signed_out_elsewhere: 'You signed out this device from another session. Please sign in again.'
    }[session?.endReason];
    return res.status(401).json({
      error: idle ? 'Signed out after inactivity' : why || 'Session ended. Please sign in again.',
      code: idle ? 'SESSION_IDLE' : 'SESSION_ENDED'
    });
  }

  const idleMin = getIdleMinutes();
  if (idleMin > 0 && Date.now() - session.lastActivity > idleMin * 60 * 1000 + SERVER_GRACE_MS) {
    endSession(session.id, 'idle');
    // lazy require: auditLog.service requires the database module too
    require('../services/auditLog.service').recordAuditLog({
      username: dbUser.username,
      userRole: dbUser.role,
      ipAddress: req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.socket?.remoteAddress || '',
      category: 'auth',
      action: 'SESSION_IDLE',
      targetName: dbUser.username,
      details: `Signed out after ${idleMin} min of inactivity`
    });
    return res.status(401).json({ error: 'Signed out after inactivity', code: 'SESSION_IDLE' });
  }

  req.user = dbUser;
  req.session = session;
  next();
};

const requireAdmin = (req, res, next) => {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin privileges required for this action' });
  }
  next();
};

module.exports = {
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  seedDefaultAdmin,
  requireAuth,
  requireAdmin,
  getIdleMinutes,
  setIdleMinutes,
  createSession,
  touchSession,
  endSession,
  endUserSessions,
  listUserSessions
};