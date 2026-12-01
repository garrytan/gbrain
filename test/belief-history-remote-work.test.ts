/**
 * The work of a remote belief history read is bounded by the size of the events it judges, whatever their text holds.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a remote read of the belief history (readBeliefHistoryRows with `remote`) finds the pages an event names by the grammar of
 *    its writers (belief-history-refs.ts), so each reference is one lookup. A link text of many quotes or many `S:` markers is free text
 *    and costs nothing, a reference of a very long slug is one lookup, and a run of hidden events is judged a chunk at a time with
 *    one statement for each kind of page, not one for each event.
 *  - Regression: a read that scans stored text for slug refs makes a lookup for each place a slug could end (one for each quote), so one
 *    ref and a run of quotes in an ordinary link text costs work and memory in proportion to the quotes, on a read with a limit of 1.
 *  - Why existing coverage misses it: the parity tests (engine-parity/belief-history-remote-read.test.ts) compare answers, not work.
 *  - Seam: the statements the read sends to the engine are counted (a pass-through of executeRaw); no time is measured.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BeliefEventInsertRow } from '../src/core/engine-sql/belief-ledger.ts';
import { eventRefs, parseRef } from '../src/core/engine-sql/belief-history-refs.ts';
import { readBeliefHistoryRows } from '../src/core/engine-sql/trust-tier-reads.ts';

let engine: PGLiteEngine;
let inc: string;
const PUB = '00000000-0000-4000-8000-0000000000c1';
const OPEN = '00000000-0000-4000-8000-0000000000e1';
const SHUT = '00000000-0000-4000-8000-0000000000e2';

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (const [slug, fm] of [['notes/bw-open', {}], ['notes/bw-private', { visibility: 'private' }]] as const) {
    await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug}.`, timeline: '', frontmatter: fm });
  }
  inc = (await engine.readLedgerSource('default'))!.incarnation;
  for (const [lifetime, slug] of [[OPEN, 'notes/bw-open'], [SHUT, 'notes/bw-private']] as const) {
    await engine.mintBeliefLifetime({ lifetime, sourceId: 'default', incarnation: inc, slug, pageId: (await engine.getPage(slug))!.id });
  }
}, 60_000);

afterAll(async () => { await engine.disconnect(); });

let ord = 0;
/** A link key over two page lifetimes, the way the writers make it. */
const lk = (kind: string, from = OPEN, to = OPEN) => JSON.stringify(['l', `L:${from}`, `L:${to}`, kind, null, null]);
const label = (from = 'notes/bw-open', to = 'notes/bw-open') => ({ from: ['default', from], to: ['default', to] });
const event = (kind: string, over: Partial<BeliefEventInsertRow> = {}): BeliefEventInsertRow => {
  ord += 1;
  return {
    event_key: ord.toString(16).padStart(8, '0'), source_id: 'default', source_incarnation: inc, page_lifetime: OPEN, slug: 'notes/bw-open', subject_kind: 'link',
    subject_key: lk(kind), event_type: 'link.asserted', origin: 'live', trust_tier: 'owner', writer_tier: null, tier_basis: 'row',
    visibility: 'world', publication_id: PUB, ord, source_time: null, valid_from: null, valid_until: null,
    value: JSON.stringify({ link_kind: kind }), value_hash: `vh${ord}`, prior_hash: null, state_hash: `sh${ord}`,
    cause: JSON.stringify({ op: 'put_page', label: label() }), claim_fp: null, purged: false, redacted_fields: null, ...over,
  };
};

/** One remote read, with the statements it sent to the engine. */
async function counted(over: Record<string, unknown>) {
  const sent: Array<{ sql: string; params: unknown[] }> = [];
  const spy = { executeRaw: <T>(sql: string, params?: unknown[]) => { sent.push({ sql, params: params ?? [] }); return engine.executeRaw<T>(sql, params); } };
  const got = await readBeliefHistoryRows(spy as never, { sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 50, recordedAfter: null, recordedUntil: null,
    subjectKeys: null, beforeId: null, descending: false, remote: true, ...over } as never);
  // The pages looked up: the elements of the arrays the lookups were sent.
  const looked = sent.filter(s => /unnest\(/.test(s.sql)).flatMap(s => s.params.filter((p): p is string[] => Array.isArray(p)).flatMap(a => a));
  return { got, statements: sent.length, looked };
}

describe('the work of a remote belief history read', () => {
  test('a reference is one slug whatever the text around it holds, so quotes and markers in a link text cost no lookup', async () => {
    const hostile = `S:${inc}:notes/bw-open ${'"'.repeat(32_768)}${'S:'.repeat(2_000)}`;
    const value = { link_kind: 'quotes', context: hostile };
    const named = eventRefs({ subject_kind: 'link', event_type: 'link.asserted', subject_key: lk('quotes'), value, cause: { op: 'put_page', label: label() } });
    expect(named?.refs).toHaveLength(2);
    expect(parseRef(`S:${inc}:${'"'.repeat(32_768)}`)).toEqual({ incarnation: inc, slug: '"'.repeat(32_768) });
    await engine.insertBeliefEvents([event('quotes', { value: JSON.stringify(value) })]);
    await engine.markBeliefCommits([PUB]);
    const one = await counted({ limit: 1, subjectKey: lk('quotes') });
    expect(one.got).toHaveLength(1);
    // The page the event names (its key's two lifetimes are one page): a lookup of a pair or two, not one for each quote.
    expect(one.looked.length).toBeGreaterThan(0);
    expect(one.looked.length).toBeLessThanOrEqual(6);
  });

  test('a reference of a slug as long as the text allows is one lookup, read whole', async () => {
    const long = `notes/bw-${'x'.repeat(200_000)}`;
    const key = JSON.stringify(['p', `S:${inc}:${long}`]);
    const named = eventRefs({ subject_kind: 'page', event_type: 'page.published', subject_key: key, value: null, cause: { op: 'put_page' } });
    expect(named?.refs).toEqual([{ incarnation: inc, slug: long }]);
  });

  test('a run of hidden events is judged a chunk at a time, one statement for each kind of page', async () => {
    const hiddenKey = (i: number) => lk(`hid${i}`, OPEN, SHUT);
    const hidden = Array.from({ length: 300 }, (_, i) => event(`hid${i}`, { subject_key: hiddenKey(i), cause: JSON.stringify({ op: 'put_page', label: label('notes/bw-open', 'notes/bw-private') }) }));
    await engine.insertBeliefEvents([...hidden, event('visible-after-the-run')]);
    await engine.markBeliefCommits([PUB]);
    const run = await counted({ limit: 1, subjectKeys: [lk('visible-after-the-run'), ...Array.from({ length: 300 }, (_, i) => hiddenKey(i))] });
    expect(run.got.map(r => String(r.subject_key))).toEqual([lk('visible-after-the-run')]);
    // 301 events in chunks of 32: ten chunks, and for each at most the event fetch, the incarnation read and one lookup of slug refs.
    expect(run.statements).toBeLessThanOrEqual(10 * 4);
    // Each lookup holds the distinct pages of its chunk (one page: the private one), never one for each event.
    expect(run.looked.length).toBeLessThanOrEqual(10 * 2 + 4);
  });
});
