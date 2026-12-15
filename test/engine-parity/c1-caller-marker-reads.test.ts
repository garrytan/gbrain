/**
 * C1 search markers: a remote caller's search must still see the page markers SQL shows it.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: getContentFlagsByPageIds, getUnverifiedExtractionPageIds and getEffectiveDates, the three page-marker
 *    reads hybridSearch makes under its caller policy, answer an anonymous remote caller (and a caller whose reader
 *    identity names a member) with the same pages on every arm, and never with a page SQL hides. hybridSearch's
 *    stampContentFlags and stampUnverifiedExtractions then stamp the same marks on every arm.
 *  - Regression: the Rust marker reads judged the caller policy without `callerReaders`, so any remote caller record
 *    (even an anonymous stdio one, whose reader-only form is not the callerless baseline) refused. hybridSearch
 *    swallowed that refusal (the stamps failed open), so Rust MCP search lost content_flag, status, the unverified mark
 *    and the recency boost, and an unverified auto-extracted stub kept the compiled-truth boost.
 *  - Fail closed: a caller whose folder rules widen the policy, and a lineage reader, still refuse on Rust by name, and a
 *    seeded copy (nativeStore !== true) refuses every caller policy (folder_rules_unseeded) before any marker read.
 *    The stamps fail open on a store failure but let a capability refusal through, so such a search refuses by name
 *    instead of serving results without the marks.
 *  - Gap kept out of the search cases: graph-signals.ts swallows a getAdjacencyBoosts refusal for every remote caller
 *    record on Rust (rankingScope has no `callerReaders`), so those cases pass `graph_signals: false`; reported, not fixed here.
 *  - Seam: the widened callers are built at engine level through withCallerAccess, because `gbrain access member add`
 *    and `search --as` stop on Rust at access/members.ts:124 getMember (raw SQL; `access member` is not a C1 verb, a
 *    named owner multi-user gap). The seeded-copy cases use a recording store handle. Otherwise typed members and the
 *    exported stamp functions. MCP search on Rust still stops later, at readPageTrustRows (carry): the end-to-end proof
 *    comes in the merged-tree run after carry lands those reads. Page ids differ per engine, so every view maps them to
 *    slugs. A parity case counts a refusal as a pass, so the served reads go through `strict`.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { SearchResult } from '../../src/core/types.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';
import { noteSchemaVersion } from '../../src/core/migrate-pending.ts';
import { LATEST_SCHEMA_VERSION } from '../../src/core/schema-migrations/latest.generated.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../../src/core/access/caller.ts';
import { hybridSearch, stampContentFlags, stampUnverifiedExtractions } from '../../src/core/search/hybrid.ts';
import { namedRefusalOf } from '../../src/core/rust-engine/errors.ts';
import * as pageOps from '../../src/core/rust-engine/store-members/page-ops.ts';
import { createSource, parityArms, sorted, type ParityBackend } from './harness.ts';
import { chunk, installChunks } from './chunk-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest, arms } = parityArms(testBackends());

const MARKERS = { content_flag: { reason: 'unsafe_instructions', detail: 'test' }, provenance: 'auto-extracted', status: 'unverified' };
const PAGES = [
  { slug: 'notes/open', frontmatter: MARKERS },
  { slug: 'notes/private', frontmatter: { ...MARKERS, visibility: 'private' } },
  { slug: 'notes/readers', frontmatter: { ...MARKERS, readable_by: ['member:alice-example'] } },
] as const;
const MEMBERS = ['getContentFlagsByPageIds', 'getUnverifiedExtractionPageIds', 'getEffectiveDates'] as const;

const strict = async <T>(read: () => Promise<T>): Promise<T> => read().catch(error => {
  throw new Error(`marker read must complete: ${error.message}`, { cause: error });
});

async function inBrainScope<T>(backend: ParityBackend, run: () => Promise<T>): Promise<T> {
  const own = arms().find(arm => arm.backend === backend)!.engine;
  noteSchemaVersion(own, LATEST_SCHEMA_VERSION);
  return withEngineScope(own, run);
}

async function seed(engine: BrainEngine): Promise<Map<number, string>> {
  const names = new Map<number, string>();
  for (const p of PAGES) {
    await engine.putPage(p.slug, {
      type: 'note', title: p.slug, compiled_truth: `ranking ledger of ${p.slug}`, timeline: '',
      frontmatter: p.frontmatter, effective_date: new Date('2024-03-05T00:00:00Z'), effective_date_source: 'date',
    } as never);
    names.set(Number((await engine.getPage(p.slug))!.id), p.slug);
  }
  return names;
}

/** Each marker read's pages, by slug, under the caller policy hybridSearch hands the reads. */
async function markerViews(engine: BrainEngine, names: Map<number, string>): Promise<Record<string, string[]>> {
  const ids = [...names.keys()];
  const policy = { excludePrivate: true } as never;
  const slugOf = (k: unknown) => typeof k === 'number' ? names.get(Number(k)) ?? `unknown:${k}` : String(k).replace(/^default:+/, '');
  return {
    getContentFlagsByPageIds: sorted([...(await strict(() => engine.getContentFlagsByPageIds(ids, policy))).keys()].map(slugOf)),
    getUnverifiedExtractionPageIds: sorted([...(await strict(() => engine.getUnverifiedExtractionPageIds(ids, policy))).keys()].map(slugOf)),
    getEffectiveDates: sorted([...(await strict(() => engine.getEffectiveDates(PAGES.map(p => ({ slug: p.slug, source_id: 'default' })), policy))).keys()].map(slugOf)),
  };
}

/** Asserts the view on every arm, so Rust can never show a page beyond what SQL shows (and a refusal never passes). */
function expectViews(views: Record<string, string[]>, visible: string[]): void {
  for (const member of MEMBERS) expect({ member, pages: views[member] }).toEqual({ member, pages: visible });
}

parityTest('marker reads serve an anonymous remote caller and hide the private and member-only pages', {
  methods: ['getContentFlagsByPageIds', 'getUnverifiedExtractionPageIds', 'getEffectiveDates'],
}, async (engine, backend) => {
  const names = await seed(engine);
  const views = await inBrainScope(backend, async () => {
    const record = await remoteCallerAccess(engine, undefined, [], 'stdio');
    return withCallerAccess(record, () => markerViews(engine, names));
  });
  expectViews(views, ['notes/open']);
  return views;
});

parityTest('marker reads serve a caller whose reader identity names a member page, and no more than SQL shows', {
  methods: ['getContentFlagsByPageIds', 'getUnverifiedExtractionPageIds', 'getEffectiveDates'],
}, async (engine, backend) => {
  const names = await seed(engine);
  const views = await inBrainScope(backend, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, () => markerViews(engine, names)));
  expectViews(views, ['notes/open', 'notes/readers']);
  return views;
});

parityTest('search stamps the content flag, status and unverified mark for an anonymous remote caller', {
  methods: ['getContentFlagsByPageIds', 'getUnverifiedExtractionPageIds'],
}, async (engine, backend) => {
  const names = await seed(engine);
  const results = [...names].map(([page_id, slug]) => ({ slug, page_id, source_id: 'default', score: 1 }) as unknown as SearchResult);
  await inBrainScope(backend, async () => {
    const record = await remoteCallerAccess(engine, undefined, [], 'stdio');
    await withCallerAccess(record, async () => {
      await stampContentFlags(engine, results, { excludePrivate: true } as never);
      await stampUnverifiedExtractions(engine, results, { excludePrivate: true } as never);
    });
  });
  const stamped = sorted(results.map(r => `${r.slug} flag=${r.content_flag?.reason ?? '-'} status=${r.status ?? '-'} unverified=${r.unverified === true}`));
  expect(stamped).toEqual([
    'notes/open flag=unsafe_instructions status=unverified unverified=true',
    'notes/private flag=- status=- unverified=false',
    'notes/readers flag=- status=- unverified=false',
  ]);
  return stamped;
});

for (const [name, access] of [
  ['folder rules', { identity: ['member:alice-example'], hidePrivate: true, restricted: true, satisfiedRuleIds: ['default:r1'], folderCoverage: [{ source_id: 'default', prefix: 'notes/' }] }],
  ['lineage', { identity: ['member:alice-example'], hidePrivate: true, lineage: true }],
] as const) parityTest(`marker reads keep a named refusal on Rust for a caller widened by ${name}`, {
  methods: ['getContentFlagsByPageIds', 'getUnverifiedExtractionPageIds', 'getEffectiveDates'],
}, async (engine, backend) => {
  const names = await seed(engine);
  const read = () => inBrainScope(backend, () => withCallerAccess(access as never, () => markerViews(engine, names)));
  if (backend !== 'rust') {
    const views = await read();
    for (const member of MEMBERS) expect(views[member]).not.toContain('notes/private');
    return [];
  }
  let refused: unknown;
  try { await read(); } catch (error) { refused = (error as { cause?: unknown }).cause ?? error; }
  expect(refused).toMatchObject({ code: 'engine_capability_missing' });
  throw refused;
});

describe('Rust marker reads on a seeded copy', () => {
  /** A store handle that records every method a member reads; a seed id makes it a seeded copy (nativeStore false). */
  const seededCopy = (calls: string[]) => new Proxy({}, {
    get: (_t, prop) => typeof prop !== 'string' || prop === 'then' ? undefined : async () => {
      calls.push(prop);
      if (prop === 'storedSeedId') return 'seed-1';
      if (prop === 'ownerOnlyMarkState') return { closed: false, rowSecurity: false, held: false, mirrorGap: null };
      return [];
    },
  }) as never;
  for (const [name, access] of [
    ['an unrestricted reader', { identity: ['member:alice-example'], hidePrivate: true, restricted: false }],
    ['a restricted reader', { identity: ['member:alice-example'], hidePrivate: true, restricted: true }],
  ] as const) test(`${name} refuses folder_rules_unseeded on every marker read before the store reads`, async () => {
    for (const read of [
      (b: never) => pageOps.getContentFlagsByPageIds(b, [1], { excludePrivate: true }),
      (b: never) => pageOps.getUnverifiedExtractionPageIds(b, [1], { excludePrivate: true }),
      (b: never) => pageOps.getEffectiveDates(b, [{ slug: 'notes/open', source_id: 'default' }], { excludePrivate: true }),
    ]) {
      const calls: string[] = [];
      const answer = await withCallerAccess(access, () => read(seededCopy(calls))).then(() => 'served', (e: unknown) => e);
      expect(answer).toMatchObject({ code: 'engine_capability_missing' });
      expect(namedRefusalOf(answer)).toBe('folder_rules_unseeded');
      expect(calls.filter(c => c !== 'storedSeedId' && c !== 'ownerOnlyMarkState')).toEqual([]);
    }
  });
});


const RULED = 'ruled84';
const WIDENED = 'excludePrivate for a caller whose member pages, grants or lineage widen the policy';
const FOLDER_CALLER = { identity: ['member:alice-example'], hidePrivate: true, satisfiedRuleIds: [`${RULED}:r-ruled`], folderCoverage: [{ source_id: RULED, prefix: 'notes/' }] };

/** notes/open (markers) in default and notes/ruled in a source whose folder rule names alice; both have keyword chunks. */
async function searchFixture(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await createSource(engine, backend, RULED, {});
  for (const [source, slug] of [['default', 'notes/open'], [RULED, 'notes/ruled']] as const) {
    const opts = source === 'default' ? undefined : { sourceId: source };
    const text = `zephyr quartz notes about ${slug}.`;
    await engine.putPage(slug, { type: 'note', title: `Zephyr ${slug}`, compiled_truth: text, timeline: '', frontmatter: MARKERS } as never, opts);
    await installChunks(engine, slug, [chunk(0, text)], opts);
  }
  await engine.ensureAccessPolicyState(RULED);
  await engine.applyAccessRuleChanges(RULED, { remove: [], insert: [{ rule_id: 'r-ruled', prefix: 'notes/', readable_by: ['member:alice-example'], covers_derived: true }], pending: ['notes/ruled'], revision: 1, actor: 'owner' });
  await engine.finishAccessRestamp(RULED);
}

const searchMarks = (engine: BrainEngine) => hybridSearch(engine, 'zephyr', { limit: 10, excludePrivate: true, recency: 'off', graph_signals: false, useCache: false, sourceIds: ['default', RULED] } as never)
  .then(rows => sorted(rows.map(r => `${r.source_id}:${r.slug} flag=${r.content_flag?.reason ?? '-'} unverified=${r.unverified === true}`)));

/** The refusal `run` rejects with on Rust (asserted typed and named), or a failure when it serves. */
async function rustRefusal(run: () => Promise<unknown>): Promise<unknown> {
  let refused: unknown;
  try { await run(); } catch (error) { refused = error; }
  expect(refused).toMatchObject({ code: 'engine_capability_missing' });
  expect(String((refused as Error).message)).toContain(WIDENED);
  return refused;
}

for (const [name, caller] of [
  ['an anonymous remote caller', 'anonymous'],
  ['a caller whose reader identity names a member', { identity: ['member:alice-example'], hidePrivate: true }],
] as const) parityTest(`search stamps the marks for ${name} on every arm`, {
  methods: ['searchKeyword', 'getContentFlagsByPageIds', 'getUnverifiedExtractionPageIds'],
}, async (engine, backend) => {
  await searchFixture(engine, backend);
  const marks = await inBrainScope(backend, async () => {
    const record = caller === 'anonymous' ? await remoteCallerAccess(engine, undefined, [], 'stdio') : caller;
    return withCallerAccess(record as never, () => strict(() => searchMarks(engine)));
  });
  expect(marks).toEqual(['default:notes/open flag=unsafe_instructions unverified=true']);
  return marks;
});

parityTest('search for a caller widened by folder rules refuses by name on Rust instead of dropping the marks', {
  methods: ['searchKeyword', 'getContentFlagsByPageIds', 'getUnverifiedExtractionPageIds'],
}, async (engine, backend) => {
  await searchFixture(engine, backend);
  const run = () => inBrainScope(backend, () => withCallerAccess(FOLDER_CALLER as never, () => searchMarks(engine)));
  if (backend !== 'rust') {
    const marks = await run();
    expect(marks).toEqual(['default:notes/open flag=unsafe_instructions unverified=true']);
    return marks;
  }
  throw await rustRefusal(run);
});

/** One stamp under the folder-rules caller: SQL stamps the mark on notes/open, Rust lets the named refusal through. */
const stampRefusalCase = (stamp: typeof stampContentFlags) => async (engine: BrainEngine, backend: ParityBackend) => {
  await searchFixture(engine, backend);
  const open = { slug: 'notes/open', page_id: Number((await engine.getPage('notes/open'))!.id), source_id: 'default', score: 1 } as unknown as SearchResult;
  const run = () => inBrainScope(backend, () => withCallerAccess(FOLDER_CALLER as never, () => stamp(engine, [open], { excludePrivate: true } as never)));
  if (backend !== 'rust') {
    await run();
    const mark = stamp === stampContentFlags ? open.content_flag?.reason : open.unverified;
    expect(mark).toBe(stamp === stampContentFlags ? 'unsafe_instructions' : true);
    return [];
  }
  throw await rustRefusal(run);
};
parityTest('stampContentFlags lets a folder-rules refusal through on Rust', { methods: ['getContentFlagsByPageIds'] }, stampRefusalCase(stampContentFlags));
parityTest('stampUnverifiedExtractions lets a folder-rules refusal through on Rust', { methods: ['getUnverifiedExtractionPageIds'] }, stampRefusalCase(stampUnverifiedExtractions));
