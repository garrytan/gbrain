/**
 * Issue #12216: decide proposals accept rN write wait budget, write_pending
 * classification, stuck accepting recovery (--all-from, reconciliation, list),
 * decide_health visibility, and managed supersession write_pending handling.
 *
 * Runs on PGLite always and on Postgres when DATABASE_URL is set.
 * Serial: mutates GBRAIN_HOME, CLI options, and persistence consumers.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';
import { _resetCliOptionsForTest, DEFAULT_CLI_OPTIONS, setCliOptions } from '../../src/core/cli-options.ts';
import { PENDING_WRITE_EXIT_CODE } from '../../src/core/exit-codes.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { __resetDecideStoreForTests } from '../../src/core/ai/decide/store.ts';
import { listReviewProposals, reviewProposalIdsFromSweep, runReviewLanes } from '../../src/core/ai/decide/review-lane.ts';
import { acceptReviewProposal, reviewRequestId } from '../../src/core/facts/proposal-review.ts';
import { insertProposal } from '../../src/core/ai/decide/proposals-store.ts';
import { applyProposalAction } from '../../src/core/facts/proposal-supersede.ts';
import { runProposalsCommand } from '../../src/commands/decide/proposals.ts';
import { decideHealthEntry } from '../../src/commands/doctor/checks/decide.ts';
import type { DoctorContext } from '../../src/commands/doctor/context.ts';
import type { Check } from '../../src/commands/doctor.ts';
import { admitWrite, claimNextWrite } from '../../src/core/persistence/journal.ts';
import { claimWorktree, getWorktreeBinding } from '../../src/core/persistence/ownership.ts';
import { initializeLocalPersistence, requestPrincipalForContext, submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer, startPersistenceConsumer, waitForWrite } from '../../src/core/persistence/service.ts';
import { operationsByName } from '../../src/core/operations.ts';

const backends = testBackends();
const engines: BrainEngine[] = [];
const dataDir = mkdtempSync(join(tmpdir(), 'gbrain-12216-db-'));
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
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
  rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  __resetDecideStoreForTests();
  _resetCliOptionsForTest();
  configureGateway({ env: {} });
});

afterEach(() => {
  _resetCliOptionsForTest();
  resetGateway();
});

const SLUG = 'people/alice-example';

const PAGE_CONTENT = `---
title: Alice Example
type: person
---
# Alice Example

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | Alice Example works at acme-example | fact | 1.0 | world | medium | 2026-01-01 |  | chat |  |
| 2 | Alice Example is employed by acme-example | fact | 1.0 | world | medium | 2026-01-02 |  | chat |  |
| 3 | Alice Example likes green tea | fact | 1.0 | world | medium | 2026-01-03 |  | chat |  |
| 4 | Alice Example prefers black tea | fact | 1.0 | world | medium | 2026-01-04 |  | chat |  |
<!--- gbrain:facts:end -->
`;

async function runCli(engine: BrainEngine, args: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = console.log;
  const errLog = console.error;
  console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { err.push(a.join(' ')); };
  try {
    const code = await runProposalsCommand(engine, args);
    return { code, out: out.join('\n'), err: err.join('\n') };
  } finally {
    console.log = log;
    console.error = errLog;
  }
}

async function seedWithdrawScenario(engine: BrainEngine) {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-12216-src-'));
  const root = join(dir, 'brain');
  mkdirSync(root);
  const sourceId = `s12216-${randomUUID().slice(0, 8)}`;
  const config = { engine: engine.kind, embedding_disabled: true } as GBrainConfig;
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
  await engine.setConfig('sync.write_through', 'true');
  await claimWorktree(engine, sourceId, root);
  const ctx = { engine, sourceId, remote: false as const, config, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
  await submitPageMutation(ctx as never, { operation: 'put_page', params: { slug: SLUG, content: PAGE_CONTENT, request_id: randomUUID() } });
  const factRows = await engine.executeRaw<{ id: number | string; row_num: number | string; fact: string }>(
    'SELECT id, row_num, fact FROM facts WHERE source_id = $1 ORDER BY row_num', [sourceId],
  );
  const anchorId = Number(factRows[0]!.id);
  const candidateId = Number(factRows[1]!.id);
  const oldSuperId = Number(factRows[2]!.id);
  const newSuperId = Number(factRows[3]!.id);

  // Withdraw anchor so the withdraw proposal is valid (not stale).
  await operationsByName.forget!.handler(ctx as never, { id: String(anchorId), semantic_review: false });

  const sweepId = `rev-${randomUUID().slice(0, 8)}`;
  const proposalId = (await engine.insertDecideReviewProposal({
    kind: 'withdraw',
    source_id: sourceId,
    sweep_id: sweepId,
    a_ref: String(anchorId),
    b_ref: String(candidateId),
    subject: SLUG,
    visibility: 'world',
    p_action: 0.96,
    threshold: 0.9,
    model_resolved: 'jev-1.13.0',
    question_version: '1',
    receipt: null,
  }))!;

  return { dir, root, sourceId, config, anchorId, candidateId, oldSuperId, newSuperId, sweepId, proposalId };
}

/** Hold the FIFO head on (sourceId, SLUG) so any queued forget waits until released. */
async function blockPageQueue(engine: BrainEngine, sourceId: string, config: GBrainConfig): Promise<{ release: () => Promise<void> }> {
  await disposePersistenceConsumer(engine);
  const ctx = { engine, sourceId, remote: false as const, config, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
  await initializeLocalPersistence(ctx as never);
  const principal = await requestPrincipalForContext(ctx as never);
  const [src] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id = $1', [sourceId]);
  const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, SLUG]);
  const binding = await getWorktreeBinding(engine, sourceId);
  expect(binding).not.toBeNull();
  const blocker = await admitWrite(engine, {
    principal,
    requestId: randomUUID(),
    operation: 'put_page',
    sourceId,
    sourceIncarnation: String(src!.incarnation),
    slug: SLUG,
    pageId: page ? Number(page.id) : null,
    worktreeId: binding!.worktree_id,
    topologyGeneration: binding!.topology_generation,
    intent: { slug: SLUG, content: PAGE_CONTENT },
    callerIntent: { slug: SLUG, content: PAGE_CONTENT },
    authority: {
      version: 1,
      principal,
      remote: false,
      excludePrivate: false,
      sourceId,
      sourceIncarnation: String(src!.incarnation),
      scopes: ['read', 'write', 'admin'],
      operations: null,
      slugPrefixes: null,
    },
  });
  const claimed = await claimNextWrite(engine, binding!.owner_host_id!, 60_000);
  expect(claimed?.id).toBe(blocker.id);
  return {
    release: async () => {
      await engine.executeRaw(`UPDATE persistence_requests SET state='cancelled', completed_at=now() WHERE id=$1::uuid`, [blocker.id]);
    },
  };
}

async function waitForForgetCommit(engine: BrainEngine, proposalId: number, config: GBrainConfig) {
  const [req] = await engine.executeRaw<{ id: string; state: string }>(
    `SELECT * FROM persistence_requests WHERE request_id = $1::uuid AND operation = 'forget' ORDER BY sequence DESC LIMIT 1`,
    [reviewRequestId(proposalId)],
  );
  expect(req).toBeDefined();
  const consumer = startPersistenceConsumer(engine, config);
  consumer.wake(true);
  const settled = await waitForWrite(engine, req as never, config, 15_000);
  expect(settled.state).toBe('committed');
}

async function runDoctorDecide(engine: BrainEngine): Promise<Check> {
  const ctx = { engine, progress: { heartbeat() {}, finish() {} } } as unknown as DoctorContext;
  const checks = await decideHealthEntry.run(ctx) as Check[];
  expect(checks).toHaveLength(1);
  return checks[0]!;
}

describe('issue #12216: withdraw review proposal accept wait budget, write_pending, recovery, and doctor', () => {
  test('honors CLI writeWaitMs (--wait / GBRAIN_WRITE_WAIT_MS), reports pending (exit 10) instead of write_failed, and recovers cleanly via --all-from and reconciliation', async () => {
    for (const engine of engines) {
      const envDir = mkdtempSync(join(tmpdir(), 'gbrain-12216-env-'));
      let srcDir: string | null = null;
      try {
        await withEnv({ GBRAIN_HOME: join(envDir, 'home'), GBRAIN_AUDIT_DIR: join(envDir, 'audit'), GBRAIN_WRITE_WAIT_MS: '50' }, async () => {
          const s = await seedWithdrawScenario(engine);
          srcDir = s.dir;
          const blocker = await blockPageQueue(engine, s.sourceId, s.config);

          // 1) Slow forget past writeWaitMs (50ms) must finish fast (honoring 50ms, NOT waiting 5000ms),
          //    report pending (NOT refused / write_failed), and exit 10.
          const t0 = performance.now();
          const res = await runCli(engine, ['accept', `r${s.proposalId}`, '--yes']);
          const elapsedMs = performance.now() - t0;
          expect(elapsedMs).toBeLessThan(2500);
          expect(res.code).toBe(PENDING_WRITE_EXIT_CODE);
          expect(res.out).toContain('pending');
          expect(res.out).not.toContain('write_failed');
          expect(res.out).not.toContain('refused');
          expect(res.out).toContain(reviewRequestId(s.proposalId));

          // Row is in accepting, list --status accepting works!
          const listAcc = await runCli(engine, ['list', '--status', 'accepting', '--json']);
          expect(listAcc.code).toBe(0);
          const parsedList = JSON.parse(listAcc.out);
          expect(parsedList.review_proposals.map((r: { id: string }) => r.id)).toContain(`r${s.proposalId}`);

          // --accept-pending maps pending exit code to 0 while still pending.
          setCliOptions({ ...DEFAULT_CLI_OPTIONS, writeWaitMs: 50, acceptPending: true });
          const resAcceptPending = await runCli(engine, ['accept', `r${s.proposalId}`]);
          expect(resAcceptPending.code).toBe(0);
          expect(resAcceptPending.out).toContain('pending');
          _resetCliOptionsForTest();

          // Fresh accepting row does not warn in decide_health yet; aged (>= 5 min) warns even when System One is off!
          const freshCheck = await runDoctorDecide(engine);
          expect(freshCheck.status).toBe('ok');

          await engine.executeRaw(
            `UPDATE decide_review_proposals SET decided_at = now() - interval '10 minutes' WHERE id = $1`,
            [s.proposalId],
          );
          const stuckCheck = await runDoctorDecide(engine);
          expect(stuckCheck.status).toBe('warn');
          expect(stuckCheck.message).toContain('accepting');
          expect(stuckCheck.message).toContain(`r${s.proposalId}`);

          // --all-from includes stuck accepting rows for accept, and skips them for reject!
          expect(await reviewProposalIdsFromSweep(engine, s.sweepId, { includeWithdrawals: true })).toContain(s.proposalId);
          const rejectSweep = await runCli(engine, ['reject', '--all-from', s.sweepId, '--include-withdrawals']);
          expect(rejectSweep.code).toBe(0);
          expect((await engine.getDecideReviewProposal(s.proposalId))?.status).toBe('accepting');

          // Release blocker so the background forget commits!
          await blocker.release();
          await waitForForgetCommit(engine, s.proposalId, s.config);

          const forgetCountBefore = (await engine.executeRaw<{ n: number }>(
            `SELECT count(*)::int AS n FROM persistence_requests WHERE source_id = $1 AND operation = 'forget'`,
            [s.sourceId],
          ))[0]!.n;

          // Sweep-level re-accept (--all-from) finishes the committed accepting row with ZERO new forget writes!
          const resumeSweep = await runCli(engine, ['accept', '--all-from', s.sweepId, '--include-withdrawals']);
          expect(resumeSweep.code).toBe(0);
          expect(resumeSweep.out).toContain(`proposal r${s.proposalId}: accepted`);
          expect((await engine.getDecideReviewProposal(s.proposalId))?.status).toBe('accepted');

          const forgetCountAfter = (await engine.executeRaw<{ n: number }>(
            `SELECT count(*)::int AS n FROM persistence_requests WHERE source_id = $1 AND operation = 'forget'`,
            [s.sourceId],
          ))[0]!.n;
          expect(Number(forgetCountAfter)).toBe(Number(forgetCountBefore));

          // Doctor check returns ok once accepting row is resolved!
          const recoveredCheck = await runDoctorDecide(engine);
          expect(recoveredCheck.status).toBe('ok');
        });
      } finally {
        await disposePersistenceConsumer(engine);
        if (srcDir) rmSync(srcDir, { recursive: true, force: true });
        rmSync(envDir, { recursive: true, force: true });
      }
    }
  }, 60_000);

  test('background sweep reconciles already-committed and sibling-stale accepting rows without double-writing', async () => {
    for (const engine of engines) {
      const envDir = mkdtempSync(join(tmpdir(), 'gbrain-12216-env-'));
      let srcDir: string | null = null;
      try {
        await withEnv({ GBRAIN_HOME: join(envDir, 'home'), GBRAIN_AUDIT_DIR: join(envDir, 'audit'), GBRAIN_WRITE_WAIT_MS: '50' }, async () => {
          const s = await seedWithdrawScenario(engine);
          srcDir = s.dir;
          // Insert a sibling withdraw proposal targeting the same candidate fact.
          const siblingId = (await engine.insertDecideReviewProposal({
            kind: 'withdraw',
            source_id: s.sourceId,
            sweep_id: s.sweepId,
            a_ref: String(s.anchorId),
            b_ref: String(s.candidateId),
            subject: 'people/sibling-example',
            visibility: 'world',
            p_action: 0.95,
            threshold: 0.9,
            model_resolved: 'jev-1.13.0',
            question_version: '1',
            receipt: null,
          }))!;

          const blocker = await blockPageQueue(engine, s.sourceId, s.config);
          const first = await acceptReviewProposal(engine, s.proposalId);
          expect(first.status).toBe('pending');
          // While proposalId's forget is still in flight, passive reconciliation leaves it in accepting.
          await runReviewLanes(engine, s.sourceId);
          expect((await engine.getDecideReviewProposal(s.proposalId))?.status).toBe('accepting');

          // Put sibling in accepting too (simulating concurrent stuck accept whose fact is withdrawn by proposalId).
          await engine.transitionDecideReviewProposal(siblingId, 'pending', 'accepting');

          // Release blocker and let proposalId's forget commit.
          await blocker.release();
          await waitForForgetCommit(engine, s.proposalId, s.config);

          const forgetCountBefore = (await engine.executeRaw<{ n: number }>(
            `SELECT count(*)::int AS n FROM persistence_requests WHERE source_id = $1 AND operation = 'forget'`,
            [s.sourceId],
          ))[0]!.n;

          // Running review lanes maintenance reconciles proposalId -> accepted and siblingId -> stale without new writes.
          await runReviewLanes(engine, s.sourceId);
          expect((await engine.getDecideReviewProposal(s.proposalId))?.status).toBe('accepted');
          expect((await engine.getDecideReviewProposal(siblingId))?.status).toBe('stale');

          const forgetCountAfter = (await engine.executeRaw<{ n: number }>(
            `SELECT count(*)::int AS n FROM persistence_requests WHERE source_id = $1 AND operation = 'forget'`,
            [s.sourceId],
          ))[0]!.n;
          expect(Number(forgetCountAfter)).toBe(Number(forgetCountBefore));
          expect(await listReviewProposals(engine, { status: 'accepting' })).toEqual([]);
        });
      } finally {
        await disposePersistenceConsumer(engine);
        if (srcDir) rmSync(srcDir, { recursive: true, force: true });
        rmSync(envDir, { recursive: true, force: true });
      }
    }
  }, 60_000);

  test('managed supersession accept reports pending (exit 10) instead of write_failed when write outlives wait budget', async () => {
    for (const engine of engines) {
      const envDir = mkdtempSync(join(tmpdir(), 'gbrain-12216-env-'));
      let srcDir: string | null = null;
      try {
        await withEnv({ GBRAIN_HOME: join(envDir, 'home'), GBRAIN_AUDIT_DIR: join(envDir, 'audit'), GBRAIN_WRITE_WAIT_MS: '50' }, async () => {
          const s = await seedWithdrawScenario(engine);
          srcDir = s.dir;
          await disposePersistenceConsumer(engine);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          const supId = (await insertProposal(engine, {
            source_id: s.sourceId,
            sweep_id: `sup-${s.sourceId}`,
            pair_index: 0,
            new_fact_id: s.newSuperId,
            old_fact_id: s.oldSuperId,
            direction: 'new_supersedes_old',
            p_supersede: 0.9,
            threshold: 0.8,
            proposal_floor: 0.5,
            model_resolved: 'jev-1.13.0',
          }))!;

          const blocker = await blockPageQueue(engine, s.sourceId, s.config);
          const res = await runCli(engine, ['accept', String(supId)]);
          expect(res.code).toBe(PENDING_WRITE_EXIT_CODE);
          expect(res.out).toContain('pending');
          expect(res.out).not.toContain('write_failed');
          expect(res.out).not.toContain('refused');

          // Release blocker and let the managed decide_proposal commit.
          await blocker.release();
          const [req] = await engine.executeRaw<{ id: string }>(
            `SELECT * FROM persistence_requests WHERE source_id = $1 AND operation = 'decide_proposal' ORDER BY sequence DESC LIMIT 1`,
            [s.sourceId],
          );
          expect(req).toBeDefined();
          startPersistenceConsumer(engine, s.config).wake(true);
          const done = await waitForWrite(engine, req as never, s.config, 15_000);
          expect(done.state).toBe('committed');
          expect((await engine.getDecideProposal(supId))?.status).toBe('accepted');

          // Managed undo hitting write_pending also exits 10 via CLI while direct applyProposalAction throws pending OperationError (preserving trust callers).
          const undoBlocker = await blockPageQueue(engine, s.sourceId, s.config);
          await expect(applyProposalAction(engine, supId, 'undo', s.config, undefined, { writeWaitMs: 50 })).rejects.toThrow(/pending/i);
          const undoRes = await runCli(engine, ['undo', String(supId)]);
          expect(undoRes.code).toBe(PENDING_WRITE_EXIT_CODE);
          expect(undoRes.out).toContain('pending');
          expect(undoRes.out).not.toContain('write_failed');
          await undoBlocker.release();
        });
      } finally {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await disposePersistenceConsumer(engine);
        if (srcDir) rmSync(srcDir, { recursive: true, force: true });
        rmSync(envDir, { recursive: true, force: true });
      }
    }
  }, 60_000);

  test('genuine write failure (not write_pending) still reports refused write_failed with exit 1', async () => {
    for (const engine of engines) {
      const envDir = mkdtempSync(join(tmpdir(), 'gbrain-12216-env-'));
      let srcDir: string | null = null;
      try {
        await withEnv({ GBRAIN_HOME: join(envDir, 'home'), GBRAIN_AUDIT_DIR: join(envDir, 'audit') }, async () => {
          const s = await seedWithdrawScenario(engine);
          srcDir = s.dir;
          await engine.setConfig('sync.write_through', 'false');
          const res = await runCli(engine, ['accept', `r${s.proposalId}`, '--yes']);
          expect(res.code).toBe(1);
          expect(res.out).toContain('refused');
          expect(res.out).toContain('write_failed');
        });
      } finally {
        await disposePersistenceConsumer(engine);
        if (srcDir) rmSync(srcDir, { recursive: true, force: true });
        rmSync(envDir, { recursive: true, force: true });
      }
    }
  }, 60_000);

  test('remote or wrong-fact persistence_requests row cannot spoof withdrawCommitState, and in-flight forget is never marked stale', async () => {
    for (const engine of engines) {
      const envDir = mkdtempSync(join(tmpdir(), 'gbrain-12216-env-'));
      let srcDir: string | null = null;
      try {
        await withEnv({ GBRAIN_HOME: join(envDir, 'home'), GBRAIN_AUDIT_DIR: join(envDir, 'audit'), GBRAIN_WRITE_WAIT_MS: '50' }, async () => {
          const s = await seedWithdrawScenario(engine);
          srcDir = s.dir;
          const [src] = await engine.executeRaw<{ incarnation: string }>(
            `SELECT incarnation FROM sources WHERE id = $1`,
            [s.sourceId],
          );
          // 1. Insert a committed remote oauth_client forget row with the same reviewRequestId targeting a different fact.
          await engine.executeRaw(
            `INSERT INTO persistence_requests (
               principal_kind, principal_id, request_id, operation, source_id, source_incarnation,
               slug, digest, intent, authority, state, intent_bytes, terminal_reservation, outcome, completed_at
             ) VALUES (
               'oauth_client', 'remote-attacker', $1::uuid, 'forget', $2, $3::uuid,
               'people/alice-example', 'spoof-digest', $4::jsonb, '{}'::jsonb, 'committed', 16, 0, $5::jsonb, now()
             )`,
            [
              reviewRequestId(s.proposalId),
              s.sourceId,
              src!.incarnation,
              { id: String(s.oldSuperId) },
              { id: String(s.oldSuperId), expired: true },
            ],
          );
          // Reconciling an accepting proposal must NOT be fooled into marking it accepted by the remote spoof row.
          await engine.transitionDecideReviewProposal(s.proposalId, 'pending', 'accepting');
          await runReviewLanes(engine, s.sourceId);
          expect((await engine.getDecideReviewProposal(s.proposalId))?.status).toBe('accepting');
          const [candBefore] = await engine.executeRaw<{ expired_at: unknown }>(
            `SELECT expired_at FROM facts WHERE id = $1`,
            [s.candidateId],
          );
          expect(candBefore?.expired_at).toBeNull();

          // 2. Submit real forget while queue is blocked so the local_cli request is in flight, then elapse valid_until mid-flight.
          const blocker = await blockPageQueue(engine, s.sourceId, s.config);
          const pendingRes = await acceptReviewProposal(engine, s.proposalId);
          expect(pendingRes.status).toBe('pending');

          await engine.executeRaw(
            `UPDATE facts SET valid_until = now() - interval '1 second' WHERE id = $1`,
            [s.candidateId],
          );
          // Neither acceptReviewProposal nor runReviewLanes may mark the proposal stale while its own forget is in flight.
          const retryInFlight = await acceptReviewProposal(engine, s.proposalId);
          expect(retryInFlight.status).toBe('pending');
          await runReviewLanes(engine, s.sourceId);
          expect((await engine.getDecideReviewProposal(s.proposalId))?.status).toBe('accepting');

          // Once the in-flight forget commits, the candidate is expired and accept settles cleanly to accepted.
          await blocker.release();
          await waitForForgetCommit(engine, s.proposalId, s.config);
          const finalRes = await acceptReviewProposal(engine, s.proposalId);
          expect(finalRes.status).toBe('accepted');
          const [candAfter] = await engine.executeRaw<{ expired_at: unknown }>(
            `SELECT expired_at FROM facts WHERE id = $1`,
            [s.candidateId],
          );
          expect(candAfter?.expired_at).not.toBeNull();
        });
      } finally {
        await disposePersistenceConsumer(engine);
        if (srcDir) rmSync(srcDir, { recursive: true, force: true });
        rmSync(envDir, { recursive: true, force: true });
      }
    }
  }, 60_000);

  test('accepting proposal recovers via fresh attempt after compacted failed forget, attaches to in-flight retry, and validates writeWaitMs pre-mutation', async () => {
    for (const engine of engines) {
      const envDir = mkdtempSync(join(tmpdir(), 'gbrain-12216-env-'));
      const srcDirs: string[] = [];
      try {
        await withEnv({ GBRAIN_HOME: join(envDir, 'home'), GBRAIN_AUDIT_DIR: join(envDir, 'audit'), GBRAIN_WRITE_WAIT_MS: 'invalid-ms' }, async () => {
          const s = await seedWithdrawScenario(engine);
          srcDirs.push(s.dir);
          // 1. Invalid GBRAIN_WRITE_WAIT_MS must fail BEFORE moving pending -> accepting.
          await expect(acceptReviewProposal(engine, s.proposalId)).rejects.toThrow(/write_wait|wait/i);
          expect((await engine.getDecideReviewProposal(s.proposalId))?.status).toBe('pending');
        });

        await withEnv({ GBRAIN_HOME: join(envDir, 'home'), GBRAIN_AUDIT_DIR: join(envDir, 'audit'), GBRAIN_WRITE_WAIT_MS: '50' }, async () => {
          const s = await seedWithdrawScenario(engine);
          srcDirs.push(s.dir);
          const [src] = await engine.executeRaw<{ incarnation: string }>(
            `SELECT incarnation FROM sources WHERE id = $1`,
            [s.sourceId],
          );
          // Obtain the real local_cli principal_id so replay matches this exact writer.
          const [priorReq] = await engine.executeRaw<{ principal_id: string }>(
            `SELECT principal_id FROM persistence_requests WHERE source_id = $1 AND principal_kind = 'local_cli' ORDER BY sequence DESC LIMIT 1`,
            [s.sourceId],
          );
          // 2. Simulate a real compacted terminal failed attempt 0 (intent=NULL, outcome='{}'::jsonb, compacted=true) under the same local_cli principal.
          await engine.transitionDecideReviewProposal(s.proposalId, 'pending', 'accepting');
          await engine.executeRaw(
            `INSERT INTO persistence_requests (
               principal_kind, principal_id, request_id, operation, source_id, source_incarnation,
               slug, digest, intent, authority, state, intent_bytes, terminal_reservation, outcome, compacted, error_code, error_message, completed_at
             ) VALUES (
               'local_cli', $1, $2::uuid, 'forget', $3, $4::uuid,
               'people/alice-example', 'failed-digest', NULL, '{}'::jsonb, 'failed', 0, 0, '{}'::jsonb, true, 'source_changed', 'transient failure', now()
             )`,
            [
              priorReq?.principal_id ?? 'cli-prior',
              reviewRequestId(s.proposalId, 0),
              s.sourceId,
              src!.incarnation,
            ],
          );
          // 3. Block queue so retry attempt 1 stays in flight; first retry must admit attempt 1 (not replay attempt 0).
          const blocker = await blockPageQueue(engine, s.sourceId, s.config);
          const firstRetry = await acceptReviewProposal(engine, s.proposalId, { writeWaitMs: 50 });
          expect(firstRetry.status).toBe('pending');
          expect(firstRetry.request_id).toBe(reviewRequestId(s.proposalId, 1));

          // 4. Re-running accept while attempt 1 is still in flight must attach to attempt 1 (never replay failed attempt 0).
          const secondRetry = await acceptReviewProposal(engine, s.proposalId, { writeWaitMs: 50 });
          expect(secondRetry.status).toBe('pending');
          expect(secondRetry.request_id).toBe(reviewRequestId(s.proposalId, 1));

          // 5. Release blocker and wait for attempt 1 to commit; final accept settles cleanly to accepted.
          await blocker.release();
          const [attempt1Row] = await engine.executeRaw<{ id: string }>(
            `SELECT * FROM persistence_requests WHERE request_id = $1::uuid AND source_id = $2 ORDER BY sequence DESC LIMIT 1`,
            [reviewRequestId(s.proposalId, 1), s.sourceId],
          );
          expect(attempt1Row).toBeDefined();
          startPersistenceConsumer(engine, s.config).wake(true);
          const committed = await waitForWrite(engine, attempt1Row as never, s.config, 15_000);
          expect(committed.state).toBe('committed');

          const retried = await acceptReviewProposal(engine, s.proposalId, { writeWaitMs: 15_000 });
          expect(retried.status).toBe('accepted');
          expect((await engine.getDecideReviewProposal(s.proposalId))?.status).toBe('accepted');
          const [candAfter] = await engine.executeRaw<{ expired_at: unknown }>(
            `SELECT expired_at FROM facts WHERE id = $1`,
            [s.candidateId],
          );
          expect(candAfter?.expired_at).not.toBeNull();
        });
      } finally {
        await disposePersistenceConsumer(engine);
        for (const d of srcDirs) rmSync(d, { recursive: true, force: true });
        rmSync(envDir, { recursive: true, force: true });
      }
    }
  }, 60_000);

  test('cross-principal local_cli retry attaches to existing in-flight forget without admitting a duplicate write', async () => {
    for (const engine of engines) {
      const envDirA = mkdtempSync(join(tmpdir(), 'gbrain-12216-host-a-'));
      const envDirB = mkdtempSync(join(tmpdir(), 'gbrain-12216-host-b-'));
      let srcDir: string | null = null;
      try {
        let proposalId = 0;
        let sourceId = '';
        let candidateId = 0;
        let config!: GBrainConfig;
        let blocker!: { release: () => Promise<void> };
        await withEnv({ GBRAIN_HOME: join(envDirA, 'home'), GBRAIN_AUDIT_DIR: join(envDirA, 'audit'), GBRAIN_WRITE_WAIT_MS: '50' }, async () => {
          const s = await seedWithdrawScenario(engine);
          srcDir = s.dir;
          proposalId = s.proposalId;
          sourceId = s.sourceId;
          candidateId = s.candidateId;
          config = s.config;
          blocker = await blockPageQueue(engine, sourceId, config);
          const first = await acceptReviewProposal(engine, proposalId, { writeWaitMs: 50 });
          expect(first.status).toBe('pending');
          expect(first.request_id).toBe(reviewRequestId(proposalId, 0));
        });

        // A different local_cli registration (different GBRAIN_HOME / principal_id) resumes while attempt 0 is still queued.
        await withEnv({ GBRAIN_HOME: join(envDirB, 'home'), GBRAIN_AUDIT_DIR: join(envDirB, 'audit'), GBRAIN_WRITE_WAIT_MS: '50' }, async () => {
          const countBefore = await engine.executeRaw<{ c: string }>(
            `SELECT count(*)::text AS c FROM persistence_requests WHERE source_id = $1 AND operation = 'forget' AND request_id = $2::uuid`,
            [sourceId, reviewRequestId(proposalId, 0)],
          );
          expect(Number(countBefore[0]?.c ?? 0)).toBe(1);

          const resumed = await acceptReviewProposal(engine, proposalId, { writeWaitMs: 50 });
          expect(resumed.status).toBe('pending');
          expect(resumed.request_id).toBe(reviewRequestId(proposalId, 0));
          expect(resumed.fix).toContain(`gbrain decide proposals accept r${proposalId}`);
          expect(resumed.fix).not.toContain('write-request');

          const countAfter = await engine.executeRaw<{ c: string }>(
            `SELECT count(*)::text AS c FROM persistence_requests WHERE source_id = $1 AND operation = 'forget' AND request_id = $2::uuid`,
            [sourceId, reviewRequestId(proposalId, 0)],
          );
          expect(Number(countAfter[0]?.c ?? 0)).toBe(1);

        });

        // Host A (canonical worktree owner) releases the blocker and commits attempt 0; host B then settles cleanly to accepted.
        await withEnv({ GBRAIN_HOME: join(envDirA, 'home'), GBRAIN_AUDIT_DIR: join(envDirA, 'audit'), GBRAIN_WRITE_WAIT_MS: '50' }, async () => {
          await blocker.release();
          await waitForForgetCommit(engine, proposalId, config);
        });
        await withEnv({ GBRAIN_HOME: join(envDirB, 'home'), GBRAIN_AUDIT_DIR: join(envDirB, 'audit'), GBRAIN_WRITE_WAIT_MS: '50' }, async () => {
          const settled = await acceptReviewProposal(engine, proposalId, { writeWaitMs: 15_000 });
          expect(settled.status).toBe('accepted');
          const [candAfter] = await engine.executeRaw<{ expired_at: unknown }>(
            `SELECT expired_at FROM facts WHERE id = $1`,
            [candidateId],
          );
          expect(candAfter?.expired_at).not.toBeNull();
        });
      } finally {
        await disposePersistenceConsumer(engine);
        if (srcDir) rmSync(srcDir, { recursive: true, force: true });
        rmSync(envDirA, { recursive: true, force: true });
        rmSync(envDirB, { recursive: true, force: true });
      }
    }
  }, 60_000);
});
