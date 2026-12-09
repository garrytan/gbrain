/**
 * #11067 (item 3): legacy concept pages written by `synthesize_concepts` before #7914
 * carry `synthesized_by: synthesize_concepts*` and no `trust_tier` marker. They are
 * model-written, so `frontmatterTrustCaps`, `frontmatterTrustCapsSql`, `trust backfill`,
 * and `trust claim-sources` cap them (and their child facts, takes, and timeline entries)
 * at `agent_written` and never lift them to `operator_curated`. Genuine operator-authored
 * pages without `synthesized_by: synthesize_concepts*` still claim cleanly as
 * `operator_curated`. Already-lifted pages lower cleanly via `claim-sources --relower`
 * (including after `sources set-trust` ends a claim) and doctor `trust_sources_unclaimed`
 * surfaces them. Runs on PGLite and Postgres (test/postgres-unit-arms.txt), covering both
 * git-backed and repo-less sources.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { liftClaimedSources, listClaimSources, recordSourceClaims } from '../src/core/trust/claim.ts';
import { relowerClaimedRows, runTrustBackfill } from '../src/core/trust/backfill.ts';
import { frontmatterTrustCaps, frontmatterTrustCapsSql, ownerPageTrust } from '../src/core/trust/channel.ts';
import { TRUST_TIER_RANK, type TrustTier } from '../src/core/trust/tier.ts';
import { withTrustBackfill, withTrustPromotion } from '../src/core/persistence/context.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { publishClassicConcept } from '../src/core/cycle/concept-publication.ts';
import { WRITE_GATE_SCAN_BASELINE_KEY } from '../src/core/write-gate-schema.ts';
import { runSetTrust } from '../src/commands/sources-trust.ts';
import { runTrustClaimSources } from '../src/commands/trust-claim.ts';
import { trustSourcesUnclaimedEntry } from '../src/commands/doctor/checks/trust-sources-unclaimed.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const DRY_RUN = 'gbrain trust claim-sources --relower --dry-run';

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`#11067 item 3: legacy synthesize_concepts pages cap at agent_written (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    const page = async (source: string, slug: string, type: string, fm: object) => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages(slug, type, title, compiled_truth, source_id, frontmatter)
        VALUES($1, $2, 'T', 'Concept notes about acme-example.', $3, $4::text::jsonb) RETURNING id`,
      [slug, type, source, JSON.stringify(fm)]))[0]!.id);

    const fact = async (source: string, fencedSlug: string) => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO facts(source_id, entity_slug, fact, kind, source, source_markdown_slug, row_num)
        VALUES($1, 'acme-example', 'Acme fact', 'fact', 'manual', $2, 1) RETURNING id`,
      [source, fencedSlug]))[0]!.id);

    const take = async (pageId: number) => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO takes(page_id, row_num, claim, kind, holder, weight)
        VALUES($1, 1, 'Concept take', 'take', 'brain', 0.5) RETURNING id`,
      [pageId]))[0]!.id);

    const timeline = async (pageId: number) => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO timeline_entries(page_id, date, summary)
        VALUES($1, '2026-09-07', 'Concept event') RETURNING id`,
      [pageId]))[0]!.id);

    const stamp = (table: string, id: number, to: TrustTier, channel: string) => engine.transaction(tx => withTrustBackfill(tx, () =>
      tx.executeRaw(`UPDATE ${table} SET trust_tier = $2, write_origin = $3::text::jsonb WHERE id = $1`, [id, to, JSON.stringify({ channel })])));

    const tier = async (table: string, id: number) =>
      (await engine.executeRaw<{ t: string; c: string | null }>(`SELECT trust_tier t, write_origin->>'channel' c FROM ${table} WHERE id = $1`, [id]))[0]!;

    const gitSource = (id: string) =>
      engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2)', [id, `/home/alice-example/${id}`]);

    const repolessSource = (id: string) =>
      engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, NULL)', [id]);

    const doctor = async () => ((await trustSourcesUnclaimedEntry.run({ engine } as unknown as DoctorContext)) as Check[])[0]!;

    const quiet = async <T>(fn: () => Promise<T>): Promise<{ value: T; out: string }> => {
      const log = console.log;
      const out: string[] = [];
      console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
      try { return { value: await fn(), out: out.join('\n') }; } finally { console.log = log; }
    };

    beforeAll(async () => {
      if (databaseUrl) ({ engine, close } = await isolatedPersistencePostgres(databaseUrl));
      else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      await engine.executeRaw('UPDATE config SET value = $2 WHERE key = $1', [WRITE_GATE_SCAN_BASELINE_KEY,
        JSON.stringify({ detector_version: 0, until: { pages: 1e12, facts: 1e12, takes: 1e12, timeline_entries: 1e12 } })]);
    }, 180_000);

    afterAll(async () => { await close?.(); });

    test('frontmatterTrustCaps, frontmatterTrustCapsSql, and ownerPageTrust match on synthesized_by variants and edge cases', async () => {
      const cases: Array<{ fm: Record<string, unknown>; expected: TrustTier[] }> = [
        { fm: { synthesized_by: 'synthesize_concepts' }, expected: ['agent_written'] },
        { fm: { synthesized_by: 'synthesize_concepts-v0.41' }, expected: ['agent_written'] },
        { fm: { synthesized_by: 'synthesize_concepts-v1' }, expected: ['agent_written'] },
        { fm: { synthesized_by: 'synthesize_concepts:v2' }, expected: ['agent_written'] },
        { fm: { synthesized_by: ' synthesize_concepts-v0.41 ' }, expected: ['agent_written'] },
        { fm: { synthesized_by: '\u2009synthesize_concepts-v0.41\u00a0' }, expected: ['agent_written'] },
        { fm: { synthesized_by: '\tsynthesize_concepts\n' }, expected: ['agent_written'] },
        { fm: { synthesized_by: 'synthesize_concepts-v0.41', trust_tier: 'user_confirmed' }, expected: ['user_confirmed', 'agent_written'] },
        { fm: { synthesized_by: 'synthesize_concepts-v0.41', trust_tier: 'external_untrusted' }, expected: ['external_untrusted', 'agent_written'] },
        { fm: { synthesized_by: 'synthesizeXconcepts-v0.41' }, expected: [] },
        { fm: { synthesized_by: 'synthesize-concepts' }, expected: [] },
        { fm: { synthesized_by: 'other' }, expected: [] },
        { fm: { synthesized_by: '' }, expected: [] },
        { fm: { synthesized_by: '   ' }, expected: [] },
        { fm: { synthesized_by: null }, expected: [] },
        { fm: { synthesized_by: 42 }, expected: [] },
        { fm: { synthesized_by: true }, expected: [] },
        { fm: { synthesized_by: ['synthesize_concepts-v0.41'] }, expected: [] },
        { fm: { synthesized_by: { phase: 'synthesize_concepts' } }, expected: [] },
      ];
      const sql = `SELECT LEAST(${frontmatterTrustCapsSql('v.fm').join(', ')}) AS r FROM (SELECT $1::text::jsonb AS fm) v`;
      for (const { fm, expected } of cases) {
        const tsCaps = frontmatterTrustCaps(fm);
        expect({ fm, tsCaps }).toEqual({ fm, tsCaps: expected });
        const expectedRank = expected.length ? Math.min(...expected.map(t => TRUST_TIER_RANK[t])) : null;
        const [row] = await engine.executeRaw<{ r: number | null }>(sql, [JSON.stringify(fm)]);
        expect({ fm, sqlRank: row!.r === null ? null : Number(row!.r) }).toEqual({ fm, sqlRank: expectedRank });
      }
      expect(ownerPageTrust({ frontmatter: { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41' }, channel: 'managed_sync' }).tier).toBe('agent_written');
      expect(ownerPageTrust({ frontmatter: { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41', trust_tier: 'user_confirmed' }, channel: 'managed_sync' }).tier).toBe('agent_written');
      expect(ownerPageTrust({ frontmatter: { type: 'concept' }, channel: 'managed_sync' }).tier).toBe('operator_curated');
    });

    test('claim-sources caps legacy synthesize_concepts* pages and child rows at agent_written while human pages claim as operator_curated (git-backed and repo-less)', async () => {
      for (const mode of ['git', 'repoless'] as const) {
        const src = `claim-${mode}`;
        if (mode === 'git') await gitSource(src);
        else await repolessSource(src);

        const exact = await page(src, 'concepts/exact', 'concept', { type: 'concept', synthesized_by: 'synthesize_concepts' });
        const v041 = await page(src, 'concepts/v041', 'concept', { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41' });
        const spaced = await page(src, 'concepts/spaced', 'concept', { type: 'concept', synthesized_by: ' \u2009synthesize_concepts:v2 ' });
        const forgedConfirmed = await page(src, 'concepts/forged', 'concept', { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41', trust_tier: 'user_confirmed' });
        const lowerExternal = await page(src, 'concepts/external', 'concept', { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41', trust_tier: 'external_untrusted' });
        const humanConcept = await page(src, 'concepts/human', 'concept', { type: 'concept' });
        const humanOtherSynth = await page(src, 'concepts/other', 'concept', { type: 'concept', synthesized_by: 'other' });
        const wildcardTrap = await page(src, 'concepts/wildcard', 'concept', { type: 'concept', synthesized_by: 'synthesizeXconcepts-v0.41' });
        const humanNote = await page(src, 'notes/plain', 'note', {});

        const synthFact = await fact(src, 'concepts/v041');
        const synthTake = await take(v041);
        const synthTimeline = await timeline(v041);
        const humanFact = await fact(src, 'concepts/human');
        const humanTake = await take(humanConcept);
        const humanTimeline = await timeline(humanConcept);

        // Dry-run projection agrees before any write.
        const listing = await listClaimSources(engine);
        const entry = listing.sources.find(s => s.id === src)!;
        expect(entry.claimable).toBe(true);
        expect(entry.local_path).toBe(mode === 'git' ? `/home/alice-example/${src}` : null);
        // 4 human pages + 3 human children = 7 operator_curated;
        // 4 agent_written concepts + 3 children = 7 agent_written; 1 external_untrusted concept.
        expect(entry.projected_if_claimed.operator_curated).toBe(7);
        expect(entry.projected_if_claimed.agent_written).toBe(7);
        expect(entry.projected_if_claimed.external_untrusted).toBe(1);
        expect(entry.projected_if_claimed.user_confirmed).toBe(0);

        await recordSourceClaims(engine, [src]);
        await liftClaimedSources(engine);

        expect({
          exact: (await tier('pages', exact)).t,
          v041: (await tier('pages', v041)).t,
          spaced: (await tier('pages', spaced)).t,
          forgedConfirmed: (await tier('pages', forgedConfirmed)).t,
          lowerExternal: (await tier('pages', lowerExternal)).t,
          humanConcept: (await tier('pages', humanConcept)).t,
          humanOtherSynth: (await tier('pages', humanOtherSynth)).t,
          wildcardTrap: (await tier('pages', wildcardTrap)).t,
          humanNote: (await tier('pages', humanNote)).t,
          synthFact: (await tier('facts', synthFact)).t,
          synthTake: (await tier('takes', synthTake)).t,
          synthTimeline: (await tier('timeline_entries', synthTimeline)).t,
          humanFact: (await tier('facts', humanFact)).t,
          humanTake: (await tier('takes', humanTake)).t,
          humanTimeline: (await tier('timeline_entries', humanTimeline)).t,
        }).toEqual({
          exact: 'agent_written',
          v041: 'agent_written',
          spaced: 'agent_written',
          forgedConfirmed: 'agent_written',
          lowerExternal: 'external_untrusted',
          humanConcept: 'operator_curated',
          humanOtherSynth: 'operator_curated',
          wildcardTrap: 'operator_curated',
          humanNote: 'operator_curated',
          synthFact: 'agent_written',
          synthTake: 'agent_written',
          synthTimeline: 'agent_written',
          humanFact: 'operator_curated',
          humanTake: 'operator_curated',
          humanTimeline: 'operator_curated',
        });
      }
    }, 120_000);

    test('trust backfill on unclaimed sources classifies legacy synthesize_concepts* pages as agent_written and leaves human pages unknown', async () => {
      await repolessSource('unclaimed-repoless');
      const synth = await page('unclaimed-repoless', 'concepts/unclaimed-synth', 'concept', { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41' });
      const synthBare = await page('unclaimed-repoless', 'concepts/unclaimed-bare', 'concept', { type: 'concept', synthesized_by: 'synthesize_concepts' });
      const synthChild = await timeline(synth);
      const wildcard = await page('unclaimed-repoless', 'concepts/unclaimed-wildcard', 'concept', { type: 'concept', synthesized_by: 'synthesizeXconcepts-v0.41' });
      const human = await page('unclaimed-repoless', 'notes/unclaimed-human', 'note', {});

      const dry = await runTrustBackfill(engine, { dryRun: true, sources: ['unclaimed-repoless'] });
      expect(dry.projected.agent_written).toBe(3);
      expect(dry.projected.unknown).toBe(2);

      await runTrustBackfill(engine, { sources: ['unclaimed-repoless'] });
      expect((await tier('pages', synth)).t).toBe('agent_written');
      expect((await tier('pages', synthBare)).t).toBe('agent_written');
      expect((await tier('timeline_entries', synthChild)).t).toBe('agent_written');
      expect((await tier('pages', wildcard)).t).toBe('unknown');
      expect((await tier('pages', human)).t).toBe('unknown');
    }, 120_000);

    test('claim-sources --relower lowers already-lifted legacy synthesize_concepts pages (including after ended claim) and doctor surfaces them', async () => {
      await gitSource('relower-active');
      await repolessSource('relower-ended');

      const lifted = await page('relower-active', 'concepts/already-lifted', 'concept', { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41' });
      const liftedChildFact = await fact('relower-active', 'concepts/already-lifted');
      const liftedChildTake = await take(lifted);
      const liftedChildTimeline = await timeline(lifted);
      const syncedConcept = await page('relower-active', 'concepts/synced', 'concept', { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41' });
      const confirmedConcept = await page('relower-active', 'concepts/confirmed', 'concept', { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41' });
      const human = await page('relower-active', 'concepts/human-curated', 'concept', { type: 'concept' });

      const endedLifted = await page('relower-ended', 'concepts/ended-lifted', 'concept', { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41' });
      const endedHuman = await page('relower-ended', 'notes/ended-human', 'note', {});

      await recordSourceClaims(engine, ['relower-active', 'relower-ended']);
      // Simulate pre-fix claim-sources lifting legacy synthesize_concepts pages to operator_curated.
      for (const id of [lifted, human, endedLifted, endedHuman]) await stamp('pages', id, 'operator_curated', 'trust_claim');
      await stamp('facts', liftedChildFact, 'operator_curated', 'trust_claim');
      await stamp('takes', liftedChildTake, 'operator_curated', 'trust_claim');
      await stamp('timeline_entries', liftedChildTimeline, 'operator_curated', 'trust_claim');
      await stamp('pages', syncedConcept, 'operator_curated', 'managed_sync');
      await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () =>
        tx.executeRaw(`UPDATE pages SET trust_tier = 'user_confirmed', write_origin = '{"channel":"trust_confirm"}'::jsonb WHERE id = $1`, [confirmedConcept])));
      await liftClaimedSources(engine);
      await quiet(() => runSetTrust(engine, ['relower-ended', 'agent_written']));

      // Active-claim relower preview and apply.
      const preview = await relowerClaimedRows(engine, { dryRun: true, sources: ['relower-active'] });
      expect(preview.rows).toBe(4);
      expect(preview.sample).toEqual([{ source_id: 'relower-active', slug: 'concepts/already-lifted', from: 'operator_curated', to: 'agent_written' }]);

      // Doctor detects both active and ended-claim relower candidates and names --source flags.
      const checkBefore = await doctor();
      expect(checkBefore.status).toBe('warn');
      expect(checkBefore.message).toContain(DRY_RUN);
      expect(checkBefore.message).toContain('--source relower-active');
      expect(checkBefore.message).toContain('--source relower-ended');

      const appliedActive = await relowerClaimedRows(engine, { sources: ['relower-active'] });
      expect({ ...appliedActive, mode: 'dry_run' }).toEqual(preview);
      expect(await tier('pages', lifted)).toEqual({ t: 'agent_written', c: 'trust_relower' });
      expect(await tier('facts', liftedChildFact)).toEqual({ t: 'agent_written', c: 'trust_relower' });
      expect(await tier('takes', liftedChildTake)).toEqual({ t: 'agent_written', c: 'trust_relower' });
      expect(await tier('timeline_entries', liftedChildTimeline)).toEqual({ t: 'agent_written', c: 'trust_relower' });
      expect(await tier('pages', syncedConcept)).toEqual({ t: 'operator_curated', c: 'managed_sync' });
      expect(await tier('pages', confirmedConcept)).toEqual({ t: 'user_confirmed', c: 'trust_confirm' });
      expect(await tier('pages', human)).toEqual({ t: 'operator_curated', c: 'trust_claim' });

      // Ended-claim relower via CLI with --source.
      const dryEnded = await quiet(() => runTrustClaimSources(engine, ['--relower', '--dry-run', '--source', 'relower-ended']));
      expect(dryEnded.out).toContain('Would lower 1 row(s)');
      expect(await tier('pages', endedLifted)).toEqual({ t: 'operator_curated', c: 'trust_claim' });
      const runEnded = await quiet(() => runTrustClaimSources(engine, ['--relower', '--source', 'relower-ended']));
      expect(runEnded.out).toContain('Lowered 1 row(s)');
      expect(await tier('pages', endedLifted)).toEqual({ t: 'agent_written', c: 'trust_relower' });
      expect(await tier('pages', endedHuman)).toEqual({ t: 'operator_curated', c: 'trust_claim' });

      expect((await relowerClaimedRows(engine, { dryRun: true, sources: ['relower-active', 'relower-ended'] })).rows).toBe(0);
    }, 120_000);

    test('backfill and claim never raise a post-baseline, derived, owner-decided, or lower-capped unknown synthesize_concepts page', async () => {
      await repolessSource('guard-unclaimed');
      await repolessSource('guard-claimed');

      // Legacy (within baseline) concepts with lower frontmatter caps, recorded derivation, or owner decision.
      const legacyLowerExternal = await page('guard-unclaimed', 'concepts/legacy-external', 'concept',
        { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41', trust_tier: 'external_untrusted' });
      const legacyLowerUnknown = await page('guard-unclaimed', 'concepts/legacy-unknown-marker', 'concept',
        { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41', trust_tier: 'unknown' });
      const legacyOwnerLowered = await page('guard-claimed', 'concepts/legacy-owner-lowered', 'concept',
        { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41' });
      await stamp('pages', legacyOwnerLowered, 'unknown', 'trust_lower');
      await engine.executeRaw(
        `UPDATE pages SET write_origin = '{"channel":"trust_lower","owner_decision":{"action":"lower","tier":"unknown"}}'::jsonb WHERE id = $1`,
        [legacyOwnerLowered]);
      const legacyDerivedAtom = await page('guard-claimed', 'atoms/legacy-unknown-atom', 'atom', {});
      const legacyDerivedConcept = await page('guard-claimed', 'concepts/legacy-derived', 'concept',
        { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41' });
      await engine.executeRaw(
        `INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id) VALUES('pages', $1::text, 'pages', $2::text, 'guard-claimed')`,
        [legacyDerivedConcept, legacyDerivedAtom]);
      const legacyGenuine = await page('guard-claimed', 'concepts/legacy-genuine', 'concept',
        { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41' });

      // Fix the legacy baseline ceiling right here so the next concept page is strictly post-baseline (current).
      const [{ max_id }] = await engine.executeRaw<{ max_id: number | string }>('SELECT COALESCE(MAX(id), 0) AS max_id FROM pages');
      const ceiling = Number(max_id);
      await engine.executeRaw('UPDATE config SET value = $2 WHERE key = $1', [WRITE_GATE_SCAN_BASELINE_KEY,
        JSON.stringify({ detector_version: 0, until: { pages: ceiling, facts: 1e12, takes: 1e12, timeline_entries: 1e12 } })]);

      try {
        // Current (post-baseline) concept published by the real classic writer from an unknown atom.
        const unknownAtom = await page('guard-unclaimed', 'atoms/current-unknown', 'atom', {});
        expect(unknownAtom).toBeGreaterThan(ceiling);
        await publishClassicConcept(
          engine, 'concepts/current-classic', 'guard-unclaimed',
          { synthesized_by: 'synthesize_concepts-v0.41', visibility: 'world', tier: 'T2' },
          'Synthesized from an unknown atom.', '',
          {
            writeThrough: false,
            members: ['atoms/current-unknown'],
            importPage: (markdown, tx) => importFromContent(tx ?? engine, 'concepts/current-classic', markdown, {
              noEmbed: true, sourceId: 'guard-unclaimed', preserveGateMarkers: true,
            }),
          },
        );
        const [{ id: currentClassicId }] = await engine.executeRaw<{ id: number }>(
          `SELECT id FROM pages WHERE source_id = 'guard-unclaimed' AND slug = 'concepts/current-classic'`);
        const currentClassic = Number(currentClassicId);
        expect(currentClassic).toBeGreaterThan(ceiling);
        expect((await tier('pages', currentClassic)).t).toBe('unknown');

        // Also a post-baseline concept with no write_origin (outside legacy cohort).
        const currentRaw = await page('guard-claimed', 'concepts/current-raw', 'concept',
          { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41' });
        expect(currentRaw).toBeGreaterThan(ceiling);

        // Dry-run preview and apply on unclaimed source must agree: lower-capped and current unknown concepts stay unknown (never raised).
        const dryUnclaimed = await runTrustBackfill(engine, { dryRun: true, sources: ['guard-unclaimed'] });
        expect(dryUnclaimed.projected.agent_written).toBe(0);
        expect(dryUnclaimed.projected.external_untrusted).toBe(0);
        expect(dryUnclaimed.projected.unknown).toBe(4); // legacyLowerExternal + legacyLowerUnknown + unknownAtom + currentClassic

        await runTrustBackfill(engine, { sources: ['guard-unclaimed'] });
        expect((await tier('pages', legacyLowerExternal)).t).toBe('unknown');
        expect((await tier('pages', legacyLowerUnknown)).t).toBe('unknown');
        expect((await tier('pages', currentClassic)).t).toBe('unknown');

        // Claiming guard-claimed lifts legacyGenuine to agent_written, never raises legacyDerivedConcept, legacyOwnerLowered, or currentRaw.
        const listing = await listClaimSources(engine);
        const claimedEntry = listing.sources.find(s => s.id === 'guard-claimed')!;
        expect(claimedEntry.projected_if_claimed.operator_curated).toBe(1); // legacyDerivedAtom
        expect(claimedEntry.projected_if_claimed.agent_written).toBe(1); // legacyGenuine
        expect(claimedEntry.projected_if_claimed.unknown).toBe(3); // legacyOwnerLowered + legacyDerivedConcept + currentRaw

        await recordSourceClaims(engine, ['guard-claimed']);
        await liftClaimedSources(engine);
        expect((await tier('pages', legacyGenuine)).t).toBe('agent_written');
        expect((await tier('pages', legacyOwnerLowered)).t).toBe('unknown');
        expect((await tier('pages', legacyDerivedConcept)).t).toBe('unknown');
        expect((await tier('pages', currentRaw)).t).toBe('unknown');
      } finally {
        await engine.executeRaw('UPDATE config SET value = $2 WHERE key = $1', [WRITE_GATE_SCAN_BASELINE_KEY,
          JSON.stringify({ detector_version: 0, until: { pages: 1e12, facts: 1e12, takes: 1e12, timeline_entries: 1e12 } })]);
      }
    }, 120_000);

    test('dryRun projected counts match apply when a recorded-derivation concept references a lowered input, and relower preserves recorded-unknown parent taint', async () => {
      await repolessSource('parity-claim');
      await repolessSource('relower-parent-unknown');

      // 1. A recorded-derivation concept stored at unknown references a legacy input that claim lowers to external_untrusted.
      // Dry-run projected counts (listClaimSources + runTrustBackfill --dry-run) must match post-apply tier counts exactly.
      const extInput = await page('parity-claim', 'clips/ext-input', 'note',
        { source_url: 'https://example.com/post', clipped_at: '2026-01-01T00:00:00Z' });
      const derivedConcept = await page('parity-claim', 'concepts/derived-from-ext', 'concept',
        { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41' });
      await engine.executeRaw(
        `INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id) VALUES('pages', $1::text, 'pages', $2::text, 'parity-claim')`,
        [derivedConcept, extInput]);

      const claimPreview = (await listClaimSources(engine)).sources.find(s => s.id === 'parity-claim')!;
      expect(claimPreview.projected_if_claimed.external_untrusted).toBe(1);
      expect(claimPreview.projected_if_claimed.unknown).toBe(1);

      await recordSourceClaims(engine, ['parity-claim']);
      const backfillPreview = await runTrustBackfill(engine, { dryRun: true, sources: ['parity-claim'] });
      expect(backfillPreview.projected.external_untrusted).toBe(1);
      expect(backfillPreview.projected.unknown).toBe(1);

      await liftClaimedSources(engine);
      const afterRows = await engine.executeRaw<{ trust_tier: TrustTier; n: number | string }>(
        `SELECT trust_tier, count(*) AS n FROM pages WHERE source_id = 'parity-claim' GROUP BY trust_tier`);
      const afterCounts = Object.fromEntries(afterRows.map(r => [r.trust_tier, Number(r.n)]));
      expect(afterCounts).toEqual({ external_untrusted: 1, unknown: 1 });
      expect((await tier('pages', extInput)).t).toBe('external_untrusted');
      expect((await tier('pages', derivedConcept)).t).toBe('unknown');

      // 2. A legacy concept on a claimed source was later lowered to unknown (recorded in DB write_origin, not frontmatter).
      // A previously claim-lifted fence fact on that concept must relower all the way to unknown, not stop at agent_written.
      const loweredConcept = await page('relower-parent-unknown', 'concepts/parent-lowered-unknown', 'concept',
        { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41' });
      const liftedFenceFact = await fact('relower-parent-unknown', 'concepts/parent-lowered-unknown');
      await recordSourceClaims(engine, ['relower-parent-unknown']);
      await stamp('pages', loweredConcept, 'unknown', 'derive:concepts');
      await stamp('facts', liftedFenceFact, 'operator_curated', 'trust_claim');
      await liftClaimedSources(engine);

      const preview = await relowerClaimedRows(engine, { dryRun: true, sources: ['relower-parent-unknown'] });
      expect(preview.rows).toBe(1);
      expect(preview.tables.find(t => t.table === 'facts')?.to.unknown).toBe(1);
      expect(preview.tables.find(t => t.table === 'facts')?.to.agent_written).toBe(0);

      const applied = await relowerClaimedRows(engine, { sources: ['relower-parent-unknown'] });
      expect({ ...applied, mode: 'dry_run' }).toEqual(preview);
      expect(await tier('facts', liftedFenceFact)).toEqual({ t: 'unknown', c: 'trust_relower' });
    }, 120_000);

    test('unclaimed backfill preserves lower-marker and post-baseline unknown ceilings against competing managed_file_import requests', async () => {
      await repolessSource('import-ceiling');
      const [inc] = await engine.executeRaw<{ i: string }>(`SELECT incarnation::text AS i FROM sources WHERE id = 'import-ceiling'`);
      const makeImportReq = async (slug: string) => {
        const [row] = await engine.executeRaw<{ id: string }>(`INSERT INTO persistence_requests
          (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent,
           intent_bytes, terminal_reservation, state, outcome)
          VALUES('local_cli', 'cli:example', gen_random_uuid(), 'put_page', 'import-ceiling', $1::uuid, $2, 'd',
            '{"version":1,"remote":false,"sourceId":"import-ceiling"}'::jsonb, '{"kind":"managed_file_import"}'::jsonb,
            1, 16384, 'committed', '{}'::jsonb) RETURNING id::text AS id`, [inc!.i, slug]);
        return row!.id;
      };
      const attachImportReq = async (pageId: number, slug: string) => {
        const reqId = await makeImportReq(slug);
        await engine.executeRaw('UPDATE pages SET revision_write_request_id = $2::uuid WHERE id = $1', [pageId, reqId]);
      };

      const legacyPlain = await page('import-ceiling', 'concepts/import-plain', 'concept',
        { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41' });
      const legacyUnknownMarker = await page('import-ceiling', 'concepts/import-unknown-marker', 'concept',
        { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41', trust_tier: 'unknown' });
      const legacyExternalMarker = await page('import-ceiling', 'concepts/import-external-marker', 'concept',
        { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41', trust_tier: 'external_untrusted' });
      await attachImportReq(legacyPlain, 'concepts/import-plain');
      await attachImportReq(legacyUnknownMarker, 'concepts/import-unknown-marker');
      await attachImportReq(legacyExternalMarker, 'concepts/import-external-marker');

      const [{ max_id }] = await engine.executeRaw<{ max_id: number | string }>('SELECT COALESCE(MAX(id), 0) AS max_id FROM pages');
      const ceiling = Number(max_id);
      await engine.executeRaw('UPDATE config SET value = $2 WHERE key = $1', [WRITE_GATE_SCAN_BASELINE_KEY,
        JSON.stringify({ detector_version: 0, until: { pages: ceiling, facts: 1e12, takes: 1e12, timeline_entries: 1e12 } })]);

      try {
        const postBaselineConcept = await page('import-ceiling', 'concepts/import-post-baseline', 'concept',
          { type: 'concept', synthesized_by: 'synthesize_concepts-v0.41' });
        expect(postBaselineConcept).toBeGreaterThan(ceiling);
        await attachImportReq(postBaselineConcept, 'concepts/import-post-baseline');

        const dry = await runTrustBackfill(engine, { dryRun: true, sources: ['import-ceiling'] });
        expect(dry.projected.operator_curated).toBe(0);
        expect(dry.projected.agent_written).toBe(1); // legacyPlain only
        expect(dry.projected.unknown).toBe(3); // legacyUnknownMarker + legacyExternalMarker + postBaselineConcept
        expect(dry.projected.external_untrusted).toBe(0);

        await runTrustBackfill(engine, { sources: ['import-ceiling'] });
        expect((await tier('pages', legacyPlain)).t).toBe('agent_written');
        expect((await tier('pages', legacyUnknownMarker)).t).toBe('unknown');
        expect((await tier('pages', legacyExternalMarker)).t).toBe('unknown');
        expect((await tier('pages', postBaselineConcept)).t).toBe('unknown');
      } finally {
        await engine.executeRaw('UPDATE config SET value = $2 WHERE key = $1', [WRITE_GATE_SCAN_BASELINE_KEY,
          JSON.stringify({ detector_version: 0, until: { pages: 1e12, facts: 1e12, takes: 1e12, timeline_entries: 1e12 } })]);
      }
    }, 120_000);
  });
}
