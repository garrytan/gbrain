/**
 * A page-extraction fact filed on no page names its page only in the head of its `context` (facts/gone-page-facts.ts
 * extractedFromPageSql) and in the `put_page:` or `sync:` session that wrote it. A rename leaves both alone and readers
 * follow it through `slug_aliases` and `slug_rename_history`. That ends when the page steps aside for another one or is
 * erased, so the facts take the page's present name first. They take it only then, because the records of the new name say
 * nothing about a fact from before the page had it.
 *
 * Who a fact belongs to is read from the rename records, and those can't always tell: they keep the first time a page left
 * a name (`slug_rename_history`; the alias of a rename can hold a later one), and a purge takes the purged page's records.
 * An erase can't be undone, so a fact goes with a page that is erased only when no other page is known to have had the
 * name. In every other case it stays where it is, and becomes the owner's when the page is private or limited, unless the
 * records show that another page had the name when the fact was written.
 */
import type { BrainEngine } from '../engine.ts';
import { extractedFromPageSql } from '../facts/gone-page-facts.ts';
import { notWithdrawnFactSql } from '../facts/withdrawal-join-sql.ts';
import { withdrawalCoversFactSql } from '../access/member-facts.ts';
import { privatePagesFilterFragment } from '../search/private-visibility.ts';
import { withTrustKeep } from './context.ts';
import { LIMITED_SQL } from './kept-pages.ts';
import { isMissingSchemaObject } from '../utils.ts';

const RENAMES = `(SELECT source_id, old_slug, new_slug, created_at AS at FROM slug_rename_history
  UNION ALL SELECT source_id, alias_slug, canonical_slug, created_at FROM slug_aliases a WHERE a.notes = 'rename'
    AND NOT EXISTS (SELECT 1 FROM slug_rename_history h WHERE h.source_id = a.source_id AND h.old_slug = a.alias_slug AND h.new_slug = a.canonical_slug AND h.created_at >= a.created_at))`;
const carry = (from: string, to: string) => `UPDATE facts f SET context = ${to} || substr(f.context, length(${from}) + 1),
  source_session = CASE WHEN f.source_session IN ('put_page:' || ${from}, 'sync:' || ${from}) THEN split_part(f.source_session, ':', 1) || ':' || ${to} ELSE f.source_session END`;
const older = (slug: string) => `EXISTS (SELECT 1 FROM pages c WHERE c.source_id = f.source_id AND c.slug = ${slug} AND c.created_at <= f.created_at)`;
const record = (which: string) => `EXISTS (SELECT 1 FROM ${RENAMES} e WHERE e.source_id = f.source_id AND ${which})`;
/** A page came back to `name`, or one that had it was purged. */
const hadTwice = (name: string) => record(`e.old_slug = ${name} AND e.new_slug = ${name}`);
const arrived = (name: string) => `e.new_slug = ${name} AND e.old_slug <> ${name}`;
/** The page now at `now` is the only one known to have had `name`, which leads to `led`, when fact `f` was written. */
const only = (name: string, now: string, led: string) => `${older(now)} AND NOT ${hadTwice(name)} AND NOT ${record(`e.old_slug = ${name} AND e.new_slug <> ${led}`)}`;
const fromName = () => `f.source_id = r.source_id AND ${extractedFromPageSql('f', 'r.old_slug')} AND r.old_slug <> r.new_slug`;

// Built when asked for: two modules this one takes SQL from can still be loading when it loads.
const claimSql = () => `${carry('r.old_slug', 'COALESCE($3::text, r.new_slug)')}
  FROM (SELECT DISTINCT source_id, old_slug, new_slug FROM ${RENAMES} d) r WHERE r.source_id = $1 AND r.new_slug = ANY($2::text[]) AND ${fromName()}
    AND ${only('r.old_slug', 'COALESCE($3::text, r.new_slug)', 'r.new_slug')} AND NOT ${record(arrived('r.old_slug'))} AND NOT ${older('r.old_slug')}
  RETURNING f.id, r.old_slug, r.new_slug`;

const CLOSE = "UPDATE facts f SET visibility = 'private'";
const mayClose = () => `(NOT ${privatePagesFilterFragment('p')} OR ${LIMITED_SQL}) AND f.source_id = p.source_id AND f.visibility <> 'private'`;
/** Another page left the name `old` after fact `f` was written and before `left`, when page `led` first did, so that other page had it. */
const heldByEarlier = (old: string, led: string, left: string) => record(`e.old_slug = ${old} AND e.new_slug NOT IN (${old}, ${led}) AND e.at >= f.created_at AND e.at < ${left}`);
/**
 * Page `p` had left the name before fact `f` was written, and a page that took it since had it then: it was new or came
 * from elsewhere, has the name now or left it later, and is neither back from a deletion nor joined by another page since.
 */
const HELD_BY_LATER = `r.at <= f.created_at AND EXISTS (SELECT 1 FROM pages q CROSS JOIN LATERAL (SELECT 'infinity'::timestamptz AS at WHERE q.slug = r.old_slug
    UNION ALL SELECT e.at FROM ${RENAMES} e WHERE e.source_id = q.source_id AND e.old_slug = r.old_slug AND e.new_slug = q.slug AND e.at >= f.created_at) gone
  WHERE q.source_id = f.source_id AND q.id <> p.id AND q.deleted_at IS NULL
    AND (q.created_at BETWEEN r.at AND f.created_at OR ${record('e.new_slug = q.slug AND e.old_slug <> r.old_slug AND e.at BETWEEN r.at AND f.created_at')})
    AND NOT ${record('e.new_slug = q.slug AND e.old_slug NOT IN (r.old_slug, q.slug) AND e.at > f.created_at AND e.at < gone.at')}
    AND NOT EXISTS (SELECT 1 FROM page_versions v WHERE v.page_id = q.id AND v.is_deleted AND v.snapshot_at >= f.created_at))`;
/** The facts under names that page `p`, now or until now at `named`, had before, unless the records show another page there when they were written. */
const leftInDoubt = (named: string) => `${CLOSE} FROM pages p, (SELECT source_id, old_slug, new_slug, min(at) AS at FROM ${RENAMES} d GROUP BY source_id, old_slug, new_slug) r
  WHERE ${mayClose()} AND r.source_id = p.source_id AND r.new_slug = ${named} AND ${fromName()} AND NOT ${heldByEarlier('r.old_slug', 'r.new_slug', 'r.at')} AND NOT (${HELD_BY_LATER})`;

type FactTx = Pick<BrainEngine, 'executeRaw' | 'transaction' | 'readTransactionSettings' | 'applyTransactionSettings'>;
const carryFacts = async <T>(tx: FactTx, sql: string, params: unknown[]): Promise<T[]> => {
  try {
    return await withTrustKeep(tx, ['facts'], () => tx.transaction(savepoint => savepoint.executeRaw<T>(sql, params)));
  } catch (error) {
    if (!isMissingSchemaObject(error, 'table', ['facts', 'slug_aliases', 'slug_rename_history'])) throw error;
    return [];
  }
};

export interface ClaimedFact { id: number; old_slug: string; new_slug: string }

/** Right before the pages now at `slugs` are erased, the facts they left under names they had before take the present one. */
export async function claimContextFacts(tx: FactTx, sourceId: string, slugs: readonly string[]): Promise<ClaimedFact[]> {
  return slugs.length ? await carryFacts<ClaimedFact>(tx, claimSql(), [sourceId, [...slugs], null]) : [];
}

/** The page stays after all, so its facts go back under the names they had. */
export async function returnContextFacts(tx: FactTx, claimed: readonly ClaimedFact[]): Promise<void> {
  if (claimed.length) await carryFacts(tx, `${carry('c.new_slug', 'c.old_slug')} FROM unnest($1::bigint[], $2::text[], $3::text[]) AS c(id, old_slug, new_slug) WHERE f.id = c.id`,
    [claimed.map(fact => Number(fact.id)), claimed.map(fact => fact.old_slug), claimed.map(fact => fact.new_slug)]);
}

/**
 * The page that has the name `slug` leaves it to go on at `to`: its own row, or another one that takes its place. The facts
 * written under that name go along. Runs before the move is on record; the page is at `at` now.
 */
async function leaveName(tx: FactTx, sourceId: string, slug: string, to: string, at: string): Promise<void> {
  const params = [sourceId, slug, to, at], here = `f.source_id = $1 AND ${extractedFromPageSql('f', '$2::text')} AND $3::text = $3::text`;
  await carryFacts(tx, `${carry('$2::text', '$3::text')} WHERE ${here} AND ${only('$2::text', '$4::text', '$2::text')}`, params);
  await carryFacts(tx, `${CLOSE} FROM pages p WHERE p.source_id = $1 AND p.slug = $4::text AND ${mayClose()} AND ${here}
    AND NOT ${heldByEarlier('$2::text', '$2::text', `COALESCE((SELECT min(b.at) FROM ${RENAMES} b WHERE b.source_id = f.source_id AND b.old_slug = $2::text AND b.new_slug = $2::text), 'infinity')`)}`, params);
}

/** Every fact of the deleted page that just went from `slug` to `aside` goes along, whatever name it was written under. Runs before that move is on record. */
export async function setAsideContextFacts(tx: FactTx, sourceId: string, slug: string, aside: string): Promise<void> {
  await leaveName(tx, sourceId, slug, aside, aside);
  await carryFacts(tx, claimSql(), [sourceId, [slug], aside]);
  await carryFacts(tx, `${leftInDoubt('$2::text')} AND p.source_id = $1 AND p.slug = $3::text`, [sourceId, slug, aside]);
  // Not every caller records this move, and a later erase of an older page of that name must know that this one had it. No redirect leads to a deleted page's new name.
  await carryFacts(tx, 'INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [sourceId, slug, aside]);
}

/** The page at `slug` goes on as another page's row, whose own dates say nothing about these facts. Runs before the move is on record. */
export async function carryContextFacts(tx: FactTx, sourceId: string, slug: string, to: string): Promise<void> {
  await leaveName(tx, sourceId, slug, to, slug);
  await carryFacts(tx, `${leftInDoubt('p.slug')} AND p.source_id = $1 AND p.slug = $2::text`, [sourceId, slug]);
}

/**
 * With the pages `ids`, which are about to be erased, goes what tells who may read the facts they may have left behind.
 * Those of a private or limited page become the owner's.
 */
export async function closeDoubtfulFacts(tx: FactTx, ids: readonly number[]): Promise<void> {
  if (ids.length) await carryFacts(tx, `${leftInDoubt('p.slug')} AND p.id = ANY($1::int[])`, [[...ids]]);
}

/** Right before the deleted pages `ids` are erased: the expired facts an erase leaves behind keep the page's own setting. */
export async function closeFactsOfClosedPages(tx: FactTx, ids: readonly number[]): Promise<void> {
  if (!ids.length) return;
  const closed = `FROM pages p WHERE p.id = ANY($1::int[]) AND p.source_id = f.source_id AND ${mayClose()}
    AND ${notWithdrawnFactSql({ subjectSql: withdrawalCoversFactSql('w', 'f'), keyMatch: 'equal' })}`;
  await carryFacts(tx, `UPDATE facts f SET visibility = 'private' ${closed} AND f.source_markdown_slug = p.slug`, [[...ids]]);
  await carryFacts(tx, `UPDATE facts f SET visibility = 'private' ${closed} AND ${extractedFromPageSql('f', 'p.slug')}`, [[...ids]]);
  await closeDoubtfulFacts(tx, ids);
}
