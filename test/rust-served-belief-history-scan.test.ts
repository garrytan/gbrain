/**
 * The server's belief history scan (served/remote-belief-history.ts, multi-user lane L3, slice g3): a remote caller's
 * raw history read answers the rows it may read and nothing of the rest, and the continuation is the server's.
 *
 * 1. Protects: readable rows come back in the order the store read them, at most `limit` of them; unreadable rows are
 *    skipped across batches, so a run of them neither ends the answer early nor shows in it; a call that reads a
 *    budget of raw rows with fewer readable rows than its limit ends with one marker `{ id, continuation: true }`
 *    (the last raw id read, nothing else) that the caller's cursor can resume from; a cursor, newest-first reads and a
 *    short last batch are followed; a cancelled call stops before its next batch.
 * 2. Fails on: an answer that holds an unreadable row or its id; one that stops at the first batch with no readable
 *    row; one that reads past its limit; a marker that carries more than the id; or a scan that keeps reading after
 *    its budget or a cancel.
 * 3. Seam: a fake store read (rows by id) and a fake visibility rule; the engine reads are the served tests'.
 */
import { describe, expect, test } from 'bun:test';
import { readVisibleBeliefHistory } from '../src/core/rust-engine/served/remote-belief-history.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';

type Raw = Record<string, unknown>;

/** A store of `count` rows with ids 1..count, read as the store reads: after / before an id, `limit` rows, oldest or newest first. */
function store(count: number) {
  const reads: Raw[] = [];
  const rows = Array.from({ length: count }, (_, i) => ({ id: i + 1, subject_key: `k${i + 1}` }));
  const read = async (spec: Raw) => {
    reads.push(spec);
    const after = Number(spec.afterId ?? 0);
    const before = spec.beforeId === null || spec.beforeId === undefined ? Infinity : Number(spec.beforeId);
    const found = rows.filter(r => r.id > after && r.id < before);
    return (spec.descending === true ? [...found].reverse() : found).slice(0, Number(spec.limit)).map(r => ({ ...r }));
  };
  return { read, reads };
}
const only = (allowed: (id: number) => boolean) => async (rows: Raw[]) => rows.filter(r => allowed(Number(r.id)));
const ids = (rows: Raw[]) => rows.map(r => r.id);
const spec = (over: Raw = {}): Raw => ({ sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 1000, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false, ...over });

describe('the server belief history scan', () => {
  test('readable rows come back in order up to the limit, and a short history ends the answer', async () => {
    const { read } = store(30);
    expect(ids(await readVisibleBeliefHistory(read, only(id => id % 3 === 0), spec()))).toEqual([3, 6, 9, 12, 15, 18, 21, 24, 27, 30]);
    expect(ids(await readVisibleBeliefHistory(read, only(id => id % 3 === 0), spec({ limit: 4 })))).toEqual([3, 6, 9, 12]);
    expect(ids(await readVisibleBeliefHistory(read, only(id => id % 3 === 0), spec({ afterId: 12, limit: 2 })))).toEqual([15, 18]);
    expect(await readVisibleBeliefHistory(read, only(() => false), spec())).toEqual([]);
  });

  test('a run of unreadable rows is read across batches and shows nothing', async () => {
    const { read, reads } = store(450);
    // 400 unreadable rows lead: the first batch of 100 holds no readable row, and the answer still finds the one after them.
    expect(await readVisibleBeliefHistory(read, only(id => id > 400 && id <= 410), spec({ limit: 3 }))).toEqual([
      { id: 401, subject_key: 'k401' }, { id: 402, subject_key: 'k402' }, { id: 403, subject_key: 'k403' },
    ]);
    expect(reads.map(r => r.afterId)).toEqual([0, 100, 200, 300, 400]);
    expect(reads.every(r => r.limit === 100)).toBe(true);
  });

  test('a scan with no readable row in its budget ends with one marker that holds the last id read and nothing else', async () => {
    const { read, reads } = store(2000);
    const answer = await readVisibleBeliefHistory(read, only(() => false), spec({ limit: 5 }));
    expect(answer).toEqual([{ id: 500, continuation: true }]);
    expect(reads).toHaveLength(5);
    // The marker resumes the read; a readable row after it is found, with no marker once the limit is met.
    expect(await readVisibleBeliefHistory(read, only(id => id === 700), spec({ limit: 5, afterId: 500 }))).toEqual([{ id: 700, subject_key: 'k700' }, { id: 1000, continuation: true }]);
    // Readable rows found before the budget ran out stay in the answer, ahead of the marker.
    expect((await readVisibleBeliefHistory(read, only(id => id === 20), spec({ limit: 5 }))).map(r => r.id)).toEqual([20, 500]);
    // The marker is also sent when the budget is one batch of a large limit.
    expect((await readVisibleBeliefHistory(read, only(() => false), spec({ limit: 600 })))).toEqual([{ id: 600, continuation: true }]);
  });

  test('a newest-first read follows beforeId, and a history that ends in a full batch has no marker', async () => {
    const { read } = store(100);
    expect(ids(await readVisibleBeliefHistory(read, only(id => id % 10 === 0), spec({ descending: true, beforeId: 95, limit: 3 })))).toEqual([90, 80, 70]);
    expect(ids(await readVisibleBeliefHistory(read, only(() => false), spec({ limit: 100 })))).toEqual([]);
    expect(ids(await readVisibleBeliefHistory(read, only(id => id === 1), spec({ descending: true, limit: 100 })))).toEqual([1]);
  });

  test('a cancelled call stops before it reads a batch', async () => {
    const { read, reads } = store(300);
    const ctrl = new AbortController();
    let batches = 0;
    const visible = async (rows: Raw[]) => { batches += 1; if (batches === 1) ctrl.abort(); return rows.filter(() => false); };
    const outcome = await withRequestSignal(ctrl.signal, () => readVisibleBeliefHistory(read, visible, spec({ limit: 5 }))).then(() => 'answered', (e: { name?: string }) => String(e.name));
    expect({ outcome, reads: reads.length }).toEqual({ outcome: 'AbortError', reads: 1 });
  });
});
