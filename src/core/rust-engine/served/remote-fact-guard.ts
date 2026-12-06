/**
 * The fact-id pre-check for a remote caller's engine member call over the served wire (multi-user trunk follow-up B;
 * coordinator ruling EMBER-mu-order:0715-PST). memory_recall (ops/qm-memory.ts) dates the facts it read with
 * `readFactWrittenDates` and flags the caller's own member-page facts with `readOwnMemberFactIds`. Both take fact ids the
 * client chose, and the date statement filters by neither source nor privacy, so in process its safety comes from the
 * caller's own fact reads. Over the served wire the brain server checks every id first.
 *
 * An id passes only when it names a fact a remote caller may already read with the fact reads it has (the `recall`
 * operation, ops/facts.ts, reads the same rows remotely, expired ones with include_expired):
 *  - the fact is in a source of the call's member claim grant (remote-arg-scope.ts grantedSources; a call with no claim
 *    reads no fact);
 *  - it is not an audit row (facts/audit-sources.ts AUDIT_ROW_SOURCES; every recall arm leaves them out);
 *  - `factReadableUnder` admits it for the caller, under the caller's access record and remote mark, which the served
 *    session set for this call: the world-visibility rule (widened only by the caller's own member page or
 *    private-facts grant, factVisibilitySql), the private-provenance policy (excludePrivate), and the brain's trust read
 *    policy (eligibility/policy.ts resolveReadEligibility on the server's own config: `trust.read_policy=filter` sets
 *    the floor, which also hides quarantined and re-deriving rows), raised to the caller credential's own floor, which the
 *    call's member claim carries (member-claim.ts `minTrust`; follow-up D, EMBER-mu2-startD:1150-PST).
 * One id that names no such fact, or no fact at all, refuses the whole call with `permission_denied`/`read_out_of_scope`,
 * and nothing is read; the check stops at the first such id. More than MAX_FACT_IDS ids refuse before any read
 * (`invalid_params`/`too_many_ids`). An empty id list runs the member (its own empty answer).
 *
 * The check is no wider than the caller's own fact reads: it never uses the owner's any-visibility form, so an id outside
 * the world rule refuses even for the owner. A local caller's call runs unchanged.
 */
import { opError } from '../../ops/contract.ts';
import type { BrainEngine } from '../../engine.ts';
import { AUDIT_ROW_SOURCES } from '../../facts/audit-sources.ts';
import { resolveReadEligibility } from '../../eligibility/policy.ts';
import { grantedSources } from './remote-arg-scope.ts';
import { credentialFloor } from './remote-trust-floor.ts';

type Member = (...args: unknown[]) => Promise<unknown>;

interface FactIdGuard { ids: (args: readonly unknown[]) => unknown; what: string }

/** The most ids one guarded call may name: memory_recall sends at most two arms of MEMORY_RECALL_ARM_LIMIT (50) each. */
export const MAX_FACT_IDS = 1000;

/** The closed guard table: members a remote caller reaches whose answer is keyed by fact ids the client chose. */
const FACT_ID_GUARDS: Readonly<Record<string, FactIdGuard>> = {
  readFactWrittenDates: { ids: args => args[0], what: 'The fact dates read' },
  readOwnMemberFactIds: { ids: args => args[1], what: 'The own-page fact read' },
  // Ask B: the recall fence's quoted page matches (its rows are then cut to readable pages, remote-output-guard.ts).
  listFactQuotedPageMatches: { ids: args => (args[0] && typeof args[0] === 'object' ? (args[0] as { ids?: unknown }).ids : undefined), what: 'The quoted page matches read' },
};

/** The members FACT_ID_GUARDS checks, for the test that pins the trust floor classes (remote-trust-floor.ts). */
export const FACT_ID_GUARD_MEMBERS: readonly string[] = Object.freeze(Object.keys(FACT_ID_GUARDS));

/** The fact-id guarded call target for `member`, or undefined for a member off the table. */
export function remoteFactIdGuard(engine: object, member: string, plain: Member, isRemote: () => boolean): Member | undefined {
  const guard = Object.hasOwn(FACT_ID_GUARDS, member) ? FACT_ID_GUARDS[member]! : undefined;
  if (!guard) return undefined;
  return async (...args) => {
    if (!isRemote()) return plain(...args);
    const raw = guard.ids(args);
    if (!Array.isArray(raw)) throw refused(member, guard, 1, 'the ids are not a list');
    if (raw.length > MAX_FACT_IDS) {
      throw opError('invalid_params', `${guard.what} was refused: it names ${raw.length} fact ids, more than ${MAX_FACT_IDS}, so nothing was read.`,
        `Send at most ${MAX_FACT_IDS} fact ids per call.`, { reason: 'too_many_ids', retryable: false, detail: `member=${member} via=served ids=${raw.length} read=nothing` });
    }
    if (!raw.every(id => typeof id === 'number' && Number.isSafeInteger(id))) throw refused(member, guard, raw.length, 'an id is not a fact id');
    const ids = raw as number[];
    if (ids.length === 0) return plain(...args);
    if (!await allReadable(engine as BrainEngine, ids)) throw refused(member, guard, ids.length, 'an id names no fact the caller may read');
    return plain(...args);
  };
}

/** Whether every id names a fact the caller may read in a source of its grant; false at the first one that does not. */
async function allReadable(engine: BrainEngine, ids: readonly number[]): Promise<boolean> {
  const grant = [...(grantedSources() ?? [])];
  if (grant.length === 0) return false;
  const unique = [...new Set(ids)];
  // One read for every id: the source each id is in (inside the grant only) and its writer, for the audit-row check.
  const rows = await engine.listFactRowsByIds(grant, unique) as unknown as Array<{ id: number | string; source_id: string; source: string | null }>;
  const byId = new Map(rows.map(r => [Number(r.id), r]));
  const audit = new Set<string>(AUDIT_ROW_SOURCES);
  for (const id of unique) {
    const row = byId.get(id);
    if (!row || (row.source !== null && audit.has(row.source))) return false;
  }
  const floor = credentialFloor();
  const eligibility = await resolveReadEligibility({ engine, ...(floor ? { auth: { minTrust: floor } } : {}) });
  for (const id of unique) {
    const spec = { id, sourceId: byId.get(id)!.source_id, anyVisibility: false, eligibility, excludePrivate: true };
    if (!await engine.factReadableUnder(spec)) return false;
  }
  return true;
}

function refused(member: string, guard: FactIdGuard, count: number, why: string): Error {
  return opError('permission_denied', `${guard.what} was refused: ${why}, so nothing was read.`,
    'A remote caller reads only facts it may read; this is a client bug if it repeats.',
    { reason: 'read_out_of_scope', retryable: false, detail: `member=${member} via=served ids=${count} read=nothing` });
}
