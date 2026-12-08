/**
 * Doctor search and knowledge reads (src/core/engine-sql/doctor-search.ts), served from the page, alias, body, link,
 * source and projection-queue records each check reads (rust/crates/gbrain-store/src/cli_reads/doctor_search.rs,
 * rust/docs/store/cli-reads-doctor-search.md).
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
import { coverageScope } from './coverage-scope.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const listOrphanedAliasCounts: Member<'listOrphanedAliasCounts'> = async (brain) =>
  storeCall({ member: 'listOrphanedAliasCounts' }, () => brain.listOrphanedAliasCounts());


export const readProjectionBacklog: Member<'readProjectionBacklog'> = async (brain, scope) => {
  const input = coverageScope('readProjectionBacklog', scope);
  return storeCall({ member: 'readProjectionBacklog' }, async () => {
    const row = await brain.readProjectionBacklog(input);
    const n = (value: unknown) => Number(value ?? 0);
    return {
      pending: n(row.pending), failed: n(row.failed), sealable: n(row.sealable), sealable_with_visual: n(row.sealable_with_visual),
      reimport: n(row.reimport), ocr_required: n(row.ocr_required), protected: n(row.protected), archived: n(row.archived),
      oldest_age_seconds: row.oldest === null || row.oldest === undefined ? null : Math.max(0, Math.floor(Number(row.oldest))),
      as_of: String(row.as_of ?? ''),
    };
  });
};
