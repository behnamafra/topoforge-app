/**
 * Optional Plugin / Module Loader
 * Mounts modular plugins cleanly without cluttering server.js.
 */
const pingRoutes = require('./ping/ping.routes');
const { startPingMonitor } = require('./ping/pingMonitor.service');
const zabbixRoutes = require('./zabbix/zabbix.routes');
const { startZabbixMonitor } = require('./zabbix/zabbix.service');

function registerModules(app) {
  app.use('/api/ping', pingRoutes);
  startPingMonitor();

  app.use('/api/zabbix', zabbixRoutes);
  startZabbixMonitor();
}

module.exports = { registerModules };
