/**
 * Optional Plugin / Module Loader
 * Mounts modular plugins cleanly without cluttering server.js.
 */
const pingRoutes = require('./ping/ping.routes');
const { startPingMonitor } = require('./ping/pingMonitor.service');

function registerModules(app) {
  app.use('/api/ping', pingRoutes);
  startPingMonitor();
}

module.exports = { registerModules };
