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
import type { TimelineOpts } from '../src/core/types.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../src/core/access/caller.ts';
import { addMember } from '../src/core/access/members.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { withEngineScope } from '../src/core/engine-scope.ts';
import { chunk, seedPage } from './engine-parity/chunk-fixtures.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { STORE_MEMBERS } from '../src/core/rust-engine/store-members/index.ts';
import { withSeededStore } from '../src/core/rust-engine/seeded-store.ts';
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
/** A page only alice-example reads (readable_by); its text skips the keyword, so the keyword counts stay as they were. */
const ALICE_ONLY = 'notes/alice-only';
const ALICE_TEXT = 'Alice only plan canaryalicepage';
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
  await seedPage(primary, { slug: ALICE_ONLY, input: { type: 'note', title: 'Alice only', compiled_truth: ALICE_TEXT, timeline: '', frontmatter: { readable_by: ['member:alice-example'] } }, chunks: [chunk(0, ALICE_TEXT)] });
  await primary.addTimelineEntry(ALICE_ONLY, { date: '2026-03-03', source: 'meeting', summary: 'alice only event canaryaliceevent' });
  const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  const { storePath } = await seedInto(primary, addon, dir, 'pglite');
  // The store is a shadow seed's copy (seedInto), so it is opened as one: the members refuse what the seed leaves behind
  // (rust-engine/seeded-store.ts). A store that holds its brain serves those reads (test/engine-parity's Rust arm).
  rust = openRustEngine({ addon, databasePath: storePath, seeded: true });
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

  withAddon('a caller whose policy is wider than the store\'s and top-level minTrust and suppressFlagged still refuse; link paging and temporal reads serve', async () => {
    const refusal = async (run: () => Promise<unknown>) => {
      const error = await (async () => run())().then(() => null, (e: unknown) => e as { code?: string; message?: string });
      return { code: error?.code, message: error?.message };
    };
    // A record the store does not model (an owner read, a lineage grant, a labelled-only grant) refuses.
    const WIDER: Array<[string, Record<string, unknown>]> = [
      ['owner', { ...ALICE, owner: true }], ['lineage', { ...ALICE, lineage: true }], ['labelledOnly', { ...ALICE, labelledOnly: true }],
    ];
    for (const read of READS) {
      for (const [kind, record] of WIDER) {
        const got = await withCallerAccess(record as never, () => refusal(() => read.run(rust as unknown as BrainEngine, { excludePrivate: true })));
        expect({ op: read.op, kind, code: got.code }).toEqual({ op: read.op, kind, code: 'engine_capability_missing' });
      }
    }
    // Master also refused link paging (`page`) and the temporal policy (`temporal`) here. This branch's link members serve
    // both (store-members/links.ts readLinks; test/engine-parity/link-read-options.test.ts compares them with PGLite), so
    // only the top-level timeline options still refuse.
    const refused: Array<[string, () => Promise<unknown>, string]> = [
      ['getTimeline', () => rust.getTimeline(OPEN, { minTrust: 'unknown' } as never), 'minTrust'],
      ['getTimeline', () => rust.getTimeline(OPEN, { suppressFlagged: true } as never), 'suppressFlagged'],
    ];
    for (const [op, run, option] of refused) {
      const got = await refusal(run);
      expect({ op, option, code: got.code, message: got.message })
        .toMatchObject({ code: 'engine_capability_missing', message: expect.stringContaining(`option ${option}`) });
    }
    // Master's Rust store had no keyset page or temporal match for the link reads, so it refused both. This store has
    // them (links.ts readLinks; test/engine-parity/link-read-options.test.ts holds them to PGLite), so they serve here
    // and must give PGLite's bytes.
    const served: Array<[string, (e: BrainEngine) => Promise<unknown>]> = [
      ['getLinks page', (e) => e.getLinks(HUB, { page: { limit: 1 } } as never)],
      ['getBacklinks temporal', (e) => e.getBacklinks(OPEN, { temporal: {} } as never)],
    ];
    for (const [what, run] of served) {
      expect({ what, rust: bytes(await run(rust as unknown as BrainEngine)) }).toEqual({ what, rust: bytes(await run(primary)) });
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
    expect(await both(HUB, {})).toEqual(two(HUB));
    expect(await both(HUB, { eligibility: {} })).toEqual(two(HUB)); // a flag alone hides nothing
    // A seeded store holds none of the primary's receipts (seed/not_copied.rs), so it would serve the flagged entry the
    // primary hides: the member refuses suppressFlagged rather than answer wrong, and the shadow records the refusal.
    expect((await primary.getTimeline(HUB, { eligibility: { suppressFlagged: true } })).map((e) => e.summary)).toEqual([`second event of ${HUB}`]);
    for (const opts of [{ eligibility: { suppressFlagged: true } }, { eligibility: { suppressFlagged: true, floor: 'unknown' }, excludePrivate: true }] as TimelineOpts[]) {
      const error = await rust.getTimeline(HUB, opts).then(() => null, (e: unknown) => e as { code?: string; message?: string });
      expect({ code: error?.code, message: error?.message }).toMatchObject({ code: 'engine_capability_missing', message: expect.stringContaining('eligibility.suppressFlagged') });
    }
    // The shadow records the refusal under its own name, so the swap report counts it apart (evidence.ts uncomparable_by_reason).
    const rig = await startRig({ primary, isolatedChild: true });
    try {
      rig.rust.getTimeline = (...args: unknown[]) => (rust.getTimeline as (...a: unknown[]) => unknown)(...args);
      await rig.engine.getTimeline(HUB, { eligibility: { suppressFlagged: true } });
      const [row] = await rig.finish(1);
      expect(row).toMatchObject({ op: 'getTimeline', outcome: 'capability_missing', reason: expect.stringMatching(/:suppress_flagged_unseeded$/) });
    } finally { rig.cleanup(); }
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

describe('a shadow sample of each read by a remote caller on a restricted brain', () => {
  // A remote read (MCP) runs inside the caller record remoteCallerAccess builds, under the primary's engine scope, and
  // the child replays the Rust read under that same record. This brain is restricted (a page names readers), and the
  // shadow seed copies no folder rules, so the store cannot judge any caller record here: each sample refuses by name.
  // A remote caller on an unrestricted brain compares (the owner-only describe below).
  for (const read of READS) {
    withAddon(`${read.op}: an unbound remote caller's sample refuses by name, never a false match (folder_rules_unseeded)`, async () => {
      const rig = await startRig({ primary, isolatedChild: true });
      try {
        rig.rust[read.op] = (...args: unknown[]) => (rust as unknown as Record<string, (...a: unknown[]) => unknown>)[read.op]!(...args);
        await withEngineScope(primary, async () => {
          const access = await remoteCallerAccess(primary, undefined, undefined, 'http', null, undefined, true);
          expect(access.restricted).toBe(true);
          await withCallerAccess(access, () => read.run(rig.engine, { excludePrivate: true, ...UNREAD }));
        });
        const [row] = await rig.finish(1);
        expect(row).toMatchObject({ op: read.op, outcome: 'capability_missing', private_read: true, reason: expect.stringMatching(/:folder_rules_unseeded$/) });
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
  // The page members (pages.ts pageScope) send a policy that is asked for and turns out off as `excludePrivate: null`,
  // as they did before this file; the store reads null and a missing key alike (`Option<PrivacyPolicy>` in pages.rs),
  // so for getPage and listPages the local caller's call carries that one extra null key and nothing else.
  const CASES: Array<[string, unknown[], unknown[], unknown[]?]> = [
    ['getLinks', [HUB, { sourceId: 'default' }], [['getLinks', HUB, { sourceId: 'default' }]]],
    ['getBacklinks', [OPEN, { sourceIds: ['default', 'other'] }], [['getBacklinks', OPEN, { sourceIds: ['default', 'other'] }]]],
    ['getTimeline', [OPEN, { limit: 5, sourceId: 'default' }], [['getTimeline', OPEN, { limit: 5, sourceId: 'default' }]]],
    ['getPage', [OPEN, { sourceId: 'default' }], [['readPageSnapshot', OPEN, { sourceId: 'default' }]],
      [['readPageSnapshot', OPEN, { sourceId: 'default', excludePrivate: null }]]],
    ['listPages', [{ limit: 10, sort: 'slug' }], [['listPages', { limit: 10, sort: 'slug' }]],
      [['listPages', { limit: 10, sort: 'slug', excludePrivate: null }]]],
  ];
  for (const [member, args, expected, localExpected] of CASES) {
    test(`${member}: the same store call with no policy and with a local caller's policy`, async () => {
      const bare = recording();
      await members[member]!(bare.brain, ...args);
      expect(bare.calls).toEqual(expected);
      const local = recording();
      const last = args.length - 1;
      await members[member]!(local.brain, ...args.slice(0, last), { ...(args[last] as object), ...LOCAL });
      expect(local.calls).toEqual(localExpected ?? expected);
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

describe('a remote MCP read on a brain with members: a non-owner caller sees no page it may not read, and the Rust side refuses, never serves', () => {
  // Each call goes through the real MCP dispatch (remoteCallerAccess, withCallerAccess), on the shadow-wrapped primary;
  // the child replays each read on the Rust brain under the caller's record. A brain with members is restricted, and the
  // shadow seed copies no folder rules or folder-rule stamps, so the store would show a member a page a folder rule keeps
  // from them: every member read refuses by name (folder_rules_unseeded) until the seed carries them.
  const call = async (rig: Awaited<ReturnType<typeof startRig>>, tool: string, params: Record<string, unknown>, member?: string) => {
    const out = await dispatchToolCall(rig.engine, tool, params, { remote: true, transport: 'stdio', sourceId: 'default', ...(member ? { stdioMember: member } : {}) });
    return out.content.map((c) => c.text).join('\n');
  };
  const rigFor = async () => {
    const rig = await startRig({ primary, isolatedChild: true });
    for (const read of READS) rig.rust[read.op] = (...args: unknown[]) => (rust as unknown as Record<string, (...a: unknown[]) => unknown>)[read.op]!(...args);
    return rig;
  };
  beforeAll(async () => {
    if (!HAVE_ADDON) return;
    await addMember(primary, 'alice-example');
    await addMember(primary, 'bob-example');
    __resetPrivateVisibilityCacheForTests();
  });

  withAddon('bob-example reads neither alice-example\'s page nor a private page, and each Rust replay refuses by name', async () => {
    const rig = await rigFor();
    try {
      expect(await call(rig, 'get_page', { slug: ALICE_ONLY }, 'bob-example')).not.toContain('canaryalicepage');
      expect(await call(rig, 'get_page', { slug: SECRET }, 'bob-example')).not.toContain('Secret note');
      expect(await call(rig, 'get_timeline', { slug: ALICE_ONLY }, 'bob-example')).not.toContain('canaryaliceevent');
      const listed = await call(rig, 'list_pages', { limit: 100 }, 'bob-example');
      for (const slug of [ALICE_ONLY, SECRET, ATOM]) expect({ slug, listed: listed.includes(slug) }).toEqual({ slug, listed: false });
      expect(listed).toContain(OPEN);
      const rows = await rig.finish(4);
      expect(rows.map((r) => ({ op: r.op, outcome: r.outcome, private_read: r.private_read, reason: r.reason }))).toEqual([
        { op: 'getPage', outcome: 'capability_missing', private_read: true, reason: 'pages:folder_rules_unseeded' },
        { op: 'getPage', outcome: 'capability_missing', private_read: true, reason: 'pages:folder_rules_unseeded' },
        { op: 'getTimeline', outcome: 'capability_missing', private_read: true, reason: 'timeline:folder_rules_unseeded' },
        // list_pages asks for list columns only (listColumnsOnly), which the store does not build yet: refused, not served.
        { op: 'listPages', outcome: 'capability_missing', private_read: true, reason: expect.any(String) },
      ]);
      expect(rig.stoppedBy).toBeNull();
    } finally { rig.cleanup(); }
  });

  withAddon('under bob-example\'s record the Rust brain itself serves no page: it refuses each read (folder_rules_unseeded)', async () => {
    const access = await withEngineScope(primary, () => remoteCallerAccess(primary, undefined, undefined, 'stdio', null, 'bob-example', true));
    expect(access.identity).toContain('member:bob-example');
    expect(access.owner).toBe(false);
    const { namedRefusalOf } = await import('../src/core/rust-engine/errors.ts');
    const refusal = (fn: () => Promise<unknown>) => fn().then(() => 'served', (e: unknown) => `${(e as { code?: string }).code}:${namedRefusalOf(e)}`);
    for (const slug of [ALICE_ONLY, SECRET, ATOM, OPEN]) {
      expect({ slug, got: await refusal(() => withCallerAccess(access, () => rust.getPage(slug, { excludePrivate: true }))) })
        .toEqual({ slug, got: 'engine_capability_missing:folder_rules_unseeded' });
    }
    expect(await refusal(() => withCallerAccess(access, () => rust.listPages({ limit: 100, sort: 'slug', excludePrivate: true }))))
      .toBe('engine_capability_missing:folder_rules_unseeded');
  });

  withAddon('alice-example reads her own page\'s timeline and no private page\'s; each Rust replay refuses by name', async () => {
    const rig = await rigFor();
    try {
      expect(await call(rig, 'get_timeline', { slug: ALICE_ONLY }, 'alice-example')).toContain('canaryaliceevent');
      expect(await call(rig, 'get_timeline', { slug: SECRET }, 'alice-example')).not.toContain('first event of');
      const rows = await rig.finish(3);
      expect(rows.map((r) => ({ op: r.op, outcome: r.outcome, reason: r.reason }))).toEqual([
        { op: 'getTimeline', outcome: 'capability_missing', reason: 'timeline:folder_rules_unseeded' },
        // The private page's slug resolves through its alias history before the hidden check, so a rename keeps it hidden.
        { op: 'resolveSlugWithAlias', outcome: 'capability_missing', reason: 'not_a_member' },
        { op: 'getTimeline', outcome: 'capability_missing', reason: 'timeline:folder_rules_unseeded' },
      ]);
    } finally { rig.cleanup(); }
  });
});

describe('a brain with an owner-only source: the child renders the caller\'s owner-only form, never the closed one', () => {
  // The owner-only form a read renders depends on the brain's schema version (owner-only.ts): `lineage` hides only a
  // page of an owner-only source (or synthesized from one), `closed` hides every page once the brain has one. A remote
  // record carries its version (remotePolicy.schemaVersion); the child has no engine scope, so a record without it would
  // render `closed` there and the Rust brain would hide a public page the primary serves.
  const VAULT = 'notes/vault-only';
  const PUBLIC = 'notes/public';
  const PUBLIC_TWO = 'notes/public-two';
  let dir2 = '';
  let primary2: PGLiteEngine;
  let rust2: RustEngine;
  beforeAll(async () => {
    if (!HAVE_ADDON) return;
    dir2 = mkdtempSync(join(tmpdir(), 'gbrain-rust-private-reads-vault-'));
    primary2 = new PGLiteEngine();
    await primary2.connect({ engine: 'pglite', database_path: join(dir2, 'primary') } as never);
    await primary2.initSchema();
    await primary2.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('vault', 'vault', $1::text::jsonb) ON CONFLICT (id) DO NOTHING`, [JSON.stringify({ owner_only: true })]);
    const put = (slug: string, sourceId: string) => seedPage(primary2, { slug, input: { type: 'note', title: slug, compiled_truth: `${slug} ${Q} ledger`, timeline: '', frontmatter: {} }, chunks: [chunk(0, `${slug} ${Q} ledger`)] }, { sourceId });
    await put(PUBLIC, 'default');
    await put(PUBLIC_TWO, 'default');
    await put(VAULT, 'vault');
    const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const { storePath } = await seedInto(primary2, addon, dir2, 'pglite');
    rust2 = openRustEngine({ addon, databasePath: storePath, seeded: true }); // a seed's copy (seedInto)
    await rust2.connect({ engine: 'pglite', database_path: storePath } as never);
  }, 180_000);
  afterAll(async () => {
    if (!HAVE_ADDON) return;
    await rust2?.disconnect().catch(() => undefined);
    await primary2?.disconnect().catch(() => undefined);
    rmSync(dir2, { recursive: true, force: true });
  });

  const VAULT_READS: Read[] = [
    { op: 'getPage', run: (e, x) => e.getPage(PUBLIC, { ...x }), slugs: (r) => (r ? [(r as { slug: string }).slug] : []) },
    { op: 'listPages', run: (e, x) => e.listPages({ limit: 100, sort: 'slug', ...x }), slugs: pages },
    { op: 'countKeywordPages', run: (e, x) => e.countKeywordPages(Q, { ...x }), slugs: (r) => Array.from({ length: Number(r) }, () => '?') },
  ];
  for (const read of VAULT_READS) {
    withAddon(`${read.op}: a remote caller's sample keeps the public page and hides the owner-only one on both engines (match)`, async () => {
      const rig = await startRig({ primary: primary2, isolatedChild: true });
      try {
        rig.rust[read.op] = (...args: unknown[]) => (rust2 as unknown as Record<string, (...a: unknown[]) => unknown>)[read.op]!(...args);
        const served = await withEngineScope(primary2, async () => {
          const access = await remoteCallerAccess(primary2, undefined, undefined, 'http', null, undefined, true);
          expect(typeof access.remotePolicy?.schemaVersion).toBe('number');
          return withCallerAccess(access, () => read.run(rig.engine, { excludePrivate: true }));
        });
        expect(read.slugs(served).length).toBeGreaterThan(0); // the public page reads: the primary rendered the lineage form
        if (read.op !== 'countKeywordPages') expect(read.slugs(served)).not.toContain(VAULT);
        const [row] = await rig.finish(1);
        expect(row).toMatchObject({ op: read.op, outcome: 'match', private_read: true });
        expect(row!.rust_rows).toBe(row!.primary_rows); // a match: the Rust brain served the public page too
      } finally { rig.cleanup(); }
    });
  }

  withAddon('getTimeline: a callerless sample refuses under its own name, as the store keeps no timeline-row lineage (owner_only_lineage)', async () => {
    const rig = await startRig({ primary: primary2, isolatedChild: true });
    try {
      rig.rust.getTimeline = (...args: unknown[]) => (rust2.getTimeline as (...a: unknown[]) => unknown)(...args);
      await withEngineScope(primary2, () => rig.engine.getTimeline(PUBLIC, { excludePrivate: true }));
      const [row] = await rig.finish(1);
      expect(row).toMatchObject({ op: 'getTimeline', outcome: 'capability_missing', private_read: true, reason: expect.stringMatching(/:owner_only_lineage$/) });
    } finally { rig.cleanup(); }
  });

  for (const read of VAULT_READS) {
    withAddon(`${read.op}: a callerless sample in the primary's engine scope compares under the same owner-only form (match)`, async () => {
      const rig = await startRig({ primary: primary2, isolatedChild: true });
      try {
        rig.rust[read.op] = (...args: unknown[]) => (rust2 as unknown as Record<string, (...a: unknown[]) => unknown>)[read.op]!(...args);
        const served = await withEngineScope(primary2, () => read.run(rig.engine, { excludePrivate: true }));
        const [row] = await rig.finish(1);
        expect(read.slugs(served).length).toBeGreaterThan(0); // the public page reads: the primary rendered the lineage form
        expect(row).toMatchObject({ op: read.op, outcome: 'match', private_read: true });
        expect(row!.rust_rows).toBe(row!.primary_rows);
      } finally { rig.cleanup(); }
    });
  }
  // A local caller record (CLI `--as`, any record with no remote policy) renders by the engine scope's schema version, as a
  // callerless read does; the child has no scope, so the wrapper must send the version for it too, or the child renders
  // the closed form and hides the public page the primary serves.
  withAddon('getPage: a local caller record with no remote policy compares under the primary\'s owner-only form (match)', async () => {
    const rig = await startRig({ primary: primary2, isolatedChild: true });
    try {
      rig.rust.getPage = (...args: unknown[]) => (rust2.getPage as (...a: unknown[]) => unknown)(...args);
      const served = await withEngineScope(primary2, () =>
        withCallerAccess({ identity: ['member:bob-example'], hidePrivate: true, applyRemoteReadPolicy: true, restricted: false }, () => rig.engine.getPage(PUBLIC, { excludePrivate: true })));
      expect(served?.slug).toBe(PUBLIC);
      const [row] = await rig.finish(1);
      expect(row).toMatchObject({ op: 'getPage', outcome: 'match', private_read: true });
    } finally { rig.cleanup(); }
  });

  // The serving process judges a Rust row the primary did not return by its own policy, outside the read's engine scope:
  // the sample must keep the version the read rendered by, or the check renders the closed form and reads a public page
  // as a leak (pausing the shadow).
  withAddon('listPages: a public row only the Rust side returned is judged under the read\'s owner-only form, never as a leak', async () => {
    const rig = await startRig({ primary: primary2, isolatedChild: true });
    try {
      rig.rust.listPages = (...args: unknown[]) => rust2.listPages({ ...(args[0] as object), limit: 100 } as never);
      const served = await withEngineScope(primary2, () => rig.engine.listPages({ limit: 1, sort: 'slug', excludePrivate: true }));
      expect(pages(served)).toEqual([PUBLIC]);
      const [row] = await rig.finish(1);
      expect(row!.outcome).not.toBe('privacy_diverged');
      expect(row).toMatchObject({ op: 'listPages', private_read: true });
      expect(rig.stoppedBy).toBeNull();
    } finally { rig.cleanup(); }
  });
});

describe('a page with a withdrawal or a purge: a seeded store refuses a private read; a store that holds its brain overlays them, so a private read answers as PGLite does', () => {
  // PGLite overlays a page's withdrawals and the source's `*` purges on the text getPage returns (page-state/snapshot.ts).
  // The store reports them in the snapshot and the Rust member overlays them the same way (snapshot-overlay.ts). A seeded
  // store (a shadow's copy, `seeded: true`) still refuses a read under excludePrivate (pages.ts getPage,
  // `withdrawal_overlay`): it compares against a primary whose ledger rows the seed may not match. A store that holds its
  // brain (rust4 here, the same seed opened with no flag) has no such comparison, so it overlays with or without
  // excludePrivate and its answer is PGLite's.
  const WITHDRAWN = 'people/dana-example';
  const PURGED = 'people/erin-example';
  const body = (gone: string, kept: string) => `Prose.\n\n${renderFactsTable([
    { rowNum: 1, claim: gone, kind: 'fact', confidence: 1, visibility: 'world', notability: 'high', active: true },
    { rowNum: 2, claim: kept, kind: 'fact', confidence: 1, visibility: 'world', notability: 'high', active: true },
  ] as never)}\n\nMore prose.`;
  const GONE_CLAIM: Record<string, string> = { [WITHDRAWN]: 'Withdrawn world claim', [PURGED]: 'Globally purged claim' };
  /** The claim as a live fence row (`| n | claim |`): PGLite's overlay keeps a withdrawn row struck through (`~~claim~~`). */
  const liveRow = (claim: string) => new RegExp(`\\|\\s*${claim}\\s*\\|`);
  let dir3 = '';
  let dir4 = '';
  let primary3: PGLiteEngine;
  let rust3: RustEngine;
  let rust4: RustEngine;
  beforeAll(async () => {
    if (!HAVE_ADDON) return;
    dir3 = mkdtempSync(join(tmpdir(), 'gbrain-rust-private-reads-withdrawn-'));
    primary3 = new PGLiteEngine();
    await primary3.connect({ engine: 'pglite', database_path: join(dir3, 'primary') } as never);
    await primary3.initSchema();
    await primary3.putPage(WITHDRAWN, { type: 'person', title: 'Dana', compiled_truth: body('Withdrawn world claim', 'Kept world claim') });
    await primary3.putPage(PURGED, { type: 'person', title: 'Erin', compiled_truth: body('Globally purged claim', 'Kept claim two') });
    await primary3.executeRaw("INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash) VALUES ('default', 'world', $2, gbrain_fact_fingerprint($1))", ['Withdrawn world claim', WITHDRAWN]);
    await primary3.executeRaw("INSERT INTO fact_purges(source_id, visibility, subject, fact_hash, request_id, actor, reason) VALUES ('default', 'world', '*', gbrain_fact_fingerprint($1), gen_random_uuid(), 'test', 'test')", ['Globally purged claim']);
    const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const { storePath } = await seedInto(primary3, addon, dir3, 'pglite');
    rust3 = openRustEngine({ addon, databasePath: storePath, seeded: true }); // a seed's copy (seedInto)
    await rust3.connect({ engine: 'pglite', database_path: storePath } as never);
    // The same primary seeded again and opened as a store that holds its brain (no `seeded`, no `foldersUnseeded`).
    dir4 = mkdtempSync(join(tmpdir(), 'gbrain-rust-private-reads-withdrawn-held-'));
    const held = await seedInto(primary3, addon, dir4, 'pglite');
    rust4 = openRustEngine({ addon, databasePath: held.storePath });
    await rust4.connect({ engine: 'pglite', database_path: held.storePath } as never);
  }, 180_000);
  afterAll(async () => {
    if (!HAVE_ADDON) return;
    await rust3?.disconnect().catch(() => undefined);
    await rust4?.disconnect().catch(() => undefined);
    await primary3?.disconnect().catch(() => undefined);
    rmSync(dir3, { recursive: true, force: true });
    rmSync(dir4, { recursive: true, force: true });
  });

  withAddon('a seeded store: getPage under excludePrivate refuses a page with a withdrawal and a source with a purge; without it, the overlaid page reads', async () => {
    for (const slug of [WITHDRAWN, PURGED]) {
      const error = await rust3.getPage(slug, { excludePrivate: true }).then(() => null, (e: unknown) => e as { code?: string; message?: string });
      expect({ code: error?.code, message: error?.message }).toMatchObject({ code: 'engine_capability_missing', message: expect.stringContaining('withdrawals or purges') });
      expect((await rust3.getPage(slug))?.slug).toBe(slug);
    }
  });

  withAddon('a private sample of such a page on a seeded store is recorded under its own name (withdrawal_overlay)', async () => {
    const rig = await startRig({ primary: primary3, isolatedChild: true });
    try {
      rig.rust.getPage = (...args: unknown[]) => (rust3.getPage as (...a: unknown[]) => unknown)(...args);
      await rig.engine.getPage(PURGED, { excludePrivate: true });
      const [row] = await rig.finish(1);
      expect(row).toMatchObject({ op: 'getPage', outcome: 'capability_missing', private_read: true, reason: expect.stringMatching(/:withdrawal_overlay$/) });
    } finally { rig.cleanup(); }
  });

  withAddon('a store that holds its brain: getPage answers the same text as PGLite with and without excludePrivate, and neither shows the forgotten claim as live', async () => {
    for (const slug of [WITHDRAWN, PURGED]) {
      for (const opts of [{ excludePrivate: true }, undefined]) {
        const [served, expected] = [await rust4.getPage(slug, opts), await primary3.getPage(slug, opts)];
        expect({ slug, opts, text: served?.compiled_truth }).toEqual({ slug, opts, text: expected?.compiled_truth });
        expect(served?.compiled_truth).not.toMatch(liveRow(GONE_CLAIM[slug]!));
      }
    }
  });

  withAddon('a private sample of such a page on a store that holds its brain is a match with the private-read marker', async () => {
    const rig = await startRig({ primary: primary3, isolatedChild: true });
    try {
      rig.rust.getPage = (...args: unknown[]) => (rust4.getPage as (...a: unknown[]) => unknown)(...args);
      await rig.engine.getPage(PURGED, { excludePrivate: true });
      const [row] = await rig.finish(1);
      expect(row).toMatchObject({ op: 'getPage', outcome: 'match', private_read: true });
    } finally { rig.cleanup(); }
  });

  // The read without excludePrivate. Master's store returned the stored text, so its sample differed (never a false
  // match). This trunk's Rust member overlays the withdrawals and purges as PGLite does (snapshot-overlay.ts; held to
  // PGLite by test/engine-parity/page-withdrawal-overlay.test.ts), so the text is the same and the sample is a match.
  for (const [slug, gone] of [[WITHDRAWN, 'Withdrawn world claim'], [PURGED, 'Globally purged claim']] as const) {
    withAddon(`a sample without excludePrivate of ${slug} reads the same overlaid text on both engines (match)`, async () => {
      const overlaid = (await primary3.getPage(slug))!.compiled_truth;
      expect(overlaid).not.toContain(`| ${gone} |`); // the primary did overlay it: struck (withdrawal) or removed (purge)
      // A withdrawal keeps its row struck out ("~~claim~~ ... forgotten: memory withdrawn"); a purge drops the row; the rest of the table stays.
      if (slug === WITHDRAWN) expect(overlaid).toContain(`~~${gone}~~`);
      else expect(overlaid).not.toContain(gone);
      expect(overlaid).toContain(slug === WITHDRAWN ? 'Kept world claim' : 'Kept claim two');
      expect((await rust3.getPage(slug))!.compiled_truth).toBe(overlaid);
      const rig = await startRig({ primary: primary3, isolatedChild: true });
      try {
        rig.rust.getPage = (...args: unknown[]) => (rust3.getPage as (...a: unknown[]) => unknown)(...args);
        await rig.engine.getPage(slug);
        const [row] = await rig.finish(1);
        expect(row).toMatchObject({ op: 'getPage', outcome: 'match' });
      } finally { rig.cleanup(); }
    });
  }
});

describe('owner-only marks the store does not judge: a private read under the lineage form refuses, never serves', () => {
  // The SQL reads every derived row and synthesized concept or question as owner-only while a global ('*', 'unguarded') or
  // ('*', 'row_security') mark stands, and a timeline row by its own recorded marks. The store follows neither: the seed
  // carries the global marks and the primary's held flag (owner_only_marks.rs), and the members refuse.
  const PAGE = 'notes/plain';
  const OTHER = 'notes/plain-two';
  type Brain = { dir: string; primary: PGLiteEngine; rust: RustEngine };
  const brains = new Map<string, Brain>();
  const MARKS: Record<string, Array<[string, string]>> = {
    unguarded: [['*', 'unguarded']], row_security: [['*', 'row_security']], row: [['timeline_entries', '1']], none: [],
  };
  beforeAll(async () => {
    if (!HAVE_ADDON) return;
    for (const [name, marks] of Object.entries(MARKS)) brains.set(name, await brainWith(marks));
  });
  async function brainWith(marks: Array<[string, string]>): Promise<Brain> {
    const d = mkdtempSync(join(tmpdir(), 'gbrain-rust-private-reads-marks-'));
    const p = new PGLiteEngine();
    await p.connect({ engine: 'pglite', database_path: join(d, 'primary') } as never);
    await p.initSchema();
    for (const slug of [PAGE, OTHER]) {
      await seedPage(p, { slug, input: { type: 'note', title: slug, compiled_truth: `${slug} ${Q} ledger`, timeline: '', frontmatter: {} }, chunks: [chunk(0, `${slug} ${Q} ledger`)] });
      await p.addTimelineEntry(slug, { date: '2026-03-01', source: 'meeting', summary: `event of ${slug}` });
    }
    await p.addLink(PAGE, OTHER, 'plain to two', 'mentions');
    for (const [table, id] of marks) await p.executeRaw('INSERT INTO owner_only_marks (row_table, row_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [table, id]);
    // SQL's own mark writers set the held flag with every mark; a raw insert does not, so the fixture sets it as they do.
    if (marks.length) await p.executeRaw('SELECT gbrain_owner_only_hold()');
    const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const { storePath } = await seedInto(p, addon, d, 'pglite');
    const r = openRustEngine({ addon, databasePath: storePath, seeded: true }); // a seed's copy (seedInto)
    await r.connect({ engine: 'pglite', database_path: storePath } as never);
    return { dir: d, primary: p, rust: r };
  }
  afterAll(async () => {
    for (const b of brains.values()) {
      await b.rust.disconnect().catch(() => undefined);
      await b.primary.disconnect().catch(() => undefined);
      rmSync(b.dir, { recursive: true, force: true });
    }
  });
  const sample = async (b: Brain, op: string, run: (e: BrainEngine) => Promise<unknown>) => {
    const rig = await startRig({ primary: b.primary, isolatedChild: true });
    try {
      rig.rust[op] = (...args: unknown[]) => (b.rust as unknown as Record<string, (...a: unknown[]) => unknown>)[op]!(...args);
      await withEngineScope(b.primary, () => run(rig.engine));
      const [row] = await rig.finish(1);
      expect(rig.stoppedBy).toBeNull();
      return row!;
    } finally { rig.cleanup(); }
  };
  const MARK_READS: Array<[string, (e: BrainEngine) => Promise<unknown>]> = [
    ['getPage', (e) => e.getPage(PAGE, { excludePrivate: true })],
    ['listPages', (e) => e.listPages({ limit: 100, sort: 'slug', excludePrivate: true })],
    ['getLinks', (e) => e.getLinks(PAGE, { excludePrivate: true })],
    ['getBacklinks', (e) => e.getBacklinks(OTHER, { excludePrivate: true })],
    ['countKeywordPages', (e) => e.countKeywordPages(Q, { excludePrivate: true })],
    ['getTimeline', (e) => e.getTimeline(PAGE, { excludePrivate: true })],
  ];

  for (const global of ['unguarded', 'row_security']) {
    for (const [op, run] of MARK_READS) {
      withAddon(`${op}: a global ('*', '${global}') mark refuses the callerless sample under its own name (owner_only_closed)`, async () => {
        const b = brains.get(global)!;
        const row = await sample(b, op, run);
        expect(row).toMatchObject({ op, outcome: 'capability_missing', private_read: true, reason: expect.stringMatching(/:owner_only_closed$/) });
      });
    }
  }

  withAddon('getTimeline: a timeline-row mark the seed drops leaves the held flag on, so the guard holds, so the sample refuses (owner_only_lineage); a page read still compares', async () => {
    const b = brains.get('row')!;
    const timeline = await sample(b, 'getTimeline', MARK_READS[5]![1]);
    expect(timeline).toMatchObject({ op: 'getTimeline', outcome: 'capability_missing', private_read: true, reason: expect.stringMatching(/:owner_only_lineage$/) });
    const page = await sample(b, 'getPage', MARK_READS[0]![1]);
    expect(page).toMatchObject({ op: 'getPage', outcome: 'match', private_read: true });
  });

  withAddon('with no mark at all, every read compares (match): the refusals above come from the marks', async () => {
    const b = brains.get('none')!;
    for (const [op, run] of MARK_READS) {
      const row = await sample(b, op, run);
      expect({ op, outcome: row.outcome }).toEqual({ op, outcome: 'match' });
    }
  });
});

describe('caller records the store cannot judge refuse by name (no addon)', () => {
  // A recording brain stands in for the store: the refusal comes before any store read. The refusals are a seeded
  // store's (seeded-store.ts: the seed copies no folder rules), so each call runs as RustEngine runs a member of a store
  // opened with `seeded: true`; a brain marked `foldersUnseeded` (the other way to open one) is a seeded store too. Master's
  // store was only ever a seed; on this line a store that holds its brain (a served multi-user brain) has its own folder
  // rules and serves the same record, which test/engine-parity holds to PGLite's bytes on the Rust arm and the last case
  // here checks.
  const recording = (unseeded = false) => {
    const calls: string[] = [];
    const brain = new Proxy({}, { get: (_t, prop) => prop === 'foldersUnseeded' ? unseeded : async () => {
      calls.push(String(prop));
      return prop === 'ownerOnlyMarkState' ? { closed: false, rowSecurity: false, held: false } : prop === 'readPageSnapshot' ? null : prop === 'countKeywordPages' ? 0 : [];
    } });
    return { brain: brain as never, calls };
  };
  const members = STORE_MEMBERS as unknown as Record<string, (b: never, ...a: unknown[]) => Promise<unknown>>;
  const refusalOf = async (fn: () => Promise<unknown>) => {
    const { namedRefusalOf } = await import('../src/core/rust-engine/errors.ts');
    return fn().then(() => 'served', (e: unknown) => `${(e as { code?: string }).code}:${namedRefusalOf(e) ?? 'unnamed'}`);
  };
  const RECORD = { identity: ['member:bob-example'], hidePrivate: true, applyRemoteReadPolicy: true };
  const seeded = <T,>(fn: () => T): T => withSeededStore(fn);
  const CALLS: Array<[string, unknown[]]> = [
    ['getPage', [OPEN, { excludePrivate: true }]],
    ['listPages', [{ limit: 10, sort: 'slug', excludePrivate: true }]],
    ['getLinks', [HUB, { excludePrivate: true }]],
    ['getBacklinks', [OPEN, { excludePrivate: true }]],
    ['getTimeline', [OPEN, { excludePrivate: true }]],
    ['countKeywordPages', [Q, { excludePrivate: true }]],
  ];
  for (const [member, args] of CALLS) {
    test(`${member}: a member's record on a restricted brain refuses (folder_rules_unseeded); on an unrestricted brain it reads the store`, async () => {
      const restricted = recording();
      expect(await refusalOf(() => seeded(() => withCallerAccess({ ...RECORD, restricted: true }, () => members[member]!(restricted.brain, ...args)))))
        .toBe('engine_capability_missing:folder_rules_unseeded');
      expect(restricted.calls).toEqual([]);
      const open = recording();
      expect(await refusalOf(() => seeded(() => withCallerAccess({ ...RECORD, restricted: false }, () => members[member]!(open.brain, ...args))))).toBe('served');
      expect(open.calls.length).toBeGreaterThan(0);
      // A store that holds its brain (not seeded) reads the store for the same record on the restricted brain.
      const primaryStore = recording();
      expect(await refusalOf(() => withCallerAccess({ ...RECORD, restricted: true }, () => members[member]!(primaryStore.brain, ...args)))).toBe('served');
      expect(primaryStore.calls.length).toBeGreaterThan(0);
    });
  }
  for (const [member, args] of CALLS.slice(0, 2)) {
    test(`${member}: a caller with a private-readable grant refuses (private_grant), as the shadow reads its private pages as a leak`, async () => {
      const brain = recording();
      expect(await refusalOf(() => seeded(() => withCallerAccess({ ...RECORD, restricted: false, privateReadableSources: ['default'] }, () => members[member]!(brain.brain, ...args)))))
        .toBe('engine_capability_missing:private_grant');
      expect(brain.calls).toEqual([]);
      const primaryStore = recording();
      expect(await refusalOf(() => withCallerAccess({ ...RECORD, restricted: false, privateReadableSources: ['default'] }, () => members[member]!(primaryStore.brain, ...args)))).toBe('served');
    });
  }
  for (const [member, args] of CALLS.slice(2)) {
    test(`${member}: a caller with a private-readable grant reads the store (no page rows to misjudge)`, async () => {
      const brain = recording();
      expect(await refusalOf(() => seeded(() => withCallerAccess({ ...RECORD, restricted: false, privateReadableSources: ['default'] }, () => members[member]!(brain.brain, ...args))))).toBe('served');
    });
  }
  for (const [member, args] of CALLS) {
    test(`${member}: a store that keeps its own folder rules (no foldersUnseeded mark) judges the same record itself`, async () => {
      const own = recording(false);
      expect(await refusalOf(() => withCallerAccess({ ...RECORD, restricted: true }, () => members[member]!(own.brain, ...args)))).toBe('served');
      expect(own.calls.length).toBeGreaterThan(0);
    });
  }
});
