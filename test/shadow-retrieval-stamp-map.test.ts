/**
 * The retrieval stamp a tracked read writes (BrainEngine bumpPageRetrievals, last-retrieved.ts) is in the shadow write map
 * (src/shadow/write-map.ts) as a compared write to page_retrievals, the one table its statement writes.
 *
 * It was a raw statement (BUMP_LAST_RETRIEVED_SQL) the follower judged by its table: page_retrievals, which the seed does
 * not copy, so the follower skipped it. As a typed member outside the map it published `invalid` on every tracked read,
 * which cleared the follower's read cache and its coverage watermark. This pins the entry's tables to the statement its
 * engine-sql function sends, and checks that a tracked read on a followed engine publishes that table and nothing invalid,
 * and that the follower keeps its coverage for it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { bumpPageRetrievals } from '../src/core/engine-sql/pages.ts';
import { renderFragment, type SqlFragment } from '../src/core/engine-sql/fragment.ts';
import { BUMP_LAST_RETRIEVED_SQL } from '../src/core/last-retrieved.ts';
import { ShadowFollower } from '../src/shadow/follower.ts';
import { sqlWrites } from '../src/shadow/sql-writes.ts';
import { memberKind, UNMAPPED_WRITE_MEMBERS, WRITE_MAP } from '../src/shadow/write-map.ts';
import { followHarness, PAGE, restoreFollowProbes } from './helpers/follow-producer.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

// test-reads-source-ok[structural]: the seed's not-copied table list lives only in Rust; the entry must name a table it leaves out.
const NOT_COPIED = readFileSync(join(import.meta.dir, '..', 'rust', 'crates', 'gbrain-store', 'src', 'seed', 'not_copied.rs'), 'utf8');

const writtenTables = (sql: string): string[] => sqlWrites(sql).map((w) => (w.kind === 'relation' ? w.relation : `invalid:${w.reason}`));

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => { restoreFollowProbes(); await engine.disconnect(); });
beforeEach(async () => { restoreFollowProbes(); await resetPgliteState(engine); });

describe('the retrieval stamp in the shadow write map', () => {
  test('bumpPageRetrievals is mapped to exactly the table its statement writes, a table the seed does not copy', async () => {
    expect(memberKind('bumpPageRetrievals')).toBe('mapped');
    expect(UNMAPPED_WRITE_MEMBERS.has('bumpPageRetrievals')).toBe(false);
    const sent: SqlFragment[] = [];
    await bumpPageRetrievals({ run: async (fragment: SqlFragment) => { sent.push(fragment); return { rows: [], count: 0 }; } } as never, [1]);
    expect(sent).toHaveLength(1);
    expect(writtenTables(renderFragment(sent[0]!).text)).toEqual(['page_retrievals']);
    expect(writtenTables(BUMP_LAST_RETRIEVED_SQL)).toEqual(['page_retrievals']);
    expect([...WRITE_MAP.bumpPageRetrievals!.tables]).toEqual(['page_retrievals']);
    expect(WRITE_MAP.bumpPageRetrievals!.plan).toBeUndefined();
    expect(NOT_COPIED).toContain('"page_retrievals"');
  });

  test('a tracked read publishes page_retrievals, never unmapped_write', async () => {
    await engine.putPage('people/alice-example', PAGE('Alice'));
    const id = Number((await engine.getPage('people/alice-example'))!.id);
    const h = followHarness(engine);
    await h.engine.bumpPageRetrievals([id]);
    const items = h.batches.flatMap((b) => b.items);
    expect(items.filter((i) => i.kind === 'invalid')).toEqual([]);
    expect(items.map((i) => (i.kind === 'relation' ? i.relation : i.kind))).toEqual(['page_retrievals']);
  });

  test('the follower keeps its coverage for that batch: no watermark goes invalid', async () => {
    await engine.putPage('people/alice-example', PAGE('Alice'));
    const id = Number((await engine.getPage('people/alice-example'))!.id);
    const h = followHarness(engine);
    await h.engine.bumpPageRetrievals([id]);
    const sent: Array<Record<string, unknown>> = [];
    const plan = { relations: [{ relation: 'pages', key: ['id'] }, { relation: 'links', key: ['id'] }], carried: [], not_copied: [], gap_columns: [] };
    const f = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never,
      send: (line) => { sent.push(JSON.parse(line)); return true; }, rpc: async () => plan as never });
    for (const [n, batch] of h.batches.entries()) f.publish({ ...batch, seq: n + 1 });
    await f.settle();
    expect(h.batches.length).toBeGreaterThan(0);
    expect(sent.filter((line) => line.t === 'watermark' && line.valid === false)).toEqual([]);
  });
});
