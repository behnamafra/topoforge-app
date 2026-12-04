const { URL } = require('url');
const { WebSocketServer } = require('ws');
const { Client: SshClient } = require('ssh2');
const { db } = require('../db/database');
const { verifyToken } = require('../middleware/auth');
const { recordAuditLog } = require('./auditLog.service');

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

function sendJson(ws, payload) {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(payload));
  }
}

function attachSshWebSocketServer(httpServer) {
  const wss = new WebSocketServer({ noServer: true });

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

    const token = parsedUrl.searchParams.get('token') || '';
    const decoded = verifyToken(token);
    if (!decoded) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const dbUser = db
      .prepare('SELECT id, username, role FROM users WHERE id = ?')
      .get(decoded.id);

    if (!dbUser || dbUser.role !== 'admin') {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const clientIp =
      request.headers['x-forwarded-for']?.split(',')[0]?.trim() ||
      request.headers['x-real-ip'] ||
      request.socket?.remoteAddress ||
      '';
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request, dbUser, clientIp);
    });
  });

  wss.on('connection', (ws, _request, user, clientIp = '') => {
    let activeTarget = null;
    let sshConn = null;
    let sshStream = null;
    let isClosing = false;

    const cleanupSsh = () => {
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
    };

    ws.on('message', (rawMessage) => {
      let msg;
      try {
        msg = JSON.parse(rawMessage.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === 'connect') {
        cleanupSsh();

        const host = String(msg.host || '').trim().split('/')[0];
        const port = Math.min(65535, Math.max(1, Number(msg.port) || 22));
        const username = String(msg.username || '').trim();
        const password = typeof msg.password === 'string' ? msg.password : '';
        const privateKey = typeof msg.privateKey === 'string' ? msg.privateKey.trim() : '';
        const cols = Math.min(400, Math.max(20, Number(msg.cols) || 100));
        const rows = Math.min(200, Math.max(10, Number(msg.rows) || 30));

        if (!host || !username) {
          sendJson(ws, {
            type: 'error',
            message: 'Host IP/hostname and username are required.'
          });
          return;
        }

        sendJson(ws, {
          type: 'status',
          status: 'connecting',
          message: `Connecting to ${username}@${host}:${port}...`
        });

        const conn = new SshClient();
        sshConn = conn;

        conn.on('ready', () => {
          conn.shell(
            {
              term: 'xterm-256color',
              cols,
              rows
            },
            (err, stream) => {
              if (err) {
                sendJson(ws, {
                  type: 'error',
                  message: `Shell allocation failed: ${err.message}`
                });
                cleanupSsh();
                return;
              }

              sshStream = stream;
              activeTarget = `${username}@${host}:${port}`;
              recordAuditLog({
                username: user.username,
                userRole: user.role,
                ipAddress: clientIp,
                category: 'ssh',
                action: 'SSH_CONNECT',
                targetName: activeTarget,
                details: `Opened Web-SSH session to ${activeTarget}`
              });
              sendJson(ws, {
                type: 'status',
                status: 'connected',
                message: `Connected to ${host}:${port} (by ${user.username})`
              });

              stream.on('data', (chunk) => {
                sendJson(ws, {
                  type: 'output',
                  data: chunk.toString('utf8')
                });
              });

              stream.stderr.on('data', (chunk) => {
                sendJson(ws, {
                  type: 'output',
                  data: chunk.toString('utf8')
                });
              });

              stream.on('close', () => {
                if (!isClosing) {
                  sendJson(ws, {
                    type: 'status',
                    status: 'disconnected',
                    message: 'Remote SSH session closed.'
                  });
                }
                cleanupSsh();
              });
            }
          );
        });

        // Support network appliances using keyboard-interactive PAM auth
        conn.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
          finish(prompts.map(() => password));
        });

        conn.on('error', (err) => {
          recordAuditLog({
            username: user.username,
            userRole: user.role,
            ipAddress: clientIp,
            category: 'ssh',
            action: 'SSH_FAILED',
            targetName: `${username}@${host}:${port}`,
            details: `Web-SSH error: ${err.message || 'Connection failed'}`
          });
          sendJson(ws, {
            type: 'error',
            message: err.message || 'SSH connection failed.'
          });
          cleanupSsh();
        });

        conn.on('close', () => {
          if (activeTarget) {
            recordAuditLog({
              username: user.username,
              userRole: user.role,
              ipAddress: clientIp,
              category: 'ssh',
              action: 'SSH_DISCONNECT',
              targetName: activeTarget,
              details: `Closed Web-SSH session to ${activeTarget}`
            });
            activeTarget = null;
          }
          if (!isClosing) {
            sendJson(ws, {
              type: 'status',
              status: 'disconnected',
              message: 'Connection terminated.'
            });
          }
          sshConn = null;
          sshStream = null;
        });

        const connectConfig = {
          host,
          port,
          username,
          readyTimeout: 15000,
          keepaliveInterval: 15000,
          keepaliveCountMax: 4,
          tryKeyboard: true,
          algorithms: SSH_ALGORITHMS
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
          sendJson(ws, {
            type: 'error',
            message: `SSH initialization error: ${err.message}`
          });
          cleanupSsh();
        }
        return;
      }

      if (msg.type === 'input' && sshStream && typeof msg.data === 'string') {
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
        cleanupSsh();
      }
    });

    ws.on('close', () => {
      isClosing = true;
      cleanupSsh();
    });

    ws.on('error', () => {
      isClosing = true;
      cleanupSsh();
    });
  });

  return wss;
}

module.exports = { attachSshWebSocketServer };
