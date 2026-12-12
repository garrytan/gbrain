import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends, type TestBackend } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import {
  BackgroundChatRefusedError,
  backgroundChatPermittedSql,
  checkBackgroundChatSource,
  checkBackgroundChatSources,
  intersectBackgroundChatScope,
  listPermittedBackgroundChatSources,
  withBackgroundChatPreflight,
} from '../src/core/background-chat-policy.ts';
import { __resetGuardrailProvidersForTests, registerGuardrailProvider, unregisterGuardrailProvider, type GuardrailInput } from '../src/core/guardrails.ts';
import { importCodeFile, importFromContent } from '../src/core/import-file.ts';
import { runImportGuardrails, runSourceScopedImageOcr } from '../src/core/import-background-chat.ts';
import { embedStaleImages, planStaleImageWork } from '../src/core/embed-stale-images.ts';
import { extractIncrementalF6ForSync } from '../src/core/facts/f6-incremental.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { JobDeferredError } from '../src/core/minions/errors.ts';
import { conflictSweepTail } from '../src/core/ai/decide/sweep.ts';
import { sourceAtomPolicySkip, SOURCE_ATOM_OPT_OUT_SQL } from '../src/core/cycle/source-atom-policy.ts';
import { callJudgment } from '../src/core/content-repair/llm.ts';
import { dailyLedger, FENCE_REPAIR_LEDGER } from '../src/core/budget/daily-ledger.ts';
import { attemptStore } from '../src/core/fence-repair/attempts.ts';
import { makeSubagentHandler } from '../src/core/minions/handlers/subagent.ts';
import { invokeSubagentLegacyTurn, runSubagentWithBackgroundChat } from '../src/core/minions/handlers/subagent-background-chat.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { runPhaseSynthesize, runSubagentsInline } from '../src/core/cycle/synthesize.ts';
import { runPhasePatterns } from '../src/core/cycle/patterns.ts';
import { patternsCadenceKey } from '../src/core/cycle/patterns-plan.ts';
import { countDeadDreamSubmissions } from '../src/core/cycle/dream-breaker.ts';
import { guardDelegatedTools } from '../src/core/minions/delegated-tools.ts';
import { runSkillOptWithBackgroundChat } from '../src/core/skillopt/background-chat.ts';
import { buildWriteCaptureRegistry } from '../src/core/skillopt/write-capture.ts';
import { __setChatTransportForTests, chat, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { withAIInvocationGuard } from '../src/core/ai/invocation-guard.ts';
import { markAIInvocationRefused } from '../src/core/ai/invocation-guard-scope.ts';
import { runPhaseGradeTakes } from '../src/core/cycle/grade-takes.ts';
import { runGuardedGrounding } from '../src/core/cycle/synthesize-background-chat.ts';
import { chronicleSettings } from '../src/core/chronicle/config.ts';
import { CHRONICLE_EXTRACTOR_VERSION, type ChronicleLedgerRow } from '../src/core/chronicle/contract.ts';
import { recordChronicleDecision } from '../src/core/chronicle/ledger.ts';
import { executeChronicleRow, claimChronicleRow } from '../src/core/chronicle/execute.ts';
import { runPhaseChronicle } from '../src/core/cycle/chronicle.ts';
import { defaultJudge } from '../src/core/chronicle/extract-events.ts';
import { runPhaseDrift } from '../src/core/cycle/drift.ts';
import { classifyAbortError } from '../src/core/skillopt/orchestrator.ts';
import { isBackgroundChatSkippedSubagentResult } from '../src/core/minions/handlers/subagent-background-chat.ts';
import { ALL_SOURCES } from '../src/core/source-id.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import type { MinionJobContext, ToolDef } from '../src/core/minions/types.ts';

const MARKER_A = 'MARKER_A_ALLOWED_SYNTHETIC';
const MARKER_B = 'MARKER_B_WITHHELD_SYNTHETIC';
const model = 'openai:gpt-4o-mini';
const syntheticChat = {
  text: '{"score":0.9,"content_type":"meeting","reasons":["example"]}', blocks: [], stopReason: 'end' as const,
  usage: { input_tokens: 1000, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 0 }, model, providerId: 'openai',
};
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2m0AAAAASUVORK5CYII=',
  'base64',
);

async function seedSource(
  engine: BrainEngine,
  id: string,
  config: Record<string, unknown>,
  opts: { localPath?: string; archived?: boolean } = {},
): Promise<string> {
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path, config, archived)
     VALUES ($1, $2, $3, $4::jsonb, $5)
     ON CONFLICT (id) DO UPDATE
       SET local_path = EXCLUDED.local_path,
           config = EXCLUDED.config,
           archived = EXCLUDED.archived`,
    [id, id, opts.localPath ?? null, config, opts.archived ?? false],
  );
  const rows = await engine.executeRaw<{ incarnation: string }>(
    `SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`,
    [id],
  );
  return rows[0]!.incarnation;
}

function makeJobCtx(id: number, data: Record<string, unknown>): MinionJobContext {
  return {
    id,
    name: 'subagent',
    data,
    attempt: 1,
    maxAttempts: 3,
    queue: 'default',
    signal: new AbortController().signal,
    shutdownSignal: new AbortController().signal,
    heartbeat: async () => {},
    updateProgress: async () => {},
    updateTokens: async () => {},
    log: () => {},
  } as unknown as MinionJobContext;
}

for (const backend of testBackends() as TestBackend[]) {
  describe(`background_chat PR 1 integration (${backend})`, () => {
    let engine: BrainEngine;
    let closePostgres: (() => Promise<void>) | undefined;
    let tmpDir: string;
    let schemaVersion: string;

    beforeAll(async () => {
      tmpDir = mkdtempSync(join(tmpdir(), `gbrain-bgchat-${backend}-`));
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        closePostgres = pg.close;
      } else {
        const pgLite = new PGLiteEngine();
        await pgLite.connect({});
        await pgLite.initSchema();
        engine = pgLite;
      }
      schemaVersion = (await engine.getConfig('version'))!;
    }, 180_000);

    afterEach(() => {
      __setChatTransportForTests(null);
      resetGateway();
    });

    afterAll(async () => {
      __setChatTransportForTests(null);
      resetGateway();
      if (closePostgres) await closePostgres();
      else await engine.disconnect();
      rmSync(tmpDir, { recursive: true, force: true });
    }, 60_000);

    beforeEach(async () => {
      if (backend === 'pglite') {
        await resetPgliteState(engine as PGLiteEngine);
      } else {
        await engine.executeRaw(`TRUNCATE pages, content_chunks, sources, minion_jobs, subagent_messages, subagent_tool_executions, budget_ledger, budget_reservations, chronicle_page_state, take_grade_cache, config RESTART IDENTITY CASCADE`);
        await engine.executeRaw(`INSERT INTO sources (id, name, config, archived) VALUES ('default', 'default', '{}'::jsonb, false) ON CONFLICT DO NOTHING`);
      }
      await engine.setConfig('version', schemaVersion);
      await seedSource(engine, 'source-a', { background_chat: true });
      await seedSource(engine, 'source-b', { background_chat: false });
      await seedSource(engine, 'source-c', {});
    });

    for (const path of ['worker', 'inline']) {
      test(`policy skip from a stale ${path} cannot cancel the winning reclaim`, async () => {
        const queue = new MinionQueue(engine);
        const job = await queue.add('subagent', {}, { max_stalled: 3 }, { allowProtectedSubmit: true });
        let winner: string | undefined;
        const stale = async () => {
          await engine.executeRaw(`UPDATE minion_jobs SET lock_until = now() - interval '1 hour' WHERE id=$1`, [job.id]);
          await queue.handleStalled(0);
          const claims = await Promise.all(['worker-b', 'worker-c'].map(token => queue.claim(token, 60_000, job.queue, ['subagent'])));
          expect(claims.filter(Boolean)).toHaveLength(1);
          winner = claims.find(Boolean)!.lock_token!;
          return { stop_reason: 'source_background_chat_off', pages_written: 0 };
        };
        if (path === 'worker') {
          const worker = new MinionWorker(engine);
          worker.register('subagent', stale);
          const first = await queue.claim('worker-a', 60_000, job.queue, ['subagent']);
          const timer = setInterval(() => {}, 60_000);
          try { await worker['executeJob'](first!, 'worker-a', new AbortController(), timer); }
          finally { clearInterval(timer); }
          const current = await queue.getJob(job.id);
          expect([current?.status, current?.lock_token]).toEqual(['active', winner]);
        } else {
          const claim = queue.claim.bind(queue);
          queue.claim = async (...args) => {
            if (winner) await queue.completeJob(job.id, winner, {});
            return claim(...args);
          };
          await runSubagentsInline(engine, queue, job.queue, undefined, stale);
          expect((await queue.getJob(job.id))?.status).toBe('completed');
        }
      });
    }

    test('policy skip after tokens is not a patterns breaker death', async () => {
      const queue = new MinionQueue(engine);
      const job = await queue.add('subagent', {}, { idempotency_key: 'dream:patterns:example' }, { allowProtectedSubmit: true });
      await queue.claim('worker-a', 60_000, job.queue, ['subagent']);
      await engine.executeRaw('UPDATE minion_jobs SET tokens_input=10 WHERE id=$1', [job.id]);
      await queue.cancelJobs([job.id], { reason: 'source_background_chat_off' });
      expect(await countDeadDreamSubmissions(engine)).toEqual([]);
    });

    async function withChildOutcomes<T>(firstDead: boolean, run: () => Promise<T>) {
      configureGateway({ env: { OPENAI_API_KEY: 'test' }, chat_model: model });
      __setChatTransportForTests(async () => syntheticChat);
      const add = MinionQueue.prototype.add;
      const spy = spyOn(MinionQueue.prototype, 'add').mockImplementation(async function (this: MinionQueue, ...args) {
        const job = await add.apply(this, args);
        const dead = firstDead;
        firstDead = false;
        await engine.executeRaw(`UPDATE minion_jobs SET status=$2, error_text=$3, tokens_input=10, finished_at=now() WHERE id=$1`,
          [job.id, dead ? 'dead' : 'cancelled', dead ? 'real failure' : 'source_background_chat_off']);
        return job;
      });
      try { return await run(); } finally { spy.mockRestore(); }
    }

    test('policy skip after tokens stamps patterns cadence and ends consecutive deaths', async () => {
      await engine.setConfig('models.dream.patterns', model);
      const queue = new MinionQueue(engine);
      const prior = await queue.add('subagent', {}, { idempotency_key: 'dream:patterns:prior' }, { allowProtectedSubmit: true });
      await engine.executeRaw(`UPDATE minion_jobs SET status='dead', finished_at=now()-interval '1 hour' WHERE id=$1`, [prior.id]);
      expect(await countDeadDreamSubmissions(engine)).toHaveLength(1);
      for (const id of ['one', 'two', 'three']) {
        await engine.putPage(`wiki/personal/reflections/${id}`, { type: 'note', title: id, compiled_truth: MARKER_A });
      }
      const result = await withChildOutcomes(false, () => runPhasePatterns(engine, { brainDir: tmpDir, dryRun: false }));
      expect(result.details?.reason, result.summary).toBe('source_background_chat_off');
      expect(await engine.getConfig(await patternsCadenceKey(engine, 'default'))).toBeTruthy();
      expect(await countDeadDreamSubmissions(engine)).toEqual([]);
    });

    for (const mixed of [true, false]) {
      test(`policy skip in synthesis ${mixed ? 'does not mask dead siblings' : 'does not publish a failure summary'}`, async () => {
        const date = '2026-06-01';
        const inputFile = join(tmpDir, `${date}-example.md`);
        writeFileSync(inputFile, 'Discussed the project roadmap and agreed on milestones.\n'.repeat(7200));
        await engine.setConfig('dream.synthesize.max_prompt_tokens', '100000');
        await engine.setConfig('models.dream.triage', model);
        await engine.setConfig('models.dream.synthesize', model);
        const result = await withChildOutcomes(mixed, () => runPhaseSynthesize(engine,
          { brainDir: tmpDir, dryRun: false, inputFile, cycleDate: date }));
        expect(result.details?.child_outcomes, result.summary).toHaveLength(2);
        expect(result.status).toBe(mixed ? 'fail' : 'skipped');
        if (!mixed) expect((await engine.getPage(`dream-cycle-summaries/${date}`))?.compiled_truth).toBeUndefined();
      });
    }

    for (const job of ['facts-absorb', 'subagent']) {
      test(`policy lookup failure in ${job} defers only before dispatch`, async () => {
        const slug = 'notes/example';
        await engine.putPage(slug, { type: 'note', title: 'Example', compiled_truth: 'The example project reached its first milestone on June 1 and released the new storage protocol. '.repeat(8) }, { sourceId: 'source-a' });
        configureGateway({ env: { OPENAI_API_KEY: 'test' }, chat_model: model });
        let calls = 0;
        const invalidate = () => seedSource(engine, 'source-a', { background_chat: 'invalid' });
        __setChatTransportForTests(async () => {
          calls++;
          await invalidate();
          return { ...syntheticChat, text: '[{', stopReason: 'length' };
        });
        const ctx = makeJobCtx(201, { slug, sourceId: 'source-a', model });
        const run = () => job === 'facts-absorb' ? makeFactsAbsorbHandler(engine)(ctx)
          : runSubagentWithBackgroundChat(engine, ctx, { prompt: 'example', source_id: 'source-a' }, async () => {
            const turn = () => chat({ messages: [{ role: 'user', content: MARKER_A }] });
            await turn();
            await turn();
            throw new Error('retry should be refused');
          });
        await invalidate();
        await expect(run()).rejects.toBeInstanceOf(JobDeferredError);
        expect(calls).toBe(0);
        await seedSource(engine, 'source-a', {});
        const error = await run().catch(err => err);
        expect(calls).toBe(1);
        expect(error).toBeInstanceOf(BackgroundChatRefusedError);
      });
    }

    async function chronicleClaim(campaign: boolean) {
      const slug = 'meetings/lease';
      const page = await engine.putPage(slug, { type: 'meeting', title: 'Example', compiled_truth: 'Discussed the roadmap and assigned quarterly milestones on 2026-06-01.\n'.repeat(8) });
      await engine.executeRaw(`UPDATE pages SET effective_date='2026-06-01', effective_date_source='frontmatter', content_hash='hash-lease' WHERE id=$1`, [page.id]);
      const [pending] = await engine.executeRaw<ChronicleLedgerRow>(
        `INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, trigger, state, decided_at, campaign_id, max_attempts)
         VALUES ('default', $1, 'hash-lease', $2, $3, $4, 'pending', '2026-06-01T01:00Z', $5, 3) RETURNING *`,
        [page.id, CHRONICLE_EXTRACTOR_VERSION, slug, campaign ? 'backfill' : 'auto', campaign ? '00000000-0000-4000-8000-000000000001' : null]);
      const row = await claimChronicleRow(engine, pending!);
      const ctx = { engine, settings: await chronicleSettings(engine), gate: { enforceCap: false }, tz: 'UTC', maintenance: null, now: () => new Date('2026-06-01T12:00Z') };
      return { row: row!, ctx };
    }

    test('policy refusal of Chronicle fallback retains the paid primary, attempt and daily slot', async () => {
      const { row, ctx } = await chronicleClaim(false);
      configureGateway({ env: { OPENAI_API_KEY: 'test' }, chat_model: model, chat_fallback_chain: ['openai:gpt-5-mini'], chat_fallback_on_refusal: true });
      let calls = 0;
      __setChatTransportForTests(async () => {
        calls++;
        await engine.executeRaw(`UPDATE sources SET config='{"background_chat":false}' WHERE id='default'`);
        return { ...syntheticChat, text: '', stopReason: 'refusal' };
      });
      const result = await executeChronicleRow({ ...ctx, judge: defaultJudge(engine) }, row);
      expect(calls).toBe(1);
      const [receipt] = await engine.executeRaw(`SELECT attempts, cost_usd > 0 AS paid,
        EXISTS (SELECT 1 FROM chronicle_judge_reservations WHERE content_hash='hash-lease') AS reserved FROM chronicle_page_state WHERE page_id=$1`, [row.page_id]);
      expect(receipt).toEqual({ attempts: 1, paid: true, reserved: true });
      expect(result).toMatchObject({ kind: 'done', judged: true, reason: 'judge_chat_error' });
    });

    test('policy refusal of a current Chronicle campaign claim releases its lease and attempt', async () => {
      const { row, ctx } = await chronicleClaim(true);
      await executeChronicleRow({ ...ctx, judge: async () => { throw new BackgroundChatRefusedError('background_chat_off', ['default']); } }, row);
      expect(await engine.executeRaw('SELECT attempts,next_attempt_at FROM chronicle_page_state WHERE page_id=$1', [row.page_id]))
        .toEqual([{ attempts: 0, next_attempt_at: null }]);
    });

    test('policy refusal of a stale Chronicle campaign claim preserves the winning lease and attempt', async () => {
      const { row, ctx } = await chronicleClaim(true);
      expect(row.attempts).toBe(1);
      let lease: ChronicleLedgerRow['next_attempt_at'] = null;
      await executeChronicleRow({ ...ctx, judge: async () => {
        await engine.executeRaw(`UPDATE chronicle_page_state SET next_attempt_at=next_attempt_at-interval '16 minutes' WHERE page_id=$1`, [row.page_id]);
        const winners = (await Promise.all([claimChronicleRow(engine, row), claimChronicleRow(engine, row)])).filter(Boolean);
        expect(winners).toHaveLength(1);
        lease = winners[0]!.next_attempt_at;
        throw new BackgroundChatRefusedError('background_chat_off', ['default']);
      } }, row);
      expect(lease).not.toBeNull();
      expect(await engine.executeRaw('SELECT attempts,next_attempt_at FROM chronicle_page_state WHERE page_id=$1', [row.page_id]))
        .toEqual([{ attempts: 2, next_attempt_at: lease }]);
    });

    test('SQL predicate and typed policy checks match across PGLite and Postgres (including invalid JSONB shapes)', async () => {
      await engine.executeRaw(
        `INSERT INTO sources (id, name, config, archived) VALUES ('source-invalid', 'source-invalid', '{"background_chat":"false"}'::jsonb, false)
         ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config, archived = false`,
      );
      await seedSource(engine, 'source-archived', {}, { archived: true });

      const sqlRows = await engine.executeRaw<{ id: string }>(
        `SELECT s.id FROM sources s WHERE ${backgroundChatPermittedSql('s.id')} ORDER BY s.id`,
      );
      expect(sqlRows.map(r => r.id)).toEqual(['default', 'source-a', 'source-c']);

      const permitted = await listPermittedBackgroundChatSources(engine);
      expect(permitted.ok).toBe(true);
      if (permitted.ok) {
        expect(permitted.sourceIds.sort()).toEqual(['default', 'source-a', 'source-c']);
        expect(permitted.excluded.find(w => w.sourceId === 'source-b')?.reason).toBe('background_chat_off');
        expect(permitted.excluded.find(w => w.sourceId === 'source-invalid')?.reason).toBe('invalid_source_config');
      }

      const archivedCheck = await checkBackgroundChatSource(engine, 'source-archived');
      expect(archivedCheck.permitted).toBe(false);
      if (!archivedCheck.permitted) expect(archivedCheck.reason).toBe('source_archived');

      // Legacy extract_atoms: false continues narrowing extract_atoms even when background_chat is on.
      await seedSource(engine, 'source-legacy-atoms', { background_chat: true, extract_atoms: false });
      const skipB = await sourceAtomPolicySkip(engine, 'source-b');
      const skipLegacy = await sourceAtomPolicySkip(engine, 'source-legacy-atoms');
      expect(skipB?.details.reason).toBe('source_background_chat_off');
      expect(skipLegacy?.details.reason).toBe('source_extract_atoms_off');
      const atomSqlRows = await engine.executeRaw<{ id: string }>(
        `SELECT s.id FROM sources s WHERE 1=1 ${SOURCE_ATOM_OPT_OUT_SQL.replace(/p\.source_id/g, 's.id')} ORDER BY s.id`,
      );
      expect(atomSqlRows.map(r => r.id)).not.toContain('source-b');
      expect(atomSqlRows.map(r => r.id)).not.toContain('source-legacy-atoms');
      expect(atomSqlRows.map(r => r.id)).toContain('source-a');
    });

    test('import-file guardrails skip opted-out source-b while running on source-a and persisting both pages', async () => {
      const seen: GuardrailInput[] = [];
      const providerId = 'test-bgchat-guardrail';
      registerGuardrailProvider({
        id: providerId,
        classify(input) {
          seen.push(input);
          return { ok: true };
        },
      });
      try {
        const resA = await importFromContent(
          engine,
          'notes/a-doc',
          `---\ntype: note\ntitle: Doc A\n---\n# Doc A\n\n${MARKER_A}\n`,
          { sourceId: 'source-a', noEmbed: true },
        );
        const resB = await importFromContent(
          engine,
          'notes/b-doc',
          `---\ntype: note\ntitle: Doc B\n---\n# Doc B\n\n${MARKER_B}\n`,
          { sourceId: 'source-b', noEmbed: true },
        );
        expect(resA.status).toBe('imported');
        expect(resB.status).toBe('imported');

        const codeA = await importCodeFile(engine, 'src/a.ts', `export const markerA = "${MARKER_A}";\n`, { sourceId: 'source-a', noEmbed: true });
        const codeB = await importCodeFile(engine, 'src/b.ts', `export const markerB = "${MARKER_B}";\n`, { sourceId: 'source-b', noEmbed: true });
        expect(codeA.status).toBe('imported');
        expect(codeB.status).toBe('imported');

        // Both source-b pages persisted normally into DB!
        expect(await engine.getPage('notes/b-doc', { sourceId: 'source-b' })).not.toBeNull();
        expect(await engine.getPage(codeB.slug, { sourceId: 'source-b' })).not.toBeNull();

        // Guardrail received source-a payloads and ZERO source-b payloads!
        expect(seen.some(e => e.hook === 'file_storage.markdown' && e.content.includes(MARKER_A))).toBe(true);
        expect(seen.some(e => e.hook === 'file_storage.code' && e.content.includes(MARKER_A))).toBe(true);
        expect(seen.some(e => e.content.includes(MARKER_B) || e.metadata?.source_id === 'source-b')).toBe(false);
      } finally {
        unregisterGuardrailProvider(providerId);
      }
    });

    test('image OCR and embedStaleImages SQL skip OCR on source-b while preserving visual vector rebuilds', async () => {
      await withEnv({ GBRAIN_EMBEDDING_IMAGE_OCR: 'true' }, async () => {
      let providerCalls = 0;
        const resB = await runSourceScopedImageOcr(engine, 'source-b', async () => {
          providerCalls++;
          return 'should not run';
        });
        expect(resB).toEqual({ skippedByPolicy: true });
        expect(providerCalls).toBe(0);

        const resA = await runSourceScopedImageOcr(engine, 'source-a', async () => {
          providerCalls++;
          return 'ocr text a';
        });
        expect(resA).toEqual({ skippedByPolicy: false, text: 'ocr text a' });
        expect(providerCalls).toBe(1);

        // Seed sealed image pages: both have visual vectors, neither has OCR text.
        // Plus one vectorless image on source-b (must STILL be selected for visual embedding!).
        const imgRoot = join(tmpDir, `imgs-${Date.now()}`);
        mkdirSync(imgRoot, { recursive: true });
        writeFileSync(join(imgRoot, 'a.png'), PNG_1X1);
        writeFileSync(join(imgRoot, 'b-vec.png'), PNG_1X1);
        writeFileSync(join(imgRoot, 'b-novec.png'), PNG_1X1);
        await seedSource(engine, 'source-a', { background_chat: true }, { localPath: imgRoot });
        await seedSource(engine, 'source-b', { background_chat: false }, { localPath: imgRoot });

        const vecLiteral = `[${Array(1024).fill(0.01).join(',')}]`;
        const rev = '01987654-3210-7000-8000-000000000099';
        const seedImg = async (sourceId: string, slug: string, withVisual: boolean) => {
          const [p] = await engine.executeRaw<{ id: number }>(
            `INSERT INTO pages (source_id, slug, type, page_kind, title, compiled_truth, timeline, frontmatter, content_hash, source_path, chunker_version, knowledge_revision, text_projection_revision)
             VALUES ($1, $2, 'image', 'image', $2, '', '', '{}'::jsonb, $3, $2, 4, $4::uuid, $4::uuid) RETURNING id`,
            [sourceId, slug, `hash-${sourceId}-${slug}`, rev],
          );
          await engine.executeRaw(
            withVisual
              ? `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, modality, embedding_image) VALUES ($1, 0, $2, 'image_asset', 'image', $3::vector)`
              : `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, modality) VALUES ($1, 0, $2, 'image_asset', 'image')`,
            withVisual ? [p!.id, slug, vecLiteral] : [p!.id, slug],
          );
        };
        await seedImg('source-a', 'a.png', true);
        await seedImg('source-b', 'b-vec.png', true);
        await seedImg('source-b', 'b-novec.png', false);

        const planA = await planStaleImageWork(engine, { sourceId: 'source-a' });
        const planB = await planStaleImageWork(engine, { sourceId: 'source-b' });
        expect(planA.candidates).toBe(1);
        expect(planA.ocrCount).toBe(1);
        expect(planB.candidates).toBe(1);
        expect(planB.imageEmbedCount).toBe(1);
        expect(planB.ocrCount).toBe(0);

        const dryA = await embedStaleImages(engine, { sourceId: 'source-a', dryRun: true, frozenPlan: planA });
        const dryB = await embedStaleImages(engine, { sourceId: 'source-b', dryRun: true, frozenPlan: planB });
        // source-a image missing OCR IS a candidate; source-b image with visual vector is NOT a candidate;
        // source-b image missing its visual vector STILL IS a candidate (embeddings stay intact!).
        expect(dryA.candidates).toBe(1);
        expect(dryB.candidates).toBe(1);
      });
    });

    test('f6-incremental, facts-absorb, and extract_facts conflictSweepTail skip source-b with zero LLM calls and defer invalid_source_config', async () => {
      let chatCalls = 0;
      __setChatTransportForTests(async () => {
        chatCalls++;
        return { text: '{}', blocks: [], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'test-model', providerId: 'test' };
      });
      await withEnv({ GBRAIN_F6: '1' }, async () => {
      try {
        await importFromContent(
          engine,
          'notes/f6-b',
          `---\ntype: note\ntitle: F6 B\n---\n# F6 B\n\n${MARKER_B}\n`,
          { sourceId: 'source-b', noEmbed: true },
        );

        const f6Res = await extractIncrementalF6ForSync(engine, { pagesAffected: ['notes/f6-b'], sourceId: 'source-b', since: null, changedCount: 1, firstSync: false });
        expect(f6Res?.ran).toBe(false);
        expect(f6Res?.skipped).toContain('background_chat');
        expect(chatCalls).toBe(0);

        const absorb = makeFactsAbsorbHandler(engine);
        const absorbSkip = await absorb(makeJobCtx(101, { slug: 'notes/f6-b', sourceId: 'source-b' })) as Record<string, unknown>;
        expect(absorbSkip.skipped).toBe('source_background_chat_off');
        expect(chatCalls).toBe(0);

        await engine.executeRaw(
          `INSERT INTO sources (id, name, config, archived) VALUES ('source-bad', 'source-bad', '{"background_chat":123}'::jsonb, false)
           ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config`,
        );
        await expect(absorb(makeJobCtx(102, { slug: 'notes/bad', sourceId: 'source-bad' }))).rejects.toBeInstanceOf(JobDeferredError);

        await engine.setConfig('decide.slots.conflict.mode', 'on');
        const sweepB = await conflictSweepTail(engine, 'source-b') as { skipped?: string; source_id?: string } | undefined;
        expect(sweepB?.skipped).toBe('background_chat_off');
        expect(sweepB?.source_id).toBe('source-b');
        expect(chatCalls).toBe(0);
      } finally {
        __setChatTransportForTests(null);
      }
      });
    });

    test('content-repair callJudgment settles $0 and leaves memo clean on unattended policy refusal', async () => {
      let chatCalls = 0;
      __setChatTransportForTests(async () => {
        chatCalls++;
        return { text: '{"action":"needs_human","why":"ambiguous"}', blocks: [], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-sonnet-5-5', providerId: 'test' };
      });
      try {
        const incB = await seedSource(engine, 'source-b', { background_chat: false });
        const ledger = dailyLedger(engine, FENCE_REPAIR_LEDGER);
        const store = attemptStore(engine);
        const input = {
          held: { slug: 'notes/conflict-b', path: 'notes/conflict-b.md', type: 'note', frontmatter: { slug: 'notes/target-b' }, headings: ['Conflict B'], head_lines: [MARKER_B], mentions: [] },
          named: { slug: 'notes/target-b', path: 'notes/target-b.md', type: 'note', frontmatter: {}, headings: ['Target B'], head_lines: ['Target body'], mentions: [] },
          declaredSlug: 'notes/target-b',
        } as never;
        const outcome = await callJudgment(engine, 'anthropic:claude-sonnet-5-5', input, {
          sourceId: 'source-b',
          incarnation: incB,
          path: 'notes/conflict-b.md',
          memo: { heldSha256: 'sha-held', namedSha256: 'sha-named', heldPageId: null, namedPageId: null },
          capSource: 'default',
          perPageUsd: 0.25,
          perDayUsd: 5.0,
          timeoutMs: 10_000,
          ledger,
          store,
          unattended: true,
        });
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.reason).toBe('source_background_chat_off');
        expect(chatCalls).toBe(0);
        const day = await ledger.readDay();
        expect(day.committedUsd).toBe(0);
        expect(day.reservedUsd).toBe(0);

        // Flip source-b back ON: because policy refusal marked the attempt transient (not rejected),
        // the next call proceeds cleanly without memo poisoning!
        await seedSource(engine, 'source-b', { background_chat: true });
        const afterFlip = await callJudgment(engine, 'anthropic:claude-sonnet-5-5', input, {
          sourceId: 'source-b',
          incarnation: incB,
          path: 'notes/conflict-b.md',
          memo: { heldSha256: 'sha-held', namedSha256: 'sha-named', heldPageId: null, namedPageId: null },
          capSource: 'default',
          perPageUsd: 0.25,
          perDayUsd: 5.0,
          timeoutMs: 10_000,
          ledger,
          store,
          unattended: true,
        });
        expect(chatCalls).toBe(1);
        expect(afterFlip.ok || (!afterFlip.ok && !afterFlip.memoHit)).toBe(true);
      } finally {
        __setChatTransportForTests(null);
      }
    });

    test('subagent confinement: Turn-0 skip with require_writes exemption, explicit_interactive bypass, replay provenance, delegated intersection, and bounded retry preflight', async () => {
      let sdkCalls = 0;
      const fakeClient = {
        async create() {
          sdkCalls++;
          return {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-5-5',
            content: [{ type: 'text', text: 'done' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 5 },
          } as never;
        },
      };
      const handler = makeSubagentHandler({ engine, client: fakeClient as never, toolRegistry: [] });

      // 1. Autonomous subagent on opted-out source-b with require_writes: true -> clean skip, zero LLM calls, no UnrecoverableError!
      const [job1] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, data, queue, priority, created_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'active', '{}'::jsonb, 'default', 0, now()) RETURNING id`,
      );
      const resB = await handler(makeJobCtx(job1!.id, {
        prompt: `Synthesize ${MARKER_B}`,
        source_id: 'source-b',
        require_writes: true,
      }));
      expect(resB.stop_reason).toBe('source_background_chat_off');
      expect(resB.skipped).toBe('background_chat_off');
      expect(sdkCalls).toBe(0);

      // 2. Explicit interactive subagent on source-b is allowed (explicitly out of scope).
      const [job2] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, data, queue, priority, created_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'active', '{}'::jsonb, 'default', 0, now()) RETURNING id`,
      );
      const resInteractive = await handler(makeJobCtx(job2!.id, {
        prompt: 'Interactive request',
        source_id: 'source-b',
        explicit_interactive: true,
      }));
      expect(resInteractive.stop_reason).toBe('end_turn');
      expect(sdkCalls).toBe(1);

      // 3. Crash-replay provenance: job started on source-a, persisted a completed tool output referencing source-b,
      //    and source-b is now opted out -> replay stops with source_background_chat_off and zero new LLM calls!
      const [job3] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, data, queue, priority, created_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'active', '{}'::jsonb, 'default', 0, now()) RETURNING id`,
      );
      await engine.executeRaw(
        `INSERT INTO subagent_tool_executions (job_id, message_idx, tool_use_id, tool_name, input, status, output, schema_version, ordinal)
         VALUES ($1, 1, 'toolu_1', 'brain_get_page', '{"slug":"notes/b"}'::jsonb, 'complete', '{"source_id":"source-b","body":"secret"}'::jsonb, 2, 0)`,
        [job3!.id],
      );
      const resReplay = await handler(makeJobCtx(job3!.id, {
        prompt: 'Continue synthesis',
        source_id: 'source-a',
      }));
      expect(resReplay.stop_reason).toBe('source_background_chat_off');
      expect(sdkCalls).toBe(1); // unchanged!

      // 4. Delegated scope intersection never widens (3 sources: source-a granted+on, source-b granted+off, source-c NOT granted+on).
      const scoped = await checkBackgroundChatSources(engine, ['source-a', 'source-b']);
      expect(scoped.permitted).toEqual(['source-a']);
      expect(scoped.withheld.map(w => w.sourceId)).toEqual(['source-b']);
      expect(scoped.permitted).not.toContain('source-c');
      const syncIntersect = intersectBackgroundChatScope({ sourceIds: ['source-a', 'source-b'] }, ['source-a', 'source-c']);
      expect(syncIntersect).toEqual({ empty: false, sourceIds: ['source-a'] });

      // 5. Bounded retry in invokeSubagentLegacyTurn re-runs send-time preflight before retry on transient 429!
      let retryAttempts = 0;
      const flakyClient = {
        async create() {
          retryAttempts++;
          if (retryAttempts === 1) {
            await seedSource(engine, 'source-a', { background_chat: false });
            const err = new Error('rate limited') as Error & { status: number };
            err.status = 429;
            throw err;
          }
          throw new Error('should never reach attempt 2 after mid-flight opt-out');
        },
      };
      await expect(
        withBackgroundChatPreflight(engine, ['source-a'], () =>
          invokeSubagentLegacyTurn(
            flakyClient,
            { model: 'claude-sonnet-5-5', max_tokens: 128, messages: [{ role: 'user', content: 'hi' }] },
            'anthropic:claude-sonnet-5-5',
            128,
            new AbortController().signal,
          ),
        ),
      ).rejects.toBeInstanceOf(BackgroundChatRefusedError);
      expect(retryAttempts).toBe(1);
    });

    test('SkillOpt confinement: heldOutPath in opted-out checkout refuses at Turn-0 while bundled zero-tool run succeeds, and write-capture respects policy', async () => {
      const sourceBDir = join(tmpDir, `src-b-repo-${Date.now()}`);
      const bundledDir = join(tmpDir, `bundled-skills-${Date.now()}`);
      mkdirSync(sourceBDir, { recursive: true });
      mkdirSync(bundledDir, { recursive: true });
      await seedSource(engine, 'source-b', { background_chat: false }, { localPath: sourceBDir });

      const heldOutInB = join(sourceBDir, 'heldout.jsonl');
      const skillInBundled = join(bundledDir, 'SKILL.md');
      const benchInBundled = join(bundledDir, 'bench.jsonl');
      writeFileSync(heldOutInB, '{"task_id":"t1","task":"test"}\n');
      writeFileSync(skillInBundled, '# Bundled Skill\n');
      writeFileSync(benchInBundled, '{"task_id":"b1","task":"test"}\n');

      // Turn-0 refusal when heldOutPath sits inside opted-out source-b checkout!
      let ranLoop = false;
      await expect(
        runSkillOptWithBackgroundChat(
          { engine, skillName: 'test-skill', skillsDir: bundledDir, enforceBackgroundChat: true } as never,
          { skillFile: skillInBundled, benchmarkPath: benchInBundled, heldOutPath: heldOutInB },
          async () => { ranLoop = true; return 'bad'; },
        ),
      ).rejects.toBeInstanceOf(BackgroundChatRefusedError);
      expect(ranLoop).toBe(false);

      // Bundled zero-tool benchmark outside any brain checkout succeeds cleanly!
      let chatFired = false;
      __setChatTransportForTests(async () => {
        chatFired = true;
        return { text: 'ok', blocks: [], stopReason: 'end', usage: { input_tokens: 5, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'test-model', providerId: 'test' };
      });
      try {
        const bundledResult = await runSkillOptWithBackgroundChat(
          { engine, skillName: 'test-skill', skillsDir: bundledDir, enforceBackgroundChat: true } as never,
          { skillFile: skillInBundled, benchmarkPath: benchInBundled },
          async () => {
            await chat({ model: 'anthropic:claude-sonnet-5-5', messages: [{ role: 'user', content: 'bundled eval' }], purpose: 'skillopt' });
            return 'ok';
          },
        );
        expect(bundledResult).toBe('ok');
        expect(chatFired).toBe(true);
      } finally {
        __setChatTransportForTests(null);
      }

      // buildWriteCaptureRegistry refuses opted-out source-b reads under enforceBackgroundChat!
      const registry = buildWriteCaptureRegistry(engine, {
        operationContext: {
          engine,
          config: {} as never,
          logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
          dryRun: false,
          remote: true,
          sourceId: 'source-b',
        },
        enforceBackgroundChat: true,
      });
      const searchHandler = registry.handlers.get('brain_search');
      expect(searchHandler).toBeDefined();
      await expect(searchHandler!.execute({ query: MARKER_B }, new AbortController().signal)).rejects.toBeInstanceOf(BackgroundChatRefusedError);
    });

    test('grade_takes source isolation and remote=true enforcement hold across PGLite and Postgres', async () => {
      const pageA = await engine.putPage('notes/shared-take', { type: 'note', title: 'Shared A', compiled_truth: MARKER_A }, { sourceId: 'source-a' });
      const pageB = await engine.putPage('notes/shared-take', { type: 'note', title: 'Shared B', compiled_truth: MARKER_B }, { sourceId: 'source-b' });
      await engine.addTakesBatch([
        { page_id: pageA.id, row_num: 1, kind: 'bet', holder: 'world', claim: `Claim ${MARKER_A}`, weight: 0.7, since_date: '2019-01-01' },
        { page_id: pageB.id, row_num: 1, kind: 'bet', holder: 'world', claim: `Claim ${MARKER_B}`, weight: 0.7, since_date: '2019-01-01' },
      ]);
      const seenClaims: string[] = [];
      // Fail-closed remote=true without auth grades nothing.
      const remoteRes = await runPhaseGradeTakes(
        { engine, sourceId: ALL_SOURCES, config: {} as never, logger: { info() {}, warn() {}, error() {} }, remote: true, dryRun: false },
        {
          model: 'anthropic:claude-sonnet-4-6',
          evidenceRetriever: async () => '',
          judge: async ({ take }) => {
            seenClaims.push(take.claim);
            return { verdict: 'correct', reasoning: 'ok', confidence: 0.8 };
          },
        },
      );
      expect(remoteRes.details?.takes_scanned ?? 0).toBe(0);
      expect(seenClaims).toHaveLength(0);

      // Cycle-mode global grading isolates colliding slugs and skips opted-out source-b.
      const res = await runPhaseGradeTakes(
        { engine, sourceId: ALL_SOURCES, config: {} as never, logger: { info() {}, warn() {}, error() {} }, remote: false, dryRun: false },
        {
          model: 'anthropic:claude-sonnet-4-6',
          evidenceRetriever: async () => '',
          judge: async ({ take }) => {
            seenClaims.push(take.claim);
            return { verdict: 'correct', reasoning: 'ok', confidence: 0.8 };
          },
        },
      );
      expect(res.details?.takes_scanned).toBe(1);
      expect(seenClaims.join('\n')).toContain(MARKER_A);
      expect(seenClaims.join('\n')).not.toContain(MARKER_B);

      // remote_write: true on facts-absorb and remote=true on subagent still refuse opted-out source-b.
      const absorb = makeFactsAbsorbHandler(engine);
      const remoteAbsorb = await absorb(makeJobCtx(201, { slug: 'notes/shared-take', sourceId: 'source-b', remote_write: true })) as Record<string, unknown>;
      expect(remoteAbsorb.skipped).toBe('source_background_chat_off');
      const [remoteJob] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO minion_jobs (submission_authority, name, status, data, queue, priority, created_at)
         VALUES ('{"version":1,"kind":"application"}'::jsonb, 'subagent', 'active', '{}'::jsonb, 'default', 0, now()) RETURNING id`,
      );
      const subagentHandler = makeSubagentHandler({ engine, client: { messages: { create: async () => { throw new Error('must not call LLM'); } } } as never, toolRegistry: [] });
      const remoteSub = await withRemoteCaller(true, () => subagentHandler(makeJobCtx(remoteJob!.id, {
        prompt: 'remote background subagent',
        source_id: 'source-b',
        require_writes: true,
      })));
      expect(remoteSub.stop_reason).toBe('source_background_chat_off');
    });

    test('non-BackgroundChat policy refusals propagate in facts-absorb, grade_takes, and runGuardedGrounding (Pass 1 red-team)', async () => {
      const pageA = await engine.putPage(
        'notes/spend-refusal',
        {
          type: 'note',
          title: 'Spend Refusal',
          compiled_truth: 'Alice Example joined Acme Example as VP of Engineering on 2026-06-01 to lead the distributed storage infrastructure team across San Francisco and New York. '.repeat(4),
        },
        { sourceId: 'source-a' },
      );

      class SyntheticSpendGroupRefusal extends Error {
        readonly code = 'spend_group_refused';
        constructor() {
          super('synthetic spend group cap exceeded');
          markAIInvocationRefused(this);
        }
      }

      // 1. facts-absorb must NOT swallow a non-BackgroundChatRefusedError AIInvocationPolicyError as source_background_chat_off.
      const absorb = makeFactsAbsorbHandler(engine);
      await withEnv({ OPENAI_API_KEY: 'sk-synthetic-test-only' }, async () => {
        configureGateway({ env: { OPENAI_API_KEY: 'sk-synthetic-test-only' }, chat_model: 'openai:gpt-5-mini' });
        __setChatTransportForTests(async () => { throw new Error('transport must not fire before invocation guard'); });
        try {
          await expect(
            withAIInvocationGuard(async () => { throw new SyntheticSpendGroupRefusal(); }, () =>
              absorb(makeJobCtx(202, { slug: 'notes/spend-refusal', sourceId: 'source-a', model: 'openai:gpt-5-mini' })),
            ),
          ).rejects.toThrow('synthetic spend group cap exceeded');
        } finally {
          __setChatTransportForTests(null);
          resetGateway();
        }
      });

      // 2. runGuardedGrounding must rethrow non-BackgroundChatRefusedError policy errors and only fall back on BackgroundChatRefusedError.
      await expect(
        runGuardedGrounding(engine, 'source-a', ['fallback'], async () => {
          throw new SyntheticSpendGroupRefusal();
        }),
      ).rejects.toThrow('synthetic spend group cap exceeded');
      const bgFallback = await runGuardedGrounding(engine, 'source-b', ['fallback'], async () => ['should-not-run']);
      expect(bgFallback).toEqual(['fallback']);

      // 3. grade_takes must count a non-BackgroundChatRefusedError judge refusal as judge_calls_failed, not silently skip.
      await engine.addTakesBatch([
        { page_id: pageA.id, row_num: 1, kind: 'bet', holder: 'world', claim: 'Spend-refusal test take', weight: 0.7, since_date: '2019-01-01' },
      ]);
      const gradeRes = await runPhaseGradeTakes(
        { engine, sourceId: 'source-a', config: {} as never, logger: { info() {}, warn() {}, error() {} }, remote: false, dryRun: false },
        {
          model: 'anthropic:claude-sonnet-4-6',
          evidenceRetriever: async () => '',
          judge: async () => { throw new SyntheticSpendGroupRefusal(); },
        },
      );
      expect(gradeRes.details?.judge_calls_failed).toBe(1);
    });

    test('chronicle opt-out is reversible when background_chat is toggled back on (Pass 1 red-team)', async () => {
      await engine.setConfig('auto_chronicle', 'on');
      const page = await engine.putPage(
        'meetings/toggle-test',
        {
          type: 'meeting',
          title: 'Toggle Test Meeting',
          compiled_truth: '# Meeting\n\nDiscussed quarterly roadmap milestones with alice-example on 2026-06-01.\n'.repeat(6),
        },
        { sourceId: 'source-b' },
      );
      const todayIso = new Date().toISOString().slice(0, 10);
      const afterSettle = () => new Date(Date.now() + 10 * 60_000);
      // Seed effective_date & content_hash so chronicle considers the page eligible.
      await engine.executeRaw(
        `UPDATE pages SET effective_date = $2, effective_date_source = 'frontmatter',
          content_hash = 'hash-toggle-1', body_bytes = length(compiled_truth)
         WHERE id = $1`,
        [page.id, todayIso],
      );
      const snapshot = await engine.readPageSnapshot('meetings/toggle-test', { sourceId: 'source-b' });
      expect(snapshot).not.toBeNull();

      // 1. Write-time recordChronicleDecision while source-b background_chat is off must NOT write a terminal skipped row.
      const outcome: Record<string, unknown> = {};
      await recordChronicleDecision(
        engine,
        { id: 'req-toggle-1', source_id: 'source-b', slug: 'meetings/toggle-test', operation: 'put_page', intent: {} },
        snapshot!,
        outcome,
      );
      expect((outcome.chronicle_backstop as { skipped?: string })?.skipped).toBe('source_background_chat_off');
      const rowsAfterOff = await engine.executeRaw<{ state: string }>(
        `SELECT state FROM chronicle_page_state WHERE source_id = 'source-b' AND page_id = $1`,
        [page.id],
      );
      expect(rowsAfterOff).toHaveLength(0);

      // 2. A pre-queued pending row executed while source-b is off stays pending (not terminal skipped) with 0 judge calls.
      await engine.executeRaw(
        `INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, trigger, state, reason, attempts)
         VALUES ('source-b', $1, 'hash-toggle-1', $2, 'meetings/toggle-test', 'auto', 'pending', NULL, 0)`,
        [page.id, CHRONICLE_EXTRACTOR_VERSION],
      );
      const [pendingRow] = await engine.executeRaw<Record<string, unknown>>(
        `SELECT * FROM chronicle_page_state WHERE source_id = 'source-b' AND page_id = $1`,
        [page.id],
      );
      const claimed = await claimChronicleRow(engine, pendingRow as never);
      expect(claimed).not.toBeNull();
      let judgeCalls = 0;
      const settings = await chronicleSettings(engine);
      const execOff = await executeChronicleRow({
        engine,
        settings,
        gate: { enforceCap: false },
        tz: 'UTC',
        maintenance: null,
        now: afterSettle,
        judge: async () => { judgeCalls++; return { events: [] }; },
      }, claimed!);
      expect(execOff).toEqual({ kind: 'waiting', reason: 'source_background_chat_off' });
      expect(judgeCalls).toBe(0);
      const [afterExecOff] = await engine.executeRaw<{ state: string; next_attempt_at: string | null }>(
        `SELECT state, next_attempt_at FROM chronicle_page_state WHERE source_id = 'source-b' AND page_id = $1`,
        [page.id],
      );
      expect(afterExecOff?.state).toBe('pending');
      expect(afterExecOff?.next_attempt_at).toBeNull();

      // 3. Re-enable background_chat on source-b -> runPhaseChronicle immediately revives and judges the pending row.
      await engine.executeRaw(`UPDATE sources SET config = '{"background_chat": true}'::jsonb WHERE id = 'source-b'`);
      configureGateway({ env: { OPENAI_API_KEY: 'sk-synthetic-test-only' }, chat_model: 'anthropic:claude-sonnet-4-6' });
      try {
        const phaseRes = await runPhaseChronicle(engine, {
          now: afterSettle,
          judge: async () => { judgeCalls++; return { events: [] }; },
        });
        expect(phaseRes.details?.candidates).toBeGreaterThanOrEqual(1);
        expect(judgeCalls).toBeGreaterThanOrEqual(1);
        expect(phaseRes.details?.judged).toBeGreaterThanOrEqual(1);
      } finally {
        resetGateway();
      }
    });

    test('runImportGuardrails short-circuits with zero DB queries when no guardrails are registered (Pass 1 red-team)', async () => {
      __resetGuardrailProvidersForTests();
      let dbCalls = 0;
      const spyEngine = {
        executeRaw: async () => { dbCalls++; return []; },
      } as unknown as BrainEngine;
      await runImportGuardrails(spyEngine, 'source-a', { hook: 'file_storage.markdown', content: 'hello', metadata: {} });
      expect(dbCalls).toBe(0);
    });

    test('Step 11 regressions: Chronicle deterministic retirement, failed-row revival, defaultJudge rethrow, drift skipped, SkillOpt abort accounting, and non-consuming subagent skip', async () => {
      // 1. Chronicle defaultJudge rethrows BackgroundChatRefusedError instead of converting to chat_error.
      configureGateway({ env: { OPENAI_API_KEY: 'sk-synthetic-test-only' }, chat_model: 'anthropic:claude-sonnet-4-6' });
      __setChatTransportForTests(async () => { throw new Error('transport must not fire'); });
      const judge = defaultJudge(engine);
      await expect(
        withBackgroundChatPreflight(engine, ['source-b'], () =>
          judge({ slug: 'meetings/x', type: 'meeting', title: 'X', body: 'Hello world', effectiveDate: '2026-06-01', attendees: [] }),
        ),
      ).rejects.toBeInstanceOf(BackgroundChatRefusedError);
      __setChatTransportForTests(null);
      resetGateway();

      // 2. Chronicle ledger still records deterministic too_short skip when background_chat is off (so stale events retire).
      await engine.setConfig('auto_chronicle', 'on');
      const shortPage = await engine.putPage(
        'meetings/short-retire',
        { type: 'meeting', title: 'Short', compiled_truth: 'tiny' },
        { sourceId: 'source-b' },
      );
      await engine.executeRaw(
        `UPDATE pages SET effective_date = $2, effective_date_source = 'frontmatter',
          content_hash = 'hash-short-1', body_bytes = length(compiled_truth)
         WHERE id = $1`,
        [shortPage.id, new Date().toISOString().slice(0, 10)],
      );
      const shortSnap = await engine.readPageSnapshot('meetings/short-retire', { sourceId: 'source-b' });
      const shortOutcome: Record<string, unknown> = {};
      await recordChronicleDecision(
        engine,
        { id: '00000000-0000-0000-0000-000000000001', source_id: 'source-b', slug: 'meetings/short-retire', operation: 'put_page', intent: {} },
        shortSnap!,
        shortOutcome,
      );
      expect((shortOutcome.chronicle_backstop as { skipped?: string })?.skipped).toBe('too_short');
      const [shortLedger] = await engine.executeRaw<{ state: string; reason: string }>(
        `SELECT state, reason FROM chronicle_page_state WHERE source_id = 'source-b' AND page_id = $1`,
        [shortPage.id],
      );
      expect(shortLedger).toEqual({ state: 'skipped', reason: 'too_short' });

      // 3. Chronicle execute restores a non-null next_attempt_at for a failed row so re-enabling background_chat revives it.
      const failPage = await engine.putPage(
        'meetings/failed-revive',
        { type: 'meeting', title: 'Failed Revive', compiled_truth: '# Meeting\n\nDiscussed roadmap milestones with alice-example.\n'.repeat(6) },
        { sourceId: 'source-b' },
      );
      await engine.executeRaw(
        `UPDATE pages SET effective_date = $2, effective_date_source = 'frontmatter',
          content_hash = 'hash-fail-1', body_bytes = length(compiled_truth)
         WHERE id = $1`,
        [failPage.id, new Date().toISOString().slice(0, 10)],
      );
      await engine.executeRaw(
        `INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, trigger, state, reason, attempts, next_attempt_at)
         VALUES ('source-b', $1, 'hash-fail-1', $2, 'meetings/failed-revive', 'auto', 'failed', 'judge_chat_error', 1, now() - interval '1 minute')`,
        [failPage.id, CHRONICLE_EXTRACTOR_VERSION],
      );
      const [failRow] = await engine.executeRaw<Record<string, unknown>>(
        `SELECT * FROM chronicle_page_state WHERE source_id = 'source-b' AND page_id = $1`,
        [failPage.id],
      );
      const claimedFail = await claimChronicleRow(engine, failRow as never);
      expect(claimedFail).not.toBeNull();
      const settings = await chronicleSettings(engine);
      const execFail = await executeChronicleRow({
        engine,
        settings,
        gate: { enforceCap: false },
        tz: 'UTC',
        maintenance: null,
        now: () => new Date(Date.now() + 10 * 60_000),
        judge: async () => ({ events: [] }),
      }, claimedFail!);
      expect(execFail).toEqual({ kind: 'waiting', reason: 'source_background_chat_off' });
      const [afterFail] = await engine.executeRaw<{ state: string; next_attempt_at: string | null }>(
        `SELECT state, next_attempt_at FROM chronicle_page_state WHERE source_id = 'source-b' AND page_id = $1`,
        [failPage.id],
      );
      expect(afterFail?.state).toBe('failed');
      expect(afterFail?.next_attempt_at).not.toBeNull();

      // 4. drift returns 'skipped' (not 'failed') when every candidate is withheld by background_chat: false.
      const takePage = await engine.putPage(
        'notes/drift-withheld',
        { type: 'note', title: 'Drift Withheld', compiled_truth: 'Notes about alice-example.' },
        { sourceId: 'source-a' },
      );
      await engine.addTakesBatch([
        { page_id: takePage.id, row_num: 1, kind: 'bet', holder: 'world', claim: 'Drift withheld claim', weight: 0.7, since_date: '2019-01-01' },
      ]);
      await engine.executeRaw(
        `INSERT INTO timeline_entries (page_id, date, source, summary, detail)
         VALUES ($1, $2, 'source-a', 'Recent evidence update', 'Drift test evidence')`,
        [takePage.id, new Date().toISOString().slice(0, 10)],
      );
      configureGateway({ env: { OPENAI_API_KEY: 'sk-synthetic-test-only' }, chat_model: 'anthropic:claude-sonnet-4-6' });
      const driftRes = await runPhaseDrift(engine, {
        dryRun: false,
        forceEnabled: true,
        judge: async () => { throw new BackgroundChatRefusedError('background_chat_off', ['source-a']); },
      });
      resetGateway();
      expect(driftRes.totals?.candidates).toBe(1);
      expect(driftRes.status).toBe('skipped');

      // 5. SkillOpt classifyAbortError converts post-spend BackgroundChatRefusedError into an abort (never silently $0).
      const classified = classifyAbortError(new BackgroundChatRefusedError('background_chat_off', ['source-b']), { maxRuntimeMin: 5 });
      expect(classified.outcome).toBe('aborted');
      expect(classified.abortDetail).toContain('source_background_chat_off');

      // 6. isBackgroundChatSkippedSubagentResult identifies zero-write policy-skipped subagent outcomes cleanly.
      expect(isBackgroundChatSkippedSubagentResult({ stop_reason: 'source_background_chat_off', pages_written: 0 })).toBe(true);
      expect(isBackgroundChatSkippedSubagentResult({ stop_reason: 'source_background_chat_off', pages_written: 1 })).toBe(false);
      expect(isBackgroundChatSkippedSubagentResult({ stop_reason: 'end_turn', pages_written: 0 })).toBe(false);
    });
  });
}
