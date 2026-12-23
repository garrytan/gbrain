/**
 * Two PGLite brains and the real `gbrain migrate` between them, for the engine-migration tests. `useTwoBrains()` registers
 * the hooks; `source`, `targetPath` and `output` are live bindings that every test sees fresh. Each target starts as a copy
 * of one initialized, empty brain (brain-template.ts), which saves a cold start and every migration per test. A test of a
 * brand-new target calls `noTargetYet()` first.
 */
import { afterEach, beforeEach, expect, spyOn } from 'bun:test';
import { cpSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runMigrateEngine } from '../../src/commands/migrate-engine.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../../src/core/cli-force-exit.ts';
import { loadConfigFileOnly, saveConfig } from '../../src/core/config.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { brainTemplateDir } from './brain-template.ts';
import { seedTakes } from './migrate-takes-fixture.ts';

const ENV = ['GBRAIN_HOME', 'DATABASE_URL', 'GBRAIN_DATABASE_URL'] as const;
type RawFn = PGLiteEngine['executeRaw'];

export let source: PGLiteEngine;
export let targetPath: string;
export let output: string[];

export function useTwoBrains(): void {
  let saved: Record<string, string | undefined>;
  let exitCode: typeof process.exitCode;
  let base: string;
  let restores: Array<() => void>;

  beforeEach(async () => {
    _resetCliExitVerdictForTests();
    saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
    exitCode = process.exitCode;
    for (const k of ENV) delete process.env[k];
    base = mkdtempSync(join(tmpdir(), 'gbrain-migrate-takes-'));
    process.env.GBRAIN_HOME = join(base, 'home');
    targetPath = join(base, 'target.pglite');
    cpSync(await brainTemplateDir(), targetPath, { recursive: true });
    saveConfig({ engine: 'postgres', database_url: 'postgresql://unused/guard-only' });
    output = [];
    restores = (['log', 'warn', 'error'] as const).map(level => {
      const spy = spyOn(console, level).mockImplementation((...args: unknown[]) => { output.push(args.join(' ')); });
      return () => spy.mockRestore();
    });
    source = new PGLiteEngine();
    await source.connect({});
    await source.initSchema();
  }, 120_000);

  afterEach(async () => {
    for (const restore of restores) restore();
    await source.disconnect();
    _resetCliExitVerdictForTests();
    process.exitCode = exitCode ?? 0;
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    rmSync(base, { recursive: true, force: true });
  });
}

/** Removes the prepared target, so the move creates the database itself. */
export const noTargetYet = () => rmSync(targetPath, { recursive: true, force: true });

export const migrate = (...extra: string[]) => runMigrateEngine(source, ['--to', 'pglite', '--path', targetPath, ...extra]);
export const activeEngine = () => loadConfigFileOnly()?.engine;

export async function onTarget<T>(fn: (target: PGLiteEngine) => Promise<T>): Promise<T> {
  const target = new PGLiteEngine();
  await target.connect({ database_path: targetPath });
  try { return await fn(target); } finally { await target.disconnect(); }
}

/** Fails every statement `when` picks, on any engine other than the source. */
export function failTargetStatement(when: (sql: string, params?: unknown[]) => boolean, error: Error): () => void {
  const original = PGLiteEngine.prototype.executeRaw;
  const spy = spyOn(PGLiteEngine.prototype, 'executeRaw').mockImplementation(function (this: PGLiteEngine, ...args: Parameters<RawFn>) {
    if (this !== source && !Object.prototype.isPrototypeOf.call(source, this) && when(args[0], args[1] as unknown[])) return Promise.reject(error);
    return original.apply(this, args);
  } as RawFn);
  return () => spy.mockRestore();
}

/** Runs `add` once, just before the first statement `when` picks: a statement on the target, or a function. */
export function beforeTargetStatement(when: (sql: string) => boolean, add: string | (() => void)): () => void {
  const original = PGLiteEngine.prototype.executeRaw;
  let done = false;
  const spy = spyOn(PGLiteEngine.prototype, 'executeRaw').mockImplementation(async function (this: PGLiteEngine, ...args: Parameters<RawFn>) {
    if (!done && this !== source && !Object.prototype.isPrototypeOf.call(source, this) && when(args[0])) { done = true; if (typeof add === 'string') await original.call(this, add); else add(); }
    return original.apply(this, args);
  } as RawFn);
  return () => spy.mockRestore();
}

export const refuse23514 = (claim: string) => failTargetStatement((sql, params) => /INSERT INTO "?takes"?/.test(sql) && !!params?.some(p => String(p).includes(claim)),
  Object.assign(new Error('value rejected by a check'), { code: '23514' }));
export const pageId = async (engine: PGLiteEngine, slug: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]))[0]!.id);
export const nonOwnerSees = async (engine: PGLiteEngine) => (await engine.listTakes({ excludePrivate: true })).map(t => t.claim).sort();

/** A brain with takes, and a target that a run left half filled because one take was refused. */
export async function failOnce() {
  await seedTakes(source);
  const restore = refuse23514('acme-example ships by June');
  try { await migrate(); } finally { restore(); }
  expect(currentExitCode()).toBe(1);
  _resetCliExitVerdictForTests();
}
