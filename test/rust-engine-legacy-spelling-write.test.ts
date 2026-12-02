/**
 * A Rust write by the spelling of a page stored under an older spelling of its slug is refused, not written elsewhere.
 *
 * Authoring gate (docs/TESTING.md): protects a page written before slugs were composed and lowercased (decomposed accents,
 * or capitals). The TypeScript engines write the row held under that exact spelling; the store keys every write by the
 * normal slug, so the same call on Rust adds the tag to, versions, deletes or overwrites a composed twin, creates a new
 * page beside the old one, or finds nothing. A regression is a write member that reaches the store for such a spelling.
 * The engine-parity slug-normalize case proves the answers on the engines that serve the write; this file pins the store
 * calls, which no answer shows. No production seam: the real store members over a recording stub of the store handle.
 */
import { describe, expect, test } from 'bun:test';
import { addTag, removeTag } from '../src/core/rust-engine/store-members/tags.ts';
import { addTimelineEntry } from '../src/core/rust-engine/store-members/timeline.ts';
import { deletePage, putPage, restorePage, softDeletePage } from '../src/core/rust-engine/store-members/pages.ts';
import { createVersion } from '../src/core/rust-engine/store-members/versions.ts';
import { upsertChunks } from '../src/core/rust-engine/store-members/chunks.ts';
import { putRawData } from '../src/core/rust-engine/store-members/raw-files.ts';

const DECOMPOSED = 'notes/cafe\u0301';
const CAPITALS = 'Notes/Report';

type Call = { method: string; slug?: string; opts?: Record<string, unknown> };

/** A store handle that records every call; `held` is what an exact-spelling snapshot read answers. */
function recordingBrain(held: Record<string, unknown> | null) {
  const calls: Call[] = [];
  const brain = new Proxy({}, {
    get: (_, method: string) => async (slug?: string, ...rest: unknown[]) => {
      calls.push({ method, slug, opts: rest.find((r) => r && typeof r === 'object' && !Array.isArray(r)) as Record<string, unknown> | undefined });
      if (method === 'readPageSnapshot') return held;
      if (method === 'putPage') return { id: 1, slug, type: 'note', title: 't', compiled_truth: '', timeline: '', frontmatter: {}, content_hash: '', created_at: new Date(0).toISOString(), updated_at: new Date(0).toISOString() };
      if (method === 'softDeletePage') return { slug };
      return undefined;
    },
  });
  return { brain: brain as never, calls };
}

const engine = {} as never;
const page = { type: 'note', title: 'T', compiled_truth: 'body', timeline: '', frontmatter: {} } as never;

const writes: Array<[string, (brain: never, slug: string) => Promise<unknown>]> = [
  ['addTag', (b, s) => addTag(b, s, 'x', { sourceId: 'default' })],
  ['removeTag', (b, s) => removeTag(b, s, 'x', { sourceId: 'default' })],
  ['addTimelineEntry', (b, s) => addTimelineEntry(b, s, { date: '2024-01-01', summary: 's', detail: '' } as never, { sourceId: 'default' })],
  ['softDeletePage', (b, s) => softDeletePage(b, s, { sourceId: 'default' })],
  ['restorePage', (b, s) => restorePage(b, s, { sourceId: 'default' })],
  ['deletePage', (b, s) => deletePage(b, s, { sourceId: 'default' })],
  ['putPage', (b, s) => putPage.call(engine, b, s, page, { sourceId: 'default' })],
  ['createVersion', (b, s) => createVersion(b, s, { sourceId: 'default' })],
  ['upsertChunks', (b, s) => upsertChunks(b, s, [], { sourceId: 'default' })],
  ['putRawData', (b, s) => putRawData(b, s, 'src', {}, { sourceId: 'default' })],
];

describe('a Rust write by the spelling of a page stored under an older spelling', () => {
  for (const spelling of [DECOMPOSED, CAPITALS]) {
    for (const [member, write] of writes) {
      test(`${member} by ${JSON.stringify(spelling)} is refused before the store writes`, async () => {
        const { brain, calls } = recordingBrain({ page: { slug: spelling } });
        await expect(write(brain, spelling)).rejects.toMatchObject({ code: 'engine_capability_missing' });
        expect(calls.map((c) => c.method)).toEqual(['readPageSnapshot']);
        expect(calls[0]).toEqual({ method: 'readPageSnapshot', slug: spelling, opts: { sourceId: 'default', includeDeleted: true, exactSlug: true } });
      });
    }
  }

  test('a spelling no row holds goes on to the store, which writes the normal slug', async () => {
    for (const [member, write] of writes) {
      const { brain, calls } = recordingBrain(null);
      await write(brain, DECOMPOSED).catch(() => undefined);
      expect(calls.map((c) => c.method), member).toEqual(['readPageSnapshot', member]);
    }
  });

  test('a slug in normal form writes with no extra read', async () => {
    for (const [member, write] of writes) {
      const { brain, calls } = recordingBrain({ page: { slug: 'notes/cafe\u00e9' } });
      await write(brain, 'notes/caf\u00e9').catch(() => undefined);
      expect(calls.map((c) => c.method), member).toEqual([member]);
    }
  });
});
