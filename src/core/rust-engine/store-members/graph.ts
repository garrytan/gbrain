/**
 * Graph members (BrainEngine traverseGraph, traversePaths, traversePathsDetailed). A walk's temporal policy and page
 * policy (`excludePrivate`) go to the store, which applies them at the seed and on every step edge as engine-sql/links.ts
 * does (gbrain-store links.rs EdgeRules: temporalWalkFilter under the walk's page policy, privatePagesFilterForCaller and
 * privateLinkOriginFilterForCaller), read like getLinks reads them. A temporal field outside EdgeTemporalOpts, a caller
 * policy the store does not model and the keyset page refuse.
 */
import type { TraverseGraphOpts } from '../../engine.ts';
import type { LinkReadScope } from '../../link-validity.ts';
import type { GraphNode, GraphPath, PageReadScope } from '../../types.ts';
import type { StoreBrain } from '../store.ts';
import { refuseMember, storeCall, takeOptions, type StoreMember } from './common.ts';
import { TEMPORAL_FIELDS } from './links.ts';
import { CALLER_RECORD, callerTiers, refuseUnmodelledLineage, storePagePolicy, type StorePrivacyPolicy } from './private-provenance.ts';

type PathOpts = { depth?: number; linkType?: string; direction?: 'in' | 'out' | 'both' };
const PATH_OPTIONS = ['depth', 'linkType', 'direction', 'sourceId', 'sourceIds'] as const;
/** The read-policy fields a walk's SQL does not read (engine-sql/links.ts), as getLinks ignores them. */
const WALK_IGNORED = ['excludePrivate', 'requireSafeChunks', 'takesHoldersAllowList'] as const;

/** The walk's options with its temporal policy and its caller's page policy as the store reads them. */
async function walkScope(brain: StoreBrain, member: string, opts: LinkReadScope | undefined, supported: readonly string[], slug: string): Promise<Record<string, unknown>> {
  if (opts?.temporal && Object.entries(opts.temporal).some(([k, v]) => v !== undefined && !TEMPORAL_FIELDS.includes(k))) refuseMember(member, 'option temporal');
  const scope = takeOptions(member, opts, [...supported, 'temporal'], WALK_IGNORED);
  const excludePrivate = await storePagePolicy(brain, member, opts?.excludePrivate, await callerTiers(brain, opts?.excludePrivate, CALLER_RECORD));
  await refuseUnmodelledLineage(brain, member, excludePrivate as StorePrivacyPolicy | undefined, { slug });
  return { ...scope, ...(excludePrivate ? { excludePrivate } : {}) };
}

export const traverseGraph: StoreMember<[slug: string, depth?: number, opts?: TraverseGraphOpts], GraphNode[]> = async (brain, slug, depth, opts) => {
  const scope = await walkScope(brain, 'traverseGraph', opts, ['sourceId', 'sourceIds', 'frontierCap'], slug);
  return storeCall({ member: 'traverseGraph', slug }, () => brain.traverseGraph(slug, depth, scope));
};

export const traversePaths: StoreMember<[slug: string, opts?: PageReadScope & PathOpts], GraphPath[]> = (brain, slug, opts) =>
  storeCall({ member: 'traversePaths', slug }, () => brain.traversePaths(slug, takeOptions('traversePaths', opts, PATH_OPTIONS)));

export const traversePathsDetailed: StoreMember<[slug: string, opts?: LinkReadScope & PathOpts], { paths: GraphPath[]; truncated: boolean }> = async (brain, slug, opts) => {
  const scope = await walkScope(brain, 'traversePathsDetailed', opts, PATH_OPTIONS, slug);
  return storeCall({ member: 'traversePathsDetailed', slug }, () => brain.traversePathsDetailed(slug, scope));
};
