/**
 * Bounded Turn-1 <= 2 KB continuity envelope builder & renderer (CF-6),
 * plus #12877 constant silent wire normalization for unauthorized probes.
 */
import { redactCredentialText } from '../creds/redact.ts';
import {
  CONSTANT_SILENT_WIRE_ENVELOPE,
  type ConstantSilentWireEnvelope,
} from '../memory-moment/pre-action-check.ts';
import { neutralizeForPrompt } from '../think/sanitize.ts';
import {
  CONTINUITY_TURN1_MAX_BYTES,
  CONTINUITY_TURN1_SCHEMA,
  type ActionIntent,
  type ContinuityTask,
  type ContinuityTurn1EnvelopeV1,
  type ContinuityTurn1PendingIntent,
  type TaskCorrection,
} from './types.ts';

function cleanPromptText(raw: string, maxChars = 240): string {
  const scrubbed = redactCredentialText(raw, []);
  const sanitized = neutralizeForPrompt(scrubbed).text.replace(/\s+/g, ' ').trim();
  if (sanitized.length <= maxChars) return sanitized;
  return `${sanitized.slice(0, Math.max(0, maxChars - 3))}...`;
}

function cleanStringList(items: readonly string[] | undefined, maxItems = 12, maxChars = 120): string[] {
  if (!items || items.length === 0) return [];
  const out: string[] = [];
  for (const item of items) {
    if (out.length >= maxItems) break;
    const cleaned = cleanPromptText(item, maxChars);
    if (cleaned.length > 0) out.push(cleaned);
  }
  return out;
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  if (maxBytes <= 3) return '';
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8Bytes(text.slice(0, mid)) <= maxBytes - 3) lo = mid;
    else hi = mid - 1;
  }
  return `${text.slice(0, lo)}...`;
}

export function buildContinuityTurn1Envelope(
  task: ContinuityTask,
  corrections: readonly TaskCorrection[],
  intents: readonly ActionIntent[],
  maxBytes: number = CONTINUITY_TURN1_MAX_BYTES,
): ContinuityTurn1EnvelopeV1 {
  const cap = Math.max(256, Math.min(maxBytes, CONTINUITY_TURN1_MAX_BYTES));
  const latest = corrections.length > 0
    ? [...corrections].sort((a, b) => b.correction_seq - a.correction_seq)[0]!
    : null;

  const INTENT_PRIORITY: Record<string, number> = {
    uncertain_reconciling: 0,
    claiming: 1,
    approved: 2,
    proposed: 3,
  };
  const pendingIntents: ContinuityTurn1PendingIntent[] = intents
    .filter((i) => i.state === 'proposed' || i.state === 'approved' || i.state === 'claiming' || i.state === 'uncertain_reconciling')
    .sort((a, b) => (INTENT_PRIORITY[a.state] ?? 9) - (INTENT_PRIORITY[b.state] ?? 9))
    .slice(0, 8)
    .map((i) => ({
      intent_id: i.intent_id,
      op_id: i.op_id,
      state: i.state,
      effect_slot: i.effect_slot,
      approval_expires_at: i.approval_expires_at,
    }));

  const env: ContinuityTurn1EnvelopeV1 = {
    schema: CONTINUITY_TURN1_SCHEMA,
    task_id: task.task_id,
    status: task.status,
    correction_seq: task.correction_seq,
    lease_epoch: task.lease_epoch,
    rule_revision_digest: task.rule_revision_digest,
    summary: cleanPromptText(task.summary || task.title, 220),
    latest_correction: latest
      ? {
          seq: latest.correction_seq,
          summary: cleanPromptText(latest.summary, 220),
          allowed_audiences: cleanStringList(task.constraints.allowed_audiences),
          blocked_audiences: cleanStringList(task.constraints.blocked_audiences),
          required_facts: cleanStringList(task.constraints.required_facts),
          forbidden_stale_facts: cleanStringList(task.constraints.forbidden_stale_facts),
        }
      : (task.constraints.allowed_audiences?.length || task.constraints.blocked_audiences?.length || task.constraints.required_facts?.length || task.constraints.forbidden_stale_facts?.length)
        ? {
            seq: task.correction_seq,
            summary: '',
            allowed_audiences: cleanStringList(task.constraints.allowed_audiences),
            blocked_audiences: cleanStringList(task.constraints.blocked_audiences),
            required_facts: cleanStringList(task.constraints.required_facts),
            forbidden_stale_facts: cleanStringList(task.constraints.forbidden_stale_facts),
          }
        : null,
    pending_intents: pendingIntents,
    truncated: false,
  };

  if (utf8Bytes(JSON.stringify(env)) <= cap) return env;

  env.truncated = true;
  if (env.summary.length > 80) {
    env.summary = truncateUtf8(env.summary, 80);
  }
  if (utf8Bytes(JSON.stringify(env)) <= cap) return env;

  if (env.latest_correction && env.latest_correction.summary.length > 80) {
    env.latest_correction.summary = truncateUtf8(env.latest_correction.summary, 80);
  }
  if (utf8Bytes(JSON.stringify(env)) <= cap) return env;

  while (env.pending_intents.length > 1 && utf8Bytes(JSON.stringify(env)) > cap) {
    env.pending_intents.pop();
  }
  if (utf8Bytes(JSON.stringify(env)) <= cap) return env;

  if (env.latest_correction) {
    env.latest_correction.summary = truncateUtf8(env.latest_correction.summary, 40);
    env.latest_correction.required_facts = env.latest_correction.required_facts.slice(0, 3);
    env.latest_correction.forbidden_stale_facts = env.latest_correction.forbidden_stale_facts.slice(0, 3);
  }
  if (utf8Bytes(JSON.stringify(env)) <= cap) return env;

  env.summary = '';
  if (env.latest_correction) {
    env.latest_correction.summary = '';
  }
  while (env.pending_intents.length > 0 && utf8Bytes(JSON.stringify(env)) > cap) {
    env.pending_intents.pop();
  }
  if (env.latest_correction && utf8Bytes(JSON.stringify(env)) > cap) {
    const c = env.latest_correction;
    const listKeys = ['required_facts', 'forbidden_stale_facts', 'blocked_audiences', 'allowed_audiences'] as const;
    for (const k of listKeys) {
      c[k] = c[k].map((s) => truncateUtf8(s, 48));
    }
    for (const k of listKeys) {
      while (c[k].length > 0 && utf8Bytes(JSON.stringify(env)) > cap) {
        c[k].pop();
      }
    }
    if (utf8Bytes(JSON.stringify(env)) > cap) {
      env.latest_correction = null;
    }
  }
  return env;
}

export function renderContinuityTurn1Block(
  envelope: ContinuityTurn1EnvelopeV1,
  maxBytes: number = CONTINUITY_TURN1_MAX_BYTES,
): string {
  const cap = Math.max(256, Math.min(maxBytes, CONTINUITY_TURN1_MAX_BYTES));
  const lines: string[] = [
    `[gbrain continuity:v1 task=${envelope.task_id} status=${envelope.status} seq=${envelope.correction_seq} epoch=${envelope.lease_epoch} digest=${envelope.rule_revision_digest}]`,
  ];
  if (envelope.summary) {
    lines.push(`Task: ${envelope.summary}`);
  }
  if (envelope.latest_correction) {
    const c = envelope.latest_correction;
    if (c.summary) lines.push(`Correction #${c.seq}: ${c.summary}`);
    if (c.allowed_audiences.length > 0) lines.push(`Allowed audiences: ${c.allowed_audiences.join(', ')}`);
    if (c.blocked_audiences.length > 0) lines.push(`Blocked audiences: ${c.blocked_audiences.join(', ')}`);
    if (c.required_facts.length > 0) lines.push(`Required facts: ${c.required_facts.join(' | ')}`);
    if (c.forbidden_stale_facts.length > 0) lines.push(`Forbidden stale facts: ${c.forbidden_stale_facts.join(' | ')}`);
  }
  for (const intent of envelope.pending_intents) {
    lines.push(`Intent ${intent.intent_id} (op=${intent.op_id}, state=${intent.state}, slot=${intent.effect_slot}${intent.approval_expires_at ? `, expires=${intent.approval_expires_at}` : ''})`);
  }
  lines.push('Policy: Call task_context before acting; worker MCP may only propose via action_propose (owner approves/executes).');

  let rendered = lines.join('\n');
  if (utf8Bytes(rendered) <= cap) return rendered;
  rendered = truncateUtf8(rendered, cap);
  return rendered;
}

export function formatUnauthorizedSilentWireResponse(): Readonly<ConstantSilentWireEnvelope> {
  return CONSTANT_SILENT_WIRE_ENVELOPE;
}

export { CONSTANT_SILENT_WIRE_ENVELOPE };
