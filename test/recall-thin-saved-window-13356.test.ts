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
import { advanceCursor, askWithoutRefusedParams } from '../src/commands/recall-window.ts';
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
const client = { token: 'fixture', clientId: 'client-example', principal: { kind: 'oauth_client', id: 'client-example' },
  scopes: ['read'], surfaceSetBy: 'operator' } as AuthInfo;

for (const backend of testBackends()) describe(`thin-client recall (${backend})`, () => {
  let engine: BrainEngine;
  let server: ReturnType<typeof Bun.serve>;
  let home: string;
  let surface: McpSurface;
  /** Parameters this host does not know: dropped with the server's own warning, as an older gbrain answers. */
  let unknown: string[];
  let sent: Array<Record<string, unknown>>;
  let auth: AuthInfo;
  /** Runs after the host answered, before the client reads the answer. */
  let answered: (() => void) | null;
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
      answered?.();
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
    surface = 'full'; unknown = []; sent = []; auth = client; answered = null;
    home = mkdtempSync(join(tmpdir(), 'gbrain-recall-thin-saved-'));
    mkdirSync(join(home, '.gbrain'));
    connect('fixture');
    if (backend === 'postgres') { await engine.executeRaw('DELETE FROM facts'); await engine.executeRaw('DELETE FROM pages'); }
    else await resetPgliteState(engine as PGLiteEngine);
  });
  afterEach(() => {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
    rmSync(home, { recursive: true, force: true });
  });

  function connect(clientId: string, replacedAt?: Date): void {
    const base = `http://127.0.0.1:${server.port}`;
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres',
      remote_mcp: { issuer_url: base, mcp_url: `${base}/mcp`, oauth_client_id: clientId, oauth_client_secret: 'fixture' } }));
    if (replacedAt) writeFileSync(join(home, '.gbrain', 'harness-connection.json'), JSON.stringify({ replaced_at: replacedAt.toISOString() }));
  }
  const host = async (args: Record<string, unknown>) => JSON.parse((await dispatchToolCall(engine, 'recall', args,
    { remote: true, transport: 'http', surface: 'full', auth, sourceId: 'default', config: { engine: backend } })).content[0]!.text) as Record<string, unknown> & { facts: Array<{ fact: string }> };
  /** The host cannot look up where a fact came from, so it withholds the facts it found. */
  async function withheld<T>(body: () => Promise<T>, times = Infinity): Promise<T> {
    const real = engine.listFactQuotedPageMatches.bind(engine);
    let left = times;
    engine.listFactQuotedPageMatches = (...args) => (left-- > 0 ? Promise.reject(new Error('lookup failed')) : real(...args));
    try { return await body(); } finally { engine.listFactQuotedPageMatches = real; }
  }
  async function recall(...args: string[]): Promise<{ texts: string[]; reply: Record<string, unknown>; err: string }> {
    let out = '', err = '';
    // The saved position holds milliseconds: a fact saved in the very millisecond a run starts is shown again by the next run rather than missed.
    await Bun.sleep(2);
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
  async function save(entity: string, fact: string, daysAgo: number | null = null, visibility: 'world' | 'private' = 'world', source_id = 'default'): Promise<number> {
    const { id } = await engine.insertFact({ fact, kind: 'fact', source: 'unit', entity_slug: entity, visibility,
      ...(daysAgo === null ? {} : { valid_from: new Date(Date.now() - daysAgo * DAY) }) }, { source_id });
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

  test('without --limit, an older host with 60 new facts shows them once', async () => {
    unknown = ['since_by', 'after_fact_id'];
    await recall('--since-last-run');
    for (let i = 0; i < 60; i++) await save(ALICE, `alice note ${i}`);
    await Bun.sleep(5); // the position holds milliseconds, so a fact saved in the very one a run starts in is shown again rather than missed
    const runs: number[] = [];
    for (let i = 0; i < 2; i++) runs.push((await recall('--since-last-run')).texts.length);
    expect(runs).toEqual([60, 0]);
  }, 60_000);

  test('a supersession log narrowed by --grep keeps its position when the host cut the page', async () => {
    await recall('--since-last-run');
    const now = await save(ALICE, 'Alice works at Acme Example');
    for (let i = 0; i < 4; i++) await engine.expireFact(await save(ALICE, `Alice worked at place ${i}`), { supersededBy: now });
    await engine.executeRaw(`UPDATE facts SET expired_at = now() + id * interval '1 millisecond' WHERE expired_at IS NOT NULL`);
    const grep = ['--since-last-run', '--supersessions', '--grep', 'place 0'];
    expect((await recall(...grep, '--limit', '3')).texts).toEqual([]);
    expect((await recall(...grep, '--limit', '10')).texts).toEqual(['Alice worked at place 0']);
  }, 60_000);

  test('facts the host withheld are asked for again', async () => {
    await recall('--since-last-run');
    for (let i = 0; i < 3; i++) await save(ALICE, `alice note ${i}`);
    const reply = await withheld(() => host({ since: new Date(Date.now() - DAY).toISOString(), since_by: 'saved', limit: 2 }));
    expect(reply).toMatchObject({ facts: [], since_by: 'saved', facts_degraded: { reason: 'saved_facts_withheld' } });
    expect(reply).not.toHaveProperty('resume_after');
    const run = await withheld(() => recall('--since-last-run', '--rollup', '--limit', '2'));
    expect(run.texts).toEqual([]);
    expect(run.reply.top_entities_counted).toBe(0);
    // A bare name asks by entity and then by text; whichever answer was withheld, the position stays.
    await save(BOB, 'people/alice-example met Bob');
    for (const name of [ALICE, 'alice']) expect((await withheld(() => recall(name, '--since-last-run'), 1)).texts).toEqual([]);
    expect((await recall('--since-last-run')).texts).toHaveLength(4);
    expect((await recall(ALICE, '--since-last-run')).texts).toHaveLength(3);
    expect((await recall('alice', '--since-last-run')).texts).toHaveLength(4);
  }, 60_000);

  test('a name two sources use for different people shows neither, and keeps its position', async () => {
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('team', 'team') ON CONFLICT DO NOTHING`);
    auth = { ...client, sourceId: 'default', allowedSources: ['default', 'team'], hasSourceGrant: true } as AuthInfo;
    await recall('--since-last-run');
    await save(ALICE, 'people/alice-example prefers mornings');
    await save(ALICE, 'people/alice-example works at Widget Labs', null, 'world', 'team');
    const run = await recall(ALICE, '--since-last-run');
    expect(run.texts).toEqual([]);
    expect(run.reply.ambiguous_entity).toBeDefined();
    expect((await recall('--since-last-run')).texts).toHaveLength(2);
    expect((await recall(ALICE, '--source', 'default', '--since-last-run')).texts).toEqual(['people/alice-example prefers mornings']);
  }, 60_000);

  test('a run that began before the connection was replaced leaves the new connection\'s position alone', async () => {
    await recall('--since-last-run');
    for (let i = 0; i < 5; i++) await save(ALICE, `alice note ${i}`);
    await Bun.sleep(5);
    answered = () => { answered = null; connect('fixture-2', new Date()); };
    expect((await recall('--since-last-run', '--limit', '3')).err).toContain('connection changed');
    expect((await recall('--since-last-run')).texts).toHaveLength(5);
  }, 60_000);

  test('a client whose clock is behind the host still pages through, once', async () => {
    await recall('--since-last-run');
    for (let i = 0; i < 5; i++) await save(ALICE, `alice note ${i}`);
    await engine.executeRaw(`UPDATE facts SET created_at = now() + interval '5 minutes' + id * interval '1 millisecond'`);
    const pages: number[] = [];
    for (let i = 0; i < 3; i++) pages.push((await recall('--since-last-run', '--limit', '2')).texts.length);
    expect(pages).toEqual([2, 2, 1]);
    // The short page has no resume point, so it may be printed again until this clock catches up; the full pages are not.
    expect((await recall('--since-last-run')).texts).toHaveLength(1);
  }, 60_000);

  test('a fact saved while the host clock was far ahead does not hide the ones after it', async () => {
    await recall('--since-last-run');
    const [, late] = [await save(ALICE, 'alice note 1'), await save(ALICE, 'alice note 2')];
    await engine.executeRaw(`UPDATE facts SET created_at = now() + interval '1 year' WHERE id = $1`, [late]);
    expect((await recall('--since-last-run', '--limit', '2')).texts).toHaveLength(2);
    await save(BOB, 'bob note');
    const run = await recall('--since-last-run');
    expect(run.texts).toContain('bob note');
    expect(run.err).toContain('in the future');
    // --watch carries its position from tick to tick without reading the file.
    const startedAt = new Date();
    const next = (lead: number) => {
      const at = new Date(startedAt.getTime() + lead);
      return advanceCursor('watch-example', 'watch', { since: at, resumeAfter: { createdAt: at.toISOString(), id: 1 } }, { resumeAfter: null, shown: 0, full: false }, 50, { pinned: false, startedAt });
    };
    await withEnv({ GBRAIN_HOME: home }, async () => {
      expect(next(365 * DAY)).toEqual({ since: startedAt, resumeAfter: null });
      expect(next(300_000).since).toEqual(new Date(startedAt.getTime() + 300_000));
    });
  }, 60_000);

  test('a save-time page reaches an agent whole, also when it is long', async () => {
    for (let i = 0; i < 40; i++) await save(ALICE, `alice note ${i} ${'details '.repeat(90)}`);
    const reply = await host({ since: new Date(Date.now() - DAY).toISOString(), since_by: 'saved' });
    expect(reply.facts).toHaveLength(40);
    expect(reply.facts.every(f => f.fact.length > 700)).toBe(true);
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

  test('a page a remote caller cannot read never changes what recall returns for a name', async () => {
    const page = (slug: string, title: string, type: string) => engine.transaction(tx => withCoordinatedWrite(tx, ['default'],
      () => tx.putPage(slug, { type, title, compiled_truth: `# ${title}`, frontmatter: { visibility: 'private' } }, { sourceId: 'default' }), TEST_WRITE_ATTRIBUTION));
    await save('handbook-md', 'handbook.md is printed yearly');
    await save('field-guide-md', 'field-guide.md is printed monthly');
    await save('harbor-north', 'Harbor North opened a second office');
    const since = new Date(Date.now() - DAY).toISOString();
    const read = async () => {
      const found: Record<string, unknown[]> = {};
      for (const entity of ['handbook.md', 'field-guide.md', 'companies/harbor']) {
        found[entity] = [];
        for (const window of [{ since, since_by: 'saved' }, { since, include_undated: true }, {}]) found[entity].push((await host({ entity, ...window })).facts.map(f => unquoteFactText(f.fact)));
      }
      return found;
    };
    const before = await read();
    const each = (...texts: string[]) => [texts, texts, texts];
    expect(before).toEqual({ 'handbook.md': each('handbook.md is printed yearly'), 'field-guide.md': each('field-guide.md is printed monthly'),
      'companies/harbor': each() });
    await page('handbook', 'Handbook', 'note');
    await page('projects/field-guide', 'Field Guide', 'project');
    await page('companies/harbor', 'Harbor North', 'company');
    expect(await read()).toEqual(before);
  }, 60_000);

  test('the host refuses a save-time window it cannot apply', async () => {
    const since = new Date(Date.now() - DAY).toISOString();
    for (const args of [{ since_by: 'saved' }, { since, after_fact_id: 3 }, { since, since_by: 'saved', after_fact_id: -1 },
      { since, since_by: 'saved', max_chars: 900 }, { since, since_by: 'saved', budget_tokens: 200 }, { since, since_by: 'saved', supersessions: true }, { since, since_by: 'saved', question: 'who moved?' }, { since, since_by: 'filed' }]) {
      expect({ args, code: (await host(args)).code }).toEqual({ args, code: 'invalid_params' });
    }
    expect((await host({ since, since_by: 'event' })).facts).toEqual([]);
  });
});
