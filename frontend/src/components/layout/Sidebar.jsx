import React from 'react';
import { ChevronLeft, ChevronRight, StickyNote } from 'lucide-react';
import { DEVICE_TYPES, ZoneBoxIcon, RemotePeerIcon } from '../icons/DeviceIcons';

export default function Sidebar({
  isOpen,
  onToggle,
  onDragStart,
  onAddRemotePeer,
  onAddZone,
  onAddAnnotation
}) {
  return (
    <aside
      className={`${
        isOpen ? 'w-56 md:w-64' : 'w-16'
      } border-r border-neutral-800 bg-[#252526] flex flex-col shrink-0 z-10 transition-all duration-300 ease-in-out`}
    >
      <div
        className={`p-3 border-b border-neutral-800 flex items-center ${
          isOpen ? 'justify-between px-4' : 'justify-center'
        }`}
      >
        {isOpen && (
          <div className="overflow-hidden">
            <h3 className="text-xs font-semibold text-neutral-500 uppercase tracking-wider whitespace-nowrap">
              Nodes Palette
            </h3>
            <p className="text-[11px] text-neutral-600 mt-1 whitespace-nowrap">
              Drag and drop into the canvas
            </p>
          </div>
        )}
        <button
          onClick={onToggle}
          className="p-1.5 text-neutral-400 hover:text-white hover:bg-neutral-800 rounded-lg transition-colors shrink-0"
          title={isOpen ? 'Collapse Sidebar' : 'Expand Sidebar'}
        >
          {isOpen ? <ChevronLeft className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        </button>
      </div>

      <div className={`${isOpen ? 'p-3' : 'p-2'} space-y-2 overflow-y-auto flex-1`}>
        {DEVICE_TYPES.map((device) => {
          const Icon = device.icon;
          return (
            <div
              key={device.type}
              draggable
              onDragStart={(e) => onDragStart(e, device.type)}
              title={device.label}
              className={`flex items-center ${
                isOpen ? 'gap-4 p-2.5' : 'justify-center p-2'
              } bg-[#1e1e1e] border border-neutral-800/50 rounded-xl hover:border-neutral-700 hover:bg-neutral-800 transition-all cursor-grab active:cursor-grabbing group`}
            >
              <div className={`${isOpen ? 'w-11 h-11' : 'w-10 h-10'} flex-shrink-0`}>
                <Icon />
              </div>
              {isOpen && (
                <span className="font-medium text-sm text-neutral-300 group-hover:text-neutral-100 whitespace-nowrap">
                  {device.label}
                </span>
              )}
            </div>
          );
        })}

        <div className="pt-2 mt-2 border-t border-neutral-800 space-y-2">
          {isOpen && (
            <p className="text-[10px] font-semibold text-neutral-500 uppercase tracking-wider px-1 mb-1">
              Inter-Site & Zones
            </p>
          )}

          <div
            draggable
            onDragStart={(e) => onDragStart(e, 'remote_peer')}
            onClick={onAddRemotePeer}
            title="Remote Site Peer (Link a device from another site)"
            className={`flex items-center ${
              isOpen ? 'gap-4 p-2.5' : 'justify-center p-2'
            } bg-[#1e1e1e] border border-dashed border-cyan-500/45 rounded-xl hover:border-cyan-400 hover:bg-neutral-800 transition-all cursor-grab active:cursor-grabbing group`}
          >
            <div className={`${isOpen ? 'w-11 h-11' : 'w-10 h-10'} flex-shrink-0`}>
              <RemotePeerIcon />
            </div>
            {isOpen && (
              <div className="overflow-hidden">
                <span className="font-medium text-sm text-cyan-300 group-hover:text-cyan-200 block whitespace-nowrap">
                  Remote Site Peer
                </span>
                <span className="text-[10px] text-neutral-500 block whitespace-nowrap">
                  Inter-site link connector
                </span>
              </div>
            )}
          </div>

          <div
            draggable
            onDragStart={(e) => onDragStart(e, 'zone_box')}
            onClick={onAddZone}
            title="Zone Box (Drag or Click to add boundary area)"
            className={`flex items-center ${
              isOpen ? 'gap-4 p-2.5' : 'justify-center p-2'
            } bg-[#1e1e1e] border border-dashed border-blue-500/40 rounded-xl hover:border-blue-400 hover:bg-neutral-800 transition-all cursor-grab active:cursor-grabbing group`}
          >
            <div className={`${isOpen ? 'w-11 h-11' : 'w-10 h-10'} flex-shrink-0`}>
              <ZoneBoxIcon />
            </div>
            {isOpen && (
              <div className="overflow-hidden">
                <span className="font-medium text-sm text-blue-300 group-hover:text-blue-200 block whitespace-nowrap">
                  Zone Box
                </span>
                <span className="text-[10px] text-neutral-500 block whitespace-nowrap">
                  Drag or click to add
                </span>
              </div>
            )}
          </div>

          <div
            draggable
            onDragStart={(e) => onDragStart(e, 'text_note')}
            onClick={onAddAnnotation}
            title="Text Annotation (Drag or Click to add VLAN/Routing notes)"
            className={`flex items-center ${
              isOpen ? 'gap-4 p-2.5' : 'justify-center p-2'
            } bg-[#1e1e1e] border border-dashed border-amber-500/45 rounded-xl hover:border-amber-400 hover:bg-neutral-800 transition-all cursor-grab active:cursor-grabbing group`}
          >
            <div className={`${isOpen ? 'w-11 h-11' : 'w-10 h-10'} flex-shrink-0 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center`}>
              <StickyNote className="w-5 h-5 text-amber-400" />
            </div>
            {isOpen && (
              <div className="overflow-hidden">
                <span className="font-medium text-sm text-amber-300 group-hover:text-amber-200 block whitespace-nowrap">
                  Text Note
                </span>
                <span className="text-[10px] text-neutral-500 block whitespace-nowrap">
                  VLAN & routing labels
                </span>
              </div>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}
