/**
 * Optional Plugin / Module Loader
 * Mounts modular plugins cleanly without cluttering server.js.
 */
const pingRoutes = require('./ping/ping.routes');
const { startPingMonitor } = require('./ping/pingMonitor.service');
const zabbixRoutes = require('./zabbix/zabbix.routes');
const { startZabbixMonitor } = require('./zabbix/zabbix.service');
const discovery = require('./discovery/discovery.routes');
const configRoutes = require('./configs/configs.routes');

function registerModules(app) {
  app.use('/api/ping', pingRoutes);
  startPingMonitor();

  app.use('/api/zabbix', zabbixRoutes);
  startZabbixMonitor();

  app.use('/api/discovery', discovery.router);
  app.use('/api/internal/collector', discovery.collectorRouter);
  app.use('/api/configs', configRoutes); // 9.7.0 configuration archive
}

module.exports = { registerModules };
