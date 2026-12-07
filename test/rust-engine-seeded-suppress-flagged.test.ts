/**
 * On a Rust store a shadow seed filled, every served read that turns flag suppression on refuses by name
 * (`suppress_flagged_unseeded`) before the store call, instead of answering with rows the primary hides.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the store applies `suppressFlagged` through each row's write-gate receipts
 *    (rust/crates/gbrain-store/src/trust/write_gate.rs), and the seed copies none of them (seed/not_copied.rs). So on a
 *    seeded engine (`openRustEngine({ seeded: true })`, the shadow child and the shadow replay) every store call whose
 *    arguments carry `suppressFlagged: true` or `suppress_flagged: true` refuses with `engine_capability_missing` named
 *    `suppress_flagged_unseeded`, and no such call reaches the store. A store that holds its brain is not changed: the
 *    same call reaches the store and filters there as PGLite does.
 *  - Regression: only getTimeline checked for a seeded store; the other members that forward the switch (link, salience,
 *    referrer, fact, keyword, vector and card reads among them) served the seeded store's unfiltered rows, so a shadow
 *    sample compared rows the primary hides. Each forwarding member's case here fails without the guard
 *    (rust-engine.ts `served`, seeded-store.ts `seededStoreBrain`).
 *  - Why existing coverage misses it: the engine-parity Rust arm opens stores that hold their brain, and only the timeline
 *    had a seeded case.
 *  - Seam: the member list is read from STORE_MEMBERS and the BrainEngine types (test/helpers/suppress-flagged-scan.ts),
 *    and each switch is tried alone through the real served path on a fake addon. A member that takes the switch and does
 *    not forward it to the store must be listed in NOT_FORWARDED with its reason, so a new member that forwards it is
 *    caught here by name. The addon cases need `bun run rust:build` and skip without it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { namedRefusalOf } from '../src/core/rust-engine/errors.ts';
import { carriesSuppressFlagged } from '../src/core/rust-engine/seeded-store.ts';
import { STORE_MEMBERS } from '../src/core/rust-engine/store-members/index.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { seedInto } from './helpers/shadow-seed-fixture.ts';
import { argsWithOnly, suppressFlaggedMembers, type SwitchMember } from './helpers/suppress-flagged-scan.ts';

const SCRATCH = mkdtempSync(join(tmpdir(), 'gbrain-seeded-suppress-'));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

/** Store calls a fake addon recorded, and the engine over it. */
interface FakeRig { rust: RustEngine; calls: Array<[string, unknown[]]> }

/** A RustEngine over a fake addon whose store records every call and answers with an empty value of a likely shape. */
function fakeRig(seeded: boolean): FakeRig {
  const calls: Array<[string, unknown[]]> = [];
  class Pool { constructor(_threads: number) {} async shutdown(): Promise<void> {} }
  function Brain(this: unknown): object {
    return new Proxy({}, {
      get(_target, prop) {
        if (prop === 'then') return undefined;
        return async (...args: unknown[]) => {
          calls.push([String(prop), args]);
          if (prop === 'ownerOnlyMarkState') return { closed: false, rowSecurity: false, held: false };
          if (prop === 'readPageSnapshot' || prop === 'getConfig') return null;
          return String(prop).startsWith('count') ? 0 : [];
        };
      },
    });
  }
  const rust = openRustEngine({ addon: { Pool, Brain } as never, databasePath: mkdtempSync(join(SCRATCH, 'fake-')), seeded, verifyStore: async () => undefined });
  return { rust, calls };
}

/**
 * Arguments the types alone do not build: the first literal of a union, or a free string, where the member checks the
 * value before any store call. Each fix makes the call reach the store as a real caller's would.
 */
const ARG_FIXES: Record<string, (args: unknown[]) => unknown[]> = {
  listFactsKeyset: ([source, , opts]) => [source, null, opts],
  listFactsForRelevance: ([q, ...rest]) => [{ ...(q as object), vector: { ...((q as { vector: object }).vector), type: 'halfvec' } }, ...rest],
  listNearestFacts: ([q, ...rest]) => [{ ...(q as object), vector: { ...((q as { vector: object }).vector), type: 'halfvec' } }, ...rest],
  countPendingProjectionPages: ([scope, relevance]) => [scope, { ...(relevance as object), patterns: ['(^|[^[:alnum:]])ledger([^[:alnum:]]|$)'] }],
};

/**
 * Members that take a switch at `path` and send no store call carrying it, with the reason. The test fails when a listed
 * member forwards it (remove the entry) and when an unlisted one does not (list it, or make it forward).
 */
const NOT_FORWARDED: Record<string, string> = {
  'getVersions opts.suppressFlagged': 'a version read names no flag; versions.ts lists the option as read by no store',
  'getChunks opts.suppressFlagged': 'refused on every store by its option allow-list (option suppressFlagged)',
  'getBacklinks opts.suppressFlagged': 'refused on every store by its option allow-list (option suppressFlagged)',
  'getLinks opts.suppressFlagged': 'refused on every store by its option allow-list (option suppressFlagged)',
  'traverseGraph opts.suppressFlagged': 'refused on every store by its option allow-list (option suppressFlagged)',
  'traversePaths opts.suppressFlagged': 'refused on every store by its option allow-list (option suppressFlagged)',
  'traversePathsDetailed opts.suppressFlagged': 'refused on every store by its option allow-list (option suppressFlagged)',
  'getTimeline opts.suppressFlagged': 'refused on every store by its option allow-list; the policy goes in eligibility',
  'getPage opts.suppressFlagged': 'refused on every store by its option allow-list (option suppressFlagged)',
  'readPageSnapshot opts.suppressFlagged': 'refused on every store by its option allow-list (option suppressFlagged)',
  'findOrphanPages opts.suppressFlagged': 'refused on every store by its option allow-list (option suppressFlagged)',
  'codeChunksExist policy.suppressFlagged': 'refused on every store by its option allow-list (option suppressFlagged)',
  'currentCodeChunksExist scope.suppressFlagged': 'refused on every store by its option allow-list (option suppressFlagged)',
  'findCodeDefinitions opts.suppressFlagged': 'refused on every store by its option allow-list (option suppressFlagged)',
  'findCodeRefChunks opts.suppressFlagged': 'refused on every store by its option allow-list (option suppressFlagged)',
  'listSymbolTypesForName opts.suppressFlagged': 'refused on every store by its option allow-list (option suppressFlagged)',
  'resolveSlugs opts.suppressFlagged': 'slug resolution reads no row content; pages.ts takes the option as unread',
  'findOntologyConflicts opts.suppressFlagged': 'ontology.ts takes the option as unread',
  'getOntology opts.suppressFlagged': 'ontology.ts takes the option as unread',
  'getCalibrationCurve opts.suppressFlagged': 'a calibration read over takes; the member takes the option as unread',
  'getScorecard opts.suppressFlagged': 'a scorecard read over takes; the member takes the option as unread',
  'listTakes opts.suppressFlagged': 'takes.ts takes the top-level option as unread; the policy goes in eligibility',
  'searchTakes opts.suppressFlagged': 'takes.ts takes the top-level option as unread; the policy goes in eligibility',
  'searchTakesVector opts.suppressFlagged': 'takes.ts takes the top-level option as unread; the policy goes in eligibility',
  'getRecentSalience opts.suppressFlagged': 'salience.ts takes the option as unread for the recent-salience read',
  'findAnomalies opts.suppressFlagged': 'salience.ts takes the option as unread for the anomaly read',
  'getRawData opts.suppressFlagged': 'raw-files.ts takes the option as unread',
  'getLastSeen opts.suppressFlagged': 'timeline-queries.ts takes the option as unread',
  'getOnThisDay opts.suppressFlagged': 'timeline-queries.ts takes the option as unread',
  'getSince opts.suppressFlagged': 'timeline-queries.ts takes the option as unread',
  'getTimelineForDate opts.suppressFlagged': 'timeline-queries.ts takes the option as unread',
  'getChunkPage opts.suppressFlagged': 'chunk-queries.ts takes the option as unread',
  'getChunkWindows opts.suppressFlagged': 'chunk-queries.ts takes the option as unread',
  'countEmbeddingHeldPages scope.suppressFlagged': 'counts held embeddings, which no flag hides; link-temporal.ts reads no switch',
};

const SWITCH_MEMBERS: Record<string, SwitchMember> = suppressFlaggedMembers(Object.keys(STORE_MEMBERS));
const CASES = Object.entries(SWITCH_MEMBERS).flatMap(([member, sw]) => sw.paths.map((path) => ({ member, sw, path })));

const outcome = (error: unknown): string =>
  `${(error as { code?: string })?.code ?? 'thrown'}:${namedRefusalOf(error) ?? 'unnamed'}`;

/** Calls `member` on `rig` and reports how it ended and whether any store call carried a switch that is on. */
async function probe(rig: FakeRig, member: string, args: unknown[]): Promise<{ ended: string; message: string; forwarded: boolean }> {
  rig.calls.length = 0;
  const fn = (rig.rust as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[member]!;
  const ended = await fn.apply(rig.rust, args).then(() => ({ ended: 'served', message: '' }), (error: unknown) => ({ ended: outcome(error), message: String((error as Error)?.message) }));
  return { ...ended, forwarded: rig.calls.some(([, callArgs]) => callArgs.some((arg) => carriesSuppressFlagged(arg))) };
}

let unseeded: FakeRig;
let seeded: FakeRig;
beforeAll(async () => {
  unseeded = fakeRig(false);
  seeded = fakeRig(true);
  await unseeded.rust.connect({});
  await seeded.rust.connect({});
});
afterAll(async () => {
  await unseeded?.rust.disconnect().catch(() => undefined);
  await seeded?.rust.disconnect().catch(() => undefined);
});

describe('every served member that takes suppressFlagged, read from the types', () => {
  test('the scan finds the members (a scan that found none would pass every case below)', () => {
    expect(CASES.length).toBeGreaterThan(90);
    for (const member of ['getTimeline', 'getBacklinkCounts', 'getSalienceScores', 'readReferrerRows', 'searchKeyword']) {
      expect(Object.keys(SWITCH_MEMBERS)).toContain(member);
    }
  });

  test('every NOT_FORWARDED entry names a switch the scan found', () => {
    const found = new Set(CASES.map(({ member, path }) => `${member} ${path}`));
    expect(Object.keys(NOT_FORWARDED).filter((key) => !found.has(key))).toEqual([]);
  });

  for (const { member, sw, path } of CASES) {
    const key = `${member} ${path}`;
    test(`${key}: on a seeded store no call carries it; a member that forwards it refuses (suppress_flagged_unseeded)`, async () => {
      const args = (ARG_FIXES[member] ?? ((a: unknown[]) => a))(argsWithOnly(sw, path));
      const primary = await probe(unseeded, member, args);
      const shadow = await probe(seeded, member, args);
      expect(shadow.forwarded).toBe(false);
      if (primary.forwarded) {
        expect(NOT_FORWARDED[key]).toBeUndefined();
        expect(shadow.ended).toBe('engine_capability_missing:suppress_flagged_unseeded');
        // With the switch off the seeded store serves the call as the primary store does.
        const off = (ARG_FIXES[member] ?? ((a: unknown[]) => a))(argsWithOnly(sw, ''));
        expect((await probe(seeded, member, off)).ended).toBe((await probe(unseeded, member, off)).ended);
      } else {
        expect({ key, listed: NOT_FORWARDED[key] !== undefined, ended: primary.ended, message: primary.message.slice(0, 160) })
          .toMatchObject({ key, listed: true });
        expect(shadow.ended).toBe(primary.ended);
      }
    });
  }
});

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const HUB = 'notes/hub';
const FLAGGED = 'notes/flagged';
const PLAIN = 'notes/plain';

describe('the real Rust store: a seeded copy refuses, a store that holds its brain filters as PGLite does', () => {
  let dir = '';
  let primary: PGLiteEngine;
  let shadow: RustEngine;
  let owner: RustEngine;
  const ids: Record<string, number> = {};

  beforeAll(async () => {
    if (!HAVE_ADDON) return;
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
    dir = mkdtempSync(join(tmpdir(), 'gbrain-seeded-suppress-real-'));
    primary = new PGLiteEngine();
    await primary.connect({ engine: 'pglite', database_path: join(dir, 'primary') } as never);
    await primary.initSchema();
    for (const slug of [HUB, FLAGGED, PLAIN]) {
      await primary.putPage(slug, { type: 'note', title: slug, compiled_truth: `${slug} lanternfish ledger`, timeline: '' });
      ids[slug] = (await primary.getPage(slug))!.id;
    }
    await primary.addLink(FLAGGED, HUB, 'flagged to hub', 'mentions');
    await primary.addLink(PLAIN, HUB, 'plain to hub', 'mentions');
    const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const seededCopy = await seedInto(primary, addon, join(dir, 'seeded'), 'pglite');
    const ownedCopy = await seedInto(primary, addon, join(dir, 'owned'), 'pglite');
    shadow = openRustEngine({ addon, databasePath: seededCopy.storePath, seeded: true });
    await shadow.connect({ engine: 'pglite', database_path: seededCopy.storePath } as never);
    // A copy opened as the brain itself: its receipts are its own, written below through its own writer.
    owner = openRustEngine({ addon, databasePath: ownedCopy.storePath });
    await owner.connect({ engine: 'pglite', database_path: ownedCopy.storePath } as never);
    const receipt = {
      target_table: 'pages' as const, target_id: String(ids[FLAGGED]), source_id: 'default', content_hash: 'hash-a', tier: 'unknown',
      detector_version: 1, verdict: 'flag' as const, reason_families: ['standing_instruction'], reasons: ['test'], detector_error: false, request_id: null,
    };
    await primary.upsertWriteGateReceipt(receipt);
    await owner.upsertWriteGateReceipt(receipt);
  }, 180_000);

  afterAll(async () => {
    if (!HAVE_ADDON) return;
    await shadow?.disconnect().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    await primary?.disconnect().catch(() => undefined);
    resetGateway();
    rmSync(dir, { recursive: true, force: true });
  });

  const refusal = (run: () => Promise<unknown>) => run().then(() => 'served', outcome);
  const READS: Array<[string, (engine: PGLiteEngine | RustEngine) => Promise<unknown>]> = [
    ['getBacklinkCounts (link-queries.ts)', (e) => e.getBacklinkCounts([ids[HUB]!], { suppressFlagged: true }).then((m) => [...m.entries()])],
    ['getSalienceScores (salience.ts)', (e) => e.getSalienceScores([FLAGGED, PLAIN].map((slug) => ({ slug, source_id: 'default' })), { suppressFlagged: true }).then((m) => [...m.entries()].sort())],
    ['countReferrerRows (link-temporal.ts)', (e) => e.countReferrerRows({ sources: ['default'], slugs: [HUB] },
      { referrerSources: ['default'], storedTypes: [], canonicalTypes: [], excludePrivate: false, type: null, eligibility: { suppressFlagged: true } })],
    ['getTimeline (timeline.ts)', (e) => e.getTimeline(FLAGGED, { eligibility: { suppressFlagged: true } })],
  ];

  for (const [name, read] of READS) {
    withAddon(`${name}: the seeded store refuses by name; the store that holds its brain answers as PGLite`, async () => {
      expect(await refusal(() => read(shadow))).toBe('engine_capability_missing:suppress_flagged_unseeded');
      expect(await read(owner)).toEqual(await read(primary));
    });
  }

  withAddon('the switch hides the flagged page on PGLite and on the store that holds its brain (the fixture is not vacuous)', async () => {
    expect([...(await primary.getBacklinkCounts([ids[HUB]!])).values()]).toEqual([2]);
    expect([...(await primary.getBacklinkCounts([ids[HUB]!], { suppressFlagged: true })).values()]).toEqual([1]);
    expect([...(await owner.getBacklinkCounts([ids[HUB]!], { suppressFlagged: true })).values()]).toEqual([1]);
    // Without the switch the seeded store serves, and gives the same counts.
    expect([...(await shadow.getBacklinkCounts([ids[HUB]!])).values()]).toEqual([2]);
  });
});
