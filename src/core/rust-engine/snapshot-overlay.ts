import { fenceClaimHashes } from '../facts/withdrawal-overlay.ts';
import { overlayWithdrawalBody } from '../facts/withdrawal-overlay.ts';
import type { BrainEngine } from '../engine.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { PageWithdrawal } from '../page-state/types.ts';
import type { StoreBrain } from './store.ts';
import { storeCall } from './store-members/common.ts';



/** A snapshot as the store answers it: PageSnapshot plus the unresolved subject-`*` tombstones. */
export type StoreSnapshot = PageSnapshot & { globalPurgeRows?: PageWithdrawal[] };


/** The store's fence normalization, bound to its brain (store-members/cli-reads-export.ts `normalizeFenceLines`). */
export type NormalizeFence = BrainEngine['normalizeFenceLines'];


/** The store's `normalizeFenceLines` of `brain`, as the overlay reads it. */
export const storeNormalizer = (brain: StoreBrain): NormalizeFence => (bodies, timelines) =>
  storeCall({ member: 'normalizeFenceLines' }, () => brain.normalizeFenceLines([...bodies], [...timelines]));


const hasFence = (text: string | null | undefined): boolean => typeof text === 'string' && text.includes('gbrain:facts:begin');


/** `withdrawals` plus the subject-`*` tombstones whose hash a fence claim of the fingerprinted `texts` has. */
function withNamedPurges(withdrawals: PageWithdrawal[], globalPurgeRows: PageWithdrawal[] | undefined, texts: string[]): PageWithdrawal[] {
  const hashes = new Set(fenceClaimHashes(texts));
  const named = (globalPurgeRows ?? []).filter((row) => hashes.has(row.fact_hash));
  return named.length ? [...withdrawals, ...named] : withdrawals;
}


/** The snapshot without the store's `globalPurgeRows`, which it keeps aside for this overlay, and its ledger rows listed. */
function keepMarkerRows(snapshot: StoreSnapshot): { rest: PageSnapshot; withdrawals: PageWithdrawal[]; globalPurgeRows: PageWithdrawal[] | undefined } {
  const { globalPurgeRows, ...stored } = snapshot;
  // The snapshot keeps the marker as PGLite does; a later overlay of other text (a segment, a restage) names its
  // tombstones through listGlobalPurgeWithdrawals (overlayCanonicalBodiesTyped).
  const rest: PageSnapshot = stored;
  return { rest, withdrawals: rest.withdrawals ?? [], globalPurgeRows };
}


/**
 * The snapshots with PGLite's withdrawal overlay applied (each page must already be decoded with `toGetPage`), the store
 * normalizing the fence text of every page that has something to apply in one call.
 */
export async function overlayStoreSnapshots(normalize: NormalizeFence, snapshots: readonly StoreSnapshot[]): Promise<PageSnapshot[]> {
  const kept = snapshots.map(keepMarkerRows);
  // A segmented page has no whole body, and its body getters throw page_body_segmented, so read neither. The SQL
  // engines fingerprint its stored body columns, which are NULL, so no '*' tombstone is named and the body is untouched.
  const pending = kept.filter(({ rest, withdrawals, globalPurgeRows }) => (withdrawals.length > 0 || (globalPurgeRows?.length ?? 0) > 0)
    && !isSegmentedPage(rest.page) && (hasFence(rest.page.compiled_truth) || hasFence(rest.page.timeline)));
  const overlaid = new Map<PageSnapshot, PageWithdrawal[]>();
  if (pending.length) {
    const normalized = await normalize(pending.map(({ rest }) => rest.page.compiled_truth ?? ''), pending.map(({ rest }) => rest.page.timeline ?? ''));
    for (const row of normalized) {
      const { rest, withdrawals, globalPurgeRows } = pending[Number(row.i) - 1]!;
      const body = row.body ?? '', timeline = row.timeline ?? '';
      const all = withNamedPurges(withdrawals, globalPurgeRows, [body, timeline]);
      rest.page.compiled_truth = overlayWithdrawalBody(rest.page.compiled_truth, body, all);
      rest.page.timeline = overlayWithdrawalBody(rest.page.timeline, timeline, all);
      overlaid.set(rest, all);
    }
  }
  return kept.map(({ rest, withdrawals }) => ({ ...rest, withdrawals: overlaid.get(rest) ?? withdrawals }));
}


/** One snapshot with PGLite's withdrawal overlay applied (the page must already be decoded with `toGetPage`). */
export async function overlayStoreSnapshot(normalize: NormalizeFence, snapshot: StoreSnapshot): Promise<PageSnapshot> {
  return (await overlayStoreSnapshots(normalize, [snapshot]))[0]!;
}
