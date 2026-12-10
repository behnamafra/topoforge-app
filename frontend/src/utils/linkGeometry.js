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
    const { total, offsetIndex } = parallelInfo;
    const laneStep = 20;
    // Rank >= 0 so parallel links between the same pair or fan-out branches step cleanly without overlapping
    const rank = total > 1 ? offsetIndex + (total - 1) / 2 : 0;
    const laneOffset = rank * laneStep;

    const dx = x2 - x1;
    const dy = y2 - y1;
    const dirX = dx >= 0 ? 1 : -1;
    const dirY = dy >= 0 ? 1 : -1;
    const cornerSign = dirX * dirY;

    // Horizontal-dominant routing (e.g., dev0 on left -> dev1, dev2 on right)
    // Goes horizontally to elbow X, turns 90 deg vertically to target Y, then finishes horizontally into target
    if (Math.abs(dx) >= Math.abs(dy)) {
      const baseElbowX = x1 + dx * 0.65;
      const elbowX = total > 1 ? baseElbowX + dirX * laneOffset : baseElbowX;
      const y1o = y1 + (total > 1 ? (offsetIndex * 10) : 0);
      const y2o = y2 + (total > 1 ? (offsetIndex * 10) : 0);

      const pathD = `M ${x1} ${y1o} L ${elbowX} ${y1o} L ${elbowX} ${y2o} L ${x2} ${y2o}`;
      const pcPath1 = `M ${x1} ${y1o - pcGap} L ${elbowX + pcGap * cornerSign} ${y1o - pcGap} L ${elbowX + pcGap * cornerSign} ${y2o - pcGap} L ${x2} ${y2o - pcGap}`;
      const pcPath2 = `M ${x1} ${y1o + pcGap} L ${elbowX - pcGap * cornerSign} ${y1o + pcGap} L ${elbowX - pcGap * cornerSign} ${y2o + pcGap} L ${x2} ${y2o + pcGap}`;

      const seg1 = Math.abs(elbowX - x1);
      const seg2 = Math.abs(y2o - y1o);
      const seg3 = Math.abs(x2 - elbowX);
      const midX = seg2 > 24 ? elbowX : (elbowX + x2) / 2;
      const midY = seg2 > 24 ? (y1o + y2o) / 2 : y2o;

      return {
        pathD,
        pcPath1,
        pcPath2,
        midX,
        midY,
        midAngleDeg: seg2 > 24 ? 90 : 0,
        srcPortX: x1 + dirX * Math.min(44, seg1 * 0.55),
        srcPortY: y1o,
        dstPortX: x2 - dirX * Math.min(44, seg3 * 0.55),
        dstPortY: y2o,
        len: seg1 + seg2 + seg3
      };
    }

    // Vertical-dominant routing (e.g., top node -> lower nodes)
    // Goes vertically to elbow Y, turns 90 deg horizontally to target X, then finishes vertically into target
    const baseElbowY = y1 + dy * 0.65;
    const elbowY = total > 1 ? baseElbowY + dirY * laneOffset : baseElbowY;
    const x1o = x1 + (total > 1 ? (offsetIndex * 10) : 0);
    const x2o = x2 + (total > 1 ? (offsetIndex * 10) : 0);

    const pathD = `M ${x1o} ${y1} L ${x1o} ${elbowY} L ${x2o} ${elbowY} L ${x2o} ${y2}`;
    const pcPath1 = `M ${x1o - pcGap} ${y1} L ${x1o - pcGap} ${elbowY + pcGap * cornerSign} L ${x2o - pcGap} ${elbowY + pcGap * cornerSign} L ${x2o - pcGap} ${y2}`;
    const pcPath2 = `M ${x1o + pcGap} ${y1} L ${x1o + pcGap} ${elbowY - pcGap * cornerSign} L ${x2o + pcGap} ${elbowY - pcGap * cornerSign} L ${x2o + pcGap} ${y2}`;

    const seg1 = Math.abs(elbowY - y1);
    const seg2 = Math.abs(x2o - x1o);
    const seg3 = Math.abs(y2 - elbowY);
    const midX = seg2 > 24 ? (x1o + x2o) / 2 : x2o;
    const midY = seg2 > 24 ? elbowY : (elbowY + y2) / 2;

    return {
      pathD,
      pcPath1,
      pcPath2,
      midX,
      midY,
      midAngleDeg: seg2 > 24 ? 0 : 90,
      srcPortX: x1o,
      srcPortY: y1 + dirY * Math.min(44, seg1 * 0.55),
      dstPortX: x2o,
      dstPortY: y2 - dirY * Math.min(44, seg3 * 0.55),
      len: seg1 + seg2 + seg3
    };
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
