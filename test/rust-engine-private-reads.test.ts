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
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
import { ALICE } from './helpers/shadow-checks-scenarios.ts';
import { markComparisonOnlyEngine, seedInto } from './helpers/shadow-seed-fixture.ts';
import { writeSeedRecord } from '../src/shadow/seed.ts';
import { startRig } from './helpers/shadow-stable-harness.ts';

const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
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
  rust = openRustEngine({ addon, databasePath: storePath });
  await rust.connect({ engine: 'pglite', database_path: storePath } as never);
  markComparisonOnlyEngine(rust);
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
    const refused: Array<[string, () => Promise<unknown>, string]> = [
      ['getTimeline', () => rust.getTimeline(OPEN, { minTrust: 'unknown' } as never), 'minTrust'],
      ['getTimeline', () => rust.getTimeline(OPEN, { suppressFlagged: true } as never), 'suppressFlagged'],
      ['getLinks', () => rust.getLinks(HUB, { page: { limit: 1, cursor: 'x' } } as never), 'page'],
      ['getLinks', () => rust.getLinks(HUB, { page: { relationship: { policy: { minTrust: 'unknown' }, keep: 'hidden' } } } as never), 'page'],
      ['getBacklinks', () => rust.getBacklinks(OPEN, { temporal: { mode: 'present' } } as never), 'temporal'],
    ];
    for (const [op, run, option] of refused) {
      const got = await refusal(run);
      expect({ op, option, code: got.code, message: got.message })
        .toMatchObject({ code: 'engine_capability_missing', message: expect.stringContaining(`option ${option}`) });
    }
  });
  withAddon('a supported link page cuts the hub links with the same bytes', async () => {
    expect((await primary.getLinks(HUB)).length).toBeGreaterThanOrEqual(2);
    expect(await primary.getLinks(HUB, { page: { limit: 1 } })).toHaveLength(1);
    expect(bytes(await rust.getLinks(HUB, { page: { limit: 1 } }))).toBe(bytes(await primary.getLinks(HUB, { page: { limit: 1 } })));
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

describe('the shadow read child stamps its own engine, so a seeded copy of a restricted brain still compares', () => {
  // A restricted primary: a restamped folder rule covers notes/hidden, so the primary's callerless read hides it.
  // The engine opens in beforeAll (the canonical pattern: a PGLiteEngine outside beforeAll leaks its data dir).
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-child-stamp-'));
  let p: PGLiteEngine;
  beforeAll(async () => {
    p = new PGLiteEngine();
    await p.connect({ engine: 'pglite', database_path: join(dir, 'primary') } as never);
    await p.initSchema();
    await p.insertAccessMember({ id: 'alice-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null } as never);
    await p.putPage('notes/plain', { type: 'note', title: 'Plain', compiled_truth: 'plain body', timeline: '', frontmatter: {} } as never);
    await p.putPage('notes/hidden', { type: 'note', title: 'Hidden', compiled_truth: 'hidden body', timeline: '', frontmatter: {} } as never);
    await p.insertFacts([{ fact: 'hidden body fact', row_num: 1, source: 'test', source_markdown_slug: 'notes/hidden', entity_slug: 'notes/hidden', visibility: 'world' } as never], { source_id: 'default' });
    await p.ensureAccessPolicyState('default');
    await p.applyAccessRuleChanges('default', { remove: [], insert: [{ rule_id: 'r-stamp', prefix: 'notes/hidden', readable_by: ['member:alice-example'], covers_derived: true }], pending: ['notes/hidden'], revision: 1, actor: 'owner' } as never);
    await p.finishAccessRestamp('default');
  });
  afterAll(async () => {
    await p?.disconnect().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  });
  withAddon('the child replays a callerless excludePrivate read through its own open of the seeded copy, never an error row', async () => {
    // rig.cleanup() rmSyncs the shadow dir it is given, so each test seeds into its own subdir: the shared primary
    // at dir/primary stays open until afterAll (the XX000 in full-file runs was this cleanup deleting it).
    const sub1 = mkdtempSync(join(dir, 'rig1-'));
    const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const { record, storePath } = await seedInto(p, addon, sub1, 'pglite');
    writeSeedRecord(sub1, record);
    // The child's own engine: a real open of the seeded store, connected and stamped by child.ts itself (never by
    // this test), so its callerless excludePrivate replay compares instead of erroring on the copy's empty rulebook.
    const childEngine = openRustEngine({ addon, databasePath: storePath });
    const rig = await startRig({ primary: p, dir: sub1, unseeded: true, child: { openEngine: () => childEngine as never } });
    try {
      // The serving side answers from the primary (the page is hidden there); the child replays the same callerless
      // read on the seeded copy through its own engine: a real diff is a real answer, an error row is the bug.
      rig.rust.getPage = (...args: unknown[]) => (p as unknown as Record<string, (...a: unknown[]) => unknown>).getPage(...(args as [unknown, unknown]));
      const served = await (rig.engine as unknown as BrainEngine).getPage('notes/hidden', { excludePrivate: true });
      expect(served).toBe(null);
      const [row] = await rig.finish(1);
      expect(row).toMatchObject({ op: 'getPage' });
      // A real comparison verdict: a match, a value diff, or a privacy divergence (the copy holds no folder rules, so
      // its answer can diverge by privacy — a recorded divergence, never an error row that hides the comparison).
      expect(['match', 'diff', 'privacy_diverged']).toContain(String(row.outcome));
    } finally {
      rig.cleanup();
      await childEngine.disconnect().catch(() => undefined);
    }
  }, 180_000);

  withAddon('caller records meet the same rules on a stamped copy: the record gates and the access guards refuse', async () => {
    // The caller-record tier keeps its own gates (M4): a restricted record refuses the fact and ontology families
    // on a stamped copy (the shadow child answers comparisons, never a caller record), the access guards ignore
    // the stamp entirely (neon E), and the member-access hop ignores it by its own gate (cli-entities, D11).
    const { comparisonOnlyStore, markComparisonOnlyEngine } = await import('../src/core/rust-engine/store-members/private-provenance.ts');
    const { namedRefusalOf } = await import('../src/core/rust-engine/errors.ts');
    const outcome = (e: unknown): string => `${String((e as { code?: unknown }).code)}:${String(namedRefusalOf(e) ?? (e as Error).message)}`;
    const sub2 = mkdtempSync(join(dir, 'rig2-'));
    const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const { storePath } = await seedInto(p, addon, sub2, 'pglite');
    const stamped = openRustEngine({ addon, databasePath: storePath });
    await stamped.connect({ engine: 'pglite', database_path: storePath } as never);
    markComparisonOnlyEngine(stamped);
    try {
      expect(comparisonOnlyStore((stamped as unknown as { openStore(member: string): { brain: object } }).openStore('getPage').brain)).toBe(true);
      const record = { identity: ['member:bob-example'], privateReadableSources: [] as string[], hidePrivate: true, restricted: true };
      const under = async (run: () => Promise<unknown>): Promise<string> => {
        try { await run(); return 'served'; } catch (e) { return outcome(e); }
      };
      const guard = <T>(run: () => Promise<T>): (() => Promise<T>) => () => withCallerAccess(record, run);
      const facts = await under(guard(() => withEngineScope(stamped, () => stamped.listFactsByEntity('default', 'notes/hidden', { excludePrivate: true } as never))));
      const ontology = await under(guard(() => withEngineScope(stamped, () => stamped.getOntology('notes/hidden', { excludePrivate: true } as never))));
      const hidden = await under(guard(() => withEngineScope(stamped, () => stamped.readPageHiddenFromCaller('default', 'notes/hidden', { policy: 'access' }))));
      const accessRows = await under(guard(() => withEngineScope(stamped, () => stamped.readCallerPageAccess([{ source_id: 'default', slug: 'notes/hidden' }], { policy: 'access' }))));
      const hop = await under(() => withEngineScope(stamped, () => stamped.readRetirementHop('default', 'notes/hidden', 'member_access')));
      expect(facts).toBe('engine_capability_missing:folder_rules_unseeded');
      expect(ontology).toBe('engine_capability_missing:folder_rules_unseeded');
      expect(hidden).toBe('engine_capability_missing:folder_rules_unseeded');
      expect(accessRows).toBe('engine_capability_missing:folder_rules_unseeded');
      expect(hop).toBe('engine_capability_missing:folder_rules_unseeded');
      // Callerless (no caller record, the default restricted caller), the same guards still refuse on the stamped
      // copy (N1/D12): the access guards ignore the stamp, so the callerless baseline never serves them.
      const callerlessHidden = await under(() => withEngineScope(stamped, () => stamped.readPageHiddenFromCaller('default', 'notes/hidden', { policy: 'access' })));
      const callerlessRows = await under(() => withEngineScope(stamped, () => stamped.readCallerPageAccess([{ source_id: 'default', slug: 'notes/hidden' }], { policy: 'access' })));
      expect(callerlessHidden).toBe('engine_capability_missing:folder_rules_unseeded');
      expect(callerlessRows).toBe('engine_capability_missing:folder_rules_unseeded');
      // A restricted:false record on the stamped copy meets the same access guards (R2): the guards ignore both
      // the stamp and the caller's restricted bit, so an open record never reads the copy either.
      const openHidden = await withCallerAccess({ identity: [] as string[], privateReadableSources: [] as string[], hidePrivate: true, restricted: false },
        () => withEngineScope(stamped, () => stamped.readPageHiddenFromCaller('default', 'notes/hidden', { policy: 'access' })).then(() => 'served', (e: unknown) => outcome(e)));
      const openRows = await withCallerAccess({ identity: [] as string[], privateReadableSources: [] as string[], hidePrivate: true, restricted: false },
        () => withEngineScope(stamped, () => stamped.readCallerPageAccess([{ source_id: 'default', slug: 'notes/hidden' }], { policy: 'access' })).then(() => 'served', (e: unknown) => outcome(e)));
      expect(openHidden).toBe('engine_capability_missing:folder_rules_unseeded');
      expect(openRows).toBe('engine_capability_missing:folder_rules_unseeded');
      // The member-access hop refuses a restricted:false caller record on the stamped copy too (R3): Option B's
      // own gate is unconditional in the caller's restricted bit.
      const openHop = await withCallerAccess({ identity: [] as string[], privateReadableSources: [] as string[], hidePrivate: true, restricted: false },
        () => withEngineScope(stamped, () => stamped.readRetirementHop('default', 'notes/hidden', 'member_access')).then(() => 'served', (e: unknown) => outcome(e)));
      expect(openHop).toBe('engine_capability_missing:folder_rules_unseeded');
      // The world read ignores the stamp by its own gate (M19): the named limit, pinned.
      const world = await withEngineScope(stamped, () => stamped.readPageWorldVisible('default', 'notes/hidden').then(() => 'served', (e: unknown) => outcome(e)));
      expect(world).toBe('engine_capability_missing:folder_rules_unseeded');
    } finally { await stamped.disconnect().catch(() => undefined); }
    // (MUST 2) An unstamped copy refuses the same families even under a restricted:false record: the open form
    // would judge the copy's empty folder_rule_ids, so the gates are unconditional in the caller's restricted bit.
    const unstamped = openRustEngine({ addon, databasePath: storePath });
    await unstamped.connect({ engine: 'pglite', database_path: storePath } as never);
    try {
      expect(comparisonOnlyStore((unstamped as unknown as { openStore(member: string): { brain: object } }).openStore('getPage').brain)).toBe(false);
      const open = { identity: [] as string[], privateReadableSources: [] as string[], hidePrivate: true, restricted: false };
      const under = async (run: () => Promise<unknown>): Promise<string> => {
        try { await run(); return 'served'; } catch (e) { return outcome(e); }
      };
      const guard = <T>(run: () => Promise<T>): (() => Promise<T>) => () => withCallerAccess(open, run);
      const page = await under(guard(() => withEngineScope(unstamped, () => unstamped.getPage('notes/hidden', { excludePrivate: true }))));
      const facts = await under(guard(() => withEngineScope(unstamped, () => unstamped.listFactsByEntity('default', 'notes/hidden', { excludePrivate: true } as never))));
      const hidden = await under(guard(() => withEngineScope(unstamped, () => unstamped.readPageHiddenFromCaller('default', 'notes/hidden', { policy: 'access' }))));
      const emptyAccess = await under(guard(() => withEngineScope(unstamped, () => unstamped.readCallerPageAccess([], { policy: 'access' }))));
      expect(page).toBe('engine_capability_missing:folder_rules_unseeded');
      expect(facts).toBe('engine_capability_missing:folder_rules_unseeded');
      expect(hidden).toBe('engine_capability_missing:folder_rules_unseeded');
      expect(emptyAccess).toBe('engine_capability_missing:folder_rules_unseeded');
      // The empty-input early returns (keyword count, keyword search, empty access list) refuse on a seeded copy
      // too (the seeded-copy half of the gate runs before them, never the owner-only lineage refusals): a native
      // store still answers 0 and [] byte-identically to SQL, even under a closed owner-only mark (the case above).
      const emptyCount = await under(guard(() => withEngineScope(unstamped, () => unstamped.countKeywordPages('   ', { excludePrivate: true }))));
      const emptySearch = await under(guard(() => withEngineScope(unstamped, () => unstamped.searchKeywordPages('   ', { excludePrivate: true }, { limit: 10 }))));
      const emptyRead = await under(guard(() => withEngineScope(unstamped, () => unstamped.readCallerPageAccess([], { policy: 'read' }))));
      expect(emptyCount).toBe('engine_capability_missing:folder_rules_unseeded');
      expect(emptySearch).toBe('engine_capability_missing:folder_rules_unseeded');
      expect(emptyRead).toBe('engine_capability_missing:folder_rules_unseeded');
    } finally {
      await unstamped.disconnect().catch(() => undefined);
      rmSync(sub2, { recursive: true, force: true });
    }
  }, 180_000);

  describe('a stamped copy of an UNRESTRICTED primary', () => {
    // B1-alone: the storePrivacyPolicy callerReaders gate's restricted term is load-bearing — on a stamped shadow
    // copy of an UNRESTRICTED primary, a restricted:false caller record must SERVE the fact and ontology families
    // (refuseUnmodelledLineage exempts the stamped copy, so the callerReaders term is the only thing that could
    // over-refuse), and the served rows must match the primary's.
    const sub3 = mkdtempSync(join(dir, 'rig3-'));
    let plain: PGLiteEngine;
    beforeAll(async () => {
      plain = new PGLiteEngine();
      await plain.connect({ engine: 'pglite', database_path: join(sub3, 'primary') } as never);
      await plain.initSchema();
      await plain.putPage('notes/open', { type: 'note', title: 'Open', compiled_truth: 'open body', timeline: '', frontmatter: {} } as never);
      await plain.insertFacts([{ fact: 'open page fact', row_num: 1, source: 'test', source_markdown_slug: 'notes/open', entity_slug: 'notes/open', visibility: 'world' } as never], { source_id: 'default' });
    });
    afterAll(async () => {
      await plain?.disconnect().catch(() => undefined);
      rmSync(sub3, { recursive: true, force: true });
    });
    withAddon('a stamped copy of an UNRESTRICTED primary serves restricted:false fact and ontology records, matching the primary', async () => {
      const { comparisonOnlyStore, markComparisonOnlyEngine } = await import('../src/core/rust-engine/store-members/private-provenance.ts');
      const { namedRefusalOf } = await import('../src/core/rust-engine/errors.ts');
      const outcome = (e: unknown): string => `${String((e as { code?: unknown }).code)}:${String(namedRefusalOf(e) ?? (e as Error).message)}`;
      const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
      const { storePath } = await seedInto(plain, addon, sub3, 'pglite');
      const stamped = openRustEngine({ addon, databasePath: storePath });
      try {
        await stamped.connect({ engine: 'pglite', database_path: storePath } as never);
        markComparisonOnlyEngine(stamped);
        expect(comparisonOnlyStore((stamped as unknown as { openStore(member: string): { brain: object } }).openStore('getPage').brain)).toBe(true);
        const open = { identity: [] as string[], privateReadableSources: [] as string[], hidePrivate: true, restricted: false };
        const served = async (engine: unknown, run: () => Promise<unknown>): Promise<string> => {
          try { await withCallerAccess(open, () => withEngineScope(engine as BrainEngine, run)); return 'served'; } catch (e) { return outcome(e); }
        };
        const stampedFacts = await served(stamped, () => stamped.listFactsByEntity('default', 'notes/open', { excludePrivate: true } as never));
        const stampedOntology = await served(stamped, () => stamped.getOntology('notes/open', { excludePrivate: true } as never));
        const primaryFacts = await served(plain, () => plain.listFactsByEntity('default', 'notes/open', { excludePrivate: true } as never));
        const primaryOntology = await served(plain, () => plain.getOntology('notes/open', { excludePrivate: true } as never));
        expect(stampedFacts).toBe('served');
        expect(stampedOntology).toBe('served');
        expect(primaryFacts).toBe('served');
        expect(primaryOntology).toBe('served');
      } finally { await stamped.disconnect().catch(() => undefined); }
    }, 180_000);
  });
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
        // list_pages asks for list columns only (listColumnsOnly), which the store serves; under bob's record it still
        // refuses, by the same folder-rule reason as the page reads.
        { op: 'listPages', outcome: 'capability_missing', private_read: true, reason: 'pages:folder_rules_unseeded' },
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
      const rows = await rig.finish(2);
      expect(rows.map((r) => ({ op: r.op, outcome: r.outcome, reason: r.reason }))).toEqual([
        { op: 'getTimeline', outcome: 'capability_missing', reason: 'timeline:folder_rules_unseeded' },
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
    rust2 = openRustEngine({ addon, databasePath: storePath });
    await rust2.connect({ engine: 'pglite', database_path: storePath } as never);
    markComparisonOnlyEngine(rust2);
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

describe('a page with a withdrawal or a purge: the Rust brain does not overlay them, so a private read refuses', () => {
  // PGLite overlays a page's withdrawals and the source's `*` purges on the text getPage returns (page-state/snapshot.ts);
  // the store reports them in the snapshot but returns the stored text.
  const WITHDRAWN = 'people/dana-example';
  const PURGED = 'people/erin-example';
  const body = (gone: string, kept: string) => `Prose.\n\n${renderFactsTable([
    { rowNum: 1, claim: gone, kind: 'fact', confidence: 1, visibility: 'world', notability: 'high', active: true },
    { rowNum: 2, claim: kept, kind: 'fact', confidence: 1, visibility: 'world', notability: 'high', active: true },
  ] as never)}\n\nMore prose.`;
  let dir3 = '';
  let primary3: PGLiteEngine;
  let rust3: RustEngine;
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
    rust3 = openRustEngine({ addon, databasePath: storePath });
    await rust3.connect({ engine: 'pglite', database_path: storePath } as never);
    markComparisonOnlyEngine(rust3);
  }, 180_000);
  afterAll(async () => {
    if (!HAVE_ADDON) return;
    await rust3?.disconnect().catch(() => undefined);
    await primary3?.disconnect().catch(() => undefined);
    rmSync(dir3, { recursive: true, force: true });
  });

  withAddon('getPage under excludePrivate refuses a page with a withdrawal and a source with a purge; without it, the stored page reads as before', async () => {
    for (const slug of [WITHDRAWN, PURGED]) {
      const error = await rust3.getPage(slug, { excludePrivate: true }).then(() => null, (e: unknown) => e as { code?: string; message?: string });
      expect({ code: error?.code, message: error?.message }).toMatchObject({ code: 'engine_capability_missing', message: expect.stringContaining('withdrawals or purges') });
      expect((await rust3.getPage(slug))?.slug).toBe(slug);
    }
  });

  withAddon('a private sample of such a page is recorded under its own name (withdrawal_overlay)', async () => {
    const rig = await startRig({ primary: primary3, isolatedChild: true });
    try {
      rig.rust.getPage = (...args: unknown[]) => (rust3.getPage as (...a: unknown[]) => unknown)(...args);
      await rig.engine.getPage(PURGED, { excludePrivate: true });
      const [row] = await rig.finish(1);
      expect(row).toMatchObject({ op: 'getPage', outcome: 'capability_missing', private_read: true, reason: expect.stringMatching(/:withdrawal_overlay$/) });
    } finally { rig.cleanup(); }
  });

  // The probe for the read without excludePrivate (served on master too): the overlay changes the primary's text and not
  // the store's, so the two answers differ and the sample is never a match. The gap shows as a difference, never as a
  // false match.
  for (const slug of [WITHDRAWN, PURGED]) {
    withAddon(`a sample without excludePrivate of ${slug} differs, never a match`, async () => {
      expect((await primary3.getPage(slug))!.compiled_truth).not.toBe((await rust3.getPage(slug))!.compiled_truth);
      const rig = await startRig({ primary: primary3, isolatedChild: true });
      try {
        rig.rust.getPage = (...args: unknown[]) => (rust3.getPage as (...a: unknown[]) => unknown)(...args);
        await rig.engine.getPage(slug);
        const [row] = await rig.finish(1);
        expect(row).toMatchObject({ op: 'getPage', mismatch: 'diff' });
        expect(row!.outcome).not.toBe('match');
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
    const r = openRustEngine({ addon, databasePath: storePath });
    await r.connect({ engine: 'pglite', database_path: storePath } as never);
    markComparisonOnlyEngine(r);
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
  const members = STORE_MEMBERS as unknown as Record<string, (brain: never, ...args: unknown[]) => Promise<unknown>>;

  for (const global of ['unguarded', 'row_security']) {
    for (const [op, run] of MARK_READS) {
      withAddon(`${op}: a global ('*', '${global}') mark refuses the callerless sample under its own name (owner_only_closed)`, async () => {
        const b = brains.get(global)!;
        const row = await sample(b, op, run);
        expect(row).toMatchObject({ op, outcome: 'capability_missing', private_read: true, reason: expect.stringMatching(/:owner_only_closed$/) });
      });
    }
  }

  for (const global of ['unguarded', 'row_security']) {
    for (const [member, args] of [
      ['aliasCanonicalRefs', [[{ source_id: 'default', slug: PAGE }], { excludePrivate: true }]],
      ['findTrajectory', [{ entitySlug: PAGE, remote: false, excludePrivate: true }]],
    ] as const) {
      withAddon(`${member}: a global ('*', '${global}') mark refuses before its native read (owner_only_closed)`, async () => {
        const calls: string[] = [];
        const brain = new Proxy({}, { get: (_target, property) => async () => {
          calls.push(String(property));
          if (property === 'ownerOnlyMarkState') return { closed: global === 'unguarded', rowSecurity: global === 'row_security', held: true };
          throw new Error(`unexpected native read ${String(property)}`);
        } });
        const { namedRefusalOf } = await import('../src/core/rust-engine/errors.ts');
        const error = await withEngineScope(brains.get(global)!.primary, () => members[member]!(brain as never, ...args)).then(() => null, (e: unknown) => e);
        expect(error).toMatchObject({ code: 'engine_capability_missing' });
        expect(namedRefusalOf(error)).toBe('owner_only_closed');
        // The seed-id read comes first for a page-policy member (the store decides its own native-or-seeded
        // before the caller policy); a fact-policy member that renders the callerless baseline never reads it.
        // Both then read the mark state the owner-only guard reads, and the refusal still comes first.
        expect(calls).toEqual(member === 'aliasCanonicalRefs' ? ['storedSeedId', 'ownerOnlyMarkState'] : ['ownerOnlyMarkState']);
      });
    }
  }

  withAddon('getTimeline: a timeline-row mark the seed drops leaves the held flag on, so the guard holds, so the sample refuses (owner_only_lineage); a page read still compares', async () => {
    const b = brains.get('row')!;
    const timeline = await sample(b, 'getTimeline', MARK_READS.find(([op]) => op === 'getTimeline')![1]);
    expect(timeline).toMatchObject({ op: 'getTimeline', outcome: 'capability_missing', private_read: true, reason: expect.stringMatching(/:owner_only_lineage$/) });
    const page = await sample(b, 'getPage', MARK_READS.find(([op]) => op === 'getPage')![1]);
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
  // A recording brain stands in for the store: the refusal comes before any store read.
  const recording = () => {
    const calls: string[] = [];
    const brain = new Proxy({}, { get: (_t, prop) => async () => {
      calls.push(String(prop));
      // storedSeedId 'seed-x' is the seeded-copy marker; null is the native marker (an unrestricted brain's own
      // store). The restricted half models a seeded copy, the unrestricted half a native store (must2-1 (c)).
      return prop === 'storedSeedId' ? 'seed-x' : prop === 'ownerOnlyMarkState' ? { closed: false, rowSecurity: false, held: false } : prop === 'readPageSnapshot' ? null : prop === 'countKeywordPages' ? 0 : [];
    } });
    return { brain: brain as never, calls };
  };
  const nativeRecording = () => {
    const calls: string[] = [];
    const brain = new Proxy({}, { get: (_t, prop) => async () => {
      calls.push(String(prop));
      return prop === 'storedSeedId' ? null : prop === 'ownerOnlyMarkState' ? { closed: false, rowSecurity: false, held: false } : prop === 'readPageSnapshot' ? null : prop === 'countKeywordPages' ? 0 : [];
    } });
    return { brain: brain as never, calls };
  };
  const members = STORE_MEMBERS as unknown as Record<string, (b: never, ...a: unknown[]) => Promise<unknown>>;
  const refusalOf = async (fn: () => Promise<unknown>) => {
    const { namedRefusalOf } = await import('../src/core/rust-engine/errors.ts');
    return fn().then(() => 'served', (e: unknown) => `${(e as { code?: string }).code}:${namedRefusalOf(e) ?? 'unnamed'}`);
  };
  const RECORD = { identity: ['member:bob-example'], hidePrivate: true, applyRemoteReadPolicy: true };
  const CALLS: Array<[string, unknown[]]> = [
    ['getPage', [OPEN, { excludePrivate: true }]],
    ['listPages', [{ limit: 10, sort: 'slug', excludePrivate: true }]],
    ['readPageSnapshot', [OPEN, { excludePrivate: true }]],
    ['searchKeywordPages', [Q, { excludePrivate: true }, { limit: 10 }]],
    ['getLinks', [HUB, { excludePrivate: true }]],
    ['getBacklinks', [OPEN, { excludePrivate: true }]],
    ['getTimeline', [OPEN, { excludePrivate: true }]],
    ['countKeywordPages', [Q, { excludePrivate: true }]],
  ];
  for (const [member, args] of CALLS) {
    test(`${member}: a member's record on a restricted brain refuses (folder_rules_unseeded); on an unrestricted brain it reads the store`, async () => {
      const restricted = recording();
      expect(await refusalOf(() => withCallerAccess({ ...RECORD, restricted: true }, () => members[member]!(restricted.brain, ...args))))
        .toBe('engine_capability_missing:folder_rules_unseeded');
      // The one read before the refusal: whether a seed wrote to this store (a native one would serve the record).
      expect(restricted.calls).toEqual(['storedSeedId']);
      const open = nativeRecording();
      expect(await refusalOf(() => withCallerAccess({ ...RECORD, restricted: false }, () => members[member]!(open.brain, ...args)))).toBe('served');
      expect(open.calls.length).toBeGreaterThan(0);
    });
  }
  for (const [member, args] of CALLS.slice(0, 4)) {
    test(`${member}: a caller with a private-readable grant refuses (private_grant), as the shadow reads its private pages as a leak`, async () => {
      const brain = recording();
      expect(await refusalOf(() => withCallerAccess({ ...RECORD, restricted: false, privateReadableSources: ['default'] }, () => members[member]!(brain.brain, ...args))))
        .toBe('engine_capability_missing:private_grant');
      // The one read before the refusal: whether a seed wrote to this store (a native one serves the grant).
      expect(brain.calls).toEqual(['storedSeedId']);
    });
  }
  for (const [member, args] of CALLS.slice(4)) {
    test(`${member}: a caller with a private-readable grant reads the store (no page rows to misjudge)`, async () => {
      const brain = nativeRecording();
      expect(await refusalOf(() => withCallerAccess({ ...RECORD, restricted: false, privateReadableSources: ['default'] }, () => members[member]!(brain.brain, ...args)))).toBe('served');
    });
  }
  // must2-1 item 4: a seeded double with a restricted:false caller record refuses folder_rules_unseeded for every
  // CALLS member on an UNSTAMPED copy — the callerReaders gates skip the unrestricted record, so
  // refuseUnmodelledLineage is what refuses. On a STAMPED copy the same gates are load-bearing (they are the only
  // thing that refuses a restricted record there), and their restricted term is what lets the stamped shadow
  // child replay a restricted:false record: both pinned by the stamped tests above.
  for (const [member, args] of CALLS) {
    test(`${member}: a restricted:false record on a seeded copy still refuses (folder_rules_unseeded), by the seed signal`, async () => {
      const brain = recording();
      expect(await refusalOf(() => withCallerAccess({ ...RECORD, restricted: false }, () => members[member]!(brain.brain, ...args))))
        .toBe('engine_capability_missing:folder_rules_unseeded');
    });
  }
  test('readRetirementHop member_access: a restricted:false record on a seeded copy still refuses (the hop tier follows the same rule)', async () => {
    const brain = recording();
    expect(await refusalOf(() => withCallerAccess({ ...RECORD, restricted: false }, () => members['readRetirementHop']!(brain.brain, 'default', 'notes/open', 'member_access'))))
      .toBe('engine_capability_missing:folder_rules_unseeded');
  });
  test('a missing brain handle fails closed under a restricted record, by name (folder_rules_unseeded)', async () => {
    // The nullish guard the policy tiers carry (!brain): a handle that is not there cannot be proven native, so
    // the guarded reads refuse by name instead of dereferencing it.
    expect(await refusalOf(() => withCallerAccess({ ...RECORD, restricted: true }, () =>
      members['readPageHiddenFromCaller']!(null as never, 'default', 'notes/open', { policy: 'access' }))))
      .toBe('engine_capability_missing:folder_rules_unseeded');
    expect(await refusalOf(() => withCallerAccess({ ...RECORD, restricted: true }, () =>
      members['readCallerPageAccess']!(null as never, [{ source_id: 'default', slug: 'notes/open' }], { policy: 'access' }))))
      .toBe('engine_capability_missing:folder_rules_unseeded');
    const { retirementHopPolicy } = await import('../src/core/rust-engine/store-members/private-provenance.ts');
    expect(await refusalOf(() => withCallerAccess({ ...RECORD, restricted: true }, () =>
      retirementHopPolicy(null as never, 'member_access'))))
      .toBe('engine_capability_missing:folder_rules_unseeded');
    // The world read's own nullish guard (page-visibility.ts): a callerless read on no handle at all fails closed
    // the same way, never by dereferencing it.
    expect(await refusalOf(() => members['readPageWorldVisible']!(null as never, 'default', 'notes/open')))
      .toBe('engine_capability_missing:folder_rules_unseeded');
    // The null-safety the tiers share (MUST 2): a nullish brain never dereferences, and the guards are
    // unconditional in the caller's restricted bit — a restricted:false record on no handle refuses by name too,
    // getPage fails closed before any policy, and an empty pages list never skips the read (M24b).
    const { storeNativeCached } = await import('../src/core/rust-engine/store-members/private-provenance.ts');
    expect(await storeNativeCached(null as never)).toBe(false);
    expect(await refusalOf(() => members['getPage']!(null as never, OPEN, { excludePrivate: true })))
      .toBe('engine_capability_missing:folder_rules_unseeded');
    expect(await refusalOf(() => withCallerAccess({ ...RECORD, restricted: false }, () =>
      retirementHopPolicy(null as never, 'member_access'))))
      .toBe('engine_capability_missing:folder_rules_unseeded');
    expect(await refusalOf(() => members['readCallerPageAccess']!(null as never, [], { policy: 'access' })))
      .toBe('engine_capability_missing:folder_rules_unseeded');
  });

  // A native store under a closed global owner-only mark (the recording
  // double's ownerOnlyMarkState reports it) answers 0 and [] for empty inputs — only the seeded-copy half of the
  // gate runs there, never the owner-only lineage refusals. A real query under the same mark still refuses
  // owner_only_closed: the record carries a remote policy schemaVersion (>= OWNER_ONLY_LINEAGE_SINCE 320, so the
  // baseline renders the fn/mode owner-only form) and the mark state closes lineage.
  test('empty inputs answer 0 and [] under a closed owner-only mark; a real query refuses owner_only_closed', async () => {
    const brain = new Proxy({}, { get: (_t, prop) => async () => {
      return prop === 'storedSeedId' ? null
        : prop === 'ownerOnlyMarkState' ? { closed: true, rowSecurity: true, held: true }
        : prop === 'readPageSnapshot' ? null : prop === 'countKeywordPages' ? 0 : [];
    } });
    const { namedRefusalOf } = await import('../src/core/rust-engine/errors.ts');
    const under = async (fn: () => Promise<unknown>): Promise<string> => {
      try { const value = await fn(); return `served:${JSON.stringify(value)}`; } catch (e) { return `${String((e as { code?: unknown }).code)}:${String(namedRefusalOf(e) ?? (e as Error).message)}`; }
    };
    // The caller record the shadow child replays: a reader with a remote policy whose schema version is past the
    // lineage threshold, so the policy's owner-only form is the lineage one the mark check reads.
    const record = { identity: ['member:bob-example'] as string[], privateReadableSources: [] as string[], hidePrivate: true, restricted: true, remotePolicy: { schemaVersion: 350 } } as never;
    const emptyCount = await under(() => withCallerAccess(record, () => members['countKeywordPages']!(brain as never, '   ', { excludePrivate: true })));
    const emptySearch = await under(() => withCallerAccess(record, () => members['searchKeywordPages']!(brain as never, '   ', { excludePrivate: true }, { limit: 10 })));
    const emptyAccess = await under(() => withCallerAccess(record, () => members['readCallerPageAccess']!(brain as never, [], { policy: 'access' })));
    expect(emptyCount).toBe('served:0');
    expect(emptySearch).toBe('served:[]');
    expect(emptyAccess).toBe('served:[]');
    // A real query under the same closed mark refuses by name: the lineage refusals still run for real input.
    const realCount = await under(() => withCallerAccess(record, () => members['countKeywordPages']!(brain as never, 'plan', { excludePrivate: true })));
    expect(realCount).toBe('engine_capability_missing:owner_only_closed');
  });

  test('the comparison-only stamp never survives spread, clone, a Proxy trap, or a nullish handle', async () => {
    const { bindStoreNativeRoot, comparisonOnlyStore, markComparisonOnlyStore } = await import('../src/core/rust-engine/store-members/private-provenance.ts');
    // A fresh handle — any engine the CLI, an owner-IPC route or a remote route opens — is never stamped, and no
    // handle forged from a stamped one carries the mark either (the WeakSet is module-private, not a property).
    const unstamped = {} as object;
    expect(comparisonOnlyStore(unstamped)).toBe(false);
    const stamped = {} as object;
    markComparisonOnlyStore(stamped);
    expect(comparisonOnlyStore(stamped)).toBe(true);
    // Spread and shallow clone never carry the stamp; a prototype chain does not either.
    expect(comparisonOnlyStore({ ...stamped })).toBe(false);
    expect(comparisonOnlyStore(Object.assign({}, stamped))).toBe(false);
    expect(comparisonOnlyStore(Object.create(stamped))).toBe(false);
    // Proxy traps cannot forge it: a boolean-returning get trap reads false (the WeakSet is keyed on identity),
    // and a proxy wrapping the stamped handle is a different identity.
    expect(comparisonOnlyStore(new Proxy({}, { get: () => true }))).toBe(false);
    expect(comparisonOnlyStore(new Proxy(stamped, {}))).toBe(false);
    // A nullish handle reads false, never a TypeError.
    expect(comparisonOnlyStore(null)).toBe(false);
    expect(comparisonOnlyStore(undefined)).toBe(false);
    // A transaction brain bound to a stamped root sees the stamp (the root binding the native flag rides); one
    // bound to an unstamped root does not, and the binding survives no spread.
    const txOfStamped = {} as object;
    bindStoreNativeRoot(txOfStamped, stamped);
    expect(comparisonOnlyStore(txOfStamped)).toBe(true);
    expect(comparisonOnlyStore({ ...txOfStamped })).toBe(false);
    const txOfUnstamped = {} as object;
    bindStoreNativeRoot(txOfUnstamped, unstamped);
    expect(comparisonOnlyStore(txOfUnstamped)).toBe(false);
    // A frozen or sealed dispatch signal is marked all the same (the WeakSet holds no property on the signal, so
    // Object.freeze cannot refuse it), and a read under it never takes the comparison-only exemption: the mark
    // failing is not a path — a marked signal reads unstamped even on a stamped store.
    const { markOwnerIpcSignal } = await import('../src/core/rust-engine/store-members/private-provenance.ts');
    const { withRequestSignal } = await import('../src/core/request-signal.ts');
    const frozen = Object.freeze(new AbortController().signal) as never as AbortSignal;
    markOwnerIpcSignal(frozen);
    expect(withRequestSignal(frozen, () => comparisonOnlyStore(stamped))).toBe(false);
    const sealed = Object.seal(new AbortController().signal) as never as AbortSignal;
    markOwnerIpcSignal(sealed);
    expect(withRequestSignal(sealed, () => comparisonOnlyStore(stamped))).toBe(false);
    // Outside a request (no signal), the stamped store keeps its exemption: only dispatch signals suppress it.
    expect(comparisonOnlyStore(stamped)).toBe(true);
    // (T1c) A handle whose own seed-id read rejects (the transaction brain the caller hands the policy) reads as
    // a copy: the catch fails closed, never native, and the rejecting read actually ran. The root binding stays so
    // the resolution path is the real one.
    const { storeNativeCached } = await import('../src/core/rust-engine/store-members/private-provenance.ts');
    let rootSeedIdCalls = 0;
    const throwingRoot = { storedSeedId: () => { rootSeedIdCalls += 1; return Promise.resolve(null); } } as never as object;
    let handleSeedIdCalls = 0;
    const txOfThrowing = { storedSeedId: () => { handleSeedIdCalls += 1; return Promise.reject(new Error('store closed')); } } as never as object;
    bindStoreNativeRoot(txOfThrowing, throwingRoot);
    expect(await storeNativeCached(txOfThrowing as never)).toBe(false);
    expect(handleSeedIdCalls).toBe(1);
    expect(rootSeedIdCalls).toBe(0);
  });

describe('the owner socket a stamped shadow child serves', () => {
  let d = '';
  let primary: PGLiteEngine;
  beforeAll(async () => {
    d = mkdtempSync(join(tmpdir(), 'gbrain-stamp-owneripc-'));
    primary = new PGLiteEngine();
    await primary.connect({ engine: 'pglite', database_path: join(d, 'primary') } as never);
    await primary.initSchema();
    await primary.insertAccessMember({ id: 'alice-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null } as never);
    await primary.putPage('notes/hidden', { type: 'note', title: 'Hidden', compiled_truth: 'TOP SECRET FOLDER BODY', timeline: '', frontmatter: {} } as never);
    await primary.insertFacts([{ fact: 'TOP SECRET FOLDER FACT', row_num: 1, source: 'test', source_markdown_slug: 'notes/hidden', entity_slug: 'notes/hidden', visibility: 'world' } as never], { source_id: 'default' });
    await primary.ensureAccessPolicyState('default');
    await primary.applyAccessRuleChanges('default', { remove: [], insert: [{ rule_id: 'r-hide', prefix: 'notes/hidden', readable_by: ['member:alice-example'], covers_derived: true }], pending: ['notes/hidden'], revision: 1, actor: 'owner' } as never);
    await primary.finishAccessRestamp('default');
  });
  afterAll(async () => {
    await primary?.disconnect().catch(() => undefined);
    rmSync(d, { recursive: true, force: true });
  });
    withAddon('a socket client of a stamped shadow child still refuses by name, and a reopened store reads unstamped', async () => {
      // The owner-IPC case on the exact engine a live shadow child stamps: the store's owner engine (connected and
      // stamped the way child.ts stamps it) serves the owner socket — the same server the serve entry point runs, and
      // the only one a test process can start, since a socket binds only in serve mode — and an external engine
      // connecting to the same store path joins as a socket client. The dispatch's marked request signal suppresses
      // the stamp for it, so its callerless excludePrivate read refuses folder_rules_unseeded; a store reopened on
      // the same path after the socket closes is a fresh handle, unstamped the same way.
      const { comparisonOnlyStore, markComparisonOnlyEngine } = await import('../src/core/rust-engine/store-members/private-provenance.ts');
      const { namedRefusalOf } = await import('../src/core/rust-engine/errors.ts');
      const outcome = (e: unknown): string => `${String((e as { code?: unknown }).code)}:${String(namedRefusalOf(e) ?? (e as Error).message)}`;
      const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
      const { storePath } = await seedInto(primary, addon, mkdtempSync(join(d, 'seed-')), 'pglite');
      const owner = openRustEngine({ addon, databasePath: storePath });
      // A socket binds only when the engine's own election runs in serve mode (processIsServe reads argv), so the
      // owner connects under a temporary serve flag and restores it: the live child's engine then serves the socket
      // exactly as it does when the real serve entry point fronts it.
      const prevArgvLen = process.argv.length;
      process.argv.push('serve');
      try {
        await owner.connect({ engine: 'pglite', database_path: storePath } as never);
      } finally {
        process.argv.length = prevArgvLen;
      }
      markComparisonOnlyEngine(owner);
      expect(comparisonOnlyStore((owner as unknown as { openStore(member: string): { brain: object } }).openStore('getPage').brain)).toBe(true);
      let external: RustEngine | null = null;
      try {
        external = openRustEngine({ addon, databasePath: storePath });
        await external.connect({ database_path: storePath } as never);
        const role = (external as unknown as { ownerRole?: string }).ownerRole;
        let served: string = 'served';
        try { await external.getPage('notes/hidden', { excludePrivate: true }); } catch (e) { served = outcome(e); }
        // The client's forwarded refusal carries the gate's message (the socket transport normalizes the code to
        // the member's capability refusal, so the gate is proven by its text): no stamped leak reaches a client.
        expect(role).toBe('client');
        expect(served).toContain('engine_capability_missing');
        expect(served).toContain('the store holds no folder rules');
      } finally {
        await external?.disconnect().catch(() => undefined);
        await owner.disconnect().catch(() => undefined);
      }
      // A store reopened on the same path is a fresh handle: unstamped, so the same refusal stands without a server.
      const reopened = openRustEngine({ addon, databasePath: storePath });
      await reopened.connect({ database_path: storePath } as never);
      try {
        expect(comparisonOnlyStore((reopened as unknown as { openStore(member: string): { brain: object } }).openStore('getPage').brain)).toBe(false);
        let served2: string = 'served';
        try { await reopened.getPage('notes/hidden', { excludePrivate: true }); } catch (e) { served2 = outcome(e); }
        expect(served2).toBe('engine_capability_missing:folder_rules_unseeded');
      } finally { await reopened.disconnect().catch(() => undefined); }
    }, 120_000);
});
  test('the native flag caches through a Proxy get trap, and a seed transition sticks (own-property slots)', async () => {
    const { storeNativeCached, markStoreSeeded } = await import('../src/core/rust-engine/store-members/private-provenance.ts');
    // The Proxy test double this file uses everywhere: its get trap invents a function for every property read.
    const calls: string[] = [];
    const brain = new Proxy({}, { get: (_t, prop) => async () => {
      calls.push(String(prop));
      return prop === 'storedSeedId' ? null : [];
    } });
    // A native store (storedSeedId null), read twice: the answer caches on the handle, ONE seed-id read.
    expect(await storeNativeCached(brain as never)).toBe(true);
    expect(await storeNativeCached(brain as never)).toBe(true);
    expect(calls).toEqual(['storedSeedId']);
    // A seed transition through the same handle: the flag flips to seeded and STICKS.
    markStoreSeeded(brain);
    expect(await storeNativeCached(brain as never)).toBe(false);
    expect(calls).toEqual(['storedSeedId']);
    // The generation the transition bumps is a number on the slot (ownSlot, never a get-trap read): 1, then 2.
    const generationOf = (handle: object): unknown =>
      Reflect.getOwnPropertyDescriptor(handle, Symbol.for('gbrain.rust-engine.seedGeneration'))?.value;
    expect(generationOf(brain)).toBe(1);
    markStoreSeeded(brain);
    expect(generationOf(brain)).toBe(2);
    // The in-flight race on the same double: a seed claim lands while a seed-id read is held, and the stale
    // native answer is discarded (the generation moved), never cached over the seeded flag.
    let releaseSeedId!: (value: unknown) => void;
    const held = new Promise<unknown>((resolve) => { releaseSeedId = resolve; });
    const raceCalls: string[] = [];
    const racing = new Proxy({}, { get: (_t, prop) => async () => {
      raceCalls.push(String(prop));
      return prop === 'storedSeedId' ? held : [];
    } });
    markStoreSeeded(racing);
    Reflect.deleteProperty(racing, Symbol.for('gbrain.rust-engine.nativeStore'));
    const inFlight = storeNativeCached(racing as never);
    await new Promise((resolve) => setTimeout(resolve, 0)); // let the read enter held storedSeedId
    markStoreSeeded(racing);
    releaseSeedId(null); // the stale answer: native
    expect(await inFlight).toBe(false);
    expect(raceCalls).toEqual(['storedSeedId']);
    expect(await storeNativeCached(racing as never)).toBe(false);
    expect(generationOf(racing)).toBe(2);
  });

  test('a stale non-promise value in the flag slot is never trusted: the cache is a promise or nothing', async () => {
    const { storeNativeCached } = await import('../src/core/rust-engine/store-members/private-provenance.ts');
    const calls: string[] = [];
    // A stale truthy boolean in the flag slot (never a value the store writes there): the read must not trust it.
    const stale = { [Symbol.for('gbrain.rust-engine.nativeStore')]: true } as object;
    const brain = new Proxy(stale, { get: (_t, prop) => async () => {
      calls.push(String(prop));
      return prop === 'storedSeedId' ? 'seed-stale' : [];
    } });
    expect(await storeNativeCached(brain as never)).toBe(false);
    expect(calls).toEqual(['storedSeedId']);
  });
});


describe('a seeded copy reads no folder rules: the folder members and reader-only callers refuse by name (no addon)', () => {
  const members = STORE_MEMBERS as unknown as Record<string, (b: never, ...a: unknown[]) => Promise<unknown>>;
  const refusalOf = async (fn: () => Promise<unknown>) => {
    const { namedRefusalOf } = await import('../src/core/rust-engine/errors.ts');
    return fn().then(() => 'served', (e: unknown) => `${(e as { code?: string }).code}:${namedRefusalOf(e) ?? 'unnamed'}`);
  };
  // The recording fake answers every store method with an empty value, `storedSeedId` with undefined: the shape a
  // seeded copy has (not null), so the store reads answer as a copy, never as a native store.
  const recording = () => {
    const calls: unknown[] = [];
    const brain = new Proxy({}, { get: (_t, prop) => async (...args: unknown[]) => {
      calls.push([String(prop), ...args]);
      return prop === 'readPageSnapshot' ? null : prop === 'countKeywordPages' ? 0 : [];
    } });
    return { brain: brain as never, calls };
  };
  const RECORD = { identity: ['member:bob-example'], hidePrivate: true, applyRemoteReadPolicy: true };

  test('isFolderRestricted refuses folder_rules_unseeded instead of answering unrestricted', async () => {
    const brain = recording();
    expect(await refusalOf(() => (members.isFolderRestricted!(brain.brain, 'default', 'notes/x')))).toBe('engine_capability_missing:folder_rules_unseeded');
  });

  test('readFolderAccess refuses folder_rules_unseeded the same way, before any rule row', async () => {
    const brain = recording();
    expect(await refusalOf(() => (members.readFolderAccess!(brain.brain, ['member:bob-example'])))).toBe('engine_capability_missing:folder_rules_unseeded');
  });

  test('a reader-only caller on a restricted brain refuses folder_rules_unseeded, as the record tier does', async () => {
    const brain = recording();
    const { withCallerAccess } = await import('../src/core/search/private-visibility.ts');
    expect(await refusalOf(() => withCallerAccess(
      { ...RECORD, restricted: true },
      () => members.findPagesByTitles!(brain.brain, ['Note'], ['default'], ['note'], { excludePrivate: true }),
    ))).toBe('engine_capability_missing:folder_rules_unseeded');
  });

  test('tightenToStoredPage fails closed to private when the folder check refuses', async () => {
    const brain = recording();
    const { tightenToStoredPage } = await import('../src/core/facts/visibility.ts');
    const engineLike = { isFolderRestricted: (sourceId: string, slug: string) => members.isFolderRestricted!(brain.brain, sourceId, slug) } as never;
    const visibility = await tightenToStoredPage(engineLike, 'default', 'world', { slug: 'notes/x', type: 'note' });
    expect(visibility).toBe('private');
  });

  test('each folder member reads the seed id once before it refuses, and no rule row', async () => {
    const a = recording();
    await refusalOf(() => members.isFolderRestricted!(a.brain, 'default', 'notes/x')).catch(() => undefined);
    expect(a.calls).toEqual([['storedSeedId']]);
    const b = recording();
    await refusalOf(() => members.readFolderAccess!(b.brain, ['member:bob-example'])).catch(() => undefined);
    expect(b.calls).toEqual([['storedSeedId']]);
  });

  // Carbon NIT 1: a null handle under the lineage policy refuses by name before any mark read - a TypeError from
  // brain.ownerOnlyMarkState() would close the read by crash, never by a refusal a caller can act on. Red before
  // the null guard in refuseUnmodelledLineage (private-provenance.ts), green after it.
  test('refuseUnmodelledLineage on a null brain under the lineage policy refuses by name, never a TypeError', async () => {
    const { refuseUnmodelledLineage } = await import('../src/core/rust-engine/store-members/private-provenance.ts');
    const { namedRefusalOf } = await import('../src/core/rust-engine/errors.ts');
    const outcome = (e: unknown): string => `${String((e as { code?: unknown }).code)}:${String(namedRefusalOf(e) ?? 'unnamed')}`;
    let served = false;
    try {
      await refuseUnmodelledLineage(null as never, 'getTimeline', { honorAliases: false, entityPrivacy: false, ownerOnly: 'lineage' } as never, { slug: 'notes/x', rowLineage: true });
      served = true;
    } catch (e) {
      expect(outcome(e)).toBe('engine_capability_missing:folder_rules_unseeded');
    }
    expect(served).toBe(false);
  });
});

// The Rust link scope refuses a temporal field it does not know; its list must be exactly the fields of EdgeTemporalOpts.
test('the Rust link scope lists exactly the fields of EdgeTemporalOpts (link-validity.ts)', () => {
  const read = (path: string) => readFileSync(join(import.meta.dir, '..', path), 'utf8');
  const fields = [...read('src/core/link-validity.ts').match(/export interface EdgeTemporalOpts \{([\s\S]*?)\n\}/)![1].matchAll(/^ {2}(\w+)\?:/gm)].map(m => m[1]).sort();
  // The list lives in common.ts, shared by the link and graph store members.
  const listed = [...read('src/core/rust-engine/store-members/common.ts').match(/const TEMPORAL_FIELDS: readonly string\[\] = \[([^\]]*)\]/)![1].matchAll(/'(\w+)'/g)].map(m => m[1]).sort();
  expect(fields.length).toBeGreaterThan(0);
  expect(listed).toEqual(fields);
});
