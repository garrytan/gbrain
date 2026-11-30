/**
 * `gbrain engine shadow reseed --plan | --yes --expect <plan_hash>`: the one command that replaces the four manual reseed
 * steps (stop --delete, seed, start --plan, start --yes --expect) when a shadow copy has to be seeded again.
 *
 * `--plan` prints the steps and a `plan_hash` and writes nothing. `--yes --expect <hash>` stops shadow mode when it is on,
 * moves the old store and seed.json under `<shadow dir>/retired/<date-time>/` (nothing is deleted; the ledger, reports and
 * drills stay), runs the same seed as `gbrain engine shadow seed` and, when shadow mode was on, starts it again with the
 * sample rates and queue bound state.json recorded. Every refusal comes before the first change.
 *
 * The seed runs through the steps this module is given (engine-shadow.ts passes its own `stop`, `seed`, `start` and
 * `clearPartialStore`), so nothing here copies them. Until PR 10700 lands the seed is one read-only snapshot that restarts
 * from the start; after it lands this command calls 10700's reseed path and uses its disk floor
 * (ceil(estimate x 1.25) + 1 GiB) in place of the 2x floor below.
 *
 * A stopped reseed (the seed's time budget) is run again with the same command: the old store is already under retired/, so
 * the rerun clears the partial new store and seeds from the start. `reseed.json` in the shadow directory records the old
 * seed id, whether shadow mode was on and its settings, so the plan hash of the rerun is the same one the operator
 * confirmed. On success the file moves into the retired directory as the record of what ran.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderCliError } from '../core/agent-output.ts';
import type { Action } from '../core/agent-output.ts';
import { opError, type OperationError } from '../core/ops/contract.ts';
import { readSeedRecord, seedRecordPath } from '../shadow/seed.ts';
import { readShadowState, writeSampleRate } from '../shadow/state.ts';

export const RESEED_DOCS = 'docs/ENGINES.md#shadow-reseed';
const COMMAND = 'gbrain engine shadow reseed';

/** The start settings state.json recorded; a reseed that turns shadow mode on again reuses them. */
export interface ReseedSettings { sample_rate: number; write_sample_rate: number; queue_bound: number }

export interface ReseedPlan {
  brain: string;
  primary_engine: string;
  old_seed_id: string;
  shadow_was_on: boolean;
  settings: ReseedSettings | null;
  steps: string[];
}

export type RefusalReason =
  | 'authoritative_store' | 'plan_changed' | 'no_seed' | 'partial_store' | 'store_held' | 'disk_space' | 'brain_unopenable' | 'addon_unavailable' | 'state_unwritable';

export type StoreProbe = { kind: 'free' | 'held' | 'absent' | 'unreadable' } | { kind: 'no_addon'; detail: string };

/** Where the command's output goes: the real streams, or (under `--json`) lists the final document carries. */
export interface ReseedIo { out: (line: string) => void; err: (line: string) => void }

/** The existing shadow steps, bound to this brain by engine-shadow.ts. */
export interface ReseedSteps {
  probeStore(): Promise<StoreProbe>;
  /** null when the brain opens; else the short code of why it did not. */
  openBrain(): Promise<string | null>;
  stop(io: ReseedIo): Promise<number>;
  clearPartialStore(io: ReseedIo): Promise<boolean>;
  seed(o: { json: boolean; budgetMs: number | null; batchRows: number }, io: ReseedIo): Promise<number>;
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
  parseSeedFlags: (args: string[]) => { json: boolean; budgetMs: number | null; batchRows: number };
  usage: (message: string) => Error;
  steps: (brain: B) => ReseedSteps;
  statfs?: (path: string) => { bavail: number | bigint; bsize: number | bigint };
  sleep?: (ms: number) => Promise<void>;
  /** How long to wait for the shadow child to let go of the store after `stop` (default 60 s). */
  storeWaitMs?: number;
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

/** `$GBRAIN_HOME/.gbrain/shadow/<brain>/...`: the shadow code never shows an absolute path of the machine. */
const shown = (key: string, ...rest: string[]): string => ['$GBRAIN_HOME/.gbrain/shadow', key, ...rest].join('/');

interface Journal {
  version: 1;
  plan_hash: string;
  brain: string;
  old_seed_id: string;
  shadow_was_on: boolean;
  settings: ReseedSettings | null;
  /** The `retired/` entry this reseed moves the old store into. */
  retired: string;
  started_at: string;
}

const journalPath = (dir: string): string => join(dir, 'reseed.json');

function readJournal(dir: string): Journal | null {
  if (!existsSync(journalPath(dir))) return null;
  try {
    const j = JSON.parse(readFileSync(journalPath(dir), 'utf8')) as Journal;
    return j?.version === 1 && typeof j.plan_hash === 'string' && typeof j.old_seed_id === 'string' && typeof j.retired === 'string'
      && /^[0-9A-Za-z-]+$/.test(j.retired) && typeof j.shadow_was_on === 'boolean' ? j : null;
  } catch { return null; } // silent-read-ok: an unreadable progress file counts as none; the reseed then reads the directory as it finds it
}

function writeJournal(dir: string, j: Journal): void {
  const tmp = `${journalPath(dir)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(j, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, journalPath(dir));
}

/** What the plan is about: read once, before anything changes. */
interface Facts {
  oldSeedId: string;
  shadowWasOn: boolean;
  settings: ReseedSettings | null;
  /** A stopped reseed's progress file: the old store is already retired and the new seed is partial. */
  resuming: Journal | null;
  /** The store the 2x floor measures: the live one, or (resuming) the one already under retired/. */
  oldStore: string;
}

type Found = { ok: true; facts: Facts } | { ok: false; reason: 'no_seed' | 'partial_store'; message: string; fix: string; user: string };

function gather(brain: { key: string; dir: string }): Found {
  const seed = readSeedRecord(brain.dir);
  const state = readShadowState(brain.dir);
  const journal = readJournal(brain.dir);
  const storeExists = existsSync(join(brain.dir, 'store'));
  const fromState = (): { on: boolean; settings: ReseedSettings | null } => state
    ? { on: state.enabled === true, settings: { sample_rate: state.sample_rate, write_sample_rate: writeSampleRate(state), queue_bound: state.queue_bound } }
    : { on: false, settings: null };
  if (seed) {
    // A progress file for this same seed means an earlier run stopped after it began (shadow mode may already be off).
    const mine = journal && journal.brain === brain.key && journal.old_seed_id === seed.seed_id ? journal : null;
    const now = fromState();
    return { ok: true, facts: { oldSeedId: seed.seed_id, shadowWasOn: mine ? mine.shadow_was_on : now.on, settings: mine ? mine.settings : now.settings, resuming: null, oldStore: join(brain.dir, 'store') } };
  }
  if (journal && journal.brain === brain.key && existsSync(join(brain.dir, 'retired', journal.retired))) {
    return { ok: true, facts: { oldSeedId: journal.old_seed_id, shadowWasOn: journal.shadow_was_on, settings: journal.settings, resuming: journal, oldStore: join(brain.dir, 'retired', journal.retired, 'store') } };
  }
  if (storeExists || existsSync(seedRecordPath(brain.dir))) {
    const unreadable = existsSync(seedRecordPath(brain.dir));
    return {
      ok: false, reason: 'partial_store',
      message: unreadable
        ? `seed.json in ${shown(brain.key)} cannot be read, so this is not a finished seed`
        : `the Rust store in ${shown(brain.key)} has no seed.json, so it is a partial seed that never finished`,
      fix: `${shown(brain.key)} was left by a seed that stopped. Run gbrain engine shadow seed --restart (add --budget-minutes <n> to raise the time limit), then run ${COMMAND} --plan.`,
      user: 'A seed that never finished left a partial Rust store here. Run gbrain engine shadow seed --restart (it deletes only the partial store), then ask for the reseed plan again.',
    };
  }
  return {
    ok: false, reason: 'no_seed', message: `this brain has no finished seed (seed.json is missing in ${shown(brain.key)}), so there is nothing to reseed`,
    fix: `Run gbrain engine shadow seed first. A reseed replaces a seed that already finished.`, user: 'This brain was never seeded, so there is nothing to reseed. Run gbrain engine shadow seed.',
  };
}

export function reseedPlan(brain: { key: string; engine: string }, facts: Facts): { plan: ReseedPlan; hash: string } {
  const s = facts.settings;
  const steps = [
    ...(facts.shadowWasOn ? ['stop shadow mode (the same code as gbrain engine shadow stop, without --delete)'] : []),
    `move the old Rust store and seed.json (seed ${facts.oldSeedId}) under ${shown(brain.key, 'retired', '<date-time>')}/; nothing is deleted, and the ledger, reports and drills stay where they are`,
    'seed the brain into a new Rust store (the same code as gbrain engine shadow seed: one read-only snapshot, restarted from the start if it stops)',
    ...(facts.shadowWasOn && s ? [`start shadow mode again with the recorded settings (the same code as gbrain engine shadow start --yes): sample rate ${s.sample_rate}, write sample rate ${s.write_sample_rate}, queue bound ${s.queue_bound}`] : []),
  ];
  const plan: ReseedPlan = { brain: brain.key, primary_engine: brain.engine, old_seed_id: facts.oldSeedId, shadow_was_on: facts.shadowWasOn, settings: s, steps };
  const hash = createHash('sha256').update(JSON.stringify({ brain: plan.brain, old_seed_id: plan.old_seed_id, settings: plan.settings, steps: plan.steps })).digest('hex').slice(0, 16);
  return { plan, hash };
}

/** Allocated bytes of the files under a path (what the file system holds for them, not their lengths; directory entries are not counted). */
export function allocatedBytes(path: string): number {
  if (!existsSync(path)) return 0;
  const st = lstatSync(path);
  if (!st.isDirectory()) return st.blocks * 512;
  let total = 0;
  for (const name of readdirSync(path)) total += allocatedBytes(join(path, name));
  return total;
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

function diskError(free: number, required: number, old: number, key: string): OperationError {
  const message = `the volume holding ${shown(key)} has ${free} bytes free, and the reseed needs ${required} bytes (twice the old store's ${old} bytes on disk) so the old store can be kept and a new one built`;
  return refusal('disk_space', `The reseed is refused: ${message}. Nothing was changed.`, `Free at least ${Math.max(0, required - free)} more bytes on that volume, then run ${COMMAND} --plan again.`,
    userFix(message, `There is not enough free disk space to keep the old shadow store and build a new one (${free} bytes free, ${required} needed). Can you free at least ${Math.max(0, required - free)} bytes on that volume? Nothing was changed.`), true);
}

function planChangedError(hash: string, expect: string | null): OperationError {
  const message = `the plan hash is ${hash}, not ${expect ?? '(none)'}`;
  return refusal('plan_changed', `The reseed is refused: ${message}. Nothing was changed.`, `Run ${COMMAND} --plan and confirm again with the hash it prints.`,
    planFix('Prints the current plan and its hash; writes nothing.'));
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

export async function runShadowReseedCommand<B extends BrainRef>(args: string[], ctx: ReseedContext<B>): Promise<number> {
  const { opts, seed } = parseReseed(args, ctx.usage, ctx.parseSeedFlags);
  // Under --json stdout carries one document; the steps' own lines go into it as `notes`.
  const notes: string[] = [];
  const io: ReseedIo = opts.json ? { out: l => notes.push(l), err: l => ctx.err(l) } : { out: ctx.out, err: ctx.err };
  const top: ReseedIo = { out: ctx.out, err: ctx.err };

  // The first check, before the brain is even resolved: a brain on the Rust engine has no shadow identity to resolve.
  if (ctx.engine() === 'rust') return refuse(authoritativeError(), opts.json, top);
  const brain = await ctx.resolveBrain();
  const found = gather(brain);
  if (!found.ok) {
    return refuse(refusal(found.reason, `The reseed is refused: ${found.message}. Nothing was changed.`, found.fix, userFix(found.message, found.user)), opts.json, top);
  }
  const facts = found.facts;
  const { plan, hash } = reseedPlan(brain, facts);

  const required = 2 * allocatedBytes(facts.oldStore);
  const stats = (ctx.statfs ?? ((p: string) => statfsSync(p)))(brain.dir);
  const free = Number(stats.bavail) * Number(stats.bsize);
  if (free < required) return refuse(diskError(free, required, required / 2, brain.key), opts.json, top);

  if (opts.plan || !opts.yes) {
    if (opts.json) ctx.out(JSON.stringify({ plan_hash: hash, plan, resuming: facts.resuming !== null, free_bytes: free, required_bytes: required, retired_to: shown(brain.key, 'retired', '<date-time>') }, null, 2));
    else {
      ctx.out(`Reseed plan for brain ${plan.brain} (${plan.primary_engine}): the old seed ${plan.old_seed_id} is replaced by a new one.`);
      if (facts.resuming) ctx.out(`  an earlier reseed stopped after it moved the old store aside (${shown(brain.key, 'retired', facts.resuming.retired)}); this run clears the partial new store and seeds again from the start`);
      plan.steps.forEach((s, i) => ctx.out(`  ${i + 1}. ${s}`));
      ctx.out(`  free disk ${free} bytes; the floor is ${required} bytes (twice the old store on disk)`);
      ctx.out(`plan_hash: ${hash}`);
      ctx.out(`To run it: ${COMMAND} --yes --expect ${hash} [--budget-minutes <n|none>] [--batch-rows <n>]`);
    }
    return opts.plan ? 0 : 3;
  }
  if (opts.expect !== hash) return refuse(planChangedError(hash, opts.expect), opts.json, top);

  const steps = ctx.steps(brain);
  // Still before the first change: a store another process holds (the shadow child is the expected holder while shadow mode is on), the addon and the brain.
  const probe = await steps.probeStore();
  if (probe.kind === 'no_addon') {
    return refuse(refusal('addon_unavailable', `The reseed is refused: the Rust engine addon cannot be loaded (${probe.detail}), so a new seed could not be written. Nothing was changed.`,
      'Run gbrain doctor to check the installed addon, then run the reseed again.', { argv: ['gbrain', 'doctor', '--json'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Read-only: reports the addon state.' }, true), opts.json, top);
  }
  // The shadow child holds the store while shadow mode is on: that holder is the one the reseed stops itself.
  const childHolds = facts.shadowWasOn && readShadowState(brain.dir)?.enabled === true;
  if (probe.kind === 'held' && !childHolds) {
    return refuse(refusal('store_held', `The reseed is refused: another process holds the Rust store (${store(brain.key)}). Nothing was changed.`,
      'Stop the process that holds it (a running seed, reconcile, drill or serving process), wait 30 seconds, then run the same command again.', planFix('Prints the current plan; writes nothing.'), true), opts.json, top);
  }
  const openCode = await steps.openBrain();
  if (openCode !== null) {
    return refuse(refusal('brain_unopenable', `The reseed is refused: the brain could not be opened (${openCode}), so a new seed could not be read. Nothing was changed.`,
      `${openCode === 'pglite_busy' ? 'Stop `gbrain serve` and any other process holding this brain, then ' : 'Fix the brain connection, then '}run the same command again.`, planFix('Prints the current plan; writes nothing.'), true), opts.json, top);
  }

  // The first change: the progress file, so a stopped run is run again with this same hash.
  const retiredName = facts.resuming?.retired ?? retiredEntry(brain.dir, ctx.now());
  try {
    mkdirSync(join(brain.dir, 'retired'), { recursive: true, mode: 0o700 });
    writeJournal(brain.dir, { version: 1, plan_hash: hash, brain: brain.key, old_seed_id: facts.oldSeedId, shadow_was_on: facts.shadowWasOn, settings: facts.settings, retired: retiredName, started_at: ctx.now().toISOString() });
  } catch (e) {
    const code = (e as { code?: unknown })?.code;
    return refuse(refusal('state_unwritable', `The reseed is refused: its progress file could not be written (${typeof code === 'string' ? code : 'unknown'}). Nothing was changed.`,
      'Check that the shadow directory is writable and the disk is not full, then run the same command again.', planFix('Prints the current plan; writes nothing.'), true), opts.json, top);
  }
  const again = `${COMMAND} --yes --expect ${hash}`;
  const stopped = (why: string): number => { io.err(`engine shadow reseed: ${why}`); io.err(`Run the same command again to carry on: ${again}`); return 1; };

  if (facts.shadowWasOn && !facts.resuming) {
    if ((await steps.stop(io)) !== 0) return stopped('shadow mode is off, but its writer hooks could not be removed yet, so the old store was not moved.');
    if (!(await waitForStore(steps, ctx))) return stopped('shadow mode is off, but its child still holds the Rust store, so the old store was not moved (it lets go within 30 seconds).');
  }
  const aside = join(brain.dir, 'retired', retiredName);
  if (!facts.resuming) {
    mkdirSync(aside, { recursive: true, mode: 0o700 });
    // The store first and seed.json last: a run that dies between them still has seed.json, so it reads as not moved yet and carries on.
    for (const name of ['store', 'seed.json']) if (existsSync(join(brain.dir, name))) renameSync(join(brain.dir, name), join(aside, name));
    io.out(`engine shadow reseed: moved the old Rust store and seed.json to ${shown(brain.key, 'retired', retiredName)}/; nothing was deleted.`);
  } else if (existsSync(join(brain.dir, 'store')) && !(await steps.clearPartialStore(io))) {
    return stopped('the partial store from the stopped seed could not be cleared (see above).');
  }

  let code: number;
  try {
    // Under --json the seed's own document is not printed: the final document carries its record.
    code = await steps.seed({ json: opts.json, budgetMs: seed.budgetMs, batchRows: seed.batchRows }, opts.json ? { out: () => undefined, err: io.err } : io);
  } catch (e) {
    io.err(`engine shadow reseed: the new seed stopped. The old store is kept under ${shown(brain.key, 'retired', retiredName)}/. Run the same command again to seed from the start: ${again}`);
    throw e;
  }
  if (code !== 0) {
    io.err(`engine shadow reseed: the new seed did not finish. The old store is kept under ${shown(brain.key, 'retired', retiredName)}/, and the new seed starts again from the start when you run the same command: ${again}`);
    io.err('To give the seed more time, add --budget-minutes <n> (0 or none means no limit) to that command.');
    return code;
  }
  const record = readSeedRecord(brain.dir);
  // The record of what ran goes next to the old store; the reseed is over, so a later reseed reads a fresh directory.
  try { renameSync(journalPath(brain.dir), join(aside, 'reseed.json')); } catch { /* the progress file is already gone */ } // silent-read-ok: a missing progress file after a finished seed loses nothing
  let startedAgain = false;
  if (facts.shadowWasOn && facts.settings) {
    const startCode = await steps.start(facts.settings, io);
    if (startCode !== 0) {
      io.err('engine shadow reseed: the new seed is finished, but shadow mode did not start again. Run gbrain engine shadow start --plan, then gbrain engine shadow start --yes --expect <plan_hash> (the recorded settings are in state.json).');
      return 1;
    }
    startedAgain = true;
  }
  const settingsLine = facts.shadowWasOn && facts.settings ? `; shadow mode is on again (sample rate ${facts.settings.sample_rate}, write sample rate ${facts.settings.write_sample_rate}, queue bound ${facts.settings.queue_bound})` : '; shadow mode stays off';
  if (opts.json) {
    ctx.out(JSON.stringify({
      reseeded: true, plan_hash: hash, old_seed_id: facts.oldSeedId, new_seed_id: record?.seed_id ?? null, new_seed: record, retired_to: shown(brain.key, 'retired', retiredName),
      shadow: { was_on: facts.shadowWasOn, started_again: startedAgain, settings: facts.settings }, notes,
    }, null, 2));
  } else {
    ctx.out(`Reseeded brain ${brain.key}: new seed ${record?.seed_id ?? '(unknown)'}${settingsLine}.`);
    ctx.out(`  the old store and seed.json (seed ${facts.oldSeedId}) are kept in ${shown(brain.key, 'retired', retiredName)}/; delete that directory yourself once the new copy has proven itself`);
  }
  return 0;
}

/** A `retired/` entry name that does not exist yet: the date and time (UTC) the reseed began, with a counter on a clash. */
function retiredEntry(dir: string, at: Date): string {
  const base = at.toISOString().replace(/\.\d+Z$/, 'Z').replace(/[:]/g, '');
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (!existsSync(join(dir, 'retired', name))) return name;
  }
}

/** After `stop` the shadow child lets go of the store within about 30 seconds; the reseed polls for it once a second, bounded. */
async function waitForStore(steps: ReseedSteps, ctx: Pick<ReseedContext, 'sleep' | 'storeWaitMs'>): Promise<boolean> {
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const polls = Math.ceil((ctx.storeWaitMs ?? 60_000) / 1000);
  for (let i = 0; i <= polls; i++) {
    if ((await steps.probeStore()).kind !== 'held') return true;
    if (i < polls) await sleep(1000);
  }
  return false;
}
