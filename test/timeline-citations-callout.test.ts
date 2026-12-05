import { describe, expect, test } from 'bun:test';
import { parseInlineCitationTimelineEntries } from '../src/core/timeline-citations.ts';

describe('inline citations inside a callout', () => {
  test('summary is the cited line, not the whole callout block', () => {
    const content = [
      '> [!question] Why go to the temple? `Q1`',
      '> > Go and you will know',
      '> > Said it [Source: me, notes, 2026-11-29]',
      '> Answered one so far.',
    ].join('\n');
    const entries = parseInlineCitationTimelineEntries(content);
    expect(entries.map(e => e.date)).toEqual(['2026-11-29']);
    expect(entries[0]!.summary).toBe('Said it');
  });
});
