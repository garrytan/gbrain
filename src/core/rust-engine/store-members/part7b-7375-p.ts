/**
 * Part 7b (7.3 purge reads): the Rust store adapters for the members in engine-members/part7b-7375-p.ts, over the native
 * methods of facts/purge.rs, facts/repair.rs, facts/repair_applies.rs, repair_versions.rs, sources/archive.rs,
 * jobs/oauth_clients.rs and repair_scans.rs. An id list binds as `bigint[]` on the SQL engines, so an id is checked as that
 * cast reads it (pg-integer.ts). Provenance: store-members/{facts-repair,facts-purge,versions,
 * repair-applies,source-archive,cli-sources,belief-purge,repair-page-scans}.ts of origin/rust-engine/main.
 */
import type { BrainEngine } from '../../engine.ts';
import type { FileTombstone, PurgedCandidateRow, SourceDeleteImpact, VersionReasonRow } from '../../engine-members/part7b-7375-p.ts';
import { checkPgIntegers, checkPgIntegersTheStoreTakes, checkPgLimit, LARGEST_ROW_LIMIT } from './pg-integer.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { resolveRegclassName } from './regclass-names.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const listWithdrawalSlugs: Member<'listWithdrawalSlugs'> = (brain, sourceId, visibility, factHash, subject) =>
  storeCall({ member: 'listWithdrawalSlugs' }, () => brain.listWithdrawalSlugs({ sourceId, visibility, factHash, subject }));

/** The store lists, for up to `limit` gone-page facts, whether a purge record is the evidence; this keeps the first `cap` and counts them as the SQL does. */
export const countPurgedPageFacts: Member<'countPurgedPageFacts'> = async (brain, sourceIds, cap) => {
  const m = 'countPurgedPageFacts';
  checkPgLimit(cap + 1);
  return storeCall({ member: m }, async () => {
    const rows = (await brain.countPurgedPageFacts({ sourceIds, limit: Math.min(cap + 1, LARGEST_ROW_LIMIT) })) as boolean[];
    const kept = rows.slice(0, Math.max(cap, 0));
    const evidenced = kept.filter(Boolean).length;
    return { evidenced, ambiguous: kept.length - evidenced, capped: rows.length > cap };
  });
};

/** `purged` reads the store's page-purge ledger, which `replayPagePurges` writes. */
export const listPurgedPageFactCandidates: Member<'listPurgedPageFactCandidates'> = async (brain, sourceIds, ids) => {
  checkPgIntegersTheStoreTakes('listPurgedPageFactCandidates', 'int8', 'serde', ...(ids ?? []));
  return storeCall({ member: 'listPurgedPageFactCandidates' }, async () => (await brain.listPurgedPageFactCandidates({ sourceIds, ids })) as PurgedCandidateRow[]);
};

export const listVersionsByChangeReason: Member<'listVersionsByChangeReason'> = async (brain, sourceId, reasons) => {
  const member = 'listVersionsByChangeReason';
  if (reasons.some(reason => typeof reason !== 'string')) refuseMember(member, 'a reason that is not text');
  const rows: VersionReasonRow[] = await storeCall({ member }, () => brain.listVersionsByChangeReason({ sourceId, reasons: [...reasons] }));
  return rows.map(row => ({ id: Number(row.id), slug: row.slug, source_path: row.source_path ?? null, reason: row.reason }));
};

/**
 * The store always has the live schema, so every probed table and column is present (as connect-gate.ts answers
 * `hasPersistenceTable`), and a listed store is kept, in the order and spelling given, when `to_regclass` would find it
 * (regclass-names.ts reads the name as Postgres does: quoting, case folding, a `public.` qualifier, spaces, repeats).
 * A name that is no relation is dropped, and a name Postgres rejects raises the error it raises. A name that resolves to
 * a relation the store does not model (a system catalog relation, a three-part name, a relation only one SQL engine
 * has) refuses, naming it.
 */
export const readPurgeReplaySchema: Member<'readPurgeReplaySchema'> = async (brain, stores) => {
  const member = 'readPurgeReplaySchema';
  await storeCall({ member }, () => brain.pingStoreWith([...stores], false));
  const kept: string[] = [];
  let unmodelled: string | null = null;
  for (const store of stores) {
    const outcome = resolveRegclassName(store);
    if (outcome.kind === 'found') kept.push(store);
    else if (outcome.kind === 'error') throw Object.assign(new Error(outcome.message), { code: outcome.code });
    else if (outcome.kind === 'unmodelled') {
      unmodelled ??= store;
      if (outcome.mayError) break;
    }
  }
  if (unmodelled !== null) {
    refuseMember(member, `a store name this engine cannot resolve as Postgres does (a system catalog relation, a three-part name, or a relation only one SQL engine has): ${JSON.stringify(unmodelled)}`);
  }
  return { stores: kept, changeReason: true, persistenceBrain: true, derivationInputs: true, beliefEvents: true };
};

export const listActivePositionedFactIds: Member<'listActivePositionedFactIds'> = async (brain, ids) => {
  checkPgIntegers('int8', ...ids);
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
