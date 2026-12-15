/**
 * GST-6937: deterministic zero-LLM frontmatter `supersedes` / `superseded_by`
 * mapping in default `FRONTMATTER_LINK_MAP` across PGLite and PostgreSQL 16.
 *
 * Covers all four supersession invariants + schema-pack parity:
 *   1. Directionality & provenance: `B` declaring `supersedes: A` emits
 *      `from=B, to=A, link_type='supersedes', link_source='frontmatter', origin_page_id=B`;
 *      `A` declaring `superseded_by: B` emits `from=B, to=A, link_type='supersedes',
 *      link_source='frontmatter', origin_page_id=A` (never inverted); self-supersession
 *      `A -> A` is rejected/ignored cleanly; multi-hop chains and retired targets keep
 *      their authored target without retirement-redirect loops.
 *   2. Source permissions / isolation: cross-source `supersedes` / `superseded_by`
 *      declarations fail closed (even on federated sources or with
 *      `link_resolution.cross_source=1`); restricted/unreadable targets
 *      (`visibility: private`, `readable_by`, folder access rules) fail closed when
 *      referenced by broader-audience origins; remote callers never see or plant
 *      edges against pages they cannot read.
 *   3. Temporal behavior: ingesting/updating a page with `supersedes:` or
 *      `superseded_by:` creates a cleanly timestamped forward edge without rewriting
 *      historical `page_versions` snapshots or leaking future links before cutoff.
 *   4. Negative controls: `consolidated_into`, `expired_at`, `valid_until`, and
 *      `fact_withdrawals` are never conflated into `supersedes` links, and
 *      non-replacement / replacement prose in bodies creates zero `supersedes` edges.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import {
  FRONTMATTER_LINK_MAP,
  extractFrontmatterLinks,
  extractPageLinks,
  makeResolver,
  type LinkExtractionPack,
} from '../src/core/link-extraction.ts';
import { reconcileSourceLinks, resolveCandidateSources } from '../src/core/link-reconciliation.ts';
import { prepareAutomaticLinks } from '../src/core/persistence/links-preparation.ts';
import { loadActivePackForLocalEngine } from '../src/core/schema-pack/best-effort.ts';
import { loadPackFromFile } from '../src/core/schema-pack/loader.ts';
import { bundledPackPath } from '../src/core/schema-pack/bundled-assets.ts';
import { operationsByName, type AuthInfo, type OperationContext } from '../src/core/operations.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { proposeRevision } from '../src/core/access/policy.ts';
import { enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { extractLinksFromFile } from '../src/commands/extract.ts';
import { exactSupersedesSlugCandidates } from '../src/core/supersedes-links.ts';
import { collectWantedLinks } from '../src/core/wanted-links.ts';
import { filterReadableSupersedesRows } from '../src/core/engine-sql/supersedes-visibility.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

interface StoredSupersedesRow {
  from_slug: string;
  to_slug: string;
  from_source: string;
  to_source: string;
  link_type: string;
  link_source: string | null;
  origin_slug: string | null;
  origin_field: string | null;
  origin_page_id: number | null;
  from_page_id: number;
  to_page_id: number;
  created_at_iso: string;
}

const localCtx = (engine: BrainEngine, sourceId = 'default'): OperationContext => ({
  engine,
  config: { engine: engine.kind === 'postgres' ? 'postgres' : 'pglite' },
  logger: { info() {}, warn() {}, error() {} },
  dryRun: false,
  remote: false,
  sourceId,
  emitNotice() {},
  emitResponseMeta() {},
} as unknown as OperationContext);

async function putViaOp(engine: BrainEngine, slug: string, frontmatterLines: string[], body: string, sourceId = 'default') {
  const snap = await engine.readPageSnapshot(slug, { sourceId });
  const content = ['---', ...frontmatterLines, '---', '', body].join('\n');
  return operationsByName.put_page!.handler(localCtx(engine, sourceId), {
    slug,
    content,
    source_id: sourceId,
    ...(snap ? { expected_revision: snap.revision } : {}),
  });
}

async function supersedesRows(engine: BrainEngine, sourceFilter?: string): Promise<StoredSupersedesRow[]> {
  const where = sourceFilter ? 'AND (f.source_id = $1 OR t.source_id = $1)' : '';
  const rows = await engine.executeRaw<StoredSupersedesRow>(
    `SELECT f.slug AS from_slug, t.slug AS to_slug,
            f.source_id AS from_source, t.source_id AS to_source,
            l.link_type, l.link_source, o.slug AS origin_slug, l.origin_field,
            l.origin_page_id::int AS origin_page_id,
            l.from_page_id::int AS from_page_id,
            l.to_page_id::int AS to_page_id,
            to_char(l.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_iso
       FROM links l
       JOIN pages f ON f.id = l.from_page_id
       JOIN pages t ON t.id = l.to_page_id
  LEFT JOIN pages o ON o.id = l.origin_page_id
      WHERE l.link_type = 'supersedes' ${where}
      ORDER BY f.source_id, f.slug, t.source_id, t.slug, COALESCE(o.slug, '')`,
    sourceFilter ? [sourceFilter] : [],
  );
  return rows;
}

async function setFederated(engine: BrainEngine, sourceId: string, federated: boolean) {
  await engine.executeRaw(
    'UPDATE sources SET config = $2::text::jsonb WHERE id = $1',
    [sourceId, JSON.stringify(federated ? { federated: true } : {})],
  );
}

describe('FRONTMATTER_LINK_MAP default supersession parity', () => {
  test('default FRONTMATTER_LINK_MAP maps supersedes (outgoing) and superseded_by (incoming) for any page type', () => {
    const out = FRONTMATTER_LINK_MAP.find(m => m.fields.includes('supersedes'));
    const inc = FRONTMATTER_LINK_MAP.find(m => m.fields.includes('superseded_by'));
    expect(out).toMatchObject({ fields: ['supersedes'], type: 'supersedes', direction: 'outgoing', dirHint: '' });
    expect(out?.pageType).toBeUndefined();
    expect(inc).toMatchObject({ fields: ['superseded_by'], type: 'supersedes', direction: 'incoming', dirHint: '' });
    expect(inc?.pageType).toBeUndefined();
  });

  test('company-brain pack and custom superseded_by pack rules preserve exact directionality', async () => {
    const slugs = new Set(['decisions/v1', 'decisions/v2', 'notes/old', 'notes/new']);
    const resolver = { async resolve(name: string) { return slugs.has(name) ? name : null; } };
    const companyPack = loadPackFromFile(bundledPackPath('company-brain')!);
    const customPack: LinkExtractionPack = {
      link_types: [{ name: 'supersedes' }],
      frontmatter_links: [
        { page_type: 'decision', fields: ['supersedes'], link_type: 'supersedes' },
        { page_type: 'decision', fields: ['superseded_by'], link_type: 'supersedes' },
      ],
    };

    for (const pack of [null, loadPackFromFile(bundledPackPath('gbrain-base')!), companyPack, customPack]) {
      const fwd = await extractFrontmatterLinks('decisions/v2', 'decision' as never, { supersedes: 'decisions/v1' }, resolver, false, pack);
      expect(fwd.candidates).toHaveLength(1);
      expect(fwd.candidates[0]).toMatchObject({
        fromSlug: 'decisions/v2',
        targetSlug: 'decisions/v1',
        linkType: 'supersedes',
        linkSource: 'frontmatter',
        originSlug: 'decisions/v2',
        originField: 'supersedes',
      });

      const rev = await extractFrontmatterLinks('decisions/v1', 'decision' as never, { superseded_by: 'decisions/v2' }, resolver, false, pack);
      expect(rev.candidates).toHaveLength(1);
      expect(rev.candidates[0]).toMatchObject({
        fromSlug: 'decisions/v2',
        targetSlug: 'decisions/v1',
        linkType: 'supersedes',
        linkSource: 'frontmatter',
        originSlug: 'decisions/v1',
        originField: 'superseded_by',
      });

      // Non-decision pages also get deterministic mapping without requiring company-brain.yaml.
      const noteFwd = await extractFrontmatterLinks('notes/new', 'note', { supersedes: '[[notes/old|Old]]' }, resolver, false, pack);
      expect(noteFwd.candidates).toHaveLength(1);
      expect(noteFwd.candidates[0]).toMatchObject({
        fromSlug: 'notes/new',
        targetSlug: 'notes/old',
        linkType: 'supersedes',
        linkSource: 'frontmatter',
        originSlug: 'notes/new',
        originField: 'supersedes',
      });
    }
  });

  test('extractLinksFromFile, exactSupersedesSlugCandidates Unicode roots, and collectWantedLinks custom supersedes fields', async () => {
    // Root-level Unicode slugs resolve; prose titles with spaces/uppercase stay rejected.
    expect(exactSupersedesSlugCandidates('笔记-v1')).toContain('笔记-v1');
    expect(exactSupersedesSlugCandidates('café-v1')).toContain('café-v1');
    expect(exactSupersedesSlugCandidates('Policy A')).toEqual([]);

    // extractLinksFromFile resolves root-level, same-source qualified, and aliased targets, and fails closed cross-source.
    const all = new Set(['chain-v1', 'chain-v2', 'notes/v1', 'notes/v2', '笔记-v1', '笔记-v2']);
    const rootLinks = await extractLinksFromFile('---\ntype: note\nsupersedes: chain-v1\n---\nbody', 'chain-v2.md', all, { includeFrontmatter: true, sourceId: 'default' });
    expect(rootLinks.map(l => [l.from_slug, l.to_slug, l.link_type])).toEqual([['chain-v2', 'chain-v1', 'supersedes']]);

    const unicodeLinks = await extractLinksFromFile('---\ntype: note\nsupersedes: 笔记-v1\n---\nbody', '笔记-v2.md', all, { includeFrontmatter: true, sourceId: 'default' });
    expect(unicodeLinks.map(l => [l.from_slug, l.to_slug, l.link_type])).toEqual([['笔记-v2', '笔记-v1', 'supersedes']]);

    const qualLinks = await extractLinksFromFile(
      '---\ntype: note\nsupersedes:\n  - "[[default:notes/v1]]"\n  - "[[foreign:notes/v1]]"\n---\nbody',
      'notes/v2.md',
      all,
      { includeFrontmatter: true, sourceId: 'default' },
    );
    expect(qualLinks.map(l => [l.from_slug, l.to_slug, l.link_type])).toEqual([['notes/v2', 'notes/v1', 'supersedes']]);

    // Custom pack field mapped to supersedes + whitespace-padded cross-source refs never emit wanted_links.
    const customPack: LinkExtractionPack = {
      link_types: [{ name: 'supersedes' }],
      frontmatter_links: [{ page_type: 'decision', fields: ['replaces'], link_type: 'supersedes' }],
    };
    const emptyResolver = { async resolve() { return null; } };
    const extracted = await extractFrontmatterLinks(
      'decisions/d2',
      'decision' as never,
      { replaces: ['[[other-src:decisions/d1]]', '  other-src:decisions/d1  '] },
      emptyResolver,
      false,
      customPack,
    );
    const wanted = collectWantedLinks({
      candidates: [],
      frontmatterUnresolved: [
        ...extracted.unresolved,
        { field: 'supersedes', name: '  other-src:notes/x  ' },
      ],
      originSourceId: 'default',
      crossSourceAllowed: true,
      resolve: () => ({ ok: false, reason: 'missing_target' }),
    });
    expect(wanted).toEqual([]);
  });
});

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`${backend}: frontmatter supersedes / superseded_by invariants (GST-6937)`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      configureGateway({ env: {} } as never);
      ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
      __resetPrivateVisibilityCacheForTests();
    }, 120_000);

    afterAll(async () => {
      resetGateway();
      await close?.();
    }, 60_000);

    test('Invariant 1 (directionality, provenance, chains, self-supersession): supersedes & superseded_by orient from=newer to=older and reject A -> A', async () => {
      const src = 'inv1';
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [src]);

      // 1a. Page B declares supersedes: A -> from=B, to=A, origin_page_id=B (= from_page_id)
      await putViaOp(engine, 'notes/policy-a', ['type: note', 'title: Policy A'], 'Original policy text.', src);
      await putViaOp(engine, 'notes/policy-b', ['type: note', 'title: Policy B', 'supersedes: notes/policy-a'], 'Replacement policy text.', src);

      let rows = await supersedesRows(engine, src);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        from_slug: 'notes/policy-b',
        to_slug: 'notes/policy-a',
        from_source: src,
        to_source: src,
        link_type: 'supersedes',
        link_source: 'frontmatter',
        origin_slug: 'notes/policy-b',
        origin_field: 'supersedes',
      });
      expect(rows[0]!.origin_page_id).toBe(rows[0]!.from_page_id);

      // 1b. Page C declares superseded_by: D -> from=D, to=C, origin_page_id=C (never inverted!)
      await putViaOp(engine, 'notes/policy-d', ['type: note', 'title: Policy D'], 'Newer policy D.', src);
      await putViaOp(engine, 'notes/policy-c', ['type: note', 'title: Policy C', 'superseded_by: "[[notes/policy-d|Policy D]]"'], 'Older policy C.', src);

      rows = await supersedesRows(engine, src);
      const dc = rows.filter(r => r.to_slug === 'notes/policy-c');
      expect(dc).toHaveLength(1);
      expect(dc[0]).toMatchObject({
        from_slug: 'notes/policy-d',
        to_slug: 'notes/policy-c',
        link_type: 'supersedes',
        link_source: 'frontmatter',
        origin_slug: 'notes/policy-c',
        origin_field: 'superseded_by',
      });
      expect(dc[0]!.origin_page_id).toBe(dc[0]!.to_page_id);
      // Confirm inversion never occurs.
      expect(rows.some(r => r.from_slug === 'notes/policy-c' && r.to_slug === 'notes/policy-d')).toBe(false);

      // 1c. Mutual declaration + 3-hop chain (v1 <- v2 <- v3) where v1 and v2 are retired via superseded_by:
      //     makeResolver MUST NOT follow retirement into self-loops or skip v2.
      await putViaOp(engine, 'chain-v1', ['type: note', 'title: Chain v1'], 'v1 body.', src);
      await putViaOp(engine, 'chain-v2', ['type: note', 'title: Chain v2', 'supersedes: chain-v1'], 'v2 body.', src);
      await putViaOp(engine, 'chain-v3', ['type: note', 'title: Chain v3', 'supersedes: chain-v2.md'], 'v3 body.', src);
      await putViaOp(engine, 'chain-v1', ['type: note', 'title: Chain v1', 'superseded_by: chain-v2'], 'v1 retired.', src);
      await putViaOp(engine, 'chain-v2', ['type: note', 'title: Chain v2', 'supersedes: chain-v1', 'superseded_by: chain-v3'], 'v2 retired.', src);
      await putViaOp(engine, 'chain-v3', ['type: note', 'title: Chain v3', 'supersedes: chain-v2'], 'v3 active.', src);

      rows = await supersedesRows(engine, src);
      const chainEdges = rows
        .filter(r => r.from_slug.startsWith('chain-') || r.to_slug.startsWith('chain-'))
        .map(r => `${r.from_slug}->${r.to_slug}@${r.origin_slug}:${r.origin_field}`)
        .sort();
      expect(chainEdges).toEqual([
        'chain-v2->chain-v1@chain-v1:superseded_by',
        'chain-v2->chain-v1@chain-v2:supersedes',
        'chain-v3->chain-v2@chain-v2:superseded_by',
        'chain-v3->chain-v2@chain-v3:supersedes',
      ]);

      // 1d. Retired canonical:false target is still linkable via supersedes.
      await putViaOp(engine, 'notes/canonical-off', ['type: note', 'title: Canonical Off', 'canonical: false'], 'Old stub.', src);
      await putViaOp(engine, 'notes/canonical-on', ['type: note', 'title: Canonical On', 'supersedes: notes/canonical-off'], 'Canonical replacement.', src);
      rows = await supersedesRows(engine, src);
      expect(rows.some(r => r.from_slug === 'notes/canonical-on' && r.to_slug === 'notes/canonical-off')).toBe(true);

      // 1e. Self-supersession A -> A (direct, wikilink, .md, superseded_by, rename alias) is rejected cleanly.
      await putViaOp(
        engine,
        'notes/self-check',
        [
          'type: note',
          'title: Self Check',
          'supersedes:',
          '  - notes/self-check',
          '  - "[[notes/self-check]]"',
          '  - notes/self-check.md',
          'superseded_by: notes/self-check',
        ],
        'Self check page.',
        src,
      );
      await engine.executeRaw(
        `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ($1, 'notes/self-old-alias', 'notes/self-check') ON CONFLICT DO NOTHING`,
        [src],
      );
      await putViaOp(
        engine,
        'notes/self-check',
        ['type: note', 'title: Self Check', 'supersedes: notes/self-old-alias', 'superseded_by: notes/self-old-alias'],
        'Self check via rename alias.',
        src,
      );

      rows = await supersedesRows(engine, src);
      expect(rows.some(r => r.from_slug === r.to_slug)).toBe(false);
      expect(rows.some(r => r.from_slug === 'notes/self-check' || r.to_slug === 'notes/self-check')).toBe(false);
      const selfWanted = await engine.executeRaw<{ target_ref: string }>(
        `SELECT w.target_ref FROM wanted_links w JOIN pages o ON o.id = w.origin_page_id
          WHERE o.source_id = $1 AND o.slug = 'notes/self-check'`,
        [src],
      );
      expect(selfWanted).toEqual([]);

      // 1f. Fuzzy/title strings must NEVER resolve into a supersedes edge (exact slug only).
      await putViaOp(engine, 'notes/fuzzy-attempt', ['type: note', 'title: Fuzzy Attempt', 'supersedes: "Policy A"'], 'Title string, not a slug.', src);
      rows = await supersedesRows(engine, src);
      expect(rows.some(r => r.from_slug === 'notes/fuzzy-attempt')).toBe(false);

      // 1g. Forward same-source reference records a same-source wanted_link and resolves once the target arrives.
      await putViaOp(engine, 'notes/forward-new', ['type: note', 'title: Forward New', 'supersedes: notes/forward-old'], 'Created before old target.', src);
      const fwdWanted = await engine.executeRaw<{ target_source_id: string; target_ref: string }>(
        `SELECT w.target_source_id, w.target_ref FROM wanted_links w JOIN pages o ON o.id = w.origin_page_id
          WHERE o.source_id = $1 AND o.slug = 'notes/forward-new'`,
        [src],
      );
      expect(fwdWanted).toEqual([{ target_source_id: src, target_ref: 'notes/forward-old' }]);
      await putViaOp(engine, 'notes/forward-old', ['type: note', 'title: Forward Old'], 'Old target arrives.', src);
      const pack = (await loadActivePackForLocalEngine(engine, { sourceId: src }))!.manifest;
      expect((await reconcileSourceLinks(engine, src, { pack })).ok).toBe(true);
      rows = await supersedesRows(engine, src);
      expect(rows.some(r => r.from_slug === 'notes/forward-new' && r.to_slug === 'notes/forward-old' && r.origin_slug === 'notes/forward-new')).toBe(true);

      // 1h. Creating a new page at an old slug_aliases.alias_slug must keep origin's own slug on outgoing/incoming links.
      await putViaOp(engine, 'notes/reused-target', ['type: note', 'title: Reused Target'], 'Target.', src);
      await putViaOp(engine, 'notes/renamed-dest', ['type: note', 'title: Renamed Dest'], 'Renamed destination.', src);
      await engine.executeRaw(
        `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ($1, 'notes/reused-origin', 'notes/renamed-dest') ON CONFLICT DO NOTHING`,
        [src],
      );
      await putViaOp(
        engine,
        'notes/reused-origin',
        ['type: note', 'title: Reused Origin', 'related: notes/reused-target', 'supersedes: notes/reused-target'],
        'Brand new page reusing old alias slug.',
        src,
      );
      rows = await supersedesRows(engine, src);
      expect(rows.some(r => r.from_slug === 'notes/reused-origin' && r.to_slug === 'notes/reused-target' && r.origin_slug === 'notes/reused-origin')).toBe(true);

      // 1i. Rename alias resolution works in reconcileSourceLinks too.
      await putViaOp(engine, 'notes/alias-canon', ['type: note', 'title: Alias Canon'], 'Canonical page.', src);
      await engine.executeRaw(
        `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ($1, 'notes/alias-old', 'notes/alias-canon') ON CONFLICT DO NOTHING`,
        [src],
      );
      await putViaOp(engine, 'notes/alias-linker', ['type: note', 'title: Alias Linker', 'supersedes: notes/alias-old'], 'Links old alias.', src);
      expect((await reconcileSourceLinks(engine, src, { pack })).ok).toBe(true);
      rows = await supersedesRows(engine, src);
      expect(rows.some(r => r.from_slug === 'notes/alias-linker' && r.to_slug === 'notes/alias-canon')).toBe(true);

      // 1j. Removing superseded_by from A cleans only origin=A without touching B's edge.
      await putViaOp(engine, 'chain-v1', ['type: note', 'title: Chain v1'], 'v1 unretired.', src);
      rows = await supersedesRows(engine, src);
      expect(rows.some(r => r.from_slug === 'chain-v2' && r.to_slug === 'chain-v1' && r.origin_slug === 'chain-v1')).toBe(false);
      expect(rows.some(r => r.from_slug === 'chain-v2' && r.to_slug === 'chain-v1' && r.origin_slug === 'chain-v2')).toBe(true);
    }, 120_000);

    test('Invariant 2a (source isolation): cross-source supersedes / superseded_by fail closed even when federated or cross_source=1', async () => {
      const srcA = 'iso-alpha';
      const srcB = 'iso-beta';
      for (const s of [srcA, srcB]) {
        await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [s]);
      }
      await putViaOp(engine, 'notes/foreign-only', ['type: note', 'title: Foreign Only'], 'Lives only in beta.', srcB);
      await putViaOp(engine, 'notes/shared-slug', ['type: note', 'title: Shared Beta'], 'Beta copy.', srcB);
      await putViaOp(engine, 'notes/local-a', ['type: note', 'title: Local Alpha'], 'Alpha local page.', srcA);

      // Enable BOTH federated source AND link_resolution.cross_source=1: supersedes must STILL fail closed!
      await setFederated(engine, srcA, true);
      try {
        await withEnv({ GBRAIN_LINK_RESOLUTION_CROSS_SOURCE: '1' }, async () => {
          await putViaOp(
            engine,
            'notes/cross-attempt',
            [
              'type: note',
              'title: Cross Attempt',
              'supersedes:',
              `  - "[[${srcB}:notes/shared-slug]]"`,
              `  - "${srcB}:notes/foreign-only"`,
              '  - notes/foreign-only',
              `  - "[[${srcA}:notes/local-a]]"`,
              'superseded_by:',
              `  - "[[${srcB}:notes/shared-slug]]"`,
              `  - "${srcB}:notes/foreign-only"`,
              '  - notes/foreign-only',
            ],
            'Cross-source declaration test.',
            srcA,
          );

          const pack = (await loadActivePackForLocalEngine(engine, { sourceId: srcA }))!.manifest;
          const reconciled = await reconcileSourceLinks(engine, srcA, { pack });
          expect(reconciled.ok).toBe(true);

          const rows = await supersedesRows(engine, srcA);
          // Only the explicit same-source [[iso-alpha:notes/local-a]] link is admitted.
          expect(rows.map(r => `${r.from_source}:${r.from_slug}->${r.to_source}:${r.to_slug}@${r.origin_slug}`)).toEqual([
            `${srcA}:notes/cross-attempt->${srcA}:notes/local-a@notes/cross-attempt`,
          ]);
          expect(rows.every(r => r.from_source === r.to_source)).toBe(true);

          // Zero cross-source wanted_links targeting iso-beta.
          const crossWanted = await engine.executeRaw<{ target_source_id: string; target_ref: string }>(
            `SELECT w.target_source_id, w.target_ref FROM wanted_links w JOIN pages o ON o.id = w.origin_page_id
              WHERE o.source_id = $1 AND w.target_source_id <> $1`,
            [srcA],
          );
          expect(crossWanted).toEqual([]);
        });
      } finally {
        await setFederated(engine, srcA, false);
      }

      // Direct unit check on resolveCandidateSources: refuses cross-source supersedes even under allowCrossSource + crossSource.
      const res = resolveCandidateSources(
        { fromSlug: 'notes/b', targetSlug: 'notes/a', targetSourceId: srcB, linkType: 'supersedes', context: 'frontmatter.supersedes: a', linkSource: 'frontmatter', originSlug: 'notes/b', originField: 'supersedes' },
        'notes/b',
        srcA,
        new Set(['notes/b', 'notes/a']),
        new Map([['notes/b', [srcA]], ['notes/a', [srcB]]]),
        true,
        { crossSource: true },
      );
      expect(res).toEqual({ ok: false, reason: 'cross_source' });

      const resUnqual = resolveCandidateSources(
        { fromSlug: 'notes/b', targetSlug: 'notes/a', linkType: 'supersedes', context: 'frontmatter.supersedes: a', linkSource: 'frontmatter', originSlug: 'notes/b', originField: 'supersedes' },
        'notes/b',
        srcA,
        new Set(['notes/b', 'notes/a']),
        new Map([['notes/b', [srcA]], ['notes/a', [srcB]]]),
        true,
        { crossSource: true },
      );
      expect(resUnqual).toEqual({ ok: false, reason: 'cross_source' });

      // Unscoped makeResolver(engine, { mode: 'batch' }) defaults to 'default' and must NOT resolve foreign-source pages.
      const unscoped = makeResolver(engine, { mode: 'batch' });
      const unscopedRes = await extractFrontmatterLinks('notes/local-unscoped', 'note', { supersedes: 'notes/foreign-only' }, unscoped);
      expect(unscopedRes.candidates).toEqual([]);
    }, 120_000);

    test('Invariant 2b (restricted/unreadable targets & remote callers): fails closed on private, readable_by, and folder-restricted targets', async () => {
      const src = 'iso-perm';
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [src]);
      for (const member of ['alice-example', 'bob-example']) {
        await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [member]);
      }

      // Seed restricted targets
      await putViaOp(engine, 'notes/private-target', ['type: note', 'title: Private Target', 'visibility: private'], 'Owner-only secret.', src);
      await putViaOp(engine, 'notes/alice-target', ['type: note', 'title: Alice Target', 'readable_by: [alice-example]'], 'Alice secret.', src);
      await putViaOp(engine, 'vault/secret-policy', ['type: note', 'title: Vault Secret'], 'Under folder rule.', src);
      const applied = await proposeRevision(engine, src, [{ id: 'vault-alice', prefix: 'vault/', readable_by: ['member:alice-example'] }], { origin: 'cli', store: 'database' });
      expect(applied.state).toBe('applied');

      // 1. Public origin attempting to supersede or be superseded_by private, alice-only, or folder-restricted targets MUST fail closed.
      await putViaOp(
        engine,
        'notes/public-attacker',
        [
          'type: note',
          'title: Public Attacker',
          'supersedes:',
          '  - notes/private-target',
          '  - notes/alice-target',
          '  - vault/secret-policy',
          'superseded_by:',
          '  - notes/private-target',
          '  - notes/alice-target',
          '  - vault/secret-policy',
        ],
        'Public page trying to link restricted targets.',
        src,
      );

      // 2. Disjoint-reader origin (bob) attempting to supersede alice's page MUST fail closed.
      await putViaOp(
        engine,
        'notes/bob-page',
        ['type: note', 'title: Bob Page', 'readable_by: [bob-example]', 'supersedes: notes/alice-target'],
        'Bob page.',
        src,
      );

      let rows = await supersedesRows(engine, src);
      expect(rows).toEqual([]);

      // 3. Same-audience restricted pairs ARE admitted with exact origin_page_id.
      await putViaOp(
        engine,
        'notes/alice-v2',
        ['type: note', 'title: Alice v2', 'readable_by: [alice-example]', 'supersedes: notes/alice-target'],
        'Alice replacement.',
        src,
      );
      await putViaOp(
        engine,
        'notes/private-v2',
        ['type: note', 'title: Private v2', 'visibility: private', 'supersedes: notes/private-target'],
        'Private replacement.',
        src,
      );
      await putViaOp(
        engine,
        'vault/secret-policy-v2',
        ['type: note', 'title: Vault Secret v2', 'supersedes: vault/secret-policy'],
        'Vault replacement.',
        src,
      );

      rows = await supersedesRows(engine, src);
      expect(rows.map(r => `${r.from_slug}->${r.to_slug}@${r.origin_slug}`)).toEqual([
        'notes/alice-v2->notes/alice-target@notes/alice-v2',
        'notes/private-v2->notes/private-target@notes/private-v2',
        'vault/secret-policy-v2->vault/secret-policy@vault/secret-policy-v2',
      ]);

      // 4. Remote caller (bob-example) cannot see Alice's or private edges and cannot plant a supersedes edge via remote put_page + reconcile.
      const provider = new GBrainOAuthProvider({
        sql: sqlQueryForEngine(engine),
        transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
      });
      const bobMinted = await mintLegacyToken(engine, { name: 'bob-sup', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [src] });
      await engine.executeRaw('UPDATE access_tokens SET member_id = $2 WHERE id = $1::uuid', [bobMinted.id, 'bob-example']);
      const bobAuth = await provider.verifyAccessToken(bobMinted.token) as unknown as AuthInfo;

      const remotePut = await dispatchToolCall(
        engine,
        'put_page',
        {
          slug: 'notes/bob-remote-attempt',
          content: '---\ntype: note\ntitle: Bob Remote\nsupersedes: notes/alice-target\nsuperseded_by: notes/private-target\n---\n\nRemote write.',
          source_id: src,
        },
        { remote: true, transport: 'http', auth: bobAuth, sourceId: src, takesHoldersAllowList: ['world'], sessionId: 'sup-' + randomUUID() } as never,
      );
      expect(remotePut.isError).not.toBe(true);

      // Even after background reconciliation runs locally, Bob's public page cannot link restricted targets.
      const pack = (await loadActivePackForLocalEngine(engine, { sourceId: src }))!.manifest;
      await reconcileSourceLinks(engine, src, { pack });
      rows = await supersedesRows(engine, src);
      expect(rows.some(r => r.from_slug === 'notes/bob-remote-attempt' || r.to_slug === 'notes/bob-remote-attempt')).toBe(false);

      // Bob calling get_backlinks on notes/alice-target sees empty result (hidden target equals missing).
      const bobBacklinks = await dispatchToolCall(
        engine,
        'get_backlinks',
        { slug: 'notes/alice-target', source_id: src },
        { remote: true, transport: 'http', auth: bobAuth, sourceId: src, takesHoldersAllowList: ['world'], sessionId: 'sup-' + randomUUID() } as never,
      );
      const bobText = bobBacklinks.content.map(c => c.text).join('\n');
      expect(bobText.includes('alice-v2')).toBe(false);

      // 5. Additional visibility boundaries:
      //    5a. Broader origin [alice, bob] -> narrower target [alice] fails closed; malformed readable_by: [] fails closed.
      await putViaOp(engine, 'notes/both-origin', ['type: note', 'title: Both', 'readable_by: [alice-example, bob-example]', 'supersedes: notes/alice-target'], 'Both.', src);
      await putViaOp(engine, 'notes/malformed-readers', ['type: note', 'title: Malformed', 'readable_by: []'], 'Empty readers.', src);
      await putViaOp(engine, 'notes/origin-vs-malformed', ['type: note', 'title: Origin vs Malformed', 'readable_by: [alice-example]', 'supersedes: notes/malformed-readers'], 'Try malformed.', src);

      //    5b. Nested folder rules: vault/sub/ under narrower rule fails closed from vault/ origin.
      const nestedApplied = await proposeRevision(
        engine,
        src,
        [
          { id: 'vault-alice', prefix: 'vault/', readable_by: ['member:alice-example'] },
          { id: 'vault-sub-bob', prefix: 'vault/sub/', readable_by: ['member:bob-example'] },
        ],
        { origin: 'cli', store: 'database' },
      );
      expect(nestedApplied.state).toBe('applied');
      await putViaOp(engine, 'vault/sub/narrow-doc', ['type: note', 'title: Narrow Doc'], 'Nested secret.', src);
      await putViaOp(engine, 'vault/broader-doc', ['type: note', 'title: Broader Doc', 'supersedes: vault/sub/narrow-doc'], 'Broader folder.', src);

      //    5c. Derived-origin restricted target (derived_from restricted page) fails closed from public origin.
      await putViaOp(engine, 'notes/derived-from-alice', ['type: note', 'title: Derived From Alice', 'derived_from: [notes/alice-target]'], 'Summary of Alice.', src);
      await putViaOp(engine, 'notes/pub-vs-derived-alice', ['type: note', 'title: Pub vs Derived', 'supersedes: notes/derived-from-alice'], 'Public.', src);

      //    5d. access_pending_coverage target fails closed.
      await putViaOp(engine, 'pending-dir/target', ['type: note', 'title: Pending Target'], 'Pending.', src);
      await engine.executeRaw(`INSERT INTO access_pending_coverage (source_id, prefix, reason) VALUES ($1, 'pending-dir/', 'pending') ON CONFLICT DO NOTHING`, [src]);
      await putViaOp(engine, 'notes/pub-vs-pending', ['type: note', 'title: Pub vs Pending', 'supersedes: pending-dir/target'], 'Public.', src);

      //    5e. owner_only lineage target fails closed from public origin (same source, derived from owner_only source).
      const ownerSrc = 'iso-owner-dm';
      await engine.executeRaw(
        `INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"owner_only":true}'::jsonb) ON CONFLICT (id) DO NOTHING`,
        [ownerSrc],
      );
      await putViaOp(engine, 'dm-1', ['type: note', 'title: Owner DM'], 'Private DM.', ownerSrc);
      const [{ id: dmId }] = await engine.executeRaw<{ id: number }>(`SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug='dm-1'`, [ownerSrc]);
      await putViaOp(engine, 'notes/owner-derived', ['type: note', 'title: Owner Derived'], 'Derived summary.', src);
      const [{ id: derivedId }] = await engine.executeRaw<{ id: number }>(`SELECT id::int AS id FROM pages WHERE source_id=$1 AND slug='notes/owner-derived'`, [src]);
      await engine.executeRaw(
        `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('pages', $1, 'pages', $2, $3) ON CONFLICT DO NOTHING`,
        [String(derivedId), String(dmId), src],
      );
      await putViaOp(engine, 'notes/pub-vs-owner-lineage', ['type: note', 'title: Pub vs Owner Lineage', 'supersedes: notes/owner-derived'], 'Public.', src);

      //    5f. Direct replaceDerivedLinks enforces visibility atomically even if caller bypasses preparation.
      const pubSnap = (await engine.readPageSnapshot('notes/public-attacker', { sourceId: src }))!;
      await engine.replaceDerivedLinks(
        { slug: 'notes/public-attacker', sourceId: src, expectedRevision: pubSnap.revision, sourceIncarnation: pubSnap.sourceIncarnation },
        [{ from_slug: 'notes/public-attacker', to_slug: 'notes/private-target', from_source_id: src, to_source_id: src, link_type: 'supersedes', link_source: 'frontmatter', origin_slug: 'notes/public-attacker', origin_source_id: src, origin_field: 'supersedes', context: 'direct' }],
        { includeFrontmatter: true, preserveExisting: true },
      );

      rows = await supersedesRows(engine, src);
      expect(rows.map(r => `${r.from_slug}->${r.to_slug}@${r.origin_slug}`)).toEqual([
        'notes/alice-v2->notes/alice-target@notes/alice-v2',
        'notes/private-v2->notes/private-target@notes/private-v2',
        'vault/secret-policy-v2->vault/secret-policy@vault/secret-policy-v2',
      ]);

      //    5g. Partial/missing access schema inside an active transaction fails closed without aborting tx (no 25P02).
      const keptInTx = await engine.transaction(async tx => {
        await tx.executeRaw('SAVEPOINT test_drop_pending');
        await tx.executeRaw('DROP TABLE access_pending_coverage');
        const filtered = await filterReadableSupersedesRows(tx, { sourceId: src, slug: 'notes/alice-v2' }, [
          { from_slug: 'notes/alice-v2', to_slug: 'notes/alice-target', from_source_id: src, to_source_id: src, link_type: 'supersedes', link_source: 'frontmatter', context: 'probe' },
        ]);
        // Transaction must still be alive (not 25P02); rollback savepoint to restore schema.
        const [{ ok }] = await tx.executeRaw<{ ok: number }>('SELECT 1 AS ok');
        expect(ok).toBe(1);
        await tx.executeRaw('ROLLBACK TO SAVEPOINT test_drop_pending');
        return filtered;
      });
      expect(keptInTx).toEqual([]);
    }, 120_000);

    test('Invariant 3 (temporal behavior): forward edge timestamped cleanly without rewriting historical snapshots or leaking before cutoff', async () => {
      const src = 'inv3-temporal';
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [src]);
      await enableBeliefLedger(engine, src);

      // T1: ingest original page A (edit once so page_versions has an explicit historical snapshot).
      await putViaOp(engine, 'notes/t-policy-v1', ['type: note', 'title: Temporal Policy v1', 'date: 2026-01-10'], 'v1 original rule.', src);
      await putViaOp(engine, 'notes/t-policy-v1', ['type: note', 'title: Temporal Policy v1', 'date: 2026-01-10'], 'v1 clarified rule.', src);

      const pageABefore = (await engine.executeRaw<{ compiled_truth: string; frontmatter: Record<string, unknown>; knowledge_revision: string }>(
        'SELECT compiled_truth, frontmatter, knowledge_revision FROM pages WHERE source_id = $1 AND slug = $2',
        [src, 'notes/t-policy-v1'],
      ))[0]!;
      const versionsABefore = await engine.executeRaw<{ id: number; compiled_truth: string; frontmatter: Record<string, unknown>; snapshot_at: string }>(
        `SELECT pv.id::int AS id, pv.compiled_truth, pv.frontmatter,
                to_char(pv.snapshot_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS snapshot_at
           FROM page_versions pv JOIN pages p ON p.id = pv.page_id
          WHERE p.source_id = $1 AND p.slug = $2 ORDER BY pv.id`,
        [src, 'notes/t-policy-v1'],
      );
      expect(versionsABefore.length).toBeGreaterThanOrEqual(1);

      // Capture DB clock cutoff strictly between T1 and T2 (microsecond-exact SQL check, no Date.parse truncation).
      const [{ cutoff }] = await engine.executeRaw<{ cutoff: string }>(
        `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cutoff`,
      );
      for (let i = 0; i < 50; i++) {
        const [{ ticked }] = await engine.executeRaw<{ ticked: boolean }>(`SELECT clock_timestamp() > $1::timestamptz AS ticked`, [cutoff]);
        if (ticked) break;
        await new Promise(resolve => setTimeout(resolve, 2));
      }

      // T2: ingest new page B declaring supersedes: notes/t-policy-v1
      await putViaOp(
        engine,
        'notes/t-policy-v2',
        ['type: note', 'title: Temporal Policy v2', 'date: 2026-06-15', 'supersedes: notes/t-policy-v1'],
        'v2 replacement rule.',
        src,
      );

      // Forward edge exists and is cleanly timestamped after cutoff.
      const rows = await supersedesRows(engine, src);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        from_slug: 'notes/t-policy-v2',
        to_slug: 'notes/t-policy-v1',
        link_source: 'frontmatter',
        origin_slug: 'notes/t-policy-v2',
        origin_field: 'supersedes',
      });
      const createdAtFirst = rows[0]!.created_at_iso;
      const [{ isAfter }] = await engine.executeRaw<{ isAfter: boolean }>(
        `SELECT ($1::timestamptz > $2::timestamptz) AS "isAfter"`,
        [createdAtFirst, cutoff],
      );
      expect(isAfter).toBe(true);

      // Historical snapshots and page A itself were NOT rewritten.
      const pageAAfter = (await engine.executeRaw<{ compiled_truth: string; frontmatter: Record<string, unknown>; knowledge_revision: string }>(
        'SELECT compiled_truth, frontmatter, knowledge_revision FROM pages WHERE source_id = $1 AND slug = $2',
        [src, 'notes/t-policy-v1'],
      ))[0]!;
      expect(pageAAfter).toEqual(pageABefore);

      const versionsAAfter = await engine.executeRaw<{ id: number; compiled_truth: string; frontmatter: Record<string, unknown>; snapshot_at: string }>(
        `SELECT pv.id::int AS id, pv.compiled_truth, pv.frontmatter,
                to_char(pv.snapshot_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS snapshot_at
           FROM page_versions pv JOIN pages p ON p.id = pv.page_id
          WHERE p.source_id = $1 AND p.slug = $2 ORDER BY pv.id`,
        [src, 'notes/t-policy-v1'],
      );
      expect(versionsAAfter).toEqual(versionsABefore);

      // Updating B's prose while keeping supersedes: preserves existing link created_at.
      for (let i = 0; i < 50; i++) {
        const [{ ticked }] = await engine.executeRaw<{ ticked: boolean }>(`SELECT clock_timestamp() > $1::timestamptz AS ticked`, [createdAtFirst]);
        if (ticked) break;
        await new Promise(resolve => setTimeout(resolve, 2));
      }
      await putViaOp(
        engine,
        'notes/t-policy-v2',
        ['type: note', 'title: Temporal Policy v2', 'date: 2026-06-15', 'supersedes: notes/t-policy-v1'],
        'v2 replacement rule with minor edit.',
        src,
      );
      const rowsAfterEdit = await supersedesRows(engine, src);
      expect(rowsAfterEdit).toHaveLength(1);
      expect(rowsAfterEdit[0]!.created_at_iso).toBe(createdAtFirst);

      // Future link does NOT leak before cutoff.
      const preCutoffLinks = await engine.executeRaw<{ id: number }>(
        `SELECT l.id FROM links l JOIN pages f ON f.id = l.from_page_id
          WHERE f.source_id = $1 AND l.link_type = 'supersedes' AND l.created_at <= $2::timestamptz`,
        [src, cutoff],
      );
      expect(preCutoffLinks).toEqual([]);

      // Updating A after cutoff to add superseded_by preserves A's pre-cutoff snapshot intact.
      await putViaOp(
        engine,
        'notes/t-policy-v1',
        ['type: note', 'title: Temporal Policy v1', 'date: 2026-01-10', 'superseded_by: notes/t-policy-v2'],
        'v1 clarified rule.',
        src,
      );
      const historical = await operationsByName.get_page!.handler(localCtx(engine, src), {
        slug: 'notes/t-policy-v1',
        source_id: src,
        known_as_of: cutoff,
      }) as Record<string, unknown>;
      const histFm = (historical.frontmatter ?? {}) as Record<string, unknown>;
      expect(histFm.superseded_by).toBeUndefined();
    }, 120_000);

    test('Invariant 4 (negative controls): consolidated_into, expired_at, valid_until, fact_withdrawals, and body prose never create supersedes links', async () => {
      const src = 'inv4-neg';
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [src]);

      await putViaOp(engine, 'notes/neg-target', ['type: note', 'title: Neg Target'], 'Baseline target page.', src);

      // 4a. Non-supersession frontmatter keys MUST NOT create supersedes links.
      await putViaOp(
        engine,
        'notes/neg-fm',
        [
          'type: note',
          'title: Neg Frontmatter',
          'consolidated_into: notes/neg-target',
          'expired_at: "2026-01-01"',
          'valid_until: "2026-06-01"',
          'fact_withdrawals: notes/neg-target',
        ],
        'Frontmatter with lifecycle keys only.',
        src,
      );

      // 4b. Body prose mentioning replacement / supersession MUST NOT create supersedes links.
      await putViaOp(
        engine,
        'notes/neg-prose',
        ['type: note', 'title: Neg Prose'],
        [
          'This page supersedes [[notes/neg-target]] in informal discussion.',
          'It replaces notes/neg-target and notes/neg-fm going forward.',
          'Previously superseded by [[notes/neg-target]] according to meeting notes.',
        ].join('\n'),
        src,
      );

      // 4c. Facts with consolidated_into, expired_at, valid_until, superseded_by + fact_withdrawals MUST NOT create supersedes links.
      const [f1] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, valid_until, expired_at, visibility, source)
         VALUES ($1, 'notes/neg-target', 'Old office was on First St', 'fact', '2026-01-01'::timestamptz, now(), 'world', 'test-seed')
         RETURNING id::int AS id`,
        [src],
      );
      const [f2] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source)
         VALUES ($1, 'notes/neg-target', 'Current office is on Second St', 'fact', 'world', 'test-seed')
         RETURNING id::int AS id`,
        [src],
      );
      await engine.executeRaw(
        `UPDATE facts SET superseded_by = $2, consolidated_into = $2, consolidated_at = now() WHERE id = $1`,
        [f1!.id, f2!.id],
      );
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash, withdrawn_at)
         VALUES ($1, 'world', 'notes/neg-target', 'neg-control-hash', now()) ON CONFLICT DO NOTHING`,
        [src],
      );

      // Run full extract + reconcile to confirm zero conflation on every derivation path.
      const pack = (await loadActivePackForLocalEngine(engine, { sourceId: src }))!.manifest;
      await reconcileSourceLinks(engine, src, { pack });

      const supRows = await supersedesRows(engine, src);
      expect(supRows).toEqual([]);

      // Confirm body prose still produced plain 'mentions' edges (extractor ran), never 'supersedes'.
      const proseLinks = await engine.executeRaw<{ link_type: string; link_source: string }>(
        `SELECT l.link_type, l.link_source FROM links l JOIN pages f ON f.id = l.from_page_id
          WHERE f.source_id = $1 AND f.slug = 'notes/neg-prose'`,
        [src],
      );
      expect(proseLinks.length).toBeGreaterThan(0);
      expect(proseLinks.every(l => l.link_type !== 'supersedes')).toBe(true);
    }, 120_000);
  });
}
