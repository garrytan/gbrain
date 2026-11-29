/**
 * `creditable` and `bookCredit` (src/shadow/own-write-credit.ts): which part of a followed transaction's own write
 * counts the shadow seal may credit, given the frame the wrapper published for it.
 *
 * Protects: a count credited for a relation the frame gives no rows item for (the follower never re-read it), a count
 * credited next to an `invalid` or relation-level item (the follower re-reads a whole relation or gives up on the
 * frame), `page_projection_jobs` credited without a pages rows item (a job row has no follower relation of its own),
 * a relation the follower does not apply credited, and a credit step that throws into the shadow's caller.
 * Regression it catches: the seal holds over a write the follower never saw, so a restart trusts a stale mirror.
 * Why the end-to-end tests do not catch it: they drive one real frame shape at a time against a database; this file
 * walks every item shape and counts combination in memory, including the ones no engine member produces today
 * (an `invalid` item beside a rows item, a rows item for a relation the follower does not apply).
 * Seam: none. Both functions are pure over their arguments and a real `OwnWriteLedger`; the `onCredit` callback is
 * the production test seam of the credit state.
 * Not covered: that every job row names a page of its frame (test/e2e/own-write-credit-census.test.ts), and the
 * counts themselves (test/e2e/own-write-count-postgres.test.ts).
 */
import { describe, expect, test } from 'bun:test';
import { bookCredit, creditable, PROJECTION_JOBS, type OwnWriteCredit, type OwnWriteCreditRecord } from '../src/shadow/own-write-credit.ts';
import { OwnWriteLedger, type OwnCounts, type OwnWriteRequest } from '../src/core/postgres-engine/own-writes.ts';
import type { Invalidation } from '../src/shadow/invalidations.ts';

const rows = (relation: string, selector: Record<string, string> = { slug: 'a' }): Invalidation => ({ kind: 'rows', relation, selector, before_keys: null }) as Invalidation;
const relation = (name: string): Invalidation => ({ kind: 'relation', relation: name, reason: 'test' }) as Invalidation;
const invalid = (): Invalidation => ({ kind: 'invalid', reason: 'unmapped_write:test' }) as Invalidation;
const counts = (entries: Record<string, OwnCounts>): Map<string, OwnCounts> => new Map(Object.entries(entries));
const one: OwnCounts = [1n, 0n, 0n];
const applied = (...names: string[]): Pick<ReadonlySet<string>, 'has'> => new Set(names);
const entries = (m: ReadonlyMap<string, OwnCounts>): Array<[string, OwnCounts]> => [...m].sort(([a], [b]) => (a < b ? -1 : 1));

describe('creditable', () => {
  test('a null count, null items or null relations credit nothing', () => {
    expect(creditable(null, [rows('pages')], applied('pages')).size).toBe(0);
    expect(creditable(counts({ pages: one }), null, applied('pages')).size).toBe(0);
    expect(creditable(counts({ pages: one }), [rows('pages')], null).size).toBe(0);
  });

  test('a relation with a rows item that the follower applies is credited with its whole count', () => {
    const c: OwnCounts = [2n, 3n, 1n];
    expect(entries(creditable(counts({ tags: c }), [rows('tags')], applied('tags')))).toEqual([['tags', c]]);
  });

  test('a relation the frame holds no rows item for gets nothing, whatever else the frame holds', () => {
    expect(creditable(counts({ tags: one }), [rows('pages')], applied('tags', 'pages')).size).toBe(0);
    expect(creditable(counts({ tags: one }), [], applied('tags')).size).toBe(0);
  });

  test('a relation the follower does not apply gets nothing, even with a rows item', () => {
    expect(creditable(counts({ config: one }), [rows('config')], applied('pages')).size).toBe(0);
  });

  test('credit is per relation: the credited one is booked, the one without an item is not', () => {
    const out = creditable(counts({ pages: one, tags: one, config: one }), [rows('pages'), rows('tags')], applied('pages', 'tags', 'config'));
    expect(entries(out)).toEqual([['pages', one], ['tags', one]]);
  });

  test('an invalid item anywhere in the frame withdraws all credit', () => {
    expect(creditable(counts({ pages: one }), [rows('pages'), invalid()], applied('pages')).size).toBe(0);
    expect(creditable(counts({ pages: one }), [invalid(), rows('pages')], applied('pages')).size).toBe(0);
  });

  test('a relation-level item anywhere in the frame withdraws all credit, also for another relation', () => {
    expect(creditable(counts({ pages: one }), [rows('pages'), relation('pages')], applied('pages')).size).toBe(0);
    expect(creditable(counts({ tags: one }), [rows('tags'), relation('content_chunks')], applied('tags', 'content_chunks')).size).toBe(0);
  });

  test('a zero count is skipped, so a relation touched without a row change is not booked', () => {
    expect(creditable(counts({ pages: [0n, 0n, 0n] }), [rows('pages')], applied('pages')).size).toBe(0);
    expect(entries(creditable(counts({ pages: [0n, 0n, 0n], tags: one }), [rows('pages'), rows('tags')], applied('pages', 'tags')))).toEqual([['tags', one]]);
  });

  test('a count with only an update or only a delete is credited', () => {
    expect(creditable(counts({ pages: [0n, 1n, 0n] }), [rows('pages')], applied('pages')).get('pages')).toEqual([0n, 1n, 0n]);
    expect(creditable(counts({ pages: [0n, 0n, 1n] }), [rows('pages')], applied('pages')).get('pages')).toEqual([0n, 0n, 1n]);
  });

  describe('page_projection_jobs, which the follower carries through the pages row of the same page', () => {
    test('is credited when the follower applies pages and the frame holds a pages rows item', () => {
      expect(entries(creditable(counts({ [PROJECTION_JOBS]: one, pages: one }), [rows('pages')], applied('pages')))).toEqual([[PROJECTION_JOBS, one], ['pages', one]]);
    });

    test('is not credited by a rows item for the queue itself, since the follower has no such relation', () => {
      expect(creditable(counts({ [PROJECTION_JOBS]: one }), [rows(PROJECTION_JOBS)], applied(PROJECTION_JOBS)).size).toBe(0);
    });

    test('is not credited when the frame holds no pages item (a worker finishing a job, a tag-only frame)', () => {
      expect(creditable(counts({ [PROJECTION_JOBS]: one }), [], applied('pages')).size).toBe(0);
      expect(creditable(counts({ [PROJECTION_JOBS]: one, tags: one }), [rows('tags')], applied('pages', 'tags')).get(PROJECTION_JOBS)).toBeUndefined();
    });

    test('is not credited when the follower does not apply pages, whatever the frame holds', () => {
      expect(creditable(counts({ [PROJECTION_JOBS]: one }), [rows('pages')], applied(PROJECTION_JOBS)).size).toBe(0);
    });

    test('is not credited beside an invalid or relation-level item, even with a pages rows item', () => {
      expect(creditable(counts({ [PROJECTION_JOBS]: one }), [rows('pages'), invalid()], applied('pages')).size).toBe(0);
      expect(creditable(counts({ [PROJECTION_JOBS]: one }), [rows('pages'), relation('pages')], applied('pages')).size).toBe(0);
    });

    test('a zero queue count is skipped', () => {
      expect(creditable(counts({ [PROJECTION_JOBS]: [0n, 0n, 0n] }), [rows('pages')], applied('pages')).size).toBe(0);
    });
  });

  test('the input map is not changed', () => {
    const input = counts({ pages: one, tags: one });
    creditable(input, [rows('pages')], applied('pages'));
    expect(entries(input)).toEqual([['pages', one], ['tags', one]]);
  });
});

describe('bookCredit', () => {
  const request = (c: Map<string, OwnCounts> | null, backend: OwnWriteRequest['backend'] = { pid: '41', at: '2026-01-01 00:00:00+00' }): OwnWriteRequest => ({ counts: c, backend });
  const state = (extra: Partial<OwnWriteCredit> = {}): { credit: OwnWriteCredit; ledger: OwnWriteLedger; told: OwnWriteCreditRecord[] } => {
    const ledger = new OwnWriteLedger();
    const told: OwnWriteCreditRecord[] = [];
    return { ledger, told, credit: { ledger, relations: applied('pages', 'tags'), onCredit: (r) => { told.push(r); }, ...extra } };
  };

  test('books the credited part into the bucket the transaction opened in, and only that part', () => {
    const { credit, ledger, told } = state();
    const mark = ledger.mark();
    const bucket = ledger.open();
    bookCredit(credit, ledger, bucket, request(counts({ pages: one, tags: one, config: one })), [rows('pages')]);
    expect(entries(ledger.since(mark))).toEqual([['pages', one]]);
    expect(told).toHaveLength(1);
    expect(entries(told[0]!.credited)).toEqual([['pages', one]]);
  });

  test('tells onCredit the backend, the credited part and the items', () => {
    const { credit, ledger, told } = state();
    const items = [rows('pages'), rows('tags')];
    bookCredit(credit, ledger, ledger.open(), request(counts({ pages: one })), items);
    expect(told[0]!.backend).toEqual({ pid: '41', at: '2026-01-01 00:00:00+00' });
    expect(told[0]!.items).toEqual(items);
  });

  test('items null (the batch was not published) books nothing and tells onCredit an empty frame', () => {
    const { credit, ledger, told } = state();
    const mark = ledger.mark();
    bookCredit(credit, ledger, ledger.open(), request(counts({ pages: one })), null);
    expect(ledger.since(mark).size).toBe(0);
    expect(told).toHaveLength(1);
    expect(told[0]!.credited.size).toBe(0);
    expect(told[0]!.items).toEqual([]);
  });

  test('a frame with an invalid item books nothing', () => {
    const { credit, ledger, told } = state();
    const mark = ledger.mark();
    bookCredit(credit, ledger, ledger.open(), request(counts({ pages: one })), [rows('pages'), invalid()]);
    expect(ledger.since(mark).size).toBe(0);
    expect(told[0]!.credited.size).toBe(0);
  });

  test('no count in the request (the read failed) books nothing', () => {
    const { credit, ledger, told } = state();
    const mark = ledger.mark();
    bookCredit(credit, ledger, ledger.open(), request(null), [rows('pages')]);
    expect(ledger.since(mark).size).toBe(0);
    expect(told[0]!.credited.size).toBe(0);
  });

  test('no relations in the credit state (the seal count is not on) books nothing', () => {
    const { credit, ledger } = state({ relations: null });
    const mark = ledger.mark();
    bookCredit(credit, ledger, ledger.open(), request(counts({ pages: one })), [rows('pages')]);
    expect(ledger.since(mark).size).toBe(0);
  });

  test('two transactions in the same bucket add up', () => {
    const { credit, ledger } = state();
    const mark = ledger.mark();
    const bucket = ledger.open();
    bookCredit(credit, ledger, bucket, request(counts({ pages: [1n, 1n, 0n] })), [rows('pages')]);
    bookCredit(credit, ledger, bucket, request(counts({ pages: [0n, 2n, 1n] })), [rows('pages')]);
    expect(ledger.since(mark).get('pages')).toEqual([1n, 3n, 1n]);
  });

  test('a transaction that opened before a mark is not in since(mark)', () => {
    const { credit, ledger } = state();
    const bucket = ledger.open();
    const mark = ledger.mark();
    bookCredit(credit, ledger, bucket, request(counts({ pages: one })), [rows('pages')]);
    expect(ledger.since(mark).size).toBe(0);
  });

  test('never throws: an onCredit that throws, a ledger that throws, and counts that cannot be read', () => {
    const throwing = state({ onCredit: () => { throw new Error('seam'); } });
    const mark = throwing.ledger.mark();
    expect(() => bookCredit(throwing.credit, throwing.ledger, throwing.ledger.open(), request(counts({ pages: one })), [rows('pages')])).not.toThrow();
    // The credit was committed before the seam ran.
    expect(entries(throwing.ledger.since(mark))).toEqual([['pages', one]]);

    const broken = state();
    broken.ledger.commit = () => { throw new Error('ledger'); };
    expect(() => bookCredit(broken.credit, broken.ledger, broken.ledger.open(), request(counts({ pages: one })), [rows('pages')])).not.toThrow();

    const hostile = state();
    const bad = { get counts(): never { throw new Error('counts'); } } as unknown as OwnWriteRequest;
    expect(() => bookCredit(hostile.credit, hostile.ledger, hostile.ledger.open(), bad, [rows('pages')])).not.toThrow();
    expect(hostile.told).toHaveLength(0);
  });

  test('works without an onCredit', () => {
    const { credit, ledger } = state({ onCredit: undefined });
    const mark = ledger.mark();
    bookCredit(credit, ledger, ledger.open(), request(counts({ pages: one })), [rows('pages')]);
    expect(entries(ledger.since(mark))).toEqual([['pages', one]]);
  });
});
