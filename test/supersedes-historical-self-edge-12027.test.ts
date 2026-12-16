/**
 * Regression suite for #12027: historical frontmatter links (`supersedes` and `amends`)
 * must keep their explicit historical target instead of following `superseded_by` / `merged_into`
 * retirement pointers back to the live replacement page, and `supersedingPageSlugs` must ignore
 * pre-existing self-edges (`from_page_id = to_page_id`) so a current page never downranks itself.
 *
 * Covers:
 * - Contributor scenario with bundled `amends-example` pack (2 passes + applySupersedeDownrank + hybridSearch)
 * - Gap 1: Step 1 exact slug and rename-alias (`slug_aliases`) resolution to a retired page
 * - Gap 2: Step 2.5 `globalBasename` and `resolveBasenameMatches` fallback (including soft-delete filtering and cache separation)
 * - Gap 3: Step 3 fuzzy title (`findByTitleFuzzy`) and Step 4 live keyword search (`searchKeyword`)
 * - Gap 4: Pre-existing self-edge defense in `supersedingPageSlugs` / `applySupersedeDownrank`
 * - Gap 5: Sibling `amends` historical resolution with bundled `amends-example` pack (plus `since` relationship preservation)
 * - Non-regression: ordinary links (`related`) still follow `superseded_by` / `merged_into` retirement (#11205)
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { importFromContent } from '../src/core/import-file.ts';
import {
  extractFrontmatterLinks,
  makeResolver,
  type LinkExtractionPack,
  type ResolveOptions,
  type SlugResolver,
} from '../src/core/link-extraction.ts';
import { prepareAutomaticLinks } from '../src/core/persistence/links-preparation.ts';
import {
  applySupersedeDownrank,
  hybridSearch,
  SUPERSEDE_PENALTY,
  _resetSupersedeProbeForTests,
} from '../src/core/search/hybrid.ts';
import { loadPackFromFile } from '../src/core/schema-pack/loader.ts';
import { setPackRelationSemantics } from '../src/core/link-validity.ts';
import { EXAMPLE_PACK, useExamplePack } from './helpers/amends-ranking-scenarios.ts';
import type { SearchResult } from '../src/core/types.ts';

setDefaultTimeout(60_000);

const EXAMPLE_PACK_PATH = fileURLToPath(new URL('../examples/schema-packs/amends-example/pack.yaml', import.meta.url));
const amendsExamplePack = loadPackFromFile(EXAMPLE_PACK_PATH);

let engine: PGLiteEngine;
let restorePacks: () => void;

beforeAll(async () => {
  restorePacks = useExamplePack();
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
  resetGateway();
  setPackRelationSemantics(new Map());
  restorePacks();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  _resetSupersedeProbeForTests();
  configureGateway({ env: {} } as never);
  setPackRelationSemantics(new Map());
  await engine.setConfig('schema_pack.source.default', EXAMPLE_PACK);
});

async function runAutoLinks(slug: string, sourceId = 'default'): Promise<void> {
  const snapshot = await engine.readPageSnapshot(slug, { sourceId });
  if (!snapshot) throw new Error(`page missing: ${slug}`);
  const op = await prepareAutomaticLinks(engine, slug, snapshot.page, sourceId, true);
  await engine.transaction(async tx => {
    await tx.lockPageKeys(op.pageKeys);
    return op.apply(tx);
  });
}

async function linksOfType(linkType: string): Promise<Array<{ src: string; dst: string }>> {
  return engine.executeRaw<{ src: string; dst: string }>(
    `SELECT f.slug AS src, t.slug AS dst
       FROM links l
       JOIN pages f ON l.from_page_id = f.id
       JOIN pages t ON l.to_page_id = t.id
      WHERE l.link_type = $1
      ORDER BY f.slug, t.slug`,
    [linkType],
  );
}

function makeHit(slug: string, page_id: number, score = 1.0): SearchResult {
  return {
    slug,
    page_id,
    title: slug,
    type: 'contract',
    chunk_text: `body of ${slug}`,
    chunk_source: 'compiled_truth',
    chunk_id: page_id * 1000,
    chunk_index: 0,
    score,
    stale: false,
    source_id: 'default',
  } as unknown as SearchResult;
}

describe('#12027 contributor scenario with bundled amends-example pack', () => {
  test('new supersedes old while old sets superseded_by new: keeps new->old edge, no self-edge, and ranks new above old', async () => {
    const sharedBody = 'Zephyrite covenant master terms for annual licensing and support.';
    await importFromContent(
      engine,
      'contracts/old-msa',
      `---\ntype: contract\ntitle: Old MSA\nsuperseded_by: contracts/new-msa\n---\n\n${sharedBody}\n`,
      { noEmbed: true, sourceId: 'default' },
    );
    await importFromContent(
      engine,
      'contracts/new-msa',
      `---\ntype: contract\ntitle: New MSA\nsupersedes:\n  - contracts/old-msa\n---\n\n${sharedBody}\n`,
      { noEmbed: true, sourceId: 'default' },
    );
    const oldPage = (await engine.getPage('contracts/old-msa', { sourceId: 'default' }))!;
    const newPage = (await engine.getPage('contracts/new-msa', { sourceId: 'default' }))!;

    // Run two full automatic link preparation/apply passes (matching the contributor repro).
    for (let pass = 1; pass <= 2; pass++) {
      await runAutoLinks('contracts/new-msa');
      expect(await linksOfType('supersedes')).toEqual([
        { src: 'contracts/new-msa', dst: 'contracts/old-msa' },
      ]);

      _resetSupersedeProbeForTests();
      const hits = [makeHit('contracts/old-msa', Number(oldPage.id), 1.0), makeHit('contracts/new-msa', Number(newPage.id), 1.0)];
      await applySupersedeDownrank(hits, engine);

      const oldHit = hits.find(h => h.slug === 'contracts/old-msa')!;
      const newHit = hits.find(h => h.slug === 'contracts/new-msa')!;
      expect(oldHit.score).toBeCloseTo(SUPERSEDE_PENALTY, 6);
      expect(oldHit.superseded).toBe(true);
      expect(oldHit.superseded_by).toBe('contracts/new-msa');
      expect(newHit.score).toBeCloseTo(1.0, 6);
      expect(newHit.superseded).toBeUndefined();
      expect(newHit.superseded_by).toBeUndefined();
    }

    // End-to-end hybridSearch: the replacement document ranks strictly above the superseded document.
    _resetSupersedeProbeForTests();
    const results = await hybridSearch(engine, 'zephyrite covenant annual licensing', { limit: 10, useCache: false });
    const oldRank = results.findIndex(r => r.slug === 'contracts/old-msa');
    const newRank = results.findIndex(r => r.slug === 'contracts/new-msa');
    expect(newRank).toBeGreaterThanOrEqual(0);
    expect(oldRank).toBeGreaterThan(newRank);
    expect(results[newRank]!.superseded).toBeUndefined();
    expect(results[oldRank]!.superseded).toBe(true);
    expect(results[oldRank]!.superseded_by).toBe('contracts/new-msa');
    expect(results[newRank]!.score).toBeGreaterThan(results[oldRank]!.score);
  });
});

describe('#12027 Gap 1: Step 1 exact and rename-alias resolution', () => {
  test('supersedes targeting a rename alias of a retired page resolves to the retired page, not its replacement', async () => {
    await importFromContent(
      engine,
      'contracts/old-renamed',
      '---\ntype: contract\ntitle: Old Renamed\nsuperseded_by: contracts/new-renamed\n---\n\nOld text.\n',
      { noEmbed: true, sourceId: 'default' },
    );
    await importFromContent(
      engine,
      'contracts/new-renamed',
      '---\ntype: contract\ntitle: New Renamed\nsupersedes: [contracts/legacy-slug]\n---\n\nNew text.\n',
      { noEmbed: true, sourceId: 'default' },
    );
    await engine.executeRaw(
      `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ($1, $2, $3)`,
      ['default', 'contracts/legacy-slug', 'contracts/old-renamed'],
    );

    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    const supersedesRes = await extractFrontmatterLinks(
      'contracts/new-renamed',
      'contract' as never,
      { supersedes: ['contracts/legacy-slug'] },
      resolver,
      false,
      amendsExamplePack,
    );
    expect(supersedesRes.candidates.map(c => [c.fromSlug, c.targetSlug, c.linkType])).toEqual([
      ['contracts/new-renamed', 'contracts/old-renamed', 'supersedes'],
    ]);

    // Ordinary links still follow both the rename alias and the retirement pointer (#11205).
    const relatedRes = await extractFrontmatterLinks(
      'notes/overview',
      'note',
      { related: ['contracts/legacy-slug'] },
      resolver,
      false,
      amendsExamplePack,
    );
    expect(relatedRes.candidates.map(c => [c.targetSlug, c.linkType])).toEqual([
      ['contracts/new-renamed', 'related_to'],
    ]);
  });

  test('Step 2 dir-hint resolution keeps historical target for supersedes while ordinary links follow retirement', async () => {
    const hintedPack: LinkExtractionPack = {
      page_types: [
        { name: 'contract', primitive: 'temporal', path_prefixes: ['contracts/'], aliases: [], extractable: false, expert_routing: false },
      ],
      link_types: [
        { name: 'supersedes', inference: { page_type: 'contract', target_type: 'contract' } },
      ],
      frontmatter_links: [
        { page_type: 'contract', fields: ['supersedes'], link_type: 'supersedes' },
      ],
    };
    await importFromContent(
      engine,
      'contracts/old-hinted',
      '---\ntype: contract\ntitle: Old Hinted\nsuperseded_by: contracts/new-hinted\n---\n\nOld.\n',
      { noEmbed: true, sourceId: 'default' },
    );
    await importFromContent(
      engine,
      'contracts/new-hinted',
      '---\ntype: contract\ntitle: New Hinted\nsupersedes: [old-hinted]\n---\n\nNew.\n',
      { noEmbed: true, sourceId: 'default' },
    );

    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    const res = await extractFrontmatterLinks(
      'contracts/new-hinted',
      'contract' as never,
      { supersedes: ['old-hinted'] },
      resolver,
      false,
      hintedPack,
      () => 'contract',
    );
    expect(res.candidates.map(c => [c.fromSlug, c.targetSlug, c.linkType])).toEqual([
      ['contracts/new-hinted', 'contracts/old-hinted', 'supersedes'],
    ]);
    expect(await resolver.resolve('old-hinted', 'contracts')).toBe('contracts/new-hinted');
  });
});

describe('#12027 Gap 2: Step 2.5 globalBasename and resolveBasenameMatches fallback', () => {
  test('globalBasename keeps retired target for supersedes, excludes soft-deleted shadows, and isolates cache from ordinary links', async () => {
    await importFromContent(
      engine,
      'contracts/old-base',
      '---\ntype: contract\ntitle: Legacy Charter\nsuperseded_by: contracts/new-base\n---\n\nOld.\n',
      { noEmbed: true, sourceId: 'default' },
    );
    await importFromContent(
      engine,
      'archive/old-base',
      '---\ntype: contract\ntitle: Deleted Duplicate Base\n---\n\nDeleted.\n',
      { noEmbed: true, sourceId: 'default' },
    );
    await engine.softDeletePage('archive/old-base', { sourceId: 'default' });
    await importFromContent(
      engine,
      'contracts/new-base',
      '---\ntype: contract\ntitle: New Base\nsupersedes: ["[[old-base]]"]\nrelated: ["[[old-base]]"]\n---\n\nNew.\n',
      { noEmbed: true, sourceId: 'default' },
    );

    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    // Direct resolver checks: historical vs live must not pollute each other's caches.
    expect(await resolver.resolveBasenameMatches!('old-base', { historical: true })).toEqual(['contracts/old-base']);
    expect(await resolver.resolveBasenameMatches!('old-base')).toEqual(['contracts/new-base']);
    expect(await resolver.resolve('old-base', '', { globalBasename: true, selfSlug: 'contracts/new-base', historical: true }))
      .toBe('contracts/old-base');

    // Same page with both supersedes and related referencing the same basename on one resolver instance.
    const fm = await extractFrontmatterLinks(
      'contracts/new-base',
      'contract' as never,
      { supersedes: ['[[old-base]]'], related: ['[[old-base]]'] },
      resolver,
      true,
      amendsExamplePack,
    );
    expect(fm.candidates.filter(c => c.linkType === 'supersedes').map(c => [c.fromSlug, c.targetSlug])).toEqual([
      ['contracts/new-base', 'contracts/old-base'],
    ]);
    // For ordinary `related`, globalBasename follows retirement to contracts/new-base, then filters out selfSlug.
    expect(fm.candidates.filter(c => c.linkType === 'related_to')).toEqual([]);

    // Another page's ordinary `related` still resolves [[old-base]] -> contracts/new-base.
    const otherFm = await extractFrontmatterLinks(
      'notes/index-page',
      'note',
      { related: ['[[old-base]]'] },
      resolver,
      true,
      amendsExamplePack,
    );
    expect(otherFm.candidates.map(c => [c.targetSlug, c.linkType])).toEqual([
      ['contracts/new-base', 'related_to'],
    ]);
  });

  test('extractFrontmatterLinks passes { historical: true } to resolveBasenameMatches fallback when resolve() returns null', async () => {
    const calls: Array<{ name: string; opts?: Pick<ResolveOptions, 'historical'> }> = [];
    const customResolver: SlugResolver = {
      async resolve() { return null; },
      async resolveBasenameMatches(name, opts) {
        calls.push({ name, opts });
        return opts?.historical ? ['contracts/old-fallback'] : ['contracts/new-fallback'];
      },
    };

    const res = await extractFrontmatterLinks(
      'contracts/new-fallback',
      'contract' as never,
      { supersedes: ['[[old-fallback]]'], related: ['[[old-fallback]]'] },
      customResolver,
      true,
      amendsExamplePack,
    );
    expect(res.candidates.map(c => [c.fromSlug, c.targetSlug, c.linkType])).toEqual([
      ['contracts/new-fallback', 'contracts/old-fallback', 'supersedes'],
    ]);
    expect(calls).toEqual([
      { name: 'old-fallback', opts: undefined },
      { name: 'old-fallback', opts: { historical: true } },
    ]);
  });
});

describe('#12027 Gap 3: Step 3 fuzzy title and Step 4 live keyword fallback', () => {
  test('Step 3 findByTitleFuzzy keeps retired target for supersedes and follows retirement for ordinary links', async () => {
    await importFromContent(
      engine,
      'contracts/old-fuzzy',
      '---\ntype: contract\ntitle: Quantum Ledger Covenant\nsuperseded_by: contracts/new-fuzzy\n---\n\nOld.\n',
      { noEmbed: true, sourceId: 'default' },
    );
    await importFromContent(
      engine,
      'contracts/new-fuzzy',
      '---\ntype: contract\ntitle: Revised Platform Schedule\nsupersedes: ["Quantum Ledger Covenant"]\n---\n\nNew.\n',
      { noEmbed: true, sourceId: 'default' },
    );

    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    const supersedesRes = await extractFrontmatterLinks(
      'contracts/new-fuzzy',
      'contract' as never,
      { supersedes: ['Quantum Ledger Covenant'] },
      resolver,
      false,
      amendsExamplePack,
    );
    expect(supersedesRes.candidates.map(c => [c.fromSlug, c.targetSlug, c.linkType])).toEqual([
      ['contracts/new-fuzzy', 'contracts/old-fuzzy', 'supersedes'],
    ]);

    const relatedRes = await extractFrontmatterLinks(
      'notes/summary',
      'note',
      { related: ['Quantum Ledger Covenant'] },
      resolver,
      false,
      amendsExamplePack,
    );
    expect(relatedRes.candidates.map(c => [c.targetSlug, c.linkType])).toEqual([
      ['contracts/new-fuzzy', 'related_to'],
    ]);
  });

  test('Step 4 live searchKeyword fallback keeps retired and dead-end historical targets without following retirement', async () => {
    await importFromContent(
      engine,
      'contracts/old-kw',
      '---\ntype: contract\ntitle: Old KW\nsuperseded_by: contracts/new-kw\n---\n\nOld.\n',
      { noEmbed: true, sourceId: 'default' },
    );
    await importFromContent(
      engine,
      'contracts/new-kw',
      '---\ntype: contract\ntitle: New KW\n---\n\nNew.\n',
      { noEmbed: true, sourceId: 'default' },
    );
    await importFromContent(
      engine,
      'contracts/deadend-kw',
      '---\ntype: contract\ntitle: Deadend KW\nsuperseded_by: contracts/missing-successor\n---\n\nDeadend.\n',
      { noEmbed: true, sourceId: 'default' },
    );

    const liveEngine = {
      getPage: engine.getPage.bind(engine),
      readRetirementHop: engine.readRetirementHop.bind(engine),
      findByTitleFuzzy: async () => null,
      searchKeyword: async (q: string) => q === 'Retired Keyword Ref'
        ? [{ slug: 'contracts/old-kw', title: 'Old KW', type: 'contract', score: 0.95 }]
        : q === 'Deadend Keyword Ref'
          ? [{ slug: 'contracts/deadend-kw', title: 'Deadend KW', type: 'contract', score: 0.95 }]
          : [],
    };
    const resolver = makeResolver(liveEngine as never, { mode: 'live', sourceId: 'default' });

    const supersedesRes = await extractFrontmatterLinks(
      'contracts/new-kw',
      'contract' as never,
      { supersedes: ['Retired Keyword Ref', 'Deadend Keyword Ref'] },
      resolver,
      false,
      amendsExamplePack,
    );
    expect(supersedesRes.candidates.map(c => [c.fromSlug, c.targetSlug, c.linkType])).toEqual([
      ['contracts/new-kw', 'contracts/old-kw', 'supersedes'],
      ['contracts/new-kw', 'contracts/deadend-kw', 'supersedes'],
    ]);

    // Ordinary links still follow retirement and drop dead-end chains (#11205).
    const relatedRes = await extractFrontmatterLinks(
      'notes/summary',
      'note',
      { related: ['Retired Keyword Ref', 'Deadend Keyword Ref'] },
      resolver,
      false,
      amendsExamplePack,
    );
    expect(relatedRes.candidates.map(c => c.targetSlug)).toEqual(['contracts/new-kw']);
    expect(relatedRes.unresolved.map(u => u.name)).toEqual(['Deadend Keyword Ref']);
  });
});

describe('#12027 Gap 4: pre-existing self-edge defense in supersedingPageSlugs', () => {
  test('a pre-existing self-edge never downranks a live page while a distinct live superseder still does', async () => {
    const solo = await engine.putPage('contracts/solo-current', {
      type: 'contract',
      title: 'Solo Current',
      compiled_truth: 'Active contract.',
    }, { sourceId: 'default' });
    const oldDoc = await engine.putPage('contracts/old-with-self', {
      type: 'contract',
      title: 'Old With Self',
      compiled_truth: 'Replaced contract.',
    }, { sourceId: 'default' });
    const replacement = await engine.putPage('contracts/real-replacement', {
      type: 'contract',
      title: 'Real Replacement',
      compiled_truth: 'Current replacement.',
    }, { sourceId: 'default' });

    // Simulate pre-existing corrupt self-edges written before this fix.
    await engine.addLink('contracts/solo-current', 'contracts/solo-current', '', 'supersedes', 'frontmatter');
    await engine.addLink('contracts/old-with-self', 'contracts/old-with-self', '', 'supersedes', 'frontmatter');
    await engine.addLink('contracts/real-replacement', 'contracts/old-with-self', '', 'supersedes', 'frontmatter');

    expect(await engine.supersedingPageSlugs([solo.id])).toEqual(new Map());
    expect(await engine.supersedingPageSlugs([solo.id], { sourceId: 'default' })).toEqual(new Map());
    expect(await engine.supersedingPageSlugs([oldDoc.id])).toEqual(new Map([[oldDoc.id, 'contracts/real-replacement']]));
    expect(await engine.supersedingPageSlugs([oldDoc.id], { sourceId: 'default' })).toEqual(new Map([[oldDoc.id, 'contracts/real-replacement']]));

    const hits = [
      makeHit('contracts/solo-current', solo.id, 1.0),
      makeHit('contracts/old-with-self', oldDoc.id, 1.0),
      makeHit('contracts/real-replacement', replacement.id, 1.0),
    ];
    await applySupersedeDownrank(hits, engine);

    expect(hits[0]!.score).toBeCloseTo(1.0, 6);
    expect(hits[0]!.superseded).toBeUndefined();
    expect(hits[1]!.score).toBeCloseTo(SUPERSEDE_PENALTY, 6);
    expect(hits[1]!.superseded).toBe(true);
    expect(hits[1]!.superseded_by).toBe('contracts/real-replacement');
    expect(hits[2]!.score).toBeCloseTo(1.0, 6);
    expect(hits[2]!.superseded).toBeUndefined();
  });
});

describe('#12027 Gap 5: sibling amends historical target preservation', () => {
  test('amends keeps its retired historical contract target across exact, title, and basename lookups without repointing or self-linking', async () => {
    await importFromContent(
      engine,
      'contracts/alpha-master-agreement',
      '---\ntype: contract\ntitle: Alpha Master Agreement\nsuperseded_by: contracts/beta-replacement-agreement\n---\n\nOriginal agreement.\n',
      { noEmbed: true, sourceId: 'default' },
    );
    await importFromContent(
      engine,
      'contracts/beta-replacement-agreement',
      '---\ntype: contract\ntitle: Beta Replacement Agreement\nsupersedes: [contracts/alpha-master-agreement]\namends: [contracts/alpha-master-agreement]\n---\n\nReplacement.\n',
      { noEmbed: true, sourceId: 'default' },
    );
    await importFromContent(
      engine,
      'contracts/alpha-master-agreement-amendment-1',
      [
        '---',
        'type: contract',
        'title: Alpha Master Agreement Amendment 1',
        'amends:',
        '  - name: Alpha Master Agreement',
        '    since: 2026-06-01',
        '---',
        '',
        'Amends original fee schedule.',
        '',
      ].join('\n'),
      { noEmbed: true, sourceId: 'default' },
    );

    await runAutoLinks('contracts/beta-replacement-agreement');
    await runAutoLinks('contracts/alpha-master-agreement-amendment-1');

    expect(await linksOfType('supersedes')).toEqual([
      { src: 'contracts/beta-replacement-agreement', dst: 'contracts/alpha-master-agreement' },
    ]);
    expect(await linksOfType('amends')).toEqual([
      { src: 'contracts/alpha-master-agreement-amendment-1', dst: 'contracts/alpha-master-agreement' },
      { src: 'contracts/beta-replacement-agreement', dst: 'contracts/alpha-master-agreement' },
    ]);

    const rels = await engine.executeRaw<{ src: string; dst: string; scope: string; first_start: string | null }>(
      `SELECT f.slug AS src, t.slug AS dst, lr.scope, lr.first_start::text AS first_start
         FROM link_relationships lr
         JOIN pages f ON f.id = lr.from_page_id
         JOIN pages t ON t.id = lr.to_page_id
        WHERE lr.link_type = 'amends' AND f.slug = 'contracts/alpha-master-agreement-amendment-1'
        ORDER BY lr.scope`,
    );
    expect(rels).toEqual([
      { src: 'contracts/alpha-master-agreement-amendment-1', dst: 'contracts/alpha-master-agreement', scope: 'all', first_start: '2026-06-01' },
      { src: 'contracts/alpha-master-agreement-amendment-1', dst: 'contracts/alpha-master-agreement', scope: 'world', first_start: '2026-06-01' },
    ]);

    // Global-basename amends reference also preserves the retired historical contract.
    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    const basenameAmends = await extractFrontmatterLinks(
      'contracts/beta-replacement-agreement',
      'contract' as never,
      { amends: ['[[alpha-master-agreement]]'] },
      resolver,
      true,
      amendsExamplePack,
    );
    expect(basenameAmends.candidates.map(c => [c.fromSlug, c.targetSlug, c.linkType])).toEqual([
      ['contracts/beta-replacement-agreement', 'contracts/alpha-master-agreement', 'amends'],
    ]);
  });

  test('negative paths: Step 4 soft-deleted hit, qualified fallback without resolveQualified, stale basename slug, and symmetric cache-key isolation', async () => {
    await importFromContent(
      engine,
      'contracts/deleted-kw',
      `---
type: contract
title: Deleted KW
---
# Deleted KW
`,
      { noEmbed: true, sourceId: 'default' },
    );
    await engine.softDeletePage('contracts/deleted-kw', { sourceId: 'default' });

    // Step 4 live searchKeyword drops a soft-deleted hit when getPage returns null.
    const kwDeleted = makeResolver(
      {
        getPage: engine.getPage.bind(engine),
        findByTitleFuzzy: async () => null,
        searchKeyword: async () => [
          { slug: 'contracts/deleted-kw', title: 'Deleted KW', type: 'contract', score: 0.95 },
        ],
      } as never,
      { mode: 'live', sourceId: 'default' },
    );
    expect(await kwDeleted.resolve('Deleted KW', '', { historical: true })).toBeNull();

    // Qualified-target fallback passes { historical: true } when resolver omits resolveQualified.
    const calls: Array<{ name: string; opts: unknown }> = [];
    const noQualifiedResolver: SlugResolver = {
      async resolve(name, _dirHint, opts) {
        calls.push({ name, opts });
        return 'contracts/live-kept';
      },
    };
    const qualRes = await extractFrontmatterLinks(
      'contracts/newer-kept',
      'contract' as never,
      { supersedes: ['[[other:contracts/live-kept]]'] },
      noQualifiedResolver,
      false,
      amendsExamplePack,
    );
    expect(calls).toEqual([{ name: 'other:contracts/live-kept', opts: { historical: true } }]);
    expect(qualRes.candidates.map(c => [c.fromSlug, c.targetSlug, c.targetSourceId])).toEqual([
      ['contracts/newer-kept', 'contracts/live-kept', 'other'],
    ]);

    // liveBasenameMatches drops a stale slug from getAllSlugs when getPage returns null
    // and keeps historical/live cache keys isolated symmetrically across both prefixes.
    const staleSlugResolver = makeResolver(
      {
        getAllSlugs: async () => ['contracts/deleted-kw', 'contracts/live-kept'],
        getPage: async (slug: string) => (slug === 'contracts/live-kept'
          ? { slug, source_id: 'default', title: 'Live Kept', type: 'contract', frontmatter: { superseded_by: 'contracts/newer-kept' } }
          : null),
        readRetirementHop: async () => null,
      } as never,
      { mode: 'batch', sourceId: 'default' },
    );
    expect(await staleSlugResolver.resolveBasenameMatches!('deleted-kw', { historical: true })).toEqual([]);
    expect(await staleSlugResolver.resolveBasenameMatches!('live-kept', { historical: true })).toEqual(['contracts/live-kept']);
    expect(await staleSlugResolver.resolveBasenameMatches!('live-kept')).toEqual([]);
    expect(await staleSlugResolver.resolveBasenameMatches!('h\u0000live-kept')).toEqual([]);
    expect(await staleSlugResolver.resolveBasenameMatches!('l\u0000live-kept', { historical: true })).toEqual([]);
  });
});
