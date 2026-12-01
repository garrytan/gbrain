/**
 * BrainEngine parity: a remote relationship-note read carries no dates and never reads the stored relationship projection (slice
 * g3, review pass 12 follow-up, review passes 13 and 14).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite, Postgres, the Rust arms) a remote world-only caller reads a relationship row whose temporal
 *    fields (ranges, first and last end, disputed, undated past, recorded and retired time) are all empty, and the row is the same
 *    bytes before and after a page the caller may not read (a private page, a page that names readers, a page in a source outside
 *    the grant, a page that was readable and is hidden now or deleted) asserts a dated start of that relationship. A link is
 *    admitted by its target and its origin under the caller's page policy, never by the stored projection: removing the stored state
 *    of the relationship leaves the remote rows unchanged. A local read still returns the dates of a state relationship a pack
 *    defines, in a process that has not loaded the pack.
 *  - Regression: the dates came from one stored projection that counted a transition from every origin (and, once recounted, from
 *    the no-caller policy), so a hidden origin's dated transition moved the visible row's dates, and a link was admitted only when
 *    the stored projection named it a state relationship.
 *  - Why existing coverage misses it: relationship-note-origin-source.test.ts counts raw rows and never reads a date, and
 *    link-temporal.test.ts reads dates written by readable origins only.
 *  - Seam: none. Pages, links and the dated evidence are written with putPage, addLinksBatch and applyTemporalEvidence; the
 *    read is the engine's, under a remote world-only caller with the member claim a remote operation sends.
 */
import { expect } from 'bun:test';
import type { BrainEngine, LinkBatchInput } from '../../src/core/engine.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { withMemberClaim } from '../../src/core/member-claim.ts';
import { applyTemporalEvidence, relationshipKeysForOrigin, writeManualTransitions } from '../../src/core/link-temporal-apply.ts';
import { setPackRelationSemantics } from '../../src/core/link-validity.ts';
import { createSource, parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string, type: string, frontmatter: Record<string, unknown> = {}) =>
  ({ type: type as never, title, compiled_truth: `${title}.`, timeline: '', frontmatter });

const CLAIM = { clientId: 'note-dates-client', sourceId: 'default', allowedSources: null };
const worldOnly = <T>(fn: () => Promise<T>) =>
  withRemoteCaller(true, () => withCallerAccess({ identity: [], audience: null, audienceIdentities: [] }, () => withMemberClaim(CLAIM, fn)));

const ALICE = 'people/ron-alice';
const NO_DATES = { last_end: null, end_upper_bound: false, temporal_ranges: null, temporal_semantics: null, temporal_disputed: null,
  temporal_undated_past: null, temporal_first_start: null, temporal_recorded_at: null, temporal_retired_at: null };
const ACME = 'companies/ron-acme';

parityTest('a remote relationship row carries no dates, so a page the caller may not read cannot move it', {
  methods: ['putPage', 'addLink', 'addLinksBatch', 'writeManualLinkTransitions', 'applyLinkTemporalRows', 'readLinkRelationshipEvidence',
    'writeLinkRelationshipState', 'linkRelationshipKeysForOrigin', 'listRelationshipNoteRows'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await createSource(engine, backend, 'source-b');
  await engine.putPage(ALICE, page('Ron Alice', 'person'));
  await engine.putPage(ACME, page('Ron Acme', 'company'));
  await engine.addLink(ALICE, ACME, 'works at', 'works_at', 'manual');
  await writeManualTransitions(engine, { from: ALICE, to: ACME, linkType: 'works_at', sourceId: 'default' }, { validFrom: '2020-01-01', validUntil: '2022-06-30' });
  const subjects = [{ slug: ALICE, source_id: 'default' }];
  const read = async () => JSON.stringify(await worldOnly(() =>
    engine.listRelationshipNoteRows(subjects, { excludePrivate: true, targetSources: ['default'], originSources: ['default'] } as never)));
  const assertFrom = async (slug: string, frontmatter: Record<string, unknown>, since: string, sourceId = 'default') => {
    const origin = await engine.putPage(slug, page(slug, 'note', { ...frontmatter, employer: [{ slug: ALICE, since }] }), { sourceId });
    const rows: LinkBatchInput[] = [{ from_slug: ALICE, to_slug: ACME, link_type: 'works_at', context: 'frontmatter.employer', link_source: 'frontmatter',
      origin_slug: slug, origin_field: 'employer', from_source_id: 'default', to_source_id: 'default', origin_source_id: sourceId }];
    await engine.addLinksBatch(rows);
    await applyTemporalEvidence(engine, origin, rows, await relationshipKeysForOrigin(engine, Number(origin.id)));
  };
  const before = await read();
  // Pages the caller may not read from the start: their dated starts were never counted.
  await assertFrom('notes/ron-hush-origin', { visibility: 'private' }, '2015-05-05');
  const afterPrivate = await read();
  await assertFrom('notes/ron-readers-origin', { readable_by: ['member:dana-member'] }, '2016-06-06');
  const afterReaders = await read();
  await assertFrom('notes/ron-other-source-origin', {}, '2017-07-07', 'source-b');
  const afterOtherSource = await read();
  // Pages the caller could read when their dated start was counted, and may not read now: the row must read as if they were never counted.
  const counted = async (slug: string, since: string) => {
    await assertFrom(slug, {}, since);
    const seen = await read();
    expect(JSON.parse(seen)).toHaveLength(2);
    expect(seen).not.toContain(since);
  };
  await counted('notes/ron-edited-origin', '2014-04-04');
  await engine.putPage('notes/ron-edited-origin', page('Ron Edited Origin', 'note', { visibility: 'private', employer: [{ slug: ALICE, since: '2014-04-04' }] }));
  const afterEditedPrivate = await read();
  await counted('notes/ron-gone-origin', '2013-03-03');
  await engine.softDeletePage('notes/ron-gone-origin');
  const afterDeleted = await read();
  await counted('notes/ron-readers-edit-origin', '2012-02-02');
  await engine.putPage('notes/ron-readers-edit-origin', page('Ron Readers Edit Origin', 'note', { readable_by: ['member:dana-member'], employer: [{ slug: ALICE, since: '2012-02-02' }] }));
  const afterEditedReaders = await read();
  expect(JSON.parse(before)).toHaveLength(1);
  expect(JSON.parse(before)[0]).toMatchObject(NO_DATES);
  expect({ afterPrivate, afterReaders, afterOtherSource, afterEditedPrivate, afterDeleted, afterEditedReaders })
    .toEqual({ afterPrivate: before, afterReaders: before, afterOtherSource: before, afterEditedPrivate: before, afterDeleted: before, afterEditedReaders: before });
  return { rows: JSON.parse(before).length, unchanged: true };
});

parityTest('a remote relationship note read admits a link by its target and origin, whatever the stored relationship state says', {
  methods: ['putPage', 'addLink', 'writeManualLinkTransitions', 'writeLinkRelationshipState', 'listRelationshipNoteRows'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  await engine.putPage(ALICE, page('Ron Alice', 'person'));
  await engine.putPage(ACME, page('Ron Acme', 'company'));
  await engine.putPage('companies/ron-other', page('Ron Other', 'company'));
  await engine.addLink(ALICE, ACME, 'works at', 'works_at', 'manual');
  await writeManualTransitions(engine, { from: ALICE, to: ACME, linkType: 'works_at', sourceId: 'default' }, { validFrom: '2020-01-01', validUntil: '2022-06-30' });
  // A link of a type with no stored relationship state.
  await engine.addLink(ALICE, 'companies/ron-other', 'mentions', 'mentions', 'manual');
  const subjects = [{ slug: ALICE, source_id: 'default' }];
  const read = async () => (await worldOnly(() =>
    engine.listRelationshipNoteRows(subjects, { excludePrivate: true, targetSources: ['default'], originSources: ['default'] } as never)))
    .map(r => `${r.to_slug}:${r.link_type}`).sort();
  const withState = await read();
  const ids = [ALICE, ACME].map(async slug => Number((await engine.getPage(slug))!.id));
  const [from, to] = await Promise.all(ids);
  await engine.writeLinkRelationshipState({ upserts: [], changed: 0,
    removals: (['all', 'world'] as const).map(scope => ({ from_page_id: from!, to_page_id: to!, link_type: 'works_at', scope })) });
  const withoutState = await read();
  expect(withState).toEqual(['companies/ron-acme:works_at', 'companies/ron-other:mentions']);
  expect(withoutState).toEqual(withState);
  return { withState, withoutState };
});

parityTest('a local relationship note read keeps the dates of a pack-defined state relationship in a process that has not loaded the pack', {
  methods: ['putPage', 'addLink', 'writeManualLinkTransitions', 'listRelationshipNoteRows'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  await engine.putPage(ALICE, page('Ron Alice', 'person'));
  await engine.putPage('people/ron-boss', page('Ron Boss', 'person'));
  setPackRelationSemantics(new Map([['reports_to', 'state'], ['manages', 'state']]));
  try {
    await engine.addLink(ALICE, 'people/ron-boss', 'reports to', 'reports_to', 'manual');
    await writeManualTransitions(engine, { from: ALICE, to: 'people/ron-boss', linkType: 'reports_to', sourceId: 'default' }, { validFrom: '2021-02-03', validUntil: '2023-04-05' });
  } finally { setPackRelationSemantics(new Map()); }
  const rows = await engine.listRelationshipNoteRows([{ slug: ALICE, source_id: 'default' }], { excludePrivate: false });
  const dates = rows.map(r => ({ to: r.to_slug, type: r.link_type, ranges: r.temporal_ranges, first: r.temporal_first_start, end: r.last_end }));
  expect(dates).toEqual([{ to: 'people/ron-boss', type: 'reports_to', ranges: '{[2021-02-03,2023-04-05)}', first: '2021-02-03', end: '2023-04-05' }]);
  return dates;
});

parityTest('a remote relationship note read carries no dates and the same rows with or without a deleted dated origin, on a strict and on a relaxed brain, in and out of a held transaction', {
  methods: ['putPage', 'addLink', 'addLinksBatch', 'writeManualLinkTransitions', 'applyLinkTemporalRows', 'readLinkRelationshipEvidence',
    'writeLinkRelationshipState', 'linkRelationshipKeysForOrigin', 'listRelationshipNoteRows', 'setConfig', 'softDeletePage', 'transaction'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  // A relaxed brain forwards the client's page privacy flag as sent (false): the read has no page policy, yet the caller is remote.
  await engine.setConfig('search.remote_private_pages', 'visible');
  await engine.putPage(ALICE, page('Ron Alice', 'person'));
  await engine.putPage(ACME, page('Ron Acme', 'company'));
  await engine.addLink(ALICE, ACME, 'works at', 'works_at', 'manual');
  await writeManualTransitions(engine, { from: ALICE, to: ACME, linkType: 'works_at', sourceId: 'default' }, { validFrom: '2020-01-01', validUntil: '2022-06-30' });
  const subjects = [{ slug: ALICE, source_id: 'default' }];
  const modes = { strict: true, relaxed: false } as const;
  const readIn = (db: BrainEngine, excludePrivate: boolean) => withRemoteCaller(true, () => (excludePrivate
    ? withCallerAccess({ identity: [], audience: null, audienceIdentities: [] }, () => withMemberClaim(CLAIM, () =>
      db.listRelationshipNoteRows(subjects, { excludePrivate, targetSources: ['default'], originSources: ['default'] } as never)))
    : withMemberClaim(CLAIM, () => db.listRelationshipNoteRows(subjects, { excludePrivate, targetSources: ['default'], originSources: ['default'] } as never))));
  const readAll = async () => {
    const out: Record<string, string> = {};
    for (const [mode, excludePrivate] of Object.entries(modes)) {
      out[`${mode}`] = JSON.stringify(await readIn(engine, excludePrivate));
      out[`${mode}-held`] = JSON.stringify(await engine.transaction(tx => readIn(tx, excludePrivate)));
    }
    return out;
  };
  const assertFrom = async (slug: string, frontmatter: Record<string, unknown>, since: string) => {
    const origin = await engine.putPage(slug, page(slug, 'note', { ...frontmatter, employer: [{ slug: ALICE, since }] }));
    const rows: LinkBatchInput[] = [{ from_slug: ALICE, to_slug: ACME, link_type: 'works_at', context: 'frontmatter.employer', link_source: 'frontmatter',
      origin_slug: slug, origin_field: 'employer', from_source_id: 'default', to_source_id: 'default', origin_source_id: 'default' }];
    await engine.addLinksBatch(rows);
    await applyTemporalEvidence(engine, origin, rows, await relationshipKeysForOrigin(engine, Number(origin.id)));
  };
  const before = await readAll();
  for (const [key, text] of Object.entries(before)) {
    const rows = JSON.parse(text);
    expect({ key, n: rows.length }).toEqual({ key, n: 1 });
    expect({ key, row: rows[0] }).toMatchObject({ key, row: NO_DATES });
  }
  // A readable origin with a different dated start, then deleted; and an origin private from the start, then deleted.
  await assertFrom('notes/ron-dated-origin', {}, '2014-04-04');
  await assertFrom('notes/ron-hush-dated-origin', { visibility: 'private' }, '2013-03-03');
  await engine.softDeletePage('notes/ron-dated-origin');
  await engine.softDeletePage('notes/ron-hush-dated-origin');
  const after = await readAll();
  expect(after).toEqual(before);
  expect(JSON.stringify(after)).not.toMatch(/2014-04-04|2013-03-03|2020-01-01|2022-06-30/);
  return { rows: Object.keys(before).length, unchanged: true };
});
