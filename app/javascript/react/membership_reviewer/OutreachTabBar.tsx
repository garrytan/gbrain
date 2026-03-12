import React from 'react';
import type { OutreachDraftByStep, OutreachThreadMessage, ScoreHistoryEntry } from './OutreachTypes';

// ─── Tab State Machine (Dynamic) ──────────────────────────────
//
// Tabs are derived from conversation data, not hardcoded.
// For each step_N with a draft or sent email → "Email N" tab.
// "Next" tab → generates the next step. "Decision" tab → always last.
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
//   has_reply: orange dot + quality indicator (green/yellow/red)
//   active:    slate-700 + bottom border

export type TabKey = string;

export type TabState = 'disabled' | 'available' | 'generating' | 'has_draft' | 'sent' | 'waiting' | 'has_reply';

export type ReplyQuality = 'good' | 'fair' | 'thin' | null;

export interface TabDefinition {
  key: TabKey;
  label: string;
  generatesStep: string | null;
  state: TabState;
  scoreDelta: number | null;
  replyQuality: ReplyQuality;
}

/**
 * Parse step string to number. Handles legacy step_2b → 3.
 */
function stepToNumber(step: string): number {
  if (step === 'step_2b') return 3;
  const match = step.match(/^step_(\d+)$/);
  return match ? parseInt(match[1], 10) : 0;
}

/**
 * Assess reply quality based on word count.
 * Green (good): >100 words, Yellow (fair): 50-100, Red (thin): <50
 */
function assessReplyQuality(body: string | null): ReplyQuality {
  if (!body) return 'thin';
  const words = body.trim().split(/\s+/).filter(w => w.length > 0).length;
  if (words > 100) return 'good';
  if (words >= 50) return 'fair';
  return 'thin';
}

/**
 * Get the next step string given existing drafts/sent emails.
 */
export function getNextStep(drafts: OutreachDraftByStep[]): string {
  let maxStep = 0;
  for (const d of drafts) {
    if (!d.step) continue;
    const n = stepToNumber(d.step);
    if (n > maxStep) maxStep = n;
  }
  return `step_${maxStep + 1}`;
}

/**
 * Derive tab states from outreach data.
 * Tabs are dynamic: one per step with a draft/sent email, plus "Next" and "Decision".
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

  // Collect all step numbers that have drafts/sent emails
  const stepNumbers = new Set<number>();
  for (const d of drafts) {
    if (!d.step) continue;
    const n = stepToNumber(d.step);
    if (n > 0) stepNumbers.add(n);
  }

  // Build lookup: which steps have been sent
  const sentSteps = new Set<string>();
  for (const d of drafts) {
    if (d.step && (d.status === 'sent' || d.status === 'approved' || d.status === 'sending')) {
      sentSteps.add(d.step);
    }
  }

  // Find replies after each outbound step
  const repliesAfterStep: Record<string, OutreachThreadMessage> = {};
  let lastOutboundStep: string | null = null;

  for (const msg of thread) {
    if (msg.type === 'outbound' && msg.step) {
      lastOutboundStep = msg.step;
    } else if (msg.type === 'inbound' && lastOutboundStep) {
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

  const tabs: TabDefinition[] = [];
  const sortedSteps = Array.from(stepNumbers).sort((a, b) => a - b);

  // "New" tab if no steps exist, or "Email N" tabs for each existing step
  if (sortedSteps.length === 0) {
    // No outreach yet — show "New" tab
    tabs.push({
      key: 'new',
      label: 'New',
      generatesStep: 'step_1',
      state: draftByStep['step_1']
        ? (draftByStep['step_1'].status === 'generating' ? 'generating'
          : draftByStep['step_1'].status === 'generated' ? 'has_draft'
          : 'available')
        : 'available',
      scoreDelta: null,
      replyQuality: null,
    });
  } else {
    for (const n of sortedSteps) {
      const stepKey = `step_${n}`;
      // Legacy: step_2b mapped to step 3 by stepToNumber
      const actualStep = Object.keys(draftByStep).find(s => stepToNumber(s) === n) || stepKey;
      const draft = draftByStep[actualStep];

      let state: TabState = 'available';

      if (draft) {
        if (draft.status === 'generating') state = 'generating';
        else if (draft.status === 'generated') state = 'has_draft';
        else if (['sent', 'approved', 'sending'].includes(draft.status)) {
          // Check for reply
          if (repliesAfterStep[actualStep]) {
            state = 'has_reply';
          } else {
            state = 'waiting';
          }
        }
      }

      // Reply quality
      const reply = repliesAfterStep[actualStep];
      const replyQuality = reply ? assessReplyQuality(reply.body) : null;

      // Score delta — check both step key formats
      const scoreDelta = scoreDeltas[stepKey] ?? scoreDeltas[actualStep] ?? null;

      tabs.push({
        key: stepKey,
        label: `Email ${n}`,
        generatesStep: actualStep, // This tab edits/sends step_N
        state,
        scoreDelta,
        replyQuality,
      });
    }
  }

  // "Next" / "Ping" tab: always present when there are existing steps
  // "Ping" = last sent email got no reply (follow-up nudge)
  // "Next" = last sent email got a reply (continue conversation)
  const maxStep = sortedSteps.length > 0 ? sortedSteps[sortedSteps.length - 1] : 0;
  if (maxStep > 0) {
    const nextStepKey = `step_${maxStep + 1}`;
    const nextDraft = draftByStep[nextStepKey];
    let nextState: TabState = 'available';

    // Disable if last step hasn't been sent yet
    const lastStepKey = `step_${maxStep}`;
    const lastActualStep = Object.keys(draftByStep).find(s => stepToNumber(s) === maxStep) || lastStepKey;
    if (!sentSteps.has(lastActualStep)) {
      nextState = 'disabled';
    } else if (nextDraft) {
      if (nextDraft.status === 'generating') nextState = 'generating';
      else if (nextDraft.status === 'generated') nextState = 'has_draft';
    }

    // Label: "Ping" if last step is sent but has no reply (follow-up nudge)
    // "Next" if last step has a reply (continue conversation) or isn't sent yet (draft pending)
    const nextLabel = (sentSteps.has(lastActualStep) && !repliesAfterStep[lastActualStep]) ? 'Ping' : 'Next';

    tabs.push({
      key: 'next',
      label: nextLabel,
      generatesStep: nextStepKey,
      state: nextState,
      scoreDelta: null,
      replyQuality: null,
    });
  }

  // Decision tab: always last
  tabs.push({
    key: 'decision',
    label: 'Decision',
    generatesStep: null,
    state: 'available',
    scoreDelta: null,
    replyQuality: null,
  });

  return tabs;
}

/**
 * Suggest which tab to auto-select on applicant load.
 * Priority: pending draft > generating > farthest-along email step > 'next'/'new'
 *
 * "Farthest-along" = the last email step (step_N) that has been sent or replied to.
 * This shows where the conversation actually is, not the first reply.
 */
export function suggestActiveTab(tabs: TabDefinition[]): TabKey {
  // 1. Tab with a generated draft waiting for review (admin action needed)
  const hasDraft = tabs.find(t => t.state === 'has_draft');
  if (hasDraft) return hasDraft.key;

  // 2. Tab currently generating (show progress)
  const generating = tabs.find(t => t.state === 'generating');
  if (generating) return generating.key;

  // 3. Farthest-along email step (last step_N that is sent/waiting/has_reply)
  const emailTabs = tabs.filter(t =>
    t.key !== 'new' && t.key !== 'next' && t.key !== 'decision' &&
    (t.state === 'waiting' || t.state === 'has_reply' || t.state === 'sent')
  );
  if (emailTabs.length > 0) return emailTabs[emailTabs.length - 1].key;

  // 4. Any non-disabled, non-decision tab (includes 'next')
  const reachable = tabs.filter(t => t.state !== 'disabled' && t.key !== 'decision');
  if (reachable.length > 0) return reachable[reachable.length - 1].key;

  return tabs[0]?.key || 'new';
}

interface OutreachTabBarProps {
  tabs: TabDefinition[];
  activeTab: TabKey;
  onTabChange: (tab: TabKey) => void;
}

const QUALITY_COLORS: Record<string, string> = {
  good: 'bg-emerald-500',
  fair: 'bg-amber-500',
  thin: 'bg-red-500',
};

function TabIndicator({ state, replyQuality }: { state: TabState; replyQuality: ReplyQuality }) {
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
      return (
        <span className="flex items-center gap-0.5">
          <span className="w-1.5 h-1.5 rounded-full bg-orange-500 inline-block" />
          {replyQuality && (
            <span className={`w-1 h-1 rounded-full ${QUALITY_COLORS[replyQuality]} inline-block`} />
          )}
        </span>
      );
    default:
      return null;
  }
}

export function OutreachTabBar({ tabs, activeTab, onTabChange }: OutreachTabBarProps) {
  return (
    <div className="flex border-b border-[var(--fog-dark,#d1d5db)] bg-white px-2 shrink-0">
      {tabs.map((tab, idx) => {
        const isActive = tab.key === activeTab;
        const isDisabled = tab.state === 'disabled';
        // Show keyboard shortcut hint (1-indexed)
        const shortcutNum = idx + 1;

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
            title={`${tab.label} (${shortcutNum})`}
          >
            {tab.label}
            <TabIndicator state={isDisabled ? 'disabled' : tab.state} replyQuality={tab.replyQuality} />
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
