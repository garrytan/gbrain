/**
 * Shadow mode compares the page, link, timeline and keyword-count reads a caller makes under `excludePrivate`, with the Rust
 * engine's own answer, instead of writing them `capability_missing`.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: for each of getLinks, getBacklinks, getTimeline, getPage, countKeywordPages and listPages, a read under
 *    `excludePrivate` on a Rust brain seeded from a PGLite brain returns the same bytes as PGLite, never shows the private
 *    page, and a shadow sample of it is a `match` with the private-read marker. The options a production read adds beside
 *    it (`requireSafeChunks`, an empty `takesHoldersAllowList`) change nothing, and the timeline's `eligibility` policy
 *    (none, `{}`, `floor`, `suppressFlagged`) hides the same entries on both engines.
 *  - Regression: the Rust members refused `excludePrivate` (their option allow-lists lacked it), so every such shadow
 *    sample was `capability_missing` and the privacy question for these kinds never closed (swap criterion 6). On master
 *    each kind's case here fails on that refusal.
 *  - Why existing coverage misses it: the engine-parity cases count a typed refusal as a pass, and the shadow privacy tests
 *    answer the Rust side with fakes; nothing ran the real Rust members under the policy through the shadow child.
 *  - Seam: none in the engines. The shadow rig (test/helpers/shadow-stable-harness.ts) runs the real supervisor and child
 *    in this process, with the real Rust engine as the child's answer.
 * The addon tests need `bun run rust:build` (rust/target/addon) and skip without it, as rust-engine-store.test.ts does.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { chunk, seedPage } from './engine-parity/chunk-fixtures.ts';
import { STORE_MEMBERS } from '../src/core/rust-engine/store-members/index.ts';
import { ALICE } from './helpers/shadow-checks-scenarios.ts';
import { seedInto } from './helpers/shadow-seed-fixture.ts';
import { startRig } from './helpers/shadow-stable-harness.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1') {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const Q = 'lanternfish';
const OPEN = 'notes/open';
const SECRET = 'notes/secret';
const ATOM = 'atoms/derived';
const HUB = 'notes/hub';
const QUARANTINED = 'notes/quarantined';
const GONE = 'notes/gone';
/** The values a production read sends beside excludePrivate (readPolicyOpts); none of these members reads them. */
const UNREAD = { requireSafeChunks: true, takesHoldersAllowList: [] as string[] };

let dir = '';
let primary: PGLiteEngine;
let rust: RustEngine;

beforeAll(async () => {
  if (!HAVE_ADDON) return;
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
  dir = mkdtempSync(join(tmpdir(), 'gbrain-rust-private-reads-'));
  primary = new PGLiteEngine();
  await primary.connect({ engine: 'pglite', database_path: join(dir, 'primary') } as never);
  await primary.initSchema();
  const page = (slug: string, title: string, frontmatter: Record<string, unknown> = {}, type: 'note' | 'atom' = 'note') =>
    seedPage(primary, { slug, input: { type, title, compiled_truth: `${title} ${Q} ledger`, timeline: '', frontmatter }, chunks: [chunk(0, `${title} ${Q} ledger`)] });
  await page(OPEN, 'Open note');
  await page(SECRET, 'Secret note', { visibility: 'private' });
  await page(ATOM, 'Derived atom', {}, 'atom'); // an atom with no visibility is private
  await page(HUB, 'Hub note');
  await page(QUARANTINED, 'Quarantined note', { quarantine: 'test' });
  await page(GONE, 'Gone note');
  for (const to of [OPEN, SECRET, ATOM]) await primary.addLink(HUB, to, `hub to ${to}`, 'mentions');
  await primary.addLink(SECRET, OPEN, 'secret to open', 'mentions');
  await primary.addLink(ATOM, OPEN, 'atom to open', 'mentions');
  for (const slug of [OPEN, SECRET, ATOM, HUB, QUARANTINED, GONE]) {
    await primary.addTimelineEntry(slug, { date: '2026-03-01', source: 'meeting', summary: `first event of ${slug}` });
    await primary.addTimelineEntry(slug, { date: '2026-03-02', source: 'meeting', summary: `second event of ${slug}` });
  }
  await primary.softDeletePage(GONE);
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  const { storePath } = await seedInto(primary, addon, dir, 'pglite');
  rust = openRustEngine({ addon, databasePath: storePath });
  await rust.connect({ engine: 'pglite', database_path: storePath } as never);
}, 180_000);

afterAll(async () => {
  if (!HAVE_ADDON) return;
  await rust?.disconnect().catch(() => undefined);
  await primary?.disconnect().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
  resetGateway();
});

type Read = { op: string; run: (e: BrainEngine, extra?: Record<string, unknown>) => Promise<unknown>; slugs: (r: unknown) => string[] };
const pages = (r: unknown) => (r as Array<{ slug: string }>).map((p) => p.slug);
const READS: Read[] = [
  { op: 'getLinks', run: (e, x) => e.getLinks(HUB, { ...x }), slugs: (r) => (r as Array<{ to_slug: string }>).map((l) => l.to_slug) },
  { op: 'getBacklinks', run: (e, x) => e.getBacklinks(OPEN, { ...x }), slugs: (r) => (r as Array<{ from_slug: string }>).map((l) => l.from_slug) },
  // A private page's own timeline reads empty; its slug stands for its entries here.
  { op: 'getTimeline', run: (e, x) => e.getTimeline(SECRET, { ...x }), slugs: (r) => ((r as unknown[]).length > 0 ? [SECRET] : []) },
  { op: 'getPage', run: (e, x) => e.getPage(SECRET, { ...x }), slugs: (r) => (r ? [(r as { slug: string }).slug] : []) },
  { op: 'countKeywordPages', run: (e, x) => e.countKeywordPages(Q, { ...x }), slugs: (r) => Array.from({ length: Number(r) }, () => '?') },
  { op: 'listPages', run: (e, x) => e.listPages({ limit: 100, sort: 'slug', ...x }), slugs: pages },
];
/**
 * The JSON text of a result with each object's keys in sorted order. The Rust codec builds its rows with the keys in
 * another order than the SQL row (a difference that predates this file and that JSON readers do not see); every key and
 * value byte must still be the same.
 */
const bytes = (v: unknown): string => JSON.stringify(v, (_key, value: unknown) =>
  (value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : value));

describe('the page, link, timeline and keyword-count reads under excludePrivate on a Rust brain', () => {
  for (const read of READS) {
    withAddon(`${read.op}: the same bytes as PGLite, the private pages hidden, and shown again without the policy`, async () => {
      const hidden = await read.run(primary, { excludePrivate: true });
      const open = await read.run(primary);
      expect(bytes(await read.run(rust as unknown as BrainEngine, { excludePrivate: true }))).toBe(bytes(hidden));
      expect(bytes(await read.run(rust as unknown as BrainEngine))).toBe(bytes(open));
      expect(read.slugs(hidden)).not.toContain(SECRET);
      expect(read.slugs(hidden)).not.toContain(ATOM);
      if (read.op === 'countKeywordPages') expect([hidden, open]).toEqual([2, 4]); // open and hub; plus secret and atom (keyword search skips the quarantined page)
      else expect(read.slugs(open).some((s) => s === SECRET || s === ATOM)).toBe(true);
    });
  }

  withAddon('requireSafeChunks and an empty takesHoldersAllowList beside excludePrivate change no byte on either engine', async () => {
    for (const read of READS) {
      const base = bytes(await read.run(primary, { excludePrivate: true }));
      expect({ op: read.op, pglite: bytes(await read.run(primary, { excludePrivate: true, ...UNREAD })) }).toEqual({ op: read.op, pglite: base });
      expect({ op: read.op, rust: bytes(await read.run(rust as unknown as BrainEngine, { excludePrivate: true, ...UNREAD })) }).toEqual({ op: read.op, rust: base });
    }
  });

  withAddon('a caller whose policy is wider than the store\'s, top-level minTrust and suppressFlagged, and link paging still refuse', async () => {
    const refusal = async (run: () => Promise<unknown>) => {
      const error = await (async () => run())().then(() => null, (e: unknown) => e as { code?: string; message?: string });
      return { code: error?.code, message: error?.message };
    };
    for (const read of READS) {
      const got = await withCallerAccess(ALICE as never, () => refusal(() => read.run(rust as unknown as BrainEngine, { excludePrivate: true })));
      expect({ op: read.op, code: got.code }).toEqual({ op: read.op, code: 'engine_capability_missing' });
    }
    const refused: Array<[string, () => Promise<unknown>, string]> = [
      ['getTimeline', () => rust.getTimeline(OPEN, { minTrust: 'unknown' } as never), 'minTrust'],
      ['getTimeline', () => rust.getTimeline(OPEN, { suppressFlagged: true } as never), 'suppressFlagged'],
      ['getLinks', () => rust.getLinks(HUB, { page: { limit: 1 } } as never), 'page'],
      ['getBacklinks', () => rust.getBacklinks(OPEN, { temporal: { mode: 'present' } } as never), 'temporal'],
    ];
    for (const [op, run, option] of refused) {
      const got = await refusal(run);
      expect({ op, option, code: got.code, message: got.message })
        .toMatchObject({ code: 'engine_capability_missing', message: expect.stringContaining(`option ${option}`) });
    }
  });
});

describe('the timeline eligibility policy on a Rust brain', () => {
  const both = async (slug: string, opts: Record<string, unknown>) => {
    const p = await primary.getTimeline(slug, opts);
    const r = await rust.getTimeline(slug, opts);
    expect(bytes(r)).toBe(bytes(p));
    return p.map((e) => e.summary).sort();
  };
  const two = (slug: string) => [`first event of ${slug}`, `second event of ${slug}`];

  withAddon('no policy reads a quarantined and a soft-deleted page\'s entries; any policy object hides them (eligible_only)', async () => {
    expect(await both(QUARANTINED, {})).toEqual(two(QUARANTINED));
    expect(await both(GONE, {})).toEqual(two(GONE));
    expect(await both(QUARANTINED, { eligibility: {} })).toEqual([]);
    expect(await both(GONE, { eligibility: {} })).toEqual([]);
    expect(await both(OPEN, { eligibility: {} })).toEqual(two(OPEN));
    expect(await both(OPEN, { eligibility: {}, excludePrivate: true })).toEqual(two(OPEN));
    expect(await both(SECRET, { eligibility: {}, excludePrivate: true })).toEqual([]);
  });

  withAddon('a floor keeps the entries at or above it and hides the ones below (min_trust)', async () => {
    // Every entry here is written with no declared tier: `unknown`, which ranks below `agent_written`.
    expect(await both(OPEN, { eligibility: { floor: 'unknown' } })).toEqual(two(OPEN));
    expect(await both(OPEN, { eligibility: { floor: 'agent_written' } })).toEqual([]);
    expect(await both(OPEN, { eligibility: { floor: 'unknown' }, excludePrivate: true })).toEqual(two(OPEN));
  });

  withAddon('suppressFlagged hides an agent-written-or-lower entry with an activation flag, and only that entry (suppress_flagged)', async () => {
    const entries = await primary.getTimeline(HUB);
    const flagged = entries.find((e) => e.summary === `first event of ${HUB}`)!;
    expect((await rust.getTimeline(HUB)).map((e) => e.id)).toEqual(entries.map((e) => e.id)); // the seed kept the ids
    const receipt = {
      target_table: 'timeline_entries' as const, target_id: String(flagged.id), source_id: 'default', content_hash: 'hash-a', tier: 'unknown',
      detector_version: 1, verdict: 'flag' as const, reason_families: ['standing_instruction'], reasons: ['test'], detector_error: false, request_id: null,
    };
    // Receipts are not seeded into the store (seed/not_copied.rs), so each engine records its own.
    await primary.upsertWriteGateReceipt(receipt);
    await (rust.openStore('test').brain as unknown as { upsertWriteGateReceipt(input: unknown): Promise<number> }).upsertWriteGateReceipt(receipt);
    expect(await both(HUB, {})).toEqual(two(HUB));
    expect(await both(HUB, { eligibility: {} })).toEqual(two(HUB)); // a flag alone hides nothing
    expect(await both(HUB, { eligibility: { suppressFlagged: true } })).toEqual([`second event of ${HUB}`]);
    expect(await both(HUB, { eligibility: { suppressFlagged: true, floor: 'unknown' }, excludePrivate: true })).toEqual([`second event of ${HUB}`]);
  });
});

describe('a shadow sample of each read under excludePrivate', () => {
  for (const read of READS) {
    withAddon(`${read.op}: the child compares it with the Rust engine and records a match with the private-read marker`, async () => {
      const rig = await startRig({ primary });
      try {
        rig.rust[read.op] = (...args: unknown[]) => (rust as unknown as Record<string, (...a: unknown[]) => unknown>)[read.op]!(...args);
        await read.run(rig.engine, { excludePrivate: true, ...UNREAD });
        const [row] = await rig.finish(1);
        expect(row).toMatchObject({ op: read.op, outcome: 'match', private_read: true });
        expect(rig.stoppedBy).toBeNull();
      } finally { rig.cleanup(); }
    });
  }
});

describe('a read with no private-page policy sends the store what it sent before', () => {
  // No addon: each member runs on a brain that records its calls. A local caller's read policy (readPolicyOpts with
  // remote false) carries `excludePrivate: false` and `requireSafeChunks: false`; the store must get the same arguments
  // as with no policy at all, and the same as before this change (this case passes unchanged on the old members).
  const recording = () => {
    const calls: unknown[] = [];
    const brain = new Proxy({}, { get: (_t, prop) => async (...args: unknown[]) => {
      calls.push([String(prop), ...args]);
      return prop === 'readPageSnapshot' ? null : prop === 'countKeywordPages' ? 0 : [];
    } });
    return { brain: brain as never, calls };
  };
  const members = STORE_MEMBERS as unknown as Record<string, (b: never, ...a: unknown[]) => Promise<unknown>>;
  const LOCAL = { excludePrivate: false, requireSafeChunks: false };
  const CASES: Array<[string, unknown[], unknown[]]> = [
    ['getLinks', [HUB, { sourceId: 'default' }], [['getLinks', HUB, { sourceId: 'default' }]]],
    ['getBacklinks', [OPEN, { sourceIds: ['default', 'other'] }], [['getBacklinks', OPEN, { sourceIds: ['default', 'other'] }]]],
    ['getTimeline', [OPEN, { limit: 5, sourceId: 'default' }], [['getTimeline', OPEN, { limit: 5, sourceId: 'default' }]]],
    ['getPage', [OPEN, { sourceId: 'default' }], [['readPageSnapshot', OPEN, { sourceId: 'default' }]]],
    ['listPages', [{ limit: 10, sort: 'slug' }], [['listPages', { limit: 10, sort: 'slug' }]]],
  ];
  for (const [member, args, expected] of CASES) {
    test(`${member}: the same store call with no policy and with a local caller's policy`, async () => {
      const bare = recording();
      await members[member]!(bare.brain, ...args);
      expect(bare.calls).toEqual(expected);
      const local = recording();
      const last = args.length - 1;
      await members[member]!(local.brain, ...args.slice(0, last), { ...(args[last] as object), ...LOCAL });
      expect(local.calls).toEqual(expected);
    });
  }
  test('countKeywordPages: the same store call with no policy and with a local caller\'s policy', async () => {
    const bare = recording();
    await members.countKeywordPages!(bare.brain, Q, {});
    const local = recording();
    await members.countKeywordPages!(local.brain, Q, { ...LOCAL });
    expect(local.calls).toEqual(bare.calls);
    expect(bare.calls.length).toBeGreaterThan(0);
  });
});
