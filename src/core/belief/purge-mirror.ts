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
 * redaction only) or `unverified` (an intent line with no committed line, not
 * replayed). `coverage.restored` carries the outcome, or `purge_replay:
 * 'unavailable'` when no mirror could be read.
 */
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { configDir } from '../config.ts';
import { opError } from '../ops/contract.ts';
import { COVERAGE_KEY, factKey, pageKey, slugRef } from './keys.ts';
import { appendBeliefEvents, type BeliefEventDraft } from './append.ts';
import { appendDerivedHidden, bumpPurgeEpoch, derivedBeliefTargets, pageLifetimesOf, pagePurgeClaims, redactCarryingFields, redactPurgedKeys, registerLiveCarriers, registerVersionCarriers } from './purge.ts';
import { bumpWithdrawalVersion } from '../context/withdrawal-version.ts';
import { derivedRowsFrom, hideDerivedRows, type DerivationRef } from '../facts/derivation-inputs.ts';
import { readDerivedPurgeClaims, readReferencedPageDerivationInputs, scrubDerivedPageFacts } from '../facts/derived-page-purge.ts';
import { REDERIVE_READABLE_SQL } from '../eligibility/sql.ts';
import { holdingSlugSql } from '../facts-fence.ts';
import { outcomeMarkerSql } from '../facts/audit-sources.ts';
import { pageChangeReasons, redactGitEffectReasons } from '../facts/purge-reasons.ts';
import { reasonNeedle } from '../facts/purge-verify.ts';
import { discoverWithdrawalTargets, withdrawalDiscoveryFailure } from '../facts/withdrawal-discovery.ts';
import { claimKey, ClaimSet, FACT_LEDGER_MARKS_SQL, readClaimKey } from '../facts/claim-marks.ts';
import { ledgerMarksSql, ownedMemoryPageRowSql, ownedMemorySubjectSql, unbackedEntitySql } from '../facts/withdrawal-schema.ts';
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

/** `marks`: the signs of the purged claim; a line without them (written before v361) covers every spelling. */
export interface PurgeMirrorFact { fact_hash: string; marks?: string; visibility: string; subject: string; partial?: true }
export interface PurgeMirrorIntent {
  kind: 'intent'; request: string; request_id: string; source_id: string; source_incarnation: string; scope: 'fact' | 'page';
  recorded_at: string; purge_epoch: number; slug?: string; content_hashes?: string[]; facts: PurgeMirrorFact[];
  /** Purged take claims: the fingerprints, which every version reads, and with `take_keys` the same claims with their signs (`claimKey`). */
  takes: string[]; take_keys?: string[]; lifetimes: string[];
}
export type PurgeMirrorLine = PurgeMirrorIntent | { kind: 'committed'; request: string; recorded_at: string };

export const purgeMirrorPath = (home = configDir()) => join(home, PURGE_MIRROR_FILE);

function writeMirrorLine(line: Record<string, unknown>, home: string): void {
  const path = purgeMirrorPath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, 'a', 0o600);
  try {
    writeSync(fd, `${JSON.stringify({ ...line, recorded_at: new Date().toISOString() })}\n`);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  chmodSync(path, 0o600);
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
  try { writeMirrorLine({ kind: 'intent', ...line }, home); for (const fn of purgeListeners) { try { fn(); } catch { /* a listener never fails a purge */ } } }
  catch (error) {
    throw opError('purge_mirror_unwritable', 'This purge could not record itself in the purge mirror, so nothing was purged.',
      `${purgeMirrorPath(home)} could not be written (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}). Make it a writable file owned by the brain's user (mode 0600), then run the purge again with a new request_id.`);
  }
}

/** Appends the `committed` line after the purge committed (the coordinator's after-commit step for a page purge). Best effort: a missing line reads as `unverified` at restore. */
export function appendPurgeCommitted(request: string, home = configDir()): boolean {
  try { writeMirrorLine({ kind: 'committed', request }, home); return true; } catch { return false; }
}

/**
 * Reads a mirror. Null when it cannot be read: the file is unreadable or
 * corrupt, or neither it nor the brain home it lives in exists. A brain home
 * without the file never purged, so it reads as empty.
 */
export function readPurgeMirror(path: string): PurgeMirrorLine[] | null {
  if (!existsSync(path)) return existsSync(join(dirname(path), 'config.json')) ? [] : null;
  try {
    return readFileSync(path, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l) as PurgeMirrorLine);
  } catch { return null; }
}

export type ReplayOutcome = 'complete' | 'partial' | 'unverified';
export interface ReplayRecord { request: string; request_id: string; scope: string; outcome: ReplayOutcome }
export type PurgeReplayState = 'none' | 'complete' | 'partial' | 'unverified' | 'unavailable';

const RANK: Record<PurgeReplayState, number> = { none: 0, complete: 1, partial: 2, unverified: 3, unavailable: 4 };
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
async function findFactReplayRows(tx: BrainEngine, intent: PurgeMirrorIntent): Promise<{
  rows: Array<{ id: number; fact: string; slug: string | null; entity_slug: string | null }>;
  takes: Array<{ id: number; claim: string; page_id: number }>;
  claims: string[];
  byScope: Array<{ scope: PurgeMirrorFact; factIds: number[]; claims: string[] }>;
}> {
  const scopes = intent.facts.length ? intent.facts : [{ fact_hash: '', visibility: 'world', subject: '*' }];
  const rowMap = new Map<number, { id: number; fact: string; slug: string | null; entity_slug: string | null }>();
  const takeMap = new Map<number, { id: number; claim: string; page_id: number }>();
  const byScope: Array<{ scope: PurgeMirrorFact; factIds: number[]; claims: string[] }> = [];
  for (const scope of scopes) {
    const rows = await tx.executeRaw<{ id: number; fact: string; slug: string | null; entity_slug: string | null }>(
      `SELECT id, fact, source_markdown_slug AS slug, entity_slug FROM facts WHERE source_id = $1
        AND gbrain_fact_fingerprint(fact) = $2 AND ($5 = '*' OR gbrain_fact_marks_cover($5, gbrain_fact_marks(fact))) AND visibility = $3
        AND ($4 = '*' OR entity_slug = $4
          OR (${unbackedEntitySql('facts')} AND NOT ${ownedMemorySubjectSql('$4::text')})
          OR ((${holdingSlugSql('facts.source_markdown_slug')} OR ${ownedMemoryPageRowSql('facts')}) AND facts.source_markdown_slug = $4))
        AND NOT ${outcomeMarkerSql('facts')}`,
      [intent.source_id, scope.fact_hash, scope.visibility, scope.subject, scope.marks ?? '*'],
    );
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
          OR (gbrain_fact_fingerprint(k.claim) = $2 AND ($5 = '*' OR gbrain_fact_marks_cover($5, gbrain_fact_marks(k.claim))) AND ($3 = '*' OR p.slug = $3))
        )`,
      [intent.source_id, scope.fact_hash, scope.subject, scopeIds, scope.marks ?? '*'],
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
  ];
  const present = new Set((await tx.executeRaw<{ name: string }>('SELECT t AS name FROM unnest($1::text[]) AS t WHERE to_regclass(t) IS NOT NULL', [checkedTables])).map(r => r.name));
  const [reasonColumn] = await tx.executeRaw<{ present: boolean }>(`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'page_versions' AND column_name = 'change_reason') AS present`);
  const census = new Map<string, { targets: IntentRedactionTarget[]; pendingTargets: IntentRedactionTarget[]; sweptNeedles: Set<string>; complete: boolean }>();
  const rebuiltBySource = new Map<string, ReplayedPurgeSourceRebuild>();
  if (!present.has('persistence_requests')) return { present, reasons: false, census, rebuiltBySource };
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
  return { present, reasons: reasonColumn?.present === true, census, rebuiltBySource };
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

async function replayOne(tx: BrainEngine, intent: PurgeMirrorIntent, ledger: boolean, run: ReplayRun): Promise<ReplayOutcome> {
  const src = intent.source_id, actor = 'restore_replay', publicationId = randomUUID();
  await tx.executeRaw("SELECT set_config('gbrain.write_sources', $1, true)", [JSON.stringify([src])]);
  if (ledger) await bumpPurgeEpoch(tx, src);
  for (const f of intent.facts) {
    await tx.insertFactPurge({ sourceId: src, visibility: f.visibility, subject: f.subject, factHash: f.fact_hash, marks: f.marks, requestId: intent.request, actor, reason: 'restore replay' });
  }
  const takeKeys = [...new Set([...intent.take_keys ?? intent.takes, ...(intent.scope === 'fact' ? intent.facts.map(claimKey) : [])])];
  const takeSubjects = intent.scope === 'page'
    ? [intent.slug ?? '*']
    : (() => {
        const subs = [...new Set(intent.facts.map(f => f.subject).filter(Boolean))];
        return subs.length ? subs : ['*'];
      })();
  for (const subject of takeSubjects) {
    for (const key of takeKeys) {
      await tx.insertTakePurge({ sourceId: src, subject, claimHash: readClaimKey(key).fact_hash, marks: readClaimKey(key).marks, requestId: intent.request });
    }
  }
  if (intent.content_hashes?.length) {
    await tx.replayPagePurges({ source_id: src, content_hashes: intent.content_hashes, slug: intent.slug, request: intent.request });
  }
  const fps = [...new Set([...intent.facts.filter(f => !f.partial).map(claimKey), ...intent.take_keys ?? intent.takes])];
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
  let removeRows = async () => {};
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
    inputs = [...rows.map(r => ({ table: 'facts', id: Number(r.id) })), ...takes.map(t => ({ table: 'takes', id: Number(t.id) }))];
    const purged = [...new Map(intent.facts.filter(f => f.fact_hash).map(f => [claimKey(f), f])).values()];
    if (claims.length || purged.length) removeRows = async () => {
      const factIds = rows.map(r => Number(r.id));
      const takeIds = takes.map(t => Number(t.id));
      const factIdStrings = factIds.map(String);
      const takeIdStrings = takeIds.map(String);
      const holdIds: string[] = [];
      if (purged.length && run.present.has('write_gate_holds')) {
        for (const f of purged) holdIds.push(...await tx.deletePurgeWriteGateHolds(src, f.fact_hash, f.marks));
      }
      if ((factIds.length || takeIds.length || holdIds.length) && run.present.has('write_gate_receipts')) {
        await tx.deletePurgeWriteGateReceipts(factIdStrings, takeIdStrings, holdIds);
      }
      if (purged.length && run.present.has('take_proposals')) {
        for (const f of purged) await tx.deletePurgeTakeProposals(src, f.fact_hash, f.marks);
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
          marks: scope.marks,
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
          await tx.insertHoldingPagePurges(src, scope.visibility, scope.fact_hash, intent.request, actor, 'restore replay', scopeFactIds, scope.marks);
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
      const surviving = new ClaimSet();
      for (const key of scrub.survivingFactHashes) surviving.add('', readClaimKey(key));
      for (let i = fps.length - 1; i >= 0; i--) if (surviving.has('', readClaimKey(fps[i]!))) fps.splice(i, 1);
    }
    for (const hash of scrub.tombstonedHashes) if (!fps.includes(hash)) fps.push(hash);
  }
  if (derivedRows.length) await clearRebuildableCache(tx, 'query_cache');
  await removeRows();
  const truncated = inputsTruncated || walk.truncated;
  const outcome: ReplayOutcome = (claims.length || replayFault === 'always_complete') && walkable && !truncated ? 'complete' : 'partial';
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

export interface PurgeReplayResult { state: PurgeReplayState; replays: ReplayRecord[]; ledger?: 'absent' }

/** A restore runs no migration, and an archive from before v361 has ledgers that cannot say which sign a purge named. The migration still runs on the next start. */
async function addLedgerMarks(tx: BrainEngine): Promise<void> {
  const [older] = await tx.executeRaw(`SELECT 1 FROM unnest(ARRAY['fact_purges', 'take_purges']) t WHERE to_regclass(t) IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = to_regclass(t) AND a.attname = 'marks' AND NOT a.attisdropped)`);
  if (older) await tx.runMigration(361, FACT_LEDGER_MARKS_SQL);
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
  archivedAt: string;
  restoreId: string;
  allTimes?: boolean;
  deferCoverageRestored?: boolean;
  onRebuilt?: (rebuilt: Map<string, ReplayedPurgeSourceRebuild>) => void;
  onDeferredCoverage?: (deferred: DeferredCoverageRestored) => void;
}):
  Promise<PurgeReplayResult> {
  const ledger = (await tx.executeRaw<{ present: boolean }>("SELECT to_regclass('belief_events') IS NOT NULL AS present"))[0]?.present === true;
  const sources = await tx.executeRaw<{ id: string; incarnation: string; archived: boolean }>('SELECT id, incarnation::text AS incarnation, archived FROM sources ORDER BY id');
  const replays: ReplayRecord[] = [];
  let resumedState: PurgeReplayState | null = null;
  if (input.lines) {
    const committed = new Set(input.lines.filter(l => l.kind === 'committed').map(l => l.request));
    const seen = new Set<string>();
    const newer = input.lines.filter((l): l is PurgeMirrorIntent => l.kind === 'intent' && (input.allTimes || l.recorded_at > input.archivedAt)
      && sources.some(s => s.id === l.source_id && s.incarnation === l.source_incarnation));
    const pending: Array<{ intent: PurgeMirrorIntent; replay: boolean }> = [];
    for (const intent of newer) {
      if (seen.has(intent.request)) continue;
      seen.add(intent.request);
      const [archived] = await tx.executeRaw<{ present: boolean }>(`SELECT (EXISTS (SELECT 1 FROM fact_purges WHERE request_id = $1::uuid)
        OR EXISTS (SELECT 1 FROM take_purges WHERE request_id = $1::uuid) OR EXISTS (SELECT 1 FROM page_purges WHERE request_id = $1::uuid)) AS present`, [intent.request]);
      if (archived?.present === true) continue;
      if (replayFault === 'skip_replay') continue;
      pending.push({ intent, replay: committed.has(intent.request) || replayFault === 'replay_uncommitted' });
    }
    if (pending.some(p => p.replay)) await addLedgerMarks(tx);
    const run = await replayRun(tx, pending.filter(p => p.replay).map(p => p.intent), ledger);
    const hasConfig = run.present.has('config');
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
      const outcome = replay ? await replayOne(tx, intent, ledger, run) : 'unverified';
      replays.push({ request: intent.request, request_id: intent.request_id, scope: intent.scope, outcome });
    }
    const baseState: PurgeReplayState = replayState(replays);
    const state: PurgeReplayState = resumedState
      ? (RANK[resumedState] > RANK[baseState] ? resumedState : baseState)
      : baseState;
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
          const srcNew = replays.filter(r => newerFor(input.lines, r.request, source.id));
          const mergedReplays = mergeReplayRecords(prior?.replays ?? [], srcNew);
          const newSrcState = srcNew.length ? replayState(srcNew) : 'none';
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
            const srcReplays = replays.filter(r => newerFor(input.lines, r.request, source.id));
            if (priorMarkers.size > 0 && !srcReplays.length) continue;
            await appendCoverageRestoredEvents(tx, [source], {
              restoreId: input.restoreId,
              archivedAt: input.archivedAt,
              state: replayState(srcReplays),
              replays: srcReplays,
              lines: input.lines,
            });
          }
        }
        input.onDeferredCoverage?.({
          sources: deferredSources,
          restoreId: input.restoreId,
          archivedAt: input.archivedAt,
          state,
          replays,
          lines: input.lines,
          ledger,
          hasConfig,
          perSource,
        });
        return ledger ? { state, replays } : { state, replays, ledger: 'absent' };
      }
    }
  }
  const baseState: PurgeReplayState = input.lines ? replayState(replays) : 'unavailable';
  const state: PurgeReplayState = input.lines && resumedState
    ? (RANK[resumedState] > RANK[baseState] ? resumedState : baseState)
    : baseState;
  if (!ledger) return { state, replays, ledger: 'absent' };
  await appendCoverageRestoredEvents(tx, sources, {
    restoreId: input.restoreId,
    archivedAt: input.archivedAt,
    state,
    replays,
    lines: input.lines,
  });
  return { state, replays };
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
  const marked = new Set((await preRestore.executeRaw<{ name: string }>(`SELECT c.relname AS name FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
    WHERE a.attrelid IN (to_regclass('fact_purges'), to_regclass('take_purges')) AND a.attname = 'marks' AND NOT a.attisdropped`)).map(r => r.name));
  const marks = (alias: string, table: string) => marked.has(table) ? `${alias}.marks` : "'*'";
  const facts = await preRestore.executeRaw<{ request: string; source_id: string; visibility: string; subject: string; fact_hash: string; marks: string; at: string; has_surviving: boolean }>(`SELECT
      fp.request_id::text AS request, fp.source_id, fp.visibility, fp.subject, fp.fact_hash, ${marks('fp', 'fact_purges')} AS marks, fp.purged_at::text AS at,
      (${REDERIVE_READABLE_SQL} AND EXISTS (
        SELECT 1 FROM facts f
        LEFT JOIN pages op
          ON f.source_markdown_slug IS NOT NULL
         AND op.source_id = f.source_id
         AND op.slug = f.source_markdown_slug
         WHERE f.source_id = fp.source_id
           AND gbrain_fact_fingerprint(f.fact) = fp.fact_hash${marked.has('fact_purges') ? ` AND ${ledgerMarksSql('fp', 'f.fact')}` : ''}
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
  const takes = await preRestore.executeRaw<{ request: string; source_id: string; claim_hash: string; marks: string; at: string }>(`SELECT request_id::text AS request, source_id, claim_hash, ${marks('take_purges', 'take_purges')} AS marks,
      purged_at::text AS at FROM take_purges WHERE request_id IS NOT NULL`);
  const pages = await preRestore.executeRaw<{ request: string; source_id: string; slug: string; content_hash: string; at: string }>(`SELECT request_id::text AS request,
      source_id, slug, content_hash, purged_at::text AS at FROM page_purges WHERE request_id IS NOT NULL`);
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
  for (const p of pages) { const i = intentFor(p.request, p.source_id, p.at); i.scope = 'page'; i.slug = p.slug; i.content_hashes = [...(i.content_hashes ?? []), p.content_hash]; }
  for (const f of facts) { const i = intentFor(f.request, f.source_id, f.at); i.facts.push({ fact_hash: f.fact_hash, ...(f.marks === '*' ? {} : { marks: f.marks }), visibility: f.visibility, subject: f.subject, ...(i.scope === 'page' && f.has_surviving ? { partial: true as const } : {}) }); }
  for (const t of takes) { const i = intentFor(t.request, t.source_id, t.at); i.takes.push(t.claim_hash); (i.take_keys ??= []).push(claimKey({ fact_hash: t.claim_hash, marks: t.marks })); }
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

export async function replayPurges(restored: BrainEngine, input: { lines: PurgeMirrorLine[] | null; archivedAt: string; apply: boolean }): Promise<PurgeReplayResult> {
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
