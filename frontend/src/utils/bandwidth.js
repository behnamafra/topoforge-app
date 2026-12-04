/**
 * Parses human-readable bandwidth strings (e.g. "10G", "450M", "2.5 Gbps", "500K") into Mbps.
 */
export function parseBandwidthToMbps(raw) {
  if (raw === null || raw === undefined) return 0;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0;

  const str = String(raw).trim();
  if (!str) return 0;

  const match = str.match(/^([\d.]+)\s*([kKmMgGtT]?)(?:bps|b\/s|b)?$/i);
  if (!match) return 0;

  const val = parseFloat(match[1]);
  if (!Number.isFinite(val) || val < 0) return 0;

  const unit = (match[2] || 'M').toUpperCase();
  if (unit === 'K') return val / 1000;
  if (unit === 'M') return val;
  if (unit === 'G') return val * 1000;
  if (unit === 'T') return val * 1000000;
  return val;
}

export function formatMbps(mbps) {
  if (!mbps || mbps <= 0) return '0 Mbps';
  if (mbps >= 1000000) return `${(mbps / 1000000).toFixed(2).replace(/\.00$/, '')} Tbps`;
  if (mbps >= 1000) return `${(mbps / 1000).toFixed(2).replace(/\.00$/, '')} Gbps`;
  if (mbps >= 1) return `${mbps.toFixed(1).replace(/\.0$/, '')} Mbps`;
  return `${Math.round(mbps * 1000)} Kbps`;
}

export function formatBitrate(bps) {
  if (!bps || bps <= 0) return '0 bps';
  if (bps >= 1e9) return `${(bps / 1e9).toFixed(2)} Gbps`;
  if (bps >= 1e6) return `${(bps / 1e6).toFixed(2)} Mbps`;
  if (bps >= 1e3) return `${(bps / 1e3).toFixed(2)} Kbps`;
  return `${Math.round(bps)} bps`;
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 10 || idx === 0 ? val.toFixed(1).replace(/\.0$/, '') : val.toFixed(2)} ${units[idx]}`;
}

export function computeSiteBandwidthStats(links = []) {
  let totalCapacityMbps = 0;
  let totalUsedMbps = 0;
  let linksWithCapacity = 0;
  let linksWithTraffic = 0;
  const linkBreakdown = [];

  for (const link of links) {
    const capMbps = parseBandwidthToMbps(link.capacity);
    const usedMbps = parseBandwidthToMbps(link.usedBandwidth);
    if (capMbps > 0) {
      totalCapacityMbps += capMbps;
      linksWithCapacity += 1;
    }
    if (usedMbps > 0) {
      totalUsedMbps += usedMbps;
      linksWithTraffic += 1;
    }
    if (capMbps > 0 || usedMbps > 0) {
      const utilizationPct =
        capMbps > 0 ? Math.min(999, Math.round((usedMbps / capMbps) * 1000) / 10) : null;
      linkBreakdown.push({
        id: link.id,
        label: link.label || `${link.sourcePort || 'Port'} ↔ ${link.targetPort || 'Port'}`,
        sourceId: link.sourceId,
        targetId: link.targetId,
        capacityMbps: capMbps,
        usedMbps,
        utilizationPct
      });
    }
  }

  linkBreakdown.sort((a, b) => (b.utilizationPct ?? -1) - (a.utilizationPct ?? -1));

  const utilizationPct =
    totalCapacityMbps > 0
      ? Math.round((totalUsedMbps / totalCapacityMbps) * 1000) / 10
      : 0;

  return {
    totalCapacityMbps,
    totalUsedMbps,
    utilizationPct,
    linksWithCapacity,
    linksWithTraffic,
    linkBreakdown
  };
}
