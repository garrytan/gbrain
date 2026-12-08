/**
 * #11006: Obsidian table-escaped wikilink aliases `[[name\|alias]]` must strip
 * the trailing pipe-escape backslash across all link extraction paths
 * (extractMarkdownLinks FS walk, extractEntityRefs, and frontmatter unwrapWikilink).
 */
import { describe, expect, test } from 'bun:test';
import { extractEntityRefs, extractMarkdownLinks, unwrapWikilink } from '../src/core/link-extraction.ts';

describe('#11006 — Obsidian table-escaped wikilinks [[name\\|alias]]', () => {
  test('extractMarkdownLinks strips trailing escape backslash on bare and path targets', () => {
    const bare = extractMarkdownLinks('| [[Alice\\|Ali]] | note |');
    expect(bare).toEqual([{ name: 'Ali', relTarget: 'Alice.md' }]);

    const withExt = extractMarkdownLinks('| [[people/alice.md\\|Ali]] | note |');
    expect(withExt).toEqual([{ name: 'Ali', relTarget: 'people/alice.md' }]);

    const withHeading = extractMarkdownLinks('| [[Alice#Bio\\|Ali]] | note |');
    expect(withHeading).toEqual([{ name: 'Ali', relTarget: 'Alice.md' }]);
  });

  test('extractEntityRefs trims whitespace left before an escaped pipe', () => {
    const refs = extractEntityRefs('| [[Alice \\| Ali]] | note |');
    expect(refs).toHaveLength(1);
    expect(refs[0]!.slug).toBe('Alice');
    expect(refs[0]!.name).toBe('Ali');
  });

  test('unwrapWikilink strips trailing escape backslash in frontmatter wikilinks', () => {
    expect(unwrapWikilink('[[Alice\\|Ali]]')).toBe('Alice');
    expect(unwrapWikilink('[[people/alice \\| Ali]]')).toBe('people/alice');
  });

  test('ordinary wikilinks, anchors, and inner backslashes remain unaffected', () => {
    expect(extractEntityRefs('[[Alice|Ali]]')[0]!.slug).toBe('Alice');
    expect(extractEntityRefs('[[Alice]]')[0]!.slug).toBe('Alice');
    expect(extractEntityRefs('[[Alice#h\\|Ali]]')[0]!.slug).toBe('Alice');
    expect(extractEntityRefs('[[a\\b]]')[0]!.slug).toBe('a\\b');
  });
});
