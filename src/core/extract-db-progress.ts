/**
 * Cross-rerun links-walk progress for `gbrain extract all --source db` (#10477).
 * Uses only engine.getConfig/setConfig/unsetConfig so it works identically on PGLite,
 * Postgres, and Rust without any schema migration or raw SQL.
 *
 * Resumability is bound to per-bucket SHA-256 digests of exact `(source_id, slug, knowledge_revision)`
 * tuples plus a full target/config scope fingerprint and 24-hour TTL — never an `updated_at < readAt`
 * clock comparison — so concurrent writers, revision-only bumps, target-page changes, and setting
 * changes can never cause a silent skip or false fresh-stamp.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from './engine.ts';
import { LINK_EXTRACTOR_VERSION_TS, type LinkExtractionPack } from './link-extraction.ts';
import type { LinkPageMetadata } from './link-reconciliation.ts';

export const EXTRACT_DB_LINKS_PROGRESS_KEY = 'extract.all_db.links_progress';
export const CHECKPOINT_BUCKET_SIZE = 8;
export const MAX_CHECKPOINT_BUCKETS = 2_000;
export const MAX_CHECKPOINT_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_RETRY_KEYS = 2_000;

export interface ExtractDbWalkRef {
  source_id: string;
  slug: string;
}

export interface ExtractDbLinksBucket {
  first: ExtractDbWalkRef;
  last: ExtractDbWalkRef;
  count: number;
  revHash: string;
}

export interface ExtractDbLinksCheckpoint {
  scope: string;
  savedAt: string;
  buckets: ExtractDbLinksBucket[];
  retry: ExtractDbWalkRef[];
}

function sha16(payload: string): string {
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

export function hashBucketRevisions(entries: ReadonlyArray<{ source_id: string; slug: string; revision: string }>): string {
  const h = createHash('sha256');
  for (const e of entries) h.update(`${e.source_id}\0${e.slug}\0${e.revision}\n`);
  return h.digest('hex').slice(0, 16);
}

/** Deterministic target-resolution fingerprint covering every target page's identity and resolution metadata (excluding body/revision). */
export function fingerprintTargetMetadata(targetMetadata: ReadonlyMap<string, LinkPageMetadata>): string {
  const keys = [...targetMetadata.keys()].sort();
  const h = createHash('sha256');
  for (const key of keys) {
    const p = targetMetadata.get(key)!;
    h.update(JSON.stringify([p.source_id, p.slug, p.type, p.title, p.aliases ?? null, p.page_aliases ?? null, p.email ?? null, p.emails ?? null]));
    h.update('\n');
  }
  return h.digest('hex').slice(0, 16);
}

function fingerprintPacks(packs?: ReadonlyMap<string, LinkExtractionPack | null>): string {
  if (!packs || packs.size === 0) return '';
  const entries = [...packs.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return sha16(JSON.stringify(entries));
}

export function extractDbLinksScope(opts: {
  sourceIdFilter?: string;
  typeFilter?: string;
  since?: string;
  includeFrontmatter: boolean;
  globalBasename: boolean;
  crossSource: boolean;
  linkDefaultSourceId: string;
  generation: string | null;
  federatedSourceIds?: ReadonlySet<string>;
  publishedWorksSourceIds?: ReadonlySet<string>;
  wantedPages?: boolean;
  packs?: ReadonlyMap<string, LinkExtractionPack | null>;
  targetMetadata?: ReadonlyMap<string, LinkPageMetadata>;
}): string {
  return JSON.stringify([
    opts.sourceIdFilter ?? null,
    opts.typeFilter ?? null,
    opts.since ?? null,
    opts.includeFrontmatter,
    opts.globalBasename,
    opts.crossSource,
    opts.linkDefaultSourceId,
    opts.generation ?? null,
    LINK_EXTRACTOR_VERSION_TS,
    opts.federatedSourceIds ? [...opts.federatedSourceIds].sort() : [],
    opts.publishedWorksSourceIds ? [...opts.publishedWorksSourceIds].sort() : [],
    Boolean(opts.wantedPages),
    fingerprintPacks(opts.packs),
    opts.targetMetadata ? fingerprintTargetMetadata(opts.targetMetadata) : '',
  ]);
}

function isWalkRef(v: unknown): v is ExtractDbWalkRef {
  return !!v && typeof v === 'object' && typeof (v as ExtractDbWalkRef).source_id === 'string' && typeof (v as ExtractDbWalkRef).slug === 'string';
}

function isBucket(v: unknown): v is ExtractDbLinksBucket {
  if (!v || typeof v !== 'object') return false;
  const b = v as ExtractDbLinksBucket;
  return isWalkRef(b.first) && isWalkRef(b.last) && Number.isSafeInteger(b.count) && b.count > 0 && typeof b.revHash === 'string' && b.revHash.length > 0;
}

export async function loadExtractDbLinksCheckpoint(
  engine: Pick<BrainEngine, 'getConfig'>,
  scope: string,
  nowMs: number = Date.now(),
): Promise<ExtractDbLinksCheckpoint | null> {
  const raw = await engine.getConfig(EXTRACT_DB_LINKS_PROGRESS_KEY);
  if (!raw) return null;
  let parsed: Partial<ExtractDbLinksCheckpoint>;
  try {
    parsed = JSON.parse(raw) as Partial<ExtractDbLinksCheckpoint>;
  } catch {
    return null;
  }
  const savedMs = typeof parsed.savedAt === 'string' ? Date.parse(parsed.savedAt) : Number.NaN;
  if (
    parsed.scope !== scope
    || !Number.isFinite(savedMs)
    || nowMs - savedMs > MAX_CHECKPOINT_AGE_MS
    || savedMs - nowMs > 5 * 60 * 1000
    || !Array.isArray(parsed.buckets)
    || !Array.isArray(parsed.retry)
  ) return null;
  const buckets = parsed.buckets.filter(isBucket).sort((a, b) => compareWalkRef(a.first, b.first));
  for (let i = 0; i < buckets.length; i++) {
    if (compareWalkRef(buckets[i]!.first, buckets[i]!.last) > 0) return null;
    if (i > 0 && compareWalkRef(buckets[i - 1]!.last, buckets[i]!.first) >= 0) return null;
  }
  return {
    scope: parsed.scope,
    savedAt: parsed.savedAt!,
    buckets,
    retry: parsed.retry.filter(isWalkRef),
  };
}

export async function saveExtractDbLinksCheckpoint(
  engine: Pick<BrainEngine, 'setConfig'>,
  checkpoint: ExtractDbLinksCheckpoint,
): Promise<void> {
  if (checkpoint.retry.length > MAX_RETRY_KEYS || checkpoint.buckets.length > MAX_CHECKPOINT_BUCKETS) return;
  await engine.setConfig(EXTRACT_DB_LINKS_PROGRESS_KEY, JSON.stringify(checkpoint)).catch(() => undefined);
}

export async function clearExtractDbLinksCheckpoint(engine: Pick<BrainEngine, 'unsetConfig'>): Promise<void> {
  await engine.unsetConfig(EXTRACT_DB_LINKS_PROGRESS_KEY).catch(() => undefined);
}

/** Deterministic JS code-unit order shared by the walk and bucket bounds regardless of DB collation. */
export function compareWalkRef(a: ExtractDbWalkRef, b: ExtractDbWalkRef): number {
  if (a.source_id !== b.source_id) return a.source_id < b.source_id ? -1 : 1;
  if (a.slug !== b.slug) return a.slug < b.slug ? -1 : 1;
  return 0;
}

export function seedPendingRetry(
  checkpoint: ExtractDbLinksCheckpoint | null,
): Map<string, ExtractDbWalkRef> {
  const map = new Map<string, ExtractDbWalkRef>();
  for (const r of checkpoint?.retry ?? []) map.set(`${r.source_id}\0${r.slug}`, r);
  return map;
}

function insideAnyBucket(ref: ExtractDbWalkRef, buckets: readonly ExtractDbLinksBucket[]): boolean {
  for (const b of buckets) {
    if (compareWalkRef(ref, b.first) >= 0 && compareWalkRef(ref, b.last) <= 0) return true;
  }
  return false;
}

function overlapsAnyBucket(first: ExtractDbWalkRef, last: ExtractDbWalkRef, buckets: readonly ExtractDbLinksBucket[]): boolean {
  for (const b of buckets) {
    if (compareWalkRef(first, b.last) <= 0 && compareWalkRef(last, b.first) >= 0) return true;
  }
  return false;
}

/**
 * Partition newly committed pages into disjoint `<= CHECKPOINT_BUCKET_SIZE` revision-hash buckets
 * and merge with already-matched buckets. Any entry falling inside or straddling an existing matched
 * bucket interval is left unbucketed (conservative on a subsequent crash: re-extracts rather than risks overlap).
 */
export function appendCommittedBuckets(
  existing: readonly ExtractDbLinksBucket[],
  committed: ReadonlyArray<{ source_id: string; slug: string; revision: string }>,
): ExtractDbLinksBucket[] {
  const sorted = [...committed].sort(compareWalkRef);
  const next = [...existing];
  let chunk: Array<{ source_id: string; slug: string; revision: string }> = [];
  const flushChunk = () => {
    if (!chunk.length) return;
    const first = { source_id: chunk[0]!.source_id, slug: chunk[0]!.slug };
    const last = { source_id: chunk[chunk.length - 1]!.source_id, slug: chunk[chunk.length - 1]!.slug };
    if (!overlapsAnyBucket(first, last, next)) {
      next.push({ first, last, count: chunk.length, revHash: hashBucketRevisions(chunk) });
    }
    chunk = [];
  };
  for (const entry of sorted) {
    if (insideAnyBucket(entry, existing)) { flushChunk(); continue; }
    if (chunk.length > 0 && overlapsAnyBucket(chunk[0]!, entry, next)) flushChunk();
    chunk.push(entry);
    if (chunk.length >= CHECKPOINT_BUCKET_SIZE) flushChunk();
  }
  flushChunk();
  return next.sort((a, b) => compareWalkRef(a.first, b.first));
}

/**
 * Verify each checkpoint bucket against live `knowledge_revision` values. A bucket is skipped ONLY
 * when every non-retry live ref in `[bucket.first .. bucket.last]` has a live revision, the count
 * matches exactly, and the SHA-256 digest of `(source_id, slug, knowledge_revision)` matches.
 * Every proven-skipped page is added to `completed` at its exact live revision.
 */
export function filterResumedWalkRefs<T extends ExtractDbWalkRef>(
  refs: readonly T[],
  checkpoint: ExtractDbLinksCheckpoint | null,
  liveRevisionOf: (ref: T) => string | undefined,
  completed?: Set<string>,
): { pending: T[]; buckets: ExtractDbLinksBucket[] } {
  const ordered = [...refs].sort(compareWalkRef);
  if (!checkpoint || !checkpoint.buckets.length) return { pending: ordered, buckets: [] };
  const retryKeys = new Set(checkpoint.retry.map(r => `${r.source_id}\0${r.slug}`));
  const matchedKeys = new Set<string>();
  const matchedBuckets: ExtractDbLinksBucket[] = [];

  for (const bucket of checkpoint.buckets) {
    const inRange: Array<{ ref: T; revision: string }> = [];
    let missingRevision = false;
    for (const ref of ordered) {
      if (compareWalkRef(ref, bucket.first) < 0) continue;
      if (compareWalkRef(ref, bucket.last) > 0) break;
      if (retryKeys.has(`${ref.source_id}\0${ref.slug}`)) continue;
      const revision = liveRevisionOf(ref);
      if (!revision) { missingRevision = true; break; }
      inRange.push({ ref, revision });
    }
    if (
      !missingRevision
      && inRange.length === bucket.count
      && hashBucketRevisions(inRange.map(({ ref, revision }) => ({ source_id: ref.source_id, slug: ref.slug, revision }))) === bucket.revHash
    ) {
      matchedBuckets.push(bucket);
      for (const { ref, revision } of inRange) {
        const k = `${ref.source_id}\0${ref.slug}`;
        matchedKeys.add(k);
        completed?.add(`${ref.source_id}\0${ref.slug}\0${revision}`);
      }
    }
  }

  const pending = ordered.filter(ref => !matchedKeys.has(`${ref.source_id}\0${ref.slug}`));
  return { pending, buckets: matchedBuckets };
}
