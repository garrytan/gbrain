/**
 * A single write whose database goes away after it was prepared is given back as soon as the database answers.
 *
 * Protects: executeOrGroup awaits the single path inside its try, so a connection loss the single path cannot settle
 *   itself (its own failure handling needs the database too) reaches the catch that calls releaseAfterConnectionLoss,
 *   and the claim is released and taken again once the database answers, instead of staying `running` for the rest of
 *   its lease (30 s, or the 365 s publication lease once that is taken) with every later write of its root queued.
 * Fails when: `return this.execute(row, root)` hands the rejected promise past the catch: the write is still pending
 *   after 10 s. Found by restarting Postgres under eight writers: one request kept a 365 s lease with
 *   publication_started false and no recovery record, and seven queued writes waited behind it for minutes.
 * Seams: from the `consumer:prepared` fault point of one request, every engine statement fails with CONNECTION_CLOSED
 *   for 600 ms (the database restarting), then the engine answers again.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { resetWriteSwitches } from '../src/core/persistence/switches.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const op = (name: string) => operations.find(o => o.name === name)!;
const page = (title: string) => `---\ntitle: ${title}\ntype: note\n---\n# ${title}\n\nBody of ${title}.\n`;
const lost = () => Object.assign(new Error('write CONNECTION_CLOSED db.example.invalid:5432'), { code: 'CONNECTION_CLOSED' });
const STATEMENT_METHODS = ['executeRaw', 'executeRawDirect', 'transaction', 'transactionDirect', 'releaseUnpublishedClaim'] as const;

for (const backend of testBackends()) describe(`[${backend}] a single write whose database goes away after preparation`, () => {
  let engine: BrainEngine;
  let closePostgres: (() => Promise<void>) | undefined;
  const home = realpathSync(mkdtempSync(join(tmpdir(), `gbrain-single-loss-${backend}-`)));
  let n = 0;
  const context = (): OperationContext => ({ engine, config: { engine: backend, embedding_disabled: true } as never,
    logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'default' });
  const put = (params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home },
    () => op('put_page').handler(context(), { wait_ms: 10_000, ...params })) as Promise<Record<string, any>>;
  /** From `requestId`'s `consumer:prepared`, every statement of the engine fails for `ms`, once. */
  function outageAfterPrepared(requestId: string, ms: number) {
    const proto = Object.getPrototypeOf(engine) as Record<string, (...a: unknown[]) => Promise<unknown>>;
    const state = { down: false, outages: 0 };
    const spies = STATEMENT_METHODS.filter(m => typeof proto[m] === 'function').map(m => {
      const original = proto[m]!;
      return spyOn(proto, m).mockImplementation(async function (this: unknown, ...args: unknown[]) {
        if (state.down) throw lost();
        return original.apply(this, args);
      } as never);
    });
    installFaultHook(async (point, detail) => {
      if (point !== 'consumer:prepared' || detail.requestId !== requestId || state.outages) return;
      state.outages++; state.down = true;
      setTimeout(() => { state.down = false; }, ms);
    });
    return { state, restore: () => { installFaultHook(undefined); for (const spy of spies) spy.mockRestore(); } };
  }

  beforeAll(async () => {
    if (backend === 'pglite') { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    else { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engine = pg.engine; closePostgres = pg.close; }
  }, 120_000);
  afterAll(async () => {
    installFaultHook(undefined);
    await disposePersistenceConsumer(engine); await engine.disconnect(); await closePostgres?.();
    rmSync(home, { recursive: true, force: true });
  }, 60_000);
  afterEach(async () => { installFaultHook(undefined); await disposePersistenceConsumer(engine); resetWriteSwitches(); });

  test('the claim is given back once the database answers, and the write commits inside its lease', async () => {
    const slug = `notes/single-loss-${++n}`, requestId = randomUUID();
    const fault = outageAfterPrepared(requestId, 600);
    const started = Date.now();
    let outcome: unknown;
    try {
      outcome = await put({ slug, content: page(`Single ${n}`), request_id: requestId }).catch(error => error as { code?: string });
    } finally { fault.restore(); }
    expect(fault.state.outages).toBe(1);
    expect(outcome).toMatchObject({ state: 'committed' });
    expect(Date.now() - started).toBeLessThan(10_000);
    // The root keeps moving: the next write commits too.
    expect(await put({ slug: `notes/single-after-${n}`, content: page(`After ${n}`), request_id: randomUUID() })).toMatchObject({ state: 'committed' });
  }, 60_000);
});
