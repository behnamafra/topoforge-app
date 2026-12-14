#!/usr/bin/env bash
# TopoForge: smarter 90° (orthogonal) link routing
#  - Links leave from the node EDGE facing the peer, spread over separate ports
#  - Devices on different rows are always connected through the corridor between rows
#  - Middle segments sharing a corridor get separate, crossing-minimised tracks
#  - Links that would cut through a device take a U-shaped detour around it
#  - Remaining crossings get a small "line jump" arc
#  - Port labels slide along their link so they don't pile up
#  - PNG/SVG export uses the same routing as the canvas
#  Frontend only, no new npm dependencies (works offline).
#
# Usage:  cd ~/topoforge-app && bash topoforge-ortho-routing.sh
set -euo pipefail
cd "${1:-$(pwd)}"
[[ -f frontend/src/components/canvas/LinksLayer.jsx ]] || { echo "ERROR: run from topoforge-app root (frontend/src not found)." >&2; exit 1; }
if [[ -f frontend/src/utils/orthoRouter.js ]]; then echo "Already applied (frontend/src/utils/orthoRouter.js exists)."; exit 0; fi

BACKUP_DIR="frontend/.patch-backup-ortho-$(date +%Y%m%d-%H%M%S)"
FILES=(frontend/src/components/canvas/LinksLayer.jsx frontend/src/utils/exportDiagram.js)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
--- a/frontend/src/components/canvas/LinksLayer.jsx
+++ b/frontend/src/components/canvas/LinksLayer.jsx
@@ -1,7 +1,8 @@
 import React, { useMemo } from 'react';
 import { Pencil, Eye, Trash2 } from 'lucide-react';
-import { NODE_CENTER_OFFSET, LINK_COLORS, resolveLinkStrokeColor, resolveLinkDashArray } from '../../constants/topology';
+import { NODE_SIZE, NODE_CENTER_OFFSET, LINK_COLORS, resolveLinkStrokeColor, resolveLinkDashArray } from '../../constants/topology';
 import { buildParallelLinkMap, computeLinkGeometry } from '../../utils/linkGeometry';
+import { computeOrthoRoutes } from '../../utils/orthoRouter';
 import { parseBandwidthToMbps } from '../../utils/bandwidth';
 
 export default function LinksLayer({
@@ -31,6 +32,31 @@
   }, [nodes]);
 
   const computedLinks = useMemo(() => {
+    const posOf = (n) => localNodePositions[n.id] || { x: n.x, y: n.y };
+
+    // 90° links are routed together (edge ports, corridor tracks, obstacle detours, line jumps)
+    const orthoEntries = [];
+    links.forEach((link) => {
+      if (link.lineStyle !== 'orthogonal') return;
+      const s = nodeMap.get(link.sourceId);
+      const t = nodeMap.get(link.targetId);
+      if (!s || !t || s.id === t.id) return;
+      orthoEntries.push({
+        id: link.id,
+        sourceId: s.id,
+        targetId: t.id,
+        source: posOf(s),
+        target: posOf(t),
+        srcLabel: showPortLabels ? link.sourcePort : '',
+        dstLabel: showPortLabels ? link.targetPort : ''
+      });
+    });
+    const orthoMap = computeOrthoRoutes(
+      orthoEntries,
+      NODE_SIZE,
+      nodes.map((n) => ({ id: n.id, ...posOf(n) }))
+    );
+
     return links
       .map((link) => {
         const sourceNode = nodeMap.get(link.sourceId);
@@ -46,7 +72,7 @@
           y: targetNode.y
         };
 
-        const geom = computeLinkGeometry({
+        const geom = orthoMap.get(link.id) || computeLinkGeometry({
           x1: sourcePos.x + NODE_CENTER_OFFSET,
           y1: sourcePos.y + NODE_CENTER_OFFSET,
           x2: targetPos.x + NODE_CENTER_OFFSET,
@@ -60,7 +86,7 @@
         return { link, sourceNode, targetNode, geom };
       })
       .filter(Boolean);
-  }, [links, nodeMap, localNodePositions, parallelMap]);
+  }, [links, nodes, nodeMap, localNodePositions, parallelMap, showPortLabels]);
 
   const selectedEntry = selectedLinkId
     ? computedLinks.find((entry) => entry.link.id === selectedLinkId)
--- a/frontend/src/utils/exportDiagram.js
+++ b/frontend/src/utils/exportDiagram.js
@@ -10,6 +10,7 @@
 } from '../constants/topology';
 import { getDeviceIconInnerSvg } from '../components/icons/DeviceIcons';
 import { buildParallelLinkMap, computeLinkGeometry } from './linkGeometry';
+import { computeOrthoRoutes } from './orthoRouter';
 
 function hexToRgba(hex, alpha) {
   const clean = (hex || '#3b82f6').replace('#', '');
@@ -146,6 +147,33 @@
     maxY = Math.max(maxY, r.y + r.height + 20);
   });
 
+  // Same global 90° routing as the canvas, so exports match what the user sees
+  const posOf = (n) => localNodePositions[n.id] || { x: n.x, y: n.y };
+  const nodeById = new Map(nodes.map((n) => [n.id, n]));
+  const orthoMap = computeOrthoRoutes(
+    links
+      .filter((l) => l.lineStyle === 'orthogonal' && nodeById.has(l.sourceId) && nodeById.has(l.targetId) && l.sourceId !== l.targetId)
+      .map((l) => ({
+        id: l.id,
+        sourceId: l.sourceId,
+        targetId: l.targetId,
+        source: posOf(nodeById.get(l.sourceId)),
+        target: posOf(nodeById.get(l.targetId)),
+        srcLabel: l.sourcePort || '',
+        dstLabel: l.targetPort || ''
+      })),
+    NODE_SIZE,
+    nodes.map((n) => ({ id: n.id, ...posOf(n) }))
+  );
+  orthoMap.forEach((g) => {
+    g.points.forEach((p) => {
+      minX = Math.min(minX, p.x - 20);
+      minY = Math.min(minY, p.y - 20);
+      maxX = Math.max(maxX, p.x + 20);
+      maxY = Math.max(maxY, p.y + 20);
+    });
+  });
+
   annotations.forEach((a) => {
     const r = localAnnotationRects[a.id] || a;
     minX = Math.min(minX, r.x - 15);
@@ -200,7 +228,7 @@
       const sPos = localNodePositions[src.id] || { x: src.x, y: src.y };
       const tPos = localNodePositions[dst.id] || { x: dst.x, y: dst.y };
 
-      const geom = computeLinkGeometry({
+      const geom = orthoMap.get(link.id) || computeLinkGeometry({
         x1: sPos.x + NODE_CENTER_OFFSET,
         y1: sPos.y + NODE_CENTER_OFFSET,
         x2: tPos.x + NODE_CENTER_OFFSET,
--- /dev/null
+++ b/frontend/src/utils/orthoRouter.js
@@ -0,0 +1,518 @@
+/**
+ * Global orthogonal (90°) link router.
+ *
+ * Unlike computeLinkGeometry (one link at a time, from node centers), this routes ALL
+ * orthogonal links of a canvas together:
+ *   1. Side selection   : each link end leaves from the node side facing the peer
+ *                         (with U-shaped detours when the direct route would cut through a node)
+ *   2. Port distribution: links sharing a side get separate, crossing-minimised ports on that edge
+ *   3. Channel tracks   : middle segments sharing a corridor are spread into parallel tracks,
+ *                         ordered by a pairwise crossing count
+ *   4. Line jumps       : remaining crossings get a small hop arc on the horizontal segment
+ *
+ * Output per link is shape-compatible with computeLinkGeometry
+ * ({ pathD, pcPath1, pcPath2, midX, midY, midAngleDeg, srcPortX/Y, dstPortX/Y, len }).
+ */
+
+const TRACK_GAP = 10; // distance between parallel segments in one corridor
+const MIN_TRACK_GAP = 6;
+const STUB = 14; // minimum straight run out of a port before the first bend
+const PORT_EDGE_MARGIN = 8; // keep ports away from node corners
+const MAX_PORT_STEP = 14;
+const JUMP_R = 5;
+const PC_GAP = 3.5; // Port-Channel double line half-gap (matches linkGeometry)
+const LABEL_CLEARANCE = 30; // node name badge under the icon
+const OBSTACLE_PAD = 6;
+const U_CLEARANCE = 22; // how far a U-detour runs past the nodes
+
+const OPPOSITE = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' };
+
+const between = (v, a, b) => v > Math.min(a, b) + 0.5 && v < Math.max(a, b) - 0.5;
+
+function nodeBox(pos, size) {
+  // Icon + name badge below it
+  return {
+    x1: pos.x - OBSTACLE_PAD,
+    y1: pos.y - OBSTACLE_PAD,
+    x2: pos.x + size + OBSTACLE_PAD,
+    y2: pos.y + size + LABEL_CLEARANCE
+  };
+}
+
+function segmentHitsBox(a, b, box) {
+  if (a.x === b.x) {
+    if (a.x <= box.x1 || a.x >= box.x2) return false;
+    return Math.max(a.y, b.y) > box.y1 && Math.min(a.y, b.y) < box.y2;
+  }
+  if (a.y <= box.y1 || a.y >= box.y2) return false;
+  return Math.max(a.x, b.x) > box.x1 && Math.min(a.x, b.x) < box.x2;
+}
+
+function countHits(points, boxes, skipA, skipB) {
+  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
+  for (const p of points) {
+    if (p.x < minX) minX = p.x;
+    if (p.x > maxX) maxX = p.x;
+    if (p.y < minY) minY = p.y;
+    if (p.y > maxY) maxY = p.y;
+  }
+  let hits = 0;
+  for (const box of boxes) {
+    if (box.id === skipA || box.id === skipB) continue;
+    if (box.x2 < minX || box.x1 > maxX || box.y2 < minY || box.y1 > maxY) continue; // cheap reject
+    for (let i = 0; i < points.length - 1; i++) {
+      if (segmentHitsBox(points[i], points[i + 1], box)) hits++;
+    }
+  }
+  return hits;
+}
+
+function edgePoint(center, side, offset, size) {
+  const h = size / 2;
+  if (side === 'top') return { x: center.x + offset, y: center.y - h };
+  if (side === 'bottom') return { x: center.x + offset, y: center.y + h };
+  if (side === 'left') return { x: center.x - h, y: center.y + offset };
+  return { x: center.x + h, y: center.y + offset };
+}
+
+function dedupePoints(points) {
+  const out = [];
+  for (const p of points) {
+    const last = out[out.length - 1];
+    if (last && Math.abs(last.x - p.x) < 0.01 && Math.abs(last.y - p.y) < 0.01) continue;
+    out.push({ x: p.x, y: p.y });
+  }
+  // drop collinear middle points
+  for (let i = out.length - 2; i > 0; i--) {
+    const a = out[i - 1];
+    const b = out[i];
+    const c = out[i + 1];
+    if ((a.x === b.x && b.x === c.x) || (a.y === b.y && b.y === c.y)) out.splice(i, 1);
+  }
+  return out;
+}
+
+/** Shift an orthogonal polyline sideways by d (left of travel direction). */
+function offsetPolyline(points, d) {
+  const n = points.length;
+  const normals = [];
+  for (let i = 0; i < n - 1; i++) {
+    const dx = Math.sign(points[i + 1].x - points[i].x);
+    const dy = Math.sign(points[i + 1].y - points[i].y);
+    normals.push({ x: dy, y: -dx });
+  }
+  return points.map((p, i) => {
+    if (i === 0) return { x: p.x + normals[0].x * d, y: p.y + normals[0].y * d };
+    if (i === n - 1) return { x: p.x + normals[n - 2].x * d, y: p.y + normals[n - 2].y * d };
+    const a = normals[i - 1];
+    const b = normals[i];
+    return { x: p.x + (a.x + b.x) * d, y: p.y + (a.y + b.y) * d };
+  });
+}
+
+/** Build an SVG path; jumps[i] = list of axis coordinates where segment i hops. */
+function polylineToPath(points, jumps = {}) {
+  let d = `M ${points[0].x} ${points[0].y}`;
+  for (let i = 1; i < points.length; i++) {
+    const a = points[i - 1];
+    const b = points[i];
+    const segJumps = jumps[i - 1];
+    if (segJumps && segJumps.length && a.y === b.y) {
+      const dir = Math.sign(b.x - a.x);
+      const sorted = [...segJumps].sort((u, v) => (u - v) * dir);
+      let cursor = a.x;
+      for (const jx of sorted) {
+        if (Math.abs(jx - cursor) < JUMP_R * 2 || Math.abs(b.x - jx) < JUMP_R * 1.5) continue;
+        d += ` L ${jx - JUMP_R * dir} ${a.y} A ${JUMP_R} ${JUMP_R} 0 0 ${dir > 0 ? 1 : 0} ${jx + JUMP_R * dir} ${a.y}`;
+        cursor = jx + JUMP_R * dir;
+      }
+    }
+    d += ` L ${b.x} ${b.y}`;
+  }
+  return d;
+}
+
+function pointAlong(points, dist) {
+  let remaining = dist;
+  for (let i = 0; i < points.length - 1; i++) {
+    const a = points[i];
+    const b = points[i + 1];
+    const seg = Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
+    if (remaining <= seg || i === points.length - 2) {
+      const t = seg ? Math.min(1, remaining / seg) : 0;
+      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
+    }
+    remaining -= seg;
+  }
+  return points[points.length - 1];
+}
+
+function polylineLength(points) {
+  let len = 0;
+  for (let i = 0; i < points.length - 1; i++) {
+    len += Math.abs(points[i + 1].x - points[i].x) + Math.abs(points[i + 1].y - points[i].y);
+  }
+  return len;
+}
+
+/** Crossings caused by putting channel segment a "above" b (normalized frame, see header). */
+function stackCost(a, b) {
+  return (between(b.s, a.s, a.t) ? 1 : 0) + (between(a.t, b.s, b.t) ? 1 : 0);
+}
+
+function clusterByOverlap(items, getSpan, sameGroup) {
+  const parent = items.map((_, i) => i);
+  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
+  for (let i = 0; i < items.length; i++) {
+    for (let j = i + 1; j < items.length; j++) {
+      if (!sameGroup(items[i], items[j])) continue;
+      const [a1, a2] = getSpan(items[i]);
+      const [b1, b2] = getSpan(items[j]);
+      if (a1 < b2 + 4 && b1 < a2 + 4) parent[find(i)] = find(j);
+    }
+  }
+  const groups = new Map();
+  items.forEach((it, i) => {
+    const r = find(i);
+    if (!groups.has(r)) groups.set(r, []);
+    groups.get(r).push(it);
+  });
+  return [...groups.values()];
+}
+
+/**
+ * @param {Array<{id, sourceId, targetId, source:{x,y}, target:{x,y}, srcLabel?, dstLabel?}>} entries
+ *        source/target are node TOP-LEFT positions; labels are port names (used to de-overlap port badges)
+ * @param {number} nodeSize
+ * @param {Array<{id, x, y}>} allNodes  every node on the canvas (obstacles), top-left positions
+ * @returns {Map<string, object>} linkId -> geometry
+ */
+export function computeOrthoRoutes(entries, nodeSize, allNodes = []) {
+  const result = new Map();
+  if (!entries.length) return result;
+
+  const boxes = allNodes.map((n) => ({ id: n.id, ...nodeBox(n, nodeSize) }));
+  const half = nodeSize / 2;
+
+  // ---------- 1. side selection (+ U detours around obstacles) ----------
+  const routes = entries.map((e) => {
+    const cA = { x: e.source.x + half, y: e.source.y + half };
+    const cB = { x: e.target.x + half, y: e.target.y + half };
+    const dx = cB.x - cA.x;
+    const dy = cB.y - cA.y;
+    // Network diagrams are layered: once two devices sit on clearly different rows, route
+    // vertically between the rows even if they are far apart horizontally.
+    const rowGap = nodeSize + LABEL_CLEARANCE + STUB * 2;
+    const vertical = Math.abs(dy) >= Math.abs(dx) || Math.abs(dy) >= rowGap;
+
+    const sA = vertical ? (dy >= 0 ? 'bottom' : 'top') : dx >= 0 ? 'right' : 'left';
+    let route = { kind: 'z', vertical, sideA: sA, sideB: OPPOSITE[sA] };
+
+    const zApprox = vertical
+      ? [cA, { x: cA.x, y: (cA.y + cB.y) / 2 }, { x: cB.x, y: (cA.y + cB.y) / 2 }, cB]
+      : [cA, { x: (cA.x + cB.x) / 2, y: cA.y }, { x: (cA.x + cB.x) / 2, y: cB.y }, cB];
+
+    const zHits = countHits(zApprox, boxes, e.sourceId, e.targetId);
+    if (zHits > 0) {
+      const boxA = nodeBox(e.source, nodeSize);
+      const boxB = nodeBox(e.target, nodeSize);
+      const candidates = vertical
+        ? [
+            { side: 'right', at: Math.max(boxA.x2, boxB.x2) + U_CLEARANCE },
+            { side: 'left', at: Math.min(boxA.x1, boxB.x1) - U_CLEARANCE }
+          ]
+        : [
+            { side: 'bottom', at: Math.max(boxA.y2, boxB.y2) + U_CLEARANCE },
+            { side: 'top', at: Math.min(boxA.y1, boxB.y1) - U_CLEARANCE }
+          ];
+      let best = null;
+      for (const c of candidates) {
+        const pts =
+          c.side === 'left' || c.side === 'right'
+            ? [cA, { x: c.at, y: cA.y }, { x: c.at, y: cB.y }, cB]
+            : [cA, { x: cA.x, y: c.at }, { x: cB.x, y: c.at }, cB];
+        const hits = countHits(pts, boxes, e.sourceId, e.targetId);
+        if (!best || hits < best.hits) best = { ...c, hits };
+      }
+      if (best && best.hits < zHits) {
+        route = { kind: 'u', vertical: best.side === 'top' || best.side === 'bottom', sideA: best.side, sideB: best.side, uAt: best.at };
+      }
+    }
+    return { e, cA, cB, ...route };
+  });
+
+  // ---------- 2. port distribution per (node, side) ----------
+  const endpointGroups = new Map();
+  routes.forEach((r, idx) => {
+    [
+      { node: r.e.sourceId, side: r.sideA, self: r.cA, peer: r.cB, end: 'A' },
+      { node: r.e.targetId, side: r.sideB, self: r.cB, peer: r.cA, end: 'B' }
+    ].forEach((ep) => {
+      const key = `${ep.node}|${ep.side}`;
+      if (!endpointGroups.has(key)) endpointGroups.set(key, []);
+      endpointGroups.get(key).push({ ...ep, idx });
+    });
+  });
+  endpointGroups.forEach((eps) => {
+    const side = eps[0].side;
+    const horizontalEdge = side === 'top' || side === 'bottom';
+    // Order along the edge by where the peer is (fewer crossings right at the node)
+    eps.sort((a, b) => {
+      const pa = horizontalEdge ? a.peer.x : a.peer.y;
+      const pb = horizontalEdge ? b.peer.x : b.peer.y;
+      if (Math.abs(pa - pb) > 0.5) return pa - pb;
+      const qa = horizontalEdge ? a.peer.y : a.peer.x;
+      const qb = horizontalEdge ? b.peer.y : b.peer.x;
+      if (Math.abs(qa - qb) > 0.5) return qa - qb;
+      return String(routes[a.idx].e.id).localeCompare(String(routes[b.idx].e.id));
+    });
+    const n = eps.length;
+    const step = n > 1 ? Math.min(MAX_PORT_STEP, (nodeSize - PORT_EDGE_MARGIN * 2) / (n - 1)) : 0;
+    eps.forEach((ep, i) => {
+      const offset = (i - (n - 1) / 2) * step;
+      const p = edgePoint(ep.self, side, offset, nodeSize);
+      routes[ep.idx][ep.end === 'A' ? 'pA' : 'pB'] = p;
+      // Port labels on a crowded side are staggered along their lines so they don't pile up
+      routes[ep.idx][ep.end === 'A' ? 'labelStaggerA' : 'labelStaggerB'] = n > 1 ? i % 3 : 0;
+    });
+  });
+
+  // ---------- 3. middle segments: tracks inside shared corridors ----------
+  // Normalized frame: corridor runs along "x"; for vertical (top/bottom) Z routes x=x,
+  // for horizontal Z routes we transpose (x<->y).
+  const zRoutes = routes.filter((r) => r.kind === 'z');
+  const channelItems = [];
+  zRoutes.forEach((r) => {
+    const T = r.vertical ? (p) => p : (p) => ({ x: p.y, y: p.x });
+    const a = T(r.pA);
+    const b = T(r.pB);
+    const upperIsA = a.y <= b.y;
+    const up = upperIsA ? a : b;
+    const low = upperIsA ? b : a;
+    // Leaving a node downwards: start the corridor below the node name badge
+    const lo = up.y + (r.vertical ? LABEL_CLEARANCE + 6 : STUB);
+    const hi = low.y - STUB;
+    if (Math.abs(a.x - b.x) < 0.5) {
+      r.straight = true; // ports aligned: one straight segment
+      return;
+    }
+    channelItems.push({
+      r,
+      s: up.x,
+      t: low.x,
+      defaultY: lo <= hi ? (lo + hi) / 2 : (up.y + low.y) / 2,
+      lo,
+      hi,
+      vertical: r.vertical
+    });
+  });
+
+  clusterByOverlap(
+    channelItems,
+    (it) => [Math.min(it.s, it.t), Math.max(it.s, it.t)],
+    (a, b) => a.vertical === b.vertical && Math.abs(a.defaultY - b.defaultY) < 28
+  ).forEach((group) => {
+    group.sort((a, b) => stackCost(a, b) - stackCost(b, a) || a.s - b.s);
+    const n = group.length;
+    const roomLo = Math.max(...group.map((it) => it.lo));
+    const roomHi = Math.min(...group.map((it) => it.hi));
+    const room = roomHi - roomLo;
+    // Squeeze tracks to fit the corridor, but never below MIN_TRACK_GAP
+    const gap = n > 1 ? Math.max(MIN_TRACK_GAP, Math.min(TRACK_GAP, room > 0 ? room / (n - 1) : TRACK_GAP)) : 0;
+    const span = gap * (n - 1);
+    let center = group.reduce((acc, it) => acc + it.defaultY, 0) / n;
+    if (room >= span) center = Math.min(roomHi - span / 2, Math.max(roomLo + span / 2, center));
+    group.forEach((it, k) => {
+      it.r.track = center + (k - (n - 1) / 2) * gap;
+    });
+  });
+
+  // U detours sharing a side band get stacked outward
+  const uRoutes = routes.filter((r) => r.kind === 'u');
+  clusterByOverlap(
+    uRoutes,
+    (r) =>
+      r.sideA === 'top' || r.sideA === 'bottom'
+        ? [Math.min(r.pA.x, r.pB.x), Math.max(r.pA.x, r.pB.x)]
+        : [Math.min(r.pA.y, r.pB.y), Math.max(r.pA.y, r.pB.y)],
+    (a, b) => a.sideA === b.sideA && Math.abs(a.uAt - b.uAt) < 40
+  ).forEach((group) => {
+    const sign = group[0].sideA === 'top' || group[0].sideA === 'left' ? -1 : 1;
+    const base = sign > 0 ? Math.max(...group.map((r) => r.uAt)) : Math.min(...group.map((r) => r.uAt));
+    // shorter spans hug the nodes, longer spans go outside -> nested, no crossings
+    group
+      .sort((a, b) => {
+        const span = (r) =>
+          r.sideA === 'top' || r.sideA === 'bottom' ? Math.abs(r.pA.x - r.pB.x) : Math.abs(r.pA.y - r.pB.y);
+        return span(a) - span(b);
+      })
+      .forEach((r, k) => {
+        r.uAt = base + sign * k * TRACK_GAP;
+      });
+  });
+
+  // ---------- 4. build polylines ----------
+  routes.forEach((r) => {
+    let pts;
+    if (r.kind === 'u') {
+      pts =
+        r.sideA === 'top' || r.sideA === 'bottom'
+          ? [r.pA, { x: r.pA.x, y: r.uAt }, { x: r.pB.x, y: r.uAt }, r.pB]
+          : [r.pA, { x: r.uAt, y: r.pA.y }, { x: r.uAt, y: r.pB.y }, r.pB];
+    } else if (r.straight) {
+      pts = r.vertical ? [r.pA, { x: r.pA.x, y: r.pB.y }] : [r.pA, { x: r.pB.x, y: r.pA.y }];
+    } else if (r.vertical) {
+      pts = [r.pA, { x: r.pA.x, y: r.track }, { x: r.pB.x, y: r.track }, r.pB];
+    } else {
+      pts = [r.pA, { x: r.track, y: r.pA.y }, { x: r.track, y: r.pB.y }, r.pB];
+    }
+    r.points = dedupePoints(pts);
+  });
+
+  // ---------- 5. line jumps (hop on the horizontal segment) ----------
+  const horizontals = [];
+  const verticals = [];
+  routes.forEach((r, ri) => {
+    r.jumps = {};
+    for (let i = 0; i < r.points.length - 1; i++) {
+      const a = r.points[i];
+      const b = r.points[i + 1];
+      if (a.y === b.y) horizontals.push({ ri, i, y: a.y, x1: Math.min(a.x, b.x), x2: Math.max(a.x, b.x) });
+      else verticals.push({ ri, x: a.x, y1: Math.min(a.y, b.y), y2: Math.max(a.y, b.y) });
+    }
+  });
+  verticals.sort((a, b) => a.x - b.x);
+  const firstAtLeast = (x) => {
+    let lo = 0;
+    let hi = verticals.length;
+    while (lo < hi) {
+      const mid = (lo + hi) >> 1;
+      if (verticals[mid].x < x) lo = mid + 1;
+      else hi = mid;
+    }
+    return lo;
+  };
+  for (const h of horizontals) {
+    for (let k = firstAtLeast(h.x1 + 0.5); k < verticals.length && verticals[k].x < h.x2 - 0.5; k++) {
+      const v = verticals[k];
+      if (v.ri === h.ri) continue;
+      if (h.y <= v.y1 + JUMP_R + 1 || h.y >= v.y2 - JUMP_R - 1) continue; // not crossing / right next to a port
+      (routes[h.ri].jumps[h.i] = routes[h.ri].jumps[h.i] || []).push(v.x);
+    }
+  }
+
+  // ---------- 6. geometry objects ----------
+  routes.forEach((r) => {
+    const pts = r.points;
+    const len = polylineLength(pts);
+
+    // Label on the longest middle segment
+    let best = 0;
+    let bestLen = -1;
+    for (let i = 0; i < pts.length - 1; i++) {
+      const isEnd = pts.length > 2 && (i === 0 || i === pts.length - 2);
+      const l = Math.abs(pts[i + 1].x - pts[i].x) + Math.abs(pts[i + 1].y - pts[i].y);
+      const score = isEnd ? l * 0.6 : l;
+      if (score > bestLen) {
+        bestLen = score;
+        best = i;
+      }
+    }
+    const la = pts[best];
+    const lb = pts[best + 1];
+    const midX = (la.x + lb.x) / 2;
+    const midY = (la.y + lb.y) / 2;
+
+    r.len = len;
+    r.label = { midX, midY, angle: la.x === lb.x ? 90 : 0 };
+  });
+
+  // ---------- 7. port labels: slide along the line until they stop overlapping ----------
+  const baseDist = (side) => (side === 'bottom' ? LABEL_CLEARANCE + 14 : 18);
+  const portLabels = [];
+  routes.forEach((r) => {
+    const reversed = [...r.points].reverse();
+    [
+      { end: 'src', text: r.e.srcLabel, side: r.sideA, stagger: r.labelStaggerA, pts: r.points },
+      { end: 'dst', text: r.e.dstLabel, side: r.sideB, stagger: r.labelStaggerB, pts: reversed }
+    ].forEach((l) => {
+      const dist = Math.min(r.len * 0.45, baseDist(l.side) + (l.stagger || 0) * 15);
+      portLabels.push({
+        r,
+        ...l,
+        dist,
+        maxDist: r.len * 0.48,
+        w: String(l.text || '').length * 6.4 + 10,
+        h: 16
+      });
+    });
+  });
+  const CELL = 64;
+  const grid = new Map();
+  const overlaps = (a, b) =>
+    Math.abs(a.x - b.x) * 2 < a.w + b.w + 2 && Math.abs(a.y - b.y) * 2 < a.h + b.h + 2;
+  const forEachCell = (b, fn) => {
+    const x1 = Math.floor((b.x - b.w / 2) / CELL);
+    const x2 = Math.floor((b.x + b.w / 2) / CELL);
+    const y1 = Math.floor((b.y - b.h / 2) / CELL);
+    const y2 = Math.floor((b.y + b.h / 2) / CELL);
+    for (let cx = x1; cx <= x2; cx++) {
+      for (let cy = y1; cy <= y2; cy++) if (fn(cx * 1048576 + cy) === true) return true;
+    }
+    return false;
+  };
+  const collides = (box) =>
+    forEachCell(box, (key) => {
+      const list = grid.get(key);
+      if (list) for (const p of list) if (overlaps(p, box)) return true;
+      return false;
+    });
+  const place = (box) =>
+    forEachCell(box, (key) => {
+      const list = grid.get(key);
+      if (list) list.push(box);
+      else grid.set(key, [box]);
+    });
+  portLabels
+    .sort((a, b) => a.dist - b.dist)
+    .forEach((l) => {
+      let pos = pointAlong(l.pts, l.dist);
+      if (l.text) {
+        let d = l.dist;
+        let box = { ...pos, w: l.w, h: l.h };
+        while (collides(box) && d + 6 <= l.maxDist) {
+          d += 6;
+          pos = pointAlong(l.pts, d);
+          box = { ...pos, w: l.w, h: l.h };
+        }
+        if (collides(box)) pos = pointAlong(l.pts, l.dist); // give up gracefully
+        place({ ...pos, w: l.w, h: l.h });
+      }
+      l.r[l.end === 'src' ? 'sp' : 'dp'] = pos;
+    });
+
+  routes.forEach((r) => {
+    const pts = r.points;
+    const len = r.len;
+    const { midX, midY } = r.label;
+    const sp = r.sp;
+    const dp = r.dp;
+
+    result.set(r.e.id, {
+      points: pts,
+      pathD: polylineToPath(pts, r.jumps),
+      pcPath1: polylineToPath(offsetPolyline(pts, PC_GAP), r.jumps),
+      pcPath2: polylineToPath(offsetPolyline(pts, -PC_GAP), r.jumps),
+      midX,
+      midY,
+      midAngleDeg: r.label.angle,
+      srcPortX: sp.x,
+      srcPortY: sp.y,
+      dstPortX: dp.x,
+      dstPortY: dp.y,
+      len
+    });
+  });
+
+  return result;
+}
PATCH_EOF

echo "==> Dry run..."
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git apply --check "$PATCH_FILE"; MODE=git
else
  command -v patch >/dev/null 2>&1 || { echo "ERROR: install 'patch' (sudo apt install patch)." >&2; exit 1; }
  patch -p1 --dry-run --forward < "$PATCH_FILE" >/dev/null; MODE=patch
fi
echo "    OK"

mkdir -p "$BACKUP_DIR"
for f in "${FILES[@]}"; do cp -p "$f" "$BACKUP_DIR/"; done
echo "==> Applying patch (backup: $BACKUP_DIR)"
if [[ $MODE == git ]]; then git apply "$PATCH_FILE"; else patch -p1 --forward --no-backup-if-mismatch < "$PATCH_FILE"; fi

if [[ -d frontend/node_modules ]]; then
  echo "==> Building frontend"
  (cd frontend && npm run build)
  cat <<MSG

Done. Deploy the new build:
  sudo cp -r frontend/dist/. /var/www/topoforge/
Then hard-refresh the browser (Ctrl+Shift+R).
MSG
else
  echo "Done. frontend/node_modules not found: run 'cd frontend && npm install && npm run build', then deploy dist/."
fi

cat <<MSG

Rollback:
  git checkout -- frontend/src   (or copy back from $BACKUP_DIR)
  delete frontend/src/utils/orthoRouter.js
  rebuild + deploy as above
MSG
