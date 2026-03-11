import React, { useState } from 'react';
import type { TabKey, TabState } from './OutreachTabBar';
import type { OutreachThreadMessage, ScoreHistoryEntry } from './OutreachTypes';
import { findTriggeringReply } from './OutreachTypes';
import type { MembershipData } from './ReviewerTypes';
import { ConversationThread } from './ConversationThread';
import { ScoreSparkline } from './ScoreSparkline';
import { SocialProfileCard } from './SocialProfileCard';

// ─── Helpers ──────────────────────────────────────────────────

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return `${Math.floor(days / 7)}w ago`;
}

/**
 * Parse step key to the step whose sent message this tab shows.
 * "step_N" tab shows the step_N outbound + the triggering reply before it.
 * "new" and "decision" show no step.
 */
function getStepForTab(activeTab: TabKey): string | null {
  const match = activeTab.match(/^step_(\d+)$/);
  if (match) return activeTab;
  return null;
}

// ─── Component ─────────────────────────────────────────────────
//
// Layout per tab type:
//
//   "new" tab:       Application snapshot (location, civic issues, score)
//   "step_1" tab:    Application snapshot (no prior reply for first outreach)
//   "step_N" tab:    Triggering reply (the inbound that prompted step N)
//   "decision" tab:  Conversation summary + expandable thread
//
// Simulate Reply UI has moved to the editor area in MembershipReviewer.
//

interface OutreachResponsePaneProps {
  activeTab: TabKey;
  tabState: TabState;
  membership: MembershipData;
  thread: OutreachThreadMessage[];
  scoreHistory: ScoreHistoryEntry[] | null;
}

export function OutreachResponsePane({
  activeTab, tabState: _tabState, membership, thread, scoreHistory,
}: OutreachResponsePaneProps) {
  const [showThread, setShowThread] = useState(false);

  // ── Shared: application snapshot (used by "new" tab and step_1) ──
  function renderApplicationSnapshot() {
    return (
      <div className="px-4 py-3 border-b border-gray-200 bg-gray-50/50 max-h-[300px] overflow-y-auto">
        <div className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-[13px]">
          {membership.user.location && (
            <>
              <span className="text-gray-400">Location</span>
              <span>{membership.user.location}</span>
            </>
          )}
          {membership.user.civic_issues && (
            <>
              <span className="text-gray-400">Civic Issues</span>
              <span className="line-clamp-3">{membership.user.civic_issues}</span>
            </>
          )}
          {membership.user.why_join && (
            <>
              <span className="text-gray-400">Why Join</span>
              <span className="line-clamp-3">{membership.user.why_join}</span>
            </>
          )}
        </div>
        {membership.screening && (
          <div className="mt-3 flex items-center gap-2">
            <span className="text-xs text-gray-400">Score:</span>
            <ScoreSparkline
              scoreHistory={scoreHistory || []}
              currentScore={membership.screening.affinity_score}
            />
            {membership.screening.recommendation && (
              <span className={`text-xs px-1.5 py-px rounded font-medium ${
                membership.screening.recommendation === 'approve' ? 'bg-emerald-100 text-emerald-700' :
                membership.screening.recommendation === 'reject' ? 'bg-red-100 text-red-700' :
                'bg-gray-100 text-gray-600'
              }`}>
                {membership.screening.recommendation}
              </span>
            )}
          </div>
        )}
        {membership.social_connections.length > 0 && (
          <div className="mt-3">
            <SocialProfileCard
              snapshot={null}
              socialConnections={membership.social_connections}
            />
          </div>
        )}
      </div>
    );
  }

  // ── New tab: application snapshot ──
  if (activeTab === 'new') {
    return renderApplicationSnapshot();
  }

  // ── Decision tab: summary ──
  if (activeTab === 'decision') {
    const outboundCount = thread.filter(m => m.type === 'outbound').length;
    const inboundCount = thread.filter(m => m.type === 'inbound').length;
    const lastMsg = thread.length > 0 ? thread[thread.length - 1] : null;

    return (
      <div className="px-4 py-3 border-b border-gray-200 bg-gray-50/50">
        {membership.screening && (
          <div className="flex items-center gap-2 mb-2">
            <span className="text-xs text-gray-400">Score:</span>
            <ScoreSparkline
              scoreHistory={scoreHistory || []}
              currentScore={membership.screening.affinity_score}
            />
          </div>
        )}
        <div className="text-[13px] text-gray-600">
          {outboundCount + inboundCount > 0
            ? `${outboundCount + inboundCount} messages exchanged`
            : 'No conversation yet'}
          {lastMsg && ` \u00B7 Last ${lastMsg.type === 'inbound' ? 'reply' : 'sent'} ${new Date(lastMsg.at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' ' + new Date(lastMsg.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`}
        </div>
        {thread.length > 0 && (
          <div className="mt-2">
            <button
              onClick={() => setShowThread(!showThread)}
              className="text-xs text-blue-600 bg-transparent border-0 cursor-pointer p-0"
            >
              {showThread ? 'Hide conversation' : `Show ${thread.length} messages`}
            </button>
            {showThread && (
              <div className="mt-2 max-h-[250px] overflow-y-auto">
                <ConversationThread messages={thread} />
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  // ── Step tabs: show triggering reply or application snapshot ──
  const currentStep = getStepForTab(activeTab);
  if (!currentStep) return null;

  // Find the triggering reply — the last inbound BEFORE this step's outbound
  const triggeringReply = findTriggeringReply(thread, currentStep);

  // Step 1 or no triggering reply: show application snapshot
  if (!triggeringReply) {
    return renderApplicationSnapshot();
  }

  // Earlier messages for inline thread toggle (messages before the triggering reply)
  const earlierCount = thread.filter(m => m.at < triggeringReply.at).length;

  // Score delta for this step
  const stepScoreDelta = scoreHistory?.find(h => h.trigger === activeTab);

  return (
    <div className="px-4 py-3 border-b border-gray-200 bg-gray-50/50 max-h-[300px] overflow-y-auto">
      <div className="flex items-center gap-2 mb-2">
        <span className="text-[13px] text-gray-500">Reply from {membership.user.name || membership.user.email}</span>
        <span className="text-xs text-gray-400">{timeAgo(triggeringReply.at)}</span>
        {stepScoreDelta && stepScoreDelta.delta !== null && stepScoreDelta.delta !== 0 && (
          <span className={`text-xs font-semibold px-1.5 py-px rounded ${
            stepScoreDelta.delta > 0 ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'
          }`}>
            {stepScoreDelta.previous_score} → {stepScoreDelta.score} ({stepScoreDelta.delta > 0 ? '+' : ''}{stepScoreDelta.delta})
          </span>
        )}
      </div>
      <div className="text-[13px] text-gray-800 whitespace-pre-wrap leading-relaxed">
        {triggeringReply.body || '(no content)'}
      </div>
      {earlierCount > 0 && (
        <div className="mt-2">
          <button
            onClick={() => setShowThread(!showThread)}
            className="text-xs text-blue-600 bg-transparent border-0 cursor-pointer p-0"
          >
            {showThread ? 'Hide earlier messages' : `Show ${earlierCount} earlier messages`}
          </button>
          {showThread && (
            <div className="mt-2 max-h-[200px] overflow-y-auto">
              <ConversationThread messages={thread} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
