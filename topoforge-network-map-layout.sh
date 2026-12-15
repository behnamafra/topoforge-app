#!/usr/bin/env bash
# TopoForge 7.3.1 - Network Map: arrange the sites yourself, layout kept after refresh
#
#  What      - Drag a site by its title OR any empty part of its box (zones too); snaps to 10 px.
#            - After each move EVERY box position is stored (not only the moved one), so nothing
#              shifts after a refresh. Admin: saved on the server for everyone (+ this browser).
#              Viewer: saved in this browser on top of the shared layout.
#            - Zoom and pan of the map are remembered per browser.
#            - Sites added later go below your layout; saved boxes never move by themselves.
#            - Status in the header: "Layout saved for everyone" / "in this browser" / "NOT saved".
#            - Reset (auto arrange) asks for confirmation first.
#            - Fix: a slow server answer can no longer overwrite a move made right after opening.
#  Version   backend + frontend 7.3.1 + CHANGELOG.md entry. Frontend only; no backend change.
#
# Requires: topoforge-network-map.sh (7.3.0) applied.
# Usage:    cd ~/topoforge-app && bash topoforge-network-map-layout.sh
set -euo pipefail
cd "${1:-$(pwd)}"
NEW_VERSION="7.3.1"

[[ -f backend/server.js && -d frontend/src ]] || { echo "ERROR: run from topoforge-app root." >&2; exit 1; }
[[ -f frontend/src/components/modals/GlobalMapModal.jsx ]] \
  || { echo "ERROR: apply topoforge-network-map.sh (7.3.0) first." >&2; exit 1; }
if grep -q "topoforge_global_map_view" frontend/src/components/modals/GlobalMapModal.jsx; then echo "Already applied (map layout 7.3.1)."; exit 0; fi

BACKUP_DIR=".patch-backup-netmap-layout-$(date +%Y%m%d-%H%M%S)"
FILES=(frontend/src/components/modals/GlobalMapModal.jsx)
PATCH_FILE="$(mktemp)"
trap 'rm -f -- "$PATCH_FILE"' EXIT
cat > "$PATCH_FILE" <<'PATCH_EOF'
diff --git a/frontend/src/components/modals/GlobalMapModal.jsx b/frontend/src/components/modals/GlobalMapModal.jsx
index 4928ad8..ad41f44 100644
--- a/frontend/src/components/modals/GlobalMapModal.jsx
+++ b/frontend/src/components/modals/GlobalMapModal.jsx
@@ -25,6 +25,8 @@ const MIN_W = 240;
 const MIN_H = 120;
 const GAP = 90;
 const LOCAL_KEY = 'topoforge_global_map_layout';
+const VIEW_KEY = 'topoforge_global_map_view';
+const SNAP = 10;
 const C = {
   bg: '#141416', siteFill: '#1c1c1f', siteStroke: '#3f3f46', siteHead: '#232327', text: '#e5e5e5', quiet: '#a3a3a3',
   inter: '#22d3ee', interUnresolved: '#94a3b8', highlight: '#facc15', up: '#22c55e', down: '#ef4444', external: '#0e7490'
@@ -169,27 +171,58 @@ export default function GlobalMapModal({
   const [focusId, setFocusId] = useState(null);
   const [hover, setHover] = useState(null);
   const [selectedEdge, setSelectedEdge] = useState(null);
+  const [saveState, setSaveState] = useState('idle'); // idle | saving | saved | local | error
+  const [confirmReset, setConfirmReset] = useState(false);
   const svgRef = useRef(null);
   const wrapRef = useRef(null);
   const fittedRef = useRef(false);
+  const movedRef = useRef(false); // user moved a site before the server layout arrived
 
-  // load layout: server (shared) then browser
+  // load layout: browser copy first (instant), then the shared server copy
   useEffect(() => {
-    if (!isOpen) return;
+    if (!isOpen) return undefined;
+    let alive = true;
     fittedRef.current = false;
+    movedRef.current = false;
+    setConfirmReset(false);
     let local = {};
     try { local = JSON.parse(localStorage.getItem(LOCAL_KEY) || '{}') || {}; } catch (_) {}
     setSaved(local);
     apiFetch('/global-map-layout')
-      .then((r) => (r.ok ? r.json() : null))
-      .then((d) => { if (d && d.positions && Object.keys(d.positions).length) setSaved({ ...d.positions, ...(isAdmin ? {} : local) }); })
+      .then((r) => (r && r.ok ? r.json() : null))
+      .then((d) => {
+        if (!alive || movedRef.current || !d || !d.positions || !Object.keys(d.positions).length) return;
+        // admins see the shared layout; viewers see the shared layout with their own moves on top
+        const merged = isAdmin ? d.positions : { ...d.positions, ...local };
+        setSaved(merged);
+        if (isAdmin) { try { localStorage.setItem(LOCAL_KEY, JSON.stringify(merged)); } catch (_) {} }
+      })
       .catch(() => {});
+    return () => { alive = false; };
   }, [isOpen, isAdmin]);
 
   const positions = useMemo(() => {
-    const auto = autoLayout(graph.boxes);
     const out = {};
-    for (const id of graph.boxes.keys()) out[id] = saved[id] || auto[id];
+    const missing = new Map();
+    let bottom = -Infinity;
+    let left = Infinity;
+    for (const [id, b] of graph.boxes) {
+      const p = saved[id];
+      if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
+        out[id] = { x: p.x, y: p.y };
+        bottom = Math.max(bottom, p.y + b.h);
+        left = Math.min(left, p.x);
+      } else {
+        missing.set(id, b);
+      }
+    }
+    if (missing.size) {
+      // sites without a saved place (new sites) go below the saved layout, never on top of it
+      const auto = autoLayout(missing);
+      const dy = Number.isFinite(bottom) ? bottom + GAP : 0;
+      const dx = Number.isFinite(left) ? left : 0;
+      for (const id of missing.keys()) out[id] = { x: auto[id].x + dx, y: auto[id].y + dy };
+    }
     if (drag) out[drag.id] = { x: drag.x, y: drag.y };
     return out;
   }, [graph, saved, drag]);
@@ -221,16 +254,30 @@ export default function GlobalMapModal({
     setView({ k, x: (w - (bounds.x2 - bounds.x1) * k) / 2 - bounds.x1 * k, y: (h - (bounds.y2 - bounds.y1) * k) / 2 - bounds.y1 * k });
   }, [bounds]);
 
+  // on open: last zoom/position of this browser, otherwise fit everything
   useEffect(() => {
     if (isOpen && !fittedRef.current && graph.boxes.size) {
       fittedRef.current = true;
-      requestAnimationFrame(fit);
+      let v = null;
+      try { v = JSON.parse(localStorage.getItem(VIEW_KEY) || 'null'); } catch (_) {}
+      if (v && [v.x, v.y, v.k].every(Number.isFinite) && v.k > 0) setView({ x: v.x, y: v.y, k: v.k });
+      else requestAnimationFrame(fit);
     }
   }, [isOpen, fit, graph]);
 
+  useEffect(() => {
+    if (!isOpen || !fittedRef.current) return undefined;
+    const t = setTimeout(() => { try { localStorage.setItem(VIEW_KEY, JSON.stringify(view)); } catch (_) {} }, 300);
+    return () => clearTimeout(t);
+  }, [view, isOpen]);
+
   const persist = useCallback((next) => {
     try { localStorage.setItem(LOCAL_KEY, JSON.stringify(next)); } catch (_) {}
-    if (isAdmin) apiFetch('/global-map-layout', { method: 'PUT', body: JSON.stringify({ positions: next }) }).catch(() => {});
+    if (!isAdmin) { setSaveState('local'); return; }
+    setSaveState('saving');
+    apiFetch('/global-map-layout', { method: 'PUT', body: JSON.stringify({ positions: next }) })
+      .then((r) => setSaveState(r && r.ok ? 'saved' : 'error'))
+      .catch(() => setSaveState('error'));
   }, [isAdmin]);
 
   // ---- pan / zoom / drag
@@ -262,40 +309,49 @@ export default function GlobalMapModal({
     window.addEventListener('pointermove', move);
     window.addEventListener('pointerup', up);
   };
+  // drag a site by its title or its empty area; snaps to a 10 px grid
   const onSiteDown = (e, id) => {
     e.stopPropagation();
     if (e.button !== 0) return;
+    setSelectedEdge(null);
     const p0 = positions[id];
     const w0 = toWorld(e.clientX, e.clientY);
     let last = { id, x: p0.x, y: p0.y };
     const move = (ev) => {
       const w = toWorld(ev.clientX, ev.clientY);
-      last = { id, x: Math.round(p0.x + w.x - w0.x), y: Math.round(p0.y + w.y - w0.y) };
+      last = { id, x: Math.round((p0.x + w.x - w0.x) / SNAP) * SNAP, y: Math.round((p0.y + w.y - w0.y) / SNAP) * SNAP };
       setDrag(last);
     };
     const up = () => {
       window.removeEventListener('pointermove', move);
       window.removeEventListener('pointerup', up);
       setDrag(null);
-      if (last.x !== p0.x || last.y !== p0.y) {
-        setSaved((s) => {
-          const next = {};
-          for (const key of graph.boxes.keys()) next[key] = s[key] || positions[key];
-          next[id] = { x: last.x, y: last.y };
-          persist(next);
-          return next;
-        });
-      }
+      if (last.x === p0.x && last.y === p0.y) return;
+      movedRef.current = true;
+      // store every box (not only the moved one) so nothing shifts after a refresh
+      const next = {};
+      for (const key of graph.boxes.keys()) next[key] = { ...positions[key] };
+      next[id] = { x: last.x, y: last.y };
+      setSaved(next);
+      persist(next);
     };
     window.addEventListener('pointermove', move);
     window.addEventListener('pointerup', up);
   };
 
   const resetLayout = () => {
+    setConfirmReset(false);
     setSaved({});
-    try { localStorage.removeItem(LOCAL_KEY); } catch (_) {}
-    if (isAdmin) apiFetch('/global-map-layout', { method: 'PUT', body: JSON.stringify({ positions: {} }) }).catch(() => {});
-    fittedRef.current = false;
+    movedRef.current = true;
+    try { localStorage.removeItem(LOCAL_KEY); localStorage.removeItem(VIEW_KEY); } catch (_) {}
+    if (isAdmin) {
+      setSaveState('saving');
+      apiFetch('/global-map-layout', { method: 'PUT', body: JSON.stringify({ positions: {} }) })
+        .then((r) => setSaveState(r && r.ok ? 'saved' : 'error'))
+        .catch(() => setSaveState('error'));
+    } else {
+      setSaveState('local');
+    }
     setTimeout(fit, 0);
   };
 
@@ -381,6 +437,11 @@ export default function GlobalMapModal({
             <div className="text-sm font-semibold text-white">Network Map</div>
             <div className="text-[10.5px] text-neutral-400">
               {sites.length} sites · {graph.devices.length} devices · {interCount} inter-site link(s){unresolved ? ` (${unresolved} to an unmatched device)` : ''}
+              {saveState !== 'idle' && (
+                <span data-save-state={saveState} className={saveState === 'error' ? 'text-red-400' : saveState === 'saving' ? 'text-neutral-400' : 'text-emerald-400'}>
+                  {' · '}{saveState === 'saving' ? 'Saving layout…' : saveState === 'saved' ? 'Layout saved for everyone' : saveState === 'local' ? 'Layout saved in this browser' : 'Layout NOT saved on the server (kept in this browser)'}
+                </span>
+              )}
             </div>
           </div>
         </div>
@@ -418,7 +479,15 @@ export default function GlobalMapModal({
           <button type="button" className={`${btn} bg-[#1e1e1e] border-neutral-800 text-neutral-300 hover:text-white`} onClick={() => setView((v) => ({ ...v, k: Math.min(3, v.k * 1.2) }))} title="Zoom in"><ZoomIn className="w-3.5 h-3.5" /></button>
           <button type="button" className={`${btn} bg-[#1e1e1e] border-neutral-800 text-neutral-300 hover:text-white`} onClick={() => setView((v) => ({ ...v, k: Math.max(0.08, v.k / 1.2) }))} title="Zoom out"><ZoomOut className="w-3.5 h-3.5" /></button>
           <button type="button" className={`${btn} bg-[#1e1e1e] border-neutral-800 text-neutral-300 hover:text-white`} onClick={fit} title="Fit all sites"><Maximize2 className="w-3.5 h-3.5" /> Fit</button>
-          <button type="button" className={`${btn} bg-[#1e1e1e] border-neutral-800 text-neutral-300 hover:text-white`} onClick={resetLayout} title={isAdmin ? 'Arrange sites automatically (for everyone)' : 'Arrange sites automatically (this browser)'}><RotateCcw className="w-3.5 h-3.5" /></button>
+          {confirmReset ? (
+            <span className="flex items-center gap-1.5 px-2 py-1 rounded-lg border border-amber-500/40 bg-amber-500/10 text-[11px] text-amber-200">
+              Reset {isAdmin ? 'the shared layout' : 'your layout'}?
+              <button type="button" onClick={resetLayout} className="px-1.5 py-0.5 rounded bg-amber-500/25 hover:bg-amber-500/40 text-white">Reset</button>
+              <button type="button" onClick={() => setConfirmReset(false)} className="px-1.5 py-0.5 rounded hover:bg-neutral-800">Cancel</button>
+            </span>
+          ) : (
+            <button type="button" className={`${btn} bg-[#1e1e1e] border-neutral-800 text-neutral-300 hover:text-white`} onClick={() => setConfirmReset(true)} title={isAdmin ? 'Arrange sites automatically (for everyone)' : 'Arrange sites automatically (this browser)'}><RotateCcw className="w-3.5 h-3.5" /></button>
+          )}
           <button type="button" className={`${btn} bg-[#1e1e1e] border-neutral-800 text-neutral-300 hover:text-white`} onClick={exportSvg} title="Download as SVG"><Download className="w-3.5 h-3.5" /> SVG</button>
           <button type="button" onClick={onClose} className="ml-1 p-1.5 rounded-lg text-neutral-400 hover:text-white hover:bg-neutral-800" title="Close"><X className="w-4 h-4" /></button>
         </div>
@@ -433,7 +502,9 @@ export default function GlobalMapModal({
               const p = positions[b.id];
               return (
                 <g key={b.id} data-site={b.id}>
-                  <rect x={p.x} y={p.y} width={b.w} height={b.h} rx="14" fill={b.external ? '#0b1f26' : C.siteFill} stroke={b.external ? C.external : C.siteStroke} strokeWidth="1.5" strokeDasharray={b.external ? '6 4' : undefined} />
+                  <rect x={p.x} y={p.y} width={b.w} height={b.h} rx="14" fill={b.external ? '#0b1f26' : C.siteFill}
+                    stroke={drag && drag.id === b.id ? C.highlight : b.external ? C.external : C.siteStroke} strokeWidth={drag && drag.id === b.id ? 2.5 : 1.5}
+                    strokeDasharray={b.external ? '6 4' : undefined} onPointerDown={(e) => onSiteDown(e, b.id)} style={{ cursor: 'move' }} />
                   <g onPointerDown={(e) => onSiteDown(e, b.id)} style={{ cursor: 'move' }}>
                     <rect x={p.x} y={p.y} width={b.w} height={HEADER} rx="14" fill={b.external ? '#0e2a33' : C.siteHead} />
                     <rect x={p.x} y={p.y + HEADER - 14} width={b.w} height="14" fill={b.external ? '#0e2a33' : C.siteHead} />
@@ -446,7 +517,8 @@ export default function GlobalMapModal({
                     const hex = ZONE_COLORS[zone.color]?.hex || '#64748b';
                     return (
                       <g key={zone.id}>
-                        <rect x={p.x + rx} y={p.y + ry} width={w} height={h} rx="8" fill={hex} fillOpacity="0.07" stroke={hex} strokeOpacity="0.5" strokeDasharray={zone.borderStyle === 'solid' ? undefined : '5 4'} />
+                        <rect x={p.x + rx} y={p.y + ry} width={w} height={h} rx="8" fill={hex} fillOpacity="0.07" stroke={hex} strokeOpacity="0.5" strokeDasharray={zone.borderStyle === 'solid' ? undefined : '5 4'}
+                          onPointerDown={(e) => onSiteDown(e, b.id)} style={{ cursor: 'move' }} />
                         {showLabels && <text x={p.x + rx + 8} y={p.y + ry + 13} fontSize="9.5" fill={hex}>{zone.title}</text>}
                       </g>
                     );
@@ -572,7 +644,7 @@ export default function GlobalMapModal({
           <div className="flex items-center gap-2"><span className="inline-block w-6 h-0.5" style={{ background: C.inter }} /> link between sites (thick; its own colour if set)</div>
           <div className="flex items-center gap-2"><span className="inline-block w-6 border-t-2 border-dotted" style={{ borderColor: C.interUnresolved }} /> far end not in TopoForge</div>
           <div className="flex items-center gap-2"><span className="inline-block w-6 h-px bg-slate-500" /> link inside a site</div>
-          <div>Drag a site title to move it{isAdmin ? ' (saved for everyone)' : ''} · scroll to zoom · drag to pan</div>
+          <div>Drag a site (title or empty area) to move it{isAdmin ? ' · saved for everyone' : ' · saved in this browser'} · scroll to zoom · drag to pan</div>
         </div>
       </div>
     </div>
PATCH_EOF

echo "==> Dry run..."
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git apply --whitespace=nowarn --check "$PATCH_FILE"; MODE=git
else
  command -v patch >/dev/null 2>&1 || { echo "ERROR: install 'patch' (sudo apt install patch)." >&2; exit 1; }
  patch -p1 --dry-run --forward < "$PATCH_FILE" >/dev/null; MODE=patch
fi
echo "    OK"

mkdir -p "$BACKUP_DIR"
for f in "${FILES[@]}" backend/package.json backend/package-lock.json frontend/package.json frontend/package-lock.json CHANGELOG.md; do
  [[ -f "$f" ]] || continue
  mkdir -p "$BACKUP_DIR/$(dirname "$f")"; cp -p "$f" "$BACKUP_DIR/$f"
done
echo "==> Applying patch (backup: $BACKUP_DIR)"
if [[ $MODE == git ]]; then git apply --whitespace=nowarn "$PATCH_FILE"; else patch -p1 --forward --no-backup-if-mismatch < "$PATCH_FILE" >/dev/null; fi

echo "==> Checks"
grep -q "topoforge_global_map_view" frontend/src/components/modals/GlobalMapModal.jsx
echo "    OK"

echo "==> Version $NEW_VERSION"
NEW_VERSION="$NEW_VERSION" node - <<'NODE'
const fs = require('fs');
for (const dir of ['backend', 'frontend']) {
  for (const name of ['package.json', 'package-lock.json']) {
    const f = `${dir}/${name}`;
    if (!fs.existsSync(f)) continue;
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    const old = j.version;
    j.version = process.env.NEW_VERSION;
    if (j.packages && j.packages['']) j.packages[''].version = process.env.NEW_VERSION;
    fs.writeFileSync(f, JSON.stringify(j, null, 2) + '\n');
    if (name === 'package.json') console.log(`    ${f}: ${old} -> ${j.version}`);
  }
}
NODE

ENTRY="## $NEW_VERSION - $(date +%Y-%m-%d)

### Changed
- Network Map: sites can be dragged by any empty part of their box (snap 10 px); every box position
  is stored after a move so the layout is identical after a refresh; zoom/pan remembered per browser;
  new sites are placed below the saved layout; save status shown; reset asks for confirmation.

### Fixed
- Network Map: a late server answer could overwrite a move made right after opening the map.
"
if [[ -f CHANGELOG.md ]] && grep -q "^# Changelog" CHANGELOG.md; then
  ENTRY="$ENTRY" node -e '
    const fs = require("fs"); const s = fs.readFileSync("CHANGELOG.md", "utf8");
    fs.writeFileSync("CHANGELOG.md", s.replace(/^# Changelog\s*\n/m, (h) => h.trimEnd() + "\n\n" + process.env.ENTRY + "\n"));'
else
  printf '# Changelog\n\n%s' "$ENTRY" > CHANGELOG.md
fi
echo "    CHANGELOG.md updated"

if [[ -d frontend/node_modules ]]; then
  echo "==> Building frontend"
  if (cd frontend && npm run build >/dev/null); then
    echo "    OK"
  else
    echo "ERROR: frontend build failed (the patch IS applied). Run 'cd frontend && npm run build' to see why." >&2
    exit 1
  fi
else
  echo "    frontend/node_modules not found: run 'cd frontend && npm install && npm run build' yourself."
fi

cat <<'MSG'

Done. Next steps:

 1) Deploy the frontend (backend unchanged, no restart needed)
      sudo cp -r frontend/dist/. /var/www/topoforge/
    Hard-refresh the browser (Ctrl+Shift+R).

 2) Network Map > drag each site box where you want it (title or empty area).
    Header shows "Layout saved for everyone" (admin) or "Layout saved in this browser" (viewer).
    If it shows "NOT saved on the server": the backend is older than 7.3.0 or not restarted.

 3) Commit and push
      git add -A
      git status --short | grep -Ei "\.db$|\.db-|\.sqlite|\.env$|patch-backup|dist/|wheels/|\.venv/" || echo clean
      git commit -m "Network Map: free site layout kept after refresh (7.3.1)"
      git tag -a v7.3.1 -m "TopoForge 7.3.1"
      git pull --rebase origin main && git push origin main --follow-tags

Rollback: copy GlobalMapModal.jsx back from the backup folder and rebuild.
MSG
