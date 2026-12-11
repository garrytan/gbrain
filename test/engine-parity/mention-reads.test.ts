/**
 * BrainEngine parity: the reads `gbrain extract mentions --explain` and the by-mention rebuild make through typed
 * members (engine-sql/mention-reads.ts): readExplainPage, readExplainScanPage, countMentionLinksTo, readPageNameText,
 * listFrontmatterAliasNorms, listRejectedDeclarationPages and readPageRevisionForShare, called directly.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1) each
 *    member answers the same rows for live, soft-deleted, missing and other-source pages: the page's own text, whether
 *    it is due for the mention pass at an extractor version, the plain mention links it holds to a set of targets, its
 *    frontmatter alias rows and the pages whose title or body match a declaration pattern.
 *  - Regression: an engine that reads a soft-deleted page, another source's page, a typed (not mention) link, a
 *    stale mention state as current or a LIKE wildcard as a literal changes what `extract mentions --explain` tells
 *    the user about why a name does or does not link, and lets the by-mention rebuild publish over a page that moved.
 *  - Why existing coverage misses it: these statements ran through `executeRaw`, which the parity cases cannot call.
 *  - Seam: pages, links and sources are seeded through typed members; page_mention_state has no typed writer on
 *    master, so the SQL arms insert the row (harness-only SQL, as createSource does) and the Rust arm writes it
 *    through the store's own upsertPageMentionState. Page ids and revisions differ per arm and are compared by
 *    relation (the id is the page's, a revision changes after an edit), never by value.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { MENTION_EXTRACTOR_VERSION } from '../../src/core/mentions/versions.ts';
import { createSource, parityArms, rustArmTally, sorted, type ParityBackend } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

type PageInput = Parameters<BrainEngine['putPage']>[1];
const page = (type: string, title: string, body: string, frontmatter: Record<string, unknown> = {}, timeline = ''): PageInput =>
  ({ type, title, compiled_truth: body, timeline, frontmatter }) as PageInput;

const STALE_REVISION = '00000000-0000-4000-8000-000000000001';

/** Records `pageId` as scanned for mentions at `revision` and `version` (no typed writer on master: see the Seam note). */
async function stampMentionState(engine: BrainEngine, backend: ParityBackend, sourceId: string, pageId: number, revision: string, version: number): Promise<void> {
  if (backend === 'rust') {
    await (engine as unknown as RustEngine).openStore('readExplainScanPage').brain.upsertPageMentionState(sourceId, [{ id: pageId, revision }], version, '1');
    return;
  }
  await engine.executeRaw(
    `INSERT INTO page_mention_state (page_id, source_id, mention_revision, mention_version, mention_generation, mentions_scanned_at)
     VALUES ($1, $2, $3::uuid, $4, 1, now())
     ON CONFLICT (page_id) DO UPDATE SET mention_revision = EXCLUDED.mention_revision, mention_version = EXCLUDED.mention_version`,
    [pageId, sourceId, revision, version]);
}

/** Records one derived (mention pass) alias row: no typed writer on master, so the SQL arms insert it and the Rust arm uses the store's own. */
async function seedDerivedAlias(engine: BrainEngine, backend: ParityBackend, sourceId: string,
  row: { slug: string; alias_norm: string; origin: string; case_sensitive: boolean; alias_text: string }): Promise<void> {
  if (backend === 'rust') {
    await (engine as unknown as RustEngine).openStore('listFrontmatterAliasNorms').brain.insertDerivedAliasRows(sourceId, [row]);
    return;
  }
  await engine.executeRaw(
    'INSERT INTO page_aliases (source_id, alias_norm, slug, origin, case_sensitive, alias_text) VALUES ($1, $2, $3, $4, $5, $6)',
    [sourceId, row.alias_norm, row.slug, row.origin, row.case_sensitive, row.alias_text]);
}

async function pageId(engine: BrainEngine, slug: string, sourceId = 'default'): Promise<number> {
  const found = await engine.getPage(slug, { sourceId });
  if (!found) throw new Error(`fixture page ${sourceId}:${slug} is missing`);
  return Number(found.id);
}

/** The scan row with its page id replaced by whether it is the page the case asked for. */
const scanView = (rows: Awaited<ReturnType<BrainEngine['readExplainScanPage']>>, expectedId: number) =>
  rows.map(r => ({ idIsPage: Number(r.id) === expectedId, slug: r.slug, title: r.title, compiled_truth: r.compiled_truth, timeline: r.timeline, mention_ignore: r.mention_ignore, due: r.due }));

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('engine parity: the explain and by-mention rebuild reads, called directly', () => {
  parityTest('the explain reads answer for a live page, a soft-deleted page, a missing page and another source\'s page',
    { methods: ['readExplainPage', 'readExplainScanPage', 'countMentionLinksTo'], timeout: 60_000 },
    async (engine, backend) => {
      await createSource(engine, backend, 'acme2', {});
      await engine.putPage('people/alice-example', page('person', 'Alice Example', 'Alice Example leads indexing.', { aliases: ['Ally'] }));
      await engine.putPage('companies/widget-co', page('company', 'Widget Co', 'Widget Co makes widgets.'));
      await engine.putPage('notes/standup', page('note', 'Standup', 'Alice Example met Widget Co.', { mention_ignore: ['Widget'] }, 'Mon: standup'));
      await engine.putPage('notes/retro', page('note', 'Retro', 'Nothing linked here.'));
      await engine.putPage('notes/gone', page('note', 'Gone', 'Soft deleted.'));
      await engine.softDeletePage('notes/gone');
      await engine.putPage('notes/standup', page('note', 'Other Standup', 'Only in acme2.'), { sourceId: 'acme2' });
      await engine.addLink('notes/standup', 'companies/widget-co', 'Widget Co', 'mentions', 'mentions');
      await engine.addLink('notes/standup', 'people/alice-example', 'Alice', 'mentions', 'mentions');
      await engine.addLink('notes/standup', 'notes/retro', 'retro', 'references', 'manual');
      await engine.addLink('notes/retro', 'companies/widget-co', 'Widget Co', 'mentions', 'manual');
      const standup = await pageId(engine, 'notes/standup');
      const retro = await pageId(engine, 'notes/retro');
      const alice = await pageId(engine, 'people/alice-example');
      const otherStandup = await pageId(engine, 'notes/standup', 'acme2');

      const explainPages = {
        live: await engine.readExplainPage('default', 'people/alice-example'),
        deleted: await engine.readExplainPage('default', 'notes/gone'),
        missing: await engine.readExplainPage('default', 'notes/nothing'),
        otherSource: await engine.readExplainPage('acme2', 'notes/standup'),
        wrongSource: await engine.readExplainPage('acme2', 'people/alice-example'),
      };

      // No state yet: every page is due. A current state at this version is not due; a stale revision or version is.
      const [revision] = await engine.readPageRevisionForShare('default', 'notes/standup');
      const noState = scanView(await engine.readExplainScanPage('default', 'notes/standup', MENTION_EXTRACTOR_VERSION), standup);
      await stampMentionState(engine, backend, 'default', standup, revision!.revision, MENTION_EXTRACTOR_VERSION);
      await stampMentionState(engine, backend, 'default', retro, STALE_REVISION, MENTION_EXTRACTOR_VERSION);
      await stampMentionState(engine, backend, 'default', alice, (await engine.readPageRevisionForShare('default', 'people/alice-example'))[0]!.revision, MENTION_EXTRACTOR_VERSION - 1);
      const scans = {
        noState,
        current: scanView(await engine.readExplainScanPage('default', 'notes/standup', MENTION_EXTRACTOR_VERSION), standup),
        otherVersion: scanView(await engine.readExplainScanPage('default', 'notes/standup', MENTION_EXTRACTOR_VERSION + 1), standup),
        staleRevision: scanView(await engine.readExplainScanPage('default', 'notes/retro', MENTION_EXTRACTOR_VERSION), retro),
        staleVersion: scanView(await engine.readExplainScanPage('default', 'people/alice-example', MENTION_EXTRACTOR_VERSION), alice),
        otherSource: scanView(await engine.readExplainScanPage('acme2', 'notes/standup', MENTION_EXTRACTOR_VERSION), otherStandup),
        deleted: await engine.readExplainScanPage('default', 'notes/gone', MENTION_EXTRACTOR_VERSION),
        missing: await engine.readExplainScanPage('default', 'notes/nothing', MENTION_EXTRACTOR_VERSION),
      };
      // The edit moves the page's revision, so the state the page held is now behind it.
      await engine.putPage('notes/standup', page('note', 'Standup', 'Alice Example met nobody.', { mention_ignore: ['Widget'] }, 'Mon: standup'));
      const afterEdit = scanView(await engine.readExplainScanPage('default', 'notes/standup', MENTION_EXTRACTOR_VERSION), standup);
      const [movedRevision] = await engine.readPageRevisionForShare('default', 'notes/standup');

      const counts = {
        both: await engine.countMentionLinksTo(standup, 'default', ['companies/widget-co', 'people/alice-example']),
        one: await engine.countMentionLinksTo(standup, 'default', ['companies/widget-co']),
        typedOnly: await engine.countMentionLinksTo(standup, 'default', ['notes/retro']),
        manualMention: await engine.countMentionLinksTo(retro, 'default', ['companies/widget-co']),
        otherSource: await engine.countMentionLinksTo(standup, 'acme2', ['companies/widget-co']),
        noTargets: await engine.countMentionLinksTo(standup, 'default', []),
        missingPage: await engine.countMentionLinksTo(987_654_321, 'default', ['companies/widget-co']),
      };

      expect(explainPages.live).toEqual([{ slug: 'people/alice-example', type: 'person', title: 'Alice Example' }]);
      expect([explainPages.deleted, explainPages.missing, explainPages.wrongSource]).toEqual([[], [], []]);
      expect(scans.noState.map(r => r.due)).toEqual([true]);
      expect(scans.current.map(r => r.due)).toEqual([false]);
      expect([scans.otherVersion, scans.staleRevision, scans.staleVersion].map(r => r.map(x => x.due))).toEqual([[true], [true], [true]]);
      expect(afterEdit.map(r => r.due)).toEqual([true]);
      expect(movedRevision!.revision).not.toBe(revision!.revision);
      expect(scans.deleted).toEqual([]);
      expect(counts.both).toEqual([{ n: 2 }]);
      expect(counts.one).toEqual([{ n: 1 }]);
      expect([counts.typedOnly, counts.manualMention, counts.otherSource, counts.noTargets, counts.missingPage]).toEqual([[{ n: 0 }], [{ n: 0 }], [{ n: 0 }], [{ n: 0 }], [{ n: 0 }]]);
      return { explainPages, scans, afterEdit, counts };
    });

  parityTest('readPageRevisionForShare reads a live page\'s revision inside a transaction and answers nothing for a deleted or missing page',
    { methods: ['readPageRevisionForShare'], timeout: 60_000 },
    async (engine, backend) => {
      await createSource(engine, backend, 'acme2', {});
      await engine.putPage('notes/a', page('note', 'A', 'A body.'));
      await engine.putPage('notes/a', page('note', 'A elsewhere', 'Other source body.'), { sourceId: 'acme2' });
      await engine.putPage('notes/gone', page('note', 'Gone', 'Soft deleted.'));
      await engine.softDeletePage('notes/gone');
      const outside = await engine.readPageRevisionForShare('default', 'notes/a');
      const inside = await engine.transaction(async tx => ({
        live: await tx.readPageRevisionForShare('default', 'notes/a'),
        otherSource: await tx.readPageRevisionForShare('acme2', 'notes/a'),
        deleted: await tx.readPageRevisionForShare('default', 'notes/gone'),
        missing: await tx.readPageRevisionForShare('default', 'notes/nothing'),
        wrongSource: await tx.readPageRevisionForShare('nowhere', 'notes/a'),
      }));
      await engine.putPage('notes/a', page('note', 'A', 'A body, edited.'));
      const edited = await engine.readPageRevisionForShare('default', 'notes/a');
      expect(outside).toHaveLength(1);
      expect(UUID_SHAPE.test(outside[0]!.revision)).toBe(true);
      expect(inside.live).toEqual(outside);
      expect(inside.otherSource[0]!.revision).not.toBe(outside[0]!.revision);
      expect([inside.deleted, inside.missing, inside.wrongSource]).toEqual([[], [], []]);
      expect(edited[0]!.revision).not.toBe(outside[0]!.revision);
      return {
        outside: outside.length, shaped: UUID_SHAPE.test(outside[0]!.revision), inTransactionSame: inside.live[0]!.revision === outside[0]!.revision,
        otherSourceDiffers: inside.otherSource[0]!.revision !== outside[0]!.revision,
        deleted: inside.deleted, missing: inside.missing, wrongSource: inside.wrongSource, editMoved: edited[0]!.revision !== outside[0]!.revision,
      };
    });

  parityTest('the name reads return a live page\'s text and frontmatter aliases, and search declarations with LIKE wildcards as literals',
    { methods: ['readPageNameText', 'listFrontmatterAliasNorms', 'listRejectedDeclarationPages', 'setPageAliases'], timeout: 60_000 },
    async (engine, backend) => {
      await createSource(engine, backend, 'acme2', {});
      await engine.putPage('people/alice-example', page('person', 'Alice Example', 'Alice Example, also known as "Ally", leads indexing.',
        { aliases: ['Ally', 'A. Example'], role: 'lead' }, 'Mon: kickoff'));
      await engine.putPage('people/bob-example', page('person', 'Bob 100% Example', 'Bob declares the code QX-7 and 100% effort.'));
      await engine.putPage('people/bob_other', page('person', 'Bob Under_Score', 'Declares the code QX_7.'));
      await engine.putPage('companies/orbit-example', page('company', 'Orbit Labs', 'Orbit declares the code QX-7 too.'));
      await engine.putPage('people/carol-example', page('person', 'Carol Example', 'Carol declares the code qx-7 in lower case.'));
      await engine.putPage('notes/qx', page('note', 'QX notes', 'A note that mentions QX-7 but is no entity page.'));
      await engine.putPage('people/gone-example', page('person', 'Gone Example', 'Declares QX-7 and was deleted.'));
      await engine.softDeletePage('people/gone-example');
      await engine.putPage('people/other-source', page('person', 'Other Source QX-7', 'Declares QX-7 in acme2.'), { sourceId: 'acme2' });
      await engine.putPage('people/alice-example', page('person', 'Alice Elsewhere', 'Alice in acme2.'), { sourceId: 'acme2' });
      // The frontmatter rows are the page's declared aliases; a derived (mention pass) row is not among them.
      await engine.setPageAliases('people/alice-example', 'default', ['ally', 'a. example']);
      await engine.setPageAliases('people/alice-example', 'acme2', ['elsewhere']);
      await seedDerivedAlias(engine, backend, 'default', { slug: 'people/alice-example', alias_norm: 'derived name', origin: 'declared', case_sensitive: false, alias_text: 'Derived Name' });
      const text = {
        live: await engine.readPageNameText('default', 'people/alice-example'),
        deleted: await engine.readPageNameText('default', 'people/gone-example'),
        missing: await engine.readPageNameText('default', 'people/nothing'),
        otherSource: await engine.readPageNameText('acme2', 'people/alice-example'),
        otherSourceLive: await engine.readPageNameText('acme2', 'people/other-source'),
      };
      const aliases = {
        live: await engine.listFrontmatterAliasNorms('default', 'people/alice-example'),
        noAliases: await engine.listFrontmatterAliasNorms('default', 'people/bob-example'),
        missing: await engine.listFrontmatterAliasNorms('default', 'people/nothing'),
        otherSource: await engine.listFrontmatterAliasNorms('acme2', 'people/alice-example'),
        gone: await engine.listFrontmatterAliasNorms('default', 'people/gone-example'),
      };
      const byTitle = <T extends { title: string | null }>(rows: T[]) => sorted(rows, r => r.title ?? '');
      const rejected = {
        code: byTitle(await engine.listRejectedDeclarationPages('default', ['person', 'company'], '%QX-7%')),
        peopleOnly: byTitle(await engine.listRejectedDeclarationPages('default', ['person'], '%QX-7%')),
        percentLiteral: byTitle(await engine.listRejectedDeclarationPages('default', ['person'], '%100\\%%')),
        underscoreLiteral: byTitle(await engine.listRejectedDeclarationPages('default', ['person'], '%QX\\_7%')),
        titleMatch: byTitle(await engine.listRejectedDeclarationPages('default', ['person', 'company'], '%orbit lab%')),
        otherSource: byTitle(await engine.listRejectedDeclarationPages('acme2', ['person'], '%QX-7%')),
        noTypes: await engine.listRejectedDeclarationPages('default', [], '%QX-7%'),
      };
      expect(text.live).toHaveLength(1);
      expect(text.live[0]).toMatchObject({ title: 'Alice Example', timeline: 'Mon: kickoff', frontmatter: { role: 'lead' } });
      expect([text.deleted, text.missing]).toEqual([[], []]);
      expect(text.otherSource.map(r => r.title)).toEqual(['Alice Elsewhere']);
      expect(text.otherSourceLive.map(r => r.title)).toEqual(['Other Source QX-7']);
      expect(aliases.live).toEqual([{ alias_norm: 'a. example' }, { alias_norm: 'ally' }]);
      expect(aliases.otherSource).toEqual([{ alias_norm: 'elsewhere' }]);
      expect([aliases.noAliases, aliases.missing, aliases.gone]).toEqual([[], [], []]);
      // ILIKE folds case, the pattern's escaped wildcards are literals, and only live pages of the named source and types match.
      expect(rejected.code.map(r => r.title)).toEqual(['Bob 100% Example', 'Carol Example', 'Orbit Labs']);
      expect(rejected.peopleOnly.map(r => r.title)).toEqual(['Bob 100% Example', 'Carol Example']);
      expect(rejected.percentLiteral.map(r => r.title)).toEqual(['Bob 100% Example']);
      expect(rejected.underscoreLiteral.map(r => r.title)).toEqual(['Bob Under_Score']);
      expect(rejected.titleMatch.map(r => r.title)).toEqual(['Orbit Labs']);
      expect(rejected.otherSource.map(r => r.title)).toEqual(['Other Source QX-7']);
      expect(rejected.noTypes).toEqual([]);
      return { text, aliases, rejected };
    });

  parityTest('the declaration search stops at 50 pages',
    { methods: ['listRejectedDeclarationPages'], timeout: 60_000 },
    async engine => {
      for (let i = 0; i < 53; i++) await engine.putPage(`people/declarer-${String(i).padStart(2, '0')}`, page('person', `Declarer ${i}`, 'Declares the code ZZ-9.'));
      const rows = await engine.listRejectedDeclarationPages('default', ['person'], '%ZZ-9%');
      expect(rows).toHaveLength(50);
      return { count: rows.length, allDeclare: rows.every(r => r.compiled_truth?.includes('ZZ-9')) };
    });
});

// The mention reads must be served by the Rust store: a typed refusal on any of them fails here and in the cases.
test('the Rust arm compares every mention read case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/mention-reads.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 4, refused: 0, diverged: 0 });
});
