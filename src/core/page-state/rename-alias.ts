import type { BrainEngine } from '../engine.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { MOVE_WITHDRAWAL_SUBJECT_SQL } from '../facts/withdrawal-schema.ts';
import { dropRekeyDuplicates } from '../facts/ontology-rekey.ts';
import { carryHoldsToPage } from '../write-gate-binding.ts';
import { withTrustKeep } from '../persistence/context.ts';
import { trustRankSql } from '../trust/tier.ts';

export { PAGE_ID_FK_INVENTORY, PAGE_ID_FK_BY_KEY, type PageIdFkDisposition, type PageIdFkEntry } from './page-id-fk-inventory.ts';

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
 * (`source_markdown_slug`), its free-text search aliases (`page_aliases`), and
 * its fact withdrawals (a forgotten claim stays forgotten), and the places the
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
 */
export async function moveSlugBindings(
  tx: Pick<BrainEngine, 'transaction' | 'executeRaw' | 'readTransactionSettings' | 'applyTransactionSettings'>,
  sourceId: string,
  oldSlug: string,
  newSlug: string,
): Promise<void> {
  if (oldSlug === newSlug) return;
  await withTrustKeep(tx, ['facts'], () => moveBindings(tx, sourceId, oldSlug, newSlug));
}

async function moveBindings(tx: Pick<BrainEngine, 'transaction' | 'executeRaw'>, sourceId: string, oldSlug: string, newSlug: string): Promise<void> {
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

export type PageIdRelocationTx = Pick<
  BrainEngine,
  'transaction' | 'executeRaw' | 'readTransactionSettings' | 'applyTransactionSettings'
>;

type RawExecutor = Pick<BrainEngine, 'executeRaw'>;

interface PageIdSqlStep {
  readonly tables: readonly string[];
  readonly statements: readonly string[];
}

function buildPageIdRelocationSteps(): readonly PageIdSqlStep[] {
  const excludedRank = trustRankSql('EXCLUDED.tier');
  const existingRank = trustRankSql('page_label_guards.tier');
  return [
    {
      tables: ['links'],
      statements: [
        `DELETE FROM links s WHERE s.from_page_id = $1 AND EXISTS (SELECT 1 FROM links o WHERE o.from_page_id = $2 AND o.to_page_id = s.to_page_id
          AND o.link_type = s.link_type AND o.link_source IS NOT DISTINCT FROM s.link_source AND o.origin_page_id IS NOT DISTINCT FROM s.origin_page_id)`,
        'UPDATE links SET from_page_id = $2 WHERE from_page_id = $1',
        `DELETE FROM links s WHERE s.to_page_id = $1 AND EXISTS (SELECT 1 FROM links o WHERE o.to_page_id = $2 AND o.from_page_id = s.from_page_id
          AND o.link_type = s.link_type AND o.link_source IS NOT DISTINCT FROM s.link_source AND o.origin_page_id IS NOT DISTINCT FROM s.origin_page_id)`,
        'UPDATE links SET to_page_id = $2 WHERE to_page_id = $1',
        `DELETE FROM links s WHERE s.origin_page_id = $1 AND EXISTS (SELECT 1 FROM links o WHERE o.origin_page_id = $2 AND o.from_page_id = s.from_page_id
          AND o.to_page_id = s.to_page_id AND o.link_type = s.link_type AND o.link_source IS NOT DISTINCT FROM s.link_source)`,
        'UPDATE links SET origin_page_id = $2 WHERE origin_page_id = $1',
      ],
    },
    {
      tables: ['link_relationships'],
      statements: [
        `DELETE FROM link_relationships s WHERE s.from_page_id = $1 AND EXISTS (SELECT 1 FROM link_relationships o
          WHERE o.from_page_id = $2 AND o.to_page_id = s.to_page_id AND o.link_type = s.link_type AND o.scope = s.scope)`,
        'UPDATE link_relationships SET from_page_id = $2 WHERE from_page_id = $1',
        `DELETE FROM link_relationships s WHERE s.to_page_id = $1 AND EXISTS (SELECT 1 FROM link_relationships o
          WHERE o.to_page_id = $2 AND o.from_page_id = s.from_page_id AND o.link_type = s.link_type AND o.scope = s.scope)`,
        'UPDATE link_relationships SET to_page_id = $2 WHERE to_page_id = $1',
      ],
    },
    {
      tables: ['link_transitions'],
      statements: [
        `DELETE FROM link_transitions s WHERE s.from_page_id = $1 AND EXISTS (SELECT 1 FROM link_transitions o
          WHERE o.from_page_id = $2 AND o.to_page_id = s.to_page_id AND o.origin_page_id IS NOT DISTINCT FROM s.origin_page_id
            AND o.link_type = s.link_type AND o.link_source IS NOT DISTINCT FROM s.link_source
            AND o.kind = s.kind AND o.occurred_on = s.occurred_on AND o.producer = s.producer)`,
        'UPDATE link_transitions SET from_page_id = $2 WHERE from_page_id = $1',
        `DELETE FROM link_transitions s WHERE s.to_page_id = $1 AND EXISTS (SELECT 1 FROM link_transitions o
          WHERE o.to_page_id = $2 AND o.from_page_id = s.from_page_id AND o.origin_page_id IS NOT DISTINCT FROM s.origin_page_id
            AND o.link_type = s.link_type AND o.link_source IS NOT DISTINCT FROM s.link_source
            AND o.kind = s.kind AND o.occurred_on = s.occurred_on AND o.producer = s.producer)`,
        'UPDATE link_transitions SET to_page_id = $2 WHERE to_page_id = $1',
        `DELETE FROM link_transitions s WHERE s.origin_page_id = $1 AND EXISTS (SELECT 1 FROM link_transitions o
          WHERE o.origin_page_id = $2 AND o.from_page_id = s.from_page_id AND o.to_page_id = s.to_page_id
            AND o.link_type = s.link_type AND o.link_source IS NOT DISTINCT FROM s.link_source
            AND o.kind = s.kind AND o.occurred_on = s.occurred_on AND o.producer = s.producer)`,
        'UPDATE link_transitions SET origin_page_id = $2 WHERE origin_page_id = $1',
      ],
    },
    {
      tables: ['link_edge_proposals'],
      statements: [
        `DELETE FROM link_edge_proposals s WHERE s.from_page_id = $1 AND EXISTS (SELECT 1 FROM link_edge_proposals o
          WHERE o.from_page_id = $2 AND o.a_to_page_id = s.a_to_page_id AND o.b_to_page_id = s.b_to_page_id
            AND o.link_type = s.link_type AND o.evidence_hash = s.evidence_hash)`,
        'UPDATE link_edge_proposals SET from_page_id = $2 WHERE from_page_id = $1',
        `DELETE FROM link_edge_proposals s WHERE s.a_to_page_id = $1 AND EXISTS (SELECT 1 FROM link_edge_proposals o
          WHERE o.a_to_page_id = $2 AND o.from_page_id = s.from_page_id AND o.b_to_page_id = s.b_to_page_id
            AND o.link_type = s.link_type AND o.evidence_hash = s.evidence_hash)`,
        'UPDATE link_edge_proposals SET a_to_page_id = $2 WHERE a_to_page_id = $1',
        `DELETE FROM link_edge_proposals s WHERE s.b_to_page_id = $1 AND EXISTS (SELECT 1 FROM link_edge_proposals o
          WHERE o.b_to_page_id = $2 AND o.from_page_id = s.from_page_id AND o.a_to_page_id = s.a_to_page_id
            AND o.link_type = s.link_type AND o.evidence_hash = s.evidence_hash)`,
        'UPDATE link_edge_proposals SET b_to_page_id = $2 WHERE b_to_page_id = $1',
        'UPDATE link_edge_proposals SET ending_to_page_id = $2 WHERE ending_to_page_id = $1',
      ],
    },
    {
      tables: ['wanted_links'],
      statements: [
        `DELETE FROM wanted_links s WHERE s.origin_page_id = $1 AND EXISTS (SELECT 1 FROM wanted_links o
          WHERE o.origin_page_id = $2 AND o.producer = s.producer AND o.ref_kind = s.ref_kind
            AND o.target_source_id = s.target_source_id AND o.target_ref = s.target_ref)`,
        'UPDATE wanted_links SET origin_page_id = $2 WHERE origin_page_id = $1',
      ],
    },
    {
      tables: ['timeline_entries'],
      statements: [
        `DELETE FROM timeline_entries s WHERE s.page_id = $1 AND EXISTS (SELECT 1 FROM timeline_entries o
          WHERE o.page_id = $2 AND o.date = s.date AND md5(o.summary) = md5(s.summary) AND o.source = s.source)`,
        'UPDATE timeline_entries SET page_id = $2 WHERE page_id = $1',
        'DELETE FROM timeline_entries s WHERE s.event_page_id = $1 AND EXISTS (SELECT 1 FROM timeline_entries o WHERE o.event_page_id = $2 AND o.date = s.date)',
        'UPDATE timeline_entries SET event_page_id = $2 WHERE event_page_id = $1',
      ],
    },
    {
      tables: ['page_versions'],
      statements: ['UPDATE page_versions SET page_id = $2 WHERE page_id = $1'],
    },
    {
      tables: ['secret_store_occurrence'],
      statements: ['UPDATE secret_store_occurrence SET page_id = $2 WHERE page_id = $1'],
    },
    {
      tables: ['files'],
      statements: ['UPDATE files SET page_id = $2, page_slug = (SELECT slug FROM pages WHERE id = $2) WHERE page_id = $1'],
    },
    {
      tables: ['tags'],
      statements: [
        `UPDATE tags o SET tag_source = 'added' WHERE o.page_id = $2 AND o.tag_source = 'frontmatter'
          AND EXISTS (SELECT 1 FROM tags s WHERE s.page_id = $1 AND s.tag = o.tag AND s.tag_source = 'added')`,
        'DELETE FROM tags s WHERE s.page_id = $1 AND EXISTS (SELECT 1 FROM tags o WHERE o.page_id = $2 AND o.tag = s.tag)',
        'UPDATE tags SET page_id = $2 WHERE page_id = $1',
      ],
    },
    {
      tables: ['raw_data'],
      statements: [
        'DELETE FROM raw_data s WHERE s.page_id = $1 AND EXISTS (SELECT 1 FROM raw_data o WHERE o.page_id = $2 AND o.source = s.source)',
        'UPDATE raw_data SET page_id = $2 WHERE page_id = $1',
      ],
    },
    {
      tables: ['page_label_guards'],
      statements: [
        `INSERT INTO page_label_guards (page_id, tier, set_at)
         SELECT $2, tier, set_at FROM page_label_guards WHERE page_id = $1
         ON CONFLICT (page_id) DO UPDATE SET
           tier = CASE WHEN ${excludedRank} > ${existingRank} THEN EXCLUDED.tier ELSE page_label_guards.tier END,
           set_at = CASE WHEN ${excludedRank} > ${existingRank} THEN EXCLUDED.set_at ELSE page_label_guards.set_at END`,
        'DELETE FROM page_label_guards WHERE page_id = $1',
      ],
    },
    {
      tables: ['guest_promotions'],
      statements: [
        `DELETE FROM guest_promotions s WHERE s.guest_page_id = $1 AND EXISTS (SELECT 1 FROM guest_promotions o
          WHERE o.guest_page_id = $2 AND o.target_source_id = s.target_source_id AND o.target_slug = s.target_slug)`,
        'UPDATE guest_promotions SET guest_page_id = $2 WHERE guest_page_id = $1',
      ],
    },
    {
      tables: ['page_derivation_spend'],
      statements: [
        `INSERT INTO page_derivation_spend (page_id, family, spent_usd, reserved_usd, reserved_at, updated_at)
         SELECT $2, family, spent_usd, reserved_usd, reserved_at, updated_at
         FROM page_derivation_spend WHERE page_id = $1
         ON CONFLICT (page_id, family) DO UPDATE SET
           spent_usd = page_derivation_spend.spent_usd + EXCLUDED.spent_usd,
           reserved_usd = page_derivation_spend.reserved_usd + EXCLUDED.reserved_usd,
           reserved_at = COALESCE(GREATEST(page_derivation_spend.reserved_at, EXCLUDED.reserved_at), page_derivation_spend.reserved_at, EXCLUDED.reserved_at),
           updated_at = GREATEST(page_derivation_spend.updated_at, EXCLUDED.updated_at)`,
        'DELETE FROM page_derivation_spend WHERE page_id = $1',
      ],
    },
    {
      tables: ['page_embedding_budget'],
      statements: [
        `INSERT INTO page_embedding_budget (
           page_id, state, reason, embedding_signature, spent_usd, reserved_usd, reserved_at, unpriced_calls, cap_usd, updated_at
         )
         SELECT $2, state, reason, embedding_signature, spent_usd, reserved_usd, reserved_at, unpriced_calls, cap_usd, updated_at
         FROM page_embedding_budget WHERE page_id = $1
         ON CONFLICT (page_id) DO UPDATE SET
           state = CASE
             WHEN page_embedding_budget.state = 'capped' OR EXCLUDED.state = 'capped' THEN 'capped'
             WHEN page_embedding_budget.state = 'held' OR EXCLUDED.state = 'held' THEN 'held'
             ELSE 'open'
           END,
           reason = CASE
             WHEN page_embedding_budget.state = 'capped' THEN page_embedding_budget.reason
             WHEN EXCLUDED.state = 'capped' THEN EXCLUDED.reason
             WHEN page_embedding_budget.state = 'held' THEN page_embedding_budget.reason
             WHEN EXCLUDED.state = 'held' THEN EXCLUDED.reason
             ELSE COALESCE(page_embedding_budget.reason, EXCLUDED.reason)
           END,
           embedding_signature = COALESCE(page_embedding_budget.embedding_signature, EXCLUDED.embedding_signature),
           spent_usd = page_embedding_budget.spent_usd + EXCLUDED.spent_usd,
           reserved_usd = page_embedding_budget.reserved_usd + EXCLUDED.reserved_usd,
           reserved_at = COALESCE(GREATEST(page_embedding_budget.reserved_at, EXCLUDED.reserved_at), page_embedding_budget.reserved_at, EXCLUDED.reserved_at),
           unpriced_calls = page_embedding_budget.unpriced_calls + EXCLUDED.unpriced_calls,
           cap_usd = CASE
             WHEN page_embedding_budget.cap_usd IS NULL THEN EXCLUDED.cap_usd
             WHEN EXCLUDED.cap_usd IS NULL THEN page_embedding_budget.cap_usd
             ELSE LEAST(page_embedding_budget.cap_usd, EXCLUDED.cap_usd)
           END,
           updated_at = GREATEST(page_embedding_budget.updated_at, EXCLUDED.updated_at)`,
        'DELETE FROM page_embedding_budget WHERE page_id = $1',
      ],
    },
    {
      tables: ['conversation_publication_clock'],
      statements: [
        `INSERT INTO conversation_publication_clock (page_id, seq)
         SELECT $2, seq FROM conversation_publication_clock WHERE page_id = $1
         ON CONFLICT (page_id) DO UPDATE SET seq = GREATEST(conversation_publication_clock.seq, EXCLUDED.seq)`,
        'DELETE FROM conversation_publication_clock WHERE page_id = $1',
      ],
    },
    {
      tables: ['chronicle_page_state'],
      statements: [
        `DELETE FROM chronicle_page_state s WHERE s.page_id = $1 AND EXISTS (SELECT 1 FROM chronicle_page_state o
          WHERE o.page_id = $2 AND o.source_id = s.source_id AND o.content_hash = s.content_hash AND o.extractor_version = s.extractor_version)`,
        'UPDATE chronicle_page_state SET page_id = $2, slug = (SELECT slug FROM pages WHERE id = $2) WHERE page_id = $1',
      ],
    },
    {
      tables: ['extract_atoms_page_state'],
      statements: [
        `DELETE FROM extract_atoms_page_state s WHERE s.page_id = $1 AND EXISTS (SELECT 1 FROM extract_atoms_page_state o
          WHERE o.page_id = $2 AND o.source_incarnation = s.source_incarnation AND o.content_hash = s.content_hash)`,
        'UPDATE extract_atoms_page_state SET page_id = $2 WHERE page_id = $1',
      ],
    },
    {
      tables: ['page_retrievals'],
      statements: [
        `INSERT INTO page_retrievals (page_id, last_retrieved_at)
         SELECT $2, last_retrieved_at FROM page_retrievals WHERE page_id = $1
         ON CONFLICT (page_id) DO UPDATE SET last_retrieved_at = GREATEST(page_retrievals.last_retrieved_at, EXCLUDED.last_retrieved_at)`,
        'DELETE FROM page_retrievals WHERE page_id = $1',
      ],
    },
  ];
}

function runRaw<R = Record<string, unknown>>(exec: RawExecutor, sql: string, params: unknown[]): Promise<R[]> {
  return exec.executeRaw<R>(sql, params);
}

function isMissingFunction(error: unknown, name: string): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const err = error as Record<string, unknown>;
  const code = err.code === undefined || err.code === null ? '' : String(err.code);
  const message = typeof err.message === 'string' ? err.message : '';
  return code === '42883' && new RegExp(`\\bfunction\\s+(?:public\\.)?${name}\\b`, 'i').test(message);
}

async function runOptionalPageIdStep<T>(
  tx: Pick<BrainEngine, 'transaction'>,
  optionalTables: readonly string[],
  fn: (savepoint: BrainEngine) => Promise<T>,
  opts?: { optionalFunction?: string },
): Promise<T | undefined> {
  try {
    return await tx.transaction(savepoint => fn(savepoint));
  } catch (error) {
    rethrowCapabilityRefusal(error);
    if (isMissingSchemaObject(error, 'table', optionalTables)) return undefined;
    if (opts?.optionalFunction && isMissingFunction(error, opts.optionalFunction)) return undefined;
    throw error;
  }
}

async function relocateTakesAndEvidence(tx: Pick<BrainEngine, 'transaction'>, fromPageId: number, toPageId: number): Promise<void> {
  const params = [fromPageId, toPageId];
  await runOptionalPageIdStep(tx, ['synthesis_evidence'], async sp => {
    await runRaw(sp, `DELETE FROM synthesis_evidence s WHERE s.synthesis_page_id = $1 AND EXISTS (SELECT 1 FROM synthesis_evidence o
      WHERE o.synthesis_page_id = $2 AND o.take_page_id = s.take_page_id AND o.take_row_num = s.take_row_num)`, params);
    await runRaw(sp, 'UPDATE synthesis_evidence SET synthesis_page_id = $2 WHERE synthesis_page_id = $1', params);
  });

  const savedEvidence = await runOptionalPageIdStep(tx, ['synthesis_evidence'], sp =>
    runRaw<{ synthesis_page_id: number; take_row_num: number; citation_index: number; created_at: unknown }>(
      sp,
      'DELETE FROM synthesis_evidence WHERE take_page_id = $1 RETURNING synthesis_page_id, take_row_num, citation_index, created_at',
      [fromPageId],
    ),
  ) ?? [];

  // Drop takes whose claim is already in take_purges for the destination page so takes_refuse_purged never aborts the rename.
  await runOptionalPageIdStep(
    tx,
    ['takes', 'take_purges'],
    sp => runRaw(
      sp,
      `DELETE FROM takes s WHERE s.page_id = $1 AND EXISTS (
        SELECT 1 FROM pages p
        JOIN take_purges tp
          ON tp.source_id = p.source_id
         AND (tp.subject = '*' OR tp.subject = p.slug)
         AND tp.claim_hash = gbrain_fact_fingerprint(s.claim)
        WHERE p.id = $2)`,
      params,
    ),
    { optionalFunction: 'gbrain_fact_fingerprint' },
  );

  await runOptionalPageIdStep(tx, ['takes'], async sp => {
    await runRaw(sp, 'DELETE FROM takes s WHERE s.page_id = $1 AND EXISTS (SELECT 1 FROM takes o WHERE o.page_id = $2 AND o.row_num = s.row_num)', params);
    await runRaw(sp, 'UPDATE takes SET page_id = $2 WHERE page_id = $1', params);
  });

  await runOptionalPageIdStep(tx, ['drift_decisions'], sp =>
    runRaw(sp, 'UPDATE drift_decisions SET page_id = $2 WHERE page_id = $1', params),
  );

  if (savedEvidence.length > 0) {
    await runOptionalPageIdStep(tx, ['synthesis_evidence', 'takes'], async sp => {
      for (const row of savedEvidence) {
        await runRaw(
          sp,
          `INSERT INTO synthesis_evidence (synthesis_page_id, take_page_id, take_row_num, citation_index, created_at)
           SELECT $1, $2, $3, $4, $5 WHERE EXISTS (SELECT 1 FROM takes t WHERE t.page_id = $2 AND t.row_num = $3)
           ON CONFLICT (synthesis_page_id, take_page_id, take_row_num) DO NOTHING`,
          [row.synthesis_page_id, toPageId, row.take_row_num, row.citation_index, row.created_at],
        );
      }
    });
  }
}

async function relocateEntityIdentities(tx: Pick<BrainEngine, 'transaction'>, fromPageId: number, toPageId: number): Promise<void> {
  await runOptionalPageIdStep(tx, ['entity_identities'], async sp => {
    const dropped = await runRaw<{ entity_id: string; source_id: string; canonical: boolean }>(
      sp,
      `DELETE FROM entity_identities s WHERE s.page_id = $1
       AND EXISTS (SELECT 1 FROM entity_identities o WHERE o.page_id = $2 AND o.source_id = s.source_id)
       RETURNING entity_id, source_id, canonical`,
      [fromPageId, toPageId],
    );
    for (const row of dropped) {
      if (!row.canonical) continue;
      await runRaw(
        sp,
        `UPDATE entity_identities o SET canonical = true
         WHERE o.page_id = $1 AND o.source_id = $2 AND o.entity_id = $3 AND NOT o.canonical
           AND NOT EXISTS (SELECT 1 FROM entity_identities c WHERE c.entity_id = $3 AND c.canonical)`,
        [toPageId, row.source_id, row.entity_id],
      );
    }
    await runRaw(sp, 'UPDATE entity_identities SET page_id = $2 WHERE page_id = $1', [fromPageId, toPageId]);
  });
}

/**
 * Move every durable page-id-keyed row of a page whose rename fell back to add
 * semantics (#5431) onto the row that materialized at the destination, before
 * the stale row is soft-deleted (see `PAGE_ID_FK_INVENTORY` for the full
 * classification of all `pages(id)` foreign keys).
 *
 * Rows the surviving page already holds under the same unique key are dropped
 * from the stale side (or merged monotonically for label guards, spend/budget
 * ledgers, publication clocks, and retrieval timestamps). Moved `takes` and
 * `timeline_entries` preserve their stored trust tiers via `withTrustKeep`,
 * purged take claims are dropped rather than re-inserted, and quarantine holds
 * follow via `carryHoldsToPage`.
 * Runs inside the caller's transaction and is idempotent.
 */
export async function movePageIdReferences(
  tx: PageIdRelocationTx,
  fromPageId: number,
  toPageId: number,
): Promise<void> {
  if (fromPageId === toPageId) return;
  const params = [fromPageId, toPageId];
  await withTrustKeep(tx, ['takes', 'timeline_entries'], async () => {
    for (const step of buildPageIdRelocationSteps()) {
      await runOptionalPageIdStep(tx, step.tables, async sp => {
        for (const sql of step.statements) await runRaw(sp, sql, sql.includes('$2') ? params : [fromPageId]);
      });
    }
    await relocateTakesAndEvidence(tx, fromPageId, toPageId);
    await relocateEntityIdentities(tx, fromPageId, toPageId);
  });
  await carryHoldsToPage(tx, fromPageId, toPageId);
}
