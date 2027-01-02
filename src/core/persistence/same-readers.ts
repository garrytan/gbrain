import { MEMBER_PAGE_PREFIX } from '../access/principals.ts';
import { ownerOnlyForm, ownerOnlyPageSql } from '../access/owner-only.ts';
import { withEngineScope } from '../engine-scope.ts';
import type { BrainEngine } from '../engine.ts';
import { openToEveryReaderSql } from '../facts/gone-page-readers.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../migrate-pending.ts';
import { derivationPrivateSql, originAllowedSql, privacyPartSql, privateSnapshotFilterFragment, readHonorAliases } from '../search/private-visibility.ts';

/**
 * Who reads a page: what the page itself says (`key`: its readers, folder rules, privacy label, whether it is owner-only or a member's own),
 * and whether that settles it. It doesn't for a page that only what it was made from keeps private or limits, or in a folder being closed:
 * that can change without the page. `open`: every reader of the source reads it, and no labelled-only member exists, who reads only what names him.
 */
export interface PageReaders { open: boolean; settled: boolean; key: string }

async function read(engine: Pick<BrainEngine, 'executeRaw'>, ids: number[], openSql: () => string): Promise<Array<PageReaders | undefined>> {
  if ('getConfig' in engine) {
    if (schemaVersionSeen(engine) === undefined) await recordSchemaVersionIfKnown(engine as BrainEngine);
    await readHonorAliases(engine as BrainEngine, { onError: 'fail_closed' });
  }
  const form = ownerOnlyForm(schemaVersionSeen(engine));
  const rows = await withEngineScope(engine, () => engine.executeRaw<{ id: number | string; open: boolean; settled: boolean } & Record<string, unknown>>(`SELECT p.id, p.page_readers AS readers, p.folder_rule_ids AS folder,
    p.frontmatter ? 'readable_by' AS named, p.frontmatter ? 'pinned_question' AS pinned, ${privateSnapshotFilterFragment('p')} AS world, ${derivationPrivateSql('p')} AS derives_private,
    ${ownerOnlyPageSql('p', form)} AS owner_only,
    CASE WHEN starts_with(p.slug, '${MEMBER_PAGE_PREFIX}') THEN p.slug END AS member_page, ${openSql()} AS open,
    (${privacyPartSql('p')} OR NOT ${privateSnapshotFilterFragment('p')}) AND ${originAllowedSql('p')} AND NOT gbrain_access_pending_covers(p.source_id, p.slug) AS settled FROM pages p WHERE p.id=ANY($1::int[])`, [ids]));
  return ids.map(id => {
    const row = rows.find(page => Number(page.id) === id);
    return row && { open: row.open === true && row.owner_only !== true, settled: row.settled === true && !(form === 'closed' && row.owner_only === true),
      key: JSON.stringify([row.readers, row.folder, row.named, row.pinned, row.world, row.derives_private, row.owner_only, row.member_page]) };
  });
}

/** Who reads each page of `ids` now. */
export const pageReaders = (engine: Pick<BrainEngine, 'executeRaw'>, ...ids: number[]) =>
  read(engine, ids, () => `${openToEveryReaderSql('p')} AND NOT EXISTS (SELECT 1 FROM access_members WHERE labelled_only)`);

const same = (a: PageReaders | undefined, b: PageReaders | undefined) => !!a?.settled && !!b?.settled && a.key === b.key;

/** Whether what a page read as `from` holds may go onto one read as `to` with nobody reading more of it afterwards. */
export const keepsReaders = (from: PageReaders | undefined, to: PageReaders | undefined) => !!to && from?.open === true || same(from, to);

/** Whether two pages have the same readers, so what one holds may move to the other. */
export async function sameReaders(engine: Pick<BrainEngine, 'executeRaw'>, a: number, b: number): Promise<boolean> {
  const [one, two] = await read(engine, [a, b], () => 'false');
  return same(one, two);
}
