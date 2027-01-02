/**
 * ingest.ts — the transcripts-import core (cathedral-4).
 *
 * Engine-facing, CLI-free: `gbrain transcripts ingest` parses flags and
 * calls runTranscriptsIngest; e2e tests call it directly. Pipeline per
 * session (ATOMICITY = SESSION, never file — a multi-session file commits
 * the sessions that pass and skips the ones that fail; idempotent re-runs
 * complete the rest):
 *
 *   detect → adapter.parse (AsyncGenerator, per-session) → since/limit
 *   filters → redactSession (fail-closed) → renderSessionParts →
 *   importFromContent per part (embed OFF unless opted in) →
 *   putRawData(baseSlug) → stale-part reconciliation (delete parts past the
 *   rendered count).
 *
 * Layout (Wave B): the stored pages decide how a session renders
 * (`storedTranscriptLayout`). A session with no split pages is one page
 * under the page ceiling; a session already split keeps its parts and their
 * grouping. Nothing merges a split session implicitly.
 *
 * Error taxonomy:
 *   - per-FILE: unreadable / unknown format / symlink → counted, run continues.
 *   - per-SESSION: every failure `classifyItemFailure` calls the item's
 *     (a coordinator refusal, an oversize part, an encoding error) is
 *     recorded on the session with its typed code; the file continues.
 *   - PENDING: a part whose write the coordinator accepted but has not
 *     published within the wait is a pending session: never an error, never
 *     imported, and it keeps the scan unclean. Its request id is derived from
 *     the source, slug, revision and content, so a rerun waits on the same
 *     write instead of admitting a duplicate; a write that ended without
 *     committing is retried under the next attempt's id.
 *   - RUN-LEVEL: run-scoped failures (connection lost, a failed transaction,
 *     the writer unavailable, an abort) stop the run unchanged, and so does
 *     the ItemRun breaker (`item_failures_systemic`) when most sessions fail.
 *
 * Watermark: the RESULT carries `cleanScan` (no errors anywhere, no limit
 * truncation) + `maxSessionTs`; the COMMAND advances the `--since last`
 * checkpoint only on a clean scan — a truncated or partially-failed run
 * must never skip work permanently.
 */

import { IMPORTER_INGESTED_VIA, importerWroteLiveTextSql } from './importer-provenance.ts';
import type { BrainEngine } from '../engine.ts';
import { randomUUID } from 'node:crypto';
import { importFromContent } from '../import-file.ts';
import { opError, type OperationContext } from '../ops/contract.ts';
import { parseMarkdown } from '../markdown.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';
import { initializeLocalPersistence, pendingAwareResponse, requestPrincipalForContext, submitPageMutation } from '../persistence/page-mutations.ts';
import { waitForWrite } from '../persistence/service.ts';
import { isTerminal, type WriteRequest } from '../persistence/model.ts';
import { clientRequestUuid } from '../persistence/preconditions.ts';
import { digest } from '../persistence/digest.ts';
import { classifyItemFailure, ItemRun } from '../item-failure.ts';
import { mayHaveLibrary } from '../engine-sql/libraries.ts';
import { showedPrivateNotes } from '../context/private-notes-mark.ts';
import { TOOL_RESULTS_MISSING } from '../libraries/session-mark.ts';
import { unchangedPutPage } from '../persistence/put-page-screen.ts';
import { strictest } from '../connectors/owner-labels.ts';
import { deletedPageOfChat, purgedCopyOfChat, purgedPageOfChat } from '../connectors/purged-item.ts';
import { keepLeftOutLabels } from '../persistence/label-edit.ts';
import { SPEAKER_OWNER_KEY, sourceSpeakerOwnerStamp, type SpeakerOwnerStamp } from '../identity/speaker-owner.ts';
import { canonicalJson } from '../remediation-step.ts';
import { isDeepStrictEqual } from 'node:util';
import { turnFinder } from './same-conversation.ts';
import { fileHasTimes, TRANSCRIPT_PROVIDER_ERROR, TRANSCRIPT_PROVIDER_RE, transcriptFullId, type FileDiagnostics, type ParsedSession, type TranscriptAdapter, type TranscriptFormat, type TranscriptMessage } from './types.ts';
import { isCodexGuardianIncluded } from './codex.ts';
import { detectAdapter, type DetectResult } from './detect.ts';
import {
  loadImportRedactionPatterns,
  MESSAGE_ANCHOR_RE,
  onlyMessages,
  PAGE_CEILING_FILL,
  PART_TARGET_BYTES,
  redactSession,
  renderPartContent,
  renderSessionParts,
  transcriptPartId,
  TRANSCRIPT_TITLE_MAX_CHARS,
  type RedactedSession,
  type RenderedPart,
  type RenderSessionResult,
  type TranscriptLayout,
  withSavedSpeakers,
} from './render.ts';
import { redactAgain } from './known-secrets.ts';
import { keepAddedText, type SavedTurn } from './saved-page.ts';
import { findConversation, hasOlderExports, MAYBE_SAME, ownerDecides, readKnownConversations, type KnownConversation, type KnownConversations, type PageRef } from './known-conversations.ts';
import { goneFrom, keepSavedTurns, readSavedTurns, turnOf } from './saved-turns.ts';
import { readPageBodyPolicy } from '../page-body/limits.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';
import { effectiveBytesBlock } from '../import-screen.ts';
import { RECONCILE_SAFETY_KEYS } from '../persistence/reconcile-safety.ts';
import { ATOMS_SCAN_HASH_KEY, contentHash } from '../utils.ts';

export interface IngestActivePack {
  page_types: ReadonlyArray<{ name: string; path_prefixes: ReadonlyArray<string> }>;
}

export interface TranscriptsIngestOpts {
  /** Files to import (post-glob, pre-detection). */
  paths: string[];
  /** Explicit format wins over detection. */
  format?: TranscriptFormat;
  provider?: string;
  /** Per-file format harness discovery already established; used when no explicit format is set. */
  discoveredFormats?: ReadonlyMap<string, TranscriptFormat>;
  /** Parse + redact + render + report; ZERO engine writes. */
  dryRun?: boolean;
  /** Max sessions imported this run (session granularity; truncation ⇒ not a clean scan). */
  limit?: number;
  /** Only sessions whose LAST message is strictly newer than this ISO. */
  sinceIso?: string;
  /** Resolved source id — threads through import, raw-data, reconciliation. */
  sourceId: string;
  /** Embedding opt-in (default OFF: bulk imports defer to the embed backfill). */
  embed?: boolean;
  /**
   * gbrain#4149: explicit byte-cap OVERRIDE threaded to every adapter's
   * parse. Undefined = each adapter keeps its own format-specific default
   * (Hermes 512MB store guard, 50MB jsonl cap, ...) — the override exists
   * for legitimate oversized stores, not to replace the defaults.
   */
  maxBytes?: number;
  activePack?: IngestActivePack;
  /**
   * The CLI's trusted-local operation context. On a writer-claimed brain each
   * rendered part is submitted as a `put_page` write request through it; the
   * direct importer is refused there. Without it the direct importer runs.
   */
  context?: OperationContext;
  /** Leave out a session whose page was deleted from this source, for a caller nobody asked to bring one back. Off: an import saves it again. */
  leaveOutDeleted?: boolean;
  /** #12830: opt in to importing Codex guardian_review approval rollouts (skipped by default). */
  includeGuardian?: boolean;
  /** The chats that other programs' pages already hold, when the caller has read them (known-conversations.ts). */
  known?: KnownConversations;
  /** Chats to save on a page of their own although an older page looks like them. */
  asNew?: readonly string[];
  /** Test seam for the redaction user-pattern file. */
  userPatternsPath?: string;
  /** Adapter registry override (tests). */
  adapters?: TranscriptAdapter[];
  /** Called once per processed file (progress ticks). */
  onFileDone?: (done: number, total: number, path: string) => void;
  /**
   * Called once per SESSION — the liveness signal for multi-session stores
   * (one hermes state.db can hold thousands of sessions between file ticks).
   */
  onSession?: (sessionId: string) => void;
}

export interface IngestSessionOutcome {
  sessionId: string;
  harness: string;
  baseSlug: string;
  parts: number;
  /** Per-part import statuses (dry-run: 'planned'; 'pending': accepted, not yet published). */
  statuses: Array<'imported' | 'skipped' | 'error' | 'planned' | 'pending'>;
  redactions: number;
  imperatives: number;
  /** Turns the saved page has and the chat file no longer does; the page keeps them (saved-turns.ts). */
  keptTurns?: number;
  error?: string;
  /** The typed code of `error` (classifyItemFailure). */
  code?: string;
  /** Request ids of accepted writes still publishing: the session lands on a later run without a new admission. */
  pending?: string[];
  /** C-19: a session with no timestamps is skipped (never fabricated), not errored. `purged`: its owner purged a page of it (`purgedSlug`), so nothing of it is written until the purge is taken back. */
  skipped?: 'no_timestamp' | 'purged' | 'deleted' | 'already_there' | typeof MAYBE_SAME;
  purgedSlug?: string;
  /** Where that page was, when it was in another source. */
  purgedSource?: string;
  title?: string;
  /** The page another program wrote for this chat: it holds all of it (`already_there`), lacks messages, which are on gbrain's own page (no `skipped`), or only looks like it (`maybe_same`). */
  olderPage?: PageRef;
  /** The sources of all the pages that hold something of it, which wasn't written again. */
  olderSources?: string[];
}

export interface IngestFileOutcome {
  path: string;
  format?: TranscriptFormat;
  sessions: IngestSessionOutcome[];
  skippedLines: number;
  drift: boolean;
  /** E-N4: assistant turns parsed with zero user turns (counted in driftFiles). */
  userTurnsMissing?: boolean;
  /** #6741: a Codex sub-agent rollout with no user turn by design (counted in subagentRollouts, not drift). */
  subagentRollout?: boolean;
  /** #12830: a Codex guardian_review approval rollout skipped by default (not drift; watermark advances cleanly). */
  guardianReviewSkipped?: boolean;
  /** Adapter degraded to a bounded read (e.g. codex head+tail) — part of the file was never scanned. */
  truncated: boolean;
  error?: string;
  /** The filesystem error code when the file could not be read (ENOENT, EACCES, ...). */
  errno?: string;
}

/** The per-file refusal: what was refused and the next step. Nothing of a refused file is imported; other files in the run are unaffected. */
function detectRefusal(detected: Extract<DetectResult, { ok: false }>): string {
  if (detected.reason === 'unknown_format') return `unknown format (tried: ${detected.tried.join(', ')}); pass an explicit format flag`;
  if (detected.reason === 'symlink') return 'symlink: transcript import never follows a symlink; pass the real file path instead. This file was not imported.';
  const errno = detected.errno ?? 'unknown error';
  const step = errno === 'ENOENT' ? 'the path does not exist; check it and retry'
    : errno === 'EACCES' || errno === 'EPERM' ? 'ask the file owner to grant read access, then retry this file with the same format'
    : 'retry this file once the filesystem error clears';
  return `unreadable (${errno}): ${step}. This file was not imported.`;
}

export interface TranscriptsIngestResult {
  files: IngestFileOutcome[];
  pages: { imported: number; skipped: number; errored: number; planned: number; pending: number };
  sessionsSeen: number;
  sessionsImported: number;
  sessionsFiltered: number;
  sessionsErrored: number;
  /** Sessions with an accepted write still publishing (not imported, not errored; the scan is not clean). */
  sessionsPending: number;
  /** Sessions with no timestamps at all: reported, not imported, not an error (C-19). */
  sessionsSkippedNoTimestamp: number;
  /** Sessions with a purged page: left out, not an error. */
  sessionsSkippedPurged?: number;
  /** Chats that a page another program wrote already holds whole; nothing is written for them. */
  sessionsAlreadyThere?: number;
  /** Chats of which a page another program wrote lacks messages: those were saved on a page of their own. */
  sessionsContinued?: number;
  /** Chats not saved until their owner decides (`OwnerDecides`). */
  sessionsUndecided?: number;
  /** Sessions whose page was deleted here, with `leaveOutDeleted`: left out, not an error. */
  sessionsSkippedDeleted?: number;
  redactions: number;
  imperatives: number;
  /** Turns kept on saved pages whose chat file no longer holds them (#13414). */
  keptTurns?: number;
  partsDeleted: number;
  driftFiles: number;
  /** Sessions whose log dropped turns without showing whether the user did; the turns are imported (#13408). */
  unclearRemovals?: number;
  /** #6741: Codex sub-agent rollouts with no user turns by design; understood, so they keep the scan clean. */
  subagentRollouts: number;
  /** #12830: Codex guardian_review approval rollouts skipped by default (cleanScan stays true). */
  guardianReviewSkipped?: number;
  /** Files whose adapter reported a truncated (partially-unscanned) read. */
  truncatedFiles: number;
  erroredFiles: number;
  /** EVERY slug the run touched — imported AND hash-skipped (--facts targets all). */
  slugsTouched: string[];
  /** True ⇔ no file/session errors and no limit truncation: watermark may advance. */
  cleanScan: boolean;
  /** Newest session last-message ISO seen (imported or filtered). */
  maxSessionTs: string;
}

/**
 * Session's last message timestamp, NORMALIZED to Z-form ISO ('' when none
 * carry one). Normalization matters because since/watermark comparisons are
 * lexicographic: an offset-form ISO (+07:00) string-sorts after a real-time
 * newer Z-form and would poison the watermark. UNPARSEABLE timestamps are
 * SKIPPED, never passed through — a single hostile/corrupt value like a
 * letter-leading string would otherwise become the watermark and since-filter
 * every real session forever.
 */
function lastMessageTs(messages: Array<{ timestamp: string }>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const raw = messages[i].timestamp;
    if (!raw) continue;
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) continue;
    return d.toISOString();
  }
  return '';
}

/** The older pages from another program, in other sources than `sourceId`, that hold chats of this import whole or in part. */
export const onOlderPagesElsewhere = (r: Pick<TranscriptsIngestResult, 'files'>, sourceId: string): PageRef[] =>
  r.files.flatMap(f => f.sessions).flatMap(s => s.olderPage && !ownerDecides(s.code) && s.olderPage.source_id !== sourceId ? [s.olderPage] : []);

export async function runTranscriptsIngest(
  engine: BrainEngine,
  opts: TranscriptsIngestOpts,
): Promise<TranscriptsIngestResult> {
  if (opts.provider !== undefined && !TRANSCRIPT_PROVIDER_RE.test(opts.provider)) {
    throw new Error(TRANSCRIPT_PROVIDER_ERROR);
  }
  const result: TranscriptsIngestResult = {
    files: [],
    pages: { imported: 0, skipped: 0, errored: 0, planned: 0, pending: 0 },
    sessionsSeen: 0,
    sessionsImported: 0,
    sessionsFiltered: 0,
    sessionsErrored: 0,
    sessionsPending: 0,
    sessionsSkippedNoTimestamp: 0,
    redactions: 0,
    imperatives: 0,
    partsDeleted: 0,
    driftFiles: 0,
    subagentRollouts: 0,
    guardianReviewSkipped: 0,
    truncatedFiles: 0,
    erroredFiles: 0,
    slugsTouched: [],
    cleanScan: true,
    maxSessionTs: '',
  };
  let limitTruncated = false;

  // Redaction patterns compile ONCE per run — loadPatterns re-reads and
  // recompiles the pattern file on every call, which a bulk import would
  // otherwise repeat thousands of times.
  const redactionPatterns = loadImportRedactionPatterns(opts.userPatternsPath);
  const coordinator = !opts.dryRun && opts.context && await managedPersistenceEnabled(engine) ? opts.context : null;
  const items = new ItemRun('transcripts.ingest_session');
  // Read with the first session that renders. A dry run doesn't look at stored pages: it plans every session as a
  // new one-page session at the default ceiling.
  let pageCeiling: number | undefined;
  let ownerStamp: SpeakerOwnerStamp | null | undefined;
  let known = opts.known;

  const includeGuardian = opts.includeGuardian ?? await isCodexGuardianIncluded(engine);
  const total = opts.paths.length;
  let done = 0;
  let newWorkSessions = 0;

  for (const path of opts.paths) {
    if (limitTruncated) break;
    const fileOutcome: IngestFileOutcome = {
      path,
      sessions: [],
      skippedLines: 0,
      drift: false,
      truncated: false,
    };
    result.files.push(fileOutcome);

    const detected = detectAdapter(path, {
      explicitFormat: opts.format ?? opts.discoveredFormats?.get(path),
      adapters: opts.adapters,
    });
    if (!detected.ok) {
      fileOutcome.error = detectRefusal(detected);
      if (detected.errno) fileOutcome.errno = detected.errno;
      result.erroredFiles++;
      result.cleanScan = false;
      done++;
      opts.onFileDone?.(done, total, path);
      continue;
    }
    fileOutcome.format = detected.adapter.format;

    // gbrain#4149 / #12830: thread explicit parse overrides; omit opts when unset
    // so adapters keep their native defaults.
    const parseOpts = opts.maxBytes != null || includeGuardian
      ? { ...(opts.maxBytes != null ? { maxBytes: opts.maxBytes } : {}), ...(includeGuardian ? { includeGuardian: true } : {}) }
      : undefined;
    const gen = parseOpts ? detected.adapter.parse(path, parseOpts) : detected.adapter.parse(path);
    let privateNotes: boolean | undefined;
    try {
      let step = await gen.next();
      while (!step.done) {
        if (limitTruncated) {
          // Stop consuming; the generator's finally blocks clean up.
          await gen.return?.(undefined as never);
          break;
        }
        const session = step.value;
        // #12714: a page belongs to one file of a session, so from here on a resumed file goes by its own id.
        if (session.meta.segmentId) session.meta = { ...session.meta, sessionId: session.meta.segmentId };
        if (privateNotes ??= showedPrivateNotes(session.meta.harness, path)) session.meta = { ...session.meta, privateNotes: true };
        result.sessionsSeen++;
        opts.onSession?.(session.unchecked?.safeId ?? session.meta.sessionId);
        if ((session.meta.raw as { unclear_removals?: number } | undefined)?.unclear_removals) result.unclearRemovals = (result.unclearRemovals ?? 0) + 1;
        const lastTs = lastMessageTs(session.messages);
        if (lastTs && lastTs > result.maxSessionTs) result.maxSessionTs = lastTs;

        if (opts.sinceIso && lastTs && lastTs <= opts.sinceIso) {
          result.sessionsFiltered++;
          step = await gen.next();
          continue;
        }
        // The limit counts NEW WORK only (sessions with a non-skipped part).
        // Counting hash-skipped re-scans would make batched backfill loop
        // over the same already-imported prefix forever: every run would
        // burn the limit on free re-scans and truncate before new sessions.
        if (opts.limit !== undefined && newWorkSessions >= opts.limit) {
          limitTruncated = true;
          result.cleanScan = false;
          await gen.return?.(undefined as never);
          break;
        }

        const outcome: IngestSessionOutcome = {
          sessionId: session.unchecked?.safeId ?? session.meta.sessionId,
          harness: opts.provider ?? session.meta.harness,
          baseSlug: '',
          parts: 0,
          statuses: [],
          redactions: 0,
          imperatives: 0,
        };
        fileOutcome.sessions.push(outcome);

        // C-19: a session with no timestamps can never render (provenance is
        // never fabricated), so retrying it is pointless; report the skip and
        // keep the scan clean instead of freezing the --since checkpoint.
        if (!session.meta.startedAt && !session.messages.some(m => m.timestamp)) {
          outcome.skipped = 'no_timestamp';
          result.sessionsSkippedNoTimestamp++;
          step = await gen.next();
          continue;
        }

        const partId = transcriptPartId(session.meta, 1, opts.provider);
        const purgedSlug = opts.dryRun ? null : await purgedPageOfChat(engine, opts.sourceId ?? 'default', partId);
        const purged = purgedSlug ? { slug: purgedSlug, source_id: opts.sourceId ?? 'default' }
          : opts.dryRun || opts.provider || !hasOlderExports(session.meta.harness) ? null : await purgedCopyOfChat(engine, opts.sourceId ?? 'default', partId, session.meta.sessionId);
        if (purged) {
          Object.assign(outcome, { skipped: 'purged', code: 'purged_content', purgedSlug: purged.slug, ...(purged.source_id === (opts.sourceId ?? 'default') ? {} : { purgedSource: purged.source_id }) });
          result.sessionsSkippedPurged = (result.sessionsSkippedPurged ?? 0) + 1;
          step = await gen.next();
          continue;
        }

        if (opts.leaveOutDeleted && !opts.dryRun && await deletedPageOfChat(engine, opts.sourceId ?? 'default', transcriptPartId(session.meta, 1, opts.provider))) {
          outcome.skipped = 'deleted';
          result.sessionsSkippedDeleted = (result.sessionsSkippedDeleted ?? 0) + 1;
          step = await gen.next();
          continue;
        }

        // Asked again each time: a library can be attached while a long import runs.
        if (session.unchecked && (session.unchecked.always || await mayHaveLibrary(engine))) {
          outcome.error = "not saved: the file doesn't show clearly what a gbrain tool returned, so gbrain can't check the conversation for text from a reference library";
          outcome.code = TOOL_RESULTS_MISSING;
          result.sessionsErrored++;
          result.cleanScan = false;
          step = await gen.next();
          continue;
        }

        try {
          const redact = (s: ParsedSession) => redactSession(s, { userPatternsPath: opts.userPatternsPath, patterns: redactionPatterns });
          pageCeiling ??= opts.dryRun ? Math.floor(PAGE_MAX_BYTES * PAGE_CEILING_FILL) : await transcriptPageCeiling(engine);
          const stored = opts.dryRun
            ? { layout: 'single' as const, partTargetBytes: pageCeiling, existingSlug: null, savedSlug: null, titleOverCap: false, unmarked: false, rest: false }
            : await storedTranscriptLayout(engine, opts.sourceId ?? 'default', session.meta, pageCeiling, opts.provider);
          const savedTurns = async () => (stored.savedSlug ? (await readSavedTurns(engine, opts.sourceId ?? 'default', stored.savedSlug, transcriptPartId(session.meta, 1, opts.provider).slice(0, -1), [], [], { undated: !fileHasTimes(session) }))?.turns ?? [] : []);
          const secrets = opts.dryRun ? null : await redactAgain(engine, { lane: 'import', sourceId: opts.sourceId ?? 'default', harness: opts.provider ?? session.meta.harness, id: transcriptFullId(session.meta.sessionId, opts.provider) },
            session, redact, { write: true, pages: async () => [await savedTurns()], whole: async redacted => goneFrom(await savedTurns(), redacted.session.messages, fileHasTimes(session)).gone.every(gone => !gone) });
          let redacted = secrets?.redacted ?? redact(session);
          const saved = stored.savedSlug ? await readSavedTurns(engine, opts.sourceId ?? 'default', stored.savedSlug, transcriptPartId(session.meta, 1, opts.provider).slice(0, -1), redacted.session.messages, session.messages, { undated: !fileHasTimes(session) }) : null;
          outcome.redactions = redacted.redactionCount;
          const kept = saved && secrets && keepSavedTurns(saved, session, redacted, redact, { explains: secrets.explains });
          if (kept) {
            redacted = kept.redacted;
            if (kept.kept) outcome.keptTurns = kept.kept;
          }
          outcome.imperatives = redacted.imperativesFlagged;
          let older: Extract<KnownConversation, { state: 'same' | 'continued' }> | null = null;
          if ((!saved || stored.rest) && hasOlderExports(session.meta.harness) && !opts.provider && !opts.asNew?.includes(session.meta.sessionId) && (!opts.context || opts.context.remote === false)
            && !(opts.dryRun && await savedWhole(engine, opts.sourceId ?? 'default', session.meta, pageCeiling))) {
            const found = await findConversation(engine, known ??= await readKnownConversations(engine), opts.sourceId ?? 'default', session, redacted);
            // With a page of its own already, a page that only looks like the chat changes nothing.
            if (found && found.state !== MAYBE_SAME) older = found;
            if (found) Object.assign(outcome, { olderPage: found.page, ...(older ? { olderSources: older.sources } : {}), ...(redacted.session.meta.title ? { title: redacted.session.meta.title } : {}) });
            // Everything a page of its own has is on the older ones now too: it stays as it is.
            const settled = !!saved && !!older && !messagesToKeep(redacted, older.missing, saved.turns, kept?.origin).includes(true);
            if (found && (settled || !saved && found.state !== 'continued')) {
              Object.assign(outcome, found.state === MAYBE_SAME ? { skipped: MAYBE_SAME, code: MAYBE_SAME } : { skipped: 'already_there' }, { baseSlug: found.page.slug });
              if (found.state === MAYBE_SAME) result.sessionsUndecided = (result.sessionsUndecided ?? 0) + 1;
              else result.sessionsAlreadyThere = (result.sessionsAlreadyThere ?? 0) + 1;
              items.succeed();
              step = await gen.next();
              continue;
            }
          }
          const keep = older && messagesToKeep(redacted, older.missing, saved?.turns ?? [], kept?.origin);
          const rest = older && keep?.includes(false) ? older : null;
          if (rest) redacted = onlyMessages(redacted, keep!);
          if (ownerStamp === undefined) ownerStamp = opts.dryRun ? { member: null } : await sourceSpeakerOwnerStamp(engine, opts.sourceId ?? 'default');
          const renderOpts = { sourcePath: session.meta.sourcePath ?? path, layout: stored.layout, partTargetBytes: stored.partTargetBytes, existing: stored.titleOverCap, provider: opts.provider, rest: !!rest,
            ...(stored.unmarked || !ownerStamp ? {} : { owner: ownerStamp }) };
          const rendered = renderSessionParts(redacted, renderOpts);
          if (!opts.dryRun) await refusePurgedSession(engine, opts.sourceId ?? 'default', redacted, renderOpts);
          if (stored.existingSlug) adoptExistingBaseSlug(rendered, stored.existingSlug);
          outcome.baseSlug = rendered.baseSlug;
          outcome.parts = rendered.parts.length;

          if (opts.dryRun) {
            outcome.statuses = rendered.parts.map(() => 'planned' as const);
            result.pages.planned += rendered.parts.length;
            // #4762: a planned session is new work too, so the --limit gate
            // above truncates the preview like the real run. A dry run cannot
            // see hash-skips or a stored split layout (no engine reads), so `--dry-run --limit N` shows
            // the first N eligible sessions — an upper bound on what the write
            // path would import.
            newWorkSessions++;
          } else if (await importSession(engine, opts, { coordinator, items, path, session, redacted, rendered, rest: rest && { page: rest.page, labels: rest.labels }, wasRest: stored.rest, savedSlug: stored.savedSlug, outcome, result })) {
            newWorkSessions++;
          }
          if (outcome.pending) {
            result.sessionsPending++;
            result.cleanScan = false;
          } else {
            items.succeed();
            if (rest && outcome.statuses.every(status => status === 'skipped')) result.sessionsAlreadyThere = (result.sessionsAlreadyThere ?? 0) + 1;
            else if (rest) result.sessionsContinued = (result.sessionsContinued ?? 0) + 1;
            result.sessionsImported++;
            result.redactions += outcome.redactions;
            result.imperatives += outcome.imperatives;
            if (outcome.keptTurns) result.keptTurns = (result.keptTurns ?? 0) + outcome.keptTurns;
          }
        } catch (err) {
          // Run-scoped failures and a tripped breaker leave through here unchanged.
          const failure = items.fail(session.meta.sessionId, err);
          if (failure.scope === 'pending') {
            (outcome.pending ??= []).push(failure.requestId!);
            result.sessionsPending++;
          } else {
            outcome.error = failure.message;
            outcome.code = failure.code;
            result.sessionsErrored++;
          }
          result.cleanScan = false;
        }

        step = await gen.next();
      }
      if (step.done && step.value) applyFileDiagnostics(step.value, fileOutcome, result);
    } catch (err) {
      if (classifyItemFailure(err).scope === 'run') throw err;
      fileOutcome.error = err instanceof Error ? err.message : String(err);
      result.erroredFiles++;
      result.cleanScan = false;
    }

    done++;
    opts.onFileDone?.(done, total, path);
  }

  if (opts.dryRun) result.cleanScan = false; // dry-runs never advance watermarks
  return result;
}

/**
 * Before pages are written without an owner marker their stored copies carry: a page stored in segments reuses the facts
 * of windows whose text is unchanged, and the owner label is not in that text. Dropping the reuse records makes the next
 * extraction take the facts off the owner. A page a coordinator writes is extracted whole and keeps no such records.
 */
export async function releaseOwnerFacts(engine: BrainEngine, sourceId: string, parts: ReadonlyArray<{ slug: string; frontmatter: Record<string, unknown> }>): Promise<void> {
  const unmarked = parts.filter(p => !p.frontmatter[SPEAKER_OWNER_KEY]).map(p => p.slug);
  if (!unmarked.length) return;
  const rows = await engine.executeRaw<{ id: number }>(
    `SELECT id FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL AND (frontmatter->'${SPEAKER_OWNER_KEY}') IS NOT NULL`, [sourceId, unmarked]);
  for (const { id } of rows) await engine.retireSegmentDerivations(id, [], { kind: 'conversation_facts' });
}

/** The purge record the first of these pages would meet, when the owner purged its exact content from this source. */
async function purgedPart(engine: BrainEngine, sourceId: string, parts: readonly RenderedPart[], sourceKind: string): Promise<{ slug: string } | undefined> {
  // A managed brain writes the first import's provenance into the page's header, and its purge record is the hash of that page.
  const hashes = parts.flatMap(p => {
    const page = parseMarkdown(p.content, p.slug);
    return [contentHash(page), contentHash({ ...page, frontmatter: { ...page.frontmatter, source_kind: sourceKind, ingested_via: IMPORTER_INGESTED_VIA } })];
  });
  return (await engine.executeRaw<{ slug: string }>('SELECT slug FROM page_purges WHERE source_id = $1 AND content_hash = ANY($2::text[]) LIMIT 1', [sourceId, hashes]))[0];
}

/**
 * #5575: a purge blocks a page by its content, and other speaker labels are other content. A session whose labels changed
 * with #12768 or #12725 is refused when the page it was saved as was purged, as an unchanged one is.
 */
async function refusePurgedSession(engine: BrainEngine, sourceId: string, redacted: RedactedSession, renderOpts: Parameters<typeof renderSessionParts>[1]): Promise<void> {
  const session = withSavedSpeakers(redacted.session);
  if (!session) return;
  const purged = await purgedPart(engine, sourceId, renderSessionParts({ ...redacted, session }, renderOpts).parts, `transcript:${renderOpts?.provider ?? session.meta.harness}`);
  if (purged) throw opError('purged_content', `purged_content: ${purged.slug} was purged from this source and cannot be saved again.`,
    `Leave it out, or run gbrain pages unpurge ${purged.slug} to allow it again.`);
}

/** From this length on a saved turn is known by its beginning: of a longer message (an answer that was still being written, or one in several blocks). */
const BEGINNING = 20;

/** Which messages go onto gbrain's own page: those no other page holds, and those already on it, so that none ever moves. */
function messagesToKeep(redacted: RedactedSession, missing: readonly boolean[], onPage: readonly SavedTurn[], origin?: readonly number[]): boolean[] {
  const left = new Map<string, number>(), keyOf = (turn: SavedTurn) => `${turn.label}\u0000${turn.text}`;
  for (const turn of onPage) left.set(keyOf(turn), (left.get(keyOf(turn)) ?? 0) + 1);
  const find = turnFinder(onPage, BEGINNING);
  const begun = (m: TranscriptMessage) => { const turn = turnOf(m, m.text); return find(turn.text, one => one.label === turn.label && one.text !== turn.text) !== null; };
  const keep = missing.map((lacks, i) => lacks || origin?.[i] === -1 || begun(redacted.session.messages[i]!)), keys = redacted.session.messages.map(m => keyOf(turnOf(m, m.text)));
  const counts = (i: number) => { const n = left.get(keys[i]!) ?? 0; left.set(keys[i]!, n - 1); return n > 0; };
  keep.forEach((kept, i) => { if (kept) counts(i); });
  for (let i = keep.length - 1; i >= 0; i--) if (!keep[i]) keep[i] = counts(i);
  return keep;
}

/** gbrain's own page of the chat is there and holds all of it. */
async function savedWhole(engine: BrainEngine, sourceId: string, meta: ParsedSession['meta'], pageCeiling: number): Promise<boolean> {
  const stored = await storedTranscriptLayout(engine, sourceId, meta, pageCeiling);
  return !!stored.savedSlug && !stored.rest;
}

const REST_NOTE = /^The other messages of this conversation are on (?:\[\[[^\]\n]+\]\]|a page in another source|another page)\.$/;
/** The line above the first message of a page that holds only part of a chat. It names no page that lies in another source, or that is private while this one isn't. */
const restNote = (page: PageRef, sourceId: string, named: boolean) => `The other messages of this conversation are on ${page.source_id !== sourceId ? 'a page in another source' : named ? `[[${page.slug}]]` : 'another page'}.`;

/** Puts the note on the first page; what an earlier run wrote there came along with the text above the first message. */
function setRestNote(parts: readonly RenderedPart[], note: string | null): void {
  for (const part of parts) {
    const lines = part.body.split('\n'), first = lines.findIndex(line => MESSAGE_ANCHOR_RE.test(line));
    const above = lines.slice(0, first).filter(line => !REST_NOTE.test(line)).join('\n').trim();
    const body = [note && part === parts[0] ? note : '', above, lines.slice(first).join('\n')].filter(Boolean).join('\n\n');
    if (body === part.body) continue;
    part.body = body;
    part.content = renderPartContent(part.frontmatter, body);
  }
}

/**
 * Writes one rendered session: every part (through the coordinator or the
 * direct importer), then the session's raw metadata and its stale
 * higher-numbered parts. A part the coordinator accepted but has not
 * published leaves the session pending while its other parts still go; the
 * metadata and the reconciliation wait for a run where every part landed.
 * Returns whether the session was new work (a part that was not skipped).
 */
async function importSession(engine: BrainEngine, opts: TranscriptsIngestOpts, run: {
  coordinator: OperationContext | null; items: ItemRun; path: string; session: ParsedSession; redacted: RedactedSession;
  rendered: RenderSessionResult; rest: { page: PageRef; labels: Record<string, unknown> } | null; wasRest: boolean; savedSlug: string | null; outcome: IngestSessionOutcome; result: TranscriptsIngestResult;
}): Promise<boolean> {
  const { coordinator, items, path, session, redacted, rendered, rest, wasRest, savedSlug, outcome, result } = run;
  if (!coordinator) await releaseOwnerFacts(engine, opts.sourceId ?? 'default', rendered.parts);
  const sourceKind = `transcript:${outcome.harness}`;
  // The RESOLVED base slug: identity dedup can resolve part 1 to an
  // EXISTING page under a different slug (same session id, changed
  // title or corrected start date) — raw-data writes and stale-part
  // reconciliation must follow the page that actually exists, or
  // every re-run aborts on a nonexistent slug. The caller adopted the
  // stored slug (storedTranscriptLayout read it).
  let resolvedBaseSlug = rendered.baseSlug;
  await keepAddedText(engine, opts.sourceId ?? 'default', savedSlug ?? rendered.baseSlug, rendered.parts, { undated: !fileHasTimes(session) });
  await keepPartSettings(engine, opts.sourceId, rendered.parts, await staleParts(engine, opts.sourceId, resolvedBaseSlug, rendered.parts.length));
  // What the older page keeps from others, this one does too.
  for (const part of rest ? rendered.parts : []) if (keepLeftOutLabels({ type: 'conversation', frontmatter: part.frontmatter }, rest!.labels).length) part.content = renderPartContent(part.frontmatter, part.body);
  if (rest || wasRest) setRestNote(rendered.parts, rest && restNote(rest.page, opts.sourceId ?? 'default', Object.entries(rest.labels).every(([label, value]) => isDeepStrictEqual(rendered.parts[0]!.frontmatter[label], value))));
  for (const part of rendered.parts) {
    let r: { slug: string; status: 'imported' | 'skipped' | 'error' };
    try {
      await preserveForeignFrontmatter(engine, opts.sourceId ?? 'default', part);
      const provenance = { source_kind: sourceKind, source_uri: session.meta.sourcePath ?? path, ingested_via: 'cli:transcripts-ingest' };
      r = coordinator
        ? await submitTranscriptPart(coordinator, engine, opts.sourceId, part, provenance)
        : await importFromContent(engine, part.slug, part.content, {
          noEmbed: !opts.embed,
          sourceId: opts.sourceId,
          activePack: opts.activePack,
          ...provenance,
        });
    } catch (err) {
      if (classifyItemFailure(err).scope !== 'pending') throw err;
      (outcome.pending ??= []).push(items.fail(`${session.meta.sessionId}#p${part.part}`, err).requestId!);
      outcome.statuses.push('pending');
      result.pages.pending++;
      continue;
    }
    outcome.statuses.push(r.status);
    if (r.status === 'imported') result.pages.imported++;
    else if (r.status === 'skipped') result.pages.skipped++;
    else result.pages.errored++;
    const actualSlug = r.slug || part.slug;
    if (part.part === 1 && actualSlug) resolvedBaseSlug = actualSlug;
    result.slugsTouched.push(actualSlug);
  }
  if (outcome.pending) return true;

  // importFromContent RETURNS status 'error' (it does not throw)
  // for e.g. frontmatter-parse failures. A page that never landed
  // is a session error and must freeze the watermark — otherwise
  // a since-last run permanently skips content that never imported.
  if (outcome.statuses.includes('error')) {
    throw new Error(
      `page import returned error status for session ${session.meta.sessionId}`,
    );
  }

  const allSkipped =
    outcome.statuses.length > 0 && outcome.statuses.every((s) => s === 'skipped');

  // Session metadata rides the base page's raw_data — the REDACTED
  // copy, never the original (secrets in titles/cwd would otherwise
  // bypass the page-body redaction). On all-skipped re-runs the
  // write is HEALED, not assumed: a prior run can have committed
  // the pages and then died before putRawData, and hash-skips
  // would otherwise make that hole permanent.
  if (redacted.session.meta.raw) {
    // Skipped re-runs COMPARE, never assume: existence alone is
    // not freshness — a private pattern added AFTER the first
    // import must refresh the stored copy, and a prior run can
    // have died before this write. Content-equal rows skip the
    // write so healthy re-runs stay write-free.
    let needsRaw = true;
    if (allSkipped) {
      // Active rows only: `allSkipped` means the import hash check
      // (which reads ACTIVE rows) just matched every page, so the
      // base page is alive here by construction — a tombstoned
      // page never reaches this branch (it reads as missing and is
      // re-imported, see the "resurrects the page" e2e). No
      // includeDeleted flag: the probe must never read through a
      // soft-delete the hash check did not.
      const existing = await engine.getRawData(resolvedBaseSlug, sourceKind, {
        sourceId: opts.sourceId,
      });
      // Key-order-insensitive compare: JSONB hands keys back in
      // its own canonical order, so a plain JSON.stringify never
      // matched the freshly built object and every healthy re-run
      // rewrote the row.
      needsRaw =
        existing.length === 0 ||
        canonicalJson(existing[0].data) !==
          canonicalJson(JSON.parse(JSON.stringify(redacted.session.meta.raw)));
    }
    if (needsRaw) {
      await engine.putRawData(resolvedBaseSlug, sourceKind, redacted.session.meta.raw, {
        sourceId: opts.sourceId,
      });
    }
  }

  // Stale-part reconciliation: a session whose content shrank leaves
  // higher-numbered part pages behind — delete them, or a stale part
  // stays searchable forever. It never merges a split session: the
  // layout came from the stored pages, so a split session renders as
  // parts at its stored part size and growth never lowers their count. ENUMERATED via one SQL
  // query (never a sequential probe: a crash mid-delete leaves
  // holes that a first-miss or bounded-miss probe walks past) and
  // run on EVERY pass including all-skipped re-runs, because a
  // prior run can have died between the page writes and this step.
  for (const slug of await staleParts(engine, opts.sourceId, resolvedBaseSlug, rendered.parts.length)) {
    // #5235: on a managed brain the stale part goes through the coordinator like the parts
    // themselves, bound to its revision; the direct delete is refused there.
    if (coordinator) await deleteStaleTranscriptPart(coordinator, engine, opts.sourceId, slug);
    else await engine.deletePages([slug], { sourceId: opts.sourceId });
    result.partsDeleted++;
  }
  return !allSkipped;
}

/**
 * A writer-claimed brain refuses the direct importer, so a rendered part is
 * submitted as a `put_page` write request: the same importer runs behind the
 * coordinator, naming the current revision so a replacement is never a blind
 * overwrite (no revision means create-only). Embedding is deferred there, as
 * for every coordinated page write. #6741 B: a part whose publication would
 * change nothing takes no admission (put-page-screen.ts), so an unchanged
 * re-ingest burns no permanent request id. A part whose earlier write is
 * still publishing waits on that write (transcriptPartRequest) instead of
 * admitting a second one.
 */
export async function submitTranscriptPart(
  ctx: OperationContext,
  engine: BrainEngine,
  sourceId: string,
  part: RenderedPart,
  provenance: { source_kind: string; source_uri: string; ingested_via: string },
): Promise<{ slug: string; status: 'imported' | 'skipped' | 'error' }> {
  const snapshot = await engine.readPageSnapshot(part.slug, { sourceId, includeDeleted: true });
  const params = { slug: part.slug, content: part.content, source_id: sourceId, ...provenance,
    ...(part.revision ?? snapshot?.revision ? { expected_revision: part.revision ?? snapshot!.revision } : {}) };
  if (await unchangedPutPage(ctx, params, snapshot)) return { slug: part.slug, status: 'skipped' };
  const { requestId, prior } = await transcriptPartRequest(ctx, sourceId, part.slug, params);
  const receipt = prior
    ? pendingAwareResponse(ctx, await waitForWrite(ctx.engine, prior, ctx.config, ctx.writeWaitMs))
    : await submitPageMutation(ctx, { operation: 'put_page', params: { ...params, request_id: requestId } });
  const slug = typeof receipt.slug === 'string' && receipt.slug ? receipt.slug : part.slug;
  if (receipt.state !== 'committed') return { slug, status: 'error' };
  return { slug, status: receipt.noop === true || receipt.status === 'skipped' ? 'skipped' : 'imported' };
}

/** Attempts read per journal lookup while finding a part's current request. */
const PART_ATTEMPT_PAGE = 8;

/**
 * One part's write keeps one request identity across runs. The id is derived
 * from the source, slug, expected revision and content, so a rerun while that
 * write is still queued or publishing gets it back (`prior`) and waits on it;
 * a committed one is replayed only while the live page is still the one it
 * produced (same source incarnation, same revision). A committed write whose
 * page has since been deleted and purged, or rewritten, is passed over like a
 * write that ended without committing (conflict, failed, cancelled): the part
 * is submitted under the next attempt's id, so a cleared cause or an absent
 * page gets a fresh, normally admitted write instead of an old receipt.
 */
async function transcriptPartRequest(ctx: OperationContext, sourceId: string, slug: string, params: Record<string, unknown>):
  Promise<{ requestId: string; prior: WriteRequest | null }> {
  await initializeLocalPersistence(ctx);
  const principal = await requestPrincipalForContext(ctx);
  const base = `transcript-${digest({ source_id: sourceId, slug, expected_revision: params.expected_revision ?? null, content: params.content }).slice(0, 40)}`;
  for (let first = 0; ; first += PART_ATTEMPT_PAGE) {
    const names = Array.from({ length: PART_ATTEMPT_PAGE }, (_, i) => `${base}-${first + i}`);
    const rows = await ctx.engine.executeRaw<WriteRequest>(
      'SELECT * FROM persistence_requests WHERE principal_kind=$1 AND principal_id=$2 AND request_id=ANY($3::uuid[])',
      [principal.kind, principal.id, names.map(clientRequestUuid)]);
    const byId = new Map(rows.map(row => [String(row.request_id).toLowerCase(), row]));
    for (const requestId of names) {
      const prior = byId.get(clientRequestUuid(requestId)) ?? null;
      if (!prior || !isTerminal(prior)) return { requestId, prior };
      if (prior.state !== 'committed') continue;
      const live = await ctx.engine.readPageSnapshot(slug, { sourceId });
      if (live?.sourceIncarnation === prior.source_incarnation && live.revision === prior.outcome?.revision) return { requestId, prior };
    }
  }
}

/**
 * A stale higher-numbered part on a managed brain: a revision-bound `delete_page` write request (soft delete, recoverable).
 * #6741 C: an internal reconciliation, so it is admitted as background work: against a worktree in recovery it is
 * refused before any receipt (admission-origin.ts) and the session errors, instead of each run taking a new request id.
 * That refusal (owner_unavailable) pauses background work only, so it is this session's error, never the run's:
 * foreground parts of every other session are still admitted.
 */
export async function deleteStaleTranscriptPart(ctx: OperationContext, engine: BrainEngine, sourceId: string, slug: string): Promise<void> {
  const snapshot = await engine.readPageSnapshot(slug, { sourceId });
  if (!snapshot) return;
  const receipt = await submitPageMutation({ ...ctx, admissionOrigin: 'background' }, { operation: 'delete_page', params: { slug, source_id: sourceId, expected_revision: snapshot.revision, request_id: randomUUID() } })
    .catch((err: unknown) => {
      if (classifyItemFailure(err).code !== 'owner_unavailable') throw err;
      throw new Error(`stale part ${slug} was not deleted: ${err instanceof Error ? err.message : String(err)}`);
    });
  if (receipt.state !== 'committed') {
    throw new Error(`stale part ${slug} was not deleted: the coordinator returned ${String(receipt.state)}${receipt.error_code ? ` (${String(receipt.error_code)})` : ''}`);
  }
}

/**
 * The slug embeds the title (and start day) for export formats, so a rename
 * renders a new slug for the same session. Import at the slug the session's
 * pages already live at: the content is then an in-place update. At a new
 * slug, the importer's cross-slug identity dedup skipped it as a duplicate
 * and every message added since the last import was silently dropped.
 */
/**
 * Re-ingest replaces only what the collector renders (#5431): keys another
 * tool or the operator added to an imported conversation page (a review flag,
 * say) are carried onto the re-rendered part. Gate- and phase-owned markers
 * are re-derived from the new content, so they are never carried.
 */
async function preserveForeignFrontmatter(engine: BrainEngine, sourceId: string, part: RenderedPart): Promise<void> {
  const existing = await engine.getPage(part.slug, { sourceId });
  const foreign = Object.entries(existing?.frontmatter ?? {})
    .filter(([key]) => !Object.hasOwn(part.frontmatter, key) && !RE_DERIVED_KEYS.has(key));
  if (foreign.length === 0) return;
  part.content = renderPartContent({ ...part.frontmatter, ...Object.fromEntries(foreign) }, part.body);
}

/**
 * The parts take over the settings of the pages they replace that their render leaves out (`keepLeftOutLabels`). While a
 * chat keeps its pages, each keeps its own, and a chat under a new name with as many parts takes them part by part.
 * Else text moves between the pages, so a part gets what all of them say together, and one that comes back also what
 * its deleted page says. `stale`: the pages that go away. `onDisk`: a page's file in a checkout, which somebody may have
 * edited since the last sync.
 */
export async function keepPartSettings(engine: BrainEngine, sourceId: string, parts: readonly RenderedPart[], stale: readonly string[], onDisk?: (slug: string) => string | null): Promise<void> {
  const read = async (slug: string) => {
    const file = onDisk?.(slug);
    let header: Record<string, unknown> | null = null;
    // A header nobody can read says nothing; the page in the brain still does.
    try { header = file ? parseMarkdown(file).frontmatter : null; } catch { /* as above */ }
    const page = await engine.getPage(slug, { sourceId, includeDeleted: true });
    const labels = { type: 'conversation', frontmatter: {} as Record<string, unknown> };
    for (const stored of [header, page?.frontmatter]) keepLeftOutLabels(labels, stored);
    return { live: !!file || !!page && !page.deleted_at, labels: labels.frontmatter };
  };
  const own = await Promise.all(parts.map(part => read(part.slug)));
  const old = await Promise.all(stale.map(read));
  const live = [...own, ...old].filter(page => page.live);
  // After a stopped rename `stale` can hold pages of two names, and after a shorter render only the last numbers of one.
  const renamed = stale.length === parts.length && stale.every((slug, i) => slug === (i ? `${stale[0]}-p${i + 1}` : stale[0]));
  for (const [i, part] of parts.entries()) {
    const replaced = own[i]!.live && !old.length ? [own[i]!]
      : !own[i]!.live && renamed && old[i]!.live ? [old[i]!, own[i]!]
      : [...live, own[i]!, ...old, ...(live.length ? [] : own)];
    const labels = strictest(replaced.map(page => ({ labels: page.labels, readers: [] })));
    if (keepLeftOutLabels({ type: 'conversation', frontmatter: part.frontmatter }, labels).length) part.content = renderPartContent(part.frontmatter, part.body);
  }
}

/** The live pages of a chat with a higher part number than its last. */
async function staleParts(engine: BrainEngine, sourceId: string, baseSlug: string, parts: number): Promise<string[]> {
  const rows = await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND slug LIKE $2', [sourceId, `${baseSlug}-p%`]);
  return rows.map(row => row.slug).filter(slug => Number(/^-p(\d+)$/.exec(slug.slice(baseSlug.length))?.[1] ?? 0) > parts);
}

const RE_DERIVED_KEYS = new Set([...RECONCILE_SAFETY_KEYS, ATOMS_SCAN_HASH_KEY, SPEAKER_OWNER_KEY]);

function adoptExistingBaseSlug(rendered: RenderSessionResult, existingSlug: string): void {
  if (existingSlug === rendered.baseSlug) return;
  rendered.baseSlug = existingSlug;
  for (const part of rendered.parts) part.slug = part.part === 1 ? existingSlug : `${existingSlug}-p${part.part}`;
}

/**
 * The body bytes a single-layout session may fill: the page ceiling
 * (`pages.max_bytes`, or the inline ceiling while segmented storage is off)
 * or the content-sanity block line, whichever is lower (a page over the block
 * line would land with embedding skipped), times PAGE_CEILING_FILL for the
 * frontmatter. Read once per run.
 */
export async function transcriptPageCeiling(engine: BrainEngine): Promise<number> {
  const [policy, block] = await Promise.all([readPageBodyPolicy(engine), effectiveBytesBlock(engine)]);
  return Math.floor(Math.min(policy.maxBytes, block) * PAGE_CEILING_FILL);
}

/**
 * How a session renders, from what is stored (one query by the part 1 and
 * part 2 identities, which also finds part 1's slug for adoption). The
 * session is split when part 2 is live, or part 1 is live without
 * `of <= 1` (a legacy `of > 1`, or a split part 1 that no longer carries
 * `of`); it then keeps the part size its parts carry (`part_bytes`, else
 * the pre-Wave-B PART_TARGET_BYTES). Otherwise it is one page under the page
 * ceiling. A split session is never re-rendered as one page.
 *
 * `transcript_import` is ordinary frontmatter that any writer can set, so its
 * `of` and `part_bytes` are read only from a part whose LIVE text the importer
 * wrote (importerWroteLiveTextSql, GST-4056). `pages.ingested_via` can't say
 * that: every later write keeps the first write's stamp, so a remote edit of
 * an imported page still reads `cli:transcripts-ingest`; and the revision's
 * attribution moves with tag changes and maintenance. The page's content
 * author changes only with its text, and a remote write names its own
 * operation. So a remote edit can't choose the layout or the part size, and a
 * re-embed or tag change of a genuine part never makes it untrusted. A part 2 is
 * split evidence only under the same rule: its id is derivable from part 1's,
 * so any writer can put a page carrying it anywhere. A split session the
 * importer rewrote still reads as split from part 1 (no `of`), or from a
 * part 2 the importer wrote. One exception keeps a remote edit from merging a
 * split session (deleting its parts): when part 1's own fields are not
 * trusted, a part 2 at part 1's slug plus `-p2` counts whoever wrote it. A `part_bytes` is accepted only between PART_TARGET_BYTES
 * (or the ceiling, when that is lower) and the current ceiling.
 */
async function storedTranscriptLayout(engine: BrainEngine, sourceId: string, meta: ParsedSession['meta'], pageCeiling: number, provider?: string):
  Promise<{ layout: TranscriptLayout; partTargetBytes: number; existingSlug: string | null; savedSlug: string | null; titleOverCap: boolean; unmarked: boolean; rest: boolean }> {
  const [first, second] = [transcriptPartId(meta, 1, provider), transcriptPartId(meta, 2, provider)];
  const rows = await engine.executeRaw<{ slug: string; title: string; fid: string; ti: unknown; trusted: boolean; marked: boolean; rest: boolean }>(
    `SELECT p.slug, p.title, p.frontmatter->>'id' AS fid, p.frontmatter->'transcript_import' AS ti,
            ((p.frontmatter->'${SPEAKER_OWNER_KEY}') IS NOT NULL OR p.frontmatter->'transcript_import'->>'owner_turns' = '0') AS marked,
            COALESCE(p.frontmatter->'transcript_import'->>'rest' = 'true', false) AS rest,
            ${importerWroteLiveTextSql('p', '$4', { legacy: true })} AS trusted
       FROM pages p
      WHERE p.source_id = $1 AND p.deleted_at IS NULL AND p.frontmatter->>'id' IN ($2, $3) ORDER BY p.id`,
    [sourceId, first, second, IMPORTER_INGESTED_VIA],
  );
  const importMeta = (row: { ti: unknown; trusted: boolean } | undefined) => {
    if (!row || row.trusted !== true) return null;
    const ti = typeof row.ti === 'string' ? JSON.parse(row.ti) : row.ti;
    return ti && typeof ti === 'object' ? ti as { of?: unknown; part_bytes?: unknown } : null;
  };
  const partOne = rows.find(row => row.fid === first);
  const partTwo = rows.find(row => row.fid === second && (row.trusted === true
    || (partOne !== undefined && partOne.trusted !== true && row.slug === `${partOne.slug}-p2`)));
  const one = importMeta(partOne);
  const split = partTwo !== undefined || (one !== null && !(Number(one.of) <= 1));
  const titleOverCap = [...(partOne?.title ?? '')].length > TRANSCRIPT_TITLE_MAX_CHARS;
  // With part 1 deleted, the other parts still hold turns.
  const savedSlug = partOne?.slug ?? rows.find(row => row.fid === second && row.slug.endsWith('-p2'))?.slug.slice(0, -'-p2'.length) ?? null;
  const unmarked = partOne !== undefined && partOne.marked !== true;
  // Whoever wrote the page last: text somebody added doesn't make it the whole chat.
  const rest = rows.some(row => row.rest === true);
  if (!split) return { layout: 'single', partTargetBytes: pageCeiling, existingSlug: partOne?.slug ?? null, savedSlug, titleOverCap, unmarked, rest };
  const floor = Math.min(PART_TARGET_BYTES, pageCeiling);
  const pinned = [one?.part_bytes, importMeta(partTwo)?.part_bytes]
    .find(v => Number.isSafeInteger(v) && (v as number) >= floor && (v as number) <= pageCeiling) as number | undefined;
  return { layout: 'split', partTargetBytes: pinned ?? floor, existingSlug: partOne?.slug ?? null, savedSlug, titleOverCap, unmarked, rest };
}

/** Fold one file's adapter diagnostics into its outcome and the run result (drift, skipped lines, truncation). */
function applyFileDiagnostics(diag: FileDiagnostics, fileOutcome: IngestFileOutcome, result: TranscriptsIngestResult): void {
  fileOutcome.skippedLines = diag.skippedLines;
  if (diag.bytesRead > 0 && diag.sessions === 0 && !diag.expectedEmpty) {
    fileOutcome.drift = true;
    result.driftFiles++;
    // A drifting file may hold sessions a fixed parser will surface
    // later (torn hermes copy, transient format break) — the shared
    // watermark must not advance past it. expectedEmpty (a grok
    // tool/reasoning-only session) is understood, not drifted.
    result.cleanScan = false;
  }
  if (diag.userTurnsMissing && !fileOutcome.drift) {
    // E-N4: assistant turns parsed but not one user turn — the shape
    // #5163 hid behind (a host renamed its user-turn record). The
    // session still imports, but the file is drift: the watermark holds
    // so a fixed parser re-reads it.
    fileOutcome.drift = true;
    fileOutcome.userTurnsMissing = true;
    result.driftFiles++;
    result.cleanScan = false;
  }
  if (diag.subagentRollout) {
    fileOutcome.subagentRollout = true;
    result.subagentRollouts++;
  }
  if (diag.guardianReviewSkipped) {
    fileOutcome.guardianReviewSkipped = true;
    result.guardianReviewSkipped = (result.guardianReviewSkipped ?? 0) + 1;
  }
  if (diag.skippedLines > 0) {
    // Malformed lines can be DROPPED RECORDS (an actively-appended
    // file read mid-write, corruption) — freeze the watermark so a
    // later repair with an older timestamp is still picked up.
    // Re-scans stay cheap via content-hash skip.
    result.cleanScan = false;
  }
  if (diag.truncated) {
    // A bounded read (codex head+tail over an over-budget rollout)
    // skipped a window of the file — advancing the since-watermark
    // over that unscanned window would drop its sessions permanently.
    fileOutcome.truncated = true;
    result.truncatedFiles++;
    result.cleanScan = false;
  }
}
