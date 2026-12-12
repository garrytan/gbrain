import type { BrainEngine, GuestSourceLookupRow, SourceRecordRow } from '../../engine.ts';
import type { DoctorSourceRows } from '../../engine-sql/doctor-sources.ts';
import { sourceConfigText } from '../../source-rows.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** One source as `listDoctorSources` answers it. */
interface StoreSource {
  id: string; name: string | null; local_path: string | null; archived: boolean; config: Record<string, unknown>; incarnation: string;
  last_sync_at: string | null; chunker_version: string | null;
  upstream_checked_at: string | null; upstream_commit: string | null; upstream_behind: number | null;
}

const live = (s: StoreSource): boolean => !s.archived;

const hasPath = (s: StoreSource): boolean => s.local_path !== null;

const roots = (s: StoreSource): DoctorSourceRows['roots_live_ordered'] => ({ id: s.id, local_path: s.local_path, config: s.config });

/** Config-marked guests and persisted guest rows, including each row's writer list and trust ceiling. */
export const listGuestSourceRows: Member<'listGuestSourceRows'> = async (brain) => {
  const context = { member: 'listGuestSourceRows' };
  const rows = await storeCall(context, () => brain.listDoctorSources()) as StoreSource[];
  const guests = [];
  for (const source of rows) {
    const guest = await storeCall(context, () => brain.readGuestSourceRow(source.id)) as GuestSourceLookupRow;
    if (sourceConfigText(source.config, 'guest') !== 'true' && guest.source_id === null) continue;
    guests.push({ id: source.id, local_path: source.local_path, config: source.config,
      writers: guest.writers, ceiling: guest.trust_ceiling });
  }
  return guests;
};

/** Live source paths plus the requested host's distinct checkout paths, with SQL UNION identity semantics. */
export const listCheckoutRoots: Member<'listCheckoutRoots'> = async (brain, hostId) => {
  const context = { member: 'listCheckoutRoots' };
  const rows = await storeCall(context, () => brain.listDoctorSources()) as StoreSource[];
  const roots: Array<{ root: string; source_id: string | null }> = rows
    .filter((source) => live(source) && hasPath(source))
    .map((source) => ({ root: source.local_path as string, source_id: source.id }));
  if (hostId !== null) {
    const bindings = await storeCall(context, () => brain.listHostRepositoryRoots(hostId)) as Array<{ local_path: string }>;
    const paths = new Set(bindings.map(binding => binding.local_path));
    for (const root of paths) roots.push({ root, source_id: null });
  }
  return roots;
};

/** Live source sync anchors and current-incarnation bindings, with this host's root when present. */
export const listPendingRoster: Member<'listPendingRoster'> = async (brain, sourceIds, hostId) => {
  const context = { member: 'listPendingRoster' };
  const sources = await storeCall(context, () => brain.listDoctorSources()) as StoreSource[];
  const records = await storeCall(context, () => brain.listSourceRecords()) as SourceRecordRow[];
  const commits = new Map(records.map(source => [source.id, source.last_commit]));
  const roster = [];
  for (const source of sources) {
    if (!live(source) || (sourceIds && !sourceIds.includes(source.id))) continue;
    // SQL compares lowercase `host_id::text` exactly. Forward only canonical lowercase UUID text; all other text is unmatched.
    const validHost = hostId === null || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(hostId);
    const stored = await storeCall(context, () => brain.getWorktreeBinding(source.id, validHost ? hostId : null)) as {
      source_incarnation: string; local_path: string | null;
    } | null;
    const binding = stored?.source_incarnation.toLowerCase() === source.incarnation.toLowerCase() ? stored : null;
    if (!binding && !hasPath(source)) continue;
    roster.push({ id: source.id, last_commit: commits.get(source.id) ?? null, config: source.config,
      managed: binding !== null, root: binding?.local_path ?? source.local_path });
  }
  return roster;
};

export const countDefaultSourceFiles: Member<'countDefaultSourceFiles'> = async (brain) => {
  const counts = await storeCall({ member: 'countDefaultSourceFiles' }, () => brain.countDefaultSourceFiles()) as { live: number; file_backed: number };
  return { live: Number(counts.live), file_backed: Number(counts.file_backed) };
};

/**
 * The live pages of `sourceId` whose recorded source path a live page of `otherSourceId` records too: each source's
 * live, file-backed pages by origin path (the store's `listPagesByOriginPath`), counted over the first source's pages.
 */
export const countSharedSourcePaths: Member<'countSharedSourcePaths'> = async (brain, sourceId, otherSourceId) => {
  const member = { member: 'countSharedSourcePaths' };
  const held = async (id: string) => await storeCall(member, () => brain.listPagesByOriginPath(id)) as Array<{ source_path: string }>;
  const other = new Set((await held(otherSourceId)).map((page) => page.source_path));
  return (await held(sourceId)).filter((page) => other.has(page.source_path)).length;
};

/** Every head of a pack: the store takes the limit as an i64, and a JS number past 2^31 reaches it as a float. */
const HEAD_SCAN_LIMIT = 2_147_483_647;

/**
 * A non-default source counts when the store keeps a pack for its current incarnation (one pack per incarnation) and
 * that pack has a head that is not deleted. Archived sources count as on the SQL engines: the statement reads them too.
 */
export const listAdoptedSkillPackSourceIds: Member<'listAdoptedSkillPackSourceIds'> = async (brain) => {
  const member = { member: 'listAdoptedSkillPackSourceIds' };
  const rows = await storeCall(member, () => brain.listDoctorSources()) as StoreSource[];
  const ids: string[] = [];
  for (const s of rows) {
    if (s.id === 'default') continue;
    const pack = await storeCall(member, () => brain.readSharedSkillPack({ sourceId: s.id, incarnation: s.incarnation })) as { pack_id: string } | null;
    if (!pack) continue;
    const heads = await storeCall(member, () => brain.listSharedSkillHeadKeys({ sourceId: s.id, incarnation: s.incarnation, packId: pack.pack_id,
      limit: HEAD_SCAN_LIMIT, names: [] })) as Array<{ deleted: boolean }>;
    if (heads.some((h) => !h.deleted)) ids.push(s.id);
  }
  return ids;
};
