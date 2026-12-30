/**
 * #13137: a link listing, a graph walk and `delta` stay under what an agent's client shows (Claude Code: 50,000
 * characters, Codex: 48,000 bytes), and say where the rest is. The parts together are the whole list, in order.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ANSWER_BYTES_KEY } from '../src/core/search/answer-size.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type R = Record<string, any>;
const SHOWN_BYTES = 48_000;
const NOTES = 600;
const FACTS = 90;
const EMPLOYER = 'companies/widget-co';
const HUB = 'companies/acme-example';
const SAID = 'We agreed to send Acme the revised schedule before the end of the week, and the finance team asked for a second quote with the discount applied. ';
const auth = { token: 't', clientId: 'agent-example', principal: { kind: 'oauth_client', id: 'agent-example' }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };

for (const kind of testBackends()) describe(kind, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  async function call(tool: string, args: R, more: R = {}): Promise<{ body: R; bytes: number; text: string; meta: R }> {
    const out = await dispatchToolCall(engine, tool, args, { remote: true, transport: 'stdio', sourceId: 'default', auth, ...more } as never);
    const texts = out.content.map((c: R) => String(c.text ?? ''));
    expect(out.isError, texts[0]).toBeFalsy();
    return { body: JSON.parse(texts[0]!), bytes: texts.reduce((n, t) => n + Buffer.byteLength(t), 0), text: texts.join('\n'), meta: (out as R)._meta ?? {} };
  }

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
    await engine.putPage(HUB, { type: 'company', title: 'Acme Example', compiled_truth: 'A customer.' });
    await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Works at Acme Example.' });
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, content_hash, updated_at)
       SELECT 'default', 'notes/n-' || lpad(i::text, 4, '0'), 'note', 'Note ' || i, $1 || i, '', '{}'::jsonb, md5(i::text), now() - interval '2 hours' + i * interval '1 second'
         FROM generate_series(1, ${NOTES}) i`, [SAID]);
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source)
       SELECT p.id, h.id, 'mentions', $1, 'markdown' FROM pages p, pages h WHERE h.slug = $2 AND p.slug <> $2 ORDER BY p.slug`, [SAID, HUB]);
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source)
       SELECT h.id, p.id, 'mentions', $1, 'markdown' FROM pages p, pages h WHERE h.slug = $2 AND p.slug LIKE 'notes/%' ORDER BY p.slug`, [SAID, HUB]);
    await engine.putPage(EMPLOYER, { type: 'company', title: 'Widget Co', compiled_truth: 'An employer.' });
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, content_hash, updated_at)
       SELECT 'default', 'people/p-' || lpad(i::text, 4, '0'), 'person', 'Person ' || i, 'A person.', '', '{}'::jsonb, 'p' || md5(i::text), now() - interval '1 day'
         FROM generate_series(1, ${NOTES}) i`);
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source)
       SELECT p.id, h.id, 'works_at', $1, 'markdown' FROM pages p, pages h WHERE h.slug = $2 AND p.slug LIKE 'people/p-%' ORDER BY p.slug`, [SAID, EMPLOYER]);
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter, content_hash, updated_at)
       SELECT 'default', 'companies/c-' || lpad(i::text, 4, '0'), 'company', 'Company ' || i, 'A company.', '', '{}'::jsonb, 'c' || md5(i::text), now() - interval '1 day'
         FROM generate_series(1, ${NOTES}) i`);
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source)
       SELECT p.id, c.id, 'founded', $1, 'markdown' FROM pages p, pages c
        WHERE p.slug LIKE 'people/p-%' AND c.slug LIKE 'companies/c-%' AND right(c.slug, 2) = right(p.slug, 2)`, [SAID]);
    await engine.executeRaw(
      `INSERT INTO link_relationships (from_page_id, to_page_id, link_type, scope, source_id, semantics, valid_ranges, status_now, last_end, evidence_hash)
       SELECT p.id, h.id, 'works_at', scope, 'default', 'state', '{[2020-01-01,2024-01-01)}'::datemultirange, 'ended', '2024-01-01', 'x'
         FROM pages p, pages h, unnest(ARRAY['all', 'world']) scope WHERE h.slug = $1 AND p.slug LIKE 'people/p-%0'`, [EMPLOYER]);
    await engine.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, created_at)
       SELECT 'default', $2, 'Fact ' || i || ': ' || repeat($1, 6), 'fact', 'test', 'world', now() - interval '2 hours' + i * interval '1 second'
         FROM generate_series(1, ${FACTS}) i`, [SAID, HUB]);
  }, 120_000);
  afterAll(async () => { await close?.(); });

  for (const [tool, args, slugOf] of [
    ['get_backlinks', {}, (r: R) => r.from_slug],
    ['get_backlinks', { limit: 500, link_type: 'mentions' }, (r: R) => r.from_slug],
    ['get_links', {}, (r: R) => r.to_slug],
  ] as Array<[string, R, (r: R) => string]>) {
    test(`${tool} ${JSON.stringify(args)}: every part is shown, and together they are the whole list`, async () => {
      const whole = (await call(tool, { slug: HUB, limit: 1000, ...(args.link_type ? { link_type: args.link_type } : {}) }, { thinClient: true })).body.map(slugOf);
      expect(whole.length).toBeGreaterThanOrEqual(NOTES);
      const got: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 40; i++) {
        const part = await call(tool, { slug: HUB, ...args, ...(cursor ? { cursor } : {}) });
        expect(part.bytes).toBeLessThanOrEqual(SHOWN_BYTES);
        got.push(...part.body.map(slugOf));
        cursor = part.body.at(-1)?.next_cursor;
        if (!cursor) break;
        expect(part.text).toContain('more match');
      }
      expect(cursor).toBeUndefined();
      expect(got).toEqual(whole);
    }, 60_000);
  }

  test('get_backlinks: the former links left out are counted once, part by part', async () => {
    let [live, former, cursor]: [number, number, string | undefined] = [0, 0, undefined];
    for (let i = 0; i < 40; i++) {
      const part = await call('get_backlinks', { slug: EMPLOYER, ...(cursor ? { cursor } : {}) });
      expect(part.bytes).toBeLessThanOrEqual(SHOWN_BYTES);
      live += part.body.length;
      former += part.meta['gbrain.temporal'].hidden;
      cursor = part.body.at(-1)?.next_cursor;
      if (!cursor) break;
    }
    expect([live, former]).toEqual([NOTES * 0.9, NOTES * 0.1]);
  }, 60_000);

  test('get_backlinks group: page: the same, and the total stays the whole count', async () => {
    const got: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 40; i++) {
      const part = await call('get_backlinks', { slug: HUB, group: 'page', limit: 500, ...(cursor ? { cursor } : {}) });
      expect(part.bytes).toBeLessThanOrEqual(SHOWN_BYTES);
      expect(part.body.total).toBe(NOTES + 1);
      got.push(...part.body.rows.map((r: R) => r.slug));
      cursor = part.body.cursor ?? undefined;
      expect(part.body.truncated).toBe(cursor !== undefined);
      if (!cursor) break;
    }
    expect(got.length).toBe(NOTES + 1);
    expect(new Set(got).size).toBe(NOTES + 1);
  }, 60_000);

  for (const slug of [HUB, 'people/alice-example']) {
    test(`traverse_graph from ${slug}: the nearest links are shown, and it says how many there are`, async () => {
      const whole = (await call('traverse_graph', { slug }, { thinClient: true })).body as unknown as R[];
      const part = await call('traverse_graph', { slug });
      const shown = part.body as unknown as R[];
      expect(part.bytes).toBeLessThanOrEqual(SHOWN_BYTES);
      expect(shown.length).toBeGreaterThan(50);
      expect(shown).toEqual(whole.slice(0, shown.length));
      expect(whole.every((r, i) => i === 0 || r.depth >= whole[i - 1]!.depth)).toBe(true);
      expect(part.text).toContain(`Links 1-${shown.length} of ${whole.length} are here, nearest first`);
      expect(part.text).toContain('get_backlinks');
    }, 60_000);
  }

  test('traverse_graph hops: the best answers are shown, each with its path, and it says how many there are', async () => {
    const args = { slug: EMPLOYER, hops: [{ link_type: 'works_at', toward: 'subject' }, { link_type: 'founded', toward: 'object' }] };
    const whole = (await call('traverse_graph', args, { thinClient: true })).body;
    const part = await call('traverse_graph', args);
    const shown = part.body.answers.length;
    expect(part.bytes).toBeLessThanOrEqual(SHOWN_BYTES);
    expect(shown).toBeGreaterThan(20);
    expect(part.body.answers).toEqual(whole.answers.slice(0, shown));
    expect(part.body.paths).toEqual(whole.paths.slice(0, shown));
    expect(part.text).toContain(`Answers 1-${shown} of ${whole.answers.length} are here, best first`);
  }, 60_000);

  test('delta: every answer is shown, and together they are every changed page and fact, once and in order', async () => {
    const got: string[] = [];
    const facts: number[] = [];
    let args: R = { since: new Date(Date.now() - 3 * 3_600_000).toISOString() };
    let done = false;
    for (let i = 0; i < 40 && !done; i++) {
      const part = await call('delta', args);
      expect(part.bytes).toBeLessThanOrEqual(SHOWN_BYTES);
      got.push(...part.body.pages.map((p: R) => p.slug));
      for (const p of part.body.pages) expect(part.body.text).toContain(p.slug);
      for (const f of part.body.facts) facts.push(Number(/Fact (\d+)/.exec(f.fact)![1]));
      args = { cursor: part.body.next_cursor.cursor };
      done = !part.body.has_more;
    }
    expect(done).toBe(true);
    const notes = got.filter(s => s.startsWith('notes/'));
    expect(notes).toEqual(Array.from({ length: NOTES }, (_, i) => `notes/n-${String(i + 1).padStart(4, '0')}`));
    expect(facts).toEqual(Array.from({ length: FACTS }, (_, i) => i + 1));
  }, 60_000);

  test('context_pack is shown whole', async () => {
    expect((await call('context_pack', { entities: ['Acme Example', 'Alice Example'] })).bytes).toBeLessThanOrEqual(SHOWN_BYTES);
  }, 60_000);

  test('mcp.answer_bytes 0 and a caller that reads whole answers are never cut', async () => {
    const rows = async (more: R) => (await call('get_backlinks', { slug: HUB, limit: 500 }, more)).body.length;
    expect(await rows({ thinClient: true })).toBe(500);
    await engine.setConfig(ANSWER_BYTES_KEY, '0');
    try { expect(await rows({})).toBe(500); } finally { await engine.unsetConfig(ANSWER_BYTES_KEY); }
  }, 60_000);
});
