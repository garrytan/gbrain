/**
 * #11646: a search whose held-file read is refused by the engine (`engine_capability_missing`,
 * the Rust engine's raw-SQL refusal) must surface the refusal, not report 0 held files.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { withEnv } from './helpers/with-env.ts';

const search = operations.find(op => op.name === 'search')!;
const home = mkdtempSync(join(tmpdir(), 'gbrain-held-refusal-'));
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
  await engine.setConfig('search.mcp_keyword_only', 'true');
}, 120_000);

afterAll(async () => { await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });

test('search surfaces a capability refusal of the held-file read', () => withEnv({ GBRAIN_HOME: home }, async () => {
  const target = engine as unknown as { executeRaw: (this: unknown, sql: string, params?: unknown[]) => Promise<unknown> };
  const inherited = Object.getPrototypeOf(engine).executeRaw as typeof target.executeRaw;
  target.executeRaw = function (sql, params) {
    if (Array.isArray(params) && params[0] === 'sync-hold-summary') return Promise.reject(Object.assign(new Error('raw sql refused'), { code: 'engine_capability_missing' }));
    return inherited.call(this, sql, params);
  };
  const ctx = {
    engine, config: { engine: engine.kind, embedding_disabled: true }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false,
    emitNotice: () => {}, emitResponseMeta: () => {},
  } as unknown as OperationContext;
  let outcome: { ok: true } | { ok: false; code: unknown };
  try { await search.handler(ctx, { query: 'quarterly widget roadmap' }); outcome = { ok: true }; }
  catch (err) { outcome = { ok: false, code: (err as { code?: unknown }).code }; }
  finally { delete (target as Partial<typeof target>).executeRaw; }
  expect(outcome).toEqual({ ok: false, code: 'engine_capability_missing' });
}));
