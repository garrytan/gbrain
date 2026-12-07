/** Protects report-only fresh-init evidence: refusals and common-mode failures never read as passes. */
import { describe, expect, test, spyOn } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { runReport } from '../../scripts/fresh-init/runner.ts';
import { readFileSync, existsSync } from 'node:fs';
import { YAML } from 'bun';
import { classify, compareRows, renderReport, importCommitted, hasSavedFact, type ProbeRow } from '../../scripts/fresh-init/report.ts';

const row = (arm: string, patch: Partial<ProbeRow> = {}): ProbeRow => ({
  arm, surface: 'cli', verb: 'get', status: 'pass', code: '0', output: 'Bicycle chain care', ms: 1, ...patch,
});
describe('fresh-init diagnostic report', () => {
  for (const finding of [2, 3, 4, 6, 7]) test(`finding ${finding} boundary control`, async () => {
    const out = mkdtempSync('/var/tmp/fresh-init-boundary-');
    const wire = (body: unknown, isError = false) => ({ isError, content: [{ type: 'text', text: JSON.stringify(body) }] });
    let checkpoint = false, polls = 0;
    const facts = [{ fact: 'Alice Example prefers green tea', entity_slug: 'people/alice-example', source: 'fresh-init diagnostic' }];
    const spawn = spyOn(Bun, 'spawn').mockImplementation(((args: string[]) => {
      const command = args[3];
      if (finding === 6 && command === 'search') checkpoint = existsSync(`${out}/report.json`) && JSON.parse(readFileSync(`${out}/report.json`, 'utf8')).rows.length >= 2;
      const refusal = finding === 7 && command === 'init';
      const body = refusal ? { code: 'unknown_flag' } : command === 'import' ? { imported: finding === 3 ? 6 : 7, total_files: 7, errors: 0, skipped: 0 } : { facts, text: 'notes/tides notes/bicycle Bicycle chain care' };
      return { stdout: new Response(JSON.stringify(body)).body, stderr: new Response(finding === 2 ? 'vector diagnostic retained' : '').body, exited: Promise.resolve(refusal || (finding === 2 && command === 'embed') ? 2 : 0) };
    }) as any);
    const connect = spyOn(Client.prototype, 'connect').mockResolvedValue(undefined);
    const close = spyOn(Client.prototype, 'close').mockResolvedValue(undefined);
    const call = spyOn(Client.prototype, 'callTool').mockImplementation((async (request: any) => {
      if (request.name === 'remember') return wire({ code: 'write_pending', request_id: 'pending-one', state: 'queued' }, true);
      if (request.name === 'get_write_request') { polls++; return wire({ state: 'committed', effects: [{ state: 'committed' }] }); }
      if (request.name === 'put_pages') return wire({ state: 'committed', terminal: true, counts: { total: 7, committed: 7, failed: 0 }, links: { state: 'committed' }, pages: Array.from({ length: 7 }, () => ({ state: 'committed' })) });
      return wire({ facts, text: 'notes/tides notes/bicycle Bicycle chain care' });
    }) as any);
    try {
      const rows = await runReport(out);
      if (finding === 2) {
        expect(rows.find(r => r.surface === 'cli' && r.verb === 'get')?.output).toContain('vector diagnostic retained');
        expect(rows.find(r => r.surface === 'cli' && r.verb === 'embed')?.status).toBe('fail');
        expect(rows.find(r => r.surface === 'cli' && r.verb === 'query')?.code).toBe('embedding_failed');
      }
      if (finding === 3) { expect(rows.find(r => r.surface === 'cli' && r.verb === 'import')?.code).toBe('import_count_6_of_7'); }
      if (finding === 4) { expect(polls).toBe(2); expect(rows.find(r => r.surface === 'mcp' && r.verb === 'remember')?.status).toBe('pass'); }
      if (finding === 6) expect(checkpoint).toBe(true);
      if (finding === 7) { expect(renderReport(rows, 1)).toContain('not run (init refused)'); expect(rows.find(r => r.surface === 'cli' && r.verb === 'query')?.status).toBe('not_run'); }
    } finally { spawn.mockRestore(); connect.mockRestore(); close.mockRestore(); call.mockRestore(); rmSync(out, { recursive: true, force: true }); }
  });
  test('finding 1 diagnostic publication cannot block the existing engine pre-gate', () => {
    const workflow = YAML.parse(readFileSync(new URL('../../.github/workflows/engine-pregate-nightly.yml', import.meta.url), 'utf8')) as any;
    const steps = workflow.jobs.pregate.steps;
    const first = steps.findIndex((s: any) => s.id === 'freshinit');
    const gate = steps.findIndex((s: any) => s.name === 'Run the engine pre-gate');
    expect(gate).toBeGreaterThan(first);
    for (const step of steps.slice(first, gate)) expect(step['continue-on-error']).toBe(true);
  });
  test('finding 5 setup validates the requested engine instead of cross-engine equality', () => {
    const rows = [row('pglite', { surface: 'setup', verb: 'init cli', output: '{"engine":"pglite"}' }), row('rust', { surface: 'setup', verb: 'init cli', output: '{"engine":"rust"}' })];
    compareRows(rows); expect(rows[1].status).toBe('pass'); expect(rows[1].comparison).toBe('engine_specific_setup');
  });
  test('committed import and remember polls keep separate notice blocks', async () => {
    const out = mkdtempSync('/var/tmp/fresh-init-notice-test-');
    const notice = { type: 'text', text: 'Informational notice: fixture receipt settled' };
    const wire = (body: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(body, null, 2) }, notice] });
    const spawn = spyOn(Bun, 'spawn').mockImplementation(((_args: unknown, opts: any) => ({
      stdout: new Response(JSON.stringify({ status: 'success', imported: 7, total_files: 7, errors: 0, skipped: 0, facts: [{ fact: 'Alice Example prefers green tea', entity_slug: 'people/alice-example', source: 'fresh-init diagnostic' }], text: 'notes/tides notes/bicycle Bicycle chain care' })).body,
      stderr: new Response('').body, exited: Promise.resolve(0),
    })) as any);
    const connect = spyOn(Client.prototype, 'connect').mockResolvedValue(undefined);
    const close = spyOn(Client.prototype, 'close').mockResolvedValue(undefined);
    let admitted = false;
    const call = spyOn(Client.prototype, 'callTool').mockImplementation((async (request: any) => {
      if (request.name === 'put_pages' && request.arguments.pages) { admitted = true; return { content: [{ type: 'text', text: JSON.stringify({ state: 'queued' }) }] }; }
      if (request.name === 'put_pages') return wire({ state: 'committed', terminal: true, counts: { total: 7, committed: 7, failed: 0 }, links: { state: 'committed' }, pages: Array.from({ length: 7 }, () => ({ state: 'committed' })) });
      if (request.name === 'remember') return { content: [{ type: 'text', text: JSON.stringify({ request_id: 'remember-one', state: 'queued' }) }] };
      if (request.name === 'get_write_request') return wire({ state: 'committed', effects: [{ state: 'committed' }] });
      return { content: [{ type: 'text', text: JSON.stringify({ text: 'notes/tides notes/bicycle Bicycle chain care', facts: [{ fact: 'Alice Example prefers green tea', entity_slug: 'people/alice-example', source: 'fresh-init diagnostic' }] }) }] };
    }) as any);
    try {
      const rows = await runReport(out);
      expect(admitted).toBe(true);
      for (const arm of ['pglite', 'rust']) for (const verb of ['import', 'remember']) {
        const result = rows.find(r => r.arm === arm && r.surface === 'mcp' && r.verb === verb)!;
        expect(result.status).toBe('pass');
        expect(JSON.parse(result.output).content).toContainEqual(notice);
      }
    } finally { spawn.mockRestore(); connect.mockRestore(); close.mockRestore(); call.mockRestore(); rmSync(out, { recursive: true, force: true }); }
  });
  test('nightly keeps the diagnostic nonblocking and publishes its evidence', () => {
    const workflow = YAML.parse(readFileSync(new URL('../../.github/workflows/engine-pregate-nightly.yml', import.meta.url), 'utf8')) as { jobs: { pregate: { steps: Array<{ id?: string; run?: string; 'continue-on-error'?: boolean; with?: Record<string, string> }> } } };
    const steps = workflow.jobs.pregate.steps;
    const diagnostic = steps.find((s: { id?: string }) => s.id === 'freshinit');
    expect(diagnostic?.['continue-on-error']).toBe(true);
    expect(diagnostic?.run).toContain('scripts/fresh-init-report.ts');
    expect(steps.some((s: { with?: Record<string, string> }) => s.with?.name === 'fresh-init-diagnostic' && s.with.path === '.context/fresh-init/')).toBe(true);
  });
  test('partial MCP imports cannot pass and wire refusals preserve codes', () => {
    expect(importCommitted({ state: 'partial', terminal: true, counts: { total: 7, committed: 6, failed: 1 }, links: { state: 'committed' } }, 7)).toBe(false);
    expect(classify(1, JSON.stringify({ isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 'engine_capability_missing' }) }] }))).toEqual({ status: 'refused', code: 'engine_capability_missing' });
  });
  test('typed refusals keep their operator code', () => {
    expect(classify(1, '{"code":"engine_capability_missing","message":"not served"}')).toEqual({ status: 'refused', code: 'engine_capability_missing' });
    expect(classify(2, '{"code":"unknown_flag"}\nusage: init')).toEqual({ status: 'refused', code: 'unknown_flag' });
    expect(classify(1, 'ordinary crash')).toEqual({ status: 'fail', code: '1' });
    expect(classify(0, '{"isError":true,"code":"engine_unsupported"}')).toEqual({ status: 'refused', code: 'engine_unsupported' });
  });
  test('recall needs the saved fact rather than a page-search echo', () => {
    expect(hasSavedFact(JSON.stringify({ facts: [], results: [{ chunk: 'Alice Example prefers green tea' }] }))).toBe(false);
    expect(hasSavedFact(JSON.stringify({ facts: [{ fact: 'Alice Example prefers green tea', entity_slug: 'people/alice-example', source: 'fresh-init diagnostic' }] }))).toBe(true);
  });
  test('equivalent generated identifiers retain their internal relationships', () => {
    const rows = [row('pglite', { output: '{"duration_s":1,"revision":"a","outcome":{"revision":"a"}}' }), row('rust', { output: '{"duration_s":2,"revision":"b","outcome":{"revision":"b"}}' })];
    compareRows(rows); expect(rows[1].comparison).toBe('equal');
    rows[1].output = '{"revision":"b","outcome":{"revision":"c"}}';
    rows[0].output = '{"revision":"a","outcome":{"revision":"a"}}';
    compareRows(rows); expect(rows[1].comparison).toBe('different');
  });
  test('identical failures on both engines remain failures', () => {
    const rows = [row('pglite', { status: 'fail' }), row('rust', { status: 'fail' })];
    compareRows(rows);
    expect(rows.map(r => r.status)).toEqual(['fail', 'fail']);
  });
  test('a failed reference cannot validate a successful candidate', () => {
    const rows = [row('pglite', { status: 'fail' }), row('rust')];
    compareRows(rows);
    expect(rows[1].comparison).toBe('reference_failed');
  });
  test('content differences remain visible; named volatile fields do not', () => {
    const rows = [row('pglite', { output: '{"created_at":"2026-01-01","body":"1.12345671"}' }), row('rust', { output: '{"created_at":"2026-02-01","body":"1.12345672"}' })];
    compareRows(rows);
    expect(rows[1].comparison).toBe('different');
    expect(rows[1].status).toBe('fail');
  });
  test('the summary names every arm, surface, verb, refusal and runtime', () => {
    const text = renderReport([row('rust', { surface: 'mcp', verb: 'import', status: 'refused', code: 'engine_capability_missing' })], 1234);
    expect(text).toContain('| rust | mcp | import | refused(engine_capability_missing) |');
    expect(text).toContain('1.23');
    expect(text).toContain('Report only');
  });
});
