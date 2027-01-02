/**
 * What has changed in a Postgres brain since a copy of it was made, so that saves can go on meanwhile. Postgres names each version of a row by its place
 * and by the transaction that wrote it, so a hash of both, of all rows that a page is sent with, says whether the page would be sent differently now.
 * What isn't in one of those rows, such as whether a reader rule closes the page, or the name of a page that a link goes to, is hashed with them.
 */
import type { BrainEngine } from '../engine.ts';
import { resolveReadEligibility, type ReadEligibility } from '../eligibility/policy.ts';
import { projectionEligibleSql, rederiveHiddenSql } from '../eligibility/sql.ts';
import { factOriginAllowedInSourceSql } from '../access/member-facts.ts';
import { endedWithoutInputSql } from '../facts/private-fact-pages.ts';
import { openLinkSql, readHonorAliases, ownerOnlyTakeAllowedSql, ownerOnlyTimelineAllowedSql, privateTimelineEventFilterFragment } from '../search/private-visibility.ts';
import { safeChunksFilter, servedTextProjectionFilter } from '../search/safe-chunks.ts';
import { VERSION } from '../../version.ts';
import { sha256 } from '../persistence/digest.ts';
import type { OwnCheckouts } from './own-checkouts.ts';
import { type Only, factShown, madeFromOthers, mayOpen, openFact, openPage, openVersion, pageShown, ROWS_OF_PAGE, WITH_ROW, type Survey } from './read-postgres.ts';
import { KEPT_WITH_PAGE } from './tables.ts';

/** One hash for each page and each fact, by its number in the copy, in ascending order. */
export interface Hashes { ids: Float64Array; hashes: BigUint64Array }
const AT_ONCE = 10_000;
const openEntry = () => `(${privateTimelineEventFilterFragment('t')}${ownerOnlyTimelineAllowedSql('t')})`;
const openTake = () => `(t.holder = 'world'${ownerOnlyTakeAllowedSql('t')})`;

const seedOf = (seen: Survey, policy: ReadEligibility, honorsAliases: boolean) =>
  BigInt.asIntN(64, BigInt(`0x${sha256(JSON.stringify([VERSION, policy, honorsAliases, seen.column, seen.limitedAsPrivate])).slice(0, 16)}`));

function statement(seen: Survey, policy: ReadEligibility, seed: bigint): string {
  const flag = (sql: string) => `COALESCE((${sql})::text, '-')`;
  const hash = (tag: string, row: string, ...more: string[]) => `hashtextextended(concat_ws('|', '${tag}', ${row}.ctid::text, ${row}.xmin::text${more.map(m => `, ${m}`).join('')}), ${seed}::bigint)`;
  const has = (table: string) => seen.rows.has(table);
  const parts = [
    `SELECT p.id::bigint AS unit, ${hash('page', 'p', flag(pageShown(policy)), flag(openPage('p')), flag(mayOpen()), flag(safeChunksFilter('p')), flag(servedTextProjectionFilter('p')), flag('p.source_id = ANY($1::text[])'))} AS h FROM pages p`,
    // chunk-visibility-ok: no text is read, only which version of the row is there
    `SELECT cc.page_id, ${hash('chunk', 'cc')} FROM content_chunks cc`,
    `SELECT m.page_id, ${hash('piece', 'm', flag('x.ctid'), flag('x.xmin'))} FROM page_body_manifest m LEFT JOIN page_segment_texts x ON (x.source_id, x.sha256) = (m.source_id, m.sha256)`,
    `SELECT v.page_id, ${hash('version', 'v', flag(openVersion()), flag(seen.closedVersion ?? 'false'))} FROM page_versions v`,
    `SELECT l.from_page_id, ${hash('link', 'l', flag(openLinkSql('l')))} FROM links l`,
    // Its words are for the owner alone while the page that it goes to is hidden.
    `SELECT l.from_page_id, ${hash('to a hidden page', 'l')} FROM unseen JOIN links l ON l.to_page_id = unseen.id`,
    `SELECT t.page_id, ${hash('entry', 't', flag(openEntry()), flag(projectionEligibleSql('timeline_entries', 't', policy)))} FROM timeline_entries t`,
    `SELECT t.page_id, ${hash('take', 't', flag(openTake()), flag(projectionEligibleSql('takes', 't', policy)))} FROM takes t`,
    ...Object.entries(KEPT_WITH_PAGE).flatMap(([table, on]) => (has(table) ? [`SELECT p.id, ${hash(table, 't')} FROM ${table} t JOIN pages p ON ${on.page}`] : [])),
    ...Object.entries(WITH_ROW).flatMap(([table, on]) => (has(table) ? [
      ...Object.entries(ROWS_OF_PAGE).map(([of, page]) => `SELECT ${page}, ${hash(`${table} ${of}`, 't')} FROM ${of} r JOIN ${table} t ON t.${on.table} = '${of}' AND t.${on.id} = r.id::text`),
      `SELECT ${seen.factsAfter} + r.id, ${hash(`${table} fact`, 't')} FROM facts r JOIN ${table} t ON t.${on.table} = 'facts' AND t.${on.id} = r.id::text`,
    ] : [])),
    ...['fact_withdrawals', 'fact_purges'].filter(has).flatMap(table => [
      `SELECT p.id, ${hash(table, 't')} FROM ${table} t JOIN pages p ON (p.source_id, p.slug) = (t.source_id, t.subject)`,
      // One for a whole source strikes a row on any page of it.
      `SELECT p.id, t.h FROM (SELECT source_id, bit_xor(${hash(table, 'w')}) AS h FROM ${table} w WHERE w.subject = '*' GROUP BY 1) t JOIN pages p ON p.source_id = t.source_id
        WHERE p.body_storage = 'segmented' OR p.compiled_truth LIKE '%gbrain:facts:begin%' OR p.timeline LIKE '%gbrain:facts:begin%'`,
    ]),
    ...(has('slug_rename_history') ? [`SELECT id, hashtextextended(concat_ws('|', 'was', slug), ${seed}::bigint) FROM (WITH RECURSIVE was AS (
        SELECT p.id, p.source_id, h.old_slug AS slug FROM slug_rename_history h JOIN pages p ON (h.source_id, h.new_slug) = (p.source_id, p.slug)
        UNION SELECT w.id, w.source_id, h.old_slug FROM was w JOIN slug_rename_history h ON (h.source_id, h.new_slug) = (w.source_id, w.slug)
          WHERE NOT EXISTS (SELECT 1 FROM pages o WHERE (o.source_id, o.slug) = (w.source_id, w.slug)))
      SELECT id, slug FROM was) names`] : []),
    ...(has('facts') ? [`SELECT u.unit, f.h FROM (SELECT f.id, pg.id AS page, hashtextextended(concat_ws('|', f.h, ${flag('pg.id')}, ${flag('ab.id')}, ${flag('r.shown')}), ${seed}::bigint) AS h
        FROM those f LEFT JOIN pages pg ON (pg.source_id, pg.slug) = (f.source_id, f.source_markdown_slug) LEFT JOIN pages ab ON (ab.source_id, ab.slug) = (f.source_id, f.entity_slug) LEFT JOIN those r ON r.id = f.superseded_by) f
      CROSS JOIN LATERAL (VALUES (${seen.factsAfter} + f.id), (f.page::bigint)) u(unit) WHERE u.unit IS NOT NULL`] : []),
  ];
  // A row of a page's text is held back by a fact with its words, which can begin when a page it was made from goes, or when its time is over.
  const holds = ['f.valid_until > now()', endedWithoutInputSql('f', 'true'), projectionEligibleSql('facts', 'f', undefined), `f.visibility = 'world' AND ${factOriginAllowedInSourceSql('f', { requireUnrestrictedEntity: true })}`];
  const unseen = `unseen AS MATERIALIZED (SELECT p.id FROM pages p WHERE (${rederiveHiddenSql('pages', 'p')}) IS NOT TRUE)`;
  const those = `those AS MATERIALIZED (SELECT f.id, f.source_id, f.source_markdown_slug, f.entity_slug, f.superseded_by, ${factShown(policy)} AS shown, ${hash('fact', 'f', flag(openFact(policy)), flag(factShown(policy)), flag('f.source_id = ANY($1::text[])'), ...holds.map(flag))} AS h FROM facts f)`;
  return `WITH ${has('facts') ? `${those}, ` : ''}${unseen} SELECT encode(string_agg(int8send(unit) || int8send(h), ''::bytea ORDER BY unit), 'hex') AS some
    FROM (SELECT unit, bit_xor(h) AS h FROM (${parts.join('\n UNION ALL ')}) every GROUP BY unit) units GROUP BY unit / ${AT_ONCE} ORDER BY unit / ${AT_ONCE}`;
}

/** How many entries, takes and links the copy keeps beside a page that is open or closed only with another, because Postgres shows them only to the owner or to nobody, and how many older versions. */
export async function countBeside(tx: BrainEngine, seen: Survey, closed: readonly string[]): Promise<{ entries: number; takes: number; links: number; versions: number }> {
  const policy = await resolveReadEligibility({ engine: tx });
  type Row = { kind: 'entries' | 'takes' | 'links'; page: number | null; n: string };
  // Those of a page that isn't open have its number: they count if it's closed only with another.
  const beside = (kind: Row['kind'], from: string, open: string, eligible: string) => `SELECT '${kind}' AS kind, CASE WHEN h.is_eligible AND NOT h.is_open THEN h.page END AS page, count(*)::text AS n
    FROM (SELECT p.id AS page, ${openPage('p')} IS TRUE AS is_open, ${eligible} IS TRUE AS is_eligible, (${open} OR p.source_id = ANY($1::text[]) OR (p.frontmatter->>'visibility' IS NOT DISTINCT FROM 'private')) IS TRUE AS is_shown FROM ${from}) h
    WHERE NOT (h.is_eligible AND h.is_shown) GROUP BY 1, 2`;
  const rows = await tx.executeRaw<Row>([
    beside('entries', 'timeline_entries t JOIN pages p ON p.id = t.page_id', openEntry(), projectionEligibleSql('timeline_entries', 't', policy)),
    beside('takes', 'takes t JOIN pages p ON p.id = t.page_id', openTake(), projectionEligibleSql('takes', 't', policy)),
    beside('links', 'links l JOIN pages p ON p.id = l.from_page_id', openLinkSql('l'), 'true'),
  ].join(' UNION ALL '), [closed]);
  const madeFrom = await madeFromOthers(tx, [...new Set(rows.flatMap(r => (r.page === null ? [] : [Number(r.page)])))]);
  const count = (kind: Row['kind']) => rows.filter(r => r.kind === kind && (r.page === null || madeFrom.has(Number(r.page)))).reduce((sum, r) => sum + Number(r.n), 0);
  const [older] = seen.closedVersion ? await tx.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM page_versions v WHERE ${seen.closedVersion}`) : [];
  return { entries: count('entries'), takes: count('takes'), links: count('links'), versions: Number(older?.n ?? 0) };
}

/** The hashes of all that is there. `closed` are the sources that only the brain's owner reads. */
export async function hashesOf(tx: BrainEngine, seen: Survey, closed: readonly string[]): Promise<Hashes> {
  const policy = await resolveReadEligibility({ engine: tx });
  const rows = await tx.executeRaw<{ some: string }>(statement(seen, policy, seedOf(seen, policy, await readHonorAliases(tx))), [closed]);
  const total = rows.reduce((sum, r) => sum + r.some.length / 32, 0);
  const all: Hashes = { ids: new Float64Array(total), hashes: new BigUint64Array(total) };
  let at = 0;
  for (const { some } of rows) {
    const bytes = Buffer.from(some, 'hex');
    for (let i = 0; i < bytes.length; i += 16, at++) { all.ids[at] = Number(bytes.readBigInt64BE(i)); all.hashes[at] = bytes.readBigUInt64BE(i + 8); }
  }
  return all;
}

/** The same, but where a page of somebody's own repository is in it, and what Git has there, counts too. */
export function withFiles(rows: Hashes, own: OwnCheckouts): Hashes {
  const all: Hashes = { ids: rows.ids, hashes: rows.hashes.slice() };
  for (let at = 0; at < all.ids.length; at++) {
    const page = own.pages.get(all.ids[at]!);
    if (page) all.hashes[at] = all.hashes[at]! ^ BigInt(Bun.hash(`${page.path}\0${page.how}\0${page.blob?.oid ?? ''}${page.waits ? '\0waits' : ''}`));
  }
  return all;
}

/** What is in `now` and not the same in `then`, and what isn't in `now` any more. */
export function differencesOf(then: Hashes, now: Hashes): { changed: number[]; gone: number[] } {
  const changed: number[] = [], gone: number[] = [];
  let a = 0, b = 0;
  while (a < then.ids.length || b < now.ids.length) {
    const x = then.ids[a] ?? Infinity, y = now.ids[b] ?? Infinity;
    if (x < y) { gone.push(x); a++; } else if (y < x) { changed.push(y); b++; } else { if (then.hashes[a] !== now.hashes[b]) changed.push(y); a++; b++; }
  }
  return { changed, gone };
}

/**
 * What a copy has that was stopped after `last` and went on: up to there as it was then, and the rest as it is now. What came or changed meanwhile has no
 * hash, so it's sent once more: it can have the name of a page that was here before it.
 */
export function joinedAt(then: Hashes, now: Hashes, last: number): Hashes {
  const old = then.ids.findLastIndex(id => id <= last) + 1, next = now.ids.findLastIndex(id => id <= last) + 1;
  const all: Hashes = { ids: new Float64Array(old + now.ids.length - next), hashes: new BigUint64Array(old + now.ids.length - next) };
  for (const key of ['ids', 'hashes'] as const) { all[key].set(then[key].subarray(0, old) as never); all[key].set(now[key].subarray(next) as never, old); }
  for (const id of differencesOf(then, now).changed) if (id > last) all.hashes[placeInOrder(all.ids, id)!] = 0n;
  return all;
}
/** Where this number is in the list, or null. */
export function placeInOrder(ids: Float64Array, id: number): number | null {
  let from = 0, to = ids.length;
  while (from < to) { const at = (from + to) >> 1; if (ids[at]! < id) from = at + 1; else to = at; }
  return ids[from] === id ? from : null;
}

/** What has to be sent again so that all of `changed` is there as it is now: also pages with a link from the text of a changed one, since that text says who may read the link's words, the page of a changed fact, since its file says whether the fact is in it, and every fact on such a page. */
export async function toSend(tx: BrainEngine, seen: Survey, changed: readonly number[]): Promise<Only> {
  const pages = new Set(changed.filter(id => id <= seen.factsAfter)), facts = new Set(changed.filter(id => id > seen.factsAfter).map(id => id - seen.factsAfter));
  const add = async (to: Set<number>, of: number[], sql: string) => {
    for (let at = 0; at < of.length; at += AT_ONCE) for (const { id } of await tx.executeRaw<{ id: string }>(sql, [of.slice(at, at + AT_ONCE)])) to.add(Number(id));
  };
  await add(pages, [...facts], 'SELECT p.id::text AS id FROM facts f JOIN pages p ON (p.source_id, p.slug) = (f.source_id, f.source_markdown_slug) WHERE f.id = ANY($1::bigint[])');
  await add(pages, [...pages], 'SELECT DISTINCT from_page_id::text AS id FROM links WHERE origin_page_id = ANY($1::int[])');
  await add(facts, [...pages], 'SELECT f.id::text AS id FROM pages p JOIN facts f ON (f.source_id, f.source_markdown_slug) = (p.source_id, p.slug) WHERE p.id = ANY($1::int[])');
  const sorted = (all: Set<number>) => [...all].sort((a, b) => a - b);
  return { pages: sorted(pages), facts: sorted(facts) };
}
