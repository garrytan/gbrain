/**
 * Page purge (`gbrain delete <slug> --purge`, #5575 CEO-4/CEO-8): the same
 * live-store sweep as a fact purge, applied to one page inside the
 * coordinated delete transaction, plus a text-free page tombstone.
 *
 * Swept in the transaction: facts filed on the page (each tombstoned in
 * fact_purges), the page's takes (tombstoned in take_purges), take proposals,
 * open loops and core-edit notices keyed to the page, stored intents of
 * finished requests for the slug, and its `files` rows; takes, timeline
 * entries, chunks, versions, links and raw data go by foreign-key cascade
 * with the page row. Stored blobs are deleted after commit (`finishPagePurge`);
 * a blob that cannot be deleted is listed by storage path.
 *
 * `page_purges` keeps (source_id, content_hash, slug): the pages guard raises
 * typed `purged_content` when a page with that content hash is written again
 * under any slug, until `gbrain pages unpurge <slug>` clears it.
 *
 * #6511: the search for historical requests carrying the page's claims is an
 * O(journal) substring scan that no index serves, so it runs at preparation
 * (`preparePagePurge`, under the preparation budget) and the publication
 * transaction only reconciles the tail past the scanned ceiling and the rows
 * that were pending at scan time (`recheckRequestsCarrying`). A statement
 * timeout inside one of the remaining in-transaction lookups is deterministic
 * on a large journal, not contention: it ends the request `failed` with the
 * typed `purge_lookup_timeout` (the queue behind it moves) instead of being
 * released as `database_contention` and retried without bound.
 *
 * #6884: that sweep read and lowered the whole journal once per purged page,
 * so a batch of purges cost N full sweeps. A preparation now sweeps once for
 * its own claims and those of the next queued purges of the source
 * (`sweepForPurge`), and each of those finds its census cached here and
 * scans only the tail past that sweep's ceiling (the source's watermark).
 */

import { join } from 'node:path';
import { redactKeptClaims, redactSetAside } from './kept-claims.ts';
import { dropSetAsideOfErased, SET_ASIDE } from '../set-aside.ts';
import { dropRowsPagesLost } from '../table-rules.ts';
import { blobsNoCopyNeeds, closeKeptDerived, dropKeptPages, keepPages } from './kept-pages.ts';
import { passOn, recordDroppedFiles, settleDroppedFiles, sortDroppedFiles, type DroppedFile, type SortedFiles } from './stored-files.ts';
import { noteErased } from './kept-orders.ts';
import { KEPT_CONTACT_PAGES, keptMarkSql, keptPageSql } from '../connectors/owner-labels.ts';
import { purgedItemMarks, readAllAgain } from '../connectors/purged-item.ts';
import { isConnectorSourceKind } from './connector-kinds.ts';
import { readManagedMode } from './managed-mode.ts';
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { isEmbeddedEngine } from '../embedded-engine.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { WriteRequest } from './model.ts';
import { enterClaimStep, type ClaimPhaseClock } from './claim-phase.ts';
import { PERSISTENCE_REQUEST_SLUG_INTENT_INDEX } from './schema.ts';
import { sourcePageFolder } from '../page-folder.ts';
import { recordedPathFromFileUri, scannerSlugRootMode, scannerSourcePath } from '../write-through.ts';
import { readRequestIndexStates, REQUEST_INDEXES_REPAIR_COMMAND, type RequestIndexState } from './checkpoint-validation.ts';
import { faultPoint } from './fault-points.ts';
import { writeOriginDeletedMarker } from './sync-markers.ts';
import { withTrustKeep } from './context.ts';
import { clearRebuildableCache } from './rebuildable-cache.ts';
import { lockedPhantomTombstoneHasResidue, PHANTOM_RESIDUE_HELD_CODE, preservePhantomTombstoneMarkersForCanonicalSlugs, repointLegacyPhantomDerivationInputs } from '../engine-sql/phantom-residue.ts';
import { carryingNeedles, findRequestsCarrying, findRequestsForSlugs, JOURNAL_SWEEP_MATCH_CAP, recheckRequestsCarrying, redactRequestIntents, sweepRequestsCarrying, sweepRequestsForGroups,
  type IntentRedactionTarget, type JournalRecheck, type JournalSweep } from './intent-redaction.ts';
import { keepFactReadersWithoutPages } from '../facts/gone-page-readers.ts';
import { dropPurgedFenceRows } from '../facts/purge-overlay.ts';
import { CONVERSATION_FACTS_SOURCE_PREFIX, isOutcomeMarker, outcomeMarkerSql } from '../facts/audit-sources.ts';
import { ownerHeldSql } from '../trust/tier.ts';
import { derivedRowsFrom, hideDerivedRows } from '../facts/derivation-inputs.ts';
import { handOverRestatedFacts } from '../engine-sql/restated-facts.ts';
import { formatHeldDerivedPagesNotice, packCompactHeldDerivedPages, readHeldDerivedPages, unpackCompactHeldDerivedPages, type CompactHeldDerivedPagesNotice, type HeldDerivedPagesNotice } from '../engine-sql/derived-purge-filter.ts';
import { assertDerivedPurgeEffectsFit, assertDerivedPurgeGitConsumers, DERIVED_PURGE_NEEDLE_CAP, listDerivedFactTargetSlugs, mirrorScrubbedDerivedPagesToDisk, queueDerivedPurgeEffects, readDerivedPurgeClaims, readReferencedPageDerivationInputs, rebuildScrubbedDerivedPages, scrubDerivedPageFacts, scrubDerivedPurgeSecondaryStores, type DerivedPageScrubResult } from '../facts/derived-page-purge.ts';
import { sourceMirrorReadOnly } from './mirror-read-only.ts';
import { continueDerivationPurges } from '../page-body/segment-derive.ts';
import { appendPurgeCommitted, appendPurgeTakenBack, purgeMirrorPath, purgesToTakeBack } from '../belief/purge-mirror.ts';
import { markBeliefCommits } from '../belief/append.ts';
import { ownPageFactsSql, PAGE_EXTRACTION_SOURCE_LIST } from '../facts/gone-page-facts.ts';
import { describeKeptFacts, keepOwnedFacts, keptFactRecords } from '../facts/owned-facts.ts';
import { contentHash } from '../utils.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { rewrittenContentHash } from '../page-body/segment-rewrite.ts';
import { stagingNeedsTextSql } from '../page-body/schema.ts';
import { CLAIM_FORMS_BATCH, claimTextForms } from '../fence-shared.ts';
import type { PagePurgeContext, StoreReport } from '../facts/purge-verify.ts';
import { pageChangeReasons, requestsRecordingReasons, stripPageGitNotes } from '../facts/purge-reasons.ts';
import { assertHeldPageKeys } from '../page-state/guards.ts';
import { clearOwedPurges, recordOwedPurge } from './derived-origin-hold.ts';
import { noteBelief } from '../belief/ledger.ts';
import { appendPurgeIntent, type PurgeMirrorFact, type PurgeMirrorIntent } from '../belief/purge-mirror.ts';
import { listFilesInUse, listRecordedPurges, readCreatedTimes } from '../engine-sql/facts-purge.ts';
import { scrubPurgedSlugs } from '../feedback/store.ts';
import { scrubPurgedNameStores } from './purge-name-stores.ts';
import { claimContextFacts, closeDoubtfulFacts } from './context-facts.ts';
import { scrubPurgedSlugStores } from './purge-slug-stores.ts';
import { discardAnswersOfPages } from '../ai/batch/ledger.ts';
import { scrubCapturedPages } from './capture-scrub.ts';
import { dropPurgedCandidates, holdOwnedByDeletedPageSql, noteKeptHoldsCte } from '../write-gate-binding.ts';
import { appendDerivedHidden, bumpPurgeEpoch, derivedBeliefTargets, derivedStreamRows, pageLifetimesOf, pagePurgeClaims, redactCarryingFields, redactPurgedKeys, registerLiveCarriers,
  sourceHasBeliefEvents, type LedgerPurgeReport } from '../belief/purge.ts';

/** #9743: the most unreferenced segment text one claim-sweep statement lowers and scans (one text is at most 1 MiB). */
const CLAIM_SWEEP_CHUNK_BYTES = 4 * 1024 * 1024;
/** #12022: extra terminal reservation for `delete_page --purge` so up to 50 derived targets' v2 effects fit comfortably. */
export const DELETE_PAGE_PURGE_RECEIPT_RESERVE = 128 * 1024;

export const PURGE_RESIDUALS = 'Removed from live stores: the page row with its chunks, versions, takes, timeline, links and raw data, the facts filed on it (tombstoned), '
  + 'its take proposals, open loops and core notices, the retrieval feedback and captured eval results naming the slug, the volunteer log rows and mention-gazetteer names for it, stored write intents for the slug and its attached file records, and the sealed secret store originals only this page referenced. Still out of reach: the brain repository\'s '
  + 'git history and every other clone or remote, Markdown exports and compiled context files, backups, provider copies (embeddings, decisions), and deleted rows '
  + 'in database pages and the write-ahead log until vacuum. Rotate any exposed credential.';

function hostOnly(command: string) {
  return opError('trusted_local_only', 'Page purge tombstones are managed only from the trusted local CLI on the brain host.',
    `Ask the user to run \`${command}\` on the brain host.`, { legacy_error: 'permission_denied' });
}

/**
 * What the post-commit receipt needs and the journal must never hold: the purged page's claims (verification
 * needles) and row ids, keyed by `<source_id>:<request_id>`, in this process only. A receipt built where the
 * map has no entry reports the prose probe as unverified.
 */
const purgeContext = new Map<string, PagePurgeContext>();
const PURGE_CONTEXT_LIMIT = 64;
const purgeReceipts = new Map<string, { receipt: Record<string, unknown>; purge: Record<string, unknown> }>();

/** #8859: the page's facts, $1 its source and $2 its slug: those filed on it and those extracted from it and filed on none. */
const PAGE_FACTS = ownPageFactsSql('facts', '$2');

/** #13276: a person saved or confirmed the same claim themselves, so it stays theirs: no tombstone, and nothing that carries it is redacted. */
const SAVED_BY_PERSON = `EXISTS (SELECT 1 FROM facts own WHERE own.source_id=facts.source_id AND own.expired_at IS NULL AND own.visibility=facts.visibility AND (facts.entity_slug IS NULL OR own.entity_slug=facts.entity_slug)
  AND own.source_markdown_slug IS DISTINCT FROM $2 AND (${ownerHeldSql('own')} OR NOT (own.source = ANY('{${PAGE_EXTRACTION_SOURCE_LIST.join(',')}}'::text[])) AND NOT starts_with(own.source,'${CONVERSATION_FACTS_SOURCE_PREFIX}')) AND gbrain_fact_fingerprint(own.fact)=gbrain_fact_fingerprint(facts.fact))`;
const PURGED_PAGE_CLAIMS = `(${PAGE_FACTS} AND NOT ${SAVED_BY_PERSON})`;

/** The page's claims (facts filed on it, its takes) that the journal sweep searches for, bounded, trimmed, deduplicated. */
export async function readPurgeClaims(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string, pageId: number) {
  const factRows = await engine.executeRaw<{ id: number; fact: string; source: string | null; saved: boolean }>(`SELECT id,fact,source,${SAVED_BY_PERSON} AS saved FROM facts WHERE source_id=$1 AND ${PAGE_FACTS} ORDER BY id LIMIT 1000`, [sourceId, slug]);
  const takeRows = await engine.executeRaw<{ id: number; claim: string }>('SELECT id,claim FROM takes WHERE page_id=$1 ORDER BY id LIMIT 1000', [pageId]);
  const needles = [...new Set([...factRows.filter(f => !f.saved && !isOutcomeMarker(f)).map(f => f.fact), ...takeRows.map(t => t.claim)].map(t => t.trim()).filter(t => t.length >= 8))].slice(0, 32);
  return { factRows, takeRows, needles };
}

/** Every claim of the page (its facts, withdrawn ones included, and its takes), trimmed and deduplicated, unbounded: the segment-text sweep's needles. */
export async function readSegmentClaims(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string, pageId: number): Promise<string[]> {
  const rows = await engine.executeRaw<{ c: string }>(`SELECT fact AS c FROM facts WHERE source_id=$1 AND ${PURGED_PAGE_CLAIMS} AND NOT ${outcomeMarkerSql('facts')} UNION SELECT claim FROM takes WHERE page_id=$3`,
    [sourceId, slug, pageId]);
  return [...new Set(rows.map(r => r.c.trim()).filter(t => t.length >= 8))];
}

/** #6884: how many queued purges of the source one preparation's journal sweep covers at most, this one included. */
export const PURGE_SWEEP_BATCH_MEMBERS = 32;
/** #6884: the most claim forms one batch sweep tests per journal row; members past it sweep on their own. */
export const PURGE_SWEEP_BATCH_NEEDLES = 256;
/** A member's census is cached only up to this many targets, and this process caches at most this many members. */
const PURGE_SWEEP_CACHE_TARGETS = 1000;
const PURGE_SWEEP_CACHE_LIMIT = 128;
/**
 * #6884: what a batch sweep found for each queued purge it covered, keyed by that purge's request row id, in this process
 * only (like `purgeContext`, the journal must never hold the claims): the claim forms searched for and the census up to
 * the sweep's ceiling. Rows at or below the ceiling that were terminal stay as the sweep saw them (a terminal row's text
 * only shrinks, by compaction or redaction); rows that were pending, the leader's own row included, are re-tested at
 * publication; rows past it are the member's tail.
 */
const batchSweeps = new Map<string, { sourceId: string; forms: Set<string>; sweep: JournalSweep }>();

/**
 * #6884: the purge's census. A purge a batch sweep already covered for all of its current claims scans only the tail past
 * that sweep's ceiling; otherwise it sweeps once for its own claims and those of the next queued purges of the source
 * (in queue order, bounded by member count and claim forms) and caches each member's result.
 */
async function sweepForPurge(engine: BrainEngine, row: WriteRequest, claims: string[], clock: ClaimPhaseClock | undefined): Promise<JournalSweep> {
  const onChunk = () => faultPoint('purge:sweep_chunk', { requestId: row.request_id, sourceId: row.source_id, operation: row.operation });
  const forms = carryingNeedles(claims);
  const cached = batchSweeps.get(row.id);
  if (cached && cached.sourceId === row.source_id && forms.every(form => cached.forms.has(form))) {
    const tail = await sweepRequestsCarrying(engine, row.source_id, claims, { clock, exclude: row.id, after: cached.sweep.ceiling ?? '0', onChunk });
    const targets = [...new Map([...cached.sweep.targets, ...tail.targets].map(t => [t.id, t])).values()];
    const complete = cached.sweep.complete && tail.complete && targets.length <= JOURNAL_SWEEP_MATCH_CAP;
    return { targets: targets.slice(0, JOURNAL_SWEEP_MATCH_CAP), pendingAtScan: [...new Set([...cached.sweep.pendingAtScan, ...tail.pendingAtScan])].filter(id => id !== row.id),
      ceiling: tail.ceiling, scanned: tail.scanned, complete, watermark: cached.sweep.ceiling, batch: cached.sweep.batch ?? 1 };
  }
  const groups = [{ key: row.id, claims }], memberForms = new Map<string, Set<string>>();
  enterClaimStep(clock, 'purge_batch', undefined, 'db');
  const queued = forms.length ? await engine.executeRaw<{ id: string; slug: string }>(`SELECT id::text AS id,slug FROM persistence_requests
    WHERE state='queued' AND source_id=$1 AND sequence>$2::bigint AND operation='delete_page' AND intent->>'purge'='true'
      AND COALESCE(intent->>'retention','false')<>'true' ORDER BY sequence LIMIT $3`,
  [row.source_id, String(row.sequence), PURGE_SWEEP_BATCH_MEMBERS - 1]) : [];
  let budget = forms.length;
  for (const member of queued) {
    const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug=$2', [row.source_id, member.slug]);
    if (!page) continue;
    const memberRead = await readPurgeClaims(engine, row.source_id, member.slug, Number(page.id));
    const memberRefInputs = await readReferencedPageDerivationInputs(engine, row.source_id, member.slug, Number(page.id));
    const memberDerived = await readDerivedPurgeClaims(engine, row.source_id, [
      { table: 'pages', id: Number(page.id) },
      ...memberRefInputs.inputs,
    ], new Set([member.slug]));
    const memberClaims = [...new Set([...memberRead.needles, ...memberDerived.claims])];
    const memberNeedles = carryingNeedles(memberClaims);
    if (!memberNeedles.length) continue;
    if (budget + memberNeedles.length > PURGE_SWEEP_BATCH_NEEDLES) break;
    budget += memberNeedles.length;
    groups.push({ key: member.id, claims: memberClaims });
    memberForms.set(member.id, new Set(memberNeedles));
  }
  const sweeps = await sweepRequestsForGroups(engine, row.source_id, groups, { clock, exclude: row.id, onChunk });
  for (const [id, memberNeedles] of memberForms) {
    const sweep = sweeps.get(id)!;
    if (!sweep.complete || sweep.targets.length > PURGE_SWEEP_CACHE_TARGETS) continue;
    batchSweeps.delete(id);
    // The leader was running when the sweep passed it (excluded from the scan), so for every member it is a pending row.
    batchSweeps.set(id, { sourceId: row.source_id, forms: memberNeedles, sweep: { ...sweep, pendingAtScan: [...sweep.pendingAtScan.filter(p => p !== id), row.id], batch: groups.length } });
  }
  while (batchSweeps.size > PURGE_SWEEP_CACHE_LIMIT) batchSweeps.delete(batchSweeps.keys().next().value!);
  return { ...sweeps.get(row.id)!, watermark: null, batch: groups.length };
}

/** What the delete preparation hands the purge apply: the claims it searched for, the journal census, and the slug index's state for the failure hint. */
export interface PreparedPagePurge {
  needles: string[]; sweep: JournalSweep; slugIndex: RequestIndexState['state'];
  /** Retention removal of an expired tombstone (`gbrain pages purge-deleted`): no content tombstone, no ledger redaction, `page.expired`. */
  retention: boolean;
  /** Somebody ordered this purge, so it keeps no copy. Without it the page is copied for the owner before it's erased (kept-pages.ts). */
  ordered?: true;
  /** GBrain itself lets go of this page, which is no older than minutes: a copy of an older page with its name stays. */
  ofThisPage?: true;
  /** #13009: page id to lock FOR UPDATE and re-verify before an automatic retention purge of an unprefixed phantom tombstone. */
  automaticPhantomPageId?: number;
  /** GST-2201: a sync-made tombstone purged database-only beside its committed file: the file's return imports it, so no deletion marker. */
  keepOrigin?: boolean;
  /**
   * The belief streams locked with the page: those of the rows the derivation walk would hide (their `derived.hidden`
   * events append under their keys) and those of the links the delete cascades away (their `link.retracted`).
   */
  derivedSlugs: string[];
  /** Cross-source belief streams whose derived rows need a permanent `derived.hidden` cutoff in their owning source. */
  crossDerivedKeys?: Array<{ sourceId: string; slug: string }>;
  /** #12022: derived target pages B rewritten in the purge transaction, consumed by afterEffects and afterCommit. */
  scrubbedDerived?: DerivedPageScrubResult;
  /** #12022: true when derived claims exceeded DERIVED_PURGE_NEEDLE_CAP during preparation. */
  derivedNeedlesTruncated?: boolean;
}

/**
 * The streams of the links a hard delete of the page removes by FK cascade (to or from it, recorded in another
 * page's stream): held with the page so the batch records each as `link.retracted` (review #14).
 */
export async function linkStreamSlugs(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, pageId: number): Promise<string[]> {
  const rows = await engine.executeRaw<{ slug: string }>(`SELECT DISTINCT COALESCE(o.slug, f.slug) AS slug FROM links l JOIN pages f ON f.id = l.from_page_id
    LEFT JOIN pages o ON o.id = l.origin_page_id WHERE (l.to_page_id = $2 OR l.from_page_id = $2) AND COALESCE(o.source_id, f.source_id) = $1`, [sourceId, pageId]);
  return rows.map(r => r.slug).sort();
}

/**
 * #6511: at preparation, before the root lock and outside any transaction: the page's claims, the slug index's state and
 * the keyset journal sweep under the preparation budget (the clock between chunks; `boundedReads` on Postgres).
 */
export async function preparePagePurge(engine: BrainEngine, row: WriteRequest, snapshot: PageSnapshot, clock: ClaimPhaseClock | undefined): Promise<PreparedPagePurge> {
  enterClaimStep(clock, 'purge_claims', undefined, 'db');
  const retention = row.intent?.retention === true;
  const { needles: directNeedles } = await readPurgeClaims(engine, row.source_id, snapshot.page.slug, snapshot.page.id);
  const refInputs = await readReferencedPageDerivationInputs(engine, row.source_id, snapshot.page.slug, snapshot.page.id);
  if (refInputs.truncated) {
    throw opError('withdrawal_capacity', 'This page has too many derivation-referenced facts, takes, or timeline entries to walk in one pass.',
      `Page ${snapshot.page.slug} in source ${row.source_id} exceeded the 1000-row referenced derivation input bound, so nothing was purged. Reduce its derived references or purge derived facts first.`);
  }
  const purgeInputs = [{ table: 'pages', id: snapshot.page.id }, ...refInputs.inputs];
  const derivedWalk = await derivedRowsFrom(engine, purgeInputs, {
    excludeOwnOf: { sourceId: row.source_id, slugs: [snapshot.page.slug], pageIds: [snapshot.page.id] },
    ...(retention ? { retentionOnlyRestatements: true } : {}),
  });
  if (derivedWalk.truncated) {
    throw opError('withdrawal_capacity', 'Derived facts referencing this page exceed the single-pass walk cap, so nothing was purged.',
      `Page ${snapshot.page.slug} in source ${row.source_id} has more derived rows than one purge pass can walk; purge or reduce derived facts referencing it first.`);
  }
  const derivedClaims = await readDerivedPurgeClaims(engine, row.source_id, purgeInputs, new Set([snapshot.page.slug]),
    retention ? { retentionOnlyRestatements: true } : {});
  const needles = [...new Set([...directNeedles, ...derivedClaims.claims])];
  const [slugIndex] = await readRequestIndexStates(engine, [PERSISTENCE_REQUEST_SLUG_INTENT_INDEX]);
  const automaticPhantomPageId = retention && row.intent?.automatic_retention === true && snapshot.page.deleted_at != null && !row.slug.includes('/') ? Number(snapshot.page.id) : undefined;
  // #12835: retention expiry (`retention: true`, host-only 72h soft-delete cleanup) is not a privacy erasure:
  // it already skips content/fact/take tombstones, belief-ledger redaction, and derived page_versions redaction,
  // and unmanaged retention expiry calls slug-indexed `redactExpiredPageJournal` only. Skip the unindexed
  // O(persistence_requests) cross-page claim-substring sweep on `retention: true` while keeping slug-indexed
  // redaction of the page's own requests in `sweepPurgedPage`. Explicit `--purge` and owed purges keep the
  // full cross-page journal sweep intact.
  const sweep: JournalSweep = retention
    ? { targets: [], pendingAtScan: [], ceiling: null, scanned: 0, complete: true, watermark: null, batch: 1 }
    : await sweepForPurge(engine, row, needles, clock);
  const ledger = await sourceHasBeliefEvents(engine, row.source_id);
  const derivedLocated = !retention ? await derivedStreamRows(engine, derivedWalk.rows) : [];
  const ledgerBySource = new Map<string, boolean>([[row.source_id, ledger]]);
  const hasLedger = async (src: string) => {
    if (!ledgerBySource.has(src)) ledgerBySource.set(src, await sourceHasBeliefEvents(engine, src));
    return ledgerBySource.get(src)!;
  };
  const derived: string[] = await listDerivedFactTargetSlugs(engine, row.source_id, purgeInputs, new Set([snapshot.page.slug]),
    retention ? { retentionOnlyRestatements: true } : {});
  const crossSeen = new Set<string>();
  const crossDerivedKeys: Array<{ sourceId: string; slug: string }> = [];
  for (const d of derivedLocated) {
    if (!(await hasLedger(d.sourceId))) continue;
    if (d.sourceId === row.source_id) derived.push(d.slug);
    else if (!crossSeen.has(`${d.sourceId}\u0000${d.slug}`)) {
      crossSeen.add(`${d.sourceId}\u0000${d.slug}`);
      crossDerivedKeys.push({ sourceId: d.sourceId, slug: d.slug });
    }
  }
  crossDerivedKeys.sort((a, b) => a.sourceId.localeCompare(b.sourceId) || a.slug.localeCompare(b.slug));
  const linked = ledger ? await linkStreamSlugs(engine, row.source_id, snapshot.page.id) : [];
  const derivedSlugs = [...new Set([...derived, ...linked])].filter(s => s !== snapshot.page.slug).sort();
  return { needles, sweep, slugIndex: slugIndex?.state ?? 'missing', retention, ...(retention && !row.intent?.by_order ? {} : { ordered: true as const }), ...(row.intent?.by_order === 'of_these_pages' ? { ofThisPage: true as const } : {}), ...(automaticPhantomPageId !== undefined ? { automaticPhantomPageId } : {}), derivedSlugs, ...(crossDerivedKeys.length ? { crossDerivedKeys } : {}), ...(derivedClaims.truncated ? { derivedNeedlesTruncated: true } : {}) };
}

/** The in-transaction journal lookups a statement timeout ends as `purge_lookup_timeout` (also the purge's fault-point seams). */
export type PurgeLookupPoint = 'slug_lookup' | 'tail_recheck' | 'pending_recheck' | 'redaction_read' | 'ledger_redaction';
const LOOKUP_LABEL: Record<PurgeLookupPoint, string> = { slug_lookup: 'lookup of stored intents for the slug', tail_recheck: 're-check of requests admitted after its preparation scan',
  pending_recheck: 're-check of requests that were pending at its preparation scan', redaction_read: 'locking read of the requests to redact',
  ledger_redaction: 'belief ledger claim inventory and redaction scan' };
export const PURGE_LOOKUP_TIMEOUT_MESSAGE = 'This purge could not finish; later writes to the source can move again. Do not assume the requested content was erased.';
/** [R6] The failure's `fix` names the index repair only when the slug index is missing or invalid; otherwise a fresh request id. */
export function purgeLookupTimeout(row: Pick<WriteRequest, 'request_id' | 'slug' | 'source_id'>, point: PurgeLookupPoint, slugIndex: RequestIndexState['state']): OperationError {
  const broken = slugIndex === 'missing' || slugIndex === 'invalid';
  const next = broken
    ? `The request-table slug index ${PERSISTENCE_REQUEST_SLUG_INTENT_INDEX.name} is ${slugIndex === 'invalid' ? 'INVALID' : 'missing'}: rebuild it (${REQUEST_INDEXES_REPAIR_COMMAND}), then submit the purge again with a new request_id.`
    : 'Submit the purge again with a new request_id (a retry with the same id returns this failure); if it times out again, report the request and attach the persistence_request_indexes and persistence_request_growth entries of gbrain doctor --json.';
  // The journal keeps code and message only, so the next step rides the message (the receipt is what `gbrain write-request` shows).
  return opError('purge_lookup_timeout', `${PURGE_LOOKUP_TIMEOUT_MESSAGE} ${next}`,
    `The purge's ${LOOKUP_LABEL[point]} (request ${row.request_id}, page ${row.slug} in source ${row.source_id}) exceeded the publication transaction's statement budget, so the transaction rolled back: `
    + 'no row, file or tombstone of the page was removed and nothing in the journal was redacted.',
    { fix: broken
      ? { argv: ['gbrain', 'repair', 'request-indexes', '--json'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Previews the missing or invalid request-table indexes without changing anything.' }
      : readFix(`Reads request ${row.request_id}'s durable receipt: its state and recorded error, read-only.`, { argv: ['gbrain', 'write-request', '--', row.request_id] }) });
}
/** Runs one in-transaction journal lookup behind its fault-point seam; a 57014 from it is the terminal typed failure, never transient contention. */
async function journalLookup<T>(row: WriteRequest, point: PurgeLookupPoint, slugIndex: RequestIndexState['state'], fn: () => Promise<T>): Promise<T> {
  try {
    await faultPoint(`purge:${point}`, { requestId: row.request_id, sourceId: row.source_id, operation: row.operation });
    return await fn();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== '57014') throw error;
    throw purgeLookupTimeout(row, point, slugIndex);
  }
}

/** The text-free tombstones of an owner-requested page purge: its facts, takes, and the content hash of the page and every retained version. */
async function tombstonePage(tx: BrainEngine, sourceId: string, slug: string, pageId: number, snapshot: PageSnapshot, requestId: string, actor: string,
  stored: { hash: string | null; generation: number }, hashes: Set<string>): Promise<void> {
  const page = snapshot.page;
  await tx.executeRaw(`INSERT INTO fact_purges(source_id,visibility,subject,fact_hash,request_id,actor,reason)
    SELECT DISTINCT source_id,visibility,COALESCE(entity_slug,'*'),gbrain_fact_fingerprint(fact),$3::uuid,$4,'page purge'
    FROM facts WHERE source_id=$1 AND ${PURGED_PAGE_CLAIMS} AND NOT ${outcomeMarkerSql('facts')} ON CONFLICT DO NOTHING`, [sourceId, slug, requestId, actor]);
  await tx.executeRaw(`INSERT INTO take_purges(source_id,subject,claim_hash,request_id)
    SELECT DISTINCT $1,$2,gbrain_fact_fingerprint(claim),$4::uuid FROM takes WHERE page_id=$3 ON CONFLICT DO NOTHING`, [sourceId, slug, pageId, requestId]);
  // Tombstone the content hash of the page and of every retained version, each as an import of that body would
  // compute it and as the purge overlay leaves it (the overlay now drops this page's tombstoned fence rows), so
  // neither the stale file nor an older version of it imports again under any slug.
  const versions = await tx.executeRaw<Record<string, unknown>>(`SELECT title,type,compiled_truth,timeline,frontmatter,tags,body_storage,body_generation,content_hash
    FROM page_versions WHERE page_id=$1 ORDER BY id DESC LIMIT 1000`, [pageId]);
  const meta = (v: Record<string, unknown>) => ({ title: String(v.title ?? ''), type: v.type as never, frontmatter: (v.frontmatter ?? {}) as Record<string, unknown>,
    tags: Array.isArray(v.tags) ? v.tags.map(String) : [] });
  if (stored.hash) hashes.add(stored.hash);
  // Wave B (spec 5, 11): a segmented body is never held whole: its stored hash (and a version's) is the import hash, and
  // the purge-overlaid hash is streamed from its segments.
  const overlaid = (fence: string) => dropPurgedFenceRows(tx, sourceId, fence, slug);
  const segmented = isSegmentedPage(page) ? [{ generation: stored.generation, meta: { ...meta(page as never), tags: snapshot.tags } }] : [];
  const inline = isSegmentedPage(page) ? [] : [{ ...page, tags: snapshot.tags }];
  for (const v of versions) {
    if (v.body_storage !== 'segmented') { inline.push({ ...meta(v), compiled_truth: String(v.compiled_truth ?? ''), timeline: String(v.timeline ?? '') } as never); continue; }
    if (typeof v.content_hash === 'string') hashes.add(v.content_hash);
    segmented.push({ generation: Number(v.body_generation), meta: meta(v) });
  }
  // #12572: a code page keeps its file's outer blank lines and an import of its exported file does not, so both forms count.
  for (const body of inline) for (const compiled_truth of new Set([body.compiled_truth, body.compiled_truth.trim()])) {
    hashes.add(contentHash({ ...body, compiled_truth }));
    hashes.add(contentHash({ ...body, compiled_truth: await overlaid(compiled_truth), timeline: await overlaid(body.timeline ?? '') }));
  }
  for (const body of segmented) {
    const hash = await rewrittenContentHash(tx, pageId, sourceId, body.generation, overlaid, body.meta);
    if (hash) hashes.add(hash);
  }
  // The item a connector made the page for: its next text has another hash.
  for (const mark of await purgedItemMarks(tx, sourceId, pageId, requestId)) hashes.add(mark);
  await tx.executeRaw(`INSERT INTO page_purges(source_id,content_hash,slug,request_id) SELECT $1,h,$3,$4::uuid FROM unnest($2::text[]) AS h
    ON CONFLICT (source_id,content_hash) DO UPDATE SET slug=EXCLUDED.slug,request_id=EXCLUDED.request_id,purged_at=now()`, [sourceId, [...hashes], slug, requestId]);
}

/** Inside the coordinated delete transaction, before the page row is deleted. */
/** The page's add_timeline_entry and edit_page receipts one purge redacts; a page with more leaves `journal_sweep.complete` false. */
const TIMELINE_RECEIPT_CAP = 10_000;

type TimelineReceipt = IntentRedactionTarget & { sequence: string; summary: string | null; source: string | null; bullet: string | null; diff: string | null };

/**
 * The add_timeline_entry receipts of `slugs`, compacted ones included, in sequence order after `after`; their outcome keeps the
 * entry text. `withDiffs` adds the edit_page receipts, whose outcome keeps the edit's unified diff of the page text.
 */
async function timelineReceipts(tx: BrainEngine, sourceId: string, slugs: readonly string[], limit: number, after = '0', withDiffs = false): Promise<TimelineReceipt[]> {
  return tx.executeRaw<TimelineReceipt>(`SELECT id::text AS id, principal_kind, principal_id, sequence::text AS sequence, outcome->'entry'->>'summary' AS summary,
    outcome->'entry'->>'source' AS source, outcome->>'bullet' AS bullet, outcome->>'diff' AS diff FROM persistence_requests
    WHERE source_id=$1 AND slug=ANY($2::text[]) AND ((operation='add_timeline_entry' AND outcome ? 'entry') OR ($5::boolean AND operation='edit_page' AND outcome ? 'diff'))
    AND sequence > $4::bigint ORDER BY persistence_requests.sequence LIMIT $3`, [sourceId, [...slugs], limit, after, withDiffs]);
}

const receiptText = (rows: readonly TimelineReceipt[]) => rows.flatMap(t => [t.summary, t.source, t.bullet, t.diff]).map(text => text?.trim() ?? '').filter(Boolean);

/** Rows one lookup of the unmanaged expiry's journal redaction reads at a time. */
const EXPIRY_JOURNAL_BATCH = 1_000;

/**
 * F4: on a brain without a write owner, the journal redaction of pages a purge hard-deletes, in its transaction (which
 * declared the persistence protocol first). The pages' add_timeline_entry and edit_page receipts lose their entry text and
 * edit diffs, compacted ones included, and their own requests lose their intents and any of that text, batch by batch until every row is read. A
 * request still pending keeps its intent and fails on the missing page; other pages' requests that quote these are not swept.
 */
export async function redactExpiredPageJournal(tx: BrainEngine, sourceId: string, slugs: readonly string[]): Promise<void> {
  if (!slugs.length) return;
  const exact = new Set<string>();
  for (let after = '0'; ;) {
    const batch = await timelineReceipts(tx, sourceId, slugs, EXPIRY_JOURNAL_BATCH, after, true);
    for (const text of receiptText(batch)) exact.add(text);
    await redactRequestIntents(tx, batch, undefined, { skipPending: true, exact });
    if (batch.length < EXPIRY_JOURNAL_BATCH) break;
    after = batch[batch.length - 1]!.sequence;
  }
  for (let after = '0'; ;) {
    const batch = await findRequestsForSlugs(tx, sourceId, slugs, EXPIRY_JOURNAL_BATCH, after);
    await redactRequestIntents(tx, batch, undefined, { skipPending: true, exact });
    if (batch.length < EXPIRY_JOURNAL_BATCH) break;
    after = batch[batch.length - 1]!.sequence;
  }
}

/** The journal census a page purge redacts: the requests carrying its claims, and whether the search covered every one. */
export interface PurgeCensus { targets: IntentRedactionTarget[]; complete: boolean }

/** What the shared page sweep needs: the page, its rows and claims, and how to take the journal census. */
export interface PurgedPageSweep {
  sourceId: string; slug: string; pageId: number;
  /** The purge's request row id: excluded from redaction and named as the redacting request. */
  requestId: string;
  factIds: number[]; takeIds: number[];
  /** The page's claims (readPurgeClaims) and change reasons (pageChangeReasons). */
  needles: string[]; reasons: string[];
  /** Called once, where the census belongs in the sweep's order. */
  census: () => Promise<PurgeCensus>;
  /** The live purge's typed timeout wrapper around journal lookups; the restore replay passes none. */
  lookup?: <T>(point: PurgeLookupPoint, fn: () => Promise<T>) => Promise<T>;
  /** The most add_timeline_entry and edit_page receipts redacted; more leaves the sweep incomplete. */
  timelineCap?: number;
  /** A restored archive older than some stores: the stores it has. Absent means every store exists (the live database). */
  present?: ReadonlySet<string>;
  /** #12022: tombstoned derived fact ids, claims, and hashes scrubbed from target entity pages B. */
  derivedFactIds?: number[];
  derivedTombstonedClaims?: string[];
  derivedTombstonedHashes?: string[];
  derivedNeedlesTruncated?: boolean;
  /** The erased page was just copied for the owner, so its copies and stored files stay, or a replay drops the copies itself. Otherwise every copy of it goes. */
  keepCopy?: boolean;
  /** Of copies, only those of this page go, and none of an older one with its name. */
  ofThisPage?: boolean;
  /** Facts the purge a restore repeats left open to everyone. */
  sharedFacts?: readonly number[];
  /** That purge found the page not open to everyone. */
  closed?: boolean;
}

/** The stores the shared sweep touches that an older restored archive may not have yet. */
export const PURGE_SWEEP_STORES = ['decide_review_queue', 'decide_review_proposals', 'decide_proposals', 'trust_proposals', 'write_gate_holds', 'write_gate_hold_rechecks', 'write_gate_receipts',
  'persistence_requests', 'persistence_effects', 'files', 'derived_generations', 'derived_generation_items', 'retrieval_event_pages', 'mention_gazetteer_entries', 'op_checkpoints',
  'model_batch_items', 'kept_pages'] as const;
type SweptStore = typeof PURGE_SWEEP_STORES[number];

/**
 * #9469: the live-store sweep of one purged page, before its row is deleted, shared by the live page purge and the
 * restore-time purge replay, so a replayed purge leaves no more of the page than the live one: proposals, write-gate
 * holds and receipts naming it or its rows, the query cache, the facts filed on or extracted from it, the slug stores,
 * the journal (the census of requests carrying its claims, its own requests, those recording its change reasons and its
 * add_timeline_entry receipts), its Git effects' commit notes, its file records and the generation ledger. Returns the
 * rows removed per store, the stored files to delete or to name after commit and whether the journal sweep covered every request.
 */
export async function sweepPurgedPage(tx: BrainEngine, input: PurgedPageSweep): Promise<{ removed: Record<string, number>; files: SortedFiles; missingCaches: string[]; complete: boolean; closed: boolean; copies: Pick<PurgeMirrorIntent, 'copies' | 'cut'> }> {
  const { sourceId, slug, pageId, requestId, factIds, takeIds, needles, reasons } = input;
  const closed = await keepFactReadersWithoutPages(tx, { ids: [Number(pageId)], shared: input.sharedFacts, closed: input.closed }); // this sweep takes the page's earlier slugs, which facts may name
  const allFactIds = input.derivedFactIds?.length ? [...new Set([...factIds, ...input.derivedFactIds])] : factIds;
  const lookup = input.lookup ?? (<T>(_point: PurgeLookupPoint, fn: () => Promise<T>) => fn());
  const has = (store: SweptStore) => !input.present || input.present.has(store);
  const timelineCap = input.timelineCap ?? TIMELINE_RECEIPT_CAP;
  const count = async (sql: string, params: unknown[]) => (await tx.executeRaw(sql, params)).length;
  const refs = allFactIds.map(String);
  const removed: Record<string, number> = {};
  if (has('model_batch_items')) removed.model_batch_items = await discardAnswersOfPages(tx, sourceId, [pageId]);
  if (has('decide_review_queue')) removed.decide_review_queue = await count('DELETE FROM decide_review_queue WHERE source_id=$1 AND (a_ref=ANY($2::text[]) OR b_ref=ANY($2::text[])) RETURNING 1', [sourceId, refs]);
  if (has('decide_review_proposals')) removed.decide_review_proposals = await count('DELETE FROM decide_review_proposals WHERE source_id=$1 AND (a_ref=ANY($2::text[]) OR b_ref=ANY($2::text[])) RETURNING 1', [sourceId, refs]);
  if (has('decide_proposals')) removed.decide_proposals = await count('DELETE FROM decide_proposals WHERE source_id=$1 AND (new_fact_id=ANY($2::bigint[]) OR old_fact_id=ANY($2::bigint[])) RETURNING 1', [sourceId, allFactIds]);
  if (has('trust_proposals')) {
    removed.trust_proposals = await count(`DELETE FROM trust_proposals WHERE source_id=$1 AND ((target_table='pages' AND target_id=$2) OR (related_table='pages' AND related_id=$2)
      OR (target_table='facts' AND target_id=ANY($3::bigint[])) OR (related_table='facts' AND related_id=ANY($3::bigint[]))
      OR (target_table='takes' AND target_id=ANY($4::bigint[])) OR (related_table='takes' AND related_id=ANY($4::bigint[]))) RETURNING 1`, [sourceId, pageId, allFactIds, takeIds]);
  }
  const derivedSecondary = (input.derivedFactIds?.length || input.derivedTombstonedClaims?.length || input.derivedTombstonedHashes?.length)
    ? await scrubDerivedPurgeSecondaryStores(tx, sourceId, {
        factIds: input.derivedFactIds ?? [],
        claims: input.derivedTombstonedClaims ?? [],
        hashes: input.derivedTombstonedHashes ?? [],
        present: input.present,
      })
    : { holdIds: [], removed: {} };
  // The holds kept for another page are noted in the same statement (write-gate-binding.ts noteKeptHoldsCte).
  const noted = has('write_gate_hold_rechecks') ? `WITH ${noteKeptHoldsCte('$1', '$3', '$2', q => `${q}.id = $3::bigint`)} ` : '';
  const holds = has('write_gate_holds') ? (await tx.executeRaw<{ id: string }>(
    `${noted}DELETE FROM write_gate_holds h WHERE h.source_id=$1 AND ${holdOwnedByDeletedPageSql('h', '$3', '$2')} RETURNING h.id::text AS id`, [sourceId, slug, pageId])).map(h => h.id) : [];
  if (has('write_gate_holds')) holds.push(...await dropPurgedCandidates(tx, sourceId, [{ id: pageId }]), ...derivedSecondary.holdIds);
  if (has('write_gate_holds')) removed.write_gate_holds = holds.length;
  if (has('write_gate_receipts')) {
    removed.write_gate_receipts = await count(`DELETE FROM write_gate_receipts WHERE (target_table='pages' AND target_id=$1) OR (target_table='facts' AND target_id=ANY($2::text[]))
      OR (target_table='takes' AND target_id=ANY($3::text[])) OR (target_table='write_gate_holds' AND target_id=ANY($4::text[])) RETURNING 1`,
    [String(pageId), refs, takeIds.map(String), holds]);
  }
  const missingCaches: string[] = [];
  const cleared = await clearRebuildableCache(tx, 'query_cache');
  if (cleared === null) missingCaches.push('query_cache');
  removed.query_cache = cleared ?? 0;
  await preservePhantomTombstoneMarkersForCanonicalSlugs(tx, sourceId, [slug], { ifPresent: !!input.present });
  removed.facts = await count(`DELETE FROM facts WHERE source_id=$1 AND ${PAGE_FACTS} RETURNING 1`, [sourceId, slug]);
  Object.assign(removed, await scrubPurgedSlugStores(tx, sourceId, [slug], { ifPresent: !!input.present, pageIds: [pageId] }));
  for (const [k, v] of Object.entries(derivedSecondary.removed)) {
    if (k === 'write_gate_holds') continue;
    removed[k] = (removed[k] ?? 0) + v;
  }
  let complete = !input.derivedNeedlesTruncated;
  if (has('persistence_requests')) {
    const census = await input.census();
    // The page's add_timeline_entry receipts keep the entry text in their outcome (`entry` summary and source, `bullet`) and its
    // edit_page receipts the edit's diff, compacted ones included. That text is matched whole in the page's own requests (a set lookup, linear in their strings). A page past
    // the cap leaves the journal sweep incomplete instead of claiming every receipt.
    const timelineRows = await lookup('slug_lookup', () => timelineReceipts(tx, sourceId, [slug], timelineCap + 1, '0', true));
    const timeline = timelineRows.slice(0, timelineCap);
    const timelineText = new Set(receiptText(timeline));
    const forSlug = await lookup('slug_lookup', async () => [...await findRequestsForSlugs(tx, sourceId, [slug]), ...reasons.length ? await requestsRecordingReasons(tx, sourceId, slug) : [], ...timeline]);
    const own = new Set(forSlug.map(r => r.id));
    const requests = [...new Map([...forSlug, ...census.targets].map(r => [r.id, r])).values()];
    // GBRA-217: the page's reasons are needles in its own requests only, so a short reason never redacts another page's receipt.
    removed.persistence_requests = await lookup('redaction_read', async () => await redactRequestIntents(tx, requests.filter(r => own.has(r.id)), requestId,
      { skipPending: true, needles: [...needles, ...reasons], exact: timelineText }) + await redactRequestIntents(tx, requests.filter(r => !own.has(r.id)), requestId, { skipPending: true, needles }));
    complete = complete && census.complete && timelineRows.length <= timelineCap;
    if (has('persistence_effects')) removed.persistence_effects = await stripPageGitNotes(tx, sourceId, slug);
  }
  const files = has('files') ? await tx.executeRaw<DroppedFile>(`DELETE FROM files WHERE (page_id=$1 OR (page_id IS NULL AND page_slug=$2 AND (source_id=$3 OR source_id IS NULL)))
    RETURNING storage_path AS path, metadata, content_hash`, [pageId, slug, sourceId]) : [];
  if (has('files')) removed.files = files.length;
  if (has('derived_generations') && has('derived_generation_items')) {
    const gen = await (await import('../generations/ledger-scrub.ts')).scrubGenerationLedger(tx, sourceId, { slug });
    removed.derived_generation_items = (removed.derived_generation_items ?? 0) + gen.derived_generation_items;
    removed.derived_generations = (removed.derived_generations ?? 0) + gen.derived_generations;
  }
  let dropped = files, keys: Pick<PurgeMirrorIntent, 'copies' | 'cut'> = {};
  if (has('kept_pages')) {
    if (!input.keepCopy) {
      const stated = await redactSetAside(tx, sourceId, input.derivedTombstonedClaims ?? []);
      if (stated) removed[SET_ASIDE] = stated;
      const copies = await dropKeptPages(tx, sourceId, { slugs: input.ofThisPage ? [] : [slug], pageIds: [pageId] });
      keys = { ...(copies.dropped.length ? { copies: copies.dropped } : {}), ...(copies.cut.length ? { cut: copies.cut } : {}) };
      removed.kept_pages = copies.copies;
      removed.kept_page_rows = copies.rows + await redactKeptClaims(tx, sourceId, input.derivedTombstonedClaims ?? []);
      dropped = [...files, ...copies.files];
    }
    const free = new Set(await blobsNoCopyNeeds(tx, dropped.map(file => file.path)));
    await passOn(tx, dropped.filter(file => !free.has(file.path)));
    dropped = dropped.filter(file => free.has(file.path));
  }
  await recordDroppedFiles(tx, sourceId, dropped);
  return { removed, files: sortDroppedFiles(dropped), missingCaches, complete, closed, copies: keys };
}

/**
 * The end of a page purge, shared by the live purge and the restore replay, after the sweep and the ledger redaction:
 * the page row with its segment storage (deletePageWithSegments), the retrieval feedback and mention-gazetteer names
 * for the slug, and its owed-purge record (GST-2766), in the purge's transaction, right after the origin's deletion marker (none
 * when `origin` is null: a purge that keeps its file).
 */
export async function deletePurgedPage(tx: BrainEngine, input: { sourceId: string; slug: string; pageId: number; claims: readonly string[]; origin: { source_path?: string | null } | null; present?: ReadonlySet<string>; sharedFacts?: readonly number[] }):
  Promise<{ shas: string[]; removed: Record<string, number> }> {
  const { sourceId, slug, pageId } = input;
  const has = (store: SweptStore) => !input.present || input.present.has(store);
  // One that somebody writes at its address later is his own, whatever contact it names.
  await tx.executeRaw(`UPDATE sources s SET config = jsonb_set(s.config, '{${KEPT_CONTACT_PAGES}}', (s.config->'${KEPT_CONTACT_PAGES}') - ${keptMarkSql('p')})
    FROM pages p WHERE p.id = $1 AND s.id = p.source_id AND ${keptPageSql('p')}`, [pageId]);
  if (input.origin) await writeOriginDeletedMarker(tx, { sourceId, page: { id: pageId, slug, source_path: input.origin.source_path } });
  const { shas, ...removed } = await deletePageWithSegments(tx, sourceId, slug, pageId, input.claims, input.sharedFacts);
  await dropRowsPagesLost(tx, [pageId]);
  const setAside = await dropSetAsideOfErased(tx, [pageId]);
  if (setAside) Object.assign(removed, { [SET_ASIDE]: setAside });
  if (has('retrieval_event_pages')) Object.assign(removed, await scrubPurgedSlugs(tx, sourceId, [slug]));
  if (has('mention_gazetteer_entries')) Object.assign(removed, await scrubPurgedNameStores(tx, sourceId, [slug]));
  if (has('op_checkpoints')) await clearOwedPurges(tx, [pageId]);
  return { shas, removed };
}

export async function purgePageInTransaction(tx: BrainEngine, row: WriteRequest, snapshot: PageSnapshot, prepared: PreparedPagePurge): Promise<Record<string, unknown>> {
  const page = snapshot.page, sourceId = row.source_id, slug = page.slug;
  // GST-2689: a page derived from this one written after the purge's carry keeps it: soft-deleted (a live page) and parked.
  const { midPurgeHold, parkUncarriedInPurge } = await import('../repair/origin-carry.ts');
  const owner = prepared.retention ? undefined : { sourceId, slug, requestId: row.request_id };
  if ((await parkUncarriedInPurge(tx, [Number(page.id)], { recheckParked: true, ...(owner ? { heldRequestId: owner.requestId } : {}) })).length) {
    if (!page.deleted_at) { await tx.createVersion(slug, { sourceId }); await withTrustKeep(tx, ['pages'], () => tx.softDeletePage(slug, { sourceId })); }
    if (owner) await recordOwedPurge(tx, Number(page.id), owner.requestId);
    return { status: 'soft_deleted', slug, source_id: sourceId, noop: !!page.deleted_at, ...(prepared.retention ? { retention: true } : {}), purge_held: midPurgeHold(owner) };
  }
  await handOverRestatedFacts(tx.executeRaw.bind(tx), { sourceId, leaving: [slug], purge: true });
  const keepCopy = !prepared.ordered;
  await claimContextFacts(tx, sourceId, [slug]);
  if (keepCopy) await keepPages(tx, [Number(page.id)]);
  await closeDoubtfulFacts(tx, [Number(page.id)]);
  const actor = `${row.principal_kind}:${row.principal_id}`;
  const [stored] = await tx.executeRaw<{ content_hash: string | null; body_generation: number | string }>('SELECT content_hash,body_generation FROM pages WHERE id=$1', [page.id]);
  const storedHash = stored?.content_hash ?? null, created = await readCreatedTimes(tx.executeRaw.bind(tx), { pages: [page.id] });
  const lookup = <T>(point: PurgeLookupPoint, fn: () => Promise<T>) => journalLookup(row, point, prepared.slugIndex, fn);
  const retention = prepared.retention;
  const ledgerPresent = !retention && await sourceHasBeliefEvents(tx, sourceId);
  const epoch = retention ? 0 : await bumpPurgeEpoch(tx, sourceId);
  const lifetimes = ledgerPresent ? await pageLifetimesOf(tx, sourceId, slug, page.id) : [];
  const inventory = ledgerPresent ? await lookup('ledger_redaction', () => pagePurgeClaims(tx, { sourceId, slug, pageId: page.id, lifetimes })) : { claims: [], fps: [] };
  const mirrorFacts = retention ? [] : await tx.executeRaw<{ fact_hash: string; visibility: string; subject: string }>(`SELECT DISTINCT gbrain_fact_fingerprint(fact) AS fact_hash,
    visibility, COALESCE(entity_slug,'*') AS subject FROM facts WHERE source_id=$1 AND ${PURGED_PAGE_CLAIMS} AND NOT ${outcomeMarkerSql('facts')}`, [sourceId, slug]);
  const mirrorTakes = retention ? [] : (await tx.executeRaw<{ claim_hash: string }>('SELECT DISTINCT gbrain_fact_fingerprint(claim) AS claim_hash FROM takes WHERE page_id=$1', [page.id])).map(t => t.claim_hash);
  const hashes = new Set<string>();
  if (!retention) await tombstonePage(tx, sourceId, slug, page.id, snapshot, row.id, actor, { hash: storedHash, generation: Number(stored?.body_generation) }, hashes);
  const { factRows, takeRows, needles } = await readPurgeClaims(tx, sourceId, slug, page.id);
  const reasons = await pageChangeReasons(tx, sourceId, slug, page.id);
  const segmentClaims = await readSegmentClaims(tx, sourceId, slug, page.id);
  const factIds = factRows.map(f => Number(f.id)), takeIds = takeRows.map(t => Number(t.id));
  if (page.deleted_at != null && !slug.includes('/')) await repointLegacyPhantomDerivationInputs(tx, Number(page.id));
  const refInputs = await readReferencedPageDerivationInputs(tx, sourceId, slug, page.id);
  if (refInputs.truncated) {
    throw opError('withdrawal_capacity', 'This page has too many derivation-referenced facts, takes, or timeline entries to walk in one pass.',
      `Page ${slug} in source ${sourceId} exceeded the 1000-row referenced derivation input bound, so nothing was purged. Reduce its derived references or purge derived facts first.`);
  }
  const purgedInputs = [{ table: 'pages', id: page.id }, ...refInputs.inputs];
  const derivedFrom = await derivedRowsFrom(tx, purgedInputs, {
    excludeOwnOf: { sourceId, slugs: [slug], pageIds: [page.id] },
    ...(retention ? { retentionOnlyRestatements: true } : {}),
  });
  if (derivedFrom.truncated) {
    throw opError('withdrawal_capacity', 'Derived facts referencing this page exceed the single-pass walk cap, so nothing was purged.',
      `Page ${slug} in source ${sourceId} has more derived rows than one purge pass can walk; purge or reduce derived facts referencing it first.`);
  }
  const purgedHere = new Set([
    ...factIds.map(id => `facts:${id}`),
    ...takeIds.map(id => `takes:${id}`),
    ...refInputs.inputs.map(i => `${i.table}:${i.id}`),
  ]);
  const { rows: derivedRows, kept } = await keepOwnedFacts(tx, { id: Number(page.id), source_id: sourceId, slug }, derivedFrom.rows.filter(r => !purgedHere.has(`${r.table}:${r.id}`)));
  const targets = !retention && derivedRows.length ? await lookup('ledger_redaction', () => derivedBeliefTargets(tx, sourceId, derivedRows, { allSources: true })) : [];
  const heldTargets = targets.filter(t => { try { assertHeldPageKeys(tx, [{ sourceId: t.draft.sourceId, slug: t.slug }]); return true; } catch { return false; } });
  const walk = derivedFrom.truncated || heldTargets.length < targets.length ? 'truncated' as const : 'complete' as const;
  if (!retention) noteBelief({ kind: 'purged', table: 'pages', ids: [page.id], request: row.id, ...(walk === 'truncated' ? { derivedWalk: walk } : {}) });
  const noteCopy = keepCopy ? await noteErased(tx, sourceId, [{ id: Number(page.id), inputs: purgedInputs, derived: derivedRows }]) : null;
  const derived = await hideDerivedRows(tx, derivedRows, {
    sourceId,
    requestId: row.id,
    reason: retention ? 'retention purge' : 'explicit page purge',
  });
  const derivedPageIds = !retention
    ? derivedRows.filter(r => r.table === 'pages' && /^\d+$/.test(r.id)).map(r => Number(r.id))
    : [];
  const heldDerivedPages = derivedPageIds.length
    ? await readHeldDerivedPages(tx, derivedPageIds)
    : [];
  const hiddenDerivedCompact = packCompactHeldDerivedPages(heldDerivedPages);
  const derivedScrub = await lookup('ledger_redaction', () => scrubDerivedPageFacts(tx, {
    sourceId,
    excludeSlugs: new Set([slug]),
    purgedInputs,
    purgedPageIds: [page.id],
    derivedRows,
    requestId: row.id,
    tombstoneRequestId: retention ? null : row.id,
    actor,
    reason: retention ? 'retention purge' : 'page purge',
    redactVersions: !retention,
    createVersion: true,
    checkPendingPublication: true,
    requireHeldPageKeys: true,
  }));
  if (derivedScrub.rewrittenPages.length) {
    await assertDerivedPurgeGitConsumers(tx, row.worktree_id);
  }
  prepared.scrubbedDerived = derivedScrub;
  if (noteCopy) await noteCopy(derivedScrub.tombstonedClaims);
  else await closeKeptDerived(tx, [...purgedInputs, ...derivedRows]);
  if (!retention && derivedScrub.tombstonedFactIds.length) {
    noteBelief({ kind: 'purged', table: 'facts', ids: derivedScrub.tombstonedFactIds, request: row.id, markPurged: true });
  }
  for (const hash of derivedScrub.tombstonedHashes) {
    if (!inventory.fps.includes(hash)) inventory.fps.push(hash);
  }
  const derivedNeedleSet = new Set<string>();
  let derivedNeedlesTruncated = prepared.derivedNeedlesTruncated === true;
  for (const claim of derivedScrub.tombstonedClaims) {
    if (!inventory.claims.includes(claim)) inventory.claims.push(claim);
    const trimmed = claim.trim();
    if (trimmed.length >= 8) {
      if (!segmentClaims.includes(trimmed)) segmentClaims.push(trimmed);
      if (!needles.includes(trimmed) && !derivedNeedleSet.has(trimmed)) {
        if (derivedNeedleSet.size < DERIVED_PURGE_NEEDLE_CAP) {
          derivedNeedleSet.add(trimmed);
          needles.push(trimmed);
        } else {
          derivedNeedlesTruncated = true;
        }
      }
    }
  }
  const sweptSet = new Set(prepared.needles);
  const lateNeedles = needles.filter(n => !sweptSet.has(n));
  let recheck: JournalRecheck = { targets: [], tail: 0, pendingRechecked: 0, complete: true };
  const { removed, files, missingCaches, complete, closed, copies } = await sweepPurgedPage(tx, { sourceId, slug, pageId: page.id, requestId: row.id, factIds, takeIds, needles, reasons, lookup,
    derivedFactIds: derivedScrub.tombstonedFactIds,
    derivedTombstonedClaims: derivedScrub.tombstonedClaims,
    derivedTombstonedHashes: derivedScrub.tombstonedHashes,
    derivedNeedlesTruncated, keepCopy, ofThisPage: prepared.ofThisPage,
    // #6511 [R2]: the preparation sweep's targets, plus the tail past its ceiling and the rows pending at scan time, re-tested here.
    // #12835: retention expiry redacts the page's own slug-indexed requests (matching unmanaged redactExpiredPageJournal) without a cross-page claim scan.
    census: async () => {
      if (retention) return { targets: [], complete: true };
      recheck = await lookup('tail_recheck', () => recheckRequestsCarrying(tx, sourceId, needles, prepared.sweep,
        { exclude: row.id, beforePending: () => faultPoint('purge:pending_recheck', { requestId: row.request_id, sourceId, operation: row.operation }) }));
      const lateTargets: IntentRedactionTarget[] = [];
      let lateComplete = true;
      for (const needle of lateNeedles) {
        const found = await lookup('tail_recheck', () => findRequestsCarrying(tx, sourceId, needle, needle, JOURNAL_SWEEP_MATCH_CAP + 1));
        if (found.length > JOURNAL_SWEEP_MATCH_CAP) lateComplete = false;
        lateTargets.push(...found.slice(0, JOURNAL_SWEEP_MATCH_CAP));
      }
      return { targets: [...prepared.sweep.targets, ...recheck.targets, ...lateTargets], complete: prepared.sweep.complete && recheck.complete && lateComplete };
    } });
  const journalSweep = { scanned: prepared.sweep.scanned, ceiling: prepared.sweep.ceiling, watermark: prepared.sweep.watermark ?? null, batch: prepared.sweep.batch ?? 1,
    tail: recheck.tail, pending_rechecked: recheck.pendingRechecked, complete };
  const [cascade] = await tx.executeRaw<{ chunks: number; versions: number; takes: number; timeline: number }>(`SELECT
    (SELECT count(*)::int FROM content_chunks WHERE page_id=$1) AS chunks, (SELECT count(*)::int FROM page_versions WHERE page_id=$1) AS versions,
    (SELECT count(*)::int FROM takes WHERE page_id=$1) AS takes, (SELECT count(*)::int FROM timeline_entries WHERE page_id=$1) AS timeline`, [page.id]);
  Object.assign(removed, { content_chunks: cascade?.chunks ?? 0, page_versions: cascade?.versions ?? 0, takes: cascade?.takes ?? 0, timeline_entries: cascade?.timeline ?? 0, pages: 1 });
  const versions = await tx.executeRaw<{ source_path: string | null }>('SELECT DISTINCT source_path FROM page_versions WHERE page_id=$1 AND source_path IS NOT NULL LIMIT 64', [page.id]);
  const folder = (await sourcePageFolder(tx, sourceId))?.path, captured = folder ? recordedPathFromFileUri(page.source_uri, folder) : null;
  const paths = [...new Set([page.source_path, page.withheld_source_path, captured ? scannerSourcePath(folder!, join(folder!, captured), await scannerSlugRootMode(tx, sourceId, folder!)) : null, ...versions.map(v => v.source_path)].filter((p): p is string => !!p))].slice(0, 64);
  const { shas, removed: deleted } = await deletePurgedPage(tx, { sourceId, slug, pageId: page.id, claims: segmentClaims, origin: prepared.keepOrigin ? null : { source_path: page.source_path } });
  if (deleted[SET_ASIDE]) deleted[SET_ASIDE] += removed[SET_ASIDE] ?? 0;
  Object.assign(removed, deleted);
  const ledger: LedgerPurgeReport | null = ledgerPresent ? await lookup('ledger_redaction', async () => ({
    purged_events: await redactPurgedKeys(tx, { sourceId, claimFps: inventory.fps, lifetimes }),
    redacted_fields: await redactCarryingFields(tx, { sourceId, request: row.id, claims: inventory.claims }),
    live_carriers: await registerLiveCarriers(tx, { sourceId, request: row.id, claims: inventory.claims }),
    derived_hidden: await appendDerivedHidden(tx, { sourceId, request: row.id, publicationId: row.id, op: 'delete_page', targets: heldTargets, truncated: walk === 'truncated' }),
    derived_walk: walk })) : heldTargets.length ? (await lookup('ledger_redaction', () =>
      appendDerivedHidden(tx, { sourceId, request: row.id, publicationId: row.id, op: 'delete_page', targets: heldTargets, truncated: walk === 'truncated' })), null) : null;
  if (ledger) removed.belief_events = ledger.purged_events + ledger.redacted_fields.length;
  if (derivedScrub.rewrittenSlugs.length) removed.derived_pages = derivedScrub.rewrittenSlugs.length;
  if (derivedScrub.versionsRedacted) removed.derived_page_versions = derivedScrub.versionsRedacted;
  if (derivedScrub.chunksRemoved) removed.derived_content_chunks = derivedScrub.chunksRemoved;
  if (derivedScrub.tombstonedFacts.length) removed.derived_fact_tombstones = derivedScrub.tombstonedFacts.length;
  const outcome: Record<string, unknown> = { status: 'purged', slug, source_id: sourceId, ...(kept.length ? { kept_fact_ids: kept } : {}), residuals: PURGE_RESIDUALS, journal_sweep: journalSweep, ...(retention ? { retention: true } : {}),
    purge: { page_id: page.id, created, content_hash8: storedHash?.slice(0, 8) ?? null, tombstoned: hashes.size > 0, content_hashes_tombstoned: hashes.size, removed, ...(retention ? {} : { files: paths, ...(closed ? { closed } : {}) }),
      ...(hiddenDerivedCompact ? { hidden_derived_pages_compact: hiddenDerivedCompact } : {}),
      ...(missingCaches.length ? { missing_caches: missingCaches } : {}),
      ...(ledger ? { ledger: { purged_events: ledger.purged_events, redacted_fields: ledger.redacted_fields.length, live_carriers: ledger.live_carriers.length, derived_hidden: ledger.derived_hidden, derived_walk: ledger.derived_walk } } : {}),
      derived: { ...derived, truncated: derivedFrom.truncated },
      ...files } };
  // Validate target count and terminal_reservation BEFORE writing the out-of-transaction purge mirror intent.
  if (derivedScrub.rewrittenPages.length) {
    assertDerivedPurgeEffectsFit(row, derivedScrub.rewrittenPages, retention, derivedScrub.strippedRows, outcome);
  }
  if (!retention) {
    const mirrorFactSeen = new Set(mirrorFacts.map(f => `${f.visibility}\u0000${f.subject}\u0000${f.fact_hash}`));
    const derivedFullHashes = new Set(derivedScrub.tombstonedHashes);
    const allMirrorFacts: PurgeMirrorFact[] = [...mirrorFacts];
    for (const f of derivedScrub.tombstonedFacts) {
      const k = `${f.visibility}\u0000${f.subject}\u0000${f.fact_hash}`;
      if (mirrorFactSeen.has(k)) continue;
      mirrorFactSeen.add(k);
      allMirrorFacts.push(derivedFullHashes.has(f.fact_hash) ? f : { ...f, partial: true });
    }
    appendPurgeIntent({ request: row.id, request_id: row.request_id, source_id: sourceId, source_incarnation: row.source_incarnation,
      scope: 'page', slug, page_id: page.id, created, ...copies, purge_epoch: epoch, content_hashes: [...hashes], facts: allMirrorFacts, takes: mirrorTakes, lifetimes, kept: await keptFactRecords(tx, kept), ...(closed ? { closed } : {}) }, undefined, await listRecordedPurges(tx.executeRaw.bind(tx)));
  }
  const key = `${sourceId}:${row.request_id}`;
  purgeContext.delete(key);
  const allVerifiedFactIds = derivedScrub.tombstonedFactIds.length ? [...new Set([...factIds, ...derivedScrub.tombstonedFactIds])] : factIds;
  purgeContext.set(key, { needles, reasons, factIds: allVerifiedFactIds, pageId: page.id, paths, segmentShas: shas.slice(0, 4096), segmentClaims, ledgerClaims: inventory.claims, ledger, ...(heldDerivedPages.length ? { heldDerivedPages } : {}) });
  while (purgeContext.size > PURGE_CONTEXT_LIMIT) purgeContext.delete(purgeContext.keys().next().value!);
  return outcome;
}

/**
 * After commit: delete the files attached to the purged page from the storage and name those that stay, then build the
 * store-by-store receipt the fact purge returns: residuals first, every swept inventory store with a status.
 */
export async function finishPagePurge(ctx: Pick<OperationContext, 'engine' | 'config' | 'remote'>, result: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (result.status !== 'purged') return result;
  if (Array.isArray(result.kept_fact_ids)) {
    const { kept_fact_ids: ids, ...rest } = result;
    const kept = await describeKeptFacts(ctx.engine, ids as number[], ctx.remote);
    result = kept.length ? { ...rest, kept_facts: kept } : rest;
  }
  const { PAGE_PURGE_RECEIPT_NOTE, purgeCompletion, readPurgedFiles, savePurgedFiles, verifyPagePurge } = await import('../facts/purge-verify.ts'), { queuedWorkFinisher } = await import('../facts/purge.ts');
  const sourceId = String(result.source_id), slug = String(result.slug), key = `${sourceId}:${String(result.request_id)}`;
  // A same-id replay in this process returns what the purge call returned (blobs and verification are not re-run).
  const finished = purgeReceipts.get(key);
  if (finished) {
    const row = await ctx.engine.readDeletePageRequest(sourceId, String(result.request_id));
    return withPurgeAnswer({ ...result, ...finished }, row && await purgeCompletion(ctx.engine, row, { stores: finished.receipt.stores as StoreReport[] }));
  }
  const request = (await ctx.engine.readDeletePageRequest(sourceId, String(result.request_id)))?.id ?? null;
  await queuedWorkFinisher(ctx, false)(sourceId, request);
  const purge = (result.purge ?? {}) as Partial<SortedFiles> & { removed?: Record<string, number>; hidden_derived_pages?: HeldDerivedPagesNotice; hidden_derived_pages_compact?: CompactHeldDerivedPagesNotice };
  // A repeat in another process deletes nothing: a file at that path may be another page's now.
  let files = await readPurgedFiles(ctx.engine, request, purge);
  if (!files.tried) {
    files = { ...files, ...await settleDroppedFiles(ctx, sourceId, files.sorted) };
    if (request) await savePurgedFiles(ctx.engine, request, files);
  }
  const context = purgeContext.get(key) ?? null;
  const hiddenDerivedNotice = context?.heldDerivedPages?.length
    ? formatHeldDerivedPagesNotice(context.heldDerivedPages)
    : unpackCompactHeldDerivedPages(purge.hidden_derived_pages_compact) ?? purge.hidden_derived_pages ?? null;
  const receipt = await verifyPagePurge(ctx.engine, { sourceId, slug, requestId: String(result.request_id), removed: purge.removed ?? {},
    blobsRemaining: files.left, filesKept: files.kept, context, hiddenDerivedPages: hiddenDerivedNotice });
  purgeContext.delete(key);
  const { hidden_derived_pages_compact: _compact, ...purgeRest } = purge;
  // `residuals` stays the delete_page prose string; the store-by-store receipt (same shape as purge_fact's) rides as `receipt`.
  const extra = { receipt, purge: { ...purgeRest, ...(hiddenDerivedNotice ? { hidden_derived_pages: hiddenDerivedNotice } : {}), blobs_deleted: files.sorted.blobs.length - files.left.length, blobs_remaining: files.left,
    blobs_kept: files.kept.stored, folder_files: files.kept.folder } };
  purgeReceipts.set(key, extra);
  while (purgeReceipts.size > PURGE_CONTEXT_LIMIT) purgeReceipts.delete(purgeReceipts.keys().next().value!);
  return withPurgeAnswer({ ...result, ...extra }, { ...receipt, next: (receipt.next as string[]).filter(step => step !== PAGE_PURGE_RECEIPT_NOTE) });
}

/** `status: purged` says what the database did; the rest of the answer says that the page is deleted, what is left, and the exit code of `--status`. */
function withPurgeAnswer(result: Record<string, unknown>, answer: Record<string, unknown> | null): Record<string, unknown> {
  if (!answer || answer.completion === undefined) return result;
  const own = answer.next as string[] | undefined ?? [];
  return { ...result, ...Object.fromEntries(['page_deleted', 'text_elsewhere', 'completion', 'exit_code', 'message', 'incomplete_reason', 'kept_files', 'waiting', 'last_commit', 'staged', 'not_checked'].filter(key => answer[key] !== undefined).map(key => [key, answer[key]])), ...(own.length ? { next: own } : {}) };
}

export const PAGE_PURGE_TOMBSTONES_SQL = 'SELECT content_hash,slug FROM page_purges WHERE source_id=$1 ORDER BY purged_at DESC LIMIT $2';
/** Prefetch for import screens: every page tombstone of a source, content hash -> slug (bounded). */
export async function readPagePurgeTombstones(engine: BrainEngine, sourceId: string, limit = 10_000): Promise<Map<string, string>> {
  const rows = await engine.executeRaw<{ content_hash: string; slug: string }>(PAGE_PURGE_TOMBSTONES_SQL, [sourceId, limit]);
  return new Map(rows.map(r => [r.content_hash, r.slug]));
}

export async function listPagePurges(ctx: OperationContext, p: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (ctx.remote !== false) throw hostOnly('gbrain pages purges list');
  const limit = Math.max(1, Math.min(1000, Number(p.limit ?? 100) || 100));
  const rows = await ctx.engine.executeRaw<{ source_id: string; slug: string; content_hash: string; request_id: string | null; purged_at: string }>(`SELECT source_id,slug,
      content_hash,request_id::text,purged_at FROM page_purges WHERE ($1::text IS NULL OR source_id=$1) ORDER BY purged_at DESC LIMIT $2`,
  [typeof p.source_id === 'string' ? p.source_id : null, limit]);
  return { purges: rows.map(r => ({ source_id: r.source_id, slug: r.slug, content_hash8: r.content_hash.slice(0, 8), request_id: r.request_id,
    purged_at: new Date(r.purged_at).toISOString() })), next: rows.length ? 'Clear one with gbrain pages unpurge <slug> [--source <id>].' : 'No page purge tombstones.' };
}

export interface UnpurgeScope { requestId?: string; contentHashes?: readonly string[] }

export async function unpurgePage(ctx: OperationContext, p: Record<string, unknown>, scope?: UnpurgeScope): Promise<Record<string, unknown>> {
  if (ctx.remote !== false) throw hostOnly('gbrain pages unpurge <slug>');
  const slug = typeof p.slug === 'string' ? p.slug : '';
  if (!slug) throw opError('invalid_params', 'unpurge needs a slug.', 'Pass the slug gbrain pages purges list shows.');
  const sourceId = typeof p.source_id === 'string' ? p.source_id : ctx.sourceId ?? 'default';
  const scoped = scope !== undefined;
  const hashes = scope?.contentHashes?.length ? [...scope.contentHashes] : null;
  let takenBack: string[] | null = [];
  const result = await ctx.engine.transaction(async tx => {
    const [source] = await tx.executeRaw<{ incarnation: string; kind: string | null }>("SELECT incarnation::text AS incarnation, config->>'kind' AS kind FROM sources WHERE id=$1 FOR UPDATE", [sourceId]);
    const cleared = await tx.executeRaw<{ request_id: string | null; by_request: boolean }>(
      `DELETE FROM page_purges WHERE source_id=$1 AND slug=$2
        AND (NOT $3::boolean
          OR ($4::uuid IS NOT NULL AND (request_id=$4::uuid OR request_id IN (SELECT id FROM persistence_requests WHERE source_id=$1 AND request_id=$4::uuid)))
          OR ($5::text[] IS NOT NULL AND content_hash=ANY($5::text[])))
      RETURNING request_id::text,
        ($4::uuid IS NOT NULL AND (request_id=$4::uuid OR request_id IN (SELECT id FROM persistence_requests WHERE source_id=$1 AND request_id=$4::uuid))) AS by_request`,
      [sourceId, slug, scoped, scope?.requestId ?? null, hashes],
    );
    const requests = [...new Set(cleared.filter(r => !scoped || r.by_request).map(r => r.request_id).filter((id): id is string => !!id))];
    takenBack = purgesToTakeBack(requests, scoped || !source ? null : { source_id: sourceId, source_incarnation: source.incarnation, slug });
    const facts = requests.length ? (await tx.executeRaw('DELETE FROM fact_purges WHERE source_id=$1 AND request_id=ANY($2::uuid[]) RETURNING 1', [sourceId, requests])).length : 0;
    const takes = requests.length ? (await tx.executeRaw('DELETE FROM take_purges WHERE source_id=$1 AND request_id=ANY($2::uuid[]) RETURNING 1', [sourceId, requests])).length : 0;
    const rederive = requests.length ? (await tx.executeRaw("DELETE FROM needs_rederive WHERE source_id=$1 AND derived_table='facts' AND request_id=ANY($2::uuid[]) RETURNING 1", [sourceId, requests])).length : 0;
    return { slug, source_id: sourceId, cleared: cleared.length, fact_tombstones_cleared: facts, take_tombstones_cleared: takes, rederive_marks_cleared: rederive,
      next: cleared.length ? `The next import of ${slug} with its old content is accepted (${source && isConnectorSourceKind(source.kind) ? readAllAgain(sourceId, source.kind, await readManagedMode(tx)) : `gbrain sync --source ${sourceId} --no-pull`}). Nothing was restored.` : `No purge tombstone is recorded for ${slug} in source ${sourceId}.` };
  });
  const noted = takenBack as string[] | null;
  if (noted === null ? result.cleared : noted.filter(request => !appendPurgeTakenBack(request)).length) {
    return { ...result, next: `${result.next} But the purge record at ${purgeMirrorPath()} could not be updated, so a restore from a backup older than the purge would delete the page again. Make it writable and run this command again.` };
  }
  return !result.cleared && noted?.length ? { ...result, next: `${result.next} The purge record still had its purge: that is now taken back. A restore from an older backup no longer deletes it.` } : result;
}

/**
 * Delete a purged page with its segment storage (Wave B, spec 11), in the caller's transaction: the segment texts its
 * manifests referenced go with it, and so do its stagings (one of a create has no page row to cascade from). So do the
 * texts its stagings recorded (page_body_staging_texts) that no manifest row references any more: a sweep that drops
 * a closed generation's rows keeps a text younger than the GC grace window, so the text a forget rewrite replaced is
 * no longer in the manifest after a later write's sweep (N14-5), and only the staging that wrote it still names it.
 * Stagings outlive that window (BODY_STAGING_HARD_MS), so the page's stagings name every such text. A text another
 * page still references stays, and so does one an unpublished write of another page staged or deduped onto (a create
 * holds its manifest rows in memory until it publishes): that write's copy, not this page's. The restore-time purge
 * replay deletes a page this way too.
 *
 * A text can outlive the staging that recorded it: another page's write that dedupes onto it refreshes its created_at
 * (stageSegmentTexts), so it stays younger than the grace window after this page's stagings expired. So, with
 * `claims` (the page's own claims, withdrawn ones included), every unreferenced text of the source holding one of them,
 * plain or as a facts-fence cell stores it (escapeFenceCell; the match purgeSegmentStorage uses), goes too.
 */
export async function deletePageWithSegments(tx: BrainEngine, sourceId: string, slug: string, pageId: number, claims: readonly string[] = [], sharedFacts?: readonly number[]):
  Promise<{ shas: string[]; page_body_manifest: number; page_body_stagings: number; page_segment_texts: number }> {
  const shas = (await tx.executeRaw<{ sha: string }>(`SELECT encode(sha256,'hex') AS sha FROM page_body_manifest WHERE page_id=$1
    UNION SELECT encode(r.sha256,'hex') FROM page_body_stagings s JOIN page_body_staging_texts r ON r.staging_id=s.id
      WHERE s.source_id=$2 AND (s.slug=$3 OR s.page_id=$1) AND r.source_id=$2`, [pageId, sourceId, slug])).map(r => r.sha);
  const manifest = (await tx.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM page_body_manifest WHERE page_id=$1', [pageId]))[0]?.n ?? 0;
  const stagings = (await tx.executeRaw('DELETE FROM page_body_stagings WHERE source_id=$1 AND (slug=$2 OR page_id=$3) RETURNING 1', [sourceId, slug, pageId])).length;
  await tx.deletePage(slug, { sourceId, sharedFacts });
  await scrubCapturedPages(tx, sourceId, [slug], [pageId]); // the delete's own capture image holds the page body (shadow write capture)
  const texts = shas.length ? (await tx.executeRaw(`DELETE FROM page_segment_texts t WHERE t.source_id=$1 AND t.sha256=ANY(SELECT decode(h,'hex') FROM unnest($2::text[]) AS h)
    AND NOT EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.source_id=t.source_id AND m.sha256=t.sha256) AND NOT ${stagingNeedsTextSql('t')} RETURNING 1`, [sourceId, shas])).length : 0;
  const forms = claimTextForms(claims), carrying: string[] = [];
  // #9743: sweep the unreferenced texts CLAIM_SWEEP_CHUNK_BYTES at a time in sha order, each text lowered once per
  // statement (MATERIALIZED) instead of once per claim form, so every statement fits the publication's statement_timeout.
  // Each statement picks its chunk after `cursor` and re-checks unreferenced and staging status, as the single sweep did;
  // every form batch re-runs on the same cursor, so each text meets every form.
  for (let cursor: string | null = forms.length ? '' : null; cursor !== null;) {
    let next: string | null = null;
    for (let at = 0; at < forms.length; at += CLAIM_FORMS_BATCH) {
      const [swept] = await tx.executeRaw<{ last: string | null; deleted: string[] }>(`WITH chunk AS MATERIALIZED (
          SELECT u.sha256 FROM (SELECT t.sha256, sum(t.byte_len) OVER (ORDER BY t.sha256) - t.byte_len AS before
            FROM (SELECT t.sha256, t.byte_len FROM page_segment_texts t WHERE t.source_id=$1 AND t.sha256 > decode($2,'hex')
              AND NOT EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.source_id=t.source_id AND m.sha256=t.sha256) ORDER BY t.sha256 LIMIT 4096) t) u
          WHERE u.before < $4),
        lowered AS MATERIALIZED (SELECT t.sha256, lower(convert_from(t.body,'UTF8')) AS body FROM page_segment_texts t
          WHERE t.source_id=$1 AND t.sha256 IN (SELECT sha256 FROM chunk)),
        gone AS (DELETE FROM page_segment_texts d WHERE d.source_id=$1
            AND d.sha256 IN (SELECT l.sha256 FROM lowered l WHERE EXISTS (SELECT 1 FROM unnest($3::text[]) AS n WHERE strpos(l.body,n)>0))
            AND NOT EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.source_id=d.source_id AND m.sha256=d.sha256) AND NOT ${stagingNeedsTextSql('d')}
          RETURNING d.sha256)
        SELECT (SELECT encode(sha256,'hex') FROM chunk ORDER BY sha256 DESC LIMIT 1) AS last, ARRAY(SELECT encode(sha256,'hex') FROM gone) AS deleted`,
        [sourceId, cursor, forms.slice(at, at + CLAIM_FORMS_BATCH), CLAIM_SWEEP_CHUNK_BYTES]);
      carrying.push(...(swept?.deleted ?? []));
      if (at === 0) next = swept?.last ?? null;
    }
    cursor = next;
  }
  return { shas: [...shas, ...carrying], page_body_manifest: manifest, page_body_stagings: stagings, page_segment_texts: texts + carrying.length };
}

/** #13501: a cleanup leaves live pages made from the page alone, a purge of that one page doesn't. While such a purge waits for its turn, the cleanup leaves the page to it. */
async function assertNoOrderedPurgeWaits(tx: BrainEngine, row: WriteRequest): Promise<void> {
  const waiting = await tx.executeRaw(`SELECT 1 FROM persistence_requests WHERE state IN ('queued','deferred','running','recovering') AND id <> $1::uuid
    AND source_id = $2 AND page_id = $3 AND operation = 'delete_page' AND intent->>'purge' = 'true' AND intent->>'retention' IS DISTINCT FROM 'true' LIMIT 1`, [row.id, row.source_id, row.page_id]);
  if (!waiting.length) return;
  throw opError('revision_conflict', 'A purge of this page is already waiting, so this cleanup of deleted pages left the page to it.',
    `Page ${row.slug} in source ${row.source_id} has a waiting \`gbrain delete --purge\`, which erases it.`,
    { fix: readFix(`Inspect ${row.slug} in source ${row.source_id} (read-only).`, { argv: ['gbrain', 'pages', 'purge-deleted', '--dry-run', '--json'] }) });
}

/** #12022: hooks merged into `prepareDeletePageMutation` so derived entity pages B get effects, page locks, and post-commit projection rebuilds. */
export function deletePagePurgeHooks(engine: BrainEngine, row: WriteRequest, preparedPurge: PreparedPagePurge | null | undefined) {
  if (!preparedPurge) return {};
  return {
    ...((preparedPurge.derivedSlugs.length && row.worktree_id) || preparedPurge.automaticPhantomPageId !== undefined || preparedPurge.retention ? {
      validate: async (tx: BrainEngine) => {
        if (preparedPurge.derivedSlugs.length && row.worktree_id) await assertDerivedPurgeGitConsumers(tx, row.worktree_id);
        if (preparedPurge.automaticPhantomPageId !== undefined && await lockedPhantomTombstoneHasResidue(tx, preparedPurge.automaticPhantomPageId, row.source_id)) {
          throw Object.assign(
            opError('revision_conflict', 'This phantom-redirect tombstone holds unmoved data, so the automatic retention purge left it alone.',
              `Phantom-redirect tombstone ${row.slug} in source ${row.source_id} still holds unmoved data.`,
              { fix: readFix(`Inspect ${row.slug} in source ${row.source_id} (read-only).`, { argv: ['gbrain', 'pages', 'purge-deleted', '--dry-run', '--json'] }) }),
            { detail: PHANTOM_RESIDUE_HELD_CODE },
          );
        }
        if (preparedPurge.retention) await assertNoOrderedPurgeWaits(tx, row);
      },
    } : {}),
    ...(preparedPurge.derivedSlugs.length ? {
      afterEffects: (tx: BrainEngine) =>
        queueDerivedPurgeEffects(tx, row, preparedPurge.scrubbedDerived?.rewrittenPages ?? [], preparedPurge.retention, preparedPurge.scrubbedDerived?.strippedRows),
    } : {}),
    ...(!preparedPurge.retention || preparedPurge.derivedSlugs.length > 0 ? {
      afterCommit: async () => {
        if (!preparedPurge.retention) {
          appendPurgeCommitted(row.id);
          if (preparedPurge.crossDerivedKeys?.length) await markBeliefCommits(engine, [row.id]).catch(() => undefined);
        }
        if (preparedPurge.scrubbedDerived?.hasDerivationSweep) {
          await continueDerivationPurges(engine, row.source_id, { first: row.id, inline: true }).catch(() => undefined);
        }
        if (preparedPurge.scrubbedDerived?.rewrittenSlugs.length || preparedPurge.scrubbedDerived?.unsealedSlugs.length) {
          await rebuildScrubbedDerivedPages(engine, row.source_id, preparedPurge.scrubbedDerived.rewrittenSlugs, preparedPurge.scrubbedDerived.unsealedSlugs);
        }
        if (!row.worktree_id && !row.authority.databaseOnlyReason && preparedPurge.scrubbedDerived?.rewrittenPages.length) {
          if (!(await sourceMirrorReadOnly(engine, row.source_id))) {
            await mirrorScrubbedDerivedPagesToDisk(
              engine,
              row.source_id,
              preparedPurge.scrubbedDerived.rewrittenPages,
              preparedPurge.scrubbedDerived.scrubbedBySlug,
            ).catch(() => undefined);
          }
        }
      },
    } : {}),
    ...(preparedPurge.derivedSlugs.length || preparedPurge.crossDerivedKeys?.length ? {
      additionalPageKeys: [...preparedPurge.derivedSlugs.map(slug => ({ sourceId: row.source_id, slug })), ...(preparedPurge.crossDerivedKeys ?? [])],
    } : {}),
  };
}
