import React from 'react';

interface HelpOverlayProps {
  open: boolean;
  onClose: () => void;
  isV2: boolean;
}

const SHORTCUTS = {
  navigation: [
    { key: 'j / ↓', desc: 'Next applicant' },
    { key: 'k / ↑', desc: 'Previous applicant' },
  ],
  review: [
    { key: 'Space', desc: 'Queue draft' },
    { key: 'a', desc: 'Queue (same as Space)' },
    { key: 'x', desc: 'Skip / unskip' },
    { key: 'z', desc: 'Archive' },
    { key: 'X', desc: 'Reject' },
    { key: 'B', desc: 'Block (permanent)' },
    { key: 'r', desc: 'Regenerate' },
    { key: 'g', desc: 'Generate outreach', v2Only: true },
    { key: 'd', desc: 'Decision tab', v2Only: true },
  ],
  batch: [
    { key: 's', desc: 'Send all queued' },
    { key: 'S', desc: 'Approve without email', v1Only: true },
  ],
};

export function HelpOverlay({ open, onClose, isV2 }: HelpOverlayProps) {
  if (!open) return null;

  const renderGroup = (title: string, items: typeof SHORTCUTS.navigation) => (
    <div className="mb-3">
      <div className="text-[11px] uppercase tracking-wide text-gray-400 mb-1">{title}</div>
      {items
        .filter(s => !(isV2 && ('v1Only' in s && s.v1Only)) && !(!isV2 && ('v2Only' in s && s.v2Only)))
        .map(s => (
          <div key={s.key} className="flex justify-between text-[13px] py-0.5">
            <kbd className="font-mono bg-gray-100 px-1.5 py-0.5 rounded text-[12px] text-gray-700 min-w-[60px] text-center">{s.key}</kbd>
            <span className="text-gray-600 ml-3">{s.desc}</span>
          </div>
        ))}
    </div>
  );

  return (
    <div
      className="absolute inset-0 z-50 flex items-center justify-center bg-black/30"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-lg shadow-xl p-5 max-w-xs w-full"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex justify-between items-center mb-3">
          <span className="text-[15px] font-semibold text-gray-800">Keyboard Shortcuts</span>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-lg leading-none cursor-pointer">&times;</button>
        </div>
        {renderGroup('Navigation', SHORTCUTS.navigation)}
        {renderGroup('Review', SHORTCUTS.review)}
        {renderGroup('Batch', SHORTCUTS.batch)}
        <div className="text-[11px] text-gray-400 mt-2 text-center">Press ? or Esc to close</div>
      </div>
    </div>
  );
}
