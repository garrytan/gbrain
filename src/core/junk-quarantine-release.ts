/**
 * Pages an older gbrain hid because they matched a built-in junk pattern
 * (`frontmatter.quarantine.reason = junk_pattern`) become searchable again.
 *
 * A built-in pattern now flags a page and no longer hides it, but a hidden page has zero chunks and an unchanged
 * content hash, so nothing would re-chunk it. `gbrain post-upgrade` therefore writes each one again through the normal
 * write path with the marker removed; the import gate then stamps `content_flag: junk_pattern`. No embedding is
 * requested here: the chunks are keyword-searchable at once and the embedding sweep fills vectors later.
 *
 * `releaseHiddenPages` does the same for pages the write gate hid (reason `instruction_like`, trust/held-release.ts).
 *
 * Left alone: code and image pages (this path writes Markdown), pages hidden for another reason (the operator's own
 * literal list), and every page while the operator has set `content_sanity.junk_disposition` to
 * `quarantine` or `reject`. A page that also matches the operator's own list is written once and stays hidden, now for
 * that reason. The work list is read from the markers on each run, so an interrupted run continues and a finished page is
 * never written twice.
 */
import type { BrainEngine } from './engine.ts';
import { loadImportSanityConfig } from './import-screen.ts';
import { rewritePage } from './oversized-backfill.ts';
import { managedPersistenceEnabled } from './persistence/ownership.ts';
import { materializedSnapshot } from './persistence/segmented-apply.ts';
import { isQuarantined, QUARANTINE_KEY } from './quarantine.ts';
import { storedTrustTier } from './trust/tier.ts';

const HIDDEN_SQL = `p.deleted_at IS NULL AND p.page_kind = 'markdown' AND p.frontmatter ? '${QUARANTINE_KEY}' AND p.frontmatter->'${QUARANTINE_KEY}'->>'reason' = $1`;

export interface JunkQuarantineRelease {
  released: number;
  failed: Array<{ slug: string; source_id: string; error: string }>;
  /** Hidden pages this run did not reach before its deadline. */
  remaining: number;
}

export async function releaseJunkQuarantine(engine: BrainEngine, opts: { deadlineMs?: number; now?: () => number } = {}): Promise<JunkQuarantineRelease> {
  const sanity = await loadImportSanityConfig(engine);
  if (sanity.junkDisposition === 'quarantine' || sanity.junkDisposition === 'reject') return { released: 0, failed: [], remaining: 0 };
  return releaseHiddenPages(engine, 'junk_pattern', opts);
}

/** Writes every page hidden for `reason` again without that marker; the caller has checked the owner's own setting. */
export async function releaseHiddenPages(engine: BrainEngine, reason: 'junk_pattern' | 'instruction_like', opts: { deadlineMs?: number; now?: () => number } = {}): Promise<JunkQuarantineRelease> {
  const receipt: JunkQuarantineRelease = { released: 0, failed: [], remaining: 0 };
  const pages = await engine.executeRaw<{ id: number; slug: string; source_id: string; trust_tier: string; channel: string | null; source_uri: string | null }>(
    `SELECT p.id, p.slug, p.source_id, p.trust_tier, p.write_origin->>'channel' AS channel, p.write_origin->>'source_uri' AS source_uri FROM pages p WHERE ${HIDDEN_SQL} ORDER BY p.id`, [reason]);
  if (pages.length === 0) return receipt;
  const now = opts.now ?? Date.now;
  const started = now();
  const managed = await managedPersistenceEnabled(engine);
  for (const [index, row] of pages.entries()) {
    if (index > 0 && opts.deadlineMs !== undefined && now() - started >= opts.deadlineMs) {
      receipt.remaining = pages.length - index;
      break;
    }
    const page = { ...row, id: Number(row.id) };
    try {
      const snapshot = await materializedSnapshot(engine, await engine.readPageSnapshot(page.slug, { sourceId: page.source_id }));
      if (!snapshot || snapshot.page.id !== page.id) continue;
      const fm = { ...((snapshot.page.frontmatter ?? {}) as Record<string, unknown>) };
      if ((fm[QUARANTINE_KEY] as { reason?: unknown } | undefined)?.reason !== reason) continue;
      delete fm[QUARANTINE_KEY];
      await rewritePage(engine, page, snapshot, fm, managed,
        reason === 'instruction_like' ? { tier: storedTrustTier(row.trust_tier), origin: { channel: row.channel, source_uri: row.source_uri } } : undefined);
      if (!isQuarantined((await engine.getPage(page.slug, { sourceId: page.source_id }))?.frontmatter)) receipt.released++;
    } catch (error) {
      receipt.failed.push({ slug: page.slug, source_id: page.source_id, error: (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 300) });
    }
  }
  return receipt;
}

/** `gbrain post-upgrade`: a two-minute pass and its result. Best-effort: never blocks an upgrade. */
export async function printJunkQuarantineReleaseNotice(engine: BrainEngine): Promise<void> {
  try {
    const { released, failed, remaining } = await releaseJunkQuarantine(engine, { deadlineMs: 120_000 });
    if (released) console.log(`\n[quarantine] ${released} page(s) an older gbrain hid because they read like a block or error page are searchable again, with a flag.`);
    if (failed.length) console.log(`[quarantine] ${failed.length} page(s) stay hidden (first: ${failed[0]!.source_id}/${failed[0]!.slug}: ${failed[0]!.error}). Retry: gbrain post-upgrade`);
    if (remaining) console.log(`[quarantine] ${remaining} hidden page(s) remain. Continue: gbrain post-upgrade`);
  } catch (error) {
    console.error(`[gbrain] Hidden pages were not made searchable again (${error instanceof Error ? error.message.split('\n')[0] : String(error)}). Retry: gbrain post-upgrade`);
  }
}
