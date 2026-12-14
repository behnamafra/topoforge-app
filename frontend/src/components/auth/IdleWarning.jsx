import React from 'react';
import { Clock } from 'lucide-react';

/** Shown during the last minute before sign-out after inactivity. */
export default function IdleWarning({ seconds, onStay, onSignOut }) {
  if (seconds == null) return null;
  return (
    <div className="fixed inset-0 z-[200] bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
      <div role="alertdialog" aria-labelledby="idle-title" className="w-full max-w-sm bg-[#232326] border border-neutral-700 rounded-2xl shadow-2xl p-6 text-neutral-200">
        <div className="flex items-center gap-3 mb-3">
          <div className="p-2 rounded-xl bg-amber-500/15 text-amber-400">
            <Clock className="w-5 h-5" />
          </div>
          <h2 id="idle-title" className="text-base font-semibold text-white">Are you still there?</h2>
        </div>
        <p className="text-sm text-neutral-400">
          You will be signed out in{' '}
          <span className="font-semibold text-white tabular-nums">{seconds}</span>{' '}
          {seconds === 1 ? 'second' : 'seconds'} because of inactivity.
        </p>
        <div className="mt-5 flex gap-2 justify-end">
          <button
            onClick={onSignOut}
            className="px-3.5 py-2 text-xs rounded-lg border border-neutral-700 text-neutral-300 hover:bg-neutral-800"
          >
            Sign out now
          </button>
          <button
            autoFocus
            onClick={onStay}
            className="px-3.5 py-2 text-xs rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-semibold"
          >
            Stay signed in
          </button>
        </div>
      </div>
    </div>
  );
}
