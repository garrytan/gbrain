import { createReadStream, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import { readSyncImportProvenance, recordSyncImportProvenance } from './sync-holds.ts';
import { digest, stableJson } from './digest.ts';
import { VERSION } from '../../version.ts';
import { classifyNativeRawImport, recordNativeRawImport } from './native-raw-baseline.ts';
import type { NativeRawProof } from './native-raw-baseline.ts';
import { SourceRawContentHasher, type SourceRawContentProof, type SourceRawContentScheme } from './source-raw-content.ts';
import { assertInlineBody } from '../page-body/page-shape.ts';

const BASELINE_OP = 'incremental-embedding-baseline';
export interface SourceRawBaselinePage {
  page_id: number; slug: string; origin: string | null;
  raw_sha256?: string; upstream_revision?: string;
  canonical_sha256?: string; canonical_body?: string; canonical_timeline?: string; canonical_content_hash?: string | null;
  canonical_body_sha256?: string; canonical_frontmatter?: Record<string, unknown> | null;
  native_resource?: string | null; native_origin?: string | null;
}
export interface SourceRawBaselineSource {
  source_id: string; root: string | null; pages: SourceRawBaselinePage[];
  /** Explicit exhaustive stopped filesystem capture proof; absent is unknown, never complete. */
  files_complete?: boolean;
  files: Array<{ origin: string; raw_sha256: string; page_id: number | null; content_scheme?: SourceRawContentScheme; content_sha256?: string }>;
}
/** Captured before migration; the installer binds the real post-migration incarnation. */
export interface SourceRawBaseline {
  version: 1; capture_id: string; captured_at: string; sources: SourceRawBaselineSource[];
}
interface BoundBaseline { source_id: string; incarnation: string; root: string | null; capture_id: string; captured_at: string; source_digest: string; pages: number; files: number; files_complete?: boolean; digest_scheme?: 'ndjson-v2' }
export type RawImportDecision =
  | { status: 'allowed'; reason: 'unenrolled' | 'new_file' | 'raw_delta' | 'upstream_delta'; prior: string | null }
  | { status: 'held'; reason: 'same_raw_bytes' | 'same_source_revision' | 'same_canonical_content' | 'missing_source_content_proof' | 'unknown_legacy_origin' | 'origin_mismatch' | 'baseline_file_without_page' | 'missing_source_baseline' | 'incomplete_source_census'; prior: string | null };
export interface RawImportInput { sourceId: string; incarnation: string; page: Page | null; origin: string | null; rawSha256: string | null; upstreamRevision?: string; nativeRawProof?: NativeRawProof; contentProof?: SourceRawContentProof | null }
export interface HeldSourceRawPostimage {
  sourceId: string; incarnation: string; pageId: number; slug: string; origin: string;
  rawSha256: string; revision: string; requestId: string; requestDigest: string;
  contentProof?: SourceRawContentProof | null;
}
export interface SourceRawLineageAdoption {
  sourceId: string; incarnation: string; pageId: number; slug: string; origin: string;
  rawSha256: string; canonicalSha256: string; captureId: string;
  proofKind: 'exact_canonical_bytes' | 'verified_old_producer_record'; proofDigest: string;
}
/** Hash only the actual captured old columns, never a re-rendered or re-parsed page. */
export function sourceRawCanonicalDigest(compiled_truth: string, timeline: string): string {
  return digest({ compiled_truth, timeline });
}

function usableFileOrigin(value: unknown): value is string {
  return typeof value === 'string' && !!value && !value.includes('\\') && !value.includes('\0') && !isAbsolute(value) &&
    !value.split('/').some(part => !part || part === '.' || part === '..');
}
function originPath(value: string): string {
  if (!usableFileOrigin(value)) throw new Error('Raw baseline origin must be an exact relative POSIX file path.');
  return value;
}
function assertHash(value: string): void {
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error('Raw provenance requires a lowercase SHA-256 of original bytes.');
}
function assertContentProof(proof: SourceRawContentProof): void {
  if (proof.scheme !== 'markdown-frontmatter-body-v48' && proof.scheme !== 'opaque-file-body-v1') throw new Error('Unsupported original source content scheme.');
  assertHash(proof.sha256);
}

/** The small array capture adapter verifies an explicitly requested complete census
 * against actual stopped directory entries. Counts/digests or a supplied file list
 * alone never prove absence. The production bounded streaming capturer owns this walk. */
function completeSnapshotCensus(snapshotRoot: string | null, files: SourceRawBaselineSource['files']): boolean {
  if (snapshotRoot === null) return false;
  const expected = new Set(files.map(file => file.origin));
  let seen = 0;
  const walk = (directory: string, prefix: string): boolean => {
    const before = lstatSync(directory);
    if (before.isSymbolicLink() || !before.isDirectory()) return false;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const origin = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) return false;
      if (entry.isDirectory()) { if (!walk(join(directory, entry.name), origin)) return false; }
      else if (entry.isFile()) { if (!expected.has(origin)) return false; seen++; }
      else return false;
    }
    const after = lstatSync(directory);
    return before.ino === after.ino && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
  };
  try { return walk(snapshotRoot, '') && seen === expected.size; } catch { return false; }
}

/** Owner supplies the complete old import-state mapping, never a new-parser slug inference. */
export async function captureSourceRawBaseline(input: {
  capture_id: string; captured_at: string;
  sources: Array<{ source_id: string; root: string | null; snapshot_root: string | null; files_complete?: boolean;
    pages: SourceRawBaselinePage[]; files: Array<{ origin: string; page_id: number | null; content_scheme?: SourceRawContentScheme | null }> }>;
}): Promise<SourceRawBaseline> {
  const sources: SourceRawBaselineSource[] = [];
  for (const source of input.sources) {
    const pages = source.pages.map(page => ({ ...page }));
    for (const page of pages) {
      if (typeof page.canonical_body === 'string' && typeof page.canonical_timeline === 'string' && page.canonical_sha256 === undefined) {
        page.canonical_sha256 = sourceRawCanonicalDigest(page.canonical_body, page.canonical_timeline);
      }
    }
    const byId = new Map(pages.map(page => [page.page_id, page]));
    const files: SourceRawBaselineSource['files'] = [];
    const root = source.snapshot_root === null || source.files.length === 0 ? null : realpathSync(source.snapshot_root);
    for (const file of source.files) {
      const origin = originPath(file.origin);
      if (!root || !source.root) throw new Error('File capture requires the stopped snapshot root and registered source root.');
      let path = root;
      for (const part of origin.split('/')) {
        path = join(path, part);
        if (lstatSync(path).isSymbolicLink()) throw new Error('Raw baseline does not follow symlinks.');
      }
      const rel = relative(root, realpathSync(path));
      const before = lstatSync(path);
      if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || !before.isFile()) throw new Error('Raw baseline file escapes snapshot root.');
      const hash = createHash('sha256');
      const scheme = file.content_scheme === undefined ? (/\.md$/i.test(origin) ? 'markdown-frontmatter-body-v48' : null) : file.content_scheme;
      const bodyHash = scheme ? new SourceRawContentHasher(scheme) : null;
      for await (const chunk of createReadStream(path, { highWaterMark: 64 * 1024 })) { hash.update(chunk); bodyHash?.update(chunk); }
      const after = lstatSync(path);
      if (before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error('Stopped baseline file changed during capture.');
      const raw_sha256 = hash.digest('hex');
      const contentProof = bodyHash?.digest(raw_sha256);
      if (file.page_id !== null) {
        const page = byId.get(file.page_id);
        if (!page || page.origin !== origin) throw new Error('Stopped import mapping does not prove the file/page identity.');
        if (page.raw_sha256 && page.raw_sha256 !== raw_sha256) throw new Error('Stopped file differs from verified old raw provenance.');
        page.raw_sha256 = raw_sha256;
      }
      files.push({ origin, page_id: file.page_id, raw_sha256,
        ...(contentProof ? { content_scheme: contentProof.scheme, content_sha256: contentProof.sha256 } : {}) });
    }
    sources.push({ source_id: source.source_id, root: source.root, pages, files,
      files_complete: source.files_complete === true && source.root !== null && completeSnapshotCensus(source.snapshot_root, files) });
  }
  return { version: 1, capture_id: input.capture_id, captured_at: input.captured_at, sources };
}

/** Immutable installation: neither retries nor sync checkpoints can rewrite this baseline. */
export async function installSourceRawBaseline(engine: BrainEngine, baseline: SourceRawBaseline): Promise<void> {
  if (baseline.version !== 1 || !baseline.capture_id || !Number.isFinite(Date.parse(baseline.captured_at))) throw new Error('Invalid stopped raw baseline header.');
  await engine.transaction(async tx => {
    const sources = await tx.executeRaw<{ id: string; incarnation: string; local_path: string | null }>('SELECT id,incarnation,local_path FROM sources ORDER BY id');
    if (sources.length !== baseline.sources.length || new Set(baseline.sources.map(source => source.source_id)).size !== sources.length) throw new Error('Raw baseline must cover the exact registered source census.');
    for (const source of baseline.sources) {
      const bound = sources.find(row => row.id === source.source_id);
      if (!bound || (bound.local_path ?? null) !== source.root) throw new Error('Raw baseline source/root binding does not match the database.');
      if (source.files_complete !== undefined && typeof source.files_complete !== 'boolean') throw new Error('Invalid filesystem census completeness proof.');
      if (source.files_complete === true && source.root === null) throw new Error('Complete filesystem census requires a bound filesystem root.');
      const value: BoundBaseline = { source_id: source.source_id, root: source.root, incarnation: bound.incarnation, capture_id: baseline.capture_id,
        captured_at: baseline.captured_at, source_digest: digest(source), pages: source.pages.length, files: source.files.length,
        files_complete: source.files_complete === true };
      const fingerprint = `${source.source_id}:${bound.incarnation}`;
      const [old] = await tx.executeRaw<{ record: BoundBaseline }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2 FOR UPDATE', [BASELINE_OP, fingerprint]);
      if (old) { if (digest(old.record) !== digest(value)) throw new Error('Stopped raw baseline is immutable; recapture cannot replace it.'); continue; }
      const pages = await tx.executeRaw<{ id: number; slug: string; source_path: string | null }>('SELECT id,slug,source_path FROM pages WHERE source_id=$1 ORDER BY id', [source.source_id]);
      if (pages.length !== source.pages.length || new Set(source.pages.map(page => page.page_id)).size !== pages.length) throw new Error('Raw baseline must cover the exact old source page census.');
      const byId = new Map(pages.map(page => [Number(page.id), page]));
      const baselineById = new Map(source.pages.map(page => [page.page_id, page]));
      const origins = new Set<string>();
      for (const page of source.pages) {
        const stored = byId.get(page.page_id);
        if (!Number.isSafeInteger(page.page_id) || page.page_id <= 0 || !stored || stored.slug !== page.slug || stored.source_path !== page.origin) throw new Error('Raw baseline page identity/origin differs from the database.');
        if (page.origin !== null && typeof page.origin !== 'string') throw new Error('Frozen old source pointer must remain an exact string or null.');
        if (page.raw_sha256 !== undefined) assertHash(page.raw_sha256);
        if (page.upstream_revision !== undefined && !page.upstream_revision) throw new Error('Empty upstream baseline revision.');
        if (page.native_resource !== undefined && page.native_resource !== null && (typeof page.native_resource !== 'string' || !page.native_resource)) throw new Error('Invalid frozen native resource identity.');
        if (page.native_origin !== undefined && page.native_origin !== null && typeof page.native_origin !== 'string') throw new Error('Invalid frozen native origin.');
        if (page.canonical_sha256 !== undefined) {
          assertHash(page.canonical_sha256);
          if (typeof page.canonical_body !== 'string' || typeof page.canonical_timeline !== 'string' ||
              page.canonical_content_hash === undefined || sourceRawCanonicalDigest(page.canonical_body, page.canonical_timeline) !== page.canonical_sha256) {
            throw new Error('Stopped canonical page bytes/hash are incomplete or inconsistent.');
          }
          if (page.canonical_body_sha256 !== undefined && createHash('sha256').update(page.canonical_body, 'utf8').digest('hex') !== page.canonical_body_sha256) throw new Error('Frozen old body SHA differs from its actual bytes.');
        } else if (page.canonical_body !== undefined || page.canonical_timeline !== undefined || page.canonical_content_hash !== undefined || page.canonical_body_sha256 !== undefined) {
          throw new Error('Stopped canonical columns require their captured digest.');
        }
      }
      const [canonicalMismatch] = await tx.executeRaw(`SELECT p.id FROM pages p
        JOIN jsonb_array_elements($2::text::jsonb) old ON p.id=(old->>'page_id')::bigint
        WHERE p.source_id=$1 AND (
          (old ? 'canonical_sha256' AND (p.compiled_truth IS DISTINCT FROM old->>'canonical_body' OR p.timeline IS DISTINCT FROM old->>'canonical_timeline'
            OR p.content_hash IS DISTINCT FROM old->>'canonical_content_hash'))
          OR (old ? 'canonical_frontmatter' AND p.frontmatter IS DISTINCT FROM NULLIF(old->'canonical_frontmatter','null'::jsonb)
            AND NOT (p.frontmatter='null'::jsonb AND old->'canonical_frontmatter'='null'::jsonb))
          OR (old ? 'native_origin' AND p.source_uri IS DISTINCT FROM old->>'native_origin')) LIMIT 1`,
        [source.source_id, JSON.stringify(source.pages)]);
      if (canonicalMismatch) throw new Error('Stopped canonical columns differ from the database.');
      for (const file of source.files) {
        originPath(file.origin); assertHash(file.raw_sha256);
        if (file.content_scheme !== undefined || file.content_sha256 !== undefined) {
          if (!file.content_scheme || !file.content_sha256) throw new Error('Incomplete stopped source body proof.');
          assertContentProof({ scheme: file.content_scheme, sha256: file.content_sha256 });
          if (file.content_scheme === 'opaque-file-body-v1' && file.content_sha256 !== file.raw_sha256) throw new Error('Opaque body proof must equal the authentic whole-byte hash.');
        }
        if (origins.has(file.origin)) throw new Error('Duplicate stopped baseline file origin.');
        origins.add(file.origin);
        const page = file.page_id === null ? null : baselineById.get(file.page_id);
        if (file.page_id !== null && (!page || page.origin !== file.origin || page.raw_sha256 !== file.raw_sha256)) throw new Error('Raw baseline file/page proof is inconsistent.');
      }
      await tx.executeRaw('INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)', [BASELINE_OP, fingerprint, JSON.stringify([value])]);
      const points = source.pages.map(({ canonical_body: _body, canonical_timeline: _timeline, ...point }) => point);
      await tx.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys)
        SELECT $1,$2 || ':' || (entry->>'page_id'),jsonb_build_array(entry) FROM jsonb_array_elements($3::text::jsonb) entry`,
        [`${BASELINE_OP}-page`, fingerprint, JSON.stringify(points)]);
      await tx.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys)
        SELECT $1,$2 || ':' || (entry->>'origin'),jsonb_build_array(entry) FROM jsonb_array_elements($3::text::jsonb) entry`,
        [`${BASELINE_OP}-file`, fingerprint, JSON.stringify(source.files)]);
      const knownOrigins = [...new Set(source.pages.flatMap(page => usableFileOrigin(page.origin) ? [page.origin] : []))];
      await tx.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys)
        SELECT $1,$2 || ':' || origin,jsonb_build_array(origin) FROM jsonb_array_elements_text($3::text::jsonb) origin`,
        [`${BASELINE_OP}-origin`, fingerprint, JSON.stringify(knownOrigins)]);
    }
  });
}

export interface SourceRawOriginTarget { sourceId: string; incarnation: string; origin: string; slug: string; pageId: number; revision: string; pointer: string | null }

/** Resolve only immutable stopped file mappings or authenticated adoptions,
 * never a basename/slug guess. The caller must authorize the returned target
 * before admitting a write; its normal page revision guard remains the CAS. */
export async function resolveSourceRawOriginTarget(engine: BrainEngine, sourceId: string, origin: string): Promise<SourceRawOriginTarget | null> {
  if (!usableFileOrigin(origin)) return null;
  const [source] = await engine.executeRaw<{ incarnation: string; local_path: string | null }>('SELECT incarnation,local_path FROM sources WHERE id=$1', [sourceId]);
  if (!source) return null;
  const prefix = `${sourceId}:${source.incarnation}`;
  const [file] = await engine.executeRaw<{ record: SourceRawBaselineSource['files'][number] }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [`${BASELINE_OP}-file`, `${prefix}:${origin}`]);
  if (!file) return null;
  const [originIndex] = file.record.page_id === null ? await engine.executeRaw<{ page_id: unknown }>('SELECT completed_keys->0 AS page_id FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    ['source-raw-lineage-origin', `${prefix}:${origin}`]) : [];
  if (file.record.page_id === null && !originIndex) return null;
  const pageId = file.record.page_id ?? originIndex?.page_id;
  if (typeof pageId !== 'number' || !Number.isSafeInteger(pageId) || pageId <= 0) throw new Error('source_raw_origin_conflict');
  const [adoption] = file.record.page_id === null ? await engine.executeRaw<{ record: SourceRawLineageAdoption }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    ['source-raw-lineage-adoption', `${prefix}:${pageId}`]) : [];
  if (file.record.page_id === null && !adoption) throw new Error('source_raw_origin_conflict');
  const [header] = await engine.executeRaw<{ record: BoundBaseline }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [BASELINE_OP, prefix]);
  const [old] = await engine.executeRaw<{ record: SourceRawBaselinePage }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [`${BASELINE_OP}-page`, `${prefix}:${pageId}`]);
  const binding = adoption?.record;
  if (!header || header.record.source_id !== sourceId || header.record.incarnation !== source.incarnation || header.record.root !== source.local_path ||
      file.record.origin !== origin || !old || old.record.page_id !== pageId ||
      (binding ? binding.sourceId !== sourceId || binding.incarnation !== source.incarnation || binding.origin !== origin ||
        binding.captureId !== header.record.capture_id || binding.slug !== old.record.slug || binding.rawSha256 !== file.record.raw_sha256 ||
        binding.canonicalSha256 !== old.record.canonical_sha256 || (!usableFileOrigin(old.record.origin) && header.record.files_complete !== true)
        : old.record.origin !== origin || old.record.raw_sha256 !== file.record.raw_sha256)) {
    throw new Error('source_raw_origin_conflict');
  }
  if (binding && binding.pageId !== pageId) throw new Error('source_raw_origin_conflict');
  const [page] = await engine.executeRaw<{ id: number; slug: string; source_path: string | null; knowledge_revision: string }>(
    'SELECT id,slug,source_path,knowledge_revision FROM pages WHERE source_id=$1 AND id=$2 AND deleted_at IS NULL', [sourceId, pageId]);
  if (!page || Number(page.id) !== pageId || page.slug !== old.record.slug ||
      (page.source_path !== origin && (!binding || page.source_path !== old.record.origin))) throw new Error('source_raw_origin_conflict');
  return { sourceId, incarnation: source.incarnation, origin, slug: page.slug, pageId, revision: page.knowledge_revision, pointer: page.source_path };
}

export async function classifySourceRawImport(engine: BrainEngine, input: RawImportInput): Promise<RawImportDecision> {
  // Only sources captured by the stopped cutover are subject to its raw
  // identity gate. New source incarnations continue through upstream guards.
  const [source] = await engine.executeRaw<{ incarnation: string; local_path: string | null; enrolled: boolean }>(`
    SELECT s.incarnation,s.local_path,EXISTS (
      SELECT 1 FROM op_checkpoints c WHERE c.op=$2 AND c.fingerprint=s.id || ':' || s.incarnation::text
    ) AS enrolled FROM sources s WHERE s.id=$1`, [input.sourceId, BASELINE_OP]);
  if (source?.incarnation !== input.incarnation) return { status: 'held', reason: 'origin_mismatch', prior: null };
  if (!source.enrolled) return { status: 'allowed', reason: 'unenrolled', prior: null };
  if (input.nativeRawProof) {
    const native = await classifyNativeRawImport(engine, input);
    return native ?? { status: 'held', reason: 'unknown_legacy_origin', prior: null };
  }
  if (input.rawSha256 === null && !input.upstreamRevision) return { status: 'held', reason: 'unknown_legacy_origin', prior: null };
  if (input.rawSha256 !== null) assertHash(input.rawSha256);
  if (input.origin !== null && !usableFileOrigin(input.origin)) return { status: 'held', reason: 'unknown_legacy_origin', prior: null };
  const [generatedRow] = input.page ? await engine.executeRaw<{ record: HeldSourceRawPostimage }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    ['held-source-raw-postimage', `${input.sourceId}:${input.incarnation}:${input.page.id}`]) : [];
  const generated = generatedRow?.record;
  const matchingGenerated = generated?.sourceId === input.sourceId && generated.incarnation === input.incarnation && generated.pageId === input.page?.id &&
    generated.slug === input.page?.slug && generated.origin === input.origin ? generated : null;
  if (matchingGenerated && matchingGenerated.rawSha256 === input.rawSha256) return { status: 'held', reason: 'same_raw_bytes', prior: matchingGenerated.rawSha256 };
  const [stored] = await engine.executeRaw<{ record: BoundBaseline }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [BASELINE_OP, `${input.sourceId}:${input.incarnation}`]);
  const baseline = stored?.record;
  if (baseline && baseline.root !== (source?.local_path ?? null)) return { status: 'held', reason: 'origin_mismatch', prior: null };
  if (!input.page) {
    if (input.origin === null || input.rawSha256 === null) return { status: 'held', reason: 'unknown_legacy_origin', prior: null };
    if (!baseline) return { status: 'held', reason: 'missing_source_baseline', prior: null };
    const [file] = await engine.executeRaw('SELECT fingerprint FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [`${BASELINE_OP}-file`, `${input.sourceId}:${input.incarnation}:${input.origin}`]);
    const [oldOrigin] = await engine.executeRaw('SELECT fingerprint FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
      [`${BASELINE_OP}-origin`, `${input.sourceId}:${input.incarnation}:${input.origin}`]);
    if (file || oldOrigin) return { status: 'held', reason: 'baseline_file_without_page', prior: null };
    if (baseline.files_complete !== true) return { status: 'held', reason: 'incomplete_source_census', prior: null };
    return { status: 'allowed', reason: 'new_file', prior: null };
  }
  const page = input.page;
  if (page.source_id !== input.sourceId || (usableFileOrigin(page.source_path) && page.source_path !== input.origin)) return { status: 'held', reason: 'origin_mismatch', prior: null };
  let adoption: SourceRawLineageAdoption | undefined;
  if (baseline && input.origin !== null) {
    const [file] = await engine.executeRaw<{ record: SourceRawBaselineSource['files'][number] }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
      [`${BASELINE_OP}-file`, `${input.sourceId}:${input.incarnation}:${input.origin}`]);
    if (file && file.record.page_id !== page.id) {
      const [row] = await engine.executeRaw<{ record: SourceRawLineageAdoption }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
        ['source-raw-lineage-adoption', `${input.sourceId}:${input.incarnation}:${page.id}`]);
      const record = row?.record;
      if (record && record.sourceId === input.sourceId && record.incarnation === input.incarnation && record.pageId === page.id &&
          record.slug === page.slug && record.origin === input.origin && record.captureId === baseline.capture_id && record.rawSha256 === file.record.raw_sha256) adoption = record;
      else return { status: 'held', reason: file.record.page_id === null ? 'baseline_file_without_page' : 'origin_mismatch', prior: file.record.raw_sha256 };
    }
  }
  if (page.source_path !== null && !usableFileOrigin(page.source_path) && !adoption) return { status: 'held', reason: 'unknown_legacy_origin', prior: null };
  const provenance = await readSyncImportProvenance(engine, input.sourceId, input.incarnation, page.id);
  const [oldRow] = await engine.executeRaw<{ record: SourceRawBaselinePage }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    [`${BASELINE_OP}-page`, `${input.sourceId}:${input.incarnation}:${page.id}`]);
  const old = oldRow?.record?.slug === page.slug ? oldRow.record : undefined;
  if (input.upstreamRevision) {
    const [observed] = await engine.executeRaw<{ record: SourceRawBaselinePage }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
      ['incremental-source-revision', `${input.sourceId}:${input.incarnation}:${page.id}`]);
    const prior = observed?.record?.slug === page.slug ? observed.record : old;
    if (!prior?.upstream_revision) return { status: 'held', reason: 'unknown_legacy_origin', prior: null };
    if (prior.origin !== input.origin) return { status: 'held', reason: 'origin_mismatch', prior: prior.upstream_revision };
    return prior.upstream_revision === input.upstreamRevision ? { status: 'held', reason: 'same_source_revision', prior: prior.upstream_revision }
      : { status: 'allowed', reason: 'upstream_delta', prior: prior.upstream_revision };
  }
  const proof = provenance?.validated === true && provenance.source_id === input.sourceId && provenance.incarnation === input.incarnation && provenance.page_id === page.id
    ? provenance : adoption ? { origin: adoption.origin, raw_sha256: adoption.rawSha256 } : old;
  if (!proof?.raw_sha256 || input.rawSha256 === null) return { status: 'held', reason: 'unknown_legacy_origin', prior: null };
  if (proof.origin !== input.origin) return { status: 'held', reason: 'origin_mismatch', prior: proof.raw_sha256 };
  // Managed facts/maintenance postimages only prove an unchanged generated input
  // above. They never replace the actual source anchor or authorize its replay.
  const priorRaw = proof.raw_sha256;
  return priorRaw === input.rawSha256 ? { status: 'held', reason: 'same_raw_bytes', prior: priorRaw }
    : { status: 'allowed', reason: 'raw_delta', prior: priorRaw };
}
/** Called after the canonical write, before any chunk replacement/seal, in the same page-guarded transaction. */
export async function admitSourceRawProjection(tx: BrainEngine, input: RawImportInput, decision: RawImportDecision, slug: string): Promise<void> {
  if (decision.status !== 'allowed') throw new Error('Held raw input cannot authorize a projection.');
  if (decision.reason === 'unenrolled') return;
  if (input.rawSha256 === null && !input.upstreamRevision && !input.nativeRawProof) throw new Error('Missing original source bytes/version proof.');
  if ((decision.reason === 'raw_delta' || decision.reason === 'upstream_delta') && await classifySourceRawContent(tx, input, decision) !== 'changed') {
    throw new Error('Missing independently proven original source body delta.');
  }
  if (decision.reason === 'new_file' && !input.nativeRawProof) {
    const fresh = await classifySourceRawImport(tx, input);
    if (fresh.status !== 'allowed' || fresh.reason !== 'new_file') throw new Error('New file requires an explicitly complete stopped filesystem census.');
  }
  const final = await tx.readPageSnapshot(slug, { sourceId: input.sourceId, includeDeleted: true });
  if (!final || final.sourceIncarnation !== input.incarnation || (input.page && final.page.id !== input.page.id) || final.page.source_path !== input.origin) throw new Error('Raw projection page identity changed.');
  if (input.nativeRawProof) { await recordNativeRawImport(tx, input, final.page); return; }
  if (input.rawSha256 !== null && input.origin !== null) await recordSyncImportProvenance(tx, { source_id: input.sourceId, incarnation: input.incarnation, page_id: final.page.id,
    origin: input.origin, raw_sha256: input.rawSha256, gbrain_version: VERSION });
  await recordSourceContentPoint(tx, input, final.page);
  if (input.upstreamRevision) await tx.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()`,
    ['incremental-source-revision', `${input.sourceId}:${input.incarnation}:${final.page.id}`, JSON.stringify([{ page_id: final.page.id, slug,
      origin: input.origin, upstream_revision: input.upstreamRevision }])]);
}

export async function rawImportInput(engine: BrainEngine, sourceId: string, page: Page | null, origin: string | null, rawSha256: string | null, nativeRawProof?: NativeRawProof, contentProof?: SourceRawContentProof | null): Promise<RawImportInput> {
  const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [sourceId]);
  if (!source) throw new Error('Raw import source is unavailable.');
  return { sourceId, incarnation: source.incarnation, page, origin, rawSha256, nativeRawProof, contentProof };
}

/** Recheck proof and identity under the publication guard; a checkpoint is not new evidence. */
export async function validateSourceRawImport(tx: BrainEngine, input: RawImportInput, decision: RawImportDecision): Promise<void> {
  // Enrollment is installed only from a stopped source census. An unenrolled
  // source continues through upstream's own publication and rename guards.
  if (decision.reason === 'unenrolled') return;
  if (input.page) {
    await tx.lockPageKeys([{ sourceId: input.sourceId, slug: input.page.slug }]);
    const current = await tx.readPageSnapshot(input.page.slug, { sourceId: input.sourceId, includeDeleted: true });
    if (!current || current.page.id !== input.page.id || current.sourceIncarnation !== input.incarnation || current.revision !== input.page.knowledge_revision) throw new Error('Raw import base changed before publication.');
  }
  const fresh = await classifySourceRawImport(tx, input);
  if (fresh.status !== decision.status || fresh.reason !== decision.reason || fresh.prior !== decision.prior) throw new Error('Raw import provenance changed before publication.');
}

/** Safe scalar capture summary; page contents, origins and private identifiers are never returned. */
export function sourceRawBaselineCensus(baseline: SourceRawBaseline) {
  const counts = { sources: baseline.sources.length, pages: 0, raw_proven_pages: 0, upstream_proven_pages: 0, unknown_pages: 0, files: 0, unmapped_files: 0, body_proven_files: 0 };
  for (const source of baseline.sources) {
    counts.pages += source.pages.length;
    counts.files += source.files.length;
    for (const page of source.pages) {
      if (page.raw_sha256) counts.raw_proven_pages++;
      if (page.upstream_revision) counts.upstream_proven_pages++;
      if (!page.raw_sha256 && !page.upstream_revision) counts.unknown_pages++;
    }
    for (const file of source.files) {
      if (file.page_id === null) counts.unmapped_files++;
      if (file.content_sha256) counts.body_proven_files++;
    }
  }
  return counts;
}


/** A binder supplies deterministic old-lineage evidence; this never rewrites an old origin or pays for a projection. */
export async function recordSourceRawLineageAdoption(tx: BrainEngine, value: SourceRawLineageAdoption): Promise<void> {
  originPath(value.origin); assertHash(value.rawSha256); assertHash(value.canonicalSha256); assertHash(value.proofDigest);
  if (value.proofKind !== 'exact_canonical_bytes' && value.proofKind !== 'verified_old_producer_record') throw new Error('Unsupported stopped filesystem lineage proof.');
  await tx.lockPageKeys([{ sourceId: value.sourceId, slug: value.slug }]);
  const snapshot = await tx.readPageSnapshot(value.slug, { sourceId: value.sourceId, includeDeleted: true });
  if (!snapshot || snapshot.sourceIncarnation !== value.incarnation || snapshot.page.id !== value.pageId) {
    throw new Error('Filesystem adoption requires the exact existing source page identity.');
  }
  // Exact old canonical bytes are compared as one string; a segmented page cannot carry that proof, so nothing is recorded.
  assertInlineBody(snapshot.page, 'stopped filesystem lineage adoption');
  const prefix = `${value.sourceId}:${value.incarnation}`;
  const [existing] = await tx.executeRaw<{ record: SourceRawLineageAdoption }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2 FOR UPDATE',
    ['source-raw-lineage-adoption', `${prefix}:${value.pageId}`]);
  if (existing) {
    if (digest(existing.record) !== digest(value)) throw new Error('Filesystem lineage adoption is immutable.');
    return;
  }
  const [header] = await tx.executeRaw<{ record: BoundBaseline }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [BASELINE_OP, prefix]);
  const [page] = await tx.executeRaw<{ record: SourceRawBaselinePage }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [`${BASELINE_OP}-page`, `${prefix}:${value.pageId}`]);
  const [file] = await tx.executeRaw<{ record: SourceRawBaselineSource['files'][number] }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [`${BASELINE_OP}-file`, `${prefix}:${value.origin}`]);
  const old = page?.record;
  if (!header || header.record.capture_id !== value.captureId || !old || old.slug !== value.slug ||
      (usableFileOrigin(old.origin) && old.origin !== value.origin) || snapshot.page.source_path !== old.origin ||
      old.canonical_sha256 !== value.canonicalSha256 || !file || (file.record.page_id !== null && file.record.page_id !== value.pageId) || file.record.raw_sha256 !== value.rawSha256 ||
      (snapshot.page.content_hash ?? null) !== old.canonical_content_hash ||
      sourceRawCanonicalDigest(snapshot.page.compiled_truth, snapshot.page.timeline) !== value.canonicalSha256) {
    throw new Error('Filesystem adoption does not bind the immutable stopped raw/canonical census.');
  }
  if (!usableFileOrigin(old.origin) && header.record.files_complete !== true) throw new Error('Unknown old origin requires an explicitly complete stopped filesystem census before adoption.');
  if (value.proofKind === 'exact_canonical_bytes' && createHash('sha256').update(snapshot.page.compiled_truth, 'utf8').digest('hex') !== value.rawSha256) {
    throw new Error('Captured file is not the exact old canonical body bytes.');
  }
  const [collision] = await tx.executeRaw('SELECT fingerprint FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', ['source-raw-lineage-origin', `${prefix}:${value.origin}`]);
  if (collision) throw new Error('Stopped file already has a different page adoption.');
  await tx.executeRaw('INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)',
    ['source-raw-lineage-adoption', `${prefix}:${value.pageId}`, JSON.stringify([value])]);
  await tx.executeRaw('INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)',
    ['source-raw-lineage-origin', `${prefix}:${value.origin}`, JSON.stringify([value.pageId])]);
}

/** Advance actual observed source bytes/version after the caller proved byte-identical stored body; never release its held job. */
export async function recordSourceRawObservation(tx: BrainEngine, input: RawImportInput, decision: RawImportDecision): Promise<void> {
  if (decision.status !== 'allowed' || (decision.reason !== 'raw_delta' && decision.reason !== 'upstream_delta') || !input.page) {
    throw new Error('Raw-only observation requires validated delta proof for an existing unchanged page.');
  }
  const snapshot = await tx.readPageSnapshot(input.page.slug, { sourceId: input.sourceId, includeDeleted: true });
  if (!snapshot || snapshot.sourceIncarnation !== input.incarnation || snapshot.page.id !== input.page.id || snapshot.revision !== input.page.knowledge_revision) {
    throw new Error('Raw-only observation page changed before publication.');
  }
  if (input.nativeRawProof) { await recordNativeRawImport(tx, input, snapshot.page); return; }
  if (input.rawSha256 !== null && input.origin !== null) await recordSyncImportProvenance(tx, {
    source_id: input.sourceId, incarnation: input.incarnation, page_id: snapshot.page.id,
    origin: input.origin, raw_sha256: input.rawSha256, gbrain_version: VERSION,
  });
  await recordSourceContentPoint(tx, input, snapshot.page);
  if (input.upstreamRevision) await tx.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()`,
    ['incremental-source-revision', `${input.sourceId}:${input.incarnation}:${snapshot.page.id}`, JSON.stringify([{
      page_id: snapshot.page.id, slug: snapshot.page.slug, origin: input.origin, upstream_revision: input.upstreamRevision,
    }])]);
}

interface SourceContentPoint {
  sourceId: string; incarnation: string; pageId: number; slug: string; origin: string;
  rawSha256: string; contentProof: SourceRawContentProof;
}
async function recordSourceContentPoint(tx: BrainEngine, input: RawImportInput, page: Page): Promise<void> {
  if (!input.contentProof || input.rawSha256 === null || input.origin === null) return;
  assertContentProof(input.contentProof);
  const point: SourceContentPoint = { sourceId: input.sourceId, incarnation: input.incarnation, pageId: page.id, slug: page.slug,
    origin: input.origin, rawSha256: input.rawSha256, contentProof: input.contentProof };
  await tx.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()`,
    ['source-raw-content-observation', `${input.sourceId}:${input.incarnation}:${page.id}`, JSON.stringify([point])]);
}

/** A whole-file change is not a body change; absence of an independent old byte-body proof is UNKNOWN. */
export async function classifySourceRawContent(engine: BrainEngine, input: RawImportInput, decision: RawImportDecision): Promise<'changed' | 'unchanged' | 'unknown'> {
  if (decision.status !== 'allowed' || (decision.reason !== 'raw_delta' && decision.reason !== 'upstream_delta')) return 'unknown';
  // The native classifier already required its provider's explicit stable-content contract.
  if (input.nativeRawProof) return 'changed';
  if (!input.page || !input.contentProof || input.origin === null || input.rawSha256 === null) return 'unknown';
  assertContentProof(input.contentProof);
  const prefix = `${input.sourceId}:${input.incarnation}`;
  const [generated] = await engine.executeRaw<{ record: HeldSourceRawPostimage }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    ['held-source-raw-postimage', `${prefix}:${input.page.id}`]);
  const [observed] = await engine.executeRaw<{ record: SourceContentPoint }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    ['source-raw-content-observation', `${prefix}:${input.page.id}`]);
  const matches = (record: HeldSourceRawPostimage | SourceContentPoint | undefined) => record?.sourceId === input.sourceId &&
    record.incarnation === input.incarnation && record.pageId === input.page!.id && record.slug === input.page!.slug &&
    record.origin === input.origin && record.rawSha256 === decision.prior;
  const generatedProof = generated?.record, observedProof = observed?.record;
  let prior = generatedProof && matches(generatedProof) ? generatedProof.contentProof : observedProof && matches(observedProof) ? observedProof.contentProof : null;
  if (!prior) {
    const [file] = await engine.executeRaw<{ record: SourceRawBaselineSource['files'][number] }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
      [`${BASELINE_OP}-file`, `${prefix}:${input.origin}`]);
    if (file?.record.raw_sha256 === decision.prior && file.record.content_scheme && file.record.content_sha256) {
      prior = { scheme: file.record.content_scheme, sha256: file.record.content_sha256 };
    }
  }
  if (!prior || prior.scheme !== input.contentProof.scheme) return 'unknown';
  assertContentProof(prior);
  return prior.sha256 === input.contentProof.sha256 ? 'unchanged' : 'changed';
}

export interface SourceRawBaselineStreamHeader {
  version: 2; capture_id: string; captured_at: string;
  sources: Array<{ source_id: string; root: string | null; pages: number; files: number; source_digest: string; files_complete?: boolean }>;
}
export interface SourceRawBaselineStreamRows {
  pages(sourceId: string): AsyncIterable<SourceRawBaselinePage>;
  files(sourceId: string): AsyncIterable<SourceRawBaselineSource['files'][number]>;
}
/** Bounded root-only stopped capture installation; no corpus JSON parse and no canonical write. */
export async function installSourceRawBaselineStream(engine: BrainEngine, header: SourceRawBaselineStreamHeader, rows: SourceRawBaselineStreamRows): Promise<void> {
  if (header.version !== 2 || !header.capture_id || !Number.isFinite(Date.parse(header.captured_at))) throw new Error('Invalid streamed stopped raw baseline header.');
  await engine.transaction(async tx => {
    const sources = await tx.executeRaw<{ id: string; incarnation: string; local_path: string | null }>('SELECT id,incarnation,local_path FROM sources ORDER BY id');
    if (sources.length !== header.sources.length || new Set(header.sources.map(source => source.source_id)).size !== sources.length) throw new Error('Streamed baseline must cover the exact registered source census.');
    for (const source of header.sources) {
      const bound = sources.find(row => row.id === source.source_id);
      if (!bound || (bound.local_path ?? null) !== source.root) throw new Error('Streamed baseline source/root differs from the database.');
      if (!Number.isSafeInteger(source.pages) || source.pages < 0 || !Number.isSafeInteger(source.files) || source.files < 0) throw new Error('Invalid streamed source census.');
      if (source.files_complete !== undefined && typeof source.files_complete !== 'boolean') throw new Error('Invalid streamed filesystem census completeness proof.');
      if (source.files_complete === true && source.root === null) throw new Error('Complete filesystem census requires a bound filesystem root.');
      assertHash(source.source_digest);
      const value: BoundBaseline = { source_id: source.source_id, incarnation: bound.incarnation, root: source.root,
        capture_id: header.capture_id, captured_at: header.captured_at, source_digest: source.source_digest,
        pages: source.pages, files: source.files, files_complete: source.files_complete === true, digest_scheme: 'ndjson-v2' };
      const prefix = `${source.source_id}:${bound.incarnation}`;
      const [existing] = await tx.executeRaw<{ record: BoundBaseline }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2 FOR UPDATE', [BASELINE_OP, prefix]);
      if (existing) {
        if (digest(existing.record) !== digest(value)) throw new Error('Stopped raw baseline is immutable; streamed recapture cannot replace it.');
        continue;
      }
      const [census] = await tx.executeRaw<{ count: number | string }>('SELECT count(*) AS count FROM pages WHERE source_id=$1', [source.source_id]);
      if (Number(census?.count) !== source.pages) throw new Error('Streamed baseline does not cover the exact old page census.');
      const hash = createHash('sha256').update('pages\n');
      let pageCount = 0, fileCount = 0;
      for await (const page of rows.pages(source.source_id)) {
        if (!Number.isSafeInteger(page.page_id) || page.page_id <= 0 || !page.slug) throw new Error('Invalid streamed stopped page identity.');
        if (page.origin !== null && typeof page.origin !== 'string') throw new Error('Frozen old source pointer must remain an exact string or null.');
        if (page.raw_sha256 !== undefined) assertHash(page.raw_sha256);
        if (page.upstream_revision !== undefined && !page.upstream_revision) throw new Error('Empty stopped upstream version.');
        if (page.native_resource !== undefined && page.native_resource !== null && (typeof page.native_resource !== 'string' || !page.native_resource)) throw new Error('Invalid frozen native resource identity.');
        if (page.native_origin !== undefined && page.native_origin !== null && typeof page.native_origin !== 'string') throw new Error('Invalid frozen native origin.');
        const canonical = page.canonical_sha256 !== undefined;
        if (canonical) {
          assertHash(page.canonical_sha256!);
          if (typeof page.canonical_body !== 'string' || typeof page.canonical_timeline !== 'string' || page.canonical_content_hash === undefined ||
              sourceRawCanonicalDigest(page.canonical_body, page.canonical_timeline) !== page.canonical_sha256) throw new Error('Incomplete or inconsistent frozen canonical byte proof.');
          if (page.canonical_body_sha256 !== undefined && createHash('sha256').update(page.canonical_body, 'utf8').digest('hex') !== page.canonical_body_sha256) throw new Error('Frozen old body SHA differs from its actual bytes.');
        } else if (page.canonical_body !== undefined || page.canonical_timeline !== undefined || page.canonical_content_hash !== undefined || page.canonical_body_sha256 !== undefined) throw new Error('Frozen canonical columns require their exact captured digest.');
        const [match] = await tx.executeRaw(`SELECT id FROM pages WHERE source_id=$1 AND id=$2 AND slug=$3
          AND source_path IS NOT DISTINCT FROM $4::text
          AND (NOT $5::boolean OR (compiled_truth IS NOT DISTINCT FROM $6::text AND timeline IS NOT DISTINCT FROM $7::text AND content_hash IS NOT DISTINCT FROM $8::text))
          AND (NOT $9::boolean OR frontmatter IS NOT DISTINCT FROM $10::text::jsonb OR ($10::text IS NULL AND frontmatter='null'::jsonb))
          AND (NOT $11::boolean OR source_uri IS NOT DISTINCT FROM $12::text)`,
          [source.source_id, page.page_id, page.slug, page.origin, canonical, page.canonical_body ?? null, page.canonical_timeline ?? null,
            page.canonical_content_hash ?? null, page.canonical_frontmatter !== undefined, page.canonical_frontmatter == null ? null : JSON.stringify(page.canonical_frontmatter),
            page.native_origin !== undefined, page.native_origin ?? null]);
        if (!match) throw new Error('Frozen streamed page identity/canonical bytes/native origin differ from the database.');
        const { canonical_body: _body, canonical_timeline: _timeline, ...point } = page;
        await tx.executeRaw('INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)',
          [`${BASELINE_OP}-page`, `${prefix}:${page.page_id}`, JSON.stringify([point])]);
        if (usableFileOrigin(page.origin)) await tx.executeRaw('INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb) ON CONFLICT DO NOTHING',
          [`${BASELINE_OP}-origin`, `${prefix}:${page.origin}`, JSON.stringify([page.origin])]);
        hash.update(stableJson(page)).update('\n'); pageCount++;
        if (pageCount > source.pages) throw new Error('Streamed page census exceeds the frozen header.');
      }
      hash.update('files\n');
      for await (const file of rows.files(source.source_id)) {
        originPath(file.origin); assertHash(file.raw_sha256);
        if (file.content_scheme !== undefined || file.content_sha256 !== undefined) {
          if (!file.content_scheme || !file.content_sha256) throw new Error('Incomplete streamed source body proof.');
          assertContentProof({ scheme: file.content_scheme, sha256: file.content_sha256 });
          if (file.content_scheme === 'opaque-file-body-v1' && file.content_sha256 !== file.raw_sha256) throw new Error('Opaque source-body SHA must equal full original SHA.');
        }
        if (file.page_id !== null) {
          const [page] = await tx.executeRaw<{ record: SourceRawBaselinePage }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
            [`${BASELINE_OP}-page`, `${prefix}:${file.page_id}`]);
          if (!page || page.record.origin !== file.origin || page.record.raw_sha256 !== file.raw_sha256) throw new Error('Streamed file/page mapping does not prove the frozen identity.');
        }
        await tx.executeRaw('INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)',
          [`${BASELINE_OP}-file`, `${prefix}:${file.origin}`, JSON.stringify([file])]);
        hash.update(stableJson(file)).update('\n'); fileCount++;
        if (fileCount > source.files) throw new Error('Streamed file census exceeds the frozen header.');
      }
      if (pageCount !== source.pages || fileCount !== source.files || hash.digest('hex') !== source.source_digest) throw new Error('Incomplete or mismatched streamed stopped capture; no baseline was installed.');
      await tx.executeRaw('INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)', [BASELINE_OP, prefix, JSON.stringify([value])]);
    }
  });
}
