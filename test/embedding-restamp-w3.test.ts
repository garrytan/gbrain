/**
 * W3 (GBRA-224, #5527 class): the free signature restamp. A page whose chunks
 * all hold current-model vectors but whose stored signature is missing or
 * names another model gets the current signature with no provider call. The
 * stamp is guarded: a content edit or chunk rewrite between the read and the
 * stamp makes it match nothing (round-2 T16), and content and vectors never
 * change. Bounded per run, switchable, audited; repeated failures escalate to
 * doctor's embedding_restamp_stalled. Real PGLite and, with DATABASE_URL,
 * Postgres. These brains have no git repository (repo-less).
 */
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { resolveActiveEmbeddingColumnFromEngine } from '../src/core/search/embedding-column.ts';
import { __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { restampCurrentSpaceSignatures, __setRestampBeforeStampForTests, EMBEDDING_RESTAMP_ENABLED_KEY,
  EMBEDDING_RESTAMP_CURSOR_KEY, EMBEDDING_RESTAMP_FAILURE_BOUND, EMBEDDING_RESTAMP_CODE } from '../src/core/embedding-restamp.ts';
import { readHealAudit } from '../src/core/heal-audit.ts';
import { embeddingRestampStalledCheck } from '../src/commands/doctor/checks/embedding-restamp.ts';

const backends = testBackends();
const engines: Array<{ name: string; engine: BrainEngine; reset: () => Promise<void> }> = [];
let closePostgres: (() => Promise<void>) | undefined;
let embedCalls = 0;
const MODEL = 'openai:example-embedding';

beforeAll(async () => {
  if (backends.includes('pglite')) {
    const engine = new PGLiteEngine();
    await engine.connect({}); await engine.initSchema();
    const version = await engine.getConfig('version');
    engines.push({ name: 'pglite', engine, reset: async () => { await resetPgliteState(engine); if (version) await engine.setConfig('version', version); } });
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    closePostgres = pg.close;
    engines.push({ name: 'postgres', engine: pg.engine, reset: async () => {
      await pg.engine.executeRaw('DELETE FROM pages');
      await pg.engine.executeRaw('DELETE FROM config WHERE key = ANY($1::text[])', [['heal.audit', EMBEDDING_RESTAMP_ENABLED_KEY, EMBEDDING_RESTAMP_CURSOR_KEY]]);
    } });
  }
  __setEmbedTransportForTests((async () => { embedCalls++; throw new Error('no provider call expected'); }) as never);
}, 120_000);

afterEach(() => { __setRestampBeforeStampForTests(null); });
afterAll(async () => {
  __setEmbedTransportForTests(null);
  for (const { engine, name } of engines) if (name === 'pglite') await engine.disconnect();
  await closePostgres?.();
});

async function activeDims(engine: BrainEngine): Promise<{ column: string; dims: number }> {
  const column = (await resolveActiveEmbeddingColumnFromEngine(engine, { fallbackToLegacy: true })).name;
  const [row] = await engine.executeRaw<{ dim: number }>(
    `SELECT atttypmod AS dim FROM pg_attribute WHERE attrelid = 'content_chunks'::regclass AND attname = $1 AND attnum > 0`, [column]);
  return { column, dims: Number(row!.dim) };
}

async function seedPage(engine: BrainEngine, slug: string, dims: number, opts: { signature?: string; chunks?: number; model?: string; unembedded?: boolean } = {}): Promise<number> {
  await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `# ${slug}\n\nbody of ${slug}` });
  await installFixtureChunks(engine, slug, Array.from({ length: opts.chunks ?? 2 }, (_, i) => ({
    chunk_index: i, chunk_text: `${slug} chunk ${i}`, chunk_source: 'compiled_truth' as const,
    ...(opts.unembedded ? {} : { embedding: new Float32Array(dims).fill(0.25), model: opts.model ?? MODEL }) })));
  if (opts.signature) await engine.setPageEmbeddingSignature(slug, { signature: opts.signature });
  const [row] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1 AND source_id = 'default'`, [slug]);
  return Number(row!.id);
}

const signatureOf = async (engine: BrainEngine, slug: string) => (await engine.executeRaw<{ s: string | null }>(
  `SELECT embedding_signature AS s FROM pages WHERE slug = $1 AND source_id = 'default'`, [slug]))[0]?.s ?? null;

async function vectorsAndContent(engine: BrainEngine, column: string): Promise<string> {
  const rows = await engine.executeRaw<{ v: string }>(
    `SELECT string_agg(p.slug || ':' || p.knowledge_revision::text || ':' || md5(cc.chunk_text) || ':' || md5(cc."${column}"::text) || ':' || COALESCE(cc.embedded_text_hash, ''), '|' ORDER BY p.slug, cc.chunk_index) AS v
       FROM pages p JOIN content_chunks cc ON cc.page_id = p.id`);
  return rows[0]!.v;
}

for (const backend of backends) {
  const ctx = () => engines.find(e => e.name === backend)!;

  test(`[${backend}] stamps only pages whose every chunk is current, with zero provider requests and no content or vector change`, async () => {
    const { engine, reset } = ctx(); await reset();
    const { column, dims } = await activeDims(engine);
    const signature = `${MODEL}:${dims}`;
    await seedPage(engine, 'notes/unstamped', dims);
    await seedPage(engine, 'notes/old-signature', dims, { signature: 'openai:retired-model:1536' });
    await seedPage(engine, 'notes/already-current', dims, { signature });
    await seedPage(engine, 'notes/foreign-chunk', dims, { signature: 'openai:retired-model:1536' });
    await engine.executeRaw(`UPDATE content_chunks SET model = 'openai:retired-model' WHERE chunk_index = 1
      AND page_id = (SELECT id FROM pages WHERE slug = 'notes/foreign-chunk')`);
    await seedPage(engine, 'notes/skipped', dims);
    await engine.executeRaw(`UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"embed_skip": true}'::jsonb WHERE slug = 'notes/skipped'`);
    await seedPage(engine, 'notes/deleted', dims);
    await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = 'notes/deleted'`);
    const before = await vectorsAndContent(engine, column);
    embedCalls = 0;

    const result = (await restampCurrentSpaceSignatures(engine, signature))!;
    expect(result).toMatchObject({ pages: 2, chunks: 4, rejected: 0, capped: false, failed_runs: 0 });
    expect(embedCalls).toBe(0);
    expect(await signatureOf(engine, 'notes/unstamped')).toBe(signature);
    expect(await signatureOf(engine, 'notes/old-signature')).toBe(signature);
    expect(await signatureOf(engine, 'notes/foreign-chunk')).toBe('openai:retired-model:1536');
    expect(await signatureOf(engine, 'notes/skipped')).toBeNull();
    expect(await signatureOf(engine, 'notes/deleted')).toBeNull();
    expect(await vectorsAndContent(engine, column)).toBe(before);
    expect((await readHealAudit(engine, EMBEDDING_RESTAMP_CODE)).at(-1)).toMatchObject({ outcome: 'restamped', attempt: 0 });
    expect((await restampCurrentSpaceSignatures(engine, signature))!.pages).toBe(0);
  }, 60_000);

  test(`[${backend}] a content edit or chunk rewrite between the read and the stamp makes the stamp match nothing (T16)`, async () => {
    const { engine, reset } = ctx(); await reset();
    const { column, dims } = await activeDims(engine);
    const signature = `${MODEL}:${dims}`;
    await seedPage(engine, 'notes/edited', dims, { signature: 'openai:retired-model:1536' });
    await seedPage(engine, 'notes/rewritten', dims, { signature: 'openai:retired-model:1536' });
    const ids = Object.fromEntries((await engine.executeRaw<{ id: number; slug: string }>(`SELECT id, slug FROM pages`)).map(r => [r.slug, Number(r.id)]));
    __setRestampBeforeStampForTests(async pageId => {
      // The signature stays the same in both cases: only the content generation moves.
      if (pageId === ids['notes/edited']) await engine.putPage('notes/edited', { type: 'note', title: 'notes/edited', compiled_truth: '# edited\n\nnew body' });
      if (pageId === ids['notes/rewritten']) await engine.executeRaw(`UPDATE content_chunks SET chunk_text = chunk_text || ' (rewritten)' WHERE page_id = $1 AND chunk_index = 0`, [pageId]);
    });
    const before = await vectorsAndContent(engine, column);
    const result = (await restampCurrentSpaceSignatures(engine, signature))!;
    expect(result).toMatchObject({ pages: 0, rejected: 2 });
    expect(await signatureOf(engine, 'notes/edited')).toBe('openai:retired-model:1536');
    expect(await signatureOf(engine, 'notes/rewritten')).toBe('openai:retired-model:1536');
    __setRestampBeforeStampForTests(null);
    expect(await vectorsAndContent(engine, column)).not.toBe(before);
    const after = await vectorsAndContent(engine, column);
    await restampCurrentSpaceSignatures(engine, signature);
    expect(await vectorsAndContent(engine, column)).toBe(after);
    expect(await signatureOf(engine, 'notes/rewritten')).toBe('openai:retired-model:1536');
  }, 60_000);

  test(`[${backend}] bounded per run, off by switch, and repeated failures escalate to doctor then clear`, async () => {
    const { engine, reset } = ctx(); await reset();
    const { dims } = await activeDims(engine);
    const signature = `${MODEL}:${dims}`;
    for (const slug of ['notes/a', 'notes/b', 'notes/c']) await seedPage(engine, slug, dims, { chunks: 1 });

    await engine.setConfig(EMBEDDING_RESTAMP_ENABLED_KEY, 'false');
    expect(await restampCurrentSpaceSignatures(engine, signature)).toBeNull();
    expect(await signatureOf(engine, 'notes/a')).toBeNull();
    expect((await embeddingRestampStalledCheck(engine)).status).toBe('ok');
    await engine.setConfig(EMBEDDING_RESTAMP_ENABLED_KEY, 'true');

    expect(await restampCurrentSpaceSignatures(engine, signature, { maxPages: 2 })).toMatchObject({ pages: 2, capped: true, max_pages: 2 });
    expect(await signatureOf(engine, 'notes/c')).toBeNull();

    __setRestampBeforeStampForTests(async () => { throw new Error('simulated stamp failure'); });
    for (let attempt = 1; attempt <= EMBEDDING_RESTAMP_FAILURE_BOUND; attempt++) {
      expect((await embeddingRestampStalledCheck(engine)).status).toBe('ok');
      expect(await restampCurrentSpaceSignatures(engine, signature)).toMatchObject({ failed_runs: attempt, error: 'simulated stamp failure' });
    }
    const stalled = await embeddingRestampStalledCheck(engine);
    expect(stalled.status).toBe('warn');
    expect(stalled.message).toContain('simulated stamp failure');
    expect((await readHealAudit(engine, EMBEDDING_RESTAMP_CODE)).at(-1)).toMatchObject({ outcome: 'escalated', attempt: EMBEDDING_RESTAMP_FAILURE_BOUND });

    __setRestampBeforeStampForTests(null);
    expect(await restampCurrentSpaceSignatures(engine, signature)).toMatchObject({ pages: 1, capped: false, failed_runs: 0 });
    expect(await signatureOf(engine, 'notes/c')).toBe(signature);
    expect((await embeddingRestampStalledCheck(engine)).status).toBe('ok');
    expect(embedCalls).toBe(0);
  }, 60_000);

  test(`[${backend}] bounded keyset scan advances across a non-restampable low-ID prefix, restamps high-ID pages, and wraps`, async () => {
    const { engine, reset } = ctx(); await reset();
    const { dims } = await activeDims(engine);
    const signature = `${MODEL}:${dims}`;

    const prefixIds: number[] = [];
    for (let i = 0; i < 25; i++) {
      const slug = `source-a/prefix-${String(i).padStart(2, '0')}`;
      const id = await seedPage(engine, slug, dims, i % 2 === 0
        ? { chunks: 1, unembedded: true }
        : { chunks: 1, model: 'openai:retired-model', signature: `openai:retired-model:${dims}` });
      prefixIds.push(id);
    }
    const tailSlugs = ['source-a/tail-0', 'source-a/tail-1', 'source-a/tail-2', 'source-a/tail-3'];
    for (const slug of tailSlugs) await seedPage(engine, slug, dims, { chunks: 2 });
    embedCalls = 0;

    // Run 1: scans first 10 low-ID prefix pages, banks cursor at 10th page without touching tail pages.
    const r1 = (await restampCurrentSpaceSignatures(engine, signature, { scanWindow: 5, maxScanPages: 10 }))!;
    expect(r1).toMatchObject({ pages: 0, chunks: 0, scanned: 10, capped: true, cursor: prefixIds[9], failed_runs: 0 });
    expect(await signatureOf(engine, 'source-a/tail-0')).toBeNull();
    const saved1 = JSON.parse((await engine.getConfig(EMBEDDING_RESTAMP_CURSOR_KEY))!);
    expect(saved1).toMatchObject({ signature, cursor: prefixIds[9] });

    // Run 2: resumes past page #10, scans pages 11..20, banks cursor at 20th page.
    const r2 = (await restampCurrentSpaceSignatures(engine, signature, { scanWindow: 5, maxScanPages: 10 }))!;
    expect(r2).toMatchObject({ pages: 0, chunks: 0, scanned: 10, capped: true, cursor: prefixIds[19], failed_runs: 0 });
    expect(await signatureOf(engine, 'source-a/tail-0')).toBeNull();

    // Run 3: resumes past page #20, scans remaining 5 prefix + 4 tail pages, restamps all 4 tail pages, wraps cursor to 0.
    const r3 = (await restampCurrentSpaceSignatures(engine, signature, { scanWindow: 5, maxScanPages: 10 }))!;
    expect(r3).toMatchObject({ pages: 4, chunks: 8, scanned: 9, capped: false, cursor: 0, failed_runs: 0 });
    for (const slug of tailSlugs) expect(await signatureOf(engine, slug)).toBe(signature);
    expect(await signatureOf(engine, 'source-a/prefix-00')).toBeNull();
    expect(await signatureOf(engine, 'source-a/prefix-01')).toBe(`openai:retired-model:${dims}`);

    // After wrap to 0, making the lowest-ID page current-space is picked up immediately on the next run.
    await installFixtureChunks(engine, 'source-a/prefix-00', [{
      chunk_index: 0, chunk_text: 'source-a/prefix-00 chunk 0', chunk_source: 'compiled_truth',
      embedding: new Float32Array(dims).fill(0.25), model: MODEL,
    }]);
    const r4 = (await restampCurrentSpaceSignatures(engine, signature, { scanWindow: 5, maxScanPages: 10 }))!;
    expect(r4).toMatchObject({ pages: 1, chunks: 1, scanned: 10, capped: true, cursor: prefixIds[9], failed_runs: 0 });
    expect(await signatureOf(engine, 'source-a/prefix-00')).toBe(signature);
    expect(embedCalls).toBe(0);
  }, 60_000);

  test(`[${backend}] exact-multiple wrap, signature-change cursor reset, and grouped ANY($ids) query shape`, async () => {
    const { engine, reset } = ctx(); await reset();
    const { dims } = await activeDims(engine);
    const sigA = `${MODEL}:${dims}`;
    const sigB = `openai:example-embedding-v2:${dims}`;

    // 6 pages (exact multiple of scanWindow=3, maxScanPages=3): 4 non-restampable prefix + 2 restampable tail.
    const ids: number[] = [];
    for (let i = 0; i < 4; i++) ids.push(await seedPage(engine, `source-a/exact-${i}`, dims, { chunks: 1, unembedded: true }));
    for (let i = 4; i < 6; i++) ids.push(await seedPage(engine, `source-a/exact-${i}`, dims, { chunks: 1 }));

    // Intercept SQL executed during restamp to prove bounded keyset window + grouped ANY($ids) check (no correlated scan).
    // Preserve `this` so transaction clones (Object.create(engine)) still run inside their own transaction.
    const queries: string[] = [];
    const hasOwnExecuteRaw = Object.prototype.hasOwnProperty.call(engine, 'executeRaw');
    const origExecuteRaw = engine.executeRaw;
    (engine as unknown as { executeRaw: typeof engine.executeRaw }).executeRaw = (function (this: BrainEngine, sql: string, params?: unknown[]) {
      queries.push(sql);
      return origExecuteRaw.call(this, sql, params);
    }) as typeof engine.executeRaw;
    try {
      const r1 = (await restampCurrentSpaceSignatures(engine, sigA, { scanWindow: 3, maxScanPages: 3 }))!;
      expect(r1).toMatchObject({ pages: 0, scanned: 3, capped: true, cursor: ids[2] });
      const r2 = (await restampCurrentSpaceSignatures(engine, sigA, { scanWindow: 3, maxScanPages: 3 }))!;
      expect(r2).toMatchObject({ pages: 2, scanned: 3, capped: true, cursor: ids[5] });

      // Prove query shapes: no full-table correlated content_chunks EXISTS/NOT EXISTS on SELECT, uses grouped ANY($ids).
      const selectQueries = queries.filter(q => /^\s*(?:WITH|SELECT)\b/i.test(q));
      expect(selectQueries.some(q => /ORDER\s+BY\s+id\s+LIMIT/i.test(q))).toBe(true);
      expect(selectQueries.some(q => /cc\.page_id\s*=\s*ANY\(/i.test(q) && /GROUP\s+BY\s+cc\.page_id/i.test(q) && /HAVING\b/i.test(q))).toBe(true);
      expect(selectQueries.some(q => /EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+content_chunks/i.test(q))).toBe(false);

      // Make page #0 restampable while cursor sits at exact max(id) (ids[5]): next run wraps immediately and stamps it.
      await installFixtureChunks(engine, 'source-a/exact-0', [{
        chunk_index: 0, chunk_text: 'source-a/exact-0 chunk 0', chunk_source: 'compiled_truth',
        embedding: new Float32Array(dims).fill(0.25), model: MODEL,
      }]);
      const r3 = (await restampCurrentSpaceSignatures(engine, sigA, { scanWindow: 3, maxScanPages: 3 }))!;
      expect(r3).toMatchObject({ pages: 1, scanned: 3, cursor: ids[2] });
      expect(await signatureOf(engine, 'source-a/exact-0')).toBe(sigA);

      // Signature change resets the saved cursor back to 0 so low-ID pages are not skipped.
      await installFixtureChunks(engine, 'source-a/exact-1', [{
        chunk_index: 0, chunk_text: 'source-a/exact-1 chunk 0', chunk_source: 'compiled_truth',
        embedding: new Float32Array(dims).fill(0.25), model: 'openai:example-embedding-v2',
      }]);
      // Cursor is at ids[2] under sigA (past exact-1). Switching to sigB must reset to 0 and stamp exact-1.
      const r4 = (await restampCurrentSpaceSignatures(engine, sigB, { scanWindow: 3, maxScanPages: 3 }))!;
      expect(r4).toMatchObject({ pages: 1, scanned: 3, cursor: ids[2] });
      expect(await signatureOf(engine, 'source-a/exact-1')).toBe(sigB);

      // When every page in a window is already stamped (0 eligible pages), content_chunks is not queried at all.
      for (const slug of ['source-a/exact-0', 'source-a/exact-1', 'source-a/exact-2']) {
        await engine.setPageEmbeddingSignature(slug, { signature: sigA });
      }
      await engine.setConfig(EMBEDDING_RESTAMP_CURSOR_KEY, JSON.stringify({ signature: sigA, column: (await activeDims(engine)).column, cursor: 0 }));
      queries.length = 0;
      const r5 = (await restampCurrentSpaceSignatures(engine, sigA, { scanWindow: 3, maxScanPages: 3 }))!;
      expect(r5).toMatchObject({ pages: 0, scanned: 3, cursor: ids[2] });
      expect(queries.some(q => /FROM\s+content_chunks\b/i.test(q))).toBe(false);
    } finally {
      if (hasOwnExecuteRaw) (engine as unknown as { executeRaw: typeof engine.executeRaw }).executeRaw = origExecuteRaw;
      else delete (engine as unknown as Record<string, unknown>).executeRaw;
    }
  }, 60_000);

  test(`[${backend}] clean bounded scan clears prior stall escalation and mid-run failure banks earlier batches`, async () => {
    const { engine, reset } = ctx(); await reset();
    const { dims } = await activeDims(engine);
    const signature = `${MODEL}:${dims}`;

    const ids: number[] = [];
    for (let i = 0; i < 10; i++) ids.push(await seedPage(engine, `source-a/stall-${i}`, dims, { chunks: 1, unembedded: true }));
    const tail0 = await seedPage(engine, 'source-a/stall-tail-0', dims, { chunks: 1 });
    const tail1 = await seedPage(engine, 'source-a/stall-tail-1', dims, { chunks: 1 });

    // Seed an escalated stall state (3 consecutive failed runs).
    const { recordHealAudit } = await import('../src/core/heal-audit.ts');
    await recordHealAudit(engine, [{
      code: EMBEDDING_RESTAMP_CODE, outcome: 'escalated', attempt: EMBEDDING_RESTAMP_FAILURE_BOUND,
      bound: EMBEDDING_RESTAMP_FAILURE_BOUND, subject: signature, detail: 'canceling statement due to statement timeout',
    }]);
    expect((await embeddingRestampStalledCheck(engine)).status).toBe('warn');

    // A clean bounded scan over non-restampable pages (0 pages stamped) still completes cleanly and clears the stall.
    const r1 = (await restampCurrentSpaceSignatures(engine, signature, { scanWindow: 5, maxScanPages: 5 }))!;
    expect(r1).toMatchObject({ pages: 0, scanned: 5, capped: true, cursor: ids[4], failed_runs: 0 });
    expect((await embeddingRestampStalledCheck(engine)).status).toBe('ok');

    // Batch 1 (pages 6..10) succeeds and banks cursor = ids[9]; batch 2 fails on tail0 without skipping tail0.
    __setRestampBeforeStampForTests(async pageId => {
      if (pageId === tail0) throw new Error('simulated batch-2 timeout');
    });
    const r2 = (await restampCurrentSpaceSignatures(engine, signature, { scanWindow: 5, maxScanPages: 15 }))!;
    expect(r2).toMatchObject({ pages: 0, failed_runs: 1, error: 'simulated batch-2 timeout', cursor: ids[9] });
    const savedAfterFail = JSON.parse((await engine.getConfig(EMBEDDING_RESTAMP_CURSOR_KEY))!);
    expect(savedAfterFail.cursor).toBe(ids[9]);

    // Recovery resumes from ids[9] (never re-scanning pages 1..10) and stamps tail0 + tail1.
    __setRestampBeforeStampForTests(null);
    const r3 = (await restampCurrentSpaceSignatures(engine, signature, { scanWindow: 5, maxScanPages: 15 }))!;
    expect(r3).toMatchObject({ pages: 2, chunks: 2, scanned: 2, capped: false, cursor: 0, failed_runs: 0 });
    expect(await signatureOf(engine, 'source-a/stall-tail-0')).toBe(signature);
    expect(await signatureOf(engine, 'source-a/stall-tail-1')).toBe(signature);
    expect(tail1).toBeGreaterThan(tail0);
  }, 60_000);

  test(`[${backend}] timeBudgetMs stops mid-window and banks the last processed page cursor`, async () => {
    const { engine, reset } = ctx(); await reset();
    const { dims } = await activeDims(engine);
    const signature = `${MODEL}:${dims}`;

    const ids: number[] = [];
    for (let i = 0; i < 6; i++) ids.push(await seedPage(engine, `source-a/budget-${i}`, dims, { chunks: 1 }));

    __setRestampBeforeStampForTests(async () => { await Bun.sleep(35); });
    const r1 = (await restampCurrentSpaceSignatures(engine, signature, { scanWindow: 6, maxScanPages: 6, timeBudgetMs: 60 }))!;
    expect(r1.capped).toBe(true);
    expect(r1.pages).toBeGreaterThanOrEqual(1);
    expect(r1.pages).toBeLessThan(6);
    expect(r1.cursor).toBe(ids[r1.pages - 1]);
    const saved = JSON.parse((await engine.getConfig(EMBEDDING_RESTAMP_CURSOR_KEY))!);
    expect(saved.cursor).toBe(r1.cursor);

    __setRestampBeforeStampForTests(null);
    const r2 = (await restampCurrentSpaceSignatures(engine, signature, { scanWindow: 6, maxScanPages: 6 }))!;
    expect(r2).toMatchObject({ pages: 6 - r1.pages, chunks: 6 - r1.pages, capped: false, cursor: 0 });
    for (let i = 0; i < 6; i++) {
      expect(await signatureOf(engine, `source-a/budget-${i}`)).toBe(signature);
    }
  }, 60_000);
}
