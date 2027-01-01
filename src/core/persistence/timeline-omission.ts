/**
 * #5969 (D3): a put_page / put_pages body that leaves out the page's Timeline
 * section. The section's presence is read from the content as the caller sent
 * it, before any normalization: `splitBody` returns an empty timeline both for
 * an omission and for a present-but-empty section, and the bare-heading
 * recognizer needs a dated bullet, so the two are indistinguishable later.
 *
 *   - `omitted`: no timeline sentinel and no `## Timeline` / `## History`
 *     section outside code that is empty or holds a dated entry, or only ones
 *     the stored page keeps in its text beside its Timeline (#13759, #13658:
 *     an ordinary History section is not the Timeline). A remote caller is refused when stored rows it saw
 *     would be deleted, unless it passes `drop_timeline: true`; a local
 *     preserving writer (no expected_revision) keeps them.
 *   - `emptied`: the section is there with no entries: a deliberate delete for
 *     every writer class, reported.
 *   - `present`: a normal diff, reported.
 *
 * Admission records the section on the intent (`timeline_section`), so
 * failed-writes replay and put_pages batch children carry it. Preparation
 * compares it once more with the page it then holds (`timelineIntentNow`).
 * Maintenance, reconcile and file-import writers record none and keep the
 * shared projection policy.
 */
import type { BrainEngine } from '../engine.ts';
import { bareTimelineSectionLine, findTimelineSplitIndex, frontmatterBodyOffset, needsEmptyTimelineSentinel, parseMarkdown, timelineSentinelKind } from '../markdown.ts';
import { findLineOutsideFencedCode, stepCodeFence } from '../fence-scan.ts';
import { TIMELINE_HEADING_RE } from '../link-extraction.ts';
import { materializedMarkerHash } from '../timeline-marker.ts';
import { isDatedTimelineLine } from '../timeline-citations.ts';
import { fenceBody } from '../page-body/page-shape.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import type { Action } from '../agent-output.ts';
import { bodyHasTimelineEntries, timelineKeysOnlyInText, timelineRowsToRemove, type ProjectionWriter, type TimelineRowsRemoved, type TimelineWritePolicy } from './canonical-projections.ts';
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
    why: `${op} content replaces the whole page, and a body without a Timeline section would delete dated entries other writers added (add_timeline_entry, imports); a remote write must say so explicitly. A History section in ordinary words, a heading inside a code example and a section the page already keeps beside its Timeline are not that Timeline section.`,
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

type SectionKind = typeof SECTION_KINDS[number];
const SECTION_KINDS = ['timeline', 'history'] as const;
/**
 * One `## Timeline` or `## History` section outside code. `entries`: its dated lines. `listed`: nothing but dated bullets
 * in any form (`- 2024-05-01: …` too), what the parser takes for the Timeline. `written`: GBrain's own mark for a stored entry stands in it.
 */
interface Section { kind: SectionKind; entries: string[]; text: boolean; bullets: number; listed: boolean; written: boolean }
interface Outline { markers: number; sections: Section[]; loose: string[] }

/**
 * Which lines a code fence holds: 'closed', or 'open' below one that never closes. Fences pair as CommonMark pairs them;
 * with `anyIndent` one also opens deeper than three spaces, as inside a list.
 */
function fencedLines(lines: string[], anyIndent: boolean): Array<'closed' | 'open' | undefined> {
  const held = new Array<'closed' | 'open' | undefined>(lines.length).fill(undefined);
  let fence: string | null = null, from = 0, indent = 0;
  for (const [i, line] of lines.entries()) {
    const at = /^\s*/.exec(line)![0].replaceAll('\t', '    ').length;
    if (at > (!anyIndent ? 3 : fence === null ? Infinity : indent + 3)) continue;
    const { open } = stepCodeFence(line.trimStart(), fence);
    if (fence === null && open !== null) { from = i; indent = at; }
    else if (fence !== null && open === null) held.fill('closed', from, i + 1);
    fence = open;
  }
  return fence === null ? held : held.fill('open', from);
}

const entryOf = (line: string): string => line.replace(/^[-*+#\s]+/, '').replace(/[\s*]+/g, ' ').trim();

/**
 * The Timeline markers, the headed sections that could be a Timeline, and the dated lines outside them (`loose`). What either
 * reading of the code fences puts in an example does not count: a refusal can be answered, deleted entries are gone from
 * the page. Only a marker below a fence that never closes does count, because GBrain itself writes the marker under
 * whatever text a page has.
 */
function outlineOf(lines: string[]): Outline {
  const outline: Outline = { markers: 0, sections: [], loose: [] };
  const inList = fencedLines(lines, true), atMargin = fencedLines(lines, false);
  let section: Section | null = null;
  for (const [i, line] of lines.entries()) {
    const trimmed = line.trim();
    if (timelineSentinelKind(trimmed) === 'marker' && /^ {0,3}\S/.test(line) && inList[i] !== 'closed' && atMargin[i] !== 'closed') outline.markers++;
    const code = Boolean(inList[i] || atMargin[i]), written = !code && materializedMarkerHash(line) !== null;
    const step = bareTimelineSectionLine(line, section?.bullets ?? 0);
    if (section && step === 'bullet') section.bullets++;
    else if (section && step === 'other' && !written) section.listed = false;
    if (code) {
      if (section) section.text = true;
      continue;
    }
    if (/^ {0,3}#{1,2}\s/.test(line)) {
      const kind = TIMELINE_HEADING.exec(trimmed)?.[1]?.toLowerCase() as SectionKind | undefined;
      section = kind ? { kind, entries: [], text: false, bullets: 0, listed: true, written: false } : null;
      if (section) outline.sections.push(section);
      continue;
    }
    const dated = isDatedTimelineLine(line) || TIMELINE_HEADING_RE.test(line);
    if (dated || step === 'bullet') (section?.entries ?? outline.loose).push(entryOf(line));
    if (!section) continue;
    if (written) section.written = true;
    if (!dated && trimmed && trimmed !== '---' && !/^<!--.*-->$/.test(trimmed)) section.text = true;
  }
  for (const each of outline.sections) each.listed &&= each.bullets > 0;
  return outline;
}

const isEmpty = (section: Section): boolean => !section.entries.length && !section.text;

/**
 * Which of the sent sections are the page's Timeline, for a page that keeps its Timeline apart from its text. A section
 * whose dated lines all stand in that text already is part of the text, also under a new heading or in two pieces. One
 * that brings back an entry of the stored Timeline is the Timeline. With only new entries a `## Timeline` is when the page
 * gains a section by it, or a plain list takes the place of words under that heading; a `## History` with only new
 * entries can be ordinary text, unless the page's Timeline is its History.
 */
function timelineSections(sent: Outline, kept: Outline, timeline: string): Section[] {
  const stored = outlineOf(timeline.split('\n')), known = new Set([...stored.loose, ...stored.sections.flatMap(section => section.entries)]);
  const own = stored.sections.length && !stored.loose.length ? stored.sections[0]!.kind : undefined;
  const inText = new Map<string, number>();
  for (const entry of [...kept.loose, ...kept.sections.flatMap(section => section.entries)]) inText.set(entry, (inText.get(entry) ?? 0) + 1);
  const isNew = (entry: string) => { const left = inText.get(entry) ?? 0; if (left) inText.set(entry, left - 1); return !left; };
  sent.loose.forEach(isNew);
  const fresh = new Map(sent.sections.map(section => [section, section.entries.filter(isNew)]));
  const count = (outline: Outline, kind: SectionKind, has: (section: Section) => boolean) => outline.sections.filter(section => section.kind === kind && has(section)).length;
  return sent.sections.filter(section => {
    if (section.written) return true;
    const entries = fresh.get(section)!, { kind } = section, named = kind === 'timeline' || kind === own;
    if (!entries.length) return false;
    if ((section.listed || named) && entries.some(entry => known.has(entry))) return true;
    const gained = (has: (section: Section) => boolean) => count(sent, kind, has) > count(kept, kind, section => !section.written && has(section));
    return (named && gained(each => !isEmpty(each))) || (kind === 'timeline' && section.listed && gained(each => each.listed));
  });
}

/** The stored page's own text, when its Timeline is kept apart from it; undefined when no section in the text can be told from the Timeline. */
function textBesideTimeline(prior: PageSnapshot | null | undefined): string | undefined {
  if (!prior || prior.page.deleted_at) return undefined;
  const { compiled_truth, timeline } = fenceBody(prior.page);
  return timeline.trim() ? compiled_truth : undefined;
}

/** What the caller's raw content says about its Timeline section; `prior` is the page it replaces. */
export function timelineSectionOf(content: string, slug: string, prior?: PageSnapshot | null): TimelineSection {
  const lines = content.slice(frontmatterBodyOffset(content)).split('\n'), sent = outlineOf(lines);
  const marked = sent.markers > 0 && findLineOutsideFencedCode(lines, i => timelineSentinelKind(lines[i]!.trim()) === 'marker') !== -1;
  const text = textBesideTimeline(prior);
  if (!marked && text === undefined && !sent.sections.length) return 'omitted';
  if (!marked && text !== undefined) {
    const kept = outlineOf(text.split('\n'));
    const emptied = SECTION_KINDS.some(kind => sent.sections.filter(section => section.kind === kind && isEmpty(section)).length
      > kept.sections.filter(section => section.kind === kind && (isEmpty(section) || section.entries.length)).length);
    if (!emptied && !timelineSections(sent, kept, fenceBody(prior!.page).timeline).length) return 'omitted';
  }
  const parsed = parseMarkdown(content, slug), { loose, sections } = outlineOf(parsed.timeline.split('\n'));
  return loose.length || sections.some(section => section.entries.length) || bodyHasTimelineEntries(parsed, slug) ? 'present' : 'emptied';
}

/**
 * The intent with its section read again from the page preparation holds: entries can have come in since admission, and
 * a page whose text is stored in segments is whole only here. A recorded omission stays one.
 */
export function timelineIntentNow(intent: Record<string, unknown>, slug: string, prior: PageSnapshot | null): Record<string, unknown> {
  const { content, timeline_section: section } = intent;
  if (typeof content !== 'string' || !isTimelineSection(section) || section === 'omitted') return intent;
  return { ...intent, timeline_section: timelineSectionOf(content, slug, prior) };
}

/**
 * A dated section the page keeps beside its Timeline stays in the text. The parser would take it for the Timeline that
 * was left out: when no marker follows it, or when a `---` rule stands right above it (`***` is the same rule). A new
 * section of dated bullets is left to the parser when that takes nothing the page keeps in its text: it is the page's
 * Timeline, and the entries left out join it there.
 */
export function withDatedSectionsInText(content: string, intent: Record<string, unknown>, prior: PageSnapshot | null): string {
  const text = intent.timeline_section === 'omitted' && textBesideTimeline(prior);
  if (!text) return content;
  const at = frontmatterBodyOffset(content), lines = content.slice(at).split('\n');
  const sent = outlineOf(lines), kept = outlineOf(text.split('\n'));
  const lists = (outline: Outline) => outline.sections.filter(section => section.listed).flatMap(section => section.entries);
  const before = new Set([...kept.loose, ...kept.sections.flatMap(section => section.entries)]);
  if (lists(sent).some(entry => !before.has(entry)) && sent.sections.length > kept.sections.length) {
    const taken = outlineOf(parseMarkdown(content).timeline.split('\n'));
    if (![...taken.loose, ...taken.sections.flatMap(section => section.entries)].some(entry => before.has(entry))) return content;
  }
  let ruled = false;
  for (let i = findTimelineSplitIndex(lines); i !== -1 && timelineSentinelKind(lines[i]!.trim()) === 'dash'; i = findTimelineSplitIndex(lines)) {
    lines[i] = '***';
    ruled = true;
  }
  const body = ruled ? lines.join('\n') : content.slice(at);
  return content.slice(0, at) + (needsEmptyTimelineSentinel(body) ? `${body.trimEnd()}\n\n<!-- timeline -->\n` : body);
}

export function isTimelineSection(value: unknown): value is TimelineSection {
  return (TIMELINE_SECTIONS as readonly unknown[]).includes(value);
}

/** The policy an ordinary put_page intent carries; none for every other writer. */
export function timelineWritePolicy(intent: Record<string, unknown>, remote: boolean, writer: ProjectionWriter, slug: string, prior: PageSnapshot | null): TimelineWritePolicy | undefined {
  if (!isTimelineSection(intent.timeline_section)) return undefined;
  const apart = intent.timeline_section === 'omitted' && textBesideTimeline(prior) !== undefined;
  return { section: intent.timeline_section, drop: intent.drop_timeline === true, preserveOmitted: !remote && writer === 'preserving',
    ...(apart ? { textOnly: timelineKeysOnlyInText(fenceBody(prior!.page), slug) } : {}) };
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
  const policy = timelineWritePolicy(input.intent, input.remote, input.writer, input.slug, input.prior);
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
