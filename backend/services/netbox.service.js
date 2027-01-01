const http = require('http');
const https = require('https');
const { db } = require('../db/database');
const { getNetboxConfig } = require('./settings.service');

// Perform authenticated requests against NetBox REST API (GET, POST, PATCH, DELETE)
function netboxRequest(endpoint, overrideConfig = null, redirectCount = 0, requestOptions = {}) {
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

    const method = (requestOptions.method || 'GET').toUpperCase();
    const hasBody = requestOptions.body !== undefined && requestOptions.body !== null;
    const payload = hasBody
      ? (typeof requestOptions.body === 'string' ? requestOptions.body : JSON.stringify(requestOptions.body))
      : null;

    const isHttps = parsedUrl.protocol === 'https:';
    const transport = isHttps ? https : http;

    const headers = {
      Authorization: `Token ${token}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Host: parsedUrl.host
    };
    if (payload !== null) {
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const options = {
      hostname: parsedUrl.hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method,
      headers,
      // 9.6.0: certificate checked when "Verify TLS" is on (own CA from the CA file)
      ...(isHttps ? require('./tls.service').netboxTlsOptions() : {})
    };

    const req = transport.request(options, (res) => {
      if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
        const nextLocation = new URL(res.headers.location, targetUrl).toString();
        res.resume();
        return resolve(netboxRequest(nextLocation, overrideConfig, redirectCount + 1, requestOptions));
      }

      let rawBody = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        rawBody += chunk;
      });

      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          let detailMsg = rawBody.slice(0, 220) || res.statusMessage;
          try {
            const parsedErr = JSON.parse(rawBody);
            if (parsedErr.detail) detailMsg = parsedErr.detail;
            else if (Array.isArray(parsedErr.non_field_errors)) detailMsg = parsedErr.non_field_errors.join(', ');
            else if (typeof parsedErr === 'object' && parsedErr !== null) {
              const firstKey = Object.keys(parsedErr)[0];
              if (firstKey) {
                const val = Array.isArray(parsedErr[firstKey]) ? parsedErr[firstKey].join(', ') : JSON.stringify(parsedErr[firstKey]);
                detailMsg = `${firstKey}: ${val}`;
              }
            }
          } catch (_) {}
          const err = new Error(`NetBox API (${res.statusCode}): ${detailMsg}`);
          err.statusCode = res.statusCode;
          return reject(err);
        }

        if (res.statusCode === 204 || !rawBody.trim()) {
          return resolve(null);
        }

        try {
          resolve(JSON.parse(rawBody));
        } catch (parseErr) {
          reject(new Error(`Invalid JSON response from NetBox (${targetUrl})`));
        }
      });
    });

    req.on('error', (err) => {
      reject(new Error(`Connection to NetBox failed (${err.code || 'NETWORK_ERROR'}): ${err.message}${require('./tls.service').tlsHint(err, 'NetBox')}`));
    });

    req.setTimeout(12000, () => {
      req.destroy(new Error('Connection to NetBox timed out after 12 seconds'));
    });

    if (payload !== null) {
      req.write(payload);
    }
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
  const modelStr = `${nbDevice.device_type?.manufacturer?.name || ''} ${nbDevice.device_type?.model || ''} ${nbDevice.name || ''}`.toLowerCase();
  const combined = `${roleStr} ${modelStr}`;

  if (/\bfex\b|nexus[-_\s]?2|n2k|fabric[-_\s]?extender/.test(combined)) return 'fex';
  if (/firewall|\bfw\b|fortigate|forti|palo|asa\b|srx|checkpoint|pfsense|opnsense|sophos|sonicwall|watchguard|security/.test(combined)) return 'firewall';
  if (/router|\brtr\b|\bpe\b|\bce\b|wan|bgp|gateway|\bgw\b|edge|mikrotik|routeros|vyos|asr|isr|mx\d|ccr|usg|udm/.test(combined)) return 'router';
  if (/core|spine|l3|layer[-_\s]?3|distribution|dist/.test(combined)) return 'switch_l3';
  if (/switch|\bsw\b|leaf|access|tor\b|nexus|catalyst|aruba|unifi/.test(combined)) return 'switch_l2';
  if (/server|\bsrv\b|host|esxi|vmware|proxmox|hypervisor|storage|\bnas\b|\bsan\b|proliant|poweredge|supermicro|ucs|lenovo|dell|hp\b/.test(combined)) return 'server';
  if (/cloud|\bisp\b|internet/.test(combined)) return 'cloud';
  if (/\bpc\b|workstation|client|endpoint|desktop|laptop/.test(combined)) return 'pc';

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
  const [nbDevices, nbInterfaces, siteCables] = await Promise.all([
    netboxFetchAll(`/dcim/devices/?site_id=${nbSiteId}`),
    netboxFetchAll(`/dcim/interfaces/?site_id=${nbSiteId}`),
    netboxFetchAll(`/dcim/cables/?site_id=${nbSiteId}`).catch(() => [])
  ]);

  // NetBox ?site_id= on /dcim/cables/ often omits cross-site cables where one termination is in another site.
  // Fetch all cables and filter to those touching at least one device in this site.
  const allCables = await netboxFetchAll('/dcim/cables/').catch(() => siteCables);
  const cableById = new Map();
  [...siteCables, ...allCables].forEach((c) => {
    if (c && c.id) cableById.set(c.id, c);
  });
  const nbCables = Array.from(cableById.values());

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
        cableId: cable.id,
        cableIds: []
      });
    }

    linkGroups.get(groupKey).cableIds.push(Number(cable.id));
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
        netboxCableId: group.cableId,
        netboxCableIds: group.cableIds.join(',')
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
        netboxCableId: group.cableId,
        netboxCableIds: String(group.cableId)
      });
    }
  });

  return { extractedNodes, extractedLinks };
}


// Resolve a NetBox interface object by device ID and interface name
async function resolveNetboxInterface(nbDeviceId, portName) {
  const cleanName = (portName || '').trim();
  if (!nbDeviceId || !cleanName) return null;

  const exact = await netboxRequest(
    `/dcim/interfaces/?device_id=${nbDeviceId}&name=${encodeURIComponent(cleanName)}`
  ).catch(() => null);
  if (exact?.results?.length > 0) {
    return exact.results[0];
  }

  const all = await netboxFetchAll(`/dcim/interfaces/?device_id=${nbDeviceId}`);
  return all.find((i) => (i.name || '').trim().toLowerCase() === cleanName.toLowerCase()) || null;
}

// Create or update a NetBox cable when a TopoForge link connects two NetBox devices with valid ports
function parseCableIdList(rawIds, fallbackSingleId = null) {
  const set = new Set();
  if (Array.isArray(rawIds)) {
    rawIds.forEach((v) => {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) set.add(n);
    });
  } else if (typeof rawIds === 'string' && rawIds.trim()) {
    rawIds.split(',').forEach((part) => {
      const n = Number(part.trim());
      if (Number.isFinite(n) && n > 0) set.add(n);
    });
  } else if (typeof rawIds === 'number' && Number.isFinite(rawIds) && rawIds > 0) {
    set.add(rawIds);
  }

  const fb = Number(fallbackSingleId);
  if (Number.isFinite(fb) && fb > 0) set.add(fb);
  return Array.from(set);
}

function resolveEffectiveNetboxNode(rawNode) {
  if (!rawNode) return null;
  if (rawNode.netboxDeviceId) {
    return { id: rawNode.id, name: rawNode.name, netboxDeviceId: Number(rawNode.netboxDeviceId) };
  }
  if (rawNode.type === 'remote_peer') {
    if (rawNode.remoteNodeId) {
      const remoteDev = db
        .prepare('SELECT id, name, netboxDeviceId FROM nodes WHERE id = ?')
        .get(rawNode.remoteNodeId);
      if (remoteDev?.netboxDeviceId) {
        db.prepare('UPDATE nodes SET netboxDeviceId = ? WHERE id = ?').run(
          remoteDev.netboxDeviceId,
          rawNode.id
        );
        return {
          id: rawNode.id,
          name: remoteDev.name || rawNode.name,
          netboxDeviceId: Number(remoteDev.netboxDeviceId)
        };
      }
    }
    if (rawNode.name) {
      const byName = db
        .prepare(
          "SELECT id, name, netboxDeviceId FROM nodes WHERE type != 'remote_peer' AND netboxDeviceId IS NOT NULL AND LOWER(TRIM(name)) = LOWER(TRIM(?))"
        )
        .get(rawNode.name);
      if (byName?.netboxDeviceId) {
        db.prepare(
          "UPDATE nodes SET netboxDeviceId = ?, remoteNodeId = COALESCE(NULLIF(remoteNodeId, ''), ?) WHERE id = ?"
        ).run(byName.netboxDeviceId, byName.id, rawNode.id);
        return {
          id: rawNode.id,
          name: byName.name || rawNode.name,
          netboxDeviceId: Number(byName.netboxDeviceId)
        };
      }
    }
  }
  return null;
}

// 9.4.0: links of a custom site never touch NetBox (second line of defence after the routes)
function inCustomSite(siteId) {
  if (!siteId) return false;
  try {
    const row = db.prepare('SELECT kind FROM sites WHERE id = ?').get(String(siteId));
    return Boolean(row && row.kind === 'custom');
  } catch (_) {
    return false;
  }
}

async function syncLinkCableToNetbox(link) {
  if (link && inCustomSite(link.siteId)) return { status: 'skipped', reason: 'custom_site' };
  const cfg = getNetboxConfig();
  if (!cfg.url || !cfg.token) {
    return { status: 'skipped', reason: 'netbox_not_configured' };
  }

  const rawSrcNode = db
    .prepare('SELECT id, name, type, netboxDeviceId, remoteNodeId FROM nodes WHERE id = ?')
    .get(link.sourceId);
  const rawDstNode = db
    .prepare('SELECT id, name, type, netboxDeviceId, remoteNodeId FROM nodes WHERE id = ?')
    .get(link.targetId);

  const srcNode = resolveEffectiveNetboxNode(rawSrcNode);
  const dstNode = resolveEffectiveNetboxNode(rawDstNode);

  if (!srcNode?.netboxDeviceId || !dstNode?.netboxDeviceId) {
    return { status: 'skipped', reason: 'not_netbox_devices' };
  }

  const parsePorts = (memberStr, mainStr) => {
    const raw = (memberStr && memberStr.trim()) ? memberStr : (mainStr || '');
    return raw
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
  };

  const srcPorts = parsePorts(link.sourceMemberPorts, link.sourcePort);
  const dstPorts = parsePorts(link.targetMemberPorts, link.targetPort);
  const pairCount = Math.min(srcPorts.length, dstPorts.length);

  if (pairCount === 0) {
    return { status: 'skipped', reason: 'ports_not_specified' };
  }

  // Resolve all member interface pairs in NetBox
  const resolvedPairs = [];
  for (let i = 0; i < pairCount; i++) {
    const sp = srcPorts[i];
    const dp = dstPorts[i];
    const [srcIface, dstIface] = await Promise.all([
      resolveNetboxInterface(srcNode.netboxDeviceId, sp),
      resolveNetboxInterface(dstNode.netboxDeviceId, dp)
    ]);
    if (!srcIface) {
      throw new Error(`Interface "${sp}" was not found on ${srcNode.name} in NetBox`);
    }
    if (!dstIface) {
      throw new Error(`Interface "${dp}" was not found on ${dstNode.name} in NetBox`);
    }
    resolvedPairs.push({ srcIface, dstIface });
  }

  const prevCableIds = parseCableIdList(link.netboxCableIds, link.netboxCableId);
  const labelText = (link.label || '').trim();

  // Single-cable fast path (preserves direct PATCH behavior for standard links)
  if (resolvedPairs.length === 1 && prevCableIds.length <= 1) {
    const { srcIface, dstIface } = resolvedPairs[0];
    const cablePayload = {
      a_terminations: [{ object_type: 'dcim.interface', object_id: srcIface.id }],
      b_terminations: [{ object_type: 'dcim.interface', object_id: dstIface.id }],
      status: 'connected',
      label: labelText
    };

    if (prevCableIds.length === 1) {
      const existingCableId = prevCableIds[0];
      try {
        const updated = await netboxRequest(`/dcim/cables/${existingCableId}/`, null, 0, {
          method: 'PATCH',
          body: cablePayload
        });
        const finalId = updated?.id || existingCableId;
        return { status: 'updated', cableId: finalId, cableIds: [finalId], cableCount: 1 };
      } catch (err) {
        if (err.statusCode !== 404) throw err;
      }
    }

    if (srcIface.cable?.id && srcIface.cable.id === dstIface.cable?.id) {
      const existingId = srcIface.cable.id;
      await netboxRequest(`/dcim/cables/${existingId}/`, null, 0, {
        method: 'PATCH',
        body: { label: labelText }
      }).catch(() => {});
      return { status: 'linked', cableId: existingId, cableIds: [existingId], cableCount: 1 };
    }

    const created = await netboxRequest('/dcim/cables/', null, 0, {
      method: 'POST',
      body: cablePayload
    });
    return { status: 'created', cableId: created.id, cableIds: [created.id], cableCount: 1 };
  }

  // Multi-member Port-Channel (LAG) sync:
  // 1. Identify which desired pairs already share an identical cable in NetBox
  const keptCableIdSet = new Set();
  resolvedPairs.forEach(({ srcIface, dstIface }) => {
    if (srcIface.cable?.id && srcIface.cable.id === dstIface.cable?.id) {
      keptCableIdSet.add(Number(srcIface.cable.id));
    }
  });

  // 2. Delete stale cables that belonged to this link previously but are no longer in the desired pairs
  for (const oldId of prevCableIds) {
    if (!keptCableIdSet.has(oldId)) {
      try {
        await netboxRequest(`/dcim/cables/${oldId}/`, null, 0, { method: 'DELETE' });
      } catch (err) {
        if (err.statusCode !== 404) throw err;
      }
    }
  }

  // 3. Create or update every member cable in NetBox
  const finalCableIds = [];
  let createdCount = 0;
  let updatedCount = 0;

  for (const { srcIface, dstIface } of resolvedPairs) {
    if (srcIface.cable?.id && srcIface.cable.id === dstIface.cable?.id) {
      const existingId = Number(srcIface.cable.id);
      await netboxRequest(`/dcim/cables/${existingId}/`, null, 0, {
        method: 'PATCH',
        body: { label: labelText }
      }).catch(() => {});
      finalCableIds.push(existingId);
      updatedCount++;
    } else {
      const created = await netboxRequest('/dcim/cables/', null, 0, {
        method: 'POST',
        body: {
          a_terminations: [{ object_type: 'dcim.interface', object_id: srcIface.id }],
          b_terminations: [{ object_type: 'dcim.interface', object_id: dstIface.id }],
          status: 'connected',
          label: labelText
        }
      });
      finalCableIds.push(Number(created.id));
      createdCount++;
    }
  }

  const status = createdCount > 0 && updatedCount === 0 ? 'created' : 'updated';
  return {
    status,
    cableId: finalCableIds[0] || null,
    cableIds: finalCableIds,
    cableCount: finalCableIds.length
  };
}

// Delete one or multiple NetBox cables when a link or Port-Channel is deleted in TopoForge
async function deleteLinkCableFromNetbox(cableInput) {
  if (!cableInput) return { status: 'skipped' };
  if (inCustomSite(cableInput.siteId)) return { status: 'skipped', reason: 'custom_site' };

  const cfg = getNetboxConfig();
  if (!cfg.url || !cfg.token) {
    return { status: 'skipped', reason: 'netbox_not_configured' };
  }

  let cableIds = [];
  if (typeof cableInput === 'object' && !Array.isArray(cableInput)) {
    // Full link object passed
    cableIds = parseCableIdList(cableInput.netboxCableIds, cableInput.netboxCableId);

    // Fallback for legacy Port-Channels imported before netboxCableIds existed
    if (cableInput.type === 'port-channel') {
      const rawSrc = db.prepare('SELECT id, name, type, netboxDeviceId, remoteNodeId FROM nodes WHERE id = ?').get(cableInput.sourceId);
      const rawDst = db.prepare('SELECT id, name, type, netboxDeviceId, remoteNodeId FROM nodes WHERE id = ?').get(cableInput.targetId);
      const srcNode = resolveEffectiveNetboxNode(rawSrc);
      const dstNode = resolveEffectiveNetboxNode(rawDst);
      const srcPorts = ((cableInput.sourceMemberPorts || cableInput.sourcePort || '').split(',').map((s) => s.trim()).filter(Boolean));
      const dstPorts = ((cableInput.targetMemberPorts || cableInput.targetPort || '').split(',').map((s) => s.trim()).filter(Boolean));
      const pairCount = Math.min(srcPorts.length, dstPorts.length);

      if (srcNode?.netboxDeviceId && dstNode?.netboxDeviceId && pairCount > cableIds.length) {
        const idSet = new Set(cableIds);
        for (let i = 0; i < pairCount; i++) {
          try {
            const [sIf, dIf] = await Promise.all([
              resolveNetboxInterface(srcNode.netboxDeviceId, srcPorts[i]),
              resolveNetboxInterface(dstNode.netboxDeviceId, dstPorts[i])
            ]);
            if (sIf?.cable?.id && sIf.cable.id === dIf?.cable?.id) {
              idSet.add(Number(sIf.cable.id));
            }
          } catch (_) {}
        }
        cableIds = Array.from(idSet);
      }
    }
  } else {
    cableIds = parseCableIdList(cableInput);
  }

  if (cableIds.length === 0) return { status: 'skipped' };

  const deletedIds = [];
  for (const cid of cableIds) {
    try {
      await netboxRequest(`/dcim/cables/${cid}/`, null, 0, { method: 'DELETE' });
      deletedIds.push(cid);
    } catch (err) {
      if (err.statusCode !== 404) throw err;
    }
  }

  if (deletedIds.length === 0) {
    return { status: 'already_deleted', cableId: cableIds[0], cableIds };
  }
  return { status: 'deleted', cableId: deletedIds[0], cableIds: deletedIds };
}

// Check if a device name already exists in NetBox (in target site or globally)
async function checkDeviceNameInNetbox(name, netboxSiteId = null) {
  const cfg = getNetboxConfig();
  if (!cfg.url || !cfg.token) {
    return { configured: false, exists: false, inSameSite: false, matches: [] };
  }

  const cleanName = (name || '').trim();
  if (!cleanName) {
    return { configured: true, exists: false, inSameSite: false, matches: [] };
  }

  const searchRes = await netboxRequest(
    `/dcim/devices/?q=${encodeURIComponent(cleanName)}&limit=50`
  );
  const results = Array.isArray(searchRes?.results) ? searchRes.results : [];

  const matches = results
    .filter((d) => (d.name || '').trim().toLowerCase() === cleanName.toLowerCase())
    .map((d) => ({
      id: d.id,
      name: d.name,
      siteId: d.site?.id || null,
      siteName: d.site?.name || 'Unknown Site',
      status: d.status?.value || 'active'
    }));

  const inSameSite = netboxSiteId
    ? matches.some((m) => Number(m.siteId) === Number(netboxSiteId))
    : matches.length > 0;

  return {
    configured: true,
    exists: matches.length > 0,
    inSameSite,
    matches
  };
}

// Create a device in NetBox and reject duplicate hostnames
async function createDeviceInNetbox({
  name,
  netboxSiteId,
  roleId,
  deviceTypeId,
  status = 'active',
  rackId = null,
  position = null,
  face = 'front',
  comments = ''
}) {
  const cfg = getNetboxConfig();
  const baseUrl = (cfg.url || '').replace(/\/+$/, '');
  if (!baseUrl || !cfg.token) {
    throw new Error('NetBox URL and API Token must be configured first.');
  }

  const cleanName = (name || '').trim();
  if (!cleanName) throw new Error('Device name is required.');
  if (!netboxSiteId) throw new Error('NetBox Site is required.');
  if (!roleId) throw new Error('NetBox Device Role is required.');
  if (!deviceTypeId) throw new Error('NetBox Device Type is required.');

  const dupCheck = await checkDeviceNameInNetbox(cleanName, netboxSiteId);
  if (dupCheck.exists) {
    const first = dupCheck.matches[0];
    const err = new Error(
      `Device "${cleanName}" already exists in NetBox (Site: ${first.siteName}, ID #${first.id}).`
    );
    err.statusCode = 409;
    throw err;
  }

  const payload = {
    name: cleanName,
    site: Number(netboxSiteId),
    role: Number(roleId),
    device_type: Number(deviceTypeId),
    status: status || 'active'
  };
  if (rackId) {
    payload.rack = Number(rackId);
    const posNum = position !== null && position !== '' && position !== undefined ? Number(position) : null;
    if (posNum && Number.isFinite(posNum) && posNum > 0) {
      payload.position = posNum;
      payload.face = face === 'rear' ? 'rear' : 'front';
    }
  }
  if (comments && String(comments).trim()) {
    payload.comments = String(comments).trim();
  }

  let created;
  try {
    created = await netboxRequest('/dcim/devices/', null, 0, {
      method: 'POST',
      body: payload
    });
  } catch (err) {
    if (err.message && err.message.includes('device_role')) {
      const legacyPayload = { ...payload, device_role: payload.role };
      delete legacyPayload.role;
      created = await netboxRequest('/dcim/devices/', null, 0, {
        method: 'POST',
        body: legacyPayload
      });
    } else {
      throw err;
    }
  }

  const primaryIp =
    created.primary_ip?.address ||
    created.primary_ip4?.address ||
    created.primary_ip6?.address ||
    '';
  const rackName = created.rack?.name
    ? `${created.rack.name}${created.position ? ` (U${created.position})` : ''}`
    : '';
  const modelName = created.device_type?.display || created.device_type?.model || '';
  const statusValue = created.status?.value || status || 'active';

  const descParts = [];
  if (modelName) descParts.push(`Model: ${modelName}`);
  if (primaryIp) descParts.push(`IP: ${primaryIp}`);
  if (rackName) descParts.push(`Rack: ${rackName}`);

  clearNetboxMetadataCache();

  return {
    status: 'created',
    device: {
      netboxDeviceId: created.id,
      netboxStatus: statusValue,
      netboxIp: primaryIp,
      netboxRack: rackName,
      netboxModel: modelName,
      url: `${baseUrl}/dcim/devices/${created.id}/`,
      autoDescription: descParts.join(' | ')
    }
  };
}

// Safely update a NetBox device's lifecycle status (e.g., active, offline, decommissioning) without deleting it
async function updateNetboxDeviceStatus(netboxDeviceId, status) {
  if (!netboxDeviceId || !status) {
    return { status: 'skipped' };
  }

  const cfg = getNetboxConfig();
  if (!cfg.url || !cfg.token) {
    return { status: 'skipped', reason: 'netbox_not_configured' };
  }

  const updated = await netboxRequest(`/dcim/devices/${Number(netboxDeviceId)}/`, null, 0, {
    method: 'PATCH',
    body: { status }
  });

  return {
    status: 'updated',
    netboxStatus: updated?.status?.value || status
  };
}


// Cached NetBox DCIM metadata (sites, device roles, device types, racks) for device creation
let netboxMetadataCache = {
  expiresAt: 0,
  data: null
};

function clearNetboxMetadataCache() {
  netboxMetadataCache = { expiresAt: 0, data: null };
}

async function fetchNetboxDeviceMetadata(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && netboxMetadataCache.data && netboxMetadataCache.expiresAt > now) {
    return { ...netboxMetadataCache.data, cached: true };
  }

  const [rawSites, rawRoles, rawDeviceTypes, rawRacks, rawDevices] = await Promise.all([
    netboxFetchAll('/dcim/sites/'),
    netboxFetchAll('/dcim/device-roles/'),
    netboxFetchAll('/dcim/device-types/'),
    netboxFetchAll('/dcim/racks/').catch(() => []),
    netboxFetchAll('/dcim/devices/').catch(() => [])
  ]);

  const usedUByRackId = new Map();
  const devCountByRackId = new Map();
  const occupiedUByRackId = new Map();
  for (const dev of rawDevices) {
    const rId = dev.rack?.id;
    if (!rId) continue;
    devCountByRackId.set(rId, (devCountByRackId.get(rId) || 0) + 1);
    const devU = Number(dev.device_type?.u_height) || 1;
    usedUByRackId.set(rId, (usedUByRackId.get(rId) || 0) + devU);
    const devPos = Number(dev.position);
    const devHeight = Math.max(1, Math.ceil(Number(dev.device_type?.u_height) || 1));
    if (devPos > 0) {
      if (!occupiedUByRackId.has(rId)) occupiedUByRackId.set(rId, new Set());
      const occSet = occupiedUByRackId.get(rId);
      for (let u = devPos; u < devPos + devHeight; u++) occSet.add(u);
    }
  }

  const sites = rawSites
    .map((s) => ({
      id: s.id,
      name: s.name,
      slug: s.slug || ''
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const roles = rawRoles
    .map((r) => ({
      id: r.id,
      name: r.name,
      slug: r.slug || '',
      color: r.color || ''
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const deviceTypes = rawDeviceTypes
    .map((dt) => {
      const mfg = dt.manufacturer?.name || '';
      const display = dt.display || (mfg ? `${mfg} ${dt.model}` : dt.model);
      return {
        id: dt.id,
        model: dt.model,
        slug: dt.slug || '',
        manufacturer: mfg,
        uHeight: Number(dt.u_height) || 1,
        display
      };
    })
    .sort((a, b) => a.display.localeCompare(b.display));

  const racks = rawRacks
    .map((rk) => {
      const uHeight = Number(rk.u_height) || 42;
      const usedU = usedUByRackId.get(rk.id) || 0;
      const freeU = Math.max(0, uHeight - usedU);
      const utilizationPct = uHeight > 0 ? Math.min(100, Math.round((usedU / uHeight) * 100)) : 0;
      const deviceCount = rk.device_count ?? (devCountByRackId.get(rk.id) || 0);
      return {
        id: rk.id,
        name: rk.name,
        siteId: rk.site?.id || null,
        siteName: rk.site?.name || '',
        uHeight,
        usedU,
        freeU,
        utilizationPct,
        deviceCount,
        occupiedUnits: Array.from(occupiedUByRackId.get(rk.id) || []).sort((a, b) => a - b),
        display: rk.site?.name ? `${rk.name} (${rk.site.name})` : rk.name
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  const data = { sites, roles, deviceTypes, racks };
  netboxMetadataCache = {
    data,
    expiresAt: now + 5 * 60 * 1000
  };

  return { ...data, cached: false };
}

module.exports = {
  netboxRequest,
  netboxFetchAll,
  mapNetboxDeviceType,
  formatInterfaceSpeed,
  computeLayeredLayout,
  buildTopologyFromNetbox,
  syncLinkCableToNetbox,
  deleteLinkCableFromNetbox,
  fetchNetboxDeviceMetadata,
  clearNetboxMetadataCache,
  checkDeviceNameInNetbox,
  createDeviceInNetbox,
  createOrAttachDeviceInNetbox: createDeviceInNetbox,
  updateNetboxDeviceStatus
};