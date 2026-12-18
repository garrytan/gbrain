/**
 * Transcript-imported pages (frontmatter transcript_import) quote file citations and shell code; their
 * unresolved links must not become wanted pages. Hand-written pages keep recording them.
 */
import { describe, test, expect } from 'bun:test';
import { extractPageLinks, type SlugResolver } from '../src/core/link-extraction.ts';
import { collectWantedLinks } from '../src/core/wanted-links.ts';

const nullResolver: SlugResolver = { resolve: async () => null };
const body = 'See [CLAUDE.md](CLAUDE.md#L857-L860) and [docs](docs/prd.md).\n\n[[ "$line" =~ $heavy ]]\n';

async function wanted(frontmatter: Record<string, unknown>) {
  const extracted = await extractPageLinks('conversations/sessions/s1', body, frontmatter, 'conversation', nullResolver);
  return collectWantedLinks({ candidates: extracted.candidates, originSourceId: 'default', crossSourceAllowed: false,
    resolve: () => ({ ok: false, reason: 'missing_target' }) });
}

describe('wanted pages from transcript-imported pages', () => {
  test('a hand-written page records its unresolved links (control)', async () => {
    expect((await wanted({})).length).toBeGreaterThan(0);
  });
  test('a transcript-imported page records none', async () => {
    expect(await wanted({ transcript_import: { harness: 'codex', session_id: 's1' } })).toEqual([]);
  });
});
