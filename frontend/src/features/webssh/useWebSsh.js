import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../api/client';

export function useWebSsh({ currentUser }) {
  const [sshSessions, setSshSessions] = useState(() => {
    try {
      const raw = localStorage.getItem('topoforge_web_ssh_tabs_v1');
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed?.sessions) ? parsed.sessions : [];
    } catch (_) {
      return [];
    }
  });
  const [webSshSettingsOpen, setWebSshSettingsOpen] = useState(false);
  const [webSshAllowed, setWebSshAllowed] = useState(false);
  const [activeSshSessionId, setActiveSshSessionId] = useState(() => {
    try {
      const raw = localStorage.getItem('topoforge_web_ssh_tabs_v1');
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed?.activeSessionId || null;
    } catch (_) {
      return null;
    }
  });
  const [isSshMinimized, setIsSshMinimized] = useState(() => {
    try {
      const raw = localStorage.getItem('topoforge_web_ssh_tabs_v1');
      const parsed = raw ? JSON.parse(raw) : null;
      return Boolean(parsed?.isMinimized);
    } catch (_) {
      return false;
    }
  });

  useEffect(() => {
    try {
      if (sshSessions.length === 0) {
        localStorage.removeItem('topoforge_web_ssh_tabs_v1');
      } else {
        const compactSessions = sshSessions.map((s) => ({
          id: s.id,
          node: s.node
            ? {
                id: s.node.id,
                name: s.node.name,
                type: s.node.type,
                siteId: s.node.siteId,
                netboxIp: s.node.netboxIp || '',
                url: s.node.url || '',
                description: s.node.description || ''
              }
            : null
        }));
        localStorage.setItem(
          'topoforge_web_ssh_tabs_v1',
          JSON.stringify({
            sessions: compactSessions,
            activeSessionId: activeSshSessionId,
            isMinimized: isSshMinimized
          })
        );
      }
    } catch (_) {}
  }, [sshSessions, activeSshSessionId, isSshMinimized]);

  // Whether this user may use Web-SSH (admins always; viewers only when an admin enabled it)
  const refreshWebSshAccess = useCallback(async () => {
    if (!currentUser) {
      setWebSshAllowed(false);
      return;
    }
    try {
      const resp = await apiFetch('/webssh/status');
      const data = await resp.json().catch(() => ({}));
      const allowed = resp.ok && data.allowed === true;
      setWebSshAllowed(allowed);
      if (!allowed) {
        setSshSessions([]);
        setActiveSshSessionId(null);
      }
    } catch (_) {
      setWebSshAllowed(false);
    }
  }, [currentUser]);

  useEffect(() => {
    refreshWebSshAccess();
  }, [refreshWebSshAccess]);

  const handleOpenWebSsh = useCallback((node = null) => {
    const id = `ssh-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setSshSessions((prev) => [...prev, { id, node }]);
    setActiveSshSessionId(id);
    setIsSshMinimized(false);
  }, []);

  const handleCloseSshSession = useCallback((sessionId) => {
    setSshSessions((prev) => {
      const next = prev.filter((s) => s.id !== sessionId);
      setActiveSshSessionId((currActive) => {
        if (currActive !== sessionId) return currActive;
        return next.length > 0 ? next[next.length - 1].id : null;
      });
      if (next.length === 0) setIsSshMinimized(false);
      return next;
    });
  }, []);

  const handleCloseAllSshSessions = useCallback(() => {
    setSshSessions([]);
    setActiveSshSessionId(null);
    setIsSshMinimized(false);
  }, []);
  return { sshSessions, setSshSessions, webSshSettingsOpen, setWebSshSettingsOpen, webSshAllowed, activeSshSessionId, setActiveSshSessionId, isSshMinimized, setIsSshMinimized, refreshWebSshAccess, handleOpenWebSsh, handleCloseSshSession, handleCloseAllSshSessions };
}
