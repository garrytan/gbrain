/**
 * Links, link context and mentions are open to every reader of a page, so they come only from the text such a reader
 * gets: an open fact, not a private or withdrawn one, a take, or what follows a table that isn't closed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { extractLinksFromFile, extractStaleFromDB } from '../src/commands/extract.ts';
import { findMentionedEntities, type Gazetteer } from '../src/core/by-mention.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { extractPageLinks, makeResolver } from '../src/core/link-extraction.ts';
import { extractSegmentedPageLinks, openSegmentedLinkSession } from '../src/core/page-body/segment-links.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { blankHiddenText, sanitizeRemoteBody } from '../src/core/remote-body.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const PEOPLE = ['private', 'open', 'take', 'prose', 'ended'];
const fact = (n: number, who: string, visibility: string, text = 'Alice met') =>
  `| ${n} | ${text} [[people/${who}-example]] | fact | 1.0 | ${visibility} | high | 2026-01-01 |  | me |  |`;
const table = (rows: string[]) => ['<!--- gbrain:facts:begin -->',
  '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
  '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|', ...rows, '<!--- gbrain:facts:end -->'].join('\n');
const takes = ['<!--- gbrain:takes:begin -->', '| # | claim | kind | who | weight | since | source |', '|---|-------|------|-----|--------|-------|--------|',
  '| 1 | Alice will back [[people/take-example]] | bet | world | 0.7 | 2026-01 | me |', '<!--- gbrain:takes:end -->'].join('\n');
const BODY = `Alice knows [[people/prose-example]].\n\n## Facts\n\n${table([fact(1, 'private', 'private', 'ZEBRA Alice funds'), fact(2, 'open', 'world')])}\n\n## Takes\n\n${takes}\n`;
const page = (title: string, body: string) => `---\ntitle: ${title}\ntype: person\n---\n${body}`;

describe('what a reader does not get is blanked in place', () => {
  test('offsets stay, and the words left are those of the remote body', () => {
    for (const body of [BODY, BODY.replaceAll('\n', '\r\n'), `${BODY}\nMore [[people/x-example]].\n<!--- gbrain:facts:begin -->\n| 1 | [[people/ended-example]] |\n`]) {
      const blanked = blankHiddenText(body);
      expect(blanked.length).toBe(body.length);
      expect(blanked).not.toContain('ZEBRA');
      const refs = (text: string) => [...text.matchAll(/\[\[(.*?)\]\]/g)].map(m => m[1]);
      expect(refs(blanked)).toEqual(refs(sanitizeRemoteBody(body)));
      for (const ref of ['prose', 'open']) expect(blanked.indexOf(`[[people/${ref}-example]]`)).toBe(body.indexOf(`[[people/${ref}-example]]`));
    }
    expect(blankHiddenText('No table here.')).toBe('No table here.');
  });

  test('a file and a mention scan read the same text', async () => {
    const slugs = new Set(PEOPLE.map(p => `people/${p}-example`));
    const links = await extractLinksFromFile(page('Alice', BODY.replace(/\[\[people\/(\w+)-example\]\]/g, '[$1](../people/$1-example.md)')), 'people/alice-example.md', slugs);
    expect(links.map(l => l.to_slug).sort()).toEqual(['people/open-example', 'people/prose-example']);
    const gazetteer: Gazetteer = new Map();
    const { addGazetteerTitle } = { addGazetteerTitle: (name: string, slug: string) => gazetteer.set(name.split(' ')[0]!.toLowerCase(), [{ slug, source_id: 'default', name, tokens: name.toLowerCase().split(' ') } as never]) };
    addGazetteerTitle('Bob Example', 'people/bob-example');
    addGazetteerTitle('Carol Example', 'people/carol-example');
    const text = `${table(['| 1 | Alice funds Bob Example | fact | 1.0 | private | high | 2026-01-01 |  | me |  |', '| 2 | Alice met Carol Example | fact | 1.0 | world | high | 2026-01-01 |  | me |  |'])}\n`;
    expect(findMentionedEntities(text, gazetteer, { fromSlug: 'people/alice-example', fromSourceId: 'default' }).map(m => m.slug)).toEqual(['people/carol-example']);
  });
});

describe.each(testBackends())('%s', backend => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const targets = async () => (await engine.executeRaw<{ slug: string; context: string }>(
    `SELECT t.slug, l.context FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = 'people/alice-example' ORDER BY t.slug`));
  const call = async (op: string, params: Record<string, unknown>, remote: boolean) => {
    const auth = { token: 't', clientId: 'agent-x', principal: { kind: 'oauth_client', id: 'agent-x' }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    const r = await dispatchToolCall(engine, op, params, (remote ? { remote, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] } : { remote, sourceId: 'default' }) as never);
    return { ok: r.isError !== true, text: r.content.map(c => c.text).join('\n') };
  };
  const put = async (slug: string, content: string) => {
    const request_id = randomUUID();
    const save = () => withEnv({ GBRAIN_ALLOW_DEFAULT_WRITE: '1' }, () => call('put_page', { slug, content, request_id }, false));
    let r = await save();
    for (let i = 0; i < 60 && !r.ok && JSON.parse(r.text).code === 'write_pending'; i++) { await Bun.sleep(1000); r = await save(); }
    if (!r.ok) throw new Error(r.text);
  };

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, scope, source_id, federated_read) VALUES ('agent-x','agent-x','read','default',ARRAY['default'])`);
  }, 180_000);
  afterAll(() => close());
  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM pages');
    for (const who of PEOPLE) await put(`people/${who}-example`, page(who, 'A person.\n'));
  }, 60_000);

  test('a saved page links only what its readers see, and no remote call shows more', async () => {
    await put('people/alice-example', page('Alice', BODY));
    const links = await targets();
    expect([...new Set(links.map(l => l.slug))]).toEqual(['people/open-example', 'people/prose-example']);
    expect(links.map(l => l.context).join('\n')).not.toMatch(/ZEBRA|take-example/);
    for (const [op, params] of [['get_links', { slug: 'people/alice-example' }], ['get_backlinks', { slug: 'people/private-example' }], ['traverse_graph', { slug: 'people/alice-example' }]] as const) {
      const got = await call(op, params, true);
      expect(got.ok).toBe(true);
      expect(got.text).not.toMatch(op === 'get_backlinks' ? /alice-example/ : /private-example|take-example|ZEBRA/);
    }
  }, 60_000);

  test('links saved by an earlier version go at the next pass over stale pages', async () => {
    await put('people/alice-example', page('Alice', BODY));
    await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id)
      SELECT f.id, t.id, 'mentions', 'ZEBRA Alice funds', 'markdown', f.id FROM pages f, pages t WHERE f.slug = 'people/alice-example' AND t.slug = 'people/private-example'`);
    await engine.executeRaw(`UPDATE pages SET links_extracted_at = '2026-12-20T00:00:00Z', updated_at = '2026-12-19T00:00:00Z'`);
    expect((await targets()).map(l => l.slug)).toContain('people/private-example');
    await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true });
    expect([...new Set((await targets()).map(l => l.slug))]).toEqual(['people/open-example', 'people/prose-example']);
  }, 60_000);

  test('a segmented page too, with a table that runs over a segment cut', async () => {
    const rows = Array.from({ length: 24_000 }, (_, i) => fact(i + 1, i === 23_990 ? 'open' : i % 2 ? 'private' : 'ended', i === 23_990 ? 'world' : 'private', 'ZEBRA funds'));
    const body = `Alice knows [[people/prose-example]].\n\n## Facts\n\n${table(rows)}\n\n${'Plain words about nothing.\n'.repeat(160_000)}`;
    await put('people/alice-example', page('Alice', body));
    const [row] = await engine.executeRaw<{ id: number; body_storage: string; segments: number }>(
      `SELECT p.id, p.body_storage, (SELECT count(*)::int FROM page_body_manifest m WHERE m.page_id = p.id) AS segments FROM pages p WHERE slug = 'people/alice-example'`);
    expect(row).toMatchObject({ body_storage: 'segmented' });
    expect(row!.segments).toBeGreaterThan(3);
    const want = ['people/open-example', 'people/prose-example'];
    expect([...new Set((await targets()).map(l => l.slug))]).toEqual(want);
    const at = { id: Number(row!.id), slug: 'people/alice-example', source_id: 'default', type: 'person' as const, frontmatter: {} };
    const live = makeResolver(engine, { mode: 'live', sourceId: 'default' });
    const targetType = () => 'person';
    const names = (r: { candidates: Array<{ targetSlug: string }> }) => [...new Set(r.candidates.map(c => c.targetSlug))].sort();
    expect(names(await extractSegmentedPageLinks(engine, at, live, { targetType }))).toEqual(want);
    const session = await openSegmentedLinkSession(engine, at, live, {});
    expect(names(await session!.finish({ targetType }))).toEqual(want);
    expect(names(await extractPageLinks(at.slug, body, {}, 'person', live, { targetType }))).toEqual(want);
  }, 180_000);
});
