/**
 * C1 owner activity: `ownerActivity` (persistence/owner-activity.ts), the owner facts that write receipts, doctor and
 * `--accept-pending` read for a worktree, on every arm.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the member reads its rows from the topology store (engine-sql/topology-store.ts `ownerActivity`, the
 *    OWNER_ACTIVITY_SQL statement on PGLite and Postgres) and reports, per worktree with an owner: the owner host, a live
 *    consumer (Postgres reads its consumer heartbeat; PGLite keeps none), the last activity, whether this process only
 *    holds the file for another host (PGLite), and stale. A worktree the brain does not hold has no entry. PGLite and
 *    Postgres report the same facts for the same real writes, apart from those two engine facts.
 *  - Regression: the member sent its statement through `engine.executeRaw`, so a Rust brain refused it with raw_sql, a
 *    capability the Rust engine never serves. It now reads the topology store, which a Rust brain holds for managed mode,
 *    so the refusal there is the typed managed_persistence hold (rust-engine/store-members/managed-hold.ts), as on the
 *    trunk (rust-engine/main 31dafce26a owner-activity.ts:46).
 *  - Why existing coverage misses it: c1-writer-status.test.ts reaches the member only inside the writer status report,
 *    whose catch turns any refusal into owner_live null.
 *  - Seam: none. Real engines; the worktree comes from the real claim (ownership.ts claimWorktree) and the requests from
 *    real put_page writes (page-mutations.ts submitPageMutation): one committed, then one left queued (waitMs 0).
 *
 * Named limit (Rust): on journal a Rust brain holds no worktree (claimWorktree refuses: worktreeClaimStore is held, and
 * put_page refuses raw_sql in journal.ts assertWorktreeAdmission), so its arm has no rows to compare and pins the refusal.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GBrainConfig } from '../../src/core/config.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { localHostId, setEngineHostId } from '../../src/core/persistence/identity.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { ownerActivity, type OwnerActivity } from '../../src/core/persistence/owner-activity.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { isCapabilityRefusal } from './arm-capabilities.ts';
import { createSource, parityArms, rustArmTally, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());

const SOURCE = 'oa-notes';
const OTHER_HOST = 'c1000000-0000-4000-8000-00000000e001';
const UNKNOWN_WORKTREE = 'c1000000-0000-4000-8000-00000000e002';

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** The facts with ids named and the last activity as set or not; `live` and `foreign_file_holder` are engine facts, kept apart. */
function facts(map: Map<string, OwnerActivity>, names: Map<string, string>) {
  return [...map.entries()].map(([key, row]) => ({
    key: names.get(key) ?? key, worktree: names.get(row.worktree_id) ?? row.worktree_id, owner: names.get(row.owner_host_id) ?? row.owner_host_id,
    lastActive: row.last_active === null ? null : Number.isNaN(Date.parse(row.last_active)) ? row.last_active : 'set', stale: row.stale,
  }));
}
const engineFacts = (map: Map<string, OwnerActivity>) => [...map.values()].map(row => ({ live: row.live, foreign: row.foreign_file_holder }));

describe('owner activity', () => {
  parityTest('the owner facts of a worktree come from the topology store and agree after real writes', {
    methods: ['topologyStore', 'readSourceState'],
    requires: 'managed_persistence',
    timeout: 120_000,
  }, async (engine, backend: ParityBackend) => {
    // Rust holds no worktree on journal (see the named limit): its arm pins the typed hold, not raw SQL.
    if (backend === 'rust') {
      const refusal = await ownerActivity(engine, [UNKNOWN_WORKTREE]).then(() => null, (e: unknown) => e);
      expect({ managed: isCapabilityRefusal(refusal, 'managed_persistence'), rawSql: isCapabilityRefusal(refusal, 'raw_sql') })
        .toEqual({ managed: true, rawSql: false });
      throw refusal;
    }
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-owner-activity-')));
    try {
      return await withEnv({ GBRAIN_HOME: home }, async () => {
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
          const put = (slug: string, waitMs: number) => submitPageMutation(ctx, {
            operation: 'put_page', params: { slug, content: `---\ntitle: ${slug}\n---\nbody ${slug}\n`, source_id: SOURCE, request_id: randomUUID() }, waitMs,
          }).then(r => (r as { state?: unknown }).state, (e: unknown) => (e as { code?: unknown } | null)?.code);

          const empty = (await ownerActivity(engine, [])).size;
          const unknown = (await ownerActivity(engine, [UNKNOWN_WORKTREE])).size;
          const worktree = (await claimWorktree(engine, SOURCE, root)).worktree_id;
          const host = localHostId();
          const names = new Map([[worktree, 'W'], [host, 'HOST'], [OTHER_HOST, 'OTHER']]);
          const read = async () => ownerActivity(engine, [worktree, worktree, '', UNKNOWN_WORKTREE]);
          const claimed = await read();
          const committed = await put('notes/a', 30_000);
          const afterCommit = await read();
          const queued = await put('notes/b', 0);
          const afterQueue = await read();
          // The same worktree seen from a process whose host id is not the owner's.
          setEngineHostId(engine, OTHER_HOST);
          const elsewhere = await read();
          setEngineHostId(engine, host);

          const rows = { claimed: claimed.size, afterCommit: afterCommit.size, afterQueue: afterQueue.size, elsewhere: elsewhere.size };
          expect(rows).toEqual({ claimed: 1, afterCommit: 1, afterQueue: 1, elsewhere: 1 });
          // Engine facts: Postgres reads this host's live consumer heartbeat; PGLite keeps none, and seen from another
          // host id this process only holds the file, so the owner reads as stale there and nowhere else.
          const live = backend === 'postgres';
          expect({ backend, home: engineFacts(afterQueue), elsewhere: engineFacts(elsewhere), staleElsewhere: [...elsewhere.values()].map(r => r.stale) })
            .toEqual({ backend, home: [{ live, foreign: false }], elsewhere: [{ live, foreign: !live }], staleElsewhere: [!live] });
          // A queued write does not move the last activity: only a committed one does.
          expect(afterQueue.get(worktree)!.last_active).toBe(afterCommit.get(worktree)!.last_active);
          const { stale: _stale, ...elsewhereRest } = facts(elsewhere, names)[0]!;
          const answers = {
            empty, unknown, committed, queued,
            claimed: facts(claimed, names), afterCommit: facts(afterCommit, names), afterQueue: facts(afterQueue, names), elsewhere: elsewhereRest,
          };
          const fact = (lastActive: string | null) => [{ key: 'W', worktree: 'W', owner: 'HOST', lastActive, stale: false }];
          expect(answers).toEqual({
            empty: 0, unknown: 0, committed: 'committed', queued: 'write_pending',
            claimed: fact(null), afterCommit: fact('set'), afterQueue: fact('set'), elsewhere: { key: 'W', worktree: 'W', owner: 'HOST', lastActive: 'set' },
          });
          return answers;
        } finally {
          await disposePersistenceConsumer(engine);
        }
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

test('the Rust arm pins the owner activity hold', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-owner-activity.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 0, refused: 1, diverged: 0 });
});
