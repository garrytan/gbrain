/**
 * #10531 / #10534: synthesize-verify keeps ISO dates resolved from relative
 * phrases in a transcript (anchored to the filename date or frontmatter date),
 * respects past vs future weekday tense, preserves speaker attribution on
 * decision claims, and never leaks month/day across unrelated years.
 */
import { describe, expect, test } from 'bun:test';
import { groundSource, unsupportedNumericClaims, verifyBody } from '../src/core/cycle/synthesize-verify.ts';
import { resolvedRelativeDates } from '../src/core/cycle/synthesize-verify-relative-dates.ts';

// 2026-03-09 is a Monday.
const futureSrc = groundSource('conversations/2026-03-09-sync.txt', 'Alex: the budget review is due Friday.');

describe('relative date resolution from filename date (#10531)', () => {
  test('a future weekday resolved against the filename date is accepted', () => {
    expect(unsupportedNumericClaims('The budget review is due 2026-03-13.', [futureSrc])).toEqual([]);
  });

  test('an unrelated date is still flagged', () => {
    expect(unsupportedNumericClaims('The budget review is due 2026-03-14.', [futureSrc])).toEqual(['2026-03-14']);
  });

  test('resolved relative dates are year-exact and do not match other years', () => {
    expect(unsupportedNumericClaims('The budget review is due 2025-03-13.', [futureSrc])).toEqual(['2025-03-13']);
    expect(unsupportedNumericClaims('The budget review is due 2027-03-13.', [futureSrc])).toEqual(['2027-03-13']);
  });

  test('yesterday, today, and tomorrow resolve cleanly against the anchor date', () => {
    const src = groundSource(
      'conversations/2026-03-09-sync.txt',
      'Alex: yesterday we tested staging, today we finalize notes, and tomorrow we deploy.',
    );
    expect(unsupportedNumericClaims('Tested 2026-03-08, finalized 2026-03-09, deployed 2026-03-10.', [src])).toEqual([]);
    expect(unsupportedNumericClaims('Tested 2025-03-08 and deployed 2027-03-10.', [src])).toEqual(['2025-03-08', '2027-03-10']);
  });

  test('without a filename or frontmatter date nothing resolves', () => {
    const bare = groundSource('conversations/sync.txt', 'Alex: the budget review is due Friday.');
    expect(unsupportedNumericClaims('Due 2026-03-13.', [bare])).toEqual(['2026-03-13']);
  });

  test('an invalid calendar date in the filename resolves nothing', () => {
    const bogus = groundSource('conversations/2026-02-30-sync.txt', 'Alex: the budget review is due tomorrow.');
    expect(unsupportedNumericClaims('Due 2026-03-03.', [bogus])).toEqual(['2026-03-03']);
  });
});

describe('frontmatter date anchor', () => {
  test('uses YAML frontmatter date when the filename has no date', () => {
    const fmSrc = groundSource(
      'conversations/weekly-sync.md',
      '---\ntitle: Weekly Sync\ndate: 2026-03-09\n---\n\nAlex: the budget review is due Friday.\n',
    );
    expect(unsupportedNumericClaims('The budget review is due 2026-03-13.', [fmSrc])).toEqual([]);
    expect(unsupportedNumericClaims('The budget review is due 2026-03-14.', [fmSrc])).toEqual(['2026-03-14']);
    expect(unsupportedNumericClaims('The budget review is due 2025-03-13.', [fmSrc])).toEqual(['2025-03-13']);
  });

  test('weekday word inside YAML frontmatter metadata does not fabricate a resolved date', () => {
    const fmSrc = groundSource(
      'conversations/weekly-sync.md',
      '---\ntitle: Friday Notes\ndate: 2026-03-09\n---\n\nAlex: we discussed architecture.\n',
    );
    expect(unsupportedNumericClaims('Due 2026-03-13.', [fmSrc])).toEqual(['2026-03-13']);
  });
});

describe('weekday direction and tense', () => {
  test('a prospective weekday does not accept the previous occurrence', () => {
    expect(unsupportedNumericClaims('Due 2026-03-06.', [futureSrc])).toEqual(['2026-03-06']);
  });

  test('"last Friday" resolves to the earlier occurrence only', () => {
    const last = groundSource('conversations/2026-03-09-sync.txt', 'Alex: we shipped last Friday.');
    expect(unsupportedNumericClaims('Shipped 2026-03-06.', [last])).toEqual([]);
    expect(unsupportedNumericClaims('Shipped 2026-03-13.', [last])).toEqual(['2026-03-13']);
  });

  test('"last Monday" on a Monday resolves to the prior week, not the anchor date', () => {
    const last = groundSource('conversations/2026-03-09-sync.txt', 'Alex: we met last Monday.');
    expect(unsupportedNumericClaims('Met 2026-03-02.', [last])).toEqual([]);
    expect(unsupportedNumericClaims('Met 2026-03-16.', [last])).toEqual(['2026-03-16']);
  });

  test('past-tense bare weekdays resolve backward, not forward', () => {
    const shipped = groundSource('conversations/2026-03-09-sync.txt', 'Alex: we shipped the release on Friday.');
    expect(unsupportedNumericClaims('Shipped 2026-03-06.', [shipped])).toEqual([]);
    expect(unsupportedNumericClaims('Shipped 2026-03-13.', [shipped])).toEqual(['2026-03-13']);

    const met = groundSource('conversations/2026-03-09-sync.txt', 'Alex: we met on Thursday to review metrics.');
    expect(unsupportedNumericClaims('Met 2026-03-05.', [met])).toEqual([]);
    expect(unsupportedNumericClaims('Met 2026-03-12.', [met])).toEqual(['2026-03-12']);
  });

  test('mixed past clause and future clause in one sentence resolve in their own directions', () => {
    const mixed = groundSource(
      'conversations/2026-03-09-sync.txt',
      'Alex: we decided on Tuesday to ship by Friday.',
    );
    expect(unsupportedNumericClaims('Decided 2026-03-03 to ship by 2026-03-13.', [mixed])).toEqual([]);
    expect(unsupportedNumericClaims('Decided 2026-03-10.', [mixed])).toEqual(['2026-03-10']);
    expect(unsupportedNumericClaims('Ship by 2026-03-06.', [mixed])).toEqual(['2026-03-06']);
  });

  test('passive prospective clause ("is scheduled for Friday") resolves forward', () => {
    const sched = groundSource('conversations/2026-03-09-sync.txt', 'Alex: the review is scheduled for Friday.');
    expect(unsupportedNumericClaims('Review scheduled for 2026-03-13.', [sched])).toEqual([]);
    expect(unsupportedNumericClaims('Review scheduled for 2026-03-06.', [sched])).toEqual(['2026-03-06']);
  });
});

describe('speaker attribution for resolved relative dates', () => {
  test('decision attributed to a speaker who never stated or accepted the relative date is caught', () => {
    const src = groundSource(
      'conversations/2026-03-09-chat.txt',
      'Assistant: We should launch on Friday.\nUser: Let us wait and check staging first.\n',
    );
    const misattributed = verifyBody('User decided to launch on 2026-03-13.', [src]);
    expect(misattributed.failures.number_not_in_source).toBe(0);
    expect(misattributed.failures.decision_misattributed).toBe(1);
    expect(misattributed.quarantined).toHaveLength(1);
  });

  test('decision passes when the named speaker stated or accepted the relative date', () => {
    const accepted = groundSource(
      'conversations/2026-03-09-chat.txt',
      'Assistant: We should launch on Friday.\nUser: Yes, do that.\n',
    );
    const ok = verifyBody('User decided to launch on 2026-03-13.', [accepted]);
    expect(ok.failures.number_not_in_source).toBe(0);
    expect(ok.failures.decision_misattributed).toBe(0);
    expect(ok.quarantined).toEqual([]);
  });

  test('supersededClaims catches a later user turn negating the same relative weekday', () => {
    const retracted = groundSource(
      'conversations/2026-03-09-chat.txt',
      'User: "We should ship the budget review on Friday"\nAssistant: Noted.\nUser: Actually scratch Friday, not Friday.\n',
    );
    const res = verifyBody('"We should ship the budget review on Friday" targets 2026-03-13.', [retracted], { supersession: true });
    expect(res.failures.superseded_in_source).toBe(1);
    expect(res.quarantined).toHaveLength(1);
  });

  test('"this <weekday>" follows clause tense instead of unconditionally projecting forward', () => {
    // 2026-03-12 is a Thursday.
    const pastThis = groundSource('conversations/2026-03-12-sync.txt', 'Alex: we met this Monday to review the roadmap.');
    expect(unsupportedNumericClaims('Met 2026-03-09.', [pastThis])).toEqual([]);
    expect(unsupportedNumericClaims('Met 2026-03-16.', [pastThis])).toEqual(['2026-03-16']);

    const futureThis = groundSource('conversations/2026-03-12-sync.txt', 'Alex: the demo is this Friday.');
    expect(unsupportedNumericClaims('Demo 2026-03-13.', [futureThis])).toEqual([]);
    expect(unsupportedNumericClaims('Demo 2026-03-06.', [futureThis])).toEqual(['2026-03-06']);

    const sameDayThis = groundSource('conversations/2026-03-12-sync.txt', 'Alex: we shipped this Thursday.');
    expect(unsupportedNumericClaims('Shipped 2026-03-12.', [sameDayThis])).toEqual([]);
  });

  test('explicitly dated weekdays do not invent spurious relative dates', () => {
    const anchor = Date.UTC(2026, 2, 9);
    expect(resolvedRelativeDates('The review is on Friday, March 6.', anchor)).toEqual([]);
    expect(resolvedRelativeDates('The review was on March 6 (Friday).', anchor)).toEqual([]);
    expect(resolvedRelativeDates('Shipped Friday, 6th of March.', anchor)).toEqual([]);
    expect(resolvedRelativeDates('Audit ran Friday, 2026-03-06.', anchor)).toEqual([]);
    expect(resolvedRelativeDates('On 2026-03-06, Friday, we closed.', anchor)).toEqual([]);
    expect(resolvedRelativeDates('Friday may be busy for the launch.', anchor)).toEqual(['2026-03-13']);

    const src = groundSource(
      'conversations/2026-03-09-sync.txt',
      'User: The review is on Friday, March 6.',
    );
    expect(unsupportedNumericClaims('The review is on 2026-03-13.', [src])).toEqual(['2026-03-13']);
    const fabricated = verifyBody('The review is on 2026-03-13.', [src]);
    expect(fabricated.quarantined).toHaveLength(1);
    expect(unsupportedNumericClaims('The review is on 2026-03-06.', [src])).toEqual([]);
    const actual = verifyBody('The review is on 2026-03-06.', [src]);
    expect(actual.quarantined).toEqual([]);
  });
});
