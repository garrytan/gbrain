/**
 * Things that arrive from outside: alerts and messages.
 *
 * Neither is trusted. An alert Postgres contradicts is kept as a finding and
 * refused. A message is kept until someone turns it into work, and a coalesced
 * alert about several messages is only a hint: it never stands in for one.
 *
 * Message ids are unsigned 64-bit decimal strings and stay strings throughout.
 * The saved position follows the order messages arrived, never the ids.
 */
import { advanceInboxCursor, selectNextInboxPosition } from '../engine-sql/work-graph-findings.ts';
import {
  insertWorkEvent,
  insertWorkEventOnce,
  selectWorkAlertByKey,
  selectWorkEventByIdempotencyKey,
  type WorkGraphSqlExec,
} from '../engine-sql/work-graph.ts';
import { createWork, limitsFor, lockWork, lockWorkForAlert, mayOpen, permitCreate, type UnresolvedWork, type WorkHandle } from './access.ts';
import { DEFAULT_PICKUP_GRACE_SECONDS } from './routing.ts';
import {
  isProjectCoordinator,
  joinKey,
  optionalText,
  parseJsonObject,
  requireText,
  WorkGraphError,
  zeroDisclosureError,
  type WorkPrincipal,
} from './types.ts';

export interface WakeContext {
  projectId: string;
  objectiveId: string;
  revision: number;
  eventId: string;
  eventKind: string;
  observedIso: string;
}

export const MESSAGE_EVENT_KINDS: readonly string[] = ['inbound_message', 'message_alert', 'message_handled'];
export const CLAIMED_TRANSITIONS = ['closed', 'merged', 'pr_opened'] as const;

const MESSAGE_ID_RE = /^[1-9][0-9]{0,19}$/;
const MAX_MESSAGE_ID = 18_446_744_073_709_551_615n;

function requireMessageId(args: Record<string, unknown>, key: string): string {
  const val = args[key];
  if (typeof val !== 'string' || !MESSAGE_ID_RE.test(val) || BigInt(val) > MAX_MESSAGE_ID) {
    throw new WorkGraphError('ERR_INVALID_MESSAGE_ID', `${key} must be a string holding a decimal number from 1 to ${MAX_MESSAGE_ID}, with no sign, spaces or leading zeros.`);
  }
  return val;
}

function contradiction(work: WorkHandle | UnresolvedWork, transition: string, revision: number | null): string | null {
  if (!work.resolved) return 'objective_not_found';
  const obj = work.row;
  if (obj.state === 'verified_closed') return 'already_closed';
  if (transition !== 'pr_opened') return 'postgres_holds_it_open';
  if (revision === null) return 'claimed_revision_unknown';
  return revision === Number(obj.revision) ? null : 'claimed_revision_is_not_current';
}

/**
 * A refused alert still has to be stored, so its refusal is returned for the
 * caller to throw once the transaction has committed. Unknown work and another
 * project's work leave the same row and the same reply.
 */
export async function handleExternalAlert(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
  ctx: WakeContext,
): Promise<Record<string, unknown> | WorkGraphError> {
  const limits = limitsFor(principal, ctx.projectId);
  const alertId = requireText(args, 'alert_id');
  const transition = requireText(args, 'claimed_transition');
  if (!CLAIMED_TRANSITIONS.some((t) => t === transition)) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', `claimed_transition must be one of ${CLAIMED_TRANSITIONS.join(', ')}.`);
  }
  const claimedRevision = args.claimed_revision ?? null;
  if (claimedRevision !== null && (typeof claimedRevision !== 'number' || !Number.isSafeInteger(claimedRevision))) {
    throw new WorkGraphError('ERR_ADMIN_ACTION_DENIED', 'claimed_revision must be an integer or null.');
  }

  const target = await lockWorkForAlert(tx, principal, ctx.projectId, ctx.objectiveId);
  const refusal = (storedObjectiveId: string | null) => target.resolved && storedObjectiveId === target.objective_id
    ? new WorkGraphError('ERR_IMPOSSIBLE_EVENT', 'Postgres contradicts this alert. It was recorded for review and changed nothing.')
    : zeroDisclosureError();

  // A login with narrower limits keeps its alerts apart: a shared id would tell it about work it cannot see, or let it block that alert.
  const names = JSON.stringify([principal.isolation_domains.toSorted(), principal.task_id, principal.objective_id]);
  const alertKey = [ctx.projectId, ...(limits.narrowed ? [names] : []), alertId];
  const impossibleKey = joinKey('impossible', ...alertKey);
  const confirmedKey = joinKey('alert', ...alertKey);
  const priorImpossible = (await selectWorkAlertByKey(tx, target, impossibleKey))[0];
  if (priorImpossible) return refusal(priorImpossible.objective_id);
  const priorConfirmed = (await selectWorkAlertByKey(tx, target, confirmedKey))[0];
  if (priorConfirmed) {
    if (!target.resolved || priorConfirmed.objective_id !== target.objective_id) return zeroDisclosureError();
    return { ...parseJsonObject(priorConfirmed.result_json), duplicate_suppressed: true };
  }

  const reason = contradiction(target, transition, claimedRevision);
  const payload = { alert_id: alertId, claimed_transition: transition, claimed_revision: claimedRevision };
  if (reason !== null || !target.resolved) {
    await insertWorkEventOnce(tx, target, [
      ctx.eventId, impossibleKey, ctx.revision,
      'impossible_event', principal.principal_id, null, null, null, null, null, false,
      JSON.stringify({ ...payload, reason }), null, ctx.observedIso,
    ]);
    return refusal(target.objective_id);
  }
  const obj = target.row;
  const result = {
    ok: true,
    objective_id: obj.objective_id,
    project_id: ctx.projectId,
    revision: Number(obj.revision),
    event_kind: ctx.eventKind,
    alert_id: alertId,
    duplicate_suppressed: false,
  };
  await insertWorkEvent(tx, target, [
    ctx.eventId, confirmedKey, Number(obj.revision),
    'external_alert_confirmed', principal.principal_id, obj.worker_operation_id,
    obj.state, obj.state, Number(obj.state_rank), Number(obj.state_rank), false,
    JSON.stringify(payload), JSON.stringify(result), ctx.observedIso,
  ]);
  return result;
}

/** Every check and write runs under the objective's row lock, so positions are gapless and a message is handled once. */
export async function handleMessageEvent(
  tx: WorkGraphSqlExec,
  principal: WorkPrincipal,
  args: Record<string, unknown>,
  ctx: WakeContext,
): Promise<Record<string, unknown>> {
  const messageId = requireMessageId(args, ctx.eventKind === 'message_alert' ? 'preview_message_id' : 'message_id');
  const work = await lockWork(tx, principal, ctx.projectId, ctx.objectiveId);
  const obj = work.row;
  const isLead = isProjectCoordinator(principal, ctx.projectId);
  if (!isLead && (ctx.eventKind === 'message_handled' || principal.role !== 'observer')) {
    throw new WorkGraphError('ERR_SCOPE_DENIED', ctx.eventKind === 'message_handled'
      ? 'Only a captain or liaison may handle messages.'
      : 'Only an observer, captain or liaison may record messages.');
  }

  const record = async (key: string, facts: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const result = {
      ok: true, objective_id: obj.objective_id, project_id: obj.project_id, revision: Number(obj.revision),
      event_kind: ctx.eventKind, ...facts, duplicate_suppressed: false,
    };
    await insertWorkEvent(tx, work, [
      ctx.eventId, key, Number(obj.revision),
      ctx.eventKind, principal.principal_id, obj.worker_operation_id,
      obj.state, obj.state, Number(obj.state_rank), Number(obj.state_rank), false,
      JSON.stringify(facts), JSON.stringify(result), ctx.observedIso,
    ]);
    return result;
  };
  const prior = async (key: string): Promise<Record<string, unknown> | null> => {
    const row = (await selectWorkEventByIdempotencyKey(tx, work, key))[0];
    return row ? { ...parseJsonObject(row.result_json), duplicate_suppressed: true } : null;
  };

  if (ctx.eventKind === 'message_alert') {
    const alertId = requireText(args, 'alert_id');
    const key = joinKey('message-alert', obj.objective_id, alertId);
    return await prior(key) ?? record(key, { alert_id: alertId, preview_message_id: messageId });
  }
  const inboxKey = `inbox:${obj.objective_id}:${messageId}`;
  if (ctx.eventKind === 'inbound_message') {
    return await prior(inboxKey) ?? record(inboxKey, { message_id: messageId, position: await selectNextInboxPosition(tx, work) });
  }

  const handledKey = `message:${obj.objective_id}:${messageId}`;
  const already = await prior(handledKey);
  if (already) {
    const { follow_up_objective_id: followUp, ...rest } = already;
    return typeof followUp === 'string' && await mayOpen(tx, principal, work, followUp) ? already : rest;
  }
  const arrived = (await selectWorkEventByIdempotencyKey(tx, work, inboxKey))[0];
  if (!arrived) throw zeroDisclosureError();
  if (ctx.revision < Number(obj.revision)) {
    throw new WorkGraphError('ERR_STALE_REVISION', `Stale revision ${ctx.revision} < current ${obj.revision}.`);
  }
  const permit = await permitCreate(tx, principal, { objective_id: optionalText(args, 'follow_up_objective_id') }, { project_id: obj.project_id, isolation_domain: obj.isolation_domain }, obj.task_id);
  const created = await createWork(tx, permit, {
    decisionContext: JSON.stringify({ title: `Follow up on message ${messageId}`, message_id: messageId }),
    nextActionOwner: permit.owner_principal,
    pickupGraceSeconds: DEFAULT_PICKUP_GRACE_SECONDS,
  });
  if (!created) throw zeroDisclosureError();
  const handled = await record(handledKey, {
    message_id: messageId,
    position: Number(parseJsonObject(arrived.payload_json).position),
    follow_up_objective_id: created.objective_id,
  });
  await advanceInboxCursor(tx, work);
  return handled;
}
