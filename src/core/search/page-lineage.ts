/**
 * Page lineage as SQL text: the pages a page was made from (`derived_from`, an atom's source page, a synthesized concept's
 * inputs, a Life Chronicle event's meeting) and whether one of them keeps it private. private-visibility.ts, which this
 * module and that one import from each other (functions only, nothing runs at load), joins these into the page predicates.
 */
import { engineScopeStore } from '../engine-scope-store.ts';
import { lowestSchemaVersionSeen } from '../migrate-pending.ts';
import { atomMovedOriginPrivateSql, atomOriginSlugsSql } from '../persistence/atom-origin.ts';
import { currentCallerAccess, derivedPageSql, honorAliases, PRIVACY_ALIASES, privateSnapshotFilterFragment, readSchemaVersion } from './private-visibility.ts';

/**
 * The names one page's lineage may lead through before the page is hidden (lineageWalkSql): past it the walk
 * stops, so a chain too long to follow reads as private instead of costing a read without bound.
 */
export const LINEAGE_NAME_LIMIT = 10_000;

/**
 * SQL rows (slug): the names of its own source a page lists in `derived_from` (one or a list), as written; lineageWalkSql
 * takes `.md` as optional. Through an array, which the planner takes for ten rows and not a hundred: lineageWalkSql
 * allocates its hash table for the estimate on every call.
 */
export function declaredOriginNamesSql(p: string): string {
  return `SELECT declared.slug FROM unnest(ARRAY(SELECT jsonb_array_elements_text(
    CASE jsonb_typeof(${p}.frontmatter->'derived_from') WHEN 'array' THEN ${p}.frontmatter->'derived_from'
      WHEN 'string' THEN jsonb_build_array(${p}.frontmatter->'derived_from') ELSE '[]'::jsonb END))) AS declared(slug) WHERE declared.slug IS NOT NULL`;
}

export const chroniclePageSql = (p: string): string => `(${p}.type = 'event' AND ${p}.frontmatter->>'captured_via' LIKE 'life-chronicle:%')`;

/** SQL rows (source_id, slug): the pages, of any source, a synthesized concept or question was made from. */
function conceptInputNamesSql(p: string): string {
  return `SELECT input_page.source_id, input_page.slug FROM links input_link JOIN pages input_page ON input_page.id = input_link.to_page_id
    WHERE input_link.from_page_id = ${p}.id AND input_link.link_source = 'concept-provenance' AND input_link.link_type = 'synthesized_from'`;
}

/** SQL rows (source_id, slug): the pages `p` was made from: `derived_from`, an atom's `source_slug`, a Life Chronicle event's meeting page, a synthesized page's inputs. */
export function pageOriginNamesSql(p: string): string {
  return `SELECT ${p}.source_id, declared_name.slug FROM (${declaredOriginNamesSql(p)}) declared_name
            UNION ALL SELECT ${p}.source_id, ${p}.frontmatter->>'source_slug' WHERE ${p}.type = 'atom'
            UNION ALL SELECT ${p}.source_id, ${p}.frontmatter->'event'->>'depth' WHERE ${chroniclePageSql(p)}
            UNION ALL SELECT inputs.source_id, inputs.slug FROM (${conceptInputNamesSql(p)}) inputs WHERE ${derivedPageSql(p)}`;
}

/**
 * Lineage: a page made from a page of the same source that is private to remote readers is private too, whatever its own
 * field says, and so is every page further down the chain: a page that names it in `derived_from` (declared lineage), an
 * atom extracted from it, a concept synthesized from that atom. Summaries, digests and reports written from finance-only
 * or other private material therefore stay behind the same boundary as their inputs. An origin is private by its own
 * fields (privateSnapshotFilterFragment: `visibility`, a privacy alias, a pinned question, a derived type with no
 * `visibility`), by a private input (a synthesized page, conceptInputsPrivateSql), or by a missing meeting page (a Life
 * Chronicle event). The walk starts at the names in `start` (rows of source_id, slug) and follows each to the page that
 * holds it and to every page a rename moved it to (slug_aliases and slug_rename_history), then to that page's own origins
 * (pageOriginNamesSql); a name that ends in `.md` also stands for the slug without it. Origins are pages of the page's own source, but for a synthesized page's inputs, which may be in any. UNION keeps
 * each name once, so a loop ends; a page whose lineage runs past LINEAGE_NAME_LIMIT names is private. A name no page
 * holds does not hide the page.
 */
function lineageWalkSql(start: string, shadowedPages: boolean): string {
  return `EXISTS (
    WITH RECURSIVE lineage(source_id, slug) AS (${start}
      UNION SELECT step.source_id, step.slug FROM lineage CROSS JOIN LATERAL (
        SELECT lineage.source_id, renamed.canonical_slug AS slug FROM slug_aliases renamed
          WHERE renamed.source_id = lineage.source_id AND renamed.alias_slug = lineage.slug AND renamed.notes = 'rename'
        UNION ALL SELECT lineage.source_id, moved.new_slug FROM slug_rename_history moved WHERE moved.source_id = lineage.source_id AND moved.old_slug = lineage.slug
        UNION ALL SELECT lineage.source_id, left(lineage.slug, -3) WHERE lineage.slug LIKE '%.md'
        UNION ALL SELECT origin.source_id, origin.slug FROM pages lineage_page CROSS JOIN LATERAL (${pageOriginNamesSql('lineage_page')}) origin
          WHERE lineage_page.source_id = lineage.source_id AND lineage_page.slug = lineage.slug) step
        WHERE step.slug IS NOT NULL)
    SELECT 1 FROM (SELECT lineage.source_id, lineage.slug, row_number() OVER () AS n FROM lineage) named
      LEFT JOIN LATERAL (SELECT lineage_origin.id, lineage_origin.source_id, lineage_origin.type, lineage_origin.frontmatter FROM pages lineage_origin
        WHERE lineage_origin.source_id = named.source_id AND lineage_origin.slug = named.slug OFFSET 0) declared_origin ON true
    WHERE named.n > ${LINEAGE_NAME_LIMIT} OR (declared_origin.id IS NOT NULL AND (NOT ${privateSnapshotFilterFragment('declared_origin')}
      OR (declared_origin.type <> 'atom' AND ${derivedPageSql('declared_origin')} AND ${conceptInputsPrivateSql('declared_origin', shadowedPages)})
      OR (${chroniclePageSql('declared_origin')} AND NOT EXISTS (SELECT 1 FROM pages event_origin WHERE event_origin.source_id = declared_origin.source_id AND event_origin.slug = declared_origin.frontmatter->'event'->>'depth')))))`;
}

/** Whether this read renders the v360 functions: the inline walk is far dearer to plan than one call, so a render outside every engine scope goes by the engines of this process. */
function lineageFunctions(shadowedPages: boolean): boolean {
  const schema = readSchemaVersion() ?? (engineScopeStore.getStore() || currentCallerAccess().remotePolicy ? undefined : lowestSchemaVersionSeen());
  return !shadowedPages && schema !== undefined && schema >= DECLARED_LINEAGE_PRIVATE_SINCE;
}

/** Page `p` names a page in `derived_from` whose lineage is private (lineageWalkSql). */
export function declaredLineagePrivateSql(p: string, shadowedPages = false): string {
  return `(CASE WHEN jsonb_typeof(${p}.frontmatter->'derived_from') IN ('array', 'string') THEN ${lineageFunctions(shadowedPages)
    ? `gbrain_declared_lineage_private(${p}.source_id, ${p}.frontmatter->'derived_from', ${honorAliases()})`
    : lineageWalkSql(`SELECT ${p}.source_id, declared_name.slug FROM (${declaredOriginNamesSql(p)}) declared_name`, shadowedPages)} ELSE false END)`;
}

/**
 * The one page `p` names as its origin in `name` (an atom's `source_slug`, an event's `event.depth`) has a private lineage
 * (lineageWalkSql). It is walked only when that page carries a field or type that can make a lineage private, when a
 * rename was recorded for the name, or when the name ends in `.md`: most atoms and events come from a plain page, and three index probes settle those.
 */
function namedOriginPrivateSql(p: string, name: string, shadowedPages: boolean): string {
  const slug = `(${name})`;
  return `(CASE WHEN ${slug} LIKE '%.md' OR EXISTS (SELECT 1 FROM pages derived_origin WHERE derived_origin.source_id = ${p}.source_id AND derived_origin.slug = ${slug}
        AND (derived_origin.type IN ('atom', 'question', 'concept', 'event') OR derived_origin.frontmatter ?| ARRAY['visibility', 'pinned_question', 'derived_from', ${Object.keys(PRIVACY_ALIASES).map(key => `'${key}'`).join(', ')}]))
      OR EXISTS (SELECT 1 FROM slug_aliases renamed WHERE renamed.source_id = ${p}.source_id AND renamed.alias_slug = ${slug} AND renamed.notes = 'rename')
      OR EXISTS (SELECT 1 FROM slug_rename_history moved WHERE moved.source_id = ${p}.source_id AND moved.old_slug = ${slug})
    THEN ${lineageFunctions(shadowedPages) ? `gbrain_declared_lineage_private(${p}.source_id, to_jsonb(${name}), ${honorAliases()})`
    : lineageWalkSql(`SELECT ${p}.source_id, ${slug}`, shadowedPages)} ELSE false END)`;
}

/** Synthesized concept or question `p` has a private input (conceptInputsPrivateSql), or an input whose lineage is private (lineageWalkSql). */
function conceptLineagePrivateSql(p: string, shadowedPages: boolean): string {
  return `(${conceptInputsPrivateSql(p, shadowedPages)} OR ${lineageFunctions(shadowedPages) ? `gbrain_concept_lineage_private((${p}.id)::integer, ${honorAliases()})`
    : lineageWalkSql(conceptInputNamesSql(p), shadowedPages)})`;
}

/** Page `p` is not private by its own fields, and a page it was made from keeps it private. An event whose meeting page is missing has no such page. */
export function hiddenByLineageSql(p: string): string {
  return `(${privateSnapshotFilterFragment(p)} AND (${derivedOriginPrivateSql(p, false)} OR ${declaredLineagePrivateSql(p)})
    AND NOT (${chroniclePageSql(p)} AND NOT EXISTS (SELECT 1 FROM pages meeting WHERE meeting.source_id = ${p}.source_id AND meeting.slug = ${p}.frontmatter->'event'->>'depth')))`;
}

/**
 * The lineage part of the rule before migration v360: only an origin with `visibility: private`, one step back, and a
 * rename followed for atoms alone. It decides no read: it marks the hiddenByLineageSql pages that the wider rule added, and the pages
 * a purge need not label because an origin one step back is labelled private (dependentsSql).
 */
export function hiddenBeforeLineageWalkSql(p: string, shadowedPages = false): string {
  const declared = (d: string) => `(CASE WHEN jsonb_typeof(${d}.frontmatter->'derived_from') IN ('array', 'string') THEN EXISTS (
    SELECT 1 FROM pages named_origin WHERE named_origin.source_id = ${d}.source_id AND named_origin.frontmatter->>'visibility' = 'private'
      AND named_origin.slug = ANY(ARRAY(SELECT regexp_replace(declared_name.slug, '\\.md$', '') FROM (${declaredOriginNamesSql(d)}) declared_name))) ELSE false END)`;
  return `(${declared(p)} OR (CASE WHEN ${p}.type = 'atom' THEN ${atomOriginPrivateSql(p, 'derived_origin')}
    WHEN ${derivedPageSql(p)} THEN ${conceptInputsPrivateSql(p, shadowedPages)}
    WHEN ${chroniclePageSql(p)} THEN NOT EXISTS (SELECT 1 FROM pages meeting WHERE meeting.source_id = ${p}.source_id
      AND meeting.slug = ${p}.frontmatter->'event'->>'depth' AND ${privateSnapshotFilterFragment('meeting')} AND NOT ${declared('meeting')}) ELSE false END))`;
}

/** SQL text: why page `o` is private as an origin (lineageWalkSql), or null when it is not. */
export function originPrivateReasonSql(o: string): string {
  return `CASE WHEN ${o}.frontmatter->>'visibility' = 'private' THEN 'private' WHEN COALESCE(${o}.frontmatter ? 'pinned_question', false) THEN 'pinned_question'
    WHEN NOT ${privateSnapshotFilterFragment(o)} THEN CASE WHEN ${derivedPageSql(o)} THEN 'no_visibility' ELSE 'privacy_label' END
    WHEN ${o}.type <> 'atom' AND ${derivedPageSql(o)} AND ${conceptInputsPrivateSql(o, false)} THEN 'private_input'
    WHEN ${chroniclePageSql(o)} AND NOT EXISTS (SELECT 1 FROM pages meeting WHERE meeting.source_id = ${o}.source_id AND meeting.slug = ${o}.frontmatter->'event'->>'depth') THEN 'meeting_page_missing' END`;
}

/**
 * #5525 — a later private flip of an origin page reaches its derived pages
 * before any repair runs: an atom whose origin page is explicitly private, and
 * a synthesized concept with a private input atom (or an input atom whose
 * origin is private), are private whatever their own field says.
 * `gbrain repair visibility` then stamps the stricter value on the rows.
 * An atom whose origin a sync rename moved (#7462) is private when the page at
 * its `source_slug` or the page the rename moved it to is private, including a
 * move whose alias a later rename onto the old slug dropped (#8920). A concept's
 * inputs are judged the same way, moved origins included (GST-2687), by the SQL
 * function gbrain_concept_inputs_private (migration v311), one planned call per
 * page instead of the subplans, when the read's schema version is at or above v311: the one its remote, scope or
 * attested caller record carries, or, with no remote policy, the one the engine in scope recorded at connect or
 * migration (schemaVersionSeen). Over a shadowed `pages` (privacyPartSql), outside an engine scope, and on a brain
 * whose schema predates v311 or whose version was not read, the same test runs inline, as gbrain_access_origin_restricted is
 * skipped inside a request on a brain that never set access.restrictions_present.
 */
/** The schema version (migration v311) that creates gbrain_concept_inputs_private; a literal so the CLI dispatcher never loads a migration module. */
export const CONCEPT_INPUTS_PRIVATE_SINCE = 311;
/** The schema version (migration v360) that creates gbrain_declared_lineage_private and gbrain_concept_lineage_private; below it lineageWalkSql runs inline. */
export const DECLARED_LINEAGE_PRIVATE_SINCE = 360;

/** An origin page of atom `atom` (its `source_slug` or the page a rename moved it to) is explicitly private. */
function atomOriginPrivateSql(atom: string, alias: string): string {
  return `(EXISTS (SELECT 1 FROM pages ${alias} WHERE ${alias}.source_id = ${atom}.source_id
      AND ${alias}.slug = ANY(${atomOriginSlugsSql(atom)}) AND ${alias}.frontmatter->>'visibility' = 'private') OR ${atomMovedOriginPrivateSql(atom)})`;
}

/** An input atom of synthesized concept `p`, or that atom's origin, is private. */
function conceptInputsPrivateSql(p: string, shadowedPages: boolean): string {
  const schema = readSchemaVersion();
  return !shadowedPages && schema !== undefined && schema >= CONCEPT_INPUTS_PRIVATE_SINCE ? `gbrain_concept_inputs_private((${p}.id)::integer)`
    : `EXISTS (SELECT 1 FROM links derived_input_link
      JOIN pages derived_input ON derived_input.id = derived_input_link.to_page_id
      WHERE derived_input_link.from_page_id = ${p}.id AND derived_input_link.link_source = 'concept-provenance'
        AND derived_input_link.link_type = 'synthesized_from'
        AND (COALESCE(derived_input.frontmatter->>'visibility', CASE WHEN derived_input.type = 'atom' THEN 'private' ELSE 'world' END) = 'private'
          OR ${atomOriginPrivateSql('derived_input', 'derived_input_origin')}))`;
}

export function derivedOriginPrivateSql(p: string, shadowedPages: boolean): string {
  return `(CASE WHEN ${p}.type = 'atom' THEN ${namedOriginPrivateSql(p, `${p}.frontmatter->>'source_slug'`, shadowedPages)}
    WHEN ${derivedPageSql(p)} THEN ${conceptLineagePrivateSql(p, shadowedPages)}
    WHEN ${p}.type = 'event' AND ${p}.frontmatter->>'captured_via' LIKE 'life-chronicle:%' THEN ${chronicleOriginNotVisibleSql(p, shadowedPages)}
    ELSE false END)`;
}

/**
 * #5876 (C4a/E7) — a Life Chronicle event is private whenever the meeting,
 * conversation or calendar page it was extracted from (`event.depth`, same
 * source) has a private lineage, and fails closed when no page is at that slug
 * (renamed or purged). Covers events written before the rule existed, at read time.
 */
function chronicleOriginNotVisibleSql(p: string, shadowedPages: boolean): string {
  const depth = `${p}.frontmatter->'event'->>'depth'`;
  return `(NOT EXISTS (SELECT 1 FROM pages chronicle_origin WHERE chronicle_origin.source_id = ${p}.source_id AND chronicle_origin.slug = ${depth})
      OR ${namedOriginPrivateSql(p, depth, shadowedPages)})`;
}
