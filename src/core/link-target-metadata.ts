import type { BrainEngine } from './engine.ts';
import type { ReflexPageRow } from './engine-sql/reflex-reads.ts';
import type { EntityRef, FrontmatterFieldMapping, SlugResolver } from './link-extraction.ts';
import { isAttendanceOriginPage, parseAttendanceEntry } from './attendance-extraction.ts';
import { followRetirement, isRetiredPageFrontmatter } from './entities/resolve.ts';
import { exactSlugCandidates } from './exact-slug-candidates.ts';
import { parseQualifiedFrontmatterTarget } from './qualified-link-target.ts';
import {
  getCode,
  getMessage,
  isConnectionLoss,
  isConnectTimeoutError,
  isFilesystemError,
  isLockTimeoutError,
  isNonConnectionSqlstate,
  isRetryableConnError,
  isServerRefusingConnections,
  isStalePlanError,
  isStatementTimeoutError,
  isVanishedSocketError,
  quotesPath,
} from './retry-matcher.ts';
import { isAbortedTransaction } from './rust-engine/store-errors.ts';
import { slugifyPath, slugifySegment } from './sync.ts';
import { isMissingSchemaObject, normalizeSlug } from './utils.ts';

type LinkTargetPageMeta = Pick<ReflexPageRow, 'slug' | 'source_id' | 'title' | 'type' | 'frontmatter'>;
const CHUNK_SIZE = 100;
const key = (sourceId: string, slug: string) => `${sourceId}\0${slug}`;

function normalizeFrontmatter(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }
  return raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
}

function metadata({ slug, source_id, title, type, frontmatter }: LinkTargetPageMeta): LinkTargetPageMeta {
  return { slug, source_id, title, type, frontmatter: normalizeFrontmatter(frontmatter) };
}

const TRANSIENT_NETWORK_CODES: ReadonlySet<string> = new Set([
  'EAI_AGAIN',
  'ENOTFOUND',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNREFUSED',
]);

const TRANSIENT_NETWORK_RE = /\b(?:EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED)\b/i;

function isInterruptedDbSqlstate(code: string | undefined): boolean {
  if (!code) return false;
  return code === '25P02'
    || code === '40001'
    || code === '40P01'
    || /^(?:53|58|XX)[0-9A-Z]{3}$/.test(code);
}

function isInterruptedLinkReadError(candidate: unknown, includeStatementTimeout: boolean): boolean {
  const err = candidate as { code?: unknown; name?: unknown } | null;
  if (
    err?.code === 'preparation_deadline'
    || err?.code === 'read_deadline'
    || err?.code === 'statement_deadline'
    || err?.code === 'writer_pool_capacity'
    || err?.code === 'owner_unavailable'
    || err?.code === 'owner_busy'
    || err?.code === 'timeout'
    || err?.code === 'cancelled'
    || err?.code === 'response_too_large'
    || err?.code === 'owner_ipc_protocol'
    || err?.code === 'owner_ipc_peer_refused'
    || err?.code === 'engine_closed'
    || err?.code === 'rust_store_locked'
    || err?.code === 'rust_store_unreadable'
    || err?.code === 'internal_error'
    || err?.code === 'pglite_busy'
    || err?.code === 'pglite_closing'
    || err?.name === 'AbortError'
    || err?.name === 'PreparationDeadlineError'
    || err?.name === 'ReadDeadlineError'
    || err?.name === 'StatementDeadlineError'
    || err?.name === 'PgliteClosingError'
  ) {
    return true;
  }
  if (
    isConnectionLoss(candidate)
    || isRetryableConnError(candidate)
    || isServerRefusingConnections(candidate)
    || isVanishedSocketError(candidate)
    || isConnectTimeoutError(candidate)
    || isLockTimeoutError(candidate)
    || isStalePlanError(candidate)
    || isAbortedTransaction(candidate)
    || (includeStatementTimeout && isStatementTimeoutError(candidate))
  ) {
    return true;
  }
  const code = getCode(candidate);
  if (isInterruptedDbSqlstate(code)) return true;
  if (code !== undefined && TRANSIENT_NETWORK_CODES.has(code)) return true;
  if (!isFilesystemError(candidate) && !isNonConnectionSqlstate(code)) {
    const msg = getMessage(candidate);
    if (!quotesPath(msg) && (TRANSIENT_NETWORK_RE.test(msg) || /\b(?:PGlite is closed|PGLite not connected)\b/i.test(msg))) return true;
  }
  return false;
}

export function rethrowInterruptedLinkRead(error: unknown, opts?: { includeStatementTimeout?: boolean }) {
  const includeStatementTimeout = opts?.includeStatementTimeout === true;
  const queue: unknown[] = [error];
  const seen = new Set<unknown>();
  for (let visited = 0; queue.length > 0 && visited < 32; ) {
    const current = queue.shift();
    if (current == null || seen.has(current)) continue;
    seen.add(current);
    visited++;
    if (isInterruptedLinkReadError(current, includeStatementTimeout)) throw error;
    if (typeof current === 'object') {
      const obj = current as { cause?: unknown; errors?: unknown };
      if (obj.cause != null && !seen.has(obj.cause)) queue.push(obj.cause);
      if (Array.isArray(obj.errors)) {
        for (const inner of obj.errors) {
          if (inner != null && !seen.has(inner)) queue.push(inner);
        }
      }
    }
  }
}

function isUnsupportedBatchMetadataError(error: unknown): boolean {
  const err = error as { code?: string } | null;
  return err?.code === 'engine_capability_missing'
    || isMissingSchemaObject(error, 'table', 'needs_rederive')
    || isMissingSchemaObject(error, 'column', 'truth_lead');
}

export function createLinkTargetMetadataLoader(engine: BrainEngine, maxCacheEntries?: number) {
  const cache = new Map<string, LinkTargetPageMeta | null>();
  const live = new Map<string, string | null>();
  const needsPage = new Set<string>();
  let canBatch = typeof engine.readReflexPages === 'function' && typeof engine.readSiblingGroupRows === 'function';

  function trimCache(incoming = 1) {
    if (!maxCacheEntries) return;
    while (cache.size + incoming > maxCacheEntries && cache.size > 0) {
      const oldest = cache.keys().next().value!;
      cache.delete(oldest);
      live.delete(oldest);
      needsPage.delete(oldest);
    }
  }

  async function preload(sourceId: string, slugs: Iterable<string>) {
    if (!canBatch) return;
    const pending = [...new Set(slugs)].filter(slug => !cache.has(key(sourceId, slug)) && !needsPage.has(key(sourceId, slug)));
    if (!pending.length) return;
    for (let i = 0; i < pending.length; i += CHUNK_SIZE) {
      const chunk = pending.slice(i, i + CHUNK_SIZE);
      trimCache(chunk.length);
      let rows: ReflexPageRow[];
      try {
        rows = await engine.readReflexPages({ sourceIds: [sourceId], privacy: 'none' }, { kind: 'slugs', slugs: chunk });
      } catch (error) {
        rethrowInterruptedLinkRead(error);
        if (!isUnsupportedBatchMetadataError(error)) throw error;
        canBatch = false;
        return;
      }
      for (const row of rows) cache.set(key(row.source_id, row.slug), metadata(row));
      const missing = chunk.filter(slug => !cache.has(key(sourceId, slug)));
      if (!missing.length) continue;
      let siblingRows: Array<{ slug: string }>;
      try {
        siblingRows = await engine.readSiblingGroupRows(sourceId, missing);
      } catch (error) {
        rethrowInterruptedLinkRead(error);
        if (!isUnsupportedBatchMetadataError(error)) throw error;
        canBatch = false;
        return;
      }
      const hidden = new Set(siblingRows.map(row => row.slug));
      for (const slug of missing) {
        const id = key(sourceId, slug);
        if (hidden.has(slug)) needsPage.add(id);
        else {
          cache.set(id, null);
          if (typeof engine.readRetirementHop === 'function') live.set(id, null);
        }
      }
    }
  }

  async function get(slug: string, sourceId?: string): Promise<LinkTargetPageMeta | null> {
    const id = sourceId && key(sourceId, slug);
    if (id && cache.has(id)) return cache.get(id)!;
    const page = await engine.getPage(slug, sourceId ? { sourceId } : undefined);
    const meta = page ? metadata(page) : null;
    if (id) {
      trimCache();
      cache.set(id, meta);
    }
    return meta;
  }

  async function resolveLive(slug: string, page: LinkTargetPageMeta | null, sourceId?: string): Promise<string | null> {
    const source = sourceId ?? page?.source_id ?? 'default';
    const id = key(source, slug);
    if (live.has(id)) return live.get(id)!;
    const target = page && !isRetiredPageFrontmatter(page.frontmatter) ? slug
      : typeof engine.readRetirementHop !== 'function' ? (page ? null : slug)
      : (await followRetirement(engine, source, slug))?.slug ?? null;
    live.set(id, target);
    return target;
  }

  return { preload, get, resolveLive };
}

type SlugFilter = (slug: string) => boolean;
interface ResolverBatchHooks {
  sourceId: string;
  basenameCandidates(name: string): Promise<string[]>;
  preloadSlugs(slugs: Iterable<string>, sourceId?: string): Promise<void>;
  resolveBasenameMatchesFiltered(name: string, filter: SlugFilter): Promise<string[]>;
}
const RESOLVER_BATCH = Symbol('gbrain.resolverBatch');
export function getResolverBatch(resolver: SlugResolver): ResolverBatchHooks | undefined {
  return Object.getOwnPropertyDescriptor(resolver, RESOLVER_BATCH)?.value;
}
export function attachResolverBatch(resolver: SlugResolver, hooks: ResolverBatchHooks) {
  Object.defineProperty(resolver, RESOLVER_BATCH, { value: hooks, configurable: true });
}

interface BodyLookup {
  name: string;
  filter?: SlugFilter;
  pageRelative?: string[];
}

/**
 * Page-relative slugs for a bare `[[name]]` (no `/`), in the FS walker's resolveSlug order: the linking page's
 * directory, then each ancestor, stopping before the root, each in both slug grammars (#4855). The first one that is a
 * page wins (`nearestExisting`); the root-exact forms (#4062) stay the fallback. Empty for a root-level page.
 */
export function pageRelativeWikilinkSlugs(pageSlug: string, name: string, normalizeBasename: (s: string) => string): string[] {
  const forms = [...new Set([slugifyPath(name), normalizeBasename(name)])].filter(Boolean);
  const dirs = pageSlug.split('/').slice(0, -1);
  const slugs: string[] = [];
  for (let keep = dirs.length; keep > 0; keep--) for (const form of forms) slugs.push(`${dirs.slice(0, keep).join('/')}/${form}`);
  return [...new Set(slugs)];
}

/** The first of `candidates` that is among `existing`, in candidate order. */
export function nearestExisting(candidates: readonly string[], existing: readonly string[]): string | undefined {
  const pages = new Set(existing);
  return candidates.find(slug => pages.has(slug));
}

export function bodyLookup(ref: EntityRef, globalBasename: boolean, pageRelative: string[]): BodyLookup | undefined {
  if (ref.needsResolution) {
    const path = ref.slug.includes('/') ? slugifyPath(ref.slug) : '';
    if (path.includes('/')) {
      return { name: path.slice(path.lastIndexOf('/') + 1), filter: s => s === path || s.endsWith(`/${path}`) };
    }
    if (globalBasename) return { name: ref.slug };
    if (pageRelative.length) {
      const allowed = new Set(pageRelative);
      return { name: ref.slug, pageRelative, filter: s => allowed.has(s) };
    }
  } else if (pageRelative.length) {
    const name = ref.slug.slice(ref.slug.lastIndexOf('/') + 1);
    if (name.trim() !== name || name !== normalizeSlug(name)) return { name, pageRelative };
    const allowed = new Set(pageRelative);
    return { name, pageRelative, filter: s => allowed.has(s) };
  }
}

export async function preloadBodyTargets(batch: ResolverBatchHooks, passes: EntityRef[][], inWindow: (idx: number) => boolean,
  lookupFor: (ref: EntityRef, pass: number) => BodyLookup | undefined) {
  const lookups = new Map<EntityRef, BodyLookup>();
  const slugs = new Set<string>();
  for (const [pass, refs] of passes.entries()) for (const ref of refs) {
    if (!inWindow(ref.index!) || ref.sameDir) continue;
    const lookup = lookupFor(ref, pass);
    if (!lookup) continue;
    lookups.set(ref, lookup);
    for (const slug of await batch.basenameCandidates(lookup.name)) {
      if (!lookup.filter || lookup.filter(slug)) slugs.add(slug);
    }
  }
  await batch.preloadSlugs(slugs);
  return lookups;
}

export function* frontmatterTargets(slug: string, pageType: string, frontmatter: Record<string, unknown>,
  mappings: FrontmatterFieldMapping[], globalBasename: boolean, unwrapWikilink: (value: string) => string) {
  const pageRetired = isRetiredPageFrontmatter(frontmatter);
  const attendanceOrigin = !pageRetired && isAttendanceOriginPage({ type: pageType, slug, frontmatter });
  for (const mapping of mappings) {
    const canonicalAttendance = mapping.type === 'attended' && mapping.direction === 'incoming';
    if (pageRetired && mapping.type === 'attended') continue;
    if (mapping.pageType && (canonicalAttendance ? !attendanceOrigin : mapping.pageType !== pageType)) continue;
    for (const field of mapping.fields) {
      const value = frontmatter[field];
      if (value == null) continue;
      for (const entry of Array.isArray(value) ? value : [value]) {
        const obj = entry && typeof entry === 'object' ? entry as Record<string, unknown> : undefined;
        const nonEmpty = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim() : null;
        const explicit = nonEmpty(obj?.slug);
        const email = canonicalAttendance ? nonEmpty(obj?.email) : null;
        const label = typeof entry === 'string' ? entry : nonEmpty(obj?.name) ?? explicit ?? nonEmpty(obj?.title);
        const name = label ?? email;
        if (!name) continue;
        const lookupValue = canonicalAttendance && explicit ? explicit
          : label && email && !label.includes('<') && !label.includes('@') ? `${label} <${email}>` : name;
        const extras: string[] = [];
        if (label && typeof obj?.role === 'string') extras.push(obj.role);
        if (label && typeof obj?.title === 'string' && obj.title !== name) extras.push(obj.title);
        const contextExtra = extras.length ? ` (${extras.join(', ')})` : '';
        const parsedAttendance = canonicalAttendance ? parseAttendanceEntry(lookupValue) : null;
        if (parsedAttendance && !explicit && (parsedAttendance.negative || parsedAttendance.generic)) continue;
        const trimmedLookup = lookupValue.trim();
        const linkTarget = unwrapWikilink(lookupValue);
        const qualified = mapping.direction === 'outgoing' && trimmedLookup.startsWith('[[') && trimmedLookup.endsWith(']]')
          ? parseQualifiedFrontmatterTarget(linkTarget) : null;
        const allowBasename = globalBasename && !parsedAttendance?.sourcePrefix;
        yield { mapping, field, name, lookupValue, contextExtra, hasExplicitSlugField: !!explicit,
          canonicalAttendance, parsedAttendance, linkTarget, qualified, allowBasename };
      }
    }
  }
}

export function* hintedSlugCandidates(name: string, hints: string[], normalizeBasename: (s: string) => string) {
  const forms = new Set([normalizeBasename(name), slugifySegment(name)]);
  for (const hint of hints) if (hint) for (const form of forms) yield `${hint}/${form}`;
}

export async function preloadFrontmatterTargets(batch: ResolverBatchHooks, targets: ReturnType<typeof frontmatterTargets>,
  normalizeBasename: (s: string) => string) {
  const entries = [...targets];
  const bySource = new Map<string, Set<string>>();
  for (const { qualified, linkTarget, mapping, canonicalAttendance } of entries) {
    if (canonicalAttendance) continue;
    const sourceId = qualified?.sourceId ?? batch.sourceId;
    const slugs = bySource.get(sourceId) ?? new Set<string>();
    bySource.set(sourceId, slugs);
    const name = qualified?.slug ?? linkTarget.trim();
    for (const slug of exactSlugCandidates(name)) slugs.add(slug);
    if (qualified) continue;
    const hints = Array.isArray(mapping.dirHint) ? mapping.dirHint : [mapping.dirHint];
    for (const slug of hintedSlugCandidates(name, hints, normalizeBasename)) slugs.add(slug);
  }
  for (const [sourceId, slugs] of bySource) await batch.preloadSlugs(slugs, sourceId);
  return entries;
}
