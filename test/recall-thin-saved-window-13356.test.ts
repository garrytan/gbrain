/**
 * #13356: `gbrain recall` on a thin client against a real host dispatch.
 *
 * 1. Protects: --since-last-run prints every fact saved since the last run, whatever day it is about, oldest page first
 *    when more than --limit arrived; a recall works on the starter and core tool surfaces, which refuse parameters the
 *    user did not type; an older host that does not know the saved-time window still answers, and the client says what it misses.
 * 2. Fails when: the host measures the cursor window on event time, the cursor passes a page the host cut, or the CLI
 *    sends a hidden parameter by itself.
 * 3. Real seams: runRecall with a thin-client config over HTTP to dispatchToolCall on a real engine (PGLite; Postgres
 *    with DATABASE_URL).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRecall } from '../src/commands/recall.ts';
import { askWithoutRefusedParams } from '../src/commands/recall-window.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations } from '../src/core/operations.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { RemoteMcpError } from '../src/core/remote-mcp-error.ts';
import { unquoteFactText } from '../src/core/search/transcript-quote.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { allowedOpNames, type McpSurface } from '../src/mcp/surface.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const DAY = 86_400_000;
const ALICE = 'people/alice-example';
const BOB = 'people/bob-example';
const auth = { token: 'fixture', clientId: 'client-example', principal: { kind: 'oauth_client', id: 'client-example' },
  scopes: ['read'], surfaceSetBy: 'operator' } as AuthInfo;

for (const backend of testBackends()) describe(`thin-client recall (${backend})`, () => {
  let engine: BrainEngine;
  let server: ReturnType<typeof Bun.serve>;
  let home: string;
  let surface: McpSurface;
  /** Parameters this host does not know: dropped with the server's own warning, as an older gbrain answers. */
  let unknown: string[];
  let sent: Array<Record<string, unknown>>;
  const stdout = process.stdout.write.bind(process.stdout), stderr = process.stderr.write.bind(process.stderr);

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request): Promise<Response> {
      const path = new URL(request.url).pathname, base = `http://127.0.0.1:${server.port}`;
      if (path === '/.well-known/oauth-authorization-server') return Response.json({ issuer: base, token_endpoint: `${base}/token` });
      if (path === '/token') return Response.json({ access_token: 'fixture', token_type: 'bearer', expires_in: 3600, scope: 'read' });
      if (path !== '/mcp' || request.method !== 'POST') return new Response(null, { status: 405 });
      const body = await request.json() as { id?: number; method: string; params?: { protocolVersion?: string; name?: string; arguments?: Record<string, unknown> } };
      if (body.id === undefined) return new Response(null, { status: 202 });
      if (body.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: body.id,
        result: { protocolVersion: body.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } });
      if (body.method !== 'tools/call') return new Response(null, { status: 400 });
      const args = { ...body.params?.arguments };
      sent.push({ ...args });
      const dropped = unknown.filter(name => name in args);
      for (const name of dropped) delete args[name];
      const result = await dispatchToolCall(engine, body.params!.name!, args, { remote: true, transport: 'http', surface, surfaceCeiling: 'full',
        allowedOps: allowedOpNames(operations, surface), auth, sourceId: 'default', config: { engine: backend } });
      for (const name of dropped) result.content.push({ type: 'text', text: `warning: unknown parameter "${name}" ignored` });
      return Response.json({ jsonrpc: '2.0', id: body.id, result });
    } });
  }, 120_000);
  afterAll(async () => {
    await server?.stop(true);
    if (backend === 'postgres') await (await import('./e2e/helpers.ts')).teardownDB();
    else await engine?.disconnect();
  });
  beforeEach(async () => {
    surface = 'full'; unknown = []; sent = [];
    home = mkdtempSync(join(tmpdir(), 'gbrain-recall-thin-saved-'));
    mkdirSync(join(home, '.gbrain'));
    const base = `http://127.0.0.1:${server.port}`;
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres',
      remote_mcp: { issuer_url: base, mcp_url: `${base}/mcp`, oauth_client_id: 'fixture', oauth_client_secret: 'fixture' } }));
    if (backend === 'postgres') { await engine.executeRaw('DELETE FROM facts'); await engine.executeRaw('DELETE FROM pages'); }
    else await resetPgliteState(engine as PGLiteEngine);
  });
  afterEach(() => {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
    rmSync(home, { recursive: true, force: true });
  });

  async function recall(...args: string[]): Promise<{ texts: string[]; reply: Record<string, unknown>; err: string }> {
    let out = '', err = '';
    await withEnv({ GBRAIN_HOME: home, GBRAIN_SOURCE: undefined }, async () => {
      process.stdout.write = ((chunk: string | Uint8Array) => { out += chunk.toString(); return true; }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: string | Uint8Array) => { err += chunk.toString(); return true; }) as typeof process.stderr.write;
      try {
        await runRecall({} as never, [...args, '--json']);
      } finally {
        process.stdout.write = stdout;
        process.stderr.write = stderr;
      }
    });
    const reply = JSON.parse(out) as Record<string, unknown> & { facts: Array<{ fact: string }> };
    return { texts: reply.facts.map(f => unquoteFactText(f.fact)), reply, err };
  }
  async function save(entity: string, fact: string, daysAgo: number | null = null, visibility: 'world' | 'private' = 'world'): Promise<number> {
    const { id } = await engine.insertFact({ fact, kind: 'fact', source: 'unit', entity_slug: entity, visibility,
      ...(daysAgo === null ? {} : { valid_from: new Date(Date.now() - daysAgo * DAY) }) }, { source_id: 'default' });
    return id;
  }

  test('a fact saved since the last run about an earlier day is printed once', async () => {
    expect((await recall('--since-last-run')).texts).toEqual([]);
    await save(ALICE, 'Alice moved the launch to May', 3);
    await save(ALICE, 'Alice has a private note', 3, 'private');
    expect((await recall('--since-last-run')).texts).toEqual(['Alice moved the launch to May']);
    expect((await recall('--since-last-run')).texts).toEqual([]);
    // --since still asks when things happened.
    expect((await recall('--since', '2 days ago')).texts).toEqual([]);
    expect((await recall('--since', '4 days ago')).texts).toEqual(['Alice moved the launch to May']);
  }, 60_000);

  test('more facts than --limit arrive in pages; none is skipped, also when they share one timestamp', async () => {
    await recall('--since-last-run');
    const ids: number[] = [];
    for (let i = 0; i < 7; i++) ids.push(await save(i % 2 ? ALICE : BOB, `note ${i}`, i));
    await engine.executeRaw(`UPDATE facts SET created_at = date_trunc('milliseconds', now()) + interval '123 microseconds'`);
    const pages: string[][] = [];
    for (let i = 0; i < 4; i++) pages.push((await recall('--since-last-run', '--limit', '3')).texts);
    expect(pages.map(p => p.length)).toEqual([3, 3, 1, 0]);
    expect(pages.flat().sort()).toEqual(ids.map((_, i) => `note ${i}`));
  }, 60_000);

  test('--rollup counts the whole window on a thin client too', async () => {
    await recall('--since-last-run');
    for (let i = 0; i < 6; i++) await save(ALICE, `alice note ${i}`);
    for (let i = 0; i < 4; i++) await save(BOB, `bob note ${i}`);
    const run = await recall('--since-last-run', '--rollup', '--limit', '4');
    expect(run.texts).toHaveLength(4);
    expect(run.reply.top_entities).toEqual([{ entity_slug: ALICE, count: 6 }, { entity_slug: BOB, count: 4 }]);
    // A --since window has no pages to read on a host, so the count names what it covers.
    const since = await recall('--rollup', '--limit', '4');
    expect(since.reply.top_entities_counted).toBe(4);
  }, 60_000);

  test('the supersession log, then the new facts, as the briefing runs them', async () => {
    await recall('--since-last-run');
    const old = await save(ALICE, 'Alice works at Widget Labs');
    const now = await save(ALICE, 'Alice works at Acme Example');
    await engine.expireFact(old, { supersededBy: now });
    expect((await recall('--since-last-run', '--supersessions', '--pending', '--rollup')).texts).toEqual(['Alice works at Widget Labs']);
    expect((await recall('--since-last-run')).texts).toEqual(['Alice works at Acme Example']);
  }, 60_000);

  for (const on of ['starter', 'core'] as const) {
    test(`${on} surface: recall, --today and --since-last-run answer; --include-expired is still refused`, async () => {
      surface = on;
      await save(ALICE, 'Alice prefers mornings');
      for (const args of [[ALICE], [ALICE, '--today'], ['--since-last-run'], ['--query', 'mornings']]) {
        expect((await recall(...args)).texts).toEqual(['Alice prefers mornings']);
      }
      expect(sent.some(args => 'include_expired' in args)).toBe(false);
      await expect(recall(ALICE, '--include-expired')).rejects.toThrow('include_expired');
    }, 60_000);
  }

  test('an older host answers by event day; the client says which facts that misses', async () => {
    unknown = ['since_by', 'after_fact_id'];
    await recall('--since-last-run');
    await save(ALICE, 'Alice prefers mornings');
    await save(ALICE, 'Alice moved the launch to May', 3);
    const run = await recall('--since-last-run');
    expect(run.texts).toEqual(['Alice prefers mornings']);
    expect(run.err).toContain('upgrade the brain host');
    // Such a host cannot page, so a cut window keeps its position: a larger --limit still shows the rest.
    for (let i = 0; i < 3; i++) await save(BOB, `bob note ${i}`);
    expect((await recall('--since-last-run', '--limit', '2')).err).toContain('Re-run with a larger --limit');
    expect((await recall('--since-last-run')).texts).toHaveLength(3);
    expect((await recall('--since-last-run')).texts).toEqual([]);
  }, 60_000);

  test('a parameter the CLI added is dropped when the host refuses it; one the user typed is not', async () => {
    for (const code of ['invalid_params', 'param_not_on_surface']) {
      const asked: Array<Record<string, unknown>> = [];
      const refuse = (known: string[]) => async (params: Record<string, unknown>) => {
        asked.push(params);
        const extra = Object.keys(params).find(key => !known.includes(key));
        if (!extra) return 'answered';
        throw new RemoteMcpError('tool_error', 'refused', { code, suggestion: `Repeat the call without "${extra}".` } as never);
      };
      const params = { since: 'x', include_undated: true, since_by: 'saved', after_fact_id: 7, include_expired: true };
      expect(await askWithoutRefusedParams(params, refuse(['since', 'include_expired']))).toBe('answered');
      expect(asked.at(-1)).toEqual({ since: 'x', include_expired: true });
      await expect(askWithoutRefusedParams(params, refuse(['since', 'since_by', 'after_fact_id', 'include_undated']))).rejects.toThrow('refused');
    }
  });

  test('a page a remote caller cannot read never changes what the save-time window returns for a name', async () => {
    const page = (slug: string, title: string, type: string) => engine.transaction(tx => withCoordinatedWrite(tx, ['default'],
      () => tx.putPage(slug, { type, title, compiled_truth: `# ${title}`, frontmatter: { visibility: 'private' } }, { sourceId: 'default' }), TEST_WRITE_ATTRIBUTION));
    await save('handbook-md', 'handbook.md is printed yearly');
    await save('field-guide-md', 'field-guide.md is printed monthly');
    const read = async () => {
      const found: unknown[] = [];
      for (const entity of ['handbook.md', 'field-guide.md']) {
        const { content } = await dispatchToolCall(engine, 'recall', { entity, since: new Date(Date.now() - DAY).toISOString(), since_by: 'saved' },
          { remote: true, transport: 'http', surface: 'full', auth, sourceId: 'default', config: { engine: backend } });
        const reply = JSON.parse(content[0]!.text) as { facts: Array<{ fact: string }> };
        found.push(reply.facts.map(f => unquoteFactText(f.fact)));
      }
      return found;
    };
    const before = await read();
    expect(before).toEqual([['handbook.md is printed yearly'], ['field-guide.md is printed monthly']]);
    await page('handbook', 'Handbook', 'note');
    await page('projects/field-guide', 'Field Guide', 'project');
    expect(await read()).toEqual(before);
  }, 60_000);

  test('the host refuses a save-time window it cannot apply', async () => {
    const host = async (args: Record<string, unknown>) => JSON.parse((await dispatchToolCall(engine, 'recall', args,
      { remote: true, transport: 'http', surface: 'full', auth, sourceId: 'default', config: { engine: backend } })).content[0]!.text) as Record<string, unknown>;
    const since = new Date(Date.now() - DAY).toISOString();
    for (const args of [{ since_by: 'saved' }, { since, after_fact_id: 3 }, { since, since_by: 'saved', after_fact_id: -1 },
      { since, since_by: 'saved', supersessions: true }, { since, since_by: 'saved', question: 'who moved?' }, { since, since_by: 'filed' }]) {
      expect({ args, code: (await host(args)).code }).toEqual({ args, code: 'invalid_params' });
    }
    expect((await host({ since, since_by: 'event' })).facts).toEqual([]);
  });
});
