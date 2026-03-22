import { useEffect, type MutableRefObject } from 'react';

export interface KeyboardHandlers {
  handleApproveAndQueue: () => void;
  handleApproveOnly: () => void;
  handleReject: () => void;
  handleRegenerateWelcome: () => void;
  handleSkipOrUnskip: () => void;
  handleGenerateOutreach: () => void;
  handleSendOutreach: () => void;
  handleOutreachTabChange: (tab: string) => void;
  handleUnreject: () => void;
  handleQueueOutreach: () => void;
  handleSendAllQueued: () => void;
  handleArchive: () => void;
  handleBlock: () => void;
}

interface UseKeyboardShortcutsOptions {
  handlersRef: MutableRefObject<KeyboardHandlers>;
  navigateNext: () => void;
  navigatePrev: () => void;
  loadingAction: string | null;
  current: { id: number } | null;
  isInFlight: (id: number) => boolean;
  isV2: boolean;
  activeOutreachTab: string | null;
  emailReadyRef: MutableRefObject<boolean>;
  helpOverlayOpen: boolean;
  setHelpOverlayOpen: (open: boolean | ((prev: boolean) => boolean)) => void;
}

/**
 * Keyboard shortcuts for the membership review triage workflow.
 *
 *   Key     V1 Action                    V2 Action
 *   ───     ─────────                    ─────────
 *   Space   approve + queue welcome      queue draft
 *   a       approve + queue welcome      queue draft
 *   s       send all queued              send all queued
 *   S       approve without email        (no-op)
 *   x       skip / unskip               skip / unskip
 *   X       (no-op)                      reject
 *   r       regenerate welcome           regenerate outreach
 *   g       (no-op)                      generate outreach
 *   d       (no-op)                      switch to decision tab
 *   z       (no-op)                      archive
 *   B       (no-op)                      block (confirm dialog)
 *   ?       toggle help overlay          toggle help overlay
 *   j/↓     navigate down                navigate down
 *   k/↑     navigate up                  navigate up
 */
export function useKeyboardShortcuts({
  handlersRef, navigateNext, navigatePrev, loadingAction,
  current, isInFlight, isV2, activeOutreachTab, emailReadyRef,
  helpOverlayOpen, setHelpOverlayOpen,
}: UseKeyboardShortcutsOptions) {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Close help overlay on Escape
      if (e.key === 'Escape' && helpOverlayOpen) {
        e.preventDefault();
        setHelpOverlayOpen(false);
        return;
      }

      const target = e.target as HTMLElement;
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT') {
        if (e.key === 'Escape') { e.preventDefault(); target.blur(); }
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          if (isV2) { handlersRef.current.handleQueueOutreach(); }
          else { handlersRef.current.handleApproveAndQueue(); }
        }
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      // ? toggles help overlay
      if (e.key === '?') {
        e.preventDefault();
        setHelpOverlayOpen((prev: boolean) => !prev);
        return;
      }

      const isNavKey = ['j', 'k', 'ArrowDown', 'ArrowUp'].includes(e.key);
      if (!isNavKey && (loadingAction || (current && isInFlight(current.id)))) return;

      // v2: g to generate outreach
      if (isV2 && e.key === 'g' && activeOutreachTab !== 'decision') {
        e.preventDefault();
        handlersRef.current.handleGenerateOutreach();
        return;
      }

      // v2: d to jump to decision tab
      if (isV2 && e.key === 'd') {
        e.preventDefault();
        handlersRef.current.handleOutreachTabChange('decision');
        return;
      }

      switch (e.key) {
        case 'j':
        case 'ArrowDown':
          e.preventDefault();
          navigateNext();
          break;
        case 'k':
        case 'ArrowUp':
          e.preventDefault();
          navigatePrev();
          break;
        case ' ':  // Space — queue for both v1 and v2
          e.preventDefault();
          if (isV2) { handlersRef.current.handleQueueOutreach(); }
          else {
            if (!emailReadyRef.current) return;
            handlersRef.current.handleApproveAndQueue();
          }
          break;
        case 'a':  // a — version-split: v2 queues outreach, v1 approves welcome
          e.preventDefault();
          if (isV2) { handlersRef.current.handleQueueOutreach(); }
          else {
            if (!emailReadyRef.current) return;
            handlersRef.current.handleApproveAndQueue();
          }
          break;
        case 's':  // s — send all queued (unified)
          e.preventDefault();
          handlersRef.current.handleSendAllQueued();
          break;
        case 'S':  // S — v1 approve without email
          if (!isV2) {
            e.preventDefault();
            handlersRef.current.handleApproveOnly();
          }
          break;
        case 'x':
          e.preventDefault();
          handlersRef.current.handleSkipOrUnskip();
          break;
        case 'X':
          if (isV2) {
            e.preventDefault();
            handlersRef.current.handleReject();
          }
          break;
        case 'z':  // z — archive (mnemonic: zzz = sleeping/dormant)
          if (isV2) {
            e.preventDefault();
            handlersRef.current.handleArchive();
          }
          break;
        case 'B':  // B (shift) — block (most severe action)
          if (isV2) {
            e.preventDefault();
            handlersRef.current.handleBlock();
          }
          break;
        case 'r':
          e.preventDefault();
          if (isV2 && activeOutreachTab !== 'decision') {
            handlersRef.current.handleGenerateOutreach();
          } else {
            handlersRef.current.handleRegenerateWelcome();
          }
          break;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [navigateNext, navigatePrev, loadingAction, helpOverlayOpen]);
}
