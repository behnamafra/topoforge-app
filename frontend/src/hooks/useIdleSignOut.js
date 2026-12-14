import { useState, useEffect, useRef, useCallback } from 'react';
import { apiFetch } from '../api/client';

// Last keyboard/mouse/touch input, shared by all open tabs of TopoForge.
export const LAST_ACTIVITY_KEY = 'topoforge_last_activity';
const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'];
const WRITE_EVERY_MS = 5 * 1000; // localStorage write throttle
const HEARTBEAT_EVERY_MS = 60 * 1000; // server is told at most once a minute
const WARN_BEFORE_MS = 60 * 1000;

const readShared = () => {
  try { return Number(localStorage.getItem(LAST_ACTIVITY_KEY)) || 0; } catch (_) { return 0; }
};

export const markSharedActivity = (now = Date.now()) => {
  try { localStorage.setItem(LAST_ACTIVITY_KEY, String(now)); } catch (_) {}
};

/**
 * Signs the user out after `idleMinutes` without keyboard, mouse or touch input in any tab.
 * Background requests (polling, sync) do not count as activity.
 * Shows a warning for the last minute: `warningSeconds` counts down, `stayActive()` resets.
 * The server enforces the same limit (plus a short grace), so closing the tab does not keep
 * a session alive.
 */
export function useIdleSignOut({ enabled, idleMinutes, onIdle, onSessionInfo }) {
  const [warningSeconds, setWarningSeconds] = useState(null);
  const lastLocal = useRef(0);
  const lastWrite = useRef(0);
  const lastBeat = useRef(0);
  const fired = useRef(false);
  const onIdleRef = useRef(onIdle);
  const onInfoRef = useRef(onSessionInfo);
  onIdleRef.current = onIdle;
  onInfoRef.current = onSessionInfo;

  const active = enabled && idleMinutes > 0;

  const markActive = useCallback(() => {
    const now = Date.now();
    lastLocal.current = now;
    if (now - lastWrite.current >= WRITE_EVERY_MS) {
      lastWrite.current = now;
      markSharedActivity(now);
    }
    if (now - lastBeat.current >= HEARTBEAT_EVERY_MS) {
      lastBeat.current = now;
      apiFetch('/auth/activity', { method: 'POST' })
        .then((r) => (r.ok ? r.json() : null))
        .then((info) => { if (info) onInfoRef.current?.(info); })
        .catch(() => {});
    }
  }, []);

  useEffect(() => {
    if (!active) {
      setWarningSeconds(null);
      return undefined;
    }
    fired.current = false;
    // a fresh page counts as activity (login or reload); /auth/me already told the server
    const now = Date.now();
    lastLocal.current = now;
    lastWrite.current = now;
    lastBeat.current = now;
    markSharedActivity(now);

    const opts = { capture: true, passive: true };
    ACTIVITY_EVENTS.forEach((ev) => window.addEventListener(ev, markActive, opts));

    const limitMs = idleMinutes * 60 * 1000;
    const tick = () => {
      if (fired.current) return;
      const last = Math.max(lastLocal.current, readShared());
      const remaining = limitMs - (Date.now() - last);
      if (remaining <= 0) {
        fired.current = true;
        setWarningSeconds(null);
        onIdleRef.current?.();
      } else if (remaining <= WARN_BEFORE_MS) {
        setWarningSeconds(Math.ceil(remaining / 1000));
      } else {
        setWarningSeconds(null);
      }
    };
    const timer = setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);

    return () => {
      ACTIVITY_EVENTS.forEach((ev) => window.removeEventListener(ev, markActive, opts));
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [active, idleMinutes, markActive]);

  const stayActive = useCallback(() => {
    lastBeat.current = 0; // tell the server now
    markActive();
    setWarningSeconds(null);
  }, [markActive]);

  return { warningSeconds, stayActive };
}
