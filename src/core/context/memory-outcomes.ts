/**
 * What the agent says about a memory gbrain pushed to it: it used it, already
 * knew it, it changed nothing, or it is outdated.
 *
 * A delivery that asks carries one random id (`mem_…`), made before the block
 * is sent and stored on each of its context_volunteer_events rows with the
 * client it went to. A report fills `outcome` on those rows and does nothing
 * else: no page, fact or ranking weight reads it. A row without an outcome is
 * unknown, never "no change".
 *
 * Every report that names nothing the caller may report on gets one identical
 * refusal: an unknown id, another client's or session's id, a deleted page, a
 * page that is now private, a source the caller cannot read.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { pageEligibleSql } from '../eligibility/sql.ts';
import { resolveReadEligibility } from '../eligibility/policy.ts';
import { opError, OperationError, type OperationContext } from '../ops/contract.ts';
import { requestSourceScope } from '../ops/search-source-scope.ts';
import { isReadOnlyEngine } from '../read-only-state.ts';
import { appliesRemoteReadPolicy, currentCallerAccess, privatePagesFilterForCaller, resolveExcludePrivatePages } from '../search/private-visibility.ts';
import type { VolunteerUsageStats } from './volunteer.ts';
import { awaitPendingVolunteerEventWrites } from './volunteer-events.ts';

export const MEMORY_OUTCOMES = ['used', 'knew', 'no_change', 'outdated'] as const;
export type MemoryOutcome = (typeof MEMORY_OUTCOMES)[number];

export const MEMORY_OUTCOMES_KEY = 'context.memory_outcomes';
export const DELIVERY_ID_RE = /^mem_[0-9a-hjkmnp-tv-z]{10}$/;
const DOCS = 'docs/guides/push-context.md#did-it-help';
const ID_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const SESSION_SUFFIX_RE = /\|s:([0-9a-f]{16})$/;
const OUTDATED_LISTED = 10;

export function mintDeliveryId(): string {
  return `mem_${[...randomBytes(10)].map(b => ID_ALPHABET[b % 32]).join('')}`;
}

/** On unless the owner turned it off. */
export async function memoryOutcomesEnabled(engine: Pick<BrainEngine, 'getConfig'>): Promise<boolean> {
  const raw = (await engine.getConfig(MEMORY_OUTCOMES_KEY))?.trim().toLowerCase();
  return raw === undefined || !['false', '0', 'off', 'no'].includes(raw);
}

type Caller = Pick<OperationContext, 'auth' | 'sessionId'>;

const sessionHash = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 16);
const callerClient = (ctx: Caller) => (ctx.auth?.clientId ? `client:${ctx.auth.clientId}` : 'local');

/** Who a delivery went to, as stored in `client_id`: the client, and its transport session when it names one. */
export function deliveryOwner(ctx: Caller): string {
  return `${callerClient(ctx)}${ctx.sessionId ? `|s:${sessionHash(ctx.sessionId)}` : ''}`;
}

/** Same client; and the same session whenever both the delivery and the report name one. */
function ownsDelivery(ctx: Caller, stored: string | null): boolean {
  if (!stored) return false;
  const session = SESSION_SUFFIX_RE.exec(stored)?.[1];
  if ((session ? stored.slice(0, -(session.length + 3)) : stored) !== callerClient(ctx)) return false;
  return !session || !ctx.sessionId || session === sessionHash(ctx.sessionId);
}

/** The delivery id to stamp on a block going to this caller, or null when it is not asked: switched off, or it could not report. */
export async function deliveryIdFor(ctx: OperationContext): Promise<string | null> {
  if (isReadOnlyEngine(ctx.engine) || currentCallerAccess().actor) return null;
  if (ctx.remote !== false && ctx.isCallable?.('memory_outcome') !== true) return null;
  try {
    return await memoryOutcomesEnabled(ctx.engine) ? mintDeliveryId() : null;
  } catch { // silent-read-ok: asking is optional, so a failed config read never costs the caller its memories
    return null;
  }
}

/** The one line that asks. A block with a single entry needs no `ref`. */
export function outcomeLine(id: string, entries: number, cli: boolean): string {
  const ref = entries > 1;
  return cli
    ? `When done, report once if you can: gbrain memory-outcome ${id} <used|knew|no_change|outdated>${ref ? ' <slug>' : ''}. No answer is fine.`
    : `When done, report once if you can: memory_outcome {id: "${id}", outcome: "used" | "knew" | "no_change" | "outdated"${ref ? ', ref: "<slug>"' : ''}}. No answer is fine.`;
}

export interface OutcomeReceipt {
  recorded: Array<{ ref: string; outcome: MemoryOutcome }>;
  note: string;
}

interface DeliveryRow { id: string | number; source_id: string; slug: string; client_id: string | null; readable: boolean }

function notReportable() {
  return opError('memory_outcome_not_found', 'This connection has no memory with that id and ref to report on.',
    'Copy the id and the slug from the block the memory came in. If they match, skip the report: it is optional.', { docs: `${DOCS}` });
}

/** The predicate over `pages p` for a page this caller can read now. */
async function readablePageSql(ctx: OperationContext): Promise<string> {
  const eligible = pageEligibleSql('p', await resolveReadEligibility(ctx));
  const visible = await resolveExcludePrivatePages(ctx.engine, ctx.remote) ? ` AND ${privatePagesFilterForCaller('p')}` : '';
  return `(p.deleted_at IS NULL AND ${eligible}${visible})`;
}

async function sourceReadable(ctx: OperationContext, sourceId: string): Promise<boolean> {
  try {
    await requestSourceScope(ctx, undefined, [sourceId]);
    return true;
  } catch (err) {
    if (err instanceof OperationError) return false;
    throw err;
  }
}

export async function recordMemoryOutcome(
  ctx: OperationContext,
  input: { id: unknown; outcome: unknown; ref?: unknown },
): Promise<OutcomeReceipt> {
  if (!await memoryOutcomesEnabled(ctx.engine)) {
    throw opError('memory_outcomes_off', `Reports on pushed memories are off on this brain (${MEMORY_OUTCOMES_KEY}=false), so nothing was recorded.`,
      'Skip the report. Only the brain owner can turn it on, on the brain host.', { docs: DOCS });
  }
  const outcome = MEMORY_OUTCOMES.find(o => o === input.outcome);
  if (!outcome) {
    throw opError('invalid_params', `outcome must be one of ${MEMORY_OUTCOMES.join(', ')}.`,
      'Pass used, knew, no_change or outdated. If none fits, skip the report.');
  }
  const id = typeof input.id === 'string' ? input.id.trim().toLowerCase() : '';
  const ref = typeof input.ref === 'string' ? input.ref.trim() : '';
  if (!DELIVERY_ID_RE.test(id)) throw notReportable();

  await awaitPendingVolunteerEventWrites(2_000);
  const rows = (await ctx.engine.executeRaw<DeliveryRow>(
    `SELECT e.id, e.source_id, e.slug, e.client_id,
            EXISTS (SELECT 1 FROM pages p WHERE p.source_id = e.source_id AND p.slug = e.slug AND ${await readablePageSql(ctx)}) AS readable
       FROM context_volunteer_events e
      WHERE e.delivery_id = $1 AND e.fact_id IS NULL
      ORDER BY e.id`, [id])).filter(r => ownsDelivery(ctx, r.client_id));
  const sources = new Map<string, boolean>();
  for (const { source_id } of rows) if (!sources.has(source_id)) sources.set(source_id, await sourceReadable(ctx, source_id));
  const matches = rows.filter(r => r.readable && sources.get(r.source_id) && (!ref || r.slug === ref || `${r.source_id}:${r.slug}` === ref));
  if (!matches.length) throw notReportable();
  if (ref && matches.length > 1) {
    throw opError('invalid_params', `"${ref}" names more than one entry in that block.`, 'Pass ref as source:slug, for example default:people/alice-example.');
  }
  if (!ref && rows.length > 1 && (outcome === 'used' || outcome === 'outdated')) {
    throw opError('invalid_params', `That block held several entries, so ${outcome} needs a ref.`,
      'Pass ref with the slug of the entry you mean. knew and no_change may cover the whole block.');
  }
  const updated = await ctx.engine.executeRaw<{ source_id: string; slug: string }>(
    `UPDATE context_volunteer_events SET outcome = $2, outcome_at = now() WHERE id = ANY($1::bigint[]) RETURNING source_id, slug`,
    [matches.map(r => String(r.id)), outcome]);
  if (!updated.length) throw notReportable();
  return {
    recorded: updated.map(r => ({ ref: `${r.source_id}:${r.slug}`, outcome })),
    note: outcome === 'outdated'
      ? 'Recorded as your report. The memory itself is unchanged: if you know what is true now, correct it with `correct` or `remember`, or edit the page.'
      : 'Recorded as your report. Nothing else changed.',
  };
}

export interface OutcomeCounts {
  /** Entries pushed in the window. */
  delivered: number;
  /** Of those, entries whose block asked for a report. */
  asked: number;
  answered: number;
  /** Asked and not answered. Never counted as `no_change`. */
  unknown: number;
  used: number;
  knew: number;
  no_change: number;
  outdated: number;
  /** The page was opened after delivery: approximate, measured apart from the agent's own report. */
  opened_later: number;
}

export interface MemoryOutcomeStats extends OutcomeCounts {
  note: string;
  by_arm: Array<OutcomeCounts & { match_arm: string; channel: string; kind: 'page' | 'fact' }>;
  /** The newest entries an agent called outdated. A report is evidence, not a correction. */
  reported_outdated: Array<{ ref: string; reported_at: string }>;
}

export const OUTCOME_STATS_NOTE =
  'the agent\'s own report. "unknown" was asked and never answered; it is not "no change". "opened_later" is approximate and counted separately.';

const COUNT_FIELDS = ['delivered', 'asked', 'answered', 'unknown', 'used', 'knew', 'no_change', 'outdated', 'opened_later'] as const;

/**
 * Outcome counts over the last `days` days. A caller under the remote read
 * policy gets counts over the pages it can read, and its opened-later figures
 * are recounted over the same rows, so the two can't be subtracted to learn
 * that a hidden page was pushed.
 */
export async function withMemoryOutcomeStats(
  ctx: OperationContext,
  sourceIds: string[],
  usage: VolunteerUsageStats,
): Promise<VolunteerUsageStats & { outcomes: MemoryOutcomeStats }> {
  const restricted = appliesRemoteReadPolicy(ctx.remote);
  const readable = await readablePageSql(ctx);
  const scope = `e.source_id = ANY($1::text[]) AND e.volunteered_at > now() - ($2 || ' days')::interval`;
  const params = [sourceIds, String(usage.days)];
  const rows = await ctx.engine.executeRaw<Record<string, string | number>>(
    `SELECT e.match_arm, e.channel, CASE WHEN e.fact_id IS NULL THEN 'page' ELSE 'fact' END AS kind,
            count(*)::int AS delivered,
            count(e.delivery_id)::int AS asked,
            count(e.outcome)::int AS answered,
            (count(e.delivery_id) - count(e.outcome))::int AS unknown,
            count(*) FILTER (WHERE e.outcome = 'used')::int AS used,
            count(*) FILTER (WHERE e.outcome = 'knew')::int AS knew,
            count(*) FILTER (WHERE e.outcome = 'no_change')::int AS no_change,
            count(*) FILTER (WHERE e.outcome = 'outdated')::int AS outdated,
            count(*) FILTER (WHERE GREATEST(p.last_retrieved_at, r.last_retrieved_at) > e.volunteered_at)::int AS opened_later
       FROM context_volunteer_events e
       LEFT JOIN pages p ON p.source_id = e.source_id AND p.slug = e.slug AND p.deleted_at IS NULL
       LEFT JOIN page_retrievals r ON r.page_id = p.id
      WHERE ${scope}${restricted ? ` AND p.id IS NOT NULL AND ${readable}` : ''}
      GROUP BY 1, 2, 3
      ORDER BY 1, 2, 3`, params);
  const outdated = await ctx.engine.executeRaw<{ source_id: string; slug: string; outcome_at: string | Date }>(
    `SELECT e.source_id, e.slug, max(e.outcome_at) AS outcome_at
       FROM context_volunteer_events e
       JOIN pages p ON p.source_id = e.source_id AND p.slug = e.slug
      WHERE ${scope} AND e.outcome = 'outdated' AND ${readable}
      GROUP BY e.source_id, e.slug
      ORDER BY max(e.outcome_at) DESC
      LIMIT ${OUTDATED_LISTED}`, params);
  const by_arm = rows.map(r => ({
    match_arm: String(r.match_arm), channel: String(r.channel), kind: r.kind === 'fact' ? 'fact' as const : 'page' as const,
    ...Object.fromEntries(COUNT_FIELDS.map(f => [f, Number(r[f])])) as unknown as OutcomeCounts,
  }));
  const total = Object.fromEntries(COUNT_FIELDS.map(f => [f, by_arm.reduce((s, a) => s + a[f], 0)])) as unknown as OutcomeCounts;
  return {
    ...usage,
    ...(restricted ? recountedUsage(by_arm) : {}),
    outcomes: {
      note: OUTCOME_STATS_NOTE, ...total, by_arm,
      reported_outdated: outdated.map(r => ({ ref: `${r.source_id}:${r.slug}`, reported_at: new Date(r.outcome_at).toISOString() })),
    },
  };
}

function recountedUsage(rows: MemoryOutcomeStats['by_arm']): Pick<VolunteerUsageStats, 'total_volunteered' | 'total_used' | 'by_arm'> {
  const pages = rows.filter(r => r.kind === 'page');
  return {
    total_volunteered: pages.reduce((s, r) => s + r.delivered, 0),
    total_used: pages.reduce((s, r) => s + r.opened_later, 0),
    by_arm: pages.map(r => ({
      match_arm: r.match_arm, channel: r.channel, volunteered: r.delivered, used: r.opened_later,
      precision: r.delivered > 0 ? Number((r.opened_later / r.delivered).toFixed(3)) : 0,
    })),
  };
}

/** The outcome lines of `gbrain volunteer-context --stats`. */
export function formatOutcomeStats(o: MemoryOutcomeStats): string[] {
  const line = (c: OutcomeCounts) => `${c.delivered} delivered, ${c.asked} asked, ${c.answered} answered, ${c.unknown} unknown`
    + (c.answered ? `; ${c.used} used, ${c.knew} already knew, ${c.no_change} no change, ${c.outdated} outdated` : '');
  return [
    `outcomes (${o.note})`,
    `  total: ${line(o)}`,
    ...o.by_arm.map(a => `  ${a.match_arm}/${a.channel}${a.kind === 'fact' ? ' (facts)' : ''}: ${line(a)}`),
    ...(o.reported_outdated.length ? [`  reported outdated: ${o.reported_outdated.map(r => `${r.ref} (${r.reported_at.slice(0, 10)})`).join(', ')}`] : []),
  ];
}
