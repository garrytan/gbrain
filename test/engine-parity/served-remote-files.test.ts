/**
 * BrainEngine parity: a page's file records as a remote caller's operations reach them, over the served wire
 * (listFilesForPage).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) listFilesForPage,
 *    called by a remote caller with no identity and by the remote member alice-example, answers what PGLite answers in
 *    process for the same caller, for an open page, a private page, a readers-only page, a page in another source, a page
 *    with no files and an id no page has.
 *  - Regression: a served answer that differs from the in-process one (a file missing or added, a field changed) fails the
 *    harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: page-purge-sweep, twin-merge-rows and repair-twin-merge call listFilesForPage on the
 *    arm's own engine, and no served case calls it with a remote caller (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. File records are written with upsertFile; the reads run inside withRemoteCaller. Ids and times are per
 *    arm, so answers leave them out.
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

parityTest('a remote caller lists the file records of open, private, readers-only and other-source pages as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'getPage', 'upsertFile', 'listFilesForPage'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  const twin = await engine.putPage('people/jane-doe', { type: 'person', title: 'Jane Doe', compiled_truth: 'Twin.', timeline: '', frontmatter: {} }, { sourceId: 'second' });
  const slugs = ['people/jane-doe', 'people/jane-zqprivmark', 'people/jane-zqreadersmark', 'companies/acme'];
  const ids: number[] = [];
  for (const slug of slugs) ids.push(Number((await engine.getPage(slug))!.id));
  for (const [i, slug] of slugs.slice(0, 3).entries()) {
    await engine.upsertFile({ page_slug: slug, page_id: ids[i]!, filename: `${i}-a.png`, storage_path: `${slug}/a.png`, content_hash: `ha${i}`, size_bytes: 10 + i,
      mime_type: 'image/png', metadata: { n: i } });
    await engine.upsertFile({ page_slug: slug, page_id: ids[i]!, filename: `${i}-b.pdf`, storage_path: `${slug}/b.pdf`, content_hash: `hb${i}`, size_bytes: null });
  }
  await engine.upsertFile({ source_id: 'second', page_slug: 'people/jane-doe', page_id: Number(twin.id), filename: 'twin.png', storage_path: 'second/twin.png',
    content_hash: 'ht' });
  const view = (rows: Awaited<ReturnType<BrainEngine['listFilesForPage']>>) => {
    for (const r of rows) expect(r.created_at).toBeTruthy();
    return sorted(rows.map(({ id: _id, page_id: _page, created_at: _at, ...rest }) => rest), r => r.storage_path);
  };
  const read = async (as: As) => ({
    pages: await Promise.all(ids.map(id => as(() => engine.listFilesForPage(id)).then(view))),
    twin: view(await as(() => engine.listFilesForPage(Number(twin.id)))),
    none: await as(() => engine.listFilesForPage(Math.max(...ids, Number(twin.id)) + 100_000)),
  });
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.pages.map(p => p.length)).toEqual([2, 2, 2, 0]);
  expect(answer.world.twin.map(f => f.source_id)).toEqual(['second']);
  return answer;
});
