/**
 * A connection lost during put_page's identity pre-check is released and prepared again, like a connection lost
 * anywhere else in preparation; it never fails the write as an unexpected owner exception.
 *
 * Protects: decideImportIdentity's fail-closed wrapper keeps the driver error's code (and the error as its cause), so
 *   finishUnpublishedFailure's transientDatabaseFailure sees CONNECTION_CLOSED, 57P01 or ECONNRESET and releases the
 *   claim as database_contention. A lookup error that is no connection loss or contention still fails closed, and the
 *   import message keeps its text.
 * Fails when: the wrapper drops the code: the write ends failed/storage_error (origin owner_exception, frame
 *   src/core/import-identity.ts, safe action "upgrade") although the database only dropped a connection. Found by
 *   terminating Postgres backends while eight writers ran put_page: 3 of 643 writes failed that way.
 * Seams: the engine's findDuplicatePage throws the driver error for the first preparations of one slug.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { decideImportIdentity } from '../src/core/import-identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { resetWriteSwitches } from '../src/core/persistence/switches.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const op = (name: string) => operations.find(o => o.name === name)!;
const driverError = (code: string) => Object.assign(new Error(code === '57P01' ? 'terminating connection due to administrator command' : `connection lost ${code}`), { code });
const page = (title: string) => `---\ntitle: ${title}\ntype: note\n---\n# ${title}\n\nBody of ${title}.\n`;

test('the pre-check wrapper keeps the driver code and cause, and its import message', async () => {
  const lost = driverError('57P01');
  const engine = { findDuplicatePage: async () => { throw lost; } } as unknown as BrainEngine;
  const thrown = await decideImportIdentity(engine, { sourceId: 'default', slug: 'notes/a', hash: 'h', frontmatterId: null,
    body: { title: 'A', compiled_truth: 'A.', timeline: '' } }).then(() => null, (error: unknown) => error as Error & { code?: string });
  expect(thrown?.code).toBe('57P01');
  expect(thrown?.cause).toBe(lost);
  expect(thrown?.message).toBe('[import] dedup pre-check failed for notes/a: terminating connection due to administrator command. Re-run import after DB recovery.');
});

for (const backend of testBackends()) describe(`[${backend}] a connection lost at the identity pre-check`, () => {
  let engine: BrainEngine;
  let closePostgres: (() => Promise<void>) | undefined;
  const home = realpathSync(mkdtempSync(join(tmpdir(), `gbrain-dedup-precheck-${backend}-`)));
  let n = 0;
  const context = (): OperationContext => ({ engine, config: { engine: backend, embedding_disabled: true } as never,
    logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'default' });
  const put = (params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home },
    () => op('put_page').handler(context(), { wait_ms: 20_000, ...params })) as Promise<Record<string, any>>;
  const request = async (requestId: string) => (await engine.executeRaw<{ state: string; error_code: string | null }>(
    `SELECT state, error_code FROM persistence_requests WHERE request_id = $1::uuid`, [requestId]))[0];
  /** findDuplicatePage throws `error()` for the first `times` preparations of `slug`, then answers as before. */
  function failPreCheck(slug: string, times: number, error: () => Error) {
    const proto = Object.getPrototypeOf(engine) as BrainEngine;
    const original = proto.findDuplicatePage!;
    const seen = { calls: 0 };
    const spy = spyOn(proto, 'findDuplicatePage').mockImplementation(async function (this: BrainEngine, ...args: Parameters<NonNullable<BrainEngine['findDuplicatePage']>>) {
      if (args[1]?.excludeSlug === slug && ++seen.calls <= times) throw error();
      return original.apply(this, args);
    });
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

  for (const code of ['CONNECTION_CLOSED', '57P01', 'ECONNRESET']) test(`(${code}) is prepared again and the write commits`, async () => {
    const slug = `notes/precheck-${++n}`, requestId = randomUUID();
    const fault = failPreCheck(slug, 1, () => driverError(code));
    try {
      const outcome = await put({ slug, content: page(`Pre-check ${n}`), request_id: requestId }).catch(error => error as { code?: string });
      expect(outcome).toMatchObject({ state: 'committed' });
      expect(fault.seen.calls).toBeGreaterThanOrEqual(2);
    } finally { fault.restore(); }
    expect(await request(requestId)).toMatchObject({ state: 'committed', error_code: null });
    expect(await engine.readPageSnapshot(slug, { sourceId: 'default' })).not.toBeNull();
  }, 120_000);

  test('a lookup error that is no connection loss still fails closed', async () => {
    const slug = `notes/precheck-${++n}`, requestId = randomUUID();
    const fault = failPreCheck(slug, 1_000, () => Object.assign(new Error('could not read block 7 in file "base/1/2"'), { code: 'XX001' }));
    try {
      const outcome = await put({ slug, content: page(`Pre-check ${n}`), request_id: requestId }).catch(error => error as { code?: string });
      expect((outcome as { code?: string }).code).toBe('storage_error');
    } finally { fault.restore(); }
    expect(await request(requestId)).toMatchObject({ state: 'failed', error_code: 'storage_error' });
    expect(await engine.readPageSnapshot(slug, { sourceId: 'default' })).toBeNull();
  }, 120_000);
});
