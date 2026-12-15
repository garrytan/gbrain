/**
 * Callers that ran raw SQL (`engine.executeRaw`) now read through typed BrainEngine members, so a Rust brain answers them.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each caller below returns the same answer on PGLite, Postgres and the Rust engine: the doctor checks
 *    `edge_validity`, `default_source_local_path` and the four member-access checks, graduation's foreign-key read,
 *    the evidence long-page size preflight, `gbrain sources default` / `tracked-branch` (their source read),
 *    `gbrain sources list` (the source list and each source's live page count), the source lookup of
 *    src/core/sources-load.ts, the duplicate-account check of `gbrain sources add --kind google`, and graduation's
 *    schema-version read. Graduation's relation-set check refuses on Rust by name (the store keeps keyspaces, not SQL
 *    relations), never through a raw-SQL stop.
 *  - Regression: a caller that goes back to `executeRaw` refuses on Rust (`engine_capability_missing`, capability
 *    raw_sql) where PGLite answers; the duplicate-account check swallowed that refusal, so a Rust brain never warned.
 *    The last test pins the Rust arm at "compared, refused none" for every case but graduation's foreign keys and
 *    relation set, whose refusals name their own step, not `executeRaw`.
 *  - Why existing coverage misses it: the part 6 proofs call each member directly; no test ran the caller on Rust.
 *  - Seam: none. Fixtures use typed producers (and the harness fixtures for sources); no case reaches `executeRaw`.
 *  - Out of the comparison, by design: timestamps (`at` of a narrowing) are the engine's own text on each arm.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { LinkBatchInput } from '../../src/core/engine.ts';
import type { RelationshipStateRow } from '../../src/core/link-relationships.ts';
import type { SearchResult } from '../../src/core/types.ts';
import type { DoctorContext } from '../../src/commands/doctor/context.ts';
import { edgeValidityStats } from '../../src/commands/doctor/checks/edge-validity.ts';
import { defaultSourceLocalPathCheck } from '../../src/commands/doctor/checks/default-source-path.ts';
import { memberAccessEntry } from '../../src/commands/doctor/checks/member-access.ts';
import { GRADUATION_INVENTORY, assertRelationSet, expectedRelations, foreignKeys } from '../../src/core/persistence/graduation-inventory.ts';
import { LATEST_VERSION } from '../../src/core/migrate.ts';
import { fetchSource as loadSource, loadAllSources } from '../../src/core/sources-load.ts';
import { DEFAULT_LONG_PAGE_MIN_CHARS, selectLongPages, type EvidencePlan } from '../../src/core/search/evidence-delivery.ts';
import { ACCESS_RESTRICTIONS_KEY } from '../../src/core/search/private-visibility.ts';
import { findDuplicateGoogleSource, runSources } from '../../src/commands/sources.ts';
import { createSource, parityArms, rustArmTally, setPageOrigin } from './harness.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, arms } = parityArms(testBackends());

const note = (title: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '', ...extra });

// One checkout directory for every arm and case: the doctor message names it, so it must read the same on each arm.
const REPO = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-callers-typed-')));

async function temporalLink(engine: BrainEngine, from: string, to: string, linkType: string): Promise<void> {
  const rows: LinkBatchInput[] = [{ from_slug: from, to_slug: to, link_type: linkType, context: 'caller proof', link_source: 'markdown',
    origin_slug: from, origin_field: 'body', from_source_id: 'default', to_source_id: 'default', origin_source_id: 'default' }];
  expect(await engine.addLinksBatch(rows)).toBe(1);
}

const relationshipState = (from: number, to: number, type: string, status: string, validRanges: string, lastEnd: string | null, undatedPresent: number): RelationshipStateRow[] =>
  (['all', 'world'] as const).map(scope => ({
    from_page_id: from, to_page_id: to, link_type: type, scope, source_id: 'default', semantics: 'state', valid_ranges: validRanges, status_now: status,
    first_start: '2026-01-01', last_start: '2026-01-01', last_end: lastEnd, undated_present: undatedPresent, undated_past: 0, disputed: false,
    recorded_at: '2026-01-01T00:00:00.000Z', retired_at: null, evidence_hash: `${scope === 'all' ? 'a' : 'b'}`.repeat(64),
  }));

/** `gbrain sources <args>` on `engine`: its stdout and stderr lines in order, and `exit <code>` when it exits. */
async function sources(engine: BrainEngine, args: string[]): Promise<string[]> {
  const out: string[] = [];
  const { log, error, exit } = { log: console.log, error: console.error, exit: process.exit };
  console.log = (...parts: unknown[]) => { out.push(parts.join(' ')); };
  console.error = (...parts: unknown[]) => { out.push(`stderr: ${parts.join(' ')}`); };
  process.exit = ((code?: number) => { throw new Error(`exit ${code}`); }) as never;
  try {
    await runSources(engine, args);
  } catch (e) {
    if (!/^exit \d+$/.test((e as Error).message)) throw e;
    out.push((e as Error).message);
  } finally {
    console.log = log; console.error = error; process.exit = exit;
  }
  return out;
}

describe('doctor and command callers read through typed members', () => {
  parityTest(
    'edge_validity reports relationship counts by status, the page that still states an ended relationship, and the lag, scoped and unscoped',
    { methods: ['edgeValidityCounts', 'addLinksBatch', 'writeLinkRelationshipState'] },
    async (engine) => {
      const a = await engine.putPage('people/alice', note('Alice'));
      const acme = await engine.putPage('companies/acme', note('Acme'));
      const beta = await engine.putPage('companies/beta', note('Beta'));
      await temporalLink(engine, 'people/alice', 'companies/acme', 'works_at');
      await temporalLink(engine, 'people/alice', 'companies/beta', 'advises');
      const states = [
        ...relationshipState(a.id, acme.id, 'works_at', 'ended', '{[2026-01-01,2026-02-01)}', '2026-02-01', 1),
        ...relationshipState(a.id, beta.id, 'advises', 'live', '{[2026-01-01,)}', null, 0),
      ];
      expect(await engine.writeLinkRelationshipState({ upserts: states, removals: [], changed: states.length })).toBe(4);
      const all = await edgeValidityStats(engine);
      const scoped = await edgeValidityStats(engine, ['default']);
      const elsewhere = await edgeValidityStats(engine, ['nowhere']);
      expect(all?.relationships).toEqual({ ended: 1, live: 1 });
      expect(all?.stale_assertions).toEqual([{ slug: 'people/alice', target: 'companies/acme', link_type: 'works_at', ended: '2026-02-01' }]);
      expect(elsewhere?.relationships).toEqual({});
      return { all, scoped, elsewhere };
    },
  );

  parityTest(
    'default_source_local_path counts the default source\'s pages and the pages whose file path another live source also holds',
    { methods: ['countDefaultSourceFiles', 'countSharedSourcePaths', 'readDoctorSources', 'putPage'] },
    async (engine, backend) => {
      const empty = await defaultSourceLocalPathCheck(engine);
      await engine.putPage('notes/shared-a', note('Shared A'));
      await engine.putPage('notes/shared-b', note('Shared B'));
      await engine.putPage('notes/mine', note('Mine'));
      await engine.putPage('notes/database-only', note('Database only'));
      for (const slug of ['shared-a', 'shared-b', 'mine']) await setPageOrigin(engine, backend, `notes/${slug}`, { sourceId: 'default', sourcePath: `notes/${slug}.md` });
      await engine.setConfig('sync.repo_path', REPO);
      const fallback = await defaultSourceLocalPathCheck(engine);

      await createSource(engine, backend, 'sibling', {}, REPO);
      await engine.putPage('notes/shared-a', note('Shared A copy'), { sourceId: 'sibling' });
      await engine.putPage('notes/shared-b', note('Shared B copy'), { sourceId: 'sibling' });
      await engine.putPage('notes/deleted-copy', note('Deleted copy'), { sourceId: 'sibling' });
      await setPageOrigin(engine, backend, 'notes/shared-a', { sourceId: 'sibling', sourcePath: 'notes/shared-a.md' });
      await setPageOrigin(engine, backend, 'notes/shared-b', { sourceId: 'sibling', sourcePath: 'notes/shared-b.md' });
      await setPageOrigin(engine, backend, 'notes/deleted-copy', { sourceId: 'sibling', sourcePath: 'notes/mine.md' });
      await engine.softDeletePage('notes/deleted-copy', { sourceId: 'sibling' });
      const colliding = await defaultSourceLocalPathCheck(engine);
      expect(colliding?.message).toContain('2 default-source page(s) share a file path with a live "sibling" page');
      return { empty, fallback, colliding };
    },
  );

  parityTest(
    'the member-access doctor checks name malformed readers, unknown and removed readers, a recent narrowing, and no drift, and are not applicable without a restriction',
    { methods: ['listMalformedReaderPages', 'listUnknownReaders', 'listRecentReaderNarrowings', 'countAccessReaderDrift'] },
    async (engine) => {
      const run = async () => Object.fromEntries(((await memberAccessEntry.run({ engine } as unknown as DoctorContext)) as Array<{ name: string }>)
        .map(c => [c.name, c])) as Record<string, any>;
      const unrestricted = await run();
      expect(Object.values(unrestricted).map(c => c.readiness_state)).toEqual(Array(4).fill('not_applicable'));
      await engine.setConfig(ACCESS_RESTRICTIONS_KEY, '1');
      await engine.insertAccessMember({ id: 'live-reader', displayName: 'live-reader', email: null, kind: 'person', groups: [], bindTokenId: null });
      await engine.putPage('readers/malformed', note('Malformed', { frontmatter: { readable_by: ['not valid!'] } }));
      await engine.putPage('readers/unknown', note('Unknown', { frontmatter: { readable_by: ['missing-reader'] } }));
      await engine.putPage('readers/fine', note('Fine', { frontmatter: { readable_by: ['live-reader'] } }));
      await engine.putPage('readers/open', note('Open'));
      await engine.createVersion('readers/open');
      await engine.putPage('readers/open', note('Open', { frontmatter: { readable_by: ['live-reader'] } }));
      const checks = await run();
      expect(checks.access_readers_malformed).toMatchObject({ status: 'warn', details: { count: 1, samples: ['default:readers/malformed'] } });
      expect(checks.access_unknown_readers.details.unknown.map((u: { reader: string }) => u.reader)).toEqual(['member:missing-reader']);
      expect(checks.access_recent_narrowings).toMatchObject({ status: 'warn', details: { count: 1 } });
      expect(checks.access_page_readers_backfill).toMatchObject({ status: 'ok', details: { count: 0 } });
      // A narrowing's time is the engine's own text on each arm; the rest of the answer is compared whole.
      for (const n of checks.access_recent_narrowings.details.narrowings) n.at = '<updated_at>';
      return { unrestricted, checks };
    },
  );

  parityTest(
    'graduation reads the foreign keys through listCatalogForeignKeys: SQL brains list them, a Rust brain keeps that member\'s named refusal',
    { methods: ['listCatalogForeignKeys'] },
    async (engine) => {
      const fks = await foreignKeys(engine);
      // PGLite and Postgres keep slightly different constraint sets (graduation's inventory is per engine); compare two shared parents.
      const shared = fks.filter(fk => fk.child === 'content_chunks' || fk.child === 'page_versions');
      expect(shared.map(fk => `${fk.child}.${fk.childColumns.join(',')}>${fk.parent}.${fk.parentColumns.join(',')}`)).toEqual(['content_chunks.page_id>pages.id', 'page_versions.page_id>pages.id']);
      return shared;
    },
  );

  parityTest(
    'the long-page preflight reads page sizes through readLongPageSizes, for the default, low-detail and private-excluding scopes',
    { methods: ['readLongPageSizes', 'sealChunks'] },
    async (engine) => {
      const longText = `Long section. ${'The renewal terms are listed here. '.repeat(40)}`;
      const slugs = ['notes/long-page', 'notes/short-page', 'notes/private-long'];
      const pages = [
        await engine.putPage(slugs[0]!, note('Long', { compiled_truth: longText, timeline: '- 2026-01-01 Renewal signed' })),
        await engine.putPage(slugs[1]!, note('Short', { compiled_truth: 'Short body.' })),
        await engine.putPage(slugs[2]!, note('Private long', { compiled_truth: longText, frontmatter: { visibility: 'private' } })),
      ];
      await installChunks(engine, slugs[0]!, [chunk(0, longText)]);
      await installChunks(engine, slugs[1]!, [chunk(0, 'Short body.')]);
      await installChunks(engine, slugs[2]!, [chunk(0, longText)]);
      const plan = { requestedUnit: 'auto', unit: 'auto', window: 1, budgetTokens: 24000, explicitUnit: false, budgetExplicit: false, packing: 'cap_only',
        longPage: { unit: 'section', minChars: 500 } } as EvidencePlan;
      expect(DEFAULT_LONG_PAGE_MIN_CHARS).toBeGreaterThan(500);
      const hits = pages.map((p, i): SearchResult => ({ slug: slugs[i]!, page_id: p.id, title: p.title, type: 'note', chunk_text: 'x', chunk_source: 'compiled_truth',
        chunk_id: p.id * 10, chunk_index: 0, score: 1, stale: false }));
      const shape = (sel: Awaited<ReturnType<typeof selectLongPages>>) => ({
        planned: sel.plan !== null,
        pages: [...(sel.longPages?.pages ?? [])].map(id => pages.findIndex(p => p.id === id)).sort(),
        kept: [...(sel.longPages?.kept ?? [])].map(([id, why]) => [pages.findIndex(p => p.id === id), why]),
        fallbacks: sel.longPages?.fallbacks ?? null,
      });
      const open = shape(await selectLongPages(engine, plan, hits, {}));
      const low = shape(await selectLongPages(engine, plan, hits, { detail: 'low' }));
      const world = shape(await selectLongPages(engine, plan, hits, { excludePrivate: true }));
      expect(open).toEqual({ planned: true, pages: [0, 2], kept: [], fallbacks: [] });
      expect(world.pages).toEqual([0]);
      return { open, low, world };
    },
  );

  parityTest(
    '`sources default` and `sources tracked-branch` read the source row, answer for a missing source, and keep the same output',
    { methods: ['getSource', 'setConfig'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'docs', { federated: true, tracked_branch: 'trunk' }, REPO);
      const say = (...args: string[]) => sources(engine, args);
      const tracked = await say('tracked-branch', 'docs');
      const chosen = await say('default', 'docs');
      const missing = await say('default', 'nowhere');
      expect(tracked).toEqual(['Source "docs" tracked_branch: trunk']);
      expect(chosen).toEqual(['Default source set to "docs".']);
      expect(missing).toEqual(['stderr: Source "nowhere" not found.', 'exit 4']);
      expect(await engine.getConfig('sources.default')).toBe('docs');
      // PGLite and Postgres answer the command with master's SQL; the member is the Rust engine's read, asserted on every engine.
      const row = await engine.getSource('docs');
      const absent = await engine.getSource('nowhere');
      expect({ id: row?.id, local_path: row?.local_path, absent }).toEqual({ id: 'docs', local_path: REPO, absent: null });
      return { tracked, chosen, missing, row: { id: row?.id, local_path: row?.local_path }, absent };
    },
  );
  parityTest(
    '`sources list` lists every source with its live page count, and the source lookup answers a known and a missing id',
    { methods: ['listSourceRecords', 'countSourcePages'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'docs', { federated: true }, REPO);
      for (const name of ['one', 'two', 'gone']) await engine.putPage(`notes/${name}`, note(name), { sourceId: 'docs' });
      await engine.softDeletePage('notes/gone', { sourceId: 'docs' });
      await engine.putPage('notes/home', note('home'));
      const json = JSON.parse((await sources(engine, ['list', '--json'])).join('\n')) as { sources: { id: string; page_count: number }[] };
      const table = await sources(engine, ['list']);
      expect(json.sources.map(s => [s.id, s.page_count])).toEqual([['default', 1], ['docs', 2]]);
      expect(table.filter(line => /pages/.test(line)).map(line => line.trim().replace(/\s+/g, ' '))).toEqual(['default federated 1 pages never synced', 'docs federated 2 pages never synced']);
      const all = (await loadAllSources(engine, { includeArchived: true })).map(r => r.id);
      const docs = await loadSource(engine, 'docs');
      const missing = await loadSource(engine, 'nowhere');
      expect({ all, docs: docs?.local_path, missing }).toEqual({ all: ['default', 'docs'], docs: REPO, missing: null });
      // PGLite and Postgres count with master's SQL; the member is the Rust engine's count, asserted on every engine.
      const counts = { live: await engine.countSourcePages('docs'), withDeleted: await engine.countSourcePages('docs', { includeDeleted: true }) };
      expect(counts).toEqual({ live: 2, withDeleted: 3 });
      return { json, table, all, counts, docs: { id: docs?.id, local_path: docs?.local_path, config: docs?.config }, missing };
    },
  );

  parityTest(
    '`sources add --kind google` finds the active source that already syncs the account for an overlapping slice, and no other',
    { methods: ['listAllSources'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'mail', { kind: 'google', g_account: 'alice@example.com', g_services: 'gmail,calendar' });
      await createSource(engine, backend, 'team-cal', { kind: 'google', g_account: 'alice@example.com', g_services: 'calendar', g_calendar_id: 'team@example.com' });
      await createSource(engine, backend, 'other', { kind: 'google', g_account: 'bob@example.com' });
      const found = {
        gmail: await findDuplicateGoogleSource(engine, 'alice@example.com', ['gmail'], 'primary'),
        primaryCalendar: await findDuplicateGoogleSource(engine, 'alice@example.com', ['calendar', 'contacts'], 'primary'),
        teamCalendar: await findDuplicateGoogleSource(engine, 'alice@example.com', ['calendar'], 'team@example.com'),
        contactsOnly: await findDuplicateGoogleSource(engine, 'alice@example.com', ['contacts'], 'primary'),
        bobAll: await findDuplicateGoogleSource(engine, 'bob@example.com', ['gmail', 'calendar', 'contacts'], 'primary'),
        nobody: await findDuplicateGoogleSource(engine, 'carol@example.com', ['gmail'], 'primary'),
      };
      expect(found).toEqual({
        gmail: { id: 'mail', overlap: 'gmail' }, primaryCalendar: { id: 'mail', overlap: 'calendar' }, teamCalendar: { id: 'team-cal', overlap: 'calendar' },
        contactsOnly: null, bobAll: { id: 'other', overlap: 'gmail, calendar, contacts' }, nobody: null,
      });
      // PGLite and Postgres scan with master's SQL; the member is the Rust engine's read, asserted on every engine.
      const listed = (await engine.listAllSources()).map(s => s.id).filter(id => id !== 'default').sort();
      expect(listed).toEqual(['mail', 'other', 'team-cal']);
      return { found, listed };
    },
  );

  parityTest(
    'graduation checks the relation set against its inventory on a SQL brain; a store of keyspaces refuses the check by name',
    { methods: ['listCatalogRelations'], requires: 'raw_sql' },
    async (engine, backend) => {
      const kind = backend === 'postgres' ? 'postgres' : 'pglite';
      const checked = await assertRelationSet(engine, kind).then(() => null, (e: unknown) => e);
      if (checked !== null) {
        // A store of keyspaces answers its keyspace list, and the check refuses instead of comparing an empty set.
        const catalog = await engine.listCatalogRelations();
        expect(catalog.store).toBe('keyspaces');
        if (catalog.store === 'keyspaces') expect(catalog.keyspaces.length).toBeGreaterThan(40);
        throw checked;
      }
      const catalog = await engine.listCatalogRelations();
      if (catalog.store !== 'sql') throw new Error(`expected SQL relations, got ${catalog.store}`);
      expect(catalog.relations.map(r => r.relation)).toContain('pages');
      const short = { version: GRADUATION_INVENTORY.version, entries: [] };
      const mismatch = await assertRelationSet(engine, kind, short).then(() => null, (e: unknown) => e as { code?: string; message?: string });
      expect(mismatch?.code).toBe('graduation_unclassified_table');
      expect(expectedRelations(kind)).toContain('pages');
      return { matches: true, mismatch: mismatch?.code, unclassifiedPages: /unclassified: .*\bpages\b/.test(mismatch?.message ?? '') };
    },
  );

  parityTest(
    'graduation reads the schema version the brain records: the latest migration',
    { methods: ['readCatalogSchemaVersion'] },
    async (engine, backend) => {
      // The arm reset clears the SQL arms' config rows; record the version initSchema writes, as a migrated brain holds it.
      if (backend !== 'rust') await engine.setConfig('version', String(LATEST_VERSION));
      const version = await engine.readCatalogSchemaVersion();
      expect(version).toBe(LATEST_VERSION);
      return version;
    },
  );
});

describe('the two members the callers needed', () => {
  parityTest(
    'countSharedSourcePaths counts the first source\'s live file-backed pages whose path the other source holds, in one direction, and no deleted or path-less page',
    { methods: ['countSharedSourcePaths'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'sibling', {}, REPO);
      const both = ['one', 'two', 'three'];
      for (const name of both) {
        await engine.putPage(`notes/${name}`, note(name));
        await setPageOrigin(engine, backend, `notes/${name}`, { sourceId: 'default', sourcePath: `notes/${name}.md` });
      }
      await engine.putPage('notes/default-only', note('default only'));
      await setPageOrigin(engine, backend, 'notes/default-only', { sourceId: 'default', sourcePath: 'notes/default-only.md' });
      await engine.putPage('notes/no-path', note('no path'));
      for (const name of ['one', 'two']) {
        await engine.putPage(`notes/${name}`, note(`${name} copy`), { sourceId: 'sibling' });
        await setPageOrigin(engine, backend, `notes/${name}`, { sourceId: 'sibling', sourcePath: `notes/${name}.md` });
      }
      await engine.putPage('notes/three-gone', note('three gone'), { sourceId: 'sibling' });
      await setPageOrigin(engine, backend, 'notes/three-gone', { sourceId: 'sibling', sourcePath: 'notes/three.md' });
      await engine.softDeletePage('notes/three-gone', { sourceId: 'sibling' });
      const counts = {
        defaultToSibling: await engine.countSharedSourcePaths('default', 'sibling'),
        siblingToDefault: await engine.countSharedSourcePaths('sibling', 'default'),
        toNowhere: await engine.countSharedSourcePaths('default', 'nowhere'),
        self: await engine.countSharedSourcePaths('default', 'default'),
      };
      expect(counts).toEqual({ defaultToSibling: 2, siblingToDefault: 2, toNowhere: 0, self: 4 });
      return counts;
    },
  );

  parityTest(
    'countAccessReaderDrift is zero for pages written through the engine, with or without readers, and for a deleted page',
    { methods: ['countAccessReaderDrift'] },
    async (engine) => {
      const before = await engine.countAccessReaderDrift();
      await engine.putPage('readers/named', note('Named', { frontmatter: { readable_by: ['alice-example'] } }));
      await engine.putPage('readers/malformed', note('Malformed', { frontmatter: { readable_by: [] } }));
      await engine.putPage('readers/open', note('Open'));
      await engine.putPage('readers/gone', note('Gone', { frontmatter: { readable_by: ['bob-example'] } }));
      await engine.softDeletePage('readers/gone');
      const after = await engine.countAccessReaderDrift();
      expect({ before, after }).toEqual({ before: 0, after: 0 });
      return { before, after };
    },
  );
});

// Every case compares on the Rust arm, except graduation's foreign keys and relation set: the foreign-key member keeps its
// named refusal until its owner date, and the relation-set check refuses by name on a store of keyspaces. Neither case
// ends on a raw-SQL stop of executeRaw.
test('the Rust arm compares every caller case and refuses only the foreign-key member', async () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/doctor-callers-typed.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 10, refused: 2, diverged: 0 });
  const rust = arms().find(arm => arm.backend === 'rust')!;
  const refusal = await foreignKeys(rust.engine).then(() => null, (e: unknown) => e as { code?: string; detail?: string });
  expect(refusal).toMatchObject({ code: 'engine_capability_missing' });
  expect(JSON.stringify(refusal)).toContain('member=listCatalogForeignKeys');
  expect(JSON.stringify(refusal)).not.toContain('member=executeRaw');
  // The relation-set check refuses after the store answered its keyspace list, naming the step, not a raw-SQL stop.
  const relations = await assertRelationSet(rust.engine, 'pglite').then(() => null, (e: unknown) => e as { code?: string; detail?: string });
  expect(relations).toMatchObject({ code: 'engine_capability_missing' });
  expect(JSON.stringify(relations)).toContain('member=listRelations');
  expect(JSON.stringify(relations)).not.toContain('member=executeRaw');
});
