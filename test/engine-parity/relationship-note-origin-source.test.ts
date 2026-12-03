/**
 * BrainEngine parity: the relationship-note read judges a link by its origin page as well as its target (slice g3, review pass 11
 * follow-up).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite, Postgres, the Rust arms) a remote world-only caller whose grant is the source `default` reads the
 *    same number of raw note rows for a relationship before and after a second assertion of it (same endpoints, same type) is
 *    written from a world page in `source-b`, a source outside the grant: a link whose origin page the caller may not read changes
 *    no row count. A link from an origin page inside the grant is counted.
 *  - Regression: the read kept links by their target's source and left the origin unchecked, so the extra assertion from the
 *    ungranted source added a second raw row, which told the caller the origin page existed.
 *  - Why existing coverage misses it: served-remote-g1-link-notes.test.ts reads links whose origin is none or a readable page of the
 *    caller's own source.
 *  - Seam: none. Pages, links and transitions are written with putPage, addLink and writeManualTransitions; the read is the engine's,
 *    under a remote world-only caller with the member claim a remote operation sends.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { withMemberClaim } from '../../src/core/member-claim.ts';
import { writeManualTransitions } from '../../src/core/link-temporal-apply.ts';
import { createSource, parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string, type: string) => ({ type: type as never, title, compiled_truth: `${title}.`, timeline: '' });

const CLAIM = { clientId: 'note-origin-client', sourceId: 'default', allowedSources: null };
const worldOnly = <T>(fn: () => Promise<T>) =>
  withRemoteCaller(true, () => withCallerAccess({ identity: [], audience: null, audienceIdentities: [] }, () => withMemberClaim(CLAIM, fn)));

parityTest('a second assertion of a relationship from a page outside the grant leaves the raw note rows unchanged', {
  methods: ['putPage', 'addLink', 'writeManualLinkTransitions', 'listRelationshipNoteRows'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await createSource(engine, backend, 'source-b');
  await engine.putPage('people/ron-alice', page('Ron Alice', 'person'));
  await engine.putPage('companies/ron-acme', page('Ron Acme', 'company'));
  await engine.putPage('notes/ron-origin-a', page('Ron Origin A', 'note'));
  await engine.putPage('notes/ron-origin-b', page('Ron Origin B', 'note'), { sourceId: 'source-b' });
  await engine.addLink('people/ron-alice', 'companies/ron-acme', 'works at', 'works_at', 'manual');
  await writeManualTransitions(engine, { from: 'people/ron-alice', to: 'companies/ron-acme', linkType: 'works_at', sourceId: 'default' }, { validFrom: '2020-01-01', validUntil: '2022-06-30' });
  const subjects = [{ slug: 'people/ron-alice', source_id: 'default' }];
  // The grant a remote caller's read carries: the served arm sets both lists from the claim; in process the caller names them.
  const read = async () => (await worldOnly(() => engine.listRelationshipNoteRows(subjects, { excludePrivate: true, targetSources: ['default'], originSources: ['default'] } as never))).length;
  const manual = await read();
  await engine.addLink('people/ron-alice', 'companies/ron-acme', 'works at', 'works_at', 'frontmatter', 'notes/ron-origin-a', 'employer');
  const withGrantedOrigin = await read();
  await engine.addLink('people/ron-alice', 'companies/ron-acme', 'works at', 'works_at', 'frontmatter', 'notes/ron-origin-b', 'employer', { originSourceId: 'source-b' });
  const withHiddenOrigin = await read();
  expect({ manual, withGrantedOrigin, withHiddenOrigin }).toEqual({ manual: 1, withGrantedOrigin: 2, withHiddenOrigin: 2 });
  return { manual, withGrantedOrigin, withHiddenOrigin };
});
