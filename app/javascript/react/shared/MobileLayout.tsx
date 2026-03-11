import React, { useEffect, useRef, useCallback, useId } from 'react';
import { createPortal } from 'react-dom';

// ─── MobileOverlay ──────────────────────────────────────────────
//
// Unified overlay component for mobile drawers/fullscreen panels.
//
//   mode="drawer"       mode="fullscreen"
//   ┌──────┐            ┌─────────────────┐
//   │ 280px│            │   full screen   │
//   │ left │            │   w-full h-full │
//   │ panel│            │                 │
//   └──────┘            └─────────────────┘
//
// Safari's native <dialog> implementation has been unreliable on iOS,
// occasionally leaving the page inert after repeated open/close cycles.
// Render these overlays as plain portals instead of relying on the
// browser's top-layer dialog behavior.

// Attach scroll-lock state to window so it survives HMR module replacement.
// Without this, a hot-reload while an overlay is open orphans the old counter
// and the new module can never restore document.body.style.overflow.
const _w = typeof window !== 'undefined' ? window as any : {} as any;
if (_w.__scrollLock == null) _w.__scrollLock = { count: 0, overflow: '' };
if (_w.__overlayStack == null) _w.__overlayStack = [] as string[];

function lockBodyScroll() {
  if (typeof document === 'undefined') return;
  if (_w.__scrollLock.count === 0) {
    _w.__scrollLock.overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  _w.__scrollLock.count += 1;
}

function unlockBodyScroll() {
  if (typeof document === 'undefined' || _w.__scrollLock.count === 0) return;
  _w.__scrollLock.count -= 1;
  if (_w.__scrollLock.count === 0) {
    document.body.style.overflow = _w.__scrollLock.overflow;
  }
}

interface MobileOverlayProps {
  open: boolean;
  onClose: () => void;
  title: string;
  mode: 'drawer' | 'fullscreen';
  children: React.ReactNode;
  headerClassName?: string;
  contentClassName?: string;
}

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

export function MobileOverlay({ open, onClose, title, mode, children, headerClassName, contentClassName }: MobileOverlayProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const lastFocusedRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const titleId = useId();

  useEffect(() => { onCloseRef.current = onClose; });

  useEffect(() => {
    if (!open) return;

    const id = titleId;
    _w.__overlayStack.push(id);

    lockBodyScroll();
    lastFocusedRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();

    const handleEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Only the topmost overlay handles Escape
      const stack: string[] = _w.__overlayStack;
      if (stack[stack.length - 1] === id) onCloseRef.current();
    };

    window.addEventListener('keydown', handleEscape);

    return () => {
      window.removeEventListener('keydown', handleEscape);
      const stack: string[] = _w.__overlayStack;
      const idx = stack.lastIndexOf(id);
      if (idx !== -1) stack.splice(idx, 1);
      unlockBodyScroll();
      lastFocusedRef.current?.focus?.();
    };
  }, [open, titleId]);

  const handleBackdropClick = useCallback(() => {
    onCloseRef.current();
  }, []);

  const isDrawer = mode === 'drawer';
  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[1000] bg-black/35"
      onClick={handleBackdropClick}
      role="presentation"
      data-testid="mobile-overlay-backdrop"
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={e => e.stopPropagation()}
        onKeyDown={e => {
          if (e.key !== 'Tab' || !panelRef.current) return;
          const els = panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE);
          if (els.length === 0) { e.preventDefault(); return; }
          const first = els[0], last = els[els.length - 1];
          const active = document.activeElement;
          // Panel div itself has tabIndex={-1} — treat it like "before first"
          const atFirst = active === first || active === panelRef.current;
          if (e.shiftKey && atFirst) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
        }}
        className={`flex flex-col h-full ${contentClassName || 'bg-white'}`}
        style={{
          ...(isDrawer
            ? {
                width: '280px',
                maxWidth: '85vw',
                boxShadow: '4px 0 12px rgba(0,0,0,0.15)',
              }
            : {
                width: '100%',
                height: '100%',
              }),
        }}
      >
        <div className={`flex items-center justify-between px-3 py-2.5 border-b shrink-0 ${headerClassName || 'border-gray-200 bg-[#fafafa]'}`}>
          <span id={titleId} className={`text-[13px] font-semibold truncate ${headerClassName ? '' : 'text-gray-600'}`}>{title}</span>
          <button
            type="button"
            onClick={onClose}
            className={`text-xl leading-none bg-transparent border-0 cursor-pointer p-1 ml-2 ${headerClassName ? 'hover:opacity-70' : 'text-gray-400 hover:text-gray-600'}`}
            aria-label="Close"
          >
            &times;
          </button>
        </div>
        <div className="flex-1 overflow-y-auto">
          {children}
        </div>
      </div>
    </div>,
    document.body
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
