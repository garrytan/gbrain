/**
 * #9741 + #10644 (part 2):
 *   - findMentionedEntities masks wikilink targets, markdown link destinations, and bare URLs
 *     including balanced-parenthesis URLs while preserving display text and prose offsets.
 *   - MENTION_EXTRACTOR_VERSION is bumped in versions.ts (not shadowed in pass.ts).
 *   - pagesMatchingNames and runMentionPass cut O(N) mention prefilter round trips on large
 *     and multi-source brains.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { findMentionedEntities, tokenizeTitle, type Gazetteer, type GazetteerEntry } from '../src/core/by-mention.ts';

function gazetteerFromEntries(entries: Omit<GazetteerEntry, 'tokens'>[]): Gazetteer {
  const g: Gazetteer = new Map();
  for (const raw of entries) {
    const tokens = tokenizeTitle(raw.title);
    if (!tokens.length) continue;
    const key = tokens[0]!;
    const bucket = g.get(key) ?? [];
    bucket.push({ ...raw, tokens });
    g.set(key, bucket);
  }
  for (const bucket of g.values()) bucket.sort((a, b) => b.tokens.length - a.tokens.length);
  return g;
}
import { MENTION_EXTRACTOR_VERSION as PASS_VERSION, pagesMatchingNames, runMentionPass } from '../src/core/mentions/pass.ts';
import { MENTION_EXTRACTOR_VERSION as CANONICAL_VERSION } from '../src/core/mentions/versions.ts';
import { page, resetMentionBrain } from './helpers/mention-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

describe('mention link-syntax & balanced-paren URL masking (#9741)', () => {
  const g = gazetteerFromEntries([
    { slug: 'products/widget-co', source_id: 'default', title: 'Widget Co' },
    { slug: 'projects/acme-example', source_id: 'default', title: 'Acme Example' },
  ]);
  const scan = (body: string) => findMentionedEntities(body, g, { fromSlug: 'notes/n1', fromSourceId: 'default' });

  test('ignores wikilink targets, markdown destinations, and balanced-paren URLs', () => {
    for (const body of [
      '[[notes/widget-co-launch]]',
      '[[widget-co-launch]]',
      '[[projects/acme-example-kernels|Kernels]]',
      '[Kernels](projects/acme-example-kernels)',
      '[Wiki](https://en.wikipedia.org/wiki/Acme_Example_(company))',
      '[Ref](https://example.com/path_(v2)/Acme_Example_(draft)/index)',
      'https://docs.example.com/widget-co/setup',
      'See (https://en.wikipedia.org/wiki/Widget_Co_(company)) for details.',
      '<https://docs.example.com/acme-example/guide>',
    ]) {
      expect(scan(body), body).toEqual([]);
    }
  });

  test('keeps visible display text and exact offsets after masked links', () => {
    const body = 'See [[projects/other-slug|Acme Example]] and [Widget Co](https://en.wikipedia.org/wiki/Foo_(bar)) today.';
    const hits = scan(body);
    expect(hits.map(h => [h.slug, h.offset])).toEqual([
      ['projects/acme-example', body.indexOf('Acme Example')],
      ['products/widget-co', body.indexOf('Widget Co')],
    ]);

    const afterUrl = 'Read (https://en.wikipedia.org/wiki/Foo_(bar)) with Acme Example.';
    const afterHits = scan(afterUrl);
    expect(afterHits.map(h => [h.slug, h.offset])).toEqual([
      ['projects/acme-example', afterUrl.indexOf('Acme Example')],
    ]);
  });

  test('handles emoji UTF-16 offsets, apostrophes in markdown link URLs, and linear time on unclosed delimiters', () => {
    expect(scan('🚀 see https://example.com/Widget_Co')).toEqual([]);
    const piped = 'See [[🚀/p|Acme Example]] today.';
    expect(scan(piped).map(h => [h.slug, h.offset])).toEqual([
      ['projects/acme-example', piped.indexOf('Acme Example')],
    ]);
    const apos = "(see [bio](people/O'Brien.md) — Acme Example's team)";
    expect(scan(apos).map(h => [h.slug, h.offset])).toEqual([
      ['projects/acme-example', apos.indexOf('Acme Example')],
    ]);
    // Plain [[Title]] wikilink without a slash stays visible so default brains keep title mention edges.
    const plainTitle = 'Spoke with [[Acme Example]] today.';
    expect(scan(plainTitle).map(h => [h.slug, h.offset])).toEqual([
      ['projects/acme-example', plainTitle.indexOf('Acme Example')],
    ]);
    // Unclosed [[ before a later wikilink must not blank intervening prose AND must still mask intervening links/URLs.
    const nestedOpen = 'Note [[draft: met Acme Example about [[projects/other-slug|Roadmap]]';
    expect(scan(nestedOpen).map(h => [h.slug, h.offset])).toEqual([
      ['projects/acme-example', nestedOpen.indexOf('Acme Example')],
    ]);
    expect(scan('[[unclosed [bio](https://example.com/Acme_Example) https://example.com/Acme_Example [[projects/other-slug]]')).toEqual([]);
    // Unclosed ]( with nested paren must not suppress masking of a valid link later on the same line.
    expect(scan('[a](x (y [b](people/Acme_Example.md)')).toEqual([]);
    const t0 = performance.now();
    expect(scan('[['.repeat(30_000) + ' ' + ']('.repeat(30_000))).toEqual([]);
    expect(scan(']('.repeat(30_000) + ')')).toEqual([]);
    expect(scan(']('.repeat(15_000) + ')'.repeat(7_500))).toEqual([]);
    // gstack-timing-ok: regression guard proving O(N) linear time vs quadratic blowup on unclosed/partially-closed delimiters
    expect(performance.now() - t0).toBeLessThan(1_000);
  });

  test('MENTION_EXTRACTOR_VERSION is bumped to 8 in versions.ts and re-exported without shadowing', () => {
    expect(CANONICAL_VERSION).toBe(8);
    expect(PASS_VERSION).toBe(CANONICAL_VERSION);
  });
});

for (const backend of testBackends()) describe(`mention prefilter round trips (${backend}, #10644)`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
    await engine.setConfig('schema_pack', 'gbrain-base-v2');
  }, 180_000);

  afterAll(async () => { await close?.(); }, 180_000);

  beforeEach(async () => { await resetMentionBrain(engine); });

  test('pagesMatchingNames transfers only matched/sentinel rows across >1000 non-matching pages and skips source_id=ANY in all-sources scope', async () => {
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline, frontmatter)
       SELECT 'notes/filler-' || lpad(g::text, 4, '0'), 'default', 'note', 'Filler ' || g, 'Unrelated quarterly notes.', '', '{}'::jsonb
         FROM generate_series(1, 1200) AS g`,
    );
    const [matchRow] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline, frontmatter)
       VALUES ('notes/hit', 'default', 'note', 'Hit', 'Talked to Cobalt Forge yesterday.', '', '{}'::jsonb) RETURNING id`,
    );

    let queries = 0;
    let wireRows = 0;
    let usedSourceAny = false;
    const origExec = engine.executeRaw;
    const spy = spyOn(engine, 'executeRaw').mockImplementation((async function (this: BrainEngine, sql: string, params?: unknown[]) {
      queries++;
      if (sql.includes('source_id = ANY($1::text[])')) usedSourceAny = true;
      const rows = await (origExec as (...a: unknown[]) => Promise<unknown[]>).call(this, sql, params);
      wireRows += rows.length;
      return rows;
    }) as never);
    try {
      const added: Gazetteer = new Map([['cobalt', [{ slug: 'companies/cobalt-forge', source_id: 'default', title: 'Cobalt Forge', tokens: ['cobalt', 'forge'] }]]]);
      const res = await pagesMatchingNames(engine, ['default'], added, true, Date.now() + 30_000, true);
      expect(res).toEqual({ ids: [Number(matchRow!.id)], through: null });
      // Bounded 500-row batches (no trailing empty 4th batch!), returning 1 row per batch (3 rows total, not 1201!)
      expect(queries).toBe(3);
      expect(wireRows).toBe(3);
      expect(usedSourceAny).toBe(false);
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  test('cross-source multi-source pass scans shared page corpus once across multiple sources adding names', async () => {
    await engine.setConfig('link_resolution.cross_source', 'true');
    for (const s of ['src-a', 'src-b', 'src-c']) {
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING", [s]);
    }
    await page(engine, 'companies/seed-a', 'company', 'Seed Alpha', 'Seed.', { sourceId: 'src-a' });
    await page(engine, 'companies/seed-b', 'company', 'Seed Beta', 'Seed.', { sourceId: 'src-b' });
    await page(engine, 'companies/seed-c', 'company', 'Seed Gamma', 'Seed.', { sourceId: 'src-c' });
    await page(engine, 'notes/n1', 'note', 'N1', 'Met Nova Alpha and Nova Beta and Nova Gamma.', { sourceId: 'default' });
    await runMentionPass(engine);

    await page(engine, 'companies/nova-a', 'company', 'Nova Alpha', 'New A.', { sourceId: 'src-a' });
    await page(engine, 'companies/nova-b', 'company', 'Nova Beta', 'New B.', { sourceId: 'src-b' });
    await page(engine, 'companies/nova-c', 'company', 'Nova Gamma', 'New C.', { sourceId: 'src-c' });

    let prefilterScans = 0;
    let usedSourceAnyInFullScan = false;
    let upfrontBatchReads = 0;
    const origExec = engine.executeRaw;
    const spy = spyOn(engine, 'executeRaw').mockImplementation((async function (this: BrainEngine, sql: string, params?: unknown[]) {
      if (sql.includes("frontmatter->'mention_ignore' AS mention_ignore") && sql.includes('ORDER BY id LIMIT $')) {
        prefilterScans++;
        if (sql.includes('source_id = ANY($1::text[])')) usedSourceAnyInFullScan = true;
      }
      if (sql.includes('FROM mention_gazetteer_entries WHERE source_id') && Array.isArray(params?.[0]) && (params[0] as unknown[]).length > 1) upfrontBatchReads++;
      return (origExec as (...a: unknown[]) => Promise<unknown>).call(this, sql, params);
    }) as never);
    try {
      const passRes = await runMentionPass(engine);
      expect(passRes.state).toBe('complete');
      // Batched upfront entry read + shared single prefilter scan using pages_pkey (no N-source ANY array)!
      expect(prefilterScans).toBe(1);
      expect(usedSourceAnyInFullScan).toBe(false);
      expect(upfrontBatchReads).toBe(1);
    } finally {
      spy.mockRestore();
    }

    const linked = await engine.executeRaw<{ slug: string }>(
      `SELECT t.slug FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
        WHERE f.slug = 'notes/n1' AND l.link_source = 'mentions' ORDER BY t.slug`,
    );
    expect(linked.map(r => r.slug)).toEqual(['companies/nova-a', 'companies/nova-b', 'companies/nova-c']);

    // Shadowing regression: page mentions ONLY "Orbit Labs". src-a retires "Orbit Labs" while src-b
    // adds "Orbit" in the same pass; a merged gazetteer would let removed "Orbit Labs" shadow "Orbit",
    // whereas per-source attribution invalidates notes/overlap for src-b so it links to companies/orbit.
    await page(engine, 'companies/orbit-labs', 'company', 'Orbit Labs', 'Labs.', { sourceId: 'src-a' });
    await page(engine, 'notes/overlap', 'note', 'Overlap', 'Spoke with Orbit Labs today.', { sourceId: 'default' });
    await runMentionPass(engine);
    await engine.deletePage('companies/orbit-labs', { sourceId: 'src-a' });
    await page(engine, 'companies/orbit', 'company', 'Orbit', 'Core.', { sourceId: 'src-b' });
    const overlapPass = await runMentionPass(engine);
    expect(overlapPass.state).toBe('complete');
    const overlapLinks = await engine.executeRaw<{ slug: string }>(
      `SELECT t.slug FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
        WHERE f.slug = 'notes/overlap' AND l.link_source = 'mentions' ORDER BY t.slug`,
    );
    expect(overlapLinks.map(r => r.slug)).toEqual(['companies/orbit']);
  }, 60_000);
});
