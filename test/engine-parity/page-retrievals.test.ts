/**
 * Contract: the retrieval stamp a read leaves on the pages it returned is the same on every engine arm. `bumpPageRetrievals`
 * records now as the last retrieval of each listed page that exists, once per 5 minutes per page, skips ids that name no
 * page and writes nothing for an empty list. `bumpLastRetrievedAt` (src/core/last-retrieved.ts) drives it through the
 * engine member, so a brain with retrieval tracking off stamps nothing, and the stamp is what the samplers rank behind.
 * Regression: a Rust brain refused the stamp's raw statement and so stopped serving get, search and query.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { awaitPendingLastRetrievedWrites, bumpLastRetrievedAt, _resetTrackRetrievalCacheForTests } from '../../src/core/last-retrieved.ts';
import type { PageInput } from '../../src/core/types.ts';
import { parityArms, sorted } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const NOTE: PageInput = { type: 'note', title: 'Weekly note', compiled_truth: 'Met alice-example about widgets at acme-example.', timeline: '' };

async function seed(engine: BrainEngine, slugs: string[]): Promise<number[]> {
  for (const slug of slugs) await engine.putPage(slug, NOTE);
  return Promise.all(slugs.map(async slug => Number((await engine.getPage(slug))!.id)));
}

/** The slugs of the pages carrying a recorded retrieval, as the corpus sampler reads them. */
async function stamped(engine: BrainEngine): Promise<string[]> {
  return sorted((await engine.listCorpusSample({ n: 50, seed: 3 })).filter(r => r.last_retrieved_at instanceof Date).map(r => r.slug));
}

parityTest('bumpPageRetrievals stamps each existing page once, skips unknown ids and an empty list, and leaves a stamp inside the window alone',
  { methods: ['bumpPageRetrievals', 'listPrefixSampledPages', 'listCorpusSample'] }, async engine => {
    const [a, b] = await seed(engine, ['wiki/vc/a', 'wiki/vc/b']);
    await seed(engine, ['notes/unstamped']);
    expect(await stamped(engine)).toEqual([]);
    await engine.bumpPageRetrievals([]);
    expect(await stamped(engine)).toEqual([]);
    await engine.bumpPageRetrievals([a!, a!, 987654]);
    const first = (await engine.listPrefixSampledPages({ prefixes: ['wiki/vc'] })).find(r => r.slug === 'wiki/vc/a')?.last_retrieved_at;
    expect(first).toBeInstanceOf(Date);
    expect(await stamped(engine)).toEqual(['wiki/vc/a']);
    // A second bump inside the 5-minute window leaves the recorded time alone; the other page is stamped on its own.
    await engine.bumpPageRetrievals([a!, b!]);
    const rows = await engine.listPrefixSampledPages({ prefixes: ['wiki/vc'] });
    const again = rows.find(r => r.slug === 'wiki/vc/a')?.last_retrieved_at;
    const unmoved = again instanceof Date && again.getTime() === (first as Date).getTime();
    expect(unmoved).toBe(true);
    expect(await stamped(engine)).toEqual(['wiki/vc/a', 'wiki/vc/b']);
    // staleBias ranks a stamped page behind one never retrieved.
    await engine.softDeletePage('wiki/vc/b');
    await seed(engine, ['wiki/vc/c']);
    const biased = await engine.listPrefixSampledPages({ prefixes: ['wiki/vc'], staleBias: true });
    expect(biased.map(r => r.slug)).toEqual(['wiki/vc/c']);
    return { stampedAfter: await stamped(engine), unmoved, biased: biased.map(r => `${r.slug}:${r.last_retrieved_at instanceof Date}`) };
  });

parityTest('bumpLastRetrievedAt stamps the pages a read returned through the engine member, and stamps nothing while tracking is off',
  { methods: ['bumpPageRetrievals', 'listCorpusSample', 'setConfig'] }, async engine => {
    const [a, b] = await seed(engine, ['people/alice-example', 'companies/acme-example']);
    _resetTrackRetrievalCacheForTests();
    await engine.setConfig('search.track_retrieval', 'false');
    bumpLastRetrievedAt(engine, [a!]);
    await awaitPendingLastRetrievedWrites();
    const whileOff = await stamped(engine);
    expect(whileOff).toEqual([]);
    await engine.setConfig('search.track_retrieval', 'true');
    _resetTrackRetrievalCacheForTests();
    bumpLastRetrievedAt(engine, [b!, 987654]);
    await awaitPendingLastRetrievedWrites();
    const whileOn = await stamped(engine);
    expect(whileOn).toEqual(['companies/acme-example']);
    return { whileOff, whileOn };
  });
