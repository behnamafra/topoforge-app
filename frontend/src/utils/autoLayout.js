const GRID_UNIT = 24;
const H_SPACING = 168; // 7 * 24px
const V_SPACING = 168; // 7 * 24px
const DEFAULT_START_X = 144; // 6 * 24px
const DEFAULT_START_Y = 120; // 5 * 24px

function snapToGrid(value) {
  return Math.round(value / GRID_UNIT) * GRID_UNIT;
}

function getHierarchicalTier(node) {
  switch (node.type) {
    case 'cloud':
    case 'remote_peer':
      return 0;
    case 'firewall':
    case 'router':
      return 1;
    case 'switch_l3':
      return 2;
    case 'switch_l2':
      return 3;
    case 'fex':
      return 4;
    case 'server':
    case 'pc':
    default:
      return 5;
  }
}

function naturalCompare(a, b) {
  return (a.name || '').localeCompare(b.name || '', undefined, {
    numeric: true,
    sensitivity: 'base'
  });
}

function buildAdjacency(targetNodes, links) {
  const nodeSet = new Set(targetNodes.map((n) => n.id));
  const adjacency = new Map();
  targetNodes.forEach((n) => adjacency.set(n.id, new Set()));

  (links || []).forEach((l) => {
    if (nodeSet.has(l.sourceId) && nodeSet.has(l.targetId) && l.sourceId !== l.targetId) {
      adjacency.get(l.sourceId).add(l.targetId);
      adjacency.get(l.targetId).add(l.sourceId);
    }
  });

  return adjacency;
}

function getSelectionCenter(targetNodes, localNodePositions) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  targetNodes.forEach((n) => {
    const pos = localNodePositions[n.id] || { x: n.x, y: n.y };
    minX = Math.min(minX, pos.x);
    minY = Math.min(minY, pos.y);
    maxX = Math.max(maxX, pos.x);
    maxY = Math.max(maxY, pos.y);
  });
  return {
    centerX: (minX + maxX) / 2,
    centerY: (minY + maxY) / 2
  };
}

function filterChangedPositions(targetNodes, rawCoordsMap, localNodePositions) {
  const nextPositions = {};
  targetNodes.forEach((node) => {
    const next = rawCoordsMap[node.id];
    if (!next) return;
    const prev = localNodePositions[node.id] || { x: node.x, y: node.y };
    if (prev.x !== next.x || prev.y !== next.y) {
      nextPositions[node.id] = next;
    }
  });
  return nextPositions;
}

/**
 * 1. Top-down Hierarchical (Spine-Leaf) layout
 */
export function computeHierarchicalLayout(
  targetNodes,
  links,
  localNodePositions = {},
  options = {}
) {
  if (!Array.isArray(targetNodes) || targetNodes.length === 0) return {};

  const adjacency = buildAdjacency(targetNodes, links);

  const tierBuckets = new Map();
  targetNodes.forEach((node) => {
    const tier = getHierarchicalTier(node);
    if (!tierBuckets.has(tier)) tierBuckets.set(tier, []);
    tierBuckets.get(tier).push(node);
  });

  const sortedTiers = Array.from(tierBuckets.keys()).sort((a, b) => a - b);
  const rows = sortedTiers.map((tier) => [...tierBuckets.get(tier)].sort(naturalCompare));

  const rankOf = new Map();
  rows.forEach((rowNodes, rowIdx) => {
    rowNodes.forEach((n) => rankOf.set(n.id, rowIdx));
  });

  const orderIndex = new Map();
  rows.forEach((rowNodes) => {
    rowNodes.forEach((n, idx) => orderIndex.set(n.id, idx));
  });

  for (let pass = 0; pass < 2; pass++) {
    for (let r = 1; r < rows.length; r++) {
      const scored = rows[r].map((node, currentIdx) => {
        const neighbors = Array.from(adjacency.get(node.id) || []).filter(
          (nbrId) => rankOf.get(nbrId) < r
        );
        if (neighbors.length === 0) {
          return { node, score: Number.POSITIVE_INFINITY, currentIdx };
        }
        const avg =
          neighbors.reduce((sum, nbrId) => sum + (orderIndex.get(nbrId) ?? 0), 0) /
          neighbors.length;
        return { node, score: avg, currentIdx };
      });

      scored.sort((a, b) => {
        if (a.score !== b.score) return a.score - b.score;
        return naturalCompare(a.node, b.node);
      });

      rows[r] = scored.map((item, idx) => {
        orderIndex.set(item.node.id, idx);
        return item.node;
      });
    }

    for (let r = rows.length - 2; r >= 0; r--) {
      const scored = rows[r].map((node, currentIdx) => {
        const neighbors = Array.from(adjacency.get(node.id) || []).filter(
          (nbrId) => rankOf.get(nbrId) > r
        );
        if (neighbors.length === 0) {
          return { node, score: orderIndex.get(node.id) ?? currentIdx, currentIdx };
        }
        const avg =
          neighbors.reduce((sum, nbrId) => sum + (orderIndex.get(nbrId) ?? 0), 0) /
          neighbors.length;
        return { node, score: avg, currentIdx };
      });

      scored.sort((a, b) => {
        if (a.score !== b.score) return a.score - b.score;
        return naturalCompare(a.node, b.node);
      });

      rows[r] = scored.map((item, idx) => {
        orderIndex.set(item.node.id, idx);
        return item.node;
      });
    }
  }

  const maxCols = Math.max(...rows.map((r) => r.length), 1);
  const totalWidth = (maxCols - 1) * H_SPACING;
  const totalHeight = (rows.length - 1) * V_SPACING;

  let startX = DEFAULT_START_X;
  let startY = DEFAULT_START_Y;

  if (options.anchorToSelection && targetNodes.length > 0) {
    const { centerX, centerY } = getSelectionCenter(targetNodes, localNodePositions);
    startX = Math.max(72, snapToGrid(centerX - totalWidth / 2));
    startY = Math.max(72, snapToGrid(centerY - totalHeight / 2));
  }

  const rawCoords = {};
  rows.forEach((rowNodes, rowIdx) => {
    const rowWidth = (rowNodes.length - 1) * H_SPACING;
    const rowOffsetX = startX + (totalWidth - rowWidth) / 2;
    const y = snapToGrid(startY + rowIdx * V_SPACING);

    rowNodes.forEach((node, colIdx) => {
      const x = snapToGrid(rowOffsetX + colIdx * H_SPACING);
      rawCoords[node.id] = { x, y };
    });
  });

  return filterChangedPositions(targetNodes, rawCoords, localNodePositions);
}

/**
 * 2. Circular / Elliptical Ring (WAN) layout ordering connected peers adjacently
 */
export function computeRingLayout(
  targetNodes,
  links,
  localNodePositions = {},
  options = {}
) {
  if (!Array.isArray(targetNodes) || targetNodes.length === 0) return {};

  const sortedNodes = [...targetNodes].sort(naturalCompare);
  const nodeById = new Map(sortedNodes.map((n) => [n.id, n]));
  const adjacency = buildAdjacency(sortedNodes, links);

  // Order nodes along connected paths/cycles so ring links stay around the perimeter
  const visited = new Set();
  const ordered = [];

  while (ordered.length < sortedNodes.length) {
    const unvisited = sortedNodes.filter((n) => !visited.has(n.id));
    unvisited.sort((a, b) => {
      const degA = adjacency.get(a.id)?.size || 0;
      const degB = adjacency.get(b.id)?.size || 0;
      const rankA = degA === 0 ? 999 : degA;
      const rankB = degB === 0 ? 999 : degB;
      if (rankA !== rankB) return rankA - rankB;
      return naturalCompare(a, b);
    });

    let current = unvisited[0];
    while (current) {
      visited.add(current.id);
      ordered.push(current);

      const nextCandidates = Array.from(adjacency.get(current.id) || [])
        .filter((id) => !visited.has(id))
        .map((id) => nodeById.get(id))
        .filter(Boolean);

      if (nextCandidates.length === 0) break;

      nextCandidates.sort((a, b) => {
        const remA = Array.from(adjacency.get(a.id) || []).filter((id) => !visited.has(id)).length;
        const remB = Array.from(adjacency.get(b.id) || []).filter((id) => !visited.has(id)).length;
        if (remA !== remB) return remA - remB;
        return naturalCompare(a, b);
      });

      current = nextCandidates[0];
    }
  }

  const count = ordered.length;
  const rawCoords = {};

  if (count === 1) {
    rawCoords[ordered[0].id] = { x: DEFAULT_START_X, y: DEFAULT_START_Y };
    return filterChangedPositions(targetNodes, rawCoords, localNodePositions);
  }

  const minArc = 168;
  const circumference = Math.max(count * minArc, 540);
  const baseRadius = circumference / (2 * Math.PI);
  const radiusX = Math.max(192, Math.round(baseRadius * 1.24));
  const radiusY = Math.max(156, Math.round(baseRadius * 0.92));

  let centerX = DEFAULT_START_X + radiusX;
  let centerY = DEFAULT_START_Y + radiusY;

  if (options.anchorToSelection) {
    const sel = getSelectionCenter(targetNodes, localNodePositions);
    centerX = Math.max(72 + radiusX, sel.centerX);
    centerY = Math.max(72 + radiusY, sel.centerY);
  }

  ordered.forEach((node, idx) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * idx) / count;
    rawCoords[node.id] = {
      x: snapToGrid(centerX + radiusX * Math.cos(angle)),
      y: snapToGrid(centerY + radiusY * Math.sin(angle))
    };
  });

  return filterChangedPositions(targetNodes, rawCoords, localNodePositions);
}

/**
 * 3. Deterministic Force-Directed (Fruchterman-Reingold) layout for complex mesh topologies
 */
export function computeForceDirectedLayout(
  targetNodes,
  links,
  localNodePositions = {},
  options = {}
) {
  if (!Array.isArray(targetNodes) || targetNodes.length === 0) return {};

  const sortedNodes = [...targetNodes].sort(naturalCompare);
  const count = sortedNodes.length;

  if (count === 1) {
    return filterChangedPositions(
      targetNodes,
      { [sortedNodes[0].id]: { x: DEFAULT_START_X, y: DEFAULT_START_Y } },
      localNodePositions
    );
  }

  const nodeIndex = new Map(sortedNodes.map((n, idx) => [n.id, idx]));
  const edges = [];
  const edgeKeys = new Set();

  (links || []).forEach((l) => {
    const u = nodeIndex.get(l.sourceId);
    const v = nodeIndex.get(l.targetId);
    if (u !== undefined && v !== undefined && u !== v) {
      const key = u < v ? `${u}:${v}` : `${v}:${u}`;
      if (!edgeKeys.has(key)) {
        edgeKeys.add(key);
        edges.push([u, v]);
      }
    }
  });

  // Deterministic golden-angle spiral initialization
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const pos = sortedNodes.map((_, idx) => {
    const r = 90 * Math.sqrt(idx + 1);
    const theta = idx * goldenAngle;
    return {
      x: r * Math.cos(theta),
      y: r * Math.sin(theta)
    };
  });

  const k = 192; // Ideal link distance (8 * 24px)
  const kSq = k * k;
  const iterations = 220;
  const initialTemp = k * 1.6;

  for (let iter = 0; iter < iterations; iter++) {
    const disp = pos.map(() => ({ x: 0, y: 0 }));

    // Pairwise repulsion
    for (let i = 0; i < count; i++) {
      for (let j = i + 1; j < count; j++) {
        let dx = pos[i].x - pos[j].x;
        let dy = pos[i].y - pos[j].y;
        let dist = Math.hypot(dx, dy);
        if (dist < 1) {
          dx = 1;
          dy = 0;
          dist = 1;
        }
        const repForce = kSq / dist;
        const fx = (dx / dist) * repForce;
        const fy = (dy / dist) * repForce;
        disp[i].x += fx;
        disp[i].y += fy;
        disp[j].x -= fx;
        disp[j].y -= fy;
      }
    }

    // Spring attraction along edges
    edges.forEach(([u, v]) => {
      const dx = pos[u].x - pos[v].x;
      const dy = pos[u].y - pos[v].y;
      const dist = Math.max(Math.hypot(dx, dy), 1);
      const attForce = (dist * dist) / k;
      const fx = (dx / dist) * attForce;
      const fy = (dy / dist) * attForce;
      disp[u].x -= fx;
      disp[u].y -= fy;
      disp[v].x += fx;
      disp[v].y += fy;
    });

    // Gentle gravity toward center so disconnected components stay cohesive
    for (let i = 0; i < count; i++) {
      disp[i].x -= pos[i].x * 0.045;
      disp[i].y -= pos[i].y * 0.045;
    }

    const temp = initialTemp * Math.pow(1 - iter / iterations, 1.35) + 1.5;
    for (let i = 0; i < count; i++) {
      const dispLen = Math.hypot(disp[i].x, disp[i].y);
      if (dispLen > 0) {
        const step = Math.min(dispLen, temp);
        pos[i].x += (disp[i].x / dispLen) * step;
        pos[i].y += (disp[i].y / dispLen) * step;
      }
    }
  }

  // Normalize bounding box
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  pos.forEach((p) => {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  });

  let offsetX = DEFAULT_START_X - minX;
  let offsetY = DEFAULT_START_Y - minY;

  if (options.anchorToSelection) {
    const sel = getSelectionCenter(targetNodes, localNodePositions);
    const graphW = maxX - minX;
    const graphH = maxY - minY;
    offsetX = Math.max(72, snapToGrid(sel.centerX - graphW / 2)) - minX;
    offsetY = Math.max(72, snapToGrid(sel.centerY - graphH / 2)) - minY;
  }

  // Snap to grid and prevent identical cell overlap
  const occupied = new Set();
  const rawCoords = {};

  sortedNodes.forEach((node, idx) => {
    let x = snapToGrid(pos[idx].x + offsetX);
    let y = snapToGrid(pos[idx].y + offsetY);

    while (occupied.has(`${x},${y}`)) {
      x += GRID_UNIT * 4;
    }
    occupied.add(`${x},${y}`);
    rawCoords[node.id] = { x, y };
  });

  return filterChangedPositions(targetNodes, rawCoords, localNodePositions);
}

/**
 * Unified auto-layout dispatcher
 */
export function computeAutoLayout(
  algorithm,
  targetNodes,
  links,
  localNodePositions = {},
  options = {}
) {
  switch (algorithm) {
    case 'ring':
      return computeRingLayout(targetNodes, links, localNodePositions, options);
    case 'force':
      return computeForceDirectedLayout(targetNodes, links, localNodePositions, options);
    case 'hierarchical':
    default:
      return computeHierarchicalLayout(targetNodes, links, localNodePositions, options);
  }
}
