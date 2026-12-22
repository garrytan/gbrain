/** Populated regression: global owner-only closure must never expose derived page, fact or wanted-link rows. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { namedRefusalOf } from '../../src/core/engine-capability-errors.ts';
import { openRustEngine } from '../../src/core/rust-engine.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';
import { RETRACTION } from '../../src/core/search/retraction-cues.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { markComparisonOnlyEngine, seedInto } from '../helpers/shadow-seed-fixture.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';
import { loadRustArmAddon, rustArmRequested } from './rust-arm.ts';

const slug = 'notes/derived-note';
const query = { sources: ['default'], terms: ['alpha', 'beta'], pats: [null, null],
  cue: String.raw`\m(correction|${RETRACTION})\M`, supersede: false, excludePrivate: true, worldOnly: false };
const reads: Array<[string, (e: BrainEngine) => Promise<unknown>, unknown]> = [
  ['scanExactBatch', e => e.scanExactBatch({ phrase: 'alpha', caseSensitive: false, excludeSlugPrefixes: [], excludePrivate: true, remote: false, limit: 100, deadlineMs: Date.now() + 60_000 }, 0, 100, 10_000), []],
  ['listWantedPages', e => e.listWantedPages({ excludePrivate: true, limit: 100, offset: 0 }), { total: 0, rows: [] }],
  ['matchSavedFacts', e => e.matchSavedFacts(query), []],
  ['listUnattributedFacts', e => e.listUnattributedFacts({ sourceIds: ['default'], worldOnly: false,
    excludePrivateProvenance: true, limit: 100, offset: 0 }), []],
  // Part 6b reader-only members newly exposed to a remote caller (carbon check #3 MUST 1): the same closure hides
  // their derived rows, and each refuses under its own name on a seeded copy of the marked store.
  ['readExactSnippetChunks', async e => {
    const page = await e.getPage(slug);
    const rows = await e.readExactSnippetChunks([{ pageId: Number(page?.id), chunkIndex: 0, snippet: 'alpha beta' }], { excludePrivate: true });
    return rows; // both arms answer: SQL by the closure, Rust by its own named refusal below
  }, []],
  ['listExactRescanChunks', async e => {
    const page = await e.getPage(slug);
    return e.listExactRescanChunks([Number(page?.id)], { excludePrivate: true });
  }, []],
  ['listFactsByEntity', e => e.listFactsByEntity('default', slug, { excludePrivate: true }), []],
  ['getOntology', e => e.getOntology(slug, { excludePrivate: true } as never), []],
  // The retirement hop's own lineage guard (M21): both privacy forms refuse under their own name.
  ['readRetirementHop member_access', e => e.readRetirementHop('default', slug, 'member_access'), null],
  ['readRetirementHop caller', e => e.readRetirementHop('default', slug, 'caller'), null],
  // The keyword and supersession readers (carbon check #4): the same closure hides their derived rows, and each
  // refuses under its own name on a seeded copy of the marked store.
  ['searchKeyword', e => e.searchKeyword('alpha', { excludePrivate: true }), []],
  ['searchTitles', e => e.searchTitles('alpha', { excludePrivate: true }), []],
  ['listSupersessions', e => e.listSupersessions('default', { excludePrivate: true }), []],
  // The trust-tier withdrawals (carbon check #6 MUST 4): the same closure and owner-only marks gate them, now
  // through refuseUnmodelledLineage like every other policy-scoped member.
  ['readReplacementTarget', e => e.readReplacementTarget({ targetId: 1, sourceId: 'default', excludePrivate: true, ownPage: null, lock: false } as never), null],
  ['readClaimWithdrawal', e => e.readClaimWithdrawal({ sourceId: 'default', visibility: 'world', fact: 'alpha beta gamma secret', entitySlug: 'notes/derived-note', ownPage: null, excludePrivate: true } as never), { hidden: false, row: null }],
  ['readMemberPageWithdrawal', e => e.readMemberPageWithdrawal({ sourceId: 'default', visibility: 'world', fact: 'alpha beta gamma secret', entitySlug: 'notes/derived-note', page: null, owner: false, identity: [] as string[], satisfied: [] as string[], excludePrivate: true } as never), null],
];

for (const backend of testBackends()) describe(`Part 5 global lineage closure [${backend}]`, () => {
  let primary: BrainEngine;
  let rust: BrainEngine | undefined;
  let close: () => Promise<void>;
  let dir: string;
  beforeAll(async () => {
    dir = mkdtempSync('/var/tmp/part5-lineage-');
    if (backend === 'postgres') {
      const opened = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      primary = opened.engine; close = opened.close;
    } else {
      const p = new PGLiteEngine(); await p.connect({}); await p.initSchema();
      primary = p; close = () => p.disconnect();
    }
    await primary.putPage(slug, { type: 'note', title: 'Derived note', compiled_truth: 'alpha beta gamma secret', timeline: '' });
    const page = await primary.getPage(slug);
    const [fact] = await primary.executeRaw<{ id: number }>(`INSERT INTO facts
      (source_id, source_markdown_slug, entity_slug, fact, source, visibility)
      VALUES ('default', $1, NULL, 'alpha beta gamma unattributed secret', 'fixture', 'world') RETURNING id`, [slug]);
    await primary.executeRaw(`INSERT INTO wanted_links
      (origin_page_id, source_id, producer, ref_kind, target_source_id, target_ref, checked_at)
      VALUES ($1, 'default', 'body', 'slug', 'default', 'notes/missing-secret-target', now())`, [page!.id]);
    await primary.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
      VALUES ('pages', $1, 'pages', '99999', 'default'), ('facts', $2, 'pages', '99999', 'default')`,
      [String(page!.id), String(fact!.id)]);
    // A positive control proves the populated rows are eligible before the global mark hides them (the four
    // original readers: the Part 6b snippet readers carry no sealed chunk in this fixture, so they have nothing
    // to prove here; their closure behavior is the per-member test below).
    await withEngineScope(primary, async () => {
      for (const [member, run] of reads) {
        if (member === 'readExactSnippetChunks' || member === 'listExactRescanChunks' || member === 'listFactsByEntity' || member === 'getOntology'
          || member === 'readRetirementHop member_access' || member === 'readRetirementHop caller'
          || member === 'searchKeyword' || member === 'searchTitles' || member === 'listSupersessions'
          || member === 'readReplacementTarget' || member === 'readClaimWithdrawal' || member === 'readMemberPageWithdrawal') continue;
        const value = await run(primary);
        if (member === 'listWantedPages') expect(value).toMatchObject({ total: 1 });
        else expect((value as unknown[]).length).toBeGreaterThan(0);
      }
    });
    await primary.executeRaw(`INSERT INTO owner_only_marks (row_table, row_id) VALUES ('*', 'unguarded')`);
    await primary.executeRaw('SELECT gbrain_owner_only_hold()');
    if (rustArmRequested()) {
      const addon = await loadRustArmAddon();
      const { storePath } = await seedInto(primary, addon, dir, backend);
      rust = openRustEngine({ addon, databasePath: storePath });
      await rust.connect({ engine: 'pglite', database_path: storePath } as never);
      markComparisonOnlyEngine(rust);
    }
  }, 180_000);
  afterAll(async () => {
    await rust?.disconnect(); await close?.(); if (dir) rmSync(dir, { recursive: true, force: true });
  });
  for (const [member, run, hidden] of reads) test(`${member} hides SQL rows and Rust refuses under its own name`, async () => {
    await withEngineScope(primary, async () => {
      expect(await run(primary)).toEqual(hidden);
      if (rust) {
        const error = await run(rust).then(() => null, (error: unknown) => error);
        expect(error).toMatchObject({ code: 'engine_capability_missing' });
        expect(namedRefusalOf(error)).toBe('owner_only_closed');
        // The refusal names the real engine member; the case label only tells the two retirement-hop forms apart.
        expect((error as { detail: string }).detail).toContain(`member=${member.startsWith('readRetirementHop') ? 'readRetirementHop' : member} (`);
      }
    });
  });
});

const { parityTest } = parityArms(testBackends());
parityTest('lineage readers preserve an ordinary populated note without owner-only marks', {
  methods: ['putPage', 'scanExactBatch', 'listWantedPages', 'matchSavedFacts', 'listUnattributedFacts'],
}, async engine => {
  await engine.putPage('notes/control', { type: 'note', title: 'Control', compiled_truth: 'alpha control body' });
  const scanned = await reads[0]![1](engine) as Array<{ slug: string }>;
  expect(scanned.map(row => row.slug)).toContain('notes/control');
  expect(await reads[1]![1](engine)).toEqual({ total: 0, rows: [] });
  expect(await reads[2]![1](engine)).toEqual([]);
  expect(await reads[3]![1](engine)).toEqual([]);
  return { slugs: scanned.map(row => row.slug) };
});
