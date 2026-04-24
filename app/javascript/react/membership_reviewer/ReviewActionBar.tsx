import React from 'react';

interface ReviewActionBarProps {
  isMobile: boolean;
  isRejected: boolean;
  isSkipped: boolean;
  isArchived: boolean;
  isBlocked: boolean;
  loadingAction: string | null;
  canSkip: boolean;
  canUnskip: boolean;
  canQueue: boolean;
  canRegen: boolean;
  approvedCount: number;
  failedCount: number;
  sendFailedCount: number;
  onSkipOrUnskip: () => void;
  onApproveAndQueue: () => void;
  onApproveOnly: () => void;
  onReject: () => void;
  onRegenerateWelcome: () => void;
  onSendQueued: () => void;
  onRetryFailed: () => void;
  onUnreject: () => void;
  onArchive: () => void;
  onUnarchive: () => void;
  onBlock: () => void;
  onWelcomeCorrections?: () => void;
  hideReject?: boolean;
}

export function ReviewActionBar({
  isMobile, isRejected, isSkipped, isArchived, isBlocked, loadingAction,
  canSkip, canUnskip, canQueue, canRegen,
  approvedCount, failedCount, sendFailedCount,
  onSkipOrUnskip, onApproveAndQueue, onApproveOnly, onReject,
  onRegenerateWelcome, onSendQueued, onRetryFailed, onUnreject,
  onArchive, onUnarchive, onBlock, onWelcomeCorrections, hideReject,
}: ReviewActionBarProps) {
  const btnText = isMobile ? 'text-[11px]' : 'text-[13px]';
  const btnPad = isMobile ? 'px-2 py-1' : 'px-3 py-1.5';

  return (
    <div className={`flex gap-1.5 px-3 py-2 flex-wrap shrink-0 border-t border-[var(--fog-dark,#d1d5db)] bg-[#fafafa]${isMobile ? ' pb-8' : ''}`}>
      {isBlocked ? (
        <span className={`${btnPad} ${btnText} text-gray-400 italic`}>Blocked (permanent)</span>
      ) : isArchived ? (
        <button
          onClick={onUnarchive}
          disabled={!!loadingAction}
          className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
        >
          Unarchive
        </button>
      ) : isRejected ? (
        <>
          <button
            onClick={onUnreject}
            disabled={!!loadingAction}
            className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
          >
            {loadingAction === 'unreject' ? 'Unrejecting...' : 'Unreject'}
          </button>
        </>
      ) : (
        <>
          {/* [x] Skip / Unskip */}
          <button
            onClick={onSkipOrUnskip}
            disabled={(!canSkip && !canUnskip) || !!loadingAction}
            className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white font-medium`}
            style={{ cursor: (!canSkip && !canUnskip) || loadingAction ? 'default' : 'pointer', opacity: (!canSkip && !canUnskip) ? 0.4 : 1 }}
          >
            {isSkipped ? `${isMobile ? '' : '[x] '}Unskip` : `${isMobile ? '' : '[x] '}Skip`}
          </button>

          {/* [a] Approve & Queue (blue) */}
          <button
            onClick={onApproveAndQueue}
            disabled={!!loadingAction || !canQueue}
            className={`${btnPad} ${btnText} rounded border-0 font-medium text-white ${
              canQueue && !loadingAction ? 'bg-blue-600 cursor-pointer' : 'bg-gray-300 cursor-default'
            }`}
            style={{ opacity: loadingAction === 'approve' ? 0.6 : 1 }}
          >
            {canQueue ? `${isMobile ? '' : '[a] '}Approve & Queue` : `${isMobile ? '' : '[a] '}Waiting for email...`}
          </button>

          {/* [S] Approve (no welcome) */}
          <button
            onClick={onApproveOnly}
            disabled={!!loadingAction}
            className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
          >
            {isMobile ? 'Approve' : '[S] Approve'}
          </button>

          {/* Reject (red) — hidden in v2 where ConversationView already shows it */}
          {!hideReject && (
            <button
              onClick={onReject}
              disabled={!!loadingAction}
              className={`${btnPad} ${btnText} border-0 rounded bg-red-600 text-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
            >
              Reject
            </button>
          )}

          {/* [B] Block (most severe) */}
          <button
            onClick={onBlock}
            disabled={!!loadingAction}
            className={`${btnPad} ${btnText} border-0 rounded text-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
            style={{ background: '#8A3A28' }}
          >
            {isMobile ? 'Block' : '[B] Block'}
          </button>

          {/* [r] Regenerate */}
          {canRegen && (
            <button
              onClick={onRegenerateWelcome}
              disabled={!!loadingAction}
              className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white font-medium`}
              style={{ cursor: loadingAction ? 'default' : 'pointer' }}
            >
              {loadingAction === 'regenerate' ? 'Regenerating...' : isMobile ? 'Regen' : '[r] Regenerate'}
            </button>
          )}

          {/* Corrections (welcome email) */}
          {onWelcomeCorrections && (
            <button
              onClick={onWelcomeCorrections}
              disabled={!!loadingAction}
              className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
            >
              Corrections
            </button>
          )}
        </>
      )}

    </div>
  );
}
