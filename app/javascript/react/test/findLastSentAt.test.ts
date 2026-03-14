import { describe, it, expect } from 'vitest';
import { findLastSentAt } from '../membership_reviewer/ConversationView';
import type { OutreachDraftByStep } from '../membership_reviewer/OutreachTypes';

function makeDraft(overrides: Partial<OutreachDraftByStep> = {}): OutreachDraftByStep {
  return {
    id: 1,
    step: 'step_1',
    status: 'generated',
    subject: 'Subject',
    body: 'Body',
    generated_subject: 'Subject',
    generated_body: 'Body',
    final_subject: null,
    final_body: null,
    sent_at: null,
    approved_at: null,
    metadata: null,
    ...overrides,
  };
}

describe('findLastSentAt', () => {
  it('returns sent_at when available', () => {
    const drafts = [makeDraft({ status: 'sent', sent_at: '2026-03-13T10:00:00Z' })];
    expect(findLastSentAt(drafts)).toBe('2026-03-13T10:00:00Z');
  });

  it('returns approved_at as fallback for approved status (async job gap)', () => {
    const drafts = [makeDraft({ status: 'approved', approved_at: '2026-03-13T10:00:00Z', sent_at: null })];
    expect(findLastSentAt(drafts)).toBe('2026-03-13T10:00:00Z');
  });

  it('returns approved_at as fallback for sending status', () => {
    const drafts = [makeDraft({ status: 'sending', approved_at: '2026-03-13T10:00:00Z', sent_at: null })];
    expect(findLastSentAt(drafts)).toBe('2026-03-13T10:00:00Z');
  });

  it('prefers sent_at over approved_at when both present', () => {
    const drafts = [makeDraft({
      status: 'sent',
      approved_at: '2026-03-13T09:00:00Z',
      sent_at: '2026-03-13T10:00:00Z',
    })];
    expect(findLastSentAt(drafts)).toBe('2026-03-13T10:00:00Z');
  });

  it('does NOT use approved_at for generated status', () => {
    const drafts = [makeDraft({ status: 'generated', approved_at: '2026-03-13T10:00:00Z' })];
    expect(findLastSentAt(drafts)).toBeNull();
  });

  it('returns the latest timestamp across multiple drafts', () => {
    const drafts = [
      makeDraft({ id: 1, step: 'step_1', status: 'sent', sent_at: '2026-03-13T08:00:00Z', approved_at: '2026-03-13T07:00:00Z' }),
      makeDraft({ id: 2, step: 'step_2', status: 'approved', sent_at: null, approved_at: '2026-03-13T10:00:00Z' }),
    ];
    expect(findLastSentAt(drafts)).toBe('2026-03-13T10:00:00Z');
  });

  it('returns null when no drafts exist', () => {
    expect(findLastSentAt([])).toBeNull();
  });

  it('returns null when all drafts are in generated/failed status', () => {
    const drafts = [
      makeDraft({ status: 'generated', sent_at: null }),
      makeDraft({ id: 2, status: 'failed', sent_at: null }),
    ];
    expect(findLastSentAt(drafts)).toBeNull();
  });
});
