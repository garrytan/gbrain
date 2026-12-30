import type { BrainEngine } from '../engine.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { SETTLE_LINKS_SQL } from '../closed-mark.ts';
import { MOVE_WITHDRAWAL_SUBJECT_SQL } from '../facts/withdrawal-schema.ts';
import { dropRekeyDuplicates } from '../facts/ontology-rekey.ts';
import { moveChronicleGenerations, moveChronicleLedgerSlug } from '../engine-sql/rename-derived-bindings.ts';
import { carryHoldsToPage } from '../write-gate-binding.ts';
import { withTrustKeep } from '../persistence/context.ts';
import { keepFactReadersWithoutLinks, purgedSlug } from '../facts/gone-page-readers.ts';
import { settlePageFacts } from './page-facts.ts';
import { movePageRows, type ProvisionalPage } from '../engine-sql/page-move.ts';

export { purgedSlug };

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
      await savepoint.executeRaw(`INSERT INTO slug_rename_history (source_id, old_slug, new_slug, created_at)
        SELECT source_id, alias_slug, canonical_slug, created_at FROM slug_aliases WHERE source_id = $1 AND alias_slug = $2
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
 * (`source_markdown_slug`), its free-text search aliases (`page_aliases`), and
 * its fact withdrawals (a forgotten claim stays forgotten), its fact and take purges (a purged claim stays purged), and the places the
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
 * The page's Life Chronicle ledger rows and event generations move with it (#13022, engine-sql/rename-derived-bindings.ts).
 * A brain whose schema predates the facts, alias or chronicle tables skips them inside a
 * savepoint.
 * #10003: the move re-keys facts and authors no text, so every fact it moves keeps its stored trust tier (the tier
 * trigger counts entity_slug and source_markdown_slug as content), whoever calls it.
 */
export async function moveSlugBindings(
  tx: Pick<BrainEngine, 'transaction' | 'executeRaw' | 'readTransactionSettings' | 'applyTransactionSettings'>,
  sourceId: string,
  oldSlug: string,
  newSlug: string,
): Promise<void> {
  if (oldSlug === newSlug) return;
  await withTrustKeep(tx, ['facts'], () => moveBindings(tx, sourceId, oldSlug, newSlug, [], true));
}

/**
 * moveSlugBindings when the page at `newSlug` is another page that stays: the facts of both are kept (page-facts.ts). A claim
 * that was purged under the name that stays does not come back there: that fact stays with the old page, as such a take does.
 */
export async function mergeSlugBindings(tx: BrainEngine, sourceId: string, oldSlug: string, newSlug: string): Promise<void> {
  await tx.executeRaw(SETTLE_LINKS_SQL, [sourceId, oldSlug]);
  await withTrustKeep(tx, ['facts'], async () => {
    const purged = (await tx.executeRaw<{ id: number | string }>(`SELECT f.id FROM facts f WHERE f.source_id = $1 AND f.entity_slug = $2 AND EXISTS (SELECT 1 FROM fact_purges p
      WHERE p.source_id = $1 AND p.visibility = f.visibility AND p.subject IN ('*', $3) AND p.fact_hash = gbrain_fact_fingerprint(f.fact))`, [sourceId, oldSlug, newSlug])).map(row => Number(row.id));
    await settlePageFacts(tx, sourceId, oldSlug, newSlug, purged);
    await moveBindings(tx, sourceId, oldSlug, newSlug, purged);
  });
}

async function moveBindings(tx: Pick<BrainEngine, 'transaction' | 'executeRaw'>, sourceId: string, oldSlug: string, newSlug: string, staying: readonly number[] = [], alone = false): Promise<void> {
  await tx.executeRaw(MOVE_WITHDRAWAL_SUBJECT_SQL, [sourceId, oldSlug, newSlug]);
  type Savepoint = Pick<BrainEngine, 'executeRaw'>;
  const sql = (text: string) => (savepoint: Savepoint) => savepoint.executeRaw(text, [sourceId, oldSlug, newSlug]);
  const statements: Array<(savepoint: Savepoint) => Promise<unknown>> = [
    savepoint => dropRekeyDuplicates(savepoint, sourceId, { where: 'f.entity_slug = $2 AND NOT (f.id = ANY($4::bigint[]))', entity: '$3::text', sms: 'f.source_markdown_slug', params: [oldSlug, newSlug, staying] }),
    savepoint => savepoint.executeRaw('UPDATE facts SET entity_slug = $3 WHERE source_id = $1 AND entity_slug = $2 AND NOT (id = ANY($4::bigint[]))', [sourceId, oldSlug, newSlug, staying]),
    savepoint => savepoint.executeRaw(`DELETE FROM facts f WHERE f.source_id = $1 AND f.source_markdown_slug = $3 AND f.row_num IS NOT NULL
       AND EXISTS (SELECT 1 FROM facts o WHERE o.source_id = $1 AND o.source_markdown_slug = $2 AND o.row_num = f.row_num AND NOT (o.id = ANY($4::bigint[])))`, [sourceId, oldSlug, newSlug, staying]),
    savepoint => dropRekeyDuplicates(savepoint, sourceId, { where: 'f.source_markdown_slug = $2 AND NOT (f.id = ANY($4::bigint[]))', entity: 'f.entity_slug', sms: '$3::text', params: [oldSlug, newSlug, staying] }),
    savepoint => savepoint.executeRaw('UPDATE facts SET source_markdown_slug = $3 WHERE source_id = $1 AND source_markdown_slug = $2 AND NOT (id = ANY($4::bigint[]))', [sourceId, oldSlug, newSlug, staying]),
    // A claim forgotten under the old name is forgotten where it already stood under the new one: the database ends a withdrawn fact when it is written.
    sql(`UPDATE facts f SET expired_at = f.expired_at WHERE f.source_id = $1 AND f.entity_slug = $3 AND $2::text <> $3 AND f.expired_at IS NULL AND EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = $1 AND w.subject = $3
       AND w.visibility = f.visibility AND w.fact_hash IN (gbrain_fact_fingerprint(f.fact), gbrain_fact_fingerprint_v1(f.fact)))`),
    // Copied, not moved: the old name stays covered for a page that takes it again and for a replay into a backup made before the rename.
    // After the facts moved: a purge may have left a withdrawn row of the claim, and the purge would refuse its move.
    sql(`INSERT INTO fact_purges (source_id, visibility, subject, fact_hash, request_id, actor, reason, purged_at)
       SELECT source_id, visibility, $3, fact_hash, request_id, actor, reason, purged_at FROM fact_purges WHERE source_id = $1 AND subject = $2 ON CONFLICT DO NOTHING`),
    sql(`INSERT INTO take_purges (source_id, subject, claim_hash, request_id, purged_at)
       SELECT source_id, $3, claim_hash, request_id, purged_at FROM take_purges WHERE source_id = $1 AND subject = $2 ON CONFLICT DO NOTHING`),
    sql(`DELETE FROM page_aliases a WHERE a.source_id = $1 AND a.slug = $3
       AND EXISTS (SELECT 1 FROM page_aliases o WHERE o.source_id = $1 AND o.slug = $2 AND o.alias_norm = a.alias_norm AND o.origin = a.origin)`),
    sql(`UPDATE page_aliases SET slug = $3 WHERE source_id = $1 AND slug = $2`),
    sql(`UPDATE secret_store_occurrence SET slug = $3 WHERE source_id = $1 AND slug = $2 AND commit_sha IS NULL
       AND (page_id IS NULL OR page_id IN (SELECT id FROM pages WHERE source_id = $1 AND slug IN ($2, $3)))`),
    // The page's attachments bound by page_id (a row bound to another page never moves by slug).
    sql(`UPDATE files SET page_slug = $3 WHERE source_id = $1 AND page_slug = $2
       AND page_id IN (SELECT id FROM pages WHERE source_id = $1 AND slug IN ($2, $3))`),
    savepoint => moveChronicleLedgerSlug(savepoint, sourceId, newSlug),
    savepoint => moveChronicleGenerations(savepoint, sourceId, oldSlug, newSlug),
    // #13241: what else names the page by its slug alone; a purge of a page that takes the old name later would delete it. A page that joins another one hands these over in movePageIdReferences.
    ...(alone ? [
      sql('UPDATE open_loops SET page_slug = $3 WHERE source_id = $1 AND page_slug = $2'),
      sql(`UPDATE core_edit_notices SET slug = $3 WHERE source_id = $1 AND slug = $2
         AND (page_id IS NULL OR page_id IN (SELECT id FROM pages WHERE source_id = $1 AND slug IN ($2, $3)))`),
      sql(`UPDATE question_evidence SET page_slug = $3 WHERE source_id = $1 AND page_slug = $2
         AND (page_id IS NULL OR page_id IN (SELECT id FROM pages WHERE source_id = $1 AND slug IN ($2, $3)))`),
      // An equal proposal an earlier rename left at the new name: the owner's decision stays, and a second decision is kept beside it.
      sql(`DELETE FROM take_proposals t WHERE t.source_id = $1 AND t.page_slug IN ($2, $3) AND t.status = 'pending' AND EXISTS (SELECT 1 FROM take_proposals o
         WHERE o.source_id = $1 AND o.content_hash = t.content_hash AND o.prompt_version = t.prompt_version AND md5(o.claim_text) = md5(t.claim_text)
           AND o.page_slug IN ($2, $3) AND o.page_slug <> t.page_slug AND (o.status <> 'pending' OR t.page_slug = $3))`),
      sql(`UPDATE take_proposals t SET content_hash = t.content_hash || ' (' || t.id || ')' WHERE t.source_id = $1 AND t.page_slug = $3 AND EXISTS (SELECT 1 FROM take_proposals o
         WHERE o.source_id = $1 AND o.content_hash = t.content_hash AND o.prompt_version = t.prompt_version AND md5(o.claim_text) = md5(t.claim_text) AND o.page_slug = $2)`),
      sql('UPDATE take_proposals SET page_slug = $3 WHERE source_id = $1 AND page_slug = $2'),
    ] : []),
  ];
  for (const statement of statements) {
    try {
      await tx.transaction(savepoint => statement(savepoint));
    } catch (error) {
      if (!isMissingSchemaObject(error, 'table', ['facts', 'fact_purges', 'take_purges', 'access_pending_coverage', 'page_aliases', 'secret_store_occurrence', 'files', 'chronicle_page_state', 'derived_generations', 'derived_generation_items', 'open_loops', 'core_edit_notices', 'question_evidence', 'take_proposals']) && !isMissingSchemaObject(error, 'column', ['dimension', 'value_hash'])) throw error;
    }
  }
}

/**
 * Move every record of a page whose rename fell back to add semantics (#5431) onto the row that materialized at the
 * destination, before the stale row is soft-deleted: a purge of the stale row later takes whatever is still on it.
 * engine-sql/page-move.ts lists every table that names a page, says which rows move, and keeps a row the surviving
 * page holds differently. Quarantine holds go through `carryHoldsToPage`: a hold that differs
 * from one the surviving page already has is kept and marked, never dropped.
 * Runs inside the caller's transaction and is idempotent. The rows keep their stored trust tier.
 */
export async function movePageIdReferences(
  tx: BrainEngine,
  fromPageId: number,
  toPageId: number,
  /** Set by the repair, where the old page is the provisional one. */
  provisional: ProvisionalPage | null = null,
): Promise<void> {
  if (fromPageId === toPageId) return;
  await keepFactReadersWithoutLinks(tx, fromPageId);
  await withTrustKeep(tx, ['takes', 'timeline_entries', 'facts'], () => movePageRows(tx, fromPageId, toPageId, provisional));
  await carryHoldsToPage(tx, fromPageId, toPageId);
}
