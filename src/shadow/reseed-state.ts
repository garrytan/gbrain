/**
 * What `gbrain engine shadow reseed` reads before it changes anything, and the progress file it keeps while it runs
 * (src/commands/engine-shadow-reseed.ts is the command).
 *
 * `reseed.json` in the shadow directory is written before the first change and keeps the retirement directory chosen
 * then, for the whole run: the old store and seed.json move into `retired/<date-time>/` (store first, seed.json last),
 * the new seed is written, and shadow mode starts again. A run that dies anywhere in between is run again with the same
 * command and the same `--expect` hash. The phase is read from the files themselves, never trusted from the journal
 * alone, because the journal can be one step behind a crash:
 *   fresh     no journal: seed.json is the old seed, nothing moved (shadow mode may be on)
 *   retiring  a journal and the old seed.json still in place: the moves are not finished (seed.json moves last)
 *   moved     a journal and no seed.json: the old store is retired; the new seed is missing or partial
 *   seeded    a journal, a seed.json of the seed the journal names (`new_seed_id`) and the store beside it: the new seed is finished;
 *             only the restart is left
 * A `moved` run clears a live `store/` before it seeds again, so it does that only after the retirement directory is shown to hold the old
 * seed.json (the old seed id) and a store with files in it: with a retirement directory that does not, `store/` may be the only copy of the old
 * store (a partial file-system restore), and the run refuses and deletes nothing.
 * A seed.json of another seed with no store beside it is none of these (the new store is gone): the run refuses and the
 * user moves seed.json aside, which makes it `moved`. So is a seed.json the run cannot prove it made: one that differs from the
 * `new_seed_id` the journal names, or one beside a journal that names none yet (a standalone `seed` can run between two attempts,
 * and the run records its own seed id only after its seed finishes). The run refuses and the user moves store/ and seed.json aside.
 * The journal records the old seed id, whether shadow mode was on and its settings, and (on PostgreSQL) the schema the brain
 * resolved to, so the plan hash of every phase is the one the operator confirmed, and the old store's size, so the disk floor never
 * drops when the store is already moved.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { shellQuote, type Action } from '../core/agent-output.ts';
import { flushDirectory, flushFile } from '../core/fs-durable.ts';
import { readSeedRecord, SEED_RECORD_UNREADABLE_STEP, seedRecordEntryExists } from './seed.ts';
import { readShadowState, writeSampleRate } from './state.ts';

export const RESEED_COMMAND = 'gbrain engine shadow reseed';

/** The start settings state.json recorded; a reseed that turns shadow mode on again reuses them. */
export interface ReseedSettings { sample_rate: number; write_sample_rate: number; queue_bound: number }

/**
 * The PostgreSQL schema a brain resolves to: the connection's `current_schema()` and its effective `search_path`, read at the first
 * open of a run. The brain key leaves both out (two schemas of one database share a shadow directory), so the plan hash and the
 * progress file carry them. A brain that is not on PostgreSQL has none (null).
 */
export interface SchemaIdentity {
  schema: string;
  search_path: string;
  /** The usable schemas of the path, in order (`current_schemas(false)`): what a run of the plan pins its transactions to. */
  schemas: string[];
}

export const sameSchema = (a: SchemaIdentity | null, b: SchemaIdentity | null): boolean =>
  a === null || b === null ? a === b
    : a.schema === b.schema && a.search_path === b.search_path && a.schemas.length === b.schemas.length && a.schemas.every((s, i) => s === b.schemas[i]);

export interface ReseedPlan {
  brain: string;
  primary_engine: string;
  schema: SchemaIdentity | null;
  old_seed_id: string;
  shadow_was_on: boolean;
  settings: ReseedSettings | null;
  steps: string[];
}

export type Phase = 'fresh' | 'retiring' | 'moved' | 'seeded';

export interface Journal {
  version: 1;
  /** What the run last finished; the files decide the phase, this is the record for the reader. */
  phase: 'started' | 'moved' | 'seeded';
  plan_hash: string;
  brain: string;
  old_seed_id: string;
  new_seed_id: string | null;
  shadow_was_on: boolean;
  settings: ReseedSettings | null;
  /** The schema the brain resolved to when the run began (null: not PostgreSQL). Absent in a file written before it was recorded: no check. */
  schema?: SchemaIdentity | null;
  /** The `retired/` entry the old store moves into; chosen once and kept by every rerun. */
  retired: string;
  /** Allocated bytes of the old store when the run began: the disk floor stays the same after the store has moved. */
  old_store_bytes: number;
  started_at: string;
}

/** What the plan is about: read before anything changes, and again under the lock. */
export interface Facts {
  phase: Phase;
  oldSeedId: string;
  newSeedId: string | null;
  shadowWasOn: boolean;
  settings: ReseedSettings | null;
  /** The schema the plan is made for: the journal's on a resume, else the one read at the first open (`assess` sets it). */
  schema: SchemaIdentity | null;
  journal: Journal | null;
}

/** Why there is no plan to run: `suggestion` is the prose next step (its commands rendered by shellQuote from argv), `fix` the structured one. */
export type RefusalFound = { reason: 'no_seed' | 'partial_store' | 'store_symlink' | 'seed_store_missing' | 'seed_record_unreadable' | 'retired_store_missing'; message: string; suggestion: string; fix: Action };
export type Found = { ok: true; facts: Facts } | ({ ok: false } & RefusalFound);

/** `$GBRAIN_HOME/.gbrain/shadow/<brain>/...`: the shadow code never shows an absolute path of the machine. */
export const shown = (key: string, ...rest: string[]): string => ['$GBRAIN_HOME/.gbrain/shadow', key, ...rest].join('/');

export const journalPath = (dir: string): string => join(dir, 'reseed.json');

const validSchema = (v: unknown): boolean => v === undefined || v === null
  || (typeof v === 'object' && typeof (v as SchemaIdentity).schema === 'string' && typeof (v as SchemaIdentity).search_path === 'string'
    && Array.isArray((v as SchemaIdentity).schemas) && (v as SchemaIdentity).schemas.every(n => typeof n === 'string'));

export function readJournal(dir: string): Journal | null {
  if (!existsSync(journalPath(dir))) return null;
  try {
    const j = JSON.parse(readFileSync(journalPath(dir), 'utf8')) as Journal;
    return j?.version === 1 && typeof j.plan_hash === 'string' && typeof j.old_seed_id === 'string' && typeof j.retired === 'string'
      && /^[0-9A-Za-z-]+$/.test(j.retired) && typeof j.shadow_was_on === 'boolean' && Number.isFinite(j.old_store_bytes) && validSchema(j.schema) ? j : null;
  } catch { return null; } // silent-read-ok: an unreadable progress file counts as none; the reseed then reads the directory as it finds it
}

export function writeJournal(dir: string, j: Journal): void {
  const tmp = `${journalPath(dir)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(j, null, 2) + '\n', { mode: 0o600 });
  // The phase a rerun resumes from must be on disk before the step it records is taken.
  flushFile(tmp);
  renameSync(tmp, journalPath(dir));
  flushDirectory(dir);
}

export const retiredDir = (dir: string, name: string): string => join(dir, 'retired', name);

/** A `retired/` entry name that does not exist yet: the date and time (UTC) the reseed began, with a counter on a clash. */
export function retiredEntry(dir: string, at: Date): string {
  const base = at.toISOString().replace(/\.\d+Z$/, 'Z').replace(/[:]/g, '');
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (!existsSync(join(dir, 'retired', name))) return name;
  }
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

/** The old store's size now: where it is (the live path, or already under retired/), and never under what the journal recorded. */
export function oldStoreBytes(dir: string, facts: Facts): number {
  const live = facts.phase === 'fresh' || facts.phase === 'retiring' ? allocatedBytes(join(dir, 'store')) : 0;
  const aside = facts.journal ? allocatedBytes(join(retiredDir(dir, facts.journal.retired), 'store')) : 0;
  return Math.max(live + aside, facts.journal?.old_store_bytes ?? 0);
}

/**
 * The first symbolic link a reseed would move: `store`, `seed.json`, or an entry directly inside `store`. A link moves as a
 * link (a relative one breaks, and the data it names stays where it is), and the disk floor would measure the link, not the data.
 */
export function symlinkIn(dir: string): string | null {
  for (const name of ['store', 'seed.json']) {
    const path = join(dir, name);
    let st;
    try { st = lstatSync(path); } catch { continue; } // silent-read-ok: a missing path has no link in it
    if (st.isSymbolicLink()) return name;
    if (!st.isDirectory()) continue;
    for (const entry of readdirSync(path)) if (lstatSync(join(path, entry)).isSymbolicLink()) return `${name}/${entry}`;
  }
  return null;
}

const DOCS = 'docs/ENGINES.md#shadow-reseed';
const SEED_ARGV = ['gbrain', 'engine', 'shadow', 'seed'];
const RESTART_ARGV = [...SEED_ARGV, '--restart'];
const PLAN_ARGV = ['gbrain', 'engine', 'shadow', 'reseed', '--plan'];
/** A step for the person who owns the machine: seeds run longer than an agent's tool limit, so the fix is `tell_user_to_run`. */
const userStep = (argv: string[], why: string, user_message: string, over: Partial<Action> = {}): Action =>
  ({ argv, consent: [], actor: 'user', requires_exclusive: false, docs: DOCS, why, user_message, ...over });

function linkRefusal(key: string, name: string): RefusalFound {
  const message = `${name} in ${shown(key)} is a symbolic link (or holds one), and a reseed moves what is there and would leave the data the link names where it is`;
  return {
    reason: 'store_symlink',
    message,
    suggestion: `Move the data to a real directory or file yourself (${name} must hold the store, not point at it), then run ${shellQuote(PLAN_ARGV)} again. Nothing is changed until then.`,
    fix: { ask_user: true, consent: [], actor: 'user', requires_exclusive: false, docs: DOCS, why: message,
      user_message: `The shadow store here is stored through a symbolic link (${name}), which a reseed will not move. Can you replace it with the real directory? Nothing was changed.` },
  };
}

const noSeed = (key: string): RefusalFound => {
  const message = `this brain has no finished seed (seed.json is missing in ${shown(key)}), so there is nothing to reseed`;
  return {
    reason: 'no_seed', message,
    suggestion: `Run ${shellQuote(SEED_ARGV)} first. A reseed replaces a seed that already finished.`,
    fix: userStep(SEED_ARGV, message, 'This brain was never seeded, so there is nothing to reseed. Run the seed first.', { then: userStep(PLAN_ARGV, 'Prints the reseed plan once a seed has finished; writes nothing.', 'Then ask for the reseed plan.', { actor: 'agent' }) }),
  };
};

function partial(key: string): RefusalFound {
  const message = `the Rust store in ${shown(key)} has no seed.json, so it is a partial seed that never finished`;
  return {
    reason: 'partial_store', message,
    suggestion: `${shown(key)} was left by a seed that stopped. Run ${shellQuote(RESTART_ARGV)} (add --budget-minutes <n> to raise the time limit), then run ${shellQuote(PLAN_ARGV)}.`,
    fix: userStep(RESTART_ARGV, message, 'A seed that never finished left a partial Rust store here. Restart the seed (it deletes only the partial store), then ask for the reseed plan again.', {
      consent: ['destructive'],
      then: userStep(PLAN_ARGV, 'Prints the reseed plan once the seed has finished; writes nothing.', 'Then ask for the reseed plan.', { actor: 'agent' }),
    }),
  };
}

/** seed.json exists and cannot be read: `seed --restart` refuses a layout with a seed.json, so a restart is not the way out. */
function unreadableRefusal(key: string): RefusalFound {
  const message = `seed.json in ${shown(key)} cannot be read, so this is not a finished seed`;
  return {
    reason: 'seed_record_unreadable', message,
    suggestion: `${SEED_RECORD_UNREADABLE_STEP} The shadow directory is ${shown(key)}. Nothing is changed until then.`,
    fix: { ask_user: true, consent: [], actor: 'user', requires_exclusive: false, docs: DOCS, why: message,
      user_message: `The seed record (seed.json) in the shadow directory cannot be read. Can you restore it from a backup, or move both store/ and seed.json out of the shadow directory yourself (the store is kept, never deleted) and then run gbrain engine shadow seed? Nothing was changed.` },
  };
}

function storeMissingRefusal(key: string, seedId: string): RefusalFound {
  const message = `seed.json in ${shown(key)} names a new seed (${seedId}), but there is no store beside it, so the new seed cannot be used`;
  return {
    reason: 'seed_store_missing', message,
    suggestion: `Move seed.json aside yourself (out of ${shown(key)}, for example next to the store you keep), then run the same command again (${RESEED_COMMAND} --yes --expect <plan_hash>; the plan hash does not change): it then reads the old store as moved and seeds again from the start. Nothing is changed until then, and the progress file stays.`,
    fix: { ask_user: true, consent: [], actor: 'user', requires_exclusive: false, docs: DOCS, why: message,
      user_message: `The new seed's record (seed.json) is in the shadow directory, but its store is missing. Can you move seed.json aside yourself and run the same reseed command again? It then seeds again from the start. Nothing was changed.` },
  };
}

/** The store beside a new seed.json is not the store of that seed (another seed's, or none): the way out is the user's, and the store is kept. */
export function storeMismatchRefusal(key: string, seedId: string): RefusalFound {
  const message = `seed.json in ${shown(key)} names a new seed (${seedId}), but the store beside it does not hold that seed, so the new seed cannot be used`;
  return {
    reason: 'seed_store_missing', message,
    suggestion: `Move both store/ and seed.json out of ${shown(key)} yourself (the store is kept, never deleted), then run the same command again (${RESEED_COMMAND} --yes --expect <plan_hash>; the plan hash does not change): it then reads the old store as moved and seeds again from the start. Nothing is changed until then, and the progress file stays.`,
    fix: { ask_user: true, consent: [], actor: 'user', requires_exclusive: false, docs: DOCS, why: message,
      user_message: `The new seed's record (seed.json) is in the shadow directory, but the store beside it does not hold that seed. Can you move both store/ and seed.json out of the shadow directory yourself (the store is kept) and run the same reseed command again? It then seeds again from the start. Nothing was changed.` },
  };
}

/** The seed.json is not provably the seed this reseed made: another seed than the journal names, or a journal that names none to compare with. */
function foreignSeedRefusal(key: string, seedId: string, named: string | null): RefusalFound {
  const message = `seed.json in ${shown(key)} names a seed (${seedId}) that this reseed did not record as its own (${named ? `its progress file names ${named}` : 'its progress file names no new seed yet'}), so it may be another seed's and is not used`;
  return {
    reason: 'seed_store_missing', message,
    suggestion: `A ${shellQuote(SEED_ARGV)} run between two attempts of this reseed leaves such a seed. Move both store/ and seed.json out of ${shown(key)} yourself (the store is kept, never deleted), and run the same command again (${RESEED_COMMAND} --yes --expect <plan_hash>; the plan hash does not change): it then reads the old store as moved and seeds again from the start. Nothing is changed until then, and the progress file stays.`,
    fix: { ask_user: true, consent: [], actor: 'user', requires_exclusive: false, docs: DOCS, why: message,
      user_message: `The seed record (seed.json) in the shadow directory is not one this reseed can show it made, so it may belong to another seed run. Can you move both store/ and seed.json out of the shadow directory yourself (the store is kept) and run the same reseed command again? It then seeds again from the start. Nothing was changed.` },
  };
}

/** The retirement directory does not hold the old seed.json and store, and a live store is there: it may be the only copy of the old store, so it is not cleared. */
function retiredStoreMissingRefusal(key: string, retired: string): RefusalFound {
  const message = `${shown(key, 'retired', retired)} does not hold the old seed.json and the old store that the reseed moved there, while ${shown(key, 'store')} exists, so that store may be the only copy of the old one and is not cleared`;
  return {
    reason: 'retired_store_missing', message,
    suggestion: `Check the shadow directory against a backup: restore the old store and seed.json into ${shown(key, 'retired', retired)}/ if you have them, or move ${shown(key, 'store')} aside yourself (it is kept, never deleted) if it is only a partial new store. Then run the same command again (${RESEED_COMMAND} --yes --expect <plan_hash>). Nothing is changed until then, and the progress file stays.`,
    fix: { ask_user: true, consent: [], actor: 'user', requires_exclusive: false, docs: DOCS, why: message,
      user_message: `The folder where the reseed kept the old store does not hold the old store and seed record, and a store sits in the shadow directory, which may be the only copy of the old one. Can you check it against a backup, restore the old files there or move the store in the shadow directory aside yourself, and run the same reseed command again? Nothing was changed.` },
  };
}

/** The retirement directory holds the seed.json of the old seed and a store with files in it: the two files the retire step moved. */
function retiredHoldsOldStore(dir: string, journal: Journal): boolean {
  const aside = retiredDir(dir, journal.retired);
  return readSeedRecord(aside)?.seed_id === journal.old_seed_id && storeHoldsFiles(aside);
}

/** The new store is a directory with something in it: a regular file, a missing path or an empty directory holds no seed. */
function storeHoldsFiles(dir: string): boolean {
  try { return statSync(join(dir, 'store')).isDirectory() && readdirSync(join(dir, 'store')).length > 0; } catch { return false; } // silent-read-ok: a store that cannot be read holds no usable seed here; the run refuses
}

/**
 * The journal of a run in progress, and the phase the files show; null when there is no journal for this brain or it is stale.
 * `unreadable` is set when seed.json exists and cannot be read: no phase is chosen then, because only a seed.json that is truly
 * absent means the old store moved. `missingStore` is set when seed.json names a new seed and the store beside it is gone or holds nothing.
 * `foreign` is set when seed.json names a seed this run cannot show it made (see the header).
 */
function resumeOf(brain: { key: string; dir: string }): { journal: Journal; phase: Phase; newSeedId: string | null; missingStore?: true; unreadable?: true; foreign?: true } | null {
  const raw = readJournal(brain.dir);
  if (!raw || raw.brain !== brain.key) return null;
  const seed = readSeedRecord(brain.dir);
  if (!seed && seedRecordEntryExists(brain.dir)) return { journal: raw, phase: 'moved', newSeedId: null, unreadable: true };
  const aside = existsSync(retiredDir(brain.dir, raw.retired));
  if (seed?.seed_id === raw.old_seed_id) return { journal: raw, phase: 'retiring', newSeedId: null };
  if (!aside) return null; // a journal whose retirement directory never existed and whose seed is not the old one: left by something else
  if (!seed) return { journal: raw, phase: 'moved', newSeedId: null };
  if (seed.seed_id !== raw.new_seed_id) return { journal: raw, phase: 'seeded', newSeedId: seed.seed_id, foreign: true };
  return { journal: raw, phase: 'seeded', newSeedId: seed.seed_id, ...(storeHoldsFiles(brain.dir) ? {} : { missingStore: true as const }) };
}

export function gather(brain: { key: string; dir: string }): Found {
  const state = readShadowState(brain.dir);
  const resume = resumeOf(brain);
  if (resume) {
    const { journal, phase, newSeedId } = resume;
    if (resume.unreadable) return { ok: false, ...unreadableRefusal(brain.key) };
    if (resume.foreign) return { ok: false, ...foreignSeedRefusal(brain.key, newSeedId!, journal.new_seed_id ?? null) };
    if (resume.missingStore) return { ok: false, ...storeMissingRefusal(brain.key, newSeedId!) };
    if (phase === 'moved' && existsSync(join(brain.dir, 'store')) && !retiredHoldsOldStore(brain.dir, journal)) return { ok: false, ...retiredStoreMissingRefusal(brain.key, journal.retired) };
    const link = phase === 'retiring' ? symlinkIn(brain.dir) : null;
    if (link) return { ok: false, ...linkRefusal(brain.key, link) };
    return { ok: true, facts: { phase, oldSeedId: journal.old_seed_id, newSeedId, shadowWasOn: journal.shadow_was_on, settings: journal.settings, schema: journal.schema ?? null, journal } };
  }
  const seed = readSeedRecord(brain.dir);
  if (!seed) {
    if (seedRecordEntryExists(brain.dir)) return { ok: false, ...unreadableRefusal(brain.key) };
    return { ok: false, ...(existsSync(join(brain.dir, 'store')) ? partial(brain.key) : noSeed(brain.key)) };
  }
  const link = symlinkIn(brain.dir);
  if (link) return { ok: false, ...linkRefusal(brain.key, link) };
  const settings = state ? { sample_rate: state.sample_rate, write_sample_rate: writeSampleRate(state), queue_bound: state.queue_bound } : null;
  return { ok: true, facts: { phase: 'fresh', oldSeedId: seed.seed_id, newSeedId: null, shadowWasOn: state?.enabled === true, settings, schema: null, journal: null } };
}

export function reseedPlan(brain: { key: string; engine: string }, facts: Facts): { plan: ReseedPlan; hash: string } {
  const s = facts.settings;
  const steps = [
    ...(facts.shadowWasOn ? ['stop shadow mode (the same code as gbrain engine shadow stop, without --delete)'] : []),
    `move the old Rust store and seed.json (seed ${facts.oldSeedId}) under ${shown(brain.key, 'retired', '<date-time>')}/; nothing is deleted, and the ledger, reports and drills stay where they are`,
    'seed the brain into a new Rust store (the same code as gbrain engine shadow seed: one read-only snapshot, restarted from the start if it stops)',
    ...(facts.shadowWasOn && s ? [`start shadow mode again with the recorded settings (the same code as gbrain engine shadow start --yes): sample rate ${s.sample_rate}, write sample rate ${s.write_sample_rate}, queue bound ${s.queue_bound}`] : []),
  ];
  const plan: ReseedPlan = { brain: brain.key, primary_engine: brain.engine, schema: facts.schema, old_seed_id: facts.oldSeedId, shadow_was_on: facts.shadowWasOn, settings: s, steps };
  // The schema joins the hash only when there is one, so the hash of a brain that is not on PostgreSQL does not depend on it.
  const bound = plan.schema ? { schema: { schema: plan.schema.schema, search_path: plan.schema.search_path, schemas: plan.schema.schemas } } : {};
  const hash = createHash('sha256').update(JSON.stringify({ brain: plan.brain, old_seed_id: plan.old_seed_id, settings: plan.settings, steps: plan.steps, ...bound })).digest('hex').slice(0, 16);
  return { plan, hash };
}
