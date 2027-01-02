/**
 * Turn-context assembly (agent-bootstrap plan: S3#1, ENG-1, ENG-11, CX-P1.2).
 *
 * Server-side builder behind the IPC v2 `turn_context` kind: given a rolling
 * conversation window, assemble ONE injectable context block from three
 * existing, deterministic sources —
 *
 *   1. reflex pointers   — extractCandidatesFromWindow → resolveEntitiesToPointers
 *                          (slug-only suppression, the windowed contract;
 *                          pages excluded like remote search, N8-2)
 *   2. volunteered pages — volunteerContext (confidence-gated, ≤3, deduped
 *                          against section 1 via excludeSlugs)
 *   3. hot facts         — getBrainHotMemoryMeta's cache + shape [ENG-11], with
 *                          a remote:true OperationContext [S3#1]: the IPC
 *                          path never returns more than MCP would
 *
 * The output text is wrapped in the subordinate provenance envelope
 * [CX-P1.2] and budgeted to ≤ maxBytes (default 8KB — the Claude Code hook
 * output cap [ENG-1]) by trimming facts first, then pointers/pages, lowest
 * confidence first.
 *
 * Engine-agnostic: every collaborator already runs on both PGLite and
 * Postgres engines; nothing here touches engine-specific SQL.
 */

import { appendRelationshipNotes } from '../link-relationship-notes.ts';
import { appendOwnRelationshipNotes, markPrivate, namesInWindow, namesOfEntities, OpenNotes, PRIVATE_NOTES_MARK_BYTES, unfitPrivateFact } from './own-notes.ts';
import { callerIsOwner } from '../search/private-visibility.ts';
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../operations.ts';
import type { GBrainConfig } from '../config.ts';
import { extractCandidatesFromWindow, type WindowTurn } from './entity-salience.ts';
import {
  renderPointerLine, versionNote,
  GET_PAGE_REACH,
  resolveEntitiesToPointers,
  DEFAULT_MAX_POINTERS,
  type ReflexPointer,
} from './retrieval-reflex.ts';
import {
  candidatesByNorm,
  gateVolunteeredPointers,
  VOLUNTEER_MAX_PAGES_CAP,
  type VolunteeredPage,
} from './volunteer.ts';
import { getBrainHotMemoryMeta, type HotMemoryLane } from '../facts/meta-hook.ts';
import { filterRuleMetaCardFacts, isRuleMetaFact, shouldSuppressRuleMetaInHotMemory } from '../memory-moment/correction-mode.ts';
import { mergeDraftOnlyCorrectionsIntoTurnText, reserveDraftOnlyCorrectionBytes, resolveDraftOnlyCorrectionLines, type OwnerTurnSessionContext } from '../memory-moment/draft-only-citation.ts';
import { collapseHotFacts } from '../facts/capture-dedup.ts';
import { toMicroIso, type ArmStatus, type RawFactRef } from './delta-cursor.ts';
import { packReads } from './pack-read-ahead.ts';
import { buildEntityCard, RECENT_FACTS_CAP, type EntityCard, type EntityOpenThread, type OmitPage } from '../verbs/entity-card.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { PINNED_QUESTION_MARKER, QUESTION_PAGE_TYPE } from '../questions/identity.ts';
import { isQuarantined } from '../quarantine.ts';
import { resolveHardExcludes } from '../search/source-boost.ts';
import { sanitizeLiteralWebsearchQuery } from '../search/query-operators.ts';
import { getTaggedRecordVisibility, isBoundedMemoryEnabled, tagRecordVisibility } from '../memory-moment/contract.ts';
import type { FactRow } from '../engine.ts';
import { isNewerMentionsEnabled, readPackMentions, renderNewerMentionRow, NEWER_MENTIONS_HEADER, type NewerMentions } from '../mentions/newer-mentions.ts';
import { estimateTokens } from '../search/token-budget.ts';
import type { DecideSlotMeta } from '../search/decide-stage.ts';
import { admitsTrust, type TrustTier } from '../trust/tier.ts';
import { resolveReadEligibility, type ReadEligibility } from '../eligibility/policy.ts';
import { proactiveEligibility } from '../eligibility/registry.ts';
import { pageActivationVerdicts, pageKey, suppressionSummary, type SuppressionSummary } from '../eligibility/activation.ts';
import { renderTrustedInline, trustFields, type TrustFields } from '../eligibility/labels.ts';
import { OWN_SESSION_CUE, PROACTIVE_CONTEXT_VERIFICATION_CUE, TURN_CONTEXT_ENVELOPE } from './turn-context-envelope.ts';
import {
  CHECKPOINTS_FOOTER,
  CHECKPOINTS_HEADER,
  ENTITY_FACTS_HEADER,
  PACK_HEADERS,
} from './pack-headings.ts';
import { packGapLine, type PackGaps } from './pack-gaps.ts';
import { raceDeadline } from './race-deadline.ts';
import { neutralizeForPrompt } from '../think/sanitize.ts';
import { quoteFacts, quotesTier, unquoteFactText } from '../search/transcript-quote.ts';
import type { DegradedStageEntry, SearchResult } from '../types.ts';
import type {
  BoundedMemoryBudgetsInput,
  BoundedMemoryCoverageFailure,
  BoundedMemoryProducer,
  BoundedMemoryResponseV1,
  BoundedMemorySurface,
  CoverageSignalSource,
  PreActionCheckHook,
  PreActionCheckInput,
} from '../memory-moment/contract.ts';
import { mapErrorToCoverageFailure } from '../memory-moment/bounded-response.ts';
import { attachPackBoundedMemory, attachTurnBoundedMemory, copyRecordVisibility, shortCircuitUnauthorizedTurn, strictWorldReader, type StrictWorldReader } from './context-pack-bounded.ts';

/**
 * v0.45.7 ambient recall (issue #1). The per-turn assembler is extended into the
 * shared core for the two new frozen verbs (`context_pack`, `delta`) AND the
 * boundary hook runtime, via `mode`:
 *   - 'turn'  — the existing per-turn push path (window-driven).
 *   - 'pack'  — session-start / post-compaction bundle: entity cards +
 *               open-threads + hot facts for a set of standing entities.
 *   - 'delta' — heartbeat "what changed since T": pages updated after `since`
 *               + facts newer than `since` + open-thread events after `since`.
 *
 * Every arm is WORLD-ONLY unless the caller says whose session it is: a pack
 * can reach other people (another member's agent, a group chat). `includePrivate`
 * (a trusted local caller) widens all arms; `ownSession` (the owner's own Claude Code
 * or Codex hook, own-session.ts) reads as the owner's credential does. The OpenClaw
 * lane sets neither: other people can read along in its chats.
 */
export type ContextMode = 'turn' | 'pack' | 'delta';

export { PROACTIVE_CONTEXT_VERIFICATION_CUE, TURN_CONTEXT_ENVELOPE };

/** [ENG-1] Default assembled-block budget (Claude Code hook output cap headroom). */
export const TURN_CONTEXT_DEFAULT_MAX_BYTES = 8192;

/** Max volunteered pages per turn (mirrors VOLUNTEER_DEFAULT_MAX_PAGES). */
const MAX_VOLUNTEERED_PAGES = 3;

/** One hot fact as carried by the meta-hook payload (shape reuse, ENG-11). */
export interface TurnContextFact {
  id: number;
  fact: string;
  kind: string;
  notability?: string | null;
  entity_slug: string | null;
  /** #5888: every entity of a collapsed duplicate group (representative first). */
  entity_slugs?: string[];
  valid_from?: string | null;
  /** Recording time (v0.45.7) — delta's "new since" filter prefers this over valid_from. */
  created_at?: string;
  /** #4206: provenance context (e.g. extract_facts' source_slug). */
  context?: string | null;
  /** Who asserted the claim; rendered so an assistant suggestion never reads as the user's own claim. */
  attributed_to?: 'user' | 'assistant' | 'other' | null;
  confidence: number;
  /** #5575 A6: the fact's trust tier and short write origin (rendered as a compact label; absent from older serves). */
  trust_tier?: TrustTier;
  origin?: string;
  /** #8042: a fact saved from a chat page, returned fenced as quoted source material (search/transcript-quote.ts). */
  quoted?: 'transcript';
  /** GST-5461: hot-memory selection lane (omitted when context.hot_memory.ranking === 'recent'). */
  lane?: HotMemoryLane;
  /** GST-5461: distinct corroboration UTC days beyond first observation (omitted when 0 or legacy). */
  reinforced_days?: number;
}

/**
 * #6724: one fact about a packed entity, from the rows its card already read,
 * attributed to the card's (source_id, slug). `provenance` is the stored
 * `facts.source`.
 */
export interface EntityFact extends TurnContextFact {
  source_id: string;
  slug: string;
  provenance: string | null;
}

/** Up to RECENT_FACTS_CAP of a card's fact rows (newest first) as entity facts. */
function entityFactsOf(card: EntityCard, rows: FactRow[], strictWorldOnly = false): EntityFact[] {
  const iso = (v: Date | string | null | undefined) => (v == null ? undefined : v instanceof Date ? v.toISOString() : String(v));
  const cardVis = getTaggedRecordVisibility(card);
  return rows.slice(0, RECENT_FACTS_CAP).map((f) => {
    const ef: EntityFact = {
      id: Number(f.id), fact: f.fact, kind: f.kind, notability: f.notability ?? null, entity_slug: f.entity_slug,
      valid_from: iso(f.valid_from), created_at: iso(f.created_at), context: f.context ?? null, attributed_to: f.attributed_to ?? null,
      confidence: Number(f.confidence), ...trustFields(f.trust_tier, f.write_origin),
      source_id: card.entity.source_id, slug: card.entity.slug, provenance: f.source ?? null,
    };
    if (f.visibility === 'private' || cardVis === 'private') return tagRecordVisibility(ef, 'private');
    if (cardVis === 'world' && strictWorldOnly) return tagRecordVisibility(ef, 'world');
    return ef;
  });
}

/** One page in a `delta` result (updated after the cursor). */
export interface DeltaPage {
  slug: string;
  source_id: string;
  title: string;
  updated_at: string;
  /** #5575 A6: the page's trust tier and short write origin. */
  trust_tier?: TrustTier;
  origin?: string;
}

export interface TurnContextResult {
  /** Rendered block ('' when there is nothing to inject). */
  text: string;
  /**
   * Always-loaded core block (core-memory.ts) on session-start and coreOnly
   * requests; absent from older serves and from every other trigger.
   */
  core?: { text: string; revision: string; chars_used: number; chars_limit: number; truncated: boolean; pages?: Array<{ source_id: string; slug: string; chars: number }> };
  /**
   * #5575 ENG-11, coreOnly requests: the core block's trust cache identity
   * (eligibility/generation.ts). `unchanged` answers a request whose
   * `coreIdentity` still matches, without `core`. Absent when the serve
   * cannot read it (the client then does not memoize the block).
   */
  coreTrust?: { identity: string; unchanged: boolean };
  /** Context-pressure gate (pressure.ts), serve-sourced; an older serve omits it and no notice fires. */
  pressure?: import('./pressure.ts').PressureGate;
  /** coreOnly requests: nightly learning's count line (learning/push.ts) when the note holds unseen items; an older serve omits it. */
  learned?: import('./openclaw-core.ts').LearnedLine;
  /** coreOnly requests: the at_risk block (household/at-risk.ts) when something needs the owner this week; an older serve omits it. */
  atRisk?: string;
  /** Onboarding PR 2, session-start requests that declare `sections`: the named sections, fitted and in priority order. */
  sections?: import('./session-start-sections.ts').SessionStartSection[];
  /** Onboarding PR 2: whether the first-session section was due for this request, and why not. Absent from older serves. */
  firstSession?: { due: boolean; reason?: string };
  /** Onboarding PR 2, bankOnly requests carrying `sectionAck`: what the serve recorded. */
  sectionAck?: { recorded: 'new' | 'already' | 'refused'; reason?: string };
  /** Session-start requests: the line that says private notes were left out because GBrain can't tell whose session it is (own-session.ts). */
  ownSessionNote?: string;
  /** Session-start requests of the owner's own session: something in this answer isn't open to every reader (own-notes.ts), so the hook marks what it shows. */
  privateNotes?: boolean;
  /** Reflex pointers that survived suppression + budget. */
  pointers: ReflexPointer[];
  /**
   * Volunteered pages that survived dedupe + budget — exactly what the
   * rendered text carries. Exposed so the IPC delivery point can log them to
   * context_volunteer_events with channel attribution (the #2095 feedback
   * loop); without this the hook lane fires invisibly to `--stats`/doctor.
   * Optional for wire back-compat (an older serve's block omits it).
   */
  volunteered?: VolunteeredPage[];
  /** Hot facts included after budget trimming. */
  factsCount: number;
  degradedReason?: string;
  /** pack mode — the line in `text` naming what was not read and the calls that get it (`packGapLine`). */
  gapLine?: string;
  /** pack mode — entity cards assembled for the standing entities. */
  cards?: EntityCard[];
  /** pack/delta mode — open-thread events (post-`since` in delta mode). */
  openThreads?: EntityOpenThread[];
  /** delta mode — pages updated after the cursor, OLDEST first (at-least-once cursor semantics). */
  deltaPages?: DeltaPage[];
  /**
   * delta mode — true when MORE pages changed than the fetch limit returned.
   * The caller must advance its cursor only to the newest DELIVERED page
   * (never to now()), so the overflow surfaces on the next wake.
   */
  deltaOverflow?: boolean;
  /** pack/delta mode — the hot facts included (structured, for the verb JSON). */
  facts?: TurnContextFact[];
  /** #6724 pack mode — the packed entities' own facts (each card's newest, eligibility applied), deduplicated by id. */
  entityFacts?: EntityFact[];
  /**
   * delta mode — per-arm completion captured in the SAME snapshot as the
   * arrays: `ok` (read completed), `failed` (read threw), `unknown` (the
   * deadline fired first). The verb advances only `ok` arms.
   */
  deltaArms?: { pages: ArmStatus; facts: ArmStatus; threads: ArmStatus };
  /** delta mode — every raw fact row the facts arm read (oldest first) with its collapsed representative. */
  deltaFactsRaw?: RawFactRef[];
  /** delta mode — the facts arm's limit+1 probe row when more facts are waiting. */
  deltaFactsOverflowRow?: { id: number; at: string } | null;
  /** The mode this result was assembled in. */
  mode?: ContextMode;
  /**
   * Cathedral 5 (additive, wire back-compat like `volunteered`) — banked
   * compaction-checkpoint links for the session (newest-first). Carried on
   * the pack/manifestOnly responses so the post-compaction SessionStart and
   * the OpenClaw assemble poll can render/match them. `seg` is the segment
   * content hash the harvest banked from (the poll's completion key).
   */
  checkpointLinks?: Array<{ slug: string; title: string; at?: string; n?: number; seg?: string }>;
  /** Answer to librarySlugsOnly. */
  librarySlugs?: string[];
  /** Answer to libraryAccess: digests of what lets someone read each library over a connection now (readLibraryAccessDigests). */
  libraryAccess?: Record<string, string[]>;
  /**
   * Cathedral 5 (additive) — typed ack for a bankOnly `flushCorpusFile`
   * request: the harvest was scheduled, or skipped with a reason code.
   */
  checkpointFlush?: { status: 'scheduled' | 'skipped'; reason?: string };
  /** System One (turn mode): present only when S6 recall_needed is not off — what it did this turn. */
  decide?: { recall_needed: DecideSlotMeta };
  /**
   * #5575 DX-10: authorized memories activation control withheld from this
   * block (unconfirmed, agent-written, instruction-like): a count and the
   * owner's review command, never the content.
   */
  suppressed?: SuppressionSummary;
  /**
   * Wave 5 D5 (additive, wire back-compat): the proactive brief carried in
   * `text`, present only when `context.proactive_brief` is on and the gate
   * fired. The IPC delivery point logs and ledgers these items.
   */
  brief?: import('./proactive-brief.ts').BriefView;
  bounded_memory?: BoundedMemoryResponseV1;
  /** Internal arm failures collected during assembly for pull-op bounded_memory coverage. */
  armFailures?: BoundedMemoryCoverageFailure[];
  /** Internal degraded stage entries collected during assembly for pull-op bounded_memory coverage. */
  degradedStages?: DegradedStageEntry[];
}

export interface TurnContextBoundedMemoryOpts {
  enabled?: boolean;
  surface?: BoundedMemorySurface;
  unauthorized?: boolean;
  pullOnlyClient?: boolean;
  explicitOwnerRuleRemoval?: boolean;
  project?: string | null;
  asOf?: string;
  proposedAction?: PreActionCheckInput['proposed_action'];
  preActionCheck?: PreActionCheckHook;
  producers?: readonly BoundedMemoryProducer[];
  coverageSource?: CoverageSignalSource;
  coverageFailures?: readonly BoundedMemoryCoverageFailure[];
  budgets?: BoundedMemoryBudgetsInput;
}

export interface AssembleTurnContextOpts {
  sourceId: string;
  /** Turn mode: every source the pages may come from, `sourceId` first. Absent: `sourceId` alone. */
  pageSourceIds?: string[];
  /** Recent turns, oldest → newest. Optional for pack/delta (may run cold). */
  window?: WindowTurn[];
  /** Already-surfaced context — drives slug-only suppression + volunteer dedupe. */
  priorContextText?: string;
  /** Opaque session identity — keys the hot-memory cache (CX2-11). */
  sessionId?: string;
  ownerSession?: OwnerTurnSessionContext;
  /**
   * `context.hot_memory.session_only`, read by the IPC handlers: hot facts
   * come from this session only, never from the source's newest 24h facts
   * when the session has none of its own.
   */
  sessionOnly?: boolean;
  maxBytes?: number;
  /** v0.46.15: lexical-arms kill switch — see ResolvePointersOpts.lexicalArms. */
  lexicalArms?: boolean;
  // ── v0.45.7 ambient recall ──────────────────────────────────────────────
  /** Assembly mode. Default 'turn' (existing behavior). */
  mode?: ContextMode;
  /** pack/delta — standing entity names to bundle (resolved to cards). */
  entities?: string[];
  /**
   * pack mode (explicit context_pack verb): when a free-text entity name misses
   * exact alias/title/slug lookup, fall back to zero-LLM scoped title/keyword
   * search (and matching authorized source names) across the caller's readable
   * sources so repo/topic/code brains return usable cards instead of empty packs.
   */
  fallbackToKeyword?: boolean;
  /** delta — ISO cursor; only pages/facts/threads newer than this are returned. */
  since?: string;
  /**
   * Cathedral 5 (pack mode) — banked compaction-checkpoint links to render as
   * a self-capped section (pack mode does NOT enforce maxBytes; the section
   * caps itself at CHECKPOINT_LINKS_RENDER_CAP) and carry on the result.
   */
  checkpointLinks?: TurnContextResult['checkpointLinks'];
  /**
   * delta — keyset slug paired with `since` (v0.45.7): pages are fetched with
   * `(updated_at, slug) > (since, sinceSlug)` so a >limit cluster at one
   * timestamp pages deterministically. Facts/threads still use `since` (time).
   */
  sinceSlug?: string;
  /**
   * delta — the facts arm's own keyset (contributor audit wave P0): facts
   * strictly after `(at, id)` (`id: null` = strictly after `at`). Defaults to
   * `{ at: since, id: null }`, the legacy shared time cursor.
   */
  factsAfter?: { at: string; id: number | null };
  /**
   * Widen ALL arms to include private facts. Default false = world-only
   * (the safe injected-context posture). Fail-closed: only an explicit `true`
   * widens; anything else is world. The push hook path sets `ownSession` instead.
   */
  includePrivate?: boolean;
  /**
   * turn/pack push: the brain owner's own session (own-session.ts withHookSession sets the owner's access record it needs).
   */
  ownSession?: boolean;
  /** turn push: with `ownSession`, the harness's own connection is bound to nobody, so its tools can't open private pages. */
  toolsReadWorldOnly?: boolean;
  /**
   * pack/delta (GST-687): the verb's caller is untrusted (MCP, `ctx.remote !== false`): hot and entity facts below the
   * owner's tier come back quoted, in the structured facts and the rendered text alike. The push pack sets it too
   * (#8377); the per-turn push hook always quotes its hot facts.
   */
  untrusted?: boolean;
  /** pack — cap on entity-card fan-out (default 8; push path passes smaller). */
  maxEntities?: number;
  /** pack mode — the caller could not read which entities the session holds, so the pack may miss some (#13257). */
  entitiesUnread?: boolean;
  /**
   * #6723 pack — the sources an unqualified entity name resolves in, home
   * first (verbs/entity-source.ts). Absent: `sourceId` alone.
   */
  sources?: readonly string[];
  /** #6723 pack — source-qualified entities, each resolved in its own source only (after `entities`, inside the same cap). */
  entityRefs?: ReadonlyArray<{ name: string; sourceId: string }>;
  /**
   * Wall-clock budget (ms). When set, arms race the deadline and whatever has
   * resolved is returned as a PARTIAL pack (degradedReason 'deadline'); the
   * push path passes ~TURN_CONTEXT_SERVER_BUDGET_MS so it never overruns.
   */
  deadlineMs?: number;
  /** Absolute wall-clock cutoff (epoch ms); takes precedence over deadlineMs so pre-assembly reads share one clock. */
  deadlineAt?: number;
  /**
   * #5575: the read eligibility the calling surface resolved (token floor,
   * min_trust, activation control). Absent: turn mode applies the
   * `hook.user_prompt` surface policy, pack the `context_pack` policy, delta
   * the brain's read policy.
   */
  eligibility?: ReadEligibility;
  /** #5575 ENG-15: an authorized caller asked for quarantined pages' cards (otherwise they are left out). */
  includeQuarantined?: boolean;
  /** Optional authorized project scope carried through to bounded_memory hooks/producers. */
  project?: string | null;
  boundedMemory?: TurnContextBoundedMemoryOpts;
}

/** Default entity-card fan-out cap for pack mode. */
export const PACK_DEFAULT_MAX_ENTITIES = 8;

const noopLogger = { info: () => {}, warn: () => {}, error: () => {} };

/**
 * Assemble the per-turn context block. Each section degrades independently
 * (an error in one arm empties that arm, never the whole block); the function
 * itself never throws for data reasons.
 */
export async function assembleTurnContext(
  engine: BrainEngine,
  opts: AssembleTurnContextOpts,
): Promise<TurnContextResult> {
  // v0.45.7 — mode dispatch. pack/delta run through the ambient-recall arms;
  // 'turn' (default) keeps the original per-turn path below, byte-identical.
  const mode = opts.mode ?? 'turn';
  if (mode === 'pack') return assemblePack(engine, opts);
  if (mode === 'delta') return assembleDelta(engine, opts);

  if (opts.boundedMemory?.unauthorized === true) {
    return shortCircuitUnauthorizedTurn(engine, opts, 'turn');
  }

  const maxBytes =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : TURN_CONTEXT_DEFAULT_MAX_BYTES;
  const window = Array.isArray(opts.window) ? opts.window : [];
  // System One S6 runs concurrently with the reflex arms under its own
  // deadline; the reflex block below is assembled first and stands unchanged
  // unless S6 finishes in time and acts (src/core/context/recall-needed.ts,
  // loaded lazily so pack/delta and envelope importers stay light).
  const startedAt = Date.now();
  const bmFlagPromise = opts.boundedMemory?.enabled !== undefined ? undefined : isBoundedMemoryEnabled(engine);
  bmFlagPromise?.catch(() => {});
  // #5575 (CEO-20, DX-10): one proactive policy for every arm of this turn.
  const policy: ReadEligibility = opts.eligibility ?? await proactiveEligibility({ engine }, 'hook.user_prompt').catch(() => ({ suppressFlagged: true }));
  // Pages withheld by both the pointer and the volunteer arm count once.
  const withheldPages = new Set<string>();
  const own = opts.ownSession === true && callerIsOwner();
  const readPush: StrictWorldReader = own ? async (fn) => fn() : strictWorldReader(engine);
  const tagPush = <T extends object>(record: T): T => (own ? record : tagRecordVisibility(record, 'world'));
  const open = own ? new OpenNotes(engine) : null;
  let withheldFacts = 0;
  const armFailures: BoundedMemoryCoverageFailure[] = [];
  const onWithheld = (keys: string[]) => { for (const k of keys) withheldPages.add(k); };
  const s6Module = import('./recall-needed.ts');
  // S6's search reads by its own rules, so a turn with a trust floor goes without it.
  const recall = policy.floor ? Promise.resolve(null) : s6Module.then((m) => m.startRecallNeeded(engine, { sourceId: opts.sourceId, window, sessionId: opts.sessionId, startedAt }));
  recall.catch(() => {});

  // Sections 1+2 form a dependent chain (volunteer dedupes against the
  // pointers surfaced THIS turn); section 3 is independent, so the two arms
  // run concurrently — the caller sits behind the 400ms IPC server budget
  // [G11], and serializing an independent DB read wastes it. Each arm keeps
  // its own try/catch degradation (an error empties that arm, never the block).

  // Arm A: reflex pointers → volunteered pages (one shared resolve pass, #10681/#12266).
  const pointersVolunteerArm = (async (): Promise<{
    pointers: ReflexPointer[];
    volunteered: VolunteeredPage[];
  }> => {
    // 1. Single reflex resolution with the wide volunteer pool cap; slice the
    //    top DEFAULT_MAX_POINTERS for section 1 and gate the remainder for section 2.
    let pointers: ReflexPointer[] = [];
    let volunteered: VolunteeredPage[] = [];
    let candidates: ReturnType<typeof extractCandidatesFromWindow> = [];
    let block: Awaited<ReturnType<typeof resolveEntitiesToPointers>> = null;
    try {
      candidates = extractCandidatesFromWindow(window);
      if (candidates.length) {
        block = await readPush(() => resolveEntitiesToPointers(engine, opts.sourceId, candidates, {
          ...(opts.pageSourceIds ? { sourceIds: opts.pageSourceIds } : {}),
          priorContextText: opts.priorContextText,
          suppression: 'slug-only',
          maxPointers: Math.max(DEFAULT_MAX_POINTERS, VOLUNTEER_MAX_PAGES_CAP * 2),
          lexicalArms: opts.lexicalArms,
          excludePrivate: true,
          forCaller: own,
          eligibility: policy,
          onWithheld,
          onDegraded: (stage, err) => armFailures.push(mapErrorToCoverageFailure(err, stage)),
        }));
        pointers = (block?.pointers.slice(0, DEFAULT_MAX_POINTERS) ?? []).map(tagPush);
      }
    } catch (err) { // silent-read-ok: reflex pointer failure degrades arm without aborting turn assembly
      armFailures.push(mapErrorToCoverageFailure(err, 'reflex_pointers'));
      pointers = [];
    }

    // 2. Volunteered pages (≤3), excluding slugs already surfaced as pointers
    //    this turn; priorContextText suppression handles earlier turns.
    try {
      if (block && window.length) {
        const excludeSlugs = new Set(pointers.map((p) => p.slug));
        volunteered = gateVolunteeredPointers(block, candidatesByNorm(candidates), {
          maxPages: MAX_VOLUNTEERED_PAGES,
          excludeSlugs,
          windowSize: window.length,
        }).map(tagPush);
      }
    } catch (err) { // silent-read-ok: volunteer gate failure degrades arm without aborting turn assembly
      armFailures.push(mapErrorToCoverageFailure(err, 'volunteer_gate'));
      volunteered = [];
    }
    await (open ? appendOwnRelationshipNotes(engine, open, [...pointers, ...volunteered]) : readPush(() => appendRelationshipNotes(engine, [...pointers, ...volunteered])));
    return { pointers, volunteered };
  })();

  // Arm B: hot facts through the meta-hook's cache + payload shape [ENG-11].
  //    remote: true [S3#1] gives the block what a remote MCP caller would see:
  //    world facts only, or the owner's own facts when this is the owner's session.
  const factsArm = (async (): Promise<TurnContextFact[]> => {
    try {
      const metaCtx: OperationContext = {
        engine,
        config: {} as GBrainConfig,
        logger: noopLogger,
        dryRun: false,
        remote: true, // S3#1
        sourceId: opts.sourceId,
        sessionId: opts.sessionId,
        takesHoldersAllowList: ['world'],
        ...(policy.floor ? { auth: { minTrust: policy.floor } as OperationContext['auth'] } : {}),
      };
      // #8377 (decision A): the injected facts reach a model, so a fact below the owner's tier is quoted, as on every pull path.
      // Cross-turn dedupe, same contract as volunteered pages: a fact already
      // injected this session is not repeated. In ranked mode, excludeFact filters
      // matches BEFORE selectHotMemoryFacts so topK=10 keeps its exact 25% head (3 slots)
      // whether priorContextText is empty, unrelated, or matches prior facts.
      const prior = opts.priorContextText;
      const matchesPrior = prior ? (f: TurnContextFact) => factDedupeKeys(f).some((k) => prior.includes(k)) : undefined;
      const suppressRuleMeta = await shouldSuppressRuleMetaInHotMemory(engine);
      const unfit = open ? unfitPrivateFact(namesInWindow(window), open) : undefined;
      const isExcluded = matchesPrior || suppressRuleMeta || unfit
        ? (f: TurnContextFact) => Boolean(matchesPrior?.(f)) || Boolean(unfit?.(f)) || (suppressRuleMeta && isRuleMetaFact(f as { context?: string | null }))
        : undefined;
      const meta = await readPush(() => getBrainHotMemoryMeta('turn_context', metaCtx, {
        sessionOnly: opts.sessionOnly,
        untrusted: true,
        allowWidenedFallback: true,
        forceExcludePrivate: !own,
        ...(isExcluded ? { excludeFact: (f) => isExcluded(f as TurnContextFact) } : {}),
      }));
      const hot = meta?.brain_hot_memory as { facts?: TurnContextFact[]; suppressed?: SuppressionSummary } | undefined;
      withheldFacts += hot?.suppressed?.withheld ?? 0;
      const all = Array.isArray(hot?.facts) ? [...hot.facts] : [];
      await open?.check([], all);
      return isExcluded ? all.filter((f) => !isExcluded(f)) : all;
    } catch (err) { // silent-read-ok: hot facts failure degrades arm without aborting turn assembly
      armFailures.push(mapErrorToCoverageFailure(err, 'hot_facts'));
      return [];
    }
  })();

  const turnDeadlineAt = opts.deadlineAt ?? (opts.deadlineMs ? startedAt + opts.deadlineMs : undefined);
  let reflex: { pointers: ReflexPointer[]; volunteered: VolunteeredPage[] } = { pointers: [], volunteered: [] };
  let rawFacts: TurnContextFact[] = [];
  const lastTurn = window.at(-1);
  let correctionLines: string[] = [];
  let armsTimedOut = false;
  const correctionsDue = Boolean(opts.ownerSession && lastTurn?.role === 'user' && lastTurn.text?.trim());
  const correctionsCut = correctionsDue && turnDeadlineAt !== undefined && turnDeadlineAt - Date.now() <= 25;
  let correctionsTimedOut = false;
  const correctionsArm = correctionsDue && !correctionsCut
    ? resolveDraftOnlyCorrectionLines(engine, { ...opts, ...(turnDeadlineAt !== undefined ? { deadlineAt: turnDeadlineAt } : {}) }, lastTurn!.text)
      .then((r) => { correctionsTimedOut = r.timedOut; return r.lines; })
      .catch((err) => { armFailures.push(mapErrorToCoverageFailure(err, 'draft_only_corrections')); return [] as string[]; }) // silent-read-ok: capability refusal degrades arm without dropping pointers
    : Promise.resolve([] as string[]);
  if (turnDeadlineAt !== undefined) {
    const timed = await raceDeadline(Promise.all([pointersVolunteerArm.then((r) => { reflex = r; }), factsArm.then((f) => { rawFacts = f; }), correctionsArm.then((c) => { correctionLines = c; })]).then(() => {}), Math.max(1, turnDeadlineAt - Date.now()));
    if (timed === 'deadline') {
      armsTimedOut = true;
      armFailures.push({ code: 'deadline_exceeded', stage: 'turn_context_arms', reason: 'timeout', observable: true, affects_completeness: true });
    }
  } else {
    [reflex, rawFacts, correctionLines] = await Promise.all([pointersVolunteerArm, factsArm, correctionsArm]);
  }
  const snappedCorrections = [...correctionLines];
  const textBytes = own ? Math.max(0, maxBytes - PRIVATE_NOTES_MARK_BYTES) : maxBytes;
  const contentBudget = Math.max(0, textBytes - reserveDraftOnlyCorrectionBytes(snappedCorrections, textBytes));
  let budget = renderWithinBudget(reflex.pointers, reflex.volunteered, rawFacts, contentBudget, own && opts.toolsReadWorldOnly === true);

  const s6 = turnDeadlineAt !== undefined && Date.now() >= turnDeadlineAt
    ? null
    : await s6Module.then((m) => readPush(() => m.applyRecallNeeded(engine, recall, {
      startedAt, prompt: lastTurn?.text ?? '', priorContextText: opts.priorContextText, pointers: budget.pointers, volunteered: budget.volunteered,
    }))).catch(() => null); // silent-read-ok: without the recall arm the turn keeps its first block
  if (s6?.window) {
    await open?.check([...s6.window.pointers, ...s6.window.volunteered]);
    budget = renderWithinBudget(
      s6.window.pointers.map(tagPush),
      s6.window.volunteered.map(tagPush),
      rawFacts,
      contentBudget,
      own && opts.toolsReadWorldOnly === true,
    );
  }
  const mergedCorrections = mergeDraftOnlyCorrectionsIntoTurnText(snappedCorrections, budget.text, textBytes);
  const degradedReason = budget.degradedReason ?? (armsTimedOut || correctionsCut || correctionsTimedOut ? 'server_budget' : mergedCorrections.truncated ? 'budget_trimmed' : undefined);

  const baseResult: TurnContextResult = {
    text: !open || (!snappedCorrections.length && open.allOpen([...budget.pointers, ...budget.volunteered], budget.facts)) ? mergedCorrections.text : markPrivate(mergedCorrections.text, maxBytes),
    pointers: budget.pointers,
    // Post-trim survivors: exactly the set present in `text` — never the
    // pre-budget pool (logging a trimmed-out page would corrupt precision stats).
    volunteered: budget.volunteered,
    factsCount: budget.facts.length,
    ...(degradedReason ? { degradedReason } : {}),
    ...(s6 ? { decide: { recall_needed: s6.meta } } : {}),
    ...(withheldPages.size + withheldFacts ? { suppressed: suppressionSummary(withheldPages.size + withheldFacts) } : {}),
  };
  return attachTurnBoundedMemory(engine, opts, baseResult, {
    policy,
    startedAt,
    deadlineAt: turnDeadlineAt,
    prompt: window.at(-1)?.text,
    facts: budget.facts,
    armFailures,
    bmFlagPromise,
  });
}

/**
 * 4. Render + budget [ENG-1]: trim facts first, then volunteered pages, then
 * pointers. Clones inputs so a second render (e.g. after S6 recall_needed)
 * never observes mutated arrays. In ranked modes (GST-5461), evicts non-pinned
 * tail facts worst-rank-first before touching protected recency-head facts; in
 * legacy 'recent' mode, preserves lowest-confidence-first eviction.
 */
function renderWithinBudget(
  pointers: readonly ReflexPointer[],
  volunteered: readonly VolunteeredPage[],
  facts: readonly TurnContextFact[],
  maxBytes: number,
  worldTools = false,
): {
  text: string;
  pointers: ReflexPointer[];
  volunteered: VolunteeredPage[];
  facts: TurnContextFact[];
  degradedReason?: string;
} {
  const keptPointers = [...pointers];
  const keptVolunteered = [...volunteered];
  const keptFacts = [...facts];
  let includeCue = true;
  let text = render(keptPointers, keptVolunteered, keptFacts, includeCue, worldTools);
  if (byteLen(text) <= maxBytes) {
    return { text, pointers: keptPointers, volunteered: keptVolunteered, facts: keptFacts };
  }
  // Drop the static verification cue first so recalled facts and volunteered
  // pages are never evicted just to retain boilerplate under tight budgets.
  includeCue = false;
  text = render(keptPointers, keptVolunteered, keptFacts, includeCue, worldTools);
  if (byteLen(text) <= maxBytes) {
    return { text, pointers: keptPointers, volunteered: keptVolunteered, facts: keptFacts };
  }
  const rankedMode = keptFacts.some((f) => f.lane !== undefined);
  if (rankedMode) {
    // Drop any single fact that cannot fit inside maxBytes alongside the current
    // pointers and volunteered pages before evicting shorter facts that do fit.
    for (let i = keptFacts.length - 1; i >= 0; i--) {
      if (byteLen(render(keptPointers, keptVolunteered, [keptFacts[i]!], includeCue, worldTools)) > maxBytes) {
        keptFacts.splice(i, 1);
      }
    }
    text = render(keptPointers, keptVolunteered, keptFacts, includeCue, worldTools);
  }
  while (byteLen(text) > maxBytes && keptFacts.length) {
    if (rankedMode) dropRankedFact(keptFacts);
    else dropLowestConfidence(keptFacts);
    text = render(keptPointers, keptVolunteered, keptFacts, includeCue, worldTools);
  }
  while (byteLen(text) > maxBytes && keptVolunteered.length) {
    dropLowestConfidence(keptVolunteered);
    text = render(keptPointers, keptVolunteered, keptFacts, includeCue, worldTools);
  }
  while (byteLen(text) > maxBytes && keptPointers.length) {
    dropLowestConfidence(keptPointers);
    text = render(keptPointers, keptVolunteered, keptFacts, includeCue, worldTools);
  }
  // Even the bare envelope exceeds an absurdly small budget → inject nothing.
  if (byteLen(text) > maxBytes) text = '';
  return { text, pointers: keptPointers, volunteered: keptVolunteered, facts: keptFacts, degradedReason: 'budget_trimmed' };
}

function dropRankedFact(items: TurnContextFact[]): void {
  if (!items.length) return;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i]!.lane === 'reinforced') {
      items.splice(i, 1);
      return;
    }
  }
  items.pop();
}

function byteLen(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

function dropLowestConfidence(items: Array<{ confidence: number }>): void {
  if (!items.length) return;
  let idx = 0;
  for (let i = 1; i < items.length; i++) {
    if (items[i].confidence < items[idx].confidence) idx = i;
  }
  items.splice(idx, 1);
}

/** Render the envelope + labeled sections. '' when every section is empty. */
function render(
  pointers: ReflexPointer[],
  volunteered: VolunteeredPage[],
  facts: TurnContextFact[],
  includeCue = true,
  worldTools = false,
): string {
  if (!pointers.length && !volunteered.length && !facts.length) return '';
  const lines: string[] = worldTools ? [OWN_SESSION_CUE, '', TURN_CONTEXT_ENVELOPE] : [TURN_CONTEXT_ENVELOPE];
  if (pointers.length) {
    lines.push('', '## Brain pages mentioned this turn', ...(worldTools ? [] : [GET_PAGE_REACH]));
    for (const p of pointers) lines.push(renderPointerLine(p, !worldTools));
  }
  if (volunteered.length) {
    lines.push('', '## Brain pages the brain volunteers');
    for (const v of volunteered) {
      const syn = v.trust_tier ? ` — ${renderTrustedInline(v.synopsis, labelOf(v))}` : v.synopsis ? ` — ${v.synopsis}` : '';
      lines.push(`- **${v.display}** → \`${v.slug}\` (${v.confidence.toFixed(2)}, ${v.rationale})${syn}${versionNote(v)}`);
    }
  }
  if (facts.length) lines.push('', '## Hot memory (recent facts)', ...facts.map(renderFactLine));
  if (includeCue && !worldTools) lines.push('', PROACTIVE_CONTEXT_VERIFICATION_CUE);
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────
// v0.45.7 ambient recall — pack / delta modes (issue #1)
// ─────────────────────────────────────────────────────────────────────────

function clampPositive(n: number | undefined, dflt: number): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt;
}

/**
 * Cursor comparison robust to timestamp FORMAT differences (ISO vs PG local-tz
 * text vs bare 'YYYY-MM-DD' dates). Parses both to epoch when possible; falls
 * back to lexicographic only when neither parses. Exported: the verb handlers
 * apply the same filter when they recompute budget-packed sets.
 */
export function isAfter(value: string | null | undefined, since: string): boolean {
  if (typeof value !== 'string' || !value) return false;
  const v = Date.parse(value);
  const s = Date.parse(since);
  if (Number.isFinite(v) && Number.isFinite(s)) return v > s;
  return value > since;
}

/**
 * An open thread is new after the cursor when its event is, or when it was saved after the cursor: a timeline entry is
 * dated by its day (midnight UTC), which is before any cursor taken later the same day.
 */
export function isThreadAfter(thread: Pick<EntityOpenThread, 'date' | 'recorded_at'>, since: string): boolean {
  return isAfter(thread.date, since) || isAfter(thread.recorded_at, since);
}

/**
 * Hot-facts arm shared by pack/delta. World-only unless `remote === false`
 * (include_private). Fail-soft: any error empties the arm, never throws.
 */
async function fetchHotFacts(
  engine: BrainEngine,
  opts: AssembleTurnContextOpts,
  remote: boolean,
  floor?: TrustTier,
  strictWorld?: StrictWorldReader,
  suppressRuleMetaOverride?: boolean,
): Promise<{ facts: TurnContextFact[]; withheld: number; incomplete?: boolean; failure?: BoundedMemoryCoverageFailure }> {
  let incomplete = false;
  try {
    const metaCtx: OperationContext = {
      engine,
      config: {} as GBrainConfig,
      logger: noopLogger,
      dryRun: false,
      remote, // false only when include_private explicitly widened the pack
      sourceId: opts.sourceId,
      sessionId: opts.sessionId,
      takesHoldersAllowList: ['world'],
      // #5575 CEO-18: the calling connection's floor keys and filters hot memory too.
      ...(floor ? { auth: { minTrust: floor } as OperationContext['auth'] } : {}),
    };
    const suppressRuleMeta = suppressRuleMetaOverride ?? await shouldSuppressRuleMetaInHotMemory(engine);
    const open = opts.ownSession === true && callerIsOwner() ? new OpenNotes(engine) : undefined;
    const unfit = open ? unfitPrivateFact(namesOfEntities(opts.entities ?? []), open) : undefined;
    const excludeRuleMeta = (f: Pick<TurnContextFact, 'id' | 'fact' | 'entity_slug' | 'context'>) => (suppressRuleMeta && isRuleMetaFact(f)) || Boolean(unfit?.(f));
    const runHot = () => getBrainHotMemoryMeta('turn_context', metaCtx, {
      sessionOnly: opts.sessionOnly,
      untrusted: opts.untrusted === true,
      allowWidenedFallback: true,
      onIncomplete: () => { incomplete = true; },
      ...(strictWorld ? { forceExcludePrivate: true } : {}),
      ...(suppressRuleMeta || unfit ? { excludeFact: excludeRuleMeta } : {}),
    });
    const meta = strictWorld ? await strictWorld(runHot) : await runHot();
    const hot = meta?.brain_hot_memory as { facts?: TurnContextFact[]; suppressed?: SuppressionSummary } | undefined;
    if (Array.isArray(hot?.facts)) await open?.check([], hot.facts);
    const facts = Array.isArray(hot?.facts) ? hot.facts.filter(f => (!floor || admitsTrust(f.trust_tier ?? 'unknown', floor)) && !excludeRuleMeta(f)) : [];
    return { facts, withheld: hot?.suppressed?.withheld ?? 0, incomplete };
  } catch (err) { // silent-read-ok: pack hot-facts error empties arm and surfaces coverage failure
    return { facts: [], withheld: 0, failure: mapErrorToCoverageFailure(err, 'hot_facts') };
  }
}

/** Whether an entity name names this source, for the keyword fallback. */
function matchesSourceName(sourceId: string, name: string, slugify: (s: string) => string): boolean {
  const srcLc = sourceId.toLowerCase();
  const nameLc = name.trim().toLowerCase();
  if (!nameLc) return false;
  if (srcLc === nameLc) return true;
  const slug = slugify(nameLc);
  if (slug.length < 2) return false;
  return srcLc === slug || srcLc.startsWith(`${slug}-`) || srcLc.endsWith(`-${slug}`) || srcLc.includes(`-${slug}-`);
}

/** The pages a name without a card could stand for, each once with its best rank and score; `shown` already has a card. */
function fallbackCandidates(shown: ReadonlySet<string>) {
  const candidates: Array<{ source_id: string; slug: string; rank: number; score: number }> = [];
  const byKey = new Map<string, (typeof candidates)[number]>();
  const pushCand = (source_id: string, slug: string, rank: number, score: number) => {
    const k = pageKey({ source_id, slug });
    if (shown.has(k)) return;
    const prev = byKey.get(k);
    if (!prev) {
      const entry = { source_id, slug, rank, score };
      byKey.set(k, entry);
      candidates.push(entry);
    } else if (rank < prev.rank || (rank === prev.rank && score > prev.score)) {
      prev.rank = rank;
      prev.score = score;
    }
  };
  return { candidates, pushCand };
}

type FallbackCandidates = ReturnType<typeof fallbackCandidates>;
const byRank = (a: FallbackCandidates['candidates'][number], b: FallbackCandidates['candidates'][number]) => a.rank - b.rank || b.score - a.score;

/** The strict hits of one search arm, as candidates of its rank. */
function pushHits(hits: SearchResult[] | undefined, rank: number, nameSources: readonly string[], pushCand: FallbackCandidates['pushCand']): void {
  for (const h of hits ?? []) if (!h.keyword_relaxed) pushCand(h.source_id ?? nameSources[0]!, h.slug, rank, Number(h.score ?? 0));
}

/** A read's value or its error, for one whose failure is told where its answer is used. */
async function settled<T>(read: () => Promise<T>): Promise<{ value?: T; failed?: { error: unknown } }> {
  try { return { value: await read() }; } catch (error) { return { failed: { error } }; } // silent-read-ok: the caller tells the failure
}

/** The asked names, each once: the same name in the same sources is one lookup, one card and one count. */
function distinctNames<T extends { name: string; sources: readonly string[] }>(names: T[]): T[] {
  const seen = new Set<string>();
  return names.filter((n) => {
    const key = JSON.stringify([n.name.trim().toLowerCase(), n.sources]);
    return !seen.has(key) && seen.add(key);
  });
}

/**
 * Leaves a page below the trust floor, or one agent activation suppresses, out while its name is looked up. Every name
 * then costs the same reads whether its page is missing or kept from this caller, so what the pack says of a lookup
 * that failed or ran out of time does not tell the two apart (#13257). Undefined when the policy leaves nothing out.
 */
function pageOmitter(engine: BrainEngine, policy: ReadEligibility, onSuppressed: () => void): OmitPage | undefined {
  if (!policy.floor && !policy.suppressFlagged) return undefined;
  return async (pages) => {
    const verdicts = await pageActivationVerdicts(engine, pages, policy, { guestMarks: false });
    return (page) => {
      const verdict = verdicts.get(pageKey(page));
      if (verdict?.suppressed) onSuppressed();
      return verdict !== undefined && (verdict.suppressed || verdict.belowFloor);
    };
  };
}

/**
 * pack mode — session-start / post-compaction bundle for a set of standing
 * entities: entity cards + open-threads + hot facts. World-only by default;
 * include_private widens the card + facts arms in lockstep. The saved facts are
 * read beside the cards on Postgres and before them on a single connection
 * (PGLite), so slow cards never use up the facts' time (#13257). Cards are taken
 * in sequence, so a deadline keeps the ones already built; off a single
 * connection the next ones are read meanwhile (`packReads`). What was not read
 * is named in the pack's text (`packGapLine`).
 */
async function assemblePack(
  engine: BrainEngine,
  opts: AssembleTurnContextOpts,
): Promise<TurnContextResult> {
  if (opts.boundedMemory?.unauthorized === true) {
    return shortCircuitUnauthorizedTurn(engine, opts, 'pack');
  }
  const remote = opts.includePrivate !== true; // fail-closed: only explicit true widens
  const maxEntities = clampPositive(opts.maxEntities, PACK_DEFAULT_MAX_ENTITIES);
  const sources = opts.sources?.length ? opts.sources : [opts.sourceId];
  const requested = distinctNames([
    ...(opts.entities ?? []).filter((e) => typeof e === 'string' && e.trim()).map((name) => ({ name, sources, isRef: false })),
    ...(opts.entityRefs ?? []).map((ref) => ({ name: ref.name, sources: [ref.sourceId], isRef: true })),
  ]);
  const entities = requested.slice(0, maxEntities);

  // Cards and their newer mentions are keyed by (source_id, slug): two pages sharing a slug in two sources are two entities.
  const packStartedAt = Date.now();
  const packBmFlagPromise = opts.boundedMemory?.enabled !== undefined ? undefined : isBoundedMemoryEnabled(engine);
  packBmFlagPromise?.catch(() => {});
  const own = opts.ownSession === true && callerIsOwner();
  const isStrictPushPack = remote && !own && opts.boundedMemory?.surface !== 'context_pack_pull' && opts.boundedMemory?.enabled !== false;
  const packArmFailures: BoundedMemoryCoverageFailure[] = [];
  const packDegradedStages: DegradedStageEntry[] = [];
  const acc: { cards: EntityCard[]; facts: TurnContextFact[]; entityFacts: EntityFact[]; withheld: number; mentions: Map<string, NewerMentions> } = { cards: [], facts: [], entityFacts: [], withheld: 0, mentions: new Map() };
  const keyOf = (c: EntityCard) => pageKey({ source_id: c.entity.source_id, slug: c.entity.slug });
  const deadlineAt =
    typeof opts.deadlineAt === 'number' && opts.deadlineAt > 0
      ? opts.deadlineAt
      : (typeof opts.deadlineMs === 'number' && opts.deadlineMs > 0 ? Date.now() + opts.deadlineMs : null);
  let cooperativeCutoff = false;
  // #5575 (CEO-20): context_pack is a proactive surface.
  const policy: ReadEligibility = opts.eligibility ?? await proactiveEligibility({ engine }, 'context_pack').catch(() => ({ suppressFlagged: true }));
  let packSuppressRuleMeta = false;
  let factsRead = 'pending' as 'pending' | 'ok' | 'incomplete';
  let mentionsDone = false;
  const unreadCards = new Set(requested);
  const readFacts = async () => {
    const hot = await fetchHotFacts(engine, opts, remote, policy.floor, strictWorld, packSuppressRuleMeta);
    acc.facts = hot.facts;
    acc.withheld += hot.withheld;
    if (hot.failure) packArmFailures.push(hot.failure);
    factsRead = hot.failure || hot.incomplete ? 'incomplete' : 'ok';
  };
  const readCard = async (name: string, nameSources: readonly string[]) => {
    let withheld = 0;
    const build = () => buildEntityCard(engine, nameSources[0]!, name, { remote, readerRemote: opts.untrusted === true, eligibility: policy, omitQuarantined: opts.includeQuarantined !== true, sources: nameSources, suggest: false,
      omitPage: pageOmitter(engine, policy, () => { withheld++; }), ...(isStrictPushPack ? { forceExcludePrivate: true } : {}) });
    const res = strictWorld ? await strictWorld(build) : await build();
    if (!res.found || !res.card) return { res, withheld };
    // The card's OWN source decides activation: a same-slug page in another source never gates or admits it.
    const ref = { source_id: res.card.entity.source_id, slug: res.card.entity.slug };
    const verdicts = await settled(() => pageActivationVerdicts(engine, [ref], policy));
    return { res, withheld, verdict: verdicts.value?.get(pageKey(ref)), failed: verdicts.failed };
  };
  const admitCard = ({ res, verdict, failed }: Awaited<ReturnType<typeof readCard>>): boolean => {
    if (!res.found || !res.card || acc.cards.some((c) => keyOf(c) === keyOf(res.card!))) return false;
    if (failed) throw failed.error;
    if (verdict?.suppressed) { acc.withheld++; return false; }
    // Under trust.agent_activation=allow (the default) a flagged entity page stays, labeled unconfirmed.
    if (verdict && !verdict.belowFloor) {
      const { card: cleanedCard, factRows: cardFactRows } = filterRuleMetaCardFacts(res.card, res.factRows, packSuppressRuleMeta, copyRecordVisibility);
      acc.cards.push(verdict.unconfirmed ? copyRecordVisibility(cleanedCard, { ...cleanedCard, unconfirmed: true as const }) : cleanedCard);
      acc.entityFacts.push(...entityFactsOf(cleanedCard, cardFactRows, isStrictPushPack).filter((f) => !acc.entityFacts.some((e) => e.id === f.id)));
      return true;
    }
    return false;
  };
  // Cooperative deadline (perf review): raceDeadline abandons but cannot stop
  // the build, and on PGLite's single connection orphaned card queries would
  // queue AHEAD of the caller's next work. Check between iterations so no new
  // query is issued after the deadline fires.
  const strictWorld = isStrictPushPack ? strictWorldReader(engine) : undefined;
  const pastDeadline = () => deadlineAt !== null && Date.now() >= deadlineAt;
  const reads = packReads(engine, pastDeadline);
  const build = (async () => {
    const modeMs = deadlineAt !== null ? Math.max(10, Math.min(500, deadlineAt - Date.now())) : 500;
    packSuppressRuleMeta = await shouldSuppressRuleMetaInHotMemory(engine, { timeoutMs: modeMs });
    if (deadlineAt !== null && Date.now() >= deadlineAt) { cooperativeCutoff = true; return; }
    const mentionsEnabled = isNewerMentionsEnabled(engine).then((on) => { mentionsDone = !on; return on; });
    const facts = readFacts();
    if (engine.capabilities?.has('single_owner')) await facts;
    const missed: typeof entities = [];
    const nameCard = ({ name, sources: nameSources }: (typeof entities)[number]) => [`name:${JSON.stringify([name, nameSources])}`, () => readCard(name, nameSources)] as const;
    for (const entity of entities) reads.ahead(...nameCard(entity));
    for (const entity of entities) {
      const { isRef } = entity;
      if (deadlineAt !== null && Date.now() >= deadlineAt) { cooperativeCutoff = true; return; }
      try {
        const read = await reads.get(...nameCard(entity));
        const { res } = read;
        acc.withheld += read.withheld;
        if (res.degraded?.length) packDegradedStages.push(...res.degraded);
        const admitted = admitCard(read);
        if (!res.found && !isRef && !res.withheld && !res.degraded?.length && opts.fallbackToKeyword === true) missed.push(entity);
        if (!(admitted && res.incomplete) && !res.degraded?.length) unreadCards.delete(entity);
      } catch (err) { // silent-read-ok: skip a single failing entity lookup unless an engine capability refusal fires
        rethrowCapabilityRefusal(err);
        packArmFailures.push(mapErrorToCoverageFailure(err, 'entity_card_lookup'));
      }
    }
    // GST-6367: explicit context_pack calls naming repos/projects/topics on a code/PR/conversation brain
    // miss exact alias/title/slug lookup. Fall back to zero-LLM scoped title+keyword search (and matching
    // authorized source names) within the caller's readable sources so cards are non-empty while keeping
    // private-page, quarantine, trust-floor, and source-scope invariants identical to exact cards.
    if (missed.length > 0 && acc.cards.length < maxEntities) {
      let excludePrivate: boolean | undefined;
      let slugifyFn: ((s: string) => string) | undefined;
      try {
        const [{ resolveExcludePrivatePages }, { slugify }] = await Promise.all([
          import('../search/private-visibility.ts'),
          import('../entities/resolve.ts'),
        ]);
        excludePrivate = isStrictPushPack ? true : await resolveExcludePrivatePages(engine, remote ? undefined : false);
        slugifyFn = slugify;
      } catch (err) { // silent-read-ok: best-effort context_pack fallback setup skips fallback without dropping hot facts
        rethrowCapabilityRefusal(err);
      }
      if (excludePrivate !== undefined && slugifyFn) {
      const FALLBACK_SEARCH_LIMIT = 6;
      const capFor = (i: number) => {
        const remainingSlots = maxEntities - acc.cards.length;
        return missed.length === 1
          ? Math.min(3, remainingSlots)
          : Math.min(2, Math.max(1, Math.ceil(remainingSlots / (missed.length - i))));
      };
      const pageCard = (c: { source_id: string; slug: string }) => [`page:${pageKey(c)}`, () => readCard(c.slug, [c.source_id])] as const;
      /** The title and keyword hits of one missed name; the cards they lead to are started right away. */
      const searchName = async (i: number) => {
        const { name, sources: nameSources } = missed[i]!;
        const lexicalQuery = sanitizeLiteralWebsearchQuery(name);
        if (!lexicalQuery) return undefined;
        const searchScope = {
          limit: Math.max(FALLBACK_SEARCH_LIMIT, capFor(i) * 3),
          sourceIds: [...nameSources],
          excludePrivate,
          requireSafeChunks: opts.untrusted === true || remote,
          ...(policy.floor ? { minTrust: policy.floor } : {}),
          ...(policy.suppressFlagged ? { suppressFlagged: true } : {}),
        };
        const byTitle = settled(() => engine.searchTitles(lexicalQuery, searchScope));
        if (!reads.early) await byTitle;
        const byKeyword = pastDeadline() ? undefined : settled(() => engine.searchKeyword(lexicalQuery, searchScope));
        const hits = [await byTitle, await byKeyword] as const;
        const { candidates, pushCand } = fallbackCandidates(new Set(acc.cards.map(keyOf)));
        hits.forEach((arm, rank) => pushHits(arm?.value, rank, nameSources, pushCand));
        for (const cand of candidates.sort(byRank).slice(0, capFor(i))) reads.ahead(...pageCard(cand));
        return hits;
      };
      const nameSearch = (i: number) => [`search:${i}`, () => searchName(i)] as const;
      missed.forEach((_, i) => reads.ahead(...nameSearch(i)));
      for (let i = 0; i < missed.length && acc.cards.length < maxEntities; i++) {
        if (deadlineAt !== null && Date.now() >= deadlineAt) { cooperativeCutoff = true; return; }
        const { name, sources: nameSources } = missed[i]!;
        const perEntityCap = capFor(i);
        const { candidates, pushCand } = fallbackCandidates(new Set(acc.cards.map(keyOf)));
        for (const [rank, arm] of (await reads.get(...nameSearch(i)) ?? []).entries()) {
          if (arm?.failed) {
            rethrowCapabilityRefusal(arm.failed.error);
            packArmFailures.push(mapErrorToCoverageFailure(arm.failed.error, rank === 0 ? 'title_arm_failed' : 'keyword_arm_failed'));
          }
          pushHits(arm?.value, rank, nameSources, pushCand);
          if (rank === 0 && pastDeadline()) { cooperativeCutoff = true; return; }
        }
        if (!candidates.some((c) => c.rank < 2)) {
          const listLimit = Math.max(perEntityCap * 4, 16);
          const excludeSlugPrefixes = resolveHardExcludes();
          for (const src of nameSources) {
            if (!matchesSourceName(src, name, slugifyFn)) continue;
            if (deadlineAt !== null && Date.now() >= deadlineAt) { cooperativeCutoff = true; return; }
            try {
              const pages = await engine.listPages({
                sourceId: src,
                limit: listLimit,
                sort: 'updated_desc',
                excludePrivate,
                excludeSlugPrefixes,
              });
              for (const pg of pages) {
                if (pg.type === QUESTION_PAGE_TYPE || pg.frontmatter?.[PINNED_QUESTION_MARKER] != null) continue;
                if (opts.includeQuarantined !== true && isQuarantined(pg.frontmatter)) continue;
                pushCand(src, pg.slug, 2, 0);
              }
            } catch (err) { // silent-read-ok: best-effort context_pack source listing skips one failing source
              rethrowCapabilityRefusal(err);
              packArmFailures.push(mapErrorToCoverageFailure(err, 'fallback_list_pages'));
            }
          }
        }
        candidates.sort(byRank);
        for (const cand of candidates.slice(0, perEntityCap)) reads.ahead(...pageCard(cand));
        let added = 0;
        for (const cand of candidates) {
          if (added >= perEntityCap || acc.cards.length >= maxEntities) break;
          if (deadlineAt !== null && Date.now() >= deadlineAt) { cooperativeCutoff = true; return; }
          try {
            const read = await reads.get(...pageCard(cand));
            const { res } = read;
            acc.withheld += read.withheld;
            if (res.degraded?.length) packDegradedStages.push(...res.degraded);
            if (admitCard(read)) {
              added++;
              if (res.incomplete) unreadCards.add(missed[i]!);
            }
          } catch (err) { // silent-read-ok: best-effort context_pack fallback skips one unreadable candidate card
            rethrowCapabilityRefusal(err);
            packArmFailures.push(mapErrorToCoverageFailure(err, 'fallback_entity_card'));
          }
        }
      }
      }
    }
    await facts;
    if (deadlineAt !== null && Date.now() >= deadlineAt) { cooperativeCutoff = true; return; }
    // Newer mentions read last: a deadline drops them before a card or a fact.
    if (!acc.cards.length || !(await mentionsEnabled)) return;
    const { resolveExcludePrivatePages } = await import('../search/private-visibility.ts');
    const excludePrivate = isStrictPushPack ? true : await resolveExcludePrivatePages(engine, remote ? undefined : false);
    const read = await readPackMentions(engine, acc.cards, acc.mentions, {
      excludePrivate, keepVisibility: remote ? ['world'] : ['private', 'world'], eligibility: policy, includeQuarantined: opts.includeQuarantined === true, deadlineAt,
      run: strictWorld ?? ((read) => read()), reads,
      cost: (card) => renderNewerMentionLines(card, sources[0], opts.untrusted === true).join('\n').length + 1,
    });
    if (read === 'deadline') cooperativeCutoff = true;
    mentionsDone = read === 'complete';
  })();

  const remainingMs = deadlineAt !== null ? Math.max(1, deadlineAt - Date.now()) : undefined;
  const racedReason = await raceDeadline(build, remainingMs);
  const degradedReason = racedReason ?? (cooperativeCutoff ? 'deadline' : undefined);
  // Snapshot copies (adversarial review P3): on a deadline return, `build` is
  // still running and keeps MUTATING acc — a live array reference in the
  // response could diverge from the rendered text after the first await
  // downstream. Copies freeze the delivered view.
  const mentions = new Map(acc.mentions);
  const cards = acc.cards.map((c) => (mentions.has(keyOf(c)) ? copyRecordVisibility(c, { ...c, newer_mentions: mentions.get(keyOf(c)) }) : c));
  const facts = [...acc.facts];
  const unread: PackGaps = { facts: factsRead !== 'ok', cards: unreadCards.size, names: requested.length, mentions: cards.length > 0 && !mentionsDone, ...(opts.entitiesUnread ? { someEntities: true } : {}) };
  // GST-687: an entity fact reaches an untrusted reader as hot memory does (quoteFacts); a failed lookup withholds them,
  // counted in `suppressed` as recall counts its own (#8377).
  let unquotable = 0;
  const efVisById = new Map(acc.entityFacts.map((ef) => [ef.id, ef] as const));
  const entityFacts = opts.untrusted === true
    ? (await quoteFacts(engine, [...acc.entityFacts], true).catch((err) => {
        rethrowCapabilityRefusal(err);
        packArmFailures.push(mapErrorToCoverageFailure(err, 'quote_facts'));
        unquotable = acc.entityFacts.length;
        return [];
      })).map((q) => {
        const orig = efVisById.get(q.id);
        return orig ? copyRecordVisibility(orig, q) : q;
      })
    : [...acc.entityFacts];
  const withheld = acc.withheld + unquotable;
  const gapLine = packGapLine({ ...unread, facts: unread.facts || unquotable > 0 });
  // `since` filter (adversarial review: was documented but dead) — open-thread
  // events are cut to those after the cursor, matching the verb contract.
  const since = typeof opts.since === 'string' && opts.since.trim() ? opts.since : undefined;
  const openThreads = cards
    .flatMap((c) => c.open_threads ?? [])
    .filter((t) => !since || isThreadAfter(t, since));
  const text = renderPack(cards, openThreads, facts, opts.checkpointLinks, sources[0], entityFacts, opts.untrusted === true, gapLine);
  const packResult: TurnContextResult = {
    text,
    pointers: [],
    factsCount: facts.length,
    cards,
    openThreads,
    facts,
    ...(entityFacts.length ? { entityFacts } : {}),
    mode: 'pack',
    ...(opts.checkpointLinks?.length ? { checkpointLinks: opts.checkpointLinks } : {}),
    ...(degradedReason ? { degradedReason } : {}),
    ...(withheld ? { suppressed: suppressionSummary(withheld) } : {}),
    ...(gapLine ? { gapLine } : {}),
    ...(packArmFailures.length ? { armFailures: [...packArmFailures] } : {}),
    ...(packDegradedStages.length ? { degradedStages: [...packDegradedStages] } : {}),
  };
  return attachPackBoundedMemory(engine, opts, packResult, {
    remote,
    sources,
    entities: entities.map((e) => e.name),
    policy,
    startedAt: packStartedAt,
    deadlineAt,
    cards,
    facts,
    entityFacts,
    degradedReason,
    degradedStages: packDegradedStages,
    armFailures: packArmFailures,
    bmFlagPromise: packBmFlagPromise,
  });
}

/**
 * delta mode — "what changed since `since`": pages updated after the cursor +
 * hot facts newer than the cursor + open-thread events after the cursor.
 */
/** Max changed pages fetched per delta call (+1 probe row detects overflow). */
export const DELTA_PAGE_FETCH_LIMIT = 50;
/** Max facts fetched per delta call (+1 probe row detects overflow). */
export const DELTA_FACT_FETCH_LIMIT = 50;

async function assembleDelta(
  engine: BrainEngine,
  opts: AssembleTurnContextOpts,
): Promise<TurnContextResult> {
  const remote = opts.includePrivate !== true;
  const since = typeof opts.since === 'string' && opts.since.trim() ? opts.since : undefined;
  // #5575: delta is an explicit read (labels, floor, quarantined-page hiding), not activation-controlled.
  const policy: ReadEligibility = opts.eligibility ?? await resolveReadEligibility({ engine }).catch(() => ({}));
  // Each arm publishes its result in ONE assignment when it completes, so the
  // snapshot taken after the deadline race sees an arm either whole or absent
  // (`unknown`), never half-filled.
  const acc: {
    pages?: { status: 'ok'; rows: DeltaPage[]; overflow: boolean } | { status: 'failed' };
    facts?:
      | { status: 'ok'; facts: TurnContextFact[]; raw: RawFactRef[]; overflowRow: { id: number; at: string } | null }
      | { status: 'failed' };
    threads?: { status: ArmStatus; items: EntityOpenThread[] };
  } = {};
  const deadlineAt =
    typeof opts.deadlineMs === 'number' && opts.deadlineMs > 0 ? Date.now() + opts.deadlineMs : null;
  const pastDeadline = () => deadlineAt !== null && Date.now() >= deadlineAt;

  const sources = opts.sources && opts.sources.length > 1 ? [...opts.sources] : null;
  const build = (async () => {
    if (since) {
      try {
        // OLDEST first + limit+1 probe: with the (updated_at, slug) TOTAL order
        // the delivered set is a contiguous prefix from the cursor, so the
        // caller advances its keyset to the last DELIVERED (ts, slug) and the
        // tail surfaces on the next wake — at-least-once, and a >limit cluster
        // at ONE timestamp pages cleanly via the slug keyset (red-team F1).
        const pages = await engine.listPages({
          ...(opts.sinceSlug !== undefined
            ? { updatedAfterKeyset: { updatedAt: since, slug: opts.sinceSlug } }
            : { updated_after: since }),
          ...(sources ? { sourceIds: sources } : { sourceId: opts.sourceId }),
          // Match the facts + entity-card arms: delta is world-only unless a
          // trusted local caller explicitly sets includePrivate.  Without
          // this engine-level filter, a default/remote delta exposed private
          // page titles and slugs even though its fact payload was filtered.
          excludePrivate: remote,
          // The floor belongs in the read too (#13538): hidden after it, a full window of low-trust pages (one mail
          // sync) held the cursor in front of everything newer, on every wake.
          ...(policy.floor ? { minTrust: policy.floor } : {}),
          limit: DELTA_PAGE_FETCH_LIMIT + 1,
          sort: 'updated_asc',
        });
        const pageUpdatedIso = (p: (typeof pages)[number]) =>
          p.updated_at_iso ?? (p.updated_at instanceof Date ? p.updated_at.toISOString() : String(p.updated_at));
        let window = pages.slice(0, DELTA_PAGE_FETCH_LIMIT);
        let overflow = pages.length > DELTA_PAGE_FETCH_LIMIT;
        // #12126: on a multi-source federated delta, never split an identical
        // (updated_at, slug) tie across the page boundary, or advancing the
        // v1 (updated_at, slug) cursor would skip the undelivered peer row.
        if (sources && overflow) {
          const bound = pages[DELTA_PAGE_FETCH_LIMIT]!;
          const boundTs = toMicroIso(pageUpdatedIso(bound));
          let cut = window.length;
          while (cut > 0 && window[cut - 1]!.slug === bound.slug && toMicroIso(pageUpdatedIso(window[cut - 1]!)) === boundTs) cut--;
          if (cut > 0) {
            window = window.slice(0, cut);
          } else {
            const expanded = await engine.listPages({
              ...(opts.sinceSlug !== undefined
                ? { updatedAfterKeyset: { updatedAt: since, slug: opts.sinceSlug } }
                : { updated_after: since }),
              sourceIds: sources,
              excludePrivate: remote,
              ...(policy.floor ? { minTrust: policy.floor } : {}),
              limit: sources.length + 1,
              sort: 'updated_asc',
            });
            let eCut = Math.min(expanded.length, sources.length);
            if (expanded.length > sources.length) {
              const nextRow = expanded[sources.length]!;
              const nextTs = toMicroIso(pageUpdatedIso(nextRow));
              while (eCut > 0 && expanded[eCut - 1]!.slug === nextRow.slug && toMicroIso(pageUpdatedIso(expanded[eCut - 1]!)) === nextTs) eCut--;
            }
            window = expanded.slice(0, eCut);
            overflow = expanded.length > window.length;
          }
        }
        const pageSource = (p: (typeof pages)[number]) => p.source_id ?? opts.sourceId;
        // Labels are best-effort on an unfloored read; with a floor, an unreadable tier fails the arm closed.
        const verdicts = await pageActivationVerdicts(engine, window.map(p => ({ source_id: pageSource(p), slug: p.slug })), { floor: policy.floor })
          .catch((error: unknown) => {
            if (policy.floor) throw error;
            return new Map(window.map(p => [pageKey({ source_id: pageSource(p), slug: p.slug }),
              { tier: 'unknown' as const, origin: { channel: 'unrecorded' }, belowFloor: false, suppressed: false, unconfirmed: false }]));
          });
        acc.pages = {
          status: 'ok',
          overflow,
          rows: window.flatMap((p) => {
            const v = verdicts.get(pageKey({ source_id: pageSource(p), slug: p.slug }));
            return v && !v.belowFloor ? [{ p, trust: { ...trustFields(v.tier, v.origin), ...(v.unconfirmed ? { unconfirmed: true as const } : {}), ...('guest' in v && v.guest ? { origin: 'guest', guest: v.guest } : {}) } }] : [];
          }).map(({ p, trust }) => ({
            slug: p.slug,
            source_id: pageSource(p),
            title: p.title,
            // Column-precision cursor: `next_cursor.since` minted from a JS Date
            // re-selects every same-millisecond row on the next wake.
            updated_at: pageUpdatedIso(p),
            ...trust,
          })),
        };
      } catch {
        acc.pages = { status: 'failed' };
      }
    }
    // Facts arm: query the store DIRECTLY by recording time (pre-landing
    // review): the hot-memory meta hook's fallback window is 24h/topK-25, so a
    // cursor older than a day would silently miss facts recorded between the
    // cursor and yesterday. Contributor audit wave P0: OLDEST first after the
    // arm's own (created_at, id) keyset with a limit+1 probe, so the facts
    // dropped by the limit are the NEWEST ones, past the advanced keyset.
    if (!pastDeadline()) {
      try {
        const after = opts.factsAfter ?? (since ? { at: since, id: null } : null);
        const { resolveExcludePrivatePages, worldOnlyFacts } = await import('../search/private-visibility.ts');
        const visibility = worldOnlyFacts(remote) ? (['world'] as ('private' | 'world')[]) : undefined;
        const excludePrivate = await resolveExcludePrivatePages(engine, remote ? undefined : false);
        const keysetOpts = { activeOnly: true, limit: DELTA_FACT_FETCH_LIMIT + 1, visibility, excludePrivate, fingerprint: true, eligibility: { floor: policy.floor } };
        const keysetAfter = after ? { createdAt: after.at, id: after.id } : null;
        const iso = (r: { created_at_iso?: string; created_at: Date }) => r.created_at_iso ?? r.created_at.toISOString();
        const cmpAsc = (a: { created_at_iso?: string; created_at: Date; id: number }, b: { created_at_iso?: string; created_at: Date; id: number }) => {
          const ta = toMicroIso(iso(a)), tb = toMicroIso(iso(b));
          return ta < tb ? -1 : ta > tb ? 1 : a.id - b.id;
        };
        const rows = sources
          ? (await Promise.all(sources.map(src => engine.listFactsKeyset(src, keysetAfter, keysetOpts)))).flat().sort(cmpAsc)
          : await engine.listFactsKeyset(opts.sourceId, keysetAfter, keysetOpts);
        const kept = rows.slice(0, DELTA_FACT_FETCH_LIMIT);
        const probe = rows.length > DELTA_FACT_FETCH_LIMIT ? rows[DELTA_FACT_FETCH_LIMIT] : null;
        const suppressRuleMeta = await shouldSuppressRuleMetaInHotMemory(engine);
        const suppressedIds = suppressRuleMeta ? new Set(kept.filter(isRuleMetaFact).map((r) => r.id)) : null;
        const keptVisible = suppressedIds && suppressedIds.size > 0 ? kept.filter((r) => !suppressedIds.has(r.id)) : kept;
        const members = new Map<number, number>();
        // #5888: duplicates collapse to their newest representative, as in hot memory.
        let collapsed: Awaited<ReturnType<typeof collapseHotFacts<(typeof kept)[number]>>>;
        if (sources) {
          const bySource = new Map<string, typeof keptVisible>();
          for (const r of keptVisible) {
            const src = r.source_id ?? opts.sourceId;
            bySource.set(src, [...(bySource.get(src) ?? []), r]);
          }
          const parts = await Promise.all([...bySource.entries()].map(([src, group]) => collapseHotFacts(engine, src, group, members)));
          const firstIdx = new Map<number, number>();
          keptVisible.forEach((r, i) => {
            const rep = members.get(r.id) ?? r.id;
            if (!firstIdx.has(rep)) firstIdx.set(rep, i);
          });
          collapsed = parts.flat().sort((a, b) => (firstIdx.get(a.id) ?? 0) - (firstIdx.get(b.id) ?? 0));
        } else {
          collapsed = await collapseHotFacts(engine, opts.sourceId, keptVisible, members);
        }
        // #8042: a remote reader gets a fact taken from third-party text quoted.
        const shown: Array<(typeof collapsed)[number] & { quoted?: 'transcript' }> = remote ? await quoteFacts(engine, collapsed, opts.untrusted === true) : collapsed;
        acc.facts = {
          status: 'ok',
          raw: kept.map((r) => ({ id: r.id, at: iso(r), repId: members.get(r.id) ?? r.id, ...(suppressedIds?.has(r.id) ? { suppressed: true } : {}) })),
          overflowRow: probe ? { id: probe.id, at: iso(probe) } : null,
          facts: shown.map((r) => ({
            id: r.id,
            fact: r.fact,
            kind: r.kind,
            notability: r.notability,
            entity_slug: r.entity_slug,
            ...(r.entity_slugs ? { entity_slugs: r.entity_slugs } : {}),
            valid_from: r.valid_from?.toISOString() ?? null,
            created_at: r.created_at.toISOString(),
            // #4206: provenance context rides delta like the other projections.
            context: r.context ?? null,
            confidence: r.confidence,
            ...(r.attributed_to ? { attributed_to: r.attributed_to } : {}),
            ...trustFields(r.trust_tier, r.write_origin),
            ...(r.quoted ? { quoted: r.quoted } : {}),
          })),
        };
      } catch {
        acc.facts = { status: 'failed' };
      }
    }

    // Threads are best-effort: buildEntityCard caps and swallows internally,
    // and thread events key on event date or save time, not a keyset. A throw still marks
    // the arm `failed` (degraded_reason `threads`) and holds the time cursor
    // the events follow.
    const entities = (opts.entities ?? [])
      .filter((e) => typeof e === 'string' && e.trim())
      .slice(0, clampPositive(opts.maxEntities, PACK_DEFAULT_MAX_ENTITIES));
    const items: EntityOpenThread[] = [];
    let failed = false;
    for (const name of entities) {
      if (pastDeadline()) return;
      try {
        const res = await buildEntityCard(engine, opts.sourceId, name, { remote, readerRemote: opts.untrusted === true, eligibility: { floor: policy.floor }, omitQuarantined: true, ...(sources ? { sources } : {}) });
        if (res.found && res.card) {
          for (const t of res.card.open_threads ?? []) {
            if (!since || isThreadAfter(t, since)) items.push(t);
          }
        }
      } catch {
        failed = true;
      }
    }
    acc.threads = { status: failed ? 'failed' : 'ok', items };
  })();

  const deadlineReason = await raceDeadline(build, opts.deadlineMs);
  // ONE snapshot: arm flags and arrays come from the same read of `acc`.
  const snap = { ...acc };
  const pagesArm = snap.pages;
  const factsArm = snap.facts;
  const threadsArm = snap.threads;
  const arms = {
    pages: (since ? pagesArm?.status ?? 'unknown' : 'ok') as ArmStatus,
    facts: (factsArm?.status ?? 'unknown') as ArmStatus,
    threads: (threadsArm?.status ?? 'unknown') as ArmStatus,
  };
  const failedArms = (['pages', 'facts', 'threads'] as const).filter((a) => arms[a] === 'failed');
  const degradedReason = [deadlineReason, ...failedArms].filter(Boolean).join(',') || undefined;
  const pages = pagesArm?.status === 'ok' ? [...pagesArm.rows] : [];
  const facts = factsArm?.status === 'ok' ? [...factsArm.facts] : [];
  const threads = [...(threadsArm?.items ?? [])];
  const text = renderDelta(pages, facts, threads, since);
  return {
    text,
    pointers: [],
    factsCount: facts.length,
    deltaPages: pages,
    deltaOverflow: pagesArm?.status === 'ok' && pagesArm.overflow,
    openThreads: threads,
    facts,
    mode: 'delta',
    deltaArms: arms,
    deltaFactsRaw: factsArm?.status === 'ok' ? factsArm.raw : [],
    deltaFactsOverflowRow: factsArm?.status === 'ok' ? factsArm.overflowRow : null,
    ...(degradedReason ? { degradedReason } : {}),
  };
}

/** Thin wrappers so the verb + hook layers read intent-first. */
export function assembleContextPack(
  engine: BrainEngine,
  opts: Omit<AssembleTurnContextOpts, 'mode'>,
): Promise<TurnContextResult> {
  return assembleTurnContext(engine, { ...opts, mode: 'pack' });
}
export function assembleDeltaContext(
  engine: BrainEngine,
  opts: Omit<AssembleTurnContextOpts, 'mode'>,
): Promise<TurnContextResult> {
  return assembleTurnContext(engine, { ...opts, mode: 'delta' });
}

/** Exported (v0.45.7 adversarial review): the verb handlers re-render `text`
 * from the FINAL (budget-packed) sets — the injectable field must honor the
 * same budget + dedup contract as the structured arrays. */
/** Self-cap on the rendered checkpoint-links section (cathedral 5 — pack mode
 * does not enforce maxBytes, so the section bounds itself). */
export const CHECKPOINT_LINKS_RENDER_CAP = 10;

// #4761: ONE template per item, shared by the renderers below and the budget
// packers in ops/facts.ts — the packer prices exactly the bytes the renderer
// emits, so `text` honors budget_tokens instead of overshooting it.
// #5575 A6: an item carrying a trust tier renders its compact label (an
// external item is wrapped inline as data); an unlabeled item renders as before.
const labelOf = (item: { trust_tier?: TrustTier; origin?: string; guest?: TrustFields['guest'] }): TrustFields =>
  ({ trust_tier: item.trust_tier ?? 'unknown', origin: item.origin ?? 'legacy', ...(item.guest ? { guest: item.guest } : {}) });
const labeled = (item: { trust_tier?: TrustTier; origin?: string }, text: string): string =>
  item.trust_tier ? renderTrustedInline(text, labelOf(item)) : text;
const cardSummary = (c: EntityCard, text: string): string =>
  c.quarantined ? renderTrustedInline(text, { trust_tier: 'external_untrusted', origin: 'quarantined' }) : labeled(c, text);
/** #8384: for an untrusted reader a card below the owner's tier carries its title under the card's label too; otherwise as stored. */
const cardTitle = (c: EntityCard, untrusted: boolean): string => (untrusted && c.trust_tier && quotesTier(c.trust_tier) ? cardSummary(c, c.entity.title) : c.entity.title);
/** #6723: a card from outside the pack's home source names its source, so a follow-up reads the right page. */
const sourceNote = (c: EntityCard, home?: string): string =>
  home !== undefined && c.entity.source_id !== undefined && c.entity.source_id !== home ? ` (source ${c.entity.source_id})` : '';
/** The exact entity and get_page calls for a card, naming its source when it is outside the pack's home. */
const cardCalls = (c: EntityCard, home?: string): string => {
  const source = sourceNote(c, home) ? `, source_id: ${JSON.stringify(c.entity.source_id)}` : '';
  const slug = JSON.stringify(c.entity.slug);
  return `use entity {name: ${slug}${source}} or get_page {slug: ${slug}${source}} before relying on details`;
};
const oneLine = (s: string): string => s.replace(/\r\n|\r|\n/g, ' ');
export const renderCardLine = (c: EntityCard, home?: string, untrusted = false): string =>
  `- **${oneLine(cardTitle(c, untrusted))}** → \`${c.entity.slug}\`${sourceNote(c, home)}${c.summary ? ` — ${cardSummary(c, oneLine(c.summary))}` : c.trust_tier ? ` — ${cardSummary(c, '')}` : ''}${c.relationship_note ? ` [${oneLine(c.relationship_note)}]` : ''} (${cardCalls(c, home)})`;
export const renderThreadLine = (t: EntityOpenThread): string =>
  `- [${t.kind}] ${t.attributed_to === 'assistant' ? '(assistant said) ' : ''}${labeled(t, oneLine(t.text))}${t.date ? ` (${t.date})` : ''}`;
/** A quoted fact's fence closes on its own line (GST-687): its label rides the marker line and the slug and confidence follow the fence. */
export const renderFactLine = (f: TurnContextFact): string =>
  `- ${f.attributed_to === 'assistant' ? '(assistant said) ' : ''}${labeled(f, f.quoted ? `${neutralizeForPrompt(f.fact).text}\n` : oneLine(neutralizeForPrompt(f.fact).text))}${f.entity_slug ? ` [${f.entity_slug}]` : ''} (${f.confidence.toFixed(2)})`;
/**
 * #7023: the substrings that mark a fact as already injected: its rendered line, then its unlabeled form, each without the "- " bullet and the confidence.
 * #8377: a quoted fact also matches its line from before the push hook quoted it.
 */
const factDedupeKeys = (f: TurnContextFact): string[] =>
  [f, ...(f.quoted ? [{ ...f, fact: unquoteFactText(f.fact), quoted: undefined }] : [])]
    .flatMap((g) => [g, { ...g, trust_tier: undefined }])
    .map((g) => renderFactLine(g).slice(2).replace(/ \([0-9.]+\)$/, ' ('));
export const renderPageLine = (p: DeltaPage): string => `- **${labeled(p, oneLine(p.title))}** → \`${p.slug}\` (${p.updated_at})`;

/** One card's newer-mentions block: a line naming the entity and its page date, then one line per page. [] when there are none. */
export const renderNewerMentionLines = (c: EntityCard, home?: string, untrusted = false): string[] => {
  const m = c.newer_mentions;
  if (!m?.rows.length) return [];
  return [
    `- **${oneLine(cardTitle(c, untrusted))}** (\`${c.entity.slug}\`${sourceNote(c, home)}, page dated ${m.since.slice(0, 10)}):`,
    ...m.rows.map(renderNewerMentionRow),
    ...(m.more ? [`  - more pages dated after ${m.since.slice(0, 10)} mention it: entity("${c.entity.slug}"${sourceNote(c, home) ? `, source_id "${c.entity.source_id}"` : ''}) lists them all`] : []),
  ];
};

export { ENTITY_FACTS_HEADER, PACK_HEADERS };
const deltaHeaders = (since?: string): readonly [string, string, string] => {
  const s = since ? ` since ${since}` : '';
  return [`## Pages changed${s}`, `## New facts${s}`, `## Thread updates${s}`];
};
/** Tokens the envelope + every section header cost once rendered (each header
 * rides a blank line before it). The packers reserve this up front so
 * estimateTokens(text) <= budget_tokens holds whenever any item fits; a
 * section that ends up empty is over-reserved — the safe direction. */
const headerCost = (headers: readonly string[]): number =>
  estimateTokens([TURN_CONTEXT_ENVELOPE, ...headers.flatMap((h) => ['', h])].join('\n') + '\n');
export const packHeaderCost = (): number => headerCost(PACK_HEADERS);
export const deltaHeaderCost = (since?: string): number => headerCost(deltaHeaders(since));

export function renderPack(
  cards: EntityCard[],
  openThreads: EntityOpenThread[],
  facts: TurnContextFact[],
  checkpointLinks?: TurnContextResult['checkpointLinks'],
  home?: string,
  entityFacts: TurnContextFact[] = [],
  untrusted = false,
  gapLine = '',
): string {
  const links = checkpointLinks ?? [];
  const shown = new Set(entityFacts.map((f) => f.id));
  const hot = facts.filter((f) => !shown.has(f.id));
  if (!cards.length && !openThreads.length && !hot.length && !entityFacts.length && !links.length && !gapLine) return '';
  const lines: string[] = [TURN_CONTEXT_ENVELOPE];
  if (gapLine) lines.push('', gapLine);
  if (links.length) {
    lines.push('', CHECKPOINTS_HEADER);
    for (const l of links.slice(0, CHECKPOINT_LINKS_RENDER_CAP)) {
      lines.push(`- brain://${l.slug} — ${l.title}`);
    }
    lines.push(CHECKPOINTS_FOOTER);
  }
  if (cards.length) lines.push('', PACK_HEADERS[0], ...cards.map((c) => renderCardLine(c, home, untrusted)));
  if (openThreads.length) lines.push('', PACK_HEADERS[1], ...openThreads.map(renderThreadLine));
  if (entityFacts.length) lines.push('', ENTITY_FACTS_HEADER, ...entityFacts.map(renderFactLine));
  if (hot.length) lines.push('', PACK_HEADERS[2], ...hot.map(renderFactLine));
  const mentionLines = cards.flatMap((c) => renderNewerMentionLines(c, home, untrusted));
  if (mentionLines.length) lines.push('', NEWER_MENTIONS_HEADER, ...mentionLines);
  return lines.join('\n');
}

/** Exported (v0.45.7 adversarial review) — see renderPack. */
export function renderDelta(
  pages: DeltaPage[],
  facts: TurnContextFact[],
  threads: EntityOpenThread[],
  since?: string,
): string {
  if (!pages.length && !facts.length && !threads.length) return '';
  const lines: string[] = [TURN_CONTEXT_ENVELOPE];
  const [pagesHeader, factsHeader, threadsHeader] = deltaHeaders(since);
  if (pages.length) lines.push('', pagesHeader, ...pages.map(renderPageLine));
  if (facts.length) lines.push('', factsHeader, ...facts.map(renderFactLine));
  if (threads.length) lines.push('', threadsHeader, ...threads.map(renderThreadLine));
  return lines.join('\n');
}
