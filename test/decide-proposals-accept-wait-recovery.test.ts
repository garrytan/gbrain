/**
 * Behavioral acceptance tests for `gbrain decide proposals accept rN`:
 *   - propagates `currentCliWriteWait().waitMs` (default 30 s, GBRAIN_WRITE_WAIT_MS,
 *     and `--wait`) into `runMemoryWrite(submitForgetMutation(...))` instead of
 *     falling back to the 5 s agent wait;
 *   - handles `write_pending` without misclassifying it as a hard `write_failed`
 *     and cleanly converges to `accepted` once the background forget commits;
 *   - surfaces and recovers `accepting` review proposals via `--all-from` while
 *     preserving the `--include-withdrawals` safety gate;
 *   - reports stale stuck `accepting` review proposals in the `decide_health`
 *     doctor check while passing cleanly for healthy and recovered proposals;
 *   - preserves fast synchronous `accept rN` and fail-closed non-pending refusals
 *     on both PGLite and PostgreSQL.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { acquireWorktree, claimWorktree, type WorktreeBinding } from '../src/core/persistence/ownership.ts';
import { submitForgetMutation, submitRememberMutation } from '../src/core/persistence/memory-mutations.ts';
import * as persistenceService from '../src/core/persistence/service.ts';
import { CLI_WRITE_WAIT_MS } from '../src/core/persistence/write-wait.ts';
import { PENDING_WRITE_EXIT_CODE } from '../src/core/exit-codes.ts';
import { DEFAULT_CLI_OPTIONS, setCliOptions, _resetCliOptionsForTest } from '../src/core/cli-options.ts';
import { runProposalsCommand } from '../src/commands/decide/proposals.ts';
import { getReviewProposal, listReviewProposals, transitionReviewProposal } from '../src/core/ai/decide/review-lane.ts';
import { reviewRequestId } from '../src/core/facts/proposal-review.ts';
import { __resetDecideStoreForTests } from '../src/core/ai/decide/store.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { decideHealthEntry } from '../src/commands/doctor/checks/decide.ts';
import type { Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const SLUG = 'people/alice-example';

function md5Hex(text: string): string {
  return createHash('md5').update(text).digest('hex');
}

function makeOpCtx(engine: BrainEngine, sourceId: string): OperationContext {
  return {
    engine,
    sourceId,
    remote: false,
    dryRun: false,
    config: { engine: engine.kind, embedding_disabled: true },
    logger: { info() {}, warn() {}, error() {} },
  };
}

async function runCliProposals(
  engine: BrainEngine,
  args: string[],
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...parts: unknown[]) => { out.push(parts.map(String).join(' ')); };
  console.error = (...parts: unknown[]) => { err.push(parts.map(String).join(' ')); };
  try {
    const code = await runProposalsCommand(engine, args);
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

async function runDecideHealth(engine: BrainEngine): Promise<Check> {
  const ctx = { engine, progress: { heartbeat() {}, finish() {} } } as unknown as DoctorContext;
  const checks = await decideHealthEntry.run(ctx) as Check[];
  expect(checks).toHaveLength(1);
  return checks[0]!;
}

async function waitForForgetCommit(engine: BrainEngine, requestId: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await engine.executeRaw<{ state: string; error_code: string | null }>(
      'SELECT state, error_code FROM persistence_requests WHERE request_id = $1',
      [requestId],
    );
    if (rows[0]?.state === 'committed') return;
    if (rows[0] && ['failed', 'conflict', 'cancelled'].includes(rows[0].state)) {
      throw new Error(`Forget request ${requestId} ended in terminal state ${rows[0].state} (${rows[0].error_code ?? 'no code'})`);
    }
    await Bun.sleep(50);
  }
  const latest = await engine.executeRaw<{ state: string }>(
    'SELECT state FROM persistence_requests WHERE request_id = $1',
    [requestId],
  );
  throw new Error(`Timed out waiting for forget request ${requestId} to commit (last state: ${latest[0]?.state ?? 'missing'})`);
}

async function isFactActive(engine: BrainEngine, factId: number): Promise<boolean> {
  const [row] = await engine.executeRaw<{ active: boolean }>(
    'SELECT expired_at IS NULL AS active FROM facts WHERE id = $1',
    [factId],
  );
  return row?.active === true;
}

interface SeededWithdrawFixture {
  dir: string;
  homeDir: string;
  root: string;
  sourceId: string;
  file: string;
  binding: WorktreeBinding;
  ctx: OperationContext;
  addProposal: (opts: { sweepId: string; anchorText: string; candidateText: string }) => Promise<{
    proposalId: number;
    anchorId: number;
    candidateId: number;
    candidateText: string;
  }>;
  cleanup: () => Promise<void>;
}

for (const backend of testBackends()) {
  describe(`decide proposals accept wait and recovery (${backend})`, () => {
    let engine: BrainEngine;
    let closePostgres: (() => Promise<void>) | undefined;
    let pgDatabaseUrl: string | undefined;
    let waitSpy: ReturnType<typeof spyOn> | undefined;
    const fixtures: SeededWithdrawFixture[] = [];

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        pgDatabaseUrl = pg.databaseUrl;
        closePostgres = pg.close;
      } else {
        const lite = new PGLiteEngine();
        await lite.connect({});
        await lite.initSchema();
        engine = lite;
      }
    }, 120_000);

    afterAll(async () => {
      await persistenceService.disposePersistenceConsumer(engine);
      if (backend === 'pglite') await engine.disconnect();
      await closePostgres?.();
      resetGateway();
    });

    beforeEach(async () => {
      _resetCliOptionsForTest();
      __resetDecideStoreForTests();
      configureGateway({ env: { TYPESAFE_API_KEY: 'sk-test' } });
      await engine.executeRaw('DELETE FROM decide_review_proposals');
      await engine.executeRaw('DELETE FROM decide_review_queue');
      await engine.executeRaw('DELETE FROM decide_proposals');
      await engine.executeRaw('DELETE FROM decision_receipts');
      await engine.executeRaw('DELETE FROM decide_calibrations');
      await engine.executeRaw('DELETE FROM decide_spend');
      await engine.executeRaw('DELETE FROM decide_state');
    });

    afterEach(async () => {
      waitSpy?.mockRestore();
      waitSpy = undefined;
      _resetCliOptionsForTest();
      resetGateway();
      while (fixtures.length > 0) {
        await fixtures.pop()!.cleanup();
      }
    });

    async function createFixture(): Promise<SeededWithdrawFixture> {
      const dir = mkdtempSync(join(tmpdir(), `gbrain-decide-accept-${backend}-`));
      const homeDir = join(dir, 'home');
      const root = join(dir, 'brain');
      mkdirSync(join(homeDir, '.gbrain'), { recursive: true });
      mkdirSync(root, { recursive: true });
      const fileConfig = backend === 'postgres'
        ? { engine: 'postgres', database_url: pgDatabaseUrl, embedding_disabled: true }
        : { engine: 'pglite', embedding_disabled: true };
      writeFileSync(join(homeDir, '.gbrain', 'config.json'), JSON.stringify(fileConfig));

      const sourceId = `review-src-${randomUUID().slice(0, 8)}`;
      let binding!: WorktreeBinding;
      const ctx = makeOpCtx(engine, sourceId);
      const file = join(root, `${SLUG}.md`);

      await withEnv({ GBRAIN_HOME: homeDir }, async () => {
        await registerLocalWriter(engine, 'cli');
        await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        await engine.executeRaw('INSERT INTO sources(id, name, local_path) VALUES ($1, $1, $2)', [sourceId, root]);
        await engine.setConfig('sync.write_through', 'true');
        binding = await claimWorktree(engine, sourceId, root);
        await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');

        const snapshot = await engine.transaction((tx) => withCoordinatedWrite(tx, [sourceId], async () => {
          await tx.putPage(SLUG, {
            type: 'person',
            title: 'Alice Example',
            compiled_truth: '# Alice Example\n\nNotes about Alice Example.',
            timeline: '',
            frontmatter: {},
          }, { sourceId });
          return (await tx.readPageSnapshot(SLUG, { sourceId }))!;
        }, TEST_WRITE_ATTRIBUTION));

        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, serializePageToMarkdown(snapshot.page, snapshot.tags));
      });

      const addProposal = async (opts: { sweepId: string; anchorText: string; candidateText: string }) => {
        let anchorId = 0;
        let candidateId = 0;
        let proposalId = 0;
        await withEnv({ GBRAIN_HOME: homeDir }, async () => {
          const anchor = await submitRememberMutation(ctx, {
            fact: opts.anchorText,
            entity: SLUG,
            provenance: 'test',
            visibility: 'world',
          }, 30_000);
          expect(anchor.state).toBe('committed');
          anchorId = Number(anchor.id);

          const candidate = await submitRememberMutation(ctx, {
            fact: opts.candidateText,
            entity: SLUG,
            provenance: 'test',
            visibility: 'world',
          }, 30_000);
          expect(candidate.state).toBe('committed');
          candidateId = Number(candidate.id);

          const forgot = await submitForgetMutation(ctx, 'forget', {
            id: String(anchorId),
            semantic_review: false,
            reason: 'user retracted claim',
          }, 30_000);
          expect(forgot.state).toBe('committed');

          const inserted = await engine.insertDecideReviewProposal({
            kind: 'withdraw',
            source_id: sourceId,
            sweep_id: opts.sweepId,
            a_ref: String(anchorId),
            b_ref: String(candidateId),
            subject: SLUG,
            visibility: 'world',
            p_action: 0.97,
            threshold: 0.9,
            model_resolved: 'jev-1.13.0',
            question_version: '1',
            receipt: JSON.stringify({ candidate_hash: md5Hex(opts.candidateText), call_site: 'review_withdraw' }),
          });
          expect(inserted).not.toBeNull();
          proposalId = inserted!;
        });
        return { proposalId, anchorId, candidateId, candidateText: opts.candidateText };
      };

      const cleanup = async () => {
        await persistenceService.disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        rmSync(dir, { recursive: true, force: true });
      };

      const fixture: SeededWithdrawFixture = { dir, homeDir, root, sourceId, file, binding, ctx, addProposal, cleanup };
      fixtures.push(fixture);
      return fixture;
    }

    test('normal fast synchronous accept rN withdraws the candidate fact, strikes the page file, and passes decide_health', async () => {
      const f = await createFixture();
      const { proposalId, candidateId, candidateText } = await f.addProposal({
        sweepId: 'sweep-fast-sync',
        anchorText: 'Alice Example founded widget-co in 2019.',
        candidateText: 'Alice Example started widget-co in 2019.',
      });

      await withEnv({
        GBRAIN_HOME: f.homeDir,
        GBRAIN_WRITE_WAIT_MS: undefined,
        GBRAIN_ACCEPT_PENDING: undefined,
      }, async () => {
        const res = await runCliProposals(engine, ['accept', `r${proposalId}`, '--yes', '--json']);
        expect(res.code).toBe(0);
        const parsed = JSON.parse(res.out) as { action: string; results: Array<Record<string, unknown>> };
        expect(parsed).toEqual({
          action: 'accept',
          results: [{ id: `r${proposalId}`, action: 'accept', status: 'accepted' }],
        });

        const row = await getReviewProposal(engine, proposalId);
        expect(row?.status).toBe('accepted');
        expect(row?.decided_at).not.toBeNull();
        expect(await isFactActive(engine, candidateId)).toBe(false);

        const [factRow] = await engine.executeRaw<{ context: string | null }>(
          'SELECT context FROM facts WHERE id = $1',
          [candidateId],
        );
        expect(factRow?.context ?? '').toContain(`(review r${proposalId})`);
        expect(readFileSync(f.file, 'utf8')).toContain(`~~${candidateText}~~`);

        const queued = await engine.executeRaw('SELECT 1 FROM decide_review_queue WHERE source_id = $1', [f.sourceId]);
        expect(queued).toHaveLength(0);

        const repeat = await runCliProposals(engine, ['accept', `r${proposalId}`, '--yes', '--json']);
        expect(repeat.code).toBe(1);
        const repeatParsed = JSON.parse(repeat.out) as { results: Array<Record<string, unknown>> };
        expect(repeatParsed.results[0]?.status).toBe('refused');

        const health = await runDecideHealth(engine);
        expect(health.status).toBe('ok');
      });
    });

    test('accept rN propagates currentCliWriteWait().waitMs from default CLI wait, GBRAIN_WRITE_WAIT_MS, and --wait', async () => {
      const f = await createFixture();
      const p1 = await f.addProposal({
        sweepId: 'sweep-wait-default',
        anchorText: 'Alice Example prefers oolong tea.',
        candidateText: 'Alice Example likes drinking oolong tea.',
      });
      const p2 = await f.addProposal({
        sweepId: 'sweep-wait-env',
        anchorText: 'Alice Example commutes by ferry.',
        candidateText: 'Alice Example rides the ferry to work.',
      });
      const p3 = await f.addProposal({
        sweepId: 'sweep-wait-flag',
        anchorText: 'Alice Example plays cello.',
        candidateText: 'Alice Example performs on the cello.',
      });

      const observedWaits: Array<number | undefined> = [];
      const realWait = persistenceService.waitForWrite;
      waitSpy = spyOn(persistenceService, 'waitForWrite').mockImplementation(
        async (eng, row, cfg, waitMs, signal) => {
          if (row.operation === 'forget') observedWaits.push(waitMs);
          return realWait(eng, row, cfg, waitMs, signal);
        },
      );

      await withEnv({
        GBRAIN_HOME: f.homeDir,
        GBRAIN_WRITE_WAIT_MS: undefined,
        GBRAIN_ACCEPT_PENDING: undefined,
      }, async () => {
        const r1 = await runCliProposals(engine, ['accept', `r${p1.proposalId}`, '--yes', '--json']);
        expect(r1.code).toBe(0);
      });

      await withEnv({
        GBRAIN_HOME: f.homeDir,
        GBRAIN_WRITE_WAIT_MS: '12345',
        GBRAIN_ACCEPT_PENDING: undefined,
      }, async () => {
        const r2 = await runCliProposals(engine, ['accept', `r${p2.proposalId}`, '--yes', '--json']);
        expect(r2.code).toBe(0);

        setCliOptions({ ...DEFAULT_CLI_OPTIONS, writeWaitMs: 18_500 });
        try {
          const r3 = await runCliProposals(engine, ['accept', `r${p3.proposalId}`, '--yes', '--json']);
          expect(r3.code).toBe(0);
        } finally {
          _resetCliOptionsForTest();
        }
      });

      expect(observedWaits).toEqual([CLI_WRITE_WAIT_MS, 12_345, 18_500]);
    });

    test('write_pending during accept rN is not misclassified as write_failed and cleanly recovers once the background forget commits', async () => {
      const f = await createFixture();
      const { proposalId, candidateId, candidateText } = await f.addProposal({
        sweepId: 'sweep-write-pending',
        anchorText: 'Alice Example manages acme-example billing.',
        candidateText: 'Alice Example oversees billing at acme-example.',
      });
      const reqId = reviewRequestId(proposalId);

      await withEnv({
        GBRAIN_HOME: f.homeDir,
        GBRAIN_WRITE_WAIT_MS: '250',
        GBRAIN_ACCEPT_PENDING: undefined,
      }, async () => {
        const lock = (await acquireWorktree(f.binding, 1_000))!;
        expect(lock).not.toBeNull();
        try {
          const startedJson = performance.now();
          const jsonRes = await runCliProposals(engine, ['accept', `r${proposalId}`, '--yes', '--json']);
          const elapsedJson = performance.now() - startedJson;

          expect(`${jsonRes.out}\n${jsonRes.err}`).not.toContain('write_failed');
          expect(jsonRes.code).toBe(PENDING_WRITE_EXIT_CODE);
          expect(elapsedJson).toBeLessThan(3_500);

          const parsed = JSON.parse(jsonRes.out) as { action: string; results: Array<Record<string, unknown>> };
          expect(parsed.action).toBe('accept');
          expect(parsed.results).toHaveLength(1);
          const entry = parsed.results[0]!;
          expect(entry.id).toBe(`r${proposalId}`);
          expect(entry.status).not.toBe('accepted');
          expect(entry.status).not.toBe('refused');
          expect(String(entry.reason ?? '')).not.toContain('write_failed');
          expect(['pending', 'accepting', 'write_pending']).toContain(String(entry.status));

          // Replaying the same accept in human-readable mode while the lock is still held must also avoid write_failed and false rejection.
          const startedHuman = performance.now();
          const humanRes = await runCliProposals(engine, ['accept', `r${proposalId}`, '--yes']);
          const elapsedHuman = performance.now() - startedHuman;
          const humanCombined = `${humanRes.out}\n${humanRes.err}`;
          expect(elapsedHuman).toBeLessThan(3_500);
          expect(humanRes.code).toBe(PENDING_WRITE_EXIT_CODE);
          expect(humanCombined).not.toContain('write_failed');
          expect(humanCombined).not.toMatch(/\brejected\b/i);
          expect(humanCombined).toMatch(/pending|accepting/i);

          // The forget mutation is admitted once and still in flight while the worktree lock is held.
          const reqRows = await engine.executeRaw<{ state: string; operation: string }>(
            'SELECT state, operation FROM persistence_requests WHERE request_id = $1',
            [reqId],
          );
          expect(reqRows).toHaveLength(1);
          expect(reqRows[0]!.operation).toBe('forget');
          expect(['queued', 'running', 'recovering']).toContain(reqRows[0]!.state);
          expect(await isFactActive(engine, candidateId)).toBe(true);
          expect((await getReviewProposal(engine, proposalId))?.status).not.toBe('accepted');
        } finally {
          await lock.release();
        }

        // Wait for the background persistence consumer to commit the admitted forget mutation.
        await waitForForgetCommit(engine, reqId);
        expect(await isFactActive(engine, candidateId)).toBe(false);
        expect(readFileSync(f.file, 'utf8')).toContain(`~~${candidateText}~~`);

        // The proposal must either auto-reconcile to accepted on background commit or cleanly converge on retry.
        const postCommit = await getReviewProposal(engine, proposalId);
        expect(postCommit).not.toBeNull();
        if (postCommit!.status !== 'accepted') {
          const recovered = await runCliProposals(engine, ['accept', `r${proposalId}`, '--yes', '--json']);
          const afterRetry = await getReviewProposal(engine, proposalId);
          expect(afterRetry?.status).toBe('accepted');
          const recoveredParsed = JSON.parse(recovered.out) as { results: Array<Record<string, unknown>> };
          if (recovered.code === 0) {
            expect(recoveredParsed.results[0]).toMatchObject({ id: `r${proposalId}`, status: 'accepted' });
          } else {
            expect(String(recoveredParsed.results[0]?.reason ?? '')).toContain('accepted');
          }
        }

        expect((await getReviewProposal(engine, proposalId))?.status).toBe('accepted');
        const stillAccepting = await listReviewProposals(engine, { status: 'accepting' });
        expect(stillAccepting.some((r) => r.id === proposalId)).toBe(false);

        const health = await runDecideHealth(engine);
        expect(health.status).toBe('ok');
      });
    }, 60_000);

    test('accept --all-from surfaces and recovers accepting review proposals without bypassing --include-withdrawals', async () => {
      const f = await createFixture();

      // Case A: withdraw proposal stuck in accepting after its background forget already committed.
      const sweepCommitted = 'sweep-all-from-committed';
      const committedCase = await f.addProposal({
        sweepId: sweepCommitted,
        anchorText: 'Alice Example lives in Portland.',
        candidateText: 'Alice Example resides in Portland.',
      });
      await withEnv({ GBRAIN_HOME: f.homeDir }, async () => {
        const bgForget = await submitForgetMutation(f.ctx, 'forget', {
          id: String(committedCase.candidateId),
          request_id: reviewRequestId(committedCase.proposalId),
          semantic_review: false,
          reason: `paraphrase of withdrawn fact #${committedCase.anchorId} (review r${committedCase.proposalId})`,
        }, 30_000);
        expect(bgForget.state).toBe('committed');
      });
      await engine.executeRaw(
        "UPDATE decide_review_proposals SET status = 'accepting', decided_at = now() WHERE id = $1",
        [committedCase.proposalId],
      );

      await withEnv({ GBRAIN_HOME: f.homeDir }, async () => {
        // With --include-withdrawals, --all-from must surface and complete the accepting proposal.
        const recovered = await runCliProposals(engine, ['accept', '--all-from', sweepCommitted, '--include-withdrawals', '--yes', '--json']);
        expect(recovered.code).toBe(0);
        const recoveredParsed = JSON.parse(recovered.out) as { review_results: Array<Record<string, unknown>> };
        expect(recoveredParsed.review_results).toContainEqual({
          id: `r${committedCase.proposalId}`,
          action: 'accept',
          status: 'accepted',
        });
        expect((await getReviewProposal(engine, committedCase.proposalId))?.status).toBe('accepted');
      });

      // Case B: withdraw proposal stuck in accepting while candidate fact is still active (interrupted mid-accept).
      const sweepActive = 'sweep-all-from-active';
      const activeCase = await f.addProposal({
        sweepId: sweepActive,
        anchorText: 'Alice Example builds robotics hardware.',
        candidateText: 'Alice Example designs robotics hardware.',
      });
      expect(await transitionReviewProposal(engine, activeCase.proposalId, 'pending', 'accepting')).toBe(true);

      await withEnv({ GBRAIN_HOME: f.homeDir }, async () => {
        // Without --include-withdrawals, an unwithdrawn withdraw proposal must remain gated off.
        const gated = await runCliProposals(engine, ['accept', '--all-from', sweepActive, '--yes', '--json']);
        const gatedParsed = JSON.parse(gated.out) as { review_results: Array<Record<string, unknown>> };
        expect(gatedParsed.review_results).toEqual([]);
        expect(await isFactActive(engine, activeCase.candidateId)).toBe(true);

        const recovered = await runCliProposals(engine, ['accept', '--all-from', sweepActive, '--include-withdrawals', '--yes', '--json']);
        expect(recovered.code).toBe(0);
        const recoveredParsed = JSON.parse(recovered.out) as { review_results: Array<Record<string, unknown>> };
        expect(recoveredParsed.review_results).toContainEqual({
          id: `r${activeCase.proposalId}`,
          action: 'accept',
          status: 'accepted',
        });
        expect((await getReviewProposal(engine, activeCase.proposalId))?.status).toBe('accepted');
        expect(await isFactActive(engine, activeCase.candidateId)).toBe(false);
        expect(readFileSync(f.file, 'utf8')).toContain(`~~${activeCase.candidateText}~~`);
      });

      // Case C: non-withdraw review proposal stuck in accepting is surfaced by --all-from without --include-withdrawals.
      const sweepDup = 'sweep-all-from-dup';
      const dupId = (await engine.insertDecideReviewProposal({
        kind: 'duplicate_page',
        source_id: f.sourceId,
        sweep_id: sweepDup,
        a_ref: 'notes/project-alpha',
        b_ref: 'notes/project-alpha-copy',
        subject: '*',
        visibility: null,
        p_action: 0.96,
        threshold: 0.9,
        model_resolved: 'jev-1.13.0',
        question_version: '1',
        receipt: JSON.stringify({ call_site: 'review_duplicate_page' }),
      }))!;
      expect(await transitionReviewProposal(engine, dupId, 'pending', 'accepting')).toBe(true);

      await withEnv({ GBRAIN_HOME: f.homeDir }, async () => {
        const dupRes = await runCliProposals(engine, ['accept', '--all-from', sweepDup, '--yes', '--json']);
        expect(dupRes.code).toBe(0);
        const dupParsed = JSON.parse(dupRes.out) as { review_results: Array<Record<string, unknown>> };
        expect(dupParsed.review_results.some((r) => r.id === `r${dupId}` && ['accepted', 'accepted_no_action'].includes(String(r.status)))).toBe(true);
        expect((await getReviewProposal(engine, dupId))?.status).not.toBe('accepting');
      });

      // Case D: bulk --all-from under write_pending returns PENDING_WRITE_EXIT_CODE without write_failed, then finishes after commit.
      const sweepPending = 'sweep-all-from-pending';
      const pendingCase = await f.addProposal({
        sweepId: sweepPending,
        anchorText: 'Alice Example chairs the safety committee.',
        candidateText: 'Alice Example leads the safety committee.',
      });
      const pendingReqId = reviewRequestId(pendingCase.proposalId);

      await withEnv({
        GBRAIN_HOME: f.homeDir,
        GBRAIN_WRITE_WAIT_MS: '250',
        GBRAIN_ACCEPT_PENDING: undefined,
      }, async () => {
        const lock = (await acquireWorktree(f.binding, 1_000))!;
        expect(lock).not.toBeNull();
        try {
          const bulkPending = await runCliProposals(engine, ['accept', '--all-from', sweepPending, '--include-withdrawals', '--yes', '--json']);
          expect(bulkPending.code).toBe(PENDING_WRITE_EXIT_CODE);
          expect(`${bulkPending.out}\n${bulkPending.err}`).not.toContain('write_failed');
          const parsed = JSON.parse(bulkPending.out) as { review_results: Array<Record<string, unknown>> };
          const entry = parsed.review_results.find((r) => r.id === `r${pendingCase.proposalId}`);
          expect(entry).toBeDefined();
          expect(['pending', 'accepting', 'write_pending']).toContain(String(entry?.status));
        } finally {
          await lock.release();
        }

        await waitForForgetCommit(engine, pendingReqId);
        const afterCommit = await getReviewProposal(engine, pendingCase.proposalId);
        if (afterCommit?.status !== 'accepted') {
          const bulkRecovered = await runCliProposals(engine, ['accept', '--all-from', sweepPending, '--include-withdrawals', '--yes', '--json']);
          const afterBulk = await getReviewProposal(engine, pendingCase.proposalId);
          expect(afterBulk?.status).toBe('accepted');
          if (bulkRecovered.code === 0) {
            const parsed = JSON.parse(bulkRecovered.out) as { review_results: Array<Record<string, unknown>> };
            expect(parsed.review_results.every((r) => r.status !== 'refused')).toBe(true);
          }
        }
        expect((await getReviewProposal(engine, pendingCase.proposalId))?.status).toBe('accepted');
      });
    }, 60_000);

    test('decide_health doctor check reports stale stuck accepting review proposals and clears once recovered', async () => {
      const f = await createFixture();

      // Healthy baseline: a normal pending proposal and a committed accepted proposal must not trigger a warning.
      const pendingProp = await f.addProposal({
        sweepId: 'sweep-health-pending',
        anchorText: 'Alice Example collects vintage maps.',
        candidateText: 'Alice Example gathers antique maps.',
      });
      const acceptedProp = await f.addProposal({
        sweepId: 'sweep-health-accepted',
        anchorText: 'Alice Example mentors interns.',
        candidateText: 'Alice Example coaches summer interns.',
      });
      await withEnv({ GBRAIN_HOME: f.homeDir }, async () => {
        const res = await runCliProposals(engine, ['accept', `r${acceptedProp.proposalId}`, '--yes', '--json']);
        expect(res.code).toBe(0);
      });
      expect((await getReviewProposal(engine, pendingProp.proposalId))?.status).toBe('pending');
      expect((await getReviewProposal(engine, acceptedProp.proposalId))?.status).toBe('accepted');

      const baselineHealth = await runDecideHealth(engine);
      expect(baselineHealth.status).toBe('ok');

      // Stuck case 1: stale accepting row whose background forget already committed.
      const stuckCommitted = await f.addProposal({
        sweepId: 'sweep-health-stuck-committed',
        anchorText: 'Alice Example hikes in Marin.',
        candidateText: 'Alice Example goes hiking in Marin.',
      });
      await withEnv({ GBRAIN_HOME: f.homeDir }, async () => {
        const bgForget = await submitForgetMutation(f.ctx, 'forget', {
          id: String(stuckCommitted.candidateId),
          request_id: reviewRequestId(stuckCommitted.proposalId),
          semantic_review: false,
          reason: `paraphrase of withdrawn fact #${stuckCommitted.anchorId} (review r${stuckCommitted.proposalId})`,
        }, 30_000);
        expect(bgForget.state).toBe('committed');
      });
      await engine.executeRaw(
        "UPDATE decide_review_proposals SET status = 'accepting', created_at = now() - interval '2 days', decided_at = now() - interval '2 days' WHERE id = $1",
        [stuckCommitted.proposalId],
      );

      const stuckCommittedHealth = await runDecideHealth(engine);
      expect(['warn', 'fail']).toContain(stuckCommittedHealth.status);
      expect(stuckCommittedHealth.message).toMatch(/accepting|stuck|review proposal|r\d+/i);

      await withEnv({ GBRAIN_HOME: f.homeDir }, async () => {
        const recovered = await runCliProposals(engine, ['accept', `r${stuckCommitted.proposalId}`, '--yes', '--json']);
        expect(recovered.code).toBe(0);
      });
      expect((await getReviewProposal(engine, stuckCommitted.proposalId))?.status).toBe('accepted');
      expect((await runDecideHealth(engine)).status).toBe('ok');

      // Stuck case 2: stale accepting row whose forget never finished (candidate fact still active).
      const stuckActiveSweep = 'sweep-health-stuck-active';
      const stuckActive = await f.addProposal({
        sweepId: stuckActiveSweep,
        anchorText: 'Alice Example bakes sourdough bread.',
        candidateText: 'Alice Example makes sourdough loaves.',
      });
      expect(await transitionReviewProposal(engine, stuckActive.proposalId, 'pending', 'accepting')).toBe(true);
      await engine.executeRaw(
        "UPDATE decide_review_proposals SET created_at = now() - interval '2 days', decided_at = now() - interval '2 days' WHERE id = $1",
        [stuckActive.proposalId],
      );

      const stuckActiveHealth = await runDecideHealth(engine);
      expect(['warn', 'fail']).toContain(stuckActiveHealth.status);
      expect(stuckActiveHealth.message).toMatch(/accepting|stuck|review proposal|r\d+/i);

      await withEnv({ GBRAIN_HOME: f.homeDir }, async () => {
        const recovered = await runCliProposals(engine, ['accept', '--all-from', stuckActiveSweep, '--include-withdrawals', '--yes', '--json']);
        expect(recovered.code).toBe(0);
      });
      expect((await getReviewProposal(engine, stuckActive.proposalId))?.status).toBe('accepted');
      expect((await runDecideHealth(engine)).status).toBe('ok');
    });

    test('non-pending write refusal still fails closed with exit 1 and recovers once the blocker clears', async () => {
      const f = await createFixture();
      const { proposalId, candidateId } = await f.addProposal({
        sweepId: 'sweep-hard-refusal',
        anchorText: 'Alice Example advises widget-co.',
        candidateText: 'Alice Example is an advisor to widget-co.',
      });

      await withEnv({ GBRAIN_HOME: f.homeDir }, async () => {
        await engine.setConfig('sync.write_through', 'false');
        try {
          const refused = await runCliProposals(engine, ['accept', `r${proposalId}`, '--yes', '--json']);
          expect(refused.code).toBe(1);
          expect(refused.code).not.toBe(PENDING_WRITE_EXIT_CODE);
          const parsed = JSON.parse(refused.out) as { results: Array<Record<string, unknown>> };
          expect(parsed.results[0]?.status).toBe('refused');
          expect(await isFactActive(engine, candidateId)).toBe(true);
        } finally {
          await engine.setConfig('sync.write_through', 'true');
        }

        const retried = await runCliProposals(engine, ['accept', `r${proposalId}`, '--yes', '--json']);
        expect(retried.code).toBe(0);
        const retriedParsed = JSON.parse(retried.out) as { results: Array<Record<string, unknown>> };
        expect(retriedParsed.results[0]?.status).toBe('accepted');
        expect((await getReviewProposal(engine, proposalId))?.status).toBe('accepted');
        expect(await isFactActive(engine, candidateId)).toBe(false);
      });
    });
  });
}
