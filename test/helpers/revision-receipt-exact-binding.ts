/**
 * Shared proof that a revision receipt never loses a page or a hold, run against
 * both PGLite and real Postgres because the two drivers return BIGINT differently.
 */
import { expect } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { buildRevisionReceipt } from '../../src/core/receipts/sql-adapter.ts';
import type { RevisionReceipt, RevisionReceiptRequest } from '../../src/core/receipts/types.ts';
import { readSourceHoldsSql } from '../../src/core/engine-sql/revision-receipt.ts';
import { replayRevisionEffects } from '../../src/core/receipts/replay-plan.ts';
import { holdAppliesToPageSql } from '../../src/core/write-gate-binding.ts';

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
  expect((await receipt()).verdict).toBe('pass');

  await addPage('notes/twin-a', 'notes/twin.md', true);
  const dirtyTwin = await addPage('notes/twin-b', 'notes/twin.md', true);
  await engine.executeRaw(`INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'exact', '{}'::jsonb)`, [dirtyTwin]);
  const twin = await receipt(['notes/twin.md']);
  expect(twin.verdict).toBe('incomplete');
  expect(twin.paths[0]!.reason_code).toBe('raw_data_not_cleared');
  await engine.executeRaw(`DELETE FROM raw_data WHERE page_id = $1`, [dirtyTwin]);
  expect((await receipt(['notes/twin.md'])).verdict).toBe('pass');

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
    const seen = (await readSourceHoldsSql(engine, sourceId, src!.incarnation)).flatMap((h) => h.page_ids);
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
  expect((await receipt(undefined, { source_id: wideSource })).verdict).toBe('pass');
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
  expect((await receipt(['a.md'], { source_id: dbOnly, revision: first.resolved_revision! })).verdict).toBe('incomplete');
  expect((await receipt(['a.md'], { source_id: dbOnly })).verdict).toBe('pass');
}
