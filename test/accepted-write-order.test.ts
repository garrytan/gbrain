/**
 * Accepted writes of one root are written in the order they were accepted, also while the first waits to be tried again.
 *
 * 1. Protects: a later save, delete or purge of another page never goes ahead of a write that waits out a database timeout.
 *    What one write does can depend on the write before it even when they name different pages: a save under a new name is a
 *    duplicate while the old page is live, and a purge reaches text in other pages.
 * 2. Fails when: a page is deleted and saved under a new name, and no live page holds its text afterwards, or when a consumer
 *    claims a later write during the pause of an earlier one.
 * 3. Real seams: PGLite, and Postgres when DATABASE_URL is set.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { activatePersistence } from '../src/core/persistence/activation.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { admitWrite, claimNextWrite } from '../src/core/persistence/journal.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { editRequest } from './helpers/persistence-request-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SOURCE = 'write-order-example';

for (const backend of testBackends()) describe(`the order of accepted writes (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  const home = mkdtempSync(join(tmpdir(), `gbrain-write-order-${backend}-`));
  const context = (sourceId: string): OperationContext => ({ engine, sourceId, remote: false, dryRun: false, config: { engine: backend, embedding_disabled: true } as never, logger: { info() {}, warn() {}, error() {} } });
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [SOURCE]);
    await registerLocalWriter(engine, 'cli');
    await activatePersistence(engine, { confirmQuiesced: true });
  }, 240_000);
  afterEach(async () => { installFaultHook(undefined); await disposePersistenceConsumer(engine); });
  afterAll(async () => { await disposePersistenceConsumer(engine); await close?.(); rmSync(home, { recursive: true, force: true }); });

  test('a page deleted and then saved under a new name is kept, also when the delete has to be tried again', async () => {
    const run = (name: string, params: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, () => operations.find(o => o.name === name)!.handler(context('default'), params)) as Promise<Record<string, unknown>>;
    const content = '---\nid: moved-note-1\ntitle: Moved\ntype: note\n---\n# Moved\n\nThe only copy of this text.\n';
    await run('put_page', { slug: 'notes/old-name', content, wait_ms: 30_000 });
    const { revision } = await run('get_page', { slug: 'notes/old-name' });
    const requestId = randomUUID(), paused = Promise.withResolvers<void>();
    let tries = 0;
    installFaultHook(async (point, detail) => {
      if (detail.requestId !== requestId) return;
      if (point === 'publication:before_commit' && ++tries === 1) throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      if (point === 'persistence:interruption_charged') {
        await engine.executeRaw("UPDATE persistence_requests SET next_attempt_at = now() + interval '3 seconds' WHERE request_id = $1::uuid AND state = 'queued'", [requestId]);
        paused.resolve();
      }
    });
    const deleted = run('delete_page', { slug: 'notes/old-name', request_id: requestId, expected_revision: revision, wait_ms: 30_000 });
    await Promise.race([paused.promise, deleted]);
    expect(tries).toBe(1);
    expect(await run('put_page', { slug: 'notes/new-name', content, wait_ms: 30_000 })).toMatchObject({ slug: 'notes/new-name', status: 'created_or_updated' });
    expect(await deleted).toMatchObject({ status: 'soft_deleted' });
    expect(tries).toBe(2);
    expect(await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE slug IN ('notes/old-name', 'notes/new-name') AND deleted_at IS NULL")).toEqual([{ slug: 'notes/new-name' }]);
  }, 90_000);

  const PAIRS: [string, { operation: string; intent?: Record<string, unknown> }, { operation: string; intent?: Record<string, unknown> }][] = [
    ['a save behind a waiting purge', { operation: 'delete_page', intent: { purge: true } }, { operation: 'put_page' }],
    ['a purge behind a waiting upload', { operation: 'put_page', intent: { body_ref: { kind: 'staging' } } }, { operation: 'delete_page', intent: { purge: true } }],
    ['a save behind a waiting save', { operation: 'put_page' }, { operation: 'put_page' }],
  ];
  for (const [name, first, second] of PAIRS) test(`${name} of another page keeps its place`, async () => {
    const host = randomUUID(), worktree = randomUUID();
    await engine.executeRaw('INSERT INTO persistence_worktrees (id, owner_host_id) VALUES ($1::uuid, $2::uuid)', [worktree, host]);
    const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id = $1', [SOURCE]);
    const add = async (slug: string, pageId: number, write: typeof first, paused: boolean) => {
      const authority = await submissionAuthority(context(SOURCE), 'put_page', SOURCE, source!.incarnation, slug), intent = { slug, ...write.intent };
      const row = await admitWrite(engine, { principal: authority.principal, operation: 'put_page', sourceId: SOURCE, sourceIncarnation: source!.incarnation, slug, pageId: null, requestId: randomUUID(), callerIntent: intent, intent, authority });
      await editRequest(engine, row.id, `worktree_id = $2::uuid, operation = $3, page_id = $4${paused ? ", transient_interruptions = 1, next_attempt_at = now() + interval '1 hour'" : ''}`, [worktree, write.operation, pageId]);
      return row.id;
    };
    const claim = async () => (await claimNextWrite(engine, host, 30_000))?.id ?? null;
    const ahead = await add('notes/ahead', 901, first, true), behind = await add('notes/behind', 902, second, false);
    expect(await claim()).toBeNull();
    await editRequest(engine, ahead, "next_attempt_at = now() - interval '1 second'");
    expect(await claim()).toBe(ahead);
    expect(await claim()).toBeNull();
    await editRequest(engine, ahead, "state = 'committed', execution_token = NULL, claim_expires_at = NULL, completed_at = now()");
    expect(await claim()).toBe(behind);
  });
});
