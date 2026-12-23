/**
 * #12456 / #12301: reads of one MCP call that do not use each other's result go to the database together.
 *
 * 1. Protects: over a database that is not on the same host every wait costs the whole network delay, so a call pays per
 *    wait, not per statement. The two token lookups, get_page's trust and hold reads, get_backlinks' excerpt and status
 *    reads and the folder access reads each share one round trip, a keyless search reads its identity lookups and matched
 *    facts once, and no reply waits for its request-log row. The sources a caller reads are looked up only once its whole
 *    request has arrived.
 * 2. Fails when: one of those reads waits for another's answer again, an OAuth token is looked up in access_tokens, the
 *    request-log row is lost instead of written behind the reply, or a request held open still reads a source that was
 *    closed or archived before it was sent.
 * 3. Existing coverage: test/serve-request-round-trips.test.ts covers the CLI socket and MCP stdio; nothing saw HTTP token checks or what an operation waits for.
 * 4. Seam: none. test/helpers/statement-depth.ts holds every PGLite statement and records how many round trips came before it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { request as httpRequest, type Server } from 'node:http';
import express from 'express';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { generateToken, hashToken } from '../src/core/utils.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import { recordStatementDepth, type DepthRecord } from './helpers/statement-depth.ts';
import { drainBackgroundWorkBeforeDisconnect } from '../src/core/background-work.ts';
import { FOLDER_COVERAGE_SQL, FOLDER_RULES_READABLE_BY_SQL, readFolderAccess } from '../src/core/engine-sql/access-control.ts';

let engine: PGLiteEngine;
let server: Server;
let base: string;
const legacy = generateToken('gbrain_');
let oauth: string;
let depth: ReturnType<typeof recordStatementDepth>;
let holdLog: Promise<void> | null = null;

async function call(token: string, name: string, args: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const text = await res.text();
  const data = text.split('\n').find(l => l.startsWith('data:'));
  const { result } = JSON.parse(data ? data.slice('data:'.length) : text);
  expect(result.isError).toBeFalsy();
  return JSON.parse(result.content[0].text);
}

/** The statements of one call with their round-trip depth; the first call of its kind, with its one-time notices, runs before. */
async function traced(token: string, name: string, args: Record<string, unknown>): Promise<DepthRecord[]> {
  await call(token, name, args);
  await drainBackgroundWorkBeforeDisconnect();
  depth.reset();
  await call(token, name, args);
  return [...depth.records];
}
const sent = (trace: DepthRecord[], needle: string) => trace.filter(r => r.sql.includes(needle));
const depthOf = (trace: DepthRecord[], needle: string) => {
  const [first] = sent(trace, needle);
  if (!first) throw new Error(`no statement holds ${needle}:\n${trace.map(r => `${r.depth} ${r.sql.slice(0, 160)}`).join('\n')}`);
  return first.depth;
};

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (let i = 0; i < 3; i++) {
    await importFromContent(engine, `notes/widget-${i}`, serializeMarkdown(i === 1 ? { status: 'active' } : {}, `Widget renewal terms, note ${i}. See [[notes/widget-0]].`, '', { type: 'note', title: `Widget ${i}`, tags: [] }), { noEmbed: true, forceRechunk: true });
  }
  await engine.addLink('notes/widget-1', 'notes/widget-0', 'See the renewal terms.', 'mentions', 'markdown');
  // Some of the question's words only, so the keyless search runs its any-word fill and applies its row stages twice.
  await importFromContent(engine, 'notes/partial', serializeMarkdown({}, 'Renewal calendar for the office.', '', { type: 'note', title: 'Calendar', tags: [] }), { noEmbed: true, forceRechunk: true });
  await engine.executeRaw('INSERT INTO access_tokens (name, token_hash) VALUES ($1, $2)', ['bench', hashToken(legacy)]);
  const app = express();
  server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const port = (server.address() as { port: number }).port;
  base = `http://127.0.0.1:${port}`;
  await buildServeHttpApp(app, engine, { port, tokenTtl: 3600, enableDcr: false, publicUrl: base });
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const client = await provider.registerClientManual('oauth-client', ['client_credentials'], 'read', [], 'default');
  oauth = (await provider.exchangeClientCredentials(client.clientId, client.clientSecret!)).access_token;
  const db = engine.db as unknown as { query: (sql: string, ...rest: unknown[]) => Promise<unknown> };
  const query = db.query.bind(db);
  db.query = async (sql, ...rest) => { if (holdLog && sql.includes('INSERT INTO mcp_request_log')) await holdLog; return query(sql, ...rest); };
  depth = recordStatementDepth(engine, { delayMs: 40 });
}, 120_000);

afterAll(async () => {
  await new Promise<void>(resolve => { server?.closeAllConnections?.(); server?.close(() => resolve()); });
  await engine?.disconnect();
});

describe('reads that do not depend on each other share a round trip', () => {
  test('the token lookups, and get_page\'s trust and hold reads', async () => {
    const trace = await traced(legacy, 'get_page', { slug: 'notes/widget-0' });
    expect(depthOf(trace, 'FROM access_tokens WHERE token_hash')).toBe(depthOf(trace, 'FROM oauth_tokens t'));
    const trust = depthOf(trace, 'SELECT pages.id, pages.source_id, pages.slug, trust_tier');
    expect(depthOf(trace, 'SELECT count(*)::int AS n FROM pages p WHERE p.id = $1 AND NOT')).toBe(trust);
    expect(depthOf(trace, 'SELECT h.completed_keys->0 AS record')).toBe(trust);
    expect(depthOf(trace, 'FROM derived_generations')).toBe(trust);
  }, 60_000);

  test('an OAuth access token is never looked up in access_tokens', async () => {
    const trace = await traced(oauth, 'get_page', { slug: 'notes/widget-0' });
    depthOf(trace, 'FROM oauth_tokens t');
    expect(sent(trace, 'FROM access_tokens WHERE token_hash')).toEqual([]);
  }, 60_000);

  test('get_backlinks: the excerpt check and the referrers\' status, with the status on its row', async () => {
    const trace = await traced(legacy, 'get_backlinks', { slug: 'notes/widget-0' });
    expect(depthOf(trace, "p.frontmatter->'status' AS status")).toBe(depthOf(trace, 'SELECT u.i, l.link_source, l.context'));
    const rows = await call(legacy, 'get_backlinks', { slug: 'notes/widget-0' }) as Array<{ from_slug: string; page_status?: string }>;
    expect(rows.find(r => r.from_slug === 'notes/widget-1')?.page_status).toBe('active');
  }, 60_000);

  test('the folder rules and the folder coverage of a caller', async () => {
    const issued: string[] = [];
    let release!: () => void;
    const both = new Promise<void>(r => { release = r; });
    const exec = { executeRaw: async (sql: string) => { issued.push(sql); if (issued.length === 2) release(); await both; return []; } };
    const stuck = Bun.sleep(2000).then(() => 'waited');
    expect(await Promise.race([readFolderAccess(exec as never, ['member:alice-example']), stuck])).toEqual({ rules: [], coverage: [] });
    expect(issued).toEqual([FOLDER_RULES_READABLE_BY_SQL, FOLDER_COVERAGE_SQL]);
  });
});

describe('a request whose body is held back', () => {
  const CLOSED: Array<[string, string]> = [
    ['is no longer shared', `UPDATE sources SET config = '{"federated":false}'::jsonb WHERE id = 'side'`],
    ['is archived', `UPDATE sources SET archived = true WHERE id = 'side'`],
  ];
  for (const [how, sql] of CLOSED) {
    test(`does not read a source that ${how} before the body arrives`, async () => {
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('side', 'side', '{"federated":true}'::jsonb)
        ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config, archived = false`);
      await importFromContent(engine, 'notes/side-page', serializeMarkdown({}, 'Side source text.', '', { type: 'note', title: 'Side', tags: [] }), { noEmbed: true, forceRechunk: true, sourceId: 'side' });
      const ask = async (whileHeld: () => Promise<unknown>) => {
        const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_page', arguments: { slug: 'notes/side-page' } } });
        const answered = Promise.withResolvers<string>();
        const req = httpRequest(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${legacy}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'Content-Length': Buffer.byteLength(body) } }, res => {
          let text = ''; res.on('data', d => { text += d; }); res.on('end', () => answered.resolve(text)); res.on('error', answered.reject);
        });
        req.on('error', answered.reject);
        depth.reset();
        req.write(body.slice(0, 5));
        const until = Date.now() + 10_000;
        while (!depth.records.some(r => r.sql.includes('SELECT key, value FROM config WHERE key NOT LIKE'))) { if (Date.now() > until) throw new Error('the headers were not handled'); await Bun.sleep(20); }
        await Bun.sleep(500);
        await whileHeld();
        req.end(body.slice(5));
        return answered.promise;
      };
      expect(await ask(async () => {})).toContain('Side source text.');
      const closed = await ask(() => engine.executeRaw(sql));
      expect(closed).toContain('page_not_found');
      expect(closed).not.toContain('Side source text.');
    }, 60_000);
  }
});

describe('a keyless question', () => {
  test('the any-word fill reuses the identity lookups and the matched facts', async () => {
    const trace = await traced(legacy, 'query', { query: 'widget renewal terms', limit: 10 });
    const rows = await call(legacy, 'query', { query: 'widget renewal terms', limit: 10 }) as Array<{ slug: string; keyword_fill?: boolean }>;
    expect(rows.find(r => r.slug === 'notes/partial')).toBeDefined();
    expect(sent(trace, 'FROM page_aliases WHERE alias_norm = ANY($1::text[]) AND case_sensitive')).toHaveLength(1);
    expect(sent(trace, 'SELECT slug, source_id, lower(title) AS t FROM pages')).toHaveLength(1);
    expect(sent(trace, 'SELECT DISTINCT f.source_id, f.entity_slug FROM facts f')).toHaveLength(1);
  }, 60_000);
});

describe('the request-log row is written behind the reply', () => {
  test('a reply does not wait for the insert, and a disconnect drain does', async () => {
    const logged = async () => Number((await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM mcp_request_log WHERE operation = 'list_pages'"))[0]!.n);
    const before = await logged();
    let release!: () => void;
    holdLog = new Promise<void>(r => { release = r; });
    try {
      expect(await Promise.race([call(legacy, 'list_pages', { limit: 1 }).then(() => 'answered'), Bun.sleep(10_000).then(() => 'waited for the log row')])).toBe('answered');
      expect(await logged()).toBe(before);
      setTimeout(release, 50);
      await drainBackgroundWorkBeforeDisconnect();
      expect(await logged()).toBe(before + 1);
    } finally { release(); holdLog = null; }
  }, 60_000);
});
