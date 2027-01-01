import { useCallback } from 'react';
import { computeAlignedUpdates } from '../../../utils/alignment';
import { computeAutoLayout } from '../../../utils/autoLayout';

export function useNodeActions({ activeAnnotations, activeLinks, activeNodes, activeZones, isAdmin, localAnnotationRects, localNodePositions, localZoneRects, runWithUndo, selectedAnnotationIds, selectedNodeIds, selectedZoneIds, setLocalAnnotationRects, setLocalNodePositions, setLocalZoneRects, setSelectedNodeIds, setSnapToGrid, showToast, topology, undoRedo }) {
  const handleAutoLayout = useCallback(
    async (algorithm = 'hierarchical') => {
      if (!isAdmin || activeNodes.length === 0) return;

      const useSelection = selectedNodeIds.length >= 2;
      const targetNodes = useSelection
        ? activeNodes.filter((n) => selectedNodeIds.includes(n.id))
        : activeNodes;

      if (targetNodes.length === 0) return;

      const layoutLabels = {
        hierarchical: 'Hierarchical (Spine-Leaf)',
        ring: 'Ring / WAN',
        force: 'Force-Directed (Mesh)'
      };
      const label = layoutLabels[algorithm] || layoutLabels.hierarchical;

      const nextPositions = computeAutoLayout(
        algorithm,
        targetNodes,
        activeLinks,
        localNodePositions,
        { anchorToSelection: useSelection }
      );

      const movedCount = Object.keys(nextPositions).length;
      if (movedCount === 0) {
        showToast(`Topology is already aligned to ${label} layout`);
        return;
      }

      await runWithUndo(`Auto-Layout (${label})`, async () => {
        setLocalNodePositions((prev) => ({ ...prev, ...nextPositions }));
        await topology.persistNodePositions(nextPositions);
      });

      showToast(
        `Applied ${label} layout to ${movedCount} ${
          movedCount === 1 ? 'device' : 'devices'
        }`
      );
    },
    [
      isAdmin,
      activeNodes,
      selectedNodeIds,
      activeLinks,
      localNodePositions,
      setLocalNodePositions,
      runWithUndo,
      topology,
      showToast
    ]
  );

  const handleDuplicateNode = useCallback(
    async (sourceNode) => {
      if (!isAdmin || !sourceNode || sourceNode.type === 'remote_peer') return;
      const pos = localNodePositions[sourceNode.id] || { x: sourceNode.x, y: sourceNode.y };
      const nextX = pos.x + 48;
      const nextY = pos.y + 48;
      const copyName = `${sourceNode.name} (Copy)`;

      await runWithUndo(`Duplicate ${sourceNode.name}`, async () => {
        const created = await topology.addNode(sourceNode.type, nextX, nextY, {
          name: copyName,
          description: sourceNode.description || '',
          url: sourceNode.url || ''
        });
        if (created) {
          setSelectedNodeIds([created.id]);
        }
      });

      showToast(`Duplicated "${sourceNode.name}"`);
    },
    [isAdmin, localNodePositions, runWithUndo, topology, setSelectedNodeIds, showToast]
  );

  const handleQuickUpdateLink = useCallback(
    async (link, patch) => {
      if (!isAdmin || !link) return;
      await runWithUndo('Update Link Style', async () => {
        await topology.updateLinkDetails(link.id, {
          ...link,
          ...patch
        });
      });
    },
    [isAdmin, runWithUndo, topology]
  );

  const handleToggleSnapToGrid = useCallback(() => {
    setSnapToGrid((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('topoforge_snap_grid', next ? '1' : '0');
      } catch (_) {}
      showToast(next ? 'Snap-to-Grid enabled (24px)' : 'Snap-to-Grid disabled');
      return next;
    });
  }, [showToast]);

  const handleAlignSelected = useCallback(
    async (action) => {
      if (!isAdmin) return;
      const { nodeUpdates, zoneUpdates, annotationUpdates } = computeAlignedUpdates(action, {
        selectedNodeIds,
        selectedZoneIds,
        selectedAnnotationIds,
        activeNodes,
        activeZones,
        activeAnnotations,
        localNodePositions,
        localZoneRects,
        localAnnotationRects
      });

      const tasks = [];
      if (Object.keys(nodeUpdates).length > 0) {
        setLocalNodePositions((prev) => ({ ...prev, ...nodeUpdates }));
        tasks.push(topology.persistNodePositions(nodeUpdates));
      }
      if (Object.keys(zoneUpdates).length > 0) {
        setLocalZoneRects((prev) => ({ ...prev, ...zoneUpdates }));
        Object.entries(zoneUpdates).forEach(([id, rect]) => {
          tasks.push(topology.persistZoneRect(id, rect));
        });
      }
      if (Object.keys(annotationUpdates).length > 0) {
        setLocalAnnotationRects((prev) => ({ ...prev, ...annotationUpdates }));
        Object.entries(annotationUpdates).forEach(([id, rect]) => {
          tasks.push(topology.persistAnnotationRect(id, rect));
        });
      }

      if (tasks.length > 0) {
        const beforeAlign = undoRedo.captureSnapshot();
        await Promise.all(tasks);
        await new Promise((resolve) => requestAnimationFrame(() => resolve()));
        undoRedo.commitAfterMutation(beforeAlign, 'Align Items');
      }
    },
    [
      isAdmin,
      selectedNodeIds,
      selectedZoneIds,
      selectedAnnotationIds,
      activeNodes,
      activeZones,
      activeAnnotations,
      localNodePositions,
      localZoneRects,
      localAnnotationRects,
      topology
    ]
  );
  return { handleAutoLayout, handleDuplicateNode, handleQuickUpdateLink, handleToggleSnapToGrid, handleAlignSelected };
}
