/**
 * C1 search rank: a remote caller's search on Rust must rank linked pages as SQL ranks them.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: getAdjacencyBoosts, the graph-signals read hybridSearch makes under its caller policy, answers an
 *    anonymous remote caller (the MCP stdio record) and a caller whose reader identity names a member with the same
 *    counts on every arm. A link from a page the caller may not read (a private page, a page kept to named readers)
 *    adds no count, and an input page the caller may not read gets no entry (the ids are caller-supplied). hybridSearch with graph signals on then returns the same pages, in the same order, with the same
 *    scores and adjacency stamps on every arm.
 *  - Regression: the Rust store member judged the caller policy with no caller tier, so every remote caller record
 *    refused, and graph-signals.ts failed open on that refusal: Rust MCP search lost the adjacency boost and a page
 *    linked from two hits ranked below a page SQL ranks under it.
 *    A caller whose folder rules name it (served on a native store, as getBacklinkCounts) stamps the same boosts.
 *  - Fail closed: a lineage reader still refuses on Rust by name (the store does not model the lineage policy).
 *    applyGraphSignals now lets that refusal through (it fails open only on a store failure). hybridSearch already
 *    refused such a caller at its backlink stage, which reads under the same tiers and lets a refusal through, so this
 *    pins graph signals on its own: it never serves a caller the store cannot model with the boost silently dropped.
 *  - Why existing coverage misses it: c1-caller-marker-reads.test.ts passes `graph_signals: false` to keep this gap
 *    out, and test/search/graph-signals.test.ts reads through a stubbed adjacencyFn with no caller record.
 *  - Seam: the callers are built at engine level through withCallerAccess, because `gbrain access member add` and
 *    `search --as` stop on Rust at access/members.ts:124 getMember (a named owner multi-user gap). MCP search on Rust
 *    still stops later, at readPageTrustRows (carry): the end-to-end proof comes in the merged-tree run after carry
 *    lands those reads. Page ids differ per engine, so every view maps them to slugs. A parity case counts a refusal as
 *    a pass, so the served member read goes through `strict`, and the search case pins the boosted scores.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SearchResult } from '../../src/core/types.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';
import { noteSchemaVersion } from '../../src/core/migrate-pending.ts';
import { LATEST_SCHEMA_VERSION } from '../../src/core/schema-migrations/latest.generated.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { applyGraphSignals } from '../../src/core/search/graph-signals.ts';
import { createSource, parityArms, rustArmTally, type ParityBackend } from './harness.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';

const { parityTest, arms } = parityArms(testBackends());

/** Runs `run` in the arm's brain scope, at the latest schema, as a served search does. */
async function inBrainScope<T>(backend: ParityBackend, run: () => Promise<T>): Promise<T> {
  const own = arms().find(arm => arm.backend === backend)!.engine;
  noteSchemaVersion(own, LATEST_SCHEMA_VERSION);
  return withEngineScope(own, run);
}

/** A typed refusal from `run` is a parity failure (a parity case counts a refusal as a pass). */
async function strict<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`typed refusal is a parity failure: ${(error as Error).message}`);
    throw error;
  }
}

/**
 * [slug, frontmatter, text]. Two hubs score the same on 'zephyr'. zeta-hub is linked from two open hits; alpha-hub
 * from two pages outside the hits plus a page kept to alice and a private page, both hits only for callers that may
 * read them. alpha-hub has the larger backlink count, so it ranks first unless zeta-hub's adjacency boost applies.
 */
const PAGES: Array<[slug: string, frontmatter: Record<string, unknown>, text: string]> = [
  ['people/alpha-hub', {}, 'zephyr quartz ledger.'],
  ['people/zeta-hub', {}, 'zephyr quartz ledger.'],
  ['notes/link-a', {}, 'zephyr note a.'],
  ['notes/link-b', {}, 'zephyr note b.'],
  ['notes/far-a', {}, 'unrelated page a.'],
  ['notes/far-b', {}, 'unrelated page b.'],
  ['notes/kept-alice', { readable_by: ['member:alice-example'] }, 'zephyr kept note.'],
  ['notes/secret', { visibility: 'private' }, 'zephyr secret note.'],
];
const LINKS: Array<[from: string, to: string]> = [
  ['notes/link-a', 'people/zeta-hub'], ['notes/link-b', 'people/zeta-hub'],
  ['notes/far-a', 'people/alpha-hub'], ['notes/far-b', 'people/alpha-hub'],
  ['notes/kept-alice', 'people/alpha-hub'], ['notes/secret', 'people/alpha-hub'],
];
const ALICE = { identity: ['member:alice-example'], hidePrivate: true };

async function fixture(engine: BrainEngine): Promise<Map<number, string>> {
  const slugs = new Map<number, string>();
  for (const [slug, frontmatter, text] of PAGES) {
    const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: text, timeline: '', frontmatter } as never);
    slugs.set(Number(page.id), slug);
    await installChunks(engine, slug, [chunk(0, text)]);
  }
  for (const [from, to] of LINKS) await engine.addLink(from, to, '', 'mentions_of', 'manual');
  return slugs;
}

const search = (engine: BrainEngine, excludePrivate: boolean) =>
  hybridSearch(engine, 'zephyr', { limit: 10, excludePrivate, recency: 'off', graph_signals: true, useCache: false } as never)
    .then(rows => rows.map(r => `${r.slug} ${r.score.toFixed(6)} adj=${r.graph_adjacency_hits ?? '-'}`));

/**
 * The input (target) end: getAdjacencyBoosts takes caller-supplied page ids, so it must not answer for a page the
 * caller may not read. Each hub is linked from two open pages (all ids are passed, as graph signals passes every hit).
 * hub-open is the control a caller may read; hub-other sits in another source, linked from the default source.
 */
const OTHER = 'otheradj';
const BOB = { identity: ['member:bob-example'], hidePrivate: true };
const HUBS: Array<[slug: string, frontmatter: Record<string, unknown>, sourceId: string]> = [
  ['people/hub-open', {}, 'default'],
  ['people/hub-private', { visibility: 'private' }, 'default'],
  ['people/hub-kept', { readable_by: ['member:alice-example'] }, 'default'],
  ['people/hub-other', {}, OTHER],
];

async function hubFixture(engine: BrainEngine, backend: ParityBackend): Promise<Map<number, string>> {
  await createSource(engine, backend, OTHER, {});
  const slugs = new Map<number, string>();
  const put = async (slug: string, frontmatter: Record<string, unknown>, sourceId: string) => {
    const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug}.`, timeline: '', frontmatter } as never, { sourceId });
    slugs.set(Number(page.id), sourceId === 'default' ? slug : `${sourceId}:${slug}`);
  };
  for (const [hub, frontmatter, sourceId] of HUBS) {
    await put(hub, frontmatter, sourceId);
    for (const n of [1, 2]) {
      const from = `notes/${hub.slice('people/'.length)}-from-${n}`;
      await put(from, {}, 'default');
      await engine.addLink(from, hub, '', 'mentions_of', 'manual', undefined, undefined, { fromSourceId: 'default', toSourceId: sourceId });
    }
  }
  return slugs;
}

describe('C1 search rank: adjacency boosts for a remote caller', () => {
  parityTest('getAdjacencyBoosts counts no link from a page the caller may not read, on every arm', {
    methods: ['putPage', 'addLink', 'getAdjacencyBoosts'],
  }, async (engine, backend) => {
    const slugs = await fixture(engine);
    const ids = [...slugs.keys()];
    // The counts by slug, sorted (the map's order is the store's, not part of the contract).
    const read = (excludePrivate: boolean) => async () => [...await engine.getAdjacencyBoosts(ids, { excludePrivate })]
      .map(([id, row]) => `${slugs.get(id)}=${row.hits}`).sort();
    const answers = await inBrainScope(backend, async () => ({
      unfiltered: await read(false)(),
      stdioRecord: await withCallerAccess(await remoteCallerAccess(engine, undefined, [], 'stdio') as never, () => strict(read(true))),
      member: await withCallerAccess(ALICE as never, () => strict(read(true))),
    }));
    expect(answers).toEqual({
      // Not vacuous: unfiltered, every link counts.
      unfiltered: ['people/alpha-hub=4', 'people/zeta-hub=2'],
      stdioRecord: ['people/alpha-hub=2', 'people/zeta-hub=2'],
      member: ['people/alpha-hub=3', 'people/zeta-hub=2'],
    });
    return answers;
  });

  parityTest('getAdjacencyBoosts answers for no input page the caller may not read, on every arm', {
    methods: ['putPage', 'addLink', 'getAdjacencyBoosts'],
  }, async (engine, backend) => {
    const slugs = await hubFixture(engine, backend);
    const ids = [...slugs.keys()];
    const read = (excludePrivate: boolean, sourceIds?: string[]) => async () =>
      [...await engine.getAdjacencyBoosts(ids, { excludePrivate, ...(sourceIds ? { sourceIds } : {}) })]
        .map(([id, row]) => `${slugs.get(id)}=${row.hits}`).sort();
    const stdio = async () => await remoteCallerAccess(engine, undefined, [], 'stdio') as never;
    const answers = await inBrainScope(backend, async () => ({
      unfiltered: await read(false)(),
      stdioRecord: await withCallerAccess(await stdio(), () => strict(read(true))),
      alice: await withCallerAccess(ALICE as never, () => strict(read(true))),
      bob: await withCallerAccess(BOB as never, () => strict(read(true))),
      stdioDefaultSource: await withCallerAccess(await stdio(), () => strict(read(true, ['default']))),
    }));
    expect(answers).toEqual({
      // Not vacuous: unfiltered, every hub gets an entry.
      unfiltered: ['otheradj:people/hub-other=2', 'people/hub-kept=2', 'people/hub-open=2', 'people/hub-private=2'],
      // No entry for the private hub or the hub kept to alice.
      stdioRecord: ['otheradj:people/hub-other=2', 'people/hub-open=2'],
      // No entry for the private hub; alice may read the hub kept to her.
      alice: ['otheradj:people/hub-other=2', 'people/hub-kept=2', 'people/hub-open=2'],
      // No entry for the hub kept to alice.
      bob: ['otheradj:people/hub-other=2', 'people/hub-open=2'],
      // A page in another source is answered unless the read names the sources (as a source-scoped search does).
      stdioDefaultSource: ['people/hub-open=2'],
    });
    return answers;
  });

  parityTest('search ranks a page linked from two hits the same way for a remote caller, on every arm', {
    methods: ['searchKeyword', 'getAdjacencyBoosts'],
  }, async (engine, backend) => {
    await fixture(engine);
    const ranks = await inBrainScope(backend, async () => ({
      local: await search(engine, false),
      stdioRecord: await withCallerAccess(await remoteCallerAccess(engine, undefined, [], 'stdio') as never, () => search(engine, true)),
      member: await withCallerAccess(ALICE as never, () => search(engine, true)),
    }));
    expect(ranks).toEqual({
      // Not vacuous: locally the private and kept pages are hits, so both hubs get the boost.
      local: ['people/alpha-hub 0.331051 adj=2', 'people/zeta-hub 0.323226 adj=2', 'notes/link-a 0.243171 adj=-',
        'notes/link-b 0.243171 adj=-', 'notes/kept-alice 0.243171 adj=-', 'notes/secret 0.243171 adj=-'],
      // The boost moves zeta-hub above alpha-hub; the hidden pages add no hit to alpha-hub.
      stdioRecord: ['people/zeta-hub 0.323226 adj=2', 'people/alpha-hub 0.307834 adj=-', 'notes/link-a 0.243171 adj=-',
        'notes/link-b 0.243171 adj=-'],
      member: ['people/zeta-hub 0.323226 adj=2', 'people/alpha-hub 0.312031 adj=-', 'notes/link-a 0.243171 adj=-',
        'notes/link-b 0.243171 adj=-', 'notes/kept-alice 0.243171 adj=-'],
    });
    return ranks;
  });
});

const RULED = 'ruledadj';
const WIDENED = 'excludePrivate for a caller whose member pages, grants or lineage widen the policy';
const FOLDER_CALLER = { identity: ['member:alice-example'], hidePrivate: true, satisfiedRuleIds: [`${RULED}:r-ruled`], folderCoverage: [{ source_id: RULED, prefix: 'notes/' }] };
const LINEAGE_CALLER = { ...ALICE, lineage: true };

/** applyGraphSignals over four fixed hits under `caller`, reading the boosts as hybridSearch does; the stamps by slug. */
async function graphSignalsCase(engine: BrainEngine, backend: ParityBackend, caller: object): Promise<() => Promise<string[]>> {
  // A source whose folder rule names alice, so FOLDER_CALLER's rule ids are live (as c1-caller-marker-reads).
  await createSource(engine, backend, RULED, {});
  await engine.putPage('notes/ruled', { type: 'note', title: 'notes/ruled', compiled_truth: 'zephyr ruled note.', timeline: '', frontmatter: {} } as never, { sourceId: RULED });
  await engine.ensureAccessPolicyState(RULED);
  await engine.applyAccessRuleChanges(RULED, { remove: [], insert: [{ rule_id: 'r-ruled', prefix: 'notes/', readable_by: ['member:alice-example'], covers_derived: true }], pending: ['notes/ruled'], revision: 1, actor: 'owner' });
  await engine.finishAccessRestamp(RULED);
  const slugs = await fixture(engine);
  const id = (slug: string) => [...slugs].find(([, s]) => s === slug)![0];
  return () => {
    const hits = ['people/zeta-hub', 'people/alpha-hub', 'notes/link-a', 'notes/link-b', 'notes/kept-alice'].map((slug, i) =>
      ({ slug, page_id: id(slug), source_id: 'default', score: 1 - i / 10 }) as unknown as SearchResult);
    return inBrainScope(backend, () => withCallerAccess(caller as never, async () => {
      await applyGraphSignals(hits, engine, {
        enabled: true,
        excludePrivate: true,
        // As hybridSearch reads it: the read starts early and graph signals awaits it (hybrid.ts adjacencyFn).
        adjacencyFn: (pageIds: number[]) => engine.getAdjacencyBoosts(pageIds, { excludePrivate: true }),
      });
      return hits.map(r => `${r.slug} adj=${r.graph_adjacency_hits ?? '-'}`);
    }));
  };
}

// kept-alice is a hit alice may read, so it adds a hit to alpha-hub (still under the two a boost needs).
const STAMPED = ['people/zeta-hub adj=2', 'people/alpha-hub adj=-', 'notes/link-a adj=-', 'notes/link-b adj=-', 'notes/kept-alice adj=-'];

describe('C1 search rank: widened callers', () => {
  parityTest('applyGraphSignals for a caller widened by folder rules stamps the same boosts on every arm', {
    methods: ['putPage', 'addLink', 'getAdjacencyBoosts', 'applyAccessRuleChanges'],
  }, async (engine, backend) => {
    const run = await graphSignalsCase(engine, backend, FOLDER_CALLER);
    const stamped = await strict(run);
    expect(stamped).toEqual(STAMPED);
    return stamped;
  });

  parityTest('applyGraphSignals for a lineage reader refuses by name on Rust instead of dropping the boost', {
    methods: ['putPage', 'addLink', 'getAdjacencyBoosts', 'applyAccessRuleChanges'],
  }, async (engine, backend) => {
    const run = await graphSignalsCase(engine, backend, LINEAGE_CALLER);
    if (backend !== 'rust') {
      const stamped = await run();
      expect(stamped).toEqual(STAMPED);
      return stamped;
    }
    let refused: unknown;
    try { await run(); } catch (error) { refused = error; }
    expect(refused).toMatchObject({ code: 'engine_capability_missing' });
    expect(String((refused as Error).message)).toContain(WIDENED);
    throw refused;
  });
});

// The caller cases are served by the Rust store (strict and the pinned scores fail them otherwise); only the lineage
// reader refuses.
test('the Rust arm compares the caller cases of this file and refuses only the lineage reader', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-caller-adjacency-boosts.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 4, refused: 1, diverged: 0 });
});
