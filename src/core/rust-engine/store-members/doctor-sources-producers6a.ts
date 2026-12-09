import type { BrainEngine } from '../../engine.ts';
import type { DoctorSourceRows, DoctorSourceScope, DoctorSourceVariant } from '../../engine-sql/doctor-sources.ts';
import { isConnectorSourceKind } from '../../persistence/connector-kinds.ts';
import { sourceConfigText } from '../../source-rows.ts';
import { OWNER_TIER_FLOOR } from '../../trust/tier.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** One source as `listDoctorSources` answers it. */
interface StoreSource {
  id: string; name: string | null; local_path: string | null; archived: boolean; config: Record<string, unknown>; incarnation: string;
  last_sync_at: string | null; last_commit: string | null; newest_content_at: string | null; chunker_version: string | null;
  upstream_checked_at: string | null; upstream_commit: string | null; upstream_behind: number | null;
}

const live = (s: StoreSource): boolean => !s.archived;

const hasPath = (s: StoreSource): boolean => s.local_path !== null;

const kindOf = (s: StoreSource): string => sourceConfigText(s.config, 'kind') ?? '';

const inScope = (s: StoreSource, scope: DoctorSourceScope): boolean => !scope.sourceIds || scope.sourceIds.includes(s.id);

const onlyId = (s: StoreSource): { id: string } => ({ id: s.id });

const roots = (s: StoreSource): DoctorSourceRows['roots_live_ordered'] => ({ id: s.id, local_path: s.local_path, config: s.config });

const connector = (s: StoreSource): DoctorSourceRows['live_incarnations'] => ({ id: s.id, incarnation: s.incarnation, local_path: s.local_path, config: s.config });

const kinds = (s: StoreSource): DoctorSourceRows['brain_writer_by_id'] => ({ id: s.id, local_path: s.local_path, kind: sourceConfigText(s.config, 'kind') });

const claimed = (s: StoreSource): boolean => 'trust_claimed_at' in s.config && sourceConfigText(s.config, 'trust_tier') === OWNER_TIER_FLOOR && !isConnectorSourceKind(kindOf(s));

function freshness(s: StoreSource): DoctorSourceRows['freshness'] {
  return { id: s.id, name: s.name ?? '', local_path: s.local_path, last_sync_at: s.last_sync_at ? new Date(s.last_sync_at) : null, last_commit: s.last_commit,
    chunker_version: s.chunker_version, newest_content_at: s.newest_content_at ? new Date(s.newest_content_at) : null, config: s.config,
    upstream_checked_at: s.upstream_checked_at ? new Date(s.upstream_checked_at) : null,
    upstream_commit: s.upstream_commit, upstream_behind: s.upstream_behind };
}

type Projection<V extends DoctorSourceVariant> = (rows: StoreSource[], scope: DoctorSourceScope) => DoctorSourceRows[V][];

/** What each variant keeps of the store's sources; `ids_with_live_pages` reads the store separately. */
const PROJECTIONS: { readonly [V in Exclude<DoctorSourceVariant, 'ids_with_live_pages' | 'config_shape' | 'synopsis_ids'>]: Projection<V> } = {
  roots_live_ordered: (rows) => rows.filter((s) => live(s) && hasPath(s)).map(roots),
  roots_live_fallback: (rows) => rows.filter((s) => live(s) && hasPath(s)).map(roots),
  live_path_ids: (rows, scope) => rows.filter((s) => live(s) && hasPath(s) && inScope(s, scope)).map(onlyId),
  relative_paths: (rows) => rows.filter((s) => s.id !== 'default' && !!s.local_path && live(s)).map((s) => ({ id: s.id, local_path: s.local_path as string })),
  pathless_live: (rows) => rows.filter((s) => !s.local_path && live(s)).map(onlyId),
  paths_scoped: (rows, scope) => rows.filter((s) => hasPath(s) && inScope(s, scope)).map((s) => ({ id: s.id, local_path: s.local_path as string })),
  strict_git: (rows) => rows.filter((s) => live(s) && (sourceConfigText(s.config, 'canonical') ?? '') === 'git').map((s) => ({ id: s.id, local_path: s.local_path, last_commit: s.last_commit })),
  google_connectors: (rows) => rows.filter((s) => live(s) && sourceConfigText(s.config, 'kind') === 'google').map(connector),
  guest_marked_ids: (rows) => rows.filter((s) => sourceConfigText(s.config, 'guest') === 'true').map(onlyId),
  first_two_ids: (rows) => rows.slice(0, 2).map(onlyId),
  all_ids: (rows) => rows.map(onlyId),
  local_path_state: (rows) => rows.map((s) => ({ id: s.id, local_path: s.local_path, archived: s.archived })),
  storage_shelf: (rows, scope) => rows.filter((s) => s.id === scope.sourceId && live(s)).map((s) => ({ local_path: s.local_path, config: s.config })),
  brain_writer_by_id: (rows, scope) => rows.filter((s) => s.id === scope.sourceId).map(kinds),
  brain_writer_live: (rows) => rows.filter((s) => live(s) && hasPath(s)).map(kinds),
  live_incarnations: (rows) => rows.filter(live).map(connector),
  connector_keys: (rows) => rows.filter((s) => isConnectorSourceKind(sourceConfigText(s.config, 'kind'))).map((s) => ({ ...connector(s), archived: s.archived })),
  freshness: (rows, scope) => rows.filter((s) => live(s) && hasPath(s) && inScope(s, scope)).map(freshness),
  shared_skills_view: (rows, scope) => rows.filter((s) => s.id === scope.sourceId && live(s)).map((s) => ({ config: s.config, incarnation: s.incarnation })),
  detached: (rows, scope) => rows.filter((s) => s.id === scope.sourceId && live(s)).map((s) => ({ local_path: s.local_path, strategy: sourceConfigText(s.config, 'strategy'), last_commit: s.last_commit })),
  claim_candidates: (rows) => rows.filter((s) => live(s) && !isConnectorSourceKind(kindOf(s))).map((s) => ({ id: s.id, claimed: claimed(s), lifted: 'trust_claim_lifted_at' in s.config })),
  drift_roster: (rows, scope) => rows.filter((s) => inScope(s, scope)).map((s) => ({ id: s.id, local_path: s.local_path })),
};

/**
 * A config that is always an object has no non-object row. Source contextual-retrieval modes live beside source rows.
 */
export const readDoctorSources: Member<'readDoctorSources'> = async (brain, variant, scope = {}) => {
  if (variant === 'config_shape') return [];
  if (variant === 'storage_shelf' || variant === 'brain_writer_by_id' || variant === 'shared_skills_view' || variant === 'detached') {
    if (typeof scope.sourceId !== 'string') throw new Error(`readDoctorSources: ${variant} needs a sourceId`);
  }
  if (variant === 'ids_with_live_pages') {
    const ids = await storeCall({ member: 'readDoctorSources' }, () => brain.listSourceIdsWithLivePages()) as string[];
    return ids.map((id) => ({ id })) as DoctorSourceRows[typeof variant][];
  }
  const rows = await storeCall({ member: 'readDoctorSources' }, () => brain.listDoctorSources()) as StoreSource[];
  if (variant === 'synopsis_ids') {
    const ids: string[] = [];
    for (const source of rows) {
      const mode = await storeCall({ member: 'readDoctorSources' }, () => brain.readSourceContextualMode(source.id)) as string | null;
      if (live(source) && mode === 'per_chunk_synopsis') ids.push(source.id);
    }
    return ids.map((id) => ({ id })) as DoctorSourceRows[typeof variant][];
  }
  const project = PROJECTIONS[variant] as Projection<typeof variant>;
  if (!project) throw new Error(`readDoctorSources: '${String(variant)}' is not a doctor source variant`);
  return project(rows, scope) as never;
};
