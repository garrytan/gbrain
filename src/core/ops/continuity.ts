/**
 * Proposal-only worker MCP continuity operations (HARNESS-287038 Phase A, CF-1 / NC-7).
 *
 * Strictly exposes ONLY:
 *   - task_context (scope: 'read')
 *   - action_propose (scope: 'write')
 *
 * Owner-only continuity verbs (task_correct, action_approve, action_claim_execute,
 * action_confirm, task_complete) are NEVER registered as MCP tools and are blocked
 * fail-closed with 403 WORKER_APPROVAL_FORBIDDEN (NC-7) in src/mcp/continuity-guard.ts.
 */
import { OperationError, type Operation, type OperationContext } from './contract.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { currentCallerAccess } from '../search/private-visibility.ts';
import { memberIdentityFor, stdioMemberId, stdioMemberIdentity } from '../access/caller.ts';
import { ownerMemberId } from '../access/owner.ts';
import {
  buildContinuityProblemDetails,
  getTaskContext,
  isContinuityError,
  projectWorkerIntent,
  proposeAction,
  type ContinuityCallerContext,
} from '../continuity/index.ts';

async function callerContextFromOp(
  ctx: OperationContext,
  params: Record<string, unknown>,
  mode: 'read' | 'write',
): Promise<ContinuityCallerContext> {
  const access = currentCallerAccess();
  const remote = ctx.remote !== false || access.applyRemoteReadPolicy;
  const auth = ctx.auth;

  let allowedSources: readonly string[] | undefined;
  if (remote) {
    if (mode === 'write') {
      const writeSrc = auth?.sourceId ?? ctx.sourceId;
      allowedSources = writeSrc ? [writeSrc] : [];
    } else if (auth?.allowedSources) {
      allowedSources = [...auth.allowedSources];
    } else {
      const readSrc = auth?.sourceId ?? ctx.sourceId;
      allowedSources = readSrc ? [readSrc] : [];
    }
  } else if (auth?.allowedSources) {
    allowedSources = [...auth.allowedSources];
  }

  let unauthorized = false;
  let ownerId = 'owner';

  if (remote) {
    const isScopedGrant = Boolean(access.strictScopedPrivacy);
    const hasGuestChannels = Boolean(ctx.guestChannels && (ctx.guestChannels.header || ctx.guestChannels.requestMeta));
    const hasAudienceNarrowing = Boolean(access.audience && access.audience.length > 0);
    const hasAttestedActor = Boolean(access.actor);
    const hasRoom = Boolean(ctx.roomDeclared);

    if (isScopedGrant || hasGuestChannels || hasAudienceNarrowing || hasAttestedActor || hasRoom) {
      unauthorized = true;
    }

    let memberId: string | null = auth?.member?.id ?? null;
    if (!memberId && ctx.transport === 'stdio' && !auth?.principal) {
      try {
        const configuredMember = ctx.stdioMember ?? (await stdioMemberId(ctx.engine, { strict: true }));
        if (configuredMember) {
          const live = await stdioMemberIdentity(ctx.engine, configuredMember);
          const liveId = live.find((p) => p.startsWith('member:'))?.slice('member:'.length) ?? null;
          if (liveId) {
            memberId = liveId;
          } else {
            // Disabled or unknown configured stdio member: keep non-owner scope / fail closed on restricted brain
            memberId = configuredMember;
            if (access.restricted || access.remotePolicy?.ownerMember) {
              unauthorized = true;
            }
          }
        }
      } catch {
        unauthorized = true;
      }
    } else if (!memberId && auth?.principal) {
      try {
        const identity = await memberIdentityFor(ctx.engine, { principal: auth.principal });
        memberId = identity.find((p) => p.startsWith('member:'))?.slice('member:'.length) ?? null;
      } catch {
        unauthorized = true;
      }
    }

    // Fail closed on restricted or owner-bound brains whenever remote caller has no verified member and is not owner
    const restrictedOrOwnerBound = access.restricted || Boolean(access.remotePolicy?.ownerMember);
    if (!memberId && restrictedOrOwnerBound && !access.owner) {
      unauthorized = true;
    }

    ownerId = memberId || 'owner';
  } else {
    ownerId =
      auth?.member?.id ||
      (typeof params.owner_id === 'string' && params.owner_id.trim()) ||
      (await ownerMemberId(ctx.engine)) ||
      'owner';
  }

  const sourceId =
    (typeof params.source_id === 'string' && params.source_id.trim()) ||
    auth?.sourceId ||
    ctx.sourceId ||
    'default';

  return {
    remote,
    ownerId,
    sourceId,
    allowedSources,
    ...(unauthorized ? { unauthorized: true } : {}),
  };
}

function mapContinuityToOpError(err: unknown): unknown {
  rethrowCapabilityRefusal(err);
  if (isContinuityError(err)) {
    const problem = buildContinuityProblemDetails({
      code: err.code,
      detail: err.message,
      taskId: err.taskId,
      intentId: err.intentId,
      effectSlot: err.effectSlot,
    });
    const opErr = new OperationError(
      err.code,
      problem.detail,
      problem.fix ?? 'Reload task_context and retry with valid constraints.',
    );
    opErr.detail = JSON.stringify(problem);
    (opErr as unknown as Record<string, unknown>).status = problem.status;
    (opErr as unknown as Record<string, unknown>).invariant = problem.invariant;
    (opErr as unknown as Record<string, unknown>).problem = problem;
    return opErr;
  }
  return err;
}

const task_context: Operation = {
  name: 'task_context',
  mutating: false,
  idempotent: true,
  outputRedaction: 'retrieval',
  description:
    'Read-only lookup of the active cross-harness task, append-only owner corrections, pending action intents, and bounded Turn-1 continuity envelope (<= 2 KB).',
  params: {
    task_id: { type: 'string', description: 'Optional task ID; omits to return the most recent active task.' },
    source_id: { type: 'string', description: 'Optional source scope.' },
    owner_id: { type: 'string', description: 'Optional owner scope identifier.' },
    include_intents: { type: 'boolean', description: 'Include action intents summary (default true).' },
    max_bytes: { type: 'number', description: 'Maximum UTF-8 bytes for turn1_envelope (clamped to <= 2048).' },
  },
  callShape: '{"task_id":"tsk_01"}',
  scope: 'read',
  cliHints: { hidden: true },
  annotations: { title: 'task_context', readOnlyHint: true, idempotentHint: true },
  handler: async (ctx, p) => {
    try {
      const caller = await callerContextFromOp(ctx, p, 'read');
      const res = await getTaskContext(ctx.engine, caller, {
        task_id: typeof p.task_id === 'string' ? p.task_id : undefined,
        source_id: typeof p.source_id === 'string' ? p.source_id : undefined,
        include_intents: typeof p.include_intents === 'boolean' ? p.include_intents : true,
        max_bytes: typeof p.max_bytes === 'number' ? p.max_bytes : undefined,
      });
      if (!res.authorized) {
        return res.silent;
      }
      return {
        task_id: res.task.task_id,
        status: res.task.status,
        correction_seq: res.task.correction_seq,
        lease_epoch: res.task.lease_epoch,
        rule_revision_digest: res.task.rule_revision_digest,
        summary: res.task.summary,
        constraints: res.task.constraints,
        corrections: res.corrections,
        intents: caller.remote ? res.intents.map(projectWorkerIntent) : res.intents,
        turn1_envelope: res.turn1_envelope,
      };
    } catch (err) {
      throw mapContinuityToOpError(err);
    }
  },
};

const action_propose: Operation = {
  name: 'action_propose',
  mutating: true,
  destructive: false,
  idempotent: true,
  writeInference: 'none',
  outputRedaction: 'no_stored_text',
  description:
    'Proposal-only worker submission of an outbound action intent (always starts in proposed state). Rejects self-approval fields (NC-7), disallowed audiences (NC-2), stale facts (NC-3), and occupied effect_slots (NC-6).',
  params: {
    task_id: { type: 'string', required: true, description: 'Continuity task ID.' },
    op_id: { type: 'string', required: true, description: 'Caller operation ID (unique per owner).' },
    channel: { type: 'string', required: true, description: 'Outbound channel slug (e.g. email, slack).' },
    intent_kind: { type: 'string', required: true, description: 'Action intent kind (e.g. send_email, post_message).' },
    audience: { type: 'array', items: { type: 'string' }, required: true, description: 'Target recipients/channels.' },
    payload: { type: 'object', required: true, description: 'Draft outbound payload object.' },
    harness_id: { type: 'string', description: 'Proposing harness identifier (openclaw, hermes, codex, claude-code).' },
    expected_correction_seq: { type: 'number', description: 'Expected task correction_seq CAS guard.' },
    owner_id: { type: 'string', description: 'Optional owner scope identifier.' },
  },
  callShape: '{"task_id":"tsk_01","op_id":"op_01","channel":"email","intent_kind":"send_email","audience":["internal-review@acme-example.com"],"payload":{"subject":"Q4 Update","body":"Q4 ARR = $2.4M"}}',
  scope: 'write',
  cliHints: { hidden: true },
  annotations: { title: 'action_propose', destructiveHint: false, idempotentHint: true },
  handler: async (ctx, p) => {
    try {
      const caller = await callerContextFromOp(ctx, p, 'write');
      const { intent, idempotent_replay } = await proposeAction(ctx.engine, caller, {
        ...p,
        task_id: String(p.task_id ?? ''),
        op_id: String(p.op_id ?? ''),
        channel: String(p.channel ?? ''),
        intent_kind: String(p.intent_kind ?? ''),
        audience: Array.isArray(p.audience) ? (p.audience as string[]) : [],
        payload: (p.payload && typeof p.payload === 'object' && !Array.isArray(p.payload)
          ? p.payload
          : null) as unknown as Record<string, unknown>,
        harness_id: typeof p.harness_id === 'string' ? p.harness_id : null,
        expected_correction_seq:
          typeof p.expected_correction_seq === 'number' ? p.expected_correction_seq : undefined,
      });
      return {
        intent_id: intent.intent_id,
        task_id: intent.task_id,
        op_id: intent.op_id,
        state: intent.state,
        effect_slot: intent.effect_slot,
        audience_sha256: intent.audience_sha256,
        payload_sha256: intent.payload_sha256,
        proposed_correction_seq: intent.proposed_correction_seq,
        proposed_rule_revision_digest: intent.proposed_rule_revision_digest,
        idempotent_replay,
      };
    } catch (err) {
      throw mapContinuityToOpError(err);
    }
  },
};

export const continuityOperations: Operation[] = [task_context, action_propose];
