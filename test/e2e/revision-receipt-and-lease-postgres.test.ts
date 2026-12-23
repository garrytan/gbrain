/**
 * T-PG-1: Live PostgreSQL E2E proving revision receipts (v1.3), deletion proofs
 * with all 6 derived views incl. raw_data, unauthorized zero-oracle, MonotonicLease
 * split-brain fencing under concurrency, JobEffectCheckpoint crash recovery, and
 * MinionQueue claim_generation + child_done deduplication.
 *
 * Self-skips when DATABASE_URL is absent (standard test/e2e pattern).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { runSchemaTransition } from '../../src/core/embedding-migration.ts';
import { buildRevisionReceipt, recordVectorInputs, replayRevisionEffects } from '../helpers/committed-source.ts';
import { MonotonicLease } from '../../src/core/work-lease/monotonic-lease.ts';
import { JobEffectCheckpoint } from '../../src/core/work-lease/effect-checkpoint.ts';
import { createFaultHarness } from '../../src/core/work-lease/fault-harness.ts';
import { InjectedWorkFaultError, LeaseFencedError } from '../../src/core/work-lease/types.ts';
import { MinionQueue } from '../../src/core/minions/queue.ts';
import { proveExactReceiptBinding, proveReceiptDescribesReturnedRow, proveReceiptEvidenceIdentity, proveLocalCommandKeepsSourcesApart, proveReceiptRefusesWhatItCannotTie } from '../helpers/revision-receipt-exact-binding.ts';

describe.skipIf(!hasDatabase)('T-PG-1: live Postgres revision receipts and monotonic work leases', () => {
  let engine: BrainEngine;
  let brainId = '';

  beforeAll(async () => {
    engine = await setupDB();
    // Files that share this database add and drop vector columns, and a dropped one leaves embeddings unprovable. Remaking the built-in column clears that trace.
    const [{ dims }] = (await engine.executeRaw<{ dims: number }>(`SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = 'embedding'`)) as [{ dims: number }];
    for (const index of await runSchemaTransition(engine, dims)) await engine.executeRaw(index.def);
    await engine.executeRaw(`UPDATE sources SET last_commit = 'rev-pg-500', last_sync_at = now() WHERE id = 'default'`);
    brainId = (await engine.readPersistenceBrainId()) ?? '';
    expect(brainId.length).toBeGreaterThan(0);
  });

  afterAll(async () => {
    await teardownDB();
  });

  test('live Postgres receipt pass, raw_data deletion clearance, unauthorized zero-oracle, and idempotent replay', async () => {
    const body = 'Postgres live revision verification body.';
    const sha = createHash('sha256').update(body).digest('hex');
    const [page] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, links_extracted_at)
       VALUES ('default', 'companies/pg-example', 'companies/pg-example.md', 'company', 'PG Example', $1, $2, now())
       RETURNING id`,
      [body, sha],
    );
    await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [page!.id]);
    const vec = '[' + Array.from({ length: 1536 }, (_, i) => (i === 0 ? '1' : '0')).join(',') + ']';
    await engine.executeRaw(
      `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, model, search_vector, embedding, embedded_at, embedded_text_hash)
       VALUES ($1, 0, $2, 'text-embedding-3-large', to_tsvector('english', $2), $3::vector, now(), md5($2))`,
      [page!.id, body, vec],
    );
    await recordVectorInputs(engine, page!.id);

    const pass = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-pg-500',
      paths: ['companies/pg-example.md'],
      expected_brain_id: brainId,
      embedding_enabled: true,
      caller: { principals: ['owner:pg-test'], role: 'owner', remote: false },
    });
    expect(pass.verdict).toBe('pass');
    expect(pass.verified_complete).toBe(true);
    expect(pass.paths[0]!.applied_evidence!.embed.matched).toBe(true);

    // Unauthorized caller zero-oracle check on Postgres
    const unauth = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-pg-500',
      paths: ['companies/pg-example.md', 'nonexistent.md'],
      embedding_enabled: true,
      caller: { principals: ['world:anon'], role: 'world', remote: true, authorizedSourceIds: [] },
    });
    expect(unauth.verdict).toBe('fail_closed');
    expect(unauth.write_request_id).toBeNull();
    expect(unauth.paths[0]!.applied_evidence).toBeNull();
    expect(unauth.paths[0]!.deletion_proof).toBeNull();
    expect(unauth.paths[0]!.status).toBe('absent');

    // Deletion proof with raw_data check on Postgres
    const delSha = createHash('sha256').update('PG deleted').digest('hex');
    const [delPage] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, deleted_at)
       VALUES ('default', 'notes/pg-deleted', 'notes/pg-deleted.md', 'note', 'Deleted', 'PG deleted', $1, now())
       RETURNING id`,
      [delSha],
    );
    await engine.executeRaw(`INSERT INTO raw_data (page_id, source, data) VALUES ($1, 'pg', '{}'::jsonb)`, [delPage!.id]);
    const blocked = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-pg-500',
      paths: ['notes/pg-deleted.md'],
      embedding_enabled: false,
      caller: { principals: ['owner:pg-test'], role: 'owner', remote: false },
    });
    expect(blocked.verdict).toBe('incomplete');
    expect(blocked.paths[0]!.deletion_proof!.derived_views_cleared.raw_data).toBe(false);

    await engine.executeRaw(`DELETE FROM raw_data WHERE page_id = $1`, [delPage!.id]);
    const cleared = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-pg-500',
      paths: ['notes/pg-deleted.md'],
      embedding_enabled: false,
      caller: { principals: ['owner:pg-test'], role: 'owner', remote: false },
    });
    expect([cleared.verdict, cleared.paths[0]!.reason_code]).toEqual(['incomplete', 'deleted_not_verified']);
    expect(cleared.paths[0]!.deletion_proof!.derived_views_cleared.raw_data).toBe(true);

    // Dry-run replay on already complete path yields zero planned actions
    const replay = await replayRevisionEffects(engine, {
      source_id: 'default',
      revision: 'rev-pg-500',
      paths: ['companies/pg-example.md'],
      embedding_enabled: true,
      caller: { principals: ['owner:pg-test'], role: 'owner', remote: false },
    });
    expect(replay.dry_run).toBe(true);
    expect(replay.planned_actions).toEqual([]);
  });

  test('live Postgres write_gate_holds page_id survives rename (BIGINT wire type), enforces cross-source isolation, preserves unauthorized zero-oracle, and passes on genuine release', async () => {
    const [srcMeta] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = 'default'`);
    const sourceIncarnation = srcMeta!.incarnation;

    // Seed page under initial path/slug and index it cleanly
    const body = 'Postgres quarantined page surviving rename.';
    const sha = createHash('sha256').update(body).digest('hex');
    const [page] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, links_extracted_at)
       VALUES ('default', 'notes/pg-pre-rename', 'notes/pg-pre-rename.md', 'note', 'Pre Rename', $1, $2, now())
       RETURNING id`,
      [body, sha],
    );
    await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [page!.id]);
    await engine.executeRaw(
      `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, search_vector)
       VALUES ($1, 0, $2, to_tsvector('english', $2))`,
      [page!.id, body],
    );

    // Insert write_gate_holds bound by BIGINT page_id BEFORE rename
    await engine.executeRaw(
      `INSERT INTO write_gate_holds (kind, source_id, slug, page_id, fingerprint, detector_version, tier, reason_families, payload, status)
       VALUES ('fact', 'default', 'notes/pg-pre-rename', $1, 'fp-pg-rename-1', 1, 'hard', ARRAY['secret_scan'], '{}'::jsonb, 'held')`,
      [page!.id],
    );

    // Verify hold exists in DB and receipt is held BEFORE rename
    const beforeDb = await engine.executeRaw<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM write_gate_holds WHERE source_id = 'default' AND page_id = $1 AND status = 'held'`, [page!.id]);
    expect(Number(beforeDb[0]!.cnt)).toBe(1);
    const beforeReceipt = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-pg-500',
      paths: ['notes/pg-pre-rename.md'],
      expected_brain_id: brainId,
      expected_source_incarnation: sourceIncarnation,
      expected_min_generation_seq: 0,
      embedding_enabled: false,
      caller: { principals: ['owner:pg-test'], role: 'owner', remote: false },
    });
    expect(beforeReceipt.verdict).toBe('incomplete');
    expect(beforeReceipt.paths[0]!.status).toBe('held');
    expect(beforeReceipt.paths[0]!.reason_code).toBe('write_gate_secret_scan');

    // Rename BOTH slug and source_path to distinct values and re-seal text_projection_revision so ONLY the hold blocks pass
    await engine.executeRaw(
      `UPDATE pages SET slug = 'custom/pg-post-rename-canonical', source_path = 'notes/pg-post-rename.md' WHERE id = $1`,
      [page!.id],
    );
    await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [page!.id]);
    const afterDb = await engine.executeRaw<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM write_gate_holds WHERE source_id = 'default' AND page_id = $1 AND status = 'held'`, [page!.id]);
    expect(Number(afterDb[0]!.cnt)).toBe(1);

    // AFTER rename: receipt MUST remain held/incomplete (proving Postgres BIGINT page_id matching)
    const afterRenameReceipt = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-pg-500',
      paths: ['notes/pg-post-rename.md'],
      expected_brain_id: brainId,
      expected_source_incarnation: sourceIncarnation,
      expected_min_generation_seq: 0,
      embedding_enabled: false,
      caller: { principals: ['owner:pg-test'], role: 'owner', remote: false },
    });
    expect(afterRenameReceipt.verdict).toBe('incomplete');
    expect(afterRenameReceipt.verified_complete).toBe(false);
    expect(afterRenameReceipt.paths[0]!.status).toBe('held');
    expect(afterRenameReceipt.paths[0]!.reason_code).toBe('write_gate_secret_scan');
    expect(afterRenameReceipt.holds_and_skips).toHaveLength(1);

    // Unauthorized caller querying the renamed held page gets zero-oracle fail_closed (no hold leak)
    const unauthHeld = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-pg-500',
      paths: ['notes/pg-post-rename.md'],
      expected_brain_id: brainId,
      expected_source_incarnation: sourceIncarnation,
      expected_min_generation_seq: 0,
      embedding_enabled: false,
      caller: { principals: ['world:anon'], role: 'world', remote: true, authorizedSourceIds: [] },
    });
    expect(unauthHeld.verdict).toBe('fail_closed');
    expect(unauthHeld.holds_and_skips).toEqual([]);
    expect(unauthHeld.write_request_id).toBeNull();
    expect(unauthHeld.paths[0]!.status).toBe('absent');
    expect(unauthHeld.paths[0]!.reason_code).toBeNull();

    // Cross-source isolation: a hold on 'other-source' with a clean page's id/slug MUST NOT bleed into 'default'
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, last_commit, last_sync_at) VALUES ('other-source', 'Other', '/tmp/other', 'rev-other-1', now()) ON CONFLICT (id) DO NOTHING`,
    );
    const cleanBody = 'Clean note on default unaffected by other-source holds.';
    const cleanSha = createHash('sha256').update(cleanBody).digest('hex');
    const [cleanPage] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, links_extracted_at)
       VALUES ('default', 'notes/pg-clean-isolated', 'notes/pg-clean-isolated.md', 'note', 'Clean Isolated', $1, $2, now())
       RETURNING id`,
      [cleanBody, cleanSha],
    );
    await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [cleanPage!.id]);
    await engine.executeRaw(
      `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, search_vector) VALUES ($1, 0, $2, to_tsvector('english', $2))`,
      [cleanPage!.id, cleanBody],
    );
    await engine.executeRaw(
      `INSERT INTO write_gate_holds (kind, source_id, slug, page_id, fingerprint, detector_version, tier, reason_families, payload, status)
       VALUES ('fact', 'other-source', 'notes/pg-clean-isolated', $1, 'fp-other-src', 1, 'hard', ARRAY['secret_scan'], '{}'::jsonb, 'held')`,
      [cleanPage!.id],
    );
    const isolatedReceipt = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-pg-500',
      paths: ['notes/pg-clean-isolated.md'],
      expected_brain_id: brainId,
      expected_source_incarnation: sourceIncarnation,
      expected_min_generation_seq: 0,
      embedding_enabled: false,
      caller: { principals: ['owner:pg-test'], role: 'owner', remote: false },
    });
    expect(isolatedReceipt.verdict).toBe('pass');
    expect(isolatedReceipt.paths[0]!.status).toBe('indexed');

    // Genuine hold-removal positive control: releasing the hold in DB transitions renamed page to indexed/pass
    await engine.executeRaw(
      `UPDATE write_gate_holds SET status = 'released', decided_at = now() WHERE source_id = 'default' AND page_id = $1`,
      [page!.id],
    );
    const releasedReceipt = await buildRevisionReceipt(engine, {
      source_id: 'default',
      revision: 'rev-pg-500',
      paths: ['notes/pg-post-rename.md'],
      expected_brain_id: brainId,
      expected_source_incarnation: sourceIncarnation,
      expected_min_generation_seq: 0,
      embedding_enabled: false,
      caller: { principals: ['owner:pg-test'], role: 'owner', remote: false },
    });
    expect(releasedReceipt.verdict).toBe('pass');
    expect(releasedReceipt.verified_complete).toBe(true);
    expect(releasedReceipt.paths[0]!.status).toBe('indexed');
    expect(releasedReceipt.holds_and_skips).toEqual([]);
    expect(releasedReceipt.effects.git.applied_version).toBe(releasedReceipt.checkpoint_coverage.git_published_rev);
    expect(Date.parse(releasedReceipt.generation.activated_at_utc)).toBeLessThanOrEqual(Date.parse(releasedReceipt.checkpoint_coverage.as_of_utc));
  });

  test('live Postgres page ids and generation clocks above 2^53 stay exact, and no page or hold drops out of a receipt', async () => {
    await proveExactReceiptBinding(engine, 'exact-binding-pg');
  });

  test('live Postgres evidence is bound to the page, revision and lifetime the receipt names', async () => {
    await proveReceiptEvidenceIdentity(engine, 'evidence-identity-pg');
  });

  test('live Postgres receipt reads one snapshot: a write that lands mid-read never mixes old identity with new evidence', async () => {
    const body = 'Snapshot body before.';
    const [page] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, links_extracted_at)
       VALUES ('default', 'notes/pg-snapshot', 'notes/pg-snapshot.md', 'note', 'Snapshot', $1, $2, now()) RETURNING id`,
      [body, createHash('sha256').update(body).digest('hex')],
    );
    await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [page!.id]);
    await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, model, search_vector) VALUES ($1, 0, $2, 'model-a', to_tsvector('english', $2))`, [page!.id, body]);
    const vec = '[' + Array.from({ length: 1536 }, (_, i) => (i === 0 ? '1' : '0')).join(',') + ']';
    let interleaved = 0;
    const interleaving = (target: BrainEngine): BrainEngine =>
      new Proxy(target, {
        get(t, key) {
          if (key === 'transaction') {
            return (fn: (tx: BrainEngine) => Promise<unknown>, opts?: { readOnly?: boolean }) => t.transaction((tx) => fn(interleaving(tx)), opts);
          }
          if (key === 'executeRaw') {
            return async (sql: string, params?: unknown[]) => {
              const rows = await t.executeRaw(sql, params);
              if (interleaved === 0 && sql.includes('p.knowledge_revision::text')) {
                interleaved += 1;
                await engine.executeRaw(`UPDATE pages SET compiled_truth = 'after', content_hash = $1 WHERE id = $2`, [createHash('sha256').update('after').digest('hex'), page!.id]);
                await engine.executeRaw(
                  `UPDATE content_chunks SET chunk_text = 'after', embedding = $2::vector, embedded_text_hash = md5('after'), embedded_at = now() WHERE page_id = $1`,
                  [page!.id, vec],
                );
              }
              return rows;
            };
          }
          const value = Reflect.get(t, key, t) as unknown;
          return typeof value === 'function' ? value.bind(t) : value;
        },
      });
    const during = await buildRevisionReceipt(interleaving(engine), {
      source_id: 'default',
      revision: 'rev-pg-500',
      paths: ['notes/pg-snapshot.md'],
      embedding_enabled: true,
      caller: { principals: ['owner:pg-test'], role: 'owner', remote: false },
    });
    expect(interleaved).toBe(1);
    expect(during.verdict).toBe('incomplete');
    expect(during.paths[0]!.reason_code).toBe('embed_pending');
  });

  test('live Postgres every claim describes the row the receipt returns, however it is batched, paged or raced', async () => {
    await proveReceiptDescribesReturnedRow(engine, 'returned-row-pg');
  });

  test('live Postgres generation is never newer than the evidence: a write committed after the snapshot cannot satisfy a minimum', async () => {
    const [page] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, links_extracted_at)
       VALUES ('default', 'notes/pg-clock', 'notes/pg-clock.md', 'note', 'Clock', 'clock', $1, now()) RETURNING id`,
      [createHash('sha256').update('clock').digest('hex')],
    );
    await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, model, search_vector) VALUES ($1, 0, 'clock', 'model-a', to_tsvector('english', 'clock'))`, [page!.id]);
    await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [page!.id]);
    const [clock] = await engine.executeRaw<{ v: string }>(`SELECT last_value::text AS v FROM page_generation_clock_seq`);
    let edited = false;
    const interleaving = new Proxy(engine, {
      get(t, key) {
        if (key === 'transaction') {
          return (fn: (tx: BrainEngine) => Promise<unknown>, opts?: { readOnly?: boolean }) =>
            t.transaction(async (tx) => {
              const executeRaw = tx.executeRaw.bind(tx);
              tx.executeRaw = (async (sql: string, params?: unknown[]) => {
                const rows = await executeRaw(sql, params);
                if (!edited && sql.includes('FROM sources WHERE id')) {
                  edited = true;
                  await engine.executeRaw(`UPDATE pages SET compiled_truth = 'newer', content_hash = 'newer' WHERE id = $1`, [page!.id]);
                }
                return rows;
              }) as typeof tx.executeRaw;
              return fn(tx);
            }, opts);
        }
        const value = Reflect.get(t, key, t) as unknown;
        return typeof value === 'function' ? value.bind(t) : value;
      },
    });
    const raced = await buildRevisionReceipt(interleaving, {
      source_id: 'default',
      revision: 'rev-pg-500',
      paths: ['notes/pg-clock.md'],
      expected_min_generation_seq: Number(clock!.v) + 1,
      embedding_enabled: false,
      caller: { principals: ['owner:pg-test'], role: 'owner', remote: false },
    });
    expect(edited).toBe(true);
    expect(raced.generation.generation_seq).toBe(Number(clock!.v));
    expect(raced.verdict).toBe('fail_closed');
  });

  test('live Postgres local command keeps sources apart, honours a limited caller, returns exact ids and says incomplete when it is', async () => {
    await proveLocalCommandKeepsSourcesApart(engine, 'apart-pg');
  });

  test('live Postgres refuses a name or hold it cannot tie to one page, and replay keeps a rebuild already under way', async () => {
    await proveReceiptRefusesWhatItCannotTie(engine, 'untied-pg');
  });

  test('live Postgres generation counts no write that is still uncommitted, and unrelated steady writes do not stop a receipt from passing', async () => {
    const addPage = async (slug: string) => {
      const [page] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash, links_extracted_at)
         VALUES ('default', $1, $1 || '.md', 'note', $1, $1, $2, now()) RETURNING id`,
        [slug, createHash('sha256').update(slug).digest('hex')],
      );
      await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, model, search_vector) VALUES ($1, 0, $2, 'model-a', to_tsvector('english', $2))`, [page!.id, slug]);
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [page!.id]);
      return page!.id;
    };
    const pageId = await addPage('notes/pg-inflight');
    const receipt = (min?: number) => buildRevisionReceipt(engine, {
      source_id: 'default',
      paths: ['notes/pg-inflight.md'],
      expected_min_generation_seq: min,
      embedding_enabled: false,
      caller: { principals: ['owner:pg-test'], role: 'owner', remote: false },
    });
    const openWrite = async (end: 'commit' | 'rollback') => {
      const [wrote, finish] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const done = engine.transaction(async (tx) => {
        await tx.executeRaw(`UPDATE pages SET text_projection_revision = NULL WHERE id = $1`, [pageId]);
        wrote.resolve();
        await finish.promise;
        if (end === 'rollback') throw new Error('rolled back');
      }).catch((err: Error) => { if (err.message !== 'rolled back') throw err; });
      await wrote.promise;
      return async () => { finish.resolve(); await done; };
    };

    for (const end of ['rollback', 'commit'] as const) {
      const before = (await receipt()).generation.generation_seq;
      const finish = await openWrite(end);
      let settled = false;
      const pending = receipt(before + 1).then((r) => { settled = true; return r; });
      await Bun.sleep(400);
      expect([end, settled]).toEqual([end, false]);
      await finish();
      const after = await pending;
      expect(after.generation.generation_seq).toBeGreaterThan(before);
      expect([end, after.verdict]).toEqual([end, end === 'commit' ? 'incomplete' : 'pass']);
    }
    await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1`, [pageId]);

    const outlasting = await openWrite('rollback');
    try {
      const unsettled = await receipt();
      expect([unsettled.verdict, unsettled.checkpoint_coverage.complete, unsettled.paths[0]!.status]).toEqual(['incomplete', false, 'indexed']);
    } finally {
      await outlasting();
    }

    const unrelated = await Promise.all(['a', 'b', 'c'].map((n) => addPage(`notes/pg-busy-${n}`)));
    let running = true;
    let writes = 0;
    const writers = unrelated.map(async (id, i) => {
      await Bun.sleep(i * 40);
      while (running) {
        await engine.transaction(async (tx) => {
          await tx.executeRaw(`UPDATE pages SET updated_at = now() WHERE id = $1`, [id]);
          await tx.executeRaw(`SELECT pg_sleep(0.12)`);
        });
        writes += 1;
      }
    });
    try {
      await Bun.sleep(150);
      for (let i = 0; i < 5; i += 1) {
        const startedAt = Date.now();
        const busy = await receipt();
        expect([i, busy.verdict]).toEqual([i, 'pass']);
        expect(Date.now() - startedAt).toBeLessThan(3_000);
      }
      expect(writes).toBeGreaterThan(0);
    } finally {
      running = false;
      await Promise.all(writers);
    }
  }, 60_000);

  test('live Postgres replay refuses a page, queued job, new job or source another writer holds instead of waiting on it, and runs once it is free', async () => {
    const [page] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (source_id, slug, source_path, type, title, compiled_truth, content_hash)
       VALUES ('default', 'notes/pg-busy', 'notes/pg-busy.md', 'note', 'Busy', 'busy', $1) RETURNING id`,
      [createHash('sha256').update('busy').digest('hex')],
    );
    const replay = () =>
      replayRevisionEffects(engine, {
        source_id: 'default',
        revision: 'rev-pg-500',
        paths: ['notes/pg-busy.md'],
        embedding_enabled: false,
        dry_run: false,
        caller: { principals: ['owner:pg-test'], role: 'owner', remote: false },
      });
    const job = `source_incarnation = (SELECT incarnation FROM sources WHERE id = 'default') AND slug = 'notes/pg-busy'`;
    const queueJob = (tx: BrainEngine) =>
      tx.executeRaw(`INSERT INTO page_projection_jobs (source_incarnation, slug, revision, reason)
        SELECT s.incarnation, p.slug, p.knowledge_revision, 'canonical_change' FROM pages p JOIN sources s ON s.id = p.source_id WHERE p.id = $1
        ON CONFLICT (source_incarnation, slug) DO UPDATE SET updated_at = now() RETURNING 1`, [page!.id]);
    const waiting = async () =>
      (await engine.executeRaw(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).length > 0;
    const holds: Array<(tx: BrainEngine) => Promise<unknown>> = [
      (tx) => tx.executeRaw(`SELECT 1 FROM pages WHERE id = $1 FOR UPDATE`, [page!.id]),
      (tx) => tx.executeRaw(`UPDATE page_projection_jobs SET updated_at = now() WHERE ${job} RETURNING 1`),
      async (tx) => {
        await engine.executeRaw(`DELETE FROM page_projection_jobs WHERE ${job}`);
        return queueJob(tx);
      },
      async (tx) => {
        await engine.executeRaw(`DELETE FROM page_projection_jobs WHERE ${job}`);
        return tx.executeRaw(`SELECT 1 FROM sources WHERE id = 'default' FOR UPDATE`);
      },
    ];
    for (const hold of holds) {
      const whileHeld = await engine.transaction(async (tx) => {
        expect(await hold(tx)).toHaveLength(1);
        let answered = false;
        const running = Promise.race([
          replay().finally(() => { answered = true; }),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000)),
        ]);
        while (!answered && !(await waiting())) await new Promise((resolve) => setTimeout(resolve, 5));
        await tx.executeRaw(`SET LOCAL lock_timeout = '40ms'`);
        await tx.executeRaw(`UPDATE sources SET purge_epoch = purge_epoch WHERE id = 'default'`);
        await queueJob(tx);
        return running;
      });
      expect([whileHeld?.refused, whileHeld?.refusal_reason, whileHeld?.executed_count]).toEqual([true, 'replay_target_changed_or_busy', 0]);
    }
    const afterwards = await replay();
    expect([afterwards.refused, afterwards.executed_count]).toEqual([false, 1]);
  });

  test('live Postgres concurrent MonotonicLease race, fenced crash recovery, and MinionQueue generation fencing', async () => {
    const leaseMgr = new MonotonicLease(engine);
    const key = 'pg-concurrent-lease';

    // Concurrent acquire race: exactly 1 of 4 contenders acquires epoch 1.
    const racers = await Promise.all([
      leaseMgr.acquire(key, 'racer-1', 30_000),
      leaseMgr.acquire(key, 'racer-2', 30_000),
      leaseMgr.acquire(key, 'racer-3', 30_000),
      leaseMgr.acquire(key, 'racer-4', 30_000),
    ]);
    const winners = racers.filter((r) => r.acquired);
    expect(winners).toHaveLength(1);
    const winner = winners[0]!;
    if (!winner.acquired) throw new Error('expected winner');
    expect(winner.handle.epoch).toBe(1n);

    // Confirm zero gbrain_cycle_locks pollution, then expire and take over -> epoch 2!
    expect(await engine.executeRaw(`SELECT id FROM gbrain_cycle_locks WHERE id = $1`, [key])).toEqual([]);
    await engine.executeRaw(
      `UPDATE op_checkpoints
       SET completed_keys = jsonb_set(completed_keys, '{0,ttl_expires_at}', to_jsonb((now() - interval '5 seconds')::text))
       WHERE op = 'work-lease-epoch' AND fingerprint = $1`,
      [key],
    );
    const successor = await leaseMgr.acquire(key, 'racer-successor', 30_000);
    expect(successor.acquired).toBe(true);
    if (!successor.acquired) throw new Error('expected successor');
    expect(successor.handle.epoch).toBe(2n);

    await expect(
      leaseMgr.withFencedTransaction(winner.handle, async () => {
        throw new Error('should not execute body');
      }),
    ).rejects.toBeInstanceOf(LeaseFencedError);

    // Crash recovery via JobEffectCheckpoint
    const ckpt = new JobEffectCheckpoint(engine);
    const ran: string[] = [];
    const faults = createFaultHarness({ mid_effect_batch: 1 });
    await expect(
      ckpt.runIdempotentEffect({
        checkpointKey: 'pg-ckpt:rev-pg-500',
        effectKey: 'eff-1',
        lease: successor.handle,
        faults,
        run: async () => { ran.push('eff-1'); },
      }),
    ).rejects.toBeInstanceOf(InjectedWorkFaultError);
    expect(ran).toEqual([]);

    await ckpt.runIdempotentEffect({
      checkpointKey: 'pg-ckpt:rev-pg-500',
      effectKey: 'eff-1',
      lease: successor.handle,
      run: async () => { ran.push('eff-1'); },
    });
    await ckpt.runIdempotentEffect({
      checkpointKey: 'pg-ckpt:rev-pg-500',
      effectKey: 'eff-1',
      lease: successor.handle,
      run: async () => { ran.push('eff-1-dup'); },
    });
    expect(ran).toEqual(['eff-1']);
    await leaseMgr.release(successor.handle);

    // Wall-clock mid-transaction lease expiry on real Postgres (clock_timestamp() advances inside tx).
    const shortPg = await leaseMgr.acquire('pg-mid-tx-expiry', 'pg-short', 120);
    expect(shortPg.acquired).toBe(true);
    if (!shortPg.acquired) throw new Error('expected short pg lease');
    await expect(
      leaseMgr.withFencedTransaction(shortPg.handle, async (tx) => {
        await tx.executeRaw(
          `INSERT INTO config (key, value) VALUES ('pg_mid_tx_expired_write', '"bad"'::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        );
        await tx.executeRaw(`SELECT pg_sleep(0.25)`);
      }),
    ).rejects.toBeInstanceOf(LeaseFencedError);
    const pgLeaked = await engine.executeRaw(`SELECT key FROM config WHERE key = 'pg_mid_tx_expired_write'`);
    expect(pgLeaked).toEqual([]);

    // MinionQueue claim_generation fencing on Postgres
    const queue = new MinionQueue(engine);
    const job = await queue.add('pg-fenced-job', {}, { queue: 'pg-fenced-q' });
    const claim = await queue.claim('tok-pg-1', 10_000, 'pg-fenced-q', ['pg-fenced-job']);
    expect(claim?.claim_generation).toBe(1);
    expect(await queue.completeJob(job.id, claim!.lock_token!, { ok: true }, 999)).toBeNull();
    const ok = await queue.completeJob(job.id, claim!.lock_token!, { ok: true }, 1);
    expect(ok?.status).toBe('completed');
  });
});
