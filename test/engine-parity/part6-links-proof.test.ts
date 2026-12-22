/**
 * Populated three-engine proof for the Part 6a links capability batch.
 *
 * Each scenario uses the engine's typed link producers and then observes a
 * changed relationship, scoped page, or twin state. No raw SQL fixture bypasses
 * the SQL oracle or the Rust store adapter.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import type { BrainEngine, LinkBatchInput } from '../../src/core/engine.ts';
import type { RelationshipStateRow } from '../../src/core/link-relationships.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { namedRefusalOf } from '../../src/core/engine-capability-errors.ts';
import { openRustEngine } from '../../src/core/rust-engine.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { parityArms, resetArm } from './harness.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { markComparisonOnlyEngine, seedInto } from '../helpers/shadow-seed-fixture.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { loadRustArmAddon, rustArmRequested } from './rust-arm.ts';

const { parityTest, arms } = parityArms(testBackends());

const note = (title: string, extra: Record<string, unknown> = {}) => ({
  type: 'note' as const,
  title,
  compiled_truth: `${title} body`,
  timeline: '',
  effective_date: new Date('2026-01-02T03:04:05.000Z'),
  effective_date_source: 'date' as const,
  ...extra,
});

const key = (from_page_id: number, to_page_id: number, link_type: string) => ({ from_page_id, to_page_id, link_type });
const keyView = (rows: Array<{ from_page_id: number; to_page_id: number; link_type: string }>) =>
  rows.map(row => `${row.from_page_id}>${row.to_page_id}:${row.link_type}`).sort();

async function temporalLink(engine: BrainEngine, from: string, to: string, linkType = 'works_at'): Promise<void> {
  const rows: LinkBatchInput[] = [{ from_slug: from, to_slug: to, link_type: linkType, context: 'proof relationship',
    link_source: 'markdown', origin_slug: from, origin_field: 'body', from_source_id: 'default', to_source_id: 'default',
    origin_source_id: 'default' }];
  expect(await engine.addLinksBatch(rows)).toBe(1);
}

function relationshipState(from: number, to: number, type: string, status = 'live'): RelationshipStateRow[] {
  return (['all', 'world'] as const).map(scope => ({
    ...key(from, to, type), scope, source_id: 'default', semantics: 'state', valid_ranges: '{[2026-01-01,)}', status_now: status,
    first_start: '2026-01-01', last_start: '2026-01-01', last_end: null, undated_present: 0, undated_past: 0, disputed: false,
    recorded_at: '2026-01-01T00:00:00.000Z', retired_at: null, evidence_hash: `${scope === 'all' ? 'a' : 'b'}`.repeat(64),
  }));
}

describe('Part 6a links capability proof', () => {
  parityTest(
    'relationship keys become stale from typed evidence, clear after state is written, and remove the manual producer after the transition is deleted',
    { methods: ['writeManualLinkTransitions', 'writeLinkRelationshipState', 'linkRelationshipKeysForPages', 'staleLinkRelationshipKeys', 'removeManualLinkTransitions', 'edgeValidityCounts', 'listPageStatusByRef'] },
    async engine => {
      const from = await engine.putPage('links/from', note('From', { frontmatter: { status: 'active' } }));
      const to = await engine.putPage('links/to', note('To', { frontmatter: { status: 'review' } }));
      const ignored = await engine.putPage('links/ignored', note('Ignored'));
      const relation = key(from.id, to.id, 'works_at');
      await temporalLink(engine, from.slug, to.slug);
      expect(await engine.writeManualLinkTransitions({ from: from.slug, to: to.slug, linkType: 'works_at', sourceId: 'default' }, [
        { kind: 'start', occurred_on: '2026-01-01' },
      ])).toMatchObject({ inserted: 1, key: relation });

      const touched = await engine.linkRelationshipKeysForPages([from.id, ignored.id]);
      const staleBefore = await engine.staleLinkRelationshipKeys(10);
      const states = relationshipState(from.id, to.id, 'works_at');
      expect(await engine.writeLinkRelationshipState({ upserts: states, removals: [], changed: states.length })).toBe(2);
      const counts = await engine.edgeValidityCounts({ sourceIds: ['default'], staleLimit: 10 });
      const staleAfterState = await engine.staleLinkRelationshipKeys(10);
      const removed = await engine.removeManualLinkTransitions({ from: from.slug, to: to.slug, linkType: 'works_at', sourceId: 'default' });
      const staleAfterRemoval = await engine.staleLinkRelationshipKeys(10);
      const status = await engine.listPageStatusByRef([
        { source_id: 'default', slug: from.slug }, { source_id: 'default', slug: to.slug }, { source_id: 'default', slug: 'missing' },
      ], { excludePrivate: true });

      expect(keyView(touched)).toEqual(keyView([relation]));
      expect(keyView(staleBefore)).toEqual(keyView([relation]));
      expect(counts?.byStatus).toEqual([{ status: 'live', n: 1 }]);
      expect(keyView(staleAfterState)).toEqual([]);
      expect(keyView(removed)).toEqual(keyView([relation]));
      // Deleting every transition leaves no manual producer, so there is no stale key to derive.
      expect(keyView(staleAfterRemoval)).toEqual([]);
      expect(status).toEqual([
        { source_id: 'default', slug: 'links/from', status: 'active' },
        { source_id: 'default', slug: 'links/to', status: 'review' },
      ]);
      return { touched: keyView(touched), staleBefore: keyView(staleBefore), counts, staleAfterState: keyView(staleAfterState),
        removed: keyView(removed), staleAfterRemoval: keyView(staleAfterRemoval), status };
    },
  );

  test('probePageTypes exposes only plan-dependent multi-type ordering on the SQL arms', async () => {
    const sqlAvailable: string[][] = [];
    expect(arms().length).toBeGreaterThan(0);
    for (const arm of arms()) {
      await resetArm(arm);
      await arm.engine.putPage('links/probe-zebra', note('Zebra', { type: 'zebra' }));
      await arm.engine.putPage('links/probe-alpha', note('Alpha', { type: 'alpha' }));
      const probe = await arm.engine.probePageTypes([['missing']], { sourceId: 'default', excludePrivate: true });
      expect(probe.present).toEqual([false]);
      expect(probe.available).toEqual(expect.arrayContaining(['alpha', 'zebra']));
      if (arm.backend !== 'rust') sqlAvailable.push(probe.available!);
    }
    expect(sqlAvailable).toHaveLength(arms().filter(arm => arm.backend !== 'rust').length);
  });

  parityTest(
    'page probes and sizes observe live populated pages while private and deleted rows stay outside their declared read controls',
    { methods: ['probePageTypes', 'readLongPageSizes', 'readPageReferenceDate', 'listPageStatusByRef', 'listAttendedOriginSlugs'] },
    async engine => {
      const open = await engine.putPage('links/open', note('Open', { compiled_truth: 'open', timeline: 'event', frontmatter: { status: 'open' } }));
      const secret = await engine.putPage('links/secret', note('Secret', { compiled_truth: 'secret', frontmatter: { visibility: 'private', status: 'secret' } }));
      const deleted = await engine.putPage('links/deleted', note('Deleted', { type: 'person' }));
      await engine.putPage('links/attended', note('Attended'));
      await temporalLink(engine, 'links/attended', 'links/attended', 'attended');
      await engine.softDeletePage('links/deleted');

      const worldScope = { sourceId: 'default', excludePrivate: true };
      const worldTypes = await engine.probePageTypes([['note'], ['person'], []], worldScope);
      // The long-page preflight intentionally sees only sealed text projections. Install normal typed chunks, which
      // seals each populated page across every engine without bypassing the projection producer.
      await installChunks(engine, open.slug, [chunk(0, 'open')]);
      await installChunks(engine, secret.slug, [chunk(0, 'secret')]);
      const worldSizes = await engine.readLongPageSizes([open.id, secret.id, deleted.id], worldScope, { includeTimeline: true });
      const allSizes = await engine.readLongPageSizes([open.id, secret.id, deleted.id], { sourceId: 'default' }, { includeTimeline: false });
      const openDate = await engine.readPageReferenceDate('default', open.slug);
      const missingDate = await engine.readPageReferenceDate('default', 'missing');
      const worldStatuses = await engine.listPageStatusByRef([
        { source_id: 'default', slug: open.slug }, { source_id: 'default', slug: secret.slug }, { source_id: 'default', slug: deleted.slug },
      ], { excludePrivate: true });
      const grantedStatuses = await withCallerAccess({ privateReadableSources: ['default'], hidePrivate: true }, () =>
        engine.listPageStatusByRef([{ source_id: 'default', slug: secret.slug }], { excludePrivate: true }));
      const attended = await engine.listAttendedOriginSlugs('default', ['links/attended', 'links/open']);

      expect(worldTypes).toEqual({ present: [true, false, false], available: ['note'] });
      expect(worldSizes).toEqual([{ id: open.id, chars: 30, bytes: 30 }]);
      expect(allSizes).toEqual([{ id: open.id, chars: 4, bytes: 9 }, { id: secret.id, chars: 6, bytes: 6 }]);
      expect(openDate).toBe('2026-01-02T03:04:05.000000Z');
      expect(missingDate).toBeNull();
      expect(worldStatuses).toEqual([{ source_id: 'default', slug: open.slug, status: 'open' }]);
      expect(grantedStatuses).toEqual([{ source_id: 'default', slug: secret.slug, status: 'secret' }]);
      expect(attended).toEqual(['links/attended']);
      return { worldTypes, worldSizes: worldSizes.map(({ chars, bytes }) => ({ chars, bytes })),
        allSizes: allSizes.map(({ chars, bytes }) => ({ chars, bytes })), openDate, missingDate, worldStatuses, grantedStatuses, attended };
    },
  );

  parityTest(
    'twin relationship moves preserve live typed evidence on the survivor and report the moved relationship state',
    { methods: ['moveTwinRelationships', 'linkRelationshipKeysForPages'] },
    async engine => {
      const twin = await engine.putPage('links/twin', note('Twin'));
      const survivor = await engine.putPage('links/survivor', note('Survivor'));
      const target = await engine.putPage('links/target', note('Target'));
      await temporalLink(engine, twin.slug, target.slug);
      expect(await engine.writeManualLinkTransitions({ from: twin.slug, to: target.slug, linkType: 'works_at', sourceId: 'default' }, [
        { kind: 'start', occurred_on: '2026-01-01' },
      ])).toMatchObject({ inserted: 1 });
      const moved = await engine.moveTwinRelationships({ twinId: twin.id, survivorId: survivor.id });
      const survivorKeys = await engine.linkRelationshipKeysForPages([survivor.id]);
      const expected = key(survivor.id, target.id, 'works_at');
      expect(keyView(moved.before)).toEqual(keyView([key(twin.id, target.id, 'works_at'), key(twin.id, target.id, 'works_at')]));
      expect(keyView(moved.after)).toEqual(keyView([expected, expected]));
      expect(moved.linksMoved).toHaveLength(1);
      expect(moved.transitionsMoved).toBe(1);
      expect(moved.deduplicated).toBe(0);
      expect(keyView(survivorKeys)).toEqual(keyView([expected]));
      return { before: moved.before.length, after: moved.after.length, linksMoved: moved.linksMoved.length,
        transitionsMoved: moved.transitionsMoved, deduplicated: moved.deduplicated, survivorKeys: survivorKeys.length };
    },
  );

  parityTest(
    'page-status references sort bytewise across en_US-sensitive slugs while preserving duplicate references',
    { methods: ['listPageStatusByRef'] },
    async engine => {
      // Insert in reverse C order. The public page API folds uppercase slugs, so use distinct '-' and '_'
      // slugs to distinguish C byte order from en_US.utf8's linguistic order without collapsing page identities.
      const slugs = ['links/status-_', 'links/status-a', 'links/status-a-b', 'links/status-a0', 'links/status-a_b', 'links/status-z', 'links/status-z_a'];
      for (const slug of [...slugs].reverse()) {
        await engine.putPage(slug, note(slug, { frontmatter: { status: slug } }));
      }
      const status = await engine.listPageStatusByRef([
        ...[...slugs].reverse().map(slug => ({ source_id: 'default', slug })),
        { source_id: 'default', slug: 'links/status-a' },
      ], { excludePrivate: true });
      expect(status).toEqual([
        { source_id: 'default', slug: 'links/status-_', status: 'links/status-_' },
        { source_id: 'default', slug: 'links/status-a', status: 'links/status-a' },
        { source_id: 'default', slug: 'links/status-a', status: 'links/status-a' },
        { source_id: 'default', slug: 'links/status-a-b', status: 'links/status-a-b' },
        { source_id: 'default', slug: 'links/status-a0', status: 'links/status-a0' },
        { source_id: 'default', slug: 'links/status-a_b', status: 'links/status-a_b' },
        { source_id: 'default', slug: 'links/status-z', status: 'links/status-z' },
        { source_id: 'default', slug: 'links/status-z_a', status: 'links/status-z_a' },
      ]);
      return status;
    },
  );

  parityTest(
    'long-page sizes accept the int4 lower bound and return each qualifying page by ascending id',
    { methods: ['readLongPageSizes'] },
    async engine => {
      const first = await engine.putPage('links/size-first', note('First', { compiled_truth: 'one' }));
      const second = await engine.putPage('links/size-second', note('Second', { compiled_truth: 'two' }));
      await installChunks(engine, first.slug, [chunk(0, 'one')]);
      await installChunks(engine, second.slug, [chunk(0, 'two')]);
      const scope = { sourceId: 'default', excludePrivate: true };
      const lowerBound = await engine.readLongPageSizes([-(2 ** 31)], scope, { includeTimeline: false });
      const sizes = await engine.readLongPageSizes([second.id, first.id, second.id], scope, { includeTimeline: false });
      expect(lowerBound).toEqual([]);
      expect(sizes.map(row => row.id)).toEqual([first.id, second.id]);
      return { lowerBound, ascending: sizes.every((row, index) => index === 0 || sizes[index - 1]!.id < row.id) };
    },
  );

  parityTest(
    'an equal twin and survivor rewrites external relationships as SQL does',
    { methods: ['moveTwinRelationships', 'linkRelationshipKeysForPages'] },
    async engine => {
      const pageA = await engine.putPage('links/equal-twin-a', note('Equal twin A'));
      const pageB = await engine.putPage('links/equal-twin-b', note('Equal twin B'));
      await temporalLink(engine, pageA.slug, pageB.slug);
      expect(await engine.writeManualLinkTransitions({ from: pageA.slug, to: pageB.slug, linkType: 'works_at', sourceId: 'default' }, [
        { kind: 'start', occurred_on: '2026-01-01' },
      ])).toMatchObject({ inserted: 1 });
      const moved = await engine.moveTwinRelationships({ twinId: pageA.id, survivorId: pageA.id });
      const expected = key(pageA.id, pageB.id, 'works_at');
      expect(keyView(moved.before)).toEqual(keyView([expected, expected]));
      expect(keyView(moved.after)).toEqual(keyView([expected, expected]));
      expect(moved.linksMoved).toHaveLength(1);
      expect(moved.transitionsMoved).toBe(1);
      expect(moved.deduplicated).toBe(0);
      expect(keyView(await engine.linkRelationshipKeysForPages([pageA.id]))).toEqual(keyView([expected]));
      return { before: moved.before.length, after: moved.after.length, linksMoved: moved.linksMoved.length,
        transitionsMoved: moved.transitionsMoved, deduplicated: moved.deduplicated };
    },
  );
});

/** The store lacks the global owner-only mark's derived-page metadata, so it must refuse instead of leaking a probe, size or status. */
for (const backend of testBackends()) describe(`Part 6a lineage closure [${backend}]`, () => {
  type Seed = { dir: string; primary: BrainEngine; rust?: BrainEngine; close: () => Promise<void>; id: number };
  const seeds = new Map<string, Seed>();
  const slug = 'links/derived-diagnostic';
  const reads: Array<[string, (engine: BrainEngine, id: number) => Promise<unknown>, unknown]> = [
    ['probePageTypes', engine => engine.probePageTypes([['note']], { sourceId: 'default', excludePrivate: true }), { present: [false], available: [] }],
    ['readLongPageSizes', (engine, id) => engine.readLongPageSizes([id], { sourceId: 'default', excludePrivate: true }, { includeTimeline: false }), []],
    ['listPageStatusByRef', engine => engine.listPageStatusByRef([{ source_id: 'default', slug }], { excludePrivate: true }), []],
  ];

  beforeAll(async () => {
    for (const mark of ['unguarded', 'row_security']) {
      const dir = mkdtempSync('/var/tmp/part6-lineage-');
      let primary: BrainEngine;
      let close: () => Promise<void>;
      if (backend === 'postgres') {
        const opened = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        primary = opened.engine;
        close = opened.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        primary = pglite;
        close = () => pglite.disconnect();
      }
      const page = await primary.putPage(slug, note('Derived diagnostic', { compiled_truth: 'derived diagnostic body', frontmatter: { status: 'secret' } }));
      await installChunks(primary, slug, [chunk(0, 'derived diagnostic body')]);
      await withEngineScope(primary, async () => {
        expect(await reads[0]![1](primary, page.id)).toEqual({ present: [true], available: null });
        expect(await reads[1]![1](primary, page.id)).toEqual([{ id: page.id, chars: 23, bytes: 23 }]);
        expect(await reads[2]![1](primary, page.id)).toEqual([{ source_id: 'default', slug, status: 'secret' }]);
      });
      // The global closure hides a row only when it has derived lineage. The seed deliberately omits this metadata, so
      // the Rust adapter must inspect the copied global mark and refuse before its otherwise-unaware native readers run.
      await primary.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
        VALUES ('pages', $1, 'pages', '99999', 'default')`, [String(page.id)]);
      await primary.executeRaw(`INSERT INTO owner_only_marks (row_table, row_id) VALUES ('*', $1)`, [mark]);
      await primary.executeRaw('SELECT gbrain_owner_only_hold()');
      let rust: BrainEngine | undefined;
      if (rustArmRequested()) {
        const addon = await loadRustArmAddon();
        const { storePath } = await seedInto(primary, addon, dir, backend);
        rust = openRustEngine({ addon, databasePath: storePath });
        await rust.connect({ engine: 'pglite', database_path: storePath } as never);
        markComparisonOnlyEngine(rust);
      }
      seeds.set(mark, { dir, primary, rust, close, id: page.id });
    }
  }, 180_000);

  afterAll(async () => {
    for (const seed of seeds.values()) {
      await seed.rust?.disconnect();
      await seed.close();
      rmSync(seed.dir, { recursive: true, force: true });
    }
  });

  for (const mark of ['unguarded', 'row_security']) {
    for (const [member, read, hidden] of reads) test(`${member} hides the marked SQL row and Rust refuses (${mark})`, async () => {
      const seed = seeds.get(mark)!;
      await withEngineScope(seed.primary, async () => {
        expect(await read(seed.primary, seed.id)).toEqual(hidden);
        if (seed.rust) {
          const error = await read(seed.rust, seed.id).then(() => null, (caught: unknown) => caught);
          expect(error).toMatchObject({ code: 'engine_capability_missing' });
          expect(namedRefusalOf(error)).toBe('owner_only_closed');
          expect((error as { detail: string }).detail).toContain(`member=${member} (`);
        }
      });
    });
  }
});
