const http = require('http');
const https = require('https');
const { db } = require('../db/database');
const { getNetboxConfig } = require('./settings.service');

// Perform authenticated GET requests against NetBox REST API (supports self-signed SSL certs)
function netboxRequest(endpoint, overrideConfig = null, redirectCount = 0) {
  return new Promise((resolve, reject) => {
    if (redirectCount > 5) {
      return reject(new Error('Too many redirects from NetBox server.'));
    }

    const cfg = overrideConfig || getNetboxConfig();
    const baseUrl = (cfg.url || '').replace(/\/+$/, '');
    const token = cfg.token || '';

    if (!baseUrl || !token) {
      return reject(new Error('NetBox URL and API Token must be configured first.'));
    }

    const targetUrl = endpoint.startsWith('http')
      ? endpoint
      : `${baseUrl}/api${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`;

    let parsedUrl;
    try {
      parsedUrl = new URL(targetUrl);
    } catch (e) {
      return reject(new Error(`Invalid NetBox URL: ${targetUrl}`));
    }

    const isHttps = parsedUrl.protocol === 'https:';
    const transport = isHttps ? https : http;

    const options = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: 'GET',
      headers: {
        Authorization: `Token ${token}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Host: parsedUrl.host
      },
      // Allow self-signed SSL certificates commonly used on internal NetBox servers
      ...(isHttps ? { rejectUnauthorized: false } : {})
    };

    const req = transport.request(options, (res) => {
      // Handle HTTP -> HTTPS redirects automatically
      if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
        const nextLocation = new URL(res.headers.location, targetUrl).toString();
        res.resume();
        return resolve(netboxRequest(nextLocation, overrideConfig, redirectCount + 1));
      }

      let rawBody = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        rawBody += chunk;
      });

      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(
            new Error(`NetBox API error (${res.statusCode}): ${rawBody.slice(0, 180) || res.statusMessage}`)
          );
        }
        try {
          resolve(JSON.parse(rawBody));
        } catch (parseErr) {
          reject(new Error(`Invalid JSON response from NetBox (${targetUrl})`));
        }
      });
    });

    req.on('error', (err) => {
      reject(new Error(`Connection to NetBox failed (${err.code || 'NETWORK_ERROR'}): ${err.message}`));
    });

    req.setTimeout(12000, () => {
      req.destroy(new Error('Connection to NetBox timed out after 12 seconds'));
    });

    req.end();
  });
}

// Automatically paginate through NetBox list endpoints
async function netboxFetchAll(endpoint) {
  const results = [];
  let nextUrl = endpoint.includes('?') ? `${endpoint}&limit=250` : `${endpoint}?limit=250`;

  while (nextUrl) {
    const data = await netboxRequest(nextUrl);
    if (Array.isArray(data.results)) {
      results.push(...data.results);
      nextUrl = data.next || null;
    } else if (Array.isArray(data)) {
      results.push(...data);
      nextUrl = null;
    } else {
      nextUrl = null;
    }
  }
  return results;
}

// Map NetBox Device Role / Model to TopoForge Icon Type
function mapNetboxDeviceType(nbDevice) {
  const roleStr = `${nbDevice.role?.slug || ''} ${nbDevice.role?.name || ''}`.toLowerCase();
  const modelStr = `${nbDevice.device_type?.model || ''} ${nbDevice.name || ''}`.toLowerCase();
  const combined = `${roleStr} ${modelStr}`;

  if (/\bfex\b|nexus[-_\s]?2|n2k/.test(combined)) return 'fex';
  if (/firewall|\bfw\b|fortigate|palo|asa\b|srx|checkpoint/.test(combined)) return 'firewall';
  if (/router|\brtr\b|\bpe\b|\bce\b|wan|bgp|asr|isr|mx\d/.test(roleStr) || /\b(asr|isr|mx\d{3}|ccr)\b/.test(modelStr)) return 'router';
  if (/core|spine|l3|layer[-_\s]?3|distribution|dist/.test(combined)) return 'switch_l3';
  if (/switch|\bsw\b|leaf|access|tor\b|nexus|catalyst/.test(combined)) return 'switch_l2';
  if (/server|\bsrv\b|host|esxi|hypervisor|storage|\bnas\b|proliant|poweredge/.test(combined)) return 'server';
  if (/cloud|\bisp\b/.test(combined)) return 'cloud';
  if (/\bpc\b|workstation|client|endpoint/.test(combined)) return 'pc';

  return 'switch_l2';
}

// Format NetBox interface speed (kbps) into human-readable capacity
function formatInterfaceSpeed(speedKbps) {
  if (!speedKbps || typeof speedKbps !== 'number') return '';
  if (speedKbps >= 1000000) {
    const gbps = speedKbps / 1000000;
    return `${Number.isInteger(gbps) ? gbps : gbps.toFixed(1)}G`;
  }
  if (speedKbps >= 1000) {
    return `${Math.round(speedKbps / 1000)}M`;
  }
  return `${speedKbps}K`;
}

// Compute hierarchical tier-based coordinates for imported NetBox devices
function computeLayeredLayout(devicesWithTypes) {
  const tierOrder = {
    remote_peer: -1,
    cloud: 0,
    router: 1,
    firewall: 2,
    switch_l3: 3,
    switch_l2: 4,
    fex: 5,
    server: 6,
    pc: 6
  };

  const tiers = {};
  devicesWithTypes.forEach(item => {
    const tier = tierOrder[item.topoType] ?? 4;
    if (!tiers[tier]) tiers[tier] = [];
    tiers[tier].push(item);
  });

  const sortedTierKeys = Object.keys(tiers).map(Number).sort((a, b) => a - b);
  const layoutMap = {};
  const horizontalGap = 165;
  const verticalGap = 135;
  const centerX = 480;

  sortedTierKeys.forEach((tierKey, rowIndex) => {
    const rowItems = tiers[tierKey];
    const totalWidth = (rowItems.length - 1) * horizontalGap;
    const startX = Math.max(80, centerX - totalWidth / 2);
    const y = 65 + rowIndex * verticalGap;

    rowItems.forEach((item, colIndex) => {
      layoutMap[item.nbDevice.id] = {
        x: Math.round(startX + colIndex * horizontalGap),
        y: Math.round(y)
      };
    });
  });

  return layoutMap;
}

// Extract devices, interfaces, cables, inter-site peers, and Port-Channels (LAGs) from NetBox for a site
async function buildTopologyFromNetbox(nbSiteId, baseUrl) {
  const [nbDevices, nbInterfaces, nbCables] = await Promise.all([
    netboxFetchAll(`/dcim/devices/?site_id=${nbSiteId}`),
    netboxFetchAll(`/dcim/interfaces/?site_id=${nbSiteId}`),
    netboxFetchAll(`/dcim/cables/?site_id=${nbSiteId}`).catch(() => netboxFetchAll('/dcim/cables/'))
  ]);

  const deviceIdSet = new Set(nbDevices.map(d => d.id));
  const interfaceMap = new Map();
  nbInterfaces.forEach(iface => {
    interfaceMap.set(iface.id, iface);
  });

  // Identify any cross-site cables where one end is in this site and the other end is in another NetBox site
  const remoteDeviceIds = new Set();
  nbCables.forEach(cable => {
    const termA = Array.isArray(cable.a_terminations) ? cable.a_terminations[0] : null;
    const termB = Array.isArray(cable.b_terminations) ? cable.b_terminations[0] : null;
    if (!termA || !termB) return;

    const devAId = termA.object?.device?.id;
    const devBId = termB.object?.device?.id;
    if (!devAId || !devBId || devAId === devBId) return;

    const aLocal = deviceIdSet.has(devAId);
    const bLocal = deviceIdSet.has(devBId);
    if (aLocal && !bLocal) remoteDeviceIds.add(devBId);
    if (bLocal && !aLocal) remoteDeviceIds.add(devAId);
  });

  // Fetch full metadata for remote peer devices so we get their site name, slug, role, IP & status
  const remoteDevicesList = await Promise.all(
    Array.from(remoteDeviceIds).map(remId =>
      netboxRequest(`/dcim/devices/${remId}/`).catch(() => null)
    )
  );
  const remoteDeviceMap = new Map();
  remoteDevicesList.filter(Boolean).forEach(remDev => {
    remoteDeviceMap.set(remDev.id, remDev);
  });

  // Map existing TopoForge sites & nodes to enable instant Click-to-Jump across sites
  const existingSites = db.prepare('SELECT id, name, netboxSiteId, netboxSiteSlug FROM sites').all();
  const existingNodes = db.prepare('SELECT id, siteId, netboxDeviceId FROM nodes WHERE netboxDeviceId IS NOT NULL').all();

  const typedDevices = [
    ...nbDevices.map(nbDevice => ({
      nbDevice,
      topoType: mapNetboxDeviceType(nbDevice),
      isRemotePeer: false
    })),
    ...Array.from(remoteDeviceMap.values()).map(remDev => ({
      nbDevice: remDev,
      topoType: 'remote_peer',
      isRemotePeer: true
    }))
  ];

  const layoutMap = computeLayeredLayout(typedDevices);

  const extractedNodes = typedDevices.map(({ nbDevice, topoType, isRemotePeer }) => {
    const primaryIp = nbDevice.primary_ip?.address || nbDevice.primary_ip4?.address || nbDevice.primary_ip6?.address || '';
    const rackName = nbDevice.rack?.name
      ? `${nbDevice.rack.name}${nbDevice.position ? ` (U${nbDevice.position})` : ''}`
      : '';
    const modelName = nbDevice.device_type?.display || nbDevice.device_type?.model || '';
    const statusValue = nbDevice.status?.value || 'active';

    const descParts = [];
    if (isRemotePeer && nbDevice.site?.name) descParts.push(`Remote Site: ${nbDevice.site.name}`);
    if (modelName) descParts.push(`Model: ${modelName}`);
    if (primaryIp) descParts.push(`IP: ${primaryIp}`);
    if (rackName) descParts.push(`Rack: ${rackName}`);

    let remoteSiteId = '';
    let remoteSiteName = '';
    let remoteSiteSlug = '';
    let remoteNodeId = '';
    let remoteDeviceType = 'router';

    if (isRemotePeer) {
      remoteSiteName = nbDevice.site?.name || 'Remote Site';
      remoteSiteSlug = nbDevice.site?.slug || '';
      remoteDeviceType = mapNetboxDeviceType(nbDevice);

      const matchedLocalSite = existingSites.find(
        s => (nbDevice.site?.id && Number(s.netboxSiteId) === Number(nbDevice.site.id)) ||
             (remoteSiteSlug && s.netboxSiteSlug === remoteSiteSlug)
      );
      if (matchedLocalSite) {
        remoteSiteId = matchedLocalSite.id;
        const matchedLocalNode = existingNodes.find(
          n => n.siteId === matchedLocalSite.id && Number(n.netboxDeviceId) === Number(nbDevice.id)
        );
        if (matchedLocalNode) {
          remoteNodeId = matchedLocalNode.id;
        }
      }
    }

    return {
      nbDeviceId: nbDevice.id,
      type: topoType,
      name: nbDevice.name || `Device-${nbDevice.id}`,
      description: descParts.join(' | '),
      url: `${baseUrl}/dcim/devices/${nbDevice.id}/`,
      x: layoutMap[nbDevice.id]?.x ?? 200,
      y: layoutMap[nbDevice.id]?.y ?? 200,
      netboxStatus: statusValue,
      netboxIp: primaryIp,
      netboxRack: rackName,
      netboxModel: modelName,
      remoteSiteId,
      remoteSiteName,
      remoteSiteSlug,
      remoteNodeId,
      remoteDeviceType
    };
  });

  // Group cables by device pair & LAG membership to detect Port-Channels automatically (both intra-site & inter-site)
  const linkGroups = new Map();

  nbCables.forEach(cable => {
    const termA = Array.isArray(cable.a_terminations) ? cable.a_terminations[0] : null;
    const termB = Array.isArray(cable.b_terminations) ? cable.b_terminations[0] : null;
    if (!termA || !termB) return;

    const devAId = termA.object?.device?.id;
    const devBId = termB.object?.device?.id;
    if (!devAId || !devBId || devAId === devBId) return;

    const aKnown = deviceIdSet.has(devAId) || remoteDeviceMap.has(devAId);
    const bKnown = deviceIdSet.has(devBId) || remoteDeviceMap.has(devBId);
    if (!aKnown || !bKnown) return;
    // At least one end must be local to this site
    if (!deviceIdSet.has(devAId) && !deviceIdSet.has(devBId)) return;

    const ifaceA = interfaceMap.get(termA.object.id) || termA.object;
    const ifaceB = interfaceMap.get(termB.object.id) || termB.object;

    const lagA = ifaceA?.lag?.name || '';
    const lagB = ifaceB?.lag?.name || '';
    const isLag = Boolean(lagA || lagB);

    // Canonical ordering so A<->B and B<->A merge into one Port-Channel group
    const forward = devAId < devBId;
    const srcDevId = forward ? devAId : devBId;
    const dstDevId = forward ? devBId : devAId;
    const srcIface = forward ? ifaceA : ifaceB;
    const dstIface = forward ? ifaceB : ifaceA;
    const srcLag = forward ? lagA : lagB;
    const dstLag = forward ? lagB : lagA;

    const groupKey = isLag
      ? `lag:${srcDevId}:${srcLag || 'po'}:${dstDevId}:${dstLag || 'po'}`
      : `cable:${cable.id}`;

    if (!linkGroups.has(groupKey)) {
      linkGroups.set(groupKey, {
        isLag,
        srcDevId,
        dstDevId,
        srcLag,
        dstLag,
        members: [],
        cableId: cable.id
      });
    }

    linkGroups.get(groupKey).members.push({
      srcPort: srcIface?.name || '',
      dstPort: dstIface?.name || '',
      speedKbps: srcIface?.speed || dstIface?.speed || 0
    });
  });

  let poCounter = 1;
  const extractedLinks = [];

  linkGroups.forEach(group => {
    if (group.isLag) {
      const totalSpeedKbps = group.members.reduce((acc, m) => acc + (m.speedKbps || 0), 0);
      const srcPorts = group.members.map(m => m.srcPort).filter(Boolean).join(', ');
      const dstPorts = group.members.map(m => m.dstPort).filter(Boolean).join(', ');
      const poLabel = group.srcLag || group.dstLag || `Po${poCounter++}`;

      extractedLinks.push({
        sourceNbDeviceId: group.srcDevId,
        targetNbDeviceId: group.dstDevId,
        type: 'port-channel',
        sourcePort: srcPorts,
        targetPort: dstPorts,
        capacity: formatInterfaceSpeed(totalSpeedKbps),
        label: poLabel,
        netboxCableId: group.cableId
      });
    } else {
      const member = group.members[0];
      extractedLinks.push({
        sourceNbDeviceId: group.srcDevId,
        targetNbDeviceId: group.dstDevId,
        type: 'standard',
        sourcePort: member?.srcPort || '',
        targetPort: member?.dstPort || '',
        capacity: formatInterfaceSpeed(member?.speedKbps || 0),
        label: '',
        netboxCableId: group.cableId
      });
    }
  });

  return { extractedNodes, extractedLinks };
}

module.exports = {
  netboxRequest,
  netboxFetchAll,
  mapNetboxDeviceType,
  formatInterfaceSpeed,
  computeLayeredLayout,
  buildTopologyFromNetbox
};