/**
 * C1 facts backstop reads: the facts backstop effect (persistence/effect-facts.ts) asks whether a page has an
 * extraction still pending (hasPendingFactsExtraction) or one that finished (hasCompletedFactsExtraction), and the
 * stored-write check asks whether the writing OAuth client is now bound to slug prefixes (readOAuthClientReceiptGrant).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a rewrite that keeps an eligible page's compiled_truth queues extraction unless one completed for the
 *    page and none is pending (body_unchanged). The two reads match a job's data->>'page_id' text, so 7 and '7' are
 *    the same page; a completed job with result.skipped set does not count. A client bound to slug prefixes after
 *    the write gets permission_denied (an empty list allows no slug, so authorizeWrite denies it first); a deleted,
 *    empty-prefix, unbound or missing client reads back the same row (or none) on every arm.
 *  - Regression: both extraction reads and the client read were raw statements (`engine.executeRaw`), which the Rust
 *    engine refuses: a metadata-only rewrite of an eligible page threw engine_capability_missing on Rust, where the
 *    SQL engines queued extraction.
 *  - Why existing coverage misses it: test/persistence-facts-backstop.test.ts runs on PGLite only, and the managed
 *    facts contract runs the SQL engines.
 *  - Seams: jobs are queued through MinionQueue; fixture SQL only binds a client's prefixes on the SQL arms.
 *
 * Named limit (Rust): the completed-job case runs on the SQL arms only: MinionQueue.claim and completeJob read raw SQL
 * on journal's Rust engine and it has no typed claim or complete member, so body_unchanged is untested there.
 *
 * Named limit (Rust, client check): authorizeFactsBackstop calls authorizeWrite, which reads readOAuthClientWriteGrant
 * (persistence/authority.ts) before the client check; journal's Rust engine refuses that member, and OAuth writes are
 * refused at submission there (store-members/page-visibility.ts OAUTH-PUT-1), so the bound-after-write case runs on
 * the SQL arms, and the Rust arm pins the refusal at submission.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { MinionQueue } from '../../src/core/minions/queue.ts';
import { submissionAuthority } from '../../src/core/persistence/authority.ts';
import { authorizeFactsBackstop, prepareFactsBackstop } from '../../src/core/persistence/effect-facts.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { LATEST_SCHEMA_VERSION } from '../../src/core/schema-migrations/latest.generated.ts';

const { parityTest, arms, resetArm } = parityArms(testBackends());
const BODY = 'Alice-example met Bob-example at the widget-co offsite and agreed to ship the renewal plan before the quarter closes, with a review in two weeks.';
const STARTABLE = ['waiting', 'delayed', 'paused', 'waiting-children', 'active'];
const read = async (engine: BrainEngine, pageId: number | string) => ({ pending: await engine.hasPendingFactsExtraction(pageId, STARTABLE),
  activeOnly: await engine.hasPendingFactsExtraction(pageId, ['active']), done: await engine.hasCompletedFactsExtraction(pageId) });
/** An eligible meeting page, a metadata-only rewrite of it through prepareFactsBackstop, and a job queue. */
async function renewal(engine: BrainEngine) {
  await engine.setConfig('version', String(LATEST_SCHEMA_VERSION));
  const page = { type: 'meeting', title: 'Renewal', compiled_truth: BODY, timeline: '', frontmatter: {} };
  await engine.putPage('meetings/renewal', page as never);
  const before = (await engine.readPageSnapshot('meetings/renewal', { sourceId: 'default' }))!;
  const row = { authority: {}, source_id: 'default', intent: null, slug: 'meetings/renewal', operation: 'put_page' } as unknown as WriteRequest;
  return { retitle: () => prepareFactsBackstop(engine, row, { ...page, title: 'Renewal 2' } as never, before), pageId: before.page.id, queue: new MinionQueue(engine) };
}
async function finish(queue: MinionQueue, result: Record<string, unknown>): Promise<number> {
  const job = await queue.claim('parity-token', 30_000, 'default', ['facts-absorb']);
  if (!job) throw new Error('no facts-absorb job to claim');
  await queue.completeJob(job.id, 'parity-token', result);
  return Number((job.data as { page_id?: unknown }).page_id);
}
const client = (engine: BrainEngine, id: string, prefixes: string[] | null) => engine.insertOauthClient({ client_id: id, client_name: id,
  scope: 'read write', source_id: 'default', federated_read: ['default'], client_id_issued_at: 1700000000, token_ttl: 600,
  bound_slug_prefixes: prefixes, surface: 'full', surface_set_by: 'operator' } as never);

describe('facts backstop reads', () => {
  parityTest('a metadata-only rewrite of an eligible page queues extraction while none completed', {
    methods: ['hasCompletedFactsExtraction'],
  }, async (engine) => {
    const noJob = await (await renewal(engine)).retitle();
    expect(noJob).toEqual({ queued: true });
    return noJob;
  });

  parityTest('with no job the extraction reads answer false for a page id or its text', {
    methods: ['hasPendingFactsExtraction', 'hasCompletedFactsExtraction'],
  }, async (engine) => {
    const out = { seven: await read(engine, 7), sevenText: await read(engine, '7') };
    expect(out).toEqual({ seven: { pending: false, activeOnly: false, done: false }, sevenText: { pending: false, activeOnly: false, done: false } });
    return out;
  });

  parityTest('the stored-write client read returns deleted, empty-prefix, unbound and missing clients as stored', {
    methods: ['readOAuthClientReceiptGrant'],
  }, async (engine) => {
    await client(engine, 'deleted-bound', ['notes/']);
    await engine.softDeleteOauthClient('deleted-bound');
    await client(engine, 'empty-prefixes', []);
    await client(engine, 'unbound', null);
    const shape = async (id: string) => {
      const row = await engine.readOAuthClientReceiptGrant(id);
      if (row === undefined) return 'undefined';
      return { deleted: row.deleted_at != null, hasKey: 'bound_slug_prefixes' in row, prefixes: row.bound_slug_prefixes };
    };
    const out = { deleted: await shape('deleted-bound'), empty: await shape('empty-prefixes'), unbound: await shape('unbound'), missing: await shape('absent-client') };
    expect(out).toEqual({ deleted: { deleted: true, hasKey: true, prefixes: ['notes/'] }, empty: { deleted: false, hasKey: true, prefixes: [] },
      unbound: { deleted: false, hasKey: true, prefixes: null }, missing: 'undefined' });
    return out;
  });

  // Every parity case here is served on Rust; a typed refusal there is the regression (it was one before 10c), not a pass.
  test('the Rust arm compares every parity case of this file, refusing none', () => {
    if (!rustArmRequested()) return;
    const tally = rustArmTally('test/engine-parity/c1-facts-backstop-reads.test.ts');
    expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 3, refused: 0, diverged: 0 });
  });
});

for (const backend of [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]) {
  describe(`facts backstop on ${backend}`, () => {
    // Outside parityTest: on Rust, MinionQueue.add catches the raw-SQL refusal and admits through the native admitJob (engine-sql/jobs.ts admitJobInTransaction).
    test('a waiting extraction is pending by page_id text and state, and a metadata-only rewrite still queues', async () => {
      const arm = arms().find(a => a.backend === backend)!;
      await resetArm(arm);
      const { engine } = arm;
      const { retitle, pageId, queue } = await renewal(engine);
      await queue.add('facts-absorb', { page_id: pageId }, { queue: 'default' });
      await queue.add('other-job', { page_id: 9 }, { queue: 'default' });
      expect({ page: await read(engine, pageId), pageText: await read(engine, String(pageId)), other: await read(engine, 9), rewrite: await retitle() }).toEqual({
        page: { pending: true, activeOnly: false, done: false }, pageText: { pending: true, activeOnly: false, done: false },
        other: { pending: false, activeOnly: false, done: false }, rewrite: { queued: true } });
    }, 60_000);

    // Rust: MinionQueue.claim and completeJob read raw SQL there (minions/submission-authority.ts assertNoUnreviewedJobs,
    // queue.ts completeJob), and journal has no typed claim or complete member, so no completed job can be made on that arm.
    if (backend !== 'rust') test('a completed extraction makes a metadata-only rewrite body_unchanged unless another is pending', async () => {
      const arm = arms().find(a => a.backend === backend)!;
      await resetArm(arm);
      const { engine } = arm;
      const { retitle, pageId, queue } = await renewal(engine);
      await queue.add('facts-absorb', { page_id: 70 }, { queue: 'default' });
      expect(await finish(queue, { skipped: 'superseded' })).toBe(70);
      await queue.add('facts-absorb', { page_id: pageId }, { queue: 'default' });
      expect(await finish(queue, { facts: 1 })).toBe(pageId);
      const completed = await retitle();
      await queue.add('facts-absorb', { page_id: pageId }, { queue: 'default' });
      expect({ skippedResult: await read(engine, 70), completed, completedAndWaiting: await retitle() }).toEqual({
        skippedResult: { pending: false, activeOnly: false, done: false }, completed: { skipped: 'body_unchanged' }, completedAndWaiting: { queued: true } });
    }, 60_000);

    /** Accepts a write for a client with no bound prefixes, then binds the client to `bound` and asks the backstop again. */
    const boundAfterWrite = async (id: string, bound: string[], denied: string) => {
      const arm = arms().find(a => a.backend === backend)!;
      await resetArm(arm);
      const { engine } = arm;
      await client(engine, id, null);
      const incarnation = (await engine.readSourceIncarnation('default'))!.incarnation;
      const ctx = { engine, remote: true, sourceId: 'default', dryRun: false, config: { engine: engine.kind, embedding_disabled: true },
        auth: { token: 'fixture', clientId: id, principal: { kind: 'oauth_client', id }, scopes: ['read', 'write'], sourceId: 'default' },
        logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
      const submitted = submissionAuthority(ctx, 'put_page', 'default', incarnation, 'notes/plan');
      if (backend === 'rust') {
        // Journal's Rust engine refuses readOAuthClientWriteGrant (authority.ts authorizeWrite), so no OAuth write is accepted there.
        expect(await submitted.then(() => 'ok', (e: { code?: string }) => e.code)).toBe('engine_capability_missing');
        return;
      }
      const authority = await submitted;
      const row = { authority, principal_kind: 'oauth_client', principal_id: id, source_id: 'default', source_incarnation: incarnation,
        slug: 'notes/plan', operation: 'put_page', request_id: 'c1-facts-backstop', intent: null, outcome: null } as unknown as WriteRequest;
      const outcome = () => authorizeFactsBackstop(engine, row).then(() => 'ok', (e: { code?: string; message?: string }) => `${e.code}: ${e.message}`);
      expect(await outcome()).toBe('ok');
      await engine.executeRaw('UPDATE oauth_clients SET bound_slug_prefixes=$2::text[] WHERE client_id=$1', [id, bound]);
      expect(await outcome()).toBe(`permission_denied: ${denied}`);
    };
    test('a client bound to slug prefixes after the write gets permission_denied', () => boundAfterWrite('later-bound', ['notes/'],
      'The current writer grant is confined.'), 60_000);
    // An empty prefix list allows no slug, so authorizeWrite (authority.ts, prefixAllowed) denies before the receipt check.
    test('a client bound to an empty prefix list after the write gets permission_denied', () => boundAfterWrite('later-empty', [],
      'The current operation or slug grant excludes this write.'), 60_000);
  });
}
