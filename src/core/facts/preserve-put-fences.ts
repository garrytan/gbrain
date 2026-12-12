import type { BrainEngine } from '../engine.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, hasRepeatedFactsFenceMarker, parseFactsFenceFor } from '../facts-fence.ts';
import { indexOfOutsideCode, scanMarkdownCode } from '../fence-scan.ts';
import { scanCanonicalFences } from '../fence-repair/refusal.ts';
import type { ParsedPage } from '../import-file.ts';
import {
  MANAGED_FENCES, appendExtractedFences, extractAndStripManagedFences,
  normalizeForOutsideFenceComparison,
} from '../page-state/db-only-fences.ts';
import { quotedFenceRows } from '../persistence/canonical-projections.ts';
import { stableJson } from '../persistence/digest.ts';
import type { WriteRequest } from '../persistence/model.ts';
import { pageFix, pageRefusal } from '../persistence/page-prepare.ts';
import { FORCED_FACTS_CONFLICT } from '../persistence/semantic.ts';
import type { Page } from '../types.ts';
import { preserveWithdrawnFenceRows } from './withdrawal.ts';

const FACTS = MANAGED_FENCES.filter(spec => spec.kind === 'facts');
type Sections = { body: string; tail: string };

function restoreSection(incoming: string, stored: string, extracted: ReturnType<typeof extractAndStripManagedFences>): string {
  if (!extracted.spans.length) return incoming;
  const normalized = (text: string) => normalizeForOutsideFenceComparison(text.replaceAll('\r\n', '\n'));
  if (normalized(incoming) === normalized(extracted.stripped)) return stored;
  const result = appendExtractedFences(incoming, extracted.spans);
  return incoming.includes('\r\n') && !/(?<!\r)\n/.test(incoming) ? result.replace(/(?<!\r)\n/g, '\r\n') : result;
}

function hasExactFactsFenceMarker(text: string): boolean {
  if (!text || (!text.includes(FACTS_FENCE_BEGIN) && !text.includes(FACTS_FENCE_END))) return false;
  const code = scanMarkdownCode(text);
  return indexOfOutsideCode(text, FACTS_FENCE_BEGIN, 0, code) !== -1
    || indexOfOutsideCode(text, FACTS_FENCE_END, 0, code) !== -1;
}

export function preserveOmittedFactsFence(incoming: Sections, stored: Sections, slug: string): Sections & { preserved: boolean } {
  const unchanged = { ...incoming, preserved: false };
  if (hasExactFactsFenceMarker(incoming.body) || hasExactFactsFenceMarker(incoming.tail)) return unchanged;
  const body = extractAndStripManagedFences(stored.body, FACTS);
  const tail = extractAndStripManagedFences(stored.tail, FACTS);
  if ((!body.spans.length && !tail.spans.length) || body.unbalancedKinds.length || tail.unbalancedKinds.length
    || hasRepeatedFactsFenceMarker(stored.body) || hasRepeatedFactsFenceMarker(stored.tail)) return unchanged;
  const scan = scanCanonicalFences({ compiled_truth: stored.body, timeline: stored.tail, slug });
  if (scan.defects.some(d => d.fence === 'facts')) return unchanged;
  const quoted = quotedFenceRows([['body', incoming.body], ['timeline', incoming.tail]]);
  if (quoted.facts.size && scan.facts.some(f => quoted.facts.has(`${f.rowNum}:${f.claim}`))) return unchanged;
  return {
    preserved: true,
    body: restoreSection(incoming.body, stored.body, body),
    tail: restoreSection(incoming.tail, stored.tail, tail),
  };
}

export async function assertForcedFactsFenceUnchanged(engine: BrainEngine, row: WriteRequest, stored: Page, candidate: ParsedPage): Promise<void> {
  const body = await preserveWithdrawnFenceRows(engine, row.source_id, stored.compiled_truth, row.slug);
  const tail = await preserveWithdrawnFenceRows(engine, row.source_id, stored.timeline ?? '', row.slug);
  const rows = (text: string) => parseFactsFenceFor(text, { slug: row.slug }).facts.sort((a, b) => a.rowNum - b.rowNum);
  const hasStoredFence = hasExactFactsFenceMarker(body) || hasExactFactsFenceMarker(tail);
  const prior = [rows(body), rows(tail)];
  const broken = [body, tail].some(text => hasRepeatedFactsFenceMarker(text) || extractAndStripManagedFences(text, FACTS).unbalancedKinds.length);
  if (!broken && (!hasStoredFence
    || stableJson(prior) === stableJson([rows(candidate.compiled_truth), rows(candidate.timeline ?? '')]))) return;
  throw pageRefusal('revision_conflict', FORCED_FACTS_CONFLICT, row, 'A forced replacement cannot change stored facts.',
    pageFix(row.source_id, row.slug));
}
