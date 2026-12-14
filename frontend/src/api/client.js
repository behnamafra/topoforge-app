import { API_BASE, TOKEN_STORAGE_KEY } from '../constants/topology';

let onUnauthorizedCallback = null;

export const setUnauthorizedHandler = (handler) => {
  onUnauthorizedCallback = handler;
};

export const apiFetch = async (endpoint, options = {}) => {
  const token = localStorage.getItem(TOKEN_STORAGE_KEY) || '';
  const headers = { ...(options.headers || {}) };

  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  const resp = await fetch(`${API_BASE}${endpoint}`, { ...options, headers });

  if (resp.status === 401) {
    let code = '';
    try { code = (await resp.clone().json()).code || ''; } catch (_) {}
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    if (onUnauthorizedCallback) onUnauthorizedCallback(code === 'SESSION_IDLE' ? 'idle' : 'expired');
    throw new Error('Session expired. Please sign in again.');
  }

  return resp;
};
