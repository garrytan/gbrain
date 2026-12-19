import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import type { CycleReport } from '../../src/core/cycle.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { runPhaseSynthesizeConcepts } from '../../src/core/cycle/synthesize-concepts.ts';
import { makeAutopilotGlobalMaintenanceHandler, readGlobalMaintenanceProgress } from '../../src/core/minions/handlers/autopilot-global-maintenance.ts';
import { markNotAdmitted, opError } from '../../src/core/ops/contract.ts';
import { isRefreshFenceRefusal } from '../../src/core/persistence/admission-retry.ts';
import { refreshWorktree } from '../../src/core/persistence/worktree-refresh.ts';
import { performManagedSync } from '../../src/core/persistence/sync-run.ts';
import { managedBrain, type ManagedBrain } from '../helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from '../helpers/test-backends.ts';
import { commitFile, git, page } from '../helpers/worktree-refresh-fixture.ts';
import { withEnv } from '../helpers/with-env.ts';

const phase = 'synthesize_concepts';
const slug = 'concepts/storage-example';
const original = '---\ntype: concept\ntitle: Storage\nsynthesized_by: synthesize_concepts-v0.41\nvisibility: private\n---\nOld narrative.\n';
const upstream = (root: string) => join(root, '..', 'upstream');

function setup(root: string, concepts: string[], atomCount: number) {
  const remote = join(root, '..', 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, upstream(root)], { stdio: 'ignore' });
  commitFile(upstream(root), `${slug}.md`, original);
  for (let i = 1; i <= atomCount; i++) commitFile(upstream(root), `atoms/input-${i}.md`,
    `---\ntitle: Input ${i}\ntype: atom\nconcepts: ${JSON.stringify(concepts)}\nvisibility: private\n---\nObservation ${i}.\n`);
  git(upstream(root), 'push', '-q', 'origin', 'main');
  execFileSync('git', ['clone', '-q', remote, root], { stdio: 'ignore' });
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const fixture = (run: (brain: ManagedBrain) => Promise<void>, concepts = [slug], atomCount = 2) =>
    withEnv({ GBRAIN_SCHEMA_PACK: 'gbrain-creator', GBRAIN_REFRESH_BARRIER: '1' }, () => managedBrain(async brain => {
      await performManagedSync(brain.engine, { sourceId: 'default', noPull: true, noEmbed: true });
      await run(brain);
    }, { setup: ({ root }) => setup(root, concepts, atomCount), databaseUrl }));
  const duringRefresh = async ({ engine, root }: ManagedBrain, run: () => Promise<void>) => {
    commitFile(upstream(root), 'notes/incoming.md', page('Incoming', 'Independent change.'));
    git(upstream(root), 'push', '-q', 'origin', 'main');
    const refresh = await refreshWorktree(engine, 'default', { hooks: { boundary: async point => {
      if (point === 'syncing') await run();
    } } });
    expect(refresh.status).toBe('completed');
  };

  test(`${backend}: a refresh refusal does not back off concept maintenance after release`, () => fixture(async brain => {
    const { engine, root } = brain;
    const job = makeAutopilotGlobalMaintenanceHandler(engine);
    let id = 0;
    const run = () => job({ id: ++id, attempts_made: 0, data: { phases: [phase], repoPath: root } } as never) as Promise<{ status: string; report: CycleReport }>;
    const file = () => readFileSync(join(root, `${slug}.md`), 'utf8');
    const requests = () => engine.executeRaw("SELECT state FROM persistence_requests WHERE operation='submit_job' AND intent->>'kind'='managed_maintenance_page' AND slug=$1", [slug]);
    await duringRefresh(brain, async () => {
      for (let n = 0; n < 3; n++) {
        const result = await run();
        expect(result.status).toBe('partial');
        expect(result.report.phases[0]).toMatchObject({ phase, status: 'warn', details: {
          concepts_written: 0, failures: [], publication_pending: [{ concept: 'storage-example', reason: expect.stringMatching(/^worktree_refreshing: not admitted/) }],
        } });
        expect((await readGlobalMaintenanceProgress(engine)).failures?.[phase]).toBeUndefined();
      }
      expect(file()).toBe(original);
      expect(await requests()).toEqual([]);
      const [rollup] = await engine.executeRaw("SELECT sum(round_completed_count)::int AS rounds, sum(halt_count)::int AS halts FROM extract_rollup_7d WHERE kind='concepts'");
      expect(rollup).toEqual({ rounds: 0, halts: 0 });
    });
    const next = await run();
    expect(next.report.phases[0]).toMatchObject({ status: 'ok', details: { concepts_written: 1 } });
    expect(file()).not.toBe(original);
    expect(await requests()).toEqual([{ state: 'committed' }]);
    expect((await run()).report.phases[0]!.details.skipped_unchanged).toEqual([slug]);
    expect(await requests()).toEqual([{ state: 'committed' }]);
  }), 120_000);

  const firstBatch = Array.from({ length: 50 }, (_, i) => `concepts/archive-${i}`);
  test(`${backend}: a committed concept batch survives a later refusal and is not republished`, () => fixture(async brain => {
    const { engine, root } = brain;
    const run = () => runPhaseSynthesizeConcepts(engine, { brainDir: root });
    const rows = () => engine.executeRaw("SELECT slug, state FROM persistence_requests WHERE operation='submit_job' AND intent->>'kind'='managed_maintenance_page' ORDER BY slug");
    await duringRefresh(brain, async () => {
      const partial = await run();
      expect(partial).toMatchObject({ status: 'warn', details: { concepts_written: 50, groups_found: 51 } });
      expect(partial.details.publication_pending).toHaveLength(1);
      expect(await rows()).toEqual([...firstBatch].sort().map(slug => ({ slug, state: 'committed' })));
    });
    const next = await run();
    expect(next).toMatchObject({ status: 'ok', details: { concepts_written: 1 } });
    expect(next.details.skipped_unchanged).toHaveLength(50);
    expect(await rows()).toEqual([...firstBatch, slug].sort().map(slug => ({ slug, state: 'committed' })));
  }, [...firstBatch, slug]), 180_000);

  test(`${backend}: no inline retry, cancellation and unproven or unrelated failures propagate`, () => fixture(async brain => {
    const { engine, root } = brain;
    await duringRefresh(brain, async () => {
      const abort = new AbortController();
      const transaction = engine.transaction;
      const model = 'anthropic:claude-sonnet-4-6';
      await engine.setConfig('models.dream.synthesize', model);
      let calls = 0;
      const run = () => runPhaseSynthesizeConcepts(engine, { brainDir: root, signal: abort.signal, _chat: async () => {
        calls++;
        const text = 'A complete narrative about this concept.';
        return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 1000, output_tokens: 1000,
          cache_read_tokens: 0, cache_creation_tokens: 0 }, model, providerId: 'anthropic' };
      } });
      const spend = async () => (await engine.executeRaw<{ cost: number }>("SELECT sum(cost_usd)::float8 AS cost FROM extract_rollup_7d WHERE kind='concepts'"))[0]!.cost;
      let attempts = 0;
      let inject: unknown;
      engine.transaction = async function (this: BrainEngine, fn, opts) {
        try { return await transaction.bind(this)(fn, opts); }
        catch (error) {
          if (!isRefreshFenceRefusal(error)) throw error;
          attempts++;
          if (inject === abort) abort.abort();
          else if (inject) throw inject;
          throw error;
        }
      };
      try {
        expect((await run()).status).toBe('warn');
        expect(attempts).toBe(1);
        const ambiguous = markNotAdmitted(opError('worktree_refreshing', 'mixed evidence', 'inspect', { retryable: true }));
        ambiguous.writeRequest = { state: 'queued', request_id: crypto.randomUUID(), retry_after_ms: 1000 };
        for (const error of [opError('worktree_refreshing', 'no proof', 'inspect', { retryable: true }), ambiguous,
          opError('permission_denied', 'denied', 'inspect'), opError('write_outcome_unknown', 'unknown', 'inspect')]) {
          inject = error;
          await expect(run()).rejects.toBe(error);
        }
        const beforeAbort = await spend();
        expect(beforeAbort).toBeGreaterThan(0);
        inject = abort;
        await expect(run()).rejects.toMatchObject({ name: 'AbortError' });
        expect(attempts).toBe(6);
        expect(calls).toBe(6);
        expect(await spend()).toBeGreaterThan(beforeAbort);
      } finally { engine.transaction = transaction; }
    });
  }, [slug], 5), 120_000);
}
