/**
 * GST-359 C2 (GBRA-218): member facts. A fact a member saves remotely (an attested actor, or a credential bound to a
 * member reading as itself) lives on that member's own page, `memory/members/<member>`, whose frontmatter names the
 * member as its only reader. The fact row is `visibility: private`, so every fact read that admits only world facts
 * hides it from everyone, and the page's readers (git-backed where a repo exists, the database row on a repo-less
 * brain) decide the one caller allowed to read it back: `memberFactAdmitSql` admits a private fact only when it sits
 * on the caller's own member page and that page's readers admit the caller. A fence rebuild re-derives the row from
 * the page it lives on, so it keeps both.
 *
 * Caches and per-session state that a caller's identity changes are keyed by `callerIdentityKey()`, so two people
 * behind one attest credential and one session id never share an entry.
 */
import { createHash } from 'node:crypto';
import type { OperationContext } from '../ops/contract.ts';
import { callerAccessRecord, currentCallerAccess, currentOwnerOnlyForm, factWithinPageReadersSql, folderRestrictedSql, isDerivationPrivate, namesReadersSql, originAllowedSql, ownerReadPolicyFragment, pageReadsToReadersOfSql, privacyPartSql, privateEntityFilterForCaller, privateFactSources, privatePagesFilterForCaller, readPolicyFragment, remoteProvenanceFloorSql, withCallerAccess, withFolderRestricted } from '../search/private-visibility.ts';
import { holdingSlugSql } from '../facts-fence.ts';
import { validQualifiedRuleId } from './folder-rules.ts';
import { notMadeFromClosedSourceSql } from './closed-lineage.ts';
import { ownerOnlyFactSql, ownerOnlyPageSql } from './owner-only.ts';
import { projectionEligibleSql } from '../eligibility/sql.ts';
import { withEngineScope } from '../engine-scope.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../migrate-pending.ts';
import { cameFromClosedPageSql, factPagesOpenSql, factProvenanceSlugSql, unpagedFactSql } from '../facts/private-fact-pages.ts';
import { nameKeyPagesSql } from '../entities/basename-dirs.ts';
import { ACCESS_TABLES_READABLE_SQL, factDerivationInputGuardSql, factDerivationInputPageMatchSql, factDerivationInputPagesExistSql, factKeyRuledSql, factProvenanceOriginRuledSql, factProvenancePagesAllowedSql, factRenamedOriginPageArmsSql, ORIGIN_AUX_TABLES_READABLE_SQL, pagePolicyColsSql, PAGES_READABLE_SQL, sharedFromClosedPageSql } from '../facts/provenance-slug-sql.ts';
import { ownedMemoryPageRowSql, unbackedEntitySql, withdrawalCoversRowSql, withdrawalReachedRowSql } from '../facts/withdrawal-schema.ts';
import type { BrainEngine } from '../engine.ts';
import { ACCESS_ID_RE, MEMBER_PAGE_PREFIX, normalizeReaders, SCOPE_PAGE_SLUG } from './principals.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { slugifyPath } from '../sync.ts';

export { MEMBER_PAGE_PREFIX, SCOPE_PAGE_SLUG };

/** GST-1113: the scope page or anything under its reserved prefix. */
export const isScopePageSlug = (slug: string): boolean => slug === SCOPE_PAGE_SLUG || slug.startsWith(`${SCOPE_PAGE_SLUG}/`);

export const memberPageSlug = (member: string): string => `${MEMBER_PAGE_PREFIX}${member}`;

/** The member the current caller reads as: the attested actor's, else a lone member identity (never an audience of several). */
export function callerMember(): string | null {
  const access = currentCallerAccess();
  if (access.actor) return access.actor.member;
  if (access.audienceIdentities.length) return null;
  const member = access.identity.find(p => p.startsWith('member:'))?.slice('member:'.length) ?? null;
  return member && ACCESS_ID_RE.test(member) ? member : null;
}

/** GST-2897 B: the member a people page names: `people/<member>` or a page under it. */
export function peoplePageMember(slug: string | null | undefined): string | null {
  const id = /^people\/([^/]+)/.exec(slug ?? '')?.[1];
  return id && ACCESS_ID_RE.test(id) ? id : null;
}

/** GST-2897 B: the enabled member other than the caller whose people page `entitySlug` is, else null. */
export async function otherMemberSubject(engine: Pick<BrainEngine, 'executeRaw'>, entitySlug: string | null): Promise<string | null> {
  const id = peoplePageMember(entitySlug);
  if (!id || id === callerMember()) return null;
  const rows = await engine.executeRaw('SELECT 1 FROM access_members WHERE id = $1 AND disabled_at IS NULL AND tombstoned_at IS NULL', [id]);
  return rows.length ? id : null;
}

/**
 * The member page a remote memory write goes to, or null when the caller writes as no single member (local or
 * unbound). A member id whose page slug a repo brain would rename on sync (`a--b`, `zed-`) is refused: its facts
 * would land on another path.
 */
export function memberFactPage(ctx: Pick<OperationContext, 'remote'>): string | null {
  if (ctx.remote === false) return null;
  const member = callerMember();
  if (!member) return null;
  const slug = memberPageSlug(member);
  if (slugifyPath(slug) !== slug) {
    throw opError('invalid_params', `Member id ${member} cannot hold member facts: its page ${slug} would be stored as ${slugifyPath(slug)}.`,
      'Nothing was saved. The brain host gives this person a member id without repeated, leading or trailing separators (gbrain access member add) and links it instead.');
  }
  return slug;
}

/**
 * GST-2346 D1: whether the caller is the brain owner's own credential speaking for itself: CallerAccess.owner with no
 * attested actor and no asserted audience, outside a subagent and every slug-prefix fence. Its facts then save as a
 * caller with no member page saves them, on the subject's page, and its forget reaches a fact off its member page the
 * same way; a fact it asks to keep private, or one the page or the brain's default keeps private, stays on its member
 * page. Every other member caller keeps its member page (GST-359 C2).
 */
export function ownerSpeaksForItself(ctx: Pick<OperationContext, 'remote' | 'viaSubagent' | 'allowedSlugPrefixes' | 'auth'>): boolean {
  const access = currentCallerAccess();
  return ctx.remote !== false && access.owner && !access.actor && access.audience === null && ctx.viaSubagent !== true
    && !ctx.allowedSlugPrefixes?.length && !ctx.auth?.boundSlugPrefixes && !ctx.auth?.fenceProjectionDegraded;
}

/**
 * GST-2249 W1: a save made for an attested person (x-qm-actor) stays on that person's member page. Sharing it would be
 * a write every reader of the source sees, made with no owner approval, so remember refuses share: true (and an explicit
 * visibility "world") at the call, and a stored write that carries it is refused when it is prepared.
 */
export function attestedShareRefused(make: (code: 'invalid_params', message: string, suggestion: string) => OperationError): OperationError {
  return Object.assign(make('invalid_params',
    'remember: a fact saved for a person (x-qm-actor) stays on that person\'s own member page and is never shared with every reader of the source; nothing was saved.',
    'Retry with no share and no visibility to keep the fact on the person\'s own member page. Knowledge for the whole team waits for the brain owner: propose it as a dated timeline entry or a link with memory_propose, which holds it until the owner approves.'),
  { reason: 'attested_share_refused' });
}

/** Whether a member page is that member's own: its readers are exactly the member (a squatted or widened page is not). */
export function memberPageIsOwn(slug: string, frontmatter: unknown): boolean {
  const readers = normalizeReaders(frontmatter);
  return readers?.length === 1 && readers[0] === `member:${slug.slice(MEMBER_PAGE_PREFIX.length)}`;
}

/** The refusal for a member fact whose member page names any readers but that member alone. */
export function memberPageNotOwned(slug: string): OperationError {
  return opError('permission_denied', `${slug} does not name its member alone as its reader, so no member fact is saved there.`,
    `Nothing was saved. The brain host restores readable_by: [member:${slug.slice(MEMBER_PAGE_PREFIX.length)}] on ${slug}, then the fact can be saved again.`);
}

/** A remote write under memory/members/ goes only to the caller's own member page; trusted local callers are unaffected. */
export function assertMemberPageWriter(ctx: Pick<OperationContext, 'remote'>, slug: string, opName: string): void {
  if (ctx.remote === false || !slug.startsWith(MEMBER_PAGE_PREFIX)) return;
  const member = callerMember();
  if (member && slug === memberPageSlug(member)) return;
  throw opError('permission_denied', `${opName}: ${slug} is written remotely only by its own member.`,
    `Nothing was written. Pages under ${MEMBER_PAGE_PREFIX} hold one member's own facts; write elsewhere, or save a fact with remember as that member.`);
}

/**
 * GST-1113: a remote write to the scope page (memory/scope, or under it) is only an attested memory_write that named its
 * scope source (access/attest-sources.ts); trusted local callers are unaffected. A receipt read (write_request) is not a
 * write: ownRequestAccessible has already kept it to the member who wrote it.
 */
export function assertScopePageWriter(ctx: Pick<OperationContext, 'remote' | 'attestedOp' | 'attestedSource'>, slug: string, opName: string): void {
  if (ctx.remote === false || !isScopePageSlug(slug) || opName === 'write_request') return;
  if (slug === SCOPE_PAGE_SLUG && ctx.attestedOp === 'memory_write' && ctx.attestedSource !== undefined && currentCallerAccess().actor) return;
  throw opError('permission_denied', `${opName}: ${slug} is written remotely only by an attested memory_write to its scope source.`,
    `Nothing was written. ${SCOPE_PAGE_SLUG} holds a shared scope's memory; write elsewhere.`);
}

/** Whether a scope page is shared with its whole source: no readers, no privacy and no folder rule narrow it (a squatted page is not). */
export async function scopePageIsShared(engine: Pick<BrainEngine, 'executeRaw' | 'isFolderRestricted'>, page: { source_id: string; slug: string; type?: string | null; frontmatter?: unknown }): Promise<boolean> {
  return normalizeReaders(page.frontmatter) === null && !isDerivationPrivate(await withFolderRestricted(engine, page));
}

export function scopePageNotShared(sourceId: string): OperationError {
  return opError('permission_denied', `${SCOPE_PAGE_SLUG} in source ${sourceId} names readers, is private or sits under a folder rule, so no scope fact is saved there.`,
    `Nothing was saved. The brain host removes readable_by and visibility: private from ${SCOPE_PAGE_SLUG} in ${sourceId}, or the folder rule covering it (the scope source's read grant is its audience), then the fact can be saved again.`,
    { reason: 'scope_page_not_shared' });
}

/**
 * The frontmatter of the scope page its first fact creates: no readers, so the source's read grant is its audience.
 * #9945: `capturedAt` (the creating request's time, stable across replays) is its temporal provenance.
 */
export function scopePageFrontmatter(capturedAt: Date): string {
  return ['---', 'type: note', 'title: Scope memory', `captured_at: ${capturedAt.toISOString()}`, '---', ''].join('\n');
}

/** The frontmatter of a member page its first fact creates: the member is its only reader. `capturedAt` as above. */
export function memberPageFrontmatter(member: string, capturedAt: Date): string {
  return ['---', 'type: note', `title: Memory of ${member}`, `captured_at: ${capturedAt.toISOString()}`, 'readable_by:', `  - member:${member}`, '---', ''].join('\n');
}

/** Fact `f`'s origin reads to the member whose own page is `t`: every page it came from that is still there, and none that went while the member could not read it. */
export const factOriginReadsToMemberSql = (f: string, t: string): string => `(${factOriginAllowedOnTargetSql(f, t)} AND NOT ${cameFromClosedPageSql(f)})`;

/**
 * The private facts the current caller may read: those on its own member page, while the caller may read that live
 * page itself (its readers, folder rules and privacy, as get_page judges it). FALSE outside a member caller record. `alias` is a code-provided facts alias; the
 * member id passed ACCESS_ID_RE, whose alphabet has no quote.
 */
export function memberFactAdmitSql(alias: string): string {
  const member = callerMember();
  if (!member) return 'FALSE';
  return `(${alias}.visibility = 'private' AND ${alias}.source_markdown_slug = '${memberPageSlug(member)}' AND EXISTS (
    SELECT 1 FROM pages member_page WHERE member_page.source_id = ${alias}.source_id AND member_page.slug = ${alias}.source_markdown_slug
      AND member_page.deleted_at IS NULL AND member_page.page_readers && ARRAY['member:${member}']::text[]
      AND ${privatePagesFilterForCaller('member_page')}
      AND ${factOriginReadsToMemberSql(alias, 'member_page')}))`;
}

/**
 * GST-2407: the facts among `ids` in `sourceId` that sit on the current caller's own member page, by memberFactAdmitSql.
 * forget_fact withdraws a remote member's fact only when it is in this set, and memory_recall reports the same set as
 * own_page, so the two never disagree. Empty outside a member caller record.
 */
export async function ownMemberFactIds(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, ids: readonly number[]): Promise<Set<number>> {
  if (!ids.length || !callerMember()) return new Set();
  if (schemaVersionSeen(engine) === undefined && 'getConfig' in engine && typeof (engine as Partial<BrainEngine>).getConfig === 'function') {
    await recordSchemaVersionIfKnown(engine as Pick<BrainEngine, 'getConfig'>);
  }
  const rows = await withEngineScope(engine, () => engine.executeRaw<{ id: number | string }>(
    `SELECT id FROM facts WHERE id = ANY($1::bigint[]) AND source_id = $2 AND ${memberFactAdmitSql('facts')} AND ${projectionEligibleSql('facts', 'facts', undefined)}`,
    [[...ids], sourceId],
    { jitOff: true },
  ));
  return new Set(rows.map(r => Number(r.id)));
}

/**
 * GBRA-575: the private facts the current caller's private-facts grant admits: a fact stamped private in a source the
 * grant lists by id (privateFactSources) whose holding, provenance and entity pages are none of member,
 * derivation-private (private, privacy alias, readable_by, folder rule), missing or quarantined (factPagesOpenSql, the
 * same pages `gbrain repair open-facts` refuses to open), and that has a page to check: never an unpaged or
 * transcript-lane fact (unpagedFactSql), conversation archive included. FALSE outside such a grant. Source ids passed
 * isValidSourceId, so they embed as literals. GST-2979: a held row (a restatement with a visibility proposal) is admitted
 * only when the grant also reads every copy its proposals name, and a copy that is itself a held row counts only when the
 * grant reads it by this same rule (the hold chain, followed to its end), so no fact read hands a grant text the page
 * overlay holds from it (fence-overlay.ts heldRowSql uses this same predicate).
 */
export function grantedPrivateFactSql(alias: string): string {
  const sources = privateFactSources();
  if (!sources.length) return 'FALSE';
  const opens = (a: string) => `(${a}.visibility = 'private' AND ${a}.source_id IN (${sources.map(s => `'${s}'`).join(', ')}) AND NOT COALESCE(${unpagedFactSql(a)}, false) AND ${factPagesOpenSql(a)})`;
  const holds = (p: string) => `${p}.related_table = 'facts' AND ${p}.action IN ('supersede_fact', 'confirm') AND ${p}.before_state->'visibility' IS NOT NULL`;
  return `(${opens(alias)} AND ${alias}.id NOT IN (WITH RECURSIVE held_refused(id) AS (
      SELECT held_prop.related_id FROM trust_proposals held_prop
        LEFT JOIN facts held_copy ON held_prop.target_table = 'facts' AND held_copy.id = held_prop.target_id
        WHERE ${holds('held_prop')} AND (held_copy.id IS NULL OR NOT (${memberFactAdmitSql('held_copy')} OR ${opens('held_copy')}))
      UNION
      SELECT held_next.related_id FROM held_refused
        JOIN trust_proposals held_next ON held_next.target_table = 'facts' AND held_next.target_id = held_refused.id
        JOIN facts held_via ON held_via.id = held_refused.id
        WHERE ${holds('held_next')} AND NOT ${memberFactAdmitSql('held_via')})
    SELECT id FROM held_refused WHERE id IS NOT NULL))`;
}

/** A remote fact read's visibility list as SQL: the listed values, widened only by memberFactAdmitSql and grantedPrivateFactSql. */
export function factVisibilitySql(alias: string, visibility: readonly string[]): string {
  const known = (['world', 'private'] as const).filter(v => visibility.includes(v));
  const listed = known.length ? `${alias}.visibility IN (${known.map(v => `'${v}'`).join(', ')})` : 'FALSE';
  if (known.includes('private')) return listed;
  const widened = [memberFactAdmitSql(alias), grantedPrivateFactSql(alias)].filter(sql => sql !== 'FALSE');
  return widened.length ? `(${[listed, ...widened].join(' OR ')})` : listed;
}

/**
 * #13172: a condition on the fact's own columns that every fact factVisibilitySql admits meets (memberFactAdmitSql admits
 * only the member's own page, grantedPrivateFactSql only the granted sources). A read that orders before it applies the
 * read policy narrows by this first, so facts the caller can never read are not walked. It admits more than the policy
 * does: factVisibilitySql still has to follow it.
 */
export function factVisibilityCandidateSql(alias: string, visibility: readonly string[]): string {
  if (visibility.includes('private')) return factVisibilitySql(alias, visibility);
  const member = callerMember(), sources = privateFactSources();
  const widened = [
    ...(member ? [`(${alias}.visibility = 'private' AND ${alias}.source_markdown_slug = '${memberPageSlug(member)}')`] : []),
    ...(sources.length ? [`(${alias}.visibility = 'private' AND ${alias}.source_id IN (${sources.map(s => `'${s}'`).join(', ')}))`] : []),
  ];
  const listed = visibility.includes('world') ? `${alias}.visibility = 'world'` : 'FALSE';
  return widened.length ? `(${[listed, ...widened].join(' OR ')})` : listed;
}

/**
 * Facts on any owned memory page (a member page or a scope page), as SQL: writers that dedup, supersede or contest never
 * cross from one such page to another or to an ordinary page.
 */
export function onOwnedMemoryPageSql(alias: string): string {
  return ownedMemoryPageRowSql(alias);
}

/**
 * GST-359 D: the withdrawal-ledger subject of a fact, as SQL. A fact on an owned memory page (a member page, GST-1113 a
 * scope page) is withdrawn for that page alone (its slug), so forgetting it never reaches another copy of the same claim;
 * any other fact keeps its entity ('*' without one, and GBRA-574 '*' for an unbacked entity).
 */
export function factWithdrawalSubjectSql(alias: string): string {
  return `CASE WHEN ${onOwnedMemoryPageSql(alias)} THEN ${alias}.source_markdown_slug WHEN ${unbackedEntitySql(alias)} THEN '*'
    ELSE COALESCE(${alias}.entity_slug, '*') END`;
}

/**
 * Whether withdrawal row `w` covers fact `f`, as SQL: every subject ('*'), the fact's entity, or the owned memory page it
 * sits on. GST-2346: a fact on a member page is covered by that page's own withdrawals alone, as the insert guards
 * judge it (facts/withdrawal-schema.ts): a withdrawal of another subject expired it when it was made, or the row is one
 * its member saved since, checked against the claims that member reads.
 */
export function withdrawalCoversFactSql(w: string, f: string): string {
  return withdrawalCoversRowSql(w, f);
}

/** Whether withdrawal row `w` expired fact `f` when it was made (recordFactWithdrawal's reach), as SQL: every subject ('*'), the fact's entity, any subject but an owned memory page for an unbacked entity, or the owned memory page it sits on. */
export function withdrawalReachedFactSql(w: string, f: string): string {
  return withdrawalReachedRowSql(w, f);
}

/** The owned memory page a claim is checked on for withdrawals, or null: `slug` when it is one, so a page-scoped withdrawal applies there alone. */
export function ownedPageWithdrawalSubject(slug: string | null | undefined): string | null {
  return slug && (slug.startsWith(MEMBER_PAGE_PREFIX) || slug === SCOPE_PAGE_SLUG) ? slug : null;
}

/**
 * Facts whose source page names readers or sits under a folder rule, as SQL. Derivations that write their output onto
 * another page (consolidation into takes, relinking onto an entity page) skip them: the output would lose the readers.
 */
export function readersSourcedFactSql(alias: string): string {
  const prov = factProvenanceSlugSql(alias);
  const pageRestricted = `(readers_page.page_readers IS NOT NULL OR readers_page.frontmatter ? 'readable_by' OR ${folderRestrictedSql('readers_page')})`;
  const slugRestricted = (slugExpr: string) =>
    `(${slugExpr} IS NOT NULL AND (starts_with(${slugExpr}, '${MEMBER_PAGE_PREFIX}')`
    + ` OR (EXISTS (SELECT 1 FROM access_rules LIMIT 1) AND cardinality(COALESCE(gbrain_access_lineage_rules(${alias}.source_id, gbrain_access_folder_rules(${alias}.source_id, ${slugExpr})), ARRAY[]::text[])) > 0)`
    + ` OR (EXISTS (SELECT 1 FROM access_pending_coverage LIMIT 1) AND gbrain_access_pending_covers(${alias}.source_id, ${slugExpr}))))`;
  const renamedPageArms = factRenamedOriginPageArmsSql(alias, 'readers_page', pageRestricted, 'rs_rn');
  const renamedSlugArms = [
    `SELECT 1 FROM slug_aliases rs_rna WHERE EXISTS (SELECT 1 FROM slug_aliases rs_rna_any LIMIT 1) AND rs_rna.source_id = ${alias}.source_id AND rs_rna.alias_slug = ${prov} AND ${slugRestricted('rs_rna.canonical_slug')}`,
    `SELECT 1 FROM slug_rename_history rs_rnh WHERE EXISTS (SELECT 1 FROM slug_rename_history rs_rnh_any LIMIT 1) AND rs_rnh.source_id = ${alias}.source_id AND rs_rnh.old_slug = ${prov} AND ${slugRestricted('rs_rnh.new_slug')}`,
  ];
  return `(NOT ${PAGES_READABLE_SQL} OR NOT ${ACCESS_TABLES_READABLE_SQL} OR (SELECT gbrain_access_state_unreadable())`
    + ` OR EXISTS (SELECT 1 FROM pages readers_page WHERE readers_page.source_id = ${alias}.source_id AND readers_page.slug = ${alias}.source_markdown_slug AND ${pageRestricted})`
    + ` OR (${prov} IS NOT NULL AND EXISTS (SELECT 1 FROM pages readers_page WHERE readers_page.source_id = ${alias}.source_id AND readers_page.slug = ${prov} AND ${pageRestricted}))`
    + ` OR EXISTS (${[...renamedPageArms, ...renamedSlugArms].join(' UNION ALL ')})`
    + ` OR NOT ${factDerivationInputGuardSql(alias, 'rs_di_any', 'rs_di', 'readers_page', pageRestricted)} OR ${sharedFromClosedPageSql(alias)}`
    + ` OR ${slugRestricted(prov)}`
    + ` OR ${slugRestricted(`${alias}.source_markdown_slug`)})`;
}

/**
 * GST-3815: fact `f` reads to everyone who reads page row `t`, as SQL, for a derivation that writes the fact's text onto
 * `t` (enrich filling a page). The fact is world (a private fact never leaves its row), owner-only only when `t` is,
 * every page row it is held on, extracted from, renamed to, or linked to via `derivation_inputs` reads to `t`'s readers
 * (pageReadsToReadersOfSql), and a purged holding/provenance/renamed origin under a member page, derived-covering folder
 * rule, or pending coverage stays closed unless `t` is that same slug.
 */
export function factReadsToReadersOfSql(f: string, t: string): string {
  const prov = factProvenanceSlugSql(f);
  const purgedSlugClosed = (slugExpr: string) =>
    `(${slugExpr} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pages fact_page WHERE fact_page.source_id = ${f}.source_id AND fact_page.slug = ${slugExpr})`
    + ` AND ((starts_with(${slugExpr}, '${MEMBER_PAGE_PREFIX}') AND ${t}.slug IS DISTINCT FROM ${slugExpr})`
    + ` OR (EXISTS (SELECT 1 FROM access_rules LIMIT 1) AND cardinality(COALESCE(gbrain_access_lineage_rules(${f}.source_id, gbrain_access_folder_rules(${f}.source_id, ${slugExpr})), ARRAY[]::text[])) > 0)`
    + ` OR (EXISTS (SELECT 1 FROM access_pending_coverage LIMIT 1) AND gbrain_access_pending_covers(${f}.source_id, ${slugExpr}))))`;
  const renamedPageArms = factRenamedOriginPageArmsSql(f, 'fact_page', `NOT ${pageReadsToReadersOfSql('fact_page', t)}`, 'fr_rn');
  const renamedPurgedArms = [
    `SELECT 1 FROM slug_aliases fr_rna WHERE EXISTS (SELECT 1 FROM slug_aliases fr_rna_any LIMIT 1) AND fr_rna.source_id = ${f}.source_id AND fr_rna.alias_slug = ${prov} AND ${purgedSlugClosed('fr_rna.canonical_slug')}`,
    `SELECT 1 FROM slug_rename_history fr_rnh WHERE EXISTS (SELECT 1 FROM slug_rename_history fr_rnh_any LIMIT 1) AND fr_rnh.source_id = ${f}.source_id AND fr_rnh.old_slug = ${prov} AND ${purgedSlugClosed('fr_rnh.new_slug')}`,
  ];
  return `(${f}.visibility = 'world' AND ${PAGES_READABLE_SQL} AND ${ACCESS_TABLES_READABLE_SQL} AND NOT (SELECT gbrain_access_state_unreadable()) AND ${factWithinPageReadersSql(f, t)} AND NOT EXISTS (SELECT 1 FROM pages fact_page
    WHERE fact_page.source_id = ${f}.source_id AND fact_page.slug IN (${f}.source_markdown_slug, ${prov})
      AND NOT ${pageReadsToReadersOfSql('fact_page', t)})`
    + ` AND NOT EXISTS (${[...renamedPageArms, ...renamedPurgedArms].join(' UNION ALL ')})`
    + ` AND ${factDerivationInputGuardSql(f, 'fr_di_any', 'fr_di', 'fact_page', `NOT ${pageReadsToReadersOfSql('fact_page', t)}`)} AND NOT ${sharedFromClosedPageSql(f)}`
    + ` AND NOT ${purgedSlugClosed(prov)}`
    + ` AND NOT ${purgedSlugClosed(`${f}.source_markdown_slug`)})`;
}

/**
 * Fact `f`'s origin reads to everyone who reads target page `t`, for fencing unfenced rows or moving held rows onto `t`.
 * Allows `f.visibility = 'private'` (fenced as private on `t`) and narrowing from an unlabelled page onto a labelled
 * target page `t`, while blocking any origin that is private, narrower in `page_readers`/`folder_rule_ids`, pending-covered,
 * owner-only when `t` is not, or purged under a covering member/folder/pending rule.
 */
export function factOriginAllowedOnTargetSql(f: string, t: string, opts?: { prospective?: boolean; requireTargetNonPrivate?: boolean; requireEntityWithinTarget?: boolean; skipOwnerOnly?: boolean }): string {
  const prospective = opts?.prospective === true;
  const skipOwnerOnly = opts?.skipOwnerOnly === true;
  const prov = factProvenanceSlugSql(f);
  const purgedSlugClosed = (slugExpr: string) =>
    `(${slugExpr} IS NOT NULL${prospective ? '' : ` AND ${slugExpr} IS DISTINCT FROM ${t}.slug`} AND NOT EXISTS (SELECT 1 FROM pages fact_page WHERE fact_page.source_id = ${f}.source_id AND fact_page.slug = ${slugExpr})`
    + ` AND ((starts_with(${slugExpr}, '${MEMBER_PAGE_PREFIX}') AND ${t}.slug IS DISTINCT FROM ${slugExpr})`
    + ` OR (EXISTS (SELECT 1 FROM access_rules LIMIT 1) AND NOT COALESCE(gbrain_access_lineage_rules(${f}.source_id, gbrain_access_folder_rules(${f}.source_id, ${slugExpr})) <@ COALESCE(${t}.folder_rule_ids, ARRAY[]::text[]), true))`
    + ` OR (EXISTS (SELECT 1 FROM access_pending_coverage LIMIT 1) AND gbrain_access_pending_covers(${f}.source_id, ${slugExpr}))))`;
  const targetNonPrivate = opts?.requireTargetNonPrivate === true
    ? ` AND (${prospective ? `${t}.id = -1 OR ` : ''}(${privacyPartSql(t)} AND ${originAllowedSql(t)}))`
    : '';
  const pageOk = (p: string) => pageReadsToReadersOfSql(p, t, false, prospective, skipOwnerOnly);
  const keyedSlugs = nameKeyPagesSql(`${f}.entity_slug`);
  const entityWithinTarget = opts?.requireEntityWithinTarget === true
    ? ` AND NOT EXISTS (SELECT 1 FROM pages ep WHERE ep.source_id = ${f}.source_id AND ep.slug = ${f}.entity_slug AND NOT ${pageOk('ep')})`
      + ` AND CASE WHEN strpos(${f}.entity_slug, '/') = 0 THEN NOT EXISTS (SELECT 1 FROM pages ep WHERE ep.source_id = ${f}.source_id AND ep.slug = ANY(${keyedSlugs}) AND NOT ${pageOk('ep')}) ELSE TRUE END`
      + ` AND (${f}.entity_slug IS NULL OR EXISTS (SELECT 1 FROM pages ep_live WHERE ep_live.source_id = ${f}.source_id AND ep_live.slug = ${f}.entity_slug) OR NOT ((starts_with(${f}.entity_slug, '${MEMBER_PAGE_PREFIX}') AND ${t}.slug IS DISTINCT FROM ${f}.entity_slug) OR ((EXISTS (SELECT 1 FROM access_rules LIMIT 1) OR EXISTS (SELECT 1 FROM access_pending_coverage LIMIT 1)) AND (${factKeyRuledSql(f, `COALESCE(${t}.folder_rule_ids, ARRAY[]::text[])`)}))))`
    : '';
  const originSlugA = prospective ? `${f}.source_markdown_slug` : `CASE WHEN ${f}.source_markdown_slug IS DISTINCT FROM ${t}.slug THEN ${f}.source_markdown_slug END`;
  const originSlugB = prospective ? prov : `CASE WHEN ${prov} IS DISTINCT FROM ${t}.slug THEN ${prov} END`;
  const cols = pagePolicyColsSql('fact_page');
  const originPageArms = [
    `SELECT ${cols} FROM pages fact_page WHERE fact_page.source_id = ${f}.source_id AND fact_page.slug IN (${originSlugA}, ${originSlugB})`,
    `SELECT ${cols} FROM slug_aliases fo_rna JOIN pages fact_page ON fact_page.source_id = fo_rna.source_id AND fact_page.slug = fo_rna.canonical_slug WHERE EXISTS (SELECT 1 FROM slug_aliases fo_rna_any LIMIT 1) AND fo_rna.source_id = ${f}.source_id AND fo_rna.alias_slug = ${prov}`,
    `SELECT ${cols} FROM slug_rename_history fo_rnh JOIN pages fact_page ON fact_page.source_id = fo_rnh.source_id AND fact_page.slug = fo_rnh.new_slug WHERE EXISTS (SELECT 1 FROM slug_rename_history fo_rnh_any LIMIT 1) AND fo_rnh.source_id = ${f}.source_id AND fo_rnh.old_slug = ${prov}`,
    `SELECT ${cols} FROM derivation_inputs fo_di JOIN pages fact_page ON ${factDerivationInputPageMatchSql('fo_di', 'fact_page')} WHERE ${factDerivationInputPagesExistSql('fo_di_any')} AND fo_di.derived_table = 'facts' AND fo_di.derived_id = ${f}.id::text AND fo_di.input_table = 'pages'`,
  ];
  const renamedPurgedArms = [
    `SELECT 1 FROM slug_aliases fo_rna WHERE EXISTS (SELECT 1 FROM slug_aliases fo_rna_any LIMIT 1) AND fo_rna.source_id = ${f}.source_id AND fo_rna.alias_slug = ${prov} AND ${purgedSlugClosed('fo_rna.canonical_slug')}`,
    `SELECT 1 FROM slug_rename_history fo_rnh WHERE EXISTS (SELECT 1 FROM slug_rename_history fo_rnh_any LIMIT 1) AND fo_rnh.source_id = ${f}.source_id AND fo_rnh.old_slug = ${prov} AND ${purgedSlugClosed('fo_rnh.new_slug')}`,
  ];
  return `(${PAGES_READABLE_SQL} AND ${ORIGIN_AUX_TABLES_READABLE_SQL} AND ${ACCESS_TABLES_READABLE_SQL} AND NOT (SELECT gbrain_access_state_unreadable())${targetNonPrivate} AND ${factWithinPageReadersSql(f, t, false, prospective, skipOwnerOnly)} AND NOT EXISTS (SELECT 1 FROM (${originPageArms.join(' UNION ALL ')}) fact_page WHERE NOT ${pageOk('fact_page')})`
    + ` AND NOT EXISTS (${renamedPurgedArms.join(' UNION ALL ')})${skipOwnerOnly ? '' : ` AND NOT ${sharedFromClosedPageSql(f)}`}`
    + ` AND NOT ${purgedSlugClosed(prov)}`
    + ` AND NOT ${purgedSlugClosed(`${f}.source_markdown_slug`)}${entityWithinTarget})`;
}

/** Whether `f.entity_slug` (and any bare name-key page under NAME_KEY_PAGE_DIRS) passes `pagePred`. */
export function memberEntityAllowedSql(f: string, pagePred: (alias: string) => string): string {
  const keyedSlugs = nameKeyPagesSql(`${f}.entity_slug`);
  return `(${PAGES_READABLE_SQL} AND NOT EXISTS (SELECT 1 FROM pages ep WHERE ep.source_id = ${f}.source_id AND ep.slug = ${f}.entity_slug AND NOT ${pagePred('ep')}) AND CASE WHEN strpos(${f}.entity_slug, '/') = 0 THEN NOT EXISTS (SELECT 1 FROM pages ep WHERE ep.source_id = ${f}.source_id AND ep.slug = ANY(${keyedSlugs}) AND NOT ${pagePred('ep')}) ELSE TRUE END)`;
}

/**
 * Fact `f`'s origin is allowed on a plain target within `f.source_id`: blocks private, reader-scoped, folder-ruled,
 * pending-covered, and cross-source owner-only origins while allowing same-source owner-only lineage when `f.source_id`
 * is itself an owner-only source.
 */
export function factOriginAllowedInSourceSql(f: string, opts?: { requireUnrestrictedEntity?: boolean }): string {
  return `EXISTS (SELECT 1 FROM (SELECT -1::integer AS id, ${f}.source_id, ''::text AS slug, 'note'::text AS type, NULL::text[] AS page_readers, '{}'::jsonb AS frontmatter, NULL::text[] AS folder_rule_ids) fo_src WHERE ${factOriginAllowedOnTargetSql(f, 'fo_src', { prospective: true, requireEntityWithinTarget: opts?.requireUnrestrictedEntity })})`;
}

/**
 * Fact `f`'s origin is allowed on the live page at `slugExpr` in `f.source_id`, or when no live page exists there
 * (or `slugExpr` is NULL), on a prospective page at `slugExpr` (inheriting folder rules when `inheritFolderRules` is true)
 * or at source level (`slug = ''`, keeping purged member pages closed).
 */
export function factOriginAllowedOnSlugSql(
  f: string,
  slugExpr: string,
  inheritFolderRules = false,
  opts?: { requireTargetNonPrivate?: boolean; requireUnrestrictedEntity?: boolean; requireEntityWithinTarget?: boolean },
): string {
  const folderExpr = inheritFolderRules ? `gbrain_access_folder_rules(${f}.source_id, ${slugExpr})` : 'NULL::text[]';
  const missingSlugExpr = inheritFolderRules ? `COALESCE(${slugExpr}, '')::text` : `''::text`;
  return `EXISTS (SELECT 1 FROM (SELECT p.id, p.source_id, p.slug, p.type, p.page_readers, p.frontmatter, p.folder_rule_ids FROM pages p WHERE p.source_id = ${f}.source_id AND p.slug = ${slugExpr} AND p.deleted_at IS NULL UNION ALL SELECT -1::integer, ${f}.source_id, ${missingSlugExpr}, 'note'::text, NULL::text[], '{}'::jsonb, ${folderExpr} WHERE ${slugExpr} IS NULL OR NOT EXISTS (SELECT 1 FROM pages p2 WHERE p2.source_id = ${f}.source_id AND p2.slug = ${slugExpr} AND p2.deleted_at IS NULL)) fo_tp WHERE ${factOriginAllowedOnTargetSql(f, 'fo_tp', { prospective: true, requireTargetNonPrivate: opts?.requireTargetNonPrivate, requireEntityWithinTarget: opts?.requireEntityWithinTarget || opts?.requireUnrestrictedEntity })})`;
}

/**
 * Vetted SQL builder for `readMemberPageWithdrawal` (engine-sql/facts-trust.ts): full own-page and off-page
 * readability predicate for a backing withdrawn fact row `f`, covering provenance slugs, renames, derivation_inputs,
 * purged origin rules, owner-only lineage, and entity pages.
 */
/** SQL conjunct blocking a held fact whose entity sits under an unsatisfied folder rule or pending prefix. */
export function heldEntityRuledSql(f: string, satisfiedArraySql: string): string {
  return ` AND NOT (${f}.entity_slug IS NOT NULL AND COALESCE(${holdingSlugSql(`${f}.source_markdown_slug`)}, false) AND (${factKeyRuledSql(f, satisfiedArraySql)}))`;
}

export function memberWithdrawalReadableSql(
  f: string,
  pageParamSql: string,
  q: { owner: boolean; identity: readonly string[]; satisfied: readonly string[]; page: string | null | undefined },
): string {
  const memberReads = (alias: string) =>
    q.owner ? ownerReadPolicyFragment(alias, q.identity, q.satisfied) : readPolicyFragment(alias, q.identity, true, q.satisfied);
  const satisfied = q.satisfied.length && q.satisfied.every(validQualifiedRuleId) ? [...new Set(q.satisfied)].sort() : [];
  const satisfiedArraySql = satisfied.length ? `ARRAY[${satisfied.map(id => `'${id}'`).join(', ')}]::text[]` : 'ARRAY[]::text[]';
  const ownMemberSlug = typeof q.page === 'string' && q.page.startsWith(MEMBER_PAGE_PREFIX) && ACCESS_ID_RE.test(q.page.slice(MEMBER_PAGE_PREFIX.length)) ? q.page : null;
  const ownerOnly = `${q.owner ? '' : ` AND NOT ${ownerOnlyFactSql(f, currentOwnerOnlyForm())}`}${notMadeFromClosedSourceSql(callerAccessRecord(), 'facts', f)}`;
  const entityOk = `(${memberEntityAllowedSql(f, memberReads)}${heldEntityRuledSql(f, satisfiedArraySql)})`;
  const ownPageOk = `(${f}.source_markdown_slug = ${pageParamSql} AND EXISTS (SELECT 1 FROM pages own_p WHERE own_p.source_id = ${f}.source_id AND own_p.slug = ${pageParamSql} AND own_p.deleted_at IS NULL AND ${memberReads('own_p')} AND ${factOriginAllowedOnTargetSql(f, 'own_p', { skipOwnerOnly: q.owner })}${q.owner ? '' : ` AND NOT ${cameFromClosedPageSql(f)}`}) AND ${entityOk}${ownerOnly})`;
  const offPageOk = `(${f}.source_markdown_slug IS DISTINCT FROM ${pageParamSql} AND ${q.owner ? 'TRUE' : `${f}.visibility = 'world' AND NOT ${cameFromClosedPageSql(f)}`} AND ${factProvenancePagesAllowedSql(f, memberReads('pp'))}${factProvenanceOriginRuledSql(f, { satisfiedArraySql, ownMemberSlug, lineage: true })} AND ${entityOk}${ownerOnly})`;
  return `(${ownPageOk} OR ${offPageOk})`;
}

/**
 * Vetted SQL builder for `readReplacementTarget` (engine-sql/facts-trust.ts): remote privacy + own-page + entity-page
 * predicate on fact row `f`. Member ids pass ACCESS_ID_RE before embedding; `ownParamSql` is a constant placeholder.
 */
export function replacementTargetPrivacySql(f: string, ownPage: string | null, ownParamSql: string): { sql: string; usesOwnParam: boolean } {
  const hasCaller = callerAccessRecord() !== null;
  const entityFloor = hasCaller ? privateEntityFilterForCaller(f, true) : remoteEntityFloorSql(f, true);
  const floorBranch = `(${remoteProvenanceFloorSql(f)} AND ${entityFloor})`;
  if (!ownPage || ownPage === SCOPE_PAGE_SLUG) return { sql: floorBranch, usesOwnParam: false };
  if (ownPage.startsWith(MEMBER_PAGE_PREFIX)) {
    const memberId = ownPage.slice(MEMBER_PAGE_PREFIX.length);
    if (!ACCESS_ID_RE.test(memberId)) return { sql: floorBranch, usesOwnParam: false };
    const ownPagePolicy = hasCaller ? privatePagesFilterForCaller('own_p') : readPolicyFragment('own_p', [`member:${memberId}`], true, []);
    const ownEntity = hasCaller ? privateEntityFilterForCaller(f, true) : `(${memberEntityAllowedSql(f, ep => readPolicyFragment(ep, [`member:${memberId}`], true, []))}${heldEntityRuledSql(f, 'ARRAY[]::text[]')})`;
    const ownBranch = `(${f}.source_markdown_slug = ${ownParamSql} AND EXISTS (SELECT 1 FROM pages own_p WHERE own_p.source_id = ${f}.source_id AND own_p.slug = ${ownParamSql} AND own_p.deleted_at IS NULL AND own_p.page_readers && ARRAY['member:${memberId}']::text[] AND ${ownPagePolicy} AND ${factOriginReadsToMemberSql(f, 'own_p')}) AND ${ownEntity})`;
    return { sql: `(${ownBranch} OR ${floorBranch})`, usesOwnParam: true };
  }
  if (hasCaller) return { sql: floorBranch, usesOwnParam: false };
  const ownPageUnrestricted = `(own_p.page_readers IS NULL AND NOT (own_p.frontmatter ? 'readable_by') AND own_p.folder_rule_ids IS NULL AND NOT gbrain_access_pending_covers(own_p.source_id, own_p.slug) AND ${ACCESS_TABLES_READABLE_SQL} AND NOT (SELECT gbrain_access_state_unreadable()) AND NOT ${ownerOnlyPageSql('own_p', currentOwnerOnlyForm())})`;
  const ownBranch = `(${f}.source_markdown_slug = ${ownParamSql} AND EXISTS (SELECT 1 FROM pages own_p WHERE own_p.source_id = ${f}.source_id AND own_p.slug = ${ownParamSql} AND own_p.deleted_at IS NULL AND ${ownPageUnrestricted} AND ${factOriginAllowedOnTargetSql(f, 'own_p')}) AND ${entityFloor})`;
  return { sql: `(${ownBranch} OR ${floorBranch})`, usesOwnParam: true };
}

/**
 * A short hash of everything about the current caller that changes what a read returns (the attested actor, the
 * member identity, an audience), or '' outside a member or audience record. Cache and session-state keys append it.
 */
export function callerIdentityKey(): string {
  const access = currentCallerAccess();
  if (!access.actor && !access.identity.length && !access.audienceIdentities.length && !access.audience) return '';
  const parts = { actor: access.actor ? [access.actor.system, access.actor.member] : null, identity: access.identity, audience: access.audienceIdentities, entries: access.audience,
    ...(access.lineage ? { owner_reads: access.owner ? (access.ownerReadsRestricted ? 'restricted' : 'lineage') : 'member_lineage' } : {}),
    ...(access.audienceKindMembers.length ? { audience_kind: access.audienceKindMembers } : {}),
    ...(access.labelledOnly ? { labelled_only: true } : {}) };
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}

/**
 * A per-session state key (the delta cursor) for the current caller: `base` for a credential reading as itself, so a
 * change to its member's groups or the upgrade keeps its cursor; otherwise `base` plus the person the call serves (the
 * attested member, or the asserted audience entries), never the group-derived identity.
 */
export function callerSessionKey(base: string | null): string | null {
  const access = currentCallerAccess();
  const person = access.actor ? { actor: [access.actor.system, access.actor.member] } : access.audience ? { audience: [...access.audience].sort() } : null;
  return person ? `${base ?? 'remote'}#id:${createHash('sha256').update(JSON.stringify(person)).digest('hex').slice(0, 16)}` : base;
}

/**
 * Whether a stored write's actingFor is the current caller's, compared the way submissionAuthority stores it: the same
 * attested system and member, else the same audience (distinct entries, any order), else neither.
 */
export function sameAttestedActor(stored: unknown): boolean {
  const { actor, audience } = currentCallerAccess();
  if (actor) {
    const row = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored as { system?: unknown; member?: unknown } : null;
    return !!row && row.system === actor.system && row.member === actor.member;
  }
  if (!audience?.length) return stored === undefined || stored === null;
  const key = (list: readonly unknown[]) => [...new Set(list)].map(String).sort().join(',');
  return Array.isArray(stored) && key(stored) === key(audience);
}

/** Callerless strict entity-page floor (always enforces privacy + member-access + owner-only regardless of processPrivacyRelaxed(), preserving caller folderCoverage and remotePolicy.schemaVersion). */
export function remoteEntityFloorSql(factAlias: string, perCandidate = true): string {
  const access = callerAccessRecord();
  const entityPolicy = access
    ? withCallerAccess({
        identity: [], audience: null, audienceIdentities: [], actor: null,
        satisfiedRuleIds: [], folderCoverage: access.folderCoverage,
        privateReadableSources: [], privateFactSources: [],
        hidePrivate: true, owner: false, lineage: false, ownerReadsRestricted: false,
        audienceKindMembers: [], labelledOnly: false, restricted: true,
        remotePolicy: access.remotePolicy ? { ...access.remotePolicy, privacyRelaxed: false, restricted: true } : null,
      }, () => readPolicyFragment('entity_pp', [], true))
    : readPolicyFragment('entity_pp', [], true);
  const held = `CASE WHEN ${factAlias}.entity_slug IS NOT NULL AND ${holdingSlugSql(`${factAlias}.source_markdown_slug`)} THEN ${factAlias}.source_markdown_slug END`;
  const keyedSlugs = nameKeyPagesSql(`${factAlias}.entity_slug`);
  const off = perCandidate ? ' OFFSET 0' : '';
  const keyed = `CASE WHEN strpos(${factAlias}.entity_slug, '/') = 0 THEN NOT EXISTS (SELECT 1 FROM pages entity_pp WHERE entity_pp.source_id = ${factAlias}.source_id AND entity_pp.slug = ANY(${keyedSlugs}) AND NOT ${entityPolicy}${off}) ELSE TRUE END`;
  const heldRuled = heldEntityRuledSql(factAlias, 'ARRAY[]::text[]');
  return `(NOT EXISTS (SELECT 1 FROM pages entity_pp WHERE entity_pp.source_id = ${factAlias}.source_id AND entity_pp.slug IN (${factAlias}.entity_slug, ${held}) AND NOT ${entityPolicy}${off}) AND ${keyed}${heldRuled})`;
}
