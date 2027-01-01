const http = require('http');
const express = require('express');
const cors = require('cors');

// 1. Initialize SQLite database & safe schema migrations
require('./db/database');

// 2. Ensure default admin user exists on fresh installs
const { seedDefaultAdmin } = require('./middleware/auth');
seedDefaultAdmin();

// 3. Load modular route handlers & optional modules registry
const authRoutes = require('./routes/auth.routes');
const usersRoutes = require('./routes/users.routes');
const topologyRoutes = require('./routes/topology.routes');
const netboxRoutes = require('./routes/netbox.routes');
const auditRoutes = require('./routes/audit.routes');
const websshRoutes = require('./routes/webssh.routes');
const { auditMiddleware } = require('./services/auditLog.service');
const { registerModules } = require('./modules');
const { attachSshWebSocketServer } = require('./services/sshTerminal.service');

const app = express();
app.use(cors());
// 9.7.0: configuration backups from the local collector can be large (a big FortiGate: tens of MB)
app.use('/api/internal/collector', express.json({ limit: '50mb' }));
app.use(express.json({ limit: '10mb' }));

// 4. Mount core API routes
app.use(auditMiddleware);
app.use('/api/auth', authRoutes);
app.use('/api/users', usersRoutes);
app.use('/api/audit-logs', auditRoutes);
app.use('/api/netbox', netboxRoutes);
app.use('/api/webssh', websshRoutes);
app.use('/api', topologyRoutes);

// 5. Register optional plugin modules (Zabbix, Ping Check, Audit Log)
registerModules(app);

const server = http.createServer(app);
attachSshWebSocketServer(server);

const PORT = process.env.PORT || 3001;
// 9.6.0: only nginx on the same server talks to the backend, so it listens on localhost by default.
// TOPOFORGE_HOST=0.0.0.0 restores listening on every interface (nginx on another machine).
const HOST = process.env.TOPOFORGE_HOST || '127.0.0.1';
server.on('error', (err) => {
  console.error(`[Server] Cannot listen on ${HOST}:${PORT}: ${err.message}`);
  process.exit(1);
});
server.listen(PORT, HOST, () => console.log(`TopoForge Backend running on ${HOST}:${PORT}`));
