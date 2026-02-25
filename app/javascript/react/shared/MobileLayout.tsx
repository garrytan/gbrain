import React, { useEffect, useRef, useCallback } from 'react';

// ─── MobileOverlay ──────────────────────────────────────────────
//
// Unified overlay component using native <dialog>.
//
//   mode="drawer"       mode="fullscreen"
//   ┌──────┐            ┌─────────────────┐
//   │ 280px│            │   full screen   │
//   │ left │            │   w-full h-full │
//   │ panel│            │                 │
//   └──────┘            └─────────────────┘
//
// Both get: ::backdrop, escape key, focus trapping from <dialog>.

interface MobileOverlayProps {
  open: boolean;
  onClose: () => void;
  title: string;
  mode: 'drawer' | 'fullscreen';
  children: React.ReactNode;
  headerClassName?: string;
  contentClassName?: string;
}

export function MobileOverlay({ open, onClose, title, mode, children, headerClassName, contentClassName }: MobileOverlayProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  // Native <dialog> fires 'close' on escape — sync our state
  const handleClose = useCallback(() => {
    onClose();
  }, [onClose]);

  // Backdrop click: <dialog> click target is the dialog itself when clicking backdrop
  const handleClick = useCallback((e: React.MouseEvent<HTMLDialogElement>) => {
    if (e.target === dialogRef.current) {
      onClose();
    }
  }, [onClose]);

  const isDrawer = mode === 'drawer';

  return (
    <dialog
      ref={dialogRef}
      onClose={handleClose}
      onClick={handleClick}
      className="p-0 border-0 bg-transparent"
      style={{
        position: 'fixed',
        ...(isDrawer
          ? { left: 0, top: 0, bottom: 0, width: '280px', maxWidth: '85vw', height: '100%', maxHeight: '100%', margin: 0 }
          : { inset: 0, width: '100%', height: '100%', maxWidth: '100%', maxHeight: '100%', margin: 0 }),
      }}
    >
      <div className={`flex flex-col h-full ${contentClassName || 'bg-white'}`} style={isDrawer ? { boxShadow: '4px 0 12px rgba(0,0,0,0.15)' } : undefined}>
        {/* Header */}
        <div className={`flex items-center justify-between px-3 py-2.5 border-b shrink-0 ${headerClassName || 'border-gray-200 bg-[#fafafa]'}`}>
          <span className={`text-[13px] font-semibold truncate ${headerClassName ? '' : 'text-gray-600'}`}>{title}</span>
          <button
            onClick={onClose}
            className={`text-xl leading-none bg-transparent border-0 cursor-pointer p-1 ml-2 ${headerClassName ? 'hover:opacity-70' : 'text-gray-400 hover:text-gray-600'}`}
            aria-label="Close"
          >
            &times;
          </button>
        </div>
        {/* Content */}
        <div className="flex-1 overflow-y-auto">
          {children}
        </div>
      </div>
    </dialog>
  );
}

// ─── MobileHeaderBar ────────────────────────────────────────────
//
// Top bar for mobile: [☰ hamburger]  [title]  [ⓘ info]

interface MobileHeaderBarProps {
  title: string;
  onOpenSidebar: () => void;
  onOpenInfo: () => void;
}

export function MobileHeaderBar({ title, onOpenSidebar, onOpenInfo }: MobileHeaderBarProps) {
  return (
    <div className="flex items-center justify-between px-3 py-2 border-b border-gray-200 bg-[#fafafa] shrink-0">
      <button
        onClick={onOpenSidebar}
        className="p-1.5 text-gray-500 hover:text-gray-700 bg-transparent border-0 cursor-pointer"
        aria-label="Open list"
        data-testid="mobile-hamburger"
      >
        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 6h16M4 12h16M4 18h16" />
        </svg>
      </button>
      <span className="text-[13px] font-semibold text-gray-600 truncate mx-2">{title}</span>
      <button
        onClick={onOpenInfo}
        className="p-1.5 text-gray-500 hover:text-gray-700 bg-transparent border-0 cursor-pointer"
        aria-label="Show context"
        data-testid="mobile-info"
      >
        <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
      </button>
    </div>
  );
}
