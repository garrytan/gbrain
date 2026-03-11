import React from 'react';
import type { OutreachDraftByStep, OutreachThreadMessage, ScoreHistoryEntry } from './OutreachTypes';

// ─── Tab State Machine ──────────────────────────────────────────
//
//   DISABLED  ──(prev step sent)──▶  AVAILABLE
//   AVAILABLE ──(generate clicked)──▶ GENERATING
//   GENERATING ──(poll completes)──▶  HAS_DRAFT
//   HAS_DRAFT ──(admin sends)──▶     SENT
//   SENT ──(no reply yet)──▶         WAITING
//   WAITING ──(inbound msg)──▶       HAS_REPLY
//
// Visual indicators:
//   disabled:  gray text, not clickable
//   available: default text
//   has_draft: blue dot
//   generating: amber pulse
//   sent:      green check
//   waiting:   amber pulse dot
//   has_reply: orange dot
//   active:    slate-700 + bottom border

export type TabKey = 'new' | 'step_1' | 'step_2' | 'step_3' | 'decision';

export type TabState = 'disabled' | 'available' | 'generating' | 'has_draft' | 'sent' | 'waiting' | 'has_reply';

export interface TabDefinition {
  key: TabKey;
  label: string;
  generatesStep: string | null; // the outreach step this tab's editor generates
  state: TabState;
  scoreDelta: number | null;
}

const TAB_DEFS: { key: TabKey; label: string; generatesStep: string | null }[] = [
  { key: 'new', label: 'New', generatesStep: 'step_1' },
  { key: 'step_1', label: 'Step 1', generatesStep: 'step_2' },
  { key: 'step_2', label: 'Step 2', generatesStep: 'step_2b' },
  { key: 'step_3', label: 'Step 3', generatesStep: 'reply' },
  { key: 'decision', label: 'Decision', generatesStep: null },
];

// Maps tab key to the step whose sent status enables this tab
const TAB_REQUIRES_SENT: Record<TabKey, string | null> = {
  new: null, // always available
  step_1: 'step_1', // available after step_1 sent
  step_2: 'step_2', // available after step_2 sent
  step_3: 'step_2b', // available after step_2b sent
  decision: null, // always available
};

/**
 * Derive tab states from outreach data.
 */
export function deriveTabStates(
  drafts: OutreachDraftByStep[],
  thread: OutreachThreadMessage[],
  scoreHistory: ScoreHistoryEntry[] | null,
): TabDefinition[] {
  // Build lookup: step → draft
  const draftByStep: Record<string, OutreachDraftByStep> = {};
  for (const d of drafts) {
    if (d.step) draftByStep[d.step] = d;
  }

  // Build lookup: which steps have been sent
  const sentSteps = new Set<string>();
  for (const d of drafts) {
    if (d.step && (d.status === 'sent' || d.status === 'approved' || d.status === 'sending')) {
      sentSteps.add(d.step);
    }
  }

  // Find replies after each outbound step
  const outboundByStep: Record<string, OutreachThreadMessage> = {};
  const repliesAfterStep: Record<string, OutreachThreadMessage> = {};
  let lastOutboundStep: string | null = null;

  for (const msg of thread) {
    if (msg.type === 'outbound' && msg.step) {
      outboundByStep[msg.step] = msg;
      lastOutboundStep = msg.step;
    } else if (msg.type === 'inbound' && lastOutboundStep) {
      // First reply after each outbound step
      if (!repliesAfterStep[lastOutboundStep]) {
        repliesAfterStep[lastOutboundStep] = msg;
      }
    }
  }

  // Score deltas from history
  const scoreDeltas: Record<string, number> = {};
  if (scoreHistory && scoreHistory.length > 0) {
    for (const entry of scoreHistory) {
      if (entry.trigger && entry.delta !== null) {
        scoreDeltas[entry.trigger] = entry.delta;
      }
    }
  }

  return TAB_DEFS.map(({ key, label, generatesStep }) => {
    let state: TabState = 'available';

    if (key === 'new') {
      // New tab: check if step_1 draft exists
      const draft = draftByStep['step_1'];
      if (draft) {
        if (draft.status === 'generating') state = 'generating';
        else if (draft.status === 'generated') state = 'has_draft';
        else if (draft.status === 'sent' || draft.status === 'approved' || draft.status === 'sending') state = 'sent';
      }
    } else if (key === 'decision') {
      state = 'available'; // always available
    } else {
      // Step tabs: step_1, step_2, step_3
      const requiresSent = TAB_REQUIRES_SENT[key];

      // Check if prerequisite step was sent
      if (requiresSent && !sentSteps.has(requiresSent)) {
        state = 'disabled';
      } else {
        // This tab's step has been sent, check for reply
        if (requiresSent && repliesAfterStep[requiresSent]) {
          state = 'has_reply';
        } else if (requiresSent && sentSteps.has(requiresSent)) {
          state = 'waiting';
        }

        // Override with draft state if there's a draft for the next step
        if (generatesStep) {
          const nextDraft = draftByStep[generatesStep];
          if (nextDraft) {
            if (nextDraft.status === 'generating') state = 'generating';
            else if (nextDraft.status === 'generated') state = 'has_draft';
            else if (nextDraft.status === 'sent' || nextDraft.status === 'approved' || nextDraft.status === 'sending') state = 'sent';
          }
        }
      }
    }

    // Score delta for this tab
    const scoreDelta = key === 'new' ? null : (scoreDeltas[key] ?? null);

    return { key, label, generatesStep, state, scoreDelta };
  });
}

/**
 * Suggest which tab to auto-select on applicant load.
 * Priority: pending draft > unread reply > furthest reached > 'new'
 */
export function suggestActiveTab(tabs: TabDefinition[]): TabKey {
  // 1. Tab with a generated draft waiting for review
  const hasDraft = tabs.find(t => t.state === 'has_draft');
  if (hasDraft) return hasDraft.key;

  // 2. Tab with an unread reply
  const hasReply = tabs.find(t => t.state === 'has_reply');
  if (hasReply) return hasReply.key;

  // 3. Tab currently generating
  const generating = tabs.find(t => t.state === 'generating');
  if (generating) return generating.key;

  // 4. Furthest reached tab (last non-disabled)
  const reachable = tabs.filter(t => t.state !== 'disabled');
  if (reachable.length > 0) return reachable[reachable.length - 1].key;

  return 'new';
}

interface OutreachTabBarProps {
  tabs: TabDefinition[];
  activeTab: TabKey;
  onTabChange: (tab: TabKey) => void;
}

function TabIndicator({ state }: { state: TabState }) {
  switch (state) {
    case 'has_draft':
      return <span className="w-1.5 h-1.5 rounded-full bg-blue-500 inline-block" />;
    case 'generating':
      return <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse inline-block" />;
    case 'sent':
      return <span className="text-emerald-600 text-[11px]">{'\u2713'}</span>;
    case 'waiting':
      return <span className="w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse inline-block" />;
    case 'has_reply':
      return <span className="w-1.5 h-1.5 rounded-full bg-orange-500 inline-block" />;
    default:
      return null;
  }
}

export function OutreachTabBar({ tabs, activeTab, onTabChange }: OutreachTabBarProps) {
  return (
    <div className="flex border-b border-[var(--fog-dark,#d1d5db)] bg-white px-2 shrink-0">
      {tabs.map((tab) => {
        const isActive = tab.key === activeTab;
        const isDisabled = tab.state === 'disabled';

        return (
          <button
            key={tab.key}
            onClick={() => !isDisabled && onTabChange(tab.key)}
            disabled={isDisabled}
            className={[
              'px-3 py-2 text-[13px] font-medium border-b-2 transition-colors relative flex items-center gap-1.5',
              'bg-transparent border-0 border-b-2',
              isActive
                ? 'text-slate-700 border-b-slate-700'
                : isDisabled
                  ? 'text-gray-300 border-b-transparent cursor-default'
                  : 'text-gray-500 border-b-transparent cursor-pointer hover:text-gray-700',
            ].join(' ')}
          >
            {tab.label}
            <TabIndicator state={isDisabled ? 'disabled' : tab.state} />
            {tab.scoreDelta !== null && tab.scoreDelta !== 0 && (
              <span className={`text-[10px] font-semibold ${tab.scoreDelta > 0 ? 'text-emerald-600' : 'text-red-500'}`}>
                {tab.scoreDelta > 0 ? '+' : ''}{tab.scoreDelta}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
