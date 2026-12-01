/**
 * BrainEngine parity: a remote read of the belief history keeps an event only when the allowlist table lists its kind and every field
 * it carries, and hides one whose renamed pages, absorbed lifetime or unlisted field the caller may not read (slice g3, review pass 7).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm a remote read hides a `page.renamed` event whose `old_slug` or `new_slug` names no page or a page the caller
 *    may not read, whose `absorbed_lifetime` has ended, that carries a field the table does not list, or whose kind the table does not
 *    list, and the bulk retier summary variant; it reads one whose two slugs name pages it may read. It hides each
 *    of them before the limit and the cursor. (The totals of a summary are removed above the engine: test/belief-history-remote-fields.test.ts.)
 *    Since pass 9 the read keeps a rename only when both of its slugs name a page the caller may read now (a vacant old slug is hidden), and
 *    never the bulk retier summary: an event is returned only when it names no subject other than its own.
 *  - Regression: the first grammar read only a fact's `entity`, so a rename that named a private page on its old slug, or an ended
 *    absorbed lifetime, was read as plain content.
 *  - Why existing coverage misses it: belief-history-remote-read.test.ts writes fact and link events; none has the rename payload.
 *  - Seam: none. Pages and events are written with typed members, in the shape the rename writers append (rename-collision.ts,
 *    renames.ts); the read is the engine's.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { BeliefEventInsertRow } from '../../src/core/engine-sql/belief-ledger.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note' as const, title, compiled_truth: `${title}.`, timeline: '', frontmatter });
const PUB = '00000000-0000-4000-8000-0000000000e1';
const LT = { open: '00000000-0000-4000-8000-0000000000f1', other: '00000000-0000-4000-8000-0000000000f2', ended: '00000000-0000-4000-8000-0000000000f3', hidden: '00000000-0000-4000-8000-0000000000f4' };
const pageKey = (lifetime: string) => JSON.stringify(['p', `L:${lifetime}`]);

const rename = (inc: string, key: string, ord: number, value: Record<string, unknown>, over: Partial<BeliefEventInsertRow> = {}): BeliefEventInsertRow => ({
  event_key: key, source_id: 'default', source_incarnation: inc, page_lifetime: LT.open, slug: 'notes/rf-open', subject_kind: 'page', subject_key: pageKey(LT.open),
  event_type: 'page.renamed', origin: 'live', trust_tier: 'owner', writer_tier: null, tier_basis: 'row', visibility: 'world', publication_id: PUB, ord, source_time: null,
  valid_from: null, valid_until: null, value: JSON.stringify(value), value_hash: `vh${ord}`, prior_hash: null, state_hash: `sh${ord}`,
  cause: JSON.stringify({ op: 'sync_rename' }), claim_fp: null, purged: false, redacted_fields: null, ...over,
});

parityTest('a remote belief history read hides a rename that names a private page or an ended lifetime, or carries a field the table lacks, before the limit and the cursor', {
  methods: ['putPage', 'mintBeliefLifetime', 'endBeliefLifetime', 'insertBeliefEvents', 'markBeliefCommits', 'readBeliefHistoryRows'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const ids: Record<string, number> = {};
  for (const [slug, fm] of [['notes/rf-open', {}], ['notes/rf-other', {}], ['notes/rf-ended', {}], ['notes/rf-hidden', { visibility: 'private' }], ['notes/rf-before', {}]] as const) {
    await engine.putPage(slug, page(slug, fm));
    ids[slug] = (await engine.getPage(slug))!.id;
  }
  const inc = (await engine.readLedgerSource('default'))!.incarnation;
  for (const [lifetime, slug] of [[LT.open, 'notes/rf-open'], [LT.other, 'notes/rf-other'], [LT.ended, 'notes/rf-ended'], [LT.hidden, 'notes/rf-hidden']] as const)
    await engine.mintBeliefLifetime({ lifetime, sourceId: 'default', incarnation: inc, slug, pageId: ids[slug]! });
  await engine.endBeliefLifetime(LT.ended);

  const summary = (ord: number): BeliefEventInsertRow => ({
    ...rename(inc, `ec${ord.toString(16).padStart(2, '0')}`, ord, { summary: true, subjects: 7, to: { unknown: 7 } }),
    event_type: 'trust.retiered', cause: JSON.stringify({ op: 'trust_backfill', manifest: true }),
  });
  // Hidden events lead, in the shapes the rename writers append, then the readable ones.
  await engine.insertBeliefEvents([
    rename(inc, 'ec01', 1, { old_slug: 'notes/rf-hidden', new_slug: 'notes/rf-open' }),
    rename(inc, 'ec02', 2, { old_slug: 'notes/rf-gone', new_slug: 'notes/rf-hidden' }),
    rename(inc, 'ec03', 3, { old_slug: 'notes/rf-gone', new_slug: 'notes/rf-open', absorbed_lifetime: LT.ended }),
    rename(inc, 'ec04', 4, { old_slug: 'notes/rf-gone', new_slug: 'notes/rf-open', absorbed_lifetime: LT.hidden }),
    rename(inc, 'ec05', 5, { old_slug: 'notes/rf-gone', new_slug: 'notes/rf-open', note: 'free text' }),
    rename(inc, 'ec06', 6, { old_slug: 'notes/rf-gone', new_slug: 'notes/rf-open' }, { event_type: 'page.teleported' }),
    rename(inc, 'ec07', 7, { old_slug: 'notes/rf-gone', new_slug: 'notes/rf-open' }, { cause: JSON.stringify({ op: 'sync_rename', note: 'free text' }) }),
    rename(inc, 'ec08', 8, { old_slug: 'notes/rf-gone', new_slug: 'notes/rf-open' }),
    rename(inc, 'ec09', 9, { old_slug: 'notes/rf-before', new_slug: 'notes/rf-open', absorbed_lifetime: LT.other }),
    rename(inc, 'ec0b', 11, { old_slug: 'notes/rf-before', new_slug: 'notes/rf-ended' }),
    summary(10),
  ]);
  await engine.markBeliefCommits([PUB]);

  const base = { sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 50, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false };
  const read = async (over: Record<string, unknown>) =>
    (await engine.readBeliefHistoryRows({ ...base, remote: true, ...over } as never)).map(r => ({
      id: Number(r.id), type: String(r.event_type), value: r.value, valueHash: r.value_hash, prior: r.prior_hash, state: r.state_hash,
    }));
  const all = await read({});
  const shape = (rows: typeof all) => rows.map(r => ({ type: r.type, value: typeof r.value === 'string' ? JSON.parse(r.value) : r.value }));
  // The two renames whose slugs name readable pages; a vacant old slug and the bulk summary are hidden.
  expect(shape(all)).toEqual([
    { type: 'page.renamed', value: { old_slug: 'notes/rf-before', new_slug: 'notes/rf-open', absorbed_lifetime: LT.other } },
    { type: 'page.renamed', value: { old_slug: 'notes/rf-before', new_slug: 'notes/rf-ended' } },
  ]);
  // One at a time, whatever hidden events lead; a cursor past the last readable event, and a limit that only hidden events could fill, read nothing.
  const walked: number[] = [];
  let cursor = 0;
  for (let i = 0; i < 12; i += 1) {
    const one = await read({ limit: 1, afterId: cursor });
    if (one.length === 0) break;
    walked.push(one[0]!.id);
    cursor = one[0]!.id;
  }
  expect(walked).toEqual(all.map(r => r.id));
  expect(await read({ afterId: cursor })).toEqual([]);
  // A caller that reads locally sees every event, the summary with its totals.
  const everything = (await engine.readBeliefHistoryRows({ ...base, remote: false } as never)).length;
  expect(everything).toBeGreaterThanOrEqual(all.length + 9);
  return { shape: shape(all), walked: walked.length, everything };
});
