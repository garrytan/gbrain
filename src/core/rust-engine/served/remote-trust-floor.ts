/**
 * The caller credential's trust floor on every remote read over the served wire (multi-user trunk follow-ups D and D2;
 * rulings EMBER-mu2-startD:1150-PST, EMBER-mu2-e7done:2003-PST, EMBER-mu2-D2scope:0016-PST and
 * EMBER-mu2-D2failclosed:0038-PST).
 *
 * A credential minted or set with `min_trust` (`gbrain auth set-min-trust`) reads nothing below that tier. In process
 * the bearer check carries it (`AuthInfo.minTrust`) into each read's eligibility (eligibility/policy.ts
 * resolveReadEligibility), and the operation dispatcher refuses an operation that cannot filter by it
 * (eligibility/registry.ts enforceReadTrustFloor). Over the served wire a client runs the operation and sends the engine
 * reads itself, so the brain server applies the floor per read. It reads the floor from the call's member claim
 * (member-claim.ts `minTrust`), which the server builds from the stored grant for a member key (served/auth.ts
 * memberPrincipal) and parses strictly from the frame for the owner's floor, never from the arguments.
 *
 * Under a credential floor, every read a remote caller reaches (owner-ipc/routes.ts OWNER_IPC_REMOTE_READS) is in
 * exactly one class (test/rust-served-trust-floor-inventory.test.ts pins the partition):
 *  - TRUST_FLOOR_PATHS: the engine filters the read by a floor in its arguments. The read runs with each `raise` floor
 *    set to the strictest of the floor the arguments name and the credential's. An `unread` path is a floor field the
 *    engine does not read; another path of the same read carries the floor.
 *  - FLOOR_CHECKED_BY_GUARD: a server guard checks the read against the credential's floor itself
 *    (served/remote-fact-guard.ts).
 *  - NO_MEMORY_TEXT: the read returns no page, fact, take or link row, and no count, id or time that depends on one.
 *  - every other read, FLOOR_NOT_FILTERED included: refused with `trustFloorRefusal`, before any guard reads for it.
 * TRUST_FLOOR_PATHS and FLOOR_NOT_FILTERED together are exactly the floors a scan of the BrainEngine types finds
 * (test/helpers/trust-floor-inventory.ts), so a new read that takes a floor fails CI until it is classified. A path is
 * the argument index, then each property name down to the floor, joined by `.`; a part that may be left out ends in `?`.
 *
 * remote-member-policy.ts refuses first, before every other guard, and raises the floors last, in the arguments the
 * member itself receives, on both served call paths (an ordinary call frame and a call in a transaction the caller
 * holds). A call with no credential floor and a local caller's call run unchanged.
 */
import { currentMemberClaim } from '../../member-claim.ts';
import { opError } from '../../ops/contract.ts';
import { strictestFloor } from '../../eligibility/policy.ts';
import { isTrustTier, type TrustTier } from '../../trust/tier.ts';
import { OWNER_IPC_REMOTE_READS } from '../owner-ipc/routes.ts';

type Member = (...args: unknown[]) => Promise<unknown>;

/** The current call's credential trust floor: the member claim's, else none. */
export function credentialFloor(): TrustTier | undefined {
  const floor = currentMemberClaim()?.minTrust;
  return isTrustTier(floor) ? floor : undefined;
}

/**
 * The one refusal of a read under a credential trust floor: a read the brain server cannot filter by the floor, or a
 * floor argument it cannot raise. Nothing was read. The same shape reaches a CLI and an MCP caller.
 */
export function trustFloorRefusal(member: string, why: string): Error {
  return opError('permission_denied', `${member} was refused under the credential's trust floor: ${why}, so nothing was read.`,
    'A key with a trust floor reads only what the brain server can filter by that floor. Use a read that filters by it, or ask the brain owner to change the key\'s floor.',
    { reason: 'read_out_of_scope', retryable: false, why, detail: `member=${member} via=served floor=credential read=nothing` });
}

/**
 * The floor `sent` raised to at least `floor`. An absent floor (undefined) becomes `floor`. A floor that names no trust
 * tier (null and the empty string included: no caller sends one, and the wire keeps undefined apart from null) is
 * refused (fail closed): the member's own reading of a malformed floor is never trusted to keep it.
 */
function raisedTier(sent: unknown, floor: TrustTier, member: string): TrustTier {
  if (sent !== undefined && !isTrustTier(sent)) throw trustFloorRefusal(member, 'its trust floor names no trust tier');
  return strictestFloor(isTrustTier(sent) ? sent : undefined, floor)!;
}

/** One part of a floor path: a name (an argument index or a property) and whether the caller may leave it out. */
interface Step { name: string; optional: boolean }
const stepsOf = (path: string): Step[] => path.split('.').map(p => ({ name: p.replace(/\?$/, ''), optional: p.endsWith('?') }));

/**
 * `container` (the value at `step`) with the floor at `rest` raised. A container the caller left out (undefined or null)
 * where the types allow it becomes an empty object, so the floor still applies; a required one left out, or a value that
 * is not an object, is refused.
 */
function raisedIn(container: unknown, step: Step, rest: Step[], floor: TrustTier, member: string): unknown {
  let value = container;
  if (value === undefined || value === null) {
    if (!step.optional) throw trustFloorRefusal(member, `its trust scope (${step.name}) is missing`);
    value = {};
  }
  if (typeof value !== 'object' || Array.isArray(value)) throw trustFloorRefusal(member, `its trust scope (${step.name}) is not an object`);
  const [next, ...tail] = rest;
  const field = (value as Record<string, unknown>)[next!.name];
  return { ...value, [next!.name]: tail.length ? raisedIn(field, next!, tail, floor, member) : raisedTier(field, floor, member) };
}

/** The call's arguments with the floor at `path` raised to at least `floor`. */
function raisedAt(args: unknown[], path: string, floor: TrustTier, member: string): unknown[] {
  const [arg, ...rest] = stepsOf(path);
  const out = [...args];
  const index = Number(arg!.name);
  out[index] = rest.length ? raisedIn(out[index], arg!, rest, floor, member) : raisedTier(out[index], floor, member);
  return out;
}

/** A read the engine filters by a floor in its arguments: the paths raised, and the floor paths the engine does not read. */
interface FlooredRead { raise: readonly string[]; unread?: readonly string[] }

/**
 * The reads the engine filters by a floor in their arguments (each traced to the Rust store's filter, D2 audit
 * 2026-12-05). A take read's floor is the take's own tier, a fact read's the fact's, a timeline read's the entry's.
 */
export const TRUST_FLOOR_PATHS: Readonly<Record<string, FlooredRead>> = Object.freeze({
  aliasCanonicalRefs: { raise: ['1?.minTrust'] },
  countKeywordPages: { raise: ['1?.minTrust'] },
  countPagesBy: { raise: ['0.untrusted?.minTrust'] },
  countPendingProjectionPages: { raise: ['0.minTrust'] },
  countReferrerRows: { raise: ['1.eligibility?.floor'] },
  countUncomparableFacts: { raise: ['0.scope.minTrust'] },
  countWorldFacts: { raise: ['0.eligibility?.floor'] },
  findPages: { raise: ['0.untrusted?.minTrust'] },
  getAdjacencyBoosts: { raise: ['1?.minTrust'] },
  getBacklinkCounts: { raise: ['1?.minTrust'] },
  getContentFlagsByPageIds: { raise: ['1?.minTrust'] },
  getEffectiveDates: { raise: ['1?.minTrust'] },
  getSalienceScores: { raise: ['1?.minTrust'] },
  getTimeline: { raise: ['1?.eligibility?.floor'], unread: ['1?.minTrust'] },
  getUnverifiedExtractionPageIds: { raise: ['1?.minTrust'] },
  hasUnsealedPages: { raise: ['0.minTrust'] },
  listCallOffCueFacts: { raise: ['0.minTrust'] },
  listContestedProposalPairs: { raise: ['1.eligibility?.floor'] },
  listCorePageRows: { raise: ['0.eligibility?.floor'] },
  listFactsByEntity: { raise: ['2?.eligibility?.floor'] },
  listFactsBySession: { raise: ['2?.eligibility?.floor'] },
  listFactsForRelevance: { raise: ['0.scope.minTrust'] },
  listFactsKeyset: { raise: ['2?.eligibility?.floor'] },
  listFactsSince: { raise: ['2?.eligibility?.floor'] },
  listNearestFacts: { raise: ['0.scope.minTrust'] },
  listOwnerTierFacts: { raise: ['0.floor'] },
  listPagesTitledIn: { raise: ['1.minTrust'] },
  listPoolEntityPairs: { raise: ['0.minTrust'] },
  listPoolUnbackedKeys: { raise: ['0.minTrust'] },
  listPooledFactRows: { raise: ['0.minTrust'] },
  listReadablePageSlugs: { raise: ['2.minTrust'] },
  listSlotRows: { raise: ['0.minTrust'] },
  listSupersessions: { raise: ['1?.eligibility?.floor'] },
  listTakes: { raise: ['0?.eligibility?.floor'], unread: ['0?.minTrust'] },
  matchSavedFacts: { raise: ['0.minTrust'] },
  probePageTypes: { raise: ['1.minTrust'] },
  probeTargetRows: { raise: ['1.minTrust'] },
  projectionRebuildProgress: { raise: ['0.minTrust'] },
  readAdmittedPageDateFields: { raise: ['1.minTrust'] },
  readAdmittedPageRefs: { raise: ['1.minTrust'] },
  readBriefEditPage: { raise: ['3.eligibility?.floor'] },
  readBriefEntityPages: { raise: ['2.eligibility?.floor'] },
  readBriefTimelineEntry: { raise: ['2.eligibility?.floor'] },
  readEntityNewestFacts: { raise: ['0.minTrust'] },
  readLongPageSizes: { raise: ['1.minTrust'] },
  readPageSynopses: { raise: ['1?.minTrust'] },
  readProjectionReadiness: { raise: ['0.minTrust'] },
  readReferrerGroupRows: { raise: ['1.eligibility?.floor'] },
  readReferrerRecordCandidates: { raise: ['1.eligibility?.floor'] },
  readReferrerRows: { raise: ['1.eligibility?.floor'] },
  readReferrerTargetCounts: { raise: ['1.eligibility?.floor'] },
  readReferrerTypes: { raise: ['1.eligibility?.floor'] },
  relationalChainHop: { raise: ['1.minTrust'] },
  relationalFanout: { raise: ['1?.minTrust'] },
  resolveAliases: { raise: ['1?.minTrust'] },
  resolveChainAnchorRows: { raise: ['1.minTrust'] },
  searchKeyword: { raise: ['1?.minTrust'] },
  searchKeywordPages: { raise: ['1?.minTrust'] },
  searchTakes: { raise: ['1?.eligibility?.floor'], unread: ['1?.minTrust'] },
  searchTakesVector: { raise: ['1?.eligibility?.floor'], unread: ['1?.minTrust'] },
  searchTitles: { raise: ['1?.minTrust'] },
  searchVector: { raise: ['1?.minTrust'] },
  supersedingPageSlugs: { raise: ['1?.minTrust'] },
});

/** The reads that take a floor argument the engine cannot filter by: refused under a credential floor. */
export const FLOOR_NOT_FILTERED: Readonly<Record<string, { paths: readonly string[]; why: string }>> = Object.freeze({
  countEmbeddingHeldPages: { paths: ['0.minTrust'], why: 'the Rust engine answers a constant count and reads no floor' },
  findAnomalies: { paths: ['0.minTrust'], why: 'the engines do not read the floor' },
  findOntologyConflicts: { paths: ['0?.minTrust'], why: 'the engines do not read the floor' },
  findOrphanPages: { paths: ['0?.minTrust'], why: 'the Rust engine refuses a floor' },
  getBacklinks: { paths: ['1?.minTrust'], why: 'the Rust engine refuses a floor' },
  getCalibrationCurve: { paths: ['0.minTrust'], why: 'the engines do not read the floor' },
  getChunkPage: { paths: ['1.minTrust'], why: 'the engines do not read the floor' },
  getChunkWindows: { paths: ['1.minTrust'], why: 'the engines do not read the floor' },
  getChunks: { paths: ['1?.minTrust'], why: 'the Rust engine refuses a floor' },
  getLastSeen: { paths: ['1?.minTrust'], why: 'the engines do not read the floor' },
  getLinks: { paths: ['1?.minTrust'], why: 'the Rust engine refuses a floor' },
  getOnThisDay: { paths: ['0?.minTrust'], why: 'the engines do not read the floor' },
  getOntology: { paths: ['1?.minTrust'], why: 'the engines do not read the floor' },
  getPage: { paths: ['1?.minTrust'], why: 'the Rust engine refuses a floor' },
  getRawData: { paths: ['2?.minTrust'], why: 'the engines do not read the floor' },
  getRecentSalience: { paths: ['0.minTrust'], why: 'the engines do not read the floor' },
  getScorecard: { paths: ['0.minTrust'], why: 'the engines do not read the floor' },
  getSince: { paths: ['1?.minTrust'], why: 'the engines do not read the floor' },
  getTimelineForDate: { paths: ['1?.minTrust'], why: 'the engines do not read the floor' },
  getVersions: { paths: ['1?.minTrust'], why: 'the engines do not read the floor' },
  listKnownNames: { paths: ['0.policy?.minTrust'], why: 'the Rust engine does not implement it' },
  readPageSnapshot: { paths: ['1?.minTrust'], why: 'the Rust engine refuses a floor' },
  resolveSlugs: { paths: ['1?.minTrust'], why: 'the engines do not read the floor' },
  scanExactBatch: { paths: ['0.minTrust'], why: 'the Rust engine refuses a floor' },
  traverseGraph: { paths: ['2?.minTrust'], why: 'the Rust engine refuses a floor' },
  traversePaths: { paths: ['1?.minTrust'], why: 'the Rust engine refuses a floor' },
  traversePathsDetailed: { paths: ['1?.minTrust'], why: 'the Rust engine refuses a floor' },
});

/** The reads a server guard checks against the credential's floor itself (served/remote-fact-guard.ts FACT_ID_GUARDS). */
export const FLOOR_CHECKED_BY_GUARD: Readonly<Record<string, string>> = Object.freeze({
  readFactWrittenDates: 'remote-fact-guard.ts refuses the call unless every fact id is readable at the credential floor',
  readOwnMemberFactIds: 'remote-fact-guard.ts refuses the call unless every fact id is readable at the credential floor',
  listFactHoldingRefs: 'remote-fact-guard.ts checks every pool fact id against the credential floor before returning its holding refs',
  listFactSourcePages: 'remote-fact-guard.ts checks every pool fact id against the credential floor before returning its source pages',
  listFactQuotedPageMatches: 'remote-fact-guard.ts refuses the call unless every fact id is readable at the credential floor; remote-output-guard.ts then cuts its rows to the pages the caller may read',
});

/**
 * The reads that return no stored memory: no page, fact, take or link row, and no count, id or time that depends on
 * one. Each names what it returns. When in doubt a read is left off, so it is refused.
 */
export const NO_MEMORY_TEXT: Readonly<Record<string, string>> = Object.freeze({
  getConfig: 'one brain config value by key (brain settings, not memory rows); a member key reads only the keys remote-config-classes.ts lets it read (remote-registry-guard.ts)',
  getConfigValues: 'brain config key and value rows for the named keys (brain settings, not memory rows); a member key reads only the keys remote-config-classes.ts lets it read (remote-registry-guard.ts)',
  listConfigKeys: 'the brain config key names under a prefix (brain settings, not memory rows); a member key gets only the keys it may read (remote-registry-guard.ts)',
  readSourceRow: 'one source registry row: its id, local path, raw config and archived flag; a member key reads only a granted source (remote-registry-guard.ts)',
  readScopeSourceConfigs: 'the id and raw config of each named source registry row',
  readOwnerOnlySourceConfig: 'one source registry row\'s raw config',
  getSourceStrictness: 'whether a source\'s config names git as canonical (a source registry flag); false to a member key for a source outside its grant (remote-registry-guard.ts)',
  hasGuestSource: 'whether any source registry row is a guest source; to a member key, whether one of its sources is (remote-registry-guard.ts)',
  sharedSkillPackTablePresent: 'whether the shared skill pack table exists in the schema',
  readManagedModeRows: 'the enabled flag of the persistence_brain singleton row (brain settings)',
  readPersistenceBrainId: 'the brain\'s persistence identity from the persistence_brain singleton row',
  readTransactionSettings: 'the values of named transaction-local session settings (code constants), no table rows',
  wordLexemes: 'the text search lexemes of the words the caller sends; it reads no table',
  matchTextsToWebsearch: 'whether each text the caller sends matches its websearch query; it reads no table',
  normalizeFenceLines: 'the caller\'s own body and timeline text, normalized line by line; it reads no table',
  getWorktreeBinding: 'a source\'s writer binding paths for one host (source registry settings)',
  listSourceLocalPaths: 'the local paths of the source registry rows; a member key gets only its granted sources\' paths (remote-registry-guard.ts)',
});

/** The members TRUST_FLOOR_PATHS covers, for the tests that pin the table. */
export const TRUST_FLOOR_MEMBERS: readonly string[] = Object.freeze(Object.keys(TRUST_FLOOR_PATHS));

/** Whether a remote read runs under a credential floor: the engine filters it, a guard checks it, or it returns no memory. */
export function readRunsUnderFloor(member: string): boolean {
  return Object.hasOwn(TRUST_FLOOR_PATHS, member) || Object.hasOwn(FLOOR_CHECKED_BY_GUARD, member) || Object.hasOwn(NO_MEMORY_TEXT, member);
}

/** The remote reads refused under a credential floor, sorted. */
export function readsRefusedUnderFloor(): string[] {
  return [...OWNER_IPC_REMOTE_READS].filter(m => !readRunsUnderFloor(m)).sort();
}

/**
 * `target` refused for a remote caller with a credential floor when `member` is a remote read the server cannot run
 * under that floor, or a filtered read whose floor argument names no trust tier; `target` itself for every other member and
 * call. Applied before every other guard, so a refused read reads nothing.
 */
export function remoteTrustFloorGate(member: string, target: Member, isRemote: () => boolean): Member {
  if (!OWNER_IPC_REMOTE_READS.has(member)) return target;
  if (readRunsUnderFloor(member)) {
    if (!Object.hasOwn(TRUST_FLOOR_PATHS, member)) return target;
    return (...args) => {
      try { if (isRemote()) refuseUnnamedFloor(member, args); } catch (e) { return Promise.reject(e); }
      return target(...args);
    };
  }
  const why = Object.hasOwn(FLOOR_NOT_FILTERED, member) ? FLOOR_NOT_FILTERED[member]!.why : 'the brain server cannot filter this read by a trust floor';
  return (...args) => (isRemote() && credentialFloor() ? Promise.reject(trustFloorRefusal(member, why)) : target(...args));
}

/**
 * Refuses a floor in `member`'s arguments that names no trust tier, under a credential floor, exactly as `remoteTrustFloor`
 * does (same error), and does nothing else: no raising, no refusal of a missing or odd container. The gate runs it before every
 * guard, so a server scope that rewrites a floor argument (the fact pool's, remote-pool-scope.ts, drops one) cannot hide a bad
 * floor from the refusal, and the refusal reads nothing (not even the brain's config).
 */
export function refuseUnnamedFloor(member: string, args: readonly unknown[]): void {
  if (!credentialFloor()) return;
  for (const path of (Object.hasOwn(TRUST_FLOOR_PATHS, member) ? TRUST_FLOOR_PATHS[member]!.raise : [])) {
    let value: unknown = args;
    for (const { name } of stepsOf(path)) value = typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[name] : undefined;
    if (value !== undefined && !isTrustTier(value)) throw trustFloorRefusal(member, 'its trust floor names no trust tier');
  }
}

/**
 * `target` with the credential's floor raised into its arguments for a remote caller, or `target` itself for a member
 * off TRUST_FLOOR_PATHS. The floor is read per call, from the claim the served session set for it.
 */
export function remoteTrustFloor(member: string, target: Member, isRemote: () => boolean): Member {
  const read = Object.hasOwn(TRUST_FLOOR_PATHS, member) ? TRUST_FLOOR_PATHS[member]! : undefined;
  if (!read) return target;
  return (...args) => {
    const floor = isRemote() ? credentialFloor() : undefined;
    return floor ? target(...read.raise.reduce((a, path) => raisedAt(a, path, floor, member), args)) : target(...args);
  };
}
