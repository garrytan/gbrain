/**
 * #11205 / #11209: makeResolver follows merged_into / superseded_by to the live
 * page across exact slug, dir-hint, alias, globalBasename, fuzzy, and live
 * resolution, and drops dead-end chains even when fuzzy title matching would
 * otherwise hit the retired page. Also verifies #10773 multi-rule pack
 * frontmatter target type matching in extractFrontmatterLinks.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { extractFrontmatterLinks, makeResolver, type LinkExtractionPack } from '../src/core/link-extraction.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const pages: Array<[string, string, string?, string?]> = [
    ['teams/x', 'merged_into: teams/x-abc123', 'X'],
    ['teams/x-abc123', '', 'Team X Live'],
    ['teams/y', 'superseded_by: "[[teams/y-live|Y]]"', 'Y'],
    ['teams/y-live', '', 'Team Y Live'],
    ['teams/chain-a', 'merged_into: teams/chain-b', 'Chain A'],
    ['teams/chain-b', 'superseded_by: teams/chain-c', 'Chain B'],
    ['teams/chain-c', '', 'Chain C Live'],
    ['teams/z', 'merged_into: teams/z-gone', 'Z'],
    ['teams/unscoped-old', 'merged_into: teams/unscoped-live', 'Unscoped Old', 'source-b'],
    ['teams/unscoped-live', '', 'Unscoped Live', 'source-b'],
  ];
  for (const [slug, extra, title, sourceId] of pages) {
    if (sourceId) await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [sourceId]);
    await importFromContent(
      engine,
      slug,
      `---\ntype: concept\ntitle: ${title ?? slug}\n${extra}\n---\n\nnotes.\n`,
      { noEmbed: true, ...(sourceId ? { sourceId } : {}) },
    );
  }
}, 60_000);

afterAll(async () => {
  if (engine) await engine.disconnect();
}, 60_000);

describe('link resolver retirement (#11205)', () => {
  test('bare name with dir hint follows merged_into', async () => {
    const r = makeResolver(engine, { mode: 'batch' });
    expect(await r.resolve('X', 'teams')).toBe('teams/x-abc123');
  });

  test('path-shaped value follows superseded_by wikilink', async () => {
    const r = makeResolver(engine, { mode: 'batch' });
    expect(await r.resolve('teams/y')).toBe('teams/y-live');
  });

  test('multi-hop merged_into -> superseded_by chain resolves to final live page', async () => {
    const r = makeResolver(engine, { mode: 'batch' });
    expect(await r.resolve('teams/chain-a')).toBe('teams/chain-c');
    expect(await r.resolve('Chain A', 'teams')).toBe('teams/chain-c');
  });

  test('live page resolves to itself', async () => {
    const r = makeResolver(engine, { mode: 'batch' });
    expect(await r.resolve('teams/x-abc123')).toBe('teams/x-abc123');
  });

  test('dead-end redirect never links the retired page (even when title matches)', async () => {
    const r = makeResolver(engine, { mode: 'batch' });
    expect(await r.resolve('Z', 'teams')).toBeNull();
    expect(await r.resolve('teams/z')).toBeNull();
  });

  test('unscoped lookup in a non-default source follows retirement inside that source', async () => {
    const r = makeResolver(engine, { mode: 'batch' });
    expect(await r.resolve('teams/unscoped-old')).toBe('teams/unscoped-live');
  });

  test('live-mode keyword search fallback follows merged_into and drops dead-end retired pages', async () => {
    // Use a minimal wrapper engine where exact/fuzzy miss so Step 4 (searchKeyword) is exercised directly.
    const liveEngine = {
      getPage: engine.getPage.bind(engine),
      readRetirementHop: engine.readRetirementHop.bind(engine),
      findByTitleFuzzy: async () => null,
      searchKeyword: async (q: string) => q === 'Retired Keyword'
        ? [{ slug: 'teams/x', title: 'X', type: 'concept', score: 0.95 }]
        : q === 'Deadend Keyword'
          ? [{ slug: 'teams/z', title: 'Z', type: 'concept', score: 0.95 }]
          : [],
    };
    const r = makeResolver(liveEngine as never, { mode: 'live' });
    expect(await r.resolve('Retired Keyword')).toBe('teams/x-abc123');
    expect(await r.resolve('Deadend Keyword')).toBeNull();
  });

  test('global-basename fallback in extractFrontmatterLinks canonicalizes retired pages and drops dead-ends', async () => {
    const r = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    expect(await r.resolveBasenameMatches!('x')).toEqual(['teams/x-abc123']);
    expect(await r.resolveBasenameMatches!('z')).toEqual([]);

    const fmRes = await extractFrontmatterLinks(
      'notes/summary',
      'note',
      { related: ['[[x]]', '[[z]]'] },
      r,
      true,
    );
    expect(fmRes.candidates.map(c => c.targetSlug)).toEqual(['teams/x-abc123']);
    expect(fmRes.unresolved.map(u => u.name)).toEqual(['[[z]]']);
  });
});

describe('extractFrontmatterLinks with multi-rule pack verbs (#10773)', () => {
  test('matches target_type against rules scoped to the page type', async () => {
    const pack: LinkExtractionPack = {
      page_types: [
        { name: 'facility', primitive: 'entity', path_prefixes: ['facilities/'], aliases: [], extractable: false, expert_routing: false },
        { name: 'city', primitive: 'entity', path_prefixes: ['cities/'], aliases: [], extractable: false, expert_routing: false },
        { name: 'process', primitive: 'entity', path_prefixes: ['processes/'], aliases: [], extractable: false, expert_routing: false },
        { name: 'capability', primitive: 'entity', path_prefixes: ['capabilities/'], aliases: [], extractable: false, expert_routing: false },
      ],
      link_types: [
        { name: 'located_at', inference: { page_type: 'project', target_type: 'facility' } },
        { name: 'located_at', inference: { page_type: 'person', target_type: 'city' } },
        { name: 'supports', inference: { page_type: 'system', target_type: 'process' } },
        { name: 'supports', inference: { page_type: 'system', target_type: 'capability' } },
      ],
      frontmatter_links: [
        { page_type: 'person', fields: ['city'], link_type: 'located_at' },
        { page_type: 'system', fields: ['enables'], link_type: 'supports' },
      ],
    };
    const resolver = {
      async resolve(name: string, dirHint?: string | string[]) {
        const hints = Array.isArray(dirHint) ? dirHint : dirHint ? [dirHint] : [];
        if (name === 'Oakville' && hints.includes('cities')) return 'cities/oakville';
        if (name === 'Billing' && hints.includes('capabilities')) return 'capabilities/billing';
        return null;
      },
    };
    const types: Record<string, string> = {
      'cities/oakville': 'city',
      'capabilities/billing': 'capability',
    };
    const personRes = await extractFrontmatterLinks(
      'people/alice-example',
      'person',
      { city: 'Oakville' },
      resolver,
      false,
      pack,
      slug => types[slug],
    );
    expect(personRes.unresolved).toEqual([]);
    expect(personRes.candidates.map(c => [c.targetSlug, c.linkType])).toEqual([['cities/oakville', 'located_at']]);

    const sysRes = await extractFrontmatterLinks(
      'systems/ledger',
      'system' as never,
      { enables: ['Billing'] },
      resolver,
      false,
      pack,
      slug => types[slug],
    );
    expect(sysRes.unresolved).toEqual([]);
    expect(sysRes.candidates.map(c => [c.targetSlug, c.linkType])).toEqual([['capabilities/billing', 'supports']]);
  });
});
