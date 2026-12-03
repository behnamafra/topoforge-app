import {
  NODE_SIZE,
  NODE_CENTER_OFFSET,
  ZONE_COLORS,
  NETBOX_STATUS_STYLES
} from '../constants/topology';
import { getDeviceIconInnerSvg } from '../components/icons/DeviceIcons';

const escapeXml = (str = '') =>
  String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const sanitizeFilename = (name = 'site') =>
  name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06FF]+/gi, '-')
    .replace(/^-+|-+$/g, '') || 'site';

const triggerDownload = (blob, filename) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
};

export const exportSiteAsJson = ({ site, nodes, links, zones, localNodePositions, localZoneRects }) => {
  if (!site) return;

  const payload = {
    app: 'TopoForge',
    version: 2,
    exportedAt: new Date().toISOString(),
    site: { name: site.name },
    zones: zones.map(({ id, title, color, borderStyle, x, y, width, height }) => {
      const rect = localZoneRects[id] || { x, y, width, height };
      return { id, title, color: color || 'blue', borderStyle: borderStyle || 'dashed', ...rect };
    }),
    nodes: nodes.map((n) => ({
      id: n.id,
      type: n.type,
      name: n.name,
      description: n.description || '',
      url: n.url || '',
      x: localNodePositions[n.id]?.x ?? n.x,
      y: localNodePositions[n.id]?.y ?? n.y,
      remoteSiteId: n.remoteSiteId || '',
      remoteSiteName: n.remoteSiteName || '',
      remoteSiteSlug: n.remoteSiteSlug || '',
      remoteNodeId: n.remoteNodeId || '',
      remoteDeviceType: n.remoteDeviceType || 'router'
    })),
    links: links.map((l) => ({
      id: l.id,
      sourceId: l.sourceId,
      targetId: l.targetId,
      type: l.type || 'standard',
      sourcePort: l.sourcePort || '',
      targetPort: l.targetPort || '',
      capacity: l.capacity || '',
      label: l.label || ''
    }))
  };

  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  triggerDownload(blob, `topoforge-${sanitizeFilename(site.name)}.json`);
};

export const buildTopologySvgString = ({ site, nodes, links, zones, localNodePositions, localZoneRects }) => {
  const padding = 70;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  nodes.forEach((n) => {
    const pos = localNodePositions[n.id] || { x: n.x, y: n.y };
    minX = Math.min(minX, pos.x - 45);
    minY = Math.min(minY, pos.y - 20);
    maxX = Math.max(maxX, pos.x + NODE_SIZE + 45);
    maxY = Math.max(maxY, pos.y + NODE_SIZE + 55);
  });

  zones.forEach((z) => {
    const r = localZoneRects[z.id] || z;
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.width);
    maxY = Math.max(maxY, r.y + r.height);
  });

  if (!Number.isFinite(minX)) {
    minX = 0; minY = 0; maxX = 800; maxY = 500;
  }

  const width = Math.max(400, Math.round(maxX - minX + padding * 2));
  const height = Math.max(300, Math.round(maxY - minY + padding * 2));
  const offsetX = -minX + padding;
  const offsetY = -minY + padding;

  const parts = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
  );
  parts.push(`<rect width="100%" height="100%" fill="#1e1e1e"/>`);
  parts.push(
    `<text x="20" y="28" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="14" font-weight="600">${escapeXml(site?.name || 'TopoForge')}</text>`
  );

  // 1. Zones
  zones.forEach((z) => {
    const r = localZoneRects[z.id] || z;
    const colorHex = (ZONE_COLORS[z.color] || ZONE_COLORS.blue).hex;
    const dash = z.borderStyle === 'solid' ? '' : 'stroke-dasharray="8 5"';
    const zx = r.x + offsetX;
    const zy = r.y + offsetY;
    const labelText = escapeXml(z.title || 'Zone');
    const labelW = Math.max(60, labelText.length * 7.2 + 18);

    parts.push(
      `<rect x="${zx}" y="${zy}" width="${r.width}" height="${r.height}" rx="16" fill="${colorHex}" fill-opacity="0.1" stroke="${colorHex}" stroke-width="2" ${dash}/>`
    );
    parts.push(`<rect x="${zx}" y="${zy}" width="${labelW}" height="24" rx="8" fill="${colorHex}" fill-opacity="0.85"/>`);
    parts.push(
      `<text x="${zx + 10}" y="${zy + 16}" fill="#ffffff" font-family="system-ui, sans-serif" font-size="11" font-weight="600">${labelText}</text>`
    );
  });

  // 2. Links
  links.forEach((l) => {
    const sNode = nodes.find((n) => n.id === l.sourceId);
    const tNode = nodes.find((n) => n.id === l.targetId);
    if (!sNode || !tNode) return;

    const sPos = localNodePositions[sNode.id] || { x: sNode.x, y: sNode.y };
    const tPos = localNodePositions[tNode.id] || { x: tNode.x, y: tNode.y };
    const x1 = sPos.x + NODE_CENTER_OFFSET + offsetX;
    const y1 = sPos.y + NODE_CENTER_OFFSET + offsetY;
    const x2 = tPos.x + NODE_CENTER_OFFSET + offsetX;
    const y2 = tPos.y + NODE_CENTER_OFFSET + offsetY;

    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    const px = -uy;
    const py = ux;
    const mx = (x1 + x2) / 2;
    const my = (y1 + y2) / 2;
    const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
    const isPC = l.type === 'port-channel';
    const stroke = isPC ? '#14b8a6' : '#64748b';

    if (isPC) {
      parts.push(`<line x1="${x1 + px * 3.5}" y1="${y1 + py * 3.5}" x2="${x2 + px * 3.5}" y2="${y2 + py * 3.5}" stroke="${stroke}" stroke-width="2"/>`);
      parts.push(`<line x1="${x1 - px * 3.5}" y1="${y1 - py * 3.5}" x2="${x2 - px * 3.5}" y2="${y2 - py * 3.5}" stroke="${stroke}" stroke-width="2"/>`);
      parts.push(`<ellipse cx="${mx}" cy="${my}" rx="8" ry="13" transform="rotate(${angleDeg} ${mx} ${my})" fill="#1e1e1e" stroke="${stroke}" stroke-width="2"/>`);
    } else {
      parts.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="2"/>`);
    }

    const portDist = Math.min(46, len * 0.25);
    if (l.sourcePort && len > 65) {
      const spx = x1 + ux * portDist;
      const spy = y1 + uy * portDist;
      const w = l.sourcePort.length * 6.4 + 10;
      parts.push(`<rect x="${spx - w / 2}" y="${spy - 8}" width="${w}" height="16" rx="4" fill="#18181b" stroke="#3f3f46" stroke-width="1"/>`);
      parts.push(`<text x="${spx}" y="${spy}" text-anchor="middle" dominant-baseline="central" fill="#fcd34d" font-size="9" font-family="monospace">${escapeXml(l.sourcePort)}</text>`);
    }
    if (l.targetPort && len > 65) {
      const tpx = x2 - ux * portDist;
      const tpy = y2 - uy * portDist;
      const w = l.targetPort.length * 6.4 + 10;
      parts.push(`<rect x="${tpx - w / 2}" y="${tpy - 8}" width="${w}" height="16" rx="4" fill="#18181b" stroke="#3f3f46" stroke-width="1"/>`);
      parts.push(`<text x="${tpx}" y="${tpy}" text-anchor="middle" dominant-baseline="central" fill="#fcd34d" font-size="9" font-family="monospace">${escapeXml(l.targetPort)}</text>`);
    }

    const centerText = [l.label, l.capacity].filter(Boolean).join(' • ');
    if (centerText) {
      const cy = isPC ? my - 20 : my;
      const w = centerText.length * 6.8 + 14;
      parts.push(`<rect x="${mx - w / 2}" y="${cy - 9}" width="${w}" height="18" rx="9" fill="#09090b" stroke="${isPC ? '#0d9488' : '#3b82f6'}" stroke-width="1"/>`);
      parts.push(`<text x="${mx}" y="${cy}" text-anchor="middle" dominant-baseline="central" fill="${isPC ? '#5eead4' : '#93c5fd'}" font-size="9.5" font-weight="600" font-family="system-ui, sans-serif">${escapeXml(centerText)}</text>`);
    }
  });

  // 3. Nodes
  nodes.forEach((n) => {
    const pos = localNodePositions[n.id] || { x: n.x, y: n.y };
    const nx = pos.x + offsetX;
    const ny = pos.y + offsetY;
    const isRemote = n.type === 'remote_peer';
    const iconType = isRemote ? (n.remoteDeviceType || 'router') : n.type;

    if (isRemote) {
      parts.push(`<rect x="${nx - 4}" y="${ny - 4}" width="${NODE_SIZE + 8}" height="${NODE_SIZE + 8}" rx="14" fill="rgba(8,51,68,0.45)" stroke="#22d3ee" stroke-width="2" stroke-dasharray="6 4"/>`);
    }

    parts.push(`<g transform="translate(${nx}, ${ny}) scale(${NODE_SIZE / 100})">${getDeviceIconInnerSvg(iconType)}</g>`);

    if (n.netboxStatus) {
      const st = NETBOX_STATUS_STYLES[n.netboxStatus.toLowerCase()];
      if (st) {
        parts.push(`<circle cx="${nx + NODE_SIZE - 4}" cy="${ny + NODE_SIZE - 4}" r="6" fill="${st.hex}" stroke="#1e1e1e" stroke-width="2"/>`);
      }
    }

    const labelText = escapeXml(n.name || 'Device');
    const lw = Math.max(44, labelText.length * 6.8 + 14);
    const lx = nx + NODE_CENTER_OFFSET;
    const ly = ny + NODE_SIZE + 14;
    parts.push(`<rect x="${lx - lw / 2}" y="${ly - 9}" width="${lw}" height="18" rx="4" fill="${isRemote ? '#083344' : '#262626'}" stroke="${isRemote ? '#06b6d4' : '#404040'}" stroke-width="1"/>`);
    parts.push(`<text x="${lx}" y="${ly}" text-anchor="middle" dominant-baseline="central" fill="${isRemote ? '#a5f3fc' : '#e5e5e5'}" font-size="10.5" font-weight="500" font-family="system-ui, sans-serif">${labelText}</text>`);

    if (isRemote && n.remoteSiteName) {
      const rText = escapeXml(`↗ ${n.remoteSiteName}`);
      const rw = Math.max(54, rText.length * 6 + 14);
      const ry = ly + 20;
      parts.push(`<rect x="${lx - rw / 2}" y="${ry - 8}" width="${rw}" height="16" rx="8" fill="#164e63" stroke="#22d3ee" stroke-width="1"/>`);
      parts.push(`<text x="${lx}" y="${ry}" text-anchor="middle" dominant-baseline="central" fill="#67e8f9" font-size="9.5" font-weight="600" font-family="system-ui, sans-serif">${rText}</text>`);
    }
  });

  parts.push(`</svg>`);
  return { svgString: parts.join(''), width, height };
};

export const exportSiteAsSvg = (params) => {
  if (!params.site) return;
  const { svgString } = buildTopologySvgString(params);
  const blob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
  triggerDownload(blob, `topoforge-${sanitizeFilename(params.site.name)}.svg`);
};

export const exportSiteAsPng = (params) =>
  new Promise((resolve, reject) => {
    if (!params.site) return resolve();
    const { svgString, width, height } = buildTopologySvgString(params);
    const svgBlob = new Blob([svgString], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    const img = new Image();

    img.onload = () => {
      const scale = 2; // 2x Retina quality
      const canvas = document.createElement('canvas');
      canvas.width = width * scale;
      canvas.height = height * scale;
      const ctx = canvas.getContext('2d');
      ctx.scale(scale, scale);
      ctx.drawImage(img, 0, 0);
      URL.revokeObjectURL(url);

      canvas.toBlob((pngBlob) => {
        if (pngBlob) {
          triggerDownload(pngBlob, `topoforge-${sanitizeFilename(params.site.name)}.png`);
          resolve();
        } else {
          reject(new Error('Failed to generate PNG'));
        }
      }, 'image/png');
    };

    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to render SVG to PNG'));
    };

    img.src = url;
  });
