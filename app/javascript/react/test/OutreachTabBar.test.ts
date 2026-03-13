import { describe, it, expect } from 'vitest';
import {
  deriveTabStates,
  suggestActiveTab,
  getNextStep,
  deriveConversationState,
} from '../membership_reviewer/OutreachTabBar';
import type { OutreachDraftByStep, OutreachThreadMessage, ScoreHistoryEntry } from '../membership_reviewer/OutreachTypes';

// ─── Helpers ──────────────────────────────────────────────────

function makeDraft(step: string, status: string): OutreachDraftByStep {
  return {
    id: Math.random() * 10000 | 0,
    step,
    status,
    subject: null,
    body: null,
    generated_subject: `Subject for ${step}`,
    generated_body: `Body for ${step}`,
    final_subject: null,
    final_body: null,
    sent_at: null,
  };
}

function makeOutbound(step: string, daysAgo: number): OutreachThreadMessage {
  return {
    type: 'outbound',
    step,
    body: `Outbound for ${step}`,
    at: new Date(Date.now() - daysAgo * 86400000).toISOString(),
  };
}

function makeInbound(daysAgo: number, body = 'Reply from applicant'): OutreachThreadMessage {
  return {
    type: 'inbound',
    step: null,
    body,
    at: new Date(Date.now() - daysAgo * 86400000).toISOString(),
  };
}

// ─── deriveTabStates ──────────────────────────────────────────

describe('deriveTabStates', () => {
  it('shows New + Decision when no drafts exist', () => {
    const tabs = deriveTabStates([], [], null);
    expect(tabs).toHaveLength(2);
    expect(tabs[0].key).toBe('new');
    expect(tabs[0].label).toBe('New');
    expect(tabs[0].generatesStep).toBe('step_1');
    expect(tabs[0].state).toBe('available');
    expect(tabs[1].key).toBe('decision');
  });

  it('shows Email 1 + Next + Decision when step_1 draft exists', () => {
    const drafts = [makeDraft('step_1', 'generated')];
    const tabs = deriveTabStates(drafts, [], null);

    expect(tabs).toHaveLength(3);
    expect(tabs[0].key).toBe('step_1');
    expect(tabs[0].label).toBe('Email 1');
    expect(tabs[0].state).toBe('has_draft');
    expect(tabs[0].generatesStep).toBe('step_1');
    expect(tabs[1].key).toBe('next');
    expect(tabs[1].state).toBe('disabled'); // step_1 not sent yet
    expect(tabs[2].key).toBe('decision');
  });

  it('enables Next tab when last step is sent', () => {
    const drafts = [makeDraft('step_1', 'sent')];
    const tabs = deriveTabStates(drafts, [], null);

    const nextTab = tabs.find(t => t.key === 'next');
    expect(nextTab).toBeDefined();
    expect(nextTab!.state).toBe('available');
    expect(nextTab!.generatesStep).toBe('step_2');
  });

  it('labels "Ping" when last sent email has no reply', () => {
    const drafts = [makeDraft('step_1', 'sent')];
    const thread = [makeOutbound('step_1', 2)];
    const tabs = deriveTabStates(drafts, thread, null);

    const nextTab = tabs.find(t => t.key === 'next');
    expect(nextTab!.label).toBe('Ping');
  });

  it('labels "Next" when last sent email has a reply', () => {
    const drafts = [makeDraft('step_1', 'sent')];
    const thread = [makeOutbound('step_1', 2), makeInbound(1)];
    const tabs = deriveTabStates(drafts, thread, null);

    const nextTab = tabs.find(t => t.key === 'next');
    expect(nextTab!.label).toBe('Next');
  });

  it('shows waiting state for sent email with no reply', () => {
    const drafts = [makeDraft('step_1', 'sent')];
    const thread = [makeOutbound('step_1', 2)];
    const tabs = deriveTabStates(drafts, thread, null);

    const step1Tab = tabs.find(t => t.key === 'step_1');
    expect(step1Tab!.state).toBe('waiting');
  });

  it('shows has_reply state when reply exists', () => {
    const drafts = [makeDraft('step_1', 'sent')];
    const thread = [makeOutbound('step_1', 2), makeInbound(1)];
    const tabs = deriveTabStates(drafts, thread, null);

    const step1Tab = tabs.find(t => t.key === 'step_1');
    expect(step1Tab!.state).toBe('has_reply');
  });

  it('derives multiple exchange tabs (Email 1, Email 2, Email 3)', () => {
    const drafts = [
      makeDraft('step_1', 'sent'),
      makeDraft('step_2', 'sent'),
      makeDraft('step_3', 'generated'),
    ];
    const tabs = deriveTabStates(drafts, [], null);

    const labels = tabs.map(t => t.label);
    expect(labels).toEqual(['Email 1', 'Email 2', 'Email 3', 'Next', 'Decision']);
  });

  it('handles 5 exchanges', () => {
    const drafts = Array.from({ length: 5 }, (_, i) =>
      makeDraft(`step_${i + 1}`, i < 4 ? 'sent' : 'generated')
    );
    const tabs = deriveTabStates(drafts, [], null);

    expect(tabs.filter(t => t.key.startsWith('step_'))).toHaveLength(5);
    expect(tabs.find(t => t.key === 'next')).toBeDefined();
    expect(tabs.find(t => t.key === 'decision')).toBeDefined();
  });

  it('shows generating state', () => {
    const drafts = [makeDraft('step_1', 'generating')];
    const tabs = deriveTabStates(drafts, [], null);

    const step1Tab = tabs.find(t => t.key === 'step_1');
    expect(step1Tab!.state).toBe('generating');
  });

  it('handles legacy step_2b mapping', () => {
    const drafts = [makeDraft('step_2b', 'sent')];
    const tabs = deriveTabStates(drafts, [], null);

    // step_2b maps to step number 3
    const stepTab = tabs.find(t => t.label === 'Email 3');
    expect(stepTab).toBeDefined();
    expect(stepTab!.generatesStep).toBe('step_2b');
  });
});

// ─── Reply quality ────────────────────────────────────────────

describe('reply quality indicator', () => {
  it('marks thin reply (<50 words)', () => {
    const drafts = [makeDraft('step_1', 'sent')];
    const thread = [
      makeOutbound('step_1', 2),
      makeInbound(1, 'Short reply here.'),
    ];
    const tabs = deriveTabStates(drafts, thread, null);
    const step1 = tabs.find(t => t.key === 'step_1');
    expect(step1!.replyQuality).toBe('thin');
  });

  it('marks fair reply (50-100 words)', () => {
    const drafts = [makeDraft('step_1', 'sent')];
    const words = Array(60).fill('word').join(' ');
    const thread = [
      makeOutbound('step_1', 2),
      makeInbound(1, words),
    ];
    const tabs = deriveTabStates(drafts, thread, null);
    const step1 = tabs.find(t => t.key === 'step_1');
    expect(step1!.replyQuality).toBe('fair');
  });

  it('marks good reply (>100 words)', () => {
    const drafts = [makeDraft('step_1', 'sent')];
    const words = Array(120).fill('word').join(' ');
    const thread = [
      makeOutbound('step_1', 2),
      makeInbound(1, words),
    ];
    const tabs = deriveTabStates(drafts, thread, null);
    const step1 = tabs.find(t => t.key === 'step_1');
    expect(step1!.replyQuality).toBe('good');
  });

  it('returns null quality for tabs without replies', () => {
    const drafts = [makeDraft('step_1', 'generated')];
    const tabs = deriveTabStates(drafts, [], null);
    const step1 = tabs.find(t => t.key === 'step_1');
    expect(step1!.replyQuality).toBeNull();
  });
});

// ─── Score deltas ─────────────────────────────────────────────

describe('score deltas', () => {
  it('attaches score delta from history to correct tab', () => {
    const drafts = [makeDraft('step_1', 'sent')];
    const history: ScoreHistoryEntry[] = [
      { trigger: 'step_1', score: 55, previous_score: 40, delta: 15, scored_at: new Date().toISOString() },
    ];
    const tabs = deriveTabStates(drafts, [], history);
    const step1 = tabs.find(t => t.key === 'step_1');
    expect(step1!.scoreDelta).toBe(15);
  });

  it('shows null delta when no score history', () => {
    const drafts = [makeDraft('step_1', 'sent')];
    const tabs = deriveTabStates(drafts, [], null);
    const step1 = tabs.find(t => t.key === 'step_1');
    expect(step1!.scoreDelta).toBeNull();
  });
});

// ─── suggestActiveTab ─────────────────────────────────────────

describe('suggestActiveTab', () => {
  it('selects tab with draft', () => {
    const drafts = [
      makeDraft('step_1', 'sent'),
      makeDraft('step_2', 'generated'),
    ];
    const tabs = deriveTabStates(drafts, [], null);
    expect(suggestActiveTab(tabs)).toBe('step_2');
  });

  it('selects tab with reply over waiting', () => {
    const drafts = [makeDraft('step_1', 'sent')];
    const thread = [makeOutbound('step_1', 2), makeInbound(1)];
    const tabs = deriveTabStates(drafts, thread, null);
    expect(suggestActiveTab(tabs)).toBe('step_1');
  });

  it('selects generating tab when no draft/reply', () => {
    const drafts = [makeDraft('step_1', 'generating')];
    const tabs = deriveTabStates(drafts, [], null);
    expect(suggestActiveTab(tabs)).toBe('step_1');
  });

  it('selects farthest-along email step when all sent', () => {
    const drafts = [
      makeDraft('step_1', 'sent'),
      makeDraft('step_2', 'sent'),
    ];
    const tabs = deriveTabStates(drafts, [], null);
    // Farthest-along sent email is step_2, not "next"
    expect(suggestActiveTab(tabs)).toBe('step_2');
  });

  it('selects farthest email (step_4) not first reply (step_1) with 4 sent emails', () => {
    const drafts = [
      makeDraft('step_1', 'sent'),
      makeDraft('step_2', 'sent'),
      makeDraft('step_3', 'sent'),
      makeDraft('step_4', 'sent'),
    ];
    const thread = [
      makeOutbound('step_1', 10),
      makeInbound(9, 'Ok well fuck you very much too.'),
      makeOutbound('step_2', 7),
      makeOutbound('step_3', 5),
      makeOutbound('step_4', 3),
    ];
    const tabs = deriveTabStates(drafts, thread, null);
    // Should select step_4 (farthest-along), not step_1 (has_reply)
    expect(suggestActiveTab(tabs)).toBe('step_4');
  });

  it('falls back to first tab for empty state', () => {
    const tabs = deriveTabStates([], [], null);
    expect(suggestActiveTab(tabs)).toBe('new');
  });
});

// ─── getNextStep ──────────────────────────────────────────────

describe('getNextStep', () => {
  it('returns step_1 for empty drafts', () => {
    expect(getNextStep([])).toBe('step_1');
  });

  it('returns step_2 when step_1 exists', () => {
    expect(getNextStep([makeDraft('step_1', 'sent')])).toBe('step_2');
  });

  it('returns step_4 when step_1, step_2, step_3 exist', () => {
    const drafts = [
      makeDraft('step_1', 'sent'),
      makeDraft('step_2', 'sent'),
      makeDraft('step_3', 'generated'),
    ];
    expect(getNextStep(drafts)).toBe('step_4');
  });

  it('handles legacy step_2b', () => {
    const drafts = [
      makeDraft('step_1', 'sent'),
      makeDraft('step_2', 'sent'),
      makeDraft('step_2b', 'sent'), // maps to step 3
    ];
    expect(getNextStep(drafts)).toBe('step_4');
  });
});

// ─── activeOutreachStep logic ─────────────────────────────────
// Tests the composition: when suggestActiveTab picks a tab in has_reply or
// waiting state, the step for generation should be getNextStep(drafts),
// NOT the suggested tab's generatesStep. This was the root cause of
// duplicate step_1 generation on membership #3155.

describe('activeOutreachStep derivation', () => {
  it('returns next step when suggested tab state is has_reply', () => {
    // Step 1 sent, reply received → suggested tab = step_1 (has_reply)
    // Active outreach step should be step_2, not step_1
    const drafts = [makeDraft('step_1', 'sent')];
    const thread = [makeOutbound('step_1', 2), makeInbound(1)];
    const tabs = deriveTabStates(drafts, thread, null);
    const suggestedKey = suggestActiveTab(tabs);
    const suggestedTab = tabs.find(t => t.key === suggestedKey)!;

    expect(suggestedTab.state).toBe('has_reply');
    // The fix: use getNextStep when state is has_reply
    const activeStep = suggestedTab.state === 'has_reply' || suggestedTab.state === 'waiting'
      ? getNextStep(drafts)
      : suggestedTab.generatesStep || 'step_1';
    expect(activeStep).toBe('step_2');
  });

  it('returns next step when suggested tab state is waiting', () => {
    // Step 1 sent, no reply → suggested tab = step_1 (waiting)
    // "Follow Up" button should generate step_2, not step_1
    const drafts = [makeDraft('step_1', 'sent')];
    const thread = [makeOutbound('step_1', 2)];
    const tabs = deriveTabStates(drafts, thread, null);
    const suggestedKey = suggestActiveTab(tabs);
    const suggestedTab = tabs.find(t => t.key === suggestedKey)!;

    expect(suggestedTab.state).toBe('waiting');
    const activeStep = suggestedTab.state === 'has_reply' || suggestedTab.state === 'waiting'
      ? getNextStep(drafts)
      : suggestedTab.generatesStep || 'step_1';
    expect(activeStep).toBe('step_2');
  });

  it('returns next step after multi-step exchange with reply', () => {
    // Steps 1,2 sent, reply after step 2 → should generate step_3
    const drafts = [
      makeDraft('step_1', 'sent'),
      makeDraft('step_2', 'sent'),
    ];
    const thread = [
      makeOutbound('step_1', 5),
      makeInbound(4),
      makeOutbound('step_2', 2),
      makeInbound(1),
    ];
    const tabs = deriveTabStates(drafts, thread, null);
    const suggestedKey = suggestActiveTab(tabs);
    const suggestedTab = tabs.find(t => t.key === suggestedKey)!;

    expect(suggestedTab.state).toBe('has_reply');
    const activeStep = suggestedTab.state === 'has_reply' || suggestedTab.state === 'waiting'
      ? getNextStep(drafts)
      : suggestedTab.generatesStep || 'step_1';
    expect(activeStep).toBe('step_3');
  });
});

// ─── deriveConversationState ─────────────────────────────────

describe('deriveConversationState', () => {
  it('returns "Draft ready" when a draft exists', () => {
    const drafts = [makeDraft('step_1', 'generated')];
    const tabs = deriveTabStates(drafts, [], null);
    const state = deriveConversationState(tabs);
    expect(state.label).toBe('Draft ready');
    expect(state.color).toContain('blue');
  });

  it('returns "Generating..." when generating', () => {
    const drafts = [makeDraft('step_1', 'generating')];
    const tabs = deriveTabStates(drafts, [], null);
    const state = deriveConversationState(tabs);
    expect(state.label).toBe('Generating...');
    expect(state.color).toContain('amber');
  });

  it('returns "Reply received" when reply exists', () => {
    const drafts = [makeDraft('step_1', 'sent')];
    const thread = [makeOutbound('step_1', 2), makeInbound(1)];
    const tabs = deriveTabStates(drafts, thread, null);
    const state = deriveConversationState(tabs);
    expect(state.label).toBe('Reply received');
    expect(state.color).toContain('orange');
  });

  it('returns "N sent" for sent emails awaiting reply', () => {
    const drafts = [
      makeDraft('step_1', 'sent'),
      makeDraft('step_2', 'sent'),
    ];
    const thread = [makeOutbound('step_1', 3), makeOutbound('step_2', 1)];
    const tabs = deriveTabStates(drafts, thread, null);
    const state = deriveConversationState(tabs);
    expect(state.label).toBe('2 sent');
  });

  it('returns empty label for no outreach', () => {
    const tabs = deriveTabStates([], [], null);
    const state = deriveConversationState(tabs);
    expect(state.label).toBe('');
  });

  it('prioritizes draft over sent count', () => {
    const drafts = [
      makeDraft('step_1', 'sent'),
      makeDraft('step_2', 'generated'),
    ];
    const tabs = deriveTabStates(drafts, [], null);
    const state = deriveConversationState(tabs);
    expect(state.label).toBe('Draft ready');
  });
});
