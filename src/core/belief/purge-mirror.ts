/**
 * The text-free purge mirror and restore-time purge replay
 * (docs/designs/BELIEF_LEDGER.md section 8).
 *
 * Every owner-requested purge appends an `intent` line to
 * `<brain home>/purge-events.jsonl` (0600) and fsyncs it before its
 * transaction commits, and a `committed` line after. A line names the request,
 * the source and its incarnation, the scope, the fingerprints and content
 * hashes, the page lifetimes and the purge_epoch it commits; never claim text.
 * The mirror is a superset of committed purges: a purge that rolled back may
 * leave an intent line with no committed line.
 *
 * A restore (PGLite: `restorePgliteBackup`; Postgres: `replayPurgesFromDatabase`,
 * the `gbrain beliefs replay-purges` step) replays every committed purge newer
 * than the archive for a matching source incarnation: tombstones, the restored
 * rows' removal, the standard ledger redaction, and one `fact.purged` or
 * `page.purged` with cause `restore_replay` naming the original request. Each
 * replay records `complete` (a restored row held the text and the carrying-field
 * pass ran), `partial` (no restored row matched: tombstones and key-level
 * redaction only) or `unverified` (an intent line with no committed line: not
 * replayed, and its fact is forgotten in the restored brain so nothing shows it). `coverage.restored` carries the outcome, or `purge_replay:
 * 'unavailable'` when there was no mirror, `'incomplete'` when purges are missing from it.
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { checkRecord, lacksOnlyMarker, PURGE_MIRROR_FILE, type PurgeMirrorFact, type PurgeMirrorIntent, type PurgeMirrorLine, type PurgeRecord } from './purge-record.ts';
import { opError } from '../ops/contract.ts';
import { COVERAGE_KEY, factKey, pageKey, slugRef } from './keys.ts';
import { appendBeliefEvents, type BeliefEventDraft } from './append.ts';
import { appendDerivedHidden, bumpPurgeEpoch, derivedBeliefTargets, pageLifetimesOf, pagePurgeClaims, redactCarryingFields, redactPurgedKeys, registerLiveCarriers, registerVersionCarriers } from './purge.ts';
import { discardAnswersOfClaim } from '../ai/batch/ledger.ts';
import { bumpWithdrawalVersion } from '../context/withdrawal-version.ts';
import { derivedRowsFrom, hideDerivedRows, type DerivationRef } from '../facts/derivation-inputs.ts';
import { repointLegacyPhantomDerivationInputs } from '../engine-sql/phantom-residue.ts';
import { CREATED_SQL, type CreatedTimes, declareWriteSource, deletePurgedMirroredTimelineEntries, holdsPurge, listPurgeMirroredTimelineEntries, listSameStatements, listSameTakes, readGoneLifetimes, readLivePageStorage, readPageIdBySlug, readPageName, readTakenFactIds, readWithheldLeft,
  refreshPurgedTimelinePageSearchVectors, type SameStatement, type SameTake } from '../engine-sql/facts-purge.ts';
import { readConfigWithPrefix } from '../engine-sql/config.ts';
import { listFactPages, listFactsWithoutPage, listPagesById, listPagesOfFacts } from '../engine-sql/closed-sources.ts';
import { handOverRestatedFacts } from '../engine-sql/restated-facts.ts';
import type { MarkedPurge } from './closed-sources.ts';
import { sourcePageFolder } from '../page-folder.ts';
import { isHoldingSlug } from '../facts-fence.ts';
import { MEMBER_PAGE_PREFIX, SCOPE_PAGE_SLUG } from '../access/principals.ts';
import { withTrustKeep } from '../persistence/context.ts';
import { describePlaces, recordPurgedFacts, searchPurgePlaces, type PurgePlace } from '../facts/purge-places.ts';
import { privateFactLostInput } from '../facts/private-fact-pages.ts';
import { recordFactWithdrawal } from '../facts/withdrawal.ts';
import { PURGE_UNPROVEN_EXIT_CODE } from '../exit-codes.ts';
import { readDerivedPurgeClaims, readReferencedPageDerivationInputs, scrubDerivedPageFacts } from '../facts/derived-page-purge.ts';
import { confirmKeptFacts, keepOwnedFactsInReplay, keptFactsOfDatabase } from '../facts/owned-facts.ts';
import { REDERIVE_READABLE_SQL } from '../eligibility/sql.ts';
import { outcomeMarkerSql } from '../facts/audit-sources.ts';
import { pageChangeReasons, redactGitEffectReasons } from '../facts/purge-reasons.ts';
import { claimTexts, reasonNeedle } from '../facts/purge-verify.ts';
import { discoverWithdrawalTargets, withdrawalDiscoveryFailure } from '../facts/withdrawal-discovery.ts';
import { escapeFenceCell } from '../fence-shared.ts';
import { scrubGenerationLedger } from '../generations/ledger-scrub.ts';
import { readFix } from '../ops/op-fix.ts';
import { buildSegmentedProjection, hasStaleChunks, liveOccurrenceIds, STALE_CHUNKS_SQL } from '../page-body/projection.ts';
import { continueDerivationPurges, derivationPurgeState, recordDerivationPurge } from '../page-body/segment-derive.ts';
import { rebuildPendingPageProjections, type ProjectionRebuildFailure } from '../page-state/projections.ts';
import { CANCELLED_BY_RESTORE, findRequestsForSlugs, redactRequestIntents, sweepRequestsForGroups, type IntentRedactionTarget } from '../persistence/intent-redaction.ts';
import { dropKeptLinkedEntries, keptClaimTexts, redactKeptClaims } from '../persistence/kept-claims.ts';
import { closeKeptDerived, dropReplayedCopies } from '../persistence/kept-pages.ts';
import { declarePersistenceProtocol } from '../persistence/protocol.ts';
import { clearRebuildableCache } from '../persistence/rebuildable-cache.ts';
import { sweepPeopleStores } from '../people/purge.ts';

export type PurgeReplayFault = 'skip_replay' | 'replay_uncommitted' | 'always_complete' | 'incomplete_census' | 'chunk_rebuild_fail';
let replayFault: PurgeReplayFault | null = null;
/** Forced-probe seam (section 11): a deliberately broken replay the restore probes must catch. Null restores it. */
export function __setPurgeReplayFaultForTests(fault: PurgeReplayFault | null): void { replayFault = fault; }

export * from './purge-record.ts';

export type ReplayOutcome = 'complete' | 'partial' | 'unverified';
export interface ReplayRecord { request: string; request_id: string; scope: string; outcome: ReplayOutcome;
  /** Facts that may be the purged one, forgotten in the restored brain until the user decides. */
  withheld?: number[];
  /** Where what is withheld can still be read by the owner at the machine. */
  withheld_pages?: string[];
  /** What was withheld and is no longer there, though the user did not delete it: its words may stand elsewhere now. */
  gone?: string[];
  /** Purged ids that entries of this backup name while the fact itself is not here, and the pages with those entries. */
  linked?: number[];
  linked_pages?: string[];
  /** Also open once nothing is withheld any more. */
  unresolved?: true;
  /** The same for takes: the page and row number a command names them by. */
  withheld_takes?: Array<{ id: number; slug: string; row: number | null }>;
  /** Facts and takes that say the same under another name than the purge recorded. They may be someone else's, so they are named and not hidden. */
  named_facts?: Array<{ id: number; slug: string }>;
  named_takes?: Array<{ id: number; slug: string; row: number | null }>;
  /** When it is not `complete`: its source, and the page of a page purge. */
  source_id?: string;
  slug?: string;
  /** The backup holds no page known to be that one. */
  absent?: true;
  /** Pages of the backup with that name or that text, which may be the purged one or another. */
  similar?: string[];
  /** What the user has to decide about for a page purge: the page it names when it may not have finished, else the `similar` ones. */
  open_pages?: Array<{ id: number; slug: string }> }
/** `incomplete`: purges are missing from the mirror. `unavailable`: there is no mirror, and nothing says whether there was a purge. */
export type PurgeReplayState = 'none' | 'complete' | 'partial' | 'unverified' | 'incomplete' | 'unavailable';

const RANK: Record<PurgeReplayState, number> = { none: 0, complete: 1, partial: 2, unverified: 3, incomplete: 4, unavailable: 5 };
export const replayState = (records: readonly ReplayRecord[]): PurgeReplayState =>
  records.reduce<PurgeReplayState>((worst, r) => RANK[r.outcome] > RANK[worst] ? r.outcome : worst, 'none');

/**
 * `fresh`: the replay is part of the restore, so nothing was saved here since the backup. `backup`: when that was made; null for a replay by hand from a record file, where the time given may only be the guess of the command
 * purge-gate.ts prints. `existed_by`: for a purge recorded by a version that did not note when a row was made, when the purged row was there
 * at the latest: a brain replayed by hand (`allTimes`) may have been used since the backup. Null proves no row. `other`: recorded under another
 * identity of the source, so its numbers may be another row's here.
 */
type ReplayedIntent = PurgeMirrorIntent & { fresh: boolean; backup: string | null; existed_by: string | null; other?: true };

/**
 * One replayed purge inside the restore transaction. No other process can reach the restored database, so it takes no page keys.
 * `ledger` is false for an archive older than the ledger (schema before v249): tombstones and row removal replay, the ledger passes do not.
 * Rows derived from the purged ones are hidden again and, with a ledger, get their `derived.hidden`; a walk that cannot run
 * (no derivation table) or hits its bound makes the replay `partial`.
 */
/**
 * The restored page a page-scope intent names: the one with a recorded lifetime (with a ledger), or with a recorded content
 * hash under the recorded page id, or under the name in a record without that id, and made when the purged one was. In a brain that was used since
 * the backup, a lifetime proves the page only with a text the purge recorded: what was written on it since is that brain's own. `similar`: pages
 * that share only the name, only the text or only the lifetime.
 */
async function replayedPage(tx: BrainEngine, intent: ReplayedIntent, ledger: boolean): Promise<{ page: { id: number; slug: string; source_path: string | null } | null; similar: Array<{ id: number; slug: string }> }> {
  const rows = await tx.executeRaw<{ id: number; slug: string; source_path: string | null; proven: boolean }>(`SELECT * FROM (SELECT p.id, p.slug, p.source_path, COALESCE(COALESCE(p.content_hash = ANY($2::text[]), false) AND CASE WHEN $7::text IS NULL THEN COALESCE(p.created_at <= $6::timestamptz, false) ELSE ${CREATED_SQL.p} = $7 END AND (p.id = $5::int OR $5::int IS NULL AND p.slug = $4)
      ${ledger ? 'OR p.id IN (SELECT l.page_id FROM belief_page_lifetimes l WHERE l.source_id = $1 AND l.page_lifetime = ANY($3::uuid[])) AND ($8::boolean OR COALESCE(p.content_hash = ANY($2::text[]), false))' : 'OR $3::uuid[] IS NULL AND $8::boolean'}, false) AS proven
    FROM pages p WHERE p.source_id = $1 AND (p.slug = $4 OR p.id = $5::int AND ($7::text IS NULL OR ${CREATED_SQL.p} = $7) OR p.content_hash = ANY($2::text[]) ${ledger ? 'OR p.id IN (SELECT l.page_id FROM belief_page_lifetimes l WHERE l.source_id = $1 AND l.page_lifetime = ANY($3::uuid[]))' : ''})) q
    ORDER BY proven DESC, (slug = $4) DESC, id`, [intent.source_id, intent.content_hashes ?? [], intent.lifetimes ?? [], intent.slug, intent.page_id ?? null, intent.existed_by, intent.page_id === undefined ? null : intent.created?.pages?.[intent.page_id] ?? null, intent.fresh]);
  const [first] = rows;
  return first?.proven ? { page: { id: Number(first.id), slug: first.slug, source_path: first.source_path }, similar: [] } : { page: null, similar: rows.map(r => ({ id: Number(r.id), slug: r.slug })) };
}

/** Post-commit rebuild work collected per source during a restore-time purge replay. */
export interface ReplayedPurgeSourceRebuild {
  incarnation?: string;
  archived?: boolean;
  slugs: Set<string>;
  unsealed: Set<string>;
  derivationPurges?: Set<string>;
}

const PENDING_REPLAY_CONFIG_PREFIX = 'purge_replay.pending.';

/** What the live purge does first: facts a redirect moved off this deleted page belong to the page they moved to. False when this backup cannot tell which those are. */
const movedFactsKeptApart = async (tx: BrainEngine, page: { id: number; slug: string }): Promise<boolean> =>
  page.slug.includes('/') || await repointLegacyPhantomDerivationInputs(tx, page.id, { ifPresent: true }) !== null;

/** A purge a restore applied to this brain, or could not confirm, by its own request id: what a repeated replay reports again, and an id no other purge may use. */
export const REPLAYED_KEY = 'purge_replay.applied.';
export type ReplayDetail = Omit<ReplayRecord, 'request' | 'request_id' | 'scope' | 'source_id'>;
export async function readReplayOutcome(engine: Pick<BrainEngine, 'readStoredConfigValue' | 'executeRaw'>, requestId: string, sourceId: string): Promise<ReplayDetail | null> {
  const stored = await engine.readStoredConfigValue(`${REPLAYED_KEY}${requestId}`);
  if (!stored) return null;
  const detail = JSON.parse(stored.slice(stored.indexOf(' ') + 1)) as ReplayDetail;
  const { withheld, withheld_takes, withheld_pages, linked, linked_pages, open_pages, named_facts, named_takes, ...rest } = detail;
  if (!withheld && !withheld_takes && !linked && !open_pages && !named_facts && !named_takes) return detail;
  // Settled once the owner opened the source, which empties the lists. What is only gone from its place may stand elsewhere.
  const raw = engine.executeRaw.bind(engine), { facts, takes } = await readWithheldLeft(raw, sourceId, withheld ?? [], withheld_takes ?? []);
  const namedFacts = await listFactPages(raw, sourceId, named_facts ?? []), { takes: namedTakes } = await readWithheldLeft(raw, sourceId, [], named_takes ?? []);
  const open = await listPagesById(raw, sourceId, (open_pages ?? []).map(p => p.id)), entries = await listPagesOfFacts(raw, sourceId, linked ?? []), pages = facts.length ? [...new Set([...withheld_pages ?? [], ...await listPagesOfFacts(raw, sourceId, facts)])].sort() : withheld_pages;
  const gone = [...(withheld ?? []).filter(id => !facts.includes(id)).map(id => `fact ${id}`), ...(withheld_takes ?? []).filter(t => !takes.some(here => here.id === t.id)).map(t => `take ${t.row ?? '?'} on ${t.slug}`), ...(open_pages ?? []).filter(p => !open.some(here => here.id === p.id)).map(p => `page ${p.slug}`),
    ...(named_facts ?? []).filter(f => !namedFacts.some(here => here.id === f.id)).map(f => `fact ${f.id} on ${f.slug}`), ...(named_takes ?? []).filter(t => !namedTakes.some(here => here.id === t.id)).map(t => `take ${t.row ?? '?'} on ${t.slug}`)];
  return { ...rest, ...(namedFacts.length ? { named_facts: namedFacts } : {}), ...(namedTakes.length ? { named_takes: namedTakes } : {}), ...(open.length ? { open_pages: open } : {}), ...(facts.length ? { withheld: facts } : {}), ...(pages?.length && facts.length + takes.length ? { withheld_pages: pages } : {}), ...(takes.length ? { withheld_takes: takes } : {}), ...(gone.length ? { gone } : {}), ...(linked?.length ? { linked, linked_pages: entries } : {}),
    ...(withheld?.length || withheld_takes?.length || linked?.length || open_pages?.length || named_facts?.length || named_takes?.length || detail.unresolved ? {} : { outcome: 'complete' as const }) };
}
const leavesOpen = (d: ReplayDetail): boolean => !!(d.withheld?.length || d.withheld_takes?.length || d.linked?.length || d.open_pages?.length || d.named_facts?.length || d.named_takes?.length);
/** What is stored as undecided for these purges, by source and purge, for the marks that close those sources: also what is only gone from its place. */
async function undecidedOf(tx: BrainEngine, requestIds: ReadonlySet<string>): Promise<Map<string, Record<string, MarkedPurge>>> {
  const out = new Map<string, Record<string, MarkedPurge>>();
  for (const { key, value } of await readConfigWithPrefix(tx.executeRaw.bind(tx), REPLAYED_KEY)) {
    const id = key.slice(REPLAYED_KEY.length), { source_id, withheld = [], withheld_takes = [], withheld_pages = [], linked = [], open_pages = [], named_facts = [], named_takes = [], ...rest } = JSON.parse(value.slice(value.indexOf(' ') + 1)) as ReplayDetail & { source_id: string };
    if (requestIds.has(id) && leavesOpen({ ...rest, withheld, withheld_takes, linked, open_pages, named_facts, named_takes })) out.set(source_id, { ...out.get(source_id), [id]: { withheld, withheld_takes, withheld_pages, linked, open_pages, named_facts, named_takes } });
  }
  return out;
}
/** Changes the stored replays of a source: all, or those of these purges. */
async function rewriteReplayed(tx: BrainEngine, sourceId: string, requestIds: readonly string[] | null, change: (stored: ReplayDetail) => ReplayDetail): Promise<void> {
  for (const { key, value } of await readConfigWithPrefix(tx.executeRaw.bind(tx), REPLAYED_KEY)) {
    const at = value.indexOf(' '), stored = JSON.parse(value.slice(at + 1)) as ReplayDetail & { source_id: string };
    if (stored.source_id !== sourceId || !leavesOpen(stored) || requestIds && !requestIds.includes(key.slice(REPLAYED_KEY.length))) continue;
    await tx.setConfig(key, `${value.slice(0, at)} ${JSON.stringify({ ...change(stored), source_id: sourceId })}`);
  }
}
/** The owner opened the source: nothing of these purges is undecided any more. */
export const settleReplayed = (tx: BrainEngine, sourceId: string, requestIds: readonly string[]): Promise<void> =>
  rewriteReplayed(tx, sourceId, requestIds, ({ withheld: _f, withheld_takes: _t, withheld_pages: _on, linked: _l, linked_pages: _in, open_pages: _p, named_facts: _nf, named_takes: _nt, ...rest }) => ({ ...rest, withheld: [] }));
/** This replay deleted these as proven, so an earlier purge that also may have meant them no longer waits for them. */
const takeOffReplayed = (tx: BrainEngine, sourceId: string, gone: { facts: readonly number[]; takes: readonly number[]; pages?: readonly number[] }): Promise<void> =>
  rewriteReplayed(tx, sourceId, null, stored => ({ ...stored, withheld: (stored.withheld ?? []).filter(id => !gone.facts.includes(id)), withheld_takes: (stored.withheld_takes ?? []).filter(t => !gone.takes.includes(t.id)),
    ...(stored.named_facts ? { named_facts: stored.named_facts.filter(f => !gone.facts.includes(f.id)) } : {}), ...(stored.named_takes ? { named_takes: stored.named_takes.filter(t => !gone.takes.includes(t.id)) } : {}),
    ...(stored.open_pages ? { open_pages: stored.open_pages.filter(p => !gone.pages?.includes(p.id)) } : {}) }));
/** Request ids of the purges a replay in this brain could not confirm. */
export async function listOpenReplays(engine: BrainEngine): Promise<string[]> {
  const open: string[] = [];
  for (const { key, value } of await readConfigWithPrefix(engine.executeRaw.bind(engine), REPLAYED_KEY)) {
    if (value.startsWith('complete')) continue;
    const id = key.slice(REPLAYED_KEY.length), { source_id } = JSON.parse(value.slice(value.indexOf(' ') + 1)) as { source_id: string };
    if ((await readReplayOutcome(engine, id, source_id))?.outcome !== 'complete') open.push(id);
  }
  return open;
}

/** Durable, coverage-independent per-source marker of unfinished post-commit purge replay rebuilds/sweeps. */
export interface PendingPurgeReplayMarker {
  slugs: string[];
  unsealed: string[];
  derivationPurges: string[];
  state: PurgeReplayState;
  restoreId: string;
  archivedAt: string;
  replays: ReplayRecord[];
}

function parsePendingMarker(raw: string | null): PendingPurgeReplayMarker | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PendingPurgeReplayMarker>;
    const state: PurgeReplayState = typeof parsed.state === 'string' && Object.hasOwn(RANK, parsed.state)
      ? parsed.state as PurgeReplayState
      : 'unverified';
    return {
      slugs: Array.isArray(parsed.slugs) ? parsed.slugs.filter((s): s is string => typeof s === 'string') : [],
      unsealed: Array.isArray(parsed.unsealed) ? parsed.unsealed.filter((s): s is string => typeof s === 'string') : [],
      derivationPurges: Array.isArray(parsed.derivationPurges) ? parsed.derivationPurges.filter((s): s is string => typeof s === 'string') : [],
      state,
      restoreId: typeof parsed.restoreId === 'string' ? parsed.restoreId : '',
      archivedAt: typeof parsed.archivedAt === 'string' ? parsed.archivedAt : '',
      replays: Array.isArray(parsed.replays) ? parsed.replays as ReplayRecord[] : [],
    };
  } catch {
    return null;
  }
}

function mergeReplayRecords(prior: readonly ReplayRecord[], next: readonly ReplayRecord[]): ReplayRecord[] {
  const byReq = new Map<string, ReplayRecord>();
  for (const r of prior) byReq.set(r.request, r);
  for (const r of next) byReq.set(r.request, r);
  return [...byReq.values()];
}

/** Reads durable pending purge replay markers from `config` (works on covered, uncovered, and pre-ledger brains). */
export async function readPendingPurgeReplays(
  engine: Pick<BrainEngine, 'listConfigKeys' | 'getConfigValues'>,
  sourceFilter?: readonly string[] | null,
): Promise<Array<{ source_id: string; marker: PendingPurgeReplayMarker }>> {
  const keys = (await engine.listConfigKeys(PENDING_REPLAY_CONFIG_PREFIX)).filter(key => {
    if (!key.startsWith(PENDING_REPLAY_CONFIG_PREFIX)) return false;
    const sourceId = key.slice(PENDING_REPLAY_CONFIG_PREFIX.length);
    return Boolean(sourceId) && (!sourceFilter || sourceFilter.includes(sourceId));
  });
  if (!keys.length) return [];
  const rows = await engine.getConfigValues(keys);
  const out: Array<{ source_id: string; marker: PendingPurgeReplayMarker }> = [];
  for (const row of rows) {
    const sourceId = row.key.slice(PENDING_REPLAY_CONFIG_PREFIX.length);
    const marker = parsePendingMarker(row.value);
    if (marker) out.push({ source_id: sourceId, marker });
  }
  return out;
}

/** Deferred `coverage.restored` payload committed only after post-commit projection rebuilds and derivation sweeps succeed. */
export interface DeferredCoverageRestored {
  sources: ReadonlyArray<{ id: string; incarnation: string }>;
  restoreId: string;
  archivedAt: string;
  state: PurgeReplayState;
  replays: readonly ReplayRecord[];
  lines: PurgeMirrorLine[] | null;
  ledger: boolean;
  hasConfig: boolean;
  perSource?: ReadonlyMap<string, PendingPurgeReplayMarker>;
}

/** What one replay run shares across its purges: the stores the restored archive has, the journal census, and rewritten target pages needing post-commit projection rebuilds. */
interface ReplayRun {
  present: ReadonlySet<string>;
  reasons: boolean;
  census: Map<string, { targets: IntentRedactionTarget[]; pendingTargets: IntentRedactionTarget[]; sweptNeedles: Set<string>; complete: boolean }>;
  rebuiltBySource: Map<string, ReplayedPurgeSourceRebuild>;
  /** The replayed fact purges per source, for one search of what their text is still in. */
  facts: Map<string, { requests: string[]; ids: number[]; claims: string[] }>;
  /** The files of the pages this run deleted, per source. A backup can hold the source's folder too, and the restore puts those files back. */
  pageFiles: Map<string, string[]>;
  /** Copies that may hold purged text and what was written here since the backup, so they stay. */
  editedCopies: Array<{ id: number; slug: string; source_id: string }>;
}

function sourceRebuildEntry(rebuiltBySource: Map<string, ReplayedPurgeSourceRebuild>, sourceId: string): ReplayedPurgeSourceRebuild {
  let entry = rebuiltBySource.get(sourceId);
  if (!entry) {
    entry = { slugs: new Set<string>(), unsealed: new Set<string>(), derivationPurges: new Set<string>() };
    rebuiltBySource.set(sourceId, entry);
  }
  return entry;
}

async function queueInlineProjectionJobs(
  tx: BrainEngine,
  sourceId: string,
  pageIds: readonly number[],
  slugs: readonly string[] = [],
): Promise<void> {
  if (!pageIds.length && !slugs.length) return;
  await tx.executeRaw(`INSERT INTO page_projection_jobs(source_incarnation, slug, revision, reason)
    SELECT s.incarnation, p.slug, p.knowledge_revision, 'canonical_change'
    FROM pages p JOIN sources s ON s.id = p.source_id
    WHERE p.source_id = $1 AND (p.id = ANY($2::integer[]) OR p.slug = ANY($3::text[])) AND p.deleted_at IS NULL
      AND p.knowledge_revision IS NOT NULL AND p.text_projection_revision IS DISTINCT FROM p.knowledge_revision
    ON CONFLICT(source_incarnation, slug) DO UPDATE SET revision = EXCLUDED.revision, reason = EXCLUDED.reason, updated_at = now()`,
    [sourceId, [...pageIds], [...slugs]]);
}

/** What a restored brain holds of a purged fact: `own` and `takes` are proven to be what the purge deleted; `maybe` and `maybeTakes` only say the same. */
interface ReplayedFact {
  own: SameStatement[]; maybe: SameStatement[]; takes: SameTake[]; maybeTakes: SameTake[];
  /** The visibilities and subjects under which the purged statement may not be saved again; none another fact here has. */
  tombstones: PurgeMirrorFact[];
  /** What says the same under another name, for a purge recorded under another identity of the source. */
  named: Required<Pick<ReplayDetail, 'named_facts' | 'named_takes'>>;
}
/** Whether a purge writes its tombstone for page `slug` too, when a purged fact about something else sits there (`ownPageSubjectSql`). */
const holdsFactsAboutOthers = (slug: string | null): boolean => isHoldingSlug(slug) || slug === SCOPE_PAGE_SLUG || !!slug?.startsWith(MEMBER_PAGE_PREFIX);

/**
 * A fact is the purged one when the purge recorded its id, it says the same and it was made when that one was. Any other row that says the same of the
 * same person or thing may be someone else's by now, so it is hidden and named, never deleted. The person is found by the page the purge
 * recorded, whatever its name here, and by the purged rows; only a purge that recorded neither goes by the name. One recorded under another
 * identity of the source has no page here, and the recorded name may be from after a rename: whoever else says the same is in `named`.
 */
async function readReplayedFact(tx: BrainEngine, intent: ReplayedIntent): Promise<ReplayedFact> {
  const raw = tx.executeRaw.bind(tx), src = intent.source_id, hashes = [...new Set([...intent.facts.map(f => f.fact_hash), ...intent.takes])];
  const recorded = new Set(intent.fact_ids ?? []), pageNames = new Map<PurgeMirrorFact, string | null>();
  const made = (of: 'facts' | 'takes') => ({ existedBy: intent.existed_by, ...(intent.created ? { created: intent.created[of] ?? {} } : {}) });
  for (const f of intent.facts) pageNames.set(f, f.page_id === undefined ? null : await readPageName(raw, src, f.page_id, intent.created?.pages?.[f.page_id]));
  const read = await listSameStatements(raw, src, hashes, [], made('facts')), own = read.filter(r => recorded.has(r.id) && r.dated), ownIds = own.map(r => r.id);
  const known = [...own.map(r => r.entity_slug), ...pageNames.values()].filter((n): n is string => n !== null);
  const everyone = !intent.facts.length || intent.facts.some(f => f.subject === '*');
  const names = everyone ? ['*'] : known.length ? [...new Set(known)] : intent.facts.map(f => f.subject);
  const others = (await listSameStatements(raw, src, hashes, names, made('facts'))).filter(r => !ownIds.includes(r.id));
  const levels = new Set([...own.map(r => r.visibility), ...intent.facts.map(f => f.visibility)]);
  const maybe = others.filter(r => r.named && (!own.length || levels.has(r.visibility)));
  const sameTakes = await listSameTakes(raw, src, hashes, ownIds, names, made('takes')), takeIds = new Set(intent.take_ids ?? []);
  const otherTakes = intent.other ? (await listSameTakes(raw, src, hashes, ownIds, ['*'], made('takes'))).filter(t => !sameTakes.some(same => same.id === t.id)) : [];
  const takes = [...sameTakes, ...otherTakes].filter(t => takeIds.has(t.id) && t.dated), maybeTakes = sameTakes.filter(t => !takes.includes(t));
  const named: ReplayedFact['named'] = { named_facts: [], named_takes: [] };
  if (intent.other && !own.length) {
    const unnamed = others.filter(o => !o.named), at = (o: SameStatement) => [o.slug, o.entity_slug].filter((n): n is string => n !== null);
    const live = new Set((await readLivePageStorage(raw, src, unnamed.flatMap(at))).map(p => p.slug));
    // One that no page holds is hidden instead.
    for (const o of unnamed) { const pages = at(o).filter(n => live.has(n)); if (pages.length) named.named_facts.push({ id: o.id, slug: pages[0]! }); else maybe.push(o); }
    for (const t of otherTakes) if (!takes.includes(t)) named.named_takes.push({ id: t.id, slug: t.slug, row: t.row_num });
  }
  const tombstones = new Map<string, PurgeMirrorFact>();
  const add = (fact_hash: string, visibility: string, subject: string) => {
    if (!others.some(o => o.visibility === visibility && (subject === '*' || o.entity_slug === subject || o.slug === subject))) tombstones.set(`${fact_hash} ${visibility} ${subject}`, { fact_hash, visibility, subject });
  };
  // A private fact that lost a page it came from may have been `world` when its line was written, and the line may still say so. An ordinary page keeps that line, as the purge left it.
  const keepsLine = new Set<string>();
  for (const o of others) if (o.visibility === 'private' && await privateFactLostInput(tx, 'f.id = $1::bigint', [o.id])) for (const name of [o.entity_slug, o.slug]) if (name !== null && !holdsFactsAboutOthers(name)) keepsLine.add(name);
  for (const f of intent.facts) {
    // A purge under both labels took the row under both, whichever one the restored row has: about what it is about, and on a page only when that page holds facts about others.
    const same = intent.facts.filter(other => other.fact_hash === f.fact_hash), labels = new Set(same.map(other => other.visibility)), both = labels.size > 1;
    const added = new Set(same.filter(other => other.added).map(other => other.visibility));
    for (const r of own) for (const subject of [r.entity_slug ?? '*', (both ? holdsFactsAboutOthers(r.slug) : !keepsLine.has(r.slug ?? '')) ? r.slug : null]) {
      if (subject !== null) for (const label of both ? labels : [r.visibility]) if (!added.has(label) || !isHoldingSlug(subject)) add(f.fact_hash, label, subject);
    }
    const page = pageNames.get(f);
    if (page) add(f.fact_hash, f.visibility, page);
    // Someone else may have the name the fact had when it was purged.
    if (f.subject === '*' || f.page_id === undefined && !own.length || await readPageIdBySlug(raw, src, f.subject) === null) add(f.fact_hash, f.visibility, f.subject);
  }
  return { own, maybe, takes, maybeTakes, tombstones: [...tombstones.values()], named };
}

/**
 * #9469 & #12501: one journal pass per source for the whole replay run, not one per replayed purge. Before anything is
 * replayed, each page and fact purge to replay is matched to its restored rows and its claims are read; one sweep of
 * the source's request journal then finds every terminal and pending request carrying any of them. Uncapped: a restore
 * runs offline, so it has no budget.
 */
async function replayRun(tx: BrainEngine, intents: readonly ReplayedIntent[], ledger: boolean): Promise<ReplayRun> {
  const { PURGE_SWEEP_STORES, readPurgeClaims } = await import('../persistence/page-purge.ts');
  const checkedTables = [
    ...PURGE_SWEEP_STORES,
    'config',
    'persistence_brain',
    'derivation_inputs',
    'content_chunks',
    'page_projection_jobs',
    'page_body_manifest',
    'page_segment_derivation_purges',
    'open_loops',
    'take_proposals',
    'core_edit_notices',
    'timeline_entries',
    'fact_withdrawals',
  ];
  const present = new Set((await tx.executeRaw<{ name: string }>('SELECT t AS name FROM unnest($1::text[]) AS t WHERE to_regclass(t) IS NOT NULL', [checkedTables])).map(r => r.name));
  const [reasonColumn] = await tx.executeRaw<{ present: boolean }>(`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'page_versions' AND column_name = 'change_reason') AS present`);
  const census = new Map<string, { targets: IntentRedactionTarget[]; pendingTargets: IntentRedactionTarget[]; sweptNeedles: Set<string>; complete: boolean }>();
  const rebuiltBySource = new Map<string, ReplayedPurgeSourceRebuild>();
  if (!present.has('persistence_requests')) return { present, reasons: false, census, rebuiltBySource, facts: new Map(), pageFiles: new Map(), editedCopies: [] };
  if (intents.length && present.has('persistence_brain')) await declarePersistenceProtocol(tx);
  const groups = new Map<string, Array<{ key: string; claims: string[] }>>();
  const walkable = present.has('derivation_inputs');
  if (walkable) await confirmKeptFacts(tx, intents.flatMap(intent => intent.scope === 'page' ? intent.kept ?? [] : []));
  for (const intent of intents) {
    if (intent.scope === 'page' && intent.slug) {
      const { page } = await replayedPage(tx, intent, ledger);
      if (!page) continue;
      const read = await readPurgeClaims(tx, intent.source_id, page.slug, page.id);
      const known = walkable && await movedFactsKeptApart(tx, page);
      const refInputs = known ? await readReferencedPageDerivationInputs(tx, intent.source_id, page.slug, page.id) : { inputs: [], truncated: false };
      const derivedClaims = known
        ? (await readDerivedPurgeClaims(tx, intent.source_id, [
            { table: 'pages', id: page.id },
            ...refInputs.inputs,
          ], new Set([page.slug]), { uncapped: true })).claims
        : [];
      const claims = [...new Set([...read.needles, ...derivedClaims])];
      groups.set(intent.source_id, [...groups.get(intent.source_id) ?? [], { key: intent.request, claims }]);
    } else if (intent.scope === 'fact') {
      const { own, takes } = await readReplayedFact(tx, intent), claims = [...new Set([...own.map(r => r.fact), ...takes.map(t => t.claim)])];
      if (!claims.length) continue;
      const needles = [...new Set([...claims, ...claims.map(reasonNeedle)])];
      groups.set(intent.source_id, [...groups.get(intent.source_id) ?? [], { key: intent.request, claims: needles }]);
    }
  }
  for (const [sourceId, members] of groups) {
    const needlesByKey = new Map<string, Set<string>>();
    for (const m of members) {
      let set = needlesByKey.get(m.key);
      if (!set) { set = new Set<string>(); needlesByKey.set(m.key, set); }
      for (const c of m.claims) set.add(c);
    }
    for (const [key, sweep] of await sweepRequestsForGroups(tx, sourceId, members, { matchCap: Number.MAX_SAFE_INTEGER })) {
      census.set(key, {
        targets: sweep.targets,
        pendingTargets: sweep.pendingTargets ?? [],
        sweptNeedles: needlesByKey.get(key) ?? new Set<string>(),
        complete: sweep.complete && replayFault !== 'incomplete_census',
      });
    }
  }
  return { present, reasons: reasonColumn?.present === true, census, rebuiltBySource, facts: new Map(), pageFiles: new Map(), editedCopies: [] };
}

/** A replayed purge whose sweep could not cover every store: the restore stops and names it, never reporting a partial sweep as replayed. */
function replayIncomplete(intent: PurgeMirrorIntent) {
  const kind = intent.scope === 'fact' ? 'fact' : 'page';
  return opError('purge_replay_incomplete', `The restore stopped: the replay of purge request ${intent.request_id} (source ${intent.source_id}) could not sweep every request that carries the purged ${kind}, so that purge was not replayed and nothing was restored.`,
    'A replay sweeps what the live purge swept, the request journal included; a partial sweep would leave purged text in the restored brain while reporting it replayed.',
    { fix: readFix('Lists the restored brain\'s replay findings, read-only.', { argv: ['gbrain', 'doctor', '--json'] }) });
}

/** A post-commit chunk rebuild or derivation sweep failed to finish cleanly: fail closed instead of reporting complete. */
function replayRebuildIncomplete(sourceId: string, slugs: readonly string[], detail?: string) {
  const list = slugs.length ? slugs.slice(0, 10).join(', ') : '(unknown)';
  return opError('purge_replay_incomplete', `Purge replay could not finish rebuilding projections for source ${sourceId} (${list})${detail ? `: ${detail}` : ''}.`,
    'Rewritten pages must have their chunks rebuilt and sealed after a purge replay so purged claims do not survive in unsealed projections or stale chunks.',
    { fix: readFix('Lists the restored brain\'s replay and projection findings, read-only.', { argv: ['gbrain', 'doctor', '--json'] }) });
}

/**
 * The purge's fact ids in this backup, `ids`: its restored rows, and recorded ids no row has, of facts from before the backup. This brain gives
 * the ids of later ones to facts of its own, as it may have done with `unclear` when nothing says when the backup was made.
 */
async function replayedFactIds(tx: BrainEngine, intent: ReplayedIntent, restored: readonly number[]): Promise<{ ids: number[]; unclear: number[] }> {
  const { backup, created } = intent, taken = new Set(await readTakenFactIds(tx.executeRaw.bind(tx), intent.fact_ids ?? []));
  const absent = (intent.fact_ids ?? []).filter(id => !taken.has(id) && !restored.includes(id));
  return { ids: [...restored, ...backup === null ? [] : absent.filter(id => Date.parse(created?.facts?.[id] ?? '') <= Date.parse(backup))], unclear: backup === null ? absent : [] };
}

type Withheld = Pick<ReplayRecord, 'withheld' | 'withheld_pages' | 'withheld_takes' | 'linked' | 'linked_pages'>;
/**
 * Hides what may be the purged fact or another one, and every row of a purge whose commit nobody recorded, which may have rolled
 * back: withdrawn, with linked timeline entries and takes hidden, so recall and search do not show it until the user decides.
 */
async function withhold(tx: BrainEngine, intent: PurgeMirrorIntent, run: ReplayRun, rows: readonly SameStatement[], takes: readonly SameTake[], linkedIds: readonly number[]): Promise<Withheld> {
  const src = intent.source_id, raw = tx.executeRaw.bind(tx);
  const linked = run.present.has('timeline_entries') ? await listPurgeMirroredTimelineEntries(raw, src, [...rows.map(r => r.id), ...linkedIds]) : [];
  /** Entries that name a purged id this backup has no fact for: they keep the source closed too. */
  const naming = async (ids: readonly number[]): Promise<Withheld> => { const at = await listPagesOfFacts(raw, src, ids); return at.length ? { linked: [...ids], linked_pages: at } : {}; };
  if (!rows.length && !takes.length && !linked.length) return naming(linkedIds);
  if (!run.present.has('fact_withdrawals')) throw replayIncomplete(intent);
  if (run.present.has('persistence_brain')) await declarePersistenceProtocol(tx);
  await declareWriteSource(raw, src);
  await hideDerivedRows(tx, [...takes.map(t => ({ table: 'takes', id: String(t.id), depth: 0 })), ...linked.map(t => ({ table: 'timeline_entries', id: String(t.id), depth: 0 }))],
    { sourceId: src, requestId: intent.request, reason: 'restore replay' });
  const pages = new Set<string>(), hidden = new Set(rows.map(r => r.id));
  for (const { id } of rows) {
    // A withdrawal reaches every fact with the same words about the same person or thing.
    const commitMeta: { expiredIds?: number[] } = {};
    for (const page of (await recordFactWithdrawal(tx, id, src, false, { publicationId: randomUUID(), semanticReview: false, keepOldVersions: true, commitMeta })).pages) pages.add(page.slug);
    for (const also of commitMeta.expiredIds ?? []) hidden.add(also);
  }
  // A fact on a page is kept from other readers with its source (closed-sources.ts); one on no page by a mark of its own.
  await hideDerivedRows(tx, (await listFactsWithoutPage(raw, src, [...hidden])).map(id => ({ table: 'facts', id: String(id), depth: 0 })), { sourceId: src, requestId: intent.request, reason: 'restore replay' });
  const entry = sourceRebuildEntry(run.rebuiltBySource, src);
  const held = await readLivePageStorage(raw, src, [...new Set([...pages, ...linked.map(t => t.slug)])]);
  // Only a page the withdrawal rewrote has chunks to rebuild; the others lose a timeline row, not text.
  const rewritten = held.filter(p => pages.has(p.slug) && p.chunked);
  for (const page of rewritten) (page.segmented ? entry.unsealed : entry.slugs).add(page.slug);
  if (run.present.has('page_projection_jobs')) await queueInlineProjectionJobs(tx, src, rewritten.filter(p => !p.segmented).map(p => p.id));
  await withTrustKeep(tx, ['pages'], () => refreshPurgedTimelinePageSearchVectors(raw, src, held.map(p => p.id)));
  await clearRebuildableCache(tx, 'query_cache');
  const open = [...new Set([...pages, ...takes.map(t => t.slug), ...await listPagesOfFacts(raw, src, [...hidden])])].sort();
  return { ...(hidden.size ? { withheld: [...hidden].sort((a, b) => a - b) } : {}), ...(open.length ? { withheld_pages: open } : {}),
    ...(takes.length ? { withheld_takes: takes.map(t => ({ id: t.id, slug: t.slug, row: t.row_num })) } : {}), ...await naming(linkedIds.filter(id => !hidden.has(id))) };
}

/** An entry that names a purged id stays out either way: whoever keeps the fact saves it in other words, under a new id. */
async function withholdUnverified(tx: BrainEngine, intent: ReplayedIntent, run: ReplayRun) {
  const { own, maybe, takes, maybeTakes, named: { named_facts, named_takes } } = await readReplayedFact(tx, intent), { ids, unclear } = await replayedFactIds(tx, intent, own.map(r => r.id));
  if (ids.length && !intent.other && run.present.has('config')) await recordPurgedFacts(tx, intent.source_id, ids);
  return { ...(own.length + maybe.length + takes.length + maybeTakes.length + named_facts.length + named_takes.length ? {} : { unresolved: true as const }), ...(named_facts.length ? { named_facts } : {}), ...(named_takes.length ? { named_takes } : {}), ...await withhold(tx, intent, run, [...own, ...maybe], [...takes, ...maybeTakes], [...ids, ...unclear]) };
}

/** Searches once for the text of every fact purge this run replayed, after the last one. */
async function replayedTextElsewhere(tx: BrainEngine, run: ReplayRun, input: { restoredFiles?: (path: string | null, sourceId: string) => string | null; hasFile?: (folder: string, path: string) => boolean }): Promise<Pick<PurgeReplayResult, 'text_elsewhere' | 'places'>> {
  const places: PurgePlace[] = [];
  // Outside a restore the folder is the one in use, where such a file is a new page.
  const { restoredFiles, hasFile } = input;
  if (restoredFiles && hasFile) for (const [sourceId, files] of run.pageFiles) {
    const root = restoredFiles((await sourcePageFolder(tx, sourceId))?.path ?? null, sourceId), left = root === null ? [] : files.filter(file => hasFile(root, file)), where = left.slice(0, 20);
    if (left.length) places.push({ place: 'page_files', status: 'found', where, count: left.length, say: `the ${left.length === 1 ? 'file' : 'files'} ${where.join(', ')}${left.length > 20 ? ` and ${left.length - 20} more` : ''} of ${left.length === 1 ? 'a purged page' : 'purged pages'}, which the backup put back in the folder of source ${sourceId}` });
  }
  if (!run.facts.size && !places.length) return {};
  for (const [sourceId, { requests, ids, claims }] of run.facts) {
    places.push(...(await searchPurgePlaces(tx, { sourceId, factIds: ids, claims: claims.flatMap(claimTexts), sweeps: requests, restore: { folder: restoredFiles ?? (path => path) } })).places);
  }
  return { text_elsewhere: 'incomplete', places };
}

/** `removeFact` with the timeline entries linked to the fact deleted first and their pages' search text refreshed after. */
const withLinkedRemoval = (tx: BrainEngine, src: string, purgedIds: readonly number[], run: ReplayRun, removeFact: () => Promise<void>) => async (): Promise<void> => {
  const raw = tx.executeRaw.bind(tx);
  const { pageIds } = await deletePurgedMirroredTimelineEntries(raw, src, purgedIds, { sweepTrustProposals: run.present.has('trust_proposals'), sweepGateReceipts: run.present.has('write_gate_receipts') });
  await removeFact();
  await withTrustKeep(tx, ['pages'], () => refreshPurgedTimelinePageSearchVectors(raw, src, pageIds));
};

/** The owner's copies of deleted pages. The archive may hold the purged text in an erased page's copy only, so the purge's hashes are looked up there as well. */
async function replayOnCopies(tx: BrainEngine, intent: ReplayedIntent, run: ReplayRun, purged: { lifetimes?: readonly string[]; restoredId?: number; stated: readonly string[]; hashes: readonly string[] }): Promise<void> {
  const src = intent.source_id;
  if (intent.scope === 'page' && intent.slug) {
    const { gone, named } = await dropReplayedCopies(tx, src, { slug: intent.slug, pageId: intent.page_id, created: intent.page_id === undefined ? undefined : intent.created?.pages?.[intent.page_id], existedBy: intent.existed_by, backup: intent.backup,
      copies: intent.copies ?? [], cut: intent.cut ?? [], hashes: intent.content_hashes ?? [], lifetimes: purged.lifetimes, restoredId: purged.restoredId });
    run.editedCopies = [...run.editedCopies.filter(copy => !gone.includes(copy.id) && !named.some(one => one.id === copy.id)), ...named];
  }
  await redactKeptClaims(tx, src, [...new Set([...purged.stated, ...await keptClaimTexts(tx, src, purged.hashes)])]);
}

async function replayOne(tx: BrainEngine, intent: ReplayedIntent, ledger: boolean, run: ReplayRun): Promise<{ outcome: ReplayOutcome; unresolved?: true } & Withheld> {
  const src = intent.source_id, actor = 'restore_replay', publicationId = randomUUID();
  await tx.executeRaw("SELECT set_config('gbrain.write_sources', $1, true)", [JSON.stringify([src])]);
  if (ledger) await bumpPurgeEpoch(tx, src);
  const fact = intent.scope === 'fact' ? await readReplayedFact(tx, intent) : null, tombstones = fact?.tombstones ?? intent.facts;
  const onPage = intent.scope === 'page' && intent.slug ? await replayedPage(tx, intent, ledger) : null;
  // With nothing proven to be what was purged and something here that may be, what has the same words elsewhere (held writes, proposals, history) stays too.
  const unknown = fact ? !fact.own.length && !fact.takes.length && fact.maybe.length + fact.maybeTakes.length > 0 : !!onPage?.similar.length && !intent.fresh;
  for (const f of tombstones) {
    await tx.insertFactPurge({ sourceId: src, visibility: f.visibility, subject: f.subject, factHash: f.fact_hash, requestId: intent.request, actor, reason: 'restore replay' });
  }
  const takeHashes = [...new Set([...intent.takes, ...(fact ? intent.facts.map(f => f.fact_hash) : [])])];
  const takeSubjects = fact ? [...new Set(tombstones.map(f => f.subject))].filter(subject => !fact.maybeTakes.some(t => subject === '*' || t.slug === subject)) : [intent.slug ?? '*'];
  for (const subject of takeSubjects) {
    for (const hash of takeHashes) {
      await tx.insertTakePurge({ sourceId: src, subject, claimHash: hash, requestId: intent.request });
    }
  }
  if (intent.content_hashes?.length) {
    await tx.replayPagePurges({ source_id: src, content_hashes: intent.content_hashes, slug: intent.slug, request: intent.request });
  }
  const fps = unknown ? [] : [...new Set([...intent.facts.filter(f => !f.partial).map(f => f.fact_hash), ...intent.takes])];
  let claims: string[] = [];
  const proseVersionIds: number[] = [];
  let pageReplayNeedles: string[] = [];
  let pageReplaySegmentClaims: string[] = [];
  let pageReplayDerivedFactIds: number[] = [];
  let pageReplayDerivedClaims: string[] = [];
  let pageReplayDerivedHashes: string[] = [];
  let restoredPage: { id: number; slug: string; source_path: string | null } | null = null;
  // The history of a page that stays is its own.
  let lifetimes = unknown && ledger ? await readGoneLifetimes(tx.executeRaw.bind(tx), src, intent.lifetimes) : intent.lifetimes;
  let inputs: DerivationRef[] = [];
  let inputsTruncated = false;
  let removeRows = async () => {}, unclearIds: number[] = [];
  // Accepted before the backup and published after it, so no row of this backup shows what the purge took: a save to the purged page, or any
  // save of the source when the purged fact is not here either.
  if (intent.fresh && run.present.has('persistence_requests') && (onPage ? !onPage.page : fact && !fact.own.length && !fact.takes.length)) {
    await redactRequestIntents(tx, onPage ? await findRequestsForSlugs(tx, src, [intent.slug!]) : await tx.executeRaw<IntentRedactionTarget>(`SELECT id::text AS id, principal_kind, principal_id FROM persistence_requests
      WHERE source_id=$1 AND intent IS NOT NULL AND ${CANCELLED_BY_RESTORE}`, [src]), intent.request, { skipPending: true });
  }
  let sharedFacts: readonly number[] = [];
  if (onPage) {
    const restored = onPage.page;
    restoredPage = restored;
    if (restored) {
      if (run.present.has('derivation_inputs')) await handOverRestatedFacts(tx.executeRaw.bind(tx), { sourceId: src, leaving: [restored.slug], purge: true });
      run.pageFiles.set(src, [...run.pageFiles.get(src) ?? [], restored.source_path ?? `${restored.slug}.md`]);
      if (ledger) lifetimes = [...new Set([...lifetimes, ...await pageLifetimesOf(tx, src, restored.slug, restored.id)])];
      const pageClaims = await pagePurgeClaims(tx, { sourceId: src, slug: restored.slug, pageId: restored.id, lifetimes: ledger ? lifetimes : [] });
      claims = pageClaims.claims;
      for (const fp of pageClaims.fps) if (!fps.includes(fp)) fps.push(fp);
      const { deletePurgedPage, readPurgeClaims, readSegmentClaims, sweepPurgedPage } = await import('../persistence/page-purge.ts');
      const { factRows, takeRows, needles: pageNeedles } = await readPurgeClaims(tx, src, restored.slug, restored.id);
      pageReplayNeedles = pageNeedles;
      pageReplaySegmentClaims = await readSegmentClaims(tx, src, restored.slug, restored.id);
      const reasons = run.reasons && run.present.has('persistence_requests') ? await pageChangeReasons(tx, src, restored.slug, restored.id) : [];
      const factIds = factRows.map(f => Number(f.id)), takeIds = takeRows.map(t => Number(t.id));
      const known = run.present.has('derivation_inputs') && await movedFactsKeptApart(tx, restored);
      const refInputs = known
        ? await readReferencedPageDerivationInputs(tx, src, restored.slug, restored.id)
        : { inputs: [], truncated: run.present.has('derivation_inputs') };
      inputsTruncated = refInputs.truncated;
      inputs = known || !run.present.has('derivation_inputs') ? [{ table: 'pages', id: restored.id }, ...refInputs.inputs] : [];
      // #9469: the live purge's sweep and row removal, shared, so the replay leaves no more of the page than the purge did.
      removeRows = async () => {
        const swept = await sweepPurgedPage(tx, { sourceId: src, slug: restored.slug, pageId: restored.id, requestId: intent.request, factIds, takeIds, needles: pageReplayNeedles, reasons,
          derivedFactIds: pageReplayDerivedFactIds,
          derivedTombstonedClaims: pageReplayDerivedClaims,
          derivedTombstonedHashes: pageReplayDerivedHashes,
          census: async () => run.census.get(intent.request) ?? { targets: [], complete: !pageReplayNeedles.length }, timelineCap: Number.MAX_SAFE_INTEGER, present: run.present, keepCopy: true, sharedFacts, closed: intent.closed });
        if (!swept.complete) throw replayIncomplete(intent);
        if (run.present.has('config')) await takeOffReplayed(tx, src, { facts: factIds, takes: takeIds, pages: [restored.id] });
        await deletePurgedPage(tx, { sourceId: src, slug: restored.slug, pageId: restored.id, claims: pageReplaySegmentClaims, origin: restored, present: run.present, sharedFacts });
      };
    }
  } else if (fact) {
    const { own: rows, takes } = fact, factClaims = [...new Set([...rows.map(r => r.fact), ...takes.map(t => t.claim)])];
    claims = factClaims;
    const { ids: purgedIds, unclear } = await replayedFactIds(tx, intent, rows.map(r => r.id));
    unclearIds = unclear;
    const linked = run.present.has('timeline_entries') ? await listPurgeMirroredTimelineEntries(tx.executeRaw.bind(tx), src, purgedIds) : [];
    const replayed = run.facts.get(src) ?? { requests: [], ids: [], claims: [] };
    run.facts.set(src, { requests: [...replayed.requests, intent.request], ids: [...replayed.ids, ...purgedIds], claims: [...replayed.claims, ...factClaims] });
    if (run.present.has('config')) await recordPurgedFacts(tx, src, purgedIds);
    if (run.present.has('kept_pages')) await dropKeptLinkedEntries(tx, src, purgedIds);
    inputs = [...rows.map(r => ({ table: 'facts', id: Number(r.id) })), ...takes.map(t => ({ table: 'takes', id: Number(t.id) })), ...linked.map(t => ({ table: 'timeline_entries', id: t.id }))];
    const factHashes = unknown ? [] : [...new Set(intent.facts.map(f => f.fact_hash))];
    if (claims.length || factHashes.length) removeRows = async () => {
      const factIds = rows.map(r => Number(r.id));
      const takeIds = takes.map(t => Number(t.id));
      const factIdStrings = factIds.map(String);
      const takeIdStrings = takeIds.map(String);
      const holdIds: string[] = [];
      if (factHashes.length && run.present.has('write_gate_holds')) {
        for (const hash of factHashes) holdIds.push(...await tx.deletePurgeWriteGateHolds(src, hash));
      }
      if ((factIds.length || takeIds.length || holdIds.length) && run.present.has('write_gate_receipts')) {
        await tx.deletePurgeWriteGateReceipts(factIdStrings, takeIdStrings, holdIds);
      }
      if (factHashes.length && run.present.has('take_proposals')) {
        for (const hash of factHashes) await tx.deletePurgeTakeProposals(src, hash);
      }
      if (!claims.length) return;
      const { rewritePageBodies, redactPageVersions, purgeSegmentStorage, stagingsHoldingClaim } = await import('../facts/purge.ts');
      const rowSlugs = [...new Set(rows.flatMap(r => [r.slug, r.entity_slug]).filter((s): s is string => !!s))];
      const takePageIds = [...new Set(takes.map(t => Number(t.page_id)))];
      const discoveredPageIds = new Set<number>(takePageIds);
      if (run.present.has('content_chunks') && run.present.has('page_body_manifest')) {
        const withdrawalClaims = tombstones.flatMap(({ visibility, fact_hash, subject }) => claims.map(claim => ({ visibility, fact_hash, subject, claim })));
        if (withdrawalClaims.length) {
          const discovered = await discoverWithdrawalTargets(tx, src, withdrawalClaims).catch(withdrawalDiscoveryFailure);
          for (const target of discovered) discoveredPageIds.add(Number(target.page_id));
        }
      }
      const pages = await tx.executeRaw<{ slug: string; page_id: number; revision: string; deleted_at: string | null; page_kind: string }>(
        `SELECT slug, id AS page_id, knowledge_revision::text AS revision, deleted_at::text AS deleted_at, page_kind FROM pages
          WHERE source_id = $1 AND (slug = ANY($2::text[]) OR id = ANY($3::int[])) ORDER BY slug`,
        [src, rowSlugs, [...discoveredPageIds]],
      );
      const staged = [];
      for (const claim of claims) staged.push(await stagingsHoldingClaim(tx, src, claim));
      if (takeIds.length) await tx.deletePurgedTakes(takeIds);
      if (factIds.length && run.present.has('decide_review_queue')) await tx.deletePurgeReviewQueue(src, factIdStrings);
      if (factIds.length && run.present.has('decide_review_proposals')) await tx.deletePurgeReviewProposals(src, factIdStrings);
      if (factIds.length && run.present.has('decide_proposals')) await tx.deletePurgeDecideProposals(src, factIds);
      if ((factIds.length || takeIds.length) && run.present.has('trust_proposals')) await tx.deletePurgeTrustProposals(src, factIds, takeIds);
      if (factIds.length && run.present.has('open_loops')) await tx.deletePurgeOpenLoops(src, factIds);
      if (run.present.has('core_edit_notices')) {
        for (const claim of claims) await tx.blankPurgeCoreEditNotices(src, claim.toLowerCase());
      }
      if (factIds.length) await tx.deletePurgedFacts(factIds, src);
      if (run.present.has('config')) await takeOffReplayed(tx, src, { facts: factIds, takes: takeIds });
      await sweepPeopleStores(tx, src, { factIds });
      await clearRebuildableCache(tx, 'query_cache');
      const pageIds = pages.map(p => Number(p.page_id));
      const bodies = await rewritePageBodies(tx, src, pages.map(p => ({ slug: p.slug, page_id: Number(p.page_id) })));
      const segmented = new Set(bodies.segmented), replaced = [...bodies.replaced];
      const inlinePages = pages.filter(p => !segmented.has(Number(p.page_id)));
      const segmentedPages = pages.filter(p => segmented.has(Number(p.page_id)));
      const inlineIds = inlinePages.map(p => Number(p.page_id));
      if (inlineIds.length && run.present.has('content_chunks')) {
        // #12501 / #8502: delete rewritten inline pages' chunks and void their projection seal, matching live purge_fact.
        await tx.deletePurgedChunks(inlineIds);
        if (run.present.has('page_projection_jobs')) {
          await queueInlineProjectionJobs(tx, src, inlineIds);
          const liveInlineSlugs = inlinePages
            .filter(p => p.deleted_at === null && (p.page_kind === 'markdown' || p.page_kind === 'code'))
            .map(p => p.slug);
          if (liveInlineSlugs.length) {
            const entry = sourceRebuildEntry(run.rebuiltBySource, src);
            for (const s of liveInlineSlugs) entry.slugs.add(s);
          }
        }
      }
      if (segmentedPages.length && run.present.has('content_chunks')) {
        const deletedSegIds = segmentedPages.filter(p => p.deleted_at !== null).map(p => Number(p.page_id));
        if (deletedSegIds.length) {
          await tx.deletePurgedChunks(deletedSegIds);
        }
        const liveSegPages = segmentedPages.filter(p => p.deleted_at === null);
        if (liveSegPages.length) {
          const entry = sourceRebuildEntry(run.rebuiltBySource, src);
          for (const seg of liveSegPages) {
            const pageId = Number(seg.page_id);
            const head = await tx.readSegmentedPageHead(pageId);
            if (head?.body_storage === 'segmented') {
              const generation = Number(head.body_generation);
              const live = await liveOccurrenceIds(tx, pageId, generation);
              await tx.executeRaw(`DELETE FROM content_chunks c WHERE c.id = ANY(ARRAY(${STALE_CHUNKS_SQL}))`, [pageId, generation, live]);
            }
            entry.unsealed.add(seg.slug);
          }
        }
      }
      for (const claim of claims) {
        const versions = await redactPageVersions(tx, src, claim, pageIds);
        await discardAnswersOfClaim(tx, src, claim, pageIds);
        for (const id of versions.segmentedPages) segmented.add(id);
        for (const pv of versions.prose) proseVersionIds.push(pv.version_id);
        replaced.push(...versions.replaced);
      }
      // As purge_fact does (spec 11): segment texts that held the claim go now, not at GC, with the stagings holding them.
      for (const [i, claim] of claims.entries()) await purgeSegmentStorage(tx, src, claim, staged[i]!, [...segmented], replaced, intent.request);
      if (run.present.has('page_segment_derivation_purges') && claims.length) {
        const sweepPageIds = [...new Set([...pageIds, ...segmented])];
        await recordDerivationPurge(tx, intent.request, src, sweepPageIds, claims.flatMap(c => [c, escapeFenceCell(c)]));
        const entry = sourceRebuildEntry(run.rebuiltBySource, src);
        (entry.derivationPurges ??= new Set<string>()).add(intent.request);
      }
      if (run.present.has('derived_generations') && run.present.has('derived_generation_items')) {
        await scrubGenerationLedger(tx, src, { needles: claims });
      }
      if (run.present.has('persistence_effects')) {
        for (const claim of claims) await redactGitEffectReasons(tx, src, claim);
      }
      if (run.present.has('persistence_requests')) {
        const needles = [...new Set([...claims, ...claims.map(reasonNeedle)])];
        let census = run.census.get(intent.request);
        const missingNeedles = census ? needles.filter(n => !census!.sweptNeedles.has(n)) : needles;
        if (missingNeedles.length) {
          const extra = (await sweepRequestsForGroups(tx, src, [{ key: intent.request, claims: missingNeedles }], { matchCap: Number.MAX_SAFE_INTEGER })).get(intent.request);
          const extraComplete = Boolean(extra?.complete) && replayFault !== 'incomplete_census';
          const mergedTargets = new Map<string, IntentRedactionTarget>();
          for (const t of [...(census?.targets ?? []), ...(extra?.targets ?? [])]) mergedTargets.set(t.id, t);
          const mergedPending = new Map<string, IntentRedactionTarget>();
          for (const t of [...(census?.pendingTargets ?? []), ...(extra?.pendingTargets ?? [])]) mergedPending.set(t.id, t);
          const mergedSwept = new Set<string>([...(census?.sweptNeedles ?? []), ...missingNeedles]);
          census = {
            targets: [...mergedTargets.values()],
            pendingTargets: [...mergedPending.values()],
            sweptNeedles: mergedSwept,
            complete: (census ? census.complete : true) && extraComplete,
          };
          run.census.set(intent.request, census);
        }
        if (!census || !census.complete) throw replayIncomplete(intent);
        if (census.pendingTargets.length) {
          const ids = census.pendingTargets.map(t => t.id).join(', ');
          throw opError('purge_blocked_pending_recovery',
            `Purge replay for request ${intent.request} blocked: restored pending or recovering write request(s) (${ids}) still carry a purged claim.`,
            'Cancel or resolve the carrying pending/recovering write request(s) in the restored database before retrying purge replay.',
            { fix: readFix('Inspects pending writer requests for this source, read-only.', { argv: ['gbrain', 'sources', 'writer', 'status', '--source', src, '--json'] }) });
        }
        await redactRequestIntents(tx, census.targets, intent.request, { needles });
      }
    };
    if (linked.length) removeRows = withLinkedRemoval(tx, src, purgedIds, run, removeRows);
  }
  const walkable = run.present.has('derivation_inputs');
  const purgedHere = new Set(inputs.map(r => `${r.table}:${r.id}`));
  const replayExcludeSlugs = restoredPage ? [restoredPage.slug] : (intent.slug ? [intent.slug] : []);
  const excludeOwnOf = intent.scope === 'page' && restoredPage
    ? { sourceId: src, slugs: replayExcludeSlugs, pageIds: [restoredPage.id] }
    : undefined;
  const walk = walkable && inputs.length
    ? await derivedRowsFrom(tx, inputs, excludeOwnOf ? { excludeOwnOf } : {})
    : { rows: [], truncated: false };
  const walked = walk.rows.filter(r => !purgedHere.has(`${r.table}:${r.id}`));
  const own = intent.scope === 'page' && restoredPage ? await keepOwnedFactsInReplay(tx, { id: restoredPage.id, source_id: src, slug: restoredPage.slug }, walked, intent) : null;
  const derivedRows = own ? own.rows : walked;
  sharedFacts = own?.shared ?? [];
  const targets = ledger && derivedRows.length ? await derivedBeliefTargets(tx, src, derivedRows, { allSources: true }) : [];
  const replayHideReason = intent.scope === 'page' ? 'explicit page purge (restore replay)' : 'restore replay';
  await hideDerivedRows(tx, derivedRows, { sourceId: src, requestId: intent.request, reason: replayHideReason });
  if (run.present.has('kept_pages')) await closeKeptDerived(tx, [...inputs, ...derivedRows]);
  if (intent.scope === 'page' && derivedRows.length) {
    const scrub = await scrubDerivedPageFacts(tx, {
      sourceId: src,
      excludeSlugs: new Set(replayExcludeSlugs),
      purgedInputs: inputs,
      purgedPageIds: restoredPage ? [restoredPage.id] : [],
      derivedRows,
      requestId: intent.request,
      actor,
      reason: 'restore replay',
      redactVersions: true,
      recordDerivationSweep: false,
      createVersion: true,
      checkPendingPublication: false,
      requireHeldPageKeys: false,
    });
    pageReplayDerivedFactIds = scrub.tombstonedFactIds;
    pageReplayDerivedClaims = scrub.tombstonedClaims;
    pageReplayDerivedHashes = scrub.tombstonedHashes;
    if (scrub.rewrittenSlugs.length || scrub.unsealedSlugs.length) {
      const entry = sourceRebuildEntry(run.rebuiltBySource, src);
      for (const s of scrub.rewrittenSlugs) entry.slugs.add(s);
      for (const s of scrub.unsealedSlugs) entry.unsealed.add(s);
    }
    for (const claim of scrub.tombstonedClaims) {
      if (!claims.includes(claim)) claims.push(claim);
      const trimmed = claim.trim();
      if (trimmed.length >= 8) {
        if (!pageReplaySegmentClaims.includes(trimmed)) pageReplaySegmentClaims.push(trimmed);
        if (!pageReplayNeedles.includes(trimmed)) pageReplayNeedles.push(trimmed);
      }
    }
    if (scrub.survivingFactHashes.length) {
      const survivingSet = new Set(scrub.survivingFactHashes);
      for (let i = fps.length - 1; i >= 0; i--) {
        if (survivingSet.has(fps[i]!)) fps.splice(i, 1);
      }
    }
    for (const hash of scrub.tombstonedHashes) if (!fps.includes(hash)) fps.push(hash);
  }
  if (derivedRows.length) await clearRebuildableCache(tx, 'query_cache');
  await removeRows();
  if (run.present.has('kept_pages')) await replayOnCopies(tx, intent, run, { lifetimes: ledger ? intent.lifetimes : undefined, restoredId: restoredPage?.id, stated: fact ? claims : pageReplayDerivedClaims, hashes: fact ? unknown ? [] : intent.facts.map(f => f.fact_hash) : pageReplayDerivedHashes });
  const truncated = inputsTruncated || walk.truncated;
  // A page is found by its content or lifetime, whether or not it states a fact. A take with the same claim is not the fact.
  const proven = (restoredPage || fact?.own.length || replayFault === 'always_complete') && walkable && !truncated;
  const named = unclearIds.length > 0 && (await listPagesOfFacts(tx.executeRaw.bind(tx), src, unclearIds)).length > 0;
  const outcome: ReplayOutcome = proven && !named && !fact?.maybe.length && !fact?.maybeTakes.length ? 'complete' : 'partial';
  const finish = async () => ({ outcome, ...(proven ? {} : { unresolved: true as const }), ...(fact ? await withhold(tx, intent, run, fact.maybe, fact.maybeTakes, unclearIds) : {}) });
  if (!ledger) return finish();
  await redactPurgedKeys(tx, { sourceId: src, claimFps: fps, lifetimes });
  if (claims.length) {
    await redactCarryingFields(tx, { sourceId: src, request: intent.request, claims });
    await registerLiveCarriers(tx, { sourceId: src, request: intent.request, claims });
    if (proseVersionIds.length) {
      await registerVersionCarriers(tx, { sourceId: src, request: intent.request, claims, versionIds: proseVersionIds });
    }
  }
  await appendDerivedHidden(tx, { sourceId: src, request: intent.request, publicationId, op: 'restore_replay', targets, truncated,
    cause: { cause: 'restore_replay' } });
  await appendBeliefEvents(tx, [await replayDraft(tx, intent, lifetimes, outcome)], { publicationId, origin: 'live', purgesPossible: true });
  return finish();
}

async function replayDraft(tx: BrainEngine, intent: PurgeMirrorIntent, lifetimes: readonly string[], outcome: ReplayOutcome): Promise<BeliefEventDraft> {
  const cause = { op: 'restore_replay', cause: 'restore_replay', purge_request: intent.request, request_id: intent.request_id, outcome };
  const base = { sourceId: intent.source_id, incarnation: intent.source_incarnation, value: null, purged: true, trustTier: 'unknown', tierBasis: 'unknown' as const,
    visibility: 'world', stateHash: '', cause };
  if (intent.scope === 'page') {
    const lifetime = lifetimes[0] ?? null;
    return { ...base, lifetime, slug: intent.slug ?? '', subjectKind: 'page', subjectKey: lifetime ? pageKey(lifetime) : JSON.stringify(['p', slugRef(intent.source_incarnation, intent.slug ?? '')]),
      eventType: 'page.purged' };
  }
  const f = intent.facts[0] ?? { fact_hash: intent.takes[0] ?? '', visibility: 'world', subject: '*' };
  const [known] = await tx.executeRaw<{ subject_key: string; slug: string; page_lifetime: string | null }>(`SELECT subject_key, slug, page_lifetime::text AS page_lifetime
    FROM belief_events WHERE source_id = $1 AND subject_kind = 'fact' AND claim_fp = $2 ORDER BY id DESC LIMIT 1`, [intent.source_id, f.fact_hash]);
  return { ...base, lifetime: known?.page_lifetime ?? null, slug: known?.slug ?? f.subject, subjectKind: 'fact', claimFp: f.fact_hash, eventType: 'fact.purged',
    subjectKey: known?.subject_key ?? factKey(slugRef(intent.source_incarnation, f.subject), f.fact_hash, f.visibility) };
}

/** `text_elsewhere`: a replayed fact is deleted, but no search proves its text is gone from every other place; `places` is what one found. */
export interface PurgeReplayResult { state: PurgeReplayState; replays: ReplayRecord[]; ledger?: 'absent'; text_elsewhere?: 'incomplete'; places?: PurgePlace[];
  /** How the record was read, when it did not read as whole: `missing` says only that there is none. `unmarked`: nothing says how many purges it was given; `gap`: it holds others than those; `compared`: the original database knows every purge the record names; `closed`: a purge is or may be missing, so every source is closed. */
  record?: { state: 'missing' | 'incomplete'; damaged_lines?: number[]; damaged_requests?: string[]; lost_requests?: string[]; unmarked?: true; gap?: true; compared?: true; closed?: true };
  /** Until when a whole record speaks: without the original database beside it, nothing shows a purge made later. */
  as_of?: string;
  /** The owner said at a terminal that the record holds every purge. */
  record_confirmed?: true;
  /** Every source that is closed after this replay (closed-sources.ts), for this restore or an earlier one. */
  closed_sources?: string[];
  /** A dry run's: the pages this replay would delete. */
  would_delete?: Array<{ source_id: string; slug: string }>;
  /** The owner's copies that stay although they may hold purged text, because they may also hold what was written since the backup. Only the owner's own command may say so. */
  edited_copies?: ReplayRun['editedCopies'];
  /** Why the original brain's own database was not compared with the record. */
  original?: 'in_use' | 'unreadable' }

/** 0 when every known purge was applied again and no source is closed; else a person has to look, and running the same replay again changes nothing. */
export const purgeReplayExitCode = (result: PurgeReplayResult): 0 | typeof PURGE_UNPROVEN_EXIT_CODE => ['partial', 'unverified', 'incomplete'].includes(result.state) || result.record?.state === 'incomplete' || result.closed_sources?.length ? PURGE_UNPROVEN_EXIT_CODE : 0;

/** What a replay leaves for the user, in plain words. `backup`: when it was made. */
export function purgeReplayNotes(result: PurgeReplayResult, backup?: string): string[] {
  const notes: string[] = [];
  for (const r of result.replays) {
    const from = r.source_id ? ` --source ${r.source_id}` : '', finished = r.outcome !== 'unverified';
    if (r.scope === 'fact') {
      const facts = r.withheld ?? [], takes = r.withheld_takes ?? [], named = r.linked_pages ?? [], pages = r.withheld_pages ?? [];
      if (r.outcome === 'complete') continue;
      const why = finished ? `This backup holds the statement of purge ${r.request_id}` : `GBrain cannot tell whether purge ${r.request_id} finished before the original brain was lost, so it deleted nothing for it. This backup holds its statement`;
      if (facts.length || takes.length) notes.push(`${why} as ${[...(facts.length ? [`fact ${facts.join(', ')}`] : []), ...(takes.length ? [`take ${takes.map(t => `${t.row ?? '?'} on ${t.slug}`).join(', ')}`] : [])].join(' and ')}, which may be the purged one or another one. Search and recall do not show it.${pages.length ? ` On this machine it can still be read on ${pages.join(', ')}.` : ''} To delete this copy (save it in other words first if you want to keep it): ${[...facts.map(id => `gbrain forget ${id} --purge --dry-run${from} and then the command it prints`), ...(takes.length ? [`for the ${takes.length === 1 ? 'take' : 'takes'}, the command gbrain beliefs hidden prints`] : [])].join('; ')}.`);
      if (named.length) notes.push(`${named.join(', ')} ${named.length === 1 ? 'has an entry' : 'have entries'} that ${named.length === 1 ? 'names' : 'name'} a fact of purge ${r.request_id}, and this backup does not hold that fact. Take the entry off ${named.length === 1 ? 'the page' : 'the pages'} if it should go.`);
      else if (r.linked?.length) notes.push(`An entry that named a fact of purge ${r.request_id} is no longer there. If you did not take it off, its words may stand on another page now. Look for them with gbrain search.`);
      const same = [...(r.named_facts ?? []).map(f => `fact ${f.id} on ${f.slug}`), ...(r.named_takes ?? []).map(t => `take ${t.row ?? '?'} on ${t.slug}`)];
      if (same.length) notes.push(`${same.slice(0, 20).join(', ')}${same.length > 20 ? ` and ${same.length - 20} more` : ''} ${same.length === 1 ? 'says' : 'say'} the same as the statement of purge ${r.request_id}, under another name than the purge recorded. It may be the purged one or someone else's; GBrain neither deleted nor hid it. If it should go, gbrain beliefs hidden prints the command.`);
      if (r.gone?.length) notes.push(`${r.gone.join(' and ')}, which GBrain hid for purge ${r.request_id}, ${r.gone.length === 1 ? 'is' : 'are'} no longer there. If you did not delete ${r.gone.length === 1 ? 'it' : 'them'}, the words may stand on another page now, for example after a rename. Look for them with gbrain search.`);
      if (r.unresolved) notes.push(finished ? `GBrain did not find ${facts.length || takes.length ? 'a fact it could prove to be ' : ''}the fact of purge ${r.request_id} in this backup, or could not check everything derived from it, so it cannot say that the fact is gone. If you know its words, look with gbrain forget --purge --match "<the fact's text>"${from}.`
        : `GBrain cannot tell whether purge ${r.request_id} finished before the original brain was lost, so it deleted nothing for it. It found no such fact in this backup.`);
    } else if (r.outcome !== 'complete') {
      const at = `${r.slug}${from}`, others = (r.similar ?? []).filter(slug => slug !== r.slug || r.absent), listed = others.slice(0, 20).join(', ') + (others.length > 20 ? ` and ${others.length - 20} more` : '');
      const why = `GBrain ${finished ? r.absent ? `did not find page ${r.slug} of purge ${r.request_id} in this backup, so it cannot say that the page is gone` : `deleted page ${r.slug} again (purge ${r.request_id}), but could not check everything derived from it` : `cannot tell whether the purge of page ${r.slug} (${r.request_id}) finished before the original brain was lost${r.absent ? ', and it found no such page in this backup' : ', so the page may be readable in this brain'}`}.`;
      notes.push(`${why}${others.length ? ` ${listed} ${others.length === 1 ? 'has' : 'have'} the same name or the same text and may be that page or another one; GBrain left ${others.length === 1 ? 'it' : 'them'} as ${others.length === 1 ? 'it is' : 'they are'}. Read it, and if it should go, run gbrain delete ${others[0]}${from} --purge --dry-run and then the command it prints.`
        : !finished && !r.absent ? ` To finish it, run gbrain delete ${at} --purge --dry-run and then the command it prints.` : finished && !r.absent ? ' Look with gbrain search for what the page said.' : ''}${r.gone?.length ? ` It is no longer under that name, and if you did not delete it, its words may stand on another page now, for example after a rename.` : ''}`);
    }
  }
  for (const copy of result.edited_copies ?? []) notes.push(`Your own copy ${copy.id} of page ${copy.slug} may hold text that a purge removed. It may also hold what was written in this brain after the backup, so it stays. Only you can read it: gbrain pages kept show ${copy.id}. To delete the whole copy: gbrain pages kept erase ${copy.id}.`);
  if (result.record?.state === 'incomplete') {
    const { damaged_lines: lines = [], damaged_requests: ids = [], lost_requests: lost = [], unmarked, gap, compared } = result.record, date = backup ? ` of ${backup}` : '';
    const found = [...(lines.length ? [`line ${lines.join(', ')} ${lines.length === 1 ? 'is' : 'are'} damaged${ids.length ? ` (purge ${ids.join(', ')})` : ''}`] : []), ...(lost.length ? [`purge ${lost.join(', ')} is not in it any more`] : []),
      ...(gap ? ['it does not hold the purges it was given'] : []), ...(unmarked ? [`nothing beside it says how many purges it was given, so GBrain cannot tell whether later ones are missing`] : [])];
    notes.unshift(`The record of purges (${PURGE_MIRROR_FILE}) is incomplete: ${found.join(', and ') || 'it cannot be read'}. GBrain applied every purge it could read${compared ? ", also those in the original brain's database. That database knows every purge the readable lines name, but a damaged line may have named one it does not know" : ''}. Another one made after the backup${date} may be missing, so what it purged may be back in this brain. If you have a whole copy of that file, restore again with it${unmarked && !lines.length && !lost.length && !gap ? '; if you know that no later purge was made, restore again at a terminal, where GBrain asks you to confirm that' : ''}. Else purge that text again: gbrain forget --purge --match "<the fact's text>" finds a fact, and gbrain delete <slug> --purge --dry-run shows a page and prints the command that purges it (add --source <id> for a source that is not the default).${result.record.closed ? ' Nothing says in which source that text is, so every source is closed.' : ''}`);
  }
  if (result.closed_sources?.length) notes.push(`Source ${result.closed_sources.join(', ')} ${result.closed_sources.length === 1 ? 'is' : 'are'} closed until you open ${result.closed_sources.length === 1 ? 'it' : 'them'}: no other connection can read or change anything there, your own remote ones and agents connected through MCP included. Delete first what should go; that alone opens nothing. Then run gbrain beliefs open at a terminal, also if you purged nothing: it shows what GBrain could not decide and asks once.`);
  if (result.as_of && result.record?.state !== 'incomplete') notes.push(`${purgeReplayExitCode(result) === 0 ? `The replay is complete as of ${result.as_of}, when the record of purges was last written` : `The record of purges was last written at ${result.as_of}`}; purges after that date can't be known from this backup.`);
  if (result.original) notes.push(`The original brain's database is still there, but GBrain could not compare it with the record: it ${result.original === 'in_use' ? 'is in use. Stop what uses it and restore again to have it compared' : 'could not be read'}.`);
  if (result.record_confirmed) notes.push('You confirmed that no later purge is missing from the record. That is stored in this brain.');
  if (result.text_elsewhere) notes.push(`${result.replays.some(r => r.scope === 'fact' && r.outcome === 'complete') ? 'The facts of the replayed purges that GBrain found are deleted. This is not a full erasure: their' : 'The purged'} text elsewhere stays incomplete. ${describePlaces(result.places ?? []).message}`);
  return notes;
}

/** Set once the owner confirmed at a terminal that a record without its marker holds every purge. */
const RECORD_CONFIRMED_KEY = 'purge_replay.record_confirmed';

/**
 * The incarnation each source of an archive goes by in the purges made after it, for an archive from before sources had one:
 * the first that a purge names, since a source added again later has another.
 */
export function laterIncarnations(lines: PurgeMirrorLine[] | null, archivedAt: string): Array<{ id: string; incarnation: string }> {
  const named = new Map<string, string>();
  const intents = (lines ?? []).filter((l): l is PurgeMirrorIntent => l.kind === 'intent' && l.recorded_at > archivedAt && !!l.source_incarnation);
  for (const l of intents.sort((a, b) => a.recorded_at < b.recorded_at ? -1 : 1)) if (!named.has(l.source_id)) named.set(l.source_id, l.source_incarnation);
  return [...named].map(([id, incarnation]) => ({ id, incarnation }));
}

/**
 * Replays the purges newer than `archivedAt` for the restored database's sources, in
 * recorded order, then appends `coverage.restored` naming the archive time and the outcome on every source with
 * coverage. `lines` null means no mirror could be read: `purge_replay: 'unavailable'`. An archive older than the
 * ledger (no `belief_events`) replays tombstones and row removal only and reports `ledger: 'absent'`. A purge whose
 * tombstones the restored database already holds (same request) is in the archive and is skipped. `allTimes` drops
 * the archive-time filter: the Postgres path reads a complete pre-restore database, where a purge that started
 * before the dump and committed after it has a `purged_at` below the archive time (review #10).
 * A purge recorded under another identity of the source (`incarnation`) deletes nothing: its numbers may be other rows' here, so nothing
 * proves a row. What it may mean is hidden and named, and closes the source. The time given with a record may be a guess, so an older one
 * counts too when it may mean something here.
 */
export async function replayPurgesInRestore(tx: BrainEngine, input: {
  lines: PurgeMirrorLine[] | null;
  /** How `lines` were read, when they are a mirror's. */
  record?: PurgeRecord;
  /** The owner confirmed at a terminal that a record without its marker holds every purge. */
  confirmed?: boolean;
  /** The purges the original brain's own database holds, read beside the record, or why it was not read. */
  live?: PurgeMirrorLine[] | 'in_use' | 'unreadable';
  archivedAt: string;
  restoreId: string;
  allTimes?: boolean;
  deferCoverageRestored?: boolean;
  /** Where a source's files are while the restore runs, also of a source it leaves unconnected. */
  restoredFiles?: (path: string | null, sourceId: string) => string | null;
  /** Whether that folder has this file. */
  hasFile?: (folder: string, path: string) => boolean;
  onPage?: (page: { source_id: string; slug: string }) => void;
  onRebuilt?: (rebuilt: Map<string, ReplayedPurgeSourceRebuild>) => void;
  onDeferredCoverage?: (deferred: DeferredCoverageRestored) => void;
}):
  Promise<PurgeReplayResult> {
  const [tables] = await tx.executeRaw<{ present: boolean; config: boolean }>("SELECT to_regclass('belief_events') IS NOT NULL AS present, to_regclass('config') IS NOT NULL AS config");
  const ledger = tables?.present === true, hasConfig = tables?.config === true;
  const sources = await tx.executeRaw<{ id: string; incarnation: string; archived: boolean }>('SELECT id, incarnation::text AS incarnation, archived FROM sources ORDER BY id');
  const replays: ReplayRecord[] = [];
  const check = input.record && await checkRecord(tx, input.record);
  const named = check && [...check.damaged.map(d => d.request), ...check.lost.map(p => p.request), ...(input.lines ?? []).filter(l => l.kind === 'committed').map(l => l.request)];
  // An original database that lacks a purge the record names is itself an older copy, and proves nothing about the record. A current one also lacks
  // a purge that was taken back, so with one in the record nothing tells the two apart.
  const back = input.record?.taken_back, original = Array.isArray(input.live) ? input.live.filter(l => !back?.includes(l.request)) : undefined, live = original && !back && !named?.some(request => !request || !original.some(l => l.request === request)) ? original : undefined;
  const confirmed = check?.unmarked === true && input.confirmed === true && lacksOnlyMarker(input.record!);
  const short = !!check && !check.whole && !confirmed && !(live && !check.damaged.length);
  const record: PurgeReplayResult['record'] = short ? { state: 'incomplete', ...(check.damaged.length ? { damaged_lines: check.damaged.map(d => d.line), damaged_requests: check.damaged.flatMap(d => d.request_id ?? []) } : {}),
    ...(live ? { compared: true as const } : {}), ...(!live && check.lost.length ? { lost_requests: check.lost.map(p => p.request_id ?? p.request) } : {}), ...(!live && check.unmarked ? { unmarked: true as const } : {}), ...(!live && check.gap ? { gap: true as const } : {}) }
    : input.record && input.record.state !== 'read' && !live ? { state: 'missing' } : undefined;
  /** A purge is or may be missing, and nothing says in which source what it removed is back. */
  const unknown = short && hasConfig;
  const said = { ...(record ? { record: { ...record, ...(unknown ? { closed: true as const } : {}) } } : {}), ...(typeof input.live === 'string' ? { original: input.live } : {}), ...(confirmed ? { record_confirmed: true as const } : {}), ...(input.record?.state === 'read' && !live && !short ? { as_of: input.record.as_of ?? input.record.lines.at(-1)?.recorded_at ?? input.archivedAt } : {}) };
  const lines = original ? [...input.lines ?? [], ...original] : input.lines ?? (short && !(check.unmarked && input.record?.state === 'missing') || confirmed ? [] : null);
  const worst = (states: ReadonlyArray<PurgeReplayState | null>) => states.reduce<PurgeReplayState>((a, b) => b && RANK[b] > RANK[a] ? b : a, short ? 'incomplete' : 'none');
  let resumedState: PurgeReplayState | null = null;
  let text: Pick<PurgeReplayResult, 'text_elsewhere' | 'places' | 'edited_copies'> = {};
  /** Closes what these purges left undecided, or every source, with a mark of this run, and says what is closed then, also from an earlier restore. */
  const close = async (requestIds: ReadonlySet<string>): Promise<{ closed_sources?: string[] }> => {
    if (!hasConfig) return {};
    const closing = await import('./closed-sources.ts'), open = await undecidedOf(tx, requestIds), at = new Date().toISOString();
    const closed = await closing.closeAfterReplay(tx, randomUUID(), Object.fromEntries((unknown ? sources.map(s => s.id) : [...open.keys()]).map(id => [id, { at, ...(unknown ? { backup: new Date(input.archivedAt).toISOString() } : {}), purges: open.get(id) ?? {} }])));
    return closed.length ? { closed_sources: closed } : {};
  };
  let closed: { closed_sources?: string[] } = {};
  if (confirmed && hasConfig) await tx.setConfig(RECORD_CONFIRMED_KEY, JSON.stringify({ at: new Date().toISOString(), backup: input.archivedAt }));
  if (lines) {
    const committed = new Set(lines.filter(l => l.kind === 'committed').map(l => l.request));
    const seen = new Set<string>();
    const newer = lines.filter((l): l is PurgeMirrorIntent => l.kind === 'intent' && (input.allTimes || l.recorded_at > input.archivedAt) && sources.some(s => s.id === l.source_id));
    const pending: Array<{ intent: ReplayedIntent; replay: boolean }> = [];
    for (const intent of newer) {
      if (seen.has(intent.request)) continue;
      seen.add(intent.request);
      const before = hasConfig ? await readReplayOutcome(tx, intent.request_id, intent.source_id) : null;
      if (before && before.outcome !== 'complete' && !(before.outcome === 'unverified' && committed.has(intent.request))) {
        replays.push({ ...before, request: intent.request, request_id: intent.request_id, scope: intent.scope, source_id: intent.source_id });
        continue;
      }
      if (before?.outcome === 'complete' || await holdsPurge(tx.executeRaw.bind(tx), intent.request)) continue;
      if (replayFault === 'skip_replay') continue;
      const here = sources.find(s => s.id === intent.source_id)!.incarnation;
      if (intent.source_incarnation !== here) {
        const { page_id: _page, ...rest } = intent;
        if (input.record || intent.recorded_at > input.archivedAt) pending.push({ intent: { ...rest, source_incarnation: here, lifetimes: [], facts: intent.facts.map(({ page_id: _of, ...fact }) => fact), fresh: false, backup: null, existed_by: null, other: true }, replay: false });
        continue;
      }
      const backup = input.allTimes && input.record ? null : input.archivedAt;
      pending.push({ intent: { ...intent, fresh: !input.allTimes, backup, existed_by: backup !== null && input.allTimes && Date.parse(backup) < Date.parse(intent.recorded_at) ? backup : backup && intent.recorded_at }, replay: committed.has(intent.request) || replayFault === 'replay_uncommitted' });
    }
    const run = await replayRun(tx, pending.filter(p => p.replay).map(p => p.intent), ledger);
    const priorMarkers = new Map<string, PendingPurgeReplayMarker>();
    // Resume ONLY work a prior purge replay recorded in config (coverage-independent; never touches unrelated archived live sweeps or unrelated unsealed pages).
    if (hasConfig && sources.length) {
      for (const source of sources) {
        const marker = parsePendingMarker(await tx.readStoredConfigValue(`${PENDING_REPLAY_CONFIG_PREFIX}${source.id}`));
        if (!marker) continue;
        priorMarkers.set(source.id, marker);
        const entry = sourceRebuildEntry(run.rebuiltBySource, source.id);
        for (const s of marker.slugs) entry.slugs.add(s);
        for (const s of marker.unsealed) entry.unsealed.add(s);
        for (const reqId of marker.derivationPurges) (entry.derivationPurges ??= new Set<string>()).add(reqId);
        if (input.deferCoverageRestored && !source.archived && marker.slugs.length && run.present.has('page_projection_jobs')) {
          await queueInlineProjectionJobs(tx, source.id, [], marker.slugs);
        }
        if (resumedState === null || RANK[marker.state] > RANK[resumedState]) resumedState = marker.state;
      }
    }
    for (const { intent, replay } of pending) {
      const found = intent.scope === 'page' && intent.slug ? await replayedPage(tx, intent, ledger) : null;
      if (replay && found?.page) input.onPage?.({ source_id: intent.source_id, slug: found.page.slug });
      const page = found && { slug: found.page?.slug ?? intent.slug, ...(found.page ? {} : { absent: true as const }), ...(found.similar.length ? { similar: found.similar.map(p => p.slug), open_pages: found.similar } : found.page && !replay ? { open_pages: [{ id: found.page.id, slug: found.page.slug }] } : {}) };
      const done = replay ? await replayOne(tx, intent, ledger, run) : { outcome: intent.other && committed.has(intent.request) ? 'partial' as const : 'unverified' as const, ...(intent.scope === 'fact' ? await withholdUnverified(tx, intent, run) : {}) };
      const detail: ReplayDetail = { ...done, ...(done.outcome === 'complete' ? {} : page) };
      if (intent.other && intent.recorded_at <= input.archivedAt && !leavesOpen(detail)) continue;
      if (hasConfig) await tx.setConfig(`${REPLAYED_KEY}${intent.request_id}`, `${detail.outcome} ${JSON.stringify({ ...detail, source_id: intent.source_id })}`);
      replays.push({ ...detail, request: intent.request, request_id: intent.request_id, scope: intent.scope, ...(detail.outcome === 'complete' ? {} : { source_id: intent.source_id }) });
    }
    closed = await close(new Set(newer.map(intent => intent.request_id)));
    text = { ...await replayedTextElsewhere(tx, run, input), ...(run.editedCopies.length ? { edited_copies: run.editedCopies } : {}) };
    const state = worst([replayState(replays), resumedState, closed.closed_sources ? 'partial' : null]);
    if (run.rebuiltBySource.size) {
      const perSource = new Map<string, PendingPurgeReplayMarker>();
      const deferredSources: Array<{ id: string; incarnation: string }> = [];
      const untouchedSources: Array<{ id: string; incarnation: string }> = [];
      for (const source of sources) {
        const entry = run.rebuiltBySource.get(source.id);
        if (entry) {
          entry.incarnation = source.incarnation;
          entry.archived = source.archived;
          deferredSources.push(source);
          const prior = priorMarkers.get(source.id);
          const srcNew = replays.filter(r => newerFor(lines, r.request, source.id));
          const mergedReplays = mergeReplayRecords(prior?.replays ?? [], srcNew);
          const newSrcState = worst([replayState(srcNew)]);
          const srcState: PurgeReplayState = prior && !srcNew.length
            ? prior.state
            : (prior && RANK[prior.state] > RANK[newSrcState] ? prior.state : (srcNew.length ? newSrcState : state));
          const marker: PendingPurgeReplayMarker = {
            slugs: [...entry.slugs],
            unsealed: [...entry.unsealed],
            derivationPurges: [...(entry.derivationPurges ?? [])],
            state: srcState,
            restoreId: prior && !srcNew.length ? prior.restoreId : input.restoreId,
            archivedAt: prior && !srcNew.length ? prior.archivedAt : input.archivedAt,
            replays: mergedReplays,
          };
          perSource.set(source.id, marker);
          if (input.deferCoverageRestored && hasConfig) {
            await tx.setConfig(`${PENDING_REPLAY_CONFIG_PREFIX}${source.id}`, JSON.stringify(marker));
          }
        } else {
          untouchedSources.push(source);
        }
      }
      input.onRebuilt?.(run.rebuiltBySource);
      if (input.deferCoverageRestored) {
        if (ledger && untouchedSources.length) {
          for (const source of untouchedSources) {
            const srcReplays = replays.filter(r => newerFor(lines, r.request, source.id));
            if (priorMarkers.size > 0 && !srcReplays.length) continue;
            await appendCoverageRestoredEvents(tx, [source], {
              restoreId: input.restoreId,
              archivedAt: input.archivedAt,
              state: worst([replayState(srcReplays)]),
              replays: srcReplays,
              lines,
            });
          }
        }
        input.onDeferredCoverage?.({
          sources: deferredSources,
          restoreId: input.restoreId,
          archivedAt: input.archivedAt,
          state,
          replays,
          lines,
          ledger,
          hasConfig,
          perSource,
        });
        return { state, replays, ...(ledger ? {} : { ledger: 'absent' as const }), ...said, ...closed, ...text };
      }
    }
  } else closed = await close(new Set());
  const state = lines ? worst([replayState(replays), resumedState, closed.closed_sources ? 'partial' : null]) : 'unavailable';
  if (!ledger) return { state, replays, ledger: 'absent', ...said, ...closed, ...text };
  await appendCoverageRestoredEvents(tx, sources, {
    restoreId: input.restoreId,
    archivedAt: input.archivedAt,
    state,
    replays,
    lines,
  });
  return { state, replays, ...said, ...closed, ...text };
}

async function appendCoverageRestoredEvents(
  tx: BrainEngine,
  sources: ReadonlyArray<{ id: string; incarnation: string }>,
  opts: {
    restoreId: string;
    archivedAt: string;
    state: PurgeReplayState;
    replays: readonly ReplayRecord[];
    lines: PurgeMirrorLine[] | null;
    perSource?: ReadonlyMap<string, PendingPurgeReplayMarker>;
  },
): Promise<void> {
  for (const source of sources) {
    const [covered] = await tx.executeRaw<{ id: number }>(`SELECT id FROM belief_events WHERE source_id = $1 AND source_incarnation = $2::uuid AND subject_kind = 'coverage'
      LIMIT 1`, [source.id, source.incarnation]);
    if (!covered) continue;
    const per = opts.perSource?.get(source.id);
    await appendBeliefEvents(tx, [{
      sourceId: source.id,
      incarnation: source.incarnation,
      lifetime: null,
      slug: '',
      subjectKind: 'coverage',
      subjectKey: COVERAGE_KEY,
      eventType: 'coverage.restored',
      trustTier: 'unknown',
      tierBasis: 'unknown',
      visibility: 'world',
      value: null,
      stateHash: '',
      cause: {
        op: 'coverage.restored',
        restore_id: per?.restoreId || opts.restoreId,
        archived_at: per?.archivedAt || opts.archivedAt,
        purge_replay: per?.state ?? opts.state,
        replays: per ? per.replays : opts.replays.filter(r => newerFor(opts.lines, r.request, source.id)),
      },
    }], { publicationId: randomUUID(), origin: 'live', purgesPossible: false });
  }
}

const newerFor = (lines: PurgeMirrorLine[] | null, request: string, sourceId: string) =>
  !!lines?.some(l => l.kind === 'intent' && l.request === request && l.source_id === sourceId);

/** The last restore's purge replay per source (`coverage.restored`), for the doctor finding: anything but none/complete asks the user. */
export async function readRestorePurgeReplay(engine: Pick<BrainEngine, 'executeRaw'>): Promise<Array<{ source_id: string; archived_at: string; purge_replay: PurgeReplayState;
  replays: ReplayRecord[]; recorded_at: string }>> {
  const rows = await engine.executeRaw<{ source_id: string; cause: unknown; recorded_at: string }>(`SELECT DISTINCT ON (e.source_id) e.source_id, e.cause, e.recorded_at
    FROM belief_events e JOIN sources s ON s.id = e.source_id AND s.incarnation = e.source_incarnation
    WHERE e.subject_kind = 'coverage' AND e.event_type = 'coverage.restored' ORDER BY e.source_id, e.id DESC`);
  return rows.map(r => {
    const cause = (typeof r.cause === 'string' ? JSON.parse(r.cause) : r.cause) as { archived_at: string; purge_replay: PurgeReplayState; replays?: ReplayRecord[] };
    return { source_id: r.source_id, archived_at: cause.archived_at, purge_replay: cause.purge_replay, replays: cause.replays ?? [], recorded_at: new Date(r.recorded_at).toISOString() };
  });
}

/**
 * The text-free intents of every purge a pre-restore database's tombstones (fact_purges, take_purges, page_purges) record,
 * grouped by request, each with its committed line. The database is complete by construction, so `purged_at` bounds nothing.
 */
export async function purgeLinesFromDatabase(preRestore: Pick<BrainEngine, 'executeRaw'>): Promise<PurgeMirrorLine[]> {
  interface Recorded { request: string; source_id: string; at: string; request_id: string | null; purge: { fact_ids?: number[]; take_ids?: number[]; page_id?: number; created?: CreatedTimes; subject?: string; closed?: true; added_labels?: string[] } | null }
  const facts = await preRestore.executeRaw<Recorded & { visibility: string; subject: string; fact_hash: string; has_surviving: boolean }>(`SELECT
      fp.request_id::text AS request, fp.source_id, fp.visibility, fp.subject, fp.fact_hash, fp.purged_at::text AS at,
      (SELECT r.outcome->'purge' FROM persistence_requests r WHERE r.id = fp.request_id) AS purge,
      (SELECT r.request_id::text FROM persistence_requests r WHERE r.id = fp.request_id) AS request_id,
      (${REDERIVE_READABLE_SQL} AND EXISTS (
        SELECT 1 FROM facts f
        LEFT JOIN pages op
          ON f.source_markdown_slug IS NOT NULL
         AND op.source_id = f.source_id
         AND op.slug = f.source_markdown_slug
         WHERE f.source_id = fp.source_id
           AND gbrain_fact_fingerprint(f.fact) = fp.fact_hash
           AND f.expired_at IS NULL
           AND NOT ${outcomeMarkerSql('f')}
           AND (f.source_markdown_slug IS NULL OR (
             op.id IS NOT NULL AND op.deleted_at IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM needs_rederive nrp
                WHERE nrp.derived_table = 'pages'
                  AND nrp.derived_id = op.id::text
                  AND nrp.reason <> 'input_lowered'
             )
           ))
           AND NOT EXISTS (
             SELECT 1 FROM needs_rederive nr
              WHERE nr.derived_table = 'facts'
                AND nr.derived_id = f.id::text
                AND nr.reason <> 'input_lowered'
           )
      )) AS has_surviving
    FROM fact_purges fp WHERE fp.request_id IS NOT NULL`);
  const takes = await preRestore.executeRaw<{ request: string; source_id: string; subject: string; claim_hash: string; at: string }>(`SELECT request_id::text AS request, source_id, subject, claim_hash,
      purged_at::text AS at FROM take_purges WHERE request_id IS NOT NULL`);
  const pages = await preRestore.executeRaw<Recorded & { slug: string; content_hash: string }>(`SELECT pp.request_id::text AS request,
      pp.source_id, pp.slug, pp.content_hash, pp.purged_at::text AS at, r.request_id::text AS request_id, r.outcome->'purge' AS purge FROM page_purges pp LEFT JOIN persistence_requests r ON r.id = pp.request_id WHERE pp.request_id IS NOT NULL`);
  const incarnations = new Map((await preRestore.executeRaw<{ id: string; incarnation: string }>('SELECT id, incarnation::text AS incarnation FROM sources'))
    .map(s => [s.id, s.incarnation]));
  const intents = new Map<string, PurgeMirrorIntent>();
  const intentFor = (request: string, sourceId: string, at: string) => {
    const existing = intents.get(request);
    if (existing) return existing;
    const created: PurgeMirrorIntent = { kind: 'intent', request, request_id: request, source_id: sourceId, source_incarnation: incarnations.get(sourceId) ?? '',
      scope: 'fact', recorded_at: new Date(at).toISOString(), purge_epoch: 0, facts: [], takes: [], lifetimes: [] };
    intents.set(request, created);
    return created;
  };
  const kept = pages.length ? await keptFactsOfDatabase(preRestore) : undefined;
  // Read as it was stored: today's page of that name may be another one.
  const read = (purge: Recorded['purge'] | string) => typeof purge === 'string' ? JSON.parse(purge) as Recorded['purge'] : purge;
  for (const p of pages) {
    const i = intentFor(p.request, p.source_id, p.at), { page_id, created, closed } = read(p.purge) ?? {};
    i.scope = 'page'; i.slug = p.slug; i.request_id = p.request_id ?? i.request_id; i.content_hashes = [...(i.content_hashes ?? []), p.content_hash];
    if (kept) i.kept = kept;
    if (page_id !== undefined) i.page_id = page_id;
    if (created) i.created = created;
    if (closed) i.closed = true;
  }
  for (const f of facts) {
    const i = intentFor(f.request, f.source_id, f.at), purge = i.scope === 'fact' ? read(f.purge) : null;
    if (f.request_id && i.scope === 'fact') i.request_id = f.request_id;
    if (purge?.fact_ids) i.fact_ids = purge.fact_ids;
    if (purge?.take_ids) i.take_ids = purge.take_ids;
    if (purge?.created) i.created = purge.created;
    // A purge also leaves a tombstone for a page that held the fact for someone else; the fact itself is about `subject`.
    if (purge?.subject !== undefined && purge.subject !== f.subject) continue;
    i.facts.push({ fact_hash: f.fact_hash, visibility: f.visibility, subject: f.subject, ...(purge?.page_id === undefined ? {} : { page_id: purge.page_id }), ...(purge?.added_labels?.includes(f.visibility) ? { added: true as const } : {}), ...(i.scope === 'page' && f.has_surviving ? { partial: true as const } : {}) });
  }
  for (const t of takes) {
    const i = intentFor(t.request, t.source_id, t.at);
    if (i.scope === 'fact' && !i.facts.length) i.facts.push({ fact_hash: t.claim_hash, visibility: 'world', subject: t.subject });
    i.takes.push(t.claim_hash);
  }
  return [...intents.values()].sort((a, b) => a.recorded_at < b.recorded_at ? -1 : 1)
    .flatMap(i => [i, { kind: 'committed' as const, request: i.request, recorded_at: i.recorded_at }]);
}

/**
 * Postgres restores happen outside gbrain: `gbrain beliefs replay-purges` replays `lines` (a purge mirror or a pre-restore
 * database's tombstones) into the restored database, every purge the restored database does not already hold, whatever its
 * time; `archivedAt` is the archive time `coverage.restored` names. Without `apply` the same replay runs in a transaction
 * that rolls back, so the preview is exactly what `--apply` writes.
 */
/**
 * Post-commit chunk projection rebuild and derivation sweep verification for restore-time purge replays (#12501).
 * Fails closed (throws `purge_replay_incomplete`) if any inline or segmented page fails to rebuild/seal, retains
 * stale chunks, or leaves a segment derivation sweep unfinished — never silently swallowing errors.
 */
export async function finishReplayedPurgeRebuilds(
  engine: BrainEngine,
  rebuilt: ReadonlyMap<string, ReplayedPurgeSourceRebuild>,
): Promise<void> {
  if (!rebuilt.size) return;
  bumpWithdrawalVersion();
  for (const [sourceId, entry] of rebuilt) {
    const inlineSlugs = [...entry.slugs];
    const segmentedSlugs = [...entry.unsealed];
    const derivationPurges = [...(entry.derivationPurges ?? [])];
    if (replayFault === 'chunk_rebuild_fail') {
      throw replayRebuildIncomplete(sourceId, [...inlineSlugs, ...segmentedSlugs], 'forced chunk rebuild failure');
    }
    if (!entry.archived) {
      if (inlineSlugs.length) {
        const failures: ProjectionRebuildFailure[] = [];
        for (let start = 0; start < inlineSlugs.length; start += 100) {
          await rebuildPendingPageProjections(engine, 100, {
            pages: { sourceId, slugs: inlineSlugs.slice(start, start + 100) },
            onFailure: failure => { failures.push(failure); },
          });
        }
        if (failures.length) {
          throw replayRebuildIncomplete(sourceId, failures.map(f => f.slug), failures[0]!.reason);
        }
        const stillUnsealed: string[] = [];
        for (const slug of inlineSlugs) {
          const head = await engine.readProjectionHead(sourceId, slug);
          if (!head) continue;
          const seg = await engine.readSegmentedPageHead(head.id);
          if (seg?.body_storage === 'segmented') continue;
          if (head.sealed !== true) stillUnsealed.push(slug);
        }
        if (stillUnsealed.length) {
          throw replayRebuildIncomplete(sourceId, stillUnsealed, 'inline projection remained unsealed');
        }
      }
      for (const slug of segmentedSlugs) {
        const built = await buildSegmentedProjection(engine, { sourceId, slug });
        const head = await engine.readProjectionHead(sourceId, slug);
        if (!head) continue;
        const seg = await engine.readSegmentedPageHead(head.id);
        if (seg?.body_storage !== 'segmented') {
          if (head.sealed !== true) {
            throw replayRebuildIncomplete(sourceId, [slug], 'projection remained unsealed');
          }
          continue;
        }
        const stale = await hasStaleChunks(
          engine,
          head.id,
          Number(seg.body_generation),
          await liveOccurrenceIds(engine, head.id, Number(seg.body_generation)),
        );
        if (!built.sealed || head.sealed !== true || stale) {
          throw replayRebuildIncomplete(sourceId, [slug], stale ? 'segmented page still holds stale chunks' : 'segmented projection remained unsealed');
        }
      }
    }
    for (const reqId of derivationPurges) {
      let retried = false;
      for (let pass = 0; pass < 32; pass++) {
        await continueDerivationPurges(engine, sourceId, retried ? { first: reqId } : { first: reqId, retry: reqId });
        retried = true;
        const remaining = await derivationPurgeState(engine, reqId);
        if (remaining === null) break;
        if (remaining.state === 'stalled') {
          throw replayRebuildIncomplete(sourceId, segmentedSlugs, `page_segment_derivations sweep remained ${remaining.state}${remaining.reason ? ` (${remaining.reason})` : ''}`);
        }
      }
      const remaining = await derivationPurgeState(engine, reqId);
      if (remaining !== null) {
        throw replayRebuildIncomplete(sourceId, segmentedSlugs, `page_segment_derivations sweep remained ${remaining.state}`);
      }
    }
  }
}

/**
 * Runs post-commit projection rebuilds and derivation sweeps, then clears the durable pending-replay markers and appends
 * deferred `coverage.restored` events only after every rebuild and sweep succeeds. If the process crashes or a rebuild
 * fails, `purge_replay.pending.<sourceId>` remains in `config` (without poisoning append-only `belief_events`), so
 * `gbrain doctor` surfaces the incomplete state and retrying `replayPurges --apply` resumes and finishes it cleanly.
 */
export async function finalizeReplayedPurgeRestore(
  engine: BrainEngine,
  rebuilt: ReadonlyMap<string, ReplayedPurgeSourceRebuild>,
  deferred?: DeferredCoverageRestored,
): Promise<void> {
  await finishReplayedPurgeRebuilds(engine, rebuilt);
  const clearSources = [...rebuilt.keys()];
  const hasConfig = deferred ? deferred.hasConfig : true;
  const writeCoverage = Boolean(deferred?.ledger && deferred.sources.length);
  if (writeCoverage || (hasConfig && clearSources.length)) {
    await engine.transaction(async tx => {
      if (hasConfig) {
        for (const sourceId of clearSources) {
          await tx.unsetConfig(`${PENDING_REPLAY_CONFIG_PREFIX}${sourceId}`);
        }
      }
      if (writeCoverage && deferred) {
        await appendCoverageRestoredEvents(tx, deferred.sources, {
          restoreId: deferred.restoreId,
          archivedAt: deferred.archivedAt,
          state: deferred.state,
          replays: deferred.replays,
          lines: deferred.lines,
          perSource: deferred.perSource,
        });
      }
    });
  }
}

export async function replayPurges(restored: BrainEngine, input: { lines: PurgeMirrorLine[] | null; record?: PurgeRecord; confirmed?: boolean; archivedAt: string; apply: boolean }): Promise<PurgeReplayResult> {
  const preview = new Error('replay preview rolled back');
  const restoreId = randomUUID(), pages: Array<{ source_id: string; slug: string }> = [];
  const archivedAt = new Date(input.archivedAt).toISOString();
  let result: PurgeReplayResult | undefined;
  let rebuilt: Map<string, ReplayedPurgeSourceRebuild> | undefined;
  let deferredCoverage: DeferredCoverageRestored | undefined;
  try {
    await restored.transaction(async tx => {
      result = await replayPurgesInRestore(tx, {
        lines: input.lines,
        ...(input.record ? { record: input.record, confirmed: input.confirmed } : {}),
        archivedAt,
        restoreId,
        allTimes: true,
        deferCoverageRestored: input.apply,
        onPage: page => { pages.push(page); },
        onRebuilt: map => { rebuilt = map; },
        onDeferredCoverage: deferred => { deferredCoverage = deferred; },
      });
      if (!input.apply) throw preview;
    });
  } catch (error) { if (error !== preview) throw error; }
  if (input.apply && (rebuilt?.size || deferredCoverage)) {
    await finalizeReplayedPurgeRestore(restored, rebuilt ?? new Map(), deferredCoverage);
  }
  return { ...result!, ...(!input.apply && pages.length ? { would_delete: pages } : {}) };
}

/** `replayPurges` from a pre-restore database, applied. */
export async function replayPurgesFromDatabase(restored: BrainEngine, preRestore: Pick<BrainEngine, 'executeRaw'>, archivedAt: string): Promise<PurgeReplayResult> {
  return replayPurges(restored, { lines: await purgeLinesFromDatabase(preRestore), archivedAt, apply: true });
}
