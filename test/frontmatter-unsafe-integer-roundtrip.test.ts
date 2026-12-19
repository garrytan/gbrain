import { describe, expect, test } from 'bun:test';
import { parseMarkdown, serializePageToMarkdown } from '../src/core/markdown.ts';

// A 19-digit id is past Number.MAX_SAFE_INTEGER; reading it as a number rounds it, and every render writes the rounded value back.
describe('integer frontmatter past Number.MAX_SAFE_INTEGER', () => {
  const file = '---\ntitle: Server\nguild_id: 1234567890123456789\nbalance: -9007199254740993\nmembers: 42\nids:\n  - 1849301122334455667\n---\n\nnotes\n';
  test('parses as the digits in the file', () => {
    const { frontmatter } = parseMarkdown(file, 'notes/server.md');
    expect(String(frontmatter.guild_id)).toBe('1234567890123456789');
    expect(String(frontmatter.balance)).toBe('-9007199254740993');
    expect((frontmatter.ids as unknown[]).map(String)).toEqual(['1849301122334455667']);
    expect(frontmatter.members).toBe(42);
  });
  test('survives render and re-parse', () => {
    const p = parseMarkdown(file, 'notes/server.md');
    const out = serializePageToMarkdown({ slug: 'notes/server', type: p.type, title: p.title, compiled_truth: p.compiled_truth, timeline: p.timeline, frontmatter: p.frontmatter } as never, p.tags);
    expect(out).toContain('1234567890123456789');
    expect(out).toContain('1849301122334455667');
    expect(parseMarkdown(out, 'notes/server.md').frontmatter).toEqual(p.frontmatter);
  });
});
