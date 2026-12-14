/**
 * Typed claims on saved facts (GBRA-216 PR B): the four optional claim
 * columns (claim_metric, claim_value, claim_unit, claim_period) a remember
 * call may set, validated by the facts-fence parser itself, and the as-of
 * bucket two claims share when they state the same figure.
 *
 * Validation is the fence codec as the oracle (the adoptableClaim pattern): a
 * value is accepted only when a fence row carrying it renders and parses back
 * to the same value, so a claim saved through remember reads back identically
 * from the entity page's facts fence on every brain. The period string is
 * free-form there, so no period list is enforced here.
 *
 * As-of bucket: a claim's valid_from day in UTC, or its ISO week, month,
 * quarter or year when claim_period names that cadence. Two values in one
 * bucket disagree; values in different buckets are history.
 */
import type { NewFact } from '../engine.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { parseFactsFence, parseNumericCell, renderFactsTable, type ParsedFact } from '../facts-fence.ts';
import { facetOfMetric, PROFILE_METRIC_PREFIX, PROFILE_METRIC_SQL_PATTERN } from '../profile/facets.ts';

/**
 * v0.35.4 (D-ENG-4) — normalized metric vocabulary.
 *
 * Seed map for common founder/company metrics. Free-text labels normalize
 * to lowercase snake_case so trajectory queries don't fragment across
 * capitalization variants. Unknown labels still pass through (lowercased
 * + spaces → underscores) so the user can author arbitrary metrics
 * without a code change. Exported so tests can pin the map.
 */
export const METRIC_NORMALIZATION_MAP: ReadonlyMap<string, string> = new Map([
  // Revenue / financial
  ['mrr', 'mrr'],
  ['monthly recurring revenue', 'mrr'],
  ['arr', 'arr'],
  ['annual recurring revenue', 'arr'],
  ['revenue', 'revenue'],
  ['burn', 'burn_rate'],
  ['burn rate', 'burn_rate'],
  ['runway', 'runway'],
  ['cash', 'cash'],
  ['gross margin', 'gross_margin'],
  // Funding
  ['fundraise', 'fundraise'],
  ['raise', 'fundraise'],
  // People
  ['headcount', 'headcount'],
  ['team size', 'team_size'],
  ['team', 'team_size'],
  // Users / engagement
  ['users', 'users'],
  ['mau', 'mau'],
  ['monthly active users', 'mau'],
  ['dau', 'dau'],
  ['daily active users', 'dau'],
  ['churn', 'churn_rate'],
  ['churn rate', 'churn_rate'],
  // Unit economics
  ['cac', 'cac'],
  ['ltv', 'ltv'],
]);

/**
 * Normalize a free-text metric label to lowercase snake_case. Known
 * labels (seed map above) map to canonical names; unknown labels are
 * lowercased + whitespace-collapsed → underscores. Returns undefined for
 * empty / whitespace-only input so the caller can treat it as "no
 * metric set" without an extra null check.
 */
const SNAKE_METRIC_ALIASES: ReadonlyMap<string, string> = new Map(
  [...METRIC_NORMALIZATION_MAP]
    .map(([label, metric]) => [label.replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, ''), metric] as const)
    .filter(([snake, metric]) => snake !== metric),
);

export function normalizeMetricLabel(raw: string | undefined | null): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;
  // Lane 3 P1: a profile.<facet> metric with a valid facet (profile/facets.ts) is kept as written; any other profile.* label normalizes as before.
  const facet = facetOfMetric(trimmed);
  if (facet) return PROFILE_METRIC_PREFIX + facet;
  const seed = METRIC_NORMALIZATION_MAP.get(trimmed);
  if (seed) return seed;
  // Collapse runs of whitespace to single underscore, strip non-alphanumeric
  // edges, then re-check the alias table so normalization is idempotent.
  const cleaned = trimmed.replace(/\s+/g, '_').replace(/[^a-z0-9_]/g, '');
  return SNAKE_METRIC_ALIASES.get(cleaned) ?? cleaned;
}

export function canonicalMetricLabel(raw: string | undefined | null): string | null {
  return normalizeMetricLabel(raw) || raw?.trim().toLowerCase() || null;
}

const METRIC_ALIASES_SQL = [...SNAKE_METRIC_ALIASES]
  .map(([label, metric]) => `WHEN '${label}' THEN '${metric}'`).join(' ');
const UNICODE_WS_SQL = "E'[\\t\\n\\r\\f\\013\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000\\ufeff]'";

export function canonicalMetricSql(col: string): string {
  const label = `lower(btrim(regexp_replace(${col}, ${UNICODE_WS_SQL}, ' ', 'g')))`;
  const cleaned = `regexp_replace(regexp_replace(${label}, ' +', '_', 'g'), '[^a-z0-9_]', '', 'g')`;
  return `(CASE WHEN ${col} IS NULL THEN NULL
    WHEN ${label} ~ '${PROFILE_METRIC_SQL_PATTERN}' THEN regexp_replace(${label}, ' +', '', 'g')
    ELSE COALESCE(NULLIF(CASE ${cleaned} ${METRIC_ALIASES_SQL} ELSE ${cleaned} END, ''), NULLIF(${label}, ''))
  END)`;
}

export const CLAIM_PARAM_KEYS = ['claim_metric', 'claim_value', 'claim_unit', 'claim_period'] as const;
export type ClaimParamKey = typeof CLAIM_PARAM_KEYS[number];

export interface TypedClaim { claim_metric: string; claim_value: number | null; claim_unit: string | null; claim_period: string | null }
type ClaimColumns = Pick<NewFact, ClaimParamKey>;
interface ClaimRow { claim_metric?: string | null; claim_value?: number | string | null; claim_unit?: string | null; claim_period?: string | null }

const STRING_COLUMNS = { claim_metric: 'claimMetric', claim_unit: 'claimUnit', claim_period: 'claimPeriod' } as const;

function parsedRow(cells: Partial<Pick<ParsedFact, 'claimMetric' | 'claimValue' | 'claimUnit' | 'claimPeriod'>>): ParsedFact | null {
  const row: ParsedFact = { rowNum: 1, claim: 'claim', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', active: true, ...cells };
  const parsed = parseFactsFence(renderFactsTable([row]));
  return parsed.warnings.length || parsed.facts.length !== 1 ? null : parsed.facts[0]!;
}

/** The string a fence cell stores for value, or null when the cell would not read back as it. */
function fenceString(key: keyof typeof STRING_COLUMNS, value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  return parsedRow({ [STRING_COLUMNS[key]]: trimmed })?.[STRING_COLUMNS[key]] === trimmed ? trimmed : null;
}

function fenceNumber(value: number): boolean {
  return Number.isFinite(value) && parsedRow({ claimValue: value })?.claimValue === value;
}

/**
 * The claim a call sets, or null when it sets none. Throws invalid_params
 * naming every bad key, with the corrected call (bad keys fixed where the
 * fence parser would read them, removed otherwise) as its fix.
 */
export function parseClaimParams(p: Record<string, unknown>, tool = 'remember'): TypedClaim | null {
  if (CLAIM_PARAM_KEYS.every(key => p[key] === undefined || p[key] === null)) return null;
  const problems: string[] = [];
  const corrected: Record<string, unknown> = {};
  for (const key of ['claim_metric', 'claim_unit', 'claim_period'] as const) {
    const raw = p[key];
    if (raw === undefined || raw === null) continue;
    const ok = typeof raw === 'string' ? fenceString(key, raw) : null;
    if (ok !== null) { corrected[key] = ok; continue; }
    problems.push(key + ' must be a non-empty string');
    const fixed = typeof raw === 'string' || typeof raw === 'number' ? fenceString(key, String(raw).replace(/<br\s*\/?>|\s+/gi, ' ')) : null;
    if (fixed !== null) corrected[key] = fixed;
  }
  const value = p.claim_value;
  if (value !== undefined && value !== null) {
    if (typeof value === 'number' && fenceNumber(value)) corrected.claim_value = value;
    else {
      problems.push('claim_value must be a finite number');
      const fixed = typeof value === 'string' ? parseNumericCell(value) : null;
      if (typeof fixed === 'number' && fenceNumber(fixed)) corrected.claim_value = fixed;
    }
  }
  if (p.claim_metric === undefined || p.claim_metric === null) problems.push('claim_metric is required with claim_value, claim_unit or claim_period');
  if (problems.length) throw claimParamsError(p, problems, corrected, tool);
  return { claim_metric: corrected.claim_metric as string, claim_value: (corrected.claim_value as number | undefined) ?? null,
    claim_unit: (corrected.claim_unit as string | undefined) ?? null, claim_period: (corrected.claim_period as string | undefined) ?? null };
}

function claimParamsError(p: Record<string, unknown>, problems: string[], corrected: Record<string, unknown>, tool: string): OperationError {
  const args: Record<string, unknown> = { ...p };
  delete args.request_id;
  for (const key of CLAIM_PARAM_KEYS) delete args[key];
  const kept = typeof corrected.claim_metric === 'string';
  if (kept) Object.assign(args, corrected);
  return opError('invalid_params', 'Invalid typed claim: ' + problems.join('; ') + '. Nothing was saved.',
    'Pass claim_metric as a short label (e.g. "mrr"), claim_value as a number (e.g. 50000), and optionally claim_unit (e.g. "USD") and claim_period (e.g. "monthly"); or omit all four to save the fact without a typed claim.',
    { fix: { mcp: { tool, arguments: args }, consent: [], actor: 'agent', requires_exclusive: false,
      why: kept ? 'The same call with the claim fields corrected to what the facts fence stores (a field that cannot be corrected is left out).'
        : 'The same call without the typed claim (a claim needs claim_metric); add claim_metric to keep the claim.' } });
}

/** The claim columns a stored row or payload carries, each only when set. */
export function claimColumns(row: ClaimRow | null | undefined): Partial<ClaimColumns> {
  if (!row?.claim_metric) return {};
  return { claim_metric: row.claim_metric,
    ...(row.claim_value !== null && row.claim_value !== undefined ? { claim_value: Number(row.claim_value) } : {}),
    ...(row.claim_unit ? { claim_unit: row.claim_unit } : {}), ...(row.claim_period ? { claim_period: row.claim_period } : {}) };
}

/** The claim a stored row carries, or null. */
export function storedClaim(row: ClaimRow | null | undefined): TypedClaim | null {
  const c = claimColumns(row);
  return c.claim_metric ? { claim_metric: c.claim_metric, claim_value: c.claim_value ?? null, claim_unit: c.claim_unit ?? null, claim_period: c.claim_period ?? null } : null;
}

const CADENCE: Record<string, 'week' | 'month' | 'quarter' | 'year'> = {
  weekly: 'week', monthly: 'month', quarterly: 'quarter', annual: 'year', annually: 'year', yearly: 'year',
};
const SQL_FORMAT = { year: 'YYYY', quarter: 'YYYY-"Q"Q', month: 'YYYY-MM', week: 'IYYY-"W"IW' } as const;
const pad = (n: number): string => String(n).padStart(2, '0');
const pad4 = (n: number): string => String(n).padStart(4, '0');
const utcDay = (y: number, m: number, d: number): Date => {
  const out = new Date(0);
  out.setUTCFullYear(y, m, d);
  out.setUTCHours(0, 0, 0, 0);
  return out;
};

/** The as-of bucket of a claim: its valid_from UTC day, or the ISO week, month, quarter or year its period names. */
export function claimBucket(period: string | null | undefined, validFrom: Date | string): string {
  const at = validFrom instanceof Date ? validFrom : new Date(validFrom);
  const y = at.getUTCFullYear(), m = at.getUTCMonth();
  switch (CADENCE[(period ?? '').trim().toLowerCase()]) {
    case 'year': return pad4(y);
    case 'quarter': return pad4(y) + '-Q' + (Math.floor(m / 3) + 1);
    case 'month': return pad4(y) + '-' + pad(m + 1);
    case 'week': {
      const day = utcDay(y, m, at.getUTCDate());
      day.setUTCDate(day.getUTCDate() + 4 - (day.getUTCDay() || 7));
      const isoYear = day.getUTCFullYear();
      return pad4(isoYear) + '-W' + pad(Math.ceil(((day.getTime() - utcDay(isoYear, 0, 1).getTime()) / 86_400_000 + 1) / 7));
    }
    default: return pad4(y) + '-' + pad(m + 1) + '-' + pad(at.getUTCDate());
  }
}

/** claimBucket in SQL over a facts alias (both engines). */
export function claimBucketSql(alias: string): string {
  return claimBucketForTimestampSql(alias, `COALESCE(${alias}.valid_from, ${alias}.created_at)`);
}

export function claimBucketForPeriodSql(period: string | null | undefined, tsExpr: string): string {
  const cadence = CADENCE[(period ?? '').trim().toLowerCase()];
  const fmt = cadence ? SQL_FORMAT[cadence] : 'YYYY-MM-DD';
  return `to_char((${tsExpr} AT TIME ZONE 'UTC'), '${fmt}')`;
}

export function claimBucketForTimestampSql(alias: string, tsExpr: string): string {
  const period = "lower(btrim(COALESCE(" + alias + ".claim_period, '')))";
  const at = `(${tsExpr} AT TIME ZONE 'UTC')`;
  const whens = (Object.keys(SQL_FORMAT) as Array<keyof typeof SQL_FORMAT>).map(c =>
    "WHEN " + period + " IN (" + Object.keys(CADENCE).filter(k => CADENCE[k] === c).map(k => "'" + k + "'").join(', ') + ") THEN to_char(" + at + ", '" + SQL_FORMAT[c] + "')");
  return "(CASE " + whens.join(' ') + " ELSE to_char(" + at + ", 'YYYY-MM-DD') END)";
}

interface SlotRow { claim_metric?: string | null; claim_unit?: string | null; claim_period?: string | null; valid_from: Date | string | null; created_at?: Date | string | null }

export function matchingClaimOrUntypedSql(slot: SlotRow, bucket: string | null, params: unknown[]): string {
  const metric = params.push(canonicalMetricLabel(slot.claim_metric));
  const unit = params.push(slot.claim_unit ?? null);
  const period = params.push(slot.claim_period ?? null);
  const date = bucket === null ? '' : ` AND ${claimBucketSql('facts')} = $${params.push(bucket)}::text`;
  return ` AND (claim_metric IS NULL OR (${canonicalMetricSql('claim_metric')} = $${metric}::text
    AND claim_unit IS NOT DISTINCT FROM $${unit}::text AND claim_period IS NOT DISTINCT FROM $${period}::text${date}))`;
}

/**
 * Whether two facts state a claim for the same slot: both untyped, or the same
 * metric, unit and period (null-safe) in the same as-of bucket. Write-time
 * supersession never crosses slots, so a typed history point is never retired
 * by another metric's or another date's fact. A claim with no event date
 * (#10288) is as of its save time, as in claimBucketSql; one not yet saved is as of now.
 */
export function sameClaimSlot(a: SlotRow, b: SlotRow): boolean {
  const metricA = canonicalMetricLabel(a.claim_metric);
  const metricB = canonicalMetricLabel(b.claim_metric);
  if (!metricA && !metricB) return true;
  const asOf = (r: SlotRow) => r.valid_from ?? r.created_at ?? new Date();
  return metricA === metricB && (a.claim_unit ?? null) === (b.claim_unit ?? null)
    && (a.claim_period ?? null) === (b.claim_period ?? null) && claimBucket(a.claim_period, asOf(a)) === claimBucket(b.claim_period, asOf(b));
}

export function typedClaimObservationKey(row: {
  id?: number | string | null;
  row_num?: number | string | null;
  claim_metric?: string | null;
  claim_value?: number | string | null;
  claim_unit?: string | null;
  claim_period?: string | null;
  valid_from?: Date | string | null;
  created_at?: Date | string | null;
}): string {
  const metric = canonicalMetricLabel(row.claim_metric);
  if (!metric) return '';
  const val = row.claim_value === undefined || row.claim_value === null ? null : Number(row.claim_value);
  if (row.valid_from == null) {
    const undatedTag = row.id != null ? `undated:id:${row.id}`
      : row.row_num != null ? `undated:row:${row.row_num}`
        : claimBucket(row.claim_period, row.created_at ?? new Date());
    return JSON.stringify([metric, val, row.claim_unit ?? null, row.claim_period ?? null, undatedTag]);
  }
  return JSON.stringify([metric, val, row.claim_unit ?? null, row.claim_period ?? null, claimBucket(row.claim_period, row.valid_from)]);
}
