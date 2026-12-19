/**
 * A claim whose transaction commits while the connection drops before its acknowledgment arrives is given back at once.
 *
 * Protects: the consumer chooses each claim's token; when the claim call fails with a connection loss
 *   (CONNECTION_CLOSED, 57P01), the request still `running` under that token is released like any claim after a
 *   connection loss (fenced: same token, no recovery record, publication not started) and the write commits on the
 *   next claim, instead of waiting out the 30 s claim lease with every later write of its root queued behind it.
 * Fails when: the token is chosen inside the claim and lost with the failed call: the write is still pending after
 *   10 s. Found by restarting Postgres under eight writers: the claim in flight committed, the consumer saw
 *   "write CONNECTION_CLOSED", and no write was acknowledged for 29 s.
 * Seams: the engine's transactionDirect commits the claim of one request and then throws the driver error once.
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
import { resetWriteSwitches } from '../src/core/persistence/switches.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const op = (name: string) => operations.find(o => o.name === name)!;
const driverError = (code: string) => Object.assign(new Error(code === '57P01' ? 'terminating connection due to administrator command' : 'write CONNECTION_CLOSED db.example.invalid:5432'), { code });
const page = (title: string) => `---\ntitle: ${title}\ntype: note\n---\n# ${title}\n\nBody of ${title}.\n`;

for (const backend of testBackends()) describe(`[${backend}] a claim whose acknowledgment is lost`, () => {
  let engine: BrainEngine;
  let closePostgres: (() => Promise<void>) | undefined;
  const home = realpathSync(mkdtempSync(join(tmpdir(), `gbrain-claim-ack-${backend}-`)));
  let n = 0;
  const context = (): OperationContext => ({ engine, config: { engine: backend, embedding_disabled: true } as never,
    logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'default' });
  const put = (params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home },
    () => op('put_page').handler(context(), { wait_ms: 10_000, ...params })) as Promise<Record<string, any>>;
  /** The claim of `requestId` commits, then its caller gets `error()` instead of the row, once. */
  function loseClaimAck(requestId: string, error: () => Error) {
    const proto = Object.getPrototypeOf(engine) as BrainEngine;
    const original = proto.transactionDirect;
    const seen = { lost: 0 };
    const spy = spyOn(proto, 'transactionDirect').mockImplementation(async function (this: BrainEngine, ...args: Parameters<BrainEngine['transactionDirect']>) {
      const result = await (original as (...a: unknown[]) => Promise<unknown>).apply(this, args);
      const row = result as { request_id?: string; state?: string } | null;
      if (!seen.lost && row?.request_id === requestId && row.state === 'running') { seen.lost++; throw error(); }
      return result;
    } as never);
    return { seen, restore: () => spy.mockRestore() };
  }

  beforeAll(async () => {
    if (backend === 'pglite') { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    else { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engine = pg.engine; closePostgres = pg.close; }
  }, 120_000);
  afterAll(async () => {
    await disposePersistenceConsumer(engine); await engine.disconnect(); await closePostgres?.();
    rmSync(home, { recursive: true, force: true });
  }, 60_000);
  afterEach(async () => { await disposePersistenceConsumer(engine); resetWriteSwitches(); });

  for (const code of ['CONNECTION_CLOSED', '57P01']) test(`(${code}) is released and the write commits inside the claim lease`, async () => {
    const slug = `notes/claim-ack-${++n}`, requestId = randomUUID();
    const fault = loseClaimAck(requestId, () => driverError(code));
    const started = Date.now();
    try {
      const outcome = await put({ slug, content: page(`Claim ${n}`), request_id: requestId }).catch(error => error as { code?: string });
      expect(fault.seen.lost).toBe(1);
      expect(outcome).toMatchObject({ state: 'committed' });
    } finally { fault.restore(); }
    expect(Date.now() - started).toBeLessThan(10_000);
    const [row] = await engine.executeRaw<{ state: string }>(`SELECT state FROM persistence_requests WHERE request_id = $1::uuid`, [requestId]);
    expect(row?.state).toBe('committed');
    // The source keeps moving: the next write commits too.
    expect(await put({ slug: `notes/claim-after-${n}`, content: page(`After ${n}`), request_id: randomUUID() })).toMatchObject({ state: 'committed' });
  }, 60_000);
});
