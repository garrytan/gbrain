/**
 * The nightly replay's seed of a new epoch's copies (docs/guides/shadow-replay.md#seed): the piece seed
 * (`runPieceSeed`) reads the primary in short read-only pieces, and `PieceFanOutTarget` writes every import call to
 * the PGLite copy and the Rust store outside any primary transaction. A stop at a checkpoint (Ctrl-C, SIGTERM, a lost
 * connection) keeps the partial copies; the next run resumes them. A generation the next run cannot resume exactly (a
 * pending import intent left by a hard crash, unreadable progress, missing or damaged sidecars, a binding refusal) is
 * reset: the whole base directory is set aside, deleted and seeded again from empty, in pieces.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import type { EpochPointer } from './capture.ts';
import { readEpoch } from './capture.ts';
import { writePrivateJson } from './capture-state.ts';
import { PieceFanOutTarget, ReplaySeedSidecar, SqlSeedTarget, type ArmImport, type SidecarFaults } from './replay-copy.ts';
import { ReplayError } from './replay-errors.ts';
import { runPieceSeed, SEED_RESUME_STEP, SeedStop, type PieceFaults, type PieceSeedOptions, type PieceSeedRecord, type PieceTarget } from './seed-pieces.ts';
import { readSeedIncomplete, readSeedProgress, type SeedProgressSummary } from './seed-progress.ts';
import { readStoredEmbeddingIdentity } from '../core/stored-embedding-identity.ts';
import type { RustEngineAddonLoad } from '../core/rust-engine/addon-loader.ts';
import type { SeedRecord } from './seed.ts';

export interface BaseManifest {
  version: 1;
  epoch: string;
  /** `before`: when this generation's seed started; `after`: when it finished. Calls between them are `boundary`. */
  cut: { before: number; after: number | null };
  seed: SeedRecord | PieceSeedRecord;
  arms: Record<string, ArmImport>;
}

/** What the seed needs from the nightly run's dependencies. */
export interface ReplaySeedDeps {
  brainKey: string;
  primaryEngine: 'pglite' | 'postgres';
  openPrimary(): Promise<BrainEngine>;
  loadAddon(): Promise<RustEngineAddonLoad>;
  openStore(addon: object, path: string): Promise<PieceTarget & { close(): Promise<void> }>;
  openSql(kind: 'pglite', where: string): Promise<BrainEngine>;
  now?: () => Date;
  /** Aborted by SIGINT or SIGTERM: the seed stops after the import call in flight, at a checkpoint. */
  signal?: AbortSignal;
  /** Test seams: piece options (deadline, call size), piece faults, sidecar faults, and one before publishing. */
  seedOptions?: Partial<Pick<PieceSeedOptions, 'pieceDeadlineMs' | 'importCallRows' | 'batchRows' | 'pieceStartRows' | 'pieceMaxRows'>>;
  seedFaults?: PieceFaults & SidecarFaults & { beforePublish?(): void };
}

/** How tonight's seed started: from empty, resumed, or reset (with the reason) and then seeded from empty. */
export interface SeedStart { mode: 'fresh' | 'resumed' | 'reset'; reset_reason?: string }

/** Stops that leave a generation the next run resumes. Every other stop retires the epoch. */
export const RESUMABLE_SEED_STOPS: ReadonlySet<string> = new Set(['seed_interrupted', 'seed_connection_lost']);
/** Stops of a resume that refused the partial copies (they belong to another store, build or database): reset. */
const BINDING_STOPS: ReadonlySet<string> = new Set(['seed_progress_mismatch', 'seed_progress_orphan', 'seed_progress_corrupt']);

export const REPLAY_RESUME_STEP = 'run gbrain engine shadow replay again: it resumes the seed from its last checkpoint';
export const REPLAY_RESEED_STEP = 'run gbrain engine shadow replay again: it seeds that night\'s copies from empty';

type BaseState = { kind: 'fresh' } | { kind: 'resume'; sidecar: ReplaySeedSidecar } | { kind: 'reset'; reason: string };

/** Reads the base directory, read-only except for cutting back a torn id append. Never opens a store. */
export function inspectBase(base: string, faults?: SidecarFaults): BaseState {
  if (!existsSync(base)) return { kind: 'fresh' };
  const read = readSeedProgress(base, null, { keep: false });
  if (read.kind === 'corrupt') return { kind: 'reset', reason: 'progress_unreadable' };
  if (read.kind === 'none') {
    if (readSeedIncomplete(base) !== null) return { kind: 'reset', reason: 'marker_without_progress' };
    return readdirSync(base).length ? { kind: 'reset', reason: 'leftovers' } : { kind: 'fresh' };
  }
  // Any intent, committed or not: the call may be in one arm and not the other, or in both with its sidecars unsaved.
  if (read.progress.intent !== null) return { kind: 'reset', reason: 'pending_intent' };
  const side = ReplaySeedSidecar.load(base, read.progress.seed_id, faults);
  if (typeof side === 'string') return { kind: 'reset', reason: side };
  return { kind: 'resume', sidecar: side };
}

/**
 * Resets one generation: renames the base directory aside (`<id>.reset` beside it, which a purge and the orphan sweep
 * also delete), deletes it, and creates an empty base. Safe to repeat: an interruption leaves the old base, the aside
 * copy or the empty base, and the next run resets again.
 */
export function resetBase(base: string): void {
  const aside = join(dirname(base), `${basename(base)}.reset`);
  rmSync(aside, { recursive: true, force: true });
  if (existsSync(base)) renameSync(base, aside);
  rmSync(aside, { recursive: true, force: true });
  mkdirSync(base, { recursive: true, mode: 0o700 });
}

/** Seeds (or resumes) the copies of `epoch` under `base`. Throws a `SeedStop` on a stop, anything else on a failure. */
export async function seedEpochPieces(deps: ReplaySeedDeps, cap: string, base: string, epoch: EpochPointer): Promise<{ manifest: BaseManifest; start: SeedStart }> {
  const load = await deps.loadAddon();
  if (!load.ok) throw new ReplayError('shadow_replay_addon_unavailable', `${load.code} (${load.reason})`);
  const addonBuild = typeof (load.addon as { engineBuild?: unknown }).engineBuild === 'string' ? (load.addon as { engineBuild: string }).engineBuild : 'unknown';
  let state = inspectBase(base, deps.seedFaults);
  let start: SeedStart = state.kind === 'reset' ? { mode: 'reset', reset_reason: state.reason } : { mode: state.kind === 'resume' ? 'resumed' : 'fresh' };
  if (state.kind === 'reset') { resetBase(base); state = { kind: 'fresh' }; }
  else mkdirSync(base, { recursive: true, mode: 0o700 });
  if (state.kind === 'fresh') return { manifest: await seedOnce(deps, cap, base, epoch, load.addon, addonBuild, state), start };
  try {
    return { manifest: await seedOnce(deps, cap, base, epoch, load.addon, addonBuild, state), start };
  } catch (e) {
    // A resume the copies no longer bind to (the plan, the addon or the primary changed) restarts once from empty.
    if (!(e instanceof SeedStop && BINDING_STOPS.has(e.code))) throw e;
    start = { mode: 'reset', reset_reason: `binding_${e.reason ?? e.code}` };
  }
  resetBase(base);
  return { manifest: await seedOnce(deps, cap, base, epoch, load.addon, addonBuild, { kind: 'fresh' }), start };
}

async function seedOnce(deps: ReplaySeedDeps, cap: string, base: string, epoch: EpochPointer, addon: object, addonBuild: string,
  state: { kind: 'fresh' } | { kind: 'resume'; sidecar: ReplaySeedSidecar }): Promise<BaseManifest> {
  const storePath = join(base, 'rust');
  const store = await deps.openStore(addon, storePath);
  let primary: BrainEngine | null = null;
  let pglite: BrainEngine | null = null;
  try {
    const plan = await store.seedPlan();
    primary = await deps.openPrimary();
    pglite = await deps.openSql('pglite', join(base, 'pglite'));
    const sql = new SqlSeedTarget(pglite, plan);
    let sidecar: ReplaySeedSidecar;
    let seedId: string | undefined;
    if (state.kind === 'fresh') {
      // Copies get the brain's own embedding layout (dimensions, model), not this process's defaults.
      const identity = await readStoredEmbeddingIdentity(primary);
      const init = identity?.model ? { embedding: { dimensions: identity.dimensions, model: identity.model } } : {};
      await (pglite.initSchema as (o?: object) => Promise<void>).call(pglite, init);
      await sql.clearAll();
      const started = deps.now?.() ?? new Date();
      seedId = `seed-${started.toISOString().replace(/[-:.]/g, '')}-${randomUUID().slice(0, 8)}`;
      sidecar = ReplaySeedSidecar.start(base, seedId, Date.now(), deps.seedFaults);
    } else {
      sidecar = state.sidecar;
    }
    const target = new PieceFanOutTarget(store, sql, sidecar);
    const { record } = await runPieceSeed(primary, target, {
      dir: base, storePath, brain: deps.brainKey, primaryEngine: deps.primaryEngine, addonBuild, budgetMs: null,
      ...(deps.now ? { now: deps.now } : {}), ...(deps.signal ? { signal: deps.signal } : {}), ...(seedId ? { seedId } : {}),
      ...deps.seedOptions, ...(deps.seedFaults ? { faults: deps.seedFaults } : {}),
    });
    deps.seedFaults?.beforePublish?.();
    await sql.finish(primary);
    const current = readEpoch(cap);
    if (current?.id !== epoch.id || current.state !== 'recording') throw new ReplayError('shadow_replay_purged', 'the epoch was invalidated while it was seeded');
    writePrivateJson(join(base, 'seeded-ids.json'), sidecar.sortedIds());
    const manifest: BaseManifest = { version: 1, epoch: epoch.id, cut: { before: sidecar.state.cut_before, after: Date.now() }, seed: record, arms: sidecar.state.arms };
    writePrivateJson(join(base, 'manifest.json'), manifest);
    return manifest;
  } finally {
    await primary?.disconnect().catch(() => undefined);
    await pglite?.disconnect().catch(() => undefined);
    await store.close().catch(() => undefined); // silent-read-ok: closing the seed's Rust store after the seed finished or failed; the seed's own outcome is what counts
  }
}

/** The safe view of a seed stop: codes, names, the checkpoint summary and what happened to the copies. */
export function seedStopView(stop: SeedStop, copies: 'kept' | 'retired'): Record<string, unknown> {
  const d = stop.detail;
  return {
    code: stop.code, ...(stop.reason ? { reason: stop.reason } : {}),
    ...(d.relation !== undefined ? { relation: d.relation } : {}), ...(d.phase !== undefined ? { phase: d.phase } : {}),
    message: stop.message, ...(stop.progress ? { progress: stop.progress satisfies SeedProgressSummary } : {}), copies,
  };
}

/** The seed command's fix with its resume step replaced by the replay's (a stop the replay cannot resume reseeds). */
export function replayFix(stop: SeedStop, copies: 'kept' | 'retired'): string {
  const step = copies === 'kept' ? REPLAY_RESUME_STEP : REPLAY_RESEED_STEP;
  const fix = stop.fix.split(SEED_RESUME_STEP).join(step);
  // A remedy that names a seed-command step (--restart, status) does not apply to the replay's copies.
  if (/engine shadow (seed|status)/.test(fix)) return `Read the cause above and fix it, then ${step}.`;
  return /^[a-z]/.test(fix) ? fix[0]!.toUpperCase() + fix.slice(1) : fix;
}

/** Up to six stack frames as `function file:line`, without messages, directories or values. */
export function redactedTrace(e: unknown): string[] {
  const stack = String((e as Error | null)?.stack ?? '');
  return stack.split('\n').map(l => l.trim()).filter(l => l.startsWith('at ')).slice(0, 6).map(l => {
    const m = /^at (?:(?:async )?([\w$.<>]+) )?\(?(?:file:\/\/)?(?:[^()\s]*\/)?([^/()\s:]+):(\d+)(?::\d+)?\)?$/.exec(l);
    return m ? `${m[1] ?? '<anonymous>'} ${m[2]}:${m[3]}` : 'frame';
  });
}

/**
 * Maps a failed seed to the replay error the command prints. The copies were deleted; the recording stays. When the
 * deletion of the copies failed too (`resetFailed`), the error keeps its own code and fix text and names that failure.
 */
export function seedFailure(e: unknown, resetFailed: unknown = null): ReplayError {
  const err = seedError(e);
  if (resetFailed === null) return err;
  return new ReplayError(err.code, `${err.detail}; the partial copies could not be deleted (${safeCode(resetFailed)})`, err.info);
}

const safeCode = (e: unknown): string => {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : (e as Error | null)?.name ?? 'Error';
};

function seedError(e: unknown): ReplayError {
  if (e instanceof ReplayError) return e;
  if (e instanceof SeedStop) {
    return new ReplayError('shadow_replay_seed_failed', `${e.code}${e.reason ? ` (${e.reason})` : ''}: ${e.message}`, { fix: replayFix(e, 'retired'), seed: seedStopView(e, 'retired') });
  }
  return new ReplayError('shadow_replay_seed_failed', `error code ${safeCode(e)}`, { trace: redactedTrace(e) });
}
