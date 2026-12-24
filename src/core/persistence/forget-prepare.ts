/**
 * GBRA-190 G4: forget and forget_fact are fence edits. Git is the parent, so a withdrawal is one coordinated
 * publication: its preparation strikes the claim (`withdrawnFact`: `~~claim~~` and `forgotten: ...`, the overlay's
 * rendering) in the file of every page that carries it, the coordinator publishes those files under one recovery
 * record and one Git commit (the request's page plus a CompanionPage per other page, coordinator.ts), and the
 * publication transaction then writes the ledger row, the expiries and the chunk invalidation (recordFactWithdrawal's
 * `publication` mode). No withdrawal-mirror effect is queued for it; that effect only drains rows queued before.
 *
 * A page's file is struck when the withdrawal applies to it (its subject is '*' or the page's slug, as the read overlay
 * applies it) and the page has a canonical file; a deleted page, or one whose file is missing, gets no file, as the
 * mirror never resurrected one. A file that differs from the database refuses the forget (the uncoordinated-edit
 * refusal every coordinated page write gives) instead of leaving it unstruck.
 */
import { ruleOwnerOnly } from '../rules/admission.ts';
import { isRuleSlug } from '../rules/record.ts';
import { existsSync } from 'node:fs';
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import type { PageSnapshot, PageWithdrawal } from '../page-state/types.ts';
import { verbError } from '../ops/contract.ts';
import { overlayCanonicalBodies } from '../page-state/snapshot.ts';
import { serializePageToMarkdown } from '../markdown.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { planFactWithdrawal, differentStatement, otherWithdrawnFacts, recordFactWithdrawal } from '../facts/withdrawal.ts';
import { rebuildPendingPageProjections } from '../page-state/projections.ts';
import { projectionEligibleSql, WITHDRAWALS_READABLE_SQL, withdrawnFactHiddenSql } from '../eligibility/sql.ts';
import { withEngineScope } from '../engine-scope.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../migrate-pending.ts';
import { callerAccessRecord, currentCallerAccess, ownerReadPolicyFragment, privatePagesFilterForCaller, readPolicyFragment, remoteProvenanceFloorSql, resolveExcludePrivatePages, withCallerAccess } from '../search/private-visibility.ts';
import { folderAccessForAll, memberIdentityFor } from '../access/caller.ts';
import { ACCESS_ID_RE } from '../access/principals.ts';
import { remoteForgetRaced, supersessionGuarded } from '../trust/supersede-handlers.ts';
import { compareTrust, storedTrustTier, type TrustTier } from '../trust/tier.ts';
import { assertNoSavedRuleReached } from '../policy/saved-rules.ts';
import { materializedPage } from './segmented-apply.ts';
import { prepareFileTarget, snapshotLedger, unreadPageFile } from './page-prepare.ts';
import { pageIdentityError } from './page-identity.ts';
import { withTrustKeep } from './context.ts';
import { callerMember, factOriginAllowedOnTargetSql, factWithdrawalSubjectSql, withdrawalReachedFactSql, heldEntityRuledSql, MEMBER_PAGE_PREFIX, memberEntityAllowedSql, onOwnedMemoryPageSql, remoteEntityFloorSql } from '../access/member-facts.ts';
import { validQualifiedRuleId } from '../access/folder-rules.ts';
import { factProvenanceOriginRuledSql, factProvenancePagesAllowedSql } from '../facts/provenance-slug-sql.ts';
import { unbackedEntitySql } from '../facts/withdrawal-schema.ts';
import { storedMemberCallerAccess, storedOwnerSpeaksForItself } from './page-visibility.ts';
import type { CompanionPage, PageMutationFile, PreparedMutation } from './coordinator.ts';
import type { WriteAuthority, WriteRequest } from './model.ts';
import { factsFenceView, isHoldingSlug, normalizeClaimWhitespace } from '../facts-fence.ts';
import { readLineBreaks } from '../fence-shared.ts';
import { prepareFenceRowRetirement } from '../facts/fence-fact-append.ts';

interface ForgetTarget { id: number; entity_slug: string | null; trust_tier?: string | null }

/**
 * A fact saved without an entity says nothing about whom it concerns, so its
 * withdrawal reaches the claim under every entity. When that claim is active
 * on entity-linked facts, forgetting the unlinked copy would silently withdraw
 * them too, and a withdrawn claim cannot be remembered again; refuse and name them. GBRA-574: a fact on an unbacked
 * name key withdraws source-wide the same way, so it is checked against every other entity's copy.
 * A caller that cannot read private pages never withdraws an active copy it
 * cannot see: the refusal is then one fixed text that names no fact.
 */
export async function refuseForgetReachingOtherCopies(tx: BrainEngine, sourceId: string, fact: ForgetTarget, remote: boolean, excludePrivate: boolean): Promise<void> {
  const id = fact.id;
  if (excludePrivate && schemaVersionSeen(tx) === undefined) await recordSchemaVersionIfKnown(tx);
  const runScoped = <T>(fn: () => Promise<T>) => (excludePrivate ? withEngineScope(tx, fn) : fn());
  const unbacked = fact.entity_slug !== null && (await tx.executeRaw<{ unbacked: boolean }>(
    `SELECT ${unbackedEntitySql('u')} AS unbacked FROM facts u WHERE u.id=$1 AND u.source_id=$2`, [id, sourceId]))[0]?.unbacked === true;
  if (fact.entity_slug === null || unbacked) {
    const linked = await runScoped(() => tx.executeRaw<{ id: number; entity_slug: string }>(`SELECT l.id,l.entity_slug FROM facts u
      JOIN facts l ON l.source_id=u.source_id AND l.visibility=u.visibility AND l.entity_slug IS NOT NULL AND l.entity_slug IS DISTINCT FROM u.entity_slug AND l.id<>u.id
        AND l.expired_at IS NULL AND (l.valid_until IS NULL OR l.valid_until > now())
        AND gbrain_fact_fingerprint(l.fact)=gbrain_fact_fingerprint(u.fact) AND gbrain_fact_marks_cover(gbrain_fact_marks(u.fact), gbrain_fact_marks(l.fact))
      WHERE u.id=$1 AND u.source_id=$2 AND ${projectionEligibleSql('facts', 'l', undefined)} AND ($3::boolean=false OR l.visibility='world')${excludePrivate ? ` AND ${remoteProvenanceFloorSql('l')} AND ${remoteEntityFloorSql('l', true)}` : ''}
      ORDER BY l.id LIMIT 5`, [id, sourceId, remote]));
    if (linked.length) {
      const named = linked.map(row => `#${row.id} (${row.entity_slug})`).join(', ');
      throw verbError('invalid_params',
        `claim_linked: fact #${id} was saved ${unbacked ? `on the name tag ${fact.entity_slug}, which has no page` : 'without an entity'}, and the same claim is active as ${named}. Forgetting #${id} would withdraw those facts too, so nothing was forgotten.`,
        `Keep the linked ${linked.length === 1 ? 'fact' : 'facts'}: the copy without an entity needs no cleanup (remember the claim with entity and replaces: "${id}" retires it). To withdraw the claim everywhere, forget ${linked.map(row => `#${row.id}`).join(', ')} first, then #${id}.`);
    }
  }
  if (!excludePrivate && !remote) return;
  const hidden = await runScoped(() => {
    const visibleCopy = excludePrivate
      ? `(${projectionEligibleSql('facts', 'l', undefined)} AND ${remoteProvenanceFloorSql('l')} AND ${remoteEntityFloorSql('l', true)})`
      : `(${projectionEligibleSql('facts', 'l', undefined)})`;
    return tx.executeRaw(`SELECT 1 FROM facts u
    CROSS JOIN LATERAL (SELECT ${factWithdrawalSubjectSql('u')} AS subject, gbrain_fact_marks(u.fact) AS marks) q
    JOIN facts l ON l.source_id=u.source_id AND l.visibility=u.visibility AND l.id<>u.id AND l.expired_at IS NULL
      AND (((u.entity_slug IS NULL OR ${unbackedEntitySql('u')} OR l.entity_slug=u.entity_slug) AND (l.valid_until IS NULL OR l.valid_until > now()))
        OR ${withdrawalReachedFactSql('q', 'l')})
      AND gbrain_fact_fingerprint(l.fact)=gbrain_fact_fingerprint(u.fact) AND gbrain_fact_marks_cover(q.marks, gbrain_fact_marks(l.fact))
    WHERE u.id=$1 AND u.source_id=$2 AND (NOT ${WITHDRAWALS_READABLE_SQL} OR (${withdrawnFactHiddenSql('l')} AND NOT ${visibleCopy})) LIMIT 1`, [id, sourceId]);
  });
  if (hidden.length) throw claimActiveElsewhere(id);
}

const claimActiveElsewhere = (id: number) => verbError('invalid_params',
  `claim_linked: the same claim as fact #${id} is active elsewhere in this brain. Forgetting #${id} would withdraw it there too, so nothing was forgotten.`,
  'Keep the fact. To withdraw the claim everywhere, ask the user to forget it on the brain host.');

/** The same refusal for a member's forget on its own page: every copy that withdrawal would end must be one the member reads there. */
export async function refuseMemberForgetReachingOtherCopies(tx: BrainEngine, sourceId: string, id: number, excludePrivate: boolean, ownPage: string, storedAuthority?: WriteAuthority): Promise<void> {
  const reached = await tx.executeRaw<{ id: number }>(`SELECT l.id FROM facts u
    CROSS JOIN LATERAL (SELECT ${factWithdrawalSubjectSql('u')} AS subject, gbrain_fact_marks(u.fact) AS marks) q
    JOIN facts l ON l.source_id=u.source_id AND l.visibility=u.visibility AND l.id<>u.id AND l.expired_at IS NULL
      AND gbrain_fact_fingerprint(l.fact)=gbrain_fact_fingerprint(u.fact) AND ${withdrawalReachedFactSql('q', 'l')}
    WHERE u.id=$1 AND u.source_id=$2 AND (NOT ${WITHDRAWALS_READABLE_SQL} OR ${withdrawnFactHiddenSql('l')})`, [id, sourceId]);
  for (const copy of reached) {
    if (!await readForgetTarget(tx, Number(copy.id), sourceId, true, excludePrivate, false, ownPage, true, storedAuthority)) throw claimActiveElsewhere(id);
  }
}

/**
 * The tier of the most trusted active fact the withdrawal of `id` would end besides itself (expireFactsByWithdrawal's
 * reach), when a remote caller may not end it; null otherwise. Asked after the refusals above, so every copy
 * counted here is one the caller reads.
 */
export async function moreTrustedCopyTier(tx: BrainEngine, sourceId: string, id: number): Promise<TrustTier | null> {
  const copies = await tx.executeRaw<{ trust_tier: string }>(`SELECT DISTINCT facts.trust_tier FROM facts u
    CROSS JOIN LATERAL (SELECT ${factWithdrawalSubjectSql('u')} AS subject, gbrain_fact_marks(u.fact) AS marks) q
    JOIN facts ON facts.source_id=u.source_id AND facts.visibility=u.visibility AND facts.id<>u.id AND facts.expired_at IS NULL
      AND gbrain_fact_fingerprint(facts.fact)=gbrain_fact_fingerprint(u.fact)
      AND ${withdrawalReachedFactSql('q', 'facts')}
    WHERE u.id=$1 AND u.source_id=$2`, [id, sourceId]);
  return copies.map(c => storedTrustTier(c.trust_tier)).filter(t => supersessionGuarded('agent_written', t)).sort(compareTrust).at(-1) ?? null;
}

/** The owner's member identity and the folder rules it satisfies, as ownerReachesFact judges them. */
export interface OwnerReader { identity: readonly string[]; satisfied: readonly string[] }

/** GST-2346: the OwnerReader of a stored write's principal, re-resolved live (a member disabled or unbound reads as nobody). */
export async function storedOwnerReader(engine: BrainEngine, authority: WriteAuthority): Promise<OwnerReader> {
  const identity = await memberIdentityFor(engine, authority);
  return { identity, satisfied: (await folderAccessForAll(engine, [identity])).satisfiedRuleIds };
}

/**
 * A withdrawal ends every active fact with the claim's fingerprint and signs, and those ignore case and other punctuation. An undo is about
 * one learned fact, so it is refused while another active fact would end with it. It names none of them: the reader may not see them.
 */
export async function refuseUndoReachingOtherFacts(tx: BrainEngine, sourceId: string, id: number): Promise<void> {
  if (!(await otherWithdrawnFacts(tx, id, sourceId)).some(other => other.current)) return;
  throw verbError('invalid_params',
    `claim_duplicate: other active facts read the same as fact #${id} once capitals and punctuation are ignored. Undoing it would remove them too and stop them from being saved again. Nothing was forgotten.`,
    `Ask the user whether all of them should go. If so, call forget with id ${id}.`);
}

/**
 * #13216: a withdrawal ignores case and all punctuation but signs (facts/claim-marks.ts), so forgetting "said no, more
 * tests" would also end "said no more tests", which a page save now keeps beside it. A forget is refused while it would
 * end an active fact with other text, unless the caller names each of them in `also`. `reads` limits a remote caller to the facts it can read: any other is not named, and `also` does not reach it.
 * Nor does `also` let an `agent` end a fact more trusted than its own writes, which it could not forget by its id either.
 */
export async function refuseForgetReachingDifferentFacts(tx: BrainEngine, sourceId: string, id: number, also: unknown, reads: { remote: boolean; excludePrivate: boolean } | null, agent: boolean): Promise<void> {
  const accepted = new Set((Array.isArray(also) ? also : []).map(Number));
  const others = (await otherWithdrawnFacts(tx, id, sourceId)).filter(other => differentStatement(other.fact, other.target));
  const reached = others.map(other => other.id);
  if (!reached.length) return;
  if (reads && (reads.remote || reads.excludePrivate)) {
    if (reads.excludePrivate && schemaVersionSeen(tx) === undefined) await recordSchemaVersionIfKnown(tx);
    const readable = () => tx.executeRaw(`SELECT id FROM facts WHERE source_id=$1 AND id=ANY($2::bigint[]) AND ($3::boolean=false OR visibility='world')
      AND ${projectionEligibleSql('facts', 'facts', undefined)}${reads.excludePrivate ? ` AND ${remoteProvenanceFloorSql('facts')} AND ${remoteEntityFloorSql('facts', true)}` : ''}`, [sourceId, reached, reads.remote]);
    if ((await (reads.excludePrivate ? withEngineScope(tx, readable) : readable())).length < reached.length) throw verbError('invalid_params',
      `claim_similar: forgetting fact #${id} would also end another active fact with different text, which this caller cannot read. Nothing was forgotten.`,
      'Keep the fact, or ask the user to forget it on the brain host.');
  }
  const guarded = agent ? others.find(other => supersessionGuarded('agent_written', other.trust_tier)) : undefined;
  if (guarded) throw verbError('invalid_params',
    `claim_similar: forgetting fact #${id} would also end #${guarded.id}, which is ${guarded.trust_tier}; an agent cannot forget it. Nothing was forgotten.`,
    `Keep fact #${id}, or tell the user that forgetting it also ends #${guarded.id}, and that they can do that on the brain host: gbrain forget ${id}.`);
  const different = reached.filter(other => !accepted.has(other));
  if (!different.length) return;
  const named = different.map(other => `#${other}`).join(', '), one = different.length === 1;
  const deleted = [...new Set(others.flatMap(other => (accepted.has(other.id) ? [] : other.deleted_page ?? [])))];
  const error = verbError('invalid_params',
    `claim_similar: forgetting fact #${id} would also end ${named}${deleted.length ? ` (on the deleted page ${deleted.join(', ')}, which can still be restored)` : ''}, because a forget ignores capitals and most punctuation, such as a comma or a quotation mark. Nothing was forgotten.`,
    `Show the user #${id} and ${named}, and ask which should go. If all of them, forget #${id} again with also: ${JSON.stringify(different.map(String))}. To keep ${one ? named : 'one of them'}, ${deleted.length ? `first restore ${deleted.join(', ')} (gbrain restore), then` : 'first'} remember it in clearly different words with replaces: "${one ? different[0] : '<its id>'}", then forget #${id}.`);
  error.fix = { ask_user: true, argv: ['gbrain', 'forget', String(id), '--source', sourceId, '--also', different.join(',')], consent: [], actor: 'agent', requires_exclusive: false,
    why: `Forgets #${id} and ends ${named} with it.`, user_message: `Forgetting fact #${id} would also end ${named}, because gbrain ignores punctuation such as a comma when it forgets. Should ${one ? 'both' : 'all of them'} go?` };
  throw error;
}

/**
 * GST-2346 D1: whether fact id is one the brain owner's own credential withdraws besides the facts every remote caller
 * reads and the facts on its member page: a fact on no member or scope page whose source page and entity page (each
 * where one exists) the owner both reads under GST-2490's owner read rule and may write as a member (readers that name
 * it, folder rules it satisfies, no private visibility). A fact on or about a private page, another member's page or a
 * page whose readers leave the owner out stays with the brain host; the owner opt-in to read such pages never widens this.
 */
export async function ownerReachesFact(engine: BrainEngine, id: number, sourceId: string, owner: OwnerReader): Promise<boolean> {
  if (schemaVersionSeen(engine) === undefined) await recordSchemaVersionIfKnown(engine);
  return withEngineScope(engine, async () => {
    const ownerPage = (alias: string) => `(${ownerReadPolicyFragment(alias, owner.identity, owner.satisfied)} AND ${readPolicyFragment(alias, owner.identity, true, owner.satisfied)})`;
    const validSatisfied = owner.satisfied.length && owner.satisfied.every(validQualifiedRuleId) ? [...new Set(owner.satisfied)].sort() : [];
    const satisfiedArr = validSatisfied.length
      ? `ARRAY[${validSatisfied.map(r => `'${r}'`).join(',')}]::text[]`
      : 'ARRAY[]::text[]';
    const ownMember = owner.identity.find(p => p.startsWith('member:'))?.slice('member:'.length);
    const ownMemberSlug = ownMember && /^[a-z0-9._-]+$/i.test(ownMember) ? `${MEMBER_PAGE_PREFIX}${ownMember}` : null;
    return (await engine.executeRaw(`SELECT 1 FROM facts WHERE id=$1 AND source_id=$2 AND NOT ${onOwnedMemoryPageSql('facts')}
      AND ${factProvenancePagesAllowedSql('facts', ownerPage('pp'))}
      AND (${memberEntityAllowedSql('facts', ownerPage)}${heldEntityRuledSql('facts', satisfiedArr)})
      ${factProvenanceOriginRuledSql('facts', { satisfiedArraySql: satisfiedArr, ownMemberSlug, lineage: true })}`, [id, sourceId])).length > 0;
  });
}

/**
 * The fact a forget names, under the caller's visibility (locked inside a transaction when `lock`); null when it is not
 * visible. GST-359 D: a member's forget (`ownPage`, its member page) reads only the private facts on that page while
 * the page names the member among its readers; the coordinator checks the page's visibility to the stored writer.
 */
export async function readForgetTarget(engine: BrainEngine, id: number, sourceId: string, remote: boolean, excludePrivate: boolean, lock = false, ownPage: string | null = null, requireEligible = remote || excludePrivate, storedAuthority?: WriteAuthority) {
  if ((ownPage || excludePrivate) && schemaVersionSeen(engine) === undefined) await recordSchemaVersionIfKnown(engine);
  const run = () => engine.executeRaw<ForgetTarget & { source_markdown_slug: string | null; row_num: number | null; expired_at: Date | null }>(`SELECT id,entity_slug,source_markdown_slug,row_num,expired_at,trust_tier FROM facts
    WHERE id=$1 AND source_id=$2 AND ${ownPage ? `visibility='private' AND source_markdown_slug=$3 AND ${projectionEligibleSql('facts', 'facts', undefined)} AND EXISTS (SELECT 1 FROM pages member_page
      WHERE member_page.source_id=facts.source_id AND member_page.slug=$3 AND member_page.deleted_at IS NULL AND member_page.page_readers && ARRAY[$4::text]
        AND ${privatePagesFilterForCaller('member_page')}
        AND ${factOriginAllowedOnTargetSql('facts', 'member_page')})`
    : `($3::boolean=false OR visibility='world')${requireEligible ? ` AND ${projectionEligibleSql('facts', 'facts', undefined, { allowSoftDeleted: true })}` : ''}${excludePrivate ? ` AND ${remoteProvenanceFloorSql('facts')} AND ${remoteEntityFloorSql('facts', true)}` : ''}`}${lock ? ' FOR UPDATE' : ''}`,
  ownPage ? [id, sourceId, ownPage, `member:${ownPage.slice(MEMBER_PAGE_PREFIX.length)}`] : [id, sourceId, remote]);
  if (ownPage) {
    const memberId = ownPage.startsWith(MEMBER_PAGE_PREFIX) ? ownPage.slice(MEMBER_PAGE_PREFIX.length) : '';
    if (!ACCESS_ID_RE.test(memberId)) return null;
    if (storedAuthority) {
      const access = await storedMemberCallerAccess(engine, storedAuthority, excludePrivate);
      const [fact] = await withCallerAccess(access, () => withEngineScope(engine, run));
      return fact ?? null;
    }
    if (callerAccessRecord() !== null) {
      const access = currentCallerAccess();
      const [fact] = access.restricted
        ? await withEngineScope(engine, run)
        : await withCallerAccess({ ...access, restricted: true }, () => withEngineScope(engine, run));
      return fact ?? null;
    }
    const { folderCoverage } = await folderAccessForAll(engine, [[]]);
    const [fact] = await withCallerAccess({
      identity: [`member:${memberId}`],
      audienceIdentities: [],
      satisfiedRuleIds: [],
      folderCoverage,
      owner: false,
      hidePrivate: excludePrivate,
      privateReadableSources: [],
      restricted: true,
      labelledOnly: false,
    }, () => withEngineScope(engine, run));
    return fact ?? null;
  }
  const [fact] = excludePrivate ? await withEngineScope(engine, run) : await run();
  return fact ?? null;
}

export async function prepareForgetMutation(engine: BrainEngine, row: WriteRequest, _config: GBrainConfig, signal?: AbortSignal): Promise<PreparedMutation> {
  signal?.throwIfAborted();
  const p = row.intent ?? {};
  const id = Number(p.id);
  const rawId = String(p.id ?? '').trim();
  const sourceId = row.source_id;
  const remote = row.authority.remote !== false;
  if (remote && isRuleSlug(row.slug)) throw ruleOwnerOnly(row.slug);
  const reason = typeof p.reason === 'string' && p.reason.trim() ? p.reason.trim() : null;
  // GST-359 D: a member's withdrawal of a fact on its own member page (submitForgetMutation records the page).
  const ownPage = remote && typeof p.member_page === 'string' && p.member_page === row.slug && row.slug.startsWith(MEMBER_PAGE_PREFIX) ? row.slug : null;
  // GST-2346 D1: the owner's withdrawal of a fact off its member page that other remote callers do not reach
  // (submitForgetMutation marks it). The owner and the fact's page are judged again here from the stored principal, so a
  // request whose writer is no longer the owner, or whose page no longer names it, reads the fact as any remote caller
  // does: not found. The fact itself is judged by ownerReachesFact; another copy of the claim on a page kept from remote
  // writers still refuses the withdrawal.
  const ownerReach = remote && !ownPage && p.owner_reach === true && Number.isSafeInteger(id) && id > 0
    && await storedOwnerSpeaksForItself(engine, row.authority) && await ownerReachesFact(engine, id, sourceId, await storedOwnerReader(engine, row.authority));
  const worldOnly = remote && !ownerReach;
  const excludePrivate = !ownerReach && await resolveExcludePrivatePages(engine, remote);
  const copiesHidden = ownerReach || excludePrivate;
  const missing = () => verbError(row.operation === 'forget' ? 'not_found' : 'fact_not_found',
    `No fact with id "${rawId}".`, 'Ids come from remember/recall. Recall the entity first to find the right fact.');
  if (!Number.isSafeInteger(id) || id <= 0) throw missing();
  const fact = await readForgetTarget(engine, id, sourceId, worldOnly, excludePrivate, false, ownPage, remote, row.authority);
  if (!fact) throw missing();
  const plan = await planFactWithdrawal(engine, id, sourceId, worldOnly, ownPage ? undefined : excludePrivate, ownPage);
  if (!plan) throw missing();
  // The files are struck with this timestamp, and the ledger row records it, so the file and the read overlay agree.
  const withdrawnAt = new Date().toISOString();
  const withdrawal: PageWithdrawal = { visibility: plan.visibility, fact_hash: plan.fact_hash, marks: plan.marks, withdrawn_at: withdrawnAt };
  const struck = new Set(plan.affected.map(page => page.slug));
  const strike = async (slug: string, snapshot: PageSnapshot | null): Promise<PageMutationFile | undefined> => {
    if (!snapshot || snapshot.page.deleted_at || !row.worktree_id || !struck.has(slug) || (plan.subject !== '*' && plan.subject !== slug)) return undefined;
    const target = { source_id: sourceId, worktree_id: row.worktree_id, slug, operation: row.operation };
    if (isSegmentedPage(snapshot.page)) {
      // A segmented page's file is streamed from its segments under the ledger plus this withdrawal (export's overlay),
      // never rendered as one string, so a page of any size can be struck.
      const struckFile = await unreadPageFile(engine, snapshot, undefined, { ...snapshotLedger(snapshot), withdrawals: [...snapshot.withdrawals, withdrawal] });
      if (struckFile.hash === (await unreadPageFile(engine, snapshot)).hash) return undefined;
      const file = await prepareFileTarget(engine, target, snapshot, struckFile, undefined, { allowMissing: true, remote, multiPageTargets });
      return file && file.content !== null && existsSync(file.path) ? file : undefined;
    }
    const page = await materializedPage(engine, snapshot.page);
    const query = <T,>(sql: string, params?: unknown[]) => engine.executeRaw<T & Record<string, unknown>>(sql, params) as Promise<T[]>;
    const bodies = await overlayCanonicalBodies(query, page.compiled_truth, page.timeline ?? '', [...snapshot.withdrawals, withdrawal],
      { sourceId, marker: snapshot.globalPurges, withdrawalMarker: snapshot.globalWithdrawals });
    if (bodies.compiled_truth === page.compiled_truth && bodies.timeline === (page.timeline ?? '')) return undefined;
    const file = await prepareFileTarget(engine, target, snapshot, serializePageToMarkdown({ ...page, ...bodies }, snapshot.tags), undefined, { allowMissing: true, remote, multiPageTargets });
    // A removal (a strict page turning private, git-declared.ts) is that transition's own write, never a withdrawal's.
    return file && file.content !== null && existsSync(file.path) ? file : undefined;
  };
  const multiPageTargets = plan.slugs.some(slug => slug !== row.slug);
  const own = await engine.readPageSnapshot(row.slug, { sourceId, includeDeleted: true });
  if ((own?.page.id ?? null) !== row.page_id) throw pageIdentityError(own != null || row.page_id === null, 'The page of the forgotten fact was deleted or recreated.');
  // GST-2492: a fact held on a holding page for an entity with no page is struck at its own row, in the file and the
  // page, so a rebuild from Git does not bring it back; the claim-wide strike would also reach other entities' rows there.
  const onOwnRow = fact.source_markdown_slug === row.slug && fact.row_num !== null && own && !own.page.deleted_at && row.worktree_id;
  // #13047: so is a fact whose own `<br>` an older gbrain wrote into its row, which reads back as a line break and so as another claim.
  const brokenRow = () => /<br/i.test(plan.fact) && factsFenceView({ ...own!.page, slug: row.slug }).body.facts
    .some(f => f.active && f.rowNum === Number(fact.row_num) && f.claim === readLineBreaks(normalizeClaimWhitespace(plan.fact)));
  const held = onOwnRow && ((isHoldingSlug(row.slug) && fact.entity_slug !== null && plan.subject !== '*') || brokenRow())
    ? await prepareFenceRowRetirement(engine, row, _config, row.slug, { rowNum: Number(fact.row_num), note: 'memory withdrawn', validUntil: new Date(withdrawnAt), forgotten: true, multiPageTargets }, signal)
    : null;
  const file = held ? held.file : await strike(row.slug, own);
  const companions: CompanionPage[] = [];
  for (const slug of plan.slugs) {
    if (slug === row.slug) continue;
    signal?.throwIfAborted();
    const snapshot = await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true });
    const companionFile = await strike(slug, snapshot);
    const lockOnly = !struck.has(slug) || (plan.subject !== '*' && plan.subject !== slug);
    companions.push({ slug, pageId: snapshot?.page.id ?? null, observedRevision: snapshot?.revision ?? null,
      ...(lockOnly ? { lockOnly: true } : {}),
      ...(companionFile ? { file: companionFile } : {}), apply: async () => undefined });
  }
  let pages: string[] = [];
  // The source lock keeps a fact saved meanwhile out until the withdrawal commits, so `validate` sees every fact it ends.
  const undo = p.only_copy === true;
  const prepared: PreparedMutation = { sourceExclusive: true, observedRevision: held ? held.observedRevision : own?.revision ?? null, ...(file ? { file } : {}), ...(companions.length ? { companions } : {}),
    validate: async tx => {
      // Under the publication's locks: the fact is still visible, no more trusted than a remote caller, and reaches no other copy.
      const current = await readForgetTarget(tx, id, sourceId, worldOnly, excludePrivate, true, ownPage, remote, row.authority);
      if (!current || (ownerReach && !(await storedOwnerSpeaksForItself(tx, row.authority)
        && await ownerReachesFact(tx, id, sourceId, await storedOwnerReader(tx, row.authority))))) throw missing();
      if (remote && supersessionGuarded('agent_written', current.trust_tier)) throw remoteForgetRaced(id);
      if (ownPage) await refuseMemberForgetReachingOtherCopies(tx, sourceId, id, excludePrivate, ownPage, row.authority);
      else await refuseForgetReachingOtherCopies(tx, sourceId, current, worldOnly, copiesHidden);
      if (remote && await moreTrustedCopyTier(tx, sourceId, id)) throw remoteForgetRaced(id);
      if (!remote) await assertNoSavedRuleReached(tx, id);
      if (undo) await refuseUndoReachingOtherFacts(tx, sourceId, id);
      await refuseForgetReachingDifferentFacts(tx, sourceId, id, p.also, ownPage ? null : { remote: worldOnly, excludePrivate: copiesHidden }, remote);
      await held?.validate?.(tx);
    },
    apply: async (tx, preimage) => {
      if (held) await held.apply(tx, preimage ?? null);
      // Even an expired-only legacy fact acquires a ledger row (forget_fact then finishes failed), so a stale import cannot reactivate it.
      const publication = { withdrawnAt, expectedSlugs: plan.slugs };
      const commitMeta: { subject?: string; visibility?: string; expiredIds?: number[] } = {};
      const commit = await recordFactWithdrawal(tx, id, sourceId, worldOnly, ownPage
        ? { requestId: row.id, semanticReview: false, memberPage: ownPage, publication, commitMeta }
        : { requestId: row.id, semanticReview: p.semantic_review !== false, excludePrivate, publication, commitMeta });
      pages = commit.pages.map(page => page.slug);
      const expiredIds = commitMeta.expiredIds ?? [];
      const expiredAny = expiredIds.length > 0;
      prepared.failure = row.operation === 'forget_fact' && !expiredAny
        ? { code: 'fact_already_expired', message: `Fact id ${id} already expired.` }
        : undefined;
      // #9739 / #8638: only annotate rows expired by this transaction so retries never grow facts.context; keeps stored trust tier.
      if (reason && expiredAny) await withTrustKeep(tx, ['facts'], () => tx.executeRaw(`UPDATE facts SET context=concat_ws(' | ',NULLIF(context,''),$3::text)
        WHERE source_id=$1 AND id=ANY($2::bigint[])`, [sourceId, expiredIds, `forgotten: ${reason}`]));
      // Internal post-commit signal for local-only compiled-summary staleness warnings;
      // receiptFor() strips _affected_withdrawal unconditionally so remote/public receipts never see it.
      // Pages are capped at 32 slugs (~2 KiB max) to stay strictly inside the 16 KiB journal outcome reservation.
      const MAX_AFFECTED_PAGES = 32;
      const affectedWithdrawal = commit.withdrawn && !remote && commitMeta.visibility === 'world'
        ? {
            subject: commitMeta.subject ?? '*',
            visibility: 'world' as const,
            pages: pages.slice(0, MAX_AFFECTED_PAGES),
            ...(pages.length > MAX_AFFECTED_PAGES ? { pages_truncated: true as const } : {}),
          }
        : undefined;
      return row.operation === 'forget'
        ? { id: rawId, expired: expiredAny, reason, protocol_version: 1, ...(affectedWithdrawal ? { _affected_withdrawal: affectedWithdrawal } : {}) }
        : { id, expired: expiredAny, path: 'legacy_db', reason: reason ?? 'forgotten', ...(affectedWithdrawal ? { _affected_withdrawal: affectedWithdrawal } : {}) };
    },
    // The publication removed the withdrawn pages' chunks; rebuild them now, as a CLI process exits without a
    // resident projection worker. A failed rebuild stays queued as durable projection work.
    afterCommit: async committed => {
      for (let start = 0; start < pages.length; start += 100) {
        await rebuildPendingPageProjections(committed, 100, { pages: { sourceId, slugs: pages.slice(start, start + 100) } }).catch(() => undefined);
      }
    } };
  return prepared;
}
