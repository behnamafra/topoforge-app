import React from 'react';

export default function SiteModals({
  showCreate,
  newSiteName,
  setNewSiteName,
  newSiteKind = '',
  setNewSiteKind,
  onCreateSite,
  onCloseCreate,
  editingSite,
  setEditingSite,
  onRenameSite,
  siteToDelete,
  onConfirmDeleteSite,
  onCancelDeleteSite
}) {
  return (
    <>
      {/* Create Site Modal */}
      {showCreate && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-[100] p-4">
          <div className="bg-neutral-900 border border-neutral-800 p-6 rounded-2xl shadow-2xl w-full max-w-sm">
            <h3 className="text-lg font-semibold text-white mb-4">Create New Site</h3>
            <form onSubmit={onCreateSite} className="flex flex-col gap-4">
              <input
                type="text"
                autoFocus
                placeholder="Site name (e.g., Branch Office)"
                value={newSiteName}
                onChange={(e) => setNewSiteName(e.target.value)}
                className="w-full px-4 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white placeholder-neutral-500 focus:outline-none focus:border-blue-500"
              />
              {/* 9.4.0: site type */}
              {setNewSiteKind && (
                <div className="flex flex-col gap-2" data-testid="site-kind">
                  {[
                    ['', 'Normal site', 'Draw freely; links between NetBox devices become cables in NetBox, or import a NetBox site.'],
                    ['custom', 'Custom site', 'Pick devices from every NetBox site and draw their connections. Nothing is written to NetBox.']
                  ].map(([value, label, hint]) => (
                    <label
                      key={value || 'normal'}
                      className={`flex items-start gap-2.5 p-2.5 rounded-lg border cursor-pointer transition-colors ${
                        newSiteKind === value ? 'border-blue-500/70 bg-blue-500/10' : 'border-neutral-800 hover:border-neutral-700'
                      }`}
                    >
                      <input type="radio" name="site-kind" className="mt-0.5" checked={newSiteKind === value} onChange={() => setNewSiteKind(value)} />
                      <span>
                        <span className="block text-sm text-white">{label}</span>
                        <span className="block text-[11px] text-neutral-400 leading-snug">{hint}</span>
                      </span>
                    </label>
                  ))}
                </div>
              )}
              <div className="flex justify-end gap-3 mt-2">
                <button
                  type="button"
                  onClick={onCloseCreate}
                  className="px-4 py-2 text-neutral-400 hover:text-white"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg"
                >
                  Create
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Rename Site Modal */}
      {editingSite && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center z-[100] p-4">
          <div className="bg-neutral-900 border border-neutral-800 p-6 rounded-2xl shadow-2xl w-full max-w-sm">
            <h3 className="text-lg font-semibold text-white mb-4">Rename Site</h3>
            <form onSubmit={onRenameSite} className="flex flex-col gap-4">
              <input
                type="text"
                autoFocus
                required
                placeholder="New site name"
                value={editingSite.name}
                onChange={(e) => setEditingSite({ ...editingSite, name: e.target.value })}
                className="w-full px-4 py-2 bg-neutral-800 border border-neutral-700 rounded-lg text-white focus:outline-none focus:border-blue-500"
              />
              <div className="flex justify-end gap-3 mt-2">
                <button
                  type="button"
                  onClick={() => setEditingSite(null)}
                  className="px-4 py-2 text-neutral-400 hover:text-white"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg"
                >
                  Save
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Confirm Delete Site Modal */}
      {siteToDelete && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm flex items-center justify-center z-[115] p-4">
          <div className="bg-neutral-900 border border-neutral-800 p-6 rounded-2xl shadow-2xl w-full max-w-sm">
            <h3 className="text-base font-semibold text-white mb-2">Delete Site?</h3>
            <p className="text-xs text-neutral-400 mb-5">
              Are you sure you want to permanently delete{' '}
              <strong className="text-white">{siteToDelete.name}</strong> and all its devices,
              links, and zones?
            </p>
            <div className="flex justify-end gap-2">
              <button
                onClick={onCancelDeleteSite}
                className="px-4 py-2 text-xs text-neutral-400 hover:text-white"
              >
                Cancel
              </button>
              <button
                onClick={onConfirmDeleteSite}
                className="px-4 py-2 text-xs bg-red-600 hover:bg-red-700 text-white rounded-lg font-medium"
              >
                Delete Site
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
