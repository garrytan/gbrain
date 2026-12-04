import type { BrainEngine } from '../engine.ts';
import { digest } from './digest.ts';
import { syncLockId, withRefreshingLock } from '../db-lock.ts';
import { currentSubmissionAuthority } from '../minions/submission-authority.ts';
import { recordSourceRawLineageAdoption, sourceRawCanonicalDigest, type SourceRawLineageAdoption } from './source-raw-provenance.ts';
import { assertLineageHash, exactLineageOrigin, hashPrivateCaptureFile, lineageHash, LineageCaptureError, privateCaptureRows, readFilesystemLineageManifest,
  type CapturedLineageFile, type CapturedLineagePage, type FilesystemLineageManifest } from './filesystem-lineage-capture.ts';

export const FILESYSTEM_LINEAGE_OP = 'filesystem-lineage-binding';
export interface FilesystemLineageProgress {
  version: 1; source_id: string; incarnation: string; capture_id: string; manifest_sha256: string;
  phase: 'files' | 'pages' | 'binding' | 'complete'; indexed_files: number; indexed_pages: number; files_complete: boolean; file_metadata_mismatches: number;
  scanned: number; bound: number; already_proven: number; newly_adopted: number; held: number; unverifiable: number; ambiguous: number; after_page_id: number;
  total: number; started_at: string; completed_at?: string; blocked?: string;
}
interface FileIndex extends CapturedLineageFile { metadata_valid: boolean }
interface PageIndex { source_id: string; page_id: number; slug: string; origin: string | null; body_sha256: string; canonical_sha256: string; content_hash: string | null; empty: boolean; valid: boolean }
interface HashBucket<T> { count: number; first: T }
interface SourcePin { id: string; incarnation: string; local_path: string | null; archived: boolean }
interface StoppedPage { page_id: number; slug: string; origin: string | null; raw_sha256?: string; canonical_sha256?: string; canonical_content_hash?: string | null }
async function readPoint<T>(engine: BrainEngine, op: string, fingerprint: string): Promise<T | undefined> {
  const [row] = await engine.executeRaw<{ record: T }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [op, fingerprint]);
  return row?.record;
}
async function insertPoint(engine: BrainEngine, op: string, fingerprint: string, value: unknown): Promise<boolean> {
  return (await engine.executeRaw('INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb) ON CONFLICT(op,fingerprint) DO NOTHING RETURNING op', [op, fingerprint, JSON.stringify([value])])).length === 1;
}
async function saveProgress(engine: BrainEngine, key: string, value: FilesystemLineageProgress): Promise<void> {
  await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()`, [FILESYSTEM_LINEAGE_OP, key, JSON.stringify([value])]);
}
async function addBucket<T>(tx: BrainEngine, op: string, key: string, item: T): Promise<void> {
  const previous = await readPoint<HashBucket<T>>(tx, op, key);
  await tx.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()`, [op, key, JSON.stringify([{ count: (previous?.count ?? 0) + 1, first: previous?.first ?? item }])]);
}
/** Index actual hashes once; the original canonical payload never enters checkpoint storage. */
async function indexCapture(engine: BrainEngine, root: string, manifest: FilesystemLineageManifest, key: string, progress: FilesystemLineageProgress, limit: number, signal: AbortSignal): Promise<FilesystemLineageProgress['phase']> {
  const phase = progress.phase;
  if (phase === 'binding' || phase === 'complete') return phase;
  const member = phase === 'files' ? manifest.files : manifest.pages;
  const cursor = phase === 'files' ? progress.indexed_files : progress.indexed_pages;
  let line = 0, processed = 0;
  for await (const value of privateCaptureRows<CapturedLineageFile | CapturedLineagePage>(root, member, signal)) {
    if (++line <= cursor) continue;
    if (processed >= limit) return phase;
    signal.throwIfAborted();
    if (phase === 'files') {
      const file = value as CapturedLineageFile;
      exactLineageOrigin(file.origin); exactLineageOrigin(file.captured_path); assertLineageHash(file.raw_sha256);
      const stoppedFile = await readPoint<{ origin: string; raw_sha256: string }>(engine, 'incremental-embedding-baseline-file', `${progress.source_id}:${progress.incarnation}:${file.origin}`);
      const metadata_valid = !!stoppedFile && stoppedFile.origin === file.origin && stoppedFile.raw_sha256 === file.raw_sha256;
      const indexed: FileIndex = { origin: file.origin, captured_path: file.captured_path, raw_sha256: file.raw_sha256, metadata_valid };
      await engine.transaction(async tx => {
        if (!await insertPoint(tx, `${FILESYSTEM_LINEAGE_OP}-file`, `${key}:${digest(file.origin)}`, indexed)) throw new LineageCaptureError('capture_duplicate_origin');
        // Every authenticated declared identity counts, even if its payload is missing/corrupt/symlinked.
        // Payload reads happen only after source-local identity uniqueness has been established.
        await addBucket(tx, `${FILESYSTEM_LINEAGE_OP}-raw-hash`, `${key}:${file.raw_sha256}`, indexed);
        progress.indexed_files++; if (!metadata_valid) progress.file_metadata_mismatches++;
        await saveProgress(tx, key, progress);
      });
    } else {
      const page = value as CapturedLineagePage;
      if (!Number.isSafeInteger(page.page_id) || page.page_id <= 0 || typeof page.slug !== 'string' || !page.slug || typeof page.compiled_truth !== 'string' || typeof page.timeline !== 'string' || page.content_hash !== null && typeof page.content_hash !== 'string') throw new LineageCaptureError('capture_page_invalid');
      if (page.source_path !== null && typeof page.source_path !== 'string') throw new LineageCaptureError('capture_page_invalid');
      const stopped = await readPoint<StoppedPage>(engine, 'incremental-embedding-baseline-page', `${progress.source_id}:${progress.incarnation}:${page.page_id}`);
      const canonical = sourceRawCanonicalDigest(page.compiled_truth, page.timeline);
      const indexed: PageIndex = { source_id: page.source_id, page_id: page.page_id, slug: page.slug, origin: page.source_path,
        body_sha256: lineageHash(page.compiled_truth), canonical_sha256: canonical, content_hash: page.content_hash,
        empty: page.compiled_truth.length === 0, valid: page.source_id === progress.source_id && !!stopped && stopped.slug === page.slug && stopped.origin === page.source_path && stopped.canonical_sha256 === canonical && stopped.canonical_content_hash === page.content_hash };
      await engine.transaction(async tx => {
        if (!await insertPoint(tx, `${FILESYSTEM_LINEAGE_OP}-page`, `${key}:${page.page_id}`, indexed)) throw new LineageCaptureError('capture_duplicate_page');
        // All identities count, including invalid ones: a foreign/mismatched row cannot make a match unique.
        await addBucket(tx, `${FILESYSTEM_LINEAGE_OP}-body-hash`, `${key}:${indexed.body_sha256}`, indexed.page_id);
        progress.indexed_pages++; await saveProgress(tx, key, progress);
      });
    }
    processed++;
  }
  if (phase === 'pages' && progress.indexed_pages !== progress.total) throw new LineageCaptureError('capture_page_census_mismatch');
  progress.phase = phase === 'files' ? 'pages' : 'binding';
  await saveProgress(engine, key, progress);
  return progress.phase;
}
/** Only root/operator-approved private captures; no providers, parser, projection or embedding path. */
export async function bindFilesystemLineage(engine: BrainEngine, input: {
  sourceId: string; incarnation: string; captureRoot: string; manifestSha256: string; maxRows?: number; signal?: AbortSignal;
}): Promise<FilesystemLineageProgress> {
  const authority = currentSubmissionAuthority();
  if (authority && authority.kind !== 'application') throw new LineageCaptureError('lineage_requires_local_operator');
  const limit = input.maxRows ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new LineageCaptureError('lineage_slice_invalid');
  const manifest = await readFilesystemLineageManifest(input.captureRoot, input.manifestSha256);
  if (manifest.source_id !== input.sourceId) throw new LineageCaptureError('capture_source_mismatch');
  return withRefreshingLock(engine, syncLockId(input.sourceId), async lockSignal => {
    const signal = input.signal ? AbortSignal.any([lockSignal, input.signal]) : lockSignal;
    const key = `${input.sourceId}:${input.incarnation}:${input.manifestSha256}`;
    let progress = await readPoint<FilesystemLineageProgress>(engine, FILESYSTEM_LINEAGE_OP, key);
    const [source] = await engine.executeRaw<SourcePin>('SELECT id,incarnation,local_path,archived FROM sources WHERE id=$1', [input.sourceId]);
    if (!source || source.archived || source.incarnation !== input.incarnation || source.local_path !== manifest.source_root) {
      if (!progress) throw new LineageCaptureError('source_incarnation_changed');
      progress.blocked = 'source_incarnation_changed'; await saveProgress(engine, key, progress); return progress;
    }
    const stopped = await readPoint<{ capture_id: string; pages: number; files: number; root: string; files_complete?: boolean }>(engine, 'incremental-embedding-baseline', `${source.id}:${source.incarnation}`);
    if (!stopped || stopped.capture_id !== manifest.capture_id || stopped.root !== manifest.source_root) throw new LineageCaptureError('capture_baseline_mismatch');
    if (!progress) {
      progress = { version: 1, source_id: source.id, incarnation: source.incarnation, capture_id: manifest.capture_id, manifest_sha256: input.manifestSha256,
        phase: 'files', indexed_files: 0, indexed_pages: 0, files_complete: stopped.files_complete === true, file_metadata_mismatches: 0,
        scanned: 0, bound: 0, already_proven: 0, newly_adopted: 0, held: 0, unverifiable: 0, ambiguous: 0, after_page_id: 0,
        total: stopped.pages, started_at: new Date().toISOString() };
      await saveProgress(engine, key, progress);
    }
    if (progress.blocked || progress.phase === 'complete') return progress;
    try {
      if (progress.phase !== 'binding') {
        const indexedPhase = await indexCapture(engine, input.captureRoot, manifest, key, progress, limit, signal);
        if (indexedPhase !== 'binding') return progress;
        if (progress.indexed_files !== stopped.files) throw new LineageCaptureError('capture_file_census_mismatch');
      }
      // Authenticate every metadata member before publishing any proof on a resumed slice.
      for (const member of [manifest.files, manifest.pages]) {
        if (await hashPrivateCaptureFile(input.captureRoot, member.path, signal) !== member.sha256) throw new LineageCaptureError('capture_changed');
      }
      const pages = await engine.executeRaw<{ record: PageIndex }>(`SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint LIKE $2
        AND (completed_keys->0->>'page_id')::bigint>$3 ORDER BY (completed_keys->0->>'page_id')::bigint LIMIT $4`, [`${FILESYSTEM_LINEAGE_OP}-page`, `${key}:%`, progress.after_page_id, limit]);
      for (const { record: page } of pages) {
        signal.throwIfAborted();
        let usableOldOrigin = false;
        if (page.origin !== null) {
          try { exactLineageOrigin(page.origin); usableOldOrigin = true; }
          catch (error) { if (!(error instanceof LineageCaptureError)) throw error; }
        }
        const old = await readPoint<StoppedPage>(engine, 'incremental-embedding-baseline-page', `${source.id}:${source.incarnation}:${page.page_id}`);
        const adopted = await readPoint<SourceRawLineageAdoption>(engine, 'source-raw-lineage-adoption', `${source.id}:${source.incarnation}:${page.page_id}`);
        const prior = old?.raw_sha256 && old.origin !== null && usableOldOrigin ? { origin: old.origin, raw_sha256: old.raw_sha256, mapped: true }
          : adopted?.sourceId === source.id && adopted.incarnation === source.incarnation && adopted.pageId === page.page_id && adopted.slug === page.slug &&
            adopted.captureId === manifest.capture_id && adopted.canonicalSha256 === page.canonical_sha256 && (!usableOldOrigin || old?.origin === adopted.origin)
            ? { origin: adopted.origin, raw_sha256: adopted.rawSha256, mapped: false } : undefined;
        if (page.valid && old && prior) {
          const existing = await readPoint<FileIndex>(engine, `${FILESYSTEM_LINEAGE_OP}-file`, `${key}:${digest(prior.origin)}`);
          const stoppedFile = await readPoint<{ origin: string; raw_sha256: string; page_id: number | null }>(engine, 'incremental-embedding-baseline-file', `${source.id}:${source.incarnation}:${prior.origin}`);
          if (existing?.metadata_valid && existing.raw_sha256 === prior.raw_sha256 && stoppedFile?.raw_sha256 === prior.raw_sha256 &&
              (stoppedFile.page_id === page.page_id || !prior.mapped && stoppedFile.page_id === null)) {
            if (await hashPrivateCaptureFile(input.captureRoot, existing.captured_path, signal) !== existing.raw_sha256) throw new LineageCaptureError('capture_changed');
            await engine.transaction(async tx => {
              await tx.lockPageKeys([{ sourceId: source.id, slug: page.slug }]);
              const [pin] = await tx.executeRaw<SourcePin>('SELECT id,incarnation,local_path,archived FROM sources WHERE id=$1 FOR SHARE', [source.id]);
              if (!pin || pin.archived || pin.incarnation !== source.incarnation || pin.local_path !== manifest.source_root) throw new LineageCaptureError('source_incarnation_changed');
              const snapshot = await tx.readPageSnapshot(page.slug, { sourceId: source.id, includeDeleted: true });
              if (!snapshot || snapshot.sourceIncarnation !== source.incarnation || snapshot.page.id !== page.page_id || snapshot.page.source_path !== old.origin) throw new LineageCaptureError('source_or_page_identity_changed');
              await insertPoint(tx, `${FILESYSTEM_LINEAGE_OP}-result`, `${key}:${page.page_id}`, { page_id: page.page_id, outcome: 'already_proven' });
              progress!.scanned++; progress!.bound++; progress!.already_proven++; progress!.after_page_id = page.page_id; await saveProgress(tx, key, progress!);
            });
            continue;
          }
        }
        const raw = await readPoint<HashBucket<FileIndex>>(engine, `${FILESYSTEM_LINEAGE_OP}-raw-hash`, `${key}:${page.body_sha256}`);
        const body = await readPoint<HashBucket<number>>(engine, `${FILESYSTEM_LINEAGE_OP}-body-hash`, `${key}:${page.body_sha256}`);
        let file: FileIndex | undefined;
        let outcome: 'ambiguous' | 'unverifiable' = 'unverifiable';
        if (page.valid && !page.empty && raw && body) {
          if (raw.count !== 1 || body.count !== 1) outcome = 'ambiguous';
          else if (raw.first.metadata_valid && (usableOldOrigin ? page.origin === raw.first.origin : stopped.files_complete === true && progress.file_metadata_mismatches === 0)) file = raw.first;
        }
        if (file) {
          try {
            if (await hashPrivateCaptureFile(input.captureRoot, file.captured_path, signal) !== file.raw_sha256) throw new LineageCaptureError('capture_changed');
            const adoption = { sourceId: source.id, incarnation: source.incarnation, pageId: page.page_id, slug: page.slug, origin: file.origin,
              rawSha256: file.raw_sha256, canonicalSha256: page.canonical_sha256, captureId: manifest.capture_id, proofKind: 'exact_canonical_bytes' as const,
              proofDigest: digest({ manifest_sha256: input.manifestSha256, page, file }) };
            await engine.transaction(async tx => {
              await recordSourceRawLineageAdoption(tx, adoption);
              const [pin] = await tx.executeRaw<SourcePin>('SELECT id,incarnation,local_path,archived FROM sources WHERE id=$1 FOR SHARE', [source.id]);
              if (!pin || pin.archived || pin.incarnation !== source.incarnation || pin.local_path !== manifest.source_root) throw new LineageCaptureError('source_incarnation_changed');
              await insertPoint(tx, `${FILESYSTEM_LINEAGE_OP}-result`, `${key}:${page.page_id}`, { page_id: page.page_id, outcome: 'bound', proof_digest: adoption.proofDigest });
              progress!.scanned++; progress!.bound++; progress!.newly_adopted++; progress!.after_page_id = page.page_id; await saveProgress(tx, key, progress!);
            });
            continue;
          } catch (error) {
            if (signal.aborted) throw error;
            if (error instanceof LineageCaptureError && error.code === 'capture_changed') throw error;
            // Source/page identity changed or a file conflicts with an existing adoption: never guess another file.
            const [live] = await engine.executeRaw<SourcePin>('SELECT id,incarnation,local_path,archived FROM sources WHERE id=$1', [source.id]);
            if (live?.incarnation !== source.incarnation || live.local_path !== source.local_path || live.archived) throw new LineageCaptureError('source_incarnation_changed');
          }
        }
        await engine.transaction(async tx => {
          await insertPoint(tx, `${FILESYSTEM_LINEAGE_OP}-result`, `${key}:${page.page_id}`, { page_id: page.page_id, outcome });
          progress!.scanned++; progress!.held++; progress![outcome]++; progress!.after_page_id = page.page_id; await saveProgress(tx, key, progress!);
        });
      }
      if (progress.scanned === progress.total) { progress.phase = 'complete'; progress.completed_at = new Date().toISOString(); }
      else if (!pages.length) throw new LineageCaptureError('capture_page_census_mismatch');
      await saveProgress(engine, key, progress);
    } catch (error) {
      if (signal.aborted) throw error;
      if (!(error instanceof LineageCaptureError)) throw error;
      progress.blocked = error.code; await saveProgress(engine, key, progress);
    }
    return progress;
  });
}
/** Safe CLI/job output: no roots, filenames, slugs, body hashes or producer payloads. */
export function filesystemLineageSummary(progress: FilesystemLineageProgress) {
  return { source_id: progress.source_id, phase: progress.phase, total: progress.total, scanned: progress.scanned, bound: progress.bound,
    already_proven: progress.already_proven, newly_adopted: progress.newly_adopted,
    held: progress.total - progress.bound, examined_held: progress.held, pending: progress.total - progress.scanned,
    unverifiable: progress.unverifiable, ambiguous: progress.ambiguous,
    indexed_files: progress.indexed_files, indexed_pages: progress.indexed_pages,
    file_census_complete: progress.files_complete && progress.file_metadata_mismatches === 0,
    file_metadata_mismatches: progress.file_metadata_mismatches,
    ...(progress.blocked ? { blocked: progress.blocked } : {}) };
}
