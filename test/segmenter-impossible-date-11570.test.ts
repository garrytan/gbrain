import { describe, expect, test } from 'bun:test';
import { segmentString } from '../src/core/page-body/segmenter.ts';
import { initialEntryState } from '../src/core/page-body/entry-state.ts';

const opts = { byteStart: 0, lineStart: 0, fenceTrust: 'trusted', end: 'eof' } as const;
const run = (body: string) => segmentString(body, initialEntryState({ region: 'truth' }), opts);

describe('segment date range ignores impossible calendar days (#11570)', () => {
  test('impossible date alone yields no date range', () => {
    const [seg] = run('# Notes\n\nThe parser accepts 2026-02-31 as a date.\n');
    expect(seg.dateMin).toBeNull();
    expect(seg.dateMax).toBeNull();
  });

  test('impossible dates at the extremes do not become min/max', () => {
    const [seg] = run('2026-02-30 then 2026-05-04 and 2026-12-10 and 2026-11-31 and 2025-02-29\n');
    expect(seg.dateMin).toBe('2026-05-04');
    expect(seg.dateMax).toBe('2026-12-10');
  });

  test('leap day in a leap year is kept', () => {
    const [seg] = run('on 2024-02-29\n');
    expect(seg.dateMin).toBe('2024-02-29');
  });
});
