import React, { useEffect, useRef, useState } from 'react';
import { Bell } from 'lucide-react';
import { apiFetch } from '../../api/client';

// Phase 6: open Device Discovery alerts, in the top bar (admins)
export default function AlertsBell({ onOpen }) {
  const [sum, setSum] = useState(null);
  const timer = useRef(null);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const r = await apiFetch('/discovery/alerts/summary');
        if (r.ok && alive) setSum(await r.json());
      } catch (_) {
        /* offline */
      }
    };
    load();
    timer.current = setInterval(load, 30000);
    const now = () => load();
    window.addEventListener('topoforge:alerts', now);
    window.addEventListener('topoforge:topology-changed', now);
    return () => {
      alive = false;
      clearInterval(timer.current);
      window.removeEventListener('topoforge:alerts', now);
      window.removeEventListener('topoforge:topology-changed', now);
    };
  }, []);
  const n = sum?.open || 0;
  const s = sum?.bySeverity || {};
  const tone = s.error ? 'bg-red-500 text-white' : s.warning ? 'bg-amber-400 text-black' : 'bg-sky-500 text-white';
  return (
    <button
      type="button"
      onClick={onOpen}
      className="relative flex items-center px-2 py-1.5 bg-[#1e1e1e] hover:bg-neutral-800 border border-neutral-800 rounded-lg text-neutral-300 hover:text-white transition-colors"
      title={n ? `${n} open alert(s): ${s.error || 0} error, ${s.warning || 0} warning, ${s.info || 0} info` : 'Device Discovery alerts: none open'}
      data-testid="alerts-bell"
    >
      <Bell className={`w-3.5 h-3.5 ${n ? '' : 'text-neutral-500'}`} />
      {n > 0 && (
        <span className={`absolute -top-1.5 -right-1.5 min-w-[16px] h-4 px-1 rounded-full text-[10px] font-bold leading-4 text-center ${tone}`} data-testid="alerts-count">
          {n > 99 ? '99+' : n}
        </span>
      )}
    </button>
  );
}
