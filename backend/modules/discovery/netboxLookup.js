/**
 * NetBox device lookup for linking a discovery target by hand (GET only).
 * q = a device ID ("123" or "#123"), a management IPv4 address, or part of a name / serial.
 */
const { netboxRequest } = require('../../services/netbox.service');
const { getNetboxConfig } = require('../../services/settings.service');

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const LIMIT = 15;

const toPublic = (d) => ({
  id: d.id,
  name: d.name || `#${d.id}`,
  site: d.site?.name || d.site?.display || '',
  model: d.device_type?.model || d.device_type?.display || '',
  serial: d.serial || '',
  primaryIp: d.primary_ip4?.address || d.primary_ip?.address || ''
});

async function searchNetboxDevices(rawQuery) {
  const cfg = getNetboxConfig();
  if (!cfg.url || !cfg.token) {
    const e = new Error('NetBox is not configured');
    e.status = 400;
    throw e;
  }
  const q = String(rawQuery || '').trim().slice(0, 100);
  if (!q) return [];
  const id = /^#?\d+$/.test(q) ? Number(q.replace('#', '')) : null;
  if (id) {
    try {
      return [toPublic(await netboxRequest(`/dcim/devices/${id}/`))];
    } catch (err) {
      if (err.statusCode === 404) return [];
      throw err;
    }
  }
  if (IPV4.test(q)) {
    const ips = await netboxRequest(`/ipam/ip-addresses/?address=${encodeURIComponent(q)}&limit=${LIMIT}`);
    const ids = [...new Set((ips.results || []).map((a) => a.assigned_object?.device?.id).filter(Boolean))];
    if (!ids.length) return [];
    const devs = await netboxRequest(`/dcim/devices/?${ids.map((x) => `id=${x}`).join('&')}&limit=${LIMIT}`);
    return (devs.results || []).map(toPublic);
  }
  const devs = await netboxRequest(`/dcim/devices/?q=${encodeURIComponent(q)}&limit=${LIMIT}&ordering=name`);
  return (devs.results || []).map(toPublic);
}

module.exports = { searchNetboxDevices };
