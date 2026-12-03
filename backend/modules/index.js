/**
 * Optional Plugin / Module Loader
 * Future modules (zabbix, ping, audit) will be mounted cleanly here
 * without modifying server.js or core NetBox/Topology files.
 */
function registerModules(app) {
  // Example for future phases:
  // app.use('/api/zabbix', require('./zabbix/zabbix.routes'));
  // app.use('/api/ping', require('./ping/ping.routes'));
  // app.use('/api/audit', require('./audit/audit.routes'));
}

module.exports = { registerModules };