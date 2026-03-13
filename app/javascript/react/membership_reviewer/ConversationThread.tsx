import React, { useState, useEffect, useRef } from 'react';
import type { OutreachThreadMessage, ScoreHistoryEntry } from './OutreachTypes';

interface ConversationThreadProps {
  messages: OutreachThreadMessage[];
  scoreHistory?: ScoreHistoryEntry[] | null;
  onSimulateReply?: (body: string) => void;
  loadingAction?: string | null;
  processing?: boolean;
  children?: React.ReactNode;
}

/** Dynamic step label: step_N → "Email N", legacy step_2b → "Email 3" */
function stepLabel(step: string | null | undefined): string {
  if (!step) return '';
  if (step === 'step_2b') return 'Email 3';
  const match = step.match(/^step_(\d+)$/);
  if (match) return `Email ${match[1]}`;
  // Special steps
  const specials: Record<string, string> = { accept: 'Accept', reject: 'Reject', reply: 'Reply' };
  return specials[step] || step;
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) +
    ' ' + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

/**
 * Build a lookup of score deltas triggered by inbound replies.
 * Maps step key → { delta, previous_score, score } for the step whose
 * outbound was sent BEFORE the inbound that triggered the score change.
 */
function buildScoreDeltaMap(scoreHistory: ScoreHistoryEntry[] | null | undefined): Record<string, ScoreHistoryEntry> {
  const map: Record<string, ScoreHistoryEntry> = {};
  if (!scoreHistory) return map;
  for (const entry of scoreHistory) {
    if (entry.trigger && entry.delta !== null) {
      map[entry.trigger] = entry;
    }
  }
  return map;
}

/** Dev-only inline simulate reply — appears after outbound emails */
function SimulateReplyButton({
  onSimulateReply, loadingAction,
}: { onSimulateReply: (body: string) => void; loadingAction?: string | null }) {
  const [showForm, setShowForm] = useState(false);
  const [body, setBody] = useState('');

  if (!showForm) {
    return (
      <button
        onClick={() => { setShowForm(true); setBody(''); }}
        disabled={loadingAction === 'simulate_reply'}
        className="mt-1 px-2 py-0.5 text-[11px] border border-dashed border-orange-300 rounded bg-orange-50 text-orange-600 cursor-pointer"
      >
        {loadingAction === 'simulate_reply' ? 'Simulating...' : 'Simulate Reply'}
      </button>
    );
  }

  return (
    <div className="mt-1 p-2 border border-dashed border-orange-300 rounded bg-orange-50/50">
      <textarea
        value={body}
        onChange={e => setBody(e.target.value)}
        placeholder="Type a simulated reply from the applicant..."
        className="w-full p-2 border border-orange-200 rounded text-sm bg-white resize-none min-h-[60px]"
        autoFocus
      />
      <div className="flex gap-1.5 mt-1">
        <button
          onClick={() => {
            onSimulateReply(body || 'Thanks for reaching out! This is a simulated reply.');
            setShowForm(false);
            setBody('');
          }}
          disabled={loadingAction === 'simulate_reply'}
          className="px-2 py-0.5 text-xs rounded border-0 bg-orange-500 text-white font-medium cursor-pointer"
        >
          Send Simulated Reply
        </button>
        <button
          onClick={() => { setShowForm(false); setBody(''); }}
          className="px-2 py-0.5 text-xs rounded border border-gray-300 bg-white text-gray-500 cursor-pointer"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

export function ConversationThread({ messages, scoreHistory, onSimulateReply, loadingAction, processing, children }: ConversationThreadProps) {
  const bottomRef = useRef<HTMLDivElement>(null);
  const isDev = typeof window !== 'undefined' && ['localhost', '127.0.0.1'].includes(window.location?.hostname);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length]);

  if (!messages.length) {
    return (
      <div className="py-4">
        <div className="text-center py-4 text-gray-400 text-sm">
          No conversation yet. Start outreach or accept/reject.
        </div>
        {children}
        <div ref={bottomRef} />
      </div>
    );
  }

  const scoreDeltaMap = buildScoreDeltaMap(scoreHistory);

  // Find which step an inbound message triggered a score change for.
  // An inbound after step_N's outbound → score delta keyed on step_N.
  function findScoreDeltaForInbound(idx: number): ScoreHistoryEntry | null {
    // Walk backward from this inbound to find the preceding outbound step
    for (let j = idx - 1; j >= 0; j--) {
      if (messages[j].type === 'outbound' && messages[j].step) {
        return scoreDeltaMap[messages[j].step!] || null;
      }
    }
    return null;
  }

  return (
    <div className="flex flex-col gap-3 py-3">
      {messages.map((msg, i) => (
        <React.Fragment key={`${msg.at}-${i}`}>
          <div>
            <div
              className={`rounded-lg px-3 py-2 text-sm ${
                msg.type === 'outbound'
                  ? 'bg-gray-100 text-gray-800'
                  : 'bg-blue-50 text-gray-800 border border-blue-100'
              }`}
            >
              {/* Header */}
              <div className="flex items-center gap-2 mb-1 text-xs text-gray-500">
                {msg.type === 'outbound' && msg.step && (
                  <span className="bg-gray-200 text-gray-600 px-1.5 py-0.5 rounded text-[10px] font-medium uppercase">
                    {stepLabel(msg.step)}
                  </span>
                )}
                {msg.type === 'inbound' && msg.from && (
                  <span className="font-medium text-gray-600">{msg.from}</span>
                )}
                <span>{formatDate(msg.at)}</span>
              </div>
              {/* Subject */}
              {msg.subject && msg.type === 'outbound' && (
                <div className="font-medium text-gray-700 mb-1">{msg.subject}</div>
              )}
              {/* Body */}
              <div className="whitespace-pre-wrap leading-relaxed">{msg.body}</div>
              {/* Dev-only: simulate reply after outbound emails */}
              {msg.type === 'outbound' && isDev && onSimulateReply && (
                <SimulateReplyButton onSimulateReply={onSimulateReply} loadingAction={loadingAction} />
              )}
            </div>
          </div>
          {/* Score delta badge after inbound messages */}
          {msg.type === 'inbound' && (() => {
            const delta = findScoreDeltaForInbound(i);
            if (!delta || delta.delta === null || delta.delta === 0) return null;
            return (
              <div className="flex justify-center">
                <span className={`text-xs font-semibold px-2 py-0.5 rounded ${
                  delta.delta > 0 ? 'bg-emerald-100 text-emerald-700' : 'bg-red-100 text-red-700'
                }`}>
                  Score: {delta.previous_score} → {delta.score} ({delta.delta > 0 ? '+' : ''}{delta.delta})
                </span>
              </div>
            );
          })()}
        </React.Fragment>
      ))}
      {processing && (
        <div className="flex items-center gap-2 px-3 py-2 text-xs text-gray-400">
          <div className="w-3 h-3 border-2 border-gray-200 border-t-amber-500 rounded-full animate-spin" />
          <span>Scoring & preparing next draft...</span>
        </div>
      )}
      {children}
      <div ref={bottomRef} />
    </div>
  );
}
