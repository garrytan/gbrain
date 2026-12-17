/**
 * #12095: a single bad managed synthesis output (a retitled re-run child whose
 * retained slug no longer matches its committed journal row, or a live page
 * whose canonical file is missing or drifted before admission) must settle into
 * a per-output PostprocessConflict with its read-only fix intact, rather than
 * wedging nightly Dream summary, generation activation, and cooldown forever.
 * Genuine run-scoped and fatal errors remain fatal.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runPhaseSynthesize } from '../src/core/cycle/synthesize.ts';
import { loadCommittedSynthesisOutputs, postprocessManagedSynthesis } from '../src/core/cycle/synthesize-postprocess.ts';
import { POSTPROCESS_PENDING_KEY, recordPostprocessPass } from '../src/core/cycle/synthesize-postprocess-deferral.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { opError } from '../src/core/ops/contract.ts';
import * as preparedMaintenance from '../src/core/persistence/prepared-maintenance.ts';
import { CANONICAL_FILE_MISSING, SOURCE_CHECKOUT_MISSING } from '../src/core/persistence/publication-failure.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { interruptAfterChild, managedSynthesisFixture, type SynthesisFixture } from './helpers/managed-synthesis-fixture.ts';

const backends = testBackends();
const engines: BrainEngine[] = [];
let dataDir: string;
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'gbrain-dream-wedge-12095-'));
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
  if (backends.includes('pglite')) {
    const engine = new PGLiteEngine();
    await engine.connect({ database_path: dataDir });
    await engine.initSchema();
    engines.push(engine);
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push(pg.engine);
    closePostgres = pg.close;
  }
}, 120_000);

afterAll(async () => {
  for (const engine of engines) {
    await disposePersistenceConsumer(engine);
    await engine.disconnect();
  }
  await closePostgres?.();
  resetGateway();
  rmSync(dataDir, { recursive: true, force: true });
});

const fixture = (run: (f: SynthesisFixture) => Promise<void>, outputCount = 2) =>
  managedSynthesisFixture(engines, run, outputCount);

async function reflectionSlugs(engine: BrainEngine, sourceId: string): Promise<string[]> {
  const rows = await engine.executeRaw<{ slug: string }>(
    "SELECT slug FROM pages WHERE source_id=$1 AND slug LIKE 'wiki/personal/reflections/session%' ORDER BY slug",
    [sourceId],
  );
  return rows.map(r => r.slug);
}

test('#12095: retitled re-run child settles into recovery_required PostprocessConflict without wedging sibling, summary, generation, or cooldown', async () => {
  await fixture(async ({ engine, sourceId, root, opts, calls }) => {
    await interruptAfterChild(engine, sourceId, opts);
    const [badOriginalSlug, healthySlug] = await reflectionSlugs(engine, sourceId);
    expect(badOriginalSlug).toBeTruthy();
    expect(healthySlug).toBeTruthy();
    const retitledSlug = 'wiki/personal/reflections/retitled-rerun-example';

    await engine.executeRaw(
      `UPDATE subagent_tool_executions
          SET input = jsonb_set(input, '{slug}', to_jsonb($2::text))
        WHERE tool_name = 'brain_put_page'
          AND input->>'slug' = $3
          AND job_id IN (SELECT id FROM minion_jobs WHERE data->>'source_id' = $1)`,
      [sourceId, retitledSlug, badOriginalSlug],
    );
    await engine.executeRaw("DELETE FROM config WHERE key='dream.synthesize.last_completion_ts'");

    const spent = calls();
    const first = await runPhaseSynthesize(engine, opts);
    expect({ status: first.status, error: first.error }).toEqual({ status: 'warn', error: undefined });
    expect(calls()).toBe(spent);
    expect(first.details.written_slugs).toEqual([healthySlug]);
    expect(first.details.pages_written).toBe(1);

    const conflicts = first.details.postprocess_conflicts as Array<{
      slug: string; source_id: string; request_id: string; code: string; message: string; fix: { argv: string[] };
    }>;
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      slug: retitledSlug,
      source_id: sourceId,
      code: 'recovery_required',
      fix: { argv: ['gbrain', 'sources', 'writer', 'status', '--source', sourceId, '--json'] },
    });
    expect(conflicts[0]!.message).toContain(retitledSlug);
    expect(conflicts[0]!.message).toContain(sourceId);

    // Healthy sibling was verified, stamped, and included in the Dream summary.
    const healthyPage = (await engine.readPageSnapshot(healthySlug!, { sourceId }))!.page;
    expect(healthyPage.frontmatter.dream_generated).toBe(true);
    expect(healthyPage.compiled_truth).not.toContain('"an entirely invented');
    const summarySlug = String(first.details.summary_slug);
    const summary = (await engine.readPageSnapshot(summarySlug, { sourceId }))!;
    expect(summary.page.compiled_truth).toContain(`[[${healthySlug}]]`);
    expect(summary.page.compiled_truth).not.toContain(`[[${retitledSlug}]]`);
    expect(readFileSync(join(root, `${summarySlug}.md`), 'utf8')).toContain(`[[${healthySlug}]]`);

    // Generation activation and cooldown stamp both completed.
    expect((first.details.synthesis_generations as { activated: number }).activated).toBeGreaterThanOrEqual(1);
    expect(await engine.getConfig('dream.synthesize.last_completion_ts')).not.toBeNull();

    // Next cycle warns zero times and completes cleanly.
    await disposePersistenceConsumer(engine);
    const second = await runPhaseSynthesize(engine, opts);
    expect({ status: second.status, error: second.error, conflicts: second.details.postprocess_conflicts }).toEqual({
      status: 'ok',
      error: undefined,
      conflicts: undefined,
    });
    expect(calls()).toBe(spent);
  }, 2);
}, 120_000);

test('#12095: pre-admission canonical_file_missing settles into source_changed PostprocessConflict with reconcile fix and recovers once restored', async () => {
  await fixture(async ({ engine, sourceId, root, opts, calls }) => {
    await interruptAfterChild(engine, sourceId, opts);
    const [ghostSlug, healthySlug] = await reflectionSlugs(engine, sourceId);
    const ghostSnapshot = (await engine.readPageSnapshot(ghostSlug!, { sourceId }))!;
    const ghostPath = join(root, `${ghostSlug}.md`);
    rmSync(ghostPath);
    await engine.executeRaw("DELETE FROM config WHERE key='dream.synthesize.last_completion_ts'");

    const spent = calls();
    const first = await runPhaseSynthesize(engine, opts);
    expect({ status: first.status, error: first.error }).toEqual({ status: 'warn', error: undefined });
    expect(calls()).toBe(spent);
    expect(first.details.written_slugs).toEqual([healthySlug]);
    expect(first.details.pages_written).toBe(1);

    const conflicts = first.details.postprocess_conflicts as Array<{
      slug: string; source_id: string; request_id: string; code: string; detail?: string; message: string; fix: { argv: string[] };
    }>;
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      slug: ghostSlug,
      source_id: sourceId,
      code: 'source_changed',
      detail: CANONICAL_FILE_MISSING,
      fix: { argv: ['gbrain', 'sources', 'reconcile', sourceId, ghostSlug, '--brain', 'host', '--preview', '--json'] },
    });
    expect(conflicts[0]!.message).toContain(ghostSlug!);
    expect(conflicts[0]!.message).toContain(CANONICAL_FILE_MISSING);

    // Pre-admission refusal never adds a maintenance request row for the ghost page.
    expect(await engine.executeRaw(
      "SELECT 1 FROM persistence_requests WHERE source_id=$1 AND slug=$2 AND intent->>'kind'='managed_maintenance_page'",
      [sourceId, ghostSlug],
    )).toEqual([]);

    // Sibling, Dream summary, generation activation, and cooldown all completed.
    expect((await engine.readPageSnapshot(healthySlug!, { sourceId }))!.page.frontmatter.dream_generated).toBe(true);
    const summarySlug = String(first.details.summary_slug);
    const summary = (await engine.readPageSnapshot(summarySlug, { sourceId }))!;
    expect(summary.page.compiled_truth).toContain(`[[${healthySlug}]]`);
    expect(summary.page.compiled_truth).not.toContain(`[[${ghostSlug}]]`);
    expect((first.details.synthesis_generations as { activated: number }).activated).toBeGreaterThanOrEqual(1);
    expect(await engine.getConfig('dream.synthesize.last_completion_ts')).not.toBeNull();

    // Second cycle while file is still missing stays clean (no repeated conflict or new journal row).
    await disposePersistenceConsumer(engine);
    const second = await runPhaseSynthesize(engine, opts);
    expect({ status: second.status, error: second.error, conflicts: second.details.postprocess_conflicts }).toEqual({
      status: 'ok',
      error: undefined,
      conflicts: undefined,
    });
    expect(await engine.executeRaw(
      "SELECT 1 FROM persistence_requests WHERE source_id=$1 AND slug=$2 AND intent->>'kind'='managed_maintenance_page'",
      [sourceId, ghostSlug],
    )).toEqual([]);

    // Once the operator restores the canonical file from DB, the next cycle finishes postprocessing cleanly.
    writeFileSync(ghostPath, serializePageToMarkdown(ghostSnapshot.page, ghostSnapshot.tags));
    await disposePersistenceConsumer(engine);
    const third = await runPhaseSynthesize(engine, opts);
    expect({ status: third.status, error: third.error }).toEqual({ status: 'ok', error: undefined });
    expect(third.details.written_slugs).toEqual([ghostSlug]);
    expect((await engine.readPageSnapshot(ghostSlug!, { sourceId }))!.page.frontmatter.dream_generated).toBe(true);
    expect(calls()).toBe(spent);
  }, 2);
}, 120_000);

test('#12095: pre-admission file_database_drift settles into source_changed PostprocessConflict with reconcile audit fix without overwriting local edit', async () => {
  await fixture(async ({ engine, sourceId, root, opts, calls }) => {
    await interruptAfterChild(engine, sourceId, opts);
    const [driftedSlug, healthySlug] = await reflectionSlugs(engine, sourceId);
    const driftedPath = join(root, `${driftedSlug}.md`);
    const localEdit = '---\ntitle: Uncoordinated local edit\ntype: note\n---\nOperator local edit on disk.\n';
    writeFileSync(driftedPath, localEdit);
    await engine.executeRaw("DELETE FROM config WHERE key='dream.synthesize.last_completion_ts'");

    const spent = calls();
    const first = await runPhaseSynthesize(engine, opts);
    expect({ status: first.status, error: first.error }).toEqual({ status: 'warn', error: undefined });
    expect(calls()).toBe(spent);
    expect(first.details.written_slugs).toEqual([healthySlug]);
    expect(first.details.pages_written).toBe(1);

    const conflicts = first.details.postprocess_conflicts as Array<{
      slug: string; source_id: string; request_id: string; code: string; detail?: string; message: string; fix: { argv: string[] };
    }>;
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      slug: driftedSlug,
      source_id: sourceId,
      code: 'source_changed',
      detail: 'file_database_drift',
      fix: { argv: ['gbrain', 'sources', 'reconcile', sourceId, '--brain', 'host', '--audit', '--conflicts', '--json'] },
    });
    expect(conflicts[0]!.message).toContain(driftedSlug!);
    expect(conflicts[0]!.message).toContain('file_database_drift');

    // Local file bytes were never overwritten and no maintenance request was admitted.
    expect(readFileSync(driftedPath, 'utf8')).toBe(localEdit);
    expect(await engine.executeRaw(
      "SELECT 1 FROM persistence_requests WHERE source_id=$1 AND slug=$2 AND intent->>'kind'='managed_maintenance_page'",
      [sourceId, driftedSlug],
    )).toEqual([]);

    // Healthy sibling, summary, generation activation, and cooldown all completed.
    expect((await engine.readPageSnapshot(healthySlug!, { sourceId }))!.page.frontmatter.dream_generated).toBe(true);
    const summarySlug = String(first.details.summary_slug);
    expect((await engine.readPageSnapshot(summarySlug, { sourceId }))!.page.compiled_truth).toContain(`[[${healthySlug}]]`);
    expect(await engine.getConfig('dream.synthesize.last_completion_ts')).not.toBeNull();

    // Next cycle stays clean without re-warning or clobbering the drifted file.
    await disposePersistenceConsumer(engine);
    const second = await runPhaseSynthesize(engine, opts);
    expect({ status: second.status, error: second.error, conflicts: second.details.postprocess_conflicts }).toEqual({
      status: 'ok',
      error: undefined,
      conflicts: undefined,
    });
    expect(readFileSync(driftedPath, 'utf8')).toBe(localEdit);
    expect(calls()).toBe(spent);
  }, 2);
}, 120_000);

test('#12095: multiple bad outputs (retitled + missing file) are both surfaced in one pass instead of hiding behind the first error', async () => {
  await fixture(async ({ engine, sourceId, root, opts }) => {
    await interruptAfterChild(engine, sourceId, opts);
    const [retitledOrigSlug, ghostSlug, healthySlug] = await reflectionSlugs(engine, sourceId);
    const retitledSlug = 'wiki/personal/reflections/retitled-combined-example';
    await engine.executeRaw(
      `UPDATE subagent_tool_executions
          SET input = jsonb_set(input, '{slug}', to_jsonb($2::text))
        WHERE tool_name = 'brain_put_page'
          AND input->>'slug' = $3
          AND job_id IN (SELECT id FROM minion_jobs WHERE data->>'source_id' = $1)`,
      [sourceId, retitledSlug, retitledOrigSlug],
    );
    rmSync(join(root, `${ghostSlug}.md`));
    await engine.executeRaw("DELETE FROM config WHERE key='dream.synthesize.last_completion_ts'");

    const result = await runPhaseSynthesize(engine, opts);
    expect({ status: result.status, error: result.error }).toEqual({ status: 'warn', error: undefined });
    expect(result.details.written_slugs).toEqual([healthySlug]);
    const conflicts = result.details.postprocess_conflicts as Array<{ slug: string; code: string; detail?: string }>;
    expect(conflicts).toHaveLength(2);
    expect(conflicts).toEqual(expect.arrayContaining([
      expect.objectContaining({ slug: retitledSlug, code: 'recovery_required' }),
      expect.objectContaining({ slug: ghostSlug, code: 'source_changed', detail: CANONICAL_FILE_MISSING }),
    ]));
    expect(await engine.getConfig('dream.synthesize.last_completion_ts')).not.toBeNull();
  }, 3);
}, 120_000);

test('#12095: a committed output missing its transcript on this pass keeps its recoverable carried entry pending instead of settling it', async () => {
  await fixture(async ({ engine, sourceId, root, opts }) => {
    await interruptAfterChild(engine, sourceId, opts);
    const [slug] = await reflectionSlugs(engine, sourceId);
    const authority = (await preparedMaintenance.maintenancePreflight(engine, sourceId, root))!;
    const [job] = await engine.executeRaw<{ id: number | bigint; idempotency_key: string }>(
      "SELECT id, idempotency_key FROM minion_jobs WHERE data->>'source_id'=$1 ORDER BY id DESC LIMIT 1",
      [sourceId],
    );
    const childId = Number(job.id);
    const outputs = await loadCommittedSynthesisOutputs(engine, authority, [childId]);
    expect(outputs).toHaveLength(1);
    const output = outputs[0]!;
    const requestId = String(output.request.request_id);
    const revision = String(output.request.outcome?.revision);
    await recordPostprocessPass(engine, sourceId, authority.writer.sourceIncarnation, {
      settled: [],
      carry: [{
        request_id: requestId,
        slug: slug!,
        input_slug: output.input_slug,
        revision,
        job_key: job.idempotency_key,
        raw_source: 'conversations/transient-missing-example',
        transcript_hash: 'hash-example',
      }],
    });
    const processed = await postprocessManagedSynthesis(
      engine,
      authority,
      [{ slug: slug!, source_id: sourceId, raw_source: 'conversations/transient-missing-example' }],
      [childId],
      new Map([[childId, 'conversations/transient-missing-example']]),
      [],
      { cycleDate: opts.date, quoteVerify: false, sinceByTranscript: new Map(), committedOutputs: { outputs } },
    );
    expect(processed.conflicts).toEqual([]);
    expect(processed.pending).toBe(1);
    const stored = JSON.parse(await engine.getConfig(POSTPROCESS_PENDING_KEY) ?? '{}') as Record<string, { pending: Array<{ request_id: string }> } | undefined>;
    expect(stored[sourceId]?.pending.map(p => p.request_id)).toEqual([requestId]);
  }, 1);
}, 120_000);

test('#12095: genuine run-scoped source_changed and infrastructure errors remain fatal and never settle into PostprocessConflict', async () => {
  await fixture(async ({ engine, sourceId, opts }) => {
    await interruptAfterChild(engine, sourceId, opts);
    const [slug] = await reflectionSlugs(engine, sourceId);
    await engine.executeRaw("DELETE FROM config WHERE key='dream.synthesize.last_completion_ts'");

    const fatalCases: Array<{ name: string; error: () => Error }> = [
      {
        name: 'source incarnation changed (run-scoped source_changed without per-output detail)',
        error: () => opError('source_changed', 'The accepted maintenance source changed.', 'Source incarnation changed.'),
      },
      {
        name: 'whole checkout missing (source_checkout_missing)',
        error: () => opError('source_changed', 'The canonical checkout is missing.', 'Restore checkout.', { detail: SOURCE_CHECKOUT_MISSING }),
      },
      {
        name: 'database connection lost',
        error: () => opError('connection_lost', 'Database connection lost.', 'Retry once DB is reachable.'),
      },
      {
        name: 'owner unavailable',
        error: () => opError('owner_unavailable', 'Source owner unavailable.', 'Check writer owner.'),
      },
      {
        name: 'storage disk full',
        error: () => opError('storage_error', 'Synthetic disk full.', 'Free disk space.', { detail: 'disk_full' }),
      },
      {
        name: 'receipt-backed post-admission source_changed (file_database_drift with writeRequest)',
        error: () => Object.assign(
          opError('source_changed', 'Post-admission drift conflict.', 'Read receipt.', { detail: 'file_database_drift' }),
          { writeRequest: { request_id: randomUUID(), state: 'conflict' } },
        ),
      },
      {
        name: 'receipt-backed post-admission source_changed (canonical_file_missing with writeRequest)',
        error: () => Object.assign(
          opError('source_changed', 'Post-admission missing canonical file.', 'Read receipt.', { detail: CANONICAL_FILE_MISSING }),
          { writeRequest: { request_id: randomUUID(), state: 'conflict' } },
        ),
      },
    ];

    // Real validateMaintenance path (no publishMaintenancePage mock): mutating sources.incarnation after preflight fails the phase.
    {
      const origRead = engine.readPageSnapshot;
      const [{ incarnation: origIncarnation }] = await engine.executeRaw<{ incarnation: string }>(
        'SELECT incarnation::text FROM sources WHERE id=$1', [sourceId],
      );
      let mutated = false;
      const readSpy = spyOn(engine, 'readPageSnapshot').mockImplementation(async function (this: BrainEngine, target, options) {
        const snap = await origRead.call(this, target, options);
        if (this === engine && !mutated && target === slug && options?.sourceId === sourceId) {
          mutated = true;
          await engine.executeRaw('UPDATE sources SET incarnation=$2::uuid WHERE id=$1', [sourceId, randomUUID()]);
        }
        return snap;
      });
      let failed: Awaited<ReturnType<typeof runPhaseSynthesize>>;
      try {
        failed = await runPhaseSynthesize(engine, opts);
      } finally {
        readSpy.mockRestore();
        await engine.executeRaw('UPDATE sources SET incarnation=$2::uuid WHERE id=$1', [sourceId, origIncarnation]);
        await disposePersistenceConsumer(engine);
      }
      expect(mutated).toBe(true);
      expect(failed.status, 'real validateMaintenance incarnation source_changed').toBe('fail');
      expect(failed.details.postprocess_conflicts).toBeUndefined();
      expect(await engine.getConfig('dream.synthesize.last_completion_ts')).toBeNull();
      expect((await engine.readPageSnapshot(slug!, { sourceId }))!.page.frontmatter.dream_generated).toBeUndefined();
    }

    for (const { name, error } of fatalCases) {
      const spy = spyOn(preparedMaintenance, 'publishMaintenancePage').mockImplementation(async () => {
        throw error();
      });
      let failed: Awaited<ReturnType<typeof runPhaseSynthesize>>;
      try {
        failed = await runPhaseSynthesize(engine, opts);
      } finally {
        spy.mockRestore();
        await disposePersistenceConsumer(engine);
      }
      expect(failed.status, name).toBe('fail');
      expect(failed.details.postprocess_conflicts, name).toBeUndefined();
      expect(await engine.getConfig('dream.synthesize.last_completion_ts'), name).toBeNull();
      expect((await engine.readPageSnapshot(slug!, { sourceId }))!.page.frontmatter.dream_generated, name).toBeUndefined();
    }
  }, 1);
}, 120_000);
