/**
 * The argument scopes of the reads of the fact pool (lane L3, slice g4, group E of the A1 pin file): `countUncomparableFacts`,
 * `listNearestFacts`, `listCallOffCueFacts`, `listPoolEntityPairs`, `listPoolUnbackedKeys` and `listTypedClaimFactsAtPages`, and the
 * four pool readers a review found unguarded and no row listed (`listPooledFactRows`, `listSlotRows`, `listFactsForRelevance`,
 * `matchSavedFacts`). They are
 * separate from remote-arg-scope.ts, which holds the table they join (`ARG_SCOPES`) and the helpers it shares with them
 * (`ScopeKit`): that file imports this one, so this one imports only the types of that file.
 *
 *  - The five pool reads, and the first three of the four late readers, take a `FactPoolScope` the client chose (`listPooledFactRows` and
 *    `listSlotRows` as their first argument, `listFactsForRelevance` as `q.scope`). `matchSavedFacts` takes no scope record: its `sources`
 *    are narrowed to the grant (none left reads nothing), `worldOnly` and `excludePrivate` are set as for a pool, and its `minTrust` is the
 *    strictest of the brain's floor and the client's. An entity, slot or fact id a client names outside the pool's sources reads nothing,
 *    because the store reads only the facts of the scope's sources. The server sets it: the sources are the ones the client named
 *    (else `default`, as the pool reads a scope that names none) that the grant holds, each once, so a scope that names no granted
 *    source reads nothing; `worldOnly` is what an in-process remote caller sends (`worldOnlyFacts(true)`: true unless the caller is
 *    the brain owner), or true when the client sent true; `excludePrivate` is the remote page privacy flag, or true when the client
 *    sent true; `minTrust` is the strictest of the brain's own read floor (serverReadEligibility on the
 *    server's config) and the client's. The pool's SQL applies the scope before any count or limit, so no hidden fact displaces a
 *    readable one or is counted. The (source, entity) pairs the client lists are dropped when their source is outside the grant, and
 *    a key list or pair list that is no list reads nothing. A key read's limit is a safe non-negative integer, else 0.
 *  - `listTypedClaimFactsAtPages` answers by its output: a row stays only when its source is granted, its page is one the caller may
 *    read, and the fact is one the caller may read (a private fact, an audit row and a fact below the trust floor are not). The
 *    slug lists are at most 1024 slugs each; the answer holds at most 4096 claims the caller may read (`probe_too_large`; a claim on a
 *    page or fact the caller may not read does not count); and at most 16384 claims of the granted sources are looked at before those
 *    checks (`scan_too_large`).
 * The brain's trust policy is read with serverReadEligibility (remote-fact-readable.ts): where in process an unreadable config keeps
 * label mode, a remote read is refused (`trust_policy_unreadable`).
 * The brain owner's credential (bound to config access.owner_member) with a grant reads private facts in the pool and in the typed
 * claim answer, as in process. What the server cannot know is the connection's own trust floor (`auth.minTrust`) and the proactive
 * `suppressFlagged` flag of an in-process caller: only the brain's floor and a stricter client floor apply, and the client's
 * `suppressFlagged` is kept. The losses, each failing closed, are named in docs/designs/rust-engine/multi-user-server.md.
 */
import { callerIsOwner, worldOnlyFacts } from '../../search/private-visibility.ts';
import { strictestFloor } from '../../eligibility/policy.ts';
import { TRUST_TIERS, type TrustTier } from '../../trust/tier.ts';
import { readableFactIds, serverReadEligibility } from './remote-fact-readable.ts';
import type { ArgScope, Grant, ScopeKit } from './remote-arg-scope.ts';

type Raw = Record<string, unknown>;

/**
 * The most page and entity slugs one typed-claim read may name, the most claims it answers (the ones the caller may read: a
 * claim on a page the caller may not read, or a fact it may not read, does not count), and the most claims of the granted
 * sources it looks at before it checks what the caller may read. The last is a GUESS (four times the answer bound): the
 * native scan itself (recall.rs, the typed-claim read) has no bound, so this one only caps the checks the server does.
 */
const MAX_CLAIM_SLUGS = 1024;
const MAX_CLAIM_ROWS = 4096;
const MAX_CLAIM_SCAN = 4 * MAX_CLAIM_ROWS;
/** The claims checked for fact readability in one step: a read that holds more than MAX_CLAIM_ROWS readable claims stops at the first step past it. */
const CLAIM_STEP = 1024;

const refOf = (source_id: string, slug: string) => ({ source_id, slug });
const keyOf = (r: { source_id: string; slug: string }) => `${r.source_id}\u0000${r.slug}`;

/** The scopes of this module, built over the helpers of remote-arg-scope.ts. */
export function poolScopes(kit: ScopeKit): Record<'countUncomparableFacts' | 'listNearestFacts' | 'listCallOffCueFacts' | 'listPoolEntityPairs' | 'listPoolUnbackedKeys' | 'listTypedClaimFactsAtPages'
  | 'listPooledFactRows' | 'listSlotRows' | 'listFactsForRelevance' | 'matchSavedFacts', ArgScope> {
  const { obj, strings, stringList, refusedForm, readableRefKeys, hidePrivate, run, empty } = kit;

  /** The trust floor the server sets: the strictest of the brain's own read floor and the client's, if it names a tier. */
  const trustFloor = async (engine: Parameters<ArgScope>[0], asked: unknown): Promise<TrustTier | undefined> => {
    const asks = (TRUST_TIERS as readonly unknown[]).includes(asked) ? asked as TrustTier : undefined;
    return strictestFloor((await serverReadEligibility(engine)).floor, asks);
  };

  /** The client's scope as the server sets it, or null when no granted source is left. */
  const poolScope = async (engine: Parameters<ArgScope>[0], grant: Grant, given: unknown, floor: boolean): Promise<Raw | null> => {
    const s = obj(given);
    const { sourceId, sourceIds, minTrust, ...rest } = s;
    const asked = Array.isArray(sourceIds) && sourceIds.length > 0 ? strings(sourceIds)
      : typeof sourceId === 'string' ? [sourceId] : sourceId === undefined || sourceId === null ? ['default'] : [];
    const kept = [...new Set(asked.filter(id => grant.has(id)))];
    if (kept.length === 0) return null;
    const trust = await trustFloor(engine, minTrust);
    return { ...rest, sourceIds: kept, worldOnly: s.worldOnly === true || worldOnlyFacts(true), excludePrivate: hidePrivate(s.excludePrivate, floor), ...(trust ? { minTrust: trust } : {}) };
  };

  const entityPairs: ArgScope = async (engine, grant, [scope, ...rest], { floor }) => {
    const s = await poolScope(engine, grant, scope, floor);
    return s ? run(s, ...rest) : empty([]);
  };

  /** The `(source_id, entity_slug)` pairs among `given` in a granted source. */
  const grantedPairs = (given: unknown, grant: Grant): Raw[] => (Array.isArray(given) ? given : [])
    .filter((p): p is Raw => typeof p === 'object' && p !== null && typeof (p as Raw).source_id === 'string' && grant.has((p as Raw).source_id as string) && typeof (p as Raw).entity_slug === 'string');

  /** A read `({ scope, ...fields }, ...rest)` whose scope is the server's; no granted source answers no row. */
  const queried: ArgScope = async (engine, grant, [q, ...rest], { floor }) => {
    const query = obj(q);
    const scope = await poolScope(engine, grant, query.scope, floor);
    return scope ? run({ ...query, scope }, ...rest) : empty([]);
  };

  const unbackedKeys: ArgScope = async (engine, grant, [scope, keys, limit, ...rest], { floor }) => {
    const s = await poolScope(engine, grant, scope, floor);
    const names = strings(keys);
    return s && names.length > 0 ? run(s, names, typeof limit === 'number' && Number.isSafeInteger(limit) && limit >= 0 ? limit : 0, ...rest) : empty([]);
  };

  const callOffCues: ArgScope = async (engine, grant, [scope, pairs, ...rest], { floor }) => {
    const s = await poolScope(engine, grant, scope, floor);
    const kept = grantedPairs(pairs, grant);
    return s && kept.length > 0 ? run(s, kept, ...rest) : empty([]);
  };

  /** `matchSavedFacts({ sources, terms, pats, cue, supersede, excludePrivate, worldOnly, minTrust })`: it takes no scope record, so its own fields are set. */
  const savedMatch: ArgScope = async (engine, grant, [q, ...rest], { floor }) => {
    const { sources, minTrust, ...fields } = obj(q);
    const kept = [...new Set(strings(sources).filter(id => grant.has(id)))];
    if (kept.length === 0) return empty([]);
    const trust = await trustFloor(engine, minTrust);
    return run({ ...fields, sources: kept, worldOnly: fields.worldOnly === true || worldOnlyFacts(true), excludePrivate: hidePrivate(fields.excludePrivate, floor), ...(trust ? { minTrust: trust } : {}) }, ...rest);
  };

  const typedClaims: ArgScope = async (engine, grant, [pageSlugs, entitySlugs, ...rest], { floor }) => {
    const what = 'The typed claim read';
    const pages = stringList('listTypedClaimFactsAtPages', what, pageSlugs, 'slugs', MAX_CLAIM_SLUGS);
    const entities = stringList('listTypedClaimFactsAtPages', what, entitySlugs, 'slugs', MAX_CLAIM_SLUGS);
    if (pages.length === 0 || entities.length === 0 || grant.size === 0) return empty([]);
    return { ...run(pages, entities, ...rest), mapAnswer: async answer => {
      const rows = (Array.isArray(answer) ? answer : []).filter((r): r is Raw => typeof r === 'object' && r !== null
        && typeof (r as Raw).source_id === 'string' && grant.has((r as Raw).source_id as string)
        && typeof (r as Raw).source_markdown_slug === 'string' && Number.isSafeInteger(Number((r as Raw).id)));
      if (rows.length > MAX_CLAIM_SCAN) throw refusedForm('listTypedClaimFactsAtPages', what, 'scan_too_large', `it holds more than ${MAX_CLAIM_SCAN} typed claims of the granted sources`);
      const pageRef = (r: Raw) => refOf(r.source_id as string, r.source_markdown_slug as string);
      const readablePages = await readableRefKeys(engine, grant, rows.map(pageRef));
      const onReadable = rows.filter(r => readablePages.has(keyOf(pageRef(r))));
      const answered: Raw[] = [];
      for (let at = 0; at < onReadable.length; at += CLAIM_STEP) {
        const step = onReadable.slice(at, at + CLAIM_STEP);
        const facts = await readableFactIds(engine, [...grant], step.map(r => Number(r.id)), { anyVisibility: callerIsOwner(), excludePrivate: floor });
        answered.push(...step.filter(r => facts.has(Number(r.id))));
        if (answered.length > MAX_CLAIM_ROWS) throw refusedForm('listTypedClaimFactsAtPages', what, 'probe_too_large', `it holds more than ${MAX_CLAIM_ROWS} typed claims the caller may read`);
      }
      return answered;
    } };
  };

  return {
    countUncomparableFacts: queried,
    listNearestFacts: queried,
    listCallOffCueFacts: callOffCues,
    listPoolEntityPairs: entityPairs,
    listPoolUnbackedKeys: unbackedKeys,
    listTypedClaimFactsAtPages: typedClaims,
    listPooledFactRows: entityPairs,
    listSlotRows: entityPairs,
    listFactsForRelevance: queried,
    matchSavedFacts: savedMatch,
  };
}
