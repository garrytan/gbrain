import type { BrainEngine } from '../engine.ts';
import { openToEveryReaderSql } from '../facts/gone-page-readers.ts';
import { originAllowedSql, privacyPartSql, privateSnapshotFilterFragment } from '../search/private-visibility.ts';

/**
 * Whether two pages have the same readers, folder rules and privacy label, so what one holds may move to the other. Never
 * true for a page that only what it was made from keeps private or limits, or in a folder being closed: that can change
 * without the page.
 */
export async function sameReaders(engine: Pick<BrainEngine, 'executeRaw'>, a: number, b: number): Promise<boolean> {
  const access = await engine.executeRaw<{ settled: boolean; readers: unknown; folder: unknown; readable_by: unknown; world: boolean }>(`SELECT p.page_readers AS readers, p.folder_rule_ids AS folder,
    p.frontmatter->'readable_by' AS readable_by, ${privateSnapshotFilterFragment('p')} AS world,
    (${privacyPartSql('p')} OR NOT ${privateSnapshotFilterFragment('p')}) AND ${originAllowedSql('p')} AND NOT gbrain_access_pending_covers(p.source_id, p.slug) AS settled FROM pages p WHERE p.id=ANY($1::int[])`, [[a, b]]);
  const [one, two] = access.map(page => JSON.stringify([page.readers, page.folder, page.readable_by, page.world]));
  return access.length === 2 && access.every(page => page.settled) && one === two;
}

/**
 * Whether page `to` may take over what page `from` holds with nobody reading more of it afterwards: every reader of the source reads `from`
 * already, or the two have the same readers. A labelled-only member reads no page that doesn't name him, so with one only the second counts.
 */
export async function keepsReaders(engine: Pick<BrainEngine, 'executeRaw'>, from: number, to: number): Promise<boolean> {
  const [page] = await engine.executeRaw<{ open: boolean }>(`SELECT ${openToEveryReaderSql('p')} AND NOT EXISTS (SELECT 1 FROM access_members WHERE labelled_only) AS open FROM pages p WHERE p.id=$1::int`, [from]);
  return page?.open === true || await sameReaders(engine, from, to);
}
