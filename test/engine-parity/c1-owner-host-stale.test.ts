/**
 * C1 doctor owner_host_stale (commands/doctor/checks/owner-host-stale.ts `ownerHostStaleCheck`) on every arm.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on PGLite and Postgres the check probes for the write journal tables, lists the worktrees with waiting
 *    writes and reads their owners, with the same statements as before (the probe and the open writes, plus the owner
 *    activity when a write waits), and reports the same result on both. The fresh-brain case pins the call count (two);
 *    with a write waiting a consumer runs beside the check, so that case compares results only. On an engine that serves neither raw SQL nor managed mode (a user's Rust brain) it skips by
 *    name, as rust-engine/main 31dafce26a owner-host-stale.ts:27-32 does: status ok, outcome skipped, reason raw_sql,
 *    with no executeRaw call and no refusal.
 *  - Regression: on a Rust brain the probe sent raw SQL, which the engine refuses, so doctor warned check_errored for
 *    this check on every Rust brain.
 *  - Why existing coverage misses it: test/doctor-owner-host-stale.test.ts runs on PGLite only.
 *  - Seams: the skip needs both capabilities missing, and no production engine on journal has exactly one, so the last
 *    case views the PGLite arm's real engine through a TEST-ONLY Proxy that hides one capability from its set (every
 *    other member is the engine's own, and the SQL runs on it). Otherwise real engines; the waiting write comes from the real claim (ownership.ts claimWorktree) and a real
 *    put_page left queued (page-mutations.ts submitPageMutation, waitMs 0). The executeRaw spy records calls and does
 *    not replace them.
 *
 * Named output difference (Rust): the skip-by-name message, where PGLite and Postgres print "No managed write is
 * waiting on an owner host." A Rust brain on journal holds no worktree (claimWorktree refuses), so nothing can wait.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { ownerHostStaleCheck } from '../../src/commands/doctor/checks/owner-host-stale.ts';
import { localHostId, setEngineHostId } from '../../src/core/persistence/identity.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';

const { arms, resetArm } = parityArms(testBackends());

const SOURCE = 'ohs-notes';
const OTHER_HOST = 'c1000000-0000-4000-8000-00000000f001';
const DOCS = 'docs/guides/troubleshooting.md#owner-host-stale';
const STALE_MS = 86_400_000;

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** The check's result and the executeRaw calls it made on `spied` (the spy only records). */
async function checked(engine: BrainEngine, spied: BrainEngine = engine) {
  const spy = spyOn(spied, 'executeRaw');
  try {
    const result = await ownerHostStaleCheck(engine);
    return { result, executeRaw: spy.mock.calls.length };
  } finally {
    spy.mockRestore();
  }
}

describe('doctor owner_host_stale', () => {
  test('a fresh brain: PGLite and Postgres report nothing waiting; Rust skips by name without running SQL', async () => {
    const seen: Partial<Record<ParityBackend, Awaited<ReturnType<typeof checked>>>> = {};
    for (const arm of arms()) {
      await resetArm(arm);
      seen[arm.backend] = await checked(arm.engine);
    }
    const sql = { result: { name: 'owner_host_stale', status: 'ok' as const, details: { count: 0, stale_after_ms: STALE_MS, stale: [], docs: DOCS },
      message: 'No managed write is waiting on an owner host.' }, executeRaw: 2 };
    expect(seen.pglite).toEqual(sql);
    if ('postgres' in seen) expect(seen.postgres).toEqual(sql);
    if (rustArmRequested()) {
      expect(seen.rust).toEqual({ result: { name: 'owner_host_stale', status: 'ok',
        message: 'Skipped: the owner-host read is not served by this engine yet (it needs the raw_sql capability). `gbrain sources writer status --json` shows each owner.',
        details: { outcome: 'skipped', reason: 'raw_sql', count: 'unknown', stale_after_ms: STALE_MS, docs: DOCS } }, executeRaw: 0 });
    }
  }, 120_000);

  test('a write left queued by a real put_page on a claimed worktree is checked on PGLite and Postgres', async () => {
    const seen: Partial<Record<ParityBackend, unknown>> = {};
    for (const arm of arms()) {
      if (arm.backend === 'rust') continue; // A Rust brain holds no worktree on journal: the fresh-brain case pins its skip.
      await resetArm(arm);
      const { engine, backend } = arm;
      const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-owner-host-stale-')));
      try {
        seen[backend] = await withEnv({ GBRAIN_HOME: home }, async () => {
          try {
            const root = join(home, SOURCE);
            mkdirSync(join(root, 'notes'), { recursive: true });
            git(root, 'init', '-q');
            git(root, 'config', 'user.name', 'Example');
            git(root, 'config', 'user.email', 'example@example.invalid');
            writeFileSync(join(root, 'notes', 'seed.md'), '---\ntitle: Seed\n---\nseed\n');
            git(root, 'add', '-A');
            git(root, 'commit', '-qm', 'seed');
            await createSource(engine, backend, SOURCE, {}, root);
            const config = { engine: backend, embedding_disabled: true } as unknown as GBrainConfig;
            const ctx = { engine, config, dryRun: false, remote: false, sourceId: SOURCE, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
            const worktree = (await claimWorktree(engine, SOURCE, root)).worktree_id;
            const queued = await submitPageMutation(ctx, {
              operation: 'put_page', params: { slug: 'notes/a', content: '---\ntitle: a\n---\nbody a\n', source_id: SOURCE, request_id: randomUUID() }, waitMs: 0,
            }).then(r => (r as { state?: unknown }).state, (e: unknown) => (e as { code?: unknown } | null)?.code);
            const [open] = await engine.executeRaw<{ n: number }>(
              "SELECT count(*)::int AS n FROM persistence_requests WHERE worktree_id=$1::uuid AND state IN ('queued','deferred','running','recovering')", [worktree]);
            // A running consumer also calls executeRaw (Postgres renews its heartbeat), so this case compares results, not calls.
            const atHome = await checked(engine);
            // Seen from a process whose host id is not the owner's: PGLite only holds the file, so its owner reads as
            // stale; Postgres reads this host's live consumer heartbeat, so it does not.
            setEngineHostId(engine, OTHER_HOST);
            const elsewhere = await checked(engine);
            setEngineHostId(engine, localHostId());
            const details = elsewhere.result.details as { count: number; stale: Array<{ source_ids: string[]; open_writes: number; foreign_file_holder: boolean }> };
            return { queued, openRows: Number(open!.n), home: { result: atHome.result }, elsewhere: { status: elsewhere.result.status, count: details.count,
              stale: details.stale.map(row => ({ sources: row.source_ids, open: row.open_writes, foreign: row.foreign_file_holder })) } };
          } finally {
            await disposePersistenceConsumer(engine);
          }
        });
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }
    const home = { result: { name: 'owner_host_stale', status: 'ok', details: { count: 0, stale_after_ms: STALE_MS, stale: [], docs: DOCS },
      message: 'Every worktree with waiting writes has a live or recently active owner host (1 checked).' } };
    expect(seen.pglite).toEqual({ queued: 'write_pending', openRows: 1, home,
      elsewhere: { status: 'warn', count: 1, stale: [{ sources: [SOURCE], open: 1, foreign: true }] } });
    if ('postgres' in seen) {
      expect(seen.postgres).toEqual({ queued: 'write_pending', openRows: 1, home, elsewhere: { status: 'ok', count: 0, stale: [] } });
    }
  }, 120_000);

  test('the skip needs both raw SQL and managed mode missing: an engine missing only one runs the read', async () => {
    const arm = arms().find(a => a.backend === 'pglite')!;
    await resetArm(arm);
    const caps = (arm.engine as unknown as { capabilities: ReadonlySet<string> }).capabilities;
    const without = (hidden: string) => new Proxy(arm.engine, {
      get: (target, key) => key === 'capabilities' ? new Set([...caps].filter(c => c !== hidden)) : Reflect.get(target, key, target),
    }) as BrainEngine;
    const ran = { result: { name: 'owner_host_stale', status: 'ok' as const, details: { count: 0, stale_after_ms: STALE_MS, stale: [], docs: DOCS },
      message: 'No managed write is waiting on an owner host.' }, executeRaw: 2 };
    expect({ noManaged: await checked(without('managed_persistence'), arm.engine), noRawSql: await checked(without('raw_sql'), arm.engine) })
      .toEqual({ noManaged: ran, noRawSql: ran });
  }, 60_000);
});
