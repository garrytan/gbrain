/**
 * Lifecycle, retry, version-branch, and concurrent-reinstall guards for Postgres write-capture hooks (src/shadow/capture-hooks.ts, #12076).
 * Covers branches that live Postgres 16 E2E suites cannot trigger deterministically:
 *  - retryOnDeadlock transient 40P01 recovery, 5-attempt exhaustion with manifest restoration, and 55P03 fail-fast on attempt 1
 *  - removeCaptureHooks side-object drop order (CAPTURE_IMAGES first), concurrent-reinstall refusal before dropping GAPS/LOST, and 3-pass trigger-reappearance loop
 *  - PostgreSQL 13 fallback (selective DROP TRIGGER IF EXISTS + CREATE TRIGGER) vs PG 14+ (CREATE OR REPLACE TRIGGER)
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import {
  CAPTURE_GAPS,
  CAPTURE_IMAGES,
  CAPTURE_LOST,
  CAPTURE_STATE,
  CAPTURE_TRIGGERS,
  captureManifestPath,
  ensureCaptureHooks,
  installCaptureHooks,
  readCaptureManifest,
  removeCaptureHooks,
} from '../src/shadow/capture-hooks.ts';

const dirs: string[] = [];
const tempDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'gbrain-cap-life-'));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

interface StubConfig {
  serverVersion?: string;
  relations?: string[];
  existingTriggers?: Array<{ rel: string; name: string }>;
  onTransaction?: (attempt: number, txRun: (tx: BrainEngine) => Promise<unknown>) => Promise<unknown>;
  onExecuteRaw?: (sql: string, params?: unknown[]) => unknown[] | undefined;
}

function makeStubEngine(cfg: StubConfig = {}): { engine: BrainEngine; sqls: string[]; txAttempts: number } {
  const sqls: string[] = [];
  let txAttempts = 0;
  const serverVersion = cfg.serverVersion ?? '160000';
  const relations = cfg.relations ?? ['sources', 'pages'];
  const existingTriggers = cfg.existingTriggers ?? [];

  const executeRaw = async (sql: string, params?: unknown[]): Promise<unknown[]> => {
    sqls.push(sql);
    const custom = cfg.onExecuteRaw?.(sql, params);
    if (custom !== undefined) return custom;
    if (sql.includes("current_setting('server_version_num')")) return [{ v: serverVersion }];
    if (sql.includes('SELECT current_schema() AS s')) return [{ s: 'public' }];
    if (sql.includes('WITH ORDINALITY AS u(r, ord)')) return relations.map((name) => ({ name }));
    if (sql.includes('NOT LIKE $2')) return [];
    if (sql.includes('NOT IN (')) return [{ n: 0 }];
    if (sql.includes('to_regclass') && sql.includes('AS n')) return [{ n: 4 }];
    if (sql.includes('FROM pg_roles WHERE rolname')) return [];
    if (sql.includes('AS open')) return [{ open: null }];
    if (sql.includes('GROUP BY 1')) return [];
    if (sql.includes('SELECT c.relname::text AS rel, t.tgname::text AS name')) return existingTriggers;
    return [];
  };

  const engine = {
    executeRaw,
    async transaction<T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
      txAttempts++;
      if (cfg.onTransaction) return (await cfg.onTransaction(txAttempts, (tx) => fn(tx))) as T;
      return fn(engine as unknown as BrainEngine);
    },
  } as unknown as BrainEngine;

  return { engine, sqls, get txAttempts() { return txAttempts; } };
}

describe('capture-hooks deadlock retry, PG 13 fallback, and concurrent reinstall guard (#12076)', () => {
  test('installCaptureHooks retries transient 40P01 deadlocks and succeeds with manifest installed', async () => {
    const d = tempDir();
    const stub = makeStubEngine({
      onTransaction: async (attempt, run) => {
        if (attempt <= 2) throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
        return run(stub.engine);
      },
    });
    const rels = await installCaptureHooks(stub.engine, d);
    expect(rels).toEqual(['sources', 'pages']);
    expect(stub.txAttempts).toBe(3);
    expect(readCaptureManifest(d)?.state).toBe('installed');
  });

  test('installCaptureHooks stops after 5 40P01 attempts and restores prior manifest (or removes absent manifest)', async () => {
    const d1 = tempDir();
    const prior = { version: 1 as const, state: 'installed' as const, at: '2026-01-01T00:00:00.000Z', relations: ['pages'] };
    writeFileSync(captureManifestPath(d1), JSON.stringify(prior) + '\n');
    const stub1 = makeStubEngine({
      onTransaction: async () => { throw Object.assign(new Error('deadlock detected'), { code: '40P01' }); },
    });
    await expect(installCaptureHooks(stub1.engine, d1)).rejects.toMatchObject({ code: '40P01' });
    expect(stub1.txAttempts).toBe(5);
    expect(readCaptureManifest(d1)).toEqual(prior);

    const d2 = tempDir();
    const stub2 = makeStubEngine({
      onTransaction: async () => { throw Object.assign(new Error('deadlock detected'), { code: '40P01' }); },
    });
    await expect(installCaptureHooks(stub2.engine, d2)).rejects.toMatchObject({ code: '40P01' });
    expect(stub2.txAttempts).toBe(5);
    expect(existsSync(captureManifestPath(d2))).toBe(false);
  });

  test('installCaptureHooks and ensureCaptureHooks fail fast on 55P03 lock_timeout with zero retries', async () => {
    const d = tempDir();
    const stubInstall = makeStubEngine({
      onTransaction: async () => { throw Object.assign(new Error('lock timeout'), { code: '55P03' }); },
    });
    await expect(installCaptureHooks(stubInstall.engine, d)).rejects.toMatchObject({ code: '55P03' });
    expect(stubInstall.txAttempts).toBe(1);

    writeFileSync(captureManifestPath(d), JSON.stringify({ version: 1, state: 'installed', at: '2026-01-01T00:00:00.000Z', relations: ['pages'] }) + '\n');
    const stubEnsure = makeStubEngine({
      onTransaction: async () => { throw Object.assign(new Error('lock timeout'), { code: '55P03' }); },
    });
    await expect(ensureCaptureHooks(stubEnsure.engine, d)).rejects.toMatchObject({ code: '55P03' });
    expect(stubEnsure.txAttempts).toBe(1);
  });

  test('ensureCaptureHooks retries transient 40P01 deadlock and succeeds', async () => {
    const d = tempDir();
    writeFileSync(captureManifestPath(d), JSON.stringify({ version: 1, state: 'installed', at: '2026-01-01T00:00:00.000Z', relations: ['sources', 'pages'] }) + '\n');
    const stub = makeStubEngine({
      onTransaction: async (attempt, run) => {
        if (attempt === 1) throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
        return run(stub.engine);
      },
    });
    expect(await ensureCaptureHooks(stub.engine, d)).toBe(true);
    expect(stub.txAttempts).toBe(2);
  });

  test('installCaptureHooks uses selective DROP TRIGGER + CREATE TRIGGER on PostgreSQL 13 (130000) and CREATE OR REPLACE TRIGGER on PG 14+', async () => {
    const d13 = tempDir();
    const stub13 = makeStubEngine({
      serverVersion: '130000',
      relations: ['sources', 'pages'],
      existingTriggers: [{ rel: 'pages', name: CAPTURE_TRIGGERS.upd }],
    });
    await installCaptureHooks(stub13.engine, d13);
    const drops13 = stub13.sqls.filter((s) => s.startsWith('DROP TRIGGER'));
    const creates13 = stub13.sqls.filter((s) => s.startsWith('CREATE TRIGGER'));
    const replaces13 = stub13.sqls.filter((s) => s.startsWith('CREATE OR REPLACE TRIGGER'));
    expect(drops13).toEqual([`DROP TRIGGER IF EXISTS "${CAPTURE_TRIGGERS.upd}" ON "public"."pages"`]);
    expect(creates13.length).toBe(8);
    expect(replaces13.length).toBe(0);

    const d16 = tempDir();
    const stub16 = makeStubEngine({ serverVersion: '160000', relations: ['sources', 'pages'] });
    await installCaptureHooks(stub16.engine, d16);
    expect(stub16.sqls.filter((s) => s.startsWith('DROP TRIGGER'))).toEqual([]);
    expect(stub16.sqls.filter((s) => s.startsWith('CREATE OR REPLACE TRIGGER')).length).toBe(8);
  });

  test('removeCaptureHooks drops CAPTURE_IMAGES first and refuses to drop remaining side objects if capture hooks reappear concurrently', async () => {
    const d = tempDir();
    writeFileSync(captureManifestPath(d), JSON.stringify({ version: 1, state: 'installed', at: '2026-01-01T00:00:00.000Z', relations: ['sources', 'pages'] }) + '\n');
    let imagesDropped = false;
    let functionPresent = true;
    const droppedObjects: string[] = [];
    const stub = makeStubEngine({
      onExecuteRaw: (sql) => {
        if (sql.includes('SELECT rel FROM')) return [];
        if (sql.includes('SELECT c.relname::text AS rel, t.tgname::text AS name')) return [];
        if (sql.startsWith('SELECT p.oid FROM pg_proc')) return functionPresent ? [{ oid: 1 }] : [];
        if (sql.startsWith('DROP FUNCTION')) { functionPresent = false; return []; }
        if (sql.includes('WITH ORDINALITY AS u(t, ord)')) {
          return [{ t: CAPTURE_IMAGES }, { t: CAPTURE_STATE }, { t: CAPTURE_GAPS }, { t: CAPTURE_LOST }];
        }
        if (sql.startsWith('DROP TABLE') || sql.startsWith('DROP SEQUENCE')) {
          droppedObjects.push(sql);
          if (sql.includes(CAPTURE_IMAGES)) {
            imagesDropped = true;
            // Simulate a concurrent installCaptureHooks recreating the capture function & tables after CAPTURE_IMAGES drops.
            functionPresent = true;
          }
          return [];
        }
        return undefined;
      },
    });
    await expect(removeCaptureHooks(stub.engine, d)).rejects.toMatchObject({ code: 'capture_unavailable' });
    expect(imagesDropped).toBe(true);
    expect(droppedObjects).toEqual([`DROP TABLE IF EXISTS "public"."${CAPTURE_IMAGES}"`]);
    // Manifest must stay on disk (state=removing) so the caller knows removal did not finish.
    expect(readCaptureManifest(d)?.state).toBe('removing');
  });

  test('removeCaptureHooks retries when triggers reappear once and throws CaptureUnavailable after 3 passes without deleting manifest', async () => {
    const d1 = tempDir();
    writeFileSync(captureManifestPath(d1), JSON.stringify({ version: 1, state: 'installed', at: '2026-01-01T00:00:00.000Z', relations: ['pages'] }) + '\n');
    let remainingChecks = 0;
    let fnPresent = true;
    const stubRecover = makeStubEngine({
      onExecuteRaw: (sql) => {
        if (sql.includes('SELECT rel FROM')) return remainingChecks === 0 ? [{ rel: 'pages' }] : remainingChecks === 1 ? [{ rel: 'pages' }] : [];
        if (sql.includes('WHERE ns.nspname = current_schema() AND c.relname = $2')) return [{ name: CAPTURE_TRIGGERS.ins }];
        if (sql.includes('SELECT c.relname::text AS rel, t.tgname::text AS name')) {
          remainingChecks++;
          return remainingChecks === 1 ? [{ rel: 'pages', name: CAPTURE_TRIGGERS.ins }] : [];
        }
        if (sql.startsWith('SELECT p.oid FROM pg_proc')) return fnPresent ? [{ oid: 1 }] : [];
        if (sql.startsWith('DROP FUNCTION')) { fnPresent = false; return []; }
        if (sql.includes('WITH ORDINALITY AS u(t, ord)')) return [];
        return undefined;
      },
    });
    expect(await removeCaptureHooks(stubRecover.engine, d1)).toBe(2);
    expect(existsSync(captureManifestPath(d1))).toBe(false);

    const d2 = tempDir();
    writeFileSync(captureManifestPath(d2), JSON.stringify({ version: 1, state: 'installed', at: '2026-01-01T00:00:00.000Z', relations: ['pages'] }) + '\n');
    const stubAlwaysReappear = makeStubEngine({
      onExecuteRaw: (sql) => {
        if (sql.includes('SELECT rel FROM')) return [{ rel: 'pages' }];
        if (sql.includes('WHERE ns.nspname = current_schema() AND c.relname = $2')) return [{ name: CAPTURE_TRIGGERS.ins }];
        if (sql.includes('SELECT c.relname::text AS rel, t.tgname::text AS name')) return [{ rel: 'pages', name: CAPTURE_TRIGGERS.ins }];
        if (sql.includes('SELECT p.oid FROM pg_proc')) return [{ oid: 1 }];
        return undefined;
      },
    });
    await expect(removeCaptureHooks(stubAlwaysReappear.engine, d2)).rejects.toMatchObject({ code: 'capture_unavailable' });
    expect(readCaptureManifest(d2)?.state).toBe('removing');
  });
});
