import React, { useState } from 'react';
import type { TabState } from './OutreachTabBar';
import type { OutreachThreadMessage, ScoreHistoryEntry, OutreachDraftByStep } from './OutreachTypes';
import type { MembershipData } from './ReviewerTypes';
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

/** Find the most recent timestamp for a sent/sending/approved outreach email.
 *  Uses approved_at as fallback when sent_at hasn't been set yet (async job gap). */
export function findLastSentAt(drafts: OutreachDraftByStep[]): string | null {
  let lastSent: string | null = null;
  for (const d of drafts) {
    const timestamp = d.sent_at ||
      (['approved', 'sending', 'sent'].includes(d.status) ? d.approved_at : null);
    if (timestamp && (!lastSent || timestamp > lastSent)) {
      lastSent = timestamp;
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
  onDeleteOutreach?: () => void;
  onReject: () => void;
  onUnreject: () => void;
  onSwitchToDecision: () => void;
  onRetryDecisionEmail: (step: string) => void;
  loadingAction: string | null;
  processing?: boolean;
  isMobile: boolean;
  isRejected: boolean;
  isApproved: boolean;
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
  onDeleteOutreach, onReject, onUnreject, onSwitchToDecision, onRetryDecisionEmail,
  loadingAction, processing, isMobile, isRejected, isApproved,
  activeOutreachDraft,
}: ConversationViewProps) {
  const chatDraftState = TAB_STATE_TO_DRAFT_STATE[activeTabState] || 'no_outreach';
  const effectiveChatDraftState = (loadingAction === 'generate_outreach' && chatDraftState !== 'generating')
    ? 'generating' : chatDraftState;
  const stepLabel = stepToLabel(activeOutreachStep);
  const lastSentAt = findLastSentAt(drafts);
  const btnText = isMobile ? 'text-[11px]' : 'text-[13px]';
  const btnPad = isMobile ? 'px-2 py-1' : 'px-3 py-1.5';
  const btnSize = `${btnPad} ${btnText}`;
  const [showCorrections, setShowCorrections] = useState(false);

  // Detect failed accept/reject email for retry UI
  const failedDecisionEmail = drafts.find(
    d => (d.step === 'accept' || d.step === 'reject') && d.status === 'failed'
  );

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      <div className="px-3 py-2.5 border-b border-[var(--fog-dark,#d1d5db)] text-[13px] font-semibold text-gray-500 shrink-0">
        Further Questioning
      </div>
      {/* Conversation thread + draft bubble */}
      <div className="flex-1 overflow-y-auto px-3">
        <ConversationThread messages={thread} scoreHistory={scoreHistory} onSimulateReply={onSimulateReply} loadingAction={loadingAction} processing={processing}>
          <ChatDraftBubble
            state={chatDraftState}
            stepLabel={stepLabel}
            lastSentAt={lastSentAt}
            editSubject={editSubject}
            editBody={editBody}
            onEditSubject={onEditSubject}
            onEditBody={onEditBody}
            onGenerateWithCorrections={(corrections) => onGenerateOutreach(corrections || undefined)}
            onGenerate={() => onGenerateOutreach()}
            onSend={onSendOutreach}
            onDelete={onDeleteOutreach}
            onSimulateReply={onSimulateReply}
            emailStatus={activeOutreachDraft?.status}
            loadingAction={loadingAction}
            autosaveStatus={autosaveStatus}
            showCorrections={showCorrections}
            onToggleCorrections={setShowCorrections}
          />
        </ConversationThread>
      </div>

      {/* Action bar */}
      <div className={`flex gap-1.5 px-3 py-2 flex-wrap shrink-0 border-t border-[var(--fog-dark,#d1d5db)] bg-[#fafafa]${isMobile ? ' pb-8' : ''}`}>
        {/* Failed decision email retry */}
        {failedDecisionEmail && (
          <button
            onClick={() => onRetryDecisionEmail(failedDecisionEmail.step!)}
            disabled={!!loadingAction}
            className={`${btnSize} rounded border-0 text-white font-medium bg-amber-600 ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
          >
            {loadingAction === 'generate_outreach' ? 'Retrying...' : `Retry ${failedDecisionEmail.step === 'accept' ? 'Accept' : 'Reject'} Email`}
          </button>
        )}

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
            {/* Draft-state primary & secondary actions (mirror right-side layout) */}
            {effectiveChatDraftState === 'draft_ready' && (
              <>
                <button
                  onClick={onSendOutreach}
                  disabled={!!loadingAction}
                  className={`${btnSize} rounded border-0 font-medium text-white bg-emerald-600 ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
                >
                  {loadingAction === 'send_outreach' ? 'Sending...' : 'Send Now'}
                </button>
                <button
                  onClick={() => onGenerateOutreach()}
                  disabled={!!loadingAction}
                  className={`${btnSize} border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
                >
                  {loadingAction === 'generate_outreach' ? 'Regenerating...' : 'Regenerate'}
                </button>
                <button
                  onClick={() => setShowCorrections(!showCorrections)}
                  disabled={!!loadingAction}
                  className={`${btnSize} border border-gray-300 rounded bg-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
                >
                  Corrections
                </button>
              </>
            )}
            {effectiveChatDraftState === 'awaiting_reply' && (
              <button
                onClick={() => onGenerateOutreach()}
                disabled={!!loadingAction}
                className={`${btnSize} rounded border-0 font-medium text-white bg-blue-600 ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
              >
                {loadingAction === 'generate_outreach' ? 'Generating...' : 'Follow Up'}
              </button>
            )}
            {(effectiveChatDraftState === 'no_outreach' || effectiveChatDraftState === 'reply_received') && (
              <button
                onClick={() => onGenerateOutreach()}
                disabled={!!loadingAction}
                className={`${btnSize} rounded border-0 font-medium text-white bg-blue-600 ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
              >
                {loadingAction === 'generate_outreach' ? 'Generating...' : `Generate ${stepLabel}`}
              </button>
            )}

            {/* Reject */}
            <button
              onClick={onReject}
              disabled={!!loadingAction}
              className={`${btnSize} border-0 rounded bg-red-600 text-white font-medium ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
            >
              Reject
            </button>

            {/* → Decision (mobile only — desktop shows side-by-side) */}
            {isMobile && (
              <button
                onClick={onSwitchToDecision}
                disabled={!!loadingAction}
                className={`${btnSize} border border-gray-300 rounded bg-white font-medium ml-auto ${loadingAction ? 'cursor-default' : 'cursor-pointer'}`}
              >
                → Decision
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
