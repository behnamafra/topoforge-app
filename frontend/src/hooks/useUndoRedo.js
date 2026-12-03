import { useState, useRef, useCallback } from 'react';
import { apiFetch } from '../api/client';

const MAX_HISTORY_PER_SITE = 50;

function cloneSiteSnapshot({
  activeSiteId,
  activeNodes,
  activeLinks,
  activeZones,
  activeAnnotations,
  localNodePositions,
  localZoneRects,
  localAnnotationRects
}) {
  if (!activeSiteId) return null;

  return {
    siteId: activeSiteId,
    nodes: activeNodes.map((n) => {
      const pos = localNodePositions[n.id] || { x: n.x, y: n.y };
      return { ...n, x: pos.x, y: pos.y };
    }),
    links: activeLinks.map((l) => ({ ...l })),
    zones: activeZones.map((z) => {
      const rect = localZoneRects[z.id] || {
        x: z.x,
        y: z.y,
        width: z.width,
        height: z.height
      };
      return { ...z, ...rect };
    }),
    annotations: activeAnnotations.map((a) => {
      const rect = localAnnotationRects[a.id] || {
        x: a.x,
        y: a.y,
        width: a.width || 220,
        height: a.height || 90
      };
      return { ...a, ...rect };
    })
  };
}

function areSnapshotsEqual(a, b) {
  if (!a || !b) return true;
  if (a.siteId !== b.siteId) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

async function syncSnapshotDiffToBackend(fromSnap, toSnap) {
  const requests = [];

  // 1. Sync Nodes
  const fromNodes = new Map(fromSnap.nodes.map((n) => [n.id, n]));
  const toNodes = new Map(toSnap.nodes.map((n) => [n.id, n]));

  fromNodes.forEach((_, id) => {
    if (!toNodes.has(id)) {
      requests.push(apiFetch(`/nodes/${id}`, { method: 'DELETE' }).catch(() => {}));
    }
  });

  const nodeCreateReqs = [];
  toNodes.forEach((nextNode, id) => {
    const prevNode = fromNodes.get(id);
    if (!prevNode) {
      nodeCreateReqs.push(
        apiFetch('/nodes', {
          method: 'POST',
          body: JSON.stringify(nextNode)
        }).catch(() => {})
      );
    } else {
      if (prevNode.x !== nextNode.x || prevNode.y !== nextNode.y) {
        requests.push(
          apiFetch(`/nodes/${id}`, {
            method: 'PUT',
            body: JSON.stringify({ x: nextNode.x, y: nextNode.y })
          }).catch(() => {})
        );
      }

      const detailsChanged =
        prevNode.name !== nextNode.name ||
        (prevNode.description || '') !== (nextNode.description || '') ||
        (prevNode.url || '') !== (nextNode.url || '') ||
        prevNode.type !== nextNode.type ||
        (prevNode.remoteSiteId || '') !== (nextNode.remoteSiteId || '') ||
        (prevNode.remoteSiteName || '') !== (nextNode.remoteSiteName || '') ||
        (prevNode.remoteSiteSlug || '') !== (nextNode.remoteSiteSlug || '') ||
        (prevNode.remoteNodeId || '') !== (nextNode.remoteNodeId || '') ||
        (prevNode.remoteDeviceType || '') !== (nextNode.remoteDeviceType || '');

      if (detailsChanged) {
        const body =
          nextNode.type === 'remote_peer'
            ? {
                name: nextNode.name,
                description: nextNode.description || '',
                url: nextNode.url || '',
                remoteSiteId: nextNode.remoteSiteId || '',
                remoteSiteName: nextNode.remoteSiteName || '',
                remoteSiteSlug: nextNode.remoteSiteSlug || '',
                remoteNodeId: nextNode.remoteNodeId || '',
                remoteDeviceType: nextNode.remoteDeviceType || 'router'
              }
            : {
                name: nextNode.name,
                description: nextNode.description || '',
                url: nextNode.url || '',
                type: nextNode.type
              };
        requests.push(
          apiFetch(`/nodes/${id}`, {
            method: 'PUT',
            body: JSON.stringify(body)
          }).catch(() => {})
        );
      }
    }
  });

  // 2. Sync Zones
  const fromZones = new Map(fromSnap.zones.map((z) => [z.id, z]));
  const toZones = new Map(toSnap.zones.map((z) => [z.id, z]));

  fromZones.forEach((_, id) => {
    if (!toZones.has(id)) {
      requests.push(apiFetch(`/zones/${id}`, { method: 'DELETE' }).catch(() => {}));
    }
  });

  toZones.forEach((nextZone, id) => {
    const prevZone = fromZones.get(id);
    if (!prevZone) {
      requests.push(
        apiFetch('/zones', {
          method: 'POST',
          body: JSON.stringify(nextZone)
        }).catch(() => {})
      );
    } else {
      if (
        prevZone.x !== nextZone.x ||
        prevZone.y !== nextZone.y ||
        prevZone.width !== nextZone.width ||
        prevZone.height !== nextZone.height
      ) {
        requests.push(
          apiFetch(`/zones/${id}`, {
            method: 'PUT',
            body: JSON.stringify({
              x: nextZone.x,
              y: nextZone.y,
              width: nextZone.width,
              height: nextZone.height
            })
          }).catch(() => {})
        );
      }
      if (
        prevZone.title !== nextZone.title ||
        prevZone.color !== nextZone.color ||
        prevZone.borderStyle !== nextZone.borderStyle
      ) {
        requests.push(
          apiFetch(`/zones/${id}`, {
            method: 'PUT',
            body: JSON.stringify({
              title: nextZone.title,
              color: nextZone.color,
              borderStyle: nextZone.borderStyle
            })
          }).catch(() => {})
        );
      }
    }
  });

  // 3. Sync Text Annotations
  const fromAnns = new Map(fromSnap.annotations.map((a) => [a.id, a]));
  const toAnns = new Map(toSnap.annotations.map((a) => [a.id, a]));

  fromAnns.forEach((_, id) => {
    if (!toAnns.has(id)) {
      requests.push(apiFetch(`/annotations/${id}`, { method: 'DELETE' }).catch(() => {}));
    }
  });

  toAnns.forEach((nextAnn, id) => {
    const prevAnn = fromAnns.get(id);
    if (!prevAnn) {
      requests.push(
        apiFetch('/annotations', {
          method: 'POST',
          body: JSON.stringify(nextAnn)
        }).catch(() => {})
      );
    } else {
      if (
        prevAnn.x !== nextAnn.x ||
        prevAnn.y !== nextAnn.y ||
        prevAnn.width !== nextAnn.width ||
        prevAnn.height !== nextAnn.height
      ) {
        requests.push(
          apiFetch(`/annotations/${id}`, {
            method: 'PUT',
            body: JSON.stringify({
              x: nextAnn.x,
              y: nextAnn.y,
              width: nextAnn.width,
              height: nextAnn.height
            })
          }).catch(() => {})
        );
      }
      if (
        (prevAnn.text || '') !== (nextAnn.text || '') ||
        prevAnn.color !== nextAnn.color ||
        prevAnn.fontSize !== nextAnn.fontSize ||
        prevAnn.borderStyle !== nextAnn.borderStyle
      ) {
        requests.push(
          apiFetch(`/annotations/${id}`, {
            method: 'PUT',
            body: JSON.stringify({
              text: nextAnn.text ?? '',
              color: nextAnn.color || 'amber',
              fontSize: Number(nextAnn.fontSize) || 13,
              borderStyle: nextAnn.borderStyle || 'solid'
            })
          }).catch(() => {})
        );
      }
    }
  });

  // Ensure recreated nodes exist before recreating links
  if (nodeCreateReqs.length > 0) {
    await Promise.all(nodeCreateReqs);
  }

  // 4. Sync Links
  const fromLinks = new Map(fromSnap.links.map((l) => [l.id, l]));
  const toLinks = new Map(toSnap.links.map((l) => [l.id, l]));

  fromLinks.forEach((_, id) => {
    if (!toLinks.has(id)) {
      requests.push(apiFetch(`/links/${id}`, { method: 'DELETE' }).catch(() => {}));
    }
  });

  toLinks.forEach((nextLink, id) => {
    const prevLink = fromLinks.get(id);
    if (!prevLink) {
      requests.push(
        apiFetch('/links', {
          method: 'POST',
          body: JSON.stringify(nextLink)
        })
          .then(() => {
            if ((nextLink.lineStyle && nextLink.lineStyle !== 'straight') || nextLink.color || (nextLink.dashStyle && nextLink.dashStyle !== 'solid')) {
              return apiFetch(`/links/${id}`, {
                method: 'PUT',
                body: JSON.stringify({
                  type: nextLink.type || 'standard',
                  sourcePort: nextLink.sourcePort || '',
                  targetPort: nextLink.targetPort || '',
                  capacity: nextLink.capacity || '',
                  label: nextLink.label || '',
                  lineStyle: nextLink.lineStyle || 'straight',
                  color: nextLink.color || '',
                  dashStyle: nextLink.dashStyle || 'solid'
                })
              });
            }
            return null;
          })
          .catch(() => {})
      );
    } else {
      const linkChanged =
        prevLink.type !== nextLink.type ||
        (prevLink.sourcePort || '') !== (nextLink.sourcePort || '') ||
        (prevLink.targetPort || '') !== (nextLink.targetPort || '') ||
        (prevLink.capacity || '') !== (nextLink.capacity || '') ||
        (prevLink.label || '') !== (nextLink.label || '') ||
        (prevLink.lineStyle || 'straight') !== (nextLink.lineStyle || 'straight') ||
        (prevLink.color || '') !== (nextLink.color || '') ||
        (prevLink.dashStyle || 'solid') !== (nextLink.dashStyle || 'solid');

      if (linkChanged) {
        requests.push(
          apiFetch(`/links/${id}`, {
            method: 'PUT',
            body: JSON.stringify({
              type: nextLink.type || 'standard',
              sourcePort: nextLink.sourcePort || '',
              targetPort: nextLink.targetPort || '',
              capacity: nextLink.capacity || '',
              label: nextLink.label || '',
              lineStyle: nextLink.lineStyle || 'straight',
              color: nextLink.color || '',
              dashStyle: nextLink.dashStyle || 'solid'
            })
          }).catch(() => {})
        );
      }
    }
  });

  if (requests.length > 0) {
    await Promise.all(requests);
  }
}

export function useUndoRedo({
  isAdmin,
  activeSiteId,
  activeNodes,
  activeLinks,
  activeZones,
  activeAnnotations,
  localNodePositions,
  localZoneRects,
  localAnnotationRects,
  setNodes,
  setLinks,
  setZones,
  setAnnotations,
  setLocalNodePositions,
  setLocalZoneRects,
  setLocalAnnotationRects,
  clearAllSelections,
  showToast
}) {
  // { [siteId]: { past: Entry[], future: Entry[] } }
  const [stacksBySite, setStacksBySite] = useState({});
  const isRestoringRef = useRef(false);

  const latestStateRef = useRef({
    activeSiteId,
    activeNodes,
    activeLinks,
    activeZones,
    activeAnnotations,
    localNodePositions,
    localZoneRects,
    localAnnotationRects
  });
  latestStateRef.current = {
    activeSiteId,
    activeNodes,
    activeLinks,
    activeZones,
    activeAnnotations,
    localNodePositions,
    localZoneRects,
    localAnnotationRects
  };

  const captureSnapshot = useCallback(() => {
    return cloneSiteSnapshot(latestStateRef.current);
  }, []);

  const pushEntry = useCallback(
    (beforeSnap, afterSnap, label = 'Change') => {
      if (!isAdmin || isRestoringRef.current) return;
      if (!beforeSnap || !afterSnap || beforeSnap.siteId !== afterSnap.siteId) return;
      if (areSnapshotsEqual(beforeSnap, afterSnap)) return;

      const sid = beforeSnap.siteId;
      setStacksBySite((prev) => {
        const current = prev[sid] || { past: [], future: [] };
        const nextPast = [...current.past, { before: beforeSnap, after: afterSnap, label }].slice(
          -MAX_HISTORY_PER_SITE
        );
        return {
          ...prev,
          [sid]: {
            past: nextPast,
            future: []
          }
        };
      });
    },
    [isAdmin]
  );

  const commitAfterMutation = useCallback(
    (beforeSnap, label = 'Change') => {
      const afterSnap = cloneSiteSnapshot(latestStateRef.current);
      pushEntry(beforeSnap, afterSnap, label);
    },
    [pushEntry]
  );

  const clearSiteHistory = useCallback((siteId) => {
    if (!siteId) return;
    setStacksBySite((prev) => {
      const next = { ...prev };
      delete next[siteId];
      return next;
    });
  }, []);

  const applySnapshotToState = useCallback(
    (targetSnap) => {
      const sid = targetSnap.siteId;

      setNodes((prev) => [
        ...prev.filter((n) => n.siteId !== sid),
        ...targetSnap.nodes.map((n) => ({ ...n }))
      ]);
      setLinks((prev) => [
        ...prev.filter((l) => l.siteId !== sid),
        ...targetSnap.links.map((l) => ({ ...l }))
      ]);
      setZones((prev) => [
        ...prev.filter((z) => z.siteId !== sid),
        ...targetSnap.zones.map((z) => ({ ...z }))
      ]);
      setAnnotations((prev) => [
        ...prev.filter((a) => a.siteId !== sid),
        ...targetSnap.annotations.map((a) => ({ ...a }))
      ]);

      setLocalNodePositions((prev) => {
        const next = { ...prev };
        targetSnap.nodes.forEach((n) => {
          next[n.id] = { x: n.x, y: n.y };
        });
        return next;
      });

      setLocalZoneRects((prev) => {
        const next = { ...prev };
        targetSnap.zones.forEach((z) => {
          next[z.id] = { x: z.x, y: z.y, width: z.width, height: z.height };
        });
        return next;
      });

      setLocalAnnotationRects((prev) => {
        const next = { ...prev };
        targetSnap.annotations.forEach((a) => {
          next[a.id] = { x: a.x, y: a.y, width: a.width || 220, height: a.height || 90 };
        });
        return next;
      });

      clearAllSelections?.();
    },
    [
      setNodes,
      setLinks,
      setZones,
      setAnnotations,
      setLocalNodePositions,
      setLocalZoneRects,
      setLocalAnnotationRects,
      clearAllSelections
    ]
  );

  const undo = useCallback(async () => {
    if (!isAdmin || !activeSiteId || isRestoringRef.current) return;
    const siteStack = stacksBySite[activeSiteId];
    if (!siteStack || siteStack.past.length === 0) return;

    const entry = siteStack.past[siteStack.past.length - 1];
    isRestoringRef.current = true;

    setStacksBySite((prev) => {
      const cur = prev[activeSiteId] || { past: [], future: [] };
      return {
        ...prev,
        [activeSiteId]: {
          past: cur.past.slice(0, -1),
          future: [entry, ...cur.future].slice(0, MAX_HISTORY_PER_SITE)
        }
      };
    });

    try {
      applySnapshotToState(entry.before);
      showToast?.(`Undo: ${entry.label}`);
      await syncSnapshotDiffToBackend(entry.after, entry.before);
    } finally {
      isRestoringRef.current = false;
    }
  }, [isAdmin, activeSiteId, stacksBySite, applySnapshotToState, showToast]);

  const redo = useCallback(async () => {
    if (!isAdmin || !activeSiteId || isRestoringRef.current) return;
    const siteStack = stacksBySite[activeSiteId];
    if (!siteStack || siteStack.future.length === 0) return;

    const [entry, ...restFuture] = siteStack.future;
    isRestoringRef.current = true;

    setStacksBySite((prev) => {
      const cur = prev[activeSiteId] || { past: [], future: [] };
      return {
        ...prev,
        [activeSiteId]: {
          past: [...cur.past, entry].slice(-MAX_HISTORY_PER_SITE),
          future: restFuture
        }
      };
    });

    try {
      applySnapshotToState(entry.after);
      showToast?.(`Redo: ${entry.label}`);
      await syncSnapshotDiffToBackend(entry.before, entry.after);
    } finally {
      isRestoringRef.current = false;
    }
  }, [isAdmin, activeSiteId, stacksBySite, applySnapshotToState, showToast]);

  const activeStack = activeSiteId ? stacksBySite[activeSiteId] : null;
  const canUndo = Boolean(isAdmin && activeStack && activeStack.past.length > 0);
  const canRedo = Boolean(isAdmin && activeStack && activeStack.future.length > 0);

  return {
    canUndo,
    canRedo,
    undo,
    redo,
    captureSnapshot,
    pushEntry,
    commitAfterMutation,
    clearSiteHistory
  };
}
