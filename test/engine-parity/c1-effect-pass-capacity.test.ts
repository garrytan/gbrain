/**
 * PASS-CAPACITY: one end-to-end effect worker pass (runPersistenceEffects -> runEffectPass) per arm, covering every
 * capacity the pass enforces on its own:
 *   (a) the limit clamp 1..20 (effects.ts `Math.max(1, Math.min(opts.limit ?? 2, 20))`);
 *   (b) recoveries share the pass budget with ordinary claims, and the writer-pool reservation a mirror recovery takes
 *       (`writer_pool_capacity`, effect-recovery.ts) fails the claimed recovery, which still counts;
 *   (c) GIT_GROUP_SIZE: one claimed single-file Git effect brings at most 99 siblings and counts as one attempt;
 *   (d) SKIPPED_TARGET_LIMIT: a withdrawal-mirror walk records at most 100 skipped targets;
 *   (e) the recovery-byte reservation (persistence.limits.worktree_recovery_bytes) a mirror publication takes.
 * PGLite and Postgres must give the same literal summary. On the Rust arm the empty pass (0) now runs, and the case
 * stops on the typed raw_sql refusal of its seeding (the `executeRaw` writes below). A compared clamp over real effects
 * on Rust waits for that seeding to move to members; the pass's true-up no longer stops it (a Rust pass that touches a
 * request trues it up, c1-effect-pass-served.test.ts). The empty pass is pinned over the whole clamp list below.
 * Not reached by the pass and named for the 053/056/058 work: the brain recovery-byte counter (`brain_recovery_bytes`,
 * the same reservation call with the brain key) and the publication lanes' higher writer-pool limit (#5984 lanes).
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import { claimWorktree, type WorktreeBinding } from '../../src/core/persistence/ownership.ts';
import { localHostId, registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { runPersistenceEffects } from '../../src/core/persistence/effects.ts';
import { tryAcquirePublicationCapacity } from '../../src/core/persistence/pool-capacity.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { serializePageToMarkdown } from '../../src/core/markdown.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { openRustBrain, removeBrainDir, rustArmRequested } from './rust-arm.ts';
import { STORE_MEMBERS } from '../../src/core/rust-engine/store-members/index.ts';

const config = { embedding_disabled: true } as unknown as GBrainConfig;
const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: `A synthetic observation about ${title}.`, timeline: '', frontmatter: {} });

interface EffectRow { id: string; kind: string; state: string; attempts: number; error_code: string | null; outcome: Record<string, unknown> | null; data: Record<string, unknown> }

const { parityTest, arms } = parityArms(testBackends());

describe('engine parity: effect pass capacity', () => {
  parityTest('one pass per step: clamp, shared recovery budget, writer pool, Git group, skipped-target cap, recovery bytes', {
    methods: ['executeRaw', 'readSourceState', 'putPage', 'readPageSnapshot', 'setConfig'], requires: 'raw_sql', timeout: 300_000,
  }, async (engine, backend) => {
    // The pass and the pool holds run on the arm's own engine: the harness's recording proxy wraps `sql` (a callable)
    // on every read, so the Postgres publication pool (keyed by that pool object) would never see a hold through it.
    const own = arms().find(arm => arm.backend === backend)!.engine;
    const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-pass-capacity-')));
    const env = { GBRAIN_HOME: directory };
    let host = '';
    const pass = (limit: number | undefined) => withEnv(env, () => runPersistenceEffects(own, config, { hostId: host, limit }));
    try {
      // (0) An empty pass first, before any storage call: 0 on every arm.
      host = await withEnv(env, async () => localHostId());
      const empty = await pass(5);
      await withEnv(env, () => registerLocalWriter(engine, 'cli'));

      const incarnation = async (sourceId: string) => String((await engine.readSourceState(sourceId))!.incarnation);
      /** One request per effect (effects are unique per request and kind); queued, so a links effect skips it deterministically. */
      async function request(sourceId: string, slug: string): Promise<string> {
        const [row] = await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_requests(principal_kind,principal_id,request_id,operation,
            source_id,source_incarnation,slug,digest,authority,intent_bytes,terminal_reservation)
          SELECT 'application','pass-capacity',gen_random_uuid(),'put_page',id,incarnation,$2,'digest','{}'::jsonb,0,0 FROM sources WHERE id=$1
          RETURNING id::text AS id`, [sourceId, slug]);
        return row!.id;
      }
      async function effect(e: { sourceId: string; slug: string; kind: string; data?: Record<string, unknown>; worktree?: string | null; recovery?: boolean }): Promise<string> {
        const requestId = await request(e.sourceId, e.slug);
        const [row] = await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_effects(request_id,kind,data,source_id,source_incarnation,worktree_id,recovery,next_attempt_at)
          VALUES($1::uuid,$2,$3::text::jsonb,$4,$5,$6::uuid,$7::text::jsonb,now()) RETURNING id::text AS id`,
        [requestId, e.kind, JSON.stringify(e.data ?? {}), e.sourceId, await incarnation(e.sourceId), e.worktree ?? null,
          e.recovery ? JSON.stringify({ stage: 'pass-capacity' }) : null]);
        return row!.id;
      }
      const rows = () => engine.executeRaw<EffectRow>('SELECT id::text AS id,kind,state,attempts,error_code,outcome,data FROM persistence_effects ORDER BY id');
      /** Each phase starts from an empty effect journal, so claims never reach another phase's rows. */
      const resetEffects = () => engine.executeRaw('DELETE FROM persistence_effects');
      async function claimedSource(name: string): Promise<{ sourceId: string; root: string; binding: WorktreeBinding }> {
        const sourceId = `cap-${name}`, root = join(directory, sourceId);
        mkdirSync(root, { recursive: true });
        await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
        const binding = await withEnv(env, () => claimWorktree(engine, sourceId, root, host));
        return { sourceId, root, binding };
      }

        const summary: Record<string, unknown> = { empty };

        // (a) Clamp 1..20 on 25 queued links effects (no worktree, so no lock; each skips its uncommitted request once).
        await resetEffects();
        for (let i = 0; i < 25; i++) await effect({ sourceId: 'default', slug: `notes/clamp-${i}`, kind: 'links' });
        const clamp: number[] = [];
        for (const limit of [0, undefined, -5, 50, 3, 20]) clamp.push(await pass(limit));
        const linkRows = await rows();
        summary.clamp = { attempted: clamp, committed: linkRows.filter(r => r.state === 'committed').length,
          attempts: [...new Set(linkRows.map(r => r.attempts))], outcomes: [...new Set(linkRows.map(r => JSON.stringify(r.outcome)))] };

        // (b) Recoveries share the budget, and each takes the writer-pool reservation first. With every slot held, a
        // claimed recovery fails writer_pool_capacity and still counts against the pass.
        const owned = await claimedSource('recovery');
        const holds: Array<() => void> = [];
        for (let i = 0; i < 64; i++) { const release = tryAcquirePublicationCapacity(own); if (!release) break; holds.push(release); }
        const recoveryPass = async (recoveries: number, links: number, limit: number) => {
          await resetEffects();
          for (let i = 0; i < recoveries; i++) await effect({ sourceId: owned.sourceId, slug: `notes/recovery-${i}`, kind: 'git',
            data: { relative_path: `notes/recovery-${i}.md`, slug: `notes/recovery-${i}` }, worktree: owned.binding.worktree_id, recovery: true });
          for (let i = 0; i < links; i++) await effect({ sourceId: 'default', slug: `notes/budget-${recoveries}-${i}`, kind: 'links' });
          const attempted = await pass(limit);
          const after = await rows();
          const claimed = (k: string) => after.filter(r => r.kind === k && r.attempts > 0).length;
          return { attempted, recoveries: claimed('git'), links: claimed('links'),
            recoveryErrors: [...new Set(after.filter(r => r.kind === 'git' && r.attempts > 0).map(r => r.error_code))] };
        };
        try {
          summary.sharedBudget = [await recoveryPass(3, 5, 5), await recoveryPass(6, 5, 4)];
        } finally { for (const release of holds) release(); }
        summary.poolHeld = holds.length > 0;

        // (c) GIT_GROUP_SIZE: 101 ready single-file Git effects of one worktree, limit 1: one claim brings 99 siblings.
        await resetEffects();
        const repo = await claimedSource('git');
        for (let i = 0; i < 101; i++) {
          const slug = `notes/g${String(i).padStart(3, '0')}`;
          await effect({ sourceId: repo.sourceId, slug, kind: 'git', data: { relative_path: `${slug}.md`, slug }, worktree: repo.binding.worktree_id });
        }
        const gitAttempted = await pass(1);
        const gitRows = await rows();
        summary.gitGroup = { attempted: gitAttempted, claimed: gitRows.filter(r => r.attempts === 1).length, unclaimed: gitRows.filter(r => r.attempts === 0).length,
          // Which sibling stays out is claim order, checked by the order model; here it stays queued for the next pass.
          unclaimedState: gitRows.filter(r => r.attempts === 0).map(r => r.state) };

        // (d) SKIPPED_TARGET_LIMIT: a targeted withdrawal mirror over 105 nested README.md metafile pages (sync never imports
        // them, so the walk skips each as `metafile`); passes of 20 claim one page per attempt, and the 106th attempt finishes it.
        await resetEffects();
        const skipSource = 'cap-skip';
        await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [skipSource]);
        const targets: Array<{ slug: string; page_id: number; revision: string }> = [];
        for (let i = 1; i <= 105; i++) {
          const slug = `p${String(i).padStart(3, '0')}`;
          await engine.putPage(slug, note(slug), { sourceId: skipSource });
          await engine.executeRaw('UPDATE pages SET source_path=$3 WHERE source_id=$1 AND slug=$2', [skipSource, slug, `${slug}/README.md`]);
          const snapshot = (await engine.readPageSnapshot(slug, { sourceId: skipSource }))!;
          targets.push({ slug, page_id: Number(snapshot.page.id), revision: snapshot.revision });
        }
        await effect({ sourceId: skipSource, slug: 'withdrawal', kind: 'withdrawal-mirror', data: { version: 2, targets } });
        const walk: number[] = [];
        for (let i = 0; i < 6; i++) walk.push(await pass(20));
        const [mirror] = await rows();
        const skipped = (mirror!.data.skipped ?? []) as Array<{ slug: string; reason: string }>;
        summary.skippedCap = { attempted: walk, state: mirror!.state, attempts: mirror!.attempts, skipped: skipped.length,
          first: skipped[0], last: skipped[skipped.length - 1], reasons: [...new Set(skipped.map(s => s.reason))] };

        // (e) Recovery bytes: a mirror publication on an owned worktree reserves its record against worktree_recovery_bytes.
        await resetEffects();
        const physical = await claimedSource('bytes');
        await engine.putPage('m1', note('m1'), { sourceId: physical.sourceId });
        const page = (await engine.readPageSnapshot('m1', { sourceId: physical.sourceId }))!;
        writeFileSync(join(physical.root, 'm1.md'), serializePageToMarkdown(page.page, page.tags));
        await effect({ sourceId: physical.sourceId, slug: 'withdrawal-bytes', kind: 'withdrawal-mirror', worktree: physical.binding.worktree_id,
          data: { version: 2, targets: [{ slug: 'm1', page_id: Number(page.page.id), revision: page.revision }] } });
        await engine.setConfig('persistence.limits.worktree_recovery_bytes', '1');
        let bytesAttempted: number;
        try { bytesAttempted = await pass(1); }
        finally { await engine.executeRaw("DELETE FROM config WHERE key='persistence.limits.worktree_recovery_bytes'"); }
        const [bytes] = await rows();
        summary.recoveryBytes = { attempted: bytesAttempted, attempts: bytes!.attempts, error: bytes!.error_code, state: bytes!.state };

        expect(summary).toEqual({
          empty: 0,
          clamp: { attempted: [1, 2, 1, 20, 1, 0], committed: 25, attempts: [1], outcomes: [JSON.stringify({ links: 'skipped', reason: 'invalid_write_request' })] },
          sharedBudget: [
            { attempted: 5, recoveries: 3, links: 2, recoveryErrors: ['writer_pool_capacity'] },
            { attempted: 4, recoveries: 4, links: 0, recoveryErrors: ['writer_pool_capacity'] },
          ],
          poolHeld: true,
          gitGroup: { attempted: 1, claimed: 100, unclaimed: 1, unclaimedState: ['queued'] },
          skippedCap: { attempted: [20, 20, 20, 20, 20, 6], state: 'committed', attempts: 106, skipped: 100,
            first: { slug: 'p001', reason: 'metafile' }, last: { slug: 'p100', reason: 'metafile' }, reasons: ['metafile'] },
          recoveryBytes: { attempted: 1, attempts: 1, error: 'request_too_large', state: 'queued' },
        });
        return summary;
    } finally {
      await withEnv(env, () => disposePersistenceConsumer(engine));
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

// Pinned: the Rust arm stops the case on its seeding's raw_sql refusal, after the empty pass.
test('the Rust arm stops the pass-capacity case on its typed refusal, comparing none yet', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-effect-pass-capacity.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 0, refused: 1, diverged: 0 });
});

describe('effect pass capacity on Rust', () => {
  test.skipIf(!rustArmRequested())('an empty pass resolves 0 for every clamp input and calls only served members', async () => {
    const brain = await openRustBrain();
    try {
      const calls: string[] = [];
      const recorded = new Proxy(brain.engine as unknown as BrainEngine, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          return typeof value === 'function' ? (...args: unknown[]) => { calls.push(String(key)); return (value as (...a: unknown[]) => unknown).apply(target, args); } : value;
        },
      });
      const attempted: number[] = [];
      for (const limit of [0, undefined, -5, 50, 3, 20]) {
        attempted.push(await runPersistenceEffects(recorded, config, { hostId: 'e0000000-0000-4000-8000-0000000000a1', limit }));
      }
      // The gated-mirror scan runs at most once per SEGMENTED_WRITER_GATE_TTL_MS per engine, so only the first pass lists.
      const pass = ['listEffectRecoveries', 'transactionDirect'];
      expect({ attempted, calls, unserved: calls.filter((member) => !(member in STORE_MEMBERS)) })
        .toEqual({ attempted: [0, 0, 0, 0, 0, 0], calls: ['listGatedMirrorRequests', ...Array.from({ length: 6 }, () => pass).flat()], unserved: [] });
    } finally {
      await brain.engine.disconnect().catch(() => undefined);
      removeBrainDir(brain.dir);
    }
  }, 60_000);
});
