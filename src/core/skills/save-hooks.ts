/**
 * The skill-saved hook folder (skill loop v2): <home>/hooks/skill-saved.d/,
 * where home is GBRAIN_HOME/.gbrain (else ~/.gbrain). Each owner-only
 * executable there gets every finished skill save line on stdin, so a tool
 * such as gskills hears about a save the moment it is written instead of at
 * the next session start. Nothing runs until something is placed there.
 *
 * recordSkillSave calls startSaveHooks after it releases the save log's lock:
 * with no eligible hook it returns after one readdir; otherwise it starts one
 * detached `gbrain skills hooks run <cursor>` and returns, so a hook can never
 * fail or hold up the save. That runner claims the cursor (a cursor runs at
 * most once and is never replayed), runs each hook with stdin = the save line,
 * an environment of PATH, HOME, GBRAIN_HOME and GBRAIN_SKILL_SAVE_CURSOR only,
 * its own process group killed after 5 s, and appends one outcome per hook to
 * <home>/skill-save-hooks/outcomes.jsonl (the newest 200 are kept), which
 * `gbrain skills hooks` and the skill_save_hooks doctor check read.
 *
 * Only the local CLI records saves (no MCP or remote operation imports the save
 * log), so a remote caller never starts a hook. A hook runs only when it and
 * both folders above it are owned by this user and not writable by group or
 * others, and it is a regular file (never a symlink) with the owner execute
 * bit. macOS and Linux only. Engine-free.
 */
import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeSync, type Stats } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from '../spawn.ts';
import { flushFile } from '../fs-durable.ts';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { resolverHome } from './resolver/paths.ts';

export const SAVE_HOOK_TIMEOUT_MS = 5000;
export const SAVE_HOOKS_MAX = 16;
/** Cap on concurrent detached hook runners started by one observed capture, so a bulk edit never fans out unbounded processes. */
export const SAVE_HOOK_RUNNERS_MAX = 4;
const SAVE_HOOK_BATCH_INLINE_MAX = 16;
const BATCH_FILE_RE = /^batch-[0-9a-f]{16}\.json$/;
const BATCH_FILE_MAX_BYTES = 256 * 1024;
const HOOK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const OUTCOMES_KEEP = 200, OUTCOMES_TRIM_AT = 400;

export const saveHooksDir = (env: NodeJS.ProcessEnv) => join(resolverHome(env), 'hooks', 'skill-saved.d');
const hookStateDir = (env: NodeJS.ProcessEnv) => join(resolverHome(env), 'skill-save-hooks');
const outcomesFile = (env: NodeJS.ProcessEnv) => join(hookStateDir(env), 'outcomes.jsonl');

export interface SaveHook { name: string; path: string; runs: boolean; why?: string }
export interface SaveHooksListing { dir: string; state: 'absent' | 'present' | 'unsafe' | 'unsupported'; why?: string; hooks: SaveHook[] }
export interface HookOutcome { at: string; cursor: string; hook: string; outcome: 'ok' | 'failed' | 'timeout' | 'spawn_failed'; exit_code?: number; signal?: string; ms: number }

/** The hook folder and each entry in it, with whether it would run and, if not, why. */
export function listSaveHooks(env: NodeJS.ProcessEnv): SaveHooksListing {
  const dir = saveHooksDir(env);
  if (process.platform === 'win32' || typeof process.getuid !== 'function') return { dir, state: 'unsupported', why: 'skill-saved hooks run on macOS and Linux only', hooks: [] };
  const uid = process.getuid();
  const unsafe = (st: Stats) => st.isSymbolicLink() ? 'is a symlink' : st.uid !== uid ? 'is owned by user ' + st.uid + ', not this user (' + uid + ')' : (st.mode & 0o022) ? 'is writable by group or others (mode ' + (st.mode & 0o777).toString(8) + ')' : null;
  for (const d of [join(dir, '..'), dir]) {
    let st: Stats;
    try { st = lstatSync(d); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { dir, state: 'absent', hooks: [] };
      return { dir, state: 'unsafe', why: d + ' cannot be read (' + ((e as NodeJS.ErrnoException).code ?? 'error') + ')', hooks: [] };
    }
    const why = unsafe(st) ?? (st.isDirectory() ? null : 'is not a folder');
    if (why) return { dir, state: 'unsafe', why: d + ' ' + why + ', so no skill-saved hook runs', hooks: [] };
  }
  let names: string[];
  try { names = readdirSync(dir).filter(n => !n.startsWith('.')).sort(); } catch (e) { return { dir, state: 'unsafe', why: dir + ' cannot be listed (' + ((e as NodeJS.ErrnoException).code ?? 'error') + ')', hooks: [] }; }
  let eligible = 0;
  const hooks = names.map((name): SaveHook => {
    const path = join(dir, name);
    const skip = (why: string): SaveHook => ({ name, path, runs: false, why });
    if (!HOOK_NAME_RE.test(name)) return skip('the name is not letters, digits, ., _ and - (up to 64)');
    let st: Stats;
    try { st = lstatSync(path); } catch { return skip('it cannot be read'); }
    const why = unsafe(st) ?? (st.isFile() ? null : 'is not a regular file');
    if (why) return skip('it ' + why);
    if (!(st.mode & 0o100)) return skip('it is not executable by its owner');
    if (++eligible > SAVE_HOOKS_MAX) return skip('only the first ' + SAVE_HOOKS_MAX + ' hooks run');
    return { name, path, runs: true };
  });
  return { dir, state: 'present', hooks };
}

/** argv of the detached runner: the compiled binary (its entry is a /$bunfs/ or ~BUN virtual path) runs itself, else bun runs src/cli.ts. */
export function hookRunnerArgv(cursors: string | readonly string[], opts?: { batchFile?: string }): string[] {
  const args = opts?.batchFile
    ? ['skills', 'hooks', 'run', '--batch', opts.batchFile]
    : ['skills', 'hooks', 'run', ...(typeof cursors === 'string' ? [cursors] : cursors)];
  const entry = process.argv[1] ?? '';
  return /^(\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(entry) ? [process.execPath, ...args] : [process.execPath, fileURLToPath(new URL('../../cli.ts', import.meta.url)), ...args];
}

function spawnDetachedRunner(argv: string[], env: NodeJS.ProcessEnv): boolean {
  const [cmd, ...args] = argv;
  const child = spawn(cmd!, args, { detached: true, stdio: 'ignore', env, cwd: resolverHome(env) });
  child.on('error', () => { /* best effort: a runner that cannot start leaves no outcome, and the save is unaffected */ });
  child.unref();
  return true;
}

/** After a finished save: start the detached runner when a hook would run. Never throws; returns whether it started one. */
export function startSaveHooks(cursor: string, env: NodeJS.ProcessEnv): boolean {
  try {
    if (!listSaveHooks(env).hooks.some(h => h.runs)) return false;
    return spawnDetachedRunner(hookRunnerArgv(cursor), env);
  } catch { return false; /* silent-read-ok: a hook folder that cannot be read starts nothing, and the save is unaffected */ }
}

/**
 * After a bulk observed capture: deliver every cursor across at most
 * SAVE_HOOK_RUNNERS_MAX concurrent detached runners instead of spawning one
 * process per save. Never throws; returns the number of runners started.
 */
export function startSaveHooksBatch(cursors: readonly string[], env: NodeJS.ProcessEnv): number {
  try {
    const unique = [...new Set(cursors.filter(c => typeof c === 'string' && c.length > 0))];
    if (!unique.length || !listSaveHooks(env).hooks.some(h => h.runs)) return 0;
    const runners = Math.min(unique.length, SAVE_HOOK_RUNNERS_MAX);
    const chunks: string[][] = Array.from({ length: runners }, () => []);
    for (let i = 0; i < unique.length; i++) chunks[i % runners]!.push(unique[i]!);
    let started = 0;
    for (const chunk of chunks) {
      if (chunk.length <= SAVE_HOOK_BATCH_INLINE_MAX) {
        if (spawnDetachedRunner(hookRunnerArgv(chunk), env)) started++;
      } else {
        const dir = hookStateDir(env);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const name = 'batch-' + randomBytes(8).toString('hex') + '.json';
        const full = join(dir, name);
        const fd = openSync(full, 'wx', 0o600);
        try { writeSync(fd, JSON.stringify(chunk) + '\n'); } finally { closeSync(fd); }
        if (spawnDetachedRunner(hookRunnerArgv([], { batchFile: name }), env)) started++;
      }
    }
    return started;
  } catch { return 0; /* silent-read-ok: a hook folder that cannot be read starts nothing, and capture is unaffected */ }
}

/** Read a bounded batch cursor list confined to <home>/skill-save-hooks/ without removing it yet. */
export function readHookBatchFile(name: string, env: NodeJS.ProcessEnv): string[] | null {
  if (!BATCH_FILE_RE.test(name)) return null;
  const full = join(hookStateDir(env), name);
  let fd: number;
  try { fd = openSync(full, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)); } catch { return null; /* silent-read-ok: missing or symlinked batch file delivers no cursors */ }
  let raw = '';
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > BATCH_FILE_MAX_BYTES) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    raw = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((x): x is string => typeof x === 'string') ? parsed : null;
  } catch { return null; /* silent-read-ok: malformed batch JSON delivers no cursors */ }
}

/** Remove a processed batch cursor file confined to <home>/skill-save-hooks/. */
export function removeHookBatchFile(name: string, env: NodeJS.ProcessEnv): void {
  if (!BATCH_FILE_RE.test(name)) return;
  try { unlinkSync(join(hookStateDir(env), name)); } catch { /* silent-read-ok: batch file already removed */ }
}

/** Read and remove a bounded batch cursor list confined to <home>/skill-save-hooks/. */
export function readAndRemoveHookBatchFile(name: string, env: NodeJS.ProcessEnv): string[] | null {
  if (!BATCH_FILE_RE.test(name)) return null;
  const cursors = readHookBatchFile(name, env);
  removeHookBatchFile(name, env);
  return cursors;
}

/** The recorded outcomes, oldest first. */
export function readHookOutcomes(env: NodeJS.ProcessEnv): Array<HookOutcome | { at: string; cursor: string; claimed: true } | { at: string; cursor: string; horizon: true }> {
  let text = '';
  try { text = readFileSync(outcomesFile(env), 'utf8'); } catch { return []; /* silent-read-ok: no outcomes file means no hook has run */ }
  return text.split('\n').flatMap(l => { try { const r = JSON.parse(l); return r && typeof r.cursor === 'string' && typeof r.at === 'string' ? [r] : []; } catch { return []; } });
}

const cursorKey = (cursor: string) => { const m = /^v1\.([^.]+)\.(\d+)$/.exec(cursor); return m ? { gen: m[1]!, n: Number(m[2]) } : null; };
const ACTIVE_BATCH_MAX_AGE_MS = 10 * 60_000;

/** Smallest ordinal still queued in any recent batch-*.json file for this log generation. */
function minPendingBatchOrdinal(env: NodeJS.ProcessEnv, gen: string): number | null {
  const dir = hookStateDir(env);
  let names: string[];
  try { names = readdirSync(dir); } catch { return null; /* silent-read-ok: missing hook state dir means no active batch files */ }
  const now = Date.now();
  let min: number | null = null;
  for (const name of names) {
    if (!BATCH_FILE_RE.test(name)) continue;
    try {
      const st = lstatSync(join(dir, name));
      if (!st.isFile() || st.isSymbolicLink() || now - st.mtimeMs > ACTIVE_BATCH_MAX_AGE_MS) continue;
    } catch { continue; }
    const cursors = readHookBatchFile(name, env);
    if (!cursors) continue;
    for (const c of cursors) {
      const k = cursorKey(c);
      if (k && k.gen === gen && (min === null || k.n < min)) min = k.n;
    }
  }
  return min;
}

/**
 * Append lines to the outcomes file under its lock, keeping the newest
 * OUTCOMES_KEEP once it passes OUTCOMES_TRIM_AT; with claim, refuse a cursor
 * already recorded. Trimming drops claims, so the first kept line is a horizon:
 * the newest dropped claim's cursor, and any cursor of that log generation at
 * or below it counts as claimed (a trimmed save's hooks never run again).
 */
function appendOutcomes(env: NodeJS.ProcessEnv, lines: object[], claim?: string): 'written' | 'claimed_before' | 'busy' {
  const file = outcomesFile(env);
  const lock = acquireNativeLockSync(file + '.lock', { timeoutMs: 5000 });
  if (!lock) return 'busy';
  try {
    const rows = readHookOutcomes(env);
    if (claim !== undefined) {
      const k = cursorKey(claim), h = cursorKey(rows.find(r => 'horizon' in r)?.cursor ?? '');
      if (rows.some(r => r.cursor === claim) || (k && h && k.gen === h.gen && k.n <= h.n)) return 'claimed_before';
    }
    const text = lines.map(l => JSON.stringify(l) + '\n').join('');
    if (rows.length + lines.length > OUTCOMES_TRIM_AT) {
      const keep = Math.max(1, OUTCOMES_KEEP - lines.length - 1);
      const dropped = rows.slice(0, -keep);
      const tail = rows.slice(-keep).filter(r => !('horizon' in r));
      const allMarks = rows.filter(r => 'claimed' in r || 'horizon' in r).flatMap(r => cursorKey(r.cursor) ?? []);
      const gen = allMarks.at(-1)?.gen;
      const head: Array<{ at: string; cursor: string; horizon: true } | { at: string; cursor: string; claimed: true }> = [];
      if (gen !== undefined) {
        const priorHorizons = rows.filter(r => 'horizon' in r).flatMap(r => cursorKey(r.cursor) ?? []).filter(k => k.gen === gen).map(k => k.n);
        let lowWater = priorHorizons.length ? Math.max(...priorHorizons) : 0;
        const claimed = new Set<number>();
        for (const r of rows) {
          if (!('claimed' in r)) continue;
          const k = cursorKey(r.cursor);
          if (k && k.gen === gen) claimed.add(k.n);
        }
        for (const l of lines) {
          const rec = l as { cursor?: unknown; claimed?: unknown };
          if (rec.claimed && typeof rec.cursor === 'string') {
            const k = cursorKey(rec.cursor);
            if (k && k.gen === gen) claimed.add(k.n);
          }
        }
        const MAX_OUT_OF_ORDER_GAP = 128;
        let maxDropped = lowWater;
        for (const r of dropped) {
          if (!('claimed' in r)) continue;
          const k = cursorKey(r.cursor);
          if (k && k.gen === gen && k.n > maxDropped) maxDropped = k.n;
        }
        const activeMin = minPendingBatchOrdinal(env, gen);
        const horizonCap = activeMin !== null ? Math.max(0, activeMin - 1) : null;
        if (maxDropped - MAX_OUT_OF_ORDER_GAP > lowWater) {
          const bounded = maxDropped - MAX_OUT_OF_ORDER_GAP;
          lowWater = horizonCap !== null ? Math.min(bounded, horizonCap) : bounded;
        }
        while (claimed.has(lowWater + 1) && (horizonCap === null || lowWater + 1 <= horizonCap)) lowWater++;
        if (lowWater > 0) head.push({ at: new Date().toISOString(), cursor: `v1.${gen}.${lowWater}`, horizon: true });
        const keptCursors = new Set(tail.filter(r => 'claimed' in r).map(r => r.cursor));
        for (const r of dropped) {
          if (!('claimed' in r) || keptCursors.has(r.cursor)) continue;
          const k = cursorKey(r.cursor);
          if (k && k.gen === gen && k.n > lowWater) {
            keptCursors.add(r.cursor);
            head.push({ at: r.at, cursor: r.cursor, claimed: true });
          }
        }
      }
      const tmp = file + '.tmp-' + randomBytes(4).toString('hex');
      const fd = openSync(tmp, 'wx', 0o600);
      try { writeSync(fd, [...head, ...tail].map(r => JSON.stringify(r) + '\n').join('') + text); } finally { closeSync(fd); }
      renameSync(tmp, file);
    } else {
      const fd = openSync(file, 'a', 0o600);
      try { writeSync(fd, text); } finally { closeSync(fd); }
    }
    flushFile(file);
    return 'written';
  } finally { lock.release(); }
}

function runOne(hook: SaveHook, line: string, cursor: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<HookOutcome> {
  const started = Date.now();
  const done = (outcome: HookOutcome['outcome'], extra: Partial<HookOutcome> = {}): HookOutcome => ({ at: new Date().toISOString(), cursor, hook: hook.name, outcome, ...extra, ms: Date.now() - started });
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(hook.path, [], {
        detached: true, stdio: ['pipe', 'ignore', 'ignore'], cwd: saveHooksDir(env),
        env: { PATH: env.PATH ?? '/usr/bin:/bin', HOME: env.HOME ?? homedir(), GBRAIN_HOME: env.GBRAIN_HOME?.trim() || homedir(), GBRAIN_SKILL_SAVE_CURSOR: cursor },
      });
    } catch { resolve(done('spawn_failed')); return; }
    let timedOut = false;
    const killGroup = () => { try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch { /* the group already exited */ } };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); resolve(done('spawn_failed')); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      killGroup();
      resolve(timedOut ? done('timeout') : code === 0 ? done('ok') : done('failed', code !== null ? { exit_code: code } : { signal: signal ?? 'unknown' }));
    });
    child.stdin?.on('error', () => { /* a hook that does not read stdin closes it early */ });
    child.stdin?.end(line + '\n');
  });
}

/**
 * The detached runner's body: claim the cursor, run every eligible hook at once
 * with stdin = line, record one outcome each. already_run when the cursor was
 * claimed before (a save's hooks never run twice); busy, with nothing run or
 * claimed, when the outcomes file stayed locked.
 */
export async function runSaveHooks(cursor: string, line: string, env: NodeJS.ProcessEnv): Promise<{ already_run: boolean; busy?: true; outcomes: HookOutcome[] }> {
  const hooks = listSaveHooks(env).hooks.filter(h => h.runs);
  const claim = appendOutcomes(env, [{ at: new Date().toISOString(), cursor, claimed: true }], cursor);
  if (claim === 'busy') return { already_run: false, busy: true, outcomes: [] };
  if (claim === 'claimed_before') return { already_run: true, outcomes: [] };
  const raw = Number(env.GBRAIN_TEST_SKILL_HOOK_TIMEOUT_MS);
  const timeoutMs = Number.isInteger(raw) && raw > 0 ? raw : SAVE_HOOK_TIMEOUT_MS;
  const outcomes = await Promise.all(hooks.map(h => runOne(h, line, cursor, env, timeoutMs)));
  if (outcomes.length) appendOutcomes(env, outcomes);
  return { already_run: false, outcomes };
}

/** Each hook's newest outcome. */
export function lastHookOutcomes(env: NodeJS.ProcessEnv): Map<string, HookOutcome> {
  const last = new Map<string, HookOutcome>();
  for (const r of readHookOutcomes(env)) if ('hook' in r) last.set(r.hook, r);
  return last;
}
