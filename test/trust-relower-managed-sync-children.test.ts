/**
 * #11217: `gbrain trust claim-sources --relower` must also lower child rows
 * (`facts`, `takes`, `timeline_entries`) whose `write_origin.channel` is
 * `managed_sync_import` when they sit above their lowered parent page (or a
 * derived page lowered during propagation), while preserving owner decisions,
 * never raising tiers, and leaving `pages` selection semantics unchanged.
 *
 * Runs against PGLite, and against Postgres when DATABASE_URL is set.
 * Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { liftClaimedSources, recordSourceClaims } from '../src/core/trust/claim.ts';
import { relowerClaimedRows } from '../src/core/trust/backfill.ts';
import { withTrustBackfill } from '../src/core/persistence/context.ts';
import { WRITE_GATE_SCAN_BASELINE_KEY } from '../src/core/write-gate-schema.ts';
import { trustSourcesUnclaimedEntry } from '../src/commands/doctor/checks/trust-sources-unclaimed.ts';
import type { Check } from '../src/commands/doctor.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

for (const kind of testBackends()) {
  describe(`#11217 relower includes managed_sync_import child rows (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (kind === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      // Keep baseline at 0 so post-ceiling managed_sync_import rows are exercised too.
      await engine.executeRaw('UPDATE config SET value = $2 WHERE key = $1', [
        WRITE_GATE_SCAN_BASELINE_KEY,
        JSON.stringify({ detector_version: 0, until: { pages: 1e12, facts: 0, takes: 0, timeline_entries: 0 } }),
      ]);
      await engine.executeRaw(`INSERT INTO sources(id, name, local_path) VALUES('own', 'own', '/home/alice-example/notes')`);
      await recordSourceClaims(engine, ['own']);
      await liftClaimedSources(engine);
    }, 120_000);

    afterAll(async () => {
      await close();
    });

    const tierOf = async (table: 'pages' | 'facts' | 'takes' | 'timeline_entries', id: number) =>
      (await engine.executeRaw<{ tier: string; channel: string | null }>(
        `SELECT trust_tier AS tier, write_origin->>'channel' AS channel FROM ${table} WHERE id = $1`,
        [id],
      ))[0]!;
    const originOf = async (table: 'pages' | 'facts' | 'takes' | 'timeline_entries', id: number) =>
      (await engine.executeRaw<{ origin: Record<string, unknown> | null }>(
        `SELECT write_origin AS origin FROM ${table} WHERE id = $1`,
        [id],
      ))[0]!.origin;

    test('lowers managed_sync_import facts, takes, and timeline_entries on a tool_observed page, skips owner_decision, never raises, and leaves managed_sync_import pages alone', async () => {
      const [loweredPage] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO pages(slug, type, title, compiled_truth, source_id, frontmatter)
          VALUES('notes/lowered', 'note', 'Lowered', 'Body.', 'own', '{"trust_tier":"tool_observed"}'::jsonb) RETURNING id`,
      );
      const [ownerPage] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO pages(slug, type, title, compiled_truth, source_id)
          VALUES('notes/owner', 'note', 'Owner', 'Body.', 'own') RETURNING id`,
      );
      const [syncedAtomPage] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO pages(slug, type, title, compiled_truth, source_id, frontmatter)
          VALUES('atoms/2026-10-01/synced', 'atom', 'Synced Atom', 'Body.', 'own',
            '{"type":"atom","extracted_by":"extract_atoms-v0.41.2.1","source_slug":"notes/owner"}'::jsonb) RETURNING id`,
      );

      const loweredPageId = Number(loweredPage!.id);
      const ownerPageId = Number(ownerPage!.id);
      const syncedAtomPageId = Number(syncedAtomPage!.id);

      const insertFact = async (slug: string, rowNum: number, claim: string) => Number((await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts(source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num)
          VALUES('own', $1, $2, 'fact', 'world', 'test', $1, $3) RETURNING id`,
        [slug, claim, rowNum],
      ))[0]!.id);
      const insertTake = async (pageId: number, rowNum: number, claim: string) => Number((await engine.executeRaw<{ id: number }>(
        `INSERT INTO takes(page_id, row_num, claim, kind, holder)
          VALUES($1, $2, $3, 'claim', 'alice-example') RETURNING id`,
        [pageId, rowNum, claim],
      ))[0]!.id);
      const insertTimeline = async (pageId: number, summary: string) => Number((await engine.executeRaw<{ id: number }>(
        `INSERT INTO timeline_entries(page_id, date, summary)
          VALUES($1, '2026-10-01', $2) RETURNING id`,
        [pageId, summary],
      ))[0]!.id);

      const plainFact = await insertFact('notes/lowered', 1, 'Synced fact above lowered page');
      const decidedFact = await insertFact('notes/lowered', 2, 'Owner confirmed fact');
      const alreadyLowFact = await insertFact('notes/owner', 1, 'Lower fact on owner page');
      const plainTake = await insertTake(loweredPageId, 1, 'Synced take above lowered page');
      const decidedTake = await insertTake(loweredPageId, 2, 'Owner confirmed take');
      const plainTimeline = await insertTimeline(loweredPageId, 'Synced timeline event above lowered page');
      const decidedTimeline = await insertTimeline(loweredPageId, 'Owner confirmed timeline event');

      await engine.transaction(tx => withTrustBackfill(tx, async () => {
        await tx.executeRaw(`UPDATE pages SET trust_tier = 'tool_observed', write_origin = '{"channel":"managed_sync_import"}'::jsonb WHERE id = $1`, [loweredPageId]);
        await tx.executeRaw(`UPDATE pages SET trust_tier = 'operator_curated', write_origin = '{"channel":"managed_sync_import"}'::jsonb WHERE id = $1`, [ownerPageId]);
        await tx.executeRaw(`UPDATE pages SET trust_tier = 'operator_curated', write_origin = '{"channel":"managed_sync_import"}'::jsonb WHERE id = $1`, [syncedAtomPageId]);

        await tx.executeRaw(`UPDATE facts SET trust_tier = 'operator_curated', write_origin = '{"channel":"managed_sync_import","request_id":"req-11217","source_uri":"notes/lowered.md"}'::jsonb WHERE id = $1`, [plainFact]);
        await tx.executeRaw(`UPDATE facts SET trust_tier = 'operator_curated', write_origin = '{"channel":"managed_sync_import","owner_decision":{"tier":"operator_curated"}}'::jsonb WHERE id = $1`, [decidedFact]);
        await tx.executeRaw(`UPDATE facts SET trust_tier = 'tool_observed', write_origin = '{"channel":"managed_sync_import"}'::jsonb WHERE id = $1`, [alreadyLowFact]);

        await tx.executeRaw(`UPDATE takes SET trust_tier = 'operator_curated', write_origin = '{"channel":"managed_sync_import"}'::jsonb WHERE id = $1`, [plainTake]);
        await tx.executeRaw(`UPDATE takes SET trust_tier = 'operator_curated', write_origin = '{"channel":"managed_sync_import","owner_decision":{"tier":"operator_curated"}}'::jsonb WHERE id = $1`, [decidedTake]);

        await tx.executeRaw(`UPDATE timeline_entries SET trust_tier = 'operator_curated', write_origin = '{"channel":"managed_sync_import"}'::jsonb WHERE id = $1`, [plainTimeline]);
        await tx.executeRaw(`UPDATE timeline_entries SET trust_tier = 'operator_curated', write_origin = '{"channel":"managed_sync_import","owner_decision":{"tier":"operator_curated"}}'::jsonb WHERE id = $1`, [decidedTimeline]);
      }));

      // Doctor surfaces the stranded managed_sync_import child rows too.
      const doctorBefore = ((await trustSourcesUnclaimedEntry.run({ engine } as never)) as Check[])[0]!;
      expect(doctorBefore.status).toBe('warn');
      expect(doctorBefore.message).toContain('gbrain trust claim-sources --relower');

      const preview = await relowerClaimedRows(engine, { dryRun: true, sources: ['own'] });
      expect(preview.rows).toBe(3);
      expect(preview.tables.map(t => [t.table, t.rows])).toEqual([
        ['pages', 0],
        ['facts', 1],
        ['takes', 1],
        ['timeline_entries', 1],
      ]);

      const applied = await relowerClaimedRows(engine, { sources: ['own'] });
      expect({ ...applied, mode: 'dry_run' }).toEqual(preview);

      // All three plain managed_sync_import child rows followed their tool_observed page and preserved import provenance.
      expect(await tierOf('facts', plainFact)).toEqual({ tier: 'tool_observed', channel: 'trust_relower' });
      expect(await originOf('facts', plainFact)).toEqual({
        channel: 'trust_relower',
        request_id: 'req-11217',
        source_uri: 'notes/lowered.md',
      });
      expect(await tierOf('takes', plainTake)).toEqual({ tier: 'tool_observed', channel: 'trust_relower' });
      expect(await tierOf('timeline_entries', plainTimeline)).toEqual({ tier: 'tool_observed', channel: 'trust_relower' });

      // Rows with owner_decision stay untouched.
      expect(await tierOf('facts', decidedFact)).toEqual({ tier: 'operator_curated', channel: 'managed_sync_import' });
      expect(await tierOf('takes', decidedTake)).toEqual({ tier: 'operator_curated', channel: 'managed_sync_import' });
      expect(await tierOf('timeline_entries', decidedTimeline)).toEqual({ tier: 'operator_curated', channel: 'managed_sync_import' });

      // Never raises a lower child row, and preserves page selection semantics (managed_sync_import page stays untouched).
      expect(await tierOf('facts', alreadyLowFact)).toEqual({ tier: 'tool_observed', channel: 'managed_sync_import' });
      expect(await tierOf('pages', syncedAtomPageId)).toEqual({ tier: 'operator_curated', channel: 'managed_sync_import' });

      // Rerun is a clean no-op and doctor clears.
      expect((await relowerClaimedRows(engine, { dryRun: true, sources: ['own'] })).rows).toBe(0);
      const doctorAfter = ((await trustSourcesUnclaimedEntry.run({ engine } as never)) as Check[])[0]!;
      expect(doctorAfter.status).toBe('ok');
    }, 120_000);

    test('lowers managed_sync_import child rows on a post-ceiling page explicitly imported at unknown', async () => {
      const [unknownPage] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO pages(slug, type, title, compiled_truth, source_id, frontmatter)
          VALUES('notes/explicit-unknown', 'note', 'Explicit Unknown', 'Body.', 'own', '{"trust_tier":"unknown"}'::jsonb) RETURNING id`,
      );
      const unknownPageId = Number(unknownPage!.id);
      const pageCeiling = unknownPageId - 1;
      await engine.setConfig(
        WRITE_GATE_SCAN_BASELINE_KEY,
        JSON.stringify({ until: { pages: pageCeiling, facts: 0, takes: 0, timeline_entries: 0 } }),
      );
      try {
        expect(unknownPageId).toBeGreaterThan(pageCeiling);
        const [childFact] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO facts(source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num)
            VALUES('own', 'notes/explicit-unknown', 'Child above explicit unknown page', 'fact', 'world', 'test', 'notes/explicit-unknown', 1) RETURNING id`,
        );
        const childFactId = Number(childFact!.id);

        await engine.transaction(tx => withTrustBackfill(tx, async () => {
          await tx.executeRaw(`UPDATE pages SET trust_tier = 'unknown', write_origin = '{"channel":"managed_sync_import","source_uri":"notes/explicit-unknown.md"}'::jsonb WHERE id = $1`, [unknownPageId]);
          await tx.executeRaw(`UPDATE facts SET trust_tier = 'operator_curated', write_origin = '{"channel":"managed_sync_import","source_uri":"notes/explicit-unknown.md"}'::jsonb WHERE id = $1`, [childFactId]);
        }));

        const preview = await relowerClaimedRows(engine, { dryRun: true, sources: ['own'] });
        expect(preview.rows).toBe(1);
        expect(preview.tables.find(t => t.table === 'facts')?.to.unknown).toBe(1);

        const applied = await relowerClaimedRows(engine, { sources: ['own'] });
        expect({ ...applied, mode: 'dry_run' }).toEqual(preview);
        expect(await tierOf('facts', childFactId)).toEqual({ tier: 'unknown', channel: 'trust_relower' });
        expect(await originOf('facts', childFactId)).toEqual({ channel: 'trust_relower', source_uri: 'notes/explicit-unknown.md' });
      } finally {
        await engine.setConfig(
          WRITE_GATE_SCAN_BASELINE_KEY,
          JSON.stringify({ detector_version: 0, until: { pages: 1e12, facts: 0, takes: 0, timeline_entries: 0 } }),
        );
      }
    }, 120_000);

    test('ordinary trust backfill dryRun matches apply for children of an unclassified managed_sync_import page at unknown', async () => {
      const { runTrustBackfill } = await import('../src/core/trust/backfill.ts');
      const [page] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO pages(slug, type, title, compiled_truth, source_id, frontmatter)
          VALUES('notes/backfill-parity', 'note', 'Backfill Parity', 'Body.', 'own', '{}'::jsonb) RETURNING id`,
      );
      const pageId = Number(page!.id);
      const [fact] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts(source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num)
          VALUES('own', 'notes/backfill-parity', 'Fact under unclassified managed_sync_import page', 'fact', 'world', 'test', 'notes/backfill-parity', 1) RETURNING id`,
      );
      const factId = Number(fact!.id);

      await engine.transaction(tx => withTrustBackfill(tx, async () => {
        await tx.executeRaw(`UPDATE pages SET trust_tier = 'unknown', write_origin = '{"channel":"managed_sync_import","source_uri":"notes/backfill-parity.md"}'::jsonb WHERE id = $1`, [pageId]);
        await tx.executeRaw(`UPDATE facts SET trust_tier = 'unknown', write_origin = '{"channel":"managed_sync_import","source_uri":"notes/backfill-parity.md"}'::jsonb WHERE id = $1`, [factId]);
      }));

      const preview = await runTrustBackfill(engine, { dryRun: true });
      const applied = await runTrustBackfill(engine);
      expect(applied.tables.find(t => t.table === 'facts')?.projected).toEqual(preview.tables.find(t => t.table === 'facts')?.projected);
      expect((await tierOf('facts', factId)).tier).toBe('operator_curated');
    }, 120_000);

    test('propagation pass lowers managed_sync_import child rows on a derived page lowered via derivation_inputs', async () => {
      const [inputAtom] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO pages(slug, type, title, compiled_truth, source_id, frontmatter)
          VALUES('atoms/2026-10-02/src', 'atom', 'Input Atom', 'Body.', 'own',
            '{"type":"atom","extracted_by":"extract_atoms-v0.41.2.1","source_slug":"notes/owner"}'::jsonb) RETURNING id`,
      );
      const [derivedPage] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO pages(slug, type, title, compiled_truth, source_id)
          VALUES('notes/derived-prop', 'note', 'Derived Page', 'Body.', 'own') RETURNING id`,
      );
      const inputAtomId = Number(inputAtom!.id);
      const derivedPageId = Number(derivedPage!.id);

      await engine.executeRaw(
        `INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id)
          VALUES('pages', $1::text, 'pages', $2::text)`,
        [derivedPageId, inputAtomId],
      );
      const [childTimeline] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO timeline_entries(page_id, date, summary)
          VALUES($1, '2026-10-02', 'Timeline on derived page') RETURNING id`,
        [derivedPageId],
      );
      const childTimelineId = Number(childTimeline!.id);

      await engine.transaction(tx => withTrustBackfill(tx, async () => {
        await tx.executeRaw(`UPDATE pages SET trust_tier = 'operator_curated', write_origin = '{"channel":"trust_claim"}'::jsonb WHERE id = $1`, [inputAtomId]);
        await tx.executeRaw(`UPDATE pages SET trust_tier = 'operator_curated', write_origin = '{"channel":"managed_sync_import"}'::jsonb WHERE id = $1`, [derivedPageId]);
        await tx.executeRaw(`UPDATE timeline_entries SET trust_tier = 'operator_curated', write_origin = '{"channel":"managed_sync_import"}'::jsonb WHERE id = $1`, [childTimelineId]);
      }));

      // Pass 0 lowers inputAtom -> propagation lowers derivedPage -> pass 1 must lower childTimeline in both preview and apply.
      const preview = await relowerClaimedRows(engine, { dryRun: true, sources: ['own'] });
      expect(preview.tables.find(t => t.table === 'pages')?.rows).toBe(1);
      expect(preview.tables.find(t => t.table === 'timeline_entries')?.rows).toBe(1);

      const applied = await relowerClaimedRows(engine, { sources: ['own'] });
      expect({ ...applied, mode: 'dry_run' }).toEqual(preview);
      expect(await tierOf('pages', derivedPageId)).toEqual({ tier: 'agent_written', channel: 'managed_sync_import' });
      expect(await tierOf('timeline_entries', childTimelineId)).toEqual({ tier: 'agent_written', channel: 'trust_relower' });
    }, 120_000);
  });
}
