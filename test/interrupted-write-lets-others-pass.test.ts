/**
 * A write whose statements the database keeps ending does not hold up the saves of other pages.
 *
 * 1. Protects: such a write is tried up to six times with a pause before each next try. During a pause a save of another page is
 *    claimed and lands; a save of the same page, and one that waits on a page still being created, keep their place. After the
 *    pause the write is first again, a root still has one write at a time, and the write itself ends after its last try.
 * 2. Fails when: a save of another page waits for all the tries and pauses of the write before it, when it overtakes a write of
 *    the same page, a grouped write or a write that is not paused, or when two writes of a root are claimed together.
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
import { readHeadBlockers } from '../src/core/persistence/head-blocker.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { admitWrite, claimNextWrite } from '../src/core/persistence/journal.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { editRequest } from './helpers/persistence-request-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SOURCE = 'interrupted-write-example', DATABASE_SOURCE = 'interrupted-write-database-example';
const text = (title: string) => `---\ntitle: ${title}\ntype: note\n---\n# ${title}\n\nText of ${title}.\n`;

for (const backend of testBackends()) describe(`a write that waits to be tried again (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>;
  const home = mkdtempSync(join(tmpdir(), `gbrain-interrupted-${backend}-`));
  const context = (sourceId: string): OperationContext => ({ engine, sourceId, remote: false, dryRun: false, config: { engine: backend, embedding_disabled: true } as never, logger: { info() {}, warn() {}, error() {} } });
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
    for (const id of [SOURCE, DATABASE_SOURCE]) await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [id]);
    await registerLocalWriter(engine, 'cli');
    await activatePersistence(engine, { confirmQuiesced: true });
  }, 240_000);
  afterEach(() => { installFaultHook(undefined); });
  afterAll(async () => { await disposePersistenceConsumer(engine); await close?.(); rmSync(home, { recursive: true, force: true }); });

  /** Requests on a root of their own (a worktree, or the database rows of one source), and what a consumer of that root claims next. */
  const root = async (kind: 'worktree' | 'database') => {
    const host = randomUUID(), worktree = kind === 'worktree' ? randomUUID() : null;
    if (worktree) await engine.executeRaw('INSERT INTO persistence_worktrees (id, owner_host_id) VALUES ($1::uuid, $2::uuid)', [worktree, host]);
    const sourceId = worktree ? SOURCE : DATABASE_SOURCE;
    const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id = $1', [sourceId]);
    const add = async (slug: string, opts: { operation?: string; pageId?: number; intent?: Record<string, unknown>; paused?: boolean } = {}) => {
      const authority = await submissionAuthority(context(sourceId), 'put_page', sourceId, source!.incarnation, slug), intent = { slug, content: text(slug), ...opts.intent };
      const row = await admitWrite(engine, { principal: authority.principal, operation: 'put_page', sourceId, sourceIncarnation: source!.incarnation, slug, pageId: null, requestId: randomUUID(), callerIntent: intent, intent, authority });
      await editRequest(engine, row.id, `worktree_id = $2::uuid, operation = $3, page_id = $4${opts.paused ? ", transient_interruptions = 1, next_attempt_at = now() + interval '1 hour'" : ''}`, [worktree, opts.operation ?? 'put_page', opts.pageId ?? null]);
      return row.id;
    };
    const claim = async () => (await claimNextWrite(engine, host, 30_000))?.id ?? null;
    const finish = (id: string) => editRequest(engine, id, "state = 'committed', execution_token = NULL, claim_expires_at = NULL, completed_at = now()");
    const endPause = (id: string) => editRequest(engine, id, "next_attempt_at = now() - interval '1 second'");
    const blocker = async (id: string) => (await readHeadBlockers(engine, [id], host)).get(id);
    return { add, claim, finish, endPause, blocker };
  };

  for (const kind of ['worktree', 'database'] as const) test(`during its pause a save of another page goes first, then it is first again, one at a time (${kind} root)`, async () => {
    const { add, claim, finish, endPause, blocker } = await root(kind);
    const interrupted = await add('notes/interrupted', { pageId: 901, paused: true, operation: 'delete_page' });
    const other = await add('notes/other'), same = await add('notes/interrupted', { pageId: 901 }), later = await add('notes/later');
    expect(await claim()).toBe(other);
    expect(await claim()).toBeNull(); // the save of the same page waits, and so do the ones behind it
    await endPause(interrupted);
    expect(await claim()).toBeNull(); // the save that went ahead still runs
    expect(await blocker(interrupted)).toMatchObject({ status: 'blocked', blocker: { predicate: 'root_hold', state: 'running' } });
    await finish(other);
    expect(await claim()).toBe(interrupted);
    expect(await claim()).toBeNull();
    await finish(interrupted);
    expect(await claim()).toBe(same);
    await finish(same);
    expect(await claim()).toBe(later);
    await finish(later);
  });

  const KEEPS_ITS_PLACE: [string, Parameters<Awaited<ReturnType<typeof root>>['add']>[1], Parameters<Awaited<ReturnType<typeof root>>['add']>[1]][] = [
    ['a write that is not paused', { pageId: 902 }, {}],
    ['a page still being created, which the save may link to', { paused: true }, {}],
    ['a write that may change other pages', { paused: true, pageId: 902, operation: 'remember' }, {}],
    ['a grouped write', { paused: true, pageId: 902, intent: { page_batch: { id: 'batch-1' } } }, {}],
    ['a page with the same id under another name', { paused: true, pageId: 902 }, { pageId: 902 }],
    ['the paused write, for a write that may change other pages', { paused: true, pageId: 902 }, { operation: 'remember' }],
  ];
  for (const [name, first, second] of KEEPS_ITS_PLACE) test(`a save keeps its place behind ${name}`, async () => {
    const { add, claim, finish } = await root('worktree');
    const ahead = await add('notes/ahead', first), behind = await add('notes/behind', second);
    if (!first?.paused) { expect(await claim()).toBe(ahead); expect(await claim()).toBeNull(); await finish(ahead); expect(await claim()).toBe(behind); }
    else expect(await claim()).toBeNull();
  });

  test('a save of another page lands while a save the database keeps ending is paused, and that one ends after its last try', async () => {
    const put = (slug: string, title: string, params: Record<string, unknown> = {}) => withEnv({ GBRAIN_HOME: home }, () => operations.find(o => o.name === 'put_page')!.handler(context('default'), { slug, content: text(title), ...params })) as Promise<{ state: string }>;
    expect(await put('notes/slow', 'Slow', { wait_ms: 30_000 })).toMatchObject({ state: 'committed' });
    const { revision } = await withEnv({ GBRAIN_HOME: home }, () => operations.find(o => o.name === 'get_page')!.handler(context('default'), { slug: 'notes/slow' })) as { revision: string };
    const slow = randomUUID(), paused = Promise.withResolvers<void>();
    let tries = 0, hold = true;
    const nextTry = (at: string) => engine.executeRaw(`UPDATE persistence_requests SET next_attempt_at = ${at} WHERE request_id = $1::uuid AND state = 'queued'`, [slow]);
    installFaultHook(async (point, detail) => {
      if (detail.requestId !== slow) return;
      if (point === 'publication:before_commit') { tries++; throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }); }
      if (point === 'persistence:interruption_charged') { await nextTry(hold ? "now() + interval '1 hour'" : 'now()'); paused.resolve(); }
    });
    const ended = put('notes/slow', 'Slow, changed', { request_id: slow, expected_revision: revision, wait_ms: 30_000 }).catch(error => error as { code?: string });
    expect(await Promise.race([paused.promise, ended])).toBeUndefined();
    expect(await put('notes/quick', 'Quick', { wait_ms: 20_000 })).toMatchObject({ state: 'committed' });
    expect(tries).toBe(1);
    hold = false;
    await nextTry('now()');
    expect(await ended).toMatchObject({ code: 'write_interrupted' });
    expect(tries).toBe(6);
  }, 120_000);
});
