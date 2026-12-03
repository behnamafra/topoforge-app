import { useState, useEffect, useCallback } from 'react';
import { API_BASE, TOKEN_STORAGE_KEY } from '../constants/topology';
import { setUnauthorizedHandler } from '../api/client';

export function useAuth() {
  const [currentUser, setCurrentUser] = useState(null);
  const [authChecking, setAuthChecking] = useState(true);
  const [loginError, setLoginError] = useState('');
  const [loginSubmitting, setLoginSubmitting] = useState(false);

  const logout = useCallback(() => {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    setCurrentUser(null);
    setLoginError('');
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(logout);
    return () => setUnauthorizedHandler(null);
  }, [logout]);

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
          setCurrentUser(data.user || null);
        } else {
          localStorage.removeItem(TOKEN_STORAGE_KEY);
          setCurrentUser(null);
        }
      } catch (err) {
        console.error('Auth verification failed:', err);
      } finally {
        setAuthChecking(false);
      }
    };

    verifySession();
  }, []);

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

      localStorage.setItem(TOKEN_STORAGE_KEY, data.token);
      setCurrentUser(data.user);
      return true;
    } catch (err) {
      setLoginError(err.message || 'Login failed');
      return false;
    } finally {
      setLoginSubmitting(false);
    }
  }, []);

  return {
    currentUser,
    setCurrentUser,
    isAdmin: currentUser?.role === 'admin',
    authChecking,
    loginError,
    loginSubmitting,
    login,
    logout
  };
}
