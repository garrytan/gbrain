/**
 * The Rust store adapters for more reads a C1 brain reaches: page aliases and titles, row trust, guest sources, live
 * chunks by id, the fence overlay, source state, worktree bindings and shared skill-pack roots, the write visibility
 * probe, and the persistence journal's segmented-gate evidence and topology changes. The native store and N-API
 * members were already here; these adapters expose them. Carried by hand from the store members of the earlier part
 * 8 branch (914f9cfd1b).
 *
 * Export only BrainEngine members from this file, each a `StoreMember` named after the member it serves: index.ts
 * spreads the whole module into STORE_MEMBERS, so every export is served. Helpers stay unexported.
 */
import type { BrainEngine } from '../../engine.ts';
import type * as ContradictionsCycleSql from '../../engine-sql/contradictions-cycle.ts';
import type { WorktreeBinding, SharedSkillPackRoot } from '../../engine-sql/write-misc.ts';
import type { WriteVisibilityProbe } from '../../engine-sql/page-visibility.ts';
import type { FenceOverlayRow } from '../../engine-sql/cli-reads-ops.ts';
import { segmentedGateEvidenceRow } from '../../engine-sql/writer-versions.ts';
import { requiresSafeChunks } from '../../search/safe-chunks.ts';
import { readPolicyFragment, withCallerAccess } from '../../search/private-visibility.ts';
import { TrustFloorError } from '../../engine-errors.ts';
import type { TrustTier } from '../../trust/tier.ts';
import type { PageReadPolicy } from '../../types.ts';
import { refuseUnmodelledLineage, storeNativeCached, storePagePolicy, storePageTextPolicy, type StorePrivacyPolicy } from './private-provenance.ts';
import { refuseMember, storeCall, takeOptions, type StoreMember } from './common.ts';
import { heldCaller, packOf } from './c1-carry-common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** Every alias row of the listed slugs in the listed sources, by source, slug, alias, then origin. */
export const readPageAliasRows: Member<'readPageAliasRows'> = async (brain, sourceIds, slugs) => {
  if (!sourceIds.length || !slugs.length) return [];
  return storeCall({ member: 'readPageAliasRows' }, () => brain.readPageAliasRows([...sourceIds], [...slugs]));
};

/** The title of the page at `(sourceId, slug)`, soft-deleted pages included; null with no page. */
export const readPageTitle: Member<'readPageTitle'> = (brain, sourceId, slug) =>
  storeCall({ member: 'readPageTitle', slug, sourceId }, () => brain.readPageTitle(sourceId, slug));

/** Timeline, fact and take rows read the tier, origin, activation flag and contested reference their writes stamped. */
export const readRowTrustRows: Member<'readRowTrustRows'> = (brain, lookup) =>
  storeCall({ member: 'readRowTrustRows' }, () => brain.readRowTrustRows({ table: lookup.table, ids: [...lookup.ids] }));

/** The guest sources among `sourceIds`. */
export const listGuestSourceIds: Member<'listGuestSourceIds'> = async (brain, sourceIds) =>
  sourceIds.length === 0 ? [] : storeCall({ member: 'listGuestSourceIds' }, () => brain.listGuestSourceIds([...sourceIds]));

/** The live chunks among `ids` under the page read policy; `pageReadFilter` never reads the holder allow-list. */
export const listLiveChunksByIds: StoreMember<
  [ids: number[], policy: PageReadPolicy, floor: TrustTier | undefined], ContradictionsCycleSql.LiveChunkRow[]
> = async (brain, ids, policy, floor) => {
  const o = takeOptions('listLiveChunksByIds', policy,
    ['sourceId', 'sourceIds', 'excludePrivate', 'requireSafeChunks', 'minTrust', 'suppressFlagged'], ['takesHoldersAllowList']);
  for (const id of ids) {
    if (!Number.isSafeInteger(id) || Math.abs(id) > 2 ** 31 - 1) refuseMember('listLiveChunksByIds', 'an id that is not a 32-bit integer');
  }
  const minTrust = floor || o.minTrust;
  if (minTrust && typeof minTrust !== 'string') throw new TrustFloorError(minTrust);
  const excludePrivate = await storePagePolicy(brain, 'listLiveChunksByIds', o.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, 'listLiveChunksByIds', excludePrivate as StorePrivacyPolicy | undefined);
  const input = {
    ids: [...ids],
    scope: {
      sourceId: o.sourceId, sourceIds: o.sourceIds,
      excludePrivate: excludePrivate ?? null,
      minTrust: (minTrust as string | undefined) || null, suppressFlagged: o.suppressFlagged === true,
    },
    requireSafeChunks: requiresSafeChunks(o as PageReadPolicy),
  };
  const rows: ContradictionsCycleSql.LiveChunkRow[] = await storeCall({ member: 'listLiveChunksByIds' }, () => brain.listLiveChunksByIds(input));
  return rows.map(r => ({ ...r, id: Number(r.id), page_id: Number(r.page_id) }));
};

/**
 * The fence overlay's read of one page, one row per incoming row in incoming order. With `hideHeld`, `narrower` is
 * listHeldFenceCells' rule for an uncut claim, with the caller's member page and private-facts grant.
 */
export const readFenceOverlayRows: Member<'readFenceOverlayRows'> = async (brain, page, incoming, opts) => {
  if (!incoming.length) return [];
  const caller = opts.hideHeld ? await heldCaller(brain, 'readFenceOverlayRows') : {};
  const rows = await storeCall({ member: 'readFenceOverlayRows', slug: page.slug, sourceId: page.sourceId },
    () => brain.readFenceOverlayRows({ sourceId: page.sourceId, slug: page.slug, incoming, hideHeld: opts.hideHeld === true, ...caller })) as FenceOverlayRow[];
  return rows.map(row => ({ ...row, row_num: Number(row.row_num) }));
};

/**
 * The source's incarnation, archived flag, local path and config, or null. `lock: 'share'` asks the SQL engines to hold
 * the row FOR SHARE; the store runs one write transaction at a time, so the option changes nothing here.
 */
export const readSourceState: Member<'readSourceState'> = (brain, sourceId) =>
  storeCall({ member: 'readSourceState', sourceId }, () => brain.readSourceState(sourceId));

/** The source's binding as host `hostId` sees it, with the columns and text forms the SQL engines read. */
export const getWorktreeBinding: Member<'getWorktreeBinding'> = (brain, sourceId, hostId) =>
  storeCall({ member: 'getWorktreeBinding', sourceId }, () => brain.getWorktreeBinding(sourceId, hostId));

/**
 * Each source's pack at the source's current incarnation, archived sources included, in source id order. The roots
 * come from the source's binding as host `hostId` sees it, null when the binding is of another incarnation.
 */
export const listSharedSkillPackRoots: Member<'listSharedSkillPackRoots'> = async (brain, hostId) => {
  const sources = await storeCall({ member: 'listSharedSkillPackRoots' }, () => brain.listDoctorSources()) as Array<{ id: string; local_path: string | null; incarnation: string }>;
  const roots: SharedSkillPackRoot[] = [];
  for (const s of [...sources].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    if (!await packOf(brain, 'listSharedSkillPackRoots', s.id, s.incarnation)) continue;
    const binding = await storeCall({ member: 'listSharedSkillPackRoots', sourceId: s.id }, () => brain.getWorktreeBinding(s.id, hostId)) as WorktreeBinding | null;
    const bound = binding !== null && binding.source_incarnation === s.incarnation;
    roots.push({ source_id: s.id, source_incarnation: s.incarnation, source_root: s.local_path,
      worktree_root: bound ? binding.local_path : null, relative_path: bound ? binding.relative_path : null });
  }
  return roots;
};

/**
 * The probe's page policy is the empty-identity policy with privacy (`readPolicyFragment(p, [], true)`), whoever the
 * caller is, rendered with the identity and grant emptied.
 */
export const readWriteVisibilityProbe: Member<'readWriteVisibilityProbe'> = async (brain, sourceId, slug) => {
  const nativeStore = await storeNativeCached(brain);
  const policy = withCallerAccess({ restricted: true, identity: [], privateReadableSources: [] }, () =>
    storePageTextPolicy('readWriteVisibilityProbe', () => readPolicyFragment('p', [], true), { callerReaders: true, nativeStore }));
  return await storeCall({ member: 'readWriteVisibilityProbe', slug, sourceId }, () =>
    brain.readWriteVisibilityProbe(sourceId, slug, policy)) as WriteVisibilityProbe;
};

/** The segmented-storage gate's evidence rows over the last `days` days. */
export const readSegmentedGateEvidence: Member<'readSegmentedGateEvidence'> = async (brain, days) =>
  ((await storeCall({ member: 'readSegmentedGateEvidence' }, () => brain.readSegmentedGateEvidence(days))) as Parameters<typeof segmentedGateEvidenceRow>[0][]).map(segmentedGateEvidenceRow);

/** The first of `requestIds` a lifecycle change of local writer `principalId` used, as `[{ request_id }]`, or []. */
export const findTopologyChanges: Member<'findTopologyChanges'> = (brain, principalId, requestIds) =>
  storeCall({ member: 'findTopologyChanges' }, () => brain.findTopologyChanges(principalId, [...requestIds]));
