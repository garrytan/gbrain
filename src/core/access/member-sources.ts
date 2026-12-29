/**
 * GBRA-284 (GST-359 G1 wave 2): personal sources. `access_member_sources` (v299) binds a source (a person's DM or
 * member source) to the member it belongs to; a source with at least one binding is personal. Sources are not keyed to
 * members otherwise, so without this an attest client granted every person's DM source would let every attested person
 * read every other person's DM source.
 *
 * The read rule (`attestedReadScope`, applied once in MCP dispatch for every attested call) only hides inside the
 * credential's grant: it drops every personal source not bound to the attested member, and under a scope read
 * (`SCOPE_READ_ACCESS`) every personal source, the speaker's own included. It never adds a source, so a narrowed read
 * refuses a hidden source exactly like an out-of-grant one (resolveRequestedScope's permission_denied). GST-3747: a
 * connection bound to a member other than the owner that reads the federated floor (a token with no source list, a
 * stdio server bound to a member) takes the same rule on that floor (`memberFloorScope`); a source list it was granted
 * is kept exactly as named.
 * Everything lives in the database, so a repo-less brain gets it unchanged.
 */
import type { BrainEngine } from '../engine.ts';
import { opError, type AuthInfo, type ExplicitReadBinding } from '../ops/contract.ts';
import { isValidSourceId, NO_SOURCES } from '../source-id.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { existingMember } from './members.ts';

export interface MemberSource { member_id: string; source_id: string; created_at: string | null }

function toBinding(row: Record<string, unknown>): MemberSource {
  return { member_id: String(row.member_id), source_id: String(row.source_id), created_at: row.created_at ? new Date(row.created_at as string).toISOString() : null };
}

async function liveSource(engine: BrainEngine, raw: unknown): Promise<string> {
  if (!isValidSourceId(raw)) {
    throw opError('invalid_params', `"${String(raw ?? '')}" is not a valid source id.`, 'Pass a source id from gbrain sources list.');
  }
  const [row] = await engine.executeRaw<{ ok: number }>('SELECT 1 AS ok FROM sources WHERE id = $1 AND archived IS NOT TRUE', [raw]);
  if (!row) throw opError('unknown_source', `No live source "${raw}" exists on this brain.`, 'Pick an id from gbrain sources list.');
  return raw;
}

/** Binds a source to a member (a narrowing: attested callers for anyone else stop reading it); dryRun previews. */
export async function bindMemberSource(engine: BrainEngine, rawMember: unknown, rawSource: unknown, opts: { dryRun?: boolean } = {}): Promise<{ binding: MemberSource; applied: boolean; changed: boolean; owners: string[] }> {
  const member = await existingMember(engine, rawMember, 'bound to a source');
  if (member.status === 'removed') {
    throw opError('access_member_invalid', `Member "${member.id}" was removed.`, 'Removed ids are never reused; bind the source to a live member.', { reason: 'removed' });
  }
  const source = await liveSource(engine, rawSource);
  // A binding older than the source was made for a removed source with the same id: its member does not own this one.
  const older = 'FROM access_member_sources b USING sources s WHERE s.id = $1 AND b.source_id = s.id AND b.created_at < s.created_at';
  const stale = (await engine.executeRaw<{ member_id: string }>(`SELECT b.member_id ${older.replace(' USING ', ', ')}`, [source])).map(r => r.member_id);
  const owners = (await sourceOwners(engine, source)).filter(o => !stale.includes(o));
  const changed = !owners.includes(member.id) || stale.length > 0;
  if (changed && !opts.dryRun) {
    // Together, so the source is never without a binding and an older one never stays beside the new.
    await engine.transaction(async tx => {
      await tx.executeRaw('INSERT INTO access_member_sources (member_id, source_id) VALUES ($1, $2) ON CONFLICT (member_id, source_id) DO UPDATE SET created_at = now()', [member.id, source]);
      await tx.executeRaw(`DELETE ${older}`, [source]);
    });
  }
  const [row] = await engine.executeRaw<Record<string, unknown>>('SELECT member_id, source_id, created_at FROM access_member_sources WHERE member_id = $1 AND source_id = $2', [member.id, source]);
  return { binding: row ? toBinding(row) : { member_id: member.id, source_id: source, created_at: null }, applied: changed && !opts.dryRun, changed,
    owners: !changed ? owners : opts.dryRun ? [...new Set([...owners, member.id])].sort() : await sourceOwners(engine, source) };
}

/**
 * Unbinds a source from a member. When it was the source's last binding the source stops being personal, so every
 * attested person through a credential that grants it reads it again (a widening): preview unless apply is set.
 */
export async function unbindMemberSource(engine: BrainEngine, rawMember: unknown, rawSource: unknown, opts: { apply?: boolean } = {}): Promise<{ binding: MemberSource; applied: boolean; owners: string[]; still_personal: boolean }> {
  const member = await existingMember(engine, rawMember, 'unbound from a source');
  if (!isValidSourceId(rawSource)) throw opError('invalid_params', `"${String(rawSource ?? '')}" is not a valid source id.`, 'Pass a source id from gbrain access member source list.');
  const [row] = await engine.executeRaw<Record<string, unknown>>('SELECT member_id, source_id, created_at FROM access_member_sources WHERE member_id = $1 AND source_id = $2', [member.id, rawSource]);
  if (!row) {
    throw opError('invalid_params', `Source "${rawSource}" is not bound to member "${member.id}".`, `List the bindings with gbrain access member source list ${member.id}.`, { reason: 'unknown_binding' });
  }
  if (opts.apply) await engine.executeRaw('DELETE FROM access_member_sources WHERE member_id = $1 AND source_id = $2', [member.id, rawSource]);
  const owners = (await sourceOwners(engine, rawSource)).filter(o => o !== member.id);
  return { binding: toBinding(row), applied: opts.apply === true, owners, still_personal: owners.length > 0 };
}

export async function listMemberSources(engine: BrainEngine, opts: { member?: string } = {}): Promise<MemberSource[]> {
  const member = opts.member === undefined ? undefined : (await existingMember(engine, opts.member, 'listed')).id;
  const rows = await engine.executeRaw<Record<string, unknown>>(
    `SELECT member_id, source_id, created_at FROM access_member_sources${member ? ' WHERE member_id = $1' : ''} ORDER BY member_id, source_id`, member ? [member] : []);
  return rows.map(toBinding);
}

async function sourceOwners(engine: BrainEngine, source: string): Promise<string[]> {
  const rows = await engine.executeRaw<{ member_id: string }>('SELECT member_id FROM access_member_sources WHERE source_id = $1 ORDER BY member_id', [source]);
  return rows.map(r => r.member_id);
}

/** The member bindings of the personal sources among `sources`. A schema before v299 has no personal source. */
async function personalBindings(engine: Pick<BrainEngine, 'executeRaw'>, sources: readonly string[]): Promise<{ source_id: string; member_id: string }[]> {
  const ids = [...new Set(sources)];
  if (!ids.length) return [];
  try {
    return await engine.executeRaw<{ source_id: string; member_id: string }>('SELECT source_id, member_id FROM access_member_sources WHERE source_id = ANY($1::text[])', [ids]);
  } catch (e) {
    rethrowCapabilityRefusal(e);
    if (!isMissingSchemaObject(e, 'table', 'access_member_sources')) throw e;
    return [];
  }
}

/**
 * The personal sources among `sources` an attested call for `member` must not read: every personal source not bound to
 * that member, or every personal source under a scope read.
 */
export async function hiddenPersonalSources(engine: Pick<BrainEngine, 'executeRaw'>, sources: readonly string[], member: string, scopeRead: boolean): Promise<Set<string>> {
  const rows = await personalBindings(engine, sources);
  const own = new Set(scopeRead ? [] : rows.filter(r => r.member_id === member).map(r => r.source_id));
  return new Set(rows.map(r => r.source_id).filter(s => !own.has(s)));
}

/** The personal sources among `sources` that are not bound to every one of `principals` (a group or a guest is bound to none). */
export async function personalSourcesHiddenFromAny(engine: Pick<BrainEngine, 'executeRaw'>, sources: readonly string[], principals: readonly string[]): Promise<Set<string>> {
  const rows = await personalBindings(engine, sources);
  return new Set(rows.map(r => r.source_id).filter(s => !principals.every(p => rows.some(r => r.source_id === s && p === `member:${r.member_id}`))));
}

/**
 * GST-3747: the read scope of a connection bound to `member()` (null: bound to nobody) with no source list: its floor
 * (`localFederatedSourceIds`, or its scalar source when nothing federates) and a pinned stdio server's named-read set
 * (`explicitReadBinding`), minus every personal source bound to someone else, the rule attestedReadScope applies inside a grant. The owner (config access.owner_member) and an
 * unbound connection keep the floor, and a source list (`auth.allowedSources`) or a stdio server's pin is kept exactly as named. A call that names
 * an `audience` (on_behalf_of) also drops every personal source not bound to each person it names, whoever the connection is
 * bound to, except the owner's own connection speaking for the owner alone. A hidden scalar
 * source moves to the first kept source, or to NO_SOURCES, which refuses. Unchanged (the same object) when nothing is
 * hidden; for a key, the member is looked up only when the floor holds a personal source.
 */
export async function memberFloorScope<T extends ReadScopeOpts>(engine: Pick<BrainEngine, 'executeRaw' | 'getConfig'> & Partial<Pick<BrainEngine, 'kind'>>, opts: T, member: () => Promise<string | null>, audience: readonly string[] | null = null): Promise<T> {
  const ids = floorIds(opts);
  if (!ids.length) return opts;
  // A server without a key that speaks for nobody and names nobody keeps its floor, whatever that holds.
  if (!opts.auth && !audience?.length && !await member()) return opts;
  if (!(await hiddenPersonalSources(engine, ids, '', true)).size) return opts;
  const id = await member();
  const owner = !!id && id === await (await import('./owner.ts')).ownerMemberId(engine);
  const hidden = !id || owner ? new Set<string>() : await hiddenPersonalSources(engine, ids, id, false);
  const ownerAlone = owner && audience?.length === 1 && audience[0] === `member:${id}`;
  if (audience?.length && !ownerAlone) for (const s of await personalSourcesHiddenFromAny(engine, ids, audience)) hidden.add(s);
  return floorWithout(opts, hidden);
}

/** Whether the scalar source is one nobody named: a key with no source list, or a stdio server without a pin (GBRAIN_SOURCE, .gbrain-source). */
function scalarIsFloor(opts: ReadScopeOpts): boolean {
  return !!opts.localFederatedSourceIds?.length || (opts.auth ? opts.auth.hasSourceGrant === false : !opts.explicitReadBinding);
}

/** The sources a caller with no source list reads: its scalar when it reads the floor, the floor, and a pinned stdio server's named-read set. */
function floorIds(opts: ReadScopeOpts): string[] {
  if (opts.auth?.allowedSources?.length) return [];
  const federated = opts.localFederatedSourceIds ?? [];
  const scalar = scalarIsFloor(opts) ? [opts.sourceId ?? 'default'] : [];
  return [...scalar, ...federated, ...(opts.explicitReadBinding?.sourceIds ?? [])];
}

/** memberFloorScope's narrowing once the hidden personal sources are known; the same object when none applies. */
export function floorWithout<T extends ReadScopeOpts>(opts: T, hidden: ReadonlySet<string>): T {
  if (!hidden.size || !floorIds(opts).some(s => hidden.has(s))) return opts;
  const federated = opts.localFederatedSourceIds;
  const binding = opts.explicitReadBinding;
  const floor = scalarIsFloor(opts);
  const kept = (federated ?? []).filter(s => !hidden.has(s));
  const moved = kept[0] ?? NO_SOURCES;
  return {
    ...opts,
    ...(federated ? { localFederatedSourceIds: kept } : {}),
    ...(floor && hidden.has(opts.sourceId ?? 'default') ? { sourceId: moved } : {}),
    ...(floor && opts.auth?.sourceId && hidden.has(opts.auth.sourceId) ? { auth: { ...opts.auth, sourceId: moved } } : {}),
    ...(binding ? { explicitReadBinding: { ...binding, sourceIds: binding.sourceIds.filter(s => !hidden.has(s)) } } : {}),
  };
}

/** The member a caller identity names (its `member:<id>` principal), or null when it names none. */
export function boundMemberId(identity: readonly string[]): string | null {
  const principal = identity.find(p => p.startsWith('member:'));
  return principal ? principal.slice('member:'.length) : null;
}

export interface ReadScopeOpts { auth?: AuthInfo; sourceId?: string; localFederatedSourceIds?: string[]; explicitReadBinding?: ExplicitReadBinding }

/**
 * The read scope of one attested call: the credential's granted read sources (its federated grant, else the
 * transport's federated set for an unqualified read, else its scalar source) minus the hidden personal sources, as an
 * explicit grant so every resolver (sourceScopeOpts, resolveRequestedScope, federatedSearchScope) reads the same set.
 * A hidden scalar source (the call's sourceId, which writes and scalar reads use directly) moves to the first kept
 * source, or to NO_SOURCES, which refuses. Unchanged (the same object) when nothing is hidden. A grant left empty reads
 * nothing (NO_SOURCES never names a source).
 */
export async function attestedReadScope<T extends ReadScopeOpts>(engine: Pick<BrainEngine, 'executeRaw'>, opts: T, member: string, scopeRead: boolean): Promise<T> {
  const auth = opts.auth;
  if (!auth || auth.sourceId === NO_SOURCES) return opts;
  const federated = opts.localFederatedSourceIds;
  const scalar = opts.sourceId ?? 'default';
  const grant = auth.allowedSources?.length ? auth.allowedSources : federated && federated.length > 1 ? federated : [scalar];
  const scalars = [scalar, ...(auth.sourceId ? [auth.sourceId] : [])];
  const hidden = await hiddenPersonalSources(engine, [...grant, ...scalars, ...(federated ?? []), ...(opts.explicitReadBinding?.sourceIds ?? [])], member, scopeRead);
  if (!hidden.size) return opts;
  const keep = (ids: string[]) => ids.filter(s => !hidden.has(s));
  const allowed = keep(grant);
  const moved = allowed[0] ?? NO_SOURCES;
  return {
    ...opts,
    ...(hidden.has(scalar) ? { sourceId: moved } : {}),
    auth: { ...auth, allowedSources: allowed.length ? allowed : [NO_SOURCES], ...(auth.sourceId && hidden.has(auth.sourceId) ? { sourceId: moved } : {}) },
    ...(federated ? { localFederatedSourceIds: keep(federated) } : {}),
    ...(opts.explicitReadBinding ? { explicitReadBinding: { ...opts.explicitReadBinding, sourceIds: keep(opts.explicitReadBinding.sourceIds) } } : {}),
  };
}

/** The sources a caller with a credential, or one that speaks for somebody without one (`bound`, a stdio server's), reads: its list, or its scalar source, the floor and a pinned server's named reads when it has none. Empty for any other caller. */
export function readSourcesOf(opts: ReadScopeOpts, bound = false): { readSources?: string[] } {
  if (!opts.auth && !bound) return {};
  return { readSources: opts.auth?.allowedSources?.length ? [...opts.auth.allowedSources]
    : [opts.sourceId ?? 'default', ...(opts.localFederatedSourceIds ?? []), ...(opts.explicitReadBinding?.sourceIds ?? [])] };
}
