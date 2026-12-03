/**
 * The fact-id pre-check for a remote caller's engine member call over the served wire (multi-user trunk follow-up B;
 * coordinator ruling EMBER-mu-sync-go:0507-PST). memory_recall (ops/qm-memory.ts) dates the facts it read with
 * `readFactWrittenDates` and flags the caller's own member-page facts with `readOwnMemberFactIds`. Both take fact ids the
 * client chose, and the date statement filters by neither source nor privacy, so in process its safety comes from the
 * caller's own fact reads. Over the served wire the brain server checks every id first.
 *
 * An id passes only when it names a fact the caller may read: a fact in a source of the call's member claim grant
 * (remote-arg-scope.ts grantedSources; a call with no claim reads no fact) that `factReadableUnder` admits for the caller,
 * under the caller's access record and remote mark, which the served session set for this call: the world-visibility
 * rule (widened only by the caller's own member page or private-facts grant, factVisibilitySql) and the private-provenance
 * policy (excludePrivate). One id that names no such fact, or no fact at all, refuses the whole call with
 * `permission_denied`/`read_out_of_scope`, and nothing is read. An empty id list runs the member (its own empty answer).
 *
 * The check is no wider than the in-process read: it never uses the owner's any-visibility form, so an id outside the
 * world rule refuses even for the owner. A local caller's call runs unchanged.
 */
import { opError } from '../../ops/contract.ts';
import type { BrainEngine } from '../../engine.ts';
import { grantedSources } from './remote-arg-scope.ts';

type Member = (...args: unknown[]) => Promise<unknown>;

interface FactIdGuard { ids: (args: readonly unknown[]) => unknown; what: string }

/** The closed guard table: members a remote caller reaches whose answer is keyed by fact ids the client chose. */
const FACT_ID_GUARDS: Readonly<Record<string, FactIdGuard>> = {
  readFactWrittenDates: { ids: args => args[0], what: 'The fact dates read' },
  readOwnMemberFactIds: { ids: args => args[1], what: 'The own-page fact read' },
};

/** The fact-id guarded call target for `member`, or undefined for a member off the table. */
export function remoteFactIdGuard(engine: object, member: string, plain: Member, isRemote: () => boolean): Member | undefined {
  const guard = Object.hasOwn(FACT_ID_GUARDS, member) ? FACT_ID_GUARDS[member]! : undefined;
  if (!guard) return undefined;
  return async (...args) => {
    if (!isRemote()) return plain(...args);
    const raw = guard.ids(args);
    if (!Array.isArray(raw) || !raw.every(id => typeof id === 'number' && Number.isSafeInteger(id))) throw refused(member, guard, Array.isArray(raw) ? raw.length : 1, 'an id is not a fact id');
    const ids = raw as number[];
    if (ids.length === 0) return plain(...args);
    const outside = (await unreadableFactIds(engine as BrainEngine, ids)).length;
    if (outside > 0) throw refused(member, guard, ids.length, `${outside} of the ids name no fact the caller may read`);
    return plain(...args);
  };
}

/** The ids among `ids` that name no fact the caller may read in a source of its grant. */
async function unreadableFactIds(engine: BrainEngine, ids: readonly number[]): Promise<number[]> {
  const grant = [...(grantedSources() ?? [])];
  const out: number[] = [];
  for (const id of new Set(ids)) {
    let readable = false;
    for (const sourceId of grant) {
      if (await engine.factReadableUnder({ id, sourceId, anyVisibility: false, eligibility: undefined, excludePrivate: true })) { readable = true; break; }
    }
    if (!readable) out.push(id);
  }
  return out;
}

function refused(member: string, guard: FactIdGuard, count: number, why: string): Error {
  return opError('permission_denied', `${guard.what} was refused: ${why}, so nothing was read.`,
    'A remote caller reads only facts it may read; this is a client bug if it repeats.',
    { reason: 'read_out_of_scope', retryable: false, detail: `member=${member} via=served ids=${count} read=nothing` });
}
