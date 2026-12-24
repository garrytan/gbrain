/**
 * Likely duplicate pages, listed and never merged (#13156).
 *
 * Runs at the top of `extract_facts`. A fact about a bare name used to create
 * a top-level stub (`alice.md` at the brain root) next to the person's page
 * (`people/alice-example`). This pass looks at top-level pages with no text of
 * their own and lists the pages each may duplicate, with the reason. Until
 * v0.60.882.0 it also moved the stub's facts and links and deleted the stub and
 * its file, on a guess from the name and without knowing every record that
 * hung off the page. A person decides instead: `merged_into: <page>` in the
 * stub's frontmatter points lookups and links at the other page and deletes
 * nothing, and `distinct_from: <page>` says they differ; either one takes the
 * pair off the list.
 *
 * Read-only: no page, fact, link or file changes, so it takes no writer lock.
 * It looks at up to 50 top-level pages per run (`GBRAIN_PHANTOM_REDIRECT_LIMIT`)
 * and the next run goes on after the last one; only that position and the
 * `phantoms-*.jsonl` audit lines are written.
 */

import type { Action } from '../agent-output.ts';
import type { BrainEngine } from '../engine.ts';
import { bodyUnread } from '../page-body/page-shape.ts';
import { findLikelyDuplicates, retiredPageSql, type DuplicateReason } from '../entities/resolve.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../facts-fence.ts';
import { locateOutsideCode } from '../fence-scan.ts';
import { isAborted } from '../abort-check.ts';
import { logPhantomEvent } from '../facts/phantom-audit.ts';
import { ItemRun } from '../item-failure.ts';
import { rotationAfter, saveRotation } from '../repair/rotation.ts';

export interface LikelyDuplicate {
  /** The top-level page. */
  page: string;
  duplicate_of: string;
  reason: DuplicateReason;
}

export interface DuplicatePassResult {
  scanned: number;
  duplicates: LikelyDuplicate[];
  /** True when top-level pages remain after this run's window; the next run goes on after the last one examined. */
  more_pending: boolean;
  /** Pages whose check threw an item-scoped error; each is checked again when the position next reaches it. */
  failures: Array<{ key: string; code: string; message: string; fix: Action }>;
  /** Set when most examined pages failed (item_failures_systemic): the pass stopped and its position did not move. */
  stopped?: { code: string; message: string };
}

const DEFAULT_LIMIT = 50;
/** Pairs the phase summary prints; all of them are in its details. */
const SHOWN = 5;
/** op_checkpoints op (fingerprint: source id) holding the last top-level slug a pass examined; '' after a pass reaches the end. */
export const DUPLICATE_PAGES_CURSOR_OP = 'phantom-redirect-cursor';

const REASON_TEXT: Readonly<Record<DuplicateReason, string>> = {
  same_name: 'same name',
  longer_name: 'its name starts the same',
  similar_name: 'similar name',
};

export function emptyDuplicatePassResult(): DuplicatePassResult {
  return { scanned: 0, duplicates: [], more_pending: false, failures: [] };
}

/** The list as the cycle report prints it, or '' when there is nothing to list. */
export function duplicateSummary(duplicates: readonly LikelyDuplicate[]): string {
  if (duplicates.length === 0) return '';
  const shown = duplicates.slice(0, SHOWN).map(d => `${d.page} and ${d.duplicate_of} (${REASON_TEXT[d.reason]})`).join(', ');
  return `; ${duplicates.length} likely duplicate pair(s) to review, nothing merged: ${shown}`
    + (duplicates.length > SHOWN ? `, +${duplicates.length - SHOWN} more in details` : '');
}

/**
 * Strip frontmatter (already absent from `compiled_truth`), the leading H1
 * heading, and the entire `## Facts` fenced block. Returns the residue
 * with whitespace trimmed: empty for a stub (`# alice` and maybe a facts
 * fence), non-empty for a top-level page with text of its own.
 */
export function stripFenceAndFrontmatterAndLeadingH1(body: string): string {
  if (!body) return '';
  let working = body;

  // 1. Strip the entire `## Facts\n\n<fence>...<fence>` block. We grab
  //    the `## Facts` heading too (with surrounding blank lines) so the
  //    section header doesn't count as residue.
  const located = locateOutsideCode(working, FACTS_FENCE_BEGIN, FACTS_FENCE_END);
  const beginIdx = located.beginIdx;
  const endIdx = beginIdx >= 0 ? located.endIdx : -1;
  if (beginIdx !== -1 && endIdx !== -1) {
    // Walk backward from beginIdx to swallow a leading `## Facts\n\n`
    // (or `## facts\n\n` — case-insensitive markdown headings).
    let headingStart = beginIdx;
    // Skip whitespace-only lines before the marker.
    while (headingStart > 0 && working[headingStart - 1] !== '\n') headingStart--;
    // Walk back over the blank line(s).
    while (headingStart > 0) {
      const prevLineEnd = headingStart - 1;
      const prevLineStart = working.lastIndexOf('\n', prevLineEnd - 1) + 1;
      const prevLine = working.slice(prevLineStart, prevLineEnd);
      if (prevLine.trim() === '') {
        headingStart = prevLineStart;
        continue;
      }
      if (/^#{1,6}\s+facts\b/i.test(prevLine)) {
        headingStart = prevLineStart;
      }
      break;
    }
    working = working.slice(0, headingStart)
      + working.slice(endIdx + FACTS_FENCE_END.length);
  }

  // 2. Strip the leading H1 (` # text\n` at the very top — stubs
  //    open with `# <slug>`).
  working = working.replace(/^\s*#\s+[^\n]*\n?/, '');

  // 3. Whitespace-trim. Empty (or only whitespace) is the gate.
  return working.trim();
}

function distinctFrom(frontmatter: Record<string, unknown> | null | undefined): Set<string> {
  const value = frontmatter?.distinct_from;
  return new Set((Array.isArray(value) ? value : [value]).filter((v): v is string => typeof v === 'string'));
}

export async function listDuplicatePages(
  engine: BrainEngine,
  sourceId: string,
  dryRun: boolean,
  signal?: AbortSignal,
): Promise<DuplicatePassResult> {
  const result = emptyDuplicatePassResult();
  const configured = parseInt(process.env.GBRAIN_PHANTOM_REDIRECT_LIMIT ?? '', 10);
  const limit = configured > 0 ? configured : DEFAULT_LIMIT;
  const after = await rotationAfter(engine, DUPLICATE_PAGES_CURSOR_OP, sourceId) ?? '';
  const rows = await engine.executeRaw<{ slug: string }>(
    `SELECT slug FROM pages
      WHERE source_id = $1 AND deleted_at IS NULL AND slug NOT LIKE '%/%' AND NOT ${retiredPageSql('pages')} AND slug > $3
      ORDER BY slug ASC LIMIT $2`,
    [sourceId, limit + 1, after],
  );
  result.more_pending = rows.length > limit;

  const run = new ItemRun('extract_facts.duplicate_pages');
  let examined: string | null = null;
  for (const { slug } of rows.slice(0, limit)) {
    if (isAborted(signal)) break;
    try {
      const page = await engine.getPage(slug, { sourceId });
      examined = slug;
      if (!page) continue;
      result.scanned += 1;
      if (!bodyUnread(page) && stripFenceAndFrontmatterAndLeadingH1(page.compiled_truth ?? '') === '') {
        const distinct = distinctFrom(page.frontmatter);
        for (const found of await findLikelyDuplicates(engine, sourceId, slug, page.type)) {
          if (distinct.has(found.slug) || distinctFrom((await engine.getPage(found.slug, { sourceId }))?.frontmatter).has(slug)) continue;
          result.duplicates.push({ page: slug, duplicate_of: found.slug, reason: found.reason });
          if (!dryRun) logPhantomEvent({ outcome: 'likely_duplicate', phantom_slug: slug, canonical_slug: found.slug, reason: found.reason, source_id: sourceId });
        }
      }
      run.succeed();
    } catch (err) {
      const { failure, systemic } = run.record(slug, err);
      result.failures.push({ key: slug, code: failure.code, message: failure.message,
        fix: { argv: ['gbrain', 'dream', '--phase', 'extract_facts', '--source', sourceId], consent: [], actor: 'agent', requires_exclusive: false,
          why: `Reruns the facts phase for ${sourceId}; the duplicate check looks at ${slug} again after it has been through the other top-level pages.` } });
      if (systemic) {
        result.stopped = { code: 'item_failures_systemic', message: systemic.message };
        break;
      }
    }
  }
  const next = !isAborted(signal) && rows.length <= limit ? '' : examined;
  if (!dryRun && !result.stopped && next !== null && next !== after) await saveRotation(engine, DUPLICATE_PAGES_CURSOR_OP, sourceId, next);
  return result;
}
