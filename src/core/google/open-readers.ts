/** What a restore or a sync does with the readers a hiding sync set aside (engine-sql/google-hidden.ts has the SQL). A leaf, so the page writers can use it. */
import type { BrainEngine } from '../engine.ts';
import { KEEP_AUTHOR_SQL, openFrontmatterSql, READERS_ASIDE } from '../engine-sql/google-hidden.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** A stored page as its restore or replacement sees it: with the readers it had before a sync hid it. */
export async function withOpenReaders<S extends { page: { id: number; deleted_at?: unknown; frontmatter: Record<string, unknown> } } | null>(engine: Raw, snapshot: S): Promise<S> {
  if (snapshot?.page.deleted_at == null || snapshot.page.frontmatter[READERS_ASIDE] === undefined) return snapshot;
  const [row] = await engine.executeRaw<{ frontmatter: unknown }>(`SELECT ${openFrontmatterSql('p')} AS frontmatter FROM pages p WHERE p.id = $1`, [snapshot.page.id]);
  if (!row) return snapshot;
  return { ...snapshot, page: { ...snapshot.page, frontmatter: (typeof row.frontmatter === 'string' ? JSON.parse(row.frontmatter) : row.frontmatter) as Record<string, unknown> } };
}

/** For the receipt of a restored page whose list of readers is lost: it stays closed until the owner sets one. */
export const readersLostNotice = (page: { deleted_at?: unknown; frontmatter: Record<string, unknown> }, at: { source_id: string; slug: string }): { readers_lost?: { message: string } } =>
  page.deleted_at == null || page.frontmatter[READERS_ASIDE] === undefined ? {} : { readers_lost: { message: `The list of readers ${at.slug} had could not be read, so it stays closed to everyone but the brain's owner. ${setReadersHint(at.source_id, at.slug)}` } };

/** The command that sets who may read a page. */
export const setReadersHint = (sourceId: string, slug: string): string =>
  `To say who may read it: gbrain repair visibility --source ${sourceId} --slug ${slug} --readers <members, or none for everyone>.`;

/** Puts the readers back on a page that is restored without being written again. */
export async function putReadersBack(tx: Raw, pageId: number): Promise<void> {
  await tx.executeRaw(`UPDATE pages p SET frontmatter = ${openFrontmatterSql('p')}, ${KEEP_AUTHOR_SQL('p')} WHERE p.id = $1 AND p.frontmatter->'${READERS_ASIDE}' IS NOT NULL`, [pageId]);
}
