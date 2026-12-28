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
import { fileWithoutPage, planPageFileRemovals, replaceableFileWithoutPage } from '../connectors/page-file-removal.ts';
import { canHandOver, carryStoredFences, pageItemLeaves, storedConnectorPage, withStoredFactsFence } from '../connectors/fence-carry.ts';
import { assertInlineBody } from '../page-body/page-shape.ts';
import { OperationError } from '../ops/contract.ts';
import { slugifyPath } from '../sync.ts';
import { withPrivateVisibility } from './google-render.ts';
import { isWriteThroughDisabled } from '../write-through.ts';
import { isSourceDbOnlySlug } from '../persistence/source-storage.ts';
import { hideGonePages } from '../persistence/sync-delete-tombstones.ts';
import { purgedItemSkipped, purgedPageOfItem } from '../connectors/purged-item.ts';
import { intentCarriesPurgedContent } from '../persistence/purged-intent.ts';
import { parseMarkdown, serializePageToMarkdown, type ParseOpts } from '../markdown.ts';
import { carryOwnText, markRendered } from './own-text.ts';
import type { Page } from '../types.ts';
import type { GmailThreadData, GoogleSourceConfig, GoogleSourceState } from './types.ts';
import type { IngestTier } from './ingest-tiers.ts';
import type { LoopsExclusionPolicy } from './loops-exclusion.ts';

/** The "my addresses" identity set: account + Gmail sendAs aliases. */
import { parsePrivateSenders, type PrivateSenders } from './ingest-tiers.ts';
import { CredentialError } from '../creds/errors.ts';
import { jsonbSafeJson, truncateUtf8 } from '../text-safe.ts';
import { CONNECTOR_AUTHOR_PREFIX, CONNECTOR_NOTES_AUTHOR_PREFIX } from '../persistence/content-author-schema.ts';
import { pagesLeftFor, withStoredLabels } from '../connectors/owner-labels.ts';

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
  /** #13269: ids of messages this sweep cut to fit their thread page. */
  truncatedMessages?: Set<string>;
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
  /** #13281: what this sweep decided about each landed thread, recorded before the cursor is saved. */
  loopVerdicts?: Map<string, { rev: number; outcome: string }>;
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

export const keptApart = (slug: string, movedTo: string): string =>
  `[google] ${slug} stays next to ${movedTo}: both are pages of one item, and each holds facts, takes or tags the other lacks`;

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
  const labelled = (render: string) => withStoredLabels(deps.engine, deps.sourceId, render, slug);
  if (!deps.managed) markdown = await labelled(markdown);
  if (legacyPurgeCheckMarkdown) {
    const legacy = await labelled(connectorRender(legacyPurgeCheckMarkdown, { path: relPath, account: deps.cfg.account, ...identity }));
    const privateLegacy = withPrivateVisibility(legacy);
    const legacyVariants = privateLegacy === legacy ? [legacy] : [legacy, privateLegacy];
    for (const candidate of legacyVariants) {
      if (await intentCarriesPurgedContent(deps.engine, { source_id: deps.sourceId, slug, intent: { content: candidate } }, { facts: false, pages: true, activePack })) {
        deps.log(`[google] skipped ${slug}: its content matches a page purge tombstone; the rest of the sync continues. To let it back in: gbrain pages unpurge ${slug} --source ${deps.sourceId}`);
        return null;
      }
    }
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
  const purged = existing ? null : await purgedPageOfItem(deps.engine, deps.sourceId, markdown, slug);
  if (purged) {
    deps.log(`[google] ${purgedItemSkipped(deps.sourceId, slug, purged, 'google', false)}`);
    return null;
  }
  const earlier = await pagesLeftFor(deps.engine, deps.sourceId, parseMarkdown(markdown, relPath).frontmatter, slug);
  const leftFor = existing ? [] : earlier;
  const leaves = await pageItemLeaves(deps.engine, deps.sourceId, slug, earlier, 'Google connector fence carry');
  // A sync stopped between writing this page and hiding the earlier one leaves both: the tags go along again, so the earlier page can still be handed over.
  const left = leaves === 'kept' || existing && leaves && !await canHandOver(deps.engine, deps.sourceId, leaves.page.slug, slug) ? null : leaves;
  markdown = await carryStoredFences(deps.sourceId, slug, relPath, existing ?? left?.page ?? (leaves === 'kept' ? null : await storedConnectorPage(deps.engine, deps.sourceId, slug, 'Google connector fence carry', true)), markdown, 'Google connector fence carry');
  const parsed = parseMarkdown(markdown, relPath);
  if (left?.tags.some(tag => !parsed.tags.includes(tag))) {
    parsed.tags = [...new Set([...parsed.tags, ...left.tags])].sort();
    markdown = serializePageToMarkdown({ ...left.page, ...parsed, type: parsed.typeExplicit ? parsed.type : left.page.type } as Page, parsed.tags);
  }
  const text = await carryOwnText(deps.engine, deps.sourceId, slug, existing, parsed, parsed.compiled_truth, leftFor);
  const ownText = text !== parsed.compiled_truth;
  if (ownText) markdown = serializePageToMarkdown({ ...existing, ...parsed, compiled_truth: text, type: parsed.typeExplicit || !existing ? parsed.type : existing.type } as Page, parsed.tags);
  // #8644: content the owner purged is skipped before any file is touched, as the managed connector skips it (#6831).
  if (await intentCarriesPurgedContent(deps.engine, { source_id: deps.sourceId, slug, intent: { content: markdown } }, { facts: false, pages: true, activePack })) {
    deps.log(`[google] skipped ${slug}: its content matches a page purge tombstone; the rest of the sync continues. To let it back in: gbrain pages unpurge ${slug} --source ${deps.sourceId}`);
    return null;
  }
  const databaseOnly = await isWriteThroughDisabled(deps.engine) || isSourceDbOnlySlug(deps.cfg.dir, slug, 'refuse');
  // Without managed writes a tag added on the brain is not in the file, so a file without it holds no edit.
  const guard = databaseOnly ? null : existing ? await replaceableFile(deps.engine, deps.sourceId, slug, filePath, withStoredFactsFence, { alsoCompare: [] })
    : await replaceableFileWithoutPage(deps.engine, deps.sourceId, slug, filePath);
  const drift = () => new OperationError('file_database_drift',
    `${slug}: the checkout file has an edit not retained in the database, or changed during import. The file was not replaced. If the file is newer, run gbrain sync --source ${deps.sourceId}; if the database is newer, re-save its page with write-through on; if both changed, ask the user which version to keep before retrying.`,
    'Import the newer file with gbrain sync, or ask the user which version to keep; the item is held until then.');
  if (guard && !guard.ok) throw existing ? drift() : fileWithoutPage(slug, filePath, deps.sourceId);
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
      content_author: !ownText ? `${CONNECTOR_AUTHOR_PREFIX}google` : parseMarkdown(markdown, relPath).timeline?.trim() ? null : `${CONNECTOR_NOTES_AUTHOR_PREFIX}google`,
    };
    const result = databaseOnly
      ? await importFromContent(deps.engine, slug, markdown, { ...opts, sourcePath: relPath, preserveGateMarkers: true, holdNoncanonicalPrivate: true })
      : await importFile(deps.engine, tmpPath, relPath, opts);
    if (result.status === 'error' || result.error) {
      throw new Error(result.error ?? `Import failed for ${relPath}`);
    }
    if (result.status === 'imported') await markRendered(deps.engine, deps.sourceId, result.slug);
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
  movedTo?: string,
): Promise<void> {
  const rows = await deps.engine.executeRaw<{ slug: string; source_path: string | null }>(
    `SELECT slug, source_path FROM pages WHERE source_id = $1 AND (source_path = $2 OR $4::boolean AND source_path IS NULL AND slug = $3) AND deleted_at IS NULL`,
    [deps.sourceId, relPath, slugifyPath(relPath), !!deps.managed],
  );
  if (movedTo) for (const row of rows) if (!await canHandOver(deps.engine, deps.sourceId, row.slug, movedTo)) { deps.log(keptApart(row.slug, movedTo)); return; }
  if (deps.managed) {
    for (const row of rows) if (await deps.managed.delete(row.slug, row.source_path, movedTo)) summary.deleted++;
    return;
  }
  const removeFile = await planPageFileRemovals({ engine: deps.engine, sourceId: deps.sourceId, dir: deps.cfg.dir, tag: 'google', log: deps.log },
    [{ relPath, slugs: rows.length ? rows.map((r) => r.slug) : [slugifyPath(relPath)] }]);
  if (rows.length > 0) {
    const slugs = rows.map((r) => r.slug);
    await hideGonePages(deps.engine, deps.sourceId, slugs, movedTo);
    summary.deleted += rows.length;
  }
  removeFile();
}
