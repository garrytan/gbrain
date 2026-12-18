import { describe, expect, test } from 'bun:test';
import { parseMarkdown } from '../src/core/markdown.ts';
import { scanMarkdownString } from '../src/core/page-body/body-scan.ts';

// The bare `## Timeline` fallback must pair fences as CommonMark does (the H1 scan does since #9048).
describe('bare timeline heading inside a nested fence', () => {
  const page = (open: string, inner: string) => [
    'How to write a page:', '', `${open}md`, inner, 'example', '## Timeline', '- 2024-01-01: example entry', '## Next', inner, open, '', 'End of guide.',
  ].join('\n');
  for (const [name, body] of [
    ['``` inside ````', page('````', '```')],
    ['~~~ inside ```', page('```', '~~~')],
    ['``` inside ~~~', page('~~~', '```')],
  ] as const) {
    test(`${name}: the code block stays whole`, () => {
      const parsed = parseMarkdown(`---\ntitle: Guide\n---\n\n${body}\n`, 'guides/x.md');
      expect(parsed.timeline).toBe('');
      expect(parsed.compiled_truth).toBe(body);
    });
    test(`${name}: the streaming scanner agrees`, () => {
      const scanned = scanMarkdownString(`---\ntitle: Guide\n---\n\n${body}\n`, 'guides/x.md');
      expect(scanned.kind).toBe('ok');
      expect(JSON.stringify(scanned)).not.toContain('"timeline":"## Timeline');
    });
  }
  test('a real bare timeline section after a closed nested fence still splits', () => {
    const body = ['Intro', '', '````md', '```', 'code', '```', '````', '', '## Timeline', '- 2024-01-01: real entry'].join('\n');
    expect(parseMarkdown(body, 'guides/x.md').timeline).toBe('## Timeline\n- 2024-01-01: real entry');
  });
});
