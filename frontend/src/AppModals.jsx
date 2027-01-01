import React from 'react';
import ActivityBar from './components/layout/ActivityBar';
import { AddFromNetboxModal, ConnectionsModal } from './features/topology/modals/CustomSiteModals';
import AnnotationModal from './features/topology/modals/AnnotationModal';
import AuditLogModal from './features/admin/AuditLogModal';
import DiscoveryModal from './features/discovery/DiscoveryModal';
import GlobalMapModal from './features/topology/modals/GlobalMapModal';
import LinkModal from './features/topology/modals/LinkModal';
import MultiSiteOverviewModal from './features/topology/modals/MultiSiteOverviewModal';
import { NODE_CENTER_OFFSET, NODE_SIZE } from './constants/topology';
import NetboxModal from './features/netbox/NetboxModal';
import NodeModal from './features/topology/modals/NodeModal';
import QuickSearchModal from './features/topology/modals/QuickSearchModal';
import RemotePeerModal from './features/topology/modals/RemotePeerModal';
import SiteModals from './features/topology/modals/SiteModals';
import UsersModal from './features/admin/UsersModal';
import WebSshModal from './features/webssh/WebSshModal';
import WebSshSettingsModal from './features/webssh/WebSshSettingsModal';
import ZabbixModal from './features/zabbix/ZabbixModal';
import ZoneModal from './features/topology/modals/ZoneModal';

export default function AppModals({ activeNodes, activeSite, activeSiteId, activeSshSessionId, applySessionInfo, auditLogOpen, canvasWrapperRef, clearAllSelections, connectionsNode, currentUser, customAddOpen, discoveryModalOpen, discoveryTab, editingAnnotation, editingLink, editingNode, editingSite, editingZone, focusOnPoint, getScaledCoordinates, handleCloseAllSshSessions, handleCloseSshSession, handleJumpToRemoteSite, handleOpenWebSsh, handleQuickSearchSelect, handleSyncZabbix, isAdmin, isSshMinimized, links, localNodePositions, netboxConfig, netboxInitialTab, newSiteKind, newSiteName, nodes, pingStatuses, refreshWebSshAccess, remotePeerModal, runWithUndo, selectedLinkId, setActiveSiteId, setActiveSshSessionId, setAuditLogOpen, setConnectionsNode, setCurrentUser, setCustomAddOpen, setDiscoveryModalOpen, setDiscoveryTab, setEditingAnnotation, setEditingLink, setEditingNode, setEditingSite, setEditingZone, setHighlightedNodeId, setIsSshMinimized, setNetboxConfig, setNewSiteKind, setNewSiteName, setRemotePeerModal, setSelectedAnnotationIds, setSelectedLinkId, setSelectedNodeIds, setSelectedZoneIds, setShowGlobalMap, setShowMultiSiteOverview, setShowNetboxModal, setShowQuickSearch, setShowSiteModal, setShowUsersModal, setSiteToDelete, setWebSshSettingsOpen, setZabbixData, setZabbixModalOpen, showGlobalMap, showMultiSiteOverview, showNetboxModal, showQuickSearch, showSiteModal, showToast, showUsersModal, siteToDelete, sites, sshSessions, topology, undoRedo, webSshAllowed, webSshSettingsOpen, zabbixData, zabbixModalOpen, zabbixSyncing, zones }) {
  return (
    <>
      {/* Modals */}
      <GlobalMapModal
        isOpen={showGlobalMap}
        sites={sites}
        nodes={nodes}
        links={links}
        zones={zones}
        pingStatuses={pingStatuses}
        zabbixStatuses={zabbixData?.statuses || {}}
        isAdmin={isAdmin}
        showToast={showToast}
        onJumpToDevice={(siteId, nodeId) => {
          setActiveSiteId(siteId);
          clearAllSelections();
          const targetNode = nodes.find((n) => n.id === nodeId);
          if (targetNode) {
            const pos = localNodePositions[targetNode.id] || { x: targetNode.x, y: targetNode.y };
            focusOnPoint(pos.x + NODE_CENTER_OFFSET, pos.y + NODE_CENTER_OFFSET, 1.1, siteId);
            setSelectedNodeIds([targetNode.id]);
            setHighlightedNodeId(targetNode.id);
            setTimeout(() => setHighlightedNodeId(null), 2600);
          }
        }}
        onClose={() => setShowGlobalMap(false)}
      />
      <MultiSiteOverviewModal
        isOpen={showMultiSiteOverview}
        sites={sites}
        nodes={nodes}
        links={links}
        zones={zones}
        activeSiteId={activeSiteId}
        onSelectSite={(siteId) => {
          setActiveSiteId(siteId);
          clearAllSelections();
        }}
        onJumpToDevice={(siteId, nodeId) => {
          setActiveSiteId(siteId);
          clearAllSelections();
          const targetNode = nodes.find((n) => n.id === nodeId);
          if (targetNode) {
            const pos = localNodePositions[targetNode.id] || { x: targetNode.x, y: targetNode.y };
            focusOnPoint(pos.x + NODE_CENTER_OFFSET, pos.y + NODE_CENTER_OFFSET, 1.1, siteId);
            setSelectedNodeIds([targetNode.id]);
            setHighlightedNodeId(targetNode.id);
            setTimeout(() => setHighlightedNodeId(null), 2600);
          }
        }}
        onClose={() => setShowMultiSiteOverview(false)}
      />
      <AddFromNetboxModal
        open={customAddOpen && isAdmin && activeSite?.kind === 'custom'}
        site={activeSite}
        showToast={showToast}
        onClose={() => setCustomAddOpen(false)}
        onAdd={async (deviceIds, { openConnections } = {}) => {
          let at = { x: 300, y: 220 };
          const rect = canvasWrapperRef.current?.getBoundingClientRect();
          if (rect) at = getScaledCoordinates(rect.left + rect.width / 2 - NODE_SIZE / 2, rect.top + rect.height / 2 - NODE_SIZE / 2);
          const data = await topology.customAddDevices(activeSite.id, deviceIds, { x: Math.max(20, Math.round(at.x)), y: Math.max(20, Math.round(at.y)) });
          undoRedo.clearSiteHistory(activeSite.id);
          if (data?.added?.length === 1) {
            setSelectedNodeIds([data.added[0].id]);
            if (openConnections) setTimeout(() => setConnectionsNode(data.added[0]), 50);
          }
          return data;
        }}
      />
      <ConnectionsModal
        open={Boolean(connectionsNode) && isAdmin && activeSite?.kind === 'custom'}
        site={activeSite}
        node={connectionsNode}
        showToast={showToast}
        onClose={() => setConnectionsNode(null)}
        onAdd={async (keys) => {
          const data = await topology.customAddConnections(activeSite.id, connectionsNode.id, keys);
          undoRedo.clearSiteHistory(activeSite.id);
          return data;
        }}
      />
      <SiteModals
        showCreate={showSiteModal && isAdmin}
        newSiteName={newSiteName}
        setNewSiteName={setNewSiteName}
        newSiteKind={newSiteKind}
        setNewSiteKind={setNewSiteKind}
        onCreateSite={(e) => {
          e.preventDefault();
          topology.createSite(newSiteName, newSiteKind).then((site) => {
            if (site?.kind === 'custom') setCustomAddOpen(true);
          });
          setShowSiteModal(false);
          setNewSiteName('');
          setNewSiteKind('');
          clearAllSelections();
        }}
        onCloseCreate={() => {
          setShowSiteModal(false);
          setNewSiteName('');
          setNewSiteKind('');
        }}
        editingSite={isAdmin ? editingSite : null}
        setEditingSite={setEditingSite}
        onRenameSite={async (e) => {
          e.preventDefault();
          if (editingSite && (await topology.renameSite(editingSite.id, editingSite.name))) {
            setEditingSite(null);
          }
        }}
        siteToDelete={isAdmin ? siteToDelete : null}
        onConfirmDeleteSite={async () => {
          if (siteToDelete) {
            await topology.deleteSite(siteToDelete.id);
            setSiteToDelete(null);
            clearAllSelections();
          }
        }}
        onCancelDeleteSite={() => setSiteToDelete(null)}
      />

      <NodeModal
        node={editingNode}
        nodes={nodes}
        activeSite={activeSite}
        netboxConfig={netboxConfig}
        isAdmin={isAdmin}
        onChange={setEditingNode}
        onSave={async (e, netboxPayload = null) => {
          e.preventDefault();
          if (!editingNode) return;
          if (editingNode.isNew) {
            const created = await runWithUndo(`Add ${editingNode.name || 'Device'}`, () =>
              topology.addNode(
                editingNode.type,
                editingNode.x,
                editingNode.y,
                {
                  name: editingNode.name || '',
                  description: editingNode.description || '',
                  url: editingNode.url || '',
                  createInNetbox: netboxPayload
                }
              )
            );
            if (created) {
              setSelectedNodeIds([created.id]);
              setSelectedZoneIds([]);
              setSelectedLinkId(null);
            }
          } else {
            await runWithUndo(`Edit ${editingNode.name || 'Device'}`, () =>
              topology.updateNodeDetails(editingNode.id, {
                name: editingNode.name || '',
                description: editingNode.description || '',
                url: editingNode.url || '',
                type: editingNode.type || 'switch_l2'
              })
            );
          }
          setEditingNode(null);
        }}
        onDelete={(id) => {
          runWithUndo('Delete Device', () => topology.deleteNodes([id]));
          setSelectedNodeIds((prev) => prev.filter((nId) => nId !== id));
        }}
        onJumpToRemoteSite={handleJumpToRemoteSite}
        onOpenWebSsh={webSshAllowed ? handleOpenWebSsh : undefined}
        onClose={() => setEditingNode(null)}
      />

      <LinkModal
        link={editingLink}
        nodes={nodes}
        isAdmin={isAdmin}
        onChange={setEditingLink}
        onSave={async (e) => {
          e.preventDefault();
          if (!editingLink) return;
          await runWithUndo('Edit Link', () =>
            topology.updateLinkDetails(editingLink.id, editingLink)
          );
          setEditingLink(null);
        }}
        onDelete={(id) => {
          runWithUndo('Delete Link', () => topology.deleteLink(id));
          if (selectedLinkId === id) setSelectedLinkId(null);
        }}
        onClose={() => setEditingLink(null)}
      />

      {isAdmin && (
        <ZoneModal
          zone={editingZone}
          onChange={setEditingZone}
          onSave={async (e) => {
            e.preventDefault();
            if (!editingZone) return;
            await runWithUndo('Edit Zone', () =>
              topology.updateZoneDetails(editingZone.id, editingZone)
            );
            setEditingZone(null);
          }}
          onDelete={(id) => {
            runWithUndo('Delete Zone', () => topology.deleteZones([id]));
            setSelectedZoneIds((prev) => prev.filter((zId) => zId !== id));
          }}
          onClose={() => setEditingZone(null)}
        />
      )}

      {isAdmin && (
        <AnnotationModal
          annotation={editingAnnotation}
          onChange={setEditingAnnotation}
          onSave={async (e) => {
            e.preventDefault();
            if (!editingAnnotation) return;
            await runWithUndo('Edit Note', () =>
              topology.updateAnnotationDetails(editingAnnotation.id, editingAnnotation)
            );
            setEditingAnnotation(null);
          }}
          onDelete={(id) => {
            runWithUndo('Delete Note', () => topology.deleteAnnotations([id]));
            setSelectedAnnotationIds((prev) => prev.filter((aId) => aId !== id));
          }}
          onClose={() => setEditingAnnotation(null)}
        />
      )}

      {isAdmin && (
        <RemotePeerModal
          modalData={remotePeerModal}
          sites={sites}
          nodes={nodes}
          activeSiteId={activeSiteId}
          activeNodes={activeNodes}
          onChange={setRemotePeerModal}
          onSave={async (e) => {
            e.preventDefault();
            if (!remotePeerModal) return;
            const peerId = await topology.saveRemotePeer(remotePeerModal);
            if (peerId) setSelectedNodeIds([peerId]);
            setRemotePeerModal(null);
          }}
          onDelete={(id) => {
            topology.deleteNodes([id]);
            setSelectedNodeIds((prev) => prev.filter((nId) => nId !== id));
          }}
          onClose={() => setRemotePeerModal(null)}
        />
      )}

      {isAdmin && (
        <NetboxModal
          isOpen={showNetboxModal}
          initialTab={netboxInitialTab}
          netboxConfig={netboxConfig}
          setNetboxConfig={setNetboxConfig}
          sites={sites}
          onImportedSite={(data) => {
            topology.applyNetboxImportedSite(data);
            clearAllSelections();
          }}
          onClose={() => setShowNetboxModal(false)}
        />
      )}

      {isAdmin && (
        <UsersModal
          onSessionSettingsChange={applySessionInfo}
          isOpen={showUsersModal}
          currentUser={currentUser}
          setCurrentUser={setCurrentUser}
          showToast={showToast}
          onClose={() => setShowUsersModal(false)}
        />
      )}

      <QuickSearchModal
        isOpen={showQuickSearch}
        sites={sites}
        nodes={nodes}
        links={links}
        zones={zones}
        onSelectResult={handleQuickSearchSelect}
        onClose={() => setShowQuickSearch(false)}
      />
          <WebSshModal
        sessions={sshSessions}
        activeSessionId={activeSshSessionId}
        isMinimized={isSshMinimized}
        onSelectSession={setActiveSshSessionId}
        onNewTab={() => handleOpenWebSsh(null)}
        onCloseSession={handleCloseSshSession}
        onCloseAll={handleCloseAllSshSessions}
        onToggleMinimize={setIsSshMinimized}
        onToast={showToast}
      />

          <ZabbixModal
        isOpen={zabbixModalOpen}
        isAdmin={isAdmin}
        zabbixData={zabbixData}
        zabbixSyncing={zabbixSyncing}
        onSyncNow={handleSyncZabbix}
        onUpdatedSnapshot={(snap) => setZabbixData(snap)}
        onJumpToDevice={(siteId, nodeId) => {
          setActiveSiteId(siteId);
          clearAllSelections();
          const targetNode = nodes.find((n) => n.id === nodeId);
          if (targetNode) {
            const pos = localNodePositions[targetNode.id] || { x: targetNode.x, y: targetNode.y };
            focusOnPoint(pos.x + NODE_CENTER_OFFSET, pos.y + NODE_CENTER_OFFSET, 1.1, siteId);
            setSelectedNodeIds([targetNode.id]);
            setHighlightedNodeId(targetNode.id);
            setTimeout(() => setHighlightedNodeId(null), 2600);
          }
        }}
        onToast={showToast}
        onClose={() => setZabbixModalOpen(false)}
      />

      {isAdmin && (
        <WebSshSettingsModal
          isOpen={webSshSettingsOpen}
          onToast={showToast}
          onSaved={refreshWebSshAccess}
          onClose={() => setWebSshSettingsOpen(false)}
        />
      )}

      {isAdmin && (
        <DiscoveryModal
          isOpen={discoveryModalOpen}
          activeSite={activeSite}
          onToast={showToast}
          initialTab={discoveryTab.tab}
          initialTabKey={discoveryTab.key}
          initialFocus={discoveryTab.focus}
          onClose={() => setDiscoveryModalOpen(false)}
        />
      )}
      {isAdmin && (
        <ActivityBar
          onOpen={(tab) => {
            setDiscoveryTab((t) => ({ tab, key: t.key + 1 }));
            setDiscoveryModalOpen(true);
          }}
        />
      )}

      <AuditLogModal
        isOpen={auditLogOpen}
        onClose={() => setAuditLogOpen(false)}
        onToast={showToast}
      />

    </>
  );
}
