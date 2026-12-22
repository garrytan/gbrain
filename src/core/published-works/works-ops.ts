import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import { opError } from '../ops/contract.ts';
import {
  createStagedConnectorGitBatch,
  deleteConnectorPage,
  flushStagedConnectorGit,
  publishConnectorPage,
  restoreConnectorPage,
  type ConnectorPublishCtx,
  type PublishSummary,
} from '../connectors/api-source.ts';
import { readAllSourceHolds, readConnectorCursorState } from '../connectors/item-holds-store.ts';
import { withPublishedWorksSync } from './lock.ts';
import { readManagedMode } from '../persistence/managed-mode.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import { assertInlineBody } from '../page-body/page-shape.ts';
import {
  assertPublishedWorksSqlCapability,
  loadActivePublishedWorksSource,
  updatePublishedWorksSourceConfig,
  withPublishedWorksLease,
} from './lock.ts';
import { parsePublishedWorksSourceConfig } from './source-config.ts';
import {
  assertSafePublicUrl,
  computeWorkKey,
  extractYouTubeVideoId,
  guardedFetch,
  normalizePublicDisplayUrl,
  resolveBlogFeed,
  resolvePodcastFeed,
  resolveYouTubeChannel,
  resolveYouTubePlaylist,
} from './url-resolve.ts';
import { parseFeedXml } from './feed-parse.ts';
import {
  fetchPublicUrlSnapshot,
  resolveYouTubeApiKey,
  verifyAndFetchYouTubeItem,
} from './youtube-api.ts';
import { folderRestrictedSql, isDerivationPrivate, privatePagesFilterFragment } from '../search/private-visibility.ts';
import { shellQuote } from '../shell-quote.ts';
import { decodeResponseText } from './decode-text.ts';
import { EDITED_TEXT, isOwnWorkText, readSavedWorkPage, workTextHash, type SavedWorkPage } from './saved-text.ts';
import { updateAttributionLine } from './render.ts';
import {
  buildEntityMatcherIndex,
  configuredDefaultSource,
  linkPublishedWork,
  loadLinkableEntities,
  matchesOwnerName,
  parseQualifiedSlugRef,
  publicLinkableSources,
  validateOwnerSlug,
} from './linker.ts';
import {
  buildOwnerTranscriptBlock,
  stripOwnerTranscriptBlock,
  stripProviderTranscriptSection,
} from './transcript-fence.ts';
import {
  createRunBudget,
  loadPublishedWorksState,
  readDurableSuppressions,
  reconcileWorkLinks,
  savePublishedWorksState,
  stageOrPublishWorkItem,
  writeDurableSuppressions,
} from './sync.ts';
import {
  feedAuthorMismatch,
  worksAmbiguousSource,
  worksOwnerSlugInvalid,
  worksSourceMissing,
} from './errors.ts';
import {
  PUBLISHED_WORKS_KIND,
  PW_MAX_FEED_BYTES,
  isPublishedWorkRole,
  isPublishedWorkSubtype,
  normalizePublishedWorksState,
  type FeedConfig,
  type OnExistingPolicy,
  type PublishedWorkOrigin,
  type PublishedWorkOwnership,
  type PublishedWorkRole,
  type PublishedWorkSubtype,
  type PublishedWorksSyncDeps,
  type WorkRecord,
} from './types.ts';

export async function listPublishedWorksSourceIds(
  engine: Pick<BrainEngine, 'executeRaw'>,
  allowedSourceIds?: readonly string[] | null,
): Promise<string[]> {
  const rows = await engine.executeRaw<{ id: string }>(
    `SELECT id FROM sources WHERE archived IS NOT TRUE AND config->>'kind' = $1 ORDER BY id`,
    [PUBLISHED_WORKS_KIND],
  );
  const all = rows.map((r) => r.id);
  if (!allowedSourceIds) return all;
  const allow = new Set(allowedSourceIds);
  return all.filter((id) => allow.has(id));
}

export async function resolvePublishedWorksSourceId(
  engine: Pick<BrainEngine, 'executeRaw'>,
  requested?: string | null,
  allowedSourceIds?: readonly string[] | null,
): Promise<string> {
  if (requested) {
    const ids = await listPublishedWorksSourceIds(engine, allowedSourceIds);
    if (!ids.includes(requested)) throw worksSourceMissing(requested);
    return requested;
  }
  const ids = await listPublishedWorksSourceIds(engine, allowedSourceIds);
  if (ids.length === 0) throw worksSourceMissing();
  if (ids.length > 1) throw worksAmbiguousSource(ids);
  return ids[0]!;
}

function findWorkRecord(works: Record<string, WorkRecord>, slugOrKey: string): WorkRecord | null {
  if (works[slugOrKey]) return works[slugOrKey]!;
  for (const w of Object.values(works)) {
    if (w.slug === slugOrKey) return w;
  }
  return null;
}

function frontmatterObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/**
 * The catalog record of a restored page whose tombstone kept none (tombstones before the `work` field), read from the
 * frontmatter the renderer stamped. Feed memberships and a confirmed role are not on the page: the next sync adds the
 * membership of every feed that still lists the work.
 */
function workRecordFromPage(workKey: string, page: Page | null): WorkRecord | null {
  if (!page) return null;
  const fm = (page.frontmatter ?? {}) as Record<string, unknown>;
  const text = (key: string): string | null => (typeof fm[key] === 'string' && (fm[key] as string).trim() ? (fm[key] as string) : null);
  const displayUrl = text('url');
  if (!displayUrl) return null;
  const subtype = text('subtype');
  const role = text('owner_role');
  const transcript = text('transcript_status');
  return {
    work_key: workKey,
    slug: page.slug,
    rel_path: page.source_path || `${page.slug}.md`,
    display_url: displayUrl,
    title: page.title || workKey,
    published_at: text('published_at'),
    subtype: isPublishedWorkSubtype(subtype) ? subtype : 'article',
    origin: fm.origin === 'third_party' ? 'third_party' : 'first_party',
    owner_role: isPublishedWorkRole(role) ? role : 'author',
    source_channel: text('source_channel'),
    memberships: [],
    transcript_status: transcript === 'available' || transcript === 'owner_attached' ? transcript : 'unavailable',
    transcript_sha: null,
    stage: 'links_reconciled',
    updated_at: new Date().toISOString(),
  };
}

/**
 * The command that brings back a restored work whose catalog record did not return on its own, built from its saved
 * record. A work a feed lists comes back on the next sync. A snapshot comes back the way it was made: an adopted page
 * through `works adopt` on the page it was adopted from, any other through `works add`, each naming the role, subtype
 * and origin the record holds wherever the command's default differs, and `--on-existing alias` when the page was an
 * alias of an existing one (the default `skip` would restore nothing while that page still has the URL).
 */
function restoreArgv(sourceId: string, work: WorkRecord | undefined): string[] {
  if (!work || work.memberships.length > 0 || !work.display_url) return ['gbrain', 'sync', '--source', sourceId];
  const role = work.owner_role !== 'author' ? ['--role', work.owner_role] : [];
  if (work.adopted_from) {
    return ['gbrain', 'works', 'adopt', `${work.adopted_from.source_id}:${work.adopted_from.slug}`, '--source', sourceId, ...role,
      ...(work.subtype !== 'article' ? ['--subtype', work.subtype] : [])];
  }
  return ['gbrain', 'works', 'add', work.display_url, '--source', sourceId, ...role,
    ...(work.subtype !== (extractYouTubeVideoId(work.display_url) ? 'video' : 'article') ? ['--subtype', work.subtype] : []),
    ...(work.origin !== 'first_party' ? ['--ownership', work.origin] : []),
    ...(work.alias_of ? ['--on-existing', 'alias'] : [])];
}

function extractDescriptionFromBody(body: string): string {
  const withoutOwner = stripOwnerTranscriptBlock(body);
  const withoutTranscript = stripProviderTranscriptSection(withoutOwner);
  const descMatch = /(?:^|\n)##\s+Description\s*\n+([\s\S]*?)(?=\n##\s+|$)/i.exec(withoutTranscript);
  if (descMatch?.[1] !== undefined) return descMatch[1].trim();
  // Strip leading H1 title and metadata bullet block if present.
  return withoutTranscript
    .replace(/^#[^\n]*\n+/, '')
    .replace(/^(?:-\s+\*\*[^\n]*\n)+\n*/, '')
    .trim();
}

export interface WorksFeedsAddOpts {
  youtubeChannel?: string;
  youtubePlaylist?: string;
  podcastFeed?: string;
  blogFeed?: string;
  ownership?: PublishedWorkOwnership;
  role?: PublishedWorkRole;
  matchHost?: string;
  subtype?: PublishedWorkSubtype;
  confirmOwner?: boolean;
  dryRun?: boolean;
}

export async function worksFeedsList(engine: BrainEngine, sourceId: string) {
  assertPublishedWorksSqlCapability(engine);
  const meta = await loadActivePublishedWorksSource(engine, sourceId);
  const cfg = parsePublishedWorksSourceConfig(meta.config, meta.local_path ?? '');
  return {
    source_id: sourceId,
    feeds: cfg.feeds.map((f) => ({
      feed_id: f.feed_id,
      kind: f.kind,
      display_url: f.display_url,
      ownership: f.ownership,
      role: f.role,
      subtype: f.subtype,
      ...(f.match_host ? { match_host: f.match_host } : {}),
      ...(f.confirm_owner ? { confirm_owner: true } : {}),
      added_at: f.added_at,
    })),
  };
}

export async function worksFeedsAdd(
  engine: BrainEngine,
  sourceId: string,
  opts: WorksFeedsAddOpts,
  deps: PublishedWorksSyncDeps = {},
) {
  assertPublishedWorksSqlCapability(engine);
  const selectors = [opts.youtubeChannel, opts.youtubePlaylist, opts.podcastFeed, opts.blogFeed].filter(Boolean);
  if (selectors.length !== 1) {
    throw opError('invalid_params', 'Specify exactly one feed flag (--youtube-channel, --youtube-playlist, --podcast-feed, or --blog-feed).', 'Pass one feed selector per gbrain works feeds add call.');
  }
  const nowIso = new Date(deps.now ? deps.now() : Date.now()).toISOString();
  const ownership: PublishedWorkOwnership = opts.ownership ?? 'solo';

  let feed: FeedConfig;
  if (opts.youtubeChannel) {
    const r = await resolveYouTubeChannel(opts.youtubeChannel, deps.http);
    feed = { ...r, ownership, role: opts.role ?? 'host', subtype: opts.subtype ?? 'video', ...(opts.matchHost ? { match_host: opts.matchHost } : {}), ...(opts.confirmOwner ? { confirm_owner: true } : {}), added_at: nowIso };
  } else if (opts.youtubePlaylist) {
    const r = resolveYouTubePlaylist(opts.youtubePlaylist);
    feed = { ...r, ownership, role: opts.role ?? 'host', subtype: opts.subtype ?? 'video', ...(opts.matchHost ? { match_host: opts.matchHost } : {}), ...(opts.confirmOwner ? { confirm_owner: true } : {}), added_at: nowIso };
  } else if (opts.podcastFeed) {
    const r = await resolvePodcastFeed(opts.podcastFeed, deps.http);
    feed = { ...r, ownership, role: opts.role ?? 'host', subtype: opts.subtype ?? 'podcast', ...(opts.matchHost ? { match_host: opts.matchHost } : {}), ...(opts.confirmOwner ? { confirm_owner: true } : {}), added_at: nowIso };
  } else {
    const r = await resolveBlogFeed(opts.blogFeed!, deps.http);
    feed = { ...r, ownership, role: opts.role ?? 'author', subtype: opts.subtype ?? 'article', ...(opts.matchHost ? { match_host: opts.matchHost } : {}), ...(opts.confirmOwner ? { confirm_owner: true } : {}), added_at: nowIso };
  }

  const meta = await loadActivePublishedWorksSource(engine, sourceId);
  const cfg = parsePublishedWorksSourceConfig(meta.config, meta.local_path ?? '');
  const owner = cfg.ownerSlug ? await validateOwnerSlug(engine, cfg.ownerSlug, cfg.linkSources) : null;

  if (opts.dryRun) {
    const res = await guardedFetch(feed.fetch_url, { maxBytes: PW_MAX_FEED_BYTES }, deps.http);
    const parsed = parseFeedXml(decodeResponseText(res), res.headers.get('content-type') ?? '', feed);
    if (feed.ownership === 'solo' && !feed.confirm_owner && owner && parsed.feedAuthor && !matchesOwnerName(parsed.feedAuthor, owner)) {
      throw feedAuthorMismatch(feed.feed_id, parsed.feedAuthor, owner.title, sourceId);
    }
    return {
      source_id: sourceId,
      dry_run: true,
      feed: { feed_id: feed.feed_id, kind: feed.kind, display_url: feed.display_url, ownership: feed.ownership, role: feed.role, subtype: feed.subtype },
      item_count: parsed.items.length,
      feed_author: parsed.feedAuthor,
    };
  }

  return withPublishedWorksLease(engine, sourceId, {}, async (lease) => {
    const freshCfg = parsePublishedWorksSourceConfig(lease.source.config, lease.source.local_path ?? '');
    const nextFeeds = [...freshCfg.feeds.filter((f) => f.feed_id !== feed.feed_id), feed];
    await lease.assertHeld();
    await updatePublishedWorksSourceConfig(engine, sourceId, lease.source.incarnation, {
      ...lease.source.config,
      pw_feeds: nextFeeds,
    });
    return {
      source_id: sourceId,
      dry_run: false,
      feed: { feed_id: feed.feed_id, kind: feed.kind, display_url: feed.display_url, ownership: feed.ownership, role: feed.role, subtype: feed.subtype },
      total_feeds: nextFeeds.length,
    };
  });
}

export async function worksFeedsRemove(
  engine: BrainEngine,
  sourceId: string,
  feedId: string,
  mode: 'keep-pages' | 'remove-pages',
) {
  assertPublishedWorksSqlCapability(engine);
  const initialMeta = await loadActivePublishedWorksSource(engine, sourceId);
  const initialCfg = parsePublishedWorksSourceConfig(initialMeta.config, initialMeta.local_path ?? '');
  if (!initialCfg.feeds.some((f) => f.feed_id === feedId)) {
    throw opError('invalid_params', `Feed "${feedId}" is not registered on source "${sourceId}".`, `Run gbrain works feeds list --source ${sourceId} to inspect registered feed IDs.`);
  }
  const managed = await readManagedMode(engine);
  if (mode === 'remove-pages' && managed) {
    let removedPages = 0;
    await withPublishedWorksSync(engine, sourceId, initialCfg, { sourceId, noExtract: true }, async (session) => {
      const freshMeta = await loadActivePublishedWorksSource(engine, sourceId);
      const freshCfg = parsePublishedWorksSourceConfig(freshMeta.config, freshMeta.local_path ?? '');
      const nextFeeds = freshCfg.feeds.filter((f) => f.feed_id !== feedId);
      const { state, cursorKey } = await loadPublishedWorksState(engine, sourceId, freshMeta.incarnation, freshCfg, session);
      const summary: PublishSummary = { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 };
      const ctx: ConnectorPublishCtx = { engine, sourceId, managed: session, summary, label: 'Published Works', tag: PUBLISHED_WORKS_KIND, record: freshCfg.record, dir: freshCfg.dir };
      for (const [k, w] of Object.entries(state.works)) {
        const remaining = w.memberships.filter((m) => m !== feedId);
        if (w.memberships.includes(feedId) && remaining.length === 0) {
          await deleteConnectorPage(ctx, w.rel_path, `published-works(${sourceId}): remove feed ${feedId} page ${w.slug}`, `published-works:${sourceId}:feed_removed`, { soft: true });
          delete state.works[k];
          removedPages++;
        } else {
          w.memberships = remaining;
        }
      }
      delete state.feed_cursors[feedId];
      await savePublishedWorksState(engine, sourceId, freshMeta.incarnation, cursorKey, state, session, { final: true, summary });
      await updatePublishedWorksSourceConfig(engine, sourceId, freshMeta.incarnation, { ...freshMeta.config, pw_feeds: nextFeeds });
    });
    return { source_id: sourceId, removed_feed_id: feedId, mode, removed_pages: removedPages };
  }

  return withPublishedWorksLease(engine, sourceId, {}, async (lease) => {
    const cfg = parsePublishedWorksSourceConfig(lease.source.config, lease.source.local_path ?? '');
    if (!cfg.feeds.some((f) => f.feed_id === feedId)) {
      throw opError('invalid_params', `Feed "${feedId}" is not registered on source "${sourceId}".`, `Run gbrain works feeds list --source ${sourceId} to inspect registered feed IDs.`);
    }
    const nextFeeds = cfg.feeds.filter((f) => f.feed_id !== feedId);
    let removedPages = 0;

    if (mode === 'remove-pages') {
      const { state, cursorKey } = await loadPublishedWorksState(engine, sourceId, lease.source.incarnation, cfg, null);
      const summary: PublishSummary = { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 };
      const ctx: ConnectorPublishCtx = { engine, sourceId, managed: null, summary, label: 'Published Works', tag: PUBLISHED_WORKS_KIND, record: cfg.record, dir: cfg.dir };
      for (const [k, w] of Object.entries(state.works)) {
        const remaining = w.memberships.filter((m) => m !== feedId);
        if (w.memberships.includes(feedId) && remaining.length === 0) {
          await deleteConnectorPage(ctx, w.rel_path, `published-works(${sourceId}): remove feed ${feedId} page ${w.slug}`, `published-works:${sourceId}:feed_removed`, { soft: true });
          delete state.works[k];
          removedPages++;
        } else {
          w.memberships = remaining;
        }
      }
      delete state.feed_cursors[feedId];
      await savePublishedWorksState(engine, sourceId, lease.source.incarnation, cursorKey, state, null, { final: true, summary, assertLease: lease.assertHeld });
    }

    await lease.assertHeld();
    await updatePublishedWorksSourceConfig(engine, sourceId, lease.source.incarnation, {
      ...lease.source.config,
      pw_feeds: nextFeeds,
    });
    return { source_id: sourceId, removed_feed_id: feedId, mode, removed_pages: removedPages };
  });
}

export interface WorksAddOpts {
  url: string;
  role?: PublishedWorkRole;
  ownership?: PublishedWorkOrigin;
  subtype?: PublishedWorkSubtype;
  confirmPublic?: boolean;
  onExisting?: OnExistingPolicy;
  dryRun?: boolean;
}

export async function worksAddSingle(
  engine: BrainEngine,
  sourceId: string,
  opts: WorksAddOpts,
  deps: PublishedWorksSyncDeps = {},
) {
  assertPublishedWorksSqlCapability(engine);
  assertSafePublicUrl(opts.url);
  const displayUrl = normalizePublicDisplayUrl(opts.url);
  const ytId = extractYouTubeVideoId(displayUrl);
  const sourceMeta = await loadActivePublishedWorksSource(engine, sourceId);
  const cfg = parsePublishedWorksSourceConfig(sourceMeta.config, sourceMeta.local_path ?? '');
  const apiKey = resolveYouTubeApiKey(cfg.tokenEnv, deps.env);
  const budget = createRunBudget(deps);

  const runFetch = async (knownPublicYtIds?: ReadonlySet<string>) => {
    const item = ytId
      ? await verifyAndFetchYouTubeItem(ytId, {
          apiKey,
          knownPublicVideoIds: knownPublicYtIds,
          confirmPublic: opts.confirmPublic,
          sourceId,
          http: deps.http,
          budget,
        })
      : await fetchPublicUrlSnapshot(displayUrl, {
          subtype: opts.subtype,
          http: deps.http,
          budget,
        });
    if (opts.subtype) item.subtype = opts.subtype;
    return item;
  };

  if (opts.dryRun) {
    const item = await runFetch();
    return { source_id: sourceId, dry_run: true, work_key: item.work_key, title: item.title, display_url: item.display_url, subtype: item.subtype };
  }

  return withPublishedWorksSync(
    engine,
    sourceId,
    cfg,
    { sourceId, noExtract: true },
    async (managed, _opts, assertLease) => {
      const nowIso = new Date(deps.now ? deps.now() : Date.now()).toISOString();
      const { state, cursorKey } = await loadPublishedWorksState(engine, sourceId, sourceMeta.incarnation, cfg, managed);
      const knownPublicYtIds = new Set<string>(Object.keys(state.works).filter((k) => k.startsWith('yt:')).map((k) => k.slice(3)));
      const item = await runFetch(knownPublicYtIds);
      const owner = cfg.ownerSlug ? await validateOwnerSlug(engine, cfg.ownerSlug, cfg.linkSources) : null;
      const entityIndex = buildEntityMatcherIndex(await loadLinkableEntities(engine, cfg.linkSources, sourceId));
      const summary: PublishSummary = { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 };
      const stagedGit = !managed && cfg.record === 'git' ? createStagedConnectorGitBatch() : undefined;
      const ctx: ConnectorPublishCtx = {
        engine, sourceId, managed, summary, label: 'Published Works', tag: PUBLISHED_WORKS_KIND,
        record: cfg.record, dir: cfg.dir, gated: true, ...(stagedGit ? { stagedGit } : {}),
      };
      const outcome = await stageOrPublishWorkItem({
        ctx,
        state,
        item,
        origin: opts.ownership ?? 'first_party',
        ownerRole: opts.role ?? 'author',
        owner,
        entityIndex,
        onExisting: opts.onExisting ?? 'skip',
        snapshotOnly: true,
        nowIso,
      });
      if (stagedGit) await flushStagedConnectorGit(ctx, `published-works(${sourceId}): add ${state.works[item.work_key]?.slug ?? item.work_key}`, { assertLease });
      await reconcileWorkLinks(engine, sourceId, state, summary.pagesAffected, managed);
      const rec = state.works[item.work_key];
      await savePublishedWorksState(engine, sourceId, sourceMeta.incarnation, cursorKey, state, managed, { final: true, summary, assertLease });
      return {
        source_id: sourceId,
        dry_run: false,
        status: outcome,
        work_key: item.work_key,
        slug: rec?.slug ?? null,
        display_url: item.display_url,
        title: item.title,
      };
    },
    undefined,
    sourceMeta,
  );
}

/**
 * Fetches one work again. A page somebody edited is kept (`kept_edited`) unless `replaceEdited`, which takes gbrain's
 * version. A work the feed gives no address of its own has no page to fetch: its feed's next sync replaces it.
 */
export async function worksRefresh(
  engine: BrainEngine,
  sourceId: string,
  slugOrKey: string,
  deps: PublishedWorksSyncDeps = {},
  opts: { replaceEdited?: boolean } = {},
) {
  assertPublishedWorksSqlCapability(engine);
  const sourceMeta = await loadActivePublishedWorksSource(engine, sourceId);
  const cfg = parsePublishedWorksSourceConfig(sourceMeta.config, sourceMeta.local_path ?? '');
  return withPublishedWorksSync(
    engine,
    sourceId,
    cfg,
    { sourceId, noExtract: true },
    async (managed, _opts, assertLease) => {
      const nowIso = new Date(deps.now ? deps.now() : Date.now()).toISOString();
      const { state, cursorKey } = await loadPublishedWorksState(engine, sourceId, sourceMeta.incarnation, cfg, managed);
      const rec = findWorkRecord(state.works, slugOrKey);
      if (!rec) throw opError('not_found', `Work "${slugOrKey}" was not found in source "${sourceId}".`, `Run gbrain works list --source ${sourceId} to see indexed works.`);
      if (opts.replaceEdited && cfg.feeds.some((feed) => rec.memberships.includes(feed.feed_id) && feed.display_url === rec.display_url)) {
        rec.replace_edited = true;
        await savePublishedWorksState(engine, sourceId, sourceMeta.incarnation, cursorKey, state, managed, { final: true, assertLease });
        return { source_id: sourceId, status: 'replaced_on_next_sync' as const, slug: rec.slug, work_key: rec.work_key };
      }
      const apiKey = resolveYouTubeApiKey(cfg.tokenEnv, deps.env);
      const budget = createRunBudget(deps);
      const ytId = extractYouTubeVideoId(rec.display_url);
      // Do not pass confirmPublic: true on refresh so videos that flipped to unlisted/private are rejected.
      const item = ytId
        ? await verifyAndFetchYouTubeItem(ytId, { apiKey, knownPublicVideoIds: new Set([ytId]), confirmPublic: false, sourceId, http: deps.http, budget })
        : await fetchPublicUrlSnapshot(rec.display_url, { subtype: rec.subtype, http: deps.http, budget });
      item.subtype = rec.subtype;
      const owner = cfg.ownerSlug ? await validateOwnerSlug(engine, cfg.ownerSlug, cfg.linkSources) : null;
      const entityIndex = buildEntityMatcherIndex(await loadLinkableEntities(engine, cfg.linkSources, sourceId));
      const summary: PublishSummary = { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 };
      const stagedGit = !managed && cfg.record === 'git' ? createStagedConnectorGitBatch() : undefined;
      const ctx: ConnectorPublishCtx = { engine, sourceId, managed, summary, label: 'Published Works', tag: PUBLISHED_WORKS_KIND, record: cfg.record, dir: cfg.dir, gated: true, ...(stagedGit ? { stagedGit } : {}) };
      const outcome = await stageOrPublishWorkItem({
        ctx, state, item, origin: rec.origin, ownerRole: rec.owner_role, owner, entityIndex, onExisting: 'skip', replaceEdited: opts.replaceEdited, nowIso,
      });
      if (stagedGit) await flushStagedConnectorGit(ctx, `published-works(${sourceId}): refresh ${rec.slug}`, { assertLease });
      await reconcileWorkLinks(engine, sourceId, state, summary.pagesAffected, managed);
      await savePublishedWorksState(engine, sourceId, sourceMeta.incarnation, cursorKey, state, managed, { final: true, summary, assertLease });
      return { source_id: sourceId, status: outcome, slug: rec.slug, work_key: rec.work_key };
    },
    undefined,
    sourceMeta,
  );
}

/** After a command wrote a page back with its text: still gbrain's own text when it was before, otherwise still somebody's edit. */
function recordRewrittenText(rec: WorkRecord, before: SavedWorkPage | null, own: boolean, body: string): void {
  if (own) {
    rec.text_hash = workTextHash(body);
    rec.prev_text_hash = before!.hash;
  } else rec.text_hash ??= EDITED_TEXT;
}

/**
 * Attach a local transcript (.txt / .vtt / .srt) into a durable owner-transcript fence that
 * takes strict precedence over provider captions and survives file deletion & retitled re-syncs.
 */
export async function worksAttachTranscript(
  engine: BrainEngine,
  sourceId: string,
  slugOrKey: string,
  transcriptText: string,
  deps: PublishedWorksSyncDeps = {},
) {
  assertPublishedWorksSqlCapability(engine);
  const rawTranscript = transcriptText;
  const { block, sha256 } = buildOwnerTranscriptBlock(rawTranscript);
  const sourceMeta = await loadActivePublishedWorksSource(engine, sourceId);
  const cfg = parsePublishedWorksSourceConfig(sourceMeta.config, sourceMeta.local_path ?? '');

  return withPublishedWorksSync(
    engine,
    sourceId,
    cfg,
    { sourceId, noExtract: true },
    async (managed, _opts, assertLease) => {
      const nowIso = new Date(deps.now ? deps.now() : Date.now()).toISOString();
      const { state, cursorKey } = await loadPublishedWorksState(engine, sourceId, sourceMeta.incarnation, cfg, managed);
      const rec = findWorkRecord(state.works, slugOrKey);
      if (!rec) throw opError('not_found', `Work "${slugOrKey}" was not found in source "${sourceId}".`, `Run gbrain works list --source ${sourceId}.`);
      // The snapshot carries the page's tags; getPage's frontmatter does not, and a rewrite without them would prune every tag.
      const snapshot = await engine.readPageSnapshot(rec.slug, { sourceId });
      if (!snapshot) throw opError('not_found', `Page "${rec.slug}" does not exist in source "${sourceId}".`, `Run gbrain sync --source ${sourceId} first.`);
      const existing = snapshot.page;
      assertInlineBody(existing, 'published-works attach-transcript');

      const before = await readSavedWorkPage(engine, sourceId, rec.slug);
      const own = before !== null && await isOwnWorkText(engine, before, rec);
      const cleanedBody = stripProviderTranscriptSection(stripOwnerTranscriptBlock(existing.compiled_truth ?? ''));
      const combinedBody = [cleanedBody, `## Transcript (Owner Attached)\n\n${block}`].filter(Boolean).join('\n\n');
      const nextFm: Record<string, unknown> = { ...(existing.frontmatter ?? {}), transcript_status: 'owner_attached' };
      const existingTags = snapshot.tags;
      const updatedMarkdown = serializePageToMarkdown({
        ...existing,
        frontmatter: nextFm,
        compiled_truth: combinedBody,
      }, existingTags);

      const summary: PublishSummary = { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 };
      const stagedGit = !managed && cfg.record === 'git' ? createStagedConnectorGitBatch() : undefined;
      const ctx: ConnectorPublishCtx = { engine, sourceId, managed, summary, label: 'Published Works', tag: PUBLISHED_WORKS_KIND, record: cfg.record, dir: cfg.dir, gated: false, ...(stagedGit ? { stagedGit } : {}) };
      await publishConnectorPage(ctx, {
        relPath: rec.rel_path,
        markdown: updatedMarkdown,
        commitMessage: `published-works(${sourceId}): attach owner transcript for ${rec.slug}`,
        privateMessage: `published-works(${sourceId}): remove private page ${rec.slug}`,
        retireReason: `published-works:${sourceId}:transcript_attached`,
      });
      if (stagedGit) await flushStagedConnectorGit(ctx, `published-works(${sourceId}): attach owner transcript for ${rec.slug}`, { assertLease });
      rec.transcript_status = 'owner_attached';
      rec.transcript_sha = sha256;
      recordRewrittenText(rec, before, own, combinedBody);
      rec.updated_at = nowIso;
      await savePublishedWorksState(engine, sourceId, sourceMeta.incarnation, cursorKey, state, managed, { final: true, summary, assertLease });
      return { source_id: sourceId, slug: rec.slug, work_key: rec.work_key, transcript_status: 'owner_attached', transcript_sha: sha256 };
    },
    undefined,
    sourceMeta,
  );
}

/** Promote a shared-channel review candidate or confirm an indexed work's first-party role. */
export async function worksConfirmRole(
  engine: BrainEngine,
  sourceId: string,
  slugOrKey: string,
  role: PublishedWorkRole,
  deps: PublishedWorksSyncDeps = {},
) {
  assertPublishedWorksSqlCapability(engine);
  const sourceMeta = await loadActivePublishedWorksSource(engine, sourceId);
  const cfg = parsePublishedWorksSourceConfig(sourceMeta.config, sourceMeta.local_path ?? '');
  return withPublishedWorksSync(
    engine,
    sourceId,
    cfg,
    { sourceId, noExtract: true },
    async (managed, _opts, assertLease) => {
      const nowIso = new Date(deps.now ? deps.now() : Date.now()).toISOString();
      const { state, cursorKey } = await loadPublishedWorksState(engine, sourceId, sourceMeta.incarnation, cfg, managed);
      const owner = cfg.ownerSlug ? await validateOwnerSlug(engine, cfg.ownerSlug, cfg.linkSources) : null;
      const entityIndex = buildEntityMatcherIndex(await loadLinkableEntities(engine, cfg.linkSources, sourceId));
      const summary: PublishSummary = { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 };
      const stagedGit = !managed && cfg.record === 'git' ? createStagedConnectorGitBatch() : undefined;
      const ctx: ConnectorPublishCtx = { engine, sourceId, managed, summary, label: 'Published Works', tag: PUBLISHED_WORKS_KIND, record: cfg.record, dir: cfg.dir, gated: true, ...(stagedGit ? { stagedGit } : {}) };

      const candidate = state.review_candidates[slugOrKey];
      let targetSlug: string;
      let targetKey: string;
      if (candidate) {
        const candidateItem = {
          work_key: candidate.work_key,
          display_url: candidate.display_url,
          title: candidate.title,
          published_at: candidate.published_at,
          subtype: candidate.subtype,
          description: '',
          source_channel: candidate.source_channel ?? null,
          feed_id: candidate.feed_id,
          public_verified: true,
        };
        const outcome = await stageOrPublishWorkItem({
          ctx,
          state,
          item: candidateItem,
          origin: 'first_party',
          ownerRole: role,
          owner,
          entityIndex,
          onExisting: 'skip',
          feedId: candidate.feed_id,
          confirmedRole: role,
          nowIso,
        });
        if (outcome === 'skipped_existing') {
          await savePublishedWorksState(engine, sourceId, sourceMeta.incarnation, cursorKey, state, managed, { final: true, summary, assertLease });
          return {
            source_id: sourceId,
            status: 'skipped_existing' as const,
            slug: null,
            work_key: candidate.work_key,
            origin: 'first_party' as const,
            owner_role: role,
            existing: state.adoption_candidates[candidate.work_key] ?? null,
          };
        }
        delete state.review_candidates[slugOrKey];
        targetKey = candidate.work_key;
        targetSlug = state.works[targetKey]!.slug;
      } else {
        const rec = findWorkRecord(state.works, slugOrKey);
        if (!rec) throw opError('not_found', `Work or review candidate "${slugOrKey}" was not found in source "${sourceId}".`, `Run gbrain works status --source ${sourceId} --candidates.`);
        // The snapshot carries the page's tags; getPage's frontmatter does not, and a rewrite without them would prune every tag.
        const snapshot = await engine.readPageSnapshot(rec.slug, { sourceId });
        if (!snapshot) throw opError('not_found', `Page "${rec.slug}" not found.`, `Run gbrain sync --source ${sourceId}.`);
        const existing = snapshot.page;
        assertInlineBody(existing, 'published-works confirm-role');
        const existingFm = (existing.frontmatter ?? {}) as Record<string, unknown>;
        const existingBody = existing.compiled_truth ?? '';
        const before = await readSavedWorkPage(engine, sourceId, rec.slug);
        const own = before !== null && await isOwnWorkText(engine, before, rec);
        const nextBody = updateAttributionLine(existingBody, role, 'first_party');
        const cleanDesc = extractDescriptionFromBody(existingBody);
        const preservedTags = snapshot.tags;
        const links = linkPublishedWork(
          {
            work_key: rec.work_key,
            display_url: rec.display_url,
            title: rec.title,
            published_at: rec.published_at,
            subtype: rec.subtype,
            description: cleanDesc,
            source_channel: rec.source_channel,
            tags: preservedTags,
          },
          { origin: 'first_party', ownerRole: role, owner, index: entityIndex },
        );
        // Mutate ONLY origin, owner_role, and derived role/entity edges in frontmatter, plus the renderer's own Role/Origin
        // line in the body so it agrees with them; Description, Content, Transcript, related, tags, duration and every fence stay verbatim.
        const nextFm: Record<string, unknown> = {
          ...existingFm,
          origin: 'first_party',
          owner_role: role,
        };
        for (const [k, vals] of [
          ['hosted_by', links.hosted_by],
          ['authored_by', links.authored_by],
          ['features', links.features],
          ['discusses', links.discusses],
        ] as const) {
          if (vals.length > 0) nextFm[k] = vals;
          else delete nextFm[k];
        }
        const finalMarkdown = serializePageToMarkdown({
          ...existing,
          frontmatter: nextFm,
          compiled_truth: nextBody,
        }, preservedTags);
        await publishConnectorPage(ctx, {
          relPath: rec.rel_path,
          markdown: finalMarkdown,
          commitMessage: `published-works(${sourceId}): confirm role ${role} on ${rec.slug}`,
          privateMessage: `published-works(${sourceId}): remove private page ${rec.slug}`,
          retireReason: `published-works:${sourceId}:role_confirmed`,
        });
        rec.origin = 'first_party';
        rec.owner_role = role;
        rec.confirmed_role = role;
        recordRewrittenText(rec, before, own, nextBody);
        rec.updated_at = nowIso;
        targetKey = rec.work_key;
        targetSlug = rec.slug;
      }

      if (stagedGit) await flushStagedConnectorGit(ctx, `published-works(${sourceId}): confirm role ${role} on ${targetSlug}`, { assertLease });
      await reconcileWorkLinks(engine, sourceId, state, summary.pagesAffected, managed);
      await savePublishedWorksState(engine, sourceId, sourceMeta.incarnation, cursorKey, state, managed, { final: true, summary, assertLease });
      return { source_id: sourceId, slug: targetSlug, work_key: targetKey, origin: 'first_party', owner_role: role };
    },
    undefined,
    sourceMeta,
  );
}

/** Non-destructive provenance adoption of an existing page (`<source>:<slug>`) into the published-works catalog. */
export async function worksAdopt(
  engine: BrainEngine,
  sourceId: string,
  targetRef: string,
  opts: { role?: PublishedWorkRole; subtype?: PublishedWorkSubtype } = {},
  deps: PublishedWorksSyncDeps = {},
) {
  assertPublishedWorksSqlCapability(engine);
  const sourceMeta = await loadActivePublishedWorksSource(engine, sourceId);
  const cfg = parsePublishedWorksSourceConfig(sourceMeta.config, sourceMeta.local_path ?? '');
  const defaultSrc = await configuredDefaultSource(engine);
  const { sourceId: existingSrc, slug: existingSlug } = parseQualifiedSlugRef(targetRef, defaultSrc);
  const allowedSources = await publicLinkableSources(engine, cfg.linkSources);
  if (!allowedSources.has(existingSrc)) {
    throw worksOwnerSlugInvalid(targetRef, 'restricted_source');
  }
  // One read: the title, URL and date copied into the world-visible catalog come from the revision whose privacy was
  // checked, and the check is the one for copying a page's text elsewhere (aliases, readers, folder rules, pending folders).
  const [existingPage] = await engine.executeRaw<{ title: string | null; type: string; frontmatter: unknown; folder_restricted: boolean; is_world_visible: boolean }>(
    `SELECT p.title, p.type, p.frontmatter,
            ${folderRestrictedSql('p')} AS folder_restricted,
            (${privatePagesFilterFragment('p')}) AS is_world_visible
       FROM pages p
      WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL
      LIMIT 1`,
    [existingSrc, existingSlug],
  );
  if (!existingPage) {
    throw opError('not_found', `Page "${existingSrc}:${existingSlug}" does not exist.`, 'Pass an existing source:slug page reference (for example, default:media/video/example).');
  }
  const fm = frontmatterObject(existingPage.frontmatter);
  if (!existingPage.is_world_visible || isDerivationPrivate({ type: existingPage.type, frontmatter: fm, folder_restricted: existingPage.folder_restricted })) {
    throw worksOwnerSlugInvalid(targetRef, 'private');
  }
  const rawUrl = typeof fm.url === 'string' ? fm.url.trim() : '';
  if (!rawUrl) {
    throw opError('invalid_params', `Page "${existingSrc}:${existingSlug}" has no public url in frontmatter to adopt.`, 'Add a public url field or register the public URL with gbrain works add.');
  }
  assertSafePublicUrl(rawUrl);
  const displayUrl = normalizePublicDisplayUrl(rawUrl);
  const ytId = extractYouTubeVideoId(displayUrl);
  const workKey = computeWorkKey({ youtubeVideoId: ytId, displayUrl });

  return withPublishedWorksSync(
    engine,
    sourceId,
    cfg,
    { sourceId, noExtract: true },
    async (managed, _opts, assertLease) => {
      const nowIso = new Date(deps.now ? deps.now() : Date.now()).toISOString();
      const { state, cursorKey } = await loadPublishedWorksState(engine, sourceId, sourceMeta.incarnation, cfg, managed);
      const owner = cfg.ownerSlug ? await validateOwnerSlug(engine, cfg.ownerSlug, cfg.linkSources) : null;
      const entityIndex = buildEntityMatcherIndex(await loadLinkableEntities(engine, cfg.linkSources, sourceId));
      const summary: PublishSummary = { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 };
      const stagedGit = !managed && cfg.record === 'git' ? createStagedConnectorGitBatch() : undefined;
      const ctx: ConnectorPublishCtx = { engine, sourceId, managed, summary, label: 'Published Works', tag: PUBLISHED_WORKS_KIND, record: cfg.record, dir: cfg.dir, gated: true, ...(stagedGit ? { stagedGit } : {}) };

      const item = {
        work_key: workKey,
        display_url: displayUrl,
        title: existingPage.title || existingSlug,
        published_at: typeof fm.published_at === 'string' ? fm.published_at : null,
        subtype: opts.subtype ?? 'article',
        description: `Adopted catalog entry referencing [[${existingSrc}:${existingSlug}]].`,
        public_verified: true,
      };
      await stageOrPublishWorkItem({
        ctx, state, item, origin: 'first_party', ownerRole: opts.role ?? 'author', owner, entityIndex, onExisting: 'alias', snapshotOnly: true, explicitAliasOf: `[[${existingSrc}:${existingSlug}]]`, nowIso,
      });
      if (state.works[workKey]) {
        state.works[workKey]!.adopted_from = { source_id: existingSrc, slug: existingSlug };
      }
      delete state.adoption_candidates[workKey];
      if (stagedGit) await flushStagedConnectorGit(ctx, `published-works(${sourceId}): adopt ${existingSrc}:${existingSlug}`, { assertLease });
      await reconcileWorkLinks(engine, sourceId, state, summary.pagesAffected, managed);
      await savePublishedWorksState(engine, sourceId, sourceMeta.incarnation, cursorKey, state, managed, { final: true, summary, assertLease });
      return {
        source_id: sourceId,
        work_key: workKey,
        slug: state.works[workKey]?.slug ?? null,
        adopted_from: `${existingSrc}:${existingSlug}`,
      };
    },
    undefined,
    sourceMeta,
  );
}

/**
 * Retract a published work via deleteConnectorPage (managed/unmanaged Git/DB + fact retirement)
 * and record a durable tombstone that survives future syncs AND --reset-checkpoint.
 */
export async function worksRemove(
  engine: BrainEngine,
  sourceId: string,
  slugOrKey: string,
  reason?: string,
  deps: PublishedWorksSyncDeps = {},
) {
  assertPublishedWorksSqlCapability(engine);
  const sourceMeta = await loadActivePublishedWorksSource(engine, sourceId);
  const cfg = parsePublishedWorksSourceConfig(sourceMeta.config, sourceMeta.local_path ?? '');
  return withPublishedWorksSync(
    engine,
    sourceId,
    cfg,
    { sourceId, noExtract: true },
    async (managed, _opts, assertLease) => {
      const nowIso = new Date(deps.now ? deps.now() : Date.now()).toISOString();
      const { state, cursorKey } = await loadPublishedWorksState(engine, sourceId, sourceMeta.incarnation, cfg, managed);
      const rec = findWorkRecord(state.works, slugOrKey);
      if (!rec) throw opError('not_found', `Work "${slugOrKey}" was not found in source "${sourceId}".`, `Run gbrain works list --source ${sourceId}.`);
      // Record durable suppression tombstone (preserving WorkRecord metadata for restore) BEFORE deleting.
      state.suppressions[rec.work_key] = {
        work_key: rec.work_key,
        slug: rec.slug,
        removed_at: nowIso,
        reason: reason ?? null,
        work: { ...rec },
      };
      await writeDurableSuppressions(engine, sourceId, sourceMeta.incarnation, state.suppressions, assertLease);
      const summary: PublishSummary = { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 };
      const ctx: ConnectorPublishCtx = { engine, sourceId, managed, summary, label: 'Published Works', tag: PUBLISHED_WORKS_KIND, record: cfg.record, dir: cfg.dir };
      await deleteConnectorPage(ctx, rec.rel_path, `published-works(${sourceId}): remove ${rec.slug}`, `published-works:${sourceId}:removed`, { soft: true });
      delete state.works[rec.work_key];
      await savePublishedWorksState(engine, sourceId, sourceMeta.incarnation, cursorKey, state, managed, { final: true, summary, assertLease });
      return {
        source_id: sourceId,
        work_key: rec.work_key,
        slug: rec.slug,
        suppressed: true,
        facts_retired: summary.factsRetired,
        note: 'Removed from active memory and working HEAD. Prior Git history and backups may still contain earlier commits.',
      };
    },
    undefined,
    sourceMeta,
  );
}

/** Clear a work's suppression tombstone so the next sync (or immediate refresh) re-ingests it. */
export async function worksRestore(
  engine: BrainEngine,
  sourceId: string,
  slugOrKey: string,
  _deps: PublishedWorksSyncDeps = {},
) {
  assertPublishedWorksSqlCapability(engine);
  const sourceMeta = await loadActivePublishedWorksSource(engine, sourceId);
  const cfg = parsePublishedWorksSourceConfig(sourceMeta.config, sourceMeta.local_path ?? '');
  return withPublishedWorksSync(
    engine,
    sourceId,
    cfg,
    { sourceId, noExtract: true },
    async (managed, _opts, assertLease) => {
      const { state, cursorKey } = await loadPublishedWorksState(engine, sourceId, sourceMeta.incarnation, cfg, managed);
      const match = state.suppressions[slugOrKey] ?? Object.values(state.suppressions).find((s) => s.slug === slugOrKey) ?? null;
      if (!match) {
        throw opError('not_found', `No suppressed work matching "${slugOrKey}" in source "${sourceId}".`, `Run gbrain works list --source ${sourceId} --excluded to view suppressed works.`);
      }
      delete state.suppressions[match.work_key];
      await writeDurableSuppressions(engine, sourceId, sourceMeta.incarnation, state.suppressions, assertLease);
      let restoredFromSoftDelete = false;
      let catalogRestored = false;
      // On repo-less database sources, revive the soft-deleted DB row and restore its state.works record immediately.
      // On git-backed sources, Git is the parent: clearing the tombstone lets the next sync (or works add for snapshots) re-commit the file first.
      if (!managed && cfg.record === 'database') {
        try {
          restoredFromSoftDelete = await restoreConnectorPage(engine, sourceId, match.slug);
          if (restoredFromSoftDelete) {
            // A tombstone written before tombstones kept the work record has none: the record is rebuilt from the restored page.
            const work = match.work ?? workRecordFromPage(match.work_key, await engine.getPage(match.slug, { sourceId }));
            if (work) {
              state.works[match.work_key] = { ...work, updated_at: new Date().toISOString() };
              catalogRestored = true;
            }
          }
        } catch {
          restoredFromSoftDelete = false;
          catalogRestored = false;
          delete state.works[match.work_key];
        }
      }
      await savePublishedWorksState(engine, sourceId, sourceMeta.incarnation, cursorKey, state, managed, { final: true, assertLease });
      // The catalog record is back only when `catalogRestored`; otherwise the tombstone is cleared and the work returns
      // through `next`, built from the saved record: a feed work on the next sync, a snapshot by the command that made it.
      const nextArgv = catalogRestored ? null : restoreArgv(sourceId, match.work);
      return {
        source_id: sourceId,
        work_key: match.work_key,
        slug: match.slug,
        restored: true,
        restored_from_soft_delete: restoredFromSoftDelete,
        catalog_restored: catalogRestored,
        next: nextArgv ? nextArgv.map(shellQuote).join(' ') : null,
        next_argv: nextArgv,
        ...(!catalogRestored && !match.work
          ? { note: `This tombstone predates saved work records. A work that came from a feed returns on the next sync; one added by URL returns with gbrain works add <url> --source ${shellQuote(sourceId)}.` }
          : {}),
      };
    },
    undefined,
    sourceMeta,
  );
}

export async function worksList(
  engine: BrainEngine,
  opts: { sourceId?: string; subtype?: string; excluded?: boolean; allowedSourceIds?: readonly string[] | null } = {},
) {
  assertPublishedWorksSqlCapability(engine);
  const ids = opts.sourceId
    ? [await resolvePublishedWorksSourceId(engine, opts.sourceId, opts.allowedSourceIds)]
    : await listPublishedWorksSourceIds(engine, opts.allowedSourceIds);
  const managed = await readManagedMode(engine);
  const sources: Array<{ source_id: string; works: WorkRecord[]; excluded: Array<{ work_key: string; slug: string; removed_at: string; reason: string | null }> }> = [];
  for (const id of ids) {
    const meta = await loadActivePublishedWorksSource(engine, id);
    const rawState = await readConnectorCursorState(engine, meta, managed);
    const state = normalizePublishedWorksState(rawState);
    const durableSuppressions = await readDurableSuppressions(engine, id, meta.incarnation);
    state.suppressions = { ...state.suppressions, ...durableSuppressions };
    let works = Object.values(state.works);
    if (opts.subtype) works = works.filter((w) => w.subtype === opts.subtype);
    works.sort((a, b) => (b.published_at ?? '').localeCompare(a.published_at ?? '') || a.slug.localeCompare(b.slug));
    const excluded = Object.values(state.suppressions).sort((a, b) => b.removed_at.localeCompare(a.removed_at));
    sources.push({ source_id: id, works: opts.excluded ? [] : works, excluded: opts.excluded ? excluded : [] });
  }
  return { sources };
}

export async function worksStatus(
  engine: BrainEngine,
  opts: { sourceId?: string; candidates?: boolean; allowedSourceIds?: readonly string[] | null } = {},
) {
  assertPublishedWorksSqlCapability(engine);
  const ids = opts.sourceId
    ? [await resolvePublishedWorksSourceId(engine, opts.sourceId, opts.allowedSourceIds)]
    : await listPublishedWorksSourceIds(engine, opts.allowedSourceIds);
  const allHolds = await readAllSourceHolds(engine, { sourceIds: ids });
  const holdsBySource = new Map(allHolds.map((h) => [h.sourceId, h.held]));

  const managed = await readManagedMode(engine);
  const sources = [];
  for (const id of ids) {
    const meta = await loadActivePublishedWorksSource(engine, id);
    const cfg = parsePublishedWorksSourceConfig(meta.config, meta.local_path ?? '');
    const rawState = await readConnectorCursorState(engine, meta, managed);
    const state = normalizePublishedWorksState(rawState);
    const durableSuppressions = await readDurableSuppressions(engine, id, meta.incarnation);
    state.suppressions = { ...state.suppressions, ...durableSuppressions };
    const held = holdsBySource.get(id) ?? [];
    sources.push({
      source_id: id,
      record: cfg.record,
      owner_slug: cfg.ownerSlug,
      feeds: cfg.feeds.map((f) => ({
        feed_id: f.feed_id,
        kind: f.kind,
        display_url: f.display_url,
        ownership: f.ownership,
        role: f.role,
        subtype: f.subtype,
        cursor: state.feed_cursors[f.feed_id] ?? null,
      })),
      works_count: Object.keys(state.works).length,
      suppressed_count: Object.keys(state.suppressions).length,
      held_count: held.length,
      held,
      adoption_candidates: Object.values(state.adoption_candidates),
      review_candidates_count: Object.keys(state.review_candidates).length,
      ...(opts.candidates ? { review_candidates: Object.values(state.review_candidates) } : {}),
    });
  }
  return { sources };
}

export { parseMarkdown };
