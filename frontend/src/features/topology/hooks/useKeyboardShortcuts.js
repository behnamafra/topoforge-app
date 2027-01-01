import { useEffect } from 'react';

export function useKeyboardShortcuts({ auditLogOpen, clearAllSelections, connectionsNode, currentUser, customAddOpen, editingAnnotation, editingLink, editingNode, editingSite, editingZone, isAdmin, isSshMinimized, remotePeerModal, runWithUndo, selectedAnnotationIds, selectedLinkId, selectedNodeIds, selectedZoneIds, setConnectingState, setIsPanning, setIsSpacePressed, setSelectedAnnotationIds, setSelectedLinkId, setSelectedNodeIds, setSelectedZoneIds, setShowQuickSearch, showGlobalMap, showMultiSiteOverview, showNetboxModal, showQuickSearch, showSiteModal, showUsersModal, siteToDelete, sshSessions, topology, undoRedo, zabbixModalOpen }) {
  // --- Global Keyboard Shortcuts (Ctrl+K, Space, Escape, Delete) ---
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (!currentUser) return;

      if ((e.ctrlKey || e.metaKey) && (e.code === 'KeyK' || e.key.toLowerCase() === 'k')) {
        e.preventDefault();
        setShowQuickSearch((prev) => !prev);
        return;
      }

      const isSshModalOpen = sshSessions.length > 0 && !isSshMinimized;
      const activeTag = (e.target?.tagName || '').toUpperCase();
      if (
        activeTag === 'INPUT' ||
        activeTag === 'TEXTAREA' ||
        activeTag === 'SELECT' ||
        e.target?.isContentEditable ||
        editingNode ||
        editingSite ||
        editingLink ||
        editingZone ||
        editingAnnotation ||
        showSiteModal ||
        customAddOpen ||
        connectionsNode ||
        showNetboxModal ||
        showUsersModal ||
        showQuickSearch ||
        showMultiSiteOverview ||
        showGlobalMap ||
        zabbixModalOpen ||
        auditLogOpen ||
        isSshModalOpen ||
        siteToDelete ||
        remotePeerModal
      ) {
        return;
      }

      if (isAdmin && (e.ctrlKey || e.metaKey) && !e.altKey) {
        const code = e.code; const lowerKey = e.key.toLowerCase();
        if (lowerKey === 'z' && !e.shiftKey) {
          e.preventDefault();
          undoRedo.undo();
          return;
        }
        if ((lowerKey === 'y' && !e.shiftKey) || (lowerKey === 'z' && e.shiftKey)) {
          e.preventDefault();
          undoRedo.redo();
          return;
        }
      }

      if (e.code === 'Space' && !e.repeat) {
        e.preventDefault();
        setIsSpacePressed(true);
      }
      if (e.key === 'Escape') {
        clearAllSelections();
        setConnectingState(null);
      }
      if (isAdmin && (e.key === 'Backspace' || e.key === 'Delete')) {
        const hasAnySelection =
          selectedNodeIds.length > 0 ||
          selectedZoneIds.length > 0 ||
          selectedAnnotationIds.length > 0 ||
          Boolean(selectedLinkId);

        if (hasAnySelection) {
          runWithUndo('Delete Selection', async () => {
            if (selectedNodeIds.length > 0) {
              await topology.deleteNodes(selectedNodeIds);
              setSelectedNodeIds([]);
            }
            if (selectedZoneIds.length > 0) {
              await topology.deleteZones(selectedZoneIds);
              setSelectedZoneIds([]);
            }
            if (selectedAnnotationIds.length > 0) {
              await topology.deleteAnnotations(selectedAnnotationIds);
              setSelectedAnnotationIds([]);
            }
            if (selectedLinkId) {
              await topology.deleteLink(selectedLinkId);
              setSelectedLinkId(null);
            }
          });
        }
      }
    };

    const handleKeyUp = (e) => {
      if (e.code === 'Space') {
        setIsSpacePressed(false);
        setIsPanning(false);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
    };
  }, [
    currentUser,
    isAdmin,
    selectedNodeIds,
    selectedZoneIds,
    selectedAnnotationIds,
    selectedLinkId,
    editingNode,
    editingSite,
    editingLink,
    editingZone,
    editingAnnotation,
    showSiteModal,
    customAddOpen,
    connectionsNode,
    showNetboxModal,
    showUsersModal,
    showQuickSearch,
    showMultiSiteOverview,
    showGlobalMap,
    zabbixModalOpen,
    auditLogOpen,
    sshSessions.length,
    isSshMinimized,
    siteToDelete,
    remotePeerModal,
    clearAllSelections,
    topology,
    undoRedo,
    runWithUndo
  ]);
  return {  };
}
