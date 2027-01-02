import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { SyncOpts, SyncResult } from '../../commands/sync.ts';
import { OperationError } from '../ops/contract.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { pendingConnectorResult, type ManagedConnectorSync } from '../persistence/connector-sync.ts';
import { connectorIdentity } from '../persistence/connector-identity.ts';
import { digest } from '../persistence/digest.ts';
import { ConnectorHoldSession, connectorHoldsResult } from '../connectors/connector-hold-session.ts';
import { ConnectorRunLimitError } from '../connectors/client.ts';
import { connectorDbCursorKey, readConnectorDbCursor, writeConnectorDbCursor } from '../connectors/db-cursor.ts';
import {
  afterConnectorPublish,
  connectorDryRunResult,
  createStagedConnectorGitBatch,
  flushStagedConnectorGit,
  isLeaseLoss,
  publishConnectorPage,
  recordRateLimit,
  runScoped,
  type ConnectorPublishCtx,
  type PublishSummary,
} from '../connectors/api-source.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { prepareAutomaticLinks } from '../persistence/links-preparation.ts';
import { extractManagedStaleLinks } from '../persistence/links-maintenance.ts';
import { assertPublishedWorksSqlCapability, loadActivePublishedWorksSource, withPublishedWorksSync } from './lock.ts';
import { parsePublishedWorksSourceConfig } from './source-config.ts';
import { assertSafePublicUrl, guardedFetch } from './url-resolve.ts';
import { parseFeedXml } from './feed-parse.ts';
import {
  fetchBestEffortCaptionText,
  fetchYouTubeApiHistory,
  fetchYouTubePublicCaptions,
  resolveYouTubeApiKey,
} from './youtube-api.ts';
import { folderRestrictedSql, isDerivationPrivate, privatePagesFilterFragment } from '../search/private-visibility.ts';
import { parseQualifiedFrontmatterTarget } from '../qualified-link-target.ts';
import {
  buildEntityMatcherIndex,
  linkPublishedWork,
  loadLinkableEntities,
  matchesOwnerName,
  ownFeedAuthorMatches,
  publicLinkableSources,
  validateOwnerSlug,
  type EntityMatcherIndex,
  type ValidatedOwner,
} from './linker.ts';
import { shellQuote } from '../shell-quote.ts';
import { decodeResponseText } from './decode-text.ts';
import { assignPinnedSlug, renderedItemText, renderPublishedWorkPage } from './render.ts';
import { captionsDue, captionStatusOf, keptArticle, readSavedWorkPage, renderedTextHash, textOwner, unknownTextHash, withSupplied } from './saved-text.ts';
import { feedAuthorMismatch, rateLimitWaitMs } from './errors.ts';
import {
  PUBLISHED_WORKS_KIND,
  PW_CHECKPOINT_BATCH_SIZE,
  PW_DEFAULT_MAX_HTTP_REQUESTS,
  PW_DEFAULT_MAX_ITEMS,
  PW_DEFAULT_MAX_TOTAL_BYTES,
  PW_DEFAULT_WALL_CLOCK_MS,
  PW_MAX_CAPTION_REPEATS,
  PW_MAX_FEED_BYTES,
  emptyPublishedWorksState,
  normalizePublishedWorksState,
  type FeedConfig,
  type NormalizedWorkItem,
  type OnExistingPolicy,
  type PublishedWorkOrigin,
  type PublishedWorkRole,
  type PublishedWorksSourceConfig,
  type PublishedWorksState,
  type PublishedWorksSyncDeps,
  type RunBudget,
  type SuppressionRecord,
  type WorkRecord,
} from './types.ts';

export const PUBLISHED_WORKS_SUPPRESSIONS_OP = 'published-works-suppressions' as const;

export function suppressionLedgerKey(sourceId: string, incarnation: string): string {
  return digest({ sourceId, incarnation, kind: PUBLISHED_WORKS_KIND, ledger: 'suppressions' });
}

/** The links that more than one work of this source has, known by a work that is, or was until it was removed, stored by its own id. */
export function sharedWorkLinks(state: Pick<PublishedWorksState, 'works' | 'suppressions'>): Set<string> {
  const removed = Object.values(state.suppressions).flatMap(tombstone => tombstone.work ?? []);
  return new Set([...Object.values(state.works), ...removed].filter(work => work.work_key.startsWith('feed:')).map(work => work.display_url));
}

/**
 * #13604: the item under the key its page is, was or will be stored under. An item that shares its link is keyed by its
 * own id, except the one the link's page belongs to: it was alone with the link when it was stored, or removed. That one
 * is known by the id kept in its record; a record from before ids were kept, or a page whose record was reset, by its
 * title and day. Such a record with the provider's captions is nobody's: they can be another episode's.
 */
async function underItsOwnKey(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, state: PublishedWorksState, sharedLinks: ReadonlySet<string>, item: NormalizedWorkItem): Promise<NormalizedWorkItem> {
  const { own_key: own, work_key: link } = item;
  if (!own) return item;
  const apart: NormalizedWorkItem = { ...item, work_key: own, has_explicit_url: false };
  if (state.works[own] || state.suppressions[own]) return apart;
  // Removed before tombstones named their work: nobody can tell which item it was, so none with this link comes back by itself.
  if (state.suppressions[link] && !state.suppressions[link].work) return item;
  const recorded = state.works[link] ?? state.suppressions[link]?.work;
  if (!recorded && await findSameSourceExistingWorkPage(engine, sourceId, own)) return apart;
  if (!item.shares_link && !sharedLinks.has(item.display_url)) return item;
  const first = recorded ?? await findSameSourceExistingWorkPage(engine, sourceId, link);
  const its = first && (recorded?.own_key ? recorded.own_key === own
    : first.title === item.title && first.published_at === item.published_at && (first.transcript_status !== 'available' || Boolean(state.suppressions[link])));
  return its ? { ...item, has_explicit_url: false } : apart;
}

/** Read durable suppressions stored separately from sweep checkpoints so --reset-checkpoint never un-suppresses removed works. */
export async function readDurableSuppressions(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  incarnation: string,
): Promise<Record<string, SuppressionRecord>> {
  const [row] = await engine.executeRaw<{ completed_keys: Array<{ version?: number; items?: Record<string, SuppressionRecord> }> }>(
    'SELECT completed_keys FROM op_checkpoints WHERE op = $1 AND fingerprint = $2',
    [PUBLISHED_WORKS_SUPPRESSIONS_OP, suppressionLedgerKey(sourceId, incarnation)],
  );
  const items = row?.completed_keys?.[0]?.items;
  return items && typeof items === 'object' ? { ...items } : {};
}

export async function writeDurableSuppressions(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  incarnation: string,
  items: Record<string, SuppressionRecord>,
  assertLease?: () => Promise<void>,
): Promise<void> {
  await assertLease?.();
  await engine.executeRaw(
    `INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES($1, $2, $3::text::jsonb)
       ON CONFLICT(op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`,
    [PUBLISHED_WORKS_SUPPRESSIONS_OP, suppressionLedgerKey(sourceId, incarnation), JSON.stringify([{ version: 1, items }])],
  );
}

export function createRunBudget(deps: PublishedWorksSyncDeps = {}): RunBudget {
  const now = deps.now ? deps.now() : Date.now();
  return {
    deadlineAtMs: now + (deps.budget?.wallClockMs ?? PW_DEFAULT_WALL_CLOCK_MS),
    maxItems: deps.budget?.maxItems ?? PW_DEFAULT_MAX_ITEMS,
    maxHttpRequests: deps.budget?.maxHttpRequests ?? PW_DEFAULT_MAX_HTTP_REQUESTS,
    maxTotalBytes: deps.budget?.maxTotalBytes ?? PW_DEFAULT_MAX_TOTAL_BYTES,
    itemsProcessed: 0,
    httpRequests: 0,
    totalBytes: 0,
  };
}

export function isBudgetExhausted(budget: RunBudget, nowMs = Date.now()): boolean {
  return nowMs >= budget.deadlineAtMs
    || budget.itemsProcessed >= budget.maxItems
    || budget.httpRequests >= budget.maxHttpRequests
    || budget.totalBytes >= budget.maxTotalBytes;
}

/** What link reconciliation needs of a managed session: settle these pages' accepted writes, then name the ones still unsettled. */
export type LinkReconcileSession = Pick<ManagedConnectorSync, 'drainPending' | 'pendingSlugs'>;

/**
 * Reconcile outgoing frontmatter links for published-works pages on both managed and unmanaged brains, and return
 * the slugs whose edges were written against the revision read. Uses prepareAutomaticLinks (skipBodyLinks=true,
 * cross-source [[src:slug]] even when cross_source=false, preserveExisting=true so manual links survive while stale
 * derived edges are replaced). A slug is left out when its page is missing, changed while it was read, or failed to
 * apply; on a managed brain also when its accepted write has not committed, since the page is not visible until then.
 */
export async function reconcilePublishedWorksLinks(
  engine: BrainEngine,
  sourceId: string,
  slugs: readonly string[],
  managed: LinkReconcileSession | null,
): Promise<Set<string>> {
  const applied = new Set<string>();
  const unique = [...new Set(slugs.filter(Boolean))];
  if (unique.length === 0) return applied;
  if (managed) {
    await managed.drainPending({ slugs: new Set(unique) });
    const unsettled = managed.pendingSlugs();
    const settled = unique.filter((slug) => !unsettled.has(slug));
    // `pages` counts the pages whose edges were written; when some were skipped, each is derived alone to learn which.
    const derive = async (batch: readonly string[]) => (await extractManagedStaleLinks(engine, { sourceId, slugs: batch, mentions: false, backlog: false })).pages;
    if (settled.length > 0 && await derive(settled) === settled.length) return new Set(settled);
    for (const slug of settled.length > 1 ? settled : []) {
      if (await derive([slug]) === 1) applied.add(slug);
    }
    return applied;
  }
  for (const slug of unique) {
    const snapshot = await engine.readPageSnapshot(slug, { sourceId });
    if (!snapshot) continue;
    snapshot.page.frontmatter ??= {};
    const prepared = await prepareAutomaticLinks(engine, slug, snapshot.page, sourceId, true);
    const written = await maintenanceTransaction(engine, async (tx) => {
      await tx.lockPageKeys([{ sourceId, slug }, ...prepared.pageKeys]);
      const current = await tx.readPageSnapshot(slug, { sourceId });
      if (!current || current.page.id !== snapshot.page.id || current.revision !== snapshot.revision) return false;
      return (await prepared.apply(tx)).errors === 0;
    });
    if (written) applied.add(slug);
  }
  return applied;
}

/**
 * Reconciles the catalog edges of `slugs` and records it on the work records whose edges were written
 * (`links_reconciled`); returns those slugs. A work whose page changed stays `imported` in every checkpoint until its
 * edges are confirmed, so a run that was interrupted between the import and the reconcile, a page that changed under
 * the reconcile, or a managed write that had not committed leaves a record the next run still reconciles.
 */
export async function reconcileWorkLinks(
  engine: BrainEngine,
  sourceId: string,
  state: PublishedWorksState,
  slugs: readonly string[],
  managed: LinkReconcileSession | null,
): Promise<Set<string>> {
  const applied = await reconcilePublishedWorksLinks(engine, sourceId, slugs, managed);
  for (const rec of Object.values(state.works)) {
    if (applied.has(rec.slug)) rec.stage = 'links_reconciled';
  }
  return applied;
}

/** Whether `requests` more guarded fetches fit the run budget when the first may return up to `reserveBytes` before the last starts. */
export function hasBudgetFor(budget: RunBudget, nowMs: number, requests: number, reserveBytes: number): boolean {
  return nowMs < budget.deadlineAtMs
    && budget.itemsProcessed < budget.maxItems
    && budget.httpRequests + requests <= budget.maxHttpRequests
    && budget.totalBytes + reserveBytes < budget.maxTotalBytes;
}

const isAbortOrTimeout = (err: unknown): boolean => {
  const name = (err as { name?: string } | null)?.name;
  return name === 'AbortError' || name === 'TimeoutError';
};

/**
 * The run reached its own budget (requests, bytes, wall clock) or its caller's deadline: it stops, keeps what it
 * published and staged, and reports partial. The next run resumes from the saved cursors.
 */
function isRunBudgetStop(err: unknown, signal?: AbortSignal): boolean {
  return err instanceof ConnectorRunLimitError || (isAbortOrTimeout(err) && signal?.aborted === true);
}

/**
 * Errors that end the sweep. A lost lease or a source that changed mid-run always does: nothing more may be written
 * under it. One request that timed out while the run's own signal is live fails its feed or item, not the run.
 */
function isFatalFeedError(err: unknown): boolean {
  if (isLeaseLoss(err)) return true;
  if (isAbortOrTimeout(err)) return false;
  if (runScoped(err)) return true;
  return err instanceof OperationError && err.code === 'connector_auth_required';
}

export async function findExistingUrlCollision(
  engine: Pick<BrainEngine, 'executeRaw' | 'getConfig'>,
  sourceId: string,
  displayUrl: string,
  pinnedSlug: string | null,
  existingAlias?: { sourceId: string; slug: string } | null,
  matchUrl = true,
): Promise<{ source_id: string; slug: string } | null> {
  if (!matchUrl && !existingAlias) return null;
  const allowedSources = await publicLinkableSources(engine, null);
  allowedSources.add(sourceId);
  const matchClause = existingAlias
    ? (matchUrl ? "(p.frontmatter->>'url' = $1 OR (p.source_id = $3 AND p.slug = $4))" : '(p.source_id = $3 AND p.slug = $4)')
    : "p.frontmatter->>'url' = $1";
  const orderSql = existingAlias
    ? 'CASE WHEN p.source_id = $3 AND p.slug = $4 THEN 0 WHEN p.source_id = $2 THEN 1 ELSE 2 END'
    : 'CASE WHEN p.source_id = $2 THEN 0 ELSE 1 END';
  const params = existingAlias
    ? [displayUrl, sourceId, existingAlias.sourceId, existingAlias.slug]
    : [displayUrl, sourceId];
  const rows = await engine.executeRaw<{
    source_id: string;
    slug: string;
    type: string;
    frontmatter: Record<string, unknown> | null;
    folder_restricted: boolean;
  }>(
    `SELECT p.source_id, p.slug, p.type, p.frontmatter, ${folderRestrictedSql('p')} AS folder_restricted
       FROM pages p
      WHERE p.deleted_at IS NULL
        AND ${matchClause}
        AND ${privatePagesFilterFragment('p')}
      ORDER BY ${orderSql}, p.source_id, p.slug
      LIMIT 10`,
    params,
  );
  for (const row of rows) {
    if (!allowedSources.has(row.source_id)) continue;
    if (row.source_id === sourceId && pinnedSlug && row.slug === pinnedSlug) continue;
    if (isDerivationPrivate({ type: row.type, frontmatter: row.frontmatter ?? {}, folder_restricted: Boolean(row.folder_restricted) })) continue;
    return { source_id: row.source_id, slug: row.slug };
  }
  return null;
}

/** Recover a same-source page's pinned slug/path after --reset-checkpoint using frontmatter work_key. */
async function findSameSourceExistingWorkPage(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  workKey: string,
): Promise<{ slug: string; source_path: string | null; title: string; published_at: string | null; transcript_status: string | null } | null> {
  const [row] = await engine.executeRaw<{ slug: string; source_path: string | null; title: string; published_at: string | null; transcript_status: string | null }>(
    `SELECT slug, source_path, title, frontmatter->>'published_at' AS published_at, frontmatter->>'transcript_status' AS transcript_status
       FROM pages
      WHERE source_id = $1 AND deleted_at IS NULL AND frontmatter->>'work_key' = $2
      LIMIT 1`,
    [sourceId, workKey],
  );
  return row ?? null;
}

export interface AttributionDecision {
  action: 'publish' | 'candidate' | 'skip';
  origin: PublishedWorkOrigin;
  ownerRole: PublishedWorkRole;
}

/**
 * Shared multi-host channel attribution guard (Plan §3.3 & Gate 5):
 * Never stamps first_party or hosted_by on unstructured passing/guest mentions.
 */
export function decideFeedItemAttribution(
  feed: FeedConfig,
  item: NormalizedWorkItem,
  owner: ValidatedOwner | null,
  existingWork: WorkRecord | undefined,
  feedTitle: string | null,
): AttributionDecision {
  if (existingWork?.confirmed_role) {
    return { action: 'publish', origin: 'first_party', ownerRole: existingWork.confirmed_role };
  }
  if (feed.ownership === 'solo') {
    return { action: 'publish', origin: 'first_party', ownerRole: feed.role };
  }
  if (feed.ownership === 'third_party') {
    return { action: 'publish', origin: 'third_party', ownerRole: feed.role };
  }
  // Shared multi-host channel:
  // 1. Explicitly attested owner-curated playlist
  if (feed.kind === 'youtube_playlist') {
    return { action: 'publish', origin: 'first_party', ownerRole: feed.role };
  }
  // 2. Unambiguous structured role metadata (podcast:person role=host|author, or distinct per-item author matching owner)
  if (owner) {
    const structuredHost = (item.people ?? []).find(
      (p) => (p.role === 'host' || p.role === 'author') && matchesOwnerName(p.name, owner),
    );
    if (structuredHost) {
      return {
        action: 'publish',
        origin: 'first_party',
        ownerRole: structuredHost.role === 'author' ? 'author' : 'host',
      };
    }
    // Only honor explicit per-item author elements (never feed-level fallback author) on shared feeds.
    const distinctItemAuthor = item.item_author_explicit === true
      && item.author_name
      && (!feedTitle || item.author_name.toLowerCase() !== feedTitle.toLowerCase());
    if (distinctItemAuthor && feed.kind !== 'youtube_channel' && matchesOwnerName(item.author_name, owner)) {
      return { action: 'publish', origin: 'first_party', ownerRole: feed.role };
    }
  }
  // 3. Unstructured --match-host hits queue as review candidates (never auto-stamped first_party / hosted_by)
  if (feed.match_host) {
    const needle = feed.match_host.trim().toLowerCase();
    const hay = `${item.title} ${item.description}`.toLowerCase();
    if (needle && hay.includes(needle)) {
      return { action: 'candidate', origin: 'third_party', ownerRole: feed.role };
    }
  }
  // 4. Passing or guest mentions on shared channel: never stamped first_party or hosted_by
  return { action: 'skip', origin: 'third_party', ownerRole: feed.role };
}

export interface PublishSingleWorkOpts {
  ctx: ConnectorPublishCtx;
  state: PublishedWorksState;
  item: NormalizedWorkItem;
  origin: PublishedWorkOrigin;
  ownerRole: PublishedWorkRole;
  owner: ValidatedOwner | null;
  entityIndex: EntityMatcherIndex;
  onExisting: OnExistingPolicy;
  feedId?: string | null;
  snapshotOnly?: boolean;
  confirmedRole?: PublishedWorkRole | null;
  transcriptText?: string | null;
  explicitAliasOf?: string | null;
  /** The guests, topics and tags an import row names; they replace the ones an earlier row named. */
  supplied?: NonNullable<WorkRecord['supplied']>;
  /** The provider was asked for this item's captions in this run. */
  askedCaptions?: boolean;
  /** Take the item's version although somebody edited the page. */
  replaceEdited?: boolean;
  nowIso: string;
}

/** The command that takes gbrain's version of a page somebody edited. */
export const replaceEditedCommand = (sourceId: string, slug: string): string =>
  `gbrain works refresh ${shellQuote(slug)} --source ${shellQuote(sourceId)} --replace-edited`;

export type WorkPublishOutcome = 'added' | 'modified' | 'unchanged' | 'skipped_existing' | 'kept_edited';

/** #13360: saves an item, or returns `kept_edited` when somebody edited its page and the item brings something new. */
export async function stageOrPublishWorkItem(opts: PublishSingleWorkOpts): Promise<WorkPublishOutcome> {
  const { ctx, state, origin, ownerRole, owner, entityIndex, onExisting, nowIso } = opts;
  const existingRecord = state.works[opts.item.work_key];
  const supplied = opts.supplied ?? existingRecord?.supplied;
  const item = withSupplied(opts.item, supplied);
  const recoveredPage = !existingRecord ? await findSameSourceExistingWorkPage(ctx.engine, ctx.sourceId, item.work_key) : null;
  const pinnedSlug = existingRecord?.slug ?? recoveredPage?.slug ?? null;
  // An explicit, already validated adoption target is the alias: URL collision discovery never replaces it or skips the work.
  const explicitAliasOf = opts.explicitAliasOf ?? null;
  const existingAliasOf = existingRecord?.alias_of ?? null;
  const parsedExistingAlias = existingAliasOf
    ? parseQualifiedFrontmatterTarget(existingAliasOf.replace(/^\[\[/, '').replace(/\]\]$/, ''))
    : null;
  const collision = explicitAliasOf
    ? null
    : await findExistingUrlCollision(
        ctx.engine,
        ctx.sourceId,
        item.display_url,
        pinnedSlug,
        parsedExistingAlias,
        item.has_explicit_url !== false,
      );
  const collisionTarget = collision ? `[[${collision.source_id}:${collision.slug}]]` : null;
  let aliasOf: string | null = explicitAliasOf;
  if (collision && collisionTarget) {
    if (existingAliasOf && collisionTarget === existingAliasOf) {
      aliasOf = collisionTarget;
    } else if (onExisting === 'skip') {
      state.adoption_candidates[item.work_key] = {
        work_key: item.work_key,
        display_url: item.display_url,
        title: item.title,
        existing_source_id: collision.source_id,
        existing_slug: collision.slug,
        detected_at: nowIso,
      };
      return 'skipped_existing';
    } else {
      aliasOf = collisionTarget;
    }
  }

  const pinned = existingRecord
    ? { slug: existingRecord.slug, relPath: existingRecord.rel_path }
    : recoveredPage
      ? { slug: recoveredPage.slug, relPath: recoveredPage.source_path || `${recoveredPage.slug}.md` }
      : assignPinnedSlug(item.work_key, item.subtype, item.published_at, item.title);

  const links = linkPublishedWork(item, { origin, ownerRole, owner, index: entityIndex });
  const saved = await readSavedWorkPage(ctx.engine, ctx.sourceId, pinned.slug);
  const newTranscript = opts.transcriptText ?? item.transcript_text ?? null;
  const render = (transcriptText: string | null, savedArticle: string | null = null) => {
    const page = renderPublishedWorkPage({ item, slug: pinned.slug, origin, ownerRole, links, transcriptText, savedArticle, aliasOf, savedLinks: saved?.links,
      savedTimeline: ctx.managed ? null : saved?.snapshot.page.timeline }); // the managed writer carries it by itself
    return { ...page, hash: renderedTextHash(page.markdown, pinned.relPath, saved?.ownerAttached === true) };
  };
  // What the item brings by itself, before anything of the saved page is carried into it.
  const offered = render(newTranscript).hash;
  const textFrom = !saved || saved.hash === offered ? 'gbrain' : await textOwner(ctx.engine, saved, existingRecord);
  // Somebody who asks for gbrain's version gets it whole: the saved article may hold their words.
  const replacing = textFrom !== 'gbrain' && Boolean(opts.replaceEdited || existingRecord?.replace_edited);
  const savedArticle = replacing ? null : keptArticle(saved, item, renderedItemText(item), existingRecord, Boolean(opts.feedId));
  // A publish with no replacement captions (a refresh whose provider fetch failed, a snapshot re-add) keeps the ones already indexed.
  const savedCaptions = newTranscript === null ? saved?.transcript ?? null : null;
  const rendered = render(newTranscript ?? savedCaptions, savedArticle);
  // Words carried over from a text that is not known to be gbrain's do not become gbrain's.
  const ownWords = textFrom === 'gbrain' || (savedArticle === null && savedCaptions === null);

  const memberships = new Set(existingRecord?.memberships ?? []);
  if (opts.feedId) memberships.add(opts.feedId);
  const effectiveTranscriptStatus = (existingRecord?.transcript_status === 'owner_attached' || recoveredPage?.transcript_status === 'owner_attached')
    ? 'owner_attached'
    : rendered.transcriptStatus;
  const captions = opts.askedCaptions ? { asked: (existingRecord?.captions?.asked ?? 0) + 1, at: nowIso } : existingRecord?.captions;
  const seen = existingRecord?.offered ?? [];
  const textChanged = saved !== null && saved.hash !== rendered.hash;

  const nextRecord: WorkRecord = {
    work_key: item.work_key,
    ...(item.own_key ?? existingRecord?.own_key ? { own_key: item.own_key ?? existingRecord?.own_key } : {}),
    ...(item.shares_link ? { shares_link: true as const } : {}),
    slug: pinned.slug,
    rel_path: pinned.relPath,
    display_url: item.display_url,
    title: item.title,
    published_at: item.published_at,
    subtype: item.subtype,
    origin,
    owner_role: ownerRole,
    source_channel: item.source_channel ?? existingRecord?.source_channel ?? null,
    memberships: [...memberships].sort(),
    transcript_status: effectiveTranscriptStatus,
    transcript_sha: existingRecord?.transcript_sha ?? null,
    stage: existingRecord?.stage ?? 'imported',
    updated_at: nowIso,
    ...(opts.confirmedRole ?? existingRecord?.confirmed_role ? { confirmed_role: opts.confirmedRole ?? existingRecord?.confirmed_role } : {}),
    ...(opts.snapshotOnly !== undefined ? { snapshot_only: opts.snapshotOnly } : existingRecord?.snapshot_only ? { snapshot_only: true } : {}),
    ...(existingRecord?.adopted_from ? { adopted_from: existingRecord.adopted_from } : {}),
    ...(aliasOf ? { alias_of: aliasOf } : {}),
    text_hash: ownWords ? rendered.hash : unknownTextHash(rendered.hash),
    // Only a text of gbrain's own: one replaced on request is still somebody's when they bring it back from the history.
    ...(textChanged && textFrom === 'gbrain' ? { prev_text_hash: saved.hash } : {}),
    offered: [...seen.filter((hash) => hash !== offered), offered].slice(-4),
    ...(savedArticle === null && item.body_text ? { article_from: opts.feedId ? 'feed' as const : 'page' as const } : existingRecord?.article_from ? { article_from: existingRecord.article_from } : {}),
    ...(supplied ? { supplied } : {}),
    ...(captions && effectiveTranscriptStatus === 'unavailable' ? { captions } : {}),
  };

  if (textFrom === 'somebody' && !replacing) {
    // The page stays as its editor left it; the record keeps what it says about that text.
    const kept = existingRecord ?? { ...nextRecord, text_hash: undefined, prev_text_hash: undefined,
      transcript_status: captionStatusOf(saved!.snapshot.page.frontmatter?.transcript_status) ?? 'unavailable' };
    state.works[item.work_key] = { ...kept, ...(nextRecord.own_key ? { own_key: nextRecord.own_key } : {}), ...(nextRecord.shares_link ? { shares_link: true as const } : {}), memberships: nextRecord.memberships, offered: nextRecord.offered, ...(supplied ? { supplied } : {}), ...(captions ? { captions } : {}) };
    // A sync names the page once for each new version; a command about this work always answers for it.
    const nothingNew = !textChanged || kept.text_hash?.endsWith(offered) || (Boolean(opts.feedId) && seen.includes(offered));
    return nothingNew ? 'unchanged' : 'kept_edited';
  }

  const outcome = await publishConnectorPage(ctx, {
    relPath: pinned.relPath,
    markdown: rendered.markdown,
    commitMessage: `published-works(${ctx.sourceId}): sync ${pinned.slug}`,
    privateMessage: `published-works(${ctx.sourceId}): remove private page ${pinned.slug} from working tree`,
    retireReason: `published-works:${ctx.sourceId}:updated`,
    onStage: (stage) => {
      const rec = state.works[item.work_key];
      if (rec) rec.stage = stage;
    },
  });

  if (textFrom === 'unknown' && textChanged && outcome === 'modified') {
    process.stderr.write(`[published-works] ${ctx.sourceId}: ${pinned.slug} got a newer version. Nothing shows whether somebody had edited its text. The text it had is in the page's history: gbrain history ${shellQuote(pinned.slug)} --source-id ${shellQuote(ctx.sourceId)} --include-body\n`);
  }
  // A page that changed is not link-reconciled until the run reconciles it; the record says so in every checkpoint.
  if (outcome !== 'unchanged') nextRecord.stage = 'imported';
  state.works[item.work_key] = nextRecord;
  return outcome;
}

export async function loadPublishedWorksState(
  engine: BrainEngine,
  sourceId: string,
  incarnation: string,
  cfg: PublishedWorksSourceConfig,
  managed: ManagedConnectorSync | null,
): Promise<{ state: PublishedWorksState; cursorKey: string }> {
  const identity = connectorIdentity(PUBLISHED_WORKS_KIND, {
    kind: PUBLISHED_WORKS_KIND,
    pw_record: cfg.record,
    ...(cfg.dir ? { pw_dir: cfg.dir } : {}),
    pw_feeds: cfg.feeds,
    ...(cfg.ownerSlug ? { pw_owner_slug: cfg.ownerSlug } : {}),
    ...(cfg.tokenEnv ? { pw_token_env: cfg.tokenEnv } : {}),
    ...(cfg.linkSources ? { pw_link_sources: cfg.linkSources } : {}),
    sync_interval_min: cfg.syncIntervalMin,
  }, cfg.dir);
  const cursorKey = connectorDbCursorKey(sourceId, incarnation, identity);
  if (managed) await managed.applyAccountlessReset();
  const raw = managed
    ? managed.state<Record<string, unknown>>(emptyPublishedWorksState() as unknown as Record<string, unknown>)
    : (await readConnectorDbCursor(engine, cursorKey)).state;
  const state = normalizePublishedWorksState(raw);
  const durableSuppressions = await readDurableSuppressions(engine, sourceId, incarnation);
  // Merge durable suppression ledger (survives --reset-checkpoint) with state.suppressions.
  state.suppressions = { ...state.suppressions, ...durableSuppressions };
  return { state, cursorKey };
}

export async function savePublishedWorksState(
  engine: BrainEngine,
  sourceId: string,
  incarnation: string,
  cursorKey: string,
  state: PublishedWorksState,
  managed: ManagedConnectorSync | null,
  opts: { final: boolean; summary?: PublishSummary; runId?: string; newestContentAt?: string | null; assertLease?: () => Promise<void> },
): Promise<void> {
  await opts.assertLease?.();
  await writeDurableSuppressions(engine, sourceId, incarnation, state.suppressions, opts.assertLease);
  if (managed) {
    await managed.saveState(state, opts.final, opts.newestContentAt ?? undefined);
    return;
  }
  const receipt = opts.final && opts.summary ? {
    run_id: opts.runId ?? randomUUID(),
    finished_at: new Date().toISOString(),
    counts: {
      added: opts.summary.added,
      modified: opts.summary.modified,
      deleted: opts.summary.deleted,
    },
  } : undefined;
  await writeConnectorDbCursor(engine, cursorKey, state as unknown as Record<string, unknown>, receipt);
}

/**
 * Main sweep for `sources.config.kind = 'published-works'`.
 * Deterministic, zero-AI, keyless-default, multi-feed fair-share budgeted, dual-topology safe.
 */
export async function runPublishedWorksSync(
  engine: BrainEngine,
  sourceId: string,
  cfg: PublishedWorksSourceConfig,
  opts: SyncOpts & { resetCheckpoint?: boolean } = {},
  deps: PublishedWorksSyncDeps = {},
): Promise<SyncResult> {
  assertPublishedWorksSqlCapability(engine);
  const rawConfig = {
    kind: PUBLISHED_WORKS_KIND,
    pw_record: cfg.record,
    ...(cfg.dir ? { pw_dir: cfg.dir } : {}),
    ...(cfg.ownerSlug ? { pw_owner_slug: cfg.ownerSlug } : {}),
    ...(cfg.tokenEnv ? { pw_token_env: cfg.tokenEnv } : {}),
    ...(cfg.linkSources ? { pw_link_sources: cfg.linkSources } : {}),
    pw_feeds: cfg.feeds,
    sync_interval_min: cfg.syncIntervalMin,
  };
  return withPublishedWorksSync(
    engine,
    sourceId,
    cfg,
    opts,
    async (managed, runOpts, assertLease) => (
      runOpts.dryRun
        ? connectorDryRunResult('published-works', sourceId)
        : executePublishedWorksSweep(engine, sourceId, cfg, managed, runOpts, deps, rawConfig, assertLease)
    ),
    (partial, session) => pendingConnectorResult(partial, session),
  );
}

interface SingleFeedSyncArgs {
  engine: BrainEngine;
  sourceId: string;
  incarnation: string;
  cursorKey: string;
  managed: ManagedConnectorSync | null;
  opts: SyncOpts;
  deps: PublishedWorksSyncDeps;
  ctx: ConnectorPublishCtx;
  state: PublishedWorksState;
  holds: ConnectorHoldSession;
  owner: ValidatedOwner | null;
  entityIndex: EntityMatcherIndex;
  apiKey: ReturnType<typeof resolveYouTubeApiKey>;
  budget: RunBudget;
  batchEvery: number;
  nowFn: () => number;
  nowIso: () => string;
  feeds: readonly FeedConfig[];
  feed: FeedConfig;
  feedItemQuota: number;
  stagedGit: boolean;
  uncommittedStagedKeys: Set<string>;
  checkpointSnapshot: () => PublishedWorksState;
  assertLease?: () => Promise<void>;
  acc: { failedItems: number; partial: boolean; stopped: boolean; sinceSave: number; newestPublishedAt: string | null; captionRepeats: number; keptEdited: string[] };
}


/**
 * The captions one feed item brings to its publish, and whether the run must stop before it. An owner-attached
 * transcript and a transcript the feed carries are left alone. A known work is refetched on `--full`, and a few times
 * after it was first seen without captions (#13360, `captionsDue`): such a repeat uses at most half the run's budget,
 * and one that fails costs the item nothing. A fetch
 * runs only when the budget covers every request it makes (a YouTube watch page, then its caption track): without
 * that budget a new work stops the run (`stop`), so the next run fetches its captions instead of publishing it
 * without them for good. Whenever this returns no text for a known work (no refetch, no budget, a provider error, a
 * timeout, no track), stageOrPublishWorkItem keeps the captions already indexed.
 */
async function resolveItemTranscript(
  args: Pick<SingleFeedSyncArgs, 'opts' | 'deps' | 'budget' | 'nowFn' | 'acc'>,
  item: NormalizedWorkItem,
  existingWork: WorkRecord | undefined,
): Promise<{ text: string | null; stop: boolean; asked?: boolean }> {
  const { opts, deps, budget, nowFn, acc } = args;
  const carried = item.transcript_text ?? null;
  if (existingWork?.transcript_status === 'owner_attached' || carried) return { text: carried, stop: false };
  if (!item.transcript_url && !item.youtube_video_id) return { text: null, stop: false };
  const fallback = item.transcript_fallback_url;
  // Undefined: the budget does not cover the fallback transcript.
  const fetchCaptions = async (): Promise<string | null | undefined> => {
    const text = item.transcript_url
      ? await fetchBestEffortCaptionText(item.transcript_url, deps.http, budget).catch((err) => {
        if (fallback && ['connector_response_too_large', 'works_private_feed_rejected'].includes((err as { code?: string })?.code ?? '')) return null;
        throw err;
      })
      : await fetchYouTubePublicCaptions(item.youtube_video_id!, deps.http, budget);
    if (text || !fallback) return text;
    return hasBudgetFor(budget, nowFn(), 1, 0) ? fetchBestEffortCaptionText(fallback, deps.http, budget) : undefined;
  };
  if (existingWork && !opts.full) {
    if (!captionsDue(existingWork, nowFn()) || acc.captionRepeats >= PW_MAX_CAPTION_REPEATS || nowFn() >= budget.deadlineAtMs
      || budget.httpRequests + 2 > budget.maxHttpRequests / 2 || budget.totalBytes + PW_MAX_FEED_BYTES > budget.maxTotalBytes / 2) return { text: null, stop: false };
    acc.captionRepeats++;
    try {
      return { text: await fetchCaptions() ?? null, stop: false, asked: true };
    } catch (err) {
      if (isLeaseLoss(err) || isRunBudgetStop(err, opts.signal)) throw err;
      // A provider that refuses now is not asked again in this run, and the refusal is not counted against the video.
      const refused = rateLimitWaitMs(err) !== null;
      if (refused) acc.captionRepeats = PW_MAX_CAPTION_REPEATS;
      return { text: null, stop: false, asked: !refused };
    }
  }
  const affordable = item.transcript_url
    ? hasBudgetFor(budget, nowFn(), 1, 0)
    : hasBudgetFor(budget, nowFn(), 2, PW_MAX_FEED_BYTES);
  if (!affordable) return { text: null, stop: !existingWork };
  const text = await fetchCaptions();
  return text === undefined ? { text: null, stop: !existingWork } : { text, stop: false, asked: true };
}

async function syncSinglePublishedWorksFeed(args: SingleFeedSyncArgs): Promise<void> {
  const {
    engine, sourceId, incarnation, cursorKey, managed, opts, deps, ctx, state, holds,
    owner, entityIndex, apiKey, budget, batchEvery, nowFn, nowIso, feeds, feed,
    feedItemQuota, stagedGit, uncommittedStagedKeys, checkpointSnapshot, assertLease, acc,
  } = args;
  const feedHoldKey = `feed:${feed.feed_id}`;
  // #13604: a feed refused for its author's name is asked again once that name matches the owner page, however long it was held.
  const last = state.feed_cursors[feed.feed_id];
  const nowTheOwners = last?.last_error_code === 'feed_author_mismatch' && owner !== null && ownFeedAuthorMatches(last.feed_author, owner);
  if (!nowTheOwners && !holds.shouldAttempt(feedHoldKey)) return;

  try {
    assertSafePublicUrl(feed.fetch_url, feed.feed_id);
    const res = await guardedFetch(feed.fetch_url, { maxBytes: PW_MAX_FEED_BYTES, signal: opts.signal }, deps.http, budget).catch(async (fetchErr) => {
      // A quota refusal (HTTP 429) arrives as `rate_limited`: the scheduler does not resubmit before the wait it names.
      const waitMs = rateLimitWaitMs(fetchErr);
      if (waitMs !== null) await recordRateLimit(engine, sourceId, nowFn() + waitMs);
      throw fetchErr;
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching feed ${feed.feed_id}`);
    const parsed = parseFeedXml(decodeResponseText(res), res.headers.get('content-type') ?? '', feed);
    for (const rejected of parsed.rejectedItems ?? []) {
      await holds.fail(rejected.rawKey, rejected.error, { meta: { title: rejected.title } });
      acc.failedItems++;
      acc.partial = true;
    }
    let items = parsed.items;
    let feedAuthor = parsed.feedAuthor;
    const priorPageToken: string | null = state.feed_cursors[feed.feed_id]?.next_page_token ?? null;
    let nextPageToken: string | null = priorPageToken;

    if (apiKey && (feed.kind === 'youtube_channel' || feed.kind === 'youtube_playlist')) {
      const apiRes = await fetchYouTubeApiHistory(feed, apiKey, feedItemQuota, deps.http, budget, priorPageToken);
      nextPageToken = apiRes.nextPageToken;
      if (!feedAuthor && apiRes.feedAuthor) feedAuthor = apiRes.feedAuthor;
      const byKey = new Map(items.map((it) => [it.work_key, it]));
      for (const it of apiRes.items) {
        if (!byKey.has(it.work_key)) byKey.set(it.work_key, it);
      }
      items = [...byKey.values()];
    }

    if (feed.ownership === 'solo' && !feed.confirm_owner && owner && feedAuthor && !ownFeedAuthorMatches(feedAuthor, owner)) {
      const mismatchErr = feedAuthorMismatch(feed.feed_id, feedAuthor, owner.title, sourceId);
      await holds.fail(feedHoldKey, mismatchErr, { meta: { title: feed.feed_id } });
      state.feed_cursors[feed.feed_id] = {
        feed_id: feed.feed_id,
        last_synced_at: state.feed_cursors[feed.feed_id]?.last_synced_at ?? null,
        last_published_at: state.feed_cursors[feed.feed_id]?.last_published_at ?? null,
        last_item_count: 0,
        feed_title: parsed.feedTitle,
        feed_author: feedAuthor,
        last_error_code: 'feed_author_mismatch',
        last_error_message: mismatchErr.message,
      };
      acc.failedItems++;
      acc.partial = true;
      return;
    }

    let feedProcessed = 0;
    let feedNewest: string | null = state.feed_cursors[feed.feed_id]?.last_published_at ?? null;
    let feedHitQuota = false;

    const sharedLinks = sharedWorkLinks(state);
    for (const listed of items) {
      if (opts.signal?.aborted || isBudgetExhausted(budget, nowFn()) || feedProcessed >= feedItemQuota) {
        acc.partial = true;
        feedHitQuota = true;
        break;
      }
      const item = await underItsOwnKey(engine, sourceId, state, sharedLinks, listed);
      if (state.suppressions[item.work_key] || !holds.shouldAttempt(item.work_key)) continue;

      const existingWork = state.works[item.work_key];
      const decision = decideFeedItemAttribution(feed, item, owner, existingWork, parsed.feedTitle);
      if (decision.action === 'skip') continue;
      if (decision.action === 'candidate') {
        state.review_candidates[item.work_key] = {
          work_key: item.work_key,
          feed_id: feed.feed_id,
          title: item.title,
          display_url: item.display_url,
          published_at: item.published_at,
          subtype: item.subtype,
          source_channel: item.source_channel ?? null,
          matched_host: feed.match_host ?? '',
          suggested_role: feed.role,
          discovered_at: nowIso(),
        };
        continue;
      }

      try {
        const transcript = await resolveItemTranscript(args, item, existingWork);
        if (transcript.stop) {
          acc.partial = true;
          feedHitQuota = true;
          break;
        }
        const transcriptText = transcript.text;
        const outcome = await stageOrPublishWorkItem({
          ctx, state, item, origin: decision.origin, ownerRole: decision.ownerRole,
          owner, entityIndex, onExisting: 'skip', feedId: feed.feed_id, transcriptText, askedCaptions: transcript.asked, nowIso: nowIso(),
        });
        holds.succeed(item.work_key);
        if (outcome === 'kept_edited') acc.keptEdited.push(state.works[item.work_key]!.slug);
        if (stagedGit && (outcome === 'added' || outcome === 'modified')) uncommittedStagedKeys.add(item.work_key);
        if (outcome === 'added' || outcome === 'modified') {
          budget.itemsProcessed++;
          feedProcessed++;
        }
        if (item.published_at && (!feedNewest || item.published_at > feedNewest)) feedNewest = item.published_at;
        if (item.published_at && (!acc.newestPublishedAt || item.published_at > acc.newestPublishedAt)) acc.newestPublishedAt = item.published_at;
        if (outcome !== 'unchanged' && ++acc.sinceSave >= batchEvery) {
          acc.sinceSave = 0;
          state.item_holds = holds.holds.finish().state;
          await savePublishedWorksState(engine, sourceId, incarnation, cursorKey, checkpointSnapshot(), managed, { final: false, assertLease });
        }
      } catch (itemErr) {
        rethrowCapabilityRefusal(itemErr);
        // A lost lease or a source replaced mid-run ends the sweep at once; a provider quota refusal ends this feed.
        if (isLeaseLoss(itemErr) || rateLimitWaitMs(itemErr) !== null) throw itemErr;
        if (isRunBudgetStop(itemErr, opts.signal)) {
          acc.partial = true;
          acc.stopped = true;
          feedHitQuota = true;
          break;
        }
        if (runScoped(itemErr) && !isAbortOrTimeout(itemErr)) throw itemErr;
        await holds.fail(item.work_key, itemErr, { meta: { title: item.title, upstream_at: item.published_at ?? null }, slug: existingWork?.slug ?? null });
        acc.failedItems++;
        acc.partial = true;
      }
    }

    holds.succeed(feedHoldKey);
    if (!feedHitQuota) {
      state.feed_cursors[feed.feed_id] = {
        feed_id: feed.feed_id,
        last_synced_at: nowIso(),
        last_published_at: feedNewest,
        last_item_count: items.length,
        feed_title: parsed.feedTitle,
        feed_author: feedAuthor,
        next_page_token: nextPageToken,
        last_error_code: null,
        last_error_message: null,
      };
    } else if (priorPageToken) {
      // Do not advance next_page_token when the item loop hit quota/budget partway through this feed's items.
      state.feed_cursors[feed.feed_id] = {
        ...(state.feed_cursors[feed.feed_id] ?? {
          feed_id: feed.feed_id,
          last_synced_at: null,
          last_published_at: feedNewest,
          last_item_count: items.length,
          feed_title: parsed.feedTitle,
          feed_author: feedAuthor,
          last_error_code: null,
          last_error_message: null,
        }),
        next_page_token: priorPageToken,
      };
    }
    state.last_feed_index = feeds.findIndex((f) => f.feed_id === feed.feed_id);
    state.item_holds = holds.holds.finish().state;
    await savePublishedWorksState(engine, sourceId, incarnation, cursorKey, checkpointSnapshot(), managed, { final: false, assertLease });
  } catch (feedErr) {
    rethrowCapabilityRefusal(feedErr);
    if (isRunBudgetStop(feedErr, opts.signal)) {
      acc.partial = true;
      acc.stopped = true;
      return;
    }
    if (isFatalFeedError(feedErr)) throw feedErr;
    await holds.fail(feedHoldKey, feedErr, { meta: { title: feed.feed_id } });
    // A feed let in for its name keeps that name, so one failed request does not shut it out again.
    if (!nowTheOwners) state.feed_cursors[feed.feed_id] = {
      feed_id: feed.feed_id,
      last_synced_at: state.feed_cursors[feed.feed_id]?.last_synced_at ?? null,
      last_published_at: state.feed_cursors[feed.feed_id]?.last_published_at ?? null,
      last_item_count: state.feed_cursors[feed.feed_id]?.last_item_count ?? 0,
      last_error_code: feedErr instanceof OperationError ? feedErr.code : 'feed_fetch_failed',
      last_error_message: feedErr instanceof Error ? feedErr.message : String(feedErr),
    };
    acc.failedItems++;
    acc.partial = true;
  }
}

async function executePublishedWorksSweep(
  engine: BrainEngine,
  sourceId: string,
  cfg: PublishedWorksSourceConfig,
  managed: ManagedConnectorSync | null,
  opts: SyncOpts,
  deps: PublishedWorksSyncDeps,
  _rawConfig: Record<string, unknown>,
  assertLease?: () => Promise<void>,
): Promise<SyncResult> {
  const nowFn = deps.now ?? (() => Date.now());
  const nowIso = () => new Date(nowFn()).toISOString();
  const runId = randomUUID();
  const sourceMeta = await loadActivePublishedWorksSource(engine, sourceId);
  const { state, cursorKey } = await loadPublishedWorksState(engine, sourceId, sourceMeta.incarnation, cfg, managed);
  const holds = await ConnectorHoldSession.open(
    engine,
    sourceId,
    managed,
    emptyPublishedWorksState() as unknown as Record<string, unknown>,
    state.item_holds,
    { full: opts.full, now: nowFn },
  );
  const summary: PublishSummary = {
    added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0,
  };
  const stagedGit = !managed && cfg.record === 'git' ? createStagedConnectorGitBatch() : undefined;
  const ctx: ConnectorPublishCtx = {
    engine,
    sourceId,
    managed,
    summary,
    label: 'Published Works',
    tag: PUBLISHED_WORKS_KIND,
    record: cfg.record,
    dir: cfg.dir,
    gated: true,
    ...(stagedGit ? { stagedGit } : {}),
  };

  // Validate owner slug and build public-linkable entity index up front.
  const owner = cfg.ownerSlug ? await validateOwnerSlug(engine, cfg.ownerSlug, cfg.linkSources) : null;
  const linkable = await loadLinkableEntities(engine, cfg.linkSources, sourceId);
  const entityIndex = buildEntityMatcherIndex(linkable);
  const apiKey = resolveYouTubeApiKey(cfg.tokenEnv, deps.env);
  const budget = createRunBudget(deps);
  const batchEvery = deps.checkpointBatchSize ?? PW_CHECKPOINT_BATCH_SIZE;

  // Track works staged in uncommitted unmanaged-Git batch so mid-run DB checkpoints never advance works or feed cursors before commit.
  // A work this run only updated keeps the record it had at the start (roles, memberships): it is still in the catalog.
  const initialFeedCursors = structuredClone(state.feed_cursors);
  const initialWorks = structuredClone(state.works);
  const uncommittedStagedKeys = new Set<string>();
  const checkpointSnapshot = (): PublishedWorksState => {
    if (!stagedGit || uncommittedStagedKeys.size === 0) return state;
    const committedWorks: Record<string, WorkRecord> = {};
    for (const [k, v] of Object.entries(state.works)) {
      if (!uncommittedStagedKeys.has(k)) committedWorks[k] = v;
      else if (initialWorks[k]) committedWorks[k] = initialWorks[k]!;
    }
    return { ...state, works: committedWorks, feed_cursors: initialFeedCursors };
  };

  // Fair-share round-robin rotation across feeds so oversized feed #1 never starves feed #2.
  const feeds = cfg.feeds;
  const startIdx = feeds.length > 0 ? ((state.last_feed_index ?? -1) + 1) % feeds.length : 0;
  const orderedFeeds = feeds.length > 0 ? [...feeds.slice(startIdx), ...feeds.slice(0, startIdx)] : [];

  const sweepAcc: SingleFeedSyncArgs['acc'] = { failedItems: 0, partial: false, stopped: false, sinceSave: 0, newestPublishedAt: null, captionRepeats: 0, keptEdited: [] };
  // Flush staged unmanaged-Git batch in ONE lease-verified commit, then reconcile outgoing frontmatter links (skipBodyLinks=true).
  const landStaged = async (): Promise<void> => {
    if (stagedGit) {
      await flushStagedConnectorGit(
        ctx,
        `published-works(${sourceId}): sync ${stagedGit.writes.length + stagedGit.removals.length} work(s)`,
        { assertLease },
      );
      uncommittedStagedKeys.clear();
    }
    // Also the works whose edges an earlier run did not confirm: it was interrupted, the page changed, or its write was pending.
    const unreconciled = Object.values(state.works).filter((w) => w.stage !== 'links_reconciled').map((w) => w.slug);
    await reconcileWorkLinks(engine, sourceId, state, [...summary.pagesAffected, ...unreconciled], managed);
  };
  try {
    for (let fi = 0; fi < orderedFeeds.length; fi++) {
      const feed = orderedFeeds[fi]!;
      if (sweepAcc.stopped || opts.signal?.aborted || isBudgetExhausted(budget, nowFn())) {
        sweepAcc.partial = true;
        break;
      }
      const remainingFeeds = orderedFeeds.length - fi;
      const remainingItems = Math.max(0, budget.maxItems - budget.itemsProcessed);
      const feedItemQuota = Math.max(1, Math.ceil(remainingItems / remainingFeeds));
      await syncSinglePublishedWorksFeed({
        engine, sourceId, incarnation: sourceMeta.incarnation, cursorKey, managed, opts, deps,
        ctx, state, holds, owner, entityIndex, apiKey, budget, batchEvery, nowFn, nowIso,
        feeds, feed, feedItemQuota, stagedGit: Boolean(stagedGit), uncommittedStagedKeys, checkpointSnapshot, assertLease,
        acc: sweepAcc,
      });
    }
  } catch (fatal) {
    // A credential or quota refusal on one feed ends the run, but the works earlier feeds staged still land: without
    // this an unmanaged run that keeps failing at the same feed would redo and discard the same batch every time.
    if (!managed && isFatalFeedError(fatal) && !isLeaseLoss(fatal)) {
      try {
        await landStaged();
        state.item_holds = holds.holds.finish().state;
        await savePublishedWorksState(engine, sourceId, sourceMeta.incarnation, cursorKey, checkpointSnapshot(), managed, { final: false, assertLease });
      } catch { /* the original error is what the caller sees */ }
    }
    throw fatal;
  }
  const { failedItems, partial, newestPublishedAt, keptEdited } = sweepAcc;

  await landStaged();

  // Zero-AI & keyless-default invariant: never queue LLM fact extraction or paid embeddings for published-works.
  await afterConnectorPublish(ctx, { ...opts, noExtract: true, noEmbed: true });

  state.item_holds = holds.finish();
  await savePublishedWorksState(engine, sourceId, sourceMeta.incarnation, cursorKey, state, managed, {
    final: true,
    summary,
    runId,
    newestContentAt: newestPublishedAt ? `${newestPublishedAt}T00:00:00.000Z` : null,
    assertLease,
  });
  await holds.complete();

  if (!managed) {
    await engine.executeRaw(
      'UPDATE sources SET last_sync_at = now(), newest_content_at = COALESCE($1::timestamptz, newest_content_at) WHERE id = $2',
      [newestPublishedAt ? `${newestPublishedAt}T00:00:00.000Z` : null, sourceId],
    );
  }

  for (const slug of keptEdited) {
    process.stderr.write(`[published-works] ${sourceId}: ${slug} has a newer version, and was left as it is because somebody edited it. To replace the edited text (page history keeps it), ask the user, then run: ${replaceEditedCommand(sourceId, slug)}\n`);
  }
  const holdSummary = holds.summary();
  return {
    status: partial || failedItems > 0 ? 'partial' : 'synced',
    fromCommit: null,
    toCommit: '',
    added: summary.added,
    modified: summary.modified,
    deleted: summary.deleted,
    renamed: 0,
    chunksCreated: summary.chunksCreated,
    embedded: summary.embedded,
    pagesAffected: summary.pagesAffected,
    ...(keptEdited.length > 0 ? { keptEdited } : {}),
    ...(failedItems > 0 ? { failedFiles: failedItems } : {}),
    ...connectorHoldsResult(sourceId, holdSummary),
  };
}
