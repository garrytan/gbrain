/**
 * BrainEngine parity — `readUnembeddedPageSummary`, whose `held` counts the waiting pages a budget holds back.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; Rust with GBRAIN_TEST_RUST_ARM=1)
 *    `readUnembeddedPageSummary` counts as held the waiting pages whose budget row still applies.
 *  - Regression: an engine that keeps no budget rows reports held 0 where the other engines count the held page.
 *  - Why existing coverage misses it: this member was not covered by any parity case (coverage.tsv listed it with 0).
 *  - Seam: none. Real engines, typed members only (no executeRaw: D18).
 */
import { describe, expect } from 'bun:test';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const COLUMN = 'embedding';
const PAGE = (title: string, body: string) => ({ type: 'note' as const, title, compiled_truth: body, timeline: '' });

describe('engine parity: unembedded page summary', () => {
  parityTest(
    'readUnembeddedPageSummary counts a page as held when its budget row still applies',
    { methods: ['readUnembeddedPageSummary', 'holdPageEmbedding'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'work');
      const ids: Record<string, number> = {};
      for (const slug of ['notes/waiting', 'notes/held', 'notes/small-hold']) {
        ids[slug] = (await engine.putPage(slug, PAGE(slug, `${slug} body text.`), { sourceId: 'work' })).id;
        await installChunks(engine, slug, [chunk(0, `${slug} body text.`)], { sourceId: 'work' });
      }
      const waiting = await engine.readUnembeddedPageSummary('work', COLUMN);
      expect(Number(waiting.pages)).toBe(3);
      expect(Number(waiting.held)).toBe(0);
      // A hold that applies at any page size (a conversation-archive hold) counts; a hold on a small page for a reason
      // that applies only to large pages does not.
      await engine.holdPageEmbedding(ids['notes/held']!, 'archive_backfill');
      await engine.holdPageEmbedding(ids['notes/small-hold']!, 'awaiting_approval');
      const held = await engine.readUnembeddedPageSummary('work', COLUMN);
      expect(Number(held.pages)).toBe(3);
      expect(Number(held.held)).toBe(1);
      const other = await engine.readUnembeddedPageSummary('default', COLUMN);
      expect(Number(other.pages)).toBe(0);
      expect(Number(other.held)).toBe(0);
      const view = (row: typeof held) => ({ pages: Number(row.pages), held: Number(row.held), hasOldest: row.oldest != null });
      return { waiting: view(waiting), held: view(held), other: view(other) };
    },
  );
});
