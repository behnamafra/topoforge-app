import { clearPortInterfaceCache } from '../features/topology/modals/PortSelectInput';
import { useState, useEffect, useMemo, useCallback } from 'react';
import { apiFetch } from '../api/client';
import { generateId } from '../utils/id';
const LAST_ACTIVE_SITE_KEY = 'topoforge_last_active_site_id';

export function useTopology({ currentUser, isAdmin, showToast }) {
  const [sites, setSites] = useState([]);
  const [nodes, setNodes] = useState([]);
  const [links, setLinks] = useState([]);
  const [zones, setZones] = useState([]);
  const [annotations, setAnnotations] = useState([]);

  const [activeSiteId, setActiveSiteId] = useState(null);
  useEffect(() => { if (activeSiteId) { try { localStorage.setItem(LAST_ACTIVE_SITE_KEY, activeSiteId); } catch (_) {} } }, [activeSiteId]);
  const [loading, setLoading] = useState(false);

  const [localNodePositions, setLocalNodePositions] = useState({});
  const [localZoneRects, setLocalZoneRects] = useState({});
  const [localAnnotationRects, setLocalAnnotationRects] = useState({});

  const [netboxConfig, setNetboxConfig] = useState({
    url: '',
    token: '',
    hasToken: false,
    maskedToken: '',
    autoSyncEnabled: true,
    syncIntervalSec: 10
  });
  const [netboxSyncing, setNetboxSyncing] = useState(false);

  // Load topology data once authenticated
  useEffect(() => {
    if (!currentUser) {
      setSites([]);
      setNodes([]);
      setLinks([]);
      setZones([]);
      setAnnotations([]);
      setActiveSiteId(null);
      return;
    }

    const fetchAll = async () => {
      setLoading(true);
      try {
        const [sitesResp, nodesResp, linksResp, zonesResp, annotationsResp] = await Promise.all([
          apiFetch('/sites'),
          apiFetch('/nodes'),
          apiFetch('/links'),
          apiFetch('/zones').catch(() => ({ ok: false })),
          apiFetch('/annotations').catch(() => ({ ok: false }))
        ]);

        const [sitesRes, nodesRes, linksRes] = await Promise.all([
          sitesResp.ok ? sitesResp.json() : [],
          nodesResp.ok ? nodesResp.json() : [],
          linksResp.ok ? linksResp.json() : []
        ]);
        const zonesRes = zonesResp.ok ? await zonesResp.json() : [];
        const annotationsRes = annotationsResp.ok ? await annotationsResp.json() : [];

        setSites(sitesRes || []);
        setNodes(nodesRes || []);
        setLinks(
          (linksRes || []).map((l) => ({
            type: 'standard',
            sourcePort: '',
            targetPort: '',
            capacity: '',
            label: '',
            lineStyle: 'straight',
            color: '',
            dashStyle: 'solid',
            usedBandwidth: '',
            sourceMemberPorts: '',
            targetMemberPorts: '',
            ...l
          }))
        );
        setZones(zonesRes || []);
        setAnnotations(annotationsRes || []);

        const params = new URLSearchParams(window.location.search);
        const requestedSlug = params.get('site_slug');
        const requestedId = params.get('site');
        const matchedSite = (sitesRes || []).find(
          (s) =>
            (requestedSlug && s.netboxSiteSlug === requestedSlug) ||
            (requestedId && s.id === requestedId)
        );

        let savedLastSiteId = '';
        try { savedLastSiteId = localStorage.getItem(LAST_ACTIVE_SITE_KEY) || ''; } catch (_) {}
        const rememberedSite = !matchedSite && savedLastSiteId ? (sitesRes || []).find((s) => s.id === savedLastSiteId) : null;
        if (matchedSite) setActiveSiteId(matchedSite.id);
        else if (rememberedSite) setActiveSiteId(rememberedSite.id);
        else if (sitesRes && sitesRes.length > 0) setActiveSiteId(sitesRes[0].id);

        const posMap = {};
        (nodesRes || []).forEach((n) => {
          posMap[n.id] = { x: n.x, y: n.y };
        });
        setLocalNodePositions(posMap);

        const rectMap = {};
        (zonesRes || []).forEach((z) => {
          rectMap[z.id] = { x: z.x, y: z.y, width: z.width, height: z.height };
        });
        setLocalZoneRects(rectMap);

        const annRectMap = {};
        (annotationsRes || []).forEach((a) => {
          annRectMap[a.id] = { x: a.x, y: a.y, width: a.width || 220, height: a.height || 90 };
        });
        setLocalAnnotationRects(annRectMap);

        if (currentUser.role === 'admin') {
          try {
            const nbResp = await apiFetch('/netbox/config');
            if (nbResp.ok) {
              const nbCfg = await nbResp.json();
              setNetboxConfig((prev) => ({
                ...prev,
                url: nbCfg.url || '',
                hasToken: Boolean(nbCfg.hasToken),
                maskedToken: nbCfg.maskedToken || '',
                autoSyncEnabled: nbCfg.autoSyncEnabled !== false,
                syncIntervalSec: nbCfg.syncIntervalSec || 10
              }));
            }
          } catch (_) {}
        }
      } catch (err) {
        console.error('Failed to load topology:', err);
        showToast?.('Failed to load topology data');
      } finally {
        setLoading(false);
      }
    };

    fetchAll();
  }, [currentUser, showToast]);

  // Background Auto-Sync polling: keeps canvas updated with backend NetBox auto-sync
  useEffect(() => {
    if (!currentUser) return;
    let pollTimer = null;
    let cancelled = false;

    const runPoll = async () => {
      if (window.__topoforgeIsEditing) return;
      try {
        const [nodesResp, linksResp] = await Promise.all([
          apiFetch('/nodes'),
          apiFetch('/links')
        ]);
        if (cancelled) return;
        const nodesRes = nodesResp.ok ? await nodesResp.json() : null;
        const linksRes = linksResp.ok ? await linksResp.json() : null;

        if (Array.isArray(nodesRes)) {
          setNodes((prev) => (JSON.stringify(prev) === JSON.stringify(nodesRes) ? prev : nodesRes));
          setLocalNodePositions((prev) => {
            let changed = false;
            const next = { ...prev };
            nodesRes.forEach((n) => {
              if (!next[n.id]) {
                next[n.id] = { x: n.x, y: n.y };
                changed = true;
              }
            });
            return changed ? next : prev;
          });
        }
        if (Array.isArray(linksRes)) {
          const normalized = linksRes.map((l) => ({
            type: 'standard',
            sourcePort: '',
            targetPort: '',
            capacity: '',
            label: '',
            lineStyle: 'straight',
            color: '',
            dashStyle: 'solid',
            usedBandwidth: '',
            sourceMemberPorts: '',
            targetMemberPorts: '',
            ...l
          }));
          setLinks((prev) => (JSON.stringify(prev) === JSON.stringify(normalized) ? prev : normalized));
        }
      } catch (_) {}
    };

    const startPoll = (intervalSec = 10) => {
      if (pollTimer) clearInterval(pollTimer);
      const ms = Math.min(3600, Math.max(5, Number(intervalSec) || 10)) * 1000;
      pollTimer = setInterval(runPoll, ms);
    };

    const stopPoll = () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    apiFetch('/netbox/auto-sync-status')
      .then((r) => (r.ok ? r.json() : null))
      .then((st) => {
        if (cancelled) return;
        if (st && st.enabled === false) {
          stopPoll();
        } else {
          startPoll(st?.intervalSec || 10);
        }
      })
      .catch(() => {
        if (!cancelled) startPoll(10);
      });

    const onConfigUpdated = (e) => {
      const d = e?.detail;
      if (!d) return;
      if (d.autoSyncEnabled === false) {
        stopPoll();
      } else {
        startPoll(d.syncIntervalSec || 10);
      }
    };
    window.addEventListener('netbox-config-updated', onConfigUpdated);
    // 8.4.0: a device read or a sync finished elsewhere: show it now, also when auto sync is off
    const onTopologyChanged = () => runPoll();
    window.addEventListener('topoforge:topology-changed', onTopologyChanged);

    return () => {
      cancelled = true;
      stopPoll();
      window.removeEventListener('netbox-config-updated', onConfigUpdated);
      window.removeEventListener('topoforge:topology-changed', onTopologyChanged);
    };
  }, [currentUser]);

  // Derived active-site collections
  const activeSite = useMemo(
    () => sites.find((s) => s.id === activeSiteId) || null,
    [sites, activeSiteId]
  );
  const activeNodes = useMemo(
    () => nodes.filter((n) => n.siteId === activeSiteId),
    [nodes, activeSiteId]
  );
  const activeLinks = useMemo(
    () => links.filter((l) => l.siteId === activeSiteId),
    [links, activeSiteId]
  );
  const activeZones = useMemo(
    () => zones.filter((z) => z.siteId === activeSiteId),
    [zones, activeSiteId]
  );
  const activeAnnotations = useMemo(
    () => annotations.filter((a) => a.siteId === activeSiteId),
    [annotations, activeSiteId]
  );

  // --- Site CRUD ---
  const createSite = useCallback(
    async (rawName, kind = '') => {
      if (!isAdmin) return null;
      const name = (rawName || '').trim() || `Site ${sites.length + 1}`;
      // 9.4.0: kind 'custom' = devices from any NetBox site, nothing written to NetBox
      const site = { id: generateId(), name, createdAt: Date.now(), kind: kind === 'custom' ? 'custom' : '' };

      setSites((prev) => [...prev, site]);
      setActiveSiteId(site.id);
      showToast?.(site.kind === 'custom' ? `Created custom site "${name}": add devices from NetBox` : `Created site "${name}"`);

      await apiFetch('/sites', { method: 'POST', body: JSON.stringify(site) }).catch(() => {});
      return site;
    },
    [isAdmin, sites.length, showToast]
  );

  const renameSite = useCallback(
    async (siteId, rawName) => {
      if (!isAdmin) return false;
      const name = (rawName || '').trim();
      if (!name) return false;

      try {
        const resp = await apiFetch(`/sites/${siteId}`, {
          method: 'PUT',
          body: JSON.stringify({ name })
        });
        if (!resp.ok) throw new Error('Failed to rename site');
        setSites((prev) => prev.map((s) => (s.id === siteId ? { ...s, name } : s)));
        showToast?.(`Site renamed to "${name}"`);
        return true;
      } catch (_) {
        showToast?.('Could not update site name');
        return false;
      }
    },
    [isAdmin, showToast]
  );

  const deleteSite = useCallback(
    async (siteId) => {
      if (!isAdmin || sites.length <= 1) return false;
      const target = sites.find((s) => s.id === siteId);
      const remaining = sites.filter((s) => s.id !== siteId);

      setSites(remaining);
      setNodes((prev) => prev.filter((n) => n.siteId !== siteId));
      setLinks((prev) => prev.filter((l) => l.siteId !== siteId));
      setZones((prev) => prev.filter((z) => z.siteId !== siteId));
      setAnnotations((prev) => prev.filter((a) => a.siteId !== siteId));
      if (activeSiteId === siteId) {
        setActiveSiteId(remaining[0]?.id || null);
      }
      showToast?.(`Deleted site "${target?.name || ''}"`);

      await apiFetch(`/sites/${siteId}`, { method: 'DELETE' }).catch(() => {});
      return true;
    },
    [isAdmin, sites, activeSiteId, showToast]
  );

  // --- Node CRUD ---
  const addNode = useCallback(
    async (type, rawX, rawY, customFields = null) => {
      if (!isAdmin || !activeSiteId) return null;
      const typeCount = nodes.filter((n) => n.type === type && n.siteId === activeSiteId).length + 1;
      const labelPrefix = type === 'fex' ? 'FEX' : type.charAt(0).toUpperCase() + type.slice(1);
      const node = {
        id: generateId(),
        siteId: activeSiteId,
        type,
        name: customFields?.name?.trim() || `${labelPrefix}-${typeCount}`,
        description: customFields?.description?.trim() || '',
        url: customFields?.url?.trim() || '',
        x: rawX,
        y: rawY
      };

      const payload = customFields?.createInNetbox
        ? { ...node, createInNetbox: customFields.createInNetbox }
        : node;

      try {
        const rawRes = await apiFetch('/nodes', {
          method: 'POST',
          body: JSON.stringify(payload)
        });
        const res = rawRes && typeof rawRes.json === 'function' ? await rawRes.json().catch(() => ({})) : rawRes;
        if (rawRes && rawRes.ok === false) {
          throw new Error(res?.error || 'Failed to add device');
        }

        const finalNode = res?.node ? { ...node, ...res.node } : node;
        setNodes((prev) => [...prev, finalNode]);
        setLocalNodePositions((prev) => ({ ...prev, [finalNode.id]: { x: rawX, y: rawY } }));

        if (res?.netboxSync?.status === 'created') {
          showToast?.(`Device "${finalNode.name}" created & registered in NetBox (ID #${res.netboxSync.deviceId})`);
        }

        return finalNode;
      } catch (err) {
        showToast?.(err.message || 'Failed to add device');
        return null;
      }
    },
    [isAdmin, activeSiteId, nodes, showToast]
  );

  const updateNodeDetails = useCallback(
    async (nodeId, fields) => {
      if (!isAdmin) return;
      setNodes((prev) => prev.map((n) => (n.id === nodeId ? { ...n, ...fields } : n)));
      await apiFetch(`/nodes/${nodeId}`, {
        method: 'PUT',
        body: JSON.stringify(fields)
      }).catch(() => {});
    },
    [isAdmin, showToast]
  );

  const persistNodePositions = useCallback(
    async (positionsById) => {
      if (!isAdmin) return;
      const ids = Object.keys(positionsById);
      if (ids.length === 0) return;

      setNodes((prev) =>
        prev.map((n) => (positionsById[n.id] ? { ...n, ...positionsById[n.id] } : n))
      );

      await Promise.all(
        ids.map((id) =>
          apiFetch(`/nodes/${id}`, {
            method: 'PUT',
            body: JSON.stringify(positionsById[id])
          }).catch(() => {})
        )
      );
    },
    [isAdmin]
  );

  const deleteNodes = useCallback(
    async (idsToDelete) => {
      if (!isAdmin || !idsToDelete || idsToDelete.length === 0) return;
      const idSet = new Set(idsToDelete);

      setNodes((prev) => prev.filter((n) => !idSet.has(n.id)));
      setLinks((prev) => prev.filter((l) => !idSet.has(l.sourceId) && !idSet.has(l.targetId)));

      await Promise.all(
        idsToDelete.map((id) => apiFetch(`/nodes/${id}`, { method: 'DELETE' }).catch(() => {}))
      );
    },
    [isAdmin]
  );

  // --- Remote Peer Save (Create / Update + Optional Reciprocal Link) ---
  const saveRemotePeer = useCallback(
    async (peerModalData) => {
      if (!isAdmin || !activeSiteId) return null;

      const targetSiteObj = sites.find((s) => s.id === peerModalData.remoteSiteId);
      const finalRemoteSiteName = (
        targetSiteObj?.name ||
        peerModalData.remoteSiteName ||
        'Remote Site'
      ).trim();
      const finalName = (peerModalData.name || 'Remote-Peer').trim();

      if (peerModalData.isNew) {
        const targetPeerDev = peerModalData.remoteNodeId ? nodes.find((n) => n.id === peerModalData.remoteNodeId) : null;
        const peerNode = {
          id: generateId(),
          netboxDeviceId: targetPeerDev?.netboxDeviceId || null,
          siteId: activeSiteId,
          type: 'remote_peer',
          name: finalName,
          description: peerModalData.description || '',
          url: peerModalData.url || '',
          x: peerModalData.x,
          y: peerModalData.y,
          remoteSiteId: targetSiteObj?.id || '',
          remoteSiteName: finalRemoteSiteName,
          remoteSiteSlug: targetSiteObj?.netboxSiteSlug || peerModalData.remoteSiteSlug || '',
          remoteNodeId: peerModalData.remoteNodeId || '',
          remoteDeviceType: peerModalData.remoteDeviceType || 'router'
        };

        const newNodesToAdd = [peerNode];
        const newLinksToAdd = [];

        if (peerModalData.localAnchorNodeId) {
          newLinksToAdd.push({
            id: generateId(),
            siteId: activeSiteId,
            sourceId: peerModalData.localAnchorNodeId,
            targetId: peerNode.id,
            type: 'standard',
            sourcePort: '',
            targetPort: '',
            capacity: '',
            label: 'Inter-Site'
          });
        }

        if (peerModalData.createReciprocal && targetSiteObj && peerModalData.remoteNodeId) {
          const localAnchor =
            activeNodes.find((n) => n.id === peerModalData.localAnchorNodeId) ||
            activeNodes.find((n) => n.type !== 'remote_peer');
          const targetDevice = nodes.find((n) => n.id === peerModalData.remoteNodeId);

          if (localAnchor && targetDevice && activeSite) {
            const targetPos = localNodePositions[targetDevice.id] || {
              x: targetDevice.x,
              y: targetDevice.y
            };
            const reciprocalPeer = {
              id: generateId(),
              netboxDeviceId: localAnchor.netboxDeviceId || null,
              siteId: targetSiteObj.id,
              type: 'remote_peer',
              name: localAnchor.name,
              description: `Inter-site link to ${activeSite.name}`,
              url: localAnchor.url || '',
              x: targetPos.x + 170,
              y: targetPos.y,
              remoteSiteId: activeSite.id,
              remoteSiteName: activeSite.name,
              remoteSiteSlug: activeSite.netboxSiteSlug || '',
              remoteNodeId: localAnchor.id,
              remoteDeviceType: localAnchor.type
            };
            newNodesToAdd.push(reciprocalPeer);
            newLinksToAdd.push({
              id: generateId(),
              siteId: targetSiteObj.id,
              sourceId: targetDevice.id,
              targetId: reciprocalPeer.id,
              type: 'standard',
              sourcePort: '',
              targetPort: '',
              capacity: '',
              label: 'Inter-Site'
            });
          }
        }

        setNodes((prev) => [...prev, ...newNodesToAdd]);
        setLinks((prev) => [...prev, ...newLinksToAdd]);
        setLocalNodePositions((prev) => {
          const updated = { ...prev };
          newNodesToAdd.forEach((n) => {
            updated[n.id] = { x: n.x, y: n.y };
          });
          return updated;
        });

        await Promise.all([
          ...newNodesToAdd.map((n) =>
            apiFetch('/nodes', { method: 'POST', body: JSON.stringify(n) }).catch(() => {})
          ),
          ...newLinksToAdd.map((l) =>
            apiFetch('/links', { method: 'POST', body: JSON.stringify(l) }).catch(() => {})
          )
        ]);

        showToast?.(`Added inter-site peer "${finalName}" (${finalRemoteSiteName})`);
        return peerNode.id;
      }

      const editedTargetDev = peerModalData.remoteNodeId ? nodes.find((n) => n.id === peerModalData.remoteNodeId) : null;
      const updatedFields = {
        netboxDeviceId: editedTargetDev?.netboxDeviceId || null,
        name: finalName,
        description: peerModalData.description || '',
        url: peerModalData.url || '',
        remoteSiteId: targetSiteObj?.id || '',
        remoteSiteName: finalRemoteSiteName,
        remoteSiteSlug: targetSiteObj?.netboxSiteSlug || peerModalData.remoteSiteSlug || '',
        remoteNodeId: peerModalData.remoteNodeId || '',
        remoteDeviceType: peerModalData.remoteDeviceType || 'router'
      };

      await updateNodeDetails(peerModalData.id, updatedFields);
      showToast?.('Updated remote site peer');
      return peerModalData.id;
    },
    [isAdmin, activeSiteId, activeSite, sites, nodes, activeNodes, localNodePositions, updateNodeDetails, showToast]
  );

  // --- Link CRUD ---
  const addLink = useCallback(
    async (sourceId, targetId, linkType = 'standard') => {
      if (!isAdmin || !activeSiteId || sourceId === targetId) return null;
      const poCount = activeLinks.filter((l) => l.type === 'port-channel').length + 1;
      const link = {
        id: generateId(),
        siteId: activeSiteId,
        sourceId,
        targetId,
        type: linkType,
        sourcePort: '',
        targetPort: '',
        capacity: '',
        label: linkType === 'port-channel' ? `Po${poCount}` : '',
        lineStyle: 'straight',
        color: '',
        // 9.4.0: hand-drawn links in a custom site are not in NetBox: dashed
        dashStyle: activeSite?.kind === 'custom' ? 'dashed' : 'solid',
        usedBandwidth: '',
        sourceMemberPorts: '',
        targetMemberPorts: ''
      };

      setLinks((prev) => [...prev, link]);
      const rawResp = await apiFetch('/links', { method: 'POST', body: JSON.stringify(link) }).catch(() => null);
      const res = rawResp && typeof rawResp.json === 'function' ? await rawResp.json().catch(() => null) : rawResp;
      if (res?.netboxCableId) {
        link.netboxCableId = res.netboxCableId;
        setLinks((prev) => prev.map((l) => (l.id === link.id ? { ...l, netboxCableId: res.netboxCableId } : l)));
        clearPortInterfaceCache();
      }
      return link;
    },
    [isAdmin, activeSiteId, activeLinks, activeSite?.kind]
  );

  const updateLinkDetails = useCallback(
    async (linkId, fields) => {
      if (!isAdmin) return;
      const clean = {
        type: fields.type || 'standard',
        sourcePort: fields.sourcePort?.trim() || '',
        targetPort: fields.targetPort?.trim() || '',
        capacity: fields.capacity?.trim() || '',
        label: fields.label?.trim() || '',
        lineStyle: fields.lineStyle || 'straight',
        color: fields.color || '',
        dashStyle: fields.dashStyle || 'solid',
        usedBandwidth: fields.usedBandwidth?.trim() || '',
        sourceMemberPorts: fields.sourceMemberPorts?.trim() || '',
        targetMemberPorts: fields.targetMemberPorts?.trim() || ''
      };

      setLinks((prev) => prev.map((l) => (l.id === linkId ? { ...l, ...clean } : l)));

      const rawResp = await apiFetch(`/links/${linkId}`, {
        method: 'PUT',
        body: JSON.stringify(clean)
      }).catch((err) => ({ error: err.message }));
      const res = rawResp && typeof rawResp.json === 'function' ? await rawResp.json().catch(() => ({})) : rawResp;

      if (res?.netboxCableId !== undefined) {
        setLinks((prev) =>
          prev.map((l) => (l.id === linkId ? { ...l, netboxCableId: res.netboxCableId } : l))
        );
      }

      if (res?.netboxSync?.status === 'created' || res?.netboxSync?.status === 'linked') {
        clearPortInterfaceCache();
        showToast?.(`Link saved & synced to NetBox (Cable #${res.netboxSync.cableId})`);
      } else if (res?.netboxSync?.status === 'updated') {
        clearPortInterfaceCache();
        showToast?.(`Link & NetBox Cable #${res.netboxSync.cableId} updated`);
      } else if (res?.netboxSync?.status === 'error') {
        showToast?.(`Saved locally, NetBox sync error: ${res.netboxSync.message}`);
      } else {
        showToast?.('Link properties updated');
      }
    },
    [isAdmin, showToast]
  );

  const deleteLink = useCallback(
    async (linkId) => {
      if (!isAdmin) return;
      setLinks((prev) => prev.filter((l) => l.id !== linkId));
      const rawResp = await apiFetch(`/links/${linkId}`, { method: 'DELETE' }).catch(() => null);
      const res = rawResp && typeof rawResp.json === 'function' ? await rawResp.json().catch(() => null) : rawResp;
      if (res?.netboxSync?.status === 'deleted') {
        clearPortInterfaceCache();
        showToast?.(`Link deleted & removed Cable #${res.netboxSync.cableId} from NetBox`);
      } else if (res?.netboxSync?.status === 'error') {
        showToast?.(`Deleted locally, NetBox error: ${res.netboxSync.message}`);
      }
    },
    [isAdmin, showToast]
  );

  // --- Zone CRUD ---
  const addZone = useCallback(
    async (rawX = 160, rawY = 140) => {
      if (!isAdmin || !activeSiteId) return null;
      const newZone = {
        id: generateId(),
        siteId: activeSiteId,
        title: `Zone ${activeZones.length + 1}`,
        color: 'blue',
        borderStyle: 'dashed',
        x: rawX,
        y: rawY,
        width: 280,
        height: 190
      };

      setZones((prev) => [...prev, newZone]);
      setLocalZoneRects((prev) => ({
        ...prev,
        [newZone.id]: { x: newZone.x, y: newZone.y, width: newZone.width, height: newZone.height }
      }));

      await apiFetch('/zones', { method: 'POST', body: JSON.stringify(newZone) }).catch(() => {});
      return newZone;
    },
    [isAdmin, activeSiteId, activeZones.length]
  );

  const updateZoneDetails = useCallback(
    async (zoneId, fields) => {
      if (!isAdmin) return;
      const clean = {
        title: fields.title?.trim() || 'Zone',
        color: fields.color || 'blue',
        borderStyle: fields.borderStyle || 'dashed'
      };
      setZones((prev) => prev.map((z) => (z.id === zoneId ? { ...z, ...clean } : z)));
      await apiFetch(`/zones/${zoneId}`, {
        method: 'PUT',
        body: JSON.stringify(clean)
      }).catch(() => {});
    },
    [isAdmin]
  );

  const persistZoneRect = useCallback(
    async (zoneId, rect) => {
      if (!isAdmin) return;
      setZones((prev) => prev.map((z) => (z.id === zoneId ? { ...z, ...rect } : z)));
      await apiFetch(`/zones/${zoneId}`, {
        method: 'PUT',
        body: JSON.stringify(rect)
      }).catch(() => {});
    },
    [isAdmin]
  );

  const deleteZones = useCallback(
    async (idsToDelete) => {
      if (!isAdmin || !idsToDelete || idsToDelete.length === 0) return;
      const idSet = new Set(idsToDelete);
      setZones((prev) => prev.filter((z) => !idSet.has(z.id)));

      await Promise.all(
        idsToDelete.map((id) => apiFetch(`/zones/${id}`, { method: 'DELETE' }).catch(() => {}))
      );
    },
    [isAdmin]
  );


  // --- Text Annotation CRUD ---
  const addAnnotation = useCallback(
    async (rawX = 220, rawY = 160, initialText = 'Routing / VLAN Note') => {
      if (!isAdmin || !activeSiteId) return null;
      const newAnn = {
        id: generateId(),
        siteId: activeSiteId,
        text: initialText,
        color: 'amber',
        fontSize: 13,
        borderStyle: 'solid',
        x: rawX,
        y: rawY,
        width: 220,
        height: 90
      };

      setAnnotations((prev) => [...prev, newAnn]);
      setLocalAnnotationRects((prev) => ({
        ...prev,
        [newAnn.id]: { x: newAnn.x, y: newAnn.y, width: newAnn.width, height: newAnn.height }
      }));

      await apiFetch('/annotations', { method: 'POST', body: JSON.stringify(newAnn) }).catch(() => {});
      return newAnn;
    },
    [isAdmin, activeSiteId]
  );

  const updateAnnotationDetails = useCallback(
    async (annId, fields) => {
      if (!isAdmin) return;
      const clean = {
        text: fields.text ?? '',
        color: fields.color || 'amber',
        fontSize: Number(fields.fontSize) || 13,
        borderStyle: fields.borderStyle || 'solid'
      };
      setAnnotations((prev) => prev.map((a) => (a.id === annId ? { ...a, ...clean } : a)));
      await apiFetch(`/annotations/${annId}`, {
        method: 'PUT',
        body: JSON.stringify(clean)
      }).catch(() => {});
    },
    [isAdmin]
  );

  const persistAnnotationRect = useCallback(
    async (annId, rect) => {
      if (!isAdmin) return;
      setAnnotations((prev) => prev.map((a) => (a.id === annId ? { ...a, ...rect } : a)));
      await apiFetch(`/annotations/${annId}`, {
        method: 'PUT',
        body: JSON.stringify(rect)
      }).catch(() => {});
    },
    [isAdmin]
  );

  const deleteAnnotations = useCallback(
    async (idsToDelete) => {
      if (!isAdmin || !idsToDelete || idsToDelete.length === 0) return;
      const idSet = new Set(idsToDelete);
      setAnnotations((prev) => prev.filter((a) => !idSet.has(a.id)));

      await Promise.all(
        idsToDelete.map((id) => apiFetch(`/annotations/${id}`, { method: 'DELETE' }).catch(() => {}))
      );
    },
    [isAdmin]
  );

  // --- JSON Site Import ---
  const importSiteFromJson = useCallback(
    async (file) => {
      if (!isAdmin || !file) return null;
      try {
        const text = await file.text();
        const data = JSON.parse(text);
        if (!data || !data.site?.name || !Array.isArray(data.nodes) || !Array.isArray(data.links)) {
          throw new Error('Invalid TopoForge JSON format');
        }

        const newSiteId = generateId();
        const baseName = String(data.site.name).trim() || 'Imported Site';
        const siteExists = sites.some((s) => s.name.toLowerCase() === baseName.toLowerCase());
        const finalSiteName = siteExists ? `${baseName} (Imported)` : baseName;

        const newSite = { id: newSiteId, name: finalSiteName, createdAt: Date.now() };
        const nodeIdMap = {};
        const importedNodes = data.nodes.map((n) => {
          const newNodeId = generateId();
          nodeIdMap[n.id] = newNodeId;
          return {
            id: newNodeId,
            siteId: newSiteId,
            type: n.type || 'router',
            name: n.name || 'Device',
            description: n.description || '',
            url: n.url || '',
            x: typeof n.x === 'number' ? n.x : 100,
            y: typeof n.y === 'number' ? n.y : 100,
            remoteSiteId: n.remoteSiteId || '',
            remoteSiteName: n.remoteSiteName || '',
            remoteSiteSlug: n.remoteSiteSlug || '',
            remoteNodeId: n.remoteNodeId || '',
            remoteDeviceType: n.remoteDeviceType || 'router'
          };
        });

        const importedLinks = data.links
          .filter((l) => nodeIdMap[l.sourceId] && nodeIdMap[l.targetId])
          .map((l) => ({
            id: generateId(),
            siteId: newSiteId,
            sourceId: nodeIdMap[l.sourceId],
            targetId: nodeIdMap[l.targetId],
            type: l.type || 'standard',
            sourcePort: l.sourcePort || '',
            targetPort: l.targetPort || '',
            capacity: l.capacity || '',
            label: l.label || '',
            lineStyle: l.lineStyle || 'straight',
            color: l.color || '',
            dashStyle: l.dashStyle || 'solid'
          }));

        const importedZones = (Array.isArray(data.zones) ? data.zones : []).map((z) => ({
          id: generateId(),
          siteId: newSiteId,
          title: z.title || 'Zone',
          color: z.color || 'blue',
          borderStyle: z.borderStyle || 'dashed',
          x: typeof z.x === 'number' ? z.x : 100,
          y: typeof z.y === 'number' ? z.y : 100,
          width: typeof z.width === 'number' ? z.width : 260,
          height: typeof z.height === 'number' ? z.height : 180
        }));

        setSites((prev) => [...prev, newSite]);
        setNodes((prev) => [...prev, ...importedNodes]);
        setLinks((prev) => [...prev, ...importedLinks]);
        setZones((prev) => [...prev, ...importedZones]);
        setLocalNodePositions((prev) => {
          const updated = { ...prev };
          importedNodes.forEach((n) => {
            updated[n.id] = { x: n.x, y: n.y };
          });
          return updated;
        });
        setLocalZoneRects((prev) => {
          const updated = { ...prev };
          importedZones.forEach((z) => {
            updated[z.id] = { x: z.x, y: z.y, width: z.width, height: z.height };
          });
          return updated;
        });
        setActiveSiteId(newSiteId);

        await apiFetch('/sites', { method: 'POST', body: JSON.stringify(newSite) });
        await Promise.all(
          importedNodes.map((n) => apiFetch('/nodes', { method: 'POST', body: JSON.stringify(n) }))
        );
        await Promise.all(
          importedLinks.map((l) => apiFetch('/links', { method: 'POST', body: JSON.stringify(l) }))
        );
        await Promise.all(
          importedZones.map((z) =>
            apiFetch('/zones', { method: 'POST', body: JSON.stringify(z) }).catch(() => {})
          )
        );

        showToast?.(`Imported "${finalSiteName}" (${importedNodes.length} devices)`);
        return newSite;
      } catch (_) {
        showToast?.('Failed to import JSON: Invalid file format');
        return null;
      }
    },
    [isAdmin, sites, showToast]
  );

  // --- NetBox Import & Smart Sync ---
  const applyNetboxImportedSite = useCallback(
    (data) => {
      setSites((prev) => [...prev, data.site]);
      setNodes((prev) => [...prev, ...data.nodes]);
      setLinks((prev) => [...prev, ...data.links]);
      setLocalNodePositions((prev) => {
        const updated = { ...prev };
        data.nodes.forEach((n) => {
          updated[n.id] = { x: n.x, y: n.y };
        });
        return updated;
      });
      setActiveSiteId(data.site.id);
      showToast?.(`Imported "${data.site.name}" from NetBox (${data.nodes.length} devices)`);
    },
    [showToast]
  );

  const syncActiveSiteWithNetbox = useCallback(async () => {
    if (!isAdmin || !activeSite || (!activeSite.netboxSiteId && !activeSite.netboxSiteSlug && activeSite.kind !== 'custom')) return;
    setNetboxSyncing(true);
    try {
      const resp = await apiFetch(`/netbox/sync-site/${activeSite.id}`, { method: 'POST' });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Sync failed');

      setNodes((prev) => [...prev.filter((n) => n.siteId !== activeSite.id), ...data.nodes]);
      setLinks((prev) => [...prev.filter((l) => l.siteId !== activeSite.id), ...data.links]);
      setLocalNodePositions((prev) => {
        const updated = { ...prev };
        data.nodes.forEach((n) => {
          if (!updated[n.id]) updated[n.id] = { x: n.x, y: n.y };
        });
        return updated;
      });
      showToast?.(data.custom
        ? `Refreshed "${activeSite.name}" from NetBox${data.missingNodes || data.missingLinks ? `: ${data.missingNodes || 0} device(s) and ${data.missingLinks || 0} link(s) no longer in NetBox (kept, marked)` : ''}`
        : `Synced "${activeSite.name}" with NetBox (Manual layout preserved)`);
    } catch (err) {
      showToast?.(`Sync error: ${err.message}`);
    } finally {
      setNetboxSyncing(false);
      window.dispatchEvent(new Event('topoforge:site-synced'));
    }
  }, [isAdmin, activeSite, showToast]);

  // 8.4.0: right-click > "Refresh from NetBox": reads the device's site from NetBox again (layout kept)
  const refreshNodeFromNetbox = useCallback(async (node) => {
    if (!isAdmin || !node) return;
    try {
      const resp = await apiFetch(`/netbox/sync-node/${node.id}`, { method: 'POST' });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Refresh failed');
      setNodes((prev) => [...prev.filter((n) => n.siteId !== node.siteId), ...data.nodes]);
      setLinks((prev) => [...prev.filter((l) => l.siteId !== node.siteId), ...data.links]);
      setLocalNodePositions((prev) => {
        const updated = { ...prev };
        data.nodes.forEach((n) => {
          if (!updated[n.id]) updated[n.id] = { x: n.x, y: n.y };
        });
        return updated;
      });
      const sm = data.syncStatus?.summary || {};
      const changed = (sm.nodes?.added || 0) + (sm.nodes?.updated || 0) + (sm.nodes?.removed || 0) + (sm.links?.added || 0) + (sm.links?.updated || 0) + (sm.links?.removed || 0);
      showToast?.(data.gone
        ? `"${node.name}" is no longer in this NetBox site (it stays until it has been missing for a while)`
        : `Refreshed "${node.name}" from NetBox${changed ? '' : ': no changes'}`);
    } catch (err) {
      showToast?.(`Refresh error: ${err.message}`);
    } finally {
      window.dispatchEvent(new Event('topoforge:site-synced'));
    }
  }, [isAdmin, showToast]);

  // 9.4.0: custom sites - add devices from NetBox and their connections (nothing is written to NetBox)
  const mergeCustomResult = useCallback((addedNodes = [], addedLinks = []) => {
    if (addedNodes.length) {
      setNodes((prev) => [...prev.filter((n) => !addedNodes.some((a) => a.id === n.id)), ...addedNodes]);
      setLocalNodePositions((prev) => {
        const updated = { ...prev };
        addedNodes.forEach((n) => { updated[n.id] = { x: n.x, y: n.y }; });
        return updated;
      });
    }
    if (addedLinks.length) {
      setLinks((prev) => [...prev.filter((l) => !addedLinks.some((a) => a.id === l.id)), ...addedLinks.map((l) => ({
        type: 'standard', sourcePort: '', targetPort: '', capacity: '', label: '', lineStyle: 'straight', color: '', dashStyle: 'solid',
        usedBandwidth: '', sourceMemberPorts: '', targetMemberPorts: '', ...l
      }))]);
    }
  }, []);

  const customAddDevices = useCallback(async (siteId, deviceIds, at = {}) => {
    if (!isAdmin) return null;
    const resp = await apiFetch(`/sites/${siteId}/custom/devices`, { method: 'POST', body: JSON.stringify({ deviceIds, x: at.x, y: at.y }) });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    mergeCustomResult(data.added || [], []);
    return data;
  }, [isAdmin, mergeCustomResult]);

  const customAddConnections = useCallback(async (siteId, nodeId, keys) => {
    if (!isAdmin) return null;
    const resp = await apiFetch(`/sites/${siteId}/custom/nodes/${nodeId}/connections`, { method: 'POST', body: JSON.stringify({ keys }) });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    mergeCustomResult(data.nodes || [], data.links || []);
    return data;
  }, [isAdmin, mergeCustomResult]);

  return {
    customAddDevices,
    customAddConnections,
    sites,
    nodes,
    links,
    zones,
    annotations,
    activeSiteId,
    setActiveSiteId,
    activeSite,
    activeNodes,
    activeLinks,
    activeZones,
    activeAnnotations,
    loading,
    setNodes,
    setLinks,
    setZones,
    setAnnotations,
    localNodePositions,
    setLocalNodePositions,
    localZoneRects,
    setLocalZoneRects,
    localAnnotationRects,
    setLocalAnnotationRects,
    netboxConfig,
    setNetboxConfig,
    netboxSyncing,
    createSite,
    renameSite,
    deleteSite,
    addNode,
    updateNodeDetails,
    persistNodePositions,
    deleteNodes,
    saveRemotePeer,
    addLink,
    updateLinkDetails,
    deleteLink,
    addZone,
    updateZoneDetails,
    persistZoneRect,
    deleteZones,
    addAnnotation,
    updateAnnotationDetails,
    persistAnnotationRect,
    deleteAnnotations,
    importSiteFromJson,
    applyNetboxImportedSite,
    syncActiveSiteWithNetbox,
    refreshNodeFromNetbox
  };
}
