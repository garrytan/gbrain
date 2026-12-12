/**
 * Part 5/6 members the 8.5 callers call, carried from the part 5/6 donor: the Rust store adapters. Export only BrainEngine
 * members from this file (index.ts spreads the whole module).
 */
import type { BrainEngine } from '../../engine.ts';
import { refuseMember } from './common.ts';
import { withDates } from '../store-codec.ts';
import { isConnectorSourceKind } from '../../persistence/connector-kinds.ts';
import { sourceConfigText } from '../../source-rows.ts';
import { OWNER_TIER_FLOOR } from '../../trust/tier.ts';
import type { WithdrawalChunkKey, WithdrawalChunkRow } from '../../engine-sql/chunk-reads.ts';
import { normalizeTrustProposal } from '../../engine-sql/trust-proposals.ts';
import type { BeliefCoverageEventRow } from '../../engine-sql/belief-ledger.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

const INT32_MAX = 2 ** 31 - 1;

/** Ids the SQL engines cast to `int[]`: an id that is not an int4 is refused rather than guessed at. */
function int32Ids(member: string, ids: readonly number[]): number[] {
  for (const id of ids) {
    if (!Number.isInteger(id) || Math.abs(id) > INT32_MAX) refuseMember(member, 'an id that is not a 32-bit integer');
  }
  return [...ids];
}

const rows = (value: unknown) => (value as Array<Record<string, unknown>>).map(normalizeTrustProposal);

type Row = Record<string, unknown>;

/** Rows of a table whose write origin names a source claim. */
export const countClaimLiftedRows: Member<'countClaimLiftedRows'> = (brain, table) =>
  storeCall({ member: 'countClaimLiftedRows' }, async () => Number(await brain.countClaimLiftedRows({ table })));

export const countPageTrustTiers: Member<'countPageTrustTiers'> = async (brain) =>
  storeCall({ member: 'countPageTrustTiers' }, () => brain.countPageTrustTiers());

/** Per stored tier, the rows of facts, takes or timeline entries (the store reads each row's `trust_tier`). */
export const countRowTrustTiers: Member<'countRowTrustTiers'> = (brain, table) =>
  storeCall({ member: 'countRowTrustTiers' }, async () =>
    (await brain.countRowTrustTiers({ table })).map((row: { tier: string | null; n: number | string }) => ({ tier: row.tier, n: Number(row.n) })));

export const deleteChunksForPages: StoreMember<[pageIds: readonly number[]], void> = async (brain, pageIds) => {
  const ids = int32Ids('deleteChunksForPages', pageIds);
  await storeCall({ member: 'deleteChunksForPages' }, () => brain.deleteChunksForPages(ids));
};

export const deleteStalePageWriteGateReceipts: Member<'deleteStalePageWriteGateReceipts'> = async (brain, sourceId, slug, contentHash) => {
  await storeCall({ member: 'deleteStalePageWriteGateReceipts', sourceId, slug },
    () => brain.deleteStalePageWriteGateReceipts(sourceId, slug, contentHash ?? null));
};

export const listFactWithdrawalDates: Member<'listFactWithdrawalDates'> = async (brain, sourceId, claims, subject) => {
  if (!claims.length) return [];
  const rows: { row_num: number; withdrawn_at: string }[] = await storeCall({ member: 'listFactWithdrawalDates', sourceId },
    () => brain.listFactWithdrawalDates(sourceId, claims.map(c => ({ row_num: c.row_num, claim: c.claim, visibility: c.visibility })), subject ?? null));
  return rows.map(row => withDates(row, ['withdrawn_at']) as unknown as { row_num: number; withdrawn_at: Date });
};

export const listOrphanLifetimes: Member<'listOrphanLifetimes'> = (brain, sourceId, limit, deep) =>
  storeCall({ member: 'listOrphanLifetimes', sourceId }, () => brain.listOrphanLifetimes(sourceId, Math.min(Math.max(1, Math.floor(limit)), 2 ** 31 - 1), deep)) as ReturnType<BrainEngine['listOrphanLifetimes']>;

/** The non-connector sources of `mode` (see the statement), from the store's source records. */
export const listTrustClaimTargets: Member<'listTrustClaimTargets'> = async (brain, mode, sourceIds) => {
  const rows = await storeCall({ member: 'listTrustClaimTargets' }, () => brain.listDoctorSources()) as { id: string; config: Record<string, unknown> }[];
  const owned = rows.filter((s) => !isConnectorSourceKind(sourceConfigText(s.config, 'kind') ?? ''));
  const isClaimed = (s: { config: Record<string, unknown> }): boolean => 'trust_claimed_at' in s.config && sourceConfigText(s.config, 'trust_tier') === OWNER_TIER_FLOOR;
  const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (mode === 'owned') return owned.map((s) => ({ id: s.id, claimed: isClaimed(s) }));
  if (mode === 'named') return owned.filter((s) => (sourceIds ?? []).includes(s.id)).sort(byId).map((s) => ({ id: s.id, claimed: isClaimed(s) }));
  return owned.filter(isClaimed).sort(byId).map((s) => ({ id: s.id, claimed: true }));
};

/**
 * The trust columns the store keeps: `trust_tier` and `write_origin` on pages, facts, takes and timeline entries, and
 * `sources.config`. The other columns the backfill probes (`persistence_requests` and the rest) are not reported:
 * the answer only gates the classifier's raw SQL, which the store does not run.
 */
export const listTrustColumns: Member<'listTrustColumns'> = async () => [
  ...['pages', 'facts', 'takes', 'timeline_entries'].flatMap((table_name) => ['trust_tier', 'write_origin'].map((column_name) => ({ table_name, column_name }))),
  { table_name: 'sources', column_name: 'config' },
];

export const listWithdrawalChunks: StoreMember<[sourceId: string, keys: WithdrawalChunkKey[], opts: { after: number; limit: number; subjects: string[] | null }], WithdrawalChunkRow[]> =
  async (brain, sourceId, keys, opts) => {
    if (!Number.isSafeInteger(opts.after) || !Number.isSafeInteger(opts.limit)) refuseMember('listWithdrawalChunks', 'an after or limit that is not an integer');
    const rows: WithdrawalChunkRow[] = await storeCall({ member: 'listWithdrawalChunks' }, () => brain.listWithdrawalChunks({
      sourceId, keys: keys.map(k => ({ subject: k.subject, patterns: k.patterns })), after: opts.after, limit: Math.max(0, opts.limit), subjects: opts.subjects,
    }));
    return rows.map(r => ({ ...r, id: Number(r.id), page_id: Number(r.page_id) }));
  };

export const pendingTrustProposalsFor: Member<'pendingTrustProposalsFor'> = async (brain, table, id) =>
  rows(await storeCall({ member: 'pendingTrustProposalsFor' }, () => brain.pendingTrustProposalsFor(table, id)));

export const readBeliefCoverageEvents: StoreMember<[sourceId: string], BeliefCoverageEventRow[]> = async (brain, sourceId) =>
  (await storeCall({ member: 'readBeliefCoverageEvents' }, () => brain.readBeliefCoverageEvents(sourceId))) as BeliefCoverageEventRow[];

export const readFactForOwnerAction: Member<'readFactForOwnerAction'> = async (brain, id) => {
  if (!Number.isSafeInteger(id)) refuseMember('readFactForOwnerAction', 'an id that is not an integer');
  const row: Row | null = await storeCall({ member: 'readFactForOwnerAction' }, () => brain.readFactForOwnerAction({ id }));
  return row ? withDates(row, ['expired_at']) : null;
};
