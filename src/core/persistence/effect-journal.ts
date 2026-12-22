import { randomUUID } from 'node:crypto';
import { relative, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { assertDerivedPagePurgeGitConsumers, readFreshGitHeadPins } from '../facts/derived-page-purge.ts';
import { ENGINE_ROOT } from '../engine-root.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import type { PreparedMutation } from './coordinator.ts';
import { fileContentHash } from './large-file.ts';
import { isGitHeadPin, PARK_AFTER_FAILURES, REMOTE_AUTO_LINKS_KEY, REMOTE_MENTION_OPERATIONS, WITHHELD_BY_MIRROR, type DeletedGitTarget, type EffectKind, type GitHeadPin, type PersistenceEffect, type EffectRequest } from './effect-model.ts';
import type { SqlEngine, WriteRequest } from './model.ts';
import { recordChronicleDecision } from '../chronicle/ledger.ts';
import { loadConfig } from '../config.ts';
import { FACTS_DEFAULT_VISIBILITY_KEY, type FactVisibility } from '../facts/visibility.ts';
import { PAGE_WRITE_NOTABILITY_FILTER_DEFAULT, PAGE_WRITE_NOTABILITY_FILTER_KEY, parseNotabilityFilter } from '../facts/notability-filter.ts';
import { isConnectorIntentKind } from './connector-identity.ts';
import { connectorFactsSession } from '../facts/retire.ts';
import { advanceCoverageOnFactsFenceRewriteSql, advanceCoveredRevisionOnNonBodyWriteSql, clearStaleFactsAuthorityOnSkipSql } from '../engine-sql/derived-coverage.ts';
import { computeExtractableContentHash, computeFactsPolicyHash, isMissingDerivedCoverageSchemaError, markFactsPending } from '../facts/durable-coverage.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { declarePersistenceProtocol, isPersistenceDeclaration, PERSISTENCE_PROTOCOL_PREDICATE } from './protocol.ts';
import { assertSkillBundleGitConsumers } from './journal.ts';
import { claimOwner, EXPIRED_PREPARING_CHARGE_SQL } from './claim-phase.ts';
import { refreshFenceClear } from './worktree-refresh-schema.ts';
import { pageBatchChildRequestIds } from './page-batch-id.ts';
import { EFFECT_FAULT_POINTS, faultPoint } from './fault-points.ts';
import { asciiLowerSql, edgeTrimSql } from '../edge-whitespace.ts';
import { requireLegacyPart5Sql } from '../legacy-part5-surface.ts';

const NON_BODY_COVERAGE_ADVANCE_OPERATIONS = new Set([
  'add_tag', 'remove_tag',
  'add_link', 'remove_link',
  'takes_add', 'takes_update', 'takes_supersede', 'takes_resolve', 'takes_remove',
  'remember', 'forget', 'forget_fact',
  'loops_close', 'decide_proposal', 'trust_owner_page', 'trust_release',
  'relink_facts', 'retire_connector_facts', 'extract_facts',
  'restore_page', 'revert_version',
]);

/**
 * Inline-only non-body advance: inline facts backstop reads compiled_truth only (never timeline),
 * whereas runSegmentedBackstop extracts BOTH compiled_truth and timeline segments. Never allow
 * add_timeline_entry to advance or carry authority on a segmented page.
 */
const INLINE_ONLY_NON_BODY_COVERAGE_ADVANCE_OPERATIONS = new Set([
  'add_timeline_entry',
]);

/**
 * Strictly region-disjoint segmented protected-fence-only operations (## Facts / ## Takes) whose edits
 * are stripped by readOccurrenceExtractableText and provably never mutate compiled_truth or timeline prose.
 * Existing-page fenced `remember` (`intent.fence === true`) is matched alongside this set.
 */
const SEGMENTED_PROTECTED_FENCE_ONLY_OPERATIONS = new Set([
  'extract_facts',
  'forget',
  'forget_fact',
  'retire_connector_facts',
  'relink_facts',
  'takes_add',
  'takes_update',
  'takes_supersede',
  'takes_resolve',
  'takes_remove',
]);

/**
 * `snapshot` is the publication's final read of the page, including deleted rows, in this transaction.
 * A remote put_page/capture/edit_page also queues a `links` effect (an append_page to the compiled truth, one scoped
 * to its appended bytes), in one statement that inserts nothing while `auto_link` or `mcp.remote_auto_links` is off (unset is on).
 */
export async function queuePublicationEffects(tx: BrainEngine, row: EffectRequest & Partial<Pick<WriteRequest, 'operation' | 'intent' | 'authority' | 'principal_kind' | 'principal_id'>>, snapshot: PageSnapshot | null,
  outcome: Record<string, unknown>, prepared?: PreparedMutation,
  /** A grouped publication completes its members after queueing all of them, then calls `reconcileFinishedBatch` itself. */
  opts: { deferBatchReconcile?: boolean; /** G2 (git-door.ts): the file is already committed; its Git effect only pushes. */ pushOnly?: boolean;
    /** Pre-apply locked page snapshot for soft-delete resurrection (#6042) and exact segmented fence-rewrite proofs (0 extra SQL). */
    beforeSnapshot?: PageSnapshot | null;
    /** GBRA-190 G4 (D2): every page a multi-page publication wrote, sorted by slug; its Git and embedding effects walk them (effect-targets.ts). */
    pageTargets?: readonly { slug: string; page_id: number; revision: string }[];
    /** #13108: deleted files (purged source + cascade-hidden derived pages) removed in this publication. */
    deletedTargets?: readonly { slug: string; file: NonNullable<PreparedMutation['file']> }[] } = {}): Promise<void> {
  if (prepared?.noop) return;
  if (prepared?.target === 'skill_bundle') {
    if (!prepared.gitCommit || !row.worktree_id || !prepared.files.length) return;
    await declarePersistenceProtocol(tx);
    await assertSkillBundleGitConsumers(tx, row.worktree_id, row.source_id);
    const ownerPath = await (await tx.publicationJournalStore()).ownerPath(row.worktree_id);
    if (!ownerPath) throw opError('owner_unavailable', 'Cannot record the canonical Git target without its owner binding.',
      `Worktree ${row.worktree_id} of source ${row.source_id} has no host binding for its owner, so request ${row.id} could not record its Git target. Read the request's receipt; the owner host's binding is restored by its claim or transfer.`,
      row.principal_kind === 'local_cli' ? { fix: readFix(`Reads request ${row.id}'s durable receipt, read-only.`, { argv: ['gbrain', 'write-request', '--', row.id] }) } : {});
    const byPath = new Map<string, string | null>();
    for (const file of prepared.files) {
      byPath.set(relative(ownerPath, file.path).split(sep).join('/'), file.content === null ? null : fileContentHash(file.content));
    }
    const bundleFiles = [...byPath.entries()].sort((a, b) => a[0].localeCompare(b[0]))
      .map(([relative_path, expected_hash]) => ({ relative_path, expected_hash }));
    const commit = prepared.gitCommit;
    await tx.insertPublicationEffects({
      requestId: row.id,
      revision: null,
      sourceId: row.source_id,
      sourceIncarnation: row.source_incarnation,
      worktreeId: row.worktree_id,
      effects: [{
        kind: 'git',
        data: {
          slug: row.slug,
          skill_bundle: true,
          bundle_files: bundleFiles,
          commit_subject: commit.subject,
          commit_line: commit.line,
          ...(commit.trailers?.length ? { commit_trailers: commit.trailers } : {}),
          ...(commit.headPins && Object.keys(commit.headPins).length ? { head_pins: commit.headPins } : {}),
        },
      }],
    });
    if (outcome.persistence && typeof outcome.persistence === 'object') {
      Object.assign(outcome.persistence, { git_state: 'queued' });
    }
    return;
  }
  await declarePersistenceProtocol(tx);
  const revision = snapshot?.revision;
  const data = { slug: row.slug, page_id: snapshot?.page.id };
  // #6007: the effects are inserted together, in queue order, by one statement at the end.
  const queued: { kind: EffectKind; data: Record<string, unknown>; gated?: boolean }[] = [];
  const queue = (kind: EffectKind, extra: Record<string, unknown> = {}) => { queued.push({ kind, data: { ...data, ...extra } }); };
  const companionFiles = (prepared?.companions ?? []).some(companion => companion.file);
  const deletedList = opts.deletedTargets ?? [];
  const hasPageTargets = Boolean(opts.pageTargets?.length);
  if (deletedList.length && !hasPageTargets && row.worktree_id) {
    const ownerPath = await (await tx.publicationJournalStore()).ownerPath(row.worktree_id);
    if (!ownerPath) throw opError('owner_unavailable', 'Cannot record the canonical Git target without its owner binding.',
      `Worktree ${row.worktree_id} of source ${row.source_id} has no host binding for its owner, so request ${row.id} could not record its Git target. Read the request's receipt; the owner host's binding is restored by its claim or transfer.`,
      row.principal_kind === 'local_cli' ? { fix: readFix(`Reads request ${row.id}'s durable receipt, read-only.`, { argv: ['gbrain', 'write-request', '--', row.id] }) } : {});
    if (deletedList.length === 1) {
      const only = deletedList[0]!;
      const commit = only.file.commit;
      const headPin = only.file.expectedHeadPin;
      queue('git', {
        slug: only.slug,
        relative_path: relative(ownerPath, only.file.path).split(sep).join('/'),
        expected_hash: null,
        ...(headPin ? { head_pin: headPin } : {}),
        ...(opts.pushOnly ? { push_only: true } : commit ? { commit_subject: commit.subject, commit_line: commit.line, ...(commit.trailers?.length ? { commit_trailers: commit.trailers } : {}) } : {}),
      });
    } else {
      await assertDerivedPagePurgeGitConsumers(tx, row.worktree_id);
      const deletedTargets: DeletedGitTarget[] = [];
      for (const entry of deletedList) {
        const rel = relative(ownerPath, entry.file.path).split(sep).join('/');
        const headPin = !opts.pushOnly ? entry.file.expectedHeadPin : undefined;
        deletedTargets.push({
          relative_path: rel,
          slug: entry.slug,
          expected_hash: null,
          ...(headPin ? { head_pin: headPin } : {}),
          ...(opts.pushOnly ? { push_only: true } : {}),
        });
      }
      deletedTargets.sort((a, b) => (a.slug ?? a.relative_path) < (b.slug ?? b.relative_path) ? -1 : (a.slug ?? a.relative_path) > (b.slug ?? b.relative_path) ? 1 : 0);
      queue('git', {
        version: 3,
        targets: [],
        deleted_targets: deletedTargets,
        ...(opts.pushOnly ? { push_only: true } : {}),
      });
    }
    if (!opts.pushOnly && outcome.persistence && typeof outcome.persistence === 'object') Object.assign(outcome.persistence, { git_state: 'queued' });
  } else if (opts.pageTargets && (prepared?.file || companionFiles) && row.worktree_id) {
    const allFiles = [...(prepared?.file ? [prepared.file] : []), ...(prepared?.companions ?? []).flatMap(c => c.file ? [c.file] : [])];
    const pinnedFiles = allFiles.filter(f => f.content !== null && f.expectedHeadPin !== undefined);
    let headPins: Record<string, GitHeadPin> | undefined;
    let deletedTargets: DeletedGitTarget[] | undefined;
    const ownerPath = (pinnedFiles.length || deletedList.length)
      ? await (await tx.publicationJournalStore()).ownerPath(row.worktree_id)
      : null;
    if (pinnedFiles.length && ownerPath) {
      headPins = {};
      for (const f of pinnedFiles) headPins[relative(ownerPath, f.path).split(sep).join('/')] = f.expectedHeadPin!;
    }
    if (deletedList.length) {
      if (!ownerPath) throw opError('owner_unavailable', 'Cannot record the canonical Git target without its owner binding.',
        `Worktree ${row.worktree_id} of source ${row.source_id} has no host binding for its owner, so request ${row.id} could not record its Git target. Read the request's receipt; the owner host's binding is restored by its claim or transfer.`,
        row.principal_kind === 'local_cli' ? { fix: readFix(`Reads request ${row.id}'s durable receipt, read-only.`, { argv: ['gbrain', 'write-request', '--', row.id] }) } : {});
      await assertDerivedPagePurgeGitConsumers(tx, row.worktree_id);
      deletedTargets = deletedList.map(entry => {
        const rel = relative(ownerPath, entry.file.path).split(sep).join('/');
        const headPin = !opts.pushOnly ? entry.file.expectedHeadPin : undefined;
        return {
          relative_path: rel,
          slug: entry.slug,
          expected_hash: null,
          ...(headPin ? { head_pin: headPin } : {}),
          ...(opts.pushOnly ? { push_only: true } : {}),
        };
      }).sort((a, b) => (a.slug ?? a.relative_path) < (b.slug ?? b.relative_path) ? -1 : (a.slug ?? a.relative_path) > (b.slug ?? b.relative_path) ? 1 : 0);
    }
    queue('git', {
      version: deletedTargets?.length ? 3 : 2,
      targets: opts.pageTargets,
      ...(deletedTargets?.length ? { deleted_targets: deletedTargets } : {}),
      ...(opts.pushOnly ? { push_only: true } : {}),
      ...(headPins ? { head_pins: headPins } : {}),
    });
    if (!opts.pushOnly && outcome.persistence && typeof outcome.persistence === 'object') Object.assign(outcome.persistence, { git_state: 'queued' });
  } else if (prepared?.file && row.worktree_id) {
    const ownerPath = await (await tx.publicationJournalStore()).ownerPath(row.worktree_id);
    if (!ownerPath) throw opError('owner_unavailable', 'Cannot record the canonical Git target without its owner binding.',
      `Worktree ${row.worktree_id} of source ${row.source_id} has no host binding for its owner, so request ${row.id} could not record its Git target. Read the request's receipt; the owner host's binding is restored by its claim or transfer.`,
      row.principal_kind === 'local_cli' ? { fix: readFix(`Reads request ${row.id}'s durable receipt, read-only.`, { argv: ['gbrain', 'write-request', '--', row.id] }) } : {});
    const commit = prepared.file.commit;
    const headPin = prepared.file.expectedHeadPin;
    queue('git', { relative_path: relative(ownerPath, prepared.file.path).split(sep).join('/'),
      expected_hash: prepared.file.content === null ? null : fileContentHash(prepared.file.content),
      ...(headPin ? { head_pin: headPin } : {}),
      ...(opts.pushOnly ? { push_only: true } : commit ? { commit_subject: commit.subject, commit_line: commit.line, ...(commit.trailers?.length ? { commit_trailers: commit.trailers } : {}) } : {}) });
    if (!opts.pushOnly && outcome.persistence && typeof outcome.persistence === 'object') Object.assign(outcome.persistence, { git_state: 'queued' });
  }
  if (snapshot && !snapshot.page.deleted_at) {
    if (!prepared?.deferEmbedding && !prepared?.embeddingCurrent) queue('embedding', opts.pageTargets ? { version: 2, targets: opts.pageTargets } : {});
    outcome.embedding_state = await embeddingDisabled(tx) ? 'disabled' : prepared?.deferEmbedding ? 'deferred' : prepared?.embeddingCurrent ? 'current' : 'queued';
    const lockedPage = { id: Number(snapshot.page.id), knowledgeRevision: snapshot.revision, deletedAt: null };
    if ((outcome.facts_backstop as { queued?: boolean } | undefined)?.queued) {
      const connector = isConnectorIntentKind(row.intent?.kind);
      const cfgKeys = connector
        ? ['facts.extraction_enabled', FACTS_DEFAULT_VISIBILITY_KEY]
        : ['facts.extraction_enabled', FACTS_DEFAULT_VISIBILITY_KEY, PAGE_WRITE_NOTABILITY_FILTER_KEY];
      const cfgRows = await tx.getConfigValues(cfgKeys);
      const cfgMap = new Map(cfgRows.map(entry => [entry.key, entry.value]));
      const enabledRaw = cfgMap.get('facts.extraction_enabled');
      const extractionEnabled = enabledRaw == null || !['false', '0', 'no', 'off'].includes(enabledRaw.trim().toLowerCase());
      if (!extractionEnabled) {
        outcome.facts_backstop = { skipped: 'extraction_disabled' };
        if (prepared?.observedRevision !== null) {
          await clearStaleFactsAuthorityOnSkipSql(tx, {
            pageId: Number(snapshot.page.id),
            revision: snapshot.revision,
            reason: 'extraction_disabled',
            inTransaction: true,
            lockedPage,
          }).catch(err => {
            if (!isMissingDerivedCoverageSchemaError(err)) throw err;
          });
        }
      } else {
        const visRaw = cfgMap.get(FACTS_DEFAULT_VISIBILITY_KEY);
        const visibility: FactVisibility = visRaw != null && visRaw.trim().toLowerCase() === 'world' ? 'world' : 'private';
        const nfRaw = cfgMap.get(PAGE_WRITE_NOTABILITY_FILTER_KEY);
        const notabilityFilter = connector
          ? 'high-only'
          : ((nfRaw == null ? null : parseNotabilityFilter(nfRaw)) ?? PAGE_WRITE_NOTABILITY_FILTER_DEFAULT);
        const originKind = connector ? 'sync:import' : 'mcp:put_page';
        const policyHash = computeFactsPolicyHash({ notabilityFilter, visibility, originKind, page: snapshot.page });
        const segmented = isSegmentedPage(snapshot.page);
        const resurrected = Boolean(opts.beforeSnapshot?.page.deleted_at);
        const marked = await markFactsPending(tx, {
          pageId: Number(snapshot.page.id),
          revision: snapshot.revision,
          compiledTruth: segmented ? null : snapshot.page.compiled_truth,
          segmented,
          bodyGeneration: segmented ? (snapshot.bodyGeneration ?? null) : null,
          policyHash,
          authorityRequestId: row.id,
          resurrected,
          inTransaction: true,
          lockedPage,
          writePolicy: {
            origin_kind: originKind,
            authority_revision: snapshot.revision,
            notability_filter: notabilityFilter,
            visibility,
            remote_write: row.authority?.remote !== false,
            session_key: connector ? connectorFactsSession(row.source_id, snapshot.page.slug) : `put_page:${snapshot.page.slug}`,
            ...(row.principal_kind ? { principal_kind: row.principal_kind } : {}),
            ...(row.principal_id ? { principal_id: row.principal_id } : {}),
          },
        }).catch(err => {
          if (!isMissingDerivedCoverageSchemaError(err)) throw err;
          return { noopAdvanced: false, held: false };
        });
        if (marked.noopAdvanced) {
          outcome.facts_backstop = { skipped: 'body_unchanged' };
        } else if (marked.held) {
          outcome.facts_backstop = { skipped: 'held' };
        } else {
          queue('facts-backstop', { visibility });
        }
      }
    } else if (prepared?.observedRevision !== null) {
      const skipReason = typeof (outcome.facts_backstop as { skipped?: unknown } | undefined)?.skipped === 'string'
        ? String((outcome.facts_backstop as { skipped: string }).skipped)
        : undefined;
      if (skipReason === undefined) {
        const seg = isSegmentedPage(snapshot.page);
        const opName = row.operation ?? '';
        const isSegmentedProtectedFenceOp =
          SEGMENTED_PROTECTED_FENCE_ONLY_OPERATIONS.has(opName)
          || (opName === 'remember' && (row.intent as { fence?: unknown } | null)?.fence === true);
        if (seg && isSegmentedProtectedFenceOp && opts.beforeSnapshot?.revision) {
          await advanceCoverageOnFactsFenceRewriteSql(tx, {
            pageId: Number(snapshot.page.id),
            readRevision: snapshot.revision,
            bodyGeneration: snapshot.bodyGeneration ?? null,
            previousRevision: opts.beforeSnapshot.revision,
            previousBodyGeneration: opts.beforeSnapshot.bodyGeneration ?? null,
            inTransaction: true,
            lockedPage,
          }).catch(err => {
            if (!isMissingDerivedCoverageSchemaError(err)) throw err;
          });
        } else {
          const isNonBodyOp =
            NON_BODY_COVERAGE_ADVANCE_OPERATIONS.has(opName)
            || (!seg && INLINE_ONLY_NON_BODY_COVERAGE_ADVANCE_OPERATIONS.has(opName))
            || (row.operation === 'submit_job' && String(row.intent?.kind ?? '').startsWith('managed_maintenance_'));
          if (isNonBodyOp) {
            await advanceCoveredRevisionOnNonBodyWriteSql(tx, {
              pageId: Number(snapshot.page.id),
              readRevision: snapshot.revision,
              extractableHash: seg ? null : computeExtractableContentHash(snapshot.page.compiled_truth),
              bodyGeneration: seg ? (snapshot.bodyGeneration ?? null) : null,
              inTransaction: true,
              lockedPage,
            }).catch(err => {
              if (!isMissingDerivedCoverageSchemaError(err)) throw err;
            });
          }
        }
      } else if (skipReason !== 'backstop_error') {
        const segSkip = isSegmentedPage(snapshot.page);
        await clearStaleFactsAuthorityOnSkipSql(tx, {
          pageId: Number(snapshot.page.id),
          revision: snapshot.revision,
          reason: skipReason,
          preserveCovered: skipReason === 'body_unchanged',
          ...(skipReason === 'body_unchanged' && !segSkip ? { extractableHash: computeExtractableContentHash(snapshot.page.compiled_truth) } : {}),
          inTransaction: true,
          lockedPage,
        }).catch(err => {
          if (!isMissingDerivedCoverageSchemaError(err)) throw err;
        });
      }
    }
    // The links effect is inserted with the others, gated in SQL on auto_link and mcp.remote_auto_links.
    if (queuesMentionLinks(row, prepared)) queued.push({ kind: 'links', data: { ...data, ...(prepared?.mentionRange ? { range: prepared.mentionRange } : {}) }, gated: true });
    // #5876: the Life Chronicle decision is a ledger row, not an effect; the `chronicle` cycle phase executes it.
    await recordChronicleDecision(tx, row, snapshot, outcome);
  } else if (opts.pageTargets?.length && !prepared?.deferEmbedding) queue('embedding', { version: 2, targets: opts.pageTargets });
  const inserted = queued.length ? await tx.insertPublicationEffects({ requestId: row.id, revision: revision ?? null, sourceId: row.source_id,
    sourceIncarnation: row.source_incarnation, worktreeId: row.worktree_id, effects: queued }) : [];
  if (queued.some(effect => effect.kind === 'links')) {
    if (inserted.includes('links')) outcome.auto_links = { ...(outcome.auto_links as Record<string, unknown> | undefined), mention_links: 'queued' };
    if (!opts.deferBatchReconcile) await reconcileFinishedBatch(tx, row);
  }
}

/**
 * Whether a publication of this request queues a mention `links` effect: a remote page write without trusted
 * auto-linking. #7122: an append_page queues one only when it appended to the compiled truth (`mentionRange`).
 */
export function queuesMentionLinks(row: Partial<Pick<WriteRequest, 'operation' | 'authority'>>, prepared?: Pick<PreparedMutation, 'mentionRange'>): boolean {
  if (!row.authority || !row.operation || (row.authority.autoLinkTrusted ?? !row.authority.remote)) return false;
  return REMOTE_MENTION_OPERATIONS.includes(row.operation) || (row.operation === 'append_page' && !!prepared?.mentionRange);
}

/**
 * #6007: when the last unfinished page of a `put_pages` batch publishes, its
 * earlier pages' links effects may have run before this page existed; re-arm
 * them once so forward references inside the batch resolve, with no client poll.
 */
export async function reconcileFinishedBatch(tx: BrainEngine, row: EffectRequest & Partial<Pick<WriteRequest, 'intent' | 'principal_kind' | 'principal_id'>>): Promise<void> {
  const batch = row.intent?.page_batch as { id?: unknown; size?: unknown } | undefined;
  if (!batch || typeof batch.id !== 'string' || typeof batch.size !== 'number' || batch.size < 2 || !row.principal_kind || !row.principal_id) return;
  const siblings = (await tx.readWriteRequestsByRequestIds(row.principal_kind, row.principal_id, pageBatchChildRequestIds(batch.id, batch.size)))
    .filter(sibling => sibling.id !== row.id && (sibling.intent?.page_batch as { id?: unknown } | undefined)?.id === batch.id);
  if (siblings.some(sibling => !['committed', 'conflict', 'failed', 'cancelled'].includes(sibling.state))) return;
  await queueLinksReconcile(tx, { sourceId: row.source_id, requestIds: [row.id, ...siblings.filter(sibling => sibling.state === 'committed').map(sibling => sibling.id)] });
}

/**
 * Re-arm the `links` effects of requests published together (a batch), so each
 * page's mention links resolve against every page the batch created. Call it
 * in the transaction that commits the batch's last page, or after it. An effect
 * whose page changed since finishes as superseded; a claimed effect loses its
 * claim and runs again. `slugs` narrows the re-armed effects to those pages.
 * Each effect is re-armed at most once (`data.batch_reconciled`), so repeated
 * status reads of a finished batch do not redo the work. Returns how many were re-armed.
 */
export async function queueLinksReconcile(tx: Pick<BrainEngine, 'rearmLinksEffects'>, opts: { sourceId: string; requestIds: readonly string[]; slugs?: readonly string[] }): Promise<number> {
  if (!opts.requestIds.length) return 0;
  return tx.rearmLinksEffects(opts);
}

/**
 * A keyless brain (`init --no-embedding`: `embedding_disabled` on the file or
 * DB plane, the same pair the embedding effect refuses on) reports
 * `embedding_state: "disabled"` (agent-first operator wave E5): its
 * embedding effect settles as skipped, so "queued" would promise vectors that
 * never arrive.
 */
async function embeddingDisabled(tx: BrainEngine): Promise<boolean> {
  let fileDisabled = false;
  try { fileDisabled = loadConfig()?.embedding_disabled === true; } catch { /* silent-read-ok: mounted brain checks DB embedding_disabled when host config.json is unreadable */ }
  if (fileDisabled) return true;
  return (await tx.getConfig('embedding_disabled')) === 'true';
}

/** GBRA-133: the `pid:nonce:start` key of the owner an effect's `claim_owner` stamp names (the request side's key, consumer.ts). */
export const EFFECT_OWNER_KEY_SQL = (e: string) =>
  `concat_ws(':',${e}.claim_owner->'owner'->>'pid',${e}.claim_owner->'owner'->>'nonce',${e}.claim_owner->'owner'->>'start')`;
/**
 * GBRA-133: a running effect with no recovery record whose stamp of its current token names an owner in `param`, the
 * owners the consumer proved dead (`claimOwnerProvablyDead`). It is claimable now, not when its 2-minute lease runs out:
 * the takeover mints a new token, so the dead owner's outcome writes (each a compare-and-set on the token) cannot land, and
 * the Git and mirror kinds still take the worktree's native lock first. An effect holding a recovery record keeps its own
 * path (`selectEffectRecoveries` under the native lock).
 */
export const DEAD_OWNER_EFFECT_SQL = (e: string, param: string) => `${e}.state='running' AND ${e}.recovery IS NULL
  AND ${e}.claim_owner->>'token'=${e}.execution_token::text AND ${EFFECT_OWNER_KEY_SQL(e)}=ANY(${param}::text[])`;
/** The `claim_owner` stamp of the claim minting `token`: this process (`claimOwner`). */
export const effectClaimStamp = (token: string) => JSON.stringify({ token, owner: claimOwner() });

/**
 * Claims release their database connection before waiting for a filesystem lock/provider. Nothing on a refresh-fenced worktree is claimed.
 * `deadOwners` (GBRA-133): owner keys the consumer proved dead, whose running effects are claimable before their lease lapses.
 */
export async function claimPersistenceEffect(engine: BrainEngine, hostId: string, deadOwners: readonly string[] = []): Promise<PersistenceEffect | null> {
  return engine.transactionDirect(async tx => {
    await declarePersistenceProtocol(tx);
    const candidate = await tx.selectClaimableEffect<PersistenceEffect>(hostId, deadOwners);
    if (!candidate) return null;
    const token = randomUUID();
    const claimed = await tx.stampEffectClaim<PersistenceEffect>({ id: candidate.id, token, ownerJson: effectClaimStamp(token) });
    return claimed;
  }, { pipelineFirst: isPersistenceDeclaration });
}

/** #5530: an effect that commits exactly one recorded file (not a withdrawal walk or a source scan). */
export function singleFileGitEffect(effect: PersistenceEffect): boolean {
  return effect.kind === 'git' && typeof effect.data.relative_path === 'string' && effect.data.version === undefined
    && !effect.data.source_scan && effect.data.targets === undefined;
}

/**
 * GBRA-130 A-12: what a request's withdrawal mirror proves about its pages, read
 * when a Git or embedding attempt executes. `pending`: the mirror is queued or
 * running (a retry-effects requeue lands between the claim and the attempt), so
 * the attempt waits. `published`: pages whose file the mirror rewrote (its
 * recovery records each one, `data.published`); a cursor position is no proof,
 * since the mirror also passes pages it skipped or found without a file.
 * `passed`: pages the mirror moved past without parking or awaiting a retry; it
 * never revisits them. `files`: the hash of the bytes the mirror wrote to each
 * published page's file and the revision it rendered (`data.published_files`).
 */
export interface MirrorGate { state: 'pending' | 'failed' | 'committed'; published: Set<string>; passed: Set<string>; files: Map<string, { hash: string; revision: string }> }

/**
 * Per request id, the gate of its withdrawal mirror: every mirror that has not
 * committed, and a committed one that recorded its publications. A request
 * without such a mirror is absent and its work is unrestricted.
 */
export async function mirrorGates(engine: Pick<BrainEngine, 'readMirrorGateRows'>, requestIds: readonly string[]): Promise<Map<string, MirrorGate>> {
  if (!requestIds.length) return new Map();
  const rows = await engine.readMirrorGateRows([...new Set(requestIds)]) as Array<{ request_id: string; state: PersistenceEffect['state']; data: PersistenceEffect['data'] }>;
  return new Map(rows.map(({ request_id, state, data }) => {
    const after = data.after_slug;
    const unfinished = new Set([...(data.parked ?? []).flatMap(entry => entry.slug ? [entry.slug] : []), ...(data.retry_slugs ?? [])]);
    const passed = (data.targets ?? []).filter(target => after !== undefined && target.slug <= after && !unfinished.has(target.slug)).map(target => target.slug);
    return [request_id, { state: state === 'queued' || state === 'running' ? 'pending' : state, published: new Set(data.published ?? []), passed: new Set(passed),
      files: new Map(Object.entries(data.published_files ?? {})) }];
  }));
}

/**
 * GBRA-130 A-12: once a request's withdrawal mirror has committed, the Git and
 * embedding targets parked behind it (`withdrawal_mirror_failed`) get another
 * attempt with no operator retry: a scan revisits them first
 * (`data.retry_slugs`), a single-target effect runs again. Other parked targets
 * stay parked, and a claimed effect is left to its claim. The mirror's commit
 * calls this in its own transaction; each effect pass calls it again for the
 * requests it touched, for a park that settled after a concurrent mirror commit.
 */
const REARMABLE = `e.request_id=ANY($1::uuid[])
    AND e.kind IN ('git','embedding') AND e.state IN ('queued','failed') AND e.execution_token IS NULL AND e.recovery IS NULL AND NOT (e.data ? 'settled')
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(e.data->'parked','[]'::jsonb)) AS p(target) WHERE p.target->>'error_code'=$2)
    AND EXISTS (SELECT 1 FROM persistence_effects m WHERE m.request_id=e.request_id AND m.kind='withdrawal-mirror' AND m.state='committed')`;

/** Whether any of these requests has a target rearmWithheldTargets would re-arm; a pass opens its re-arm transaction only then. */
export async function hasRearmableTargets(engine: SqlEngine, requestIds: readonly string[]): Promise<boolean> {
  requireLegacyPart5Sql(engine, 'hasRearmableTargets');
  if (!requestIds.length) return false;
  return (await engine.executeRaw(`SELECT 1 FROM persistence_effects e WHERE ${REARMABLE} LIMIT 1`, [[...new Set(requestIds)], WITHHELD_BY_MIRROR])).length > 0;
}

export async function rearmWithheldTargets(engine: SqlEngine, requestIds: readonly string[]): Promise<number> {
  if (!requestIds.length) return 0;
  const rows = await engine.executeRaw<PersistenceEffect>(`SELECT e.* FROM persistence_effects e WHERE ${REARMABLE}
    ORDER BY e.id FOR UPDATE OF e SKIP LOCKED`, [[...new Set(requestIds)], WITHHELD_BY_MIRROR]);
  for (const effect of rows) {
    const { parked = [], ...data } = effect.data;
    const kept = parked.filter(entry => entry.error_code !== WITHHELD_BY_MIRROR);
    const scanning = data.targets !== undefined || data.source_scan === true;
    const slugs = scanning ? parked.flatMap(entry => entry.error_code === WITHHELD_BY_MIRROR && entry.slug ? [entry.slug] : []) : [];
    const retrying = [...new Set([...(data.retry_slugs ?? []), ...slugs])];
    await engine.executeRaw(`UPDATE persistence_effects SET state='queued',data=$2::text::jsonb,error_code=NULL,claim_expires_at=NULL,claim_owner=NULL,
      next_attempt_at=now(),updated_at=now() WHERE id=$1 AND execution_token IS NULL AND recovery IS NULL AND ${PERSISTENCE_PROTOCOL_PREDICATE}`,
    [effect.id, JSON.stringify({ ...data, ...(kept.length ? { parked: kept } : {}), ...(retrying.length ? { retry_slugs: retrying } : {}),
      ...(effect.kind === 'embedding' ? { embedding_attempt_base: effect.attempts } : {}) })]);
  }
  return rows.length;
}

/**
 * #5530: claim up to `limit` more ready single-file Git effects for one
 * worktree, under the same readiness, recovery and withdrawal-mirror ordering
 * rules as claimPersistenceEffect, so the runner commits them together.
 */
export async function claimCoalescedGitEffects(engine: BrainEngine, hostId: string, worktreeId: string, limit: number,
  deadOwners: readonly string[] = []): Promise<PersistenceEffect[]> {
  requireLegacyPart5Sql(engine, 'claimCoalescedGitEffects');
  if (limit <= 0) return [];
  const rows = await engine.transactionDirect(async tx => {
    await declarePersistenceProtocol(tx);
    // The worktree-wide conditions (owner, refresh fence, recovery blocks) are one
    // InitPlan, so the claim walks persistence_effects_pending in order and stops at
    // $3 rows instead of probing every ready effect of the worktree.
    return tx.executeRaw<PersistenceEffect>(`WITH ready AS (SELECT e.id,gen_random_uuid() AS token FROM persistence_effects e
      WHERE EXISTS (SELECT 1 FROM persistence_worktrees w WHERE w.id=$2::uuid AND w.owner_host_id=$1::uuid
        AND ${refreshFenceClear('w', 'id')}
        AND NOT EXISTS (SELECT 1 FROM persistence_effects blocked WHERE blocked.worktree_id=w.id AND blocked.recovery IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM persistence_requests blocked WHERE blocked.worktree_id=w.id AND blocked.recovery IS NOT NULL))
      AND e.worktree_id=$2::uuid AND e.kind='git' AND e.data ? 'relative_path'
      AND NOT (e.data ? 'targets') AND NOT (e.data ? 'source_scan') AND NOT (e.data ? 'version')
      AND (e.state='queued' OR e.state='running' AND e.claim_expires_at<now() OR ${DEAD_OWNER_EFFECT_SQL('e', '$4')}) AND e.next_attempt_at<=now()
      AND e.recovery IS NULL
      AND NOT EXISTS (SELECT 1 FROM persistence_effects mirror
        WHERE mirror.request_id=e.request_id AND mirror.kind='withdrawal-mirror' AND mirror.state IN ('queued','running'))
      ORDER BY e.next_attempt_at,e.id LIMIT $3 FOR UPDATE OF e SKIP LOCKED)
      UPDATE persistence_effects p SET state='running',execution_token=ready.token,
      claim_owner=jsonb_build_object('token',ready.token::text,'owner',$5::text::jsonb),
      claim_expires_at=now()+interval '2 minutes',attempts=attempts+1,updated_at=now()
      FROM ready WHERE p.id=ready.id RETURNING p.*`, [hostId, worktreeId, limit, [...deadOwners], JSON.stringify(claimOwner())]);
  }, { pipelineFirst: isPersistenceDeclaration });
  return rows.sort((a, b) => Number(a.id) - Number(b.id));
}

/** When this process started; on PGLite no claim written earlier can belong to a live owner. */
export const PROCESS_STARTED_AT = new Date(performance.timeOrigin);
/**
 * #9227: the instant before which every running claim on this brain is abandoned, or null when this process cannot
 * prove it. Only a PGLite engine that holds its datastore lock proves it: no other process can have renewed a claim
 * since this one started, so the owner of an older claim has exited. A process without the lock, and every Postgres
 * brain, gets null and releases nothing here.
 */
export function abandonedClaimCutoff(engine: BrainEngine): Date | null {
  if (engine.kind !== 'pglite') return null;
  const root = (engine as { [ENGINE_ROOT]?: { holdsDatastoreLock?: () => boolean } })[ENGINE_ROOT];
  return root?.holdsDatastoreLock?.() === true ? PROCESS_STARTED_AT : null;
}
/**
 * PGLite only, and only while this engine holds the datastore lock (`abandonedClaimCutoff`): the datastore admits one
 * process, and this one opened it at `processStartedAt`, so a claim last written before then was held by an owner
 * that has exited (a crash or SIGKILL). Release those claims now instead of
 * waiting out their leases (effects 2 minutes, requests 30 s); a withdrawal
 * mirror left running would otherwise also hold back writes to its pages.
 * Claims with a recovery record stay with the recovery path.
 */
/**
 * `chargePreparing` (#6278, the `preparation_deadlines` switch): a request whose
 * dead owner stamped the reclaimed claim `preparing` is charged one preparation
 * attempt, the same rule as the Postgres expired-claim sweep (consumer.ts), so a
 * kill loop reaches `persistence.max_preparation_attempts`.
 */
export async function releaseAbandonedClaims(engine: BrainEngine, processStartedAt: Date, chargePreparing = false): Promise<number> {
  if (!abandonedClaimCutoff(engine)) return 0;
  const effects = await engine.executeRaw(`UPDATE persistence_effects SET state='queued',execution_token=NULL,claim_expires_at=NULL,claim_owner=NULL,
    next_attempt_at=LEAST(next_attempt_at,now()) WHERE state='running' AND recovery IS NULL AND updated_at<$1::timestamptz
    AND ${PERSISTENCE_PROTOCOL_PREDICATE} RETURNING id`, [processStartedAt.toISOString()]);
  const requests = await engine.executeRaw(`UPDATE persistence_requests r SET state='queued',execution_token=NULL,claim_expires_at=NULL,
    preparation_attempts=preparation_attempts+CASE WHEN $2::boolean THEN ${EXPIRED_PREPARING_CHARGE_SQL('r')} ELSE 0 END
    WHERE state='running' AND recovery IS NULL AND publication_started=false AND updated_at<$1::timestamptz
    AND ${PERSISTENCE_PROTOCOL_PREDICATE} RETURNING id`, [processStartedAt.toISOString(), chargePreparing]);
  return effects.length + requests.length;
}

/** @internal Claim renewals made between the pieces of a segmented page's file (effectClaimKeeper), by effect kind, for the bounded-work test. Counts, not time. */
export const effectClaimWork: Record<string, number> = {};

/**
 * Called between the pieces of a long read or write under a withdrawal-mirror or Git claim (a segmented page's file
 * rendered, staged or compared): renews the 2-minute claim once `intervalMs` has passed since the last renewal, also
 * while the mirror holds its recovery record, and refuses with `write_claim_lost` once the claim moved.
 */
export function effectClaimKeeper(engine: BrainEngine, effect: PersistenceEffect, intervalMs: number): () => Promise<void> {
  let last = performance.now();
  return async () => {
    if (performance.now() - last < intervalMs) return;
    last = performance.now();
    effectClaimWork[effect.kind] = (effectClaimWork[effect.kind] ?? 0) + 1;
    const rows = await engine.executeRawDirect(`UPDATE persistence_effects SET claim_expires_at=now()+interval '2 minutes',updated_at=now()
      WHERE id=$1 AND execution_token=$2::uuid AND state='running' AND ${PERSISTENCE_PROTOCOL_PREDICATE} RETURNING id`, [effect.id, effect.execution_token]);
    if (rows.length !== 1) throw opError('write_claim_lost', 'The effect claim changed.',
      `Another worker took over this ${effect.kind} effect of source ${effect.source_id} (its claim expired or was reassigned), so this attempt stopped; the current holder finishes it. Inspect the owner's effects rather than retrying by hand.`,
      { fix: readFix(`Shows source ${effect.source_id}'s canonical owner with its blocking, retrying and parked effects, read-only.`,
        { argv: ['gbrain', 'sources', 'writer', 'status', '--source', effect.source_id, '--json'] }) });
  };
}

/** Extends the claim's lease; `direct` runs it on the Postgres direct lane, outside the pooled transactions. */
export async function renewPersistenceEffectClaim(engine: Pick<BrainEngine, 'renewEffectClaim'>, effect: PersistenceEffect, opts?: { direct?: boolean }): Promise<boolean> {
  return engine.renewEffectClaim({ id: effect.id, token: effect.execution_token }, opts);
}

export async function advanceEffectCursor(engine: Pick<BrainEngine, 'advanceEffectRow' | 'requeueEffectRow'>, effect: PersistenceEffect, slug: string): Promise<void> {
  const retrying = effect.data.retry_slugs ?? [];
  if (retrying.includes(slug)) {
    // A retried parked target finishes without moving the scan cursor. Each
    // remaining retried target keeps a single authorized attempt.
    const { retry_slugs: _retry, target_failures: _failures, failing_target: _target, ...data } = effect.data;
    const remaining = retrying.filter(candidate => candidate !== slug);
    await requeueEffect(engine, effect, remaining.length ? { ...data, retry_slugs: remaining, target_failures: PARK_AFTER_FAILURES - 1 } : data, null, 0);
    return;
  }
  await engine.advanceEffectRow({ id: effect.id, token: effect.execution_token, slug });
}

/** An effect with parked targets finishes as failed (`targets_parked`), never as committed. */
export async function completeEffect(engine: Pick<BrainEngine, 'completeEffectRow'>, effect: PersistenceEffect, outcome: Record<string, unknown> = {}): Promise<void> {
  await faultPoint(EFFECT_FAULT_POINTS[effect.kind], { effectId: effect.id, requestId: effect.request_id, sourceId: effect.source_id });
  await engine.completeEffectRow({ id: effect.id, token: effect.execution_token, outcomeJson: JSON.stringify(outcome) });
}
export async function retryEffect(engine: Pick<BrainEngine, 'retryEffectRow'>, effect: PersistenceEffect, reason: string, delayMs = 1000): Promise<void> {
  await engine.retryEffectRow({ id: effect.id, token: effect.execution_token, reason, delayMs });
}
/** GBRA-133: the longest a `writer_busy` effect waits before its next claim. */
export const BUSY_RETRY_MAX_MS = 60_000;
/**
 * GBRA-133: a `writer_busy` retry backs off per consecutive busy retry (250 ms doubling to `BUSY_RETRY_MAX_MS`), so a
 * catch-up that cannot take the worktree stops claiming its effects several times a second. A streak whose last busy
 * retry is over two caps old starts again. It never parks: contention says nothing about the target.
 */
export async function retryBusyEffect(engine: Pick<BrainEngine, 'retryBusyEffectRow'>, effect: PersistenceEffect, now = Date.now()): Promise<void> {
  const last = Date.parse(effect.data.busy_at ?? '');
  const streak = Number.isFinite(last) && now - last < 2 * BUSY_RETRY_MAX_MS ? (effect.data.busy_retries ?? 0) + 1 : 1;
  const busy = { busy_retries: streak, busy_since: streak > 1 && effect.data.busy_since ? effect.data.busy_since : new Date(now).toISOString(), busy_at: new Date(now).toISOString() };
  await engine.retryBusyEffectRow({ id: effect.id, token: effect.execution_token, dataJson: JSON.stringify(busy), delayMs: Math.min(BUSY_RETRY_MAX_MS, 250 * 2 ** Math.min(streak - 1, 8)) });
}
/** Merge any DB-side `head_pins` stamped concurrently by `withdrawal-mirror` under a row lock so full-data requeue/park never clobbers them. */
async function withFreshGitHeadPins(
  engine: Partial<Pick<BrainEngine, 'transaction' | 'executeRaw'>>,
  effect: PersistenceEffect,
  data: PersistenceEffect['data'],
  write: (target: Partial<BrainEngine>, mergedData: PersistenceEffect['data']) => Promise<void>,
): Promise<void> {
  if (effect.kind === 'git' && effect.data.targets?.length && typeof engine.transaction === 'function' && typeof engine.executeRaw === 'function') {
    await engine.transaction(async tx => {
      const dbPins = await readFreshGitHeadPins(tx, effect.id, true);
      const merged = dbPins ? { ...data, head_pins: { ...(data.head_pins ?? {}), ...dbPins } } : data;
      await write(tx, merged);
    });
    return;
  }
  await write(engine, data);
}

/** Release a claim with replacement bookkeeping; parking never applies while recovery is recorded. */
export async function requeueEffect(engine: Pick<BrainEngine, 'requeueEffectRow'> & Partial<Pick<BrainEngine, 'transaction' | 'executeRaw'>>, effect: PersistenceEffect, data: PersistenceEffect['data'], reason: string | null, delayMs: number): Promise<void> {
  await withFreshGitHeadPins(engine, effect, data, async (target, merged) => {
    await (target as Pick<BrainEngine, 'requeueEffectRow'>).requeueEffectRow({ id: effect.id, token: effect.execution_token, dataJson: JSON.stringify(merged), reason, delayMs });
  });
}
export async function parkEffect(engine: Pick<BrainEngine, 'parkEffectRow'> & Partial<Pick<BrainEngine, 'transaction' | 'executeRaw'>>, effect: PersistenceEffect, data: PersistenceEffect['data']): Promise<void> {
  await withFreshGitHeadPins(engine, effect, data, async (target, merged) => {
    await (target as Pick<BrainEngine, 'parkEffectRow'>).parkEffectRow({ id: effect.id, token: effect.execution_token, dataJson: JSON.stringify(merged) });
  });
}
export async function failEffect(engine: Pick<BrainEngine, 'failEffectRow'>, effect: PersistenceEffect, reason: string): Promise<void> {
  await engine.failEffectRow({ id: effect.id, token: effect.execution_token, reason });
}

/**
 * GST-5715 (Loop 3 #1): find the oldest unresolved non-push-only Git effect touching `relPath` (worktree-relative),
 * `slug`, or `pageId` in this source incarnation, ordered by durable `id ASC`.
 * Returns `{ status: 'none' }` when no open Git effect touches this target, `{ status: 'pinned', pin }` when the oldest
 * unresolved effect carries a valid `GitHeadPin`, or `{ status: 'unproven' }` when an open effect lacks a valid pin.
 */
export async function findOldestUnresolvedGitEffectPin(
  engine: SqlEngine,
  sourceId: string,
  sourceIncarnation: string,
  worktreeId: string,
  relPath: string,
  slug: string,
  pageId: number | null,
): Promise<{ status: 'none' } | { status: 'pinned'; pin: GitHeadPin } | { status: 'unproven' }> {
  const deletedTargetLiveSql = `(
    e.data ? 'deleted_target'
    AND COALESCE(e.data->'deleted_target'->>'push_only', 'false') <> 'true'
    AND (
      COALESCE(e.data->>'deleted_target_done', 'false') <> 'true'
      OR (e.data ? 'retry_slugs' AND jsonb_typeof(e.data->'retry_slugs') = 'array'
          AND e.data->'retry_slugs' @> to_jsonb(COALESCE(e.data->'deleted_target'->>'slug', e.data->'deleted_target'->>'relative_path')))
      OR (e.data ? 'parked' AND jsonb_typeof(e.data->'parked') = 'array' AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(e.data->'parked') p
          WHERE COALESCE(p->>'slug', '') = '' OR p->>'slug' = COALESCE(e.data->'deleted_target'->>'slug', e.data->'deleted_target'->>'relative_path')
      ))
    )
  )`;
  const deletedTargetsLiveItemSql = `(
    COALESCE(dt->>'push_only', 'false') <> 'true'
    AND (
      NOT (e.data ? 'deleted_targets_done' AND jsonb_typeof(e.data->'deleted_targets_done') = 'array'
           AND e.data->'deleted_targets_done' @> to_jsonb(COALESCE(dt->>'slug', dt->>'relative_path')))
      OR (e.data ? 'retry_slugs' AND jsonb_typeof(e.data->'retry_slugs') = 'array'
          AND e.data->'retry_slugs' @> to_jsonb(COALESCE(dt->>'slug', dt->>'relative_path')))
      OR (e.data ? 'parked' AND jsonb_typeof(e.data->'parked') = 'array' AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(e.data->'parked') p
          WHERE COALESCE(p->>'slug', '') = '' OR p->>'slug' = COALESCE(dt->>'slug', dt->>'relative_path')
      ))
    )
  )`;
  const rows = await engine.executeRaw<{ data: PersistenceEffect['data'] }>(
    `SELECT e.data FROM persistence_effects e
     JOIN persistence_requests r ON r.id = e.request_id
     WHERE r.source_id = $1 AND r.source_incarnation = $2::uuid AND e.worktree_id = $3::uuid
       AND e.kind = 'git'
       AND (e.recovery IS NOT NULL OR (e.state <> 'committed' AND NOT (e.data ? 'settled')))
       AND COALESCE(e.data->>'push_only', 'false') <> 'true'
       AND (
         e.data->>'relative_path' = $4
         OR (
           NOT (e.data ? 'deleted_target')
           AND NOT (e.data ? 'deleted_targets')
           AND COALESCE(e.data->>'version', '') NOT IN ('2', '3')
           AND (r.slug = $5 OR ($6::int IS NOT NULL AND r.page_id = $6::int))
         )
         OR (
           ${deletedTargetLiveSql}
           AND (
             e.data->'deleted_target'->>'relative_path' = $4
             OR r.slug = $5
             OR ($6::int IS NOT NULL AND r.page_id = $6::int)
           )
         )
         OR (
           e.data ? 'deleted_targets' AND jsonb_typeof(e.data->'deleted_targets') = 'array'
           AND EXISTS (
             SELECT 1 FROM jsonb_array_elements(e.data->'deleted_targets') dt
             WHERE ${deletedTargetsLiveItemSql}
               AND (dt->>'relative_path' = $4 OR dt->>'slug' = $5)
           )
         )
         OR (
           e.data ? 'head_pins' AND jsonb_typeof(e.data->'head_pins') = 'object' AND (e.data->'head_pins' ? $4)
           AND NOT (
             e.data ? 'deleted_target'
             AND e.data->'deleted_target'->>'relative_path' = $4
             AND NOT ${deletedTargetLiveSql}
           )
           AND NOT (
             e.data ? 'deleted_targets' AND jsonb_typeof(e.data->'deleted_targets') = 'array'
             AND EXISTS (
               SELECT 1 FROM jsonb_array_elements(e.data->'deleted_targets') dt
               WHERE dt->>'relative_path' = $4 AND NOT ${deletedTargetsLiveItemSql}
             )
           )
         )
         OR (e.data->>'version' IN ('2', '3') AND (
           NOT (e.data ? 'targets') OR jsonb_typeof(e.data->'targets') IS DISTINCT FROM 'array'
           OR e.data->'targets' @> jsonb_build_array(jsonb_build_object('slug', $5))
           OR ($6::int IS NOT NULL AND e.data->'targets' @> jsonb_build_array(jsonb_build_object('page_id', $6::int)))
         ))
       )
     ORDER BY e.id ASC LIMIT 1`,
    [sourceId, sourceIncarnation, worktreeId, relPath, slug, pageId],
  );
  if (!rows.length) return { status: 'none' };
  const data = rows[0]!.data;
  if (data.version === 2 || data.version === 3) {
    const dt = data.deleted_target;
    const dtKey = dt ? (dt.slug ?? dt.relative_path) : undefined;
    const dtRetrying = dtKey !== undefined && Array.isArray(data.retry_slugs) && data.retry_slugs.includes(dtKey);
    const dtParked = dtKey !== undefined && Array.isArray(data.parked)
      && data.parked.some(entry => !entry?.slug || entry.slug === dtKey);
    const deletedLive = Boolean(dt) && dt?.push_only !== true
      && (data.deleted_target_done !== true || dtRetrying || dtParked);
    const doneSet = new Set(Array.isArray(data.deleted_targets_done) ? data.deleted_targets_done : []);
    const matchedMulti = Array.isArray(data.deleted_targets)
      ? data.deleted_targets.find(item => item.relative_path === relPath || item.slug === slug)
      : undefined;
    const multiKey = matchedMulti ? (matchedMulti.slug ?? matchedMulti.relative_path) : undefined;
    const multiRetrying = multiKey !== undefined && Array.isArray(data.retry_slugs) && data.retry_slugs.includes(multiKey);
    const multiParked = multiKey !== undefined && Array.isArray(data.parked)
      && data.parked.some(entry => !entry?.slug || entry.slug === multiKey);
    const multiLive = Boolean(matchedMulti) && matchedMulti?.push_only !== true
      && (!doneSet.has(multiKey!) || multiRetrying || multiParked);
    const stalePin = (dt?.relative_path === relPath && !deletedLive)
      || (matchedMulti?.relative_path === relPath && !multiLive);
    const headPin = data.head_pins && typeof data.head_pins === 'object' && !stalePin
      ? data.head_pins[relPath]
      : undefined;
    const pin = headPin
      ?? (deletedLive && dt?.relative_path === relPath ? dt.head_pin : undefined)
      ?? (multiLive && matchedMulti?.relative_path === relPath ? matchedMulti.head_pin : undefined);
    return isGitHeadPin(pin) ? { status: 'pinned', pin } : { status: 'unproven' };
  }
  return isGitHeadPin(data.head_pin) ? { status: 'pinned', pin: data.head_pin } : { status: 'unproven' };
}

/**
 * #9227: what a classic write's receipt says about Git, read from its Git effect each time the receipt is read. Its
 * publication stored `git_state: queued` (`queuePublicationEffects`) and nothing rewrites it, so the effect row is the
 * live answer: `committed` with the commit's oid (an effect that recorded none, from an older build or a file Git
 * already held, reads `committed` without one), `superseded`, `skipped` or `failed` with the reason, `retrying`
 * with the last attempt's error, `running`, `recovering`, and `queued` only while the effect is queued. Null when the
 * request has no Git effect row.
 */
export async function gitReceiptState(engine: SqlEngine, requestId: string): Promise<{ git_state: string; git_commit?: string; git_reason?: string } | null> {
  const [row] = await engine.executeRaw<{ state: string; error_code: string | null; recovering: boolean; outcome: Record<string, unknown> | null }>(
    `SELECT state,error_code,outcome,recovery IS NOT NULL AS recovering FROM persistence_effects WHERE request_id=$1::uuid AND kind='git' ORDER BY id DESC LIMIT 1`, [requestId]);
  if (!row) return null;
  const reason = (value: unknown) => typeof value === 'string' && /^[a-z_]{1,80}$/.test(value) ? { git_reason: value } : {};
  if (row.recovering) return { git_state: 'recovering' };
  if (row.state === 'failed') return { git_state: 'failed', ...reason(row.error_code) };
  if (row.state === 'queued') return row.error_code ? { git_state: 'retrying', ...reason(row.error_code) } : { git_state: 'queued' };
  if (row.state !== 'committed') return { git_state: row.state };
  const git = row.outcome?.git;
  if (git === 'superseded' || git === 'skipped') return { git_state: git, ...reason(row.outcome?.reason) };
  const commit = row.outcome?.commit;
  return {
    git_state: 'committed',
    ...(typeof commit === 'string' && /^[0-9a-f]{40,64}$/.test(commit) ? { git_commit: commit } : {}),
    ...(row.outcome?.reason === 'partial_superseded' ? { git_reason: 'partial_superseded' } : {}),
  };
}

/** Only public kind/state/reason, aggregated so withdrawal page counts cannot leak. */
export async function publicEffectsForRequest(engine: SqlEngine, requestId: string): Promise<Array<{ kind: EffectKind; state: string; reason?: string; push?: string; added?: number; removed?: number;
  invalid_targets?: Array<{ slug: string; reason: 'invalid_slug' }> }>> {
  const rows = await engine.executeRaw<{ kind: EffectKind; state: string; error_code: string | null; recovering: boolean; outcome: Record<string, unknown> | null }>(
    'SELECT kind,state,error_code,outcome,recovery IS NOT NULL AS recovering FROM persistence_effects WHERE request_id=$1::uuid ORDER BY kind', [requestId]);
  return rows.filter(row => ['git', 'embedding', 'withdrawal-mirror', 'facts-backstop', 'links'].includes(row.kind)).map(row => {
    const reason = row.error_code ?? row.outcome?.reason;
    const push = row.outcome?.push;
    const invalid = Array.isArray(row.outcome?.skipped_targets) ? (row.outcome.skipped_targets as Array<{ slug: string; reason: string }>)
      .filter(target => target.reason === 'invalid_slug').map(target => ({ slug: target.slug, reason: 'invalid_slug' as const })) : [];
    return { kind: row.kind, state: row.recovering ? 'recovering' : row.state === 'failed' ? 'failed' : row.state === 'committed' && row.outcome?.git === 'superseded' ? 'superseded' : row.outcome?.git === 'skipped' || row.outcome?.facts === 'skipped' || row.outcome?.embedding === 'skipped' || row.outcome?.links === 'skipped' ? 'skipped'
      : row.outcome?.facts === 'queued' ? 'dispatched' : row.state,
      ...(typeof reason === 'string' && /^[a-z_]{1,80}$/.test(reason) ? { reason } : {}),
      ...(row.kind === 'git' && (push === 'committed' || push === 'skipped') ? { push } : {}),
      ...(row.kind === 'links' && row.outcome?.links === 'committed' ? { added: Number(row.outcome.added), removed: Number(row.outcome.removed) } : {}),
      ...(invalid.length ? { invalid_targets: invalid } : {}),
    };
  });
}
