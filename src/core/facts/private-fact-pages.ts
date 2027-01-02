/**
 * The pages a private fact is judged on, shared by `gbrain repair open-facts` (repair/open-facts.ts, which opens such a
 * fact) and the GBRA-575 private-facts grant (access/member-facts.ts factVisibilitySql, which lets one credential read
 * it): its holding page, its provenance page, the pages it was derived from (`derivation_inputs`) and its entity page. A
 * fact stays private when any of them is a member page, derivation-private in any row with the slug (deleted or not),
 * missing (the entity page may be) or quarantined, and a fact with no page to check (unpagedFactSql) never opens through the grant. Pure SQL text, no imports beyond
 * the predicates it reuses, so both sides load it without a cycle.
 */
import { MEMBER_PAGE_PREFIX } from '../access/principals.ts';
import type { BrainEngine } from '../engine.ts';
import { ownerOnlyReadsCompleteExpr } from '../access/reads-complete-sql.ts';
import { factWithdrawnSql } from '../eligibility/sql.ts';
import { quarantineFilterFragment } from '../quarantine.ts';
import { derivationPrivateSql, privacyPartSql } from '../search/private-visibility.ts';
import { ACCESS_TABLES_READABLE_SQL, cameFromClosedPageSql, closedInputKeySql, DERIVATION_INPUTS_READABLE_SQL, factDerivationInputPageJoinSql, factDerivationInputPagesExistSql, factProvenanceSlugSql, PAGES_READABLE_SQL, RENAME_TABLES_READABLE_SQL, sharedFromClosedPageSql } from './provenance-slug-sql.ts';

export { cameFromClosedPageSql, closedInputKeySql, factProvenanceSlugSql };

/** The transcript lanes: conversation extraction, capture hooks, the corpus sweep, transcripts and connectors. */
const transcriptLanesSql = (f: string) => `(${f}.source LIKE 'cli:extract-conversation-facts%' OR ${f}.source IN ('hook:writeback', 'hook:compact', 'sweep:corpus')
  OR ${f}.source LIKE 'transcript:%' OR ${f}.source LIKE 'connector:%')`;

/** A fact with no page to check: no holding page, or from a transcript lane (open-facts' unpaged:<lane> class; NULL reads as paged). */
export const unpagedFactSql = (f: string) => `(${f}.source_markdown_slug IS NULL OR ${transcriptLanesSql(f)})`;

/** Whether fact `f` is held on, provenanced from or about a member page (memory/members/<id>); NULL when no slug is set. */
export function factOnMemberPageSql(f: string): string {
  const member = (expr: string) => `left(${expr}, ${MEMBER_PAGE_PREFIX.length}) = '${MEMBER_PAGE_PREFIX}'`;
  return `(${member(`${f}.source_markdown_slug`)} OR ${member(`${f}.entity_slug`)} OR ${member(`(${factProvenanceSlugSql(f)})`)})`;
}

/** Any page row with the slug (deleted or not) that is derivation-private. */
const anyPrivatePage = (f: string, slug: string, alias: string) =>
  `EXISTS (SELECT 1 FROM pages ${alias} WHERE ${alias}.source_id = ${f}.source_id AND ${alias}.slug = ${slug} AND ${derivationPrivateSql(alias)})`;
const livePage = (f: string, slug: string, alias: string, extra = 'true') =>
  `EXISTS (SELECT 1 FROM pages ${alias} WHERE ${alias}.source_id = ${f}.source_id AND ${alias}.slug = ${slug} AND ${alias}.deleted_at IS NULL AND ${extra})`;

/**
 * A page fact `f` came from is not there to be checked: its provenance slug has no live page, or a recorded input page has
 * no row. A private fact then stays private through the grant and `repair open-facts`.
 */
export function factOriginGoneSql(f: string): string {
  const prov = `(${factProvenanceSlugSql(f)})`;
  return `(${prov} IS NOT NULL AND NOT ${livePage(f, prov, 'op')}) OR ${factInputGoneSql(f)}`;
}

/** This login sees every recorded input, checked once per statement; an input page it cannot see reads as gone below. */
const INPUTS_READ_COMPLETE_SQL = `(SELECT ${ownerOnlyReadsCompleteExpr("'public.derivation_inputs'::pg_catalog.regclass", "'r'")})`;

/**
 * An input page recorded for fact `f` has no row, or only the one it keeps after giving its slug to another page
 * (`purgedSlug`), which no longer carries every rule it had; or this login cannot tell. Every page that goes records itself on the
 * facts it judged (gone-page-readers.ts), so a private fact this holds for stays private when its fence row is read again.
 * With `counts`, only the inputs (rows of `derivation_inputs`, alias `input`) it holds for count.
 */
export function factInputGoneSql(f: string, counts?: (input: string) => string): string {
  return `(NOT ${INPUTS_READ_COMPLETE_SQL} OR (${factDerivationInputPagesExistSql('odm_any')}
    AND EXISTS (SELECT 1 ${factDerivationInputPageJoinSql(f, 'odm', 'odmp', { leftJoin: true })} AND (odmp.id IS NULL OR odmp.slug LIKE '%~purged-' || odmp.id)${counts ? ` AND ${counts('odm')}` : ''})))`;
}

/** The owner was asked to open fact `f` for everyone: its row in a page's text says `world`, and the fact is held narrower. With `answers`, only questions in these states count, else every one the owner hasn't agreed to. */
export const askedToWidenSql = (f: string, answers?: readonly string[]): string => `EXISTS (SELECT 1 FROM trust_proposals tp WHERE tp.action IN ('supersede_fact', 'confirm') AND tp.related_table = 'facts'
      AND tp.related_id = ${f}.id AND tp.status ${answers ? `IN (${answers.map(a => `'${a}'`).join(', ')})` : "<> 'accepted'"} AND tp.before_state->'visibility' IS NOT NULL)`;

/**
 * Private fact `f` was taken back, or ended after a page it came from went. A row in a page's text can still say `world` in its
 * words, so what holds that row from other readers while the fact is active holds it afterwards too. `states` says that the row
 * states this fact; it comes first, so the inputs and withdrawals of a page's other ended facts are never read.
 */
export const endedWithoutInputSql = (f: string, states: string): string =>
  `(${f}.expired_at IS NOT NULL AND ${f}.visibility = 'private' AND ${states} AND ((${f}.row_num IS NOT NULL AND ${factInputGoneSql(f)}) OR ${factWithdrawnSql(f)}))`;

/**
 * Fact `f` has no row on any page because a page it came from is private (deleted or not), in a source that keeps private pages
 * out of Git (facts-prepare.ts). Once that page is purged, only the input it left on the fact says so, and the fact is private or stays with the owner (`sharedFromClosedPageSql`).
 */
export const keptOutOfGitSql = (f: string): string => `(${f}.row_num IS NULL AND EXISTS (SELECT 1 FROM sources kept_s WHERE kept_s.id = ${f}.source_id
    AND COALESCE(kept_s.config->>'canonical', '') = 'git' AND btrim(COALESCE(kept_s.config->>'private_to', '')) = '')
  AND ((${f}.visibility = 'private' AND (${factInputGoneSql(f)})) OR ${sharedFromClosedPageSql(f)} OR EXISTS (SELECT 1 ${factDerivationInputPageJoinSql(f, 'kept_di', 'kept_p')} AND NOT ${privacyPartSql('kept_p')})))`;

/** The input a private fact records that is kept out of Git because of `ref`, the fact it corrects (which `keptOutOfGitSql` holds for) or the hold it was released from. No page has such a key. */
export const privateOriginInput = (ref: number | string): { table: 'pages'; id: string } => ({ table: 'pages', id: `~private:${ref}` });
/** A page that private fact `f` came from is gone, so it may have been `world` before. A `privateOriginInput` says the opposite: private from the start. */
export const mayHaveBeenOpenSql = (f: string): string => factInputGoneSql(f, input => `NOT starts_with(${input}.input_id, '~private:')`);

/**
 * Whether a page that one of the private facts matching `where` (of `f`) came from is gone. That fact may have been `world` before, its row in
 * a page's text may still say so, and so may a copy of it, so what takes its claim back covers both labels.
 */
export async function privateFactLostInput(engine: Pick<BrainEngine, 'executeRaw'>, where: string, params: unknown[]): Promise<boolean> {
  const [schema] = await engine.executeRaw<{ present: boolean }>("SELECT pg_catalog.to_regclass('public.derivation_inputs') IS NOT NULL AS present");
  return schema?.present === true && (await engine.executeRaw(`SELECT 1 FROM facts f WHERE f.visibility = 'private' AND ${where} AND ${mayHaveBeenOpenSql('f')} LIMIT 1`, params)).length > 0;
}

/** The page reasons fact `f` stays private, in the order the open-facts preview reports them: [reason, condition]. */
export function factPageReasons(f: string): Array<[string, string]> {
  const prov = `(${factProvenanceSlugSql(f)})`;
  const holding = `${f}.source_markdown_slug`;
  const diPrivate = `(NOT ${PAGES_READABLE_SQL} OR NOT ${ACCESS_TABLES_READABLE_SQL} OR (SELECT gbrain_access_state_unreadable()) OR NOT ${DERIVATION_INPUTS_READABLE_SQL} OR (${factDerivationInputPagesExistSql('odi_any')} AND EXISTS (SELECT 1 ${factDerivationInputPageJoinSql(f, 'odi', 'odip')} AND (${derivationPrivateSql('odip')} OR left(odip.slug, ${MEMBER_PAGE_PREFIX.length}) = '${MEMBER_PAGE_PREFIX}' OR odip.deleted_at IS NOT NULL OR NOT ${quarantineFilterFragment('odip')}))))`;
  const rnTargetBad = (targetSlug: string) => `(orn.id IS NULL OR left(${targetSlug}, ${MEMBER_PAGE_PREFIX.length}) = '${MEMBER_PAGE_PREFIX}' OR ${derivationPrivateSql('orn')} OR left(orn.slug, ${MEMBER_PAGE_PREFIX.length}) = '${MEMBER_PAGE_PREFIX}' OR orn.deleted_at IS NOT NULL OR NOT ${quarantineFilterFragment('orn')})`;
  const rnPrivate = `(NOT ${RENAME_TABLES_READABLE_SQL} OR (${prov} IS NOT NULL AND (EXISTS (SELECT 1 FROM slug_aliases oprna LEFT JOIN pages orn ON orn.source_id = oprna.source_id AND orn.slug = oprna.canonical_slug WHERE EXISTS (SELECT 1 FROM slug_aliases oprna_any LIMIT 1) AND oprna.source_id = ${f}.source_id AND oprna.alias_slug = ${prov} AND ${rnTargetBad('oprna.canonical_slug')}) OR EXISTS (SELECT 1 FROM slug_rename_history oprnh LEFT JOIN pages orn ON orn.source_id = oprnh.source_id AND orn.slug = oprnh.new_slug WHERE EXISTS (SELECT 1 FROM slug_rename_history oprnh_any LIMIT 1) AND oprnh.source_id = ${f}.source_id AND oprnh.old_slug = ${prov} AND ${rnTargetBad('oprnh.new_slug')}))))`;
  return [
    ['holding_page_private', `${holding} IS NOT NULL AND ${anyPrivatePage(f, holding, 'oh')}`],
    ['holding_page_missing', `${holding} IS NOT NULL AND NOT ${livePage(f, holding, 'oh')}`],
    ['holding_page_quarantined', `${holding} IS NOT NULL AND ${livePage(f, holding, 'oh', `NOT ${quarantineFilterFragment('oh')}`)}`],
    ['provenance_private', `(${prov} IS NOT NULL AND ${anyPrivatePage(f, prov, 'op')}) OR ${diPrivate} OR ${rnPrivate}`],
    ['provenance_unresolved', factOriginGoneSql(f)],
    ['provenance_quarantined', `${prov} IS NOT NULL AND ${livePage(f, prov, 'op', `NOT ${quarantineFilterFragment('op')}`)}`],
    ['entity_page_private', `${f}.entity_slug IS NOT NULL AND ${anyPrivatePage(f, `${f}.entity_slug`, 'oe')}`],
  ];
}

/** GBRA-575: none of fact `f`'s pages keeps it private (no member page, no page reason); a NULL test counts as not private. */
export function factPagesOpenSql(f: string): string {
  return `NOT COALESCE(${factOnMemberPageSql(f)} OR ${factPageReasons(f).map(([, condition]) => `(${condition})`).join(' OR ')}, false)`;
}
