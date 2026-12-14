#!/usr/bin/env bash
# TopoForge 7.1.0 - sign out after inactivity
#
#  What      Users are signed out when there has been no keyboard, mouse or touch input for a
#            set time (default 30 minutes; admin setting, 0 = never, e.g. for wall displays).
#            One minute before, a dialog counts down: "Stay signed in" / "Sign out now".
#            All open tabs share the timer and sign out together. The login screen says why.
#  Server    Every sign-in is a session (table auth_sessions). The browser reports activity at
#            most once a minute (POST /api/auth/activity); polling and sync do not count.
#            The server ends sessions idle longer than the limit (+2 min grace), so a closed tab
#            or a sleeping laptop cannot keep a session alive. Sign Out now ends the session on
#            the server too (before, the token stayed valid for 7 days).
#  Audit     LOGOUT, SESSION_IDLE, and changes of the limit. Activity reports are not logged.
#  UI        User Management (admin): "Sign out after inactivity (minutes)".
#  Upgrade   Tokens from older versions have no session: everyone signs in once after upgrade.
#  Version   backend + frontend package.json -> 7.1.0, entry in CHANGELOG.md.
#
# Requires: topoforge-webssh-hardening.sh applied. No new packages.
# Usage:    cd ~/topoforge-app && bash topoforge-idle-signout.sh
set -euo pipefail
cd "${1:-$(pwd)}"
NEW_VERSION="7.1.0"

[[ -f backend/server.js && -d frontend/src ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
[[ -f backend/services/webSshPolicy.service.js ]] \
  || { echo "ERROR: apply topoforge-webssh-hardening.sh first (webSshPolicy.service.js missing)." >&2; exit 1; }
if [[ -f frontend/src/hooks/useIdleSignOut.js ]]; then echo "Already applied (useIdleSignOut.js exists)."; exit 0; fi

BACKUP_DIR=".patch-backup-idle-$(date +%Y%m%d-%H%M%S)"
FILES=(
       backend/middleware/auth.js
       backend/routes/auth.routes.js
       backend/services/auditLog.service.js
       frontend/src/App.jsx
       frontend/src/api/client.js
       frontend/src/components/auth/LoginScreen.jsx
       frontend/src/components/modals/UsersModal.jsx
       frontend/src/hooks/useAuth.js
       backend/package.json frontend/package.json)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff --git a/backend/middleware/auth.js b/backend/middleware/auth.js
index 8e642d8..c21dcb1 100644
--- a/backend/middleware/auth.js
+++ b/backend/middleware/auth.js
@@ -13,6 +13,69 @@ const getAuthSecret = () => {
 
 const AUTH_SECRET = getAuthSecret();
 
+// ---- Sessions: sign-out after inactivity -------------------------------------------------
+// Every sign-in creates a row; the token carries its id (sid). The browser reports real user
+// activity (keyboard, mouse, touch) at most once a minute via POST /api/auth/activity; background
+// polling does not count. requireAuth ends a session that has been idle longer than the limit.
+db.exec(`
+  CREATE TABLE IF NOT EXISTS auth_sessions (
+    id TEXT PRIMARY KEY,
+    userId TEXT NOT NULL,
+    createdAt INTEGER NOT NULL,
+    lastActivity INTEGER NOT NULL,
+    endedAt INTEGER DEFAULT NULL,
+    endReason TEXT DEFAULT NULL,
+    ipAddress TEXT DEFAULT ''
+  );
+  CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(userId);
+`);
+
+const TOKEN_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
+const IDLE_DEFAULT_MIN = 30;
+const IDLE_MAX_MIN = 1440;
+// The browser signs out at the limit; the server allows this much more, because activity is
+// reported at most once a minute and a request may already be on its way.
+const SERVER_GRACE_MS = 2 * 60 * 1000;
+
+/** Minutes of inactivity before sign-out; 0 = never. */
+const getIdleMinutes = () => {
+  const raw = getSetting('session_idle_minutes', '');
+  if (raw === '') return IDLE_DEFAULT_MIN;
+  const n = Math.floor(Number(raw));
+  if (!Number.isFinite(n) || n < 0) return IDLE_DEFAULT_MIN;
+  return Math.min(n, IDLE_MAX_MIN);
+};
+
+const setIdleMinutes = (minutes) => {
+  const n = Math.floor(Number(minutes));
+  if (!Number.isFinite(n) || n < 0 || n > IDLE_MAX_MIN || (n > 0 && n < 5)) {
+    throw new Error(`Inactivity limit must be 0 (never) or 5-${IDLE_MAX_MIN} minutes`);
+  }
+  setSetting('session_idle_minutes', String(n));
+  return n;
+};
+
+const createSession = (user, ipAddress = '') => {
+  const now = Date.now();
+  // housekeeping: sessions whose tokens have expired anyway
+  db.prepare('DELETE FROM auth_sessions WHERE createdAt < ?').run(now - TOKEN_LIFETIME_MS - 24 * 60 * 60 * 1000);
+  const id = crypto.randomUUID();
+  db.prepare('INSERT INTO auth_sessions (id, userId, createdAt, lastActivity, ipAddress) VALUES (?, ?, ?, ?, ?)')
+    .run(id, user.id, now, now, String(ipAddress || ''));
+  return id;
+};
+
+const touchSession = (sid) => {
+  const now = Date.now();
+  db.prepare('UPDATE auth_sessions SET lastActivity = ? WHERE id = ? AND endedAt IS NULL').run(now, sid);
+  return now;
+};
+
+const endSession = (sid, reason) => {
+  db.prepare('UPDATE auth_sessions SET endedAt = ?, endReason = ? WHERE id = ? AND endedAt IS NULL')
+    .run(Date.now(), String(reason || 'logout'), sid);
+};
+
 const hashPassword = (password) => {
   const salt = crypto.randomBytes(16).toString('hex');
   const hash = crypto.scryptSync(password, salt, 64).toString('hex');
@@ -28,12 +91,13 @@ const verifyPassword = (password, storedHash) => {
   return crypto.timingSafeEqual(keyBuf, derivedBuf);
 };
 
-const signToken = (user) => {
+const signToken = (user, sid) => {
   const payload = {
     id: user.id,
     username: user.username,
     role: user.role,
-    exp: Date.now() + 7 * 24 * 60 * 60 * 1000 // 7 days
+    sid,
+    exp: Date.now() + TOKEN_LIFETIME_MS // 7 days, unless idle sign-out ends it earlier
   };
   const encodedPayload = Buffer.from(JSON.stringify(payload)).toString('base64url');
   const signature = crypto
@@ -85,13 +149,43 @@ const requireAuth = (req, res, next) => {
   if (!decoded) {
     return res.status(401).json({ error: 'Authentication required' });
   }
+  // tokens from before 7.1.0 carry no session id: sign in once more
+  if (!decoded.sid) {
+    return res.status(401).json({ error: 'Please sign in again', code: 'SESSION_ENDED' });
+  }
 
   const dbUser = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(decoded.id);
   if (!dbUser) {
     return res.status(401).json({ error: 'User account no longer exists' });
   }
 
+  const session = db.prepare('SELECT * FROM auth_sessions WHERE id = ? AND userId = ?').get(decoded.sid, decoded.id);
+  if (!session || session.endedAt) {
+    const idle = session?.endReason === 'idle';
+    return res.status(401).json({
+      error: idle ? 'Signed out after inactivity' : 'Session ended. Please sign in again.',
+      code: idle ? 'SESSION_IDLE' : 'SESSION_ENDED'
+    });
+  }
+
+  const idleMin = getIdleMinutes();
+  if (idleMin > 0 && Date.now() - session.lastActivity > idleMin * 60 * 1000 + SERVER_GRACE_MS) {
+    endSession(session.id, 'idle');
+    // lazy require: auditLog.service requires the database module too
+    require('../services/auditLog.service').recordAuditLog({
+      username: dbUser.username,
+      userRole: dbUser.role,
+      ipAddress: req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.socket?.remoteAddress || '',
+      category: 'auth',
+      action: 'SESSION_IDLE',
+      targetName: dbUser.username,
+      details: `Signed out after ${idleMin} min of inactivity`
+    });
+    return res.status(401).json({ error: 'Signed out after inactivity', code: 'SESSION_IDLE' });
+  }
+
   req.user = dbUser;
+  req.session = session;
   next();
 };
 
@@ -109,5 +203,10 @@ module.exports = {
   verifyToken,
   seedDefaultAdmin,
   requireAuth,
-  requireAdmin
+  requireAdmin,
+  getIdleMinutes,
+  setIdleMinutes,
+  createSession,
+  touchSession,
+  endSession
 };
\ No newline at end of file
diff --git a/backend/routes/auth.routes.js b/backend/routes/auth.routes.js
index 5bca8d7..e32ceb8 100644
--- a/backend/routes/auth.routes.js
+++ b/backend/routes/auth.routes.js
@@ -1,6 +1,13 @@
 const express = require('express');
 const { db } = require('../db/database');
-const { verifyPassword, signToken, requireAuth } = require('../middleware/auth');
+const {
+  verifyPassword, signToken, requireAuth, requireAdmin,
+  getIdleMinutes, setIdleMinutes, createSession, touchSession, endSession
+} = require('../middleware/auth');
+const { normalizeIp } = require('../services/auditLog.service');
+
+const clientIp = (req) => normalizeIp(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.socket?.remoteAddress || '');
+const sessionInfo = (lastActivity) => ({ idleMinutes: getIdleMinutes(), lastActivity });
 
 const router = express.Router();
 
@@ -18,16 +25,43 @@ router.post('/login', (req, res) => {
     return res.status(401).json({ error: 'Invalid username or password' });
   }
 
-  const token = signToken(user);
+  const sid = createSession(user, clientIp(req));
+  const token = signToken(user, sid);
   res.json({
     token,
-    user: { id: user.id, username: user.username, role: user.role }
+    user: { id: user.id, username: user.username, role: user.role },
+    session: sessionInfo(Date.now())
   });
 });
 
-// GET /api/auth/me
+// GET /api/auth/me  (opening or reloading the page counts as activity)
 router.get('/me', requireAuth, (req, res) => {
-  res.json({ user: req.user });
+  res.json({ user: req.user, session: sessionInfo(touchSession(req.session.id)) });
+});
+
+// POST /api/auth/activity  - the browser saw keyboard/mouse/touch input (sent at most once a minute)
+router.post('/activity', requireAuth, (req, res) => {
+  res.json(sessionInfo(touchSession(req.session.id)));
+});
+
+// POST /api/auth/logout  { reason?: 'idle' }
+router.post('/logout', requireAuth, (req, res) => {
+  const reason = req.body?.reason === 'idle' ? 'idle' : 'logout';
+  endSession(req.session.id, reason);
+  res.json({ ok: true });
+});
+
+// Admin: sign-out after inactivity
+router.get('/session-settings', requireAuth, requireAdmin, (req, res) => {
+  res.json({ idleMinutes: getIdleMinutes() });
+});
+
+router.put('/session-settings', requireAuth, requireAdmin, (req, res) => {
+  try {
+    res.json({ idleMinutes: setIdleMinutes(req.body?.idleMinutes) });
+  } catch (err) {
+    res.status(400).json({ error: err.message });
+  }
 });
 
 module.exports = router;
\ No newline at end of file
diff --git a/backend/services/auditLog.service.js b/backend/services/auditLog.service.js
index 4ed1882..f38caf7 100644
--- a/backend/services/auditLog.service.js
+++ b/backend/services/auditLog.service.js
@@ -156,6 +156,27 @@ function buildAuditEvent(req, res, preState) {
   const body = req.body && typeof req.body === 'object' ? req.body : {};
 
   // Authentication events
+  if (resource === 'auth' && subPath === 'activity') return null; // heartbeat, not an event
+  if (resource === 'auth' && subPath === 'logout') {
+    if (res.statusCode >= 400) return null;
+    const idle = body.reason === 'idle';
+    return {
+      category: 'auth',
+      action: idle ? 'SESSION_IDLE' : 'LOGOUT',
+      targetName: req.user?.username || '',
+      details: idle ? 'Signed out after inactivity' : 'Signed out'
+    };
+  }
+  if (resource === 'auth' && subPath === 'session-settings') {
+    if (res.statusCode >= 400) return null;
+    const m = Number(body.idleMinutes);
+    return {
+      category: 'settings',
+      action: 'UPDATE',
+      targetName: 'Session timeout',
+      details: m === 0 ? 'Sign-out after inactivity turned off' : `Sign-out after inactivity set to ${m} min`
+    };
+  }
   if (resource === 'auth' && subPath === 'login') {
     const attemptedUser = String(body.username || 'unknown').trim();
     if (res.statusCode < 400) {
diff --git a/frontend/src/App.jsx b/frontend/src/App.jsx
index 7f08d94..8fd64a4 100644
--- a/frontend/src/App.jsx
+++ b/frontend/src/App.jsx
@@ -25,6 +25,8 @@ import { exportSiteAsJson, exportSiteAsSvg, exportSiteAsPng } from './utils/expo
 import { GRID_SIZE, snapValueToGrid, computeSmartSnap, computeAlignedUpdates } from './utils/alignment';
 
 import LoginScreen from './components/auth/LoginScreen';
+import IdleWarning from './components/auth/IdleWarning';
+import { useIdleSignOut } from './hooks/useIdleSignOut';
 import Navbar from './components/layout/Navbar';
 import Sidebar from './components/layout/Sidebar';
 import TopologyCanvas from './components/canvas/TopologyCanvas';
@@ -94,7 +96,10 @@ export default function App() {
     loginError,
     loginSubmitting,
     login,
-    logout
+    logout,
+    idleMinutes,
+    applySessionInfo,
+    signOutNotice
   } = useAuth();
 
   const topology = useTopology({ currentUser, isAdmin, showToast });
@@ -257,8 +262,8 @@ export default function App() {
     [undoRedo]
   );
 
-  const handleLogout = useCallback(() => {
-    logout();
+  const handleLogout = useCallback((reason = 'manual') => {
+    logout(typeof reason === 'string' ? reason : 'manual');
     setShowUsersModal(false);
     setShowNetboxModal(false);
     setShowQuickSearch(false);
@@ -278,6 +283,14 @@ export default function App() {
     setMode('select');
   }, [logout]);
 
+  // Sign-out after inactivity (limit set by an admin in User Management)
+  const idle = useIdleSignOut({
+    enabled: !!currentUser,
+    idleMinutes,
+    onIdle: () => handleLogout('idle'),
+    onSessionInfo: applySessionInfo
+  });
+
   // --- Coordinate Helper ---
   const getScaledCoordinates = useCallback(
     (clientX, clientY) => {
@@ -1745,7 +1758,7 @@ export default function App() {
   }
 
   if (!currentUser) {
-    return <LoginScreen onLogin={login} error={loginError} submitting={loginSubmitting} />;
+    return <LoginScreen onLogin={login} error={loginError} submitting={loginSubmitting} notice={signOutNotice} />;
   }
 
   if (loading) {
@@ -1824,6 +1837,7 @@ export default function App() {
 
   return (
     <div className="flex flex-col h-screen w-full bg-[#1e1e1e] text-neutral-300 font-sans overflow-hidden selection:bg-blue-500/30">
+      <IdleWarning seconds={idle.warningSeconds} onStay={idle.stayActive} onSignOut={() => handleLogout('idle')} />
       <Navbar
         currentUser={currentUser}
         isAdmin={isAdmin}
@@ -2258,6 +2272,7 @@ export default function App() {
 
       {isAdmin && (
         <UsersModal
+          onSessionSettingsChange={applySessionInfo}
           isOpen={showUsersModal}
           currentUser={currentUser}
           setCurrentUser={setCurrentUser}
diff --git a/frontend/src/api/client.js b/frontend/src/api/client.js
index 7d9a116..3bb2762 100644
--- a/frontend/src/api/client.js
+++ b/frontend/src/api/client.js
@@ -20,8 +20,10 @@ export const apiFetch = async (endpoint, options = {}) => {
   const resp = await fetch(`${API_BASE}${endpoint}`, { ...options, headers });
 
   if (resp.status === 401) {
+    let code = '';
+    try { code = (await resp.clone().json()).code || ''; } catch (_) {}
     localStorage.removeItem(TOKEN_STORAGE_KEY);
-    if (onUnauthorizedCallback) onUnauthorizedCallback();
+    if (onUnauthorizedCallback) onUnauthorizedCallback(code === 'SESSION_IDLE' ? 'idle' : 'expired');
     throw new Error('Session expired. Please sign in again.');
   }
 
diff --git a/frontend/src/components/auth/IdleWarning.jsx b/frontend/src/components/auth/IdleWarning.jsx
new file mode 100644
index 0000000..5bb6768
--- /dev/null
+++ b/frontend/src/components/auth/IdleWarning.jsx
@@ -0,0 +1,39 @@
+import React from 'react';
+import { Clock } from 'lucide-react';
+
+/** Shown during the last minute before sign-out after inactivity. */
+export default function IdleWarning({ seconds, onStay, onSignOut }) {
+  if (seconds == null) return null;
+  return (
+    <div className="fixed inset-0 z-[200] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
+      <div role="alertdialog" aria-labelledby="idle-title" className="w-full max-w-sm bg-[#232326] border border-neutral-700 rounded-2xl shadow-2xl p-6 text-neutral-200">
+        <div className="flex items-center gap-3 mb-3">
+          <div className="p-2 rounded-xl bg-amber-500/15 text-amber-400">
+            <Clock className="w-5 h-5" />
+          </div>
+          <h2 id="idle-title" className="text-base font-semibold text-white">Are you still there?</h2>
+        </div>
+        <p className="text-sm text-neutral-400">
+          You will be signed out in{' '}
+          <span className="font-semibold text-white tabular-nums">{seconds}</span>{' '}
+          {seconds === 1 ? 'second' : 'seconds'} because of inactivity.
+        </p>
+        <div className="mt-5 flex gap-2 justify-end">
+          <button
+            onClick={onSignOut}
+            className="px-3.5 py-2 text-xs rounded-lg border border-neutral-700 text-neutral-300 hover:bg-neutral-800"
+          >
+            Sign out now
+          </button>
+          <button
+            autoFocus
+            onClick={onStay}
+            className="px-3.5 py-2 text-xs rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-semibold"
+          >
+            Stay signed in
+          </button>
+        </div>
+      </div>
+    </div>
+  );
+}
diff --git a/frontend/src/components/auth/LoginScreen.jsx b/frontend/src/components/auth/LoginScreen.jsx
index 6eae711..9a8419e 100644
--- a/frontend/src/components/auth/LoginScreen.jsx
+++ b/frontend/src/components/auth/LoginScreen.jsx
@@ -1,7 +1,7 @@
 import React, { useState } from 'react';
-import { Network, Lock, AlertCircle } from 'lucide-react';
+import { Network, Lock, AlertCircle, Clock } from 'lucide-react';
 
-export default function LoginScreen({ onLogin, error, submitting }) {
+export default function LoginScreen({ onLogin, error, submitting, notice }) {
   const [username, setUsername] = useState('');
   const [password, setPassword] = useState('');
 
@@ -27,6 +27,13 @@ export default function LoginScreen({ onLogin, error, submitting }) {
           </p>
         </div>
 
+        {notice && !error && (
+          <div className="mb-4 p-3 rounded-xl bg-amber-500/10 border border-amber-500/35 text-amber-200 text-xs flex items-center gap-2">
+            <Clock className="w-4 h-4 shrink-0" />
+            <span>{notice}</span>
+          </div>
+        )}
+
         {error && (
           <div className="mb-4 p-3 rounded-xl bg-red-500/10 border border-red-500/35 text-red-300 text-xs flex items-center gap-2">
             <AlertCircle className="w-4 h-4 shrink-0" />
diff --git a/frontend/src/components/modals/UsersModal.jsx b/frontend/src/components/modals/UsersModal.jsx
index 30071f0..6280d4c 100644
--- a/frontend/src/components/modals/UsersModal.jsx
+++ b/frontend/src/components/modals/UsersModal.jsx
@@ -1,5 +1,5 @@
 import React, { useState, useEffect, useCallback } from 'react';
-import { Users, X, Plus, Shield, Eye, KeyRound, Trash2, Check } from 'lucide-react';
+import { Users, X, Plus, Shield, Eye, KeyRound, Trash2, Check, Clock } from 'lucide-react';
 import { apiFetch } from '../../api/client';
 
 export default function UsersModal({
@@ -7,7 +7,8 @@ export default function UsersModal({
   currentUser,
   setCurrentUser,
   showToast,
-  onClose
+  onClose,
+  onSessionSettingsChange
 }) {
   const [usersList, setUsersList] = useState([]);
   const [loading, setLoading] = useState(false);
@@ -23,6 +24,47 @@ export default function UsersModal({
   const [resetPwValue, setResetPwValue] = useState('');
   const [resetPwConfirmValue, setResetPwConfirmValue] = useState('');
 
+  // Sign-out after inactivity (minutes, 0 = never)
+  const [idleMinutes, setIdleMinutes] = useState('');
+  const [idleSaved, setIdleSaved] = useState(null);
+  const [idleSaving, setIdleSaving] = useState(false);
+
+  const loadSessionSettings = useCallback(async () => {
+    try {
+      const resp = await apiFetch('/auth/session-settings');
+      if (resp.ok) {
+        const data = await resp.json();
+        setIdleMinutes(String(data.idleMinutes));
+        setIdleSaved(data.idleMinutes);
+      }
+    } catch (_) {}
+  }, []);
+
+  const handleSaveIdle = async (e) => {
+    e.preventDefault();
+    const n = Number(idleMinutes);
+    if (!Number.isInteger(n) || n < 0 || n > 1440 || (n > 0 && n < 5)) {
+      return showToast('Enter 0 (never) or 5 to 1440 minutes');
+    }
+    setIdleSaving(true);
+    try {
+      const resp = await apiFetch('/auth/session-settings', {
+        method: 'PUT',
+        body: JSON.stringify({ idleMinutes: n })
+      });
+      const data = await resp.json();
+      if (!resp.ok) throw new Error(data.error || 'Failed to save');
+      setIdleSaved(data.idleMinutes);
+      setIdleMinutes(String(data.idleMinutes));
+      onSessionSettingsChange?.({ idleMinutes: data.idleMinutes });
+      showToast(data.idleMinutes === 0 ? 'Sign-out after inactivity turned off' : `Users are signed out after ${data.idleMinutes} min of inactivity`);
+    } catch (err) {
+      showToast(err.message);
+    } finally {
+      setIdleSaving(false);
+    }
+  };
+
   const loadUsers = useCallback(async () => {
     setLoading(true);
     try {
@@ -44,8 +86,9 @@ export default function UsersModal({
       setResetPwConfirmValue('');
       setNewUserConfirmPassword('');
       loadUsers();
+      loadSessionSettings();
     }
-  }, [isOpen, loadUsers]);
+  }, [isOpen, loadUsers, loadSessionSettings]);
 
   if (!isOpen) return null;
 
@@ -181,6 +224,38 @@ export default function UsersModal({
         </div>
 
         <div className="p-6 space-y-5 overflow-y-auto">
+          <form
+            onSubmit={handleSaveIdle}
+            className="p-4 bg-[#1e1e1e] border border-neutral-800 rounded-xl flex flex-wrap items-end gap-3"
+          >
+            <div className="flex-1 min-w-[220px]">
+              <label htmlFor="idle-minutes" className="flex items-center gap-1.5 text-[11px] text-neutral-400 mb-1">
+                <Clock className="w-3.5 h-3.5" />
+                Sign out after inactivity (minutes)
+              </label>
+              <input
+                id="idle-minutes"
+                type="number"
+                min="0"
+                max="1440"
+                step="1"
+                value={idleMinutes}
+                onChange={(e) => setIdleMinutes(e.target.value)}
+                className="w-full px-3 py-2 bg-neutral-900 border border-neutral-700 rounded-lg text-xs text-white focus:outline-none focus:border-blue-500"
+              />
+              <p className="mt-1 text-[10.5px] text-neutral-500">
+                Applies to all users. No keyboard, mouse or touch input for this long signs them out; 0 = never (for wall displays).
+              </p>
+            </div>
+            <button
+              type="submit"
+              disabled={idleSaving || idleMinutes === '' || Number(idleMinutes) === idleSaved}
+              className="px-3.5 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white rounded-lg text-xs font-semibold"
+            >
+              {idleSaving ? 'Saving...' : 'Save'}
+            </button>
+          </form>
+
           <form
             onSubmit={handleCreateUser}
             className="p-4 bg-[#1e1e1e] border border-neutral-800 rounded-xl space-y-3"
diff --git a/frontend/src/hooks/useAuth.js b/frontend/src/hooks/useAuth.js
index 7d45a93..70559c6 100644
--- a/frontend/src/hooks/useAuth.js
+++ b/frontend/src/hooks/useAuth.js
@@ -1,6 +1,20 @@
-import { useState, useEffect, useCallback } from 'react';
+import { useState, useEffect, useCallback, useRef } from 'react';
 import { API_BASE, TOKEN_STORAGE_KEY } from '../constants/topology';
 import { setUnauthorizedHandler } from '../api/client';
+import { markSharedActivity } from './useIdleSignOut';
+
+// Why the last sign-out happened, so other open tabs show the same message
+const SIGNOUT_REASON_KEY = 'topoforge_signout_reason';
+
+const noticeFor = (reason, idleMinutes) => {
+  if (reason === 'idle') {
+    return idleMinutes > 0
+      ? `You were signed out after ${idleMinutes} minutes of inactivity.`
+      : 'You were signed out after a period of inactivity.';
+  }
+  if (reason === 'expired') return 'Your session ended. Please sign in again.';
+  return '';
+};
 
 export function useAuth() {
   const [currentUser, setCurrentUser] = useState(null);
@@ -8,17 +22,64 @@ export function useAuth() {
   const [loginError, setLoginError] = useState('');
   const [loginSubmitting, setLoginSubmitting] = useState(false);
 
-  const logout = useCallback(() => {
+  const [idleMinutes, setIdleMinutes] = useState(0);
+  const [signOutNotice, setSignOutNotice] = useState('');
+  const idleRef = useRef(0);
+  idleRef.current = idleMinutes;
+  // set on sign-out: a request still in flight that then gets 401 must not change the message
+  const signedOutRef = useRef(false);
+
+  /**
+   * reason: 'manual' (button), 'idle' (inactivity), 'expired' (server refused the token).
+   * For manual and idle the server session is ended too; for expired it already is.
+   */
+  const logout = useCallback((reason = 'manual') => {
+    const why = typeof reason === 'string' ? reason : 'manual';
+    signedOutRef.current = true;
+    const token = localStorage.getItem(TOKEN_STORAGE_KEY);
+    if (token && why !== 'expired') {
+      fetch(`${API_BASE}/auth/logout`, {
+        method: 'POST',
+        keepalive: true,
+        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
+        body: JSON.stringify({ reason: why })
+      }).catch(() => {});
+    }
+    try { localStorage.setItem(SIGNOUT_REASON_KEY, why); } catch (_) {}
     localStorage.removeItem(TOKEN_STORAGE_KEY);
     setCurrentUser(null);
     setLoginError('');
+    setSignOutNotice(noticeFor(why, idleRef.current));
+  }, []);
+
+  const applySessionInfo = useCallback((info) => {
+    if (info && Number.isFinite(Number(info.idleMinutes))) setIdleMinutes(Number(info.idleMinutes));
   }, []);
 
   useEffect(() => {
-    setUnauthorizedHandler(logout);
+    setUnauthorizedHandler((reason) => {
+      if (signedOutRef.current) return; // already signed out; keep the first reason
+      logout(reason || 'expired');
+    });
     return () => setUnauthorizedHandler(null);
   }, [logout]);
 
+  // Another tab signed out (manually or after inactivity): follow it
+  useEffect(() => {
+    const onStorage = (e) => {
+      if (e.key !== TOKEN_STORAGE_KEY || e.newValue) return;
+      let why = 'manual';
+      try { why = localStorage.getItem(SIGNOUT_REASON_KEY) || 'manual'; } catch (_) {}
+      signedOutRef.current = true;
+      setCurrentUser((u) => {
+        if (u) setSignOutNotice(noticeFor(why, idleRef.current));
+        return null;
+      });
+    };
+    window.addEventListener('storage', onStorage);
+    return () => window.removeEventListener('storage', onStorage);
+  }, []);
+
   useEffect(() => {
     const verifySession = async () => {
       const token = localStorage.getItem(TOKEN_STORAGE_KEY);
@@ -34,10 +95,15 @@ export function useAuth() {
 
         if (resp.ok) {
           const data = await resp.json();
+          applySessionInfo(data.session);
+          signedOutRef.current = false;
           setCurrentUser(data.user || null);
         } else {
+          let code = '';
+          try { code = (await resp.json()).code || ''; } catch (_) {}
           localStorage.removeItem(TOKEN_STORAGE_KEY);
           setCurrentUser(null);
+          if (code === 'SESSION_IDLE') setSignOutNotice(noticeFor('idle', 0));
         }
       } catch (err) {
         console.error('Auth verification failed:', err);
@@ -47,7 +113,7 @@ export function useAuth() {
     };
 
     verifySession();
-  }, []);
+  }, [applySessionInfo]);
 
   const login = useCallback(async (username, password) => {
     setLoginError('');
@@ -72,7 +138,11 @@ export function useAuth() {
         throw new Error(data.error || 'Invalid username or password');
       }
 
+      markSharedActivity();
       localStorage.setItem(TOKEN_STORAGE_KEY, data.token);
+      applySessionInfo(data.session);
+      setSignOutNotice('');
+      signedOutRef.current = false;
       setCurrentUser(data.user);
       return true;
     } catch (err) {
@@ -81,7 +151,7 @@ export function useAuth() {
     } finally {
       setLoginSubmitting(false);
     }
-  }, []);
+  }, [applySessionInfo]);
 
   return {
     currentUser,
@@ -91,6 +161,9 @@ export function useAuth() {
     loginError,
     loginSubmitting,
     login,
-    logout
+    logout,
+    idleMinutes,
+    applySessionInfo,
+    signOutNotice
   };
 }
diff --git a/frontend/src/hooks/useIdleSignOut.js b/frontend/src/hooks/useIdleSignOut.js
new file mode 100644
index 0000000..e5d4040
--- /dev/null
+++ b/frontend/src/hooks/useIdleSignOut.js
@@ -0,0 +1,103 @@
+import { useState, useEffect, useRef, useCallback } from 'react';
+import { apiFetch } from '../api/client';
+
+// Last keyboard/mouse/touch input, shared by all open tabs of TopoForge.
+export const LAST_ACTIVITY_KEY = 'topoforge_last_activity';
+const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'];
+const WRITE_EVERY_MS = 5 * 1000; // localStorage write throttle
+const HEARTBEAT_EVERY_MS = 60 * 1000; // server is told at most once a minute
+const WARN_BEFORE_MS = 60 * 1000;
+
+const readShared = () => {
+  try { return Number(localStorage.getItem(LAST_ACTIVITY_KEY)) || 0; } catch (_) { return 0; }
+};
+
+export const markSharedActivity = (now = Date.now()) => {
+  try { localStorage.setItem(LAST_ACTIVITY_KEY, String(now)); } catch (_) {}
+};
+
+/**
+ * Signs the user out after `idleMinutes` without keyboard, mouse or touch input in any tab.
+ * Background requests (polling, sync) do not count as activity.
+ * Shows a warning for the last minute: `warningSeconds` counts down, `stayActive()` resets.
+ * The server enforces the same limit (plus a short grace), so closing the tab does not keep
+ * a session alive.
+ */
+export function useIdleSignOut({ enabled, idleMinutes, onIdle, onSessionInfo }) {
+  const [warningSeconds, setWarningSeconds] = useState(null);
+  const lastLocal = useRef(0);
+  const lastWrite = useRef(0);
+  const lastBeat = useRef(0);
+  const fired = useRef(false);
+  const onIdleRef = useRef(onIdle);
+  const onInfoRef = useRef(onSessionInfo);
+  onIdleRef.current = onIdle;
+  onInfoRef.current = onSessionInfo;
+
+  const active = enabled && idleMinutes > 0;
+
+  const markActive = useCallback(() => {
+    const now = Date.now();
+    lastLocal.current = now;
+    if (now - lastWrite.current >= WRITE_EVERY_MS) {
+      lastWrite.current = now;
+      markSharedActivity(now);
+    }
+    if (now - lastBeat.current >= HEARTBEAT_EVERY_MS) {
+      lastBeat.current = now;
+      apiFetch('/auth/activity', { method: 'POST' })
+        .then((r) => (r.ok ? r.json() : null))
+        .then((info) => { if (info) onInfoRef.current?.(info); })
+        .catch(() => {});
+    }
+  }, []);
+
+  useEffect(() => {
+    if (!active) {
+      setWarningSeconds(null);
+      return undefined;
+    }
+    fired.current = false;
+    // a fresh page counts as activity (login or reload); /auth/me already told the server
+    const now = Date.now();
+    lastLocal.current = now;
+    lastWrite.current = now;
+    lastBeat.current = now;
+    markSharedActivity(now);
+
+    const opts = { capture: true, passive: true };
+    ACTIVITY_EVENTS.forEach((ev) => window.addEventListener(ev, markActive, opts));
+
+    const limitMs = idleMinutes * 60 * 1000;
+    const tick = () => {
+      if (fired.current) return;
+      const last = Math.max(lastLocal.current, readShared());
+      const remaining = limitMs - (Date.now() - last);
+      if (remaining <= 0) {
+        fired.current = true;
+        setWarningSeconds(null);
+        onIdleRef.current?.();
+      } else if (remaining <= WARN_BEFORE_MS) {
+        setWarningSeconds(Math.ceil(remaining / 1000));
+      } else {
+        setWarningSeconds(null);
+      }
+    };
+    const timer = setInterval(tick, 1000);
+    document.addEventListener('visibilitychange', tick);
+
+    return () => {
+      ACTIVITY_EVENTS.forEach((ev) => window.removeEventListener(ev, markActive, opts));
+      clearInterval(timer);
+      document.removeEventListener('visibilitychange', tick);
+    };
+  }, [active, idleMinutes, markActive]);
+
+  const stayActive = useCallback(() => {
+    lastBeat.current = 0; // tell the server now
+    markActive();
+    setWarningSeconds(null);
+  }, [markActive]);
+
+  return { warningSeconds, stayActive };
+}
PATCH_EOF

echo "==> Dry run..."
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git apply --whitespace=nowarn --check "$PATCH_FILE"; MODE=git
else
  command -v patch >/dev/null 2>&1 || { echo "ERROR: install 'patch' (sudo apt install patch)." >&2; exit 1; }
  patch -p1 --dry-run --forward < "$PATCH_FILE" >/dev/null; MODE=patch
fi
echo "    OK"

mkdir -p "$BACKUP_DIR"
for f in "${FILES[@]}" backend/package-lock.json frontend/package-lock.json CHANGELOG.md; do
  [[ -f "$f" ]] || continue
  mkdir -p "$BACKUP_DIR/$(dirname "$f")"; cp -p "$f" "$BACKUP_DIR/$f"
done
echo "==> Applying patch (backup: $BACKUP_DIR)"
if [[ $MODE == git ]]; then git apply --whitespace=nowarn "$PATCH_FILE"; else patch -p1 --forward --no-backup-if-mismatch < "$PATCH_FILE" >/dev/null; fi

echo "==> Syntax check"
for f in backend/middleware/auth.js backend/routes/auth.routes.js backend/services/auditLog.service.js; do node --check "$f"; done
echo "    OK"

echo "==> Version $NEW_VERSION"
NEW_VERSION="$NEW_VERSION" node - <<'NODE'
const fs = require('fs');
for (const dir of ['backend', 'frontend']) {
  for (const name of ['package.json', 'package-lock.json']) {
    const f = `${dir}/${name}`;
    if (!fs.existsSync(f)) continue;
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    const old = j.version;
    j.version = process.env.NEW_VERSION;
    if (j.packages && j.packages['']) j.packages[''].version = process.env.NEW_VERSION;
    fs.writeFileSync(f, JSON.stringify(j, null, 2) + '\n');
    if (name === 'package.json') console.log(`    ${f}: ${old} -> ${j.version}`);
  }
}
NODE

ENTRY="## $NEW_VERSION - $(date +%Y-%m-%d)

### Added
- Sign out after inactivity: default 30 minutes, set by an admin in User Management (0 = never).
  A dialog warns one minute before; all open tabs sign out together; the login screen says why.
- Server-side sessions: the server ends idle sessions too, and Sign Out ends the session on the
  server (the token used to stay valid for 7 days). Audit: LOGOUT, SESSION_IDLE.

### Changed
- Everyone has to sign in once after upgrading (older tokens have no session).
"
if [[ -f CHANGELOG.md ]] && grep -q "^# Changelog" CHANGELOG.md; then
  ENTRY="$ENTRY" node -e '
    const fs = require("fs"); const s = fs.readFileSync("CHANGELOG.md", "utf8");
    fs.writeFileSync("CHANGELOG.md", s.replace(/^# Changelog\s*\n/m, (h) => h.trimEnd() + "\n\n" + process.env.ENTRY + "\n"));'
else
  printf '# Changelog\n\n%s' "$ENTRY" > CHANGELOG.md
fi
echo "    CHANGELOG.md updated"

if [[ -d frontend/node_modules ]]; then
  echo "==> Building frontend"
  if (cd frontend && npm run build >/dev/null); then
    echo "    OK"
  else
    echo "ERROR: frontend build failed (the patch IS applied). Run 'cd frontend && npm run build' to see why." >&2
    exit 1
  fi
else
  echo "    frontend/node_modules not found: run 'cd frontend && npm install && npm run build' yourself."
fi

cat <<'MSG'

Done. Next steps:

 1) Deploy frontend + restart backend (the collector does not change)
      sudo cp -r frontend/dist/. /var/www/topoforge/
      sudo systemctl restart topoforge
    Everyone is asked to sign in once.

 2) User menu > Manage Users & Roles > "Sign out after inactivity (minutes)"
      default 30 · 0 = never (wall displays) · 5 to 1440

 3) Commit and push
      git add -A
      git status --short | grep -Ei "\.db$|\.db-|\.sqlite|\.env$|patch-backup|dist/|wheels/|\.venv/" || echo clean
      git commit -m "Sign out after inactivity (7.1.0)"
      git tag -a v7.1.0 -m "TopoForge 7.1.0"
      git pull --rebase origin main && git push origin main --follow-tags

Rollback: copy the files back from the backup folder, delete frontend/src/hooks/useIdleSignOut.js
and frontend/src/components/auth/IdleWarning.jsx, rebuild and restart. The auth_sessions table can
stay; older versions ignore it (users then sign in once more).
MSG
