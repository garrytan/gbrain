/**
 * C1 carry (row 2c-4): mention coverage's typed members served from the store. A copy of rust-engine/main 31dafce26a
 * store-members/cli-entities.ts:18-64, with this branch's async page policy and its lineage refusal (as the 2c-3
 * name-variant reads). The status rows are the store's mention state (gbrain-store mention_state.rs); a recount saves
 * `countedAt` less the store's MENTION_COUNT_MARGIN_US, as the SQL engines save it less MENTION_COUNT_MARGIN_SECONDS.
 * Export only BrainEngine members from this file.
 */
import type { CoverageCountOpts, MentionDueCountAt, MentionDueQuery, MentionIndexRecount, MentionIndexStatusRow } from '../../engine-sql/c1-mention-coverage.ts';
import { storeCall, takeOptions, type StoreMember } from './common.ts';
import { refuseUnmodelledLineage, storePagePolicy } from './private-provenance.ts';
import type { StoreBrain } from '../store.ts';

/** The page policy as the 2c-3 reads take it; a widening caller refuses typed. */
async function pagePolicy(brain: StoreBrain, member: string, excludePrivate: unknown) {
  const policy = await storePagePolicy(brain, member, excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, member, policy ?? undefined);
  return policy;
}

export const readMentionIndexStatus: StoreMember<[sourceIds: readonly string[]], MentionIndexStatusRow[]> = (brain, sourceIds) =>
  storeCall({ member: 'readMentionIndexStatus' }, () => brain.readMentionIndexStatus({ sourceIds: [...sourceIds] }));

/**
 * The source's live pages: the due count at a version no page state holds (-1), so every live page is due whatever the
 * pass has scanned. `excludePrivate` leaves out the pages the caller may not read (the store page policy).
 */
export const countLivePagesInSource: StoreMember<[sourceId: string, opts?: CoverageCountOpts], number> = async (brain, sourceId, opts) => {
  const taken = takeOptions('countLivePagesInSource', opts, ['excludePrivate']);
  const excludePrivate = await pagePolicy(brain, 'countLivePagesInSource', taken.excludePrivate);
  return Number(await storeCall({ member: 'countLivePagesInSource', sourceId }, () =>
    brain.countPagesDueForMentions({ sourceId, mentionVersion: -1, excludePrivate: excludePrivate ?? null })));
};

/** The source's live pages written at or after `since` that have no mention state at their content and `mentionVersion`; `excludePrivate` as above. */
export const countMentionDueSince: StoreMember<[sourceId: string, since: string, mentionVersion: number, opts?: CoverageCountOpts], number> = async (brain, sourceId, since, mentionVersion, opts) => {
  const taken = takeOptions('countMentionDueSince', opts, ['excludePrivate']);
  const excludePrivate = await pagePolicy(brain, 'countMentionDueSince', taken.excludePrivate);
  return Number(await storeCall({ member: 'countMentionDueSince', sourceId }, () =>
    brain.countMentionDueSince({ sourceId, since, mentionVersion, excludePrivate: excludePrivate ?? null })));
};

/** The compare-and-set on the source's status row's fingerprint; a source with no row is untouched. */
export const recountMentionIndexStatus: StoreMember<[sourceId: string, recount: MentionIndexRecount], void> = async (brain, sourceId, recount) => {
  const r = takeOptions('recountMentionIndexStatus', recount, ['pending', 'fingerprint', 'expectedFingerprint', 'countedAt']);
  await storeCall({ member: 'recountMentionIndexStatus', sourceId }, () =>
    brain.recountMentionIndexStatus({ sourceId, pending: r.pending, fingerprint: r.fingerprint, expectedFingerprint: r.expectedFingerprint ?? null,
      countedAt: r.countedAt ?? null }));
};

export const countPagesDueForMentions: StoreMember<[q: MentionDueQuery], number> = async (brain, q) => {
  const opts = takeOptions('countPagesDueForMentions', q, ['sourceId', 'mentionVersion', 'aliases', 'excludePrivate']);
  const excludePrivate = await pagePolicy(brain, 'countPagesDueForMentions', opts.excludePrivate);
  return Number(await storeCall({ member: 'countPagesDueForMentions', sourceId: q.sourceId ?? undefined }, () =>
    brain.countPagesDueForMentions({ sourceId: opts.sourceId ?? null, mentionVersion: opts.mentionVersion, aliases: opts.aliases ?? null,
      excludePrivate: excludePrivate ?? null })));
};

/** The due count and the store's clock reading taken with it (ISO, microseconds), for the status write's `countedAt`. */
export const countPagesDueForMentionsAt: StoreMember<[q: MentionDueQuery], MentionDueCountAt> = async (brain, q) => {
  const opts = takeOptions('countPagesDueForMentionsAt', q, ['sourceId', 'mentionVersion', 'aliases', 'excludePrivate']);
  const excludePrivate = await pagePolicy(brain, 'countPagesDueForMentionsAt', opts.excludePrivate);
  const r = await storeCall({ member: 'countPagesDueForMentionsAt', sourceId: q.sourceId ?? undefined }, () =>
    brain.countPagesDueForMentionsAt({ sourceId: opts.sourceId ?? null, mentionVersion: opts.mentionVersion, aliases: opts.aliases ?? null,
      excludePrivate: excludePrivate ?? null })) as { n: number | string; counted_at: string };
  return { n: Number(r.n), countedAt: String(r.counted_at) };
};
