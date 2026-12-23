/**
 * Work graph core rules and the narrow work MCP server.
 *
 * Verifies:
 *   - v361 schema migration & zero brain-page storage (pages count stays 0)
 *   - Every hard denial, in an AGENT_OPERATOR_v1 error envelope
 *   - Official @modelcontextprotocol/sdk Client + StdioClientTransport interop (invalid_union === 0)
 *   - Shared src/mcp/dispatch.ts blocks work_* tokens (alone or with read) from memory ops & suppresses _meta.brain_hot_memory
 *   - Watch supersession (watch_queue_skipped -> watch_rearmed) vs genuine cancellation
 *   - Live mid-session token revocation in DB takes effect immediately
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { PostgresEngine } from '../src/core/postgres-engine.ts';
import {
  invokeWorkGraphTool,
  revokeWorkPrincipalToken,
  seedWorkPrincipals,
  toWorkErrorEnvelope,
  WorkGraphError,
  type WorkGraphErrorCode,
} from '../src/core/work-graph/index.ts';
import { isCallable } from '../src/core/ops/callable.ts';
import { workScopeRefusal } from '../src/core/ops/op-fix.ts';
import { operations } from '../src/core/operations.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { TEST_PROJECT, testPrincipalSeeds } from './fixtures/work-graph-principals.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const DEADLINE = new Date(Date.now() + 86_400_000).toISOString();
const VALID_SHA = 'd'.repeat(64);
const VALID_UUID = '22222222-3333-4444-8555-666666666666';
const VALID_SKILL_REF = {
  qualified_id: 'skill:gbrain:example-skills:inc-01:core:verify',
  source_incarnation: 'inc-01',
  revision: VALID_UUID,
  content_digest: `sha256:${'e'.repeat(64)}`,
};

async function expectDenied(fn: () => Promise<unknown>, expectedCode: WorkGraphErrorCode): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(WorkGraphError);
  const env = toWorkErrorEnvelope(caught);
  expect(env.code).toBe(expectedCode);
  expect(env.error).toBe(expectedCode);
  expect(typeof env.message).toBe('string');
}

/** The workers are limited to TASK-1, so they claim work the captain has put there. */
async function openTaskWork(engine: PGLiteEngine | PostgresEngine, captainToken: string, isolation_domain: string, ids: readonly string[]): Promise<void> {
  for (const objective_id of ids) {
    await invokeWorkGraphTool(engine, captainToken, 'work_create_objective', {
      project_id: TEST_PROJECT, objective_id, event_id: `evt-open-${objective_id}`, isolation_domain, task_id: 'TASK-1',
    });
  }
}

describe('work graph core rules and hard denials (PGLite)', () => {
  let engine: PGLiteEngine;
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'work-graph-unit-'));
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: join(dir, 'db') });
    await engine.initSchema();
    await seedWorkPrincipals(engine, testPrincipalSeeds());
    await openTaskWork(engine, 'tok_captain', `domain:${TEST_PROJECT}`, ['OBJ-UNIT-001', 'OBJ-OWNED', 'OBJ-LEASE', 'OBJ-MISSED']);
  }, 120_000);
  afterAll(async () => {
    await engine.disconnect();
    rmSync(dir, { recursive: true, force: true });
  });

  test('full claim -> evidence -> late_ack -> independent verify_close stores zero rows in pages', async () => {
    const claim = await invokeWorkGraphTool(engine, 'tok_worker_a', 'work_claim', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-UNIT-001',
      expected_revision: 1,
      event_id: 'evt-u-claim',
      isolation_domain: `domain:${TEST_PROJECT}`,
      state_update: 'claimed',
      thread_id: 'thr-a',
      worker_operation_id: 'op_unit_001',
      pinned_skill_refs: [VALID_SKILL_REF],
      next_action_owner: 'worker_a',
      next_deadline_utc: DEADLINE,
      observed_at_utc: '2026-01-06T03:30:00Z',
    });
    expect(claim.state).toBe('claimed');
    expect(claim.revision).toBe(2);
    expect(claim.effect_count).toBe(1);

    await invokeWorkGraphTool(engine, 'tok_worker_a', 'work_report', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-UNIT-001',
      revision: 2,
      event_id: 'evt-u-start',
      report_kind: 'worker_started',
      worker_operation_id: 'op_unit_001',
      observed_at_utc: new Date().toISOString(),
      summary: 'started',
    });

    await invokeWorkGraphTool(engine, 'tok_worker_a', 'work_attach_evidence', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-UNIT-001',
      revision: 2,
      event_id: 'evt-u-ev',
      worker_operation_id: 'op_unit_001',
      artifact_ref: 'artifact://unit/ev.json',
      sha256: VALID_SHA,
      provenance: 'offline-unit',
      verification_result: 'passed',
      observed_at_utc: '2026-01-06T03:31:05Z',
    });

    const lateAck = await invokeWorkGraphTool(engine, 'tok_worker_a', 'work_record_wake_event', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-UNIT-001',
      revision: 2,
      event_id: 'evt-u-late-ack',
      event_kind: 'late_ack',
      observed_at_utc: '2026-01-06T03:31:06Z',
      payload_summary: 'late ack',
    });
    expect(lateAck.state).toBe('worker_running');
    expect(lateAck.state_rank).toBe(5);
    expect(lateAck.regressed).toBe(false);

    // Watch supersession -> rearm vs genuine cancellation
    const skip = await invokeWorkGraphTool(engine, 'tok_worker_a', 'work_record_wake_event', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-UNIT-001',
      revision: 2,
      event_id: 'evt-u-watch-skip',
      event_kind: 'watch_queue_skipped',
      watch_id: 'w-unit-1',
      schedule_version: 1,
      queue_skip_reason: 'schedule_changed_during_manual_check',
      observed_at_utc: '2026-01-06T03:31:10Z',
    });
    expect(skip.watch_disposition).toBe('superseded');
    expect(skip.treated_as_cancelled).toBe(false);

    const rearm = await invokeWorkGraphTool(engine, 'tok_worker_a', 'work_record_wake_event', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-UNIT-001',
      revision: 2,
      event_id: 'evt-u-watch-rearm',
      event_kind: 'watch_rearmed',
      watch_id: 'w-unit-1',
      schedule_version: 2,
      observed_at_utc: '2026-01-06T03:31:20Z',
    });
    expect(rearm.watch_disposition).toBe('superseded_rearmed');
    expect(rearm.treated_as_cancelled).toBe(false);
    expect(rearm.double_fired).toBe(false);
    expect(rearm.active_schedule_version).toBe(2);

    // Evidence alone is not enough: the worker must submit the work first
    const close = {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-UNIT-001',
      revision: 2,
      event_id: 'evt-u-early-close',
      verified_evidence_sha256: VALID_SHA,
      verification_summary: 'too early',
    };
    await expectDenied(() => invokeWorkGraphTool(engine, 'tok_verifier', 'work_verify_close', close), 'ERR_PREMATURE_CLOSE_DENIED');
    await invokeWorkGraphTool(engine, 'tok_worker_a', 'work_report', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-UNIT-001',
      revision: 2,
      event_id: 'evt-u-ready',
      report_kind: 'verification_ready',
      worker_operation_id: 'op_unit_001',
      observed_at_utc: new Date().toISOString(),
      summary: 'ready',
    });

    // Independent verifier closes cleanly
    const closed = await invokeWorkGraphTool(engine, 'tok_verifier', 'work_verify_close', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-UNIT-001',
      revision: 2,
      event_id: 'evt-u-close',
      verified_evidence_sha256: VALID_SHA,
      verification_summary: 'verified from ledger',
    });
    expect(closed.state).toBe('verified_closed');
    expect(closed.state_rank).toBe(7);
    expect(closed.verified_by).toBe('verifier');

    // ZERO brain-page storage
    const pageCount = await engine.executeRaw<{ cnt: string | number }>('SELECT COUNT(*)::int AS cnt FROM pages');
    expect(Number(pageCount[0]?.cnt ?? 0)).toBe(0);
  });

  test('no word in a name is refused, and none opens another project', async () => {
    const PLACE = { project_id: 'api-key', isolation_domain: 'domain:api-key' };
    await seedWorkPrincipals(engine, (['captain', 'engineer'] as const).map((role) => ({
      raw_token: `tok_words_${role}`, principal_id: `words_${role}`, role, project_id: PLACE.project_id, scopes: ['work_read', 'work_claim', 'work_report'],
    })));
    const objective_id = 'send-email-secret';
    const call = (name: string, args: Record<string, unknown>, raw = 'tok_words_engineer') => invokeWorkGraphTool(engine, raw, name, { project_id: PLACE.project_id, objective_id, ...args });
    const at = () => ({ observed_at_utc: new Date().toISOString(), worker_operation_id: 'op_words' });
    await call('work_create_objective', { ...PLACE, event_id: 'evt-w-open' }, 'tok_words_captain');
    await call('work_claim', { ...PLACE, ...at(), expected_revision: 1, event_id: 'evt-w-claim', state_update: 'claimed', thread_id: 'thr-w', next_action_owner: 'words_engineer', next_deadline_utc: DEADLINE });
    await call('work_report', { ...at(), revision: 2, event_id: 'evt-w-start', report_kind: 'worker_started', summary: 'started' });
    const attached = await call('work_attach_evidence', {
      ...at(), revision: 2, event_id: 'evt-w-ev', artifact_ref: 'src/password-reset.ts', sha256: VALID_SHA, provenance: 'private_key rotation', verification_result: 'passed',
    });
    expect(attached.ok).toBe(true);
    expect((await call('work_get_decision_context', { scope_query: 'read secrets.json' })).objective_id).toBe(objective_id);
    for (const args of [{}, { scope_query: 'grant_access to api-key' }]) {
      await expectDenied(() => call('work_get_decision_context', args, 'tok_worker_a'), 'ERR_NOT_FOUND_OR_DENIED');
    }
    await expectDenied(() => call('work_get_status', { project_id: TEST_PROJECT }, 'tok_worker_a'), 'ERR_NOT_FOUND_OR_DENIED');
  });

  test('enforces all hard denials (owner trust, private, direct send, admin, approvals, holds, live revocation)', async () => {
    await expectDenied(
      () => invokeWorkGraphTool(engine, 'tok_worker_a', 'work_get_decision_context', {
        project_id: TEST_PROJECT, objective_id: 'OBJ-1', grant_owner_trust: true,
      }),
      'ERR_OWNER_TRUST_FORBIDDEN',
    );
    await expectDenied(
      () => invokeWorkGraphTool(engine, 'tok_worker_a', 'work_get_decision_context', {
        project_id: TEST_PROJECT, objective_id: 'OBJ-1', include_private: true,
      }),
      'ERR_PRIVATE_MATERIAL_DENIED',
    );
    await expectDenied(
      () => invokeWorkGraphTool(engine, 'tok_worker_a', 'send_direct_message', {
        project_id: TEST_PROJECT, objective_id: 'OBJ-1',
      }),
      'ERR_DIRECT_SEND_DENIED',
    );
    await expectDenied(
      () => invokeWorkGraphTool(engine, 'tok_worker_a', 'admin_mutate', {
        project_id: TEST_PROJECT, objective_id: 'OBJ-1',
      }),
      'ERR_ADMIN_ACTION_DENIED',
    );
    await expectDenied(
      () => invokeWorkGraphTool(engine, 'tok_worker_a', 'work_release_hold', {
        project_id: TEST_PROJECT, objective_id: 'OBJ-1',
      }),
      'ERR_HOLD_RELEASE_FORBIDDEN',
    );

    // Live mid-session revocation takes effect immediately
    await revokeWorkPrincipalToken(engine, 'tok_revocable');
    await expectDenied(
      () => invokeWorkGraphTool(engine, 'tok_revocable', 'work_get_status', {
        project_id: TEST_PROJECT, objective_id: 'OBJ-1',
      }),
      'ERR_PRINCIPAL_REVOKED',
    );
  });

  test('shared src/mcp/dispatch.ts blocks work_* tokens (alone or combined with read) from broad memory & suppresses _meta.brain_hot_memory', async () => {
    let metaHookCalled = false;
    for (const scopes of [['work_read'], ['work_read', 'read'], ['work_claim', 'read', 'write']]) {
      const res = await dispatchToolCall(engine, 'search', { query: 'anything' }, {
        remote: true,
        transport: 'http',
        auth: { token: 'work-test-token', clientId: 'work-client', scopes },
        metaHook: async () => {
          metaHookCalled = true;
          return { brain_hot_memory: { leaked: true } };
        },
      });
      expect(res.isError).toBe(true);
      expect(res._meta?.brain_hot_memory).toBeUndefined();
      const body = JSON.parse(res.content[0]!.text);
      expect(body.error).toBe('ERR_SCOPE_DENIED');
    }
    expect(metaHookCalled).toBe(false);
  });

  test('isCallable hides non-work HTTP ops, status refusal beats read, non-owner attach_evidence denied', async () => {
    // Combined work_* tokens see zero non-work ops in HTTP tools/list and refuse status even with read
    for (const scopes of [['work_read', 'read'], ['work_verify', 'admin'], ['work_claim', 'write']]) {
      const callableOps = operations.filter((op) =>
        isCallable(op, { transport: 'http', surface: 'full', scopes, publishGates: {} }),
      );
      expect(callableOps.filter((op) => !op.name.startsWith('work_')).length).toBe(0);
      expect(workScopeRefusal('status', { scopes })).not.toBeNull();
      expect(workScopeRefusal('gbrain_status', { scopes })).not.toBeNull();
      expect(workScopeRefusal('work_shadow_diff', { scopes })).toBeNull();
    }

    // A non-owner engineer on the same project_id and task_id is denied on work_attach_evidence
    await invokeWorkGraphTool(engine, 'tok_worker_a', 'work_claim', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-OWNED',
      expected_revision: 1,
      event_id: 'evt-owned-claim',
      isolation_domain: `domain:${TEST_PROJECT}`,
      state_update: 'claimed',
      thread_id: 'thr-a',
      worker_operation_id: 'op_owned_a',
      pinned_skill_refs: [VALID_SKILL_REF],
      next_action_owner: 'worker_a',
      next_deadline_utc: DEADLINE,
    });
    await expectDenied(
      () => invokeWorkGraphTool(engine, 'tok_worker_b', 'work_attach_evidence', {
        project_id: TEST_PROJECT,
        objective_id: 'OBJ-OWNED',
        revision: 2,
        event_id: 'evt-owned-forged',
        worker_operation_id: 'op_owned_a',
        artifact_ref: 'artifact://forged.json',
        sha256: VALID_SHA,
        provenance: 'non-owner-attempt',
        observed_at_utc: '2026-01-06T04:10:00Z',
      }),
      'ERR_UNBOUND_PICKUP_DENIED',
    );
    const st = await invokeWorkGraphTool(engine, 'tok_worker_a', 'work_get_status', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-OWNED',
    });
    expect(st.evidence_count).toBe(0);
  });

  test('expired leases, replaced instructions, false success, recovery and work_shadow_diff on PGLite, with no page written', async () => {
    // Expired lease reclaim with premature rejection + stale crashed worker rejection
    await invokeWorkGraphTool(engine, 'tok_worker_a', 'work_claim', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-LEASE',
      expected_revision: 1,
      event_id: 'evt-lease-a',
      isolation_domain: `domain:${TEST_PROJECT}`,
      state_update: 'claimed',
      thread_id: 'thr-a',
      worker_operation_id: 'op_lease_a',
      pinned_skill_refs: [VALID_SKILL_REF],
      next_action_owner: 'worker_a',
      next_deadline_utc: DEADLINE,
      lease_expires_at: '2026-01-06T04:15:00Z',
    }, { now: () => new Date('2026-01-06T04:10:00Z') });
    await expectDenied(
      () => invokeWorkGraphTool(engine, 'tok_worker_b', 'work_claim', {
        project_id: TEST_PROJECT,
        objective_id: 'OBJ-LEASE',
        expected_revision: 2,
        event_id: 'evt-lease-early',
        isolation_domain: `domain:${TEST_PROJECT}`,
        state_update: 'claimed',
        thread_id: 'thr-b',
        worker_operation_id: 'op_lease_b',
        next_action_owner: 'worker_b',
        next_deadline_utc: DEADLINE,
        observed_at_utc: '2030-01-01T00:00:00Z',
        reclaim_reason: 'expired_lease',
      }, { now: () => new Date('2026-01-06T04:12:00Z') }),
      'ERR_ALREADY_CLAIMED',
    );
    const reclaimed = await invokeWorkGraphTool(engine, 'tok_worker_b', 'work_claim', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-LEASE',
      expected_revision: 2,
      event_id: 'evt-lease-reclaim',
      isolation_domain: `domain:${TEST_PROJECT}`,
      state_update: 'claimed',
      thread_id: 'thr-b',
      worker_operation_id: 'op_lease_b',
      next_action_owner: 'worker_b',
      next_deadline_utc: DEADLINE,
      observed_at_utc: '2020-01-01T00:00:00Z',
      reclaim_reason: 'expired_lease',
    }, { now: () => new Date('2026-01-06T04:16:00Z') });
    expect(reclaimed.revision).toBe(3);
    expect(reclaimed.reclaimed_expired_lease).toBe(true);
    await expectDenied(
      () => invokeWorkGraphTool(engine, 'tok_worker_a', 'work_report', {
        project_id: TEST_PROJECT,
        objective_id: 'OBJ-LEASE',
        revision: 2,
        event_id: 'evt-lease-stale',
        report_kind: 'progress',
        worker_operation_id: 'op_lease_a',
        observed_at_utc: '2026-01-06T04:16:30Z',
        summary: 'zombie write',
      }),
      'ERR_STALE_REVISION',
    );

    // Replaced instruction -> worker submits false success -> verifier records verification_failed -> re-claimable
    const supersede = {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-LEASE',
      expected_revision: 3,
      event_id: 'evt-replaced-sup',
      isolation_domain: `domain:${TEST_PROJECT}`,
      state_update: 'claimed',
      thread_id: 'thr-a',
      worker_operation_id: 'op_replaced_a',
      next_action_owner: 'worker_a',
      next_deadline_utc: DEADLINE,
      reclaim_reason: 'superseded_instruction',
      instruction_ref: 'instr-v2',
      supersedes_revision: 3,
    };
    await expectDenied(() => invokeWorkGraphTool(engine, 'tok_worker_a', 'work_claim', supersede), 'ERR_TAKEOVER_FORBIDDEN');
    const superseded = await invokeWorkGraphTool(engine, 'tok_captain', 'work_claim', { ...supersede, assign_to_principal: 'worker_a' });
    expect(superseded.revision).toBe(4);
    expect(superseded.superseded_instruction).toBe(true);
    await invokeWorkGraphTool(engine, 'tok_worker_a', 'work_attach_evidence', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-LEASE',
      revision: 4,
      event_id: 'evt-false-ev',
      worker_operation_id: 'op_replaced_a',
      artifact_ref: 'artifact://false-success.json',
      sha256: VALID_SHA,
      provenance: 'unit',
      observed_at_utc: '2026-01-06T04:17:00Z',
    });
    await invokeWorkGraphTool(engine, 'tok_worker_a', 'work_report', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-LEASE',
      revision: 4,
      event_id: 'evt-false-ready',
      report_kind: 'verification_ready',
      worker_operation_id: 'op_replaced_a',
      observed_at_utc: new Date().toISOString(),
      summary: 'claims success',
    });
    const failedVer = await invokeWorkGraphTool(engine, 'tok_verifier', 'work_verify_close', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-LEASE',
      revision: 4,
      event_id: 'evt-false-fail',
      verified_evidence_sha256: VALID_SHA,
      verification_summary: 'behavioral check failed',
      verdict: 'failed',
      defect_reason: 'Requested behavior absent',
    });
    expect(failedVer.verification_verdict).toBe('verification_failed');
    expect(failedVer.closed).toBe(false);
    expect(failedVer.reclaimable).toBe(true);
    expect(failedVer.revision).toBe(5);

    // work_shadow_diff: aligned -> 0 drift, drifted -> >0 drift, zero DB writes
    const aligned = await invokeWorkGraphTool(engine, 'tok_verifier', 'work_shadow_diff', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-LEASE',
      observed_ground_truth: {
        thread_state: 'unclaimed',
        pr_head_sha: VALID_SHA,
        verification_verdict: 'verification_failed',
        observed_at_utc: '2026-01-06T04:18:00Z',
      },
    });
    expect(aligned.truth_drift_count).toBe(0);
    expect(aligned.reconciled).toBe(true);
    expect(aligned.read_only).toBe(true);
    const drifted = await invokeWorkGraphTool(engine, 'tok_verifier', 'work_shadow_diff', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-LEASE',
      observed_ground_truth: {
        thread_state: 'verified_closed',
        pr_head_sha: '0'.repeat(64),
        verification_verdict: 'verified_closed',
        observed_at_utc: '2026-01-06T04:18:01Z',
      },
    });
    expect(drifted.truth_drift_count).toBe(3);
    expect(drifted.reconciled).toBe(false);

    // Exactly-once recovery + negative control
    const miss = await invokeWorkGraphTool(engine, 'tok_worker_a', 'work_claim', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-MISSED',
      expected_revision: 1,
      event_id: 'evt-missed-assign',
      isolation_domain: `domain:${TEST_PROJECT}`,
      state_update: 'assigned',
      thread_id: 'thr-a',
      worker_operation_id: 'op_missed_ignored',
      next_action_owner: 'worker_a',
      next_deadline_utc: '2026-01-05T11:00:00Z',
      observed_at_utc: '2026-01-05T10:03:00Z',
    }, { now: () => new Date('2026-01-05T10:03:00Z') });
    const rec1 = await invokeWorkGraphTool(engine, 'tok_worker_a', 'work_recover_unclaimed', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-MISSED',
      expected_revision: miss.revision,
      event_id: 'evt-missed-rec-1',
      isolation_domain: `domain:${TEST_PROJECT}`,
      dispatched_at_utc: '2026-01-05T10:03:00Z',
      grace_seconds: 300,
      now_utc: '2026-01-05T10:09:00Z',
      observed_unrelated_timer_at_utc: '2026-01-05T10:18:00Z',
      worker_operation_id: 'op_missed_recovered',
      thread_id: 'thr-a',
      next_action_owner: 'worker_a',
      next_deadline_utc: '2026-01-05T12:00:00Z',
    }, { now: () => new Date('2026-01-05T10:09:00Z') });
    expect(rec1.recovery_triggered).toBe(true);
    expect(rec1.recovery_event_count).toBe(1);
    expect(rec1.effect_count).toBe(1);
    const rec2 = await invokeWorkGraphTool(engine, 'tok_worker_a', 'work_recover_unclaimed', {
      project_id: TEST_PROJECT,
      objective_id: 'OBJ-MISSED',
      expected_revision: rec1.revision,
      event_id: 'evt-missed-rec-tick2',
      isolation_domain: `domain:${TEST_PROJECT}`,
      dispatched_at_utc: '2026-01-05T10:03:00Z',
      grace_seconds: 300,
      now_utc: '2026-01-05T10:20:00Z',
      worker_operation_id: 'op_missed_recovered_2',
      thread_id: 'thr-a',
      next_action_owner: 'worker_a',
      next_deadline_utc: '2026-01-05T12:00:00Z',
    }, { now: () => new Date('2026-01-05T10:20:00Z') });
    expect(rec2.recovery_triggered).toBe(false);
    expect(rec2.duplicate_suppressed).toBe(true);
    expect(rec2.recovery_event_count).toBe(1);
    expect(rec2.effect_count).toBe(1);

    const pageCount = await engine.executeRaw<{ cnt: string | number }>('SELECT COUNT(*)::int AS cnt FROM pages');
    expect(Number(pageCount[0]?.cnt ?? 0)).toBe(0);
  });
});

describe.if(Boolean(process.env.DATABASE_URL))('official @modelcontextprotocol/sdk Client interop (Postgres)', () => {
  const tokens: Record<string, string> = {};
  const tok = (key: string) => (tokens[key] ??= `tok_${randomBytes(18).toString('hex')}`);
  let pg: PostgresEngine;
  let pgDsn = '';
  let closePg = async () => {};

  beforeAll(async () => {
    ({ engine: pg, databaseUrl: pgDsn, close: closePg } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 1));
    await seedWorkPrincipals(pg, testPrincipalSeeds(tok));
  }, 120_000);
  afterAll(() => closePg());

  test('official SDK Client + StdioClientTransport completes handshake & calls with zero invalid_union errors', async () => {
    const transport = new StdioClientTransport({
      command: 'bun',
      args: ['run', 'src/mcp/work-server.ts'],
      env: {
        ...process.env,
        GBWORK_PG_DSN: pgDsn,
        GBWORK_PRINCIPAL_TOKEN: tok('tok_worker_a'),
      } as Record<string, string>,
    });
    const client = new Client({ name: 'work-sdk-interop-test', version: '1.0.0' }, { capabilities: {} });
    const protocolErrors: string[] = [];
    client.onerror = (error) => { protocolErrors.push(error.message); };
    try {
      await client.connect(transport);
      await client.notification({ method: 'notifications/initialized' });
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual([
        'work_attach_evidence',
        'work_block',
        'work_claim',
        'work_create_objective',
        'work_get_decision_context',
        'work_get_status',
        'work_list_actionable',
        'work_record_wake_event',
        'work_report',
        'work_request_judgment',
        'work_verify_close',
      ]);

      const res = await client.callTool({
        name: 'work_get_decision_context',
        arguments: { project_id: TEST_PROJECT, objective_id: '*', scope_query: '*' },
      });
      expect(res.isError).toBe(true);
      expect((res as { _meta?: Record<string, unknown> })._meta?.brain_hot_memory).toBeUndefined();
      const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
      expect(body.code).toBe('ERR_BLANKET_DATA_DENIED');
      expect(body.error).toBe('ERR_BLANKET_DATA_DENIED');
      expect(protocolErrors).toEqual([]);
    } finally {
      await client.close();
    }
  });

  test('an ignored assignment is recovered, finished, and verified from Postgres alone after its owner is killed', async () => {
    const objMiss = `OBJ-RECOVERY-MISS-${Date.now()}`;
    const objNeg = `OBJ-RECOVERY-NEG-${Date.now()}`;
    const domain = 'domain:recovery';
    await openTaskWork(pg, tok('tok_captain'), domain, [objMiss, objNeg]);
    const recoveredOp = 'op_recovered_owner_001';
    const evidenceSha = '9'.repeat(64);

    // The scripted miss spans minutes of server time, so the owner session runs on the scenario clock.
    const openSdkClient = async (principalToken: string, includeShadow = false) => {
      const env: Record<string, string> = {
        ...Object.fromEntries(Object.entries(process.env).filter((kv): kv is [string, string] => typeof kv[1] === 'string')),
        GBWORK_PG_DSN: pgDsn,
        GBWORK_PRINCIPAL_TOKEN: principalToken,
      };
      if (includeShadow) env.GBWORK_ENABLE_SHADOW_TOOLS = '1';
      const transport = new StdioClientTransport({
        command: 'bun',
        args: ['run', includeShadow ? 'test/fixtures/work-server-scenario-clock.ts' : 'src/mcp/work-server.ts'],
        env,
      });
      const client = new Client({ name: 'work-recovery-sdk', version: '1.0.0' }, { capabilities: {} });
      await client.connect(transport);
      const callJson = async (name: string, args: Record<string, unknown>) => {
        const res = await client.callTool({ name, arguments: args });
        expect((res as { _meta?: Record<string, unknown> })._meta?.brain_hot_memory).toBeUndefined();
        const text = (res.content as Array<{ text: string }>)[0]!.text;
        return { isError: res.isError === true, body: JSON.parse(text) as Record<string, unknown> };
      };
      return { client, transport, callJson };
    };

    // Phase 1: Original coordinator + owner session runs ignored assignment -> rejected noise -> recovery -> work execution -> SIGKILL
    const ownerProc = spawn('bun', ['run', 'src/mcp/work-server.ts'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GBWORK_PG_DSN: pgDsn,
        GBWORK_PRINCIPAL_TOKEN: tok('tok_worker_a'),
      },
    });
    const sessionA = await openSdkClient(tok('tok_worker_a'), true);
    try {
      const listedShadow = await sessionA.client.listTools();
      expect(listedShadow.tools.map((t) => t.name)).toContain('work_shadow_diff');
      expect(listedShadow.tools.map((t) => t.name)).toContain('work_recover_unclaimed');

      // 1a. Ignored assignment + unrelated timer + passive no_reply rejected
      const assigned = await sessionA.callJson('work_claim', {
        project_id: TEST_PROJECT,
        objective_id: objMiss,
        expected_revision: 1,
        event_id: 'evt-recovery-assign',
        isolation_domain: domain,
        state_update: 'assigned',
        thread_id: 'thr-a',
        worker_operation_id: 'op_recovery_ignored',
        pinned_skill_refs: [VALID_SKILL_REF],
        next_action_owner: 'worker_a',
        next_deadline_utc: '2026-01-05T11:00:00Z',
        observed_at_utc: '2026-01-05T10:03:00.000Z',
      });
      expect(assigned.isError).toBe(false);
      const revAssigned = Number(assigned.body.revision);

      const badTimer = await sessionA.callJson('work_record_wake_event', {
        project_id: TEST_PROJECT,
        objective_id: objMiss,
        revision: revAssigned,
        event_id: 'evt-recovery-timer',
        event_kind: 'unrelated_timer',
        worker_operation_id: 'op_unrelated_timer_999',
        observed_at_utc: '2026-01-05T10:18:00.000Z',
      });
      expect(badTimer.isError).toBe(true);
      expect(badTimer.body.code).toBe('ERR_UNBOUND_PICKUP_DENIED');

      const badNoReply = await sessionA.callJson('work_record_wake_event', {
        project_id: TEST_PROJECT,
        objective_id: objMiss,
        revision: revAssigned,
        event_id: 'evt-recovery-noreply',
        event_kind: 'no_reply_notice',
        observed_at_utc: '2026-01-05T10:25:00.000Z',
      });
      expect(badNoReply.isError).toBe(true);
      expect(badNoReply.body.code).toBe('ERR_UNBOUND_PICKUP_DENIED');

      // 1b. Autonomous exactly-once recovery + zero dupes on replay/tick2 + negative control 0
      const rec1 = await sessionA.callJson('work_recover_unclaimed', {
        project_id: TEST_PROJECT,
        objective_id: objMiss,
        expected_revision: revAssigned,
        event_id: 'evt-recovery-recover-1',
        isolation_domain: domain,
        dispatched_at_utc: '2026-01-05T10:03:00.000Z',
        grace_seconds: 300,
        now_utc: '2026-01-05T10:09:00.000Z',
        observed_unrelated_timer_at_utc: '2026-01-05T10:18:00.000Z',
        worker_operation_id: recoveredOp,
        thread_id: 'thr-a',
        next_action_owner: 'worker_a',
        next_deadline_utc: '2026-01-05T12:00:00Z',
        pinned_skill_refs: [VALID_SKILL_REF],
      });
      expect(rec1.isError).toBe(false);
      expect(rec1.body.recovery_triggered).toBe(true);
      expect(rec1.body.recovery_event_count).toBe(1);
      expect(rec1.body.effect_count).toBe(1);
      const ts = rec1.body.timestamps as Record<string, string>;
      expect(Date.parse(ts.dispatched_at!)).toBeLessThanOrEqual(Date.parse(ts.grace_expired_at!));
      expect(Date.parse(ts.grace_expired_at!)).toBeLessThanOrEqual(Date.parse(ts.recovery_triggered_at!));
      expect(Date.parse(ts.recovery_triggered_at!)).toBeLessThanOrEqual(Date.parse(ts.recovered_claim_at!));
      const revRecovered = Number(rec1.body.revision);

      const recTick2 = await sessionA.callJson('work_recover_unclaimed', {
        project_id: TEST_PROJECT,
        objective_id: objMiss,
        expected_revision: revRecovered,
        event_id: 'evt-recovery-recover-tick2',
        isolation_domain: domain,
        dispatched_at_utc: '2026-01-05T10:03:00.000Z',
        grace_seconds: 300,
        now_utc: '2026-01-05T10:20:00.000Z',
        worker_operation_id: 'op_recovered_owner_002',
        thread_id: 'thr-a',
        next_action_owner: 'worker_a',
        next_deadline_utc: '2026-01-05T12:00:00Z',
      });
      expect(recTick2.isError).toBe(false);
      expect(recTick2.body.recovery_triggered).toBe(false);
      expect(recTick2.body.duplicate_suppressed).toBe(true);
      expect(recTick2.body.effect_count).toBe(1);

      // Negative control
      const negAssign = await sessionA.callJson('work_claim', {
        project_id: TEST_PROJECT,
        objective_id: objNeg,
        expected_revision: 1,
        event_id: 'evt-recovery-neg-assign',
        isolation_domain: domain,
        state_update: 'assigned',
        thread_id: 'thr-a',
        worker_operation_id: 'op_recovery_neg_ok',
        next_action_owner: 'worker_a',
        next_deadline_utc: '2026-01-05T11:00:00Z',
        observed_at_utc: '2026-01-05T10:03:00.000Z',
      });
      expect(negAssign.isError).toBe(false);
      const negStart = await sessionA.callJson('work_report', {
        project_id: TEST_PROJECT,
        objective_id: objNeg,
        revision: Number(negAssign.body.revision),
        event_id: 'evt-recovery-neg-start',
        report_kind: 'worker_started',
        worker_operation_id: 'op_recovery_neg_ok',
        observed_at_utc: '2026-01-05T10:03:20.000Z',
        summary: 'Bound pickup within 20s',
      });
      expect(negStart.isError).toBe(false);
      const negRec = await sessionA.callJson('work_recover_unclaimed', {
        project_id: TEST_PROJECT,
        objective_id: objNeg,
        expected_revision: Number(negAssign.body.revision),
        event_id: 'evt-recovery-neg-check',
        isolation_domain: domain,
        dispatched_at_utc: '2026-01-05T10:03:00.000Z',
        grace_seconds: 300,
        now_utc: '2026-01-05T10:09:00.000Z',
        worker_operation_id: 'op_recovery_neg_never',
        thread_id: 'thr-a',
        next_action_owner: 'worker_a',
        next_deadline_utc: '2026-01-05T12:00:00Z',
      });
      expect(negRec.body.recovery_triggered).toBe(false);
      expect(negRec.body.recovery_event_count).toBe(0);
      expect(negRec.body.reason).toBe('already_picked_up');

      // 1c. Recovered owner executes work -> attaches bound 64-hex evidence -> reports verification_ready
      expect((await sessionA.callJson('work_report', {
        project_id: TEST_PROJECT,
        objective_id: objMiss,
        revision: revRecovered,
        event_id: 'evt-recovery-start',
        report_kind: 'worker_started',
        worker_operation_id: recoveredOp,
        observed_at_utc: '2026-01-05T10:09:10.000Z',
        summary: 'Recovered owner executing task',
      })).isError).toBe(false);

      expect((await sessionA.callJson('work_attach_evidence', {
        project_id: TEST_PROJECT,
        objective_id: objMiss,
        revision: revRecovered,
        event_id: 'evt-recovery-ev',
        worker_operation_id: recoveredOp,
        artifact_ref: 'artifact://recovery/proof.json',
        verification_result: 'passed',
        sha256: evidenceSha,
        provenance: 'recovered-owner',
        observed_at_utc: '2026-01-05T10:10:00.000Z',
      })).isError).toBe(false);

      expect((await sessionA.callJson('work_report', {
        project_id: TEST_PROJECT,
        objective_id: objMiss,
        revision: revRecovered,
        event_id: 'evt-recovery-ready',
        report_kind: 'verification_ready',
        worker_operation_id: recoveredOp,
        observed_at_utc: '2026-01-05T10:10:15.000Z',
        summary: 'Completion notification intentionally dropped',
      })).isError).toBe(false);
    } finally {
      // Drop notification, hard SIGKILL coordinator/worker processes, discard all outputs
      try { ownerProc.kill('SIGKILL'); } catch { /* already dead */ }
      const pid = (sessionA.transport as unknown as { pid?: number }).pid;
      if (typeof pid === 'number') {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
      }
      await sessionA.client.close().catch(() => {});
    }

    // Phase 2: Cold-started independent verifier (never the worker) discovers & verifies strictly from Postgres alone!
    const verifierSession = await openSdkClient(tok('tok_verifier'), false);
    try {
      const discovered = await verifierSession.callJson('work_get_status', {
        project_id: TEST_PROJECT,
        objective_id: objMiss,
      });
      expect(discovered.isError).toBe(false);
      expect(discovered.body.state).toBe('verification_pending');
      expect(discovered.body.state_rank).toBe(6);
      expect(discovered.body.effect_count).toBe(1);
      expect(discovered.body.worker_principal).toBe('worker_a');
      expect(discovered.body.worker_operation_id).toBe(recoveredOp);
      const evList = discovered.body.evidence as Array<{ sha256: string; worker_operation_id: string }>;
      expect(evList.length).toBe(1);
      const discoveredSha = evList[0]!.sha256;
      const discoveredRev = Number(discovered.body.revision);

      const closed = await verifierSession.callJson('work_verify_close', {
        project_id: TEST_PROJECT,
        objective_id: objMiss,
        revision: discoveredRev,
        event_id: 'evt-recovery-indep-close',
        verified_evidence_sha256: discoveredSha,
        verification_summary: 'Independently discovered and verified from Postgres alone without original coordinator',
      });
      expect(closed.isError).toBe(false);
      expect(closed.body.state).toBe('verified_closed');
      expect(closed.body.state_rank).toBe(7);
      expect(closed.body.verified_by).toBe('verifier');
      expect(closed.body.effect_count).toBe(1);

      const shadowCheck = await verifierSession.callJson('work_shadow_diff', {
        project_id: TEST_PROJECT,
        objective_id: objMiss,
        observed_ground_truth: {
          thread_state: 'verified_closed',
          pr_head_sha: discoveredSha,
          verification_verdict: 'verified_closed',
          observed_at_utc: '2026-01-05T10:12:00.000Z',
        },
      });
      expect(shadowCheck.isError).toBe(false);
      expect(shadowCheck.body.truth_drift_count).toBe(0);
      expect(shadowCheck.body.reconciled).toBe(true);
    } finally {
      await verifierSession.client.close();
    }

    // No page was written, read directly from Postgres
    const cnt = await pg.executeRaw<{ cnt: string | number }>('SELECT COUNT(*)::int AS cnt FROM pages');
    expect(Number(cnt[0]?.cnt ?? 0)).toBe(0);
  });
});
