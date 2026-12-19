/**
 * The twin merge (`mergeTwinInto`, `twinMergeConflicts` in src/core/persistence/twin-merge.ts, used by
 * `gbrain repair origin-twins`, the sync-time heal, `repair legacy-twins` and `repair moved-pages`) and the takes of
 * the duplicate page.
 *
 * Protects: a take the twin holds that its survivor does not hold with the same claim (one unmanaged `consolidate`
 * stored only in the database), or a resolution the survivor's take lacks (a grade unmanaged `grade_takes` applied),
 * is distinct evidence: `twinMergeConflicts` lists it and the merge refuses before writing, so the twin stays live with
 * its takes. Takes the survivor holds the same (the projections of the shared body), even when only the survivor's
 * carries a grade, are no conflict and the merge goes through.
 * Fails when: the conflict check reads links, relationship dates, timeline and raw data only; the merge soft-deletes
 * the twin with those takes, which leave takes_list and the scorecard at once and are purged with the twin.
 * Seams: none; PGLite always, Postgres when DATABASE_URL is set (isolated persistence database).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { mergeTwinInto, twinMergeConflicts } from '../src/core/persistence/twin-merge.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { dropOriginIndex } from './helpers/origin-index.ts';

const BET = 'The project ships by 2025';

for (const backend of testBackends()) describe(`[${backend}] a twin merge and the takes only the twin holds`, () => {
  let engine: BrainEngine;
  let closePostgres: (() => Promise<void>) | undefined;
  const sourceId = 'default';
  const write = <T>(fn: (tx: BrainEngine) => Promise<T>) => engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], () => fn(tx), TEST_WRITE_ATTRIBUTION));
  const id = async (slug: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, slug]))[0]!.id);
  async function put(slug: string, sourcePath: string) {
    // Twins are legacy data: no writer records a held origin on a second page (#6948), so the origin is set directly.
    await write(async tx => {
      await tx.putPage(slug, { type: 'note', title: slug, compiled_truth: 'One shared body.', timeline: '', frontmatter: {}, content_hash: randomUUID() }, { sourceId });
      await tx.executeRaw('UPDATE pages SET source_path=$3 WHERE source_id=$1 AND slug=$2', [sourceId, slug, sourcePath]);
    });
    return id(slug);
  }
  /** A survivor and a twin recording one origin with one body, each holding the shared bet as its take #1. */
  async function pair() {
    const tag = randomUUID().slice(0, 8);
    const origin = `notes/note-${tag}.md`;
    const survivor = { page_id: await put(`notes/note-${tag}`, origin), slug: `notes/note-${tag}` };
    const twin = { page_id: await put(`notes/note-${tag}-copy`, origin), slug: `notes/note-${tag}-copy` };
    for (const page of [survivor, twin]) {
      await write(tx => tx.addTakesBatch([{ page_id: page.page_id, row_num: 1, claim: BET, kind: 'bet', holder: 'world', weight: 0.6, since_date: '2024-01-01' }]));
    }
    return { origin, survivor, twin };
  }
  const merge = (p: Awaited<ReturnType<typeof pair>>) => write(async tx => {
    const [source] = await tx.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [sourceId]);
    return mergeTwinInto(tx, { sourceId, incarnation: source!.incarnation, survivor: p.survivor, twin: p.twin });
  });
  const refused = async (p: Awaited<ReturnType<typeof pair>>) => {
    const conflicts = await twinMergeConflicts(engine, p.survivor.page_id, p.twin.page_id);
    const error = await merge(p).then(() => null, e => e as OperationError);
    const [twin] = await engine.executeRaw<{ deleted_at: string | null; source_path: string | null }>('SELECT deleted_at, source_path FROM pages WHERE id=$1', [p.twin.page_id]);
    return { conflicts: conflicts.map(c => c.table), error: error && { code: error.code, reason: (error as { reason?: string }).reason }, twin };
  };

  beforeAll(async () => {
    if (backend === 'pglite') { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    else { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engine = pg.engine; closePostgres = pg.close; }
    // A brain that already holds twins (written before this release): the index is pending, so twins can be seeded.
    await dropOriginIndex(engine);
  }, 120_000);
  afterAll(async () => { await engine.disconnect(); await closePostgres?.(); }, 60_000);

  test('a take only the twin holds (unmanaged consolidate stores its fact take in the database) refuses the merge', async () => {
    const p = await pair();
    await write(tx => tx.addTakesBatch([{ page_id: p.twin.page_id, row_num: 2, claim: 'The note author prefers async reviews', kind: 'fact', holder: 'self', weight: 0.9, since_date: '2024-01-01' }]));
    expect(await refused(p)).toEqual({ conflicts: ['takes'], error: { code: 'revision_conflict', reason: 'twin_evidence_conflicts' }, twin: { deleted_at: null, source_path: p.origin } });
    expect((await engine.listTakes({ page_id: p.twin.page_id, eligibility: {} })).map(t => t.row_num).sort()).toEqual([1, 2]);
  }, 60_000);

  test('a grade only the twin\'s take carries refuses the merge, so the scorecard keeps it', async () => {
    const p = await pair();
    await write(tx => tx.resolveTake(p.twin.page_id, 1, { quality: 'correct', resolvedBy: 'gbrain:grade_takes' }));
    expect(await refused(p)).toEqual({ conflicts: ['takes'], error: { code: 'revision_conflict', reason: 'twin_evidence_conflicts' }, twin: { deleted_at: null, source_path: p.origin } });
    expect((await engine.listTakes({ page_id: p.twin.page_id, resolved: true, eligibility: {} })).map(t => t.resolved_quality)).toEqual(['correct']);
  }, 60_000);

  test('takes the survivor holds the same, even graded only on the survivor, are no conflict and the merge goes through', async () => {
    const p = await pair();
    await write(tx => tx.resolveTake(p.survivor.page_id, 1, { quality: 'incorrect', resolvedBy: 'owner' }));
    expect(await twinMergeConflicts(engine, p.survivor.page_id, p.twin.page_id)).toEqual([]);
    await merge(p);
    const [twin] = await engine.executeRaw<{ deleted_at: string | null }>('SELECT deleted_at FROM pages WHERE id=$1', [p.twin.page_id]);
    expect(twin!.deleted_at).not.toBeNull();
    expect((await engine.listTakes({ page_id: p.survivor.page_id, resolved: true, eligibility: {} })).map(t => t.resolved_quality)).toEqual(['incorrect']);
  }, 60_000);
});
