import { NODE_SIZE } from '../constants/topology';

export const GRID_SIZE = 24;
const SMART_SNAP_THRESHOLD = 6;

export function snapValueToGrid(val, gridSize = GRID_SIZE) {
  return Math.round(val / gridSize) * gridSize;
}

/**
 * Computes smart object-to-object alignment snapping + visual guide lines,
 * with fallback to magnetic grid snapping when enabled.
 */
export function computeSmartSnap(
  movingBox,
  referenceBoxes,
  { snapToGrid = false, gridSize = GRID_SIZE, bypassSnap = false } = {}
) {
  if (!movingBox || bypassSnap) {
    return { dxAdjustment: 0, dyAdjustment: 0, guides: [] };
  }

  let bestDx = null;
  let bestDistX = SMART_SNAP_THRESHOLD + 1;
  let bestXGuide = null;

  let bestDy = null;
  let bestDistY = SMART_SNAP_THRESHOLD + 1;
  let bestYGuide = null;

  const mLeft = movingBox.x;
  const mCenterX = movingBox.x + movingBox.width / 2;
  const mRight = movingBox.x + movingBox.width;

  const mTop = movingBox.y;
  const mMiddleY = movingBox.y + movingBox.height / 2;
  const mBottom = movingBox.y + movingBox.height;

  const mPointsX = [mLeft, mCenterX, mRight];
  const mPointsY = [mTop, mMiddleY, mBottom];

  for (const ref of referenceBoxes) {
    const rLeft = ref.x;
    const rCenterX = ref.x + ref.width / 2;
    const rRight = ref.x + ref.width;

    const rTop = ref.y;
    const rMiddleY = ref.y + ref.height / 2;
    const rBottom = ref.y + ref.height;

    const rPointsX = [rLeft, rCenterX, rRight];
    const rPointsY = [rTop, rMiddleY, rBottom];

    // Check Vertical alignment lines (X axis)
    for (const mp of mPointsX) {
      for (const rp of rPointsX) {
        const diff = rp - mp;
        const dist = Math.abs(diff);
        if (dist <= SMART_SNAP_THRESHOLD && dist < bestDistX) {
          bestDistX = dist;
          bestDx = diff;
          bestXGuide = {
            orientation: 'vertical',
            pos: rp,
            from: Math.min(mTop, rTop) - 24,
            to: Math.max(mBottom, rBottom) + 24
          };
        }
      }
    }

    // Check Horizontal alignment lines (Y axis)
    for (const mp of mPointsY) {
      for (const rp of rPointsY) {
        const diff = rp - mp;
        const dist = Math.abs(diff);
        if (dist <= SMART_SNAP_THRESHOLD && dist < bestDistY) {
          bestDistY = dist;
          bestDy = diff;
          bestYGuide = {
            orientation: 'horizontal',
            pos: rp,
            from: Math.min(mLeft, rLeft) - 24,
            to: Math.max(mRight, rRight) + 24
          };
        }
      }
    }
  }

  let dxAdjustment = bestDx !== null ? bestDx : 0;
  let dyAdjustment = bestDy !== null ? bestDy : 0;

  // Fallback to Grid Snapping on axes that didn't snap to an object guide
  if (bestDx === null && snapToGrid) {
    dxAdjustment = snapValueToGrid(movingBox.x, gridSize) - movingBox.x;
  }
  if (bestDy === null && snapToGrid) {
    dyAdjustment = snapValueToGrid(movingBox.y, gridSize) - movingBox.y;
  }

  const guides = [];
  if (bestXGuide) {
    guides.push({
      ...bestXGuide,
      from: Math.min(movingBox.y + dyAdjustment, bestXGuide.from + 24) - 24,
      to: Math.max(movingBox.y + dyAdjustment + movingBox.height, bestXGuide.to - 24) + 24
    });
  }
  if (bestYGuide) {
    guides.push({
      ...bestYGuide,
      from: Math.min(movingBox.x + dxAdjustment, bestYGuide.from + 24) - 24,
      to: Math.max(movingBox.x + dxAdjustment + movingBox.width, bestYGuide.to - 24) + 24
    });
  }

  return { dxAdjustment, dyAdjustment, guides };
}

/**
 * Aligns or distributes a multi-selection of nodes, zones, and text annotations.
 */
export function computeAlignedUpdates(
  action,
  {
    selectedNodeIds,
    selectedZoneIds,
    selectedAnnotationIds,
    activeNodes,
    activeZones,
    activeAnnotations,
    localNodePositions,
    localZoneRects,
    localAnnotationRects
  }
) {
  const items = [];

  selectedNodeIds.forEach((id) => {
    const n = activeNodes.find((item) => item.id === id);
    if (!n) return;
    const pos = localNodePositions[id] || { x: n.x, y: n.y };
    items.push({
      kind: 'node',
      id,
      x: pos.x,
      y: pos.y,
      width: NODE_SIZE,
      height: NODE_SIZE
    });
  });

  selectedZoneIds.forEach((id) => {
    const z = activeZones.find((item) => item.id === id);
    if (!z) return;
    const r = localZoneRects[id] || { x: z.x, y: z.y, width: z.width, height: z.height };
    items.push({
      kind: 'zone',
      id,
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height
    });
  });

  selectedAnnotationIds.forEach((id) => {
    const a = activeAnnotations.find((item) => item.id === id);
    if (!a) return;
    const r = localAnnotationRects[id] || {
      x: a.x,
      y: a.y,
      width: a.width || 220,
      height: a.height || 90
    };
    items.push({
      kind: 'annotation',
      id,
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height
    });
  });

  if (items.length < 2) {
    return { nodeUpdates: {}, zoneUpdates: {}, annotationUpdates: {} };
  }

  const minX = Math.min(...items.map((it) => it.x));
  const maxX = Math.max(...items.map((it) => it.x + it.width));
  const minY = Math.min(...items.map((it) => it.y));
  const maxY = Math.max(...items.map((it) => it.y + it.height));
  const centerX = (minX + maxX) / 2;
  const middleY = (minY + maxY) / 2;

  if (action === 'left') {
    items.forEach((it) => {
      it.x = minX;
    });
  } else if (action === 'center') {
    items.forEach((it) => {
      it.x = Math.round(centerX - it.width / 2);
    });
  } else if (action === 'right') {
    items.forEach((it) => {
      it.x = maxX - it.width;
    });
  } else if (action === 'top') {
    items.forEach((it) => {
      it.y = minY;
    });
  } else if (action === 'middle') {
    items.forEach((it) => {
      it.y = Math.round(middleY - it.height / 2);
    });
  } else if (action === 'bottom') {
    items.forEach((it) => {
      it.y = maxY - it.height;
    });
  } else if (action === 'distribute-h' && items.length >= 3) {
    const sorted = [...items].sort((a, b) => a.x + a.width / 2 - (b.x + b.width / 2));
    const totalSpan = maxX - minX;
    const sumWidths = sorted.reduce((acc, it) => acc + it.width, 0);
    const gap = (totalSpan - sumWidths) / (sorted.length - 1);

    if (gap >= 8) {
      let cursorX = minX;
      sorted.forEach((it) => {
        it.x = Math.round(cursorX);
        cursorX += it.width + gap;
      });
    } else {
      const firstCenter = sorted[0].x + sorted[0].width / 2;
      const lastCenter = sorted[sorted.length - 1].x + sorted[sorted.length - 1].width / 2;
      const step = (lastCenter - firstCenter) / (sorted.length - 1);
      sorted.forEach((it, idx) => {
        const targetCenter = firstCenter + step * idx;
        it.x = Math.round(targetCenter - it.width / 2);
      });
    }
  } else if (action === 'distribute-v' && items.length >= 3) {
    const sorted = [...items].sort((a, b) => a.y + a.height / 2 - (b.y + b.height / 2));
    const totalSpan = maxY - minY;
    const sumHeights = sorted.reduce((acc, it) => acc + it.height, 0);
    const gap = (totalSpan - sumHeights) / (sorted.length - 1);

    if (gap >= 8) {
      let cursorY = minY;
      sorted.forEach((it) => {
        it.y = Math.round(cursorY);
        cursorY += it.height + gap;
      });
    } else {
      const firstCenter = sorted[0].y + sorted[0].height / 2;
      const lastCenter = sorted[sorted.length - 1].y + sorted[sorted.length - 1].height / 2;
      const step = (lastCenter - firstCenter) / (sorted.length - 1);
      sorted.forEach((it, idx) => {
        const targetCenter = firstCenter + step * idx;
        it.y = Math.round(targetCenter - it.height / 2);
      });
    }
  }

  const nodeUpdates = {};
  const zoneUpdates = {};
  const annotationUpdates = {};

  items.forEach((it) => {
    if (it.kind === 'node') {
      nodeUpdates[it.id] = { x: it.x, y: it.y };
    } else if (it.kind === 'zone') {
      zoneUpdates[it.id] = { x: it.x, y: it.y, width: it.width, height: it.height };
    } else if (it.kind === 'annotation') {
      annotationUpdates[it.id] = { x: it.x, y: it.y, width: it.width, height: it.height };
    }
  });

  return { nodeUpdates, zoneUpdates, annotationUpdates };
}
