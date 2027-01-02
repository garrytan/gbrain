/**
 * v0.41.13.0 T19 retrofit note: extract has TWO sources (fs walk + db
 * walk) and TWO data kinds (links + timeline). Each combination has its
 * own buffer-then-flush pattern at BATCH_SIZE. The
 * `src/core/progressive-batch/` primitive's stage model is a poor fit
 * here because (a) extraction is pure deterministic regex (no LLM cost
 * to gate), (b) the cost-cap value-add lives at the embed step that
 * follows extract, not at extract itself, and (c) wrapping 4 separate
 * batch sites in the primitive would balloon the diff without
 * observable operator value. Filed in TODOS.md as v0.41.14.0+ if the
 * primitive's audit JSONL value justifies the ceremony. No code change
 * in v0.41.13.0; cost-free extract continues as-is.
 *
 * gbrain extract — Extract links and timeline entries from brain content.
 *
 * Two data sources:
 *   --source fs  (default): walk markdown files on disk
 *   --source db           : iterate pages from the engine (works for brains
 *                           with no local checkout, e.g. live MCP servers)
 *
 * Subcommands:
 *   gbrain extract links    [--source fs|db] [--dir <brain>] [--dry-run] [--json] [--type T] [--since DATE]
 *   gbrain extract timeline [--source fs|db] [--dir <brain>] [--dry-run] [--json] [--type T] [--since DATE]
 *   gbrain extract all      [--source fs|db] [--dir <brain>] [--dry-run] [--json] [--type T] [--since DATE]
 *
 * The DB-source path uses the v0.10.3 graph extractor (typed link inference,
 * within-page dedup, snapshot iteration so concurrent writes don't corrupt
 * pagination). FS-source preserves the original v0.10.1 walker behavior.
 *
 * `--since DATE` semantics (#4304): the filter compares against the page's
 * `updated_at` — the row's last DB-write time ("touched since"). Import,
 * sync, enrichment, and extraction stamps all advance `updated_at`, so
 * `--since` means "pages touched after DATE", NOT "pages whose content is
 * dated after DATE" (that would be `effective_date`; a `--since-created`
 * flag keyed on `created_at` is a filed follow-up). On the DB-source path
 * the filter is applied to the (slug, source_id, updated_at) refs BEFORE
 * any full-page fetch, so a narrow --since window doesn't round-trip the
 * whole corpus through getPage.
 */

import { readFileSync, existsSync } from 'fs';
import { classifyItemFailure } from '../core/item-failure.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { ATTENDANCE_REPAIR_HELP, isAttendanceRepairRequest } from './extract-attendance-repair.ts';
import { join, relative, dirname } from 'path';
import type { BrainEngine, LinkBatchInput, TimelineBatchInput } from '../core/engine.ts';
import { isMissingSchemaObject } from '../core/utils.ts';
import type { PageType } from '../core/types.ts';
import { parseMarkdown } from '../core/markdown.ts';
import { resolveCandidateSources, resolveLinkFallbackDefault, slugAliasFollower, loadLinkPageMetadata, capturedLinkEndpoints, fileLinkOwnership, replaceFileLinks, replacePageFileLinks, isLinkPageMetadataAttendanceOrigin, isSelfSupersedesLinkRow, exactSupersedesCandidates, RESOLVER_EXACT_SUPERSEDES, type LinkPageMetadata } from '../core/link-reconciliation.ts';
import { extractPlainTextBodyAttendees, isAttendanceOriginPage, isTranscriptLikeOrigin, parseAttendanceEntry } from '../core/attendance-extraction.ts';
import { isRetiredPageFrontmatter } from '../core/entities/resolve.ts';
import { collectWantedLinks, isTranscriptOriginForWantedLinks, isWantedPagesEnabled, wantedReadAt } from '../core/wanted-links.ts';
import { readLineGrammarSettings, statedRelationTypes } from '../core/line-grammar.ts';
import { effectiveLinkExtractorWatermark, laterInstant, linkExtractorWatermarkFor } from '../core/link-extraction-watermark.ts';
import { concurrentWriteSkipLine, replaceDerivedLinksBatchOrReplay, replaceDerivedLinksDeferringConflicts, settingsChangedSkipLine, unknownSourceSkipLine, type DerivedLinkBatchItem, type UnknownSourceSkip } from '../core/derived-links.ts';
import { derivedLinkLockTimeoutOpt } from '../core/derived-link-lock.ts';
import { appendCommittedBuckets, clearExtractDbLinksCheckpoint, extractDbLinksScope, filterResumedWalkRefs, loadExtractDbLinksCheckpoint, saveExtractDbLinksCheckpoint, seedPendingRetry } from '../core/extract-db-progress.ts';
import { pageSnapshotKey } from '../core/page-snapshot-batch.ts';
import { PageRevisionConflictError, type PageSnapshot } from '../core/page-state/types.ts';
import { LostWrites, extractionWrite, timelineSnapshotRefs } from '../core/extract-watermark.ts';
export { reconcileSourceLinks, type SourceLinkReconciliationResult } from '../core/link-reconciliation.ts';
export { extractMarkdownLinks } from '../core/link-extraction.ts';
import {
  extractPageLinks, parseTimelineEntries, deriveTimelineAnchor, inferLinkType, makeResolver,
  attendanceEvidenceRanges, hasAttendanceEvidence, resolvedLinkCandidate, orientCanonicalAttendance, extractMarkdownLinks,
  extractFrontmatterLinks, isGlobalBasenameEnabled, isCrossSourceLinksEnabled, WIKILINK_BASENAME_LINK_TYPE,
  buildBasenameIndex, queryBasenameIndex, stripCodeBlocks, normalizeBasename, exactSlugCandidates, parseInlineCitationTimelineEntries,
  LINK_EXTRACTOR_VERSION_TS, type UnresolvedFrontmatterRef, type LinkCandidate, type LinkExtractionPack,
} from '../core/link-extraction.ts';
import { closedMarkAt, closedRanges } from '../core/closed-text.ts';
import { withPageSlug } from '../core/link-target-roles.ts';
import { TextScanLimitError } from '../core/text-scan.ts';
// #3190: pack-aware link typing on every extract surface (db/stale/fs).
import { loadActivePackForLocalEngine } from '../core/schema-pack/best-effort.ts';
import { resolveIncludeFrontmatter } from '../core/extract-frontmatter.ts';
import { inferLinkTypeFromPack, ownsAttendanceInference } from '../core/schema-pack/link-inference.ts';
import { PageRegexBudget } from '../core/schema-pack/redos-guard.ts';
export { extractTimelineFromContent, type ExtractedTimelineEntry } from '../core/timeline-extract.ts';
import { extractTimelineFromContent, pruneTimelineOrphans, retractRemovedTimelineEntries, segmentedTimelineText, type ExtractedTimelineEntry } from '../core/timeline-extract.ts';
import { managedPersistenceEnabled } from '../core/persistence/ownership.ts';
import { addProjectedPageTimeline, addProjectedTimelineBatch } from '../core/trust/timeline-projection.ts';
import { createProgress } from '../core/progress.ts';
import { getCliOptions, cliOptsToProgressOptions } from '../core/cli-options.ts';
import { pathToSlug, slugifyPath, slugifySegment, readMetafilePagesMode, DEFAULT_METAFILE_PAGES_MODE, type MetafilePagesMode } from '../core/sync.ts';
import { extractRoot, indexEngineMarkdownTree, indexSlugPath, isRegularNoSymlinkPath, linkTargetSlugs, markdownWalk, seedPageTypes, withEndpointPageTypes, withPreservedLinkTargets, type MarkdownTree, type PageTypeLookup } from './extract-tree.ts';
// v0.41.18.0: withRetry + isRetryableConnError + WithRetryOpts moved to
// src/core/retry.ts as the canonical primitive. Engine methods
// (addLinksBatch/addTimelineEntriesBatch/upsertChunks) now self-retry via
// engine-level wrap; call sites here will be unwrapped in T4. Re-exported
// from this module for now to preserve any out-of-tree callers' import paths;
// the next major version may drop the re-export.
import { withRetry, isRetryableConnError } from '../core/retry.ts';
export { withRetry };
export type { WithRetryOpts } from '../core/retry.ts';
import { buildGazetteer, findMentionedEntities, hashGazetteer } from '../core/by-mention.ts';
import { pageMentions, runMentionPass, type MentionPassResult } from '../core/mentions/pass.ts';
import type { LinkExtractionFailure, LinkExtractionSystemic } from '../core/persistence/links-maintenance.ts';
import { activeSourceIds } from '../core/mentions/policy.ts';
import { archivedMentionTargets } from '../core/engine-sql/archived-mention-targets.ts';
import { formatMentionSummary, linkPhaseDeadline, mentionJsonFields, previewMentionPass } from '../core/mentions/stale.ts';
// #4611: the cross-source link fallback follows the configured
// `sources.default` (validated shape) instead of the literal 'default'.
import {
  loadOpCheckpoint, recordCompleted, clearOpCheckpoint, mentionsFingerprint,
} from '../core/op-checkpoint.ts';
import { isQuarantined, quarantinedSlugs } from '../core/quarantine.ts';
// v0.41.15.0 (T7, D9): --workers N for the fs-walk inner loops via the
// shared sliding-pool helper + PGLite-clamp wrapper.
import { runSlidingPool } from '../core/worker-pool.ts';
import { isAborted } from '../core/abort-check.ts';
import { parseWorkers, resolveWorkersWithClamp } from '../core/sync-concurrency.ts';
import { linksToDefaultSource, loadAllSources, parseSourceConfig } from '../core/sources-load.ts';
import { plannerStatsForLinkDrain } from '../core/planner-stats.ts';
import { isSegmentedPage, withoutBody } from '../core/page-body/page-shape.ts';
import { extractSegmentedPageLinks } from '../core/page-body/segment-links.ts';
import { STALE_TIME_BUDGET_MS, formatStaleCounts, staleExtractionCounts } from '../core/extraction-lag.ts';
import { assertStaleSourceModeUnambiguous, parseStaleLimitArg } from './extract-stale-options.ts';
import { withoutGuestSources } from '../core/guests/derived.ts';

// Batch size for addLinksBatch / addTimelineEntriesBatch.
// Postgres bind-parameter limit is 65535. Links use 4 cols/row → 16K hard ceiling;
// timeline uses 5 cols/row → 13K hard ceiling. 100 is conservative on round-trip
// count but safe at any future schema width and keeps per-batch error blast radius
// small (a malformed row aborts at most 100, not thousands).
const BATCH_SIZE = 100;

// v0.42.7 (#1696): keyset batch size for `extract --stale`. SMALL by design —
// listStalePagesForExtraction returns page CONTENT (compiled_truth + timeline),
// which is unbounded (25MB transcript pages exist). The LIMIT is the only memory
// bound: the per-batch byte cap CDX-5 described can't run post-fetch (the fetch
// itself is the OOM point), so a small default count is the real safety net —
// 25 caps the worst case at ~625MB even if every page is a 25MB transcript.
// Normal pages are KBs; raise via GBRAIN_EXTRACT_STALE_BATCH for throughput.
const STALE_BATCH_SIZE = Math.max(1, Number(process.env.GBRAIN_EXTRACT_STALE_BATCH) || 25);
// v0.42.7: wall-clock budget for one `extract --stale` invocation (default 30 min; `--catch-up` removes it). It lives
// with the shared extraction-lag read (#6803) so doctor's and the sync nudge's estimates use it; re-exported for the
// #2849 deferred-sweep submitters, which derive their job timeout_ms from it.
export { STALE_TIME_BUDGET_MS };

/**
 * v0.42.7 (#1696): best-effort extraction stamp for the source-correct write
 * sites (inline sync, `extract --source db`). Wraps `markPagesExtractedBatch`
 * and NEVER throws — a stamp failure here just means the page stays "stale" and
 * gets swept by `extract --stale` later. Do NOT use this in the `--stale` sweep
 * itself: there the stamp is the resume mechanism and a failure must surface
 * (CDX-4 — see extractStaleFromDB).
 */
/** S4 (P2.18): one page's completion of a DB extract phase, at the revision that phase read. */
export const extractCompletionKey = (sourceId: string, slug: string, revision: string) => `${sourceId}\0${slug}\0${revision}`;

/** S4 (P2.18): stamp only pages both DB phases completed at the same revision (and still live there). */
async function stampCompletedIntersection(engine: BrainEngine, links: Set<string>, timeline: Set<string>): Promise<void> {
  const both = [...timeline].filter(key => links.has(key)).map(key => key.split('\0') as [string, string, string]);
  const at = both.length ? laterInstant(new Date().toISOString(), await effectiveLinkExtractorWatermark(engine).catch(() => LINK_EXTRACTOR_VERSION_TS)) : '';
  for (let i = 0; i < both.length; i += BATCH_SIZE) {
    const chunk = both.slice(i, i + BATCH_SIZE);
    const live = await engine.executeRaw<{ slug: string; source_id: string }>(`SELECT p.slug,p.source_id FROM pages p
      JOIN unnest($1::text[],$2::text[],$3::text[]) AS t(source_id,slug,revision) ON p.source_id=t.source_id AND p.slug=t.slug WHERE p.knowledge_revision::text=t.revision AND p.deleted_at IS NULL`,
      [chunk.map(k => k[0]), chunk.map(k => k[1]), chunk.map(k => k[2])]);
    await stampExtracted(engine, live, at);
  }
}

export async function stampExtracted(
  engine: BrainEngine,
  refs: Array<{ slug: string; source_id: string; extractedAt?: string }>,
  at: string = new Date().toISOString(),
): Promise<void> {
  if (refs.length === 0) return;
  try {
    const stamped = await engine.markPagesExtractedBatch(refs, at);
    // #3957: a shortfall means some refs matched no pages row — the classic
    // cause is a wrong/defaulted source_id ('default' stamped while the pages
    // live in a named source), which used to fail silently and leave the
    // "stale" backlog growing forever while every sweep claimed success.
    // Still best-effort (unstamped pages just stay visible to extract --stale),
    // but now observable. stderr, never stdout (bulk-path output discipline).
    if (stamped < refs.length) {
      process.stderr.write(
        `[extract] watermark stamped ${stamped}/${refs.length} page(s) — ` +
        `${refs.length - stamped} ref(s) matched no page (wrong source_id or not yet synced); ` +
        `they remain visible to 'gbrain extract --stale'\n`,
      );
    }
  } catch { /* best-effort: page stays stale, extract --stale re-sweeps it */ }
}

/**
 * #3957 review (D4 rule): snapshot each ref's CURRENT `pages.updated_at`
 * BEFORE extraction reads content, so the eventual watermark stamp carries
 * the row's read updated_at instead of now(). A now() stamp is a FUTURE
 * watermark relative to the row — a concurrent edit landing between the
 * content read and the stamp would be masked (page reads fresh with stale
 * extraction). Stamping the pre-read value keeps the race honest: the edit
 * advances updated_at past the stamp and the page re-extracts next run.
 *
 * Values are the full-µs `to_char` projection (#1768 — a ms-truncated JS
 * Date stays strictly below the DB value on Postgres and the page never
 * clears) and are lifted to LINK_EXTRACTOR_VERSION_TS when older
 * (GREATEST(updated_at, versionTs) — same rule as extractStaleFromDB, so an
 * old page can't be stamped below the version clause and loop forever).
 *
 * Returns a map keyed `${source_id}\u0000${slug}`. Refs with no live pages
 * row at snapshot time are ABSENT — callers must skip stamping them (a row
 * created mid-run was never read; it stays stale and is swept later).
 */
async function snapshotStampTimes(
  engine: BrainEngine,
  refs: Array<{ slug: string; source_id: string }>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const versionTs = await effectiveLinkExtractorWatermark(engine);
  const versionMs = Date.parse(versionTs);
  for (let i = 0; i < refs.length; i += BATCH_SIZE) {
    const batch = refs.slice(i, i + BATCH_SIZE);
    const rows = await engine.readPageStampTimes(batch.map(r => r.slug), batch.map(r => r.source_id));
    for (const r of rows) {
      const iso = Date.parse(r.updated_at_iso) >= versionMs ? r.updated_at_iso : versionTs;
      out.set(`${r.source_id}\u0000${r.slug}`, iso);
    }
  }
  return out;
}

/** Attach snapshot stamps to refs, dropping refs the snapshot never saw. */
function refsWithSnapshotStamps(
  refs: Array<{ slug: string; source_id: string }>,
  stamps: Map<string, string>,
): Array<{ slug: string; source_id: string; extractedAt: string }> {
  const out: Array<{ slug: string; source_id: string; extractedAt: string }> = [];
  for (const r of refs) {
    const at = stamps.get(`${r.source_id}\u0000${r.slug}`);
    if (at) out.push({ slug: r.slug, source_id: r.source_id, extractedAt: at });
  }
  return out;
}

export { resolveCandidateSources, resolveLinkFallbackDefault, type CandidateSourceResolution } from '../core/link-reconciliation.ts';

// isRetryableConnError reference retained for any inline classification at
// call sites. Engine-level retry uses the same predicate via core/retry.ts.
void isRetryableConnError;

export function logBatchRetry(
  label: string,
  snapshotLen: number,
  err: unknown,
  jsonMode: boolean,
): void {
  if (jsonMode) return;
  const msg = err instanceof Error ? err.message : String(err);
  console.error(
    `[${label}] connection blip, retrying ${snapshotLen} rows in 500ms (${msg})`,
  );
}

// --- Types ---

export interface ExtractedLink {
  from_slug: string;
  to_slug: string;
  link_type: string;
  context: string;
  // Issue #972: provenance for FS-source edges. Set to 'wikilink-resolved'
  // on basename-matched bare wikilinks so the FS path tags them the same way
  // the DB / put_page paths do. Undefined for ordinary markdown edges (the
  // engine defaults those to 'markdown').
  link_source?: string;
  origin_slug?: string;
  origin_field?: string;
}

interface ExtractResult {
  /** Pages whose text took too long to read; their links are unfinished. */
  skipped_unfinished?: number;
  skipped_lock_busy?: number;
  links_created: number;
  timeline_entries_created: number;
  pages_processed: number;
  /** #2589: drop counters, present on the DB links path only (additive). */
  skipped_missing_target?: number;
  skipped_attendance_incomplete?: number;
  skipped_cross_source?: number;
  /** #6272: pages a concurrent writer changed mid-run, left unstamped (DB links path, present when non-zero). */
  skipped_concurrent_write?: number;
  /** #6808: pages whose source (or a link target's) has no sources row, left unstamped; the first 20 named (DB paths, present when non-zero). */
  skipped_unknown_source?: number;
  unknown_source_pages?: UnknownSourceSkip[];
  /** #5904: timeline writes the writer refused or left pending (DB path); the command exits non-zero. */
  timeline_refused?: number;
  /** #10926: pages skipped by extract-ner because their body is stored in segments (present when non-zero). */
  skipped_segmented?: number;
  /** #13596: typed links the table refused or a failed write left out; the command exits non-zero. */
  links_lost?: number;
  /** Managed brains: pages whose extraction failed and stay stale, the first of them, and the sources stopped because most of their pages failed. */
  pages_failed?: number;
  failures?: LinkExtractionFailure[];
  systemic?: LinkExtractionSystemic[];
}

// --- Shared walker ---

export function walkMarkdownFiles(dir: string, metafilePages: MetafilePagesMode = DEFAULT_METAFILE_PAGES_MODE): { path: string; relPath: string }[] {
  // Descent-time pruning + emit-time isSyncable filter (closes #923, #202).
  // Pre-fix, this walker had only an ad-hoc dot-prefix exclusion and didn't
  // call isSyncable at all — so it descended into `node_modules/`, emitted
  // markdown files from there, AND ignored the canonical exclusion list
  // (`.raw/`, README.md, etc.). Now: pruneDir skips entire vendor
  // subtrees before recursion (saving IO), and isSyncable filters the emit
  // set against the canonical markdown-strategy rules.
  const files: { path: string; relPath: string }[] = [];
  for (const _ of markdownWalk(dir, dir, file => files.push(file), metafilePages)) { /* one directory done */ }
  return files;
}

/**
 * Slug → real on-disk relPath, for every markdown file under a brain dir.
 *
 * A slug is NOT a path. `pathToSlug` lowercases each segment and slugifies
 * it, so rebuilding a file's path as `join(dir, slug + '.md')` only finds
 * files whose names already happen to be slugs — `Meeting Notes.md` slugs to
 * `meeting-notes`, and `Report.md` only appears to round-trip on a
 * case-insensitive filesystem. Every per-slug extractor resolves through this
 * index instead, so a legitimately-named file is never mistaken for a
 * deleted one.
 *
 * Collisions are possible (two files can slug to one slug). The file whose
 * name IS the slug wins, which is exactly what the old reconstructed path
 * found; otherwise the first walked entry wins, so the choice never depends
 * on directory-read order.
 */
export function buildSlugPathIndex(
  files: ReadonlyArray<{ relPath: string }>,
): Map<string, string> {
  const index = new Map<string, string>();
  for (const file of files) indexSlugPath(index, pathToSlug(file.relPath), file.relPath);
  return index;
}

/**
 * Resolve one requested slug to its on-disk relPath: the index first, then
 * the legacy `slug + '.md'` reconstruction. The index only covers what
 * `walkMarkdownFiles` emits, but sync ADMITS files the walker never emits —
 * `_`-prefixed names, and dot-dirs waived via `sync.include_hidden` — and
 * those slugs still round-trip to their real path. Without the fallback the
 * per-slug extractors treated every such page as deleted and it imported
 * with no edges. Only a miss on BOTH means "no file behind this slug".
 */
export function resolveSlugRelPath(
  slugToPath: ReadonlyMap<string, string>,
  repoPath: string,
  slug: string,
): string | undefined {
  const indexed = slugToPath.get(slug);
  if (indexed !== undefined) return indexed;
  const legacy = `${slug}.md`;
  return isRegularNoSymlinkPath(repoPath, legacy) ? legacy : undefined;
}

// --- Link extraction ---

/**
 * Resolve a wikilink target to a canonical slug, given the directory of the
 * containing page and the set of all known slugs in the brain.
 *
 * Wiki KBs often use inconsistent relative depths. Authors omit one or more
 * leading `../` because they think in "wiki-root-relative" terms. Resolution
 * order (first match wins):
 *   1. Standard `join(fileDir, relTarget)` — exact relative path as written
 *   2. Ancestor search — strip leading path components from fileDir, retry
 *
 * Returns null when no matching slug is found (dangling link).
 */
export function resolveSlug(fileDir: string, relTarget: string, allSlugs: Set<string>): string | null {
  const targetNoExt = relTarget.endsWith('.md') ? relTarget.slice(0, -3) : relTarget;

  // Issue #1964: wikilinks carry raw Obsidian paths (`[[llm-wiki/entities/AI 3.0]]`)
  // but allSlugs holds sync-slugified slugs (`llm-wiki/entities/ai-3.0`). Try the
  // raw candidate first (back-compat), then the sync-consistent slugified form.
  const hit = (candidate: string): string | null => {
    if (allSlugs.has(candidate)) return candidate;
    const slugified = slugifyPath(candidate);
    if (slugified !== candidate && allSlugs.has(slugified)) return slugified;
    return null;
  };

  if (targetNoExt.startsWith('/')) return hit(targetNoExt.slice(1));

  const s1 = hit(join(fileDir, targetNoExt));
  if (s1) return s1;

  const parts = fileDir.split('/').filter(Boolean);
  for (let strip = 1; strip <= parts.length; strip++) {
    const ancestor = parts.slice(0, parts.length - strip).join('/');
    const candidate = hit(ancestor ? join(ancestor, targetNoExt) : targetNoExt);
    if (candidate) return candidate;
  }

  return null;
}

/**
 * Issue #972: return every slug whose basename matches `name` (the
 * final path segment, with case-insensitive + slugified fallback keys).
 * Pure-function variant of the resolver's `resolveBasenameMatches` that
 * reads a pre-loaded Set directly — no engine call. Used by the
 * FS-source path's `resolveSlugAll`.
 *
 * Matches are deterministically sorted (shortest-slug first, then
 * lexical) so repeated runs over the same brain produce stable edges.
 * Returns `[]` on empty input or no matches. W4.14: the shared matcher's index is built once per slug set (again only when it grows), not per wikilink.
 */
export function resolveBasenameMatchesFromSlugs(
  name: string, allSlugs: Set<string>,
): string[] {
  const cached = basenameIndexes.get(allSlugs);
  if (!cached || cached.size !== allSlugs.size) basenameIndexes.set(allSlugs, { size: allSlugs.size, index: buildBasenameIndex(allSlugs) });
  return queryBasenameIndex(basenameIndexes.get(allSlugs)!.index, name);
}
const basenameIndexes = new WeakMap<Set<string>, { size: number; index: ReturnType<typeof buildBasenameIndex> }>();

/**
 * Issue #972: multi-match variant of `resolveSlug`. Always tries the
 * existing ancestor walk first (preserving the v0.10.1 behavior); on
 * miss, falls back to basename lookup against `allSlugs` when
 * `opts.globalBasename === true`. Returns an array so the caller emits
 * one graph edge per matching page.
 *
 * Return shape:
 *   - Ancestor walk hits → `[ancestor_match]` (length 1)
 *   - Ancestor walk misses + globalBasename off → `[]`
 *   - Ancestor walk misses + globalBasename on + basename hits → all matches
 *   - Ancestor walk misses + globalBasename on + no basename hits → `[]`
 */
export function resolveSlugAll(
  fileDir: string, relTarget: string, allSlugs: Set<string>,
  opts: { globalBasename?: boolean } = {},
): string[] {
  const direct = resolveSlug(fileDir, relTarget, allSlugs);
  if (direct !== null) return [direct];
  if (!opts.globalBasename) return [];
  // Strip .md suffix + dirname so `[[struktura]]` (relTarget=`struktura.md`)
  // and `[[notes/struktura]]` (relTarget=`notes/struktura.md`) both query
  // for the basename `struktura`.
  const targetNoExt = relTarget.endsWith('.md') ? relTarget.slice(0, -3) : relTarget;
  const basename = targetNoExt.includes('/')
    ? targetNoExt.slice(targetNoExt.lastIndexOf('/') + 1)
    : targetNoExt;
  return resolveBasenameMatchesFromSlugs(basename, allSlugs);
}

/**
 * Directory-based link-type inference for the fs-source path.
 *
 * FS-source operates without a BrainEngine. We have paths, not pages. This
 * helper looks at source + target directories and returns a type aligned
 * with the canonical `inferLinkType` in link-extraction.ts (calibrated
 * verb-based inference for db-source).
 *
 * v0.13: aligned type names with link-extraction.ts (was: 'mention' →
 * 'mentions', 'attendee' → 'attended'). Diverged historically; the v0_13_0
 * migration normalizes any legacy rows on existing brains.
 */
function inferTypeByDir(fromDir: string, toDir: string, frontmatter?: Record<string, unknown>): string {
  const from = fromDir.split('/')[0];
  const to = toDir.split('/')[0];
  if (from === 'people' && to === 'companies') {
    if (Array.isArray(frontmatter?.founded)) return 'founded';
    // #3466: bare people/ -> companies/ adjacency is not evidence of
    // employment, so it gets the neutral 'mentions' verb instead of
    // 'works_at'. Real works_at edges still come from the two paths that
    // read actual evidence: the company:/companies: frontmatter fields
    // (FRONTMATTER_LINK_MAP) and employment phrasing in prose
    // (inferLinkType in link-extraction.ts).
    return 'mentions';
  }
  if (from === 'people' && to === 'deals') return 'involved_in';
  if (from === 'deals' && to === 'companies') return 'deal_for';
  return 'mentions';
}

async function loadSourceLinkPacks(engine: BrainEngine, sourceIds: string[], packs: Map<string, LinkExtractionPack | null>) {
  for (const sourceId of new Set(sourceIds)) {
    if (packs.has(sourceId)) continue;
    packs.set(sourceId, (await loadActivePackForLocalEngine(engine, { sourceId }))?.manifest ?? null);
  }
}

function loadFsPageTypes(files: MarkdownTree['files'], pack: LinkExtractionPack | null, extraTypes?: ReadonlyMap<string, string>): Map<string, string> {
  const types = seedPageTypes(extraTypes);
  const activePack = pack?.page_types ? { page_types: pack.page_types } : undefined;
  for (const file of files) {
    try { types.set(file.slug, parseMarkdown(readFileSync(file.path, 'utf-8'), file.relPath, { activePack }).type); }
    catch { types.set(file.slug, 'unknown'); }
  }
  return types;
}

/**
 * Old slugs of renamed pages (slug_aliases), mapped to their current slug when
 * that slug has a file in this walk. The old slugs join `allSlugs` so a link
 * written before the rename still resolves; a slug that is itself a live file
 * never becomes an alias.
 */
async function loadSlugAliasTargets(engine: BrainEngine, sourceId: string, allSlugs: Set<string>): Promise<Map<string, string>> {
  let rows: Array<{ alias_slug: string; canonical_slug: string }> = [];
  try {
    rows = await engine.executeRaw('SELECT alias_slug, canonical_slug FROM slug_aliases WHERE source_id = $1', [sourceId]);
  } catch (error) {
    if (!isMissingSchemaObject(error, 'table', 'slug_aliases')) throw error;
  }
  const aliases = new Map(rows.filter(row => !allSlugs.has(row.alias_slug) && allSlugs.has(row.canonical_slug))
    .map(row => [row.alias_slug, row.canonical_slug]));
  for (const alias of aliases.keys()) allSlugs.add(alias);
  return aliases;
}

export async function extractLinksFromFile(
  content: string, relPath: string, allSlugs: Set<string>,
  opts?: { includeFrontmatter?: boolean; globalBasename?: boolean; pack?: LinkExtractionPack | null;
    pageTypes?: PageTypeLookup; aliases?: ReadonlyMap<string, string>;
    lineGrammar?: { enabled?: boolean; allowUndeclaredTypes?: boolean }; sourceId?: string; slug?: string },
): Promise<ExtractedLink[]> {
  const links: ExtractedLink[] = [];
  // Renamed pages: `allSlugs` also holds their old slugs (see
  // loadSlugAliasTargets), which resolve here to the page's current slug.
  const canonical = (target: string) => opts?.aliases?.get(target) ?? target;
  const slug = opts?.slug ?? pathToSlug(relPath);
  const fileDir = dirname(relPath);
  // Issue #972: globalBasename routes bare `[[name]]` wikilinks through
  // basename lookup against allSlugs when the ancestor walk fails. Off
  // by default for back-compat with the v0.10.1 ancestor-only behavior.
  const globalBasename = opts?.globalBasename ?? false;
  const pack = opts?.pack ?? null;
  const packBudget = pack ? new PageRegexBudget() : undefined;
  const packOwnsAttendance = ownsAttendanceInference(pack);
  const activePack = pack?.page_types ? { page_types: pack.page_types } : undefined;
  const parsed = parseMarkdown(content, relPath, { activePack });
  const fm = parsed.frontmatter;
  const guessedPageType = parsed.type;

  // Issue #972 (codex [P2]): strip code fences before scanning so a
  // `[[name]]` inside a code block doesn't create an FS edge. Mirrors the
  // DB path, which goes through extractEntityRefs (which strips internally).
  const scanContent = stripCodeBlocks(content);
  const closed = closedRanges(content);
  const closedField = (at: number) => { const mark = closedMarkAt(closed, at); return mark ? { origin_field: mark } : {}; };
  const isRetiredOrigin = isRetiredPageFrontmatter(fm);
  const isAttendancePage = isAttendanceOriginPage({ type: guessedPageType, slug, frontmatter: fm });
  const attendanceRanges = !isRetiredOrigin && isAttendancePage ? attendanceEvidenceRanges(content) : [];
  const statedType = statedRelationTypes(content, { ...opts?.lineGrammar, declaredVerbs: pack?.link_types.map(lt => lt.name) });

  for (const { name, relTarget, index } of extractMarkdownLinks(scanContent, true)) {
    const resolvedSlugs = resolveSlugAll(fileDir, relTarget, allSlugs, { globalBasename });
    if (resolvedSlugs.length === 0) continue;
    const isBasename = resolvedSlugs.length > 1
      || (globalBasename && resolvedSlugs.length === 1
          && resolveSlug(fileDir, relTarget, allSlugs) === null);
    for (const resolved of resolvedSlugs) {
      const target = canonical(resolved);
      if (isBasename && target === slug) continue;
      const context = isBasename
        ? `wikilink (basename match): [${name}]`
        : `markdown link: [${name}]`;
      const targetType = opts?.pageTypes?.get(target) ?? parseMarkdown('', `${target}.md`, { activePack }).type;
      const position = index ?? scanContent.indexOf(name);
      const evidence = scanContent.slice(Math.max(0, position - 120), position + 240);
      const stated = statedType(position);
      let inferred = stated && !(stated === 'attended' && isAttendancePage) ? stated
        : pack ? inferLinkTypeFromPack(pack, guessedPageType, evidence, packBudget, targetType) : null;
      if (inferred === 'attended' && isAttendancePage && !packOwnsAttendance) inferred = null;
      const bareTarget = relTarget.endsWith('.md') ? relTarget.slice(0, -3) : relTarget;
      const ambiguousAttendance = !inferred && isAttendancePage && targetType === 'person'
        && !bareTarget.includes('/') && new Set([slugifyPath(bareTarget), normalizeBasename(bareTarget)]
        .map(form => join(dirname(target), form)).filter(candidate => allSlugs.has(candidate)
          && (opts?.pageTypes?.get(candidate) ?? parseMarkdown('', `${candidate}.md`, { activePack }).type) === 'person')).size > 1;
      const canonicalAttendance = !isRetiredOrigin && !inferred && isAttendancePage && targetType === 'person'
        && resolvedSlugs.length === 1 && !ambiguousAttendance
        && !(packOwnsAttendance && pack?.link_types.some(lt => lt.name === 'attended' && (lt.inference?.page_type || lt.inference?.target_type)))
        && hasAttendanceEvidence(attendanceRanges, position);
      if (!inferred) {
        inferred = canonicalAttendance ? 'attended' : guessedPageType === 'meeting' ? 'mentions'
          : withPageSlug(slug, () => inferLinkType(guessedPageType, evidence, scanContent, target, targetType, position >= 0 ? position - Math.max(0, position - 120) : undefined));
        if (inferred === 'mentions' && !pack && !parsed.typeExplicit) inferred = inferTypeByDir(fileDir, dirname(target), fm);
        if (!canonicalAttendance && pack?.link_types.some(lt => lt.name === inferred && (lt.inference?.page_type || lt.inference?.target_type))) inferred = 'mentions';
      }
      if (inferred === 'attended' && (isRetiredOrigin || (isAttendancePage && targetType !== 'person'))) inferred = 'mentions';
      const link: ExtractedLink = {
        from_slug: slug,
        to_slug: target,
        link_type: isBasename && !canonicalAttendance
          ? WIKILINK_BASENAME_LINK_TYPE
          : inferred,
        context: canonicalAttendance ? evidence : context,
        // Issue #972: tag basename edges so the FS path matches DB/put_page
        // provenance and migration v112's widened CHECK is exercised here too.
        link_source: isBasename ? 'wikilink-resolved' : canonicalAttendance ? 'markdown' : undefined,
        ...closedField(position),
      };
      links.push(canonicalAttendance ? orientCanonicalAttendance(link) : link);
    }
  }

  const resolveFsAttendance = (name: string, dirHint?: string | string[]): string | null => {
    const parsedEntry = parseAttendanceEntry(name);
    if (parsedEntry.negative || parsedEntry.generic || (parsedEntry.sourcePrefix && parsedEntry.sourcePrefix !== (opts?.sourceId ?? 'default'))) return null;
    const value = parsedEntry.explicitSlug ?? parsedEntry.name ?? '';
    if (!value) return null;
    const hints = Array.isArray(dirHint) ? dirHint : dirHint ? [dirHint] : ['people'];
    const candidates = value.includes('/') ? [value] : hints.flatMap(hint =>
      [...new Set([normalizeBasename(value), slugifySegment(value)])].filter(Boolean).map(form => `${hint}/${form}`));
    const matches = [...new Set(candidates.filter(c => allSlugs.has(c)
      && (opts?.pageTypes?.get(canonical(c)) ?? parseMarkdown('', `${canonical(c)}.md`, { activePack }).type) === 'person'))];
    return matches.length === 1 ? canonical(matches[0]) : null;
  };
  if (!isRetiredOrigin && isAttendancePage && !packOwnsAttendance) {
    for (const item of extractPlainTextBodyAttendees(content, { isTranscriptLike: isTranscriptLikeOrigin({ type: guessedPageType, slug, frontmatter: fm }) })) {
      const target = resolveFsAttendance(item.raw, 'people');
      if (target && target !== slug) links.push(orientCanonicalAttendance({ from_slug: slug, to_slug: target, link_type: 'attended', context: item.context, link_source: 'markdown', ...closedField(item.index) }));
    }
  }
  if (opts?.includeFrontmatter) {
    const fsResolver = {
      async resolveAttendance(name: string, dirHint?: string | string[]): Promise<string | null> {
        return resolveFsAttendance(name, dirHint);
      },
      async resolve(name: string, dirHint?: string | string[]): Promise<string | null> {
        if (!name) return null;
        const trimmed = name.trim();
        // Same exact candidates as makeResolver step 1 (slug-shaped value,
        // then the slug sync mints for the path). Exact Set membership
        // guards it, so no false positives.
        const exact = exactSlugCandidates(trimmed).find(candidate => allSlugs.has(candidate));
        if (exact) return canonical(exact);
        const hints = Array.isArray(dirHint) ? dirHint : (dirHint ? [dirHint] : []);
        // Both slug grammars, as in makeResolver step 2 (#4855): the folded
        // basename form and the unfolded page-slug form sync mints.
        const forms = new Set([normalizeBasename(trimmed), slugifySegment(trimmed)]);
        for (const hint of hints) {
          if (!hint) continue;
          for (const form of forms) {
            const candidate = `${hint}/${form}`;
            if (allSlugs.has(candidate)) return canonical(candidate);
          }
        }
        return null;
      },
    };
    Object.defineProperty(fsResolver, RESOLVER_EXACT_SUPERSEDES, { value: async (name: string) => { const exact = exactSupersedesCandidates(name).find(c => allSlugs.has(c)); return exact ? canonical(exact) : null; }, configurable: true });
    // #3190: thread the pack so pack-declared frontmatter_links fire on the
    // FS path too (globalBasename false here — the synthetic resolver has no
    // basename index).
    const fmLinks = await extractFrontmatterLinks(slug, guessedPageType as never, fm, fsResolver, false, pack,
      target => opts?.pageTypes?.get(target) ?? parseMarkdown('', `${target}.md`, { activePack }).type);
    for (const c of fmLinks.candidates) {
      links.push({
        from_slug: c.fromSlug ?? slug,
        to_slug: c.targetSlug,
        link_type: c.linkType,
        context: c.context,
        link_source: c.linkSource,
        origin_slug: c.originSlug,
        origin_field: c.originField,
      });
    }
  }

  return links;
}

// --- Timeline extraction ---


// --- Main command ---

export interface ExtractOpts {
  /** What to extract: 'links' (wiki-style refs), 'timeline' (date entries), or 'all'. */
  mode: 'links' | 'timeline' | 'all';
  /** Brain directory to walk. */
  dir: string;
  /** Report what would change without writing. */
  dryRun?: boolean;
  /** Emit JSON (progress to stderr, result to stdout) instead of human text. */
  jsonMode?: boolean;
  /**
   * Embedded callers (the cycle) own the report: emit nothing on stdout —
   * no per-item dry-run lines, no `created N` summary. Independent of
   * jsonMode, which also selects the stderr batch-error channel (JSON events
   * vs human text); the cycle used `jsonMode: true` as a stand-in for this
   * and flipped that channel in a plain `gbrain dream`.
   */
  quiet?: boolean;
  /**
   * Incremental mode: only extract from these specific slugs.
   * When provided, skips the full directory walk and reads only the
   * files corresponding to these slugs. Massive perf win on large brains.
   * Pass undefined or omit for a full walk (CLI / first-run path).
   */
  slugs?: string[];
  /**
   * v0.41.15.0 (D9): in-process parallel file workers for the fs-walk
   * loops. Default 1. PGLite engines clamp to 1 (single-writer; though
   * extract is mostly CPU-bound, the DB batch flush still hits the
   * write lock). Recommended 4-8 for very large brains where file IO +
   * regex parsing dominate wallclock.
   *
   * Honored by: extractLinksFromDir, extractTimelineFromDir, extractForSlugs.
   * NOT honored by: extractLinksFromDB, extractTimelineFromDB,
   * extractMentionsFromDb (DB-source paths) — those use the engine's
   * own pagination and stay serial in v0.41.15.0.
   */
  workers?: number;
  /**
   * #1972: cooperative-abort signal. Forwarded into the sliding pool (which
   * propagates it to every worker) and checked at the top of each onItem, so a
   * cancelled cycle's extract (incremental OR full-walk) relinquishes its
   * worker slot well under the 30s force-evict. Honored by the cycle-reachable
   * paths: extractForSlugs, extractLinksFromDir, extractTimelineFromDir.
   */
  signal?: AbortSignal;
  /**
   * Brain source id to stamp on extracted fs-walk rows (#1747 / #1503).
   *
   * The fs-walk extractors build LinkBatchInput / TimelineBatchInput rows
   * with no source_id, so addLinksBatch / addTimelineEntriesBatch map
   * missing → literal 'default'. On a brain whose content lives in a
   * non-'default' source (e.g. 'wiki'), the batch INSERT's
   * `JOIN pages ON (slug, source_id='default')` drops EVERY row → 0
   * inserted, no error (the "created 0 from N pages" silent no-op).
   * Threading the resolved source id here stamps from/to/origin_source_id
   * so the JOIN matches. When undefined, rows fall back to 'default' as
   * before (single-'default'-source brains unaffected).
   */
  sourceId?: string;
  /**
   * v0.42 — also extract frontmatter links on the incremental (slugs) path.
   * `extractForSlugs` extracts BODY links only by default; set this true to also
   * parse each changed page's frontmatter so `sources:`/`related:` edges stay fresh
   * when YAML is edited externally and synced in. Applied PER changed page, so the
   * incremental walk stays bounded (no switch to a full DB scan). Only honored on
   * the incremental path (`slugs` defined); the full-walk path already covers
   * frontmatter via its own dispatch. Gated upstream by the config key
   * `autopilot.incremental_extract_include_frontmatter` (default off).
   */
  includeFrontmatter?: boolean;
  /** GBRA-133: on a managed brain, stop the stale-page pass after this long (the cycle's drain budget); unset runs to the end. */
  timeBudgetMs?: number;
}

/**
 * Library-level extract. Throws on error; prints nothing unless jsonMode or
 * explicit output is warranted. Safe to call from Minions handlers because it
 * never calls process.exit — a bad mode or missing dir throws through, which
 * the handler wrapper turns into a failed job (NOT a killed worker).
 */
export async function runExtractCore(engine: BrainEngine, opts: ExtractOpts): Promise<ExtractResult> {
  if (!['links', 'timeline', 'all'].includes(opts.mode)) {
    throw new Error(`Invalid extract mode "${opts.mode}". Allowed: links, timeline, all.`);
  }
  if (!existsSync(opts.dir)) {
    throw new Error(`Directory not found: ${opts.dir}`);
  }

  const dryRun = !!opts.dryRun;
  const jsonMode = !!opts.jsonMode;
  const quiet = !!opts.quiet;
  const result: ExtractResult = { links_created: 0, timeline_entries_created: 0, pages_processed: 0 };

  // v0.41.15.0 (D9): resolve workers via the PGLite-clamp wrapper.
  // Page count unknown at this point — pass 0 so the auto-path falls
  // back to override-or-1 instead of running the >100-files heuristic.
  const workersResolved = resolveWorkersWithClamp(
    engine,
    opts.workers,
    'extract',
    0,
  );
  const workers = workersResolved.workers;

  // Managed brains: the file walk's raw timeline batch is refused by the
  // writer guard, so links, missing canonical timeline rows and the watermark
  // publish on the one managed path (the same one sync and `extract --stale` run).
  if (!dryRun && opts.mode === 'all' && opts.slugs?.length !== 0 && await managedPersistenceEnabled(engine)) {
    const { extractManagedStaleLinks } = await import('../core/persistence/links-maintenance.ts');
    const progress = createProgress(cliOptsToProgressOptions(getCliOptions())); progress.start('extract.links_fs', opts.slugs?.length);
    const r = await extractManagedStaleLinks(engine, { sourceId: opts.sourceId, slugs: opts.slugs, signal: opts.signal, maxPages: opts.slugs?.length, timeBudgetMs: opts.timeBudgetMs });
    progress.finish(); return { links_created: r.created, timeline_entries_created: r.timeline, pages_processed: r.pages,
      ...(r.failed ? { pages_failed: r.failed, failures: r.failures } : {}), ...(r.systemic?.length ? { systemic: r.systemic } : {}) };
  }
  // #5904: a timeline-only pass on a managed brain publishes each page's canonical timeline through the coordinator.
  if (!dryRun && opts.mode === 'timeline' && opts.slugs?.length !== 0 && await managedPersistenceEnabled(engine)) {
    const { extractTimelineFromDB } = await import('./extract-timeline-db.ts');
    const r = await extractTimelineFromDB(engine, { dryRun, jsonMode, quiet: quiet || jsonMode, sourceIdFilter: opts.sourceId, slugs: opts.slugs, signal: opts.signal });
    return { links_created: 0, timeline_entries_created: r.created, pages_processed: r.pages, ...(r.refused + r.pending ? { timeline_refused: r.refused + r.pending } : {}) };
  }

  // Incremental path: if specific slugs provided, only extract from those files.
  // This is the cycle path — sync tells us what changed, we only re-extract those.
  if (opts.slugs !== undefined) {
    if (opts.slugs.length === 0) {
      // Nothing changed — skip entirely.
      return result;
    }
    const r = await extractForSlugs(engine, opts.dir, opts.slugs, opts.mode, dryRun, jsonMode, workers, opts.signal, opts.sourceId, opts.includeFrontmatter, quiet);
    result.links_created = r.links_created;
    result.timeline_entries_created = r.timeline_created;
    result.pages_processed = r.pages;
    return result;
  }

  const lost = new LostWrites();
  // Full walk path: CLI `gbrain extract` or first-run.
  //
  // #3957 review (D4): snapshot the walked pages' updated_at BEFORE the walk
  // reads any content, so the post-walk stamp carries the pre-read value —
  // never now(), which is a future watermark that masks concurrent edits.
  let stampRefs: Array<{ slug: string; source_id: string; extractedAt: string }> = [];
  if (!dryRun && opts.mode === 'all') {
    const stampSourceId = opts.sourceId ?? 'default';
    const walkRefs = (await indexEngineMarkdownTree(engine, opts.dir, { sourceId: stampSourceId, includePreserved: false })).files
      .map(f => ({ slug: f.slug, source_id: stampSourceId }));
    stampRefs = refsWithSnapshotStamps(walkRefs, await snapshotStampTimes(engine, walkRefs));
  }
  if (opts.mode === 'links' || opts.mode === 'all') {
    const r = await extractLinksFromDir(engine, opts.dir, dryRun, jsonMode, workers, opts.signal, opts.sourceId, quiet, lost);
    result.links_created = r.created;
    result.pages_processed = r.pages;
    const processed = new Set(r.processed);
    stampRefs = stampRefs.filter(ref => processed.has(ref.slug));
  }
  if ((opts.mode === 'timeline' || opts.mode === 'all') && !opts.signal?.aborted) {
    const r = await extractTimelineFromDir(engine, opts.dir, dryRun, jsonMode, workers, opts.signal, opts.sourceId, quiet, lost);
    result.timeline_entries_created = r.created;
    result.pages_processed = Math.max(result.pages_processed, r.pages);
    const processed = new Set(r.processed);
    stampRefs = stampRefs.filter(ref => processed.has(ref.slug));
  }

  // #3957: stamp the links_extracted_at watermark for the walked pages —
  // mode 'all' only (a links- or timeline-only run hasn't done the full
  // extraction the watermark asserts; extractForSlugs applies the same C3/D6
  // rule). Pre-fix the full FS walk never stamped, so every walked page
  // stayed permanently "stale" to `extract --stale` / doctor and the sweep
  // re-extracted the whole brain on every run. Refs carry the resolved
  // source id + the row's pre-read updated_at (D4); files with no pages row
  // at snapshot time are skipped (nothing to stamp — they stay visible to
  // `extract --stale` once synced).
  stampRefs = lost.stampable(stampRefs);
  if (!dryRun && opts.mode === 'all' && !isAborted(opts.signal)) {
    for (let i = 0; i < stampRefs.length; i += BATCH_SIZE) {
      await stampExtracted(engine, stampRefs.slice(i, i + BATCH_SIZE));
    }
  }

  lost.throwIfAny();
  return result;
}

const EXTRACT_HELP = `Usage: gbrain extract <subcommand> [flags]

Extraction:
  gbrain extract links    [--source fs|db] [--source-id <id>] [--dir <brain-dir>]
                          [--type T] [--since DATE] [--include-frontmatter]
                          [--workers N|--concurrency N] [--dry-run] [--json]
  gbrain extract timeline [--source fs|db] [--source-id <id>] [--dir <brain-dir>]
                          [--type T] [--since DATE] [--include-frontmatter]
                          [--infer-dates] [--workers N|--concurrency N]
                          [--dry-run] [--json]
  gbrain extract all      [--source fs|db] [--source-id <id>] [--dir <brain-dir>]
                          [--type T] [--since DATE] [--include-frontmatter]
                          [--infer-dates] [--workers N|--concurrency N]
                          [--dry-run] [--json]
  gbrain extract <links|timeline> --by-mention --source db
  gbrain extract links --by-mention --rebuild --source db
      Reconcile instead of accrete: per page, delete the stale
      link_source='mentions' rows and re-insert the current mention set in
      one transaction (typed_ner rows whose target is still derivable
      survive). Fixes drift the stale_mentions doctor check reports (#3674).
  gbrain extract <links|timeline|all> --ner --source db
  gbrain extract timeline --prune-orphans [--source-id <id>] [--dry-run] [--json]
      One-time prune: delete timeline rows an earlier version of a page
      produced that its current text no longer does. Rows no version ever
      produced (enrichment, meeting fan-out) are kept (#4649).
  gbrain extract <timeline|all> --from-meetings --source db
      Scans only meeting pages (type 'meeting', or 'note' with
      frontmatter.legacy_type 'meeting'). REPLACES the default timeline
      pass — it does not add to it.

  --since DATE filters on updated_at — the page row's last DB-write time
  ("touched since"): import, sync, enrich, and extraction stamps all advance
  it. It is NOT the content's authored/effective date.

  --type, --since and --infer-dates filter synced pages, so they need
  --source db; the default --source fs walk refuses them (exit 2).

Incremental sweep:
${ATTENDANCE_REPAIR_HELP}
  gbrain extract --stale [--source-id <id>] [--limit N] [--include-frontmatter]
                         [--catch-up] [--retry-held] [--dry-run] [--json]
      Re-extract links + timeline for stale pages, then the mention pass (entity
      aliases and title subjects; link_source='mentions'; off: gbrain config set
      mentions.auto_link false). DB-source; safe to cron; 30 min per run, the next
      resumes; --catch-up runs until none remain. Scope with --source-id (--source
      is fs|db). Done when --dry-run --json reports actionable 0 and mention_due 0.
      On a managed brain a page whose extraction fails is reported and skipped;
      after 3 runs failing it the same way it is held until it is edited, the
      extractor changes, or --retry-held clears the holds and retries it now.

Inspection:
  gbrain extract mentions --explain <name|slug> [--page <slug>] [--source-id <id>] [--json]
      Why a name does or does not link (matched entry and origin, or the
      guard that dropped it); with --page, whether that page links to it.
  gbrain extract --explain <kind> [--json]
  gbrain extract benchmark --pack <name> --kind <type> [--json]

Status:
  gbrain extract status [--source-id ID] [--kind X] [--verbose] [--json]`;

/**
 * `extract links|timeline|all --source db`. v0.42.7 (#1696) + S4 (P2.18): 'all' stamps the watermark for the pages both
 * phases completed at one revision (zero-link pages included), in a finally, so a throwing phase still keeps what both finished.
 */
async function extractFromDB(engine: BrainEngine, result: ExtractResult, subcommand: string, o: { dryRun: boolean; jsonMode: boolean; typeFilter?: string;
  since?: string; includeFrontmatter: boolean; sourceIdFilter?: string; inferDates: boolean }): Promise<void> {
  const completed = subcommand === 'all' && !o.dryRun ? { links: new Set<string>(), timeline: new Set<string>() } : null;
  try {
    if (subcommand === 'links' || subcommand === 'all') {
      const r = await extractLinksFromDB(engine, o.dryRun, o.jsonMode, o.typeFilter, o.since, { includeFrontmatter: o.includeFrontmatter, sourceIdFilter: o.sourceIdFilter, completed: completed?.links });
      result.links_created = r.created;
      result.pages_processed = r.pages;
      // #2589: "counted, never silent" reaches the --json summary too — additive fields, only present on the DB links path.
      result.skipped_missing_target = r.skippedMissingTarget;
      result.skipped_cross_source = r.skippedCrossSource;
      if (r.skippedAttendanceIncomplete) result.skipped_attendance_incomplete = r.skippedAttendanceIncomplete;
      if (r.skippedUnfinished) result.skipped_unfinished = r.skippedUnfinished;
      if (r.skippedConcurrentWrite) result.skipped_concurrent_write = r.skippedConcurrentWrite;
      if (r.skippedLockBusy) result.skipped_lock_busy = r.skippedLockBusy;
      if (r.unknownSource.length) { result.skipped_unknown_source = r.unknownSource.length; result.unknown_source_pages = r.unknownSource.slice(0, 20); }
    }
    if (subcommand === 'timeline' || subcommand === 'all') {
      const r = await (await import('./extract-timeline-db.ts')).extractTimelineFromDB(engine, { ...o, completed: completed?.timeline });
      Object.assign(result, { timeline_entries_created: r.created, pages_processed: Math.max(result.pages_processed, r.pages) }, r.refused + r.pending ? { timeline_refused: r.refused + r.pending } : {});
    }
    if (completed) await clearExtractDbLinksCheckpoint(engine);
  } finally {
    if (completed) await stampCompletedIntersection(engine, completed.links, completed.timeline);
  }
}


export async function runExtract(engine: BrainEngine, args: string[], authority?: { remote: boolean }) {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(EXTRACT_HELP);
    return;
  }

  if (isAttendanceRepairRequest(args)) {
    const { runAttendanceRepair } = await import('./extract-attendance-repair.ts');
    return runAttendanceRepair(engine, args, { remote: authority?.remote !== false });
  }

  const subcommand = args[0];

  // v0.42 Wave C+D dispatch — new operator surfaces. These intercept
  // BEFORE the existing links/timeline/all subcommand validation so they
  // can use their own arg parsing.
  //
  //   gbrain extract status [--source-id ID] [--kind X] [--run-id Y] [--json]
  //   gbrain extract benchmark --pack X --kind Y [--json]
  //   gbrain extract --explain <kind>
  if (subcommand === 'status') {
    const { runExtractStatus } = await import('./extract-status.ts');
    return runExtractStatus(engine, args.slice(1));
  }
  if (subcommand === 'benchmark') {
    const { runExtractBenchmark } = await import('./extract-benchmark.ts');
    return runExtractBenchmark(engine, args.slice(1));
  }
  if (args.includes('--explain')) {
    const { runExtractExplain } = await import('./extract-explain.ts');
    return runExtractExplain(engine, args);
  }

  // v0.42.7 (#1696): `gbrain extract --stale` — incremental link+timeline sweep
  // over pages whose links_extracted_at watermark is stale. Intercepts BEFORE
  // the links|timeline|all subcommand validation so `gbrain extract --stale`
  // works with no subcommand (and `gbrain extract all --stale` too). DB-source
  // only — reads page content from the DB so it runs on checkout-less brains.
  if (args.includes('--stale')) {
    // #6803 (D2): --source fs|<id> was refused before connecting (extract-stale-options.ts); --source db is ambiguous only when a source is named db.
    await assertStaleSourceModeUnambiguous(engine, args);
    const sidIdx = args.indexOf('--source-id');
    const staleSourceId = (sidIdx >= 0 && sidIdx + 1 < args.length) ? args[sidIdx + 1] : undefined;
    const stale = await extractStaleFromDB(engine, {
      maxPages: parseStaleLimitArg(args),
      dryRun: args.includes('--dry-run'),
      jsonMode: args.includes('--json'),
      // Flag present → true; absent → the configured knob, so the stale sweep
      // sync hints at never stamps pages fresh without their frontmatter edges.
      includeFrontmatter: args.includes('--include-frontmatter') || undefined,
      sourceIdFilter: staleSourceId,
      catchUp: args.includes('--catch-up'),
      retryHeld: args.includes('--retry-held'),
    });
    if (stale.linkSystemic?.length) setCliExitVerdict(1); // a stopped source; a single failed page is named and stays stale (#7357)
    return;
  }

  // #4649: one-time prune of timeline rows an earlier page version produced
  // that the current text no longer does (orphaned while extraction was
  // insert-only). DB-source; never inserts; --dry-run previews.
  if (args.includes('--prune-orphans')) {
    if (subcommand !== 'timeline') {
      console.error('--prune-orphans applies to timeline rows only: gbrain extract timeline --prune-orphans [--source-id <id>] [--dry-run] [--json]');
      process.exit(1);
    }
    const sidIdx = args.indexOf('--source-id');
    const pruneDryRun = args.includes('--dry-run');
    const r = await pruneTimelineOrphans(engine, {
      coordinated: await managedPersistenceEnabled(engine),
      sourceId: (sidIdx >= 0 && sidIdx + 1 < args.length) ? args[sidIdx + 1] : undefined,
      dryRun: pruneDryRun,
    });
    if (args.includes('--json')) {
      process.stdout.write(JSON.stringify({ action: 'timeline_prune_orphans', dry_run: pruneDryRun, pages_scanned: r.pagesScanned,
        orphans: r.orphans, removed: r.removed, examples: r.examples }) + '\n');
    } else {
      console.log(`Timeline orphans: ${pruneDryRun ? `${r.orphans} would be removed` : `removed ${r.removed}`} across ${r.pagesScanned} page(s) with timeline rows.`);
    }
    return;
  }

  const dirIdx = args.indexOf('--dir');
  const explicitDir = dirIdx >= 0 && dirIdx + 1 < args.length;
  // When --dir is not passed, resolve from the configured brain source
  // BEFORE falling back to '.' (the prior default). The bare `.` default was
  // a footgun: a user who runs `gbrain extract links` from anywhere outside
  // their brain dir (e.g., a project checkout with a node_modules tree) had
  // the recursive walker grab tens of thousands of unrelated .md files,
  // attempt to extract links between them, then write 0 rows because the
  // synthetic from_slugs don't match any pages row. The output ("created 0
  // links from 28989 pages") looks like a no-op, but it walked 28K junk files
  // first. Resolving from sources(local_path) makes the no-arg invocation
  // match what `gbrain sync` already does, and keeps cwd-cwd usage available
  // via explicit `--dir .`.
  let brainDir = explicitDir ? args[dirIdx + 1] : '.';
  const sourceIdx = args.indexOf('--source');
  const source = (sourceIdx >= 0 && sourceIdx + 1 < args.length) ? args[sourceIdx + 1] : 'fs';
  // v0.37.7.0 #1204: --source-id <id> scopes extraction to one brain
  // source. Separate flag from --source (fs|db) which is the
  // data-source axis. When unset, walks all sources together as today.
  const sourceIdIdx = args.indexOf('--source-id');
  const sourceIdFilter = (sourceIdIdx >= 0 && sourceIdIdx + 1 < args.length) ? args[sourceIdIdx + 1] : undefined;
  const typeIdx = args.indexOf('--type');
  const typeFilter = (typeIdx >= 0 && typeIdx + 1 < args.length) ? (args[typeIdx + 1] as string) : undefined;
  const sinceIdx = args.indexOf('--since');
  const since = (sinceIdx >= 0 && sinceIdx + 1 < args.length) ? args[sinceIdx + 1] : undefined;
  const dryRun = args.includes('--dry-run');
  const jsonMode = args.includes('--json');
  // --include-frontmatter: v0.13 flag. Default OFF for back-compat. The
  // v0_13_0 migration orchestrator runs this once under the hood; users
  // opt in for subsequent runs.
  const includeFrontmatter = args.includes('--include-frontmatter');
  // v0.41.18.0 Part B: --by-mention auto-link body-text entity mentions
  // via the gazetteer pass. Mode dispatch — when set, run ONLY the
  // mention pass (skip default link extract). DB-source only per D7;
  // FS-source is rejected with a paste-ready fix-hint below.
  const byMention = args.includes('--by-mention');
  // #3674: --rebuild switches the by-mention pass from additive to
  // reconciling. Per page, ONE transaction deletes the page's
  // link_source='mentions' rows (typed_ner rows whose target is still
  // derivable survive — extract-ner owns their verbs and the scan can't
  // regenerate them) and re-inserts the current mention set. Opt-in: the
  // default pass stays additive-only.
  const rebuildMentions = args.includes('--rebuild');
  // v0.41.18.0 (A10, T7): --ner is a NER-extraction mode dispatch. Same
  // DB-source-only posture as --by-mention. Can combine with --by-mention
  // in a single command for a shared-gazetteer walk (saves one pass).
  const ner = args.includes('--ner');
  // v0.41.18.0 (A11, T8): --from-meetings extracts timeline entries from
  // meeting pages onto each discussed entity. Timeline subcommand only.
  const fromMeetings = args.includes('--from-meetings');
  // --infer-dates: for pages whose body has NO parseable timeline line, anchor
  // one entry at the page's computed effective_date (frontmatter / filename date,
  // never the updated_at fallback). Default OFF for back-compat — comms/calendar
  // brains opt in to populate timeline from slug/frontmatter dates. DB-source only
  // (needs the full Page.effective_date, which getPage projects).
  const inferDates = args.includes('--infer-dates');
  // v0.41.17.0 (T7, D9): --workers N parsed via the shared validator.
  // Honored on the fs-walk inner loops only; DB-source paths stay
  // serial in v0.41.17.0 (see ExtractOpts.workers doc).
  let workers: number | undefined;
  const workersIdx = args.indexOf('--workers');
  const concurrencyIdx = args.indexOf('--concurrency');
  const workersValIdx = workersIdx >= 0 ? workersIdx + 1 : (concurrencyIdx >= 0 ? concurrencyIdx + 1 : -1);
  if (workersValIdx > 0 && workersValIdx < args.length) {
    try {
      workers = parseWorkers(args[workersValIdx]);
    } catch (e) {
      console.error((e as Error).message);
      process.exit(1);
    }
  }

  // Validate --since upfront. Without this, an invalid date like
  // `--since yesterday` produces NaN which silently passes the filter check
  // (Number.isFinite(NaN) === false), so the user thinks they ran an
  // incremental extract but actually reprocessed the whole brain.
  if (since !== undefined) {
    const sinceMs = new Date(since).getTime();
    if (!Number.isFinite(sinceMs)) {
      console.error(`Invalid --since date: "${since}". Must be a parseable date (e.g., "2026-01-15" or full ISO timestamp).`);
      process.exit(1);
    }
  }

  if (!subcommand || !['links', 'timeline', 'all'].includes(subcommand)) {
    console.error(EXTRACT_HELP);
    process.exit(1);
  }

  if (source !== 'fs' && source !== 'db') {
    console.error(`Invalid --source: ${source}. Must be 'fs' or 'db'.`);
    process.exit(1);
  }

  // v0.41.18.0 D7: --by-mention requires DB-source. Gazetteer construction
  // needs the engine; mixing FS-walk with DB-gazetteer is incoherent
  // (you'd scan files on disk for mentions of entities that may not exist
  // in any synced page). Fail loud with a paste-ready fix-hint.
  if (byMention && source === 'fs') {
    console.error(
      `--by-mention requires --source db (currently --source fs). The mention scanner ` +
      `needs the engine to build the entity gazetteer. Re-run as:\n\n` +
      `  gbrain extract ${subcommand} --by-mention --source db` +
      (sourceIdFilter ? ` --source-id ${sourceIdFilter}` : '') +
      (since ? ` --since ${since}` : '') +
      (dryRun ? ' --dry-run' : '') + '\n',
    );
    process.exit(2);
  }
  if (byMention && subcommand === 'timeline') {
    console.error(
      `--by-mention is a links-pass only; it does not apply to timeline extraction. ` +
      `Re-run as 'gbrain extract links --by-mention' or 'gbrain extract all --by-mention'.`,
    );
    process.exit(2);
  }
  // #3674: --rebuild is a by-mention reconcile mode; without --by-mention
  // there is nothing for it to rebuild. Fail loud rather than silently
  // running an additive pass the operator believed was a cleanup.
  if (rebuildMentions && !byMention) {
    console.error(
      `--rebuild only applies to the by-mention pass. Re-run as:\n\n` +
      `  gbrain extract links --by-mention --rebuild --source db\n`,
    );
    process.exit(2);
  }
  // v0.41.18.0 (T7): same gates for --ner.
  if (ner && source === 'fs') {
    console.error(
      `--ner requires --source db (currently --source fs). NER extraction needs the engine ` +
      `to build the entity gazetteer + read schema-pack link_types. Re-run as:\n\n` +
      `  gbrain extract ${subcommand} --ner --source db` +
      (sourceIdFilter ? ` --source-id ${sourceIdFilter}` : '') +
      (since ? ` --since ${since}` : '') +
      (dryRun ? ' --dry-run' : '') + '\n',
    );
    process.exit(2);
  }
  if (ner && subcommand === 'timeline') {
    console.error(
      `--ner is a links-pass only; it does not apply to timeline extraction.`,
    );
    process.exit(2);
  }
  // v0.41.18.0 (T8): --from-meetings is timeline-only + DB-source-only.
  if (fromMeetings && source === 'fs') {
    console.error(
      `--from-meetings requires --source db (currently --source fs). Re-run as:\n\n` +
      `  gbrain extract timeline --from-meetings --source db` +
      (sourceIdFilter ? ` --source-id ${sourceIdFilter}` : '') +
      (dryRun ? ' --dry-run' : '') + '\n',
    );
    process.exit(2);
  }
  if (fromMeetings && subcommand !== 'timeline' && subcommand !== 'all') {
    console.error(
      `--from-meetings is a timeline-pass only. Re-run as 'gbrain extract timeline --from-meetings' or 'gbrain extract all --from-meetings'.`,
    );
    process.exit(2);
  }
  // #7394: the file walk reads files, not page rows, so it cannot apply a page-row filter. Refuse rather than walk
  // every file and report it as a filtered pass.
  const rowFilters = [typeFilter !== undefined && `--type ${typeFilter}`, since !== undefined && `--since ${since}`, inferDates && '--infer-dates'].filter((f): f is string => !!f);
  if (rowFilters.length && source === 'fs') {
    console.error(
      `${rowFilters.map(f => f.split(' ')[0]).join(', ')} ${rowFilters.length > 1 ? 'filter synced pages, so they require' : 'filters synced pages, so it requires'} --source db ` +
      `(currently --source fs, which walks every file and would ignore ${rowFilters.length > 1 ? 'them' : 'it'}). Re-run as:\n\n` +
      `  gbrain extract ${subcommand} --source db ${rowFilters.join(' ')}` +
      (sourceIdFilter ? ` --source-id ${sourceIdFilter}` : '') +
      (dryRun ? ' --dry-run' : '') + (jsonMode ? ' --json' : '') + '\n',
    );
    process.exit(2);
  }

  // FS source needs a brain dir. When --dir wasn't passed, resolve from
  // sources(local_path) — same path `gbrain sync` uses — instead of
  // silently walking cwd. See the brainDir comment above for the footgun.
  let folderSourceId: string | undefined;
  if (source === 'fs' && !explicitDir) {
    const root = await extractRoot(engine, { sourceId: sourceIdFilter, mode: subcommand, dryRun });
    if ('refusal' in root) { console.error(root.refusal); process.exit(1); }
    brainDir = root.dir;
    folderSourceId = root.sourceId;
  }

  // DB source ignores --dir.
  if (source === 'fs' && !existsSync(brainDir)) {
    console.error(`Directory not found: ${brainDir}`);
    process.exit(1);
  }

  let result: ExtractResult;
  try {
    if (source === 'db') {
      // DB source: walk pages from the engine. The unified runExtractCore
      // is fs-only; we keep the dual codepath here so Minions handlers
      // can opt in via mode + source.
      result = { links_created: 0, timeline_entries_created: 0, pages_processed: 0 };
      // v0.41.18.0: --by-mention is a mode dispatch. When set, run ONLY
      // the mention pass and skip the default link/frontmatter extract.
      // The two passes write different link_source values ('mentions' vs
      // 'markdown'/'frontmatter') so they don't conflict, but mixing them
      // in a single CLI invocation is surprising — keep the surfaces
      // separate.
      if (fromMeetings) {
        // v0.41.18.0 (T8): timeline-from-meetings runs SOLO (doesn't combine
        // with --by-mention/--ner because those are links passes).
        const { extractTimelineFromMeetings } = await import('../core/extract-timeline-from-meetings.ts');
        const r = await extractTimelineFromMeetings(engine, { dryRun, sourceIdFilter });
        result.timeline_entries_created = r.entries_created;
        result.pages_processed = r.meetings_scanned;
        if (!jsonMode) {
          console.log(`Timeline from meetings: ${r.entries_created} entries on ${r.entities_touched} entity pages from ${r.meetings_scanned} meetings`);
        }
        // #4542: a zero-meeting brain used to print "0 entries ... from 0
        // meetings" and exit 0 — indistinguishable from success. Easy to hit
        // because --from-meetings REPLACES the default timeline pass (this
        // branch runs solo), so users expecting "meetings AND the usual pass"
        // silently got neither. Warn on stderr, name the predicate, and point
        // at the way out.
        if (r.meetings_scanned === 0) {
          console.error(
            `[extract timeline] WARN: 0 meetings matched — --from-meetings only scans pages ` +
            `WHERE type = 'meeting' (or type = 'note' with frontmatter.legacy_type = 'meeting'). ` +
            `Note this flag REPLACES the default timeline pass (it does not add to it); ` +
            `omit --from-meetings to extract timeline entries from all pages.`,
          );
        }
        // #2057 (codex): batch failures are no longer swallowed silently — make
        // them visible at the command surface (and non-zero exit) instead of
        // printing a clean "N entries" success over failed inserts.
        if (r.batch_errors > 0) {
          console.error(
            `[extract timeline] ${r.batch_errors} batch(es) failed to insert` +
            (r.first_batch_error ? ` (first error: ${r.first_batch_error})` : '') +
            ` — timeline is incomplete.`,
          );
          setCliExitVerdict(1);
        }
        if (r.pages_pending) { console.error(`[extract timeline] ${r.pages_pending} entity page(s) still pending (writer busy); rerun the same command to finish them.`); setCliExitVerdict(1); }
      } else if (byMention || ner) {
        // v0.41.18.0 (T7): combined --by-mention + --ner walk shares one
        // gazetteer; saves an entire pass on big brains. When only one
        // flag is set, the other extractor skips silently.
        const { buildGazetteer: buildGz } = await import('../core/by-mention.ts');
        const sharedGazetteer = (byMention || ner) ? await buildGz(engine) : undefined;
        if (byMention) {
          const r = await extractMentionsFromDb(engine, dryRun, jsonMode, typeFilter, since, {
            sourceIdFilter,
            rebuild: rebuildMentions,
          });
          result.links_created += r.created;
          result.pages_processed += r.pages;
        }
        if (ner) {
          const { extractNerLinks } = await import('../core/extract-ner.ts');
          const r = await extractNerLinks(engine, {
            dryRun,
            sourceIdFilter,
            typeFilter,
            since,
            gazetteer: sharedGazetteer,
          });
          if (r.pack_unavailable && !jsonMode) {
            console.log('Note: no active schema pack with link_types[].inference.regex — NER pass produced 0 links.');
          }
          if (r.skipped_segmented) {
            result.skipped_segmented = (result.skipped_segmented ?? 0) + r.skipped_segmented;
            if (!jsonMode) console.log(`Note: skipped ${r.skipped_segmented} segmented page(s) (page_body_segmented).`);
          }
          if (r.links_lost) {
            result.links_lost = r.links_lost;
            console.error(`${r.links_lost} link(s) not written: ${r.link_error}. Run the same command again once the cause is fixed.`);
            setCliExitVerdict(1);
          }
          result.links_created += r.created;
          // pages already counted by by-mention if both ran; else count here.
          if (!byMention) result.pages_processed += r.pages;
        }
      } else {
        await extractFromDB(engine, result, subcommand, { dryRun, jsonMode, typeFilter, since, includeFrontmatter, sourceIdFilter, inferDates });
      }
    } else {
      // #1747: resolve the brain source id and thread it into the fs-walk
      // extractors so batch rows carry from/to_source_id. Without this they
      // default to 'default' and addLinksBatch's JOIN drops every row on a
      // non-'default' brain → silent "created 0 from N pages". Resolution
      // honors --source-id, then GBRAIN_SOURCE / .gbrain-source /
      // registered-path / sole-non-default, mirroring the source-aware
      // inline hooks (extractLinksForSlugs) that #1204 confirmed correct.
      // A folder's pages belong to the source whose folder it is, so with --dir that source comes before GBRAIN_SOURCE.
      const { resolveSourceForRepoPath, resolveSourceId } = await import('../core/source-resolver.ts');
      const resolvedSourceId = folderSourceId ?? (sourceIdFilter ? undefined : (await resolveSourceForRepoPath(engine, brainDir))?.source_id)
        ?? await resolveSourceId(engine, sourceIdFilter, brainDir);
      result = await runExtractCore(engine, {
        mode: subcommand as 'links' | 'timeline' | 'all',
        dir: brainDir,
        dryRun,
        jsonMode,
        sourceId: resolvedSourceId,
        workers,
      });
    }
    if (result.timeline_refused || result.systemic?.length) setCliExitVerdict(1);
    if (!jsonMode && (result.pages_failed || result.systemic?.length)) {
      const { formatLinkFailures } = await import('../core/persistence/links-maintenance.ts');
      console.error(formatLinkFailures({ failed: result.pages_failed, failures: result.failures, systemic: result.systemic }).trimStart());
    }
  } catch (e) {
    if ((await import('../core/engine-capability-refusal.ts')).isEngineCapabilityRefusal(e)) (await import('../cli/cli-error.ts')).exitCliError(e, 'extract', { json: jsonMode }); // keeps its code under --json
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }

  if (jsonMode) {
    console.log(JSON.stringify(result, null, 2));
  } else if (!dryRun) {
    console.log(`\nDone: ${result.links_created} links, ${result.timeline_entries_created} timeline entries from ${result.pages_processed} pages`);
  }
}

/**
 * Incremental extract: process only the specified slugs.
 *
 * Instead of walking 54K+ files, reads only the files that sync says changed.
 * Still needs the full slug set for link resolution (resolveSlug needs to know
 * all valid targets), but that's a single readdir, not 54K readFileSync calls.
 *
 * Combines links + timeline extraction in a single pass over each file —
 * the full-walk path reads every file TWICE (once for links, once for timeline).
 */
async function extractForSlugs(
  engine: BrainEngine,
  brainDir: string,
  slugs: string[],
  mode: 'links' | 'timeline' | 'all',
  dryRun: boolean,
  jsonMode: boolean,
  // v0.41.15.0 (T7): in-process worker count. Default 1 — back-compat
  // for every caller that doesn't pass it explicitly. The sliding pool
  // accumulates per-worker local batches and flushes each via the
  // shared flush primitive; JS single-threaded event loop makes the
  // shared counter increments atomic.
  workers: number = 1,
  signal?: AbortSignal,
  // #1747/#1503: stamp resolved brain source id on batch rows (see ExtractOpts.sourceId).
  sourceId?: string,
  // v0.42: when true, also extract frontmatter links per changed page so
  // externally-edited YAML (`sources:`/`related:`) stays fresh on the cycle.
  // Default false preserves the body-only incremental behavior. Gated upstream
  // by `autopilot.incremental_extract_include_frontmatter`.
  includeFrontmatter: boolean = false,
  // Embedded callers own the report: nothing on stdout (see ExtractOpts.quiet).
  quiet: boolean = false,
): Promise<{ links_created: number; timeline_created: number; pages: number }> {
  const lost = new LostWrites();
  const stdoutQuiet = jsonMode || quiet;
  const tree = await indexEngineMarkdownTree(engine, brainDir, { sourceId: sourceId ?? 'default' });
  const { files: allFiles, slugToPath } = tree;
  const allSlugs = linkTargetSlugs(tree);
  const quarantined = await quarantinedSlugs(engine, sourceId ?? 'default');

  const doLinks = mode === 'links' || mode === 'all';
  const doTimeline = mode === 'timeline' || mode === 'all';

  const progress = createProgress(cliOptsToProgressOptions(getCliOptions()));
  progress.start('extract.incremental', slugs.length);

  let linksCreated = 0;
  let timelineCreated = 0;
  let pagesProcessed = 0;
  // #2636: successfully processed pages get their extraction watermark
  // stamped after the final flush (mode 'all' only — a partial-mode run
  // hasn't done the full extraction the watermark asserts).
  const processedRefs: Array<{ slug: string; source_id: string }> = [];
  // #3957 review (D4): snapshot updated_at BEFORE the pool reads any file so
  // the stamp carries the pre-read value, not now() (a future watermark that
  // would mask an edit landing mid-run).
  const stampSnapshot = (!dryRun && mode === 'all')
    ? await snapshotStampTimes(
        engine,
        slugs.map(slug => ({ slug, source_id: sourceId ?? 'default' })),
      )
    : new Map<string, string>();

  // Issue #972: read the basename flag once per extract run.
  const globalBasename = await isGlobalBasenameEnabled(engine);
  // #3190: active pack loaded once per run for pack-aware link typing +
  // pack frontmatter_links.
  const pack = (await loadActivePackForLocalEngine(engine, { sourceId: sourceId ?? 'default' }))?.manifest ?? null;
  if (doLinks && !pack) throw new Error('Cannot extract links: active schema pack is unavailable.');
  const pageTypes = loadFsPageTypes(allFiles, pack, tree.preservedTargets);
  const ownership = !dryRun && doLinks ? await fileLinkOwnership(engine, sourceId ?? 'default') : undefined;
  const aliases = doLinks ? await loadSlugAliasTargets(engine, sourceId ?? 'default', allSlugs) : undefined;

  const timelineBatch: TimelineBatchInput[] = [];

  // A page's links are replaced in one transaction. A failed replacement keeps
  // the batch-loss contract of the timeline flush below (stderr, never stdout)
  // and leaves the page unprocessed, so it stays stale for the next sweep.
  async function replaceLinksReportingLoss(slug: string, links: LinkBatchInput[], owner: NonNullable<typeof ownership>): Promise<number> {
    try {
      return await replacePageFileLinks(engine, slug, sourceId ?? 'default', links, includeFrontmatter, owner) ?? 0;
    } catch (e) {
      lost.record('links', links.length, [{ slug, source_id: sourceId ?? 'default' }], e);
      const msg = e instanceof Error ? e.message : String(e);
      if (jsonMode) {
        process.stderr.write(JSON.stringify({ event: 'batch_error', size: links.length, error: msg }) + '\n');
      } else {
        console.error(`  link replacement error for ${slug} (${links.length} rows not written): ${msg}`);
      }
      throw e;
    }
  }

  async function flushTimeline() {
    if (timelineBatch.length === 0) return;
    const snapshot = timelineBatch.slice();
    timelineBatch.length = 0;
    try {
      timelineCreated += await addProjectedTimelineBatch(engine, snapshot, { auditSite: 'extract.timeline_inc' });
    } catch (e) {
      lost.record('timeline', snapshot.length, timelineSnapshotRefs(snapshot), e);
      const msg = e instanceof Error ? e.message : String(e);
      if (jsonMode) {
        process.stderr.write(JSON.stringify({ event: 'batch_error', size: snapshot.length, error: msg }) + '\n');
      } else {
        console.error(`  timeline batch error (${snapshot.length} rows lost): ${msg}`);
      }
    }
  }

  // v0.41.15.0 (T7): sliding-pool fan-out. Links are replaced per page; the
  // shared timelineBatch array + flush still serve correctly because every
  // push + length check + length=0 reset is synchronous JS — no await between
  // the check and the reset means workers never see a half-cleared batch.
  // flushTimeline snapshots before await, so the second worker's pushes
  // during the await land cleanly in the (now-empty) batch for the next flush.
  await runSlidingPool({
    items: slugs,
    workers,
    signal,
    failureLabel: (slug) => slug,
    onItem: async (slug) => {
      // #1972: bail before doing any work for this slug on abort. The trailing
      // flushTimeline still commits accumulated rows — no torn write.
      if (isAborted(signal)) return;
      if (quarantined.has(slug)) return;
      const relPath = resolveSlugRelPath(slugToPath, brainDir, slug);
      if (relPath === undefined) return; // deleted file — sync already handled removal
      const fullPath = join(brainDir, relPath);
      try {
        const snapshot = ownership && (isLinkPageMetadataAttendanceOrigin(ownership.metadata.get(`${sourceId ?? 'default'}\0${slug}`)) || ownership.origins.has(slug))
          ? await engine.readPageSnapshot(slug, { sourceId: sourceId ?? 'default' }) : null;
        const content = readFileSync(fullPath, 'utf-8');

        if (doLinks) {
          const links = await extractLinksFromFile(content, relPath, allSlugs, { globalBasename, includeFrontmatter, pack, pageTypes, aliases, sourceId: sourceId ?? 'default', slug });
          if (dryRun) {
            for (const link of links) {
              if (!stdoutQuiet) console.log(`  ${link.from_slug} → ${link.to_slug} (${link.link_type})`);
              linksCreated++;
            }
          } else if (ownership) {
            let written: number | null | undefined;
            if ((snapshot && isAttendanceOriginPage({ type: snapshot.page.type, slug: snapshot.page.slug, frontmatter: snapshot.page.frontmatter })) || ownership.origins.has(slug) || links.some(link => link.link_type === 'attended' && link.origin_slug === slug && link.to_slug === slug)) {
              if (!snapshot) throw new Error('Link extraction origin is missing');
              written = await extractionWrite('links', links.length, [{ slug, source_id: sourceId ?? 'default' }], () => replaceFileLinks(engine, slug, sourceId ?? 'default', links, includeFrontmatter, snapshot!, ownership!, content, { pack, globalBasename, aliases }));
              if (written === null) return;
            }
            linksCreated += written ?? await replaceLinksReportingLoss(slug, links, ownership);
          }
        }

        if (doTimeline) {
          const entries = extractTimelineFromContent(content, slug);
          if (!dryRun) await retractRemovedTimelineEntries(engine, slug, sourceId ?? 'default', content);
          for (const entry of entries) {
            if (dryRun) {
              if (!stdoutQuiet) console.log(`  ${entry.slug}: ${entry.date} — ${entry.summary}`);
              timelineCreated++;
            } else {
              timelineBatch.push({ slug: entry.slug, date: entry.date, source: entry.source, summary: entry.summary, detail: entry.detail, ...(sourceId ? { source_id: sourceId } : {}) });
              if (timelineBatch.length >= BATCH_SIZE) await flushTimeline();
            }
          }
        }

        pagesProcessed++;
        if (!dryRun) processedRefs.push({ slug, source_id: sourceId ?? 'default' });
      } catch (error) {
        lost.absorb(error);
      }
      progress.tick(1);
    },
  });

  await flushTimeline();
  // #2636: the Dream cycle disables sync's inline extraction and routes
  // changed slugs through this incremental path — without a stamp here,
  // those pages never get links_extracted_at and stay permanently visible
  // to `extract --stale` / doctor. Stamp only after BOTH batches flushed,
  // with the pre-read updated_at snapshot (D4) — refs the snapshot never
  // saw (row created mid-run) are skipped and stay stale.
  if (!dryRun && mode === 'all') {
    await stampExtracted(engine, refsWithSnapshotStamps(lost.stampable(processedRefs), stampSnapshot));
  }
  progress.finish();

  if (!stdoutQuiet) {
    const label = dryRun ? '(dry run) would create' : 'created';
    console.log(`Incremental extract: ${label} ${linksCreated} link(s), ${timelineCreated} timeline entries from ${pagesProcessed}/${slugs.length} page(s)`);
  }

  lost.throwIfAny();
  return { links_created: linksCreated, timeline_created: timelineCreated, pages: pagesProcessed };
}

async function extractLinksFromDir(
  engine: BrainEngine, brainDir: string, dryRun: boolean, jsonMode: boolean,
  // v0.41.15.0 (T7): in-process worker count. Default 1.
  workers: number = 1,
  signal?: AbortSignal,
  // #1747/#1503: the resolved brain source whose pages' links are replaced.
  sourceId?: string,
  // Embedded callers own the report: nothing on stdout (see ExtractOpts.quiet).
  quiet: boolean = false,
  lost: LostWrites = new LostWrites(),
): Promise<{ created: number; pages: number; processed: string[] }> {
  const stdoutQuiet = jsonMode || quiet;
  const tree = await indexEngineMarkdownTree(engine, brainDir, { sourceId: sourceId ?? 'default' });
  const { files } = tree; const allSlugs = linkTargetSlugs(tree);
  const quarantined = await quarantinedSlugs(engine, sourceId ?? 'default');

  // Issue #972: read once before the walk so the per-file calls don't
  // re-query the DB. globalBasename = true emits one edge per basename
  // match for bare wikilinks like `[[struktura]]`.
  const globalBasename = await isGlobalBasenameEnabled(engine);
  // #3190: pack-aware typing + pack frontmatter_links (loaded once per walk).
  const pack = (await loadActivePackForLocalEngine(engine, { sourceId: sourceId ?? 'default' }))?.manifest ?? null;
  if (!pack) throw new Error('Cannot extract links: active schema pack is unavailable.');
  const pageTypes = loadFsPageTypes(files, pack, tree.preservedTargets);
  const ownership = dryRun ? undefined : await fileLinkOwnership(engine, sourceId ?? 'default');
  const aliases = await loadSlugAliasTargets(engine, sourceId ?? 'default', allSlugs);
  const processed: string[] = [];

  // Progress stream on stderr (separate from the action-events --json writes
  // to stdout, which tests grep for). Rate-gated; respects global --quiet /
  // --progress-json flags.
  const progress = createProgress(cliOptsToProgressOptions(getCliOptions()));
  progress.start('extract.links_fs', files.length);

  // Dedup in dry-run only, so the same link extracted from N files prints once.
  const dryRunSeen = dryRun ? new Set<string>() : null;

  let created = 0;

  await runSlidingPool({
    items: files,
    workers,
    signal,
    failureLabel: (f) => f.relPath,
    onItem: async (file) => {
      // #1972: bail before this file on abort; each page's links are replaced in its own transaction.
      if (isAborted(signal)) return;
      if (quarantined.has(file.slug)) return;
      try {
        const { slug } = file;
        const snapshot = ownership && (isLinkPageMetadataAttendanceOrigin(ownership.metadata.get(`${sourceId ?? 'default'}\0${slug}`)) || ownership.origins.has(slug))
          ? await engine.readPageSnapshot(slug, { sourceId: sourceId ?? 'default' }) : null;
        const content = readFileSync(file.path, 'utf-8');
        const links = await extractLinksFromFile(content, file.relPath, allSlugs, { globalBasename, pack, pageTypes, aliases, sourceId: sourceId ?? 'default', slug });
        if (ownership) {
          const written = await extractionWrite('links', links.length, [{ slug, source_id: sourceId ?? 'default' }], async () => {
            if ((snapshot && isAttendanceOriginPage({ type: snapshot.page.type, slug: snapshot.page.slug, frontmatter: snapshot.page.frontmatter })) || ownership.origins.has(slug) || links.some(link => link.link_type === 'attended' && link.origin_slug === slug && link.to_slug === slug)) {
              if (!snapshot) throw new Error('Link extraction origin is missing');
              const replaced = await replaceFileLinks(engine, slug, sourceId ?? 'default', links, false, snapshot, ownership, content, { pack, globalBasename, aliases });
              if (replaced !== undefined) return replaced;
            }
            // A file with no page row yet has nothing to reconcile; it is not processed.
            return replacePageFileLinks(engine, slug, sourceId ?? 'default', links, false, ownership);
          });
          if (written == null) return;
          created += written;
        } else for (const link of links) {
          const key = `${link.from_slug}::${link.to_slug}::${link.link_type}`;
          if (dryRunSeen?.has(key)) continue;
          dryRunSeen?.add(key);
          if (!stdoutQuiet) console.log(`  ${link.from_slug} → ${link.to_slug} (${link.link_type})`);
          created++;
        }
        processed.push(slug);
      } catch (error) {
        lost.absorb(error);
      }
      progress.tick(1);
    },
  });
  progress.finish();

  if (!stdoutQuiet) {
    const label = dryRun ? '(dry run) would create' : 'created';
    console.log(`Links: ${label} ${created} from ${files.length} pages`);
  }
  return { created, pages: files.length, processed };
}

async function extractTimelineFromDir(
  engine: BrainEngine, brainDir: string, dryRun: boolean, jsonMode: boolean,
  // v0.41.15.0 (T7): in-process worker count. Default 1.
  workers: number = 1,
  signal?: AbortSignal,
  // #1747/#1503: stamp resolved brain source id so addTimelineEntriesBatch
  // matches non-'default' source pages.
  sourceId?: string,
  // Embedded callers own the report: nothing on stdout (see ExtractOpts.quiet).
  quiet: boolean = false,
  lost: LostWrites = new LostWrites(),
): Promise<{ created: number; pages: number; processed: string[] }> {
  const processed: string[] = [];
  const stdoutQuiet = jsonMode || quiet;
  const { files } = await indexEngineMarkdownTree(engine, brainDir, { sourceId, includePreserved: false });
  const quarantined = await quarantinedSlugs(engine, sourceId ?? 'default');

  const progress = createProgress(cliOptsToProgressOptions(getCliOptions()));
  progress.start('extract.timeline_fs', files.length);

  // Dedup in dry-run only — DB enforces uniqueness via ON CONFLICT in batch writes.
  const dryRunSeen = dryRun ? new Set<string>() : null;

  let created = 0;
  const batch: TimelineBatchInput[] = [];
  async function flush() {
    if (batch.length === 0) return;
    const snapshot = batch.slice();
    batch.length = 0;
    try {
      created += await addProjectedTimelineBatch(engine, snapshot, { auditSite: 'extract.timeline_fs' });
    } catch (e) {
      lost.record('timeline', snapshot.length, timelineSnapshotRefs(snapshot), e);
      const msg = e instanceof Error ? e.message : String(e);
      if (jsonMode) {
        process.stderr.write(JSON.stringify({ event: 'batch_error', size: snapshot.length, error: msg }) + '\n');
      } else {
        console.error(`  batch error (${snapshot.length} timeline rows lost): ${msg}`);
      }
    }
  }

  await runSlidingPool({
    items: files,
    workers,
    signal,
    failureLabel: (f) => f.relPath,
    onItem: async (file) => {
      // #1972: bail before this file on abort; trailing flush() commits the batch.
      if (isAborted(signal)) return;
      if (quarantined.has(file.slug)) return;
      try {
        const content = readFileSync(file.path, 'utf-8');
        const { slug } = file;
        if (!dryRunSeen) await retractRemovedTimelineEntries(engine, slug, sourceId ?? 'default', content);
        for (const entry of extractTimelineFromContent(content, slug)) {
          if (dryRunSeen) {
            const key = `${entry.slug}::${entry.date}::${entry.summary}`;
            if (dryRunSeen.has(key)) continue;
            dryRunSeen.add(key);
            if (!stdoutQuiet) console.log(`  ${entry.slug}: ${entry.date} — ${entry.summary}`);
            created++;
          } else {
            batch.push({ slug: entry.slug, date: entry.date, source: entry.source, summary: entry.summary, detail: entry.detail, ...(sourceId ? { source_id: sourceId } : {}) });
            if (batch.length >= BATCH_SIZE) await flush();
          }
        }
        processed.push(slug);
      } catch { /* unreadable or uncompleted pages remain due */ }
      progress.tick(1);
    },
  });
  await flush();
  progress.finish();

  if (!stdoutQuiet) {
    const label = dryRun ? '(dry run) would create' : 'created';
    console.log(`Timeline: ${label} ${created} entries from ${files.length} pages`);
  }
  return { created, pages: files.length, processed };
}

// --- Sync integration hooks ---

/**
 * What a per-slug sync hook actually got done. `created` is the row count
 * (unchanged reporting); `processed` is the subset of the requested slugs
 * whose file was found on disk and read successfully.
 *
 * The split exists because the watermark stamp lives at the CALL SITE: the
 * caller may only stamp `links_extracted_at` for slugs the extractor really
 * read. Stamping the whole requested set marks silently-skipped pages fresh
 * and hides them from `extract --stale` forever.
 */
export interface ExtractForSlugsResult {
  created: number;
  processed: string[];
  /** Pages whose read or write failed; they stay stale for `extract --stale`. */
  errors?: Array<{ slug: string; error: string }>;
}

/**
 * The slugs both sync hooks read, in the order the caller asked for them.
 * One `links_extracted_at` watermark covers link AND timeline extraction, so
 * a slug is only fresh when both halves read it.
 */
export function slugsSafeToStamp(
  links: ExtractForSlugsResult,
  timeline: ExtractForSlugsResult,
): string[] {
  const timelineRead = new Set(timeline.processed);
  return links.processed.filter((slug) => timelineRead.has(slug));
}

export async function extractLinksForSlugs(
  engine: BrainEngine,
  repoPath: string,
  slugs: string[],
  opts?: { sourceId?: string; includeFrontmatter?: boolean; tree?: MarkdownTree },
): Promise<ExtractForSlugsResult> {
  const sourceId = opts?.sourceId ?? 'default';
  const tree = opts?.tree
    ? await withPreservedLinkTargets(engine, repoPath, opts.tree, { sourceId })
    : await indexEngineMarkdownTree(engine, repoPath, { sourceId });
  // Resolve each requested slug to its REAL path (see buildSlugPathIndex); keep
  // off-disk sparse/held-symlink targets in allSlugs without adding to slugToPath (#13032).
  const slugToPath = tree.slugToPath;
  const allSlugs = linkTargetSlugs(tree);
  // Issue #972: same flag as the standalone extract path.
  const globalBasename = await isGlobalBasenameEnabled(engine);
  const pack = (await loadActivePackForLocalEngine(engine, { sourceId }))?.manifest ?? null;
  if (!pack) throw new Error('Cannot extract links: active schema pack is unavailable.');
  const aliases = await loadSlugAliasTargets(engine, sourceId, allSlugs);
  // #4999: resolved HERE, like isGlobalBasenameEnabled above, so every caller
  // (sync, GitHub/Google source inline extracts) honours the configured
  // frontmatter knob without per-caller threading — an unattended sync used to
  // skip `related:` edges and then stamp the page fresh, defeating the knob.
  const includeFrontmatter = opts?.includeFrontmatter ?? await resolveIncludeFrontmatter(engine);
  const quarantined = await quarantinedSlugs(engine, sourceId);
  let created = 0;
  // Only a slug whose file was found AND read counts as processed. The
  // caller stamps the watermark for these and no others, so a silent skip
  // leaves the page stale and `extract --stale` picks it up next run.
  const processed: string[] = [];
  const errors: Array<{ slug: string; error: string }> = [];
  const files: Array<{ slug: string; relPath: string; content: string } | { slug: string; error: string }> = [];
  for (const slug of slugs) {
    const relPath = quarantined.has(slug) ? undefined : resolveSlugRelPath(slugToPath, repoPath, slug);
    if (relPath === undefined) continue;
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- relPath comes from the slug→path index built by walkMarkdownFiles(repoPath) (repo-relative entries of that walk) or the validated-slug legacy fallback, never from a caller
    try { files.push({ slug, relPath, content: readFileSync(join(repoPath, relPath), 'utf-8') }); }
    catch (e) { files.push({ slug, error: e instanceof Error ? e.message : String(e) }); }
  }
  const extracted = await withEndpointPageTypes(repoPath, tree, pack, async (pageTypes) => {
    const out: Array<{ slug: string; relPath: string; content: string; links: LinkBatchInput[] } | { slug: string; error: string }> = [];
    for (const file of files) {
      if ('error' in file) { out.push(file); continue; }
      try { out.push({ ...file, links: await extractLinksFromFile(file.content, file.relPath, allSlugs, { globalBasename, includeFrontmatter, pack, pageTypes, aliases, sourceId: sourceId ?? 'default', slug: file.slug }) }); }
      catch (e) { out.push({ slug: file.slug, error: e instanceof Error ? e.message : String(e) }); }
    }
    return out;
  });
  const reads: Array<{ slug: string; relPath: string; content: string; links: LinkBatchInput[] }> = [];
  for (const entry of extracted) {
    if ('error' in entry) errors.push(entry);
    else reads.push(entry);
  }
  // A16: metadata for the changed pages and their link endpoints only; the
  // whole-brain load is deferred to the rare attendance (meeting) page.
  const ownership = await fileLinkOwnership(engine, sourceId, { slugs: [...new Set(reads.flatMap(read =>
    [read.slug, ...read.links.flatMap(link => [link.from_slug, link.to_slug])]))] });
  let attendanceOwnership: Awaited<ReturnType<typeof fileLinkOwnership>> | undefined;
  for (const { slug, content, links } of reads) {
    try {
      const snapshot = isLinkPageMetadataAttendanceOrigin(ownership.metadata.get(`${sourceId}\0${slug}`)) || ownership.origins.has(slug)
        ? await engine.readPageSnapshot(slug, { sourceId }) : null;
      let written: number | null | undefined;
      if ((snapshot && isAttendanceOriginPage({ type: snapshot.page.type, slug: snapshot.page.slug, frontmatter: snapshot.page.frontmatter })) || ownership.origins.has(slug) || links.some(link => link.link_type === 'attended' && link.origin_slug === slug && link.to_slug === slug)) {
        if (!snapshot) throw new Error('Link extraction origin is missing');
        attendanceOwnership ??= await fileLinkOwnership(engine, sourceId);
        written = await replaceFileLinks(engine, slug, sourceId, links, includeFrontmatter, snapshot, attendanceOwnership, content, { pack, globalBasename, aliases });
        if (written === null) continue;
      }
      created += written ?? await replacePageFileLinks(engine, slug, sourceId, links, includeFrontmatter, ownership) ?? 0;
      processed.push(slug);
    } catch (e) { errors.push({ slug, error: e instanceof Error ? e.message : String(e) }); }
  }
  return { created, processed, ...(errors.length ? { errors } : {}) };
}

export async function extractTimelineForSlugs(
  engine: BrainEngine,
  repoPath: string,
  slugs: string[],
  opts?: { sourceId?: string; tree?: MarkdownTree },
): Promise<ExtractForSlugsResult> {
  // Real-path resolution, same as extractLinksForSlugs. Both halves come off
  // one `links_extracted_at` stamp, so both must agree on what was read.
  const slugToPath = (opts?.tree ?? await indexEngineMarkdownTree(engine, repoPath, { sourceId: opts?.sourceId, includePreserved: false })).slugToPath;
  // v0.18.0+ multi-source: source-qualify so timeline rows don't fan out
  // across every source containing the slug (Data R1's HIGH 2).
  const sourceId = opts?.sourceId ?? 'default';
  const quarantined = await quarantinedSlugs(engine, sourceId);
  let created = 0;
  const processed: string[] = [];
  const errors: Array<{ slug: string; error: string }> = [];
  for (const slug of slugs) {
    const relPath = quarantined.has(slug) ? undefined : resolveSlugRelPath(slugToPath, repoPath, slug);
    if (relPath === undefined) continue;
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- relPath comes from the walkMarkdownFiles(repoPath) index or the validated-slug legacy fallback, never from a caller
    const filePath = join(repoPath, relPath);
    try {
      const content = readFileSync(filePath, 'utf-8');
      const entries = extractTimelineFromContent(content, slug);
      await retractRemovedTimelineEntries(engine, slug, sourceId, content);
      // #6805: one projected batch per page, whatever its timeline length; a missing page fails it like addTimelineEntry.
      const page = await addProjectedPageTimeline(engine, sourceId, entries, { auditSite: 'extract.timeline_inc' });
      created += page.created;
      if (page.refusal !== undefined) throw page.refusal;
      processed.push(slug);
    } catch (e) { errors.push({ slug, error: e instanceof Error ? e.message : String(e) }); }
  }
  return { created, processed, ...(errors.length ? { errors } : {}) };
}

// ─── DB-source extractors (v0.10.3 graph layer) ────────────────────────────
//
// Iterate pages from engine.getAllSlugs() and engine.getPage() instead of
// walking files on disk. Mutation-immune (snapshot) and works for brains with
// no local checkout (e.g. live MCP servers). Uses the typed link inference and
// timeline parser from src/core/link-extraction.ts.

/**
 * #4304: apply the --since filter to (slug, source_id, updated_at) refs
 * BEFORE any getPage round-trip. `--since` is a "touched since" filter on
 * `updated_at` (last DB write), not the content's authored date — see the
 * module header. Semantics match the old in-loop check: keep strictly-newer
 * rows (updated_at > since); an unparseable `since` is rejected upstream in
 * runExtract, so the pass-through here is belt-and-braces only.
 */
export function filterRefsSince<T extends { updated_at: Date }>(
  refs: T[],
  since: string | undefined,
): T[] {
  if (!since) return refs;
  const sinceMs = new Date(since).getTime();
  if (!Number.isFinite(sinceMs)) return refs;
  return refs.filter(r => r.updated_at.getTime() > sinceMs);
}

const DB_LINK_LOCK_TIMEOUT_MS = 1_000;
const lockBusySkipLine = (n: number) => `Skipped ${n} page(s) whose write lock was busy; prior links and watermarks were kept. Re-run extraction to retry them.`;

async function extractLinksFromDB(
  engine: BrainEngine,
  dryRun: boolean,
  jsonMode: boolean,
  typeFilter: PageType | undefined,
  since: string | undefined,
  opts?: { includeFrontmatter?: boolean; sourceIdFilter?: string; completed?: Set<string> },
): Promise<{ created: number; pages: number; unresolved: UnresolvedFrontmatterRef[]; skippedMissingTarget: number; skippedCrossSource: number; skippedAttendanceIncomplete: number; skippedUnfinished?: number; skippedConcurrentWrite?: number; skippedLockBusy?: number; unknownSource: UnknownSourceSkip[] }> {
  const includeFrontmatter = opts?.includeFrontmatter ?? false;
  const sourceIdFilter = opts?.sourceIdFilter;
  // C3 (D6) + S4 (P2.18): the links_extracted_at watermark covers links AND timeline, so this phase never stamps it;
  // it reports each page it published (keyed by revision) to the caller's `completed`, and 'all' stamps the pages
  // both phases completed.
  const resolvers = new Map<string, ReturnType<typeof makeResolver>>();
  const unresolved: UnresolvedFrontmatterRef[] = [];
  // Issue #972: opt-in global-basename wikilink resolution. Read once
  // per extract run; threaded into each extractPageLinks call.
  const globalBasename = await isGlobalBasenameEnabled(engine);
  // Issue #2589: opt-in cross-source edges (deterministic to_source_id pick);
  // off, cross-source-only candidates are counted, never silently dropped.
  const crossSource = await isCrossSourceLinksEnabled(engine);
  // #4611: resolve the configured default source ONCE per run.
  const linkDefaultSourceId = await resolveLinkFallbackDefault(engine);
  // v0.32.8: listAllPageRefs enumerates (slug, source_id) so we can thread
  // sourceId to getPage AND build a cross-source resolution map for link
  // disambiguation. Pre-fix used getAllSlugs() which collapsed
  // same-slug-different-source pages into one entry.
  //
  // v0.37.7.0 #1204: when --source-id <id> is passed, filter the walk
  // to just that source so federated brain users can scope extraction
  // explicitly. The resolution map still sees all sources so
  // cross-source wikilinks (qualified like `[[other-src:slug]]`) can
  // resolve — the filter is on WHICH pages we extract FROM, not what
  // we can resolve TO.
  const readAt = await wantedReadAt(engine);
  const listedRefs = await engine.listAllPageRefs();
  const allRefs = await withoutGuestSources(engine, 'extract', sourceIdFilter ? listedRefs.filter(r => r.source_id === sourceIdFilter) : listedRefs, ref => ref.source_id);
  const fullRefsForResolver = listedRefs;
  // For backward-compat checks (`allSlugs.has(...)` calls below), we still
  // need a flat slug set. ALSO a per-slug → [sources] map for F10 resolution.
  //
  // v0.37.7.0: the resolver maps are built from `fullRefsForResolver`
  // (not `allRefs`) so cross-source wikilinks resolve correctly even
  // when --source-id scopes the extract walk. Without this, a scoped
  // extract would fail to resolve qualified links to pages outside the
  // scoped source.
  const allSlugs = new Set<string>();
  const slugToSources = new Map<string, string[]>();
  for (const ref of fullRefsForResolver) {
    allSlugs.add(ref.slug);
    const list = slugToSources.get(ref.slug) ?? [];
    list.push(ref.source_id);
    slugToSources.set(ref.slug, list);
  }
  // #4304: --since prunes the walk at the ref level (updated_at comes back
  // from listAllPageRefs) instead of a getPage round-trip per corpus page.
  // The resolver maps above are built from the UNFILTERED refs — link
  // targets outside the window must still resolve.
  const walkRefs = filterRefsSince(allRefs, since);
  const packs = new Map<string, LinkExtractionPack | null>();
  // #3478: the 'default' fallback in resolveCandidateSources is a federation
  // feature — an isolated source must not regrow cross-source edges on every
  // sweep. Sources absent from the table (or archived) fail closed to isolated.
  const allSourcesForExtract = await loadAllSources(engine);
  const federatedSourceIds = new Set(allSourcesForExtract.filter(s => linksToDefaultSource(s.config)).map(s => s.id));
  const publishedWorksSourceIds = new Set(allSourcesForExtract.filter(s => parseSourceConfig(s.config).kind === 'published-works').map(s => s.id));
  const targetMetadata = new Map((await loadLinkPageMetadata(engine)).map(p => [`${p.source_id}\0${p.slug}`, p]));
  const followFor = slugAliasFollower(engine, targetMetadata);
  await loadSourceLinkPacks(engine, walkRefs.filter(ref => !typeFilter
    || targetMetadata.get(`${ref.source_id}\0${ref.slug}`)?.type === typeFilter).map(ref => ref.source_id), packs);
  if ([...packs.values()].some(pack => !pack)) throw new Error('Cannot extract links: active schema pack is unavailable.');
  let processed = 0, created = 0;
  let skippedAttendanceIncomplete = 0, skippedUnfinished = 0;
  // #2576: skipped-candidate counter — see extractStaleFromDB's twin.
  let skippedMissingTarget = 0;
  // #2589: target resolved (via global_basename) to a page that exists only
  // in a source other than the origin's or 'default' — default-deny by
  // design (source isolation) unless the #3908 flag is on, but distinct
  // from a genuinely missing target.
  let skippedCrossSource = 0;

  const progress = createProgress(cliOptsToProgressOptions(getCliOptions()));
  const grammar = await readLineGrammarSettings(engine), lineGrammar = { enabled: grammar.enabled, allowUndeclaredTypes: grammar.allowUndeclaredTypes };
  let wantedPages = !dryRun && await isWantedPagesEnabled(engine);
  const progressScope = !dryRun && opts?.completed ? extractDbLinksScope({ sourceIdFilter, typeFilter, since, includeFrontmatter, globalBasename, crossSource, linkDefaultSourceId, generation: grammar.generation, federatedSourceIds, publishedWorksSourceIds, wantedPages, packs, targetMetadata }) : null;
  const checkpoint = progressScope ? await loadExtractDbLinksCheckpoint(engine, progressScope) : null;
  const walkCandidates = typeFilter ? walkRefs.filter(r => targetMetadata.get(`${r.source_id}\0${r.slug}`)?.type === typeFilter) : walkRefs;
  const resumed = filterResumedWalkRefs(walkCandidates, checkpoint, r => targetMetadata.get(`${r.source_id}\0${r.slug}`)?.knowledge_revision, opts?.completed);
  const activeRefs = resumed.pending;
  const pendingRetry = seedPendingRetry(checkpoint);
  let checkpointBuckets = resumed.buckets;
  let skippedSettingsChanged = 0, skippedConcurrentWrite = 0, skippedLockBusy = 0;
  const unknownSource: UnknownSourceSkip[] = [];
  progress.start('extract.links_db', activeRefs.length);
  const plannerTick = dryRun ? async () => {} : await plannerStatsForLinkDrain(engine, async () => activeRefs.length);
  const dryRunSeen = dryRun ? new Set<string>() : null;
  const pendingWrites: Array<{ slug: string; source_id: string; item: DerivedLinkBatchItem }> = [];
  async function flushLinkWrites() {
    const writes = pendingWrites.splice(0);
    if (!writes.length) return;
    const results = await replaceDerivedLinksBatchOrReplay(engine, writes.map(write => write.item), item => {
      if (jsonMode) process.stderr.write(JSON.stringify({ event: 'batch_error', size: item.links.length, code: 'graph_write_failed' }) + '\n');
    });
    const batchCommitted: Array<{ source_id: string; slug: string; revision: string }> = [];
    writes.forEach(({ slug, source_id, item }, i) => {
      const written = results[i], key = `${source_id}\0${slug}`;
      if (written === 'settings_changed') { skippedSettingsChanged++; pendingRetry.set(key, { source_id, slug }); }
      else if (written === 'concurrent_write') { skippedConcurrentWrite++; pendingRetry.set(key, { source_id, slug }); }
      else if (written === 'lock_busy') { skippedLockBusy++; pendingRetry.set(key, { source_id, slug }); }
      else if ('unknownSource' in written) { unknownSource.push({ slug, source_id, missing_source: written.unknownSource }); pendingRetry.set(key, { source_id, slug }); }
      else { pendingRetry.delete(key); created += written.created; processed++; if (item.origin.expectedRevision) batchCommitted.push({ source_id, slug, revision: item.origin.expectedRevision }); if (!dryRun) opts?.completed?.add(extractCompletionKey(source_id, slug, item.origin.expectedRevision)); }
      progress.tick(1);
    });
    if (progressScope) {
      checkpointBuckets = appendCommittedBuckets(checkpointBuckets, batchCommitted);
      await saveExtractDbLinksCheckpoint(engine, { scope: progressScope, savedAt: new Date().toISOString(), buckets: checkpointBuckets, retry: [...pendingRetry.values()] });
    }
  }
  let snapshotBatch = { start: 0, covered: 0, snapshots: new Map<string, PageSnapshot>() };

  for (const [index, { slug, source_id }] of activeRefs.entries()) {
    if (index >= snapshotBatch.start + snapshotBatch.covered) {
      await flushLinkWrites();
      await plannerTick(index);
      snapshotBatch = { start: index, ...await engine.readPageSnapshotsBatch(activeRefs.slice(index, index + BATCH_SIZE)
        .map(ref => ({ slug: ref.slug, sourceId: ref.source_id }))) };
      wantedPages = !dryRun && await isWantedPagesEnabled(engine);
    }
    const snapshot = snapshotBatch.snapshots.get(pageSnapshotKey(source_id, slug)) ?? null;
    if (!snapshot || isQuarantined(snapshot.page.frontmatter)) continue;
    const page = snapshot.page;
    if (typeFilter && page.type !== typeFilter) continue;
    await loadSourceLinkPacks(engine, [source_id], packs);
    const pack = packs.get(source_id);
    if (!pack) throw new Error('Cannot extract links: active schema pack is unavailable.');
    const batch: LinkBatchInput[] = [];
    if (!resolvers.has(source_id)) resolvers.set(source_id, makeResolver(engine, { mode: 'batch', sourceId: source_id }));
    const resolver = resolvers.get(source_id)!;

    // --include-frontmatter default OFF in v0.13 (codex tension 5, back-compat).
    // Migration orchestrator explicitly enables it for the one-time backfill;
    // user-invoked `gbrain extract links` stays outgoing-only.
    // Issue #972: globalBasename routes bare `[[name]]` wikilinks through
    // basename lookup; off by default for back-compat.
    const follow = await followFor(source_id);
    const linkOpts = { skipFrontmatter: !includeFrontmatter, ...(publishedWorksSourceIds.has(source_id) ? { skipBodyLinks: true } : {}), globalBasename, pack, lineGrammar, targetType: (written: string, targetSourceId?: string) => {
      const { targetSlug } = follow({ targetSlug: written, targetSourceId });
      const resolved = resolveCandidateSources({ targetSlug, targetSourceId, linkType: '', context: '' }, slug,
        source_id, allSlugs, slugToSources, federatedSourceIds.has(source_id), { crossSource, defaultSourceId: linkDefaultSourceId });
      return !resolved.ok ? undefined : targetSlug === slug && resolved.toSourceId === source_id ? page.type : targetMetadata.get(`${resolved.toSourceId}\0${targetSlug}`)?.type;
    } };
    // A segmented body is read block by block, with its temporal inputs for the publication (page-body/segment-links.ts).
    const extracted: Awaited<ReturnType<typeof extractSegmentedPageLinks>> | null = await (isSegmentedPage(page)
      ? extractSegmentedPageLinks(engine, { id: Number(page.id), slug, source_id, type: page.type, frontmatter: page.frontmatter }, resolver,
        { ...linkOpts, temporal: true })
      : extractPageLinks(slug, page.compiled_truth + '\n' + page.timeline, page.frontmatter, page.type, resolver, linkOpts)).catch((error: unknown) => {
      if (!(error instanceof TextScanLimitError)) throw error;
      process.stderr.write(`[extract] ${source_id}:${slug}: ${error.message}\n`);
      return null;
    });
    if (!extracted) { skippedUnfinished++; pendingRetry.set(`${source_id}\0${slug}`, { source_id, slug }); continue; }
    unresolved.push(...extracted.unresolved);
    if (!extracted.attendanceComplete) { skippedAttendanceIncomplete++; pendingRetry.set(`${source_id}\0${slug}`, { source_id, slug }); continue; }

    const candidates = extracted.candidates.map(follow);
    for (const c of candidates) {
      // v0.32.8 F10 cross-source link resolution, extracted to the shared pure
      // helper in v0.42.7 (#1696) so extract --stale reuses the exact same
      // endpoint-validation + from/to source-id picking. #2589: the reason
      // is now distinguished (missing endpoint vs. target only in a
      // non-origin/non-default source) so the two don't get counted as one;
      // the #3908 crossSource flag resolves the edge instead of dropping it.
      const resolved = resolveCandidateSources(
        c, slug, source_id, allSlugs, slugToSources, federatedSourceIds.has(source_id),
        { crossSource, defaultSourceId: linkDefaultSourceId },
      );
      if (!resolved.ok) {
        if (resolved.reason === 'cross_source') skippedCrossSource++;
        else skippedMissingTarget++;
        continue;
      }
      const row = resolvedLinkCandidate(c, slug, source_id, resolved); if (isSelfSupersedesLinkRow(row)) continue;
      const { from_slug: fromSlug, to_slug: toSlug, from_source_id: fromSourceId, to_source_id: toSourceId } = row;

      if (dryRunSeen) {
        const key = `${fromSourceId}::${fromSlug}::${toSourceId}::${toSlug}::${c.linkType}::${c.linkSource ?? 'markdown'}`;
        if (dryRunSeen.has(key)) continue;
        dryRunSeen.add(key);
        if (jsonMode) {
          process.stdout.write(JSON.stringify({
            action: 'add_link', from: fromSlug, from_source_id: fromSourceId,
            to: toSlug, to_source_id: toSourceId,
            type: c.linkType, context: c.context, link_source: c.linkSource,
          }) + '\n');
        } else {
          console.log(`  ${fromSlug} → ${toSlug} (${c.linkType})${c.linkSource === 'frontmatter' ? ' [fm]' : ''}`);
        }
        created++;
      } else {
        batch.push(row);
      }
    }
    if (!dryRun) {
      try {
        const suppressWanted = isTranscriptOriginForWantedLinks(page);
        const wanted = wantedPages && !suppressWanted ? collectWantedLinks({ candidates,
          frontmatterUnresolved: includeFrontmatter ? extracted.unresolved : [], originSourceId: source_id,
          crossSourceAllowed: federatedSourceIds.has(source_id) || crossSource, resolve: c => resolveCandidateSources(c, slug, source_id,
            allSlugs, slugToSources, federatedSourceIds.has(source_id), { crossSource, defaultSourceId: linkDefaultSourceId }) }) : [];
        pendingWrites.push({ slug, source_id, item: { origin: { slug, sourceId: source_id, expectedRevision: snapshot.revision, sourceIncarnation: snapshot.sourceIncarnation }, links: batch, opts: { includeFrontmatter, lineGrammar: grammar, ...derivedLinkLockTimeoutOpt(engine.kind, DB_LINK_LOCK_TIMEOUT_MS),
          ...(extracted.temporalBody ? { temporalBody: extracted.temporalBody } : {}),
          wanted: { producers: includeFrontmatter || suppressWanted ? ['body', 'frontmatter'] : ['body'], rows: wanted, readAt },
          expectedEndpoints: capturedLinkEndpoints(batch, targetMetadata, { slug, sourceId: source_id }) } } });
      } catch (error) {
        if (jsonMode) process.stderr.write(JSON.stringify({ event: 'batch_error', size: batch.length, code: 'graph_write_failed' }) + '\n');
        throw error;
      }
      continue;
    }
    processed++;
    progress.tick(1);
  }
  await flushLinkWrites();
  progress.finish();

  if (!jsonMode) {
    const label = dryRun ? '(dry run) would create' : 'created';
    console.log(`Links: ${label} ${created} from ${processed} pages (db source)`);
    if (skippedAttendanceIncomplete) console.log(`Skipped ${skippedAttendanceIncomplete} page(s) with unresolved attendance; prior links and extraction watermarks were preserved.`);
    if (skippedSettingsChanged) console.log(settingsChangedSkipLine(skippedSettingsChanged));
    if (skippedConcurrentWrite) console.log(concurrentWriteSkipLine(skippedConcurrentWrite));
    if (skippedLockBusy) console.log(lockBusySkipLine(skippedLockBusy));
    if (unknownSource.length) console.log(unknownSourceSkipLine(unknownSource));
    if (skippedMissingTarget > 0) {
      console.log(`Skipped ${skippedMissingTarget} candidate(s) whose target page doesn't exist (references to non-pages are never persisted).`);
    }
    if (skippedCrossSource > 0) {
      console.log(`Skipped ${skippedCrossSource} cross-source candidate(s) — target exists only in another source. Enable with \`gbrain config set link_resolution.cross_source true\` — see docs/architecture/brains-and-sources.md (#2589).`);
    }
    if (includeFrontmatter && unresolved.length > 0) {
      // Top-20 preview of unresolvable frontmatter names so the user can
      // see where the graph has holes (codex tension 6.4).
      console.log(`Unresolved frontmatter refs: ${unresolved.length} total`);
      const bucket = new Map<string, number>();
      for (const u of unresolved) {
        const key = `${u.field}:${u.name}`;
        bucket.set(key, (bucket.get(key) || 0) + 1);
      }
      const top = Array.from(bucket.entries()).sort((a, b) => b[1] - a[1]).slice(0, 20);
      for (const [key, count] of top) {
        console.log(`  ${count}× ${key}`);
      }
    }
  }
  // #2589: the counters ride the return value so machine consumers (and the
  // --json path, which has no summary event on this path) can see the drops —
  // "counted, never silent" must hold beyond human-mode console lines.
  return { created, pages: processed, unresolved, skippedMissingTarget, skippedCrossSource, skippedAttendanceIncomplete, ...(skippedUnfinished ? { skippedUnfinished } : {}), ...(skippedSettingsChanged ? { skippedSettingsChanged } : {}), ...(skippedConcurrentWrite ? { skippedConcurrentWrite } : {}), ...(skippedLockBusy ? { skippedLockBusy } : {}), unknownSource };
}

/**
 * v0.42.7 (#1696) — `gbrain extract --stale`: incremental link + timeline
 * extraction over pages whose `links_extracted_at` watermark is stale (NULL,
 * older than LINK_EXTRACTOR_VERSION_TS, or older than the page's updated_at).
 * DB-source (works on checkout-less Postgres/Supabase brains). Mirrors
 * embedAllStale's count → keyset-list → flush → stamp shape.
 *
 * Crash-safety + CDX-4: per keyset batch we extract ALL links+timeline, flush
 * them (NON-swallowing — a flush throw propagates and aborts the sweep), THEN
 * stamp the batch's pages. A page is never stamped fresh with lost edges; a
 * crash mid-sweep leaves the unflushed/unstamped pages stale and they
 * re-extract next run (addLinksBatch ON CONFLICT DO NOTHING + timeline dedup
 * make re-extraction idempotent). EVERY processed page is stamped, including
 * zero-link pages — they WERE processed.
 */
export async function extractStaleFromDB(
  engine: BrainEngine,
  opts: {
    dryRun: boolean;
    jsonMode: boolean;
    /** Embedded callers (the cycle) own the report: emit nothing on stdout. */
    quiet?: boolean;
    /** Unset → the configured knob (resolveIncludeFrontmatter); explicit wins. */
    includeFrontmatter?: boolean;
    sourceIdFilter?: string;
    catchUp: boolean;
    /**
     * Wall-clock cap for the sweep (checked between keyset batches).
     * Defaults to STALE_TIME_BUDGET_MS (~30 min). Embedded callers (the
     * cycle's in-line stale drain) pass a much smaller cap so one drain
     * can't consume the whole cycle — the full budget stays with the
     * explicit `gbrain extract --stale` command. Ignored when catchUp.
     */
    timeBudgetMs?: number;
    /** GBRA-130 A-1 (managed brains): clear held link-extraction failures first. */ retryHeld?: boolean;
    /** GBRA-438: an abort (idle upkeep's budget, or a tool call) stops the sweep between batches, like timeBudgetMs. */ signal?: AbortSignal; mentions?: boolean; slugs?: readonly string[]; maxPages?: number;
  },
): Promise<{ linksCreated: number; timelineCreated: number; pagesProcessed: number; staleRemaining: number; skippedMissingTarget?: number; skippedCrossSource?: number; skippedAttendanceIncomplete?: number; skippedChanged?: number; skippedConcurrentWrite?: number; skippedLockBusy?: number; skippedUnknownSource?: number; mentions?: MentionPassResult;
  linkFailed?: number; linkFailures?: LinkExtractionFailure[]; linkSystemic?: LinkExtractionSystemic[] }> {
  const { dryRun, jsonMode, sourceIdFilter, catchUp } = opts;
  const includeFrontmatter = opts.includeFrontmatter ?? await resolveIncludeFrontmatter(engine);
  const log = opts.quiet ? (..._args: unknown[]) => {} : console.log;
  const timeBudgetMs = opts.timeBudgetMs ?? STALE_TIME_BUDGET_MS;
  const grammar = await readLineGrammarSettings(engine), lineGrammar = { enabled: grammar.enabled, allowUndeclaredTypes: grammar.allowUndeclaredTypes };
  const versionTs = linkExtractorWatermarkFor(grammar.generation);

  const managed = await managedPersistenceEnabled(engine), wantedProducers = managed || includeFrontmatter ? undefined : ['body']; // #9295
  // Managed brains: the writer guard owns canonical rows, so both dry-run previews
  // (which exclude held link failures unless --retry-held) and real sweeps run on the one managed path.
  if (managed) {
    const { runManagedStaleExtraction, formatManagedStaleExtraction } = await import('../core/persistence/links-maintenance.ts');
    const r = await runManagedStaleExtraction(engine, { sourceId: sourceIdFilter, dryRun, catchUp, timeBudgetMs, maxPages: opts.maxPages, counts: !opts.quiet, retryHeld: opts.retryHeld, signal: opts.signal, mentions: opts.mentions, slugs: opts.slugs });
    if (!jsonMode) log(formatManagedStaleExtraction(r, dryRun, false));
    else if (!opts.quiet) process.stdout.write(formatManagedStaleExtraction(r, dryRun, true) + '\n');
    return { linksCreated: r.created, timelineCreated: r.timeline, pagesProcessed: r.pages, staleRemaining: r.remaining + (dryRun ? (r.mention_due ?? 0) : (r.mentions?.remaining ?? 0)),
      ...(r.skipped > (r.attendance_skipped ?? 0) ? { skippedChanged: r.skipped - (r.attendance_skipped ?? 0) } : {}), ...(r.attendance_skipped ? { skippedAttendanceIncomplete: r.attendance_skipped } : {}), ...(r.mentions ? { mentions: r.mentions } : {}),
      ...(r.failed ? { linkFailed: r.failed, linkFailures: r.failures } : {}), ...(r.systemic?.length ? { linkSystemic: r.systemic } : {}) };
  }

  // Pre-flight count — cheap indexed COUNT. dry-run reports and returns.
  const totalStale = await engine.countStalePagesForExtraction({ sourceId: sourceIdFilter, versionTs, wantedProducers });
  if (dryRun) {
    const m = await previewMentionPass(engine, sourceIdFilter), counts = opts.quiet ? null : await staleExtractionCounts(engine, sourceIdFilter);
    const limitFields = opts.maxPages !== undefined ? { limit: opts.maxPages, selected_stale_pages: Math.min(totalStale, opts.maxPages), selected_mention_due_pages: Math.min(m.due, Math.max(0, opts.maxPages - totalStale)) } : {};
    if (jsonMode && !opts.quiet) {
      process.stdout.write(JSON.stringify({ action: 'extract_stale_dry_run', stale_pages: totalStale, ...limitFields, mention_due_pages: m.due, mention_last_pass_at: m.last_pass_at, ...counts }) + '\n');
    } else {
      const limitNote = opts.maxPages !== undefined ? ` (${limitFields.selected_stale_pages} selected by --limit ${opts.maxPages})` : '';
      log(`(dry run) ${totalStale} page(s) need link/timeline extraction${limitNote}; ${m.due} page(s) need a mention pass (last pass: ${m.last_pass_at ?? 'never'}). Run without --dry-run to extract.${counts ? `\n${formatStaleCounts(counts)}` : ''}`);
    }
    return { linksCreated: 0, timelineCreated: 0, pagesProcessed: 0, staleRemaining: totalStale + m.due };
  }

  // Resolver + cross-source resolution map built ONCE before the loop (the
  // extractLinksFromDB:1069 precedent — avoids O(pages) rebuild per batch).
  // Batch mode = pg_trgm + exact only, NO per-name search fallback. The
  // resolution map sees ALL sources so qualified cross-source wikilinks resolve
  // even when --source-id scopes the stale SCAN.
  //
  // #2576 bug 1: ALWAYS the real resolver — extractPageLinks's opts gate which
  // pass runs (`skipFrontmatter` for the frontmatter pass, `globalBasename` for
  // the issue-#972 bare-wikilink pass). The former `includeFrontmatter ?
  // resolver : nullResolver` ternary predates #972; the synthetic resolver has
  // no `resolveBasenameMatches`, so the --stale sweep silently skipped basename
  // resolution even with `link_resolution.global_basename` enabled, stamping
  // pages as extracted with their bare wikilinks dropped. Mirrors
  // extractLinksFromDB (including the codex-[P1] `sourceId` scoping).
  const resolvers = new Map<string, ReturnType<typeof makeResolver>>();
  const globalBasename = await isGlobalBasenameEnabled(engine);
  const packs = new Map<string, LinkExtractionPack | null>();
  // Issue #2589: mirrors extractLinksFromDB (see resolveCandidateSources).
  const crossSource = await isCrossSourceLinksEnabled(engine);
  // #4611: mirrors extractLinksFromDB — configured default, resolved once.
  const linkDefaultSourceId = await resolveLinkFallbackDefault(engine);
  const hasWork = totalStale > 0 || Boolean(opts.slugs?.length && sourceIdFilter);
  const [readAt, allRefs] = [await wantedReadAt(engine), hasWork ? await engine.listAllPageRefs() : []];
  const allSlugs = new Set<string>();
  const slugToSources = new Map<string, string[]>();
  for (const ref of allRefs) {
    allSlugs.add(ref.slug);
    const list = slugToSources.get(ref.slug) ?? [];
    list.push(ref.source_id);
    slugToSources.set(ref.slug, list);
  }
  // #3478: mirrors extractLinksFromDB — only federated sources keep the
  // cross-source 'default' fallback; absent/archived rows fail closed.
  const allSourcesStale = await loadAllSources(engine);
  const federatedSourceIds = new Set(allSourcesStale.filter(s => linksToDefaultSource(s.config)).map(s => s.id));
  const publishedWorksSourceIdsStale = new Set(allSourcesStale.filter(s => parseSourceConfig(s.config).kind === 'published-works').map(s => s.id));
  const targetMetadata = new Map((hasWork ? await loadLinkPageMetadata(engine) : []).map(p => [`${p.source_id}\0${p.slug}`, p]));
  const followFor = slugAliasFollower(engine, targetMetadata);

  const progress = createProgress(cliOptsToProgressOptions(getCliOptions()));
  progress.start('extract.stale', totalStale);

  const startMs = Date.now();
  const linkDeadline = opts.mentions === false ? (catchUp ? Infinity : startMs + timeBudgetMs) : await linkPhaseDeadline(engine, sourceIdFilter, startMs, catchUp ? undefined : timeBudgetMs);
  let afterPageId = 0;
  let linksCreated = 0, timelineCreated = 0, pagesProcessed = 0;
  let skippedAttendanceIncomplete = 0;
  let budgetHit = false, limitHit = false;
  let packUnavailable = false;
  // #2576: candidates whose endpoint pages don't exist are skipped, not
  // persisted. Counted so a dropped reference is observable in the summary
  // instead of vanishing silently (the failure mode that hid bug 2).
  let skippedMissingTarget = 0;
  // #2589: target resolved (via global_basename) to a page that exists only
  // in a source other than the origin's or 'default' — default-deny by
  // design (source isolation) unless the #3908 flag is on, but distinct
  // from a genuinely missing target.
  let skippedCrossSource = 0, skippedChanged = 0, skippedConcurrentWrite = 0, skippedLockBusy = 0;
  const unknownSource: UnknownSourceSkip[] = [];
  const contentFailures: string[] = [];

  const wantedEnabled = await isWantedPagesEnabled(engine), maxPages = opts.maxPages ?? Infinity, done = new Set<string>();
  let attempted = 0; const plannerTick = await plannerStatsForLinkDrain(engine, async () => totalStale);
  const processBatch = async (batch: Array<{ slug: string; source_id: string; stampIso: string }>) => {
    await loadSourceLinkPacks(engine, batch.map(page => page.source_id), packs);
    const timelineRows: TimelineBatchInput[] = [];
    const processedRefs: Array<{ slug: string; source_id: string; extractedAt: string }> = [];
    const attendanceBlocked: Array<{ slug: string; source_id: string; revision: string }> = [];
    const flushBatch = async () => {
      for (let i = 0; i < timelineRows.length; i += BATCH_SIZE) {
        timelineCreated += await addProjectedTimelineBatch(engine, timelineRows.slice(i, i + BATCH_SIZE), { auditSite: 'extract.stale' });
      }
      await engine.markPagesExtractedBatch(processedRefs, new Date().toISOString());
      await engine.markPagesAttendanceBlocked(attendanceBlocked);
    };
    try {
      for (const page of batch) {
        const pack = packs.get(page.source_id);
        if (!pack) { if (sourceIdFilter) throw new Error('Cannot extract links: active schema pack is unavailable.'); packUnavailable = true; continue; }
        const snapshot = await engine.readPageSnapshot(page.slug, { sourceId: page.source_id });
        if (!snapshot) { skippedConcurrentWrite++; continue; }
        if (isQuarantined(snapshot.page.frontmatter)) continue;
        const fullContent = isSegmentedPage(snapshot.page) ? null : snapshot.page.compiled_truth + '\n' + snapshot.page.timeline;
        const linkRows: LinkBatchInput[] = [];
        if (!resolvers.has(page.source_id)) resolvers.set(page.source_id, makeResolver(engine, { mode: 'batch', sourceId: page.source_id }));
        const resolver = resolvers.get(page.source_id)!;
        const follow = await followFor(page.source_id);
        const pageLinkOpts = { skipFrontmatter: !includeFrontmatter, ...(publishedWorksSourceIdsStale.has(page.source_id) ? { skipBodyLinks: true } : {}), globalBasename, pack, lineGrammar, targetType: (written: string, targetSourceId?: string) => {
          const { targetSlug } = follow({ targetSlug: written, targetSourceId });
          const resolved = resolveCandidateSources({ targetSlug, targetSourceId, linkType: '', context: '' }, page.slug,
            page.source_id, allSlugs, slugToSources, federatedSourceIds.has(page.source_id), { crossSource, defaultSourceId: linkDefaultSourceId });
          return !resolved.ok ? undefined : targetSlug === page.slug && resolved.toSourceId === page.source_id ? snapshot.page.type : targetMetadata.get(`${resolved.toSourceId}\0${targetSlug}`)?.type;
        } };
        const extracted: Awaited<ReturnType<typeof extractSegmentedPageLinks>> | null = await (fullContent === null
          ? extractSegmentedPageLinks(engine, { ...withoutBody(snapshot.page), id: Number(snapshot.page.id), slug: page.slug, source_id: page.source_id }, resolver, { ...pageLinkOpts, temporal: true })
          : extractPageLinks(page.slug, fullContent, snapshot.page.frontmatter, snapshot.page.type, resolver, pageLinkOpts)).catch((error: unknown) => {
          const f = classifyItemFailure(error);
          if (f.scope !== 'item' || f.class !== 'content') throw error;
          contentFailures.push(`${page.source_id}:${page.slug}: ${f.code}: ${f.message.slice(0, 500)}`);
          return null;
        });
        if (!extracted) continue;
        if (!extracted.attendanceComplete) { skippedAttendanceIncomplete++; attendanceBlocked.push({ slug: page.slug, source_id: page.source_id, revision: snapshot.revision }); continue; }
        const candidates = extracted.candidates.map(follow);
        for (const c of candidates) {
          const r = resolveCandidateSources(c, page.slug, page.source_id, allSlugs, slugToSources, federatedSourceIds.has(page.source_id), { crossSource, defaultSourceId: linkDefaultSourceId });
          if (!r.ok) { if (r.reason === 'cross_source') skippedCrossSource++; else skippedMissingTarget++; continue; }
          const linkRow = resolvedLinkCandidate(c, page.slug, page.source_id, r); if (!isSelfSupersedesLinkRow(linkRow)) linkRows.push(linkRow);
        }
        const origin = { slug: page.slug, sourceId: page.source_id, expectedRevision: snapshot.revision, sourceIncarnation: snapshot.sourceIncarnation };
        const suppressWanted = isTranscriptOriginForWantedLinks(snapshot.page);
        const wanted = wantedEnabled && !suppressWanted ? collectWantedLinks({ candidates, frontmatterUnresolved: includeFrontmatter ? extracted.unresolved : [], originSourceId: page.source_id,
          crossSourceAllowed: federatedSourceIds.has(page.source_id) || crossSource, resolve: c => resolveCandidateSources(c, page.slug,
            page.source_id, allSlugs, slugToSources, federatedSourceIds.has(page.source_id), { crossSource, defaultSourceId: linkDefaultSourceId }) }) : [];
        const linkOpts = { includeFrontmatter, lineGrammar: grammar, ...derivedLinkLockTimeoutOpt(engine.kind, DB_LINK_LOCK_TIMEOUT_MS), expectedEndpoints: capturedLinkEndpoints(linkRows, targetMetadata, origin),
          wanted: { producers: includeFrontmatter || suppressWanted ? ['body', 'frontmatter'] as const : ['body'] as const, rows: wanted, readAt },
          ...(extracted.temporalBody ? { temporalBody: extracted.temporalBody } : {}) };
        const written = await replaceDerivedLinksDeferringConflicts(engine, origin, linkRows, linkOpts);
        if (written === 'settings_changed') { skippedChanged++; continue; }
        if (written === 'concurrent_write') { skippedConcurrentWrite++; continue; }
        if (written === 'lock_busy') { skippedLockBusy++; continue; }
        if ('unknownSource' in written) { unknownSource.push({ slug: page.slug, source_id: page.source_id, missing_source: written.unknownSource }); continue; }
        linksCreated += written.created;
        let timelineText: string | Awaited<ReturnType<typeof segmentedTimelineText>>;
        try {
          timelineText = fullContent ?? await segmentedTimelineText(engine, snapshot.page);
          await retractRemovedTimelineEntries(engine, page.slug, page.source_id, timelineText, { expectedRevision: snapshot.revision });
        } catch (error: unknown) {
          const f = classifyItemFailure(error);
          if (f.scope !== 'item' || f.class !== 'content') throw error;
          contentFailures.push(`${page.source_id}:${page.slug}: ${f.code}: ${f.message.slice(0, 500)}`);
          continue;
        }
        for (const entry of typeof timelineText === 'string' ? parseTimelineEntries(timelineText) : timelineText.entries) {
          timelineRows.push({ slug: page.slug, date: entry.date, source: entry.source, summary: entry.summary, detail: entry.detail || '', source_id: page.source_id });
        }
        processedRefs.push({ slug: page.slug, source_id: page.source_id, extractedAt: page.stampIso });
      }
    } catch (error) {
      await flushBatch().catch(() => {});
      throw error;
    }
    await flushBatch();
    pagesProcessed += processedRefs.length;
    progress.tick(processedRefs.length);
  };
  if (opts.slugs?.length && sourceIdFilter) {
    const refs = [...new Set(opts.slugs)].map(slug => ({ slug, source_id: sourceIdFilter }));
    const stamps = await snapshotStampTimes(engine, refs);
    const prioritized = refs.flatMap(r => { const stampIso = stamps.get(`${r.source_id}\0${r.slug}`); return stampIso ? [{ ...r, stampIso }] : []; });
    for (let i = 0; i < prioritized.length && attempted < maxPages; i += STALE_BATCH_SIZE) {
      if (Date.now() > linkDeadline || opts.signal?.aborted) { budgetHit = true; break; }
      await plannerTick(pagesProcessed);
      const batch = prioritized.slice(i, i + Math.min(STALE_BATCH_SIZE, maxPages - attempted));
      for (const p of batch) done.add(`${p.source_id}\0${p.slug}`);
      attempted += batch.length;
      await processBatch(batch);
      if (Date.now() > linkDeadline || opts.signal?.aborted) { budgetHit = true; break; }
      if (attempted >= maxPages) { limitHit = true; break; }
    }
  }
  while (!budgetHit && !limitHit && attempted < maxPages && !opts.signal?.aborted) {
    await plannerTick(pagesProcessed);
    const rows = await engine.listStalePagesForExtraction({ batchSize: STALE_BATCH_SIZE, afterPageId, sourceId: sourceIdFilter, versionTs, wantedProducers });
    if (rows.length === 0) break;
    const unseen = rows.filter(p => !done.has(`${p.source_id}\0${p.slug}`));
    const take = unseen.slice(0, Math.max(0, maxPages - attempted));
    afterPageId = take.length > 0 && take.length < unseen.length ? take[take.length - 1]!.id : rows[rows.length - 1]!.id;
    if (take.length === 0) { if (Date.now() > linkDeadline || opts.signal?.aborted) { budgetHit = true; break; } continue; }
    for (const p of take) done.add(`${p.source_id}\0${p.slug}`);
    attempted += take.length;
    await processBatch(take.map(p => ({ slug: p.slug, source_id: p.source_id, stampIso: p.updated_at.getTime() >= Date.parse(versionTs) ? p.updated_at_iso : versionTs })));
    if (Date.now() > linkDeadline || opts.signal?.aborted) { budgetHit = true; break; }
    if (attempted >= maxPages) { limitHit = true; break; }
  }

  progress.finish();
  if (packUnavailable) throw new Error('Cannot extract links: active schema pack is unavailable.');
  const mentionBudget = opts.maxPages !== undefined && !opts.slugs?.length ? Math.max(0, opts.maxPages - attempted) : undefined;
  const mentions: MentionPassResult = opts.mentions === false || opts.signal?.aborted ? { pages: 0, created: 0, removed: 0, skipped: 0, aliasPages: 0, remaining: 0, state: opts.mentions === false ? 'disabled' : 'pending' } : await runMentionPass(engine, { sourceId: sourceIdFilter, signal: opts.signal, ...(mentionBudget === undefined ? {} : { maxPages: mentionBudget }), ...(catchUp ? {} : { deadline: startMs + timeBudgetMs }) });
  const staleRemaining = await engine.countStalePagesForExtraction({ sourceId: sourceIdFilter, versionTs, wantedProducers }) + mentions.remaining;
  const counts = opts.quiet ? null : await staleExtractionCounts(engine, sourceIdFilter);

  if (!jsonMode) {
    const mentionLine = formatMentionSummary(mentions);
    if (totalStale === 0 && !mentionLine) log('No stale pages — extraction is up to date.');
    else log(`Extract --stale: ${linksCreated} link(s) + ${timelineCreated} timeline entr(ies) from ${pagesProcessed} page(s).`);
    if (mentionLine) log(mentionLine);
    if (skippedAttendanceIncomplete) log(`Skipped ${skippedAttendanceIncomplete} page(s) with unresolved attendance; prior links and extraction watermarks were preserved.`);
    if (skippedChanged) log(settingsChangedSkipLine(skippedChanged));
    if (skippedConcurrentWrite) log(concurrentWriteSkipLine(skippedConcurrentWrite));
    if (skippedLockBusy) log(lockBusySkipLine(skippedLockBusy));
    if (unknownSource.length) log(unknownSourceSkipLine(unknownSource));
    if (contentFailures.length) log(`${contentFailures.length} page(s) failed link extraction and stay stale; the other pages were derived:\n  ${contentFailures.slice(0, 20).join('\n  ')}`);
    if (skippedMissingTarget > 0) {
      log(`Skipped ${skippedMissingTarget} candidate(s) whose target page doesn't exist (references to non-pages are never persisted).`);
    }
    if (skippedCrossSource > 0) {
      log(`Skipped ${skippedCrossSource} cross-source candidate(s) — target exists only in another source. Enable with \`gbrain config set link_resolution.cross_source true\`, then run \`gbrain extract links --source db\` — a --stale re-run will NOT revisit these pages (their extraction watermark is already stamped) — see docs/architecture/brains-and-sources.md (#2589).`);
    }
    if (budgetHit && staleRemaining > 0) {
      log(`Time budget reached — ${staleRemaining} page(s) still stale. Re-run 'gbrain extract --stale' (or pass --catch-up) to continue.`);
    }
    if (counts) log(formatStaleCounts(counts));
  } else if (!opts.quiet) {
    process.stdout.write(JSON.stringify({
      action: 'extract_stale_done', links_created: linksCreated, timeline_created: timelineCreated,
      pages_processed: pagesProcessed, stale_remaining: staleRemaining, budget_hit: budgetHit,
      skipped_missing_target: skippedMissingTarget, skipped_cross_source: skippedCrossSource,
      ...(skippedAttendanceIncomplete ? { skipped_attendance_incomplete: skippedAttendanceIncomplete } : {}), ...(skippedChanged ? { skipped_changed: skippedChanged } : {}),
      ...(skippedConcurrentWrite ? { skipped_concurrent_write: skippedConcurrentWrite } : {}), ...(skippedLockBusy ? { skipped_lock_busy: skippedLockBusy } : {}),
      ...(unknownSource.length ? { skipped_unknown_source: unknownSource.length, unknown_source_pages: unknownSource.slice(0, 20) } : {}), ...mentionJsonFields(mentions), ...counts,
      ...(contentFailures.length ? { failed: contentFailures.length, failures: contentFailures.slice(0, 20) } : {}),
    }) + '\n');
  }
  return { linksCreated, timelineCreated, pagesProcessed, staleRemaining, skippedMissingTarget, skippedCrossSource, ...(skippedLockBusy ? { skippedLockBusy } : {}),
    ...(skippedAttendanceIncomplete ? { skippedAttendanceIncomplete } : {}), ...(skippedChanged ? { skippedChanged } : {}), ...(skippedConcurrentWrite ? { skippedConcurrentWrite } : {}), ...(unknownSource.length ? { skippedUnknownSource: unknownSource.length } : {}), ...(contentFailures.length ? { linkFailed: contentFailures.length } : {}), mentions };
}

/**
 * v0.41.18.0 Part B (migration #1 of #1409) — auto-link body-text entity
 * mentions to known entity pages.
 *
 * Walks every page (respecting --source-id / --type / --since filters),
 * scans `compiled_truth || '\n\n' || COALESCE(timeline, '')` per D3
 * against the gazetteer built via `buildGazetteer`, and writes one link
 * per (from_page, to_page) pair with `link_source='mentions'`. The
 * mention link_source is filtered OUT of backlink-count per D12 so
 * search ranking semantics are preserved.
 *
 * Source isolation: mentions of cross-source pages are suppressed by
 * `findMentionedEntities`'s cross-source guard (page in source A mentions
 * entity in source B → no link) UNLESS the operator opted in via
 * `link_resolution.cross_source` — the same switch wikilink resolution
 * honours, so the two link sources can't disagree about source isolation.
 * The switch is folded into the checkpoint fingerprint so flipping it
 * mid-pause rescans instead of resuming with the old posture.
 */
async function extractMentionsFromDb(
  engine: BrainEngine,
  dryRun: boolean,
  jsonMode: boolean,
  typeFilter: PageType | undefined,
  since: string | undefined,
  opts?: { sourceIdFilter?: string; rebuild?: boolean },
): Promise<{ created: number; pages: number; removed: number }> {
  const sourceIdFilter = opts?.sourceIdFilter;
  // #3674: rebuild mode reconciles instead of accreting — per page, one
  // transaction deletes the stale link_source='mentions' rows and re-inserts
  // the current mention set. Dry-run stays a pure preview (no deletes).
  const rebuild = opts?.rebuild === true && !dryRun;

  // Build gazetteer once per run. Skip everything if there are no
  // linkable entities — vacuous truth, no mentions to find.
  const active = await activeSourceIds(engine);
  const gazetteer = await buildGazetteer(engine, { sources: active });
  if (gazetteer.size === 0) {
    if (jsonMode) {
      process.stdout.write(JSON.stringify({ event: 'no_gazetteer', message: 'no linkable entity pages found; nothing to scan' }) + '\n');
    } else {
      console.log('No linkable entity pages found in this brain (need pages with type IN person/company/organization/entity).');
    }
    return { created: 0, pages: 0, removed: 0 };
  }

  // v0.41.19.0 (T5): gazetteer hash is part of the checkpoint
  // fingerprint so adding new entity pages mid-pause invalidates the
  // checkpoint cleanly. Without it, resumed pages would skip new
  // entities silently (codex flag).
  const allowCrossSource = await isCrossSourceLinksEnabled(engine);
  const gazetteerHash = hashGazetteer(gazetteer) + (allowCrossSource ? ':xs' : '');

  // #4304: --since prunes at the ref level BEFORE the checkpoint diff and
  // the per-page getPage loop. Refs outside the window never enter the
  // checkpoint either — the fingerprint below folds `since`, so a resume
  // with the same window re-filters them just as cheaply.
  const allRefs = filterRefsSince(
    (await engine.listAllPageRefs()).filter(r => active.has(r.source_id) && (!sourceIdFilter || r.source_id === sourceIdFilter)),
    since,
  );

  // v0.41.19.0 (T5): load checkpoint and skip already-completed
  // (source_id, slug) pairs. Dry-run does NOT load OR persist the
  // checkpoint — dry-run is an inspection mode and shouldn't pollute
  // resume state for the next non-dry-run.
  const ckptKey = {
    op: 'extract-by-mention',
    fingerprint: mentionsFingerprint({
      source: sourceIdFilter,
      type: typeFilter,
      since,
      // #3674: rebuild resumes must not reuse an additive run's checkpoint
      // (pages the additive run "completed" still carry their stale rows).
      // Folded into the hash input only when set so existing additive
      // checkpoints keep their fingerprints.
      gazetteerHash: rebuild ? `${gazetteerHash}:rebuild` : gazetteerHash,
    }),
  };
  const completed = dryRun
    ? new Set<string>()
    : new Set(await loadOpCheckpoint(engine, ckptKey));
  const remaining = completed.size > 0
    ? allRefs.filter(r => !completed.has(`${r.source_id}::${r.slug}`))
    : allRefs;

  if (completed.size > 0 && !jsonMode) {
    console.log(`[by-mention] resuming: ${completed.size}/${allRefs.length} pages already scanned, ${remaining.length} remaining`);
  }

  let processed = 0;
  let created = 0;
  let removed = 0;
  const batch: LinkBatchInput[] = [], failedPages = new Set<string>(); // pages a failed batch held rows for: never checkpointed, so a resume rescans them

  const progress = createProgress(cliOptsToProgressOptions(getCliOptions()));
  progress.start('extract.by_mention.scan', remaining.length);

  async function flushBatch() {
    if (batch.length === 0) return;
    try {
      created += await engine.addLinksBatch(batch, { auditSite: 'extract.by_mention' }); // gbrain-allow-direct-insert: gbrain extract --by-mention — canonical auto-link write from body-text mention scan
    } catch (e) {
      for (const row of batch) failedPages.add(`${row.from_source_id}::${row.from_slug}`); // the page key the scan loop stages
      const msg = e instanceof Error ? e.message : String(e);
      if (jsonMode) {
        process.stderr.write(JSON.stringify({ event: 'batch_error', size: batch.length, error: msg }) + '\n');
      } else {
        console.error(`  batch error (${batch.length} link rows lost; their pages will be retried on resume): ${msg}`);
      }
    } finally {
      batch.length = 0;
    }
  }

  // v0.41.19.0 (T5 — codex fix #1): flush links FIRST, commit pending
  // page keys to checkpoint SECOND, persist THIRD. A crash between
  // batch.push() and flushBatch() leaves pendingForFlush uncommitted —
  // resume re-scans those pages instead of silently losing their links.
  //
  // Persist cadence: every 1000 items OR every 30s, whichever first
  // (~322 persists on a 322K-page brain, ~24s total overhead). Crash
  // window is at most 1000 pages (<0.3% loss on the driver brain).
  const PERSIST_EVERY_N = 1000;
  const PERSIST_EVERY_MS = 30_000;
  const pendingForFlush: string[] = [];
  let sinceLastPersistMs = Date.now();
  let unpersistedCount = 0;

  async function flushAndCheckpoint(force = false): Promise<void> {
    await flushBatch();
    for (const key of pendingForFlush) if (!failedPages.has(key)) completed.add(key);
    pendingForFlush.length = 0;
    if (dryRun) return;
    const now = Date.now();
    if (force || unpersistedCount >= PERSIST_EVERY_N || (now - sinceLastPersistMs) >= PERSIST_EVERY_MS) {
      await recordCompleted(engine, ckptKey, [...completed]);
      unpersistedCount = 0;
      sinceLastPersistMs = now;
    }
  }

  for (const { slug, source_id } of remaining) {
    // GBRA-161 PR 5 (L-6): the revision the rebuild scans, read before the body; the sweep runs only at it.
    const scannedRevision = rebuild ? (await engine.readPageSnapshot(slug, { sourceId: source_id }))?.revision ?? null : null;
    const page = await engine.getPage(slug, { sourceId: source_id });
    // v0.41.19.0 (T5 — codex fix #4): even when we skip a page (filter
    // miss, missing row, empty body, no mentions), MARK IT COMPLETED so
    // resume doesn't re-fetch it. The decision NOT to create links is
    // itself a completed decision. (#4304: the --since filter moved to the
    // ref level above — out-of-window pages never reach this loop.)
    const key = `${source_id}::${slug}`;
    if (!page || isQuarantined(page.frontmatter) || (typeFilter && page.type !== typeFilter)) {
      pendingForFlush.push(key);
      unpersistedCount++;
      continue;
    }
    processed++;
    progress.tick();

    // D3: scan both columns joined with a paragraph separator so an
    // end-of-compiled token doesn't accidentally merge with a
    // start-of-timeline token into a false phrase match.
    // A segmented body is scanned block by block (mentions/pass.ts pageMentions).
    const body = isSegmentedPage(page) ? null : (page.title ?? '') + '\n\n' + page.compiled_truth + '\n\n' + (page.timeline ?? '');
    const mentionOpts = { fromSlug: slug, fromSourceId: source_id, allowCrossSource };
    const mentions = body === null ? await pageMentions(engine, { ...withoutBody(page), id: Number(page.id), source_id }, gazetteer, mentionOpts)
      : body.trim() ? findMentionedEntities(body, gazetteer, mentionOpts) : [];

    // #3674 --rebuild: per-page delete-then-insert in ONE transaction. The
    // delete sweeps the page's link_source='mentions' rows — INCLUDING pages
    // whose body now yields zero mentions (those are exactly the stale ones)
    // — while typed_ner rows whose target is still derivable survive
    // (extract-ner owns their verbs; the scan can't regenerate them). A
    // failed page stays UN-checkpointed so resume retries it instead of
    // marking a half-applied sweep complete.
    if (rebuild) {
      const linkRows: LinkBatchInput[] = mentions.map((m) => ({
        from_slug: slug,
        to_slug: m.slug,
        link_type: 'mentions',
        link_source: 'mentions',
        context: m.name,
        from_source_id: source_id,
        to_source_id: m.source_id,
        origin_field: m.origin_field,
      }));
      try {
        let pageRemoved = 0;
        let pageCreated = 0;
        await engine.transaction(async (tx) => {
          const [current] = await tx.executeRaw<{ revision: string }>(
            'SELECT knowledge_revision::text AS revision FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL FOR SHARE', [source_id, slug]);
          if (current?.revision !== scannedRevision) throw new PageRevisionConflictError(scannedRevision, current?.revision ?? null);
          const archived = await archivedMentionTargets(tx, source_id, slug, [...active]);
          const kept = archived.filter(l => !l.typed_ner).map(({ typed_ner: _, ...l }): LinkBatchInput => ({ ...l, origin_field: l.origin_field ?? undefined, from_slug: slug, from_source_id: source_id, link_source: 'mentions' }));
          pageRemoved = await tx.removeLinksByPagesAndSource(
            [{ slug, source_id }],
            {
              linkSource: 'mentions',
              keepTypedNerPairs: [...mentions.map((m) => ({ to_slug: m.slug, to_source_id: m.source_id })), ...archived]
                .map(({ to_slug, to_source_id }) => ({ from_slug: slug, from_source_id: source_id, to_slug, to_source_id })),
            },
          ) - kept.length;
          if (kept.length > 0) await tx.addLinksBatch(kept, { auditSite: 'extract.by_mention.rebuild' }); // gbrain-allow-direct-insert: gbrain extract --by-mention --rebuild — puts back the page's links into archived sources, which its delete also swept
          if (linkRows.length > 0) {
            pageCreated = await tx.addLinksBatch(linkRows, { auditSite: 'extract.by_mention.rebuild' }); // gbrain-allow-direct-insert: gbrain extract --by-mention --rebuild — reconciling delete-then-insert of the mention scan's own rows
          }
        });
        removed += pageRemoved;
        created += pageCreated;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (jsonMode) {
          process.stderr.write(JSON.stringify({ event: 'rebuild_error', slug, source_id, error: msg }) + '\n');
        } else {
          console.error(`  rebuild error on ${slug} (page will be retried on resume): ${msg}`);
        }
        continue;
      }
      pendingForFlush.push(key);
      unpersistedCount++;
      if (Date.now() - sinceLastPersistMs >= PERSIST_EVERY_MS) {
        await flushAndCheckpoint();
      }
      continue;
    }

    if (mentions.length === 0) {
      pendingForFlush.push(key);
      unpersistedCount++;
      continue;
    }

    for (const m of mentions) {
      if (dryRun) {
        if (jsonMode) {
          process.stdout.write(JSON.stringify({
            action: 'add_link', from: slug, from_source_id: source_id,
            to: m.slug, to_source_id: m.source_id,
            type: 'mentions', context: m.name, link_source: 'mentions',
          }) + '\n');
        } else {
          console.log(`  ${slug} → ${m.slug} (mentions: "${m.name}")`);
        }
        created++;
      } else {
        batch.push({
          from_slug: slug,
          to_slug: m.slug,
          link_type: 'mentions',
          link_source: 'mentions',
          context: m.name,
          from_source_id: source_id,
          to_source_id: m.source_id,
          origin_field: m.origin_field,
        });
        if (batch.length >= BATCH_SIZE) {
          // The page that produced these batch entries stays UN-committed
          // until flushBatch succeeds. The push below happens AFTER the
          // flushAndCheckpoint call so a crash inside flushBatch leaves
          // the page un-checkpointed and resume re-scans it.
          await flushAndCheckpoint();
        }
      }
    }
    // Page completed (whether dry-run or non-dry-run). Stage for the
    // next flushAndCheckpoint().
    pendingForFlush.push(key);
    unpersistedCount++;
    // Time-based cadence floor.
    if (!dryRun && (Date.now() - sinceLastPersistMs) >= PERSIST_EVERY_MS) {
      await flushAndCheckpoint();
    }
  }

  if (!dryRun) {
    await flushAndCheckpoint(true); // final flush + force-persist
  }
  progress.finish();

  if (!dryRun) await clearOpCheckpoint(engine, ckptKey); // clean exit

  if (!jsonMode) {
    const label = dryRun ? '(dry run) would create' : 'created';
    const removedNote = rebuild ? `, removed ${removed} stale mention link(s)` : '';
    console.log(`Mentions: ${label} ${created} links${removedNote} from ${processed} pages against gazetteer of ${gazetteer.size} first-token buckets`);
  } else if (rebuild) {
    process.stdout.write(JSON.stringify({ event: 'rebuild_summary', created, removed, pages: processed }) + '\n');
  }
  return { created, pages: processed, removed };
}
