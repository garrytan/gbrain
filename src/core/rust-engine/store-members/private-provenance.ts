/**
 * The private-provenance policy a fact read applies under `excludePrivate`, as the store reads it.
 *
 * PGLite renders the policy as SQL for the caller in context (src/core/search/private-visibility.ts). The store
 * implements the rendering with no caller record (the empty identity, no satisfied folder rule, no lineage read), less
 * its two process settings, which travel as flags. A member renders its own PGLite fragment in the current context and
 * serves the read only when that text equals the no-caller text of one of two forms: privateProvenanceFilterUnderPolicy
 * and privateFactFilterForCaller (what privateFactFilterForReader renders for a non-owner; with no caller it is the
 * same policy in another order). A fact family that opts in with `callerReaders` also
 * serves a fresh record of only a reader identity and a private-readable grant: the entity gate judges by both, and the
 * provenance page by the identity only on the caller's own member page (`memberPage`, the member-page case of
 * privateProvenanceFilterUnderPolicy; the other form has none). Any other caller (a folder rule, an audience, a lineage or owner read, a
 * labelled-only grant, a relaxed remote read) refuses with `engine_capability_missing`.
 *
 * A page read under `excludePrivate` (pageReadFilter, src/core/search/read-policy-sql.ts) adds the page policy
 * `privatePagesFilterForCaller('p')` instead, which the entity gate of the fact policy applies to its entity page;
 * `storePagePolicy` refuses the same way and sends the same flags (`entityPrivacy` is then the privacy part of `p`).
 * A page family that opts in with `callerReaders` also serves a caller whose record holds only a reader identity
 * (its member id and groups) and a private-readable grant: the member renders the page policy for a fresh record of
 * just those two, and when the caller's text equals it, the store reads the identity and the granted sources from
 * the policy (`readers_allowed` and `orPrivateReadableSource` in privacy.rs). Folder rules, pending coverage,
 * audiences, lineage, owner-only sources, labelled-only grants and relaxed reads still refuse.
 *
 * Every form carries the owner-only part of the policy (src/core/access/owner-only.ts) as the canonical text renders it:
 * `ownerOnly` names that form, and a text that holds neither refuses. The canonical records are non-owner records, so
 * the part always applies; an owner caller renders other text and refuses.
 *
 * The concept-input test is rendered either inline or as a call of `gbrain_concept_inputs_private` (migration v311),
 * by the schema version the context carries. The two forms are the same test, so the comparison reads both as one.
 */
import { ownerOnlyPageSql } from '../../access/owner-only.ts';
import { requestSignal } from '../../request-signal.ts';
import {
  currentCallerAccess,
  ownerReadPolicyFragment,
  privacyAliasSql,
  callerAccessAllowedSql,
  privatePagesFilterForCaller,
  privatePagesFilterFragment,
  remoteReadFloorSql,
  privateSnapshotFilterFragment,
  callerAccessRecord,
  readPolicyFragment,
  withCallerAccess,
  withoutCallerAccess,
  privateProvenanceFilterUnderPolicy,
  privateFactFilterForCaller,
  remoteProvenanceFloorSql,
} from '../../search/private-visibility.ts';
import { MEMBER_PAGE_PREFIX } from '../../access/principals.ts';
import { versionPrivacySql } from '../../engine-sql/pages.ts';
import type { HybridSearchOpts, PostFusionOpts } from '../../search/hybrid.ts';
import type { PageReadScope } from '../../types.ts';
import type { RetirementPrivacy } from '../../engine-sql/entity-reads.ts';
import type { StoreBrain } from '../store.ts';
import { refuseMember, storeCall } from './common.ts';

/** The policy flags the store reads (`PrivacyPolicy` in rust/crates/gbrain-store/src/facts/privacy.rs). */
export interface StorePrivacyPolicy {
  honorAliases: boolean;
  entityPrivacy: boolean;
  /** The caller's reader principals; empty for the no-caller policy. */
  identity?: string[];
  /** The sources whose private pages the caller reads; empty for the no-caller policy. */
  privateReadableSources?: string[];
  /** The fact policy's member-page case: the caller's own member page, the one provenance page judged by `identity`. */
  memberPage?: string;
  ownerOnly: StoreOwnerOnly;
  /** The owner read rule (`ownerReadPolicyFragment`): origins judged by `identity`; privacy.rs `owner_read`. */
  ownerRead?: boolean;
  /** The remote floor (`remoteProvenanceFloorSql`): the provenance page only, with no entity or holding-page gate. */
  provenanceOnly?: boolean;
  /** A caller record's short member-access form (`CallerAccess.restricted` false); privacy.rs `open`. */
  open?: boolean;
  /** The folder rules the caller record satisfies (`CallerAccess.satisfiedRuleIds`). */
  satisfiedRuleIds?: string[];
  /** The prefixes the caller record reads as nobody (`CallerAccess.folderCoverage`). */
  folderCoverage?: Array<{ source_id: string; prefix: string }>;
  /** A caller record's audience of several entries (privacy.rs `audience`): each entry must meet the page's readers. */
  audience?: readonly (readonly string[])[];
  /** The policy is a caller record's rendering: its own coverage replaces the store's live pending prefixes. */
  callerRecord?: boolean;
}

/**
 * The owner-only part of the policy, as the baseline renders it (src/core/access/owner-only.ts): `lineage` is the v320
 * form (a page of an owner-only source, or a concept or question synthesized from one, is hidden), which a brain at or
 * above that schema version renders, and its v328 form with the login's read mode (always the exact lineage in the store,
 * which has no logins that row security narrows); `closed` is the form below v320 or outside an engine scope (any
 * owner-only source in the brain, or the held flag, hides every page). The part always applies to the no-caller baseline, whatever the other settings say;
 * `off` is the owner read rule's (`storeMemberReadPolicy` for the owner), which has no owner-only test.
 */
export type StoreOwnerOnly = 'lineage' | 'closed' | 'off';

/** Which owner-only form `baseline` renders for the page alias `alias`; a text that holds neither refuses (the store has no third form). */
function ownerOnlyOf(member: string, baseline: string, alias: string): StoreOwnerOnly {
  if (baseline.includes(ownerOnlyPageSql(alias, 'fn')) || baseline.includes(ownerOnlyPageSql(alias, 'mode'))) return 'lineage';
  if (baseline.includes(ownerOnlyPageSql(alias, 'closed'))) return 'closed';
  return refuseMember(member, 'excludePrivate under an owner-only rule the store does not model');
}

/** The page aliases the policies judge: the fact policy's two, and `p` of a page read. */
const PAGE_ALIASES = ['pp', 'entity_pp', 'p'] as const;

/** `derivedPageSql(alias)` as derivedOriginPrivateSql opens its concept-input branch with it. */
const conceptBranchStart = (p: string): string =>
  `\n    WHEN (${p}.type IN ('atom', 'question') OR (${p}.type = 'concept' AND ${p}.frontmatter->>'synthesized_by' IS NOT NULL)) THEN `;
const conceptBranchEnd = (p: string): string => `\n    WHEN ${p}.type = 'event'`;

/** The policy text with each concept-input test, inline or a function call, read as one placeholder. */
export function normalizeConceptInputs(sql: string): string {
  let out = sql;
  for (const p of PAGE_ALIASES) {
    const start = conceptBranchStart(p);
    const end = conceptBranchEnd(p);
    let from = 0;
    for (;;) {
      const at = out.indexOf(start, from);
      if (at < 0) break;
      const body = at + start.length;
      const stop = out.indexOf(end, body);
      if (stop < 0) break;
      const marker = `<concept-inputs ${p}>`;
      out = out.slice(0, body) + marker + out.slice(stop);
      from = body + marker.length;
    }
  }
  return out;
}

/** The two fact policies the store implements, rendered in the current context. */
const FACT_FORMS = [
  { sql: privateProvenanceFilterUnderPolicy, memberCase: true },
  { sql: privateFactFilterForCaller, memberCase: false },
] as const;

/** The two callerless page forms the store judges, the fact forms' page twins (see storePageTextPolicy). */
const PAGE_BASELINES = [privatePagesFilterForCaller, privatePagesFilterFragment] as const;

/**
 * The store policy for a read under `excludePrivate`, or undefined when the read does not ask for it. `rendered` is
 * the fragment PGLite would add in the current context: privateProvenanceFilterUnderPolicy('facts'), or
 * privateFactFilterForReader('facts'), which is privateFactFilterForCaller('facts') for a caller that is not the owner.
 * The store serves the read when that text equals one of the two forms with no caller record or, for a family that opts
 * in with `callerReaders`, for a fresh record of just the caller's reader identity and private-readable grant. Under
 * that record the first form judges the caller's own member page by the identity (`memberPage`); the second has no
 * member-page case. Any other caller refuses.
 */
export async function storePrivacyPolicy(
  brain: StoreBrain | null | undefined,
  member: string,
  excludePrivate: unknown,
  rendered: () => string,
  opts: { callerReaders?: boolean; nativeStore?: boolean } = {},
): Promise<StorePrivacyPolicy | undefined> {
  if (excludePrivate !== true) return undefined;
  const text = normalizeConceptInputs(rendered());
  // The callerless fact forms serve a seeded copy's baseline: the shadow child answers its fact reads from the
  // copy (test/rust-engine-private-reads.test.ts pins those bytes and the owner-only refusal names), so this tier
  // carries no seeded-copy gate of its own; the callerReaders branch below keeps its gate for caller records.
  for (const form of FACT_FORMS) {
    const baseline = withoutCallerAccess(() => form.sql('facts'));
    if (text === normalizeConceptInputs(baseline)) return factPolicyFlags(member, baseline);
  }
  if (opts.callerReaders) {
    const nativeStore = opts.nativeStore ?? (brain ? await storeNativeCached(brain) : undefined);
    const access = currentCallerAccess();
    if (access.restricted !== false && nativeStore !== true) {
      // The same refusal the page tier makes: a seeded copy of a restricted brain holds no folder rules or stamps to
      // judge any caller by, so a caller policy fails closed instead of serving the copy's empty rulebook.
      refuseMember(member, 'excludePrivate for a caller on a restricted brain: the store holds no folder rules', 'folder_rules_unseeded');
    }
    const readers = { identity: [...access.identity], privateReadableSources: [...access.privateReadableSources] };
    const own = readers.identity.find(p => p.startsWith('member:'))?.slice('member:'.length);
    for (const form of FACT_FORMS) {
      // The reader-only canonical keeps the record's remote policy and its restricted flag (readSchemaVersion picks
      // the forms): an unrestricted record renders the short member-access SQL, a restricted one the full form, so a
      // caller whose record carries either renders the same forms the canonical judges by.
      const canonical = withoutCallerAccess(() =>
        withCallerAccess({ ...readers, hidePrivate: true, restricted: access.restricted, ...(access.remotePolicy ? { remotePolicy: access.remotePolicy } : {}) }, () => form.sql('facts')));
      if (text !== normalizeConceptInputs(canonical)) continue;
      const memberPage = own === undefined ? undefined : `${MEMBER_PAGE_PREFIX}${own}`;
      const judged = form.memberCase && memberPage !== undefined && canonical.includes(`pp.slug = '${memberPage}'`);
      // A captured record judges by its own coverage snapshot, not the live pending prefixes (callerRecord), and an
      // unrestricted record renders the short form the store judges with `open`.
      return {
        ...factPolicyFlags(member, canonical), ...readers, ...(judged ? { memberPage } : {}),
        ...(callerAccessRecord() !== null ? { callerRecord: true } : {}),
        ...(access.restricted === false ? { open: true } : {}),
      };
    }
  }
  refuseMember(member, 'excludePrivate for a caller whose member pages, grants or lineage widen the policy');
}

/**
 * The store policy for the remote provenance floor, remoteProvenanceFloorSql('facts'): the provenance page judged by
 * the plain page fragment (alias pp, world flag on), which reads no caller identity, plus the owner-only conjunct. The
 * store serves it when the text equals the no-caller rendering; a labelled-only caller (its own conjunct) or an owner
 * read refuses.
 */
export function storeFloorPolicy(member: string): StorePrivacyPolicy {
  const text = normalizeConceptInputs(remoteProvenanceFloorSql('facts'));
  const baseline = withoutCallerAccess(() => remoteProvenanceFloorSql('facts'));
  if (text === normalizeConceptInputs(baseline)) return { ...factPolicyFlags(member, baseline), entityPrivacy: false, provenanceOnly: true };
  refuseMember(member, 'the remote provenance floor for a caller whose labelled-only grant or owner read changes it');
}

/**
 * The store page policy of a member page's member: the policy `readMemberPageWithdrawal` judges a backing row's provenance
 * and entity pages by (GST-2346). A member is judged by `readPolicyFragment('p', identity, true, [])`; the enabled brain
 * owner by the owner read rule, `ownerReadPolicyFragment('p', identity, [])` (privacy.rs `owner_read`: the identity's
 * readers and the lineage origin test, then the privacy part, with no owner-only test). Served when the rendered text is
 * the no-caller rendering of the same fragment (a reader's identity named in the text as written: the fragments drop an
 * invalid id, which the store would not). A reader who meets a folder rule, and any other caller the rendering widens,
 * refuse.
 */
export function storeMemberReadPolicy(member: string, q: { owner: boolean; identity: readonly string[]; satisfied: readonly string[] }): StorePrivacyPolicy {
  if (q.satisfied.length > 0) refuseMember(member, 'a member page whose reader meets a folder rule');
  const fragment = q.owner ? () => ownerReadPolicyFragment('p', q.identity, []) : () => readPolicyFragment('p', q.identity, true, []);
  const text = normalizeConceptInputs(fragment());
  const reference = normalizeConceptInputs(withoutCallerAccess(fragment));
  const named = q.identity.every(id => text.includes(`'${id}'`));
  if (text !== reference || !named) refuseMember(member, 'a member page read whose policy is not the one the store models');
  if (!q.owner) return { ...pagePolicyFlags(member, reference), identity: [...q.identity] };
  if (reference.includes(ownerOnlyPageSql('p', 'closed')) || reference.includes(ownerOnlyPageSql('p', 'fn')) || reference.includes(ownerOnlyPageSql('p', 'mode'))) {
    refuseMember(member, 'an owner read rule that carries an owner-only test');
  }
  return {
    honorAliases: reference.includes(privacyAliasSql('p')),
    entityPrivacy: reference.includes(privateSnapshotFilterFragment('p')),
    ownerOnly: 'off',
    ownerRead: true,
    identity: [...q.identity],
  };
}

/** The process-setting flags of a rendered fact policy. */
function factPolicyFlags(member: string, sql: string): StorePrivacyPolicy {
  return {
    honorAliases: sql.includes(privacyAliasSql('pp')),
    entityPrivacy: sql.includes(privateSnapshotFilterFragment('entity_pp')),
    ownerOnly: ownerOnlyOf(member, sql, 'pp'),
  };
}

/**
 * The caller tiers a page read under `excludePrivate` serves: the family's own tiers, plus the store's native
 * rulebook when the read needs it. Two callers need the seed id: one on a restricted brain (only a native store
 * holds the folder rules its record names), and one with a private-readable grant on a page-rows read (the grant
 * refusal guards a seed copy, so a native store must be known to skip it; an unrestricted personal brain is the
 * common shape). A caller with neither, and any read without `excludePrivate`, never reaches the seed check.
 */
export async function callerTiers(brain: StoreBrain, excludePrivate: unknown, tiers: PagePolicyOpts): Promise<PagePolicyOpts> {
  if (!excludePrivate) return tiers;
  return { ...tiers, nativeStore: await storeNativeCached(brain) };
}

/**
 * Whether the store that will execute the read is native (no seed wrote to it): the store decides, never the
 * caller record (a record replayed from a SQL primary onto a seeded copy would otherwise widen access). Cached on
 * the store handle itself (a hidden property, so no module-level state collects handles), one seed-id read per
 * handle per process. A failed read fails closed for that call only and is retried on the next: a transient
 * failure never pins the store as a copy.
 */
const NATIVE_FLAG = Symbol.for('gbrain.rust-engine.nativeStore');
const SEED_GENERATION = Symbol.for('gbrain.rust-engine.seedGeneration');
const NATIVE_ROOT = Symbol.for('gbrain.rust-engine.nativeRoot');
/**
 * A transaction's Brain resolves its native flags on the root store that owns the data (rust-engine.ts binds it at
 * transaction open). The binding rides on the handle itself (a hidden property, no module-level collection), the
 * same way the cached flag does.
 */
export function bindStoreNativeRoot(brain: object, root: object): void {
  // Non-enumerable, like the stamp's WeakSet membership: a transaction brain's root binding is invisible to
  // spread and clone, and only ownSlot (the descriptor read) ever resolves it.
  Object.defineProperty(brain, NATIVE_ROOT, { value: root, enumerable: false, configurable: false, writable: false });
}
/**
 * An own-property read of one of the handle's hidden slots: `Reflect.getOwnPropertyDescriptor`, never a property
 * read. A Proxy test double whose get trap invents a function for every property would otherwise defeat the slot
 * (a fresh function each read is never the cached promise, and a write onto it never sticks), so every slot read
 * goes through here. Writes stay plain assignment (no set trap invents values).
 */
function ownSlot(handle: object | null | undefined, slot: symbol): unknown {
  // Null-safe: a nullish handle (nativeRootOf returning null, a missing brain) reads as no slot, never a TypeError.
  if (!handle || (typeof handle !== 'object' && typeof handle !== 'function')) return undefined;
  return Reflect.getOwnPropertyDescriptor(handle, slot)?.value;
}
function nativeRootOf(handle: object | null | undefined): object | null {
  if (!handle || typeof handle !== 'object') return null;
  return (ownSlot(handle, NATIVE_ROOT) as object | null | undefined) ?? handle;
}
/**
 * The shadow runner's comparison-only stamp: a hidden marker on the store handle (the same pattern as NATIVE_ROOT,
 * read through ownSlot) that says "this store exists to answer shadow comparisons, never to serve anyone." Only the
 * shadow runner sets it — the shadow read child (src/shadow/child.ts, after its connect resolves) and the
 * write-compare child (src/shadow/write-compare-child.ts), plus the shadow seed fixtures in test/helpers that open
 * the comparison engines every shadow test reads through. Nothing else sets it: the replay copy
 * (src/shadow/replay-copy.ts) replays writes through raw store operations and never resolves a policy-scoped read,
 * and the shadow drills (src/shadow/drill.ts) probe with getStats, listPages and searchKeyword under no
 * excludePrivate, so neither needs the stamp. Nothing else can reach it: the symbol is module-private, so no public
 * engine method, caller record, owner-IPC route or remote route can name it, set it, or forward it, and a handle
 * crossing a process boundary is rebuilt from the wire without it.
 */
/** The shadow runner's comparison-only stamp, in a module-private WeakSet keyed on the store's root handle: no
 * symbol property exists to spread, clone or enumerate ({ ...stamped }, Object.assign({}, stamped) and
 * structuredClone all read as unstamped), no public engine method can name or set it, and a handle crossing a
 * process boundary is rebuilt without it. Only the shadow runner adds to it (markComparisonOnlyEngine's callers). */
const COMPARISON_ONLY_STORES = new WeakSet<object>();
/** The owner-IPC dispatch's request signals, in the same module-private WeakSet pattern: a socket client's read
 * runs on the serving brain's own handle (the shadow child's included), so comparisonOnlyStore treats any request
 * under a marked signal as unstamped, fail closed. A WeakSet add cannot fail on a frozen or sealed signal (it
 * holds no property on the signal), so every dispatch is marked. */
const OWNER_IPC_SIGNALS = new WeakSet<AbortSignal>();
export function markOwnerIpcSignal(signal: AbortSignal): void {
  OWNER_IPC_SIGNALS.add(signal);
}
export function isOwnerIpcSignal(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && OWNER_IPC_SIGNALS.has(signal);
}
export function markComparisonOnlyStore(handle: object | null | undefined): void {
  const root = nativeRootOf(handle);
  if (root !== null && typeof root === 'object') COMPARISON_ONLY_STORES.add(root);
}
export function comparisonOnlyStore(handle: object | null | undefined): boolean {
  // An owner-IPC server dispatch never inherits the stamp: a socket client's reads run on the serving brain's own
  // handle (the shadow child's included), so a marked request signal reads as unstamped, fail closed.
  if (isOwnerIpcSignal(requestSignal())) return false;
  if (!handle || typeof handle !== 'object') return false;
  const root = nativeRootOf(handle);
  return root !== null && typeof root === 'object' && COMPARISON_ONLY_STORES.has(root);
}
/** Stamps the engine a comparison runner reads through (its store handle, after connect): the shadow read child, the
 * write-compare child, the replay child's Rust arm, and the shadow seed fixtures call this. */
export function markComparisonOnlyEngine(engine: object): void {
  const openStoreOf = (engine as { openStore?: (member: string) => { brain?: object } }).openStore;
  const brain = typeof openStoreOf === 'function' ? openStoreOf.call(engine, 'getPage')?.brain : undefined;
  markComparisonOnlyStore(brain);
}
/**
 * A seed transition (a fingerprint context bound, an import, a hold, a relation replace): the store is a copy from
 * here on, so its cached native flag flips to seeded and every caller policy that reaches it after refuses. The
 * generation the transition bumped makes the seeded state sticky: an in-flight seed-id read that started before the
 * claim and resolves after it cannot write its stale native answer over the seeded flag.
 */
export function markStoreSeeded(handle: object | null | undefined): void {
  const slot = nativeRootOf(handle);
  // A nullish handle has no root to stamp: nothing to mark, and the next read re-resolves (fail closed elsewhere).
  if (!slot) return;
  (slot as object & { [NATIVE_FLAG]?: Promise<boolean>; [SEED_GENERATION]?: number })[SEED_GENERATION] =
    ((ownSlot(slot, SEED_GENERATION) as number | undefined) ?? 0) + 1;
  (slot as object & { [NATIVE_FLAG]?: Promise<boolean> })[NATIVE_FLAG] = Promise.resolve(false);
}
export async function storeNativeCached(brain: StoreBrain | null | undefined): Promise<boolean> {
  // A nullish brain cannot be proven native, so it reads as a copy: fail closed before any slot read (ownSlot is
  // null-safe too, but this guard keeps the typed path explicit for every callerTiers member).
  if (!brain) return false;
  const handle = nativeRootOf(brain) as StoreBrain & { [NATIVE_FLAG]?: Promise<boolean>; [SEED_GENERATION]?: number };
  const cached = ownSlot(handle, NATIVE_FLAG) as Promise<boolean> | undefined;
  if (cached instanceof Promise) return await cached;
  const generationAtStart = (ownSlot(handle, SEED_GENERATION) as number | undefined) ?? 0;
  // silent-read-ok: fail closed: a failed seed-id read treats the store as a seeded copy for this call, so the caller
  // refusals hold; nothing is cached, and the next call reads the seed id again.
  try {
    const native = (await brain.storedSeedId()) === null;
    // A seed transition ran while this read was in flight: the stale answer is discarded, the seeded flag wins.
    if (((ownSlot(handle, SEED_GENERATION) as number | undefined) ?? 0) !== generationAtStart) return false;
    handle[NATIVE_FLAG] = Promise.resolve(native);
    return native;
  } catch { // silent-read-ok: fail closed: a failed seed-id read treats the store as a seeded copy for this call, so the caller refusals hold; nothing is cached and the next call reads it again.
    return false;
  }
}

/**
 * How a page family opts in to callers. `callerReaders` serves a reader identity and a private-readable grant;
 * `callerRecord` also serves a remote caller's record, and only on an unrestricted brain: the shadow seed does not copy
 * folder rules or the pages' folder-rule stamps, so on a restricted brain the store would show a member a page the
 * primary hides (any caller policy refuses there, `folder_rules_unseeded`). `pageRows` marks a read whose rows are pages:
 * the shadow judges a returned `visibility: private` page as a leak, so a caller with a private-readable grant refuses
 * (`private_grant`) instead of pausing the shadow on a page the grant lets it read.
 */
export interface PagePolicyOpts {
  callerReaders?: boolean;
  callerRecord?: boolean;
  pageRows?: boolean;
  /**
   * No seed has written to this store, so it holds its own folder rules, stamps and pages: the two shadow-safety
   * refusals below guard only a seeded copy (the swap seed copies neither folder rules nor the pages' folder-rule
   * stamps, so a copy would show a member a page its primary hides). A native store is its own primary, and the
   * caller's record is read from its own rulebook, so the record tier serves it.
   */
  nativeStore?: boolean;
}

/** The opt-in of the shadow-compared page reads (getPage, listPages): readers, records, and page rows. */
export const PAGE_ROWS_CALLER: PagePolicyOpts = { callerReaders: true, callerRecord: true, pageRows: true };
/** The opt-in of the shadow-compared reads that return no page rows (links, timeline, keyword counts). */
export const CALLER_RECORD: PagePolicyOpts = { callerReaders: true, callerRecord: true };

/**
 * The store policy for a page read (`pageReadFilter`'s `excludePrivate`), or undefined when the read does not ask for
 * it. The read's page alias is `p`; a caller whose `privatePagesFilterForCaller('p')` is not the no-caller one refuses.
 */
export async function storePagePolicy(
  brain: StoreBrain | null | undefined,
  member: string,
  excludePrivate: unknown,
  opts: PagePolicyOpts = {},
): Promise<StorePrivacyPolicy | undefined> {
  if (!excludePrivate) return undefined;
  // A member that already resolved the flag through callerTiers passes it in; the ones that never do resolve it here.
  return storePageTextPolicy(member, () => privatePagesFilterForCaller('p'), {
    ...opts,
    ...(opts.nativeStore === undefined && brain ? { nativeStore: await storeNativeCached(brain) } : {}),
  });
}

/**
 * The policy of `getVersions`: it extends the live page policy with the snapshot's own readers and privacy fields.
 * The store's version read models that fuller predicate through `VersionsOptions.exclude_private`; a caller is served
 * only when its rendered SQL matches one of the same caller forms as a page read.
 */
export async function storeVersionPolicy(
  brain: StoreBrain | null | undefined,
  member: string,
  excludePrivate: unknown,
  opts: PagePolicyOpts = {},
): Promise<StorePrivacyPolicy | undefined> {
  if (!excludePrivate) return undefined;
  const policy = storePageTextPolicy(member, versionPrivacySql, {
    ...opts,
    ...(opts.nativeStore === undefined && brain ? { nativeStore: await storeNativeCached(brain) } : {}),
  }, versionPrivacySql);
  // The live-page portion may omit privacy for an owner with hidePrivate off, but the version's successor-reason
  // predicate still applies snapshot aliases. Keep this independent of the live policy's entityPrivacy flag.
  return { ...policy, honorAliases: privateSnapshotFilterFragment('pv').includes(privacyAliasSql('pv')) };
}

/** The store page policy a retirement hop applies: caller, remote-floor, member-access, or no policy. */
export async function retirementHopPolicy(brain: StoreBrain | null | undefined, privacy: RetirementPrivacy, member = 'readRetirementHop'): Promise<StorePrivacyPolicy | undefined> {
  if (privacy === 'none') return undefined;
  if (privacy === 'caller') return storePageTextPolicy(member, () => privatePagesFilterForCaller('p'), { callerReaders: true, ...(brain ? { nativeStore: await storeNativeCached(brain) } : {}) });
  if (privacy === 'floor') {
    // The floor lets no caller's readers, grant or folder rules count a page, and under a caller record it reads the
    // record's coverage snapshot: match it against the floor's own rendering, then judge with the record's coverage and
    // none of its readers, grant or rules (as part8-83.ts readSourcesNotReadable does). A labelled-only caller refuses.
    const matched = storePageTextPolicy(member, () => remoteReadFloorSql('p'),
      { callerReaders: true, callerRecord: true, ...(brain ? { nativeStore: await storeNativeCached(brain) } : {}) }, () => privatePagesFilterFragment('p'));
    return 'identity' in matched ? { ...matched, identity: [], privateReadableSources: [], satisfiedRuleIds: undefined, audience: undefined } : matched;
  }
  const text = callerAccessAllowedSql('p');
  const baseline = withoutCallerAccess(() => callerAccessAllowedSql('p'));
  if (text === baseline) return { honorAliases: false, entityPrivacy: false, ownerOnly: ownerOnlyOf(member, baseline, 'p') };
  const access = currentCallerAccess();
  // The same seeded-copy refusal the policy tiers make: an access-only caller whose store is a copy has its
  // evaluator fail closed by name instead of judging the copy's empty rulebook, and a missing handle fails closed
  // with the same refusal (it cannot be proven native). A stamped shadow store still refuses here for a restricted
  // caller record (M4); the callerless member-access hop ignores the stamp by its own gate in cli-entities.ts.
  if (!brain || (access.restricted !== false && (await storeNativeCached(brain)) !== true)) {
    refuseMember(member, 'excludePrivate for a caller on a restricted brain: the store holds no folder rules', 'folder_rules_unseeded');
  }
  const readers = { identity: [...access.identity], privateReadableSources: [...access.privateReadableSources] };
  // The access-only canonical keeps the record's remote policy and its restricted flag (readSchemaVersion picks the
  // owner-only form), so a caller whose record carries either renders the form the canonical judges by.
  const canonical = withoutCallerAccess(() => withCallerAccess({ ...readers, hidePrivate: true, restricted: access.restricted, ...(access.remotePolicy ? { remotePolicy: access.remotePolicy } : {}) }, () => callerAccessAllowedSql('p')));
  if (text === canonical) {
    // A captured record judges by its own coverage snapshot (callerRecord); an unrestricted one renders the short
    // form the store judges with `open`.
    return {
      honorAliases: false, entityPrivacy: false, ownerOnly: ownerOnlyOf(member, canonical, 'p'), ...readers,
      ...(callerAccessRecord() !== null ? { callerRecord: true } : {}),
      ...(access.restricted === false ? { open: true } : {}),
    };
  }
  refuseMember(member, 'a caller whose member pages, grants or lineage widen the member-access policy');
}

/**
 * The store page policy for a read whose page fragment over `p` is `rendered` in the current context: the caller's
 * page policy, or the remote read floor (`remoteReadFloorSql('p')`, which with no labelled-only caller is the
 * no-caller page policy). A family that opts in with `callerReaders` also serves the caller's reader identities and
 * private-readable sources when the fragment is the canonical one for them. Any other fragment refuses.
 * `policyRender` is the fragment the canonical forms render when it is not the page policy over `p` (getVersions').
 */
export function storePageTextPolicy(
  member: string,
  rendered: () => string,
  opts: PagePolicyOpts = {},
  policyRender: (() => string) | undefined = undefined,
): StorePrivacyPolicy {
  const text = normalizeConceptInputs(rendered());
  // The callerless page baselines, as FACT_FORMS loops them: the caller form, and the plain fragment the world read
  // and the remote floor render (they differ only when an operator relaxes remote privacy, which drops the caller
  // form's privacy conjunct: the fragment still judges the page's own visibility, so the world read answers under
  // both relax settings instead of refusing). Both forms sit behind the same seeded-copy / comparison-stamp rule:
  // the gate runs in refuseUnmodelledLineage, after each member's owner-only guard, never here.
  for (const form of policyRender ? [policyRender] : PAGE_BASELINES) {
    const baseline = withoutCallerAccess(() => form('p'));
    if (text === normalizeConceptInputs(baseline)) return pagePolicyFlags(member, baseline);
  }
  const canonicalPolicy = policyRender ?? (() => privatePagesFilterForCaller('p'));
  if (opts.callerReaders) {
    const access = currentCallerAccess();
    // The native-store flag: the store that executes the read resolved it (storeNativeCached, one read per store).
    // Unset (a hand-built record, a member the tier never reached) fails closed with the same refusal.
    const nativeStore = opts.nativeStore;
    if (opts.callerReaders && access.restricted !== false && nativeStore !== true) {
      // Checked before the reader-only form too: that form would drop a record's coverage snapshot, and a seeded copy
      // of a restricted brain holds no folder rules to judge any caller by (the reader-only members a caller record
      // does not reach, which no callerTiers passed in here, fail closed with it).
      refuseMember(member, 'excludePrivate for a caller on a restricted brain: the store holds no folder rules', 'folder_rules_unseeded');
    }
    if (opts.pageRows && access.privateReadableSources.length > 0 && nativeStore !== true) {
      refuseMember(member, 'excludePrivate for a caller with a private-readable grant: the shadow reads its private pages as a leak', 'private_grant');
    }
    const readers = { identity: [...access.identity], privateReadableSources: [...access.privateReadableSources] };
    // A remote caller's record (remoteCallerAccess) is tried before the reader-only form: with no satisfied rule and
    // no covered prefix the two render the same text, and the record is what the SQL judges, so the store must judge
    // the record too (its own folders and coverage, not the live rulebook). Its reader identity, grant, folder rules
    // and pending prefixes, in the short member-access form of an unrestricted brain and the full form of a
    // restricted one (the readers, folder rules, coverage and origin walk the record names), and the same two forms
    // for an audience of several entries (the store judges every entry and the intersection of their folder rules).
    // The reference keeps the record's remote policy, whose schema version picks the owner-only and concept-input
    // forms (readSchemaVersion), so a shadow child with no engine scope renders the same forms as the request did.
    if (opts.callerRecord && callerStoreRecord(access)) {
      const folders = {
        satisfiedRuleIds: [...access.satisfiedRuleIds],
        folderCoverage: access.folderCoverage.map(c => ({ source_id: c.source_id, prefix: c.prefix })),
      };
      const remotePolicy = access.remotePolicy ? { remotePolicy: access.remotePolicy } : {};
      const entries = [...access.audienceIdentities];
      const audience = entries.length > 1 ? { identity: [] as string[], audienceIdentities: entries } : {};
      for (const restricted of [false, true] as const) {
        for (const extra of [{}, audience] as const) {
          if ('audienceIdentities' in extra && entries.length < 2) continue;
          const record = withoutCallerAccess(() => withCallerAccess(
            { ...readers, ...folders, ...extra, hidePrivate: true, restricted, ...remotePolicy },
            canonicalPolicy));
          if (text === normalizeConceptInputs(record)) {
            return {
              ...pagePolicyFlags(member, record), ...readers, callerRecord: true,
              ...(entries.length > 1 ? { audience: entries } : {}),
              ...(folders.satisfiedRuleIds.length ? { satisfiedRuleIds: folders.satisfiedRuleIds } : {}),
              ...(folders.folderCoverage.length ? { folderCoverage: folders.folderCoverage } : {}),
              ...(restricted ? {} : { open: true }),
            };
          }
        }
      }
    }
    // The reader-only canonical keeps the record's remote policy and its restricted flag (whose schema version picks
    // the owner-only and concept-input forms): the request's record carries both, so the canonical must render the
    // same forms or no reader-only caller with a remote policy would ever match, and an unrestricted record's short
    // form must match its own rendering too.
    const canonical = withoutCallerAccess(() =>
      withCallerAccess({ ...readers, hidePrivate: true, restricted: access.restricted, ...(access.remotePolicy ? { remotePolicy: access.remotePolicy } : {}) }, canonicalPolicy));
    if (text === normalizeConceptInputs(canonical)) {
      // A captured record judges by its own coverage snapshot (callerRecord), and an unrestricted one renders the
      // short form the store judges with `open`.
      return {
        ...pagePolicyFlags(member, canonical), ...readers,
        ...(callerAccessRecord() !== null ? { callerRecord: true } : {}),
        ...(access.restricted === false ? { open: true } : {}),
      };
    }
  }
  refuseMember(member, 'excludePrivate for a caller whose member pages, grants or lineage widen the policy');
}

/**
 * Refuses a read under the lineage form of the owner-only rule when the store cannot judge it the way the SQL does.
 * A global `('*', 'unguarded')` or `('*', 'row_security')` mark (copied by the shadow seed) makes the SQL read every
 * derived row and synthesized concept or question as owner-only, which the store does not do (`owner_only_closed`).
 * `rowLineage` reads also need each row's own recorded inputs (timeline rows), which the store keeps for no row, so
 * they serve only a brain that never held owner-only data (`owner_only_lineage`). The closed form hides every page
 * while the guard is on, the store included, so it needs neither. The state is one read before the member's own read:
 * a mark or owner-only source added between the two can only make the primary hide more, a diff, never a false match.
 */
/**
 * The seeded-copy half of refuseUnmodelledLineage's gate, factored out so the empty-input early returns
 * (keyword count, keyword search, an empty access list) can run it alone: a policy-scoped read on a store that is
 * not native holds no folder rules or stamps to judge by (the seed copies no access_rules rows), so the copy must
 * never serve what the primary hides, and it fails closed by name. The shadow runner's comparison-only stamp is
 * the one exemption (the shadow child's answers are comparison records, never answers a user sees). Only this
 * half runs for an empty input: the owner-only lineage refusals stay with the non-empty path, so a native store
 * answers 0 and [] byte-identically to SQL even under a closed owner-only mark.
 */
export async function refuseSeededCopyRead(brain: StoreBrain | null | undefined, member: string, policy: StorePrivacyPolicy | undefined): Promise<void> {
  if (policy !== undefined && (!brain || (!comparisonOnlyStore(brain) && (await storeNativeCached(brain)) !== true))) {
    refuseMember(member, 'excludePrivate for a caller on a restricted brain: the store holds no folder rules', 'folder_rules_unseeded');
  }
}

/**
 * The gate of a read that judges pages by their folder rules or pending prefixes with no caller policy of its own
 * (isFolderRestricted, the held-access state, the entity hints, the open-twin scan): a seeded copy holds no folder
 * rules or stamps (the swap seed copies neither), so its answers would call a restricted page open. Only a native
 * store serves; a missing handle cannot be proven native and fails closed with the same refusal.
 */
export async function refuseSeededFolderRules(brain: StoreBrain | null | undefined, member: string): Promise<void> {
  if (brain && await storeNativeCached(brain)) return;
  refuseMember(member, 'the folder rules of a seeded copy: the seed copies no rules or stamps', 'folder_rules_unseeded');
}

export async function refuseUnmodelledLineage(
  brain: StoreBrain | null | undefined,
  member: string,
  policy: StorePrivacyPolicy | undefined,
  opts: { slug?: string; rowLineage?: boolean } = {},
): Promise<void> {
  // A nullish handle cannot be proven native, so a policy-scoped read on it fails closed by name here, before the
  // owner-only mark read: a TypeError from brain.ownerOnlyMarkState() would close the read by crash instead of by
  // a refusal a caller can act on (carbon NIT 1).
  if (!brain) {
    if (policy !== undefined) {
      refuseMember(member, 'excludePrivate for a caller on a restricted brain: the store holds no folder rules', 'folder_rules_unseeded');
    }
    return;
  }
  if (policy?.ownerOnly === 'lineage') {
    const state: { closed?: boolean; rowSecurity?: boolean; held?: boolean; mirrorGap?: string | null } =
      await storeCall({ member, slug: opts.slug }, () => brain.ownerOnlyMarkState());
    // A copy an older seed wrote reports closed and held because it cannot know, not because of a mark: the store's own
    // read would refuse it with `shadow_reseed_required`, so this refusal names that code and the way out too.
    if (typeof state.mirrorGap === 'string') throw reseedRequired(member, state.mirrorGap);
    if (state.closed !== false || state.rowSecurity !== false) {
      refuseMember(member, 'excludePrivate while a global owner-only mark closes lineage: the store does not read lineage closed', 'owner_only_closed');
    }
    if (opts.rowLineage && state.held !== false) {
      refuseMember(member, 'excludePrivate on a brain that holds owner-only data: the store keeps no timeline-row lineage', 'owner_only_lineage');
    }
  }
  // The seeded-copy gate, after the owner-only refusals (a marked store still refuses under its own name first).
  await refuseSeededCopyRead(brain, member, policy);
}

/** The refusal the store gives a function-form read of a copy whose seed did not copy the owner-only marks (owner_only.rs `reseed_required`). */
function reseedRequired(member: string, found: string): Error {
  return Object.assign(new Error(
    `shadow_reseed_required: this shadow copy cannot answer a non-owner ${member} read. Its owner-only mirror marker is ${found}, `
    + 'not the one this build writes: the seed that wrote it did not copy the owner-only marks, so the copy cannot tell which rows the '
    + 'primary hides. Nothing was read or changed. See rust/docs/store/seed.md#shadow_reseed_required. Ask the brain owner to '
    + 'confirm an authoritative primary and approve replacing this shadow copy, then follow the documented shadow reseed steps; '
    + 'do not delete an authoritative Rust brain.'), { code: 'shadow_reseed_required' });
}

/**
 * Whether `access` is a plain non-owner caller record the store models (privacy.rs `caller_record`): no owner read, no
 * audience, no actor, no lineage or labelled-only grant, privacy not relaxed. Any other record refuses.
 */
function callerStoreRecord(access: ReturnType<typeof currentCallerAccess>): boolean {
  return !access.owner && !access.lineage && !access.labelledOnly && !access.ownerReadsRestricted && access.hidePrivate
    && access.audienceKindMembers.length === 0 && access.actor === null;
}

/** The process-setting and owner-only flags of a rendered page policy over `p`. */
export function pagePolicyFlags(member: string, sql: string): StorePrivacyPolicy {
  return {
    honorAliases: sql.includes(privacyAliasSql('p')),
    entityPrivacy: sql.includes(privateSnapshotFilterFragment('p')),
    ownerOnly: ownerOnlyOf(member, sql, 'p'),
  };
}

/**
 * Every key hybridSearch's option bag carries that does not decide which pages a marker read may see: the search's own
 * settings, callbacks and internal flags, and `takesHoldersAllowList`, which only the takes reads honour. hybridSearch
 * hands the page-marker reads (stampContentFlags, stampUnverifiedExtractions) and the ranking reads
 * (getBacklinkCounts, getAdjacencyBoosts, supersedingPageSlugs) that whole bag as their policy, and PGLite
 * reads only the page policy out of it (src/core/search/read-policy-sql.ts), so these change nothing here. The list is
 * checked against the two option types below: a new key in either one fails the type check until it is listed.
 */
export const HYBRID_BAG_KEYS = [
  'expansion', 'anyWordFill', 'decide', 'aliasTokenHop', 'onRelationalMeta', 'mode', 'expandFn', 'expansionVariantBudget',
  'keywordArmConfidenceFloor', 'metadataBoostGate', 'rerankGate', 'pageRankCut', 'explainTarget', 'explain', 'rrfK', 'dedupOpts',
  'onMeta', 'onRerankPool', '_queryEmbedDeadline', '_queryPrefix', '_embeddingOptedOut', '_timings', 'queryEmbedFn',
  'onQueryEmbedding', '_telemetryCacheStatus', '_searchModeInput', 'limit', 'offset', 'onVectorPoolMeta', 'vectorLegacyGuard',
  'hnswIterativeScan', 'cjkKeyword', 'onKeywordIncomplete', 'adaptiveReturn', 'autocut', 'type', 'types', 'where',
  'exclude_slugs', 'exclude_slug_prefixes', 'source_boosts', 'include_slug_prefixes', 'detail', 'language', 'symbolKind',
  'nearSymbol', 'walkDepth', 'orFallback', 'orFill', 'recallProbes', 'keywordTimeoutCache', 'rankQuery', 'keywordPhrase', 'embeddingColumn',
  'afterDate', 'afterDateInclusive', 'beforeDate', 'beforeDateInclusive', 'recencyBoost', 'salience', 'recency', 'since',
  'until', 'tokenBudget', 'useCache', 'intentWeighting', 'reranker', 'floorRatio', 'crossModal', 'graph_signals',
  'relationalRetrieval', 'relationalRetrievalDepth', 'relationalRerankPin', 'relationalPlanner', 'relationalOrientOneHop',
  'relationalChainSlots', 'takesHoldersAllowList', 'applyBacklinks', 'decayMap', 'fallback', 'graphSignalsEnabled',
  'onGraphMeta', 'onScoreDistribution', 'query', 'titleBoost', 'skipMetadataBoosts',
] as const;
type BagKey = Exclude<keyof HybridSearchOpts | keyof PostFusionOpts, keyof PageReadScope>;
// Both directions: every listed key is a key of the bag, and every key of the bag that is not a page policy key is listed.
const HYBRID_BAG_KEYS_CHECKED: readonly BagKey[] = HYBRID_BAG_KEYS;
const HYBRID_BAG_KEYS_COMPLETE: [Exclude<BagKey, (typeof HYBRID_BAG_KEYS)[number]>] extends [never] ? true : never = true;
void HYBRID_BAG_KEYS_CHECKED;
void HYBRID_BAG_KEYS_COMPLETE;
