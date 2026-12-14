const { URL } = require('url');
const { WebSocketServer } = require('ws');
const { Client: SshClient } = require('ssh2');
const { db } = require('../db/database');
const { recordAuditLog } = require('./auditLog.service');
const policy = require('./webSshPolicy.service');

const SSH_ALGORITHMS = {
  kex: [
    'curve25519-sha256',
    'curve25519-sha256@libssh.org',
    'ecdh-sha2-nistp256',
    'ecdh-sha2-nistp384',
    'ecdh-sha2-nistp521',
    'diffie-hellman-group-exchange-sha256',
    'diffie-hellman-group14-sha256',
    'diffie-hellman-group16-sha512',
    'diffie-hellman-group14-sha1'
  ],
  cipher: [
    'chacha20-poly1305@openssh.com',
    'aes128-gcm',
    'aes128-gcm@openssh.com',
    'aes256-gcm',
    'aes256-gcm@openssh.com',
    'aes128-ctr',
    'aes192-ctr',
    'aes256-ctr',
    'aes256-cbc',
    'aes128-cbc',
    '3des-cbc'
  ],
  serverHostKey: [
    'ssh-ed25519',
    'ecdsa-sha2-nistp256',
    'ecdsa-sha2-nistp384',
    'ecdsa-sha2-nistp521',
    'rsa-sha2-512',
    'rsa-sha2-256',
    'ssh-rsa'
  ],
  hmac: [
    'hmac-sha2-256-etm@openssh.com',
    'hmac-sha2-512-etm@openssh.com',
    'hmac-sha2-256',
    'hmac-sha2-512',
    'hmac-sha1'
  ]
};

const READY_TIMEOUT_MS = 15000;
const HOSTKEY_PROMPT_TIMEOUT_MS = 60000;
// When a new host key may need the user's confirmation, the SSH handshake must wait for it.
const READY_TIMEOUT_WITH_PROMPT_MS = READY_TIMEOUT_MS + HOSTKEY_PROMPT_TIMEOUT_MS;
const TIMER_TICK_MS = 15000;

function sendJson(ws, payload) {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

function rejectUpgrade(socket, code, text) {
  try {
    socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch (_) {}
  socket.destroy();
}

function hostnameOf(hostHeader) {
  const h = String(hostHeader || '').split(',')[0].trim();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']')).toLowerCase();
  return h.replace(/:\d+$/, '').toLowerCase();
}

/** Browser requests must come from the page TopoForge itself served (blocks cross-site WebSocket hijacking). */
function originAllowed(request) {
  const origin = request.headers.origin;
  if (!origin) return true; // non-browser clients still need a valid ticket
  let originHost;
  try {
    originHost = new URL(origin).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return false;
  }
  const hosts = [request.headers['x-forwarded-host'], request.headers.host].filter(Boolean).map(hostnameOf);
  return hosts.includes(originHost);
}

function clientIpOf(request) {
  const raw =
    request.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
    request.headers['x-real-ip'] ||
    request.socket?.remoteAddress ||
    '';
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

function loadUser(id) {
  return db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(id) || null;
}

function attachSshWebSocketServer(httpServer) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  httpServer.on('upgrade', (request, socket, head) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    } catch {
      socket.destroy();
      return;
    }

    if (parsedUrl.pathname !== '/api/ssh-ws') {
      return;
    }

    if (!originAllowed(request)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    // Only a one-time ticket from POST /api/webssh/ticket is accepted; session tokens are never put in URLs.
    const userId = policy.redeemTicket(parsedUrl.searchParams.get('ticket') || '');
    if (!userId) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    const dbUser = loadUser(userId);
    if (!dbUser || !policy.canUseWebSsh(dbUser)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }

    const clientIp = clientIpOf(request);
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request, dbUser, clientIp);
    });
  });

  wss.on('connection', (ws, _request, user, clientIp = '') => {
    let activeTarget = null;
    let sshConn = null;
    let sshStream = null;
    let isClosing = false;
    let counted = false;
    let pendingHostKey = null;
    let hostKeyRejected = false;
    let quietClose = false; // the user was already told why the session ended
    let sessionStartedAt = 0;
    let lastActivityAt = Date.now();
    let connectSeq = 0;

    const audit = (action, targetName, details) =>
      recordAuditLog({
        username: user.username,
        userRole: user.role,
        ipAddress: clientIp,
        category: 'ssh',
        action,
        targetName,
        details
      });

    const clearPendingHostKey = (accept) => {
      if (!pendingHostKey) return;
      const p = pendingHostKey;
      pendingHostKey = null;
      clearTimeout(p.timer);
      try {
        p.verify(Boolean(accept));
      } catch (_) {}
    };

    const releaseSessionSlot = () => {
      if (counted) {
        counted = false;
        policy.sessionClosed(user.id);
      }
    };

    const cleanupSsh = () => {
      clearPendingHostKey(false);
      if (sshStream) {
        try {
          sshStream.end();
        } catch (_) {}
        sshStream = null;
      }
      if (sshConn) {
        try {
          sshConn.end();
        } catch (_) {}
        sshConn = null;
      }
      releaseSessionSlot();
    };

    // Idle and maximum-duration limits
    const timer = setInterval(() => {
      if (!sshStream || !sessionStartedAt) return;
      const cfg = policy.getConfig();
      const now = Date.now();
      let reason = '';
      if (now - lastActivityAt > cfg.idleTimeoutMin * 60000) {
        reason = `Session closed after ${cfg.idleTimeoutMin} min without input.`;
      } else if (now - sessionStartedAt > cfg.maxSessionHours * 3600000) {
        reason = `Session closed after reaching the ${cfg.maxSessionHours} h limit.`;
      }
      if (reason) {
        audit('SSH_TIMEOUT', activeTarget || '', reason);
        sendJson(ws, { type: 'status', status: 'disconnected', message: reason });
        quietClose = true;
        cleanupSsh();
      }
    }, TIMER_TICK_MS);

    const startSession = async (msg) => {
      cleanupSsh();
      hostKeyRejected = false;
      quietClose = false;
      const seq = ++connectSeq;

      const requestedHost = String(msg.host || '').trim().split('/')[0];
      const port = Math.min(65535, Math.max(1, Number(msg.port) || 22));
      const username = String(msg.username || '').trim();
      const password = typeof msg.password === 'string' ? msg.password : '';
      const privateKey = typeof msg.privateKey === 'string' ? msg.privateKey.trim() : '';
      const cols = Math.min(400, Math.max(20, Number(msg.cols) || 100));
      const rows = Math.min(200, Math.max(10, Number(msg.rows) || 30));

      if (!requestedHost || !username) {
        sendJson(ws, { type: 'error', message: 'Host IP/hostname and username are required.' });
        return;
      }

      // Role or settings may have changed since the WebSocket was opened
      const freshUser = loadUser(user.id);
      if (!freshUser || !policy.canUseWebSsh(freshUser)) {
        sendJson(ws, { type: 'error', message: 'Web-SSH is restricted to administrators.' });
        ws.close();
        return;
      }
      user.role = freshUser.role;

      const cfg = policy.getConfig();
      if (policy.sessionCount(user.id) >= cfg.maxSessionsPerUser) {
        sendJson(ws, {
          type: 'error',
          message: `You already have ${cfg.maxSessionsPerUser} open Web-SSH sessions. Close one first.`
        });
        return;
      }

      const verdict = await policy.checkTarget(requestedHost, port);
      if (seq !== connectSeq || ws.readyState !== 1) return; // superseded or closed meanwhile
      if (!verdict.ok) {
        audit('SSH_DENIED', `${username}@${requestedHost}:${port}`, verdict.reason);
        sendJson(ws, { type: 'error', message: verdict.reason });
        return;
      }

      const address = verdict.address;
      const shownTarget = address === requestedHost ? `${address}:${port}` : `${requestedHost} (${address}):${port}`;
      const target = `${username}@${address}:${port}`;
      const known = policy.getKnownHost(address, port);
      const mayPrompt = !known && user.role === 'admin';

      sendJson(ws, {
        type: 'status',
        status: 'connecting',
        message: `Connecting to ${username}@${shownTarget}...`
      });

      const conn = new SshClient();
      sshConn = conn;

      conn.on('ready', () => {
        conn.shell({ term: 'xterm-256color', cols, rows }, (err, stream) => {
          if (err) {
            sendJson(ws, { type: 'error', message: `Shell allocation failed: ${err.message}` });
            cleanupSsh();
            return;
          }

          sshStream = stream;
          activeTarget = target;
          sessionStartedAt = Date.now();
          lastActivityAt = sessionStartedAt;
          if (!counted) {
            counted = true;
            policy.sessionOpened(user.id);
          }
          audit('SSH_CONNECT', activeTarget, `Opened Web-SSH session to ${activeTarget}`);
          sendJson(ws, {
            type: 'status',
            status: 'connected',
            message: `Connected to ${shownTarget} (by ${user.username})`
          });

          stream.on('data', (chunk) => {
            sendJson(ws, { type: 'output', data: chunk.toString('utf8') });
          });

          stream.stderr.on('data', (chunk) => {
            sendJson(ws, { type: 'output', data: chunk.toString('utf8') });
          });

          stream.on('close', () => {
            if (!isClosing && !quietClose) {
              sendJson(ws, { type: 'status', status: 'disconnected', message: 'Remote SSH session closed.' });
            }
            cleanupSsh();
          });
        });
      });

      // Support network appliances using keyboard-interactive PAM auth
      conn.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
        finish(prompts.map(() => password));
      });

      conn.on('error', (err) => {
        if (!hostKeyRejected) {
          audit('SSH_FAILED', target, `Web-SSH error: ${err.message || 'Connection failed'}`);
          sendJson(ws, { type: 'error', message: err.message || 'SSH connection failed.' });
        }
        cleanupSsh();
      });

      conn.on('close', () => {
        if (activeTarget) {
          audit('SSH_DISCONNECT', activeTarget, `Closed Web-SSH session to ${activeTarget}`);
          activeTarget = null;
        }
        if (!isClosing && !hostKeyRejected && !quietClose) {
          sendJson(ws, { type: 'status', status: 'disconnected', message: 'Connection terminated.' });
        }
        if (sshConn === conn) {
          sshConn = null;
          sshStream = null;
        }
        releaseSessionSlot();
      });

      const connectConfig = {
        host: address, // connect to the address that was checked, not to a name that could re-resolve
        port,
        username,
        readyTimeout: mayPrompt ? READY_TIMEOUT_WITH_PROMPT_MS : READY_TIMEOUT_MS,
        keepaliveInterval: 15000,
        keepaliveCountMax: 4,
        tryKeyboard: true,
        algorithms: SSH_ALGORITHMS,
        hostVerifier: (key, verify) => {
          const fingerprint = policy.fingerprintOf(key);
          const keyType = policy.parseKeyType(key);
          const stored = policy.getKnownHost(address, port);

          if (stored) {
            if (stored.fingerprint === fingerprint) {
              policy.touchKnownHost(address, port);
              verify(true);
              return;
            }
            hostKeyRejected = true;
            audit(
              'SSH_HOSTKEY_MISMATCH',
              `${address}:${port}`,
              `Host key changed for ${address}:${port}: expected ${stored.fingerprint} (${stored.key_type}), got ${fingerprint} (${keyType}). Connection refused.`
            );
            sendJson(ws, {
              type: 'hostkey',
              status: 'changed',
              host: address,
              port,
              keyType,
              fingerprint,
              expected: stored.fingerprint
            });
            sendJson(ws, {
              type: 'error',
              message: `HOST KEY CHANGED for ${address}:${port}. Connection refused. If the device was replaced, an administrator must remove the old key in Web-SSH settings.`
            });
            verify(false);
            return;
          }

          if (user.role !== 'admin') {
            hostKeyRejected = true;
            audit('SSH_HOSTKEY_UNTRUSTED', `${address}:${port}`, `Unknown host key ${fingerprint} (${keyType}); viewers cannot trust new keys.`);
            sendJson(ws, {
              type: 'error',
              message: `The host key of ${address}:${port} is not trusted yet. An administrator must connect once to verify it.`
            });
            verify(false);
            return;
          }

          // Trust on first use: ask the administrator to confirm the fingerprint
          pendingHostKey = {
            verify: (accept) => {
              if (accept) {
                policy.saveKnownHost(address, port, keyType, fingerprint, user.username);
                audit('SSH_HOSTKEY_TRUSTED', `${address}:${port}`, `Trusted host key ${fingerprint} (${keyType}) for ${address}:${port}`);
              } else {
                hostKeyRejected = true;
                sendJson(ws, { type: 'error', message: 'Host key not accepted. Connection cancelled.' });
              }
              verify(Boolean(accept));
            },
            timer: setTimeout(() => clearPendingHostKey(false), HOSTKEY_PROMPT_TIMEOUT_MS)
          };
          sendJson(ws, { type: 'hostkey', status: 'new', host: address, port, keyType, fingerprint });
        }
      };

      if (privateKey) {
        connectConfig.privateKey = privateKey;
        if (password) connectConfig.passphrase = password;
      } else {
        connectConfig.password = password;
      }

      try {
        conn.connect(connectConfig);
      } catch (err) {
        sendJson(ws, { type: 'error', message: `SSH initialization error: ${err.message}` });
        cleanupSsh();
      }
    };

    ws.on('message', (rawMessage) => {
      let msg;
      try {
        msg = JSON.parse(rawMessage.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === 'connect') {
        startSession(msg).catch((err) => {
          sendJson(ws, { type: 'error', message: `SSH initialization error: ${err.message}` });
          cleanupSsh();
        });
        return;
      }

      if (msg.type === 'hostkey-response') {
        if (pendingHostKey) clearPendingHostKey(msg.accept === true && user.role === 'admin');
        return;
      }

      if (msg.type === 'input' && sshStream && typeof msg.data === 'string') {
        lastActivityAt = Date.now();
        sshStream.write(msg.data);
        return;
      }

      if (msg.type === 'resize' && sshStream) {
        const cols = Math.min(400, Math.max(20, Number(msg.cols) || 100));
        const rows = Math.min(200, Math.max(10, Number(msg.rows) || 30));
        try {
          sshStream.setWindow(rows, cols, 0, 0);
        } catch (_) {}
        return;
      }

      if (msg.type === 'disconnect') {
        connectSeq++;
        cleanupSsh();
      }
    });

    const onSocketGone = () => {
      isClosing = true;
      connectSeq++;
      clearInterval(timer);
      cleanupSsh();
    };
    ws.on('close', onSocketGone);
    ws.on('error', onSocketGone);
  });

  return wss;
}

module.exports = { attachSshWebSocketServer };
