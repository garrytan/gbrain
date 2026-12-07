/**
 * BrainEngine parity: a page's raw data as a remote caller's get_raw_data reaches it, over the served wire (getRawData).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) getRawData, called by a
 *    remote caller with no identity and by the remote member alice-example, answers what PGLite answers in process for the
 *    same caller: by slug, by raw-data source, in one page source or across a source list, with and without the privacy
 *    flag, and with includeDeleted for a soft-deleted page.
 *  - Regression: a served answer that differs from the in-process one (a hidden page's raw data shown or an open page's
 *    dropped, a floor applied for the wrong caller) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: private-page-reads, twin-merge-rows, repair-twin-merge and repair-secret-spans call
 *    getRawData on the arm's own engine, and no served case calls it with a remote caller
 *    (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Raw data is written with putRawData; the reads run inside withRemoteCaller as get_raw_data calls them.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { seedEntityBrain } from '../helpers/served-remote-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms, sorted } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;

parityTest('a remote caller reads raw data of open, private, readers-only, other-source and deleted pages as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'softDeletePage', 'putRawData', 'getRawData'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  await engine.putPage('people/jane-doe', { type: 'person', title: 'Jane Doe', compiled_truth: 'Twin.', timeline: '', frontmatter: {} }, { sourceId: 'second' });
  await engine.putPage('notes/gone', { type: 'note', title: 'Gone', compiled_truth: 'Gone.', timeline: '', frontmatter: {} });
  const slugs = ['people/jane-doe', 'people/jane-zqprivmark', 'people/jane-zqreadersmark', 'notes/gone'];
  for (const slug of slugs) {
    await engine.putRawData(slug, 'probe', { slug, n: 1 });
    await engine.putRawData(slug, 'other-probe', { slug, n: 2 });
  }
  await engine.putRawData('people/jane-doe', 'probe', { slug: 'second:people/jane-doe', n: 3 }, { sourceId: 'second' });
  await engine.softDeletePage('notes/gone');
  const view = (rows: Awaited<ReturnType<BrainEngine['getRawData']>>) => {
    for (const r of rows) expect(r.fetched_at).toBeTruthy();
    return sorted(rows.map(r => ({ source: r.source, data: r.data })), r => JSON.stringify(r));
  };
  const read = async (as: As) => {
    const out: Record<string, unknown> = {};
    for (const slug of [...slugs, 'notes/none']) {
      out[slug] = {
        all: view(await as(() => engine.getRawData(slug))),
        probe: view(await as(() => engine.getRawData(slug, 'probe'))),
        privacy: view(await as(() => engine.getRawData(slug, undefined, { excludePrivate: true }))),
        scoped: view(await as(() => engine.getRawData(slug, 'probe', { sourceId: 'default', excludePrivate: true }))),
        federated: view(await as(() => engine.getRawData(slug, undefined, { sourceIds: ['default', 'second'], excludePrivate: true }))),
        second: view(await as(() => engine.getRawData(slug, undefined, { sourceId: 'second' }))),
        deleted: view(await as(() => engine.getRawData(slug, undefined, { includeDeleted: true }))),
      };
    }
    return out;
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  // putRawData with no source id writes every page of the slug, so the twin in `second` holds other-probe too.
  expect((answer.world['people/jane-doe'] as { federated: Array<{ data: { n: number } }> }).federated.map(r => r.data.n)).toEqual([2, 2, 1, 3]);
  expect((answer.world['notes/gone'] as { all: unknown[] }).all).toEqual([]);
  return answer;
});
