/**
 * The facts of a page that is about to go for good keep the readers it left them. A fact is judged by the pages it is on,
 * about, or came from, so once such a page's row is gone nothing would say who may read the fact. Every path that deletes
 * page rows asks here first, in the same transaction.
 */
import type { BrainEngine } from '../engine.ts';
import { OWNER_ONLY_PRESENT_OR_HELD_SQL } from '../access/owner-only.ts';
import { MEMBER_PAGE_PREFIX } from '../access/principals.ts';
import { ownerOnlyReadsCompleteExpr } from '../access/reads-complete-sql.ts';
import { withdrawnFactHiddenSql } from '../eligibility/sql.ts';
import { isRenamedKeySql, NAME_KEY_PAGE_DIRS, nameKeyPagesSql } from '../entities/basename-dirs.ts';
import { opError } from '../ops/contract.ts';
import { derivationPrivateSql, derivedPageSql, namesReadersSql, originAllowedSql, privacyPartSql } from '../search/private-visibility.ts';
import { closedInputKeySql } from './private-fact-pages.ts';
import { factProvenanceSlugSql } from './provenance-slug-sql.ts';
import { writtenUnderAnotherPageSql } from './rename-records-sql.ts';
import { unbackedEntitySql, withdrawalCoversRowSql } from './withdrawal-schema.ts';

/** The purge-style slug a merged or vacated tombstone keeps; `~` is outside the slug grammar, so no file or write can claim it. */
export function purgedSlug(slug: string, pageId: number): string {
  return `${slug}~purged-${pageId}`;
}

/** The tables that say who may read a page and which facts it judges. */
const PAGE_READER_TABLES = [
  'pages', 'page_versions', 'sources', 'facts', 'links', 'derivation_inputs', 'needs_rederive', 'slug_aliases', 'slug_rename_history',
  'access_rules', 'access_pending_coverage', 'access_policy_state', 'access_group_members',
] as const;
/** Every table whose hidden rows would make a guard below pass, or drop an edge it should have kept: the owner-only lineage also walks takes and timeline entries. */
export const GUARD_TABLES = [...PAGE_READER_TABLES, 'takes', 'timeline_entries'] as const;

export const readsCompleteSql = (tables: readonly string[]) => `NOT EXISTS (
  SELECT 1 FROM pg_catalog.unnest(ARRAY[${tables.map(t => `'public.${t}'`).join(',')}]::text[]) AS guard(rel)
   WHERE pg_catalog.to_regclass(guard.rel) IS NULL
      OR NOT (${ownerOnlyReadsCompleteExpr('pg_catalog.to_regclass(guard.rel)', "'r'")}))`;

/** This role sees every row that decides which facts `narrowJudgedFacts` changes, and may change every fact. */
export const FACTS_NARROWABLE_SQL = `(${readsCompleteSql(['facts', 'sources', 'derivation_inputs', 'needs_rederive', 'fact_withdrawals', 'fact_purges'])}
  AND COALESCE(${ownerOnlyReadsCompleteExpr("pg_catalog.to_regclass('public.facts')", "'w'")}, false))`;

export const EDGES = "pg_catalog.to_regclass('public.derivation_inputs')";
/** The schema has the function and this role may call it. */
export const callableSql = (fn: string) => `COALESCE(pg_catalog.has_function_privilege(pg_catalog.to_regprocedure('${fn}'), 'EXECUTE'), false)`;

/** No label, privacy or access rule of page row `p`, its origins included, keeps a fact derived from it from any reader. Owner-only data is judged apart. */
export const openToEveryReaderSql = (p: string) => `(NOT ${derivationPrivateSql(p)} AND ${privacyPartSql(p)} AND ${originAllowedSql(p)} AND ${p}.page_readers IS NULL
    AND NOT starts_with(${p}.slug, '${MEMBER_PAGE_PREFIX}') AND NOT COALESCE(${p}.frontmatter ? 'quarantine', false)
    AND NOT EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'pages' AND nr.derived_id = ${p}.id::text))`;

/** The bare name a fact may use for the page `slug` (`alice` for `people/alice`), which reads as that page. */
const nameKeySql = (slug: string) => `(CASE WHEN split_part(${slug}, '/', 1) IN (${NAME_KEY_PAGE_DIRS.map(dir => `'${dir}'`).join(', ')}) AND split_part(${slug}, '/', 3) = '' THEN split_part(${slug}, '/', 2) END)`;
/** The facts about a page of CTE `gone` by a name written the way a file name or a name with signs is (`c--plus--plus` for `products/c`). Each such name is expanded once. */
const FACTS_ABOUT_GONE_BY_RENAMED_KEY_SQL = `SELECT e.id::text AS id, g.id AS page FROM (SELECT DISTINCT n.source_id, n.entity_slug FROM facts n WHERE n.source_id IN (SELECT source_id FROM gone) AND ${isRenamedKeySql('n.entity_slug')}) name
      CROSS JOIN LATERAL unnest(${nameKeyPagesSql('name.entity_slug')}) AS about(slug)
      JOIN gone g ON g.source_id = name.source_id AND g.slug = about.slug
      JOIN facts e ON e.source_id = name.source_id AND e.entity_slug = name.entity_slug`;
/** The facts derived from the pages of CTE `gone` (`id`, `source_id`, `slug`), by id or slug: the fact's id as text, and the page's. */
const FACTS_DERIVED_FROM_GONE_SQL = `SELECT d.derived_id AS id, g.id AS page FROM gone g CROSS JOIN LATERAL (VALUES (g.id::text), (g.source_id || ':' || g.slug)) k(key)
      JOIN derivation_inputs d ON d.input_table = 'pages' AND d.input_id = k.key AND d.derived_table = 'facts'`;
/**
 * The same, with the facts of a page's own source that are held on it, about it (by its slug or bare name), or extracted from it under this or an
 * earlier slug. A fact written while another page had that earlier slug is that page's.
 */
const FACTS_JUDGED_BY_GONE_SQL = `${FACTS_DERIVED_FROM_GONE_SQL}
    UNION SELECT h.id::text, g.id FROM gone g JOIN facts h ON h.source_id = g.source_id AND h.source_markdown_slug = g.slug
    UNION SELECT e.id::text, g.id FROM gone g CROSS JOIN LATERAL (VALUES (g.slug), (${nameKeySql('g.slug')})) n(name) JOIN facts e ON e.source_id = g.source_id AND e.entity_slug = n.name
    UNION ${FACTS_ABOUT_GONE_BY_RENAMED_KEY_SQL}
    UNION SELECT f.id::text, p.id FROM gone p JOIN facts f ON f.source_id = p.source_id AND ${factProvenanceSlugSql('f')} = p.slug
    UNION SELECT f.id::text, p.id FROM gone p CROSS JOIN LATERAL (SELECT a.alias_slug FROM slug_aliases a WHERE a.source_id = p.source_id AND a.canonical_slug = p.slug
        UNION SELECT r.old_slug FROM slug_rename_history r WHERE r.source_id = p.source_id AND r.new_slug = p.slug) earlier(name)
      JOIN facts f ON f.source_id = p.source_id AND ${factProvenanceSlugSql('f')} = earlier.name WHERE NOT ${writtenUnderAnotherPageSql('earlier.name')}`;
/** Fact id `id` (text) as the number it is. */
const factIdSql = (id: string) => `(CASE WHEN ${id} ~ '^[0-9]{1,18}$' THEN ${id}::bigint END)`;

/**
 * Runs `write` with the facts of `sourceIds` writable: on a managed brain a transaction may change only the sources it holds
 * (`gbrain_require_managed_writer`), and a page that goes can have judged facts in others. The setting goes back afterwards.
 */
async function withSourcesWritable(tx: Pick<BrainEngine, 'executeRaw'>, sourceIds: readonly string[], write: () => Promise<unknown>): Promise<void> {
  const [now] = await tx.executeRaw<{ held: string }>("SELECT COALESCE(pg_catalog.current_setting('gbrain.write_sources', true), '') AS held");
  const held = now?.held ?? '', allow = (sources: string) => tx.executeRaw("SELECT pg_catalog.set_config('gbrain.write_sources', $1, true)", [sources]);
  await allow(JSON.stringify([...new Set([...JSON.parse(held || '[]') as string[], ...sourceIds])]));
  await write();
  await allow(held);
}

/** `unbackedEntitySql` of fact `f` as it will be once the pages of `$1` are gone. */
const LEFT_UNBACKED_SQL = `COALESCE(strpos(f.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages b WHERE b.source_id = f.source_id AND b.slug = f.entity_slug AND b.deleted_at IS NULL
      AND NOT COALESCE(b.id = ANY($1::bigint[]), false)), false)`;
/**
 * The facts of CTE `rows` whose claim was purged or withdrawn as `private`. The purge refuses that claim as `private` again,
 * in any row (facts/purge-schema.ts), and a withdrawal ends an active row that takes the label (withdrawal-schema.ts), or
 * reaches it once the page its bare name stands for is among those that go (`$1`), so these keep the one they have.
 */
const SETTLED_AS_PRIVATE_SQL = (rows: string) => `SELECT f.id FROM ${rows} f JOIN fact_purges p ON p.source_id = f.source_id AND p.fact_hash = gbrain_fact_fingerprint(f.fact) AND p.visibility = 'private'
      WHERE p.subject = '*' OR p.subject = f.entity_slug OR ${unbackedEntitySql('f')}
    UNION SELECT f.id FROM ${rows} f JOIN fact_withdrawals w ON w.source_id = f.source_id AND w.visibility = 'private' AND w.fact_hash IN (gbrain_fact_fingerprint(f.fact), gbrain_fact_fingerprint_v1(f.fact))
      WHERE f.expired_at IS NULL AND ${withdrawalCoversRowSql('w', 'f', LEFT_UNBACKED_SQL)}`;

/**
 * Locks the sources of the pages in `scope` and of the facts in `judged`. It comes before any page or fact is locked: a withdrawal or
 * purge holds its source first, and recording an input needs a key share of the fact's.
 */
const lockSources = (tx: Pick<BrainEngine, 'executeRaw'>, scope: string, judged: string, params: unknown[]) => tx.executeRaw(`WITH ${judged} SELECT s.id FROM sources s
  WHERE s.id IN (SELECT p.source_id FROM pages p WHERE ${scope} UNION SELECT f.source_id FROM facts f WHERE f.id IN (SELECT ${factIdSql('j.id')} FROM judged j)) AND ($2::text IS NULL OR true)
  ORDER BY s.id FOR KEY SHARE OF s`, params);

/**
 * Makes the `world` facts among `judged` (a CTE of fact ids, as text) `private`, so they keep the readers a page about to
 * go or to give up its slug left them, and the owner keeps reading them. One whose claim was
 * purged or withdrawn as `private` stays as it is: a delete never hides a fact from the owner. A claim withdrawn as `world`
 * keeps that label, which its withdrawal matches by.
 *
 * The facts are locked first, whatever their label: a write that is making one `world` commits before they are read, or
 * waits and then finds the page gone. `params` starts with the ids of the pages that go. `record` is a CTE that writes, with its last parameter in `recordParams`.
 */
async function narrowJudgedFacts(tx: Pick<BrainEngine, 'executeRaw'>, judged: string, params: unknown[], opts: { only?: string; record?: string; recordParams?: unknown[] } = {}): Promise<void> {
  const { only = '', record, recordParams = [] } = opts;
  const [locked] = await tx.executeRaw<{ sources: string[] | null }>(`WITH ${judged} SELECT array_agg(DISTINCT l.source_id) AS sources FROM (SELECT f.source_id FROM facts f WHERE f.id IN (SELECT ${factIdSql('j.id')} FROM judged j) ${only} ORDER BY f.id FOR UPDATE OF f) l`, params);
  if (!locked?.sources) return;
  await withSourcesWritable(tx, locked.sources, () => tx.executeRaw(`WITH ${judged},${record ? ` recorded AS (${record}),` : ''}
    shared AS MATERIALIZED (SELECT f.id, f.source_id, f.source_markdown_slug, f.row_num, f.fact, f.entity_slug, f.expired_at FROM facts f
      WHERE f.id IN (SELECT ${factIdSql('j.id')} FROM judged j) AND f.visibility = 'world' ${only} AND ${withdrawnFactHiddenSql('f')}),
    settled AS MATERIALIZED (${SETTLED_AS_PRIVATE_SQL('shared')}),
    narrowed AS (UPDATE facts f SET visibility = 'private' FROM shared s WHERE f.id = s.id AND s.id NOT IN (SELECT id FROM settled))
    SELECT 1`, [...params, ...recordParams]));
}

const factsUnreachable = () => opError('facts_left_behind',
  'This database login cannot read or change every fact that came from the pages this would delete or retire, so nothing was changed. Run the same command as the owner of the database tables.',
  'Run the same command again with a database login that owns the brain\'s tables.');

/** Facts and the pages that judged them, recorded as inputs by page id (or by `key`): another page may take the slug later, never the id. */
const recordJudgedSql = (keys = 'SELECT j.page::text') => `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
      SELECT DISTINCT 'facts', f.id::text, 'pages', k.key, f.source_id FROM judged j JOIN facts f ON f.id = ${factIdSql('j.id')} CROSS JOIN LATERAL (${keys}) k(key)`;
/** The member whose own page is `slug` (SQL) may read page `p`: it names no readers, or names the member itself or by a group, and so do its folder rules. `ownerOnly` adds, as ` OR ...`, what keeps `p` with the owner. */
const memberReadsPageSql = (p: string, slug: string, ownerOnly: string) => {
  const member = `substr(${slug}, ${MEMBER_PAGE_PREFIX.length + 1})`;
  const named = (readers: string) => `(${readers} && ARRAY['member:' || ${member}] OR EXISTS (SELECT 1 FROM access_group_members gm WHERE gm.member_id = ${member} AND 'group:' || gm.group_id = ANY(${readers})))`;
  return `(${privacyPartSql(p)} AND ${originAllowedSql(p)}
    AND NOT (gbrain_access_pending_covers(${p}.source_id, ${p}.slug)${ownerOnly}) AND (CASE WHEN ${p}.page_readers IS NULL THEN NOT ${namesReadersSql(p)} ELSE ${named(`${p}.page_readers`)} END)
    AND NOT EXISTS (SELECT 1 FROM unnest(${p}.folder_rule_ids) AS covering(id) WHERE NOT EXISTS (SELECT 1 FROM access_rules rule WHERE rule.source_id || ':' || rule.rule_id = covering.id AND ${named('rule.readable_by')})))`;
};
/**
 * The keys above, with one more for a fact on a member's own page that came from a page this member cannot read, or from one in another source, where the member may have no access: a private
 * fact there is the member's to read, and once the page is gone only this record says it is not (`cameFromClosedPageSql`). The member's page may be gone
 * itself, or closed to the member for now: its next fact, or the owner, brings it back with the facts still filed there. A quarantined page reads to nobody.
 * `closed`: the page row is older than the purge that found it closed, so it does not say who could read it then.
 */
const readerKeysSql = (ownerOnly: string, key = 'j.page::text', closed = false) => `SELECT ${key} UNION ALL SELECT ${closedInputKeySql('p.id::text')} FROM pages p
        WHERE p.id = j.page AND starts_with(f.source_markdown_slug, '${MEMBER_PAGE_PREFIX}') AND (${closed} OR p.source_id <> f.source_id OR COALESCE(p.frontmatter ? 'quarantine', false)
          OR NOT COALESCE(${memberReadsPageSql('p', 'f.source_markdown_slug', ownerOnly)}, false))`;

/** What `narrowJudgedFacts` reads besides the pages and facts themselves. */
const NARROWING_TABLES = ['needs_rederive', 'fact_withdrawals', 'fact_purges'] as const;

/**
 * Makes facts `private` that came from page `pageId`, which a repeated purge found not open to everyone, and records the page as their
 * input. Returns those that could not take the label, because their claim was purged or withdrawn as `private`.
 */
export async function keepFactsPrivate(tx: Pick<BrainEngine, 'executeRaw'>, pageId: number, ids: readonly number[]): Promise<number[]> {
  if (!ids.length) return [];
  const params = [[pageId], [...ids]], judged = 'judged AS MATERIALIZED (SELECT kf.id::text AS id, unnest($1::bigint[]) AS page FROM facts kf WHERE kf.id = ANY($2::bigint[]))';
  const tables = ['derivation_inputs', ...NARROWING_TABLES], found = await tx.executeRaw<{ t: string }>(`SELECT t FROM unnest($1::text[]) AS t WHERE pg_catalog.to_regclass('public.' || t) IS NOT NULL`, [tables]);
  if (found.length === tables.length) {
    await narrowJudgedFacts(tx, judged, params, { record: `${recordJudgedSql(`SELECT j.page::text UNION ALL SELECT ${closedInputKeySql('j.page::text')} WHERE starts_with(f.source_markdown_slug, '${MEMBER_PAGE_PREFIX}')`)} ON CONFLICT DO NOTHING` });
  } else {
    const sources = await tx.executeRaw<{ source_id: string }>('SELECT DISTINCT source_id FROM facts WHERE id = ANY($1::bigint[])', [params[1]]);
    await withSourcesWritable(tx, sources.map(row => row.source_id), () => tx.executeRaw("UPDATE facts SET visibility = 'private' WHERE id = ANY($1::bigint[]) AND visibility = 'world'", [params[1]]));
  }
  return (await tx.executeRaw<{ id: number }>("SELECT id FROM facts WHERE id = ANY($1::bigint[]) AND visibility = 'world'", [params[1]])).map(row => Number(row.id));
}

/**
 * The same on a schema older than the tables the rules above read (a restored archive that replays its purges before its
 * migrations): no page there can be shown to be open, so the facts of every page that goes keep only the owner. Before the
 * tables `narrowJudgedFacts` needs, no claim was purged, so they just become `private`.
 */
async function narrowFactsOfPagesOnOlderSchema(tx: Pick<BrainEngine, 'executeRaw'>, ids: readonly number[] | undefined, leaving: string | undefined, formerSlug: string | undefined, missing: ReadonlySet<string>): Promise<void> {
  if (missing.has('public.facts')) return;
  const edges = !missing.has('public.derivation_inputs'), params = [ids ? [...ids] : null, leaving ?? null, ...(formerSlug === undefined ? [] : [formerSlug])], only = 'AND f.source_id IS DISTINCT FROM $2::text';
  const judged = `gone AS MATERIALIZED (SELECT p.id, p.source_id, ${formerSlug === undefined ? 'p.slug' : '$3::text AS slug'} FROM pages p WHERE CASE WHEN $1::bigint[] IS NULL THEN p.source_id = $2::text ELSE p.id = ANY($1::bigint[]) END),
    judged AS MATERIALIZED (SELECT x.id::text AS id, g.id AS page FROM gone g JOIN facts x ON x.source_id = g.source_id AND (x.source_markdown_slug = g.slug OR x.entity_slug IN (g.slug, ${nameKeySql('g.slug')}) OR ${factProvenanceSlugSql('x')} = g.slug)
      UNION ${FACTS_ABOUT_GONE_BY_RENAMED_KEY_SQL}
      ${edges ? `UNION ${FACTS_DERIVED_FROM_GONE_SQL}` : ''})`;
  if (!NARROWING_TABLES.some(t => missing.has(`public.${t}`))) {
    return narrowJudgedFacts(tx, judged, params, { only, record: edges ? `${recordJudgedSql()} WHERE f.source_id IS DISTINCT FROM $2::text ON CONFLICT DO NOTHING` : undefined });
  }
  const world = `f.visibility = 'world' ${only} AND f.id IN (SELECT ${factIdSql('j.id')} FROM judged j)`;
  const sources = await tx.executeRaw<{ source_id: string }>(`WITH ${judged} SELECT DISTINCT f.source_id FROM facts f WHERE ${world}`, params);
  await withSourcesWritable(tx, sources.map(row => row.source_id), () => tx.executeRaw(`WITH ${judged} UPDATE facts f SET visibility = 'private' WHERE ${world}`, params));
}

/**
 * Page rows are about to go for good, or to give their slug to another page, by id or, with only `leaving`, all pages of that
 * source: the `world` facts judged by one that is not open to every reader keep the readers they had (`narrowJudgedFacts`), and every
 * fact it judged records it as an input by id. Call it before the change, in its transaction; it locks the pages, so none becomes
 * private in between. `leaving` names a source that goes with all its facts, so only facts elsewhere are kept. A login that cannot
 * see and change every such fact is refused, and the pages stay, unless every page it is about to delete is open to every reader. `retiredKey` is the `source:slug` key a page that stays behind, deleted, moves
 * to: the facts record that key, because its own purge later takes what names it by id; `formerSlug` is the slug it had, which the facts name, when it has moved already. `shared` names facts that stay as they are, because
 * the purge a restore repeats left them open to everyone; it never comes with `retiredKey`. `closed`: that purge found the pages not open to
 * everyone, whatever they are here. Returns whether one of the pages is not open to everyone.
 */
export async function keepFactReadersWithoutPages(tx: Pick<BrainEngine, 'executeRaw'>, pages: { ids: readonly number[]; leaving?: undefined; retiredKey?: string; formerSlug?: string; shared?: readonly number[]; closed?: boolean } | { ids?: undefined; leaving: string; retiredKey?: undefined; formerSlug?: undefined; shared?: undefined; closed?: undefined }): Promise<boolean> {
  const { ids, leaving, retiredKey, formerSlug, shared = [], closed = false } = pages;
  if (ids && !ids.length) return false;
  const pageParams: unknown[] = [ids ? [...ids] : null, leaving ?? null], params = formerSlug === undefined ? pageParams : [...pageParams, formerSlug];
  const tables = [...new Set([...GUARD_TABLES, ...NARROWING_TABLES])].map(t => `'public.${t}'`).join(',');
  const [schema] = await tx.executeRaw<{ missing: string[] | null }>(
    `SELECT array_agg(t) AS missing FROM pg_catalog.unnest(ARRAY[${tables}]::text[]) AS t WHERE pg_catalog.to_regclass(t) IS NULL`);
  if (schema?.missing?.length) { await narrowFactsOfPagesOnOlderSchema(tx, ids, leaving, formerSlug, new Set(schema.missing)); return true; }
  const [login] = await tx.executeRaw<{ ready: boolean; lineage_ready: boolean; held: boolean; has_lineage: boolean }>(
    `SELECT ${readsCompleteSql(PAGE_READER_TABLES)} AND ${FACTS_NARROWABLE_SQL} AND COALESCE(${ownerOnlyReadsCompleteExpr(EDGES, "'a'")}, false) AS ready,
      ${readsCompleteSql(['takes', 'timeline_entries', 'owner_only_marks'])} AS lineage_ready, ${OWNER_ONLY_PRESENT_OR_HELD_SQL} AS held,
      ${['gbrain_owner_only_lineage(text,bigint)', 'gbrain_owner_only_lineage_strict(text,bigint)'].map(callableSql).join(' AND ')} AS has_lineage`);
  const scope = ids ? 'p.id = ANY($1::bigint[])' : `$1::bigint[] IS NULL AND p.source_id = $2::text AND EXISTS (SELECT 1 FROM derivation_inputs d WHERE d.input_table = 'pages' AND d.derived_table = 'facts'
    AND d.input_id IN (p.id::text, p.source_id || ':' || p.slug) AND NOT EXISTS (SELECT 1 FROM facts o WHERE o.id = ${factIdSql('d.derived_id')} AND o.source_id = $2::text))`;
  if (login?.ready === false || (login?.held && login.has_lineage && !login.lineage_ready)) {
    await tx.executeRaw(`SELECT count(*) FROM (SELECT 1 FROM pages p WHERE ${scope} AND ($2::text IS NULL OR true) ORDER BY p.id FOR UPDATE) locked`, pageParams);
    const [limited] = await tx.executeRaw<{ found: boolean }>(`SELECT EXISTS (SELECT 1 FROM pages p WHERE ${scope} AND ($2::text IS NULL OR true) AND NOT ${openToEveryReaderSql('p')}) AS found`, pageParams);
    if (closed || limited?.found) throw factsUnreachable();
    return false; // no fact changes readers with an open page; what the login may delete, and of whose, the delete's own guards decide
  }
  // The plain lineage test reads closed what a login or a missing trigger leaves uncertain; a delete's own marks use the strict one.
  const ownerOnly = !login?.held ? '' : login.has_lineage ? " OR gbrain_owner_only_lineage('pages', p.id::bigint) OR gbrain_owner_only_lineage_strict('pages', p.id::bigint)" : ' OR true';
  const judged = `gone AS MATERIALIZED (SELECT p.id, p.source_id, ${formerSlug === undefined ? 'p.slug' : '$3::text AS slug'} FROM pages p WHERE ${scope}${closed ? '' : ` AND (NOT ${openToEveryReaderSql('p')}${ownerOnly})`}),
    judged AS MATERIALIZED (${leaving === undefined ? FACTS_JUDGED_BY_GONE_SQL : FACTS_DERIVED_FROM_GONE_SQL})`;
  await lockSources(tx, scope, judged, params);
  await tx.executeRaw(`SELECT count(*) FROM (SELECT 1 FROM pages p WHERE ${scope} AND ($2::text IS NULL OR true) ORDER BY p.id FOR UPDATE) locked`, pageParams);
  const only = `f.source_id IS DISTINCT FROM $2::text${shared.length ? ' AND f.id <> ALL($3::bigint[])' : ''}`;
  await narrowJudgedFacts(tx, judged, shared.length ? [...params, [...shared]] : params, {
    only: `AND ${only}`, recordParams: retiredKey === undefined ? [] : [retiredKey],
    record: `${recordJudgedSql(readerKeysSql(ownerOnly, retiredKey === undefined ? undefined : `$${params.length + 1}::text`, closed))} WHERE ${only} ON CONFLICT DO NOTHING` });
  const [gone] = await tx.executeRaw<{ closed: boolean }>(`WITH ${judged} SELECT EXISTS (SELECT 1 FROM gone) AS closed WHERE $2::text IS NULL OR true`, params);
  return gone?.closed === true;
}

/**
 * Page `pageId` is about to hand its links to another page and stay behind. A synthesized concept, or a question, has its origins only in
 * those links, and without them it reads as open, so the facts it judges are settled first, by the page as it still is. Call
 * it after the edges that may follow have moved and before the links do, in the same transaction.
 */
export async function keepFactReadersWithoutLinks(tx: Pick<BrainEngine, 'executeRaw'>, pageId: number): Promise<void> {
  const [page] = await tx.executeRaw<{ source_id: string; slug: string }>(`SELECT p.source_id, p.slug FROM pages p WHERE p.id = $1::int AND p.type IN ('concept', 'question') AND ${derivedPageSql('p')}`, [pageId]);
  if (page) await keepFactReadersWithoutPages(tx, { ids: [pageId], retiredKey: `${page.source_id}:${purgedSlug(page.slug, pageId)}` });
}
