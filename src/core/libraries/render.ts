/**
 * Pure formatting, param parsing, and budget trimming for Reference Library evidence.
 *
 * Ensures library evidence is rendered onto the model-visible MCP `content[]` channel
 * (for harnesses that strip `_meta`), honors `recall` `max_chars` and `room_access`,
 * sanitizes all untrusted archive metadata outside quote fences, and preserves
 * coverage notices, degraded banners, and `library_pins` without mid-fence slicing.
 */
import { neutralizeToolCalls } from '../search/transcript-quote.ts';
import type {
  LibraryEvidenceBundle,
  LibraryEvidenceGroup,
  LibraryPinToken,
} from './types.ts';

export const DEFAULT_LIBRARY_BLOCK_MAX_CHARS = 8_000;

const TOOL_TAG_COMPLETE_RE = /<\/?\s*(?:tool_call|tool_use|function_calls?|invoke|parameter|antml:[a-z0-9_:-]+)\b[^>]*>/gi;
const TOOL_TAG_PREFIX_RE = /<\/?\s*(?:tool_call|tool_use|function_calls?|invoke|parameter|antml:[a-z0-9_:-]+)\b/gi;

export function sanitizeLibraryMetaField(raw: string | null | undefined, maxLen?: number): string {
  if (!raw) return '';
  const layer1Pre = String(raw)
    .replace(/\r\n|\r|[\u2028\u2029]/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, ' ')
    .replace(/`+/g, "'")
    .replace(/~+/g, '-')
    .replace(/\[\s*(?:gbrain|AGENT)\b/gi, '(blocked-directive ');
  const layer1 = neutralizeToolCalls(layer1Pre, false);
  const layer2Pre = layer1
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const collapsed = neutralizeToolCalls(layer2Pre, false)
    .replace(TOOL_TAG_COMPLETE_RE, '(blocked-tool-tag)')
    .replace(TOOL_TAG_PREFIX_RE, '(blocked-tool-tag)')
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/`+/g, "'")
    .replace(/~+/g, '-')
    .replace(/\[\s*(?:gbrain|AGENT)\b/gi, '(blocked-directive ')
    .replace(/\s+/g, ' ')
    .trim();
  return maxLen !== undefined && collapsed.length > maxLen ? collapsed.slice(0, maxLen) + '...' : collapsed;
}

export function sanitizeNullableLibraryMeta(raw: string | null | undefined, maxLen?: number): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = sanitizeLibraryMetaField(raw, maxLen);
  return cleaned.length > 0 ? cleaned : null;
}

export function parseLibrarySlugsParam(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string') {
    const slugs = raw.split(',').map((s) => s.trim()).filter(Boolean);
    return slugs.length > 0 ? slugs : undefined;
  }
  if (Array.isArray(raw)) {
    const slugs = raw.filter((v): v is string => typeof v === 'string').map((s) => s.trim()).filter(Boolean);
    return slugs.length > 0 ? slugs : undefined;
  }
  return undefined;
}

const MAX_LIBRARY_PINS = 20;

export function parseLibraryPinsParam(raw: unknown): LibraryPinToken[] {
  if (!Array.isArray(raw)) return [];
  const out: LibraryPinToken[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= MAX_LIBRARY_PINS) break;
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.library_slug !== 'string' || typeof r.snapshot_id !== 'string' || typeof r.object_sha256 !== 'string') {
      continue;
    }
    const citId = typeof r.citation_id === 'string' ? r.citation_id : '';
    const revId = typeof r.revision_id === 'string' ? r.revision_id : '';
    const dedupeKey = `${r.library_slug}|${r.snapshot_id}|${r.object_sha256}|${citId}|${revId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      library_slug: r.library_slug,
      snapshot_id: r.snapshot_id,
      object_sha256: r.object_sha256,
      citation_id: citId,
      ...(typeof r.doc_canonical_key === 'string' ? { doc_canonical_key: r.doc_canonical_key } : {}),
      ...(typeof r.publication_key === 'string' ? { publication_key: r.publication_key } : {}),
      ...(revId ? { revision_id: revId } : {}),
      grant_epoch: typeof r.grant_epoch === 'number' && Number.isFinite(r.grant_epoch) ? r.grant_epoch : 0,
    });
  }
  return out;
}

export function hasVisibleLibraryEvidence(bundle: LibraryEvidenceBundle | null | undefined): boolean {
  if (!bundle) return false;
  return (
    bundle.items.length > 0
    || bundle.coverage.length > 0
    || (bundle.degraded !== undefined && bundle.degraded.length > 0)
  );
}

function assembleBoundedBundle(
  sourceGroups: readonly LibraryEvidenceGroup[],
  items: LibraryEvidenceBundle['items'],
  coverage: LibraryEvidenceBundle['coverage'],
  degraded: LibraryEvidenceBundle['degraded'],
): LibraryEvidenceBundle {
  const keptGroups = new Set(items.map((i) => i.evidence_group));
  const groups: LibraryEvidenceGroup[] = sourceGroups
    .filter((g) => keptGroups.has(g.evidence_group))
    .map((g) => ({
      ...g,
      item_count: items.filter((i) => i.evidence_group === g.evidence_group).length,
    }));
  const pins = items.map((i) => i.pin);
  return {
    groups,
    items,
    coverage,
    pins,
    ...(degraded && degraded.length > 0 ? { degraded } : {}),
  };
}

function utf8BundleBytes(bundle: LibraryEvidenceBundle): number {
  return Buffer.byteLength(JSON.stringify(bundle), 'utf8');
}

/**
 * Trim a LibraryEvidenceBundle to fit strictly within `maxBytes` of serialized UTF-8 JSON
 * across items, item.pin, top-level pins, groups, coverage, and degraded entries.
 */
export function boundLibraryEvidenceBundle(
  bundle: LibraryEvidenceBundle,
  maxBytes: number,
): { bundle: LibraryEvidenceBundle; truncated: boolean } {
  const empty: LibraryEvidenceBundle = { groups: [], items: [], coverage: [], pins: [] };
  if (maxBytes <= 0 || utf8BundleBytes(empty) > maxBytes) {
    return {
      bundle: empty,
      truncated: hasVisibleLibraryEvidence(bundle),
    };
  }
  if (utf8BundleBytes(bundle) <= maxBytes) {
    return { bundle, truncated: false };
  }

  const keptDegraded: NonNullable<LibraryEvidenceBundle['degraded']> = [];
  for (const d of bundle.degraded ?? []) {
    const next = [...keptDegraded, d];
    if (utf8BundleBytes(assembleBoundedBundle(bundle.groups, [], [], next)) > maxBytes) break;
    keptDegraded.push(d);
  }

  const covBudget = bundle.items.length > 0 ? Math.floor(maxBytes * 0.35) : maxBytes;
  const keptCoverage: LibraryEvidenceBundle['coverage'] = [];
  for (const c of bundle.coverage) {
    const next = [...keptCoverage, c];
    if (utf8BundleBytes(assembleBoundedBundle(bundle.groups, [], next, keptDegraded)) > covBudget) break;
    keptCoverage.push(c);
  }

  const keptItems: LibraryEvidenceBundle['items'] = [];
  for (const it of bundle.items) {
    const next = [...keptItems, it];
    if (utf8BundleBytes(assembleBoundedBundle(bundle.groups, next, keptCoverage, keptDegraded)) > maxBytes) break;
    keptItems.push(it);
  }

  // Fill any remaining budget with additional coverage entries if they fit cleanly.
  if (keptCoverage.length < bundle.coverage.length) {
    for (let i = keptCoverage.length; i < bundle.coverage.length; i++) {
      const next = [...keptCoverage, bundle.coverage[i]!];
      if (utf8BundleBytes(assembleBoundedBundle(bundle.groups, keptItems, next, keptDegraded)) > maxBytes) break;
      keptCoverage.push(bundle.coverage[i]!);
    }
  }

  const out = assembleBoundedBundle(bundle.groups, keptItems, keptCoverage, keptDegraded);
  const truncated =
    keptItems.length < bundle.items.length
    || keptCoverage.length < bundle.coverage.length
    || keptDegraded.length < (bundle.degraded?.length ?? 0);
  return { bundle: out, truncated };
}

function renderSingleItemLines(it: LibraryEvidenceBundle['items'][number]): string[] {
  const safeTitle = sanitizeLibraryMetaField(it.title, 160) || 'Untitled';
  const safeDate = sanitizeLibraryMetaField(it.doc_date, 32);
  const safeRev = sanitizeLibraryMetaField(it.revision_id, 64);
  const safeScan = sanitizeLibraryMetaField(it.scan_ref, 96);
  const safeCit = sanitizeLibraryMetaField(it.citation_id, 300);
  const safeOcr = sanitizeLibraryMetaField(it.ocr_limitation_note, 200);
  const metaParts = [
    safeDate ? `date=${safeDate}` : null,
    safeRev ? `rev=${safeRev}` : null,
    safeScan ? `scan=${safeScan}` : null,
    it.snapshot_status === 'pinned_historical' ? 'snapshot=pinned_historical' : null,
  ].filter(Boolean);
  const out: string[] = [];
  if (it.room_access && it.room_access.readable !== true) {
    out.push('- [Library excerpt omitted from room-visible block: above room access level]');
    return out;
  }
  out.push(`- ${safeTitle}${metaParts.length ? ` (${metaParts.join(', ')})` : ''}`);
  out.push(`  citation_id: ${safeCit}`);
  if (safeOcr) out.push(`  ocr_note: ${safeOcr}`);
  out.push(it.excerpt);
  return out;
}

/**
 * Render a model-visible text block for MCP `content[]` (Round 2 #1 refinement).
 * Reserves budget for coverage, degraded banners, and follow-up `library_pins` FIRST,
 * then packs whole items cleanly so no backtick quotation fence is ever sliced open.
 */
export function formatLibraryEvidenceBlock(
  bundle: LibraryEvidenceBundle | null | undefined,
  opts?: { maxChars?: number },
): string | null {
  if (!hasVisibleLibraryEvidence(bundle)) return null;
  const maxChars = opts?.maxChars ?? DEFAULT_LIBRARY_BLOCK_MAX_CHARS;
  const header = '[gbrain reference_library_evidence]';

  const footerLines: string[] = [];
  const rawFooterCandidates: string[] = [];
  for (const cov of bundle!.coverage) {
    rawFooterCandidates.push(`[coverage library=${sanitizeLibraryMetaField(cov.library_slug, 64)} state=${sanitizeLibraryMetaField(cov.state, 32)}] ${sanitizeLibraryMetaField(cov.message, 280)}`);
  }
  for (const deg of bundle!.degraded ?? []) {
    rawFooterCandidates.push(`[gbrain degraded: ${sanitizeLibraryMetaField(deg.reason, 64)} library=${sanitizeLibraryMetaField(deg.library_slug, 64)}] ${sanitizeLibraryMetaField(deg.message, 280)}`);
  }
  const footerBudget = Math.max(0, maxChars - header.length - 1);
  const overflowReserve = 96;
  let footerChars = 0;
  let omittedFooters = 0;
  for (let i = 0; i < rawFooterCandidates.length; i++) {
    const line = rawFooterCandidates[i]!;
    const sep = footerLines.length > 0 ? 1 : 0;
    const remainingAfter = rawFooterCandidates.length - i - 1;
    const neededReserve = remainingAfter > 0 ? overflowReserve : 0;
    if (footerChars + sep + line.length + neededReserve > footerBudget) {
      omittedFooters = rawFooterCandidates.length - i;
      break;
    }
    footerLines.push(line);
    footerChars += sep + line.length;
  }
  if (omittedFooters > 0) {
    const overflowLine = `[coverage/degraded +${omittedFooters} additional notice(s) omitted to fit budget; do not infer silence]`;
    const sep = footerLines.length > 0 ? 1 : 0;
    if (footerChars + sep + overflowLine.length <= footerBudget) {
      footerLines.push(overflowLine);
    } else if (overflowLine.length <= footerBudget) {
      while (footerLines.length > 0 && footerLines.join('\n').length + 1 + overflowLine.length > footerBudget) {
        footerLines.pop();
      }
      footerLines.push(overflowLine);
    }
  }

  const keptPins: LibraryPinToken[] = [];
  const bodyLines: string[] = [];
  const footerBaseLen = footerLines.join('\n').length;
  const pinReserve = bundle!.pins.length > 0 ? Math.min(1800, JSON.stringify(bundle!.pins).length + 24) : 0;
  const truncationNote = '[additional reference_library_evidence items omitted to fit budget]';
  const itemBudget = Math.max(0, maxChars - header.length - footerBaseLen - pinReserve - truncationNote.length - 16);

  let usedBodyChars = 0;
  let omittedItems = 0;

  for (const grp of bundle!.groups) {
    const groupItems = bundle!.items.filter((i) => i.evidence_group === grp.evidence_group);
    if (groupItems.length === 0) continue;
    const safeLabel = sanitizeLibraryMetaField(grp.label, 96);
    const safeCaveat = sanitizeLibraryMetaField(grp.caveat, 160);
    const grpHeader = `## ${safeLabel} (${grp.item_count})${safeCaveat ? ` — ${safeCaveat}` : ''}`;
    const renderedGroupItems: string[] = [];
    let grpChars = grpHeader.length + 1;

    for (const it of groupItems) {
      const rendered = renderSingleItemLines(it).join('\n');
      if (usedBodyChars + grpChars + rendered.length + 1 > itemBudget) {
        omittedItems++;
        continue;
      }
      renderedGroupItems.push(rendered);
      grpChars += rendered.length + 1;
      const roomDenied = Boolean(it.room_access && it.room_access.readable !== true);
      if (it.pin && !roomDenied) keptPins.push(it.pin);
    }
    if (renderedGroupItems.length > 0) {
      bodyLines.push(grpHeader, ...renderedGroupItems);
      usedBodyChars += grpChars;
    }
  }

  if (omittedItems > 0) {
    bodyLines.push(truncationNote);
  }

  const isSafePinValue = (val: string, maxLen: number): boolean => {
    if (!val || val.length > maxLen) return false;
    if (/[\r\n\t\x00-\x1f\x7f<>]/.test(val)) return false;
    if (/[`~]{3,}/.test(val)) return false;
    if (/\[\s*(?:gbrain|AGENT)\b/i.test(val)) return false;
    if (neutralizeToolCalls(val, false) !== val) return false;
    return true;
  };
  const sanitizePinForText = (pin: LibraryPinToken): LibraryPinToken | null => {
    if (
      !isSafePinValue(pin.library_slug, 64)
      || !isSafePinValue(pin.snapshot_id, 128)
      || !isSafePinValue(pin.object_sha256, 64)
      || (pin.citation_id && !isSafePinValue(pin.citation_id, 2048))
    ) {
      return null;
    }
    return {
      library_slug: pin.library_slug,
      snapshot_id: pin.snapshot_id,
      object_sha256: pin.object_sha256,
      citation_id: pin.citation_id,
      ...(pin.publication_key && isSafePinValue(pin.publication_key, 512) ? { publication_key: pin.publication_key } : {}),
      ...(pin.revision_id && isSafePinValue(pin.revision_id, 256) ? { revision_id: pin.revision_id } : {}),
      grant_epoch: pin.grant_epoch,
    };
  };

  const finalLines = [header, ...bodyLines, ...footerLines];
  const rawPinsToEmit = bundle!.items.length > 0 ? keptPins : bundle!.pins;
  const pinsToEmit = rawPinsToEmit.map(sanitizePinForText).filter((p): p is LibraryPinToken => p !== null);
  if (pinsToEmit.length > 0) {
    const pinsLine = `library_pins: ${JSON.stringify(pinsToEmit)}`;
    if (finalLines.join('\n').length + pinsLine.length + 1 <= maxChars) {
      finalLines.push(pinsLine);
    } else if (pinsToEmit.length > 0) {
      // Fit as many whole pins as fit inside remaining chars
      const subset: LibraryPinToken[] = [];
      for (const pin of pinsToEmit) {
        const cand = `library_pins: ${JSON.stringify([...subset, pin])}`;
        if (finalLines.join('\n').length + cand.length + 1 > maxChars) break;
        subset.push(pin);
      }
      if (subset.length > 0) finalLines.push(`library_pins: ${JSON.stringify(subset)}`);
    }
  }

  return finalLines.join('\n');
}

export function formatCliLibraryEvidenceBlock(meta: Record<string, unknown> | null | undefined): string {
  const lb = (meta as { library_evidence?: LibraryEvidenceBundle } | null | undefined)?.library_evidence;
  const block = formatLibraryEvidenceBlock(lb);
  return block ? `\n${block}\n` : '';
}

export function withCliLibraryEvidenceJson<T>(doc: T, meta: Record<string, unknown> | null | undefined): T | (Record<string, unknown> & { library_evidence: LibraryEvidenceBundle }) {
  const lb = (meta as { library_evidence?: LibraryEvidenceBundle } | null | undefined)?.library_evidence;
  if (!lb || !hasVisibleLibraryEvidence(lb)) return doc;
  if (Array.isArray(doc)) return { results: doc, library_evidence: lb };
  if (doc && typeof doc === 'object') return { ...(doc as Record<string, unknown>), library_evidence: lb };
  return doc;
}
