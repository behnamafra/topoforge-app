import React, { useState, useEffect, useCallback } from 'react';
import { Users, X, Plus, Shield, Eye, KeyRound, Trash2, Check, Clock, LogOut } from 'lucide-react';
import { apiFetch } from '../../api/client';

export default function UsersModal({
  isOpen,
  currentUser,
  setCurrentUser,
  showToast,
  onClose,
  onSessionSettingsChange
}) {
  const [usersList, setUsersList] = useState([]);
  const [loading, setLoading] = useState(false);

  // Create user states
  const [newUsername, setNewUsername] = useState('');
  const [newUserPassword, setNewUserPassword] = useState('');
  const [newUserConfirmPassword, setNewUserConfirmPassword] = useState('');
  const [newUserRole, setNewUserRole] = useState('viewer');

  // Password reset states
  const [resetPwUserId, setResetPwUserId] = useState(null);
  const [resetPwValue, setResetPwValue] = useState('');
  const [resetPwConfirmValue, setResetPwConfirmValue] = useState('');

  // Sign-out after inactivity (minutes, 0 = never)
  const [idleMinutes, setIdleMinutes] = useState('');
  const [idleSaved, setIdleSaved] = useState(null);
  const [idleSaving, setIdleSaving] = useState(false);

  const loadSessionSettings = useCallback(async () => {
    try {
      const resp = await apiFetch('/auth/session-settings');
      if (resp.ok) {
        const data = await resp.json();
        setIdleMinutes(String(data.idleMinutes));
        setIdleSaved(data.idleMinutes);
      }
    } catch (_) {}
  }, []);

  const handleSaveIdle = async (e) => {
    e.preventDefault();
    const n = Number(idleMinutes);
    if (!Number.isInteger(n) || n < 0 || n > 1440 || (n > 0 && n < 5)) {
      return showToast('Enter 0 (never) or 5 to 1440 minutes');
    }
    setIdleSaving(true);
    try {
      const resp = await apiFetch('/auth/session-settings', {
        method: 'PUT',
        body: JSON.stringify({ idleMinutes: n })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Failed to save');
      setIdleSaved(data.idleMinutes);
      setIdleMinutes(String(data.idleMinutes));
      onSessionSettingsChange?.({ idleMinutes: data.idleMinutes });
      showToast(data.idleMinutes === 0 ? 'Sign-out after inactivity turned off' : `Users are signed out after ${data.idleMinutes} min of inactivity`);
    } catch (err) {
      showToast(err.message);
    } finally {
      setIdleSaving(false);
    }
  };

  const loadUsers = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await apiFetch('/users');
      if (resp.ok) {
        setUsersList(await resp.json());
      }
    } catch (_) {
      showToast('Failed to load users list');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    if (isOpen) {
      setResetPwUserId(null);
      setResetPwValue('');
      setResetPwConfirmValue('');
      setNewUserConfirmPassword('');
      loadUsers();
      loadSessionSettings();
    }
  }, [isOpen, loadUsers, loadSessionSettings]);

  if (!isOpen) return null;

  const newPwMismatch =
    newUserConfirmPassword.length > 0 && newUserPassword !== newUserConfirmPassword;
  const newPwMatched =
    newUserPassword.length >= 4 && newUserPassword === newUserConfirmPassword;

  const resetPwMismatch =
    resetPwConfirmValue.length > 0 && resetPwValue !== resetPwConfirmValue;
  const resetPwMatched =
    resetPwValue.trim().length >= 4 && resetPwValue === resetPwConfirmValue;

  const handleCreateUser = async (e) => {
    e.preventDefault();
    const uname = newUsername.trim();
    if (uname.length < 2) return showToast('Username must be at least 2 characters');
    if (newUserPassword.length < 4) return showToast('Password must be at least 4 characters');
    if (newUserPassword !== newUserConfirmPassword) {
      return showToast('Passwords do not match');
    }

    try {
      const resp = await apiFetch('/users', {
        method: 'POST',
        body: JSON.stringify({
          username: uname,
          password: newUserPassword,
          confirmPassword: newUserConfirmPassword,
          role: newUserRole
        })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Could not create user');

      setUsersList((prev) => [...prev, data.user]);
      setNewUsername('');
      setNewUserPassword('');
      setNewUserConfirmPassword('');
      setNewUserRole('viewer');
      showToast(`Created ${data.user.role} account "${data.user.username}"`);
    } catch (err) {
      showToast(err.message);
    }
  };

  const handleToggleRole = async (userObj) => {
    const nextRole = userObj.role === 'admin' ? 'viewer' : 'admin';
    try {
      const resp = await apiFetch(`/users/${userObj.id}`, {
        method: 'PUT',
        body: JSON.stringify({ role: nextRole })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Could not update role');

      setUsersList((prev) =>
        prev.map((u) => (u.id === userObj.id ? { ...u, role: nextRole } : u))
      );
      if (userObj.id === currentUser.id) {
        setCurrentUser((prev) => ({ ...prev, role: nextRole }));
        if (nextRole !== 'admin') onClose();
      }
      showToast(`Changed "${userObj.username}" to ${nextRole}`);
    } catch (err) {
      showToast(err.message);
    }
  };

  const handleResetPassword = async (userId) => {
    if (resetPwValue.trim().length < 4) {
      return showToast('Password must be at least 4 characters');
    }
    if (resetPwValue !== resetPwConfirmValue) {
      return showToast('New password and confirmation do not match');
    }

    try {
      const resp = await apiFetch(`/users/${userId}`, {
        method: 'PUT',
        body: JSON.stringify({
          password: resetPwValue,
          confirmPassword: resetPwConfirmValue
        })
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Could not update password');

      setResetPwUserId(null);
      setResetPwValue('');
      setResetPwConfirmValue('');
      showToast(data.sessionsEnded ? `Password updated · ${data.sessionsEnded} session(s) signed out` : 'Password updated successfully');
      loadUsers();
    } catch (err) {
      showToast(err.message);
    }
  };

  // 9.6.0: sign a user out on every device (never this browser's own session)
  const handleEndSessions = async (userObj) => {
    const self = userObj.id === currentUser.id;
    if (!window.confirm(self ? 'Sign out your other devices? This browser stays signed in.' : `Sign "${userObj.username}" out on every device?`)) return;
    try {
      const resp = await apiFetch(`/users/${userObj.id}/end-sessions`, { method: 'POST' });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Could not end sessions');
      showToast(`${data.ended} session(s) signed out`);
      loadUsers();
    } catch (err) {
      showToast(err.message);
    }
  };

  const handleDeleteUser = async (userObj) => {
    if (userObj.id === currentUser.id) return;
    try {
      const resp = await apiFetch(`/users/${userObj.id}`, { method: 'DELETE' });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'Could not delete user');

      setUsersList((prev) => prev.filter((u) => u.id !== userObj.id));
      showToast(`Deleted user "${userObj.username}"`);
    } catch (err) {
      showToast(err.message);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/65 backdrop-blur-sm flex items-center justify-center z-[115] p-4">
      <div className="bg-neutral-900 border border-neutral-800 rounded-2xl shadow-2xl w-full max-w-2xl overflow-hidden flex flex-col max-h-[85vh]">
        <div className="px-6 py-4 border-b border-neutral-800 bg-[#252526] flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-blue-500/15 text-blue-400">
              <Users className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-semibold text-white">User & Permission Management</h3>
              <p className="text-xs text-neutral-400">
                Admins can modify topologies & manage accounts • Viewers have Read-Only access
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-5 overflow-y-auto">
          <form
            onSubmit={handleSaveIdle}
            className="p-4 bg-[#1e1e1e] border border-neutral-800 rounded-xl flex flex-wrap items-end gap-3"
          >
            <div className="flex-1 min-w-[220px]">
              <label htmlFor="idle-minutes" className="flex items-center gap-1.5 text-[11px] text-neutral-400 mb-1">
                <Clock className="w-3.5 h-3.5" />
                Sign out after inactivity (minutes)
              </label>
              <input
                id="idle-minutes"
                type="number"
                min="0"
                max="1440"
                step="1"
                value={idleMinutes}
                onChange={(e) => setIdleMinutes(e.target.value)}
                className="w-full px-3 py-2 bg-neutral-900 border border-neutral-700 rounded-lg text-xs text-white focus:outline-none focus:border-blue-500"
              />
              <p className="mt-1 text-[10.5px] text-neutral-500">
                Applies to all users. No keyboard, mouse or touch input for this long signs them out; 0 = never (for wall displays).
              </p>
            </div>
            <button
              type="submit"
              disabled={idleSaving || idleMinutes === '' || Number(idleMinutes) === idleSaved}
              className="px-3.5 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white rounded-lg text-xs font-semibold"
            >
              {idleSaving ? 'Saving...' : 'Save'}
            </button>
          </form>

          <form
            onSubmit={handleCreateUser}
            className="p-4 bg-[#1e1e1e] border border-neutral-800 rounded-xl space-y-3"
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] text-neutral-400 mb-1">Username</label>
                <input
                  type="text"
                  required
                  placeholder="e.g. noc_viewer"
                  value={newUsername}
                  onChange={(e) => setNewUsername(e.target.value)}
                  className="w-full px-3 py-2 bg-neutral-900 border border-neutral-700 rounded-lg text-xs text-white focus:outline-none focus:border-blue-500"
                />
              </div>
              <div>
                <label className="block text-[11px] text-neutral-400 mb-1">Role</label>
                <select
                  value={newUserRole}
                  onChange={(e) => setNewUserRole(e.target.value)}
                  className="w-full px-3 py-2 bg-neutral-900 border border-neutral-700 rounded-lg text-xs text-white focus:outline-none focus:border-blue-500"
                >
                  <option value="viewer">Viewer (Read-Only)</option>
                  <option value="admin">Admin (Full Access)</option>
                </select>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
              <div>
                <label className="block text-[11px] text-neutral-400 mb-1">Password</label>
                <input
                  type="password"
                  required
                  placeholder="Min 4 chars"
                  value={newUserPassword}
                  onChange={(e) => setNewUserPassword(e.target.value)}
                  className="w-full px-3 py-2 bg-neutral-900 border border-neutral-700 rounded-lg text-xs text-white focus:outline-none focus:border-blue-500"
                />
              </div>
              <div>
                <label className="block text-[11px] text-neutral-400 mb-1 flex items-center justify-between">
                  <span>Confirm Password</span>
                  {newPwMismatch && <span className="text-[10px] text-red-400">Mismatch</span>}
                  {newPwMatched && <span className="text-[10px] text-emerald-400">Matched</span>}
                </label>
                <input
                  type="password"
                  required
                  placeholder="Re-enter password"
                  value={newUserConfirmPassword}
                  onChange={(e) => setNewUserConfirmPassword(e.target.value)}
                  className={`w-full px-3 py-2 bg-neutral-900 border rounded-lg text-xs text-white focus:outline-none ${
                    newPwMismatch
                      ? 'border-red-500/70 focus:border-red-500'
                      : newPwMatched
                      ? 'border-emerald-500/60 focus:border-emerald-500'
                      : 'border-neutral-700 focus:border-blue-500'
                  }`}
                />
              </div>
              <button
                type="submit"
                disabled={newPwMismatch}
                className="py-2 px-3 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white rounded-lg text-xs font-medium flex items-center justify-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" /> Add User
              </button>
            </div>
          </form>

          <div className="space-y-2">
            {loading ? (
              <p className="text-xs text-neutral-400 text-center py-6">Loading users...</p>
            ) : (
              usersList.map((u) => (
                <div
                  key={u.id}
                  className="flex flex-wrap items-center justify-between gap-2.5 p-3.5 bg-[#1e1e1e] border border-neutral-800 rounded-xl"
                >
                  <div className="flex items-center gap-2.5">
                    {u.role === 'admin' ? (
                      <Shield className="w-4 h-4 text-blue-400" />
                    ) : (
                      <Eye className="w-4 h-4 text-amber-400" />
                    )}
                    <div>
                      <div className="text-sm font-medium text-white flex items-center gap-2">
                        <span>{u.username}</span>
                        {u.id === currentUser.id && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-neutral-800 text-neutral-400">
                            Current Session
                          </span>
                        )}
                        {u.activeSessions > 0 && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-300 border border-emerald-500/20" title="Devices or browsers this user is signed in on" data-testid="user-sessions">
                            signed in on {u.activeSessions}
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-neutral-500">
                        {u.role === 'admin'
                          ? 'Can edit topologies & manage users'
                          : 'Read-only topology & Web-SSH access'}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    {resetPwUserId === u.id ? (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <input
                          type="password"
                          autoFocus
                          placeholder="New password"
                          value={resetPwValue}
                          onChange={(e) => setResetPwValue(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleResetPassword(u.id);
                            if (e.key === 'Escape') {
                              setResetPwUserId(null);
                              setResetPwValue('');
                              setResetPwConfirmValue('');
                            }
                          }}
                          className="px-2.5 py-1 bg-neutral-900 border border-neutral-700 rounded-lg text-xs text-white w-28 sm:w-32 focus:outline-none focus:border-blue-500"
                        />
                        <input
                          type="password"
                          placeholder="Confirm password"
                          value={resetPwConfirmValue}
                          onChange={(e) => setResetPwConfirmValue(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleResetPassword(u.id);
                            if (e.key === 'Escape') {
                              setResetPwUserId(null);
                              setResetPwValue('');
                              setResetPwConfirmValue('');
                            }
                          }}
                          title={resetPwMismatch ? 'Passwords do not match' : 'Confirm new password'}
                          className={`px-2.5 py-1 bg-neutral-900 border rounded-lg text-xs text-white w-28 sm:w-32 focus:outline-none ${
                            resetPwMismatch
                              ? 'border-red-500/80 focus:border-red-500'
                              : resetPwMatched
                              ? 'border-emerald-500/70 focus:border-emerald-500'
                              : 'border-neutral-700 focus:border-blue-500'
                          }`}
                        />
                        <button
                          type="button"
                          onClick={() => handleResetPassword(u.id)}
                          disabled={resetPwMismatch || resetPwValue.trim().length < 4}
                          className="inline-flex items-center gap-1 px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-45 text-white rounded-lg text-xs font-medium transition-colors"
                          title={
                            resetPwMismatch
                              ? 'Passwords do not match'
                              : 'Save new password'
                          }
                        >
                          <Check className="w-3 h-3" />
                          <span>Save</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setResetPwUserId(null);
                            setResetPwValue('');
                            setResetPwConfirmValue('');
                          }}
                          className="p-1 text-neutral-400 hover:text-white"
                          title="Cancel"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ) : (
                      <>
                        <button
                          onClick={() => handleToggleRole(u)}
                          className={`px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors ${
                            u.role === 'admin'
                              ? 'bg-blue-500/15 border-blue-500/40 text-blue-300 hover:bg-blue-500/25'
                              : 'bg-amber-500/15 border-amber-500/40 text-amber-300 hover:bg-amber-500/25'
                          }`}
                          title="Click to switch role between Admin and Viewer"
                        >
                          {u.role === 'admin' ? 'Role: Admin' : 'Role: Viewer'}
                        </button>

                        <button
                          onClick={() => {
                            setResetPwUserId(u.id);
                            setResetPwValue('');
                            setResetPwConfirmValue('');
                          }}
                          className="p-1.5 bg-neutral-900 border border-neutral-700 hover:border-neutral-500 text-neutral-300 rounded-lg"
                          title="Change Password"
                        >
                          <KeyRound className="w-3.5 h-3.5" />
                        </button>

                        {(u.id === currentUser.id ? u.activeSessions > 1 : u.activeSessions > 0) && (
                          <button
                            onClick={() => handleEndSessions(u)}
                            className="p-1.5 bg-neutral-900 border border-neutral-700 hover:border-neutral-500 text-neutral-300 rounded-lg"
                            title={u.id === currentUser.id ? 'Sign out my other devices' : 'Sign out on every device'}
                            data-testid="end-sessions"
                          >
                            <LogOut className="w-3.5 h-3.5" />
                          </button>
                        )}

                        {u.id !== currentUser.id && (
                          <button
                            onClick={() => handleDeleteUser(u)}
                            className="p-1.5 bg-red-500/10 hover:bg-red-500/20 text-red-400 rounded-lg"
                            title="Delete User"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
