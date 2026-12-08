/**
 * Engine parity: a managed connector retry approval whose transaction runs again (row 74, slice S5), on every engine arm
 * (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1, managed with
 * GBRAIN_TEST_RUST_MANAGED=1).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a GitHub connector sync re-approves a failed item once. When two syncs re-approve the same failed item and
 *    the first one's approval transaction loses after its body ran and the body runs again, the run again finds the other
 *    sync's approval and
 *    admits nothing: one replacement request in all, the first sync counts 0 page admissions and the second counts 1.
 *  - Regression: the retry approval ran raw SQL (the worktree and source locks, the held cursor and the retry pointer
 *    save), so on a Rust brain it refused `engine_capability_missing`. And the body set its admitted flag on the run that
 *    lost, so the run again, which admitted nothing, still counted an admission (7f5e52b3d4).
 *  - Why existing coverage misses it: persistence-connector-retry.test.ts runs PGLite and Postgres only, with triggers the
 *    Rust store does not have, and its rerun case rolls back by hand; no case ran the approval on a Rust brain.
 *  - Seam: the publication fault hook (persistence/fault-points.ts) fails the item's page write once at `before_commit`,
 *    as a storage error, so the item ends failed. `forceRerun` replaces the engine's `transaction` for the retry: the first
 *    approval body that admitted a replacement loses once: it rolls the run back, the other sync approves, and the body
 *    runs again in a new transaction, as an optimistic retry does. (The multi-user branch also runs it through the
 *    store's own `write_conflict` retry; this branch has no multi-user arm.) Real engines, a scripted GitHub API.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect } from 'bun:test';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { liftManagedHold } from './rust-managed.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { githubConfig, githubFetch, issueFixture, json, options } from '../helpers/connector-fixture.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';
import { parseGitHubSourceConfig, runGitHubSync } from '../../src/core/github-source.ts';
import { beginConnectorSync } from '../../src/core/persistence/connector-sync.ts';
import { writerAdminState } from '../../src/core/persistence/admin-intent.ts';
import { runPersistenceAdministration } from '../../src/core/persistence/administration.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { installFaultHook } from '../../src/core/persistence/fault-points.ts';

const { parityTest } = parityArms(testBackends());

const GIT_ID = ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid'];
const FORCED = 'forced rerun of the connector retry approval (test seam)';

/**
 * Runs `run` under a scratch GBRAIN_HOME on a managed brain: source `work` is a claimed Git checkout (managed mode needs
 * one), and the GitHub connector source `gh` is database-only, so its retry approval takes no worktree lock and two syncs
 * can approve at once.
 */
async function withConnectorBrain<T>(engine: BrainEngine, backend: ParityBackend, run: (dir: string) => Promise<T>): Promise<T> {
  if (backend === 'rust') liftManagedHold(engine);
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-connector-rerun-')));
  try {
    return await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, CONNECTOR_TEST_TOKEN: 'synthetic-token' }, async () => {
      const root = join(home, 'checkout');
      mkdirSync(join(root, 'notes'), { recursive: true });
      execFileSync('git', ['-C', root, 'init', '-q', '-b', 'main']);
      writeFileSync(join(root, 'notes', 'alice-example.md'), '---\ntitle: Alice Example\n---\nWorks at acme-example.\n');
      execFileSync('git', ['-C', root, 'add', '.']);
      execFileSync('git', ['-C', root, ...GIT_ID, 'commit', '-qm', 'notes']);
      await createSource(engine, backend, 'work', {}, root);
      const dir = join(home, 'gh');
      mkdirSync(dir);
      await createSource(engine, backend, 'gh', githubConfig, dir);
      const reviewed = async (operation: string) => ({ admin_intent: operation, expected_state: await writerAdminState(engine) });
      await runPersistenceAdministration(engine, 'writer_claim', { source_id: 'work', path: root, ...await reviewed('writer_claim') });
      await runPersistenceAdministration(engine, 'writer_activate', { confirm_quiesced: true, ...await reviewed('writer_activate') });
      try { return await run(dir); } finally { installFaultHook(undefined); await disposePersistenceConsumer(engine); }
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** A scripted GitHub API with one issue; `body` is what the issue says now. */
function issueApi(state: { body: string; updated: string }) {
  return async (url: string) => {
    const path = new URL(url).pathname;
    const issue = { ...issueFixture, body: state.body, updated_at: state.updated };
    if (path.endsWith('/issues')) return json([issue]);
    if (path.endsWith('/issues/1')) return json(issue);
    return githubFetch()(url);
  };
}

/**
 * Makes the first retry approval body that admitted a replacement for `failedRequestId` lose once, with `between` (the
 * other sync's approval) committed before the body runs again.
 */
function forceRerun(engine: BrainEngine, failedRequestId: string, between: () => Promise<unknown>) {
  const seen = { forced: 0, bodies: 0 };
  let holder: object | null = engine;
  let found: PropertyDescriptor | undefined;
  while (holder && !(found = Object.getOwnPropertyDescriptor(holder, 'transaction'))) holder = Object.getPrototypeOf(holder);
  const original = found!.value as (...args: unknown[]) => Promise<unknown>;
  const own = Object.getOwnPropertyDescriptor(engine, 'transaction');
  const restore = () => {
    if (own) Object.defineProperty(engine, 'transaction', own); else delete (engine as { transaction?: unknown }).transaction;
  };
  const transaction = async function (this: unknown, fn: (tx: BrainEngine) => Promise<unknown>, ...rest: unknown[]) {
    const call = (cb: (tx: BrainEngine) => Promise<unknown>) => original.call(this, cb, ...rest);
    const once = async (tx: BrainEngine) => {
      seen.bodies++;
      const value = await fn(tx);
      const row = (value as { row?: Partial<WriteRequest> } | undefined)?.row;
      if (seen.forced === 0 && row?.intent?.retryOf === failedRequestId) {
        seen.forced++;
        throw new Error(FORCED);
      }
      return value;
    };
    try { return await call(once); }
    catch (error) {
      if ((error as Error)?.message !== FORCED) throw error;
      restore();
      await between();
      return call(once);
    }
  };
  Object.defineProperty(engine, 'transaction', { value: transaction, configurable: true, writable: true });
  return { seen, restore };
}

describe('engine parity: a managed connector retry approval whose transaction runs again', () => {
  parityTest('a retry approval that runs again after another sync approved the same item admits nothing of its own', {
    methods: ['runSyncStatement', 'transaction', 'lockWriteRequest'],
    timeout: 180_000,
  }, async (engine, backend) => withConnectorBrain(engine, backend, async (dir) => {
    const cfg = parseGitHubSourceConfig(githubConfig, dir);
    const api = { body: 'Initial retry organization', updated: issueFixture.updated_at };
    const sync = () => runGitHubSync(engine, 'gh', cfg, options, issueApi(api));
    const baseline = await sync();
    await disposePersistenceConsumer(engine);
    // The changed issue's page write fails once, at its commit, as a storage error: the item ends failed.
    api.body = 'Updated retry organization';
    api.updated = '2026-01-03T00:00:00Z';
    let failedRequest: string | null = null;
    const rowIds = new Map<string, string>();
    installFaultHook(async (point, detail) => {
      if (point === 'consumer:prepared' && detail.requestId && detail.writeId) rowIds.set(detail.requestId, detail.writeId);
      if (point !== 'publication:before_commit' || failedRequest || detail.sourceId !== 'gh' || detail.operation !== 'submit_job') return;
      failedRequest = detail.requestId ?? null;
      throw Object.assign(new Error('Synthetic connector page storage failure'), { code: '58030' });
    });
    const thrown = await sync().then(() => null, (error: { code?: string; writeRequest?: { request_id?: string } }) => error);
    installFaultHook(undefined);
    await disposePersistenceConsumer(engine);
    const seenRow = thrown?.writeRequest;
    expect({ code: thrown?.code, request: seenRow?.request_id === failedRequest }).toEqual({ code: 'storage_error', request: true });
    const failed = await engine.transaction(tx => tx.lockWriteRequest(rowIds.get(failedRequest!)!));
    const [first, second] = await Promise.all([1, 2].map(() => beginConnectorSync(engine, 'gh', 'github', cfg, { ...options, retryFailed: true })));
    const sourcePath = failed!.intent!.sourcePath as string;
    const content = failed!.intent!.content as string;
    const { seen, restore } = forceRerun(engine, failed!.request_id, () => second!.importMarkdown(sourcePath, content));
    try { await first!.importMarkdown(sourcePath, content); } finally { restore(); }
    const [pointer] = await engine.runSyncStatement<{ completed_keys: Array<Record<string, unknown>> }>('checkpoint_keys', ['managed-connector-retry', failed!.request_id]);
    const out = {
      baseline: baseline.status, failed: failed!.state,
      forced: seen.forced, bodies: seen.bodies,
      admissions: { first: first!.counts.page_admissions, second: second!.counts.page_admissions },
      pointer: (pointer?.completed_keys ?? []).map(k => ({ retryOf: k.retryOf === failed!.request_id, attempt: k.attempt })),
    };
    expect(out).toEqual({
      baseline: 'first_sync', failed: 'failed', forced: 1, bodies: 2,
      admissions: { first: 0, second: 1 }, pointer: [{ retryOf: true, attempt: 1 }],
    });
    return out;
  }));
});
