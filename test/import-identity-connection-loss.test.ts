/**
 * #11956: a managed put_page whose identity pre-check loses its database connection must be prepared again, like any
 * other lost connection, never failed for good as an unexpected owner exception.
 *
 * 1. Protects: `decideImportIdentity` keeps the driver's error code on its wrapped lookup error, so the coordinator's
 *    `transientDatabaseFailure` releases the claim as `database_contention` and the next preparation commits.
 * 2. Fails when: the wrapper drops `code` (master), so the write ends `failed`/`storage_error` with `origin:
 *    owner_exception` at `stage: preparation`, or a lookup error that is no connection loss is prepared again.
 * 3. Real seams: `put_page` through the resident persistence consumer, which runs `importFromContent` and its identity
 *    pre-check; the engine's `findDuplicatePage` throws the injected error once for that slug. Runs on PGLite and, with
 *    DATABASE_URL, on Postgres.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const op = (name: string) => operations.find(o => o.name === name)!;
const page = (title: string) => `---\ntitle: ${title}\ntype: note\n---\n# ${title}\n\nBody of ${title}.\n`;

for (const backend of testBackends()) describe(`[${backend}] a lost connection in the identity pre-check is prepared again`, () => {
  let engine: BrainEngine;
  let closePostgres: (() => Promise<void>) | undefined;
  let originalFindDuplicatePage: BrainEngine['findDuplicatePage'];
  const home = mkdtempSync(join(tmpdir(), `gbrain-identity-loss-${backend}-`));
  let n = 0;
  const context = (): OperationContext => ({ engine, config: { engine: backend, embedding_disabled: true } as never,
    logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'default' });
  const call = (params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home },
    () => op('put_page').handler(context(), { wait_ms: 20_000, ...params })) as Promise<Record<string, any>>;

  beforeAll(async () => {
    if (backend === 'pglite') { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    else { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engine = pg.engine; closePostgres = pg.close; }
    originalFindDuplicatePage = engine.findDuplicatePage;
  }, 120_000);
  afterAll(async () => {
    await disposePersistenceConsumer(engine); await engine.disconnect(); await closePostgres?.();
    rmSync(home, { recursive: true, force: true });
  }, 60_000);
  afterEach(async () => {
    engine.findDuplicatePage = originalFindDuplicatePage;
    await disposePersistenceConsumer(engine);
  });

  /** The engine's dedup pre-check throws `error()` once for `slug`, then answers as the backend normally does. */
  function failPrecheckOnce(slug: string, error: () => Error) {
    const seen = { checks: 0 };
    const original = originalFindDuplicatePage!;
    engine.findDuplicatePage = async (sourceId, opts) => {
      if (opts?.excludeSlug !== slug) return original.call(engine, sourceId, opts);
      seen.checks++;
      if (seen.checks === 1) throw error();
      return original.call(engine, sourceId, opts);
    };
    return seen;
  }

  for (const code of ['CONNECTION_CLOSED', '57P01', 'ECONNRESET']) test(`a lost connection (${code}) during the pre-check is prepared again and the write commits`, async () => {
    const slug = `db/identity-loss-${++n}`, requestId = randomUUID();
    const seen = failPrecheckOnce(slug, () => Object.assign(new Error(`connection lost during dedup pre-check (${code})`), { code }));
    expect(await call({ slug, content: page(`Identity loss ${n}`), request_id: requestId })).toMatchObject({ state: 'committed' });
    expect(seen.checks).toBe(2);
    const [row] = await engine.executeRaw<{ state: string; error_code: string | null }>(
      'SELECT state,error_code FROM persistence_requests WHERE request_id=$1::uuid', [requestId]);
    expect(row).toMatchObject({ state: 'committed', error_code: null });
    expect(await engine.readPageSnapshot(slug, { sourceId: 'default' })).not.toBeNull();
  }, 120_000);

  test('a pre-check lookup error that is no lost connection still fails the write closed', async () => {
    const slug = `db/identity-broken-${++n}`, requestId = randomUUID();
    const seen = failPrecheckOnce(slug, () => Object.assign(new Error('dedup lookup broke'), { code: 'XX000' }));
    const outcome = await call({ slug, content: page(`Identity broken ${n}`), request_id: requestId })
      .catch(error => error as { code?: string });
    expect(outcome).toMatchObject({ code: 'storage_error' });
    expect(seen.checks).toBe(1);
    const [row] = await engine.executeRaw<{ state: string; error_code: string | null; error_detail: Record<string, unknown> | null }>(
      'SELECT state,error_code,error_detail FROM persistence_requests WHERE request_id=$1::uuid', [requestId]);
    expect(row).toMatchObject({ state: 'failed', error_code: 'storage_error', error_detail: expect.objectContaining({ origin: 'owner_exception', stage: 'preparation' }) });
    expect(await engine.readPageSnapshot(slug, { sourceId: 'default' })).toBeNull();
  }, 120_000);
});
