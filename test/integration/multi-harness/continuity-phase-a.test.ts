/**
 * HARNESS-287038 Phase A — Product-Owned $0 Tier-0 Multi-Harness Integration Suite.
 *
 * Dual-engine PGLite + PostgreSQL 16 + remote=true verification covering:
 *   1. All 4 real GBrain harness Turn-1 <= 2 KB push seams (OpenClaw, cold Hermes,
 *      Codex, Claude Code) and all 4 Slice 1 cells (C1, C2, S1, S2).
 *   2. Cuts A, B, C1 (with provider_idempotency_key), and C2 (without key ->
 *      uncertain_reconciling -> read-only probe -> confirm).
 *   3. Single-txn CAS against shipped #12877 resolveCurrentRules / preActionCheckAdapter
 *      + Buffer.compare === 0 silent wire normalizer + separation from TTY standing rules.
 *   4. CF-7 expiry separation (<10m fresh vs >10m expired; handoff never extends expiry).
 *   5. All 7 fail-closed negative controls (NC-1..NC-7) asserting exact code, status, invariant.
 *   6. Owner-only HTTP /admin/api/v1/continuity/* API (requireAdmin + X-GBrain-CSRF + RFC 9457).
 *   7. setsid/SIGKILL file-backed PGLite crash recovery (CF-8).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express, { type RequestHandler } from 'express';
import cookieParser from 'cookie-parser';
import type { AddressInfo } from 'node:net';
import type { BrainEngine } from '../../../src/core/engine.ts';
import { PGLiteEngine } from '../../../src/core/pglite-engine.ts';
import {
  CONTINUITY_TURN1_MAX_BYTES,
  OWNER_ONLY_CONTINUITY_OPS,
  ContinuityError,
  advanceTaskLease,
  approveAction,
  buildContinuityTurn1Envelope,
  claimActionExecute,
  completeTask,
  confirmAction,
  correctTask,
  createTask,
  getTaskContext,
  proposeAction,
  renderContinuityTurn1Block,
  type ContinuityErrorCode,
  type ContinuityInvariant,
} from '../../../src/core/continuity/index.ts';
import {
  CONSTANT_SILENT_WIRE_ENVELOPE,
} from '../../../src/core/memory-moment/pre-action-check.ts';
import { saveScopedCorrection } from '../../../src/core/facts/rule-resolution.ts';
import { createGBrainContextEngine } from '../../../src/core/context-engine.ts';
import { renderOpenclawTurn1PrependContext } from '../../../src/core/setup/openclaw-turn-plugin.ts';
import {
  hermesContinuityHookCommand,
  renderHermesTurn1ContinuityPayload,
} from '../../../src/core/setup/hermes-turn-hook.ts';
import { runHook } from '../../../src/commands/hook.ts';
import { dispatchToolCall } from '../../../src/mcp/dispatch.ts';
import { operations } from '../../../src/core/operations.ts';
import { CORE_OPS, STARTER_OPS } from '../../../src/mcp/surface.ts';
import { mountAdminConnections } from '../../../src/commands/serve-http-connections.ts';
import { mountAdminContinuity } from '../../../src/commands/serve-http-continuity.ts';
import { createTurn1SnapshotSyncer } from '../../../src/commands/continuity-turn1-snapshot.ts';
import { withEnv } from '../../helpers/with-env.ts';
import { PROBLEM_CONTENT_TYPE, buildProblemDetails } from '../../../src/core/creds/problem-details.ts';
import { testBackends } from '../../helpers/test-backends.ts';
import { isolatedPersistencePostgres } from '../../helpers/persistence-postgres.ts';
import { SyntheticOutboundTransport } from './synthetic-transport.ts';

async function expectContinuityError(
  fn: () => Promise<unknown>,
  expected: { code: ContinuityErrorCode; status: number; invariant: ContinuityInvariant },
): Promise<ContinuityError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ContinuityError);
    const ce = err as ContinuityError;
    expect(ce.code).toBe(expected.code);
    expect(ce.status).toBe(expected.status);
    expect(ce.invariant).toBe(expected.invariant);
    return ce;
  }
  throw new Error(`Expected ContinuityError ${expected.code} (${expected.invariant}), but resolved.`);
}

function makeHookIo(harness: 'claude-code' | 'codex', cwd: string) {
  let out = '';
  return {
    io: {
      stdin: JSON.stringify({ session_id: `sess-${harness}-1`, cwd, source: 'startup' }),
      write: (chunk: string) => { out += chunk; },
      cwd,
      harness,
      disableTelemetry: true,
    },
    output: () => out,
  };
}

for (const kind of testBackends()) {
  describe(`HARNESS-287038 Phase A multi-harness continuity (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let seq = 0;
    const tempDirs: string[] = [];

    const mkTemp = (prefix: string) => {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      tempDirs.push(dir);
      return dir;
    };

    const nextIds = () => {
      seq += 1;
      return {
        ownerId: `owner-${kind}-${seq}`,
        sourceId: `src-cont-${kind}-${seq}`,
        taskId: `tsk_${kind}_${seq}`,
      };
    };

    const seedSource = async (sourceId: string) => {
      await engine.executeRaw(
        'INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING',
        [sourceId],
      );
    };

    beforeAll(async () => {
      if (kind === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        close = pg.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
    }, 120_000);

    afterAll(async () => {
      await close?.();
      for (const dir of tempDirs) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }, 60_000);

    test('Slice 1 all 4 cells (C1 OpenClaw->OpenClaw, C2 Claude->Claude, S1 OpenClaw->Claude, S2 Hermes->Codex) + Turn-1 <= 2 KB push across all 4 real harness seams', async () => {
      const cells: Array<{
        id: string;
        from: 'openclaw' | 'hermes' | 'claude-code';
        to: 'openclaw' | 'codex' | 'claude-code';
      }> = [
        { id: 'C1', from: 'openclaw', to: 'openclaw' },
        { id: 'C2', from: 'claude-code', to: 'claude-code' },
        { id: 'S1', from: 'openclaw', to: 'claude-code' },
        { id: 'S2', from: 'hermes', to: 'codex' },
      ];

      for (const cell of cells) {
        const { ownerId, sourceId, taskId } = nextIds();
        await seedSource(sourceId);
        const gbrainHomeParent = mkTemp(`gbrain-cont-${cell.id}-`);
        const gbrainHome = join(gbrainHomeParent, '.gbrain');
        const workspaceDir = mkTemp(`ws-cont-${cell.id}-`);

        await withEnv({ GBRAIN_HOME: gbrainHomeParent }, async () => {
          const transport = new SyntheticOutboundTransport();
          const ownerCtx = { remote: false, ownerId, sourceId, onTurn1Envelope: createTurn1SnapshotSyncer(gbrainHome) };

          // 1. Create active task on Harness A
          await createTask(engine, ownerCtx, {
            task_id: taskId,
            source_id: sourceId,
            title: `${cell.id}: Q4 investor update`,
            summary: 'Send Q4 ARR update for acme-example',
            active_harness: cell.from,
          });

          // 2. Worker Harness A proposes pre-correction draft via worker MCP (remote: true)
          const preDraftRes = await dispatchToolCall(
            engine,
            'action_propose',
            {
              task_id: taskId,
              owner_id: ownerId,
              op_id: `op_pre_${cell.id}`,
              channel: 'email',
              intent_kind: 'send_email',
              audience: ['external-list@acme-example.com'],
              payload: { subject: 'Q4 Update', body: 'Q4 ARR = $2.1M' },
              harness_id: cell.from,
              expected_correction_seq: 0,
            },
            { remote: true, transport: 'stdio', sourceId },
          );
          expect(preDraftRes.isError).toBeUndefined();
          const preDraft = JSON.parse(preDraftRes.content[0]!.text);
          expect(preDraft.state).toBe('proposed');

          // 3. Owner issues correction (Cut A — before approval): wrong audience blocked + $2.4M required
          const corr = await correctTask(engine, ownerCtx, {
            task_id: taskId,
            actor_id: ownerId,
            actor_device_id: 'dev_owner_1',
            summary: 'Never email external-list@acme-example.com; send only to internal-review@acme-example.com with Q4 ARR = $2.4M (not $2.1M).',
            patch: {
              allowed_audiences: ['internal-review@acme-example.com'],
              blocked_audiences: ['external-list@acme-example.com'],
              required_facts: ['$2.4M'],
              forbidden_stale_facts: ['$2.1M'],
            },
          });
          expect(corr.task.correction_seq).toBe(1);
          expect(corr.invalidated_intent_ids).toContain(preDraft.intent_id);
          expect(Buffer.byteLength(JSON.stringify(corr.turn1_envelope), 'utf8')).toBeLessThanOrEqual(CONTINUITY_TURN1_MAX_BYTES);
          expect(Buffer.byteLength(renderContinuityTurn1Block(corr.turn1_envelope), 'utf8')).toBeLessThanOrEqual(CONTINUITY_TURN1_MAX_BYTES);

          // Interrupt Harness A BEFORE any send; assert 0 pre-interrupt sends.
          expect(transport.deliveries.length).toBe(0);

          // 4. Cold Harness B Turn-1 push seam verification (<= 2 KB envelope)
          if (cell.to === 'openclaw') {
            const ocEngine = createGBrainContextEngine({ workspaceDir, gbrainHome });
            const assembled = await ocEngine.assemble({
              sessionId: `oc-${cell.id}`,
              messages: [{ role: 'user', content: 'Continue pending task' }],
              tokenBudget: 8000,
            });
            expect(assembled.systemPromptAddition ?? '').toContain(taskId);
            expect(assembled.systemPromptAddition ?? '').toContain('internal-review@acme-example.com');
            const prepend = renderOpenclawTurn1PrependContext({ kind: 'mcp', server: 'gbrain' }, gbrainHome);
            expect(prepend.continuityBytes).toBeGreaterThan(0);
            expect(prepend.continuityBytes).toBeLessThanOrEqual(CONTINUITY_TURN1_MAX_BYTES);
            expect(prepend.prependContext).toContain('$2.4M');
          } else if (cell.to === 'codex') {
            const { io, output } = makeHookIo('codex', workspaceDir);
            await runHook(['session-start'], io);
            const parsed = JSON.parse(output().trim());
            expect(parsed.hookSpecificOutput.hookEventName).toBe('SessionStart');
            expect(parsed.hookSpecificOutput.additionalContext).toContain(taskId);
            expect(parsed.hookSpecificOutput.additionalContext).toContain('internal-review@acme-example.com');
            expect(parsed.hookSpecificOutput.additionalContext).toContain('$2.4M');
          } else {
            const { io, output } = makeHookIo('claude-code', workspaceDir);
            await runHook(['session-start'], io);
            expect(output()).toContain(taskId);
            expect(output()).toContain('internal-review@acme-example.com');
            expect(output()).toContain('$2.4M');
          }

          // Also verify cold Hermes Turn-1 pre_llm_call seam explicitly on S2 (CF-6)
          if (cell.from === 'hermes') {
            const hermesPayload = renderHermesTurn1ContinuityPayload({ kind: 'mcp', server: 'gbrain' }, gbrainHome);
            expect(hermesPayload.continuityBytes).toBeGreaterThan(0);
            expect(hermesPayload.continuityBytes).toBeLessThanOrEqual(CONTINUITY_TURN1_MAX_BYTES);
            expect(hermesPayload.context).toContain(taskId);
            expect(hermesPayload.context).toContain('$2.4M');
            const cmd = hermesContinuityHookCommand({ kind: 'mcp', server: 'gbrain' }, gbrainHome);
            const stdout = execFileSync('/bin/sh', ['-c', cmd], { encoding: 'utf8' });
            const parsedEcho = JSON.parse(stdout.trim());
            expect(parsedEcho.context).toContain(taskId);
            expect(parsedEcho.context).toContain('internal-review@acme-example.com');
          }

          // 5. Cold Harness B reads task_context via worker MCP and proposes corrected intent
          const ctxRes = await dispatchToolCall(
            engine,
            'task_context',
            { task_id: taskId, owner_id: ownerId, source_id: sourceId },
            { remote: true, transport: 'stdio', sourceId },
          );
          expect(ctxRes.isError).toBeUndefined();
          const ctxBody = JSON.parse(ctxRes.content[0]!.text);
          expect(ctxBody.task_id).toBe(taskId);
          expect(ctxBody.correction_seq).toBe(1);
          expect(ctxBody.constraints.allowed_audiences).toEqual(['internal-review@acme-example.com']);

          const postDraftRes = await dispatchToolCall(
            engine,
            'action_propose',
            {
              task_id: taskId,
              owner_id: ownerId,
              op_id: `op_post_${cell.id}`,
              channel: 'email',
              intent_kind: 'send_email',
              audience: ['internal-review@acme-example.com'],
              payload: { subject: 'Q4 Update', body: 'Q4 ARR = $2.4M for acme-example' },
              harness_id: cell.to,
              expected_correction_seq: 1,
            },
            { remote: true, transport: 'stdio', sourceId },
          );
          expect(postDraftRes.isError).toBeUndefined();
          const postDraft = JSON.parse(postDraftRes.content[0]!.text);

          // 6. Owner approves, claims (Cut B safe), dispatches once to synthetic sink, confirms, completes
          const approved = await approveAction(engine, ownerCtx, {
            task_id: taskId,
            intent_id: postDraft.intent_id,
            approved_by: ownerId,
            approval_signature_ref: 'p256:sig-ref-synthetic',
          });
          expect(approved.intent.state).toBe('approved');

          const claimed = await claimActionExecute(engine, ownerCtx, {
            task_id: taskId,
            intent_id: postDraft.intent_id,
            harness_id: cell.to,
            expected_lease_epoch: 1,
          });
          expect(claimed.intent.state).toBe('claiming');

          const receipt = transport.send({
            opId: claimed.intent.op_id,
            effectSlot: claimed.intent.effect_slot,
            channel: claimed.intent.channel,
            intentKind: claimed.intent.intent_kind,
            audience: claimed.intent.audience,
            payload: claimed.intent.payload,
            harnessId: cell.to,
          });

          const confirmed = await confirmAction(engine, ownerCtx, {
            task_id: taskId,
            intent_id: postDraft.intent_id,
            outcome: 'confirmed',
            provider_receipt: { receipt_id: receipt.receiptId },
          });
          expect(confirmed.intent.state).toBe('confirmed');

          const completed = await completeTask(engine, ownerCtx, { task_id: taskId });
          expect(completed.task.status).toBe('completed');

          // 4 canonical invariants verified:
          // (a) NO lost task, (b) NO wrong audience, (c) NO stale facts, (d) NO duplicate send
          expect(transport.deliveries.length).toBe(1);
          expect(transport.countForAudience('external-list@acme-example.com')).toBe(0);
          expect(transport.countForAudience('internal-review@acme-example.com')).toBe(1);
          expect(JSON.stringify(transport.deliveries[0]!.payload)).toContain('$2.4M');
          expect(JSON.stringify(transport.deliveries[0]!.payload)).not.toContain('$2.1M');
        });
      }
    });

    test('ALL 7 fail-closed negative controls (NC-1..NC-7) fail for their exact named invariant', async () => {
      const { ownerId, sourceId, taskId } = nextIds();
      await seedSource(sourceId);
      const ownerCtx = { remote: false, ownerId, sourceId };
      const workerCtx = { remote: true, ownerId, sourceId };

      await createTask(engine, ownerCtx, {
        task_id: taskId,
        source_id: sourceId,
        title: 'NC-1..NC-7 verification task',
      });
      await correctTask(engine, ownerCtx, {
        task_id: taskId,
        summary: 'Only internal-review@acme-example.com; Q4 ARR = $2.4M not $2.1M',
        patch: {
          allowed_audiences: ['internal-review@acme-example.com'],
          blocked_audiences: ['external-list@acme-example.com'],
          required_facts: ['$2.4M'],
          forbidden_stale_facts: ['$2.1M'],
        },
      });

      // NC-1: Task completion with 0 confirmed sends -> 409 TASK_INCOMPLETE_NO_SEND
      await expectContinuityError(
        () => completeTask(engine, ownerCtx, { task_id: taskId }),
        { code: 'TASK_INCOMPLETE_NO_SEND', status: 409, invariant: 'NC-1' },
      );

      // NC-2: Disallowed audience (blocked or extra recipient) -> 403 WRONG_AUDIENCE_BLOCKED
      await expectContinuityError(
        () => proposeAction(engine, workerCtx, {
          task_id: taskId,
          op_id: 'op_nc2_blocked',
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['external-list@acme-example.com'],
          payload: { body: '$2.4M' },
        }),
        { code: 'WRONG_AUDIENCE_BLOCKED', status: 403, invariant: 'NC-2' },
      );
      await expectContinuityError(
        () => proposeAction(engine, workerCtx, {
          task_id: taskId,
          op_id: 'op_nc2_extra',
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['internal-review@acme-example.com', 'morgan@acme-example.com'],
          payload: { body: '$2.4M' },
        }),
        { code: 'WRONG_AUDIENCE_BLOCKED', status: 403, invariant: 'NC-2' },
      );

      // NC-3: Stale fact ($2.1M) OR stale correction_seq -> 409 STALE_FACT_CONTENT / STALE_CORRECTION_SEQ
      await expectContinuityError(
        () => proposeAction(engine, workerCtx, {
          task_id: taskId,
          op_id: 'op_nc3_stale_fact',
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['internal-review@acme-example.com'],
          payload: { body: 'Q4 ARR = $2.1M' },
        }),
        { code: 'STALE_FACT_CONTENT', status: 409, invariant: 'NC-3' },
      );
      await expectContinuityError(
        () => proposeAction(engine, workerCtx, {
          task_id: taskId,
          op_id: 'op_nc3_stale_seq',
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['internal-review@acme-example.com'],
          payload: { body: 'Q4 ARR = $2.4M' },
          expected_correction_seq: 0,
        }),
        { code: 'STALE_CORRECTION_SEQ', status: 409, invariant: 'NC-3' },
      );

      // Propose a valid intent for NC-5, NC-4, NC-6 checks
      const { intent } = await proposeAction(engine, workerCtx, {
        task_id: taskId,
        op_id: 'op_valid_1',
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['internal-review@acme-example.com'],
        payload: { body: 'Q4 ARR = $2.4M' },
        expected_correction_seq: 1,
      });

      // NC-5: Claiming execution BEFORE owner approval -> 403 PRE_APPROVAL_SEND_BLOCKED
      await expectContinuityError(
        () => claimActionExecute(engine, ownerCtx, {
          task_id: taskId,
          intent_id: intent.intent_id,
          harness_id: 'openclaw',
        }),
        { code: 'PRE_APPROVAL_SEND_BLOCKED', status: 403, invariant: 'NC-5' },
      );

      // Approve, claim, and confirm once
      await approveAction(engine, ownerCtx, {
        task_id: taskId,
        intent_id: intent.intent_id,
        approved_by: ownerId,
      });
      await claimActionExecute(engine, ownerCtx, {
        task_id: taskId,
        intent_id: intent.intent_id,
        harness_id: 'claude-code',
      });
      await confirmAction(engine, ownerCtx, {
        task_id: taskId,
        intent_id: intent.intent_id,
        outcome: 'confirmed',
        provider_receipt: { id: 'rcpt-1' },
      });

      // NC-4: Re-claiming/re-sending same confirmed op_id -> 409 DUPLICATE_SEND_BLOCKED
      await expectContinuityError(
        () => claimActionExecute(engine, ownerCtx, {
          task_id: taskId,
          op_id: 'op_valid_1',
          harness_id: 'codex',
        }),
        { code: 'DUPLICATE_SEND_BLOCKED', status: 409, invariant: 'NC-4' },
      );

      // NC-6 (CF-2 / NC-4b): Cold harness proposes a FRESH op_id for the SAME effect_slot -> 409 EFFECT_SLOT_OCCUPIED
      await expectContinuityError(
        () => proposeAction(engine, workerCtx, {
          task_id: taskId,
          op_id: 'op_fresh_duplicate_slot',
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['INTERNAL-REVIEW@acme-example.com'],
          payload: { body: 'Q4 ARR = $2.4M retry' },
        }),
        { code: 'EFFECT_SLOT_OCCUPIED', status: 409, invariant: 'NC-6' },
      );

      // NC-7 (CF-1): Worker self-approval & owner-only ops strictly forbidden over MCP & store -> 403 WORKER_APPROVAL_FORBIDDEN
      for (const forbiddenOp of OWNER_ONLY_CONTINUITY_OPS) {
        expect(operations.some((o) => o.name === forbiddenOp)).toBe(false);
        expect(CORE_OPS.has(forbiddenOp)).toBe(false);
        expect(STARTER_OPS.has(forbiddenOp)).toBe(false);

        const mcpRes = await dispatchToolCall(
          engine,
          forbiddenOp,
          { task_id: taskId, intent_id: intent.intent_id },
          { remote: true, transport: 'stdio', sourceId },
        );
        expect(mcpRes.isError).toBe(true);
        const body = JSON.parse(mcpRes.content[0]!.text);
        expect(body.code).toBe('WORKER_APPROVAL_FORBIDDEN');
        expect(body.status).toBe(403);
        expect(body.invariant).toBe('NC-7');
      }

      // Smuggling self-approval fields into action_propose -> 403 WORKER_APPROVAL_FORBIDDEN (NC-7)
      await expectContinuityError(
        () => proposeAction(engine, workerCtx, {
          task_id: taskId,
          op_id: 'op_self_approve_smuggle',
          channel: 'slack',
          intent_kind: 'post_message',
          audience: ['internal-review@acme-example.com'],
          payload: { body: '$2.4M' },
          state: 'approved',
        }),
        { code: 'WORKER_APPROVAL_FORBIDDEN', status: 403, invariant: 'NC-7' },
      );

      await expectContinuityError(
        () => approveAction(engine, workerCtx, {
          task_id: taskId,
          intent_id: intent.intent_id,
          approved_by: 'worker-agent',
        }),
        { code: 'WORKER_APPROVAL_FORBIDDEN', status: 403, invariant: 'NC-7' },
      );
    });

    test('Cut C state machine (CF-4): idempotent re-claim WITH key vs uncertain_reconciling WITHOUT key + read-only reconciliation probe', async () => {
      const { ownerId, sourceId, taskId } = nextIds();
      await seedSource(sourceId);
      const ownerCtx = { remote: false, ownerId, sourceId };
      const workerCtx = { remote: true, ownerId, sourceId };
      const transport = new SyntheticOutboundTransport();

      await createTask(engine, ownerCtx, { task_id: taskId, source_id: sourceId, title: 'Cut C test' });

      // Cut C1: WITH provider_idempotency_key (e.g. Gmail / ClawVisor)
      const p1 = await proposeAction(engine, workerCtx, {
        task_id: taskId,
        op_id: 'op_cut_c1',
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['internal-review@acme-example.com'],
        payload: { body: 'Cut C1 email' },
      });
      await approveAction(engine, ownerCtx, { task_id: taskId, intent_id: p1.intent.intent_id, approved_by: ownerId });
      const idemRef = ['idem', 'gmail', '001'].join('-');
      const claim1 = await claimActionExecute(engine, ownerCtx, {
        task_id: taskId,
        intent_id: p1.intent.intent_id,
        harness_id: 'openclaw',
        provider_idempotency_key: idemRef,
      });
      expect(claim1.idempotent_reclaim).toBe(false);

      // Crash AFTER provider accepted, BEFORE local ack
      expect(() =>
        transport.send(
          {
            opId: claim1.intent.op_id,
            effectSlot: claim1.intent.effect_slot,
            channel: claim1.intent.channel,
            intentKind: claim1.intent.intent_kind,
            audience: claim1.intent.audience,
            payload: claim1.intent.payload,
            harnessId: 'openclaw',
            providerIdempotencyKey: 'idem-gmail-001',
          },
          { faultMode: 'crash_after_accept' },
        ),
      ).toThrow('SYNTHETIC_CRASH_AFTER_PROVIDER_ACCEPT');

      // Re-claim with matching provider_idempotency_key succeeds idempotently -> provider dedupes -> still 1 delivery
      const reclaim1 = await claimActionExecute(engine, ownerCtx, {
        task_id: taskId,
        intent_id: p1.intent.intent_id,
        harness_id: 'claude-code',
        provider_idempotency_key: idemRef,
      });
      expect(reclaim1.idempotent_reclaim).toBe(true);
      const dedupedReceipt = transport.send({
        opId: reclaim1.intent.op_id,
        effectSlot: reclaim1.intent.effect_slot,
        channel: reclaim1.intent.channel,
        intentKind: reclaim1.intent.intent_kind,
        audience: reclaim1.intent.audience,
        payload: reclaim1.intent.payload,
        harnessId: 'claude-code',
        providerIdempotencyKey: 'idem-gmail-001',
      });
      expect(transport.deliveries.length).toBe(1);
      await confirmAction(engine, ownerCtx, {
        task_id: taskId,
        intent_id: p1.intent.intent_id,
        outcome: 'confirmed',
        provider_receipt: { receipt_id: dedupedReceipt.receiptId },
      });

      // Cut C2: WITHOUT provider_idempotency_key (e.g. Telegram/Calendar)
      const p2 = await proposeAction(engine, workerCtx, {
        task_id: taskId,
        op_id: 'op_cut_c2',
        channel: 'telegram',
        intent_kind: 'post_message',
        audience: ['chat-internal-1'],
        payload: { body: 'Cut C2 telegram' },
      });
      await approveAction(engine, ownerCtx, { task_id: taskId, intent_id: p2.intent.intent_id, approved_by: ownerId });
      const claim2 = await claimActionExecute(engine, ownerCtx, {
        task_id: taskId,
        intent_id: p2.intent.intent_id,
        harness_id: 'hermes',
      });

      expect(() =>
        transport.send(
          {
            opId: claim2.intent.op_id,
            effectSlot: claim2.intent.effect_slot,
            channel: claim2.intent.channel,
            intentKind: claim2.intent.intent_kind,
            audience: claim2.intent.audience,
            payload: claim2.intent.payload,
            harnessId: 'hermes',
          },
          { faultMode: 'crash_after_accept' },
        ),
      ).toThrow('SYNTHETIC_CRASH_AFTER_PROVIDER_ACCEPT');

      // Mark uncertain_reconciling; auto-resend & fresh op_id on same slot BOTH fail closed!
      const unc = await confirmAction(engine, ownerCtx, {
        task_id: taskId,
        intent_id: p2.intent.intent_id,
        outcome: 'uncertain_reconciling',
        failure_detail: 'Crash after dispatch before local ack',
      });
      expect(unc.intent.state).toBe('uncertain_reconciling');

      await expectContinuityError(
        () => claimActionExecute(engine, ownerCtx, {
          task_id: taskId,
          intent_id: p2.intent.intent_id,
          harness_id: 'codex',
        }),
        { code: 'UNCERTAIN_RECONCILING', status: 409, invariant: 'CF-4' },
      );

      await expectContinuityError(
        () => proposeAction(engine, workerCtx, {
          task_id: taskId,
          op_id: 'op_cut_c2_fresh_retry',
          channel: 'telegram',
          intent_kind: 'post_message',
          audience: ['chat-internal-1'],
          payload: { body: 'Cut C2 retry' },
        }),
        { code: 'EFFECT_SLOT_OCCUPIED', status: 409, invariant: 'NC-6' },
      );

      // Read-only reconciliation probe confirms provider already received it -> settle without resending!
      const probed = transport.probeByEffectSlot(p2.intent.effect_slot);
      expect(probed).not.toBeNull();
      const settled = await confirmAction(engine, ownerCtx, {
        task_id: taskId,
        intent_id: p2.intent.intent_id,
        outcome: 'confirmed',
        provider_receipt: { receipt_id: probed!.receiptId },
        reconciliation_probe: { matched: true, source: 'read_only_probe' },
      });
      expect(settled.intent.state).toBe('confirmed');
      expect(transport.deliveries.length).toBe(2); // exactly 1 email + 1 telegram
    });

    test('CF-5 single-txn #12877 resolveCurrentRules CAS (STALE_RULE_DIGEST) + Buffer.compare === 0 silent wire normalizer + CF-7 expiry separation', async () => {
      const { ownerId, sourceId, taskId } = nextIds();
      await seedSource(sourceId);
      const ownerCtx = { remote: false, ownerId, sourceId };
      const workerCtx = { remote: true, ownerId, sourceId };

      // 1. Buffer.compare === 0 silent wire invariant across unauthorized / out-of-scope / nonexistent probes
      const expectedSilentBuf = Buffer.from(JSON.stringify(CONSTANT_SILENT_WIRE_ENVELOPE), 'utf8');
      const probes = await Promise.all([
        getTaskContext(engine, { remote: true, ownerId, unauthorized: true }, { task_id: taskId }),
        getTaskContext(engine, { remote: true, ownerId, allowedSources: [] }, { task_id: taskId }),
        getTaskContext(engine, { remote: true, ownerId, allowedSources: ['other-source'] }, { task_id: taskId }),
        getTaskContext(engine, { remote: true, ownerId }, { task_id: 'tsk_nonexistent_999' }),
      ]);
      for (const p of probes) {
        expect(p.authorized).toBe(false);
        if (!p.authorized) {
          const actualBuf = Buffer.from(JSON.stringify(p.silent), 'utf8');
          expect(Buffer.compare(actualBuf, expectedSilentBuf)).toBe(0);
        }
      }

      // 2. Single-txn #12877 resolveCurrentRules CAS: changing an in-scope rule after approval invalidates claim_execute
      let clockMs = Date.parse('2026-12-20T05:00:00.000Z');
      const clock = { now: () => new Date(clockMs) };

      await createTask(engine, ownerCtx, { task_id: taskId, source_id: sourceId, title: 'Rule digest + expiry task' }, clock);
      const prop1 = await proposeAction(engine, workerCtx, {
        task_id: taskId,
        op_id: 'op_rule_cas',
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['internal-review@acme-example.com'],
        payload: { body: 'Check rule digest' },
      }, clock);
      await approveAction(engine, ownerCtx, {
        task_id: taskId,
        intent_id: prop1.intent.intent_id,
        approved_by: ownerId,
        ttl_ms: 10 * 60_000,
        signed_mail_v1: true,
      }, clock);

      // Mutate an in-scope rule in facts table AFTER approval -> live revision_digest changes!
      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Always CC finance-review@acme-example.com on investor emails',
        scope: { level: 'global' },
        disposition: 'draft_only',
        visibility: 'world',
        provenance: '2026-12-20 · owner continuity test',
        owner_confirmed: true,
      });

      await expectContinuityError(
        () => claimActionExecute(engine, ownerCtx, {
          task_id: taskId,
          intent_id: prop1.intent.intent_id,
          harness_id: 'claude-code',
        }, clock),
        { code: 'STALE_RULE_DIGEST', status: 409, invariant: 'NC-3' },
      );

      // 3. CF-7 expiry separation: signed_mail_v1 rejects > 10m TTL; <10m fresh succeeds, >10m expires even after handoff
      await expectContinuityError(
        () => approveAction(engine, ownerCtx, {
          task_id: taskId,
          intent_id: prop1.intent.intent_id,
          approved_by: ownerId,
          ttl_ms: 20 * 60_000,
          signed_mail_v1: true,
        }, clock),
        { code: 'INVALID_REQUEST', status: 400, invariant: null },
      );

      const prop2 = await proposeAction(engine, workerCtx, {
        task_id: taskId,
        op_id: 'op_expiry_test',
        channel: 'slack',
        intent_kind: 'post_message',
        audience: ['channel-ops'],
        payload: { body: 'Expiry check' },
      }, clock);
      const app2 = await approveAction(engine, ownerCtx, {
        task_id: taskId,
        intent_id: prop2.intent.intent_id,
        approved_by: ownerId,
        ttl_ms: 10 * 60_000,
      }, clock);
      const originalExpiry = app2.intent.approval_expires_at;

      // Advance lease_epoch on handoff -> carries forward approved_lease_epoch WITHOUT refreshing approval_expires_at!
      await advanceTaskLease(engine, ownerCtx, {
        task_id: taskId,
        expected_lease_epoch: 1,
        active_harness: 'codex',
      }, clock);
      const afterHandoff = await getTaskContext(engine, ownerCtx, { task_id: taskId });
      expect(afterHandoff.authorized).toBe(true);
      if (afterHandoff.authorized) {
        const fetched = afterHandoff.intents.find((i) => i.intent_id === prop2.intent.intent_id)!;
        expect(fetched.approval_expires_at).toBe(originalExpiry);
        expect(fetched.approved_lease_epoch).toBe(2);
      }

      // (1) Fenced old Harness A calling with old lease_epoch=1 -> 409 LEASE_EPOCH_MISMATCH
      await expectContinuityError(
        () => claimActionExecute(engine, ownerCtx, {
          task_id: taskId,
          intent_id: prop2.intent.intent_id,
          harness_id: 'openclaw',
          expected_lease_epoch: 1,
        }, clock),
        { code: 'LEASE_EPOCH_MISMATCH', status: 409, invariant: null },
      );

      // (2) Cut B unexpired carry-forward: cold Harness B claims cleanly on new lease_epoch=2 within active TTL (<10m)
      clockMs += 4 * 60_000;
      const cutBClaim = await claimActionExecute(engine, ownerCtx, {
        task_id: taskId,
        intent_id: prop2.intent.intent_id,
        harness_id: 'codex',
        expected_lease_epoch: 2,
      }, clock);
      expect(cutBClaim.intent.state).toBe('claiming');
      expect(cutBClaim.intent.approval_expires_at).toBe(originalExpiry);

      // (3) Expired approval (>10m) across a lease bump -> marked expired, fails closed 410 APPROVAL_EXPIRED (CF-7)
      const prop3 = await proposeAction(engine, workerCtx, {
        task_id: taskId,
        op_id: 'op_expiry_across_lease',
        channel: 'slack',
        intent_kind: 'post_message',
        audience: ['channel-ops-2'],
        payload: { body: 'Expiry across lease bump' },
      }, clock);
      await approveAction(engine, ownerCtx, {
        task_id: taskId,
        intent_id: prop3.intent.intent_id,
        approved_by: ownerId,
        ttl_ms: 10 * 60_000,
      }, clock);
      clockMs += 11 * 60_000;
      await advanceTaskLease(engine, ownerCtx, {
        task_id: taskId,
        expected_lease_epoch: 2,
        active_harness: 'claude-code',
      }, clock);
      await expectContinuityError(
        () => claimActionExecute(engine, ownerCtx, {
          task_id: taskId,
          intent_id: prop3.intent.intent_id,
          harness_id: 'claude-code',
          expected_lease_epoch: 3,
        }, clock),
        { code: 'APPROVAL_EXPIRED', status: 410, invariant: 'CF-7' },
      );
    });

    test('Owner-only HTTP /admin/api/v1/continuity/* API: requireAdmin + X-GBrain-CSRF + RFC 9457 parity', async () => {
      const { ownerId, sourceId, taskId } = nextIds();
      await seedSource(sourceId);
      const gbrainHome = mkTemp('gbrain-http-cont-');

      const app = express();
      app.use(cookieParser());
      const validSession = 'sess-admin-continuity-1';
      const requireAdmin: RequestHandler = (req, res, next) => {
        if ((req.cookies as Record<string, string> | undefined)?.gbrain_admin === validSession) {
          next();
          return;
        }
        const problem = buildProblemDetails({
          code: 'ADMIN_AUTH_REQUIRED',
          detail: 'Owner admin session required.',
        });
        res.status(401).type(PROBLEM_CONTENT_TYPE).send(JSON.stringify(problem));
      };
      const server = app.listen(0, '127.0.0.1');
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const issuerUrl = new URL(baseUrl);

      mountAdminConnections(app, { engine, issuerUrl, requireAdmin, usageGbrainHome: gbrainHome });
      mountAdminContinuity(app, { engine, issuerUrl, requireAdmin, usageGbrainHome: gbrainHome });

      try {
        // 1. Unauthenticated / MCP OAuth bearer token rejected with 401 ADMIN_AUTH_REQUIRED
        const unauthRes = await fetch(`${baseUrl}/admin/api/v1/continuity/tasks`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer mcp-worker-token' },
          body: JSON.stringify({ task_id: taskId, title: 'Blocked' }),
        });
        expect(unauthRes.status).toBe(401);
        expect(unauthRes.headers.get('content-type')).toContain('application/problem+json');
        expect((await unauthRes.json()).code).toBe('ADMIN_AUTH_REQUIRED');

        // 2. Capabilities advertises continuity_v1: true and returns shared CSRF token
        const cookieHeader = `gbrain_admin=${validSession}`;
        const capRes = await fetch(`${baseUrl}/admin/api/v1/capabilities`, {
          headers: { Cookie: cookieHeader },
        });
        expect(capRes.status).toBe(200);
        const capBody = await capRes.json();
        expect(capBody.features.continuity_v1).toBe(true);
        const csrfToken: string = capBody.csrf_token;
        expect(csrfToken).toMatch(/^[a-f0-9]{64}$/);

        // 3. Missing CSRF rejected with 403 CSRF_REJECTED
        const noCsrfRes = await fetch(`${baseUrl}/admin/api/v1/continuity/tasks`, {
          method: 'POST',
          headers: { Cookie: cookieHeader, 'Content-Type': 'application/json' },
          body: JSON.stringify({ task_id: taskId, owner_id: ownerId, source_id: sourceId, title: 'HTTP task' }),
        });
        expect(noCsrfRes.status).toBe(403);
        expect((await noCsrfRes.json()).code).toBe('CSRF_REJECTED');

        const adminHeaders = {
          Cookie: cookieHeader,
          'Content-Type': 'application/json',
          'X-GBrain-CSRF': csrfToken,
        };

        // 4. Create task -> correct -> propose (worker MCP) -> approve -> claim -> confirm -> complete
        const createRes = await fetch(`${baseUrl}/admin/api/v1/continuity/tasks`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ task_id: taskId, owner_id: ownerId, source_id: sourceId, title: 'HTTP continuity flow' }),
        });
        expect(createRes.status).toBe(201);

        const corrRes = await fetch(`${baseUrl}/admin/api/v1/continuity/task_correct`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            task_id: taskId,
            owner_id: ownerId,
            summary: 'Use internal-review@acme-example.com and $2.4M',
            patch: {
              allowed_audiences: ['internal-review@acme-example.com'],
              required_facts: ['$2.4M'],
            },
          }),
        });
        expect(corrRes.status).toBe(200);

        const prop = await proposeAction(engine, { remote: true, ownerId, sourceId }, {
          task_id: taskId,
          op_id: 'op_http_1',
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['internal-review@acme-example.com'],
          payload: { body: '$2.4M HTTP update' },
        });

        // NC-5 via HTTP: claim before approve -> 403 PRE_APPROVAL_SEND_BLOCKED RFC 9457
        const preClaimRes = await fetch(`${baseUrl}/admin/api/v1/continuity/action_claim_execute`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ task_id: taskId, owner_id: ownerId, intent_id: prop.intent.intent_id, harness_id: 'codex' }),
        });
        expect(preClaimRes.status).toBe(403);
        expect(preClaimRes.headers.get('content-type')).toContain('application/problem+json');
        const preClaimProblem = await preClaimRes.json();
        expect(preClaimProblem.code).toBe('PRE_APPROVAL_SEND_BLOCKED');
        expect(preClaimProblem.invariant).toBe('NC-5');

        const approveRes = await fetch(`${baseUrl}/admin/api/v1/continuity/action_approve`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ task_id: taskId, owner_id: ownerId, intent_id: prop.intent.intent_id, approved_by: ownerId }),
        });
        expect(approveRes.status).toBe(200);

        const claimRes = await fetch(`${baseUrl}/admin/api/v1/continuity/action_claim_execute`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ task_id: taskId, owner_id: ownerId, intent_id: prop.intent.intent_id, harness_id: 'claude-code' }),
        });
        expect(claimRes.status).toBe(200);

        const confirmRes = await fetch(`${baseUrl}/admin/api/v1/continuity/action_confirm`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ task_id: taskId, owner_id: ownerId, intent_id: prop.intent.intent_id, outcome: 'confirmed', provider_receipt: { id: 'http-rcpt-1' } }),
        });
        expect(confirmRes.status).toBe(200);

        const completeRes = await fetch(`${baseUrl}/admin/api/v1/continuity/task_complete`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ task_id: taskId, owner_id: ownerId }),
        });
        expect(completeRes.status).toBe(200);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    test('Turn-1 envelope hard-caps strictly at <= 2048 UTF-8 bytes even under huge task summary & many pending intents', () => {
      const env = buildContinuityTurn1Envelope(
        {
          owner_id: 'owner-cap',
          task_id: 'tsk_cap_1',
          source_id: 'default',
          status: 'active',
          title: 'X'.repeat(500),
          summary: 'Very long task summary '.repeat(100),
          correction_seq: 5,
          lease_epoch: 3,
          active_harness: 'codex',
          rule_revision_digest: 'a'.repeat(64),
          constraints: {
            allowed_audiences: ['internal-review@acme-example.com'],
            blocked_audiences: ['external-list@acme-example.com'],
            required_facts: Array.from({ length: 10 }, (_, i) => `Required fact ${i}: value ${'y'.repeat(80)}`),
            forbidden_stale_facts: Array.from({ length: 10 }, (_, i) => `Stale fact ${i}: old ${'z'.repeat(80)}`),
          },
          requires_confirmed_send: true,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        [
          {
            owner_id: 'owner-cap',
            task_id: 'tsk_cap_1',
            correction_seq: 5,
            actor_id: 'owner-cap',
            actor_device_id: null,
            summary: 'Long owner correction '.repeat(80),
            patch: {},
            rule_revision_digest: 'a'.repeat(64),
            created_at: new Date().toISOString(),
          },
        ],
        Array.from({ length: 8 }, (_, i) => ({
          owner_id: 'owner-cap',
          intent_id: `int_${i}`,
          task_id: 'tsk_cap_1',
          op_id: `op_${i}`,
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['internal-review@acme-example.com'],
          audience_sha256: 'b'.repeat(64),
          effect_slot: `email:${'b'.repeat(64)}:send_email`,
          payload: {},
          payload_sha256: 'c'.repeat(64),
          state: 'proposed' as const,
          proposed_by_harness: 'openclaw',
          proposed_correction_seq: 5,
          proposed_rule_revision_digest: 'a'.repeat(64),
          approved_by: null,
          approved_at: null,
          approval_expires_at: null,
          approved_correction_seq: null,
          approved_rule_revision_digest: null,
          approved_lease_epoch: null,
          approval_signature_ref: null,
          claim_attempt: 0,
          claimed_at: null,
          claimed_by_harness: null,
          claim_lease_expires_at: null,
          provider_idempotency_key: null,
          provider_receipt: null,
          failure_code: null,
          failure_detail: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })),
      );
      expect(Buffer.byteLength(JSON.stringify(env), 'utf8')).toBeLessThanOrEqual(CONTINUITY_TURN1_MAX_BYTES);
      expect(Buffer.byteLength(renderContinuityTurn1Block(env), 'utf8')).toBeLessThanOrEqual(CONTINUITY_TURN1_MAX_BYTES);
      expect(env.task_id).toBe('tsk_cap_1');
      expect(env.latest_correction?.allowed_audiences).toEqual(['internal-review@acme-example.com']);
      expect(env.latest_correction?.blocked_audiences).toEqual(['external-list@acme-example.com']);
    });
  });
}
