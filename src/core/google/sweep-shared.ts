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
import { replaceableFile, type StoredBody } from '../facts/file-body-guard.ts';
import { fileWithoutPage, planPageFileRemoval, type PageFileRemoval } from '../connectors/page-file-removal.ts';
import { carryStoredFences, withStoredFactsFence } from '../connectors/fence-carry.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { wholeBodySnapshot } from '../persistence/segmented-apply.ts';
import { OperationError } from '../ops/contract.ts';
import { slugifyPath } from '../sync.ts';
import { withFrontmatterLine, withPrivateVisibility, withStoredAccess } from './google-render.ts';
import { NOBODY, normalizeReaders } from '../access/principals.ts';
import { ASIDE_READER, openFrontmatterSql, READERS_ASIDE } from '../engine-sql/google-hidden.ts';
import { isWriteThroughDisabled } from '../write-through.ts';
import { isSourceDbOnlySlug } from '../persistence/source-storage.ts';
import { keepDeletedPages } from '../persistence/sync-delete-tombstones.ts';
import { intentCarriesPurgedContent } from '../persistence/purged-intent.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { databaseTime, erasablePages, frontmatterOf, keepingOrigins, pagesKeptForAdditions, recordHiddenGooglePages, releaseHiddenGmailPages, type RemovedMailOnPage } from './hidden-pages.ts';
import { settleGmailHistory } from './gmail-history.ts';
import { markRendered, ownTextOf, withOwnText } from './own-text.ts';
import { parseMarkdown, serializePageToMarkdown, type ParseOpts } from '../markdown.ts';
import { extractTimelineFromContent } from '../timeline-extract.ts';
import { assertTimelineRowsShown, materializeTimeline } from '../persistence/canonical-projections.ts';
import type { Page } from '../types.ts';
import type { PageSnapshot } from '../page-state/types.ts';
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
  /** The pages among `deleted` that are erased, not hidden. */
  erased?: number;
  /** Pages whose item is gone upstream, hidden and kept because a person added something to them. */
  keptForAdditions?: string[];
  /** Pages whose version history still holds a message this sweep saw had left Gmail (gmail-history.ts). */
  removedMailInHistory?: string[];
  /** Pages that still show part of a removed message (hidden-pages.ts closeForRemovedMail). */
  removedMailOnPage?: RemovedMailOnPage[];
  /** Pages that came back closed, because the list of readers they had when a sync hid them can't be read. */
  readersLost?: string[];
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
 * GBRA-133 (#7292, #8645): the checkout file with one stored state's `## Facts` fence, tags and dated entries put back, for
 * `replaceableFile`: gbrain writes them to the database only, so a file that lacks them holds no edit. Null when it has its own.
 */
function withStoredAdditions(fileBytes: string, state: StoredBody & { tags?: unknown }): string | null {
  const file = parseMarkdown(fileBytes, 'page.md');
  const tags = Array.isArray(state.tags) && state.tags.length > 0 && fileBytes.startsWith('---\n') && file.tags.length === 0 ? state.tags : null;
  const timeline = state.timeline?.trim() && !file.timeline.trim() ? `\n\n<!-- timeline -->\n\n${state.timeline}` : '';
  const tagged = tags ? `---\ntags: ${JSON.stringify(tags)}\n${fileBytes.slice(4)}` : fileBytes;
  const fenced = withStoredFactsFence(tagged, state);
  return fenced !== null ? fenced + timeline : tags || timeline ? tagged + timeline : null;
}

/**
 * The dated entries of the page's stored text, put into a render that has none of them (the managed connector does the same). An entry
 * that is only a row stays one: no write here deletes it, and the owner may have taken its line out.
 */
async function carryTimeline(deps: GoogleSyncDeps, slug: string, relPath: string, existing: Page, snapshot: PageSnapshot | null, markdown: string): Promise<{ markdown: string; rows: number[] }> {
  const parsed = parseMarkdown(markdown, relPath);
  const carried = await materializeTimeline(deps.engine, parsed, slug, snapshot, 'preserving');
  const keys = (text: string) => extractTimelineFromContent(text, slug).map((entry) => JSON.stringify([entry.date, entry.source, entry.summary]));
  const shown = new Set(keys(existing.timeline ?? ''));
  const parts = carried.timeline.split(/^(?=<!-- gbrain:materialized )/m);
  const blocks = carried.rows.length > 0 ? parts.splice(-carried.rows.length) : [];
  const kept = blocks.map((text, i) => ({ text, row: carried.rows[i]! })).filter(({ text }) => keys(text).some((key) => shown.has(key)));
  if (kept.length === 0) return { markdown, rows: [] };
  const timeline = [...parts, ...kept.map(({ text }) => text)].join('').trimEnd();
  return { rows: kept.map(({ row }) => row), markdown: serializePageToMarkdown({ ...existing, ...parsed, timeline, type: parsed.typeExplicit ? parsed.type : existing.type }, parsed.tags) };
}

/** The stored page at `slug`, a soft-deleted one too, with its body whole: one stored in segments is read back as strings. */
async function storedPage(deps: GoogleSyncDeps, slug: string): Promise<{ page: Page | null; snapshot: PageSnapshot | null }> {
  const page = await deps.engine.getPage(slug, { sourceId: deps.sourceId, includeDeleted: true });
  const snapshot = page && await wholeBodySnapshot(deps.engine, await deps.engine.readPageSnapshot(slug, { sourceId: deps.sourceId, includeDeleted: true }), 'Google connector materialization');
  return { page: snapshot && isSegmentedPage(page!) ? { ...snapshot.page, body_storage: 'inline' } : page, snapshot };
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
  out?: { pendingWriteId?: string; hide?: boolean },
): Promise<string | null> {
  markdown = connectorRender(markdown, { path: relPath, account: deps.cfg.account, ...identity });
  const slug = slugifyPath(relPath);
  // A hidden page is written again with its limits: what a person added to it comes back with it.
  const stored = await deps.engine.executeRaw<{ type: string; frontmatter: unknown }>(
    `SELECT p.type, ${openFrontmatterSql('p')} AS frontmatter FROM pages p WHERE p.source_id = $1 AND p.slug = $2`, [deps.sourceId, slug]);
  const access = [...stored, { type: '', frontmatter: parseMarkdown(markdown, relPath).frontmatter }];
  markdown = withStoredAccess(markdown, access);
  const lost = stored.map((p) => frontmatterOf(p)[READERS_ASIDE]).find((mark) => mark !== undefined);
  if (lost !== undefined && out?.hide) markdown = withFrontmatterLine(withFrontmatterLine(markdown, READERS_ASIDE, JSON.stringify(lost)), 'readable_by', JSON.stringify([...(normalizeReaders(parseMarkdown(markdown, relPath).frontmatter) ?? []).filter((r) => r !== NOBODY), `${ASIDE_READER}${lost}`]));
  else if (lost !== undefined) (summary.readersLost ??= []).push(slug);
  if (legacyPurgeCheckMarkdown) {
    let legacy = connectorRender(legacyPurgeCheckMarkdown, { path: relPath, account: deps.cfg.account, ...identity });
    legacy = withStoredAccess(legacy, access);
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
    const result = await deps.managed.importMarkdown(relPath, markdown, out?.hide);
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
  // A hidden page still holds what a person added; writing it again brings that back.
  const { page: existing, snapshot } = await storedPage(deps, slug);
  markdown = await carryStoredFences(deps.sourceId, slug, relPath, existing, markdown, 'Google connector fence carry');
  let datedRows: number[] = [];
  if (existing) ({ markdown, rows: datedRows } = await carryTimeline(deps, slug, relPath, existing, snapshot, markdown));
  const parsed = parseMarkdown(markdown, relPath);
  const { text: own } = await ownTextOf(deps.engine, existing, parsed);
  if (own) markdown = serializePageToMarkdown({ ...existing!, ...parsed, compiled_truth: withOwnText(parsed.compiled_truth, own) }, parsed.tags);
  // #8644: content the owner purged is skipped before any file is touched, as the managed connector skips it (#6831).
  if (await intentCarriesPurgedContent(deps.engine, { source_id: deps.sourceId, slug, intent: { content: markdown } }, { facts: false, pages: true, activePack })) {
    deps.log(`[google] skipped ${slug}: its content matches a page purge tombstone; the rest of the sync continues. To let it back in: gbrain pages unpurge ${slug} --source ${deps.sourceId}`);
    return null;
  }
  const databaseOnly = await isWriteThroughDisabled(deps.engine) || isSourceDbOnlySlug(deps.cfg.dir, slug, 'refuse');
  const guard = databaseOnly ? null : await replaceableFile(deps.engine, deps.sourceId, slug, filePath, existing ? withStoredAdditions : undefined);
  const drift = () => new OperationError('file_database_drift',
    `${slug}: the checkout file has an edit not retained in the database, or changed during import. The file was not replaced. If the file is newer, run gbrain sync --source ${deps.sourceId}; if the database is newer, re-save its page with write-through on; if both changed, ask the user which version to keep before retrying.`,
    'Import the newer file with gbrain sync, or ask the user which version to keep; the item is held until then.');
  if (guard && !guard.ok) throw existing && !existing.deleted_at ? drift() : fileWithoutPage(slug, filePath, deps.sourceId);
  const edited = () => guard?.ok === true && (existsSync(filePath) ? readFileSync(filePath, 'utf8') : null) !== guard.expectedFileBytes;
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
      content_author: own ? null : `${CONNECTOR_AUTHOR_PREFIX}google`,
    };
    // One transaction with the history step: the text a write takes off the page is never readable as a version in between.
    const result = await maintenanceTransaction(deps.engine, async (tx) => {
      const [now] = await tx.executeRaw<{ revision: string }>('SELECT knowledge_revision::text AS revision FROM pages WHERE source_id = $1 AND slug = $2 FOR UPDATE', [deps.sourceId, slug]);
      if ((now?.revision ?? null) !== (snapshot?.revision ?? null)) throw new Error(`${slug} changed while a sync was writing it. Nothing was replaced; the next sync writes it.`);
      await assertTimelineRowsShown(tx, datedRows);
      const done = databaseOnly
        ? await importFromContent(tx, slug, markdown, { ...opts, sourcePath: relPath, preserveGateMarkers: true, holdNoncanonicalPrivate: true })
        : await importFile(tx, tmpPath, relPath, opts);
      if (done.status === 'error' || done.error) {
        throw new Error(done.error ?? `Import failed for ${relPath}`);
      }
      await markRendered(tx, deps.sourceId, done.slug);
      await settleGmailHistory(tx, deps.sourceId, done.slug);
      if (out?.hide) await hideInTransaction(tx, deps.sourceId, [{ slug: done.slug, keep: true }]);
      return done;
    });
    // An edit saved while the transaction ran stays in the file, and the next sync holds it.
    if (edited()) throw drift();
    if (guard?.ok && out?.hide) rmSync(filePath, { force: true });
    else if (guard?.ok) renameSync(tmpPath, filePath);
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

/** A page a sweep takes away. `keep`: its item is still there upstream, so it is hidden and never purged by itself (hidden-pages.ts). */
export interface HiddenPage { slug: string; source_path: string | null; keep?: boolean }

const HIDE_BATCH = 200;

async function hideInTransaction(tx: BrainEngine, sourceId: string, pages: ReadonlyArray<Pick<HiddenPage, 'slug' | 'keep'>>): Promise<number> {
  const all = pages.map((p) => p.slug);
  const slugs = await keepingOrigins(tx, sourceId, all, () => tx.softDeletePages(all, { sourceId }));
  for (const keep of [true, false]) await recordHiddenGooglePages(tx, sourceId, pages.filter((p) => !!p.keep === keep).map((p) => p.slug), keep);
  return slugs.length;
}

type HideDeps = Pick<GoogleSyncDeps, 'engine' | 'sourceId' | 'managed' | 'cfg' | 'log'>;
type HideSummary = Pick<GoogleSyncSummary, 'deleted' | 'erased' | 'keptForAdditions'>;

/** Takes the pages away (hidden-pages.ts says how) and removes their files, and adds what it did to `summary`. A page that is hidden already is given up when its item is gone. */
export async function hidePages(deps: HideDeps, pages: readonly HiddenPage[], summary: HideSummary, hidden: readonly HiddenPage[] = []): Promise<void> {
  const gone = [...pages, ...hidden].filter((p) => !p.keep).map((p) => p.slug);
  const since = gone.length > 0 ? await databaseTime(deps.engine) : undefined;
  if (deps.managed) {
    for (const page of pages) if (await deps.managed.delete(page.slug, page.source_path, page.keep)) summary.deleted++;
    await releaseHiddenGmailPages(deps.engine, deps.sourceId, hidden.map((p) => p.slug));
  } else {
    const all = [...pages, ...hidden];
    for (let i = 0; i < all.length; i += HIDE_BATCH) await takeAway(deps, all.slice(i, i + HIDE_BATCH), new Set(hidden.map((p) => p.slug)), summary, since);
  }
  const kept = await pagesKeptForAdditions(deps.engine, deps.sourceId, gone, since);
  if (kept.length > 0) (summary.keptForAdditions ??= []).push(...kept);
}

async function takeAway(deps: HideDeps, batch: readonly HiddenPage[], hidden: ReadonlySet<string>, summary: HideSummary, since: string | undefined): Promise<void> {
  const plan = async (p: HiddenPage, rowStays: boolean) => p.source_path ? await planPageFileRemoval(fileSource(deps), p.source_path, [p.slug], { rowStays, alsoHeldAs: withStoredAdditions }) : null;
  const held = new Map<string, PageFileRemoval | null>(), leaving = new Map<string, PageFileRemoval | null>();
  for (const p of batch) {
    if (!p.keep) leaving.set(p.slug, await plan(p, false));
    held.set(p.slug, await plan(p, true));
  }
  const gone = batch.filter((p) => !p.keep && !held.get(p.slug)?.stays).map((p) => p.slug);
  const [soft, erased] = await maintenanceTransaction(deps.engine, async (tx) => {
    const taken = batch.filter((p) => !p.keep && !hidden.has(p.slug)).map((p) => p.slug);
    let erase: string[] = [], reviewed = false;
    await keepingOrigins(tx, deps.sourceId, taken, async () => {
      if (!await keepDeletedPages(tx, deps.sourceId, taken)) {
        reviewed = true;
        erase = await tx.deletePages(await erasablePages(tx, deps.sourceId, gone), { sourceId: deps.sourceId });
      }
    });
    const rest = batch.filter((p) => !erase.includes(p.slug));
    const count = await hideInTransaction(tx, deps.sourceId, rest.filter((p) => !hidden.has(p.slug)));
    // #13375: under a claim nobody reviewed, no page is given up: one that is hidden already waits for a sync that may.
    if (!reviewed) return [count + taken.length, 0] as const;
    await releaseHiddenGmailPages(tx, deps.sourceId, rest.filter((p) => hidden.has(p.slug)).map((p) => p.slug));
    return [count, erase.filter((slug) => !hidden.has(slug)).length] as const;
  });
  summary.deleted += soft + erased;
  summary.erased = (summary.erased ?? 0) + erased;
  // Only a page that is kept until the owner purges it keeps what its file holds.
  const kept = new Set(await pagesKeptForAdditions(deps.engine, deps.sourceId, [...leaving.keys()], since));
  for (const p of batch) (p.keep || kept.has(p.slug) ? held : leaving).get(p.slug)?.settle();
}

const fileSource = (deps: HideDeps) => ({ engine: deps.engine, sourceId: deps.sourceId, dir: deps.cfg.dir, tag: 'google', log: deps.log });

export async function deletePageByRelPath(
  deps: GoogleSyncDeps,
  relPath: string,
  summary: GoogleSyncSummary,
): Promise<void> {
  const rows = await deps.engine.executeRaw<{ slug: string }>(
    `SELECT slug FROM pages WHERE source_id = $1 AND source_path = $2 AND deleted_at IS NULL`,
    [deps.sourceId, relPath],
  );
  await hidePages(deps, rows.map((row) => ({ slug: row.slug, source_path: relPath })), summary);
  if (!deps.managed && rows.length === 0) (await planPageFileRemoval(fileSource(deps), relPath, [slugifyPath(relPath)])).settle();
}
