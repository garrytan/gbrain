/**
 * #12126: unqualified local reads honor federated sources consistently with get_page.
 *
 * Covers every read path listed in #12126 across both PGLite and Postgres:
 *   1. get_timeline (+ slug-params alias & legacy capitalization resolution, twin preference)
 *   2. rank_entities
 *   3. wanted_pages
 *   4. chronicle_since (+ sibling chronicle_day, chronicle_on_this_day, chronicle_last_seen)
 *   5. delta (stateless local widens; stateful session_id stays source-scoped)
 *   6. takes_list (+ takes_search)
 *   7. find_orphans
 *   8. get_recent_salience (+ find_anomalies)
 *   9. gbrain recall <entity> (CLI local path)
 *  10. gbrain recall --grep <text> (and --since / bare / --source / GBRAIN_SOURCE)
 *
 * Invariants pinned:
 *   - Non-federated and archived sources stay out of unqualified local reads.
 *   - Explicit --source / source_id / source_ids / GBRAIN_SOURCE pins narrow to that source.
 *   - Remote callers (granted or no-grant) keep their existing scope posture unchanged.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { localFederatedSourceIds } from '../src/core/source-resolver.ts';
import { runRecall } from '../src/commands/recall.ts';
import { replaceWantedLinks } from '../src/core/wanted-links-store.ts';
import { withEnv } from './helpers/with-env.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const noopLogger = { info: () => {}, warn: () => {}, error: () => {} };

async function captureStdout(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stdout.write;
  try {
    await fn();
  } finally {
    process.stdout.write = origWrite;
  }
  return chunks.join('');
}

for (const backend of testBackends()) {
  describe(`#12126 federated local reads (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let fedIds: string[];

    const localFedCtx = (overrides: Partial<OperationContext> = {}): OperationContext => ({
      engine,
      config: {} as never,
      logger: noopLogger,
      dryRun: false,
      remote: false,
      sourceId: 'default',
      localFederatedSourceIds: fedIds,
      ...overrides,
    });

    const localPinnedCtx = (sourceId: string): OperationContext => ({
      engine,
      config: {} as never,
      logger: noopLogger,
      dryRun: false,
      remote: false,
      sourceId,
    });

    const remoteNoGrantCtx = (): OperationContext => ({
      engine,
      config: {} as never,
      logger: noopLogger,
      dryRun: false,
      remote: true,
      transport: 'http',
      sourceId: 'default',
      localFederatedSourceIds: fedIds,
    });

    const remoteGrantedCtx = (allowedSources: string[]): OperationContext => ({
      engine,
      config: {} as never,
      logger: noopLogger,
      dryRun: false,
      remote: true,
      transport: 'http',
      sourceId: allowedSources[0],
      auth: { token: '', clientId: 'client-test', scopes: ['read'], sourceId: allowedSources[0], allowedSources } as never,
      localFederatedSourceIds: fedIds,
    });

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        engine = pg.engine;
        close = pg.close;
      } else {
        const pg = new PGLiteEngine();
        await pg.connect({});
        await pg.initSchema();
        engine = pg;
        close = () => pg.disconnect();
      }

      // Sources: default (seeded federated), fa (federated), fb (federated), priv (non-federated), arch (federated but archived)
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path, config) VALUES
          ('fa', 'fa', '/tmp/fa', '{"federated": true}'::jsonb),
          ('fb', 'fb', '/tmp/fb', '{"federated": true}'::jsonb),
          ('priv', 'priv', '/tmp/priv', '{}'::jsonb)`,
      );
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path, config, archived) VALUES
          ('arch', 'arch', '/tmp/arch', '{"federated": true}'::jsonb, true)`,
      );

      fedIds = (await localFederatedSourceIds(engine, 'default', 'seed_default')) ?? ['default'];
      expect(fedIds).toEqual(['default', 'fa', 'fb']);

      // --- Seed pages across default, fa, fb, priv, arch ---
      await engine.putPage('people/default-person', { type: 'person', title: 'Default Person', compiled_truth: 'Home anchor.', frontmatter: {} }, { sourceId: 'default' });
      await engine.putPage('notes/default-orphan', { type: 'note', title: 'Default Orphan', compiled_truth: 'No links.', frontmatter: {} }, { sourceId: 'default' });

      // fa: federated peer
      await engine.putPage('people/ada-probe', { type: 'person', title: 'Ada Probe', compiled_truth: 'A person in fa.', frontmatter: {} }, { sourceId: 'fa' });
      await engine.putPage('notes/met-ada', { type: 'note', title: 'Met Ada', compiled_truth: 'Met [[people/ada-probe]] today.', frontmatter: {} }, { sourceId: 'fa' });
      await engine.putPage('notes/ask-wanted', { type: 'note', title: 'Ask Wanted', compiled_truth: 'Ask [[people/nobody-yet]] about it.', frontmatter: {} }, { sourceId: 'fa' });
      await engine.putPage('notes/fa-orphan', { type: 'note', title: 'FA Orphan', compiled_truth: 'Nothing links here.', frontmatter: {} }, { sourceId: 'fa' });
      await engine.putPage('notes/fa-anomaly-a', { type: 'note', title: 'FA Anomaly A', compiled_truth: 'Anomaly cohort a.', frontmatter: {} }, { sourceId: 'fa' });
      await engine.putPage('notes/fa-anomaly-b', { type: 'note', title: 'FA Anomaly B', compiled_truth: 'Anomaly cohort b.', frontmatter: {} }, { sourceId: 'fa' });

      // Shared slug across default + fa (default must win on get_timeline just like get_page)
      await engine.putPage('people/shared-both', { type: 'person', title: 'Shared Default', compiled_truth: 'Different default body.', frontmatter: {} }, { sourceId: 'default' });
      await engine.putPage('people/shared-both', { type: 'person', title: 'Shared FA', compiled_truth: 'Completely unrelated fa content.', frontmatter: {} }, { sourceId: 'fa' });

      // Shared slug across two non-anchor federated sources fa + fb (fa wins lexically)
      await engine.putPage('people/shared-peers', { type: 'person', title: 'Peers FA', compiled_truth: 'Alpha peer body.', frontmatter: {} }, { sourceId: 'fa' });
      await engine.putPage('people/shared-peers', { type: 'person', title: 'Peers FB', compiled_truth: 'Beta peer body.', frontmatter: {} }, { sourceId: 'fb' });

      // Proven copy twin: unsynced default + fresher synced fa with identical body -> fa wins in get_page AND get_timeline
      const twinBody = 'Identical proven copy body with enough distinct words for twin overlap detection across synced sources.';
      await engine.putPage('people/twin-copy', { type: 'person', title: 'Twin Copy', compiled_truth: twinBody, frontmatter: {} }, { sourceId: 'default' });
      await engine.putPage('people/twin-copy', { type: 'person', title: 'Twin Copy', compiled_truth: twinBody, frontmatter: {} }, { sourceId: 'fa' });
      await engine.executeRaw(`UPDATE sources SET last_sync_at = NOW() WHERE id = 'fa'`);
      await engine.executeRaw(`UPDATE pages SET updated_at = '2026-12-01T00:00:00Z'::timestamptz WHERE source_id = 'default' AND slug = 'people/twin-copy'`);
      await engine.executeRaw(`UPDATE pages SET updated_at = '2026-12-15T00:00:00Z'::timestamptz WHERE source_id = 'fa' AND slug = 'people/twin-copy'`);

      // Alias in fa -> people/ada-probe
      await engine.executeRaw(
        `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ('fa', 'people/ada-former', 'people/ada-probe', 'renamed')`,
      );

      // Legacy capitalized slug stored in fa
      await engine.executeRaw(
        `INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter)
         VALUES ('fa', 'People/Legacy-Cap', 'person', 'Legacy Cap', 'Legacy capitalized body.', '{}'::jsonb)`,
      );

      // Non-federated priv + archived arch
      await engine.putPage('people/priv-person', { type: 'person', title: 'Priv Person', compiled_truth: 'Private source.', frontmatter: {} }, { sourceId: 'priv' });
      await engine.putPage('notes/priv-linker', { type: 'note', title: 'Priv Linker', compiled_truth: 'Links [[people/priv-person]].', frontmatter: {} }, { sourceId: 'priv' });
      await engine.putPage('notes/priv-orphan', { type: 'note', title: 'Priv Orphan', compiled_truth: 'Unlinked priv.', frontmatter: {} }, { sourceId: 'priv' });
      await engine.putPage('people/arch-person', { type: 'person', title: 'Arch Person', compiled_truth: 'Archived source.', frontmatter: {} }, { sourceId: 'arch' });

      // Links for rank_entities + wanted_pages
      await engine.addLink('notes/met-ada', 'people/ada-probe', 'met today', 'mentions_person', 'markdown', undefined, undefined, { fromSourceId: 'fa', toSourceId: 'fa' });
      await engine.addLink('notes/priv-linker', 'people/priv-person', 'priv link', 'mentions_person', 'markdown', undefined, undefined, { fromSourceId: 'priv', toSourceId: 'priv' });
      const askPage = await engine.getPage('notes/ask-wanted', { sourceId: 'fa' });
      const privPage = await engine.getPage('notes/priv-linker', { sourceId: 'priv' });
      await engine.transaction(async tx => {
        await replaceWantedLinks(tx, { pageId: askPage!.id, sourceId: 'fa' }, {
          producers: ['body'],
          rows: [{ producer: 'body', target_source_id: 'fa', target_ref: 'people/nobody-yet', ref_kind: 'slug', link_type: 'related', context: 'Ask [[people/nobody-yet]]' }],
        });
        await replaceWantedLinks(tx, { pageId: privPage!.id, sourceId: 'priv' }, {
          producers: ['body'],
          rows: [{ producer: 'body', target_source_id: 'priv', target_ref: 'people/priv-wanted', ref_kind: 'slug', link_type: 'related', context: 'Ask [[people/priv-wanted]]' }],
        });
      });

      // Tags for find_anomalies
      await engine.addTag('notes/fa-anomaly-a', 'fa-burst-tag', { sourceId: 'fa' });
      await engine.addTag('notes/fa-anomaly-b', 'fa-burst-tag', { sourceId: 'fa' });

      // Timeline entries
      await engine.addTimelineEntry('people/ada-probe', { date: '2026-12-10', summary: 'Signed the contract', detail: '', source: 'manual' }, { sourceId: 'fa' });
      await engine.addTimelineEntry('people/ada-probe', { date: '2025-12-10', summary: 'Met last year', detail: '', source: 'manual' }, { sourceId: 'fa' });
      await engine.addTimelineEntry('people/shared-both', { date: '2026-12-08', summary: 'Default timeline entry', detail: '', source: 'manual' }, { sourceId: 'default' });
      await engine.addTimelineEntry('people/shared-both', { date: '2026-12-09', summary: 'FA timeline entry', detail: '', source: 'manual' }, { sourceId: 'fa' });
      await engine.addTimelineEntry('people/shared-peers', { date: '2026-12-08', summary: 'FA peer timeline', detail: '', source: 'manual' }, { sourceId: 'fa' });
      await engine.addTimelineEntry('people/shared-peers', { date: '2026-12-09', summary: 'FB peer timeline', detail: '', source: 'manual' }, { sourceId: 'fb' });
      await engine.addTimelineEntry('people/twin-copy', { date: '2026-12-02', summary: 'Stale default twin entry', detail: '', source: 'manual' }, { sourceId: 'default' });
      await engine.addTimelineEntry('people/twin-copy', { date: '2026-12-14', summary: 'Fresh synced fa twin entry', detail: '', source: 'manual' }, { sourceId: 'fa' });
      await engine.addTimelineEntry('People/Legacy-Cap', { date: '2026-12-11', summary: 'Legacy cap entry', detail: '', source: 'manual' }, { sourceId: 'fa' });
      await engine.addTimelineEntry('people/priv-person', { date: '2026-12-10', summary: 'Private source timeline', detail: '', source: 'manual' }, { sourceId: 'priv' });
      await engine.addTimelineEntry('people/arch-person', { date: '2026-12-10', summary: 'Archived source timeline', detail: '', source: 'manual' }, { sourceId: 'arch' });

      // Takes
      const adaPage = await engine.getPage('people/ada-probe', { sourceId: 'fa' });
      const privPersonPage = await engine.getPage('people/priv-person', { sourceId: 'priv' });
      const defaultPersonPage = await engine.getPage('people/default-person', { sourceId: 'default' });
      await engine.addTakesBatch([
        { page_id: defaultPersonPage!.id, claim: 'Default anchor take', kind: 'take', holder: 'world', weight: 0.7, row_num: 1, active: true },
        { page_id: adaPage!.id, claim: 'Will ship in 2027 from fa', kind: 'take', holder: 'world', weight: 0.8, row_num: 1, active: true },
        { page_id: privPersonPage!.id, claim: 'Hidden non-federated take', kind: 'take', holder: 'world', weight: 0.9, row_num: 1, active: true },
      ]);

      // Facts
      await engine.insertFact({ entity_slug: 'people/default-person', fact: 'Default prefers afternoon standups', kind: 'preference', visibility: 'world', source: 'synthetic-default', confidence: 0.9 }, { source_id: 'default' });
      await engine.insertFact({ entity_slug: 'people/ada-probe', fact: 'Prefers morning calls in fa', kind: 'preference', visibility: 'world', source: 'synthetic-fa', confidence: 0.9 }, { source_id: 'fa' });
      await engine.insertFact({ entity_slug: 'people/priv-person', fact: 'Prefers morning secret priv calls', kind: 'preference', visibility: 'world', source: 'synthetic-priv', confidence: 0.9 }, { source_id: 'priv' });
    }, 120_000);

    afterAll(async () => {
      if (close) await close();
    }, 60_000);

    describe('1. get_timeline', () => {
      const getTimeline = operationsByName['get_timeline']!;
      const getPage = operationsByName['get_page']!;

      test('unqualified local read returns federated page timeline and respects date filters', async () => {
        const all = await getTimeline.handler(localFedCtx(), { slug: 'people/ada-probe' }) as Array<{ summary: string; date: unknown }>;
        expect(all.map(r => r.summary)).toEqual(['Signed the contract', 'Met last year']);

        const filtered = await getTimeline.handler(localFedCtx(), { slug: 'people/ada-probe', after: '2026-01-01' }) as Array<{ summary: string }>;
        expect(filtered.map(r => r.summary)).toEqual(['Signed the contract']);
      });

      test('slug in both default and fa picks default (same as get_page), without merging', async () => {
        const page = await getPage.handler(localFedCtx(), { slug: 'people/shared-both' }) as { source_id: string };
        expect(page.source_id).toBe('default');
        const rows = await getTimeline.handler(localFedCtx(), { slug: 'people/shared-both' }) as Array<{ summary: string }>;
        expect(rows.map(r => r.summary)).toEqual(['Default timeline entry']);
      });

      test('slug in two non-anchor federated sources picks the same page get_page picks', async () => {
        const page = await getPage.handler(localFedCtx(), { slug: 'people/shared-peers' }) as { source_id: string };
        const rows = await getTimeline.handler(localFedCtx(), { slug: 'people/shared-peers' }) as Array<{ summary: string }>;
        expect(page.source_id).toBe('fa');
        expect(rows.map(r => r.summary)).toEqual(['FA peer timeline']);
      });

      test('proven copies prefer the fresher synced copy just like get_page', async () => {
        const page = await getPage.handler(localFedCtx(), { slug: 'people/twin-copy' }) as { source_id: string };
        expect(page.source_id).toBe('fa');
        const rows = await getTimeline.handler(localFedCtx(), { slug: 'people/twin-copy' }) as Array<{ summary: string }>;
        expect(rows.map(r => r.summary)).toEqual(['Fresh synced fa twin entry']);
      });

      test('former slug alias and legacy capitalized stored slug in federated source resolve like get_page', async () => {
        const fromAlias = await getTimeline.handler(localFedCtx(), { slug: 'people/ada-former', after: '2026-01-01' }) as Array<{ summary: string }>;
        expect(fromAlias.map(r => r.summary)).toEqual(['Signed the contract']);

        const fromCap = await getTimeline.handler(localFedCtx(), { slug: 'people/legacy-cap' }) as Array<{ summary: string }>;
        expect(fromCap.map(r => r.summary)).toEqual(['Legacy cap entry']);
      });

      test('non-federated, archived, explicit source_id, pinned --source, and remote callers stay isolated', async () => {
        expect(await getTimeline.handler(localFedCtx(), { slug: 'people/priv-person' })).toEqual([]);
        expect(await getTimeline.handler(localFedCtx(), { slug: 'people/arch-person' })).toEqual([]);
        expect(await getTimeline.handler(localFedCtx(), { slug: 'people/ada-probe', source_id: 'default' })).toEqual([]);
        expect(await getTimeline.handler(localPinnedCtx('default'), { slug: 'people/ada-probe' })).toEqual([]);
        expect(await getTimeline.handler(remoteNoGrantCtx(), { slug: 'people/ada-probe' })).toEqual([]);

        const granted = await getTimeline.handler(remoteGrantedCtx(['fa']), { slug: 'people/ada-probe', after: '2026-01-01' }) as Array<{ summary: string }>;
        expect(granted.length).toBe(1);
        expect(granted[0]!.summary).toContain('Signed the contract');
      });
    });

    describe('2. rank_entities', () => {
      const rankEntities = operationsByName['rank_entities']!;

      test('unqualified local read includes federated source entities and excludes non-federated', async () => {
        const res = await rankEntities.handler(localFedCtx(), { types: ['person'] }) as { entities: Array<{ slug: string; source_id: string }> };
        expect(res.entities.some(e => e.slug === 'people/ada-probe' && e.source_id === 'fa')).toBe(true);
        expect(res.entities.some(e => e.source_id === 'priv')).toBe(false);
      });

      test('explicit source_id, pinned local, and remote no-grant stay narrow', async () => {
        const pinned = await rankEntities.handler(localPinnedCtx('default'), { types: ['person'] }) as { entities: Array<{ source_id: string }> };
        expect(pinned.entities.some(e => e.source_id === 'fa')).toBe(false);

        const explicit = await rankEntities.handler(localFedCtx(), { types: ['person'], source_id: 'default' }) as { entities: Array<{ source_id: string }> };
        expect(explicit.entities.some(e => e.source_id === 'fa')).toBe(false);

        const remote = await rankEntities.handler(remoteNoGrantCtx(), { types: ['person'] }) as { entities: Array<{ source_id: string }> };
        expect(remote.entities.some(e => e.source_id === 'fa')).toBe(false);
      });
    });

    describe('3. wanted_pages', () => {
      const wantedPages = operationsByName['wanted_pages']!;

      test('unqualified local read includes federated wanted targets and excludes non-federated', async () => {
        const res = await wantedPages.handler(localFedCtx(), {}) as { targets: Array<{ target: string; target_source_id: string }> };
        expect(res.targets.some(t => t.target === 'people/nobody-yet' && t.target_source_id === 'fa')).toBe(true);
        expect(res.targets.some(t => t.target_source_id === 'priv')).toBe(false);
      });

      test('explicit source_id, pinned local, and remote no-grant stay narrow', async () => {
        const pinned = await wantedPages.handler(localPinnedCtx('default'), {}) as { targets: Array<{ target_source_id: string }> };
        expect(pinned.targets.some(t => t.target_source_id === 'fa')).toBe(false);

        const explicit = await wantedPages.handler(localFedCtx(), { source_id: 'default' }) as { targets: Array<{ target_source_id: string }> };
        expect(explicit.targets.some(t => t.target_source_id === 'fa')).toBe(false);

        const remote = await wantedPages.handler(remoteNoGrantCtx(), {}) as { targets: Array<{ target_source_id: string }> };
        expect(remote.targets.some(t => t.target_source_id === 'fa')).toBe(false);
      });
    });

    describe('4. chronicle_since and siblings', () => {
      const chronicleSince = operationsByName['chronicle_since']!;
      const chronicleDay = operationsByName['chronicle_day']!;
      const chronicleOnThisDay = operationsByName['chronicle_on_this_day']!;
      const chronicleLastSeen = operationsByName['chronicle_last_seen']!;

      test('unqualified local chronicle reads include federated rows and exclude non-federated', async () => {
        const sinceRows = await chronicleSince.handler(localFedCtx(), { date: '2026-12-01' }) as Array<{ summary: string }>;
        expect(sinceRows.map(r => r.summary)).toContain('Signed the contract');
        expect(sinceRows.map(r => r.summary)).not.toContain('Private source timeline');
        expect(sinceRows.map(r => r.summary)).not.toContain('Archived source timeline');

        const dayRows = await chronicleDay.handler(localFedCtx(), { date: '2026-12-10' }) as Array<{ summary: string }>;
        expect(dayRows.map(r => r.summary)).toContain('Signed the contract');
        expect(dayRows.map(r => r.summary)).not.toContain('Private source timeline');

        const otdRows = await chronicleOnThisDay.handler(localFedCtx(), { date: '2026-12-10' }) as Array<{ summary: string }>;
        expect(otdRows.map(r => r.summary)).toContain('Met last year');

        const lastSeen = await chronicleLastSeen.handler(localFedCtx(), { entity: 'people/ada-probe', asof: '2026-12-15' }) as { last_date: string | null };
        expect(lastSeen.last_date).toBe('2026-12-10');
      });

      test('pinned local and remote no-grant stay narrow', async () => {
        const pinned = await chronicleSince.handler(localPinnedCtx('default'), { date: '2026-12-01' }) as Array<{ summary: string }>;
        expect(pinned.map(r => r.summary)).not.toContain('Signed the contract');

        const remote = await chronicleSince.handler(remoteNoGrantCtx(), { date: '2026-12-01' }) as Array<{ summary: string }>;
        expect(remote.map(r => r.summary)).not.toContain('Signed the contract');
      });
    });

    describe('5. delta', () => {
      const delta = operationsByName['delta']!;

      test('stateless unqualified local delta includes federated pages and facts, excludes non-federated', async () => {
        const res = await delta.handler(localFedCtx(), { since: '2026-12-01T00:00:00Z' }) as {
          pages: Array<{ slug: string; source_id: string }>;
          facts: Array<{ fact: string; provenance: string | null }>;
        };
        expect(res.pages.some(p => p.slug === 'people/ada-probe' && p.source_id === 'fa')).toBe(true);
        expect(res.pages.some(p => p.source_id === 'priv')).toBe(false);
        const faFact = res.facts.find(f => f.fact.includes('Prefers morning calls in fa'));
        expect(faFact).toBeDefined();
        expect(faFact!.provenance).toBe('synthetic-fa');
        expect(res.facts.some(f => f.fact.includes('secret priv'))).toBe(false);
      });

      test('pinned local, stateful session_id, and remote no-grant stay anchor-scoped', async () => {
        const pinned = await delta.handler(localPinnedCtx('default'), { since: '2026-12-01T00:00:00Z' }) as {
          pages: Array<{ source_id: string }>;
          facts: Array<{ fact: string }>;
        };
        expect(pinned.pages.some(p => p.source_id === 'fa')).toBe(false);
        expect(pinned.facts.some(f => f.fact.includes('morning calls in fa'))).toBe(false);

        const stateful = await delta.handler(localFedCtx(), { since: '2026-12-01T00:00:00Z', session_id: 'sess-scoped-12126' }) as {
          pages: Array<{ source_id: string }>;
          facts: Array<{ fact: string }>;
        };
        expect(stateful.pages.some(p => p.source_id === 'fa')).toBe(false);
        expect(stateful.facts.some(f => f.fact.includes('morning calls in fa'))).toBe(false);

        const remote = await delta.handler(remoteNoGrantCtx(), { since: '2026-12-01T00:00:00Z' }) as {
          pages: Array<{ source_id: string }>;
          facts: Array<{ fact: string }>;
        };
        expect(remote.pages.some(p => p.source_id === 'fa')).toBe(false);
        expect(remote.facts.some(f => f.fact.includes('morning calls in fa'))).toBe(false);
      });
    });

    describe('6. takes_list and takes_search', () => {
      const takesList = operationsByName['takes_list']!;
      const takesSearch = operationsByName['takes_search']!;

      test('unqualified local takes reads include federated takes and exclude non-federated', async () => {
        const rows = await takesList.handler(localFedCtx(), {}) as Array<{ claim: string }>;
        expect(rows.map(r => r.claim)).toContain('Will ship in 2027 from fa');
        expect(rows.map(r => r.claim)).toContain('Default anchor take');
        expect(rows.map(r => r.claim)).not.toContain('Hidden non-federated take');

        const hits = await takesSearch.handler(localFedCtx(), { query: 'ship in 2027' }) as Array<{ claim: string }>;
        expect(hits.map(r => r.claim)).toContain('Will ship in 2027 from fa');
      });

      test('pinned local and remote no-grant stay narrow', async () => {
        const pinned = await takesList.handler(localPinnedCtx('default'), {}) as Array<{ claim: string }>;
        expect(pinned.map(r => r.claim)).not.toContain('Will ship in 2027 from fa');

        const remote = await takesList.handler(remoteNoGrantCtx(), {}) as Array<{ claim: string }>;
        expect(remote.map(r => r.claim)).not.toContain('Will ship in 2027 from fa');
      });
    });

    describe('7. find_orphans', () => {
      const findOrphansOp = operationsByName['find_orphans']!;

      test('unqualified local read includes federated orphans and excludes non-federated', async () => {
        const res = await findOrphansOp.handler(localFedCtx(), {}) as { orphans: Array<{ slug: string; source_id?: string }> };
        expect(res.orphans.some(o => o.slug === 'notes/fa-orphan' && o.source_id === 'fa')).toBe(true);
        expect(res.orphans.some(o => o.slug === 'notes/default-orphan' && o.source_id === 'default')).toBe(true);
        expect(res.orphans.some(o => o.source_id === 'priv')).toBe(false);
      });

      test('explicit source_id, pinned local, and remote no-grant stay narrow', async () => {
        const pinned = await findOrphansOp.handler(localPinnedCtx('default'), {}) as { orphans: Array<{ source_id?: string }> };
        expect(pinned.orphans.some(o => o.source_id === 'fa')).toBe(false);

        const explicit = await findOrphansOp.handler(localFedCtx(), { source_id: 'default' }) as { orphans: Array<{ source_id?: string }> };
        expect(explicit.orphans.some(o => o.source_id === 'fa')).toBe(false);

        const remote = await findOrphansOp.handler(remoteNoGrantCtx(), {}) as { orphans: Array<{ source_id?: string }> };
        expect(remote.orphans.some(o => o.source_id === 'fa')).toBe(false);
      });
    });

    describe('8. get_recent_salience and find_anomalies', () => {
      const salience = operationsByName['get_recent_salience']!;
      const anomalies = operationsByName['find_anomalies']!;

      test('unqualified local salience/anomalies include federated rows and exclude non-federated', async () => {
        const rows = await salience.handler(localFedCtx(), { days: 30, limit: 50 }) as Array<{ slug: string; source_id: string }>;
        expect(rows.some(r => r.slug === 'people/ada-probe' && r.source_id === 'fa')).toBe(true);
        expect(rows.some(r => r.source_id === 'priv')).toBe(false);

        const anoms = await anomalies.handler(localFedCtx(), {}) as Array<{ cohort_value: string }>;
        expect(anoms.some(a => a.cohort_value === 'fa-burst-tag')).toBe(true);
      });

      test('pinned local and remote no-grant stay narrow', async () => {
        const pinned = await salience.handler(localPinnedCtx('default'), { days: 30, limit: 50 }) as Array<{ source_id: string }>;
        expect(pinned.some(r => r.source_id === 'fa')).toBe(false);

        const remote = await salience.handler(remoteNoGrantCtx(), { days: 30, limit: 50 }) as Array<{ source_id: string }>;
        expect(remote.some(r => r.source_id === 'fa')).toBe(false);
      });
    });

    describe('9 & 10. gbrain recall CLI (entity, --grep, --since, --source, GBRAIN_SOURCE)', () => {
      test('unqualified local recall by entity and by --grep returns federated facts, excludes non-federated', async () => {
        await withEnv({ GBRAIN_SOURCE: undefined }, async () => {
          const byEntityRaw = await captureStdout(() => runRecall(engine, ['people/ada-probe', '--json']));
          const byEntity = JSON.parse(byEntityRaw) as { facts: Array<{ fact: string; source_id: string }> };
          expect(byEntity.facts.some(f => f.fact.includes('Prefers morning calls in fa') && f.source_id === 'fa')).toBe(true);

          const byGrepRaw = await captureStdout(() => runRecall(engine, ['--grep', 'morning', '--json']));
          const byGrep = JSON.parse(byGrepRaw) as { facts: Array<{ fact: string; source_id: string }> };
          expect(byGrep.facts.some(f => f.fact.includes('Prefers morning calls in fa') && f.source_id === 'fa')).toBe(true);
          expect(byGrep.facts.some(f => f.source_id === 'priv')).toBe(false);
        });
      });

      test('explicit --source and GBRAIN_SOURCE narrow recall to that source only', async () => {
        await withEnv({ GBRAIN_SOURCE: undefined }, async () => {
          const defaultOnlyRaw = await captureStdout(() => runRecall(engine, ['--grep', 'morning', '--source', 'default', '--json']));
          const defaultOnly = JSON.parse(defaultOnlyRaw) as { facts: Array<{ source_id: string }> };
          expect(defaultOnly.facts.some(f => f.source_id === 'fa')).toBe(false);

          const faOnlyRaw = await captureStdout(() => runRecall(engine, ['people/ada-probe', '--source', 'fa', '--json']));
          const faOnly = JSON.parse(faOnlyRaw) as { facts: Array<{ source_id: string }> };
          expect(faOnly.facts.length).toBeGreaterThan(0);
          expect(faOnly.facts.every(f => f.source_id === 'fa')).toBe(true);
        });

        await withEnv({ GBRAIN_SOURCE: 'default' }, async () => {
          const envPinnedRaw = await captureStdout(() => runRecall(engine, ['--grep', 'morning', '--json']));
          const envPinned = JSON.parse(envPinnedRaw) as { facts: Array<{ source_id: string }> };
          expect(envPinned.facts.some(f => f.source_id === 'fa')).toBe(false);
        });
      });
    });
  });
}
