import React, { useState } from 'react';
import type { TabKey, TabState } from './OutreachTabBar';
import type { OutreachThreadMessage, ScoreHistoryEntry } from './OutreachTypes';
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

function formatDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) +
    ' ' + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

// Step label for the outbound message that precedes the current tab
const PREV_STEP_MAP: Record<TabKey, string | null> = {
  new: null,
  step_1: 'step_1',
  step_2: 'step_2',
  step_3: 'step_2b',
  decision: null,
};

// ─── Component ─────────────────────────────────────────────────

interface OutreachResponsePaneProps {
  activeTab: TabKey;
  tabState: TabState;
  membership: MembershipData;
  thread: OutreachThreadMessage[];
  scoreHistory: ScoreHistoryEntry[] | null;
  pingSentAt: string | null;
  onPing: () => void;
  onSimulateReply?: (body: string) => void;
  loadingAction: string | null;
  isDev?: boolean;
}

export function OutreachResponsePane({
  activeTab, tabState: _tabState, membership, thread, scoreHistory, pingSentAt, onPing, onSimulateReply, loadingAction, isDev,
}: OutreachResponsePaneProps) {
  const [showThread, setShowThread] = useState(false);
  const [showSimReply, setShowSimReply] = useState(false);
  const [simReplyBody, setSimReplyBody] = useState('');

  // ── New tab: application snapshot ──
  if (activeTab === 'new') {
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
              snapshot={membership.outreach?.extracted_profile_data ? extractProfileSnapshot(membership.outreach.extracted_profile_data) : null}
              socialConnections={membership.social_connections}
            />
          </div>
        )}
      </div>
    );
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
          {lastMsg && ` \u00B7 Last ${lastMsg.type === 'inbound' ? 'reply' : 'sent'} ${formatDate(lastMsg.at)}`}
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

  // ── Step tabs: show reply or waiting state ──
  const prevStep = PREV_STEP_MAP[activeTab];
  if (!prevStep) return null;

  // Find the outbound message for this step and subsequent reply
  const outbound = thread.filter(m => m.type === 'outbound' && m.step === prevStep);
  const lastOutbound = outbound.length > 0 ? outbound[outbound.length - 1] : null;

  // Find reply after the outbound
  let reply: OutreachThreadMessage | null = null;
  if (lastOutbound) {
    const outboundIdx = thread.indexOf(lastOutbound);
    for (let i = outboundIdx + 1; i < thread.length; i++) {
      if (thread[i].type === 'inbound') {
        reply = thread[i];
        break;
      }
    }
  }

  // Earlier messages for inline thread toggle
  const earlierCount = thread.filter(m => {
    if (!lastOutbound) return false;
    return m.at < lastOutbound.at;
  }).length;

  // Score delta for this step
  const stepScoreDelta = scoreHistory?.find(h => h.trigger === activeTab);

  if (reply) {
    // Has reply: show reply text + score delta + time since
    return (
      <div className="px-4 py-3 border-b border-gray-200 bg-gray-50/50 max-h-[300px] overflow-y-auto">
        <div className="flex items-center gap-2 mb-2">
          <span className="text-[13px] text-gray-500">Reply from {membership.user.name || membership.user.email}</span>
          <span className="text-xs text-gray-400">{timeAgo(reply.at)}</span>
          {stepScoreDelta && stepScoreDelta.delta !== null && stepScoreDelta.delta !== 0 && (
            <span className={`text-xs font-semibold px-1.5 py-px rounded ${
              stepScoreDelta.delta > 0 ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'
            }`}>
              {stepScoreDelta.previous_score} → {stepScoreDelta.score} ({stepScoreDelta.delta > 0 ? '+' : ''}{stepScoreDelta.delta})
            </span>
          )}
        </div>
        <div className="text-[13px] text-gray-800 whitespace-pre-wrap leading-relaxed">
          {reply.body}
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

  if (lastOutbound) {
    // Sent, no reply yet: show waiting state + ping
    return (
      <div className="px-4 py-3 border-b border-gray-200 bg-amber-50/50">
        <div className="flex items-center gap-2">
          <span className="text-[13px] text-gray-600">
            {prevStep.replace('_', ' ')} sent {formatDate(lastOutbound.at)} · {timeAgo(lastOutbound.at)}
          </span>
        </div>
        {/* Ping button: once per application */}
        <div className="flex items-center gap-2 mt-2">
          {!pingSentAt ? (
            <button
              onClick={onPing}
              disabled={loadingAction === 'ping'}
              className="px-2.5 py-1 text-xs border border-gray-300 rounded bg-white text-gray-600 cursor-pointer"
              style={{ opacity: loadingAction === 'ping' ? 0.6 : 1 }}
            >
              {loadingAction === 'ping' ? 'Sending...' : '\uD83D\uDCCC Send Ping'}
            </button>
          ) : (
            <span className="text-xs text-gray-400">
              {'\uD83D\uDCCC'} Pinged {formatDate(pingSentAt)} · {timeAgo(pingSentAt)}
            </span>
          )}
          {isDev && onSimulateReply && (
            <button
              onClick={() => { setShowSimReply(!showSimReply); setSimReplyBody(''); }}
              disabled={loadingAction === 'simulate_reply'}
              className="px-2.5 py-1 text-xs border border-dashed border-orange-300 rounded bg-orange-50 text-orange-600 cursor-pointer"
            >
              {loadingAction === 'simulate_reply' ? 'Simulating...' : 'Simulate Reply'}
            </button>
          )}
        </div>
        {showSimReply && isDev && onSimulateReply && (
          <div className="mt-2 p-2 border border-dashed border-orange-300 rounded bg-orange-50/50">
            <textarea
              value={simReplyBody}
              onChange={e => setSimReplyBody(e.target.value)}
              placeholder="Type a simulated reply from the applicant..."
              className="w-full p-2 border border-orange-200 rounded text-sm bg-white resize-none min-h-[80px]"
            />
            <div className="flex gap-1.5 mt-1.5">
              <button
                onClick={() => {
                  onSimulateReply(simReplyBody || 'Thanks for reaching out! This is a simulated reply.');
                  setShowSimReply(false);
                  setSimReplyBody('');
                }}
                disabled={loadingAction === 'simulate_reply'}
                className="px-2.5 py-1 text-xs rounded border-0 bg-orange-500 text-white font-medium cursor-pointer"
              >
                Send Simulated Reply
              </button>
              <button
                onClick={() => { setShowSimReply(false); setSimReplyBody(''); }}
                className="px-2.5 py-1 text-xs rounded border border-gray-300 bg-white text-gray-500 cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
        {earlierCount > 0 && (
          <div className="mt-2">
            <button
              onClick={() => setShowThread(!showThread)}
              className="text-xs text-blue-600 bg-transparent border-0 cursor-pointer p-0"
            >
              {showThread ? 'Hide conversation' : `Show ${earlierCount + 1} messages`}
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

  // No outbound yet for this step — blank/available
  return null;
}

/** Convert extracted_profile_data to ProfileSnapshot format for SocialProfileCard */
function extractProfileSnapshot(data: Record<string, { value: string; confidence: string; extracted_at: string }> | null) {
  if (!data) return null;
  // SocialProfileCard expects a specific shape, but extracted_profile_data is key-value
  // Return null and let the card render from socialConnections instead
  return null;
}
