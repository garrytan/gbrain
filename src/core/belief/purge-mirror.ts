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
import { chmodSync, closeSync, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { flushDirectory } from '../fs-durable.ts';
import { configDir } from '../config.ts';
import { opError } from '../ops/contract.ts';
import { COVERAGE_KEY, factKey, pageKey, slugRef } from './keys.ts';
import { appendBeliefEvents, type BeliefEventDraft } from './append.ts';
import { appendDerivedHidden, bumpPurgeEpoch, derivedBeliefTargets, pageLifetimesOf, pagePurgeClaims, redactCarryingFields, redactPurgedKeys, registerLiveCarriers, registerVersionCarriers } from './purge.ts';
import { bumpWithdrawalVersion } from '../context/withdrawal-version.ts';
import { derivedRowsFrom, hideDerivedRows, type DerivationRef } from '../facts/derivation-inputs.ts';
import { declareWriteSource, deletePageVersionsAfter, deletePurgedMirroredTimelineEntries, holdsPurge, listPurgeMirroredTimelineEntries, readLastPageVersionId, readLivePageStorage, readPageIdBySlug, readPageName, readPurgedRowsHere, readTakenFactIds,
  refreshPurgedTimelinePageSearchVectors } from '../engine-sql/facts-purge.ts';
import { listConfigKeysHolding } from '../engine-sql/config.ts';
import { withTrustKeep } from '../persistence/context.ts';
import { describePlaces, recordPurgedFacts, searchPurgePlaces, type PurgePlace } from '../facts/purge-places.ts';
import { recordFactWithdrawal } from '../facts/withdrawal.ts';
import { PURGE_UNPROVEN_EXIT_CODE } from '../exit-codes.ts';
import { readDerivedPurgeClaims, readReferencedPageDerivationInputs, scrubDerivedPageFacts } from '../facts/derived-page-purge.ts';
import { REDERIVE_READABLE_SQL } from '../eligibility/sql.ts';
import { holdingSlugSql } from '../facts-fence.ts';
import { outcomeMarkerSql } from '../facts/audit-sources.ts';
import { pageChangeReasons, redactGitEffectReasons } from '../facts/purge-reasons.ts';
import { claimTexts, reasonNeedle } from '../facts/purge-verify.ts';
import { discoverWithdrawalTargets, withdrawalDiscoveryFailure } from '../facts/withdrawal-discovery.ts';
import { ownedMemoryPageRowSql, ownedMemorySubjectSql, unbackedEntitySql } from '../facts/withdrawal-schema.ts';
import { escapeFenceCell } from '../fence-shared.ts';
import { scrubGenerationLedger } from '../generations/ledger-scrub.ts';
import { readFix } from '../ops/op-fix.ts';
import { buildSegmentedProjection, hasStaleChunks, liveOccurrenceIds, STALE_CHUNKS_SQL } from '../page-body/projection.ts';
import { continueDerivationPurges, derivationPurgeState, recordDerivationPurge } from '../page-body/segment-derive.ts';
import { rebuildPendingPageProjections, type ProjectionRebuildFailure } from '../page-state/projections.ts';
import { redactRequestIntents, sweepRequestsForGroups, type IntentRedactionTarget } from '../persistence/intent-redaction.ts';
import { declarePersistenceProtocol } from '../persistence/protocol.ts';
import { clearRebuildableCache } from '../persistence/rebuildable-cache.ts';
import { sweepPeopleStores } from '../people/purge.ts';

export const PURGE_MIRROR_FILE = 'purge-events.jsonl';

export type PurgeReplayFault = 'skip_replay' | 'replay_uncommitted' | 'always_complete' | 'incomplete_census' | 'chunk_rebuild_fail';
let replayFault: PurgeReplayFault | null = null;
/** Forced-probe seam (section 11): a deliberately broken replay the restore probes must catch. Null restores it. */
export function __setPurgeReplayFaultForTests(fault: PurgeReplayFault | null): void { replayFault = fault; }

/** `page_id`: the subject's page, which keeps its id through a rename. */
export interface PurgeMirrorFact { fact_hash: string; visibility: string; subject: string; partial?: true; page_id?: number;
  /** Set by a replay (`inBackup`), never written: only these rows, and `keep` when another fact has the same key, so no tombstone is left for it. */
  ids?: number[]; keep?: true }
export interface PurgeMirrorIntent {
  kind: 'intent'; request: string; request_id: string; source_id: string; source_incarnation: string; scope: 'fact' | 'page';
  recorded_at: string; purge_epoch: number; slug?: string; content_hashes?: string[]; facts: PurgeMirrorFact[]; takes: string[]; lifetimes: string[];
  /** The rows a fact purge deleted: timeline entries name them. */
  fact_ids?: number[];
  /** Set by a replay (`inBackup`), never written: rows of the backup (`ids`) that may be the purged fact or another one. */
  unsure?: PurgeMirrorFact[];
}
export type PurgeMirrorLine = PurgeMirrorIntent | { kind: 'committed'; request: string; recorded_at: string };

export const purgeMirrorPath = (home = configDir()) => join(home, PURGE_MIRROR_FILE);

/** Beside the mirror, the last purge it was given: shows that the mirror was lost, emptied or cut off. */
export const PURGE_LAST_FILE = 'purge-events.last.json';

/** On disk in full when it returns, on a line of its own also after a line a crash cut short. Returns what takes the line off again. */
function writeMirrorLine(line: Record<string, unknown>, home: string): () => void {
  const path = purgeMirrorPath(home), record = `${JSON.stringify({ ...line, recorded_at: new Date().toISOString() })}\n`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, 'a+', 0o600);
  let size = 0, text = record;
  // Only what this call wrote, as far as it got: another process may have added a line since.
  const undo = (): void => {
    const whole = readFileSync(path);
    if (whole.length > size && Buffer.from(text).subarray(0, whole.length - size).equals(whole.subarray(size))) truncateSync(path, size);
  };
  try {
    ({ size } = fstatSync(fd));
    const end = Buffer.alloc(1);
    if (size) readSync(fd, end, 0, 1, size - 1);
    if (size && end[0] !== 10) text = `\n${record}`;
    // Writes until everything is written or throws, on a full disk too.
    writeFileSync(fd, text);
    fsyncSync(fd);
  } catch (error) { try { undo(); } catch { /* the half line stays: the next one starts on its own, and a restore names this one */ } throw error; }
  finally { closeSync(fd); }
  chmodSync(path, 0o600);
  flushDirectory(dirname(path));
  return undo;
}

/** A purge by its two ids, for one the mirror was given and no longer holds. */
interface NamedPurge { request: string; request_id?: string }
/** `last` null: a restored brain, whose purges until now are in its backup. `lost` keeps what an earlier `last` showed to be missing. */
export function writeLastPurge(last: NamedPurge | null, home = configDir(), lost: NamedPurge[] = []): void {
  const path = join(home, PURGE_LAST_FILE), staged = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(staged, 'wx', 0o600);
    try { writeFileSync(fd, `${JSON.stringify({ request: null, ...last, recorded_at: new Date().toISOString(), ...(lost.length ? { lost } : {}) })}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(staged, path);
  } catch (error) { rmSync(staged, { force: true }); throw error; }
  flushDirectory(home);
}

const purgeListeners = new Set<() => void>();
/** Calls `fn` after every purge intent line this process writes (shadow replay capture deletes its epoch). Returns the unsubscribe. */
export function onPurgeIntent(fn: () => void): () => void { purgeListeners.add(fn); return () => { purgeListeners.delete(fn); }; }

/**
 * Appends and fsyncs the `intent` line inside the purge transaction, before it commits. A mirror that cannot be
 * written refuses the purge with the typed `purge_mirror_unwritable` (review #22): committing without the line would
 * let a later restore bring the content back silently.
 */
export function appendPurgeIntent(line: Omit<PurgeMirrorIntent, 'recorded_at' | 'kind'>, home = configDir()): void {
  try {
    const { lost } = readPurgeRecord(purgeMirrorPath(home));
    const undo = writeMirrorLine({ kind: 'intent', ...line }, home);
    try { writeLastPurge({ request: line.request, request_id: line.request_id }, home, lost); } catch (error) { undo(); throw error; }
    for (const fn of purgeListeners) { try { fn(); } catch { /* a listener never fails a purge */ } }
  }
  catch (error) {
    throw opError('purge_mirror_unwritable', 'This purge could not record itself in the purge mirror, so nothing was purged.',
      `${purgeMirrorPath(home)} could not be written (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}). Make it a writable file owned by the brain's user (mode 0600), then run the purge again with a new request_id.`);
  }
}

/** Appends the `committed` line after the purge committed (the coordinator's after-commit step for a page purge). Best effort: a missing line reads as `unverified` at restore. */
export function appendPurgeCommitted(request: string, home = configDir()): boolean {
  try { writeMirrorLine({ kind: 'committed', request }, home); return true; } catch { return false; }
}

export interface PurgeRecord {
  state: 'read' | 'empty' | 'missing' | 'unreadable';
  /** Every whole line. */
  lines: PurgeMirrorLine[];
  /** Lines that are not whole, with the purge each names when that part can be read. */
  damaged: Array<{ line: number; request?: string; request_id?: string }>;
  /** The last purge the mirror was given (PURGE_LAST_FILE): null for a restored brain without one since, absent when nothing says. */
  last?: string | null;
  /** Purges the mirror was given and does not hold: its end was lost. */
  lost: NamedPurge[];
}
const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
/** The whole line in a line that holds one: alone, or after one that was cut off (an earlier version wrote on without a line break). */
function wholeLine(text: string): { line?: PurgeMirrorLine; cut?: string } {
  for (let at = 0; at >= 0; at = text.indexOf('{"kind":"', at + 1)) {
    try {
      const line = JSON.parse(text.slice(at)) as PurgeMirrorLine;
      if (line && typeof line === 'object' && typeof line.request === 'string' && (line.kind === 'committed' || line.kind === 'intent')) return { line, ...(at ? { cut: text.slice(0, at) } : {}) };
    } catch { /* not from here */ }
  }
  return { cut: text };
}

/** Reads what is left of a mirror. A `committed` line is only written once its purge committed, so one cut off after the request still says so. */
export function readPurgeRecord(path: string): PurgeRecord {
  const record: PurgeRecord = { state: 'read', lines: [], damaged: [], lost: [] };
  try {
    const { request, request_id, lost } = JSON.parse(readFileSync(join(dirname(path), PURGE_LAST_FILE), 'utf8')) as { request: string | null; request_id?: string; lost?: NamedPurge[] };
    if (request === null || typeof request === 'string') { record.last = request; record.lost = [...lost ?? [], ...(request ? [{ request, ...(request_id ? { request_id } : {}) }] : [])]; }
  } catch { /* silent-read-ok: nothing says which purge was last, and recordIsShort asks the database instead */ }
  if (!existsSync(path)) return { ...record, state: 'missing' };
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch { return { ...record, state: 'unreadable' }; }
  if (!text.trim()) return { ...record, state: 'empty' };
  for (const [index, raw] of text.split('\n').entries()) {
    if (!raw.trim()) continue;
    const { line, cut } = wholeLine(raw), committed = cut && new RegExp(`^\\{"kind":"committed","request":"(${UUID})"`).exec(cut)?.[1];
    if (committed) record.lines.push({ kind: 'committed', request: committed, recorded_at: '' });
    else if (cut) {
      const request = new RegExp(`"request":"(${UUID})"`).exec(cut)?.[1], request_id = new RegExp(`"request_id":"(${UUID})"`).exec(cut)?.[1];
      record.damaged.push({ line: index + 1, ...(request ? { request } : {}), ...(request_id ? { request_id } : {}) });
    }
    if (line) record.lines.push(line);
  }
  record.lost = record.lost.filter(p => !record.lines.some(l => l.request === p.request));
  return record;
}

/** The mirror's whole lines. Null when there is no file and no brain home, or it cannot be read at all. */
export function readPurgeMirror(path: string): PurgeMirrorLine[] | null {
  const { state, lines } = readPurgeRecord(path);
  return state === 'unreadable' || state === 'missing' && !existsSync(join(dirname(path), 'config.json')) ? null : lines;
}

/** Whether purges may be missing from `record`: a damaged line, a file that cannot be read, or a purge it was given and does not hold. A purge the restored database holds is not missing. */
async function recordIsShort(tx: BrainEngine, record: PurgeRecord): Promise<{ short: boolean; older: boolean; damaged: PurgeRecord['damaged']; lost: NamedPurge[] }> {
  const held = (request: string) => holdsPurge(tx.executeRaw.bind(tx), request);
  const damaged = [], lost = [];
  for (const line of record.damaged) if (!line.request || !await held(line.request)) damaged.push(line);
  for (const purge of record.lost) if (!damaged.some(d => d.request === purge.request) && !await held(purge.request)) lost.push(purge);
  const older = record.last === undefined && record.state !== 'read' && await holdsPurge(tx.executeRaw.bind(tx), null);
  return { short: damaged.length > 0 || record.state === 'unreadable' || lost.length > 0 || older, older, damaged, lost };
}
export type ReplayOutcome = 'complete' | 'partial' | 'unverified';
export interface ReplayRecord { request: string; request_id: string; scope: string; outcome: ReplayOutcome;
  /** Facts that may be the purged one, forgotten in the restored brain until the user decides. */
  withheld?: number[];
  /** When it is not `complete`: its source, and the page of a page purge. */
  source_id?: string;
  slug?: string;
  /** The backup holds no page known to be that one. */
  absent?: true }
/** `incomplete`: purges are missing from the mirror. `unavailable`: there is no mirror, and nothing says whether there was a purge. */
export type PurgeReplayState = 'none' | 'complete' | 'partial' | 'unverified' | 'incomplete' | 'unavailable';

const RANK: Record<PurgeReplayState, number> = { none: 0, complete: 1, partial: 2, unverified: 3, incomplete: 4, unavailable: 5 };
export const replayState = (records: readonly ReplayRecord[]): PurgeReplayState =>
  records.reduce<PurgeReplayState>((worst, r) => RANK[r.outcome] > RANK[worst] ? r.outcome : worst, 'none');

/**
 * One replayed purge inside the restore transaction. No other process can reach the restored database, so it takes no page keys.
 * `ledger` is false for an archive older than the ledger (schema before v249): tombstones and row removal replay, the ledger passes do not.
 * Rows derived from the purged ones are hidden again and, with a ledger, get their `derived.hidden`; a walk that cannot run
 * (no derivation table) or hits its bound makes the replay `partial`.
 */
/** The restored page a page-scope intent names: by a recorded content hash or (with a ledger) a recorded lifetime, the named slug first. */
async function replayedPage(tx: BrainEngine, intent: PurgeMirrorIntent, ledger: boolean): Promise<{ id: number; slug: string; source_path: string | null } | null> {
  const [page] = await tx.executeRaw<{ id: number; slug: string; source_path: string | null }>(`SELECT p.id, p.slug, p.source_path FROM pages p WHERE p.source_id = $1 AND (p.content_hash = ANY($2::text[])
      ${ledger ? 'OR p.id IN (SELECT l.page_id FROM belief_page_lifetimes l WHERE l.source_id = $1 AND l.page_lifetime = ANY($3::uuid[]))' : 'OR $3::uuid[] IS NULL'})
    ORDER BY (p.slug = $4) DESC, p.id LIMIT 1`, [intent.source_id, intent.content_hashes ?? [], intent.lifetimes, intent.slug]);
  return page ? { id: Number(page.id), slug: page.slug, source_path: page.source_path } : null;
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

/** A purge this restored brain applied again, by its own request id: its outcome, which a repeated replay reports again, and an id no other purge may use. */
const REPLAYED_KEY = 'purge_replay.applied.';
export const readReplayOutcome = (engine: BrainEngine, requestId: string): Promise<string | null> => engine.readStoredConfigValue(`${REPLAYED_KEY}${requestId}`);
/** Request ids of the purges a replay in this brain could not confirm. */
export const listPartialReplays = (engine: BrainEngine): Promise<string[]> => listConfigKeysHolding(engine.executeRaw.bind(engine), REPLAYED_KEY, 'partial');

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

/** Restored facts and takes matched by a fact-scope purge mirror intent (including unbacked-entity copies and consolidated takes), deduplicated by row id. */
async function findFactReplayRows(tx: BrainEngine, intent: PurgeMirrorIntent, unsure: readonly number[] = intent.unsure?.flatMap(f => f.ids!) ?? []): Promise<{
  rows: Array<{ id: number; fact: string; slug: string | null; entity_slug: string | null }>;
  takes: Array<{ id: number; claim: string; page_id: number }>;
  claims: string[];
  byScope: Array<{ scope: PurgeMirrorFact; factIds: number[]; claims: string[] }>;
}> {
  const scopes: PurgeMirrorFact[] = intent.facts.length ? intent.facts : [{ fact_hash: '', visibility: 'world', subject: '*' }];
  const rowMap = new Map<number, { id: number; fact: string; slug: string | null; entity_slug: string | null }>();
  const takeMap = new Map<number, { id: number; claim: string; page_id: number }>();
  const byScope: Array<{ scope: PurgeMirrorFact; factIds: number[]; claims: string[] }> = [];
  for (const scope of scopes) {
    const rows = (await tx.executeRaw<{ id: number; fact: string; slug: string | null; entity_slug: string | null }>(
      `SELECT id, fact, source_markdown_slug AS slug, entity_slug FROM facts WHERE source_id = $1
        AND gbrain_fact_fingerprint(fact) = $2 AND visibility = $3
        AND ($4 = '*' OR entity_slug = $4
          OR (${unbackedEntitySql('facts')} AND NOT ${ownedMemorySubjectSql('$4::text')})
          OR ((${holdingSlugSql('facts.source_markdown_slug')} OR ${ownedMemoryPageRowSql('facts')}) AND facts.source_markdown_slug = $4))
        AND NOT ${outcomeMarkerSql('facts')}`,
      [intent.source_id, scope.fact_hash, scope.visibility, scope.subject],
    )).filter(r => scope.ids?.includes(Number(r.id)) ?? !unsure.includes(Number(r.id)));
    const scopeIds: number[] = [];
    const scopeClaims = new Set<string>();
    for (const r of rows) {
      const id = Number(r.id);
      scopeIds.push(id);
      scopeClaims.add(r.fact);
      rowMap.set(id, { ...r, id });
    }
    const takes = await tx.executeRaw<{ id: number; claim: string; page_id: number }>(
      `SELECT DISTINCT k.id, k.claim, k.page_id FROM takes k JOIN pages p ON p.id = k.page_id
        WHERE p.source_id = $1 AND (
          k.id IN (SELECT consolidated_into FROM facts WHERE id = ANY($4::bigint[]) AND consolidated_into IS NOT NULL)
          OR (gbrain_fact_fingerprint(k.claim) = $2 AND ($3 = '*' OR p.slug = $3))
        )`,
      [intent.source_id, scope.ids && scope.subject === '*' ? null : scope.fact_hash, scope.subject, scopeIds],
    );
    for (const t of takes) {
      scopeClaims.add(t.claim);
      takeMap.set(Number(t.id), { ...t, id: Number(t.id), page_id: Number(t.page_id) });
    }
    byScope.push({ scope, factIds: scopeIds, claims: [...scopeClaims] });
  }
  const rows = [...rowMap.values()];
  const takes = [...takeMap.values()];
  const claims = [...new Set([...rows.map(r => r.fact), ...takes.map(t => t.claim)])];
  return { rows, takes, claims, byScope };
}

/**
 * #9469 & #12501: one journal pass per source for the whole replay run, not one per replayed purge. Before anything is
 * replayed, each page and fact purge to replay is matched to its restored rows and its claims are read; one sweep of
 * the source's request journal then finds every terminal and pending request carrying any of them. Uncapped: a restore
 * runs offline, so it has no budget.
 */
async function replayRun(tx: BrainEngine, intents: readonly PurgeMirrorIntent[], ledger: boolean): Promise<ReplayRun> {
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
  if (!present.has('persistence_requests')) return { present, reasons: false, census, rebuiltBySource, facts: new Map() };
  if (intents.length && present.has('persistence_brain')) await declarePersistenceProtocol(tx);
  const groups = new Map<string, Array<{ key: string; claims: string[] }>>();
  const walkable = present.has('derivation_inputs');
  for (const intent of intents) {
    if (intent.scope === 'page' && intent.slug) {
      const page = await replayedPage(tx, intent, ledger);
      if (!page) continue;
      const read = await readPurgeClaims(tx, intent.source_id, page.slug, page.id);
      const refInputs = walkable ? await readReferencedPageDerivationInputs(tx, intent.source_id, page.slug, page.id) : { inputs: [], truncated: false };
      const derivedClaims = walkable
        ? (await readDerivedPurgeClaims(tx, intent.source_id, [
            { table: 'pages', id: page.id },
            ...refInputs.inputs,
          ], new Set([page.slug]), { uncapped: true })).claims
        : [];
      const claims = [...new Set([...read.needles, ...derivedClaims])];
      groups.set(intent.source_id, [...groups.get(intent.source_id) ?? [], { key: intent.request, claims }]);
    } else if (intent.scope === 'fact') {
      const { claims } = await findFactReplayRows(tx, intent);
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
  return { present, reasons: reasonColumn?.present === true, census, rebuiltBySource, facts: new Map() };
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
 * The purge's facts under the names and visibilities they have in this backup, which may be from before a rename or a
 * visibility change. A row is the purged fact when the purge recorded its id and it has the same claim, or when it says the
 * same of the same person: one with a purged row here, or with the page the purge recorded. A row that only matches by name
 * is `unsure`: it may be someone else's, so it is hidden, not deleted. A line of a version that recorded neither id is
 * replayed by name, as that version purged it.
 */
async function inBackup(tx: BrainEngine, intent: PurgeMirrorIntent): Promise<PurgeMirrorIntent> {
  if (intent.scope !== 'fact') return intent;
  const raw = tx.executeRaw.bind(tx), src = intent.source_id, facts: PurgeMirrorFact[] = [], sure = new Set<number>(), matched: PurgeMirrorFact[] = [];
  const match = async (f: PurgeMirrorFact) => (await findFactReplayRows(tx, { ...intent, facts: [f] }, [])).rows;
  for (const f of intent.facts) {
    if (!intent.fact_ids && f.page_id === undefined) { facts.push(f); for (const r of await match(f)) sure.add(r.id); continue; }
    const own = await readPurgedRowsHere(raw, src, intent.fact_ids ?? [], f.fact_hash);
    for (const row of own) sure.add(row.id);
    for (const row of own) if (row.visibility !== f.visibility || row.subject === null) facts.push({ ...f, visibility: row.visibility, subject: row.subject ?? f.subject, ids: own.map(r => r.id), ...(row.shared ? { keep: true as const } : {}) });
    if (f.subject === '*') { facts.push(f); for (const r of await match(f)) sure.add(r.id); continue; }
    const page = f.page_id === undefined ? null : await readPageName(raw, src, f.page_id);
    const names = new Set([...own.filter(r => r.visibility === f.visibility).map(r => r.subject), page].filter((n): n is string => n !== null));
    for (const subject of names) {
      const rows = await match({ ...f, subject });
      facts.push({ ...f, subject });
      for (const row of rows) if (row.entity_slug === subject) sure.add(row.id);
      matched.push({ ...f, subject: '*', ids: rows.map(r => r.id) });
    }
    if (names.has(f.subject)) continue;
    // The name the fact had when it was purged: free here, or someone else's.
    const rows = await match(f);
    if (rows.some(r => !sure.has(r.id))) matched.push({ ...f, subject: '*', ids: names.size ? rows.filter(r => r.entity_slug !== f.subject).map(r => r.id) : rows.map(r => r.id) });
    else if (await readPageIdBySlug(raw, src, f.subject) === null) facts.push(f);
  }
  return { ...intent, facts, unsure: matched.map(f => ({ ...f, ids: [...new Set(f.ids!)].filter(id => !sure.has(id)) })).filter(f => f.ids.length) };
}

/** The purge's fact ids in this backup: its restored rows, and recorded ids no row has. An id another fact got since is not the purged one. */
async function replayedFactIds(tx: BrainEngine, intent: PurgeMirrorIntent, restored: readonly number[]): Promise<number[]> {
  const taken = new Set(await readTakenFactIds(tx.executeRaw.bind(tx), intent.fact_ids ?? []));
  return [...new Set([...restored, ...(intent.fact_ids ?? []).filter(id => !taken.has(id))])];
}

/**
 * A purge whose commit nobody recorded may have rolled back, so nothing is deleted for it. Its fact is forgotten instead
 * (withdrawn, with its linked timeline entries and takes hidden): recall and search do not show it until the user purges it.
 */
async function withholdUnproven(tx: BrainEngine, intent: PurgeMirrorIntent, run: ReplayRun): Promise<number[]> {
  const src = intent.source_id;
  const { rows, takes } = await findFactReplayRows(tx, intent, []);
  const ids = await replayedFactIds(tx, intent, rows.map(r => r.id));
  // The user keeps the fact by saving it in other words, under a new id: an entry that names the old one stays out either way.
  if (intent.fact_ids?.length && run.present.has('config')) await recordPurgedFacts(tx, src, ids.filter(id => intent.fact_ids!.includes(id)));
  const linked = run.present.has('timeline_entries') ? await listPurgeMirroredTimelineEntries(tx.executeRaw.bind(tx), src, ids) : [];
  if (!rows.length && !takes.length && !linked.length) return [];
  if (!run.present.has('fact_withdrawals')) throw replayIncomplete(intent);
  const raw = tx.executeRaw.bind(tx);
  if (run.present.has('persistence_brain')) await declarePersistenceProtocol(tx);
  await declareWriteSource(raw, src);
  await hideDerivedRows(tx, [...takes.map(t => ({ table: 'takes', id: String(t.id), depth: 0 })), ...linked.map(t => ({ table: 'timeline_entries', id: String(t.id), depth: 0 }))],
    { sourceId: src, requestId: intent.request, reason: 'restore replay' });
  const pages = new Set<string>();
  const last = await readLastPageVersionId(raw);
  for (const { id } of rows) for (const page of (await recordFactWithdrawal(tx, id, src, false, { publicationId: randomUUID(), semanticReview: false })).pages) pages.add(page.slug);
  // A withdrawal saves the page as it was, which would state the fact once more.
  await deletePageVersionsAfter(raw, src, [...pages], last);
  const entry = sourceRebuildEntry(run.rebuiltBySource, src);
  const held = await readLivePageStorage(raw, src, [...new Set([...pages, ...linked.map(t => t.slug)])]);
  // Only a page the withdrawal rewrote has chunks to rebuild; the others lose a timeline row, not text.
  const rewritten = held.filter(p => pages.has(p.slug) && p.chunked);
  for (const page of rewritten) (page.segmented ? entry.unsealed : entry.slugs).add(page.slug);
  if (run.present.has('page_projection_jobs')) await queueInlineProjectionJobs(tx, src, rewritten.filter(p => !p.segmented).map(p => p.id));
  await withTrustKeep(tx, ['pages'], () => refreshPurgedTimelinePageSearchVectors(raw, src, held.map(p => p.id)));
  await clearRebuildableCache(tx, 'query_cache');
  return rows.map(r => r.id);
}

/** Searches once for the text of every fact purge this run replayed, after the last one. */
async function replayedTextElsewhere(tx: BrainEngine, run: ReplayRun, folder: (path: string) => string): Promise<Pick<PurgeReplayResult, 'text_elsewhere' | 'places'>> {
  if (!run.facts.size) return {};
  const places: PurgePlace[] = [];
  for (const [sourceId, { requests, ids, claims }] of run.facts) {
    places.push(...(await searchPurgePlaces(tx, { sourceId, factIds: ids, claims: claims.flatMap(claimTexts), sweeps: requests, restore: { folder } })).places);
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

async function replayOne(tx: BrainEngine, intent: PurgeMirrorIntent, ledger: boolean, run: ReplayRun): Promise<ReplayOutcome> {
  const src = intent.source_id, actor = 'restore_replay', publicationId = randomUUID();
  await tx.executeRaw("SELECT set_config('gbrain.write_sources', $1, true)", [JSON.stringify([src])]);
  if (ledger) await bumpPurgeEpoch(tx, src);
  for (const f of intent.facts) if (!f.keep) {
    await tx.insertFactPurge({ sourceId: src, visibility: f.visibility, subject: f.subject, factHash: f.fact_hash, requestId: intent.request, actor, reason: 'restore replay' });
  }
  const takeHashes = [...new Set([...intent.takes, ...(intent.scope === 'fact' ? intent.facts.map(f => f.fact_hash) : [])])];
  const takeSubjects = intent.scope === 'page'
    ? [intent.slug ?? '*']
    : (() => {
        const subs = [...new Set(intent.facts.map(f => f.subject).filter(Boolean))];
        return subs.length ? subs : intent.unsure?.length ? [] : ['*'];
      })();
  for (const subject of takeSubjects) {
    for (const hash of takeHashes) {
      await tx.insertTakePurge({ sourceId: src, subject, claimHash: hash, requestId: intent.request });
    }
  }
  if (intent.content_hashes?.length) {
    await tx.replayPagePurges({ source_id: src, content_hashes: intent.content_hashes, slug: intent.slug, request: intent.request });
  }
  const fps = [...new Set([...intent.facts.filter(f => !f.partial).map(f => f.fact_hash), ...intent.takes])];
  let claims: string[] = [];
  const proseVersionIds: number[] = [];
  let pageReplayNeedles: string[] = [];
  let pageReplaySegmentClaims: string[] = [];
  let pageReplayDerivedFactIds: number[] = [];
  let pageReplayDerivedClaims: string[] = [];
  let pageReplayDerivedHashes: string[] = [];
  let restoredPage: { id: number; slug: string; source_path: string | null } | null = null;
  let lifetimes = intent.lifetimes;
  let inputs: DerivationRef[] = [];
  let inputsTruncated = false;
  let removeRows = async () => {}, factFound = false;
  if (intent.scope === 'page' && intent.slug) {
    const restored = await replayedPage(tx, intent, ledger);
    restoredPage = restored;
    if (restored) {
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
      const refInputs = run.present.has('derivation_inputs')
        ? await readReferencedPageDerivationInputs(tx, src, restored.slug, restored.id)
        : { inputs: [], truncated: false };
      inputsTruncated = refInputs.truncated;
      inputs = [{ table: 'pages', id: restored.id }, ...refInputs.inputs];
      // #9469: the live purge's sweep and row removal, shared, so the replay leaves no more of the page than the purge did.
      removeRows = async () => {
        const swept = await sweepPurgedPage(tx, { sourceId: src, slug: restored.slug, pageId: restored.id, requestId: intent.request, factIds, takeIds, needles: pageReplayNeedles, reasons,
          derivedFactIds: pageReplayDerivedFactIds,
          derivedTombstonedClaims: pageReplayDerivedClaims,
          derivedTombstonedHashes: pageReplayDerivedHashes,
          census: async () => run.census.get(intent.request) ?? { targets: [], complete: !pageReplayNeedles.length }, timelineCap: Number.MAX_SAFE_INTEGER, present: run.present });
        if (!swept.complete) throw replayIncomplete(intent);
        await deletePurgedPage(tx, { sourceId: src, slug: restored.slug, pageId: restored.id, claims: pageReplaySegmentClaims, origin: restored, present: run.present });
      };
    }
  } else {
    const { rows, takes, claims: factClaims, byScope } = await findFactReplayRows(tx, intent);
    claims = factClaims;
    factFound = rows.length > 0 || !intent.facts.length && takes.length > 0;
    const purgedIds = await replayedFactIds(tx, intent, rows.map(r => r.id));
    const linked = run.present.has('timeline_entries') ? await listPurgeMirroredTimelineEntries(tx.executeRaw.bind(tx), src, purgedIds) : [];
    const replayed = run.facts.get(src) ?? { requests: [], ids: [], claims: [] };
    run.facts.set(src, { requests: [...replayed.requests, intent.request], ids: [...replayed.ids, ...purgedIds], claims: [...replayed.claims, ...factClaims] });
    if (run.present.has('config')) await recordPurgedFacts(tx, src, purgedIds);
    inputs = [...rows.map(r => ({ table: 'facts', id: Number(r.id) })), ...takes.map(t => ({ table: 'takes', id: Number(t.id) })), ...linked.map(t => ({ table: 'timeline_entries', id: t.id }))];
    const factHashes = [...new Set(intent.facts.map(f => f.fact_hash).filter(Boolean))];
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
        const withdrawalClaims = byScope.flatMap(({ scope, claims: scopeClaims }) => scopeClaims.map(claim => ({
          visibility: scope.visibility,
          fact_hash: scope.fact_hash,
          subject: scope.subject,
          claim,
        })));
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
      // GST-2492: holding pages holding a fact for an entity with no page need a holding-page tombstone before rewritePageBodies/deletePurgedFacts.
      for (const { scope, factIds: scopeFactIds } of byScope) {
        if (scope.subject !== '*' && scopeFactIds.length) {
          await tx.insertHoldingPagePurges(src, scope.visibility, scope.fact_hash, intent.request, actor, 'restore replay', scopeFactIds);
        }
      }
      if (factIds.length) await tx.deletePurgedFacts(factIds, src);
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
  const derivedRows = walk.rows.filter(r => !purgedHere.has(`${r.table}:${r.id}`));
  const targets = ledger && derivedRows.length ? await derivedBeliefTargets(tx, src, derivedRows, { allSources: true }) : [];
  await hideDerivedRows(tx, derivedRows, { sourceId: src, requestId: intent.request, reason: 'restore replay' });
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
  const truncated = inputsTruncated || walk.truncated;
  // A page is found by its content or lifetime, whether or not it states a fact. A take with the same claim is not the fact.
  const outcome: ReplayOutcome = (restoredPage || factFound || replayFault === 'always_complete') && !intent.unsure?.length && walkable && !truncated ? 'complete' : 'partial';
  if (!ledger) return outcome;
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
  return outcome;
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
  const f = intent.facts[0]!;
  const [known] = await tx.executeRaw<{ subject_key: string; slug: string; page_lifetime: string | null }>(`SELECT subject_key, slug, page_lifetime::text AS page_lifetime
    FROM belief_events WHERE source_id = $1 AND subject_kind = 'fact' AND claim_fp = $2 ORDER BY id DESC LIMIT 1`, [intent.source_id, f.fact_hash]);
  return { ...base, lifetime: known?.page_lifetime ?? null, slug: known?.slug ?? f.subject, subjectKind: 'fact', claimFp: f.fact_hash, eventType: 'fact.purged',
    subjectKey: known?.subject_key ?? factKey(slugRef(intent.source_incarnation, f.subject), f.fact_hash, f.visibility) };
}

/** `text_elsewhere`: a replayed fact is deleted, but no search proves its text is gone from every other place; `places` is what one found. */
export interface PurgeReplayResult { state: PurgeReplayState; replays: ReplayRecord[]; ledger?: 'absent'; text_elsewhere?: 'incomplete'; places?: PurgePlace[];
  /** How the mirror was read, when it did not read as whole: `missing` says only that there is none. */
  record?: { state: 'missing' | 'incomplete'; damaged_lines?: number[]; damaged_requests?: string[]; lost_requests?: string[] } }

/** 0 when every known purge was applied again; else a person has to look, and running the same replay again changes nothing. */
export const purgeReplayExitCode = (result: PurgeReplayResult): 0 | typeof PURGE_UNPROVEN_EXIT_CODE => result.state === 'partial' || result.state === 'unverified' || result.state === 'incomplete' || result.record?.state === 'incomplete' ? PURGE_UNPROVEN_EXIT_CODE : 0;

/** What a replay leaves for the user, in plain words. */
export function purgeReplayNotes(result: PurgeReplayResult): string[] {
  const notes = result.replays.filter(r => r.scope === 'fact' && (r.outcome !== 'complete' || r.withheld?.length)).map(r => r.outcome !== 'unverified'
    ? r.withheld?.length ? `This backup holds the statement of purge ${r.request_id} as fact ${r.withheld.join(', ')}, which may be the purged fact or another one. Recall and search do not show it until you decide: to delete it, run gbrain forget ${r.withheld[0]} --purge --dry-run --source ${r.source_id} and then the command it prints; to keep it, save it in other words.`
      : `GBrain did not find the fact of purge ${r.request_id} in this backup, so it cannot say that the fact is gone. The same statement about that person or thing cannot be saved again. If you know its words, look with gbrain forget --purge --match "<the fact's text>" --source ${r.source_id}.`
    : `GBrain cannot tell whether purge ${r.request_id} finished before the original brain was lost, so it deleted nothing for it. ${r.withheld?.length
      ? `Recall and search do not show fact ${r.withheld.join(', ')} until you decide: to delete it, run gbrain forget ${r.withheld[0]} --purge --dry-run --source ${r.source_id} and then the command it prints; to keep it, save it in other words.` : 'It found no such fact in this backup.'}`);
  for (const { request_id, outcome, slug, source_id, absent } of result.replays) if (slug) {
    const at = `${slug}${source_id ? ` --source ${source_id}` : ''}`, unfinished = outcome === 'unverified';
    const why = `GBrain ${unfinished ? `cannot tell whether the purge of page ${slug} (${request_id}) finished before the original brain was lost` : absent ? `did not find page ${slug} of purge ${request_id} in this backup` : `deleted page ${slug} again (purge ${request_id}), but could not check everything derived from it`}`;
    notes.push(absent ? `${why}${unfinished ? ', and it found no such page in this backup' : ', so it cannot say that the page is gone'}. If gbrain get ${at} shows that page, purge it with gbrain delete ${at} --purge --force.`
      : unfinished ? `${why}, so the page may be readable in this brain. To finish it, run gbrain delete ${at} --purge --force.` : `${why}. Look with gbrain search for what the page said.`);
  }
  if (result.record?.state === 'incomplete') {
    const { damaged_lines: lines = [], damaged_requests: ids = [], lost_requests: lost = [] } = result.record;
    notes.unshift(`The record of purges (${PURGE_MIRROR_FILE}) is incomplete: ${[...(lines.length ? [`line ${lines.join(', ')} ${lines.length === 1 ? 'is' : 'are'} damaged${ids.length ? ` (purge ${ids.join(', ')})` : ''}`] : []), ...(lost.length ? [`purge ${lost.join(', ')} is not in it any more`] : [])].join(', and ') || 'purges it was given are not in it, or it is gone'}. GBrain applied every purge it could read. Another one made after the backup may be missing, so what it purged may be back in this brain. If you have a whole copy of that file, restore again with it; else purge that text again: gbrain forget --purge --match "<the fact's text>" finds a fact, and gbrain delete <slug> --purge --force purges a page (add --source <id> for a source that is not the default).`);
  }
  if (result.text_elsewhere) notes.push(`${result.replays.some(r => r.scope === 'fact' && r.outcome === 'complete') ? 'The facts of the replayed purges that GBrain found are deleted. This is not a full erasure: their' : 'The purged'} text elsewhere stays incomplete. ${describePlaces(result.places ?? []).message}`);
  return notes;
}

/**
 * Replays the purges newer than `archivedAt` for the restored database's sources (matching incarnation), in
 * recorded order, then appends `coverage.restored` naming the archive time and the outcome on every source with
 * coverage. `lines` null means no mirror could be read: `purge_replay: 'unavailable'`. An archive older than the
 * ledger (no `belief_events`) replays tombstones and row removal only and reports `ledger: 'absent'`. A purge whose
 * tombstones the restored database already holds (same request) is in the archive and is skipped. `allTimes` drops
 * the archive-time filter: the Postgres path reads a complete pre-restore database, where a purge that started
 * before the dump and committed after it has a `purged_at` below the archive time (review #10).
 */
export async function replayPurgesInRestore(tx: BrainEngine, input: {
  lines: PurgeMirrorLine[] | null;
  /** How `lines` were read, when they are a mirror's. */
  record?: PurgeRecord;
  archivedAt: string;
  restoreId: string;
  allTimes?: boolean;
  deferCoverageRestored?: boolean;
  /** Where a page folder's files are while the restore runs. */
  restoredFiles?: (path: string) => string;
  onRebuilt?: (rebuilt: Map<string, ReplayedPurgeSourceRebuild>) => void;
  onDeferredCoverage?: (deferred: DeferredCoverageRestored) => void;
}):
  Promise<PurgeReplayResult> {
  const [tables] = await tx.executeRaw<{ present: boolean; config: boolean }>("SELECT to_regclass('belief_events') IS NOT NULL AS present, to_regclass('config') IS NOT NULL AS config");
  const ledger = tables?.present === true, hasConfig = tables?.config === true;
  const sources = await tx.executeRaw<{ id: string; incarnation: string; archived: boolean }>('SELECT id, incarnation::text AS incarnation, archived FROM sources ORDER BY id');
  const replays: ReplayRecord[] = [];
  const read = input.record && await recordIsShort(tx, input.record);
  const record: PurgeReplayResult['record'] = read?.short ? { state: 'incomplete', ...(read.damaged.length ? { damaged_lines: read.damaged.map(d => d.line), damaged_requests: read.damaged.flatMap(d => d.request_id ?? []) } : {}), ...(read.lost.length ? { lost_requests: read.lost.flatMap(p => p.request_id ?? []) } : {}) }
    : input.record && input.record.state !== 'read' ? { state: 'missing' } : undefined;
  const lines = input.lines ?? (read?.short && !(read.older && input.record?.state === 'missing') ? [] : null);
  const worst = (states: ReadonlyArray<PurgeReplayState | null>) => states.reduce<PurgeReplayState>((a, b) => b && RANK[b] > RANK[a] ? b : a, read?.short ? 'incomplete' : 'none');
  let resumedState: PurgeReplayState | null = null;
  let text: Pick<PurgeReplayResult, 'text_elsewhere' | 'places'> = {};
  if (lines) {
    const committed = new Set(lines.filter(l => l.kind === 'committed').map(l => l.request));
    const seen = new Set<string>();
    const newer = lines.filter((l): l is PurgeMirrorIntent => l.kind === 'intent' && (input.allTimes || l.recorded_at > input.archivedAt)
      && sources.some(s => s.id === l.source_id && s.incarnation === l.source_incarnation));
    const pending: Array<{ intent: PurgeMirrorIntent; replay: boolean }> = [];
    for (const intent of newer) {
      if (seen.has(intent.request)) continue;
      seen.add(intent.request);
      const archived = await holdsPurge(tx.executeRaw.bind(tx), intent.request);
      const before = hasConfig ? await readReplayOutcome(tx, intent.request_id) : null;
      if (before?.startsWith('partial')) {
        replays.push({ request: intent.request, request_id: intent.request_id, scope: intent.scope, outcome: 'partial', source_id: intent.source_id, ...(intent.scope === 'page' && intent.slug ? { slug: intent.slug, ...(before.endsWith(' absent') ? { absent: true as const } : {}) } : {}) });
        continue;
      }
      if (archived) continue;
      if (replayFault === 'skip_replay') continue;
      pending.push({ intent: await inBackup(tx, intent), replay: committed.has(intent.request) || replayFault === 'replay_uncommitted' });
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
      const page = intent.scope === 'page' && intent.slug ? { slug: intent.slug, ...await replayedPage(tx, intent, ledger).then(p => p ? { slug: p.slug } : { absent: true as const }) } : null;
      // With only `unsure` rows there is nothing to delete.
      const outcome = !replay ? 'unverified' : intent.scope === 'fact' && !intent.facts.length && intent.unsure?.length ? 'partial' : await replayOne(tx, intent, ledger, run);
      const withheld = intent.scope !== 'fact' ? [] : !replay ? await withholdUnproven(tx, intent, run)
        : intent.unsure?.length ? await withholdUnproven(tx, { ...intent, facts: intent.unsure }, run) : [];
      if (replay && hasConfig) await tx.setConfig(`${REPLAYED_KEY}${intent.request_id}`, page && 'absent' in page ? `${outcome} absent` : outcome);
      replays.push({ request: intent.request, request_id: intent.request_id, scope: intent.scope, outcome, ...(withheld.length ? { withheld } : {}), ...(outcome !== 'complete' ? { source_id: intent.source_id, ...page } : null) });
    }
    text = await replayedTextElsewhere(tx, run, input.restoredFiles ?? (path => path));
    const state = worst([replayState(replays), resumedState]);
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
        return { state, replays, ...(ledger ? {} : { ledger: 'absent' as const }), ...(record ? { record } : {}), ...text };
      }
    }
  }
  const state = lines ? worst([replayState(replays), resumedState]) : 'unavailable';
  if (!ledger) return { state, replays, ledger: 'absent', ...(record ? { record } : {}), ...text };
  await appendCoverageRestoredEvents(tx, sources, {
    restoreId: input.restoreId,
    archivedAt: input.archivedAt,
    state,
    replays,
    lines,
  });
  return { state, replays, ...(record ? { record } : {}), ...text };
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
  const facts = await preRestore.executeRaw<{ request: string; source_id: string; visibility: string; subject: string; fact_hash: string; at: string; has_surviving: boolean; page_id: number | null; fact_ids: number[] | null; request_id: string | null }>(`SELECT
      fp.request_id::text AS request, fp.source_id, fp.visibility, fp.subject, fp.fact_hash, fp.purged_at::text AS at,
      (SELECT p.id FROM pages p WHERE p.source_id = fp.source_id AND p.slug = fp.subject) AS page_id,
      (SELECT r.outcome->'purge'->'fact_ids' FROM persistence_requests r WHERE r.id = fp.request_id) AS fact_ids,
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
  const takes = await preRestore.executeRaw<{ request: string; source_id: string; claim_hash: string; at: string }>(`SELECT request_id::text AS request, source_id, claim_hash,
      purged_at::text AS at FROM take_purges WHERE request_id IS NOT NULL`);
  const pages = await preRestore.executeRaw<{ request: string; source_id: string; slug: string; content_hash: string; at: string; request_id: string | null }>(`SELECT pp.request_id::text AS request,
      pp.source_id, pp.slug, pp.content_hash, pp.purged_at::text AS at, r.request_id::text AS request_id FROM page_purges pp LEFT JOIN persistence_requests r ON r.id = pp.request_id WHERE pp.request_id IS NOT NULL`);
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
  for (const p of pages) { const i = intentFor(p.request, p.source_id, p.at); i.scope = 'page'; i.slug = p.slug; i.request_id = p.request_id ?? i.request_id; i.content_hashes = [...(i.content_hashes ?? []), p.content_hash]; }
  for (const f of facts) { const i = intentFor(f.request, f.source_id, f.at); if (f.fact_ids) i.fact_ids = f.fact_ids; if (f.request_id && i.scope === 'fact') i.request_id = f.request_id; i.facts.push({ fact_hash: f.fact_hash, visibility: f.visibility, subject: f.subject, ...(f.page_id === null ? {} : { page_id: Number(f.page_id) }), ...(i.scope === 'page' && f.has_surviving ? { partial: true as const } : {}) }); }
  for (const t of takes) intentFor(t.request, t.source_id, t.at).takes.push(t.claim_hash);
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

export async function replayPurges(restored: BrainEngine, input: { lines: PurgeMirrorLine[] | null; record?: PurgeRecord; archivedAt: string; apply: boolean }): Promise<PurgeReplayResult> {
  const preview = new Error('replay preview rolled back');
  const restoreId = randomUUID();
  const archivedAt = new Date(input.archivedAt).toISOString();
  let result: PurgeReplayResult | undefined;
  let rebuilt: Map<string, ReplayedPurgeSourceRebuild> | undefined;
  let deferredCoverage: DeferredCoverageRestored | undefined;
  try {
    await restored.transaction(async tx => {
      result = await replayPurgesInRestore(tx, {
        lines: input.lines,
        ...(input.record ? { record: input.record } : {}),
        archivedAt,
        restoreId,
        allTimes: true,
        deferCoverageRestored: input.apply,
        onRebuilt: map => { rebuilt = map; },
        onDeferredCoverage: deferred => { deferredCoverage = deferred; },
      });
      if (!input.apply) throw preview;
    });
  } catch (error) { if (error !== preview) throw error; }
  if (input.apply && (rebuilt?.size || deferredCoverage)) {
    await finalizeReplayedPurgeRestore(restored, rebuilt ?? new Map(), deferredCoverage);
  }
  return result!;
}

/** `replayPurges` from a pre-restore database, applied. */
export async function replayPurgesFromDatabase(restored: BrainEngine, preRestore: Pick<BrainEngine, 'executeRaw'>, archivedAt: string): Promise<PurgeReplayResult> {
  return replayPurges(restored, { lines: await purgeLinesFromDatabase(preRestore), archivedAt, apply: true });
}
