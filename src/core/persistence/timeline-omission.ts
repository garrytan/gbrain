/**
 * #5969 (D3): a put_page / put_pages body that leaves out the page's Timeline
 * section. The section's presence is read from the content as the caller sent
 * it, before any normalization: `splitBody` returns an empty timeline both for
 * an omission and for a present-but-empty section, and the bare-heading
 * recognizer needs a dated bullet, so the two are indistinguishable later.
 *
 *   - `omitted`: no timeline sentinel and no `## Timeline` / `## History`
 *     heading outside code. A remote caller is refused when stored rows it saw
 *     would be deleted, unless it passes `drop_timeline: true`; a local
 *     preserving writer (no expected_revision) keeps them.
 *   - `emptied`: the section is there with no entries: a deliberate delete for
 *     every writer class, reported.
 *   - `present`: a normal diff, reported.
 *
 * Admission records the section on the intent (`timeline_section`), so
 * failed-writes replay and put_pages batch children carry it unchanged.
 * Maintenance, reconcile and file-import writers record none and keep the
 * shared projection policy.
 */
import type { BrainEngine } from '../engine.ts';
import { findTimelineSplitIndex, frontmatterBodyOffset, parseMarkdown } from '../markdown.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import type { Action } from '../agent-output.ts';
import { bodyHasTimelineEntries, timelineRowsToRemove, type ProjectionWriter, type TimelineRowsRemoved, type TimelineWritePolicy } from './canonical-projections.ts';
import { TIMELINE_OMISSION_REFUSAL_ORIGIN, readTimelineOmissionDetail, type TimelineOmissionRefusalDetail } from './publication-failure.ts';

export const TIMELINE_SECTIONS = ['present', 'emptied', 'omitted'] as const;
export type TimelineSection = typeof TIMELINE_SECTIONS[number];
export const TIMELINE_OMISSION_CODE = 'timeline_rows_would_be_removed';
const DOCS = 'docs/guides/write-refusals.md#timeline_rows_would_be_removed';
const TIMELINE_HEADING = /^##\s+(timeline|history)\b/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function normalizedRevision(value: string | null | undefined): string | undefined {
  return typeof value === 'string' && UUID_RE.test(value) ? value.toLowerCase() : undefined;
}

function serializeTimelineOmissionDetail(removed: TimelineRowsRemoved, expectedRevision?: string): string | undefined {
  if (!Number.isSafeInteger(removed.count) || removed.count < 1) return undefined;
  if (!ISO_DAY_RE.test(removed.earliest) || !ISO_DAY_RE.test(removed.latest)) return undefined;
  return JSON.stringify({
    count: removed.count,
    earliest: removed.earliest,
    latest: removed.latest,
    ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
  });
}

function formatRemovedRows(removed: TimelineRowsRemoved): string {
  return `${removed.count} timeline row(s) dated ${removed.earliest}${removed.latest !== removed.earliest ? ` to ${removed.latest}` : ''}`;
}

function timelineOmissionRefusalCopy(
  slug: string,
  sourceId: string,
  removed?: TimelineRowsRemoved,
  options?: { expectedRevision?: string | null; operation?: 'put_page' | 'capture' },
): { suggestion: string; why: string; docs: string; fix: Action } {
  const op = options?.operation === 'capture' ? 'capture' : 'put_page';
  const pinnedRevision = normalizedRevision(options?.expectedRevision);
  const rows = removed ? formatRemovedRows(removed) : undefined;
  const retry: Action = {
    mcp: {
      tool: 'put_page',
      arguments: { slug, source_id: sourceId, drop_timeline: true, ...(pinnedRevision ? { expected_revision: pinnedRevision } : {}) },
    },
    consent: ['destructive'],
    ask_user: true,
    actor: 'agent',
    requires_exclusive: false,
    why: 'Only after explicit user confirmation that removing every one of those dated entries is intended: the same complete content with drop_timeline: true and a new request_id deletes them and reports them in timeline_rows_removed.',
    user_message: rows
      ? `Confirm whether to delete ${rows} from ${slug} by retrying put_page with drop_timeline: true, or keep them by preserving the ## Timeline section.`
      : `Confirm whether to delete all stored timeline rows from ${slug} by retrying put_page with drop_timeline: true, or keep them by preserving the ## Timeline section.`,
    inputs: [
      { name: 'content', how: 'the same complete page content' },
      ...(!pinnedRevision ? [{ name: 'expected_revision', how: 'the revision returned by get_page' }] : []),
      { name: 'request_id', how: 'a new UUID' },
    ],
  };
  return {
    suggestion: op === 'capture'
      ? 'Read the page with get_page include_content:true, keep its Timeline section in your content and resubmit with a new request_id. Only after explicit user confirmation to remove every dated entry, resubmit the same content via put_page with drop_timeline: true; to remove only some, send the section without those bullets.'
      : 'Read the page with get_page include_content:true, keep its Timeline section in your content and resubmit with a new request_id. Only after explicit user confirmation to remove every dated entry, resubmit the same content with drop_timeline: true; to remove only some, send the section without those bullets.',
    why: `${op} content replaces the whole page, and a body without a Timeline section would delete dated entries other writers added (add_timeline_entry, imports); a remote write must say so explicitly.`,
    docs: DOCS,
    fix: {
      mcp: { tool: 'get_page', arguments: { slug, source_id: sourceId, include_content: true } },
      consent: [],
      actor: 'agent',
      requires_exclusive: false,
      why: `Returns ${slug} with its current Timeline section, so the resubmitted content keeps those entries.`,
      verify: { mcp: { tool: 'get_timeline', arguments: { slug } } },
      then: retry,
    },
  };
}

function hasTimelineHeading(lines: string[]): boolean {
  let fenced = false;
  for (const line of lines) {
    if (/^\s*(`{3,}|~{3,})/.test(line)) { fenced = !fenced; continue; }
    if (!fenced && TIMELINE_HEADING.test(line.trim())) return true;
  }
  return false;
}

/** What the caller's raw content says about its Timeline section. */
export function timelineSectionOf(content: string, slug: string): TimelineSection {
  const lines = content.slice(frontmatterBodyOffset(content)).split('\n');
  if (findTimelineSplitIndex(lines) === -1 && !hasTimelineHeading(lines)) return 'omitted';
  return bodyHasTimelineEntries(parseMarkdown(content, slug), slug) ? 'present' : 'emptied';
}

export function isTimelineSection(value: unknown): value is TimelineSection {
  return (TIMELINE_SECTIONS as readonly unknown[]).includes(value);
}

/** The policy an ordinary put_page intent carries; none for every other writer. */
export function timelineWritePolicy(intent: Record<string, unknown>, remote: boolean, writer: ProjectionWriter): TimelineWritePolicy | undefined {
  if (!isTimelineSection(intent.timeline_section)) return undefined;
  return { section: intent.timeline_section, drop: intent.drop_timeline === true, preserveOmitted: !remote && writer === 'preserving' };
}

export function timelineOmissionRefusal(
  slug: string,
  sourceId: string,
  removed: TimelineRowsRemoved,
  options?: { expectedRevision?: string | null; operation?: 'put_page' | 'capture' },
): OperationError {
  const op = options?.operation === 'capture' ? 'capture' : 'put_page';
  const rows = formatRemovedRows(removed);
  const pinnedRevision = normalizedRevision(options?.expectedRevision);
  const copy = timelineOmissionRefusalCopy(slug, sourceId, removed, { expectedRevision: pinnedRevision, operation: op });
  const detail = serializeTimelineOmissionDetail(removed, pinnedRevision);
  return opError(
    TIMELINE_OMISSION_CODE,
    `This ${op} has no Timeline section, so it would delete ${rows} from ${slug}; nothing was written.`,
    copy.suggestion,
    { why: copy.why, docs: copy.docs, fix: copy.fix, ...(detail ? { detail } : {}) },
  );
}

/** Extract bounded TimelineOmissionRefusalDetail (dates, count, optional revision UUID; zero user content) from a thrown refusal. */
export function timelineOmissionFailureDetail(error: Pick<OperationError, 'code' | 'detail'>): TimelineOmissionRefusalDetail | undefined {
  if (error.code !== TIMELINE_OMISSION_CODE || typeof error.detail !== 'string' || !error.detail.startsWith('{')) return undefined;
  let parsed: Record<string, unknown> | null;
  try { parsed = JSON.parse(error.detail) as Record<string, unknown> | null; } catch { return undefined; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const validated = readTimelineOmissionDetail({
    origin: TIMELINE_OMISSION_REFUSAL_ORIGIN,
    count: parsed.count,
    earliest: parsed.earliest,
    latest: parsed.latest,
    expected_revision: parsed.expected_revision,
  });
  return validated ? { origin: TIMELINE_OMISSION_REFUSAL_ORIGIN, ...validated } : undefined;
}

/** Reconstruct guidance, docs, detail, and ask_user destructive fix from a stored timeline_rows_would_be_removed receipt. */
export function storedTimelineOmissionRefusal(
  row: { slug?: string | null; source_id: string; operation?: string; error_detail?: unknown },
): { suggestion: string; why: string; detail?: string; docs: string; fix: Action } | undefined {
  if (!row.slug || !row.source_id) return undefined;
  const parsed = readTimelineOmissionDetail(row.error_detail);
  const removed = parsed ? { count: parsed.count, earliest: parsed.earliest, latest: parsed.latest } : undefined;
  const copy = timelineOmissionRefusalCopy(row.slug, row.source_id, removed, {
    expectedRevision: parsed?.expected_revision,
    operation: row.operation === 'capture' ? 'capture' : 'put_page',
  });
  const detail = removed ? serializeTimelineOmissionDetail(removed, parsed?.expected_revision) : undefined;
  return { ...copy, ...(detail ? { detail } : {}) };
}

/**
 * Refuse a remote omission that would delete rows. Runs before admission (the
 * caller gets the full fix) and again during preparation against the pinned
 * prior, so a row added in between is not deleted silently.
 */
export async function assertTimelineNotOmitted(engine: BrainEngine, input: { intent: Record<string, unknown>; remote: boolean; writer: ProjectionWriter;
  slug: string; sourceId: string; content: string; prior: PageSnapshot | null; operation?: 'put_page' | 'capture' }): Promise<void> {
  const policy = timelineWritePolicy(input.intent, input.remote, input.writer);
  if (!input.remote || policy?.section !== 'omitted' || policy.drop || !input.prior || input.prior.page.deleted_at) return;
  const parsed = parseMarkdown(input.content, input.slug);
  const removed = await timelineRowsToRemove(engine, parsed, input.prior, input.slug, input.writer, policy);
  if (!removed) return;
  const retryRemoved = input.writer === 'editing'
    ? removed
    : (await timelineRowsToRemove(engine, parsed, input.prior, input.slug, 'editing', { ...policy, drop: true })) ?? removed;
  const priorRevision = normalizedRevision(input.prior.revision);
  const callerRevision = typeof input.intent.expected_revision === 'string' ? normalizedRevision(input.intent.expected_revision) : undefined;
  const pinRevision = Boolean(priorRevision && ((callerRevision !== undefined && callerRevision === priorRevision) || input.intent.force === true));
  throw timelineOmissionRefusal(input.slug, input.sourceId, retryRemoved, {
    ...(pinRevision ? { expectedRevision: priorRevision } : {}),
    operation: input.operation,
  });
}
