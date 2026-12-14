import {
  NODE_SIZE,
  NODE_CENTER_OFFSET,
  ZONE_COLORS,
  ANNOTATION_COLORS,
  LINK_COLORS,
  resolveLinkStrokeColor,
  resolveLinkDashArray,
  NETBOX_STATUS_STYLES
} from '../constants/topology';
import { getDeviceIconInnerSvg } from '../components/icons/DeviceIcons';
import { buildParallelLinkMap, computeLinkGeometry } from './linkGeometry';
import { computeOrthoRoutes } from './orthoRouter';

function hexToRgba(hex, alpha) {
  const clean = (hex || '#3b82f6').replace('#', '');
  const r = parseInt(clean.substring(0, 2), 16) || 59;
  const g = parseInt(clean.substring(2, 4), 16) || 130;
  const b = parseInt(clean.substring(4, 6), 16) || 246;
  return `rgba(${r},${g},${b},${alpha})`;
}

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
  annotations = [],
  localNodePositions,
  localZoneRects,
  localAnnotationRects = {}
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
    annotations: annotations.map((a) => {
      const r = localAnnotationRects[a.id] || a;
      return {
        id: a.id,
        text: a.text || '',
        color: a.color || 'amber',
        fontSize: a.fontSize || 13,
        borderStyle: a.borderStyle || 'solid',
        x: r.x,
        y: r.y,
        width: r.width || 220,
        height: r.height || 90
      };
    }),
    links: links.map((l) => ({
      id: l.id,
      sourceId: l.sourceId,
      targetId: l.targetId,
      type: l.type || 'standard',
      lineStyle: l.lineStyle || 'straight',
      color: l.color || '',
      dashStyle: l.dashStyle || 'solid',
      sourcePort: l.sourcePort || '',
      targetPort: l.targetPort || '',
      capacity: l.capacity || '',
      label: l.label || ''
    }))
  };

  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  triggerDownload(blob, `${sanitizeFilename(site?.name)}.json`);
}

function buildTopologySvg({ site, nodes, links, zones, annotations = [], localNodePositions, localZoneRects, localAnnotationRects = {} }) {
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

  // Same global 90° routing as the canvas, so exports match what the user sees
  const posOf = (n) => localNodePositions[n.id] || { x: n.x, y: n.y };
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const orthoMap = computeOrthoRoutes(
    links
      .filter((l) => l.lineStyle === 'orthogonal' && nodeById.has(l.sourceId) && nodeById.has(l.targetId) && l.sourceId !== l.targetId)
      .map((l) => ({
        id: l.id,
        sourceId: l.sourceId,
        targetId: l.targetId,
        source: posOf(nodeById.get(l.sourceId)),
        target: posOf(nodeById.get(l.targetId)),
        srcLabel: l.sourcePort || '',
        dstLabel: l.targetPort || ''
      })),
    NODE_SIZE,
    nodes.map((n) => ({ id: n.id, ...posOf(n) }))
  );
  orthoMap.forEach((g) => {
    g.points.forEach((p) => {
      minX = Math.min(minX, p.x - 20);
      minY = Math.min(minY, p.y - 20);
      maxX = Math.max(maxX, p.x + 20);
      maxY = Math.max(maxY, p.y + 20);
    });
  });

  annotations.forEach((a) => {
    const r = localAnnotationRects[a.id] || a;
    minX = Math.min(minX, r.x - 15);
    minY = Math.min(minY, r.y - 15);
    maxX = Math.max(maxX, r.x + (r.width || 220) + 15);
    maxY = Math.max(maxY, r.y + (r.height || 90) + 15);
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
      const zoneDef = ZONE_COLORS[z.color] || ZONE_COLORS.blue;
      const strokeHex = zoneDef.hex;
      const fillRgba = hexToRgba(strokeHex, 0.1);
      const badgeFill = hexToRgba(strokeHex, 0.85);
      const dash = z.borderStyle === 'solid' ? '' : 'stroke-dasharray="6,5"';
      const titleText = escapeXml(z.title || 'Zone');
      const badgeW = Math.max(60, (z.title || 'Zone').length * 6.8 + 20);

      return `
        <g>
          <rect x="${r.x}" y="${r.y}" width="${r.width}" height="${r.height}" rx="14"
                fill="${fillRgba}" stroke="${strokeHex}" stroke-width="1.8" ${dash} />
          <rect x="${r.x + 8}" y="${r.y + 8}" width="${badgeW}" height="22" rx="6" fill="${badgeFill}" />
          <text x="${r.x + 18}" y="${r.y + 23}" fill="#ffffff"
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

      const geom = orthoMap.get(link.id) || computeLinkGeometry({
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
      const customColorDef = link.color ? LINK_COLORS[link.color] : null;
      const stroke = resolveLinkStrokeColor(link);
      const dashVal = resolveLinkDashArray(link.dashStyle);
      const dashAttr = dashVal !== 'none' ? `stroke-dasharray="${dashVal}"` : '';

      const lineMarkup = isPortChannel
        ? `
          <path d="${geom.pcPath1}" fill="none" stroke="${stroke}" stroke-width="2" ${dashAttr} stroke-linejoin="round" />
          <path d="${geom.pcPath2}" fill="none" stroke="${stroke}" stroke-width="2" ${dashAttr} stroke-linejoin="round" />
          <ellipse cx="${geom.midX}" cy="${geom.midY}" rx="8" ry="13"
                   transform="rotate(${geom.midAngleDeg} ${geom.midX} ${geom.midY})"
                   fill="#1e1e1e" stroke="${stroke}" stroke-width="2" />`
        : `<path d="${geom.pathD}" fill="none" stroke="${stroke}" stroke-width="2" ${dashAttr} stroke-linejoin="round" />`;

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
                      stroke="${customColorDef?.hex || (isPortChannel ? '#0d9488' : '#3b82f6')}" />
                <text text-anchor="middle" dominant-baseline="central"
                      fill="${customColorDef?.badgeText || (isPortChannel ? '#5eead4' : '#93c5fd')}"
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
      const labelW = Math.max(48, (n.name || 'Device').length * 6.6 + 14);

      const iconMarkup =
        isRemote && n.remoteDeviceType
          ? `
            <rect x="-3" y="-3" width="${NODE_SIZE + 6}" height="${NODE_SIZE + 6}" rx="12"
                  fill="rgba(6,182,212,0.12)" stroke="#22d3ee" stroke-width="1.5" stroke-dasharray="4,3" />
            <svg x="2" y="2" width="${NODE_SIZE - 4}" height="${NODE_SIZE - 4}" viewBox="0 0 100 100">
              ${getDeviceIconInnerSvg(n.remoteDeviceType)}
            </svg>`
          : `
            <svg x="0" y="0" width="${NODE_SIZE}" height="${NODE_SIZE}" viewBox="0 0 100 100">
              ${getDeviceIconInnerSvg(n.type)}
            </svg>`;

      const statusStyle = n.netboxStatus ? NETBOX_STATUS_STYLES[n.netboxStatus] : null;
      const statusDotMarkup = statusStyle
        ? `<circle cx="${NODE_SIZE - 4}" cy="4" r="4.5" fill="${statusStyle.hex}" stroke="#18181b" stroke-width="1.5" />`
        : '';

      return `
        <g transform="translate(${pos.x}, ${pos.y})">
          ${iconMarkup}
          ${statusDotMarkup}
          <rect x="${NODE_CENTER_OFFSET - labelW / 2}" y="${NODE_SIZE + 5}" width="${labelW}" height="18" rx="4"
                fill="${isRemote ? '#083344' : '#18181b'}" fill-opacity="0.9" />
          <text x="${NODE_CENTER_OFFSET}" y="${NODE_SIZE + 17}" text-anchor="middle"
                fill="#e5e7eb" font-family="sans-serif" font-size="11" font-weight="500">${label}</text>
        </g>`;
    })
    .join('\n');

  const siteHeader = escapeXml(site?.name || 'TopoForge Diagram');

  const annotationsSvg = annotations
    .map((a) => {
      const r = localAnnotationRects[a.id] || a;
      const w = r.width || 220;
      const h = r.height || 90;
      const theme = ANNOTATION_COLORS[a.color] || ANNOTATION_COLORS.amber;
      const fontSize = a.fontSize || 13;
      const lineHeight = Math.round(fontSize * 1.35);
      const isBorderless = a.borderStyle === 'none';
      const dash = a.borderStyle === 'dashed' ? 'stroke-dasharray="5,4"' : '';

      const boxMarkup = isBorderless
        ? ''
        : `<rect x="${r.x}" y="${r.y}" width="${w}" height="${h}" rx="10" fill="${theme.bgHex}" stroke="${theme.hex}" stroke-width="1.4" ${dash} />`;

      const lines = String(a.text || '').split(/\r?\n/);
      const tspans = lines
        .map((line, idx) => {
          const dy = idx === 0 ? 0 : lineHeight;
          return `<tspan x="${r.x + 12}" dy="${dy}">${escapeXml(line || ' ')}</tspan>`;
        })
        .join('');

      return `
        <g>
          ${boxMarkup}
          <text x="${r.x + 12}" y="${r.y + 12 + fontSize}" fill="${theme.textHex}"
                font-family="sans-serif" font-size="${fontSize}" font-weight="500">${tspans}</text>
        </g>`;
    })
    .join('\n');

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${vbX} ${vbY} ${width} ${height}">
  <rect x="${vbX}" y="${vbY}" width="${width}" height="${height}" fill="#1e1e1e" />
  <text x="${vbX + 20}" y="${vbY + 26}" fill="#9ca3af" font-family="sans-serif" font-size="13" font-weight="600">${siteHeader}</text>
  ${zonesSvg}
  ${annotationsSvg}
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
