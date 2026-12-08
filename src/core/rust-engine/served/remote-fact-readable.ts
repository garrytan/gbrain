/**
 * The facts among a list of fact ids that a remote caller may read, for the served guards that name fact ids the client chose
 * (served/remote-fact-guard.ts, and the typed-claim read of served/remote-pool-scope.ts). A fact is readable when:
 *  - it is in a source of the call's grant (a call with no grant reads no fact);
 *  - it is not an audit row (facts/audit-sources.ts AUDIT_ROW_SOURCES; every recall arm leaves them out);
 *  - `factReadableUnder` admits it for the caller, under the caller's access record and remote mark, which the served session
 *    set for this call: the world-visibility rule (widened by the caller's own member page or private-facts grant,
 *    factVisibilitySql), the private-provenance policy (excludePrivate), and the brain's trust read policy
 *    (eligibility/policy.ts resolveReadEligibility on the server's own config).
 * `anyVisibility` is the brain owner's own form: the owner's credential reads private facts in a pool (worldOnlyFacts is false for
 * it), so a read keyed by the ids of that pool must admit them too; every other rule still applies. `excludePrivate` is the
 * private-provenance policy: true for the guards that name fact ids the client chose (the strictest), or the brain's page privacy
 * floor for the caller (resolveExcludePrivatePages) when the ids come from the caller's own pool, which that floor sets.
 */
import type { BrainEngine } from '../../engine.ts';
import { AUDIT_ROW_SOURCES } from '../../facts/audit-sources.ts';
import { loadTrustReadConfig, READ_POLICY_KEY, resolveReadEligibility, type ReadEligibility } from '../../eligibility/policy.ts';
import { opError } from '../../ops/contract.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
import type { TrustTier } from '../../trust/tier.ts';

/**
 * The read eligibility the server sets for a remote caller: the brain's own trust policy (resolveReadEligibility), read
 * from its config. In process an unreadable config keeps the defaults (label mode, nothing filtered); a remote caller's
 * read fails closed instead, so the brain's `filter` floor is never dropped by a failed read: the call is refused
 * (`permission_denied`/`trust_policy_unreadable`, retryable) and nothing is read. Only `trust.read_policy` must be readable for
 * that; `floor` is the caller credential's own trust floor (remote-trust-floor.ts credentialFloor), raised over the brain's own.
 * The agent activation setting changes eligibility for a proactive call alone, so an explicit read (the default here)
 * keeps its default when that setting cannot be read, and a `proactive` call is refused as well. A cancelled call stays cancelled.
 */
export async function serverReadEligibility(engine: BrainEngine, opts: { proactive?: boolean; floor?: TrustTier } = {}): Promise<ReadEligibility> {
  let failed = false;
  const watched = { getConfig: async (key: string) => { try { return await engine.getConfig(key); } catch (e) { if (key === READ_POLICY_KEY || opts.proactive) failed = true; throw e; } } };
  const config = await loadTrustReadConfig(watched);
  if (failed) {
    throwIfRequestAborted();
    throw opError('permission_denied', 'The read was refused: the brain\'s trust policy could not be read, so nothing was read.',
      'Retry the call; this is a server fault, not a client bug.', { reason: 'trust_policy_unreadable', retryable: true, detail: 'via=served read=nothing' });
  }
  return resolveReadEligibility({ engine, ...(opts.floor ? { auth: { minTrust: opts.floor } } : {}) }, { config, ...(opts.proactive ? { proactive: true } : {}) });
}

/**
 * The ids among `ids` that name a fact the caller may read in a source of `grant`. With `stopAtMiss` the check ends at the first
 * id that does not, and the set holds fewer ids than were asked. `floor` raises the brain's read floor to the caller credential's.
 * A cancelled call stops before the next fact.
 */
export async function readableFactIds(engine: BrainEngine, grant: readonly string[], ids: readonly number[],
  opts: { anyVisibility: boolean; excludePrivate: boolean; stopAtMiss?: boolean; floor?: TrustTier }): Promise<Set<number>> {
  const readable = new Set<number>();
  const unique = [...new Set(ids)];
  if (grant.length === 0 || unique.length === 0) return readable;
  // One read for every id: the source each id is in (inside the grant only) and its writer, for the audit-row check.
  const rows = await engine.listFactRowsByIds([...grant], unique) as unknown as Array<{ id: number | string; source_id: string; source: string | null }>;
  const byId = new Map(rows.map(r => [Number(r.id), r]));
  const audit = new Set<string>(AUDIT_ROW_SOURCES);
  const found = unique.filter(id => {
    const row = byId.get(id);
    return row !== undefined && !(row.source !== null && audit.has(row.source));
  });
  if (opts.stopAtMiss && found.length !== unique.length) return readable;
  const eligibility = await serverReadEligibility(engine, opts.floor ? { floor: opts.floor } : {});
  for (const id of found) {
    throwIfRequestAborted();
    const spec = { id, sourceId: byId.get(id)!.source_id, anyVisibility: opts.anyVisibility, eligibility, excludePrivate: opts.excludePrivate };
    if (await engine.factReadableUnder(spec)) readable.add(id);
    else if (opts.stopAtMiss) return readable;
  }
  return readable;
}
