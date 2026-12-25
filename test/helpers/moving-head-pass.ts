/**
 * Shared fixture for the GST-3534 moving-HEAD pass tests
 * (test/sync-pass-moving-head-gst3534.test.ts and
 * test/sync-pass-moving-head-gst3534-unsettled.test.ts): a managed brain seeded
 * with 120 notes in a real Git repo, and one pass whose rounds 2-4 each
 * start with a writer committing. Call it inside the per-backend describe.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { installFaultHook, type FaultDetail, type FaultPoint } from '../../src/core/persistence/fault-points.ts';
import type { ConversionBinding } from '../../src/core/persistence/sync-pass.ts';
import { performManagedSync } from '../../src/core/persistence/sync-run.ts';
import { readSyncStatus } from '../../src/core/persistence/sync-status.ts';
import { managedBrain } from './managed-brain.ts';
import { isolatedPersistencePostgres } from './persistence-postgres.ts';
import { requirePostgresTestDatabase } from './test-backends.ts';
import { withEnv } from './with-env.ts';

export const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid',
  '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export const note = (title: string, body: string) => `---\ntype: concept\ntitle: ${title}\n---\n\n${body}\n`;
export const OPTS = { sourceId: 'default', noPull: true, noEmbed: true, noExtract: true };
const SEEDED = 120;
export type Round = { round: number; head: string; patched: boolean };
export type Convergence = { kind: string; outcome: string; stop_reason: string | null; levels: { heads: number } | null; stamped_behind: { commit: string; head_seen: string } | null };

/** A round's commit and whether its `I⋈P` read patched the previous one, from its `sync:level_read` detail. */
export const roundOf = (detail: FaultDetail): Round => ({ round: detail.round!, head: (detail.level!.shadow as { head: string }).head, patched: detail.level!.confirm?.taken === true });

export function movingHeadFixture(backend: string, seeded = SEEDED) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const open = databaseUrl ? () => isolatedPersistencePostgres(databaseUrl) : undefined;
  const setup = ({ root }: { root: string }) => {
    mkdirSync(join(root, 'notes'), { recursive: true }); git(root, 'init', '-q');
    for (let i = 0; i < seeded; i++) writeFileSync(join(root, `notes/n${i}.md`), note(`n${i}`, `The body of n${i}.`));
    git(root, 'add', '-A'); git(root, 'commit', '-qm', 'notes');
  };
  const brain = (run: Parameters<typeof managedBrain>[0]) => withEnv({ GBRAIN_SYNC_LEVEL_REUSE_VERIFY: '1' }, () => managedBrain(run, { databaseUrl, ...(open ? { open } : {}), setup }));
  const commit = (root: string, message: string) => { git(root, 'add', '-A'); git(root, 'commit', '-qm', message); };
  const write = (root: string, name: string) => { writeFileSync(join(root, `notes/${name}.md`), note(name, `The body of ${name}.`)); commit(root, `write ${name}`); };
  /** Round r's writer for the liveness case: the same note edited, and another note deleted, in one commit. */
  const churn = (root: string, r: number) => { writeFileSync(join(root, 'notes/n0.md'), note('n0', `Edit ${r}.`)); rmSync(join(root, `notes/n${r}.md`)); commit(root, `churn ${r}`); };
  const slugs = async (engine: BrainEngine, like = 'notes/w%') => (await engine.executeRaw<{ slug: string }>(
    "SELECT slug FROM pages WHERE source_id='default' AND deleted_at IS NULL AND slug LIKE $1 ORDER BY slug", [like])).map(row => row.slug);
  const body = async (engine: BrainEngine, slug: string) => (await engine.executeRaw<{ compiled_truth: string }>(
    "SELECT compiled_truth FROM pages WHERE source_id='default' AND slug=$1 AND deleted_at IS NULL", [slug]))[0]?.compiled_truth.trim() ?? null;
  const lastCommit = async (engine: BrainEngine) => (await engine.executeRaw<{ c: string }>("SELECT last_commit AS c FROM sources WHERE id='default'"))[0]!.c;
  const convergence = async (engine: BrainEngine) => (await readSyncStatus(engine, 'default')).convergence as Convergence;
  /**
   * One pass whose rounds 2-4 each start with `writer(r)` committing, then `also[r]`; `hook` sees every fault point. Returns the
   * pass, the rounds' level reads, the confirm reads and the HEAD after the writes.
   */
  const movingPass = async (engine: BrainEngine, root: string, writer: (r: number) => void, also: Record<number, () => unknown> = {},
    hook?: (point: FaultPoint, detail: FaultDetail, round: number) => void | Promise<void>, opts: typeof OPTS & { exclude?: string[]; conversionBinding?: ConversionBinding } = OPTS) => {
    const seen: Round[] = [], confirms: boolean[] = [];
    let round = 0;
    installFaultHook(async (point, detail) => {
      if (point === 'sync:round_start') { round = detail.round!; if (round > 1) { writer(round); await also[round]?.(); } }
      if (point === 'sync:level_read' && detail.level) seen.push(roundOf(detail));
      if (point === 'sync:confirm_behind') confirms.push(detail.settled === true);
      await hook?.(point, detail, round);
    });
    try { return { pass: await performManagedSync(engine, opts), seen, confirms, head: git(root, 'rev-parse', 'HEAD') }; } finally { installFaultHook(undefined); }
  };
  const writes = (root: string) => { let n = 0; return () => write(root, `w${++n}`); };
  return { brain, commit, write, churn, slugs, body, lastCommit, convergence, movingPass, writes };
}
