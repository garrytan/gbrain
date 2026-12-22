/**
 * Shared streaming UTF-8 byte-range heading scanner (ossgb-1206 A1):
 * used by both get_page section: and edit_page section: (inline + segmented).
 */
import { describe, expect, test } from 'bun:test';
import {
  normalizeSectionHeading,
  scanMarkdownSectionsSync,
  scanMarkdownSectionsStream,
} from '../src/core/markdown-sections.ts';
import { applyPageSectionEdit } from '../src/core/persistence/page-edit.ts';

async function* chunksOf(buf: Buffer, size: number): AsyncGenerator<Buffer> {
  for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, Math.min(buf.length, i + size));
}

describe('markdown-sections shared byte-range scanner', () => {
  test('normalizes ATX headings case-insensitively with folded whitespace and stripped leading hashes', () => {
    expect(normalizeSectionHeading('##   Stretch   Goals  ')).toBe('stretch goals');
    expect(normalizeSectionHeading('  Goals')).toBe('goals');
    expect(normalizeSectionHeading('### Q1 Plan')).toBe('q1 plan');
  });

  test('"C#" and "C" are two sections, for reads and for edits', () => {
    const doc = Buffer.from('## C#\n\nUse dotnet.\n\n## C\n\nUse gcc.\n\n## Closed ##\n\nDone.\n', 'utf8');
    const find = (targetHeading: string) => scanMarkdownSectionsSync(doc, { targetHeading }).matches.map(m => [m.heading, m.lineStart]);
    expect(find('C#')).toEqual([['C#', 1]]);
    expect(find('## c#')).toEqual([['C#', 1]]);
    expect(find('C')).toEqual([['C', 5]]);
    expect(find('Closed')).toEqual([['Closed', 9]]);

    type Page = Parameters<typeof applyPageSectionEdit>[0];
    const edit = (compiled_truth: string, section: Parameters<typeof applyPageSectionEdit>[3]) =>
      applyPageSectionEdit({ slug: 'notes/langs', title: 'Languages', type: 'note', compiled_truth, timeline: '' } as unknown as Page, [], false, section).after;
    // Saving a new "C" section adds it and leaves the C# notes alone.
    const added = edit('Intro.\n\n## C#\n\nMy C# notes.', { heading: 'C', mode: 'replace', content: 'Plain C.', create_if_missing: true });
    expect(added).toContain('## C#\n\nMy C# notes.\n\n## C\n\nPlain C.');
    // Appending twice to "C#" makes one section with both notes.
    const once = edit('Intro.', { heading: 'C#', mode: 'append', content: '- note 1', create_if_missing: true });
    const twice = edit('Intro.\n\n## C#\n\n- note 1', { heading: 'C#', mode: 'append', content: '- note 2', create_if_missing: true });
    expect(once).toContain('## C#\n\n- note 1');
    expect(twice.match(/^## C#$/gm)).toHaveLength(1);
    expect(twice).toContain('- note 1\n- note 2');
    // A replace that repeats the heading line does not write it twice.
    expect(edit('## C#\n\nOld.', { heading: 'C#', mode: 'replace', content: '## C#\n\nNew.' }).match(/^## C#$/gm)).toHaveLength(1);
  });

  test('sync and streaming scans match byte-for-byte across arbitrary chunk splits including multibyte UTF-8', async () => {
    const doc = [
      '# Café Résumé — プロジェクト',
      '',
      'Intro with 🚀 emoji.',
      '',
      '## Goals',
      '',
      'First goal line.',
      '---',
      'Still in Goals after horizontal rule.',
      '',
      '### Sub  Goals',
      '',
      'Sub body.',
      '',
      '## Next Steps',
      '',
      '```md',
      '## Goals',
      '<!-- timeline -->',
      '```',
      '',
      'Real next step.',
      '',
      '## Goals',
      '',
      'Second goals section.',
      '',
      '<!-- timeline -->',
      '',
      '## Goals',
      '- 2026-01-01: Timeline item should never be scanned as truth section',
    ].join('\n');

    const buf = Buffer.from(doc, 'utf8');
    const syncRes = scanMarkdownSectionsSync(buf, { targetHeading: 'goals' });
    expect(syncRes.matches).toHaveLength(2);
    expect(syncRes.totalHeadings).toBe(5);
    expect(syncRes.listedHeadings).toEqual([
      'Café Résumé — プロジェクト',
      'Goals',
      'Sub  Goals',
      'Next Steps',
      'Goals',
    ]);

    const first = syncRes.matches[0]!;
    expect(first.heading).toBe('Goals');
    expect(first.level).toBe(2);
    expect(first.headingPath).toEqual(['Café Résumé — プロジェクト', 'Goals']);
    expect(buf.subarray(first.byteStart, first.byteEnd).toString('utf8')).toBe(
      '## Goals\n\nFirst goal line.\n---\nStill in Goals after horizontal rule.\n\n### Sub  Goals\n\nSub body.\n\n',
    );
    expect(buf.subarray(first.byteStart, first.contentEnd).toString('utf8')).toBe(
      '## Goals\n\nFirst goal line.\n---\nStill in Goals after horizontal rule.\n\n### Sub  Goals\n\nSub body.\n',
    );

    const second = syncRes.matches[1]!;
    expect(buf.subarray(second.byteStart, second.byteEnd).toString('utf8')).toBe(
      '## Goals\n\nSecond goals section.\n\n',
    );
    expect(buf.subarray(second.byteStart, second.contentEnd).toString('utf8')).toBe(
      '## Goals\n\nSecond goals section.\n',
    );

    // Streaming with 1-byte, 3-byte, and 13-byte chunks must equal sync scan identically.
    for (const chunkSize of [1, 3, 13, 64]) {
      const streamRes = await scanMarkdownSectionsStream(chunksOf(buf, chunkSize), { targetHeading: 'goals' });
      expect(streamRes).toEqual(syncRes);
    }
  });

  test('skipProtectedFences ignores headings and backtick toggles inside takes/facts fences', () => {
    const doc = [
      '## Public',
      '',
      '<!--- gbrain:takes:begin -->',
      '## Secret Take Heading',
      '```',
      '<!--- gbrain:takes:end -->',
      '',
      'Visible prose.',
      '',
      '## After',
      '',
      'Done.',
    ].join('\n');

    const buf = Buffer.from(doc, 'utf8');
    const res = scanMarkdownSectionsSync(buf, { targetHeading: 'secret take heading', skipProtectedFences: true });
    expect(res.matches).toHaveLength(0);
    expect(res.listedHeadings).toEqual(['Public', 'After']);

    const pub = scanMarkdownSectionsSync(buf, { targetHeading: 'public', skipProtectedFences: true });
    expect(pub.matches).toHaveLength(1);
    expect(buf.subarray(pub.matches[0]!.byteStart, pub.matches[0]!.byteEnd).toString('utf8')).toContain('Visible prose.');
    expect(buf.subarray(pub.matches[0]!.byteStart, pub.matches[0]!.byteEnd).toString('utf8')).not.toContain('## After');
  });

  test('detects nested same-name headings in document order', () => {
    const doc = '## Notes\n\nOuter.\n\n### Notes\n\nInner.\n\n## End\n';
    const buf = Buffer.from(doc, 'utf8');
    const res = scanMarkdownSectionsSync(buf, { targetHeading: 'notes' });
    expect(res.matches).toHaveLength(2);
    expect(res.matches[0]!.level).toBe(2);
    expect(res.matches[1]!.level).toBe(3);
    expect(buf.subarray(res.matches[0]!.byteStart, res.matches[0]!.byteEnd).toString('utf8')).toBe('## Notes\n\nOuter.\n\n### Notes\n\nInner.\n\n');
    expect(buf.subarray(res.matches[1]!.byteStart, res.matches[1]!.byteEnd).toString('utf8')).toBe('### Notes\n\nInner.\n\n');
  });

  test('CommonMark code fence rules keep shorter/mismatched inner fences closed and never hide following real headings', async () => {
    const doc = [
      '## Example',
      '',
      '````markdown',
      '```',
      '## Fake Heading Inside Nested Backticks',
      '~~~',
      '````',
      '',
      'Inline code line ```foo`bar``` is not a fence opener.',
      '',
      '## Next Real Section',
      '',
      'Survives intact.',
      '',
      '---',
      '',
    ].join('\n');
    const buf = Buffer.from(doc, 'utf8');
    const ex = scanMarkdownSectionsSync(buf, { targetHeading: 'Example' });
    expect(ex.matches).toHaveLength(1);
    expect(ex.listedHeadings).toEqual(['Example', 'Next Real Section']);
    expect(ex.matches[0]!.nextHeadingLine).toBe('## Next Real Section');
    expect(buf.subarray(ex.matches[0]!.byteStart, ex.matches[0]!.byteEnd).toString('utf8')).not.toContain('Survives intact.');
    expect(ex.truthEndsWithDash).toBe(true);

    // Identical across tiny streaming chunk boundaries
    const streamed = await scanMarkdownSectionsStream(chunksOf(buf, 5), { targetHeading: 'Example' });
    expect(streamed).toEqual(ex);
  });

  test('timelinePolicy continue-if-unmatched finds timeline headings with timeline-local headingPath while truth-only stop ignores them', () => {
    const doc = [
      '# Top Truth',
      '',
      '## Goals',
      '',
      'Ship A1.',
      '',
      '<!-- timeline -->',
      '',
      '## Timeline',
      '',
      '### Q1 2026',
      '',
      '- 2026-01-10: Started.',
      '',
      '## Timeline',
      '',
      '- 2026-02-01: Second timeline heading.',
      '',
    ].join('\n');
    const buf = Buffer.from(doc, 'utf8');

    const truthOnly = scanMarkdownSectionsSync(buf, { targetHeading: 'Timeline' });
    expect(truthOnly.matches).toHaveLength(0);

    const cont = scanMarkdownSectionsSync(buf, { targetHeading: 'Timeline', timelinePolicy: 'continue-if-unmatched' });
    expect(cont.matches).toHaveLength(2);
    expect(cont.matches[0]!.inTimeline).toBe(true);
    expect(cont.matches[0]!.headingPath).toEqual(['Timeline']);

    const sub = scanMarkdownSectionsSync(buf, { targetHeading: 'Q1 2026', timelinePolicy: 'continue-if-unmatched' });
    expect(sub.matches).toHaveLength(1);
    expect(sub.matches[0]!.inTimeline).toBe(true);
    expect(sub.matches[0]!.headingPath).toEqual(['Timeline', 'Q1 2026']);

    const truthHit = scanMarkdownSectionsSync(buf, { targetHeading: 'Goals', timelinePolicy: 'continue-if-unmatched' });
    expect(truthHit.matches).toHaveLength(1);
    expect(truthHit.matches[0]!.inTimeline).toBe(false);
    expect(truthHit.matches[0]!.headingPath).toEqual(['Top Truth', 'Goals']);

    // A second <!-- timeline --> inside timeline content does not split or reset timeline headingPath
    const doc2 = [
      '# Top',
      '',
      '<!-- timeline -->',
      '',
      '## Timeline',
      '',
      '- 2026-01-01: Before literal marker.',
      '<!-- timeline -->',
      '- 2026-01-02: After literal marker.',
      '',
      '### Late Subheading',
      '',
      '- 2026-01-03: Still under Timeline.',
      '',
    ].join('\n');
    const buf2 = Buffer.from(doc2, 'utf8');
    const tl2 = scanMarkdownSectionsSync(buf2, { targetHeading: 'Timeline', timelinePolicy: 'continue-if-unmatched' });
    expect(tl2.matches).toHaveLength(1);
    expect(buf2.subarray(tl2.matches[0]!.byteStart, tl2.matches[0]!.byteEnd).toString('utf8')).toContain('After literal marker.');
    const late = scanMarkdownSectionsSync(buf2, { targetHeading: 'Late Subheading', timelinePolicy: 'continue-if-unmatched' });
    expect(late.matches).toHaveLength(1);
    expect(late.matches[0]!.headingPath).toEqual(['Timeline', 'Late Subheading']);
  });
});
