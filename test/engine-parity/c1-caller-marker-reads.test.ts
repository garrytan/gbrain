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
 *    swallows that refusal (the stamps fail open), so Rust MCP search lost content_flag, status, the unverified mark and
 *    the recency boost, and an unverified auto-extracted stub kept the compiled-truth boost.
 *  - Fail closed: a caller whose folder rules widen the policy, and a lineage reader, still refuse on Rust by name, and a
 *    seeded copy (nativeStore !== true) refuses every caller policy (folder_rules_unseeded) before any marker read.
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
import { stampContentFlags, stampUnverifiedExtractions } from '../../src/core/search/hybrid.ts';
import { namedRefusalOf } from '../../src/core/rust-engine/errors.ts';
import * as pageOps from '../../src/core/rust-engine/store-members/page-ops.ts';
import { parityArms, sorted, type ParityBackend } from './harness.ts';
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
