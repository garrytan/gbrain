import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { configDir } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { digest } from '../persistence/digest.ts';
import { getWorktreeBinding } from '../persistence/ownership.ts';

const reasons = {
  ready: 'The next maintenance pass can inspect this page.',
  idle: 'No eligible page was selected in this window.',
  replay: 'This input already has a result.',
  proposed: 'A private proposal awaits a local decision.',
  accepted: 'A review was recorded.',
  rejected: 'The proposal was rejected without changing the active ideas.',
  complete_zero: 'The editor explicitly found no candidates. Existing history is unchanged.',
  pending: 'Work is queued for maintenance.',
  busy: 'Another maintenance lease is active.',
  disabled: 'Processing is paused by the current profile or maintenance settings.',
  no_transport: 'No editor is connected to this maintenance host. Nothing was sent. The synthetic editor runs only in isolated tests.',
  cancelled: 'Maintenance yielded before the next stage. The next eligible tick can resume the saved work.',
  unsupported: 'This engine or installation does not support private idea processing.',
  schema_mismatch: 'The authorized contract or route does not match this build.',
  grant_missing: 'The required private processing grant is missing, expired or disabled.',
  grant_revoked: 'Processing rights changed. Previous authorization cannot be reused.',
  partial: 'The full input or its current annotation is missing or outside the processing bounds.',
  stale_review: 'The review target, source, assignment or permission changed.',
  invalid_attempt: 'The stage result did not match its request or the contract.',
  invalid_labels: 'The labels do not match the current revision, speaker spans or role dates. Correct the annotation and preview it again.',
  budget: 'The authorized attempt ceiling has been reached.',
  capacity: 'Review or reject pending proposals before starting more private work.',
  mode_switch_blocked: 'Finish outstanding work and resolve possible charges before switching extraction modes.',
  charge_unknown: 'The request may have been sent. A second send could incur a second charge.',
  not_charged: 'The provider confirmed no charge for this attempt. The reservation was released without retrying.',
  reconciled: 'The original reply was verified. Resume without another send.',
  abandoned: 'No resend will occur. The original charge remains uncertain.',
  retry_unavailable: 'The bounded retry is not available for this attempt.',
  invalid_params: 'This request needs a valid target and supported arguments.',
  unexpected: 'The operation did not finish normally. Check status before repeating it.',
} as const;

type Reason = keyof typeof reasons;
const aliases = new Map<string, Reason>([
  ['sent', 'busy'], ['leased', 'busy'], ['held', 'invalid_attempt'], ['stale_grant', 'grant_revoked'],
  ['refused', 'grant_revoked'], ['ineligible', 'grant_missing'], ['stale_attempt', 'stale_review'],
  ['stale_input', 'stale_review'], ['stale_target', 'stale_review'], ['incomplete_input', 'partial'],
  ['generation_overflow', 'partial'], ['lease_lost', 'busy'], ['interrupted', 'busy'],
  ['send_unknown', 'charge_unknown'], ['duplicate_authorized', 'charge_unknown'], ['reconcile_first', 'charge_unknown'],
  ['budget_exhausted', 'budget'], ['daily_limit', 'budget'], ['invalid_response', 'invalid_attempt'],
  ['source_limit', 'budget'], ['phase_limit', 'budget'],
  ['invalid_json', 'invalid_attempt'], ['oversize', 'invalid_attempt'], ['wrong_target', 'invalid_attempt'],
  ['wrong_input', 'invalid_attempt'], ['unknown_route', 'invalid_attempt'], ['duplicate_candidate', 'invalid_attempt'],
  ['permission_denied', 'grant_revoked'], ['revision_conflict', 'stale_review'], ['invalid_assignment', 'stale_review'],
]);

export function outcome(status: string) {
  const reason = Object.hasOwn(reasons, status) ? status as Reason : aliases.get(status) ?? 'unexpected';
  const degraded = !['ready', 'idle', 'replay', 'proposed', 'accepted', 'rejected', 'complete_zero', 'pending', 'reconciled'].includes(reason);
  return { code: `gnosis_${reason}` as const, reason, why: reasons[reason], degraded };
}

export async function workCoverage(engine: BrainEngine, page: number) {
  const [state] = await engine.executeRaw<{
    source_id: string; incarnation: string | null; processing_actor: string | null;
    policy_version: string | bigint | null; grant_id: string | null; grant_enabled: boolean | null;
  }>(
    `SELECT p.source_id,h.incarnation,h.processing_actor,h.policy_version,g.grant_id,g.enabled AS grant_enabled
       FROM pages p LEFT JOIN gnosis_generation_heads h ON h.page_id=p.id LEFT JOIN gnosis_grants g ON g.page_id=p.id
       WHERE p.id=$1`, [page]);
  let activePin: string | null = null;
  if (state?.grant_enabled && state.grant_id && state.processing_actor && state.incarnation) {
    const binding = await getWorktreeBinding(engine, state.source_id);
    activePin = digest([state.grant_id, state.processing_actor, state.incarnation, binding?.worktree_id ?? null,
      binding?.owner_epoch, binding?.topology_generation, state.policy_version]);
  }
  const [row] = await engine.executeRaw<{ total: number; pending: number; blocked: number; zero: number; oldest_seconds: number | null }>(
    `SELECT COUNT(*)::int AS total,
       COUNT(*) FILTER(WHERE w.state IN ('leased','sent','pending','proposed')
         AND ((w.epoch=p.body_change_epoch AND w.revision=p.knowledge_revision AND ($2::text IS NULL OR w.grant_pin=$2))
           OR EXISTS (SELECT 1 FROM gnosis_attempts a WHERE a.work_id=w.id AND a.state IN ('reserved','sent'))))::int AS pending,
       COUNT(*) FILTER(WHERE w.state='held' AND (
         EXISTS (SELECT 1 FROM gnosis_attempts a WHERE a.work_id=w.id
           AND (a.state IN ('reserved','sent') OR (a.state='unknown' AND w.reason='send_unknown')))
         OR ($2::text IS NOT NULL AND w.epoch=p.body_change_epoch AND w.revision=p.knowledge_revision
           AND w.grant_pin=$2 AND COALESCE(w.reason,'') NOT IN ('grant_revoked','stale_grant','stale_target','abandoned','duplicate_authorized'))
       ))::int AS blocked,
       COUNT(*) FILTER(WHERE w.state='complete_zero')::int AS zero,
       EXTRACT(epoch FROM (now()-MIN(w.created_at) FILTER(WHERE w.state IN ('leased','sent','pending','proposed')
         AND ((w.epoch=p.body_change_epoch AND w.revision=p.knowledge_revision AND ($2::text IS NULL OR w.grant_pin=$2))
           OR EXISTS (SELECT 1 FROM gnosis_attempts a WHERE a.work_id=w.id AND a.state IN ('reserved','sent'))))))::int AS oldest_seconds
       FROM gnosis_work w JOIN pages p ON p.id=w.page_id WHERE w.page_id=$1`, [page, activePin]);
  return row;
}

export function maintenanceSummary(status: string, source: string | null, correlation: string,
  coverage?: Awaited<ReturnType<typeof workCoverage>>) {
  const result = outcome(status);
  const degraded = result.degraded || !!coverage?.blocked;
  return { event: 'gnosis_maintenance', source, correlation, ...result, degraded, coverage,
    counts: { [result.code]: 1 }, exit_code: degraded ? 1 : 0 };
}

export async function dormantSummaries(engine: BrainEngine, signal: AbortSignal) {
  if (signal.aborted) return [];
  const [store] = await engine.executeRaw(`SELECT to_regclass('gnosis_profiles') AS installed`);
  if (!store?.installed || signal.aborted) return [];
  const profiles = await engine.executeRaw<{ source: string; enabled: boolean }>(
    `SELECT s.id AS source,f.enabled FROM gnosis_profiles f JOIN sources s ON s.incarnation=f.incarnation
      WHERE NOT s.archived AND s.config->>'gnosis_profile' IS NOT NULL ORDER BY s.id LIMIT 50`);
  if (!profiles.length || signal.aborted) return [];
  const { enabled } = await import('./work.ts');
  const running = await enabled(engine);
  return profiles.map(row => maintenanceSummary(running && row.enabled ? 'no_transport' : 'disabled', row.source, crypto.randomUUID()));
}

export async function inactiveReason(engine: BrainEngine, source: string, marker: unknown) {
  const { profile } = await import('./records.ts');
  const { isSupportedGnosisEngine } = await import('./authority.ts');
  if (marker !== profile) return 'schema_mismatch';
  if (!isSupportedGnosisEngine(engine.kind)) return 'unsupported';
  const [store] = await engine.executeRaw(`SELECT to_regclass('gnosis_profiles') AS installed`);
  if (!store?.installed) return 'unsupported';
  const [row] = await engine.executeRaw<{ enabled: boolean }>(`SELECT f.enabled FROM gnosis_profiles f
    JOIN sources s ON s.incarnation=f.incarnation WHERE s.id=$1 AND NOT s.archived`, [source]);
  const { enabled } = await import('./work.ts');
  return row?.enabled && await enabled(engine) ? 'unsupported' : 'disabled';
}

export function diagnostic(status: string, scope: { source: string; slug: string }, reference?: string) {
  const { code, reason, why } = outcome(status);
  const scopeArgs = ['--source', scope.source, '--slug', scope.slug, '--json'];
  const review = ['gbrain', 'gnosis', 'review', ...scopeArgs];
  const check = reason === 'schema_mismatch' ? ['gbrain', 'gnosis', 'verify', ...scopeArgs]
    : reason === 'charge_unknown' && reference ? ['gbrain', 'gnosis', 'reconcile', reference, ...scopeArgs] : review;
  return { code, why, effects: ['unexpected', 'charge_unknown'].includes(reason) ? 'unknown' : 'no_new_decision',
    fix: { next: reason === 'budget' ? 'wait' : 'run', argv: check, verify: { argv: review } } };
}

export function recordTrace(status: string, id: string) {
  const path = join(configDir(), 'gnosis', 'traces');
  const trace = { version: 1, id, code: outcome(status).code, at: new Date().toISOString() };
  if (!/^[a-f0-9-]{36}$/.test(id)) return;
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const file = join(path, `${id}.json`);
    writeFileSync(file, JSON.stringify(trace), { mode: 0o600, flag: 'wx' });
    return file;
  } catch { return; }
}
