/**
 * GST-6684: default-path automatic link preparation must use typed, caller-scoped
 * batch metadata across eligible distinct candidates (including singleton buckets)
 * instead of serial per-candidate engine.getPage() calls, while preserving exact
 * graph, visibility, retirement, precedence, and per-attempt semantics.
 *
 * Protects:
 * 1. Deterministic getPage() call-count regression on default-path prepareAutomaticLinks
 *    (all optional flags off): singleton .md links, colliding .md basename buckets,
 *    dir-qualified [[dir/sub]] wikilinks, and frontmatter mapped fields stay bounded
 *    without serial getPage() fan-out, and write exact edges and wanted_links.
 * 2. Complete visibility/lifecycle/retirement parity: private, quarantined,
 *    needs_rederive-hidden (via fallback), soft-deleted, single/multi-hop/cycle/
 *    dead-end retirements, retired page-relative .md fallback, mixed-case .md href,
 *    rename aliases, source-qualified cross-source frontmatter, global-basename
 *    duplicates/ambiguity, segmented pages, and strict per-attempt freshness (no
 *    cross-attempt cache).
 * Backends: PGLite always; Postgres when DATABASE_URL is set (test/postgres-unit-arms.txt).
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { extractBodyLinks, extractFrontmatterLinks, makeResolver } from '../src/core/link-extraction.ts';
import { createLinkTargetMetadataLoader } from '../src/core/link-target-metadata.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { prepareAutomaticLinks } from '../src/core/persistence/links-preparation.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const DEFAULT_ENV = {
  GBRAIN_LINK_RESOLUTION_GLOBAL_BASENAME: undefined,
  GBRAIN_LINK_RESOLUTION_CROSS_SOURCE: undefined,
};

async function seedPage(
  engine: BrainEngine,
  sourceId: string,
  slug: string,
  opts: {
    type?: string;
    title?: string;
    body?: string;
    frontmatter?: Record<string, unknown>;
    deleted?: boolean;
  } = {},
): Promise<number> {
  const type = opts.type ?? 'note';
  const title = opts.title ?? slug.split('/').pop()!;
  const body = opts.body ?? `Body for ${slug}.`;
  const page = await engine.putPage(
    slug,
    { type, title, compiled_truth: body, frontmatter: opts.frontmatter ?? {} },
    { sourceId },
  );
  if (opts.deleted === true) {
    await engine.executeRaw(
      `UPDATE pages SET deleted_at = now() WHERE source_id = $1 AND slug = $2`,
      [sourceId, slug],
    );
  }
  return Number(page.id);
}

async function runPrepareAndApply(engine: BrainEngine, sourceId: string, slug: string) {
  const snapshot = (await engine.readPageSnapshot(slug, { sourceId }))!;
  expect(snapshot).not.toBeNull();
  const getPageSpy = spyOn(engine, 'getPage');
  let prepared: Awaited<ReturnType<typeof prepareAutomaticLinks>>;
  let getPageCalls = 0;
  try {
    prepared = await prepareAutomaticLinks(
      engine,
      slug,
      { ...snapshot.page, frontmatter: snapshot.page.frontmatter ?? {} },
      sourceId,
    );
    getPageCalls = getPageSpy.mock.calls.length;
  } finally {
    getPageSpy.mockRestore();
  }
  const applied = await engine.transaction(async tx => {
    await tx.lockPageKeys(prepared.pageKeys);
    return prepared.apply(tx);
  });
  const edges = await engine.executeRaw<{ edge: string }>(
    `SELECT f.source_id || ':' || f.slug || ' > ' || t.source_id || ':' || t.slug || ' ' || l.link_type || ' ' || l.link_source AS edge
       FROM links l
       JOIN pages f ON f.id = l.from_page_id
       JOIN pages t ON t.id = l.to_page_id
      WHERE (f.source_id = $1 AND f.slug = $2) OR (t.source_id = $1 AND t.slug = $2)
      ORDER BY 1`,
    [sourceId, slug],
  );
  return {
    getPageCalls,
    applied,
    edges: edges.map(r => r.edge),
  };
}

for (const backend of testBackends()) {
  const describeArm = backend === 'postgres' && !process.env.DATABASE_URL ? describe.skip : describe;

  describeArm(`GST-6684 link preparation batch metadata (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      const dbUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
      const isolated = await isolatedSharedSkillsEngine(dbUrl);
      engine = isolated.engine;
      close = isolated.close;
      await engine.executeRaw(`INSERT INTO sources(id, name, config) VALUES('alpha', 'alpha', '{}'), ('beta', 'beta', '{}') ON CONFLICT (id) DO NOTHING`);
    }, 120_000);

    afterAll(async () => {
      if (engine) await disposePersistenceConsumer(engine).catch(() => {});
      await close?.();
    }, 60_000);

    test('default path: bounds getPage() calls across singleton .md, colliding buckets, [[dir/sub]], and frontmatter with exact graph parity', async () => {
      const pad = (n: number) => String(n).padStart(2, '0');
      // 40 singleton .md targets under rollups/items/
      for (let i = 1; i <= 40; i++) {
        await seedPage(engine, 'default', `rollups/items/item-${pad(i)}`, { title: `Item ${pad(i)}` });
      }
      // 3 colliding basenames x 25 distraction buckets + 1 page-relative target each
      for (const name of ['overview', 'notes', 'summary']) {
        for (let b = 1; b <= 25; b++) {
          await seedPage(engine, 'default', `dept-${pad(b)}/${name}`, { title: `Dept ${pad(b)} ${name}` });
        }
        await seedPage(engine, 'default', `rollups/sub/${name}`, { title: `Rollup ${name}` });
      }
      // Frontmatter targets: normal, rename alias, retired -> canonical, soft-deleted, missing
      await seedPage(engine, 'default', 'people/alice-example', { type: 'person', title: 'Alice Example' });
      await seedPage(engine, 'default', 'projects/new-widget', { title: 'New Widget' });
      await engine.executeRaw(
        `INSERT INTO slug_aliases(source_id, alias_slug, canonical_slug) VALUES('default', 'projects/old-widget', 'projects/new-widget')`,
      );
      await seedPage(engine, 'default', 'teams/retired-alpha', {
        title: 'Retired Alpha',
        frontmatter: { merged_into: 'teams/live-alpha' },
      });
      await seedPage(engine, 'default', 'teams/live-alpha', { title: 'Live Alpha' });
      await seedPage(engine, 'default', 'notes/deleted-note', { title: 'Deleted Note', deleted: true });

      const bodyLines = [
        ...Array.from({ length: 40 }, (_, i) => `- See [Item ${pad(i + 1)}](items/item-${pad(i + 1)}.md)`),
        '- Colliding relative: [Overview](sub/overview.md), [Notes](sub/notes.md), [Summary](sub/summary.md)',
        '- Dir-qualified wikilinks: [[sub/overview]], [[sub/notes]], [[items/item-01]]',
      ];
      const frontmatter = {
        related: [
          ...Array.from({ length: 10 }, (_, i) => `rollups/items/item-${pad(i + 1)}`),
          'people/alice-example',
          'projects/old-widget',
          'teams/retired-alpha',
          'notes/deleted-note',
          'ideas/missing-ref',
        ],
      };
      await seedPage(engine, 'default', 'rollups/weekly-digest', {
        title: 'Weekly Digest',
        body: bodyLines.join('\n'),
        frontmatter,
      });

      const res = await withEnv(DEFAULT_ENV, () => runPrepareAndApply(engine, 'default', 'rollups/weekly-digest'));

      // Deterministic call-count regression: without batch metadata + prefilter, master issues >140 serial getPage() calls.
      expect(res.getPageCalls).toBeLessThanOrEqual(2);
      expect(res.applied.errors).toBe(0);
      expect(res.applied.unresolved_count).toBe(2); // notes/deleted-note + ideas/missing-ref

      // Exact graph parity: all 40 singleton .md edges + 3 colliding .md edges + 3 wikilink-resolved + 13 resolved frontmatter edges
      const edgeSet = new Set(res.edges);
      for (let i = 1; i <= 40; i++) {
        expect(edgeSet.has(`default:rollups/weekly-digest > default:rollups/items/item-${pad(i)} mentions markdown`)).toBe(true);
      }
      expect(edgeSet.has('default:rollups/weekly-digest > default:rollups/sub/overview mentions markdown')).toBe(true);
      expect(edgeSet.has('default:rollups/weekly-digest > default:rollups/sub/notes mentions markdown')).toBe(true);
      expect(edgeSet.has('default:rollups/weekly-digest > default:rollups/sub/summary mentions markdown')).toBe(true);
      expect(edgeSet.has('default:rollups/weekly-digest > default:rollups/sub/overview wikilink_basename wikilink-resolved')).toBe(true);
      expect(edgeSet.has('default:rollups/weekly-digest > default:rollups/sub/notes wikilink_basename wikilink-resolved')).toBe(true);
      expect(edgeSet.has('default:rollups/weekly-digest > default:rollups/items/item-01 wikilink_basename wikilink-resolved')).toBe(true);
      for (let i = 1; i <= 10; i++) {
        expect(edgeSet.has(`default:rollups/weekly-digest > default:rollups/items/item-${pad(i)} related_to frontmatter`)).toBe(true);
      }
      expect(edgeSet.has('default:rollups/weekly-digest > default:people/alice-example related_to frontmatter')).toBe(true);
      expect(edgeSet.has('default:rollups/weekly-digest > default:projects/new-widget related_to frontmatter')).toBe(true);
      expect(edgeSet.has('default:rollups/weekly-digest > default:teams/live-alpha related_to frontmatter')).toBe(true);
      // Soft-deleted and retired source slugs must never be linked directly.
      expect(res.edges.some(e => e.includes('notes/deleted-note'))).toBe(false);
      expect(res.edges.some(e => e.includes('teams/retired-alpha'))).toBe(false);
      // None of the 25 distraction dept-* buckets should be linked.
      expect(res.edges.some(e => e.includes('dept-'))).toBe(false);
    });

    test('preserves visibility (private, quarantine, needs_rederive fallback, soft-delete) and retirement chains (multi-hop, cycle, dead-end, .md fallback, mixed-case)', async () => {
      // Visibility states
      await seedPage(engine, 'default', 'vis/sub/private-target', {
        title: 'Private Target',
        frontmatter: { visibility: 'private' },
      });
      await seedPage(engine, 'default', 'vis/sub/quarantined-target', {
        title: 'Quarantined Target',
        frontmatter: { quarantine: { reason: 'synthetic' } },
      });
      const rederiveLiveId = await seedPage(engine, 'default', 'vis/sub/rederive-live', {
        title: 'Rederive Live',
      });
      await engine.executeRaw(
        `INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'input_purged')`,
        [String(rederiveLiveId)],
      );
      const rederiveRetiredId = await seedPage(engine, 'default', 'vis/sub/rederive-retired', {
        title: 'Rederive Retired',
        frontmatter: { superseded_by: '[[vis/sub/rederive-canonical|Canonical]]' },
      });
      await engine.executeRaw(
        `INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'input_purged')`,
        [String(rederiveRetiredId)],
      );
      await seedPage(engine, 'default', 'vis/sub/rederive-canonical', { title: 'Rederive Canonical' });
      await seedPage(engine, 'default', 'vis/sub/soft-deleted', { title: 'Soft Deleted', deleted: true });

      // Retirement chains: multi-hop, cycle, dead-end, retired page-relative .md fallback, mixed-case .md shadow
      await seedPage(engine, 'default', 'ret/hop-1', { frontmatter: { merged_into: 'ret/hop-2' } });
      await seedPage(engine, 'default', 'ret/hop-2', { frontmatter: { superseded_by: '[[ret/hop-3|Final]]' } });
      await seedPage(engine, 'default', 'ret/hop-3', { title: 'Hop Final' });
      await seedPage(engine, 'default', 'ret/cyc-a', { frontmatter: { merged_into: 'ret/cyc-b' } });
      await seedPage(engine, 'default', 'ret/cyc-b', { frontmatter: { merged_into: 'ret/cyc-a' } });
      await seedPage(engine, 'default', 'ret/dead', { frontmatter: { merged_into: 'ret/nonexistent' } });

      // Retired page-relative .md target: vis/sub/rel-retired redirects elsewhere, so .md link must fall back to root sub/rel-retired
      await seedPage(engine, 'default', 'vis/sub/rel-retired', { frontmatter: { merged_into: 'vis/sub/rel-other' } });
      await seedPage(engine, 'default', 'vis/sub/rel-other', { title: 'Rel Other' });
      await seedPage(engine, 'default', 'sub/rel-retired', { title: 'Root Rel Retired' });

      // Mixed-case legacy slug shadowing lowercase bucket key in queryBasenameIndex:
      // other/MixedCase is retired -> vis/sub/mixedcase (live). [Mixed](sub/MixedCase.md) must still match vis/sub/mixedcase.
      await seedPage(engine, 'default', 'other/MixedCase', { frontmatter: { merged_into: 'vis/sub/mixedcase' } });
      await seedPage(engine, 'default', 'vis/sub/mixedcase', { title: 'Mixed Case Live' });

      // Cross-source qualified target in beta
      await seedPage(engine, 'beta', 'topics/shared-beta', { title: 'Shared Beta' });

      const body = [
        '- [Private](sub/private-target.md)',
        '- [Quarantined](sub/quarantined-target.md)',
        '- [Rederive Live](sub/rederive-live.md)',
        '- [Soft Deleted](sub/soft-deleted.md)',
        '- [Retired Relative Fallback](sub/rel-retired.md)',
        '- [Mixed Case](sub/MixedCase.md)',
      ].join('\n');
      const fm = {
        related: [
          'vis/sub/private-target',
          'vis/sub/quarantined-target',
          'vis/sub/rederive-live',
          'vis/sub/rederive-retired',
          'vis/sub/soft-deleted',
          'ret/hop-1',
          'ret/cyc-a',
          'ret/dead',
          '[[beta:topics/shared-beta]]',
          '[[beta:topics/missing-beta]]',
        ],
      };
      await seedPage(engine, 'default', 'vis/origin', { title: 'Vis Origin', body, frontmatter: fm });

      const res = await withEnv(DEFAULT_ENV, () => runPrepareAndApply(engine, 'default', 'vis/origin'));

      // Only the 2 needs_rederive-hidden slugs should ever fall back to getPage().
      expect(res.getPageCalls).toBeLessThanOrEqual(2);
      expect(res.applied.errors).toBe(0);

      const edgeSet = new Set(res.edges);
      expect(edgeSet.has('default:vis/origin > default:vis/sub/private-target mentions markdown')).toBe(true);
      expect(edgeSet.has('default:vis/origin > default:vis/sub/quarantined-target mentions markdown')).toBe(true);
      expect(edgeSet.has('default:vis/origin > default:vis/sub/rederive-live mentions markdown')).toBe(true);
      expect(edgeSet.has('default:vis/origin > default:sub/rel-retired mentions markdown')).toBe(true);
      expect(edgeSet.has('default:vis/origin > default:vis/sub/mixedcase mentions markdown')).toBe(true);

      expect(edgeSet.has('default:vis/origin > default:vis/sub/private-target related_to frontmatter')).toBe(true);
      expect(edgeSet.has('default:vis/origin > default:vis/sub/quarantined-target related_to frontmatter')).toBe(true);
      expect(edgeSet.has('default:vis/origin > default:vis/sub/rederive-live related_to frontmatter')).toBe(true);
      expect(edgeSet.has('default:vis/origin > default:vis/sub/rederive-canonical related_to frontmatter')).toBe(true);
      expect(edgeSet.has('default:vis/origin > default:ret/hop-3 related_to frontmatter')).toBe(true);

      // Soft-deleted, cycle, and dead-end produce no edges.
      expect(res.edges.some(e => e.includes('vis/sub/soft-deleted'))).toBe(false);
      expect(res.edges.some(e => e.includes('ret/cyc-'))).toBe(false);
      expect(res.edges.some(e => e.includes('ret/dead'))).toBe(false);
      // Default source is federated: qualified [[beta:topics/shared-beta]] is admitted via preloaded metadata.
      expect(edgeSet.has('default:vis/origin > beta:topics/shared-beta related_to frontmatter')).toBe(true);
      // Non-federated source 'alpha' with cross_source off denies qualified [[beta:topics/shared-beta]] and counts skipped_cross_source.
      await seedPage(engine, 'alpha', 'vis/alpha-origin', {
        title: 'Alpha Origin',
        body: 'Cross-source test.',
        frontmatter: { related: ['[[beta:topics/shared-beta]]'] },
      });
      const alphaRes = await withEnv(DEFAULT_ENV, () => runPrepareAndApply(engine, 'alpha', 'vis/alpha-origin'));
      expect(alphaRes.getPageCalls).toBe(0);
      expect(alphaRes.applied.errors).toBe(0);
      expect(alphaRes.edges.some(e => e.includes('beta:topics/shared-beta'))).toBe(false);
      expect('skipped_cross_source' in alphaRes.applied ? alphaRes.applied.skipped_cross_source : undefined).toBe(1);
    });

    test('global_basename=true preserves duplicate/ambiguous resolution, retired collapse, and bounded getPage calls', async () => {
      // Ambiguous: 2 live pages share basename 'shared-slug'
      await seedPage(engine, 'default', 'gb/a/shared-slug', { title: 'Shared A' });
      await seedPage(engine, 'default', 'gb/b/shared-slug', { title: 'Shared B' });
      // Disambiguated by deletion: 1 live + 1 deleted share basename 'one-alive'
      await seedPage(engine, 'default', 'gb/a/one-alive', { title: 'One Alive' });
      await seedPage(engine, 'default', 'gb/b/one-alive', { title: 'One Deleted', deleted: true });
      // Collapsed by retirement: 2 retired pages share basename 'collapsed-slug' and redirect to ONE live canonical target
      await seedPage(engine, 'default', 'gb/a/collapsed-slug', { frontmatter: { merged_into: 'gb/canonical-target' } });
      await seedPage(engine, 'default', 'gb/b/collapsed-slug', { frontmatter: { superseded_by: 'gb/canonical-target' } });
      await seedPage(engine, 'default', 'gb/canonical-target', { title: 'Canonical Target' });

      await seedPage(engine, 'default', 'gb/origin', {
        title: 'GB Origin',
        body: 'Bare wikilinks: [[shared-slug]], [[one-alive]], [[collapsed-slug]].',
        frontmatter: {
          related: ['[[shared-slug]]', '[[one-alive]]', '[[collapsed-slug]]'],
        },
      });

      const res = await withEnv(
        { GBRAIN_LINK_RESOLUTION_GLOBAL_BASENAME: '1', GBRAIN_LINK_RESOLUTION_CROSS_SOURCE: undefined },
        () => runPrepareAndApply(engine, 'default', 'gb/origin'),
      );

      expect(res.getPageCalls).toBe(0);
      expect(res.applied.errors).toBe(0);

      const edgeSet = new Set(res.edges);
      // Body bare wikilinks emit all live matches in the bucket
      expect(edgeSet.has('default:gb/origin > default:gb/a/shared-slug wikilink_basename wikilink-resolved')).toBe(true);
      expect(edgeSet.has('default:gb/origin > default:gb/b/shared-slug wikilink_basename wikilink-resolved')).toBe(true);
      expect(edgeSet.has('default:gb/origin > default:gb/a/one-alive wikilink_basename wikilink-resolved')).toBe(true);
      expect(edgeSet.has('default:gb/origin > default:gb/canonical-target wikilink_basename wikilink-resolved')).toBe(true);
      // Frontmatter Step 2.5 requires a UNIQUE match: shared-slug is ambiguous (not resolved), one-alive & collapsed-slug are unique
      expect(edgeSet.has('default:gb/origin > default:gb/a/one-alive related_to frontmatter')).toBe(true);
      expect(edgeSet.has('default:gb/origin > default:gb/canonical-target related_to frontmatter')).toBe(true);
      expect(edgeSet.has('default:gb/origin > default:gb/a/shared-slug related_to frontmatter')).toBe(false);
      expect(edgeSet.has('default:gb/origin > default:gb/b/shared-slug related_to frontmatter')).toBe(false);
      expect(res.edges.some(e => e.includes('gb/b/one-alive'))).toBe(false);
    });

    test('per-attempt cache never leaks across attempts when a target is retired or soft-deleted between writes', async () => {
      await seedPage(engine, 'default', 'fresh/sub/target-a', { title: 'Target A' });
      await seedPage(engine, 'default', 'fresh/sub/target-b', { title: 'Target B' });
      await seedPage(engine, 'default', 'fresh/origin', {
        title: 'Fresh Origin',
        body: 'Link [A](sub/target-a.md).',
        frontmatter: { related: ['fresh/sub/target-a'] },
      });

      const first = await withEnv(DEFAULT_ENV, () => runPrepareAndApply(engine, 'default', 'fresh/origin'));
      expect(first.getPageCalls).toBe(0);
      expect(first.edges).toContain('default:fresh/origin > default:fresh/sub/target-a mentions markdown');
      expect(first.edges).toContain('default:fresh/origin > default:fresh/sub/target-a related_to frontmatter');

      // Mutate target-a to retired -> target-b between attempts on the same engine instance
      await engine.executeRaw(
        `UPDATE pages SET frontmatter = '{"merged_into":"fresh/sub/target-b"}'::jsonb WHERE source_id = 'default' AND slug = 'fresh/sub/target-a'`,
      );
      const second = await withEnv(DEFAULT_ENV, () => runPrepareAndApply(engine, 'default', 'fresh/origin'));
      expect(second.getPageCalls).toBe(0);
      expect(second.edges).toContain('default:fresh/origin > default:fresh/sub/target-b related_to frontmatter');
      expect(second.edges).not.toContain('default:fresh/origin > default:fresh/sub/target-a related_to frontmatter');

      // Soft-delete target-b -> next attempt immediately drops it
      await engine.executeRaw(
        `UPDATE pages SET deleted_at = now() WHERE source_id = 'default' AND slug = 'fresh/sub/target-b'`,
      );
      const third = await withEnv(DEFAULT_ENV, () => runPrepareAndApply(engine, 'default', 'fresh/origin'));
      expect(third.getPageCalls).toBe(0);
      expect(third.edges.some(e => e.includes('fresh/sub/target-b'))).toBe(false);
    });

    test('segmented page extraction keeps exact edges with bounded getPage calls', async () => {
      for (let i = 1; i <= 15; i++) {
        await seedPage(engine, 'default', `seg/items/doc-${String(i).padStart(2, '0')}`, { title: `Seg Doc ${i}` });
      }
      const truth = Array.from({ length: 15 }, (_, i) => `- Reference [Doc ${i + 1}](items/doc-${String(i + 1).padStart(2, '0')}.md)`).join('\n') + '\n';
      const created = await createSegmentedPage(engine, {
        slug: 'seg/rollup',
        sourceId: 'default',
        truth,
        meta: { type: 'note', title: 'Seg Rollup', frontmatter: { related: ['seg/items/doc-01', 'seg/items/doc-15'] } },
      });
      const snapshot = (await engine.readPageSnapshot('seg/rollup', { sourceId: 'default' }))!;
      const getPageSpy = spyOn(engine, 'getPage');
      let prepared: Awaited<ReturnType<typeof prepareAutomaticLinks>>;
      let getPageCalls = 0;
      try {
        prepared = await withEnv(DEFAULT_ENV, () =>
          prepareAutomaticLinks(engine, 'seg/rollup', snapshot.page, 'default'),
        );
        getPageCalls = getPageSpy.mock.calls.length;
      } finally {
        getPageSpy.mockRestore();
      }
      const applied = await engine.transaction(async tx => {
        await tx.lockPageKeys(prepared.pageKeys);
        return prepared.apply(tx);
      });
      expect(getPageCalls).toBeLessThanOrEqual(2);
      expect(applied.errors).toBe(0);
      const edges = await engine.executeRaw<{ to_slug: string; link_source: string }>(
        `SELECT t.slug AS to_slug, l.link_source
           FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
          WHERE f.source_id = 'default' AND f.slug = 'seg/rollup'`,
      );
      const mdTargets = new Set(edges.filter(e => e.link_source === 'markdown').map(e => e.to_slug));
      expect(mdTargets.size).toBe(15);
      const fmTargets = new Set(edges.filter(e => e.link_source === 'frontmatter').map(e => e.to_slug));
      expect([...fmTargets].sort()).toEqual(['seg/items/doc-01', 'seg/items/doc-15']);
    });

    test('preserves OCC endpoint revision fencing and remote=true put_page caller scoping with bounded getPage calls', async () => {
      for (let i = 1; i <= 12; i++) {
        await seedPage(engine, 'default', `occ/items/node-${String(i).padStart(2, '0')}`, { title: `Node ${i}` });
      }
      await seedPage(engine, 'default', 'occ/origin', {
        title: 'OCC Origin',
        body: Array.from({ length: 12 }, (_, i) => `- [Node ${i + 1}](items/node-${String(i + 1).padStart(2, '0')}.md)`).join('\n'),
      });
      const snapshot = (await engine.readPageSnapshot('occ/origin', { sourceId: 'default' }))!;
      const prepared = await withEnv(DEFAULT_ENV, () =>
        prepareAutomaticLinks(engine, 'occ/origin', { ...snapshot.page, frontmatter: {} }, 'default'),
      );
      // Mutate one resolved target's revision after preparation and before apply -> OCC endpoint fence rejects apply.
      await engine.putPage('occ/items/node-05', { type: 'note', title: 'Node 5 v2', compiled_truth: 'Mutated body.', frontmatter: {} }, { sourceId: 'default' });
      const fenced = await engine.transaction(async tx => {
        await tx.lockPageKeys(prepared.pageKeys);
        return prepared.apply(tx);
      });
      expect(fenced.errors).toBe(1);

      // Remote untrusted MCP put_page (remote: true) writes exact links with bounded getPage() calls.
      const registration = await registerLocalWriter(engine, 'stdio', {
        sourceIds: ['*'],
        operations: null,
        scopes: ['read', 'write'],
        slugPrefixes: ['occ'],
      });
      const auth = {
        token: 'fixture',
        clientId: 'remote-writer',
        scopes: ['read', 'write'],
        sourceId: 'default',
        boundSlugPrefixes: ['occ'],
      };
      const content = [
        '---',
        'title: Remote Origin',
        'type: note',
        '---',
        '',
        ...Array.from({ length: 12 }, (_, i) => `- [Node ${i + 1}](items/node-${String(i + 1).padStart(2, '0')}.md)`),
        '',
      ].join('\n');
      const getPageSpy = spyOn(engine, 'getPage');
      let remoteGetPageCalls = 0;
      let toolResult: Awaited<ReturnType<typeof dispatchToolCall>>;
      try {
        toolResult = await withEnv(DEFAULT_ENV, () =>
          withVerifiedLocalRegistration(engine, registration, () =>
            dispatchToolCall(
              engine,
              'put_page',
              { slug: 'occ/remote-origin', content, request_id: randomUUID() },
              { remote: true, config: { engine: backend }, sourceId: 'default', auth, logger: { info() {}, warn() {}, error() {} } },
            ),
          ),
        );
        remoteGetPageCalls = getPageSpy.mock.calls.length;
      } finally {
        getPageSpy.mockRestore();
      }
      expect(toolResult.isError === true).toBe(false);
      expect(remoteGetPageCalls).toBeLessThanOrEqual(4);

      // Trusted local coordinated put_page (remote: false) runs synchronous prepareAutomaticLinks with bounded getPage() calls.
      const localSpy = spyOn(engine, 'getPage');
      let localGetPageCalls = 0;
      let localResult: { auto_links?: { created?: number; errors?: number } };
      try {
        const localCtx = {
          engine,
          config: { engine: backend } as never,
          logger: { info() {}, warn() {}, error() {} },
          dryRun: false,
          remote: false,
          sourceId: 'default',
        } as unknown as OperationContext;
        localResult = await withEnv(DEFAULT_ENV, () =>
          operationsByName.put_page.handler(localCtx, { slug: 'occ/local-origin', content, request_id: randomUUID() }),
        ) as { auto_links?: { created?: number; errors?: number } };
        localGetPageCalls = localSpy.mock.calls.length;
      } finally {
        localSpy.mockRestore();
      }
      expect(localGetPageCalls).toBeLessThanOrEqual(4);
      expect(localResult.auto_links?.errors ?? 0).toBe(0);
      expect(localResult.auto_links?.created).toBe(12);
    });

    test('falls back cleanly to getPage on missing needs_rederive, missing truth_lead, or engine_capability_missing', async () => {
      await seedPage(engine, 'default', 'fb/sub/target-one', { title: 'Fallback Target' });
      const cases: Array<[string, Error]> = [
        ['missing needs_rederive', Object.assign(new Error('relation "needs_rederive" does not exist'), { code: '42P01' })],
        ['missing truth_lead', Object.assign(new Error('column p.truth_lead does not exist'), { code: '42703' })],
        ['engine_capability_missing', Object.assign(new Error('This brain engine does not support readReflexPages yet'), { code: 'engine_capability_missing' })],
      ];
      for (const [label, err] of cases) {
        const stub = Object.create(engine) as BrainEngine;
        stub.readReflexPages = async () => { throw err; };
        const resolver = makeResolver(stub, { mode: 'live', sourceId: 'default' });
        const body = await extractBodyLinks('fb/origin', 'See [Target](sub/target-one.md).', 'note', resolver, {});
        expect(body.links.map(l => l.candidate.targetSlug), label).toContain('fb/sub/target-one');
        const fm = await extractFrontmatterLinks('fb/origin', 'note', { related: ['fb/sub/target-one'] }, resolver, false);
        expect(fm.candidates.map(c => c.targetSlug), label).toContain('fb/sub/target-one');
      }

      // Unexpected DB error (not a fallback schema/capability error) still propagates.
      const boomStub = Object.create(engine) as BrainEngine;
      boomStub.readReflexPages = async () => { throw new Error('unexpected read failure'); };
      const boomResolver = makeResolver(boomStub, { mode: 'live', sourceId: 'default' });
      await expect(
        extractFrontmatterLinks('fb/origin', 'note', { related: ['fb/sub/target-one'] }, boomResolver, false),
      ).rejects.toThrow('unexpected read failure');
    });

    test('ensureBasenameIndex swallows generic errors while rethrowing preparation_deadline', async () => {
      const generic = makeResolver(engine, {
        mode: 'live',
        sourceId: 'default',
        basenameIndex: async () => { throw new Error('transient index error'); },
      });
      expect(await generic.resolveBasenameMatches!('target-one')).toEqual([]);
      const body = await extractBodyLinks('fb/origin', 'See [Target](sub/target-one.md).', 'note', generic, {});
      expect(body.links.map(l => l.candidate.targetSlug)).toContain('sub/target-one');

      const deadline = makeResolver(engine, {
        mode: 'live',
        sourceId: 'default',
        basenameIndex: async () => { throw Object.assign(new Error('deadline hit'), { code: 'preparation_deadline' }); },
      });
      await expect(deadline.resolveBasenameMatches!('target-one')).rejects.toMatchObject({ code: 'preparation_deadline' });

      // Non-fatal keyword-search statement timeout (SQLSTATE 57014 before preparation deadline) stays silent,
      // while an explicit preparation_deadline error propagates.
      const timeoutStub = Object.create(engine) as BrainEngine;
      timeoutStub.searchKeyword = async () => { throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }); };
      const timeoutResolver = makeResolver(timeoutStub, { mode: 'live', sourceId: 'default' });
      const fmTimedOut = await extractFrontmatterLinks('fb/origin', 'note', { related: ['No Such Entity Name'] }, timeoutResolver, false);
      expect(fmTimedOut.candidates).toEqual([]);
      expect(fmTimedOut.unresolved.length).toBe(1);

      const dlSearchStub = Object.create(engine) as BrainEngine;
      dlSearchStub.searchKeyword = async () => { throw Object.assign(new Error('prep budget hit'), { code: 'preparation_deadline' }); };
      const dlSearchResolver = makeResolver(dlSearchStub, { mode: 'live', sourceId: 'default' });
      await expect(
        extractFrontmatterLinks('fb/origin', 'note', { related: ['No Such Entity Name'] }, dlSearchResolver, false),
      ).rejects.toMatchObject({ code: 'preparation_deadline' });

      // Legacy double-encoded string frontmatter returned by readReflexPages still detects retirement markers.
      await seedPage(engine, 'default', 'fb/live-canon', { title: 'Live Canon' });
      const strStub = Object.create(engine) as BrainEngine;
      strStub.readReflexPages = async () => [{
        slug: 'fb/legacy-retired',
        source_id: 'default',
        title: 'Legacy Retired',
        type: 'note',
        frontmatter: JSON.stringify({ merged_into: 'fb/live-canon' }) as unknown as Record<string, unknown>,
        compiled_truth: '',
      }];
      strStub.readRetirementHop = async (_src, slug) => slug === 'fb/legacy-retired'
        ? { slug: 'fb/legacy-retired', type: 'note', retired: true, target: 'fb/live-canon' }
        : { slug: 'fb/live-canon', type: 'note', retired: false, target: null };
      const strResolver = makeResolver(strStub, { mode: 'live', sourceId: 'default' });
      const fmLegacy = await extractFrontmatterLinks('fb/origin', 'note', { related: ['fb/legacy-retired'] }, strResolver, false);
      expect(fmLegacy.candidates.map(c => c.targetSlug)).toEqual(['fb/live-canon']);
    });

    test('global_basename frontmatter exact or dir-hinted hits do not eagerly build basename index or load distraction buckets', async () => {
      await seedPage(engine, 'default', 'people/exact-hit', { type: 'person', title: 'Exact Hit' });
      for (let i = 1; i <= 5; i++) {
        await seedPage(engine, 'default', `distract-${i}/exact-hit`, { title: `Distract ${i}` });
      }
      let basenameIndexBuilt = 0;
      const resolver = makeResolver(engine, {
        mode: 'live',
        sourceId: 'default',
        basenameIndex: async () => {
          basenameIndexBuilt++;
          return new Map([['exact-hit', ['people/exact-hit', 'distract-1/exact-hit', 'distract-2/exact-hit']]]);
        },
      });
      const fm = await extractFrontmatterLinks(
        'notes/fm-hit',
        'note',
        { related: ['people/exact-hit'] },
        resolver,
        true,
      );
      expect(fm.candidates.map(c => c.targetSlug)).toEqual(['people/exact-hit']);
      expect(basenameIndexBuilt).toBe(0);

      // Bounded cache in long-running batch mode evicts stale entries once cap is reached.
      let getCalls = 0;
      const countingStub = Object.create(engine) as BrainEngine;
      countingStub.getPage = async (...args) => { getCalls++; return engine.getPage(...args); };
      const bounded = createLinkTargetMetadataLoader(countingStub, 2);
      await bounded.get('people/exact-hit', 'default');
      await bounded.get('distract-1/exact-hit', 'default');
      await bounded.get('distract-2/exact-hit', 'default'); // hits cap=2 -> clears cache before storing distract-2
      await bounded.get('people/exact-hit', 'default'); // evicted -> fetches again
      expect(getCalls).toBe(4);
    });
  });
}
