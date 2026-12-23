/**
 * Reference Library Search Orchestrator (D2 / Clarification #2 & #3).
 *
 * - Searches authorized locally-indexed libraries in parallel with zero object-storage egress.
 * - Supports both fast direct execution and SIGKILL-able child-process preemption under
 *   a strict search deadline (`timeoutMs`, default 150ms -> emits `library_deadline_exceeded`),
 *   counted from the moment the child is ready: starting it can take longer than the search.
 * - Applies deterministic zero-LLM relevance gate on default-ON unscoped queries.
 * - Preserves stateless `library_pins` (including pinned historical companion revisions
 *   after a refresh adds a higher-ranked competitor, prohibiting silent substitution!).
 * - Wraps every returned excerpt in `fenceLibraryExcerpt` (`gbrain-library-quote`).
 * - Classifies all 4 data coverage states + formal degraded failures.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { bunSpawn } from '../core/spawn.ts';
import {
  buildBoundedFts5Query,
  classifyLibraryCoverage,
  evaluateLibraryRelevance,
} from '../core/libraries/coverage.ts';
import { fenceLibraryExcerpt } from '../core/libraries/envelope.ts';
import { sanitizeLibraryMetaField, sanitizeNullableLibraryMeta } from '../core/libraries/render.ts';
import type {
  LibraryCoverageDeclarations,
  LibraryCoverageNotice,
  LibraryEvidenceBundle,
  LibraryEvidenceGroup,
  LibraryEvidenceItem,
  LibraryOcrStatus,
  LibraryPinToken,
  LibraryRecord,
} from '../core/libraries/types.ts';
import {
  lookupPinByCitationId,
  lookupPinBySnapshotAndRevision,
  openLibraryCatalog,
  readCatalogManifest,
  readCatalogState,
  snapshotDbPath,
  type PinRecordRow,
} from './catalog.ts';
import { resolveLibraryDir } from './fs-guard.ts';
import { executeSnapshotFtsQuerySync, type SearchChildResult } from './search-child.ts';

export const DEFAULT_LIBRARY_SEARCH_TIMEOUT_MS = 150;
/** A compiled binary took about 120 ms to start warm and 390 ms with a cold disk cache. */
const SEARCH_CHILD_START_TIMEOUT_MS = 2000;

export interface SearchLibrariesInput {
  gbrainHome: string;
  query: string;
  libraries: readonly LibraryRecord[];
  since?: string | null;
  until?: string | null;
  libraryPins?: readonly LibraryPinToken[];
  explicitScope: boolean;
  limitPerLibrary?: number;
  timeoutMs?: number;
  /** Spawn SIGKILL-able child helper for hard preemption (used on remote/serve or tight deadlines). */
  isolateSubprocess?: boolean;
  /** Pre-delivery live revocation re-check hook (D3 Layer 2). */
  recheckAuthorizedSlugs?: () => Promise<Set<string>>;
}

function ocrLimitationNote(status: LibraryOcrStatus, engine: string | null, conf: number | null): string | null {
  if (status === 'not_applicable') return null;
  if (status === 'partial') {
    return `Partial OCR (${engine ?? 'ocr'}, confidence ${conf !== null ? conf.toFixed(2) : 'low'}); original scan not visually inspected.`;
  }
  if (status === 'missing_text_layer') {
    return `Missing OCR text layer (${engine ?? 'ocr'}); original scan must be visually inspected.`;
  }
  return `OCR text (${engine ?? 'ocr'}${conf !== null ? `, confidence ${conf.toFixed(2)}` : ''}); minor character recognition errors possible.`;
}

function scrubbedSearchChildEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ['PATH', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR']) {
    const v = process.env[k];
    if (typeof v === 'string' && v.length > 0) out[k] = v;
  }
  return out;
}

function searchChildCommand(): { cmd: string[]; env: Record<string, string> } {
  const workerScript = join(import.meta.dir, 'search-child.ts');
  const isCompiledBinary = import.meta.dir.startsWith('/$bunfs') || !existsSync(workerScript);
  return isCompiledBinary
    ? { cmd: [process.execPath], env: { ...scrubbedSearchChildEnv(), GBRAIN_INTERNAL_LIBRARY_SEARCH: '1' } }
    : { cmd: [process.execPath, workerScript], env: scrubbedSearchChildEnv() };
}

export async function runIsolatedSnapshotFts(
  snapshotPath: string,
  req: { ftsQuery: string; since?: string | null; until?: string | null; publicationKey?: string | null; limit: number },
  timeoutMs: number,
  child = searchChildCommand(),
): Promise<{ result: SearchChildResult; searchMs: number }> {
  const proc = bunSpawn(child.cmd, {
    env: child.env,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'ignore',
  });
  let timedOut: string | null = null;
  const killAfter = (ms: number, what: string) => setTimeout(() => {
    timedOut = `${what} exceeded ${ms}ms deadline`;
    try { proc.kill('SIGKILL'); } catch {}
  }, ms);
  let timer = killAfter(SEARCH_CHILD_START_TIMEOUT_MS, 'Starting the library FTS5 search');
  try {
    proc.stdin.write(JSON.stringify({ snapshotDbPath: snapshotPath, ...req }) + '\n');
    proc.stdin.end();
    const decoder = new TextDecoder();
    let stdout = '';
    let readyAt: number | null = null;
    for await (const chunk of proc.stdout) {
      if (readyAt === null) {
        readyAt = Date.now();
        clearTimeout(timer);
        timer = killAfter(timeoutMs, 'Library FTS5 search');
      }
      stdout += decoder.decode(chunk, { stream: true });
    }
    const exitCode = await proc.exited;
    if (timedOut) {
      throw Object.assign(new Error(timedOut), { code: 'library_deadline_exceeded' });
    }
    if (exitCode !== 0 || !stdout.trim()) {
      throw Object.assign(new Error('Library FTS5 child search failed'), { code: 'library_index_unavailable' });
    }
    const parsed = JSON.parse(stdout.trim()) as { ok?: boolean; error?: string; result?: SearchChildResult };
    if (!parsed.ok || !parsed.result) {
      const childError: Error & { code?: string } = new Error(parsed.error ?? 'Library FTS5 child error');
      childError.code = 'library_index_unavailable';
      throw childError;
    }
    return { result: parsed.result, searchMs: Date.now() - readyAt! };
  } finally {
    clearTimeout(timer);
  }
}

function pinRowToEvidenceItem(
  pin: PinRecordRow,
  lib: LibraryRecord,
  activeSnapshotId: string | null,
  excerptText: string,
  requestedSnapshotId?: string,
): LibraryEvidenceItem {
  const pinnedSnap = requestedSnapshotId ?? pin.snapshot_id;
  const snapshotStatus = activeSnapshotId === pinnedSnap ? 'active' : 'pinned_historical';
  const safePubKey = sanitizeNullableLibraryMeta(pin.publication_key);
  const safeRevId = sanitizeNullableLibraryMeta(pin.revision_id);
  const safeOcrEngine = sanitizeNullableLibraryMeta(pin.ocr_engine);
  return {
    citation_id: pin.citation_id,
    library_slug: lib.library_slug,
    library_title: sanitizeLibraryMetaField(lib.title),
    snapshot_id: pin.snapshot_id,
    snapshot_status: snapshotStatus,
    title: sanitizeLibraryMetaField(pin.title) || 'Untitled',
    doc_date: sanitizeNullableLibraryMeta(pin.doc_date),
    evidence_group: sanitizeLibraryMetaField(pin.evidence_group) || 'reference',
    evidence_group_label: sanitizeLibraryMetaField(pin.evidence_group_label) || 'Reference',
    evidence_kind: sanitizeLibraryMetaField(pin.evidence_kind) || 'reference',
    text_origin: sanitizeLibraryMetaField(pin.text_origin) || 'archive',
    excerpt: fenceLibraryExcerpt({
      librarySlug: lib.library_slug,
      citationId: pin.citation_id,
      text: excerptText,
    }),
    quoted: 'library',
    ocr_status: pin.ocr_status,
    ocr_engine: safeOcrEngine,
    ocr_confidence: pin.ocr_confidence,
    ocr_limitation_note: sanitizeNullableLibraryMeta(ocrLimitationNote(pin.ocr_status, safeOcrEngine, pin.ocr_confidence)),
    scan_ref: sanitizeNullableLibraryMeta(pin.scan_ref),
    revision_id: safeRevId,
    revision_timestamp: sanitizeNullableLibraryMeta(pin.revision_timestamp),
    section_path: sanitizeNullableLibraryMeta(pin.section_path),
    timestamp_start: sanitizeNullableLibraryMeta(pin.timestamp_start),
    timestamp_end: sanitizeNullableLibraryMeta(pin.timestamp_end),
    score: 1.0,
    pin: {
      library_slug: lib.library_slug,
      snapshot_id: pin.snapshot_id,
      object_sha256: pin.object_sha256,
      citation_id: pin.citation_id,
      doc_canonical_key: sanitizeLibraryMetaField(pin.doc_canonical_key),
      ...(safePubKey ? { publication_key: safePubKey } : {}),
      ...(safeRevId ? { revision_id: safeRevId } : {}),
      grant_epoch: lib.access_epoch,
    },
  };
}

function hitToEvidenceItem(
  hit: SearchChildResult['hits'][number],
  lib: LibraryRecord,
  activeSnapshotId: string,
  normalizedScore: number,
): LibraryEvidenceItem {
  const ocrStatus = hit.ocr_status as LibraryOcrStatus;
  const safePubKey = sanitizeNullableLibraryMeta(hit.publication_key);
  const safeRevId = sanitizeNullableLibraryMeta(hit.revision_id);
  const safeOcrEngine = sanitizeNullableLibraryMeta(hit.ocr_engine);
  return {
    citation_id: hit.citation_id,
    library_slug: lib.library_slug,
    library_title: sanitizeLibraryMetaField(lib.title),
    snapshot_id: activeSnapshotId,
    snapshot_status: 'active',
    title: sanitizeLibraryMetaField(hit.title) || 'Untitled',
    doc_date: sanitizeNullableLibraryMeta(hit.doc_date),
    evidence_group: sanitizeLibraryMetaField(hit.evidence_group) || 'reference',
    evidence_group_label: sanitizeLibraryMetaField(hit.evidence_group_label) || 'Reference',
    evidence_kind: sanitizeLibraryMetaField(hit.evidence_kind) || 'reference',
    text_origin: sanitizeLibraryMetaField(hit.text_origin) || 'archive',
    excerpt: fenceLibraryExcerpt({
      librarySlug: lib.library_slug,
      citationId: hit.citation_id,
      text: hit.snippet_text || hit.body.slice(0, 400),
    }),
    quoted: 'library',
    ocr_status: ocrStatus,
    ocr_engine: safeOcrEngine,
    ocr_confidence: hit.ocr_confidence,
    ocr_limitation_note: sanitizeNullableLibraryMeta(ocrLimitationNote(ocrStatus, safeOcrEngine, hit.ocr_confidence)),
    scan_ref: sanitizeNullableLibraryMeta(hit.scan_ref),
    revision_id: safeRevId,
    revision_timestamp: sanitizeNullableLibraryMeta(hit.revision_timestamp),
    section_path: sanitizeNullableLibraryMeta(hit.section_path),
    timestamp_start: sanitizeNullableLibraryMeta(hit.timestamp_start),
    timestamp_end: sanitizeNullableLibraryMeta(hit.timestamp_end),
    score: Number(normalizedScore.toFixed(4)),
    pin: {
      library_slug: lib.library_slug,
      snapshot_id: activeSnapshotId,
      object_sha256: hit.object_sha256,
      citation_id: hit.citation_id,
      doc_canonical_key: sanitizeLibraryMetaField(hit.doc_canonical_key),
      ...(safePubKey ? { publication_key: safePubKey } : {}),
      ...(safeRevId ? { revision_id: safeRevId } : {}),
      grant_epoch: lib.access_epoch,
    },
  };
}

function sanitizeCoverageNotice(c: LibraryCoverageNotice): LibraryCoverageNotice {
  const safeNearest = c.nearest_available
    ? c.nearest_available.map((v) => sanitizeLibraryMetaField(v)).filter(Boolean)
    : undefined;
  const safeScans = c.scan_refs
    ? c.scan_refs.map((v) => sanitizeLibraryMetaField(v)).filter(Boolean)
    : undefined;
  return {
    ...c,
    message: sanitizeLibraryMetaField(c.message),
    ...(safeNearest && safeNearest.length > 0 ? { nearest_available: safeNearest } : {}),
    ...(safeScans && safeScans.length > 0 ? { scan_refs: safeScans } : {}),
  };
}

export async function searchAuthorizedLibraries(input: SearchLibrariesInput): Promise<LibraryEvidenceBundle> {
  if (input.libraries.length === 0) {
    return { groups: [], items: [], coverage: [], pins: [] };
  }

  const signals = buildBoundedFts5Query(input.query);
  const limitPerLib = Math.max(1, Math.min(20, input.limitPerLibrary ?? 5));
  const timeoutMs = input.timeoutMs ?? DEFAULT_LIBRARY_SEARCH_TIMEOUT_MS;
  const pinsByLib = new Map<string, LibraryPinToken[]>();
  for (const p of input.libraryPins ?? []) {
    const arr = pinsByLib.get(p.library_slug) ?? [];
    arr.push(p);
    pinsByLib.set(p.library_slug, arr);
  }

  const allItems: LibraryEvidenceItem[] = [];
  const allCoverage: LibraryCoverageNotice[] = [];
  const maybeRelated = new Set<string>();
  const degraded: Array<{ library_slug: string; reason: string; message: string }> = [];

  await Promise.all(input.libraries.map(async (lib) => {
    if (!lib.active_snapshot_id) {
      if (input.explicitScope) {
        degraded.push({
          library_slug: lib.library_slug,
          reason: 'library_index_unavailable',
          message: `Library "${lib.library_slug}" is not indexed on this Brain Host yet; run gbrain library index ${lib.library_slug}.`,
        });
      }
      return;
    }
    const libDir = resolveLibraryDir(input.gbrainHome, lib.library_id);
    let catalogDb;
    try {
      catalogDb = openLibraryCatalog(libDir, { readonly: true });
    } catch {
      // Multi-machine unindexed library on this host: skip silently on unscoped, degrade only on explicit scope
      if (input.explicitScope) {
        degraded.push({
          library_slug: lib.library_slug,
          reason: 'library_index_unavailable',
          message: `Library "${lib.library_slug}" is not indexed on this Brain Host yet; run gbrain library index ${lib.library_slug}.`,
        });
      }
      return;
    }

    try {
      const catState = readCatalogState(catalogDb);
      if (
        catState.library_id !== lib.library_id
        || catState.observed_disconnect_epoch !== lib.disconnect_epoch
        || !catState.active_snapshot_id
      ) {
        if (input.explicitScope) {
          degraded.push({
            library_slug: lib.library_slug,
            reason: 'library_index_unavailable',
            message: `Library "${lib.library_slug}" has no current local index snapshot; rebuild with gbrain library index ${lib.library_slug}.`,
          });
        }
        return;
      }

      const activeSnapPath = snapshotDbPath(libDir, catState.active_snapshot_id);
      if (!existsSync(activeSnapPath)) {
        if (input.explicitScope) {
          degraded.push({
            library_slug: lib.library_slug,
            reason: 'library_index_unavailable',
            message: `Active snapshot file missing for "${lib.library_slug}"; rebuild with gbrain library index ${lib.library_slug}.`,
          });
        }
        return;
      }

      const libPins = pinsByLib.get(lib.library_slug) ?? [];
      const libItems: LibraryEvidenceItem[] = [];

      // Clarification #2 (anti-substitution): if a companion pin explicitly locks a revision_id,
      // resolve strictly from catalog pin_records (NEVER silently substitute a newer refresh competitor!).
      // Unversioned pins (without revision_id) scope publication_key without suppressing general FTS search.
      const revisionPins = libPins.filter((p) => Boolean(p.revision_id)).slice(0, Math.min(limitPerLib, 20));
      const pubScopedPin = libPins.find((p) => Boolean(p.publication_key) && !p.revision_id);

      if (revisionPins.length > 0) {
        const pinLoopDeadlineAt = Date.now() + SEARCH_CHILD_START_TIMEOUT_MS + timeoutMs;
        let searchedMs = 0;
        for (const pin of revisionPins) {
          const remainingMs = Math.min(timeoutMs - searchedMs, pinLoopDeadlineAt - Date.now());
          if (remainingMs <= 0) {
            degraded.push({
              library_slug: lib.library_slug,
              reason: 'library_deadline_exceeded',
              message: `Pinned lookup on "${lib.library_slug}" exceeded ${timeoutMs}ms deadline.`,
            });
            break;
          }
          const exactPinRow = pin.citation_id
            ? lookupPinByCitationId(catalogDb, pin.citation_id, pin.snapshot_id)
            : lookupPinBySnapshotAndRevision(catalogDb, {
                snapshotId: pin.snapshot_id,
                objectSha256: pin.object_sha256,
                revisionId: pin.revision_id,
                docCanonicalKey: pin.doc_canonical_key,
              })[0] ?? null;

          if (exactPinRow) {
            let excerptBody = `Pinned reference record: ${exactPinRow.title} (revision ${exactPinRow.revision_id ?? 'pinned'})`;
            const pinnedSnapPath = snapshotDbPath(libDir, exactPinRow.snapshot_id);
            if (existsSync(pinnedSnapPath)) {
              try {
                const titleFallbackFts = buildBoundedFts5Query(exactPinRow.title).sanitizedFtsQuery;
                const pinQueryArgs = {
                  ftsQuery: signals.sanitizedFtsQuery || titleFallbackFts || 'ref',
                  limit: 10,
                };
                const pinnedStart = Date.now();
                const isolated = input.isolateSubprocess
                  ? await runIsolatedSnapshotFts(pinnedSnapPath, pinQueryArgs, Math.max(10, remainingMs))
                  : null;
                const pinnedRes = isolated?.result ?? executeSnapshotFtsQuerySync({ snapshotDbPath: pinnedSnapPath, ...pinQueryArgs });
                searchedMs += isolated?.searchMs ?? Date.now() - pinnedStart;
                const match = pinnedRes.hits.find((h) => h.citation_id === exactPinRow.citation_id);
                if (match) excerptBody = match.snippet_text || match.body.slice(0, 400);
              } catch {
                // Keep pin metadata summary cleanly
              }
            }
            libItems.push(pinRowToEvidenceItem(exactPinRow, lib, catState.active_snapshot_id, excerptBody, pin.snapshot_id));
          }
        }
        const pinManifest = readCatalogManifest(catalogDb);
        const pinDecl: LibraryCoverageDeclarations = pinManifest?.coverage_declarations ?? { inventory_complete: false };
        const pinCov = classifyLibraryCoverage({
          librarySlug: lib.library_slug,
          declarations: pinDecl,
          since: input.since ?? null,
          until: input.until ?? null,
          matchedItems: libItems,
          explicitScope: true,
        });
        allItems.push(...libItems);
        // A pinned lookup runs no full-text search, so it can never report a completed one.
        allCoverage.push(...pinCov.filter((c) => c.state !== 'searched_no_match'));
        return;
      }

      // General bounded body search on active snapshot (Clarification #3)
      let childRes: SearchChildResult;
      try {
        const queryArgs = {
          ftsQuery: signals.sanitizedFtsQuery,
          rawQuery: input.query,
          explicitScope: input.explicitScope || libPins.length > 0,
          since: input.since ?? null,
          until: input.until ?? null,
          publicationKey: pubScopedPin?.publication_key ?? null,
          limit: limitPerLib * 3,
        };
        childRes = input.isolateSubprocess
          ? (await runIsolatedSnapshotFts(activeSnapPath, queryArgs, timeoutMs)).result
          : executeSnapshotFtsQuerySync({ snapshotDbPath: activeSnapPath, ...queryArgs });
      } catch (err) {
        const code = (err as { code?: string })?.code === 'library_deadline_exceeded'
          ? 'library_deadline_exceeded'
          : 'library_index_unavailable';
        // A timed-out search is reported even when nobody named a library: silence would read as "the library has nothing".
        if (input.explicitScope || libPins.length > 0 || code === 'library_deadline_exceeded') {
          degraded.push({
            library_slug: lib.library_slug,
            reason: code,
            message: (err as Error).message,
          });
        }
        return;
      }

      const manifest = readCatalogManifest(catalogDb);
      const declarations: LibraryCoverageDeclarations = childRes.declarationsJson
        ? (JSON.parse(childRes.declarationsJson) as LibraryCoverageDeclarations)
        : manifest?.coverage_declarations ?? { inventory_complete: false };

      for (const hit of childRes.hits) {
        if (libItems.length >= limitPerLib) break;
        const rel = hit.relevance ?? evaluateLibraryRelevance(
          signals,
          { title: hit.title, body: hit.body, bm25Rank: hit.bm25_rank },
          { explicitScope: input.explicitScope || libPins.length > 0 },
        );
        if (!rel.passed) continue;
        if (hit.by_chance) {
          maybeRelated.add(lib.library_slug);
          continue;
        }

        libItems.push(hitToEvidenceItem(hit, lib, catState.active_snapshot_id, rel.normalizedScore));
      }

      const covNotices = classifyLibraryCoverage({
        librarySlug: lib.library_slug,
        declarations,
        since: input.since ?? null,
        until: input.until ?? null,
        matchedItems: libItems,
        inWindowIncompleteOcrDocs: childRes.inWindowIncompleteOcr,
        ...(childRes.unverifiedInScope ? { unverifiedInScope: childRes.unverifiedInScope } : {}),
        ...(childRes.inconclusive ? { inconclusive: childRes.inconclusive } : {}),
        explicitScope: input.explicitScope || libPins.length > 0,
      });

      if (libItems.length > 0) maybeRelated.delete(lib.library_slug);
      allItems.push(...libItems);
      allCoverage.push(...covNotices);
    } finally {
      catalogDb.close();
    }
  }));

  // D3 Layer 2: Pre-delivery in-flight revocation check BEFORE emitting any item, pin, count, or notice!
  let finalItems = allItems;
  let finalCoverage = allCoverage;
  let finalDegraded = degraded;
  let finalMaybeRelated = [...maybeRelated].sort();
  if (input.recheckAuthorizedSlugs) {
    const stillAllowed = await input.recheckAuthorizedSlugs();
    finalItems = allItems.filter((it) => stillAllowed.has(it.library_slug));
    finalCoverage = allCoverage.filter((c) => stillAllowed.has(c.library_slug));
    finalDegraded = degraded.filter((d) => stillAllowed.has(d.library_slug));
    finalMaybeRelated = finalMaybeRelated.filter((slug) => stillAllowed.has(slug));
  }

  // Group items by adapter-driven evidence_group_label (D2)
  const groupMap = new Map<string, { label: string; count: number; libs: Set<string>; hasOcr: boolean }>();
  for (const it of finalItems) {
    const existing = groupMap.get(it.evidence_group);
    if (existing) {
      existing.count++;
      existing.libs.add(it.library_slug);
      if (it.ocr_status !== 'not_applicable') existing.hasOcr = true;
    } else {
      groupMap.set(it.evidence_group, {
        label: it.evidence_group_label,
        count: 1,
        libs: new Set([it.library_slug]),
        hasOcr: it.ocr_status !== 'not_applicable',
      });
    }
  }

  const groups: LibraryEvidenceGroup[] = [...groupMap.entries()].map(([key, g]) => ({
    evidence_group: key,
    label: g.label,
    item_count: g.count,
    libraries: [...g.libs].sort(),
    ...(g.hasOcr ? { caveat: 'Contemporary OCR source; verify critical details against scan_ref.' } : {}),
  }));

  const sanitizedCoverage: LibraryCoverageNotice[] = finalCoverage.map(sanitizeCoverageNotice);
  const sanitizedDegraded = finalDegraded.map((d) => ({
    ...d,
    message: sanitizeLibraryMetaField(d.message),
  }));

  const pins = finalItems.map((it) => it.pin);
  return {
    groups,
    items: finalItems,
    coverage: sanitizedCoverage,
    pins,
    ...(sanitizedDegraded.length > 0 ? { degraded: sanitizedDegraded } : {}),
    ...(finalMaybeRelated.length > 0 ? { maybe_related: finalMaybeRelated } : {}),
  };
}
