import React, { useState } from 'react';
import { Network, Lock, AlertCircle, Clock } from 'lucide-react';

export default function LoginScreen({ onLogin, error, submitting, notice }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');

  const handleSubmit = async (e) => {
    e.preventDefault();
    const ok = await onLogin(username, password);
    if (ok) {
      setUsername('');
      setPassword('');
    }
  };

  return (
    <div className="min-h-screen bg-[#161618] flex items-center justify-center p-4 text-neutral-200 font-sans">
      <div className="w-full max-w-md bg-[#232326] border border-neutral-800 rounded-2xl shadow-2xl p-7">
        <div className="flex flex-col items-center text-center mb-6">
          <div className="w-14 h-14 rounded-2xl bg-blue-600/15 border border-blue-500/30 flex items-center justify-center mb-4">
            <Network className="w-8 h-8 text-blue-400" />
          </div>
          <h1 className="text-xl font-bold tracking-wider text-white">TOPOFORGE</h1>
          <p className="text-xs text-neutral-400 mt-1">
            Sign in to view or manage your network topologies
          </p>
        </div>

        {notice && !error && (
          <div className="mb-4 p-3 rounded-xl bg-amber-500/10 border border-amber-500/35 text-amber-200 text-xs flex items-center gap-2">
            <Clock className="w-4 h-4 shrink-0" />
            <span>{notice}</span>
          </div>
        )}

        {error && (
          <div className="mb-4 p-3 rounded-xl bg-red-500/10 border border-red-500/35 text-red-300 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-neutral-400 mb-1.5">Username</label>
            <input
              type="text"
              autoFocus
              required
              placeholder="Enter username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full px-3.5 py-2.5 bg-[#18181b] border border-neutral-700 rounded-xl text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-neutral-400 mb-1.5">Password</label>
            <input
              type="password"
              required
              placeholder="••••••••"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full px-3.5 py-2.5 bg-[#18181b] border border-neutral-700 rounded-xl text-sm text-white placeholder-neutral-500 focus:outline-none focus:border-blue-500"
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full py-2.5 px-4 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-xl text-sm font-semibold flex items-center justify-center gap-2 transition-colors shadow-lg shadow-blue-600/20"
          >
            <Lock className="w-4 h-4" />
            {submitting ? 'Signing in...' : 'Sign In'}
          </button>
        </form>

        <div className="mt-6 pt-4 border-t border-neutral-800/80 text-center text-[11px] text-neutral-500">
          <span>
            Engineered by{' '}
            <span className="text-neutral-300 font-medium">
              BEN-AFRA
            </span>
          </span>
        </div>
      </div>
    </div>
  );
}
