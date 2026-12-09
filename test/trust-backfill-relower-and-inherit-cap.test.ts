/**
 * #11106 + #11023 (supersedes #11024):
 * 1. `trust_backfill`-classified (and previously `trust_relower`-ed) takes, timeline rows, and fenced facts
 *    follow a lowered parent page under `gbrain trust claim-sources --relower` (and doctor surfaces them),
 *    while preserving `owner_decision`, direct owner/sync provenance, and unlowered pages.
 * 2. Child rows (timeline entries, takes, fenced facts) inheriting a `user_confirmed` page's tier during
 *    `trust backfill` / `trust claim-sources` are capped at `operator_curated` (never `user_confirmed`),
 *    while unknown rows on an unknown unclaimed page remain `unknown` and lowering signals still apply.
 * 3. Database `trust_raise_refused` refusals surface as the registered `trust_raise_refused` consent error
 *    (exit 3), never `internal_error` (exit 1).
 *
 * Runs on PGLite and Postgres (test/postgres-unit-arms.txt). Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { countClaimLiftedRows, countLegacyUnknownBySource } from '../src/core/engine-sql/doctor-facts-trust.ts';
import { hasUnclaimedLegacySources, liftClaimedSources, listClaimSources, recordSourceClaims } from '../src/core/trust/claim.ts';
import { relowerClaimedRows, runTrustBackfill } from '../src/core/trust/backfill.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { trustRaiseRefusal } from '../src/core/trust/confirm.ts';
import { withTrustBackfill, withTrustPromotion, withWriteTrust } from '../src/core/persistence/context.ts';
import { WRITE_GATE_SCAN_BASELINE_KEY } from '../src/core/write-gate-schema.ts';
import { runSetTrust } from '../src/commands/sources-trust.ts';
import { runTrustClaimSources } from '../src/commands/trust-claim.ts';
import { reportTrustCliError } from '../src/commands/trust.ts';
import { trustSourcesUnclaimedEntry } from '../src/commands/doctor/checks/trust-sources-unclaimed.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { cliRenderContext, renderCliError, toAgentError } from '../src/core/agent-output.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import type { TrustTier } from '../src/core/trust/tier.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const DRY_RUN = 'gbrain trust claim-sources --relower --dry-run';

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`#11106 + #11023 trust backfill relower & inherited tier cap (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    const gitSource = (id: string) =>
      engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, $2)', [id, `/home/alice-example/${id}`]);

    const repolessSource = (id: string) =>
      engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES($1, $1, NULL)', [id]);

    const insertPage = async (source: string, slug: string, fm: object = {}) => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages(slug, type, title, compiled_truth, source_id, frontmatter)
        VALUES($1, 'note', 'Demo Note', 'Synthetic note for acme-example.', $2, $3::text::jsonb) RETURNING id`,
      [slug, source, JSON.stringify(fm)]))[0]!.id);

    const insertFact = async (source: string, slug: string | null, opts: { sourceTag?: string; fact?: string; rowNum?: number } = {}) =>
      Number((await engine.executeRaw<{ id: number }>(
        `INSERT INTO facts(source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num)
          VALUES($1, 'acme-example', $2, 'fact', 'world', $3, $4, $5) RETURNING id`,
        [source, opts.fact ?? 'Acme fact', opts.sourceTag ?? 'manual', slug, opts.rowNum ?? 1]))[0]!.id);

    const insertTake = async (pageId: number, rowNum = 1, sourceTag = 'manual') => Number((await engine.executeRaw<{ id: number }>(
      `INSERT INTO takes(page_id, row_num, claim, kind, holder, weight, source)
        VALUES($1, $2, $3, 'take', 'brain', 0.5, $4) RETURNING id`,
      [pageId, rowNum, `Take ${rowNum}`, sourceTag]))[0]!.id);

    const insertTimeline = async (pageId: number, date = '2026-09-07', summary = 'Timeline event') =>
      Number((await engine.executeRaw<{ id: number }>(
        `INSERT INTO timeline_entries(page_id, date, source, summary)
          VALUES($1, $2, 'notes', $3) RETURNING id`,
        [pageId, date, summary]))[0]!.id);

    const stateOf = async (table: 'pages' | 'facts' | 'takes' | 'timeline_entries', id: number) =>
      (await engine.executeRaw<{ t: string; c: string | null; decided: string | null }>(
        `SELECT trust_tier AS t, write_origin->>'channel' AS c, write_origin->'owner_decision'->>'tier' AS decided
          FROM ${table} WHERE id = $1`, [id]))[0]!;

    const stamp = (table: 'pages' | 'facts' | 'takes' | 'timeline_entries', id: number, to: TrustTier, channel: string) =>
      engine.transaction(tx => withTrustBackfill(tx, () => tx.executeRaw(
        `UPDATE ${table} SET trust_tier = $2, write_origin = $3::text::jsonb WHERE id = $1`,
        [id, to, JSON.stringify({ channel })])));

    const promote = (table: 'pages' | 'facts' | 'takes' | 'timeline_entries', id: number, to: TrustTier, origin: object) =>
      engine.transaction(tx => withTrustPromotion(tx, to, () => tx.executeRaw(
        `UPDATE ${table} SET trust_tier = $2, write_origin = $3::text::jsonb WHERE id = $1`,
        [id, to, JSON.stringify(origin)])));

    const doctor = async () => ((await trustSourcesUnclaimedEntry.run({ engine } as unknown as DoctorContext)) as Check[])[0]!;

    const quiet = async <T>(fn: () => Promise<T>): Promise<{ value: T; out: string }> => {
      const log = console.log;
      const out: string[] = [];
      console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
      try { return { value: await fn(), out: out.join('\n') }; } finally { console.log = log; }
    };

    const setBaseline = (until: { pages: number; facts: number; takes: number; timeline_entries: number }) =>
      engine.executeRaw('UPDATE config SET value = $2 WHERE key = $1', [
        WRITE_GATE_SCAN_BASELINE_KEY,
        JSON.stringify({ detector_version: 0, until }),
      ]);

    const resetOpenBaseline = () => setBaseline({ pages: 1e12, facts: 1e12, takes: 1e12, timeline_entries: 1e12 });

    beforeAll(async () => {
      if (backend === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(databaseUrl!));
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      await resetOpenBaseline();
    }, 120_000);

    afterAll(async () => {
      await close();
    });

    test('#11106: trust_backfill takes, timeline rows, and fenced facts lower with their parent page under --relower (git-backed and repo-less)', async () => {
      await gitSource('demo-git');
      await repolessSource('demo-repoless');
      await recordSourceClaims(engine, ['demo-git', 'demo-repoless']);

      const gitPage = await insertPage('demo-git', 'notes/demo-page');
      const gitTake = await insertTake(gitPage, 1);
      const gitTimeline = await insertTimeline(gitPage, '2026-09-07', 'Git note timeline');
      const gitFact = await insertFact('demo-git', 'notes/demo-page');
      const untouchedPage = await insertPage('demo-git', 'notes/untouched');
      const untouchedTake = await insertTake(untouchedPage, 1);

      const repolessPage = await insertPage('demo-repoless', 'notes/repoless-page');
      const repolessTake = await insertTake(repolessPage, 1);
      const repolessTimeline = await insertTimeline(repolessPage, '2026-09-08', 'Repoless timeline');

      // Global trust backfill classifies legacy rows on claimed sources with channel = 'trust_backfill'.
      await runTrustBackfill(engine, { log: () => {} });
      await liftClaimedSources(engine);
      expect(await stateOf('pages', gitPage)).toMatchObject({ t: 'operator_curated', c: 'trust_backfill' });
      expect(await stateOf('takes', gitTake)).toMatchObject({ t: 'operator_curated', c: 'trust_backfill' });
      expect(await stateOf('timeline_entries', gitTimeline)).toMatchObject({ t: 'operator_curated', c: 'trust_backfill' });
      expect(await stateOf('facts', gitFact)).toMatchObject({ t: 'operator_curated', c: 'trust_backfill' });
      expect(await stateOf('takes', repolessTake)).toMatchObject({ t: 'operator_curated', c: 'trust_backfill' });
      expect(await stateOf('timeline_entries', repolessTimeline)).toMatchObject({ t: 'operator_curated', c: 'trust_backfill' });

      // Lower both parent pages to agent_written (e.g. lower-only frontmatter marker + managed sync).
      for (const id of [gitPage, repolessPage]) {
        await engine.transaction(tx => withWriteTrust(tx, { tier: 'agent_written', origin: { channel: 'managed_sync' } }, () =>
          tx.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"trust_tier":"agent_written"}'::jsonb WHERE id = $1`, [id])));
      }
      expect(await stateOf('pages', gitPage)).toMatchObject({ t: 'agent_written', c: 'managed_sync' });
      expect(await stateOf('pages', repolessPage)).toMatchObject({ t: 'agent_written', c: 'managed_sync' });

      // Doctor detects the elevated trust_backfill child rows and guides --relower.
      const checkBefore = await doctor();
      expect(checkBefore.status).toBe('warn');
      expect(checkBefore.message).toContain(DRY_RUN);
      expect(checkBefore.fix?.argv).toEqual(['gbrain', 'trust', 'claim-sources', '--relower']);

      // Dry run is strictly read-only and predicts the exact child rows to lower.
      const preview = await relowerClaimedRows(engine, { dryRun: true, sources: ['demo-git'] });
      expect(preview.rows).toBe(3);
      expect(preview.tables.find(t => t.table === 'facts')?.to.agent_written).toBe(1);
      expect(preview.tables.find(t => t.table === 'takes')?.to.agent_written).toBe(1);
      expect(preview.tables.find(t => t.table === 'timeline_entries')?.to.agent_written).toBe(1);
      expect((await stateOf('takes', gitTake)).t).toBe('operator_curated');

      // Apply on demo-git matches preview.
      const applied = await relowerClaimedRows(engine, { sources: ['demo-git'] });
      expect({ ...applied, mode: 'dry_run' }).toEqual(preview);
      expect(await stateOf('facts', gitFact)).toMatchObject({ t: 'agent_written', c: 'trust_relower' });
      expect(await stateOf('takes', gitTake)).toMatchObject({ t: 'agent_written', c: 'trust_relower' });
      expect(await stateOf('timeline_entries', gitTimeline)).toMatchObject({ t: 'agent_written', c: 'trust_relower' });
      expect(await stateOf('takes', untouchedTake)).toMatchObject({ t: 'operator_curated', c: 'trust_backfill' });

      // Apply on repo-less source via CLI handler.
      const cliDry = await quiet(() => runTrustClaimSources(engine, ['--relower', '--dry-run', '--source', 'demo-repoless']));
      expect(cliDry.out).toContain('Would lower 2 row(s)');
      const cliRun = await quiet(() => runTrustClaimSources(engine, ['--relower', '--source', 'demo-repoless']));
      expect(cliRun.out).toContain('Lowered 2 row(s)');
      expect(await stateOf('takes', repolessTake)).toMatchObject({ t: 'agent_written', c: 'trust_relower' });
      expect(await stateOf('timeline_entries', repolessTimeline)).toMatchObject({ t: 'agent_written', c: 'trust_relower' });

      // countClaimLiftedRows matches relowerableSql (trust_claim, trust_backfill, trust_relower without owner_decision).
      const rawRead = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => engine.executeRaw<T>(sql, params);
      expect(await countClaimLiftedRows(rawRead, 'takes')).toBeGreaterThanOrEqual(3);
      expect(await countClaimLiftedRows(rawRead, 'timeline_entries')).toBeGreaterThanOrEqual(2);
      expect(await countClaimLiftedRows(rawRead, 'facts')).toBeGreaterThanOrEqual(1);

      // Idempotent rerun finds nothing and doctor turns ok.
      expect((await relowerClaimedRows(engine, { dryRun: true, sources: ['demo-git', 'demo-repoless'] })).rows).toBe(0);
      expect((await doctor()).status).toBe('ok');
    }, 120_000);

    test('#11106: subsequent lowering to external_untrusted, lowering to unknown, and derivation propagation all follow', async () => {
      await repolessSource('demo-cascade');
      await recordSourceClaims(engine, ['demo-cascade']);
      const pageA = await insertPage('demo-cascade', 'notes/cascade-a');
      const takeA = await insertTake(pageA, 1);
      const timelineA = await insertTimeline(pageA, '2026-09-09', 'Cascade timeline');
      const pageB = await insertPage('demo-cascade', 'notes/cascade-b');
      const takeB = await insertTake(pageB, 1);
      const timelineB = await insertTimeline(pageB, '2026-09-10', 'Unknown parent timeline');
      const derivedFact = await insertFact('demo-cascade', null, { fact: 'Derived from takeA' });

      await runTrustBackfill(engine, { log: () => {} });
      await liftClaimedSources(engine);
      await stamp('facts', derivedFact, 'operator_curated', 'managed_sync');
      await engine.executeRaw(
        `INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id)
          VALUES('facts', $1::text, 'takes', $2::text, 'demo-cascade')`, [derivedFact, takeA]);

      // First lowering: pageA -> agent_written; pageB -> unknown (plain page with no lowering frontmatter).
      await engine.executeRaw(
        `UPDATE pages SET trust_tier = 'agent_written', write_origin = '{"channel":"managed_sync"}'::jsonb WHERE id = $1`, [pageA]);
      await engine.executeRaw(
        `UPDATE pages SET trust_tier = 'unknown', write_origin = '{"channel":"owner:lower","owner_decision":{"tier":"unknown"}}'::jsonb WHERE id = $1`, [pageB]);

      const first = await relowerClaimedRows(engine, { sources: ['demo-cascade'] });
      expect(first.rows).toBe(4);
      expect(await stateOf('takes', takeA)).toMatchObject({ t: 'agent_written', c: 'trust_relower' });
      expect(await stateOf('timeline_entries', timelineA)).toMatchObject({ t: 'agent_written', c: 'trust_relower' });
      expect(await stateOf('takes', takeB)).toMatchObject({ t: 'unknown', c: 'trust_relower' });
      expect(await stateOf('timeline_entries', timelineB)).toMatchObject({ t: 'unknown', c: 'trust_relower' });
      // Derived fact followed takeA through propagateTierLowering.
      expect((await stateOf('facts', derivedFact)).t).toBe('agent_written');

      // Second lowering: pageA drops further from agent_written -> external_untrusted; already-relowered rows follow.
      await engine.executeRaw(
        `UPDATE pages SET trust_tier = 'external_untrusted', write_origin = '{"channel":"managed_sync"}'::jsonb WHERE id = $1`, [pageA]);
      const secondPreview = await relowerClaimedRows(engine, { dryRun: true, sources: ['demo-cascade'] });
      expect(secondPreview.rows).toBe(2);
      const second = await relowerClaimedRows(engine, { sources: ['demo-cascade'] });
      expect({ ...second, mode: 'dry_run' }).toEqual(secondPreview);
      expect(await stateOf('takes', takeA)).toMatchObject({ t: 'external_untrusted', c: 'trust_relower' });
      expect(await stateOf('timeline_entries', timelineA)).toMatchObject({ t: 'external_untrusted', c: 'trust_relower' });
      expect((await stateOf('facts', derivedFact)).t).toBe('external_untrusted');
      expect((await relowerClaimedRows(engine, { dryRun: true, sources: ['demo-cascade'] })).rows).toBe(0);
    }, 120_000);

    test('#11106: preserves owner_decision, explicit sync provenance, ended-claim scoping, and works on a managed brain', async () => {
      await gitSource('demo-guard');
      await repolessSource('demo-ended');
      await recordSourceClaims(engine, ['demo-guard', 'demo-ended']);

      const page = await insertPage('demo-guard', 'notes/guarded');
      const bfTakeLower = await insertTake(page, 1);
      const bfTakeConfirmed = await insertTake(page, 2);
      const bfTakeOwnerDecided = await insertTake(page, 3);
      const syncedTake = await insertTake(page, 4);
      const bfFactConfirmed = await insertFact('demo-guard', 'notes/guarded', { fact: 'Confirmed fact' });
      const syncedTimeline = await insertTimeline(page, '2026-09-11', 'Synced timeline');

      const endedPage = await insertPage('demo-ended', 'notes/ended-page');
      const endedTake = await insertTake(endedPage, 1);
      const endedTimeline = await insertTimeline(endedPage, '2026-09-12', 'Ended timeline');

      await runTrustBackfill(engine, { log: () => {} });
      await liftClaimedSources(engine);

      // Owner confirms bfTakeConfirmed and bfFactConfirmed; records an owner_decision on bfTakeOwnerDecided.
      expect(await setRowTier(engine, { table: 'takes', id: bfTakeConfirmed, sourceId: 'demo-guard', tier: 'user_confirmed', ceiling: 'user_confirmed' })).toBe(true);
      expect(await setRowTier(engine, { table: 'facts', id: bfFactConfirmed, sourceId: 'demo-guard', tier: 'user_confirmed', ceiling: 'user_confirmed' })).toBe(true);
      expect(await setRowTier(engine, { table: 'takes', id: bfTakeOwnerDecided, sourceId: 'demo-guard', tier: 'operator_curated', note: { action: 'keep' } })).toBe(true);
      // Direct owner-sync rows carry explicit non-backfill channels.
      await stamp('takes', syncedTake, 'operator_curated', 'managed_sync');
      await stamp('timeline_entries', syncedTimeline, 'operator_curated', 'sync');

      // Lower both parent pages to agent_written, and end claim on demo-ended.
      for (const id of [page, endedPage]) {
        await engine.executeRaw(
          `UPDATE pages SET trust_tier = 'agent_written', write_origin = '{"channel":"managed_sync"}'::jsonb WHERE id = $1`, [id]);
      }
      await quiet(() => runSetTrust(engine, ['demo-ended', 'agent_written']));

      // Without --source, ended source is skipped; only bfTakeLower in demo-guard is relowered (under managed mode too).
      await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
      try {
        const preview = await relowerClaimedRows(engine, { dryRun: true, sources: ['demo-guard'] });
        expect(preview.rows).toBe(1);
        const applied = await relowerClaimedRows(engine, { sources: ['demo-guard'] });
        expect({ ...applied, mode: 'dry_run' }).toEqual(preview);
      } finally {
        await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      }

      expect(await stateOf('takes', bfTakeLower)).toMatchObject({ t: 'agent_written', c: 'trust_relower' });
      expect(await stateOf('takes', bfTakeConfirmed)).toMatchObject({ t: 'user_confirmed', decided: 'user_confirmed' });
      expect(await stateOf('facts', bfFactConfirmed)).toMatchObject({ t: 'user_confirmed', decided: 'user_confirmed' });
      expect(await stateOf('takes', bfTakeOwnerDecided)).toMatchObject({ t: 'operator_curated', decided: 'operator_curated' });
      expect(await stateOf('takes', syncedTake)).toMatchObject({ t: 'operator_curated', c: 'managed_sync' });
      expect(await stateOf('timeline_entries', syncedTimeline)).toMatchObject({ t: 'operator_curated', c: 'sync' });
      expect(await stateOf('takes', endedTake)).toMatchObject({ t: 'operator_curated', c: 'trust_backfill' });

      // With --source demo-ended, ended-claim trust_backfill rows also lower cleanly.
      const checkEnded = await doctor();
      expect(checkEnded.status).toBe('warn');
      expect(checkEnded.message).toContain('--source demo-ended');
      const appliedEnded = await relowerClaimedRows(engine, { sources: ['demo-ended'] });
      expect(appliedEnded.rows).toBe(2);
      expect(await stateOf('takes', endedTake)).toMatchObject({ t: 'agent_written', c: 'trust_relower' });
      expect(await stateOf('timeline_entries', endedTimeline)).toMatchObject({ t: 'agent_written', c: 'trust_relower' });
      expect((await doctor()).status).toBe('ok');
    }, 120_000);

    test.skipIf(backend !== 'postgres')('#11106: concurrent owner confirmation on a trust_backfill row survives relower', async () => {
      await repolessSource('demo-race');
      await recordSourceClaims(engine, ['demo-race']);
      const page = await insertPage('demo-race', 'notes/race-page');
      const take = await insertTake(page, 1);
      await runTrustBackfill(engine, { log: () => {} });
      await liftClaimedSources(engine);
      await engine.executeRaw(
        `UPDATE pages SET trust_tier = 'agent_written', write_origin = '{"channel":"managed_sync"}'::jsonb WHERE id = $1`, [page]);

      let release!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      let locked!: () => void;
      const holdsRow = new Promise<void>(resolve => { locked = resolve; });
      const confirm = engine.transaction(async tx => {
        expect(await setRowTier(tx, { table: 'takes', id: take, sourceId: 'demo-race', tier: 'user_confirmed', ceiling: 'user_confirmed' })).toBe(true);
        locked();
        await released;
      });
      await holdsRow;
      const relower = relowerClaimedRows(engine, { sources: ['demo-race'] });
      await new Promise(resolve => setTimeout(resolve, 1_000));
      release();
      await confirm;
      const relowerReport = await relower;
      expect(relowerReport.rows).toBe(0);
      expect(await stateOf('takes', take)).toMatchObject({ t: 'user_confirmed', decided: 'user_confirmed' });
    }, 120_000);

    test('#11023: timeline, takes, and fenced facts inheriting a user_confirmed page cap at operator_curated (legacy and post-ceiling, claimed and unclaimed)', async () => {
      await gitSource('cap-claimed');
      await repolessSource('cap-unclaimed');

      const claimedConfirmedPage = await insertPage('cap-claimed', 'notes/confirmed-claimed');
      const unclaimedConfirmedPage = await insertPage('cap-unclaimed', 'notes/confirmed-unclaimed');
      const unclaimedUnknownPage = await insertPage('cap-unclaimed', 'notes/unknown-unclaimed');

      await promote('pages', claimedConfirmedPage, 'user_confirmed', { channel: 'owner:confirm', owner_decision: { tier: 'user_confirmed' } });
      await promote('pages', unclaimedConfirmedPage, 'user_confirmed', { channel: 'owner:confirm', owner_decision: { tier: 'user_confirmed' } });

      // Legacy rows (at or below the baseline ceiling).
      const legacyTimeline = await insertTimeline(claimedConfirmedPage, '2026-08-01', 'Legacy timeline on confirmed page');
      const legacyTake = await insertTake(claimedConfirmedPage, 1);
      const legacyFact = await insertFact('cap-claimed', 'notes/confirmed-claimed', { fact: 'Legacy fenced fact' });
      const alreadyConfirmedTimeline = await insertTimeline(claimedConfirmedPage, '2026-08-02', 'Already confirmed timeline');
      await promote('timeline_entries', alreadyConfirmedTimeline, 'user_confirmed', { channel: 'owner:confirm', owner_decision: { tier: 'user_confirmed' } });

      // Pin the scan baseline here so the next rows are strictly post-ceiling (the exact #11023 trigger on claimed sources).
      const maxId = async (table: string) => Number((await engine.executeRaw<{ m: number | string }>(`SELECT COALESCE(MAX(id), 0) AS m FROM ${table}`))[0]!.m);
      await setBaseline({
        pages: await maxId('pages'),
        facts: await maxId('facts'),
        takes: await maxId('takes'),
        timeline_entries: await maxId('timeline_entries'),
      });

      try {
        // Post-ceiling unknown rows on claimed user_confirmed page (claimTerm is NULL -> relies solely on pageTaint!).
        const postCeilingTimeline = await insertTimeline(claimedConfirmedPage, '2026-09-01', 'Post-ceiling timeline on confirmed page');
        const postCeilingTake = await insertTake(claimedConfirmedPage, 2);
        const postCeilingFact = await insertFact('cap-claimed', 'notes/confirmed-claimed', { fact: 'Post-ceiling fenced fact', rowNum: 2 });
        const proposedTake = await insertTake(claimedConfirmedPage, 3, 'take_proposals#42');

        // Unknown rows on unclaimed user_confirmed page + unknown row on unclaimed unknown page.
        const unclaimedTimeline = await insertTimeline(unclaimedConfirmedPage, '2026-09-02', 'Unclaimed confirmed timeline');
        const unclaimedTake = await insertTake(unclaimedConfirmedPage, 1);
        const unclaimedFact = await insertFact('cap-unclaimed', 'notes/confirmed-unclaimed', { fact: 'Unclaimed confirmed fact' });
        const unknownParentTimeline = await insertTimeline(unclaimedUnknownPage, '2026-09-03', 'Unknown parent timeline');

        // 1. Dry run on cap-claimed projects only the 1 pre-existing user_confirmed timeline row (0 newly promoted).
        await recordSourceClaims(engine, ['cap-claimed']);
        const dryClaimed = await runTrustBackfill(engine, { dryRun: true, sources: ['cap-claimed'] });
        const dryTimeline = dryClaimed.tables.find(t => t.table === 'timeline_entries')!;
        expect(dryTimeline.current!.user_confirmed).toBe(1);
        expect(dryTimeline.projected.user_confirmed).toBe(1);
        expect(dryTimeline.projected.operator_curated).toBe(2);
        expect(dryClaimed.tables.find(t => t.table === 'takes')!.projected).toMatchObject({
          user_confirmed: 0, operator_curated: 2, agent_written: 1,
        });
        expect(dryClaimed.tables.find(t => t.table === 'facts')!.projected).toMatchObject({
          user_confirmed: 0, operator_curated: 2,
        });

        // 2. Claim lift completes cleanly without aborting with trust_raise_refused (also verified on a managed brain).
        await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
        try {
          await liftClaimedSources(engine);
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        }
        expect((await stateOf('timeline_entries', legacyTimeline)).t).toBe('operator_curated');
        expect((await stateOf('timeline_entries', postCeilingTimeline)).t).toBe('operator_curated');
        expect((await stateOf('timeline_entries', alreadyConfirmedTimeline)).t).toBe('user_confirmed');
        expect((await stateOf('takes', legacyTake)).t).toBe('operator_curated');
        expect((await stateOf('takes', postCeilingTake)).t).toBe('operator_curated');
        expect((await stateOf('takes', proposedTake)).t).toBe('agent_written');
        expect((await stateOf('facts', legacyFact)).t).toBe('operator_curated');
        expect((await stateOf('facts', postCeilingFact)).t).toBe('operator_curated');

        // 3. Unclaimed source: user_confirmed page caps children at operator_curated; unknown page leaves child unknown (no LEAST(5, NULL) elevation).
        const dryUnclaimed = await runTrustBackfill(engine, { dryRun: true, sources: ['cap-unclaimed'] });
        expect(dryUnclaimed.tables.find(t => t.table === 'timeline_entries')!.projected).toMatchObject({
          user_confirmed: 0, operator_curated: 1, unknown: 1,
        });
        expect(dryUnclaimed.tables.find(t => t.table === 'takes')!.projected).toMatchObject({
          user_confirmed: 0, operator_curated: 1,
        });
        expect(dryUnclaimed.tables.find(t => t.table === 'facts')!.projected).toMatchObject({
          user_confirmed: 0, operator_curated: 1,
        });

        await runTrustBackfill(engine, { sources: ['cap-unclaimed'], log: () => {} });
        expect((await stateOf('timeline_entries', unclaimedTimeline)).t).toBe('operator_curated');
        expect((await stateOf('takes', unclaimedTake)).t).toBe('operator_curated');
        expect((await stateOf('facts', unclaimedFact)).t).toBe('operator_curated');
        expect((await stateOf('timeline_entries', unknownParentTimeline)).t).toBe('unknown');

        // Raising fenced facts / takes queues page projection rebuilds so chunk fence markers refresh.
        const queued = await engine.executeRaw<{ slug: string; reason: string }>(
          `SELECT slug, reason FROM page_projection_jobs WHERE slug = ANY($1::text[]) ORDER BY slug`,
          [['notes/confirmed-claimed', 'notes/confirmed-unclaimed']]);
        expect(queued).toEqual([
          { slug: 'notes/confirmed-claimed', reason: 'trust_tier_changed' },
          { slug: 'notes/confirmed-unclaimed', reason: 'trust_tier_changed' },
        ]);
      } finally {
        await resetOpenBaseline();
      }
    }, 120_000);

    test('#11106: unclassified unknown pages (unclaimed or post-ceiling) never oscillate between backfill and relower, and explicitly lowered unknown rows stay unknown across backfill', async () => {
      await repolessSource('unclaimed-fixedpoint');
      await gitSource('claimed-fixedpoint');
      await recordSourceClaims(engine, ['claimed-fixedpoint']);

      // 1. Unclaimed source: plain unknown page (write_origin NULL) + take with agent signal.
      const unclaimedPage = await insertPage('unclaimed-fixedpoint', 'notes/unclaimed-plain');
      const unclaimedTake = await insertTake(unclaimedPage, 1, 'take_proposals#42');

      // 2. Claimed source: legacy page + backfilled take that will be explicitly lowered to unknown.
      const loweredPage = await insertPage('claimed-fixedpoint', 'notes/lowered-to-unknown');
      const loweredTake = await insertTake(loweredPage, 1);

      // Pin ceiling so the next page on claimed-fixedpoint is post-ceiling and unclassified (unknown, write_origin NULL).
      const maxId = async (table: string) => Number((await engine.executeRaw<{ m: number | string }>(`SELECT COALESCE(MAX(id), 0) AS m FROM ${table}`))[0]!.m);
      await setBaseline({
        pages: await maxId('pages'),
        facts: await maxId('facts'),
        takes: await maxId('takes'),
        timeline_entries: await maxId('timeline_entries'),
      });

      try {
        const postCeilingPage = await insertPage('claimed-fixedpoint', 'notes/post-ceiling-plain');
        const postCeilingTake = await insertTake(postCeilingPage, 1, 'take_proposals#99');

        await runTrustBackfill(engine, { log: () => {} });
        await liftClaimedSources(engine);
        expect(await stateOf('pages', unclaimedPage)).toMatchObject({ t: 'unknown', c: null });
        expect(await stateOf('takes', unclaimedTake)).toMatchObject({ t: 'agent_written', c: 'trust_backfill' });
        expect(await stateOf('pages', postCeilingPage)).toMatchObject({ t: 'unknown', c: null });
        expect(await stateOf('takes', postCeilingTake)).toMatchObject({ t: 'agent_written', c: 'trust_backfill' });
        expect(await stateOf('takes', loweredTake)).toMatchObject({ t: 'operator_curated', c: 'trust_backfill' });

        // Unclassified unknown pages must NOT trigger relower or a relower doctor fix.
        expect((await relowerClaimedRows(engine, { dryRun: true, sources: ['unclaimed-fixedpoint', 'claimed-fixedpoint'] })).rows).toBe(0);
        const doc = await doctor();
        expect(doc.message).not.toContain('rank above their own signals or parent page');

        // Explicitly lower loweredPage to unknown (owner_decision), then relower loweredTake to unknown.
        await engine.executeRaw(
          `UPDATE pages SET trust_tier = 'unknown', write_origin = '{"channel":"owner:lower","owner_decision":{"tier":"unknown"}}'::jsonb WHERE id = $1`, [loweredPage]);
        const relPreview = await relowerClaimedRows(engine, { dryRun: true, sources: ['claimed-fixedpoint'] });
        expect(relPreview.rows).toBe(1);
        expect(relPreview.tables.find(t => t.table === 'takes')?.to.unknown).toBe(1);
        const relApplied = await relowerClaimedRows(engine, { sources: ['claimed-fixedpoint'] });
        expect(relApplied.rows).toBe(1);
        expect(await stateOf('takes', loweredTake)).toMatchObject({ t: 'unknown', c: 'trust_relower' });

        // A subsequent trust backfill (dry run and apply) must NEVER undo the lowering or re-raise recorded unknown rows.
        const bfDry = await runTrustBackfill(engine, { dryRun: true, sources: ['claimed-fixedpoint'] });
        expect(bfDry.tables.find(t => t.table === 'pages')?.projected.unknown).toBe(2); // loweredPage + postCeilingPage
        expect(bfDry.tables.find(t => t.table === 'takes')?.projected.unknown).toBe(1); // loweredTake stays unknown
        await runTrustBackfill(engine, { log: () => {} });
        expect(await stateOf('pages', loweredPage)).toMatchObject({ t: 'unknown', c: 'owner:lower' });
        expect(await stateOf('takes', loweredTake)).toMatchObject({ t: 'unknown', c: 'trust_relower' });
        expect(await stateOf('takes', unclaimedTake)).toMatchObject({ t: 'agent_written', c: 'trust_backfill' });
        expect(await stateOf('takes', postCeilingTake)).toMatchObject({ t: 'agent_written', c: 'trust_backfill' });
        expect((await relowerClaimedRows(engine, { dryRun: true, sources: ['unclaimed-fixedpoint', 'claimed-fixedpoint'] })).rows).toBe(0);
      } finally {
        await resetOpenBaseline();
      }
    }, 120_000);

    test('#11106: relower lowers backfilled children on a derived page lowered by propagation in one pass, matching dry-run preview', async () => {
      await repolessSource('demo-derived-closure');
      await recordSourceClaims(engine, ['demo-derived-closure']);

      const rootPage = await insertPage('demo-derived-closure', 'notes/closure-root');
      const rootTake = await insertTake(rootPage, 1);
      const derivedPage = await insertPage('demo-derived-closure', 'notes/closure-derived');
      const derivedChildTake = await insertTake(derivedPage, 1);
      const derivedChildFact = await insertFact('demo-derived-closure', 'notes/closure-derived', { fact: 'Child fact on derived page' });
      const derivedChildTimeline = await insertTimeline(derivedPage, '2026-08-20', 'Child timeline on derived page');

      await runTrustBackfill(engine, { log: () => {} });
      await liftClaimedSources(engine);

      // derivedPage was derived from rootTake (derivation_inputs); rootPage is later lowered to agent_written.
      await engine.executeRaw(
        `UPDATE pages SET write_origin = '{"channel":"derive:concepts"}'::jsonb WHERE id = $1`, [derivedPage]);
      await engine.executeRaw(
        `INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id)
         VALUES('pages', $1::text, 'takes', $2::text, 'demo-derived-closure')`, [derivedPage, rootTake]);
      await engine.executeRaw(
        `UPDATE pages SET trust_tier = 'agent_written', write_origin = '{"channel":"managed_sync"}'::jsonb WHERE id = $1`, [rootPage]);

      const preview = await relowerClaimedRows(engine, { dryRun: true, sources: ['demo-derived-closure'] });
      expect(preview.rows).toBe(4); // rootTake + derivedChildTake + derivedChildFact + derivedChildTimeline
      expect(preview.tables.find(t => t.table === 'takes')?.rows).toBe(2);
      expect(preview.tables.find(t => t.table === 'facts')?.rows).toBe(1);
      expect(preview.tables.find(t => t.table === 'timeline_entries')?.rows).toBe(1);

      const applied = await relowerClaimedRows(engine, { sources: ['demo-derived-closure'] });
      expect({ ...applied, mode: 'dry_run' }).toEqual(preview);

      expect(await stateOf('takes', rootTake)).toMatchObject({ t: 'agent_written', c: 'trust_relower' });
      expect((await stateOf('pages', derivedPage)).t).toBe('agent_written');
      expect(await stateOf('takes', derivedChildTake)).toMatchObject({ t: 'agent_written', c: 'trust_relower' });
      expect(await stateOf('facts', derivedChildFact)).toMatchObject({ t: 'agent_written', c: 'trust_relower' });
      expect(await stateOf('timeline_entries', derivedChildTimeline)).toMatchObject({ t: 'agent_written', c: 'trust_relower' });

      // Immediate second relower finds 0 remaining rows, and projection jobs were queued for both pages.
      expect((await relowerClaimedRows(engine, { dryRun: true, sources: ['demo-derived-closure'] })).rows).toBe(0);
      const jobs = await engine.executeRaw<{ slug: string }>(
        `SELECT slug FROM page_projection_jobs WHERE slug = ANY($1::text[]) ORDER BY slug`,
        [['notes/closure-derived', 'notes/closure-root']]);
      expect(jobs.map(j => j.slug)).toEqual(['notes/closure-derived', 'notes/closure-root']);

      // Unclaimed source holding only explicitly lowered unknown rows (trust_relower / owner_decision / input_lowered)
      // is NOT advertised as claimable, while a non-lowering origin (e.g. put_page) IS still classified as legacy unknown.
      await repolessSource('recorded-unknown-only');
      const recRelower = await insertPage('recorded-unknown-only', 'notes/already-lowered');
      const recOwner = await insertPage('recorded-unknown-only', 'notes/owner-lowered');
      const recProp = await insertPage('recorded-unknown-only', 'notes/prop-lowered');
      await engine.executeRaw(
        `UPDATE pages SET trust_tier = 'unknown', write_origin = '{"channel":"trust_relower"}'::jsonb WHERE id = $1`, [recRelower]);
      await engine.executeRaw(
        `UPDATE pages SET trust_tier = 'unknown', write_origin = '{"channel":"put_page","owner_decision":{"tier":"unknown"}}'::jsonb WHERE id = $1`, [recOwner]);
      await engine.executeRaw(
        `UPDATE pages SET trust_tier = 'unknown', write_origin = '{"channel":"put_page","input_lowered":{"from":"operator_curated"}}'::jsonb WHERE id = $1`, [recProp]);
      const rawRead = <T>(sql: string, params?: unknown[]) => engine.executeRaw<T>(sql, params);
      expect(await countLegacyUnknownBySource(rawRead, null, ['recorded-unknown-only'])).toEqual([]);
      const listing = await listClaimSources(engine);
      const recEntry = listing.sources.find(s => s.id === 'recorded-unknown-only')!;
      expect(recEntry.legacy_unknown).toBe(0);
      expect(recEntry.claimable).toBe(false);
      expect(recEntry.blocker).toBe('no_legacy_rows');
      expect(typeof await hasUnclaimedLegacySources({ executeRaw: (sql, params) => engine.executeRaw(sql, params), readDoctorSources: selection => engine.readDoctorSources(selection) })).toBe('boolean');

      // Adding a non-lowering write_origin unknown page (e.g. put_page before trust classification) restores legacy_unknown = 1
      // and allows runTrustBackfill to classify it while leaving the three explicitly lowered unknown rows at unknown.
      const recEdited = await insertPage('recorded-unknown-only', 'notes/edited-before-backfill');
      await engine.executeRaw(
        `UPDATE pages SET trust_tier = 'unknown', source_kind = 'put_page', write_origin = '{"channel":"put_page"}'::jsonb WHERE id = $1`, [recEdited]);
      expect(await countLegacyUnknownBySource(rawRead, null, ['recorded-unknown-only'])).toEqual([{ source_id: 'recorded-unknown-only', n: 1 }]);
      const afterEditListing = await listClaimSources(engine);
      expect(afterEditListing.sources.find(s => s.id === 'recorded-unknown-only')?.legacy_unknown).toBe(1);
      await runTrustBackfill(engine, { sources: ['recorded-unknown-only'], log: () => {} });
      expect((await stateOf('pages', recEdited)).t).toBe('agent_written');
      expect((await stateOf('pages', recRelower)).t).toBe('unknown');
      expect((await stateOf('pages', recOwner)).t).toBe('unknown');
      expect((await stateOf('pages', recProp)).t).toBe('unknown');
    }, 120_000);

    test('#11106: Life Chronicle depth page lowered directly or via propagation to recorded unknown lowers its event in dryRun and apply', async () => {
      await repolessSource('chronicle-relower');
      await recordSourceClaims(engine, ['chronicle-relower']);
      const webhookDepth = await insertPage('chronicle-relower', 'journal/webhook-depth');
      await engine.executeRaw(`UPDATE pages SET source_kind = 'webhook' WHERE id = $1`, [webhookDepth]);
      const webhookEvent = await insertPage('chronicle-relower', 'events/from-webhook-depth', {
        captured_via: 'life-chronicle:auto',
        event: { depth: 'journal/webhook-depth' },
      });
      await engine.executeRaw(`UPDATE pages SET type = 'event' WHERE id = $1`, [webhookEvent]);
      // Seed both as already classified (trust_backfill) at operator_curated / agent_written.
      await stamp('pages', webhookDepth, 'operator_curated', 'trust_backfill');
      await stamp('pages', webhookEvent, 'agent_written', 'trust_backfill');

      // Second pair: depth page lowered via derivation_inputs propagation to explicitly recorded unknown (input_lowered).
      const propParent = await insertPage('chronicle-relower', 'notes/chronicle-root');
      const propInputTake = await insertTake(propParent, 1);
      const propDepth = await insertPage('chronicle-relower', 'journal/prop-depth');
      const propEvent = await insertPage('chronicle-relower', 'events/from-prop-depth', {
        captured_via: 'life-chronicle:auto',
        event: { depth: 'journal/prop-depth' },
      });
      await engine.executeRaw(`UPDATE pages SET type = 'event' WHERE id = $1`, [propEvent]);
      await stamp('takes', propInputTake, 'operator_curated', 'trust_backfill');
      await stamp('pages', propDepth, 'operator_curated', 'derive:concepts');
      await stamp('pages', propEvent, 'agent_written', 'trust_backfill');
      await engine.executeRaw(
        `INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id)
         VALUES('pages', $1::text, 'takes', $2::text, 'chronicle-relower')`, [propDepth, propInputTake]);
      // Owner explicitly lowers propParent to unknown, so Pass 0 lowers propInputTake -> unknown,
      // propagation lowers propDepth -> unknown (input_lowered), and Pass 1 lowers propEvent -> unknown.
      await engine.executeRaw(
        `UPDATE pages SET trust_tier = 'unknown', write_origin = '{"channel":"owner:lower","owner_decision":{"tier":"unknown"}}'::jsonb WHERE id = $1`, [propParent]);

      const preview = await relowerClaimedRows(engine, { dryRun: true, sources: ['chronicle-relower'] });
      expect(preview.rows).toBe(4); // webhookDepth, webhookEvent, propInputTake, propEvent
      expect(preview.sample.map(s => [s.slug, s.to]).sort()).toEqual([
        ['events/from-prop-depth', 'unknown'],
        ['events/from-webhook-depth', 'external_untrusted'],
        ['journal/webhook-depth', 'external_untrusted'],
      ]);

      const applied = await relowerClaimedRows(engine, { sources: ['chronicle-relower'] });
      expect({ ...applied, mode: 'dry_run' }).toEqual(preview);

      expect(await stateOf('pages', webhookDepth)).toMatchObject({ t: 'external_untrusted', c: 'trust_relower' });
      expect(await stateOf('pages', webhookEvent)).toMatchObject({ t: 'external_untrusted', c: 'trust_relower' });
      expect(await stateOf('takes', propInputTake)).toMatchObject({ t: 'unknown', c: 'trust_relower' });
      expect((await stateOf('pages', propDepth)).t).toBe('unknown');
      expect(await stateOf('pages', propEvent)).toMatchObject({ t: 'unknown', c: 'trust_relower' });

      // Immediate second relower finds 0 remaining rows (converged in one run).
      expect((await relowerClaimedRows(engine, { dryRun: true, sources: ['chronicle-relower'] })).rows).toBe(0);
    }, 120_000);

    test('#11023: trust_raise_refused database trigger errors surface as consent error trust_raise_refused (exit 3), never internal_error', async () => {
      await repolessSource('refusal-src');
      const page = await insertPage('refusal-src', 'notes/refusal-page');
      const entry = await insertTimeline(page, '2026-09-15', 'Refusal test timeline');

      // Trigger a real database trust_raise_refused error from gbrain_stamp_trust_tier.
      const rawError = await engine.transaction(tx => withTrustBackfill(tx, () => tx.executeRaw(
        `UPDATE timeline_entries SET trust_tier = 'user_confirmed' WHERE id = $1`, [entry])))
        .then(() => null, (e: unknown) => e);
      expect(rawError).not.toBeNull();

      // 1. trustRaiseRefusal converts it to OperationError('trust_raise_refused').
      const opErr = trustRaiseRefusal(rawError);
      expect(opErr?.code).toBe('trust_raise_refused');

      // 2. toAgentError & renderCliError classify the raw DB error as trust_raise_refused (consent, exit 3), never internal_error.
      const envelope = toAgentError(rawError, { transport: 'cli', command: 'trust', render: cliRenderContext() });
      expect(envelope.code).toBe('trust_raise_refused');
      expect(envelope.error).toBe('trust_raise_refused');
      expect(envelope.class).toBe('consent');
      expect(envelope.retryable).toBe(false);
      expect(envelope.suggestion).toContain('trust confirm');

      const rendered = renderCliError(rawError, { json: false, command: 'trust', tty: true });
      expect(rendered.exitCode).toBe(3);
      expect(rendered.stderr).toContain('Error [trust_raise_refused]:');
      expect(rendered.stderr).not.toContain('internal_error');

      const renderedJson = renderCliError(rawError, { json: true, command: 'trust', tty: false });
      expect(renderedJson.exitCode).toBe(3);
      const parsedJson = JSON.parse(renderedJson.stdout!) as { code: string; class: string; retryable: boolean };
      expect(parsedJson).toMatchObject({ code: 'trust_raise_refused', class: 'consent', retryable: false });

      // 3. reportTrustCliError handles the raw DB error with exit verdict 3 and trust_raise_refused on stderr.
      const prevExit = process.exitCode;
      _resetCliExitVerdictForTests();
      const errChunks: string[] = [];
      const origErr = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => { errChunks.push(String(chunk)); return true; }) as typeof process.stderr.write;
      try {
        const handled = await reportTrustCliError(rawError, false);
        expect(handled).toBe(true);
        expect(process.exitCode).toBe(3);
      } finally {
        process.stderr.write = origErr;
        process.exitCode = prevExit ?? 0;
        _resetCliExitVerdictForTests();
      }
      expect(errChunks.join('')).toContain('Error [trust_raise_refused]:');
      expect(errChunks.join('')).not.toContain('internal_error');

      // 4. runTrustBackfill surfaces a trust_raise_refused trigger refusal as OperationError('trust_raise_refused').
      const failingEngine = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
        transaction: async () => { throw rawError; },
      }) as BrainEngine;
      await expect(runTrustBackfill(failingEngine, { sources: ['refusal-src'], log: () => {} }))
        .rejects.toMatchObject({ code: 'trust_raise_refused' });
    }, 120_000);
  });
}
