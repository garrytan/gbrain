/**
 * #13291: a fact that several notes state is stored once, for the note it was read from first. The other notes that state it are
 * recorded as `derivation_inputs` rows of `RESTATING_PAGES`, an input table that no reader, purge or trust rule follows. When
 * the first note leaves, the fact passes to a note that still states it, as if it had been read there.
 */
import { CONVERSATION_FACTS_SOURCE_PREFIX } from '../facts/audit-sources.ts';
import { CONTEXT_PROVENANCE_SOURCES_SQL } from '../facts/provenance-slug-sql.ts';
import { RENAMES } from '../facts/rename-records-sql.ts';
import { privatePagesFilterFragment } from '../search/private-visibility.ts';
import { ownerHeldSql, trustRankSql } from '../trust/tier.ts';
import { RESTATING_PAGES, RESTATING_WINDOWS } from './restating-tables.ts';

type Raw = <R>(sql: string, params: unknown[]) => Promise<R[]>;

/**
 * `leaving`: these pages are about to go. `arrived`: this page just came back. `facts`: these may have lost their note already, or
 * their note no longer states them (`droppedBy`).
 */
export type HandOver = { sourceId?: string } & ({ leaving: readonly string[]; purge?: boolean } | { arrived: string } | { facts: readonly number[]; droppedBy?: string });

const pageId = (alias: string) => `(CASE WHEN ${alias}.input_id ~ '^[0-9]{1,18}$' THEN ${alias}.input_id::bigint END)`;
const conversationRowSql = (alias: string) => `starts_with(COALESCE(${alias}.source, ''), '${CONVERSATION_FACTS_SOURCE_PREFIX}')`;

const factsOf = (inputTable: string, scoped: boolean) => `SELECT d.derived_id::bigint FROM pages p JOIN derivation_inputs d ON d.input_table = '${inputTable}' AND d.input_id = p.id::text
  AND d.derived_table = 'facts' AND d.derived_id ~ '^[0-9]{1,18}$' WHERE p.slug = ANY($1::text[]) AND ${scoped ? 'p.source_id = $2' : '$2::text IS NULL'}`;

/**
 * Page `p` may take over fact `f`: a `world` fact goes to a page everyone may read, never to a private or limited one, and
 * nothing that was derived from the fact is left with more trust than the page has.
 */
const mayTakeOverSql = () => `(f.visibility = 'private' OR ${privatePagesFilterFragment('p')})
  AND (${trustRankSql('p.trust_tier')} >= ${trustRankSql('f.trust_tier')} OR NOT EXISTS (SELECT 1 FROM derivation_inputs y WHERE y.input_table = 'facts' AND y.input_id = f.id::text))`;

/**
 * Passes each fact whose one note is gone to a live note of the source that states it too: first the page the fact is filed on,
 * then the most trusted, then the newest. What the user confirmed stays by itself (#13276), and what is filed on or about the
 * leaving page goes with that page. A fact read from a page of another source, or from one that is gone
 * already, doesn't pass: that source may be closed (access/closed-lineage.ts), and the fact's context may hold its words. When no note may take the fact (`mayTakeOverSql`), it goes with its note too. Returns the ids.
 * Run it in the transaction that changes the pages, after the change: every writer locks a page before its facts.
 */
export async function handOverRestatedFacts(exec: Raw, which: HandOver): Promise<number[]> {
  const droppedBy = 'facts' in which ? which.droppedBy : undefined;
  const leaving = 'leaving' in which ? [...which.leaving] : droppedBy ? [droppedBy] : [], purge = 'leaving' in which && which.purge === true;
  const params = 'facts' in which ? [which.facts.map(Number), which.sourceId ?? null] : ['arrived' in which ? [which.arrived] : leaving, which.sourceId ?? null];
  const ids = 'facts' in which ? 'SELECT unnest($1::bigint[])' : factsOf('arrived' in which ? RESTATING_PAGES : 'pages', which.sourceId !== undefined);
  const rows = await exec<{ id: number; old_id: string; old_slug: string | null; new_id: number; new_slug: string; tier: string; chat: boolean; old_window: string | null; new_window: string | null }>(
    `SELECT f.id, o.input_id AS old_id, old.slug AS old_slug, n.id AS new_id, n.slug AS new_slug, n.trust_tier AS tier,
      (${conversationRowSql('f')} AND f.source_markdown_slug = old.slug) IS TRUE AS chat, (f.source_window->>'occurrence_id') || ':' || (f.source_window->>'window_ordinal') || ':' || (f.source_window->>'window_text_sha') AS old_window,
      (SELECT min(w.input_id) FROM derivation_inputs w WHERE w.derived_table = 'facts' AND w.derived_id = f.id::text AND w.input_table = '${RESTATING_WINDOWS}' AND starts_with(w.input_id, n.id || ':')) AS new_window
      FROM facts f JOIN derivation_inputs o ON o.derived_table = 'facts' AND o.derived_id = f.id::text AND o.input_table = 'pages'
      LEFT JOIN pages old ON old.id = ${pageId('o')}
      CROSS JOIN LATERAL (SELECT p.id, p.slug, p.trust_tier FROM derivation_inputs r JOIN pages p ON p.id = ${pageId('r')}
        WHERE r.derived_table = 'facts' AND r.derived_id = f.id::text AND r.input_table = '${RESTATING_PAGES}' AND p.source_id = f.source_id AND p.id IS DISTINCT FROM old.id
          AND ${purge ? 'TRUE' : 'p.deleted_at IS NULL'} AND NOT p.slug = ANY($3::text[]) AND ${mayTakeOverSql()}
        ORDER BY (p.deleted_at IS NULL) DESC, (p.slug = COALESCE(f.source_markdown_slug, '')) DESC, ${trustRankSql('p.trust_tier')} DESC, p.id DESC LIMIT 1) n
      WHERE f.id IN (${ids}) AND ($2::text IS NULL OR f.source_id = $2) AND f.expired_at IS NULL AND NOT ${ownerHeldSql('f')}
        AND o.input_id ~ '^[0-9]{1,18}$' AND old.source_id = f.source_id AND (old.deleted_at IS NOT NULL OR old.slug = ANY($3::text[]))
        AND f.entity_slug IS DISTINCT FROM old.slug AND (f.source_markdown_slug IS DISTINCT FROM old.slug OR ${conversationRowSql('f')})
        AND (SELECT count(*) FROM derivation_inputs x WHERE x.derived_table = 'facts' AND x.derived_id = f.id::text AND x.input_table = 'pages') = 1
      ORDER BY f.id FOR UPDATE OF f`, [...params, leaving]);
  if (!rows.length) return [];
  const moves = JSON.stringify(rows.map(r => ({ ...r, id: Number(r.id), new_id: String(r.new_id) })));
  const given = "jsonb_to_recordset($1::text::jsonb) AS m(id bigint, old_id text, old_slug text, new_id text, new_slug text, tier text, chat boolean, old_window text, new_window text)";
  await exec(`DELETE FROM derivation_inputs d USING ${given} WHERE d.derived_table = 'facts' AND d.derived_id = m.id::text
    AND (d.input_table = 'pages' AND d.input_id = m.old_id OR d.input_table = '${RESTATING_PAGES}' AND d.input_id = m.new_id
      OR m.chat AND d.input_table = '${RESTATING_WINDOWS}' AND d.input_id = m.new_window)`, [moves]);
  await exec(`INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id)
    SELECT 'facts', f.id::text, e.input_table, e.input_id, f.source_id FROM ${given} JOIN facts f ON f.id = m.id
      CROSS JOIN LATERAL (VALUES ('pages', m.new_id)${purge || droppedBy ? '' : `, ('${RESTATING_PAGES}', m.old_id), ('${RESTATING_WINDOWS}', CASE WHEN m.chat THEN m.old_id || ':' || m.old_window END)`}) AS e(input_table, input_id)
      WHERE e.input_id IS NOT NULL ON CONFLICT DO NOTHING`, [moves]);
  // The fact may still name the leaving page by a name from before a rename.
  const named = (slug: string) => `(${slug} = m.old_slug OR EXISTS (SELECT 1 FROM ${RENAMES} e WHERE e.source_id = f.source_id AND e.old_slug = ${slug} AND e.new_slug = m.old_slug))`;
  const session = "substr(f.source_session, strpos(f.source_session, ':') + 1)", head = "split_part(f.context, ' ', 1)";
  const page = "substr(f.source_session, length('connector:' || f.source_id || ':') + 1)";
  await keepingTrust(exec, () => exec(`UPDATE facts f SET
      source_session = CASE WHEN (starts_with(f.source_session, 'put_page:') OR starts_with(f.source_session, 'sync:')) AND ${named(session)} THEN split_part(f.source_session, ':', 1) || ':' || m.new_slug
        WHEN starts_with(f.source_session, 'connector:' || f.source_id || ':') AND ${named(page)} THEN 'connector:' || f.source_id || ':' || m.new_slug ELSE f.source_session END,
      context = CASE WHEN f.source IN (${CONTEXT_PROVENANCE_SOURCES_SQL}) AND ${named(head)} THEN m.new_slug || substr(f.context, length(${head}) + 1) ELSE f.context END,
      trust_tier = CASE WHEN ${trustRankSql('m.tier')} < ${trustRankSql('f.trust_tier')} THEN m.tier ELSE f.trust_tier END
    FROM ${given} WHERE f.id = m.id`, [moves]));
  for (const row of rows.filter(r => r.chat)) await keepingTrust(exec, () => fileOnConversation(exec, Number(row.id), row.new_slug, row.new_window));
  return rows.map(r => Number(r.id));
}

/** A conversation's facts are filed on it: the fact takes the next row there, in the window that states it, and without its slot when that page fills the slot already. */
const fileOnConversation = (exec: Raw, id: number, slug: string, window: string | null) => exec(`UPDATE facts f SET source_markdown_slug = $2,
      source_window = CASE WHEN $3::text IS NOT NULL THEN jsonb_build_object('occurrence_id', split_part($3, ':', 2)::bigint, 'window_ordinal', split_part($3, ':', 3)::bigint, 'window_text_sha', split_part($3, ':', 4)) END,
      row_num = (SELECT COALESCE(max(x.row_num) + 1, 0) FROM facts x WHERE x.source_id = f.source_id AND x.source_markdown_slug = $2),
      dimension = CASE WHEN s.free THEN f.dimension END, value = CASE WHEN s.free THEN f.value END, value_hash = CASE WHEN s.free THEN f.value_hash END, dim_status = CASE WHEN s.free THEN f.dim_status END
    FROM (SELECT o.id, NOT EXISTS (SELECT 1 FROM facts x WHERE x.source_id = o.source_id AND x.source_markdown_slug = $2 AND x.entity_slug = o.entity_slug
      AND x.dimension = o.dimension AND x.value_hash = o.value_hash AND x.valid_from = o.valid_from) AS free FROM facts o WHERE o.id = $1) s
    WHERE f.id = $1 AND s.id = f.id`, [id, slug, window]);

/** A change of `context` would otherwise give the fact the trust of whoever deletes the note. */
async function keepingTrust<T>(exec: Raw, run: () => Promise<T>): Promise<T> {
  const set = (value: string) => exec("SELECT set_config('gbrain.write_trust_keep', $1, true)", [value]);
  const [row] = await exec<{ keep: string | null }>("SELECT current_setting('gbrain.write_trust_keep', true) AS keep", []);
  const before = row?.keep ?? '';
  await set([...new Set([...before.split(',').filter(Boolean), 'facts'])].join(','));
  const result = await run();
  await set(before);
  return result;
}

/** Whether `passOnPageFacts` has anything to do. */
export async function hasPageFactsToPassOn(exec: Raw, sourceId: string, slug: string, facts: readonly number[]): Promise<boolean> {
  const rows = await exec(`SELECT 1 WHERE EXISTS (SELECT 1 FROM pages p JOIN derivation_inputs d ON d.input_table = '${RESTATING_PAGES}' AND d.input_id = p.id::text WHERE p.source_id = $1 AND p.slug = $2)
    OR EXISTS (SELECT 1 FROM unnest($3::bigint[]) AS f(id) JOIN derivation_inputs d ON d.derived_table = 'facts' AND d.derived_id = f.id::text AND d.input_table = '${RESTATING_PAGES}')`, [sourceId, slug, [...facts]]);
  return rows.length > 0;
}

/** The page's text is replaced or gone: what it stated beside another note it no longer does, and what was read from it passes to a note that still states it. Returns the facts that passed. */
export async function passOnPageFacts(exec: Raw, sourceId: string, slug: string, facts: readonly number[]): Promise<number[]> {
  await exec(`DELETE FROM derivation_inputs d USING pages p, derivation_inputs r WHERE p.source_id = $1 AND p.slug = $2
    AND r.input_table = '${RESTATING_PAGES}' AND r.input_id = p.id::text AND r.derived_table = 'facts' AND d.derived_table = 'facts' AND d.derived_id = r.derived_id
    AND (d.input_table = '${RESTATING_PAGES}' AND d.input_id = r.input_id OR d.input_table = '${RESTATING_WINDOWS}' AND starts_with(d.input_id, r.input_id || ':'))`, [sourceId, slug]);
  return facts.length ? handOverRestatedFacts(exec, { sourceId, facts, droppedBy: slug }) : [];
}
