/**
 * Copies the dollar limits a user set in GBrain into the example program for `spend.hook` (examples/spend-limits/), and
 * installs it. Runs when a CLI process starts, so before its first paid call: once per brain on each machine. GBrain's own
 * limits and their settings stay as they are.
 *
 * The program and its `spend-limits.json` lie in this machine's GBrain folder and belong to the user. A program he
 * already named stays, and so does a file of that name GBrain didn't write; the notice then only lists the amounts. What
 * is in `spend-limits.json` is his: the copy only adds the limits that are missing.
 */
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import program from '../../../examples/spend-limits/spend-limits.mjs' with { type: 'text' };
import { configPath, gbrainPath, saveConfig, type GBrainConfig } from '../config.ts';
import { CAP_OFF_WORDS } from '../budget/cap-flag.ts';
import { loadAllowUnpriced } from '../cycle/budget-meter.ts';
import type { BrainEngine } from '../engine.ts';
import { acquireFileLockSync, type FileLock } from '../skillpack/file-lock.ts';
import { isShippedExample } from './example.ts';
import { exampleProgramPath, readSpendHook, SPEND_HOOK_KEY } from './setting.ts';

/** One entry of spend-limits.json; the program's header explains the fields. */
export interface SpendLimit {
  usd: number;
  per: 'call' | 'run' | 'day' | 'all';
  feature?: string | string[];
  kind?: string;
  client?: string;
  each?: 'source';
  job?: string;
  unknown?: 'go' | 'stop' | { input: number; output: number };
  note?: string;
  from?: string;
}

const run = (...feature: string[]): Omit<SpendLimit, 'usd'> => ({ per: 'run', feature });
const day = (...feature: string[]): Omit<SpendLimit, 'usd'> => ({ per: 'day', feature });

/** Each dollar setting, and the limit that means the same in the program. */
export const MOVED_CAPS: Readonly<Record<string, Omit<SpendLimit, 'usd'>>> = {
  'cycle.propose_takes.budget_usd': run('propose_takes'),
  'cycle.grade_takes.budget_usd': run('grade_takes'),
  'cycle.calibration_profile.budget_usd': run('calibration_profile'),
  'cycle.standing_questions.budget_usd': run('standing_questions', 'questions_refresh', 'questions_pin', 'questions'),
  'cycle.synthesize_concepts.budget_usd': run('synthesize_concepts'),
  'cycle.extract_atoms.budget_usd': run('extract_atoms', 'extract-atoms-drain'),
  'cycle.conversation_facts_backfill.max_cost_usd': { ...run('conversation_facts_backfill'), each: 'source' },
  'cycle.conversation_facts_backfill.max_total_cost_usd': run('conversation_facts_backfill'),
  'cycle.synthesize_people.max_daily_cost_usd': day('synthesize_people'),
  'cycle.skillopt.brain_wide_cap_usd': { ...run('skillopt'), job: 'cycle' },
  'dream.synthesize.budget_usd': run('synthesize'),
  'dream.edge_contradictions.max_usd': run('edge_contradictions'),
  'dream.drift.budget': run('drift'),
  'autopilot.auto_drain.max_usd_per_day': day('extract-atoms-drain'),
  'autopilot.nightly_quality_probe.max_usd': run('nightly_quality_probe'),
  'maintenance.embed_daily_usd': day('maintenance_embed'),
  'loops.extraction_max_usd_per_day': day('loops_extract'),
  'facts.drain_budget_usd': run('facts-absorb'),
  'facts.drain_daily_budget_usd': day('facts-absorb'),
  'chronicle.job_budget_usd': { per: 'call', feature: ['chronicle_extract', 'chronicle'] },
  'fences.repair.max_usd_per_page': { per: 'call', feature: ['fence_repair', 'content_repair'] },
  'fences.repair.max_usd_per_day': day('fence_repair', 'content_repair'),
  'embed.backfill_max_usd': run('embed-backfill'),
  'embed.backfill_max_usd_per_source_24h': { ...day('embed-backfill'), each: 'source' },
  'search.image_query.daily_budget_usd_per_client': { ...day('search_by_image'), client: '*' },
  'takes.bootstrap_budget_usd': run('takes'),
  'embedding_image_ocr_max_usd': run('image_text'),
  'decide.budget.daily_usd': { per: 'day', kind: 'decide', unknown: 'stop' },
  'dedupe.exa_total_cap_usd': { per: 'all', kind: 'web_search' },
};
/** The first day a release may take GBrain's own limits out: the `remove_after` of deprecations.d/spend_limit_*.md. */
export const SPEND_LIMITS_END = '2027-01-12';
/** Dollar settings the program can't count, because GBrain doesn't tell it the page, the skill or the share. */
export const STAY: readonly string[] = ['cycle.skillopt.per_skill_cap_usd', 'embed.max_usd_per_page', 'derive.max_usd_per_page', 'skills.resolver.router_max_usd_per_day', 'decide.budget.remote_share'];
/** GBrain reads these with `parseFloat`, so `2 usd` limits them to $2. */
const LENIENT = ['cycle.synthesize_people.max_daily_cost_usd', 'autopilot.auto_drain.max_usd_per_day'];
/** Only the queue of a PGLite brain reads these. */
const PGLITE_ONLY = ['facts.drain_budget_usd', 'facts.drain_daily_budget_usd'];
/** What GBrain's own limits count for a model without a price: the Sonnet rate. */
const FALLBACK = { input: 3, output: 15 };

const limitsFile = () => gbrainPath('spend-limits.json');
const markerFile = () => gbrainPath('spend-caps-moved.json');

function readJson<T>(file: string): T | null {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as T : null;
}
function writeFile(file: string, text: string, mode = 0o600): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode });
  renameSync(tmp, file);
}
/** Gives `from` the name `file` too, never over a file that is there. */
function place(from: string, file: string): boolean {
  try { linkSync(from, file); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
}
/** Puts a version that was set aside back when nothing took its place, and keeps it under a name nothing has yet. */
function settleTaken(file: string): void {
  const taken = `${file}.taken`;
  if (!existsSync(taken)) return;
  try { place(taken, file); } catch { if (!existsSync(file)) return renameSync(taken, file); }
  let n = 1;
  while (existsSync(`${file}.before-gbrain-${n}`)) n++;
  renameSync(taken, `${file}.before-gbrain-${n}`);
  rmSync(taken, { force: true });
}
/**
 * Replaces the version of the user's file that says `before`. Any other version, saved a moment ago or right now, stays
 * and the answer is false. So the version it takes away is set aside first and then read, and the new one never goes
 * over a file.
 */
function replaceVersion(file: string, before: string | null, text: string): boolean {
  const fresh = `${file}.tmp-${process.pid}`;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(fresh, text, { mode: 0o600 });
  try {
    if (before === null) return place(fresh, file);
    if (!existsSync(file)) return false;
    renameSync(file, `${file}.taken`);
    return readFileSync(`${file}.taken`, 'utf8') === before && place(fresh, file);
  } finally { settleTaken(file); rmSync(fresh, { force: true }); }
}

/** The limit `key` sets now, or null. 0 isn't one: it switches the step off, which GBrain does itself. */
function limitFor(engine: Pick<BrainEngine, 'kind'>, key: string, stored: string | undefined, allowUnpriced: boolean): SpendLimit | null {
  const text = stored?.trim() ?? '';
  const usd = LENIENT.includes(key) ? Number.parseFloat(text) : Number(text || NaN);
  if (!Number.isFinite(usd) || usd <= 0 || (PGLITE_ONLY.includes(key) && engine.kind !== 'pglite')) return null;
  return { usd, ...MOVED_CAPS[key]!, unknown: MOVED_CAPS[key]!.unknown ?? (allowUnpriced ? 'go' : FALLBACK), from: key };
}

interface GuestBudget { client_id: string; client_name: string; usd: string }
/** The brain's own id, which a new password, address or folder doesn't change, and its guests' daily budgets. */
async function readBrain(engine: BrainEngine): Promise<{ brain: string; guests: GuestBudget[] }> {
  const rows = await engine.executeRaw<{ brain: string; client_id: string | null; client_name: string; usd: string }>(
    `SELECT b.brain_id::text AS brain, c.client_id, c.client_name, c.budget_usd_per_day::text AS usd FROM persistence_brain b
      LEFT JOIN oauth_clients c ON c.budget_usd_per_day > 0 AND c.deleted_at IS NULL WHERE b.singleton = 1 ORDER BY c.client_id`);
  if (!rows.length) throw new Error('this brain has no id yet');
  return { brain: rows[0]!.brain, guests: rows.filter((row): row is typeof row & { client_id: string } => row.client_id !== null) };
}

/** Every limit this brain's owner set, for his own work and for guests. */
async function readCaps(engine: BrainEngine, config: GBrainConfig, guests: GuestBudget[]): Promise<{ limits: SpendLimit[]; stay: string[]; unread: string[] }> {
  const stored: Record<string, string> = await engine.getAllConfig();
  const probe = config.autopilot?.nightly_quality_probe?.max_usd;
  if (probe !== undefined) stored['autopilot.nightly_quality_probe.max_usd'] ??= String(probe);
  const allowUnpriced = await loadAllowUnpriced(engine);
  const limits: SpendLimit[] = [];
  for (const key of Object.keys(MOVED_CAPS)) {
    const limit = limitFor(engine, key, stored[key], allowUnpriced);
    if (limit) limits.push(limit);
  }
  for (const g of guests) limits.push({ usd: Number(g.usd), ...day('subagent'), client: g.client_id, unknown: FALLBACK, note: `guest ${g.client_name}`, from: `budget of ${g.client_id}` });
  const unread = Object.keys(MOVED_CAPS).filter(key => stored[key]?.trim() && Number.isNaN(Number(stored[key])) && !CAP_OFF_WORDS.includes(stored[key]!.trim().toLowerCase()) && !limits.some(l => l.from === key));
  return { limits, stay: STAY.filter(key => Number(stored[key]) > 0), unread: unread.map(key => `${key} = '${stored[key]}'`) };
}

type LimitsFile = Record<string, unknown> & { limits: SpendLimit[] };
const readText = (file: string) => existsSync(file) ? readFileSync(file, 'utf8') : null;
function render(file: LimitsFile): string {
  const keys = Object.entries(file).map(([key, value]) => key === 'limits' && file.limits.length ? `  "limits": [\n${file.limits.map(l => `    ${JSON.stringify(l)}`).join(',\n')}\n  ]` : `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
  return `{\n${keys.join(',\n')}\n}\n`;
}

/**
 * Changes the user's file and keeps everything else in it. `change` edits the parsed file and says whether it has to be
 * written. One gbrain command does this at a time, and a version the user saves meanwhile is read and changed instead.
 */
export function editLimits(change: (file: LimitsFile) => boolean): void {
  const path = limitsFile();
  let lock: FileLock;
  try { lock = acquireFileLockSync(`${path}.lock`, { code: 'skillpack_state_locked', timeoutMs: 5_000, staleMs: 30_000 }); }
  catch (error) { throw new Error(`another gbrain command is changing ${path}`, { cause: error }); }
  try {
    // A command that was killed while it replaced the file left the user's version here.
    settleTaken(path);
    for (let attempt = 0; attempt < 20; attempt++) {
      const before = readText(path);
      const file = (before === null ? { limits: [] } : JSON.parse(before)) as LimitsFile;
      if (!file || typeof file !== 'object' || !Array.isArray(file.limits)) throw new Error(`${path} has no "limits" list`);
      if (!change(file) || replaceVersion(path, before, render(file))) return;
    }
    throw new Error(`${path} keeps changing`);
  } finally { lock.release(); }
}
/** Adds the limits that are missing. Returns the ones whose setting the file already has: those entries stay as they are. */
function addLimits(limits: SpendLimit[]): SpendLimit[] {
  let kept: SpendLimit[] = [];
  editLimits(file => {
    kept = limits.filter(limit => file.limits.some(l => l?.from === limit.from));
    file.limits.push(...limits.filter(limit => !kept.includes(limit)));
    return kept.length < limits.length;
  });
  return kept;
}

/** What the removal does with an amount that is still set and has no copy. */
const UNCOPIED = 'From that release on, paid work stops where an amount is still set and has no copy in your limits.';

const PER = { call: 'a call', run: 'a run', day: 'a day', all: 'in total' } as const;
const amount = (l: SpendLimit) => `$${l.usd} ${PER[l.per]}${l.each ? ' for each source' : ''} (${l.note ?? l.from})`;

const usesExample = (): boolean => {
  const hook = readSpendHook();
  return hook !== null && 'argv' in hook && hook.argv.includes(exampleProgramPath());
};

const EXAMPLE_PROGRAM = program as unknown as string;

/** Replaces a copy of an earlier version the user never changed with this one. */
export function refreshExampleProgram(): void {
  const file = exampleProgramPath();
  try {
    const text = readFileSync(file, 'utf8');
    if (text !== EXAMPLE_PROGRAM && isShippedExample(text)) writeFile(file, EXAMPLE_PROGRAM, statSync(file).mode & 0o777);
  } catch { /* silent-read-ok: no copy here, or a folder nobody can write; the earlier version goes on working */ }
}

/** config.json as it is now; null when there is none. One nobody can read throws, so it's never replaced. */
export const readConfigNow = () => readJson<GBrainConfig>(configPath());

/**
 * The one-time move at startup. Returns the notice to show, or null when there is nothing to say. A brain without limits
 * leaves no trace and is looked at again by the next command, so its first limit is copied too.
 *
 * A one-shot read asks the brain nothing more than its settings unless one of them is a limit, so a guest's budget alone
 * is copied by the next other command.
 */
export async function moveUserCaps(engine: BrainEngine, config: GBrainConfig, oneShotRead = false): Promise<string | null> {
  refreshExampleProgram();
  if (oneShotRead && config.autopilot?.nightly_quality_probe?.max_usd === undefined) {
    const stored = await engine.getAllConfig();
    if (![...Object.keys(MOVED_CAPS), ...STAY].some(key => stored[key] !== undefined)) return null;
  }
  const { brain, guests } = await readBrain(engine);
  if (readJson<Record<string, string>>(markerFile())?.[brain]) return null;
  const { limits, stay, unread } = await readCaps(engine, config, guests);
  const finish = () => void writeFile(markerFile(), `${JSON.stringify({ ...readJson<Record<string, string>>(markerFile()), [brain]: new Date().toISOString() }, null, 2)}\n`);
  const list = limits.map(amount).join('; ');
  const rest = [
    stay.length ? `${stay.join(', ')} can't be copied. After that release, the paid work ${stay.length > 1 ? 'they limit' : 'it limits'} stops until you run: gbrain config unset <setting>.` : '',
    unread.length ? `Not copied, because it isn't an amount: ${unread.join(', ')}.` : '',
  ].filter(Boolean).join(' ');
  const later = `A release on or after ${SPEND_LIMITS_END} removes GBrain's built-in limits. Until then they work as before.`;
  if (!limits.length && !rest) return null;
  if (!limits.length) {
    finish();
    return `You set spending limits in GBrain. ${later} ${rest}`;
  }
  const ownProgram = () => {
    finish();
    return `You set spending limits in GBrain: ${list}. ${later} After that only your own program (${SPEND_HOOK_KEY}) limits spending, so put the amounts you want to keep into it, then unset the settings. ${UNCOPIED}${rest ? ` ${rest}` : ''}`;
  };
  if (readSpendHook() && !usesExample()) return ownProgram();
  const argv = [process.execPath, exampleProgramPath()];
  const setIt = `gbrain config set ${SPEND_HOOK_KEY} '${JSON.stringify(argv)}'`;
  let kept: SpendLimit[];
  let installed = usesExample();
  try {
    if (!installed && existsSync(exampleProgramPath()) && readFileSync(exampleProgramPath(), 'utf8') !== EXAMPLE_PROGRAM) {
      finish();
      return `You set spending limits in GBrain: ${list}. ${later} They weren't copied to a program of your own, because ${exampleProgramPath()} exists and isn't GBrain's example; GBrain didn't run or change it. If it is your spending program, put the amounts into it and run: ${setIt} ${UNCOPIED}${rest ? ` ${rest}` : ''}`;
    }
    if (!existsSync(exampleProgramPath())) writeFile(exampleProgramPath(), EXAMPLE_PROGRAM);
    kept = addLimits(limits);
    if (!installed) {
      await (await import('./hook.ts')).testSpendHook(argv);
      // Read again: the user may have named a program while the example was tried.
      if (readSpendHook() && !usesExample()) return ownProgram();
      const file = readConfigNow();
      if (file) saveConfig({ ...file, spend: { ...file.spend, hook: argv } });
      installed = file !== null;
    }
    finish();
  } catch (error) {
    return `Your spending limits couldn't be copied to a program of your own on this machine (${(error as Error).message}). GBrain's built-in limits work as before: ${list}. A release on or after ${SPEND_LIMITS_END} removes them. ${UNCOPIED} To set up your own program: gbrain config set ${SPEND_HOOK_KEY} '["/full/path/my-hook"]'`;
  }
  const copied = limits.filter(limit => !kept.includes(limit));
  return [
    copied.length ? `Your spending limits were copied to a program on this machine that you own: ${copied.map(amount).join('; ')}.` : 'Your spending program on this machine already has a limit for each amount you set in GBrain.',
    kept.length ? `Already there and unchanged: ${kept.map(l => l.from).join(', ')}.` : '',
    installed ? `GBrain asks it before every paid model call (${SPEND_HOOK_KEY}).` : `This machine has no config.json, so GBrain doesn't ask it yet. To turn it on: ${setIt}`,
    `It's an example and UNSUPPORTED: nobody promises that it holds. Change it as you like: ${limitsFile()} has the amounts, ${exampleProgramPath()} the program.`,
    'Each machine counts for itself, so $10 on three machines can become $30.',
    `GBrain's built-in limits still work beside it. A release on or after ${SPEND_LIMITS_END} removes them.`,
    rest,
    installed ? `Remove it: gbrain config unset ${SPEND_HOOK_KEY}` : '',
  ].filter(Boolean).join(' ');
}

/**
 * After `gbrain config set`/`unset` of a copied setting: the same change in this machine's spend-limits.json, if the
 * example runs here. Only the amount changes; the rest of the user's entry stays, and only `unset` removes it. Returns the line to print.
 */
export async function syncMovedCap(engine: Pick<BrainEngine, 'kind' | 'getConfig'>, key: string): Promise<string | null> {
  if (!(key in MOVED_CAPS) || !usesExample()) return null;
  try {
    const stored = await engine.getConfig(key) ?? undefined;
    const limit = limitFor(engine, key, stored, await loadAllowUnpriced(engine));
    let line: string | null = null;
    editLimits(file => {
      const at = file.limits.findIndex(l => l?.from === key);
      const old = file.limits[at];
      line = null;
      if (old ? limit && old.usd === limit.usd : !limit) return false;
      if (old && !limit && stored !== undefined) {
        if (Number(stored) !== 0) line = `Your spending program on this machine still has ${amount(old)}: ${limitsFile()}`;
        return false;
      }
      if (old && limit) old.usd = limit.usd;
      else if (old) file.limits.splice(at, 1);
      else file.limits.push(limit!);
      line = limit ? `Also set in your spending program on this machine: ${amount(old ?? limit)} in ${limitsFile()}. Other machines have their own.`
        : `Also removed from your spending program on this machine (${limitsFile()}): ${amount(old!)}. Other machines have their own.`;
      return true;
    });
    return line;
  } catch (error) {
    return `Your spending program on this machine still has the old amount, because ${limitsFile()} couldn't be changed: ${(error as Error).message}`;
  }
}
