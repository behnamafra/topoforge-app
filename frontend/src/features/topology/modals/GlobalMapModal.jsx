import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import {
  X, Map as MapIcon, Search, ZoomIn, ZoomOut, Maximize2, Download, RotateCcw, ArrowUpRight, Tag, Network, Activity
} from 'lucide-react';
import { NODE_SIZE, ZONE_COLORS, resolveLinkStrokeColor, resolveLinkDashArray } from '../../../constants/topology';
import { getDeviceIconInnerSvg } from '../../../components/icons/DeviceIcons';
import { apiFetch } from '../../../api/client';
import { buildParallelLinkMap, computeLinkGeometry } from '../../../utils/linkGeometry';
import { computeOrthoRoutes } from '../../../utils/orthoRouter';

/*
 * Network Map: every site on one canvas with all of its devices, the links inside each site and
 * the links between sites drawn between the real devices on both ends.
 *
 * - Each site is a box; its devices keep the arrangement they have on that site's canvas (scaled).
 * - remote_peer nodes are not drawn: their links become inter-site links to the matching device
 *   in the other site (remoteNodeId, then NetBox device id, then name). If none matches, the link
 *   ends at the other site's box (or an "external" box for sites that are not in TopoForge).
 * - Site boxes can be dragged; admins save the layout for everyone, viewers keep it in the browser.
 */

const SCALE = 0.62; // device positions inside a site box
const ICON = Math.round(NODE_SIZE * SCALE); // drawn device size
const PAD = 26;
const HEADER = 38;
const MIN_W = 240;
const MIN_H = 120;
const GAP = 90;
const LOCAL_KEY = 'topoforge_global_map_layout';
const VIEW_KEY = 'topoforge_global_map_view';
const SNAP = 10;
const C = {
  bg: '#141416', siteFill: '#1c1c1f', siteStroke: '#3f3f46', siteHead: '#232327', text: '#e5e5e5', quiet: '#a3a3a3',
  inter: '#22d3ee', interUnresolved: '#94a3b8', highlight: '#facc15', up: '#22c55e', down: '#ef4444', external: '#0e7490'
};

const lc = (s) => String(s || '').trim().toLowerCase();
const hostOf = (n) => n.netboxIp || (n.url ? String(n.url).replace(/^[a-z]+:\/\//i, '').split(/[/:]/)[0] : '');

function buildGraph(sites, nodes, links, zones) {
  const siteById = new Map(sites.map((s) => [s.id, s]));
  const devices = nodes.filter((n) => n.type !== 'remote_peer' && siteById.has(n.siteId));
  const nodeById = new Map(nodes.map((n) => [n.id, n]));

  // --- site boxes and device positions (relative to the box)
  const boxes = new Map();
  for (const s of sites) {
    const own = devices.filter((d) => d.siteId === s.id);
    const ownZones = zones.filter((z) => z.siteId === s.id);
    const xs = [...own.map((d) => d.x), ...ownZones.map((z) => z.x)];
    const ys = [...own.map((d) => d.y), ...ownZones.map((z) => z.y)];
    const xe = [...own.map((d) => d.x + NODE_SIZE), ...ownZones.map((z) => z.x + z.width)];
    const ye = [...own.map((d) => d.y + NODE_SIZE + 18), ...ownZones.map((z) => z.y + z.height)];
    const minX = xs.length ? Math.min(...xs) : 0;
    const minY = ys.length ? Math.min(...ys) : 0;
    const w = xs.length ? (Math.max(...xe) - minX) * SCALE : 0;
    const h = ys.length ? (Math.max(...ye) - minY) * SCALE : 0;
    boxes.set(s.id, {
      id: s.id, name: s.name, external: false,
      w: Math.max(MIN_W, Math.round(w + PAD * 2)),
      h: Math.max(MIN_H, Math.round(h + PAD * 2 + HEADER)),
      devices: own.map((d) => ({
        node: d,
        rx: PAD + (d.x - minX) * SCALE + ICON / 2,
        ry: HEADER + PAD + (d.y - minY) * SCALE + ICON / 2
      })),
      zones: ownZones.map((z) => ({
        zone: z,
        rx: PAD + (z.x - minX) * SCALE, ry: HEADER + PAD + (z.y - minY) * SCALE, w: z.width * SCALE, h: z.height * SCALE
      }))
    });
  }

  // --- where does a remote peer point?
  const findSite = (peer) => {
    if (peer.remoteSiteId && siteById.has(peer.remoteSiteId)) return siteById.get(peer.remoteSiteId);
    if (peer.remoteSiteSlug) {
      const s = sites.find((x) => x.netboxSiteSlug && x.netboxSiteSlug === peer.remoteSiteSlug);
      if (s) return s;
    }
    if (peer.remoteSiteName) return sites.find((x) => lc(x.name) === lc(peer.remoteSiteName)) || null;
    return null;
  };
  const findDevice = (peer, site) => {
    const r = peer.remoteNodeId && nodeById.get(peer.remoteNodeId);
    if (r && r.type !== 'remote_peer' && r.siteId !== peer.siteId) return r;
    if (peer.netboxDeviceId) {
      const byNb = devices.find((d) => d.netboxDeviceId === peer.netboxDeviceId && d.siteId !== peer.siteId);
      if (byNb) return byNb;
    }
    if (site) return devices.find((d) => d.siteId === site.id && lc(d.name) === lc(peer.name)) || null;
    return null;
  };

  const intra = [];
  const interMap = new Map();
  for (const l of links) {
    const a = nodeById.get(l.sourceId);
    const b = nodeById.get(l.targetId);
    if (!a || !b) continue;
    const aPeer = a.type === 'remote_peer';
    const bPeer = b.type === 'remote_peer';
    if (!aPeer && !bPeer) {
      if (boxes.has(a.siteId)) intra.push({ link: l, a: a.id, b: b.id, siteId: a.siteId });
      continue;
    }
    if (aPeer && bPeer) continue;
    const local = aPeer ? b : a;
    const peer = aPeer ? a : b;
    if (!boxes.has(local.siteId)) continue;
    const localPort = aPeer ? l.targetPort : l.sourcePort;
    const remotePort = aPeer ? l.sourcePort : l.targetPort;
    const site = findSite(peer);
    const remote = findDevice(peer, site);
    let toSiteId = remote ? remote.siteId : site ? site.id : null;
    if (!toSiteId) {
      const ext = (peer.remoteSiteName || 'External').trim();
      toSiteId = `external::${lc(ext)}`;
      if (!boxes.has(toSiteId)) {
        boxes.set(toSiteId, { id: toSiteId, name: ext, external: true, w: MIN_W, h: 70, devices: [], zones: [] });
      }
    }
    if (toSiteId === local.siteId) continue;
    // both sites describe the same circuit: keep one (key = the two device ends, or device + site)
    const ends = [local.id, remote ? remote.id : `site:${toSiteId}:${lc(peer.name)}`].sort();
    const key = ends.join('|');
    const prev = interMap.get(key);
    if (prev) {
      prev.both = true;
      if (!prev.remotePort && localPort) prev.remotePort = localPort;
      continue;
    }
    interMap.set(key, {
      key, link: l, from: local.id, fromSite: local.siteId, to: remote ? remote.id : null, toSite: toSiteId,
      peerName: peer.name, localPort, remotePort, resolved: !!remote, both: false
    });
  }
  return { boxes, intra, inter: [...interMap.values()], devices };
}

function autoLayout(boxes) {
  const list = [...boxes.values()].sort((a, b) => Number(a.external) - Number(b.external) || b.w * b.h - a.w * a.h);
  const area = list.reduce((s, b) => s + (b.w + GAP) * (b.h + GAP), 0);
  const rowWidth = Math.max(900, Math.sqrt(area) * 1.5);
  const pos = {};
  let x = 0;
  let y = 0;
  let rowH = 0;
  for (const b of list) {
    if (x > 0 && x + b.w > rowWidth) {
      x = 0;
      y += rowH + GAP;
      rowH = 0;
    }
    pos[b.id] = { x, y };
    x += b.w + GAP;
    rowH = Math.max(rowH, b.h);
  }
  return pos;
}

export default function GlobalMapModal({
  isOpen, sites, nodes, links, zones, pingStatuses = {}, zabbixStatuses = {}, isAdmin, onJumpToDevice, onClose, showToast
}) {
  const graph = useMemo(() => buildGraph(sites, nodes, links, zones), [sites, nodes, links, zones]);
  const [saved, setSaved] = useState({});
  const [drag, setDrag] = useState(null);
  const [view, setView] = useState({ x: 40, y: 80, k: 0.8 });
  const [query, setQuery] = useState('');
  const [showIntra, setShowIntra] = useState(true);
  const [showLabels, setShowLabels] = useState(true);
  const [showStatus, setShowStatus] = useState(true);
  const [focusId, setFocusId] = useState(null);
  const [hover, setHover] = useState(null);
  const [selectedEdge, setSelectedEdge] = useState(null);
  const [saveState, setSaveState] = useState('idle'); // idle | saving | saved | local | error
  const [confirmReset, setConfirmReset] = useState(false);
  const svgRef = useRef(null);
  const wrapRef = useRef(null);
  const fittedRef = useRef(false);
  const movedRef = useRef(false); // user moved a site before the server layout arrived

  // load layout: browser copy first (instant), then the shared server copy
  useEffect(() => {
    if (!isOpen) return undefined;
    let alive = true;
    fittedRef.current = false;
    movedRef.current = false;
    setConfirmReset(false);
    let local = {};
    try { local = JSON.parse(localStorage.getItem(LOCAL_KEY) || '{}') || {}; } catch (_) {}
    setSaved(local);
    apiFetch('/global-map-layout')
      .then((r) => (r && r.ok ? r.json() : null))
      .then((d) => {
        if (!alive || movedRef.current || !d || !d.positions || !Object.keys(d.positions).length) return;
        // admins see the shared layout; viewers see the shared layout with their own moves on top
        const merged = isAdmin ? d.positions : { ...d.positions, ...local };
        setSaved(merged);
        if (isAdmin) { try { localStorage.setItem(LOCAL_KEY, JSON.stringify(merged)); } catch (_) {} }
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [isOpen, isAdmin]);

  const positions = useMemo(() => {
    const out = {};
    const missing = new Map();
    let bottom = -Infinity;
    let left = Infinity;
    for (const [id, b] of graph.boxes) {
      const p = saved[id];
      if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
        out[id] = { x: p.x, y: p.y };
        bottom = Math.max(bottom, p.y + b.h);
        left = Math.min(left, p.x);
      } else {
        missing.set(id, b);
      }
    }
    if (missing.size) {
      // sites without a saved place (new sites) go below the saved layout, never on top of it
      const auto = autoLayout(missing);
      const dy = Number.isFinite(bottom) ? bottom + GAP : 0;
      const dx = Number.isFinite(left) ? left : 0;
      for (const id of missing.keys()) out[id] = { x: auto[id].x + dx, y: auto[id].y + dy };
    }
    if (drag) out[drag.id] = { x: drag.x, y: drag.y };
    return out;
  }, [graph, saved, drag]);

  const devicePos = useMemo(() => {
    const m = new Map();
    for (const b of graph.boxes.values()) {
      const p = positions[b.id];
      for (const d of b.devices) m.set(d.node.id, { x: p.x + d.rx, y: p.y + d.ry, siteId: b.id });
    }
    return m;
  }, [graph, positions]);

  // 9.0.2: links inside a site are drawn with the style set on them in that site (straight, curved,
  // 90°, LAG as a double line), at the map's scale; before, every one was a straight line
  const intraGeom = useMemo(() => {
    const out = new Map();
    const parallel = buildParallelLinkMap(graph.intra.map((l) => l.link));
    const half = ICON / 2;
    const bySite = new Map();
    graph.intra.forEach((l, i) => {
      if (l.link.lineStyle !== 'orthogonal') return;
      const a = devicePos.get(l.a), b = devicePos.get(l.b);
      if (!a || !b || l.a === l.b) return;
      if (!bySite.has(l.siteId)) bySite.set(l.siteId, []);
      bySite.get(l.siteId).push({ id: `i${i}`, sourceId: l.a, targetId: l.b, source: { x: a.x - half, y: a.y - half }, target: { x: b.x - half, y: b.y - half }, srcLabel: '', dstLabel: '' });
    });
    for (const [siteId, entries] of bySite) {
      const box = graph.boxes.get(siteId);
      const others = (box?.devices || []).map((d) => devicePos.get(d.node.id) && { id: d.node.id, x: devicePos.get(d.node.id).x - half, y: devicePos.get(d.node.id).y - half }).filter(Boolean);
      for (const [id, geom] of computeOrthoRoutes(entries, ICON, others)) out.set(id, geom);
    }
    graph.intra.forEach((l, i) => {
      const key = `i${i}`;
      if (out.has(key)) return;
      const a = devicePos.get(l.a), b = devicePos.get(l.b);
      if (!a || !b) return;
      out.set(key, computeLinkGeometry({
        x1: a.x, y1: a.y, x2: b.x, y2: b.y, sourceId: l.a, targetId: l.b,
        lineStyle: l.link.lineStyle === 'orthogonal' ? 'straight' : l.link.lineStyle || 'straight',
        parallelInfo: parallel[l.link.id]
      }));
    });
    return out;
  }, [graph, devicePos]);

  const bounds = useMemo(() => {
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (const b of graph.boxes.values()) {
      const p = positions[b.id];
      x1 = Math.min(x1, p.x); y1 = Math.min(y1, p.y); x2 = Math.max(x2, p.x + b.w); y2 = Math.max(y2, p.y + b.h);
    }
    return Number.isFinite(x1) ? { x1: x1 - 40, y1: y1 - 40, x2: x2 + 40, y2: y2 + 40 } : { x1: 0, y1: 0, x2: 800, y2: 600 };
  }, [graph, positions]);

  const fit = useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    const w = el.clientWidth;
    const h = el.clientHeight;
    const k = Math.min(1.4, Math.max(0.08, Math.min(w / (bounds.x2 - bounds.x1), h / (bounds.y2 - bounds.y1))));
    setView({ k, x: (w - (bounds.x2 - bounds.x1) * k) / 2 - bounds.x1 * k, y: (h - (bounds.y2 - bounds.y1) * k) / 2 - bounds.y1 * k });
  }, [bounds]);

  // on open: last zoom/position of this browser, otherwise fit everything
  useEffect(() => {
    if (isOpen && !fittedRef.current && graph.boxes.size) {
      fittedRef.current = true;
      let v = null;
      try { v = JSON.parse(localStorage.getItem(VIEW_KEY) || 'null'); } catch (_) {}
      if (v && [v.x, v.y, v.k].every(Number.isFinite) && v.k > 0) setView({ x: v.x, y: v.y, k: v.k });
      else requestAnimationFrame(fit);
    }
  }, [isOpen, fit, graph]);

  useEffect(() => {
    if (!isOpen || !fittedRef.current) return undefined;
    const t = setTimeout(() => { try { localStorage.setItem(VIEW_KEY, JSON.stringify(view)); } catch (_) {} }, 300);
    return () => clearTimeout(t);
  }, [view, isOpen]);

  const persist = useCallback((next) => {
    try { localStorage.setItem(LOCAL_KEY, JSON.stringify(next)); } catch (_) {}
    if (!isAdmin) { setSaveState('local'); return; }
    setSaveState('saving');
    apiFetch('/global-map-layout', { method: 'PUT', body: JSON.stringify({ positions: next }) })
      .then((r) => setSaveState(r && r.ok ? 'saved' : 'error'))
      .catch(() => setSaveState('error'));
  }, [isAdmin]);

  // ---- pan / zoom / drag
  const toWorld = (clientX, clientY) => {
    const r = svgRef.current.getBoundingClientRect();
    return { x: (clientX - r.left - view.x) / view.k, y: (clientY - r.top - view.y) / view.k };
  };
  const onWheel = (e) => {
    const r = svgRef.current.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const my = e.clientY - r.top;
    const k = Math.min(3, Math.max(0.08, view.k * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
    setView({ k, x: mx - ((mx - view.x) * k) / view.k, y: my - ((my - view.y) * k) / view.k });
  };
  useEffect(() => {
    const el = svgRef.current;
    if (!el || !isOpen) return undefined;
    const stop = (e) => e.preventDefault();
    el.addEventListener('wheel', stop, { passive: false });
    return () => el.removeEventListener('wheel', stop);
  }, [isOpen]);

  const onBgDown = (e) => {
    if (e.button !== 0) return;
    setSelectedEdge(null);
    const start = { cx: e.clientX, cy: e.clientY, vx: view.x, vy: view.y };
    const move = (ev) => setView((v) => ({ ...v, x: start.vx + ev.clientX - start.cx, y: start.vy + ev.clientY - start.cy }));
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  // drag a site by its title or its empty area; snaps to a 10 px grid
  const onSiteDown = (e, id) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    setSelectedEdge(null);
    const p0 = positions[id];
    const w0 = toWorld(e.clientX, e.clientY);
    let last = { id, x: p0.x, y: p0.y };
    const move = (ev) => {
      const w = toWorld(ev.clientX, ev.clientY);
      last = { id, x: Math.round((p0.x + w.x - w0.x) / SNAP) * SNAP, y: Math.round((p0.y + w.y - w0.y) / SNAP) * SNAP };
      setDrag(last);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setDrag(null);
      if (last.x === p0.x && last.y === p0.y) return;
      movedRef.current = true;
      // store every box (not only the moved one) so nothing shifts after a refresh
      const next = {};
      for (const key of graph.boxes.keys()) next[key] = { ...positions[key] };
      next[id] = { x: last.x, y: last.y };
      setSaved(next);
      persist(next);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const resetLayout = () => {
    setConfirmReset(false);
    setSaved({});
    movedRef.current = true;
    try { localStorage.removeItem(LOCAL_KEY); localStorage.removeItem(VIEW_KEY); } catch (_) {}
    if (isAdmin) {
      setSaveState('saving');
      apiFetch('/global-map-layout', { method: 'PUT', body: JSON.stringify({ positions: {} }) })
        .then((r) => setSaveState(r && r.ok ? 'saved' : 'error'))
        .catch(() => setSaveState('error'));
    } else {
      setSaveState('local');
    }
    setTimeout(fit, 0);
  };

  // ---- search
  const matches = useMemo(() => {
    const q = lc(query);
    if (!q) return [];
    return graph.devices.filter((d) => lc(d.name).includes(q) || lc(hostOf(d)).includes(q)).slice(0, 8);
  }, [query, graph]);
  const centerOn = (id) => {
    const p = devicePos.get(id);
    const el = wrapRef.current;
    if (!p || !el) return;
    const k = Math.max(view.k, 1.1);
    setView({ k, x: el.clientWidth / 2 - p.x * k, y: el.clientHeight / 2 - p.y * k });
    setFocusId(id);
  };

  // ---- links touching the focused device
  const { focusLinks, focusNodes } = useMemo(() => {
    if (!focusId) return { focusLinks: null, focusNodes: null };
    const ls = new Set();
    const ns = new Set([focusId]);
    graph.intra.forEach((l, i) => { if (l.a === focusId || l.b === focusId) { ls.add(`i${i}`); ns.add(l.a); ns.add(l.b); } });
    graph.inter.forEach((l) => { if (l.from === focusId || l.to === focusId) { ls.add(l.key); ns.add(l.from); if (l.to) ns.add(l.to); } });
    return { focusLinks: ls, focusNodes: ns };
  }, [focusId, graph]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      if (focusId || selectedEdge) { setFocusId(null); setSelectedEdge(null); } else onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, focusId, selectedEdge, onClose]);

  const anchorOf = (siteId) => {
    const p = positions[siteId];
    const b = graph.boxes.get(siteId);
    return { x: p.x + b.w / 2, y: p.y + HEADER / 2 };
  };

  // ---- export
  const exportSvg = () => {
    const src = svgRef.current;
    if (!src) return;
    const clone = src.cloneNode(true);
    const w = bounds.x2 - bounds.x1;
    const h = bounds.y2 - bounds.y1;
    clone.setAttribute('viewBox', `${bounds.x1} ${bounds.y1} ${w} ${h}`);
    clone.setAttribute('width', String(Math.round(w)));
    clone.setAttribute('height', String(Math.round(h)));
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    const world = clone.querySelector('[data-world]');
    if (world) world.removeAttribute('transform');
    const bg = clone.querySelector('[data-bg]');
    if (bg) { bg.setAttribute('x', bounds.x1); bg.setAttribute('y', bounds.y1); bg.setAttribute('width', w); bg.setAttribute('height', h); }
    const blob = new Blob([new XMLSerializer().serializeToString(clone)], { type: 'image/svg+xml' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `topoforge-network-map-${new Date().toISOString().slice(0, 10)}.svg`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    showToast?.('Network map exported as SVG');
  };

  if (!isOpen) return null;

  const interCount = graph.inter.length;
  const unresolved = graph.inter.filter((l) => !l.resolved).length;
  const dim = (key) => (focusLinks ? (focusLinks.has(key) ? 1 : 0.12) : 1);
  const btn = 'flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs border transition-colors';
  const toggle = (on) => `${btn} ${on ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-200' : 'bg-[#1e1e1e] border-neutral-800 text-neutral-400 hover:text-neutral-200'}`;

  return (
    <div className="fixed inset-0 z-[120] bg-black/70 backdrop-blur-sm flex flex-col">
      <div className="flex items-center gap-3 px-4 py-2.5 bg-[#18181b] border-b border-neutral-800">
        <div className="flex items-center gap-2 shrink-0">
          <div className="p-1.5 rounded-lg bg-cyan-500/15 text-cyan-300"><MapIcon className="w-4 h-4" /></div>
          <div>
            <div className="text-sm font-semibold text-white">Network Map</div>
            <div className="text-[10.5px] text-neutral-400">
              {sites.length} sites · {graph.devices.length} devices · {interCount} inter-site link(s){unresolved ? ` (${unresolved} to an unmatched device)` : ''}
              {saveState !== 'idle' && (
                <span data-save-state={saveState} className={saveState === 'error' ? 'text-red-400' : saveState === 'saving' ? 'text-neutral-400' : 'text-emerald-400'}>
                  {' · '}{saveState === 'saving' ? 'Saving layout…' : saveState === 'saved' ? 'Layout saved for everyone' : saveState === 'local' ? 'Layout saved in this browser' : 'Layout NOT saved on the server (kept in this browser)'}
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="relative ml-2 w-64">
          <Search className="w-3.5 h-3.5 absolute left-2.5 top-2 text-neutral-500" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && matches[0]) { centerOn(matches[0].id); setQuery(''); } }}
            placeholder="Find device (name or IP)"
            className="w-full pl-8 pr-2 py-1.5 bg-[#111113] border border-neutral-800 rounded-lg text-xs text-white focus:outline-none focus:border-cyan-500"
          />
          {matches.length > 0 && (
            <div className="absolute top-full mt-1 left-0 right-0 bg-[#1c1c1f] border border-neutral-700 rounded-lg shadow-2xl z-10 py-1">
              {matches.map((d) => (
                <button key={d.id} type="button" onClick={() => { centerOn(d.id); setQuery(''); }} className="w-full text-left px-3 py-1.5 text-xs hover:bg-neutral-800">
                  <span className="text-white">{d.name}</span>
                  <span className="text-neutral-500"> · {graph.boxes.get(d.siteId)?.name}{hostOf(d) ? ` · ${hostOf(d)}` : ''}</span>
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="flex items-center gap-1.5 ml-auto">
          <button type="button" className={toggle(showIntra)} onClick={() => setShowIntra(!showIntra)} title="Links inside each site">
            <Network className="w-3.5 h-3.5" /> Site links
          </button>
          <button type="button" className={toggle(showLabels)} onClick={() => setShowLabels(!showLabels)} title="Device names, ports and capacities">
            <Tag className="w-3.5 h-3.5" /> Labels
          </button>
          <button type="button" className={toggle(showStatus)} onClick={() => setShowStatus(!showStatus)} title="Ping and Zabbix status">
            <Activity className="w-3.5 h-3.5" /> Status
          </button>
          <span className="w-px h-6 bg-neutral-800 mx-1" />
          <button type="button" className={`${btn} bg-[#1e1e1e] border-neutral-800 text-neutral-300 hover:text-white`} onClick={() => setView((v) => ({ ...v, k: Math.min(3, v.k * 1.2) }))} title="Zoom in"><ZoomIn className="w-3.5 h-3.5" /></button>
          <button type="button" className={`${btn} bg-[#1e1e1e] border-neutral-800 text-neutral-300 hover:text-white`} onClick={() => setView((v) => ({ ...v, k: Math.max(0.08, v.k / 1.2) }))} title="Zoom out"><ZoomOut className="w-3.5 h-3.5" /></button>
          <button type="button" className={`${btn} bg-[#1e1e1e] border-neutral-800 text-neutral-300 hover:text-white`} onClick={fit} title="Fit all sites"><Maximize2 className="w-3.5 h-3.5" /> Fit</button>
          {confirmReset ? (
            <span className="flex items-center gap-1.5 px-2 py-1 rounded-lg border border-amber-500/40 bg-amber-500/10 text-[11px] text-amber-200">
              Reset {isAdmin ? 'the shared layout' : 'your layout'}?
              <button type="button" onClick={resetLayout} className="px-1.5 py-0.5 rounded bg-amber-500/25 hover:bg-amber-500/40 text-white">Reset</button>
              <button type="button" onClick={() => setConfirmReset(false)} className="px-1.5 py-0.5 rounded hover:bg-neutral-800">Cancel</button>
            </span>
          ) : (
            <button type="button" className={`${btn} bg-[#1e1e1e] border-neutral-800 text-neutral-300 hover:text-white`} onClick={() => setConfirmReset(true)} title={isAdmin ? 'Arrange sites automatically (for everyone)' : 'Arrange sites automatically (this browser)'}><RotateCcw className="w-3.5 h-3.5" /></button>
          )}
          <button type="button" className={`${btn} bg-[#1e1e1e] border-neutral-800 text-neutral-300 hover:text-white`} onClick={exportSvg} title="Download as SVG"><Download className="w-3.5 h-3.5" /> SVG</button>
          <button type="button" onClick={onClose} className="ml-1 p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-neutral-800" title="Close"><X className="w-4 h-4" /></button>
        </div>
      </div>

      <div ref={wrapRef} className="relative flex-1 overflow-hidden">
        <svg ref={svgRef} className="w-full h-full select-none" onWheel={onWheel} onPointerDown={onBgDown} style={{ background: C.bg, cursor: 'grab' }}>
          <rect data-bg="1" x="-100000" y="-100000" width="200000" height="200000" fill={C.bg} />
          <g data-world="1" transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
            {/* site boxes */}
            {[...graph.boxes.values()].map((b) => {
              const p = positions[b.id];
              return (
                <g key={b.id} data-site={b.id}>
                  <rect x={p.x} y={p.y} width={b.w} height={b.h} rx="14" fill={b.external ? '#0b1f26' : C.siteFill}
                    stroke={drag && drag.id === b.id ? C.highlight : b.external ? C.external : C.siteStroke} strokeWidth={drag && drag.id === b.id ? 2.5 : 1.5}
                    strokeDasharray={b.external ? '6 4' : undefined} onPointerDown={(e) => onSiteDown(e, b.id)} style={{ cursor: 'move' }} />
                  <g onPointerDown={(e) => onSiteDown(e, b.id)} style={{ cursor: 'move' }}>
                    <rect x={p.x} y={p.y} width={b.w} height={HEADER} rx="14" fill={b.external ? '#0e2a33' : C.siteHead} />
                    <rect x={p.x} y={p.y + HEADER - 14} width={b.w} height="14" fill={b.external ? '#0e2a33' : C.siteHead} />
                    <text x={p.x + 16} y={p.y + 24} fontSize="14" fontWeight="600" fill={C.text}>{b.name}</text>
                    <text x={p.x + b.w - 14} y={p.y + 24} fontSize="11" textAnchor="end" fill={C.quiet}>
                      {b.external ? 'not in TopoForge' : `${b.devices.length} device(s)`}
                    </text>
                  </g>
                  {b.zones.map(({ zone, rx, ry, w, h }) => {
                    const hex = ZONE_COLORS[zone.color]?.hex || '#64748b';
                    return (
                      <g key={zone.id}>
                        <rect x={p.x + rx} y={p.y + ry} width={w} height={h} rx="8" fill={hex} fillOpacity="0.07" stroke={hex} strokeOpacity="0.5" strokeDasharray={zone.borderStyle === 'solid' ? undefined : '5 4'}
                          onPointerDown={(e) => onSiteDown(e, b.id)} style={{ cursor: 'move' }} />
                        {showLabels && <text x={p.x + rx + 8} y={p.y + ry + 13} fontSize="9.5" fill={hex}>{zone.title}</text>}
                      </g>
                    );
                  })}
                  {!b.external && b.devices.length === 0 && (
                    <text x={p.x + b.w / 2} y={p.y + HEADER + 40} textAnchor="middle" fontSize="11" fill={C.quiet}>no devices</text>
                  )}
                </g>
              );
            })}

            {/* links inside sites */}
            {showIntra && graph.intra.map((l, i) => {
              const geom = intraGeom.get(`i${i}`);
              if (!geom) return null;
              const dash = resolveLinkDashArray(l.link.dashStyle) === 'none' ? undefined : resolveLinkDashArray(l.link.dashStyle);
              const stroke = resolveLinkStrokeColor(l.link);
              const lag = l.link.type === 'port-channel' && geom.pcPath1 && geom.pcPath2;
              return (
                <g key={`i${i}`} opacity={0.75 * dim(`i${i}`)} fill="none" stroke={stroke} strokeDasharray={dash} strokeLinejoin="round">
                  {lag ? (
                    <>
                      <path d={geom.pcPath1} strokeWidth="1.2" />
                      <path d={geom.pcPath2} strokeWidth="1.2" />
                    </>
                  ) : (
                    <path d={geom.pathD} strokeWidth={l.link.type === 'port-channel' ? 2.2 : 1.4} />
                  )}
                </g>
              );
            })}

            {/* links between sites */}
            {graph.inter.map((l) => {
              const a = devicePos.get(l.from);
              const b = l.to ? devicePos.get(l.to) : anchorOf(l.toSite);
              if (!a || !b) return null;
              const mx = (a.x + b.x) / 2;
              const my = (a.y + b.y) / 2;
              const dx = b.x - a.x;
              const dy = b.y - a.y;
              const len = Math.hypot(dx, dy) || 1;
              const bend = Math.min(80, len * 0.12);
              const cx = mx - (dy / len) * bend;
              const cy = my + (dx / len) * bend;
              const custom = l.link.color && l.link.color !== 'default' ? resolveLinkStrokeColor(l.link) : null;
              const color = l.resolved ? custom || C.inter : C.interUnresolved;
              const sel = selectedEdge === l.key;
              const label = [l.link.capacity, l.link.label].filter(Boolean).join(' · ');
              return (
                <g key={l.key} opacity={dim(l.key)} onPointerDown={(e) => { e.stopPropagation(); setSelectedEdge(sel ? null : l.key); }} style={{ cursor: 'pointer' }}>
                  <path d={`M${a.x},${a.y} Q${cx},${cy} ${b.x},${b.y}`} fill="none" stroke="transparent" strokeWidth="14" />
                  <path d={`M${a.x},${a.y} Q${cx},${cy} ${b.x},${b.y}`} fill="none" stroke={sel ? C.highlight : color} strokeWidth={sel ? 3.5 : 2.4}
                    strokeDasharray={l.resolved ? (resolveLinkDashArray(l.link.dashStyle) === 'none' ? undefined : resolveLinkDashArray(l.link.dashStyle)) : '2 6'} strokeLinecap="round" />
                  {showLabels && label && (
                    <g>
                      <rect x={(a.x + 2 * cx + b.x) / 4 - label.length * 3.1 - 6} y={(a.y + 2 * cy + b.y) / 4 - 9} width={label.length * 6.2 + 12} height="17" rx="8" fill="#0c0c0e" stroke={color} strokeOpacity="0.6" />
                      <text x={(a.x + 2 * cx + b.x) / 4} y={(a.y + 2 * cy + b.y) / 4 + 3.5} fontSize="10" textAnchor="middle" fill={C.text}>{label}</text>
                    </g>
                  )}
                </g>
              );
            })}

            {/* devices */}
            {[...graph.boxes.values()].flatMap((b) => b.devices.map(({ node }) => {
              const p = devicePos.get(node.id);
              const ping = showStatus ? pingStatuses[node.id] : null;
              const zbx = showStatus ? zabbixStatuses[node.id] : null;
              const alert = zbx && Number(zbx.maxPriority || 0) >= 3;
              const focused = focusId === node.id;
              const faded = focusNodes && !focusNodes.has(node.id);
              return (
                <g key={node.id} opacity={faded ? 0.3 : 1} style={{ cursor: 'pointer' }}
                  onPointerDown={(e) => { e.stopPropagation(); setFocusId(focused ? null : node.id); }}
                  onDoubleClick={() => { onJumpToDevice?.(node.siteId, node.id); onClose(); }}
                  onPointerEnter={() => setHover(node.id)} onPointerLeave={() => setHover(null)}>
                  {(focused || alert) && <circle cx={p.x} cy={p.y} r={ICON / 2 + 7} fill="none" stroke={focused ? C.highlight : '#f97316'} strokeWidth="2.5" />}
                  <svg x={p.x - ICON / 2} y={p.y - ICON / 2} width={ICON} height={ICON} viewBox="0 0 100 100" dangerouslySetInnerHTML={{ __html: getDeviceIconInnerSvg(node.type) }} />
                  {ping && <circle cx={p.x + ICON / 2 - 3} cy={p.y - ICON / 2 + 3} r="5" fill={ping.status === 'up' ? C.up : C.down} stroke={C.bg} strokeWidth="1.5" />}
                  {showLabels && <text x={p.x} y={p.y + ICON / 2 + 12} fontSize="10.5" textAnchor="middle" fill={C.text}>{node.name}</text>}
                </g>
              );
            }))}
          </g>
        </svg>

        {/* hover card */}
        {hover && (() => {
          const n = graph.devices.find((d) => d.id === hover);
          if (!n) return null;
          const ping = pingStatuses[n.id];
          const zbx = zabbixStatuses[n.id];
          return (
            <div className="absolute left-4 bottom-4 bg-[#1c1c1f]/95 border border-neutral-700 rounded-xl px-3.5 py-2.5 text-xs text-neutral-300 shadow-2xl pointer-events-none max-w-sm">
              <div className="text-white font-semibold">{n.name}</div>
              <div className="text-neutral-400">{graph.boxes.get(n.siteId)?.name} · {n.type}{hostOf(n) ? ` · ${hostOf(n)}` : ''}</div>
              {n.netboxModel && <div className="text-neutral-500">{n.netboxModel}</div>}
              {ping && <div className={ping.status === 'up' ? 'text-emerald-400' : 'text-red-400'}>Ping {ping.status}{ping.latencyMs != null ? ` · ${ping.latencyMs} ms` : ''}</div>}
              {zbx && Number(zbx.maxPriority || 0) > 0 && <div className="text-orange-300">Zabbix: {zbx.severityLabel}</div>}
              <div className="text-neutral-500 mt-1">Click: highlight its links · Double-click: open in its site</div>
            </div>
          );
        })()}

        {/* selected inter-site link */}
        {selectedEdge && (() => {
          const l = graph.inter.find((x) => x.key === selectedEdge);
          if (!l) return null;
          const from = graph.devices.find((d) => d.id === l.from);
          const to = l.to ? graph.devices.find((d) => d.id === l.to) : null;
          return (
            <div className="absolute right-4 top-4 w-80 bg-[#1c1c1f]/95 border border-neutral-700 rounded-xl p-4 text-xs text-neutral-300 shadow-2xl">
              <div className="flex items-center justify-between mb-2">
                <span className="text-white font-semibold">Inter-site link</span>
                <button type="button" onClick={() => setSelectedEdge(null)} className="text-neutral-500 hover:text-white"><X className="w-3.5 h-3.5" /></button>
              </div>
              <div><span className="text-neutral-500">From </span>{graph.boxes.get(l.fromSite)?.name} · <span className="text-white">{from?.name}</span>{l.localPort ? ` · ${l.localPort}` : ''}</div>
              <div><span className="text-neutral-500">To </span>{graph.boxes.get(l.toSite)?.name} · <span className="text-white">{to ? to.name : l.peerName}</span>{l.remotePort ? ` · ${l.remotePort}` : ''}</div>
              {(l.link.capacity || l.link.label) && <div className="mt-1">{[l.link.capacity, l.link.label].filter(Boolean).join(' · ')}</div>}
              {!l.resolved && <div className="mt-2 text-amber-300">The far end is not a device in TopoForge ({l.peerName}); the line ends at the site.</div>}
              <div className="mt-2 text-neutral-500">{l.both ? 'Both sites describe this link.' : 'Only one site describes this link.'}</div>
              <div className="flex gap-2 mt-3">
                {from && <button type="button" className="flex items-center gap-1 text-cyan-300 hover:text-cyan-200" onClick={() => { onJumpToDevice?.(from.siteId, from.id); onClose(); }}>Open {from.name} <ArrowUpRight className="w-3 h-3" /></button>}
                {to && <button type="button" className="flex items-center gap-1 text-cyan-300 hover:text-cyan-200" onClick={() => { onJumpToDevice?.(to.siteId, to.id); onClose(); }}>Open {to.name} <ArrowUpRight className="w-3 h-3" /></button>}
              </div>
            </div>
          );
        })()}

        <div className="absolute right-4 bottom-4 bg-[#1c1c1f]/90 border border-neutral-800 rounded-xl px-3 py-2 text-[10.5px] text-neutral-400 space-y-1 pointer-events-none">
          <div className="flex items-center gap-2"><span className="inline-block w-6 h-0.5" style={{ background: C.inter }} /> link between sites (thick; its own colour if set)</div>
          <div className="flex items-center gap-2"><span className="inline-block w-6 border-t-2 border-dotted" style={{ borderColor: C.interUnresolved }} /> far end not in TopoForge</div>
          <div className="flex items-center gap-2"><span className="inline-block w-6 h-px bg-slate-500" /> link inside a site</div>
          <div>Drag a site (title or empty area) to move it{isAdmin ? ' · saved for everyone' : ' · saved in this browser'} · scroll to zoom · drag to pan</div>
        </div>
      </div>
    </div>
  );
}
