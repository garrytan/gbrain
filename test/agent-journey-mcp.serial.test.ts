/**
 * Lane H1a (Tier 1): the keyless MCP journey over stdio (split from test/agent-journey.serial.test.ts, GST-3002).
 *
 *   serve --surface verbs   remember/recall with no degraded notice (keyless on purpose); a brain missing the key it is
 *                           configured to use gets the degraded notice as a separate prefixed block + _meta.gbrain_notices;
 *                           a caller mistake → one-block envelope whose fix runs; a second serve on the locked brain
 *                           completes the handshake in status-only mode naming the owner
 *   serve --surface full    search with no degraded notice (with one on the missing-key brain), list_pages caller
 *                           mistake → fix
 *   doctor --json           health >= 90 with capped_by
 *
 * Machine timings (init, initialize, first remember, first recall) are printed and written to
 * .context/agent-journey-timings.json for Lane I. Wire goldens: test/fixtures/agent-contract/v1/journey/.
 *
 * Serial: real subprocesses and PGLite datastores in temp homes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  REPO, body, call, expectOneBlockError, gb, journeyGolden, mcp, noticeBlocks, oneDocument, NOTICE_PREFIX, type McpSession,
} from './helpers/agent-journey.ts';
import { MARKER, MISSING_KEY_INIT, PAGES, QUIET_ONBOARDING, expectHealthy, writeNotes, type DoctorReport } from './helpers/agent-journey-h1a.ts';

const timings: Record<string, number> = {};

describe('H1a keyless MCP journey (stdio)', () => {
  let home = '';
  /** An embedding model configured, its provider key absent: search is keyword-only by accident, so it is degraded. */
  let missingKeyHome = '';
  const open: McpSession[] = [];

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-journey-mcp-'));
    const init = await gb(home, ['init', '--pglite', '--no-embedding', '--json'], { timeoutMs: 120_000 });
    expect(init.exitCode).toBe(0);
    timings.init_ms = init.ms;
    expect((await gb(home, ['import', writeNotes(home), '--no-embed', '--json'], { timeoutMs: 120_000 })).exitCode).toBe(0);
    missingKeyHome = mkdtempSync(join(tmpdir(), 'gbrain-journey-mcp-missing-key-'));
    expect((await gb(missingKeyHome, MISSING_KEY_INIT, { timeoutMs: 120_000 })).exitCode).toBe(0);
    expect((await gb(missingKeyHome, ['import', writeNotes(missingKeyHome), '--no-embed', '--json'], { timeoutMs: 120_000 })).exitCode).toBe(0);
  }, 300_000);

  afterAll(async () => {
    for (const s of open) await s.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(missingKeyHome, { recursive: true, force: true });
    try {
      mkdirSync(join(REPO, '.context'), { recursive: true });
      writeFileSync(join(REPO, '.context', 'agent-journey-timings.json'), `${JSON.stringify({ recorded_at: new Date().toISOString(), ...timings }, null, 2)}\n`);
    } catch { /* timings are informational */ }
    console.log(`[agent-journey] machine timings (ms): ${JSON.stringify(timings)}`);
  });

  test('surface verbs: remember/recall, the degraded notice block only for a missing key, a caller mistake with a runnable fix, status-only second serve', async () => {
    const verbs = await mcp(home, ['--surface', 'verbs'], { env: QUIET_ONBOARDING });
    open.push(verbs);
    timings.initialize_ms = verbs.initMs;
    const tools = (await verbs.client.listTools()).tools.map(t => t.name);
    expect(tools).toEqual(expect.arrayContaining(['remember', 'recall', 'forget']));
    expect(tools).not.toContain('get_health');
    expect(verbs.client.getInstructions()).toContain('recall');

    let t0 = performance.now();
    const remembered = await call(verbs, 'remember', { fact: `${MARKER} is the install-check fact`, provenance: 'install-check' });
    timings.first_remember_ms = Math.round(performance.now() - t0);
    expect(remembered.isError, JSON.stringify(remembered).slice(0, 1000)).toBeFalsy();

    t0 = performance.now();
    const recalled = await call(verbs, 'recall', { query: MARKER });
    timings.first_recall_ms = Math.round(performance.now() - t0);
    expect(recalled.isError).toBeFalsy();
    const text0 = recalled.content[0].text;
    expect(text0.startsWith(NOTICE_PREFIX)).toBe(false);
    const result = body(recalled);
    expect(JSON.stringify(result)).toContain(MARKER);
    // The imported pages, plus memory/unattributed: a fact remembered without an entity is a row of its fence (GBRA-190 G4).
    expect(result.results.length).toBe(PAGES + 1);
    // Keyless on purpose: keyword-only is how this brain was set up, not a degraded result, so no degraded notice.
    // A recall that passes only `query` ranks its facts by that query (#10225), so it carries no notice at all.
    expect(noticeBlocks(recalled)).toEqual([]);
    expect(recalled._meta?.gbrain_notices).toBeUndefined();
    expect(result.facts_order).toBe('relevance');

    // A brain missing the key it is configured to use still gets the degraded notice: its own prefixed block
    // (the model sees it), mirrored in _meta.
    const missingKey = await mcp(missingKeyHome, ['--surface', 'verbs'], { env: QUIET_ONBOARDING });
    open.push(missingKey);
    const degraded = await call(missingKey, 'recall', { query: MARKER });
    expect(degraded.isError).toBeFalsy();
    expect(degraded.content[0].text.startsWith(NOTICE_PREFIX)).toBe(false);
    expect(JSON.stringify(body(degraded))).toContain(MARKER);
    const blocks = noticeBlocks(degraded);
    expect(blocks.map(b => b.split('\n')[0])).toEqual(['[gbrain notice degraded_recall kind=degraded]']);
    expect(blocks[0]).toContain('never as "the brain has nothing on this"');
    expect(degraded._meta?.gbrain_notices?.map((n: { code: string }) => n.code)).toEqual(['degraded_recall']);
    journeyGolden('recall-degraded.json', degraded, { home: missingKeyHome });
    await missingKey.close();

    // Caller mistake: one block, an envelope with a fix the agent runs as given.
    const mistake = await call(verbs, 'recall', { query: MARKER, limit: 'abc' });
    const env = expectOneBlockError(mistake, 'recall limit:"abc"');
    expect(env).toMatchObject({ error: 'invalid_params', code: 'invalid_params', class: 'caller', retryable: false });
    expect(env.fix.next).toBe('run');
    expect(env.fix.mcp).toEqual({ tool: 'recall', arguments: { query: MARKER, limit: 10 } });
    expect(env.suggestion).toContain('recall');
    journeyGolden('caller-mistake.json', mistake, { home });
    const fixed = await call(verbs, env.fix.mcp.tool, env.fix.mcp.arguments);
    expect(fixed.isError).toBeFalsy();
    expect(JSON.stringify(body(fixed))).toContain(MARKER);

    // F4: a second serve on the locked brain completes the handshake with gbrain_status naming the owner.
    const second = await mcp(home, []);
    open.push(second);
    expect(second.client.getInstructions()).toContain('STATUS-ONLY MODE');
    expect((await second.client.listTools()).tools.map(t => t.name)).toEqual(['gbrain_status']);
    const statusResult = await call(second, 'gbrain_status');
    const status = body(statusResult);
    expect(status).toMatchObject({ status: 'unavailable', reason: 'lock_held' });
    expect(status.lock_owner).toMatchObject({ pid: verbs.pid, transport: 'stdio' });
    expect(status.why).toContain(`PID ${verbs.pid}`);
    expect(status.fix.next).toBe('tell_user_to_run');
    expect(status.user_message).toBeTruthy();
    journeyGolden('status-only-lock-held.json', statusResult, { home, pids: [verbs.pid] });
    const refused = await call(second, 'recall', { query: MARKER });
    expect(expectOneBlockError(refused, 'recall on a status-only serve').code).toBe('serve_status_only');
    await second.close();
    await verbs.close();
  }, 240_000);

  test('surface full: search carries the degraded notice only for a missing key; a list_pages caller mistake carries a fix that runs', async () => {
    const full = await mcp(home, ['--surface', 'full'], { env: QUIET_ONBOARDING });
    open.push(full);
    const tools = (await full.client.listTools()).tools.map(t => t.name);
    expect(tools).toEqual(expect.arrayContaining(['search', 'query', 'list_pages', 'get_page', 'recall']));
    const found = await call(full, 'search', { query: MARKER });
    expect(found.isError).toBeFalsy();
    expect(Array.isArray(body(found))).toBe(true);
    expect(JSON.stringify(body(found))).toContain(MARKER);
    expect(noticeBlocks(found).map(b => b.split('\n')[0])).toEqual([]);
    expect((found._meta?.gbrain_notices ?? []).map((n: { code: string }) => n.code)).not.toContain('degraded_recall');

    const missingKey = await mcp(missingKeyHome, ['--surface', 'full'], { env: QUIET_ONBOARDING });
    open.push(missingKey);
    const degraded = await call(missingKey, 'search', { query: MARKER });
    expect(degraded.isError).toBeFalsy();
    expect(JSON.stringify(body(degraded))).toContain(MARKER);
    expect(noticeBlocks(degraded).map(b => b.split('\n')[0])).toEqual(['[gbrain notice degraded_recall kind=degraded]']);
    expect(degraded._meta?.gbrain_notices?.[0]?.code).toBe('degraded_recall');
    await missingKey.close();

    const mistake = await call(full, 'list_pages', { sort: 'bogus', limit: 2 });
    const env = expectOneBlockError(mistake, 'list_pages sort:"bogus"');
    expect(env.code).toBe('invalid_params');
    expect(env.fix).toMatchObject({ next: 'run', mcp: { tool: 'list_pages', arguments: { limit: 2 } } });
    const listed = await call(full, env.fix.mcp.tool, env.fix.mcp.arguments);
    expect(listed.isError).toBeFalsy();

    // A missing required param names the param; there is no value to invent, so no fix.
    const missing = expectOneBlockError(await call(full, 'get_page', {}), 'get_page {}');
    expect(missing.code).toBe('invalid_params');
    expect(missing.message).toContain('slug');
    await full.close();
  }, 240_000);

  test('the brain stays healthy after the MCP session: health >= 90 with capped_by', async () => {
    const r = await gb(home, ['doctor', '--json'], { timeoutMs: 120_000 });
    expect(r.exitCode).toBe(0);
    expectHealthy(oneDocument(r, 'doctor --json (after MCP)') as DoctorReport, 'after MCP');
    expect(timings.initialize_ms).toBeLessThan(30_000);
    expect(timings.first_recall_ms).toBeLessThan(30_000);
  }, 150_000);
});
