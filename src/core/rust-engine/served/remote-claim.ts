/**
 * The check a brain server makes before it runs a remote whole operation (remote-whole-ops.ts) whose claimed grant names
 * a principal other than the owner's floor: a member's OAuth client or legacy token, which an owner-floor client (an
 * HTTP MCP server of the owner, say) sends for the caller it serves (docs/designs/rust-engine/multi-user-server.md,
 * "Follow-up (A1)").
 *
 * A claim with no principal is the owner's floor itself and is not checked here (the owner may already set any client's
 * surface and write as itself). A claim that names a principal is checked against the store before anything runs:
 *  - the credential is live (an OAuth client not deleted, a legacy token not revoked), and an OAuth client's grant names
 *    its own client id;
 *  - each claimed scope is one the stored grant holds, and a legacy token's stored operation list names the operation;
 *  - a claimed member binding is the one the store binds the credential to;
 *  - the frame's access record is no wider than the record the server builds from the store for that principal (its
 *    claimed audience resolved and refused as the dispatch resolves it; an attested actor through storedActorIdentity).
 * A frame with no access record runs under the narrowest view (served/session-calls.ts), so it needs no check.
 * The write path re-reads the stored grant again (persistence/authority.ts authorizeWrite and authorizePageVisibility),
 * so a claim that passes here still writes only inside its grant.
 * The same check bounds a member key's connection, whose claim the session replaces with the stored grant, alongside
 * the record the session proved for it (owner-ipc/frame-access.ts).
 */
import type { BrainEngine } from '../../engine.ts';
import { opError, type AuthInfo, type Operation } from '../../ops/contract.ts';
import { hasScope } from '../../scope.ts';
import { grantFromTokenRow, grantFromClient, grantFromRow, privatePagesSources, privateFactsSources, stringArray } from '../../grants/model.ts';
import { boundMemberNotLive, folderAccessFor, memberIdentityFor, remoteCallerAccess } from '../../access/caller.ts';
import { identityFor, ACCESS_ID_RE } from '../../access/principals.ts';
import { labelledOnlyFor } from '../../access/labelled-only.ts';
import { storedActorIdentity } from '../../access/actor.ts';
import { parseStoredActor } from '../../access/actor-model.ts';
import { normalizePrincipals, type AudiencePrincipal } from '../../access/audience.ts';
import { callerAccessRecord, type CallerAccess } from '../../search/private-visibility.ts';
import type { Principal } from '../../persistence/model.ts';

type ClaimReason = 'credential_revoked' | 'operation_not_granted' | 'client_mismatch' | 'scope_widened' | 'member_mismatch' | 'access_mismatch';

const MESSAGES: Record<ClaimReason, string> = {
  credential_revoked: 'The credential this call claims is revoked or unknown, so nothing ran.',
  client_mismatch: 'The call claimed an OAuth client other than the one its credential is, so nothing ran.',
  operation_not_granted: 'The call is an operation its credential\'s stored grant does not list, so nothing ran.',
  scope_widened: 'The call claimed a scope its credential\'s stored grant does not hold, so nothing ran.',
  member_mismatch: 'The call claimed a member other than the one its credential is bound to, so nothing ran.',
  access_mismatch: 'The call claimed a caller access record wider than the one its credential has, so nothing ran.',
};

function refused(reason: ClaimReason, name: string): Error {
  return opError('permission_denied', MESSAGES[reason],
    'Send the call with the grant and access record the credential\'s own verification built. This is a client bug if it repeats.',
    { reason, retryable: false, detail: `member=${name} via=served reason=${reason} ran=false written=nothing`,
      why: 'A served brain runs a call for a member\'s credential only inside what the store grants that credential.' });
}

/** The principal a claim names, or null for the owner's floor; a principal of another kind is refused. */
function claimedPrincipal(auth: AuthInfo, name: string): Principal | null {
  const p = auth.principal as { kind?: unknown; id?: unknown } | undefined;
  if (p === undefined || p === null) return null;
  if ((p.kind !== 'oauth_client' && p.kind !== 'legacy_token') || typeof p.id !== 'string' || !p.id) throw refused('client_mismatch', name);
  return { kind: p.kind, id: p.id } as Principal;
}

/** The scopes the principal's stored grant holds; throws when the credential is not live. */
async function storedScopes(engine: BrainEngine, principal: Principal, auth: AuthInfo, name: string): Promise<{ scopes: string[]; operations: readonly string[] | null }> {
  if (principal.kind === 'oauth_client') {
    const row = await engine.readOAuthClientWriteGrant(principal.id);
    if (!row || row.deleted_at != null) throw refused('credential_revoked', name);
    if (auth.clientId !== principal.id) throw refused('client_mismatch', name);
    // The client's stored operation allowlist governs a served whole operation exactly as the legacy token's
    // does below (and as the reference engines read it, grants/model.ts): the stored column is the list, so a
    // frame that omits its own cannot run past an operation the store does not grant. A column that is NULL
    // leaves the list unset (unrestricted, as the write path reads it); anything else that is not a string array
    // grants nothing (fail closed, as src/core/ops/persistence.ts reads the same column).
    return { scopes: typeof row.scope === 'string' ? row.scope.split(/\s+/).filter(Boolean) : [], operations: row.allowed_operations == null ? null : (stringArray(row.allowed_operations) ?? []) };
  }
  const row = await engine.readAccessTokenWriteGrant(principal.id);
  if (!row || row.revoked_at != null) throw refused('credential_revoked', name);
  const grant = grantFromTokenRow(row);
  return { scopes: [...grant.scopes], operations: grant.allowedOperations };
}

const sorted = (xs: readonly string[] | undefined) => JSON.stringify([...(xs ?? [])].sort());
const within = (xs: readonly string[] | undefined, of: readonly string[] | undefined) => (xs ?? []).every(x => (of ?? []).includes(x));
const canonical = (value: unknown) => JSON.stringify(value, (_k, v: unknown) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : v));

/** The record the store gives `principal` for this call: its own, its claimed audience's, or its attested actor's. The
 * binding `member` is the one `verifyRemoteClaim` verified against the store, so the record it builds never widens with
 * a rebind that lands between the verification and this read: `remoteCallerAccess` resolves the caller's identity from
 * it, not from a fresh binding read. The store's `may_act_for` is read here too, so an audience resolves exactly as it
 * did before the member was pinned (a caller-supplied list never widens it). */
async function storedRecord(engine: BrainEngine, principal: Principal, claimed: CallerAccess, op: Operation, transport: string, name: string,
  member: { id: string; groups: readonly string[] } | null): Promise<Partial<CallerAccess>> {
  let mayActFor: string[] | string | null = null;
  try {
    mayActFor = await engine.readMayActFor(principal.kind === 'oauth_client' ? 'oauth_client' : 'legacy_token', principal.id);
  } catch { /* unreadable: permits nothing, as mayActForOf reads it */ }
  const auth = { token: '', clientId: principal.id, scopes: [], principal, member, mayActFor } as unknown as AuthInfo;
  if (claimed.actor) {
    const actor = parseStoredActor(claimed.actor);
    if (!actor) throw refused('access_mismatch', name);
    const identity = await storedActorIdentity(engine, principal, actor, name);
    // An attested record's audience is the actor's own member (access/actor.ts attestedCallerAccess), so a claimed
    // audience is copied only when it names exactly that member and nothing else: a malformed entry, or one naming
    // any other principal, is a record the store did not build for this actor.
    const audience = normalizePrincipals(claimed.audience ?? [], 'served attested actor frame');
    if ('invalid' in audience || (audience.length !== 0 && (audience.length !== 1 || audience[0] !== `member:${actor.member}`))) {
      throw refused('access_mismatch', name);
    }
    const base = await remoteCallerAccess(engine, auth, undefined, transport, null, undefined, false);
    return { ...base, identity, audience: claimed.audience?.length ? audience : claimed.audience, audienceIdentities: [], actor: claimed.actor, owner: false, lineage: false,
      hidePrivate: true, privateReadableSources: [], ownerReadsRestricted: false, audienceKindMembers: [],
      ...(base.restricted ? await folderAccessFor(engine, identity) : {}),
      labelledOnly: !!base.restricted && await labelledOnlyFor(engine, [identity]) };
  }
  const audience = claimed.audience?.length ? claimed.audience as readonly AudiencePrincipal[] : null;
  const readOnly = op.mutating === false;
  const eligible = readOnly && name !== 'context_pack' && name !== 'delta';
  // The grant row is re-read here, after the liveness read above: a credential removed in between
  // fails closed with its typed refusal instead of a null dereference.
  const grantRow = principal.kind === 'legacy_token' ? await engine.readAccessTokenWriteGrant(principal.id) : null;
  if (principal.kind === 'legacy_token' && (!grantRow || grantRow.revoked_at != null)) throw refused('credential_revoked', name);
  const clientRow = principal.kind === 'oauth_client' ? await engine.readOauthClient(principal.id) : null;
  if (principal.kind === 'oauth_client' && (!clientRow || clientRow.deleted_at != null)) throw refused('credential_revoked', name);
  const grant = !eligible ? null
    : grantRow ? grantFromTokenRow(grantRow)
    : clientRow ? grantFromClient(grantFromRow(clientRow as never)) : null;
  const own = await remoteCallerAccess(engine, auth, grant ? privatePagesSources(grant) : undefined, transport, audience, undefined, readOnly);
  return { ...own, privateFactSources: grant && !audience ? privateFactsSources(grant) : [] };
}

/** True when record `c` reads no more than record `r`: every widening field of `c` is inside `r`'s. */
function narrows(c: CallerAccess, r: Partial<CallerAccess>): boolean {
  return within(c.identity, r.identity)
    && canonical(c.audience ?? null) === canonical(r.audience ?? null)
    && canonical(c.audienceIdentities ?? []) === canonical(r.audienceIdentities ?? [])
    && canonical(c.actor ?? null) === canonical(r.actor ?? null)
    && (!c.ownerReads || !!r.ownerReads)
    && (!c.owner || !!r.owner) && (!c.lineage || !!r.lineage)
    && (!!c.hidePrivate || !r.hidePrivate)
    && within(c.privateReadableSources, r.privateReadableSources) && within(c.privateFactSources, r.privateFactSources)
    && within(c.satisfiedRuleIds, r.satisfiedRuleIds) && within(c.audienceKindMembers, r.audienceKindMembers)
    && (r.folderCoverage ?? []).every(f => (c.folderCoverage ?? []).some(g => canonical(g) === canonical(f)))
    && (!r.labelledOnly || c.labelledOnly === true) && (!r.restricted || c.restricted === true)
    && (!c.ownerReadsRestricted || !!r.ownerReadsRestricted) && (!r.applyRemoteReadPolicy || c.applyRemoteReadPolicy === true)
    && (c.remotePolicy == null || (c.remotePolicy.ownerMember ?? null) === (r.remotePolicy?.ownerMember ?? null))
    && (!c.remotePolicy?.privacyRelaxed || !!r.remotePolicy?.privacyRelaxed)
    && (!c.remotePolicy?.membersReadLineage || !!r.remotePolicy?.membersReadLineage)
    && (!c.remotePolicy?.ownerReadsRestricted || !!r.remotePolicy?.ownerReadsRestricted);
}

/**
 * Checks the claimed grant `auth` of remote whole operation `name` (and the frame's access record, the caller access
 * of this call) against the store, when the grant names a principal. Throws `permission_denied` before anything runs.
 */
export async function verifyRemoteClaim(engine: BrainEngine, name: string, op: Operation, auth: AuthInfo, transport: unknown): Promise<{ auth: AuthInfo; access: Partial<CallerAccess>; claimed: unknown; bound: unknown } | void> {
  const principal = claimedPrincipal(auth, name);
  if (!principal) return;
  const stored = await storedScopes(engine, principal, auth, name);
  if (!(auth.scopes ?? []).every(s => hasScope(stored.scopes, s))) throw refused('scope_widened', name);
  // A claim that leaves out the stored operation list does not widen it: the store's list decides.
  if (stored.operations !== null && !stored.operations.includes(name)) throw refused('operation_not_granted', name);
  if (await boundMemberNotLive(engine, principal.kind === 'oauth_client' ? 'client' : 'token', principal.id)) throw refused('member_mismatch', name);
  if (auth.member !== null && (auth.member === undefined || typeof auth.member !== 'object' || Array.isArray(auth.member)
    || typeof auth.member.id !== 'string' || !ACCESS_ID_RE.test(auth.member.id) || !Array.isArray(auth.member.groups)
    || !auth.member.groups.every(g => typeof g === 'string' && ACCESS_ID_RE.test(g)))) throw refused('member_mismatch', name);
  const bound = await memberIdentityFor(engine, { principal });
  const claimed = callerAccessRecord();
  const claim: readonly string[] | null | undefined = auth.member && typeof auth.member === 'object'
    ? identityFor(auth.member.id, auth.member.groups) : auth.member === null ? null : undefined;
  const frameTransport = typeof transport === 'string' ? transport : 'http';
  // The binding the caller just proved (its member and groups, or none): the store record below is built from it,
  // never from a fresh binding read, so a rebind between the proof and the record cannot widen the record.
  const verifiedMember = auth.member === null ? null : { id: (auth.member as { id: string }).id, groups: [...(auth.member as { groups: string[] }).groups] };
  const storedAccess = async () => storedRecord(engine, principal, claimed ?? { audience: null, actor: null } as CallerAccess, op,
    frameTransport, name, verifiedMember);
  if (claim !== undefined) {
    // (b) A rebind or a null-member claim never promotes and never keeps the raw caller snapshot: member_mismatch.
    const claimMember = claim === null ? null : claim?.find(identity => identity.startsWith('member:'))?.slice('member:'.length) ?? null;
    const boundMember = bound.find(identity => identity.startsWith('member:'))?.slice('member:'.length) ?? null;
    if (claimMember !== boundMember || sorted(claim ?? undefined) !== sorted(bound)) throw refused('member_mismatch', name);
  }
  // (c) A frame without a caller access record still runs under the stored record's narrowing flags (labelledOnly,
  // folderCoverage, hidePrivate); the member claim above was answered from the live binding, so nothing promotes a
  // frame to a binding the caller did not prove. A member-key session always carries its record (frame-access.ts,
  // session.ts), so a record-less frame is never a member-key session.
  const own = { ...(await storedAccess()) };
  // Direct-owner reads belong to a direct call with no audience: an audience frame (even one of only the
  // owner) never carries them, whatever its owner flag says, and a stdio frame yields them exactly as the
  // dispatcher's own derivation does (mcp/dispatch.ts), whatever its owner flag says. The store record itself
  // never sets the flag, so it is derived here once and used on both sides of the comparison below.
  own.ownerReads = claimed?.audience?.length || frameTransport === 'stdio' ? false : !!own.owner;
  // (d) The binding above was read once, before the store record was built, and the record was built from the
  // binding the caller proved, so a rebind in between never widens it: the checks below answer member_mismatch
  // instead. The member the credential is bound to is checked live again; a plain frame's record (no audience,
  // no actor) must still name the binding the caller proved — its identity is the verified binding's, so a record
  // that names another member is a promotion; and the binding must not have moved since it was read, so a single
  // rebind to another member fails here. A double rebind back passes these checks and still answers the record the
  // verified binding builds, never the promotion.
  if (await boundMemberNotLive(engine, principal.kind === 'oauth_client' ? 'client' : 'token', principal.id)) throw refused('member_mismatch', name);
  if (!claimed?.actor && !claimed?.audience?.length && sorted(own.identity) !== sorted(bound)) throw refused('member_mismatch', name);
  if (sorted(await memberIdentityFor(engine, { principal })) !== sorted(bound)) throw refused('member_mismatch', name);
  if (claimed !== null && !narrows(claimed, own)) throw refused('access_mismatch', name);
  // The store's remote policy always governs the session (its serves axes, its privacy relaxation): the claimed record
  // keeps its own narrower visibility but never carries a policy the store did not build, so a record whose remotePolicy
  // is absent or null cannot switch off the session's mandatory private-page forcing downstream.
  return { auth, access: claimed ? { ...claimed, remotePolicy: own.remotePolicy } : own, claimed: null, bound: null };
}
