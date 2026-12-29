/**
 * `gbrain secrets restore <id>` (GST-2988): puts a false positive back. Preview first: it lists every recorded
 * occurrence of the entry whose page still holds the marker, under a hash; `--apply --expect <hash>` replaces each
 * marker with the original in the stores redaction rewrote, page by page under the page's key lock, rebuilds the
 * search projection, and sets the entry to `allowed` so redactors leave the value alone from then on. The pages' files
 * follow (restore-files.ts), over every recorded page, so a rerun finishes what an earlier restore left behind. Only
 * recorded occurrences are restored: a marker copied into another page stays as it is. Trusted local CLI only.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { previewChangedError } from '../persistence/preview-approval.ts';
import { maintenanceAttribution } from '../persistence/attribution.ts';
import { withCoordinatedWrite, withTrustKeep, withWriteAttribution } from '../persistence/context.ts';
import { readManagedMode } from '../persistence/managed-mode.ts';
import { resealAfterRestore, restoreMarkersOnPage } from '../repair/secret-spans.ts';
import { requireLegacyPart5Sql } from '../legacy-part5-surface.ts';
import { markedFiles, restoreFiles, type FileSet, type FilesResult } from './restore-files.ts';
import { idsOf, storedIdOf } from './spool.ts';
import { entryRow, markerOf, occurrencesOf, openEntry, secretsAudit } from './store.ts';

export interface RestorePreview {
  id: string; rule: string; source_id: string; status: string; hash: string;
  pages: Array<{ slug: string; revision: string; fields: string[] }>;
  /** The recorded pages' files that hold the marker. */
  files: FileSet;
  command: string;
}

const previewCommand = (id: string) => `gbrain secrets restore ${id}`;

/**
 * The entry's markers. A publish writes the id its spool gave the value, which stays in the spool as a duplicate when
 * the store already held the value, and before #13299 it could name another rule than the entry's.
 */
async function markersOf(engine: BrainEngine, id: string): Promise<RegExp> {
  const ids = await idsOf(engine, id);
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- the ids are store and spool ids (ss_ and 12 hex digits) that were just read back, in a pattern without nested repeats
  return new RegExp(`<REDACTED:[a-z0-9_]{1,64}:(${ids.join('|')})>`, 'g');
}

/** The pages and files a restore would change: recorded occurrences whose live page, or its file, still holds the marker. */
export async function previewRestore(engine: BrainEngine, given: string): Promise<RestorePreview> {
  requireLegacyPart5Sql(engine, 'readRestorePageHit');
  const id = await storedIdOf(engine, given);
  const row = await entryRow(engine, id);
  const value = openEntry(row);
  const marker = await markersOf(engine, id);
  const occurrences = await occurrencesOf(engine, id);
  const slugs = [...new Set(occurrences.filter(o => o.slug && o.source_id === row.source_id).map(o => o.slug!))].sort();
  const pages: RestorePreview['pages'] = [];
  for (const slug of slugs) {
    const [page] = await engine.executeRaw<{ revision: string; hit: boolean }>(
      `SELECT knowledge_revision::text AS revision, ((coalesce(title,'') || coalesce(compiled_truth,'') || coalesce(timeline,'') || coalesce(frontmatter::text,'')) ~ $3
         OR body_storage = 'segmented') AS hit FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL`, [row.source_id, slug, marker.source]);
    if (!page?.hit) continue;
    const fields = [...new Set(occurrences.filter(o => o.slug === slug).map(o => o.field))].sort();
    pages.push({ slug, revision: page.revision, fields });
  }
  const files = await markedFiles(engine, row.source_id, slugs, marker, markerOf(row.rule, row.id), value);
  const hash = createHash('sha256').update(JSON.stringify(['secrets-restore-v2', id, row.status, pages, files])).digest('hex').slice(0, 16);
  return { id, rule: row.rule, source_id: row.source_id, status: row.status, hash, pages, files, command: previewCommand(id) };
}

export interface RestoreResult { id: string; restored: Array<{ slug: string; markers: number; fields: string[] }>; skipped: Array<{ slug: string; reason: string }>; files: FilesResult; status: 'allowed' }

export async function applyRestore(engine: BrainEngine, given: string, expect: string, actor: string): Promise<RestoreResult> {
  requireLegacyPart5Sql(engine, 'markSecretEntryAllowed');
  const preview = await previewRestore(engine, given), id = preview.id;
  if (preview.hash !== expect) throw previewChangedError(expect, preview.command);
  const row = await entryRow(engine, id);
  const marker = await markersOf(engine, id), value = openEntry(row);
  const restored: RestoreResult['restored'] = [];
  const skipped: RestoreResult['skipped'] = [];
  for (const page of preview.pages) {
    const out = await engine.transaction(async tx => {
      const managed = await readManagedMode(tx, { refusal: { subject: 'secrets restore' } });
      const attribution = await maintenanceAttribution(tx);
      const write = () => withTrustKeep(tx, ['pages', 'facts', 'takes', 'timeline_entries'], async () => {
        const [live] = await tx.executeRaw<{ revision: string }>('SELECT knowledge_revision::text AS revision FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL', [row.source_id, page.slug]);
        if (!live || live.revision !== page.revision) return 'changed_since_preview' as const;
        return restoreMarkersOnPage(tx, row.source_id, page.slug, marker, value);
      });
      return managed ? withCoordinatedWrite(tx, [row.source_id], write, attribution) : withWriteAttribution(tx, attribution, write);
    });
    if (typeof out === 'string') { skipped.push({ slug: page.slug, reason: out }); continue; }
    if (out.replaced) {
      await resealAfterRestore(engine, row.source_id, page.slug, out.storage, out.unsealed).catch(() => undefined);
      restored.push({ slug: page.slug, markers: out.replaced, fields: out.fields });
    }
  }
  if (skipped.length) {
    throw opError('preview_changed', `${skipped.length} page(s) changed since the preview (${skipped.map(s => s.slug).join(', ')}); ${restored.length} page(s) were restored and the entry stays active.`,
      `Re-run the preview: ${preview.command}`);
  }
  await engine.executeRaw("UPDATE secret_store SET status='allowed', updated_at=now() WHERE id=$1", [id]);
  await (await import('./spool.ts')).refreshAllowedCache(engine).catch(() => undefined);
  secretsAudit.log({ ts: new Date().toISOString(), event: 'restore', id, source_id: row.source_id, rule: row.rule, actor, slugs: restored.map(r => r.slug) });
  return { id, restored, skipped, files: await restoreFiles(engine, row.source_id, id, preview.files, marker, value), status: 'allowed' };
}
