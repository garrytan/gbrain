/**
 * The entity card shows EDGE_CAP (10) typed edges: outbound first, each side live relationships first, then event and
 * reference ones, then ended ones, each rank in stored order. For a hub it used to read every inbound link and, for a
 * remote reader, send every link's context through the stored-context check (worldLinkContexts), to show ten: on a
 * 20,000-page brain, 11.1M buffers and 2.3 s for one remote `entity` or `context_pack` on a hub with 4,839 inbound links.
 * The card now reads its inbound links a page at a time and checks the contexts of the edges it shows; the edges and
 * their order are unchanged.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

let engine: PGLiteEngine;
const config = { engine: 'pglite' } as any;
const local = { remote: false, sourceId: 'default', config } as any;
const remote = { remote: true, transport: 'stdio' as const, sourceId: 'default', takesHoldersAllowList: ['world'], config } as any;

/** Live (`works_at`, temporal, no relationship row), reference (`knows`, not temporal), ended (`advises` with a past range). */
type Kind = 'live' | 'reference' | 'ended';
const TYPE: Record<Kind, string> = { live: 'works_at', reference: 'knows', ended: 'advises' };
const RANK: Record<Kind, number> = { live: 0, reference: 1, ended: 2 };

async function page(slug: string, title: string, type: string) {
  await engine.putPage(slug, { type, title, compiled_truth: `${title} notes.`, timeline: '' } as never);
}
async function link(from: string, to: string, kind: Kind, context = '') {
  await engine.executeRaw(
    `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source)
     SELECT f.id, t.id, $3, $4, 'frontmatter' FROM pages f, pages t WHERE f.slug = $1 AND t.slug = $2`, [from, to, TYPE[kind], context]);
  if (kind === 'ended') {
    for (const scope of ['all', 'world']) await engine.executeRaw(
      `INSERT INTO link_relationships (from_page_id, to_page_id, link_type, scope, source_id, semantics, valid_ranges, status_now, evidence_hash)
       SELECT f.id, t.id, $3, $4, 'default', 'state', '{[2019-01-01,2020-01-01)}', 'ended', 'fixture'
         FROM pages f, pages t WHERE f.slug = $1 AND t.slug = $2`, [from, to, TYPE[kind], scope]);
  }
}
/** The hub's inbound kinds, in insertion (stored) order; the card's expected edges follow from them alone. */
async function hub(slug: string, title: string, kinds: Kind[], context = false) {
  await page(slug, title, 'person');
  for (const [i, kind] of kinds.entries()) {
    const from = `${slug.replace('people/', 'notes/')}-ref-${String(i).padStart(3, '0')}`;
    await page(from, `Ref ${i}`, 'note');
    await link(from, slug, kind, context ? `CTX ${i} about ${title}` : '');
  }
}
const expected = (slug: string, kinds: Kind[], cap = 10) => kinds
  .map((kind, i) => ({ kind, slug: `${slug.replace('people/', 'notes/')}-ref-${String(i).padStart(3, '0')}` }))
  .sort((a, b) => RANK[a.kind] - RANK[b.kind]).slice(0, cap).map(e => `in ${TYPE[e.kind]} ${e.slug}`);

async function card(name: string, ctx: any) {
  const r: any = await dispatchToolCall(engine, 'entity', { name }, ctx);
  const body = JSON.parse(r.content[0].text);
  return (body.card.edges as Array<{ direction: string; type: string; slug: string; context: string | null }>);
}

const MIXED: Kind[] = [...Array.from({ length: 30 }, () => 'ended' as Kind), ...Array.from({ length: 30 }, (_, i) => (i % 2 ? 'reference' : 'ended') as Kind),
  ...Array.from({ length: 60 }, () => 'live' as Kind)];
const LIVE: Kind[] = Array.from({ length: 120 }, () => 'live' as Kind);

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await hub('people/alice-example', 'Alice Example', MIXED);
  await hub('people/bob-example', 'Bob Example', LIVE, true);
  await page('companies/acme-example', 'Acme Example', 'company');
  await page('companies/beta-example', 'Beta Example', 'company');
  await link('people/bob-example', 'companies/acme-example', 'live');
  await link('people/bob-example', 'companies/beta-example', 'ended');
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

describe('entity card on a hub', () => {
  test('a first page of inbound links with no live edge: the card reads on and shows the live ones, in order', async () => {
    for (const ctx of [local, remote]) {
      const edges = await card('Alice Example', ctx);
      expect(edges.map(e => `${e.direction} ${e.type} ${e.slug}`)).toEqual(expected('people/alice-example', MIXED));
    }
  });

  test('outbound edges first, then inbound ones up to the cap', async () => {
    const edges = await card('Bob Example', local);
    expect(edges.map(e => `${e.direction} ${e.type} ${e.slug}`)).toEqual([
      'out works_at companies/acme-example', 'out advises companies/beta-example',
      ...expected('people/bob-example', LIVE, 8),
    ]);
  });

  test('a remote reader: one page of inbound links is read, and only the shown edges are context-checked', async () => {
    const asks: number[] = [], inboundRows: number[] = [];
    const matches = engine.readLinkContextMatches.bind(engine), raw = engine.executeRaw.bind(engine);
    engine.readLinkContextMatches = (async (a: any) => { asks.push(a.length); return matches(a); }) as typeof engine.readLinkContextMatches;
    engine.executeRaw = (async (sql: string, params?: unknown[]) => {
      const rows = await raw(sql, params as never);
      if (/SELECT (l\.id AS link_id, )?f\.slug AS from_slug, l\.link_type, l\.context/.test(sql)) inboundRows.push(rows.length);
      return rows;
    }) as typeof engine.executeRaw;
    let edges;
    try { edges = await card('Bob Example', remote); } finally { engine.readLinkContextMatches = matches; engine.executeRaw = raw; }
    expect(edges.length).toBe(10);
    expect(edges.map(e => `${e.direction} ${e.type} ${e.slug}`)).toEqual((await card('Bob Example', local)).map(e => `${e.direction} ${e.type} ${e.slug}`));
    expect(asks.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(10);
    expect(inboundRows.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(50);
  });
});
