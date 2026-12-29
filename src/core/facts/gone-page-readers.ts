/**
 * The facts of a page that is about to go for good keep the readers it left them. A fact is judged by the pages it is on,
 * about, or came from, so once such a page's row is gone nothing would say who may read the fact. Every path that deletes
 * page rows asks here first, in the same transaction.
 */
import type { BrainEngine } from '../engine.ts';
import { OWNER_ONLY_PRESENT_OR_HELD_SQL } from '../access/owner-only.ts';
import { MEMBER_PAGE_PREFIX } from '../access/principals.ts';
import { ownerOnlyReadsCompleteExpr } from '../access/reads-complete-sql.ts';
import { WITHDRAWALS_READABLE_SQL, withdrawnFactHiddenSql } from '../eligibility/sql.ts';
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

/** Page row `p` is private or limited to some readers: by its own mark, its readers, a folder rule, its origins, or as a member's own page. Owner-only data is judged apart. */
export const limitedPageSql = (p: string) => `(${derivationPrivateSql(p)} OR NOT ${privacyPartSql(p)} OR NOT ${originAllowedSql(p)} OR ${p}.page_readers IS NOT NULL
    OR starts_with(${p}.slug, '${MEMBER_PAGE_PREFIX}'))`;

/** No label, privacy or access rule of page row `p`, its origins included, keeps a fact derived from it from any reader. Owner-only data is judged apart. */
export const openToEveryReaderSql = (p: string) => `(NOT ${limitedPageSql(p)} AND NOT COALESCE(${p}.frontmatter ? 'quarantine', false)
    AND NOT EXISTS (SELECT 1 FROM needs_rederive nr WHERE nr.derived_table = 'pages' AND nr.derived_id = ${p}.id::text))`;

/** A page that goes, with the slug its facts name it by. */
interface GonePage { id: number; source_id: string; slug: string }
/** Fact `ids[i]` is judged by page `pages[i]`. */
interface JudgedFacts { ids: string[]; pages: number[] }
/** The bare name a fact may use for the page `slug` (`alice` for `people/alice`), which reads as that page. */
const nameKey = (slug: string): string | undefined => {
  const [dir, name = '', rest = ''] = slug.split('/');
  return !rest && (NAME_KEY_PAGE_DIRS as readonly string[]).includes(dir!) ? name : undefined;
};
/** Which of the names a fact can have for a page are looked up: `derived`, an input by id or slug; `own`, the fact's own columns; `earlier`, those columns with a slug the page had before. */
interface JudgedBy { derived: boolean; own: boolean; earlier: boolean }
/**
 * The facts the pages `gone` judge: those derived from them, by id or slug, and the facts of a page's own source that are held on it, about it (by its
 * slug or a bare name), or extracted from it under this or an earlier slug. A fact written while another page had that earlier slug is that page's.
 * No index covers those columns for an ended fact, so `facts` is read once, however many pages and names there are, and the pages are matched here:
 * the planner, left to join them without table statistics, compared every fact with every other.
 */
async function factsJudgedBy(tx: Pick<BrainEngine, 'executeRaw'>, gone: readonly GonePage[], by: JudgedBy): Promise<JudgedFacts> {
  const judged = new Map<string, Set<number>>(), judge = (fact: string, page: number) => { const pages = judged.get(fact); if (pages) pages.add(page); else judged.set(fact, new Set([page])); };
  const byKey = new Map(gone.flatMap(p => [[String(p.id), p.id], [`${p.source_id}:${p.slug}`, p.id]] as const));
  // Read after `facts`: a fact that arrives between the two reads is found by its input.
  const derivedFacts = async () => {
    if (!gone.length || !by.derived) return;
    const derived = await tx.executeRaw<{ id: string; key: string }>(`SELECT d.derived_id AS id, d.input_id AS key FROM derivation_inputs d
      WHERE d.input_table = 'pages' AND d.input_id = ANY($1::text[]) AND d.derived_table = 'facts'`, [[...byKey.keys()]]);
    for (const row of derived) if (/^[0-9]{1,18}$/.test(row.id)) judge(String(BigInt(row.id)), byKey.get(row.key)!);
  };
  if (gone.length && by.own) {
    const sources = [...new Set(gone.map(p => p.source_id))], slugs = [...new Set(gone.map(p => p.slug))];
    const about = new Map<string, Set<number>>(), earlier = new Map<string, GonePage[]>(), bySlug = new Map(gone.map(p => [`${p.source_id}:${p.slug}`, p]));
    for (const p of gone) for (const name of [p.slug, nameKey(p.slug)]) if (name !== undefined) about.set(`${p.source_id}:${name}`, (about.get(`${p.source_id}:${name}`) ?? new Set()).add(p.id));
    const names = !by.earlier ? [] : await tx.executeRaw<{ source_id: string; slug: string; name: string }>(`SELECT a.source_id, a.canonical_slug AS slug, a.alias_slug AS name FROM slug_aliases a WHERE a.source_id = ANY($1::text[]) AND a.canonical_slug = ANY($2::text[])
      UNION SELECT r.source_id, r.new_slug, r.old_slug FROM slug_rename_history r WHERE r.source_id = ANY($1::text[]) AND r.new_slug = ANY($2::text[])`, [sources, slugs]);
    for (const row of names) {
      const page = bySlug.get(`${row.source_id}:${row.slug}`);
      if (page) earlier.set(`${row.source_id}:${row.name}`, [...earlier.get(`${row.source_id}:${row.name}`) ?? [], page]);
    }
    const found = await tx.executeRaw<{ id: string; source_id: string; held_on: string | null; about: string | null; origin: string | null; named: string[] | null }>(`WITH near AS MATERIALIZED (
        SELECT * FROM (SELECT f.id, f.source_id, f.source_markdown_slug AS held_on, f.entity_slug AS about, ${factProvenanceSlugSql('f')} AS origin, ${isRenamedKeySql('f.entity_slug')} AS renamed
          FROM facts f WHERE f.source_id = ANY($1::text[]) OFFSET 0) x
        WHERE x.held_on = ANY($2::text[]) OR x.about = ANY($3::text[]) OR x.origin = ANY($4::text[]) OR x.renamed),
      renamed AS MATERIALIZED (SELECT n.source_id, n.about, n.pages FROM (SELECT d.source_id, d.about, ${nameKeyPagesSql('d.about')} AS pages FROM (SELECT DISTINCT source_id, about FROM near WHERE renamed) d OFFSET 0) n WHERE n.pages && $2::text[])
      SELECT x.id::text AS id, x.source_id, x.held_on, x.about, x.origin, r.pages AS named FROM near x LEFT JOIN renamed r ON x.renamed AND r.source_id = x.source_id AND r.about = x.about
      WHERE x.held_on = ANY($2::text[]) OR x.about = ANY($3::text[]) OR x.origin = ANY($4::text[]) OR r.about IS NOT NULL`,
    [sources, slugs, [...new Set(gone.flatMap(p => [p.slug, nameKey(p.slug) ?? p.slug]))], [...new Set([...slugs, ...names.map(row => row.name)])]]);
    await derivedFacts();
    const earlierName: { fact: string; page: GonePage; name: string }[] = [];
    for (const fact of found) {
      for (const slug of [fact.held_on, fact.origin, ...fact.named ?? []]) { const page = slug === null ? undefined : bySlug.get(`${fact.source_id}:${slug}`); if (page) judge(fact.id, page.id); }
      for (const page of fact.about === null ? [] : about.get(`${fact.source_id}:${fact.about}`) ?? []) judge(fact.id, page);
      for (const page of fact.origin === null ? [] : earlier.get(`${fact.source_id}:${fact.origin}`) ?? []) if (!judged.get(fact.id)?.has(page.id)) earlierName.push({ fact: fact.id, page, name: fact.origin! });
    }
    if (earlierName.length) {
      const own = await tx.executeRaw<{ id: string; page: number }>(`SELECT f.id::text AS id, p.id AS page FROM unnest($1::text[]::bigint[], $2::bigint[], $3::text[], $4::text[]) AS c(fact, page, slug, name)
        JOIN facts f ON f.id = c.fact CROSS JOIN LATERAL (SELECT c.page AS id, c.slug AS slug) p WHERE NOT ${writtenUnderAnotherPageSql('c.name')}`,
      [earlierName.map(c => c.fact), earlierName.map(c => c.page.id), earlierName.map(c => c.page.slug), earlierName.map(c => c.name)]);
      for (const row of own) judge(row.id, Number(row.page));
    }
  } else await derivedFacts();
  const pairs = [...judged].flatMap(([fact, on]) => [...on].map(page => [fact, page] as const));
  return { ids: pairs.map(([fact]) => fact), pages: pairs.map(([, page]) => page) };
}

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

/** `unbackedEntitySql` of fact `f` as it will be once the pages of `$5` are gone. */
const LEFT_UNBACKED_SQL = `COALESCE(strpos(f.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages b WHERE b.source_id = f.source_id AND b.slug = f.entity_slug AND b.deleted_at IS NULL
      AND NOT COALESCE(b.id = ANY($5::bigint[]), false)), false)`;
/**
 * Makes facts `$1` (of source `$2`, with fingerprints `$3` and `$4`) `private`, except these. One whose claim was purged or withdrawn as `private` may not
 * take the label: the purge refuses that claim as `private` again, in any row (facts/purge-schema.ts), and a withdrawal ends an active row that takes it
 * (withdrawal-schema.ts), or reaches it once the page its bare name stands for is among those that go (`$5`). Nor may one withdrawn as `world`, whose
 * withdrawal matches it by that label. The records are read once for all the claims, and only the facts that meet one are looked at closer. It is one
 * statement, so no record comes between the check and the change.
 */
const NARROW_SQL = `WITH claims AS MATERIALIZED (SELECT * FROM unnest($1::text[]::bigint[], $2::text[], $3::text[], $4::text[]) AS c(id, source_id, hash, hash_v1)),
    records AS MATERIALIZED (SELECT p.source_id, p.fact_hash AS hash, p.subject, 'purged' AS kind FROM fact_purges p WHERE p.source_id = ANY($2::text[]) AND p.visibility = 'private' AND p.fact_hash = ANY($3::text[])
      UNION ALL SELECT w.source_id, w.fact_hash, w.subject, CASE w.visibility WHEN 'private' THEN 'withdrawn' ELSE 'shared' END FROM fact_withdrawals w WHERE w.source_id = ANY($2::text[]) AND w.fact_hash = ANY($3::text[] || $4::text[])),
    met AS MATERIALIZED (SELECT c.id, r.subject, r.hash, r.kind FROM records r JOIN claims c ON c.source_id = r.source_id AND r.hash IN (c.hash, c.hash_v1)),
    settled AS MATERIALIZED (SELECT DISTINCT f.id FROM met w JOIN facts f ON f.id = w.id
      WHERE CASE w.kind WHEN 'purged' THEN w.hash = gbrain_fact_fingerprint(f.fact) AND (w.subject = '*' OR w.subject = f.entity_slug OR ${unbackedEntitySql('f')})
        WHEN 'withdrawn' THEN f.expired_at IS NULL AND ${withdrawalCoversRowSql('w', 'f', LEFT_UNBACKED_SQL)} ELSE NOT ${withdrawnFactHiddenSql('f')} END),
    narrowed AS (UPDATE facts SET visibility = 'private' WHERE id = ANY($1::text[]::bigint[]) AND visibility = 'world' AND id NOT IN (SELECT id FROM settled))
    SELECT 1`;
/** The triggers on `facts` run for each fact that changes, so a page with thousands of them never puts all of that under one statement's time limit. */
const NARROWED_PER_STATEMENT = 500;
/** Makes the `world` facts among `ids`, which are locked, `private` where they may be (`NARROW_SQL`), once the pages `going` are gone. Facts of source `leaving` go with it. */
async function narrowFacts(tx: Pick<BrainEngine, 'executeRaw'>, ids: readonly string[], leaving: string | undefined, going: readonly number[] | undefined): Promise<void> {
  const open = await tx.executeRaw<{ id: string; source_id: string; hash: string; hash_v1: string }>(`SELECT f.id::text AS id, f.source_id, gbrain_fact_fingerprint(f.fact) AS hash, gbrain_fact_fingerprint_v1(f.fact) AS hash_v1 FROM facts f
    WHERE f.id = ANY($1::text[]::bigint[]) AND f.visibility = 'world' AND f.source_id IS DISTINCT FROM $2::text AND ${WITHDRAWALS_READABLE_SQL}`, [ids, leaving ?? null]);
  for (let at = 0; at < open.length; at += NARROWED_PER_STATEMENT) {
    const some = open.slice(at, at + NARROWED_PER_STATEMENT);
    await tx.executeRaw(NARROW_SQL, [some.map(f => f.id), some.map(f => f.source_id), some.map(f => f.hash), some.map(f => f.hash_v1), going ? [...going] : null]);
  }
}

/**
 * Runs `work`, whose statements take ids at hand, planned for as many as there are and without compiling them: Postgres prices the reader rules high
 * enough to compile each statement, which took seconds where running it takes milliseconds. The settings go back afterwards; a failure ends the transaction.
 */
async function plannedForItsRows<T>(tx: Pick<BrainEngine, 'executeRaw'>, work: () => Promise<T>): Promise<T> {
  const [was] = await tx.executeRaw<{ jit: string; plans: string }>("SELECT pg_catalog.current_setting('jit') AS jit, pg_catalog.current_setting('plan_cache_mode') AS plans");
  const set = (jit: string, plans: string) => tx.executeRaw("SELECT pg_catalog.set_config('jit', $1, true), pg_catalog.set_config('plan_cache_mode', $2, true)", [jit, plans]);
  await set('off', 'force_custom_plan');
  const done = await work();
  await set(was!.jit, was!.plans);
  return done;
}

/**
 * Locks the sources of the pages `ids` and of the facts in `judged`. It comes before any page or fact is locked: a withdrawal or
 * purge holds its source first, and recording an input needs a key share of the fact's.
 */
const lockSources = (tx: Pick<BrainEngine, 'executeRaw'>, ids: readonly number[], judged: JudgedFacts) => tx.executeRaw(`SELECT s.id FROM sources s
  WHERE s.id IN (SELECT p.source_id FROM pages p WHERE p.id = ANY($1::bigint[]) UNION SELECT f.source_id FROM facts f WHERE f.id = ANY($2::text[]::bigint[]))
  ORDER BY s.id FOR KEY SHARE OF s`, [[...ids], judged.ids]);

/**
 * Makes the `world` facts among the judged `private`, so they keep the readers a page about to
 * go or to give up its slug left them, and the owner keeps reading them. One whose claim was
 * purged or withdrawn as `private` keeps its label: a delete never hides a fact from the owner. So does a claim withdrawn as `world`,
 * which its withdrawal matches by. Those record the page as closed instead, which keeps them with the owner (`sharedFromClosedPageSql`).
 *
 * The facts are locked first, whatever their label: a write that is making one `world` commits before they are read, or
 * waits and then finds the page gone. So `judge` is asked again until every fact it names is locked. `going` are the pages that go, and `leaving` the source whose facts
 * go with it. `record` is a statement that writes (`recordJudgedSql`), with its last parameter in `recordParams`.
 */
async function narrowJudgedFacts(tx: Pick<BrainEngine, 'executeRaw'>, judge: () => Promise<JudgedFacts>, opts: { going?: readonly number[]; leaving?: string; record?: string; recordParams?: unknown[] } = {}): Promise<void> {
  const { going, leaving, record, recordParams = [] } = opts, held = new Set<string>(), sources = new Set<string>();
  let judged = await judge();
  for (let found = judged.ids; found.length; found = judged.ids.filter(id => !held.has(id))) {
    const locked = await tx.executeRaw<{ source_id: string }>('SELECT DISTINCT l.source_id FROM (SELECT f.source_id FROM facts f WHERE f.id = ANY($1::text[]::bigint[]) AND f.source_id IS DISTINCT FROM $2::text ORDER BY f.id FOR UPDATE OF f) l', [found, leaving ?? null]);
    for (const row of locked) sources.add(row.source_id);
    for (const id of found) held.add(id);
    judged = await judge();
  }
  if (!sources.size) return;
  await withSourcesWritable(tx, [...sources], async () => {
    if (record) await tx.executeRaw(record, [judged.ids, judged.pages, leaving ?? null, ...recordParams]);
    await narrowFacts(tx, judged.ids, leaving, going);
    if (record) await tx.executeRaw(recordJudgedSql(LEFT_SHARED_KEY_SQL), [judged.ids, judged.pages, leaving ?? null]);
  });
}

const factsUnreachable = () => opError('facts_left_behind',
  'This database login cannot read or change every fact that came from the pages this would delete or retire, so nothing was changed. Run the same command as the owner of the database tables.',
  'Run the same command again with a database login that owns the brain\'s tables.');

/** Facts and the pages that judged them, recorded as inputs by page id (or by `key`): another page may take the slug later, never the id. */
const recordJudgedSql = (keys = 'SELECT j.page::text') => `INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id)
      SELECT DISTINCT 'facts', f.id::text, 'pages', k.key, f.source_id FROM unnest($1::text[]::bigint[], $2::bigint[]) AS j(id, page) JOIN facts f ON f.id = j.id CROSS JOIN LATERAL (${keys}) k(key) WHERE f.source_id IS DISTINCT FROM $3::text ON CONFLICT DO NOTHING`;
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

/** The key of a judged fact that is still `world`. One on a member's page has its own (`readerKeysSql`): the member may have been able to read the page that goes. */
const LEFT_SHARED_KEY_SQL = `SELECT ${closedInputKeySql('j.page::text')} WHERE f.visibility = 'world' AND NOT starts_with(COALESCE(f.source_markdown_slug, ''), '${MEMBER_PAGE_PREFIX}')`;

/** What `narrowJudgedFacts` reads besides the pages and facts themselves. */
const NARROWING_TABLES = ['needs_rederive', 'fact_withdrawals', 'fact_purges'] as const;

/**
 * Makes facts `private` that came from page `pageId`, which a repeated purge found not open to everyone, and records the page as their
 * input. Returns those that could not take the label, because their claim was purged or withdrawn as `private`.
 */
export async function keepFactsPrivate(tx: Pick<BrainEngine, 'executeRaw'>, pageId: number, ids: readonly number[]): Promise<number[]> {
  if (!ids.length) return [];
  const tables = ['derivation_inputs', ...NARROWING_TABLES], found = await tx.executeRaw<{ t: string }>(`SELECT t FROM unnest($1::text[]) AS t WHERE pg_catalog.to_regclass('public.' || t) IS NOT NULL`, [tables]);
  if (found.length === tables.length) {
    await narrowJudgedFacts(tx, async () => ({ ids: ids.map(String), pages: ids.map(() => pageId) }), { going: [pageId], record: recordJudgedSql(`SELECT j.page::text UNION ALL SELECT ${closedInputKeySql('j.page::text')} WHERE starts_with(f.source_markdown_slug, '${MEMBER_PAGE_PREFIX}')`) });
  } else {
    const sources = await tx.executeRaw<{ source_id: string }>('SELECT DISTINCT source_id FROM facts WHERE id = ANY($1::bigint[])', [[...ids]]);
    await withSourcesWritable(tx, sources.map(row => row.source_id), () => tx.executeRaw("UPDATE facts SET visibility = 'private' WHERE id = ANY($1::bigint[]) AND visibility = 'world'", [[...ids]]));
  }
  return (await tx.executeRaw<{ id: number }>("SELECT id FROM facts WHERE id = ANY($1::bigint[]) AND visibility = 'world'", [[...ids]])).map(row => Number(row.id));
}

/**
 * The same on a schema older than the tables the rules above read (a restored archive that replays its purges before its
 * migrations): no page there can be shown to be open, so the facts of every page that goes keep only the owner. Before the
 * tables `narrowJudgedFacts` needs, no claim was purged, so they just become `private`.
 */
async function narrowFactsOfPagesOnOlderSchema(tx: Pick<BrainEngine, 'executeRaw'>, ids: readonly number[] | undefined, leaving: string | undefined, formerSlug: string | undefined, missing: ReadonlySet<string>): Promise<void> {
  if (missing.has('public.facts')) return;
  const edges = !missing.has('public.derivation_inputs');
  const judge = async () => factsJudgedBy(tx, (await tx.executeRaw<GonePage>('SELECT p.id, p.source_id, COALESCE($3::text, p.slug) AS slug FROM pages p WHERE CASE WHEN $1::bigint[] IS NULL THEN p.source_id = $2::text ELSE p.id = ANY($1::bigint[]) END',
    [ids ? [...ids] : null, leaving ?? null, formerSlug ?? null])).map(p => ({ ...p, id: Number(p.id) })), { derived: edges, own: leaving === undefined, earlier: false });
  if (!NARROWING_TABLES.some(t => missing.has(`public.${t}`))) return narrowJudgedFacts(tx, judge, { going: ids, leaving, record: edges ? recordJudgedSql() : undefined });
  const params = [(await judge()).ids, leaving ?? null], world = "f.visibility = 'world' AND f.source_id IS DISTINCT FROM $2::text AND f.id = ANY($1::text[]::bigint[])";
  const sources = await tx.executeRaw<{ source_id: string }>(`SELECT DISTINCT f.source_id FROM facts f WHERE ${world}`, params);
  await withSourcesWritable(tx, sources.map(row => row.source_id), () => tx.executeRaw(`UPDATE facts f SET visibility = 'private' WHERE ${world}`, params));
}

/**
 * Page rows are about to go for good, or to give their slug to another page, by id or, with only `leaving`, all pages of that
 * source: the `world` facts judged by one that is not open to every reader keep the readers they had (`narrowJudgedFacts`), and every
 * fact it judged records it as an input by id. Call it before the change, in its transaction; it locks the pages, so none becomes
 * private in between. `leaving` names a source that goes with all its facts, so only facts elsewhere are kept. A login that cannot
 * see and change every such fact is refused, and the pages stay, unless every page it is about to delete is open to every reader. `retiredKey` is the `source:slug` key a page that stays behind, deleted, moves
 * to: the facts record that key, because its own purge later takes what names it by id; `formerSlug` is the slug it had, which the facts name, when it has moved already. `shared` names facts that stay as they are, because
 * the purge a restore repeats left them open to everyone; it never comes with `retiredKey`. `closed`: that purge found the pages not open to
 * everyone, whatever they are here. Returns whether one of the pages is not open to everyone. Every permanent deletion of pages
 * comes through here, so the links they state are settled here too (`dropTwinLinks`).
 */
export async function keepFactReadersWithoutPages(tx: Pick<BrainEngine, 'executeRaw'>, pages: { ids: readonly number[]; leaving?: undefined; retiredKey?: string; formerSlug?: string; shared?: readonly number[]; closed?: boolean } | { ids?: undefined; leaving: string; retiredKey?: undefined; formerSlug?: undefined; shared?: undefined; closed?: undefined }): Promise<boolean> {
  const { ids, leaving, retiredKey, formerSlug, shared = [], closed = false } = pages;
  if (ids && !ids.length) return false;
  if (!retiredKey) await dropTwinLinks(tx, ids, leaving);
  const tables = [...new Set([...GUARD_TABLES, ...NARROWING_TABLES])].map(t => `'public.${t}'`).join(',');
  const [schema] = await tx.executeRaw<{ missing: string[] | null }>(
    `SELECT array_agg(t) AS missing FROM pg_catalog.unnest(ARRAY[${tables}]::text[]) AS t WHERE pg_catalog.to_regclass(t) IS NULL`);
  if (schema?.missing?.length) { await narrowFactsOfPagesOnOlderSchema(tx, ids, leaving, formerSlug, new Set(schema.missing)); return true; }
  const [login] = await tx.executeRaw<{ ready: boolean; lineage_ready: boolean; held: boolean; has_lineage: boolean }>(
    `SELECT ${readsCompleteSql(PAGE_READER_TABLES)} AND ${FACTS_NARROWABLE_SQL} AND COALESCE(${ownerOnlyReadsCompleteExpr(EDGES, "'a'")}, false) AS ready,
      ${readsCompleteSql(['takes', 'timeline_entries', 'owner_only_marks'])} AS lineage_ready, ${OWNER_ONLY_PRESENT_OR_HELD_SQL} AS held,
      ${['gbrain_owner_only_lineage(text,bigint)', 'gbrain_owner_only_lineage_strict(text,bigint)'].map(callableSql).join(' AND ')} AS has_lineage`);
  // Of a source that goes only the pages with a fact elsewhere matter: two index reads for each of its pages.
  const pagesInScope = async () => ids ?? (await tx.executeRaw<{ id: number }>(`SELECT p.id FROM pages p WHERE p.source_id = $1::text AND EXISTS (SELECT 1 FROM unnest(ARRAY[p.id::text, p.source_id || ':' || p.slug]) AS k(key) CROSS JOIN LATERAL (
      SELECT 1 FROM derivation_inputs d WHERE d.input_table = 'pages' AND d.input_id = k.key AND d.derived_table = 'facts'
        AND NOT EXISTS (SELECT 1 FROM facts o WHERE o.id = (CASE WHEN d.derived_id ~ '^[0-9]{1,18}$' THEN d.derived_id::bigint END) AND o.source_id = $1::text) LIMIT 1) elsewhere)`, [leaving])).map(p => Number(p.id));
  const lockPages = async () => { await tx.executeRaw('SELECT count(*) FROM (SELECT 1 FROM pages p WHERE p.id = ANY($1::bigint[]) ORDER BY p.id FOR UPDATE) locked', [[...await pagesInScope()]]); };
  return plannedForItsRows(tx, async () => {
    if (login?.ready === false || (login?.held && login.has_lineage && !login.lineage_ready)) {
      await lockPages();
      const [limited] = await tx.executeRaw<{ found: boolean }>(`SELECT EXISTS (SELECT 1 FROM pages p WHERE p.id = ANY($1::bigint[]) AND NOT ${openToEveryReaderSql('p')}) AS found`, [[...await pagesInScope()]]);
      if (closed || limited?.found) throw factsUnreachable();
      return false; // no fact changes readers with an open page; what the login may delete, and of whose, the delete's own guards decide
    }
    // The plain lineage test reads closed what a login or a missing trigger leaves uncertain; a delete's own marks use the strict one.
    const ownerOnly = !login?.held ? '' : login.has_lineage ? " OR gbrain_owner_only_lineage('pages', p.id::bigint) OR gbrain_owner_only_lineage_strict('pages', p.id::bigint)" : ' OR true';
    const kept = new Set(shared.map(String));
    let gone: GonePage[] = [];
    const judge = async (own = leaving === undefined): Promise<JudgedFacts> => {
      gone = (await tx.executeRaw<GonePage>(`SELECT p.id, p.source_id, COALESCE($2::text, p.slug) AS slug FROM pages p WHERE p.id = ANY($1::bigint[])${closed ? '' : ` AND (NOT ${openToEveryReaderSql('p')}${ownerOnly})`}`,
        [[...await pagesInScope()], formerSlug ?? null])).map(p => ({ ...p, id: Number(p.id) }));
      const { ids: facts, pages: on } = await factsJudgedBy(tx, gone, { derived: true, own, earlier: true });
      return { ids: facts.filter(id => !kept.has(id)), pages: on.filter((_, i) => !kept.has(facts[i]!)) };
    };
    await lockSources(tx, await pagesInScope(), await judge(false)); // what only a fact's own columns say is about a page of its own source
    await lockPages();
    await narrowJudgedFacts(tx, () => judge(), { going: ids, leaving, recordParams: retiredKey === undefined ? [] : [retiredKey],
      record: recordJudgedSql(readerKeysSql(ownerOnly, retiredKey === undefined ? undefined : '$4::text', closed)) });
    return gone.length > 0;
  });
}

/**
 * Pages `ids`, or every page of source `leaving`, are about to be deleted. A link one of them states between two other
 * pages stays without its origin (`ON DELETE SET NULL`), and `links` holds one such row per link, so of the rows that
 * would become equal only one stays. Rows are removed only when there are any: a login that may not change links can still delete.
 */
async function dropTwinLinks(tx: Pick<BrainEngine, 'executeRaw'>, ids: readonly number[] | undefined, leaving: string | undefined): Promise<void> {
  const going = (column: string) => (ids ? `${column} = ANY($1::int[])` : `${column} IN (SELECT p.id FROM pages p WHERE p.source_id = $1::text)`);
  const twins = await tx.executeRaw<{ id: number }>(`SELECT l.id FROM links l WHERE ${going('l.origin_page_id')} AND EXISTS (SELECT 1 FROM links o
    WHERE o.from_page_id = l.from_page_id AND o.to_page_id = l.to_page_id AND o.link_type = l.link_type AND o.link_source IS NOT DISTINCT FROM l.link_source
      AND (o.origin_page_id IS NULL OR (o.id < l.id AND ${going('o.origin_page_id')})))`, [ids ? [...ids] : leaving]);
  if (twins.length) await tx.executeRaw('DELETE FROM links WHERE id = ANY($1::int[])', [twins.map(t => Number(t.id))]);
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
