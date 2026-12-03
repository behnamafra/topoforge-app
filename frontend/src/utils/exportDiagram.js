import { NODE_SIZE, NODE_CENTER_OFFSET } from '../constants/topology';
import { buildParallelLinkMap, computeLinkGeometry } from './linkGeometry';

const SVG_ZONE_COLORS = {
  blue: { fill: 'rgba(59,130,246,0.08)', stroke: '#3b82f6', badge: '#1d4ed8', text: '#dbeafe' },
  emerald: { fill: 'rgba(16,185,129,0.08)', stroke: '#10b981', badge: '#047857', text: '#d1fae5' },
  amber: { fill: 'rgba(245,158,11,0.08)', stroke: '#f59e0b', badge: '#b45309', text: '#fef3c7' },
  purple: { fill: 'rgba(168,85,247,0.08)', stroke: '#a855f7', badge: '#7e22ce', text: '#f3e8ff' },
  rose: { fill: 'rgba(244,63,94,0.08)', stroke: '#f43f5e', badge: '#be123c', text: '#ffe4e6' },
  cyan: { fill: 'rgba(6,182,212,0.08)', stroke: '#06b6d4', badge: '#0e7490', text: '#cffafe' }
};

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sanitizeFilename(name) {
  return (name || 'topology')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'topology';
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function exportSiteAsJson({
  site,
  nodes,
  links,
  zones,
  localNodePositions,
  localZoneRects
}) {
  const payload = {
    version: '1.1',
    exportedAt: new Date().toISOString(),
    site: {
      name: site?.name || 'Exported Site',
      netboxSiteSlug: site?.netboxSiteSlug || null
    },
    zones: zones.map((z) => {
      const r = localZoneRects[z.id] || z;
      return {
        id: z.id,
        title: z.title,
        color: z.color || 'blue',
        borderStyle: z.borderStyle || 'dashed',
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height
      };
    }),
    nodes: nodes.map((n) => {
      const pos = localNodePositions[n.id] || { x: n.x, y: n.y };
      return {
        id: n.id,
        type: n.type,
        name: n.name,
        description: n.description || '',
        url: n.url || '',
        x: pos.x,
        y: pos.y,
        remoteSiteName: n.remoteSiteName || '',
        remoteDeviceType: n.remoteDeviceType || ''
      };
    }),
    links: links.map((l) => ({
      id: l.id,
      sourceId: l.sourceId,
      targetId: l.targetId,
      type: l.type || 'standard',
      lineStyle: l.lineStyle || 'straight',
      sourcePort: l.sourcePort || '',
      targetPort: l.targetPort || '',
      capacity: l.capacity || '',
      label: l.label || ''
    }))
  };

  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  triggerDownload(blob, `${sanitizeFilename(site?.name)}.json`);
}

function buildTopologySvg({ site, nodes, links, zones, localNodePositions, localZoneRects }) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  nodes.forEach((n) => {
    const pos = localNodePositions[n.id] || { x: n.x, y: n.y };
    minX = Math.min(minX, pos.x - 45);
    minY = Math.min(minY, pos.y - 30);
    maxX = Math.max(maxX, pos.x + NODE_SIZE + 45);
    maxY = Math.max(maxY, pos.y + NODE_SIZE + 55);
  });

  zones.forEach((z) => {
    const r = localZoneRects[z.id] || z;
    minX = Math.min(minX, r.x - 20);
    minY = Math.min(minY, r.y - 20);
    maxX = Math.max(maxX, r.x + r.width + 20);
    maxY = Math.max(maxY, r.y + r.height + 20);
  });

  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 960;
    maxY = 600;
  }

  const pad = 40;
  const vbX = Math.floor(minX - pad);
  const vbY = Math.floor(minY - pad);
  const width = Math.max(400, Math.ceil(maxX - minX + pad * 2));
  const height = Math.max(300, Math.ceil(maxY - minY + pad * 2));

  const zonesSvg = zones
    .map((z) => {
      const r = localZoneRects[z.id] || z;
      const theme = SVG_ZONE_COLORS[z.color] || SVG_ZONE_COLORS.blue;
      const dash = z.borderStyle === 'solid' ? '' : 'stroke-dasharray="6,5"';
      const titleText = escapeXml(z.title || 'Zone');
      const badgeW = Math.max(60, titleText.length * 7 + 20);

      return `
        <g>
          <rect x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}" rx="16"
                fill="${theme.fill}" stroke="${theme.stroke}" stroke-width="2" ${dash} />
          <rect x="${r.x}" y="${r.y}" width="${badgeW}" height="24" rx="8" fill="${theme.badge}" />
          <text x="${r.x + 10}" y="${r.y + 16}" fill="${theme.text}"
                font-family="sans-serif" font-size="11" font-weight="600">${titleText}</text>
        </g>`;
    })
    .join('\n');

  const parallelMap = buildParallelLinkMap(links);

  const linksSvg = links
    .map((link) => {
      const src = nodes.find((n) => n.id === link.sourceId);
      const dst = nodes.find((n) => n.id === link.targetId);
      if (!src || !dst) return '';

      const sPos = localNodePositions[src.id] || { x: src.x, y: src.y };
      const tPos = localNodePositions[dst.id] || { x: dst.x, y: dst.y };

      const geom = computeLinkGeometry({
        x1: sPos.x + NODE_CENTER_OFFSET,
        y1: sPos.y + NODE_CENTER_OFFSET,
        x2: tPos.x + NODE_CENTER_OFFSET,
        y2: tPos.y + NODE_CENTER_OFFSET,
        sourceId: link.sourceId,
        targetId: link.targetId,
        lineStyle: link.lineStyle || 'straight',
        parallelInfo: parallelMap[link.id]
      });

      const isPortChannel = link.type === 'port-channel';
      const stroke = isPortChannel ? '#14b8a6' : '#64748b';

      const lineMarkup = isPortChannel
        ? `
          <path d="${geom.pcPath1}" fill="none" stroke="${stroke}" stroke-width="2" stroke-linejoin="round" />
          <path d="${geom.pcPath2}" fill="none" stroke="${stroke}" stroke-width="2" stroke-linejoin="round" />
          <ellipse cx="${geom.midX}" cy="${geom.midY}" rx="8" ry="13"
                   transform="rotate(${geom.midAngleDeg} ${geom.midX} ${geom.midY})"
                   fill="#1e1e1e" stroke="${stroke}" stroke-width="2" />`
        : `<path d="${geom.pathD}" fill="none" stroke="${stroke}" stroke-width="2" stroke-linejoin="round" />`;

      const srcPortMarkup =
        link.sourcePort && geom.len > 65
          ? (() => {
              const txt = escapeXml(link.sourcePort);
              const w = link.sourcePort.length * 6.4 + 10;
              return `
                <g transform="translate(${geom.srcPortX}, ${geom.srcPortY})">
                  <rect x="${-w / 2}" y="-8" width="${w}" height="16" rx="4" fill="#18181b" stroke="#3f3f46" />
                  <text text-anchor="middle" dominant-baseline="central" fill="#fcd34d" font-size="9" font-family="monospace">${txt}</text>
                </g>`;
            })()
          : '';

      const dstPortMarkup =
        link.targetPort && geom.len > 65
          ? (() => {
              const txt = escapeXml(link.targetPort);
              const w = link.targetPort.length * 6.4 + 10;
              return `
                <g transform="translate(${geom.dstPortX}, ${geom.dstPortY})">
                  <rect x="${-w / 2}" y="-8" width="${w}" height="16" rx="4" fill="#18181b" stroke="#3f3f46" />
                  <text text-anchor="middle" dominant-baseline="central" fill="#fcd34d" font-size="9" font-family="monospace">${txt}</text>
                </g>`;
            })()
          : '';

      const centerParts = [];
      if (link.label) centerParts.push(link.label);
      if (link.capacity) centerParts.push(link.capacity);
      const badgeText = centerParts.join(' • ');
      const badgeMarkup = badgeText
        ? (() => {
            const esc = escapeXml(badgeText);
            const w = badgeText.length * 6.8 + 14;
            const by = isPortChannel ? geom.midY - 20 : geom.midY;
            return `
              <g transform="translate(${geom.midX}, ${by})">
                <rect x="${-w / 2}" y="-9" width="${w}" height="18" rx="9" fill="#09090b"
                      stroke="${isPortChannel ? '#0d9488' : '#3b82f6'}" />
                <text text-anchor="middle" dominant-baseline="central"
                      fill="${isPortChannel ? '#5eead4' : '#93c5fd'}"
                      font-family="sans-serif" font-size="9.5" font-weight="600">${esc}</text>
              </g>`;
          })()
        : '';

      return `<g>${lineMarkup}${srcPortMarkup}${dstPortMarkup}${badgeMarkup}</g>`;
    })
    .join('\n');

  const nodesSvg = nodes
    .map((n) => {
      const pos = localNodePositions[n.id] || { x: n.x, y: n.y };
      const isRemote = n.type === 'remote_peer';
      const label = escapeXml(n.name || 'Device');
      const typeTag = escapeXml((isRemote ? n.remoteDeviceType || 'PEER' : n.type || 'NODE').toUpperCase());
      const labelW = Math.max(48, (n.name || 'Device').length * 6.8 + 14);

      return `
        <g transform="translate(${pos.x}, ${pos.y})">
          <rect x="2" y="2" width="${NODE_SIZE - 4}" height="${NODE_SIZE - 4}" rx="14"
                fill="${isRemote ? '#083344' : '#27272a'}"
                stroke="${isRemote ? '#22d3ee' : '#3b82f6'}"
                stroke-width="2" ${isRemote ? 'stroke-dasharray="4,3"' : ''} />
          <text x="${NODE_CENTER_OFFSET}" y="${NODE_CENTER_OFFSET + 3}" text-anchor="middle"
                fill="${isRemote ? '#67e8f9' : '#93c5fd'}" font-family="sans-serif"
                font-size="9" font-weight="700">${typeTag.slice(0, 8)}</text>
          <rect x="${NODE_CENTER_OFFSET - labelW / 2}" y="${NODE_SIZE + 6}" width="${labelW}" height="18" rx="4"
                fill="${isRemote ? '#083344' : '#27272a'}" />
          <text x="${NODE_CENTER_OFFSET}" y="${NODE_SIZE + 18}" text-anchor="middle"
                fill="#e5e7eb" font-family="sans-serif" font-size="11" font-weight="500">${label}</text>
        </g>`;
    })
    .join('\n');

  const siteHeader = escapeXml(site?.name || 'TopoForge Diagram');

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${vbX} ${vbY} ${width} ${height}">
  <rect x="${vbX}" y="${vbY}" width="${width}" height="${height}" fill="#1e1e1e" />
  <text x="${vbX + 20}" y="${vbY + 26}" fill="#9ca3af" font-family="sans-serif" font-size="13" font-weight="600">${siteHeader}</text>
  ${zonesSvg}
  ${linksSvg}
  ${nodesSvg}
</svg>`;

  return { svg, width, height };
}

export function exportSiteAsSvg(params) {
  const { svg } = buildTopologySvg(params);
  const blob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  triggerDownload(blob, `${sanitizeFilename(params.site?.name)}.svg`);
}

export function exportSiteAsPng(params) {
  return new Promise((resolve, reject) => {
    const { svg, width, height } = buildTopologySvg(params);
    const scale = 2;
    const svgBlob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    const img = new Image();

    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = width * scale;
        canvas.height = height * scale;
        const ctx = canvas.getContext('2d');
        ctx.scale(scale, scale);
        ctx.drawImage(img, 0, 0, width, height);
        URL.revokeObjectURL(url);

        canvas.toBlob((pngBlob) => {
          if (!pngBlob) {
            reject(new Error('PNG conversion failed'));
            return;
          }
          triggerDownload(pngBlob, `${sanitizeFilename(params.site?.name)}.png`);
          resolve();
        }, 'image/png');
      } catch (err) {
        URL.revokeObjectURL(url);
        reject(err);
      }
    };

    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };

    img.src = url;
  });
}
