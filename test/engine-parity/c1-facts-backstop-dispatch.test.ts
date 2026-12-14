/**
 * C1 item 3 (ruling -18 C, E): the facts-backstop effect dispatch (`dispatchFactsBackstopEffect`,
 * src/core/persistence/effect-facts.ts) runs on typed members on every arm (PGLite always; Postgres with DATABASE_URL;
 * Rust through test/engine-parity/harness.ts), so a Rust brain hands a page's extraction to its job instead of refusing.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the dispatch transaction asks for a synchronous commit (`requireSynchronousCommit`), reads its write
 *    request (`readWriteRequestById`), checks the local writer's slug fence (`readWriterSlugFence`) and locks its
 *    effect row (`lockEffectRow`). It sends no `executeRaw`. On the SQL engines each member sends the statement and
 *    parameters the dispatch sent at d869ed085e (frozen below with their sha256), in the same order, inside the same
 *    transaction. An effect settles the same way on every arm: queued to a facts-absorb job, skipped as
 *    `extraction_disabled`, or skipped as `superseded`.
 *  - Regression: the dispatch sent the four statements through `executeRaw`, which the Rust engine never serves
 *    (engine_capability_missing, raw_sql, first at the synchronous-commit line). A Rust brain failed every
 *    facts-backstop effect, so no put_page ever got its facts extracted.
 *  - Why existing coverage misses it: persistence-facts-backstop runs PGLite only; c1-effect-pass-served writes a page
 *    too short for the backstop, so its pass never reached this dispatch.
 *  - Seam: the SQL capture wraps the dispatch transaction's own lane (Postgres `runUnsafe`, the PGLite transaction
 *    handle's `query`) and records the `executeRaw` calls effect-facts.ts makes on that transaction itself (its stack
 *    frame); both are restored after the case. The
 *    narrowed-grant case sets the grant by SQL, so it runs on the SQL arms only. Everything else is real engines.
 *
 * Strict: a typed `engine_capability_missing` from any parity call fails the case.
 * Named limit (Rust only): the pass's embedding effect refuses at `readSegmentedEmbedPage` and stays queued, as in
 * c1-effect-pass-served; this file reads only the facts-backstop effect.
 */
import { describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { submissionAuthority } from '../../src/core/persistence/authority.ts';
import { admitWrite, claimNextWrite } from '../../src/core/persistence/journal.ts';
import { localHostId, registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { preparePageMutation } from '../../src/core/persistence/page-prepare.ts';
import { publishMutation } from '../../src/core/persistence/coordinator.ts';
import { runPersistenceEffects } from '../../src/core/persistence/effects.ts';
import { claimPersistenceEffect } from '../../src/core/persistence/effect-journal.ts';
import { dispatchFactsBackstopEffect } from '../../src/core/persistence/effect-facts.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { LATEST_SCHEMA_VERSION } from '../../src/core/schema-migrations/latest.generated.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { parityArms, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';

const { arms, resetArm } = parityArms(testBackends());
const SOURCE = 'default';
const SLUG = 'notes/example';
const CONTENT = `---\ntype: note\ntitle: Field notes\n---\n\n${'A useful substantive record of this project and its current status. '.repeat(4)}`;
const configFor = (backend: ParityBackend) => ({ engine: backend, embedding_disabled: true }) as unknown as GBrainConfig;

/** The four statements the dispatch sent through executeRaw at d869ed085e, verbatim. */
const FROZEN = {
  synchronousCommit: "SELECT set_config('synchronous_commit','on',true)",
  requestById: 'SELECT * FROM persistence_requests WHERE id=$1::uuid',
  writerFence: "SELECT grant_ceiling->'slugPrefixes' AS prefixes FROM persistence_local_writers WHERE id=$1::uuid",
  lockEffect: 'SELECT * FROM persistence_effects WHERE id=$1 FOR UPDATE',
};
/** sha256 of the four statements joined by newlines. */
const FROZEN_SHA = '9ac61db581cffa46ec5d6d2845a36a4c742aca927adb3a83a99228d1fc3f1c59';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

async function withHome<T>(run: () => Promise<T>): Promise<T> {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-facts-dispatch-')));
  try { return await withEnv({ GBRAIN_HOME: home }, run); }
  finally { rmSync(home, { recursive: true, force: true }); }
}

/** A local CLI put_page of CONTENT, admitted, claimed and published; resolves the committed request and its writer. */
async function cliPutPage(engine: BrainEngine, backend: ParityBackend): Promise<{ requestId: string; writerId: string }> {
  const config = configFor(backend);
  await engine.setConfig('version', String(LATEST_SCHEMA_VERSION));
  const writer = await registerLocalWriter(engine, 'cli');
  const incarnation = String((await engine.readSourceState(SOURCE))!.incarnation);
  const ctx = { engine, config, dryRun: false, remote: false, sourceId: SOURCE, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
  const authority = await submissionAuthority(ctx, 'put_page', SOURCE, incarnation, SLUG);
  await admitWrite(engine, { principal: authority.principal, authority, operation: 'put_page', sourceId: SOURCE, sourceIncarnation: incarnation,
    slug: SLUG, pageId: null, requestId: randomUUID(), callerIntent: { content: CONTENT }, intent: { content: CONTENT } } as never);
  const row = (await claimNextWrite(engine, localHostId()))!;
  const committed = await publishMutation(engine, row, await preparePageMutation(engine, row, config)) as { id: string };
  return { requestId: committed.id, writerId: writer.id };
}

const factsEffect = async (engine: BrainEngine, requestId: string) => {
  const e = (await engine.readRequestEffects(requestId)).find(x => x.kind === 'facts-backstop');
  return e ? { state: e.state, error_code: e.error_code, outcome: e.outcome } : null;
};

/** A put, then whatever `between` does, then one effect pass; the facts-backstop effect before and after, and its job. */
async function scenario(between: (engine: BrainEngine) => Promise<void>) {
  const seen: Record<string, unknown> = {};
  for (const arm of arms()) {
    await resetArm(arm);
    const { engine, backend } = arm;
    seen[backend] = await withHome(async () => {
      try {
        const { requestId } = await cliPutPage(engine, backend);
        const before = await factsEffect(engine, requestId);
        await between(engine);
        const pass = await runPersistenceEffects(engine, configFor(backend), { hostId: localHostId() })
          .then(n => ({ ran: n > 0 }), (error: unknown) => ({ error: { code: (error as { code?: string }).code, message: (error as Error).message } }));
        const after = await factsEffect(engine, requestId);
        return { before, pass, after };
      } finally { await disposePersistenceConsumer(engine); }
    });
  }
  return seen as Record<string, { before: unknown; pass: unknown; after: { state: string; error_code: string | null; outcome: Record<string, unknown> } | null }>;
}

test('the frozen statements are the d869ed085e literals', () => {
  expect(sha(Object.values(FROZEN).join('\n'))).toBe(FROZEN_SHA);
});

describe('engine parity: the facts-backstop dispatch', () => {
  test('an eligible put hands its extraction to a facts-absorb job on every arm', async () => {
    const seen = await scenario(async () => {});
    const sql = seen.pglite;
    expect(sql.before).toEqual({ state: 'queued', error_code: null, outcome: null });
    expect(sql.after).toEqual({ state: 'committed', error_code: null, outcome: { facts: 'queued', job_id: expect.any(Number) } });
    if ('postgres' in seen) expect(seen.postgres).toEqual(sql);
    if (rustArmRequested()) {
      expect(seen.rust.before).toEqual(sql.before);
      expect(seen.rust.after).toEqual(sql.after);
      expect(seen.rust.pass).toEqual(sql.pass);
    }
  }, 120_000);

  test('extraction turned off before the pass settles the effect as skipped on every arm', async () => {
    const seen = await scenario(engine => engine.setConfig('facts.extraction_enabled', 'false'));
    const sql = seen.pglite;
    expect(sql.after).toEqual({ state: 'committed', error_code: null, outcome: { facts: 'skipped', reason: 'extraction_disabled' } });
    if ('postgres' in seen) expect(seen.postgres).toEqual(sql);
    if (rustArmRequested()) expect({ after: seen.rust.after, pass: seen.rust.pass }).toEqual({ after: sql.after, pass: sql.pass });
  }, 120_000);

  test('a page moved on before the pass settles the effect as superseded on every arm', async () => {
    const seen = await scenario(engine => engine.putPage(SLUG, { type: 'note', title: 'Moved on', compiled_truth: 'Rewritten.', timeline: '', frontmatter: {} } as never,
      { sourceId: SOURCE } as never).then(() => undefined));
    const sql = seen.pglite;
    expect(sql.after).toEqual({ state: 'committed', error_code: null, outcome: { facts: 'skipped', reason: 'superseded' } });
    if ('postgres' in seen) expect(seen.postgres).toEqual(sql);
    if (rustArmRequested()) expect({ after: seen.rust.after, pass: seen.rust.pass }).toEqual({ after: sql.after, pass: sql.pass });
  }, 120_000);
});

type Sent = { sql: string; params: unknown };

/** Wraps the dispatch transaction: every statement on its lane, and every `executeRaw` call made on it. */
function captureTransaction(engine: BrainEngine, backend: ParityBackend, sent: Sent[], raw: string[]): () => void {
  const target = engine as unknown as Record<string, unknown>;
  const own = Object.prototype.hasOwnProperty.call(target, 'transaction');
  const original = target.transaction as (fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) => Promise<unknown>;
  target.transaction = function (this: unknown, fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) {
    return original.call(this, (tx: BrainEngine) => {
      const wrapped = Object.create(tx) as Record<string, unknown>;
      const txRaw = (tx as unknown as Record<string, (...a: unknown[]) => unknown>).executeRaw;
      // Only the dispatch's own calls count: a member may send its statement through executeRaw, one frame further down.
      wrapped.executeRaw = function (this: unknown, sql: string, ...rest: unknown[]) {
        const caller = (new Error().stack ?? '').split('\n')[2] ?? '';
        if (caller.includes('src/core/persistence/effect-facts.ts')) raw.push(sql);
        return txRaw.call(this, sql, ...rest);
      };
      if (backend === 'postgres') {
        const run = (tx as unknown as Record<string, (...a: unknown[]) => unknown>).runUnsafe;
        wrapped.runUnsafe = function (this: unknown, c: unknown, sql: string, params: unknown, o: unknown) { sent.push({ sql, params: params ?? null }); return run.call(this, c, sql, params, o); };
      } else {
        const db = (tx as unknown as { db: Record<string, unknown> }).db;
        const proxied = new Proxy(db, { get(t, k) {
          if (k === 'query') return (sql: string, params: unknown, ...rest: unknown[]) => { sent.push({ sql, params: params ?? null }); return (t.query as (...a: unknown[]) => unknown)(sql, params, ...rest); };
          const v = Reflect.get(t, k); return typeof v === 'function' ? v.bind(t) : v;
        } });
        Object.defineProperty(wrapped, 'db', { get: () => proxied });
      }
      return fn(wrapped as unknown as BrainEngine);
    }, opts);
  };
  return () => { if (own) target.transaction = original; else delete target.transaction; };
}

for (const backend of testBackends()) {
  test(`facts-backstop dispatch SQL ${backend}: the four typed members send the d869ed085e statements in order, and no executeRaw`, async () => {
    const arm = arms().find(a => a.backend === backend)!;
    await resetArm(arm);
    const engine = arm.engine;
    await withHome(async () => {
      try {
        const { requestId, writerId } = await cliPutPage(engine, backend);
        // Only the facts-backstop effect is claimable, so the claim below takes it.
        await engine.executeRaw("UPDATE persistence_effects SET next_attempt_at=now()+interval '1 hour' WHERE kind<>'facts-backstop'");
        const effect = (await claimPersistenceEffect(engine, localHostId()))!;
        expect(effect.kind).toBe('facts-backstop');
        const sent: Sent[] = [];
        const raw: string[] = [];
        const restore = captureTransaction(engine, backend, sent, raw);
        try { await dispatchFactsBackstopEffect(engine, effect, localHostId()); } finally { restore(); }
        expect(raw).toEqual([]);
        const frozen = new Set(Object.values(FROZEN));
        const norm = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => typeof x === 'bigint' ? String(x) : x));
        expect(norm(sent.filter(s => frozen.has(s.sql)))).toEqual(norm([
          { sql: FROZEN.synchronousCommit, params: null },
          { sql: FROZEN.requestById, params: [requestId] },
          { sql: FROZEN.writerFence, params: [writerId] },
          { sql: FROZEN.lockEffect, params: [effect.id] },
        ]));
        expect(await factsEffect(engine, requestId)).toEqual({ state: 'committed', error_code: null, outcome: { facts: 'queued', job_id: expect.any(Number) } });
      } finally { await disposePersistenceConsumer(engine); }
    });
  }, 60_000);

  test(`facts-backstop dispatch SQL ${backend}: a writer grant narrowed after the put skips the extraction (permission_denied)`, async () => {
    const arm = arms().find(a => a.backend === backend)!;
    await resetArm(arm);
    const engine = arm.engine;
    await withHome(async () => {
      try {
        const { requestId, writerId } = await cliPutPage(engine, backend);
        await engine.executeRaw("UPDATE persistence_local_writers SET grant_ceiling=jsonb_set(grant_ceiling,'{slugPrefixes}','[\"notes/\"]'::jsonb) WHERE id=$1::uuid", [writerId]);
        await runPersistenceEffects(engine, configFor(backend), { hostId: localHostId() });
        expect(await factsEffect(engine, requestId)).toEqual({ state: 'committed', error_code: null, outcome: { facts: 'skipped', reason: 'permission_denied' } });
      } finally { await disposePersistenceConsumer(engine); }
    });
  }, 60_000);
}
