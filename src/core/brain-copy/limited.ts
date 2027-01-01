/**
 * Pages that only certain readers may read, because they name them or because a folder rule covers them. The Rust engine has one word for that: private, for
 * the brain's owner alone. So such a page goes there as a private one, and on the way back it is private too until everything else is done. Then its readers
 * get it back: its own list as it was, and the rules of its folder. What it was limited to is in the row that was copied with it, so a way back that was
 * stopped comes to the same result. Nobody gets more than he had: where that isn't sure, the page stays private.
 */
import { folderAccessFor } from '../access/caller.ts';
import { hiddenPersonalSources } from '../access/member-sources.ts';
import { ownerOnlySourceSql } from '../access/owner-only.ts';
import { identityFor } from '../access/principals.ts';
import type { BrainEngine } from '../engine.ts';
import { parseMarkdown } from '../markdown.ts';
import { spliceLabelLines, withStoredLabels } from '../persistence/label-edit.ts';
import { isPrivacyDerivationPrivate, isPrivacyPrivatePage, labelledOnlyForSql, namesReadersSql, readPolicyFragment } from '../search/private-visibility.ts';
import type { Change, Difference, Reading } from './bring-back.ts';
import { sealAgain, sealedOf, writeRows } from './bring-close.ts';

type Raw = Record<string, unknown>;
interface Place { id: number; source: string; slug: string }
/** What a page was limited to before the brain moved. */
interface Limit { source: string; type: string; frontmatter: Raw; rules: string[] }
const s = (v: unknown) => (v == null ? '' : String(v));
const nameOf = (p: { source: string; slug: string }) => `${p.source}/${p.slug}`;
const NAMED = 20;
export const some = (names: string[]) => names.slice(0, NAMED).join(', ') + (names.length > NAMED ? ` and ${names.length - NAMED} more` : '');
const pages = (n: number) => (n === 1 ? '1 page' : `${n} pages`);
export const LIMITED = `(${namesReadersSql('p')} OR p.page_readers IS NOT NULL OR p.folder_rule_ids IS NOT NULL)`;

/** What is limited in this brain, and who can't read it any more once it is on the Rust engine. */
export interface Limited { pages: number; folder_rules: number; readers: Array<{ member: string; name?: string; pages: number; disabled?: true }> }

export async function limitedIn(tx: BrainEngine): Promise<Limited | null> {
  const count = async (sql: string, params: unknown[] = []) => Number((await tx.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM ${sql}`, params))[0]!.n);
  const all = { pages: await count(`pages p WHERE ${LIMITED} AND p.deleted_at IS NULL`), folder_rules: await count('access_rules') };
  const owner = s((await tx.executeRaw<{ value: string }>("SELECT value FROM config WHERE key = 'access.owner_member'"))[0]?.value) || 'owner';
  const members = await tx.executeRaw<{ id: string; name: string | null; labelled: boolean; groups: string[] }>(`SELECT m.id, m.display_name AS name, m.labelled_only AS labelled,
    ARRAY(SELECT group_id FROM access_group_members g WHERE g.member_id = m.id ORDER BY 1) AS groups FROM access_members m WHERE m.disabled_at IS NULL AND m.tombstoned_at IS NULL AND m.id <> $1 ORDER BY m.id`, [owner]);
  const sources = (await tx.executeRaw<{ id: string }>('SELECT id FROM sources')).map(x => x.id);
  const readers: Limited['readers'] = [];
  for (const { id, name, labelled, groups } of members) {
    const identity = identityFor(id, groups), { satisfiedRuleIds } = await folderAccessFor(tx, identity);
    const others = [...await hiddenPersonalSources(tx, sources, id, false)];
    const reads = await count(`pages p JOIN sources x ON x.id = p.source_id WHERE ${LIMITED} AND p.deleted_at IS NULL AND ${readPolicyFragment('p', identity, true, satisfiedRuleIds)}
      ${labelled ? `AND ${labelledOnlyForSql('p', [identity], satisfiedRuleIds)}` : ''} AND NOT ${ownerOnlySourceSql('x.id')} AND x.id <> ALL($1::text[])`, [others]);
    if (reads || labelled) readers.push({ member: id, ...(name ? { name } : {}), pages: reads, ...(labelled ? { disabled: true as const } : {}) });
  }
  const isAny = all.pages || all.folder_rules || readers.length || await count(`pages p WHERE ${LIMITED}`);
  return isAny ? { ...all, readers } : null;
}

/** The same in words, for the owner to decide before anything moves. */
export function aboutLimited({ pages: there, folder_rules, readers }: Limited): string[] {
  const losing = readers.filter(r => r.pages), who = (r: Limited['readers'][number]) => (r.name && r.name !== r.member ? `${r.name} (${r.member})` : r.member);
  const disabled = readers.filter(r => r.disabled);
  return [
    `${pages(there)} here can be read only by certain readers${folder_rules ? `, and ${folder_rules === 1 ? '1 folder rule says' : `${folder_rules} folder rules say`} who reads what is in a folder` : ''}. The Rust engine knows open pages and private ones, nothing between.`,
    'So on it these pages are private, and so is what is saved in those folders: only you and your own agents read them there.',
    ...(losing.length ? ['Until you go back, these readers can\'t read them:', ...losing.slice(0, NAMED).map(r => `  ${who(r)}: ${pages(r.pages)}`), ...(losing.length > NAMED ? [`  and ${losing.length - NAMED} more: --json names them all.`] : [])] : ['Nobody but you can read them now either.']),
    ...(disabled.length ? [`${some(disabled.map(who))} may read only pages that name them, so the Rust engine doesn't let them in at all.`] : []),
    'gbrain engine back gives every page its readers back, and every folder its rule.',
  ];
}

function before(c: Change): Limit | null {
  const row = c.page?.kept?.postgres;
  if (!row) return null;
  const was = JSON.parse(row) as Raw;
  return { source: s(was.source_id), type: s(was.type), frontmatter: (was.frontmatter ?? {}) as Raw, rules: (was.folder_rule_ids ?? []) as string[] };
}
function limitOf(c: Change): Limit | null {
  const was = before(c);
  return was && (was.rules.length || 'readable_by' in was.frontmatter) ? was : null;
}
/** It was closed here by itself, and not only with a page that it was made from. */
export function wasClosedItself(c: Change): boolean {
  const was = before(c);
  return was !== null && (isPrivacyPrivatePage({ frontmatter: was.frontmatter }) || limitOf(c) !== null);
}
type Kind = Pick<Limit, 'type' | 'frontmatter'>;
/** Atoms, questions and concepts that gbrain wrote: private unless they say `world`. */
const isDerived = ({ type, frontmatter: f }: Kind) => ['atom', 'question'].includes(type) || (type === 'concept' && f.synthesized_by != null);
/** It can be hidden with the pages it was made from, whatever it says itself. */
export const isMadeFromOthers = (p: Kind) => isDerived(p) || 'derived_from' in p.frontmatter || (p.type === 'event' && s(p.frontmatter.captured_via).startsWith('life-chronicle:'));
const saidPrivate = (p: Kind) => isPrivacyDerivationPrivate(p) || (isDerived(p) && p.frontmatter.visibility !== 'world');

/**
 * A page as it comes back: one that was limited is private until the end, also if somebody opened it there, and has its list of readers in its file again.
 * A new one says itself that it is private: there it can be so only because of its folder.
 */
export function closedInFile(c: Change, isCopied: (id: number) => boolean): Change {
  const was = limitOf(c);
  if (!c.page || !c.current || (!was && (c.private !== true || isCopied(c.number)))) return c;
  const closed = { ...c, private: true, ...(was ? { limited: true as const } : {}) };
  if (typeof c.file !== 'string') return closed;
  const { frontmatter, type } = parseMarkdown(c.file);
  const text = 'visibility' in frontmatter && frontmatter.visibility !== 'private' ? spliceLabelLines(c.file, { set: { visibility: 'private' }, remove: [] })?.text ?? c.file : c.file;
  const isSaid = text !== c.file || isPrivacyDerivationPrivate({ type, frontmatter });
  const labels = { ...(isSaid ? {} : { visibility: 'private' }), ...(was && 'readable_by' in was.frontmatter ? { readable_by: was.frontmatter.readable_by } : {}) };
  return { ...closed, file: withStoredLabels(text, labels, isSaid ? frontmatter : { ...frontmatter, visibility: undefined }) ?? text };
}

/** The last step: everything is back, and each of those pages gets its former readers instead of the mark. `saveAgain` writes its file as the page says it now. */
export async function giveBack(engine: BrainEngine, reading: Reading, { changes, isCopied, refused, saveAgain }: { changes: () => AsyncIterable<Change>; isCopied: (id: number) => boolean; refused: ReadonlySet<string>; saveAgain: (page: Place) => Promise<void> }): Promise<Difference[]> {
  const notes: Difference[] = [], changed: string[] = [], added: Place[] = [];
  const stays = (name: string, how: string) => notes.push({ name, how, what: 'note' });
  for await (const c of changes()) {
    if (!c.page || !c.current) continue;
    const { source, slug } = c.page, name = nameOf(c.page), was = limitOf(c);
    if (!isCopied(c.number)) { if (c.private && !c.page.deleted_at) added.push({ id: c.number, source, slug }); continue; }
    const old = before(c);
    if (old && c.private && !saidPrivate(old) && isMadeFromOthers(old)) { stays(name, 'it was made from other pages. It was changed on the Rust engine and is private here now, for you alone'); continue; }
    if (!was) continue;
    if (c.private !== true) stays(name, 'it is open there, and here only its former readers read it');
    if (saidPrivate(was)) continue;
    const now = typeof c.file === 'string' ? parseMarkdown(c.file) : null;
    if (isMadeFromOthers(was) || (now && isMadeFromOthers(now))) { stays(name, 'it says that it was made from other pages now, so it is private here, for you alone'); continue; }
    if (refused.has(name)) { stays(name, 'only certain readers read it before. It is private here now, for you alone'); continue; }
    // Who was on its list could perhaps never read the source it came from.
    const isBack = was.source === source && await writeRows(engine, async tx => {
      const sealed = await sealedOf(tx, [c.number]);
      // A list that was changed there counts only if this brain has it so, and only for those who were on the old one.
      const list = now && 'readable_by' in now.frontmatter ? JSON.stringify(now.frontmatter.readable_by) : null;
      const done = await tx.executeRaw(`UPDATE pages p SET frontmatter = p.frontmatter - 'visibility' || $6::text::jsonb WHERE p.id = $1 AND (p.source_id, p.slug) = ($2, $3) AND COALESCE(p.folder_rule_ids, '{}') @> $4::text[]
        AND (NOT ($5::text::jsonb ? 'readable_by') OR p.page_readers <@ gbrain_access_readers($5::text::jsonb)) AND ($7::text IS NULL OR p.frontmatter->'readable_by' = $7::text::jsonb) RETURNING p.id`, [c.number, source, slug, was.rules, JSON.stringify(was.frontmatter), JSON.stringify('visibility' in was.frontmatter ? { visibility: was.frontmatter.visibility } : {}), list]);
      if (done.length) for (const page of sealed) await sealAgain(tx, page);
      return done.length > 0;
    });
    if (!isBack) { stays(name, 'only certain readers read it before. It has another place or other readers now, so it is private here, for you alone'); continue; }
    if (c.page.deleted_at) continue;
    await saveAgain({ id: c.number, source, slug });
    if (c.versions?.length) changed.push(name);
  }
  if (changed.length) stays(some(changed), `${changed.length === 1 ? 'its' : 'their'} text was changed on the Rust engine, where only you and your agents read it. Those who read ${changed.length === 1 ? 'it' : 'them'} before read the new text now`);
  const inFolder: string[] = [];
  for (let at = 0; at < added.length; at += 500) inFolder.push(...(await reading(tx => tx.executeRaw<{ source: string; slug: string }>(`SELECT p.source_id AS source, p.slug FROM pages p
    JOIN jsonb_to_recordset($1::text::jsonb) AS n(source text, slug text) ON (p.source_id, p.slug) = (n.source, n.slug) WHERE p.folder_rule_ids IS NOT NULL`, [JSON.stringify(added.slice(at, at + 500))]))).map(nameOf));
  if (inFolder.length) stays(some(inFolder), `${inFolder.length === 1 ? 'this page is new in a folder with a rule, and is' : 'these pages are new in folders with a rule, and are'} private too. To let the folder's readers in, take the line visibility: private out of ${inFolder.length === 1 ? 'it' : 'each'}`);
  return notes;
}
