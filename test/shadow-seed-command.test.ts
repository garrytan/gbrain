/**
 * `gbrain engine shadow seed` command edges, run in process against a real PGLite primary and the real Rust store.
 *
 * Protects: the PGLite large-brain warning (first stderr line and JSON `warnings`); the disk refusal that creates nothing
 * and its `--skip-disk-check` override; the lifecycle lock refusing seed, stop and `start --yes` with `seed_busy`; the
 * partial-seed view of `status` and the `seed_partial` refusal of `start` for every partial state; Ctrl-C (exit 130,
 * `seed_interrupted`); two zero-row budget stops named `no_progress`; and a store or driver error whose raw text reaches
 * only the private trace file.
 * Regression it catches: a seed that writes a store before the disk check, a busy lock that waits or changes state, a
 * `start` that turns shadow mode on over a partial store, a Ctrl-C that exits 1, a "run again" loop that never names
 * the budget as the cause, or raw driver text on a terminal or in --json.
 * Not covered elsewhere: test/shadow-seed.test.ts covers the finished, budget and reseed paths; test/shadow-seed-cli.test.ts
 * runs the real executable; test/shadow-seed-pieces.test.ts drives the piece runner as a library.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { SeedStop } from '../src/shadow/seed-stop.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustStore } from '../src/core/rust-engine/store.ts';
import { runEngineShadow, type EngineShadowDeps } from '../src/commands/engine-shadow.ts';
import { clearPartialStore, restartOutcome, type ClearReport } from '../src/commands/engine-shadow-seed.ts';
import { takeLifecycleLock } from '../src/shadow/lifecycle-lock.ts';
import { PGLITE_NO_CAP_WARNING } from '../src/shadow/seed-pieces.ts';
import { readSeedRecord, seedRecordPath } from '../src/shadow/seed.ts';
import { SHADOW_STATE_VERSION, shadowBrainKey, shadowDirFor, writeShadowState } from '../src/shadow/state.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { steppingBudget } from './helpers/shadow-seed-budget.ts';
import { fillSeedFixture } from './helpers/shadow-seed-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1' || process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1')) {
  throw new Error(`the Rust addon is required here (GBRAIN_TEST_RUST_ADDON_REQUIRED or GBRAIN_TEST_REQUIRE_RUST_ADDON is 1) but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);
const SENTINEL = 'SENTINEL-c0ffee-9f3a';

let primary: PGLiteEngine;
let addon: RustAddon | undefined;
const dirs: string[] = [];

beforeAll(async () => {
  primary = new PGLiteEngine();
  await primary.connect({});
  await primary.initSchema();
});
afterAll(async () => { await primary.disconnect(); });
beforeEach(async () => {
  await resetPgliteState(primary);
  await fillSeedFixture(primary);
});
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

interface Run { code: number; out: string; err: string; errLines: string[] }
type Deps = Parameters<typeof runEngineShadow>[1];

/** The shared engine with a no-op disconnect, optionally with its row counts and reads rewritten. */
function view(engine: BrainEngine, rewrite?: (sql: string) => unknown[] | Error | undefined): BrainEngine {
  const wrapTx = (tx: BrainEngine): BrainEngine => Object.create(tx, {
    executeRaw: { value: async (sql: string, params?: unknown[]) => {
      const r = rewrite?.(sql);
      if (r instanceof Error) throw r;
      return r ?? tx.executeRaw(sql, params as never);
    } },
  }) as BrainEngine;
  return Object.create(engine, {
    disconnect: { value: async () => {} },
    transaction: { value: (fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) => engine.transaction(tx => fn(rewrite ? wrapTx(tx) : tx), opts as never) },
  }) as BrainEngine;
}

async function inHome<T>(fn: (dir: string, run: (args: string[], extra?: Partial<EngineShadowDeps>) => Promise<Run>) => Promise<T>, engine: () => BrainEngine = () => view(primary)): Promise<T> {
  addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  const loaded = addon;
  const home = mkdtempSync(join(tmpdir(), 'gbrain-seed-cmd-'));
  dirs.push(home);
  return withEnv({ GBRAIN_HOME: home, GBRAIN_SHADOW_SEED_BUDGET_MINUTES: undefined }, () => {
    const config = { engine: 'pglite' as const, database_path: join(home, 'brain.pglite') };
    const dir = shadowDirFor(shadowBrainKey(config)!);
    const run = async (args: string[], extra: Partial<EngineShadowDeps> = {}): Promise<Run> => {
      const out: string[] = [];
      const err: string[] = [];
      const deps: Deps = {
        config: () => config, loadAddon: async () => ({ ok: true as const, addon: loaded as never }), openPrimary: async () => engine(),
        out: l => out.push(l), err: l => err.push(l), ...extra,
      };
      const code = await runEngineShadow(args, deps);
      return { code, out: out.join('\n'), err: err.join('\n'), errLines: err };
    };
    return fn(dir, run);
  });
}

const tinyDisk = { seed: { freeBytes: () => ({ ok: true as const, bytes: 4096, usedAncestor: true }) } } satisfies Partial<EngineShadowDeps>;
const COUNT = /SELECT count\(\*\)::bigint AS n FROM "?pages"?/;

describe('PGLite large-brain warning', () => {
  for (const json of [false, true]) {
    withAddon(`an estimate over 1M rows warns on the first stderr line${json ? ' and in JSON warnings' : ''}`, async () => {
      await inHome(async (dir, run) => {
        const r = await run(json ? ['seed', '--json'] : ['seed'], tinyDisk);
        expect(r.code).toBe(1);
        expect(r.errLines[0]).toBe(`engine shadow: warning: ${PGLITE_NO_CAP_WARNING}`);
        if (json) {
          const doc = JSON.parse(r.out);
          expect(doc.error.code).toBe('seed_disk_short');
          expect(doc.seed.warnings).toContain(PGLITE_NO_CAP_WARNING);
        }
        expect(existsSync(join(dir, 'store'))).toBe(false);
      }, () => view(primary, sql => (COUNT.test(sql) ? [{ n: 2_000_000 }] : undefined)));
    });
  }

  withAddon('a small PGLite brain gets no warning', async () => {
    await inHome(async (_dir, run) => {
      const r = await run(['seed', '--json']);
      expect(r.code).toBe(0);
      expect(r.err).not.toContain(PGLITE_NO_CAP_WARNING);
    });
  });
});

describe('disk check', () => {
  withAddon('a short disk refuses before anything is created, and names the shortfall first and the override second', async () => {
    await inHome(async (dir, run) => {
      const r = await run(['seed'], tinyDisk);
      expect(r.code).toBe(1);
      expect(r.err).toContain('seed_disk_short');
      expect(r.errLines.at(-1)).toMatch(/^Fix: /);
      expect(r.errLines.at(-1)).toContain('--skip-disk-check');
      for (const f of ['store', 'seed-progress.json', 'seed-incomplete.json', 'seed.json']) expect(existsSync(join(dir, f))).toBe(false);
      const j = await run(['seed', '--json'], tinyDisk);
      const doc = JSON.parse(j.out);
      expect(doc.ok).toBe(false);
      expect(doc.error.code).toBe('seed_disk_short');
      expect(typeof doc.error.suggestion).toBe('string');
    });
  });

  withAddon('--skip-disk-check seeds anyway and says the check was skipped', async () => {
    await inHome(async (dir, run) => {
      const r = await run(['seed', '--skip-disk-check'], { seed: { freeBytes: () => ({ ok: true as const, bytes: 4 * 1024 ** 3, usedAncestor: true }) } });
      // 4 GiB passes the 1 GiB floor between pieces; the admission check is what the flag skips (tinyDisk would trip the floor).
      expect(r.code).toBe(0);
      expect(r.err).toContain('warning: --skip-disk-check: the disk check was skipped on request');
      expect(readSeedRecord(dir)).not.toBeNull();
    });
  });

  withAddon('a disk that cannot be measured is unknown, never enough', async () => {
    await inHome(async (dir, run) => {
      const r = await run(['seed', '--json'], { seed: { freeBytes: () => ({ ok: false as const, cause: 'permission_denied' as const, code: 'EACCES' }) } });
      expect(r.code).toBe(1);
      expect(JSON.parse(r.out).error.code).toBe('seed_disk_unknown');
      expect(existsSync(join(dir, 'store'))).toBe(false);
    });
  });
});

describe('lifecycle lock', () => {
  withAddon('a held lock refuses seed, stop and start --yes with seed_busy and changes nothing', async () => {
    await inHome(async (dir, run) => {
      const plan = await run(['start', '--plan']);
      expect(plan.code).toBe(0);
      const hash = /plan_hash: ([0-9a-f]{16})/.exec(plan.out)![1]!;
      const lock = takeLifecycleLock(dir, 'seed');
      expect(lock.ok).toBe(true);
      try {
        for (const args of [['seed'], ['stop'], ['stop', '--delete'], ['start', '--yes', '--expect', hash]]) {
          const r = await run(args);
          expect({ args, code: r.code }).toEqual({ args, code: 1 });
          expect(r.err).toContain('seed_busy (held)');
          expect(r.err).toContain(`a seed (process ${process.pid}`);
          expect(r.errLines.at(-1)).toMatch(/^Fix: /);
        }
        const j = await run(['seed', '--json']);
        expect(JSON.parse(j.out).error.code).toBe('seed_busy');
        expect(existsSync(join(dir, 'store'))).toBe(false);
        expect(existsSync(join(dir, 'state.json'))).toBe(false);
      } finally {
        if (lock.ok) lock.release();
      }
      expect((await run(['seed'])).code).toBe(0);
    });
  });
});

describe('status and start on a partial seed', () => {
  const states = [
    ['partial', async (_dir: string, run: (a: string[], e?: Partial<EngineShadowDeps>) => Promise<Run>) => {
      expect((await run(['seed'], steppingBudget())).code).toBe(1);
    }],
    ['quarantined', async (dir: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'seed-incomplete.json'), JSON.stringify({ version: 1, seed_id: 'seed-q', started_at: '2026-11-28T00:00:00.000Z', quarantined: 'seed-progress.json.corrupt-1' }));
    }],
    ['orphaned', async (dir: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'seed-incomplete.json'), JSON.stringify({ version: 1, seed_id: 'seed-o', started_at: '2026-11-28T00:00:00.000Z' }));
    }],
    ['legacy_partial', async (dir: string) => { mkdirSync(join(dir, 'store'), { recursive: true }); }],
    ['damaged_final', async (dir: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(seedRecordPath(dir), '{ not json');
    }],
  ] as const;

  for (const [state, make] of states) {
    withAddon(`${state}: status shows it (human and JSON) and start --plan and start --yes refuse with seed_partial`, async () => {
      await inHome(async (dir, run) => {
        await make(dir, run);
        const human = await run(['status']);
        expect(human.code).toBe(0);
        expect(human.out).toContain(state === 'partial' ? '  seed: partial (' : `  seed: ${state.replace('_', ' ')} (`);
        expect(human.out).toContain(`next: gbrain engine shadow seed${state === 'damaged_final' ? ' --reseed' : ''}`);
        const json = await run(['status', '--json']);
        expect(JSON.parse(json.out).seed.partial.state).toBe(state);
        for (const args of [['start', '--plan'], ['start', '--yes', '--expect', '0123456789abcdef']]) {
          const r = await run(args);
          expect({ args, code: r.code }).toEqual({ args, code: 1 });
          expect(r.err).toContain(`seed_partial (${state})`);
          expect(r.errLines.at(-1)).toMatch(/^Fix: /);
          expect(existsSync(join(dir, 'state.json'))).toBe(false);
        }
      });
    });
  }

  withAddon('a never-seeded shadow reads as before: no partial view and start --plan previews', async () => {
    await inHome(async (_dir, run) => {
      const st = await run(['status', '--json']);
      expect(JSON.parse(st.out).seed.partial).toBeNull();
      expect((await run(['start', '--plan'])).code).toBe(0);
    });
  });
});

describe('import call size', () => {
  withAddon('without --batch-rows the CLI leaves the import call size to the piece seed; --batch-rows sets it exactly', async () => {
    // The piece seed's default calls (up to 10000 rows or 16 MiB) copy about twice as fast as 500-row calls on the
    // synthetic bench. Here the default is shrunk to one row so the fixture's two pages need two calls: a CLI that
    // still passed its old 500-row default would copy them in one.
    const callsFor = async (args: string[]): Promise<number> => inHome(async (_dir, run) => {
      let pageCalls = 0;
      const r = await run(['seed', ...args], {
        seed: { pieceOptions: { importCallRows: 1, faults: { afterImport: relation => { if (relation === 'pages') pageCalls++; } } } },
      });
      expect(r.code).toBe(0);
      return pageCalls;
    });
    expect(await callsFor([])).toBe(2);
    expect(await callsFor(['--batch-rows', '500'])).toBe(1);
  });
});

describe('stops', () => {
  withAddon('Ctrl-C stops at the next checkpoint: exit 130, seed_interrupted, and a plain rerun finishes', async () => {
    await inHome(async (dir, run) => {
      let fire: (() => void) | null = null;
      const exits: number[] = [];
      const r = await run(['seed'], {
        seed: {
          onSignal: h => { fire = h; return () => { fire = null; }; },
          exit: c => exits.push(c),
          // Ctrl-C right after the first import call commits: the stop must wait for it, then checkpoint.
          pieceOptions: { faults: { afterImport: () => { fire?.(); } } },
        },
      });
      expect(r.code).toBe(130);
      expect(r.err).toContain('stopping at the next checkpoint');
      expect(r.err).toContain('seed_interrupted');
      expect(r.errLines.at(-1)).toBe('Fix: Nothing is lost: run gbrain engine shadow seed again: it resumes from the last checkpoint.');
      expect(exits).toEqual([]);
      expect(readSeedRecord(dir)).toBeNull();
      const again = await run(['seed']);
      expect(again.code).toBe(0);
      expect(again.err).toContain('resuming a partial seed');
      expect(readSeedRecord(dir)!.relations.pages?.imported).toBe(2);
    });
  });

  withAddon('two budget stops in a row that copy nothing say so and name the budget, not "run again"', async () => {
    await inHome(async (_dir, run) => {
      // The budget clock stands still until the first progress write, then jumps past the budget: preflight passes, no row is copied.
      const stalled = (): Partial<EngineShadowDeps> => {
        let t = 0;
        let jumped = false;
        return { seed: { pieceOptions: { clock: () => (jumped ? (t += 31 * 60_000) : t), faults: { beforeWrite: () => { jumped = true; } } } } };
      };
      const first = await run(['seed'], stalled());
      expect(first.code).toBe(1);
      expect(first.err).toContain('seed_budget');
      expect(first.err).not.toContain('no_progress');
      const second = await run(['seed'], stalled());
      expect(second.code).toBe(1);
      expect(second.err).toContain('seed_budget (no_progress)');
      expect(second.err).toContain('this run and the one before copied no rows');
      expect(second.errLines.at(-1)).toContain('Raise the budget (--budget-minutes <n>)');
      expect(second.errLines.at(-1)).not.toContain('--restart');
    });
  });

  withAddon('a budget that ends inside the preflight check is named at once: no run with it can copy a row', async () => {
    await inHome(async (dir, run) => {
      const r = await run(['seed', '--json'], steppingBudget(31 * 60_000));
      expect(r.code).toBe(1);
      const doc = JSON.parse(r.out);
      expect(doc.error).toMatchObject({ code: 'seed_budget', reason: 'no_progress' });
      expect(doc.error.suggestion).toStartWith('The budget ended before the preflight check finished. Raise the budget');
      expect(existsSync(join(dir, 'store'))).toBe(true);
    });
  });
});

describe('the budget covers sizing', () => {
  withAddon('a budget used up while the brain is being sized stops before the next count, and says no run can copy a row', async () => {
    let counted = 0;
    await inHome(async (dir, run) => {
      const r = await run(['seed', '--json', '--budget-minutes', '0.001']);
      expect(r.code).toBe(1);
      const doc = JSON.parse(r.out);
      expect(doc.error).toMatchObject({ code: 'seed_budget', reason: 'no_progress' });
      expect(doc.error.suggestion).toStartWith('The budget ended before the brain was sized. Raise the budget');
      expect(counted).toBe(1);
      expect(existsSync(join(dir, 'store'))).toBe(false);
    }, () => view(primary, sql => {
      if (!/SELECT count\(\*\)::bigint AS n FROM/.test(sql)) return undefined;
      counted++;
      const until = performance.now() + 120; // the first count outlasts the 60 ms budget
      while (performance.now() < until) { /* a slow count */ }
      return undefined;
    }));
  });
});

describe('the printed cleanup command', () => {
  withAddon('quotes a retired path that holds a space, so it names one directory', async () => {
    const spaced = mkdtempSync(join(tmpdir(), 'gbrain spaced home '));
    dirs.push(spaced);
    await withEnv({ TMPDIR: spaced }, () => inHome(async (_dir, run) => {
      expect((await run(['seed'])).code).toBe(0);
      const r = await run(['seed', '--reseed', '--yes']);
      expect(r.code).toBe(0);
      const line = r.errLines.find(l => l.includes('To free that space later:'))!;
      const cmd = line.slice(line.indexOf('To free that space later: ') + 'To free that space later: '.length);
      expect(cmd).toMatch(/^rm -r '.*gbrain spaced home .*\/retired\/[^']+'$/);
    }));
  });
});

describe('--restart', () => {
  /** The primary as a login row-level security limits on `owner_only_marks` sees it: the denied check answers true. */
  const marksDenied = (): BrainEngine => Object.create(view(primary), {
    executeRaw: { value: async (sql: string, params?: unknown[]) => {
      if (/to_regprocedure\('public\.gbrain_owner_only_marks_denied/.test(sql)) return [{ present: 'true' }];
      if (/gbrain_owner_only_marks_denied\('r'\)/.test(sql)) return [{ denied: 'true' }];
      return primary.executeRaw(sql, params as never);
    } },
  }) as BrainEngine;

  async function stoppedPartial(run: (args: string[], extra?: Partial<EngineShadowDeps>) => Promise<Run>): Promise<void> {
    let fire: (() => void) | null = null;
    const r = await run(['seed'], { seed: { onSignal: h => { fire = h; return () => { fire = null; }; }, exit: () => undefined, pieceOptions: { faults: { afterImport: () => { fire?.(); } } } } });
    expect(r.code).toBe(130);
  }

  withAddon('a login that cannot read every owner-only mark is refused before the partial store is deleted', async () => {
    let denied = false;
    await inHome(async (dir, run) => {
      await stoppedPartial(run);
      expect(existsSync(join(dir, 'store'))).toBe(true);
      expect(existsSync(join(dir, 'seed-progress.json'))).toBe(true);
      denied = true;
      const r = await run(['seed', '--restart']);
      expect(r.code).toBe(1);
      expect(r.err).toContain('seed_marks_unreadable');
      // Nothing was deleted: the store and its progress are still there for a login that reads every mark.
      expect(existsSync(join(dir, 'store'))).toBe(true);
      expect(existsSync(join(dir, 'seed-progress.json'))).toBe(true);
      expect(r.err).not.toContain('--restart deleted the partial');
      denied = false;
      const again = await run(['seed', '--restart']);
      expect(again.code).toBe(0);
    }, () => (denied ? marksDenied() : view(primary)));
  });
});

describe('--restart when the marks transaction fails after the store was renamed away', () => {
  /**
   * The primary whose transaction commits its work, then loses the connection when that work renamed the store away
   * (the sizing reads use transactions too; they are left alone).
   */
  const commitLost = (storePath: string): BrainEngine => Object.create(view(primary), {
    transaction: { value: async (fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) => {
      const had = existsSync(storePath);
      const result = await primary.transaction(fn, opts as never);
      if (!had || existsSync(storePath)) return result;
      throw Object.assign(new Error('connection terminated'), { code: 'CONNECTION_CLOSED' });
    } },
  }) as BrainEngine;

  withAddon('--json reports the removal as the effect and the plain seed as the next step, not another --restart', async () => {
    let storePath: string | null = null;
    await inHome(async (dir, run) => {
      let fire: (() => void) | null = null;
      const first = await run(['seed'], { seed: { onSignal: h => { fire = h; return () => { fire = null; }; }, exit: () => undefined, pieceOptions: { faults: { afterImport: () => { fire?.(); } } } } });
      expect(first.code).toBe(130);
      expect(existsSync(join(dir, 'store'))).toBe(true);
      storePath = join(dir, 'store');
      const r = await run(['seed', '--restart', '--json']);
      expect(r.code).toBe(1);
      // The partial store and its progress are really gone.
      expect(existsSync(join(dir, 'store'))).toBe(false);
      expect(existsSync(join(dir, 'seed-progress.json'))).toBe(false);
      expect(readdirSync(dir).filter(f => f.includes('.deleting-'))).toEqual([]);
      const doc = JSON.parse(r.out) as { ok: boolean; error: { code: string; suggestion: string }; seed: { fix: string; detail?: unknown; effects: { confirmed: string[]; unknown: string[] } } };
      expect(doc.ok).toBe(false);
      expect(doc.error.code).toBe('seed_refused');
      const effects = doc.seed.effects.confirmed.join('\n');
      expect(effects).not.toContain('nothing was changed');
      expect(effects).toContain('partial Rust store');
      expect(effects).toContain('removed');
      for (const next of [doc.error.suggestion, doc.seed.fix]) {
        expect(next).toContain('gbrain engine shadow seed');
        expect(next).not.toContain('--restart');
      }
      storePath = null;
      const again = await run(['seed']);
      expect(again.code).toBe(0);
    }, () => (storePath ? commitLost(storePath) : view(primary)));
  });
});

describe('--restart while marks access changes', () => {
  /** The primary with the marks check answering denied once `denied()` is true, for the top-level read and for transactions. */
  const flipping = (denied: () => boolean): BrainEngine => {
    const answer = (sql: string): unknown[] | undefined => {
      if (!denied()) return undefined;
      if (/to_regprocedure\('public\.gbrain_owner_only_marks_denied/.test(sql)) return [{ present: 'true' }];
      if (/gbrain_owner_only_marks_denied\('r'\)/.test(sql)) return [{ denied: 'true' }];
      return undefined;
    };
    return Object.create(view(primary, answer), {
      executeRaw: { value: async (sql: string, params?: unknown[]) => answer(sql) ?? primary.executeRaw(sql, params as never) },
    }) as BrainEngine;
  };

  withAddon('a policy that tightens while restart opens the old store keeps the store and progress and stops with seed_marks_unreadable', async () => {
    let denied = false;
    let armed = false;
    let opens = 0;
    await inHome(async (dir, run) => {
      let fire: (() => void) | null = null;
      const first = await run(['seed'], { seed: { onSignal: h => { fire = h; return () => { fire = null; }; }, exit: () => undefined, pieceOptions: { faults: { afterImport: () => { fire?.(); } } } } });
      expect(first.code).toBe(130);
      expect(existsSync(join(dir, 'store'))).toBe(true);
      expect(existsSync(join(dir, 'seed-progress.json'))).toBe(true);
      // The marks check of --restart has passed (not denied yet) when the store open is reached; the administrator
      // tightens the policy while that open is in progress, and only then does the open return.
      armed = true;
      const gated = { openStore: async (a: object, path: string) => {
        if (armed && path === join(dir, 'store') && ++opens === 1) denied = true;
        return openRustStore(a as never, path) as never;
      } } as Partial<EngineShadowDeps>;
      const r = await run(['seed', '--restart'], gated);
      expect(r.code).toBe(1);
      expect(r.err).toContain('seed_marks_unreadable');
      expect(r.err).not.toContain('--restart deleted the partial');
      expect(existsSync(join(dir, 'store'))).toBe(true);
      expect(existsSync(join(dir, 'seed-progress.json'))).toBe(true);
      expect(readdirSync(dir).filter(f => f.includes('.deleting-'))).toEqual([]);
      armed = false;
      denied = false;
      const again = await run(['seed', '--restart']);
      expect(again.code).toBe(0);
    }, () => flipping(() => denied));
  });
});

describe('clearPartialStore when the marks guard fails after the rename', () => {
  /** A shadow directory with a partial store and its progress, and a fake store handle that records its close. */
  function partial(): { dir: string; closed: () => boolean; open: () => Promise<{ close(): Promise<void> }> } {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-seed-clear-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'store'));
    writeFileSync(join(dir, 'store', 'data'), 'hours of copied rows');
    writeFileSync(join(dir, 'seed-progress.json'), '{}');
    let closed = false;
    return { dir, closed: () => closed, open: async () => ({ close: async () => { closed = true; } }) };
  }

  test('a guard that fails after it renamed the store finishes the deletion, closes the store and says nothing is left to resume', async () => {
    const { dir, closed, open } = partial();
    const lines: string[] = [];
    const commitLost = async (commit: () => void): Promise<void> => { commit(); throw Object.assign(new Error('connection terminated'), { code: 'CONNECTION_CLOSED' }); };
    expect(await clearPartialStore(dir, {}, open, l => lines.push(l), commitLost)).toBe('removed_then_failed');
    expect(closed()).toBe(true);
    expect(readdirSync(dir).filter(f => f.includes('.deleting-'))).toEqual([]); // no stranded store
    expect(existsSync(join(dir, 'store'))).toBe(false);
    expect(existsSync(join(dir, 'seed-progress.json'))).toBe(false);
    const text = lines.join('\n');
    expect(text).toContain('CONNECTION_CLOSED');
    expect(text).toContain('nothing is left to resume');
    expect(text).toContain('starts from the beginning');
    expect(text).not.toMatch(/resumes from the last checkpoint/);
  });

  test('a guard that refuses before it renames keeps the store and progress, and the refusal comes through', async () => {
    const { dir, closed, open } = partial();
    const refusing = async (): Promise<void> => { throw new Error('refused'); };
    await expect(clearPartialStore(dir, {}, open, () => undefined, refusing)).rejects.toThrow('refused');
    expect(closed()).toBe(true);
    expect(existsSync(join(dir, 'store', 'data'))).toBe(true);
    expect(existsSync(join(dir, 'seed-progress.json'))).toBe(true);
  });
});

describe('--json refusals', () => {
  const asJson = (r: Run) => {
    const doc = JSON.parse(r.out) as { ok: boolean; error: { code: string; reason: string; message: string; suggestion: string }; seed: { effects: { confirmed: string[] } } };
    expect(doc.ok).toBe(false);
    expect(doc.error.code).toBe('seed_refused');
    expect(doc.error.suggestion.length).toBeGreaterThan(10);
    return doc;
  };

  withAddon('an already-seeded brain, shadow mode on, and an unopenable brain each print one envelope with their reason', async () => {
    await inHome(async (dir, run) => {
      // Shadow mode on, before anything is seeded.
      writeShadowState(dir, { version: SHADOW_STATE_VERSION, enabled: true, started_at: 'x', sample_rate: 0.1, queue_bound: 1, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' });
      const on = await run(['seed', '--json']);
      expect(on.code).toBe(1);
      expect(asJson(on).error.reason).toBe('shadow_running');
      writeShadowState(dir, { version: SHADOW_STATE_VERSION, enabled: false, started_at: 'x', sample_rate: 0.1, queue_bound: 1, plan_hash: 'h', brain: 'b', primary_engine: 'pglite' });

      const unopenable = await run(['seed', '--json'], { openPrimary: async () => { throw Object.assign(new Error('SENTINEL-open'), { code: 'pglite_busy' }); } });
      expect(unopenable.code).toBe(1);
      expect(asJson(unopenable).error.reason).toBe('brain_unavailable');
      expect(unopenable.out).not.toContain('SENTINEL-open');

      const noReseed = await run(['seed', '--reseed', '--yes', '--json']);
      expect(noReseed.code).toBe(1);
      expect(asJson(noReseed).error.reason).toBe('nothing_to_reseed');

      expect((await run(['seed'])).code).toBe(0);
      const again = await run(['seed', '--json']);
      expect(again.code).toBe(1);
      const doc = asJson(again);
      expect(doc.error.reason).toBe('already_seeded');
      expect(doc.error.suggestion).toContain('--reseed');
      expect(doc.seed.effects.confirmed).toContain('nothing was changed');
      const restart = await run(['seed', '--restart', '--json']);
      expect(restart.code).toBe(1);
      expect(asJson(restart).error.reason).toBe('restart_finished');
    });
  });
});

describe('redaction', () => {
  withAddon('a store error keeps its raw text in the 0600 trace file only', async () => {
    await inHome(async (dir, run) => {
      const failing = { openStore: async (a: object, path: string) => {
        if (path === join(dir, 'store')) throw Object.assign(new Error(`disk said ${SENTINEL} at key ${SENTINEL}`), { code: 'store_io' });
        return openRustStore(a as never, path) as never;
      } } as Partial<EngineShadowDeps>;
      for (const args of [['seed'], ['seed', '--json']]) {
        const r = await run(args, failing);
        expect(r.code).toBe(1);
        expect(r.out + r.err).not.toContain(SENTINEL);
        expect(r.err).toContain('seed_checkpoint_failed');
        expect(r.err).toContain('(store_io)');
      }
      const trace = join(dir, 'seed-error-traces.jsonl');
      expect(readFileSync(trace, 'utf8')).toContain(SENTINEL);
      expect(statSync(trace).mode & 0o777).toBe(0o600);
    });
  });

  withAddon('a driver error during a piece read never shows its text', async () => {
    const boom = () => Object.assign(new Error(`row value ${SENTINEL}`), { code: 'XX000' });
    await inHome(async (dir, run) => {
      for (const args of [['seed'], ['seed', '--json']]) {
        const r = await run(args);
        expect(r.code).not.toBe(0);
        expect(r.out + r.err).not.toContain(SENTINEL);
      }
      if (existsSync(join(dir, 'seed-error-traces.jsonl'))) expect(statSync(join(dir, 'seed-error-traces.jsonl')).mode & 0o777).toBe(0o600);
    }, () => view(primary, sql => (/FROM "?pages"?/.test(sql) && /ORDER BY/i.test(sql) ? boom() : undefined)));
  });
});

describe('--restart reports each removal from its real result', () => {
  const asideNames = (dir: string) => readdirSync(dir).filter(f => f.includes('.deleting-'));
  /** A progress path that unlink cannot remove: a directory with a file in it. */
  const stuckProgress = (dir: string) => {
    rmSync(join(dir, 'seed-progress.json'), { force: true });
    mkdirSync(join(dir, 'seed-progress.json'));
    writeFileSync(join(dir, 'seed-progress.json', 'keep'), 'x');
  };
  async function stopped(run: (args: string[], extra?: Partial<EngineShadowDeps>) => Promise<Run>): Promise<void> {
    let fire: (() => void) | null = null;
    const r = await run(['seed'], { seed: { onSignal: h => { fire = h; return () => { fire = null; }; }, exit: () => undefined, pieceOptions: { faults: { afterImport: () => { fire?.(); } } } } });
    expect(r.code).toBe(130);
  }
  const commitLost = (storePath: string): BrainEngine => Object.create(view(primary), {
    transaction: { value: async (fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) => {
      const had = existsSync(storePath);
      const result = await primary.transaction(fn, opts as never);
      if (!had || existsSync(storePath)) return result;
      throw Object.assign(new Error('connection terminated'), { code: 'CONNECTION_CLOSED' });
    } },
  }) as BrainEngine;

  function partial(): { dir: string; open: () => Promise<{ close(): Promise<void> }> } {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-seed-clear-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'store'));
    writeFileSync(join(dir, 'store', 'data'), 'hours of copied rows');
    writeFileSync(join(dir, 'seed-progress.json'), '{}');
    return { dir, open: async () => ({ close: async () => undefined }) };
  }
  const commitThenLose = async (commit: () => void): Promise<void> => { commit(); throw Object.assign(new Error('connection terminated'), { code: 'CONNECTION_CLOSED' }); };

  test('a progress file that cannot be deleted is not reported as removed', async () => {
    const { dir, open } = partial();
    stuckProgress(dir);
    const lines: string[] = [];
    const report: ClearReport = { store: 'kept', progress: 'kept', left: [] };
    expect(await clearPartialStore(dir, {}, open, l => lines.push(l), commitThenLose, undefined, report)).toBe('removed_then_failed');
    const text = lines.join('\n');
    expect(report.store).toBe('removed');
    // Whatever the progress path holds now, the report and the text agree with the disk.
    if (existsSync(join(dir, 'seed-progress.json'))) {
      expect(report.progress).not.toBe('removed');
      expect(text).not.toMatch(/and its progress/);
    }
    expect(report.left.length).toBeGreaterThan(0);
    for (const kept of report.left) { expect(existsSync(kept)).toBe(true); expect(text).toContain(kept); }
    expect(text).toMatch(/could not delete/);
  });

  test('a marks check that fails after the rename puts the store and its progress back and refuses', async () => {
    const { dir, open } = partial();
    const denied = new SeedStop('seed_marks_unreadable', 'denied', 'fix', {}, 'owner_only_marks_unreadable');
    const verify = async (): Promise<void> => { throw denied; };
    await expect(clearPartialStore(dir, {}, open, () => undefined, async commit => commit(), verify)).rejects.toBe(denied);
    expect(readFileSync(join(dir, 'store', 'data'), 'utf8')).toBe('hours of copied rows');
    expect(readFileSync(join(dir, 'seed-progress.json'), 'utf8')).toBe('{}');
    expect(asideNames(dir)).toEqual([]);
  });

  test('a marks check that cannot tell also puts everything back', async () => {
    const { dir, open } = partial();
    const boom = Object.assign(new Error('connection terminated'), { code: 'CONNECTION_CLOSED' });
    await expect(clearPartialStore(dir, {}, open, () => undefined, async commit => commit(), async () => { throw boom; })).rejects.toBe(boom);
    expect(existsSync(join(dir, 'store', 'data'))).toBe(true);
    expect(existsSync(join(dir, 'seed-progress.json'))).toBe(true);
    expect(asideNames(dir)).toEqual([]);
  });

  test('a marks check that passes after the rename deletes the old generation', async () => {
    const { dir, open } = partial();
    const report: ClearReport = { store: 'kept', progress: 'kept', left: [] };
    expect(await clearPartialStore(dir, {}, open, () => undefined, async commit => commit(), async () => undefined, report)).toBe('cleared');
    expect(existsSync(join(dir, 'store'))).toBe(false);
    expect(existsSync(join(dir, 'seed-progress.json'))).toBe(false);
    expect(asideNames(dir)).toEqual([]);
    expect(report).toEqual({ store: 'removed', progress: 'removed', left: [] });
  });

  test('a store that cannot be put back is reported where it is, not deleted', async () => {
    const { dir, open } = partial();
    const lines: string[] = [];
    const report: ClearReport = { store: 'kept', progress: 'kept', left: [] };
    // Something takes the store's old place while the check runs, so the rename back would overwrite it.
    const verify = async (): Promise<void> => { mkdirSync(join(dir, 'store')); throw new Error('denied'); };
    expect(await clearPartialStore(dir, {}, open, l => lines.push(l), async commit => commit(), verify, report)).toBe('stranded');
    expect(report.left.length).toBeGreaterThan(0);
    for (const kept of report.left) expect(readdirSync(dir)).toContain(kept.slice(dir.length + 1));
    expect(lines.join('\n')).toContain(report.left[0]!);
  });

  test('restartOutcome names a progress file that is still in the way, and the command that works after it is deleted', () => {
    const path = '/home/x/.gbrain/shadow/b/seed-progress.json';
    const stuck = restartOutcome({ store: 'removed', progress: 'kept', left: [] }, path);
    expect(stuck.confirmed).toEqual(['the partial Rust store was removed']);
    expect(stuck.unknown.join(' ')).toContain(path);
    expect(stuck.fix).toContain(`Delete ${path}`);
    expect(stuck.fix).toContain('gbrain engine shadow seed');
    const clean = restartOutcome({ store: 'removed', progress: 'removed', left: [] }, path);
    expect(clean.confirmed).toEqual(['the partial Rust store was removed', 'the seed progress file was removed']);
    expect(clean.unknown).toEqual([]);
    expect(clean.fix).toBe('Run gbrain engine shadow seed to start the seed again from the beginning.');
  });

  withAddon('--json after a lost connection: a progress path that stays blocked is named, and the plain seed still works', async () => {
    let storePath: string | null = null;
    await inHome(async (dir, run) => {
      await stopped(run);
      stuckProgress(dir);
      storePath = join(dir, 'store');
      const r = await run(['seed', '--restart', '--json']);
      expect(r.code).toBe(1);
      const doc = JSON.parse(r.out) as { error: { reason: string; suggestion: string }; seed: { fix: string; effects: { confirmed: string[]; unknown: string[] } } };
      expect(doc.error.reason).toBe('restart_refused');
      const { confirmed, unknown } = doc.seed.effects;
      if (existsSync(join(dir, 'seed-progress.json'))) expect(confirmed.join('\n')).not.toContain('progress file was removed');
      expect(unknown.join('\n')).toMatch(/could not be deleted/);
      expect(existsSync(join(dir, 'store'))).toBe(false);
      storePath = null;
      const again = await run(['seed']);
      expect(again.err).not.toContain('seed_progress');
      expect(again.code).toBe(0);
    }, () => (storePath ? commitLost(storePath) : view(primary)));
  });

  withAddon('--restart with no store and a progress file that cannot be removed refuses and names the file', async () => {
    await inHome(async (dir, run) => {
      mkdirSync(dir, { recursive: true });
      stuckProgress(dir);
      const r = await run(['seed', '--restart', '--json']);
      expect(r.code).toBe(1);
      const doc = JSON.parse(r.out) as { error: { reason: string }; seed: { fix: string; effects: { confirmed: string[]; unknown: string[] } } };
      expect(doc.error.reason).toBe('restart_refused');
      expect(doc.seed.effects.confirmed.join('\n')).not.toContain('removed');
      expect(doc.seed.effects.unknown.join('\n')).toContain(join(dir, 'seed-progress.json'));
      expect(doc.seed.fix).toContain(join(dir, 'seed-progress.json'));
      expect(doc.seed.fix).toContain('--restart');
      expect(existsSync(join(dir, 'store'))).toBe(false);
    });
  });
});

describe('--restart when marks access is revoked between the check and the rename', () => {
  const flipping = (denied: () => boolean): BrainEngine => {
    const answer = (sql: string): unknown[] | undefined => {
      if (!denied()) return undefined;
      if (/to_regprocedure\('public\.gbrain_owner_only_marks_denied/.test(sql)) return [{ present: 'true' }];
      if (/gbrain_owner_only_marks_denied\('r'\)/.test(sql)) return [{ denied: 'true' }];
      return undefined;
    };
    return Object.create(view(primary, answer), {
      executeRaw: { value: async (sql: string, params?: unknown[]) => answer(sql) ?? primary.executeRaw(sql, params as never) },
    }) as BrainEngine;
  };

  withAddon('the partial store and progress come back untouched and the refusal is seed_marks_unreadable', async () => {
    let denied = false;
    await inHome(async (dir, run) => {
      let fire: (() => void) | null = null;
      const first = await run(['seed'], { seed: { onSignal: h => { fire = h; return () => { fire = null; }; }, exit: () => undefined, pieceOptions: { faults: { afterImport: () => { fire?.(); } } } } });
      expect(first.code).toBe(130);
      const progress = readFileSync(join(dir, 'seed-progress.json'), 'utf8');
      // The login passes the check inside the transaction; the revoke commits before the rename. (engine-shadow.ts types its seed deps
      // without this seam, and spreads them as they are.)
      const r = await run(['seed', '--restart'], { seed: { restartFaults: { afterMarksCheck: () => { denied = true; } } } as unknown as EngineShadowDeps['seed'] });
      expect(r.code).toBe(1);
      expect(r.err).toContain('seed_marks_unreadable');
      expect(r.err).not.toContain('--restart deleted the partial');
      expect(existsSync(join(dir, 'store'))).toBe(true);
      expect(readFileSync(join(dir, 'seed-progress.json'), 'utf8')).toBe(progress);
      expect(readdirSync(dir).filter(f => f.includes('.deleting-'))).toEqual([]);
      denied = false;
      const again = await run(['seed', '--restart']);
      expect(again.code).toBe(0);
    }, () => flipping(() => denied));
  });
});
