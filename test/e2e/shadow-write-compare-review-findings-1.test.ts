/**
 * Postgres twin of test/shadow-write-compare.test.ts: the capture reader's after-commit comparison (lane-owner ruling EMBER-pgcapture-plan:2143-PST; no preimage read, no held statement), the scratch replay with the real addon, the counts that
 * must never be comparable and the promise that the pilot never changes a primary write (scenarios in
 * test/helpers/shadow-write-compare-scenarios.ts), from a real Postgres primary. Needs DATABASE_URL and the addon
 * `bun run rust:build` writes for the replay scenarios; skips without a database (a missing addon skips only the replay,
 * and GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes it an error).
 * GBRAIN_TEST_REQUIRE_RUST_ADDON=1, set by the Rust engine workflow's shadow-follow-pg lane that runs this file, makes a
 * missing addon or database an error too.
 *
 * The last block runs the real `gbrain serve` over MCP stdio with write sampling on, sends a burst of page writes, then
 * closes the session the way an MCP client does (stdin ends, SIGTERM 2 s later).
 * 1. Protects: every write sample the serving process owed the shadow child reaches the child before the serving process
 *    exits, so the write tally books none as `uncomparable/pipe_unflushed` or `capability_missing/pipe_unflushed_nonqualifying`.
 * 2. Regression it catches: a child that saves its tally once per sample falls behind a burst, the samples pile up in the
 *    serving process's pipe buffer, and the process exits before the pipe drains; or an exit drain that gives up early.
 * 3. Existing coverage drives the supervisor and the child with fakes or in process; none runs a serve session whose exit
 *    races a backlog in a real pipe.
 * 4. No production seam: it uses only the CLI, the MCP SDK client and the status JSON.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { loadRustAddon, type RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { hasDatabase } from './helpers.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { decodeValue } from '../../src/shadow/codec.ts';
import { writeGeneration } from '../../src/shadow/attach.ts';
import { ShadowFollower } from '../../src/shadow/follower.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { createWriteSampler } from '../../src/shadow/write-capture.ts';
import { installCaptureHooks } from '../../src/shadow/capture-hooks.ts';
import { closeCaptureReader, closeCaptureReaders } from '../../src/shadow/pg-capture.ts';
import { createWriteComparer } from '../../src/shadow/write-compare-child.ts';
import { MAX_PRE_LINKS, STATE_COLUMNS, WRITE_SAMPLE_FORMAT, type WriteEvent } from '../../src/shadow/write-compare.ts';
import { fillSeedFixture } from '../helpers/shadow-seed-fixture.ts';
import { page, settle, tallyOn, until } from '../helpers/shadow-write-compare-scenarios.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { defineFenceNegatives, defineWriteCompareScenarios } from '../helpers/shadow-write-compare-scenarios.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { manifestIsRunningBuild } from '../helpers/shadow-epoch-running.ts';
import { keylessBrainEnv } from '../helpers/provider-env.ts';
import postgres from '#postgres';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// The child opens its epoch with the real build inputs, read with the addon override inside `withEnv`; the status read after it runs outside
// that env. This file is not about the running-build comparison (test/shadow-epoch-running-build.test.ts pins it), so the manifest counts as current.
manifestIsRunningBuild();

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
let engine: PostgresEngine;
let close: () => Promise<void>;
let addon: RustAddon | undefined;
const dirs: string[] = [];

// The Rust engine workflow's shadow-follow-pg lane runs this file with GBRAIN_TEST_REQUIRE_RUST_ADDON=1: a missing addon or database fails the file at load instead of skipping it.
if (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' && !HAVE_ADDON) {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${BUILT} does not exist; run bun run rust:build`);
}
if (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' && !hasDatabase()) {
  throw new Error('GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but no test database is set; set DATABASE_URL (and GBRAIN_TEST_ALLOW_DATABASE_URL=1)');
}
const ROOT = join(import.meta.dir, '..', '..');
/*
 * Review findings on the write comparison (fix round of the lane owner's ruling): one test per fixed finding, each run through the real serving-side capture
 * (wrapShadowEngine + createWriteSampler at rate 1, the real follower's write counter, the real Postgres data fence) on a real Postgres clone, and where the
 * verdict matters through the real compare child with the real addon.
 * 1. Protects: sampling never changes what the primary writes; a sample is never comparable when it proves nothing (no row on either side), hides a real
 *    difference (an affected-row count, the chunk seal, the temporal state the SQL engines keep beside a link) or was made in another sample format; another
 *    writer is caught (a competing transaction on a named page is capture_ambiguous, and a putPage another transaction changed is moved) and the write's own change
 *    is not (a deleted origin page); a void root write (deletePage, addLink, refreshPageBody, setPageEmbeddingSignature) is capture_unowned, never compared; the
 *    comparison never waits on a lock past the capture deadline. Tests of the preimage read, the held statements and the read-back hooks run on PGLite only.
 * 2. Regression it catches: each finding of the review, as the baseline commit showed it (each test fails there; the PR lists the runs).
 * 3. Existing coverage: the shared scenarios drive the same capture, but none mutates arguments after the call, links a hub, holds a lock during the
 *    capture comparison, replays a write that returns a count, or replays an old-format sample.
 * 4. No production seam: spies wrap real engine methods only to time another writer (or a lock) against the real write.
 */
async function untilAsync(check: () => Promise<boolean>, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 25)); }
}
/**
 * A Postgres write is compared by the capture reader after its transaction commits (lane-owner ruling EMBER-pgcapture-plan:2143-PST): the sampler sends no
 * preimage read and holds no statement. Where master waited here for that read to queue on another session's lock (and so held the statements after it),
 * the tests check that nothing queues on the lock: no sampler read, and no statement held. The reader's own statements are tagged `/* shadow capture`.
 */
async function noSamplerRead(waiting: () => Promise<boolean>): Promise<void> {
  await new Promise((r) => setTimeout(r, 50));
  expect(await waiting()).toBe(false);
}
const ALICE = 'people/alice-example';
const ACME = 'companies/acme-example';

(hasDatabase() && HAVE_ADDON ? describe : describe.skip)('write comparison review findings on Postgres', () => {
  let tpl: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
  let pg: PostgresEngine;
  let drop: () => Promise<void>;
  let rust: RustAddon;
  const scratch: string[] = [];
  const tempDir = (): string => { const d = mkdtempSync(join(tmpdir(), 'gbrain-write-findings-')); scratch.push(d); return d; };
  const primary = (): BrainEngine => pg as unknown as BrainEngine;

  /** The production wiring: the follower's write counter as `generation`, the sampler at rate 1; `inbox` is what the serving process sends the child. */
  async function prod(target: BrainEngine = primary()) {
    const follower = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: () => true, rpc: async () => { throw new Error('no child'); } });
    const inbox: WriteEvent[] = [];
    const sampler = createWriteSampler({ rate: 1, generation: writeGeneration(follower), send: (line) => { inbox.push(JSON.parse(line)); return true; }, active: () => true });
    const sink = { counters: newMirrorCounters(), offer: () => {}, active: () => true };
    await sampler.prepare(target); // as attach.ts does: the capture reader's first tick after this call
    return { inbox, sampler, wrapped: wrapShadowEngine(target, sink, { sampleRate: 0, follow: { sink: follower }, writes: sampler }) as BrainEngine };
  }
  const ofOp = (inbox: WriteEvent[], op: string) => inbox.filter((e) => e.op === op);
  /** The real compare child with the real addon and a fresh tally. */
  async function compare(events: WriteEvent[]) {
    const dir = tempDir(); const on = tallyOn(dir);
    await settle(createWriteComparer({ dir, tally: on.tally, alive: () => true, load: { ok: true, addon: rust } as never, scratchRoot: tempDir() }), events);
    return on.counts();
  }
  const cloneUrl = async (): Promise<string> => {
    const [{ d }] = await primary().executeRaw<{ d: string }>('SELECT current_database() AS d');
    if (!d.startsWith('gbrain_test_')) throw new Error('refusing to touch a database that is not a test clone');
    const url = new URL(process.env.DATABASE_URL!); url.pathname = `/${d}`; return url.toString();
  };
  const weights = async () => Object.fromEntries((await primary().executeRaw<{ slug: string; w: string | null }>(
    'SELECT slug, emotional_weight::text AS w FROM pages WHERE slug = ANY($1::text[]) ORDER BY slug', [[ALICE, ACME]])).map((r) => [r.slug, r.w]));

  beforeAll(async () => {
    tpl = await persistencePostgresTemplate(process.env.DATABASE_URL!);
    rust = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  }, 120_000);
  afterAll(async () => { await tpl.dispose(); });
  beforeEach(async () => {
    ({ engine: pg, close: drop } = await tpl.clone());
    await installCaptureHooks(primary(), tempDir()); // as `gbrain engine shadow start` installs it
    await fillSeedFixture(primary(), 'member_of'); // a link type with no temporal state: link writes on it are compared
    await primary().setConfig('search.contextual_retrieval', 'none');
  }, 60_000);
  afterEach(async () => { await closeCaptureReaders(); await drop(); for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true }); });
  test('#1 a caller that changes its argument objects after the call starts changes neither what a sampled write writes nor what its sample says, outside and inside a transaction', async () => {
    const run = async (rate: 0 | 1, inTx: boolean) => {
      await primary().executeRaw('UPDATE pages SET emotional_weight = 0 WHERE slug = ANY($1::text[])', [[ALICE, ACME]]);
      const { wrapped, inbox } = rate ? await prod() : { wrapped: primary(), inbox: [] as WriteEvent[] };
      const row = { slug: ALICE, source_id: 'default', weight: 0.75 };
      const write = (e: BrainEngine) => { const call = e.setEmotionalWeightBatch([row]); row.slug = ACME; return call; }; // the caller reuses its row at once
      if (inTx) await wrapped.transaction(write); else await write(wrapped);
      if (rate) await until(() => ofOp(inbox, 'setEmotionalWeightBatch').length >= 1);
      // The capture compares the write in or out of a transaction (a count-returning write beside no other write): its sample names the row as called.
      const event = ofOp(inbox, 'setEmotionalWeightBatch')[0];
      return { weights: await weights(), sampled: rate ? (decodeValue(event!.args) as Array<Array<{ slug: string }>>)[0]![0]!.slug : ALICE, booked: rate ? event!.reason : undefined };
    };
    for (const inTx of [false, true]) {
      const off = await run(0, inTx); const on = await run(1, inTx);
      expect(off.weights[ALICE]).not.toBe(off.weights[ACME]); // the baseline wrote Alice only
      expect({ inTx, ...on }).toEqual({ inTx, ...off, booked: undefined });
    }
  }, 120_000);

  test('#2 refreshPageBody that lowers the chunk seal on the primary while Rust keeps it is never comparable (a void root write: capture_unowned on Postgres)', async () => {
    await primary().executeRaw('UPDATE pages SET chunker_version = 4 WHERE slug = $1', [ALICE]);
    const { inbox, wrapped } = await prod();
    await wrapped.refreshPageBody(ALICE, 'default', 'Alice now runs the gadget team.', '', 'hash-after-refresh');
    await until(() => inbox.length >= 1);
    const [after] = await primary().executeRaw<{ v: number }>('SELECT chunker_version AS v FROM pages WHERE slug = $1', [ALICE]);
    expect(Number(after!.v)).toBe(3); // the primary lowered the seal
    // refreshPageBody is a void root write: the capture books it capture_unowned (lane-owner ruling EMBER-pgcapture-plan:2143-PST), so the seal difference is no longer
    // seen as an unexplained difference; the sample is never comparable all the same.
    expect(inbox.map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'capture_unowned']]);
    const tally = await compare(inbox);
    expect({ comparable: tally.comparable, unexplained_difference: tally.unexplained_difference, unowned: tally.uncomparable_by_reason.capture_unowned }).toEqual({ comparable: 0, unexplained_difference: 0, unowned: 1 });
  }, 120_000);

  test('#4 a link add none of whose links has both ends in the copy writes nothing on either side and is never comparable', async () => {
    const { inbox, wrapped } = await prod();
    expect(await wrapped.addLinksBatch([{ from_slug: 'people/ghost-a-example', to_slug: 'people/ghost-b-example', link_type: 'knows', context: 'never met' }] as never)).toBe(0);
    await until(() => inbox.length >= 1); // the batch's sample is read back before the next write, so that write cannot land inside its read-back
    await expect(wrapped.addLink(ALICE, 'people/ghost-example', 'ghost', 'knows')).rejects.toThrow();
    await until(() => inbox.length >= 2);
    const tally = await compare(inbox);
    expect(tally.comparable).toBe(0);
    // The batch that writes no row is zero_effect, the failed addLink primary_write_failed (target_absent is unreachable with the capture).
    expect(tally.uncomparable_by_reason).toMatchObject({ zero_effect: 1, primary_write_failed: 1 });
    // A batch with one real link among ghosts is still compared.
    const real = await prod();
    expect(await real.wrapped.addLinksBatch([{ from_slug: ALICE, to_slug: ACME, link_type: 'knows', context: 'real' }, { from_slug: ALICE, to_slug: 'people/ghost-example', link_type: 'knows', context: 'ghost' }] as never)).toBe(1);
    await until(() => real.inbox.length >= 1);
    expect((await compare(real.inbox)).comparable).toBe(1);
  }, 120_000);

  test('#4b a same-process write right after a sampled batch never makes that sample compare wrong: the capture judges each write from its own transaction', async () => {
    // The old interleaving of #4 (ruling EMBER-lane12-10690wc4:0128-PST), a batch that writes no row and then a call that fails, now on the Postgres
    // write capture. The capture reads a sample's before and after pictures in one snapshot by the write's own transaction (pg-capture.ts), so the second
    // call cannot land inside them: the batch is zero_effect and the failed call primary_write_failed. The verdict that matters is unchanged: nothing compared, nothing compared wrong.
    // `moved` is owned by test/e2e/shadow-pg-capture.test.ts: 'outside a transaction: ... the earlier sample is moved' and 'history: a transaction open from before the call that commits after it moves the sample ...'.
    const { inbox, wrapped } = await prod();
    expect(await wrapped.addLinksBatch([{ from_slug: 'people/ghost-a-example', to_slug: 'people/ghost-b-example', link_type: 'knows', context: 'never met' }] as never)).toBe(0);
    await expect(wrapped.addLink(ALICE, 'people/ghost-example', 'ghost', 'knows')).rejects.toThrow();
    await until(() => inbox.length >= 2);
    const tally = await compare(inbox);
    expect({ comparable: tally.comparable, unexplained_difference: tally.unexplained_difference }).toEqual({ comparable: 0, unexplained_difference: 0 });
    expect(tally.uncomparable_by_reason).toMatchObject({ zero_effect: 1, primary_write_failed: 1 });
  }, 120_000);

  test('#5 a link removal that names an end in another case or a null link source removes nothing and is never comparable', async () => {
    for (const remove of [(e: BrainEngine) => e.removeLink('People/Alice-Example', ACME, 'member_of'), (e: BrainEngine) => e.removeLink(ALICE, ACME, 'member_of', null as never)]) {
      const { inbox, wrapped } = await prod();
      expect(await remove(wrapped)).toBe(0);
      await until(() => inbox.length >= 1);
      const tally = await compare(inbox);
      expect({ comparable: tally.comparable, zero: tally.uncomparable_by_reason.zero_effect }).toEqual({ comparable: 0, zero: 1 }); // a write that removed no row is zero_effect on Postgres
    }
  }, 120_000);

  test('#6 a write whose affected-row count differs from the replay\'s is an unexplained difference, never comparable', async () => {
    // Under the capture the race that made the counts differ (another writer removing the link between the preimage read and the write) is judged before the replay:
    // moved or capture_ambiguous. The comparer's own check stays: a sample whose primary count is not the replay's is a difference, so one is made by recording a count of 0
    // for a removal that really removed the link (lane-owner ruling EMBER-pgcapture-plan:2143-PST).
    const { inbox, wrapped } = await prod();
    expect(await wrapped.removeLink(ALICE, ACME, 'member_of')).toBe(1);
    await until(() => inbox.length >= 1);
    expect(inbox[0]!.outcome).toBeUndefined();
    expect(inbox[0]!.affected).toBe(1);
    const forged: WriteEvent = { ...inbox[0]!, affected: 0 };
    const tally = await compare([forged]);
    expect({ comparable: tally.comparable, unexplained_difference: tally.unexplained_difference }).toEqual({ comparable: 0, unexplained_difference: 1 });
    expect((await compare([inbox[0]!])).comparable).toBe(1); // the real sample still compares clean
  }, 120_000);

  test('#7 a sample in another format is uncomparable (sample_format), never a difference; the same write in this format compares clean', async () => {
    const { inbox, wrapped } = await prod();
    await wrapped.putPage('people/dora-example', page('Dora Example'));
    await until(() => ofOp(inbox, 'putPage').some((e) => e.outcome === undefined));
    const fresh = ofOp(inbox, 'putPage').find((e) => e.outcome === undefined)!;
    expect(fresh.v).toBe(WRITE_SAMPLE_FORMAT);
    const old: WriteEvent = JSON.parse(JSON.stringify(fresh)); delete old.v; // an older build: no format, and a read-back without the three state keys
    for (const p of (old.post as { pages: Array<Record<string, unknown> | null> }).pages) if (p) for (const c of STATE_COLUMNS) delete p[c];
    expect((await compare([fresh])).comparable).toBe(1);
    const oldTally = await compare([old]);
    expect({ unexplained_difference: oldTally.unexplained_difference, sample_format: oldTally.uncomparable_by_reason.sample_format }).toEqual({ unexplained_difference: 0, sample_format: 1 });
  }, 120_000);

  test('#8 an uncontended deletePage of a page that authored a link between two other pages is not moved (capture_unowned on Postgres: a void root write)', async () => {
    for (const slug of ['people/bob-example', 'people/carol-example', 'notes/origin-example']) await primary().putPage(slug, page(slug));
    await primary().addLink('notes/origin-example', 'people/bob-example', 'mentions bob', 'mentions');
    await primary().addLink('notes/origin-example', 'people/carol-example', 'mentions carol', 'mentions');
    await primary().addLink('people/bob-example', 'people/carol-example', 'knows', 'knows', 'manual', 'notes/origin-example');
    const { inbox, wrapped } = await prod();
    await wrapped.deletePage('notes/origin-example');
    await until(() => ofOp(inbox, 'deletePage').length >= 1);
    const [after] = await primary().executeRaw<{ origin: string | null }>(`SELECT l.origin_page_id::text AS origin FROM links l JOIN pages f ON f.id = l.from_page_id WHERE f.slug = 'people/bob-example'`);
    expect(after!.origin).toBeNull(); // the delete cleared the origin of the link it authored
    const sample = ofOp(inbox, 'deletePage')[0]!;
    expect([sample.outcome, sample.reason, Boolean(sample.moved)]).toEqual(['uncomparable', 'capture_unowned', false]); // a void root write: never compared on Postgres, never moved
  }, 120_000);

  test('#9 another session soft-deleting the written page after a setEmotionalWeightBatch is capture_ambiguous, never a difference', async () => {
    const url = await cloneUrl();
    const realWrite = primary().setEmotionalWeightBatch as (this: unknown, ...a: unknown[]) => Promise<unknown>;
    // The write runs on the caller's own `this` (the sampler's facade, which holds its statements).
    const hook = spyOn(primary(), 'setEmotionalWeightBatch').mockImplementation((async function (this: unknown, ...a: unknown[]) {
      const out = await realWrite.apply(this, a);
      const other = postgres(url, { max: 1, prepare: false });
      try { await other.unsafe(`UPDATE pages SET deleted_at = now() WHERE slug = '${ALICE}' AND source_id = 'default'`); } finally { await other.end(); }
      return out;
    }) as never);
    const { inbox, wrapped } = await prod();
    try {
      await wrapped.setEmotionalWeightBatch([{ slug: ALICE, source_id: 'default', weight: 0.5 }]);
      await until(() => ofOp(inbox, 'setEmotionalWeightBatch').length >= 1);
    } finally { hook.mockRestore(); }
    const sample = ofOp(inbox, 'setEmotionalWeightBatch')[0]!;
    // The other session's soft delete is a competing transaction on the page the count-returning write names: capture_ambiguous (it was `moved` before the capture).
    expect([sample.outcome, sample.reason]).toEqual(['uncomparable', 'capture_ambiguous']);
    expect((await compare([sample])).unexplained_difference).toBe(0);
  }, 120_000);

  test('#10 the comparison of a sampled removeLink to a hub reads only the links among the copied pages, never the hub\'s whole link list', async () => {
    const HUB_LINKS = 5_000;
    await primary().putPage('topics/hub', page('Hub'));
    await primary().executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline)
      SELECT 'leaf/l' || g, 'default', 'concept', 'Leaf ' || g, 'Leaf.', '' FROM generate_series(1, $1::int) g`, [HUB_LINKS]);
    await primary().executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source)
      SELECT h.id, p.id, 'mentions', '', 'markdown' FROM pages h, pages p WHERE h.slug = 'topics/hub' AND p.slug LIKE 'leaf/%'`);
    await primary().addLink(ALICE, 'topics/hub', 'see hub', 'mentions');
    await primary().addLink('topics/hub', ALICE, 'back to alice', 'mentions');
    const realLinks = primary().getLinks.bind(primary());
    let rows = 0;
    const spy = spyOn(primary(), 'getLinks').mockImplementation((async (slug: string, opts?: unknown) => { const out = await realLinks(slug, opts as never); rows += out.length; return out; }) as never);
    const { wrapped, inbox } = await prod();
    try {
      expect(await wrapped.removeLink(ALICE, 'topics/hub', 'mentions')).toBe(1);
      await until(() => ofOp(inbox, 'removeLink').length >= 1);
    } finally { spy.mockRestore(); }
    const sample = ofOp(inbox, 'removeLink')[0]!;
    expect(sample.outcome).toBeUndefined();
    expect(rows).toBeLessThanOrEqual(MAX_PRE_LINKS);
    // The read-back still holds every link between the copied pages (a removeLink copies its two ends): the hub's link back to Alice stays, the removed one is gone,
    // and none of the hub's 5,000 other links is read.
    const post = (decodeValue(sample.post) as { links: Array<{ from_slug: string; to_slug: string; link_type: string }> }).links;
    expect(post.map((l) => [l.from_slug, l.to_slug, l.link_type])).toEqual([['topics/hub', ALICE, 'mentions']]);
  }, 120_000);

  test('#11 the capture reader\'s comparison after a sampled write never waits on a lock past its deadline: the database ends it and the sample is capture_deadline', async () => {
    const url = await cloneUrl();
    const HOLD_S = 9;
    let holder: ReturnType<typeof Bun.spawn> | undefined;
    const count = async (sql: string): Promise<number> => Number((await primary().executeRaw<{ n: string }>(sql))[0]!.n);
    const lockGranted = "SELECT count(*)::text AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE l.database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND c.relname = 'pages' AND l.mode = 'AccessExclusiveLock' AND l.granted";
    const lockWaiters = "SELECT count(*)::text AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'";
    // After the primary write returns and before its read-back: another process takes ACCESS EXCLUSIVE on pages, as a migration would.
    const realWrite = primary().setEmotionalWeightBatch as (this: unknown, ...a: unknown[]) => Promise<unknown>;
    // The write runs on the caller's own `this` (the sampler's facade, which holds its statements).
    const hook = spyOn(primary(), 'setEmotionalWeightBatch').mockImplementation((async function (this: unknown, ...a: unknown[]) {
      const out = await realWrite.apply(this, a);
      holder = Bun.spawn([process.execPath, '-e', `import postgres from '#postgres'; const s = postgres(process.env.OTHER_URL, { max: 1, prepare: false }); await s.begin(async (t) => { await t.unsafe('LOCK TABLE pages IN ACCESS EXCLUSIVE MODE'); await t.unsafe('SELECT pg_sleep(${HOLD_S})'); }); await s.end();`], {
        cwd: ROOT, env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', OTHER_URL: url }, stdout: 'ignore', stderr: 'pipe',
      });
      await untilAsync(async () => (await count(lockGranted)) === 1, 15_000);
      return out;
    }) as never);
    const { wrapped, inbox } = await prod();
    try {
      await wrapped.setEmotionalWeightBatch([{ slug: ALICE, source_id: 'default', weight: 0.5 }]);
      await until(() => ofOp(inbox, 'setEmotionalWeightBatch').length >= 1, 15_000);
      expect(ofOp(inbox, 'setEmotionalWeightBatch').map((e) => [e.outcome, e.reason])).toEqual([['uncomparable', 'capture_deadline']]);
      expect(await count(lockGranted)).toBe(1); // the holder still has the lock: the database ended the read, the lock did not go away
      expect(await count(lockWaiters)).toBe(0);
    } finally { hook.mockRestore(); if (holder) await holder.exited; }
  }, 120_000);

  test('a link write on a type with temporal state is uncomparable (temporal_state) outside a transaction; inside one the root addLink is capture_unowned (a void write)', async () => {
    await primary().addLink(ALICE, ACME, 'works at', 'works_at');
    const { inbox, wrapped } = await prod();
    expect(await wrapped.removeLink(ALICE, ACME, 'works_at')).toBe(1);
    await wrapped.transaction(async (tx) => { await tx.addLink(ALICE, ACME, 'works at again', 'works_at'); });
    await until(() => inbox.length >= 2);
    expect(inbox.map((e) => [e.op, e.outcome, e.reason])).toEqual([['removeLink', 'uncomparable', 'temporal_state'], ['addLink', 'uncomparable', 'capture_unowned']]); // a lone void write in a transaction: capture_unowned
  }, 120_000);

});
