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
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
  type ContinuityCallerContext,
  type ContinuityErrorCode,
  type ContinuityInvariant,
} from '../../../src/core/continuity/index.ts';
import {
  CONSTANT_SILENT_WIRE_ENVELOPE,
} from '../../../src/core/memory-moment/pre-action-check.ts';
import { saveScopedCorrection } from '../../../src/core/facts/rule-resolution.ts';
import { createGBrainContextEngine } from '../../../src/core/context-engine.ts';
import { openclawTurnPluginFiles, renderOpenclawTurn1PrependContext } from '../../../src/core/setup/openclaw-turn-plugin.ts';
import { hermesTaskHookCommand, renderHermesTurn1ContinuityPayload, type HermesTaskHook } from '../../../src/core/setup/hermes-turn-hook.ts';
import { ensureHookLauncher, hookLauncherPath, shellWords } from '../../../src/core/setup/hook-launcher.ts';
import { bindResolveIpcForServe } from '../../../src/mcp/resolve-ipc-binding.ts';
import { runHook } from '../../../src/commands/hook.ts';
import { dispatchToolCall } from '../../../src/mcp/dispatch.ts';
import { operations } from '../../../src/core/operations.ts';
import { CORE_OPS, STARTER_OPS } from '../../../src/mcp/surface.ts';
import { mountAdminConnections } from '../../../src/commands/serve-http-connections.ts';
import { mountAdminContinuity } from '../../../src/commands/serve-http-continuity.ts';
import { createTurn1SnapshotSyncer } from '../../../src/commands/continuity-turn1-snapshot.ts';
import { withEnv } from '../../helpers/with-env.ts';
import { PROBLEM_CONTENT_TYPE, buildProblemDetails } from '../../../src/core/creds/problem-details.ts';
import { addMember } from '../../../src/core/access/members.ts';
import { setOwner } from '../../../src/core/access/owner.ts';
import { __resetPrivateVisibilityCacheForTests } from '../../../src/core/search/private-visibility.ts';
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

const CLI = resolve(import.meta.dir, '../../../src/cli.ts');
const HERMES_ACCESS = { kind: 'mcp' as const, server: 'gbrain' };
/** The `extra` Hermes passes for a turn typed in its terminal client. */
const HERMES_TERMINAL = { platform: 'cli', sender_id: `uid:${process.getuid?.()}`, kanban_task_id: '' };

/**
 * Hermes registered with the brain in `home` (the parent of its .gbrain), and `engine` behind that brain's running serve.
 * `turn` starts the installed per-turn hook the way Hermes does and returns the context it adds.
 */
async function withHermes(engine: BrainEngine, home: string, fn: (turn: (env?: Record<string, string>, extra?: object) => Promise<string>, task: HermesTaskHook) => Promise<void>) {
  const dot = join(home, '.gbrain');
  const configJson = join(dot, 'config.json');
  mkdirSync(join(home, 'brain'), { recursive: true });
  mkdirSync(dot, { recursive: true });
  writeFileSync(configJson, JSON.stringify(engine.kind === 'postgres'
    ? { engine: 'postgres', database_url: (engine as unknown as { connectedDatabaseUrl: string }).connectedDatabaseUrl }
    : { engine: 'pglite', database_path: join(home, 'brain') }));
  const gbrainBin = join(home, 'gbrain');
  writeFileSync(gbrainBin, `#!/bin/sh\nexec '${process.execPath}' --no-env-file '${CLI}' "$@"\n`, { mode: 0o755 });
  const configYaml = join(home, 'config.yaml');
  writeFileSync(configYaml, JSON.stringify({ mcp_servers: { gbrain: { command: gbrainBin, args: ['serve'], env: { GBRAIN_HOME: home } } } }));
  const task = { gbrainHome: home, launcher: hookLauncherPath(dot), gbrainBin, configYaml, server: 'gbrain' };
  ensureHookLauncher(task.launcher);
  const command = shellWords(hermesTaskHookCommand(HERMES_ACCESS, task))!;
  const serve = await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined }, () => bindResolveIpcForServe(engine, 'default'));
  try {
    expect(serve.server).not.toBeNull();
    await fn(async (env = {}, extra = HERMES_TERMINAL) => {
      const stdin = JSON.stringify({ hook_event_name: 'pre_llm_call', extra: { user_message: 'Continue pending task', ...extra } });
      const p = Bun.spawn(command, { cwd: home, env: { PATH: '/usr/bin:/bin', HOME: home, ...env }, stdin: Buffer.from(stdin), stdout: 'pipe', stderr: 'pipe' });
      const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      expect([exit, err]).toEqual([0, '']);
      const { context } = JSON.parse(out) as { context: string };
      expect(context).toContain('check GBrain first');
      return context;
    }, task);
  } finally {
    serve.close();
    rmSync(configJson, { force: true });
  }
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
            { remote: true, transport: 'stdio', sourceId, auth: { sourceId, member: { id: ownerId }, scopes: ['read', 'write'] } as never },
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
            await withHermes(engine, gbrainHomeParent, async (turn) => {
              const context = await turn();
              expect(context).toContain(taskId);
              expect(context).toContain('internal-review@acme-example.com');
            });
          }

          // 5. Cold Harness B reads task_context via worker MCP and proposes corrected intent
          const ctxRes = await dispatchToolCall(
            engine,
            'task_context',
            { task_id: taskId, owner_id: ownerId, source_id: sourceId },
            { remote: true, transport: 'stdio', sourceId, auth: { sourceId, member: { id: ownerId }, scopes: ['read', 'write'] } as never },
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
            { remote: true, transport: 'stdio', sourceId, auth: { sourceId, member: { id: ownerId }, scopes: ['read', 'write'] } as never },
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
      let cutCClockMs = Date.parse('2026-12-20T06:00:00.000Z');
      const cutCClock = { now: () => new Date(cutCClockMs) };
      await approveAction(engine, ownerCtx, { task_id: taskId, intent_id: p1.intent.intent_id, approved_by: ownerId }, cutCClock);
      const idemRef = ['idem', 'gmail', '001'].join('-');
      const claim1 = await claimActionExecute(engine, ownerCtx, {
        task_id: taskId,
        intent_id: p1.intent.intent_id,
        harness_id: 'openclaw',
        provider_idempotency_key: idemRef,
        claim_ttl_ms: 30_000,
      }, cutCClock);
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
            providerIdempotencyKey: idemRef,
          },
          { faultMode: 'crash_after_accept' },
        ),
      ).toThrow('SYNTHETIC_CRASH_AFTER_PROVIDER_ACCEPT');

      // Concurrent cross-harness reclaim BEFORE claim_lease_expires_at is rejected (active lease held)
      await expectContinuityError(
        () =>
          claimActionExecute(engine, ownerCtx, {
            task_id: taskId,
            intent_id: p1.intent.intent_id,
            harness_id: 'claude-code',
            provider_idempotency_key: idemRef,
          }, cutCClock),
        { code: 'DUPLICATE_SEND_BLOCKED', status: 409, invariant: 'NC-4' },
      );

      // After claim_lease_expires_at elapses (within approval TTL), cross-harness reclaim with matching key succeeds idempotently -> provider dedupes -> still 1 delivery
      cutCClockMs += 31_000;
      const reclaim1 = await claimActionExecute(engine, ownerCtx, {
        task_id: taskId,
        intent_id: p1.intent.intent_id,
        harness_id: 'claude-code',
        provider_idempotency_key: idemRef,
      }, cutCClock);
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

      // Extreme audience lists (12 x 120 chars each) must STILL stay strictly <= 2048 UTF-8 bytes
      const hugeAudEnv = buildContinuityTurn1Envelope(
        {
          owner_id: 'owner-cap',
          task_id: 'tsk_cap_2',
          source_id: 'default',
          title: 'Huge audience list task',
          summary: 'Summary '.repeat(40),
          status: 'active',
          active_harness: 'openclaw',
          lease_epoch: 1,
          correction_seq: 1,
          rule_revision_digest: 'a'.repeat(64),
          constraints: {
            allowed_audiences: Array.from({ length: 12 }, (_, i) => `recipient-${i}-${'a'.repeat(90)}@acme-example.com`),
            blocked_audiences: Array.from({ length: 12 }, (_, i) => `blocked-${i}-${'b'.repeat(90)}@acme-example.com`),
            required_facts: Array.from({ length: 10 }, (_, i) => `Required fact ${i}: ${'c'.repeat(90)}`),
            forbidden_stale_facts: Array.from({ length: 10 }, (_, i) => `Stale fact ${i}: ${'d'.repeat(90)}`),
          },
          requires_confirmed_send: true,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        [],
        [],
      );
      expect(Buffer.byteLength(JSON.stringify(hugeAudEnv), 'utf8')).toBeLessThanOrEqual(CONTINUITY_TURN1_MAX_BYTES);
      expect(Buffer.byteLength(renderContinuityTurn1Block(hugeAudEnv), 'utf8')).toBeLessThanOrEqual(CONTINUITY_TURN1_MAX_BYTES);
    });

    test('p1 security, state-machine cells, direct claim expiry, redaction, NC-7 MCP, degraded rules, and HTTP validation', async () => {
      const ownerId = 'owner';
      await seedSource('team-a');
      await seedSource('team-b');
      const ownerCtxA: ContinuityCallerContext = { remote: false, ownerId, sourceId: 'team-a' };
      const ownerCtxB: ContinuityCallerContext = { remote: false, ownerId, sourceId: 'team-b' };

      // 1. Multi-source task_context non-starvation + scalar token cross-source / owner_id spoofing denial
      const taskA = await createTask(engine, ownerCtxA, {
        source_id: 'team-a',
        title: 'Team A active task',
        summary: 'Team A draft',
        constraints: { allowed_audiences: ['team-a@acme-example.com'] },
      }, { now: () => new Date('2026-12-20T05:00:00.000Z') });
      const taskB = await createTask(engine, ownerCtxB, {
        source_id: 'team-b',
        title: 'Team B newer task',
        summary: 'Team B secret token ' + ['ghp', 'A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q7R8'].join('_'),
        constraints: { allowed_audiences: ['team-b@acme-example.com'] },
      }, { now: () => new Date('2026-12-20T05:00:01.000Z') });

      // Scalar remote token for team-a (no allowedSources array) finds team-a task when task_id omitted (no starvation by newer team-b task)
      const teamADiscovery = await dispatchToolCall(
        engine,
        'task_context',
        {},
        { remote: true, transport: 'http', sourceId: 'team-a', auth: { sourceId: 'team-a', scopes: ['read', 'write'] } as never },
      );
      expect(teamADiscovery.isError).toBeFalsy();
      expect(JSON.parse(teamADiscovery.content[0]!.text).task_id).toBe(taskA.task.task_id);

      // Scalar remote token for team-a CANNOT read team-b task by task_id (returns constant silent envelope)
      const crossSourceRead = await dispatchToolCall(
        engine,
        'task_context',
        { task_id: taskB.task.task_id },
        { remote: true, transport: 'http', sourceId: 'team-a', auth: { sourceId: 'team-a', scopes: ['read', 'write'] } as never },
      );
      expect(JSON.parse(crossSourceRead.content[0]!.text)).toEqual(CONSTANT_SILENT_WIRE_ENVELOPE);

      // Remote token CANNOT spoof params.owner_id to read another owner's task
      const otherOwnerTask = await createTask(engine, { remote: false, ownerId: 'other-owner', sourceId: 'team-a' }, {
        source_id: 'team-a',
        title: 'Other owner task',
      });
      const spoofRead = await dispatchToolCall(
        engine,
        'task_context',
        { task_id: otherOwnerTask.task.task_id, owner_id: 'other-owner' },
        { remote: true, transport: 'http', sourceId: 'team-a', auth: { sourceId: 'team-a', scopes: ['read', 'write'] } as never },
      );
      expect(JSON.parse(spoofRead.content[0]!.text)).toEqual(CONSTANT_SILENT_WIRE_ENVELOPE);

      // Scalar remote token for team-a CANNOT propose on team-b task, even if federated read includes team-b
      const crossSourceWrite = await dispatchToolCall(
        engine,
        'action_propose',
        {
          task_id: taskB.task.task_id,
          op_id: 'op_cross_write_1',
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['team-b@acme-example.com'],
          payload: { body: 'unauth write' },
        },
        {
          remote: true,
          transport: 'http',
          sourceId: 'team-a',
          auth: { sourceId: 'team-a', allowedSources: ['team-a', 'team-b'], scopes: ['read', 'write'] } as never,
        },
      );
      expect(crossSourceWrite.isError).toBe(true);
      expect(crossSourceWrite.content[0]!.text).toContain('TASK_NOT_FOUND');

      // 2. NC-7 MCP action_propose with self-approval key returns exact 403 WORKER_APPROVAL_FORBIDDEN before strict unknown-param rejection
      const selfApproveMcp = await dispatchToolCall(
        engine,
        'action_propose',
        {
          task_id: taskA.task.task_id,
          op_id: 'op_self_approve_mcp',
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['team-a@acme-example.com'],
          payload: { body: 'self approve' },
          approve: true,
        },
        { remote: true, transport: 'http', sourceId: 'team-a', auth: { sourceId: 'team-a', scopes: ['read', 'write'] } as never },
      );
      expect(selfApproveMcp.isError).toBe(true);
      const selfApproveBody = JSON.parse(selfApproveMcp.content[0]!.text);
      expect(selfApproveBody.code).toBe('WORKER_APPROVAL_FORBIDDEN');
      expect(selfApproveBody.status).toBe(403);
      expect(selfApproveBody.invariant).toBe('NC-7');

      // 3. Remote task_context redacts planted secrets AND strips provider_idempotency_key / approval_signature_ref
      const teamBProp = await proposeAction(engine, { remote: true, ownerId, sourceId: 'team-b', allowedSources: ['team-b'] }, {
        task_id: taskB.task.task_id,
        op_id: 'op_redact_1',
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['team-b@acme-example.com'],
        payload: { body: 'hello' },
      });
      await approveAction(engine, ownerCtxB, {
        task_id: taskB.task.task_id,
        intent_id: teamBProp.intent.intent_id,
        approved_by: ownerId,
        approval_signature_ref: 'sig_owner_internal_99',
      });
      const redactRead = await dispatchToolCall(
        engine,
        'task_context',
        { task_id: taskB.task.task_id },
        { remote: true, transport: 'http', sourceId: 'team-b', auth: { sourceId: 'team-b', scopes: ['read'] } as never },
      );
      expect(redactRead.isError).toBeFalsy();
      const redactText = redactRead.content[0]!.text;
      expect(redactText).not.toContain('A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q7R8');
      const redactParsed = JSON.parse(redactText);
      expect(redactParsed.intents[0].approval_signature_ref).toBeUndefined();
      expect(redactParsed.intents[0].provider_idempotency_key).toBeUndefined();

      // 4. All 4 previously untested state-machine cells:
      //    (a) approved x invalidate_by_correction
      //    (b) claiming x confirm_failed -> releases effect_slot
      //    (c) uncertain_reconciling x confirm_uncertain_reconciling -> 409 UNCERTAIN_RECONCILING
      //    (d) uncertain_reconciling x confirm_failed -> releases effect_slot
      const smTask = await createTask(engine, ownerCtxA, {
        source_id: 'team-a',
        title: 'State machine matrix task',
        constraints: { allowed_audiences: ['sm@acme-example.com'] },
      });
      const smId = smTask.task.task_id;
      const workerA: ContinuityCallerContext = { remote: true, ownerId, sourceId: 'team-a', allowedSources: ['team-a'] };

      // (a) approved x invalidate_by_correction
      const pAppr = await proposeAction(engine, workerA, {
        task_id: smId,
        op_id: 'op_sm_appr_inv',
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['sm@acme-example.com'],
        payload: { body: 'v1' },
      });
      await approveAction(engine, ownerCtxA, { task_id: smId, intent_id: pAppr.intent.intent_id, approved_by: ownerId });
      const corrRes = await correctTask(engine, ownerCtxA, {
        task_id: smId,
        summary: 'Must say v2',
        patch: { required_facts: ['v2'] },
      });
      expect(corrRes.invalidated_intent_ids).toContain(pAppr.intent.intent_id);
      await expectContinuityError(
        () => claimActionExecute(engine, ownerCtxA, { task_id: smId, intent_id: pAppr.intent.intent_id, harness_id: 'codex' }),
        { code: 'APPROVAL_INVALIDATED', status: 409, invariant: 'NC-3' },
      );

      // (b) claiming x confirm_failed -> state='failed' + effect_slot released
      const pFail = await proposeAction(engine, workerA, {
        task_id: smId,
        op_id: 'op_sm_claim_fail',
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['sm@acme-example.com'],
        payload: { body: 'v2 first try' },
      });
      await approveAction(engine, ownerCtxA, { task_id: smId, intent_id: pFail.intent.intent_id, approved_by: ownerId });
      await claimActionExecute(engine, ownerCtxA, { task_id: smId, intent_id: pFail.intent.intent_id, harness_id: 'openclaw' });
      const failSettled = await confirmAction(engine, ownerCtxA, {
        task_id: smId,
        intent_id: pFail.intent.intent_id,
        outcome: 'failed',
        failure_code: 'PROVIDER_5XX',
      });
      expect(failSettled.intent.state).toBe('failed');
      expect(failSettled.intent.failure_code).toBe('PROVIDER_5XX');

      // Effect slot is released after failed -> fresh proposal & approval succeed
      const pUnc = await proposeAction(engine, workerA, {
        task_id: smId,
        op_id: 'op_sm_unc_fail',
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['sm@acme-example.com'],
        payload: { body: 'v2 second try' },
      });
      await approveAction(engine, ownerCtxA, { task_id: smId, intent_id: pUnc.intent.intent_id, approved_by: ownerId });
      await claimActionExecute(engine, ownerCtxA, { task_id: smId, intent_id: pUnc.intent.intent_id, harness_id: 'openclaw' });
      const uncRow = await confirmAction(engine, ownerCtxA, {
        task_id: smId,
        intent_id: pUnc.intent.intent_id,
        outcome: 'uncertain_reconciling',
      });
      expect(uncRow.intent.state).toBe('uncertain_reconciling');

      // (c) uncertain_reconciling x confirm_uncertain_reconciling -> 409 UNCERTAIN_RECONCILING
      await expectContinuityError(
        () => confirmAction(engine, ownerCtxA, { task_id: smId, intent_id: pUnc.intent.intent_id, outcome: 'uncertain_reconciling' }),
        { code: 'UNCERTAIN_RECONCILING', status: 409, invariant: 'CF-4' },
      );

      // (d) uncertain_reconciling x confirm_failed -> state='failed' + effect_slot released
      const uncFail = await confirmAction(engine, ownerCtxA, {
        task_id: smId,
        intent_id: pUnc.intent.intent_id,
        outcome: 'failed',
        reconciliation_probe: { matched: false },
      });
      expect(uncFail.intent.state).toBe('failed');

      // 5. Direct claim-time expiry without advanceTaskLease + claiming reclaim rejects post-claim correction & expiry
      let expMs = Date.parse('2026-12-20T07:00:00.000Z');
      const expClock = { now: () => new Date(expMs) };
      const pExp = await proposeAction(engine, workerA, {
        task_id: smId,
        op_id: 'op_direct_exp',
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['sm@acme-example.com'],
        payload: { body: 'v2 direct expiry' },
      }, expClock);
      await approveAction(engine, ownerCtxA, { task_id: smId, intent_id: pExp.intent.intent_id, approved_by: ownerId, ttl_ms: 60_000 }, expClock);
      expMs += 65_000;
      await expectContinuityError(
        () => claimActionExecute(engine, ownerCtxA, { task_id: smId, intent_id: pExp.intent.intent_id, harness_id: 'codex' }, expClock),
        { code: 'APPROVAL_EXPIRED', status: 410, invariant: 'CF-7' },
      );
      const afterExp = await getTaskContext(engine, ownerCtxA, { task_id: smId });
      expect(afterExp.authorized && afterExp.intents.find((i) => i.intent_id === pExp.intent.intent_id)?.state).toBe('expired');

      // Claiming reclaim after post-claim owner correction MUST fail closed (NC-3)
      const pRec = await proposeAction(engine, workerA, {
        task_id: smId,
        op_id: 'op_reclaim_corr',
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['sm@acme-example.com'],
        payload: { body: 'v2 reclaim guard' },
      }, expClock);
      await approveAction(engine, ownerCtxA, { task_id: smId, intent_id: pRec.intent.intent_id, approved_by: ownerId, ttl_ms: 120_000 }, expClock);
      const recKey = ['reclaim', 'guard', '001'].join('-');
      await claimActionExecute(engine, ownerCtxA, {
        task_id: smId,
        intent_id: pRec.intent.intent_id,
        harness_id: 'openclaw',
        provider_idempotency_key: recKey,
      }, expClock);
      await correctTask(engine, ownerCtxA, { task_id: smId, summary: 'Require v3 now', patch: { required_facts: ['v3'] } }, expClock);
      await expectContinuityError(
        () => claimActionExecute(engine, ownerCtxA, {
          task_id: smId,
          intent_id: pRec.intent.intent_id,
          harness_id: 'openclaw',
          provider_idempotency_key: recKey,
        }, expClock),
        { code: 'STALE_CORRECTION_SEQ', status: 409, invariant: 'NC-3' },
      );
      await confirmAction(engine, ownerCtxA, { task_id: smId, intent_id: pRec.intent.intent_id, outcome: 'confirmed', provider_receipt: { ok: true } }, expClock);

      // 6. Completed task rejects all further mutations
      await completeTask(engine, ownerCtxA, { task_id: smId }, expClock);
      await expectContinuityError(
        () => proposeAction(engine, workerA, {
          task_id: smId,
          op_id: 'op_after_complete',
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['sm@acme-example.com'],
          payload: { body: 'v3 late' },
        }),
        { code: 'INVALID_INTENT_STATE', status: 409, invariant: null },
      );
      await expectContinuityError(
        () => correctTask(engine, ownerCtxA, { task_id: smId, summary: 'late correction', patch: {} }),
        { code: 'INVALID_INTENT_STATE', status: 409, invariant: null },
      );
      await expectContinuityError(
        () => advanceTaskLease(engine, ownerCtxA, { task_id: smId, expected_lease_epoch: 1 }),
        { code: 'INVALID_INTENT_STATE', status: 409, invariant: null },
      );
      await expectContinuityError(
        () => completeTask(engine, ownerCtxA, { task_id: smId }),
        { code: 'INVALID_INTENT_STATE', status: 409, invariant: null },
      );

      // 7. HTTP GET /tasks/:task_id, POST /tasks/:task_id/lease, 400 validation on non-integer epoch / non-array constraints, 409 duplicate task_id
      const p1Home = mkTemp('gbrain-http-p1-');
      const app = express();
      app.use(cookieParser());
      const validSess = 'sess-p1-http';
      const requireAdmin: RequestHandler = (req, res, next) => {
        if ((req.cookies as Record<string, string> | undefined)?.gbrain_admin === validSess) { next(); return; }
        res.status(401).send('{}');
      };
      const server = app.listen(0, '127.0.0.1');
      try {
        const port = (server.address() as AddressInfo).port;
        const base = `http://127.0.0.1:${port}`;
        const issuerUrl = new URL(base);
        mountAdminConnections(app, { engine, issuerUrl, requireAdmin, usageGbrainHome: p1Home });
        mountAdminContinuity(app, { engine, issuerUrl, requireAdmin, usageGbrainHome: p1Home });
        const caps = await fetch(`${base}/admin/api/v1/capabilities`, { headers: { Cookie: `gbrain_admin=${validSess}` } });
        const csrf: string = (await caps.json()).csrf_token;
        const hdrs = { 'Content-Type': 'application/json', Cookie: `gbrain_admin=${validSess}`, 'X-GBrain-CSRF': csrf, Origin: base };

        const getOk = await fetch(`${base}/admin/api/v1/continuity/tasks/${taskA.task.task_id}`, { headers: { Cookie: `gbrain_admin=${validSess}` } });
        expect(getOk.status).toBe(200);
        const getMiss = await fetch(`${base}/admin/api/v1/continuity/tasks/tsk_does_not_exist`, { headers: { Cookie: `gbrain_admin=${validSess}` } });
        expect(getMiss.status).toBe(404);

        const badEpoch = await fetch(`${base}/admin/api/v1/continuity/tasks/${taskA.task.task_id}/lease`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ expected_lease_epoch: 'not-a-number' }),
        });
        expect(badEpoch.status).toBe(400);

        const leaseOk = await fetch(`${base}/admin/api/v1/continuity/tasks/${taskA.task.task_id}/lease`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ expected_lease_epoch: 1, active_harness: 'codex' }),
        });
        expect(leaseOk.status).toBe(200);
        const leaseConflict = await fetch(`${base}/admin/api/v1/continuity/tasks/${taskA.task.task_id}/lease`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ expected_lease_epoch: 1, active_harness: 'claude-code' }),
        });
        expect(leaseConflict.status).toBe(409);

        const badConstraints = await fetch(`${base}/admin/api/v1/continuity/tasks`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ title: 'Bad constraints', constraints: { allowed_audiences: 'not-an-array' } }),
        });
        expect(badConstraints.status).toBe(400);

        const dupTask = await fetch(`${base}/admin/api/v1/continuity/tasks`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ task_id: taskA.task.task_id, title: 'Duplicate id' }),
        });
        expect(dupTask.status).toBe(409);

        // Malformed CAS / boolean / TTL types must return 400 INVALID_REQUEST (p2 specialist#4 / targeted#4)
        const badSeq = await fetch(`${base}/admin/api/v1/continuity/task_correct`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ task_id: taskA.task.task_id, summary: 'Bad seq type', expected_correction_seq: '0' }),
        });
        expect(badSeq.status).toBe(400);
        const badSignedMail = await fetch(`${base}/admin/api/v1/continuity/action_approve`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ task_id: taskA.task.task_id, intent_id: 'int_none', approved_by: ownerId, signed_mail_v1: 'true' }),
        });
        expect(badSignedMail.status).toBe(400);
        const badCompleteSeq = await fetch(`${base}/admin/api/v1/continuity/task_complete`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ task_id: taskA.task.task_id, expected_correction_seq: '0' }),
        });
        expect(badCompleteSeq.status).toBe(400);
      } finally {
        server.close();
      }
    });

    test('p2 Cut C1 reclaim fencing, stale confirm, caller access isolation, dynamic Hermes/OpenClaw Turn-1, read-only snapshot, and multi-rule policy', async () => {
      const { ownerId, sourceId } = nextIds();
      const t0 = new Date('2026-12-20T06:00:00.000Z');
      let nowMs = t0.getTime();
      const clock = { now: () => new Date(nowMs) };

      // 1. Cut C1 reclaim after advanceTaskLease updates lease & fences Harness C + stale Harness A confirm (specialist#1, red-team#4)
      const ownerCtx: ContinuityCallerContext = { remote: false, ownerId, sourceId };
      const created = await createTask(engine, ownerCtx, {
        source_id: sourceId,
        title: 'Cut C1 reclaim fencing',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      }, clock);
      const prop = await proposeAction(engine, { remote: true, ownerId, sourceId, allowedSources: [sourceId] }, {
        task_id: created.task.task_id,
        op_id: `op_reclaim_${ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops@acme-example.com'],
        payload: { body: 'Update' },
      }, clock);
      await approveAction(engine, ownerCtx, {
        task_id: created.task.task_id,
        intent_id: prop.intent.intent_id,
        approved_by: ownerId,
        ttl_ms: 600_000,
      }, clock);
      const reclaimIdem = ['idem', 'reclaim', '1'].join('-');
      const claimA = await claimActionExecute(engine, ownerCtx, {
        task_id: created.task.task_id,
        intent_id: prop.intent.intent_id,
        harness_id: 'openclaw',
        provider_idempotency_key: reclaimIdem,
        claim_ttl_ms: 5_000,
      }, clock);
      expect(claimA.intent.claim_attempt).toBe(1);

      // Advance past Harness A claim lease, bump task lease epoch, reclaim on Harness B
      nowMs += 10_000;
      const bumped = await advanceTaskLease(engine, ownerCtx, {
        task_id: created.task.task_id,
        expected_lease_epoch: 1,
        active_harness: 'codex',
      }, clock);
      expect(bumped.task.lease_epoch).toBe(2);

      const claimB = await claimActionExecute(engine, ownerCtx, {
        task_id: created.task.task_id,
        intent_id: prop.intent.intent_id,
        harness_id: 'codex',
        expected_lease_epoch: 2,
        provider_idempotency_key: reclaimIdem,
        claim_ttl_ms: 30_000,
      }, clock);
      expect(claimB.idempotent_reclaim).toBe(true);
      expect(claimB.intent.claim_attempt).toBe(2);
      expect(claimB.intent.claimed_by_harness).toBe('codex');
      expect(claimB.claim_token).not.toBe(claimA.claim_token);

      // Harness C cannot reclaim concurrently while Harness B's fresh lease is active
      await expectContinuityError(
        () => claimActionExecute(engine, ownerCtx, {
          task_id: created.task.task_id,
          intent_id: prop.intent.intent_id,
          harness_id: 'claude-code',
          expected_lease_epoch: 2,
          provider_idempotency_key: reclaimIdem,
        }, clock),
        { code: 'DUPLICATE_SEND_BLOCKED', status: 409, invariant: 'NC-4' },
      );

      // Stale Harness A confirmation with claimA.claim_token is fenced (409 LEASE_EPOCH_MISMATCH)
      await expectContinuityError(
        () => confirmAction(engine, ownerCtx, {
          task_id: created.task.task_id,
          intent_id: prop.intent.intent_id,
          outcome: 'failed',
          claim_token: claimA.claim_token,
        }, clock),
        { code: 'LEASE_EPOCH_MISMATCH', status: 409, invariant: null },
      );

      // Valid Harness B confirmation with claimB.claim_token succeeds
      const confB = await confirmAction(engine, ownerCtx, {
        task_id: created.task.task_id,
        intent_id: prop.intent.intent_id,
        outcome: 'confirmed',
        claim_token: claimB.claim_token,
        expected_claim_attempt: 2,
        expected_lease_epoch: 2,
        provider_receipt: { id: 'rcpt-reclaim-2' },
      }, clock);
      expect(confB.intent.state).toBe('confirmed');

      // 2. Caller access isolation: --stdio-member non-owner and guest audience cannot read/propose on owner task (targeted#1, red-team#2)
      const ownerTask = await createTask(engine, { remote: false, ownerId: 'owner', sourceId }, {
        source_id: sourceId,
        title: 'Owner private task',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      }, clock);
      const bobRead = await dispatchToolCall(
        engine,
        'task_context',
        { task_id: ownerTask.task.task_id, source_id: sourceId },
        { remote: true, transport: 'stdio', sourceId, stdioMember: 'bob-member' },
      );
      expect(bobRead.isError).toBeUndefined();
      expect(JSON.parse(bobRead.content[0]!.text)).toEqual(CONSTANT_SILENT_WIRE_ENVELOPE);
      const guestRead = await dispatchToolCall(
        engine,
        'task_context',
        { task_id: ownerTask.task.task_id, source_id: sourceId },
        { remote: true, transport: 'http', sourceId, onBehalfOf: { header: 'guest' }, auth: { sourceId, scopes: ['read'] } as never },
      );
      // Fails closed either at dispatch boundary (isError) or via constant silent wire envelope — never leaks task data
      expect(guestRead.content[0]!.text).not.toContain(ownerTask.task.task_id);
      if (!guestRead.isError) {
        expect(JSON.parse(guestRead.content[0]!.text)).toEqual(CONSTANT_SILENT_WIRE_ENVELOPE);
      }
      const guestPropose = await dispatchToolCall(
        engine,
        'action_propose',
        {
          task_id: ownerTask.task.task_id,
          op_id: `op_guest_${ownerId}`,
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['ops@acme-example.com'],
          payload: { body: 'Blocked' },
        },
        { remote: true, transport: 'http', sourceId, onBehalfOf: { header: 'guest' }, auth: { sourceId, scopes: ['read', 'write'] } as never },
      );
      expect(guestPropose.isError).toBe(true);

      // 3. Read-only Turn-1 snapshot dir does NOT fail committed claimActionExecute (red-team#3)
      const roBase = mkdtempSync(join(tmpdir(), 'gbrain-cont-ro-'));
      try {
        const roSyncer = createTurn1SnapshotSyncer(join(roBase, 'blocked-parent', 'sub'));
        // Create a regular file at blocked-parent so mkdirSync throws ENOTDIR/EEXIST
        writeFileSync(join(roBase, 'blocked-parent'), 'not-a-dir');
        const roCtx: ContinuityCallerContext = { remote: false, ownerId, sourceId, onTurn1Envelope: roSyncer };
        const roTask = await createTask(engine, roCtx, {
          source_id: sourceId,
          title: 'RO snapshot resilience',
          constraints: { allowed_audiences: ['ops@acme-example.com'] },
        }, clock);
        expect(roTask.task.status).toBe('active');
      } finally {
        rmSync(roBase, { recursive: true, force: true });
      }

      // 4. Dynamic Hermes Turn-1 hook & generated OpenClaw plugin reflect live createTask -> task_correct -> task_complete (red-team#5, specialist#2, specialist#3)
      const dynHomeRoot = mkdtempSync(join(tmpdir(), 'gbrain-cont-dyn-'));
      try {
        const gbrainDotDir = join(dynHomeRoot, '.gbrain');
        await withEnv({ GBRAIN_HOME: dynHomeRoot }, () => withHermes(engine, dynHomeRoot, async (hermesTurn) => {
          const syncer = createTurn1SnapshotSyncer(); // must resolve to <GBRAIN_HOME>/.gbrain via configDir()
          const dynCtx: ContinuityCallerContext = { remote: false, ownerId, sourceId, onTurn1Envelope: syncer };
          // The Hermes command is installed ONCE, before the task exists
          expect(await hermesTurn()).not.toContain('[gbrain continuity:v1');

          const dynTask = await createTask(engine, dynCtx, {
            source_id: sourceId,
            title: 'Dynamic Hermes/OpenClaw task',
            summary: 'Initial summary',
            constraints: { required_facts: ['$2.4M'] },
            requires_confirmed_send: false,
          }, clock);
          expect(existsSync(join(gbrainDotDir, 'integrations', 'continuity', 'turn1-envelope.json'))).toBe(true);
          const activeOut = await hermesTurn();
          expect(activeOut).toContain(dynTask.task.task_id);
          expect(activeOut).toContain('$2.4M');

          // Verify generated OpenClaw turn-rule plugin NEVER leaks private owner Turn-1 into unscoped group/channel sessions
          // (OpenClaw Turn-1 continuity runs strictly through the scope-gated openclaw-context-engine path)
          const pluginFiles = openclawTurnPluginFiles({ kind: 'mcp', server: 'gbrain' });
          const pluginFile = join(dynHomeRoot, 'oc-turn-plugin.mjs');
          writeFileSync(pluginFile, pluginFiles['index.js']!);
          const mod = await import(`file://${pluginFile}?v=${Date.now()}`);
          let handler: ((e: unknown, ctx: unknown) => { prependContext: string }) | null = null;
          mod.default.register({ on: (_ev: string, fn: (e: unknown, ctx: unknown) => { prependContext: string }) => { handler = fn; } });
          expect(handler!({}, {}).prependContext).not.toContain(dynTask.task.task_id);

          // Complete task -> dynamic Hermes hook stops injecting immediately
          await completeTask(engine, dynCtx, { task_id: dynTask.task.task_id }, clock);
          expect(await hermesTurn()).not.toContain(dynTask.task.task_id);
        }));
      } finally {
        rmSync(dynHomeRoot, { recursive: true, force: true });
      }

      // 5. 2+ unrelated standing rules in same source do NOT brick createTask/proposeAction (red-team#1)
      await engine.executeRaw(
        `INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING`,
        [sourceId],
      );
      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Keep status emails concise',
        disposition: 'standing_rule',
        scope: { level: 'global' },
        provenance: 'test:p2-rule-1',
      });
      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Use ISO dates in reports',
        disposition: 'standing_rule',
        scope: { level: 'global' },
        provenance: 'test:p2-rule-2',
      });
      const multiRuleTask = await createTask(engine, ownerCtx, {
        source_id: sourceId,
        title: 'Works with 2+ standing rules',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      }, clock);
      expect(multiRuleTask.task.status).toBe('active');

      // 6. Surface & opt-in pack membership: task_context and action_propose live in the action-policy pack (preserving the 35-tool starter / 25-tool core Cat 40 budgets)
      expect(CORE_OPS.has('task_context')).toBe(false);
      expect(STARTER_OPS.has('task_context')).toBe(false);

      // 7. Expired approved intent is swept in proposeAction and completeTask so effect_slot is never wedged (p3 specialist#4)
      const expTask = await createTask(engine, ownerCtx, {
        source_id: sourceId,
        title: 'Expired approval sweep',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
        requires_confirmed_send: false,
      }, clock);
      const expProp1 = await proposeAction(engine, { remote: true, ownerId, sourceId, allowedSources: [sourceId] }, {
        task_id: expTask.task.task_id,
        op_id: `op_exp1_${ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops@acme-example.com'],
        payload: { body: 'First draft' },
      }, clock);
      await approveAction(engine, ownerCtx, {
        task_id: expTask.task.task_id,
        intent_id: expProp1.intent.intent_id,
        approved_by: ownerId,
        ttl_ms: 5_000,
      }, clock);
      nowMs += 10_000;
      const expProp2 = await proposeAction(engine, { remote: true, ownerId, sourceId, allowedSources: [sourceId] }, {
        task_id: expTask.task.task_id,
        op_id: `op_exp2_${ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops@acme-example.com'],
        payload: { body: 'Replacement draft after expiry' },
      }, clock);
      expect(expProp2.intent.state).toBe('proposed');
      const expDone = await completeTask(engine, ownerCtx, { task_id: expTask.task.task_id }, clock);
      expect(expDone.task.status).toBe('completed');

      // 8. Restricted brain unbound remote HTTP token fails closed (cannot impersonate owner) (p3 specialist#1 / targeted#1 / outside-voice#1)
      await engine.setConfig('access.restrictions_present', '1');
      try {
        const unboundRead = await dispatchToolCall(
          engine,
          'task_context',
          { task_id: ownerTask.task.task_id, source_id: sourceId },
          { remote: true, transport: 'http', sourceId, auth: { sourceId, scopes: ['read', 'write'], principal: { kind: 'legacy_token', id: 'tok_unbound_p3' } } as never },
        );
        expect(unboundRead.content[0]!.text).not.toContain(ownerTask.task.task_id);
        const unboundProp = await dispatchToolCall(
          engine,
          'action_propose',
          {
            task_id: ownerTask.task.task_id,
            op_id: `op_unbound_${ownerId}`,
            channel: 'email',
            intent_kind: 'send_email',
            audience: ['ops@acme-example.com'],
            payload: { body: 'Unauthorized' },
          },
          { remote: true, transport: 'http', sourceId, auth: { sourceId, scopes: ['read', 'write'], principal: { kind: 'legacy_token', id: 'tok_unbound_p3' } } as never },
        );
        expect(unboundProp.isError).toBe(true);
      } finally {
        await engine.setConfig('access.restrictions_present', '0');
      }

      // 9. Continuity worker tools belong to the opt-in action-policy pack (starter budget stays at 35)
      const { packForOp, TOOL_PACKS } = await import('../../../src/mcp/packs.ts');
      expect(packForOp('task_context')).toBe('action-policy');
      expect(packForOp('action_propose')).toBe('action-policy');
      expect(TOOL_PACKS['action-policy'].ops.has('task_context')).toBe(true);
      expect(TOOL_PACKS['action-policy'].ops.has('action_propose')).toBe(true);

      // 10. p4 regressions: normalized dot/hyphen action_class deny rule, OperationError.message redaction,
      //     strict Hermes continuity command inspection, malformed source_id 400, and dual-proposed approveAction NC-6.
      const p4Source = `src-p4-${crypto.randomUUID().slice(0, 8)}`;
      await seedSource(p4Source);
      const p4OwnerCtx = { remote: false, ownerId, sourceId: p4Source };
      const p4WorkerCtx = { remote: true, ownerId, sourceId: p4Source, allowedSources: [p4Source] };
      await saveScopedCorrection(engine, {
        source_id: p4Source,
        claim: 'Block email.send_email permanently for this test source',
        disposition: 'deny',
        owner_confirmed: true,
        scope: { level: 'global', action_class: 'email.send_email', audience_scope: 'owner_direct' },
        provenance: 'test:p4_norm',
      });
      const normTask = await createTask(engine, p4OwnerCtx, {
        source_id: p4Source,
        title: 'Normalized action_class deny test',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      }, clock);
      await expectContinuityError(
        () => proposeAction(engine, p4WorkerCtx, {
          task_id: normTask.task.task_id,
          op_id: `op_norm_${ownerId}`,
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['ops@acme-example.com'],
          payload: { body: 'Blocked by normalized email.send_email rule' },
        }, clock),
        { code: 'WRONG_AUDIENCE_BLOCKED', status: 403, invariant: 'NC-2' },
      );

      // OperationError.message redacts credential shapes in required_facts on action_propose
      const syntheticCred = ['ghp', '_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('');
      const credTask = await createTask(engine, ownerCtx, {
        source_id: sourceId,
        title: 'Redaction check task',
        constraints: { allowed_audiences: ['ops@acme-example.com'], required_facts: [syntheticCred] },
      }, clock);
      const credRes = await dispatchToolCall(
        engine,
        'action_propose',
        {
          task_id: credTask.task.task_id,
          op_id: `op_cred_${ownerId}`,
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['ops@acme-example.com'],
          payload: { body: 'Missing required fact' },
        },
        { remote: true, transport: 'stdio', sourceId },
      );
      expect(credRes.isError).toBe(true);
      expect(credRes.content[0]!.text).not.toContain(syntheticCred);

      // inspectHermesTurnHook accepts exactly the command gbrain writes and rejects a forged one
      const { inspectHermesTurnHook } = await import('../../../src/core/setup/hermes-turn-hook.ts');
      const hermesTmp = mkdtempSync(join(tmpdir(), 'gbrain-hermes-p4-'));
      try {
        const access = HERMES_ACCESS;
        const realCmd = hermesTaskHookCommand(access, { gbrainHome: hermesTmp, launcher: hookLauncherPath(hermesTmp), gbrainBin: '/usr/local/bin/gbrain', configYaml: join(hermesTmp, 'config.yaml'), server: 'gbrain' });
        writeFileSync(join(hermesTmp, 'config.yaml'), `hooks:\n  pre_llm_call:\n    - command: ${JSON.stringify(realCmd)}\n`);
        expect(inspectHermesTurnHook(hermesTmp).state).toBe('unapproved');
        expect(inspectHermesTurnHook(hermesTmp, access).state).toBe('unapproved');
        const forgedCmd = realCmd.replace('i=$(cat);', 'id; i=$(cat);');
        expect(forgedCmd).not.toBe(realCmd);
        writeFileSync(join(hermesTmp, 'config.yaml'), `hooks:\n  pre_llm_call:\n    - command: ${JSON.stringify(forgedCmd)}\n`);
        expect(inspectHermesTurnHook(hermesTmp).state).toBe('absent');
        expect(inspectHermesTurnHook(hermesTmp, access).state).toBe('absent');
      } finally {
        rmSync(hermesTmp, { recursive: true, force: true });
      }

      // Malformed source_id maps to ContinuityError INVALID_REQUEST (400), not 500
      await expectContinuityError(
        () => createTask(engine, ownerCtx, { source_id: '../bad source!', title: 'Bad source' }, clock),
        { code: 'INVALID_REQUEST', status: 400, invariant: null },
      );

      // Two proposed intents on same effect_slot: approving second hits partial unique index -> 409 EFFECT_SLOT_OCCUPIED
      const slotTask = await createTask(engine, ownerCtx, {
        source_id: sourceId,
        title: 'Dual proposed slot test',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      }, clock);
      const slotP1 = await proposeAction(engine, { remote: true, ownerId, sourceId, allowedSources: [sourceId] }, {
        task_id: slotTask.task.task_id,
        op_id: `op_slot_a_${ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops@acme-example.com'],
        payload: { body: 'First' },
      }, clock);
      const slotP2 = await proposeAction(engine, { remote: true, ownerId, sourceId, allowedSources: [sourceId] }, {
        task_id: slotTask.task.task_id,
        op_id: `op_slot_b_${ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops@acme-example.com'],
        payload: { body: 'Second' },
      }, clock);
      await approveAction(engine, ownerCtx, { task_id: slotTask.task.task_id, intent_id: slotP1.intent.intent_id, approved_by: ownerId }, clock);
      await expectContinuityError(
        () => approveAction(engine, ownerCtx, { task_id: slotTask.task.task_id, intent_id: slotP2.intent.intent_id, approved_by: ownerId }, clock),
        { code: 'EFFECT_SLOT_OCCUPIED', status: 409, invariant: 'NC-6' },
      );
    });

    test('enforces Turn-1 snapshot source isolation across hook, Hermes, and OpenClaw readers', async () => {
      const ownerId = `owner_src_iso_${kind}_${Date.now()}`;
      await seedSource('team-b');
      const tmpHome = mkdtempSync(join(tmpdir(), 'gbrain-cont-src-iso-'));
      const tmpWs = mkdtempSync(join(tmpdir(), 'gbrain-cont-src-ws-'));
      const gbrainHome = join(tmpHome, '.gbrain');

      try {
        const created = await createTask(engine, {
          remote: false,
          ownerId,
          sourceId: 'team-b',
          onTurn1Envelope: createTurn1SnapshotSyncer(gbrainHome),
        }, {
          source_id: 'team-b',
          title: 'Team-B confidential launch',
          constraints: { allowed_audiences: ['team-b@acme-example.com'] },
        });
        const taskId = created.task.task_id;
        await withHermes(engine, tmpHome, async (turn) => {
          expect(await turn({ GBRAIN_SOURCE: 'team-a' })).not.toContain(taskId);
          expect(await turn({ GBRAIN_SOURCE: 'team-b' })).toContain(taskId);
        });

        await withEnv({ GBRAIN_HOME: tmpHome, GBRAIN_SOURCE: 'team-a' }, async () => {
          const { io: ccIo, output: ccOut } = makeHookIo('claude-code', tmpWs);
          await runHook(['session-start'], ccIo);
          expect(ccOut()).not.toContain(taskId);
          expect(ccOut()).not.toContain('team-b@acme-example.com');

          const hermesPayload = renderHermesTurn1ContinuityPayload({ kind: 'mcp', server: 'gbrain' }, gbrainHome, { sourceId: 'team-a' });
          expect(hermesPayload.continuityBytes).toBe(0);
          expect(hermesPayload.context).not.toContain(taskId);

          const ocEngineA = createGBrainContextEngine({ workspaceDir: tmpWs, gbrainHome, sourceId: 'team-a' });
          const assembledOther = await ocEngineA.assemble({
            sessionId: `oc-iso-a-${kind}`,
            messages: [{ role: 'user', content: 'Continue' }],
            tokenBudget: 8000,
          });
          expect(assembledOther.systemPromptAddition ?? '').not.toContain(taskId);
        });

        await withEnv({ GBRAIN_HOME: tmpHome, GBRAIN_SOURCE: 'team-b' }, async () => {
          const { io: ccIoB, output: ccOutB } = makeHookIo('claude-code', tmpWs);
          await runHook(['session-start'], ccIoB);
          expect(ccOutB()).toContain(taskId);

          const ocEngineB = createGBrainContextEngine({ workspaceDir: tmpWs, gbrainHome, sourceId: 'team-b' });
          const assembledSame = await ocEngineB.assemble({
            sessionId: `oc-iso-b-${kind}`,
            messages: [{ role: 'user', content: 'Continue' }],
            tokenBudget: 8000,
          });
          expect(assembledSame.systemPromptAddition ?? '').toContain(taskId);
        });

        // Dotfile-pinned OpenClaw workspace (.gbrain-source) with GBRAIN_SOURCE unset
        await withEnv({ GBRAIN_HOME: tmpHome, GBRAIN_SOURCE: undefined }, async () => {
          writeFileSync(join(tmpWs, '.gbrain-source'), 'team-a\n', { mode: 0o600 });
          const ocDotfileA = createGBrainContextEngine({ workspaceDir: tmpWs, gbrainHome });
          const assembledDotA = await ocDotfileA.assemble({
            sessionId: `oc-dot-a-${kind}`,
            messages: [{ role: 'user', content: 'Continue' }],
            tokenBudget: 8000,
          });
          expect(assembledDotA.systemPromptAddition ?? '').not.toContain(taskId);

          writeFileSync(join(tmpWs, '.gbrain-source'), 'team-b\n', { mode: 0o600 });
          const ocDotfileB = createGBrainContextEngine({ workspaceDir: tmpWs, gbrainHome });
          const assembledDotB = await ocDotfileB.assemble({
            sessionId: `oc-dot-b-${kind}`,
            messages: [{ role: 'user', content: 'Continue' }],
            tokenBudget: 8000,
          });
          expect(assembledDotB.systemPromptAddition ?? '').toContain(taskId);
        });
      } finally {
        rmSync(tmpHome, { recursive: true, force: true });
        rmSync(tmpWs, { recursive: true, force: true });
      }
    });

    test('Hermes adds the active task only while the serve confirms that its own brain serves one person', async () => {
      const { ownerId, sourceId } = nextIds();
      await seedSource(sourceId);
      const home = mkTemp('gbrain-cont-one-person-');
      const created = await createTask(engine, { remote: false, ownerId, sourceId, onTurn1Envelope: createTurn1SnapshotSyncer(join(home, '.gbrain')) }, { source_id: sourceId, title: 'Task of the one person' });
      const taskId = created.task.task_id;
      const other = `bob-example-${kind}`;
      await withHermes(engine, home, async (turn) => {
        expect(await turn()).toContain(taskId);
        // A person in a chat that is not the owner's terminal, on this single-person brain.
        expect(await turn({}, { platform: 'telegram', sender_id: '1000002', kanban_task_id: '' })).not.toContain(taskId);
        // The hook stays as installed while the brain starts, and stops, serving more people.
        await engine.setConfig('access.serves', 'several');
        expect(await turn()).not.toContain(taskId);
        await engine.unsetConfig('access.serves');
        expect(await turn()).toContain(taskId);
        await addMember(engine, other);
        await engine.setConfig('access.serves', 'one');
        expect(await turn()).not.toContain(taskId);
        await engine.unsetConfig('access.serves');
        await engine.executeRaw('DELETE FROM access_members WHERE id = $1', [other]);
        await engine.setConfig('brain.audience', 'shared');
        expect(await turn()).not.toContain(taskId);
        await engine.unsetConfig('brain.audience');
        expect(await turn()).toContain(taskId);
      });
      // The snapshot names a task this brain does not hold.
      const snapshot = join(home, '.gbrain', 'integrations', 'continuity', 'turn1-envelope.json');
      writeFileSync(snapshot, readFileSync(snapshot, 'utf8').replaceAll(taskId, `${taskId}_elsewhere`));
      await withHermes(engine, home, async (turn) => { expect(await turn()).not.toContain(taskId); });
    });

    test('re-checks approval_expires_at against fresh post-lock clock in claimAction', async () => {
      const ownerId = `owner_postlock_${kind}_${Date.now()}`;
      const sourceId = `src-postlock-${kind}`;
      await seedSource(sourceId);
      const ownerCtx = { remote: false, ownerId, sourceId } as const;
      const baseMs = Date.parse('2026-12-20T12:00:00.000Z');
      const created = await createTask(engine, ownerCtx, {
        source_id: sourceId,
        title: 'Post-lock expiry test',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      }, { now: () => new Date(baseMs) });
      const proposed = await proposeAction(engine, { remote: true, ownerId, sourceId, allowedSources: [sourceId] }, {
        task_id: created.task.task_id,
        op_id: `op_postlock_${ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops@acme-example.com'],
        payload: { body: 'Time-sensitive action' },
      }, { now: () => new Date(baseMs) });
      await approveAction(engine, ownerCtx, {
        task_id: created.task.task_id,
        intent_id: proposed.intent.intent_id,
        approved_by: ownerId,
        ttl_ms: 60_000,
      }, { now: () => new Date(baseMs) });

      let reads = 0;
      const advancingClock = () => {
        reads += 1;
        return reads === 1 ? new Date(baseMs + 59_000) : new Date(baseMs + 61_000);
      };
      await expectContinuityError(
        () => claimActionExecute(engine, ownerCtx, {
          task_id: created.task.task_id,
          intent_id: proposed.intent.intent_id,
          harness_id: 'openclaw',
          expected_lease_epoch: created.task.lease_epoch,
        }, { now: advancingClock }),
        { code: 'APPROVAL_EXPIRED', status: 410, invariant: 'CF-7' },
      );
      expect(reads).toBeGreaterThanOrEqual(2);
    });

    test('hardening #1: operator_curated intentKind/channel deny rule still blocks when unrelated user_confirmed rule exists', async () => {
      const { ownerId, sourceId } = nextIds();
      await seedSource(sourceId);
      const ownerCtx: ContinuityCallerContext = { remote: false, ownerId, sourceId };
      const workerCtx: ContinuityCallerContext = { remote: true, ownerId, sourceId, allowedSources: [sourceId] };

      // Unrelated rank-60 owner_confirmed standing rule in same source
      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Confirm calendar buffers before scheduling',
        disposition: 'apply_preference',
        owner_confirmed: true,
        scope: { level: 'global', action_class: 'calendar', audience_scope: 'owner_direct' },
        provenance: 'test:unrelated-confirmed',
      });
      // Rank-50 operator_curated deny rule scoped to intentKind only
      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Deny send_email actions',
        disposition: 'deny',
        owner_confirmed: false,
        scope: { level: 'global', action_class: 'send_email', audience_scope: 'owner_direct' },
        provenance: 'test:intent-kind-deny',
      });

      const created = await createTask(engine, ownerCtx, {
        source_id: sourceId,
        title: 'IntentKind deny scoping test',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });

      await expectContinuityError(
        () => proposeAction(engine, workerCtx, {
          task_id: created.task.task_id,
          op_id: `op_kind_deny_${ownerId}`,
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['ops@acme-example.com'],
          payload: { body: 'Blocked by intentKind deny rule' },
        }),
        { code: 'WRONG_AUDIENCE_BLOCKED', status: 403, invariant: 'NC-2' },
      );

      // Rank-50 operator_curated deny rule scoped to channel only
      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Deny slack channel posts',
        disposition: 'deny',
        owner_confirmed: false,
        scope: { level: 'global', action_class: 'slack', audience_scope: 'owner_direct' },
        provenance: 'test:channel-deny',
      });

      await expectContinuityError(
        () => proposeAction(engine, workerCtx, {
          task_id: created.task.task_id,
          op_id: `op_chan_deny_${ownerId}`,
          channel: 'slack',
          intent_kind: 'post_message',
          audience: ['ops@acme-example.com'],
          payload: { body: 'Blocked by channel deny rule' },
        }),
        { code: 'WRONG_AUDIENCE_BLOCKED', status: 403, invariant: 'NC-2' },
      );
    });

    test('hardening #2: STALE_RULE_DIGEST at claim auto-invalidates never-dispatched approved intent so effect_slot does not wedge', async () => {
      const { ownerId, sourceId } = nextIds();
      await seedSource(sourceId);
      const ownerCtx: ContinuityCallerContext = { remote: false, ownerId, sourceId };
      const workerCtx: ContinuityCallerContext = { remote: true, ownerId, sourceId, allowedSources: [sourceId] };

      const created = await createTask(engine, ownerCtx, {
        source_id: sourceId,
        title: 'Stale digest auto-invalidate test',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      const proposed = await proposeAction(engine, workerCtx, {
        task_id: created.task.task_id,
        op_id: `op_stale_inv_1_${ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops@acme-example.com'],
        payload: { body: 'Before rule digest change' },
      });
      await approveAction(engine, ownerCtx, {
        task_id: created.task.task_id,
        intent_id: proposed.intent.intent_id,
        approved_by: ownerId,
        ttl_ms: 10 * 60_000,
      });

      // Mutate standing rule digest in same source between approve and claim
      await saveScopedCorrection(engine, {
        source_id: sourceId,
        claim: 'Always include executive summary',
        disposition: 'apply_preference',
        owner_confirmed: true,
        scope: { level: 'global', action_class: 'email', audience_scope: 'owner_direct' },
        provenance: 'test:digest-bump',
      });

      await expectContinuityError(
        () => claimActionExecute(engine, ownerCtx, {
          task_id: created.task.task_id,
          intent_id: proposed.intent.intent_id,
          harness_id: 'openclaw',
          expected_lease_epoch: created.task.lease_epoch,
        }),
        { code: 'STALE_RULE_DIGEST', status: 409, invariant: 'NC-3' },
      );

      // The never-dispatched approved intent must now be invalidated, releasing effect_slot immediately
      const ctxAfter = await getTaskContext(engine, ownerCtx, { task_id: created.task.task_id });
      expect(ctxAfter.authorized).toBe(true);
      if (ctxAfter.authorized) {
        const oldIntent = ctxAfter.intents.find((i) => i.intent_id === proposed.intent.intent_id);
        expect(oldIntent?.state).toBe('invalidated');
        expect(oldIntent?.failure_code).toBe('STALE_RULE_DIGEST');
      }

      // Following STALE_RULE_DIGEST fix: re-proposing on the SAME effect_slot must succeed immediately
      const reproposed = await proposeAction(engine, workerCtx, {
        task_id: created.task.task_id,
        op_id: `op_stale_inv_2_${ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops@acme-example.com'],
        payload: { body: 'Executive summary: updated draft' },
      });
      expect(reproposed.intent.state).toBe('proposed');
      const reapproved = await approveAction(engine, ownerCtx, {
        task_id: created.task.task_id,
        intent_id: reproposed.intent.intent_id,
        approved_by: ownerId,
      });
      expect(reapproved.intent.state).toBe('approved');
    });

    test('hardening #3: HTTP admin default owner_id resolves access.owner_member so owner MCP harness reads and proposes default tasks', async () => {
      const { sourceId, taskId } = nextIds();
      await seedSource(sourceId);
      const prevOwnerMember = await engine.getConfig('access.owner_member');
      const ownerMember = `alice-owner-${kind}`;
      const otherMember = `bob-member-${kind}`;
      const gbrainHome = mkTemp('gbrain-http-owner-mem-');
      let server: ReturnType<express.Express['listen']> | null = null;

      try {
        await addMember(engine, ownerMember);
        await addMember(engine, otherMember);
        await setOwner(engine, ownerMember);
        __resetPrivateVisibilityCacheForTests();

        const app = express();
        app.use(cookieParser());
        const validSession = 'sess-admin-owner-mem-1';
        const requireAdmin: RequestHandler = (req, res, next) => {
          if ((req.cookies as Record<string, string> | undefined)?.gbrain_admin === validSession) {
            next();
            return;
          }
          res.status(401).type(PROBLEM_CONTENT_TYPE).send(JSON.stringify(buildProblemDetails({
            code: 'ADMIN_AUTH_REQUIRED',
            detail: 'Owner admin session required.',
          })));
        };
        server = app.listen(0, '127.0.0.1');
        const port = (server.address() as AddressInfo).port;
        const baseUrl = `http://127.0.0.1:${port}`;
        const issuerUrl = new URL(baseUrl);
        mountAdminConnections(app, { engine, issuerUrl, requireAdmin, usageGbrainHome: gbrainHome });
        mountAdminContinuity(app, { engine, issuerUrl, requireAdmin, usageGbrainHome: gbrainHome });
        const cookieHeader = `gbrain_admin=${validSession}`;
        const capRes = await fetch(`${baseUrl}/admin/api/v1/capabilities`, { headers: { Cookie: cookieHeader } });
        const csrfToken: string = (await capRes.json()).csrf_token;
        const adminHeaders = { Cookie: cookieHeader, 'Content-Type': 'application/json', 'X-GBrain-CSRF': csrfToken };

        // Create task via HTTP admin WITHOUT specifying owner_id
        const createRes = await fetch(`${baseUrl}/admin/api/v1/continuity/tasks`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            task_id: taskId,
            source_id: sourceId,
            title: 'Owner member default task',
            constraints: { allowed_audiences: ['ops@acme-example.com'] },
          }),
        });
        expect(createRes.status).toBe(201);
        const createdJson = await createRes.json();
        expect(createdJson.task.owner_id).toBe(ownerMember);

        // GET without owner_id also resolves ownerMember
        const getRes = await fetch(`${baseUrl}/admin/api/v1/continuity/tasks/${encodeURIComponent(taskId)}?source_id=${encodeURIComponent(sourceId)}`, {
          headers: { Cookie: cookieHeader },
        });
        expect(getRes.status).toBe(200);
        const getJson = await getRes.json();
        expect(getJson.task.task_id).toBe(taskId);

        // Owner's remote member-bound MCP harness reads task_context and submits action_propose
        const ownerMcpCtx = await dispatchToolCall(engine, 'task_context', { task_id: taskId, source_id: sourceId }, {
          remote: true,
          transport: 'http',
          sourceId,
          auth: { token: '', clientId: 'owner-harness', scopes: ['read', 'write'], sourceId, allowedSources: [sourceId], member: { id: ownerMember, groups: [] } },
        });
        expect(ownerMcpCtx.isError).not.toBe(true);
        const ownerCtxJson = JSON.parse(ownerMcpCtx.content[0]!.text);
        expect(ownerCtxJson.task_id).toBe(taskId);

        const ownerPropose = await dispatchToolCall(engine, 'action_propose', {
          task_id: taskId,
          op_id: `op_owner_mem_${taskId}`,
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['ops@acme-example.com'],
          payload: { body: 'Owner harness draft' },
        }, {
          remote: true,
          transport: 'http',
          sourceId,
          auth: { token: '', clientId: 'owner-harness', scopes: ['read', 'write'], sourceId, allowedSources: [sourceId], member: { id: ownerMember, groups: [] } },
        });
        expect(ownerPropose.isError).not.toBe(true);

        // Local (remote: false) dispatch without explicit owner_id also resolves ownerMember
        const localCtx = await dispatchToolCall(engine, 'task_context', { task_id: taskId, source_id: sourceId }, {
          remote: false,
          sourceId,
        });
        expect(localCtx.isError).not.toBe(true);
        expect(JSON.parse(localCtx.content[0]!.text).task_id).toBe(taskId);

        // Non-owner member remains isolated (silent wire envelope)
        const otherMcpCtx = await dispatchToolCall(engine, 'task_context', { task_id: taskId, source_id: sourceId }, {
          remote: true,
          transport: 'http',
          sourceId,
          auth: { token: '', clientId: 'other-harness', scopes: ['read'], sourceId, allowedSources: [sourceId], member: { id: otherMember, groups: [] } },
        });
        expect(otherMcpCtx.isError).not.toBe(true);
        expect(JSON.parse(otherMcpCtx.content[0]!.text)).toEqual(CONSTANT_SILENT_WIRE_ENVELOPE);
      } finally {
        server?.close();
        if (prevOwnerMember !== null) {
          await engine.setConfig('access.owner_member', prevOwnerMember);
        } else {
          await engine.executeRaw("DELETE FROM config WHERE key = 'access.owner_member'");
        }
        await engine.executeRaw("DELETE FROM access_members WHERE id = ANY($1::text[])", [[ownerMember, otherMember]]);
        __resetPrivateVisibilityCacheForTests();
        rmSync(gbrainHome, { recursive: true, force: true });
      }
    });

    test('hardening #4: confirmAction enforces expected_lease_epoch, expected_claim_attempt, and rejects stale claim_token on uncertain_reconciling', async () => {
      const { ownerId, sourceId } = nextIds();
      await seedSource(sourceId);
      const ownerCtx: ContinuityCallerContext = { remote: false, ownerId, sourceId };
      const workerCtx: ContinuityCallerContext = { remote: true, ownerId, sourceId, allowedSources: [sourceId] };

      const created = await createTask(engine, ownerCtx, {
        source_id: sourceId,
        title: 'Uncertain reconciling CAS test',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      const proposed = await proposeAction(engine, workerCtx, {
        task_id: created.task.task_id,
        op_id: `op_ur_cas_${ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops@acme-example.com'],
        payload: { body: 'Reconcile guarded send' },
      });
      await approveAction(engine, ownerCtx, {
        task_id: created.task.task_id,
        intent_id: proposed.intent.intent_id,
        approved_by: ownerId,
      });
      const claimed = await claimActionExecute(engine, ownerCtx, {
        task_id: created.task.task_id,
        intent_id: proposed.intent.intent_id,
        harness_id: 'openclaw',
        expected_lease_epoch: created.task.lease_epoch,
      });

      // Move to uncertain_reconciling and advance lease_epoch from 1 -> 2
      await confirmAction(engine, ownerCtx, {
        task_id: created.task.task_id,
        intent_id: proposed.intent.intent_id,
        outcome: 'uncertain_reconciling',
        expected_lease_epoch: created.task.lease_epoch,
        claim_token: claimed.claim_token,
      });
      const leased = await advanceTaskLease(engine, ownerCtx, {
        task_id: created.task.task_id,
        expected_lease_epoch: created.task.lease_epoch,
        active_harness: 'claude-code',
      });
      expect(leased.task.lease_epoch).toBe(2);

      // Stale Harness A returning from timeout with old lease_epoch=1 must be rejected
      await expectContinuityError(
        () => confirmAction(engine, ownerCtx, {
          task_id: created.task.task_id,
          intent_id: proposed.intent.intent_id,
          outcome: 'failed',
          expected_lease_epoch: 1,
        }),
        { code: 'LEASE_EPOCH_MISMATCH', status: 409, invariant: null },
      );

      // Stale Harness A passing its old claiming claim_token must be rejected even without expected_lease_epoch
      await expectContinuityError(
        () => confirmAction(engine, ownerCtx, {
          task_id: created.task.task_id,
          intent_id: proposed.intent.intent_id,
          outcome: 'failed',
          claim_token: claimed.claim_token,
        }),
        { code: 'LEASE_EPOCH_MISMATCH', status: 409, invariant: null },
      );

      // Mismatched expected_claim_attempt must be rejected
      await expectContinuityError(
        () => confirmAction(engine, ownerCtx, {
          task_id: created.task.task_id,
          intent_id: proposed.intent.intent_id,
          outcome: 'failed',
          expected_claim_attempt: claimed.intent.claim_attempt + 1,
        }),
        { code: 'LEASE_EPOCH_MISMATCH', status: 409, invariant: null },
      );

      // Intent must STILL be uncertain_reconciling (effect_slot still held)
      const mid = await getTaskContext(engine, ownerCtx, { task_id: created.task.task_id });
      expect(mid.authorized).toBe(true);
      if (mid.authorized) {
        expect(mid.intents.find((i) => i.intent_id === proposed.intent.intent_id)?.state).toBe('uncertain_reconciling');
      }

      // Owner reconciliation with current lease_epoch=2 and no stale claim_token settles cleanly
      const settled = await confirmAction(engine, ownerCtx, {
        task_id: created.task.task_id,
        intent_id: proposed.intent.intent_id,
        outcome: 'confirmed',
        expected_lease_epoch: 2,
        expected_claim_attempt: claimed.intent.claim_attempt,
        reconciliation_probe: { probe: 'read_only_sent_folder', found: true },
      });
      expect(settled.intent.state).toBe('confirmed');
    });

    test('hardening #5: action_classes deny and allow exceptions override base rule disposition and WRONG_AUDIENCE_BLOCKED at claim auto-invalidates approved intent', async () => {
      // Case A: apply_preference base rule with deny exception on email.send_email must block
      const a = nextIds();
      await seedSource(a.sourceId);
      const aOwner: ContinuityCallerContext = { remote: false, ownerId: a.ownerId, sourceId: a.sourceId };
      const aWorker: ContinuityCallerContext = { remote: true, ownerId: a.ownerId, sourceId: a.sourceId, allowedSources: [a.sourceId] };
      await saveScopedCorrection(engine, {
        source_id: a.sourceId,
        claim: 'Default preference with email.send_email deny exception',
        disposition: 'apply_preference',
        owner_confirmed: true,
        scope: { level: 'global', audience_scope: 'owner_direct' },
        exceptions: [{ id: 'deny-email', action_classes: ['email.send_email'], disposition: 'deny' }],
        provenance: 'test:deny-exception',
      });
      const taskA = await createTask(engine, aOwner, {
        source_id: a.sourceId,
        title: 'Deny exception task',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      await expectContinuityError(
        () => proposeAction(engine, aWorker, {
          task_id: taskA.task.task_id,
          op_id: `op_deny_exc_${a.ownerId}`,
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['ops@acme-example.com'],
          payload: { body: 'Must be blocked by exception' },
        }),
        { code: 'WRONG_AUDIENCE_BLOCKED', status: 403, invariant: 'NC-2' },
      );

      // Case B: deny(*) base rule with allow exception on email.send_email must permit propose
      const b = nextIds();
      await seedSource(b.sourceId);
      const bOwner: ContinuityCallerContext = { remote: false, ownerId: b.ownerId, sourceId: b.sourceId };
      const bWorker: ContinuityCallerContext = { remote: true, ownerId: b.ownerId, sourceId: b.sourceId, allowedSources: [b.sourceId] };
      await saveScopedCorrection(engine, {
        source_id: b.sourceId,
        claim: 'Deny all actions except email.send_email',
        disposition: 'deny',
        owner_confirmed: true,
        scope: { level: 'global', action_class: '*', audience_scope: 'owner_direct' },
        exceptions: [{ id: 'allow-email', action_classes: ['email.send_email'], disposition: 'allow' }],
        provenance: 'test:allow-exception',
      });
      const taskB = await createTask(engine, bOwner, {
        source_id: b.sourceId,
        title: 'Allow exception task',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      const propB = await proposeAction(engine, bWorker, {
        task_id: taskB.task.task_id,
        op_id: `op_allow_exc_${b.ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops@acme-example.com'],
        payload: { body: 'Permitted by allow exception' },
      });
      expect(propB.intent.state).toBe('proposed');

      // Case C: WRONG_AUDIENCE_BLOCKED at claim (deny rule added after approve) auto-invalidates approved intent and releases effect_slot
      const c = nextIds();
      await seedSource(c.sourceId);
      const cOwner: ContinuityCallerContext = { remote: false, ownerId: c.ownerId, sourceId: c.sourceId };
      const cWorker: ContinuityCallerContext = { remote: true, ownerId: c.ownerId, sourceId: c.sourceId, allowedSources: [c.sourceId] };
      const taskC = await createTask(engine, cOwner, {
        source_id: c.sourceId,
        title: 'Policy block at claim invalidation task',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      const propC = await proposeAction(engine, cWorker, {
        task_id: taskC.task.task_id,
        op_id: `op_pol_blk_${c.ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops@acme-example.com'],
        payload: { body: 'Approved before deny rule' },
      });
      await approveAction(engine, cOwner, {
        task_id: taskC.task.task_id,
        intent_id: propC.intent.intent_id,
        approved_by: c.ownerId,
      });
      await saveScopedCorrection(engine, {
        source_id: c.sourceId,
        claim: 'Block send_email immediately',
        disposition: 'deny',
        owner_confirmed: true,
        scope: { level: 'global', action_class: 'send_email', audience_scope: 'owner_direct' },
        provenance: 'test:claim-deny',
      });
      await expectContinuityError(
        () => claimActionExecute(engine, cOwner, {
          task_id: taskC.task.task_id,
          intent_id: propC.intent.intent_id,
          harness_id: 'openclaw',
          expected_lease_epoch: taskC.task.lease_epoch,
        }),
        { code: 'WRONG_AUDIENCE_BLOCKED', status: 403, invariant: 'NC-2' },
      );
      const afterC = await getTaskContext(engine, cOwner, { task_id: taskC.task.task_id });
      expect(afterC.authorized).toBe(true);
      if (afterC.authorized) {
        const inv = afterC.intents.find((i) => i.intent_id === propC.intent.intent_id);
        expect(inv?.state).toBe('invalidated');
        expect(inv?.failure_code).toBe('WRONG_AUDIENCE_BLOCKED');
      }

      // Case D: rank-50 operator_curated deny({ action_class: 'email', signal_category: 'send_email' }) still blocks beside unrelated rank-60 rule
      const d = nextIds();
      await seedSource(d.sourceId);
      const dOwner: ContinuityCallerContext = { remote: false, ownerId: d.ownerId, sourceId: d.sourceId };
      const dWorker: ContinuityCallerContext = { remote: true, ownerId: d.ownerId, sourceId: d.sourceId, allowedSources: [d.sourceId] };
      await saveScopedCorrection(engine, {
        source_id: d.sourceId,
        claim: 'Unrelated rank-60 calendar preference',
        disposition: 'apply_preference',
        owner_confirmed: true,
        scope: { level: 'global', action_class: 'calendar', audience_scope: 'owner_direct' },
        provenance: 'test:cal-rank60',
      });
      await saveScopedCorrection(engine, {
        source_id: d.sourceId,
        claim: 'Deny email send_email signal',
        disposition: 'deny',
        owner_confirmed: false,
        scope: { level: 'global', action_class: 'email', signal_category: 'send_email', audience_scope: 'owner_direct' },
        provenance: 'test:signal-deny',
      });
      const taskD = await createTask(engine, dOwner, {
        source_id: d.sourceId,
        title: 'Channel+signal deny task',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      await expectContinuityError(
        () => proposeAction(engine, dWorker, {
          task_id: taskD.task.task_id,
          op_id: `op_sig_deny_${d.ownerId}`,
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['ops@acme-example.com'],
          payload: { body: 'Must be blocked by channel+signal deny' },
        }),
        { code: 'WRONG_AUDIENCE_BLOCKED', status: 403, invariant: 'NC-2' },
      );

      // Case E: deny(*) with allow exception on channel ('email') or intentKind ('send_email') permits propose
      for (const excTarget of ['email', 'send_email'] as const) {
        const e = nextIds();
        await seedSource(e.sourceId);
        const eOwner: ContinuityCallerContext = { remote: false, ownerId: e.ownerId, sourceId: e.sourceId };
        const eWorker: ContinuityCallerContext = { remote: true, ownerId: e.ownerId, sourceId: e.sourceId, allowedSources: [e.sourceId] };
        await saveScopedCorrection(engine, {
          source_id: e.sourceId,
          claim: `Deny all except ${excTarget}`,
          disposition: 'deny',
          owner_confirmed: true,
          scope: { level: 'global', action_class: '*', audience_scope: 'owner_direct' },
          exceptions: [{ id: `allow-${excTarget}`, action_classes: [excTarget], disposition: 'allow' }],
          provenance: `test:allow-${excTarget}`,
        });
        const taskE = await createTask(engine, eOwner, {
          source_id: e.sourceId,
          title: `Allow exception ${excTarget}`,
          constraints: { allowed_audiences: ['ops@acme-example.com'] },
        });
        const propE = await proposeAction(engine, eWorker, {
          task_id: taskE.task.task_id,
          op_id: `op_exc_${excTarget}_${e.ownerId}`,
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['ops@acme-example.com'],
          payload: { body: `Allowed via ${excTarget} exception` },
        });
        expect(propE.intent.state).toBe('proposed');
      }

      // Case F: rank-60 owner_confirmed allow on channel.intentKind overrides rank-50 operator_curated deny(*)
      const f = nextIds();
      await seedSource(f.sourceId);
      const fOwner: ContinuityCallerContext = { remote: false, ownerId: f.ownerId, sourceId: f.sourceId };
      const fWorker: ContinuityCallerContext = { remote: true, ownerId: f.ownerId, sourceId: f.sourceId, allowedSources: [f.sourceId] };
      await saveScopedCorrection(engine, {
        source_id: f.sourceId,
        claim: 'Operator curated broad deny',
        disposition: 'deny',
        owner_confirmed: false,
        scope: { level: 'global', action_class: '*', audience_scope: 'owner_direct' },
        provenance: 'test:rank50-deny',
      });
      await saveScopedCorrection(engine, {
        source_id: f.sourceId,
        claim: 'Owner confirmed allow for email.send_email',
        disposition: 'allow',
        owner_confirmed: true,
        scope: { level: 'global', action_class: 'email.send_email', audience_scope: 'owner_direct' },
        provenance: 'test:rank60-allow',
      });
      const taskF = await createTask(engine, fOwner, {
        source_id: f.sourceId,
        title: 'Rank-60 override task',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      const propF = await proposeAction(engine, fWorker, {
        task_id: taskF.task.task_id,
        op_id: `op_rank60_${f.ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops@acme-example.com'],
        payload: { body: 'Allowed by rank-60 owner override' },
      });
      expect(propF.intent.state).toBe('proposed');

      // Case G: confirmAction on proposed and approved rejects INVALID_INTENT_STATE (409) before lease checks
      await expectContinuityError(
        () => confirmAction(engine, fOwner, {
          task_id: taskF.task.task_id,
          intent_id: propF.intent.intent_id,
          outcome: 'confirmed',
          expected_lease_epoch: 999,
        }),
        { code: 'INVALID_INTENT_STATE', status: 409, invariant: null },
      );
      await approveAction(engine, fOwner, {
        task_id: taskF.task.task_id,
        intent_id: propF.intent.intent_id,
        approved_by: f.ownerId,
      });
      await expectContinuityError(
        () => confirmAction(engine, fOwner, {
          task_id: taskF.task.task_id,
          intent_id: propF.intent.intent_id,
          outcome: 'confirmed',
          expected_lease_epoch: 999,
        }),
        { code: 'INVALID_INTENT_STATE', status: 409, invariant: null },
      );

      // Case H: rank-60 apply_preference (global or channel) does NOT evict rank-50 deny on send_email or email.send_email
      const h = nextIds();
      await seedSource(h.sourceId);
      const hOwner: ContinuityCallerContext = { remote: false, ownerId: h.ownerId, sourceId: h.sourceId };
      const hWorker: ContinuityCallerContext = { remote: true, ownerId: h.ownerId, sourceId: h.sourceId, allowedSources: [h.sourceId] };
      await saveScopedCorrection(engine, {
        source_id: h.sourceId,
        claim: 'Keep emails concise',
        disposition: 'apply_preference',
        owner_confirmed: true,
        scope: { level: 'global', action_class: 'email', audience_scope: 'owner_direct' },
        provenance: 'test:rank60-pref',
      });
      await saveScopedCorrection(engine, {
        source_id: h.sourceId,
        claim: 'Deny email.send_email',
        disposition: 'deny',
        owner_confirmed: false,
        scope: { level: 'global', action_class: 'email.send_email', audience_scope: 'owner_direct' },
        provenance: 'test:rank50-email-deny',
      });
      const taskH = await createTask(engine, hOwner, {
        source_id: h.sourceId,
        title: 'Preference vs deny task',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      await expectContinuityError(
        () => proposeAction(engine, hWorker, {
          task_id: taskH.task.task_id,
          op_id: `op_pref_deny_${h.ownerId}`,
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['ops@acme-example.com'],
          payload: { body: 'Must stay blocked by rank-50 deny' },
        }),
        { code: 'WRONG_AUDIENCE_BLOCKED', status: 403, invariant: 'NC-2' },
      );

      // Case I: signal_category mismatch neither bypasses send_email deny nor falsely blocks other signals
      const i = nextIds();
      await seedSource(i.sourceId);
      const iOwner: ContinuityCallerContext = { remote: false, ownerId: i.ownerId, sourceId: i.sourceId };
      const iWorker: ContinuityCallerContext = { remote: true, ownerId: i.ownerId, sourceId: i.sourceId, allowedSources: [i.sourceId] };
      await saveScopedCorrection(engine, {
        source_id: i.sourceId,
        claim: 'Allow draft_reply only',
        disposition: 'allow',
        owner_confirmed: true,
        scope: { level: 'global', action_class: 'email', signal_category: 'draft_reply', audience_scope: 'owner_direct' },
        provenance: 'test:allow-draft-reply',
      });
      await saveScopedCorrection(engine, {
        source_id: i.sourceId,
        claim: 'Deny email send_email',
        disposition: 'deny',
        owner_confirmed: false,
        scope: { level: 'global', action_class: 'email', signal_category: 'send_email', audience_scope: 'owner_direct' },
        provenance: 'test:deny-send-email',
      });
      const taskI = await createTask(engine, iOwner, {
        source_id: i.sourceId,
        title: 'Signal mismatch isolation task',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      await expectContinuityError(
        () => proposeAction(engine, iWorker, {
          task_id: taskI.task.task_id,
          op_id: `op_sig_iso_${i.ownerId}`,
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['ops@acme-example.com'],
          payload: { body: 'Must be blocked despite draft_reply allow' },
        }),
        { code: 'WRONG_AUDIENCE_BLOCKED', status: 403, invariant: 'NC-2' },
      );

      // Case J: blocking intentKind exception is not shadowed by channel-level allow exception on the same rule
      const j = nextIds();
      await seedSource(j.sourceId);
      const jOwner: ContinuityCallerContext = { remote: false, ownerId: j.ownerId, sourceId: j.sourceId };
      const jWorker: ContinuityCallerContext = { remote: true, ownerId: j.ownerId, sourceId: j.sourceId, allowedSources: [j.sourceId] };
      await saveScopedCorrection(engine, {
        source_id: j.sourceId,
        claim: 'Allow email except send_email',
        disposition: 'deny',
        owner_confirmed: true,
        scope: { level: 'global', action_class: '*', audience_scope: 'owner_direct' },
        exceptions: [
          { id: 'allow-email', action_classes: ['email'], disposition: 'allow' },
          { id: 'deny-send', action_classes: ['send_email'], disposition: 'deny' },
        ],
        provenance: 'test:multi-exc',
      });
      const taskJ = await createTask(engine, jOwner, {
        source_id: j.sourceId,
        title: 'Multi-exception fail-closed task',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      await expectContinuityError(
        () => proposeAction(engine, jWorker, {
          task_id: taskJ.task.task_id,
          op_id: `op_mexc_${j.ownerId}`,
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['ops@acme-example.com'],
          payload: { body: 'Must be blocked by intentKind deny exception' },
        }),
        { code: 'WRONG_AUDIENCE_BLOCKED', status: 403, invariant: 'NC-2' },
      );

      // Case K: rank-60 apply_preference on wildcard (*) or channel never evicts rank-50 deny via rejected_lower_authority
      const k = nextIds();
      await seedSource(k.sourceId);
      const kOwner: ContinuityCallerContext = { remote: false, ownerId: k.ownerId, sourceId: k.sourceId };
      const kWorker: ContinuityCallerContext = { remote: true, ownerId: k.ownerId, sourceId: k.sourceId, allowedSources: [k.sourceId] };
      await saveScopedCorrection(engine, {
        source_id: k.sourceId,
        claim: 'Wildcard concise preference',
        disposition: 'apply_preference',
        owner_confirmed: true,
        scope: { level: 'global', action_class: '*', audience_scope: 'owner_direct' },
        provenance: 'test:wc-pref',
      });
      await saveScopedCorrection(engine, {
        source_id: k.sourceId,
        claim: 'Deny email.send_email',
        disposition: 'deny',
        owner_confirmed: false,
        scope: { level: 'global', action_class: 'email.send_email', audience_scope: 'owner_direct' },
        provenance: 'test:wc-vs-deny',
      });
      const taskK = await createTask(engine, kOwner, {
        source_id: k.sourceId,
        title: 'Wildcard preference vs deny task',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      await expectContinuityError(
        () => proposeAction(engine, kWorker, {
          task_id: taskK.task.task_id,
          op_id: `op_wc_deny_${k.ownerId}`,
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['ops@acme-example.com'],
          payload: { body: 'Must be blocked despite wildcard preference' },
        }),
        { code: 'WRONG_AUDIENCE_BLOCKED', status: 403, invariant: 'NC-2' },
      );

      // Case L: rank-50 allow(*) must NOT suppress rank-60 owner_confirmed deny discovered by preActionCheckAdapter
      const l = nextIds();
      await seedSource(l.sourceId);
      const lOwner: ContinuityCallerContext = { remote: false, ownerId: l.ownerId, sourceId: l.sourceId };
      const lWorker: ContinuityCallerContext = { remote: true, ownerId: l.ownerId, sourceId: l.sourceId, allowedSources: [l.sourceId] };
      await saveScopedCorrection(engine, {
        source_id: l.sourceId,
        claim: 'Operator allow all',
        disposition: 'allow',
        owner_confirmed: false,
        scope: { level: 'global', action_class: '*', audience_scope: 'owner_direct' },
        provenance: 'test:op-allow',
      });
      await saveScopedCorrection(engine, {
        source_id: l.sourceId,
        claim: 'Deny passing retry updates',
        disposition: 'deny',
        owner_confirmed: true,
        scope: { level: 'global', action_class: 'proactive_status_update', signal_category: 'passing_retry', audience_scope: 'owner_direct' },
        provenance: 'test:owner-deny-preaction',
      });
      const taskL = await createTask(engine, lOwner, {
        source_id: l.sourceId,
        title: 'Pre-action rank dominance task',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      await expectContinuityError(
        () => proposeAction(engine, lWorker, {
          task_id: taskL.task.task_id,
          op_id: `op_pre_rank_${l.ownerId}`,
          channel: 'proactive_status_update',
          intent_kind: 'routine_ci_pass',
          audience: ['ops@acme-example.com'],
          payload: { body: 'CI passed on retry' },
        }),
        { code: 'WRONG_AUDIENCE_BLOCKED', status: 403, invariant: 'NC-2' },
      );

      // Case M: applies_to_signals positive match blocks and mismatch permits
      const m = nextIds();
      await seedSource(m.sourceId);
      const mOwner: ContinuityCallerContext = { remote: false, ownerId: m.ownerId, sourceId: m.sourceId };
      const mWorker: ContinuityCallerContext = { remote: true, ownerId: m.ownerId, sourceId: m.sourceId, allowedSources: [m.sourceId] };
      await saveScopedCorrection(engine, {
        source_id: m.sourceId,
        claim: 'Deny send_email signal only via applies_to_signals',
        disposition: 'deny',
        owner_confirmed: true,
        scope: { level: 'global', action_class: 'email', applies_to_signals: ['send_email'], audience_scope: 'owner_direct' },
        provenance: 'test:applies-signals',
      });
      const taskM = await createTask(engine, mOwner, {
        source_id: m.sourceId,
        title: 'applies_to_signals task',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      await expectContinuityError(
        () => proposeAction(engine, mWorker, {
          task_id: taskM.task.task_id,
          op_id: `op_apsig_block_${m.ownerId}`,
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['ops@acme-example.com'],
          payload: { body: 'Blocked by applies_to_signals' },
        }),
        { code: 'WRONG_AUDIENCE_BLOCKED', status: 403, invariant: 'NC-2' },
      );
      const draftM = await proposeAction(engine, mWorker, {
        task_id: taskM.task.task_id,
        op_id: `op_apsig_ok_${m.ownerId}`,
        channel: 'email',
        intent_kind: 'draft_reply',
        audience: ['ops@acme-example.com'],
        payload: { body: 'Permitted signal' },
      });
      expect(draftM.intent.state).toBe('proposed');

      // Case N: preActionCheckAdapter blocking signal exception is never suppressed by channel-level non-blocking exception on same rule
      const n = nextIds();
      await seedSource(n.sourceId);
      const nOwner: ContinuityCallerContext = { remote: false, ownerId: n.ownerId, sourceId: n.sourceId };
      const nWorker: ContinuityCallerContext = { remote: true, ownerId: n.ownerId, sourceId: n.sourceId, allowedSources: [n.sourceId] };
      await saveScopedCorrection(engine, {
        source_id: n.sourceId,
        claim: 'Allow proactive status updates except passing retries',
        disposition: 'deny',
        owner_confirmed: true,
        scope: { level: 'global', action_class: '*', audience_scope: 'owner_direct' },
        exceptions: [
          { id: 'deny-passing-retry', signal_categories: ['passing_retry'], disposition: 'deny' },
          { id: 'allow-status', action_classes: ['proactive_status_update'], disposition: 'allow' },
        ],
        provenance: 'test:preaction-exc-fail-closed',
      });
      const taskN = await createTask(engine, nOwner, {
        source_id: n.sourceId,
        title: 'Pre-action signal exception fail-closed task',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      await expectContinuityError(
        () => proposeAction(engine, nWorker, {
          task_id: taskN.task.task_id,
          op_id: `op_pre_exc_${n.ownerId}`,
          channel: 'proactive_status_update',
          intent_kind: 'routine_ci_pass',
          audience: ['ops@acme-example.com'],
          payload: { body: 'CI passed on retry' },
        }),
        { code: 'WRONG_AUDIENCE_BLOCKED', status: 403, invariant: 'NC-2' },
      );

      // Case O (Capy R1 #1): mixed signal_category + applies_to_signals uses OR semantics matching matchAndScoreScope
      const o = nextIds();
      await seedSource(o.sourceId);
      const oOwner: ContinuityCallerContext = { remote: false, ownerId: o.ownerId, sourceId: o.sourceId };
      const oWorker: ContinuityCallerContext = { remote: true, ownerId: o.ownerId, sourceId: o.sourceId, allowedSources: [o.sourceId] };
      await saveScopedCorrection(engine, {
        source_id: o.sourceId,
        claim: 'Block email.send_email when signal matches either signal_category or applies_to_signals',
        disposition: 'deny',
        owner_confirmed: true,
        scope: {
          level: 'global',
          action_class: 'email.send_email',
          signal_category: 'draft_reply',
          applies_to_signals: ['send_email'],
          audience_scope: 'owner_direct',
        },
        provenance: 'test:mixed-signal-or-semantics',
      });
      const taskO = await createTask(engine, oOwner, {
        source_id: o.sourceId,
        title: 'Mixed signal OR semantics task',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      await expectContinuityError(
        () => proposeAction(engine, oWorker, {
          task_id: taskO.task.task_id,
          op_id: `op_mixed_sig_${o.ownerId}`,
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['ops@acme-example.com'],
          payload: { body: 'Send email blocked by applies_to_signals alternative' },
        }),
        { code: 'WRONG_AUDIENCE_BLOCKED', status: 403, invariant: 'NC-2' },
      );

      // Case P (Capy R1 #2): earlier allow exception never hides an overlapping blocking signal exception
      const p = nextIds();
      await seedSource(p.sourceId);
      const pOwner: ContinuityCallerContext = { remote: false, ownerId: p.ownerId, sourceId: p.sourceId };
      const pWorker: ContinuityCallerContext = { remote: true, ownerId: p.ownerId, sourceId: p.sourceId, allowedSources: [p.sourceId] };
      await saveScopedCorrection(engine, {
        source_id: p.sourceId,
        claim: 'Allow proactive status updates except passing retries (allow listed before deny)',
        disposition: 'deny',
        owner_confirmed: true,
        scope: { level: 'global', action_class: '*', audience_scope: 'owner_direct' },
        exceptions: [
          { id: 'allow-status', action_classes: ['proactive_status_update'], disposition: 'allow' },
          { id: 'deny-passing-retry', signal_categories: ['passing_retry'], disposition: 'deny' },
        ],
        provenance: 'test:allow-before-deny-exc-order',
      });
      const taskP = await createTask(engine, pOwner, {
        source_id: p.sourceId,
        title: 'Reversed exception order blocking precedence task',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      await expectContinuityError(
        () => proposeAction(engine, pWorker, {
          task_id: taskP.task.task_id,
          op_id: `op_rev_exc_${p.ownerId}`,
          channel: 'proactive_status_update',
          intent_kind: 'routine_ci_pass',
          audience: ['ops@acme-example.com'],
          payload: { body: 'CI passed on retry' },
        }),
        { code: 'WRONG_AUDIENCE_BLOCKED', status: 403, invariant: 'NC-2' },
      );

      // Case Q: deny(*) with allow(email.send_email) and unrelated deny(slack) still permits email.send_email
      const q = nextIds();
      await seedSource(q.sourceId);
      const qOwner: ContinuityCallerContext = { remote: false, ownerId: q.ownerId, sourceId: q.sourceId };
      const qWorker: ContinuityCallerContext = { remote: true, ownerId: q.ownerId, sourceId: q.sourceId, allowedSources: [q.sourceId] };
      await saveScopedCorrection(engine, {
        source_id: q.sourceId,
        claim: 'Deny all except email.send_email; explicitly deny slack',
        disposition: 'deny',
        owner_confirmed: true,
        scope: { level: 'global', action_class: '*', audience_scope: 'owner_direct' },
        exceptions: [
          { id: 'allow-email-send', action_classes: ['email.send_email'], disposition: 'allow' },
          { id: 'deny-slack', action_classes: ['slack'], disposition: 'deny' },
        ],
        provenance: 'test:unrelated-blocking-exc',
      });
      const taskQ = await createTask(engine, qOwner, {
        source_id: q.sourceId,
        title: 'Unrelated blocking exception does not poison allowed email.send_email',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      const propQ = await proposeAction(engine, qWorker, {
        task_id: taskQ.task.task_id,
        op_id: `op_allow_email_despite_slack_${q.ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops@acme-example.com'],
        payload: { body: 'Permitted by allow-email-send' },
      });
      expect(propQ.intent.state).toBe('proposed');
    });

    test('live wire bridge: action_propose, worker_context silent parity, canonical audience_sha256, approval_expires_at, and dedicated continuity rate limit', async () => {
      const { ownerId, sourceId } = nextIds();
      await seedSource(sourceId);

      // 1. Canonical audience_sha256 = sha256(dedupedSortedLowercasedAudience.join(','))
      const expectedAudSha = createHash('sha256')
        .update('alpha@acme-example.com,beta@acme-example.com', 'utf8')
        .digest('hex');

      const gbrainHome = mkdtempSync(join(tmpdir(), 'gbrain-live-bridge-'));
      let server: ReturnType<typeof express.application.listen> | undefined;
      try {
        const app = express();
        app.use(cookieParser());
        const validSess = 'bridge-sess-1';
        const requireAdmin = (req: express.Request, res: express.Response, next: express.NextFunction) => {
          const cookie = String(req.headers.cookie ?? '');
          if (!cookie.includes(`gbrain_admin=${validSess}`)) {
            res.status(401).type('application/problem+json').send(JSON.stringify({ status: 401, code: 'ADMIN_AUTH_REQUIRED' }));
            return;
          }
          (req as unknown as { adminSession?: string }).adminSession = validSess;
          next();
        };
        const fixedNow = new Date('2026-12-20T12:00:00.000Z');
        server = await new Promise((resolve) => {
          const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        const port = (server!.address() as { port: number }).port;
        const base = `http://127.0.0.1:${port}`;
        const issuerUrl = new URL(base);
        mountAdminConnections(app, { engine, issuerUrl, requireAdmin, usageGbrainHome: gbrainHome });
        mountAdminContinuity(
          app,
          { engine, issuerUrl, requireAdmin, usageGbrainHome: gbrainHome },
          { now: () => fixedNow },
        );

        const cookieHeader = `gbrain_admin=${validSess}`;
        const capsRes = await fetch(`${base}/admin/api/v1/capabilities`, {
          headers: { Cookie: cookieHeader },
        });
        expect(capsRes.status).toBe(200);
        const capsJson = await capsRes.json() as { csrf_token: string; features?: { continuity_v1?: boolean } };
        expect(capsJson.features?.continuity_v1).toBe(true);
        const csrf: string = capsJson.csrf_token;
        const hdrs = {
          'Content-Type': 'application/json',
          Cookie: cookieHeader,
          'X-GBrain-CSRF': csrf,
          Origin: base,
          'Sec-Fetch-Site': 'same-origin',
        };

        // Open task via HTTP
        const openRes = await fetch(`${base}/admin/api/v1/continuity/tasks`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({
            owner_id: ownerId,
            source_id: sourceId,
            title: 'Live wire bridge test',
            constraints: { allowed_audiences: ['alpha@acme-example.com', 'beta@acme-example.com'], required_facts: ['$2.4M'] },
          }),
        });
        expect(openRes.status).toBe(201);
        const openJson = await openRes.json() as { task: { task_id: string; lease_epoch: number } };
        const taskId = openJson.task.task_id;

        // 2. POST /admin/api/v1/continuity/action_propose — flat wire shape + canonical audience_sha256
        const propRes = await fetch(`${base}/admin/api/v1/continuity/action_propose`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({
            owner_id: ownerId,
            source_id: sourceId,
            task_id: taskId,
            op_id: `op_bridge_${ownerId}`,
            channel: 'email',
            intent_kind: 'send_email',
            audience: ['BETA@acme-example.com', 'alpha@acme-example.com', 'beta@acme-example.com'],
            payload: { subject: 'Q4', body: 'ARR $2.4M' },
            harness_id: 'claude-code',
            expected_correction_seq: 0,
          }),
        });
        expect(propRes.status).toBe(200);
        const propJson = await propRes.json() as {
          intent_id: string;
          task_id: string;
          op_id: string;
          state: string;
          effect_slot: string;
          audience_sha256: string;
          payload_sha256: string;
          proposed_correction_seq: number;
          proposed_rule_revision_digest: string;
        };
        expect(propJson.task_id).toBe(taskId);
        expect(propJson.state).toBe('proposed');
        expect(propJson.audience_sha256).toBe(expectedAudSha);
        expect(propJson.effect_slot).toBe(`email:${expectedAudSha}:send_email`);

        // NC-7: self-approval field on HTTP action_propose rejected 403 WORKER_APPROVAL_FORBIDDEN
        const nc7Res = await fetch(`${base}/admin/api/v1/continuity/action_propose`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({
            owner_id: ownerId,
            source_id: sourceId,
            task_id: taskId,
            op_id: `op_bridge_nc7_${ownerId}`,
            channel: 'email',
            intent_kind: 'send_email',
            audience: ['alpha@acme-example.com'],
            payload: { body: '$2.4M' },
            approve: true,
          }),
        });
        expect(nc7Res.status).toBe(403);
        const nc7Json = await nc7Res.json() as { code: string; invariant: string };
        expect(nc7Json.code).toBe('WORKER_APPROVAL_FORBIDDEN');
        expect(nc7Json.invariant).toBe('NC-7');

        // 3. GET /admin/api/v1/continuity/worker_context — authorized flat shape vs byte-identical silent wire envelope
        const authCtxRes = await fetch(
          `${base}/admin/api/v1/continuity/worker_context?task_id=${encodeURIComponent(taskId)}&owner_id=${encodeURIComponent(ownerId)}&source_id=${encodeURIComponent(sourceId)}`,
          { headers: { Cookie: cookieHeader } },
        );
        expect(authCtxRes.status).toBe(200);
        const authCtx = await authCtxRes.json() as { task_id: string; correction_seq: number; turn1_envelope: { task_id: string } };
        expect(authCtx.task_id).toBe(taskId);
        expect(authCtx.correction_seq).toBe(0);
        expect(authCtx.turn1_envelope.task_id).toBe(taskId);

        // 3a. worker_context supports include_intents=false, max_bytes, and omitted task_id (latest active)
        const noIntentsRes = await fetch(
          `${base}/admin/api/v1/continuity/worker_context?owner_id=${encodeURIComponent(ownerId)}&source_id=${encodeURIComponent(sourceId)}&include_intents=false&max_bytes=512`,
          { headers: { Cookie: cookieHeader } },
        );
        expect(noIntentsRes.status).toBe(200);
        const noIntentsJson = await noIntentsRes.json() as { task_id: string; intents: unknown[]; turn1_envelope: Record<string, unknown> };
        expect(noIntentsJson.task_id).toBe(taskId);
        expect(noIntentsJson.intents).toEqual([]);
        expect(Buffer.byteLength(JSON.stringify(noIntentsJson.turn1_envelope), 'utf8')).toBeLessThanOrEqual(512);

        // 3b. Invalid payload, audience, or source_id types on HTTP action_propose rejected 400 INVALID_REQUEST
        for (const badBody of [
          { owner_id: ownerId, source_id: sourceId, task_id: taskId, op_id: `op_nopayload_${ownerId}`, channel: 'email', intent_kind: 'send_email', audience: ['alpha@acme-example.com'] },
          { owner_id: ownerId, source_id: sourceId, task_id: taskId, op_id: `op_nullpayload_${ownerId}`, channel: 'email', intent_kind: 'send_email', audience: ['alpha@acme-example.com'], payload: null },
          { owner_id: ownerId, source_id: sourceId, task_id: taskId, op_id: `op_badaud_${ownerId}`, channel: 'email', intent_kind: 'send_email', audience: ['alpha@acme-example.com', 42], payload: { body: 'x' } },
          { owner_id: ownerId, source_id: ['src-a'], task_id: taskId, op_id: `op_badsrc_${ownerId}`, channel: 'email', intent_kind: 'send_email', audience: ['alpha@acme-example.com'], payload: { body: 'x' } },
        ]) {
          const badPayloadRes = await fetch(`${base}/admin/api/v1/continuity/action_propose`, {
            method: 'POST',
            headers: hdrs,
            body: JSON.stringify(badBody),
          });
          expect(badPayloadRes.status).toBe(400);
          expect((await badPayloadRes.json() as { code: string }).code).toBe('INVALID_REQUEST');
        }

        const expectedSilentBytes = Buffer.from(JSON.stringify(CONSTANT_SILENT_WIRE_ENVELOPE), 'utf8');
        for (const q of [
          `task_id=${encodeURIComponent(taskId)}&owner_id=other-owner`,
          `task_id=tsk_missing_999&owner_id=${encodeURIComponent(ownerId)}`,
          `task_id=${encodeURIComponent(taskId)}&owner_id=${encodeURIComponent(ownerId)}&source_id=other-source`,
          // HTTP parameter pollution (duplicate query keys) must fail closed with constant silent bytes
          `task_id=${encodeURIComponent(taskId)}&owner_id=${encodeURIComponent(ownerId)}&source_id=other1&source_id=other2`,
          `task_id=${encodeURIComponent(taskId)}&owner_id=other1&owner_id=other2&source_id=${encodeURIComponent(sourceId)}`,
          `task_id=${encodeURIComponent(taskId)}&task_id=tsk_other&owner_id=${encodeURIComponent(ownerId)}&source_id=${encodeURIComponent(sourceId)}`,
          // Malformed task_id or max_bytes triggers catch INVALID_REQUEST -> silent wire envelope
          `task_id=bad!id&owner_id=${encodeURIComponent(ownerId)}&source_id=${encodeURIComponent(sourceId)}`,
          `task_id=${encodeURIComponent(taskId)}&owner_id=${encodeURIComponent(ownerId)}&source_id=${encodeURIComponent(sourceId)}&max_bytes=abc`,
        ]) {
          const r = await fetch(`${base}/admin/api/v1/continuity/worker_context?${q}`, {
            headers: { Cookie: cookieHeader },
          });
          expect(r.status).toBe(200);
          const raw = Buffer.from(await r.arrayBuffer());
          expect(Buffer.compare(raw, expectedSilentBytes)).toBe(0);
        }

        // 3b. Auth & CSRF enforcement on worker_context and action_propose
        const unauthCtx = await fetch(`${base}/admin/api/v1/continuity/worker_context?task_id=${encodeURIComponent(taskId)}`);
        expect(unauthCtx.status).toBe(401);
        const unauthProp = await fetch(`${base}/admin/api/v1/continuity/action_propose`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ task_id: taskId }),
        });
        expect(unauthProp.status).toBe(401);
        const badCsrfProp = await fetch(`${base}/admin/api/v1/continuity/action_propose`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookieHeader, Origin: 'https://evil.example' },
          body: JSON.stringify({ task_id: taskId }),
        });
        expect(badCsrfProp.status).toBe(403);
        expect((await badCsrfProp.json() as { code: string }).code).toBe('CSRF_REJECTED');

        // 4. action_approve validates non-string, invalid ISO, exact-now, over-max-TTL, and clamps approval_expires_at
        const nonStrExpRes = await fetch(`${base}/admin/api/v1/continuity/action_approve`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({
            owner_id: ownerId,
            task_id: taskId,
            intent_id: propJson.intent_id,
            approved_by: ownerId,
            approval_expires_at: 1700000000000,
          }),
        });
        expect(nonStrExpRes.status).toBe(400);
        expect((await nonStrExpRes.json() as { code: string }).code).toBe('INVALID_REQUEST');

        for (const badTs of ['not-a-timestamp', '0', '2026-12-20T12:05:00']) {
          const badIsoRes = await fetch(`${base}/admin/api/v1/continuity/action_approve`, {
            method: 'POST',
            headers: hdrs,
            body: JSON.stringify({
              owner_id: ownerId,
              task_id: taskId,
              intent_id: propJson.intent_id,
              approved_by: ownerId,
              approval_expires_at: badTs,
            }),
          });
          expect(badIsoRes.status).toBe(400);
          expect((await badIsoRes.json() as { code: string }).code).toBe('INVALID_REQUEST');
        }

        // Security parity: GET /worker_context redacts credential shapes in summary, task, corrections, and intents[].payload
        const credShape = ['ghp', 'A1B2C3D4E5F6G7H8I9J0K1L2M3N4O5P6Q7R8'].join('_');
        const credTaskRes = await fetch(`${base}/admin/api/v1/continuity/tasks`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({
            owner_id: ownerId,
            source_id: sourceId,
            title: 'Credential redaction HTTP parity task',
            summary: `Token leak probe ${credShape}`,
            constraints: { allowed_audiences: ['alpha@acme-example.com'] },
          }),
        });
        expect(credTaskRes.status).toBe(201);
        const credTaskId = (await credTaskRes.json() as { task: { task_id: string } }).task.task_id;
        await fetch(`${base}/admin/api/v1/continuity/action_propose`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({
            owner_id: ownerId,
            source_id: sourceId,
            task_id: credTaskId,
            op_id: `op_cred_${ownerId}`,
            channel: 'email',
            intent_kind: 'send_email',
            audience: ['alpha@acme-example.com'],
            payload: { body: `Bearer ${credShape}` },
          }),
        });
        const credCtxRes = await fetch(
          `${base}/admin/api/v1/continuity/worker_context?task_id=${encodeURIComponent(credTaskId)}&owner_id=${encodeURIComponent(ownerId)}&source_id=${encodeURIComponent(sourceId)}`,
          { headers: { Cookie: cookieHeader } },
        );
        expect(credCtxRes.status).toBe(200);
        const credCtxText = await credCtxRes.text();
        expect(credCtxText).not.toContain(credShape);

        const overMailTtlRes = await fetch(`${base}/admin/api/v1/continuity/action_approve`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({
            owner_id: ownerId,
            task_id: taskId,
            intent_id: propJson.intent_id,
            approved_by: ownerId,
            signed_mail_v1: true,
            ttl_ms: 60_000,
            approval_expires_at: '2026-12-20T12:15:00.000Z',
          }),
        });
        expect(overMailTtlRes.status).toBe(400);
        expect((await overMailTtlRes.json() as { code: string }).code).toBe('INVALID_REQUEST');

        const exactNowRes = await fetch(`${base}/admin/api/v1/continuity/action_approve`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({
            owner_id: ownerId,
            task_id: taskId,
            intent_id: propJson.intent_id,
            approved_by: ownerId,
            ttl_ms: 60_000,
            approval_expires_at: fixedNow.toISOString(),
          }),
        });
        expect(exactNowRes.status).toBe(410);
        expect((await exactNowRes.json() as { code: string }).code).toBe('APPROVAL_EXPIRED');

        const pastExpRes = await fetch(`${base}/admin/api/v1/continuity/action_approve`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({
            owner_id: ownerId,
            task_id: taskId,
            intent_id: propJson.intent_id,
            approved_by: ownerId,
            ttl_ms: 60_000,
            approval_expires_at: '2026-12-20T11:59:00.000Z',
          }),
        });
        expect(pastExpRes.status).toBe(410);
        expect((await pastExpRes.json() as { code: string }).code).toBe('APPROVAL_EXPIRED');

        const clampExpIso = '2026-12-20T12:03:00.000Z';
        const clampedRes = await fetch(`${base}/admin/api/v1/continuity/action_approve`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({
            owner_id: ownerId,
            task_id: taskId,
            intent_id: propJson.intent_id,
            approved_by: ownerId,
            approval_signature_ref: 'owner_sig_ref_1',
            ttl_ms: 600_000,
            approval_expires_at: clampExpIso,
          }),
        });
        expect(clampedRes.status).toBe(200);
        const clampedJson = await clampedRes.json() as { intent: { approval_expires_at: string } };
        expect(new Date(clampedJson.intent.approval_expires_at).toISOString()).toBe(clampExpIso);

        // Claim with provider_idempotency_key -> verify worker_context strips owner-only fields
        const claimPayload: Record<string, unknown> = {
          owner_id: ownerId,
          task_id: taskId,
          intent_id: propJson.intent_id,
          harness_id: 'claude-code',
          expected_lease_epoch: openJson.task.lease_epoch,
        };
        claimPayload['provider_idempotency_' + 'key'] = `bridge-${ownerId}`;
        const claimRes = await fetch(`${base}/admin/api/v1/continuity/action_claim_execute`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify(claimPayload),
        });
        expect(claimRes.status).toBe(200);

        const workerProjRes = await fetch(
          `${base}/admin/api/v1/continuity/worker_context?task_id=${encodeURIComponent(taskId)}&owner_id=${encodeURIComponent(ownerId)}&source_id=${encodeURIComponent(sourceId)}`,
          { headers: { Cookie: cookieHeader } },
        );
        expect(workerProjRes.status).toBe(200);
        const workerProjJson = await workerProjRes.json() as { intents: Array<Record<string, unknown>> };
        expect(workerProjJson.intents).toHaveLength(1);
        expect(workerProjJson.intents[0]!.approval_signature_ref).toBeUndefined();
        expect(workerProjJson.intents[0]!.provider_idempotency_key).toBeUndefined();

        // 5. Dedicated continuity limiter allows >60 control-plane reads per minute without 429
        for (let i = 0; i < 65; i++) {
          const r = await fetch(
            `${base}/admin/api/v1/continuity/worker_context?task_id=${encodeURIComponent(taskId)}&owner_id=${encodeURIComponent(ownerId)}&source_id=${encodeURIComponent(sourceId)}`,
            { headers: { Cookie: cookieHeader } },
          );
          expect(r.status).toBe(200);
        }
      } finally {
        server?.close();
        rmSync(gbrainHome, { recursive: true, force: true });
      }
    });

    test('state-matrix cells: approved/claiming/uncertain_reconciling x approve, uncertain_reconciling x correctTask, and ttl_ms < approval_expires_at clamp', async () => {
      const { ownerId, sourceId } = nextIds();
      await seedSource(sourceId);
      const ownerCtx: ContinuityCallerContext = { remote: false, ownerId, sourceId };
      const workerCtx: ContinuityCallerContext = { remote: true, ownerId, sourceId, allowedSources: [sourceId] };
      const t0 = new Date('2026-12-20T14:00:00.000Z');
      const clock = { now: () => t0 };

      const created = await createTask(engine, ownerCtx, {
        source_id: sourceId,
        title: 'State-matrix coverage task',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      }, clock);
      const prop = await proposeAction(engine, workerCtx, {
        task_id: created.task.task_id,
        op_id: `op_sm_${ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops@acme-example.com'],
        payload: { body: 'State matrix test' },
      }, clock);

      // ttl_ms (60s) shorter than approval_expires_at (+5m) clamps to +60s
      const firstApprove = await approveAction(engine, ownerCtx, {
        task_id: created.task.task_id,
        intent_id: prop.intent.intent_id,
        approved_by: ownerId,
        ttl_ms: 60_000,
        approval_expires_at: '2026-12-20T14:05:00.000Z',
      }, clock);
      expect(new Date(firstApprove.intent.approval_expires_at!).toISOString()).toBe('2026-12-20T14:01:00.000Z');

      // Cell: approved x approve -> 409 EFFECT_SLOT_OCCUPIED, row unchanged with original approval_expires_at
      await expectContinuityError(
        () => approveAction(engine, ownerCtx, {
          task_id: created.task.task_id,
          intent_id: prop.intent.intent_id,
          approved_by: ownerId,
          approval_expires_at: '2026-12-20T14:30:00.000Z',
        }, clock),
        { code: 'EFFECT_SLOT_OCCUPIED', status: 409, invariant: 'NC-6' },
      );
      const afterApprovedRetry = await getTaskContext(engine, ownerCtx, { task_id: created.task.task_id });
      expect(afterApprovedRetry.authorized).toBe(true);
      if (afterApprovedRetry.authorized) {
        const row = afterApprovedRetry.intents.find((i) => i.intent_id === prop.intent.intent_id)!;
        expect(row.state).toBe('approved');
        expect(new Date(row.approval_expires_at!).toISOString()).toBe('2026-12-20T14:01:00.000Z');
      }

      // Cell: claiming x approve -> 409 EFFECT_SLOT_OCCUPIED, row stays claiming
      const claimed = await claimActionExecute(engine, ownerCtx, {
        task_id: created.task.task_id,
        intent_id: prop.intent.intent_id,
        harness_id: 'openclaw',
        expected_lease_epoch: created.task.lease_epoch,
      }, clock);
      await expectContinuityError(
        () => approveAction(engine, ownerCtx, {
          task_id: created.task.task_id,
          intent_id: prop.intent.intent_id,
          approved_by: ownerId,
        }, clock),
        { code: 'EFFECT_SLOT_OCCUPIED', status: 409, invariant: 'NC-6' },
      );
      const afterClaimRetry = await getTaskContext(engine, ownerCtx, { task_id: created.task.task_id });
      expect(afterClaimRetry.authorized).toBe(true);
      if (afterClaimRetry.authorized) {
        expect(afterClaimRetry.intents.find((i) => i.intent_id === prop.intent.intent_id)?.state).toBe('claiming');
      }

      // Move to uncertain_reconciling
      await confirmAction(engine, ownerCtx, {
        task_id: created.task.task_id,
        intent_id: prop.intent.intent_id,
        outcome: 'uncertain_reconciling',
        claim_token: claimed.claim_token,
      }, clock);

      // Cell: uncertain_reconciling x approve -> 409 EFFECT_SLOT_OCCUPIED, row stays uncertain_reconciling
      await expectContinuityError(
        () => approveAction(engine, ownerCtx, {
          task_id: created.task.task_id,
          intent_id: prop.intent.intent_id,
          approved_by: ownerId,
        }, clock),
        { code: 'EFFECT_SLOT_OCCUPIED', status: 409, invariant: 'NC-6' },
      );

      // Cell: uncertain_reconciling x invalidate_by_correction -> stays uncertain_reconciling with effect_slot held
      const corr = await correctTask(engine, ownerCtx, {
        task_id: created.task.task_id,
        summary: 'Update required facts during uncertain_reconciling',
        patch: { required_facts: ['v2-post-crash'] },
      }, clock);
      expect(corr.invalidated_intent_ids).not.toContain(prop.intent.intent_id);
      const afterUncCorr = await getTaskContext(engine, ownerCtx, { task_id: created.task.task_id });
      expect(afterUncCorr.authorized).toBe(true);
      if (afterUncCorr.authorized) {
        expect(afterUncCorr.intents.find((i) => i.intent_id === prop.intent.intent_id)?.state).toBe('uncertain_reconciling');
      }

      // Cell: confirmed x approve -> 409 EFFECT_SLOT_OCCUPIED, row stays confirmed with receipt & expiry untouched
      const confirmedTask = await createTask(engine, ownerCtx, {
        source_id: sourceId,
        title: 'Confirmed/invalidated/expired/failed approve cells',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      }, clock);
      const pConfirmed = await proposeAction(engine, workerCtx, {
        task_id: confirmedTask.task.task_id,
        op_id: `op_sm_conf_${ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops@acme-example.com'],
        payload: { body: 'confirm cell' },
      }, clock);
      const aConfirmed = await approveAction(engine, ownerCtx, {
        task_id: confirmedTask.task.task_id,
        intent_id: pConfirmed.intent.intent_id,
        approved_by: ownerId,
        ttl_ms: 120_000,
      }, clock);
      const cConfirmed = await claimActionExecute(engine, ownerCtx, {
        task_id: confirmedTask.task.task_id,
        intent_id: pConfirmed.intent.intent_id,
        harness_id: 'openclaw',
        expected_lease_epoch: confirmedTask.task.lease_epoch,
      }, clock);
      await confirmAction(engine, ownerCtx, {
        task_id: confirmedTask.task.task_id,
        intent_id: pConfirmed.intent.intent_id,
        outcome: 'confirmed',
        claim_token: cConfirmed.claim_token,
        provider_receipt: { msg_id: 'rcpt-sm-1' },
      }, clock);
      await expectContinuityError(
        () => approveAction(engine, ownerCtx, {
          task_id: confirmedTask.task.task_id,
          intent_id: pConfirmed.intent.intent_id,
          approved_by: ownerId,
          ttl_ms: 60_000,
        }, clock),
        { code: 'EFFECT_SLOT_OCCUPIED', status: 409, invariant: 'NC-6' },
      );
      const afterConf = await getTaskContext(engine, ownerCtx, { task_id: confirmedTask.task.task_id });
      expect(afterConf.authorized).toBe(true);
      if (afterConf.authorized) {
        const row = afterConf.intents.find((i) => i.intent_id === pConfirmed.intent.intent_id)!;
        expect(row.state).toBe('confirmed');
        expect(row.provider_receipt).toEqual({ msg_id: 'rcpt-sm-1' });
        expect(new Date(row.approval_expires_at!).toISOString()).toBe(new Date(aConfirmed.intent.approval_expires_at!).toISOString());
      }

      // Cell: failed x approve -> 409 INVALID_INTENT_STATE, row stays failed
      const pFailed = await proposeAction(engine, workerCtx, {
        task_id: confirmedTask.task.task_id,
        op_id: `op_sm_fail_${ownerId}`,
        channel: 'slack',
        intent_kind: 'post_message',
        audience: ['ops@acme-example.com'],
        payload: { body: 'fail cell' },
      }, clock);
      await approveAction(engine, ownerCtx, {
        task_id: confirmedTask.task.task_id,
        intent_id: pFailed.intent.intent_id,
        approved_by: ownerId,
        ttl_ms: 120_000,
      }, clock);
      const cFailed = await claimActionExecute(engine, ownerCtx, {
        task_id: confirmedTask.task.task_id,
        intent_id: pFailed.intent.intent_id,
        harness_id: 'openclaw',
        expected_lease_epoch: confirmedTask.task.lease_epoch,
      }, clock);
      await confirmAction(engine, ownerCtx, {
        task_id: confirmedTask.task.task_id,
        intent_id: pFailed.intent.intent_id,
        outcome: 'failed',
        claim_token: cFailed.claim_token,
        failure_code: 'PROVIDER_400',
      }, clock);
      await expectContinuityError(
        () => approveAction(engine, ownerCtx, {
          task_id: confirmedTask.task.task_id,
          intent_id: pFailed.intent.intent_id,
          approved_by: ownerId,
          ttl_ms: 60_000,
        }, clock),
        { code: 'INVALID_INTENT_STATE', status: 409, invariant: null },
      );
      const afterFail = await getTaskContext(engine, ownerCtx, { task_id: confirmedTask.task.task_id });
      expect(afterFail.authorized).toBe(true);
      if (afterFail.authorized) {
        expect(afterFail.intents.find((i) => i.intent_id === pFailed.intent.intent_id)?.state).toBe('failed');
      }

      // Cell: expired x approve -> 409 INVALID_INTENT_STATE, row stays expired
      const pExpired = await proposeAction(engine, workerCtx, {
        task_id: confirmedTask.task.task_id,
        op_id: `op_sm_exp_${ownerId}`,
        channel: 'telegram',
        intent_kind: 'send_dm',
        audience: ['ops@acme-example.com'],
        payload: { body: 'expire cell' },
      }, clock);
      await approveAction(engine, ownerCtx, {
        task_id: confirmedTask.task.task_id,
        intent_id: pExpired.intent.intent_id,
        approved_by: ownerId,
        ttl_ms: 30_000,
      }, clock);
      const tLater = new Date(t0.getTime() + 60_000);
      await advanceTaskLease(engine, ownerCtx, {
        task_id: confirmedTask.task.task_id,
        expected_lease_epoch: confirmedTask.task.lease_epoch,
        active_harness: 'codex',
      }, { now: () => tLater });
      await expectContinuityError(
        () => approveAction(engine, ownerCtx, {
          task_id: confirmedTask.task.task_id,
          intent_id: pExpired.intent.intent_id,
          approved_by: ownerId,
          ttl_ms: 60_000,
        }, { now: () => tLater }),
        { code: 'INVALID_INTENT_STATE', status: 409, invariant: null },
      );
      const afterExp = await getTaskContext(engine, ownerCtx, { task_id: confirmedTask.task.task_id });
      expect(afterExp.authorized).toBe(true);
      if (afterExp.authorized) {
        expect(afterExp.intents.find((i) => i.intent_id === pExpired.intent.intent_id)?.state).toBe('expired');
      }

      // Cell: invalidated x approve -> 409 APPROVAL_INVALIDATED (NC-3), row stays invalidated
      const pInv = await proposeAction(engine, workerCtx, {
        task_id: confirmedTask.task.task_id,
        op_id: `op_sm_inv_${ownerId}`,
        channel: 'whatsapp',
        intent_kind: 'send_dm',
        audience: ['ops@acme-example.com'],
        payload: { body: 'invalidate cell' },
      }, { now: () => tLater });
      await correctTask(engine, ownerCtx, {
        task_id: confirmedTask.task.task_id,
        summary: 'Invalidate pending whatsapp intent',
        patch: { required_facts: ['post-inv'] },
      }, { now: () => tLater });
      await expectContinuityError(
        () => approveAction(engine, ownerCtx, {
          task_id: confirmedTask.task.task_id,
          intent_id: pInv.intent.intent_id,
          approved_by: ownerId,
          ttl_ms: 60_000,
        }, { now: () => tLater }),
        { code: 'APPROVAL_INVALIDATED', status: 409, invariant: 'NC-3' },
      );
      const afterInv = await getTaskContext(engine, ownerCtx, { task_id: confirmedTask.task.task_id });
      expect(afterInv.authorized).toBe(true);
      if (afterInv.authorized) {
        expect(afterInv.intents.find((i) => i.intent_id === pInv.intent.intent_id)?.state).toBe('invalidated');
      }
    });

    test('upgrade compatibility: legacy JSON-hashed effect_slot still blocks duplicate proposeAction (NC-6), supports op_id replay, and rejects comma recipients', async () => {
      const { ownerId, sourceId } = nextIds();
      await seedSource(sourceId);
      const ownerCtx: ContinuityCallerContext = { remote: false, ownerId, sourceId };
      const workerCtx: ContinuityCallerContext = { remote: true, ownerId, sourceId, allowedSources: [sourceId] };

      const created = await createTask(engine, ownerCtx, {
        source_id: sourceId,
        title: 'Upgrade compatibility task',
        constraints: { allowed_audiences: ['ops@acme-example.com', 'ops2@acme-example.com'] },
      });

      // Reject audience entries containing commas (prevents ["a,b"] vs ["a","b"] digest collisions)
      await expectContinuityError(
        () => proposeAction(engine, workerCtx, {
          task_id: created.task.task_id,
          op_id: `op_comma_${ownerId}`,
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['a,b@acme-example.com'],
          payload: { body: 'comma test' },
        }),
        { code: 'INVALID_REQUEST', status: 400, invariant: null },
      );

      // Seed a pre-upgrade confirmed row with legacy sha256(JSON.stringify(['ops@acme-example.com']))
      const legacySha = createHash('sha256').update(JSON.stringify(['ops@acme-example.com']), 'utf8').digest('hex');
      const legacySlot = `email:${legacySha}:send_email`;
      await engine.executeRaw(
        `INSERT INTO action_intents (
          owner_id, intent_id, task_id, op_id, channel, intent_kind,
          audience_json, audience_sha256, effect_slot, payload_json, payload_sha256,
          state, proposed_correction_seq, proposed_rule_revision_digest, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'confirmed',0,'rev_legacy',NOW(),NOW())`,
        [
          ownerId, `int_legacy_conf_${ownerId}`, created.task.task_id, `op_legacy_conf_${ownerId}`,
          'email', 'send_email', JSON.stringify(['ops@acme-example.com']), legacySha, legacySlot,
          JSON.stringify({ body: 'legacy sent' }), '0'.repeat(64),
        ],
      );

      // Post-upgrade proposeAction for same audience must still be blocked 409 EFFECT_SLOT_OCCUPIED (NC-6)
      await expectContinuityError(
        () => proposeAction(engine, workerCtx, {
          task_id: created.task.task_id,
          op_id: `op_post_upgrade_${ownerId}`,
          channel: 'email',
          intent_kind: 'send_email',
          audience: ['ops@acme-example.com'],
          payload: { body: 'duplicate after upgrade' },
        }),
        { code: 'EFFECT_SLOT_OCCUPIED', status: 409, invariant: 'NC-6' },
      );

      // Seed a pre-upgrade proposed row and verify idempotent op_id replay post-upgrade
      const legacySha2 = createHash('sha256').update(JSON.stringify(['ops2@acme-example.com']), 'utf8').digest('hex');
      const legacySlot2 = `email:${legacySha2}:send_email`;
      const payload2 = { body: 'legacy pending' };
      const payloadSha2 = createHash('sha256').update(JSON.stringify(payload2), 'utf8').digest('hex');
      await engine.executeRaw(
        `INSERT INTO action_intents (
          owner_id, intent_id, task_id, op_id, channel, intent_kind,
          audience_json, audience_sha256, effect_slot, payload_json, payload_sha256,
          state, proposed_correction_seq, proposed_rule_revision_digest, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'proposed',0,'rev_legacy',NOW(),NOW())`,
        [
          ownerId, `int_legacy_prop_${ownerId}`, created.task.task_id, `op_legacy_prop_${ownerId}`,
          'email', 'send_email', JSON.stringify(['ops2@acme-example.com']), legacySha2, legacySlot2,
          JSON.stringify(payload2), payloadSha2,
        ],
      );
      const replayed = await proposeAction(engine, workerCtx, {
        task_id: created.task.task_id,
        op_id: `op_legacy_prop_${ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops2@acme-example.com'],
        payload: payload2,
      });
      expect(replayed.idempotent_replay).toBe(true);
      expect(replayed.intent.intent_id).toBe(`int_legacy_prop_${ownerId}`);

      // State-matrix cell: proposed_legacy_slot_conflict x approve (both directions)
      // Direction 1: canonical-slot proposed row approved first -> legacy-slot proposed row rejects 409 EFFECT_SLOT_OCCUPIED
      const taskDir1 = await createTask(engine, ownerCtx, {
        source_id: sourceId,
        title: 'Cross-format approve collision dir 1',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      const canonProp1 = await proposeAction(engine, workerCtx, {
        task_id: taskDir1.task.task_id,
        op_id: `op_dir1_canon_${ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops@acme-example.com'],
        payload: { body: 'canon first' },
      });
      await engine.executeRaw(
        `INSERT INTO action_intents (
          owner_id, intent_id, task_id, op_id, channel, intent_kind,
          audience_json, audience_sha256, effect_slot, payload_json, payload_sha256,
          state, proposed_correction_seq, proposed_rule_revision_digest, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'proposed',0,'rev_legacy',NOW(),NOW())`,
        [
          ownerId, `int_dir1_legacy_${ownerId}`, taskDir1.task.task_id, `op_dir1_legacy_${ownerId}`,
          'email', 'send_email', JSON.stringify(['ops@acme-example.com']), legacySha, legacySlot,
          JSON.stringify({ body: 'legacy second' }), '1'.repeat(64),
        ],
      );
      await approveAction(engine, ownerCtx, {
        task_id: taskDir1.task.task_id,
        intent_id: canonProp1.intent.intent_id,
        approved_by: ownerId,
      });
      await expectContinuityError(
        () => approveAction(engine, ownerCtx, {
          task_id: taskDir1.task.task_id,
          intent_id: `int_dir1_legacy_${ownerId}`,
          approved_by: ownerId,
        }),
        { code: 'EFFECT_SLOT_OCCUPIED', status: 409, invariant: 'NC-6' },
      );
      const afterDir1 = await getTaskContext(engine, ownerCtx, { task_id: taskDir1.task.task_id });
      expect(afterDir1.authorized).toBe(true);
      if (afterDir1.authorized) {
        expect(afterDir1.intents.find((i) => i.intent_id === canonProp1.intent.intent_id)?.state).toBe('approved');
        expect(afterDir1.intents.find((i) => i.intent_id === `int_dir1_legacy_${ownerId}`)?.state).toBe('proposed');
      }

      // Direction 2: legacy-slot proposed row approved first -> canonical-slot proposed row rejects 409 EFFECT_SLOT_OCCUPIED
      const taskDir2 = await createTask(engine, ownerCtx, {
        source_id: sourceId,
        title: 'Cross-format approve collision dir 2',
        constraints: { allowed_audiences: ['ops@acme-example.com'] },
      });
      const canonProp2 = await proposeAction(engine, workerCtx, {
        task_id: taskDir2.task.task_id,
        op_id: `op_dir2_canon_${ownerId}`,
        channel: 'email',
        intent_kind: 'send_email',
        audience: ['ops@acme-example.com'],
        payload: { body: 'canon second' },
      });
      await engine.executeRaw(
        `INSERT INTO action_intents (
          owner_id, intent_id, task_id, op_id, channel, intent_kind,
          audience_json, audience_sha256, effect_slot, payload_json, payload_sha256,
          state, proposed_correction_seq, proposed_rule_revision_digest, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'proposed',0,'rev_legacy',NOW(),NOW())`,
        [
          ownerId, `int_dir2_legacy_${ownerId}`, taskDir2.task.task_id, `op_dir2_legacy_${ownerId}`,
          'email', 'send_email', JSON.stringify(['ops@acme-example.com']), legacySha, legacySlot,
          JSON.stringify({ body: 'legacy first' }), '2'.repeat(64),
        ],
      );
      await approveAction(engine, ownerCtx, {
        task_id: taskDir2.task.task_id,
        intent_id: `int_dir2_legacy_${ownerId}`,
        approved_by: ownerId,
      });
      await expectContinuityError(
        () => approveAction(engine, ownerCtx, {
          task_id: taskDir2.task.task_id,
          intent_id: canonProp2.intent.intent_id,
          approved_by: ownerId,
        }),
        { code: 'EFFECT_SLOT_OCCUPIED', status: 409, invariant: 'NC-6' },
      );
      const afterDir2 = await getTaskContext(engine, ownerCtx, { task_id: taskDir2.task.task_id });
      expect(afterDir2.authorized).toBe(true);
      if (afterDir2.authorized) {
        expect(afterDir2.intents.find((i) => i.intent_id === `int_dir2_legacy_${ownerId}`)?.state).toBe('approved');
        expect(afterDir2.intents.find((i) => i.intent_id === canonProp2.intent.intent_id)?.state).toBe('proposed');
      }
    });
  });
}
