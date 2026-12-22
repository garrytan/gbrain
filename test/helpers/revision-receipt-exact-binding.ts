/**
 * Shared proof that a revision receipt never loses a page or a hold, run against
 * both PGLite and real Postgres because the two drivers return BIGINT differently.
 */
import { expect } from 'bun:test';
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import { buildRevisionReceipt } from '../../src/core/receipts/sql-adapter.ts';
import type { RevisionReceipt } from '../../src/core/receipts/types.ts';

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
