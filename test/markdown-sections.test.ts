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

async function* chunksOf(buf: Buffer, size: number): AsyncGenerator<Buffer> {
  for (let i = 0; i < buf.length; i += size) yield buf.subarray(i, Math.min(buf.length, i + size));
}

describe('markdown-sections shared byte-range scanner', () => {
  test('normalizes ATX headings case-insensitively with folded whitespace and stripped leading hashes', () => {
    expect(normalizeSectionHeading('##   Stretch   Goals  ')).toBe('stretch goals');
    expect(normalizeSectionHeading('  Goals')).toBe('goals');
    expect(normalizeSectionHeading('### Q1 Plan')).toBe('q1 plan');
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
});
