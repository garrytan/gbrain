import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { BrainEngine } from '../engine.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { MOVE_WITHDRAWAL_SUBJECT_SQL } from '../facts/withdrawal-schema.ts';
import { opError } from '../ops/contract.ts';
import { readsCompleteSql } from '../access/reads-complete-sql.ts';
import { extractedFromPageSql } from '../facts/gone-page-facts.ts';
import { CONTEXT_NOTE_SEPARATOR } from '../facts/subject-infer.ts';
import { dropRekeyDuplicates } from '../facts/ontology-rekey.ts';
import { carryGuards } from '../repair/slug-spelling-guards.ts';
import { carryHoldsToPage } from '../write-gate-binding.ts';
import { withTrustKeep } from '../persistence/context.ts';

/**
 * Record `old -> new` in slug_aliases when a page is renamed, inside the
 * caller's transaction, so `[[old]]` links and `get_page old` keep resolving.
 * Aliases that named the old slug are repointed at the new one, and an alias
 * spelled like the new slug is dropped: a live page now owns that slug. A
 * brain whose schema predates slug_aliases (an early migration renaming
 * slugs) skips the alias inside a savepoint.
 *
 * GBRA-218: the same move is kept in slug_rename_history (v285), which only the
 * folder-rule lineage test reads: a derivative written against a slug its origin
 * once had stays under the origin's rules after another page takes that slug.
 * The dropped alias is kept there too, and rows that named the old slug follow
 * the page to the new one.
 */
export async function recordRenameAlias(
  tx: Pick<BrainEngine, 'transaction'>,
  sourceId: string,
  oldSlug: string,
  newSlug: string,
): Promise<void> {
  if (oldSlug === newSlug) return;
  try {
    await tx.transaction(async savepoint => {
      await savepoint.executeRaw(`INSERT INTO slug_rename_history (source_id, old_slug, new_slug)
        SELECT source_id, alias_slug, canonical_slug FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2
        ON CONFLICT DO NOTHING`, [sourceId, newSlug]);
      await savepoint.executeRaw(`DELETE FROM slug_rename_history h WHERE h.source_id = $1 AND h.new_slug = $2
        AND EXISTS (SELECT 1 FROM slug_rename_history o WHERE o.source_id = $1 AND o.old_slug = h.old_slug AND o.new_slug = $3)`, [sourceId, oldSlug, newSlug]);
      await savepoint.executeRaw('UPDATE slug_rename_history SET new_slug = $3 WHERE source_id = $1 AND new_slug = $2', [sourceId, oldSlug, newSlug]);
      await savepoint.executeRaw(`INSERT INTO slug_rename_history (source_id, old_slug, new_slug) VALUES ($1, $2, $3)
        ON CONFLICT DO NOTHING`, [sourceId, oldSlug, newSlug]);
    });
  } catch (error) {
    if (!isMissingSchemaObject(error, 'table', 'slug_rename_history') && !isMissingSchemaObject(error, 'table', 'slug_aliases')) throw error;
  }
  try {
    await tx.transaction(async savepoint => {
      await savepoint.executeRaw('DELETE FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2', [sourceId, newSlug]);
      await savepoint.executeRaw('UPDATE slug_aliases SET canonical_slug = $3 WHERE source_id = $1 AND canonical_slug = $2',
        [sourceId, oldSlug, newSlug]);
      await savepoint.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes)
        VALUES ($1, $2, $3, 'rename')
        ON CONFLICT (source_id, alias_slug) DO UPDATE SET canonical_slug = EXCLUDED.canonical_slug`,
      [sourceId, oldSlug, newSlug]);
    });
  } catch (error) {
    if (!isMissingSchemaObject(error, 'table', 'slug_aliases')) throw error;
  }
}

/**
 * #6865: records the slug a removed stray frontmatter `slug:` line declared as an alias of the page its path decides,
 * inside the caller's write (the content-repair publication). Only while no live page has that slug, and never over an
 * alias someone already set. A brain whose schema predates slug_aliases skips it inside a savepoint.
 */
export async function recordSlugLineAlias(tx: Pick<BrainEngine, 'transaction'>, sourceId: string, alias: string, canonical: string): Promise<void> {
  if (!alias || alias === canonical) return;
  try {
    await tx.transaction(async savepoint => {
      await savepoint.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes)
        SELECT $1::text, $2::text, $3::text, 'frontmatter_slug_line' WHERE NOT EXISTS (SELECT 1 FROM pages WHERE source_id=$1::text AND slug=$2::text AND deleted_at IS NULL)
        ON CONFLICT (source_id, alias_slug) DO NOTHING`, [sourceId, alias, canonical]);
    });
  } catch (error) {
    if (!isMissingSchemaObject(error, 'table', 'slug_aliases')) throw error;
  }
}

/**
 * Move the slug-keyed rows that belong to a renamed page (#5431): facts about
 * it (`entity_slug`), facts read from its `## Facts` fence
 * (`source_markdown_slug`), facts extracted from it and filed on no page (they
 * name it as the head of `context`), its free-text search aliases (`page_aliases`), and
 * its fact withdrawals (a forgotten claim stays forgotten), a copy of its purge
 * tombstones (a purged claim stays out; the old slug keeps its own), and the places the
 * secret store redactor recorded on it (GST-2988: the purge cascade and a backup
 * restore find a page's originals by slug). Runs inside the
 * caller's rename transaction. The new slug is free (the page UPDATE
 * succeeded), so fence rows or aliases still keyed to it belong to a purged
 * page and yield to the moved ones. A secret occurrence moves only when it is the renamed page's own (its
 * page_id is that page, or the stale row a fallback rename retires, or none): an occurrence another page holds under
 * an older slug stays with that page. The page's attachments (`files` rows bound to it by page_id, or to the stale
 * row a fallback rename retires) move too, so `file_list` finds them under the new slug. A row with no page_id stays:
 * nothing the database keeps proves which page it belonged to (a reused name, a purged page's scrubbed rename history). An ontology observation the new slug
 * already holds is dropped before its key moves (B-10, dropRekeyDuplicates).
 * A brain whose schema predates the facts or alias tables skips them inside a
 * savepoint.
 * #10003: the move re-keys facts and authors no text, so every fact it moves keeps its stored trust tier (the tier
 * trigger counts entity_slug and source_markdown_slug as content), whoever calls it.
 * `inDoubt`: the page at the new slug may be another one, so the facts filed on no page and the purge tombstones stay at the old slug.
 * `reusedName` (reusesName): only those facts stay.
 */
export async function moveSlugBindings(
  tx: Pick<BrainEngine, 'transaction' | 'executeRaw' | 'readTransactionSettings' | 'applyTransactionSettings'>,
  sourceId: string,
  oldSlug: string,
  newSlug: string,
  stays: { inDoubt?: boolean; reusedName?: boolean } = {},
): Promise<void> {
  if (oldSlug === newSlug) return;
  await withTrustKeep(tx, ['facts'], () => moveBindings(tx, sourceId, oldSlug, newSlug, stays));
}

async function moveBindings(tx: Pick<BrainEngine, 'transaction' | 'executeRaw'>, sourceId: string, oldSlug: string, newSlug: string, { inDoubt, reusedName }: { inDoubt?: boolean; reusedName?: boolean }): Promise<void> {
  await tx.executeRaw(MOVE_WITHDRAWAL_SUBJECT_SQL, [sourceId, oldSlug, newSlug]);
  type Savepoint = Pick<BrainEngine, 'executeRaw'>;
  const sql = (text: string) => (savepoint: Savepoint) => savepoint.executeRaw(text, [sourceId, oldSlug, newSlug]);
  const statements: Array<(savepoint: Savepoint) => Promise<unknown>> = [
    savepoint => dropRekeyDuplicates(savepoint, sourceId, { where: 'f.entity_slug = $2', entity: '$3::text', sms: 'f.source_markdown_slug', params: [oldSlug, newSlug] }),
    sql(`UPDATE facts SET entity_slug = $3 WHERE source_id = $1 AND entity_slug = $2`),
    sql(`DELETE FROM facts f WHERE f.source_id = $1 AND f.source_markdown_slug = $3 AND f.row_num IS NOT NULL
       AND EXISTS (SELECT 1 FROM facts o WHERE o.source_id = $1 AND o.source_markdown_slug = $2 AND o.row_num = f.row_num)`),
    savepoint => dropRekeyDuplicates(savepoint, sourceId, { where: 'f.source_markdown_slug = $2', entity: 'f.entity_slug', sms: '$3::text', params: [oldSlug, newSlug] }),
    sql(`UPDATE facts SET source_markdown_slug = $3 WHERE source_id = $1 AND source_markdown_slug = $2`),
    ...(inDoubt ? [] : [async (savepoint: Savepoint) => { if (!reusedName) await moveUnfiledFacts(savepoint, sourceId, oldSlug, newSlug); },
    async (savepoint: Savepoint) => {
      const [facts] = await savepoint.executeRaw<{ readable: boolean; behind: boolean }>(`SELECT ${readsCompleteSql(['facts'], '$1::text')} AS readable,
        EXISTS (SELECT 1 FROM facts f WHERE f.source_id = $1 AND (f.entity_slug = $2 OR f.source_markdown_slug = $2 OR (NOT $4::boolean AND ${UNFILED_FACT}))) AS behind`, [sourceId, oldSlug, newSlug, reusedName === true]);
      if (facts?.readable === false || facts?.behind) throw factsStayBehind(sourceId, oldSlug, newSlug);
    },
    (savepoint: Savepoint) => carryPurgeRecords(savepoint, sourceId, [[oldSlug, newSlug]])]),
    sql(`DELETE FROM page_aliases a WHERE a.source_id = $1 AND a.slug = $3
       AND EXISTS (SELECT 1 FROM page_aliases o WHERE o.source_id = $1 AND o.slug = $2 AND o.alias_norm = a.alias_norm AND o.origin = a.origin)`),
    sql(`UPDATE page_aliases SET slug = $3 WHERE source_id = $1 AND slug = $2`),
    sql(`UPDATE secret_store_occurrence SET slug = $3 WHERE source_id = $1 AND slug = $2 AND commit_sha IS NULL
       AND (page_id IS NULL OR page_id IN (SELECT id FROM pages WHERE source_id = $1 AND slug IN ($2, $3)))`),
    // The page's attachments bound by page_id (a row bound to another page never moves by slug).
    sql(`UPDATE files SET page_slug = $3 WHERE source_id = $1 AND page_slug = $2
       AND page_id IN (SELECT id FROM pages WHERE source_id = $1 AND slug IN ($2, $3))`),
  ];
  for (const statement of statements) {
    try {
      await tx.transaction(savepoint => statement(savepoint));
    } catch (error) {
      if (!isMissingSchemaObject(error, 'table', ['facts', 'page_aliases', 'secret_store_occurrence', 'files']) && !isMissingSchemaObject(error, 'column', ['dimension', 'value_hash'])) throw error;
    }
  }
}

/**
 * True when another page once had the old or the new name and moved on, or this login can't tell. A fact filed on no page may then
 * be that page's, so it stays with the name. Read before recordRenameAlias, which adds this rename and repoints earlier ones.
 */
export async function reusesName(tx: Pick<BrainEngine, 'transaction'>, sourceId: string, oldSlug: string, newSlug: string): Promise<boolean> {
  try {
    return await tx.transaction(async savepoint => (await savepoint.executeRaw<{ reused: boolean }>(`SELECT NOT ${readsCompleteSql(['slug_rename_history', 'slug_aliases'], '$1::text')}
      OR EXISTS (SELECT 1 FROM slug_rename_history WHERE source_id = $1 AND old_slug IN ($2, $3) AND new_slug <> $2)
      OR EXISTS (SELECT 1 FROM slug_aliases WHERE source_id = $1 AND alias_slug IN ($2, $3) AND canonical_slug <> $2) AS reused`, [sourceId, oldSlug, newSlug]))[0]?.reused !== false);
  } catch (error) { // silent-read-ok: without the rename record nobody can tell, so the facts stay where they are
    rethrowCapabilityRefusal(error);
    if (isMissingSchemaObject(error, 'table', ['slug_rename_history', 'slug_aliases'])) return true;
    throw error;
  }
}

/**
 * A fact extracted from the renamed page ($2, now $3 unless its row stays behind) and filed on no page. One older than the page
 * came from another page that had the name before, and stays there.
 */
const UNFILED_FACT = `(${extractedFromPageSql('f', '$2::text')} AND f.created_at >= COALESCE((SELECT p.created_at FROM pages p WHERE p.source_id = $1 AND p.slug = $2),
  (SELECT p.created_at FROM pages p WHERE p.source_id = $1 AND p.slug = $3)))`;

/** The facts extracted from the page and filed on no page name it as the head of `context`, which ends at the first separator. */
async function moveUnfiledFacts(tx: Pick<BrainEngine, 'executeRaw'>, sourceId: string, oldSlug: string, newSlug: string): Promise<void> {
  const own = `f.source_id = $1 AND ${UNFILED_FACT}`;
  // Only an image's slug keeps the separator of its file name: the facts would then read as another page's.
  if (newSlug.includes(CONTEXT_NOTE_SEPARATOR) && (await tx.executeRaw(`SELECT 1 FROM facts f WHERE ${own} LIMIT 1`, [sourceId, oldSlug, newSlug])).length) {
    throw opError('facts_left_behind', `Facts that came from ${oldSlug} in source ${sourceId} cannot follow it to ${newSlug}, because a name with "${CONTEXT_NOTE_SEPARATOR}" in it would file them under another page. Nothing was renamed.`,
      `Rename the file to a name without "${CONTEXT_NOTE_SEPARATOR}", then run the same command again.`);
  }
  await tx.executeRaw(`UPDATE facts f SET context = $3::text || substr(f.context, length($2::text) + 1) WHERE ${own}`, [sourceId, oldSlug, newSlug]);
}

const PURGE_LEDGERS = ['fact_purges', 'take_purges', 'page_purges'];

type SlugMove = readonly [oldSlug: string, newSlug: string];

/**
 * The old slugs of `moves` something was purged from; refused when this login cannot see every purge record. A schema from
 * before the ledgers has none of them and nothing to copy; one with only some of them is damaged, and is refused.
 */
export async function purgedSlugs(tx: Pick<BrainEngine, 'executeRaw'>, sourceId: string, moves: readonly SlugMove[]): Promise<Set<string>> {
  const [oldSlug, newSlug] = moves[0]!;
  try {
    const [ledgers] = await tx.executeRaw<{ absent: boolean; readable: boolean }>(`SELECT NOT EXISTS (SELECT 1 FROM pg_catalog.unnest(ARRAY['${PURGE_LEDGERS.join("','")}']::text[]) AS t(rel)
      WHERE pg_catalog.to_regclass('public.' || t.rel) IS NOT NULL) AS absent, ${readsCompleteSql(PURGE_LEDGERS, '$1::text')} AS readable`, [sourceId]);
    if (ledgers?.absent) return new Set();
    if (ledgers?.readable === false) throw purgesStayBehind(sourceId, oldSlug, newSlug);
    return new Set((await tx.executeRaw<{ subject: string }>(`SELECT subject FROM fact_purges WHERE source_id = $1 AND subject = ANY($2::text[])
      UNION SELECT subject FROM take_purges WHERE source_id = $1 AND subject = ANY($2::text[])`, [sourceId, moves.map(([slug]) => slug)])).map(row => row.subject));
  } catch (error) {
    throw (error as { code?: unknown } | null)?.code === '42501' ? purgesStayBehind(sourceId, oldSlug, newSlug) : error;
  }
}

/** Copies the purge records of each old slug to its new one; refused when this login cannot see or copy every one, or the database drops a copy. */
export async function carryPurgeRecords(tx: Pick<BrainEngine, 'executeRaw'>, sourceId: string, moves: readonly SlugMove[]): Promise<void> {
  const purged = await purgedSlugs(tx, sourceId, moves);
  let [oldSlug, newSlug] = moves[0]!;
  try {
    for ([oldSlug, newSlug] of moves) if (purged.has(oldSlug)) {
      await carryGuards(tx, sourceId, oldSlug, newSlug);
      const [lost] = await tx.executeRaw(`SELECT 1 FROM fact_purges o WHERE o.source_id = $1 AND o.subject = $2 AND NOT EXISTS (SELECT 1 FROM fact_purges n
          WHERE n.source_id = $1 AND n.subject = $3 AND n.visibility = o.visibility AND n.fact_hash = o.fact_hash)
        UNION ALL SELECT 1 FROM take_purges o WHERE o.source_id = $1 AND o.subject = $2 AND NOT EXISTS (SELECT 1 FROM take_purges n
          WHERE n.source_id = $1 AND n.subject = $3 AND n.claim_hash = o.claim_hash) LIMIT 1`, [sourceId, oldSlug, newSlug]);
      if (lost) throw purgesStayBehind(sourceId, oldSlug, newSlug);
    }
  } catch (error) {
    throw (error as { code?: unknown } | null)?.code === '42501' ? purgesStayBehind(sourceId, oldSlug, newSlug) : error;
  }
}

/** A purge record this login cannot see would stay on the old slug, and the purged text could be saved again under the new one. */
const purgesStayBehind = (sourceId: string, oldSlug: string, newSlug: string) => opError('facts_left_behind',
  `The purge records of ${oldSlug} in source ${sourceId} may not follow it to ${newSlug}, because a table that holds them is missing, or this database login cannot read and copy all of them. Nothing was renamed. Run the same command as the owner of the database tables.`,
  'Run the same command again with a database login that owns the brain\'s tables.');

/** The rename failed because of this login's rights or a missing table: it has to be retried, never replaced by an import at the new name. */
export const leavesBehind = (error: unknown): boolean => ['facts_left_behind', '42501', '42P01'].includes((error as { code?: string } | null)?.code ?? '');

/** A row that names the page by slug has to follow it to its new slug. */
export const factsStayBehind = (sourceId: string, oldSlug: string, newSlug: string) => opError('facts_left_behind',
  `What was derived from ${oldSlug} in source ${sourceId} may not follow it to ${newSlug}, because this database login cannot read and change every fact. Nothing was renamed. Run the same command as the owner of the database tables.`,
  'Run the same command again with a database login that owns the brain\'s tables.');

/**
 * Move the page-id-keyed rows of a page whose rename fell back to add
 * semantics (#5431) onto the row that materialized at the destination, before
 * the stale row is soft-deleted: edges where it is the source, target or
 * origin, its timeline entries, its version history and its secret store
 * occurrences (the purge cascade finds a page's originals by page id), its attachments (page id and slug) and its quarantine holds
 * (`carryHoldsToPage`: a hold that differs from one the surviving page already has is kept and marked, never dropped).
 * Rows the surviving page already holds under the same unique key (`links` composite key,
 * timeline dedup indexes) are dropped from the stale side, never duplicated.
 * Runs inside the caller's transaction and is idempotent.
 */
export async function movePageIdReferences(
  tx: Pick<BrainEngine, 'executeRaw'>,
  fromPageId: number,
  toPageId: number,
): Promise<void> {
  if (fromPageId === toPageId) return;
  const statements: Array<[string, unknown[]]> = [
    [`DELETE FROM links s WHERE s.from_page_id = $1 AND EXISTS (SELECT 1 FROM links o WHERE o.from_page_id = $2 AND o.to_page_id = s.to_page_id
        AND o.link_type = s.link_type AND o.link_source IS NOT DISTINCT FROM s.link_source AND o.origin_page_id IS NOT DISTINCT FROM s.origin_page_id)`, [fromPageId, toPageId]],
    [`UPDATE links SET from_page_id = $2 WHERE from_page_id = $1`, [fromPageId, toPageId]],
    [`DELETE FROM links s WHERE s.to_page_id = $1 AND EXISTS (SELECT 1 FROM links o WHERE o.to_page_id = $2 AND o.from_page_id = s.from_page_id
        AND o.link_type = s.link_type AND o.link_source IS NOT DISTINCT FROM s.link_source AND o.origin_page_id IS NOT DISTINCT FROM s.origin_page_id)`, [fromPageId, toPageId]],
    [`UPDATE links SET to_page_id = $2 WHERE to_page_id = $1`, [fromPageId, toPageId]],
    [`DELETE FROM links s WHERE s.origin_page_id = $1 AND EXISTS (SELECT 1 FROM links o WHERE o.origin_page_id = $2 AND o.from_page_id = s.from_page_id
        AND o.to_page_id = s.to_page_id AND o.link_type = s.link_type AND o.link_source IS NOT DISTINCT FROM s.link_source)`, [fromPageId, toPageId]],
    [`UPDATE links SET origin_page_id = $2 WHERE origin_page_id = $1`, [fromPageId, toPageId]],
    [`DELETE FROM timeline_entries s WHERE s.page_id = $1 AND EXISTS (SELECT 1 FROM timeline_entries o WHERE o.page_id = $2 AND o.date = s.date
        AND md5(o.summary) = md5(s.summary) AND o.source = s.source)`, [fromPageId, toPageId]],
    [`UPDATE timeline_entries SET page_id = $2 WHERE page_id = $1`, [fromPageId, toPageId]],
    [`DELETE FROM timeline_entries s WHERE s.event_page_id = $1 AND EXISTS (SELECT 1 FROM timeline_entries o WHERE o.event_page_id = $2 AND o.date = s.date)`, [fromPageId, toPageId]],
    [`UPDATE timeline_entries SET event_page_id = $2 WHERE event_page_id = $1`, [fromPageId, toPageId]],
    [`UPDATE page_versions SET page_id = $2 WHERE page_id = $1`, [fromPageId, toPageId]],
    [`UPDATE secret_store_occurrence SET page_id = $2 WHERE page_id = $1`, [fromPageId, toPageId]],
    // Attachments: the surviving page owns them now (a purge of the retired row must not take them), under its slug.
    [`UPDATE files SET page_id = $2, page_slug = (SELECT slug FROM pages WHERE id = $2) WHERE page_id = $1`, [fromPageId, toPageId]],
  ];
  for (const [sql, params] of statements) await tx.executeRaw(sql, params);
  await carryHoldsToPage(tx, fromPageId, toPageId);
}
