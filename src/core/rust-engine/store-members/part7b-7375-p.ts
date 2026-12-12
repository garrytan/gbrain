/**
 * Part 7b (7.3 purge reads): the Rust store adapters for the members in engine-members/part7b-7375-p.ts, over the native
 * methods of facts/purge.rs, facts/repair.rs, facts/repair_applies.rs, repair_versions.rs, sources/archive.rs,
 * jobs/oauth_clients.rs and repair_scans.rs. An id list binds as `bigint[]` on the SQL engines, so an id that is not an
 * integer refuses rather than guess at its cast error. Provenance: store-members/{facts-repair,facts-purge,versions,
 * repair-applies,source-archive,cli-sources,belief-purge,repair-page-scans}.ts of origin/rust-engine/main.
 */
import type { BrainEngine } from '../../engine.ts';
import type { FileTombstone, PurgedCandidateRow, SourceDeleteImpact, VersionReasonRow } from '../../engine-members/part7b-7375-p.ts';
import { GRADUATION_INVENTORY } from '../../persistence/graduation-inventory.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

function wholeIds(member: string, ids: readonly number[] | null): void {
  for (const id of ids ?? []) if (!Number.isSafeInteger(id)) refuseMember(member, 'a fact id that is not an integer');
}

export const listWithdrawalSlugs: Member<'listWithdrawalSlugs'> = (brain, sourceId, visibility, factHash, subject) =>
  storeCall({ member: 'listWithdrawalSlugs' }, () => brain.listWithdrawalSlugs({ sourceId, visibility, factHash, subject }));

/** The store lists, for up to `limit` gone-page facts, whether a purge record is the evidence; this keeps the first `cap` and counts them as the SQL does. */
export const countPurgedPageFacts: Member<'countPurgedPageFacts'> = async (brain, sourceIds, cap) => {
  const m = 'countPurgedPageFacts';
  if (!Number.isSafeInteger(cap) || cap + 1 < 0) refuseMember(m, 'a cap that is not an integer of -1 or more');
  return storeCall({ member: m }, async () => {
    const rows = (await brain.countPurgedPageFacts({ sourceIds, limit: cap + 1 })) as boolean[];
    const kept = rows.slice(0, Math.max(cap, 0));
    const evidenced = kept.filter(Boolean).length;
    return { evidenced, ambiguous: kept.length - evidenced, capped: rows.length > cap };
  });
};

/** `purged` reads the store's page-purge ledger, which `replayPagePurges` writes. */
export const listPurgedPageFactCandidates: Member<'listPurgedPageFactCandidates'> = async (brain, sourceIds, ids) => {
  wholeIds('listPurgedPageFactCandidates', ids);
  return storeCall({ member: 'listPurgedPageFactCandidates' }, async () => (await brain.listPurgedPageFactCandidates({ sourceIds, ids })) as PurgedCandidateRow[]);
};

export const listVersionsByChangeReason: Member<'listVersionsByChangeReason'> = async (brain, sourceId, reasons) => {
  const member = 'listVersionsByChangeReason';
  if (reasons.some(reason => typeof reason !== 'string')) refuseMember(member, 'a reason that is not text');
  const rows: VersionReasonRow[] = await storeCall({ member }, () => brain.listVersionsByChangeReason({ sourceId, reasons: [...reasons] }));
  return rows.map(row => ({ id: Number(row.id), slug: row.slug, source_path: row.source_path ?? null, reason: row.reason }));
};

/** The tables and views both SQL engines' live schema has (the graduation inventory, pinned to the live catalog). */
let liveRelations: ReadonlySet<string> | null = null;
const sharedRelations = (): ReadonlySet<string> =>
  liveRelations ??= new Set(GRADUATION_INVENTORY.entries.filter(e => e.engines.pglite && e.engines.postgres).map(e => e.relation));

/**
 * The store always has the live schema, so every probed table and column is present (as connect-gate.ts answers
 * `hasPersistenceTable`), and a listed store is kept, in the order given and with its spelling, when it names a table or
 * view of that schema as `to_regclass` resolves it: an unquoted identifier in any case, bare or `public.`-qualified. The
 * SQL probe resolves every other name against the whole catalog (indexes, sequences, partitions, other schemas, quoted
 * spellings, a table only one SQL engine has), which the store does not model, so such a name refuses.
 */
export const readPurgeReplaySchema: Member<'readPurgeReplaySchema'> = async (brain, stores) => {
  const member = 'readPurgeReplaySchema';
  await storeCall({ member }, () => brain.pingStoreWith([...stores], false));
  for (const store of stores) {
    const bare = store.startsWith('public.') ? store.slice('public.'.length) : store;
    if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(bare) || !sharedRelations().has(bare.toLowerCase())) {
      refuseMember(member, `a store name the live schema does not resolve to one of its tables or views: ${JSON.stringify(store)}`);
    }
  }
  return { stores: [...stores], changeReason: true, persistenceBrain: true, derivationInputs: true, beliefEvents: true };
};

export const listActivePositionedFactIds: Member<'listActivePositionedFactIds'> = async (brain, ids) => {
  wholeIds('listActivePositionedFactIds', ids);
  return (await storeCall({ member: 'listActivePositionedFactIds' }, () => brain.listActivePositionedFactIds([...ids]))) as number[];
};

export const listExpiredArchivedSources: Member<'listExpiredArchivedSources'> = (brain) =>
  storeCall({ member: 'listExpiredArchivedSources' }, () => brain.listExpiredArchivedSources());

export const listUnverifiedArchivedSourceIds: Member<'listUnverifiedArchivedSourceIds'> = (brain) =>
  storeCall({ member: 'listUnverifiedArchivedSourceIds' }, () => brain.listUnverifiedArchivedSourceIds());

export const listSourceOAuthClients: Member<'listSourceOAuthClients'> = (brain, sourceId) =>
  storeCall({ member: 'listSourceOAuthClients', sourceId }, () => brain.listSourceOAuthClients(sourceId));

/** The store keeps no `files` table, so `files` is 0; a source kept without a name reads with its id as the name. */
export const readSourceDeleteImpact: Member<'readSourceDeleteImpact'> = async (brain, sourceId) => {
  const r = (await storeCall({ member: 'readSourceDeleteImpact', sourceId }, () => brain.readSourceDeleteImpact(sourceId))) as (Omit<SourceDeleteImpact, 'name'> & { name: string | null }) | null;
  return r && { id: r.id, name: r.name ?? r.id, pages: Number(r.pages), chunks: Number(r.chunks), embeddings: Number(r.embeddings), files: Number(r.files), facts: Number(r.facts) };
};

/** The store reads `deleted_at` as microseconds; the SQL engines' Date keeps milliseconds, so it is cut the same way. */
export const listFileTombstones: Member<'listFileTombstones'> = async (brain, sourceId, q) =>
  (await storeCall({ member: 'listFileTombstones', sourceId }, () => brain.listFileTombstones(sourceId, {
    before: q.before === null ? null : Math.floor(q.before), limit: Math.max(1, Math.floor(q.limit)),
  })) as FileTombstone[]).map(row => ({ ...row, deleted_at: new Date(row.deleted_at).toISOString() }));
