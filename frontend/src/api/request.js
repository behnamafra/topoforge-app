import { apiFetch } from './client';

/**
 * JSON API helper: makeApi('/discovery')('/targets', { method: 'POST', body: {...} }).
 * The body is sent as JSON; an error answer throws Error(<the server's "error"> or "HTTP <status>").
 */
export function makeApi(prefix = '') {
  return async function api(path, options = {}) {
    const resp = await apiFetch(`${prefix}${path}`, { ...options, body: options.body ? JSON.stringify(options.body) : undefined });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    return data;
  };
}

/** GET a JSON answer from any /api path */
export const getJson = makeApi('');
export const discoveryApi = makeApi('/discovery');
export const configsApi = makeApi('/configs');
export const websshApi = makeApi('/webssh');
