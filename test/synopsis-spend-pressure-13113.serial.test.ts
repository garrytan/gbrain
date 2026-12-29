/**
 * #13113: a synopsis call refused because live holds fill the job's spend cap was classified `malformed`, so the page
 * was embedded at the title tier, its job completed, and every later `gbrain reindex --synopsis` skipped it.
 *
 * 1. Protects: a page whose own concurrent calls fill the cap still lands on the synopsis tier, paying once per chunk;
 *    another job's live holds delay the job (SpendGroupPressureError) and leave the page as it was; a page that is deleted,
 *    edited, purged, excluded, held or switched off during its run is not sent any further; a page an earlier
 *    version left on the title tier is queued again by the next sweep, once; a synopsis the model refused still settles
 *    the page at the title tier and is not paid for again; a page another sweep finished meanwhile is not queued again.
 * 2. Fails when: spend pressure is classified as a model failure, a page's own holds delay or kill its job, or a
 *    completed job that recorded no fallback kind keeps its page out of the sweep.
 * 3. Fake chat and embed transports (no provider is called). Serial: mutates the process-global gateway and env. Runs on
 *    PGLite, and on Postgres through test/e2e/synopsis-spend-pressure-13113-postgres.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { __setChatTransportForTests, __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runReindexSynopsis } from '../src/commands/reindex-synopsis.ts';
import { makeContextualReindexHandler } from '../src/core/minions/handlers/contextual-reindex-per-chunk.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { reserveGroup, settle } from '../src/core/minions/budget-meter.ts';
import { jobSpendAuthorization, runWithJobSpend, SpendGroupPressureError } from '../src/core/minions/spend-authorization.ts';
import { planSynopsisSweep, releaseUnsettledSweepKeys, SYNOPSIS_SWEEP_JOB, synopsisSweepKey } from '../src/core/synopsis-sweep.ts';
import { readRecentSynopsisFailures } from '../src/core/audit-synopsis.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const DIMS = 1536;
const MODEL = 'anthropic:claude-haiku-4-5-20251001';
const GATEWAY = { embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'sk-test-fake', ANTHROPIC_API_KEY: 'sk-ant-test-fake' } };
const FALLBACK = 'anthropic:claude-sonnet-4-6';
const ENV = ['GBRAIN_HOME', 'GBRAIN_AUDIT_DIR', 'GBRAIN_CONTEXTUAL_SYNOPSIS_MODEL', 'GBRAIN_CONTEXTUAL_CHUNK_CONCURRENCY', 'GBRAIN_CONTEXTUAL_SYNOPSIS_RPM'] as const;
const saved = Object.fromEntries(ENV.map(name => [name, process.env[name]]));
let home: string;
let calls = 0;
let fallbackCalls = 0;
let stopReason: 'end' | 'refusal' = 'end';
let afterCall: (() => Promise<void>) | null = null;
let afterEmbed: (() => Promise<void>) | null = null;
const embedSizes: number[] = [];
const embedRetries: unknown[] = [];

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-synopsis-pressure-'));
  process.env.GBRAIN_HOME = home;
  process.env.GBRAIN_AUDIT_DIR = join(home, 'audit');
  process.env.GBRAIN_CONTEXTUAL_SYNOPSIS_MODEL = MODEL;
  delete process.env.GBRAIN_CONTEXTUAL_CHUNK_CONCURRENCY;
  delete process.env.GBRAIN_CONTEXTUAL_SYNOPSIS_RPM;
  configureGateway(GATEWAY);
  fakeTransports();
});
function fakeTransports(): void {
  __setEmbedTransportForTests((async ({ values, maxRetries }: { values: string[]; maxRetries?: number }) => {
    embedSizes.push(values.length);
    embedRetries.push(maxRetries);
    await afterEmbed?.();
    return { embeddings: values.map(() => new Array(DIMS).fill(0.001)), usage: { tokens: values.length * 200 } };
  }) as never);
  __setChatTransportForTests(async ({ model }) => {
    if (model === FALLBACK) fallbackCalls++; else calls++;
    await new Promise(resolve => setTimeout(resolve, 20));
    await afterCall?.();
    return { text: 'Synopsis: a note about the example topic.', blocks: [], stopReason: model === FALLBACK ? 'end' : stopReason,
      usage: { input_tokens: 500, output_tokens: 12, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: MODEL, providerId: 'anthropic' } as never;
  });
}

afterAll(() => {
  __setChatTransportForTests(null);
  __setEmbedTransportForTests(null);
  resetGateway();
  for (const name of ENV) if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => { calls = fallbackCalls = 0; embedSizes.length = 0; stopReason = 'end'; _resetCliExitVerdictForTests(); });

const body = (title: string, paragraphs = 18) => `---\ntype: note\ntitle: ${title}\n---\n\n${Array.from({ length: paragraphs }, (_, i) => `Paragraph ${i} about ${title}. `.repeat(30)).join('\n\n')}\n`;
const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const { log, error } = console;
  const write = process.stderr.write.bind(process.stderr);
  console.log = () => {};
  console.error = () => {};
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try { return await fn(); } finally { console.log = log; console.error = error; process.stderr.write = write; }
};

for (const kind of testBackends()) describe(`#13113 synopsis spend pressure (${kind})`, () => {
  let engine: BrainEngine, close: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({ embedding_dimensions: DIMS } as never); await engine.initSchema(); }
    await engine.setConfig('search.mode', 'tokenmax');
  }, 120_000);
  afterAll(async () => { if (close) await close(); else await engine.disconnect(); });

  const seed = (slug: string, paragraphs?: number) => importFromContent(engine, slug, body(slug, paragraphs), { sourceId: 'default' });
  const chunkCount = async (slug: string) => Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM content_chunks c JOIN pages p ON p.id = c.page_id WHERE p.slug = $1', [slug]))[0]!.n);
  const claimed = async (slug: string, capUsd: number, pageId?: number) => {
    const spend = jobSpendAuthorization({ consented_effects: ['paid'], cap_usd: capUsd, cap_source: 'user', via: 'max_usd' }, { command: 'reindex --synopsis' });
    await new MinionQueue(engine).add(SYNOPSIS_SWEEP_JOB, { page_slug: slug, expected_source_id: 'default', ...(pageId ? { expected_page_id: pageId } : {}) }, {}, { allowProtectedSubmit: true, spendAuthorization: spend });
    const job = (await new MinionQueue(engine).claim('tok', 60_000, 'default', [SYNOPSIS_SWEEP_JOB]))!;
    const ctx = { id: job.id, name: job.name, data: job.data, attempts_made: 0, signal: new AbortController().signal } as never;
    const attempt = () => quiet(() => runWithJobSpend(engine, job, ctx, makeContextualReindexHandler({ engine })));
    const uncapped = () => quiet(() => makeContextualReindexHandler({ engine })(ctx));
    // Another job's hold over the whole cap, whatever this page has reserved: every later call is refused until it settles.
    const fillCap = async () => (await engine.executeRaw<{ id: string }>(`INSERT INTO mcp_spend_reservations (reservation_id, budget_key, estimated_cents, model, provider, status, expires_at, estimate_known)
        VALUES (gen_random_uuid(), $1, $2, $3, 'anthropic', 'pending', now() + interval '10 minutes', true) RETURNING reservation_id::text AS id`, [`group:${spend.group_id}`, capUsd * 100, MODEL]))[0]!.id;
    const drop = () => engine.executeRaw('DELETE FROM minion_jobs WHERE id = $1', [job.id]);
    return { spend, attempt, uncapped, fillCap, drop };
  };
  const modeOf = async (slug: string) => (await engine.executeRaw<{ mode: string | null }>('SELECT contextual_retrieval_mode AS mode FROM pages WHERE slug = $1', [slug]))[0]!.mode;
  const sweep = (...args: string[]) => quiet(() => runReindexSynopsis(engine, ['--synopsis', '--yes', ...args], { pollMs: 50 }));

  test('a page whose own calls fill the default cap lands on the synopsis tier, one paid call per chunk', async () => {
    await seed('notes/alpha-example');
    await seed('notes/beta-example');
    const result = await sweep();
    expect(result.plan!.chunks).toBeGreaterThan(4);
    expect(result.run).toMatchObject({ synopsis: 2, title: 0, failed: 0, already_attempted: 0 });
    expect(calls).toBe(result.plan!.chunks);
    expect(readRecentSynopsisFailures(1).filter(e => ['notes/alpha-example', 'notes/beta-example'].includes(e.page_slug))).toEqual([]);
    const pressure = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM minion_lease_pressure_log');
    expect(Number(pressure[0]!.n)).toBe(0);
  }, 60_000);

  test('another job\'s live holds delay the job, and no refused call counts as an answer', async () => {
    const slug = 'notes/gamma-example';
    await seed(slug);
    const before = await modeOf(slug);
    const total = await chunkCount(slug);
    const { spend, attempt, fillCap, drop } = await claimed(slug, 0.5);
    const hold = await reserveGroup(engine, { budgetKey: `group:${spend.group_id}`, capCents: 50, estimatedCents: 49, model: MODEL, provider: 'anthropic' });
    expect(await attempt().catch(error => error)).toBeInstanceOf(SpendGroupPressureError);
    expect({ calls, mode: await modeOf(slug) }).toEqual({ calls: 0, mode: before });
    await settle(engine, hold.reservationId, 0);

    // The cap fills after two answers, then again before the embedding: the page keeps its tier and nothing is recorded.
    for (const at of [2, total]) {
      calls = embedSizes.length = 0;
      let id: string | null = null;
      afterCall = async () => { if (calls === at) id = await fillCap(); };
      try { expect(await attempt().catch(error => error)).toBeInstanceOf(SpendGroupPressureError); } finally { afterCall = null; }
      expect({ calls, embedSizes, mode: await modeOf(slug) }).toEqual({ calls: at, embedSizes: [], mode: before });
      await settle(engine, id!, 0);
    }
    expect(readRecentSynopsisFailures(1).filter(e => e.page_slug === slug)).toEqual([]);

    calls = 0;
    expect(await attempt()).toMatchObject({ ok: true, mode_applied: 'per_chunk_synopsis' });
    expect({ calls, mode: await modeOf(slug) }).toEqual({ calls: total, mode: 'per_chunk_synopsis' });
    await drop();
  }, 60_000);

  test('a fallback model refused for the cap delays the job instead of settling the page', async () => {
    const slug = 'notes/theta-example';
    await seed(slug);
    const before = await modeOf(slug);
    const { attempt, fillCap, drop } = await claimed(slug, 1);
    configureGateway({ ...GATEWAY, chat_fallback_chain: [FALLBACK], chat_fallback_on_refusal: true });
    stopReason = 'refusal';
    afterCall = async () => { if (calls === 1) await fillCap(); };
    try {
      expect(await attempt().catch(error => error)).toBeInstanceOf(SpendGroupPressureError);
    } finally { afterCall = null; configureGateway(GATEWAY); }
    expect({ calls, fallbackCalls, mode: await modeOf(slug) }).toEqual({ calls: 1, fallbackCalls: 0, mode: before });
    await drop();
    await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [slug]);
  }, 60_000);

  test('once one chunk has settled the page at the title tier, its other calls are not sent or charged', async () => {
    await seed('notes/tango-example');
    expect(await chunkCount('notes/tango-example')).toBeGreaterThan(2);
    const { spend, attempt, drop } = await claimed('notes/tango-example', 0.3);
    stopReason = 'refusal';
    expect(await attempt()).toMatchObject({ ok: true, mode_applied: 'title' });
    expect(calls).toBe(1);
    const charged = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM mcp_spend_reservations
      WHERE budget_key = $1 AND model = $2 AND (status IN ('pending','expired') OR actual_cents > 0)`, [`group:${spend.group_id}`, MODEL]);
    expect(Number(charged[0]!.n)).toBe(1);
    await drop();
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/tango-example'`);
  }, 60_000);

  /** Makes `change` right after the page's `at`th synopsis is answered: nothing of the page is sent after it. */
  const changedAfter = async (slug: string, change: () => Promise<unknown>, at = 1) => {
    const { attempt, drop } = await claimed(slug, 0.5);
    calls = embedSizes.length = 0;
    afterCall = async () => { if (calls === at) await change(); };
    try {
      const outcome = await attempt().catch(error => error as Error);
      expect({ calls, embedSizes }).toEqual({ calls: at, embedSizes: [] });
      return outcome;
    } finally { afterCall = null; await drop(); }
  };

  test('a page deleted during its run is not sent any further', async () => {
    await seed('notes/lambda-example');
    expect(await changedAfter('notes/lambda-example', () => engine.softDeletePage('notes/lambda-example', { sourceId: 'default' })))
      .toMatchObject({ skip_reason: 'soft_deleted', chunks_embedded: 0 });
  }, 60_000);

  test('a page marked embed_skip during its run is not sent any further', async () => {
    await seed('notes/mu-example');
    expect(await changedAfter('notes/mu-example', () => engine.executeRaw(`UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"embed_skip": true}'::jsonb WHERE slug = 'notes/mu-example'`)))
      .toMatchObject({ skip_reason: 'embed_skip', chunks_embedded: 0 });
  }, 60_000);

  test('a page put on hold for the owner\'s approval during its run is not sent any further', async () => {
    await seed('notes/upsilon-example');
    const page = (await engine.getPage('notes/upsilon-example', { sourceId: 'default' }))!;
    expect(await changedAfter('notes/upsilon-example', () => engine.holdPageEmbedding(page.id, 'archive_backfill')))
      .toMatchObject({ skip_reason: 'budget_limited', chunks_embedded: 0 });
    await engine.executeRaw('DELETE FROM page_embedding_budget WHERE page_id = $1', [page.id]);
    expect(await changedAfter('notes/upsilon-example', () => engine.executeRaw(`UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"call_import": {"embedding_hold": "call_import"}}'::jsonb WHERE id = $1`, [page.id])))
      .toMatchObject({ skip_reason: 'budget_limited', chunks_embedded: 0 });
    await engine.executeRaw('DELETE FROM pages WHERE id = $1', [page.id]);
  }, 60_000);

  test('a page excluded while the first model answers is not sent to the fallback model', async () => {
    configureGateway({ ...GATEWAY, chat_fallback_chain: [FALLBACK], chat_fallback_on_refusal: true });
    stopReason = 'refusal';
    try {
      await seed('notes/pi-example');
      expect(await changedAfter('notes/pi-example', () => engine.executeRaw(`UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"embed_skip": true}'::jsonb WHERE slug = 'notes/pi-example'`)))
        .toMatchObject({ skip_reason: 'embed_skip', chunks_embedded: 0 });
      expect(fallbackCalls).toBe(0);
    } finally { configureGateway(GATEWAY); }
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/pi-example'`);
  }, 60_000);

  for (const capped of [true, false]) test(`a page deleted during its first embedding request sends no second one (${capped ? 'capped' : 'uncapped'})`, async () => {
    const slug = `notes/rho-${capped ? 'capped' : 'uncapped'}-example`;
    await seed(slug, 330);
    const total = await chunkCount(slug);
    const { attempt, uncapped, drop } = await claimed(slug, 5);
    embedSizes.length = embedRetries.length = 0;
    afterEmbed = async () => { if (embedSizes.length === 1) await engine.softDeletePage(slug, { sourceId: 'default' }); };
    try {
      expect(await (capped ? attempt : uncapped)()).toMatchObject({ skip_reason: 'soft_deleted', chunks_embedded: 0 });
    } finally { afterEmbed = null; await drop(); }
    await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [slug]);
    // Without a cap the check leaves the SDK its own retries.
    expect(embedRetries).toEqual([capped ? 0 : undefined]);
    expect(embedSizes[0]).toBeLessThan(total);
  }, 60_000);

  for (const lane of ['synopsis', 'embedding'] as const) test(`a page deleted between two attempts of an uncapped ${lane} request is not sent again`, async () => {
    const slug = `notes/xi-${lane}-example`, send = globalThis.fetch;
    try {
      for (const deleted of [false, true]) {
        await seed(slug, 2);
        const { uncapped, drop } = await claimed(slug, 5);
        if (lane === 'synopsis') __setChatTransportForTests(null); else __setEmbedTransportForTests(null);
        let requests = 0;
        globalThis.fetch = (async () => {
          if (++requests === 1 && deleted) await engine.softDeletePage(slug, { sourceId: 'default' });
          return new Response('{"error":{"message":"overloaded"}}', { status: 503, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' } });
        }) as unknown as typeof fetch;
        const outcome = await uncapped().catch(error => error as Error);
        globalThis.fetch = send;
        fakeTransports();
        await drop();
        await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [slug]);
        if (deleted) expect({ requests, outcome }).toMatchObject({ requests: 1, outcome: { skip_reason: 'soft_deleted', chunks_embedded: 0 } });
        else expect(requests).toBeGreaterThan(2);
      }
    } finally { globalThis.fetch = send; fakeTransports(); }
  }, 60_000);

  for (const when of ['before it runs', 'after its first read', 'after its second read'] as const) test(`a queued job does not send another page that took over its slug ${when}`, async () => {
    const slug = 'notes/sigma-example', reads = { 'before it runs': 0, 'after its first read': 1, 'after its second read': 2 }[when];
    await seed(slug);
    const { attempt, drop } = await claimed(slug, 1, (await engine.getPage(slug, { sourceId: 'default' }))!.id);
    const takeOver = async () => {
      await engine.executeRaw(`UPDATE pages SET slug = 'notes/sigma-moved' WHERE slug = $1`, [slug]);
      await seed(slug);
      embedSizes.length = 0;
    };
    const getPage = engine.getPage;
    let seen = 0;
    if (!reads) await takeOver();
    else engine.getPage = async function (this: BrainEngine, ...args: Parameters<BrainEngine['getPage']>) {
      const page = await getPage.apply(this, args);
      if (args[0] === slug && ++seen === reads) await takeOver();
      return page;
    };
    try { expect(await attempt()).toMatchObject({ skip_reason: 'page_missing', chunks_embedded: 0 }); } finally { engine.getPage = getPage; }
    expect({ calls, embedSizes }).toEqual({ calls: 0, embedSizes: [] });
    await drop();
    await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'notes/sigma-%'`);
  }, 60_000);

  test('text taken off a page during its run is not sent, to the synopsis model or the embedding model', async () => {
    const slug = 'notes/nu-example';
    for (const last of [false, true]) {
      await seed(slug);
      const at = last ? await chunkCount(slug) : 1;
      expect(await changedAfter(slug, () => importFromContent(engine, slug, body(slug, 4), { sourceId: 'default', noEmbed: true }), at)).toBeInstanceOf(Error);
      await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [slug]);
    }
  }, 60_000);

  test('a page whose source is archived or taken off the synopsis tier during its run is not sent any further', async () => {
    await seed('notes/omicron-example');
    try {
      expect(await changedAfter('notes/omicron-example', () => engine.executeRaw(`UPDATE sources SET archived = true WHERE id = 'default'`)))
        .toMatchObject({ skip_reason: 'source_archived', chunks_embedded: 0 });
      await engine.executeRaw(`UPDATE sources SET archived = false WHERE id = 'default'`);
      expect(await changedAfter('notes/omicron-example', () => engine.executeRaw(`UPDATE sources SET contextual_retrieval_mode = 'none' WHERE id = 'default'`))).toBeInstanceOf(Error);
    } finally { await engine.executeRaw(`UPDATE sources SET archived = false, contextual_retrieval_mode = NULL WHERE id = 'default'`); }
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/omicron-example'`);
  }, 60_000);

  test('chunks a purge takes off a page without moving its revision are not sent', async () => {
    await seed('notes/pi-example');
    expect(await changedAfter('notes/pi-example', () => engine.transaction(async tx => {
      await tx.executeRaw(`DELETE FROM content_chunks WHERE chunk_index = 1 AND page_id = (SELECT id FROM pages WHERE slug = 'notes/pi-example')`);
      await tx.executeRaw(`UPDATE pages SET text_projection_revision = NULL WHERE slug = 'notes/pi-example'`);
    }))).toBeInstanceOf(Error);
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/pi-example'`);
  }, 60_000);

  test('turning contextual retrieval off during a run sends nothing more', async () => {
    await seed('notes/rho-example');
    try {
      expect(await changedAfter('notes/rho-example', () => engine.setConfig('search.contextual_retrieval_disabled', 'true'))).toBeInstanceOf(Error);
    } finally { await engine.unsetConfig('search.contextual_retrieval_disabled'); }
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/rho-example'`);
  }, 60_000);

  test('settings that cannot be read before a call send nothing more', async () => {
    await seed('notes/tau-example');
    await engine.executeRaw(`UPDATE sources SET contextual_retrieval_mode = 'per_chunk_synopsis' WHERE id = 'default'`);
    const { getAllConfig, getConfig } = engine;
    try {
      expect(await changedAfter('notes/tau-example', async () => {
        await engine.setConfig('search.contextual_retrieval_disabled', 'true');
        engine.getAllConfig = async () => { throw new Error('fixture read failure'); };
        engine.getConfig = async (key, opts) => { if (key.startsWith('search.')) throw new Error('fixture read failure'); return getConfig.call(engine, key, opts); };
      })).toBeInstanceOf(Error);
    } finally {
      Object.assign(engine, { getAllConfig, getConfig });
      await engine.unsetConfig('search.contextual_retrieval_disabled');
      await engine.executeRaw(`UPDATE sources SET contextual_retrieval_mode = NULL WHERE id = 'default'`);
    }
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/tau-example'`);
  }, 60_000);

  test('a page marked embed_skip after its job was queued is not sent', async () => {
    await seed('notes/sigma-example');
    const { attempt, drop } = await claimed('notes/sigma-example', 0.5);
    embedSizes.length = 0;
    await engine.executeRaw(`UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"embed_skip": true}'::jsonb WHERE slug = 'notes/sigma-example'`);
    await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug = 'notes/sigma-example'`);
    expect(await attempt()).toMatchObject({ skip_reason: 'embed_skip', chunks_embedded: 0 });
    expect({ calls, embedSizes }).toEqual({ calls: 0, embedSizes: [] });
    await drop();
  }, 60_000);

  test('an edit that leaves the text alone does not stop the page', async () => {
    await seed('notes/xi-example');
    const { attempt, drop } = await claimed('notes/xi-example', 0.5);
    afterCall = async () => {
      if (calls !== 1) return;
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = gen_random_uuid(), text_projection_revision = NULL WHERE slug = 'notes/xi-example'`);
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug = 'notes/xi-example'`);
    };
    try { expect(await attempt()).toMatchObject({ ok: true, mode_applied: 'per_chunk_synopsis' }); } finally { afterCall = null; }
    expect(calls).toBe(await chunkCount('notes/xi-example'));
    await drop();
  }, 60_000);

  test('turning embedding off during a run sends nothing more', async () => {
    await seed('notes/kappa-example');
    try {
      expect(await changedAfter('notes/kappa-example', () => engine.setConfig('embedding_disabled', 'true'))).toMatchObject({ skip_reason: 'embedding_disabled', chunks_embedded: 0 });
    } finally { await engine.unsetConfig('embedding_disabled'); }
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/kappa-example'`);
  }, 60_000);

  test('a refused synopsis settles the page at the title tier: the kind is recorded and the next sweep does not pay again', async () => {
    await seed('notes/delta-example');
    stopReason = 'refusal';
    const first = await sweep('--max-usd', '5');
    expect(first.run).toMatchObject({ synopsis: 0, title: 1, failed: 0, already_attempted: 0 });
    const [job] = await engine.executeRaw<{ kind: string | null }>(`SELECT result->>'fallback_kind' AS kind FROM minion_jobs WHERE id = $1`, [first.run!.job_ids[0]]);
    expect(job!.kind).toBe('refusal');
    calls = 0;
    stopReason = 'end';
    expect((await sweep('--max-usd', '5')).run).toMatchObject({ synopsis: 0, title: 1, already_attempted: 1 });
    expect(calls).toBe(0);
    expect(await modeOf('notes/delta-example')).toBe('title');

    // An older worker ran the job and recorded no kind: the page is still not paid for again.
    await engine.executeRaw(`UPDATE minion_jobs SET result = result - 'fallback_kind' WHERE id = $1`, [first.run!.job_ids[0]]);
    expect((await sweep('--max-usd', '5')).run).toMatchObject({ synopsis: 0, title: 1, already_attempted: 1 });
    expect(calls).toBe(0);

    // The row as a version before #13113 left it: queued without the page's id, completed at the title tier with no kind recorded.
    await engine.executeRaw(`UPDATE minion_jobs SET data = data - 'expected_page_id' WHERE id = $1`, [first.run!.job_ids[0]]);
    const recovered = await sweep('--max-usd', '5');
    expect(recovered.run).toMatchObject({ synopsis: 1, title: 0, failed: 0, already_attempted: 0 });
    expect(calls).toBe(recovered.plan!.chunks);
    expect(await modeOf('notes/delta-example')).toBe('per_chunk_synopsis');
    expect((await sweep('--max-usd', '5')).plan!.pages).toEqual([]);
  }, 60_000);

  test('a job that finishes after another sweep read its plan keeps its key, so that sweep does not pay for the page again', async () => {
    await seed('notes/epsilon-example');
    const plan = await planSynopsisSweep(engine, { synopsisModel: MODEL });
    expect(plan.pages.map(p => p.slug)).toEqual(['notes/epsilon-example']);
    const first = await sweep('--max-usd', '5');
    expect(first.run).toMatchObject({ synopsis: 1, title: 0 });
    await releaseUnsettledSweepKeys(engine, plan);
    const [job] = await engine.executeRaw<{ key: string | null }>('SELECT idempotency_key AS key FROM minion_jobs WHERE id = $1', [first.run!.job_ids[0]]);
    expect(job!.key).toBe(synopsisSweepKey(plan.pages[0]!));
  }, 60_000);
});
