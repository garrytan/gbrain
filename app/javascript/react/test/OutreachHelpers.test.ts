import { describe, it, expect } from 'vitest';
import { findTriggeringReply, hasReplyAfterStep } from '../membership_reviewer/OutreachTypes';
import type { OutreachThreadMessage } from '../membership_reviewer/OutreachTypes';

// ─── Helpers ──────────────────────────────────────────────────

function makeOutbound(step: string, daysAgo: number): OutreachThreadMessage {
  return { type: 'outbound', step, body: `Outbound for ${step}`, at: new Date(Date.now() - daysAgo * 86400000).toISOString() };
}

function makeInbound(daysAgo: number, body = 'Reply from applicant'): OutreachThreadMessage {
  return { type: 'inbound', step: null, body, at: new Date(Date.now() - daysAgo * 86400000).toISOString() };
}

// ─── findTriggeringReply ──────────────────────────────────────

describe('findTriggeringReply', () => {
  it('returns the inbound before step_2 outbound', () => {
    const thread = [makeOutbound('step_1', 5), makeInbound(4, 'Reply 1'), makeOutbound('step_2', 3)];
    const reply = findTriggeringReply(thread, 'step_2');
    expect(reply?.body).toBe('Reply 1');
  });

  it('returns the inbound before step_3 outbound', () => {
    const thread = [
      makeOutbound('step_1', 5), makeInbound(4, 'Reply 1'),
      makeOutbound('step_2', 3), makeInbound(2, 'Reply 2'),
      makeOutbound('step_3', 1),
    ];
    const reply = findTriggeringReply(thread, 'step_3');
    expect(reply?.body).toBe('Reply 2');
  });

  it('returns null for step_1 (no prior inbound)', () => {
    const thread = [makeOutbound('step_1', 5)];
    expect(findTriggeringReply(thread, 'step_1')).toBeNull();
  });

  it('returns null for empty thread', () => {
    expect(findTriggeringReply([], 'step_1')).toBeNull();
  });

  it('returns null when step is not in thread', () => {
    const thread = [makeOutbound('step_1', 5)];
    expect(findTriggeringReply(thread, 'step_3')).toBeNull();
  });

  it('returns the last inbound when multiple exist between steps', () => {
    const thread = [
      makeOutbound('step_1', 5),
      makeInbound(4, 'First reply'),
      makeInbound(3, 'Second reply'),
      makeOutbound('step_2', 2),
    ];
    const reply = findTriggeringReply(thread, 'step_2');
    expect(reply?.body).toBe('Second reply');
  });
});

// ─── hasReplyAfterStep ────────────────────────────────────────

describe('hasReplyAfterStep', () => {
  it('returns true when reply exists after step outbound', () => {
    const thread = [makeOutbound('step_1', 5), makeInbound(4)];
    expect(hasReplyAfterStep(thread, 'step_1')).toBe(true);
  });

  it('returns false when no reply after step outbound', () => {
    const thread = [makeOutbound('step_1', 5)];
    expect(hasReplyAfterStep(thread, 'step_1')).toBe(false);
  });

  it('returns false when step is not in thread', () => {
    const thread = [makeOutbound('step_1', 5)];
    expect(hasReplyAfterStep(thread, 'step_3')).toBe(false);
  });
});
