/**
 * sweep-shared — the per-run dependency bag and the page write/delete
 * primitives every Google sweep (contacts, calendar, Gmail) shares. Peeled
 * from google-source.ts so the sweeps can live in their own modules.
 */
import { chmodSync, closeSync, existsSync, fchmodSync, lstatSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { BrainEngine } from '../engine.ts';
import type { SyncOpts } from '../../commands/sync.ts';
import type { CredentialEntry } from '../creds/vault.ts';
import type { ManagedConnectorSync } from '../persistence/connector-sync.ts';
import { connectorRender } from '../connectors/connector-text.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { atomicWriteFileSync, mkdirPrivate } from '../atomic-write.ts';
import { replaceableFile } from '../facts/file-body-guard.ts';
import { fileWithoutPage, plainFrontmatter, planPageFileRemovals } from '../connectors/page-file-removal.ts';
import { carryStoredFences, itemAccessLabels, publishCarried, withAddedTags, withStoredFactsFence } from '../connectors/fence-carry.ts';
import { assertInlineBody } from '../page-body/page-shape.ts';
import { OperationError } from '../ops/contract.ts';
import { slugifyPath } from '../sync.ts';
import { isPrivacyPrivatePage } from '../search/private-visibility.ts';
import { withLabels, withPrivateVisibility } from './google-render.ts';
import { isWriteThroughDisabled } from '../write-through.ts';
import { isSourceDbOnlySlug } from '../persistence/source-storage.ts';
import { keepDeletedPages } from '../persistence/sync-delete-tombstones.ts';
import { intentCarriesPurgedContent } from '../persistence/purged-intent.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { parseMarkdown, type ParseOpts } from '../markdown.ts';
import type { GmailThreadData, GoogleSourceConfig, GoogleSourceState } from './types.ts';
import type { IngestTier } from './ingest-tiers.ts';
import type { LoopsExclusionPolicy } from './loops-exclusion.ts';

/** The "my addresses" identity set: account + Gmail sendAs aliases. */
import { parsePrivateSenders, type PrivateSenders } from './ingest-tiers.ts';
import { CredentialError } from '../creds/errors.ts';
import { jsonbSafeJson, truncateUtf8 } from '../text-safe.ts';
import { CONNECTOR_AUTHOR_PREFIX } from '../persistence/content-author-schema.ts';

export function googleStateFile(dir: string): string {
  return join(dir, '.google-source.json');
}

export function emptyGoogleState(): GoogleSourceState {
  return {
    gmail_history_id: null,
    gmail_backfill_floor_ms: null,
    gmail_backfill_done: false,
    gmail_newest_ms: null,
    calendar_sync_token: null,
    calendar_id: null,
    calendar_horizon_ms: null,
    contacts_sync_token: null,
    last_full_at: null,
  };
}

export function readGoogleState(dir: string): GoogleSourceState {
  const file = googleStateFile(dir);
  if (!existsSync(file)) return emptyGoogleState();
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as Partial<GoogleSourceState>;
    return { ...emptyGoogleState(), ...parsed };
  } catch (e) {
    const quarantine = `${file}.corrupt`;
    let failure: { step: 'chmod' | 'rename'; path: string; error: unknown } | null = null;
    try {
      chmodSync(file, 0o600);
    } catch (error) {
      failure = { step: 'chmod', path: file, error };
    }
    try {
      renameSync(file, quarantine);
      if (failure) failure.path = quarantine;
    } catch (error) {
      failure ??= { step: 'rename', path: file, error };
    }
    process.stderr.write(
      `[google] state file ${file} was corrupt (${e instanceof Error ? e.message : String(e)}); ` +
        `quarantined to .corrupt — cursors reset, the next sync re-anchors and resumes.\n`,
    );
    if (failure) {
      process.stderr.write(
        `[google] could not secure the quarantined state file ${failure.path}: ${failure.step} failed ` +
          `(${failure.error instanceof Error ? failure.error.message : String(failure.error)}). ` +
          `It may be readable by other local users; run chmod 600 ${failure.path} or delete it.\n`,
      );
    }
    return emptyGoogleState();
  }
}

export function writeGoogleState(dir: string, state: GoogleSourceState): void {
  mkdirPrivate(dir);
  atomicWriteFileSync(googleStateFile(dir), JSON.stringify(state, null, 2), { mode: 0o600 });
}

/** Reads a source's private-senders file; a missing or unreadable file throws private_senders_unreadable rather than run without it. */
export function loadPrivateSenders(path: string): PrivateSenders {
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch (e) {
    throw new CredentialError('private_senders_unreadable', ' (' + String((e as { code?: unknown } | null)?.code ?? 'read failed') + ')');
  }
  return parsePrivateSenders(text);
}

export function myAddressSet(entry: CredentialEntry): Set<string> {
  const out = new Set<string>();
  if (entry.meta.account) out.add(entry.meta.account.toLowerCase());
  for (const a of entry.meta.sendas_aliases ?? []) out.add(a.toLowerCase());
  return out;
}

export interface GoogleSyncSummary {
  /** 'up_to_date'/'first_sync' are computed on the SyncResult, never here. */
  status: 'synced' | 'partial';
  added: number;
  modified: number;
  deleted: number;
  chunksCreated: number;
  embedded: number;
  pagesAffected: string[];
  threadsSeen: number;
  attachmentInspection: Record<string, number>;
  /**
   * Why each in-window thread was or was not sent to the extractor, keyed by
   * the machine reason from loopExtractionEligibility. Counts only — no
   * addresses, subjects or body text — so a sweep can be audited for
   * over-filtering without leaking mail content into logs.
   */
  extractEligibility: Record<string, number>;
  /** #5012: reply-owed loops the detector withheld this sweep, by reason (counts only). */
  loopsWithheld: Record<string, number>;
  failedFiles: number;
  /** GST-3452: the sweep stopped at a provider usage or rate limit; the run still ends partial. */
  limitStopped?: boolean;
  /** GST-3452: items that failed on that limit (each also counted in failedFiles). */
  limitedItems?: number;
  /** Why the run ended partial, one line each (every run-level cause, up to ITEM_CAUSE_LIMIT item failures), so the stored job result names the cause. */
  partialCauses?: string[];
  partialItemCauses?: number;
  /** Threads per ingest tier, when the source sorts threads into tiers (ingest-tiers.ts). */
  ingestTiers?: Record<string, number>;
}

/** GST-3452: a provider usage or rate limit (gbrain.io's allowance, Google's quota); the next sync resumes. */
export const isUsageLimit = (e: unknown): boolean => e instanceof CredentialError && (e.code === 'gbrainio_limit_reached' || e.code === 'rate_limited');

const ITEM_CAUSE_LIMIT = 5;

/**
 * Ends the run partial and records why. A repeated cause is kept once. A failed thread or item (`item`) is
 * kept only while fewer than five are; a run-level cause (a failed service sweep, a guard refusal, a missing
 * scope, an abort, a usage limit) is always kept, so item failures never crowd it out. Each cause is safe to
 * store in the JSONB job result.
 */
export function markPartial(summary: GoogleSyncSummary, cause: string, item = false): void {
  summary.status = 'partial';
  const line = jsonbSafeJson(truncateUtf8(cause.split('\n')[0]!, 200));
  const causes = summary.partialCauses ??= [];
  const items = summary.partialItemCauses ?? 0;
  if (causes.includes(line) || (item && items >= ITEM_CAUSE_LIMIT)) return;
  causes.push(line);
  if (item) summary.partialItemCauses = items + 1;
}

export interface GoogleSyncDeps {
  managed: ManagedConnectorSync | null;
  engine: BrainEngine;
  sourceId: string;
  cfg: GoogleSourceConfig;
  opts: SyncOpts;
  entry: CredentialEntry;
  /** #10094: who the owner is in reply-owed loop detection only: myAddressSet(entry) plus loops.owner_addresses, read once per sync. Ingest tiers, grace holds and paid extraction (sweep and catch-up) keep myAddressSet(entry). */
  myAddresses: Set<string>;
  log: (msg: string) => void;
  /**
   * #5349: one forward-progress note per imported item. The progress-aware
   * sync deadline extends only on these (heartbeats are not progress), so a
   * long first contacts or calendar sweep that is still landing pages is not
   * killed at the hard deadline.
   */
  tick: (note: string) => void;
  /** #5445: the label exclusion resolved once for this sweep (see loops-exclusion.ts). */
  exclusion: LoopsExclusionPolicy;
  /** Threads whose newest message falls in the recent window — LLM
   *  extraction candidates, enqueued (capped) after the sweep. */
  extractCandidates: Array<{ slug: string; threadId: string; newestMs: number }>;
  /** #5868: the run's state (grace holds are recorded on it) and the threads detection ran on. */
  loopState?: GoogleSourceState;
  processedThreads: Set<string>;
  graceBackfillSeeded?: boolean;
  /** The source's private-senders list, loaded once per run before any write (ingest-tiers.ts). */
  privateSenders?: PrivateSenders | null;
  /** #9389: rewrite each fetched Gmail body through gmail-redact.ts before anything reads it (`google.gmail.redact_credentials`). */
  redactCredentials?: boolean;
  /** #9011: Gmail threads whose page publication is still pending; loops/grace holds derive only after their write commits. */
  pendingLoopDerivations?: Array<{ writeId: string; thread: GmailThreadData; slug: string; tier: IngestTier; newestMs: number; summary: GoogleSyncSummary }>;
}

export type ActivePack = ParseOpts['activePack'];

function assertContained(dir: string, path: string): void {
  if (!isWriteTargetContained(path, dir)) {
    throw new Error(`Path escapes managed dir: "${path}"`);
  }
}

/**
 * Write a page's temp file privately: a stale `.tmp` left by a crash is
 * removed first (never followed), then the temp file is created exclusively at
 * 0600 and fchmod-ed past the umask before any byte lands. Renaming it over
 * the page makes new and rewritten pages 0600.
 */
function writePrivateTemp(tmpPath: string, markdown: string): void {
  let stale: ReturnType<typeof lstatSync> | null = null;
  try { stale = lstatSync(tmpPath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (stale?.isDirectory()) {
    throw new Error(`Stale temporary path ${tmpPath} is a directory; remove it and re-run the sync.`);
  }
  if (stale) unlinkSync(tmpPath);
  const buf = Buffer.from(markdown, 'utf-8');
  const fd = openSync(tmpPath, 'wx', 0o600);
  try {
    fchmodSync(fd, 0o600);
    let off = 0;
    while (off < buf.length) {
      const n = writeSync(fd, buf, off, buf.length - off);
      if (n <= 0) throw new Error(`Short write to ${tmpPath} at offset ${off}/${buf.length}`);
      off += n;
    }
  } finally {
    closeSync(fd);
  }
}


/**
 * The page's tags the provider's render does not own. A tag stored before gbrain recorded who added it (#1621) is claimed
 * first: carried unclaimed, it would become the render's own tag and be pruned by the next one.
 */
async function tagsAddedOnBrain(deps: GoogleSyncDeps, slug: string, pageId: number, rendered: readonly string[]): Promise<string[]> {
  const rows = (await deps.engine.executeRaw<{ tag: string; tag_source: string | null }>(
    `SELECT tag, tag_source FROM tags WHERE page_id = $1 AND tag_source IS DISTINCT FROM 'frontmatter' ORDER BY tag`, [pageId]))
    .filter(row => !rendered.includes(row.tag));
  for (const row of rows) if (row.tag_source === null) await maintenanceTransaction(deps.engine, tx => tx.addTag(slug, row.tag, { sourceId: deps.sourceId }));
  return rows.map(row => row.tag);
}

export async function importRendered(
  deps: GoogleSyncDeps,
  relPath: string,
  markdown: string,
  activePack: ActivePack,
  summary: GoogleSyncSummary,
  countedSlugs: Set<string>,
  identity: Record<string, string | readonly string[]> = {},
  legacyPurgeCheckMarkdown?: string,
  out?: { pendingWriteId?: string },
): Promise<string | null> {
  markdown = connectorRender(markdown, { path: relPath, account: deps.cfg.account, ...identity });
  const slug = slugifyPath(relPath);
  const [labels] = await deps.engine.executeRaw<{ type: string; frontmatter: unknown }>(
    'SELECT type, frontmatter FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL', [deps.sourceId, slug]);
  // #8644: content the owner purged is skipped before any file is touched, as the managed connector skips it (#6831).
  const purged = async (content: string) => {
    if (!await intentCarriesPurgedContent(deps.engine, { source_id: deps.sourceId, slug, intent: { content } }, { facts: false, pages: true, activePack })) return false;
    deps.log(`[google] skipped ${slug}: its content matches a page purge tombstone; the rest of the sync continues. To let it back in: gbrain pages unpurge ${slug} --source ${deps.sourceId}`);
    return true;
  };
  if (legacyPurgeCheckMarkdown) {
    const legacy = connectorRender(legacyPurgeCheckMarkdown, { path: relPath, account: deps.cfg.account, ...identity });
    for (const candidate of new Set([legacy, withPrivateVisibility(legacy)])) if (await purged(candidate)) return null;
  }
  // The labels are gbrain's, not the provider's: with them, a purged render would no longer match.
  const access = labels ? (isPrivacyPrivatePage(labels) ? { visibility: 'private' } : {}) : await itemAccessLabels(deps.engine, deps.sourceId, slug, parseMarkdown(markdown, relPath).frontmatter);
  const labelled = withLabels(markdown, access);
  if (labelled !== markdown) {
    if (await purged(markdown)) return null;
    markdown = labelled;
  }
  if (deps.managed) {
    const result = await deps.managed.importMarkdown(relPath, markdown);
    if (result.purged) return null;
    if (result.pending && result.writeId && out) out.pendingWriteId = result.writeId;
    if (result.status === 'imported') {
      summary.pagesAffected.push(result.slug);
      summary.chunksCreated += result.chunks;
      if (!countedSlugs.has(result.slug)) {
        if (result.created) summary.added++; else summary.modified++;
        countedSlugs.add(result.slug);
      }
    }
    return result.slug;
  }
  const filePath = join(deps.cfg.dir, relPath);
  assertContained(deps.cfg.dir, filePath);
  const existing = await deps.engine.getPage(slug, { sourceId: deps.sourceId });
  if (existing) assertInlineBody(existing, 'Google connector materialization');
  if (await purged(markdown)) return null;
  const rendered = markdown;
  const carried = await carryStoredFences(deps.engine, deps.sourceId, slug, relPath, existing, markdown, 'Google connector fence carry');
  markdown = carried.markdown;
  if (markdown !== rendered && await purged(markdown)) return null;
  const databaseOnly = await isWriteThroughDisabled(deps.engine) || isSourceDbOnlySlug(deps.cfg.dir, slug, 'refuse');
  const tags = existing && !databaseOnly ? await tagsAddedOnBrain(deps, slug, Number(existing.id), parseMarkdown(markdown, relPath).tags) : [];
  const guard = databaseOnly ? null : await replaceableFile(deps.engine, deps.sourceId, slug, filePath, existing ? (bytes, state) => {
    const tagged = withAddedTags(existing, tags, bytes, relPath);
    return withStoredFactsFence(tagged, state) ?? tagged;
  } : undefined);
  if (existing) markdown = withAddedTags(existing, tags, markdown, relPath);
  const drift = () => new OperationError('file_database_drift',
    `${slug}: the checkout file has an edit not retained in the database, or changed during import. The file was not replaced. If the file is newer, run gbrain sync --source ${deps.sourceId}; if the database is newer, re-save its page with write-through on; if both changed, ask the user which version to keep before retrying.`,
    'Import the newer file with gbrain sync, or ask the user which version to keep; the item is held until then.');
  if (guard && !guard.ok) throw existing ? drift() : fileWithoutPage(slug, filePath, deps.sourceId);
  // The comparison above reads parsed values, so a comment in the file's frontmatter doesn't show there and would be lost with the file.
  if (existing && guard?.expectedFileBytes && !plainFrontmatter(guard.expectedFileBytes, slug, existing.frontmatter ?? {})) {
    throw new OperationError('file_database_drift', `${slug}: the frontmatter of the page's file has a comment or a field that gbrain can't keep, so the file was not replaced. Move that line somewhere else, then run gbrain sync --source ${deps.sourceId}.`,
      'Ask the user where the line should go; it is only in that file.');
  }
  const before = databaseOnly ? !!existing : existsSync(filePath);
  // Temp-write → import → rename: a failed import never destroys the
  // previously-good page (github-source pattern).
  const tmpPath = `${filePath}.tmp`;
  if (!databaseOnly) {
    mkdirPrivate(dirname(filePath), deps.cfg.dir);
    writePrivateTemp(tmpPath, markdown);
  }
  try {
    const { importFile, importFromContent } = await import('../import-file.ts');
    const opts = {
      noEmbed: true, // embeds handled by the size gate below, like sync
      sourceId: deps.sourceId,
      ...(activePack ? { activePack } : {}),
      content_author: `${CONNECTOR_AUTHOR_PREFIX}google`,
    };
    const result = await publishCarried(deps.engine, deps.sourceId, slug, carried.rows, (engine) => databaseOnly
      ? importFromContent(engine, slug, markdown, { ...opts, sourcePath: relPath, preserveGateMarkers: true, holdNoncanonicalPrivate: true })
      : importFile(engine, tmpPath, relPath, opts));
    if (result.status === 'error' || result.error) {
      throw new Error(result.error ?? `Import failed for ${relPath}`);
    }
    if (guard?.ok) {
      const current = existsSync(filePath) ? readFileSync(filePath, 'utf8') : null;
      if (current !== guard.expectedFileBytes) throw drift();
      renameSync(tmpPath, filePath);
    }
    if (result.status === 'imported') {
      summary.pagesAffected.push(result.slug);
      summary.chunksCreated += result.chunks;
      if (!countedSlugs.has(result.slug)) {
        if (before) summary.modified++;
        else summary.added++;
        countedSlugs.add(result.slug);
      }
    }
    return result.slug;
  } finally {
    if (!databaseOnly) rmSync(tmpPath, { force: true });
  }
}

export async function deletePageByRelPath(
  deps: GoogleSyncDeps,
  relPath: string,
  summary: GoogleSyncSummary,
): Promise<void> {
  const rows = await deps.engine.executeRaw<{ slug: string }>(
    `SELECT slug FROM pages WHERE source_id = $1 AND (source_path = $2 OR (source_path IS NULL AND slug || '.md' = $2)) AND deleted_at IS NULL`,
    [deps.sourceId, relPath],
  );
  if (deps.managed) {
    for (const row of rows) if (await deps.managed.delete(row.slug, relPath)) summary.deleted++;
    return;
  }
  const removeFile = await planPageFileRemovals({ engine: deps.engine, sourceId: deps.sourceId, dir: deps.cfg.dir, tag: 'google', log: deps.log },
    [{ relPath, slugs: rows.length ? rows.map((r) => r.slug) : [slugifyPath(relPath)] }]);
  if (rows.length > 0) {
    const slugs = rows.map((r) => r.slug);
    if (!await keepDeletedPages(deps.engine, deps.sourceId, slugs)) await deps.engine.deletePages(slugs, { sourceId: deps.sourceId });
    summary.deleted += rows.length;
  }
  removeFile();
}
