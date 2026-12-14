/**
 * C1 journal parity: the hold marks a read puts on a page whose newer file sync holds (src/core/persistence/held-reads.ts
 * `readHeldPages` for `get_page.file_held`, `stampHeldHits` for the `stale` mark on search and query hits and the
 * `held_files` count of held files that could affect the read), on every arm (PGLite always; Postgres with DATABASE_URL;
 * Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `readHeldPages` names each page that a current-incarnation hold names once, with the first hold in
 *    fingerprint order and the page's revision (a soft-deleted page keeps its revision); a hold under an older
 *    incarnation and an unknown id are absent. `stampHeldHits` marks each held hit `stale` with the hold's
 *    `held_since` and the page's revision, leaves an unheld hit unmarked, and counts the held files in scope whose
 *    page is a hit, has a query type, or whose path, slug or title has a query word. Every arm gives the same answers.
 *  - Regression: both reads were raw SQL statements, which the Rust engine refuses. A Rust brain answered get_page with
 *    no `file_held` (the refusal stopped the read) and answered search with no `stale` mark and an unknown (null)
 *    count of held files that could affect it (stampHeldHits swallows the refusal), so a user could not tell that a
 *    page showed an older revision of a held file.
 *  - Why existing coverage misses it: test/engine-parity/c1-carry-held-coverage.test.ts reads the summary counts only
 *    and stamps no hits, and the held-reads unit tests run on PGLite only.
 *  - Seam: the holds are written through the typed hold-store members (`lockGitHoldSummary`, `writeGitHoldRow`,
 *    `adjustGitHoldSummary`) with the record `writeGitHold` stores, because writeGitHold is still raw SQL on this
 *    branch, so no production path writes a hold on the Rust engine yet. get_page on the Rust engine stops earlier, at
 *    `readPageTrustRows`, so this file reads the held-reads functions at engine level, not through the operation.
 *
 * Strict: a typed `engine_capability_missing` in a case is a failure, not a skipped arm.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';
import { readHeldPages, stampHeldHits, type StaleHit } from '../../src/core/persistence/held-reads.ts';
import { coverageRelevance } from '../../src/core/search/retrieval-coverage.ts';
import type { GitHoldRecord } from '../../src/core/persistence/sync-holds.ts';
import { readHeldHitRows, readHeldPageRows } from '../../src/core/engine-sql/persistence-journal.ts';

const { parityTest } = parityArms(testBackends());

/** The engine, with a typed refusal from any member turned into a failure. */
function strict(engine: BrainEngine): BrainEngine {
  return new Proxy(engine, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(engine, args);
        if (!(result instanceof Promise)) return result;
        return result.catch((error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${String(prop)}: typed refusal is a parity failure: ${(error as Error).message}`);
          throw error;
        });
      };
    },
  });
}

const NONE = { stale: 0, images: 0, fences: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 };
const page = (title: string, type = 'note') => ({ type, title, compiled_truth: `${title} body.`, timeline: '' });

describe('C1 journal: hold marks on held pages and hits', () => {
  parityTest('readHeldPages and stampHeldHits name the holds on pages and hits, on every arm', {
    methods: ['readSourceIncarnation', 'putPage', 'getPage', 'softDeletePage', 'lockGitHoldSummary', 'writeGitHoldRow', 'adjustGitHoldSummary', 'readHeldCoverageRows', 'readHeldPageRows', 'readHeldHitRows'],
  }, async (raw, backend) => {
    await createSource(raw, backend, 'c1hp-other', {});
    const inc = (await raw.readSourceIncarnation('default'))!.incarnation;
    const a = await raw.putPage('notes/a', page('Alpha'));
    const quiet = await raw.putPage('notes/quiet', page('Quiet'));
    const typed = await raw.putPage('concepts/typed', page('Typed', 'concept'));
    const old = await raw.putPage('notes/old', page('Old'));
    const gone = await raw.putPage('notes/gone', page('Gone'));
    await raw.softDeletePage('notes/gone', { sourceId: 'default' });
    const revisionOf = async (slug: string) => (await raw.getPage(slug))?.knowledge_revision ?? null;
    const aRevision = await revisionOf('notes/a');
    const typedRevision = await revisionOf('concepts/typed');

    // The record writeGitHold stores for a first hold of a path, written through the typed hold-store members.
    const hold = async (path: string, pageId: number | null, heldAt: string, incarnation = inc) => {
      const record: GitHoldRecord = {
        version: 1, source_id: 'default', incarnation, path, source_path: path, slug: path.replace(/\.md$/, ''), page_id: pageId,
        code: 'invalid_frontmatter', message: 'line 1: bad key', upstream_version: 'v1', observed_at: heldAt,
        run_id: 'run-1', mode: 'managed', meta: { attempts: 1 }, held_at: heldAt, updated_at: heldAt,
      } as GitHoldRecord;
      await raw.lockGitHoldSummary('default', incarnation);
      await raw.writeGitHoldRow('default', incarnation, path, record);
      await raw.adjustGitHoldSummary('default', incarnation, 1, { ...NONE, stale: pageId === null ? 0 : 1 });
    };
    // Two held files name page a: the first in fingerprint order (notes/a.md) is its hold.
    await hold('notes/a.md', Number(a.id), '2026-01-01T00:00:01.000Z');
    await hold('notes/b.md', Number(a.id), '2026-01-01T00:00:02.000Z');
    await hold('concepts/typed.md', Number(typed.id), '2026-01-01T00:00:03.000Z');
    await hold('notes/gone.md', Number(gone.id), '2026-01-01T00:00:04.000Z');
    await hold('notes/zebra-new.md', null, '2026-01-01T00:00:05.000Z');
    await hold('notes/unrelated.md', null, '2026-01-01T00:00:06.000Z');
    // A hold under an older incarnation of the source names page old: no read sees it.
    await hold('notes/old.md', Number(old.id), '2026-01-01T00:00:07.000Z', 'older-incarnation');

    const e = strict(raw);
    const held = await readHeldPages(e, [Number(a.id), Number(quiet.id), Number(typed.id), Number(old.id), Number(gone.id), 999_999]);
    const pages = [...held.entries()].sort(([x], [y]) => x - y).map(([id, h]) => ({
      page: id === Number(a.id) ? 'a' : id === Number(typed.id) ? 'typed' : id === Number(gone.id) ? 'gone' : String(id),
      path: h.record.path, since: h.record.held_at,
      revision: id === Number(a.id) ? h.revision === aRevision : id === Number(typed.id) ? h.revision === typedRevision : h.revision !== null,
    }));

    // A search for "zebra" in concepts that returned page a (a held page) and page quiet (unheld).
    const hits: Array<{ page_id: number; stale?: boolean | StaleHit }> = [{ page_id: Number(a.id) }, { page_id: Number(quiet.id) }];
    const relevance = coverageRelevance(hits, 'zebra', ['concept'], new Set());
    const stamped = await stampHeldHits(e, hits, { sourceId: 'default' }, relevance);
    const marks = hits.map(hit => ({
      page: hit.page_id === Number(a.id) ? 'a' : 'quiet',
      stale: hit.stale && typeof hit.stale === 'object' ? { held_since: hit.stale.held_since, revision: hit.stale.last_indexed_revision === aRevision } : hit.stale ?? null,
    }));
    // In scope: notes/a.md, notes/b.md (page a is a hit), concepts/typed.md (a query type), notes/zebra-new.md (a query
    // word in the path). notes/gone.md, notes/unrelated.md and the older incarnation's hold do not match.
    // The member itself: page a's two holds in fingerprint order with the page's revision, then the count row alone.
    const hitRows = (await e.readHeldHitRows({ pageIds: [String(a.id)], sourceIds: ['default'], types: relevance.types, patterns: relevance.patterns }))
      .map(row => row.record ? { path: row.record.path, revision: row.revision === aRevision, could_affect: row.could_affect } : { path: null, revision: row.revision, could_affect: Number(row.could_affect) });
    const answers = { pages, marks, couldAffect: stamped.couldAffect, coverage: stamped.coverage, hitRows };
    expect(answers).toEqual({
      hitRows: [
        { path: 'notes/a.md', revision: true, could_affect: null },
        { path: 'notes/b.md', revision: true, could_affect: null },
        { path: null, revision: null, could_affect: 4 },
      ],
      pages: [
        { page: 'a', path: 'notes/a.md', since: '2026-01-01T00:00:01.000Z', revision: true },
        { page: 'typed', path: 'concepts/typed.md', since: '2026-01-01T00:00:03.000Z', revision: true },
        { page: 'gone', path: 'notes/gone.md', since: '2026-01-01T00:00:04.000Z', revision: true },
      ].sort((x, y) => (x.page === 'a' ? Number(a.id) : x.page === 'typed' ? Number(typed.id) : Number(gone.id)) - (y.page === 'a' ? Number(a.id) : y.page === 'typed' ? Number(typed.id) : Number(gone.id))),
      marks: [
        { page: 'a', stale: { held_since: '2026-01-01T00:00:01.000Z', revision: true } },
        { page: 'quiet', stale: null },
      ],
      couldAffect: 4,
      coverage: [{ source_id: 'default', missing: 2, stale: 4 }],
    });
    return answers;
  });

  // Two holds on one page whose paths sort one way by bytes and the other way under a linguistic collation: by bytes
  // 'notes/B.md' (0x42) comes before 'notes/a.md' (0x61); en_US puts a before B. Rust and PGLite pick by bytes. Postgres
  // orders by fingerprint under the column's collation, so on a non-C database it picks the other hold (the named
  // byte-order difference in src/shadow/evidence.ts). The Postgres arm logs the collation, checks the hold that the
  // collation gives, and returns the byte-order answer for the cross-arm comparison.
  parityTest('two holds on one page whose paths sort differently by collation: Rust and PGLite keep byte order', {
    methods: ['readSourceIncarnation', 'putPage', 'getPage', 'lockGitHoldSummary', 'writeGitHoldRow', 'adjustGitHoldSummary', 'readHeldCoverageRows', 'readHeldPageRows', 'readHeldHitRows'],
  }, async (raw, backend) => {
    const inc = (await raw.readSourceIncarnation('default'))!.incarnation;
    const mixed = await raw.putPage('notes/mixed', page('Mixed'));
    const revision = (await raw.getPage('notes/mixed'))?.knowledge_revision ?? null;
    const hold = async (path: string, heldAt: string) => {
      const record: GitHoldRecord = {
        version: 1, source_id: 'default', incarnation: inc, path, source_path: path, slug: 'notes/mixed', page_id: Number(mixed.id),
        code: 'invalid_frontmatter', message: 'line 1: bad key', upstream_version: 'v1', observed_at: heldAt,
        run_id: 'run-1', mode: 'managed', meta: { attempts: 1 }, held_at: heldAt, updated_at: heldAt,
      } as GitHoldRecord;
      await raw.lockGitHoldSummary('default', inc);
      await raw.writeGitHoldRow('default', inc, path, record);
      await raw.adjustGitHoldSummary('default', inc, 1, { ...NONE, stale: 1 });
    };
    // Written opposite to byte order, so insertion order cannot pass for it.
    await hold('notes/a.md', '2026-01-01T00:00:02.000Z');
    await hold('notes/B.md', '2026-01-01T00:00:01.000Z');

    const e = strict(raw);
    const held = (await readHeldPages(e, [Number(mixed.id)])).get(Number(mixed.id));
    const hits: Array<{ page_id: number; stale?: boolean | StaleHit }> = [{ page_id: Number(mixed.id) }];
    const relevance = coverageRelevance(hits, 'zebra', [], new Set());
    await stampHeldHits(e, hits, { sourceId: 'default' }, relevance);
    const mark = hits[0]!.stale && typeof hits[0]!.stale === 'object' ? hits[0]!.stale : null;
    const hitPaths = (await e.readHeldHitRows({ pageIds: [String(mixed.id)], sourceIds: ['default'], types: relevance.types, patterns: relevance.patterns }))
      .flatMap(row => row.record ? [row.record.path] : []);
    const answer = {
      page: { path: held?.record.path ?? null, since: held?.record.held_at ?? null, revision: held?.revision === revision },
      mark: { since: mark?.held_since ?? null, revision: mark?.last_indexed_revision === revision },
      hitPaths,
    };
    const byBytes = {
      page: { path: 'notes/B.md', since: '2026-01-01T00:00:01.000Z', revision: true },
      mark: { since: '2026-01-01T00:00:01.000Z', revision: true },
      hitPaths: ['notes/B.md', 'notes/a.md'],
    };
    if (backend === 'postgres') {
      const sql = raw as unknown as { executeRaw<R>(q: string, params?: unknown[]): Promise<R[]> };
      const [db] = await sql.executeRaw<{ datcollate: string; column_collation: string | null; a_first: boolean }>(
        `SELECT d.datcollate,
           (SELECT c.collation_name FROM information_schema.columns c WHERE c.table_name='op_checkpoints' AND c.column_name='fingerprint' LIMIT 1) AS column_collation,
           ($1::text < $2::text) AS a_first
         FROM pg_database d WHERE d.datname=current_database()`,
        [`default:${inc}:notes/a.md`, `default:${inc}:notes/B.md`]);
      console.log(`[postgres arm] c1-held-pages collation: datcollate=${db!.datcollate}, fingerprint column collation=${db!.column_collation ?? '(database default)'}, notes/a.md sorts first: ${db!.a_first}`);
      if (db!.a_first) {
        // A non-C database: Postgres picks by collation, the named byte-order difference.
        expect(answer).toEqual({
          page: { path: 'notes/a.md', since: '2026-01-01T00:00:02.000Z', revision: true },
          mark: { since: '2026-01-01T00:00:02.000Z', revision: true },
          hitPaths: ['notes/a.md', 'notes/B.md'],
        });
        return byBytes;
      }
    }
    expect(answer).toEqual(byBytes);
    return answer;
  });
});

// The two reads moved behind engine members; their text and parameters must stay what held-reads.ts sent through executeRaw.
test('the held page and hit reads are the statements held-reads ran', async () => {
  const sent: Array<{ sql: string; params: unknown }> = [];
  const exec = { executeRaw: async (sql: string, params: unknown) => { sent.push({ sql, params }); return []; } } as never;
  await readHeldPageRows(exec, ['1', '3']);
  await readHeldHitRows(exec, { pageIds: ['1'], sourceIds: ['default'], types: ['concept'], patterns: ['p'] });
  const join = `FROM op_checkpoints h
      JOIN sources s ON s.id=h.completed_keys->0->>'source_id' AND s.incarnation::text=h.completed_keys->0->>'incarnation'
      LEFT JOIN pages p ON p.id=(h.completed_keys->0->>'page_id')::int`;
  expect(sent).toEqual([
    { sql: `SELECT h.completed_keys->0 AS record, p.knowledge_revision::text AS revision
      ${join}
      WHERE h.op=$1 AND (h.completed_keys->0->>'page_id')=ANY($2::text[])
      ORDER BY h.fingerprint`, params: ['sync-hold', ['1', '3']] },
    { sql: `(SELECT h.completed_keys->0 AS record, p.knowledge_revision::text AS revision, NULL::int AS could_affect ${join}
        WHERE h.op=$1 AND (h.completed_keys->0->>'page_id')=ANY($2::text[]) ORDER BY h.fingerprint)
      UNION ALL
      SELECT NULL, NULL, (SELECT count(*)::int FROM (SELECT 1 ${join}
        WHERE h.op=$1 AND s.archived IS NOT TRUE AND s.id=ANY($3::text[])
          AND ((h.completed_keys->0->>'page_id')=ANY($2::text[]) OR p.type=ANY($4::text[])
            OR lower(concat_ws(' ', h.completed_keys->0->>'path', h.completed_keys->0->>'slug', p.title)) ~ ANY($5::text[]))
        LIMIT 1000) x)`, params: ['sync-hold', ['1'], ['default'], ['concept'], ['p']] },
  ]);
});

// Every read must run on the Rust store: a refusal fails here and in the case.
test('the Rust arm compares every C1 journal held-page case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-held-pages.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 0, diverged: 0 });
});
