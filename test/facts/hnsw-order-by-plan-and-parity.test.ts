/**
 * BAKE-280200 S1 PR 1 (GST-6946): Red-first HNSW EXPLAIN plan proof and
 * PGLite + Postgres recall/tie-break parity for all 6 live `ORDER BY ... <=>`
 * production sites:
 *   1. src/core/ai/decide/review-lane.ts       (requeueWithdrawnAnchorsNear)
 *   2. src/core/ai/decide/review-lane.ts       (withdrawAnchor)
 *   3. src/core/ai/decide/proposals-store.ts   (conflictNeighbours)
 *   4. src/core/engine-sql/facts-purge.ts      (listSimilarActiveFacts)
 *   5. src/core/facts/similar-active.ts        (similarActiveAfterForget)
 *   6. src/core/facts/cross-entity-duplicate.ts (findCrossEntityDuplicates)
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { readFactsEmbeddingDim } from '../../src/core/embedding-dim-check.ts';
import { requeueWithdrawnAnchorsNear, runReviewLane } from '../../src/core/ai/decide/review-lane.ts';
import { __setDecideTransportForTests, configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { withEnv } from '../helpers/with-env.ts';
import { conflictNeighbours } from '../../src/core/ai/decide/proposals-store.ts';
import { listSimilarActiveFacts } from '../../src/core/engine-sql/facts-purge.ts';
import { similarActiveAfterForget } from '../../src/core/facts/similar-active.ts';
import { findCrossEntityDuplicates } from '../../src/core/facts/cross-entity-duplicate.ts';
import { factFingerprintsLateralSql, isWithdrawnFactSql, notWithdrawnFactSql } from '../../src/core/facts/withdrawal-join-sql.ts';
import { withdrawalCoversFactSql } from '../../src/core/access/member-facts.ts';
import { AUDIT_ROW_SOURCES } from '../../src/core/facts/audit-sources.ts';
import { CONFLICT_MIN_COSINE } from '../../src/core/ai/decide/conflict.ts';
import { testBackends } from '../helpers/test-backends.ts';

const SOURCE_PARITY = 'hnsw-parity-example';
const SOURCE_PLAN = 'hnsw-plan-probe';
const MODEL = 'test:hnsw-1536';

function unitVecAtAngle(dims: number, cosTarget: number, axisA = 0, axisB = 1): string {
  const arr = new Array<number>(dims).fill(0);
  const clamped = Math.max(-1, Math.min(1, cosTarget));
  arr[axisA] = clamped;
  arr[axisB] = Math.sqrt(Math.max(0, 1 - clamped * clamped));
  return '[' + arr.join(',') + ']';
}

function makeClusteredGenerator(dims: number, clusters: number) {
  let seed = 1337;
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0xffffffff; };
  const randn = () => Math.sqrt(-2 * Math.log(Math.max(1e-7, rand()))) * Math.cos(2 * Math.PI * rand());
  const norm = (v: Float32Array) => {
    let s = 0;
    for (let i = 0; i < v.length; i++) s += v[i]! * v[i]!;
    const inv = 1 / Math.sqrt(s || 1);
    for (let i = 0; i < v.length; i++) v[i] = v[i]! * inv;
    return v;
  };
  const centers: Float32Array[] = [];
  for (let k = 0; k < clusters; k++) {
    const v = new Float32Array(dims);
    for (let i = 0; i < dims; i++) v[i] = randn();
    centers.push(norm(v));
  }
  const vecStr = (v: Float32Array) => '[' + Array.from(v, x => x.toFixed(4)).join(',') + ']';
  const sample = (cluster: number, sigma: number) => {
    const c = centers[cluster]!;
    const v = new Float32Array(dims);
    for (let i = 0; i < dims; i++) v[i] = c[i]! + sigma * randn();
    return vecStr(norm(v));
  };
  return { centers, vecStr, sample };
}

interface CapturedSql { sql: string; params: unknown[] }

async function captureExecuteRaw<T>(
  engine: BrainEngine,
  match: (sql: string) => boolean,
  fn: () => Promise<T>,
): Promise<{ result: T; captured: CapturedSql[] }> {
  const captured: CapturedSql[] = [];
  const orig = engine.executeRaw;
  engine.executeRaw = async function<R>(this: BrainEngine, sql: string, params?: unknown[], opts?: Parameters<BrainEngine['executeRaw']>[2]) {
    if (match(sql)) captured.push({ sql, params: params ? [...params] : [] });
    return orig.call(this, sql, params, opts) as Promise<R[]>;
  };
  try {
    const result = await fn();
    return { result, captured };
  } finally {
    engine.executeRaw = orig;
  }
}

for (const backend of testBackends()) describe(`[${backend}] HNSW ORDER BY plan & parity for all 6 sites`, () => {
  let engine: BrainEngine;
  let dims = 1536;
  let embCast = '::halfvec';

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('../e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    const info = await readFactsEmbeddingDim(engine);
    dims = info.dims ?? 1536;
    const [colType] = await engine.executeRaw<{ typname: string }>(
      `SELECT t.typname FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
       WHERE a.attrelid = to_regclass('facts') AND a.attname = 'embedding' AND NOT a.attisdropped`,
    );
    embCast = colType?.typname === 'halfvec' ? '::halfvec' : '::vector';

    for (const src of [SOURCE_PARITY, SOURCE_PLAN]) {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [src]);
    }
  }, 120_000);

  afterAll(async () => {
    __setDecideTransportForTests(null);
    resetGateway();
    if (!engine) return;
    await engine.executeRaw('DELETE FROM decide_review_queue WHERE source_id = ANY($1::text[])', [[SOURCE_PARITY, SOURCE_PLAN]]);
    await engine.executeRaw('DELETE FROM fact_withdrawals WHERE source_id = ANY($1::text[])', [[SOURCE_PARITY, SOURCE_PLAN]]);
    await engine.executeRaw('DELETE FROM facts WHERE source_id = ANY($1::text[])', [[SOURCE_PARITY, SOURCE_PLAN]]);
    await engine.executeRaw('DELETE FROM pages WHERE source_id = ANY($1::text[])', [[SOURCE_PARITY, SOURCE_PLAN]]);
    if (backend === 'postgres') {
      const { teardownDB } = await import('../e2e/helpers.ts');
      await teardownDB();
    } else {
      await engine.disconnect();
    }
  });

  test('Sites 1-5: recall, filters, band bounds, and ASC id tie-break parity on live production callers', async () => {
    await engine.executeRaw('DELETE FROM decide_review_queue WHERE source_id = $1', [SOURCE_PARITY]);
    await engine.executeRaw('DELETE FROM fact_withdrawals WHERE source_id = $1', [SOURCE_PARITY]);
    await engine.executeRaw('DELETE FROM facts WHERE source_id = $1', [SOURCE_PARITY]);
    await engine.executeRaw('DELETE FROM pages WHERE source_id = $1', [SOURCE_PARITY]);

    // Private page for excludePrivate check on Sites 4 & 5
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, title, type, compiled_truth, frontmatter)
       VALUES ($1, 'private/secret-example', 'Secret Example', 'note', 'Private note', '{"visibility":"private"}'::jsonb)`,
      [SOURCE_PARITY],
    );

    const vAnchor = unitVecAtAngle(dims, 1.0);
    const vAboveMax = unitVecAtAngle(dims, 0.99);
    const vClose = unitVecAtAngle(dims, 0.95);
    const vTie = unitVecAtAngle(dims, 0.90);
    const vFarInBand = unitVecAtAngle(dims, 0.84);
    const vBelowMin = unitVecAtAngle(dims, 0.70);

    const insertFact = async (opts: {
      entity: string | null;
      fact: string;
      vis?: 'world' | 'private';
      source?: string;
      slug?: string | null;
      vec: string;
      staleHash?: boolean;
      expired?: boolean;
    }): Promise<number> => {
      const [row] = await engine.executeRaw<{ id: number | string }>(
        `INSERT INTO facts (source_id, entity_slug, fact, visibility, source, source_markdown_slug, embedding, embedding_model, embedded_text_hash, expired_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7${embCast}, $8, $9, ${opts.expired ? 'now()' : 'NULL'})
         RETURNING id`,
        [
          SOURCE_PARITY,
          opts.entity,
          opts.fact,
          opts.vis ?? 'world',
          opts.source ?? 'cli:remember',
          opts.slug ?? null,
          opts.vec,
          MODEL,
          opts.staleHash ? 'stale-hash-mismatch' : null,
        ],
      );
      if (!opts.staleHash) {
        await engine.executeRaw('UPDATE facts SET embedded_text_hash = md5(fact) WHERE id = $1', [row!.id]);
      }
      return Number(row!.id);
    };

    const anchorId = await insertFact({ entity: 'people/alice-example', fact: 'Alice prefers morning standups.', vec: vAnchor });

    // --- Site 1: requeueWithdrawnAnchorsNear ---
    // Non-withdrawn expired fact (closer than all withdrawn facts: must be excluded)
    await insertFact({ entity: 'people/alice-example', fact: 'Alice expired non-withdrawn claim.', vec: vAboveMax, expired: true });
    // Two withdrawn facts tied at cos 0.95 (one v1 hash, one v2 hash -> both inside LIMIT 2, ordered by id ASC)
    const w1Id = await insertFact({ entity: 'people/alice-example', fact: 'Alice likes early meetings v1.', vec: vClose, expired: true });
    const w2aId = await insertFact({ entity: 'people/alice-example', fact: 'Alice schedules dawn syncs first.', vec: vClose, expired: true });
    // Farther withdrawn fact at cos 0.90 (outside LIMIT 2)
    const w2bId = await insertFact({ entity: 'people/alice-example', fact: 'Alice schedules dawn syncs second.', vec: vTie, expired: true });
    // Below threshold withdrawn (cos 0.70, must be excluded)
    await insertFact({ entity: 'people/alice-example', fact: 'Alice below threshold withdrawn.', vec: vBelowMin, expired: true });

    await engine.executeRaw(
      `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES
        ($1, 'world', 'people/alice-example', gbrain_fact_fingerprint_v1('Alice likes early meetings v1.')),
        ($1, 'world', '*', gbrain_fact_fingerprint('Alice schedules dawn syncs first.')),
        ($1, 'world', 'people/alice-example', gbrain_fact_fingerprint('Alice schedules dawn syncs second.')),
        ($1, 'world', '*', gbrain_fact_fingerprint('Alice below threshold withdrawn.'))`,
      [SOURCE_PARITY],
    );

    const { result: requeued, captured: site1Caps } = await captureExecuteRaw(
      engine,
      sql => sql.includes('c.expired_at IS NOT NULL'),
      () => requeueWithdrawnAnchorsNear(engine, SOURCE_PARITY, anchorId),
    );
    expect(requeued).toBe(2);
    expect(site1Caps.length).toBe(1);
    const site1Order = await engine.executeRaw<{ id: number | string }>(site1Caps[0]!.sql, site1Caps[0]!.params);
    expect(site1Order.map(r => Number(r.id))).toEqual([w1Id, w2aId]);
    const queuedRows = await engine.executeRaw<{ a_ref: string }>(
      `SELECT a_ref FROM decide_review_queue WHERE source_id = $1 AND kind = 'withdraw' ORDER BY a_ref::bigint`,
      [SOURCE_PARITY],
    );
    expect(queuedRows.map(r => Number(r.a_ref))).toEqual([w1Id, w2aId]);
    expect(queuedRows.map(r => Number(r.a_ref))).not.toContain(w2bId);

    // --- Sites 3, 4, 5: conflictNeighbours, listSimilarActiveFacts, similarActiveAfterForget ---
    const aboveMaxId = await insertFact({ entity: 'people/alice-example', fact: 'Alice strongly prefers morning standups.', vec: vAboveMax });
    // Stale hash fact (excluded by conflictNeighbours, included by similar-active)
    await insertFact({ entity: 'people/alice-example', fact: 'Alice stale embedded claim.', vec: vClose, staleHash: true });
    // Audit row (excluded by conflictNeighbours)
    await insertFact({ entity: 'people/alice-example', fact: 'Alice audit log entry.', source: AUDIT_ROW_SOURCES[0]!, vec: vClose });
    // Exact cosine tie (cos 0.90) -> must tie-break by id ASC
    const tieAId = await insertFact({ entity: 'people/alice-example', fact: 'Alice enjoys morning huddles A.', vec: vTie });
    const tieBId = await insertFact({ entity: 'people/alice-example', fact: 'Alice enjoys morning huddles B.', vec: vTie });
    const farInBandId = await insertFact({ entity: 'people/alice-example', fact: 'Alice meets before noon.', vec: vFarInBand });
    // Private-page provenance fact (world visibility, excluded when excludePrivate=true on Sites 4 & 5)
    const privPageFactId = await insertFact({
      entity: 'people/alice-example',
      fact: 'Alice private-page derived standup preference.',
      slug: 'private/secret-example',
      vec: vClose,
    });
    // Below CONFLICT_MIN_COSINE (cos 0.70 -> excluded)
    await insertFact({ entity: 'people/alice-example', fact: 'Alice unrelated evening dinner.', vec: vBelowMin });

    // Site 3: unbounded band [0.80, null)
    const unbounded = await conflictNeighbours(engine, anchorId, SOURCE_PARITY, { min: 0.80, max: null });
    expect(unbounded.map(r => r.id)).toEqual([aboveMaxId, tieAId, tieBId, farInBandId]);

    // Site 3: bounded band [0.80, 0.96) excludes aboveMaxId BEFORE LIMIT so tieA, tieB, farInBand still appear
    const bounded = await conflictNeighbours(engine, anchorId, SOURCE_PARITY, { min: 0.80, max: 0.96 });
    expect(bounded.map(r => r.id)).toEqual([tieAId, tieBId, farInBandId]);

    // Sites 4 & 5: exact parity between listSimilarActiveFacts and similarActiveAfterForget (excludePrivate=true hides privPageFactId)
    const rawRead = <T>(sql: string, params?: unknown[]) => engine.executeRaw<T>(sql, params);
    const purgeSim = await listSimilarActiveFacts(rawRead, {
      sourceId: SOURCE_PARITY, factId: anchorId, remote: true, excludePrivate: true, minCosine: CONFLICT_MIN_COSINE, limit: 5,
    });
    const afterForget = await similarActiveAfterForget(engine, {
      sourceId: SOURCE_PARITY, factId: anchorId, remote: true, committed: true, semanticReview: false, excludePrivate: true,
    });
    expect(purgeSim.rows.map(r => Number(r.id))).not.toContain(privPageFactId);
    expect(afterForget.candidates.map(c => Number(c.fact_id))).toEqual(purgeSim.rows.map(r => Number(r.id)));
    // Exact tie order: tieAId precedes tieBId
    const ids45 = purgeSim.rows.map(r => Number(r.id));
    expect(ids45.indexOf(tieAId)).toBeGreaterThan(-1);
    expect(ids45.indexOf(tieAId)).toBeLessThan(ids45.indexOf(tieBId));

    // Sites 4 & 5 on NULL entity_slug (IS NOT DISTINCT FROM)
    const nullAnchorId = await insertFact({ entity: null, fact: 'Unlinked morning preference anchor.', vec: vAnchor });
    const nullTie1 = await insertFact({ entity: null, fact: 'Unlinked morning preference copy 1.', vec: vTie });
    const nullTie2 = await insertFact({ entity: null, fact: 'Unlinked morning preference copy 2.', vec: vTie });
    const nullSim4 = await listSimilarActiveFacts(rawRead, {
      sourceId: SOURCE_PARITY, factId: nullAnchorId, remote: false, excludePrivate: false, minCosine: CONFLICT_MIN_COSINE, limit: 5,
    });
    const nullSim5 = await similarActiveAfterForget(engine, {
      sourceId: SOURCE_PARITY, factId: nullAnchorId, remote: false, committed: true, semanticReview: false, excludePrivate: false,
    });
    expect(nullSim4.rows.map(r => Number(r.id))).toEqual([nullTie1, nullTie2]);
    expect(nullSim5.candidates.map(c => Number(c.fact_id))).toEqual([nullTie1, nullTie2]);

    // --- Site 2: withdrawAnchor via runReviewLane ---
    // Clear queue and enqueue ONLY w1Id; add an active identical-fingerprint copy (must be excluded by withdrawAnchor)
    await engine.executeRaw('DELETE FROM decide_review_queue WHERE source_id = $1', [SOURCE_PARITY]);
    await engine.executeRaw(
      `INSERT INTO decide_review_queue (kind, source_id, a_ref, b_ref, next_attempt_at) VALUES ('withdraw', $1, $2, '', now() - interval '1 minute')`,
      [SOURCE_PARITY, String(w1Id)],
    );
    const { captured: withdrawCaptured } = await captureExecuteRaw(
      engine,
      sql => sql.includes('gbrain_fact_fingerprint(c.fact) <> gbrain_fact_fingerprint(n.fact)'),
      async () => {
        await engine.setConfig('decide.provider', 'typesafe:jev-1.13.0');
        await engine.setConfig('decide.slots.conflict.mode', 'shadow');
        await engine.setConfig('decide.slots.conflict.review_withdraw', 'true');
        await engine.setConfig('decide.egress.typesafe.facts', 'allow');
        configureGateway({ env: { TYPESAFE_API_KEY: 'sk-test-typesafe' } });
        __setDecideTransportForTests(async () => new Response(JSON.stringify({ model: 'jev-1.13.0', answers: {}, usage: { input_tokens: 1, output_tokens: 1 } })));
        await withEnv({ TYPESAFE_API_KEY: 'sk-test-typesafe' }, async () => {
          try { await runReviewLane(engine, { sourceId: SOURCE_PARITY, kind: 'withdraw' }); } catch { /* stubbed transport */ }
        });
      },
    );
    expect(withdrawCaptured.length).toBeGreaterThanOrEqual(1);
    const wRows = await engine.executeRaw<{ id: number | string }>(withdrawCaptured[0]!.sql, withdrawCaptured[0]!.params);
    const wIds = wRows.map(r => Number(r.id));
    // Must order ties by id ASC and never include w1Id itself
    expect(wIds).not.toContain(w1Id);
    expect(wIds.indexOf(tieAId)).toBeGreaterThan(-1);
    expect(wIds.indexOf(tieAId)).toBeLessThan(wIds.indexOf(tieBId));
  }, 60_000);

  test('Site 6: findCrossEntityDuplicates preserves DESC id tie-break, hash_current, privacy, withdrawals, and slugPrefixes', async () => {
    await engine.executeRaw('DELETE FROM fact_withdrawals WHERE source_id = $1', [SOURCE_PARITY]);
    await engine.executeRaw('DELETE FROM facts WHERE source_id = $1', [SOURCE_PARITY]);

    const v0 = unitVecAtAngle(dims, 1.0);
    const vNear = unitVecAtAngle(dims, 0.94);
    const savedFact = 'Always write concise status reports.';
    const nearFact = 'Always draft brief status reports.';
    const staleFact = 'Always compose brief status reports stale.';
    const withdrawnFact = 'Always produce brief status reports withdrawn.';

    const insertRow = async (entity: string, fact: string, vec: string, vis: 'world' | 'private' = 'world', stale = false) => {
      const [row] = await engine.executeRaw<{ id: number | string }>(
        `INSERT INTO facts (source_id, entity_slug, fact, visibility, source, trust_tier, embedding, embedding_model, embedded_text_hash)
         VALUES ($1, $2, $3, $4, 'remember', 'user_confirmed', $5${embCast}, $6, $7)
         RETURNING id`,
        [SOURCE_PARITY, entity, fact, vis, vec, MODEL, stale ? 'stale-md5' : 'pending'],
      );
      if (!stale) await engine.executeRaw('UPDATE facts SET embedded_text_hash = md5(fact) WHERE id = $1', [row!.id]);
      return Number(row!.id);
    };

    const savedId = await insertRow('projects/saved', savedFact, v0);
    // Closer out-of-prefix & withdrawn & private & stale rows (must NOT shadow allowed matches)
    await insertRow('people/outside', nearFact, v0);
    await insertRow('projects/withdrawn', withdrawnFact, v0);
    await insertRow('projects/private', nearFact, v0, 'private');
    await insertRow('projects/stale', staleFact, v0, 'world', true);
    // Two tied allowed rows at cos 0.94: older id inserted first, newer id inserted second -> DESC id puts newer first!
    const olderId = await insertRow('projects/older', nearFact, vNear);
    const newerId = await insertRow('projects/newer', nearFact, vNear);

    await engine.executeRaw(
      `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
       VALUES ($1, 'world', '*', gbrain_fact_fingerprint($2))`,
      [SOURCE_PARITY, withdrawnFact],
    );

    const matches = await findCrossEntityDuplicates(engine, {
      sourceId: SOURCE_PARITY,
      savedId,
      fact: savedFact,
      entitySlug: 'projects/saved',
      visibility: 'world',
      remote: true,
      slugPrefixes: ['projects'],
    });
    expect(matches.map(m => [m.match, m.id, m.entitySlug])).toEqual([
      ['near_duplicate', newerId, 'projects/newer'],
      ['near_duplicate', olderId, 'projects/older'],
    ]);
  }, 60_000);

  if (backend === 'postgres') {
    test('red-first Postgres EXPLAIN (ANALYZE, BUFFERS): pre-fix SQL defeats HNSW, fixed live SQL unlocks HNSW on all 6 sites with exact recall parity', async () => {
      await engine.executeRaw('DELETE FROM decide_review_queue WHERE source_id = $1', [SOURCE_PLAN]);
      await engine.executeRaw('DELETE FROM fact_withdrawals WHERE source_id = $1', [SOURCE_PLAN]);
      await engine.executeRaw('DELETE FROM facts WHERE source_id = $1', [SOURCE_PLAN]);

      const gen = makeClusteredGenerator(dims, 25);
      // Seed 1,500 clustered active facts on SOURCE_PLAN (1,000 on 'people/mega-example', 500 across other entities)
      // plus 10 expired withdrawn facts on 'people/mega-example' for Site 1.
      const BATCH = 250;
      for (let start = 0; start < 1500; start += BATCH) {
        const vals: string[] = [];
        const params: unknown[] = [];
        let p = 1;
        for (let i = start; i < start + BATCH; i++) {
          const cluster = i % 25;
          const sigma = (i < 50 || (i >= 1000 && i < 1050)) ? 0.004 : 0.08;
          const entity = i < 1000 ? 'people/mega-example' : `projects/entity-${i % 40}`;
          const factText = `Clustered probe fact ${i} topic ${cluster}.`;
          const emb = gen.sample(cluster, sigma);
          vals.push(`($${p++}, $${p++}, $${p++}, 'world', 'remember', 'user_confirmed', $${p++}${embCast}, $${p++}, md5($${p - 3}))`);
          params.push(SOURCE_PLAN, entity, factText, emb, MODEL);
        }
        await engine.executeRaw(
          `INSERT INTO facts (source_id, entity_slug, fact, visibility, source, trust_tier, embedding, embedding_model, embedded_text_hash) VALUES ${vals.join(',')}`,
          params,
        );
      }

      // 10 expired withdrawn facts in cluster 0 on 'people/mega-example'
      for (let i = 0; i < 10; i++) {
        const txt = `Clustered withdrawn probe fact ${i}.`;
        await engine.executeRaw(
          `INSERT INTO facts (source_id, entity_slug, fact, visibility, source, trust_tier, embedding, embedding_model, embedded_text_hash, expired_at)
           VALUES ($1, 'people/mega-example', $2, 'world', 'remember', 'user_confirmed', $3${embCast}, $4, md5($2), now())`,
          [SOURCE_PLAN, txt, gen.sample(0, 0.005), MODEL],
        );
      }
      await engine.executeRaw('ANALYZE facts');

      // Seed matching withdrawals + 150 UNANALYZED noise withdrawals (guards #11350 regression)
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
         SELECT $1, 'world', 'people/mega-example', gbrain_fact_fingerprint(fact)
           FROM facts WHERE source_id = $1 AND expired_at IS NOT NULL LIMIT 5
         ON CONFLICT DO NOTHING`,
        [SOURCE_PLAN],
      );
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
         SELECT $1, 'world', 'projects/noise-' || g, md5('noise-' || g)
           FROM generate_series(1, 150) g
         ON CONFLICT DO NOTHING`,
        [SOURCE_PLAN],
      );

      const [anchorRow] = await engine.executeRaw<{ id: number | string; embedding: string; fact: string }>(
        `SELECT id, embedding::text AS embedding, fact FROM facts
         WHERE source_id = $1 AND entity_slug = 'people/mega-example' AND expired_at IS NULL
         ORDER BY id LIMIT 1`,
        [SOURCE_PLAN],
      );
      const anchorId = Number(anchorRow!.id);
      const [withdrawnAnchorRow] = await engine.executeRaw<{ id: number | string }>(
        `SELECT id FROM facts WHERE source_id = $1 AND entity_slug = 'people/mega-example' AND expired_at IS NOT NULL ORDER BY id LIMIT 1`,
        [SOURCE_PLAN],
      );
      const withdrawnAnchorId = Number(withdrawnAnchorRow!.id);

      const explainPlan = async (sql: string, params: unknown[], preSql: string[] = []): Promise<string> => {
        let out = '';
        await engine.transaction(async tx => {
          await tx.executeRaw('SAVEPOINT explain_sp');
          try {
            for (const s of preSql) await tx.executeRaw(s);
            const rows = await tx.executeRaw<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, params);
            out = rows.map(r => r['QUERY PLAN']).join('\n');
          } finally {
            await tx.executeRaw('ROLLBACK TO SAVEPOINT explain_sp');
          }
        });
        return out;
      };

      // Capture live SQL from all 6 production functions directly (never hand-copied)
      const cap1 = await captureExecuteRaw(engine, s => s.includes('c.expired_at IS NOT NULL'), () =>
        requeueWithdrawnAnchorsNear(engine, SOURCE_PLAN, anchorId));
      expect(cap1.captured.length).toBe(1);

      await engine.executeRaw('DELETE FROM decide_review_queue WHERE source_id = $1', [SOURCE_PLAN]);
      await engine.executeRaw(
        `INSERT INTO decide_review_queue (kind, source_id, a_ref, b_ref, next_attempt_at) VALUES ('withdraw', $1, $2, '', now() - interval '1 minute')`,
        [SOURCE_PLAN, String(withdrawnAnchorId)],
      );
      const cap2 = await captureExecuteRaw(engine, s => s.includes('gbrain_fact_fingerprint(c.fact) <> gbrain_fact_fingerprint(n.fact)'), async () => {
        await engine.setConfig('decide.provider', 'typesafe:jev-1.13.0');
        await engine.setConfig('decide.slots.conflict.mode', 'shadow');
        await engine.setConfig('decide.slots.conflict.review_withdraw', 'true');
        await engine.setConfig('decide.egress.typesafe.facts', 'allow');
        configureGateway({ env: { TYPESAFE_API_KEY: 'sk-test-typesafe' } });
        __setDecideTransportForTests(async () => new Response(JSON.stringify({ model: 'jev-1.13.0', answers: {}, usage: { input_tokens: 1, output_tokens: 1 } })));
        await withEnv({ TYPESAFE_API_KEY: 'sk-test-typesafe' }, async () => {
          try { await runReviewLane(engine, { sourceId: SOURCE_PLAN, kind: 'withdraw' }); } catch { /* stubbed transport */ }
        });
      });
      expect(cap2.captured.length).toBeGreaterThanOrEqual(1);

      const cap3 = await captureExecuteRaw(engine, s => s.includes('c.embedded_text_hash = md5(c.fact)'), () =>
        conflictNeighbours(engine, anchorId, SOURCE_PLAN, { min: 0.80, max: null }));
      expect(cap3.captured.length).toBe(1);

      const cap4Calls: CapturedSql[] = [];
      const rawCap4 = async <T>(sql: string, params?: unknown[]) => {
        if (sql.includes('<=>')) cap4Calls.push({ sql, params: params ? [...params] : [] });
        return engine.executeRaw<T>(sql, params);
      };
      await listSimilarActiveFacts(rawCap4, {
        sourceId: SOURCE_PLAN, factId: anchorId, remote: false, excludePrivate: false, minCosine: CONFLICT_MIN_COSINE, limit: 5,
      });
      expect(cap4Calls.length).toBe(1);

      const cap5 = await captureExecuteRaw(engine, s => s.includes('<=>'), () =>
        similarActiveAfterForget(engine, { sourceId: SOURCE_PLAN, factId: anchorId, remote: false, committed: true, semanticReview: false }));
      expect(cap5.captured.length).toBe(1);

      const cap6Local = await captureExecuteRaw(engine, s => s.includes('f.embedding <=>') && s.includes('withdrawal_covers_survivor'), () =>
        findCrossEntityDuplicates(engine, {
          sourceId: SOURCE_PLAN, savedId: anchorId, fact: anchorRow!.fact,
          entitySlug: 'people/mega-example', visibility: 'world', remote: false,
        }));
      expect(cap6Local.captured.length).toBe(1);

      const cap6Remote = await captureExecuteRaw(engine, s => s.includes('f.embedding <=>') && s.includes('withdrawal_covers_survivor'), () =>
        findCrossEntityDuplicates(engine, {
          sourceId: SOURCE_PLAN, savedId: anchorId, fact: anchorRow!.fact,
          entitySlug: 'people/mega-example', visibility: 'world', remote: true,
        }));
      expect(cap6Remote.captured.length).toBe(1);

      // --- RED-FIRST PROOF: pre-fix HNSW-defeating SQL CANNOT use HNSW even under enable_sort = off ---
      const preFixSite2 = `SELECT c.id, c.fact, c.visibility, md5(c.fact) AS text_hash
        FROM facts n JOIN facts c
          ON c.source_id = n.source_id AND c.entity_slug IS NOT DISTINCT FROM n.entity_slug AND c.visibility = n.visibility AND c.id <> n.id
        WHERE n.id = $1 AND n.source_id = $2
          AND c.expired_at IS NULL AND (c.valid_until IS NULL OR c.valid_until > now())
          AND c.embedding IS NOT NULL AND c.embedding_model = n.embedding_model
          AND gbrain_fact_fingerprint(c.fact) <> gbrain_fact_fingerprint(n.fact)
          AND (1 - (c.embedding <=> n.embedding)) >= $3
        ORDER BY c.embedding <=> n.embedding, c.id LIMIT $4`;
      expect(await explainPlan(preFixSite2, [withdrawnAnchorId, SOURCE_PLAN, 0.80, 5], ['SET LOCAL enable_sort = off']))
        .not.toContain('idx_facts_embedding_hnsw');

      const preFixSite3 = `SELECT c.id, (1 - (c.embedding <=> n.embedding))::float8 AS similarity
        FROM facts n JOIN facts c
          ON c.source_id = n.source_id AND c.entity_slug = n.entity_slug AND c.visibility = n.visibility AND c.id <> n.id
        WHERE n.id = $1 AND n.source_id = $3
          AND c.expired_at IS NULL AND (c.valid_until IS NULL OR c.valid_until > now())
          AND c.embedding IS NOT NULL AND c.embedding_model = n.embedding_model AND c.embedded_text_hash = md5(c.fact)
          AND c.source <> ALL($2::text[])
          AND (1 - (c.embedding <=> n.embedding))::float8 >= $5::float8
          AND ($6::float8 IS NULL OR (1 - (c.embedding <=> n.embedding))::float8 < $6::float8)
        ORDER BY c.embedding <=> n.embedding, c.id LIMIT $4`;
      expect(await explainPlan(preFixSite3, [anchorId, [...AUDIT_ROW_SOURCES], SOURCE_PLAN, 5, 0.80, null], ['SET LOCAL enable_sort = off']))
        .not.toContain('idx_facts_embedding_hnsw');

      const preFixSite45 = `SELECT c.id, (1 - (c.embedding <=> n.embedding))::float8 AS similarity
        FROM facts n JOIN facts c
          ON c.source_id = n.source_id AND c.entity_slug IS NOT DISTINCT FROM n.entity_slug AND c.visibility = n.visibility AND c.id <> n.id
        WHERE n.id = $1 AND n.source_id = $2
          AND c.expired_at IS NULL AND (c.valid_until IS NULL OR c.valid_until > now())
          AND c.embedding IS NOT NULL AND c.embedding_model = n.embedding_model
          AND ($3::boolean = false OR c.visibility = 'world')
          AND (1 - (c.embedding <=> n.embedding)) >= $4
        ORDER BY c.embedding <=> n.embedding, c.id LIMIT $5`;
      expect(await explainPlan(preFixSite45, [anchorId, SOURCE_PLAN, false, 0.80, 5], ['SET LOCAL enable_sort = off']))
        .not.toContain('idx_facts_embedding_hnsw');

      const preFixSite6 = `SELECT f.id, f.entity_slug, f.fact
        FROM facts f ${factFingerprintsLateralSql()}
        WHERE f.source_id = $1 AND f.id != $2 AND f.entity_slug IS DISTINCT FROM $3
          AND f.expired_at IS NULL AND f.superseded_by IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())
          AND f.embedding IS NOT NULL AND f.embedding_model = $4 AND f.embedded_text_hash = md5(f.fact)
          AND vector_dims(f.embedding) = $5 AND (f.embedding <=> $7::vector) <= 0.09
          AND f.source != ALL($6::text[])
          AND ${notWithdrawnFactSql({ subjectSql: withdrawalCoversFactSql('w', 'f'), sourceIdExpr: '$1', fpExpr: 'fp.fp', fpV1Expr: 'fp.fp_v1' })}
        ORDER BY 1 - (f.embedding <=> $7::vector) DESC, f.id DESC LIMIT 20`;
      expect(await explainPlan(
        preFixSite6,
        [SOURCE_PLAN, anchorId, 'people/mega-example', MODEL, dims, [...AUDIT_ROW_SOURCES], anchorRow!.embedding],
        ['SET LOCAL enable_sort = off'],
      )).not.toContain('idx_facts_embedding_hnsw');

      // --- GREEN PROOF: live production SQL uses Index Scan using idx_facts_embedding_hnsw ---
      // Sites 2, 3, 4, 5: HNSW-eligible (verify with enable_sort = off so planner picks HNSW even at small N=1500)
      for (const [label, cap] of [
        ['Site 2 (withdrawAnchor)', cap2.captured[0]!],
        ['Site 3 (conflictNeighbours)', cap3.captured[0]!],
        ['Site 4 (listSimilarActiveFacts)', cap4Calls[0]!],
        ['Site 5 (similarActiveAfterForget)', cap5.captured[0]!],
      ] as const) {
        const plan = await explainPlan(cap.sql, cap.params, ['SET LOCAL enable_sort = off']);
        expect(plan, `${label} must use idx_facts_embedding_hnsw`).toContain('Index Scan using idx_facts_embedding_hnsw');
      }

      // Site 6 (findCrossEntityDuplicates): uses idx_facts_embedding_hnsw NATURALLY on default planner (NO enable_sort=off!)
      for (const [label, cap] of [
        ['Site 6 local (findCrossEntityDuplicates)', cap6Local.captured[0]!],
        ['Site 6 remote (findCrossEntityDuplicates)', cap6Remote.captured[0]!],
      ] as const) {
        const plan = await explainPlan(cap.sql, cap.params);
        expect(plan, `${label} must use idx_facts_embedding_hnsw on default planner`).toContain('Index Scan using idx_facts_embedding_hnsw');
      }

      // Site 1 (requeueWithdrawnAnchorsNear): live schema's idx_facts_embedding_hnsw is partial (expired_at IS NULL),
      // so verify HNSW eligibility inside a rolled-back transaction with a non-partial HNSW index:
      // pre-fix SQL still cannot use it, while live production SQL DOES use Index Scan on the HNSW index.
      const preFixSite1 = `SELECT c.id FROM facts n JOIN facts c
        ON c.source_id = n.source_id AND c.entity_slug = n.entity_slug AND c.visibility = n.visibility AND c.id <> n.id
        ${factFingerprintsLateralSql('c', 'fp')}
        WHERE n.id = $1 AND n.source_id = $2 AND c.expired_at IS NOT NULL
          AND c.embedding IS NOT NULL AND n.embedding IS NOT NULL AND c.embedding_model = n.embedding_model
          AND (1 - (c.embedding <=> n.embedding)) >= $3
          AND ${isWithdrawnFactSql({ factAlias: 'c', subjectSql: "(w.subject = '*' OR w.subject = c.entity_slug)", fpExpr: 'fp.fp', fpV1Expr: 'fp.fp_v1' })}
        ORDER BY c.embedding <=> n.embedding, c.id LIMIT 2`;
      await engine.transaction(async tx => {
        await tx.executeRaw('SAVEPOINT site1_hnsw');
        try {
          await tx.executeRaw(`CREATE INDEX idx_facts_emb_all_hnsw_probe ON facts USING hnsw (embedding ${embCast === '::halfvec' ? 'halfvec_cosine_ops' : 'vector_cosine_ops'}) WHERE embedding IS NOT NULL`);
          await tx.executeRaw('SET LOCAL enable_sort = off');
          const beforePlan = (await tx.executeRaw<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, BUFFERS) ${preFixSite1}`, [anchorId, SOURCE_PLAN, CONFLICT_MIN_COSINE]))
            .map(r => r['QUERY PLAN']).join('\n');
          expect(beforePlan).not.toContain('idx_facts_emb_all_hnsw_probe');

          const afterPlan = (await tx.executeRaw<{ 'QUERY PLAN': string }>(`EXPLAIN (ANALYZE, BUFFERS) ${cap1.captured[0]!.sql}`, cap1.captured[0]!.params))
            .map(r => r['QUERY PLAN']).join('\n');
          expect(afterPlan).toContain('Index Scan using idx_facts_emb_all_hnsw_probe');
        } finally {
          await tx.executeRaw('ROLLBACK TO SAVEPOINT site1_hnsw');
        }
      });

      // Verify HNSW recall parity vs exact brute-force scan on clustered neighbours (Site 5 & Site 6)
      for (const [label, cap] of [
        ['Site 5', cap5.captured[0]!],
        ['Site 6 local', cap6Local.captured[0]!],
      ] as const) {
        let hnswIds: number[] = [];
        let exactIds: number[] = [];
        await engine.transaction(async tx => {
          await tx.executeRaw('SAVEPOINT recall_sp');
          try {
            await tx.executeRaw('SET LOCAL enable_sort = off');
            const hRows = await tx.executeRaw<{ id: number | string }>(cap.sql, cap.params);
            hnswIds = hRows.map(r => Number(r.id));
            await tx.executeRaw('ROLLBACK TO SAVEPOINT recall_sp');
            await tx.executeRaw('SAVEPOINT recall_sp2');
            await tx.executeRaw('SET LOCAL enable_indexscan = off');
            await tx.executeRaw('SET LOCAL enable_bitmapscan = off');
            const eRows = await tx.executeRaw<{ id: number | string }>(cap.sql, cap.params);
            exactIds = eRows.map(r => Number(r.id));
          } finally {
            await tx.executeRaw('ROLLBACK TO SAVEPOINT recall_sp');
          }
        });
        expect(exactIds.length, `${label} fixture must have close neighbours`).toBeGreaterThan(0);
        expect(hnswIds, `${label} HNSW results must match exact scan`).toEqual(exactIds);
      }
    }, 120_000);
  }
});
