import { describe, expect, test } from 'bun:test';
import { spliceTimelineIntoFileText } from '../src/core/timeline-write-through.ts';

describe('spliceTimelineIntoFileText same-day ordering on a newest-first timeline', () => {
  test('a new same-day entry goes above that day\'s existing bullet', () => {
    const file = [
      '# Page',
      '',
      '<!-- timeline -->',
      '',
      '## Timeline',
      '',
      '- **2026-12-14** | src — event at 07:30',
      '- **2026-12-10** | src — older event',
      '',
    ].join('\n');
    const out = spliceTimelineIntoFileText(file, '2026-12-14', '- **2026-12-14** | src — event at 08:30');
    const lines = out.split('\n').filter(l => l.startsWith('- **'));
    expect(lines).toEqual([
      '- **2026-12-14** | src — event at 08:30',
      '- **2026-12-14** | src — event at 07:30',
      '- **2026-12-10** | src — older event',
    ]);
  });
});
