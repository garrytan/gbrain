/**
 * The Rust store adapters for the reads and seals a C1 brain reaches on import, search, get and recall: the
 * case-sensitive alias rows, the notifier coverage probe, the unsealed-page probe, the cycle lock rows, the
 * owner-only trigger state, the import seal, the extracted-events probe and the held fence cells. The native store
 * and N-API members were already here; these adapters expose them. Carried by hand from the store members of the
 * earlier part 8 branch (914f9cfd1b).
 *
 * Export only BrainEngine members from this file, each a `StoreMember` named after the member it serves: index.ts
 * spreads the whole module into STORE_MEMBERS, so every export is served. Helpers stay unexported.
 */
import type { CycleLockFilter, CycleLockRow } from '../../engine.ts';
import type { CaseSensitiveAliasRow } from '../../engine-sql/alias-fanout-reads.ts';
import type { UnsealedPageScope } from '../../engine-sql/chunk-reads.ts';
import type { HeldFenceCellKey, HeldFenceCellRow } from '../../engine-sql/cli-reads-ops.ts';
import type { ImportedPageSeal } from '../../engine-sql/write-guards.ts';
import type { OwnerOnlyTriggerState } from '../../access/owner-only-marks.ts';
import type { CrossEntityCandidateRow, CrossEntityExactQuery, CrossEntitySemanticQuery, FactEmbeddingForDuplicateRow } from '../../engine-sql/cross-entity-duplicate.ts';
import { TrustFloorError } from '../../engine-errors.ts';
import { normalizeSlugPrefix } from '../../ops/context.ts';
import { isTrustTier } from '../../trust/tier.ts';
import { withDates } from '../store-codec.ts';
import { privateFactFilterForReader, privateProvenanceFilterFragment, remoteProvenanceFloorSql } from '../../search/private-visibility.ts';
import { refuseUnmodelledLineage, storePagePolicy, storePrivacyPolicy, type StorePrivacyPolicy } from './private-provenance.ts';
import { refuseMember, storeCall, takeOptions, type StoreMember } from './common.ts';
import { heldCaller } from './c1-carry-common.ts';
import type { StoreBrain } from '../store.ts';

/** The case-sensitive alias rows of the aliases in the sources, by source, slug, alias. */
export const resolveCaseSensitiveAliases: StoreMember<[aliasNorms: readonly string[], sourceIds: readonly string[]], CaseSensitiveAliasRow[]> =
  async (brain, aliasNorms, sourceIds) => {
    if (!aliasNorms.length || !sourceIds.length) return [];
    return storeCall({ member: 'resolveCaseSensitiveAliases' }, () => brain.resolveCaseSensitiveAliases([...aliasNorms], [...sourceIds]));
  };

/** Whether some source has a coverage record. */
export const hasNotifierCoverage: StoreMember<[], boolean> = (brain) =>
  storeCall({ member: 'hasNotifierCoverage' }, () => brain.hasNotifierCoverage());

/**
 * Search's safe-index probe: a live page in scope below the chunker-version fence, under the type list and the
 * hard-excluded slug prefixes. `pageReadFilter` reads no `allSources` or safe-chunk key, so neither does the store.
 */
export const hasUnsealedPages: StoreMember<[scope: UnsealedPageScope], boolean> = async (brain, scope) => {
  const o = takeOptions('hasUnsealedPages', scope,
    ['sourceId', 'sourceIds', 'excludePrivate', 'minTrust', 'suppressFlagged', 'types', 'excludeSlugPrefixes'],
    ['allSources', 'requireSafeChunks', 'takesHoldersAllowList']) as UnsealedPageScope;
  // `sourceIds: []` names no source: the SQL engines answer false before they read anything else.
  if (Array.isArray(o.sourceIds) && o.sourceIds.length === 0) return false;
  if (o.minTrust && typeof o.minTrust !== 'string') throw new TrustFloorError(o.minTrust);
  const excludePrivate = await storePagePolicy(brain, 'hasUnsealedPages', o.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, 'hasUnsealedPages', excludePrivate as StorePrivacyPolicy | undefined);
  const input = {
    scope: {
      sourceId: o.sourceId, sourceIds: o.sourceIds,
      excludePrivate: excludePrivate ?? null,
      minTrust: o.minTrust || null, suppressFlagged: o.suppressFlagged === true,
    },
    types: o.types ?? null,
    excludeSlugPrefixes: o.excludeSlugPrefixes ?? [],
  };
  return !!(await storeCall({ member: 'hasUnsealedPages' }, () => brain.hasUnsealedPages(input)));
};

const LOCK_DATES = ['acquired_at', 'ttl_expires_at', 'last_refreshed_at', 'db_now'] as const;

/** The lease rows `filter` names (by id, by ids, the stale ones, or all), with their timestamps as dates. */
export const readCycleLocks: StoreMember<[filter: CycleLockFilter], CycleLockRow[]> = async (brain, filter) => {
  const rows: CycleLockRow[] = await storeCall({ member: 'readCycleLocks' }, () => brain.readCycleLocks(filter));
  return rows.map(r => withDates(r, LOCK_DATES));
};

/**
 * The owner-only trigger state. The store has no SQL triggers (every delete path marks in code), so none is missing
 * and `ensure` has nothing to create; it has no row-level security or database logins, and its marks need no held
 * flag. It reports its closed, row-security and held marks and its closed logins. `role` is the role PGLite reports.
 */
export const ownerOnlyMarkTriggers: StoreMember<[opts?: { ensure?: boolean; installing?: boolean }], OwnerOnlyTriggerState> =
  async brain => {
    const state = await storeCall({ member: 'ownerOnlyMarkTriggers' }, () => brain.ownerOnlyMarkState()) as
      { closed: boolean; rowSecurity: boolean; held: boolean; closedLogins: OwnerOnlyTriggerState['closedLogins'] };
    return { missing: [], role: 'postgres', closed: state.closed, rowSecurity: state.rowSecurity, held: state.held,
      unflagged: false, deniedLogins: [], closedLogins: state.closedLogins };
  };

/** An import's closing seal: the chunker version always, the text seal when the page is at `seal.revision`. */
export const sealImportedPage: StoreMember<[slug: string, seal: ImportedPageSeal], { id: number } | null> = async (brain, slug, seal) => {
  const row = await storeCall({ member: 'sealImportedPage', slug, sourceId: seal.sourceId }, () => brain.sealImportedPage(slug, {
    sourceId: seal.sourceId, revision: seal.revision ?? null, timelineText: seal.timelineText, chunkerVersion: seal.chunkerVersion,
  })) as { id: number } | null;
  return row && { id: Number(row.id) };
};

/** An extracted chronicle row of the page carries event hashes (rust/docs/store/chronicle-ledger.md). */
export const hasExtractedEvents: StoreMember<[sourceId: string, pageId: number], boolean> = (brain, sourceId, pageId) =>
  storeCall({ member: 'hasExtractedEvents', sourceId }, () => brain.hasExtractedEvents(sourceId, pageId));

/** The fence cells among `keys` held from the current world-only fact reader, one row per distinct held cell. */
export const listHeldFenceCells: StoreMember<[keys: readonly HeldFenceCellKey[]], HeldFenceCellRow[]> = async (brain, keys) => {
  if (!keys.length) return [];
  const input = { keys, ...(await heldCaller(brain, 'listHeldFenceCells')) };
  const rows = await storeCall({ member: 'listHeldFenceCells' }, () => brain.listHeldFenceCells(input)) as HeldFenceCellRow[];
  return rows.map((row) => ({ ...row, row_num: Number(row.row_num) }));
};

/**
 * The exact candidates of `remember`'s cross-entity duplicate notice (engine-sql/cross-entity-duplicate.ts), from the
 * store's facts (rust/crates/gbrain-store/src/facts/cross_entity.rs `list_cross_entity_exact_candidates`), newest id
 * first, at most 50. The store serves a local caller's shapes (world or private visibility, a member page, slug
 * prefixes, the read eligibility) and a remote caller with no member page (stdio MCP `remember`): buildVisibilityClause's
 * remote arm is world facts only under privateFactFilterForReader (`excludePrivate`, the caller's fact policy, as
 * matchSavedFacts judges it). Its remote provenance floor adds no row: for a caller the store models, the reader
 * filter is `(<the floor's provenance part> AND <entity part><the floor's labelled-only part>)`, which
 * floorImpliedByReader checks on the rendered text first. A remote member-page save (member admission and the
 * private-entity filter), a floor the reader filter does not imply (the brain owner's read) and a caller policy the
 * store does not model (storePrivacyPolicy) refuse by name.
 */
export const findCrossEntityExactCandidates: StoreMember<[q: CrossEntityExactQuery], CrossEntityCandidateRow[]> = async (brain, q) => {
  const member = 'findCrossEntityExactCandidates';
  const args = await crossEntityStoreArgs(brain, member, q);
  return candidateRows(await storeCall({ member }, () => brain.listCrossEntityExactCandidates(args)));
};

/** The saved row's stored embedding and model (`read_fact_embedding_for_duplicate`): the row by id in the source while active and not superseded, else null. */
export const readFactEmbeddingForDuplicate: StoreMember<[sourceId: string, savedId: number], FactEmbeddingForDuplicateRow | null> = (brain, sourceId, savedId) =>
  storeCall({ member: 'readFactEmbeddingForDuplicate' }, () => brain.readFactEmbeddingForDuplicate(sourceId, savedId));

/**
 * The near-identical candidates of the notice (`list_cross_entity_exact_candidates` in semantic mode): the exact
 * read's caller shapes and refusals, over rows whose stored embedding is comparable to the saved one, nearest first
 * (the store's halfvec cosine distance), at most 20, each with its embedding.
 */
export const findCrossEntitySemanticCandidates: StoreMember<[q: CrossEntitySemanticQuery], CrossEntityCandidateRow[]> = async (brain, q) => {
  const member = 'findCrossEntitySemanticCandidates';
  const args = await crossEntityStoreArgs(brain, member, q);
  const semantic = { model: q.embeddingModel, embedding: `[${Array.from(q.embedding).join(',')}]` };
  return candidateRows(await storeCall({ member }, () => brain.listCrossEntityExactCandidates({ ...args, semantic })));
};

/** The store args of both candidate reads, after the refusals the module docs above name. */
async function crossEntityStoreArgs(brain: StoreBrain, member: string, q: CrossEntityExactQuery): Promise<Record<string, unknown>> {
  if (q.remote && q.memberPageSlug) refuseMember(member, 'a remote member-page save (member admission, private-entity filter)');
  const floor = q.eligibility?.floor;
  if (floor && !isTrustTier(floor)) throw new TrustFloorError(floor);
  const prefixes = q.slugPrefixes ? q.slugPrefixes.map(normalizeSlugPrefix).filter(p => p !== '') : null;
  if (q.remote && q.excludePrivate && !floorImpliedByReader()) refuseMember(member, 'a remote provenance floor the caller\'s fact policy does not imply');
  const excludePrivate = q.remote ? await storePrivacyPolicy(brain, member, true, () => privateFactFilterForReader('facts'), { callerReaders: true }) : undefined;
  if (excludePrivate) await refuseUnmodelledLineage(brain, member, excludePrivate);
  return {
    sourceId: q.sourceId, savedId: q.savedId, entitySlug: q.entitySlug, fact: q.fact,
    visibility: q.remote ? 'world' : q.visibility,
    memberPageSlug: q.memberPageSlug || null, slugPrefixes: prefixes, minTrust: floor ?? null,
    suppressFlagged: q.eligibility?.suppressFlagged === true, ...(excludePrivate ? { excludePrivate } : {}),
  };
}

/** The store's candidate rows with a numeric id and a `Date` end. */
function candidateRows(rows: Array<CrossEntityCandidateRow & { id: number; valid_until: string | null }>): CrossEntityCandidateRow[] {
  return rows.map(r => ({ ...r, id: Number(r.id), valid_until: r.valid_until === null ? null : new Date(r.valid_until) }));
}

/** Whether the caller's reader filter conjoins both parts of remoteProvenanceFloorSql, so the floor hides no further row. */
function floorImpliedByReader(): boolean {
  const reader = privateFactFilterForReader('facts');
  const plain = privateProvenanceFilterFragment('facts');
  const floorSql = remoteProvenanceFloorSql('facts');
  const labelled = floorSql === plain ? '' : floorSql.slice(plain.length + 1, -1);
  return (floorSql === plain || floorSql === `(${plain}${labelled})`) && reader.startsWith(`(${plain} AND `) && reader.endsWith(`${labelled})`);
}
