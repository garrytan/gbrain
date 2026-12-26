/**
 * Lane H1b (Tier 2), rows 5 and 6 of the H1b list in test/agent-journey-tier2.serial.test.ts: `--surface starter` lists a
 * subset of full and its instructions name only listed tools; a read-only grant over HTTP lists only read tools and
 * refuses a write as one insufficient_scope block naming the host-side fix.
 *
 * Existing lane coverage this builds on: F1 test/mcp-initialize-instructions.test.ts, F6 test/mcp-notice-channels.test.ts,
 * A2 test/callable-predicate.test.ts, B5 test/scope-denial-contract.test.ts.
 *
 * Serial: real subprocesses, PGLite locks, an HTTP port.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { operations } from '../src/core/operations.ts';
import { body, call, expectOneBlockError, fixtureBrain, gb, journeyEnv, mcp } from './helpers/agent-journey.ts';
import { MARKER, writeNotes } from './helpers/agent-journey-tier2.ts';
import { startServeHttp, type ServeHttp } from './helpers/serve-http.ts';

describe('H1b: --surface starter', () => {
  let home = '';
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-tier2-starter-'));
    await fixtureBrain(home);
    expect((await gb(home, ['import', writeNotes(join(home, 'notes'), 2), '--no-embed', '--json'])).exitCode).toBe(0);
  }, 300_000);
  afterAll(() => { rmSync(home, { recursive: true, force: true }); });

  test('a subset of full; instructions name only listed tools; listed tools answer, unlisted ones are one-block errors', async () => {
    const full = await mcp(home, ['--surface', 'full']);
    const fullTools = new Set((await full.client.listTools()).tools.map(t => t.name));
    await full.close();
    const starter = await mcp(home, ['--surface', 'starter']);
    try {
      const tools = (await starter.client.listTools()).tools.map(t => t.name);
      expect(tools.length).toBeGreaterThan(3);
      expect(tools.length).toBeLessThan(fullTools.size);
      for (const t of tools) expect(fullTools.has(t), `${t} is a full-surface tool`).toBe(true);
      const instructions = starter.client.getInstructions() ?? '';
      for (const name of fullTools) {
        if (tools.includes(name)) continue;
        expect(instructions.includes(`\`${name}\``) || new RegExp(`\\b${name}\\b \\{`).test(instructions), `instructions name unlisted ${name}`).toBe(false);
      }
      const recallTool = tools.includes('recall') ? 'recall' : 'search';
      const found = await call(starter, recallTool, { query: MARKER });
      expect(found.isError).toBeFalsy();
      expect(JSON.stringify(body(found))).toContain(MARKER);
      const hidden = [...fullTools].find(t => !tools.includes(t) && t === 'get_health') ?? [...fullTools].find(t => !tools.includes(t))!;
      const refused = expectOneBlockError(await call(starter, hidden, {}), `${hidden} on starter`);
      expect(refused.suggestion.length).toBeGreaterThan(0);
    } finally { await starter.close(); }
  }, 300_000);
});

describe('H1b: read-only grant over HTTP', () => {
  let home = '';
  let http: ServeHttp | null = null;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-tier2-ro-'));
    await fixtureBrain(home);
    expect((await gb(home, ['import', writeNotes(join(home, 'notes'), 2), '--no-embed', '--json'])).exitCode).toBe(0);
  }, 300_000);
  afterAll(async () => {
    await http?.stop();
    rmSync(home, { recursive: true, force: true });
  });

  test('only read tools are listed and callable; a write is one insufficient_scope block with the host-side fix', async () => {
    const minted = await gb(home, ['auth', 'create', 'ro-harness', '--scopes', 'read']);
    expect(minted.exitCode, minted.stderr).toBe(0);
    const token = (minted.stdout.match(/gbrain_[a-f0-9]{64}/) ?? [''])[0];
    expect(token).toBeTruthy();
    http = await startServeHttp({ cwd: home, env: journeyEnv(home) });
    const client = new Client({ name: 'ro-harness', version: '1' }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${http.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    try {
      const listed = (await client.listTools()).tools;
      const byName = new Map(operations.map(op => [op.name, op]));
      // A read grant lists only read-scope tools (think writes nothing over MCP; request_tools is discovery).
      const beyondRead = listed.filter(t => byName.get(t.name)?.scope !== 'read').map(t => t.name);
      expect(beyondRead, 'a read grant lists no tool needing more than read').toEqual([]);
      expect(listed.map(t => t.name)).not.toContain('remember');
      for (const t of listed) if (byName.get(t.name)?.mutating === false) expect(t.annotations?.readOnlyHint, `${t.name} readOnlyHint`).toBe(true);
      const found = await client.callTool({ name: 'search', arguments: { query: MARKER } }) as any;
      expect(found.isError).toBeFalsy();
      const refused = await client.callTool({ name: 'remember', arguments: { fact: 'x', provenance: 'ro' } }) as any;
      const env = expectOneBlockError(refused, 'remember with a read grant');
      expect(env.code).toBe('insufficient_scope');
      expect(env.fix.actor).toBe('host_admin');
      expect(env.fix.next).toBe('tell_user_to_run');
      expect(env.fix.argv.slice(0, 3)).toEqual(['gbrain', 'auth', 'rescope-token']);
      expect(JSON.stringify(env)).not.toContain(home);
    } finally { await client.close(); }
  }, 300_000);
});
