import type { PageReadScope } from '../../types.ts';
import type { PageTypeProbe } from '../../engine-sql/cli-reads-ops.ts';
import type { LongPageSizeRow } from '../../search/long-page-sizes.ts';
import type { TitledPage } from '../../engine-sql/link-reads.ts';
import type { StoreBrain } from '../store.ts';
import type { StorePrivacyPolicy } from './private-provenance.ts';
import { storeCall, takeOptions, type StoreMember } from './common.ts';
import { refuseUnmodelledLineage, storePagePolicy } from './private-provenance.ts';
import { requiresSafeChunks } from '../../search/safe-chunks.ts';

/** The read-policy keys the store models: the source filter. */
const SCOPE_KEYS = ['sourceId', 'sourceIds'] as const;

/** The source filter plus `excludePrivate`, the page policy `privatePagesFilterForCaller` (storePagePolicy). */
const POLICY_SCOPE_KEYS = [...SCOPE_KEYS, 'excludePrivate'] as const;

/**
 * Keys `pageReadFilter` never reads. The ranking reads ignore them, as the SQL engines do; the relational walks read
 * them for the canonical chunk's safe fence and relationalChainHop's evidence text gate (`chainTextGate`).
 */
const UNREAD_BY_FILTER = ['requireSafeChunks', 'takesHoldersAllowList'] as const;

/** `pageReadFilter`'s trust options: `pageEligibleSql` over the page's stamped tier and its write-gate receipts. */
const TRUST_KEYS = ['minTrust', 'suppressFlagged'] as const;

/** The policy keys plus the trust options, for the members whose SQL is `pageReadFilter` over the whole scope. */
const READ_SCOPE_KEYS = [...POLICY_SCOPE_KEYS, ...TRUST_KEYS] as const;

const INT32_MAX = 2 ** 31 - 1;

/** A caller's reader identity and private-readable grant ride along in the page policy (storePagePolicy). */
const CALLER_READERS = { callerReaders: true } as const;

/** The wire scope: the source filter and, under `excludePrivate`, the store page policy (null otherwise). */
const scopeOf = (brain: StoreBrain, member: string, o: Record<string, unknown>, excludePrivate?: StorePrivacyPolicy) => ({
  sourceId: o.sourceId, sourceIds: o.sourceIds, excludePrivate: excludePrivate ?? null,
  minTrust: (o.minTrust as string | undefined) || null, suppressFlagged: o.suppressFlagged === true,
});

/** search's type-filter probe: each set's presence among the live pages `scope` reads, and their types when one has none. */
export const probePageTypes: StoreMember<[sets: readonly (readonly string[])[], scope: PageReadScope], PageTypeProbe> =
  async (brain, sets, scope) => {
    const options = takeOptions('probePageTypes', scope, READ_SCOPE_KEYS, UNREAD_BY_FILTER);
    const excludePrivate = await storePagePolicy(brain, 'probePageTypes', options.excludePrivate, CALLER_READERS);
    await refuseUnmodelledLineage(brain, 'probePageTypes', excludePrivate);
    const out: { present: boolean[]; available: string[] | null } = await storeCall({ member: 'probePageTypes' },
      () => brain.probePageTypes({ sets: sets.map(set => [...set]), scope: { ...scopeOf(brain, 'probePageTypes', options, excludePrivate), scoped: true } }));
    return { present: out.present.map(Boolean), available: out.available ?? null };
  };

/** The entity anchor's named-entity read: the titled pages `scope` reads live, by source id and slug in byte order, at most 50. */
export const listPagesTitledIn: StoreMember<[queryLower: string, scope: PageReadScope], TitledPage[]> =
  async (brain, queryLower, scope) => {
    const options = takeOptions('listPagesTitledIn', scope, READ_SCOPE_KEYS, UNREAD_BY_FILTER);
    const excludePrivate = await storePagePolicy(brain, 'listPagesTitledIn', options.excludePrivate, CALLER_READERS);
    await refuseUnmodelledLineage(brain, 'listPagesTitledIn', excludePrivate);
    const rows: TitledPage[] = await storeCall({ member: 'listPagesTitledIn' },
      () => brain.listPagesTitledIn({ queryLower, scope: { ...scopeOf(brain, 'listPagesTitledIn', options, excludePrivate), scoped: true } }));
    return rows.map(r => ({ ...r, id: Number(r.id) }));
  };

/**
 * The long-page size preflight: each page in `ids` that the scope serves (live, served projection, safe chunks when the
 * scope requires them), with its stored body length. An id the SQL's int[] cast rejects is an error there, not a refusal.
 */
export const readLongPageSizes: StoreMember<[ids: readonly number[], scope: PageReadScope, opts: { includeTimeline: boolean }], LongPageSizeRow[]> =
  async (brain, ids, scope, opts) => {
    const options = takeOptions('readLongPageSizes', scope, [...READ_SCOPE_KEYS, 'requireSafeChunks'], ['takesHoldersAllowList']);
    const excludePrivate = await storePagePolicy(brain, 'readLongPageSizes', options.excludePrivate, CALLER_READERS);
    await refuseUnmodelledLineage(brain, 'readLongPageSizes', excludePrivate);
    for (const id of ids) if (!Number.isInteger(id) || id < -(2 ** 31) || id > INT32_MAX) throw new TypeError(`readLongPageSizes: page id ${String(id)} is not a 32-bit integer`);
    const rows: LongPageSizeRow[] = await storeCall({ member: 'readLongPageSizes' }, () => brain.readLongPageSizes({
      ids: [...ids], includeTimeline: opts.includeTimeline === true, safeChunks: requiresSafeChunks(options),
      scope: { ...scopeOf(brain, 'readLongPageSizes', options, excludePrivate), scoped: true },
    }));
    return rows.map(r => ({ id: Number(r.id), chars: Number(r.chars), bytes: Number(r.bytes) }));
  };
