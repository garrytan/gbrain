/**
 * BrainEngine parity: the dates of a visible relationship row count only the origins the caller may read (slice g3, review
 * pass 12 follow-up).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite, Postgres, the Rust arms) a remote world-only caller reads a relationship row whose dates
 *    are the same bytes before and after a page the caller may not read (a private page, a page that names readers, a page
 *    in a source outside the grant) asserts a dated start of that relationship. The hidden origin changes no date, range,
 *    first start or recorded time of the visible row.
 *  - Regression: the dates came from one stored projection that counted a transition from every origin, so a hidden
 *    origin's dated transition moved the visible row's dates and told the caller the origin existed.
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
import { createSource, parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string, type: string, frontmatter: Record<string, unknown> = {}) =>
  ({ type: type as never, title, compiled_truth: `${title}.`, timeline: '', frontmatter });

const CLAIM = { clientId: 'note-dates-client', sourceId: 'default', allowedSources: null };
const worldOnly = <T>(fn: () => Promise<T>) =>
  withRemoteCaller(true, () => withCallerAccess({ identity: [], audience: null, audienceIdentities: [] }, () => withMemberClaim(CLAIM, fn)));

const ALICE = 'people/ron-alice';
const ACME = 'companies/ron-acme';

parityTest('a hidden origin that asserts a dated start leaves the dates of a visible relationship row byte-identical', {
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
    expect(seen).not.toBe(before);
    expect(seen).toContain(`[${since},`);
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
  expect({ afterPrivate, afterReaders, afterOtherSource, afterEditedPrivate, afterDeleted, afterEditedReaders })
    .toEqual({ afterPrivate: before, afterReaders: before, afterOtherSource: before, afterEditedPrivate: before, afterDeleted: before, afterEditedReaders: before });
  return { rows: JSON.parse(before).length, unchanged: true };
});
