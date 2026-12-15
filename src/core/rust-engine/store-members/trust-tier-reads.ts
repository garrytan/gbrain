/** The typed trust tier reads the Rust store serves (rust/docs/store/trust.md); the others stay held as raw_sql. */
import type { PageIdRef } from '../../engine-sql/trust-tier-reads.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

export const listPageRefsByIds: StoreMember<[ids: readonly number[]], PageIdRef[]> = async (brain, ids) => {
  const member = 'listPageRefsByIds';
  const wanted = ids.map(Number);
  if (!wanted.every(Number.isSafeInteger)) refuseMember(member, 'a page id that is not an integer');
  if (!wanted.length) return [];
  const rows = await storeCall({ member }, () => brain.listPageRefsByIds({ ids: [...new Set(wanted)] })) as PageIdRef[];
  return rows.map(r => ({ id: Number(r.id), source_id: r.source_id, slug: r.slug, type: r.type ?? null, body_storage: r.body_storage }));
};
