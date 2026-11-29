/** #10531: a date the transcript states as a relative phrase is grounded by the date in its file name. */
import { describe, expect, test } from 'bun:test';
import { groundSource, unsupportedNumericClaims } from '../src/core/cycle/synthesize-verify.ts';

// 2026-03-09 is a Monday.
const src = groundSource('conversations/2026-03-09-sync.txt', 'Alex: the budget review is due Friday.');

describe('dates resolved from the transcript file-name date', () => {
  test('a weekday resolved against the file-name date is grounded', () => {
    expect(unsupportedNumericClaims('The budget review is due 2026-03-13.', [src])).toEqual([]);
  });
  test('a date no phrase resolves to is still unsupported', () => {
    expect(unsupportedNumericClaims('The budget review is due 2026-03-14.', [src])).toEqual(['2026-03-14']);
  });
  test('without a file-name date nothing resolves', () => {
    const bare = groundSource('conversations/sync.txt', 'Alex: the budget review is due Friday.');
    expect(unsupportedNumericClaims('Due 2026-03-13.', [bare])).toEqual(['2026-03-13']);
  });
  test('yesterday, today and tomorrow resolve one day each way', () => {
    const rel = groundSource('notes/2026-03-09.md', 'We met yesterday, talk today, ship tomorrow.');
    expect(unsupportedNumericClaims('Met 2026-03-08, talked 2026-03-09, ship 2026-03-10.', [rel])).toEqual([]);
    expect(unsupportedNumericClaims('Ship 2026-03-11.', [rel])).toEqual(['2026-03-11']);
  });
});

describe('weekday direction', () => {
  test('a bare weekday does not ground the previous occurrence', () => {
    expect(unsupportedNumericClaims('Due 2026-03-06.', [src])).toEqual(['2026-03-06']);
  });
  test('"last Friday" grounds only the earlier occurrence', () => {
    const last = groundSource('conversations/2026-03-09-sync.txt', 'Alex: we shipped last Friday.');
    expect(unsupportedNumericClaims('Shipped 2026-03-06.', [last])).toEqual([]);
    expect(unsupportedNumericClaims('Shipped 2026-03-13.', [last])).toEqual(['2026-03-13']);
  });
  test('a habitual plural ("on Fridays") names no one date', () => {
    const habit = groundSource('conversations/2026-03-09-sync.txt', 'Alex: we sync on Fridays.');
    expect(unsupportedNumericClaims('Synced 2026-03-13.', [habit])).toEqual(['2026-03-13']);
  });
  test('"last Monday" on a Monday is the week before, not the anchor date', () => {
    const last = groundSource('conversations/2026-03-09-sync.txt', 'Alex: we met last Monday.');
    expect(unsupportedNumericClaims('Met 2026-03-02.', [last])).toEqual([]);
    expect(unsupportedNumericClaims('Met 2026-03-16.', [last])).toEqual(['2026-03-16']);
  });
});
