/**
 * `gbrain engine shadow reseed --plan | --yes --expect <plan_hash>`: the one command that replaces the four manual reseed
 * steps (stop --delete, seed, start --plan, start --yes --expect) when a shadow copy has to be seeded again.
 *
 * `--plan` prints the steps and a `plan_hash` and writes nothing. `--yes --expect <hash>` stops shadow mode when it is on,
 * moves the old store and seed.json under `<shadow dir>/retired/<date-time>/` (nothing is deleted; the ledger, reports and
 * drills stay), runs the same seed as `gbrain engine shadow seed` and, when shadow mode was on, starts it again with the
 * sample rates and queue bound state.json recorded. Every refusal comes before the first change.
 *
 * One reseed runs at a time per brain: after the hash is confirmed the command takes the shadow directory's exclusive
 * lock (the drill lock `stop --delete` and the drill use; `seed` takes it too), checks the plan again under it, and holds the
 * Rust store's own lock while it moves the store, so no other process can take the store between the check and the move.
 *
 * The steps run through the steps this module is given (engine-shadow.ts passes its own `stop`, `seed`, `start` and
 * `clearPartialStore`), so nothing here copies them. Until PR 10700 lands the seed is one read-only snapshot that restarts
 * from the start. The disk floor is the larger of the seed's own floor (ceil(estimate x 1.25) + 1 GiB, from the same estimate
 * its admission check reads, plus RESEED_WRITE_MARGIN_BYTES for what the reseed itself writes before the seed checks: the
 * journal, retired/ and its date-time directory) and twice the old store, checked before anything changes: the seed never
 * refuses for disk after the store has moved.
 *
 * A run that stops anywhere after the first change (the seed's time budget, a crash, a failed restart) is run again with the
 * same command and the same hash: `reseed.json` (src/shadow/reseed-state.ts) keeps the one retirement directory, the old seed
 * id, whether shadow mode was on and its settings, and each rerun finishes only what is missing. On success the file moves
 * into the retirement directory as the record of what ran.
 */
import { existsSync, mkdirSync, renameSync, statfsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { renderCliError } from '../core/agent-output.ts';
import { flushDirectory } from '../core/fs-durable.ts';
import type { Action } from '../core/agent-output.ts';
import { opError, type OperationError } from '../core/ops/contract.ts';
import { readSeedRecord } from '../shadow/seed.ts';
import { SEED_INCOMPLETE_FILE, SEED_PROGRESS_FILE } from '../shadow/seed-progress.ts';
import { takeStoreAdmission } from '../shadow/store-admission.ts';
import {
  allocatedBytes, gather, journalPath, oldStoreBytes, readJournal, reseedPlan, RESEED_COMMAND, retiredDir, retiredEntry, sameSchema, shown, storeMismatchRefusal, writeJournal,
  type Facts, type Journal, type RefusalFound, type ReseedPlan, type ReseedSettings, type SchemaIdentity,
} from '../shadow/reseed-state.ts';
import { checkSeedDisk, type SeedEstimate, type SeedSizing } from '../shadow/seed-disk.ts';
import { readShadowState, writeSampleRate } from '../shadow/state.ts';

export { allocatedBytes, reseedPlan };
export type { ReseedPlan, ReseedSettings, SchemaIdentity };

export const RESEED_DOCS = 'docs/ENGINES.md#shadow-reseed';
const COMMAND = RESEED_COMMAND;

export type RefusalReason =
  | 'authoritative_store' | 'plan_changed' | 'no_seed' | 'partial_store' | 'seed_store_missing' | 'seed_record_unreadable' | 'retired_store_missing' | 'store_held' | 'store_symlink' | 'disk_space' | 'brain_unopenable' | 'addon_unavailable' | 'store_unreadable' | 'state_unwritable' | 'brain_changed' | 'fingerprint_context';

/** `seed_mismatch`: the store opened, but it holds another seed than the one asked about (or none). */
export type StoreProbe = { kind: 'free' | 'held' | 'absent' | 'unreadable' | 'seed_mismatch' } | { kind: 'no_addon'; detail: string };

/** The Rust store's own lock, taken for as long as `release` is not called (a store that is not free holds nothing). */
export interface StoreHold { probe: StoreProbe; release(): Promise<void> }

/** Where the command's output goes: the real streams, or (under `--json`) lists the final document carries. */
export interface ReseedIo { out: (line: string) => void; err: (line: string) => void }

/** The steps of a run, in the order a test seam can stop after (`afterStep`). */
export type ReseedStep = 'journal' | 'stopped' | 'store_moved' | 'seed_json_moved' | 'seeded' | 'restarted';

/** The existing shadow steps, bound to this brain by engine-shadow.ts. */
export interface ReseedSteps {
  /** The shadow directory's exclusive lock (the drill lock); null when another reseed, seed, drill or delete holds it. Call the result to release. */
  lock(): (() => void) | null;
  /** Opens the Rust store and keeps it open: its lock is the store's. With `expectSeedId` it also asks the store whether it holds that seed (`seed_mismatch` when not). */
  holdStore(expectSeedId?: string): Promise<StoreHold>;
  /** null when the brain opens; else the short code of why it did not. */
  openBrain(): Promise<string | null>;
  /**
   * The PostgreSQL schema the brain resolves to, read at the first open of the run (null for a brain that is not on PostgreSQL, which
   * is never opened for it). Every later open of the run is checked against it (`brain_changed`). `code` is why the brain did not open.
   */
  schema(): Promise<{ ok: true; schema: SchemaIdentity | null } | { ok: false; code: string }>;
  stop(io: ReseedIo): Promise<number>;
  clearPartialStore(io: ReseedIo): Promise<boolean>;
  /** The seed's estimate of a fresh copy, which its admission check reads: the reseed's disk floor is checked with it first. */
  seedSize(): Promise<SeedSizing>;
  /**
   * `estimate` is the estimate the disk floor accepted before the old store moved: the seed's admission check reads it instead
   * of a new one, so a row count that grows after the move (ANALYZE, live writes) does not refuse the seed for disk.
   */
  seed(o: { json: boolean; budgetMs: number | null; batchRows: number | null; estimate: SeedEstimate | null }, io: ReseedIo): Promise<number>;
  start(settings: ReseedSettings, io: ReseedIo): Promise<number>;
}

type BrainRef = { key: string; dir: string; engine: string };

export interface ReseedContext<B extends BrainRef = BrainRef> {
  out: (line: string) => void;
  err: (line: string) => void;
  now: () => Date;
  /** The configured engine of this host brain, or null when none is configured. */
  engine: () => string | null;
  resolveBrain: () => Promise<B>;
  /** Parses `--json`, `--budget-minutes` and `--batch-rows` the way `seed` does (and the budget environment variable). */
  parseSeedFlags: (args: string[]) => { json: boolean; budgetMs: number | null; batchRows: number | null };
  usage: (message: string) => Error;
  steps: (brain: B) => ReseedSteps;
  statfs?: (path: string) => { bavail: number | bigint; bsize: number | bigint };
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for the shadow child to let go of the store after `stop` (default 60 s). */
  storeWaitMs?: number;
  /** Test seam: the rename that finalizes the progress file (default `fs.renameSync`). */
  rename?: (from: string, to: string) => void;
  /** How long to wait for the store admission lock, which a shadow child holds for the length of one open (default 10 s). */
  admissionWaitMs?: number;
  /** Test seam: runs after each step; throwing from it stops the run there, the way a crash would. */
  afterStep?: (step: ReseedStep) => void | Promise<void>;
}

interface ReseedOpts { plan: boolean; yes: boolean; expect: string | null; seedArgs: string[]; json: boolean }

function parseReseed(args: string[], usage: (m: string) => Error, parseSeedFlags: ReseedContext['parseSeedFlags']): { opts: ReseedOpts; seed: ReturnType<ReseedContext['parseSeedFlags']> } {
  const opts: ReseedOpts = { plan: false, yes: false, expect: null, seedArgs: [], json: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = (): string => {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw usage(`${a} needs a value`);
      return v;
    };
    if (a === '--plan') opts.plan = true;
    else if (a === '--yes') opts.yes = true;
    else if (a === '--json') { opts.json = true; opts.seedArgs.push(a); }
    else if (a === '--expect') opts.expect = value();
    else if (a === '--budget-minutes' || a === '--batch-rows') opts.seedArgs.push(a, value());
    else throw usage(`Unknown flag for engine shadow reseed: ${a}`);
  }
  if (opts.plan && opts.yes) throw usage('reseed takes --plan or --yes --expect <plan_hash>, not both');
  return { opts, seed: parseSeedFlags(opts.seedArgs) };
}

function refusal(reason: RefusalReason, message: string, suggestion: string, fix: Action, retryable = false): OperationError {
  return opError('shadow_reseed_refused', message, suggestion, { reason, why: message, docs: RESEED_DOCS, fix, retryable });
}

const planFix = (why: string): Action => ({ argv: ['gbrain', 'engine', 'shadow', 'reseed', '--plan', '--json'], consent: [], actor: 'agent', requires_exclusive: false, docs: RESEED_DOCS, why });
const userFix = (why: string, user_message: string): Action => ({ ask_user: true, consent: [], actor: 'user', requires_exclusive: false, docs: RESEED_DOCS, why, user_message });

/** The refusal of an authoritative Rust brain: the swap's result must be confirmed by the owner before any store is touched. */
export function authoritativeError(): OperationError {
  const message = 'this brain is on the Rust engine: its Rust store is authoritative, and gbrain engine shadow reseed never deletes or replaces an authoritative Rust brain';
  return refusal('authoritative_store', `The reseed is refused: ${message}. Nothing was changed.`,
    'Confirm an authoritative primary first: ask the brain owner which brain is the primary (the one holding the only copy of the data) before any reseed; a reseed only ever replaces a shadow copy of another brain.',
    userFix(message, 'This brain runs on the Rust engine, so its Rust store is the real brain, not a shadow copy. A reseed never deletes or replaces it. Can you confirm which brain is the authoritative primary before anything is reseeded? Nothing was changed.'));
}

/** Room for what the reseed itself writes after its disk check and before the seed's own check (the journal, `retired/` and its date-time directory): a few KiB, kept generously. */
export const RESEED_WRITE_MARGIN_BYTES = 16 * 1024 * 1024;

function diskError(free: number, required: number, old: number, seedNeed: number, key: string): OperationError {
  const message = `the volume holding ${shown(key)} has ${free} bytes free, and the reseed needs ${required} bytes, the larger of the new seed's own floor (${seedNeed} bytes: its estimate times 1.25, plus 1 GiB, plus 16 MiB for the reseed's own writes) and twice the old store's ${old} bytes on disk (${2 * old} bytes), so the old store can be kept and a new one built`;
  return refusal('disk_space', `The reseed is refused: ${message}. Nothing was changed.`, `Free at least ${Math.max(0, required - free)} more bytes on that volume, then run ${COMMAND} --plan again.`,
    userFix(message, `There is not enough free disk space to keep the old shadow store and build a new one (${free} bytes free, ${required} needed). Can you free at least ${Math.max(0, required - free)} bytes on that volume? Nothing was changed.`), true);
}

function planChangedError(hash: string, expect: string | null): OperationError {
  const message = `the plan hash is ${hash}, not ${expect ?? '(none)'}`;
  return refusal('plan_changed', `The reseed is refused: ${message}. Nothing was changed.`, `Run ${COMMAND} --plan and confirm again with the hash it prints.`,
    planFix('Prints the current plan and its hash; writes nothing.'));
}

/** The seed's size could not be estimated: the floor is unknown, so nothing is moved (a seed would refuse it after the move). */
function sizingError(s: Extract<SeedSizing, { ok: false }>): OperationError {
  if (s.kind === 'brain') return unopenableError(s.code);
  if (s.kind === 'addon') return addonError(s.code);
  if (s.kind === 'fingerprint') {
    return refusal('fingerprint_context', `The reseed is refused: ${s.code.replace(/; no rows were imported$/, '')}, so a new seed could not be written. Shadow mode and the old store were not changed.`,
      'Run the shadow seed only against a primary on C.UTF-8 or en_US.UTF-8 whose fingerprint functions match this build (see docs/ENGINES.md#shadow-reseed).',
      { argv: ['gbrain', 'doctor', '--json'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Read-only: reports the brain and addon state.' });
  }
  const message = `the new seed's size could not be estimated (${s.code}), so it is not known whether the volume holding the shadow directory has room for a new store beside the old one`;
  return refusal('disk_space', `The reseed is refused: ${message}. Nothing was changed.`, `Check that the brain opens and its tables can be counted (gbrain doctor), then run ${COMMAND} --plan again.`,
    { argv: ['gbrain', 'doctor', '--json'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Read-only: reports the brain and addon state.' }, true);
}

function addonError(detail: string): OperationError {
  return refusal('addon_unavailable', `The reseed is refused: the Rust engine addon cannot be loaded (${detail}), so a new seed could not be written. Nothing was changed.`,
    'Run gbrain doctor to check the installed addon, then run the reseed again.', { argv: ['gbrain', 'doctor', '--json'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Read-only: reports the addon state.' }, true);
}

/** The brain, or the PostgreSQL schema it resolves to, is not the one the plan (or the progress file of a stopped run) was made for. */
function brainChangedError(): OperationError {
  const message = 'the brain is not the one this reseed was planned for: the configured brain, or the PostgreSQL schema it resolves to (its current_schema() and search_path), is different now';
  return refusal('brain_changed', `The reseed is refused: ${message}. Nothing was changed.`,
    `Put the connection back as it was when the plan was made (the same database_url, and the same search_path for its database and role), then run the same command again. A reseed that has already begun only finishes for the brain it began with.`,
    userFix(message, 'The brain this reseed would copy resolves to another PostgreSQL schema (or is another brain) than the one it was planned for, so it was not run. Can you restore the connection and search_path it was planned with? Nothing was changed.'));
}

/** The refusal for a brain that did not open, by the short code `openBrain` or `schema` returned. */
function unopenableError(openCode: string): OperationError {
  if (openCode === 'brain_changed') return brainChangedError();
  return refusal('brain_unopenable', `The reseed is refused: the brain could not be opened (${openCode}), so a new seed could not be read. Nothing was changed.`,
    `${openCode === 'pglite_busy' ? 'Stop `gbrain serve` and any other process holding this brain, then ' : 'Fix the brain connection, then '}run the same command again.`, planFix('Prints the current plan; writes nothing.'), true);
}

const store = (key: string): string => shown(key, 'store');

/** Refuses with the error's text on stderr and, with `--json`, the one envelope on stdout. Returns the registered exit code. */
function refuse(e: OperationError, json: boolean, io: ReseedIo): number {
  const r = renderCliError(e, { json: true, command: 'engine shadow reseed', tty: false });
  if (json) io.out(r.stdout!.trimEnd());
  io.err(`engine shadow reseed: ${e.message} [${e.code}${e.reason ? `: ${e.reason}` : ''}${e.docs ? `; ${e.docs}` : ''}]`);
  if (e.suggestion) io.err(`Fix: ${e.suggestion}`);
  return r.exitCode;
}


/** A refusal read from the shadow directory: why there is no plan to run. */
const foundRefusal = (f: RefusalFound): OperationError =>
  refusal(f.reason, `The reseed is refused: ${f.message}. Nothing was changed.`, f.suggestion, f.fix);

interface Assessed { facts: Facts; plan: ReseedPlan; hash: string; required: number; seedRequired: number; free: number; estimate: SeedEstimate | null }

/**
 * The plan and its checks that change nothing: the facts, the hash, and the disk floor. `size` is the seed's estimate of a
 * fresh copy (read once per run); the hash does not include it, so a count that moves between --plan and --yes changes no hash.
 */
async function assess(brain: BrainRef, ctx: Pick<ReseedContext, 'statfs'>, schema: SchemaIdentity | null, size: () => Promise<SeedSizing>): Promise<({ ok: true } & Assessed) | { ok: false; error: OperationError }> {
  const found = gather(brain);
  if (!found.ok) return { ok: false, error: foundRefusal(found) };
  // A stopped run finishes only for the schema it began with (its journal); a plan not yet begun is made for the schema read now.
  const began = found.facts.journal;
  if (began) {
    if (began.schema !== undefined && !sameSchema(began.schema, schema)) return { ok: false, error: brainChangedError() };
  } else found.facts.schema = schema;
  const { plan, hash } = reseedPlan(brain, found.facts);
  // Once the new seed is finished nothing more is written but state.json: no floor then.
  const old = found.facts.phase === 'seeded' ? 0 : oldStoreBytes(brain.dir, found.facts);
  const stats = (ctx.statfs ?? ((p: string) => statfsSync(p)))(brain.dir);
  const free = Number(stats.bavail) * Number(stats.bsize);
  // After the moves, `store` is only a stopped seed's partial store, which the run clears before it seeds: its space comes back.
  const reclaimed = found.facts.phase === 'moved' ? allocatedBytes(join(brain.dir, 'store')) : 0;
  // A seed is still to run: its own admission floor counts too, or the seed would refuse for disk after shadow mode stopped and the store moved.
  let seedRequired = 0;
  let estimate: SeedEstimate | null = null;
  if (found.facts.phase !== 'seeded') {
    const sized = await size();
    if (!sized.ok) return { ok: false, error: sizingError(sized) };
    const check = checkSeedDisk({ estimate: sized.estimate, free: { ok: true, bytes: free + reclaimed, usedAncestor: false } });
    if (check.status === 'unknown' || check.required === null) {
      return { ok: false, error: sizingError({ ok: false, kind: 'sizing', code: check.status === 'unknown' ? `${check.cause}: ${check.missing}` : 'unknown' }) };
    }
    seedRequired = check.required + RESEED_WRITE_MARGIN_BYTES;
    estimate = sized.estimate;
  }
  const required = Math.max(2 * old, seedRequired);
  if (free + reclaimed < required) return { ok: false, error: diskError(free, required, old, seedRequired, brain.key) };
  return { ok: true, facts: found.facts, plan, hash, required, seedRequired, free, estimate };
}

const RESUME_NOTE: Record<Facts['phase'], string | null> = {
  fresh: null,
  retiring: 'an earlier reseed stopped while it moved the old store aside; this run finishes the move into the same retirement directory',
  moved: 'an earlier reseed stopped after it moved the old store aside; this run clears the partial new store and seeds again from the start',
  seeded: 'an earlier reseed finished the new seed and stopped before shadow mode started again; this run only finishes that',
};

function printPlan(brain: BrainRef, a: Assessed, opts: ReseedOpts, ctx: Pick<ReseedContext, 'out'>): number {
  const { facts, plan, hash } = a;
  const retired = facts.journal ? shown(brain.key, 'retired', facts.journal.retired) : shown(brain.key, 'retired', '<date-time>');
  if (opts.json) ctx.out(JSON.stringify({ plan_hash: hash, plan, phase: facts.phase, resuming: facts.phase !== 'fresh', free_bytes: a.free, required_bytes: a.required, seed_required_bytes: a.seedRequired, reseed_margin_bytes: a.seedRequired > 0 ? RESEED_WRITE_MARGIN_BYTES : 0, retired_to: retired }, null, 2));
  else {
    ctx.out(`Reseed plan for brain ${plan.brain} (${plan.primary_engine}): the old seed ${plan.old_seed_id} is replaced by a new one.`);
    const note = RESUME_NOTE[facts.phase];
    if (note) ctx.out(`  ${note} (${retired})`);
    plan.steps.forEach((s, i) => ctx.out(`  ${i + 1}. ${s}`));
    if (plan.schema) ctx.out(`  PostgreSQL schema ${plan.schema.schema} (search_path ${plan.schema.search_path}): the run refuses if the brain resolves to another schema`);
    ctx.out(`  free disk ${a.free} bytes; the floor is ${a.required} bytes (the larger of the new seed's own floor, ${a.seedRequired} bytes with 16 MiB for the reseed's own writes, and twice the old store on disk)`);
    ctx.out(`plan_hash: ${hash}`);
    ctx.out(`To run it: ${COMMAND} --yes --expect ${hash} [--budget-minutes <n|none>] [--batch-rows <n>]`);
  }
  return opts.plan ? 0 : 3;
}

/** One run: what the steps below share. */
interface Run {
  ctx: Pick<ReseedContext, 'now' | 'sleep' | 'storeWaitMs' | 'afterStep' | 'rename' | 'admissionWaitMs'>;
  steps: ReseedSteps;
  brain: BrainRef;
  opts: ReseedOpts;
  seed: ReturnType<ReseedContext['parseSeedFlags']>;
  io: ReseedIo;
  top: ReseedIo;
  notes: string[];
  facts: Facts;
  hash: string;
  journal: Journal | null;
  /** The seed estimate the last disk-floor check accepted; the seed checks free space against it, not a new estimate. */
  estimate: SeedEstimate | null;
}

const retryOf = (hash: string): string => `${COMMAND} --yes --expect ${hash}`;
const retiredOf = (r: Run): string | null => (r.journal ? shown(r.brain.key, 'retired', r.journal.retired) : null);

/**
 * A run that stopped after its first change. Under `--json` the one document says why (`detail` keeps a typed failure of
 * the seed, such as seed_reads_limited, whole) and names the retirement directory and the command that carries on.
 */
function stopped(r: Run, code: string, message: string, detail: Record<string, unknown> = {}, exit = 1): number {
  r.io.err(`engine shadow reseed: ${message}`);
  r.io.err(`Run the same command again to carry on: ${retryOf(r.hash)}`);
  if (r.opts.json) {
    r.top.out(JSON.stringify({
      reseeded: false, code, message, ...detail, plan_hash: r.hash, old_seed_id: r.facts.oldSeedId, retired_to: retiredOf(r), retry: retryOf(r.hash), notes: r.notes,
    }, null, 2));
  }
  return exit;
}

async function step(r: Run, name: ReseedStep): Promise<void> { await r.ctx.afterStep?.(name); }

/** Writes the journal's new state; a write that fails here only warns: the files show the phase, and a rerun reads them. */
function saveJournal(r: Run, patch: Partial<Journal>): void {
  if (!r.journal) return;
  r.journal = { ...r.journal, ...patch };
  try { writeJournal(r.brain.dir, r.journal); } catch (e) {
    r.io.err(`engine shadow reseed: the progress file could not be updated (${(e as { code?: unknown })?.code ?? 'unknown'}); a rerun reads the shadow directory as it is.`);
  }
}

/**
 * What must hold before the first change: a brain that opens and, with `probeStore`, the addon and a store nobody else holds.
 * null when all do. The store probe opens the old store writably (the addon has no read-only open), and that open can write
 * into it (an older format is upgraded in place), so the run probes only under the drill lock, where the reseed is going on.
 */
async function precheck(r: Run, probeStore: boolean): Promise<number | null> {
  const { facts } = r;
  // The new seed is finished: no brain read is left, but its store must still be the store of that seed before the run finishes.
  if (facts.phase === 'seeded') {
    if (!probeStore) return null;
    const probe = await holdAndRelease(r, facts.newSeedId ?? undefined);
    return probeRefusal(r, probe.kind === 'absent' ? { kind: 'seed_mismatch' } : probe, readShadowState(r.brain.dir)?.enabled === true);
  }
  // The brain is opened first: a refusal that needs no probe leaves the old store as it was.
  const openCode = await r.steps.openBrain();
  if (openCode !== null) return refuse(unopenableError(openCode), r.opts.json, r.top);
  if (!probeStore) return null;
  // The shadow child holds the store while shadow mode is on: that holder is the one the reseed stops itself.
  return probeRefusal(r, await holdAndRelease(r), stopNeeded(r));
}

async function holdAndRelease(r: Run, expectSeedId?: string): Promise<StoreProbe> {
  const hold = await r.steps.holdStore(expectSeedId);
  await hold.release();
  return hold.probe;
}

/** The refusal a store probe calls for, or null when the store is usable. `heldIsOk`: a holder is expected (the shadow child, which the reseed stops or has started). */
function probeRefusal(r: Run, probe: StoreProbe, heldIsOk: boolean): number | null {
  const { brain } = r;
  if (probe.kind === 'no_addon') return refuse(addonError(probe.detail), r.opts.json, r.top);
  // The move is safe only under the store's own lock. A store this build cannot open (a newer format, which a newer gbrain
  // may still have open, or a damaged one) gives no lock to hold, so it is never moved.
  if (probe.kind === 'unreadable') {
    return refuse(refusal('store_unreadable', `The reseed is refused: this build cannot open the Rust store (${store(brain.key)}), so it cannot hold the store's lock while it moves it. Nothing was changed.`,
      'Stop any other gbrain that uses this store, and upgrade gbrain if a newer version wrote it, then run the same command again.', planFix('Prints the current plan; writes nothing.')), r.opts.json, r.top);
  }
  if (probe.kind === 'seed_mismatch') return refuse(foundRefusal(storeMismatchRefusal(brain.key, r.facts.newSeedId ?? '(unknown)')), r.opts.json, r.top);
  if (probe.kind === 'held' && !heldIsOk) {
    return refuse(refusal('store_held', `The reseed is refused: another process holds the Rust store (${store(brain.key)}). Nothing was changed.`,
      'Stop the process that holds it (a running seed, reconcile, drill or serving process), wait 30 seconds, then run the same command again.', planFix('Prints the current plan; writes nothing.'), true), r.opts.json, r.top);
  }
  return null;
}

/**
 * Shadow mode is on and has to be stopped before the store moves or a seed runs: state.json says so. That includes a shadow mode
 * a plain `start` turned on after an earlier run of this reseed stopped (a plain start waits for the lock while a run holds it),
 * or the seed refuses for good.
 */
const stopNeeded = (r: Run): boolean => r.facts.phase !== 'seeded' && readShadowState(r.brain.dir)?.enabled === true;

/** Opens the store for the move. After `stop`, the shadow child lets go of it within about 30 seconds: a held store is polled for once a second, bounded. */
async function holdFree(r: Run, wait: boolean): Promise<StoreHold> {
  const sleep = r.ctx.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const polls = wait ? Math.ceil((r.ctx.storeWaitMs ?? 60_000) / 1000) : 0;
  for (let i = 0; ; i++) {
    const hold = await r.steps.holdStore();
    if (hold.probe.kind !== 'held' || i >= polls) return hold;
    await sleep(1000);
  }
}

/**
 * Moves the old store, any leftover seed-progress.json and seed-incomplete.json, and seed.json into the retirement directory, in
 * that order (seed.json last), while the store's own lock is held (the lock moves with the store). A move that is already done is skipped, so a rerun finishes the rest into the same
 * directory; nothing is ever overwritten. Returns an exit code when the run has to stop.
 */
async function retire(r: Run, waited: boolean): Promise<number | null> {
  const { dir, key } = r.brain;
  const retired = r.journal!.retired;
  const aside = retiredDir(dir, retired);
  // From here to the end of the seed.json move the store path is ours (store-admission.ts): a shadow child opens nothing in between.
  const admitted = await takeAdmission(r);
  if (!admitted) {
    return stopped(r, 'store_admission_busy', 'a shadow child is opening the Rust store (store-admission.lock), so the old store was not moved.');
  }
  try {
    const hold = await holdFree(r, waited);
    try {
      if (hold.probe.kind === 'held') {
        return stopped(r, 'store_held', waited ? 'shadow mode is off, but its child still holds the Rust store, so the old store was not moved (it lets go within 30 seconds).' : 'another process holds the Rust store, so the old store was not moved.');
      }
      // Only a store this build holds (or no store at all) is moved: an unopenable one may be live under another build.
      if (hold.probe.kind === 'unreadable' || hold.probe.kind === 'no_addon') {
        return stopped(r, 'store_unreadable', `this build could not open the Rust store (${hold.probe.kind === 'no_addon' ? `addon: ${hold.probe.detail}` : 'a format it does not read, or a damaged store'}), so it could not hold the store's lock and the old store was not moved.`);
      }
      mkdirSync(aside, { recursive: true, mode: 0o700 });
      flushDirectory(join(dir, 'retired'));
      // The finished generation's leftover progress file and marker (a crash after seed.json became durable, before the seed
      // removed them) go with it: left here, the new seed reads them as its own and refuses. They move before seed.json, because
      // seed.json naming the old seed is what makes a rerun finish this move (reseed-state.ts, phase `retiring`).
      for (const [name, done] of [['store', 'store_moved'], [SEED_PROGRESS_FILE, null], [SEED_INCOMPLETE_FILE, null], ['seed.json', 'seed_json_moved']] as const) {
        if (!existsSync(join(dir, name))) continue;
        if (existsSync(join(aside, name))) {
          const kept = name === 'store' ? setStrayAside(r, aside) : null;
          if (kept === null) {
            return stopped(r, 'retire_blocked', `${name} exists both in ${shown(key)} and in ${shown(key, 'retired', retired)}; nothing was overwritten or deleted. Move one of them aside yourself.`);
          }
          r.io.out(`engine shadow reseed: a store made at ${shown(key, 'store')} after the old one moved (nothing was seeded into it) was kept as ${shown(key, 'retired', retired, kept)}; nothing was deleted.`);
        } else {
          renameSync(join(dir, name), join(aside, name));
          // Both directory entries reach the disk before the next step, so a power loss never finds the file in neither place.
          flushDirectory(aside);
          flushDirectory(dir);
        }
        if (done !== null) await step(r, done);
      }
    } finally {
      await hold.release();
    }
  } finally {
    admitted();
  }
  r.io.out(`engine shadow reseed: moved the old Rust store, seed.json and any progress file or marker left beside them to ${shown(key, 'retired', retired)}/; nothing was deleted.`);
  return null;
}

/**
 * A `store` beside a retired `store` while seed.json still names the old seed may have been made after the old store moved (by an
 * opener this build's admission lock did not exist for): no seed was ever written into it, because a new seed begins only after
 * both moves. It is taken for such a store only when its directory was created after the progress file was last written, on the
 * file system's own creation times (the clock the run uses is a seam and says nothing here); a store that cannot be shown to be
 * newer, and a store older than the run, stay where they are and the run refuses. A stray store moves to a free `stray-store-<n>`
 * in the retirement directory, never over anything and never deleted. Returns the new name, or null when nothing was moved.
 */
function setStrayAside(r: Run, aside: string): string | null {
  const store = join(r.brain.dir, 'store');
  try {
    const made = statSync(store).birthtimeMs;
    const began = statSync(journalPath(r.brain.dir)).birthtimeMs;
    if (!(made > 0) || !(began > 0) || made <= began) return null;
  } catch { return null; } // silent-read-ok: a store that cannot be dated is not taken for a stray; the caller refuses (retire_blocked)
  for (let n = 1; n <= 99; n++) {
    const name = `stray-store-${n}`;
    if (existsSync(join(aside, name))) continue;
    try { renameSync(store, join(aside, name)); return name; } catch { return null; } // silent-read-ok: a move that fails leaves the store where it is and the caller refuses (retire_blocked)
  }
  return null;
}

/** Waits briefly for the admission lock (a shadow child holds it for one open); null when it stayed held. */
async function takeAdmission(r: Run): Promise<(() => void) | null> {
  const sleep = r.ctx.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const polls = Math.ceil((r.ctx.admissionWaitMs ?? 10_000) / 250);
  for (let i = 0; ; i++) {
    const release = takeStoreAdmission(r.brain.dir);
    if (release || i >= polls) return release;
    await sleep(250);
  }
}

/** The seed's own output, kept: under `--json` its document is read here, so one reseed document says why a seed stopped. */
function parseSeedDocument(lines: string[], errLines: string[]): Record<string, unknown> {
  try {
    const v = JSON.parse(lines.join('\n')) as Record<string, unknown> | null;
    if (v && typeof v === 'object' && typeof v.code === 'string') return v;
    // The seed command's own failure document (engine-shadow-seed.ts `fail`): the code is under `error`, and `seed` is
    // the full envelope (code, reason, message, fix, checkpoint), which is what one reseed document carries.
    const seed = v && typeof v === 'object' ? (v.seed as Record<string, unknown> | null | undefined) : null;
    if (v?.ok === false && seed && typeof seed === 'object' && typeof seed.code === 'string') return seed;
  } catch { /* not a document: the stderr lines are the message */ } // silent-read-ok: the seed printed no failure document; its stderr text is the detail
  return { code: 'seed_stopped', message: errLines.join('\n') };
}

/** Runs the seed. Returns the exit code to stop with, or null when the new seed is finished. */
async function runSeedStep(r: Run): Promise<number | null> {
  const where = retiredOf(r)!;
  const again = retryOf(r.hash);
  const seedOut: string[] = [];
  const seedErr: string[] = [];
  const io: ReseedIo = r.opts.json ? { out: l => seedOut.push(l), err: l => { seedErr.push(l); r.io.err(l); } } : r.io;
  let code: number;
  try {
    code = await r.steps.seed({ json: r.opts.json, budgetMs: r.seed.budgetMs, batchRows: r.seed.batchRows, estimate: r.estimate }, io);
  } catch (e) {
    r.io.err(`engine shadow reseed: the new seed stopped. The old store is kept under ${where}/. Run the same command again to seed from the start: ${again}`);
    if (!r.opts.json) throw e;
    // Under --json the one document still says where the old store is and what to run; only the error's short code goes in it.
    const code = (e as { code?: unknown } | null)?.code;
    return stopped(r, 'seed_failed', 'the new seed stopped with an error.', { error_code: typeof code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : 'unknown' });
  }
  if (code === 0) return null;
  r.io.err(`engine shadow reseed: the new seed did not finish. The old store is kept under ${where}/, and the new seed starts again from the start when you run the same command: ${again}`);
  r.io.err('To give the seed more time, add --budget-minutes <n> (0 or none means no limit) to that command.');
  if (r.opts.json) {
    const detail = parseSeedDocument(seedOut, seedErr);
    r.top.out(JSON.stringify({ reseeded: false, ...detail, plan_hash: r.hash, old_seed_id: r.facts.oldSeedId, retired_to: where, retry: again, notes: r.notes }, null, 2));
  }
  return code;
}

/** The first change: the progress file, with the one retirement directory this run uses. */
function beginJournal(r: Run): number | null {
  if (r.journal) return null;
  const { dir, key } = r.brain;
  const name = retiredEntry(dir, r.ctx.now());
  const journal: Journal = {
    version: 1, phase: 'started', plan_hash: r.hash, brain: key, old_seed_id: r.facts.oldSeedId, new_seed_id: null, shadow_was_on: r.facts.shadowWasOn,
    settings: r.facts.settings, schema: r.facts.schema, retired: name, old_store_bytes: oldStoreBytes(dir, r.facts), started_at: r.ctx.now().toISOString(),
  };
  try {
    mkdirSync(join(dir, 'retired'), { recursive: true, mode: 0o700 });
    writeJournal(dir, journal);
  } catch (e) {
    const code = (e as { code?: unknown })?.code;
    return refuse(refusal('state_unwritable', `The reseed is refused: its progress file could not be written (${typeof code === 'string' ? code : 'unknown'}). Nothing was changed.`,
      'Check that the shadow directory is writable and the disk is not full, then run the same command again.', planFix('Prints the current plan; writes nothing.'), true), r.opts.json, r.top);
  }
  r.journal = journal;
  return null;
}

/** The part of a run that changes things, under the lock: stop, move, seed, start again, record. */
async function runUnderLock(r: Run): Promise<number> {
  const { dir } = r.brain;
  const phase = r.facts.phase;
  const began = beginJournal(r);
  if (began !== null) return began;
  await step(r, 'journal');
  const stopFirst = stopNeeded(r);
  if (stopFirst) {
    if ((await r.steps.stop(r.io)) !== 0) return stopped(r, 'stop_failed', 'shadow mode is off, but its writer hooks could not be removed yet, so the old store was not moved.');
    await step(r, 'stopped');
  }
  if (phase === 'fresh' || phase === 'retiring') {
    const blocked = await retire(r, stopFirst);
    if (blocked !== null) return blocked;
    saveJournal(r, { phase: 'moved' });
  }
  if (phase !== 'seeded') {
    if (existsSync(join(dir, 'store')) && !(await r.steps.clearPartialStore(r.io))) return stopped(r, 'partial_store_kept', 'the partial store from the stopped seed could not be cleared (see above).');
    const failed = await runSeedStep(r);
    if (failed !== null) return failed;
  }
  const record = readSeedRecord(dir);
  saveJournal(r, { phase: 'seeded', new_seed_id: record?.seed_id ?? null });
  await step(r, 'seeded');
  return await restartAndFinish(r, record);
}

/**
 * Turns the progress file into the record next to the old store. Only a rename that finds the file already gone, with the record
 * already in the retirement directory, counts as finished (a rerun of a run that died after this rename); any other failure
 * (a permission, another volume, a full disk) leaves the progress file where it is and says so, so the same command finishes it.
 * Returns the failure text, or null when the record is in place.
 */
function finalizeJournal(r: Run, aside: string): string | null {
  const from = journalPath(r.brain.dir);
  const to = join(aside, 'reseed.json');
  try {
    (r.ctx.rename ?? renameSync)(from, to);
    flushDirectory(aside, { bestEffort: true });
    flushDirectory(r.brain.dir, { bestEffort: true });
    return null;
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    if (code === 'ENOENT' && existsSync(to) && !existsSync(from)) return null;
    return `the new seed is finished and shadow mode is settled, but the progress file could not be moved to ${shown(r.brain.key, 'retired', r.journal!.retired)}/reseed.json (${typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'unknown'}), so the reseed is not marked finished.`;
  }
}

/**
 * Shadow mode is already on when the restart is reached. It counts as this reseed's own start only when it is what this run
 * would have started: the recorded rates and queue bound, and the new seed as the writer-evidence seed (an earlier run of this
 * reseed that died before it finalized). A plain `start` takes the same lock as this run, so one that landed is from before the run
 * took the lock or from between two runs; this check reads state.json under the lock, where no start can change it.
 */
function isOwnStart(state: NonNullable<ReturnType<typeof readShadowState>>, settings: ReseedSettings, record: ReturnType<typeof readSeedRecord>): boolean {
  return record !== null && state.sample_rate === settings.sample_rate && writeSampleRate(state) === settings.write_sample_rate
    && state.queue_bound === settings.queue_bound && state.writer_evidence_seed === record.seed_id;
}

/** The last phase: shadow mode on again when it was on, then the progress file becomes the record next to the old store. */
async function restartAndFinish(r: Run, record: ReturnType<typeof readSeedRecord>): Promise<number> {
  const { facts, brain } = r;
  const settings = facts.shadowWasOn ? facts.settings : null;
  let startedAgain = false;
  const now = readShadowState(brain.dir);
  if (now?.enabled === true && !(settings && isOwnStart(now, settings, record))) {
    const why = settings ? 'with other settings than the recorded ones' : 'although shadow mode was off when the reseed began';
    const then = settings ? 'starts shadow mode with the recorded settings and finishes' : 'finishes and leaves shadow mode off';
    return stopped(r, 'shadow_started_elsewhere', `the new seed is finished${record ? ` (${record.seed_id})` : ''}, but another command started shadow mode during the reseed ${why}. Run gbrain engine shadow stop, then run the same command again: it ${then}.`);
  }
  if (settings) {
    // A run that stopped after state.json went on with this reseed's own settings has nothing left to start.
    if (now?.enabled !== true && (await r.steps.start(settings, r.io)) !== 0) {
      return stopped(r, 'shadow_start_failed', `the new seed is finished${record ? ` (${record.seed_id})` : ''}, but shadow mode did not start again.`);
    }
    startedAgain = true;
  }
  await step(r, 'restarted');
  const where = shown(brain.key, 'retired', r.journal!.retired);
  const aside = retiredDir(brain.dir, r.journal!.retired);
  mkdirSync(aside, { recursive: true, mode: 0o700 });
  // The record of what ran goes next to the old store; the reseed is over, so a later reseed reads a fresh directory.
  const unfinished = finalizeJournal(r, aside);
  if (unfinished !== null) return stopped(r, 'journal_finalize_failed', unfinished, { settled: true });
  const on = settings ? `; shadow mode is on again (sample rate ${settings.sample_rate}, write sample rate ${settings.write_sample_rate}, queue bound ${settings.queue_bound})` : '; shadow mode stays off';
  if (r.opts.json) {
    r.top.out(JSON.stringify({
      reseeded: true, plan_hash: r.hash, old_seed_id: facts.oldSeedId, new_seed_id: record?.seed_id ?? null, new_seed: record, retired_to: where,
      shadow: { was_on: facts.shadowWasOn, started_again: startedAgain, settings: facts.settings }, notes: r.notes,
    }, null, 2));
  } else {
    r.top.out(`Reseeded brain ${brain.key}: new seed ${record?.seed_id ?? '(unknown)'}${on}.`);
    r.top.out(`  the old store and seed.json (seed ${facts.oldSeedId}) are kept in ${where}/; delete that directory yourself once the new copy has proven itself`);
  }
  return 0;
}

const lockHeldError = (): OperationError => refusal('store_held',
  'The reseed is refused: another start, reseed, seed, drill or delete holds the shadow directory (drills/drill.lock). Nothing was changed.',
  'Wait for it to end, then run the same command again. If none is running, remove drills/drill.lock (one that cannot be read) or drills/drill.lock.takeover (left by a crash).',
  planFix('Prints the current plan; writes nothing.'), true);

export async function runShadowReseedCommand<B extends BrainRef>(args: string[], ctx: ReseedContext<B>): Promise<number> {
  const { opts, seed } = parseReseed(args, ctx.usage, ctx.parseSeedFlags);
  // Under --json stdout carries one document; the steps' own lines go into it as `notes`.
  const notes: string[] = [];
  const io: ReseedIo = opts.json ? { out: l => notes.push(l), err: l => ctx.err(l) } : { out: ctx.out, err: ctx.err };
  const top: ReseedIo = { out: ctx.out, err: ctx.err };

  // The first check, before the brain is even resolved: a brain on the Rust engine has no shadow identity to resolve.
  if (ctx.engine() === 'rust') return refuse(authoritativeError(), opts.json, top);
  const brain = await ctx.resolveBrain();
  const steps = ctx.steps(brain);
  // The first open of the run reads the schema (PostgreSQL only) and pins it: the plan, the progress file and every later open are bound to it.
  const read = await steps.schema();
  if (!read.ok) return refuse(unopenableError(read.code), opts.json, top);
  // The seed's estimate is read once: --yes checks the floor again under the lock with the free space read then.
  let sizing: Promise<SeedSizing> | null = null;
  const size = (): Promise<SeedSizing> => (sizing ??= steps.seedSize());
  const first = await assess(brain, ctx, read.schema, size);
  if (!first.ok) return refuse(first.error, opts.json, top);
  if (opts.plan || !opts.yes) return printPlan(brain, first, opts, ctx);
  if (opts.expect !== first.hash) return refuse(planChangedError(first.hash, opts.expect), opts.json, top);

  const run: Run = { ctx, steps, brain, opts, seed, io, top, notes, facts: first.facts, hash: first.hash, journal: first.facts.journal, estimate: first.estimate };
  // The check that needs no lock and no store open runs first (the brain opens), so a refusal here leaves the directory and the old
  // store exactly as they were; the full check, with the store probe, runs under the lock.
  const early = await precheck(run, false);
  if (early !== null) return early;
  const release = steps.lock();
  if (!release) return refuse(lockHeldError(), opts.json, top);
  try {
    // What was confirmed is read again under the lock: another reseed or seed may have changed it since.
    const again = await assess(brain, ctx, read.schema, size);
    if (!again.ok) return refuse(again.error, opts.json, top);
    if (again.hash !== opts.expect) return refuse(planChangedError(again.hash, opts.expect), opts.json, top);
    run.facts = again.facts;
    run.journal = again.facts.journal;
    run.estimate = again.estimate;
    const late = await precheck(run, true);
    if (late !== null) return late;
    return await runUnderLock(run);
  } finally {
    release();
  }
}
