/**
 * Failback (`gbrain engine swap --to pglite|postgres`, docs/guides/engine-swap.md#failback): moves a swapped brain back
 * from the Rust engine to its old primary, keeping every write the Rust engine acknowledged.
 *
 * The old primary is not kept current after a swap; it stays fenced at cutover. Failback copies the Rust engine's
 * answers back into it under the same write fence, then proves the copy with the same read calls on both engines:
 *
 *   planned  -> copied     every page part, fact, open loop, config key and source that differs is written, inside
 *                          the swap run's graduation transaction (failback-copy.ts);
 *   copied   -> verified   the two engines are read again and must agree on every read call; the reverse fingerprint
 *                          probe must find no fact whose fingerprint differs on the primary;
 *   verified -> switched   no other writer, then the config names the old engine again (and its saved database_url);
 *                          a last read of both engines must still agree, or the config goes back to the Rust engine;
 *   switched -> succeeded  the fence is dropped and the graduation row closed in one transaction, and a fresh process
 *                          resolves the route to the old engine.
 *
 * Every refusal before `planned` writes nothing. The Rust store is never written and stays as the recovery point. The
 * Rust store's shadow digests are not used: writes made after the swap never update them.
 */
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { loadConfigFileOnly, toEngineConfig } from '../config.ts';
import { shadowBrainKey } from '../../shadow/state.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { dropCarryTracking } from '../engine-sql/managed-carry-tracking.ts';
import { dropGraduationFence, readGraduationRow, setSourceState, withGraduationRun } from '../persistence/graduation-schema.ts';
import { hasFingerprintFunctions, probeOnPrimary } from '../../shadow/fingerprints.ts';
import { readSwapRecord, REAL_FS, writeSwapRecord, type FailbackState, type SwapFs, type SwapRecord } from './record.ts';
import { swapRefusal, type SwapRefusalReason } from './refusals.ts';
import { restoreAuthority, switchAuthority, type RouteProber, type RouteProbe } from './route.ts';
import { copyBack, diffBrains, mismatchesOf, type FailbackDiff, type Mismatch } from './failback-copy.ts';
import type { PageRef } from './failback-read.ts';
import { copyManaged, failbackSourceIds, managedGate, managedMismatch, managedPart, managedStop, verifyManaged, withFailbackWrite, writeMode, type ManagedCtx, type ManagedFailbackDeps, type ManagedPart } from './managed-failback.ts';
import { FACT_COLUMNS_WITHOUT_READ, failbackLosses, hashOf, MANAGED_FAILBACK_RELATIONS, isSegmented, refKey, UnboundedReadError, type FailbackLosses } from './failback-read.ts';
import { withFailbackOwner, type FailbackOwnerDeps } from './failback-owner.ts';
import { engineSwapFence } from '../rust-engine/swap-fence-op.ts';
import { readBrainRef } from '../brain-ref.ts';

/** The losses failback accepts and shows with counts before it writes; every other loss is named in `losses`. */
export const FAILBACK_ACCEPTED_LOSSES = ['page_version_collapse', 'new_row_ids'] as const;

/** Stated in every plan and report: what failback cannot use. */
export const FAILBACK_KNOWN_LIMITS = [
  'The Rust store\'s shadow digests are written only by the seed and the follower; writes made after the swap do not update them, so failback never reads them.',
  'Files with no page are not listed by any Rust read call (listFiles is not served); their rows keep the state they had at the swap.',
  'No read call returns a fact\'s fence row, event type, dimension or attribution (facts.row_num, source_markdown_slug, event_type, dimension, value, value_hash, dim_status, attributed_to), so a fact added on Rust after the swap makes failback refuse by name.',
] as const;

/**
 * Stated in the swap plan: what a remote caller loses on the Rust engine. A brain with remote callers does not swap yet
 * (remote_access_unserved); once it can, the reads the store does not model are the named loss
 * (RUST_ENGINE.md row 32e-b-5), and an OAuth app signs in again each time its access token expires (row OA-1: the
 * Rust token endpoint issues no refresh token). The owner's remote read is served (row RA-1, closed).
 */
export const RUST_REMOTE_LIMITS = [
  'On a Rust brain a labelled-only member with an audience of several identities, and an audience of several identities of ordinary members, refuse by name (engine_capability_missing, fail closed, RUST_ENGINE.md row 32e-b-5); the brain owner, other remote callers and the local CLI read as on the old engine.',
  'On Rust, OAuth apps must sign in again each time their access token expires, until refresh-token family revoke ships on Rust.',
] as const;

/** The fingerprint guard's rule, in plain words, for the swap and failback plans and the guide. */
export const FINGERPRINT_RULE_TEXT = 'Fingerprint rule (the probe\'s own rule, both directions): where the Postgres or PGLite engine\'s lower() or whitespace class differs from the Rust engine on some characters, the run stops only if a stored fact holds one; with no such character, any probe mismatch stops it. Stock Postgres differs on dozens of rare characters (for example U+0085, next line), so its probe always reports mismatches; a brain whose facts hold none of them is not affected.';

/** Stated in the swap plan: after a swap the old engine falls behind, and failback is the way back. */
export const WAY_BACK_TEXT = 'After a swap, the old engine is not kept current; failback (gbrain engine swap --to <old engine>) copies the Rust store back under a write fence.';

export interface FailbackDeps extends ManagedFailbackDeps, FailbackOwnerDeps {
  /** The old primary, connected as the swap run (its connect gate exempts the run). */
  primary: BrainEngine;
  /** The Rust engine at the swap's store (any engine that serves the same read calls, in tests). */
  rust: BrainEngine;
  recordPath: string;
  brainKey: string;
  /** The swap run directory: the saved database_url of a Postgres brain lives here. */
  runDir: string;
  /** Names another active writer of the brain (either engine), or null. Checked before the copy and before the switch. */
  writers: () => Promise<string | null>;
  prober: RouteProber;
  /** A refusal when an environment variable or service still selects the Rust engine's route. */
  routeCheck?: () => OperationError | null;
  fs?: SwapFs;
  now?: () => Date;
  progress?: (line: string) => void;
  /** Test-only: runs after the copy, before the verification. */
  beforeVerify?: () => Promise<void>;
  /** Runs before the route probe: the CLI closes both engines here, so a fresh process can open the old one. */
  beforeProbe?: () => Promise<void>;
}

export interface FailbackPlan {
  run_id: string;
  target: string;
  plan_hash: string;
  pages: FailbackDiff['counts'];
  facts: { add: number; change: number; remove: number };
  open_loops: { add: number; change: number; remove: number };
  config: { add: number; change: number; remove: number };
  sources: { add: number; change: number; remove: number };
  losses: { accepted: Array<{ name: typeof FAILBACK_ACCEPTED_LOSSES[number]; count: number; detail: string }> } & FailbackLosses;
  known_limits: readonly string[];
  /** Present for a managed brain only (managed-failback.ts managedPart): the relations carried, what is not, and the export's digest. */
  managed?: ManagedPart;
}

const DIAG = (): string => randomUUID().slice(0, 8);
const counts = (d: { add: unknown[]; change: unknown[]; remove: unknown[] }) => ({ add: d.add.length, change: d.change.length, remove: d.remove.length });

function unavailable(message: string): OperationError {
  return swapRefusal('failback_unavailable', message, 'Failback undoes a finished swap only; read `gbrain engine swap --status`. Nothing was written.');
}

/**
 * True when a run stopped after restoreAuthority moved the config back to the old engine and before the record said
 * `switched`: the record is at `verified`, the config names the old engine, and the old primary is still fenced.
 * Neither engine takes writes then, so runFailback finishes the run from its last check instead of refusing. A Postgres
 * config (no database path) must name the same brain: its brain key, where the config yields one, is the record's.
 */
export function strandedAfterRestore(record: SwapRecord): boolean {
  if (record.failback?.state !== 'verified' || !record.switch) return false;
  const file = loadConfigFileOnly();
  const previous = record.switch.previous;
  if (!file || String(file.engine ?? '') !== previous.engine) return false;
  if (!previous.database_path) {
    const key = file.database_url ? shadowBrainKey(toEngineConfig(file)) : null;
    return key !== null && key === record.brain.key;
  }
  return typeof file.database_path === 'string' && resolve(file.database_path) === resolve(previous.database_path);
}

/** The swap record, checked: a succeeded swap with a recorded switch whose old primary still records the run. */
async function checkedRecord(deps: FailbackDeps): Promise<SwapRecord> {
  const record = readSwapRecord(deps.recordPath);
  if (!record || record.state !== 'succeeded' || !record.switch) {
    throw unavailable(record ? `the swap run ${record.run_id} is at ${record.state}, not succeeded.` : 'no swap run of this brain is recorded.');
  }
  const switched = record.failback?.state === 'switched';
  const engine = String(loadConfigFileOnly()?.engine ?? '');
  if (!switched && engine !== 'rust' && !strandedAfterRestore(record)) throw unavailable(`the config names the ${engine || 'unknown'} engine, not rust.`);
  const row = await readGraduationRow(deps.primary);
  // After the switch a stop can land after the fence was dropped: the row then already records rolled_back.
  if (!row || row.role !== 'source' || row.run_id !== record.run_id || !(row.state === 'cutover' || (switched && row.state === 'rolled_back'))) {
    throw unavailable(`the old primary does not record swap run ${record.run_id} at cutover (it records ${row ? `${row.role} ${row.run_id} at ${row.state}` : 'no graduation row'}).`);
  }
  return record;
}

async function readDiff(deps: FailbackDeps): Promise<FailbackDiff> {
  try {
    return await diffBrains(deps.rust, deps.primary);
  } catch (error) {
    if (error instanceof UnboundedReadError) throw unavailable(`${error.table}: ${error.message}.`);
    throw error;
  }
}

function planOf(record: SwapRecord, diff: FailbackDiff, losses: FailbackLosses, managed: ManagedPart | null = null): FailbackPlan {
  const segmented = diff.pages.filter(d => d.parts.includes('page') && (isSegmented(d.primary) || isSegmented(d.rust))).map(d => refKey(d.ref));
  if (segmented.length) throw unavailable(`page(s) ${segmented.slice(0, 5).join(', ')}${segmented.length > 5 ? ', ...' : ''} keep their body in segments and changed on Rust; failback cannot rewrite a segmented body yet.`);
  const imaged = diff.pages.filter(d => d.parts.includes('chunks') && (d.rust?.parts.chunks as Array<{ modality?: unknown }> | undefined)
    ?.some(c => c.modality != null && c.modality !== 'text')).map(d => refKey(d.ref));
  if (imaged.length) {
    throw unavailable(`page(s) ${imaged.slice(0, 5).join(', ')}${imaged.length > 5 ? ', ...' : ''} changed on Rust and hold image chunks; no Rust read call returns content_chunks.embedding_image or embedding_multimodal, so failback refuses rather than drop them.`);
  }
  if (diff.facts.add.length) {
    throw unavailable(`${diff.facts.add.length} fact(s) were added on the Rust engine after the swap, and no Rust read call returns ${FACT_COLUMNS_WITHOUT_READ.map(c => `facts.${c}`).join(', ')}; failback would lose those values, so it refuses until the Rust fact read returns them.`);
  }
  if (diff.sources.remove.length) throw unavailable(`source(s) ${diff.sources.remove.join(', ')} exist on the old primary but not on the Rust engine; failback never deletes a source.`);
  return {
    run_id: record.run_id,
    target: record.switch!.previous.engine,
    plan_hash: hashOf([record.run_id, record.switch!.previous.engine, diff.hash, ...(managed ? [managed.export_digest] : [])]).slice(0, 16),
    pages: diff.counts, facts: counts(diff.facts), open_loops: counts(diff.open_loops), config: counts(diff.config), sources: counts(diff.sources),
    losses: {
      accepted: [
        { name: 'page_version_collapse', count: diff.counts.changed,
          detail: 'A page changed on Rust gets one new version on the old primary for all its Rust-side edits; the versions the Rust engine recorded are not copied.' },
        { name: 'new_row_ids', count: diff.counts.added, detail: 'A page created on Rust after the swap gets a new row id on the old primary (facts, takes and files keep theirs).' },
      ],
      ...(managed ? { ...losses, not_carried_tables: losses.not_carried_tables.filter(t => !MANAGED_FAILBACK_RELATIONS.includes(t)) } : losses),
    },
    known_limits: FAILBACK_KNOWN_LIMITS,
    ...(managed ? { managed } : {}),
  };
}

/** The managed context of a run: `pages` are the Rust engine's live pages of the diff read for this step. */
function managedCtx(deps: FailbackDeps, record: SwapRecord, pages: ReadonlyMap<number, PageRef>, mode: 'plan' | 'run'): ManagedCtx {
  return { primary: deps.primary, rust: deps.rust, managedExport: deps.managedExport, hostId: deps.hostId, managedSwitchEnv: deps.managedSwitchEnv,
    managedMaxRows: deps.managedMaxRows, managedPageSize: deps.managedPageSize, runId: record.run_id, pages: { rust: pages, mode } };
}

/**
 * The diff, the managed part (null for an unmanaged brain) and the plan they make. Read only. Whether the brain is
 * managed, and the managed-swap switch, are checked before either engine's content is read.
 */
async function currentPlan(deps: FailbackDeps, record: SwapRecord): Promise<{ plan: FailbackPlan; managed: ManagedPart | null; diff: FailbackDiff }> {
  const managedBrain = await managedGate(managedCtx(deps, record, new Map(), 'plan'), record);
  const diff = await readDiff(deps);
  const managed = await managedPart(managedCtx(deps, record, diff.rustPages, 'plan'), record, diff, managedBrain);
  return { plan: planOf(record, diff, await failbackLosses(deps.primary), managed), managed, diff };
}

/** Read only: the preconditions, what differs, the closed loss list and the plan hash. */
export async function planFailback(deps: FailbackDeps): Promise<FailbackPlan> {
  return withFailbackOwner(deps, planFailbackOwned);
}

async function planFailbackOwned(deps: FailbackDeps): Promise<FailbackPlan> {
  const record = await checkedRecord(deps);
  const plan = (await currentPlan(deps, record)).plan;
  // A stranded preview describes the already confirmed operation, not a fresh copy of the remaining differences.
  // runFailback still verifies both images and rejects every replacement hash before releasing authority.
  if ((record.failback?.state === 'switched' || strandedAfterRestore(record)) && record.failback?.plan_hash) {
    plan.plan_hash = record.failback.plan_hash;
  }
  return plan;
}

function save(record: SwapRecord, deps: FailbackDeps, to: FailbackState): void {
  const at = (deps.now?.() ?? new Date()).toISOString();
  record.failback = { ...record.failback!, state: to, updated_at: at, error: null };
  record.updated_at = at;
  writeSwapRecord(deps.recordPath, record, deps.fs ?? REAL_FS);
  deps.progress?.(`engine failback: ${to}`);
}

function fail(record: SwapRecord, deps: FailbackDeps, code: string, reason: SwapRefusalReason): void {
  const at = (deps.now?.() ?? new Date()).toISOString();
  record.failback = { ...record.failback!, updated_at: at, error: { state: record.failback!.state, code, reason, diagnostic_id: DIAG(), at } };
  writeSwapRecord(deps.recordPath, record, deps.fs ?? REAL_FS);
}

function describe(mismatches: readonly Mismatch[]): string {
  const shown = mismatches.slice(0, 5).map(m => `${m.part} ${m.key}`).join('; ');
  return `${mismatches.length} read(s) differ between the engines (${shown}${mismatches.length > 5 ? '; ...' : ''})`;
}

async function writerRefusal(deps: FailbackDeps): Promise<OperationError | null> {
  const writer = await deps.writers();
  return writer ? swapRefusal('brain_in_use', `another writer is active: ${writer}.`,
    'Failback holds both engines while it copies and switches, so every other writer must stop first. Stop it, then run failback again.') : null;
}

/** The reverse fingerprint guard: the old primary's fingerprint function must agree with the Rust engine's on every stored fact. */
async function reverseFingerprints(primary: BrainEngine): Promise<'pass'> {
  if (!(await hasFingerprintFunctions(primary))) {
    throw swapRefusal('verification_incomplete', 'the old primary has no fingerprint functions, so the reverse fingerprint check cannot run.',
      'Run gbrain apply-migrations on the old primary, then run failback again. The Rust engine keeps authority.');
  }
  const probe = await probeOnPrimary(primary);
  // The probe's own rule (src/shadow/fingerprints.ts probeState): where the server's lower()/[[:space:]] differ on some
  // code points, only a stored fact holding one fingerprints differently; with no differing code point, any corpus
  // mismatch is unexplained and refuses.
  const affected = probe.differing_code_points_total > 0 ? probe.facts_with_differing_code_points > 0 : probe.corpus_mismatches > 0;
  if (affected) {
    throw swapRefusal('fingerprint_semantics_differ',
      `${probe.facts_with_differing_code_points} stored fact(s) hold a code point whose fingerprint differs on the old primary (${probe.corpus_mismatches} probe mismatch(es)).`,
      'Fact deduplication would treat those facts differently after failback. The Rust engine keeps authority.');
  }
  return 'pass';
}

function probeOk(p: RouteProbe, previous: { engine: string; database_path: string }): boolean {
  if (!p.ok || p.effective_engine !== previous.engine) return false;
  return !previous.database_path || (p.database_path !== null && resolve(p.database_path) === resolve(previous.database_path));
}

/** The code and reason a stop records: a managed stop's code, the error's `snake_word:` code, the operation error's code or reason. */
function stopOf(error: unknown): { code: string; reason: SwapRefusalReason; thrown: unknown } {
  const stop = managedStop(error);
  const typed = (error as OperationError | null)?.reason as SwapRefusalReason | undefined;
  // The first snake_case word before a colon: a refusal's message carries its prefix ("The swap is refused: code: ...").
  const word = /(?:^|: )([a-z][a-z0-9]*_[a-z0-9_]*):/.exec(error instanceof Error ? error.message : '')?.[1];
  const opCode = error instanceof OperationError && error.code !== 'engine_swap_refused' ? error.code : undefined;
  return { code: stop?.code ?? word ?? opCode ?? typed ?? 'failback_failed', reason: typed ?? 'failback_unavailable', thrown: stop?.refusal ?? error };
}

/** An error in a managed step is recorded on disk and refused by name; the unmanaged steps keep their own handling. */
function guardOf(record: SwapRecord, deps: FailbackDeps, ctx: ManagedCtx | null): <T>(step: () => Promise<T>) => Promise<T> {
  return async <T>(step: () => Promise<T>): Promise<T> => {
    try {
      return await step();
    } catch (error) {
      if (!ctx) throw error;
      const stop = stopOf(error);
      if (!managedStop(error) && !(error as OperationError | null)?.reason) throw error;
      fail(record, deps, stop.code, stop.reason);
      throw stop.thrown;
    }
  };
}

/** Gives authority back to the Rust engine after the config moved to the old one: the record goes back to `copied` and records the stop. */
function undoSwitch(record: SwapRecord, deps: FailbackDeps, saved: { runDir: string; runId: string }, error: unknown): unknown {
  switchAuthority(record.rust_store, saved);
  record.failback!.state = 'copied';
  const stop = stopOf(error);
  fail(record, deps, stop.code, stop.reason);
  return stop.thrown;
}

/**
 * Runs with the config naming the old engine. Nothing new routes to the Rust engine now; a write that reached it in
 * between shows here, and the switch is undone. Saves `switched` when both engines still read the same.
 */
async function lastCheck(record: SwapRecord, deps: FailbackDeps, managed: boolean, saved: { runDir: string; runId: string }): Promise<void> {
  const failback = record.failback!;
  let last: Mismatch[];
  let lastManaged: string[] = [];
  try {
    const diff = await readDiff(deps);
    last = mismatchesOf(diff);
    if (managed) lastManaged = await verifyManaged(managedCtx(deps, record, diff.rustPages, 'run'), true);
  } catch (error) {
    // A read that fails here leaves the config on the old engine while its primary is fenced: give authority back first.
    throw undoSwitch(record, deps, saved, error);
  }
  if (last.length || lastManaged.length) {
    switchAuthority(record.rust_store, saved);
    failback.state = 'copied';
    if (!last.length) {
      fail(record, deps, 'failback_managed_mismatch', 'failback_mismatch');
      throw managedMismatch(lastManaged, 'after the switch; the switch was undone');
    }
    fail(record, deps, 'failback_mismatch', 'failback_mismatch');
    throw swapRefusal('failback_mismatch', `${describe(last)} after the switch; the switch was undone.`,
      'A writer reached the Rust engine during failback. The Rust engine keeps authority; stop that writer and run failback again.');
  }
  save(record, deps, 'switched');
}

function planChanged(engine: string, current: string, expect: string): OperationError {
  return opError('preview_changed', `The failback plan changed: its hash is ${current}, not ${expect}. Nothing was written.`,
    'Read the failback plan again and confirm the new hash.', { docs: 'docs/guides/engine-swap.md#failback',
      fix: { argv: ['gbrain', 'engine', 'swap', '--to', engine, '--plan', '--json'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Reads the current failback plan and its hash.' } });
}

/**
 * Runs failback for the plan whose hash is `expect`; returns the record at `succeeded`. Resumes a run stopped after
 * the switch, or after the config moved back and before the record said `switched`.
 */
export async function runFailback(deps: FailbackDeps, expect: string): Promise<SwapRecord> {
  return withFailbackOwner(deps, async owned => {
    if (owned.rust.kind !== 'rust') return runFailbackOwned(owned, expect);
    const record = await checkedRecord(owned);
    const fence = `failback_${hashOf(record.run_id).slice(0, 32)}`;
    await engineSwapFence(owned.rust, 'install', fence);
    try {
      // The store fence serializes behind every admitted native transaction and remains through fence release/probe.
      // Success keeps the old Rust recovery store read-only. Never accept this fence (accept would reopen its writes).
      return await runFailbackOwned(owned, expect);
    } catch (error) {
      const latest = readSwapRecord(owned.recordPath);
      if (String(loadConfigFileOnly()?.engine) === 'rust' && latest?.failback?.state !== 'succeeded') {
        await engineSwapFence(owned.rust, 'release', fence);
      }
      throw error;
    }
  });
}

async function runFailbackOwned(deps: FailbackDeps, expect: string): Promise<SwapRecord> {
  const record = await checkedRecord(deps);
  const previous = record.switch!.previous;
  const destination = previous.engine === 'postgres' ? await readBrainRef(deps.primary) : null;
  if (previous.engine === 'postgres' && !destination) throw unavailable('the recorded Postgres destination has no readable brain reference.');
  const saved = { runDir: deps.runDir, runId: record.run_id };
  if (record.failback?.state !== 'switched' && !strandedAfterRestore(record)) {
    const writer = await writerRefusal(deps);
    if (writer) throw writer;
    const route = deps.routeCheck?.();
    if (route) throw route;
    const { plan, managed, diff: confirmedDiff } = await currentPlan(deps, record);
    if (plan.plan_hash !== expect) throw planChanged(previous.engine, plan.plan_hash, expect);
    const at = (deps.now?.() ?? new Date()).toISOString();
    record.failback = { state: 'planned', plan_hash: plan.plan_hash, target: previous.engine, started_at: at, updated_at: at, error: null,
      ...(managed ? { managed: { relations: [], mode: null, page_ids_cleared: 0, at } } : {}) };
    save(record, deps, 'planned');
    const copyDiff = await readDiff(deps);
    if (copyDiff.hash !== confirmedDiff.hash) throw planChanged(previous.engine, 'content_changed', expect);
    if (managed) {
      const again = await managedPart(managedCtx(deps, record, copyDiff.rustPages, 'plan'), record, copyDiff, true);
      if (again?.export_digest !== managed.export_digest) throw planChanged(previous.engine, 'managed_changed', expect);
    }
    const ctx = managed ? managedCtx(deps, record, copyDiff.rustPages, 'run') : null;
    const guard = guardOf(record, deps, ctx);
    const sourceIds = ctx ? await guard(() => failbackSourceIds(ctx, copyDiff)) : [];
    const write = ctx ? <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> => withFailbackWrite(deps.primary, record.run_id, sourceIds, fn) : undefined;
    const copy = ctx ? await guard(() => copyBack(deps.primary, record.run_id, copyDiff, deps.progress, write)) : await copyBack(deps.primary, record.run_id, copyDiff, deps.progress);
    if (ctx) {
      const done = await guard(() => copyManaged(ctx, sourceIds, receipt => {
        record.failback!.managed!.relations.push(receipt);
        deps.progress?.(`engine failback: managed ${receipt.relation} copied`);
      }));
      record.failback.managed!.page_ids_cleared = done.cleared;
    }
    record.failback.copy = { ...copy, at: (deps.now?.() ?? new Date()).toISOString() };
    save(record, deps, 'copied');
    await deps.beforeVerify?.();
    const left = mismatchesOf(await readDiff(deps));
    const leftManaged = ctx ? await guard(() => verifyManaged(ctx, false)) : [];
    record.failback.verify = { ok: left.length === 0 && leftManaged.length === 0, mismatches: left.length + leftManaged.length, fingerprint: 'not_run', at: (deps.now?.() ?? new Date()).toISOString() };
    if (left.length) {
      fail(record, deps, 'failback_mismatch', 'failback_mismatch');
      throw swapRefusal('failback_mismatch', `${describe(left)} after the copy.`,
        'The Rust engine keeps authority and the old primary stays fenced. A write on Rust during the copy is the usual cause: stop it and run failback again.');
    }
    if (leftManaged.length) {
      fail(record, deps, 'failback_managed_mismatch', 'failback_mismatch');
      throw managedMismatch(leftManaged, 'after the copy');
    }
    if (ctx) record.failback.managed!.mode = await guard(() => writeMode(ctx, sourceIds));
    try {
      record.failback.verify.fingerprint = await reverseFingerprints(deps.primary);
    } catch (error) {
      fail(record, deps, (error as OperationError).reason ?? 'fingerprint_failed', ((error as OperationError).reason ?? 'verification_incomplete') as SwapRefusalReason);
      throw error;
    }
    save(record, deps, 'verified');
    const late = await writerRefusal(deps);
    if (late) { fail(record, deps, 'brain_in_use', 'brain_in_use'); throw late; }
    restoreAuthority(previous, saved);
    await lastCheck(record, deps, ctx !== null, saved);
  } else if (record.failback?.state !== 'switched') {
    // Stopped after the config moved back and before `switched` was saved: finish from the last check, after the same
    // route check and plan check a fresh run makes. A refusal gives authority back to the Rust engine.
    const writer = await writerRefusal(deps);
    if (writer) throw undoSwitch(record, deps, saved, writer);
    const route = deps.routeCheck?.();
    if (route) throw undoSwitch(record, deps, saved, route);
    if (expect !== record.failback?.plan_hash) {
      throw undoSwitch(record, deps, saved, planChanged(previous.engine, record.failback?.plan_hash ?? 'unreadable', expect));
    }
    await lastCheck(record, deps, Boolean(record.failback?.managed), saved);
  }
  await withGraduationRun(deps.primary, record.run_id, async tx => {
    await dropGraduationFence(tx);
    await setSourceState(tx, record.run_id, 'rolled_back');
  });
  // A managed run's change tracking is removed before it succeeds; one an earlier build left writes a row for every write the old engine takes.
  if (record.managed === true) {
    await dropCarryTracking(deps.primary, record.run_id).catch(() => deps.progress?.('engine swap: the managed carry change tracking could not be removed from the old engine'));
  }
  await deps.beforeProbe?.();
  const probe = await deps.prober();
  record.failback!.probe = { ...probe, at: (deps.now?.() ?? new Date()).toISOString() };
  if (!probeOk(probe, previous) || (previous.engine === 'postgres' && probe.brain_ref !== destination)) {
    fail(record, deps, 'route_probe_failed', 'verification_incomplete');
    throw swapRefusal('verification_incomplete', `a fresh process did not open the ${previous.engine} engine (it saw ${probe.effective_engine ?? 'no engine'}${probe.ok ? '' : ', probe failed'}).`,
      'The old engine has authority and takes writes again; the Rust store is unchanged. Fix what the probe names, then check with gbrain engine status --probe.');
  }
  save(record, deps, 'succeeded');
  return record;
}

/** Compares both engines through every read call failback makes. Read only. */
export async function verifyFailback(rust: BrainEngine, primary: BrainEngine): Promise<{ ok: boolean; mismatches: Mismatch[] }> {
  return withFailbackOwner({ rust, primary }, async () => {
  const mismatches = mismatchesOf(await diffBrains(rust, primary));
  return { ok: mismatches.length === 0, mismatches };
  });
}
