/**
 * Shared proof that a revision receipt never loses a page or a hold, run against
 * both PGLite and real Postgres because the two drivers return BIGINT differently.
 */
import { expect } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { buildRevisionReceipt, commitSource, recordVectorInputs, replayRevisionEffects, withRemovalsRecorded } from './committed-source.ts';
import type { RevisionReceipt, RevisionReceiptRequest } from '../../src/core/receipts/types.ts';
import { readSourceHoldsSql } from '../../src/core/engine-sql/revision-receipt.ts';
import { holdAppliesToPageSql } from '../../src/core/write-gate-binding.ts';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';

const ABOVE_SAFE = '9007199254740993';
const ROUNDED = '9007199254740992';

export async function proveExactReceiptBinding(engine: BrainEngine, sourceId: string): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path, last_commit, last_sync_at) VALUES ($1, $1, '/tmp/' || $1, 'rev-exact-1', now())`,
    [sourceId],
  );
  const [src] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [sourceId]);

  const addPage = async (slug: string, sourcePath: string, deleted: boolean): Promise<number> => {
    const body = `Synthetic body for ${slug}.`;
    const [page] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, links_extracted_at, deleted_at)
       VALUES ($1, $2, $3, 'note', $2, $4, $5, now(), CASE WHEN $6::boolean THEN now() END) RETURNING id`,
      [sourceId, slug, sourcePath, body, createHash('sha256').update(body).digest('hex'), deleted],
    );
    if (!deleted) {
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [page!.id]);
      await engine.executeRaw(
        `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, search_vector) VALUES ($1, 0, $2, to_tsvector('english', $2))`,
        [page!.id, body],
      );
    }
    return page!.id;
  };
  const addHold = (slug: string, pageId: string | null, candidates: string | null, fingerprint: string) =>
    engine.executeRaw(
      `INSERT INTO write_gate_holds (kind, source_id, slug, page_id, page_candidates, fingerprint, detector_version, tier, reason_families, payload, status)
       VALUES ('fact', $1, $2, $3::text::bigint, $4::text::bigint[], $5, 1, 'hard', ARRAY['secret_scan'], '{}'::jsonb, 'held')`,
      [sourceId, slug, pageId, candidates, fingerprint],
    );
  const clearHolds = () => engine.executeRaw(`DELETE FROM write_gate_holds WHERE source_id = $1`, [sourceId]);
  const receipt = (paths?: string[], cursor?: string): Promise<RevisionReceipt> =>
    buildRevisionReceipt(engine, {
      source_id: sourceId,
      paths,
      cursor,
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
    });

  const liveId = await addPage('notes/exact', 'notes/exact.md', false);
  expect((await receipt()).verdict).toBe('pass');

  await addHold('', ABOVE_SAFE, null, 'fp-above-safe');
  const wide = await receipt();
  expect(wide.verdict).toBe('incomplete');
  expect(wide.holds_and_skips.map((h) => h.path)).toEqual([`pg-${ABOVE_SAFE}`]);
  expect(JSON.stringify(wide)).not.toContain(ROUNDED);
  const unrelated = await receipt(['notes/exact.md']);
  expect(unrelated.paths[0]!.status).toBe('indexed');
  expect(unrelated.verdict).toBe('pass');
  await clearHolds();

  await addHold('', null, `{${ABOVE_SAFE},${liveId}}`, 'fp-candidates');
  const byCandidate = await receipt(['notes/exact.md']);
  expect(byCandidate.paths[0]!.status).toBe('held');
  expect(byCandidate.verdict).toBe('incomplete');
  await clearHolds();

  await addHold('', null, null, 'fp-unbound');
  const unbound = await receipt();
  expect(unbound.verdict).toBe('incomplete');
  expect(unbound.holds_and_skips).toHaveLength(1);
  await clearHolds();

  const holdKey = `exact-binding-${sourceId}`;
  const addSyncHold = (pageIdJson: string) =>
    engine.executeRaw(
      `INSERT INTO op_checkpoints (op, fingerprint, completed_keys)
       VALUES ('sync-hold', $1, jsonb_build_array(jsonb_build_object('source_id', $2::text, 'incarnation', $3::text, 'code', 'invalid_fence', 'page_id', $4::text::jsonb)))`,
      [holdKey, sourceId, src!.incarnation, pageIdJson],
    );
  const clearSyncHold = () => engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'sync-hold' AND fingerprint = $1`, [holdKey]);
  await addSyncHold(ABOVE_SAFE);
  const viaJson = await receipt();
  expect(viaJson.verdict).toBe('incomplete');
  expect(viaJson.holds_and_skips.map((h) => h.path)).toEqual([`pg-${ABOVE_SAFE}`]);
  await clearSyncHold();
  await addSyncHold('"not-a-page-id"');
  expect((await receipt()).verdict).toBe('incomplete');
  expect((await receipt(['notes/exact.md'])).verdict).toBe('incomplete');
  await clearSyncHold();
  expect((await receipt()).verdict).toBe('pass');

  const hugeCursor = await receipt(undefined, `offset:${ABOVE_SAFE}`);
  expect(hugeCursor.verdict).toBe('fail_closed');
  expect(hugeCursor.paths).toHaveLength(1);

  const [clock] = await engine.executeRaw<{ v: string; called: boolean }>(`SELECT last_value::text AS v, is_called AS called FROM page_generation_clock_seq`);
  try {
    await engine.executeRaw(`SELECT setval('page_generation_clock_seq', $1::text::bigint, true)`, [ABOVE_SAFE]);
    const overflow = await receipt(['notes/exact.md']);
    expect(overflow.verdict).toBe('fail_closed');
    expect(overflow.generation.generation_id).toContain(ABOVE_SAFE);
    expect(Number.isSafeInteger(overflow.generation.generation_seq)).toBe(true);
  } finally {
    await engine.executeRaw(`SELECT setval('page_generation_clock_seq', $1::text::bigint, $2::boolean)`, [clock!.v, clock!.called]);
  }

  const shadowedId = await addPage('notes/exact-old-name', 'notes/exact.md', true);
  await engine.executeRaw(`INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'exact', '{}'::jsonb)`, [shadowedId]);
  const shadowed = await receipt();
  expect(shadowed.path_set.requested_count).toBe(2);
  expect(shadowed.path_set.returned_count).toBe(2);
  expect(shadowed.verdict).toBe('incomplete');
  const tombstone = shadowed.paths.find((p) => p.page_id === `pg-${shadowedId}`)!;
  expect(tombstone.path).toBe('notes/exact-old-name.md');
  expect(tombstone.reason_code).toBe('raw_data_not_cleared');
  expect(shadowed.paths.find((p) => p.page_id === `pg-${liveId}`)!.path).toBe('notes/exact.md');
  await engine.executeRaw(`DELETE FROM raw_data WHERE page_id = $1`, [shadowedId]);
  const emptied = await receipt();
  expect([emptied.verdict, emptied.paths.find((p) => p.page_id === `pg-${shadowedId}`)!.reason_code]).toEqual(['incomplete', 'deleted_not_verified']);

  await addPage('notes/twin-a', 'notes/twin.md', true);
  const dirtyTwin = await addPage('notes/twin-b', 'notes/twin.md', true);
  await engine.executeRaw(`INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'exact', '{}'::jsonb)`, [dirtyTwin]);
  const twin = await receipt(['notes/twin.md']);
  expect(twin.verdict).toBe('incomplete');
  expect(twin.paths[0]!.reason_code).toBe('raw_data_not_cleared');
  await engine.executeRaw(`DELETE FROM raw_data WHERE page_id = $1`, [dirtyTwin]);
  const clearedTwin = await receipt(['notes/twin.md']);
  expect([clearedTwin.verdict, clearedTwin.paths[0]!.reason_code]).toEqual(['incomplete', 'deleted_not_verified']);

  await addPage('notes/collide', 'aaa/first.md', false);
  const exactPathId = await addPage('notes/second', 'notes/collide.md', false);
  expect((await receipt(['notes/collide.md'])).paths[0]!.page_id).toBe(`pg-${exactPathId}`);
}

/** Each case once certified the wrong page, a surviving derived row, or content no revision ever held. */
export async function proveReceiptEvidenceIdentity(engine: BrainEngine, sourceId: string): Promise<void> {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path, last_commit, last_sync_at) VALUES ($1, $1, '/tmp/' || $1, 'rev-id-1', now())`,
    [sourceId],
  );
  const [src] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [sourceId]);
  const addPage = async (slug: string, sourcePath: string | null, state: 'live' | 'unindexed' | 'deleted' = 'live', source = sourceId): Promise<number> => {
    const [page] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, links_extracted_at, deleted_at)
       VALUES ($1, $2, $3, 'note', $2, $2, $4, now(), CASE WHEN $5::boolean THEN now() END) RETURNING id`,
      [source, slug, sourcePath, sha(slug), state === 'deleted'],
    );
    if (state === 'live') {
      await engine.executeRaw(
        `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, search_vector) VALUES ($1, 0, $2, to_tsvector('english', $2))`,
        [page!.id, slug],
      );
      await seal(page!.id);
    }
    return page!.id;
  };
  const seal = (id: number) => engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [id]);
  const request = (paths?: string[], over: Partial<RevisionReceiptRequest> = {}): RevisionReceiptRequest => ({
    source_id: sourceId,
    paths,
    embedding_enabled: false,
    caller: { principals: ['owner:local'], role: 'owner', remote: false },
    ...over,
  });
  const receipt = (paths?: string[], over: Partial<RevisionReceiptRequest> = {}): Promise<RevisionReceipt> =>
    buildRevisionReceipt(engine, request(paths, over));
  const addHold = (slug: string, pageId: number | null, fingerprint: string) =>
    engine.executeRaw(
      `INSERT INTO write_gate_holds (kind, source_id, slug, page_id, fingerprint, detector_version, tier, reason_families, payload, status)
       VALUES ('fact', $1, $2, $3::bigint, $4, 1, 'hard', ARRAY['secret_scan'], '{}'::jsonb, 'held')`,
      [sourceId, slug, pageId, fingerprint],
    );
  const clearHolds = () => engine.executeRaw(`DELETE FROM write_gate_holds WHERE source_id = $1`, [sourceId]);

  // A tombstone at the exact path is not answered by a live page elsewhere whose slug looks like that path.
  const oldId = await addPage('notes/old', 'notes/x.md', 'deleted');
  await engine.executeRaw(`INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'identity', '{}'::jsonb)`, [oldId]);
  await addPage('notes/x', 'elsewhere.md');
  const exactTombstone = await receipt(['notes/x.md']);
  expect(exactTombstone.paths[0]!.page_id).toBe(`pg-${oldId}`);
  expect(exactTombstone.paths[0]!.reason_code).toBe('raw_data_not_cleared');
  expect(exactTombstone.verdict).toBe('incomplete');
  await engine.executeRaw(`DELETE FROM raw_data WHERE page_id = $1`, [oldId]);

  // Holds follow the shared rule: an unbound hold follows renames, a bound hold never moves to a page that reuses its old slug.
  const cleanId = await addPage('notes/clean', 'notes/clean.md');
  await engine.executeRaw(`INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ($1, 'notes/old-name', 'notes/clean')`, [sourceId]);
  const expectHoldParity = async () => {
    const shared = await engine.executeRaw<{ id: string }>(
      `SELECT DISTINCT p.id::text AS id FROM pages p JOIN write_gate_holds h ON h.source_id = p.source_id AND h.status = 'held'
       WHERE p.source_id = $1 AND ${holdAppliesToPageSql('h', 'p.id', 'p.slug')}`,
      [sourceId],
    );
    const seen = (await readSourceHoldsSql(engine, sourceId, src!.incarnation, false)).flatMap((h) => h.page_ids);
    expect([...new Set(seen)].sort()).toEqual(shared.map((r) => r.id).sort());
  };
  await addHold('notes/old-name', null, 'fp-unbound-rename');
  await expectHoldParity();
  expect((await receipt(['notes/clean.md'])).paths[0]!.status).toBe('held');
  await clearHolds();
  await addHold('notes/old-name', cleanId, 'fp-bound-rename');
  await addPage('notes/old-name', 'notes/old-name.md');
  await expectHoldParity();
  expect((await receipt(['notes/clean.md'])).paths[0]!.status).toBe('held');
  expect((await receipt(['notes/old-name.md'])).verdict).toBe('pass');
  await clearHolds();

  // A write request binds only to the page the receipt describes.
  const writtenId = await addPage('notes/y', 'unindexed.md', 'unindexed');
  await addPage('notes/y-new', 'notes/y.md');
  const [rowId, requestId] = [randomUUID(), randomUUID()];
  await engine.executeRaw(
    `INSERT INTO persistence_requests (id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, state, intent_bytes, terminal_reservation)
     VALUES ($1::uuid, 'local_cli', 'owner', $2::uuid, 'put_page', $3, $4::uuid, 'notes/y', 'identity', '{"version":1}', 'committed', 10, 0)`,
    [rowId, requestId, sourceId, src!.incarnation],
  );
  await engine.executeRaw(`UPDATE pages SET revision_write_request_id = $1::uuid WHERE id = $2`, [rowId, writtenId]);
  const wrongPage = await receipt(['notes/y.md'], { expected_write_request_id: requestId });
  expect(wrongPage.write_request_id).toBeNull();
  expect(wrongPage.verdict).toBe('fail_closed');
  expect((await receipt(['unindexed.md'], { expected_write_request_id: requestId })).write_request_id).toBe(requestId);

  // Replay never repairs head on behalf of a revision that is not head.
  const wrongRevision = await replayRevisionEffects(engine, { ...request(['unindexed.md']), revision: 'rev-id-2', dry_run: false });
  expect(wrongRevision.refused).toBe(true);
  expect(wrongRevision.refusal_reason).toBe('revision_not_head');
  expect(wrongRevision.executed_count).toBe(0);
  expect(await engine.executeRaw(`SELECT 1 FROM page_projection_jobs WHERE slug = 'notes/y' AND reason = 'replay_revision_effects'`)).toEqual([]);

  // A fact extracted from a deleted page and filed on no page is still that page's derived data.
  await addPage('notes/extract', 'notes/extract.md', 'deleted');
  await engine.executeRaw(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, context)
     VALUES ($1, 'people/alice-example', 'Synthetic extracted fact', 'preference', 'sync:import', 'notes/extract — sync')`,
    [sourceId],
  );
  const extracted = await receipt(['notes/extract.md']);
  expect(extracted.paths[0]!.reason_code).toBe('takes_and_facts_not_cleared');
  expect(extracted.verdict).toBe('incomplete');
  await engine.executeRaw(`DELETE FROM facts WHERE source_id = $1`, [sourceId]);

  // A tombstone is not proved by an earlier page's purge at the same slug.
  await addPage('notes/reused', 'notes/reused.md', 'deleted');
  await engine.executeRaw(
    `INSERT INTO page_purges (source_id, slug, content_hash, request_id, purged_at) VALUES ($1, 'notes/reused', $2, $3::uuid, now() - interval '1 day')`,
    [sourceId, sha('an earlier page'), randomUUID()],
  );
  const reused = (await receipt(['notes/reused.md'])).paths[0]!.deletion_proof!;
  expect(reused.kind).toBe('tombstone');
  expect(reused.purge_receipt_id).toBeNull();
  expect(reused.prior_content_sha256).toBe(sha('notes/reused'));

  // Residue of a purged page counts against the whole source, with exact path accounting.
  const wideSource = `${sourceId}-wide`;
  await engine.executeRaw(`INSERT INTO sources (id, name, local_path, last_commit, last_sync_at) VALUES ($1, $1, '/tmp/' || $1, 'rev-wide', now())`, [wideSource]);
  await addPage('notes/kept', 'notes/kept.md', 'live', wideSource);
  await engine.executeRaw(`INSERT INTO page_purges (source_id, slug, content_hash, request_id) VALUES ($1, 'notes/purged', $2, $3::uuid)`, [wideSource, sha('purged'), randomUUID()]);
  const purgedOnly = await receipt(undefined, { source_id: wideSource });
  expect([purgedOnly.verdict, purgedOnly.paths.map((p) => [p.path, p.reason_code])]).toEqual(['incomplete', [['notes/kept.md', null], ['notes/purged.md', 'purged_not_verified']]]);
  await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, source) VALUES ($1, 'notes/purged', 'Synthetic survivor', 'preference', 'test')`, [wideSource]);
  const residue = await receipt(undefined, { source_id: wideSource });
  expect(residue.verdict).toBe('incomplete');
  expect(residue.paths.map((p) => [p.path, p.reason_code])).toEqual([['notes/kept.md', null], ['notes/purged.md', 'takes_and_facts_not_cleared']]);
  expect(residue.path_set.requested_count).toBe(2);

  // A vector with no embed-time hash proves nothing about the current text.
  const [{ dim }] = (await engine.executeRaw<{ dim: number }>(
    `SELECT atttypmod AS dim FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding'`,
  )) as [{ dim: number }];
  const vector = `[1${',0'.repeat(dim - 1)}]`;
  const legacyId = await addPage('notes/legacy', 'notes/legacy.md');
  await engine.executeRaw(`UPDATE content_chunks SET embedding = $1::vector, embedded_at = now(), embedded_text_hash = NULL, model = 'model-a' WHERE page_id = $2`, [vector, legacyId]);
  const unproven = await receipt(['notes/legacy.md'], { embedding_enabled: true });
  expect(unproven.paths[0]!.applied_evidence!.embed.matched).toBe(false);
  expect(unproven.verdict).toBe('incomplete');
  await engine.executeRaw(`UPDATE content_chunks SET embedded_text_hash = md5(chunk_text) WHERE page_id = $1`, [legacyId]);
  await recordVectorInputs(engine, legacyId);
  expect((await receipt(['notes/legacy.md'], { embedding_enabled: true })).verdict).toBe('pass');

  // Without a commit, a head token names one exact set of page contents.
  const dbOnly = `${sourceId}-db`;
  await engine.executeRaw(`INSERT INTO sources (id, name, local_path, last_commit) VALUES ($1, $1, '', NULL)`, [dbOnly]);
  const dbPage = await addPage('a', 'a.md', 'live', dbOnly);
  const first = await receipt(['a.md'], { source_id: dbOnly });
  expect(first.verdict).toBe('pass');
  expect((await receipt(['a.md'], { source_id: dbOnly, revision: first.resolved_revision! })).verdict).toBe('pass');
  await engine.executeRaw(`UPDATE pages SET compiled_truth = 'two', content_hash = $1 WHERE id = $2`, [sha('two'), dbPage]);
  await seal(dbPage);
  expect((await receipt(['a.md'], { source_id: dbOnly })).paths[0]!.reason_code).toBe('index_stale');
  await engine.executeRaw(`UPDATE content_chunks SET chunk_text = 'two', search_vector = to_tsvector('english', 'two') WHERE page_id = $1`, [dbPage]);
  expect((await receipt(['a.md'], { source_id: dbOnly, revision: first.resolved_revision! })).verdict).toBe('incomplete');
  expect((await receipt(['a.md'], { source_id: dbOnly })).verdict).toBe('pass');
}

/** Runs `after` once, between the receipt's transaction and whatever the caller does next. */
function afterFirstTransaction(engine: BrainEngine, after: () => Promise<unknown>): BrainEngine {
  let fired = false;
  return new Proxy(engine, {
    get(target, key) {
      if (key === 'transaction') {
        return async (fn: (tx: BrainEngine) => Promise<unknown>, opts?: { readOnly?: boolean }) => {
          const result = await target.transaction(fn, opts);
          if (!fired) {
            fired = true;
            await after();
          }
          return result;
        };
      }
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** Whatever a receipt claims about a path, it claims about the one row it returns, however the request is batched or paged. */
export async function proveReceiptDescribesReturnedRow(engine: BrainEngine, prefix: string): Promise<void> {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const q = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => engine.executeRaw<T>(sql, params);
  const addSource = async (name: string, commit: string | null = 'rev-row-1'): Promise<string> => {
    const id = `${prefix}-${name}`;
    await q(`INSERT INTO sources (id, name, local_path, last_commit, last_sync_at) VALUES ($1, $1, CASE WHEN $2::text IS NOT NULL THEN '/tmp/' || $1 END, $2, now())`, [id, commit]);
    return id;
  };
  const addPage = async (source: string, slug: string, sourcePath: string | null, state: 'live' | 'unindexed' | 'deleted' = 'live'): Promise<number> => {
    const [page] = await q<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, links_extracted_at, deleted_at)
       VALUES ($1, $2, $3, 'note', $2, $2, $4, now(), CASE WHEN $5::boolean THEN now() END) RETURNING id`,
      [source, slug, sourcePath, sha(slug), state === 'deleted'],
    );
    if (state === 'live') {
      await q(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, search_vector) VALUES ($1, 0, $2, to_tsvector('english', $2))`, [page!.id, slug]);
      await q(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [page!.id]);
    }
    return page!.id;
  };
  const addResidue = (pageId: number) => q(`INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'row', '{}'::jsonb)`, [pageId]);
  const addWrite = async (source: string, slug: string): Promise<{ id: string; requestId: string }> => {
    const [id, requestId] = [randomUUID(), randomUUID()];
    await q(
      `INSERT INTO persistence_requests (id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, state, intent_bytes, terminal_reservation)
       SELECT $1::uuid, 'local_cli', 'owner', $2::uuid, 'put_page', s.id, s.incarnation, $4, 'row', '{"version":1}', 'committed', 10, 0 FROM sources s WHERE s.id = $3`,
      [id, requestId, source, slug],
    );
    return { id, requestId };
  };
  const addPurge = (source: string, slug: string, ago: string) =>
    q(`INSERT INTO page_purges (source_id, slug, content_hash, request_id, purged_at) VALUES ($1, $2, $3, $4::uuid, now() - $5::interval)`, [source, slug, sha(`purged ${slug}`), randomUUID(), ago]);
  const receipt = (source: string, paths?: string[], over: Partial<RevisionReceiptRequest> = {}): Promise<RevisionReceipt> =>
    buildRevisionReceipt(engine, {
      source_id: source,
      paths,
      embedding_enabled: false,
      caller: { principals: ['owner:local'], role: 'owner', remote: false },
      ...over,
    });

  const paths = await addSource('paths');
  const oldId = await addPage(paths, 'old', 'x.md', 'deleted');
  await addResidue(oldId);
  await addPage(paths, 'x', null);
  const pathless = await receipt(paths, ['x.md']);
  expect(pathless.paths[0]!.page_id).toBe(`pg-${oldId}`);
  expect(pathless.verdict).toBe('incomplete');

  const batch = await addSource('batch');
  await addPage(batch, 'doc', 'a.md', 'unindexed');
  await addPage(batch, 'doc.md', 'b.md');
  const alone = await receipt(batch, ['doc.md']);
  const batched = await receipt(batch, ['doc.md', 'b.md']);
  expect(batched.paths[0]!.page_id).toBe(alone.paths[0]!.page_id);
  expect(batched.verdict).toBe('incomplete');

  const spaced = await addSource('spaced');
  await addResidue(await addPage(spaced, 'gone', 'x.md', 'deleted'));
  await addPage(spaced, 'spaced', ' x.md');
  expect((await receipt(spaced, ['x.md', 'spaced'])).paths[0]!.reason_code).toBe('raw_data_not_cleared');

  const neighbor = await addSource('neighbor');
  const spacedGone = await addPage(neighbor, 'spaced-gone', ' x.md', 'deleted');
  await addResidue(spacedGone);
  const plain = await addPage(neighbor, 'x', 'x.md');
  const both = await receipt(neighbor, [' x.md', 'x.md']);
  expect(both.paths.map((p) => [p.path, p.page_id, p.reason_code])).toEqual([
    [' x.md', `pg-${spacedGone}`, 'raw_data_not_cleared'],
    ['x.md', `pg-${plain}`, null],
  ]);
  expect((await receipt(neighbor)).paths.map((p) => p.path).sort()).toEqual([' x.md', 'x.md']);
  expect((await receipt(neighbor, ['x.md '])).paths[0]!.status).toBe('absent');
  const blank = await receipt(neighbor, ['   ', '', 'x.md']);
  expect([blank.verdict, blank.paths.map((p) => p.status)]).toEqual(['incomplete', ['absent', 'absent', 'indexed']]);
  await addPage(neighbor, 'elsewhere', 'moved/elsewhere.md');
  expect((await receipt(neighbor, ['Elsewhere'])).paths[0]!.status).toBe('indexed');
  expect((await receipt(neighbor, ['elsewhere.md'])).paths[0]!.status).toBe('absent');
  expect((await receipt(neighbor, ['elsewhere'])).paths[0]!.status).toBe('indexed');

  const fileless = await addSource('fileless');
  await addPage(fileless, 'notes/readme', null);
  const statuses = async (...asked: string[]) => (await receipt(fileless, asked)).paths.map((p) => p.status);
  expect(await statuses('notes/readme.md', 'notes/readme', 'Notes/README')).toEqual(['indexed', 'indexed', 'indexed']);
  expect(await statuses('Notes/README.md', 'notes/readme.MD', ' notes/readme.md')).toEqual(['absent', 'absent', 'absent']);

  const effects = await addSource('effects');
  await addPage(effects, 'custom', 'x.md');
  await addPage(effects, 'x', 'elsewhere.md');
  const unrelated = await addWrite(effects, 'x');
  await q(`INSERT INTO persistence_effects (request_id, kind, state, data, error_code, source_id, source_incarnation)
     SELECT $1::uuid, 'facts-backstop', 'failed', '{}'::jsonb, 'synthetic', id, incarnation FROM sources WHERE id = $2`, [unrelated.id, effects]);
  expect((await receipt(effects, ['x.md'])).verdict).toBe('pass');
  expect((await receipt(effects, ['elsewhere.md'])).verdict).toBe('incomplete');

  const holds = await addSource('holds');
  const [boundId, candidateId] = [await addPage(holds, 'bound', 'bound.md'), await addPage(holds, 'candidate', 'candidate.md')];
  const addHold = (slug: string, pageId: number | null, candidates: string | null) =>
    q(
      `INSERT INTO write_gate_holds (kind, source_id, slug, page_id, page_candidates, fingerprint, detector_version, tier, reason_families, payload, status)
       VALUES ('fact', $1, $2, $3::bigint, $4::text::bigint[], $2, 1, 'hard', ARRAY['secret_scan'], '{}'::jsonb, 'held')`,
      [holds, slug, pageId, candidates],
    );
  await addHold('bound', boundId, `{${candidateId}}`);
  expect((await receipt(holds, ['bound.md'])).paths[0]!.status).toBe('held');
  expect((await receipt(holds, ['candidate.md'])).verdict).toBe('pass');
  await addHold('before', null, null);
  await q(`INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ($1, 'before', 'after')`, [holds]);
  await addPurge(holds, 'after', '1 minute');
  expect((await receipt(holds, ['after.md'])).verdict).toBe('incomplete');

  const twins = await addSource('twins');
  const newer = await addPage(twins, 'twin-a', 'same.md', 'deleted');
  const older = await addPage(twins, 'twin-b', 'same.md', 'deleted');
  await q(`UPDATE pages SET deleted_at = now() - interval '1 hour' WHERE id = $1`, [older]);
  const [writeA, writeB] = [await addWrite(twins, 'twin-a'), await addWrite(twins, 'twin-b')];
  await q(`UPDATE pages SET revision_write_request_id = $1::uuid WHERE id = $2`, [writeA.id, newer]);
  await q(`UPDATE pages SET revision_write_request_id = $1::uuid WHERE id = $2`, [writeB.id, older]);
  const latest = await receipt(twins, ['same.md'], { expected_write_request_id: writeA.requestId });
  expect(latest.paths[0]!.page_id).toBe(`pg-${newer}`);
  expect([latest.verdict, latest.write_request_id]).toEqual(['incomplete', writeA.requestId]);
  const superseded = await receipt(twins, ['same.md'], { expected_write_request_id: writeB.requestId });
  expect(superseded.write_request_id).toBeNull();
  expect(superseded.verdict).toBe('fail_closed');

  await q(`UPDATE pages SET deleted_at = '2026-01-02T01:02:03.111700Z' WHERE id = $1`, [newer]);
  await q(`UPDATE pages SET deleted_at = '2026-01-02T01:02:03.111100Z' WHERE id = $1`, [older]);
  expect((await receipt(twins, ['same.md'])).paths[0]!.page_id).toBe(`pg-${newer}`);

  const claimed = await addSource('claimed');
  const claimedPage = await addPage(claimed, 'claimed', 'claimed.md');
  const [author, impostor] = [await addWrite(claimed, 'claimed'), await addWrite(claimed, 'claimed')];
  await q(`UPDATE pages SET revision_write_request_id = $1::uuid WHERE id = $2`, [author.id, claimedPage]);
  await q(`UPDATE persistence_requests SET request_id = $1::uuid WHERE id = $2::uuid`, [author.id, impostor.id]);
  const byAuthor = await receipt(claimed, ['claimed.md'], { expected_write_request_id: author.requestId });
  expect([byAuthor.verdict, byAuthor.write_request_id]).toEqual(['pass', author.requestId]);
  const byImpostor = await receipt(claimed, ['claimed.md'], { expected_write_request_id: impostor.id });
  expect([byImpostor.verdict, byImpostor.write_request_id]).toEqual(['fail_closed', null]);
  for (const ids of [{ expected_write_request_id: author.id }, { write_request_id: ` ${author.id} `, expected_write_request_id: author.id }, { write_request_id: author.id, expected_write_request_id: author.id }]) {
    const ambiguous = await receipt(claimed, ['claimed.md'], ids);
    expect([ambiguous.verdict, ambiguous.write_request_id]).toEqual(['fail_closed', null]);
  }

  const reuse = await addSource('reuse');
  await q(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, source, context, created_at)
     VALUES ($1, 'people/alice-example', 'Synthetic residue', 'preference', 'sync:import', 'notes/residue — sync', now() - interval '2 hours')`,
    [reuse],
  );
  await addPurge(reuse, 'notes/residue', '1 hour');
  await addPage(reuse, 'notes/residue', 'notes/reborn.md');
  const reborn = await receipt(reuse);
  expect(reborn.verdict).toBe('incomplete');
  expect(reborn.path_set.returned_count).toBe(2);
  await q(`UPDATE facts SET created_at = now() WHERE source_id = $1`, [reuse]);
  const newerFact = await receipt(reuse);
  expect([newerFact.verdict, newerFact.paths.map((p) => p.reason_code)]).toEqual(['incomplete', [null, 'purged_not_verified']]);

  const paged = await addSource('paged');
  for (const slug of ['a', 'b']) await addPage(paged, slug, `${slug}.md`);
  for (const slug of ['c', 'd']) {
    await addPurge(paged, slug, '1 minute');
    await q(`INSERT INTO facts (source_id, entity_slug, fact, kind, source) VALUES ($1, $2, 'Synthetic residue', 'preference', 'test')`, [paged, slug]);
  }
  const seen: string[] = [];
  let cursor: string | null = null;
  do {
    const slice: RevisionReceipt = await receipt(paged, undefined, { limit: 1, cursor });
    expect(slice.path_set.requested_count).toBe(4);
    expect(slice.path_set.returned_count).toBe(1);
    expect(slice.path_set.omitted_count).toBe(3);
    expect(slice.verdict).toBe('fail_closed');
    seen.push(...slice.paths.map((p) => p.path));
    cursor = slice.path_set.cursor;
  } while (cursor && seen.length < 8);
  expect(seen).toEqual(['a.md', 'b.md', 'c.md', 'd.md']);

  const moved = await addSource('moved', null);
  const [first, second] = [await addPage(moved, 'one', 'x.md'), await addPage(moved, 'two', 'y.md')];
  const before = await receipt(moved, ['x.md']);
  expect(before.verdict).toBe('pass');
  await q(`UPDATE pages SET source_path = 'z.md' WHERE id = $1`, [first]);
  await q(`UPDATE pages SET source_path = 'x.md' WHERE id = $1`, [second]);
  expect((await receipt(moved, ['x.md'], { revision: before.resolved_revision! })).verdict).toBe('incomplete');

  for (const drift of ['head', 'page', 'moved'] as const) {
    const source = await addSource(`drift-${drift}`, drift === 'moved' ? null : 'rev-row-1');
    const pageId = await addPage(source, 'pending', 'pending.md', 'unindexed');
    const drifting = afterFirstTransaction(engine, () =>
      drift === 'head'
        ? q(`UPDATE sources SET last_commit = 'rev-row-2' WHERE id = $1`, [source])
        : drift === 'moved'
          ? q(`UPDATE pages SET source_path = 'moved.md' WHERE id = $1`, [pageId])
          : q(`UPDATE pages SET compiled_truth = 'edited', content_hash = $1 WHERE id = $2`, [sha('edited'), pageId]),
    );
    const request = { source_id: source, paths: ['missing.md', 'pending.md'], embedding_enabled: false, dry_run: false, caller: { principals: ['owner:local'], role: 'owner' as const, remote: false } };
    let sideEffects = 0;
    const refused = await replayRevisionEffects(drifting, request, { executor: async () => void (sideEffects += 1) });
    expect([refused.refused, refused.refusal_reason, refused.executed_count, sideEffects]).toEqual([true, 'replay_target_changed_or_busy', 0, 0]);
    expect(await q(`SELECT path FROM op_checkpoint_paths WHERE fingerprint LIKE 'replay-revision:' || $1 || ':%'`, [source])).toEqual([]);
  }

  const replayLive = (source: string, paths?: string[]) => ({
    source_id: source, paths, embedding_enabled: false, dry_run: false, caller: { principals: ['owner:local'], role: 'owner' as const, remote: false },
  });
  const labels = await addSource('labels');
  await addPage(labels, 'custom-b', 'b.md');
  await q(`UPDATE pages SET source_path = NULL WHERE id = $1`, [await addPage(labels, 'x', 'x-old.md')]);
  const twin = await addPage(labels, 'b', 'x.md');
  const shadow = await addPage(labels, 'shadow', `pg-${twin}`, 'unindexed');
  const listed = await receipt(labels);
  expect(new Set(listed.paths.map((p) => p.path)).size).toBe(4);
  await q(`DELETE FROM page_projection_jobs WHERE source_incarnation = (SELECT incarnation FROM sources WHERE id = $1)`, [labels]);
  await replayRevisionEffects(engine, replayLive(labels));
  expect(await q(`SELECT j.slug FROM page_projection_jobs j JOIN sources s ON s.incarnation = j.source_incarnation WHERE s.id = $1`, [labels])).toEqual([{ slug: 'shadow' }]);
  expect(listed.paths.find((p) => p.page_id === `pg-${shadow}`)!.path).toBe(`pg-${twin}`);

  const erased = await addSource('erased');
  await addPurge(erased, 'gone', '1 minute');
  await q(`INSERT INTO facts (source_id, entity_slug, fact, kind, source) VALUES ($1, 'gone', 'Synthetic residue', 'preference', 'test')`, [erased]);
  let cleanups = 0;
  expect((await receipt(erased, ['gone.md'])).paths[0]!.status).toBe('deleted');
  expect((await receipt(erased, [' gone.md'])).paths[0]!.status).toBe('absent');
  await addPurge(erased, 'reused', '1 hour');
  await addResidue(await addPage(erased, 'reused', 'reused.md', 'deleted'));
  for (const path of ['reused.md', 'reused', 'Reused.md', 'reused.MD', 'Reused']) {
    expect([path, (await receipt(erased, [path])).verdict]).toEqual([path, 'incomplete']);
  }
  const cleanup = await replayRevisionEffects(engine, replayLive(erased, ['gone.md']), { executor: async () => void (cleanups += 1) });
  expect([cleanup.refused, cleanup.refusal_reason, cleanup.planned_actions.length, cleanups]).toEqual([true, 'replay_page_missing', 1, 0]);
}

/** A name the receipt cannot tie to one page is refused, and a hold it cannot tie to one page refuses every path. */
export async function proveReceiptRefusesWhatItCannotTie(engine: BrainEngine, prefix: string): Promise<void> {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const q = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => engine.executeRaw<T>(sql, params);
  const addSource = async (name: string): Promise<string> => {
    const id = `${prefix}-${name}`;
    await q(`INSERT INTO sources (id, name, local_path, last_commit, last_sync_at) VALUES ($1, $1, '/tmp/' || $1, 'rev-tie-1', now())`, [id]);
    return id;
  };
  const addPage = async (source: string, slug: string, sourcePath: string | null, indexed = true): Promise<number> => {
    const [page] = await q<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, links_extracted_at)
       VALUES ($1, $2, $3, 'note', $2, $2, $4, now()) RETURNING id`,
      [source, slug, sourcePath, sha(slug)],
    );
    if (indexed) {
      await q(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, search_vector) VALUES ($1, 0, $2, to_tsvector('english', $2))`, [page!.id, slug]);
      await q(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [page!.id]);
    }
    return page!.id;
  };
  const request = (source: string, paths?: string[]) => ({
    source_id: source, paths, embedding_enabled: false, caller: { principals: ['owner:local'], role: 'owner' as const, remote: false },
  });
  const receipt = (source: string, paths?: string[]) => buildRevisionReceipt(engine, request(source, paths));
  const jobs = (source: string) =>
    q<{ slug: string; reason: string }>(`SELECT j.slug, j.reason FROM page_projection_jobs j JOIN sources s ON s.incarnation = j.source_incarnation WHERE s.id = $1`, [source]);
  const clearJobs = (source: string) => q(`DELETE FROM page_projection_jobs WHERE source_incarnation = (SELECT incarnation FROM sources WHERE id = $1)`, [source]);

  // Two files whose names differ only in case share a slug; neither stands in for the other.
  const files = await addSource('files');
  const photo = await addPage(files, 'assets/photo.png', 'assets/Photo.png');
  await addPage(files, 'assets/todo.png', 'assets/Todo.png', false);
  await addPage(files, 'notes/v1.2', 'notes/v1.2.md');
  await addPage(files, 'assets/chart.svg', null);
  await q(`INSERT INTO page_purges (source_id, slug, content_hash, request_id) VALUES ($1, 'assets/gone.png', $2, $3::uuid)`, [files, sha('gone'), randomUUID()]);
  const exact = await receipt(files, ['assets/Photo.png']);
  expect([exact.verdict, exact.paths[0]!.page_id]).toEqual(['pass', `pg-${photo}`]);
  for (const path of ['assets/PHOTO.png', 'assets/photo.png', 'assets/GONE.png', 'assets/Gone.PNG', 'assets/Chart.svg']) {
    const other = await receipt(files, [path]);
    expect([path, other.verdict, other.paths[0]!.status]).toEqual([path, 'incomplete', 'absent']);
  }
  expect((await receipt(files, ['assets/gone.png'])).paths[0]!.deletion_proof!.kind).toBe('physical_purge');
  expect((await receipt(files, ['notes/V1.2'])).verdict).toBe('pass');
  expect((await receipt(files, ['assets/chart.svg'])).verdict).toBe('pass');
  await clearJobs(files);
  const wrongFile = await replayRevisionEffects(engine, { ...request(files, ['assets/TODO.png']), dry_run: false });
  expect([wrongFile.planned_actions, wrongFile.executed_count]).toEqual([[], 0]);
  expect(await jobs(files)).toEqual([]);

  // A source rooted in a subfolder: the hold's own path is relative to the root, the page's is relative to the repository.
  const rooted = await addSource('rooted');
  const held = await addPage(rooted, 'custom-a', 'docs/notes/foo.md');
  await addPage(rooted, 'other', 'docs/notes/other.md');
  await addPage(rooted, 'pathless', null);
  const [src] = await q<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [rooted]);
  const withSyncHold = async (hold: Record<string, unknown>, check: () => Promise<void>) => {
    await q(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ('sync-hold', $1, $2::text::jsonb)`, [
      rooted,
      JSON.stringify([{ version: 1, source_id: rooted, incarnation: src!.incarnation, path: 'notes/foo.md', source_path: 'docs/notes/foo.md', slug: null, page_id: null, code: 'origin_conflict', meta: {}, ...hold }]),
    ]);
    await check();
    await q(`DELETE FROM op_checkpoints WHERE op = 'sync-hold' AND fingerprint = $1`, [rooted]);
  };
  const expectHeld = async () => {
    for (const path of ['docs/notes/foo.md', 'custom-a']) {
      const blocked = await receipt(rooted, [path]);
      expect([path, blocked.verdict, blocked.paths[0]!.status]).toEqual([path, 'incomplete', 'held']);
    }
    expect((await receipt(rooted)).paths.find((p) => p.page_id === `pg-${held}`)!.status).toBe('held');
    expect((await receipt(rooted, ['docs/notes/other.md'])).verdict).toBe('pass');
  };
  await withSyncHold({}, expectHeld);
  await withSyncHold({ slug: 'docs/notes/foo' }, expectHeld);
  await withSyncHold({ slug: 'custom-b' }, expectHeld);
  const elsewhere = { path: 'notes/new.md', source_path: 'docs/notes/new.md' };
  for (const meta of [
    { origin_claimants: [{ id: held, slug: 'before-a-rename', revision: randomUUID() }] },
    { origin_claimants: [{ id: 2147483000, slug: 'custom-a', revision: randomUUID() }] },
    { canonical_slug: 'custom-a' },
    { identity_slugs: ['custom-a'] },
    { identity_paths: ['docs/notes/foo.md'] },
    { legacy_slugs: ['custom-a'] },
    { rename_from: { sourcePath: 'docs/notes/foo.md', slug: 'before-a-rename', pageId: held, revision: randomUUID() } },
  ]) await withSyncHold({ ...elsewhere, meta }, expectHeld);

  const expectEveryPathRefused = async () => {
    for (const path of ['docs/notes/foo.md', 'docs/notes/other.md', 'pathless']) expect([path, (await receipt(rooted, [path])).verdict]).toEqual([path, 'incomplete']);
  };
  await withSyncHold({ source_path: undefined }, expectEveryPathRefused);
  await withSyncHold({ meta: { origin_claimants: [{ id: 'unreadable', slug: 'custom-a' }] } }, expectEveryPathRefused);
  await withSyncHold(elsewhere, async () => expect((await receipt(rooted, ['docs/notes/foo.md'])).verdict).toBe('pass'));
  await q(
    `INSERT INTO write_gate_holds (kind, source_id, slug, fingerprint, detector_version, tier, reason_families, payload, status)
     VALUES ('fact', $1, '', 'fp-nameless', 1, 'hard', ARRAY['secret_scan'], '{}'::jsonb, 'held')`,
    [rooted],
  );
  await expectEveryPathRefused();
  await q(`DELETE FROM write_gate_holds WHERE source_id = $1`, [rooted]);
  expect((await receipt(rooted)).verdict).toBe('pass');

  // Replay leaves a rebuild another step already owns or deferred as it is, and still updates one left for older content.
  const queued = await addSource('queued');
  const big = await addPage(queued, 'big', 'big.md', false);
  for (const reason of ['chunk_replacement_deferred', 'chunk_replacement_continuing:token', 'segmented_projecting:token', 'segmented_projecting']) {
    await clearJobs(queued);
    await q(`DELETE FROM op_checkpoint_paths WHERE fingerprint LIKE 'replay-revision:' || $1 || ':%'`, [queued]);
    await q(`INSERT INTO page_projection_jobs (source_incarnation, slug, revision, reason) SELECT s.incarnation, p.slug, p.knowledge_revision, $2 FROM pages p JOIN sources s ON s.id = p.source_id WHERE p.id = $1`, [big, reason]);
    await replayRevisionEffects(engine, { ...request(queued, ['big.md']), dry_run: false });
    expect(await jobs(queued)).toEqual([{ slug: 'big', reason }]);
  }
  await q(`UPDATE page_projection_jobs SET reason = 'chunk_replacement_deferred', revision = $2::uuid WHERE source_incarnation = (SELECT incarnation FROM sources WHERE id = $1)`, [queued, randomUUID()]);
  await q(`DELETE FROM op_checkpoint_paths WHERE fingerprint LIKE 'replay-revision:' || $1 || ':%'`, [queued]);
  await replayRevisionEffects(engine, { ...request(queued, ['big.md']), dry_run: false });
  expect(await jobs(queued)).toEqual([{ slug: 'big', reason: 'replay_revision_effects' }]);
}

/** What the local command promises about two sources holding the same path and slug: each answers only for itself, by exact id. */
export async function proveLocalCommandKeepsSourcesApart(engine: BrainEngine, prefix: string): Promise<void> {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const q = <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => engine.executeRaw<T>(sql, params);
  const path = 'notes/shared.md';
  const seed = async (name: string, indexed: boolean) => {
    const id = `${prefix}-${name}`;
    await q(`INSERT INTO sources (id, name, local_path, last_commit, last_sync_at) VALUES ($1, $1, '/tmp/' || $1, 'rev-same', now())`, [id]);
    const [page] = await q<{ id: number; incarnation: string }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, links_extracted_at)
       VALUES ($1, 'notes/shared', $2, 'note', 'Shared', $1, $3, now()) RETURNING id, (SELECT incarnation::text FROM sources WHERE id = $1) AS incarnation`,
      [id, path, sha(id)],
    );
    if (indexed) {
      await q(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, search_vector) VALUES ($1, 0, $2, to_tsvector('english', $2))`, [page!.id, id]);
      await q(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [page!.id]);
    }
    const [rowId, requestId] = [randomUUID(), randomUUID()];
    await q(
      `INSERT INTO persistence_requests (id, principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, state, intent_bytes, terminal_reservation)
       VALUES ($1::uuid, 'local_cli', 'owner', $2::uuid, 'put_page', $3, $4::uuid, 'notes/shared', $3, '{"version":1}', 'committed', 10, 0)`,
      [rowId, requestId, id, page!.incarnation],
    );
    await q(`UPDATE pages SET revision_write_request_id = $1::uuid WHERE id = $2`, [rowId, page!.id]);
    return { id, pageId: `pg-${page!.id}`, incarnation: page!.incarnation, requestId };
  };
  const [clean, busy] = [await seed('clean', true), await seed('busy', false)];
  const local = (sourceId: string): OperationContext => ({
    engine,
    config: { engine: engine.kind } as OperationContext['config'],
    remote: false,
    sourceId,
    dryRun: false,
    logger: { info() {}, warn() {}, error() {} },
  } as unknown as OperationContext);
  const receipt = async (sourceId: string, params: Record<string, unknown> = {}) => {
    await commitSource(engine, sourceId);
    const run = async () => (await operationsByName.get_revision_receipt!.handler(local(sourceId), params)) as RevisionReceipt;
    return params.paths ? run() : withRemovalsRecorded(engine, run);
  };
  const expectClean = async () => {
    for (const params of [{ paths: [path] }, { paths: ['notes/shared'] }, {}]) {
      const r = await receipt(clean.id, { ...params, expected_source_incarnation: clean.incarnation, expected_write_request_id: clean.requestId });
      expect([r.verdict, r.source_id, r.source_incarnation, r.write_request_id]).toEqual(['pass', clean.id, clean.incarnation, clean.requestId]);
      expect(r.paths.map((p) => [p.page_id, p.content_sha256])).toEqual([[clean.pageId, sha(clean.id)]]);
    }
  };
  await expectClean();
  const pending = await receipt(busy.id, { paths: [path, 'notes/never-existed.md'] });
  expect([pending.verdict, pending.verified_complete]).toEqual(['incomplete', false]);
  expect(pending.paths.map((p) => [p.page_id, p.status])).toEqual([[busy.pageId, 'embedding_pending'], [null, 'absent']]);
  expect((await receipt(clean.id, { paths: [path, 'notes/never-existed.md'] })).verdict).toBe('incomplete');

  await q(
    `INSERT INTO write_gate_holds (kind, source_id, slug, fingerprint, detector_version, tier, reason_families, payload, status)
     VALUES ('fact', $1, 'notes/shared', $1, 1, 'hard', ARRAY['secret_scan'], '{}'::jsonb, 'held'), ('fact', $1, '', $1 || '-nameless', 1, 'hard', ARRAY['secret_scan'], '{}'::jsonb, 'held')`,
    [busy.id],
  );
  await q(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys) VALUES ('sync-hold', $1, $2::text::jsonb)`, [
    busy.id,
    JSON.stringify([{ version: 1, source_id: busy.id, incarnation: busy.incarnation, path, source_path: path, slug: 'notes/shared', page_id: null, code: 'invalid_fence', meta: {} }]),
  ]);
  await q(`INSERT INTO page_purges (source_id, slug, content_hash, request_id) VALUES ($1, 'notes/purged-here', $2, $3::uuid)`, [busy.id, sha('purged'), randomUUID()]);
  expect((await receipt(busy.id, { paths: [path] })).paths[0]!.status).toBe('held');
  expect((await receipt(clean.id, { paths: ['notes/purged-here.md'] })).paths[0]!.status).toBe('absent');
  await expectClean();
  await q(`DELETE FROM write_gate_holds WHERE source_id = $1`, [busy.id]);
  await q(`DELETE FROM op_checkpoints WHERE op = 'sync-hold' AND fingerprint = $1`, [busy.id]);

  for (const wrong of [{ expected_write_request_id: busy.requestId }, { expected_source_incarnation: busy.incarnation }]) {
    const crossed = await receipt(clean.id, { paths: [path], ...wrong });
    expect(crossed.verdict).toBe('fail_closed');
    expect(JSON.stringify(crossed.paths)).not.toContain(`"${busy.pageId}"`);
  }

  await q(`DELETE FROM page_projection_jobs WHERE slug = 'notes/shared'`);
  await operationsByName.replay_revision_effects!.handler(local(busy.id), { paths: [path], dry_run: false });
  expect(await q(`SELECT source_incarnation::text AS incarnation, slug FROM page_projection_jobs WHERE slug = 'notes/shared'`)).toEqual([{ incarnation: busy.incarnation, slug: 'notes/shared' }]);

  const service = { principals: ['service:indexer'], role: 'service' as const, remote: false, authorizedSourceIds: [clean.id] };
  const as = (source: string, caller: RevisionReceiptRequest['caller']) => buildRevisionReceipt(engine, { source_id: source, paths: [path], embedding_enabled: false, caller });
  expect((await as(clean.id, service)).verdict).toBe('pass');
  for (const refused of [await as(busy.id, service), await as(clean.id, { ...service, role: 'member' }), await as(clean.id, { ...service, role: 'world' })]) {
    expect([refused.verdict, refused.scope.scope_filtered, refused.source_incarnation, refused.paths[0]!.page_id]).toEqual(['fail_closed', true, 'redacted', null]);
  }
}
