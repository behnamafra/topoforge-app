import { useEffect } from 'react';
import { NODE_SIZE, NODE_CENTER_OFFSET, MIN_ZONE_WIDTH, MIN_ZONE_HEIGHT, MIN_ANNOTATION_WIDTH, MIN_ANNOTATION_HEIGHT, ZOOM_MIN, ZOOM_MAX, ZOOM_STEP } from '../../../constants/topology';
import { GRID_SIZE, computeSmartSnap, snapValueToGrid } from '../../../utils/alignment';

export function useCanvasInteractions({ activeAnnotations, activeNodes, activeZones, canvasWrapperRef, clearAllSelections, connectingState, currentUser, dragState, getScaledCoordinates, initialPanOffsetRef, isAdmin, isPanning, isSpacePressed, layerVisibility, loading, localAnnotationRects, localNodePositions, localZoneRects, mode, openCreateRemotePeerModal, panOffset, panStartRef, pendingDragSnapshotRef, pendingResizeSnapshotRef, resizingAnnotationState, resizingZoneState, runWithUndo, selectedAnnotationIds, selectedNodeIds, selectedZoneIds, selectionBox, setAlignmentGuides, setConnectingState, setDragState, setEditingAnnotation, setEditingNode, setIsPanning, setLocalAnnotationRects, setLocalNodePositions, setLocalZoneRects, setMousePos, setPanOffset, setResizingAnnotationState, setResizingZoneState, setSelectedAnnotationIds, setSelectedLinkId, setSelectedNodeIds, setSelectedZoneIds, setSelectionBox, setZoomScale, sites, snapToGrid, topology, undoRedo }) {
  // --- Drag & Drop (Sidebar -> Canvas) ---
  const handleDragStart = (e, itemType) => {
    if (!isAdmin) return e.preventDefault();
    e.dataTransfer.setData('itemType', itemType);
    e.dataTransfer.effectAllowed = 'copy';
  };

  const handleDragOver = (e) => {
    if (!isAdmin) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleDrop = (e) => {
    if (!isAdmin) return;
    e.preventDefault();
    const itemType = e.dataTransfer.getData('itemType');
    if (!itemType) return;

    const rawDrop = getScaledCoordinates(e.clientX, e.clientY);
    const x = snapToGrid && !e.altKey ? snapValueToGrid(rawDrop.x, GRID_SIZE) : rawDrop.x;
    const y = snapToGrid && !e.altKey ? snapValueToGrid(rawDrop.y, GRID_SIZE) : rawDrop.y;
    if (itemType === 'zone_box') {
      runWithUndo('Add Zone', () => topology.addZone(x - 140, y - 95)).then((z) => {
        if (z) {
          setSelectedZoneIds([z.id]);
          setSelectedNodeIds([]);
          setSelectedLinkId(null);
        }
      });
    } else if (itemType === 'text_note') {
      runWithUndo('Add Text Note', () => topology.addAnnotation(x - 110, y - 45)).then((ann) => {
        if (ann) {
          setSelectedAnnotationIds([ann.id]);
          setSelectedNodeIds([]);
          setSelectedZoneIds([]);
          setSelectedLinkId(null);
          setEditingAnnotation({ ...ann });
        }
      });
    } else if (itemType === 'remote_peer') {
      openCreateRemotePeerModal(x - NODE_CENTER_OFFSET, y - NODE_CENTER_OFFSET);
    } else {
      const typeCount = activeNodes.filter((n) => n.type === itemType).length + 1;
      const labelPrefix =
        itemType === 'fex' ? 'FEX' : itemType.charAt(0).toUpperCase() + itemType.slice(1);
      setEditingNode({
        isNew: true,
        type: itemType,
        name: `${labelPrefix}-${typeCount}`,
        description: '',
        url: '',
        x: x - NODE_CENTER_OFFSET,
        y: y - NODE_CENTER_OFFSET
      });
    }
  };

  // --- Pointer / Drag / Resize / Marquee Handlers ---
  const beginGroupDrag = (clientX, clientY, targetNodeIds, targetZoneIds, targetAnnotationIds = []) => {
    pendingDragSnapshotRef.current = undoRedo.captureSnapshot();
    const startCanvasPos = getScaledCoordinates(clientX, clientY);
    const initialNodes = {};
    targetNodeIds.forEach((id) => {
      const node = activeNodes.find((n) => n.id === id);
      if (node) {
        const pos = localNodePositions[id] || { x: node.x, y: node.y };
        initialNodes[id] = { x: pos.x, y: pos.y };
      }
    });

    const initialZones = {};
    targetZoneIds.forEach((id) => {
      const zone = activeZones.find((z) => z.id === id);
      if (zone) {
        const rect = localZoneRects[id] || {
          x: zone.x,
          y: zone.y,
          width: zone.width,
          height: zone.height
        };
        initialZones[id] = { ...rect };
      }
    });

    const initialAnnotations = {};
    targetAnnotationIds.forEach((id) => {
      const ann = activeAnnotations.find((a) => a.id === id);
      if (ann) {
        const rect = localAnnotationRects[id] || {
          x: ann.x,
          y: ann.y,
          width: ann.width || 220,
          height: ann.height || 90
        };
        initialAnnotations[id] = { ...rect };
      }
    });

    setDragState({ startCanvasPos, initialNodes, initialZones, initialAnnotations });
  };

  const handleCanvasPointerDown = (e) => {
    if (!isAdmin || e.button === 1 || isSpacePressed || mode === 'pan') {
      setIsPanning(true);
      panStartRef.current = { x: e.clientX, y: e.clientY };
      initialPanOffsetRef.current = { ...panOffset };
      if (!isAdmin) clearAllSelections();
      try {
        canvasWrapperRef.current?.setPointerCapture(e.pointerId);
      } catch (_) {}
      return;
    }

    if (e.button === 0 && mode === 'select') {
      const scaledPos = getScaledCoordinates(e.clientX, e.clientY);
      setSelectionBox({
        startX: scaledPos.x,
        startY: scaledPos.y,
        currentX: scaledPos.x,
        currentY: scaledPos.y,
        additive: e.shiftKey
      });
      if (!e.shiftKey) clearAllSelections();
      try {
        canvasWrapperRef.current?.setPointerCapture(e.pointerId);
      } catch (_) {}
    } else if (mode === 'link' || mode === 'port-channel') {
      setConnectingState(null);
      clearAllSelections();
    }
  };

  const handleCanvasPointerMove = (e) => {
    if (isPanning) {
      setPanOffset({
        x: initialPanOffsetRef.current.x + (e.clientX - panStartRef.current.x),
        y: initialPanOffsetRef.current.y + (e.clientY - panStartRef.current.y)
      });
      return;
    }
    if (!isAdmin) return;

    const scaledPos = getScaledCoordinates(e.clientX, e.clientY);
    setMousePos(scaledPos);

    if (resizingZoneState) {
      const rawW = resizingZoneState.initialRect.width + (scaledPos.x - resizingZoneState.startCanvasPos.x);
      const rawH = resizingZoneState.initialRect.height + (scaledPos.y - resizingZoneState.startCanvasPos.y);
      const nextW = snapToGrid && !e.altKey ? snapValueToGrid(rawW, GRID_SIZE) : rawW;
      const nextH = snapToGrid && !e.altKey ? snapValueToGrid(rawH, GRID_SIZE) : rawH;
      setLocalZoneRects((prev) => ({
        ...prev,
        [resizingZoneState.id]: {
          ...resizingZoneState.initialRect,
          width: Math.max(MIN_ZONE_WIDTH, nextW),
          height: Math.max(MIN_ZONE_HEIGHT, nextH)
        }
      }));
      return;
    }

    if (resizingAnnotationState) {
      const rawW =
        resizingAnnotationState.initialRect.width +
        (scaledPos.x - resizingAnnotationState.startCanvasPos.x);
      const rawH =
        resizingAnnotationState.initialRect.height +
        (scaledPos.y - resizingAnnotationState.startCanvasPos.y);
      const nextW = snapToGrid && !e.altKey ? snapValueToGrid(rawW, GRID_SIZE) : rawW;
      const nextH = snapToGrid && !e.altKey ? snapValueToGrid(rawH, GRID_SIZE) : rawH;
      setLocalAnnotationRects((prev) => ({
        ...prev,
        [resizingAnnotationState.id]: {
          ...resizingAnnotationState.initialRect,
          width: Math.max(MIN_ANNOTATION_WIDTH, nextW),
          height: Math.max(MIN_ANNOTATION_HEIGHT, nextH)
        }
      }));
      return;
    }

    if (dragState) {
      let dx = scaledPos.x - dragState.startCanvasPos.x;
      let dy = scaledPos.y - dragState.startCanvasPos.y;

      // Compute combined bounding box of all currently dragged items
      let mMinX = Infinity;
      let mMinY = Infinity;
      let mMaxX = -Infinity;
      let mMaxY = -Infinity;

      Object.values(dragState.initialNodes).forEach((pos) => {
        mMinX = Math.min(mMinX, pos.x + dx);
        mMinY = Math.min(mMinY, pos.y + dy);
        mMaxX = Math.max(mMaxX, pos.x + dx + NODE_SIZE);
        mMaxY = Math.max(mMaxY, pos.y + dy + NODE_SIZE);
      });

      Object.values(dragState.initialZones).forEach((r) => {
        mMinX = Math.min(mMinX, r.x + dx);
        mMinY = Math.min(mMinY, r.y + dy);
        mMaxX = Math.max(mMaxX, r.x + dx + r.width);
        mMaxY = Math.max(mMaxY, r.y + dy + r.height);
      });

      Object.values(dragState.initialAnnotations || {}).forEach((r) => {
        mMinX = Math.min(mMinX, r.x + dx);
        mMinY = Math.min(mMinY, r.y + dy);
        mMaxX = Math.max(mMaxX, r.x + dx + (r.width || 220));
        mMaxY = Math.max(mMaxY, r.y + dy + (r.height || 90));
      });

      if (Number.isFinite(mMinX)) {
        const referenceBoxes = [];
        activeNodes.forEach((n) => {
          if (!dragState.initialNodes[n.id]) {
            const p = localNodePositions[n.id] || { x: n.x, y: n.y };
            referenceBoxes.push({ x: p.x, y: p.y, width: NODE_SIZE, height: NODE_SIZE });
          }
        });
        activeZones.forEach((z) => {
          if (!dragState.initialZones[z.id]) {
            const r = localZoneRects[z.id] || z;
            referenceBoxes.push({ x: r.x, y: r.y, width: r.width, height: r.height });
          }
        });
        activeAnnotations.forEach((a) => {
          if (!dragState.initialAnnotations?.[a.id]) {
            const r = localAnnotationRects[a.id] || a;
            referenceBoxes.push({
              x: r.x,
              y: r.y,
              width: r.width || 220,
              height: r.height || 90
            });
          }
        });

        const snapResult = computeSmartSnap(
          { x: mMinX, y: mMinY, width: mMaxX - mMinX, height: mMaxY - mMinY },
          referenceBoxes,
          { snapToGrid, gridSize: GRID_SIZE, bypassSnap: e.altKey }
        );
        dx += snapResult.dxAdjustment;
        dy += snapResult.dyAdjustment;
        setAlignmentGuides(snapResult.guides);
      }

      if (Object.keys(dragState.initialNodes).length > 0) {
        setLocalNodePositions((prev) => {
          const updated = { ...prev };
          Object.entries(dragState.initialNodes).forEach(([id, initPos]) => {
            updated[id] = { x: initPos.x + dx, y: initPos.y + dy };
          });
          return updated;
        });
      }

      if (Object.keys(dragState.initialZones).length > 0) {
        setLocalZoneRects((prev) => {
          const updated = { ...prev };
          Object.entries(dragState.initialZones).forEach(([id, initRect]) => {
            updated[id] = { ...initRect, x: initRect.x + dx, y: initRect.y + dy };
          });
          return updated;
        });
      }

      if (dragState.initialAnnotations && Object.keys(dragState.initialAnnotations).length > 0) {
        setLocalAnnotationRects((prev) => {
          const updated = { ...prev };
          Object.entries(dragState.initialAnnotations).forEach(([id, initRect]) => {
            updated[id] = { ...initRect, x: initRect.x + dx, y: initRect.y + dy };
          });
          return updated;
        });
      }
      return;
    }

    if (selectionBox) {
      setSelectionBox((prev) => ({ ...prev, currentX: scaledPos.x, currentY: scaledPos.y }));
    }
  };

  const handleCanvasPointerUp = async (e) => {
    if (isPanning) setIsPanning(false);

    if (isAdmin && resizingZoneState) {
      const finalRect = localZoneRects[resizingZoneState.id];
      const initRect = resizingZoneState.initialRect;
      const beforeSnap = pendingResizeSnapshotRef.current;
      pendingResizeSnapshotRef.current = null;
      if (finalRect) {
        await topology.persistZoneRect(resizingZoneState.id, finalRect);
        if (beforeSnap && (finalRect.width !== initRect.width || finalRect.height !== initRect.height)) {
          await new Promise((resolve) => requestAnimationFrame(() => resolve()));
          undoRedo.commitAfterMutation(beforeSnap, 'Resize Zone');
        }
      }
      setResizingZoneState(null);
    }

    if (isAdmin && resizingAnnotationState) {
      const finalRect = localAnnotationRects[resizingAnnotationState.id];
      const initRect = resizingAnnotationState.initialRect;
      const beforeSnap = pendingResizeSnapshotRef.current;
      pendingResizeSnapshotRef.current = null;
      if (finalRect) {
        await topology.persistAnnotationRect(resizingAnnotationState.id, finalRect);
        if (beforeSnap && (finalRect.width !== initRect.width || finalRect.height !== initRect.height)) {
          await new Promise((resolve) => requestAnimationFrame(() => resolve()));
          undoRedo.commitAfterMutation(beforeSnap, 'Resize Note');
        }
      }
      setResizingAnnotationState(null);
    }

    if (isAdmin && dragState) {
      const beforeSnap = pendingDragSnapshotRef.current;
      pendingDragSnapshotRef.current = null;
      let anyMoved = false;

      const movedNodes = {};
      Object.entries(dragState.initialNodes).forEach(([id, initPos]) => {
        const finalPos = localNodePositions[id];
        if (finalPos && (finalPos.x !== initPos.x || finalPos.y !== initPos.y)) {
          movedNodes[id] = finalPos;
          anyMoved = true;
        }
      });
      if (Object.keys(movedNodes).length > 0) {
        await topology.persistNodePositions(movedNodes);
      }

      for (const [id, initRect] of Object.entries(dragState.initialZones)) {
        const finalRect = localZoneRects[id];
        if (finalRect && (finalRect.x !== initRect.x || finalRect.y !== initRect.y)) {
          anyMoved = true;
          await topology.persistZoneRect(id, finalRect);
        }
      }
      for (const [id, initRect] of Object.entries(dragState.initialAnnotations || {})) {
        const finalRect = localAnnotationRects[id];
        if (finalRect && (finalRect.x !== initRect.x || finalRect.y !== initRect.y)) {
          anyMoved = true;
          await topology.persistAnnotationRect(id, finalRect);
        }
      }

      if (anyMoved && beforeSnap) {
        await new Promise((resolve) => requestAnimationFrame(() => resolve()));
        undoRedo.commitAfterMutation(beforeSnap, 'Move Items');
      }

      setDragState(null);
      setAlignmentGuides([]);
    }

    if (isAdmin && selectionBox) {
      const minX = Math.min(selectionBox.startX, selectionBox.currentX);
      const maxX = Math.max(selectionBox.startX, selectionBox.currentX);
      const minY = Math.min(selectionBox.startY, selectionBox.currentY);
      const maxY = Math.max(selectionBox.startY, selectionBox.currentY);

      if (maxX - minX >= 5 || maxY - minY >= 5) {
        const newNodes = activeNodes
          .filter((n) => {
            const pos = localNodePositions[n.id] || { x: n.x, y: n.y };
            const cx = pos.x + NODE_CENTER_OFFSET;
            const cy = pos.y + NODE_CENTER_OFFSET;
            return cx >= minX && cx <= maxX && cy >= minY && cy <= maxY;
          })
          .map((n) => n.id);

        const newZones = (layerVisibility.zones ? activeZones : [])
          .filter((z) => {
            const r = localZoneRects[z.id] || z;
            const zcx = r.x + r.width / 2;
            const zcy = r.y + r.height / 2;
            return (
              (zcx >= minX && zcx <= maxX && zcy >= minY && zcy <= maxY) ||
              (r.x >= minX && r.x + r.width <= maxX && r.y >= minY && r.y + r.height <= maxY)
            );
          })
          .map((z) => z.id);

        const newAnnotations = (layerVisibility.annotations ? activeAnnotations : [])
          .filter((a) => {
            const r = localAnnotationRects[a.id] || a;
            const acx = r.x + (r.width || 220) / 2;
            const acy = r.y + (r.height || 90) / 2;
            return acx >= minX && acx <= maxX && acy >= minY && acy <= maxY;
          })
          .map((a) => a.id);

        if (selectionBox.additive) {
          setSelectedNodeIds((prev) => Array.from(new Set([...prev, ...newNodes])));
          setSelectedZoneIds((prev) => Array.from(new Set([...prev, ...newZones])));
          setSelectedAnnotationIds((prev) => Array.from(new Set([...prev, ...newAnnotations])));
        } else {
          setSelectedNodeIds(newNodes);
          setSelectedZoneIds(newZones);
          setSelectedAnnotationIds(newAnnotations);
        }
      }
      setSelectionBox(null);
    }

    if (canvasWrapperRef.current && e?.pointerId) {
      try {
        canvasWrapperRef.current.releasePointerCapture(e.pointerId);
      } catch (_) {}
    }
  };

  const handleNodePointerDown = (e, node) => {
    if (!isAdmin) {
      e.stopPropagation();
      setSelectedNodeIds([node.id]);
      setSelectedZoneIds([]);
      setSelectedAnnotationIds([]);
      setSelectedLinkId(null);
      return;
    }
    if (e.button === 1 || isSpacePressed || mode === 'pan') return;
    e.stopPropagation();
    setSelectedLinkId(null);
    // 8.4.0: the right button opens the device menu; it must not start a drag (the pointer capture
    // sent the contextmenu event to the canvas, so the menu did not always open)
    if (e.button === 2) return;

    if (mode === 'link' || mode === 'port-channel') {
      const linkType = mode === 'port-channel' ? 'port-channel' : 'standard';
      if (!connectingState) {
        setConnectingState({ nodeId: node.id, linkType });
      } else if (connectingState.nodeId !== node.id) {
        runWithUndo(
          linkType === 'port-channel' ? 'Add Port-Channel' : 'Add Link',
          () => topology.addLink(connectingState.nodeId, node.id, linkType)
        ).then((l) => {
          if (l) {
            setSelectedLinkId(l.id);
            setSelectedNodeIds([]);
            setSelectedZoneIds([]);
            setSelectedAnnotationIds([]);
          }
        });
        setConnectingState(null);
      }
      return;
    }

    let nextNodes = selectedNodeIds;
    let nextZones = selectedZoneIds;
    let nextAnns = selectedAnnotationIds;
    if (e.shiftKey) {
      nextNodes = selectedNodeIds.includes(node.id)
        ? selectedNodeIds.filter((id) => id !== node.id)
        : [...selectedNodeIds, node.id];
      setSelectedNodeIds(nextNodes);
    } else if (!selectedNodeIds.includes(node.id)) {
      nextNodes = [node.id];
      nextZones = [];
      nextAnns = [];
      setSelectedNodeIds(nextNodes);
      setSelectedZoneIds(nextZones);
      setSelectedAnnotationIds(nextAnns);
    }

    if (nextNodes.includes(node.id)) {
      beginGroupDrag(e.clientX, e.clientY, nextNodes, nextZones, nextAnns);
      try {
        canvasWrapperRef.current?.setPointerCapture(e.pointerId);
      } catch (_) {}
    }
  };

  const handleNodePointerUp = (e, node) => {
    if (!isAdmin || isPanning) return;
    e.stopPropagation();
    if (
      (mode === 'link' || mode === 'port-channel') &&
      connectingState &&
      connectingState.nodeId !== node.id
    ) {
      runWithUndo(
        connectingState.linkType === 'port-channel' ? 'Add Port-Channel' : 'Add Link',
        () => topology.addLink(connectingState.nodeId, node.id, connectingState.linkType)
      ).then((l) => {
        if (l) {
          setSelectedLinkId(l.id);
          setSelectedNodeIds([]);
          setSelectedZoneIds([]);
        }
      });
      setConnectingState(null);
    } else if (dragState) {
      handleCanvasPointerUp(e);
    }
  };

  const handleZonePointerDown = (e, zone) => {
    if (
      !isAdmin ||
      e.button === 1 ||
      isSpacePressed ||
      mode === 'pan' ||
      mode === 'link' ||
      mode === 'port-channel'
    ) {
      return;
    }
    e.stopPropagation();
    setSelectedLinkId(null);

    let nextNodes = selectedNodeIds;
    let nextZones = selectedZoneIds;
    let nextAnns = selectedAnnotationIds;
    if (e.shiftKey) {
      nextZones = selectedZoneIds.includes(zone.id)
        ? selectedZoneIds.filter((id) => id !== zone.id)
        : [...selectedZoneIds, zone.id];
      setSelectedZoneIds(nextZones);
    } else if (!selectedZoneIds.includes(zone.id)) {
      nextNodes = [];
      nextZones = [zone.id];
      nextAnns = [];
      setSelectedNodeIds(nextNodes);
      setSelectedZoneIds(nextZones);
      setSelectedAnnotationIds(nextAnns);
    }

    if (nextZones.includes(zone.id)) {
      beginGroupDrag(e.clientX, e.clientY, nextNodes, nextZones, nextAnns);
      try {
        canvasWrapperRef.current?.setPointerCapture(e.pointerId);
      } catch (_) {}
    }
  };

  const handleZoneResizePointerDown = (e, zone) => {
    if (!isAdmin) return;
    pendingResizeSnapshotRef.current = undoRedo.captureSnapshot();
    e.stopPropagation();
    const currentRect = localZoneRects[zone.id] || {
      x: zone.x,
      y: zone.y,
      width: zone.width,
      height: zone.height
    };
    setResizingZoneState({
      id: zone.id,
      startCanvasPos: getScaledCoordinates(e.clientX, e.clientY),
      initialRect: { ...currentRect }
    });
    try {
      canvasWrapperRef.current?.setPointerCapture(e.pointerId);
    } catch (_) {}
  };

  // --- Wheel Zoom & Pan ---
  useEffect(() => {
    const wrapper = canvasWrapperRef.current;
    if (!wrapper) return;
    const onWheel = (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const delta = e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP;
        setZoomScale((prev) => Math.min(Math.max(prev + delta, ZOOM_MIN), ZOOM_MAX));
      } else {
        setPanOffset((prev) => ({ x: prev.x - e.deltaX, y: prev.y - e.deltaY }));
      }
    };
    wrapper.addEventListener('wheel', onWheel, { passive: false });
    return () => wrapper.removeEventListener('wheel', onWheel);
  }, [currentUser, loading, sites.length]);

  const handleAnnotationPointerDown = (e, ann) => {
    if (
      !isAdmin ||
      e.button === 1 ||
      isSpacePressed ||
      mode === 'pan' ||
      mode === 'link' ||
      mode === 'port-channel'
    ) {
      return;
    }
    e.stopPropagation();
    setSelectedLinkId(null);

    let nextNodes = selectedNodeIds;
    let nextZones = selectedZoneIds;
    let nextAnns = selectedAnnotationIds;

    if (e.shiftKey) {
      nextAnns = selectedAnnotationIds.includes(ann.id)
        ? selectedAnnotationIds.filter((id) => id !== ann.id)
        : [...selectedAnnotationIds, ann.id];
      setSelectedAnnotationIds(nextAnns);
    } else if (!selectedAnnotationIds.includes(ann.id)) {
      nextNodes = [];
      nextZones = [];
      nextAnns = [ann.id];
      setSelectedNodeIds(nextNodes);
      setSelectedZoneIds(nextZones);
      setSelectedAnnotationIds(nextAnns);
    }

    if (nextAnns.includes(ann.id)) {
      beginGroupDrag(e.clientX, e.clientY, nextNodes, nextZones, nextAnns);
      try {
        canvasWrapperRef.current?.setPointerCapture(e.pointerId);
      } catch (_) {}
    }
  };

  const handleAnnotationResizePointerDown = (e, ann) => {
    if (!isAdmin) return;
    pendingResizeSnapshotRef.current = undoRedo.captureSnapshot();
    e.stopPropagation();
    const currentRect = localAnnotationRects[ann.id] || {
      x: ann.x,
      y: ann.y,
      width: ann.width || 220,
      height: ann.height || 90
    };
    setResizingAnnotationState({
      id: ann.id,
      startCanvasPos: getScaledCoordinates(e.clientX, e.clientY),
      initialRect: { ...currentRect }
    });
    try {
      canvasWrapperRef.current?.setPointerCapture(e.pointerId);
    } catch (_) {}
  };
  return { handleDragStart, handleDragOver, handleDrop, handleCanvasPointerDown, handleCanvasPointerMove, handleCanvasPointerUp, handleNodePointerDown, handleNodePointerUp, handleZonePointerDown, handleZoneResizePointerDown, handleAnnotationPointerDown, handleAnnotationResizePointerDown };
}
