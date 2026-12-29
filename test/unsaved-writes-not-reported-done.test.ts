/**
 * A write the database refused is not reported as done (the callers of test/e2e/leaked-read-only-session-postgres.test.ts,
 * with the refusal injected so they run on PGLite), and every write PostgresEngine sends on its pool keeps the
 * read-only retry (#7183).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { LAST_GLOBAL_AT_KEY } from '../src/core/cycle.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { enrichEntity } from '../src/core/enrichment-service.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importCodeFile } from '../src/core/import-file.ts';
import { GLOBAL_MAINTENANCE_PROGRESS_KEY, makeAutopilotGlobalMaintenanceHandler } from '../src/core/minions/handlers/autopilot-global-maintenance.ts';
import { drainProjections } from '../src/core/page-state/projections.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { waitFor } from './helpers/wait-for.ts';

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

  const vectors = async () => (await engine.executeRaw('SELECT id FROM content_chunks WHERE embedding IS NOT NULL')).length;
  let bought = 0;
  beforeEach(async () => {
    bought = 0;
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'sk-test' } });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => { bought += values.length; return { values, embeddings: values.map(() => Array.from({ length: 1536 }, () => 0.1)), usage: { tokens: 1 }, warnings: [] }; }) as never);
    await engine.executeRaw(`CREATE FUNCTION refuse_edge() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'cannot execute INSERT in a read-only transaction' USING ERRCODE='25006'; END $f$`);
    await engine.executeRaw('CREATE TRIGGER refuse_edge BEFORE INSERT ON code_edges_symbol FOR EACH ROW EXECUTE FUNCTION refuse_edge()');
  });
  const acceptEdges = () => engine.executeRaw('DROP FUNCTION IF EXISTS refuse_edge() CASCADE');
  afterEach(async () => { __setEmbedTransportForTests(null); resetGateway(); await acceptEdges(); });
  /** Imports the file while its call graph is refused: the import fails, the page and the vectors just bought stay. */
  const importRefused = async () => {
    await expect(importCodeFile(engine, 'src/x.ts', code, {})).rejects.toMatchObject({ code: '25006' });
    expect(await engine.getPage('src-x-ts')).not.toBeNull();
    expect(await edges()).toBe(0);
    expect(bought).toBeGreaterThan(0);
    expect(await vectors()).toBe(bought);
    return bought;
  };

  test('a refused call graph fails the import and keeps the page, and the next import writes the graph and buys nothing', async () => {
    const paid = await importRefused();
    await expect(importCodeFile(engine, 'src/x.ts', code, {})).rejects.toMatchObject({ code: '25006' });
    await acceptEdges();
    expect((await importCodeFile(engine, 'src/x.ts', code, {})).status).toBe('imported');
    expect(await edges()).toBe(1);
    expect((await importCodeFile(engine, 'src/x.ts', code, {})).status).toBe('skipped');
    expect([bought, await vectors()]).toEqual([paid, paid]);
    expect(await engine.executeRaw('SELECT id FROM page_versions')).toEqual([]);
  });

  for (const force of [false, true]) {
    test(`an import without embedding calls${force ? ', forced,' : ''} writes the missing graph and keeps vectors whose input hash is unknown`, async () => {
      const paid = await importRefused();
      await engine.executeRaw('UPDATE content_chunks SET embedding_input_hash=NULL');
      await acceptEdges();
      expect((await importCodeFile(engine, 'src/x.ts', code, { noEmbed: true, force })).status).toBe('imported');
      expect([await edges(), bought, await vectors()]).toEqual([1, paid, paid]);
      expect((await importCodeFile(engine, 'src/x.ts', code, {})).status).toBe('skipped');
    });
  }

  test('a prepared import writes the missing graph and keeps every vector', async () => {
    const paid = await importRefused();
    await engine.executeRaw("UPDATE content_chunks SET embedding_input_hash=NULL");
    await engine.executeRaw("UPDATE pages SET contextual_retrieval_mode='title'");
    await acceptEdges();
    const chunks = () => engine.executeRaw('SELECT id FROM content_chunks ORDER BY id');
    const before = await chunks();
    const result = await importCodeFile(engine, 'src/x.ts', code, { noEmbed: true, prepare: async ready => {
      expect(ready.noop).toBe(false);
      await engine.transaction(tx => ready.apply(tx));
      return ready.result as never;
    } });
    expect(result.status).toBe('imported');
    expect([await edges(), await vectors(), await chunks()]).toEqual([1, paid, before]);
    expect((await importCodeFile(engine, 'src/x.ts', code, {})).status).toBe('skipped');
  });

  test('a page without its graph keeps its content hash, so a purge still blocks the same file', async () => {
    await importRefused();
    const hash = async () => (await engine.getPage('src-x-ts'))!.content_hash;
    const stored = await hash();
    await acceptEdges();
    await importCodeFile(engine, 'src/x.ts', code, { noEmbed: true, force: true });
    expect(await hash()).toBe(stored);
    expect(await engine.executeRaw("SELECT key FROM config WHERE key LIKE 'code_graph.%'")).toEqual([]);
  });

  test('a config table nobody can write costs neither a healthy import nor the vectors of one without its graph', async () => {
    await engine.executeRaw(`CREATE FUNCTION refuse_config() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'canceling statement due to lock timeout' USING ERRCODE='55P03'; END $f$`);
    await engine.executeRaw('CREATE TRIGGER refuse_config BEFORE INSERT OR UPDATE OR DELETE ON config FOR EACH STATEMENT EXECUTE FUNCTION refuse_config()');
    try {
      const paid = await importRefused();
      await acceptEdges();
      expect((await importCodeFile(engine, 'src/y.ts', code, {})).status).toBe('imported');
      expect(await edges()).toBe(1);
      expect((await importCodeFile(engine, 'src/x.ts', code, {})).status).toBe('skipped');
      expect((await importCodeFile(engine, 'src/x.ts', code, { noEmbed: true, force: true })).status).toBe('imported');
      expect([await edges(), await vectors(), bought]).toEqual([2, 2 * paid, 2 * paid]);
    } finally { await engine.executeRaw('DROP FUNCTION refuse_config() CASCADE'); }
  });

  for (const rebuilt of [false, true]) test(`changing the page in between${rebuilt ? ', with a refused rebuild,' : ''} does not hide the missing graph`, async () => {
    const paid = await importRefused();
    await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"note":"x"}'::jsonb WHERE slug='src-x-ts'`);
    if (rebuilt) await drainProjections(engine);
    await acceptEdges();
    expect((await importCodeFile(engine, 'src/x.ts', code, { noEmbed: true })).status).toBe('imported');
    expect([await edges(), bought, await vectors()]).toEqual([1, paid, paid]);
    expect((await importCodeFile(engine, 'src/x.ts', code, {})).status).toBe('skipped');
  });

  test('a changed file replaces its call graph', async () => {
    await acceptEdges();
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
  const worker = (saveMaxWaitMs = 0) => makeAutopilotGlobalMaintenanceHandler(engine, { runCycle: runCycle as never, saveRetryDelaysMs: [0], saveMaxWaitMs });
  const run = (attempt = 0, handler = worker()) => handler({ id: 1, attempts_made: attempt,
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
    expect(await run(1)).toMatchObject({ status: 'ok' });
    expect(ran).toEqual(['orphans', 'purge']);
    expect(await engine.getConfig(LAST_GLOBAL_AT_KEY)).not.toBeNull();
  });

  test('progress that could not be saved at all is known to the next job of the same worker', async () => {
    let refuse = true;
    refuseConfig((key, value) => key === GLOBAL_MAINTENANCE_PROGRESS_KEY && refuse && !(JSON.parse(value).running_phase === 'orphans'));
    const handler = worker();
    await expect(run(0, handler)).rejects.toMatchObject({ code: '25006' });
    expect(JSON.parse((await engine.getConfig(GLOBAL_MAINTENANCE_PROGRESS_KEY))!).running_phase).toBe('orphans');
    refuse = false;
    expect(await run(1, handler)).toMatchObject({ status: 'ok' });
    expect(ran).toEqual(['orphans', 'purge']);
    expect(await engine.getConfig(LAST_GLOBAL_AT_KEY)).not.toBeNull();
  });

  test('a job that ran a phase keeps trying to save it, so a worker started for the next job repeats nothing', async () => {
    let refusals = 0;
    refuseConfig((key, value) => ((key === GLOBAL_MAINTENANCE_PROGRESS_KEY && JSON.parse(value).running_phase !== 'orphans') || key === LAST_GLOBAL_AT_KEY) && refusals++ < 20);
    expect(await run(0, worker(60_000))).toMatchObject({ status: 'ok' });
    expect(refusals).toBeGreaterThan(20);
    expect(ran).toEqual(['orphans', 'purge']);
    expect(await engine.getConfig(LAST_GLOBAL_AT_KEY)).not.toBeNull();
  });

  test('a job stopped while it waits to save ends at once', async () => {
    refuseConfig((key, value) => key === GLOBAL_MAINTENANCE_PROGRESS_KEY && JSON.parse(value).running_phase === 'purge');
    const stop = new AbortController();
    const handler = makeAutopilotGlobalMaintenanceHandler(engine, { runCycle: runCycle as never, saveRetryDelaysMs: [600_000] });
    const job = handler({ id: 1, attempts_made: 0, signal: stop.signal, data: { repoPath: '/tmp', phases: ['orphans', 'purge'] } } as never);
    await waitFor(async () => ran.length === 1, { timeoutMs: 10_000, label: 'orphans ran' });
    stop.abort();
    await expect(job).rejects.toMatchObject({ code: '25006' });
    expect(ran).toEqual(['orphans']);
  });

  test('saving may use the time before the deadline in which no phase starts', async () => {
    const now = Date.now();
    let clock = now;
    spies.push(spyOn(Date, 'now').mockImplementation(() => clock));
    let refusals = 0;
    refuseConfig((key, value) => { if ((key !== GLOBAL_MAINTENANCE_PROGRESS_KEY || JSON.parse(value).running_phase !== 'orphans') && refusals < 6) { refusals++; clock += 6_000; return true; } return false; });
    const handler = makeAutopilotGlobalMaintenanceHandler(engine, { runCycle: runCycle as never, saveRetryDelaysMs: [0] });
    const job = { id: 1, attempts_made: 0, deadlineAtMs: now + 64_000, data: { repoPath: '/tmp', phases: ['orphans', 'purge'] } };
    expect(await handler(job as never)).toMatchObject({ status: 'partial', report: { resume_phase: 'purge' } });
    clock += 3_600_000;
    expect(await run(1)).toMatchObject({ status: 'ok' });
    expect(ran).toEqual(['orphans', 'purge']);
  });

  test('a phase the saving left no time for waits for the next job', async () => {
    const now = Date.now();
    await engine.setConfig(GLOBAL_MAINTENANCE_PROGRESS_KEY, JSON.stringify({ durations: { purge: 100_000 } }));
    let clock = now;
    spies.push(spyOn(Date, 'now').mockImplementation(() => clock));
    refuseConfig((key, value) => { if (key === GLOBAL_MAINTENANCE_PROGRESS_KEY && JSON.parse(value).running_phase === 'purge' && clock === now) { clock += 60_000; return true; } return false; });
    const result = await worker(1)({ id: 1, attempts_made: 0, deadlineAtMs: now + 200_000, data: { repoPath: '/tmp', phases: ['orphans', 'purge'] } } as never);
    expect(result).toMatchObject({ status: 'partial', report: { reason: 'deadline', resume_phase: 'purge' } });
    expect(ran).toEqual(['orphans']);
    const saved = JSON.parse((await engine.getConfig(GLOBAL_MAINTENANCE_PROGRESS_KEY))!);
    expect([saved.next_phase, saved.running_phase]).toEqual(['purge', undefined]);
  });

  test('a row another process saved since wins over progress this worker could not save', async () => {
    let refuse = true;
    refuseConfig((key, value) => key === GLOBAL_MAINTENANCE_PROGRESS_KEY && refuse && !(JSON.parse(value).running_phase === 'orphans'));
    const handler = worker();
    await expect(run(0, handler)).rejects.toMatchObject({ code: '25006' });
    refuse = false;
    await engine.setConfig(GLOBAL_MAINTENANCE_PROGRESS_KEY, '{}');
    await run(1, handler);
    expect(ran).toEqual(['orphans', 'orphans', 'purge']);
  });

  test('a phase that killed a job is counted once when no later phase starts', async () => {
    await engine.setConfig(GLOBAL_MAINTENANCE_PROGRESS_KEY, JSON.stringify({ next_phase: 'purge', running_phase: 'purge', running_job: 'other', pass_id: 'p' }));
    await run();
    const saved = JSON.parse((await engine.getConfig(GLOBAL_MAINTENANCE_PROGRESS_KEY))!);
    expect([saved.timeouts.purge.count, saved.running_phase, saved.skip_this_pass]).toEqual([1, undefined, []]);
  });

  test('a save that fails twice in a row is tried again, and the pass finishes', async () => {
    let failures = 2;
    refuseConfig((key, value) => key === GLOBAL_MAINTENANCE_PROGRESS_KEY && JSON.parse(value).running_phase === 'purge' && failures-- > 0);
    expect(await run()).toMatchObject({ status: 'ok' });
    expect(ran).toEqual(['orphans', 'purge']);
    expect(await engine.getConfig(LAST_GLOBAL_AT_KEY)).not.toBeNull();
  });

  test('a job that dies in a phase leaves the cursor there: the next job repeats no finished phase', async () => {
    const died = makeAutopilotGlobalMaintenanceHandler(engine, { runCycle: (async (e: unknown, o: { phases: string[] }) => {
      if (o.phases[0] === 'purge') return new Promise(() => undefined);
      return runCycle(e, o);
    }) as never })({ id: 1, attempts_made: 0, data: { repoPath: '/tmp', phases: ['orphans', 'purge', 'embed'] } } as never);
    void died;
    await waitFor(async () => JSON.parse((await engine.getConfig(GLOBAL_MAINTENANCE_PROGRESS_KEY)) ?? '{}').running_phase === 'purge', { timeoutMs: 10_000, label: 'purge started' });
    await makeAutopilotGlobalMaintenanceHandler(engine, { runCycle: runCycle as never })({ id: 1, attempts_made: 1, data: { repoPath: '/tmp', phases: ['orphans', 'purge', 'embed'] } } as never);
    expect(ran).toEqual(['orphans', 'embed']);
  });

  test('a progress row that cannot be read stops the job instead of starting the pass again', async () => {
    await engine.setConfig(GLOBAL_MAINTENANCE_PROGRESS_KEY, JSON.stringify({ next_phase: 'purge' }));
    const original = engine.getConfig.bind(engine);
    const spy = spyOn(engine, 'getConfig').mockImplementation(async key => { if (key === GLOBAL_MAINTENANCE_PROGRESS_KEY) throw new Error('connection lost'); return original(key); });
    spies.push(spy);
    await expect(run()).rejects.toThrow('connection lost');
    expect(ran).toEqual([]);
    spy.mockRestore();
    expect(JSON.parse((await engine.getConfig(GLOBAL_MAINTENANCE_PROGRESS_KEY))!)).toEqual({ next_phase: 'purge' });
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
  /** Runs only inside a transaction (ops/chronicle.ts), which is read-write already; rerun alone, its second write could fail after the first was stored. */
  const IN_TRANSACTION_ONLY = ['mergeOntologyFact'];
  /** Every tagged-template write outside `this.autocommit(...)`, as `member: statement`. */
  function unprotected(source: string): string[] {
    const found: string[] = [];
    let member = '';
    for (const line of source.replace(/`\s*\n\s*/g, '`').split('\n')) {
      member = /^ {2}(?:private |protected |async |get )*(\w+)(?:<[^(]*>)?\(/.exec(line)?.[1] ?? member;
      if (/\bsql(?:<[^`]*>)?`/.test(line) && WRITE.test(line) && !line.includes('this.autocommit(') && !IN_TRANSACTION_ONLY.includes(member)) found.push(`${member}: ${line.trim().slice(0, 80)}`);
    }
    return found;
  }

  test('the scan sees a write on the bare pool', () => {
    expect(unprotected('  async bad(): Promise<void> {\n    await this.sql`\n      INSERT INTO t VALUES (1)`;\n  }')).toHaveLength(1);
    expect(unprotected('  async good(): Promise<void> {\n    await this.autocommit(async sql => await sql`\n      INSERT INTO t VALUES (1)`);\n  }')).toEqual([]);
  });

  test('all go through the read-only retry', () => {
    // test-reads-source-ok[structural]: a write that skips the retry works on every connection but a leaked read-only one, so no behavior test finds a new one.
    expect(unprotected(readFileSync(new URL('../src/core/postgres-engine.ts', import.meta.url), 'utf8'))).toEqual([]);
  });
});
