/**
 * #13113: a synopsis call refused because live holds fill the job's spend cap was classified `malformed`, so the page
 * was embedded at the title tier, its job completed, and every later `gbrain reindex --synopsis` skipped it.
 *
 * 1. Protects: a page whose own concurrent calls fill the cap still lands on the synopsis tier, paying once per chunk;
 *    another job's live holds are waited out without paying for a chunk twice, and delay the job (SpendGroupPressureError)
 *    once they outlast the wait; text taken off the page while a call waits is not sent; a page an earlier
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
import { __setChatTransportForTests, __setEmbedTransportForTests, __setGenerateTextTransportForTests, chat, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { withAIInvocationGuard, type AIInvocationUsage } from '../src/core/ai/invocation-guard.ts';
import { runReindexSynopsis } from '../src/commands/reindex-synopsis.ts';
import { makeContextualReindexHandler } from '../src/core/minions/handlers/contextual-reindex-per-chunk.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { UnrecoverableError } from '../src/core/minions/errors.ts';
import { reserveGroup, settle } from '../src/core/minions/budget-meter.ts';
import { acquireLease, releaseLease } from '../src/core/minions/rate-leases.ts';
import { __setGroupPressureRetryMsForTests, __setGroupPressureWaitMsForTests, jobSpendAuthorization, runWithJobSpend, SpendGroupPressureError } from '../src/core/minions/spend-authorization.ts';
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
const embedSizes: number[] = [];
let afterEmbed: (() => Promise<void>) | null = null;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-synopsis-pressure-'));
  process.env.GBRAIN_HOME = home;
  process.env.GBRAIN_AUDIT_DIR = join(home, 'audit');
  process.env.GBRAIN_CONTEXTUAL_SYNOPSIS_MODEL = MODEL;
  delete process.env.GBRAIN_CONTEXTUAL_CHUNK_CONCURRENCY;
  delete process.env.GBRAIN_CONTEXTUAL_SYNOPSIS_RPM;
  configureGateway(GATEWAY);
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    embedSizes.push(values.length);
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
  __setGroupPressureRetryMsForTests(50);
});

afterAll(() => {
  __setGroupPressureRetryMsForTests(null);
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
  const claimed = async (slug: string, capUsd: number) => {
    const spend = jobSpendAuthorization({ consented_effects: ['paid'], cap_usd: capUsd, cap_source: 'user', via: 'max_usd' }, { command: 'reindex --synopsis' });
    await new MinionQueue(engine).add(SYNOPSIS_SWEEP_JOB, { page_slug: slug, expected_source_id: 'default' }, {}, { allowProtectedSubmit: true, spendAuthorization: spend });
    const job = (await new MinionQueue(engine).claim('tok', 60_000, 'default', [SYNOPSIS_SWEEP_JOB]))!;
    const ctx = { id: job.id, name: job.name, data: job.data, attempts_made: 0, signal: new AbortController().signal } as never;
    const attempt = async (waitMs: number) => {
      __setGroupPressureWaitMsForTests(waitMs);
      try { return await quiet(() => runWithJobSpend(engine, job, ctx, makeContextualReindexHandler({ engine }))); } finally { __setGroupPressureWaitMsForTests(null); }
    };
    // Another job's hold over the whole cap, whatever this page has reserved: every later call is refused until it settles.
    const fillCap = async () => (await engine.executeRaw<{ id: string }>(`INSERT INTO mcp_spend_reservations (reservation_id, budget_key, estimated_cents, model, provider, status, expires_at, estimate_known)
        VALUES (gen_random_uuid(), $1, $2, $3, 'anthropic', 'pending', now() + interval '10 minutes', true) RETURNING reservation_id::text AS id`, [`group:${spend.group_id}`, capUsd * 100, MODEL]))[0]!.id;
    const holdCap = async (ms: number) => {
      const id = await fillCap();
      return new Promise(resolve => setTimeout(resolve, ms)).then(() => settle(engine, id, 0));
    };
    const drop = () => engine.executeRaw('DELETE FROM minion_jobs WHERE id = $1', [job.id]);
    return { spend, attempt, fillCap, holdCap, drop, jobId: job.id };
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

  test('another job\'s live holds delay the job once they outlast the wait; holds that settle sooner cost no chunk twice', async () => {
    await seed('notes/gamma-example');
    const before = await modeOf('notes/gamma-example');
    const { spend, attempt, holdCap, drop } = await claimed('notes/gamma-example', 0.5);
    const hold = await reserveGroup(engine, { budgetKey: `group:${spend.group_id}`, capCents: 50, estimatedCents: 49, model: MODEL, provider: 'anthropic' });

    expect(await attempt(50).catch(error => error)).toBeInstanceOf(SpendGroupPressureError);
    expect(calls).toBe(0);
    expect(await modeOf('notes/gamma-example')).toBe(before);

    await settle(engine, hold.reservationId, 1);
    // A second job takes the whole cap twice while this one runs: once after its first synopses, once before the embed.
    const total = await chunkCount('notes/gamma-example');
    const blocked: Promise<unknown>[] = [];
    afterCall = async () => { if (calls === 2 || calls === total) blocked.push(holdCap(1200)); };
    try {
      expect(await attempt(20_000)).toMatchObject({ ok: true, mode_applied: 'per_chunk_synopsis' });
    } finally { afterCall = null; }
    await Promise.all(blocked);
    expect(blocked).toHaveLength(2);
    expect(calls).toBe(total);
    expect(await modeOf('notes/gamma-example')).toBe('per_chunk_synopsis');
    await drop();
  }, 60_000);

  test('pressure between two embedding requests sends no chunk to the provider twice', async () => {
    await seed('notes/zeta-example', 420);
    const total = await chunkCount('notes/zeta-example');
    expect(total).toBeGreaterThan(100);
    const { attempt, holdCap, drop } = await claimed('notes/zeta-example', 50);
    embedSizes.length = 0;
    let blocked: Promise<unknown> | null = null;
    afterEmbed = async () => { blocked ??= holdCap(1200); };
    try {
      expect(await attempt(20_000)).toMatchObject({ ok: true, mode_applied: 'per_chunk_synopsis', chunks_embedded: total });
    } finally { afterEmbed = null; }
    await blocked;
    expect(embedSizes.length).toBeGreaterThan(1);
    expect(embedSizes.reduce((sum, n) => sum + n, 0)).toBe(total);
    expect(calls).toBe(total);
    await drop();
  }, 120_000);

  test('pressure on a fallback model does not send the primary model again', async () => {
    await seed('notes/theta-example');
    const total = await chunkCount('notes/theta-example');
    const { attempt, holdCap, drop } = await claimed('notes/theta-example', 1);
    configureGateway({ ...GATEWAY, chat_fallback_chain: [FALLBACK], chat_fallback_on_refusal: true });
    stopReason = 'refusal';
    let blocked: Promise<unknown> | null = null;
    afterCall = async () => { blocked ??= holdCap(1200); };
    try {
      expect(await attempt(20_000)).toMatchObject({ ok: true, mode_applied: 'per_chunk_synopsis' });
    } finally { afterCall = null; configureGateway(GATEWAY); }
    await blocked;
    expect({ calls, fallbackCalls }).toEqual({ calls: total, fallbackCalls: total });
    await drop();
  }, 60_000);

  test('a fallback that waits for spend room holds no provider slot, so a job with room that needs the slot can finish', async () => {
    await seed('notes/xray-example');
    const total = await chunkCount('notes/xray-example');
    const { attempt, fillCap, drop } = await claimed('notes/xray-example', 1);
    const other = await new MinionQueue(engine).add('sync', {}, { delay: 3_600_000 });
    configureGateway({ ...GATEWAY, chat_fallback_chain: [FALLBACK], chat_fallback_on_refusal: true });
    process.env.GBRAIN_CONTEXTUAL_SYNOPSIS_RPM = process.env.GBRAIN_CONTEXTUAL_CHUNK_CONCURRENCY = '1';
    stopReason = 'refusal';
    let ended = false;
    let otherJob: Promise<void> | null = null;
    // The other job reserves the whole cap while this page's first call runs, then needs the one slot to finish.
    afterCall = async () => {
      if (otherJob) return;
      const hold = await fillCap();
      otherJob = (async () => {
        for (;;) {
          const slot = await acquireLease(engine, `contextual-synopsis:${MODEL}`, other.id, 1);
          if (slot.acquired || ended) { await settle(engine, hold, 0); if (slot.acquired) await releaseLease(engine, slot.leaseId!); return; }
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      })();
    };
    try {
      expect(await attempt(3_000)).toMatchObject({ ok: true, mode_applied: 'per_chunk_synopsis' });
    } finally {
      ended = true;
      afterCall = null; configureGateway(GATEWAY);
      delete process.env.GBRAIN_CONTEXTUAL_SYNOPSIS_RPM; delete process.env.GBRAIN_CONTEXTUAL_CHUNK_CONCURRENCY;
      await otherJob;
      await engine.executeRaw('DELETE FROM minion_jobs WHERE id = $1', [other.id]);
      await drop();
      await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/xray-example'`);
    }
    expect({ calls, fallbackCalls }).toEqual({ calls: total, fallbackCalls: total });
  }, 60_000);

  test('calls that wait for a provider slot hold no spend, so another job of the run can use the room', async () => {
    await seed('notes/yankee-example');
    const total = await chunkCount('notes/yankee-example');
    const { spend, attempt, drop } = await claimed('notes/yankee-example', 1);
    const other = await new MinionQueue(engine).add('sync', {}, { delay: 3_600_000 });
    process.env.GBRAIN_CONTEXTUAL_SYNOPSIS_RPM = '1';
    const slot = await acquireLease(engine, `contextual-synopsis:${MODEL}`, other.id, 1);
    const key = `group:${spend.group_id}`;
    const reservations = async () => Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM mcp_spend_reservations WHERE budget_key = $1', [key]))[0]!.n);
    const until = async (done: () => Promise<boolean>, ms = 3_000) => {
      for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 25))) if (await done()) return true;
      return false;
    };
    const run = attempt(20_000);
    try {
      expect(await until(async () => await reservations() > 0)).toBe(true);
      let room: { reservationId: string } | null = null;
      const got = await until(async () => {
        room = await reserveGroup(engine, { budgetKey: key, capCents: 100, estimatedCents: 100, estimateKnown: true, model: MODEL, provider: 'anthropic', jobId: other.id }).catch(() => null);
        return room !== null;
      });
      expect({ got, calls }).toEqual({ got: true, calls: 0 });
      await settle(engine, room!.reservationId, 0);
    } finally {
      await releaseLease(engine, slot.leaseId!);
      const result = await run;
      delete process.env.GBRAIN_CONTEXTUAL_SYNOPSIS_RPM;
      expect(result).toMatchObject({ ok: true, mode_applied: 'per_chunk_synopsis' });
      await engine.executeRaw('DELETE FROM minion_jobs WHERE id = $1', [other.id]);
      await drop();
      await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/yankee-example'`);
    }
    expect(calls).toBe(total);
  }, 60_000);

  test('once one chunk has settled the page at the title tier, its waiting calls are not sent or charged', async () => {
    await seed('notes/tango-example');
    expect(await chunkCount('notes/tango-example')).toBeGreaterThan(2);
    const { spend, attempt, drop } = await claimed('notes/tango-example', 0.3);
    stopReason = 'refusal';
    expect(await attempt(20_000)).toMatchObject({ ok: true, mode_applied: 'title' });
    expect(calls).toBe(1);
    const charged = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM mcp_spend_reservations
      WHERE budget_key = $1 AND model = $2 AND (status IN ('pending','expired') OR actual_cents > 0)`, [`group:${spend.group_id}`, MODEL]);
    expect(Number(charged[0]!.n)).toBe(1);
    await drop();
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/tango-example'`);
  }, 60_000);

  // Runs `before` ahead of the first statement that contains `text`, then restores the engine.
  const beforeQuery = async <T>(text: string, before: () => Promise<unknown>, run: () => Promise<T>): Promise<T> => {
    const { executeRaw } = engine;
    let done = false;
    engine.executeRaw = (async function (this: BrainEngine, ...args: Parameters<typeof executeRaw>) {
      if (!done && args[0].includes(text)) { done = true; await before(); }
      return executeRaw.apply(this, args);
    }) as typeof executeRaw;
    try { return await run(); } finally { engine.executeRaw = executeRaw; expect(done).toBe(true); }
  };

  test('a waiting call is not sent while the chunk that settled the page still releases its lease', async () => {
    await seed('notes/uniform-example');
    const { attempt, drop } = await claimed('notes/uniform-example', 0.3);
    stopReason = 'refusal';
    expect(await beforeQuery('DELETE FROM subagent_rate_leases WHERE id', () => new Promise(resolve => setTimeout(resolve, 1000)), () => attempt(20_000)))
      .toMatchObject({ ok: true, mode_applied: 'title' });
    expect(calls).toBe(1);
    await drop();
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/uniform-example'`);
  }, 60_000);

  test('once one chunk gives up on another job\'s holds, the page\'s other calls are not sent when those holds settle', async () => {
    await seed('notes/victor-example');
    const { spend, attempt, drop } = await claimed('notes/victor-example', 0.5);
    const hold = await reserveGroup(engine, { budgetKey: `group:${spend.group_id}`, capCents: 50, estimatedCents: 49, model: MODEL, provider: 'anthropic' });
    expect(await beforeQuery('FROM minion_lease_pressure_log WHERE job_id', () => settle(engine, hold.reservationId, 0), () => attempt(50).catch(error => error)))
      .toBeInstanceOf(SpendGroupPressureError);
    expect(calls).toBe(0);
    await drop();
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/victor-example'`);
  }, 60_000);

  test('a call that waited longer than a provider slot lasts is sent only once it has a live slot again', async () => {
    await seed('notes/whiskey-example');
    const total = await chunkCount('notes/whiskey-example');
    const { attempt, drop, jobId } = await claimed('notes/whiskey-example', 0.3);
    const other = await new MinionQueue(engine).add('sync', {}, { delay: 3_600_000 });
    const key = `contextual-synopsis:${MODEL}`;
    const sent: Array<{ own: number; live: number }> = [];
    let freed: Promise<void> | null = null;
    process.env.GBRAIN_CONTEXTUAL_SYNOPSIS_RPM = process.env.GBRAIN_CONTEXTUAL_CHUNK_CONCURRENCY = '2';
    afterCall = async () => {
      const [row] = await engine.executeRaw<{ own: number; live: number }>(
        'SELECT count(*) FILTER (WHERE owner_job_id = $2)::int AS own, count(*)::int AS live FROM subagent_rate_leases WHERE key = $1 AND expires_at > now()', [key, jobId]);
      sent.push({ own: Number(row!.own), live: Number(row!.live) });
      if (sent.length > 1) return;
      // The slots this page took are a minute old and another worker has taken both. It gives one back later.
      await engine.executeRaw(`UPDATE subagent_rate_leases SET expires_at = now() - interval '1 second' WHERE key = $1`, [key]);
      const taken = [await acquireLease(engine, key, other.id, 2), await acquireLease(engine, key, other.id, 2)];
      expect(taken.map(t => t.acquired)).toEqual([true, true]);
      freed = new Promise(resolve => setTimeout(resolve, 1500)).then(() => releaseLease(engine, taken[0]!.leaseId!));
    };
    try {
      expect(await attempt(20_000)).toMatchObject({ ok: true, mode_applied: 'per_chunk_synopsis' });
    } finally { afterCall = null; delete process.env.GBRAIN_CONTEXTUAL_SYNOPSIS_RPM; delete process.env.GBRAIN_CONTEXTUAL_CHUNK_CONCURRENCY; await freed; }
    expect(calls).toBe(total);
    expect(sent.slice(1)).toEqual(Array.from({ length: total - 1 }, () => ({ own: 1, live: 2 })));
    await engine.executeRaw('DELETE FROM minion_jobs WHERE id = $1', [other.id]);
    await drop();
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/whiskey-example'`);
  }, 60_000);

  test('a page never gives up on its own calls, even when one takes longer than the wait', async () => {
    await seed('notes/iota-example');
    const total = await chunkCount('notes/iota-example');
    const { attempt, drop } = await claimed('notes/iota-example', 0.5);
    afterCall = () => new Promise(resolve => setTimeout(resolve, 300));
    try {
      expect(await attempt(100)).toMatchObject({ ok: true, mode_applied: 'per_chunk_synopsis' });
    } finally { afterCall = null; }
    expect(calls).toBe(total);
    await drop();
  }, 60_000);

  /** Makes `change` while the page's first call waits for another job's hold. The call took a hold once the wait ended, sent nothing, and gave the hold back. */
  const whileWaiting = async (slug: string, change: () => Promise<unknown>) => {
    const { spend, attempt, holdCap, drop } = await claimed(slug, 0.5);
    calls = embedSizes.length = 0;
    const blocked = holdCap(1500);
    const result = attempt(20_000).catch(error => error as Error);
    await new Promise(resolve => setTimeout(resolve, 700));
    await change();
    await blocked;
    const outcome = await result;
    expect({ calls, embedSizes }).toEqual({ calls: 0, embedSizes: [] });
    const holds = await engine.executeRaw<{ status: string; cents: number }>('SELECT status, actual_cents::float8 AS cents FROM mcp_spend_reservations WHERE budget_key = $1 AND job_id IS NOT NULL', [`group:${spend.group_id}`]);
    expect(holds.length).toBeGreaterThan(0);
    expect(holds.filter(h => h.status !== 'settled' || Number(h.cents) !== 0)).toEqual([]);
    await drop();
    return outcome;
  };

  test('a page deleted while its call waits is not sent', async () => {
    await seed('notes/lambda-example');
    expect(await whileWaiting('notes/lambda-example', () => engine.softDeletePage('notes/lambda-example', { sourceId: 'default' })))
      .toMatchObject({ skip_reason: 'soft_deleted', chunks_embedded: 0 });
  }, 60_000);

  test('a page marked embed_skip while its call waits is not sent', async () => {
    await seed('notes/mu-example');
    expect(await whileWaiting('notes/mu-example', () => engine.executeRaw(`UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"embed_skip": true}'::jsonb WHERE slug = 'notes/mu-example'`)))
      .toMatchObject({ skip_reason: 'embed_skip', chunks_embedded: 0 });
  }, 60_000);

  test('a page put on hold for the owner\'s approval while its call waits is not sent', async () => {
    await seed('notes/upsilon-example');
    const page = (await engine.getPage('notes/upsilon-example', { sourceId: 'default' }))!;
    expect(await whileWaiting('notes/upsilon-example', () => engine.holdPageEmbedding(page.id, 'archive_backfill')))
      .toMatchObject({ skip_reason: 'budget_limited', chunks_embedded: 0 });
    await engine.executeRaw('DELETE FROM page_embedding_budget WHERE page_id = $1', [page.id]);
    expect(await whileWaiting('notes/upsilon-example', () => engine.executeRaw(`UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"call_import": {"embedding_hold": "call_import"}}'::jsonb WHERE id = $1`, [page.id])))
      .toMatchObject({ skip_reason: 'budget_limited', chunks_embedded: 0 });
    await engine.executeRaw('DELETE FROM pages WHERE id = $1', [page.id]);
  }, 60_000);

  test('text taken off a page while its call waits is not sent', async () => {
    await seed('notes/nu-example');
    expect(await whileWaiting('notes/nu-example', () => importFromContent(engine, 'notes/nu-example', body('notes/nu-example', 4), { sourceId: 'default', noEmbed: true }))).toBeInstanceOf(Error);
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/nu-example'`);
  }, 60_000);

  test('a page whose source is archived or taken off the synopsis tier while its call waits is not sent', async () => {
    await seed('notes/omicron-example');
    try {
      expect(await whileWaiting('notes/omicron-example', () => engine.executeRaw(`UPDATE sources SET archived = true WHERE id = 'default'`)))
        .toMatchObject({ skip_reason: 'source_archived', chunks_embedded: 0 });
      await engine.executeRaw(`UPDATE sources SET archived = false WHERE id = 'default'`);
      expect(await whileWaiting('notes/omicron-example', () => engine.executeRaw(`UPDATE sources SET contextual_retrieval_mode = 'none' WHERE id = 'default'`))).toBeInstanceOf(Error);
    } finally { await engine.executeRaw(`UPDATE sources SET archived = false, contextual_retrieval_mode = NULL WHERE id = 'default'`); }
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/omicron-example'`);
  }, 60_000);

  test('chunks a purge takes off a page without moving its revision are not sent', async () => {
    await seed('notes/pi-example');
    expect(await whileWaiting('notes/pi-example', () => engine.transaction(async tx => {
      await tx.executeRaw(`DELETE FROM content_chunks WHERE chunk_index = 1 AND page_id = (SELECT id FROM pages WHERE slug = 'notes/pi-example')`);
      await tx.executeRaw(`UPDATE pages SET text_projection_revision = NULL WHERE slug = 'notes/pi-example'`);
    }))).toBeInstanceOf(Error);
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/pi-example'`);
  }, 60_000);

  test('turning contextual retrieval off while a call waits sends nothing', async () => {
    await seed('notes/rho-example');
    try {
      expect(await whileWaiting('notes/rho-example', () => engine.setConfig('search.contextual_retrieval_disabled', 'true'))).toBeInstanceOf(Error);
    } finally { await engine.unsetConfig('search.contextual_retrieval_disabled'); }
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/rho-example'`);
  }, 60_000);

  test('settings that cannot be read when a call stops waiting send nothing', async () => {
    await seed('notes/tau-example');
    await engine.executeRaw(`UPDATE sources SET contextual_retrieval_mode = 'per_chunk_synopsis' WHERE id = 'default'`);
    const { getAllConfig, getConfig } = engine;
    try {
      expect(await whileWaiting('notes/tau-example', async () => {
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
    expect(await attempt(20_000)).toMatchObject({ skip_reason: 'embed_skip', chunks_embedded: 0 });
    expect({ calls, embedSizes }).toEqual({ calls: 0, embedSizes: [] });
    await drop();
  }, 60_000);

  test('an edit that leaves the text alone does not restart a page that waits', async () => {
    await seed('notes/xi-example');
    const { attempt, holdCap, drop } = await claimed('notes/xi-example', 0.5);
    const blocked = holdCap(1500);
    const result = attempt(20_000);
    await new Promise(resolve => setTimeout(resolve, 700));
    await engine.executeRaw(`UPDATE pages SET knowledge_revision = gen_random_uuid(), text_projection_revision = NULL WHERE slug = 'notes/xi-example'`);
    await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE slug = 'notes/xi-example'`);
    expect(await result).toMatchObject({ ok: true, mode_applied: 'per_chunk_synopsis' });
    await blocked;
    await drop();
  }, 60_000);

  test('turning embedding off while a call waits sends nothing', async () => {
    await seed('notes/kappa-example');
    try {
      expect(await whileWaiting('notes/kappa-example', () => engine.setConfig('embedding_disabled', 'true'))).toMatchObject({ skip_reason: 'embedding_disabled', chunks_embedded: 0 });
    } finally { await engine.unsetConfig('embedding_disabled'); }
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/kappa-example'`);
  }, 60_000);

  test('a rejected key after the page waited out spend pressure fails the job instead of delaying it', async () => {
    await seed('notes/eta-example');
    const { attempt, holdCap, drop } = await claimed('notes/eta-example', 0.5);
    let blocked: Promise<unknown> | null = null;
    afterCall = async () => {
      if (blocked) throw Object.assign(new Error('invalid x-api-key'), { status: 401 });
      blocked = holdCap(300);
    };
    try {
      expect(await attempt(2_000).catch(error => error)).toBeInstanceOf(UnrecoverableError);
    } finally { afterCall = null; }
    await blocked;
    await drop();
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/eta-example'`);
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

    // The row as a version before #13113 left it: completed at the title tier with no kind recorded.
    await engine.executeRaw(`UPDATE minion_jobs SET result = result - 'fallback_kind' WHERE id = $1`, [first.run!.job_ids[0]]);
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

describe('#13113 a chat call that waits for room under a cap', () => {
  const answer = { text: 'ok', content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 } };
  const ask = async (waitMs: number, abort?: AbortController) => {
    const settled: Array<AIInvocationUsage | null> = [];
    let sent = 0;
    const transport = __setChatTransportForTests as unknown as (fn: unknown) => void;
    transport(null);
    __setGenerateTextTransportForTests((async ({ abortSignal }: { abortSignal: AbortSignal }) => {
      abortSignal.throwIfAborted();
      sent++;
      return answer;
    }) as never);
    try {
      const result = await withAIInvocationGuard(async () => {
        await new Promise(resolve => setTimeout(resolve, waitMs));
        return { settle: async usage => { settled.push(usage); } };
      }, () => chat({ model: MODEL, messages: [{ role: 'user', content: 'Hello.' }], maxTokens: 10, timeoutMs: 100, abortSignal: abort?.signal })).catch(e => e as Error);
      return { result, settled, sent };
    } finally { __setGenerateTextTransportForTests(null); }
  };

  test('starts its own timeout when it is sent, not while it waits', async () => {
    const { result, sent } = await ask(250);
    expect(result).toMatchObject({ text: 'ok' });
    expect(sent).toBe(1);
  });

  test('is charged nothing when its job is cancelled before it is sent', async () => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(new Error('job cancelled')), 20);
    const { settled, sent } = await ask(60, abort);
    expect(sent).toBe(0);
    expect(settled).toEqual([{ inputTokens: 0, outputTokens: 0 }]);
  });
});
