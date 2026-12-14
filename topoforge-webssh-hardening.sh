#!/usr/bin/env bash
# TopoForge - Web-SSH hardening
#
#  Access     Web-SSH is for administrators by default; an admin can allow Viewer accounts.
#             The server enforces this on every session, the UI hides Web-SSH when not allowed.
#  Targets    Admin-defined subnets (CIDR). When the list is set, ONLY addresses inside it are
#             allowed. When it is empty, only IP addresses of devices in the topology are allowed.
#             Allowed TCP ports (default 22). Host names are resolved on the server and checked
#             by address; the connection goes to the checked address.
#  Host keys  Trust on first use: an administrator confirms the fingerprint on the first
#             connection; a changed key blocks the connection (SSH_HOSTKEY_MISMATCH in the
#             audit log). Viewers cannot trust new keys. Admins can remove a key.
#  Tickets    The session token is no longer put in the WebSocket URL (it ended up in nginx
#             access logs). The browser gets a one-time ticket valid for 30 seconds.
#  Other      Origin check on the WebSocket, sessions per user (5), idle timeout (30 min),
#             maximum session length (8 h), audit events SSH_DENIED / SSH_TIMEOUT /
#             SSH_HOSTKEY_*.
#  UI         User menu > Web-SSH Security (admin): access, subnets, ports, limits, trusted keys.
#
# Requires: topoforge-discovery-phase0.sh applied first.
# Usage:    cd ~/topoforge-app && bash topoforge-webssh-hardening.sh
set -euo pipefail
cd "${1:-$(pwd)}"

[[ -f backend/server.js && -d frontend/src ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
[[ -f backend/services/crypto.service.js && -f backend/modules/discovery/discovery.routes.js ]] \
  || { echo "ERROR: apply topoforge-discovery-phase0.sh first (crypto.service.js / modules/discovery missing)." >&2; exit 1; }
if [[ -f backend/services/webSshPolicy.service.js ]]; then echo "Already applied (webSshPolicy.service.js exists)."; exit 0; fi

BACKUP_DIR=".patch-backup-webssh-$(date +%Y%m%d-%H%M%S)"
FILES=(backend/server.js backend/services/auditLog.service.js backend/services/sshTerminal.service.js
       frontend/src/App.jsx frontend/src/components/canvas/CanvasContextMenu.jsx
       frontend/src/components/layout/Navbar.jsx frontend/src/components/modals/WebSshModal.jsx)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/backend/routes/webssh.routes.js B/backend/routes/webssh.routes.js
--- A/backend/routes/webssh.routes.js	1970-01-01 00:00:00.000000000 +0000
+++ B/backend/routes/webssh.routes.js	2026-12-13 18:57:38.867539771 +0000
@@ -0,0 +1,48 @@
+const express = require('express');
+const net = require('net');
+const { requireAuth, requireAdmin } = require('../middleware/auth');
+const policy = require('../services/webSshPolicy.service');
+
+const router = express.Router();
+
+// Any logged-in user: may I use Web-SSH? (drives whether the UI shows it)
+router.get('/status', requireAuth, (req, res) => {
+  res.json({ allowed: policy.canUseWebSsh(req.user) });
+});
+
+// One-time, short-lived ticket for the WebSocket upgrade (keeps the session token out of URLs and logs)
+router.post('/ticket', requireAuth, (req, res) => {
+  if (!policy.canUseWebSsh(req.user)) {
+    return res.status(403).json({ error: 'Web-SSH is restricted to administrators.' });
+  }
+  res.json(policy.issueTicket(req.user));
+});
+
+router.get('/config', requireAuth, requireAdmin, (_req, res) => {
+  res.json(policy.getConfig());
+});
+
+router.put('/config', requireAuth, requireAdmin, (req, res) => {
+  try {
+    res.json(policy.updateConfig(req.body || {}));
+  } catch (err) {
+    res.status(400).json({ error: err.message });
+  }
+});
+
+router.get('/known-hosts', requireAuth, requireAdmin, (_req, res) => {
+  res.json({ hosts: policy.listKnownHosts() });
+});
+
+router.delete('/known-hosts/:host/:port', requireAuth, requireAdmin, (req, res) => {
+  const host = String(req.params.host || '');
+  const port = Number(req.params.port);
+  if (!net.isIP(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
+    return res.status(400).json({ error: 'Invalid host or port.' });
+  }
+  const removed = policy.deleteKnownHost(host, port);
+  if (!removed) return res.status(404).json({ error: 'Host key not found.' });
+  res.json({ success: true });
+});
+
+module.exports = router;
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/backend/server.js B/backend/server.js
--- A/backend/server.js	2026-12-10 20:44:37.702798962 +0000
+++ B/backend/server.js	2026-12-13 18:58:58.090649118 +0000
@@ -15,6 +15,7 @@
 const topologyRoutes = require('./routes/topology.routes');
 const netboxRoutes = require('./routes/netbox.routes');
 const auditRoutes = require('./routes/audit.routes');
+const websshRoutes = require('./routes/webssh.routes');
 const { auditMiddleware } = require('./services/auditLog.service');
 const { registerModules } = require('./modules');
 const { attachSshWebSocketServer } = require('./services/sshTerminal.service');
@@ -29,6 +30,7 @@
 app.use('/api/users', usersRoutes);
 app.use('/api/audit-logs', auditRoutes);
 app.use('/api/netbox', netboxRoutes);
+app.use('/api/webssh', websshRoutes);
 app.use('/api', topologyRoutes);
 
 // 5. Register optional plugin modules (Zabbix, Ping Check, Audit Log)
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/backend/services/auditLog.service.js B/backend/services/auditLog.service.js
--- A/backend/services/auditLog.service.js	2026-12-10 20:44:37.725453846 +0000
+++ B/backend/services/auditLog.service.js	2026-12-13 18:58:58.091222662 +0000
@@ -323,6 +323,26 @@
     };
   }
 
+  // Web-SSH security settings (tickets are not logged; sessions are logged by the terminal bridge)
+  if (resource === 'webssh') {
+    if (subPath === 'ticket') return null;
+    if (subPath === 'known-hosts') {
+      const target = `${parts[2] || ''}:${parts[3] || ''}`;
+      return {
+        category: 'ssh',
+        action: 'HOSTKEY_RESET',
+        targetName: target,
+        details: `Removed trusted SSH host key for ${target}`
+      };
+    }
+    return {
+      category: 'ssh',
+      action: 'CONFIG',
+      targetName: 'Web-SSH',
+      details: 'Updated Web-SSH security settings'
+    };
+  }
+
   // Device discovery (names only - credential secrets are never logged)
   if (resource === 'internal') return null;
   if (resource === 'discovery') {
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/backend/services/sshTerminal.service.js B/backend/services/sshTerminal.service.js
--- A/backend/services/sshTerminal.service.js	2026-12-10 20:44:37.703023452 +0000
+++ B/backend/services/sshTerminal.service.js	2026-12-13 18:58:50.073045273 +0000
@@ -2,8 +2,8 @@
 const { WebSocketServer } = require('ws');
 const { Client: SshClient } = require('ssh2');
 const { db } = require('../db/database');
-const { verifyToken } = require('../middleware/auth');
 const { recordAuditLog } = require('./auditLog.service');
+const policy = require('./webSshPolicy.service');
 
 const SSH_ALGORITHMS = {
   kex: [
@@ -48,14 +48,60 @@
   ]
 };
 
+const READY_TIMEOUT_MS = 15000;
+const HOSTKEY_PROMPT_TIMEOUT_MS = 60000;
+// When a new host key may need the user's confirmation, the SSH handshake must wait for it.
+const READY_TIMEOUT_WITH_PROMPT_MS = READY_TIMEOUT_MS + HOSTKEY_PROMPT_TIMEOUT_MS;
+const TIMER_TICK_MS = 15000;
+
 function sendJson(ws, payload) {
   if (ws.readyState === 1) {
     ws.send(JSON.stringify(payload));
   }
 }
 
+function rejectUpgrade(socket, code, text) {
+  try {
+    socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
+  } catch (_) {}
+  socket.destroy();
+}
+
+function hostnameOf(hostHeader) {
+  const h = String(hostHeader || '').split(',')[0].trim();
+  if (h.startsWith('[')) return h.slice(1, h.indexOf(']')).toLowerCase();
+  return h.replace(/:\d+$/, '').toLowerCase();
+}
+
+/** Browser requests must come from the page TopoForge itself served (blocks cross-site WebSocket hijacking). */
+function originAllowed(request) {
+  const origin = request.headers.origin;
+  if (!origin) return true; // non-browser clients still need a valid ticket
+  let originHost;
+  try {
+    originHost = new URL(origin).hostname.replace(/^\[|\]$/g, '').toLowerCase();
+  } catch {
+    return false;
+  }
+  const hosts = [request.headers['x-forwarded-host'], request.headers.host].filter(Boolean).map(hostnameOf);
+  return hosts.includes(originHost);
+}
+
+function clientIpOf(request) {
+  const raw =
+    request.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
+    request.headers['x-real-ip'] ||
+    request.socket?.remoteAddress ||
+    '';
+  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
+}
+
+function loadUser(id) {
+  return db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(id) || null;
+}
+
 function attachSshWebSocketServer(httpServer) {
-  const wss = new WebSocketServer({ noServer: true });
+  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
 
   httpServer.on('upgrade', (request, socket, head) => {
     let parsedUrl;
@@ -70,29 +116,25 @@
       return;
     }
 
-    const token = parsedUrl.searchParams.get('token') || '';
-    const decoded = verifyToken(token);
-    if (!decoded) {
-      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
-      socket.destroy();
+    if (!originAllowed(request)) {
+      rejectUpgrade(socket, 403, 'Forbidden');
       return;
     }
 
-    const dbUser = db
-      .prepare('SELECT id, username, role FROM users WHERE id = ?')
-      .get(decoded.id);
+    // Only a one-time ticket from POST /api/webssh/ticket is accepted; session tokens are never put in URLs.
+    const userId = policy.redeemTicket(parsedUrl.searchParams.get('ticket') || '');
+    if (!userId) {
+      rejectUpgrade(socket, 401, 'Unauthorized');
+      return;
+    }
 
-    if (!dbUser) {
-      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
-      socket.destroy();
+    const dbUser = loadUser(userId);
+    if (!dbUser || !policy.canUseWebSsh(dbUser)) {
+      rejectUpgrade(socket, 403, 'Forbidden');
       return;
     }
 
-    const clientIp =
-      request.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
-      request.headers['x-real-ip'] ||
-      request.socket?.remoteAddress ||
-      '';
+    const clientIp = clientIpOf(request);
     wss.handleUpgrade(request, socket, head, (ws) => {
       wss.emit('connection', ws, request, dbUser, clientIp);
     });
@@ -103,8 +145,44 @@
     let sshConn = null;
     let sshStream = null;
     let isClosing = false;
+    let counted = false;
+    let pendingHostKey = null;
+    let hostKeyRejected = false;
+    let quietClose = false; // the user was already told why the session ended
+    let sessionStartedAt = 0;
+    let lastActivityAt = Date.now();
+    let connectSeq = 0;
+
+    const audit = (action, targetName, details) =>
+      recordAuditLog({
+        username: user.username,
+        userRole: user.role,
+        ipAddress: clientIp,
+        category: 'ssh',
+        action,
+        targetName,
+        details
+      });
+
+    const clearPendingHostKey = (accept) => {
+      if (!pendingHostKey) return;
+      const p = pendingHostKey;
+      pendingHostKey = null;
+      clearTimeout(p.timer);
+      try {
+        p.verify(Boolean(accept));
+      } catch (_) {}
+    };
+
+    const releaseSessionSlot = () => {
+      if (counted) {
+        counted = false;
+        policy.sessionClosed(user.id);
+      }
+    };
 
     const cleanupSsh = () => {
+      clearPendingHostKey(false);
       if (sshStream) {
         try {
           sshStream.end();
@@ -117,183 +195,266 @@
         } catch (_) {}
         sshConn = null;
       }
+      releaseSessionSlot();
     };
 
-    ws.on('message', (rawMessage) => {
-      let msg;
-      try {
-        msg = JSON.parse(rawMessage.toString('utf8'));
-      } catch {
-        return;
+    // Idle and maximum-duration limits
+    const timer = setInterval(() => {
+      if (!sshStream || !sessionStartedAt) return;
+      const cfg = policy.getConfig();
+      const now = Date.now();
+      let reason = '';
+      if (now - lastActivityAt > cfg.idleTimeoutMin * 60000) {
+        reason = `Session closed after ${cfg.idleTimeoutMin} min without input.`;
+      } else if (now - sessionStartedAt > cfg.maxSessionHours * 3600000) {
+        reason = `Session closed after reaching the ${cfg.maxSessionHours} h limit.`;
       }
-
-      if (msg.type === 'connect') {
+      if (reason) {
+        audit('SSH_TIMEOUT', activeTarget || '', reason);
+        sendJson(ws, { type: 'status', status: 'disconnected', message: reason });
+        quietClose = true;
         cleanupSsh();
+      }
+    }, TIMER_TICK_MS);
 
-        const host = String(msg.host || '').trim().split('/')[0];
-        const port = Math.min(65535, Math.max(1, Number(msg.port) || 22));
-        const username = String(msg.username || '').trim();
-        const password = typeof msg.password === 'string' ? msg.password : '';
-        const privateKey = typeof msg.privateKey === 'string' ? msg.privateKey.trim() : '';
-        const cols = Math.min(400, Math.max(20, Number(msg.cols) || 100));
-        const rows = Math.min(200, Math.max(10, Number(msg.rows) || 30));
+    const startSession = async (msg) => {
+      cleanupSsh();
+      hostKeyRejected = false;
+      quietClose = false;
+      const seq = ++connectSeq;
+
+      const requestedHost = String(msg.host || '').trim().split('/')[0];
+      const port = Math.min(65535, Math.max(1, Number(msg.port) || 22));
+      const username = String(msg.username || '').trim();
+      const password = typeof msg.password === 'string' ? msg.password : '';
+      const privateKey = typeof msg.privateKey === 'string' ? msg.privateKey.trim() : '';
+      const cols = Math.min(400, Math.max(20, Number(msg.cols) || 100));
+      const rows = Math.min(200, Math.max(10, Number(msg.rows) || 30));
 
-        if (!host || !username) {
-          sendJson(ws, {
-            type: 'error',
-            message: 'Host IP/hostname and username are required.'
-          });
-          return;
-        }
+      if (!requestedHost || !username) {
+        sendJson(ws, { type: 'error', message: 'Host IP/hostname and username are required.' });
+        return;
+      }
+
+      // Role or settings may have changed since the WebSocket was opened
+      const freshUser = loadUser(user.id);
+      if (!freshUser || !policy.canUseWebSsh(freshUser)) {
+        sendJson(ws, { type: 'error', message: 'Web-SSH is restricted to administrators.' });
+        ws.close();
+        return;
+      }
+      user.role = freshUser.role;
 
+      const cfg = policy.getConfig();
+      if (policy.sessionCount(user.id) >= cfg.maxSessionsPerUser) {
         sendJson(ws, {
-          type: 'status',
-          status: 'connecting',
-          message: `Connecting to ${username}@${host}:${port}...`
+          type: 'error',
+          message: `You already have ${cfg.maxSessionsPerUser} open Web-SSH sessions. Close one first.`
         });
+        return;
+      }
 
-        const conn = new SshClient();
-        sshConn = conn;
+      const verdict = await policy.checkTarget(requestedHost, port);
+      if (seq !== connectSeq || ws.readyState !== 1) return; // superseded or closed meanwhile
+      if (!verdict.ok) {
+        audit('SSH_DENIED', `${username}@${requestedHost}:${port}`, verdict.reason);
+        sendJson(ws, { type: 'error', message: verdict.reason });
+        return;
+      }
 
-        conn.on('ready', () => {
-          conn.shell(
-            {
-              term: 'xterm-256color',
-              cols,
-              rows
-            },
-            (err, stream) => {
-              if (err) {
-                sendJson(ws, {
-                  type: 'error',
-                  message: `Shell allocation failed: ${err.message}`
-                });
-                cleanupSsh();
-                return;
-              }
+      const address = verdict.address;
+      const shownTarget = address === requestedHost ? `${address}:${port}` : `${requestedHost} (${address}):${port}`;
+      const target = `${username}@${address}:${port}`;
+      const known = policy.getKnownHost(address, port);
+      const mayPrompt = !known && user.role === 'admin';
+
+      sendJson(ws, {
+        type: 'status',
+        status: 'connecting',
+        message: `Connecting to ${username}@${shownTarget}...`
+      });
+
+      const conn = new SshClient();
+      sshConn = conn;
+
+      conn.on('ready', () => {
+        conn.shell({ term: 'xterm-256color', cols, rows }, (err, stream) => {
+          if (err) {
+            sendJson(ws, { type: 'error', message: `Shell allocation failed: ${err.message}` });
+            cleanupSsh();
+            return;
+          }
 
-              sshStream = stream;
-              activeTarget = `${username}@${host}:${port}`;
-              recordAuditLog({
-                username: user.username,
-                userRole: user.role,
-                ipAddress: clientIp,
-                category: 'ssh',
-                action: 'SSH_CONNECT',
-                targetName: activeTarget,
-                details: `Opened Web-SSH session to ${activeTarget}`
-              });
-              sendJson(ws, {
-                type: 'status',
-                status: 'connected',
-                message: `Connected to ${host}:${port} (by ${user.username})`
-              });
-
-              stream.on('data', (chunk) => {
-                sendJson(ws, {
-                  type: 'output',
-                  data: chunk.toString('utf8')
-                });
-              });
-
-              stream.stderr.on('data', (chunk) => {
-                sendJson(ws, {
-                  type: 'output',
-                  data: chunk.toString('utf8')
-                });
-              });
-
-              stream.on('close', () => {
-                if (!isClosing) {
-                  sendJson(ws, {
-                    type: 'status',
-                    status: 'disconnected',
-                    message: 'Remote SSH session closed.'
-                  });
-                }
-                cleanupSsh();
-              });
-            }
-          );
-        });
+          sshStream = stream;
+          activeTarget = target;
+          sessionStartedAt = Date.now();
+          lastActivityAt = sessionStartedAt;
+          if (!counted) {
+            counted = true;
+            policy.sessionOpened(user.id);
+          }
+          audit('SSH_CONNECT', activeTarget, `Opened Web-SSH session to ${activeTarget}`);
+          sendJson(ws, {
+            type: 'status',
+            status: 'connected',
+            message: `Connected to ${shownTarget} (by ${user.username})`
+          });
 
-        // Support network appliances using keyboard-interactive PAM auth
-        conn.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
-          finish(prompts.map(() => password));
-        });
+          stream.on('data', (chunk) => {
+            sendJson(ws, { type: 'output', data: chunk.toString('utf8') });
+          });
 
-        conn.on('error', (err) => {
-          recordAuditLog({
-            username: user.username,
-            userRole: user.role,
-            ipAddress: clientIp,
-            category: 'ssh',
-            action: 'SSH_FAILED',
-            targetName: `${username}@${host}:${port}`,
-            details: `Web-SSH error: ${err.message || 'Connection failed'}`
+          stream.stderr.on('data', (chunk) => {
+            sendJson(ws, { type: 'output', data: chunk.toString('utf8') });
           });
-          sendJson(ws, {
-            type: 'error',
-            message: err.message || 'SSH connection failed.'
+
+          stream.on('close', () => {
+            if (!isClosing && !quietClose) {
+              sendJson(ws, { type: 'status', status: 'disconnected', message: 'Remote SSH session closed.' });
+            }
+            cleanupSsh();
           });
-          cleanupSsh();
         });
+      });
+
+      // Support network appliances using keyboard-interactive PAM auth
+      conn.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
+        finish(prompts.map(() => password));
+      });
+
+      conn.on('error', (err) => {
+        if (!hostKeyRejected) {
+          audit('SSH_FAILED', target, `Web-SSH error: ${err.message || 'Connection failed'}`);
+          sendJson(ws, { type: 'error', message: err.message || 'SSH connection failed.' });
+        }
+        cleanupSsh();
+      });
+
+      conn.on('close', () => {
+        if (activeTarget) {
+          audit('SSH_DISCONNECT', activeTarget, `Closed Web-SSH session to ${activeTarget}`);
+          activeTarget = null;
+        }
+        if (!isClosing && !hostKeyRejected && !quietClose) {
+          sendJson(ws, { type: 'status', status: 'disconnected', message: 'Connection terminated.' });
+        }
+        if (sshConn === conn) {
+          sshConn = null;
+          sshStream = null;
+        }
+        releaseSessionSlot();
+      });
 
-        conn.on('close', () => {
-          if (activeTarget) {
-            recordAuditLog({
-              username: user.username,
-              userRole: user.role,
-              ipAddress: clientIp,
-              category: 'ssh',
-              action: 'SSH_DISCONNECT',
-              targetName: activeTarget,
-              details: `Closed Web-SSH session to ${activeTarget}`
+      const connectConfig = {
+        host: address, // connect to the address that was checked, not to a name that could re-resolve
+        port,
+        username,
+        readyTimeout: mayPrompt ? READY_TIMEOUT_WITH_PROMPT_MS : READY_TIMEOUT_MS,
+        keepaliveInterval: 15000,
+        keepaliveCountMax: 4,
+        tryKeyboard: true,
+        algorithms: SSH_ALGORITHMS,
+        hostVerifier: (key, verify) => {
+          const fingerprint = policy.fingerprintOf(key);
+          const keyType = policy.parseKeyType(key);
+          const stored = policy.getKnownHost(address, port);
+
+          if (stored) {
+            if (stored.fingerprint === fingerprint) {
+              policy.touchKnownHost(address, port);
+              verify(true);
+              return;
+            }
+            hostKeyRejected = true;
+            audit(
+              'SSH_HOSTKEY_MISMATCH',
+              `${address}:${port}`,
+              `Host key changed for ${address}:${port}: expected ${stored.fingerprint} (${stored.key_type}), got ${fingerprint} (${keyType}). Connection refused.`
+            );
+            sendJson(ws, {
+              type: 'hostkey',
+              status: 'changed',
+              host: address,
+              port,
+              keyType,
+              fingerprint,
+              expected: stored.fingerprint
+            });
+            sendJson(ws, {
+              type: 'error',
+              message: `HOST KEY CHANGED for ${address}:${port}. Connection refused. If the device was replaced, an administrator must remove the old key in Web-SSH settings.`
             });
-            activeTarget = null;
+            verify(false);
+            return;
           }
-          if (!isClosing) {
+
+          if (user.role !== 'admin') {
+            hostKeyRejected = true;
+            audit('SSH_HOSTKEY_UNTRUSTED', `${address}:${port}`, `Unknown host key ${fingerprint} (${keyType}); viewers cannot trust new keys.`);
             sendJson(ws, {
-              type: 'status',
-              status: 'disconnected',
-              message: 'Connection terminated.'
+              type: 'error',
+              message: `The host key of ${address}:${port} is not trusted yet. An administrator must connect once to verify it.`
             });
+            verify(false);
+            return;
           }
-          sshConn = null;
-          sshStream = null;
-        });
 
-        const connectConfig = {
-          host,
-          port,
-          username,
-          readyTimeout: 15000,
-          keepaliveInterval: 15000,
-          keepaliveCountMax: 4,
-          tryKeyboard: true,
-          algorithms: SSH_ALGORITHMS
-        };
-
-        if (privateKey) {
-          connectConfig.privateKey = privateKey;
-          if (password) connectConfig.passphrase = password;
-        } else {
-          connectConfig.password = password;
+          // Trust on first use: ask the administrator to confirm the fingerprint
+          pendingHostKey = {
+            verify: (accept) => {
+              if (accept) {
+                policy.saveKnownHost(address, port, keyType, fingerprint, user.username);
+                audit('SSH_HOSTKEY_TRUSTED', `${address}:${port}`, `Trusted host key ${fingerprint} (${keyType}) for ${address}:${port}`);
+              } else {
+                hostKeyRejected = true;
+                sendJson(ws, { type: 'error', message: 'Host key not accepted. Connection cancelled.' });
+              }
+              verify(Boolean(accept));
+            },
+            timer: setTimeout(() => clearPendingHostKey(false), HOSTKEY_PROMPT_TIMEOUT_MS)
+          };
+          sendJson(ws, { type: 'hostkey', status: 'new', host: address, port, keyType, fingerprint });
         }
+      };
 
-        try {
-          conn.connect(connectConfig);
-        } catch (err) {
-          sendJson(ws, {
-            type: 'error',
-            message: `SSH initialization error: ${err.message}`
-          });
+      if (privateKey) {
+        connectConfig.privateKey = privateKey;
+        if (password) connectConfig.passphrase = password;
+      } else {
+        connectConfig.password = password;
+      }
+
+      try {
+        conn.connect(connectConfig);
+      } catch (err) {
+        sendJson(ws, { type: 'error', message: `SSH initialization error: ${err.message}` });
+        cleanupSsh();
+      }
+    };
+
+    ws.on('message', (rawMessage) => {
+      let msg;
+      try {
+        msg = JSON.parse(rawMessage.toString('utf8'));
+      } catch {
+        return;
+      }
+
+      if (msg.type === 'connect') {
+        startSession(msg).catch((err) => {
+          sendJson(ws, { type: 'error', message: `SSH initialization error: ${err.message}` });
           cleanupSsh();
-        }
+        });
+        return;
+      }
+
+      if (msg.type === 'hostkey-response') {
+        if (pendingHostKey) clearPendingHostKey(msg.accept === true && user.role === 'admin');
         return;
       }
 
       if (msg.type === 'input' && sshStream && typeof msg.data === 'string') {
+        lastActivityAt = Date.now();
         sshStream.write(msg.data);
         return;
       }
@@ -308,19 +469,19 @@
       }
 
       if (msg.type === 'disconnect') {
+        connectSeq++;
         cleanupSsh();
       }
     });
 
-    ws.on('close', () => {
+    const onSocketGone = () => {
       isClosing = true;
+      connectSeq++;
+      clearInterval(timer);
       cleanupSsh();
-    });
-
-    ws.on('error', () => {
-      isClosing = true;
-      cleanupSsh();
-    });
+    };
+    ws.on('close', onSocketGone);
+    ws.on('error', onSocketGone);
   });
 
   return wss;
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/backend/services/webSshPolicy.service.js B/backend/services/webSshPolicy.service.js
--- A/backend/services/webSshPolicy.service.js	1970-01-01 00:00:00.000000000 +0000
+++ B/backend/services/webSshPolicy.service.js	2026-12-13 19:06:41.313167755 +0000
@@ -0,0 +1,356 @@
+/**
+ * Web-SSH security policy
+ *  - who may open sessions (admins always; viewers only when enabled)
+ *  - which targets are allowed (admin-defined subnets, else topology devices only)
+ *  - which TCP ports are allowed
+ *  - trust-on-first-use host key store
+ *  - one-time WebSocket tickets (the session token never appears in a URL)
+ *  - per-user session limits and timeouts
+ */
+const crypto = require('crypto');
+const dns = require('dns');
+const net = require('net');
+const { db } = require('../db/database');
+const { getSetting, setSetting } = require('./settings.service');
+
+// ------------------------------------------------------------------ schema
+db.exec(`
+  CREATE TABLE IF NOT EXISTS ssh_known_hosts (
+    host TEXT NOT NULL,
+    port INTEGER NOT NULL,
+    key_type TEXT NOT NULL,
+    fingerprint TEXT NOT NULL,
+    first_seen_at INTEGER NOT NULL,
+    last_seen_at INTEGER NOT NULL,
+    accepted_by TEXT NOT NULL DEFAULT '',
+    PRIMARY KEY (host, port)
+  )
+`);
+
+// ------------------------------------------------------------------ settings
+const DEFAULTS = {
+  viewerAccess: false,
+  allowedCidrs: [],
+  allowedPorts: [22],
+  maxSessionsPerUser: 5,
+  idleTimeoutMin: 30,
+  maxSessionHours: 8
+};
+
+const LIMITS = {
+  maxSessionsPerUser: [1, 50],
+  idleTimeoutMin: [1, 1440],
+  maxSessionHours: [1, 72]
+};
+
+function parseList(raw) {
+  return String(raw || '')
+    .split(/[\s,;]+/)
+    .map((s) => s.trim())
+    .filter(Boolean);
+}
+
+/** Validate one CIDR (IPv4 or IPv6). A bare address counts as a single host. Returns normalized "addr/prefix" or null. */
+function normalizeCidr(input) {
+  const s = String(input || '').trim();
+  if (!s) return null;
+  const [addr, prefixRaw, extra] = s.split('/');
+  if (extra !== undefined) return null;
+  const family = net.isIP(addr);
+  if (!family) return null;
+  const max = family === 4 ? 32 : 128;
+  const prefix = prefixRaw === undefined ? max : Number(prefixRaw);
+  if (!/^\d+$/.test(String(prefixRaw ?? max)) || !Number.isInteger(prefix) || prefix < 0 || prefix > max) return null;
+  return `${addr}/${prefix}`;
+}
+
+function parsePorts(list) {
+  const out = [];
+  for (const p of list) {
+    const n = Number(p);
+    if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
+    if (!out.includes(n)) out.push(n);
+  }
+  return out;
+}
+
+function clampInt(value, [lo, hi], fallback) {
+  if (value === undefined || value === null || String(value).trim() === '') return fallback;
+  const n = Number(value);
+  if (!Number.isFinite(n)) return fallback;
+  return Math.min(hi, Math.max(lo, Math.round(n)));
+}
+
+function getConfig() {
+  const cidrs = parseList(getSetting('webssh_allowed_cidrs', '')).map(normalizeCidr).filter(Boolean);
+  const ports = parsePorts(parseList(getSetting('webssh_allowed_ports', ''))) || [];
+  return {
+    viewerAccess: getSetting('webssh_viewer_access', '0') === '1',
+    allowedCidrs: cidrs,
+    allowedPorts: ports.length ? ports : DEFAULTS.allowedPorts,
+    maxSessionsPerUser: clampInt(getSetting('webssh_max_sessions_per_user', ''), LIMITS.maxSessionsPerUser, DEFAULTS.maxSessionsPerUser),
+    idleTimeoutMin: clampInt(getSetting('webssh_idle_timeout_min', ''), LIMITS.idleTimeoutMin, DEFAULTS.idleTimeoutMin),
+    maxSessionHours: clampInt(getSetting('webssh_max_session_hours', ''), LIMITS.maxSessionHours, DEFAULTS.maxSessionHours)
+  };
+}
+
+/** Validate and store a config update. Throws Error(message) with a user-facing message on invalid input. */
+function updateConfig(body = {}) {
+  const current = getConfig();
+  const next = { ...current };
+
+  if (body.viewerAccess !== undefined) next.viewerAccess = Boolean(body.viewerAccess);
+
+  if (body.allowedCidrs !== undefined) {
+    const items = Array.isArray(body.allowedCidrs) ? body.allowedCidrs : parseList(body.allowedCidrs);
+    const normalized = [];
+    for (const item of items) {
+      const c = normalizeCidr(item);
+      if (!c) throw new Error(`Invalid subnet: "${item}". Use CIDR notation, for example 10.10.0.0/16.`);
+      if (!normalized.includes(c)) normalized.push(c);
+    }
+    next.allowedCidrs = normalized;
+  }
+
+  if (body.allowedPorts !== undefined) {
+    const items = Array.isArray(body.allowedPorts) ? body.allowedPorts : parseList(body.allowedPorts);
+    const ports = parsePorts(items);
+    if (!ports || !ports.length) throw new Error('Allowed ports must be a list of numbers between 1 and 65535.');
+    next.allowedPorts = ports;
+  }
+
+  for (const key of Object.keys(LIMITS)) {
+    if (body[key] !== undefined) {
+      const [lo, hi] = LIMITS[key];
+      const n = Number(body[key]);
+      if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`${key} must be a whole number between ${lo} and ${hi}.`);
+      next[key] = n;
+    }
+  }
+
+  setSetting('webssh_viewer_access', next.viewerAccess ? '1' : '0');
+  setSetting('webssh_allowed_cidrs', next.allowedCidrs.join('\n'));
+  setSetting('webssh_allowed_ports', next.allowedPorts.join(','));
+  setSetting('webssh_max_sessions_per_user', String(next.maxSessionsPerUser));
+  setSetting('webssh_idle_timeout_min', String(next.idleTimeoutMin));
+  setSetting('webssh_max_session_hours', String(next.maxSessionHours));
+  return getConfig();
+}
+
+function canUseWebSsh(user) {
+  if (!user) return false;
+  if (user.role === 'admin') return true;
+  return getConfig().viewerAccess;
+}
+
+// ------------------------------------------------------------------ targets
+function stripZone(addr) {
+  return String(addr || '').replace(/%.*$/, '');
+}
+
+function familyName(addr) {
+  return net.isIP(addr) === 6 ? 'ipv6' : 'ipv4';
+}
+
+function normalizeAddress(addr) {
+  const a = stripZone(addr);
+  // IPv4-mapped IPv6 (::ffff:10.0.0.1) is compared as IPv4
+  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(a);
+  return mapped ? mapped[1] : a;
+}
+
+function inCidrs(address, cidrs) {
+  if (!cidrs.length) return false;
+  const list = new net.BlockList();
+  for (const c of cidrs) {
+    const [a, p] = c.split('/');
+    list.addSubnet(a, Number(p), familyName(a));
+  }
+  return list.check(address, familyName(address));
+}
+
+function lookupAll(host, timeoutMs = 4000) {
+  return new Promise((resolve) => {
+    let done = false;
+    const timer = setTimeout(() => {
+      if (!done) { done = true; resolve([]); }
+    }, timeoutMs);
+    dns.lookup(host, { all: true, verbatim: true }, (err, addrs) => {
+      if (done) return;
+      done = true;
+      clearTimeout(timer);
+      resolve(err ? [] : addrs.map((a) => normalizeAddress(a.address)));
+    });
+  });
+}
+
+function hostOfUrl(raw) {
+  const s = String(raw || '').trim();
+  if (!s) return '';
+  try {
+    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
+    return u.hostname.replace(/^\[|\]$/g, '');
+  } catch {
+    return '';
+  }
+}
+
+/** Every address that belongs to a device drawn in any site (NetBox primary IP and management URL host). */
+async function topologyAddresses() {
+  const rows = db.prepare(`SELECT netboxIp, url FROM nodes WHERE type != 'remote_peer'`).all();
+  const addrs = new Set();
+  const hostnames = new Set();
+  for (const r of rows) {
+    const ip = normalizeAddress(String(r.netboxIp || '').split('/')[0].trim());
+    if (net.isIP(ip)) addrs.add(ip);
+    const h = hostOfUrl(r.url);
+    if (net.isIP(h)) addrs.add(normalizeAddress(h));
+    else if (h) hostnames.add(h.toLowerCase());
+  }
+  for (const h of hostnames) {
+    for (const a of await lookupAll(h, 2000)) addrs.add(a);
+  }
+  return addrs;
+}
+
+/**
+ * Resolve the requested host and decide whether the user may connect to it.
+ * Returns { ok: true, address } (connect to this exact address) or { ok: false, reason }.
+ */
+async function checkTarget(host, port) {
+  const cfg = getConfig();
+  const cleanHost = String(host || '').trim().replace(/^\[|\]$/g, '');
+  if (!cleanHost) return { ok: false, reason: 'Host is required.' };
+  if (!cfg.allowedPorts.includes(port)) {
+    return { ok: false, reason: `Port ${port} is not allowed. Allowed ports: ${cfg.allowedPorts.join(', ')}.` };
+  }
+
+  const candidates = net.isIP(cleanHost) ? [normalizeAddress(cleanHost)] : await lookupAll(cleanHost);
+  if (!candidates.length) return { ok: false, reason: `Cannot resolve host "${cleanHost}".` };
+  // Every address the name resolves to must pass; otherwise a DNS answer could switch targets.
+  const address = candidates[0];
+
+  if (cfg.allowedCidrs.length) {
+    const bad = candidates.find((a) => !inCidrs(a, cfg.allowedCidrs));
+    if (bad) return { ok: false, reason: `Target ${bad} is outside the allowed Web-SSH subnets.` };
+    return { ok: true, address };
+  }
+
+  const known = await topologyAddresses();
+  const bad = candidates.find((a) => !known.has(a));
+  if (bad) {
+    return {
+      ok: false,
+      reason: `Target ${bad} is not a device in the topology. An administrator can allow management subnets in Web-SSH settings.`
+    };
+  }
+  return { ok: true, address };
+}
+
+// ------------------------------------------------------------------ host keys (TOFU)
+function parseKeyType(keyBuf) {
+  try {
+    const len = keyBuf.readUInt32BE(0);
+    if (len > 0 && len < 64) return keyBuf.subarray(4, 4 + len).toString('ascii');
+  } catch (_) {}
+  return 'unknown';
+}
+
+function fingerprintOf(keyBuf) {
+  return 'SHA256:' + crypto.createHash('sha256').update(keyBuf).digest('base64').replace(/=+$/, '');
+}
+
+function getKnownHost(host, port) {
+  return db.prepare('SELECT * FROM ssh_known_hosts WHERE host = ? AND port = ?').get(host, port) || null;
+}
+
+function saveKnownHost(host, port, keyType, fingerprint, acceptedBy) {
+  const now = Date.now();
+  db.prepare(`
+    INSERT INTO ssh_known_hosts (host, port, key_type, fingerprint, first_seen_at, last_seen_at, accepted_by)
+    VALUES (?, ?, ?, ?, ?, ?, ?)
+    ON CONFLICT(host, port) DO UPDATE SET key_type = excluded.key_type, fingerprint = excluded.fingerprint,
+      first_seen_at = excluded.first_seen_at, last_seen_at = excluded.last_seen_at, accepted_by = excluded.accepted_by
+  `).run(host, port, keyType, fingerprint, now, now, acceptedBy);
+}
+
+function touchKnownHost(host, port) {
+  db.prepare('UPDATE ssh_known_hosts SET last_seen_at = ? WHERE host = ? AND port = ?').run(Date.now(), host, port);
+}
+
+function listKnownHosts() {
+  return db.prepare('SELECT * FROM ssh_known_hosts ORDER BY host, port').all().map((r) => ({
+    host: r.host,
+    port: r.port,
+    keyType: r.key_type,
+    fingerprint: r.fingerprint,
+    firstSeenAt: r.first_seen_at,
+    lastSeenAt: r.last_seen_at,
+    acceptedBy: r.accepted_by
+  }));
+}
+
+function deleteKnownHost(host, port) {
+  return db.prepare('DELETE FROM ssh_known_hosts WHERE host = ? AND port = ?').run(host, port).changes;
+}
+
+// ------------------------------------------------------------------ one-time tickets
+const TICKET_TTL_MS = 30 * 1000;
+const tickets = new Map();
+
+function issueTicket(user) {
+  const now = Date.now();
+  for (const [t, v] of tickets) if (v.exp < now) tickets.delete(t);
+  if (tickets.size > 10000) tickets.clear(); // defensive bound
+  const ticket = crypto.randomBytes(32).toString('base64url');
+  tickets.set(ticket, { userId: user.id, exp: now + TICKET_TTL_MS });
+  return { ticket, expiresInSec: TICKET_TTL_MS / 1000 };
+}
+
+/** Consume a ticket (single use). Returns the user id or null. */
+function redeemTicket(ticket) {
+  if (typeof ticket !== 'string' || ticket.length < 20) return null;
+  const entry = tickets.get(ticket);
+  tickets.delete(ticket);
+  if (!entry || entry.exp < Date.now()) return null;
+  return entry.userId;
+}
+
+// ------------------------------------------------------------------ session accounting
+const activeSessions = new Map(); // userId -> count
+
+function sessionCount(userId) {
+  return activeSessions.get(userId) || 0;
+}
+
+function sessionOpened(userId) {
+  activeSessions.set(userId, sessionCount(userId) + 1);
+}
+
+function sessionClosed(userId) {
+  const n = sessionCount(userId) - 1;
+  if (n > 0) activeSessions.set(userId, n);
+  else activeSessions.delete(userId);
+}
+
+module.exports = {
+  getConfig,
+  updateConfig,
+  canUseWebSsh,
+  checkTarget,
+  normalizeCidr,
+  inCidrs,
+  parseKeyType,
+  fingerprintOf,
+  getKnownHost,
+  saveKnownHost,
+  touchKnownHost,
+  listKnownHosts,
+  deleteKnownHost,
+  issueTicket,
+  redeemTicket,
+  sessionCount,
+  sessionOpened,
+  sessionClosed,
+  TICKET_TTL_MS
+};
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/frontend/src/App.jsx B/frontend/src/App.jsx
--- A/frontend/src/App.jsx	2026-12-10 20:44:37.763392193 +0000
+++ B/frontend/src/App.jsx	2026-12-13 19:02:50.004162740 +0000
@@ -20,6 +20,7 @@
 import AuditLogModal from './components/modals/AuditLogModal';
 import ZabbixModal from './components/modals/ZabbixModal';
 import DiscoveryModal from './components/modals/DiscoveryModal';
+import WebSshSettingsModal from './components/modals/WebSshSettingsModal';
 import { exportSiteAsJson, exportSiteAsSvg, exportSiteAsPng } from './utils/exportDiagram';
 import { GRID_SIZE, snapValueToGrid, computeSmartSnap, computeAlignedUpdates } from './utils/alignment';
 
@@ -264,6 +265,7 @@
     setShowMultiSiteOverview(false);
     setZabbixModalOpen(false);
     setAuditLogOpen(false);
+    setWebSshSettingsOpen(false);
     setRemotePeerModal(null);
     setSshSessions([]);
     setActiveSshSessionId(null);
@@ -1270,6 +1272,8 @@
   const [auditLogOpen, setAuditLogOpen] = useState(false);
   const [zabbixModalOpen, setZabbixModalOpen] = useState(false);
   const [discoveryModalOpen, setDiscoveryModalOpen] = useState(false);
+  const [webSshSettingsOpen, setWebSshSettingsOpen] = useState(false);
+  const [webSshAllowed, setWebSshAllowed] = useState(false);
   const [zabbixData, setZabbixData] = useState(null);
   const [zabbixSyncing, setZabbixSyncing] = useState(false);
 
@@ -1430,6 +1434,30 @@
     } catch (_) {}
   }, [sshSessions, activeSshSessionId, isSshMinimized]);
 
+  // Whether this user may use Web-SSH (admins always; viewers only when an admin enabled it)
+  const refreshWebSshAccess = useCallback(async () => {
+    if (!currentUser) {
+      setWebSshAllowed(false);
+      return;
+    }
+    try {
+      const resp = await apiFetch('/webssh/status');
+      const data = await resp.json().catch(() => ({}));
+      const allowed = resp.ok && data.allowed === true;
+      setWebSshAllowed(allowed);
+      if (!allowed) {
+        setSshSessions([]);
+        setActiveSshSessionId(null);
+      }
+    } catch (_) {
+      setWebSshAllowed(false);
+    }
+  }, [currentUser]);
+
+  useEffect(() => {
+    refreshWebSshAccess();
+  }, [refreshWebSshAccess]);
+
   const handleOpenWebSsh = useCallback((node = null) => {
     const id = `ssh-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
     setSshSessions((prev) => [...prev, { id, node }]);
@@ -1858,6 +1886,7 @@
         onOpenZabbix={() => setZabbixModalOpen(true)}
         onOpenAuditLog={() => setAuditLogOpen(true)}
         onOpenDiscovery={() => setDiscoveryModalOpen(true)}
+        onOpenWebSshSettings={() => setWebSshSettingsOpen(true)}
         onLogout={handleLogout}
       />
 
@@ -1999,7 +2028,7 @@
           onToggleLayer={handleToggleLayer}
           onResetLayers={handleResetLayers}
           onDuplicateNode={handleDuplicateNode}
-          onOpenWebSsh={handleOpenWebSsh}
+          onOpenWebSsh={webSshAllowed ? handleOpenWebSsh : undefined}
           onQuickUpdateLink={handleQuickUpdateLink}
           showToast={showToast}
           pingStatuses={pingStatuses}
@@ -2125,7 +2154,7 @@
           setSelectedNodeIds((prev) => prev.filter((nId) => nId !== id));
         }}
         onJumpToRemoteSite={handleJumpToRemoteSite}
-        onOpenWebSsh={handleOpenWebSsh}
+        onOpenWebSsh={webSshAllowed ? handleOpenWebSsh : undefined}
         onClose={() => setEditingNode(null)}
       />
 
@@ -2282,6 +2311,15 @@
       />
 
       {isAdmin && (
+        <WebSshSettingsModal
+          isOpen={webSshSettingsOpen}
+          onToast={showToast}
+          onSaved={refreshWebSshAccess}
+          onClose={() => setWebSshSettingsOpen(false)}
+        />
+      )}
+
+      {isAdmin && (
         <DiscoveryModal
           isOpen={discoveryModalOpen}
           activeSite={activeSite}
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/frontend/src/components/canvas/CanvasContextMenu.jsx B/frontend/src/components/canvas/CanvasContextMenu.jsx
--- A/frontend/src/components/canvas/CanvasContextMenu.jsx	2026-12-10 20:44:37.706808687 +0000
+++ B/frontend/src/components/canvas/CanvasContextMenu.jsx	2026-12-13 19:02:22.073847851 +0000
@@ -143,12 +143,12 @@
         {/* Direct Management / Console Links */}
         {(node.url || cleanHostIp || !isRemotePeer) && (
           <div className="py-1 border-t border-neutral-800">
-            {!isRemotePeer && (
+            {!isRemotePeer && onOpenWebSsh && (
               <button
                 type="button"
                 onClick={() => {
                   onClose();
-                  onOpenWebSsh?.(node);
+                  onOpenWebSsh(node);
                 }}
                 className="w-full px-3.5 py-1.5 text-left text-emerald-300 hover:bg-emerald-500/15 flex items-center gap-2.5 transition-colors font-medium"
               >
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/frontend/src/components/layout/Navbar.jsx B/frontend/src/components/layout/Navbar.jsx
--- A/frontend/src/components/layout/Navbar.jsx	2026-12-10 20:44:37.765124745 +0000
+++ B/frontend/src/components/layout/Navbar.jsx	2026-12-13 19:02:22.072586988 +0000
@@ -25,6 +25,7 @@
   Info,
   History,
   Radar,
+  ShieldCheck,
   BellRing
 } from 'lucide-react';
 import pkg from '../../../package.json';
@@ -57,6 +58,7 @@
   onOpenUsers,
   onOpenAuditLog,
   onOpenDiscovery,
+  onOpenWebSshSettings,
   onLogout
 }) {
   const [siteMenuOpen, setSiteMenuOpen] = useState(false);
@@ -475,6 +477,19 @@
                 </button>
               )}
 
+              {isAdmin && (
+                <button
+                  onClick={() => {
+                    setUserMenuOpen(false);
+                    onOpenWebSshSettings?.();
+                  }}
+                  className="w-full px-3.5 py-2 text-left text-xs text-neutral-200 hover:bg-neutral-800 flex items-center gap-2.5"
+                >
+                  <ShieldCheck className="w-4 h-4 text-emerald-400" />
+                  <span>Web-SSH Security</span>
+                </button>
+              )}
+
               <button
                 onClick={() => {
                   setUserMenuOpen(false);
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/frontend/src/components/modals/WebSshModal.jsx B/frontend/src/components/modals/WebSshModal.jsx
--- A/frontend/src/components/modals/WebSshModal.jsx	2026-12-10 20:44:37.707369023 +0000
+++ B/frontend/src/components/modals/WebSshModal.jsx	2026-12-13 19:01:29.443432028 +0000
@@ -13,42 +13,21 @@
   Eye,
   EyeOff,
   KeyRound,
-  Lock
+  Lock,
+  ShieldCheck,
+  ShieldAlert
 } from 'lucide-react';
+import { apiFetch } from '../../api/client';
 import { Terminal } from '@xterm/xterm';
 import { FitAddon } from '@xterm/addon-fit';
 import '@xterm/xterm/css/xterm.css';
 
-function isTopoForgeToken(val) {
-  if (typeof val !== 'string') return false;
-  const trimmed = val.trim();
-  const parts = trimmed.split('.');
-  if (parts.length !== 2 || parts[0].length < 10 || parts[1].length < 10) return false;
-  try {
-    const b64 = parts[0].replace(/-/g, '+').replace(/_/g, '/');
-    const payload = JSON.parse(atob(b64));
-    return Boolean(payload && payload.id && payload.role && payload.exp);
-  } catch {
-    return false;
-  }
-}
-
-function getSessionToken() {
-  for (const store of [window.localStorage, window.sessionStorage]) {
-    try {
-      for (let i = 0; i < store.length; i++) {
-        const key = store.key(i);
-        const raw = key ? store.getItem(key) : null;
-        if (!raw) continue;
-        if (isTopoForgeToken(raw)) return raw.trim();
-        try {
-          const parsed = JSON.parse(raw);
-          if (parsed && isTopoForgeToken(parsed.token)) return parsed.token.trim();
-        } catch (_) {}
-      }
-    } catch (_) {}
-  }
-  return '';
+/** One-time ticket for the WebSocket upgrade; the session token never appears in a URL. */
+async function fetchSshTicket() {
+  const resp = await apiFetch('/webssh/ticket', { method: 'POST' });
+  const data = await resp.json().catch(() => ({}));
+  if (!resp.ok) throw new Error(data.error || `Ticket request failed (HTTP ${resp.status})`);
+  return data.ticket;
 }
 
 function extractInitialHost(node) {
@@ -85,6 +64,8 @@
 
   const [status, setStatus] = useState('idle'); // idle | connecting | connected | disconnected | error
   const [statusMessage, setStatusMessage] = useState('');
+  const [hostKeyPrompt, setHostKeyPrompt] = useState(null); // { host, port, keyType, fingerprint }
+  const [hostKeyAlert, setHostKeyAlert] = useState(null); // { host, port, expected, fingerprint }
 
   const terminalContainerRef = useRef(null);
   const termRef = useRef(null);
@@ -220,18 +201,13 @@
       return;
     }
 
-    const token = getSessionToken();
-    if (!token) {
-      setStatus('error');
-      setStatusMessage('Session token missing. Please refresh or log in again.');
-      return;
-    }
-
     closeWebSocket();
+    setHostKeyPrompt(null);
+    setHostKeyAlert(null);
     setStatus('connecting');
     setStatusMessage(`Connecting to ${cleanUser}@${cleanHost}:${port || 22}...`);
 
-    requestAnimationFrame(() => {
+    const openSocket = (ticket) => requestAnimationFrame(() => {
       fitAddonRef.current?.fit();
       const cols = termRef.current?.cols || 100;
       const rows = termRef.current?.rows || 30;
@@ -241,7 +217,7 @@
       );
 
       const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
-      const wsUrl = `${wsProto}//${window.location.host}/api/ssh-ws?token=${encodeURIComponent(token)}`;
+      const wsUrl = `${wsProto}//${window.location.host}/api/ssh-ws?ticket=${encodeURIComponent(ticket)}`;
       const ws = new WebSocket(wsUrl);
       wsRef.current = ws;
 
@@ -270,9 +246,22 @@
 
         if (msg.type === 'output') {
           termRef.current?.write(msg.data);
+        } else if (msg.type === 'hostkey') {
+          if (msg.status === 'new') {
+            setHostKeyPrompt({ host: msg.host, port: msg.port, keyType: msg.keyType, fingerprint: msg.fingerprint });
+            termRef.current?.writeln(
+              `\r\n\x1b[33m[Host key] First connection to ${msg.host}:${msg.port}. ${msg.keyType} ${msg.fingerprint}\x1b[0m`
+            );
+          } else if (msg.status === 'changed') {
+            setHostKeyAlert({ host: msg.host, port: msg.port, expected: msg.expected, fingerprint: msg.fingerprint });
+            termRef.current?.writeln(
+              `\r\n\x1b[41;97m WARNING: HOST KEY CHANGED for ${msg.host}:${msg.port} \x1b[0m\r\n\x1b[31m expected ${msg.expected}\r\n received ${msg.fingerprint}\x1b[0m`
+            );
+          }
         } else if (msg.type === 'status') {
           setStatus(msg.status);
           setStatusMessage(msg.message || '');
+          if (msg.status !== 'connecting') setHostKeyPrompt(null);
           if (msg.status === 'connected') {
             requestAnimationFrame(() => {
               syncTerminalSize();
@@ -282,6 +271,7 @@
             termRef.current?.writeln(`\r\n\x1b[33m[${msg.message || 'Session closed'}]\x1b[0m`);
           }
         } else if (msg.type === 'error') {
+          setHostKeyPrompt(null);
           setStatus('error');
           setStatusMessage(msg.message || 'Connection failed');
           termRef.current?.writeln(
@@ -302,9 +292,29 @@
         }
       };
     });
+
+    fetchSshTicket()
+      .then((ticket) => openSocket(ticket))
+      .catch((err) => {
+        setStatus('error');
+        setStatusMessage(err.message || 'Web-SSH is not available.');
+        termRef.current?.writeln(`\r\n\x1b[31m[Web-SSH] ${err.message || 'Not available'}\x1b[0m`);
+      });
+  };
+
+  const answerHostKey = (accept) => {
+    const ws = wsRef.current;
+    if (ws && ws.readyState === WebSocket.OPEN) {
+      ws.send(JSON.stringify({ type: 'hostkey-response', accept }));
+    }
+    if (accept) {
+      termRef.current?.writeln('\x1b[32m[Host key] Trusted and saved.\x1b[0m');
+    }
+    setHostKeyPrompt(null);
   };
 
   const handleDisconnect = () => {
+    setHostKeyPrompt(null);
     closeWebSocket();
     setStatus('disconnected');
     setStatusMessage('Disconnected by user.');
@@ -494,7 +504,73 @@
             : 'flex-1 min-h-0 p-2.5 bg-[#0d1117] flex flex-col overflow-hidden'
         }
       >
-        <div ref={terminalContainerRef} className="w-full h-full" />
+        <div className="relative w-full h-full">
+          <div ref={terminalContainerRef} className="w-full h-full" />
+
+          {hostKeyPrompt && (
+            <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/60 p-4">
+              <div className="w-full max-w-lg bg-[#161b22] border border-amber-500/40 rounded-2xl p-5 shadow-2xl space-y-3">
+                <div className="flex items-center gap-2 text-sm font-semibold text-amber-300">
+                  <ShieldCheck className="w-4 h-4" />
+                  <span>Verify the host key of {hostKeyPrompt.host}:{hostKeyPrompt.port}</span>
+                </div>
+                <p className="text-xs text-neutral-300 leading-relaxed">
+                  This is the first connection to this device. Compare the fingerprint with the device
+                  (for example <span className="font-mono text-neutral-200">show crypto key mypubkey</span> or
+                  <span className="font-mono text-neutral-200"> ssh-keygen -lf</span>). Once trusted, any later change
+                  of this key will block the connection.
+                </p>
+                <div className="bg-[#0d1117] border border-neutral-800 rounded-lg px-3 py-2">
+                  <div className="text-[10px] uppercase tracking-wide text-neutral-500">{hostKeyPrompt.keyType}</div>
+                  <div className="font-mono text-xs text-neutral-100 break-all">{hostKeyPrompt.fingerprint}</div>
+                </div>
+                <div className="flex justify-end gap-2 pt-1">
+                  <button
+                    type="button"
+                    onClick={() => answerHostKey(false)}
+                    className="px-3 py-1.5 text-xs font-medium text-neutral-200 bg-neutral-800 hover:bg-neutral-700 rounded-lg"
+                  >
+                    Cancel
+                  </button>
+                  <button
+                    type="button"
+                    onClick={() => answerHostKey(true)}
+                    className="px-3 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded-lg"
+                  >
+                    Trust and connect
+                  </button>
+                </div>
+              </div>
+            </div>
+          )}
+
+          {hostKeyAlert && (
+            <div className="absolute left-3 right-3 top-3 z-10 bg-red-950/95 border border-red-500/50 rounded-xl p-3 shadow-2xl">
+              <div className="flex items-start gap-2">
+                <ShieldAlert className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
+                <div className="text-xs text-red-100 space-y-1 min-w-0">
+                  <div className="font-semibold">
+                    Host key changed for {hostKeyAlert.host}:{hostKeyAlert.port}. Connection refused.
+                  </div>
+                  <div className="text-red-200/90">
+                    This can mean someone is intercepting the connection. If the device was replaced or its SSH key
+                    regenerated, an administrator can remove the old key under Web-SSH Security.
+                  </div>
+                  <div className="font-mono text-[11px] text-red-200/80 break-all">expected {hostKeyAlert.expected}</div>
+                  <div className="font-mono text-[11px] text-red-200/80 break-all">received {hostKeyAlert.fingerprint}</div>
+                </div>
+                <button
+                  type="button"
+                  onClick={() => setHostKeyAlert(null)}
+                  className="ml-auto p-0.5 text-red-300 hover:text-white"
+                  title="Dismiss"
+                >
+                  <X className="w-3.5 h-3.5" />
+                </button>
+              </div>
+            </div>
+          )}
+        </div>
       </div>
     </div>
   );
diff -ruN '--exclude=.patch-backup*' '--exclude=__pycache__' A/frontend/src/components/modals/WebSshSettingsModal.jsx B/frontend/src/components/modals/WebSshSettingsModal.jsx
--- A/frontend/src/components/modals/WebSshSettingsModal.jsx	1970-01-01 00:00:00.000000000 +0000
+++ B/frontend/src/components/modals/WebSshSettingsModal.jsx	2026-12-13 19:02:12.379549552 +0000
@@ -0,0 +1,322 @@
+import React, { useCallback, useEffect, useState } from 'react';
+import { ShieldCheck, X, Save, Trash2, RefreshCw, KeyRound, Network, Users, Info } from 'lucide-react';
+import { apiFetch } from '../../api/client';
+
+const inputCls =
+  'w-full px-2.5 py-1.5 rounded-lg bg-[#1b1b1e] border border-neutral-700 text-xs text-neutral-100 focus:outline-none focus:border-emerald-500';
+const btnCls = 'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-50';
+
+async function api(path, options = {}) {
+  const resp = await apiFetch(`/webssh${path}`, {
+    ...options,
+    body: options.body ? JSON.stringify(options.body) : undefined
+  });
+  const data = await resp.json().catch(() => ({}));
+  if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
+  return data;
+}
+
+const fmtDate = (ts) => (ts ? new Date(ts).toLocaleString() : '-');
+
+const isValidCidr = (line) => {
+  const [addr, prefix, extra] = line.split('/');
+  if (extra !== undefined) return false;
+  const v4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(addr);
+  const v6 = !v4 && addr.includes(':') && /^[0-9a-fA-F:.]+$/.test(addr);
+  if (!v4 && !v6) return false;
+  if (prefix === undefined) return true;
+  const n = Number(prefix);
+  return /^\d+$/.test(prefix) && n >= 0 && n <= (v4 ? 32 : 128);
+};
+
+function AccessTab({ onToast, onSaved }) {
+  const [form, setForm] = useState(null);
+  const [saving, setSaving] = useState(false);
+  const [error, setError] = useState('');
+
+  const load = useCallback(async () => {
+    try {
+      const cfg = await api('/config');
+      setForm({
+        viewerAccess: cfg.viewerAccess,
+        allowedCidrs: cfg.allowedCidrs.join('\n'),
+        allowedPorts: cfg.allowedPorts.join(', '),
+        maxSessionsPerUser: String(cfg.maxSessionsPerUser),
+        idleTimeoutMin: String(cfg.idleTimeoutMin),
+        maxSessionHours: String(cfg.maxSessionHours)
+      });
+    } catch (err) {
+      setError(err.message);
+    }
+  }, []);
+
+  useEffect(() => {
+    load();
+  }, [load]);
+
+  if (!form) {
+    return <div className="p-6 text-xs text-neutral-400">{error || 'Loading...'}</div>;
+  }
+
+  const cidrLines = form.allowedCidrs.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
+  const badCidrs = cidrLines.filter((l) => !isValidCidr(l));
+  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));
+
+  const save = async () => {
+    setError('');
+    if (badCidrs.length) {
+      setError(`Invalid subnet: ${badCidrs[0]}`);
+      return;
+    }
+    setSaving(true);
+    try {
+      await api('/config', {
+        method: 'PUT',
+        body: {
+          viewerAccess: form.viewerAccess,
+          allowedCidrs: cidrLines,
+          allowedPorts: form.allowedPorts,
+          maxSessionsPerUser: Number(form.maxSessionsPerUser),
+          idleTimeoutMin: Number(form.idleTimeoutMin),
+          maxSessionHours: Number(form.maxSessionHours)
+        }
+      });
+      await load();
+      onToast?.('Web-SSH security settings saved');
+      onSaved?.();
+    } catch (err) {
+      setError(err.message);
+    } finally {
+      setSaving(false);
+    }
+  };
+
+  return (
+    <div className="p-5 space-y-5 overflow-y-auto">
+      <section className="space-y-2">
+        <div className="flex items-center gap-2 text-xs font-semibold text-white">
+          <Users className="w-4 h-4 text-blue-400" /> Who may open Web-SSH sessions
+        </div>
+        <label className="flex items-start gap-2.5 text-xs text-neutral-300 bg-[#1b1b1e] border border-neutral-800 rounded-lg p-3 cursor-pointer">
+          <input type="checkbox" checked={form.viewerAccess} onChange={set('viewerAccess')} className="mt-0.5 accent-emerald-500" />
+          <span>
+            <span className="font-medium text-neutral-100">Allow Viewer accounts</span>
+            <span className="block text-neutral-400 mt-0.5">
+              Administrators can always use Web-SSH. When off, Viewers do not see Web-SSH and the server refuses their sessions.
+              Viewers can never trust a new host key.
+            </span>
+          </span>
+        </label>
+      </section>
+
+      <section className="space-y-2">
+        <div className="flex items-center gap-2 text-xs font-semibold text-white">
+          <Network className="w-4 h-4 text-emerald-400" /> Allowed targets
+        </div>
+        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
+          <div className="sm:col-span-2">
+            <label className="block text-[11px] text-neutral-400 mb-1">Allowed subnets (one per line, CIDR)</label>
+            <textarea
+              rows={6}
+              value={form.allowedCidrs}
+              onChange={set('allowedCidrs')}
+              placeholder={'10.10.0.0/16\n172.16.50.0/24'}
+              className={`${inputCls} font-mono ${badCidrs.length ? 'border-red-500' : ''}`}
+            />
+            {badCidrs.length > 0 && <div className="text-[11px] text-red-400 mt-1">Invalid: {badCidrs.join(', ')}</div>}
+          </div>
+          <div className="space-y-3">
+            <div>
+              <label className="block text-[11px] text-neutral-400 mb-1">Allowed TCP ports</label>
+              <input value={form.allowedPorts} onChange={set('allowedPorts')} placeholder="22" className={`${inputCls} font-mono`} />
+            </div>
+            <div className="text-[11px] text-neutral-400 bg-[#1b1b1e] border border-neutral-800 rounded-lg p-2.5 leading-relaxed flex gap-2">
+              <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-neutral-500" />
+              <span>
+                {cidrLines.length
+                  ? 'Only addresses inside these subnets are allowed, including topology devices outside them.'
+                  : 'No subnets set: only the IP addresses of devices drawn in the topology are allowed.'}{' '}
+                Host names are resolved on the server and checked by address.
+              </span>
+            </div>
+          </div>
+        </div>
+      </section>
+
+      <section className="space-y-2">
+        <div className="flex items-center gap-2 text-xs font-semibold text-white">
+          <RefreshCw className="w-4 h-4 text-amber-400" /> Session limits
+        </div>
+        <div className="grid grid-cols-3 gap-3">
+          <div>
+            <label className="block text-[11px] text-neutral-400 mb-1">Open sessions per user (1-50)</label>
+            <input type="number" min="1" max="50" value={form.maxSessionsPerUser} onChange={set('maxSessionsPerUser')} className={inputCls} />
+          </div>
+          <div>
+            <label className="block text-[11px] text-neutral-400 mb-1">Idle timeout, minutes (1-1440)</label>
+            <input type="number" min="1" max="1440" value={form.idleTimeoutMin} onChange={set('idleTimeoutMin')} className={inputCls} />
+          </div>
+          <div>
+            <label className="block text-[11px] text-neutral-400 mb-1">Maximum session, hours (1-72)</label>
+            <input type="number" min="1" max="72" value={form.maxSessionHours} onChange={set('maxSessionHours')} className={inputCls} />
+          </div>
+        </div>
+      </section>
+
+      {error && <div className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">{error}</div>}
+
+      <div className="flex justify-end">
+        <button
+          type="button"
+          onClick={save}
+          disabled={saving || badCidrs.length > 0}
+          className={`${btnCls} text-white bg-emerald-600 hover:bg-emerald-500`}
+        >
+          <Save className="w-3.5 h-3.5" /> {saving ? 'Saving...' : 'Save settings'}
+        </button>
+      </div>
+    </div>
+  );
+}
+
+function KnownHostsTab({ onToast }) {
+  const [hosts, setHosts] = useState(null);
+  const [error, setError] = useState('');
+  const [busy, setBusy] = useState('');
+
+  const load = useCallback(async () => {
+    try {
+      setHosts((await api('/known-hosts')).hosts);
+    } catch (err) {
+      setError(err.message);
+    }
+  }, []);
+
+  useEffect(() => {
+    load();
+  }, [load]);
+
+  const remove = async (h) => {
+    if (!window.confirm(`Remove the trusted host key of ${h.host}:${h.port}?\n\nThe next connection will ask an administrator to verify the new key.`)) return;
+    const key = `${h.host}:${h.port}`;
+    setBusy(key);
+    try {
+      await api(`/known-hosts/${encodeURIComponent(h.host)}/${h.port}`, { method: 'DELETE' });
+      onToast?.(`Removed host key of ${key}`);
+      await load();
+    } catch (err) {
+      setError(err.message);
+    } finally {
+      setBusy('');
+    }
+  };
+
+  return (
+    <div className="p-5 space-y-3 overflow-y-auto">
+      <p className="text-[11px] text-neutral-400 leading-relaxed">
+        A device's key is saved the first time an administrator confirms it. Later connections are refused if the key changes.
+        Remove a key only when you know why it changed, for example after replacing the device or regenerating its SSH key.
+      </p>
+      {error && <div className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">{error}</div>}
+      {!hosts ? (
+        <div className="text-xs text-neutral-400">Loading...</div>
+      ) : hosts.length === 0 ? (
+        <div className="text-xs text-neutral-500 bg-[#1b1b1e] border border-neutral-800 rounded-lg p-4 text-center">
+          No trusted host keys yet. They are added when an administrator connects to a device for the first time.
+        </div>
+      ) : (
+        <div className="border border-neutral-800 rounded-lg overflow-hidden">
+          <table className="w-full text-xs">
+            <thead className="bg-[#1b1b1e] text-neutral-400">
+              <tr>
+                <th className="text-left font-medium px-3 py-2">Device</th>
+                <th className="text-left font-medium px-3 py-2">Fingerprint</th>
+                <th className="text-left font-medium px-3 py-2">Trusted by</th>
+                <th className="text-left font-medium px-3 py-2">Last seen</th>
+                <th className="px-3 py-2" />
+              </tr>
+            </thead>
+            <tbody>
+              {hosts.map((h) => (
+                <tr key={`${h.host}:${h.port}`} className="border-t border-neutral-800 align-top">
+                  <td className="px-3 py-2 font-mono text-neutral-100 whitespace-nowrap">{h.host}:{h.port}</td>
+                  <td className="px-3 py-2">
+                    <div className="text-[10px] text-neutral-500">{h.keyType}</div>
+                    <div className="font-mono text-[11px] text-neutral-200 break-all">{h.fingerprint}</div>
+                  </td>
+                  <td className="px-3 py-2 text-neutral-300 whitespace-nowrap">
+                    {h.acceptedBy || '-'}
+                    <div className="text-[10px] text-neutral-500">{fmtDate(h.firstSeenAt)}</div>
+                  </td>
+                  <td className="px-3 py-2 text-neutral-400 whitespace-nowrap">{fmtDate(h.lastSeenAt)}</td>
+                  <td className="px-3 py-2 text-right">
+                    <button
+                      type="button"
+                      onClick={() => remove(h)}
+                      disabled={busy === `${h.host}:${h.port}`}
+                      className={`${btnCls} text-red-300 bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 ml-auto`}
+                      title="Remove trusted key"
+                    >
+                      <Trash2 className="w-3.5 h-3.5" /> Remove
+                    </button>
+                  </td>
+                </tr>
+              ))}
+            </tbody>
+          </table>
+        </div>
+      )}
+    </div>
+  );
+}
+
+export default function WebSshSettingsModal({ isOpen, onClose, onToast, onSaved }) {
+  const [tab, setTab] = useState('access');
+  if (!isOpen) return null;
+
+  return (
+    <div
+      className="fixed inset-0 z-[145] bg-black/75 backdrop-blur-sm flex items-center justify-center p-3 sm:p-5"
+      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
+    >
+      <div className="w-full max-w-3xl max-h-[88vh] bg-[#232326] border border-neutral-700/90 rounded-2xl shadow-2xl flex flex-col overflow-hidden text-neutral-200">
+        <div className="px-5 py-3.5 bg-[#1b1b1e] border-b border-neutral-800 flex items-center justify-between gap-3 shrink-0">
+          <div className="flex items-center gap-3">
+            <div className="w-9 h-9 rounded-xl bg-emerald-500/15 border border-emerald-500/35 flex items-center justify-center">
+              <ShieldCheck className="w-5 h-5 text-emerald-400" />
+            </div>
+            <div>
+              <h2 className="text-sm font-bold text-white tracking-wide">Web-SSH Security</h2>
+              <p className="text-[11px] text-neutral-400">Access, allowed targets, session limits and trusted host keys</p>
+            </div>
+          </div>
+          <button type="button" onClick={onClose} className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg">
+            <X className="w-4 h-4" />
+          </button>
+        </div>
+
+        <div className="px-5 pt-2.5 bg-[#1e1e22] border-b border-neutral-800 flex gap-2 shrink-0">
+          {[
+            ['access', 'Access & targets', ShieldCheck],
+            ['hosts', 'Trusted host keys', KeyRound]
+          ].map(([key, label, Icon]) => (
+            <button
+              key={key}
+              type="button"
+              onClick={() => setTab(key)}
+              className={`flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 -mb-px transition-colors ${
+                tab === key ? 'border-emerald-500 text-white' : 'border-transparent text-neutral-400 hover:text-neutral-200'
+              }`}
+            >
+              <Icon className="w-3.5 h-3.5" /> {label}
+            </button>
+          ))}
+        </div>
+
+        <div className="flex-1 min-h-0 flex flex-col">
+          {tab === 'access' ? <AccessTab onToast={onToast} onSaved={onSaved} /> : <KnownHostsTab onToast={onToast} />}
+        </div>
+      </div>
+    </div>
+  );
+}
PATCH_EOF

echo "==> Dry run..."
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git apply --check "$PATCH_FILE"; MODE=git
else
  command -v patch >/dev/null 2>&1 || { echo "ERROR: install 'patch' (sudo apt install patch)." >&2; exit 1; }
  patch -p1 --dry-run --forward < "$PATCH_FILE" >/dev/null; MODE=patch
fi
echo "    OK"

mkdir -p "$BACKUP_DIR"
for f in "${FILES[@]}"; do mkdir -p "$BACKUP_DIR/$(dirname "$f")"; cp -p "$f" "$BACKUP_DIR/$f"; done
echo "==> Applying patch (backup: $BACKUP_DIR)"
if [[ $MODE == git ]]; then git apply "$PATCH_FILE"; else patch -p1 --forward --no-backup-if-mismatch < "$PATCH_FILE" >/dev/null; fi

echo "==> Syntax check"
for f in backend/server.js backend/routes/webssh.routes.js backend/services/webSshPolicy.service.js \
         backend/services/sshTerminal.service.js backend/services/auditLog.service.js; do node --check "$f"; done
echo "    OK"

if [[ -d frontend/node_modules ]]; then
  echo "==> Building frontend"
  (cd frontend && npm run build >/dev/null) && echo "    OK"
else
  echo "    frontend/node_modules not found: run 'cd frontend && npm install && npm run build' yourself."
fi

cat <<'MSG'

Done. Next steps:

 1) Deploy frontend + restart backend
      sudo cp -r frontend/dist/. /var/www/topoforge/
      sudo systemctl restart topoforge
    Users must reload the page once (the old page still sends the token in the URL and is refused).

 2) User menu > Web-SSH Security (admin)
      - Allowed subnets: your management networks, one per line, e.g. 10.10.0.0/16
        (empty = only devices drawn in the topology)
      - Allowed TCP ports (default 22)
      - Allow Viewer accounts: off by default
      - Session limits: 5 sessions / 30 min idle / 8 h

 3) First connection to each device: an administrator sees the host key fingerprint and
    clicks "Trust and connect". Compare it with the device if you can:
      Cisco IOS/IOS-XE : show ip ssh   /   show crypto key mypubkey rsa
      Linux            : ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
    Until an administrator has done this once, Viewers cannot connect to that device.

 4) Optional, recommended: stop logging the terminal endpoint in nginx (no secrets are in the
    URL any more, but the log is still noise). In /etc/nginx/sites-available/topoforge add
    "access_log off;" in a "location /api/ssh-ws" block (see README).

Rollback: copy the files back from the backup folder, delete backend/routes/webssh.routes.js,
backend/services/webSshPolicy.service.js and frontend/src/components/modals/WebSshSettingsModal.jsx,
then rebuild/restart. The ssh_known_hosts table and webssh_* settings can stay; older versions ignore them.
MSG
