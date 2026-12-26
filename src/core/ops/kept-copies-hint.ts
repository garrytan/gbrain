import { existsSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { OperationError, type OperationContext } from './contract.ts';

/** A page the nightly cleanup erased is gone, but the owner may still have its copy (persistence/kept-pages.ts): tells a local caller where to look, whether there is one or not. */
export function namingKeptCopies(ctx: OperationContext, p: Record<string, unknown>, error: unknown): unknown {
  if (ctx.remote === false && error instanceof OperationError && error.code === 'page_not_found') {
    error.suggestion = `The nightly cleanup keeps a copy of each page it erases. Look for one with gbrain pages kept ${String(p.slug)}.`;
  }
  return error;
}

/**
 * What the text of a deleted page has that a file at its path hasn't, in words: an older file from Git lacks what was saved
 * since its commit. Null when it lacks nothing, or when the page is too long to be read whole.
 */
export async function missingFromFile(engine: BrainEngine, sourceId: string, slug: string, file: string): Promise<string | null> {
  const [{ serializePageToMarkdown }, { linesNotCarried }, { parseFactsFence }, { bodyUnread }] = await Promise.all([import('../markdown.ts'), import('../repair/file-drift-compare.ts'),
    import('../facts-fence.ts'), import('../page-body/page-shape.ts')]);
  const snapshot = await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true });
  if (!snapshot?.page.deleted_at || bodyUnread(snapshot.page)) return null;
  const page = serializePageToMarkdown(snapshot.page, snapshot.tags), lines = linesNotCarried(page, file);
  if (!lines) return null;
  const inFile = new Set(parseFactsFence(file).facts.map(fact => fact.claim)), facts = parseFactsFence(page).facts.filter(fact => fact.active && !inFile.has(fact.claim)).length;
  return `${lines} line(s)${facts ? `, ${facts} saved fact(s) among them` : ''}`;
}

/** A restore refused because another file is at the page's path, often an older one from Git: says what the deleted page has that this file hasn't, and how to get either. */
export async function namingFileInTheWay(ctx: OperationContext, sourceId: string, slug: string, error: unknown, again: string): Promise<unknown> {
  if (ctx.remote !== false || !(error instanceof OperationError) || error.code !== 'source_changed' || error.fix) return error;
  const [{ resolvePageWriteTarget }, { managedPersistenceEnabled }] = await Promise.all([import('../write-through.ts'), import('../persistence/ownership.ts')]);
  // silent-read-ok: this only adds a hint to a refusal that is thrown either way, so a failed lookup leaves the refusal as it was
  const target = await resolvePageWriteTarget(ctx.engine, slug, sourceId, { includeDeleted: true }).catch(() => null);
  if (!target?.ok || !existsSync(target.filePath)) return error;
  // silent-read-ok: the same, without the count
  const missing = await missingFromFile(ctx.engine, sourceId, slug, readFileSync(target.filePath, 'utf8')).catch(() => null);
  if (!missing) return error;
  const path = relative(target.writeRoot, target.filePath), managed = await managedPersistenceEnabled(ctx.engine);
  error.suggestion = `Nothing was lost or changed. The file ${path} is in the way: it isn't the one the page had, and the deleted page has ${missing} that this file hasn't. `
    + `To bring the page back as it was, move the file out of the folder and run ${again} again.${managed ? ` To use the file instead, commit it if it isn't yet and run gbrain sync --source ${sourceId}, which asks what to do with it.` : ''}`;
  return error;
}
