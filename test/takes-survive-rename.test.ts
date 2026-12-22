/**
 * #13003, #12746: the takes of a renamed or merged page, with their grades and what is recorded against them, end up on the page
 * that survives, through the real callers (classic sync, `gbrain repair rename-identity`, the twin merge) and the retention purge.
 *
 * Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { runTakes } from '../src/commands/takes.ts';
import { runThinkCli } from '../src/commands/think.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { carryPageTakes } from '../src/core/page-state/carry-page-takes.ts';
import { maintenanceTransaction } from '../src/core/persistence/attribution.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { mergeTwinInto, twinMergeConflicts } from '../src/core/persistence/twin-merge.ts';
import { extractTakesFromDb } from '../src/core/cycle/extract-takes.ts';
import { parseTakesFence, TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../src/core/takes-fence.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { operationsByName } from '../src/core/operations.ts';
import { OperationError, type OperationContext } from '../src/core/ops/contract.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const personMd = (title: string, body: string) =>
  `---\ntype: person\ntitle: ${title}\n---\n\n${body}\n`;


async function captureConsole(fn: () => Promise<void>): Promise<string> {
  let printed = '';
  const origLog = console.log;
  const origWrite = process.stdout.write;
  console.log = (...parts: unknown[]) => { printed += `${parts.map(String).join(' ')}\n`; };
  process.stdout.write = ((chunk: string | Uint8Array) => { printed += String(chunk); return true; }) as typeof process.stdout.write;
  try { await fn(); } finally { console.log = origLog; process.stdout.write = origWrite; }
  return printed;
}

for (const kind of testBackends()) {
  describe(`takes survive a rename (${kind})`, () => {
    let engine: BrainEngine;
    let close: (() => Promise<void>) | undefined;
    const home = mkdtempSync(join(tmpdir(), `gbrain-takes-rename-${kind}-`));
    const env = { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home, GBRAIN_INTERACTIVE: '0', CI: '1' };

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    }, 120_000);

    afterAll(async () => {
      if (engine) await disposePersistenceConsumer(engine);
      if (close) await close();
      else if (engine) await engine.disconnect();
      rmSync(home, { recursive: true, force: true });
    });

    const makeCtx = (sourceId: string, remote: boolean): OperationContext => ({
      engine,
      sourceId,
      remote,
      dryRun: false,
      config: { engine: engine.kind, embedding_disabled: true } as never,
      logger: { info() {}, warn() {}, error() {} } as never,
    });

    const getPageRow = async (sourceId: string, slug: string) =>
      (await engine.executeRaw<{ id: number; slug: string; deleted_at: string | null; source_path: string | null }>(
        'SELECT id, slug, deleted_at, source_path FROM pages WHERE source_id=$1 AND slug=$2',
        [sourceId, slug],
      ))[0];

    test('classic sync live-destination rename collision preserves takes, grades, child rows, synthesis_evidence, and facts.consolidated_into through soft-delete and purge (local + remote=true)', async () => {
      const source = `src-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const root = join(home, source);
      mkdirSync(join(root, 'people'), { recursive: true });
      mkdirSync(join(root, 'notes'), { recursive: true });
      git(root, 'init', '-q', '-b', 'main');
      git(root, 'config', 'user.email', 'example@example.invalid');
      git(root, 'config', 'user.name', 'Example');
      writeFileSync(join(root, 'people', 'alice-example.md'), personMd('Alice Example', 'Alice founded acme-example.'));
      writeFileSync(join(root, 'notes', 'synthesis-example.md'), '---\ntype: note\ntitle: Synthesis\n---\n\nSynthesis body.\n');
      writeFileSync(join(root, 'people', 'carol-example.md'), personMd('Carol Example', 'Carol advises acme-example.'));
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'initial');

      await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [source, root]);
      await withEnv(env, async () => {
        const first = await performSync(engine, { repoPath: root, sourceId: source, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
        expect(['first_sync', 'synced']).toContain(first.status);

        const alice = (await getPageRow(source, 'people/alice-example'))!;
        const synth = (await getPageRow(source, 'notes/synthesis-example'))!;
        const carol = (await getPageRow(source, 'people/carol-example'))!;

        // Occupied live destination slug with no file in checkout -> forces live_destination fallback + carryRenameIdentity
        await engine.putPage('people/bob-example', {
          type: 'person',
          title: 'Bob Placeholder',
          compiled_truth: 'DB-only placeholder at destination slug.',
        }, { sourceId: source });

        // Seed takes on alice-example (unmanaged pattern: fence takes + graded bet + DB-only consolidated take) + peer take on carol-example
        await engine.addTakesBatch([
          { page_id: alice.id, row_num: 1, claim: 'Acme hits $10M ARR in 2027', kind: 'bet', holder: 'world', weight: 0.85, since_date: '2026-01-01', source: 'notes' },
          { page_id: alice.id, row_num: 2, claim: 'Alice leads product engineering', kind: 'take', holder: 'self', weight: 0.75, since_date: '2026-01-02', source: 'notes' },
          { page_id: alice.id, row_num: 3, claim: 'Alice prefers async written reviews', kind: 'fact', holder: 'self', weight: 0.9, since_date: '2026-01-03', source: 'consolidate' },
          { page_id: carol.id, row_num: 1, claim: 'Carol joined board in 2025', kind: 'fact', holder: 'world', weight: 1.0, since_date: '2025-05-01', source: 'notes' },
        ]);

        const aliceTakes = await engine.executeRaw<{ id: number; row_num: number }>(
          'SELECT id, row_num FROM takes WHERE page_id=$1 ORDER BY row_num',
          [alice.id],
        );
        const [t1, t2, t3] = aliceTakes.map(r => Number(r.id));

        // Grade bet #1
        await engine.resolveTake(alice.id, 1, { outcome: true, quality: 'correct', value: 12, unit: 'M USD', source: 'earnings', resolvedBy: 'operator' });

        // Attach child rows: take_horizons, take_domain_assignments, drift_decisions, take_grade_cache, take_nudge_log, facts.consolidated_into, synthesis_evidence (both directions!)
        await engine.executeRaw(
          "INSERT INTO take_horizons (take_id, claim_sha256, horizon_date, basis) VALUES ($1, 'abc123', '2027-12-31', 'stated')",
          [t1],
        );
        await engine.executeRaw(
          "INSERT INTO take_domain_assignments (take_id, domain, pack, source) VALUES ($1, 'saas-metrics', 'default', 'manual')",
          [t1],
        );
        await engine.executeRaw(
          "INSERT INTO drift_decisions (take_id, page_id, row_num, recommended_weight, reasoning) VALUES ($1, $2, 2, 0.65, 'evidence shifted slightly')",
          [t2, alice.id],
        );
        await engine.executeRaw(
          "INSERT INTO take_grade_cache (take_id, prompt_version, judge_model_id, evidence_signature, verdict, confidence) VALUES ($1, 'v1', 'judge-1', 'sig-1', 'correct', 0.95)",
          [t1],
        );
        await engine.executeRaw(
          "INSERT INTO take_nudge_log (source_id, take_id, nudge_pattern) VALUES ($1, $2, 'horizon_passed')",
          [source, t1],
        );
        const fact = await engine.insertFact(
          { fact: 'Alice prefers async written reviews', entity_slug: 'people/alice-example', kind: 'preference', source: 'cli:remember' },
          { source_id: source },
        );
        await engine.consolidateFact(fact.id, t3!);

        // synthesis_evidence: (1) external synthesis page citing alice's take #1; (2) alice acting as synthesis_page_id citing carol's take #1
        await engine.executeRaw(
          'INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1, $2, 1, 1)',
          [synth.id, alice.id],
        );
        await engine.executeRaw(
          'INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1, $2, 1, 2)',
          [alice.id, carol.id],
        );

        // Perform rename onto occupied live slug
        renameSync(join(root, 'people', 'alice-example.md'), join(root, 'people', 'bob-example.md'));
        git(root, 'add', '-A');
        git(root, 'commit', '-qm', 'rename alice to occupied bob slug');

        const synced = await performSync(engine, { repoPath: root, sourceId: source, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
        expect(synced.status).toBe('synced');

        // Purge deleted pages immediately (triggers ON DELETE CASCADE on retired alice row!)
        await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id = $1", [alice.id]);
        await engine.purgeDeletedPages(0);
        expect(await getPageRow(source, 'people/alice-example')).toBeUndefined();

        const dest = (await getPageRow(source, 'people/bob-example'))!;
        expect(dest.deleted_at).toBeNull();

        // All 3 takes + ids + grade survive on destination
        const destTakes = await engine.executeRaw<{ id: number; row_num: number; claim: string; resolved_quality: string | null }>(
          'SELECT id, row_num, claim, resolved_quality FROM takes WHERE page_id=$1 ORDER BY row_num',
          [dest.id],
        );
        expect(destTakes.map(r => Number(r.id))).toEqual([t1, t2, t3]);
        expect(destTakes[0]!.resolved_quality).toBe('correct');

        // All child & referencing tables survive with zero orphans or cascades
        expect(await engine.executeRaw('SELECT take_id FROM take_horizons WHERE take_id=$1', [t1])).toHaveLength(1);
        expect(await engine.executeRaw('SELECT take_id FROM take_domain_assignments WHERE take_id=$1', [t1])).toHaveLength(1);
        const drift = await engine.executeRaw<{ page_id: number; row_num: number }>('SELECT page_id, row_num FROM drift_decisions WHERE take_id=$1', [t2]);
        expect(drift.map(r => ({ page_id: Number(r.page_id), row_num: Number(r.row_num) }))).toEqual([{ page_id: dest.id, row_num: 100_002 }]);
        expect(await engine.executeRaw('SELECT take_id FROM take_grade_cache WHERE take_id=$1', [t1])).toHaveLength(1);
        expect(await engine.executeRaw('SELECT take_id FROM take_nudge_log WHERE take_id=$1', [t1])).toHaveLength(1);

        const [consolidatedFact] = await engine.executeRaw<{ consolidated_into: number; entity_slug: string }>(
          'SELECT consolidated_into, entity_slug FROM facts WHERE id=$1',
          [fact.id],
        );
        expect(Number(consolidatedFact!.consolidated_into)).toBe(t3);
        expect(consolidatedFact!.entity_slug).toBe('people/bob-example');

        const seAsTake = await engine.executeRaw<{ synthesis_page_id: number; take_page_id: number; take_row_num: number }>(
          'SELECT synthesis_page_id, take_page_id, take_row_num FROM synthesis_evidence WHERE synthesis_page_id=$1',
          [synth.id],
        );
        expect(seAsTake.map(r => [Number(r.synthesis_page_id), Number(r.take_page_id), Number(r.take_row_num)])).toEqual([[synth.id, dest.id, 100_001]]);

        const seAsSynth = await engine.executeRaw<{ synthesis_page_id: number; take_page_id: number; take_row_num: number }>(
          'SELECT synthesis_page_id, take_page_id, take_row_num FROM synthesis_evidence WHERE synthesis_page_id=$1',
          [dest.id],
        );
        expect(seAsSynth.map(r => [Number(r.synthesis_page_id), Number(r.take_page_id), Number(r.take_row_num)])).toEqual([[dest.id, carol.id, 1]]);

        // Local (remote: false) sees all 3 takes; remote (remote: true) sees the world take (fenced for untrusted tier) and still enforces owner-only isolation on holder='self'
        const localListed = await operationsByName.takes_list!.handler(makeCtx(source, false), { page_slug: 'people/bob-example' }) as Array<{ claim: string }>;
        expect(localListed.map(t => t.claim).sort()).toEqual([
          'Acme hits $10M ARR in 2027',
          'Alice leads product engineering',
          'Alice prefers async written reviews',
        ]);
        const remoteListed = await operationsByName.takes_list!.handler(makeCtx(source, true), { page_slug: 'people/bob-example' }) as Array<{ claim: string; holder: string }>;
        expect(remoteListed).toHaveLength(1);
        expect(remoteListed[0]!.holder).toBe('world');
        expect(remoteListed[0]!.claim).toContain('Acme hits $10M ARR in 2027');
      });
    }, 120_000);

    test('repair rename-identity --apply preserves colliding provisional takes + child rows after retiring provisional page', async () => {
      const id = `ri${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const root = join(home, id);
      mkdirSync(join(root, 'notes'), { recursive: true });
      git(root, 'init', '-q', '-b', 'main');
      git(root, 'config', 'user.email', 'example@example.invalid');
      git(root, 'config', 'user.name', 'Example');
      const baseBody = Array.from({ length: 30 }, (_, i) => `- Item ${i}: shared meeting notes.`).join('\n');
      writeFileSync(join(root, 'notes', 'plan.md'), `---\ntype: note\ntitle: Plan A\n---\n\n${baseBody}\n`);
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'initial');

      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [id, root]);

      await withEnv(env, async () => {
        await performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
        const oldPage = (await getPageRow(id, 'notes/plan'))!;
        await engine.addTakesBatch([
          { page_id: oldPage.id, row_num: 1, claim: 'Original graded take', kind: 'bet', holder: 'self', weight: 0.8 },
        ]);
        await engine.resolveTake(oldPage.id, 1, { outcome: true, quality: 'correct', source: 'verify', resolvedBy: 'op' });

        // Inexact rename + title change (no frontmatter id) -> identity downgrade (delete + add)
        git(root, 'mv', 'notes/plan.md', 'notes/roadmap.md');
        writeFileSync(join(root, 'notes', 'roadmap.md'), `---\ntype: note\ntitle: Roadmap B\n---\n\n${baseBody}\nAdded paragraph.\n`);
        git(root, 'add', '-A');
        git(root, 'commit', '-qm', 'inexact rename');
        await performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });

        const provisional = (await getPageRow(id, 'notes/roadmap'))!;
        expect(provisional.id).not.toBe(oldPage.id);

        // User writes a new take on the provisional page — gets row_num = 1 (collides with oldPage's row_num = 1!)
        await engine.addTakesBatch([
          { page_id: provisional.id, row_num: 1, claim: 'Post-downgrade provisional take', kind: 'take', holder: 'self', weight: 0.7 },
        ]);
        const [provTake] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1', [provisional.id]);
        await engine.executeRaw(
          "INSERT INTO drift_decisions (take_id, page_id, row_num, recommended_weight, reasoning) VALUES ($1, $2, 1, 0.55, 'provisional drift')",
          [provTake!.id, provisional.id],
        );

        const { runRepairCommand } = await import('../src/commands/repair.ts');
        const previewOut = await captureConsole(() => runRepairCommand(engine, ['rename-identity', '--source', id, '--slug', 'notes/roadmap', '--json']));
        const preview = JSON.parse(previewOut).results[0];
        await captureConsole(() => runRepairCommand(engine, ['rename-identity', '--source', id, '--slug', 'notes/roadmap', '--apply', '--expect', preview.preview_hash, '--yes', '--json']));

        // Purge retired provisional page -> triggers ON DELETE CASCADE
        await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id = $1", [provisional.id]);
        await engine.purgeDeletedPages(0);

        const carried = (await getPageRow(id, 'notes/roadmap'))!;
        expect(carried.id).toBe(oldPage.id);
        const takes = await engine.executeRaw<{ id: number; row_num: number; claim: string; resolved_quality: string | null }>(
          'SELECT id, row_num, claim, resolved_quality FROM takes WHERE page_id=$1 ORDER BY row_num',
          [carried.id],
        );
        expect(takes.map(t => t.claim)).toEqual(['Original graded take', 'Post-downgrade provisional take']);
        expect(takes[0]!.resolved_quality).toBe('correct');
        const [dd] = await engine.executeRaw<{ page_id: number; row_num: number }>('SELECT page_id, row_num FROM drift_decisions WHERE take_id=$1', [provTake!.id]);
        expect([Number(dd!.page_id), Number(dd!.row_num)]).toEqual([carried.id, takes[1]!.row_num]);
      });
    }, 120_000);

    test('#12746 mergeTwinInto carries twin-only consolidated takes, grades, grade cache, and facts.consolidated_into through purge, while twinMergeConflicts refuses contradictory resolutions', async () => {
      const source = `tw-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [source]);
      const [{ incarnation }] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id=$1', [source]);
      const survivor = await engine.putPage('people/twin-survivor', { type: 'person', title: 'Twin', compiled_truth: 'Same body' }, { sourceId: source });
      const twin = await engine.putPage('people/twin-copy', { type: 'person', title: 'Twin', compiled_truth: 'Same body' }, { sourceId: source });

      // Contradictory resolution on same take -> twinMergeConflicts refuses before writing
      const conflictSurvivor = await engine.putPage('people/conflict-survivor', { type: 'person', title: 'Conflict', compiled_truth: 'Same body' }, { sourceId: source });
      const conflictTwin = await engine.putPage('people/conflict-twin', { type: 'person', title: 'Conflict', compiled_truth: 'Same body' }, { sourceId: source });
      await engine.addTakesBatch([
        { page_id: conflictSurvivor.id, row_num: 1, claim: 'Contradicted bet', kind: 'bet', holder: 'self', weight: 0.7 },
        { page_id: conflictTwin.id, row_num: 1, claim: 'Contradicted bet', kind: 'bet', holder: 'self', weight: 0.7 },
      ]);
      await engine.resolveTake(conflictSurvivor.id, 1, { outcome: true, quality: 'correct', source: 's', resolvedBy: 'op' });
      await engine.resolveTake(conflictTwin.id, 1, { outcome: false, quality: 'incorrect', source: 't', resolvedBy: 'op' });
      expect(await twinMergeConflicts(engine, conflictSurvivor.id, conflictTwin.id)).toEqual([
        expect.objectContaining({ table: 'takes' }),
      ]);
      let conflictErr: unknown;
      try {
        await maintenanceTransaction(engine, tx => mergeTwinInto(tx, {
          sourceId: source,
          incarnation: incarnation!,
          survivor: { page_id: conflictSurvivor.id, slug: 'people/conflict-survivor' },
          twin: { page_id: conflictTwin.id, slug: 'people/conflict-twin' },
        }));
      } catch (e) { conflictErr = e; }
      expect(conflictErr).toBeInstanceOf(OperationError);
      expect((conflictErr as OperationError).code).toBe('revision_conflict');
      expect((await getPageRow(source, 'people/conflict-twin'))?.deleted_at).toBeNull();

      // Lossless merge: shared take graded on survivor, twin-only consolidated take + facts.consolidated_into,
      // and shared take graded ONLY on twin with take_grade_cache -> all survive merge + purge!
      await engine.addTakesBatch([
        { page_id: survivor.id, row_num: 1, claim: 'Shared bet', kind: 'bet', holder: 'self', weight: 0.7 },
        { page_id: twin.id, row_num: 1, claim: 'Shared bet', kind: 'bet', holder: 'self', weight: 0.7 },
        { page_id: twin.id, row_num: 2, claim: 'Twin-only consolidated take', kind: 'fact', holder: 'self', weight: 0.9 },
        { page_id: survivor.id, row_num: 3, claim: 'Graded only on twin', kind: 'bet', holder: 'self', weight: 0.8 },
        { page_id: twin.id, row_num: 3, claim: 'Graded only on twin', kind: 'bet', holder: 'self', weight: 0.8 },
      ]);
      await engine.resolveTake(survivor.id, 1, { outcome: true, quality: 'correct', source: 's', resolvedBy: 'op' });
      await engine.resolveTake(twin.id, 3, { outcome: true, quality: 'correct', source: 'twin-grade', resolvedBy: 'op' });
      const [twinConsol] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=2', [twin.id]);
      const [twinGraded] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=3', [twin.id]);
      const [survGraded] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=3', [survivor.id]);
      const f = await engine.insertFact({ fact: 'Twin-only consolidated take', entity_slug: 'people/twin-copy', source: 'cli:remember' }, { source_id: source });
      await engine.consolidateFact(f.id, Number(twinConsol!.id));
      await engine.executeRaw(
        `INSERT INTO take_grade_cache (take_id, prompt_version, judge_model_id, evidence_signature, verdict, confidence, applied)
         VALUES ($1, 'v1', 'judge-m', 'sig-twin', 'correct', 0.91, true)`,
        [Number(twinGraded!.id)],
      );

      expect(await twinMergeConflicts(engine, survivor.id, twin.id)).toEqual([]);
      await maintenanceTransaction(engine, tx => mergeTwinInto(tx, {
        sourceId: source,
        incarnation: incarnation!,
        survivor: { page_id: survivor.id, slug: 'people/twin-survivor' },
        twin: { page_id: twin.id, slug: 'people/twin-copy' },
      }));

      // Purge the soft-deleted twin and confirm every take, grade, cache row, and consolidated_into survived!
      await engine.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE id = $1", [twin.id]);
      await engine.purgeDeletedPages(0);

      const survivingTakes = await engine.executeRaw<{ id: number; claim: string; resolved_quality: string | null; resolved_source: string | null }>(
        'SELECT id, claim, resolved_quality, resolved_source FROM takes WHERE page_id=$1 ORDER BY claim',
        [survivor.id],
      );
      expect(survivingTakes.map(t => t.claim)).toEqual(['Graded only on twin', 'Shared bet', 'Twin-only consolidated take']);
      const gradedRow = survivingTakes.find(t => t.claim === 'Graded only on twin')!;
      expect(gradedRow.resolved_quality).toBe('correct');
      expect(gradedRow.resolved_source).toBe('twin-grade');
      expect(Number(gradedRow.id)).toBe(Number(survGraded!.id));

      const cacheRows = await engine.executeRaw<{ verdict: string }>('SELECT verdict FROM take_grade_cache WHERE take_id=$1', [Number(survGraded!.id)]);
      expect(cacheRows.map(r => r.verdict)).toEqual(['correct']);

      const [factAfter] = await engine.executeRaw<{ consolidated_into: number | null }>('SELECT consolidated_into FROM facts WHERE id=$1', [f.id]);
      expect(Number(factAfter!.consolidated_into)).toBe(Number(twinConsol!.id));
    }, 120_000);

    test('classic sync rename onto occupied slug with different indexed takes preserves carried grade through extractTakesFromDb without cross-contaminating grades', async () => {
      const source = `p13sync-${randomUUID().replace(/-/g, '').slice(0, 10)}`;
      const root = join(home, source);
      mkdirSync(join(root, 'people'), { recursive: true });
      git(root, 'init', '-q', '-b', 'main');
      git(root, 'config', 'user.email', 'example@example.invalid');
      git(root, 'config', 'user.name', 'Example');

      const aliceMd = [
        '---',
        'type: person',
        'title: Alice P13',
        '---',
        '',
        'Alice notes.',
        '',
        '## Takes',
        TAKES_FENCE_BEGIN,
        '| # | claim | kind | who | weight | since | source |',
        '|---|---|---|---|---|---|---|',
        '| 1 | Acme hits plan | bet | self | 0.8 | 2026-01 | review |',
        '| 2 | Alice prefers email | take | self | 0.7 | 2026-01 | chat |',
        TAKES_FENCE_END,
      ].join('\n') + '\n';
      const bobBody = [
        'Bob notes.',
        '',
        '## Takes',
        TAKES_FENCE_BEGIN,
        '| # | claim | kind | who | weight | since | source |',
        '|---|---|---|---|---|---|---|',
        '| 1 | Widget ships late | bet | self | 0.6 | 2026-01 | review |',
        '| 2 | Bob prefers phone | take | self | 0.5 | 2026-01 | chat |',
        TAKES_FENCE_END,
      ].join('\n');

      writeFileSync(join(root, 'people/alice-p13.md'), aliceMd);
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'init alice');

      await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [source, root]);
      await withEnv(env, async () => {
        const first = await performSync(engine, { repoPath: root, sourceId: source, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
        expect(['first_sync', 'synced']).toContain(first.status);

        // Occupied live destination slug with no file in checkout -> forces live_destination fallback + carryRenameIdentity
        await engine.putPage('people/bob-p13', { type: 'person', title: 'Bob P13', compiled_truth: bobBody }, { sourceId: source });
        await extractTakesFromDb(engine, { sourceId: source });

        const alice = (await getPageRow(source, 'people/alice-p13'))!;
        const bob = (await getPageRow(source, 'people/bob-p13'))!;
        const synth = await engine.putPage('notes/p13-synth', { type: 'note', title: 'P13 Synth', compiled_truth: 'Cite' }, { sourceId: source });

        await engine.resolveTake(alice.id, 1, { outcome: true, quality: 'correct', value: 100, unit: 'pct', source: 'audit', resolvedBy: 'operator' });
        await engine.resolveTake(bob.id, 1, { outcome: false, quality: 'incorrect', value: 0, unit: 'pct', source: 'audit', resolvedBy: 'operator' });

        const [aliceT1] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1 AND row_num=1', [alice.id]);
        const aliceTakeId = Number(aliceT1!.id);
        await engine.executeRaw("INSERT INTO take_grade_cache (take_id, prompt_version, judge_model_id, evidence_signature, verdict, confidence) VALUES ($1, 'v1', 'm1', 'p13sig', 'correct', 0.95)", [aliceTakeId]);
        await engine.executeRaw("INSERT INTO take_horizons (take_id, claim_sha256, horizon_date, basis) VALUES ($1, 'p13h', '2027-06-01', 'stated')", [aliceTakeId]);
        await engine.executeRaw('INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index) VALUES ($1, $2, 1, 1)', [synth.id, alice.id]);

        // Rename alice onto occupied bob -> classic sync imports alice's body into bob, then carries alice's takes
        renameSync(join(root, 'people/alice-p13.md'), join(root, 'people/bob-p13.md'));
        git(root, 'add', '-A');
        git(root, 'commit', '-qm', 'rename alice onto occupied bob');
        const synced = await performSync(engine, { repoPath: root, sourceId: source, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
        expect(synced.status).toBe('synced');

        // Now run gbrain extract takes: Alice's graded take MUST survive at row 1 with quality='correct' and all child rows intact!
        await extractTakesFromDb(engine, { sourceId: source });

        const bobTakes = await engine.executeRaw<{ id: number; row_num: number; claim: string; resolved_quality: string | null }>(
          'SELECT id, row_num, claim, resolved_quality FROM takes WHERE page_id=$1 ORDER BY row_num',
          [bob.id],
        );
        expect(bobTakes.map(t => ({ id: Number(t.id), row_num: Number(t.row_num), claim: t.claim, quality: t.resolved_quality }))).toEqual([
          { id: aliceTakeId, row_num: 1, claim: 'Acme hits plan', quality: 'correct' },
          { id: expect.any(Number), row_num: 2, claim: 'Alice prefers email', quality: null },
        ]);
        expect(await engine.executeRaw('SELECT take_id FROM take_grade_cache WHERE take_id=$1', [aliceTakeId])).toHaveLength(1);
        expect(await engine.executeRaw('SELECT take_id FROM take_horizons WHERE take_id=$1', [aliceTakeId])).toHaveLength(1);
        const cites = await engine.executeRaw<{ take_page_id: number; take_row_num: number }>(
          'SELECT take_page_id, take_row_num FROM synthesis_evidence WHERE synthesis_page_id=$1',
          [synth.id],
        );
        expect(cites.map(c => [Number(c.take_page_id), Number(c.take_row_num)])).toEqual([[bob.id, 1]]);

        // Case B: destination has an unindexed live fence at row 1 with a different claim -> carried take must NOT land on row 1 and lend its grade to the different claim
        const fromU = await engine.putPage('people/p13-unidx-from', { type: 'person', title: 'From U', compiled_truth: 'A' }, { sourceId: source });
        const toU = await engine.putPage('people/p13-unidx-to', {
          type: 'person',
          title: 'To U',
          compiled_truth: ['## Takes', TAKES_FENCE_BEGIN, '| # | claim | kind | who | weight | since | source |', '|---|---|---|---|---|---|---|', '| 1 | Widget will win | bet | self | 0.7 | 2026-01 | note |', TAKES_FENCE_END].join('\n'),
        }, { sourceId: source });
        await engine.addTakesBatch([{ page_id: fromU.id, row_num: 1, claim: 'Acme will fail', kind: 'bet', holder: 'self', weight: 0.7 }]);
        await engine.resolveTake(fromU.id, 1, { outcome: true, quality: 'correct', source: 'audit', resolvedBy: 'operator' });
        await engine.transaction(tx => carryPageTakes(tx, fromU.id, toU.id));
        await extractTakesFromDb(engine, { sourceId: source });
        const toUTakes = await engine.executeRaw<{ row_num: number; claim: string; resolved_quality: string | null }>(
          'SELECT row_num, claim, resolved_quality FROM takes WHERE page_id=$1 ORDER BY row_num',
          [toU.id],
        );
        expect(toUTakes.map(t => ({ row_num: Number(t.row_num), claim: t.claim, quality: t.resolved_quality }))).toEqual([
          { row_num: 1, claim: 'Widget will win', quality: null },
        ]);
      });
    }, 120_000);

    test('repair rename-identity --apply aligns provisional takes against the new file fence before import without cross-contaminating grades', async () => {
      const id = `rif${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const root = join(home, id);
      mkdirSync(join(root, 'notes'), { recursive: true });
      git(root, 'init', '-q', '-b', 'main');
      git(root, 'config', 'user.email', 'example@example.invalid');
      git(root, 'config', 'user.name', 'Example');
      const sharedBody = Array.from({ length: 30 }, (_, i) => `- Item ${i}: shared planning context.`).join('\n');
      const oldMd = [
        '---',
        'type: note',
        'title: Plan Fence A',
        '---',
        '',
        sharedBody,
        '',
        '## Takes',
        TAKES_FENCE_BEGIN,
        '| # | claim | kind | who | weight | since | source |',
        '|---|---|---|---|---|---|---|',
        '| 1 | Acme hits plan | bet | self | 0.8 | 2026-01 | review |',
        TAKES_FENCE_END,
      ].join('\n') + '\n';
      const newMd = [
        '---',
        'type: note',
        'title: Roadmap Fence B',
        '---',
        '',
        sharedBody,
        'Added paragraph.',
        '',
        '## Takes',
        TAKES_FENCE_BEGIN,
        '| # | claim | kind | who | weight | since | source |',
        '|---|---|---|---|---|---|---|',
        '| 1 | Widget ships late | bet | self | 0.6 | 2026-01 | review |',
        '| 2 | Acme hits plan | bet | self | 0.8 | 2026-01 | review |',
        TAKES_FENCE_END,
      ].join('\n') + '\n';

      writeFileSync(join(root, 'notes', 'plan-fence.md'), oldMd);
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'initial fenced plan');

      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [id, root]);

      await withEnv(env, async () => {
        await performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
        await extractTakesFromDb(engine, { sourceId: id });
        const oldPage = (await getPageRow(id, 'notes/plan-fence'))!;

        // Inexact rename + title change + reordered takes fence -> identity downgrade
        git(root, 'mv', 'notes/plan-fence.md', 'notes/roadmap-fence.md');
        writeFileSync(join(root, 'notes', 'roadmap-fence.md'), newMd);
        git(root, 'add', '-A');
        git(root, 'commit', '-qm', 'inexact rename with reordered takes');
        await performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
        await extractTakesFromDb(engine, { sourceId: id });

        const provisional = (await getPageRow(id, 'notes/roadmap-fence'))!;
        expect(provisional.id).not.toBe(oldPage.id);

        // Grade provisional row 2 ("Acme hits plan") as correct
        await engine.resolveTake(provisional.id, 2, { outcome: true, quality: 'correct', value: 100, unit: 'pct', source: 'audit', resolvedBy: 'operator' });

        const { runRepairCommand } = await import('../src/commands/repair.ts');
        const previewOut = await captureConsole(() => runRepairCommand(engine, ['rename-identity', '--source', id, '--slug', 'notes/roadmap-fence', '--json']));
        const preview = JSON.parse(previewOut).results[0];
        await captureConsole(() => runRepairCommand(engine, ['rename-identity', '--source', id, '--slug', 'notes/roadmap-fence', '--apply', '--expect', preview.preview_hash, '--yes', '--json']));

        // Run extract-takes: Widget ships late (row 1) MUST stay ungraded, and Acme hits plan (row 2) MUST keep quality='correct'!
        await extractTakesFromDb(engine, { sourceId: id });

        const carried = (await getPageRow(id, 'notes/roadmap-fence'))!;
        expect(carried.id).toBe(oldPage.id);
        const takes = await engine.executeRaw<{ row_num: number; claim: string; resolved_quality: string | null }>(
          'SELECT row_num, claim, resolved_quality FROM takes WHERE page_id=$1 ORDER BY row_num',
          [carried.id],
        );
        expect(takes.map(t => ({ row_num: Number(t.row_num), claim: t.claim, quality: t.resolved_quality }))).toEqual([
          { row_num: 1, claim: 'Widget ships late', quality: null },
          { row_num: 2, claim: 'Acme hits plan', quality: 'correct' },
        ]);
      });
    }, 120_000);

    test('classic sync rename of segmented (>1 MiB) page onto occupied slug and direct carryPageTakes onto segmented page preserve grades without cross-contaminating claims', async () => {
      const source = `p15seg-${randomUUID().replace(/-/g, '').slice(0, 10)}`;
      const root = join(home, source);
      mkdirSync(join(root, 'people'), { recursive: true });
      git(root, 'init', '-q', '-b', 'main');
      git(root, 'config', 'user.email', 'example@example.invalid');
      git(root, 'config', 'user.name', 'Example');

      // > 1 MiB body forces body_storage='segmented'
      const filler = 'Segmented page body filler line for rename takes alignment.\n'.repeat(19_000);
      const aliceSegMd = [
        '---',
        'type: person',
        'title: Alice Seg',
        '---',
        '',
        filler,
        '## Takes',
        TAKES_FENCE_BEGIN,
        '| # | claim | kind | who | weight | since | source |',
        '|---|---|---|---|---|---|---|',
        '| 1 | Acme hits plan | bet | self | 0.8 | 2026-01 | review |',
        TAKES_FENCE_END,
      ].join('\n') + '\n';
      const bobSegMd = [
        '---',
        'type: person',
        'title: Alice Seg',
        '---',
        '',
        filler,
        '## Takes',
        TAKES_FENCE_BEGIN,
        '| # | claim | kind | who | weight | since | source |',
        '|---|---|---|---|---|---|---|',
        '| 1 | Widget ships late | bet | self | 0.6 | 2026-01 | review |',
        '| 2 | Acme hits plan | bet | self | 0.8 | 2026-01 | review |',
        TAKES_FENCE_END,
      ].join('\n') + '\n';

      writeFileSync(join(root, 'people/alice-seg.md'), aliceSegMd);
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'init segmented alice');

      await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [source, root]);
      await withEnv(env, async () => {
        const first = await performSync(engine, { repoPath: root, sourceId: source, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
        expect(['first_sync', 'synced']).toContain(first.status);

        const alice = (await getPageRow(source, 'people/alice-seg'))!;
        const [aliceMeta] = await engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE id=$1', [alice.id]);
        expect(aliceMeta?.body_storage).toBe('segmented');

        await extractTakesFromDb(engine, { sourceId: source });
        await engine.resolveTake(alice.id, 1, { outcome: true, quality: 'correct', value: 100, unit: 'pct', source: 'audit', resolvedBy: 'operator' });

        // Occupied live destination slug with no file in checkout -> forces live_destination fallback + carryRenameIdentity
        await engine.putPage('people/bob-seg', { type: 'person', title: 'Bob Seg', compiled_truth: 'Placeholder' }, { sourceId: source });

        // Rename segmented alice onto occupied bob and reorder takes in the same commit
        git(root, 'mv', 'people/alice-seg.md', 'people/bob-seg.md');
        writeFileSync(join(root, 'people/bob-seg.md'), bobSegMd);
        git(root, 'add', '-A');
        git(root, 'commit', '-qm', 'rename segmented alice onto bob with reordered fence');
        const synced = await performSync(engine, { repoPath: root, sourceId: source, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
        expect(synced.status).toBe('synced');

        const bob = (await getPageRow(source, 'people/bob-seg'))!;
        const [bobMeta] = await engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE id=$1', [bob.id]);
        expect(bobMeta?.body_storage).toBe('segmented');

        await extractTakesFromDb(engine, { sourceId: source });
        const bobTakes = await engine.executeRaw<{ row_num: number; claim: string; resolved_quality: string | null }>(
          'SELECT row_num, claim, resolved_quality FROM takes WHERE page_id=$1 ORDER BY row_num',
          [bob.id],
        );
        expect(bobTakes.map(t => ({ row_num: Number(t.row_num), claim: t.claim, quality: t.resolved_quality }))).toEqual([
          { row_num: 1, claim: 'Widget ships late', quality: null },
          { row_num: 2, claim: 'Acme hits plan', quality: 'correct' },
        ]);

        // Case B: direct carryPageTakes onto an unindexed segmented page without opts.liveFence MUST NOT place a carried graded take onto unread fence row 1
        writeFileSync(join(root, 'people/carol-seg.md'), bobSegMd.replace('title: Alice Seg', 'title: Carol Seg'));
        git(root, 'add', '-A');
        git(root, 'commit', '-qm', 'add unindexed segmented carol');
        await performSync(engine, { repoPath: root, sourceId: source, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
        const carol = (await getPageRow(source, 'people/carol-seg'))!;
        const [carolMeta] = await engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE id=$1', [carol.id]);
        expect(carolMeta?.body_storage).toBe('segmented');
        const directFrom = await engine.putPage('people/direct-seg-from', { type: 'person', title: 'Direct Seg From', compiled_truth: 'A' }, { sourceId: source });
        await engine.addTakesBatch([{ page_id: directFrom.id, row_num: 1, claim: 'Unrelated graded bet', kind: 'bet', holder: 'self', weight: 0.7 }]);
        await engine.resolveTake(directFrom.id, 1, { outcome: true, quality: 'correct', source: 'audit', resolvedBy: 'operator' });
        await engine.transaction(tx => carryPageTakes(tx, directFrom.id, carol.id));
        const directExtract = await extractTakesFromDb(engine, { sourceId: source, slugs: ['people/carol-seg'] });
        expect(directExtract.warnings.some(w => w.includes('TAKES_FENCE_HELD'))).toBe(true);
        const carolAfterDirect = await engine.executeRaw<{ row_num: number; claim: string; resolved_quality: string | null }>(
          'SELECT row_num, claim, resolved_quality FROM takes WHERE page_id=$1 ORDER BY row_num',
          [carol.id],
        );
        expect(carolAfterDirect.map(t => ({ row_num: Number(t.row_num), claim: t.claim, quality: t.resolved_quality }))).toEqual([
          { row_num: 100001, claim: 'Unrelated graded bet', quality: 'correct' },
        ]);
      });
    }, 120_000);

    test('a twin merge keeps both takes when one claim was made for two dates and graded differently on each page', async () => {
      const src = `twin-dates-${randomUUID().slice(0, 8)}`;
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES($1,$1,'{}')", [src]);
      const survivor = await engine.putPage('notes/bets-example', { type: 'note', title: 'Bets', compiled_truth: 'Same body' }, { sourceId: src });
      const twin = await engine.putPage('notes/bets-example-copy', { type: 'note', title: 'Bets', compiled_truth: 'Same body' }, { sourceId: src });
      for (const page of [survivor, twin]) {
        await engine.addTakesBatch(['2025-01', '2026-01'].map((since_date, i) => ({ page_id: page.id, row_num: i + 1, claim: 'Revenue doubles', kind: 'bet', holder: 'self', weight: 0.8, since_date })));
      }
      await engine.resolveTake(survivor.id, 1, { outcome: false, quality: 'incorrect', source: 'books', resolvedBy: 'operator' });
      await engine.resolveTake(twin.id, 2, { outcome: true, quality: 'correct', source: 'books', resolvedBy: 'operator' });

      expect(await twinMergeConflicts(engine, survivor.id, twin.id)).toEqual([]);
      await maintenanceTransaction(engine, tx => mergeTwinInto(tx, { sourceId: src, incarnation: randomUUID(), survivor: { page_id: survivor.id, slug: survivor.slug }, twin: { page_id: twin.id, slug: twin.slug } }));
      await engine.executeRaw('DELETE FROM pages WHERE id=$1', [twin.id]);
      expect(await engine.executeRaw('SELECT row_num, since_date, resolved_quality FROM takes WHERE page_id=$1 ORDER BY row_num', [survivor.id])).toEqual([
        { row_num: 1, since_date: '2025-01', resolved_quality: 'incorrect' },
        { row_num: 100_001, since_date: '2026-01', resolved_quality: 'correct' },
      ]);
    }, 120_000);

    test('gbrain think --take after a rename gives the new take a number of its own, and the moved take keeps its grade', async () => {
      const source = `think-${randomUUID().replace(/-/g, '').slice(0, 10)}`;
      const root = join(home, source);
      mkdirSync(join(root, 'people'), { recursive: true });
      git(root, 'init', '-q', '-b', 'main');
      git(root, 'config', 'user.email', 'example@example.invalid');
      git(root, 'config', 'user.name', 'Example');
      const page = (since: string) => ['---', 'type: person', 'title: Alice Example', '---', '', 'Alice Example runs planning at Acme Example.', '', '## Takes', '', TAKES_FENCE_BEGIN,
        '| # | claim | kind | who | weight | since | source |', '|---|---|---|---|---|---|---|', `| 1 | Revenue doubles | bet | self | 0.8 | ${since} | memo |`, TAKES_FENCE_END].join('\n') + '\n';
      writeFileSync(join(root, 'people/alice-think.md'), page('2025-03'));
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'add alice');
      await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [source, root]);
      const NEW_CLAIM = 'Alice Example will run the 2027 offsite.';
      configureGateway({ chat_model: 'anthropic:claude-haiku-4-5-20251001', env: { ANTHROPIC_API_KEY: 'test-key' } });
      __setChatTransportForTests(async () => {
        const text = JSON.stringify({ answer: NEW_CLAIM, citations: [], gaps: [] });
        return { text, blocks: [{ type: 'text' as const, text }], stopReason: 'end' as const, usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
          model: 'anthropic:claude-haiku-4-5-20251001', providerId: 'anthropic' };
      });
      const repoPath = await engine.getConfig('sync.repo_path');
      try {
        await withEnv(env, async () => {
          await engine.setConfig('sync.repo_path', root);
          _resetWriteThroughCacheForTest();
          const sync = () => performSync(engine, { repoPath: root, sourceId: source, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
          await sync();
          await extractTakesFromDb(engine, { sourceId: source });
          const alice = (await getPageRow(source, 'people/alice-think'))!;
          await engine.resolveTake(alice.id, 1, { outcome: false, quality: 'incorrect', source: 'books', resolvedBy: 'operator' });
          const [moved] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1', [alice.id]);

          await engine.putPage('people/bob-think', { type: 'person', title: 'Placeholder', compiled_truth: 'Placeholder' }, { sourceId: source });
          git(root, 'mv', 'people/alice-think.md', 'people/bob-think.md');
          writeFileSync(join(root, 'people/bob-think.md'), page('2026-03'));
          git(root, 'add', '-A');
          git(root, 'commit', '-qm', 'rename alice and restate the bet for another date');
          expect((await sync()).status).toBe('synced');
          const bob = (await getPageRow(source, 'people/bob-think'))!;

          const printed = JSON.parse(await captureConsole(() => runThinkCli(engine, ['What will Alice Example run?', '--take', '--anchor', 'people/bob-think', '--source', source, '--json'])));
          const stored = await engine.executeRaw<{ id: number; row_num: number; claim: string; since_date: string | null; resolved_quality: string | null }>(
            'SELECT id, row_num, claim, since_date, resolved_quality FROM takes WHERE page_id=$1 ORDER BY row_num', [bob.id]);
          expect(stored.map(t => [Number(t.row_num), t.claim, t.since_date, t.resolved_quality])).toEqual([
            [100_001, 'Revenue doubles', '2025-03', 'incorrect'],
            [100_002, NEW_CLAIM, null, null],
          ]);
          expect(stored[0]!.id).toBe(moved!.id);
          expect(printed.take_row).toBe(100_002);
          expect(parseTakesFence(readFileSync(join(root, 'people/bob-think.md'), 'utf8')).takes.map(t => [t.rowNum, t.claim])).toEqual([[1, 'Revenue doubles'], [100_002, NEW_CLAIM]]);

          const listed = await captureConsole(() => runTakes(engine, ['people/bob-think']));
          expect(listed).toContain('#100001 [bet • self • w=0.80 • 2025-03]');
          expect(listed).toContain('Numbers above #100000 are expected');
          expect(JSON.parse(await captureConsole(() => runTakes(engine, ['people/bob-think', '--json']))).length).toBe(2);
        });
      } finally {
        __setChatTransportForTests(null);
        resetGateway();
        await engine.setConfig('sync.repo_path', repoPath ?? '');
        _resetWriteThroughCacheForTest();
      }
    }, 120_000);

    test('a row typed by hand after a rename never takes the grade of a moved take, through sync and gbrain takes rebuild', async () => {
      const source = `typed-${randomUUID().replace(/-/g, '').slice(0, 10)}`;
      const root = join(home, source);
      mkdirSync(join(root, 'people'), { recursive: true });
      git(root, 'init', '-q', '-b', 'main');
      git(root, 'config', 'user.email', 'example@example.invalid');
      git(root, 'config', 'user.name', 'Example');
      const page = (since: string) => ['---', 'type: person', 'title: Alice Example', '---', '', 'Alice Example runs planning at Acme Example.', '', '## Takes', '', TAKES_FENCE_BEGIN,
        '| # | claim | kind | who | weight | since | source |', '|---|---|---|---|---|---|---|', `| 1 | Revenue doubles | bet | self | 0.8 | ${since} | memo |`, TAKES_FENCE_END].join('\n') + '\n';
      writeFileSync(join(root, 'people/alice-typed.md'), page('2025-03'));
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'add alice');
      await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [source, root]);
      const repoPath = await engine.getConfig('sync.repo_path');
      try {
        await withEnv(env, async () => {
          await engine.setConfig('sync.repo_path', root);
          _resetWriteThroughCacheForTest();
          const sync = () => performSync(engine, { repoPath: root, sourceId: source, noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
          await sync();
          await extractTakesFromDb(engine, { sourceId: source });
          const alice = (await getPageRow(source, 'people/alice-typed'))!;
          await engine.resolveTake(alice.id, 1, { outcome: false, quality: 'incorrect', source: 'books', resolvedBy: 'operator' });
          const [moved] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id=$1', [alice.id]);

          await engine.putPage('people/bob-typed', { type: 'person', title: 'Placeholder', compiled_truth: 'Placeholder' }, { sourceId: source });
          git(root, 'mv', 'people/alice-typed.md', 'people/bob-typed.md');
          writeFileSync(join(root, 'people/bob-typed.md'), page('2026-03'));
          git(root, 'add', '-A');
          git(root, 'commit', '-qm', 'rename alice and restate the bet for another date');
          expect((await sync()).status).toBe('synced');
          const bob = (await getPageRow(source, 'people/bob-typed'))!;

          const path = join(root, 'people/bob-typed.md');
          writeFileSync(path, readFileSync(path, 'utf8').replace(TAKES_FENCE_END, `| 2 | Revenue doubles | bet | self | 0.8 | 2027-03 | memo |\n${TAKES_FENCE_END}`));
          git(root, 'add', '-A');
          git(root, 'commit', '-qm', 'type the next row by hand');
          expect((await sync()).status).toBe('synced');
          const stored = () => engine.executeRaw<{ id: number; row_num: number; since_date: string; resolved_quality: string | null }>(
            'SELECT id, row_num, since_date, resolved_quality FROM takes WHERE page_id=$1 AND resolved_quality IS NOT NULL ORDER BY row_num', [bob.id]);
          expect(await stored()).toEqual([{ id: moved!.id, row_num: 100_001, since_date: '2025-03', resolved_quality: 'incorrect' }]);
          await captureConsole(() => runTakes(engine, ['rebuild', 'people/bob-typed', '--source-id', source]));
          expect(await engine.executeRaw('SELECT row_num, since_date, resolved_quality FROM takes WHERE page_id=$1 AND row_num<100000 ORDER BY row_num', [bob.id])).toEqual([
            { row_num: 1, since_date: '2026-03', resolved_quality: null },
            { row_num: 2, since_date: '2027-03', resolved_quality: null },
          ]);
        });
      } finally {
        await engine.setConfig('sync.repo_path', repoPath ?? '');
        _resetWriteThroughCacheForTest();
      }
    }, 120_000);
  });
}
