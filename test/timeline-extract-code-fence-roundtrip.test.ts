import { describe, expect, test } from 'bun:test';
import { parseTimelineEntries } from '../src/core/link-extraction.ts';
import { extractTimelineFromContent } from '../src/core/timeline-extract.ts';

// Links and `[Source: …, date]` citations inside fenced code are already ignored; dated bullets must be too.
describe('dated timeline lines inside a fenced code block', () => {
  const fenced = (open: string) => ['Copy this template:', '', `${open}markdown`, '- **2024-01-02** | board — Sold the company', '### 2024-01-03 — Fired the CFO', open, '', 'That is all.'].join('\n');
  const real = '\n\n- **2024-05-06** | board — A real entry';

  for (const open of ['```', '~~~', '````']) {
    test(`${open}: database extractor`, () => {
      expect(parseTimelineEntries(fenced(open))).toEqual([]);
      expect(parseTimelineEntries(fenced(open) + real).map(e => e.date)).toEqual(['2024-05-06']);
    });
    test(`${open}: file extractor`, () => {
      expect(extractTimelineFromContent(fenced(open), 'guides/x')).toEqual([]);
      expect(extractTimelineFromContent(fenced(open) + real, 'guides/x').map(e => e.date)).toEqual(['2024-05-06']);
    });
  }
  test('an unclosed fence hides nothing', () => {
    const body = '```\nstray opener' + real;
    expect(parseTimelineEntries(body).map(e => e.date)).toEqual(['2024-05-06']);
    expect(extractTimelineFromContent(body, 'guides/x').map(e => e.date)).toEqual(['2024-05-06']);
  });
});
