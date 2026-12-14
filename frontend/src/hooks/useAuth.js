import { useState, useEffect, useCallback, useRef } from 'react';
import { API_BASE, TOKEN_STORAGE_KEY } from '../constants/topology';
import { setUnauthorizedHandler } from '../api/client';
import { markSharedActivity } from './useIdleSignOut';

// Why the last sign-out happened, so other open tabs show the same message
const SIGNOUT_REASON_KEY = 'topoforge_signout_reason';

const noticeFor = (reason, idleMinutes) => {
  if (reason === 'idle') {
    return idleMinutes > 0
      ? `You were signed out after ${idleMinutes} minutes of inactivity.`
      : 'You were signed out after a period of inactivity.';
  }
  if (reason === 'expired') return 'Your session ended. Please sign in again.';
  return '';
};

export function useAuth() {
  const [currentUser, setCurrentUser] = useState(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [loginError, setLoginError] = useState('');
  const [loginSubmitting, setLoginSubmitting] = useState(false);

  const [idleMinutes, setIdleMinutes] = useState(0);
  const [signOutNotice, setSignOutNotice] = useState('');
  const idleRef = useRef(0);
  idleRef.current = idleMinutes;
  // set on sign-out: a request still in flight that then gets 401 must not change the message
  const signedOutRef = useRef(false);

  /**
   * reason: 'manual' (button), 'idle' (inactivity), 'expired' (server refused the token).
   * For manual and idle the server session is ended too; for expired it already is.
   */
  const logout = useCallback((reason = 'manual') => {
    const why = typeof reason === 'string' ? reason : 'manual';
    signedOutRef.current = true;
    const token = localStorage.getItem(TOKEN_STORAGE_KEY);
    if (token && why !== 'expired') {
      fetch(`${API_BASE}/auth/logout`, {
        method: 'POST',
        keepalive: true,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: why })
      }).catch(() => {});
    }
    try { localStorage.setItem(SIGNOUT_REASON_KEY, why); } catch (_) {}
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    setCurrentUser(null);
    setLoginError('');
    setSignOutNotice(noticeFor(why, idleRef.current));
  }, []);

  const applySessionInfo = useCallback((info) => {
    if (info && Number.isFinite(Number(info.idleMinutes))) setIdleMinutes(Number(info.idleMinutes));
  }, []);

  useEffect(() => {
    setUnauthorizedHandler((reason) => {
      if (signedOutRef.current) return; // already signed out; keep the first reason
      logout(reason || 'expired');
    });
    return () => setUnauthorizedHandler(null);
  }, [logout]);

  // Another tab signed out (manually or after inactivity): follow it
  useEffect(() => {
    const onStorage = (e) => {
      if (e.key !== TOKEN_STORAGE_KEY || e.newValue) return;
      let why = 'manual';
      try { why = localStorage.getItem(SIGNOUT_REASON_KEY) || 'manual'; } catch (_) {}
      signedOutRef.current = true;
      setCurrentUser((u) => {
        if (u) setSignOutNotice(noticeFor(why, idleRef.current));
        return null;
      });
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  useEffect(() => {
    const verifySession = async () => {
      const token = localStorage.getItem(TOKEN_STORAGE_KEY);
      if (!token) {
        setAuthChecking(false);
        return;
      }

      try {
        const resp = await fetch(`${API_BASE}/auth/me`, {
          headers: { Authorization: `Bearer ${token}` }
        });

        if (resp.ok) {
          const data = await resp.json();
          applySessionInfo(data.session);
          signedOutRef.current = false;
          setCurrentUser(data.user || null);
        } else {
          let code = '';
          try { code = (await resp.json()).code || ''; } catch (_) {}
          localStorage.removeItem(TOKEN_STORAGE_KEY);
          setCurrentUser(null);
          if (code === 'SESSION_IDLE') setSignOutNotice(noticeFor('idle', 0));
        }
      } catch (err) {
        console.error('Auth verification failed:', err);
      } finally {
        setAuthChecking(false);
      }
    };

    verifySession();
  }, [applySessionInfo]);

  const login = useCallback(async (username, password) => {
    setLoginError('');
    setLoginSubmitting(true);

    const trimmedUser = (username || '').trim();
    if (!trimmedUser || !password) {
      setLoginError('Please enter both username and password.');
      setLoginSubmitting(false);
      return false;
    }

    try {
      const resp = await fetch(`${API_BASE}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: trimmedUser, password })
      });
      const data = await resp.json();

      if (!resp.ok) {
        throw new Error(data.error || 'Invalid username or password');
      }

      markSharedActivity();
      localStorage.setItem(TOKEN_STORAGE_KEY, data.token);
      applySessionInfo(data.session);
      setSignOutNotice('');
      signedOutRef.current = false;
      setCurrentUser(data.user);
      return true;
    } catch (err) {
      setLoginError(err.message || 'Login failed');
      return false;
    } finally {
      setLoginSubmitting(false);
    }
  }, [applySessionInfo]);

  return {
    currentUser,
    setCurrentUser,
    isAdmin: currentUser?.role === 'admin',
    authChecking,
    loginError,
    loginSubmitting,
    login,
    logout,
    idleMinutes,
    applySessionInfo,
    signOutNotice
  };
}
