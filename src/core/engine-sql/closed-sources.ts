/** Statements of belief/closed-sources.ts: what a restore keeps from every reader but the owner at the machine. */
import { madeFromClosedSourceSql } from '../access/closed-lineage.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

/** Beside each closed source's row, for a database role that may not read that row. */
export const CLOSED_KEY = 'purge_replay.closed.';

/**
 * The marks replays left, by source; null when row-level security hides that row from this database role. Neither the rule commands (access-policy.ts)
 * nor an older version clear them (schema-migrations/v361). The row's prefix '' stands for the whole source.
 */
export async function readClosingMarks(raw: EngineRawRead): Promise<Array<{ source_id: string; marks: string | null }>> {
  return raw<{ source_id: string; marks: string | null }>(`SELECT source_id, max(marks) AS marks FROM (
      SELECT source_id, (detail -> 'purge_replay')::text AS marks FROM access_pending_coverage WHERE prefix = '' AND reason = 'invalid' AND detail -> 'purge_replay' IS NOT NULL
      UNION ALL SELECT substr(key, length($1) + 1), NULL FROM config WHERE starts_with(key, $1) AND gbrain_access_state_unreadable()) closed
    GROUP BY source_id ORDER BY source_id`, [CLOSED_KEY]);
}

/** Whether this brain has the table of the marks; a brain restored from an older backup gets it with its upgrade. */
export async function hasClosingMarks(raw: EngineRawRead): Promise<boolean> {
  return (await raw<{ there: boolean }>("SELECT to_regclass('access_pending_coverage') IS NOT NULL AS there"))[0]?.there === true;
}

/** Adds one replay's mark beside those that are there. One that cannot be understood stays as well. */
export async function addClosingMark(raw: EngineRawRead, sourceId: string, run: string, mark: string): Promise<void> {
  await raw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [sourceId]);
  await raw(`INSERT INTO access_pending_coverage AS c (source_id, prefix, reason, detail) VALUES ($1, '', 'invalid', jsonb_build_object('purge_replay', jsonb_build_object($2::text, $3::text::jsonb)))
    ON CONFLICT (source_id, prefix, reason) DO UPDATE SET detail = CASE jsonb_typeof(c.detail) WHEN 'object' THEN c.detail ELSE '{}'::jsonb END || jsonb_build_object('purge_replay',
      CASE WHEN c.detail -> 'purge_replay' IS NULL THEN '{}'::jsonb WHEN jsonb_typeof(c.detail -> 'purge_replay') = 'object' THEN c.detail -> 'purge_replay' ELSE jsonb_build_object('unread', c.detail -> 'purge_replay') END || (EXCLUDED.detail -> 'purge_replay'))`,
  [sourceId, run, mark]);
  await raw("INSERT INTO config (key, value) VALUES ($1, '1') ON CONFLICT (key) DO NOTHING", [`${CLOSED_KEY}${sourceId}`]);
}

/** Removes a source's marks when they are still exactly these. A row that also stands for a folder rule stays for that rule. */
export async function dropClosingMarks(raw: EngineRawRead, sourceId: string, marks: string): Promise<boolean> {
  const [row] = await raw<{ alone: boolean }>(`SELECT detail - 'purge_replay' = '{}'::jsonb AS alone FROM access_pending_coverage
    WHERE source_id = $1 AND prefix = '' AND reason = 'invalid' AND detail -> 'purge_replay' = $2::text::jsonb FOR UPDATE`, [sourceId, marks]);
  if (!row) return false;
  await raw("SELECT set_config('gbrain.open_closed_source', 'on', true)");
  await raw(row.alone ? "DELETE FROM access_pending_coverage WHERE source_id = $1 AND prefix = '' AND reason = 'invalid'"
    : "UPDATE access_pending_coverage SET detail = detail - 'purge_replay' WHERE source_id = $1 AND prefix = '' AND reason = 'invalid'", [sourceId]);
  await raw("SELECT set_config('gbrain.open_closed_source', '', true)");
  await raw('DELETE FROM config WHERE key = $1', [`${CLOSED_KEY}${sourceId}`]);
  return true;
}

/** Those of `pageIds` that a job made from one of these closed sources. */
export async function listMadeFromClosed(raw: EngineRawRead, closed: readonly string[], pageIds: readonly string[]): Promise<string[]> {
  if (!closed.length || !pageIds.length) return [];
  const { text, params } = renderFragment(sqlFragment`WITH closed_now AS (SELECT unnest(${[...closed]}::text[]) AS source_id)
    SELECT p.id::text AS id FROM pages p WHERE p.id = ANY(${[...pageIds]}::bigint[]) AND ${trustedSql(madeFromClosedSourceSql('pages', 'p', 'SELECT source_id FROM closed_now'))}`);
  return (await raw<{ id: string }>(text, params)).map(r => String(r.id));
}

/** The pages of these facts, and the pages with an entry that names one of them. */
export async function listPagesOfFacts(raw: EngineRawRead, sourceId: string, factIds: readonly number[]): Promise<string[]> {
  if (!factIds.length) return [];
  return (await raw<{ slug: string }>(`SELECT source_markdown_slug AS slug FROM facts WHERE source_id = $1 AND id = ANY($2::bigint[]) AND source_markdown_slug IS NOT NULL
    UNION SELECT slug FROM pages WHERE source_id = $1 AND (compiled_truth ~ $3 OR timeline ~ $3)
    UNION SELECT p.slug FROM pages p JOIN page_body_manifest m ON m.page_id = p.id AND m.staging_id IS NULL AND m.gen_from <= p.body_generation AND (m.gen_to IS NULL OR m.gen_to > p.body_generation)
      JOIN page_segment_texts s ON s.source_id = m.source_id AND s.sha256 = m.sha256
      WHERE p.source_id = $1 AND position('fact_id='::bytea IN s.body) > 0 AND convert_from(s.body, 'UTF8') ~ $3
    UNION SELECT p.slug FROM timeline_entries t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1 AND t.detail ~ $3 ORDER BY 1`,
  [sourceId, [...factIds], `fact_id=(${factIds.join('|')})([^0-9]|$)`])).map(r => r.slug);
}

/** The pages with these ids and the names they have now, deleted ones that can be restored included. */
export async function listPagesById(raw: EngineRawRead, sourceId: string, ids: readonly number[]): Promise<Array<{ id: number; slug: string }>> {
  return ids.length ? (await raw<{ id: number; slug: string }>('SELECT id, slug FROM pages WHERE source_id = $1 AND id = ANY($2::int[]) ORDER BY id', [sourceId, [...ids]])).map(r => ({ id: Number(r.id), slug: r.slug })) : [];
}

/** Those of these facts that are still there, with the page or name they are under now. */
export async function listFactPages(raw: EngineRawRead, sourceId: string, facts: ReadonlyArray<{ id: number; slug: string }>): Promise<Array<{ id: number; slug: string }>> {
  if (!facts.length) return [];
  const rows = await raw<{ id: number; slug: string | null }>('SELECT id, COALESCE(source_markdown_slug, entity_slug) AS slug FROM facts WHERE source_id = $1 AND id = ANY($2::bigint[]) ORDER BY id', [sourceId, facts.map(f => f.id)]);
  return rows.map(r => ({ id: Number(r.id), slug: r.slug ?? facts.find(f => f.id === Number(r.id))!.slug }));
}

/** Facts of `factIds` that are on no page. */
export async function listFactsWithoutPage(raw: EngineRawRead, sourceId: string, factIds: readonly number[]): Promise<number[]> {
  return factIds.length ? (await raw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND id = ANY($2::bigint[]) AND source_markdown_slug IS NULL', [sourceId, [...factIds]])).map(r => Number(r.id)) : [];
}

/** The statements of facts a restore withheld. */
export async function listWithheldStatements(raw: EngineRawRead, sourceId: string, factIds: readonly number[]): Promise<string[]> {
  return factIds.length ? (await raw<{ fact: string }>('SELECT DISTINCT fact FROM facts WHERE source_id = $1 AND id = ANY($2::bigint[])', [sourceId, [...factIds]])).map(r => r.fact) : [];
}

/** The take in row `row` of a page. */
export async function listTakeIds(raw: EngineRawRead, sourceId: string, slug: string, row: number): Promise<number[]> {
  return (await raw<{ id: number }>('SELECT k.id FROM takes k JOIN pages p ON p.id = k.page_id WHERE p.source_id = $1 AND p.slug = $2 AND k.row_num = $3', [sourceId, slug, row])).map(r => Number(r.id));
}

/** What an undecided fact or take says, for its owner at the terminal. */
export async function readUndecidedText(raw: EngineRawRead, item: { kind: 'fact' | 'take'; id: number }): Promise<string | null> {
  return (await raw<{ text: string }>(item.kind === 'fact' ? 'SELECT fact AS text FROM facts WHERE id = $1' : 'SELECT claim AS text FROM takes WHERE id = $1', [item.id]))[0]?.text ?? null;
}
