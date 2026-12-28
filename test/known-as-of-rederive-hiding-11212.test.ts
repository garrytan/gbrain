/**
 * Issue #11212 (GST-5605): Enforce needs_rederive and derived.hidden hiding on
 * known_as_of (get_page / get_versions), readPageAtTime, and beliefChanges for
 * both local CLI callers (ctx.remote === false) and remote callers.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: per docs/designs/BELIEF_LEDGER.md §6.5 (#6789), derived pages
 *    hidden by delete --purge, purge_fact, or cross-source needs_rederive must
 *    be hidden from known_as_of reads (get_page with include_deleted false or
 *    true, get_versions with or without include_body/diff, pre-rename slugs,
 *    and federated source resolution) and from beliefChanges / delta {beliefs}
 *    for BOTH local CLI (ctx.remote === false) and remote callers; events
 *    preceding a page-level derived.hidden remain hidden even after re-derivation;
 *    legitimate local-owner reads of non-needs_rederive private, soft-deleted,
 *    and purged pages continue working identically while remote callers stay gated.
 *  - Regression: readable() in src/core/ops/known-as-of.ts short-circuited
 *    `if (ctx.remote === false) return intervals;` before pageTrustForRead /
 *    needs_rederive checks, and readPageEvents / withBodies / remoteMayRead /
 *    readBeliefHistoryPage / subjectsOf did not enforce needs_rederive or
 *    page-level derived.hidden cutoffs.
 *  - Why existing coverage misses it: test/purge-read-surfaces.test.ts tests
 *    current-time get_page and plain get_versions, and test/belief-ledger-page-at-time.test.ts
 *    tests direct page purge and purge_fact without a derived page marked needs_rederive.
 *  - Seams: none; runs real op handlers, belief ledger, and purge paths on
 *    PGLite always and Postgres when DATABASE_URL is set.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { operationsByName } from '../src/core/operations.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disableBeliefLedger, enableBeliefLedger } from '../src/core/belief/coverage.ts';
import { fillCommitMarks, scanBeliefDrift } from '../src/core/belief/coverage-report.ts';
import { readPageAtTime } from '../src/core/belief/page-at-time.ts';
import { beliefChanges } from '../src/core/belief/changes.ts';
import { readBeliefHistory } from '../src/core/belief/history.ts';
import { preimageGaps } from '../src/core/belief/preimages.ts';
import { replayPurges, type PurgeMirrorLine } from '../src/core/belief/purge-mirror.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { renamePageOntoSlug } from '../src/commands/sync/rename-collision.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { testBackends } from './helpers/test-backends.ts';
import { beliefBrain, beliefEngineCase, beliefPage, brainApi, type BeliefBrain } from './helpers/belief-ledger.ts';

const pause = () => new Promise(resolve => setTimeout(resolve, 25));
const at = async (b: BeliefBrain) => {
  await pause();
  const [row] = await b.engine.executeRaw<{ t: string }>(
    `SELECT date_trunc('milliseconds', clock_timestamp()) + interval '1 millisecond' AS t`,
  );
  await pause();
  return new Date(row!.t).toISOString();
};
const remoteOf = (b: BeliefBrain, allowedSources: string[] = [b.sourceId]) => ({
  ...b.ctx,
  remote: true,
  transport: 'http',
  takesHoldersAllowList: ['world'],
  sourceId: b.sourceId,
  auth: { token: '', clientId: 'probe-reader', scopes: ['read'], sourceId: b.sourceId, allowedSources },
}) as unknown as BeliefBrain['ctx'];

const call = (ctx: BeliefBrain['ctx'], op: string, params: Record<string, unknown>) =>
  (operationsByName[op]!.handler(ctx, params) as Promise<unknown>).then(
    r => ({ ok: true as const, value: r, text: JSON.stringify(r) }),
    (e: { code?: string; message?: string }) => ({ ok: false as const, code: e.code, message: e.message ?? '', text: '' }),
  );

for (const engineCase of testBackends().map(beliefEngineCase)) {
  describe(`known_as_of enforces needs_rederive hiding for local and remote callers (${engineCase.name})`, () => {
    const brain = (run: (b: BeliefBrain) => Promise<void>, opts: { managed?: boolean } = {}) =>
      beliefBrain(run, { managed: opts.managed ?? true, databaseUrl: engineCase.databaseUrl });

    test('delete --purge hides derived page from local and remote get_page/get_versions known_as_of (include_deleted false & true) and beliefChanges', () => brain(async b => {
      const t0 = await at(b);
      const inputSlug = 'notes/source-example';
      const derivedSlug = 'atoms/derived-purge-example';
      const controlSlug = 'notes/control-example';
      const secretProse = 'Derived summary canary_delete_purge_v1.';
      const secretProse2 = 'Derived summary canary_delete_purge_v2.';
      const secretFact = 'Derived claim canary_delete_purge_fact';

      await b.put(inputSlug, beliefPage({ type: 'note', title: 'Input Source', prose: 'Input raw notes.', facts: ['Acme plans expansion'] }));
      await b.put(derivedSlug, beliefPage({ type: 'atom', title: 'Derived Atom', prose: secretProse, facts: [secretFact], frontmatter: { visibility: 'world' } }));
      const tAfterV1 = await at(b);
      await b.put(derivedSlug, beliefPage({ type: 'atom', title: 'Derived Atom', prose: secretProse2, facts: [secretFact, 'Derived second claim canary_delete_purge_fact2'], frontmatter: { visibility: 'world' } }));
      await b.put(controlSlug, beliefPage({ type: 'note', title: 'Control Note', prose: 'Control canary_clean_control.', facts: ['Control fact canary_clean_fact'] }));
      const tBeforePurge = await at(b);

      const [inputRow] = await b.engine.executeRaw<{ id: number; revision: string }>(
        'SELECT id, knowledge_revision::text AS revision FROM pages WHERE source_id = $1 AND slug = $2',
        [b.sourceId, inputSlug],
      );
      const [derivedRow] = await b.engine.executeRaw<{ id: number }>(
        'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
        [b.sourceId, derivedSlug],
      );
      await b.engine.transaction(tx => withCoordinatedWrite(tx, [b.sourceId],
        () => recordDerivationInputs(tx, { table: 'pages', id: derivedRow!.id, sourceId: b.sourceId }, [{ table: 'pages', id: inputRow!.id }]),
        TEST_WRITE_ATTRIBUTION));

      // Control before purge: local known_as_of reads the derived page.
      expect((await call(b.ctx, 'get_page', { slug: derivedSlug, known_as_of: tBeforePurge })).text).toContain(secretProse2);

      // Purge the input page -> hideDerivedRows soft-deletes derived page + marks needs_rederive + appends derived.hidden.
      await b.op('delete_page', { slug: inputSlug, purge: true, expected_revision: inputRow!.revision });
      const tAfterPurge = await at(b);

      // Confirm needs_rederive mark exists and current-time get_page (include_deleted: true) hides it.
      const [mark] = await b.engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM needs_rederive WHERE derived_table = 'pages' AND derived_id = $1`,
        [String(derivedRow!.id)],
      );
      expect(Number(mark?.n)).toBe(1);
      expect(await call(b.ctx, 'get_page', { slug: derivedSlug, include_deleted: true })).toMatchObject({ ok: false, code: 'page_not_found' });

      const remote = remoteOf(b);
      for (const [who, ctx] of [['local', b.ctx], ['remote', remote]] as const) {
        for (const [label, t] of [['v1', tAfterV1], ['before', tBeforePurge], ['after', tAfterPurge]] as const) {
          for (const [op, params] of [
            ['get_page', { slug: derivedSlug, known_as_of: t }],
            ['get_page', { slug: derivedSlug, known_as_of: t, include_deleted: true }],
            ['get_versions', { slug: derivedSlug, known_as_of: t }],
            ['get_versions', { slug: derivedSlug, known_as_of: t, include_body: true, diff: true }],
          ] as const) {
            const out = await call(ctx, op, params);
            expect({ who, label, op, params, ok: out.ok, code: out.ok ? null : out.code, leaked: out.text.includes('canary_delete_purge') })
              .toEqual({ who, label, op, params, ok: false, code: 'page_not_found', leaked: false });
          }
        }
        // Control: unrelated clean page still reads identically.
        expect((await call(ctx, 'get_page', { slug: controlSlug, known_as_of: tAfterPurge })).text).toContain('canary_clean_control');
      }

      // Local and remote beliefChanges must not leak pre-purge bodies or facts of the needs_rederive derived page.
      for (const isRemote of [false, true]) {
        const diff = await beliefChanges(b.engine, { sourceId: b.sourceId, since: t0, until: tAfterPurge, remote: isRemote });
        const serialized = JSON.stringify(diff);
        expect({ isRemote, leaked: serialized.includes('canary_delete_purge') }).toEqual({ isRemote, leaked: false });
        expect({ isRemote, hasControl: serialized.includes('canary_clean_fact') }).toEqual({ isRemote, hasControl: true });
      }

      // readBeliefHistory still keeps the derived.hidden disclosure marker visible while hiding pre-purge page/fact events.
      const hist = await readBeliefHistory(b.engine, { sourceId: b.sourceId, slug: derivedSlug, remote: false });
      expect(hist.some(e => e.event_type === 'derived.hidden')).toBe(true);
      expect(hist.filter(e => e.event_type !== 'derived.hidden')).toEqual([]);
      expect(await preimageGaps(b.engine, b.sourceId)).toEqual([]);
      // derived.hidden records the post-hide state_hash so doctor's drift scan reports zero drift.
      expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);
    }), 120_000);

    test('purge_fact hides derived page from local and remote get_page/get_versions known_as_of (include_deleted false & true) and post-rederive keeps pre-purge intervals hidden', () => brain(async b => {
      const inputSlug = 'notes/fact-input-example';
      const derivedSlug = 'atoms/fact-derived-example';
      const purgedClaim = 'Vault access code is 7741';
      const derivedProse1 = 'Paraphrased secret canary_fact_purge_v1.';
      const derivedProse2 = 'Paraphrased secret canary_fact_purge_v2.';

      await b.put(inputSlug, beliefPage({ type: 'note', title: 'Fact Input', prose: 'Input notes.', facts: [purgedClaim, 'Acme ships quarterly'] }));
      await b.put(derivedSlug, beliefPage({ type: 'atom', title: 'Fact Derived', prose: derivedProse1, frontmatter: { visibility: 'world' } }));
      const tAfterV1 = await at(b);
      await b.put(derivedSlug, beliefPage({ type: 'atom', title: 'Fact Derived', prose: derivedProse2, frontmatter: { visibility: 'world' } }));
      const tBeforePurge = await at(b);

      const [factRow] = await b.engine.executeRaw<{ id: number }>(
        'SELECT id FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL ORDER BY id LIMIT 1',
        [b.sourceId, purgedClaim],
      );
      const [derivedRow] = await b.engine.executeRaw<{ id: number }>(
        'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
        [b.sourceId, derivedSlug],
      );
      await b.engine.transaction(tx => withCoordinatedWrite(tx, [b.sourceId],
        () => recordDerivationInputs(tx, { table: 'pages', id: derivedRow!.id, sourceId: b.sourceId }, [{ table: 'facts', id: factRow!.id }]),
        TEST_WRITE_ATTRIBUTION));

      const purgeOp = operationsByName.purge_fact!;
      const dry = await purgeOp.handler(b.ctx, { id: Number(factRow!.id), dry_run: true }) as Record<string, any>;
      await purgeOp.handler(b.ctx, { id: Number(factRow!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
      const tAfterPurge = await at(b);

      const remote = remoteOf(b);
      for (const [who, ctx] of [['local', b.ctx], ['remote', remote]] as const) {
        for (const [op, params] of [
          ['get_page', { slug: derivedSlug, known_as_of: tAfterV1 }],
          ['get_page', { slug: derivedSlug, known_as_of: tAfterV1, include_deleted: true }],
          ['get_page', { slug: derivedSlug, known_as_of: tBeforePurge }],
          ['get_page', { slug: derivedSlug, known_as_of: tBeforePurge, include_deleted: true }],
          ['get_page', { slug: derivedSlug, known_as_of: tAfterPurge, include_deleted: true }],
          ['get_versions', { slug: derivedSlug, known_as_of: tAfterPurge, include_body: true, diff: true }],
        ] as const) {
          const out = await call(ctx, op, params);
          expect({ who, op, params, ok: out.ok, code: out.ok ? null : out.code, leaked: out.text.includes('canary_fact_purge') })
            .toEqual({ who, op, params, ok: false, code: 'page_not_found', leaked: false });
        }
      }

      // derived.hidden records the real post-hide state_hash so scanBeliefDrift sees zero drift.
      expect((await scanBeliefDrift(b.engine, b.sourceId, { deep: true })).drifted).toEqual([]);

      // Coverage restart while hidden baselines the soft-deleted contaminated revision; even after same-lifetime
      // re-derivation clears needs_rederive, that post-hide baseline must NOT reopen the hidden interval.
      await disableBeliefLedger(b.engine, b.sourceId);
      await enableBeliefLedger(b.engine, b.sourceId);
      const tPostHideBaseline = await at(b);

      // Per BELIEF_LEDGER.md §6.5: even if needs_rederive is later cleared and a clean re-derivation is published,
      // pre-derived.hidden intervals and post-hide baselines stay permanently hidden while the fresh re-derived interval is readable.
      await b.engine.executeRaw(`DELETE FROM needs_rederive WHERE derived_table = 'pages' AND derived_id = $1`, [String(derivedRow!.id)]);
      await b.put(derivedSlug, beliefPage({ type: 'atom', title: 'Fact Derived', prose: 'Clean rederived canary_clean_rederived.', frontmatter: { visibility: 'world' } }));
      const tRederived = await at(b);

      for (const [who, ctx] of [['local', b.ctx], ['remote', remote]] as const) {
        expect(await call(ctx, 'get_page', { slug: derivedSlug, known_as_of: tBeforePurge, include_deleted: true }))
          .toMatchObject({ ok: false, code: 'page_not_found' });
        expect(await call(ctx, 'get_page', { slug: derivedSlug, known_as_of: tPostHideBaseline, include_deleted: true }))
          .toMatchObject({ ok: false, code: 'page_not_found' });
        const afterRederive = await call(ctx, 'get_page', { slug: derivedSlug, known_as_of: tRederived });
        expect({ who, ok: afterRederive.ok, hasClean: afterRederive.text.includes('canary_clean_rederived'), leaked: afterRederive.text.includes('canary_fact_purge') })
          .toEqual({ who, ok: true, hasClean: true, leaked: false });
        const versionsAfter = await call(ctx, 'get_versions', { slug: derivedSlug, known_as_of: tRederived, include_body: true, diff: true });
        expect({ who, ok: versionsAfter.ok, hasClean: versionsAfter.text.includes('canary_clean_rederived'), leaked: versionsAfter.text.includes('canary_fact_purge') })
          .toEqual({ who, ok: true, hasClean: true, leaked: false });
      }
    }), 120_000);

    test('cross-source needs_rederive (with permanent derived.hidden cutoff through re-derivation), pre-rename slugs, and federated targetSource all stay hidden', () => brain(async b => {
      // Unmanaged brain lets us test cross-source needs_rederive, renamePageOntoSlug, and federated targetSource in one clean brain.
      // Note: b.sourceId is a non-default source name? Create an isolated sibling sourceA & sourceB alongside 'default' so scoped misses never leak 'default'.
      const sourceA = `${b.sourceId}-a`;
      const sourceB = `${b.sourceId}-b`;
      const sourceC = `${b.sourceId}-c`;
      const rootA = join(b.root, 'source-a');
      const rootB = join(b.root, 'source-b');
      const rootC = join(b.root, 'source-c');
      mkdirSync(rootA, { recursive: true });
      mkdirSync(rootB, { recursive: true });
      mkdirSync(rootC, { recursive: true });
      await b.engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2)', [sourceA, rootA]);
      await b.engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2)', [sourceB, rootB]);
      await b.engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2)', [sourceC, rootC]);
      await claimWorktree(b.engine, sourceA, rootA);
      await claimWorktree(b.engine, sourceB, rootB);
      await claimWorktree(b.engine, sourceC, rootC);
      const ctxA = { ...b.ctx, sourceId: sourceA };
      const ctxB = { ...b.ctx, sourceId: sourceB };
      const ctxC = { ...b.ctx, sourceId: sourceC };
      const brainA = brainApi(b.engine, ctxA, rootA, sourceA);
      const brainB = brainApi(b.engine, ctxB, rootB, sourceB);
      const brainC = brainApi(b.engine, ctxC, rootC, sourceC);
      await brainA.enable();
      await brainB.enable();
      // sourceC deliberately stays WITHOUT a belief ledger until AFTER the purge (tests first-time enableBeliefLedger while marked needs_rederive).

      const t0 = await at(b);
      const crossSlug = 'atoms/cross-source-derived-example';
      await b.put('notes/cross-input-example', beliefPage({ type: 'note', title: 'Cross Input', prose: 'Input in source A.' }));
      await brainB.put(crossSlug, beliefPage({ type: 'atom', title: 'Cross Derived', prose: 'Cross-source canary_cross_v1.', facts: ['Cross fact canary_cross_fact'], frontmatter: { visibility: 'world' } }));
      await brainB.put(crossSlug, beliefPage({ type: 'atom', title: 'Cross Derived', prose: 'Cross-source canary_cross_v2.', facts: ['Cross fact canary_cross_fact'], frontmatter: { visibility: 'world' } }));

      // Also test federated targetSource: same slug exists in source A (hidden) and source B (clean),
      // and a scoped-miss slug exists in sourceA (hidden) and isolated 'default' (outside scope [sourceA, sourceB]).
      const sharedSlug = 'atoms/shared-fed-example';
      await brainA.put(sharedSlug, beliefPage({ type: 'atom', title: 'Shared A', prose: 'Hidden canary_shared_hidden_a.', frontmatter: { visibility: 'world' } }));
      await brainB.put(sharedSlug, beliefPage({ type: 'atom', title: 'Shared B', prose: 'Clean canary_shared_clean_b.', frontmatter: { visibility: 'world' } }));
      const scopedOnlySlug = 'atoms/scoped-only-a-example';
      await brainA.put(scopedOnlySlug, beliefPage({ type: 'atom', title: 'Scoped A', prose: 'Hidden canary_scoped_hidden_a.', frontmatter: { visibility: 'world' } }));
      await b.put(scopedOnlySlug, beliefPage({ type: 'atom', title: 'Default Isolated', prose: 'Isolated canary_default_isolated.', frontmatter: { visibility: 'world' } }));

      // Also test rename-before-purge AND multi-lifetime slug reuse:
      // Lifetime 1 starts at oldSlug, moves to newSlug (later marked needs_rederive);
      // Lifetime 2 (clean) reuses oldSlug after the rename.
      const oldSlug = 'atoms/old-derived-example';
      const newSlug = 'atoms/new-derived-example';
      await b.put(oldSlug, beliefPage({ type: 'atom', title: 'Old Derived', prose: 'Renamed canary_renamed_derived.', frontmatter: { visibility: 'world' } }));
      const tBeforeRename = await at(b);
      await renamePageOntoSlug(b.engine, { sourceId: b.sourceId, oldSlug, newSlug, to: `${newSlug}.md` });
      renameSync(join(b.root, `${oldSlug}.md`), join(b.root, `${newSlug}.md`));
      await fillCommitMarks(b.engine, b.sourceId);
      const tAfterRename = await at(b);
      await b.put(oldSlug, beliefPage({ type: 'atom', title: 'Clean Reused', prose: 'Clean reused canary_reused_clean.', frontmatter: { visibility: 'world' } }));

      const [inputRow] = await b.engine.executeRaw<{ id: number; revision: string }>(
        'SELECT id, knowledge_revision::text AS revision FROM pages WHERE source_id = $1 AND slug = $2',
        [b.sourceId, 'notes/cross-input-example'],
      );
      const [crossRow] = await b.engine.executeRaw<{ id: number }>(
        'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
        [sourceB, crossSlug],
      );
      const [sharedARow] = await b.engine.executeRaw<{ id: number }>(
        'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
        [sourceA, sharedSlug],
      );
      const [scopedARow] = await b.engine.executeRaw<{ id: number }>(
        'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
        [sourceA, scopedOnlySlug],
      );
      const litDerivedSlug = 'atoms/derived-lit#line=9';
      await importFromContent(b.engine, litDerivedSlug, beliefPage({ type: 'atom', title: 'Derived Lit', prose: 'Derived literal anchor canary_cross_lit.', frontmatter: { visibility: 'world' } }), { sourceId: sourceB, noEmbed: true });
      const firstEnableSlug = 'atoms/first-enable-derived-example';
      await brainC.put(firstEnableSlug, beliefPage({ type: 'atom', title: 'First Enable Derived', prose: 'Contaminated first-enable canary_first_enable_dirty.', frontmatter: { visibility: 'world' } }));
      const dbFactSlug = 'notes/cross-dbfact-entity-example';
      const [dbFactRow] = await b.engine.transaction(tx => withCoordinatedWrite(tx, [sourceB], () =>
        tx.executeRaw<{ id: number }>(`INSERT INTO facts(source_id, entity_slug, fact, kind, visibility, notability, source, confidence, trust_tier)
          VALUES($1, $2, 'Derived db fact canary_cross_dbfact', 'fact', 'world', 'medium', 'synthesis', 0.9, 'derived_synthesis') RETURNING id`, [sourceB, dbFactSlug]),
        TEST_WRITE_ATTRIBUTION));
      const [renamedRow] = await b.engine.executeRaw<{ id: number }>(
        'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
        [b.sourceId, newSlug],
      );
      const [litRow] = await b.engine.executeRaw<{ id: number }>(
        'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
        [sourceB, litDerivedSlug],
      );
      const [firstEnableRow] = await b.engine.executeRaw<{ id: number }>(
        'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
        [sourceC, firstEnableSlug],
      );
      await b.engine.transaction(tx => withCoordinatedWrite(tx, [b.sourceId, sourceA, sourceB, sourceC], async () => {
        await recordDerivationInputs(tx, { table: 'pages', id: crossRow!.id, sourceId: sourceB }, [{ table: 'pages', id: inputRow!.id }]);
        await recordDerivationInputs(tx, { table: 'pages', id: sharedARow!.id, sourceId: sourceA }, [{ table: 'pages', id: inputRow!.id }]);
        await recordDerivationInputs(tx, { table: 'pages', id: scopedARow!.id, sourceId: sourceA }, [{ table: 'pages', id: inputRow!.id }]);
        await recordDerivationInputs(tx, { table: 'pages', id: renamedRow!.id, sourceId: b.sourceId }, [{ table: 'pages', id: inputRow!.id }]);
        await recordDerivationInputs(tx, { table: 'pages', id: litRow!.id, sourceId: sourceB }, [{ table: 'pages', id: inputRow!.id }]);
        await recordDerivationInputs(tx, { table: 'facts', id: Number(dbFactRow!.id), sourceId: sourceB }, [{ table: 'pages', id: inputRow!.id }]);
        await recordDerivationInputs(tx, { table: 'pages', id: firstEnableRow!.id, sourceId: sourceC }, [{ table: 'pages', id: inputRow!.id }]);
      }, TEST_WRITE_ATTRIBUTION));

      // Before purge: local known_as_of on literal #line= slug before coverage_from returns coverage_from via readHistoricalWithLineAnchor (src/core/ops/get-page-body.ts).
      expect(await call(ctxB, 'get_page', { slug: litDerivedSlug, source_id: sourceB, known_as_of: '2020-01-01T00:00:00Z' })).toMatchObject({ ok: false, code: 'coverage_from' });

      await b.op('delete_page', { slug: 'notes/cross-input-example', purge: true, expected_revision: inputRow!.revision });
      const tAfterPurge = await at(b);

      // Confirm cross-source page kept deleted_at IS NULL and was marked needs_rederive without derived.hidden in sourceB.
      const [crossState] = await b.engine.executeRaw<{ deleted_at: string | null; marked: boolean }>(
        `SELECT p.deleted_at, EXISTS (SELECT 1 FROM needs_rederive n WHERE n.derived_table = 'pages' AND n.derived_id = p.id::text) AS marked
         FROM pages p WHERE p.id = $1`,
        [crossRow!.id],
      );
      expect(crossState).toEqual({ deleted_at: null, marked: true });

      const remoteB = { ...remoteOf(b, [b.sourceId, sourceB]), sourceId: sourceB } as unknown as BeliefBrain['ctx'];
      for (const [who, ctx] of [['local', ctxB], ['remote', remoteB]] as const) {
        for (const [op, params] of [
          ['get_page', { slug: crossSlug, source_id: sourceB, known_as_of: tAfterPurge }],
          ['get_page', { slug: crossSlug, source_id: sourceB, known_as_of: tAfterPurge, include_deleted: true }],
          ['get_versions', { slug: crossSlug, source_id: sourceB, known_as_of: tAfterPurge, include_body: true, diff: true }],
        ] as const) {
          const out = await call(ctx, op, params);
          expect({ who, op, ok: out.ok, code: out.ok ? null : out.code, leaked: out.text.includes('canary_cross') })
            .toEqual({ who, op, ok: false, code: 'page_not_found', leaked: false });
        }
      }

      // Direct readPageAtTime and beliefChanges on sourceB must also hide the cross-source needs_rederive page.
      const direct = await readPageAtTime(b.engine, { sourceId: sourceB, slug: crossSlug, at: new Date(tAfterPurge), history: true, withBodies: true });
      expect(direct.intervals).toEqual([]);
      expect(direct.current).toBeNull();
      expect(direct.page_id).toBeNull();
      for (const isRemote of [false, true]) {
        const diff = await beliefChanges(b.engine, { sourceId: sourceB, since: t0, until: tAfterPurge, remote: isRemote });
        expect({ isRemote, leaked: JSON.stringify(diff).includes('canary_cross') }).toEqual({ isRemote, leaked: false });
      }

      // Pre-rename slug of a needs_rederive page must hide Lifetime 1 everywhere while keeping Lifetime 2 readable at tAfterPurge.
      for (const [who, ctx] of [['local', b.ctx], ['remote', remoteOf(b)]] as const) {
        for (const [op, params] of [
          ['get_page', { slug: oldSlug, known_as_of: tBeforeRename }],
          ['get_page', { slug: oldSlug, known_as_of: tBeforeRename, include_deleted: true }],
          ['get_versions', { slug: oldSlug, known_as_of: tAfterRename, include_body: true, diff: true }],
          ['get_page', { slug: newSlug, known_as_of: tAfterPurge, include_deleted: true }],
          ['get_versions', { slug: newSlug, known_as_of: tAfterPurge, include_body: true, diff: true }],
        ] as const) {
          const out = await call(ctx, op, params);
          expect({ who, op, params, ok: out.ok, code: out.ok ? null : out.code, leaked: out.text.includes('canary_renamed_derived') })
            .toEqual({ who, op, params, ok: false, code: 'page_not_found', leaked: false });
        }
        const reusedVersions = await call(ctx, 'get_versions', { slug: oldSlug, known_as_of: tAfterPurge, include_body: true, diff: true });
        expect({ who, ok: reusedVersions.ok, hasClean: reusedVersions.text.includes('canary_reused_clean'), leakedOld: reusedVersions.text.includes('canary_renamed_derived') })
          .toEqual({ who, ok: true, hasClean: true, leakedOld: false });
      }

      // After purge: literal #line= slug hidden by cross-source needs_rederive must not leak coverage_from existence via readHistoricalWithLineAnchor (src/core/ops/get-page-body.ts).
      expect(await call(ctxB, 'get_page', { slug: litDerivedSlug, source_id: sourceB, known_as_of: '2020-01-01T00:00:00Z' })).toMatchObject({ ok: false, code: 'invalid_params' });
      expect(await call(remoteB, 'get_page', { slug: litDerivedSlug, source_id: sourceB, known_as_of: '2020-01-01T00:00:00Z' })).toMatchObject({ ok: false, code: 'invalid_params' });

      // Federated lookup without source_id skips the needs_rederive sourceA and resolves the clean sibling in sourceB.
      const fedLocal = { ...b.ctx, sourceId: sourceA, localFederatedSourceIds: [sourceA, sourceB] } as unknown as BeliefBrain['ctx'];
      const fedOut = await call(fedLocal, 'get_page', { slug: sharedSlug, known_as_of: tAfterPurge });
      expect(fedOut.ok).toBe(true);
      expect(fedOut.text).toContain('canary_shared_clean_b');
      expect(fedOut.text).not.toContain('canary_shared_hidden_a');

      // Scoped miss in [sourceA, sourceB] must return page_not_found and NEVER fall back to isolated 'default'.
      const scopedMiss = await call(fedLocal, 'get_page', { slug: scopedOnlySlug, known_as_of: tAfterPurge });
      expect({ ok: scopedMiss.ok, code: scopedMiss.ok ? null : scopedMiss.code, leakedDefault: scopedMiss.text.includes('canary_default_isolated') })
        .toEqual({ ok: false, code: 'page_not_found', leakedDefault: false });
      const scopedMissVersions = await call(fedLocal, 'get_versions', { slug: scopedOnlySlug, known_as_of: tAfterPurge, include_body: true });
      expect({ ok: scopedMissVersions.ok, code: scopedMissVersions.ok ? null : scopedMissVersions.code, leakedDefault: scopedMissVersions.text.includes('canary_default_isolated') })
        .toEqual({ ok: false, code: 'page_not_found', leakedDefault: false });

      // Cross-source purge must persist a permanent derived.hidden cutoff in sourceB with zero drift,
      // and keep pre-purge / post-hide-baseline intervals hidden even after same-lifetime re-derivation clears needs_rederive.
      const histB = await readBeliefHistory(b.engine, { sourceId: sourceB, slug: crossSlug, remote: false });
      expect(histB.some(e => e.event_type === 'derived.hidden')).toBe(true);
      expect(histB.filter(e => e.event_type !== 'derived.hidden')).toEqual([]);
      expect((await scanBeliefDrift(b.engine, sourceB, { deep: true })).drifted).toEqual([]);

      // Live cross-source needs_rederive page (deleted_at IS NULL) is still audited by doctor's preimageGaps.
      expect(await preimageGaps(b.engine, sourceB)).toEqual([]);

      await disableBeliefLedger(b.engine, sourceB);
      await enableBeliefLedger(b.engine, sourceB);
      const tCrossPostHideBaseline = await at(b);

      // Coverage restart on sourceB must not expose a cross-source DB-only derived fact via readBeliefHistory,
      // either while needs_rederive is set or after needs_rederive is cleared without a clean re-assertion.
      const dbFactHist = await readBeliefHistory(b.engine, { sourceId: sourceB, slug: dbFactSlug, remote: false });
      expect(JSON.stringify(dbFactHist)).not.toContain('canary_cross_dbfact');
      await b.engine.executeRaw(`DELETE FROM needs_rederive WHERE derived_table = 'facts' AND derived_id = $1`, [String(dbFactRow!.id)]);
      const dbFactHistAfterClear = await readBeliefHistory(b.engine, { sourceId: sourceB, slug: dbFactSlug, remote: false });
      expect(JSON.stringify(dbFactHistAfterClear)).not.toContain('canary_cross_dbfact');

      // An ordinary edit on a live cross-source page while still marked needs_rederive must not reopen history once needs_rederive clears.
      await brainB.put(crossSlug, beliefPage({ type: 'atom', title: 'Cross Derived', prose: 'Contaminated edit while marked canary_cross_while_marked.', frontmatter: { visibility: 'world' } }));
      const tWhileMarkedEdit = await at(b);

      await b.engine.executeRaw(`DELETE FROM needs_rederive WHERE derived_table = 'pages' AND derived_id = $1`, [String(crossRow!.id)]);
      await brainB.put(crossSlug, beliefPage({ type: 'atom', title: 'Cross Derived', prose: 'Clean cross rederived canary_cross_rederived_clean.', frontmatter: { visibility: 'world' } }));
      const tCrossRederived = await at(b);

      for (const [who, ctx] of [['local', ctxB], ['remote', remoteB]] as const) {
        expect(await call(ctx, 'get_page', { slug: crossSlug, source_id: sourceB, known_as_of: tCrossPostHideBaseline, include_deleted: true }))
          .toMatchObject({ ok: false, code: 'page_not_found' });
        expect(await call(ctx, 'get_page', { slug: crossSlug, source_id: sourceB, known_as_of: tWhileMarkedEdit, include_deleted: true }))
          .toMatchObject({ ok: false, code: 'page_not_found' });
        const crossVersions = await call(ctx, 'get_versions', { slug: crossSlug, source_id: sourceB, known_as_of: tCrossRederived, include_body: true, diff: true });
        expect({ who, ok: crossVersions.ok, hasClean: crossVersions.text.includes('canary_cross_rederived_clean'), leakedOld: crossVersions.text.includes('canary_cross_v'), leakedMarked: crossVersions.text.includes('canary_cross_while_marked') })
          .toEqual({ who, ok: true, hasClean: true, leakedOld: false, leakedMarked: false });
      }

      // First-time enableBeliefLedger on sourceC while a page is still marked needs_rederive must persist a derived.hidden cutoff
      // so clearing needs_rederive and re-deriving never exposes the baseline's contaminated preimage.
      await enableBeliefLedger(b.engine, sourceC);
      const tFirstBaseline = await at(b);
      expect((await scanBeliefDrift(b.engine, sourceC, { deep: true })).drifted).toEqual([]);
      await b.engine.executeRaw(`DELETE FROM needs_rederive WHERE derived_table = 'pages' AND derived_id = $1`, [String(firstEnableRow!.id)]);
      await brainC.put(firstEnableSlug, beliefPage({ type: 'atom', title: 'First Enable Derived', prose: 'Clean first-enable canary_first_enable_clean.', frontmatter: { visibility: 'world' } }));
      const tFirstRederived = await at(b);

      const remoteC = { ...remoteOf(b, [sourceC]), sourceId: sourceC } as unknown as BeliefBrain['ctx'];
      for (const [who, ctx] of [['local', ctxC], ['remote', remoteC]] as const) {
        expect(await call(ctx, 'get_page', { slug: firstEnableSlug, source_id: sourceC, known_as_of: tFirstBaseline, include_deleted: true }))
          .toMatchObject({ ok: false, code: 'page_not_found' });
        const cVersions = await call(ctx, 'get_versions', { slug: firstEnableSlug, source_id: sourceC, known_as_of: tFirstRederived, include_body: true, diff: true });
        expect({ who, ok: cVersions.ok, hasClean: cVersions.text.includes('canary_first_enable_clean'), leakedDirty: cVersions.text.includes('canary_first_enable_dirty') })
          .toEqual({ who, ok: true, hasClean: true, leakedDirty: false });
      }
    }, { managed: false }), 120_000);

    test('pre-ledger restore replay (no belief_events table) succeeds when derivation_inputs exist', () => brain(async b => {
      const inputSlug = 'notes/preledger-input-example';
      const derivedSlug = 'atoms/preledger-derived-example';
      await b.put(inputSlug, beliefPage({ type: 'note', title: 'Preledger Input', prose: 'Preledger input body.' }));
      await b.put(derivedSlug, beliefPage({ type: 'atom', title: 'Preledger Derived', prose: 'Preledger derived body.' }));
      const [inputRow] = await b.engine.executeRaw<{ id: number; content_hash: string; incarnation: string }>(
        'SELECT p.id, p.content_hash, s.incarnation::text AS incarnation FROM pages p JOIN sources s ON s.id = p.source_id WHERE p.source_id = $1 AND p.slug = $2',
        [b.sourceId, inputSlug],
      );
      const [derivedRow] = await b.engine.executeRaw<{ id: number }>(
        'SELECT id FROM pages WHERE source_id = $1 AND slug = $2',
        [b.sourceId, derivedSlug],
      );
      await b.engine.transaction(tx => withCoordinatedWrite(tx, [b.sourceId],
        () => recordDerivationInputs(tx, { table: 'pages', id: derivedRow!.id, sourceId: b.sourceId }, [{ table: 'pages', id: inputRow!.id }]),
        TEST_WRITE_ATTRIBUTION));
      // Drop belief_events to simulate a pre-ledger (v248) archive that has derivation_inputs.
      await b.engine.executeRaw('DROP TABLE belief_events CASCADE');
      const reqId = randomUUID();
      const archivedAt = new Date().toISOString(), purgedAt = new Date(Date.now() + 1_000).toISOString();
      const lines: PurgeMirrorLine[] = [
        { kind: 'intent', request: reqId, request_id: randomUUID(), source_id: b.sourceId, source_incarnation: inputRow!.incarnation, scope: 'page',
          slug: inputSlug, purge_epoch: 1, content_hashes: [inputRow!.content_hash], facts: [], takes: [], lifetimes: [], recorded_at: purgedAt },
        { kind: 'committed', request: reqId, recorded_at: purgedAt },
      ];
      const replay = await replayPurges(b.engine, { lines, archivedAt, apply: true });
      expect(replay.ledger).toBe('absent');
      expect(replay.replays.length).toBe(1);
      const [mark] = await b.engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM needs_rederive WHERE derived_table = 'pages' AND derived_id = $1`,
        [String(derivedRow!.id)],
      );
      expect(Number(mark?.n)).toBe(1);
    }, { managed: false }), 120_000);

    test('stamped re-keyed facts stay hidden after mark clears, and live needs_rederive filters scope by subject identity (visibility / take holder)', () => brain(async b => {
      const slug = 'notes/identity-scope-example';
      const rekeySlug = 'notes/rekey-marked-example';
      const sharedClaim = 'Launch ships in Q3 canary_shared_claim';
      const rekeyClaim = 'Rekeyed marked claim canary_rekey_marked';

      // Two takes with identical claim text and different holders, plus two facts with identical claim text and different visibilities.
      await b.put(slug, beliefPage({ type: 'note', title: 'Identity Scope', prose: 'Initial.' }));
      await b.put(slug, beliefPage({
        type: 'note', title: 'Identity Scope', prose: 'Two holders and two visibilities.',
        facts: [
          { claim: sharedClaim, visibility: 'world' },
          { claim: sharedClaim, visibility: 'private' },
        ],
        takes: [
          { claim: sharedClaim, who: 'alice-example' },
          { claim: sharedClaim, who: 'bob-example' },
        ],
      }));
      const [privFact] = await b.engine.executeRaw<{ id: number }>(
        `SELECT id FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND visibility = 'private' AND expired_at IS NULL`,
        [b.sourceId, slug],
      );
      const [bobTake] = await b.engine.executeRaw<{ id: number }>(
        `SELECT k.id FROM takes k JOIN pages p ON p.id = k.page_id WHERE p.source_id = $1 AND p.slug = $2 AND k.holder = 'bob-example'`,
        [b.sourceId, slug],
      );
      await b.engine.executeRaw(
        `INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('facts', $1, $3, 'cross_purge'), ('takes', $2, $3, 'cross_purge')`,
        [String(privFact!.id), String(bobTake!.id), b.sourceId],
      );

      const scopedHist = await readBeliefHistory(b.engine, { sourceId: b.sourceId, slug, remote: false });
      const factVisibilities = scopedHist.filter(e => e.subject_kind === 'fact' && e.event_type === 'fact.asserted').map(e => e.visibility);
      const takeHolders = scopedHist.filter(e => e.subject_kind === 'take' && e.event_type === 'take.asserted').map(e => e.value?.holder);
      // Marked private fact & bob-example take are hidden, while unmarked world fact & alice-example take stay visible.
      expect(factVisibilities).toEqual(['world']);
      expect(takeHolders).toEqual(['alice-example']);

      // Re-keyed still-marked fact (visibility flip from world -> private) stamps needs_rederive: true on the new key;
      // once the live mark clears, the stamped event on the new key MUST remain hidden.
      await b.put(rekeySlug, beliefPage({ type: 'note', title: 'Rekey Marked', prose: 'Initial.' }));
      await b.put(rekeySlug, beliefPage({ type: 'note', title: 'Rekey Marked', prose: 'Rekey test.', facts: [{ claim: rekeyClaim, visibility: 'world' }] }));
      const [rekeyFact] = await b.engine.executeRaw<{ id: number }>(
        `SELECT id FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND expired_at IS NULL`,
        [b.sourceId, rekeySlug],
      );
      await b.engine.executeRaw(
        `INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('facts', $1, $2, 'cross_purge')`,
        [String(rekeyFact!.id), b.sourceId],
      );
      await b.put(rekeySlug, beliefPage({ type: 'note', title: 'Rekey Marked', prose: 'Rekey test edited.', facts: [{ claim: rekeyClaim, visibility: 'private' }] }));
      await b.engine.executeRaw(`DELETE FROM needs_rederive WHERE derived_table = 'facts' AND derived_id = $1`, [String(rekeyFact!.id)]);

      const rekeyHist = await readBeliefHistory(b.engine, { sourceId: b.sourceId, slug: rekeySlug, remote: false });
      const privateRekeyEvents = rekeyHist.filter(e => e.subject_kind === 'fact' && e.visibility === 'private');
      expect(privateRekeyEvents).toEqual([]);
    }, { managed: false }), 120_000);

    test('local known_as_of keeps legitimate private, soft-deleted (include_deleted), and purged reads working while remote callers remain gated', () => brain(async b => {
      const privSlug = 'companies/private-local-example';
      const rbSlug = 'notes/readable-by-local-example';
      const fencedSlug = 'companies/fenced-local-example';
      const deletedSlug = 'companies/soft-deleted-local-example';
      const purgedSlug = 'companies/direct-purged-local-example';

      await b.put(privSlug, beliefPage({ prose: 'Private v1 canary_priv_v1.', frontmatter: { visibility: 'private' } }));
      await b.put(rbSlug, beliefPage({ type: 'note', title: 'Member Note', prose: 'Bob only canary_bob_only.', frontmatter: { readable_by: '[bob-example]' } }));
      await b.put(fencedSlug, beliefPage({ prose: 'Fenced profile.', facts: ['Acme sells gears', { claim: 'Acme private row canary_priv_fence', visibility: 'private' }] }));
      await b.put(deletedSlug, beliefPage({ prose: 'Soft deleted canary_soft_del.' }));
      await b.put(purgedSlug, beliefPage({ prose: 'Direct purged canary_direct_purged.' }));
      const t1 = await at(b);

      await b.put(privSlug, beliefPage({ prose: 'Private v2 canary_priv_v2.', frontmatter: { visibility: 'private' } }));
      const [delRev] = await b.engine.executeRaw<{ r: string }>('SELECT knowledge_revision::text AS r FROM pages WHERE source_id = $1 AND slug = $2', [b.sourceId, deletedSlug]);
      await b.op('delete_page', { slug: deletedSlug, expected_revision: delRev!.r });
      const [purgeRev] = await b.engine.executeRaw<{ r: string }>('SELECT knowledge_revision::text AS r FROM pages WHERE source_id = $1 AND slug = $2', [b.sourceId, purgedSlug]);
      await b.op('delete_page', { slug: purgedSlug, purge: true, expected_revision: purgeRev!.r });
      const t2 = await at(b);

      const remote = remoteOf(b);

      // Local owner reads private page history + diffs cleanly; remote caller gets page_not_found.
      expect((await call(b.ctx, 'get_page', { slug: privSlug, known_as_of: t1 })).text).toContain('canary_priv_v1');
      expect((await call(b.ctx, 'get_page', { slug: privSlug, known_as_of: t2 })).text).toContain('canary_priv_v2');
      const privHist = await call(b.ctx, 'get_versions', { slug: privSlug, known_as_of: t2, include_body: true, diff: true });
      expect(privHist.ok).toBe(true);
      expect(privHist.text).toContain('canary_priv_v1');
      expect(privHist.text).toContain('+Private v2 canary_priv_v2.');
      expect(await call(remote, 'get_page', { slug: privSlug, known_as_of: t2 })).toMatchObject({ ok: false, code: 'page_not_found' });
      expect(await call(remote, 'get_versions', { slug: privSlug, known_as_of: t2, include_body: true })).toMatchObject({ ok: false, code: 'page_not_found' });

      // Local owner reads readable_by and private fence rows; remote caller stays gated.
      expect((await call(b.ctx, 'get_page', { slug: rbSlug, known_as_of: t1 })).text).toContain('canary_bob_only');
      expect(await call(remote, 'get_page', { slug: rbSlug, known_as_of: t1 })).toMatchObject({ ok: false, code: 'page_not_found' });
      expect((await call(b.ctx, 'get_page', { slug: fencedSlug, known_as_of: t1 })).text).toContain('canary_priv_fence');
      const remoteFenced = await call(remote, 'get_page', { slug: fencedSlug, known_as_of: t1 });
      expect(remoteFenced.ok).toBe(true);
      expect(remoteFenced.text).not.toContain('canary_priv_fence');

      // Local owner reads non-needs_rederive soft-deleted page with include_deleted: true (and not without); remote stays gated.
      expect(await call(b.ctx, 'get_page', { slug: deletedSlug, known_as_of: t2 })).toMatchObject({ ok: false, code: 'page_not_found' });
      expect((await call(b.ctx, 'get_page', { slug: deletedSlug, known_as_of: t2, include_deleted: true })).text).toContain('canary_soft_del');
      expect(await call(remote, 'get_page', { slug: deletedSlug, known_as_of: t2, include_deleted: true })).toMatchObject({ ok: false, code: 'page_not_found' });

      // Local owner still gets the redacted tombstone disclosure for a directly purged page (no body); remote gets page_not_found.
      const purgedLocal = await call(b.ctx, 'get_page', { slug: purgedSlug, known_as_of: t1 });
      expect(purgedLocal.ok).toBe(true);
      if (purgedLocal.ok) expect(purgedLocal.value).toMatchObject({ body: 'unavailable', body_reason: 'purged' });
      expect(purgedLocal.text).not.toContain('canary_direct_purged');
      expect(await call(remote, 'get_page', { slug: purgedSlug, known_as_of: t1 })).toMatchObject({ ok: false, code: 'page_not_found' });

      // Local min_trust floor is enforced consistently with current-time get_page.
      await b.engine.transaction(tx => withCoordinatedWrite(tx, [b.sourceId],
        () => tx.executeRaw(`UPDATE pages SET trust_tier = 'external_untrusted' WHERE source_id = $1 AND slug = $2`, [b.sourceId, privSlug]),
        TEST_WRITE_ATTRIBUTION));
      expect(await call(b.ctx, 'get_page', { slug: privSlug, known_as_of: t2, min_trust: 'user_confirmed' })).toMatchObject({ ok: false, code: 'page_not_found' });
      expect((await call(b.ctx, 'get_page', { slug: privSlug, known_as_of: t2 })).text).toContain('canary_priv_v2');
    }), 120_000);
  });
}
