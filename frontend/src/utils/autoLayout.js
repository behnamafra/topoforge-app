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

/**
 * Computes top-down Hierarchical (Spine-Leaf) coordinates for a set of nodes.
 * Returns a map of { [nodeId]: { x, y } } only for nodes whose coordinates changed.
 */
export function computeHierarchicalLayout(
  targetNodes,
  links,
  localNodePositions = {},
  options = {}
) {
  if (!Array.isArray(targetNodes) || targetNodes.length === 0) {
    return {};
  }

  const nodeSet = new Set(targetNodes.map((n) => n.id));
  const adjacency = new Map();
  targetNodes.forEach((n) => adjacency.set(n.id, new Set()));

  (links || []).forEach((l) => {
    if (nodeSet.has(l.sourceId) && nodeSet.has(l.targetId) && l.sourceId !== l.targetId) {
      adjacency.get(l.sourceId).add(l.targetId);
      adjacency.get(l.targetId).add(l.sourceId);
    }
  });

  // Group nodes into non-empty tiers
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

  // Assign initial horizontal order index
  const orderIndex = new Map();
  rows.forEach((rowNodes) => {
    rowNodes.forEach((n, idx) => orderIndex.set(n.id, idx));
  });

  // 2-pass Barycenter heuristic to minimize link crossings between tiers
  for (let pass = 0; pass < 2; pass++) {
    // Top-down sweep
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

    // Bottom-up sweep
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
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;
    startX = Math.max(72, snapToGrid(centerX - totalWidth / 2));
    startY = Math.max(72, snapToGrid(centerY - totalHeight / 2));
  }

  const nextPositions = {};
  rows.forEach((rowNodes, rowIdx) => {
    const rowWidth = (rowNodes.length - 1) * H_SPACING;
    const rowOffsetX = startX + (totalWidth - rowWidth) / 2;
    const y = snapToGrid(startY + rowIdx * V_SPACING);

    rowNodes.forEach((node, colIdx) => {
      const x = snapToGrid(rowOffsetX + colIdx * H_SPACING);
      const prev = localNodePositions[node.id] || { x: node.x, y: node.y };
      if (prev.x !== x || prev.y !== y) {
        nextPositions[node.id] = { x, y };
      }
    });
  });

  return nextPositions;
}
