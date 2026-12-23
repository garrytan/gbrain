/**
 * A write the database refused is not reported as done (the callers of test/e2e/leaked-read-only-session-postgres.test.ts,
 * with the refusal injected so they run on PGLite), and every write PostgresEngine sends on its pool keeps the
 * read-only retry (#7183).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { LAST_GLOBAL_AT_KEY } from '../src/core/cycle.ts';
import { enrichEntity } from '../src/core/enrichment-service.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importCodeFile } from '../src/core/import-file.ts';
import { GLOBAL_MAINTENANCE_PROGRESS_KEY, makeAutopilotGlobalMaintenanceHandler } from '../src/core/minions/handlers/autopilot-global-maintenance.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const refusal = () => Object.assign(new Error('cannot execute INSERT in a read-only transaction'), { code: '25006' });
let engine: PGLiteEngine;
let schemaVersion: string;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  schemaVersion = (await engine.getConfig('version'))!;
}, 60_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); await engine.setConfig('version', schemaVersion); });
const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });

describe('importCodeFile', () => {
  const code = 'export function alpha() { return beta(); }\n\nexport function beta() { return 1; }\n';
  const edges = async () => (await engine.executeRaw('SELECT id FROM code_edges_symbol')).length;

  test('a refused call graph fails the file and leaves no page, so the next import is not skipped', async () => {
    const spy = spyOn(PGLiteEngine.prototype, 'addCodeEdges').mockRejectedValue(refusal());
    spies.push(spy);
    await expect(importCodeFile(engine, 'src/x.ts', code, { noEmbed: true })).rejects.toMatchObject({ code: '25006' });
    expect(spy).toHaveBeenCalled();
    expect(await engine.getPage('src-x-ts')).toBeNull();
    spy.mockRestore();
    expect((await importCodeFile(engine, 'src/x.ts', code, { noEmbed: true })).status).toBe('imported');
    expect(await edges()).toBe(1);
  });

  test('a changed file replaces its call graph', async () => {
    await importCodeFile(engine, 'src/x.ts', code, { noEmbed: true });
    await importCodeFile(engine, 'src/x.ts', code.replaceAll('beta', 'gamma'), { noEmbed: true });
    expect(await engine.executeRaw('SELECT to_symbol_qualified AS callee FROM code_edges_symbol')).toEqual([{ callee: 'gamma' }]);
  });
});

describe('enrichEntity', () => {
  const request = { entityName: 'Alice Example', entityType: 'person' as const, context: 'met', sourceSlug: 'notes/a' };

  test('a link refused as read-only stops the run', async () => {
    await engine.putPage('notes/a', { type: 'note', title: 'a', compiled_truth: 'a' });
    spies.push(spyOn(engine, 'addLink').mockRejectedValue(refusal()));
    await expect(enrichEntity(engine, request)).rejects.toMatchObject({ code: '25006' });
  });

  test('a missing source page still leaves an entity without a link', async () => {
    expect(await enrichEntity(engine, { ...request, sourceSlug: 'notes/missing' })).toMatchObject({ action: 'created', backlinkCreated: false });
  });
});

describe('autopilot-global-maintenance', () => {
  const ran: string[] = [];
  const runCycle = async (_engine: unknown, opts: { phases: string[] }) => {
    ran.push(...opts.phases);
    return { schema_version: '1', timestamp: '', duration_ms: 1, status: 'ok', brain_dir: null, totals: {},
      phases: opts.phases.map(phase => ({ phase, status: 'ok', duration_ms: 1, summary: '', details: {} })) };
  };
  const run = () => makeAutopilotGlobalMaintenanceHandler(engine, { runCycle: runCycle as never })({ id: 1, attempts_made: 0,
    data: { repoPath: '/tmp', phases: ['orphans', 'purge'] } } as never) as Promise<any>;
  /** Refuses the setConfig calls `refuses` picks. */
  const refuseConfig = (refuses: (key: string, value: string) => boolean) => {
    const original = engine.setConfig.bind(engine);
    spies.push(spyOn(engine, 'setConfig').mockImplementation(async (key, value) => { if (refuses(key, value)) throw refusal(); return original(key, value); }));
  };
  beforeEach(() => { ran.length = 0; });

  test('starts no phase when its progress cannot be saved', async () => {
    refuseConfig(key => key === GLOBAL_MAINTENANCE_PROGRESS_KEY);
    await expect(run()).rejects.toMatchObject({ code: '25006' });
    expect(ran).toEqual([]);
  });

  test('stops before the next phase when progress stops being saved, and the next job resumes', async () => {
    let refuse = true;
    refuseConfig((key, value) => key === GLOBAL_MAINTENANCE_PROGRESS_KEY && refuse && JSON.parse(value).running_phase === 'purge');
    await expect(run()).rejects.toMatchObject({ code: '25006' });
    expect(ran).toEqual(['orphans']);
    refuse = false;
    await run();
    expect(ran).toEqual(['orphans', 'purge']);
  });

  test('is partial, not ok, when the finished pass cannot be stamped', async () => {
    refuseConfig(key => key === LAST_GLOBAL_AT_KEY);
    const result = await run();
    expect(ran).toEqual(['orphans', 'purge']);
    expect(result).toMatchObject({ status: 'partial', partial: true, report: { reason: 'stamp_write_failed', progress_write_failed: refusal().message } });
  });

  test('is partial when the last progress row cannot be saved', async () => {
    refuseConfig((key, value) => key === GLOBAL_MAINTENANCE_PROGRESS_KEY && !JSON.parse(value).running_phase);
    expect(await run()).toMatchObject({ status: 'partial', partial: true, report: { reason: 'stamp_write_failed' } });
  });

  test('is ok when everything was saved', async () => {
    const result = await run();
    expect(result).toMatchObject({ status: 'ok', partial: false });
    expect(result.report.progress_write_failed).toBeUndefined();
    expect(await engine.getConfig(LAST_GLOBAL_AT_KEY)).not.toBeNull();
  });
});

describe('PostgresEngine writes on its pool', () => {
  const WRITE = /`\s*(?:INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CREATE|ALTER|DROP)\b/;
  /** Members whose tagged writes run only on a transaction handle. */
  const IN_TRANSACTION = new Set(['mergeOntologyFact']);

  /** Every tagged-template write outside `this.autocommit(...)`, as `member: statement`. */
  function unprotected(source: string): string[] {
    const found: string[] = [];
    let member = '';
    for (const line of source.replace(/`\s*\n\s*/g, '`').split('\n')) {
      member = /^ {2}(?:private |protected |async |get )*(\w+)(?:<[^(]*>)?\(/.exec(line)?.[1] ?? member;
      if (/\bsql(?:<[^`]*>)?`/.test(line) && WRITE.test(line) && !line.includes('this.autocommit(') && !IN_TRANSACTION.has(member)) found.push(`${member}: ${line.trim().slice(0, 80)}`);
    }
    return found;
  }

  test('the scan sees a write on the bare pool', () => {
    expect(unprotected('  async bad(): Promise<void> {\n    await this.sql`\n      INSERT INTO t VALUES (1)`;\n  }')).toHaveLength(1);
    expect(unprotected('  async good(): Promise<void> {\n    await this.autocommit(async sql => await sql`\n      INSERT INTO t VALUES (1)`);\n  }')).toEqual([]);
  });

  test('all go through the read-only retry or a transaction', () => {
    expect(unprotected(readFileSync(new URL('../src/core/postgres-engine.ts', import.meta.url), 'utf8'))).toEqual([]);
  });
});
