import { createHash, randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { opError, OperationError } from '../ops/contract.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { ManagedConnectorSync } from '../persistence/connector-sync.ts';
import type { ProgressReporter } from '../progress.ts';
import { ConnectorRateLimitedError, ConnectorRunLimitError } from '../connectors/client.ts';
import {
  createStagedConnectorGitBatch,
  flushStagedConnectorGit,
  isLeaseLoss,
  runScoped,
  type ConnectorPublishCtx,
  type PublishSummary,
} from '../connectors/api-source.ts';
import { assertPublishedWorksSqlCapability, loadActivePublishedWorksSource, withPublishedWorksSync } from './lock.ts';
import { parsePublishedWorksSourceConfig } from './source-config.ts';
import {
  assertSafePublicUrl,
  computeWorkKey,
  extractYouTubeVideoId,
  normalizePublicDisplayUrl,
} from './url-resolve.ts';
import {
  fetchPublicUrlSnapshot,
  resolveYouTubeApiKey,
  verifyAndFetchYouTubeItem,
} from './youtube-api.ts';
import { buildEntityMatcherIndex, loadLinkableEntities, validateOwnerSlug } from './linker.ts';
import {
  createRunBudget,
  isBudgetExhausted,
  loadPublishedWorksState,
  reconcileWorkLinks,
  savePublishedWorksState,
  stageOrPublishWorkItem,
} from './sync.ts';
import { shellQuote } from '../shell-quote.ts';
import { worksImportFileChanged } from './errors.ts';
import {
  PUBLISHED_WORKS_IMPORT_OP,
  PUBLISHED_WORKS_KIND,
  PW_CHECKPOINT_BATCH_SIZE,
  isPublishedWorkRole,
  isPublishedWorkSubtype,
  type NormalizedWorkItem,
  type OnExistingPolicy,
  type PublishedWorkOrigin,
  type PublishedWorkRole,
  type PublishedWorkSubtype,
  type PublishedWorksSyncDeps,
} from './types.ts';

export type ImportArchiveFormat = 'urls' | 'jsonl' | 'csv';

export interface ParsedArchiveRow {
  row_index: number;
  url: string;
  role?: PublishedWorkRole;
  subtype?: PublishedWorkSubtype;
  title?: string;
  published_at?: string;
  description?: string;
  transcript?: string;
  guests?: string[];
  topics?: string[];
  tags?: string[];
  origin?: PublishedWorkOrigin;
}

export interface ImportRowReceipt {
  row_index: number;
  work_key: string | null;
  status: 'imported' | 'skipped' | 'held' | 'failed';
  reason?: string;
  code?: string;
  slug?: string;
}

export interface ImportCheckpointData {
  version: 1;
  checkpoint_id: string;
  source_id: string;
  source_incarnation?: string;
  file_sha256: string;
  format: ImportArchiveFormat;
  /** The role, origin and collision policy rows without their own were imported under; `--resume` runs under the same ones. */
  default_role?: PublishedWorkRole;
  default_origin?: PublishedWorkOrigin;
  on_existing?: OnExistingPolicy;
  completed_rows: Record<number, ImportRowReceipt>;
  updated_at: string;
}

export interface WorksImportOpts {
  filePath: string;
  rawBytes: Uint8Array | Buffer;
  format?: ImportArchiveFormat;
  role?: PublishedWorkRole;
  progress?: ProgressReporter;
  origin?: PublishedWorkOrigin;
  onExisting?: OnExistingPolicy;
  resumeCheckpointId?: string;
  limit?: number;
  dryRun?: boolean;
}

export interface WorksImportResult {
  checkpoint_id: string;
  source_id: string;
  format: ImportArchiveFormat;
  dry_run: boolean;
  total_rows: number;
  imported: number;
  skipped: number;
  held: number;
  failed: number;
  partial_reason: 'limit_reached' | 'budget_exhausted' | 'rate_limited' | 'pending_writes' | null;
  resume_command: string | null;
  rows: ImportRowReceipt[];
}

export function detectArchiveFormat(filePath: string, explicit?: string): ImportArchiveFormat {
  if (explicit === 'urls' || explicit === 'jsonl' || explicit === 'csv') return explicit;
  const ext = extname(filePath).toLowerCase();
  if (ext === '.jsonl' || ext === '.ndjson') return 'jsonl';
  if (ext === '.csv') return 'csv';
  return 'urls';
}

function normalizeDateField(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const t = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  if (/^\d{8}$/.test(t)) return `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`;
  const parsed = Date.parse(t);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : undefined;
}

function splitSemicolonList(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    const out = raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim());
    return out.length ? out : undefined;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const out = raw.split(';').map((s) => s.trim()).filter(Boolean);
    return out.length ? out : undefined;
  }
  return undefined;
}

/** RFC 4180 CSV parser supporting embedded newlines inside quoted fields. */
function parseCsvRecords(text: string): Array<{ rowIndex: number; fields: string[] }> {
  const records: Array<{ rowIndex: number; fields: string[] }> = [];
  let fields: string[] = [];
  let cur = '';
  let inQuotes = false;
  let lineNum = 1;
  let recordStartLine = 1;
  let hasContent = false;

  const pushRecord = () => {
    fields.push(cur);
    if (hasContent || fields.some((f) => f.trim().length > 0)) {
      records.push({ rowIndex: recordStartLine, fields });
    }
    fields = [];
    cur = '';
    hasContent = false;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (!hasContent && fields.length === 0 && cur.length === 0 && !inQuotes) {
      recordStartLine = lineNum;
    }
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cur += '"';
        hasContent = true;
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        if (ch === '\r' && text[i + 1] === '\n') {
          cur += '\n';
          lineNum++;
          i++;
        } else if (ch === '\n' || ch === '\r') {
          cur += '\n';
          lineNum++;
        } else {
          cur += ch;
        }
        hasContent = true;
      }
    } else if (ch === '"') {
      inQuotes = true;
      hasContent = true;
    } else if (ch === ',') {
      fields.push(cur);
      cur = '';
      hasContent = true;
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      pushRecord();
      lineNum++;
      recordStartLine = lineNum;
    } else {
      cur += ch;
      if (ch !== ' ' && ch !== '\t') hasContent = true;
    }
  }
  if (hasContent || fields.length > 0 || cur.length > 0) pushRecord();
  return records;
}

export function parseArchiveText(rawText: string, format: ImportArchiveFormat): ParsedArchiveRow[] {
  const lines = rawText.replace(/^\uFEFF/, '').split(/\r?\n/);
  const rows: ParsedArchiveRow[] = [];

  if (format === 'urls') {
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return;
      rows.push({ row_index: idx + 1, url: trimmed });
    });
    return rows;
  }

  if (format === 'jsonl') {
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        throw opError('invalid_params', `Invalid JSON on line ${idx + 1} of JSONL import file.`, 'Fix the malformed JSON line and retry.');
      }
      const ytId = typeof obj.id === 'string' && /^[a-zA-Z0-9_-]{11}$/.test(obj.id.trim()) ? obj.id.trim() : null;
      const url = typeof obj.url === 'string' && obj.url.trim()
        ? obj.url.trim()
        : typeof obj.webpage_url === 'string' && obj.webpage_url.trim()
          ? obj.webpage_url.trim()
          : ytId
            ? `https://www.youtube.com/watch?v=${ytId}`
            : '';
      if (!url) return;
      rows.push({
        row_index: idx + 1,
        url,
        ...(isPublishedWorkRole(obj.role) ? { role: obj.role } : {}),
        ...(isPublishedWorkSubtype(obj.subtype) ? { subtype: obj.subtype } : {}),
        ...(typeof obj.title === 'string' && obj.title.trim() ? { title: obj.title.trim() } : {}),
        ...(normalizeDateField(obj.published_at ?? obj.upload_date) ? { published_at: normalizeDateField(obj.published_at ?? obj.upload_date) } : {}),
        ...(typeof obj.description === 'string' && obj.description.trim() ? { description: obj.description.trim() } : {}),
        ...(typeof obj.transcript === 'string' && obj.transcript.trim() ? { transcript: obj.transcript.trim() } : {}),
        ...(splitSemicolonList(obj.guests) ? { guests: splitSemicolonList(obj.guests) } : {}),
        ...(splitSemicolonList(obj.topics) ? { topics: splitSemicolonList(obj.topics) } : {}),
        ...(splitSemicolonList(obj.tags) ? { tags: splitSemicolonList(obj.tags) } : {}),
        ...(obj.origin === 'first_party' || obj.origin === 'third_party' ? { origin: obj.origin } : {}),
      });
    });
    return rows;
  }

  // CSV (RFC 4180 multiline, including YouTube Takeout "Video ID" column)
  const csvRecords = parseCsvRecords(rawText.replace(/^\uFEFF/, ''));
  if (csvRecords.length === 0) return [];
  const header = csvRecords[0]!.fields.map((h) => h.trim().toLowerCase());
  const col = (...names: string[]) => {
    for (const name of names) {
      const i = header.indexOf(name);
      if (i >= 0) return i;
    }
    return -1;
  };
  const iUrl = col('url', 'webpage_url', 'link');
  const iVideoId = col('video id', 'video_id');
  const iRole = col('role');
  const iSubtype = col('subtype');
  const iTitle = col('title');
  const iDate = col('published_at', 'date', 'upload_date', 'playlist video creation timestamp');
  const iDesc = col('description');
  const iTranscript = col('transcript');
  const iGuests = col('guests');
  const iTopics = col('topics');
  const iTags = col('tags');
  const iOrigin = col('origin');

  for (let r = 1; r < csvRecords.length; r++) {
    const entry = csvRecords[r]!;
    const cells = entry.fields;
    const get = (idx: number) => (idx >= 0 ? (cells[idx] ?? '').trim() : '');
    const rawUrl = get(iUrl);
    const rawVid = get(iVideoId);
    const url = rawUrl || (/^[a-zA-Z0-9_-]{11}$/.test(rawVid) ? `https://www.youtube.com/watch?v=${rawVid}` : '');
    if (!url) continue;
    const roleVal = get(iRole);
    const subVal = get(iSubtype);
    const originVal = get(iOrigin);
    rows.push({
      row_index: entry.rowIndex,
      url,
      ...(isPublishedWorkRole(roleVal) ? { role: roleVal } : {}),
      ...(isPublishedWorkSubtype(subVal) ? { subtype: subVal } : {}),
      ...(get(iTitle) ? { title: get(iTitle) } : {}),
      ...(normalizeDateField(get(iDate)) ? { published_at: normalizeDateField(get(iDate)) } : {}),
      ...(get(iDesc) ? { description: get(iDesc) } : {}),
      ...(get(iTranscript) ? { transcript: get(iTranscript) } : {}),
      ...(splitSemicolonList(get(iGuests)) ? { guests: splitSemicolonList(get(iGuests)) } : {}),
      ...(splitSemicolonList(get(iTopics)) ? { topics: splitSemicolonList(get(iTopics)) } : {}),
      ...(splitSemicolonList(get(iTags)) ? { tags: splitSemicolonList(get(iTags)) } : {}),
      ...(originVal === 'first_party' || originVal === 'third_party' ? { origin: originVal } : {}),
    });
  }
  return rows;
}

/**
 * Errors that end the whole import rather than fail one row: a lost lease or a source that changed mid-run (nothing
 * more is written under it), a credential or budget stop, or a provider quota refusal.
 */
function isFatalImportError(err: unknown): boolean {
  if (isLeaseLoss(err) || runScoped(err)) return true;
  return err instanceof OperationError && (err.code === 'connector_auth_required' || err.code === 'rate_limited');
}

/** The managed writer's backpressure: its outstanding-write cap or wait budget was reached with accepted writes still pending. */
const isWriterBackpressure = (err: unknown): boolean => (err as { name?: string } | null)?.name === 'ConnectorWaitBudgetStop';

/**
 * A fatal error the import can stop on and still keep its progress, or null when it must throw. The run's own budget,
 * one request that timed out and the caller's deadline end the run `budget_exhausted`. A provider quota refusal (this
 * connector's HTTP boundary raises `rate_limited`) ends it `rate_limited`: every remaining row would ask the same
 * throttled provider. Managed writer backpressure ends it `pending_writes`: the rows whose writes have not committed
 * stay out of the checkpoint, and `--resume` continues once they have.
 */
function importStopReason(err: unknown): 'budget_exhausted' | 'rate_limited' | 'pending_writes' | null {
  const name = (err as { name?: string } | null)?.name;
  if (isLeaseLoss(err)) return null;
  if (isWriterBackpressure(err)) return 'pending_writes';
  if (err instanceof ConnectorRunLimitError || name === 'TimeoutError' || name === 'AbortError') return 'budget_exhausted';
  if (err instanceof ConnectorRateLimitedError || (err instanceof OperationError && err.code === 'rate_limited')) return 'rate_limited';
  return null;
}

/** The options that decide what each row becomes. */
export interface ImportSemantics {
  format: ImportArchiveFormat;
  default_role: PublishedWorkRole;
  default_origin: PublishedWorkOrigin;
  on_existing: OnExistingPolicy;
}

/**
 * The semantics this run imports under. A fresh import takes them from its flags and the file name. A `--resume`
 * takes them from its checkpoint, so the rest of the file is read and attributed exactly as the rows already
 * imported were, whatever flags the resume command repeats or leaves out; a flag that names a different value than
 * the checkpoint's is refused instead of silently changing the remaining rows.
 */
export function resolveImportSemantics(
  opts: Pick<WorksImportOpts, 'filePath' | 'format' | 'role' | 'origin' | 'onExisting' | 'resumeCheckpointId'>,
  stored: ImportCheckpointData | null,
): ImportSemantics {
  const fresh: ImportSemantics = {
    format: detectArchiveFormat(opts.filePath, opts.format),
    default_role: opts.role ?? 'author',
    default_origin: opts.origin ?? 'first_party',
    on_existing: opts.onExisting ?? 'skip',
  };
  if (!stored) return fresh;
  const kept: ImportSemantics = {
    format: stored.format,
    default_role: stored.default_role ?? fresh.default_role,
    default_origin: stored.default_origin ?? fresh.default_origin,
    on_existing: stored.on_existing ?? fresh.on_existing,
  };
  const asked: Array<[string, string | undefined, string]> = [
    ['--format', opts.format, kept.format],
    ['--role', opts.role, kept.default_role],
    ['origin', opts.origin, kept.default_origin],
    ['--on-existing', opts.onExisting, kept.on_existing],
  ];
  for (const [flag, value, started] of asked) {
    if (value !== undefined && value !== started) {
      throw opError(
        'invalid_params',
        `Import checkpoint "${opts.resumeCheckpointId ?? stored.checkpoint_id}" was started with ${flag} ${started}; it cannot resume with ${flag} ${value}.`,
        `Resume without ${flag} (the checkpoint's value is reused), or start a fresh import without --resume.`,
      );
    }
  }
  return kept;
}

async function readImportCheckpoint(
  engine: Pick<BrainEngine, 'executeRaw'>,
  checkpointId: string,
): Promise<ImportCheckpointData | null> {
  const [row] = await engine.executeRaw<{ completed_keys: ImportCheckpointData[] }>(
    'SELECT completed_keys FROM op_checkpoints WHERE op = $1 AND fingerprint = $2',
    [PUBLISHED_WORKS_IMPORT_OP, checkpointId],
  );
  return row?.completed_keys?.[0] ?? null;
}

async function writeImportCheckpoint(
  engine: Pick<BrainEngine, 'executeRaw'>,
  cp: ImportCheckpointData,
): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO op_checkpoints(op, fingerprint, completed_keys) VALUES($1, $2, $3::text::jsonb)
       ON CONFLICT(op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`,
    [PUBLISHED_WORKS_IMPORT_OP, cp.checkpoint_id, JSON.stringify([cp])],
  );
}

/**
 * Whether the pages and catalog state this run's rows depend on have committed. On a managed brain the final save
 * returns with its checkpoint deferred while accepted page writes are pending, failed, or cut off by the deadline;
 * then the rows this run completed (`rows`) leave the archive checkpoint, so `--resume` retries them instead of
 * skipping pages that never landed. The same holds when the save itself stopped on writer backpressure (`saved`
 * false). Returns false in those cases.
 */
export function settleImportReceipts(
  checkpoint: ImportCheckpointData,
  rows: readonly number[],
  managed: Pick<ManagedConnectorSync, 'deferred' | 'stoppedAtDeadline' | 'failedWriteCount'> | null,
  saved = true,
): boolean {
  if (saved && (!managed || !(managed.deferred || managed.stoppedAtDeadline || managed.failedWriteCount > 0))) return true;
  for (const rowIndex of rows) delete checkpoint.completed_rows[rowIndex];
  return false;
}

/** The checkpoint `--resume` names, or `invalid_params` when this source has none by that id. */
async function readStoredImportCheckpoint(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, checkpointId: string): Promise<ImportCheckpointData> {
  const stored = await readImportCheckpoint(engine, checkpointId);
  if (!stored || stored.source_id !== sourceId) {
    throw opError('invalid_params', `Import checkpoint "${checkpointId}" was not found for source "${sourceId}".`, 'Start a fresh import without --resume.');
  }
  return stored;
}

/** The checkpoint this import writes: the stored one on `--resume` (same source incarnation, same file bytes), else a fresh one. */
async function resolveImportCheckpoint(
  engine: Pick<BrainEngine, 'executeRaw'>,
  args: { sourceId: string; incarnation: string; fileSha: string; semantics: ImportSemantics; checkpointId: string; resumeCheckpointId?: string; nowIso: string },
): Promise<ImportCheckpointData> {
  const { sourceId, resumeCheckpointId } = args;
  if (!resumeCheckpointId) {
    return {
      version: 1,
      checkpoint_id: args.checkpointId,
      source_id: sourceId,
      source_incarnation: args.incarnation,
      file_sha256: args.fileSha,
      ...args.semantics,
      completed_rows: {},
      updated_at: args.nowIso,
    };
  }
  const stored = await readStoredImportCheckpoint(engine, sourceId, resumeCheckpointId);
  if (stored.source_incarnation && stored.source_incarnation !== args.incarnation) {
    throw opError('source_changed', `Import checkpoint "${resumeCheckpointId}" belongs to a previous incarnation of source "${sourceId}".`, 'Start a fresh import without --resume.');
  }
  if (stored.file_sha256 !== args.fileSha) {
    throw worksImportFileChanged(resumeCheckpointId);
  }
  return stored;
}

function dryRunImportResult(sourceId: string, checkpointId: string, format: ImportArchiveFormat, parsedRows: readonly ParsedArchiveRow[]): WorksImportResult {
  const receipts: ImportRowReceipt[] = [];
  let held = 0;
  let failed = 0;
  for (const row of parsedRows) {
    try {
      assertSafePublicUrl(row.url);
      const displayUrl = normalizePublicDisplayUrl(row.url);
      const ytId = extractYouTubeVideoId(displayUrl);
      receipts.push({ row_index: row.row_index, work_key: computeWorkKey({ youtubeVideoId: ytId, displayUrl }), status: 'skipped', reason: 'dry_run' });
    } catch (err) {
      const code = err instanceof OperationError ? err.code : 'invalid_url';
      const isHeld = code === 'works_private_feed_rejected' || code === 'works_public_status_unverified';
      if (isHeld) held++;
      else failed++;
      receipts.push({ row_index: row.row_index, work_key: null, status: isHeld ? 'held' : 'failed', code, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return {
    checkpoint_id: checkpointId,
    source_id: sourceId,
    format,
    dry_run: true,
    total_rows: parsedRows.length,
    imported: 0,
    skipped: receipts.filter((r) => r.status === 'skipped').length,
    held,
    failed,
    partial_reason: null,
    resume_command: null,
    rows: receipts,
  };
}

/**
 * Resumable batch archive import (`gbrain works import <file>`).
 * Bound to (source_id, file_sha256); enforces positive public-listing & secret-locator guards on every row.
 */
export async function runWorksImport(
  engine: BrainEngine,
  sourceId: string,
  opts: WorksImportOpts,
  deps: PublishedWorksSyncDeps = {},
  /** Test seam: the lease wrapper, so a test can drive the import with a managed session that reports backpressure. */
  withSync: typeof withPublishedWorksSync = withPublishedWorksSync,
): Promise<WorksImportResult> {
  assertPublishedWorksSqlCapability(engine);
  const rawBytes = opts.rawBytes;
  const fileSha = createHash('sha256').update(rawBytes).digest('hex');
  const semantics = resolveImportSemantics(opts, opts.resumeCheckpointId ? await readStoredImportCheckpoint(engine, sourceId, opts.resumeCheckpointId) : null);
  const { format } = semantics;
  const parsedRows = parseArchiveText(Buffer.from(rawBytes).toString('utf8'), format);
  const checkpointId = opts.resumeCheckpointId ?? `imp-${fileSha.slice(0, 12)}-${randomUUID().slice(0, 8)}`;
  const nowFn = deps.now ?? (() => Date.now());
  const nowIso = () => new Date(nowFn()).toISOString();
  const checkpointArgs = { sourceId, fileSha, semantics, checkpointId, resumeCheckpointId: opts.resumeCheckpointId };
  const preMeta = await loadActivePublishedWorksSource(engine, sourceId);

  if (opts.dryRun) {
    await resolveImportCheckpoint(engine, { ...checkpointArgs, incarnation: preMeta.incarnation, nowIso: nowIso() });
    return dryRunImportResult(sourceId, checkpointId, format, parsedRows);
  }

  return withSync(
    engine,
    sourceId,
    parsePublishedWorksSourceConfig(preMeta.config, preMeta.local_path ?? ''),
    { sourceId, noExtract: true, noEmbed: true },
    async (managed, runOpts, assertLease) => {
      // Everything the import writes under is read inside the lease (withPublishedWorksSync refused a source that
      // changed since `preMeta`): the config, the incarnation the resume checkpoint must match, and the cursor key.
      const sourceMeta = await loadActivePublishedWorksSource(engine, sourceId);
      const cfg = parsePublishedWorksSourceConfig(sourceMeta.config, sourceMeta.local_path ?? '');
      const checkpoint = await resolveImportCheckpoint(engine, { ...checkpointArgs, incarnation: sourceMeta.incarnation, nowIso: nowIso() });
      const { state, cursorKey } = await loadPublishedWorksState(engine, sourceId, sourceMeta.incarnation, cfg, managed);
      // Persist initial checkpoint before row loop so an early interrupt leaves a resumable handle.
      if (!opts.resumeCheckpointId) {
        await assertLease?.();
        await writeImportCheckpoint(engine, checkpoint);
      }
      const owner = cfg.ownerSlug ? await validateOwnerSlug(engine, cfg.ownerSlug, cfg.linkSources) : null;
      const entityIndex = buildEntityMatcherIndex(await loadLinkableEntities(engine, cfg.linkSources, sourceId));
      const apiKey = resolveYouTubeApiKey(cfg.tokenEnv, deps.env);
      const budget = createRunBudget(deps);
      const summary: PublishSummary = { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 };
      const stagedGit = !managed && cfg.record === 'git' ? createStagedConnectorGitBatch() : undefined;
      const ctx: ConnectorPublishCtx = {
        engine, sourceId, managed, summary, label: 'Published Works', tag: PUBLISHED_WORKS_KIND,
        record: cfg.record, dir: cfg.dir, gated: true, ...(stagedGit ? { stagedGit } : {}),
      };

      const knownPublicYtIds = new Set<string>(
        Object.keys(state.works).filter((k) => k.startsWith('yt:')).map((k) => k.slice(3)),
      );
      const receipts: ImportRowReceipt[] = [];
      let imported = 0;
      let skipped = 0;
      let held = 0;
      let failed = 0;
      let processedThisRun = 0;
      let sinceSave = 0;
      let partialReason: WorksImportResult['partial_reason'] = null;
      let fatal: unknown;
      const seenKeys = new Set<string>();
      const batchEvery = deps.checkpointBatchSize ?? PW_CHECKPOINT_BATCH_SIZE;
      // Rows whose receipt is true only once this run's pages and catalog state have committed.
      const stateBoundRows: number[] = [];
      // Pages whose catalog edges are not confirmed yet: this run's imports, and works an earlier run left short of
      // `links_reconciled` (it was interrupted, the page changed under the reconcile, or its write was still pending).
      const linkPending = new Set<string>(Object.values(state.works).filter((w) => w.stage !== 'links_reconciled').map((w) => w.slug));
      let linksReconciled = 0;
      const reconcileLinks = async (): Promise<void> => {
        for (const slug of summary.pagesAffected.slice(linksReconciled)) linkPending.add(slug);
        linksReconciled = summary.pagesAffected.length;
        for (const slug of await reconcileWorkLinks(engine, sourceId, state, [...linkPending], managed)) linkPending.delete(slug);
      };

      opts.progress?.start('works.import', parsedRows.length);
      try {
      for (const row of parsedRows) {
        const prev = checkpoint.completed_rows[row.row_index];
        // On --resume, skip already imported/skipped rows (seeding seenKeys for dedup) and retry previously failed/held rows.
        if (prev && (prev.status === 'imported' || prev.status === 'skipped')) {
          if (prev.work_key) seenKeys.add(prev.work_key);
          receipts.push(prev);
          skipped++;
          opts.progress?.tick(1);
          continue;
        }
        if (opts.limit !== undefined && processedThisRun >= opts.limit) {
          partialReason = 'limit_reached';
          break;
        }
        if (runOpts.signal?.aborted || isBudgetExhausted(budget, nowFn())) {
          partialReason = 'budget_exhausted';
          break;
        }
        try {
          assertSafePublicUrl(row.url);
          const displayUrl = normalizePublicDisplayUrl(row.url);
          const ytId = extractYouTubeVideoId(displayUrl);
          const workKey = computeWorkKey({ youtubeVideoId: ytId, displayUrl });
          if (seenKeys.has(workKey) || state.suppressions[workKey]) {
            const r: ImportRowReceipt = { row_index: row.row_index, work_key: workKey, status: 'skipped', reason: state.suppressions[workKey] ? 'suppressed' : 'duplicate_in_file' };
            checkpoint.completed_rows[row.row_index] = r;
            receipts.push(r);
            skipped++;
            opts.progress?.tick(1);
            continue;
          }
          seenKeys.add(workKey);

          let fetched: NormalizedWorkItem;
          if (ytId) {
            fetched = await verifyAndFetchYouTubeItem(ytId, {
              apiKey,
              knownPublicVideoIds: knownPublicYtIds,
              confirmPublic: false,
              sourceId,
              http: deps.http,
              budget,
              signal: runOpts.signal,
            });
          } else {
            fetched = await fetchPublicUrlSnapshot(displayUrl, {
              subtype: row.subtype,
              http: deps.http,
              budget,
              signal: runOpts.signal,
            });
          }

          const merged: NormalizedWorkItem = {
            ...fetched,
            ...(row.title ? { title: row.title } : {}),
            ...(row.published_at ? { published_at: row.published_at } : {}),
            ...(row.subtype ? { subtype: row.subtype } : {}),
            ...(row.description ? { description: row.description } : {}),
            ...(row.transcript ? { transcript_text: row.transcript } : {}),
            ...(row.guests ? { guests: row.guests } : {}),
            ...(row.topics ? { topics: row.topics } : {}),
            ...(row.tags ? { tags: row.tags } : {}),
          };

          const outcome = await stageOrPublishWorkItem({
            ctx,
            state,
            item: merged,
            origin: row.origin ?? semantics.default_origin,
            ownerRole: row.role ?? semantics.default_role,
            owner,
            entityIndex,
            onExisting: semantics.on_existing,
            snapshotOnly: true,
            supplied: { ...(row.guests ? { guests: row.guests } : {}), ...(row.topics ? { topics: row.topics } : {}), ...(row.tags ? { tags: row.tags } : {}) },
            nowIso: nowIso(),
          });

          const rec = state.works[workKey];
          const r: ImportRowReceipt = outcome === 'skipped_existing'
            ? { row_index: row.row_index, work_key: workKey, status: 'skipped', reason: 'existing_page_collision' }
            : outcome === 'kept_edited'
              ? { row_index: row.row_index, work_key: workKey, status: 'skipped', reason: 'edited_page_kept', slug: rec?.slug }
            : { row_index: row.row_index, work_key: workKey, status: 'imported', slug: rec?.slug };
          checkpoint.completed_rows[row.row_index] = r;
          stateBoundRows.push(row.row_index);
          receipts.push(r);
          if (r.status === 'imported') imported++;
          else skipped++;
          if (r.status === 'imported' && rec && rec.stage !== 'links_reconciled') linkPending.add(rec.slug);
          processedThisRun++;
          budget.itemsProcessed++;
          if (!stagedGit && !managed && ++sinceSave >= batchEvery) {
            sinceSave = 0;
            // Links first, so a completed row's edges land with it; one whose edges were not confirmed keeps its record `imported` for the next run.
            await reconcileLinks();
            await savePublishedWorksState(engine, sourceId, sourceMeta.incarnation, cursorKey, state, managed, { final: false, assertLease });
            checkpoint.updated_at = nowIso();
            await writeImportCheckpoint(engine, checkpoint);
          }
        } catch (err) {
          rethrowCapabilityRefusal(err);
          const stop = importStopReason(err);
          if (stop) {
            partialReason = stop;
            break;
          }
          if (isFatalImportError(err)) {
            fatal = err;
            break;
          }
          const code = err instanceof OperationError ? err.code : 'import_row_failed';
          const isHeld = code === 'works_public_status_unverified' || code === 'works_private_feed_rejected';
          const r: ImportRowReceipt = {
            row_index: row.row_index,
            work_key: null,
            status: isHeld ? 'held' : 'failed',
            code,
            reason: err instanceof Error ? err.message : String(err),
          };
          checkpoint.completed_rows[row.row_index] = r;
          receipts.push(r);
          if (isHeld) held++;
          else failed++;
          processedThisRun++;
          budget.itemsProcessed++;
        }
        opts.progress?.tick(1);
      }
      } finally {
        opts.progress?.finish(`${imported} imported, ${skipped} skipped, ${held} held, ${failed} failed`);
      }

      // Pages, links and catalog state land first; the archive checkpoint advances only over what they hold.
      const land = async (): Promise<void> => {
        if (stagedGit) {
          await flushStagedConnectorGit(ctx, `published-works(${sourceId}): import ${stagedGit.writes.length} work(s)`, { assertLease });
        }
        let saved = true;
        try {
          await reconcileLinks();
          await savePublishedWorksState(engine, sourceId, sourceMeta.incarnation, cursorKey, state, managed, { final: fatal === undefined, summary, assertLease });
        } catch (err) {
          // Backpressure inside the save: nothing this run wrote is known to be committed, and the run still reports where to resume.
          if (!isWriterBackpressure(err)) throw err;
          saved = false;
        }
        if (!settleImportReceipts(checkpoint, stateBoundRows, managed, saved)) partialReason ??= 'pending_writes';
        await assertLease?.();
        checkpoint.updated_at = nowIso();
        await writeImportCheckpoint(engine, checkpoint);
      };
      if (fatal !== undefined) {
        // A credential refusal still throws, after an unmanaged run lands the rows it finished.
        if (!managed && !isLeaseLoss(fatal)) {
          try { await land(); } catch { /* the original error is what the caller sees */ }
        }
        throw fatal;
      }
      await land();

      const needsResume = partialReason !== null || held > 0 || failed > 0;
      return {
        checkpoint_id: checkpointId,
        source_id: sourceId,
        format,
        dry_run: false,
        total_rows: parsedRows.length,
        imported,
        skipped,
        held,
        failed,
        partial_reason: partialReason,
        resume_command: needsResume ? ['gbrain', 'works', 'import', opts.filePath, '--source', sourceId, '--resume', checkpointId].map(shellQuote).join(' ') : null,
        rows: receipts,
      };
    },
    undefined,
    preMeta,
  );
}
