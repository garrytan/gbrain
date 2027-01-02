/**
 * #12168 / #12167: a lost database connection is never the write's own failure, whatever code reports it.
 *
 * - A publication that loses its connection is queued again and published by a later claim. The persistence classifier
 *   knew ECONNRESET, CONNECTION_CLOSED and CONNECTION_ENDED only, so the same loss under another code ended the
 *   accepted write `failed`/`storage_error`.
 * - An embedding effect's attempts bound provider calls. A claim that lost its connection before the provider was called
 *   spent one anyway, so five drops ended the effect `embedding_attempts_exhausted` with the provider never called.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { invokeAI, withAIInvocationGuard } from '../src/core/ai/invocation-guard.ts';
import { MAX_RATE_LIMIT_RETRIES } from '../src/core/embed-retry.ts';
import { installPageProjection, readProjectionSnapshot } from '../src/core/page-state/projections.ts';
import { estimateCostFromChars } from '../src/core/embedding-pricing.ts';
import { PAGE_EMBED_CAP_KEY, planPageEmbedding } from '../src/core/page-embedding-budget.ts';
import { PAGE_INLINE_MAX_BYTES } from '../src/core/page-size-policy.ts';
import { SEGMENTED_EMBED_BATCH_ROWS } from '../src/core/page-body/segmented-embedding.ts';
import { publishMutation } from '../src/core/persistence/coordinator.ts';
import { runPersistenceEffects } from '../src/core/persistence/effects.ts';
import { localHostId } from '../src/core/persistence/identity.ts';
import { claimNextWrite, getWriteRequestById } from '../src/core/persistence/journal.ts';
import { transientDatabaseFailure } from '../src/core/persistence/transient-retry.ts';
import { freshBrainFactory, requestFixture } from './helpers/persistence-request-fixture.ts';
import { segmentPage } from './helpers/segmented-chunks-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

/** postgres.js puts the server's address on every connection error it raises itself, and tags a raw socket error with the query it rejected. */
const driverError = (code: string) => Object.assign(new Error(`write ${code} 192.0.2.1:5432`), { code, errno: code, address: '192.0.2.1', port: 5432 });
const LOST: Array<[string, () => Error]> = [
  ...['ECONNRESET', 'CONNECTION_CLOSED', 'ECONNABORTED', 'CONNECTION_DESTROYED', 'CONNECT_TIMEOUT', 'CONNECTION_STUCK', 'CONNECTION_DESYNC'].map((code): [string, () => Error] => [code, () => driverError(code)]),
  ['EPIPE', () => Object.defineProperties(Object.assign(new Error('write EPIPE'), { code: 'EPIPE', syscall: 'write' }), { query: { value: 'SELECT 1' } })],
  ['a vanished local socket', () => Object.assign(new Error('connect ENOENT /tmp/.s.PGSQL.5432'), { code: 'ENOENT', syscall: 'connect' })],
  ['EAI_AGAIN', () => Object.assign(new Error('getaddrinfo EAI_AGAIN db.example.invalid'), { code: 'EAI_AGAIN', syscall: 'getaddrinfo' })],
];

test('a pipe closed by a child process, a missing file and a name that does not resolve are not lost database connections', () => {
  expect(transientDatabaseFailure(Object.assign(new Error('ENOENT: no such file or directory, open'), { code: 'ENOENT', syscall: 'open' }))).toBe(false);
  expect(transientDatabaseFailure(Object.assign(new Error('write EPIPE'), { code: 'EPIPE', syscall: 'write' }))).toBe(false);
  expect(transientDatabaseFailure(Object.assign(new Error('getaddrinfo ENOTFOUND db.example.invalid'), { code: 'ENOTFOUND', syscall: 'getaddrinfo' }))).toBe(false);
});

for (const kind of testBackends()) describe(`a lost database connection [${kind}]`, () => {
  let factory: Awaited<ReturnType<typeof freshBrainFactory>>;
  let scratch: string;
  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'gbrain-connection-loss-'));
    factory = await freshBrainFactory(kind, process.env.DATABASE_URL);
  }, 120_000);
  afterAll(async () => {
    await factory?.dispose();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });
  const check = (name: string, fn: (engine: BrainEngine) => Promise<void>) => test(name, async () => {
    const engine = await factory.fresh();
    await withEnv({ GBRAIN_HOME: scratch, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => fn(engine));
  }, 120_000);

  for (const [code, make] of LOST) check(`${code} during a publication: the write is queued again and the next claim commits it`, async engine => {
    const requests = await requestFixture(engine);
    const admitted = await requests.admit('kept');
    await publishMutation(engine, (await claimNextWrite(engine, localHostId()))!, { observedRevision: null, apply: async () => { throw make(); } }, localHostId());
    expect(await getWriteRequestById(engine, admitted.id)).toMatchObject({ state: 'queued', blocked_reason: 'database_contention', error_code: null });
    expect((await requests.publish(admitted)).state).toBe('committed');
    expect((await engine.getPage('kept', { sourceId: requests.sourceId }))!.compiled_truth).toBe('kept');
  });

  /** A committed page with one due embedding effect; `pass` runs one effect pass over it. */
  async function embeddingEffect(engine: BrainEngine, shape: 'inline' | 'segmented' | 'large' | 'large-segmented' | 'large-batches' = 'inline', capRatio = 1.5) {
    const batches = shape === 'large-batches', segmented = batches || shape.endsWith('segmented'), large = shape.startsWith('large'), text = large ? 'alice-example met acme-example '.repeat(1000) : 'page';
    const requests = await requestFixture(engine);
    const row = await requests.publish(await requests.admit('page'));
    const [column] = await engine.executeRaw<{ dims: number }>("SELECT atttypmod::int AS dims FROM pg_attribute WHERE attrelid='content_chunks'::regclass AND attname='embedding'");
    const bytes = PAGE_INLINE_MAX_BYTES + 4096;
    if (segmented) await segmentPage(engine, 'page', { sourceId: requests.sourceId, generation: 1, title: 'Example', occurrences: [{ id: 1, byteStart: 0, genFrom: 1, chunks: batches ? Array.from({ length: SEGMENTED_EMBED_BATCH_ROWS + 1 }, (_, i) => ({ text: `row ${i}` })) : [{ text }] }], ...(large ? { bodyBytes: bytes } : {}) });
    else {
      if (large) await engine.putPage('page', { type: 'note', title: 'Example', compiled_truth: 'Notes from the acme-example weekly sync with alice-example. '.repeat(Math.ceil(bytes / 60)), timeline: '', frontmatter: {} }, { sourceId: requests.sourceId });
      await installPageProjection(engine, (await readProjectionSnapshot(engine, 'page', requests.sourceId, { allowUnsealed: true }))!,
        [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: text }], { seal: true });
    }
    if (segmented || large) {
      await engine.executeRaw(`UPDATE persistence_effects e SET revision=p.knowledge_revision, data=jsonb_set(e.data,'{page_id}',to_jsonb(p.id))
        FROM pages p WHERE p.slug='page' AND p.source_id=$2 AND e.request_id=$1::uuid AND e.kind='embedding'`, [row.id, requests.sourceId]);
    }
    const cap = estimateCostFromChars(text.length, 0.13) * capRatio;
    if (large) await engine.setConfig(PAGE_EMBED_CAP_KEY, String(cap));
    /** Another worker's open reservation on the page; its estimated cost. */
    const reserve = async () => {
      const decision = await planPageEmbedding(engine, (await engine.getPage('page', { sourceId: requests.sourceId }))!, [{ chunk_index: 0, chunk_text: text }], { signature: `test:model:${column!.dims}` });
      if (decision.kind !== 'grant') throw new Error(`expected a grant, got ${decision.kind}`);
      return decision.grant.reservedUsd;
    };
    const read = async () => (await engine.executeRaw<{ state: string; error_code: string | null }>(
      "SELECT state,error_code FROM persistence_effects WHERE request_id=$1::uuid AND kind='embedding'", [row.id]))[0]!;
    const spend = async () => (await engine.executeRaw<{ spent_usd: number; reserved_usd: number }>(
      'SELECT b.spent_usd::float8 AS spent_usd, b.reserved_usd::float8 AS reserved_usd FROM page_embedding_budget b JOIN pages p ON p.id=b.page_id WHERE p.source_id=$1', [requests.sourceId]))[0]!;
    const pass = async (opts: { stop?: 'before' | 'during'; drop?: () => Error; dropChecks?: () => Error; dropPolicy?: () => Error; dropAfterReserve?: number; release?: 'lost' | 'reply lost'; reserveReplyLost?: boolean; dropBetween?: () => Error; dropPolicyBetween?: () => Error; dropJobGuardBetween?: () => Error; dropInstall?: () => Error; provider?: () => void } = {}) => {
      await engine.executeRaw("UPDATE persistence_effects SET next_attempt_at=CASE WHEN kind='embedding' THEN now() ELSE now()+interval '1 hour' END WHERE request_id=$1::uuid", [row.id]);
      let embedding = false, calls = 0, reserved = 0;
      const stopping = new AbortController(), stop = () => { stopping.abort(new Error('consumer stopped')); throw stopping.signal.reason; };
      // The first statement after the page's spend was reserved the given number of times loses the connection.
      let down = false;
      const flaky = new Proxy(engine, { get(target, prop) {
        if (prop === 'readPageSnapshot' && opts.drop) return async () => { throw opts.drop!(); };
        if (prop === 'getConfig' && opts.dropPolicy) return async (key: string) => { if (key === 'embedding_disabled') throw opts.dropPolicy!(); return target.getConfig(key); };
        if (prop === 'renewEffectClaim' && opts.dropBetween && calls === 1) return async () => { throw opts.dropBetween!(); };
        // The claim renewal the invocation guard runs right before the request is sent.
        if (prop === 'renewEffectClaim' && opts.dropChecks && embedding) return async () => { throw opts.dropChecks!(); };
        if (prop === 'settlePageEmbeddingReservation' && opts.release) return async (...args: Parameters<BrainEngine['settlePageEmbeddingReservation']>) => {
          if (opts.release === 'reply lost') await target.settlePageEmbeddingReservation(...args);
          throw dropped();
        };
        if (prop === 'reservePageEmbedding' && opts.reserveReplyLost) return async (...args: Parameters<BrainEngine['reservePageEmbedding']>) => { await target.reservePageEmbedding(...args); throw dropped(); };
        // The transaction that would save the vectors the provider was just paid for.
        if (prop === 'transaction' && opts.dropInstall && calls === 1) return async () => { throw opts.dropInstall!(); };
        if (prop === 'getConfig' && opts.dropPolicyBetween && calls === 1) return async (key: string) => { if (key === 'embedding_disabled') throw opts.dropPolicyBetween!(); return target.getConfig(key); };
        const value = Reflect.get(target, prop, target);
        if (opts.dropAfterReserve && typeof value === 'function' && prop !== 'withReservedConnection') return async (...args: unknown[]) => {
          if (down) { down = false; throw dropped(); }
          const out = await value.apply(target, args);
          if (prop === 'reservePageEmbedding' && ++reserved === opts.dropAfterReserve) down = true;
          return out;
        };
        return typeof value === 'function' ? value.bind(target) : value;
      } });
      const run = () => runPersistenceEffects(flaky, { engine: engine.kind, embedding_disabled: false }, { hostId: localHostId(), limit: 1, signal: stopping.signal,
        embedding: { signature: `test:model:${column!.dims}`, model: 'test:model',
          embed: async (texts: string[]) => {
            embedding = true;
            if (opts.stop === 'before') stopping.abort(new Error('consumer stopped'));
            const send = () => invokeAI({ operation: 'embed', kind: 'embedding', model: 'test:model' }, async () => { calls++; if (opts.stop === 'during') stop(); opts.provider?.(); return texts.map(() => new Float32Array(column!.dims).fill(0.1)); }, () => null);
            if (opts.dropBetween || opts.dropPolicyBetween || opts.dropJobGuardBetween) await send();
            return send();
          } } });
      // A spend guard the effect inherits from the job that woke it; it runs after the effect's own checks.
      if (opts.dropJobGuardBetween) await withAIInvocationGuard(async () => { if (calls === 1) throw opts.dropJobGuardBetween!(); return { settle: async () => {} }; }, run);
      else await run();
      return { calls, ...await read() };
    };
    /** Attempts spent so far of the page's allowance. */
    const attempts = async () => (await engine.executeRaw<{ n: number }>(
      "SELECT attempts-COALESCE((data->>'embedding_attempt_base')::int,0) AS n FROM persistence_effects WHERE request_id=$1::uuid AND kind='embedding'", [row.id]))[0]!.n;
    /** Saves a fact with the page, which the effect embeds before the page itself. */
    const saveFact = async () => {
      await engine.setConfig('embedding_model', 'test:model');
      await engine.setConfig('embedding_dimensions', String(column!.dims));
      await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, fact, kind, source)
        VALUES ($1, 'page', 'page', 1, 'alice-example met acme-example', 'fact', 'test')`, [requests.sourceId]);
    };
    return { pass, spend, attempts, reserve, cap, saveFact };
  }
  const dropped = () => driverError('CONNECTION_CLOSED');

  check('drops before the provider call never spend an embedding attempt; the page embeds once the database is back', async engine => {
    const { pass } = await embeddingEffect(engine);
    for (let i = 0; i < MAX_RATE_LIMIT_RETRIES + 2; i++) expect(await pass({ drop: dropped })).toMatchObject({ calls: 0, state: 'queued' });
    expect(await pass()).toEqual({ calls: 1, state: 'committed', error_code: null });
  });

  for (const shape of ['inline', 'segmented'] as const) check(`drops in the checks right before the request are not charged either (${shape} page)`, async engine => {
    const { pass } = await embeddingEffect(engine, shape);
    for (let i = 0; i < MAX_RATE_LIMIT_RETRIES + 2; i++) expect(await pass({ dropChecks: dropped })).toMatchObject({ calls: 0, state: 'queued' });
    expect(await pass()).toEqual({ calls: 1, state: 'committed', error_code: null });
  });

  for (const shape of ['inline', 'segmented', 'large'] as const) check(`a process stopped before the provider was asked spends no attempt; one stopped after is charged (${shape} page)`, async engine => {
    const { pass, attempts, spend } = await embeddingEffect(engine, shape);
    for (let i = 0; i < MAX_RATE_LIMIT_RETRIES + 2; i++) expect(await pass({ stop: 'before' })).toMatchObject({ calls: 0, state: 'queued', error_code: 'embedding_aborted' });
    expect(await attempts()).toBe(0);
    if (shape === 'large') expect((await spend()).reserved_usd).toBe(0);
    expect(await pass({ stop: 'during' })).toMatchObject({ calls: 1, state: 'queued' });
    expect(await attempts()).toBe(1);
    if (shape !== 'large') expect(await pass()).toEqual({ calls: 1, state: 'committed', error_code: null });
  });

  check('a drop after the page\'s facts were paid for is charged, so the same facts are never bought without end', async engine => {
    const { pass, attempts, saveFact } = await embeddingEffect(engine);
    await saveFact();
    let paid = 0;
    for (let i = 0; i < MAX_RATE_LIMIT_RETRIES + 3; i++) paid += (await pass({ dropInstall: dropped })).calls;
    expect(await attempts()).toBeGreaterThanOrEqual(MAX_RATE_LIMIT_RETRIES);
    expect(paid).toBeLessThanOrEqual(MAX_RATE_LIMIT_RETRIES);
  });

  check('drops in the checks right before the page\'s facts are sent are not charged', async engine => {
    const { pass, attempts, saveFact } = await embeddingEffect(engine);
    await saveFact();
    for (let i = 0; i < MAX_RATE_LIMIT_RETRIES + 2; i++) expect(await pass({ dropChecks: dropped })).toMatchObject({ calls: 0, state: 'queued' });
    expect(await attempts()).toBeLessThanOrEqual(0);
    expect(await pass()).toEqual({ calls: 2, state: 'committed', error_code: null });
  });

  check('a drop between two requests for the page\'s facts books nothing on the page itself, of which nothing was sent (large page)', async engine => {
    const { pass, spend, saveFact } = await embeddingEffect(engine, 'large');
    await saveFact();
    expect(await pass({ dropPolicyBetween: dropped })).toMatchObject({ calls: 1, state: 'queued' });
    expect(await spend()).toEqual({ spent_usd: 0, reserved_usd: 0 });
  });

  for (const [shape, opts] of [['large', { dropAfterReserve: 1 }], ['large', { dropChecks: dropped }], ['large-segmented', { dropChecks: dropped }]] as const) check(
    `a drop after the page's spend was reserved gives the reservation back each time (${shape} page, ${Object.keys(opts)[0]})`, async engine => {
      const { pass, spend } = await embeddingEffect(engine, shape);
      for (let i = 0; i < MAX_RATE_LIMIT_RETRIES + 2; i++) {
        expect(await pass(opts)).toMatchObject({ calls: 0, state: 'queued' });
        expect(await spend()).toEqual({ spent_usd: 0, reserved_usd: 0 });
      }
      expect(await pass()).toEqual({ calls: 1, state: 'committed', error_code: null });
    });

  for (const shape of ['large', 'large-segmented'] as const) for (const [what, opts] of [['the release', { dropChecks: dropped, release: 'lost' }], ['the reply to the reservation', { reserveReplyLost: true }]] as const) check(
    `an attempt that lost ${what} is charged and retried, so held spend cannot pile up without bound (${shape} page)`, async engine => {
      const { pass, attempts } = await embeddingEffect(engine, shape, 10);
      for (let i = 1; i <= MAX_RATE_LIMIT_RETRIES; i++) {
        expect(await pass(opts)).toMatchObject(i < MAX_RATE_LIMIT_RETRIES ? { calls: 0, state: 'queued' } : { calls: 0, state: 'failed', error_code: 'embedding_attempts_exhausted' });
        expect(await attempts()).toBe(i);
      }
    });

  for (const shape of ['large', 'large-segmented'] as const) check(`a release whose reply is lost is not sent again, so another reservation on the page keeps its hold (${shape} page)`, async engine => {
    const { pass, spend, reserve } = await embeddingEffect(engine, shape, 10);
    const other = await reserve();
    await pass({ dropChecks: dropped, release: 'reply lost' });
    expect((await spend()).reserved_usd).toBeCloseTo(other, 12);
  });

  for (const shape of ['large', 'large-segmented'] as const) for (const at of ['dropPolicyBetween', 'dropBetween'] as const) check(`a drop between two requests of one batch books the batch, so a retry cannot pass the page's cap (${shape} page, ${at})`, async engine => {
    const { pass, spend, cap } = await embeddingEffect(engine, shape);
    expect(await pass({ [at]: () => driverError('ECONNABORTED') })).toMatchObject({ calls: 1, state: 'queued' });
    expect((await spend()).spent_usd).toBeGreaterThan(0);
    expect(await pass()).toMatchObject({ calls: 0, state: 'committed' });
    const { spent_usd, reserved_usd } = await spend();
    expect(spent_usd + reserved_usd).toBeLessThanOrEqual(cap);
  });

  check('a provider whose own connection resets still releases the reservation, as before', async engine => {
    const { pass, spend } = await embeddingEffect(engine, 'large');
    expect(await pass({ provider: () => { throw driverError('ECONNRESET'); } })).toMatchObject({ calls: 1, state: 'queued' });
    expect(await spend()).toEqual({ spent_usd: 0, reserved_usd: 0 });
  });

  check('a drop before a later batch gives the batch reservation back and charges the attempt; the next one finishes the page', async engine => {
    const { pass, spend, attempts } = await embeddingEffect(engine, 'large-batches');
    expect(await pass({ dropAfterReserve: 2 })).toMatchObject({ calls: 1, state: 'queued' });
    const { spent_usd, reserved_usd } = await spend();
    expect(spent_usd).toBeGreaterThan(0);
    expect(reserved_usd).toBe(0);
    expect(await attempts()).toBe(1);
    expect(await pass()).toEqual({ calls: 1, state: 'committed', error_code: null });
  });

  check('a renewal that drops between two requests of one batch is charged and retried, within the attempts (segmented page)', async engine => {
    const { pass, attempts } = await embeddingEffect(engine, 'segmented');
    expect(await pass({ dropBetween: dropped })).toMatchObject({ calls: 1, state: 'queued' });
    expect(await attempts()).toBe(1);
    expect(await pass()).toEqual({ calls: 1, state: 'committed', error_code: null });
  });

  for (const shape of ['large', 'large-segmented'] as const) check(`a job's own spend guard that loses the database between two requests ends the effect, so the released batch is not bought again (${shape} page)`, async engine => {
    const { pass } = await embeddingEffect(engine, shape);
    expect(await pass({ dropJobGuardBetween: dropped })).toMatchObject({ calls: 1, state: 'failed', error_code: 'embedding_budget_refused' });
  });

  check('renewals that keep dropping between requests end the effect at its attempts', async engine => {
    const { pass } = await embeddingEffect(engine, 'segmented');
    for (let i = 1; i <= MAX_RATE_LIMIT_RETRIES; i++) expect(await pass({ dropBetween: dropped })).toMatchObject(
      i < MAX_RATE_LIMIT_RETRIES ? { calls: 1, state: 'queued' } : { calls: 1, state: 'failed', error_code: 'embedding_attempts_exhausted' });
  });

  check('drops in the policy read are not charged either', async engine => {
    const { pass } = await embeddingEffect(engine);
    for (let i = 0; i < MAX_RATE_LIMIT_RETRIES + 2; i++) expect(await pass({ dropPolicy: dropped })).toMatchObject({ calls: 0, state: 'queued', error_code: 'embedding_storage_unavailable' });
    expect(await pass()).toEqual({ calls: 1, state: 'committed', error_code: null });
  });

  for (const at of ['drop', 'dropPolicy', 'dropChecks'] as const) check(`a statement timeout before the provider call stays charged, so it cannot retry forever (${at})`, async engine => {
    const { pass } = await embeddingEffect(engine);
    const timedOut = () => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    for (let i = 1; i <= MAX_RATE_LIMIT_RETRIES; i++) expect(await pass({ [at]: timedOut })).toMatchObject(
      i < MAX_RATE_LIMIT_RETRIES ? { calls: 0, state: 'queued' } : { calls: 0, state: 'failed', error_code: 'embedding_attempts_exhausted' });
  });

  check('drops in between do not lift the bound on a provider that keeps failing', async engine => {
    const { pass } = await embeddingEffect(engine);
    for (let i = 1; i <= MAX_RATE_LIMIT_RETRIES; i++) {
      expect(await pass({ drop: dropped })).toMatchObject({ calls: 0, state: 'queued' });
      expect(await pass({ provider: () => { throw new Error('the provider failed this batch'); } })).toMatchObject(
        i < MAX_RATE_LIMIT_RETRIES ? { calls: 1, state: 'queued' } : { calls: 1, state: 'failed', error_code: 'embedding_attempts_exhausted' });
    }
  });

  check('a drop after the provider was called is charged, so a paid call is never repeated without bound', async engine => {
    const { pass } = await embeddingEffect(engine);
    for (let i = 1; i <= MAX_RATE_LIMIT_RETRIES; i++) expect(await pass({ provider: () => { throw dropped(); } })).toMatchObject(
      i < MAX_RATE_LIMIT_RETRIES ? { calls: 1, state: 'queued' } : { calls: 1, state: 'failed', error_code: 'embedding_attempts_exhausted' });
  });
});
