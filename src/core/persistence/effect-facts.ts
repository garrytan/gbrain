import type { BrainEngine } from '../engine.ts';
import type { ParsedPage } from '../import-file.ts';
import { factsAbsorbWriteKey } from '../facts/dead-absorb-retry.ts';
import { isFactsBackstopEligible } from '../facts/eligibility.ts';
import { isFactsExtractionEnabled } from '../facts/extract.ts';
import { resolvePageWriteNotabilityFilter } from '../facts/notability-filter.ts';
import { MinionQueue } from '../minions/queue.ts';
import type { MinionJobStatus } from '../minions/types.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { readManagedMode } from './managed-mode.ts';
import { isConnectorIntentKind } from './connector-identity.ts';
import { connectorFactsSession } from '../facts/retire.ts';
import { authorizeStoredRequest, authorizeWrite } from './authority.ts';
import { completeEffect } from './effect-journal.ts';
import { guardEffectSource } from './effect-recovery.ts';
import { derivedExtractionSkip } from './derived-extraction-gate.ts';
import { isGuestWrite, skipsGuestNote } from '../guests/derived.ts';
import { bodyUnread, isSegmentedPage } from '../page-body/page-shape.ts';
import { inlineRegions } from '../page-body/tail-digest.ts';
import { probeDerivedCoverageSchemaSql, readDerivedCoverageRowSql, readDurableFactsOfferStateSql } from '../engine-sql/derived-coverage.ts';
import { computeExtractableContentHash, isMissingDerivedCoverageSchemaError } from '../facts/durable-coverage.ts';
import type { PersistenceEffect } from './effect-model.ts';
import type { WriteRequest } from './model.ts';

export type FactsBackstopStatus = { queued: true } | { skipped: string };

export async function authorizeFactsBackstop(engine: BrainEngine, row: WriteRequest, lock = false): Promise<void> {
  if (derivedExtractionSkip(row.authority) === 'slug_bound_client') {
    throw opError('permission_denied', 'A confined writer cannot extract into unnamed entity pages.',
      `The write of ${row.slug} came from a slug-bound client, so facts are not extracted into entity pages outside its prefixes; the page itself is written. Widening that client's grant is the brain host operator's decision.`);
  }
  await authorizeStoredRequest(engine, row, lock);
  await authorizeWrite(engine, row.authority, 'extract_facts', row.slug, lock);
  // A grant may have become confined while the page itself remains in scope.
  if (row.principal_kind === 'oauth_client') {
    const [current] = await engine.executeRaw<{ bound_slug_prefixes: unknown }>('SELECT bound_slug_prefixes FROM oauth_clients WHERE client_id=$1', [row.principal_id]);
    if (current?.bound_slug_prefixes != null) throw opError('permission_denied', 'The current writer grant is confined.',
      `OAuth client ${row.principal_id} is now bound to slug prefixes, so facts from ${row.slug} are not extracted; the page itself is written. Widening the grant is the brain host operator's decision.`,
      { fix: readFix('Lists the OAuth clients with their bound slug prefixes, read-only.', { argv: ['gbrain', 'auth', 'clients', '--json'] }) });
  } else if (row.principal_kind === 'local_cli' || row.principal_kind === 'local_stdio') {
    const [current] = await engine.executeRaw<{ prefixes: unknown }>("SELECT grant_ceiling->'slugPrefixes' AS prefixes FROM persistence_local_writers WHERE id=$1::uuid", [row.principal_id]);
    if (current?.prefixes != null) throw opError('permission_denied', 'The current writer grant is confined.',
      `Local writer ${row.principal_id} now has slug prefixes, so facts from ${row.slug} are not extracted; the page itself is written. Replacing the grant is the user's decision.`,
      { fix: readFix('Lists the local writer registrations and their grants, read-only.', { argv: ['gbrain', 'auth', 'local-writer', 'list', '--json'] }) });
  }
}

/** Job states from which a facts-absorb job can still start, and so can still be superseded by a newer revision. */
const STARTABLE_JOB_STATES: readonly MinionJobStatus[] = ['waiting', 'delayed', 'paused', 'waiting-children', 'active'];

/**
 * Whether an extraction bound to this page row has yet to read it: a
 * facts-backstop effect still in the outbox, or a facts-absorb job that can
 * still start. Both carry the page id and revision, so the next revision ends
 * them as `superseded`.
 */
async function extractionPendingForPage(engine: BrainEngine, pageId: number): Promise<boolean> {
  const [row] = await engine.executeRaw<{ pending: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM persistence_effects
                     WHERE kind = 'facts-backstop' AND state IN ('queued', 'running') AND data->>'page_id' = $1)
         OR EXISTS (SELECT 1 FROM minion_jobs
                     WHERE name = 'facts-absorb' AND status = ANY($2::text[]) AND data->>'page_id' = $1) AS pending`,
    [String(pageId), [...STARTABLE_JOB_STATES]]);
  return row?.pending === true;
}

async function extractionCompletedForPage(
  engine: BrainEngine,
  pageId: number,
  revision?: string | null,
  minFinishedAt?: string | null,
): Promise<boolean> {
  const [row] = await engine.executeRaw<{ done: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM minion_jobs
                     WHERE name = 'facts-absorb' AND status = 'completed' AND data->>'page_id' = $1
                       AND (
                         $2::text IS NULL
                         OR data->>'revision' = $2::text
                         OR (
                           data->>'revision' IS NULL
                           AND ($3::timestamptz IS NULL OR (finished_at IS NOT NULL AND finished_at >= $3::timestamptz))
                         )
                       )
                       AND result->>'skipped' IS NULL
                       AND result->>'skipped_reason' IS NULL
                       AND result->>'segmented_stop' IS NULL
                       AND COALESCE((result->>'fence_refused')::int, 0) = 0
                       AND (
                         result->'refused' IS NULL
                         OR jsonb_typeof(result->'refused') <> 'array'
                         OR jsonb_array_length(result->'refused') = 0
                       )) AS done`,
    [String(pageId), revision ?? null, minFinishedAt ?? null]);
  return row?.done === true;
}

/**
 * #6042: the extractor reads compiled_truth only. When the page was live and
 * already eligible before this write and the write keeps its compiled_truth
 * (a title, tag, frontmatter or timeline change, such as `repair timeline`
 * writing back rows the database already holds), there is nothing new to
 * extract, provided an extraction already completed for this page. A page no
 * extraction ever completed for still queues one (#6071, maintainer decision B),
 * and so does a page with an extraction still pending: this write supersedes it,
 * so the write must queue in its place.
 */
async function bodyAlreadyOffered(engine: BrainEngine, slug: string, page: ParsedPage, before: PageSnapshot | null, targetSegmented = false): Promise<boolean> {
  const live = before && !before.page.deleted_at ? before.page : null;
  // A segmented prior or promoted body is not compared; segmented extraction reads timeline too and its watermark skips unchanged windows.
  if (!live || targetSegmented || isSegmentedPage(live) || bodyUnread(page) || live.compiled_truth !== page.compiled_truth) return false;
  if (!isFactsBackstopEligible(slug, live).ok) return false;
  const extractableHash = computeExtractableContentHash(live.compiled_truth);
  const durable = await readDurableFactsOfferStateSql(engine, live.id, extractableHash, before?.revision ?? null)
    .catch(err => (isMissingDerivedCoverageSchemaError(err) ? null : Promise.reject(err)));
  if (durable?.exists) {
    if (durable.covered && !durable.pending) return true;
    if (durable.outcome === 'pending' && before?.revision) {
      const minFinishedAt = durable.firstPendingAt
        ?? (before.page.updated_at ? new Date(before.page.updated_at).toISOString() : null);
      if (await extractionCompletedForPage(engine, live.id, before.revision, minFinishedAt)) {
        return !(await extractionPendingForPage(engine, live.id));
      }
    }
    return false;
  }
  if (!(await extractionCompletedForPage(engine, live.id))) return false;
  return !(await extractionPendingForPage(engine, live.id));
}

/**
 * Provider availability belongs to the durable job's execution process.
 * `before` is the page as this write found it (null for a new page).
 */
export async function prepareSegmentedTimelineBackstop(engine: BrainEngine, row: WriteRequest, page: ParsedPage, before: PageSnapshot | null = null, targetSegmented = false): Promise<FactsBackstopStatus | undefined> {
  if (row.operation !== 'add_timeline_entry' || !before || (!isSegmentedPage(before.page) && !targetSegmented)) return undefined;
  return prepareFactsBackstop(engine, row, page, before, targetSegmented).catch(() => ({ skipped: 'backstop_error' }));
}

export async function prepareFactsBackstop(engine: BrainEngine, row: WriteRequest, page: ParsedPage, before: PageSnapshot | null = null, targetSegmented = false): Promise<FactsBackstopStatus> {
  const confined = derivedExtractionSkip(row.authority);
  if (confined) return { skipped: confined };
  if (skipsGuestNote('facts_backstop', await isGuestWrite(engine, row.source_id, row.intent))) return { skipped: 'guest_source' };
  if (!(await isFactsExtractionEnabled(engine))) return { skipped: 'extraction_disabled' };
  const eligible = isFactsBackstopEligible(row.slug, page);
  if (!eligible.ok) return { skipped: eligible.reason };
  if (await bodyAlreadyOffered(engine, row.slug, page, before, targetSegmented)) return { skipped: 'body_unchanged' };
  await probeDerivedCoverageSchemaSql(engine).catch(() => false);
  return { queued: true };
}

/** Optional fence on new durable jobs; old jobs retain their established input contract. */
export async function readFactsBackstopJobPage(engine: BrainEngine, data: Record<string, unknown>) {
  const slug = typeof data.slug === 'string' ? data.slug : '';
  const sourceId = typeof data.sourceId === 'string' ? data.sourceId : 'default';
  if (await readManagedMode(engine) && data.persistence_request_id === undefined) return { skipped: 'missing_write_authority' } as const;
  const snapshot = await engine.readPageSnapshot(slug, { sourceId });
  if (!snapshot) return { skipped: 'page_missing' } as const;
  if (data.persistence_request_id !== undefined) {
    if (typeof data.persistence_request_id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(data.persistence_request_id)) return { skipped: 'invalid_write_request' } as const;
    const [row] = await engine.executeRaw<WriteRequest>('SELECT * FROM persistence_requests WHERE id=$1::uuid', [data.persistence_request_id]);
    if (!row || row.state !== 'committed' || row.slug !== slug || row.source_id !== sourceId
      || row.source_incarnation !== snapshot.sourceIncarnation || snapshot.page.id !== data.page_id) {
      return { skipped: 'superseded' } as const;
    }
    if (snapshot.revision !== data.revision) {
      let carriedAuthority = false;
      const cov = await readDerivedCoverageRowSql(engine, Number(snapshot.page.id), 'facts_backstop')
        .catch(err => (isMissingDerivedCoverageSchemaError(err) ? null : Promise.reject(err)));
      const wp = cov?.write_policy;
      if (cov && cov.authority_request_id === data.persistence_request_id && wp?.authority_revision === snapshot.revision) {
        if (isSegmentedPage(snapshot.page)) {
          carriedAuthority = wp.authority_body_generation != null && wp.authority_body_generation === snapshot.bodyGeneration;
        } else if (wp.authority_extractable_hash != null) {
          const { truth } = await inlineRegions(engine, Number(snapshot.page.id));
          carriedAuthority = wp.authority_extractable_hash === computeExtractableContentHash(truth);
        }
      }
      if (!carriedAuthority) return { skipped: 'superseded' } as const;
    }
    try { await authorizeFactsBackstop(engine, row); }
    catch (error) {
      if (error instanceof OperationError && ['permission_denied', 'source_changed', 'page_not_found'].includes(error.code)) return { skipped: error.code } as const;
      throw error;
    }
  } else if (await unmanagedJobSuperseded(engine, data, snapshot)) return { skipped: 'superseded' } as const;
  return { page: snapshot.page, bodyGeneration: snapshot.bodyGeneration ?? null };
}

/**
 * #13122: an unmanaged job may only extract the body it was queued for, under the write policy of the newest offer of that
 * page. Otherwise a waiting job would save a later private note's facts with its own earlier, wider visibility. A job
 * queued before these fields existed keeps its old contract.
 */
async function unmanagedJobSuperseded(engine: BrainEngine, data: Record<string, unknown>, snapshot: PageSnapshot): Promise<boolean> {
  if (typeof data.extractable_hash !== 'string' && typeof data.body_generation !== 'number') return false;
  if (Number(snapshot.page.id) !== data.page_id) return true;
  const sameBody = isSegmentedPage(snapshot.page)
    ? data.body_generation === snapshot.bodyGeneration
    : data.extractable_hash === computeExtractableContentHash(snapshot.page.compiled_truth);
  if (!sameBody) return true;
  const policy = (await readDerivedCoverageRowSql(engine, Number(snapshot.page.id), 'facts_backstop')
    .catch(err => (isMissingDerivedCoverageSchemaError(err) ? null : Promise.reject(err))))?.write_policy;
  return policy != null && (policy.visibility != null && policy.visibility !== data.visibility
    || policy.notability_filter != null && policy.notability_filter !== data.notabilityFilter
    || (policy.remote_write === true) !== (data.remote_write === true));
}

/** Job insertion and outbox completion commit together; losing their ACK cannot create another job. */
export async function dispatchFactsBackstopEffect(engine: BrainEngine, effect: PersistenceEffect, hostId: string): Promise<void> {
  await probeDerivedCoverageSchemaSql(engine).catch(() => false);
  await engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('synchronous_commit','on',true)");
    await guardEffectSource(tx, effect, hostId);
    const [row] = await tx.executeRaw<WriteRequest>('SELECT * FROM persistence_requests WHERE id=$1::uuid', [effect.request_id]);
    let skipped: string | undefined;
    if (!row || row.state !== 'committed') skipped = 'invalid_write_request';
    if (row && !skipped) {
      try { await authorizeFactsBackstop(tx, row, true); }
      catch (error) {
        if (error instanceof OperationError && ['permission_denied', 'source_changed', 'page_not_found'].includes(error.code)) skipped = error.code;
        else throw error;
      }
    }
    if (effect.data.slug) await tx.lockPageKeys([{ sourceId: effect.source_id, slug: effect.data.slug }]);
    const [current] = await tx.executeRaw<PersistenceEffect>('SELECT * FROM persistence_effects WHERE id=$1 FOR UPDATE', [effect.id]);
    if (!current || current.state !== 'running' || current.execution_token !== effect.execution_token) return;
    const snapshot = effect.data.slug ? await tx.readPageSnapshot(effect.data.slug, { sourceId: effect.source_id }) : null;
    if (!snapshot || snapshot.page.id !== effect.data.page_id || snapshot.revision !== effect.revision) skipped ??= 'superseded';
    if (!(await isFactsExtractionEnabled(tx))) skipped ??= 'extraction_disabled';
    if (skipped) {
      if (skipped === 'extraction_disabled' && effect.data.page_id != null && effect.revision) {
        const { clearStaleFactsAuthorityOnSkipSql } = await import('../engine-sql/derived-coverage.ts');
        const { isMissingDerivedCoverageSchemaError } = await import('../facts/durable-coverage.ts');
        await clearStaleFactsAuthorityOnSkipSql(tx, {
          pageId: Number(effect.data.page_id),
          revision: effect.revision,
          reason: 'extraction_disabled',
          inTransaction: true,
          ...(snapshot && !snapshot.page.deleted_at ? { lockedPage: { id: Number(snapshot.page.id), knowledgeRevision: snapshot.revision, deletedAt: null } } : {}),
        }).catch(err => { if (!isMissingDerivedCoverageSchemaError(err)) throw err; });
      }
      await completeEffect(tx, effect, { facts: 'skipped', reason: skipped });
      return;
    }
    // #6231: the page-write filter in force when the effect dispatches; the job keeps it across retries.
    const notabilityFilter = await resolvePageWriteNotabilityFilter(tx);
    // #9552: a connector page keeps the connector path's session (its facts are retired with the item) and its high-only filter.
    const connector = row!.operation !== 'capture' && isConnectorIntentKind(row!.intent?.kind);
    const job = await new MinionQueue(tx).add('facts-absorb', {
      // #6333: a stable per-page session (mirrors sync's `sync:<slug>`) so a re-extraction feeds the same-page shadow counter.
      slug: effect.data.slug, sourceId: effect.source_id, source: connector ? 'sync:import' : 'mcp:put_page',
      sessionId: connector ? connectorFactsSession(effect.source_id, effect.data.slug!) : `put_page:${effect.data.slug}`,
      notabilityFilter: connector ? 'high-only' : notabilityFilter,
      visibility: effect.data.visibility === 'world' ? 'world' : 'private',
      persistence_request_id: effect.request_id, page_id: effect.data.page_id, revision: effect.revision,
      // A remote write's job runs as a remote caller (facts-absorb handler): the owner socket sends none of its writes. Set
      // only to narrow, so a local write's job data stays as it was.
      ...(row!.authority?.remote !== false ? { remote_write: true } : {}),
    }, { queue: 'default', idempotency_key: factsAbsorbWriteKey(effect.request_id), max_attempts: 5, backoff_delay: 60_000 });
    await completeEffect(tx, effect, { facts: 'queued', job_id: job.id });
  });
}
