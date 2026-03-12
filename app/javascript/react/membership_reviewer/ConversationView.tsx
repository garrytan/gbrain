import React from 'react';
import type { TabState } from './OutreachTabBar';
import type { OutreachThreadMessage, ScoreHistoryEntry, OutreachDraftByStep } from './OutreachTypes';
import type { MembershipData } from './ReviewerTypes';
import { ApplicationSnapshot } from './ApplicationSnapshot';
import { ConversationThread } from './ConversationThread';
import { ChatDraftBubble } from './ChatDraftBubble';
import type { ChatDraftState } from './ChatDraftBubble';

// ─── State Mapping ─────────────────────────────────────────────
//
// Maps TabState (from deriveTabStates) to ChatDraftState:
//
//   TabState        →  ChatDraftState
//   ─────────────────────────────────
//   available       →  no_outreach
//   generating      →  generating
//   has_draft       →  draft_ready
//   waiting         →  awaiting_reply
//   has_reply       →  reply_received
//   sent            →  awaiting_reply
//   disabled        →  no_outreach
//

const TAB_STATE_TO_DRAFT_STATE: Record<TabState, ChatDraftState> = {
  available: 'no_outreach',
  generating: 'generating',
  has_draft: 'draft_ready',
  waiting: 'awaiting_reply',
  has_reply: 'reply_received',
  sent: 'awaiting_reply',
  disabled: 'no_outreach',
};

function stepToLabel(step: string | null): string {
  if (!step) return 'Email';
  const match = step.match(/^step_(\d+)$/);
  return match ? `Email ${match[1]}` : step;
}

/** Find the sent_at timestamp for the last sent outreach email */
function findLastSentAt(drafts: OutreachDraftByStep[]): string | null {
  let lastSent: string | null = null;
  for (const d of drafts) {
    if (d.sent_at && (!lastSent || d.sent_at > lastSent)) {
      lastSent = d.sent_at;
    }
  }
  return lastSent;
}

// ─── Props ─────────────────────────────────────────────────────

interface ConversationViewProps {
  membership: MembershipData;
  thread: OutreachThreadMessage[];
  scoreHistory: ScoreHistoryEntry[] | null;
  drafts: OutreachDraftByStep[];
  // Draft editing state (lifted from MembershipReviewer)
  activeOutreachStep: string | null;
  activeTabState: TabState;
  editSubject: string;
  editBody: string;
  onEditSubject: (val: string) => void;
  onEditBody: (val: string) => void;
  autosaveStatus: 'idle' | 'saving' | 'saved';
  // Action handlers (from MembershipReviewer)
  onGenerateOutreach: (corrections?: string) => void;
  onSendOutreach: () => void;
  onSimulateReply: (body: string) => void;
  onSkipOrUnskip: () => void;
  onReject: () => void;
  onUnreject: () => void;
  onSwitchToDecision: () => void;
  loadingAction: string | null;
  isMobile: boolean;
  canSkip: boolean;
  canUnskip: boolean;
  isRejected: boolean;
  activeOutreachDraft: OutreachDraftByStep | null;
}

// ─── Component ─────────────────────────────────────────────────
//
// Layout:
//   ┌── ApplicationSnapshot (always visible) ────────────────────┐
//   ├── ConversationThread (scrollable, flex-1) ─────────────────┤
//   │   EMAIL 1 · Mar 10 9:06 PM                                │
//   │   [email body]                                             │
//   │   reply@example.com · Mar 10 11:45 PM                      │
//   │   [reply body]                                             │
//   │         Score: 40 → 55 (+15)                               │
//   │   ┌─── ChatDraftBubble ───────────────────────┐            │
//   │   │ DRAFT: Email 2 / Awaiting reply / etc.    │            │
//   │   └───────────────────────────────────────────┘            │
//   ├── Action Bar (pinned bottom) ──────────────────────────────┤
//   │ [Generate/Send/Follow Up] [Skip] [Reject] [→ Decision]    │
//   └────────────────────────────────────────────────────────────┘
//

export function ConversationView({
  membership, thread, scoreHistory, drafts,
  activeOutreachStep, activeTabState,
  editSubject, editBody, onEditSubject, onEditBody, autosaveStatus,
  onGenerateOutreach, onSendOutreach, onSimulateReply,
  onSkipOrUnskip, onReject, onUnreject, onSwitchToDecision,
  loadingAction, isMobile, canSkip, canUnskip, isRejected,
  activeOutreachDraft,
}: ConversationViewProps) {
  const chatDraftState = TAB_STATE_TO_DRAFT_STATE[activeTabState] || 'no_outreach';
  const stepLabel = stepToLabel(activeOutreachStep);
  const lastSentAt = findLastSentAt(drafts);
  const btnSize = isMobile ? 'px-2 py-1 text-[11px]' : 'px-3 py-1.5 text-[13px]';

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      {/* Application snapshot */}
      <ApplicationSnapshot membership={membership} scoreHistory={scoreHistory} />

      {/* Conversation thread + draft bubble */}
      <div className="flex-1 overflow-y-auto px-3">
        <ConversationThread messages={thread} scoreHistory={scoreHistory}>
          <ChatDraftBubble
            state={chatDraftState}
            stepLabel={stepLabel}
            lastSentAt={lastSentAt}
            editSubject={editSubject}
            editBody={editBody}
            onEditSubject={onEditSubject}
            onEditBody={onEditBody}
            onGenerateWithCorrections={(corrections) => onGenerateOutreach(corrections || undefined)}
            onSimulateReply={onSimulateReply}
            loadingAction={loadingAction}
            autosaveStatus={autosaveStatus}
          />
        </ConversationThread>
      </div>

      {/* Action bar */}
      <div className={`flex gap-1.5 px-3 py-2 flex-wrap shrink-0 border-t border-[var(--fog-dark,#d1d5db)] bg-[#fafafa]${isMobile ? ' pb-8' : ''}`}>
        {isRejected ? (
          <button
            onClick={onUnreject}
            disabled={!!loadingAction}
            className={`${btnSize} border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
          >
            {loadingAction === 'unreject' ? 'Unrejecting...' : 'Unreject'}
          </button>
        ) : (
          <>
            {/* Primary action: changes per state */}
            {chatDraftState === 'no_outreach' && (
              <button
                onClick={() => onGenerateOutreach()}
                disabled={!!loadingAction}
                className={`${btnSize} rounded border-0 font-medium text-white bg-blue-600 ${loadingAction ? 'cursor-default opacity-60' : 'cursor-pointer'}`}
              >
                {loadingAction === 'generate_outreach' ? 'Generating...' : `Generate ${stepLabel}`}
              </button>
            )}

            {chatDraftState === 'draft_ready' && (
              <button
                onClick={onSendOutreach}
                disabled={!!loadingAction}
                className={`${btnSize} rounded border-0 font-medium text-white bg-emerald-600 ${loadingAction ? 'cursor-default opacity-60' : 'cursor-pointer'}`}
              >
                {loadingAction === 'send_outreach' ? 'Sending...' : 'Send Now'}
              </button>
            )}

            {chatDraftState === 'awaiting_reply' && (
              <button
                onClick={() => onGenerateOutreach()}
                disabled={!!loadingAction}
                className={`${btnSize} rounded border-0 font-medium text-white bg-blue-600 ${loadingAction ? 'cursor-default opacity-60' : 'cursor-pointer'}`}
              >
                {loadingAction === 'generate_outreach' ? 'Generating...' : 'Follow Up'}
              </button>
            )}

            {chatDraftState === 'reply_received' && (
              <button
                onClick={() => onGenerateOutreach()}
                disabled={!!loadingAction}
                className={`${btnSize} rounded border-0 font-medium text-white bg-blue-600 ${loadingAction ? 'cursor-default opacity-60' : 'cursor-pointer'}`}
              >
                {loadingAction === 'generate_outreach' ? 'Generating...' : `Generate ${stepLabel}`}
              </button>
            )}

            {/* Regenerate (if draft exists and not sent) */}
            {activeOutreachDraft && activeOutreachDraft.status !== 'sent' && activeOutreachDraft.status !== 'sending' && chatDraftState === 'draft_ready' && (
              <button
                onClick={() => onGenerateOutreach()}
                disabled={!!loadingAction}
                className={`${btnSize} border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
              >
                {loadingAction === 'generate_outreach' ? 'Regenerating...' : 'Regenerate'}
              </button>
            )}

            {/* Skip */}
            <button
              onClick={onSkipOrUnskip}
              disabled={(!canSkip && !canUnskip) || !!loadingAction}
              className={`${btnSize} border border-gray-300 rounded bg-white font-medium`}
              style={{ cursor: (!canSkip && !canUnskip) || loadingAction ? 'default' : 'pointer', opacity: (!canSkip && !canUnskip) ? 0.4 : 1 }}
            >
              {membership.skipped_at ? `${isMobile ? '' : '[x] '}Unskip` : `${isMobile ? '' : '[x] '}Skip`}
            </button>

            {/* Reject */}
            <button
              onClick={onReject}
              disabled={!!loadingAction}
              className={`${btnSize} border-0 rounded bg-red-600 text-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
            >
              Reject
            </button>

            {/* → Decision */}
            <button
              onClick={onSwitchToDecision}
              disabled={!!loadingAction}
              className={`${btnSize} border border-gray-300 rounded bg-white font-medium ml-auto ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
            >
              → Decision
            </button>
          </>
        )}
      </div>
    </div>
  );
}
