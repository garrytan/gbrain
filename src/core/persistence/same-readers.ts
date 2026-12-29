import type { BrainEngine } from '../engine.ts';
import { originAllowedSql, privacyPartSql, privateSnapshotFilterFragment } from '../search/private-visibility.ts';

/**
 * Whether two pages have the same readers, folder rules and privacy label, so what one holds may move to the other. Never
 * true for a page that only what it was made from keeps private or limits, or in a folder being closed: that can change
 * without the page.
 */
export async function sameReaders(engine: BrainEngine, a: number, b: number): Promise<boolean> {
  const access = await engine.executeRaw<{ settled: boolean; readers: unknown; folder: unknown; readable_by: unknown; world: boolean }>(`SELECT p.page_readers AS readers, p.folder_rule_ids AS folder,
    p.frontmatter->'readable_by' AS readable_by, ${privateSnapshotFilterFragment('p')} AS world,
    (${privacyPartSql('p')} OR NOT ${privateSnapshotFilterFragment('p')}) AND ${originAllowedSql('p')} AND NOT gbrain_access_pending_covers(p.source_id, p.slug) AS settled FROM pages p WHERE p.id=ANY($1::int[])`, [[a, b]]);
  const [one, two] = access.map(page => JSON.stringify([page.readers, page.folder, page.readable_by, page.world]));
  return access.length === 2 && access.every(page => page.settled) && one === two;
}
