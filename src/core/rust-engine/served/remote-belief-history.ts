/**
 * A remote caller's belief history read (the server's answer to `readBeliefHistoryRows`, served/remote-arg-scope.ts):
 * the rows the caller may read, and nothing of the rows it may not. A row it may not read is skipped inside the read,
 * so the answer of a slug, a subject key or a time window that names only unreadable events is the answer of one that
 * names none: an empty list.
 *
 * The caller pages on the rows it was sent (belief/history.ts readBeliefHistoryPage), so the server owns the
 * continuation. It reads raw rows a batch at a time and keeps the readable ones until it has the `limit` the caller
 * asked for or the history ends. A call that finds no readable row in HISTORY_SCAN_ROWS raw rows stops there and ends
 * its answer with one continuation marker, `{ id, continuation: true }`: the id of the last row it read and nothing
 * else, so the caller asks again from it. That marker is all a long run of unreadable rows discloses (that the run is
 * at least that long, and where it ends); the ids of readable rows still show gaps where unreadable ones sit.
 */
import { throwIfRequestAborted } from '../../request-signal.ts';

type Raw = Record<string, unknown>;

/** The most raw rows one batch reads (the history reader's own cap on `limit`). */
const MAX_BATCH = 10_000;
/** A batch reads at least this many raw rows, however small the caller's limit. */
const MIN_BATCH = 100;
/** A call reads at most this many raw rows (or one batch when that is more) before it answers a continuation marker. */
const HISTORY_SCAN_ROWS = 500;

/**
 * The readable rows of the history `spec` asks for, at most its `limit`, in the order the store read them, and a
 * continuation marker last when the scan budget ran out first. `read` is the raw store read; `visible` keeps the rows
 * of a batch the caller may read (the same row objects), and a cancelled call stops before its next batch.
 */
export async function readVisibleBeliefHistory(read: (spec: Raw) => Promise<unknown>, visible: (rows: Raw[]) => Promise<Raw[]>, spec: Raw): Promise<Raw[]> {
  const asked = typeof spec.limit === 'number' && Number.isFinite(spec.limit) ? Math.trunc(spec.limit) : 1000;
  const limit = Math.min(Math.max(asked, 1), MAX_BATCH);
  const batch = Math.min(Math.max(limit, MIN_BATCH), MAX_BATCH);
  const budget = Math.max(HISTORY_SCAN_ROWS, batch);
  const cursorKey = spec.descending === true ? 'beforeId' : 'afterId';
  let cursor = spec[cursorKey] ?? null;
  const kept: Raw[] = [];
  let scanned = 0;
  for (;;) {
    throwIfRequestAborted();
    const raw = await read({ ...spec, limit: batch, [cursorKey]: cursor });
    const rows = Array.isArray(raw) ? (raw as Raw[]) : [];
    const shown = new Set(await visible(rows));
    for (const row of rows) {
      if (!shown.has(row)) continue;
      kept.push(row);
      if (kept.length === limit) return kept;
    }
    scanned += rows.length;
    if (rows.length < batch) return kept;
    cursor = Number(rows[rows.length - 1]!.id);
    if (scanned >= budget) return [...kept, { id: cursor, continuation: true }];
  }
}
