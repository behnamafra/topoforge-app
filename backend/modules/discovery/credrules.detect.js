/** 8.2.0 (pure): the collector driver that fits a device, from NetBox platform / manufacturer / model or what was read. */
const lc = (s) => String(s || '').toLowerCase();

/**
 * Pure: which collector driver fits a device.
 * platform: NetBox platform name/slug · manufacturer: NetBox manufacturer · model: device type model
 * read: platform the collector read last time ('ios', 'nxos', 'junos', 'fortios')
 */
function detectDriver({ platform = '', manufacturer = '', model = '', read = '' } = {}) {
  const p = lc(platform);
  if (p) {
    if (/forti/.test(p)) return { driver: 'fortigate', by: 'NetBox platform' };
    if (/nx-?os|nexus/.test(p)) return { driver: 'nxos', by: 'NetBox platform' };
    if (/junos|juniper/.test(p)) return { driver: 'junos', by: 'NetBox platform' };
    if (/ios(?!-?xr)/.test(p) && !/ios-?xr/.test(p)) return { driver: 'ios', by: 'NetBox platform' };
  }
  const m = lc(manufacturer);
  const t = lc(model);
  if (/fortinet/.test(m)) return { driver: 'fortigate', by: 'NetBox manufacturer' };
  if (/juniper/.test(m)) return { driver: 'junos', by: 'NetBox manufacturer' };
  if (/cisco/.test(m)) {
    if (/nexus|^n[2-9]k|^n[3579][0-9]{3}[a-z]*$/.test(t)) return { driver: 'nxos', by: 'NetBox manufacturer + model' };
    if (/asr9|ncs|xrv|crs/.test(t)) return { driver: null, by: 'Cisco IOS-XR is not supported' };
    return { driver: 'ios', by: 'NetBox manufacturer' };
  }
  const r = lc(read);
  if (r === 'fortios') return { driver: 'fortigate', by: 'read from the device' };
  if (['ios', 'nxos', 'junos'].includes(r)) return { driver: r, by: 'read from the device' };
  return { driver: null, by: 'brand unknown' };
}

module.exports = { detectDriver };
