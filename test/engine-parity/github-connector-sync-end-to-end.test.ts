/**
 * Engine parity: a managed GitHub connector sync end to end (row 74, slice S6), on every engine arm (PGLite always;
 * Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1, managed with GBRAIN_TEST_RUST_MANAGED=1,
 * multi-user with GBRAIN_TEST_RUST_MU_ARM=env|config).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: three syncs of one GitHub connector source on a managed brain answer the same on every arm. The first
 *    imports the issue (first_sync), the second sees the issue's new body and rewrites its page, and the third finds
 *    nothing new and admits nothing. After each, the source's pages, the connector state's run counts and pending
 *    writes, and the connector checkpoint are the same as on PGLite. The forced `write_conflict` rerun of the retry
 *    approval is connector-retry-rerun.test.ts.
 *  - Regression: on a managed Rust brain the sync refused `engine_capability_missing` (raw_sql) before it fetched
 *    anything (row 74 in internal/docs/designs/RUST_ENGINE.md), because each connector step sent raw SQL.
 *  - Why existing coverage misses it: connector-statements-on-rust.test.ts runs each named statement alone, and
 *    connector-retry-rerun.test.ts covers the retry approval only; no case ran whole syncs and compared what they left.
 *  - Seam: a scripted GitHub API (test/helpers/connector-fixture.ts) with one issue whose body the case changes. Real
 *    engines, real managed mode, the real write consumer.
 *  - Served Rust arm (GBRAIN_TEST_RUST_SERVED=1): the client has no store, so the case checks that the owner behind it is
 *    the arm named; the syncs' receipts, pages, connector state and checkpoint it compares are what the client reads back.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect } from 'bun:test';
import { createSource, parityArms, rustArmMultiuser, type ParityBackend } from './harness.ts';
import { rustServedRequested, servedOwnerOf } from './rust-arm.ts';
import { liftManagedHold } from './rust-managed.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { githubConfig, githubFetch, issueFixture, json, options } from '../helpers/connector-fixture.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SyncResult } from '../../src/commands/sync.ts';
import { parseGitHubSourceConfig, runGitHubSync } from '../../src/core/github-source.ts';
import { beginConnectorSync } from '../../src/core/persistence/connector-sync.ts';
import { syncRows } from '../../src/core/engine-sql/managed-sync-store.ts';
import { readManagedConnectorState } from '../../src/core/persistence/connector-state.ts';
import { writerAdminState } from '../../src/core/persistence/admin-intent.ts';
import { runPersistenceAdministration } from '../../src/core/persistence/administration.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { ensureProcessRegistration } from '../../src/core/persistence/managed-registration.ts';

const { parityTest } = parityArms(testBackends());

const GIT_ID = ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid'];

/** A managed brain under a scratch GBRAIN_HOME: `work` is a claimed Git checkout, `gh` a database-only GitHub source. */
async function withGitHubBrain<T>(engine: BrainEngine, backend: ParityBackend, run: (dir: string) => Promise<T>): Promise<T> {
  if (backend === 'rust') liftManagedHold(engine);
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-github-e2e-')));
  try {
    return await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, CONNECTOR_TEST_TOKEN: 'synthetic-token' }, async () => {
      await ensureProcessRegistration(engine, 'parity');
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
      try { return await run(dir); } finally { await disposePersistenceConsumer(engine); }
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

/** What one sync left: its result, the source's pages and the connector state and checkpoint. */
async function afterSync(engine: BrainEngine, result: SyncResult, cfg: ReturnType<typeof parseGitHubSourceConfig>) {
  const [source] = await syncRows<{ incarnation: unknown }>(engine, 'connector_source_row', ['gh']);
  const state = await readManagedConnectorState(engine, 'gh', String(source!.incarnation));
  const pages = await Promise.all((await engine.listPages({ sourceId: 'gh', limit: 100 })).map(p => p.slug).sort()
    .map(async (slug) => {
      const page = await engine.getPage(slug, { sourceId: 'gh' });
      return { slug, type: page?.type, title: page?.title, body: page?.compiled_truth.includes('organization') ? page.compiled_truth.match(/\w+ \w+ organization/)?.[0] : null };
    }));
  // The run's stable checkpoint: a session opened for a read only (load() writes nothing) names its key.
  const session = (await beginConnectorSync(engine, 'gh', 'github', cfg, { ...options }))!;
  const [checkpoint] = await engine.runSyncStatement<{ completed_keys: unknown }>('checkpoint_keys', ['managed-connector', session.checkpointKey]);
  return {
    status: result.status, added: result.added, modified: result.modified, deleted: result.deleted,
    pages, pending: state.pending.length, account: state.account !== null,
    lastRun: state.last_run && { ...state.last_run, finished_at: typeof state.last_run.finished_at as string },
    checkpoint: checkpoint?.completed_keys as Array<{ run: string }> | undefined ?? null,
  };
}

describe('engine parity: a managed GitHub connector sync end to end', () => {
  parityTest('three syncs import the issue, rewrite it when its body changes, then admit nothing; the pages, state and checkpoint match', {
    methods: ['runSyncStatement', 'listPages', 'getPage'],
    timeout: 180_000,
  }, async (engine, backend) => withGitHubBrain(engine, backend, async (dir) => {
    const cfg = parseGitHubSourceConfig(githubConfig, dir);
    const api = { body: 'Initial synthetic organization', updated: issueFixture.updated_at };
    const sync = async () => {
      const result = await runGitHubSync(engine, 'gh', cfg, options, issueApi(api));
      await disposePersistenceConsumer(engine);
      return afterSync(engine, result, cfg);
    };
    const first = await sync();
    api.body = 'Updated synthetic organization';
    api.updated = '2026-01-03T00:00:00Z';
    const second = await sync();
    const third = await sync();
    const multiuser = (engine as { multiuser?: boolean }).multiuser === true;
    if (!rustServedRequested()) expect(multiuser).toBe(backend === 'rust' && rustArmMultiuser() !== 'off');
    // A served client has no store of its own: the owner behind it always runs multi-user (openRustBrain sets
    // GBRAIN_RUST_MULTIUSER=1 for a served owner), whichever multi-user arm is named.
    else if (backend === 'rust') expect((servedOwnerOf(engine) as { multiuser?: boolean } | undefined)?.multiuser === true).toBe(true);
    // Run ids are random per arm: each becomes the number of the sync that wrote it.
    const runs = new Map<string, string>();
    const label = (run: string) => runs.get(run) ?? (runs.set(run, `sync ${runs.size + 1}`), runs.get(run)!);
    const out = [first, second, third].map(step => ({ ...step, checkpoint: step.checkpoint?.map(key => ({ ...key, run: label(key.run) })) }));
    const page = (body: string) => [
      { slug: 'gh/acme-example/app/1', type: 'concept', title: 'Example issue', body },
      { slug: 'gh/acme-example/app/index', type: 'concept', title: 'acme-example/app', body: null },
    ];
    const run = (pageAdmissions: number, checkpointAdmissions: number) => ({ pending: 0, finished_at: 'string', page_admissions: pageAdmissions,
      dropped_upstream: 0, skipped_unchanged: 0, checkpoint_admissions: checkpointAdmissions, stopped_on_wait_budget: false });
    const checkpoint = (run: string, sweep: string, generation: number) => [{ run, generation,
      state: { repos: ['acme-example/app'], item_holds: { items: {}, version: 1 }, last_sweep_at: sweep } }];
    expect(out).toEqual([
      { status: 'first_sync', added: 2, modified: 0, deleted: 0, pages: page('Initial synthetic organization'), pending: 0, account: true,
        lastRun: run(3, 1), checkpoint: checkpoint('sync 1', '2026-01-02T00:00:00Z', 1) },
      { status: 'synced', added: 0, modified: 1, deleted: 0, pages: page('Updated synthetic organization'), pending: 0, account: true,
        lastRun: run(1, 1), checkpoint: checkpoint('sync 2', '2026-01-03T00:00:00Z', 2) },
      { status: 'up_to_date', added: 0, modified: 0, deleted: 0, pages: page('Updated synthetic organization'), pending: 0, account: true,
        lastRun: run(0, 0), checkpoint: checkpoint('sync 2', '2026-01-03T00:00:00Z', 2) },
    ]);
    return out;
  }));
});
