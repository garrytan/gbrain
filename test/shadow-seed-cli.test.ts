/**
 * `gbrain engine shadow seed` through the real executable (`bun src/cli.ts`) on a brain `gbrain init --pglite` made.
 *
 * Protects: no raw input reaches stdout, stderr or --json (a sentinel in an unknown flag, a positional argument,
 * `start --expect`, the budget variable and the addon override); `--help` and a seed with stdin closed; the lifecycle
 * lock across separate processes (one winner in a race, a killed holder's lock is reclaimed on either side of the first
 * claim, and a held lock refuses the real command with seed_busy).
 * Regression it catches: an echo of an unknown token or a loader message, a seed that waits on stdin, a lock two
 * processes both take, or a dead holder that blocks seeding for good.
 * Not covered elsewhere: test/shadow-seed-command.test.ts runs the command in process; only this file crosses the
 * outer CLI's flag validation and real process boundaries.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { lifecycleLockPath, takeLifecycleLock } from '../src/shadow/lifecycle-lock.ts';
import { shadowBrainKey } from '../src/shadow/state.ts';

const ROOT = join(import.meta.dir, '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const LOCK_MODULE = join(ROOT, 'src', 'shadow', 'lifecycle-lock.ts');
const TARGET = detectAddonTarget();
const BUILT = join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);
const SENTINEL = 'SENTINEL7c1e';

let home = '';
let scratch = '';
let shadowDir = '';
const children: ChildProcess[] = [];

/** A clean environment: no developer shell variables, no database URL, the test home and the built addon. */
function env(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home, GBRAIN_RUST_ENGINE_ADDON: BUILT,
    ...(process.env.GBRAIN_PGLITE_SNAPSHOT ? { GBRAIN_PGLITE_SNAPSHOT: process.env.GBRAIN_PGLITE_SNAPSHOT } : {}), ...extra,
  };
}

function gbrain(args: string[], extra: Record<string, string> = {}): { code: number; out: string; err: string } {
  // stdin is closed ('ignore'): a seed must never wait on it.
  const r = spawnSync(process.execPath, [CLI, ...args], { env: env(extra), stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000, encoding: 'utf8' });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

beforeAll(() => {
  if (!HAVE_ADDON) return;
  home = mkdtempSync(join(tmpdir(), 'gbrain-seed-cli-'));
  scratch = mkdtempSync(join(tmpdir(), 'gbrain-seed-cli-lock-'));
  const init = gbrain(['init', '--pglite', '--no-embedding']);
  if (init.code !== 0) throw new Error(`gbrain init failed with exit ${init.code}`);
  const config = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8'));
  shadowDir = join(home, '.gbrain', 'shadow', shadowBrainKey(config)!);
}, 120_000);

afterAll(() => {
  for (const c of children) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
  for (const d of [home, scratch]) if (d) rmSync(d, { recursive: true, force: true });
});

const resetShadow = () => rmSync(join(home, '.gbrain', 'shadow'), { recursive: true, force: true });

describe('no raw input is echoed', () => {
  const cases: Array<[string, string[], Record<string, string>]> = [
    ['an unknown flag', ['engine', 'shadow', 'seed', `--${SENTINEL}`], {}],
    ['an unknown flag with a value', ['engine', 'shadow', 'seed', `--${SENTINEL}=x`], {}],
    ['a positional argument', ['engine', 'shadow', 'seed', SENTINEL], {}],
    ['a bad --batch-rows value', ['engine', 'shadow', 'seed', '--batch-rows', SENTINEL], {}],
    ['start --expect', ['engine', 'shadow', 'start', '--yes', '--expect', SENTINEL], {}],
    ['the budget variable', ['engine', 'shadow', 'seed'], { GBRAIN_SHADOW_SEED_BUDGET_MINUTES: SENTINEL }],
    ['the addon override', ['engine', 'shadow', 'seed'], { GBRAIN_RUST_ENGINE_ADDON: `/var/tmp/${SENTINEL}/gbrain_engine.node` }],
  ];
  for (const [name, args, extra] of cases) {
    for (const json of [false, true]) {
      withAddon(`${name}${json ? ' (--json)' : ''}`, () => {
        resetShadow();
        const r = gbrain(json ? [...args, '--json'] : args, extra);
        expect(r.code).not.toBe(0);
        expect(r.out).not.toContain(SENTINEL);
        expect(r.err).not.toContain(SENTINEL);
        expect(existsSync(join(shadowDir, 'store'))).toBe(false);
      }, 120_000);
    }
  }
});

describe('the executable', () => {
  withAddon('--help names the seed flags and the piece cap apart from the budget', () => {
    const r = gbrain(['engine', 'shadow', '--help']);
    expect(r.code).toBe(0);
    const text = r.out + r.err;
    expect(text).toContain('gbrain engine shadow seed [--json] [--budget-minutes <n|none>] [--batch-rows <n>] [--skip-disk-check] [--restart | --reseed [--yes]]');
    expect(text).toContain('--skip-disk-check');
  }, 120_000);

  withAddon('a seed with stdin closed finishes and writes seed.json', () => {
    resetShadow();
    const r = gbrain(['engine', 'shadow', 'seed', '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).seed_id).toMatch(/^seed-/);
    expect(existsSync(join(shadowDir, 'seed.json'))).toBe(true);
  }, 120_000);
});

/** A child process that takes the lifecycle lock for `dir` (optionally at `at` ms since the epoch) and holds it. */
function holder(dir: string, at = 0): { child: ChildProcess; said: Promise<string> } {
  const script = join(scratch, 'hold.ts');
  if (!existsSync(script)) {
    writeFileSync(script, `import { takeLifecycleLock } from ${JSON.stringify(LOCK_MODULE)};
const [dir, at] = [process.argv[2]!, Number(process.argv[3])];
while (Date.now() < at) { /* the race starts for every child at once */ }
const lock = takeLifecycleLock(dir, 'seed');
process.stdout.write(lock.ok ? 'held\\n' : 'busy\\n');
setInterval(() => {}, 1000);
`);
  }
  const child = spawn(process.execPath, [script, dir, String(at)], { stdio: ['ignore', 'pipe', 'inherit'] });
  children.push(child);
  const said = new Promise<string>(resolve => {
    let buf = '';
    child.stdout!.on('data', d => { buf += String(d); if (buf.includes('\n')) resolve(buf.trim()); });
  });
  return { child, said };
}

const gone = (child: ChildProcess) => new Promise<void>(r => (child.exitCode !== null || child.signalCode !== null ? r() : child.once('exit', () => r())));

describe('lifecycle lock across processes', () => {
  withAddon('of six processes racing for the lock, exactly one takes it', async () => {
    const dir = join(scratch, 'race', 'brain');
    const at = Date.now() + 1500;
    const racers = Array.from({ length: 6 }, () => holder(dir, at));
    const said = await Promise.all(racers.map(r => r.said));
    expect(said.filter(s => s === 'held')).toHaveLength(1);
    expect(said.filter(s => s === 'busy')).toHaveLength(5);
    for (const r of racers) r.child.kill('SIGKILL');
    await Promise.all(racers.map(r => gone(r.child)));
  }, 60_000);

  withAddon('a holder killed after its claim leaves a lock the next taker reclaims', async () => {
    const dir = join(scratch, 'killed', 'brain');
    const h = holder(dir);
    expect(await h.said).toBe('held');
    const busy = takeLifecycleLock(dir, 'seed');
    expect(busy.ok).toBe(false);
    h.child.kill('SIGKILL');
    await gone(h.child);
    const lock = takeLifecycleLock(dir, 'seed');
    expect(lock.ok).toBe(true);
    if (lock.ok) lock.release();
    expect(existsSync(lifecycleLockPath(dir))).toBe(false);
  }, 60_000);

  withAddon('a holder killed between creating the lock file and writing it: refused while fresh, reclaimed once stale', () => {
    const dir = join(scratch, 'torn', 'brain');
    takeLifecycleLock(dir, 'probe').ok && rmSync(lifecycleLockPath(dir));
    writeFileSync(lifecycleLockPath(dir), '', { mode: 0o600 });
    expect(takeLifecycleLock(dir, 'seed').ok).toBe(false);
    const old = new Date(Date.now() - 60_000);
    utimesSync(lifecycleLockPath(dir), old, old);
    const lock = takeLifecycleLock(dir, 'seed');
    expect(lock.ok).toBe(true);
    if (lock.ok) lock.release();
  });

  /** A lock file whose holder is a process that has already exited. */
  function staleLock(dir: string): { holder: { pid: number; phase: string; started_at: string }; text: string } {
    const dead = spawnSync(process.execPath, ['-e', '0']).pid!;
    const holder = { pid: dead, phase: 'seed', started_at: '2026-11-29T00:00:00.000Z' };
    const text = JSON.stringify(holder);
    mkdirSync(join(dir, '..'), { recursive: true });
    writeFileSync(lifecycleLockPath(dir), text, { mode: 0o600 });
    return { holder, text };
  }

  withAddon('a stale lock that another live taker is already reclaiming is left alone, not moved aside', () => {
    const dir = join(scratch, 'claimed', 'brain');
    const { holder, text } = staleLock(dir);
    const claim = `${lifecycleLockPath(dir)}.reclaim-${holder.pid}-${createHash('sha256').update(holder.started_at).digest('hex').slice(0, 12)}`;
    writeFileSync(claim, JSON.stringify({ pid: process.pid }), { mode: 0o600 });
    const lock = takeLifecycleLock(dir, 'seed');
    expect(lock.ok).toBe(false);
    expect(readFileSync(lifecycleLockPath(dir), 'utf8')).toBe(text);
    expect(existsSync(claim)).toBe(true);
  });

  withAddon('a reclaim claim whose taker died is cleared, and the stale lock is then taken exactly once', () => {
    const dir = join(scratch, 'dead-claim', 'brain');
    const { holder } = staleLock(dir);
    const dead = spawnSync(process.execPath, ['-e', '0']).pid!;
    const claim = `${lifecycleLockPath(dir)}.reclaim-${holder.pid}-${createHash('sha256').update(holder.started_at).digest('hex').slice(0, 12)}`;
    writeFileSync(claim, JSON.stringify({ pid: dead }), { mode: 0o600 });
    const lock = takeLifecycleLock(dir, 'seed');
    expect(lock.ok).toBe(true);
    expect(JSON.parse(readFileSync(lifecycleLockPath(dir), 'utf8')).pid).toBe(process.pid);
    expect(takeLifecycleLock(dir, 'seed').ok).toBe(false);
    if (lock.ok) lock.release();
    expect(existsSync(lifecycleLockPath(dir))).toBe(false);
  });

  withAddon('of six processes racing for a stale lock, exactly one takes it and the lock is never vacant', async () => {
    const dir = join(scratch, 'stale-race', 'brain');
    staleLock(dir);
    const at = Date.now() + 1500;
    const racers = Array.from({ length: 6 }, () => holder(dir, at));
    const said = await Promise.all(racers.map(r => r.said));
    expect(said.filter(s => s === 'held')).toHaveLength(1);
    expect(said.filter(s => s === 'busy')).toHaveLength(5);
    expect(existsSync(lifecycleLockPath(dir))).toBe(true);
    for (const r of racers) r.child.kill('SIGKILL');
    await Promise.all(racers.map(r => gone(r.child)));
  }, 60_000);

  withAddon('the real seed command refuses with seed_busy while another process holds the lock, then seeds once it is gone', async () => {
    resetShadow();
    const h = holder(shadowDir);
    expect(await h.said).toBe('held');
    const r = gbrain(['engine', 'shadow', 'seed', '--json']);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out).error.code).toBe('seed_busy');
    expect(existsSync(join(shadowDir, 'store'))).toBe(false);
    h.child.kill('SIGKILL');
    await gone(h.child);
    expect(gbrain(['engine', 'shadow', 'seed', '--json']).code).toBe(0);
  }, 120_000);
});
