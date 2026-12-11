import type { EngineRawRead } from './cli-reads-ops.ts';
import { renderFragment, sqlFragment, type SqlFragment } from './fragment.ts';
export interface GenerationRepairFilter { runId?: string; since?: string; ownerKey?: string; id?: number }

export interface HeldGenerationListRow {
  id: number | string; source_id: string; owner_key: string; held_reason: string; hold_id: string; input_pin: string | null;
  attempts: number; proposal_bytes: number | null; items: number | null;
}

/** A source id and its incarnation as text. */
export interface SourceIncarnationListRow { id: string; incarnation: string }

const SOURCE_INCARNATIONS_SQL = 'SELECT id, incarnation::text AS incarnation FROM sources WHERE id=ANY($1::text[]) ORDER BY id COLLATE "C"';

const NO_FILTER = sqlFragment``;

const RUN_FILTER = (runId: string) => sqlFragment` AND g.run_id = ${runId}`;

const SINCE_FILTER = (since: string) => sqlFragment` AND g.created_at >= ${since}::timestamptz`;

const OWNER_FILTER = (ownerKey: string) => sqlFragment` AND g.owner_key = ${ownerKey}`;

const ID_FILTER = (id: number) => sqlFragment` AND g.id = ${id}`;

const ZONED_INSTANT = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:Z|([+-])(\d{2})(?::?(\d{2}))?)$/;

const daysIn = (year: number, month: number) =>
  month === 2 ? (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;

export function repairSinceInstant(since: string): string {
  const refuse = () => new Error(`since must be an ISO 8601 instant with a zone, for example 2026-10-01T00:00:00Z: ${JSON.stringify(since)}`);
  const m = ZONED_INSTANT.exec(since);
  if (!m) throw refuse();
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const offsetHours = Number(m[9] ?? 0);
  const offsetMinutes = Number(m[10] ?? 0);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > daysIn(year, month) || hour > 23 || minute > 59 || second > 59
    || offsetHours > 15 || offsetMinutes > 59) throw refuse();
  const offset = (m[8] === '-' ? -1 : 1) * (offsetHours * 60 + offsetMinutes);
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day);
  utc.setUTCHours(hour, minute - offset, second, 0);
  if (utc.getUTCFullYear() < 1 || utc.getUTCFullYear() > 9999) throw refuse();
  return `${utc.toISOString().slice(0, 19)}.${(m[7] ?? '').padEnd(6, '0')}Z`;
}

export function checkedRepairFilter(filter: GenerationRepairFilter): GenerationRepairFilter {
  return filter.since === undefined ? filter : { ...filter, since: repairSinceInstant(filter.since) };
}

function filterFragment(unchecked: GenerationRepairFilter): SqlFragment {
  const filter = checkedRepairFilter(unchecked);
  return sqlFragment`${filter.runId !== undefined ? RUN_FILTER(filter.runId) : NO_FILTER}${filter.since !== undefined ? SINCE_FILTER(filter.since) : NO_FILTER}${
    filter.ownerKey !== undefined ? OWNER_FILTER(filter.ownerKey) : NO_FILTER}${filter.id !== undefined ? ID_FILTER(filter.id) : NO_FILTER}`;
}

const heldList = (sourceIds: readonly string[], kind: string, filter: GenerationRepairFilter) =>
  sqlFragment`SELECT g.id, g.source_id, g.owner_key, g.held_reason, g.hold_id, g.input_pin, g.attempts, g.proposal_bytes, jsonb_array_length(g.proposal) AS items
       FROM derived_generations g WHERE g.source_id = ANY(${sourceIds}::text[]) AND g.kind = ${kind} AND g.state = 'held'${filterFragment(filter)} ORDER BY g.id`;

async function run<R>(raw: EngineRawRead, fragment: SqlFragment): Promise<R[]> {
  const { text, params } = renderFragment(fragment);
  return raw<R>(text, params);
}

export async function listHeldGenerationRows(raw: EngineRawRead, sourceIds: readonly string[], kind: string, filter: GenerationRepairFilter): Promise<HeldGenerationListRow[]> {
  return run<HeldGenerationListRow>(raw, heldList(sourceIds, kind, filter));
}

/** The incarnation of each known source of `sourceIds`, in id order. */
export async function listGenerationSourceIncarnations(raw: EngineRawRead, sourceIds: readonly string[]): Promise<SourceIncarnationListRow[]> {
  return raw<SourceIncarnationListRow>(SOURCE_INCARNATIONS_SQL, [sourceIds]);
}
