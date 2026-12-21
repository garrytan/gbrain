import { describe, expect, test } from 'bun:test';
import { spliceTimelineIntoFileText } from '../src/core/timeline-write-through.ts';

function bullets(text: string): string[] {
  return text.split('\n').filter(l => l.startsWith('- **'));
}

describe('spliceTimelineIntoFileText newest-first defaults and same-day ordering (#11787)', () => {
  test('a new same-day entry goes above existing bullets on a newest-first timeline', () => {
    const file = [
      '# Page', '', '<!-- timeline -->', '', '## Timeline', '',
      '- **2026-12-14** | src — event at 07:30',
      '- **2026-12-10** | src — older event', '',
    ].join('\n');
    const out = spliceTimelineIntoFileText(file, '2026-12-14', '- **2026-12-14** | src — event at 08:30');
    expect(bullets(out)).toEqual([
      '- **2026-12-14** | src — event at 08:30',
      '- **2026-12-14** | src — event at 07:30',
      '- **2026-12-10** | src — older event',
    ]);
  });

  test('a single-bullet timeline defaults newest-first instead of locking oldest-first (comment 7752071895)', () => {
    const file = [
      '# Page', '', '<!-- timeline -->', '', '## Timeline', '',
      '- **2026-12-10** | seed — initial note', '',
    ].join('\n');
    const newer = spliceTimelineIntoFileText(file, '2026-12-14', '- **2026-12-14** | src — follow-up');
    expect(bullets(newer)).toEqual([
      '- **2026-12-14** | src — follow-up',
      '- **2026-12-10** | seed — initial note',
    ]);
    const older = spliceTimelineIntoFileText(file, '2026-12-01', '- **2026-12-01** | src — earlier');
    expect(bullets(older)).toEqual([
      '- **2026-12-10** | seed — initial note',
      '- **2026-12-01** | src — earlier',
    ]);
  });

  test('an all-same-date timeline defaults newest-first', () => {
    const file = [
      '# Page', '', '<!-- timeline -->', '', '## Timeline', '',
      '- **2026-12-14** | src — second',
      '- **2026-12-14** | src — first', '',
    ].join('\n');
    const sameDay = spliceTimelineIntoFileText(file, '2026-12-14', '- **2026-12-14** | src — third');
    expect(bullets(sameDay)).toEqual([
      '- **2026-12-14** | src — third',
      '- **2026-12-14** | src — second',
      '- **2026-12-14** | src — first',
    ]);
    const nextDay = spliceTimelineIntoFileText(file, '2026-12-15', '- **2026-12-15** | src — next');
    expect(bullets(nextDay)[0]).toBe('- **2026-12-15** | src — next');
  });

  test('an explicitly oldest-first timeline keeps ascending order', () => {
    const file = [
      '# Page', '', '<!-- timeline -->', '', '## Timeline', '',
      '- **2026-12-01** | src — oldest',
      '- **2026-12-10** | src — later', '',
    ].join('\n');
    const out = spliceTimelineIntoFileText(file, '2026-12-14', '- **2026-12-14** | src — newest');
    expect(bullets(out)).toEqual([
      '- **2026-12-01** | src — oldest',
      '- **2026-12-10** | src — later',
      '- **2026-12-14** | src — newest',
    ]);
  });
});
