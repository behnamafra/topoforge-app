/**
 * Groups links between the same pair of nodes (regardless of direction)
 * so parallel links fan out symmetrically without overlapping.
 */
export function buildParallelLinkMap(links) {
  const groups = new Map();
  links.forEach((link) => {
    const pairKey =
      link.sourceId < link.targetId
        ? `${link.sourceId}::${link.targetId}`
        : `${link.targetId}::${link.sourceId}`;
    if (!groups.has(pairKey)) groups.set(pairKey, []);
    groups.get(pairKey).push(link.id);
  });

  const meta = {};
  groups.forEach((ids) => {
    const total = ids.length;
    ids.forEach((id, index) => {
      meta[id] = {
        index,
        total,
        offsetIndex: index - (total - 1) / 2
      };
    });
  });
  return meta;
}

function evalQuadBezier(x1, y1, cx, cy, x2, y2, t) {
  const mt = 1 - t;
  return {
    x: mt * mt * x1 + 2 * mt * t * cx + t * t * x2,
    y: mt * mt * y1 + 2 * mt * t * cy + t * t * y2
  };
}

/**
 * Computes SVG paths and label coordinates for straight, curved, and orthogonal links.
 */
export function computeLinkGeometry({
  x1,
  y1,
  x2,
  y2,
  sourceId,
  targetId,
  lineStyle = 'straight',
  parallelInfo = { index: 0, total: 1, offsetIndex: 0 }
}) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len;
  const uy = dy / len;
  const px = -uy;
  const py = ux;

  // Canonical perpendicular direction so A->B and B->A fan out consistently
  const isReversed = sourceId > targetId;
  const cpx = isReversed ? -px : px;
  const cpy = isReversed ? -py : py;

  const { total, offsetIndex } = parallelInfo;
  const baseAngleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
  const pcGap = 3.5;

  // --- 1. CURVED (Quadratic Bezier) ---
  if (lineStyle === 'curved') {
    const curveOffset = total === 1 ? 45 : offsetIndex * 46;
    const cx = (x1 + x2) / 2 + cpx * curveOffset;
    const cy = (y1 + y2) / 2 + cpy * curveOffset;

    const mid = evalQuadBezier(x1, y1, cx, cy, x2, y2, 0.5);
    const srcT = Math.min(0.26, 46 / len);
    const dstT = 1 - srcT;
    const srcPort = evalQuadBezier(x1, y1, cx, cy, x2, y2, srcT);
    const dstPort = evalQuadBezier(x1, y1, cx, cy, x2, y2, dstT);

    const pathD = `M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`;
    const pcPath1 = `M ${x1 + px * pcGap} ${y1 + py * pcGap} Q ${cx + px * pcGap} ${
      cy + py * pcGap
    } ${x2 + px * pcGap} ${y2 + py * pcGap}`;
    const pcPath2 = `M ${x1 - px * pcGap} ${y1 - py * pcGap} Q ${cx - px * pcGap} ${
      cy - py * pcGap
    } ${x2 - px * pcGap} ${y2 - py * pcGap}`;

    return {
      pathD,
      pcPath1,
      pcPath2,
      midX: mid.x,
      midY: mid.y,
      midAngleDeg: baseAngleDeg,
      srcPortX: srcPort.x,
      srcPortY: srcPort.y,
      dstPortX: dstPort.x,
      dstPortY: dstPort.y,
      len
    };
  }

  // --- 2. ORTHOGONAL (90-Degree / Manhattan) ---
  if (lineStyle === 'orthogonal') {
    const stepOffset = offsetIndex * 20;
    const horizontalFirst = Math.abs(dx) >= Math.abs(dy);

    if (horizontalFirst) {
      const y1o = y1 + stepOffset * 0.5;
      const y2o = y2 + stepOffset * 0.5;
      const mx = (x1 + x2) / 2 + stepOffset;
      const dirX = dx >= 0 ? 1 : -1;

      const pathD = `M ${x1} ${y1o} L ${mx} ${y1o} L ${mx} ${y2o} L ${x2} ${y2o}`;
      const pcPath1 = `M ${x1} ${y1o - pcGap} L ${mx + pcGap} ${y1o - pcGap} L ${mx + pcGap} ${
        y2o - pcGap
      } L ${x2} ${y2o - pcGap}`;
      const pcPath2 = `M ${x1} ${y1o + pcGap} L ${mx - pcGap} ${y1o + pcGap} L ${mx - pcGap} ${
        y2o + pcGap
      } L ${x2} ${y2o + pcGap}`;

      const portDistSrc = Math.min(46, Math.abs(mx - x1) * 0.6);
      const portDistDst = Math.min(46, Math.abs(x2 - mx) * 0.6);

      return {
        pathD,
        pcPath1,
        pcPath2,
        midX: mx,
        midY: (y1o + y2o) / 2,
        midAngleDeg: Math.abs(y2o - y1o) > 12 ? 90 : 0,
        srcPortX: x1 + dirX * portDistSrc,
        srcPortY: y1o,
        dstPortX: x2 - dirX * portDistDst,
        dstPortY: y2o,
        len
      };
    } else {
      const x1o = x1 + stepOffset * 0.5;
      const x2o = x2 + stepOffset * 0.5;
      const my = (y1 + y2) / 2 + stepOffset;
      const dirY = dy >= 0 ? 1 : -1;

      const pathD = `M ${x1o} ${y1} L ${x1o} ${my} L ${x2o} ${my} L ${x2o} ${y2}`;
      const pcPath1 = `M ${x1o - pcGap} ${y1} L ${x1o - pcGap} ${my + pcGap} L ${x2o - pcGap} ${
        my + pcGap
      } L ${x2o - pcGap} ${y2}`;
      const pcPath2 = `M ${x1o + pcGap} ${y1} L ${x1o + pcGap} ${my - pcGap} L ${x2o + pcGap} ${
        my - pcGap
      } L ${x2o + pcGap} ${y2}`;

      const portDistSrc = Math.min(46, Math.abs(my - y1) * 0.6);
      const portDistDst = Math.min(46, Math.abs(y2 - my) * 0.6);

      return {
        pathD,
        pcPath1,
        pcPath2,
        midX: (x1o + x2o) / 2,
        midY: my,
        midAngleDeg: Math.abs(x2o - x1o) > 12 ? 0 : 90,
        srcPortX: x1o,
        srcPortY: y1 + dirY * portDistSrc,
        dstPortX: x2o,
        dstPortY: y2 - dirY * portDistDst,
        len
      };
    }
  }

  // --- 3. STRAIGHT (Default, with parallel offset) ---
  const straightOffset = offsetIndex * 18;
  const sx = x1 + cpx * straightOffset;
  const sy = y1 + cpy * straightOffset;
  const ex = x2 + cpx * straightOffset;
  const ey = y2 + cpy * straightOffset;

  const portOffsetDist = Math.min(46, len * 0.25);

  return {
    pathD: `M ${sx} ${sy} L ${ex} ${ey}`,
    pcPath1: `M ${sx + px * pcGap} ${sy + py * pcGap} L ${ex + px * pcGap} ${ey + py * pcGap}`,
    pcPath2: `M ${sx - px * pcGap} ${sy - py * pcGap} L ${ex - px * pcGap} ${ey - py * pcGap}`,
    midX: (sx + ex) / 2,
    midY: (sy + ey) / 2,
    midAngleDeg: baseAngleDeg,
    srcPortX: sx + ux * portOffsetDist,
    srcPortY: sy + uy * portOffsetDist,
    dstPortX: ex - ux * portOffsetDist,
    dstPortY: ey - uy * portOffsetDist,
    len
  };
}
