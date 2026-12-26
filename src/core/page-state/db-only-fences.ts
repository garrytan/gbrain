/**
 * Issue #11182 (GST-5560): managed-fence comparison and preservation for `db_only`
 * file imports.
 *
 * On a `storage.db_only` source, gbrain writes accepted `## Takes`, `## Facts`,
 * and `## Links` fences into the database (not back into external source copies).
 * When a file under a `db_only` path is re-imported without supplying its own fence
 * of a given kind:
 *   - If the incoming content matches the stored body outside omitted managed fences,
 *     the stored body is kept verbatim so the import resolves as a pure no-op
 *     (preserving `content_hash`, `knowledge_revision`, and active takes/facts/links
 *     with zero `generation_held`).
 *   - If the incoming content genuinely changed outside managed fences, the stored
 *     omitted managed fences are carried cleanly onto the updated body (above any
 *     unclosed code block, without duplicating headings or fences).
 *   - If the incoming file supplies any marker for a fence kind outside markdown code
 *     (including an explicit empty fence to retire rows, or a malformed/near-miss
 *     marker), that kind is owned by the incoming file and never overridden.
 *   - Unbalanced or malformed stored fences fail closed for their kind rather than
 *     being silently rewritten.
 */
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../facts-fence.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../takes-fence.ts';
import { LINKS_FENCE_BEGIN, LINKS_FENCE_END } from '../links-fence.ts';
import { codeEndAt, indexOfOutsideCode, scanMarkdownCode, unclosedCodeFenceStart, type MarkdownCodeMap } from '../fence-scan.ts';
import { isBlankVisibility, storedLabelsToKeep } from '../persistence/label-edit.ts';

export type ManagedFenceKind = 'facts' | 'takes' | 'links';

export interface ManagedFenceSpec {
  readonly kind: ManagedFenceKind;
  readonly heading: string;
  readonly headingRe: RegExp;
  readonly begin: string;
  readonly end: string;
  readonly markerRe: RegExp;
}

export const MANAGED_FENCES: readonly ManagedFenceSpec[] = [
  { kind: 'facts', heading: '## Facts', headingRe: /^##[ \t]+facts[ \t]*$/i, begin: FACTS_FENCE_BEGIN, end: FACTS_FENCE_END, markerRe: /<!-{2,}\s*gbrain:facts:/i },
  { kind: 'takes', heading: '## Takes', headingRe: /^##[ \t]+takes[ \t]*$/i, begin: TAKES_FENCE_BEGIN, end: TAKES_FENCE_END, markerRe: /<!-{2,}\s*gbrain:takes:/i },
  { kind: 'links', heading: '## Links', headingRe: /^##[ \t]+links[ \t]*$/i, begin: LINKS_FENCE_BEGIN, end: LINKS_FENCE_END, markerRe: /<!-{2,}\s*gbrain:links:/i },
];

export interface ExtractedFenceSpan {
  readonly spec: ManagedFenceSpec;
  readonly sectionStart: number;
  readonly fenceStart: number;
  readonly fenceEnd: number;
  readonly headingLine: string | null;
  readonly block: string;
}

export interface PreserveDbOnlyBodyResult {
  readonly body: string;
  readonly tail: string;
  readonly preserved: boolean;
  readonly matchedOutsideFences: boolean;
  readonly preservedKinds: ManagedFenceKind[];
  readonly unbalancedKinds: ManagedFenceKind[];
}

function markerGlobalRegex(kind: ManagedFenceKind): RegExp {
  switch (kind) {
    case 'facts': return /<!-{2,}\s*gbrain:facts:/gi;
    case 'takes': return /<!-{2,}\s*gbrain:takes:/gi;
    case 'links': return /<!-{2,}\s*gbrain:links:/gi;
  }
}

function findCommentMarkersOutsideCode(text: string, kind: ManagedFenceKind, code: MarkdownCodeMap): number[] {
  if (!text || !text.includes('<!--')) return [];
  const hits: number[] = [];
  for (const match of text.matchAll(markerGlobalRegex(kind))) {
    const idx = match.index;
    if (idx === undefined) continue;
    if (codeEndAt(code, idx) !== -1) continue;
    hits.push(idx);
  }
  return hits;
}

export function hasManagedFenceMarker(text: string, specOrKind: ManagedFenceSpec | ManagedFenceKind, code?: MarkdownCodeMap): boolean {
  if (!text || !text.includes('<!--')) return false;
  const kind = typeof specOrKind === 'string' ? specOrKind : specOrKind.kind;
  return findCommentMarkersOutsideCode(text, kind, code ?? scanMarkdownCode(text)).length > 0;
}

function findAllOutsideCode(text: string, needle: string, code: MarkdownCodeMap): number[] {
  if (!text.includes(needle)) return [];
  const hits: number[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const at = indexOfOutsideCode(text, needle, cursor, code);
    if (at === -1) break;
    hits.push(at);
    cursor = at + needle.length;
  }
  return hits;
}

/** GST-2519 / #11182: carry omitted stored privacy labels onto a db_only import before fencing and hashing. */
export function carryStoredDbOnlyLabels(incoming: Record<string, unknown>, stored: Record<string, unknown> | null | undefined): void {
  if (!stored) return;
  if (stored.visibility == null && isBlankVisibility(incoming)) delete incoming.visibility;
  for (const key of storedLabelsToKeep(stored, incoming)) incoming[key] = stored[key];
}

/** #11182: refuse replacing a db_only page whose omitted stored managed fence is unbalanced/malformed. */
export function unbalancedStoredFenceRefusal(slug: string, unbalancedKinds: readonly ManagedFenceKind[]) {
  const kinds = unbalancedKinds.join(', ');
  const message = `Stored db_only page '${slug}' has an unbalanced or malformed ${kinds} fence; import refused so the stored fence is not overwritten. Repair the stored fence before re-importing.`;
  return {
    slug,
    status: 'error' as const,
    chunks: 0,
    error: message,
    refusal: { code: 'invalid_fence' as const, reason: 'unparseable' as const, message },
    skip_reason: 'invalid_fence' as const,
  };
}

function expandHeadingAbove(text: string, fenceStart: number, headingRe: RegExp): { sectionStart: number; headingLine: string | null } {
  let cursor = fenceStart;
  while (cursor > 0 && (text[cursor - 1] === ' ' || text[cursor - 1] === '\t')) cursor--;
  if (cursor > 0 && text[cursor - 1] !== '\n') return { sectionStart: fenceStart, headingLine: null };

  let scan = cursor;
  while (scan > 0 && text[scan - 1] === '\n') {
    scan--;
    if (scan > 0 && text[scan - 1] === '\r') scan--;
  }
  if (scan === cursor) return { sectionStart: fenceStart, headingLine: null };

  const lineStart = text.lastIndexOf('\n', scan - 1) + 1;
  const line = text.slice(lineStart, scan).trim();
  if (!headingRe.test(line)) return { sectionStart: cursor, headingLine: null };
  return { sectionStart: lineStart, headingLine: line };
}

function collectBalancedSpansForSpec(text: string, spec: ManagedFenceSpec, code: MarkdownCodeMap): ExtractedFenceSpan[] | null {
  const allMarkers = findCommentMarkersOutsideCode(text, spec.kind, code);
  if (allMarkers.length === 0) return [];
  const begins = findAllOutsideCode(text, spec.begin, code);
  const ends = findAllOutsideCode(text, spec.end, code);
  if (begins.length === 0 || begins.length !== ends.length) return null;

  const spans: ExtractedFenceSpan[] = [];
  for (let i = 0; i < begins.length; i++) {
    const beginIdx = begins[i]!;
    const endIdx = ends[i]!;
    if (beginIdx + spec.begin.length > endIdx) return null;
    if (i > 0 && ends[i - 1]! + spec.end.length > beginIdx) return null;
    const fenceEnd = endIdx + spec.end.length;
    const { sectionStart, headingLine } = expandHeadingAbove(text, beginIdx, spec.headingRe);
    spans.push({
      spec,
      sectionStart,
      fenceStart: beginIdx,
      fenceEnd,
      headingLine,
      block: text.slice(beginIdx, fenceEnd),
    });
  }

  // Fail closed for this kind if a stray/near-miss comment marker sits outside the balanced spans.
  for (const at of allMarkers) {
    if (!spans.some(span => at >= span.fenceStart && at < span.fenceEnd)) return null;
  }
  return spans;
}

function stripCollectedSpans(text: string, spans: readonly ExtractedFenceSpan[]): string {
  if (spans.length === 0) return text;
  const parts: string[] = [];
  let cursor = 0;
  for (const span of spans) {
    const piece = text.slice(cursor, span.sectionStart);
    if (piece.trim().length > 0) parts.push(piece.replace(/^(?:\r?\n)+/, '').replace(/(?:\r?\n)+$/, ''));
    cursor = span.fenceEnd;
  }
  const tail = text.slice(cursor);
  if (tail.trim().length > 0) parts.push(tail.replace(/^(?:\r?\n)+/, '').replace(/(?:\r?\n)+$/, ''));
  return parts.join('\n\n');
}

export function extractAndStripManagedFences(
  text: string,
  specs: readonly ManagedFenceSpec[] = MANAGED_FENCES,
): { stripped: string; spans: ExtractedFenceSpan[]; unbalancedKinds: ManagedFenceKind[] } {
  if (!text) return { stripped: text, spans: [], unbalancedKinds: [] };
  const code = scanMarkdownCode(text);
  const collected: ExtractedFenceSpan[] = [];
  const unbalancedKinds: ManagedFenceKind[] = [];
  for (const spec of specs) {
    const spans = collectBalancedSpansForSpec(text, spec, code);
    if (spans === null) unbalancedKinds.push(spec.kind);
    else if (spans.length > 0) collected.push(...spans);
  }
  if (collected.length === 0) return { stripped: text, spans: [], unbalancedKinds };
  collected.sort((a, b) => a.sectionStart - b.sectionStart);

  // Drop overlapping spans defensively (e.g., nested different fence kinds) rather than corrupting slices.
  const disjoint: ExtractedFenceSpan[] = [];
  for (const span of collected) {
    const prev = disjoint[disjoint.length - 1];
    if (prev && span.sectionStart < prev.fenceEnd) {
      return { stripped: text, spans: [], unbalancedKinds: [...new Set([...unbalancedKinds, ...collected.map(s => s.spec.kind)])] };
    }
    disjoint.push(span);
  }
  return { stripped: stripCollectedSpans(text, disjoint), spans: disjoint, unbalancedKinds };
}

function normalizeForOutsideFenceComparison(text: string): string {
  const trimmed = text.replace(/^(?:\r?\n)+/, '').replace(/(?:\r?\n)+$/, '');
  const codeAt = unclosedCodeFenceStart(trimmed);
  if (codeAt > 0) {
    return `${trimmed.slice(0, codeAt).replace(/(?:\r?\n)+$/, '')}\n\n${trimmed.slice(codeAt)}`;
  }
  return trimmed;
}

function formatSpan(span: ExtractedFenceSpan, bodyEndingHeading: string | null): string {
  if (!span.headingLine) return span.block;
  if (bodyEndingHeading && span.spec.headingRe.test(bodyEndingHeading)) return span.block;
  return `${span.headingLine}\n\n${span.block}`;
}

function appendExtractedFences(body: string, spans: readonly ExtractedFenceSpan[]): string {
  if (spans.length === 0) return body;
  const codeAt = unclosedCodeFenceStart(body);
  const head = (codeAt === -1 ? body : body.slice(0, codeAt)).replace(/(?:\r?\n)+$/, '');
  const tail = codeAt === -1 ? '' : body.slice(codeAt);
  const headLastLine = head ? head.slice(head.lastIndexOf('\n') + 1).trim() : null;
  const sections = spans.map((span, idx) => formatSpan(span, idx === 0 ? headLastLine : null)).join('\n\n');
  const withSections = head ? `${head}\n\n${sections}` : sections;
  return tail ? `${withSections}\n\n${tail}` : withSections;
}

export function preserveDbOnlyBodyFences(
  incoming: { body: string; tail: string },
  stored: { body: string; tail: string },
): PreserveDbOnlyBodyResult {
  const inBody = incoming.body ?? '';
  const inTail = incoming.tail ?? '';
  const inBodyCode = scanMarkdownCode(inBody);
  const inTailCode = scanMarkdownCode(inTail);
  const omitted = MANAGED_FENCES.filter(
    spec => !hasManagedFenceMarker(inBody, spec, inBodyCode) && !hasManagedFenceMarker(inTail, spec, inTailCode),
  );
  if (omitted.length === 0) {
    return { body: inBody, tail: inTail, preserved: false, matchedOutsideFences: false, preservedKinds: [], unbalancedKinds: [] };
  }

  const storedBody = stored.body ?? '';
  const storedTail = stored.tail ?? '';
  const bodyExtracted = extractAndStripManagedFences(storedBody, omitted);
  const tailExtracted = extractAndStripManagedFences(storedTail, omitted);
  const unbalancedKinds = [...new Set([...bodyExtracted.unbalancedKinds, ...tailExtracted.unbalancedKinds])];
  if (bodyExtracted.spans.length === 0 && tailExtracted.spans.length === 0) {
    return { body: inBody, tail: inTail, preserved: false, matchedOutsideFences: false, preservedKinds: [], unbalancedKinds };
  }

  const bodyMatches = normalizeForOutsideFenceComparison(inBody) === normalizeForOutsideFenceComparison(bodyExtracted.stripped);
  const tailMatches = normalizeForOutsideFenceComparison(inTail) === normalizeForOutsideFenceComparison(tailExtracted.stripped);

  const nextBody = bodyExtracted.spans.length === 0
    ? inBody
    : bodyMatches ? storedBody : appendExtractedFences(inBody, bodyExtracted.spans);
  const nextTail = tailExtracted.spans.length === 0
    ? inTail
    : tailMatches ? storedTail : appendExtractedFences(inTail, tailExtracted.spans);

  const preservedKinds = [...new Set([...bodyExtracted.spans, ...tailExtracted.spans].map(s => s.spec.kind))];
  return {
    body: nextBody,
    tail: nextTail,
    preserved: true,
    matchedOutsideFences: bodyMatches && tailMatches,
    preservedKinds,
    unbalancedKinds,
  };
}
