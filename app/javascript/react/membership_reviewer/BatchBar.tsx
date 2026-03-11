import React from 'react';

interface BatchBarProps {
  isMobile: boolean;
  approvedCount: number;
  skippedCount: number;
  bouncedCount: number;
  toReviewCount: number;
  sendingCount: number;
  sentCount: number;
  ungeneratedCount: number;
  failedCount: number;
  allCount: number;
  loadingAction: string | null;
  onBatchGenerate: () => void;
  onBatchRegenerate: () => void;
  onRetryStuckSending: () => void;
  onSendQueued: () => void;
  onRetryFailed: () => void;
  onBatchGenerateOutreach?: () => void;
}

export function BatchBar({
  isMobile, approvedCount, skippedCount, bouncedCount, toReviewCount,
  sendingCount, sentCount, ungeneratedCount, failedCount, allCount,
  loadingAction, onBatchGenerate, onBatchRegenerate, onRetryStuckSending,
  onSendQueued, onRetryFailed, onBatchGenerateOutreach,
}: BatchBarProps) {
  const btnText = isMobile ? 'text-[11px]' : 'text-[13px]';
  const btnPad = isMobile ? 'px-2 py-1' : 'px-3 py-1.5';

  return (
    <div className={`px-3 py-2 border-b border-[var(--fog-dark,#d1d5db)] flex items-center justify-between bg-[#fafafa] shrink-0 flex-wrap gap-1`}>
      <div className={`${isMobile ? 'text-[11px]' : 'text-[13px]'} text-gray-500`}>
        {approvedCount > 0 && `${approvedCount} queued | `}{skippedCount > 0 && `${skippedCount} skipped | `}{bouncedCount > 0 && `${bouncedCount} bounced | `}{toReviewCount} to review{sendingCount > 0 ? ` | ${sendingCount} sending` : ''}{sentCount > 0 ? ` | ${sentCount} sent` : ''}
      </div>
      <div className={`flex ${isMobile ? 'gap-1.5' : 'gap-2'} flex-wrap`}>
        {ungeneratedCount > 0 && (
          <button
            onClick={onBatchGenerate}
            disabled={!!loadingAction}
            className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'} ${loadingAction === 'batch_generate' ? 'opacity-60' : ''}`}
          >
            {loadingAction === 'batch_generate' ? 'Generating...' : `Generate (${ungeneratedCount})`}
          </button>
        )}
        <button
          onClick={onBatchRegenerate}
          disabled={!!loadingAction}
          className={`${btnPad} ${btnText} border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'} ${loadingAction === 'batch_regenerate' ? 'opacity-60' : ''}`}
        >
          {loadingAction === 'batch_regenerate' ? 'Regenerating...' : `Regen All (${allCount})`}
        </button>
        {sendingCount > 0 && (
          <button
            onClick={onRetryStuckSending}
            disabled={loadingAction === 'retryStuck'}
            className={`${btnPad} ${btnText} rounded border border-amber-600 text-amber-700 font-medium bg-amber-50 cursor-pointer`}
            style={{ opacity: loadingAction === 'retryStuck' ? 0.6 : 1 }}
          >
            {loadingAction === 'retryStuck' ? 'Retrying...' : `Retry ${sendingCount} Sending`}
          </button>
        )}
        <button
          onClick={onSendQueued}
          disabled={approvedCount === 0 || loadingAction === 'sendQueued'}
          className={`${btnPad} ${btnText} rounded border-0 text-white font-medium ${
            approvedCount > 0 ? 'bg-emerald-600 cursor-pointer' : 'bg-gray-300 cursor-default'
          }`}
          style={{ opacity: loadingAction === 'sendQueued' ? 0.6 : 1 }}
        >
          {loadingAction === 'sendQueued' ? 'Sending...' : `Send All Queued (${approvedCount})`}
        </button>
        {failedCount > 0 && (
          <button
            onClick={onRetryFailed}
            disabled={loadingAction === 'retryFailed'}
            className={`${btnPad} ${btnText} rounded border-0 text-white font-medium bg-amber-600 cursor-pointer`}
            style={{ opacity: loadingAction === 'retryFailed' ? 0.6 : 1 }}
          >
            {loadingAction === 'retryFailed' ? 'Retrying...' : `Retry ${failedCount} Failed`}
          </button>
        )}
        {onBatchGenerateOutreach && (
          <button
            onClick={onBatchGenerateOutreach}
            disabled={!!loadingAction}
            className={`${btnPad} ${btnText} border border-blue-300 rounded bg-blue-50 text-blue-700 font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'} ${loadingAction === 'batch_generate_outreach' ? 'opacity-60' : ''}`}
          >
            {loadingAction === 'batch_generate_outreach' ? 'Generating...' : 'Generate Step 1'}
          </button>
        )}
      </div>
    </div>
  );
}
