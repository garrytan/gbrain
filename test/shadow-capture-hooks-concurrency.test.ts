/**
 * Concurrency, deadlock-retry, and manifest-ownership tests for src/shadow/capture-hooks.ts (#11827).
 *
 * 1. Protects: parent-first relation lock order (page_projection_jobs -> sources -> pages -> children),
 *    PG14+ CREATE OR REPLACE TRIGGER (avoiding ACCESS EXCLUSIVE locks during install/repair), bounded
 *    40P01 deadlock retry, and per-attempt manifest ownership held across COMMIT and finalization.
 * 2. Regressions caught (all verified red-first before the fix):
 *    - Unordered DROP TRIGGER / alphabetical CREATE TRIGGER locking pages before sources (40P01).
 *    - Superseded installCaptureHooks finally restoring a prior manifest after a concurrent removal,
 *      deleting a superseding install's live manifest, or restoring a dead transient installing manifest.
 *    - removeCaptureHooks retrying 40P01 outside HOOKS_LOCK without re-checking manifest ownership.
 *    - Commit-to-manifest split-brain between pre-COMMIT ownership check and post-COMMIT manifest write.
 *    - removeCaptureHooks creating an empty shadow dir on no-op or leaving a stuck removing manifest on a clean brain.
 *    - Lock-busy timeout masking primary DB errors in finally, and missing-dir recreation under createDir:false.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import {
  CAPTURE_TRIGGERS,
  captureManifestPath,
  ensureCaptureHooks,
  installCaptureHooks,
  readCaptureManifest,
  removeCaptureHooks,
} from '../src/shadow/capture-hooks.ts';
import { lifecycleLockPath, takeLifecycleLock } from '../src/shadow/lifecycle-lock.ts';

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
  shouldLockTimeout?: (txId: number, sql: string) => boolean;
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
    if (sql.includes('server_version_num')) return [{ v: serverVersion }];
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
      // Return pages BEFORE sources intentionally to verify deterministic lock-order sorting.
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
          if (opts.shouldLockTimeout?.(txId, sql)) {
            throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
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

    // Exhausted 40P01 on empty dir cleans up without writing a stuck removing manifest.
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
    const firstProjIdx = ddl16.findIndex((s) => s.includes('ON "page_projection_jobs"'));
    const firstSourcesIdx = ddl16.findIndex((s) => s.includes('ON "sources"'));
    const firstPagesIdx = ddl16.findIndex((s) => s.includes('ON "pages"'));
    expect(firstProjIdx).toBeGreaterThanOrEqual(0);
    expect(firstProjIdx).toBeLessThan(firstSourcesIdx);
    expect(firstSourcesIdx).toBeLessThan(firstPagesIdx);

    const d13 = tmp();
    const pg13 = makeFakePg({ serverVersion: '130015' });
    await installCaptureHooks(pg13.engine, d13);
    expect(pg13.executedSql.some((s) => s.startsWith('DROP TRIGGER IF EXISTS'))).toBe(true);
    expect(pg13.executedSql.some((s) => s.startsWith('CREATE TRIGGER '))).toBe(true);
    expect(pg13.executedSql.some((s) => s.startsWith('CREATE OR REPLACE TRIGGER'))).toBe(false);
  });

  test('superseded installCaptureHooks finally preserves superseding remove/install manifests and never restores transient installing manifests', async () => {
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

    // Case 3: overlapping install B supersedes uncommitted install A on an already-installed DB, then B fails 55P03.
    // B must restore the last settled 'installed' manifest (M0), NEVER dead attempt A's transient 'installing' manifest.
    const d3 = tmp();
    const m0 = { version: 1 as const, state: 'installed' as const, at: '2026-12-15T00:00:00.000Z', relations: ['sources', 'pages'], attempt: 'settled-m0' };
    writeFileSync(captureManifestPath(d3), `${JSON.stringify(m0)}\n`);
    let releaseA!: () => void;
    const aPaused = new Promise<void>((r) => { releaseA = r; });
    let aEnteredLock!: () => void;
    const waitAInLock = new Promise<void>((r) => { aEnteredLock = r; });
    const pg3A = makeFakePg({
      onSql: async (sql) => {
        if (sql.includes('CREATE OR REPLACE FUNCTION')) {
          aEnteredLock();
          await aPaused;
        }
      },
    });
    const pg3B = makeFakePg({
      onSql: (sql) => {
        if (sql.includes('CREATE OR REPLACE FUNCTION')) throw Object.assign(new Error('lock timeout'), { code: '55P03' });
      },
    });
    const installA = installCaptureHooks(pg3A.engine, d3);
    await waitAInLock;
    // Install B supersedes A's installing manifest and then fails 55P03.
    await expect(installCaptureHooks(pg3B.engine, d3)).rejects.toThrow('lock timeout');
    // Manifest must already be restored to settled M0 (never A's transient installing manifest, and no ABA revival of A).
    expect(readCaptureManifest(d3)).toEqual(m0);
    releaseA();
    await expect(installA).rejects.toThrow('capture install superseded');
    expect(readCaptureManifest(d3)).toEqual(m0);

    // Case 4: overlapping install B supersedes uncommitted install A on a clean DB, then B fails 55P03.
    // Manifest must be absent (null), never stuck 'installing', and A must abort superseded (no ABA revival).
    const d4 = tmp();
    let releaseA4!: () => void;
    const a4Paused = new Promise<void>((r) => { releaseA4 = r; });
    let a4EnteredLock!: () => void;
    const waitA4InLock = new Promise<void>((r) => { a4EnteredLock = r; });
    const pg4A = makeFakePg({
      onSql: async (sql) => {
        if (sql.includes('SET LOCAL lock_timeout')) {
          a4EnteredLock();
          await a4Paused;
        }
      },
    });
    const pg4B = makeFakePg({
      onSql: (sql) => {
        if (sql.includes('CREATE OR REPLACE FUNCTION')) throw Object.assign(new Error('lock timeout'), { code: '55P03' });
      },
    });
    const installA4 = installCaptureHooks(pg4A.engine, d4);
    await waitA4InLock;
    await expect(installCaptureHooks(pg4B.engine, d4)).rejects.toThrow('lock timeout');
    expect(readCaptureManifest(d4)).toBeNull();
    releaseA4();
    await expect(installA4).rejects.toThrow('capture install superseded');
    expect(readCaptureManifest(d4)).toBeNull();
  });

  test('removeCaptureHooks 40P01 retry superseded by a fresh install aborts without dropping the fresh install or deleting its manifest', async () => {
    const dir = tmp();
    const pg = makeFakePg();
    await installCaptureHooks(pg.engine, dir);
    expect(pg.triggerCount()).toBe(24);

    let remAttempts = 0;
    let removeAttempt2Dropped = 0;
    const baseTx = pg.engine.transaction.bind(pg.engine);
    const raceEngine = {
      executeRaw: pg.engine.executeRaw.bind(pg.engine),
      transaction: async <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> => {
        remAttempts++;
        if (remAttempts === 1) {
          try {
            return await baseTx(async (tx) => {
              const wrappedTx = {
                executeRaw: async (sql: string) => {
                  if (sql.startsWith('DROP TRIGGER')) {
                    throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
                  }
                  return tx.executeRaw(sql);
                },
              } as unknown as BrainEngine;
              return fn(wrappedTx);
            });
          } catch (err) {
            // During retry backoff (outside HOOKS_LOCK), a fresh installCaptureHooks completes.
            await installCaptureHooks(pg.engine, dir);
            throw err;
          }
        }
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

  test('commit-to-manifest window is protected by manifest lock across COMMIT: overlapping install/remove never split-brains Postgres and manifest', async () => {
    // Case A: install A pauses during COMMIT while overlapping failing install B arrives.
    // B must wait for A to finish COMMIT and write 'installed', inherit A as prior, fail 55P03, and restore A's 'installed'.
    const dA = tmp();
    let releaseCommitA!: () => void;
    const commitGateA = new Promise<void>((r) => { releaseCommitA = r; });
    let inCommitA!: () => void;
    const waitInCommitA = new Promise<void>((r) => { inCommitA = r; });
    let bDone = false;

    const pgA = makeFakePg({
      beforeCommit: async (_txId, kind) => {
        if (kind === 'install') {
          inCommitA();
          await commitGateA;
        }
      },
    });
    const pgAFailB = makeFakePg({
      onSql: (sql) => {
        if (sql.includes('CREATE OR REPLACE FUNCTION')) throw Object.assign(new Error('lock timeout'), { code: '55P03' });
      },
    });
    const installA = installCaptureHooks(pgA.engine, dA);
    await waitInCommitA;
    // Launch overlapping failing install B while A is mid-COMMIT.
    const installB = installCaptureHooks(pgAFailB.engine, dA).then(
      () => { bDone = true; return 'ok'; },
      (err) => { bDone = true; return (err as { code?: string }).code ?? 'err'; },
    );
    await new Promise((r) => setTimeout(r, 40));
    // B must still be blocked on the manifest lock while A is committing.
    expect(bDone).toBe(false);
    releaseCommitA();
    await installA;
    expect(await installB).toBe('55P03');
    // Both Postgres triggers and settled 'installed' manifest agree (zero split-brain).
    expect(pgA.triggerCount()).toBe(24);
    expect(readCaptureManifest(dA)?.state).toBe('installed');
    expect(readCaptureManifest(dA)?.prior).toBeUndefined();

    // Case B: remove R pauses during COMMIT while overlapping failing install B arrives.
    // R must commit and delete manifest without throwing 'superseded'; B sees null prior, fails 55P03, and leaves manifest null.
    const dB = tmp();
    let releaseCommitB!: () => void;
    const commitGateB = new Promise<void>((r) => { releaseCommitB = r; });
    let inCommitB!: () => void;
    const waitInCommitB = new Promise<void>((r) => { inCommitB = r; });
    let b2Done = false;

    const pgB = makeFakePg({
      beforeCommit: async (_txId, kind) => {
        if (kind === 'remove') {
          inCommitB();
          await commitGateB;
        }
      },
    });
    await installCaptureHooks(pgB.engine, dB);
    const removeR = removeCaptureHooks(pgB.engine, dB);
    await waitInCommitB;
    const installB2 = installCaptureHooks(pgAFailB.engine, dB).then(
      () => { b2Done = true; return 'ok'; },
      (err) => { b2Done = true; return (err as { code?: string }).code ?? 'err'; },
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(b2Done).toBe(false);
    releaseCommitB();
    expect(await removeR).toBe(24);
    expect(await installB2).toBe('55P03');
    expect(pgB.triggerCount()).toBe(0);
    expect(readCaptureManifest(dB)).toBeNull();

    // Case C: COMMIT itself throws after commitLock is acquired -> lock is released cleanly and manifest rolls back.
    const dC = tmp();
    const pgC = makeFakePg({
      beforeCommit: async (_txId, kind) => {
        if (kind === 'install') throw Object.assign(new Error('connection closed during COMMIT'), { code: '08006' });
      },
    });
    await expect(installCaptureHooks(pgC.engine, dC)).rejects.toThrow('connection closed during COMMIT');
    expect(pgC.triggerCount()).toBe(0);
    expect(readCaptureManifest(dC)).toBeNull();
    expect(readdirSync(dC)).toEqual([]);

    // Case D: mid-DDL supersession before COMMIT rolls back install instead of committing stale triggers.
    const dD = tmp();
    let supersededMidDdl = false;
    const pgD = makeFakePg({
      onSql: async (sql) => {
        if (!supersededMidDdl && sql.includes("VALUES ('', 'M', '')")) {
          supersededMidDdl = true;
          writeFileSync(captureManifestPath(dD), `${JSON.stringify({ version: 1, state: 'removing', at: new Date().toISOString(), relations: [], attempt: 'concurrent-rm' })}\n`);
        }
      },
    });
    await expect(installCaptureHooks(pgD.engine, dD)).rejects.toThrow('capture install superseded');
    expect(pgD.triggerCount()).toBe(0);
    expect(readCaptureManifest(dD)?.state).toBe('removing');
    expect(readCaptureManifest(dD)?.attempt).toBe('concurrent-rm');
  });

  test('removeCaptureHooks avoids creating missing dir on no-op and never leaves stuck removing manifest on a clean brain', async () => {
    // Case 1: dir does not exist -> no-op removal creates neither dir nor manifest.
    const missingParent = tmp();
    const missingDir = join(missingParent, 'never-created');
    const pg1 = makeFakePg();
    expect(await removeCaptureHooks(pg1.engine, missingDir)).toBe(0);
    expect(existsSync(missingDir)).toBe(false);

    // Case 2: dir exists with no manifest -> failing removal leaves no manifest behind.
    const emptyDir = tmp();
    const failEngine = {
      transaction: async () => { throw Object.assign(new Error('lock timeout'), { code: '55P03' }); },
    } as unknown as BrainEngine;
    await expect(removeCaptureHooks(failEngine, emptyDir)).rejects.toThrow('lock timeout');
    expect(existsSync(captureManifestPath(emptyDir))).toBe(false);

    // Case 3: clean brain with uncommitted 'installing' manifest -> superseding remove that fails 55P03 cleans up to null.
    const d3 = tmp();
    writeFileSync(captureManifestPath(d3), `${JSON.stringify({ version: 1, state: 'installing', at: new Date().toISOString(), relations: ['pages'], attempt: 'uncommitted-install' })}\n`);
    await expect(removeCaptureHooks(failEngine, d3)).rejects.toThrow('lock timeout');
    expect(readCaptureManifest(d3)).toBeNull();

    // Case 4: clean brain with transient 'removing' manifest (no prior) -> superseding remove that fails 55P03 cleans up to null.
    const d4 = tmp();
    writeFileSync(captureManifestPath(d4), `${JSON.stringify({ version: 1, state: 'removing', at: new Date().toISOString(), relations: [], attempt: 'transient-rm' })}\n`);
    await expect(removeCaptureHooks(failEngine, d4)).rejects.toThrow('lock timeout');
    expect(readCaptureManifest(d4)).toBeNull();
  });

  test('manifest lock respects createDir:false, stays async on contention, times out cleanly, and never masks primary DB errors in finally', async () => {
    // 1. takeLifecycleLock with createDir:false throws ENOENT and never recreates deleted dir.
    const parent = tmp();
    const vanished = join(parent, 'deleted-dir');
    expect(() => takeLifecycleLock(captureManifestPath(vanished), 'capture-manifest', new Date(), undefined, { createDir: false })).toThrow();
    expect(existsSync(vanished)).toBe(false);

    // 2. Live lock holder causes async wait (event loop keeps firing timers) and times out cleanly.
    const dBusy = tmp();
    const holder = takeLifecycleLock(captureManifestPath(dBusy), 'capture-manifest');
    expect(holder.ok).toBe(true);
    // Backdate lock file >250ms so takeLifecycleLock returns busy immediately without contender spin.
    const lockPrefix = `${captureManifestPath(dBusy)}.lifecycle.lock.h-`;
    for (const f of readdirSync(dBusy)) {
      const full = join(dBusy, f);
      if (full.startsWith(lockPrefix)) utimesSync(full, new Date(Date.now() - 2000), new Date(Date.now() - 2000));
    }
    let timerTicks = 0;
    const ticker = setInterval(() => { timerTicks++; }, 15);
    const pgBusy = makeFakePg();
    try {
      await expect(installCaptureHooks(pgBusy.engine, dBusy, { manifestLockTimeoutMs: 120 })).rejects.toThrow('capture manifest lock busy');
      expect(timerTicks).toBeGreaterThanOrEqual(2);
    } finally {
      clearInterval(ticker);
      if (holder.ok) holder.release();
    }

    // 3. Primary DB error (55P03) is preserved even if manifest lock is busy during finally cleanup (with cleanupError attached).
    const dMask = tmp();
    const heldDuringFinally: { current: ReturnType<typeof takeLifecycleLock> | null } = { current: null };
    const pgMask = makeFakePg({
      onSql: (sql) => {
        if (sql.includes('CREATE OR REPLACE FUNCTION')) {
          heldDuringFinally.current = takeLifecycleLock(captureManifestPath(dMask), 'capture-manifest');
          const prefix = `${lifecycleLockPath(captureManifestPath(dMask))}.h-`;
          for (const f of readdirSync(dMask)) {
            const full = join(dMask, f);
            if (full.startsWith(prefix)) utimesSync(full, new Date(Date.now() - 2000), new Date(Date.now() - 2000));
          }
          throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
        }
      },
    });
    try {
      let caught: (Error & { code?: string; cleanupError?: Error }) | undefined;
      try {
        await installCaptureHooks(pgMask.engine, dMask, { manifestLockTimeoutMs: 80 });
      } catch (err) {
        caught = err as Error & { code?: string; cleanupError?: Error };
      }
      expect(caught?.code).toBe('55P03');
      expect(caught?.message).toContain('lock timeout');
      expect(caught?.cleanupError?.message).toContain('capture manifest lock busy');
    } finally {
      if (heldDuringFinally.current?.ok) heldDuringFinally.current.release();
    }
  });

  test('ensureCaptureHooks enforces lock order, PG14+ vs PG13 DDL, 40P01 retry, and attempt-mismatch abort under HOOKS_LOCK', async () => {
    // PG16: repairs with page_projection_jobs < sources < pages and CREATE OR REPLACE TRIGGER (no DROP TRIGGER).
    const dir = tmp();
    const pg = makeFakePg({ serverVersion: '160004' });
    await installCaptureHooks(pg.engine, dir);
    pg.executedSql.length = 0;
    pg.disableTrigger('pages', CAPTURE_TRIGGERS.upd);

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
    const repairDdl16 = pg.executedSql.filter((s) => s.startsWith('DROP TRIGGER') || (s.startsWith('CREATE') && s.includes(' TRIGGER ')));
    expect(repairDdl16.length).toBeGreaterThan(0);
    expect(repairDdl16.every((s) => s.startsWith('CREATE OR REPLACE TRIGGER'))).toBe(true);
    expect(repairDdl16.some((s) => s.startsWith('DROP TRIGGER'))).toBe(false);
    const projIdx = repairDdl16.findIndex((s) => s.includes('ON "page_projection_jobs"'));
    const srcIdx = repairDdl16.findIndex((s) => s.includes('ON "sources"'));
    const pagesIdx = repairDdl16.findIndex((s) => s.includes('ON "pages"'));
    expect(projIdx).toBeGreaterThanOrEqual(0);
    expect(projIdx).toBeLessThan(srcIdx);
    expect(srcIdx).toBeLessThan(pagesIdx);

    // PG13 fallback in ensureCaptureHooks uses DROP TRIGGER + CREATE TRIGGER.
    const d13 = tmp();
    const pg13 = makeFakePg({ serverVersion: '130015' });
    await installCaptureHooks(pg13.engine, d13);
    pg13.executedSql.length = 0;
    pg13.disableTrigger('pages', CAPTURE_TRIGGERS.upd);
    expect(await ensureCaptureHooks(pg13.engine, d13)).toBe(true);
    expect(pg13.executedSql.some((s) => s.startsWith('DROP TRIGGER IF EXISTS'))).toBe(true);
    expect(pg13.executedSql.some((s) => s.startsWith('CREATE TRIGGER '))).toBe(true);
    expect(pg13.executedSql.some((s) => s.startsWith('CREATE OR REPLACE TRIGGER'))).toBe(false);

    // Same-state ('installed') different-attempt abort under HOOKS_LOCK (no DDL runs).
    pg.disableTrigger('pages', CAPTURE_TRIGGERS.upd);
    pg.executedSql.length = 0;
    let mutatedSameState = false;
    const sameStateMismatch = {
      executeRaw: pg.engine.executeRaw.bind(pg.engine),
      transaction: async <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> =>
        pg.engine.transaction(async (tx) => {
          const wrappedTx = {
            executeRaw: async (sql: string) => {
              const rows = await tx.executeRaw(sql);
              if (!mutatedSameState && sql.includes('pg_advisory_xact_lock')) {
                mutatedSameState = true;
                writeFileSync(captureManifestPath(dir), `${JSON.stringify({ version: 1, state: 'installed', at: new Date().toISOString(), relations: ['pages'], attempt: 'newer-attempt' })}\n`);
              }
              return rows;
            },
          } as unknown as BrainEngine;
          return fn(wrappedTx);
        }),
    } as unknown as BrainEngine;
    expect(await ensureCaptureHooks(sameStateMismatch, dir)).toBe(false);
    expect(pg.executedSql.some((s) => s.includes('TRIGGER'))).toBe(false);
    expect(pg.triggerCount()).toBe(23);

    // Superseded mid-repair by a removeCaptureHooks manifest transition: rolls back and returns false.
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
    expect(pg.triggerCount()).toBe(23);
    expect(readCaptureManifest(dir)?.state).toBe('removing');
  });

  test('20-iteration randomized concurrency stress test (with 40P01 deadlocks and 55P03 lock timeouts) keeps DB triggers and disk manifest strictly consistent with zero leftover lock/tmp files', async () => {
    for (let iter = 0; iter < 20; iter++) {
      const dir = tmp();
      let faultsArmed = false;
      let deadlockBudget = 2;
      let timeoutBudget = iter % 2 === 0 ? 1 : 0;
      const pg = makeFakePg({
        onSql: async (sql) => {
          if (faultsArmed && (sql.includes('pg_advisory_xact_lock') || sql.startsWith('DROP TRIGGER') || sql.startsWith('CREATE OR REPLACE TRIGGER'))) {
            await new Promise((r) => setTimeout(r, (iter * 3 + pg.executedSql.length) % 4));
          }
        },
        beforeCommit: async () => {
          if (faultsArmed) await new Promise((r) => setTimeout(r, iter % 4));
        },
        shouldDeadlock: (_txId, sql) => {
          if (faultsArmed && deadlockBudget > 0 && (sql.startsWith('DROP TRIGGER') || sql.startsWith('CREATE OR REPLACE TRIGGER')) && ((iter + pg.executedSql.length) % 7 === 0)) {
            deadlockBudget--;
            return true;
          }
          return false;
        },
        shouldLockTimeout: (_txId, sql) => {
          if (faultsArmed && timeoutBudget > 0 && sql.includes('CREATE OR REPLACE FUNCTION') && ((iter + pg.executedSql.length) % 5 === 0)) {
            timeoutBudget--;
            return true;
          }
          return false;
        },
      });
      if (iter % 2 === 0) await installCaptureHooks(pg.engine, dir);
      faultsArmed = true;

      const ops = [
        installCaptureHooks(pg.engine, dir),
        removeCaptureHooks(pg.engine, dir),
        ensureCaptureHooks(pg.engine, dir),
        iter % 3 === 0 ? installCaptureHooks(pg.engine, dir) : removeCaptureHooks(pg.engine, dir),
      ];
      const settled = await Promise.allSettled(ops);

      for (const r of settled) {
        if (r.status === 'rejected') {
          const code = (r.reason as { code?: string })?.code ?? '';
          expect(['capture_unavailable', '55P03']).toContain(code);
        }
      }

      // DB and disk manifest must strictly agree: never 'installing' left behind, never 'installed' with 0 triggers, never null with live triggers.
      const manifest = readCaptureManifest(dir);
      const count = pg.triggerCount();
      expect(manifest?.state).not.toBe('installing');
      if (count > 0) {
        expect(count).toBe(24);
        expect(['installed', 'removing']).toContain(manifest?.state ?? '');
        if (manifest?.state === 'installed') {
          expect(typeof manifest.attempt).toBe('string');
          expect(manifest.prior).toBeUndefined();
        }
      } else {
        expect(manifest).toBeNull();
      }

      // Zero leftover lock or tmp files in dir.
      if (existsSync(dir)) {
        const files = readdirSync(dir);
        expect(files.filter((f) => f !== 'capture-hooks.json')).toEqual([]);
      }
    }
  });

  test('two real OS processes mutating the same capture manifest directory concurrently never leave torn JSON, transient states, or lock/tmp leftovers', async () => {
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
    const manifestPath = captureManifestPath(dir);
    if (existsSync(manifestPath)) {
      // Parse directly (never via readCaptureManifest, which swallows JSON.parse SyntaxError).
      const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
      expect(raw.version).toBe(1);
      expect(raw.state).toBe('installed');
      expect(typeof raw.attempt).toBe('string');
      expect(raw.prior).toBeUndefined();
    }
    expect(readdirSync(dir).filter((f) => f !== 'capture-hooks.json')).toEqual([]);
  }, 30_000);
});
