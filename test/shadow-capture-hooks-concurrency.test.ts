/**
 * Concurrency, deadlock-retry, and manifest-ownership tests for src/shadow/capture-hooks.ts (#11827).
 *
 * 1. Protects: parent-first relation lock order (sources -> pages -> children), PG14+ CREATE OR REPLACE TRIGGER
 *    (avoiding ACCESS EXCLUSIVE locks during install/repair), bounded 40P01 deadlock retry, and per-attempt manifest
 *    ownership tokens across installCaptureHooks, removeCaptureHooks, and ensureCaptureHooks.
 * 2. Regressions caught (all verified red-first before the fix):
 *    - #11827: unordered DROP TRIGGER / alphabetical CREATE TRIGGER locking pages before sources (40P01).
 *    - GBRA-1579 Pass-2 specialist-batched#1 (:378): installCaptureHooks finally restoring prior='installed' after a
 *      superseding removeCaptureHooks, or deleting a superseding install's live manifest.
 *    - GBRA-1579 Pass-2 red-team#1 (:390): removeCaptureHooks retrying 40P01 outside HOOKS_LOCK without re-checking
 *      manifest ownership, dropping a concurrent fresh install and deleting its manifest.
 *    - GBRA-1579 Pass-2 red-team#2 (:380, :404): post-commit writeManifest / rmSync running outside HOOKS_LOCK without
 *      attempt ownership checks, clobbering superseding manifest transitions.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import {
  CAPTURE_FUNCTION,
  CAPTURE_TRIGGERS,
  captureManifestPath,
  ensureCaptureHooks,
  installCaptureHooks,
  readCaptureManifest,
  removeCaptureHooks,
} from '../src/shadow/capture-hooks.ts';

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'gbrain-capture-hooks-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** In-memory serialized fake Postgres engine modeling HOOKS_LOCK, atomic tx rollback, triggers, and tables. */
function makeFakePg(opts: {
  serverVersion?: string;
  relations?: string[];
  onSql?: (sql: string, txId: number) => void | Promise<void>;
  beforeCommit?: (txId: number, kind: 'install' | 'remove' | 'other') => void | Promise<void>;
  afterCommit?: (txId: number, kind: 'install' | 'remove' | 'other') => void | Promise<void>;
  shouldDeadlock?: (txId: number, sql: string) => boolean;
} = {}) {
  const serverVersion = opts.serverVersion ?? '160004';
  const relations = opts.relations ?? ['fact_purges', 'fact_withdrawals', 'links', 'page_projection_jobs', 'pages', 'sources'];
  let triggers = new Map<string, Set<string>>();
  let hasTables = false;
  let hasFunction = false;
  let marked = false;
  let txSeq = 0;
  let lockChain: Promise<void> = Promise.resolve();
  const executedSql: string[] = [];

  const cloneTriggers = (src: Map<string, Set<string>>): Map<string, Set<string>> =>
    new Map([...src.entries()].map(([k, v]) => [k, new Set(v)]));

  const handleRead = (sql: string, state: { triggers: Map<string, Set<string>>; hasTables: boolean; hasFunction: boolean; marked: boolean }): unknown[] => {
    if (sql.includes("server_version_num")) return [{ v: serverVersion }];
    if (sql.includes('current_schema() AS s')) return [{ s: 'public' }];
    if (sql.includes('obj_description(')) return [];
    if (sql.includes('NOT IN (')) return [{ n: 0 }];
    if (sql.includes('SELECT r AS name FROM unnest')) return [...relations].sort().map((name) => ({ name }));
    if (sql.includes('SELECT count(*)::int AS n FROM unnest')) return [{ n: state.hasTables ? 4 : 0 }];
    if (sql.includes('FROM pg_roles WHERE rolname')) return [];
    if (sql.includes('string_agg(r,')) return [{ open: null }];
    if (sql.includes('GROUP BY 1')) {
      return [...state.triggers.entries()].map(([name, set]) => ({ name, n: set.size }));
    }
    if (sql.includes('AS ok')) return [{ ok: state.marked && state.hasTables }];
    if (sql.includes('SELECT c.relname::text AS rel, t.tgname::text AS name')) {
      // Return pages BEFORE sources intentionally to test deterministic sorting.
      const out: Array<{ rel: string; name: string }> = [];
      const order = ['pages', 'links', 'page_projection_jobs', 'fact_withdrawals', 'fact_purges', 'sources'];
      for (const rel of order) {
        const set = state.triggers.get(rel);
        if (!set) continue;
        for (const name of [...set].reverse()) out.push({ rel, name });
      }
      return out;
    }
    if (sql.includes('SELECT p.oid FROM pg_proc')) return state.hasFunction ? [{ oid: 1 }] : [];
    return [];
  };

  const engine = {
    async executeRaw(sql: string) {
      executedSql.push(sql);
      return handleRead(sql, { triggers, hasTables, hasFunction, marked });
    },
    async transaction<T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
      const txId = ++txSeq;
      let releaseLock: (() => void) | undefined;
      const acquireLock = async (): Promise<void> => {
        if (releaseLock) return;
        const prev = lockChain;
        let done!: () => void;
        lockChain = new Promise<void>((r) => { done = r; });
        await prev;
        releaseLock = done;
      };
      let draft = {
        triggers: cloneTriggers(triggers),
        hasTables,
        hasFunction,
        marked,
      };
      let kind: 'install' | 'remove' | 'other' = 'other';
      const tx = {
        async executeRaw(sql: string) {
          executedSql.push(sql);
          if (sql.includes('pg_advisory_xact_lock')) {
            await acquireLock();
            draft = { triggers: cloneTriggers(triggers), hasTables, hasFunction, marked };
          }
          if (opts.shouldDeadlock?.(txId, sql)) {
            throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
          }
          await opts.onSql?.(sql, txId);
          if (sql.includes('CREATE UNLOGGED TABLE')) { draft.hasTables = true; return []; }
          if (sql.includes('CREATE OR REPLACE FUNCTION')) { draft.hasFunction = true; kind = 'install'; return []; }
          const createMatch = sql.match(/^CREATE(?: OR REPLACE)? TRIGGER (\w+) AFTER .+ ON "([^"]+)"/);
          if (createMatch) {
            kind = 'install';
            const [, trg, rel] = createMatch;
            if (!draft.triggers.has(rel!)) draft.triggers.set(rel!, new Set());
            draft.triggers.get(rel!)!.add(trg!);
            return [];
          }
          const dropMatch = sql.match(/^DROP TRIGGER (?:IF EXISTS )?"?(\w+)"? ON (?:"[^"]+"\.)?"([^"]+)"/);
          if (dropMatch) {
            if (kind === 'other') kind = 'remove';
            const [, trg, rel] = dropMatch;
            draft.triggers.get(rel!)?.delete(trg!);
            if (draft.triggers.get(rel!)?.size === 0) draft.triggers.delete(rel!);
            return [];
          }
          if (sql.startsWith('DROP FUNCTION')) { draft.hasFunction = false; kind = 'remove'; return []; }
          if (sql.startsWith('DROP TABLE') || sql.startsWith('DROP SEQUENCE')) { draft.hasTables = false; draft.marked = false; kind = 'remove'; return []; }
          if (sql.includes("VALUES ('', 'M', '')")) { draft.marked = true; return []; }
          return handleRead(sql, draft);
        },
      } as unknown as BrainEngine;

      let result: T;
      try {
        result = await fn(tx);
        await opts.beforeCommit?.(txId, kind);
        triggers = draft.triggers;
        hasTables = draft.hasTables;
        hasFunction = draft.hasFunction;
        marked = draft.marked;
      } finally {
        releaseLock?.();
      }
      await opts.afterCommit?.(txId, kind);
      return result;
    },
  } as unknown as BrainEngine;

  return {
    engine,
    executedSql,
    triggerCount: () => [...triggers.values()].reduce((acc, s) => acc + s.size, 0),
    hasTables: () => hasTables,
    hasFunction: () => hasFunction,
    disableTrigger: (rel: string, trg: string) => { triggers.get(rel)?.delete(trg); },
  };
}

describe('#11827 capture-hooks lock ordering, deadlock retry, and concurrency safety', () => {
  test('removeCaptureHooks retries 40P01 up to 4 attempts, sorts DROP TRIGGER sources-before-pages, rethrows 55P03 immediately, and preserves manifest failure semantics', async () => {
    const dir = tmp();
    const dropped: string[] = [];
    let attempts = 0;
    const makeTx = () => ({
      executeRaw: async (sql: string) => {
        if (sql.includes('pg_trigger')) {
          return [
            { rel: 'pages', name: CAPTURE_TRIGGERS.upd },
            { rel: 'sources', name: CAPTURE_TRIGGERS.upd },
            { rel: 'sources', name: CAPTURE_TRIGGERS.del },
          ];
        }
        if (sql.includes('current_schema() AS s')) return [{ s: 'public' }];
        if (sql.startsWith('DROP TRIGGER')) { dropped.push(sql); return []; }
        return [];
      },
    });
    const recovering = {
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        attempts++;
        if (attempts < 2) throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
        return fn(makeTx());
      },
    } as unknown as BrainEngine;
    expect(await removeCaptureHooks(recovering, dir)).toBe(3);
    expect(attempts).toBe(2);
    expect(dropped[0]).toContain('"sources"');
    expect(dropped[0]).toContain(CAPTURE_TRIGGERS.del);
    expect(dropped[1]).toContain('"sources"');
    expect(dropped[1]).toContain(CAPTURE_TRIGGERS.upd);
    expect(dropped[2]).toContain('"pages"');
    expect(existsSync(captureManifestPath(dir))).toBe(false);

    // Exhausted 40P01 on empty dir cleans up its own transient removing manifest.
    let exhaustedAttempts = 0;
    const alwaysDeadlock = {
      transaction: async () => {
        exhaustedAttempts++;
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
      },
    } as unknown as BrainEngine;
    await expect(removeCaptureHooks(alwaysDeadlock, dir)).rejects.toThrow('deadlock detected');
    expect(exhaustedAttempts).toBe(4);
    expect(existsSync(captureManifestPath(dir))).toBe(false);

    // 55P03 lock timeout rethrows immediately without retry; when a prior installed manifest existed,
    // manifest stays 'removing' so ensureCaptureHooks never repairs a half-stopped shadow.
    writeFileSync(captureManifestPath(dir), `${JSON.stringify({ version: 1, state: 'installed', at: new Date().toISOString(), relations: ['pages'] })}\n`);
    let lockTimeoutAttempts = 0;
    const lockTimeout = {
      transaction: async () => {
        lockTimeoutAttempts++;
        throw Object.assign(new Error('lock timeout'), { code: '55P03' });
      },
    } as unknown as BrainEngine;
    await expect(removeCaptureHooks(lockTimeout, dir)).rejects.toThrow('lock timeout');
    expect(lockTimeoutAttempts).toBe(1);
    expect(readCaptureManifest(dir)?.state).toBe('removing');
  });

  test('installCaptureHooks locks page_projection_jobs before sources before pages and uses CREATE OR REPLACE TRIGGER on PG14+ (DROP+CREATE on PG13)', async () => {
    const d16 = tmp();
    const pg16 = makeFakePg({ serverVersion: '160004' });
    const rels16 = await installCaptureHooks(pg16.engine, d16);
    expect(rels16.indexOf('page_projection_jobs')).toBeLessThan(rels16.indexOf('sources'));
    expect(rels16.indexOf('sources')).toBeLessThan(rels16.indexOf('pages'));
    expect(rels16.indexOf('pages')).toBeLessThan(rels16.indexOf('links'));
    const ddl16 = pg16.executedSql.filter((s) => s.startsWith('CREATE') && s.includes('TRIGGER'));
    expect(ddl16.length).toBeGreaterThan(0);
    expect(ddl16.every((s) => s.startsWith('CREATE OR REPLACE TRIGGER'))).toBe(true);
    expect(pg16.executedSql.some((s) => s.startsWith('DROP TRIGGER'))).toBe(false);
    const firstSourcesIdx = ddl16.findIndex((s) => s.includes('ON "sources"'));
    const firstPagesIdx = ddl16.findIndex((s) => s.includes('ON "pages"'));
    expect(firstSourcesIdx).toBeGreaterThanOrEqual(0);
    expect(firstSourcesIdx).toBeLessThan(firstPagesIdx);

    const d13 = tmp();
    const pg13 = makeFakePg({ serverVersion: '130015' });
    await installCaptureHooks(pg13.engine, d13);
    expect(pg13.executedSql.some((s) => s.startsWith('DROP TRIGGER IF EXISTS'))).toBe(true);
    expect(pg13.executedSql.some((s) => s.startsWith('CREATE TRIGGER '))).toBe(true);
    expect(pg13.executedSql.some((s) => s.startsWith('CREATE OR REPLACE TRIGGER'))).toBe(false);
  });

  test('Round-2 specialist-batched#1 (:378): superseded installCaptureHooks finally preserves superseding remove and install manifests', async () => {
    // Case 1: prior='installed', superseded under HOOKS_LOCK by removeCaptureHooks -> manifest stays null (not resurrected).
    const d1 = tmp();
    const pg1 = makeFakePg();
    await installCaptureHooks(pg1.engine, d1);
    expect(readCaptureManifest(d1)?.state).toBe('installed');

    let removedUnderLock = false;
    const pg1Race = makeFakePg({
      onSql: async (sql) => {
        if (!removedUnderLock && sql.includes('pg_advisory_xact_lock')) {
          removedUnderLock = true;
          // Simulate a concurrent removeCaptureHooks completing before this install runs DDL.
          rmSync(captureManifestPath(d1), { force: true });
        }
      },
    });
    await expect(installCaptureHooks(pg1Race.engine, d1)).rejects.toThrow('capture install superseded');
    expect(readCaptureManifest(d1)).toBeNull();

    // Case 2: prior=null, superseded under HOOKS_LOCK by a newer install -> newer installed manifest stays intact (not deleted).
    const d2 = tmp();
    let installedUnderLock = false;
    const winner = { version: 1 as const, state: 'installed' as const, at: new Date().toISOString(), relations: ['sources', 'pages'], attempt: 'winner-attempt' };
    const pg2Race = makeFakePg({
      onSql: async (sql) => {
        if (!installedUnderLock && sql.includes('pg_advisory_xact_lock')) {
          installedUnderLock = true;
          writeFileSync(captureManifestPath(d2), `${JSON.stringify(winner)}\n`);
        }
      },
    });
    await expect(installCaptureHooks(pg2Race.engine, d2)).rejects.toThrow('capture install superseded');
    expect(readCaptureManifest(d2)).toEqual(winner);

    // Negative control: ordinary non-superseded failure still restores prior (or deletes when prior=null).
    const d3 = tmp();
    const prior3 = { version: 1 as const, state: 'installed' as const, at: new Date().toISOString(), relations: ['sources', 'pages'], attempt: 'prior-attempt' };
    writeFileSync(captureManifestPath(d3), `${JSON.stringify(prior3)}\n`);
    const failing = makeFakePg({
      onSql: (sql) => {
        if (sql.includes('CREATE OR REPLACE FUNCTION')) throw Object.assign(new Error('lock timeout'), { code: '55P03' });
      },
    });
    await expect(installCaptureHooks(failing.engine, d3)).rejects.toThrow('lock timeout');
    expect(readCaptureManifest(d3)).toEqual(prior3);

    const d4 = tmp();
    await expect(installCaptureHooks(failing.engine, d4)).rejects.toThrow('lock timeout');
    expect(readCaptureManifest(d4)).toBeNull();
  });

  test('Round-2 red-team#1 (:390): removeCaptureHooks 40P01 retry superseded by a fresh install aborts without dropping the fresh install or deleting its manifest', async () => {
    const dir = tmp();
    let removeAttempt2Dropped = 0;
    const pg = makeFakePg();
    // Seed initial install so removeCaptureHooks has triggers to drop.
    await installCaptureHooks(pg.engine, dir);
    expect(pg.triggerCount()).toBe(24);

    // Now build a deterministic interleaving: attempt 1 hits 40P01 on DROP TRIGGER; during backoff,
    // a concurrent installCaptureHooks completes; attempt 2 acquires HOOKS_LOCK and MUST abort.
    let remAttempts = 0;
    const baseTx = pg.engine.transaction.bind(pg.engine);
    const raceEngine = {
      executeRaw: pg.engine.executeRaw.bind(pg.engine),
      transaction: async <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> => {
        remAttempts++;
        if (remAttempts === 1) {
          // Attempt 1 enters HOOKS_LOCK then hits 40P01.
          try {
            return await baseTx(async (tx) => {
              const wrappedTx = {
                executeRaw: async (sql: string) => {
                  if (sql.startsWith('DROP TRIGGER')) throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
                  return tx.executeRaw(sql);
                },
              } as unknown as BrainEngine;
              return fn(wrappedTx);
            });
          } catch (err) {
            // During retry backoff (outside HOOKS_LOCK), a fresh installCaptureHooks completes!
            await installCaptureHooks(pg.engine, dir);
            throw err;
          }
        }
        // Attempt 2: record whether any DROP statement runs!
        return baseTx(async (tx) => {
          const wrappedTx = {
            executeRaw: async (sql: string) => {
              if (sql.startsWith('DROP ')) removeAttempt2Dropped++;
              return tx.executeRaw(sql);
            },
          } as unknown as BrainEngine;
          return fn(wrappedTx);
        });
      },
    } as unknown as BrainEngine;

    await expect(removeCaptureHooks(raceEngine, dir)).rejects.toThrow('capture removal superseded');
    expect(remAttempts).toBe(2);
    expect(removeAttempt2Dropped).toBe(0);
    expect(pg.triggerCount()).toBe(24);
    expect(pg.hasFunction()).toBe(true);
    expect(pg.hasTables()).toBe(true);
    expect(readCaptureManifest(dir)?.state).toBe('installed');
  });

  test('Round-2 red-team#2 (:380, :404): post-commit manifest updates and mid-DDL supersession never clobber a superseding transition', async () => {
    // Case A (:380): installCaptureHooks commits, then removeCaptureHooks runs before install's post-commit writeManifest.
    const dA = tmp();
    let ranRemovePostCommit = false;
    const pgA = makeFakePg({
      afterCommit: async (_txId, kind) => {
        if (!ranRemovePostCommit && kind === 'install') {
          ranRemovePostCommit = true;
          await removeCaptureHooks(pgA.engine, dA);
        }
      },
    });
    await expect(installCaptureHooks(pgA.engine, dA)).rejects.toThrow('capture install superseded');
    expect(pgA.triggerCount()).toBe(0);
    expect(readCaptureManifest(dA)).toBeNull();

    // Case B (:404): removeCaptureHooks commits, then a fresh installCaptureHooks runs before remove's post-commit rmSync.
    const dB = tmp();
    let ranInstallPostCommit = false;
    const pgB = makeFakePg({
      afterCommit: async (_txId, kind) => {
        if (!ranInstallPostCommit && kind === 'remove') {
          ranInstallPostCommit = true;
          await installCaptureHooks(pgB.engine, dB);
        }
      },
    });
    await installCaptureHooks(pgB.engine, dB);
    await expect(removeCaptureHooks(pgB.engine, dB)).rejects.toThrow('capture removal superseded');
    expect(pgB.triggerCount()).toBe(24);
    expect(readCaptureManifest(dB)?.state).toBe('installed');

    // Case C: mid-DDL supersession before COMMIT rolls back install instead of committing stale triggers.
    const dC = tmp();
    let supersededMidDdl = false;
    const pgC = makeFakePg({
      onSql: async (sql) => {
        if (!supersededMidDdl && sql.includes("VALUES ('', 'M', '')")) {
          supersededMidDdl = true;
          // Simulate a concurrent removeCaptureHooks writing its removing manifest while install holds HOOKS_LOCK.
          writeFileSync(captureManifestPath(dC), `${JSON.stringify({ version: 1, state: 'removing', at: new Date().toISOString(), relations: [], attempt: 'concurrent-rm' })}\n`);
        }
      },
    });
    await expect(installCaptureHooks(pgC.engine, dC)).rejects.toThrow('capture install superseded');
    expect(pgC.triggerCount()).toBe(0);
    expect(readCaptureManifest(dC)?.state).toBe('removing');
    expect(readCaptureManifest(dC)?.attempt).toBe('concurrent-rm');
  });

  test('ensureCaptureHooks sorts sources-before-pages, retries 40P01, and rolls back returning false if superseded mid-repair', async () => {
    const dir = tmp();
    const pg = makeFakePg({ serverVersion: '160004' });
    await installCaptureHooks(pg.engine, dir);
    pg.disableTrigger('pages', CAPTURE_TRIGGERS.upd);

    // Retry 40P01 once and succeed on attempt 2.
    let deadlockOnce = true;
    const retrying = {
      executeRaw: pg.engine.executeRaw.bind(pg.engine),
      transaction: async <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> => {
        if (deadlockOnce) {
          deadlockOnce = false;
          throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
        }
        return pg.engine.transaction(fn);
      },
    } as unknown as BrainEngine;
    expect(await ensureCaptureHooks(retrying, dir)).toBe(true);
    expect(pg.triggerCount()).toBe(24);

    // Superseded mid-repair by a removeCaptureHooks manifest transition: rolls back and returns false.
    pg.disableTrigger('pages', CAPTURE_TRIGGERS.upd);
    let flipped = false;
    const superseded = {
      executeRaw: pg.engine.executeRaw.bind(pg.engine),
      transaction: async <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> =>
        pg.engine.transaction(async (tx) => {
          const wrappedTx = {
            executeRaw: async (sql: string) => {
              const rows = await tx.executeRaw(sql);
              if (!flipped && sql.includes("VALUES ('', 'M', '')")) {
                flipped = true;
                writeFileSync(captureManifestPath(dir), `${JSON.stringify({ version: 1, state: 'removing', at: new Date().toISOString(), relations: [], attempt: 'rm-mid-ensure' })}\n`);
              }
              return rows;
            },
          } as unknown as BrainEngine;
          return fn(wrappedTx);
        }),
    } as unknown as BrainEngine;
    expect(await ensureCaptureHooks(superseded, dir)).toBe(false);
    expect(pg.triggerCount()).toBe(23); // rolled back!
    expect(readCaptureManifest(dir)?.state).toBe('removing');
  });

  test('20-iteration randomized concurrency stress test keeps DB triggers and disk manifest strictly consistent with zero leftover lock/tmp files', async () => {
    for (let iter = 0; iter < 20; iter++) {
      const dir = tmp();
      let deadlockBudget = 2;
      const pg = makeFakePg({
        onSql: async (sql) => {
          if (sql.includes('pg_advisory_xact_lock') || sql.startsWith('DROP TRIGGER') || sql.startsWith('CREATE OR REPLACE TRIGGER')) {
            await new Promise((r) => setTimeout(r, (iter * 3 + pg.executedSql.length) % 4));
          }
        },
        afterCommit: async () => {
          await new Promise((r) => setTimeout(r, iter % 5));
        },
        shouldDeadlock: (_txId, sql) => {
          if (deadlockBudget > 0 && (sql.startsWith('DROP TRIGGER') || sql.startsWith('CREATE OR REPLACE TRIGGER')) && ((iter + pg.executedSql.length) % 7 === 0)) {
            deadlockBudget--;
            return true;
          }
          return false;
        },
      });
      if (iter % 2 === 0) await installCaptureHooks(pg.engine, dir);

      const ops = [
        installCaptureHooks(pg.engine, dir),
        removeCaptureHooks(pg.engine, dir),
        ensureCaptureHooks(pg.engine, dir),
        iter % 3 === 0 ? installCaptureHooks(pg.engine, dir) : removeCaptureHooks(pg.engine, dir),
      ];
      const settled = await Promise.allSettled(ops);

      // Every rejection must be a clean supersession (never an unhandled crash or unretried lock corruption).
      for (const r of settled) {
        if (r.status === 'rejected') {
          expect((r.reason as { code?: string })?.code).toBe('capture_unavailable');
        }
      }

      // DB and disk manifest must strictly agree: never 'installed' with 0 triggers, never null with live triggers.
      const manifest = readCaptureManifest(dir);
      const count = pg.triggerCount();
      if (count > 0) {
        expect(count).toBe(24);
        expect(manifest?.state).toBe('installed');
        expect(typeof manifest?.attempt).toBe('string');
      } else {
        expect(manifest).toBeNull();
      }

      // Zero leftover lock or tmp files in dir.
      const files = readdirSync(dir);
      expect(files.filter((f) => f !== 'capture-hooks.json')).toEqual([]);
    }
  });

  test('two real OS processes mutating the same capture manifest directory concurrently never leave torn JSON or lock/tmp leftovers', async () => {
    const dir = tmp();
    const script = [
      "import { installCaptureHooks, removeCaptureHooks } from './src/shadow/capture-hooks.ts';",
      "const dir = process.argv[1]!;",
      "const mode = process.argv[2]!;",
      "const engine = {",
      "  async executeRaw(sql: string) {",
      "    if (sql.includes('server_version_num')) return [{ v: '160004' }];",
      "    if (sql.includes('SELECT r AS name')) return [{ name: 'sources' }, { name: 'pages' }];",
      "    return [];",
      "  },",
      "  async transaction(fn: (tx: any) => Promise<any>) {",
      "    return fn({",
      "      async executeRaw(sql: string) {",
      "        if (sql.includes('current_schema() AS s')) return [{ s: 'public' }];",
      "        if (sql.includes('NOT IN (')) return [{ n: 0 }];",
      "        if (sql.includes('string_agg(r,')) return [{ open: null }];",
      "        if (sql.includes('count(*)::int AS n FROM unnest')) return [{ n: 4 }];",
      "        return [];",
      "      },",
      "    });",
      "  },",
      "} as any;",
      "for (let i = 0; i < 15; i++) {",
      "  try {",
      "    if ((mode === 'a') === (i % 2 === 0)) await installCaptureHooks(engine, dir);",
      "    else await removeCaptureHooks(engine, dir);",
      "  } catch (e: any) {",
      "    if (e?.code !== 'capture_unavailable') throw e;",
      "  }",
      "}",
    ].join('\n');
    const runChild = (mode: string) => new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script, dir, mode], { cwd: process.cwd(), stdio: 'pipe' });
      let stderr = '';
      child.stderr.on('data', (c) => { stderr += String(c); });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code !== 0) reject(new Error(`child ${mode} exited ${code}: ${stderr}`));
        else resolve(code);
      });
    });
    await Promise.all([runChild('a'), runChild('b')]);
    const manifest = readCaptureManifest(dir);
    if (manifest !== null) {
      expect(manifest.version).toBe(1);
      expect(['installed', 'removing', 'installing']).toContain(manifest.state);
      expect(typeof manifest.attempt).toBe('string');
    }
    expect(readdirSync(dir).filter((f) => f !== 'capture-hooks.json')).toEqual([]);
  }, 30_000);
});
