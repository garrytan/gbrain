import { describe, expect, test } from 'bun:test';
import { explicitMarkdownTitle, parseMarkdown, splitBody } from '../src/core/markdown.ts';
import { scanMarkdownString } from '../src/core/page-body/body-scan.ts';

describe('nested fenced code blocks in H1 title inference (#9048)', () => {
  test('ignores H1 comments inside a shorter nested fence within a 4-backtick block', () => {
    const md = [
      '---',
      'type: note',
      '---',
      '',
      '````markdown',
      '```sh',
      '# Example command',
      '```',
      '````',
      '',
      '# Actual guide',
      '',
      'The guide text.',
      '',
    ].join('\n');

    expect(parseMarkdown(md, 'notes/nested-fence.md').title).toBe('Actual guide');
    expect(explicitMarkdownTitle(md)).toBe('Actual guide');

    const scanned = scanMarkdownString(md, 'notes/nested-fence.md');
    expect(scanned.kind).toBe('ok');
    if (scanned.kind === 'ok') expect(scanned.parsed.title).toBe('Actual guide');

    // Exercise the streaming LongLine path too (small line buffer forces long-line decoding).
    const scannedLong = scanMarkdownString(md, 'notes/nested-fence.md', {}, 12);
    expect(scannedLong.kind).toBe('ok');
    if (scannedLong.kind === 'ok') expect(scannedLong.parsed.title).toBe('Actual guide');
  });

  test('ignores H1 comments inside a backtick block nested within a tilde fence', () => {
    const md = [
      '~~~~markdown',
      '````sh',
      '# Inner shell comment',
      '````',
      '~~~~',
      '',
      '# Outer Guide Title',
    ].join('\n');

    expect(parseMarkdown(md, 'notes/tilde-nested.md').title).toBe('Outer Guide Title');
    expect(explicitMarkdownTitle(md)).toBe('Outer Guide Title');
    const scanned = scanMarkdownString(md, 'notes/tilde-nested.md');
    expect(scanned.kind).toBe('ok');
    if (scanned.kind === 'ok') expect(scanned.parsed.title).toBe('Outer Guide Title');
  });

  test('inline backtick line containing a backtick in its info string does not open a fence', () => {
    const md = [
      '```foo`bar',
      '',
      '# Real Heading',
    ].join('\n');

    expect(parseMarkdown(md, 'notes/inline-bt.md').title).toBe('Real Heading');
    expect(explicitMarkdownTitle(md)).toBe('Real Heading');
    const scanned = scanMarkdownString(md, 'notes/inline-bt.md');
    expect(scanned.kind).toBe('ok');
    if (scanned.kind === 'ok') expect(scanned.parsed.title).toBe('Real Heading');
  });

  test('explicit frontmatter title still wins and timeline splitting stays unchanged', () => {
    const md = [
      '---',
      'title: Frontmatter Wins',
      'type: note',
      '---',
      '',
      '````markdown',
      '```sh',
      '# Example',
      '```',
      '````',
      '',
      '# Body Heading',
    ].join('\n');
    expect(parseMarkdown(md, 'notes/fm.md').title).toBe('Frontmatter Wins');
    expect(explicitMarkdownTitle(md)).toBe('Frontmatter Wins');

    const withTimeline = 'Docs:\n\n```md\n## Timeline\n- 2024-01-01: example\n```\n\nMore prose.';
    const split = splitBody(withTimeline);
    expect(split.compiled_truth).toBe(withTimeline);
    expect(split.timeline).toBe('');
  });
});
