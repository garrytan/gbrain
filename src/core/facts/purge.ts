/**
 * `purge_fact` (#5575 Part C): remove a fact's text from every live store the
 * deletion inventory sweeps, block its return, and hand back a receipt that
 * lists residuals first.
 *
 * Purge is a separate owner-only operation, never a mode of the frozen
 * `forget` verb (MEMORY_VERBS_v1: forget expires, never deletes). It runs only
 * from the trusted local CLI on the brain host, directly or through the
 * resident owner's 0600 socket. Its journaled intent holds the fact id, the
 * claim fingerprint and the reason, never the claim text.
 *
 * One transaction, locking source -> counters -> requests -> page keys -> facts
 * (counters before pages, unlike a publication: persistence/protocol.ts): a text-free tombstone (fact_purges, take_purges), the
 * hidden derived rows (derivation_inputs -> needs_rederive), the deleted fact
 * and verbatim take rows, fence rows dropped from the stored page bodies and
 * from every page_versions snapshot, chunks deleted for rebuild, carried
 * request intents redacted, legacy query cache rows and the fact's P8 review
 * rows dropped. Post-commit effects rewrite the canonical file and commit it
 * as `gbrain: purge fact <hash8>`; verification then probes each store.
 */

import { dropKeptLinkedEntries, listKeptStatements, redactKeptClaims, redactSetAside, type KeptCopyRef, type KeptStatement } from '../persistence/kept-claims.ts';
import { SET_ASIDE } from '../set-aside.ts';
import { closeKeptDerived } from '../persistence/kept-pages.ts';
import { assertPreviewNamed } from '../persistence/purge-params.ts';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { commandOnThisBrain } from '../agent-output.ts';
import { readFix } from '../ops/op-fix.ts';
import { faultPoint } from '../persistence/fault-points.ts';
import { scrubCapturedPages } from '../persistence/capture-scrub.ts';
import { contentHash, rowToPage } from '../utils.ts';
import { rewriteLiveSegmentedFences, rewriteSegmentedGeneration, segmentedBodyContains } from '../page-body/segment-rewrite.ts';
import { continueDerivationPurges, derivationPurgeState, recordDerivationPurge } from '../page-body/segment-derive.ts';
import { discoverWithdrawalTargets, withdrawalDiscoveryFailure } from './withdrawal-discovery.ts';
import { privateFactLostInput } from './private-fact-pages.ts';
import { ownPageSubjectSql, unbackedEntitySql, withdrawalCoversRowSql } from './withdrawal-schema.ts';
import { heldRowSaysWorld } from '../trust/fence-guard.ts';
import { dropPurgedFenceRows } from './purge-overlay.ts';
import { withdrawalFenceBlocks, withdrawalMatchBatches } from './withdrawal-overlay.ts';
import { parseTakesFence, TAKES_FENCE_BEGIN } from '../takes-fence.ts';
import { derivedRowsFrom, hideDerivedRows, type DerivationRef } from './derivation-inputs.ts';
import { initializeLocalPersistence, requestPrincipalForContext } from '../persistence/page-mutations.ts';
import { authorizeStoredRequest, submissionAuthority } from '../persistence/authority.ts';
import { admitWriteInTransaction, assertPageRequestIdentity, assertReplayIntent, completeWrite, getWriteRequest, intentDigest, lockCounters } from '../persistence/journal.ts';
import { assertPersistenceAccepting, persistenceConsumerConfig, startPersistenceConsumer } from '../persistence/service.ts';
import { declareDurablePersistence } from '../persistence/protocol.ts';
import { parseWriteRequestId } from '../persistence/preconditions.ts';
import { withCoordinatedWrite } from '../persistence/context.ts';
import { outcomeMarkerSql } from './audit-sources.ts';
import { requestAttribution } from '../persistence/attribution.ts';
import { isTerminal, principalKey, type WriteRequest } from '../persistence/model.ts';
import { retryWriteAdmission } from '../persistence/admission-retry.ts';
import { cancelRequestsHoldingStagings, findRequestsCarrying, findRequestsHoldingStagings, redactionCounterKeys, redactRequestIntents } from '../persistence/intent-redaction.ts';
import { withPageTierKept } from '../trust/fence-append.ts';
import { rebuildPendingPageProjections } from '../page-state/projections.ts';
import { buildSegmentedProjection } from '../page-body/projection.ts';
import { liveStagingSql, stagingNeedsTextSql } from '../page-body/schema.ts';
import { escapeFenceCell } from '../fence-shared.ts';
import { carriesClaimSql, claimNeedles, purgeCompletion, claimTexts, reasonNeedle, verifyFactPurge, type PurgeReceipt, type StoreCount } from './purge-verify.ts';
import { noteBelief, withBeliefBatch } from '../belief/ledger.ts';
import { markBeliefCommits } from '../belief/append.ts';
import { openPurgeCheck, recordPurgedFacts, sourceArgs, statesClaim } from './purge-places.ts';
import { assertPurgesReplayed } from '../belief/purge-gate.ts';
import { appendPurgeCommitted, appendPurgeIntent, readReplayOutcome } from '../belief/purge-mirror.ts';
import { createPageVersion } from '../page-state/versions.ts';
import { clearRebuildableCache } from '../persistence/rebuildable-cache.ts';
import { recordReasonTombstones, redactGitEffectReasons, scanPurgeTrailers } from './purge-reasons.ts';
import { clearReasonScanCache } from '../reason-trailers.ts';
import { sweepPeopleStores } from '../people/purge.ts';
import { discardAnswersOfClaim } from '../ai/batch/ledger.ts';
import { bumpWithdrawalVersion } from '../context/withdrawal-version.ts';
import { appendDerivedHidden, bumpPurgeEpoch, derivedBeliefTargets, derivedStreamRows, derivedStreamSlugs, redactCarryingFields, redactPurgedKeys, registerLiveCarriers, registerVersionCarriers, sourceHasBeliefEvents,
  type LedgerPurgeReport } from '../belief/purge.ts';
import { holdingSlugSql, isHoldingSlug } from '../facts-fence.ts';
import { deletePurgedMirroredTimelineEntries, hasQueuedPurgeWork, listMirroredEntryRecords, makePurgeWorkDue, listPurgeMirroredTimelineEntries, listRecordedPurges, lockTimelineForPurge, readCreatedTimes, readPageIdBySlug, refreshPurgedTimelinePageSearchVectors, type PurgeMirroredTimelineEntry } from '../engine-sql/facts-purge.ts';
import { withTrustKeep } from '../persistence/context.ts';

export const PURGE_OPERATION = 'purge_fact';
const PURGE_TERMINAL_RESERVATION = 64 * 1024;

export interface PurgeTarget {
  id: number; source_id: string; visibility: 'private' | 'world'; fact: string; entity_slug: string | null;
  source_markdown_slug: string | null; fact_hash: string; embedding: string | null; embedding_model: string | null;
}

/** The scope a purge covers: every same-fingerprint fact row in the source, visibility and subject. */
export interface PurgePlan {
  subject: string;
  /** The labels the claim is purged under: the fact's, or both when a private fact in scope lost a page it came from (privateFactLostInput), and for a private
   * fact when its repetition still stands as `world` in a page's text (heldRowSaysWorld) or its words were taken back for everyone too. */
  labels: Array<PurgeTarget['visibility']>;
  /** Of these, the ones only a repetition's text asks for. Under them a holding page loses the rows about the subject and about names without a page, not every row in these words. */
  added: Array<PurgeTarget['visibility']>;
  factIds: number[];
  takes: Array<{ id: number; page_id: number }>;
  /** Mirrored `timeline_entries` rows (`detail = 'fact_id=<id>'`) in this source owned by `factIds`. */
  mirroredTimeline?: PurgeMirroredTimelineEntry[];
  /** The trust proposals and write-gate receipts about those entries. */
  mirroredRecords?: { trust_proposals: string[]; write_gate_receipts: string[] };
  pages: Array<{ slug: string; page_id: number; revision: string }>;
  versions: number;
  requests: Awaited<ReturnType<typeof findRequestsCarrying>>;
  /** Live stagings whose staged segment texts or upload parts hold the claim (aborted by the purge). */
  stagings: string[];
  /** Unfinished requests whose `intent.body_ref` names one of `stagings` (cancelled with purged_content). */
  held: Awaited<ReturnType<typeof findRequestsHoldingStagings>>;
  derived: Awaited<ReturnType<typeof derivedRowsFrom>>;
  reviewRows: number;
  /** Per review table: rows naming the purged facts (all dropped by the purge). */
  review: Record<'decide_review_queue' | 'decide_review_proposals' | 'decide_proposals', number>;
  /** The stored statements this purge deletes, each with its text: what the dry run shows and `revision` binds. */
  statements: PurgeStatement[];
  /** Rows of a page's or kept copy's tables that go without a stored statement; shown and bound as well. */
  tableRows: PurgeStatement[];
  /** Ids of the owner's copies of deleted pages whose fences the purge edits. */
  keptCopies: KeptCopyRef[];
  /** A digest of the target set; a confirmation binds to it. */
  revision: string;
}

/** One stored statement a purge deletes. `about` is the entity it is keyed to, `page` and `row` the page table row that holds it, `date` its event or start date. */
export interface PurgeStatement { store: 'facts' | 'takes' | 'write_gate_holds' | 'take_proposals' | 'open_loops' | 'timeline_entries' | 'facts_table' | 'takes_table'
  | KeptStatement['store'] | 'kept_facts_table' | 'kept_takes_table'; id?: number; about?: string | null; page?: string | null; row?: number | null; date?: string | null; text: string }

/** What a purge's DELETE of one statement row returns, compared with the row the user confirmed. */
type GoneStatement = { id: number; about: string | null; date: string | null; text: string };

/** The refusal every route but the trusted local CLI gets (same envelope on stdio, HTTP and thin clients). */
export function purgeHostOnly(id: unknown): OperationError {
  const ref = typeof id === 'string' || typeof id === 'number' ? String(id) : '<fact-id>';
  return opError('trusted_local_only', 'purge_fact runs only from the trusted local CLI on the brain host, not over MCP.',
    `Ask the user to run \`gbrain forget ${ref} --purge\` on the brain host. It prints a dry-run receipt first and asks before removing anything. If that host has more than one brain, add --brain with this brain's id.`,
    { legacy_error: 'permission_denied', fix: { argv: ['gbrain', 'forget', ref, '--purge'], consent: ['destructive'], actor: 'user', requires_exclusive: false,
      why: 'Purge removes text from the brain and cannot be undone, so only the owner on the brain host may run it.' } });
}

function notFound(rawId: string, sourceId?: string): OperationError {
  return opError('fact_not_found', `No fact with id "${rawId}" in this source.`,
    'Ids come from remember or recall. A purged fact no longer exists; check an earlier purge by its request id with --status.',
    { fix: readFix('Lists recent facts with their ids, read-only.', { argv: ['gbrain', 'recall', '--json', ...sourceArgs(sourceId)] }) });
}

type DryRunOf = Pick<PurgeParams, 'rawId' | 'sourceId' | 'allSubjects'>;
const dryRunScope = (p: DryRunOf) => [...(p.allSubjects ? ['--all-subjects'] : []), ...sourceArgs(p.sourceId)];
const dryRunArgs = (p: DryRunOf) => ['gbrain', 'forget', p.rawId, '--purge', '--dry-run', ...dryRunScope(p)];
const dryRunFix = (p: DryRunOf, why: string) => readFix(why, { argv: [...dryRunArgs(p), '--json'] });

async function loadTarget(engine: BrainEngine, id: number, sourceId: string): Promise<PurgeTarget | null> {
  const [row] = await engine.executeRaw<PurgeTarget>(`SELECT id,source_id,visibility,fact,entity_slug,source_markdown_slug,
      gbrain_fact_fingerprint(fact) AS fact_hash,embedding::text AS embedding,embedding_model
    FROM facts WHERE id=$1 AND source_id=$2 AND NOT ${outcomeMarkerSql('facts')}`, [id, sourceId]);
  return row ? { ...row, id: Number(row.id) } : null;
}

/** @internal Work the cross-part staging scan does, for its bound test: parts visited and bytes read. Counts, not time. */
export const purgeStagingWork = { parts: 0, bytes: 0 };

const STAGING_PART_BATCH = 1000;

/**
 * Live stagings of the source whose upload parts hold `claim`'s exact bytes across a part boundary (a claim inside one
 * part is matched in SQL). Parts are walked in order per staging carrying the stream's last (claim bytes - 1) bytes,
 * and only each part's head and tail of that length are read, never a whole part.
 */
async function stagingsWithClaimAcrossParts(engine: BrainEngine, sourceId: string, claim: string): Promise<string[]> {
  const needle = Buffer.from(claim, 'utf8');
  const keep = needle.length - 1;
  if (keep < 1) return [];
  const hits = new Set<string>();
  let carry = Buffer.alloc(0);
  let previous: { id: string; part: number } = { id: '00000000-0000-0000-0000-000000000000', part: -1 };
  for (;;) {
    const parts = await engine.executeRaw<{ id: string; part_no: number; head: Uint8Array; tail: Uint8Array }>(`SELECT pt.staging_id::text AS id,pt.part_no,
        substring(pt.body from 1 for $2) AS head,substring(pt.body from greatest(1,octet_length(pt.body)-$2+1)) AS tail
      FROM page_body_staging_parts pt JOIN page_body_stagings s ON s.id=pt.staging_id
      WHERE s.source_id=$1 AND s.state IN ('open','sealed','prepared') AND (pt.staging_id,pt.part_no)>($3::uuid,$4::int)
      ORDER BY pt.staging_id,pt.part_no LIMIT ${STAGING_PART_BATCH}`, [sourceId, keep, previous.id, previous.part]);
    for (const part of parts) {
      const head = Buffer.from(part.head), tail = Buffer.from(part.tail);
      purgeStagingWork.parts++;
      purgeStagingWork.bytes += head.length + tail.length;
      if (part.id !== previous.id || Number(part.part_no) !== previous.part + 1) carry = Buffer.alloc(0);
      if (!hits.has(part.id) && carry.length && Buffer.concat([carry, head]).includes(needle)) hits.add(part.id);
      carry = Buffer.concat([carry, tail]).subarray(-keep);
      previous = { id: part.id, part: Number(part.part_no) };
    }
    if (parts.length < STAGING_PART_BATCH) break;
  }
  return [...hits];
}

/**
 * The live stagings of the source holding `claim` (aborted by a purge of it) and the unfinished requests that would
 * publish them. A live staging that recorded a text holding the claim, plain or as a fence cell (page_body_staging_texts:
 * a create holds its manifest rows in memory until it publishes), is one of them: the purge deletes that text and the
 * create refuses cleanly (body_staging_expired) instead of failing on the manifest's text foreign key.
 */
export async function stagingsHoldingClaim(engine: BrainEngine, sourceId: string, claim: string): Promise<Pick<PurgePlan, 'stagings' | 'held'>> {
  const stagings = [...new Set([...(await engine.executeRaw<{ id: string }>(`SELECT s.id::text AS id FROM page_body_stagings s
    WHERE s.source_id=$1 AND ((s.state IN ('open','sealed','prepared') AND (EXISTS (SELECT 1 FROM page_body_manifest m
        JOIN page_segment_texts t ON t.source_id=m.source_id AND t.sha256=m.sha256 WHERE m.staging_id=s.id AND strpos(lower(convert_from(t.body,'UTF8')),$2)>0)
      OR EXISTS (SELECT 1 FROM page_body_staging_parts pt WHERE pt.staging_id=s.id AND position(convert_to($3::text,'UTF8') in pt.body)>0)))
      OR (${liveStagingSql('s')} AND EXISTS (SELECT 1 FROM page_body_staging_texts r JOIN page_segment_texts t ON t.source_id=r.source_id AND t.sha256=r.sha256
        WHERE r.staging_id=s.id AND (strpos(lower(convert_from(t.body,'UTF8')),$2)>0 OR strpos(lower(convert_from(t.body,'UTF8')),$4)>0))))
    ORDER BY s.id`, [sourceId, claim.toLowerCase(), claim, escapeFenceCell(claim).toLowerCase()])).map(row => row.id),
  ...await stagingsWithClaimAcrossParts(engine, sourceId, claim)])].sort();
  return { stagings, held: await findRequestsHoldingStagings(engine, sourceId, stagings) };
}

/** See PurgePlan.labels. */
async function purgeLabels(engine: BrainEngine, target: PurgeTarget, subject: string): Promise<Pick<PurgePlan, 'labels' | 'added'>> {
  const scope = `f.source_id=$1 AND gbrain_fact_fingerprint(f.fact)=$2 AND ($3='*' OR f.entity_slug=$3 OR ${unbackedEntitySql('f')})`, params = [target.source_id, target.fact_hash, subject];
  if (await privateFactLostInput(engine, scope, params)) return { labels: ['private', 'world'], added: [] };
  if (target.visibility !== 'private') return { labels: [target.visibility], added: [] };
  const reached = (await engine.executeRaw<{ id: number; visibility: string; live: boolean; slug: string | null; fact: string; taken: boolean }>(`SELECT f.id,f.visibility,f.expired_at IS NULL AS live,f.source_markdown_slug AS slug,f.fact,
      f.expired_at IS NOT NULL AND EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=f.source_id AND w.visibility='world' AND w.fact_hash IN (gbrain_fact_fingerprint(f.fact),gbrain_fact_fingerprint_v1(f.fact)) AND ${withdrawalCoversRowSql('w', 'f')}) AS taken
    FROM facts f WHERE ${scope}`, params)).map(f => ({ ...f, id: Number(f.id) }));
  const taken = reached.some(f => f.id === target.id && f.taken) && !reached.some(f => f.live && f.visibility === 'world');
  return taken || await heldRowSaysWorld(engine, target.source_id, reached) ? { labels: ['private', 'world'], added: ['world'] } : { labels: ['private'], added: [] };
}

/** Read-only: everything a purge of `target` would touch. Inside the purge transaction it runs under the source lock. */
export async function planFactPurge(engine: BrainEngine, target: PurgeTarget, allSubjects: boolean): Promise<PurgePlan> {
  // GBRA-574 A1: a fact on an unbacked name key (no live page) purges source-wide, and every purge of the claim reaches such rows.
  const unbacked = !allSubjects && !!target.entity_slug && !target.entity_slug.includes('/') && (await engine.executeRaw(
    'SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL LIMIT 1', [target.source_id, target.entity_slug])).length === 0;
  const subject = allSubjects || unbacked ? '*' : target.entity_slug ?? '*';
  const { labels, added } = await purgeLabels(engine, target, subject);
  const factIds: number[] = [];
  for (const label of labels) factIds.push(...(await engine.planFactPurgeIds(target.source_id, label, target.fact_hash, subject)).map(f => Number(f.id)));
  factIds.sort((a, b) => a - b);
  const takes = (await engine.executeRaw<{ id: number; page_id: number }>(`SELECT DISTINCT k.id,k.page_id FROM takes k JOIN pages p ON p.id=k.page_id
    WHERE p.source_id=$1 AND (k.id IN (SELECT consolidated_into FROM facts WHERE id=ANY($2::bigint[]) AND consolidated_into IS NOT NULL)
      OR (gbrain_fact_fingerprint(k.claim)=$3 AND ($4='*' OR p.slug=$4))) ORDER BY k.id`,
  [target.source_id, factIds, target.fact_hash, subject])).map(t => ({ id: Number(t.id), page_id: Number(t.page_id) }));
  const discovered = await discoverWithdrawalTargets(engine, target.source_id,
    labels.map(visibility => ({ visibility, fact_hash: target.fact_hash, subject, claim: target.fact }))).catch(withdrawalDiscoveryFailure);
  const known = new Set(discovered.map(p => p.page_id));
  // The purge writes its tombstone for the page that holds each of these facts too, so what that page loses is planned with the rest.
  const holders = (await engine.executeRaw<{ page_id: number }>(`SELECT DISTINCT p.id AS page_id FROM facts f JOIN pages p ON p.source_id=f.source_id AND p.slug=f.source_markdown_slug
    WHERE f.id=ANY($1::bigint[]) AND ${ownPageSubjectSql('f')}`, [factIds])).map(row => Number(row.page_id));
  const extra = [...new Set([...takes.map(t => t.page_id), ...holders])].filter(id => !known.has(id));
  const otherPages = extra.length ? await engine.executeRaw<{ slug: string; page_id: number; revision: string }>(
    'SELECT slug,id AS page_id,knowledge_revision::text AS revision FROM pages WHERE source_id=$1 AND id=ANY($2::int[])', [target.source_id, extra]) : [];
  const pages = [...discovered, ...otherPages.map(p => ({ ...p, page_id: Number(p.page_id) }))].sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
  const [versions] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM page_versions v JOIN pages p ON p.id=v.page_id
    WHERE p.source_id=$1 AND (${carriesClaimSql('v', 2)} OR strpos(lower(v.change_reason),$2)>0 OR strpos(lower(v.change_reason),$4)>0
      OR (v.body_storage='segmented' AND ${SEGMENTED_VERSION_CARRIES}))`, [target.source_id, ...claimNeedles(target.fact), reasonNeedle(target.fact)]);
  const { stagings, held } = await stagingsHoldingClaim(engine, target.source_id, target.fact);
  // #6511 [R5]: a statement timeout of this unindexable substring search is deterministic on a large journal, not contention: the typed code, not a retry.
  const requests = await faultPoint('purge:carrying_lookup', { sourceId: target.source_id, operation: PURGE_OPERATION })
    .then(() => findRequestsCarrying(engine, target.source_id, target.fact, reasonNeedle(target.fact))).catch(error => {
    if ((error as { code?: unknown } | null)?.code !== '57014') throw error;
    throw opError('purge_lookup_timeout', 'This purge could not finish; nothing was purged. Do not assume the requested content was erased.',
      `The lookup of historical write requests carrying fact ${target.id} in source ${target.source_id} exceeded its statement budget while the purge was planned, so no plan was made and nothing was removed, tombstoned or redacted. `
      + 'Run the dry run again later (a smaller or compacted journal finishes it); if it times out again, report it with the persistence_request_indexes and persistence_request_growth entries of gbrain doctor --json.',
      { fix: readFix('Lists the request-table indexes and their state, read-only.', { argv: ['gbrain', 'repair', 'request-indexes', '--json'] }) });
  });
  const mirroredTimeline = await listPurgeMirroredTimelineEntries(engine.executeRaw.bind(engine), target.source_id, factIds);
  const mirroredRecords = await listMirroredEntryRecords(engine.executeRaw.bind(engine), target.source_id, mirroredTimeline.map(t => t.id));
  const inputs: DerivationRef[] = [
    ...factIds.map(id => ({ table: 'facts', id })),
    ...takes.map(t => ({ table: 'takes', id: t.id })),
    ...mirroredTimeline.map(t => ({ table: 'timeline_entries', id: t.id })),
  ];
  const derived = await derivedRowsFrom(engine, inputs);
  const [counts] = await engine.executeRaw<{ q: number; rp: number; dp: number; brain: string | null; incarnation: string }>(`SELECT
    (SELECT brain_id::text FROM persistence_brain WHERE singleton=1) AS brain,(SELECT incarnation::text FROM sources WHERE id=$1) AS incarnation,
    (SELECT count(*)::int FROM decide_review_queue WHERE source_id=$1 AND (a_ref=ANY($2::text[]) OR b_ref=ANY($2::text[]))) AS q,
    (SELECT count(*)::int FROM decide_review_proposals WHERE source_id=$1 AND (a_ref=ANY($2::text[]) OR b_ref=ANY($2::text[]))) AS rp,
    (SELECT count(*)::int FROM decide_proposals WHERE source_id=$1 AND (new_fact_id=ANY($3::bigint[]) OR old_fact_id=ANY($3::bigint[]))) AS dp`,
  [target.source_id, factIds.map(String), factIds]);
  const review = { decide_review_queue: Number(counts?.q ?? 0), decide_review_proposals: Number(counts?.rp ?? 0), decide_proposals: Number(counts?.dp ?? 0) };
  const kept = await listKeptStatements(engine, target.source_id, { text: target.fact, hash: target.fact_hash }, factIds);
  const statements: PurgeStatement[] = (await engine.executeRaw<PurgeStatement>(`SELECT 'facts' AS store,id,entity_slug AS about,source_markdown_slug AS page,row_num AS row,(valid_from AT TIME ZONE 'UTC')::date::text AS date,fact AS text,1 AS part
      FROM facts WHERE id=ANY($2::bigint[])
    UNION ALL SELECT 'takes',k.id,NULL,p.slug,k.row_num,k.since_date::text,k.claim,2 FROM takes k JOIN pages p ON p.id=k.page_id WHERE k.id=ANY($3::bigint[])
    UNION ALL SELECT 'write_gate_holds',id,payload->>'entity_slug',NULLIF(slug,''),NULL,NULL,COALESCE(payload->>'fact',payload->>'claim',''),3 FROM write_gate_holds
      WHERE source_id=$1 AND gbrain_fact_fingerprint(COALESCE(payload->>'fact',payload->>'claim',''))=$4
    UNION ALL SELECT 'take_proposals',id,NULL,page_slug,NULL,NULL,claim_text,4 FROM take_proposals WHERE source_id=$1 AND gbrain_fact_fingerprint(claim_text)=$4
    UNION ALL SELECT 'open_loops',id,counterparty_slug,page_slug,NULL,(due_at AT TIME ZONE 'UTC')::date::text,summary,5 FROM open_loops WHERE source_id=$1 AND fact_id=ANY($2::bigint[])
    UNION ALL SELECT 'timeline_entries',t.id,NULL,p.slug,NULL,t.date::text,t.summary,6 FROM timeline_entries t JOIN pages p ON p.id=t.page_id WHERE t.id=ANY($5::bigint[])
    ORDER BY part,id`, [target.source_id, factIds, takes.map(t => t.id), target.fact_hash, mirroredTimeline.map(t => t.id)]))
    .map(({ store, id, about, page, row, date, text }) => ({ store, id: Number(id), about, page, row: row === null ? null : Number(row), date, text }));
  statements.push(...kept.statements);
  const tableRows = await unstoredTableRows(engine, target, { subject, labels, added, factIds, pages, statements, keptCopies: kept.edited });
  // The brain and the source are part of what the user agreed to: another brain can hold the same ids and texts.
  const home = [counts?.brain, counts?.incarnation];
  const { createHash } = await import('node:crypto');
  const revision = createHash('sha256').update(JSON.stringify({ home, source: target.source_id, target: target.id, visibility: labels, subject, fact: target.fact_hash, factIds, takes: takes.map(t => t.id),
    // The table rows too: a purge of something else since the dry run can add to the ones that go with this one.
    statements: [...statements, ...tableRows].map(s => [s.store, s.id, s.about, s.page, s.row, s.date, s.text]),
    keptCopies: kept.edited, mirroredTimeline: mirroredTimeline.map(t => [t.id, t.rev]), mirroredRecords, review,
    pages: pages.map(p => [p.page_id, p.revision]), requests: requests.map(r => r.id), stagings })).digest('hex').slice(0, 16);
  return { subject, labels, added, factIds, takes, mirroredTimeline, mirroredRecords, pages, versions: Number(versions?.n ?? 0), requests, stagings, held, derived, statements, tableRows, keptCopies: kept.edited,
    reviewRows: review.decide_review_queue + review.decide_review_proposals + review.decide_proposals, review, revision };
}

/**
 * Rows of the facts and takes tables in the affected pages, and in the owner's copies of deleted ones, the purge drops that no planned row stands for: a line saved to the
 * page but not extracted yet, for example. A planned row stands for one table row, the one with its page, number, text
 * and, where the table gives them, its entity and date. The match is dropPurgedFenceRows' under the tombstones this purge writes,
 * and under earlier ones: a row an earlier purge left in a text it didn't touch goes when this purge edits that text.
 */
async function unstoredTableRows(engine: BrainEngine, target: PurgeTarget, plan: Pick<PurgePlan, 'subject' | 'labels' | 'added' | 'factIds' | 'pages' | 'statements' | 'keptCopies'>): Promise<PurgeStatement[]> {
  if (!plan.pages.length && !plan.keptCopies.length) return [];
  const planned = plan.statements.filter(s => ['facts', 'takes', 'kept_facts', 'kept_takes'].includes(s.store));
  const holding = new Set((await engine.executeRaw<{ slug: string }>(`SELECT DISTINCT f.source_markdown_slug AS slug FROM facts f
    WHERE f.id=ANY($1::bigint[]) AND ${ownPageSubjectSql('f')}`, [plan.factIds])).map(r => r.slug));
  const unbacked = async (names: string[]) => new Set((await engine.executeRaw<{ name: string }>(`SELECT n.entity_slug AS name FROM unnest($2::text[]) AS n(entity_slug) WHERE ${unbackedEntitySql('n', '$1')}`, [target.source_id, names])).map(r => r.name));
  const rows: PurgeStatement[] = [], earlier = new Set<PurgeStatement>();
  type TableRow = { rowNum: number; claim: string; visibility?: string };
  const same = (row: TableRow) => JSON.stringify([row.rowNum, row.claim, row.visibility]);
  const tableRows = (text: string) => {
    const table = text.includes(TAKES_FENCE_BEGIN) ? parseTakesFence(text) : null;
    return { facts: withdrawalFenceBlocks(text).flatMap(b => b.parsed.warnings.length ? [] : b.parsed.facts), takes: table && !table.warnings.length ? table.takes : [] };
  };
  const collect = async (page: string, text: string, copy?: number) => {
    const kept = copy === undefined ? '' as const : 'kept_' as const, id = copy === undefined ? {} : { id: copy };
    const inScope = plan.subject === '*' || plan.subject === page;
    const all = tableRows(text), left = await dropPurgedFenceRows(engine, target.source_id, text, page), stays = left === text ? all : tableRows(left);
    const reached = plan.added.length && isHoldingSlug(page) ? (await unbacked(all.facts.flatMap(f => f.entity ?? []))).add(plan.subject) : null;
    const goes = (kind: 'facts' | 'takes', row: TableRow) => stays !== all && !stays[kind].some(s => same(s) === same(row));
    const facts = all.facts.filter(f => ((inScope || holding.has(page) && !reached || reached?.has(f.entity ?? '') || holding.has(page) && !plan.added.some(label => label === f.visibility)) && plan.labels.some(label => label === f.visibility)) || goes('facts', f));
    const takes = all.takes.filter(t => inScope || goes('takes', t));
    const found: Array<[PurgeStatement, boolean]> = [...facts.map((f): [PurgeStatement, boolean] => [{ store: `${kept}facts_table` as const, ...id, about: f.entity ?? null, page, row: f.rowNum, date: f.validFrom || null, text: f.claim }, goes('facts', f)]),
      ...takes.map((t): [PurgeStatement, boolean] => [{ store: `${kept}takes_table` as const, ...id, about: null, page, row: t.rowNum, date: t.sinceDate || null, text: t.claim }, goes('takes', t)])];
    for (const [row, gone] of found) {
      const i = planned.findIndex(s => row.store === `${s.store}_table` && (copy === undefined || s.id === copy) && s.page === page && s.row === row.row && s.text === row.text
        && (!row.about || row.about === s.about) && (!row.date || s.date?.startsWith(row.date) === true));
      if (i >= 0) { planned.splice(i, 1); continue; }
      rows.push(row);
      if (gone) earlier.add(row);
    }
  };
  for (const page of await engine.executeRaw<{ id: number; slug: string; body_storage: string; compiled_truth: string | null; timeline: string | null }>(`SELECT id,slug,body_storage,
      CASE WHEN body_storage<>'segmented' THEN compiled_truth END AS compiled_truth,CASE WHEN body_storage<>'segmented' THEN timeline END AS timeline
    FROM pages WHERE source_id=$1 AND id=ANY($2::int[]) ORDER BY slug`, [target.source_id, plan.pages.map(p => p.page_id)])) {
    if (page.body_storage === 'segmented') await rewriteLiveSegmentedFences(engine, Number(page.id), async fence => { await collect(page.slug, fence); return fence; });
    else for (const text of [page.compiled_truth, page.timeline]) if (text) await collect(page.slug, text);
  }
  for (const copy of plan.keptCopies.length ? await engine.executeRaw<{ id: number; slug: string; compiled_truth: string | null; timeline: string | null }>(`SELECT k.id,k.slug,r.data->>'compiled_truth' AS compiled_truth,r.data->>'timeline' AS timeline
    FROM kept_pages k JOIN kept_page_rows r ON r.kept_id=k.id AND r.tbl='pages' WHERE k.id=ANY($1::bigint[]) ORDER BY k.id`, [plan.keptCopies.map(copy => copy.id)]) : []) {
    for (const text of [copy.compiled_truth, copy.timeline]) if (text) await collect(copy.slug, text, Number(copy.id));
  }
  const matched = new Set<number>();
  for (const batch of withdrawalMatchBatches(rows.map((r, i) => ({ i, claim: r.text })))) {
    for (const hit of await engine.executeRaw<{ i: number }>(`SELECT r.i FROM jsonb_to_recordset($1::text::jsonb) r(i int,claim text)
      WHERE gbrain_fact_fingerprint(r.claim)=$2`, [JSON.stringify(batch), target.fact_hash])) matched.add(Number(hit.i));
  }
  return rows.filter((row, i) => matched.has(i) || earlier.has(row));
}

/**
 * What the dry run shows the user before they agree: every statement the purge deletes and the pages it edits. A
 * statement with the target's exact text is marked `same_text` and not repeated; one that differs carries its text,
 * since a fingerprint ignores capitals and punctuation and it may state something else.
 */
async function purgePreview(engine: BrainEngine, target: PurgeTarget, plan: PurgePlan): Promise<{ would_delete: Array<Omit<PurgeStatement, 'text'> & { same_text: boolean; text?: string }>; would_edit_pages: string[]; would_edit_kept_copies: KeptCopyRef[]; would_stop_uploads: number }> {
  const statements = [...plan.statements, ...plan.tableRows];
  return { would_delete: statements.map(({ text, row, date, ...s }) => ({ ...s, ...(row == null ? {} : { row }), ...(date ? { date } : {}),
    same_text: text === target.fact, ...(text === target.fact ? {} : { text }) })), would_edit_pages: plan.pages.map(p => p.slug), would_edit_kept_copies: plan.keptCopies, would_stop_uploads: plan.stagings.length };
}

/** Refuse a purge whose targets are not the ones of the dry run the user confirmed. Thrown inside the transaction, so nothing is deleted. */
function changedSinceDryRun(p: PurgeParams): OperationError {
  return opError('revision_conflict', 'What this purge would remove changed since its dry run.',
    'Nothing was purged. Run the dry run again, show the user the new list, and confirm that one.',
    { fix: dryRunFix(p, 'Lists what the purge would delete now and prints the new revision, without changing anything.') });
}

/** The belief streams a fact purge batches: each purged fact's stream, the rewritten pages, and each derived row's stream. */
async function factPurgeStreams(tx: BrainEngine, sourceId: string, plan: PurgePlan): Promise<string[]> {
  const facts = await tx.executeRaw<{ slug: string }>(`SELECT DISTINCT COALESCE(source_markdown_slug, entity_slug) AS slug FROM facts
    WHERE id = ANY($1::bigint[]) AND COALESCE(source_markdown_slug, entity_slug) IS NOT NULL`, [plan.factIds]);
  const derived = await derivedStreamSlugs(tx, sourceId, plan.derived.rows);
  return [...new Set([...facts.map(f => f.slug), ...plan.pages.map(page => page.slug), ...derived.values()])].sort();
}

/** The ledger redaction's statement timeout refuses the whole purge with the typed code, as the journal lookup does (#6511). */
async function ledgerLookup<T>(fn: () => Promise<T>, factId: number, sourceId: string): Promise<T> {
  try { return await fn(); } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== '57014') throw error;
    throw opError('purge_lookup_timeout', 'This purge could not finish; nothing was purged. Do not assume the requested content was erased.',
      `The belief ledger's redaction scan for fact ${factId} in source ${sourceId} exceeded the purge transaction's statement budget, so the transaction rolled back and nothing was removed, tombstoned or redacted. `
      + 'Run the purge again with a new request id; if it times out again, report it with the belief_ledger_coverage entry of gbrain doctor --json.',
    { fix: readFix('Lists the request-table indexes and their state, read-only.', { argv: ['gbrain', 'repair', 'request-indexes', '--json'] }) });
  }
}

/** A statement timeout recording the derivation sweep refuses the whole purge with the typed code, as the ledger redaction does. */
async function derivationSweep(fn: () => Promise<void>, factId: number, sourceId: string): Promise<void> {
  try { return await fn(); } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== '57014') throw error;
    throw opError('purge_lookup_timeout', 'This purge could not finish; nothing was purged. Do not assume the requested content was erased.',
      `Recording the sweep of stored derivation results holding fact ${factId} in source ${sourceId} exceeded the purge transaction's statement budget, so the transaction rolled back and nothing was removed, tombstoned or redacted. `
      + 'Run the purge again with a new request id; if it times out again, report it with the output of gbrain doctor --json.',
    { fix: readFix('Reports the brain\'s health, read-only.', { argv: ['gbrain', 'doctor', '--json'] }) });
  }
}

/** Pages with a pending recovery record or an unfinished mirror refuse a purge, as effects refuse other writes. */
export async function assertNoPendingPublication(tx: BrainEngine, sourceId: string, pages: readonly { slug: string }[], ownRequest: string): Promise<void> {
  if (!pages.length) return;
  const [blocked] = await tx.executeRaw<{ request_id: string; slug: string; state: string }>(`SELECT r.request_id::text,r.slug,r.state FROM persistence_requests r
      WHERE r.source_id=$1 AND r.id<>$3::uuid AND r.slug=ANY($2::text[]) AND (r.recovery IS NOT NULL OR r.state IN ('queued','deferred','running','recovering'))
    UNION ALL SELECT r.request_id::text,COALESCE(t->>'slug',r.slug),e.state FROM persistence_effects e JOIN persistence_requests r ON r.id=e.request_id
      CROSS JOIN LATERAL jsonb_array_elements(COALESCE(e.data->'targets','[]'::jsonb)) t
      WHERE e.source_id=$1 AND e.request_id<>$3::uuid AND e.kind='withdrawal-mirror' AND (e.state<>'committed' OR e.recovery IS NOT NULL) AND t->>'slug'=ANY($2::text[])
    LIMIT 1`, [sourceId, pages.map(p => p.slug), ownRequest]);
  if (blocked) throw opError('purge_blocked_pending_recovery', 'A page this purge rewrites has a pending write or recovery, so nothing was purged.',
    `Request ${blocked.request_id} on ${blocked.slug} is ${blocked.state} or still recovering; its publication must finish first. Retry the purge with the same request id once it is final.`,
    { fix: { argv: ['gbrain', 'sources', 'writer', 'status', '--source', sourceId, '--json'], consent: [], actor: 'agent', requires_exclusive: false,
      why: 'Shows the source\'s pending and recovering writes, read-only.' } });
}

/** A segmented version (`v`) whose generation's segment texts hold the lowered claim `$2`. */
const SEGMENTED_VERSION_CARRIES = `EXISTS (SELECT 1 FROM page_body_manifest m JOIN page_segment_texts t ON t.source_id=m.source_id AND t.sha256=m.sha256
  WHERE m.page_id=v.page_id AND m.staging_id IS NULL AND m.gen_from<=v.body_generation AND (m.gen_to IS NULL OR m.gen_to>v.body_generation)
    AND strpos(lower(convert_from(t.body,'UTF8')),$2)>0)`;

/** What the body rewrites changed: slugs rewritten, segmented pages touched, and the segment texts they stopped referencing. */
interface BodyRewrites { rewritten: string[]; segmented: number[]; unsealed: string[]; replaced: Uint8Array[]; derivations: number }

/**
 * Drop purged rows from each affected page's stored body. Each page is versioned first (the rewrite advances its
 * revision), and `redactPageVersions` then redacts that version like every other one; a segmented page publishes a new
 * generation (spec 11), and its version of the old revision references that generation.
 */
export async function rewritePageBodies(
  tx: BrainEngine,
  sourceId: string,
  pages: readonly { slug: string; page_id: number }[],
  opts: { strip?: (slug: string, text: string) => Promise<string>; createVersion?: boolean } = {},
): Promise<BodyRewrites> {
  const out: BodyRewrites = { rewritten: [], segmented: [], unsealed: [], replaced: [], derivations: 0 };
  if (!pages.length) return out;
  const strip = opts.strip ?? ((slug: string, text: string) => dropPurgedFenceRows(tx, sourceId, text, slug));
  const shouldVersion = opts.createVersion !== false;
  const rows = await tx.executeRaw<Record<string, unknown>>(`SELECT p.*,COALESCE((SELECT jsonb_agg(t.tag ORDER BY t.tag) FROM tags t WHERE t.page_id=p.id),'[]'::jsonb) AS purge_tags
    FROM pages p WHERE p.source_id=$1 AND p.id=ANY($2::int[]) ORDER BY p.slug`, [sourceId, pages.map(p => p.page_id)]);
  for (const row of rows) {
    if (row.body_storage === 'segmented') {
      const slug = String(row.slug);
      out.segmented.push(Number(row.id));
      const preimage = shouldVersion ? await tx.readPageSnapshot(slug, { sourceId, includeDeleted: true }) : null;
      const done = await rewriteLiveSegmentedFences(tx, Number(row.id), fence => strip(slug, fence));
      if (!done) continue;
      // The version of the revision the flip moved off references the new generation: that is the revision's body as a
      // reader sees it under this purge's tombstone, as the inline preimage is read, so no generation holding the claim stays pinned.
      if (preimage) await createPageVersion(tx, slug, sourceId, preimage);
      out.rewritten.push(slug);
      out.replaced.push(...done.replaced);
      out.derivations += done.derivations;
      if (!done.sealed) out.unsealed.push(slug);
      continue;
    }
    const page = rowToPage(row);
    const compiled = await strip(page.slug, page.compiled_truth);
    const timeline = await strip(page.slug, page.timeline ?? '');
    if (compiled === page.compiled_truth && timeline === (page.timeline ?? '')) continue;
    const preimage = shouldVersion ? await tx.readPageSnapshot(page.slug, { sourceId, includeDeleted: true }) : null;
    if (preimage) await createPageVersion(tx, page.slug, sourceId, preimage);
    const hash = contentHash({ ...page, compiled_truth: compiled, timeline, tags: row.purge_tags as string[] });
    // #5575 ENG-1: dropping a fence row is a gbrain-managed fence edit, not authorship: the page keeps its tier and origin.
    await withPageTierKept(tx, { sourceId, slug: page.slug }, () => tx.executeRaw(`UPDATE pages SET compiled_truth=$3,timeline=$4,content_hash=$5,updated_at=now(),text_projection_revision=NULL,embedding_signature=NULL
      WHERE source_id=$1 AND id=$2`, [sourceId, page.id, compiled, timeline, hash]));
    out.rewritten.push(page.slug);
  }
  // The shadow write capture copied each affected page's old bodies, purged rows included: those copies go in this transaction (nothing without a
  // capture). Every affected page, rewritten or not: an earlier edit may have dropped the row from the live body while its old body stays captured.
  await scrubCapturedPages(tx, sourceId, pages.map(p => p.slug), pages.map(p => p.page_id));
  return out;
}

const VERSION_REDACTION_BATCH = 5000;

/**
 * The one reader and rewriter of inline saved-version bodies, for purge's redaction and the held-fact move
 * (fence-fact-append.ts heldRowsInVersions): the inline versions of source $1 matching `where` in keyset batches by id,
 * `edit` applied to each body part, and the version rewritten when either part changed, unless `write` is false (a
 * preview). `visit` sees each version's edited parts. `keepNullTimeline` (the held-row edit) writes a NULL timeline back as
 * NULL. Segmented versions are each caller's own pass.
 */
export async function rewriteVersionBodies<X extends object>(tx: BrainEngine,
  query: { columns?: string; where: string; params: (after: number) => unknown[]; lock?: boolean; keepNullTimeline?: boolean },
  edit: (text: string, slug: string) => Promise<string> | string,
  visit: (v: X & { id: number; slug: string }, edited: [string, string], changed: boolean) => void, write = true): Promise<void> {
  for (let after = 0; ;) {
    const rows = await tx.executeRaw<X & { id: number; slug: string; compiled_truth: string; timeline: string | null }>(`SELECT v.id,p.slug,v.compiled_truth,v.timeline${query.columns ? `,${query.columns}` : ''}
      FROM page_versions v JOIN pages p ON p.id=v.page_id
      WHERE p.source_id=$1 AND v.body_storage='inline' AND ${query.where}
      ORDER BY v.id LIMIT ${VERSION_REDACTION_BATCH}${query.lock ? ' FOR UPDATE OF v' : ''}`, query.params(after));
    if (!rows.length) break;
    after = Number(rows[rows.length - 1].id);
    for (const v of rows) {
      const compiled = await edit(v.compiled_truth, v.slug);
      const timeline = await edit(v.timeline ?? '', v.slug);
      const changed = compiled !== v.compiled_truth || timeline !== (v.timeline ?? '');
      if (changed && write) await tx.executeRaw('UPDATE page_versions SET compiled_truth=$2,timeline=$3 WHERE id=$1',
        [v.id, compiled, query.keepNullTimeline && v.timeline === null && timeline === '' ? null : timeline]);
      visit(v, [compiled, timeline], changed);
    }
    if (rows.length < VERSION_REDACTION_BATCH) break;
  }
}

/** Redact the row from every retained snapshot that carries the claim; returns redacted and still-carrying (prose) counts. */
export async function redactPageVersions(
  tx: BrainEngine,
  sourceId: string,
  claim: string,
  pageIds: number[],
  opts: { scopedOnly?: boolean } = {},
): Promise<{ redacted: number; prose: Array<{ slug: string; version_id: number }>; segmentedPages: number[]; replaced: Uint8Array[] }> {
  const [needle, escaped] = claimNeedles(claim);
  const scopedOnly = opts.scopedOnly === true;
  // GBRA-217 (A7): a change reason quoting the claim, on inline and segmented snapshots alike, wherever its page is (scoped to pageIds when scopedOnly).
  const reasons = new Set((await tx.executeRaw<{ id: number }>(`UPDATE page_versions v SET change_reason = '[purged]' FROM pages p
    WHERE p.id = v.page_id AND p.source_id = $1 AND ($4::int[] IS NULL OR v.page_id = ANY($4::int[]))
      AND (strpos(lower(v.change_reason), $2) > 0 OR strpos(lower(v.change_reason), $3) > 0) RETURNING v.id`,
    [sourceId, needle, reasonNeedle(claim), scopedOnly ? pageIds : null])).map(row => Number(row.id)));
  let redacted = reasons.size;
  const prose: Array<{ slug: string; version_id: number }> = [];
  await rewriteVersionBodies<{ metadata: boolean }>(tx, {
    columns: `
        (strpos(lower(COALESCE(v.title,'')),$4)>0 OR strpos(lower(COALESCE(v.frontmatter::text,'')),$5)>0) AS metadata`,
    where: scopedOnly ? `v.id>$3 AND v.page_id=ANY($2::int[])` : `v.id>$3 AND (v.page_id=ANY($2::int[]) OR ${carriesClaimSql('v', 4)})`,
    params: after => [sourceId, pageIds, after, needle, escaped],
  }, (text, slug) => dropPurgedFenceRows(tx, sourceId, text, slug), (v, [compiled, timeline], changed) => {
    if (changed && !reasons.has(Number(v.id))) redacted++;
    if (v.metadata || compiled.toLowerCase().includes(needle) || timeline.toLowerCase().includes(needle)) prose.push({ slug: v.slug, version_id: Number(v.id) });
  });
  // Wave B (spec 11): a segmented version references a generation; that generation is rebuilt with the rows dropped,
  // once per generation (versions sharing one share its rebuild and its prose probe), in the same keyset batches.
  const carries = new Map<string, boolean>();
  const segmentedPages = new Set<number>();
  const replaced: Uint8Array[] = [];
  for (let after = 0; ;) {
    const segmented = await tx.executeRaw<{ id: number; page_id: number; generation: number; slug: string; title: string; type: string;
      frontmatter: Record<string, unknown>; tags: string[] | null }>(
      scopedOnly
        ? `SELECT v.id,v.page_id,v.body_generation AS generation,p.slug,v.title,v.type,v.frontmatter,v.tags
      FROM page_versions v JOIN pages p ON p.id=v.page_id
      WHERE p.source_id=$1 AND v.body_storage='segmented' AND v.id>$3 AND v.page_id=ANY($2::int[])
      ORDER BY v.id LIMIT ${VERSION_REDACTION_BATCH}`
        : `SELECT v.id,v.page_id,v.body_generation AS generation,p.slug,v.title,v.type,v.frontmatter,v.tags
      FROM page_versions v JOIN pages p ON p.id=v.page_id
      WHERE p.source_id=$1 AND v.body_storage='segmented' AND v.id>$4 AND (v.page_id=ANY($3::int[]) OR ${SEGMENTED_VERSION_CARRIES})
      ORDER BY v.id LIMIT ${VERSION_REDACTION_BATCH}`,
      scopedOnly ? [sourceId, pageIds, after] : [sourceId, needle, pageIds, after],
    );
    if (!segmented.length) break;
    after = Number(segmented[segmented.length - 1].id);
    for (const v of segmented) {
      const pageId = Number(v.page_id), generation = Number(v.generation), key = `${pageId}:${generation}`;
      segmentedPages.add(pageId);
      if (!carries.has(key)) {
        const shas = await rewriteSegmentedGeneration(tx, pageId, generation, fence => dropPurgedFenceRows(tx, sourceId, fence, v.slug),
          { title: v.title, type: v.type, frontmatter: v.frontmatter ?? {}, tags: v.tags ?? [] });
        if (shas) { redacted++; replaced.push(...shas); }
        carries.set(key, await segmentedBodyContains(tx, pageId, sourceId, [claim], { generation }) === true);
      }
      if (carries.get(key)) prose.push({ slug: v.slug, version_id: Number(v.id) });
    }
    if (segmented.length < VERSION_REDACTION_BATCH) break;
  }
  return { redacted, prose, segmentedPages: [...segmentedPages], replaced };
}

/**
 * Wave B (spec 11), after the body and version rewrites: stagings holding the claim are aborted (their upload parts
 * deleted, requests that reference them cancelled with purged_content), closed manifest rows outside every GC root
 * go, and every segment text the rewrites replaced, or that still holds the claim (plain, or as a fence cell stores it:
 * escapeFenceCell, the forms stagingsHoldingClaim matches), is deleted once nothing references it, in this transaction
 * (purge never waits for GC). A live staging that recorded such a text was aborted
 * by the plan (`stagingsHoldingClaim`), so no write in flight still needs it. The restore-time purge replay runs it too.
 */
export async function purgeSegmentStorage(tx: BrainEngine, sourceId: string, claim: string, plan: Pick<PurgePlan, 'stagings' | 'held'>, pageIds: number[],
  replaced: Uint8Array[], ownRequest: string, opts: { scopedOnly?: boolean } = {}):
  Promise<{ texts: number; stagings: number; parts: number; cancelled: number }> {
  const scopedOnly = opts.scopedOnly === true;
  const cancelled = await cancelRequestsHoldingStagings(tx, plan.held, ownRequest);
  let parts = 0;
  const staged: number[] = [];
  if (plan.stagings.length) {
    staged.push(...(await tx.executeRaw<{ page_id: number | null }>(`UPDATE page_body_stagings SET state='aborted',updated_at=now()
      WHERE id=ANY($1::uuid[]) AND state<>'committed' RETURNING page_id`, [plan.stagings])).flatMap(row => row.page_id === null ? [] : [Number(row.page_id)]));
    parts = (await tx.executeRaw('DELETE FROM page_body_staging_parts WHERE staging_id=ANY($1::uuid[]) RETURNING 1', [plan.stagings])).length;
  }
  for (const pageId of new Set([...pageIds, ...staged])) await tx.sweepSegments({ pageId });
  // The cached view digests (sizes and sha256 of a read view) of the rewritten bodies describe pre-purge text.
  if (pageIds.length) await tx.executeRaw('DELETE FROM page_view_digests WHERE page_id=ANY($1::int[])', [pageIds]);
  const replacedHex = replaced.map(sha => Buffer.from(sha).toString('hex'));
  const texts = scopedOnly && !replacedHex.length
    ? 0
    : (await tx.executeRaw(
      scopedOnly
        ? `DELETE FROM page_segment_texts d WHERE (d.source_id,d.sha256) IN (SELECT t.source_id,t.sha256 FROM page_segment_texts t
          WHERE t.source_id=$1 AND NOT EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.source_id=t.source_id AND m.sha256=t.sha256)
            AND NOT ${stagingNeedsTextSql('t')} OFFSET 0)
        AND d.sha256=ANY(SELECT decode(h,'hex') FROM unnest($2::text[]) AS h) RETURNING 1`
        : `DELETE FROM page_segment_texts d WHERE (d.source_id,d.sha256) IN (SELECT t.source_id,t.sha256 FROM page_segment_texts t
        WHERE t.source_id=$1 AND NOT EXISTS (SELECT 1 FROM page_body_manifest m WHERE m.source_id=t.source_id AND m.sha256=t.sha256)
          AND NOT ${stagingNeedsTextSql('t')} OFFSET 0)
      AND (d.sha256=ANY(SELECT decode(h,'hex') FROM unnest($2::text[]) AS h) OR strpos(lower(convert_from(d.body,'UTF8')),$3)>0
        OR strpos(lower(convert_from(d.body,'UTF8')),$4)>0) RETURNING 1`,
      scopedOnly ? [sourceId, replacedHex] : [sourceId, replacedHex, claim.toLowerCase(), escapeFenceCell(claim).toLowerCase()],
    )).length;
  return { texts, stagings: plan.stagings.length, parts, cancelled };
}

interface PurgeParams { id: number; rawId: string; sourceId: string; reason: string | null; allSubjects: boolean; requestId: string; reasonScanLimit?: number }

function parseParams(ctx: OperationContext, params: Record<string, unknown>): PurgeParams {
  const rawId = String(params.id ?? '').trim();
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) throw notFound(rawId);
  const reason = typeof params.reason === 'string' && params.reason.trim() ? params.reason.trim().slice(0, 200) : null;
  const limit = params.reason_scan_limit === undefined ? undefined : Number(params.reason_scan_limit);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) throw opError('invalid_params', 'reason_scan_limit must be a positive whole number.', 'Pass the number of newest commits to check, or omit it.');
  return { id, rawId, reason, allSubjects: params.all_subjects === true,
    sourceId: typeof params.source_id === 'string' ? params.source_id : ctx.sourceId ?? 'default',
    requestId: parseWriteRequestId(params.request_id) ?? randomUUID(), ...(limit !== undefined ? { reasonScanLimit: limit } : {}) };
}

/** `--match`: candidate facts for a text, so the owner picks an id (purge always needs a ref). Owner-only output. */
async function matchCandidates(engine: BrainEngine, sourceId: string, text: string): Promise<Record<string, unknown>> {
  const rows = await engine.executeRaw<{ id: number; entity_slug: string | null; visibility: string; expired: boolean; fact: string }>(`SELECT id,entity_slug,visibility,
    expired_at IS NOT NULL AS expired,left(fact,160) AS fact FROM facts WHERE source_id=$1 AND (strpos(lower(fact),lower($2))>0 OR strpos(lower(COALESCE(context,'')),lower($2))>0) ORDER BY id LIMIT 25`, [sourceId, text]);
  return { action: 'purge_fact', match: true, candidates: rows.map(r => ({ ...r, id: Number(r.id) })),
    next: rows.length ? `Pick one id and run gbrain forget <id> --purge${sourceArgs(sourceId).map(a => ` ${a}`).join('')}; --match never purges.` : 'No fact in this source contains that text.' };
}

/**
 * `--status`: the stored receipt and the current completion of an earlier purge request. Never re-reads claim text. With
 * `--match` it searches every place for the claim the owner supplies again (it is not kept). With `--continue` it first
 * continues the request's derivation sweep (a stalled one is tried again), then the source's others, and finishes queued
 * work; it deletes no attached file. `dryRun` only looks.
 */
async function purgeStatus(ctx: OperationContext, requestId: string, opts: { resume: boolean; dryRun: boolean; text?: string }, finishQueued: FinishQueued): Promise<Record<string, unknown>> {
  const principal = await requestPrincipalForContext(ctx).catch((error: unknown) => {
    if (opts.dryRun && error instanceof OperationError && error.code === 'writer_registration_required') return null;
    throw error;
  });
  // A preview registers no writer, and without one this installation has purged nothing.
  if (!principal) return { dry_run: true, action: PURGE_OPERATION, status: true, request_id: requestId, would_continue: false, message: 'Nothing was purged from this installation yet.' };
  const row = await getWriteRequest(ctx.engine, principal, requestId);
  const isPagePurge = row?.operation === 'delete_page' && (row.intent?.purge === true || row.outcome?.status === 'purged');
  if (!row || (row.operation !== PURGE_OPERATION && !isPagePurge)) throw opError('not_found', `No purge request ${requestId} for this caller.`,
    'Pass the --request-id a purge printed. Status reads only purges this CLI submitted.');
  if (opts.resume && !opts.dryRun && row.state === 'committed') {
    await continueDerivationPurges(ctx.engine, row.source_id, { first: row.id, retry: row.id });
    const effects = await ctx.engine.listPurgeEffects(row.id);
    if (effects.some(e => e.state === 'failed')) await (await import('../persistence/effect-retry.ts')).retryParkedEffects(ctx.engine, row.source_id, row.request_id, false, { internalId: row.id });
    await makePurgeWorkDue(ctx.engine.executeRaw.bind(ctx.engine), row.source_id, row.id);
    await finishQueued(row.source_id, row.id);
  }
  return { ...(row.outcome ?? {}), request_id: row.request_id, state: row.state, ...await purgeCompletion(ctx.engine, row, undefined, opts.text === undefined ? undefined : { text: opts.text, keep: !opts.dryRun }),
    ...(opts.dryRun ? { dry_run: true, would_continue: opts.resume } : {}) };
}

type FinishQueued = (sourceId: string, request: string | null) => Promise<void>;
/**
 * Works through the queued work of this source's purges (up to 5 s), or of one request (up to 10 s), as a write does. The
 * command line and the resident process it may reach both wait here, so a purge ends with the same work done either way.
 */
export function queuedWorkFinisher(ctx: Pick<OperationContext, 'engine' | 'config'>, startWorker: boolean): FinishQueued {
  return async (sourceId, request) => {
    const config = persistenceConsumerConfig(ctx.engine) ?? (startWorker ? ctx.config : undefined);
    const queued = () => hasQueuedPurgeWork(ctx.engine.executeRaw.bind(ctx.engine), sourceId, request);
    if (!config || !await queued()) return;
    startPersistenceConsumer(ctx.engine, config).wake(true);
    for (const until = Date.now() + (request === null ? 5_000 : 10_000); Date.now() < until && await queued();) await new Promise(resolve => setTimeout(resolve, 100));
  };
}

export function purgeConfirmToken(target: Pick<PurgeTarget, 'fact_hash'>): string { return target.fact_hash.slice(0, 8); }

/**
 * The purge_fact handler. `dry_run` (or ctx.dryRun) returns the receipt with
 * would-remove counts and the confirmation token; a real run needs
 * `confirm` equal to that token (the fingerprint's first 8 hex), and the
 * `expected_revision` of the dry run the user saw, which must still match.
 */
export async function submitPurgeFactMutation(ctx: OperationContext, params: Record<string, unknown>, opts: {
  /** The command line sets it: with no resident process, nothing else does queued work. */
  startWorker?: boolean } = {}): Promise<Record<string, unknown>> {
  if (ctx.remote !== false) throw purgeHostOnly(params.id);
  assertPersistenceAccepting(ctx.engine);
  const finishQueued = queuedWorkFinisher(ctx, opts.startWorker === true);
  const dryRun = ctx.dryRun === true || params.dry_run === true;
  if (params.status === true) {
    const requestId = parseWriteRequestId(params.request_id);
    if (!requestId) throw opError('invalid_params', '--status needs --request-id.', 'Pass the request id the purge printed with --request-id, together with --status.');
    if (!dryRun) await initializeLocalPersistence(ctx);
    return purgeStatus(ctx, requestId, { resume: params.continue === true, dryRun, ...(typeof params.match === 'string' ? { text: params.match } : {}) }, finishQueued);
  }
  const sourceIdForMatch = typeof params.source_id === 'string' ? params.source_id : ctx.sourceId ?? 'default';
  if (typeof params.match === 'string') return matchCandidates(ctx.engine, sourceIdForMatch, params.match);
  const p = parseParams(ctx, params);
  const callerIntent = { id: p.rawId, reason: p.reason, all_subjects: p.allSubjects };
  // Kept beside `callerIntent`, whose digest an earlier version's requests have without them. A repeat may leave the revision out.
  const confirmed = { expected_revision: typeof params.expected_revision === 'string' ? params.expected_revision : null, vacuum: params.vacuum === true };
  const assertSameRequest = (prior: WriteRequest): void => {
    const sent = prior.intent as Partial<typeof confirmed> | null, same = !sent || !('expected_revision' in sent) || (confirmed.expected_revision === null || sent.expected_revision === confirmed.expected_revision) && sent.vacuum === confirmed.vacuum;
    assertReplayIntent(prior, same ? intentDigest({ operation: PURGE_OPERATION, sourceId: p.sourceId, slug: prior.slug, callerIntent }) : '');
  };
  /** The purge's result now, as `--status` gives it. It may finish that request's own recorded cleanup, and touches no other purge's. */
  const repeated = async (prior: WriteRequest): Promise<Record<string, unknown>> => {
    if (prior.state === 'committed') {
      await continueDerivationPurges(ctx.engine, prior.source_id, { first: prior.id, only: true });
      await finishQueued(prior.source_id, prior.id);
    }
    const out: Record<string, unknown> = { ...(prior.outcome ?? {}), request_id: prior.request_id, state: prior.state, replayed: true, ...await purgeCompletion(ctx.engine, prior) };
    const meta = (prior.outcome as { purge?: { subject?: string; visibility?: string; labels?: string[] } } | null)?.purge;
    return ctx.remote === false && prior.state === 'committed' && meta && (meta.labels ?? [meta.visibility]).includes('world')
      ? attachPurgeStaleCompiledViews(ctx, prior.source_id, meta.subject ?? '*', prior.slug ? [prior.slug] : [], out) : out;
  };
  const principal = dryRun ? null : await (async () => {
    await initializeLocalPersistence(ctx);
    return requestPrincipalForContext(ctx);
  })();
  if (!dryRun) {
    if (!principal) throw new Error('unreachable');
    await assertPageRequestIdentity(ctx.engine, principal, p.requestId);
    const prior = await getWriteRequest(ctx.engine, principal, p.requestId);
    if (prior) {
      assertSameRequest(prior);
      return repeated(prior);
    }
    if (await readReplayOutcome(ctx.engine, p.requestId, p.sourceId) !== null) throw opError('idempotency_conflict', 'This request_id belongs to a purge that a restore already applied to this brain, so nothing was purged.',
      'Send a new request_id. A request_id names one purge, also in a brain restored from a backup.');
    await assertPurgesReplayed(ctx.engine);
  }
  const target = await loadTarget(ctx.engine, p.id, p.sourceId);
  if (!target) throw notFound(p.rawId, p.sourceId);
  if (p.reason && statesClaim(p.reason, claimTexts(target.fact))) throw opError('invalid_params', 'The reason states the fact itself, and a purge keeps its reason, so nothing was purged.', 'Say why the fact should go without repeating it, or leave --reason out.');
  const token = purgeConfirmToken(target);
  // An earlier purge's queued page file would refuse this one.
  if (!dryRun) await finishQueued(p.sourceId, null);
  const plan = await planFactPurge(ctx.engine, target, p.allSubjects);
  if (!dryRun && params.confirm !== token) throw opError('confirmation_required', 'Purge needs a confirmation bound to this fact.',
    `Run the dry run first (${commandOnThisBrain(...dryRunArgs(p).slice(1))}), review its receipt with the user, then confirm with the fact's token (the first 8 characters of its fingerprint).`,
    { fix: dryRunFix(p, 'Prints what the purge would remove and the confirmation token, without changing anything.') });
  if (!dryRun) assertPreviewNamed(params, p.rawId, dryRunScope(p));
  if (!dryRun) await (await import('../policy/saved-rules.ts')).guardRuleRemoval(ctx.engine, p.id);
  // GBRA-217 (A7) / #8634: run checkout/history trailer scan before issuing a dry-run confirmation receipt.
  const trailers = await scanPurgeTrailers(ctx.engine, { sourceId: p.sourceId, claim: target.fact, rawId: p.rawId, ...(p.reasonScanLimit ? { limit: p.reasonScanLimit } : {}) });
  if (dryRun) {
    const receipt = await verifyFactPurge(ctx.engine, { target, plan, dryRun: true });
    return { dry_run: true, action: 'purge_fact', request_id: p.requestId, confirm_token: token, expected_revision: plan.revision, ...await purgePreview(ctx.engine, target, plan), ...receipt };
  }
  if (!principal) throw new Error('unreachable');
  const { similarActiveAfterForget } = await import('./similar-active.ts');
  const similar = await similarActiveAfterForget(ctx.engine, { sourceId: p.sourceId, factId: p.id, remote: false, committed: true, semanticReview: false })
    .then(s => ({ ...s, candidates: s.candidates.filter(c => !plan.factIds.includes(Number(c.fact_id))) })).catch(() => null);

  let committedPlan = plan, earlier = false;
  let rewritten: string[] = [];
  let unsealed: string[] = [];
  let counts: StoreCount = {};
  let prose: Array<{ slug: string; version_id: number }> = [];
  let ledger = null as LedgerPurgeReport | null;
  let derivedHidden: Awaited<ReturnType<typeof hideDerivedRows>> = { hidden: {}, markedOnly: {} };
  const beliefReport = { appended: 0 };
  const row = await retryWriteAdmission(p.requestId, remaining => ctx.engine.transaction(async tx => {
    await declareDurablePersistence(tx, `${Math.min(2000, remaining)}ms`, '30s');
    const [source] = await tx.executeRaw<{ incarnation: string; archived: boolean }>('SELECT incarnation,archived FROM sources WHERE id=$1 FOR UPDATE', [p.sourceId]);
    if (!source || source.archived) throw opError('source_changed', 'The purge source is not active.', `Source ${p.sourceId} is archived or missing, so nothing was purged.`);
    const prior = await getWriteRequest(tx, principal, p.requestId);
    if (prior) {
      await authorizeStoredRequest(tx, prior, true);
      assertSameRequest(prior);
      earlier = true;
      return prior;
    }
    const current = await loadTarget(tx, p.id, p.sourceId);
    if (!current) throw notFound(p.rawId, p.sourceId);
    await (await import('../policy/saved-rules.ts')).assertNoSavedRuleReached(tx, p.id);
    committedPlan = await planFactPurge(tx, current, p.allSubjects);
    if (params.expected_revision !== committedPlan.revision) {
      throw changedSinceDryRun(p);
    }
    const slug = current.source_markdown_slug ?? current.entity_slug ?? 'memory/unattributed';
    await lockCounters(tx, ['brain', principalKey(principal), ...redactionCounterKeys([...committedPlan.requests, ...committedPlan.held])]);
    const authority = await submissionAuthority({ ...ctx, engine: tx }, PURGE_OPERATION, p.sourceId, source.incarnation, slug);
    const admitted = await admitWriteInTransaction(tx, { principal, operation: PURGE_OPERATION, sourceId: p.sourceId, sourceIncarnation: source.incarnation,
      slug, requestId: p.requestId, callerIntent, intent: { ...callerIntent, ...confirmed, fact_hash: current.fact_hash }, authority, terminalReservation: PURGE_TERMINAL_RESERVATION + 80 * (committedPlan.factIds.length + committedPlan.takes.length) });
    if (isTerminal(admitted)) { earlier = true; return admitted; }
    return withCoordinatedWrite(tx, [p.sourceId], async () => {
      const plan = committedPlan, takeIds = plan.takes.map(t => t.id), subjectPage = await readPageIdBySlug(tx.executeRaw.bind(tx), p.sourceId, plan.subject);
      const named = { fact_ids: plan.factIds, take_ids: takeIds, created: await readCreatedTimes(tx.executeRaw.bind(tx), { facts: plan.factIds, takes: takeIds, pages: subjectPage === null ? [] : [subjectPage] }) };
      await assertNoPendingPublication(tx, p.sourceId, plan.pages, admitted.id);
      const effectReasons = await redactGitEffectReasons(tx, p.sourceId, current.fact);
      const reasonTombstones = await recordReasonTombstones(tx, { sourceId: p.sourceId, claim: current.fact, rawId: p.rawId, plan: trailers });
      const intents = await redactRequestIntents(tx, plan.requests, admitted.id, { needles: [current.fact, reasonNeedle(current.fact)] });
      const ledgerPresent = await sourceHasBeliefEvents(tx, p.sourceId);
      const streams = ledgerPresent ? await factPurgeStreams(tx, p.sourceId, plan) : [];
      const crossKeys = (await derivedStreamRows(tx, plan.derived.rows)).filter(r => r.sourceId !== p.sourceId).map(r => ({ sourceId: r.sourceId, slug: r.slug }));
      await tx.lockPageKeys([...[...new Set([...plan.pages.map(page => page.slug), ...(plan.mirroredTimeline ?? []).map(t => t.slug), ...streams])].map(slug => ({ sourceId: p.sourceId, slug })), ...crossKeys]);
      const epoch = await bumpPurgeEpoch(tx, p.sourceId);
      const derivedTargets = plan.derived.rows.length ? await ledgerLookup(() => derivedBeliefTargets(tx, p.sourceId, plan.derived.rows, { allSources: true }), current.id, p.sourceId) : [];
      const walk = plan.derived.truncated ? 'truncated' as const : 'complete' as const;
      const purgeCause = { purge_request: admitted.id, ...(walk === 'truncated' ? { derived_walk: walk } : {}) };
      await withBeliefBatch(tx, { sourceId: p.sourceId, slugs: streams, publicationId: admitted.id, op: PURGE_OPERATION, remote: false, cause: purgeCause, report: beliefReport }, async () => {
      noteBelief({ kind: 'purged', table: 'facts', ids: plan.factIds, request: admitted.id });
      noteBelief({ kind: 'purged', table: 'takes', ids: plan.takes.map(t => t.id), request: admitted.id });
      // Derived rows are hidden while their evidence still exists.
      const derived = await hideDerivedRows(tx, plan.derived.rows, { sourceId: p.sourceId, requestId: admitted.id, reason: `purge:${token}` });
      await tx.executeRaw(`INSERT INTO fact_purges(source_id,visibility,subject,fact_hash,request_id,actor,reason)
        SELECT $1,label,$3,$4,$5::uuid,$6,$7 FROM unnest($2::text[]) AS label ON CONFLICT DO NOTHING`,
      [p.sourceId, plan.labels, plan.subject, current.fact_hash, admitted.id, `${principal.kind}:${principal.id}`, p.reason]);
      // GST-2492: a fact held on a page for another entity (ownPageSubjectSql) is purged from that page as well. A holding
      // page isn't under an added label, or what is told of somebody else in the same words would go too: its rows name whom they are about.
      if (plan.subject !== '*') await tx.executeRaw(`INSERT INTO fact_purges(source_id,visibility,subject,fact_hash,request_id,actor,reason)
        SELECT DISTINCT $1::text,label,f.source_markdown_slug,$3::text,$4::uuid,$5::text,$6::text FROM facts f CROSS JOIN unnest($2::text[]) AS label
          WHERE f.id=ANY($7::bigint[]) AND f.source_id=$1 AND ${ownPageSubjectSql('f')} AND NOT (label=ANY($8::text[]) AND ${holdingSlugSql('f.source_markdown_slug')}) ON CONFLICT DO NOTHING`,
      [p.sourceId, plan.labels, current.fact_hash, admitted.id, `${principal.kind}:${principal.id}`, p.reason, plan.factIds, plan.added]);
      await tx.executeRaw(`INSERT INTO take_purges(source_id,subject,claim_hash,request_id) VALUES ($1,$2,$3,$4::uuid) ON CONFLICT DO NOTHING`,
        [p.sourceId, plan.subject, current.fact_hash, admitted.id]);
      const takes = plan.takes.length ? (await tx.executeRaw('DELETE FROM takes WHERE id=ANY($1::bigint[]) RETURNING id', [plan.takes.map(t => t.id)])).length : 0;
      const ids = plan.factIds;
      const review = (await tx.executeRaw(`DELETE FROM decide_review_queue WHERE source_id=$1 AND (a_ref=ANY($2::text[]) OR b_ref=ANY($2::text[])) RETURNING 1`, [p.sourceId, ids.map(String)])).length
        + (await tx.executeRaw(`DELETE FROM decide_review_proposals WHERE source_id=$1 AND (a_ref=ANY($2::text[]) OR b_ref=ANY($2::text[])) RETURNING 1`, [p.sourceId, ids.map(String)])).length
        + (await tx.executeRaw(`DELETE FROM decide_proposals WHERE source_id=$1 AND (new_fact_id=ANY($2::bigint[]) OR old_fact_id=ANY($2::bigint[])) RETURNING 1`, [p.sourceId, ids])).length
        + (await tx.executeRaw(`DELETE FROM trust_proposals WHERE source_id=$1 AND ((target_table='facts' AND target_id=ANY($2::bigint[])) OR (related_table='facts' AND related_id=ANY($2::bigint[]))
            OR (target_table='takes' AND target_id=ANY($3::bigint[])) OR (related_table='takes' AND related_id=ANY($3::bigint[]))) RETURNING 1`, [p.sourceId, ids, plan.takes.map(t => t.id)])).length;
      const loopRows = await tx.executeRaw<GoneStatement>(`DELETE FROM open_loops WHERE source_id=$1 AND fact_id=ANY($2::bigint[])
        RETURNING id,counterparty_slug AS about,(due_at AT TIME ZONE 'UTC')::date::text AS date,summary AS text`, [p.sourceId, ids]);
      const loops = loopRows.length;
      // #5575: held writes carrying the claim (fact text or take claim) and the gate receipts naming purged rows or those holds.
      const holdRows = await tx.executeRaw<GoneStatement>(`DELETE FROM write_gate_holds WHERE source_id=$1 AND gbrain_fact_fingerprint(COALESCE(payload->>'fact', payload->>'claim', ''))=$2
          RETURNING id,payload->>'entity_slug' AS about,NULL AS date,COALESCE(payload->>'fact',payload->>'claim','') AS text`, [p.sourceId, current.fact_hash]);
      const holdIds = holdRows.map(r => String(r.id));
      const gateReceipts = (await tx.executeRaw(`DELETE FROM write_gate_receipts WHERE (target_table='facts' AND target_id=ANY($1::text[]))
          OR (target_table='takes' AND target_id=ANY($2::text[])) OR (target_table='write_gate_holds' AND target_id=ANY($3::text[])) RETURNING 1`,
        [ids.map(String), plan.takes.map(t => String(t.id)), holdIds])).length;
      const proposalRows = await tx.executeRaw<GoneStatement>('DELETE FROM take_proposals WHERE source_id=$1 AND gbrain_fact_fingerprint(claim_text)=$2 RETURNING id,NULL AS about,NULL AS date,claim_text AS text', [p.sourceId, current.fact_hash]);
      const proposals = proposalRows.length;
      // These writers do not take the source lock, so one can add or rewrite a row after the plan above: delete exactly what was confirmed, or nothing.
      const same = (rows: GoneStatement[]) => JSON.stringify(rows.map(r => [Number(r.id), r.about, r.date, r.text]).sort((a, b) => Number(a[0]) - Number(b[0])));
      for (const [store, rows] of [['write_gate_holds', holdRows], ['take_proposals', proposalRows], ['open_loops', loopRows]] as const) {
        if (same(rows) !== same(plan.statements.filter(s => s.store === store) as GoneStatement[])) throw changedSinceDryRun(p);
      }
      const notices = (await tx.executeRaw(`UPDATE core_edit_notices SET base_text=NULL WHERE source_id=$1 AND strpos(lower(base_text),$2)>0 RETURNING 1`,
        [p.sourceId, current.fact.toLowerCase()])).length;
      await lockTimelineForPurge(tx.executeRaw.bind(tx));
      const stale = () => opError('revision_conflict', 'A timeline entry of this fact, or a record about one, was filed or changed after the purge was planned, so nothing was purged.',
        'Run the dry run again, review the new receipt, and confirm that one.');
      const planned = new Set((plan.mirroredTimeline ?? []).map(t => `${t.id}:${t.rev}`));
      if ((await listPurgeMirroredTimelineEntries(tx.executeRaw.bind(tx), p.sourceId, ids)).some(t => !planned.has(`${t.id}:${t.rev}`))) throw stale();
      const mirroredTimeline = await deletePurgedMirroredTimelineEntries(tx.executeRaw.bind(tx), p.sourceId, ids);
      const records = plan.mirroredRecords ?? { trust_proposals: [], write_gate_receipts: [] };
      if (mirroredTimeline.trustProposals.some(id => !records.trust_proposals.includes(id)) || mirroredTimeline.gateReceipts.some(id => !records.write_gate_receipts.includes(id))) throw stale();
      const facts = (await tx.executeRaw('DELETE FROM facts WHERE id=ANY($1::bigint[]) AND source_id=$2 RETURNING id', [ids, p.sourceId])).length;
      await sweepPeopleStores(tx, p.sourceId, { factIds: ids });
      const bodies = await rewritePageBodies(tx, p.sourceId, plan.pages);
      if (mirroredTimeline.pageIds.length) {
        await withTrustKeep(tx, ['pages'], () => refreshPurgedTimelinePageSearchVectors(tx.executeRaw.bind(tx), p.sourceId, mirroredTimeline.pageIds));
      }
      ({ rewritten, unsealed } = bodies);
      const pageIds = plan.pages.map(page => page.page_id);
      // The rows a rewrite could not place are swept after the commit, in batches of their own (continueDerivationPurges).
      await derivationSweep(() => faultPoint('purge:derivation_sweep', { sourceId: p.sourceId, operation: PURGE_OPERATION })
        .then(() => recordDerivationPurge(tx, admitted.id, p.sourceId, pageIds, [current.fact, escapeFenceCell(current.fact)])), current.id, p.sourceId);
      // A segmented page's flip already retired only the chunks of the occurrences it rewrote.
      const inline = pageIds.filter(id => !bodies.segmented.includes(id));
      // Deleting a page's chunks voids the seal that certified them (#8502), also on a page whose body held no purged row.
      const chunks = inline.length ? (await tx.executeRaw(`WITH gone AS (DELETE FROM content_chunks WHERE page_id=ANY($1::integer[]) RETURNING page_id),
        unsealed AS (UPDATE pages SET text_projection_revision=NULL WHERE id IN (SELECT page_id FROM gone) AND text_projection_revision IS NOT NULL)
        SELECT 1 FROM gone`, [inline])).length : 0;
      const versions = await redactPageVersions(tx, p.sourceId, current.fact, pageIds);
      const answers = await discardAnswersOfClaim(tx, p.sourceId, current.fact, pageIds);
      const ledger = await (await import('../generations/ledger-scrub.ts')).scrubGenerationLedger(tx, p.sourceId, { needles: [current.fact] });
      prose = versions.prose;
      const setAside = await redactSetAside(tx, p.sourceId, [current.fact]);
      const keptRows = await redactKeptClaims(tx, p.sourceId, [current.fact]) + await dropKeptLinkedEntries(tx, p.sourceId, ids);
      await closeKeptDerived(tx, [...ids.map(id => ({ table: 'facts', id })), ...plan.takes.map(t => ({ table: 'takes', id: t.id })), ...plan.derived.rows]);
      const segments = await purgeSegmentStorage(tx, p.sourceId, current.fact, plan, [...new Set([...bodies.segmented, ...versions.segmentedPages])],
        [...bodies.replaced, ...versions.replaced], admitted.id);
      const cache = (await clearRebuildableCache(tx, 'query_cache')) ?? 0;
      const pages = pageIds.length ? await tx.executeRaw<{ id: number; slug: string; knowledge_revision: string }>(
        'SELECT id,slug,knowledge_revision::text AS knowledge_revision FROM pages WHERE source_id=$1 AND id=ANY($2::int[]) ORDER BY slug', [p.sourceId, pageIds]) : [];
      await tx.executeRaw(`INSERT INTO persistence_effects(request_id,kind,data,source_id,source_incarnation,worktree_id)
        SELECT $1::uuid,k.kind,$3::text::jsonb,s.id,s.incarnation,b.worktree_id
        FROM sources s LEFT JOIN persistence_source_bindings b ON b.source_id=s.id AND b.source_incarnation=s.incarnation
        CROSS JOIN (VALUES ('withdrawal-mirror'),('git'),('embedding')) AS k(kind)
        WHERE s.id=$2 ON CONFLICT(request_id,kind) DO NOTHING`, [admitted.id, p.sourceId, JSON.stringify({ version: 2, mode: 'purge',
        commit_subject: `gbrain: purge fact ${token}`, commit_line: `purge fact ${token}`,
        targets: pages.map(page => ({ slug: page.slug, page_id: Number(page.id), revision: page.knowledge_revision })) })]);
      counts = { facts, takes, mirrored_timeline_entries: mirroredTimeline.timelineIds.length, chunks, page_versions: versions.redacted, pages: rewritten.length, persistence_requests: intents, persistence_effects: effectReasons,
        reason_purge_tombstones: reasonTombstones,
        query_cache: cache, decide_review: review + mirroredTimeline.trustProposals.length, open_loops: loops, take_proposals: proposals, core_edit_notices: notices, model_batch_items: answers, kept_page_rows: keptRows, ...(setAside ? { [SET_ASIDE]: setAside } : {}), ...ledger,
        write_gate_holds: holdIds.length, write_gate_receipts: gateReceipts + mirroredTimeline.gateReceipts.length, page_segment_texts: segments.texts, page_segment_derivations: bodies.derivations,
        page_body_stagings: segments.stagings, page_body_staging_parts: segments.parts, persistence_requests_cancelled: segments.cancelled,
        derived_hidden: Object.values(derived.hidden).reduce((a, b) => a + b, 0) };
      derivedHidden = derived;
      });
      ledger = ledgerPresent ? await ledgerLookup(async () => ({
        purged_events: await redactPurgedKeys(tx, { sourceId: p.sourceId, claimFps: [current.fact_hash], lifetimes: [] }),
        redacted_fields: await redactCarryingFields(tx, { sourceId: p.sourceId, request: admitted.id, claims: [current.fact] }),
        live_carriers: await registerLiveCarriers(tx, { sourceId: p.sourceId, request: admitted.id, claims: [current.fact] }),
        version_carriers: await registerVersionCarriers(tx, { sourceId: p.sourceId, request: admitted.id, claims: [current.fact], versionIds: prose.map(v => v.version_id) }),
        derived_hidden: await appendDerivedHidden(tx, { sourceId: p.sourceId, request: admitted.id, publicationId: admitted.id, op: PURGE_OPERATION,
          targets: derivedTargets, truncated: walk === 'truncated' }),
        derived_walk: walk }), current.id, p.sourceId) : derivedTargets.length ? (beliefReport.appended += await ledgerLookup(() =>
          appendDerivedHidden(tx, { sourceId: p.sourceId, request: admitted.id, publicationId: admitted.id, op: PURGE_OPERATION,
            targets: derivedTargets, truncated: walk === 'truncated' }), current.id, p.sourceId), null) : null;
      counts.belief_events = ledger ? ledger.purged_events + ledger.redacted_fields.length : 0;
      appendPurgeIntent({ request: admitted.id, request_id: p.requestId, source_id: p.sourceId, source_incarnation: source.incarnation, scope: 'fact',
        purge_epoch: epoch, facts: plan.labels.map(visibility => ({ fact_hash: current.fact_hash, visibility, subject: plan.subject, ...(subjectPage === null ? {} : { page_id: subjectPage }), ...(plan.added.includes(visibility) ? { added: true as const } : {}) })), takes: [], lifetimes: [], ...named }, undefined, await listRecordedPurges(tx.executeRaw.bind(tx)));
      await openPurgeCheck(tx, admitted.id);
      await recordPurgedFacts(tx, p.sourceId, plan.factIds);
      return completeWrite(tx, admitted, 'committed', { purge: { fact_id: p.id, ...named, ...(subjectPage === null ? {} : { page_id: subjectPage }), hash8: token, fact_hash: current.fact_hash, subject: plan.subject,
        visibility: current.visibility, ...(plan.labels.length > 1 ? { labels: plan.labels } : {}), ...(plan.added.length ? { added_labels: plan.added } : {}), removed: counts, derived: { ...derivedHidden, truncated: plan.derived.truncated }, pages: rewritten.length,
        ...(ledger ? { ledger: { purged_events: ledger.purged_events, redacted_fields: ledger.redacted_fields.length, live_carriers: ledger.live_carriers.length, version_carriers: ledger.version_carriers?.length ?? 0, derived_hidden: ledger.derived_hidden, derived_walk: ledger.derived_walk } } : {}) },
        persistence: { mode: 'database' } });
    }, requestAttribution(admitted));
  }), 30_000);
  // Another call with this request id did the purge meanwhile.
  if (earlier) return repeated(row as WriteRequest);
  bumpWithdrawalVersion();
  // Chunks of rewritten pages were deleted; rebuild them from the purged bodies before acknowledging.
  const slugs = committedPlan.pages.map(page => page.slug);
  for (let start = 0; start < slugs.length; start += 100) {
    await rebuildPendingPageProjections(ctx.engine, 100, { pages: { sourceId: p.sourceId, slugs: slugs.slice(start, start + 100) } }).catch(() => undefined);
  }
  for (const slug of unsealed) await buildSegmentedProjection(ctx.engine, { sourceId: p.sourceId, slug }).catch(() => undefined);
  if (row.state !== 'committed') return { ...(row.outcome ?? {}), request_id: row.request_id, state: row.state, error: row.error_code };
  appendPurgeCommitted(row.id);
  counts.page_segment_derivations = (counts.page_segment_derivations ?? 0) + await continueDerivationPurges(ctx.engine, p.sourceId, { first: row.id, inline: true });
  if (beliefReport.appended || ledger?.derived_hidden) await markBeliefCommits(ctx.engine, [row.id]).catch(() => undefined);
  await finishQueued(p.sourceId, row.id);
  const sweepVerified = !await derivationPurgeState(ctx.engine, row.id);
  clearReasonScanCache();
  const receipt: PurgeReceipt = await verifyFactPurge(ctx.engine, { target, plan: committedPlan, dryRun: false, request: row.id, removed: counts, prose,
    vacuum: params.vacuum === true, ledger, sweepVerified,
    reasonCommits: trailers.sourceRoot ? { tombstoned: counts.reason_purge_tombstones ?? 0, commits: trailers.commits, limited: trailers.limited } : undefined });
  if (sweepVerified && receipt.stores.some(s => s.store === 'page_segment_derivations' && s.status === 'incomplete')) {
    await recordDerivationPurge(ctx.engine, row.id, p.sourceId, committedPlan.pages.map(page => page.page_id), [target.fact, escapeFenceCell(target.fact)]);
  }
  const result: Record<string, unknown> = { ...receipt, purge: (row.outcome as { purge?: unknown } | null)?.purge, request_id: row.request_id, state: row.state, similar_active: similar,
    ...await purgeCompletion(ctx.engine, row as WriteRequest, receipt) };
  if (ctx.remote === false && committedPlan.labels.includes('world')) {
    return attachPurgeStaleCompiledViews(ctx, p.sourceId, committedPlan.subject, slugs, result);
  }
  return result;
}

/** Post-commit, local-only compiled-summary staleness check after a committed world fact purge. */
async function attachPurgeStaleCompiledViews(
  ctx: OperationContext,
  sourceId: string,
  subject: string,
  pages: readonly string[],
  response: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (ctx.remote !== false) return response;
  try {
    const { findStaleCompiledViewsForWithdrawal } = await import('../context/compiled-core.ts');
    const stale = await findStaleCompiledViewsForWithdrawal(ctx.engine, {
      sourceId,
      subject,
      visibility: 'world',
      pages,
    });
    return stale.length > 0 ? { ...response, stale_compiled_views: stale } : response;
  } catch {
    // silent-read-ok: best-effort post-commit local compiled-view warning must never fail a committed purge
    return response;
  }
}
