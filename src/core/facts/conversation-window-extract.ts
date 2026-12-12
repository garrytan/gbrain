/**
 * One conversation window through the extractor (extract-conversation-facts, #6267 windows): the model call (or the
 * injected extractor), save-time entity resolution and subject inference, and the fact rows the page publishes. Shared
 * by the command's whole-page pass and the segmented page's per-occurrence pass (conversation-incremental.ts), with the
 * page outcome rows both publish and the parser-input version token they bind to.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine, NewFact } from '../engine.ts';
import type { Page } from '../types.ts';
import { observationDateFrom, resolveObservationDate, type ObservationDate } from '../ai/date-grounding.ts';
import { BudgetExhausted } from '../budget/budget-tracker.ts';
import { BackgroundChatRefusedError, checkBackgroundChatSource, withBackgroundChatPreflight, type BackgroundChatSourceRef } from '../background-chat-policy.ts';
import { deriveDateContext } from '../conversation-parser/parse.ts';
import { resolveStrictEntityReference } from '../entities/resolve.ts';
import { emptySaveTimeResolutionCounts, mergeSaveTimeResolutionCounts, resolveExtractedEntitiesForSave, unbackedEntityKeysEnabled, type SaveTimeResolutionCounts } from '../entities/resolve-on-save.ts';
import { NON_EXTRACTABLE_AUDIT_SOURCE, TERMINAL_AUDIT_SOURCE, stampExtractorVersion } from './audit-sources.ts';
import { CONVERSATION_ENTITY_HINTS_CAP } from './conversation-entity-hints.ts';
import { CONVERSATION_FACTS_SOURCE_PREFIX, type ConversationFactRow } from './conversation-publication.ts';
import { inferConversationSubjects, type ConversationInferMiss } from './conversation-subject-infer.ts';
import { conversationOwner, guardOwnerFact, isGenericOwnerSelfRef, isOwnerLabelRef, isOwnerSubject, OWNER_FALLBACK_NOTE, ownerIsSoleNonAssistantSpeaker, ownerSpokeInSegment } from './conversation-owner-guard.ts';
import { appendContextNote } from './subject-infer.ts';
import { isNullLikeEntity } from './write-single.ts';
import type { ConversationSegment } from './conversation-types.ts';
import { keepQuietClaimsForMessages, ownerHasSurvivingTextInSegment, projectSegmentForExtraction, renderSegmentForExtraction, segmentOf } from './conversation-windows.ts';
import { AGENT_NOISE_SCRUBBER_RULES_VERSION, type AgentNoiseScrubberMode } from '../transcripts/agent-noise-scrubber.ts';
import { resolveNoiseScrubberConfig } from './noise-scrubber-config.ts';
import { extractFactsFromTurnWithOutcome, type ExtractInput, type ExtractedFact } from './extract.ts';
import { keptQuiet } from './keep-quiet.ts';
import { isFactPurged, isFactWithdrawn } from './withdrawal.ts';
import { tagSlots } from './slot-tagging.ts';
import { tightenToStoredPage, type FactVisibility } from './visibility.ts';

/** What one window's extraction needs from the run. */
export async function resolveConversationFactsBgRef(engine: BrainEngine, sourceId: string): Promise<BackgroundChatSourceRef | null> {
  const verdict = await checkBackgroundChatSource(engine, sourceId);
  return verdict.permitted ? { sourceId, expectedIncarnation: verdict.incarnation } : null;
}

export function runWithConversationFactsBgPreflight<T>(
  engine: BrainEngine,
  bgSourceRef: BackgroundChatSourceRef | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return bgSourceRef ? withBackgroundChatPreflight(engine, [bgSourceRef], run) : run();
}

export function isConversationFactsBgPolicyRefusal(err: unknown): err is BackgroundChatRefusedError { return err instanceof BackgroundChatRefusedError; }

export interface ConversationWindowRun {
  engine: BrainEngine;
  sourceId: string;
  backgroundChatGuarded?: boolean;
  bgSourceRef?: BackgroundChatSourceRef;
  factVisibility: FactVisibility;
  signal: AbortSignal | undefined;
  /** Injected per-segment extractor (BrainBench decision 15); undefined runs the production fail-hard extractor. */
  extractor?: (input: ExtractInput) => Promise<ExtractedFact[]>;
  /** Skip per-fact embedding calls (e.g. incremental sync with --no-embed). */
  noEmbed?: boolean;
  /** The run's counters: slot tagging and shadow-mode scrubber telemetry. */
  result: { slot_tagging_failed?: number; windows_would_noise_skip?: number; shadow_stripped_bytes?: number };
  /** GST-5464: resolved agent noise scrubber mode for this run. */
  scrubberMode?: AgentNoiseScrubberMode;
}

/**
 * A conversation fact's valid_from: a validated event date the extractor
 * stated (date-grounding variant) wins; else the segment start, except the
 * epoch fallback (no trustworthy date → the insert's now() default).
 */
function segmentValidFrom(extracted: Date | null | undefined, startIso: string | undefined): { valid_from?: Date } {
  if (extracted) return { valid_from: extracted };
  return startIso && !startIso.startsWith('1970-') ? { valid_from: new Date(startIso) } : {};
}

/**
 * Observation date of a conversation segment (date-grounding.ts): the
 * segment's own timestamp when it came from the transcript itself or the
 * page's frontmatter date — never the synthetic epoch fallback, and never a
 * timestamp the parser derived from effective_date (which may be an event
 * date). Otherwise the page's observation date, or null (unknown).
 */
export function segmentObservationDate(page: Pick<Page, 'slug' | 'frontmatter' | 'effective_date'>, startIso: string | undefined): ObservationDate | null {
  const day = startIso?.slice(0, 10);
  const context = deriveDateContext({ page: page as Page });
  const explicit = !!day && !day.startsWith('1970-')
    && (context.source === 'explicit' || context.source === 'frontmatter_date' || day !== context.fallbackDate);
  return explicit ? observationDateFrom(startIso) : resolveObservationDate({ slug: page.slug, frontmatter: page.frontmatter });
}

/**
 * Extract one rendered window. The production path is fail-hard with a reason: a failed window aborts the page rather
 * than dropping facts, and BudgetExhausted is rethrown unwrapped (#3669) so the run halts with a budget receipt.
 * Rows are numbered from `rowNum`; publication renumbers them under the page lock.
 */
export async function extractConversationWindow(run: ConversationWindowRun, page: Page, seg: ConversationSegment, text: string, rowNum: number,
  entityHints: ExtractInput['entityHints'], quietFrom: ConversationSegment['messages'] = seg.messages): Promise<{ extracted: number; rows: ConversationFactRow[]; resolution: SaveTimeResolutionCounts; noiseSkipped?: boolean; noiseScrubbed?: boolean }> {
  const sessionId = `${CONVERSATION_FACTS_SOURCE_PREFIX}:${page.slug}`;
  let extracted: ExtractedFact[];
  const owner = await conversationOwner(run.engine, run.sourceId, page, { requireBackgroundChatPermitted: run.backgroundChatGuarded === true });
  const bgRefs: BackgroundChatSourceRef[] | null = run.backgroundChatGuarded
    ? [run.bgSourceRef ?? run.sourceId, ...(owner.contributingRefs ?? [])]
    : null;
  const scrubberMode = run.scrubberMode ?? (await resolveNoiseScrubberConfig(run.engine)).mode;
  const chatType = (page.frontmatter?.transcript_archive as { chat_type?: unknown } | undefined)?.chat_type;
  const preserveGroupSender = chatType === 'group' || chatType === 'room';
  const projected = projectSegmentForExtraction(page.title || page.slug, seg, { mode: scrubberMode, ownerBasis: owner.basis, ownerLabel: owner.label, preserveGroupSender });
  if (scrubberMode === 'shadow') {
    if (projected.wouldSkip) run.result.windows_would_noise_skip = (run.result.windows_would_noise_skip ?? 0) + 1;
    if (projected.strippedBytes > 0) run.result.shadow_stripped_bytes = (run.result.shadow_stripped_bytes ?? 0) + projected.strippedBytes;
  }
  if (projected.noiseSkipped) return { extracted: 0, rows: [], resolution: emptySaveTimeResolutionCounts(), noiseSkipped: true };
  const noiseScrubbed = scrubberMode === 'on' && projected.droppedTurns > 0;
  const deliveryText = scrubberMode === 'on' ? projected.modelText : text;
  const input: ExtractInput = { turnText: deliveryText, sessionId, source: CONVERSATION_FACTS_SOURCE_PREFIX, engine: run.engine, abortSignal: run.signal,
    entityHints, entityHintsCap: CONVERSATION_ENTITY_HINTS_CAP, ...(owner.label !== null ? { owner: { label: owner.label, entity: owner.entity, ...(owner.names ? { names: owner.names } : {}) } } : {}), ...(run.noEmbed ? { embedding: null } : {}) };
  const runGuarded = <T>(fn: () => Promise<T>): Promise<T> => bgRefs ? withBackgroundChatPreflight(run.engine, bgRefs, fn) : fn();
  if (run.extractor) {
    extracted = await runGuarded(() => run.extractor!(input));
  } else {
    const extraction = await runGuarded(() => extractFactsFromTurnWithOutcome({ ...input, observationDate: segmentObservationDate(page, seg.startIso) }));
    if (!extraction.ok) {
      if (extraction.error instanceof BudgetExhausted) throw extraction.error;
      const detail = extraction.error instanceof Error ? `: ${extraction.error.message}` : '';
      throw Object.assign(new Error(`segment ${seg.startIso}..${seg.endIso} extraction failed (${extraction.reason})${detail}`,
        extraction.error === undefined ? undefined : { cause: extraction.error }), { extractionReason: extraction.reason });
    }
    extracted = extraction.facts;
  }
  // This bulk path bypasses writeSingleFact and writes through insertFacts: every extractor-provided entity goes
  // through the shipped resolver (alias_exact / prefix / fuzzy / slugify) while source scope is known. GBRA-574: a full
  // name with no page keeps its name key (facts.unbacked_entity_keys); no page is created.
  const raws = extracted.map(fact => fact.entity_slug);
  const ownerSpoke = ownerHasSurvivingTextInSegment(owner, seg, scrubberMode, { preserveGroupSender }) && ownerSpokeInSegment(owner, seg);
  const ownerSoleHuman = ownerSpoke && ownerIsSoleNonAssistantSpeaker(owner, seg);
  const ownerLabelRef = new Set<number>();
  const ownerSelfRef = new Set<number>();
  for (let i = 0; i < extracted.length; i++) {
    const fact = extracted[i]!;
    if (ownerSpoke && fact.attributed_to === 'user' && isOwnerLabelRef(owner, fact.entity_slug)) {
      ownerLabelRef.add(i);
      extracted[i] = { ...fact, entity_slug: null };
    } else if (owner.label !== null && fact.attributed_to === 'user' && isGenericOwnerSelfRef(fact.entity_slug)) {
      if (ownerSoleHuman) ownerSelfRef.add(i);
      extracted[i] = { ...fact, entity_slug: null };
    }
  }
  const unbacked = await unbackedEntityKeysEnabled(run.engine) ? new Map<number, string>() : undefined;
  const resolution = await resolveExtractedEntitiesForSave(run.engine, run.sourceId, extracted, (raw, message) => {
    process.stderr.write(`[extract-conversation-facts] ${page.slug} segment ${seg.startIso}..${seg.endIso} `
      + `entity resolution failed for ${JSON.stringify(raw)}: ${message}; preserving fact without an entity target\n`);
  }, unbacked);
  // GST-3216: the owner entity is the one the owner line names, whether or not its page exists yet; the guard below decides.
  for (const [i, raw] of raws.entries()) {
    if (ownerLabelRef.has(i)) {
      extracted[i] = { ...extracted[i]!, entity_slug: owner.entity };
      unbacked?.delete(i);
    } else if (isOwnerSubject(owner, raw)) {
      extracted[i] = { ...extracted[i]!, entity_slug: raw };
      unbacked?.delete(i);
    }
  }
  if (extracted.length === 0) return { extracted: 0, rows: [], resolution, ...(noiseScrubbed ? { noiseScrubbed: true } : {}) };
  const visibility = await tightenToStoredPage(run.engine, run.sourceId, run.factVisibility, page);
  const inferredMisses = new Map<number, ConversationInferMiss>();
  const inferred = await inferConversationSubjects(run.engine, run.sourceId, visibility, extracted.map((fact, i) => ({ // #6764
    ...fact, visibility,
    row_num: rowNum + i,
    source_markdown_slug: page.slug,
    source: CONVERSATION_FACTS_SOURCE_PREFIX,
    source_session: sessionId,
    ...segmentValidFrom(fact.valid_from, seg.startIso),
    context: fact.context ?? `from ${page.slug} segment ${seg.startIso}..${seg.endIso}`,
  })), inferredMisses);
  // GST-3170: a fact restating a claim its speaker asked to keep quiet is stored private, unless the claim was withdrawn
  // or purged at any visibility: the guards match the row's own visibility, so narrowing must never bring one back.
  // GST-3216: a claim withdrawn or purged under the subject the extractor named stays gone when the guard moves it.
  const kept: number[] = [];
  const guarded: typeof inferred = [];
  const ownerBound = new Set<number>();
  for (const [i, row] of inferred.entries()) {
    const fromSelfRef = ownerSelfRef.has(i);
    const preGuardSlug = row.entity_slug ?? null;
    const treatAsInferred = isNullLikeEntity(extracted[i]!.entity_slug) && !fromSelfRef;
    let next = guardOwnerFact(row, owner, seg, treatAsInferred, { ownerSpoke });
    // GST-5200: on a page with a trusted speaker_owner marker where owner.label is the sole human speaker in this
    // window, a user-attributed fact with no entity or a generic self-reference binds to owner.entity strictly after
    // third-party resolution, mention inference (requiring clean `no_mention` with zero competing/unresolved names),
    // and guardOwnerFact. Stamped with OWNER_FALLBACK_NOTE so publishConversationFacts lets any carried free relink
    // win atomically under the page lock before dedup.
    const miss = inferredMisses.get(i);
    const safeMiss = miss !== undefined && miss.resolved.length === 0 && miss.reason === 'no_mention';
    if (
      ownerSoleHuman
      && (isNullLikeEntity(raws[i]) || fromSelfRef)
      && safeMiss
      && preGuardSlug === null
      && next.entity_slug === null
      && next.attributed_to === 'user'
    ) {
      next = { ...next, entity_slug: owner.entity, context: appendContextNote(next.context, OWNER_FALLBACK_NOTE) };
      ownerBound.add(i);
    }
    const from = preGuardSlug;
    if (from && from !== next.entity_slug && (await isFactPurged(run.engine, run.sourceId, visibility, row.fact, from)
      || await isFactWithdrawn(run.engine, run.sourceId, visibility, row.fact, from))) continue;
    // If an owner-fallback candidate (generic self-ref or raw-null on a sole-human window) stayed unbound (e.g.
    // facts.entity_inference is off), still honor owner-scoped withdrawal/purge tombstones so a forgotten owner claim
    // never resurrects as an active unparented row.
    const ownerFallbackCandidate = fromSelfRef || (ownerSoleHuman && isNullLikeEntity(raws[i]) && next.attributed_to === 'user');
    if (ownerFallbackCandidate && next.entity_slug === null && await isFactWithdrawn(run.engine, run.sourceId, null, row.fact, owner.entity)) continue;
    kept.push(i);
    guarded.push(next);
  }
  const quiet = visibility === 'world' ? keepQuietClaimsForMessages(quietFrom) : [];
  const rows = await Promise.all(guarded.map(async row => keptQuiet(row.fact, quiet)
    && !await isFactWithdrawn(run.engine, run.sourceId, 'world', row.fact, row.entity_slug ?? null) ? { ...row, visibility: 'private' as const } : row));
  // GBRA-574: slots come from a second call over facts whose person was named exactly: by identity evidence alone (an
  // exact slug, a unique basename or alias; never a prefix guess or a near name), by subject inference, which needs
  // one live page named in full, or by a name key this window kept (the full name, by construction). Never on
  // BrainBench's injected extractor, and never on GST-5200 owner-fallback rows (which had no explicit subject name).
  if (run.extractor) return { extracted: extracted.length, rows, resolution, ...(noiseScrubbed ? { noiseScrubbed: true } : {}) };
  const exact: boolean[] = [];
  const remappedUnbacked = unbacked ? new Map<number, string>() : undefined;
  for (const [k, row] of rows.entries()) {
    const i = kept[k]!;
    exact.push(!!row.entity_slug && !ownerBound.has(i) && (ownerLabelRef.has(i) || !extracted[i]!.entity_slug
      || (await resolveStrictEntityReference(run.engine, run.sourceId, raws[i]!)).slug === row.entity_slug));
    const unbackedName = unbacked?.get(i);
    if (unbackedName !== undefined && row.entity_slug && row.entity_slug === extracted[i]!.entity_slug) {
      remappedUnbacked!.set(k, unbackedName);
    }
  }
  const tagged = await runGuarded(() => tagSlots(run.engine, run.sourceId, rows, exact, run.signal, remappedUnbacked));
  if (tagged.failed) {
    run.result.slot_tagging_failed = (run.result.slot_tagging_failed ?? 0) + 1;
    process.stderr.write(`[extract-conversation-facts] ${page.slug} segment ${seg.startIso}..${seg.endIso}: slot tagging failed; `
      + 'the facts are kept without slots, and --force tags them again\n');
  }
  return { extracted: extracted.length, rows: tagged.rows, resolution, ...(noiseScrubbed ? { noiseScrubbed: true } : {}) };
}

/** A window the extraction model declined to read: its span and the extract.ts reason. */
export interface DeclinedWindow { start: string; end: string; reason: 'refusal' | 'content_filter' }

/** The extract.ts reason of a window the model declined (a refusal or a content filter stop), or null for any other failure. */
function declinedReason(error: unknown): DeclinedWindow['reason'] | null {
  const reason = (error as { extractionReason?: unknown } | null)?.extractionReason;
  return reason === 'refusal' || reason === 'content_filter' ? reason : null;
}

/**
 * GST-3251: one whole-page window, where a window the model declines does not fail the page. A declined window of two or
 * more messages is retried once as its two halves (at most two more calls, over the same text once more); what still
 * declines is returned in `declined` with the facts of everything that read, and `read` says whether any of the window
 * read (GST-3347). A half keeps the whole window's keep-quiet cues, so a cue in a declined half still narrows the claim
 * its sibling half restates. Every other failure, BudgetExhausted included, is thrown as before.
 */
export async function extractConversationWindowOrHalves(run: ConversationWindowRun, page: Page, seg: ConversationSegment, rowNum: number,
  entityHints: ExtractInput['entityHints']): Promise<{ extracted: number; rows: ConversationFactRow[]; resolution: SaveTimeResolutionCounts; declined: DeclinedWindow[]; read: boolean; noiseSkipped: boolean; noiseScrubbed?: boolean }> {
  const title = page.title || page.slug;
  const attempt = async (part: ConversationSegment, at: number) => {
    try {
      const out = await extractConversationWindow(run, page, part, renderSegmentForExtraction(title, part), at, entityHints, seg.messages);
      if (out.noiseSkipped) return { extracted: 0, rows: [] as ConversationFactRow[], resolution: out.resolution, declined: [] as DeclinedWindow[], read: false, noiseSkipped: true, noiseScrubbed: false };
      return { ...out, declined: [] as DeclinedWindow[], read: true, noiseSkipped: false, noiseScrubbed: Boolean(out.noiseScrubbed) };
    } catch (error) {
      const reason = run.signal?.aborted ? null : declinedReason(error);
      if (!reason) throw error;
      return { extracted: 0, rows: [] as ConversationFactRow[], resolution: emptySaveTimeResolutionCounts(), declined: [{ start: part.startIso, end: part.endIso, reason }], read: false, noiseSkipped: false, noiseScrubbed: false };
    }
  };
  const whole = await attempt(seg, rowNum);
  if (whole.noiseSkipped || whole.declined.length === 0 || seg.messages.length < 2) return whole;
  const mid = Math.ceil(seg.messages.length / 2);
  const first = await attempt(segmentOf(seg.messages.slice(0, mid)), rowNum);
  const second = await attempt(segmentOf(seg.messages.slice(mid)), rowNum + first.extracted);
  const resolution = emptySaveTimeResolutionCounts();
  mergeSaveTimeResolutionCounts(resolution, first.resolution);
  mergeSaveTimeResolutionCounts(resolution, second.resolution);
  return { extracted: first.extracted + second.extracted, rows: [...first.rows, ...second.rows], resolution, declined: [...first.declined, ...second.declined], read: first.read || second.read, noiseSkipped: first.noiseSkipped && second.noiseSkipped, noiseScrubbed: first.noiseScrubbed || second.noiseScrubbed };
}

/**
 * The parser-input version token of a page read from its own body. content_hash covers title, type, compiled_truth,
 * timeline, and frontmatter; unlike JavaScript Date, it cannot collapse distinct PostgreSQL updates within one
 * millisecond. effective_date is parser input too.
 */
export function regularPageVersionToken(page: Page): string {
  const hash = page.content_hash ?? createHash('sha256')
    .update(JSON.stringify({
      title: page.title,
      type: page.type,
      compiled_truth: page.compiled_truth,
      timeline: page.timeline || '',
      frontmatter: page.frontmatter || {},
    }))
    .digest('hex');
  const effectiveDate = page.effective_date
    ? new Date(page.effective_date).toISOString().slice(0, 10)
    : 'none';
  return `page-${hash}-${effectiveDate}`;
}

export function outcomeSession(source: string, slug: string, versionToken: string): string {
  return `${source}:${slug}:${versionToken}`;
}

type OutcomeRow = NewFact & { row_num: number; source_markdown_slug: string };

/** The page outcome of a complete extraction, bound to the parser-input version it read. */
export function terminalAuditFact(slug: string, rowNum: number, versionToken: string, opts?: { noiseSkippedWindows?: number; noiseScrubbedWindows?: number }): OutcomeRow {
  const parts: string[] = [];
  if (opts?.noiseSkippedWindows && opts.noiseSkippedWindows > 0) parts.push(`noise_skipped_windows=${opts.noiseSkippedWindows}`);
  if (opts?.noiseScrubbedWindows && opts.noiseScrubbedWindows > 0) parts.push(`noise_scrubbed_windows=${opts.noiseScrubbedWindows}`);
  const noiseNote = parts.length > 0 ? `${parts.join(';')};nsv=${AGENT_NOISE_SCRUBBER_RULES_VERSION}` : null;
  return {
    fact: 'EXTRACTION_COMPLETE',
    kind: 'fact',
    entity_slug: null,
    source: TERMINAL_AUDIT_SOURCE,
    source_session: outcomeSession(TERMINAL_AUDIT_SOURCE, slug, versionToken),
    confidence: 1.0,
    notability: 'low',
    context: stampExtractorVersion(noiseNote),
    row_num: rowNum,
    source_markdown_slug: slug,
  };
}

/** The durable not-extractable outcome: stops repeated scans of a page version with nothing to extract. */
export function nonExtractableAuditFact(slug: string, rowNum: number, versionToken: string, reason: string): OutcomeRow {
  return {
    fact: 'EXTRACTION_NOT_APPLICABLE',
    kind: 'fact',
    entity_slug: null,
    source: NON_EXTRACTABLE_AUDIT_SOURCE,
    source_session: outcomeSession(NON_EXTRACTABLE_AUDIT_SOURCE, slug, versionToken),
    confidence: 1.0,
    notability: 'low',
    context: stampExtractorVersion(`scanned, not extractable: ${reason}`),
    row_num: rowNum,
    source_markdown_slug: slug,
  };
}
