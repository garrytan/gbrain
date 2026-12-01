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
import { candidates, captureReader, closeCaptureReader, closeCaptureReaders, type CaptureMark } from '../../src/shadow/pg-capture.ts';
import { createWriteComparer } from '../../src/shadow/write-compare-child.ts';
import { MAX_PRE_LINKS, STATE_COLUMNS, WRITE_SAMPLE_FORMAT, pageRefs, type WriteEvent } from '../../src/shadow/write-compare.ts';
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

(hasDatabase() ? describe : describe.skip)('write comparisons on Postgres', () => {
  beforeAll(async () => {
    template = await persistencePostgresTemplate(process.env.DATABASE_URL!);
    if (HAVE_ADDON) addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  }, 120_000);
  afterAll(async () => { await template.dispose(); });
  // Every clone carries the write capture, as `gbrain engine shadow start` installs it (capture-hooks.ts).
  beforeEach(async () => { ({ engine, close } = await template.clone()); await installCaptureHooks(engine as unknown as BrainEngine, mkdtempSync(join(tmpdir(), 'gbrain-capture-'))); }, 60_000);
  afterEach(async () => {
    await closeCaptureReaders();
    await close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  defineWriteCompareScenarios({
    primary: () => engine, reset: async () => {}, kind: 'postgres',
    tempDir: () => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-write-compare-pg-')); dirs.push(dir); return dir; },
    ...(HAVE_ADDON ? { addon: () => addon!, addonPath: BUILT } : {}),
  });
  defineFenceNegatives({
    primary: () => engine, reset: async () => {}, kind: 'postgres',
    tempDir: () => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-write-compare-pg-')); dirs.push(dir); return dir; },
    ...(HAVE_ADDON ? { addon: () => addon!, addonPath: BUILT } : {}),
  });
});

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

  /*
   * Fix round of ruling 1257 (the p5 review): a call the hold point queues runs with the arguments its caller passed when it called (copied at the hold point),
   * a write whose arguments cannot be copied is never sampled and never waits behind a sampler gate, a write that changed no row is never comparable, and the
   * soft deletes' return values, a deletePage of a slug in another case and the links a deleted page authored are compared.
   */
  const weightsOf = async (e: BrainEngine) => Object.fromEntries((await e.executeRaw<{ slug: string; w: string | null }>(
    'SELECT slug, emotional_weight::text AS w FROM pages WHERE slug = ANY($1::text[]) ORDER BY slug', [[ALICE, ACME]])).map((r) => [r.slug, r.w]));
  /** A fresh clone holding the seed fixture, Alice with a stale frontmatter key: each run of a sampling-on/off pair starts from the same rows. */
  const fresh = async () => {
    const c = await tpl.clone();
    const e = c.engine as unknown as BrainEngine;
    await installCaptureHooks(e, tempDir());
    await fillSeedFixture(e, 'member_of');
    await e.setConfig('search.contextual_retrieval', 'none');
    await e.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"title": "stale", "keep": "me"}'::jsonb WHERE slug = $1`, [ALICE]);
    return { e, close: async () => { await closeCaptureReader(e); await c.close(); } };
  };
  /** Every page and link row as data: no row ids (a link names its pages by slug), a uuid as 'uuid', a time set since `since` as 'now'. */
  const stateOf = async (e: BrainEngine, since: number) => {
    const norm = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).filter(([k]) => k !== 'id').map(([k, v]) =>
      [k, typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/.test(v) ? 'uuid' : typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) && Date.parse(v) >= since ? 'now' : v]));
    const pages = await e.executeRaw<{ r: Record<string, unknown> }>(`SELECT to_jsonb(p) - 'search_vector' AS r FROM pages p ORDER BY source_id, slug`);
    const links = await e.executeRaw<{ r: Record<string, unknown> }>(`SELECT to_jsonb(l) - 'from_page_id' - 'to_page_id' - 'origin_page_id' || jsonb_build_object('f', f.slug, 't', t.slug, 'o', o.slug) AS r
      FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id LEFT JOIN pages o ON o.id = l.origin_page_id ORDER BY f.slug, t.slug, l.link_type, l.context`);
    return { pages: pages.map((x) => norm(typeof x.r === 'string' ? JSON.parse(x.r) : x.r)), links: links.map((x) => norm(typeof x.r === 'string' ? JSON.parse(x.r) : x.r)) };
  };
  const idOf = async (e: BrainEngine, slug: string) => Number((await e.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]))[0]!.id);
  /** A sampled write that closes the transaction's gate: the call made right after it is queued at the hold point. */
  const closeGate = (tx: BrainEngine) => tx.setPageEmbeddingSignature(ACME, { sourceId: 'default', signature: 'gate:1' } as never);
  /**
   * Prepares the gate's statement and the test's own statement on the transaction's connection before the timed call. postgres.js reads a statement's
   * values when it builds it and serializes them when it binds it; a statement this connection has not seen is described first and bound only after the
   * server answers, and a statement made behind it waits unbuilt until then. Without this, a change made one timer tick after the call reached the write
   * with sampling off too (the control run), whenever the server answered later than that tick.
   */
  const prepareOn = async (tx: BrainEngine, text: string, params: unknown[]) => {
    await tx.setPageEmbeddingSignature('no/such-page', { sourceId: 'default', signature: 'gate:1' } as never);
    await (tx as unknown as { sql: { unsafe: (t: string, p: unknown[]) => Promise<unknown> } }).sql.unsafe(text, params);
  };

  test('(a) a write queued behind a sampled write of the same transaction writes what its caller passed when it called, as with sampling off', async () => {
    const run = async (rate: 0 | 1) => {
      await primary().executeRaw('UPDATE pages SET emotional_weight = 0 WHERE slug = ANY($1::text[])', [[ALICE, ACME]]);
      const { wrapped } = rate ? await prod() : { wrapped: primary() };
      await wrapped.transaction(async (tx: BrainEngine) => {
        const row = { slug: ALICE, source_id: 'default', weight: 0.75 };
        const first = tx.setEmotionalWeightBatch([{ ...row, weight: 0.25 }]);
        const second = tx.setEmotionalWeightBatch([row]);
        row.slug = ACME; // the caller reuses its row before the queued call starts
        await Promise.all([first, second]);
      });
      return weights();
    };
    const off = await run(0); const on = await run(1);
    expect(off).toEqual({ [ACME]: '0', [ALICE]: '0.75' });
    expect(on).toEqual(off);
  }, 120_000);

  // (b) Each pilot write, called right after a sampled write of the same transaction (so the hold point queues it) and with its argument objects changed at once,
  // in both runs: the primary ends with the same rows with sampling on as with sampling off. A member that reads its arguments as it is called writes what the
  // call passed; one that reads them after its first await (LATE_READERS) writes the change on both. refreshPageBody takes only strings, which a caller cannot change.
  type Pipelined = (tx: BrainEngine, change: boolean) => Promise<unknown>;
  const PIPELINED: Array<{ op: string; make: (e: BrainEngine) => Promise<Pipelined> }> = [
    { op: 'putPage', make: async () => (tx, change) => { const p = { type: 'person', title: 'Alice Example', compiled_truth: 'Alice runs the gadget team.', timeline: '' }; const call = tx.putPage(ALICE, p as never); if (change) p.compiled_truth = 'changed after the call'; return call; } },
    { op: 'deletePage', make: async () => (tx, change) => { const o = { sourceId: 'default' }; const call = tx.deletePage(ALICE, o); if (change) o.sourceId = 'no-such-source'; return call; } },
    { op: 'addLink', make: async () => (tx, change) => { const o = { fromSourceId: 'default', toSourceId: 'default' }; const call = tx.addLink(ALICE, ACME, 'knows her', 'knows', 'manual', undefined, undefined, o); if (change) o.fromSourceId = 'no-such-source'; return call; } },
    { op: 'addLinksBatch', make: async () => (tx, change) => { const l = { from_slug: ALICE, to_slug: ACME, link_type: 'knows', context: 'as called' }; const call = tx.addLinksBatch([l] as never); if (change) l.context = 'changed after the call'; return call; } },
    { op: 'removeLink', make: async () => (tx, change) => { const o = { fromSourceId: 'default', toSourceId: 'default' }; const call = tx.removeLink(ALICE, ACME, 'member_of', undefined, o); if (change) o.fromSourceId = 'no-such-source'; return call; } },
    { op: 'softDeletePage', make: async () => (tx, change) => { const o = { sourceId: 'default' }; const call = tx.softDeletePage(ALICE, o); if (change) o.sourceId = 'no-such-source'; return call; } },
    { op: 'softDeletePages', make: async () => (tx, change) => { const slugs = [ALICE]; const call = tx.softDeletePages(slugs, { sourceId: 'default' }); if (change) slugs[0] = ACME; return call; } },
    { op: 'refreshPageBody', make: async () => (tx) => tx.refreshPageBody(ALICE, 'default', 'Alice now runs the gadget team.', '', 'hash-after-refresh') },
    { op: 'stripStaleFrontmatterKeys', make: async (e) => { const [alice, acme] = [await idOf(e, ALICE), await idOf(e, ACME)]; return (tx, change) => { const o = { sourceId: 'default', ids: [alice] }; const call = tx.stripStaleFrontmatterKeys(o); if (change) o.ids[0] = acme; return call; }; } },
    { op: 'setEmotionalWeightBatch', make: async () => (tx, change) => { const row = { slug: ALICE, source_id: 'default', weight: 0.75 }; const call = tx.setEmotionalWeightBatch([row]); if (change) row.slug = ACME; return call; } },
    { op: 'removeLinksByPagesAndSource', make: async (e) => { const linkSource = (await e.getLinks(ALICE))[0]!.link_source!; return (tx, change) => { const o = { linkSource }; const call = tx.removeLinksByPagesAndSource([{ slug: ALICE, source_id: 'default' }], o); if (change) o.linkSource = 'changed-after-the-call'; return call; }; } },
    { op: 'markPagesExtractedBatch', make: async () => (tx, change) => { const ref = { slug: ALICE, source_id: 'default', extractedAt: '2020-01-01T00:00:00.000Z' }; const call = tx.markPagesExtractedBatch([ref], '2020-01-02T00:00:00.000Z'); if (change) ref.extractedAt = '2021-01-01T00:00:00.000Z'; return call; } },
    { op: 'markPagesAttendanceBlocked', make: async (e) => { const revision = (await e.getPage(ALICE))!.knowledge_revision!; return (tx, change) => { const ref = { slug: ALICE, source_id: 'default', revision }; const call = tx.markPagesAttendanceBlocked([ref]); if (change) ref.slug = ACME; return call; }; } },
    { op: 'setPageEmbeddingSignature', make: async () => (tx, change) => { const o = { sourceId: 'default', signature: 'model-a:1536' }; const call = tx.setPageEmbeddingSignature(ALICE, o as never); if (change) o.signature = 'model-b:768'; return call; } },
  ];
  // Since ruling C2 the two soft deletes and stripStaleFrontmatterKeys are not pilot writes (never sampled), but a call of one made behind a sampled write of its
  // transaction still runs at its call with its statements held. Two of them hand an array to the driver, which reads it one microtask after the call: the change
  // made in that same tick reaches the primary with sampling on as with sampling off (the arguments are never copied).
  const DRIVER_READS_LATER = new Set(['softDeletePages', 'stripStaleFrontmatterKeys']);
  test('(b) the pipelined cases cover every pilot write and the three writes ruling C2 took out of the pilot', async () => {
    const { PILOT_WRITES } = await import('../../src/shadow/write-compare.ts');
    expect(PIPELINED.map((c) => c.op).sort()).toEqual([...PILOT_WRITES, 'softDeletePage', 'softDeletePages', 'stripStaleFrontmatterKeys'].sort());
    expect([...PILOT_WRITES].filter((op) => DRIVER_READS_LATER.has(op) || op === 'softDeletePage')).toEqual([]);
  });
  for (const c of PIPELINED) {
    const late = DRIVER_READS_LATER.has(c.op);
    test(late
      ? `(b) ${c.op} called behind a sampled write, its array changed in the same tick after the call: the primary writes the changed array, as sampling off does`
      : `(b) ${c.op} called behind a sampled write, its arguments changed after the call: the primary writes what sampling off writes`, async () => {
      const since = Date.now() - 1_000;
      const run = async (rate: 0 | 1, change = true) => {
        const f = await fresh();
        try {
          const call = await c.make(f.e);
          const { wrapped, inbox } = rate ? await prod(f.e) : { wrapped: f.e, inbox: [] as WriteEvent[] };
          let failed = '';
          try { await wrapped.transaction(async (tx: BrainEngine) => { await Promise.all([closeGate(tx), call(tx, change)]); }); } catch (error) { failed = String((error as Error)?.message); }
          if (rate) await until(() => ofOp(inbox, c.op).length >= 1 && ofOp(inbox, 'setPageEmbeddingSignature').length >= (c.op === 'setPageEmbeddingSignature' ? 2 : 1));
          return { failed, state: await stateOf(f.e, since) };
        } finally { await f.close(); }
      };
      const off = await run(0); const on = await run(1);
      expect(off.failed).toBe('');
      expect(on).toEqual(off);
      if (late) expect(off).not.toEqual(await run(0, false)); // the driver read the array after the change, with sampling on and off alike
    }, 120_000);
  }
  class WeightRow { constructor(public slug: string, public source_id: string, public weight: number) {} }
  test('(c) a write whose arguments hold a class instance is never sampled (unreadable_args) and runs at its call: the primary writes what the caller passed, called directly or behind a sampled write', async () => {
    const run = async (rate: 0 | 1, queued: boolean) => {
      const f = await fresh();
      try {
        const { wrapped, inbox } = rate ? await prod(f.e) : { wrapped: f.e, inbox: [] as WriteEvent[] };
        const row = new WeightRow(ALICE, 'default', 0.75);
        const write = (e: BrainEngine) => { const call = e.setEmotionalWeightBatch([row as never]); row.slug = ACME; return call; };
        if (queued) await wrapped.transaction(async (tx: BrainEngine) => { await Promise.all([closeGate(tx), write(tx)]); });
        else await write(wrapped);
        if (rate) await until(() => ofOp(inbox, 'setEmotionalWeightBatch').length >= 1 && (!queued || ofOp(inbox, 'setPageEmbeddingSignature').length >= 1));
        return { weights: await weightsOf(f.e), samples: inbox.map((e) => [e.op, e.outcome ?? 'sample', e.reason ?? '']) };
      } finally { await f.close(); }
    };
    for (const queued of [false, true]) {
      const off = await run(0, queued); const on = await run(1, queued);
      expect(off.weights).toEqual({ [ACME]: '0', [ALICE]: '0.75' });
      expect({ queued, weights: on.weights }).toEqual({ queued, weights: off.weights });
      // Behind a sampled write in a transaction: the class instance is unreadable_args as outside one, and the gate's write has a write after it (in_transaction_later_write).
      expect([...on.samples].sort()).toEqual(queued
        ? [['setEmotionalWeightBatch', 'uncomparable', 'unreadable_args'], ['setPageEmbeddingSignature', 'uncomparable', 'in_transaction_later_write']]
        : [['setEmotionalWeightBatch', 'uncomparable', 'unreadable_args']]);
    }
  }, 120_000);

  test('(c4) a write whose arguments hold a DataView is never sampled (unreadable_args): the primary writes the DataView the caller passed, own data included', async () => {
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      try {
        const { wrapped, inbox } = rate ? await prod(f.e) : { wrapped: f.e, inbox: [] as WriteEvent[] };
        const blob = new DataView(new ArrayBuffer(1)); (blob as unknown as { note: string }).note = 'kept';
        await wrapped.putPage(ALICE, { type: 'person', title: 'Alice Example', compiled_truth: 'body', timeline: '', frontmatter: { blob } } as never);
        if (rate) await until(() => ofOp(inbox, 'putPage').length >= 1);
        const row = (await f.e.executeRaw<{ fm: unknown }>('SELECT frontmatter AS fm FROM pages WHERE slug = $1', [ALICE]))[0]!;
        const fm = (typeof row.fm === 'string' ? JSON.parse(row.fm) : row.fm) as Record<string, unknown>;
        return { blob: fm.blob, samples: ofOp(inbox, 'putPage').map((e) => [e.outcome ?? 'sample', e.reason ?? '']) };
      } finally { await f.close(); }
    };
    const off = await run(0); const on = await run(1);
    expect(off.blob).toEqual({ note: 'kept' });
    expect(on.blob).toEqual(off.blob);
    expect(on.samples).toEqual([['uncomparable', 'unreadable_args']]);
  }, 120_000);

  // A call made while the sampled write ahead of it is held on a lock runs at its call (ruling EMBER-lane12:1850-PST; the capture holds no statement, lane-owner ruling EMBER-pgcapture-plan:2143-PST): setEmotionalWeightBatch reads the class
  // instance's fields then, so a change made before that read ends does not reach the primary, as with sampling off.
  test('(c2) a write whose arguments hold a class instance, made while the sampled write ahead of it is held on a lock (the capture reads no preimage and holds no statement), runs at its call: a change made during the wait does not reach it, as with sampling off', async () => {
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      try {
        const { wrapped, inbox } = rate ? await prod(f.e) : { wrapped: f.e, inbox: [] as WriteEvent[] };
        // Another connection holds the links table, so the sampled write's preimage read is still running when the next call is made.
        let release!: () => void; const released = new Promise<void>((r) => { release = r; });
        let locked!: () => void; const isLocked = new Promise<void>((r) => { locked = r; });
        const locker = rate ? f.e.transaction(async (lk: BrainEngine) => { await lk.executeRaw('LOCK TABLE links IN ACCESS EXCLUSIVE MODE'); locked(); await released; }) : (locked(), Promise.resolve());
        await isLocked;
        const waiting = async () => Number((await f.e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
          WHERE NOT l.granted AND c.relname = 'links' AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`))[0]!.n) >= 1;
        await wrapped.transaction(async (tx: BrainEngine) => {
          const gate = closeGate(tx);
          if (rate) await noSamplerRead(waiting);
          const row = new WeightRow(ALICE, 'default', 0.75);
          const call = tx.setEmotionalWeightBatch([row as never]); row.slug = ACME;
          release();
          await Promise.all([gate, call]);
        });
        await locker;
        if (rate) await until(() => ofOp(inbox, 'setEmotionalWeightBatch').length >= 1 && ofOp(inbox, 'setPageEmbeddingSignature').length >= 1);
        return { weights: await weightsOf(f.e), samples: inbox.map((e) => [e.op, e.outcome ?? 'sample', e.reason ?? '']) };
      } finally { await f.close(); }
    };
    const off = await run(0); const on = await run(1);
    expect(off.weights).toEqual({ [ACME]: '0', [ALICE]: '0.75' });
    expect(on.weights).toEqual(off.weights); // the member read the row at its call
    expect(on.samples.find((s) => s[0] === 'setEmotionalWeightBatch')).toEqual(['setEmotionalWeightBatch', 'uncomparable', 'unreadable_args']);
    expect(on.samples.find((s) => s[0] === 'setPageEmbeddingSignature')).toEqual(['setPageEmbeddingSignature', 'uncomparable', 'in_transaction_later_write']); // a write of its transaction follows it
  }, 120_000);

  // The call runs at its call, so neither the plain row nor the class instance changed during the wait reaches the primary.
  test('(c3) a write holding a class instance and a plain row, made while a lock holds the sampled write ahead of it (no preimage read on the capture): a change to either during the wait changes nothing it writes, as with sampling off', async () => {
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      try {
        const { wrapped, inbox } = rate ? await prod(f.e) : { wrapped: f.e, inbox: [] as WriteEvent[] };
        const { release, locker, reading } = await lockLinks(f.e, rate === 1);
        await wrapped.transaction(async (tx: BrainEngine) => {
          const gate = closeGate(tx);
          if (rate) await noSamplerRead(reading);
          const plain = { slug: ALICE, source_id: 'default', weight: 0.25 }; const row = new WeightRow(ACME, 'default', 0.75);
          const call = tx.setEmotionalWeightBatch([plain, row as never]); plain.weight = 0.125; row.weight = 0.5;
          release();
          await Promise.all([gate, call]);
        });
        await locker;
        if (rate) await until(() => ofOp(inbox, 'setEmotionalWeightBatch').length >= 1 && ofOp(inbox, 'setPageEmbeddingSignature').length >= 1);
        return { weights: await weightsOf(f.e), samples: inbox.map((e) => [e.op, e.outcome ?? 'sample', e.reason ?? '']) };
      } finally { await f.close(); }
    };
    const off = await run(0); const on = await run(1);
    expect(off.weights).toEqual({ [ACME]: '0.75', [ALICE]: '0.25' });
    expect(on.weights).toEqual(off.weights); // both rows were read at the call
    expect(on.samples.find((s) => s[0] === 'setEmotionalWeightBatch')).toEqual(['setEmotionalWeightBatch', 'uncomparable', 'unreadable_args']);
  }, 120_000);

  /** Holds the links table from another connection, so a sampled write's preimage read is still running while the test acts; `release` lets it go. */
  const lockLinks = async (e: BrainEngine, on: boolean) => {
    let release!: () => void; const released = new Promise<void>((r) => { release = r; });
    let locked!: () => void; const isLocked = new Promise<void>((r) => { locked = r; });
    const locker = on ? e.transaction(async (lk: BrainEngine) => { await lk.executeRaw('LOCK TABLE links IN ACCESS EXCLUSIVE MODE'); locked(); await released; }) : (locked(), Promise.resolve());
    await isLocked;
    const reading = async () => Number((await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
      WHERE NOT l.granted AND c.relname = 'links' AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())`))[0]!.n) >= 1;
    return { locker, release, reading };
  };

  test('(r1) a write that reads its arguments as it is called, queued while the sampled write ahead of it waits on a lock (the capture holds no statement) and changed during the wait, writes what the caller passed', async () => {
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      try {
        const { wrapped, inbox } = rate ? await prod(f.e) : { wrapped: f.e, inbox: [] as WriteEvent[] };
        const lock = await lockLinks(f.e, rate === 1);
        await wrapped.transaction(async (tx: BrainEngine) => {
          const gate = closeGate(tx);
          if (rate) await noSamplerRead(lock.reading);
          const row = { slug: ALICE, source_id: 'default', weight: 0.75 };
          const call = tx.setEmotionalWeightBatch([row]);
          await new Promise((r) => setTimeout(r, 0)); // the call is waiting (with sampling on) when its caller changes the row
          row.slug = ACME;
          lock.release();
          await Promise.all([gate, call]);
        });
        await lock.locker;
        if (rate) await until(() => ofOp(inbox, 'setEmotionalWeightBatch').length >= 1);
        return weightsOf(f.e);
      } finally { await f.close(); }
    };
    const off = await run(0); const on = await run(1);
    expect(off).toEqual({ [ACME]: '0', [ALICE]: '0.75' });
    expect(on).toEqual(off);
  }, 120_000);

  test('(r2) a sampled putPage whose arguments change before it returns writes the change, as with sampling off; its sample is uncomparable (args_changed), in a transaction as outside one', async () => {
    const run = async (rate: 0 | 1, inTx: boolean) => {
      const f = await fresh();
      try {
        const { wrapped, inbox } = rate ? await prod(f.e) : { wrapped: f.e, inbox: [] as WriteEvent[] };
        const p = { type: 'person', title: 'Alice Example', compiled_truth: 'as called', timeline: '' };
        const write = (e: BrainEngine) => { const call = e.putPage(ALICE, p as never); p.compiled_truth = 'changed after the call'; return call; };
        if (inTx) await wrapped.transaction(write); else await write(wrapped);
        if (rate) await until(() => ofOp(inbox, 'putPage').length >= 1);
        return { body: (await f.e.getPage(ALICE))!.compiled_truth, samples: ofOp(inbox, 'putPage').map((e) => [e.outcome ?? 'sample', e.reason ?? '']) };
      } finally { await f.close(); }
    };
    for (const inTx of [false, true]) {
      const off = await run(0, inTx); const on = await run(1, inTx);
      expect(off.body).toBe('changed after the call'); // putPage reads its arguments after its first await
      expect({ inTx, body: on.body }).toEqual({ inTx, body: off.body });
      expect({ inTx, samples: on.samples }).toEqual({ inTx, samples: [['uncomparable', 'args_changed']] });
    }
  }, 120_000);

  // The named residual (ruling EMBER-lane12:1850-PST): a held statement's parameter values are serialized when it is sent. A caller that changes a passed object while
  // it waits (at most the 2-second preimage limit, with a concurrent caller only) changes what is sent, the same as the A2 residual. r3 and r4 pin it.
  test('(r3) master named residual, gone with the capture (nothing is held): a driver statement made while the sampled write ahead of it waits on a lock, its values array changed during the wait, sends the changed values', async () => {
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      try {
        const { wrapped } = rate ? await prod(f.e) : { wrapped: f.e };
        const lock = await lockLinks(f.e, rate === 1);
        await wrapped.transaction(async (tx: BrainEngine) => {
          await prepareOn(tx, 'UPDATE pages SET emotional_weight = $2 WHERE slug = $1', ['no/such-page', '0.75']);
          const gate = closeGate(tx);
          if (rate) await noSamplerRead(lock.reading);
          const params: unknown[] = [ALICE, '0.75'];
          const sent = (tx as unknown as { sql: { unsafe: (t: string, p: unknown[]) => Promise<unknown> } }).sql.unsafe('UPDATE pages SET emotional_weight = $2 WHERE slug = $1', params);
          const done = Promise.resolve(sent); // sent now: postgres.js reads the values one microtask later
          await new Promise((r) => setTimeout(r, 0));
          params[0] = ACME;
          lock.release();
          await Promise.all([gate, done]);
        });
        await lock.locker;
        return weightsOf(f.e);
      } finally { await f.close(); }
    };
    const off = await run(0); const on = await run(1);
    expect(off).toEqual({ [ACME]: '0', [ALICE]: '0.75' });
    expect(on).toEqual(off); // master: { ACME: 0.75, ALICE: 0 }, the residual (values read when the held statement was sent); nothing in a transaction is held now
  }, 120_000);

  test('(r4) master named residual, gone with the capture (nothing is held): a driver statement made while the sampled write ahead of it waits on a lock, with a buffer beside its row selector, its values array changed during the wait, sends the changed values', async () => {
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      try {
        const { wrapped } = rate ? await prod(f.e) : { wrapped: f.e };
        const lock = await lockLinks(f.e, rate === 1);
        await wrapped.transaction(async (tx: BrainEngine) => {
          await prepareOn(tx, 'UPDATE pages SET emotional_weight = $2 WHERE slug = $1 AND $3::bytea IS NOT NULL', ['no/such-page', '0.75', Buffer.from([1])]);
          const gate = closeGate(tx);
          if (rate) await noSamplerRead(lock.reading);
          const blob = Buffer.from([1]); Object.defineProperty(blob, 'slice', { value: Buffer.prototype.slice, configurable: true }); // a buffer with an own property
          const params: unknown[] = [ALICE, '0.75', blob];
          const sent = (tx as unknown as { sql: { unsafe: (t: string, p: unknown[]) => Promise<unknown> } }).sql.unsafe('UPDATE pages SET emotional_weight = $2 WHERE slug = $1 AND $3::bytea IS NOT NULL', params);
          const done = Promise.resolve(sent); // sent now: postgres.js reads the values one microtask later
          await new Promise((r) => setTimeout(r, 0));
          params[0] = ACME;
          lock.release();
          await Promise.all([gate, done]);
        });
        await lock.locker;
        return weightsOf(f.e);
      } finally { await f.close(); }
    };
    const off = await run(0); const on = await run(1);
    expect(off).toEqual({ [ACME]: '0', [ALICE]: '0.75' });
    expect(on).toEqual(off); // master: { ACME: 0.75, ALICE: 0 }, the residual (values read when the held statement was sent); nothing in a transaction is held now
  }, 120_000);

  // (p7s) A member that reads one option at call time, and a class instance whose toJSON reads a private field.
  for (const op of ['softDeletePages', 'stripStaleFrontmatterKeys'] as const) {
    test(`(p7s-1) ${op}: an option the member reads at call time, changed right after the call, does not change what the primary writes`, async () => {
      const run = async (rate: 0 | 1) => {
        const f = await fresh();
        try {
          const alice = await idOf(f.e, ALICE);
          const { wrapped, inbox } = rate ? await prod(f.e) : { wrapped: f.e, inbox: [] as WriteEvent[] };
          const o = { sourceId: 'default', ids: [alice] };
          const call = op === 'softDeletePages' ? wrapped.softDeletePages([ALICE], o) : wrapped.stripStaleFrontmatterKeys(o);
          o.sourceId = 'no-such-source';
          await call;
          if (rate) await until(() => ofOp(inbox, op).length >= 1);
          const row = (await f.e.executeRaw<{ d: boolean; fm: unknown }>('SELECT deleted_at IS NOT NULL AS d, frontmatter AS fm FROM pages WHERE slug = $1', [ALICE]))[0]!;
          return { deleted: row.d, fm: typeof row.fm === 'string' ? JSON.parse(row.fm) : row.fm, samples: ofOp(inbox, op).map((e) => [e.outcome ?? 'sample', e.reason ?? '']) };
        } finally { await f.close(); }
      };
      const off = await run(0); const on = await run(1);
      console.log(`P7S1 ${op} off=${JSON.stringify({ deleted: off.deleted, fm: off.fm })} on=${JSON.stringify(on)}`);
      expect({ deleted: on.deleted, fm: on.fm }).toEqual({ deleted: off.deleted, fm: off.fm });
    }, 120_000);
  }

  test('(p7s-2) a queued executeRaw whose JSONB parameter is a class instance with a private field, queued while a lock holds the sampled write ahead of it, writes as with sampling off', async () => {
    class Payload { #v: string; constructor(v: string) { this.#v = v; } toJSON() { return { note: this.#v }; } }
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      try {
        const { wrapped } = rate ? await prod(f.e) : { wrapped: f.e };
        const lock = await lockLinks(f.e, rate === 1);
        let failed = '';
        try {
          await wrapped.transaction(async (tx: BrainEngine) => {
            const gate = closeGate(tx);
            if (rate) await noSamplerRead(lock.reading);
            const call = tx.executeRaw('UPDATE pages SET frontmatter = frontmatter || $2::jsonb WHERE slug = $1', [ALICE, new Payload('kept')] as never);
            await new Promise((r) => setTimeout(r, 0));
            lock.release();
            await Promise.all([gate, call]);
          });
        } catch (error) { failed = String((error as Error)?.message); lock.release(); }
        await lock.locker;
        const fm = (await f.e.executeRaw<{ fm: unknown }>('SELECT frontmatter AS fm FROM pages WHERE slug = $1', [ALICE]))[0]!.fm;
        return { failed, note: (typeof fm === 'string' ? JSON.parse(fm) : fm as Record<string, unknown>).note ?? null };
      } finally { await f.close(); }
    };
    const off = await run(0); const on = await run(1);
    console.log(`P7S2 off=${JSON.stringify(off)} on=${JSON.stringify(on)}`);
    expect(off).toEqual({ failed: '', note: 'kept' });
    expect(on).toEqual(off);
  }, 120_000);

  // The residual of (p7s-2), measured: a class instance is never copied, so a call queued behind a running preimage read waits with the caller's own object.
  // The caller changes it during the wait; the lock holds the read for HOLD_MS, longer than the read's 2-second statement limit, so the wait is the limit's.
  test('(p7s-3) a class instance behind a sampled write in a transaction, changed by its caller right after the call: nothing waits, so the change never reaches the write (master: the residual window, up to the read\'s 2-second limit)', async () => {
    class Payload { #v: string; constructor(v: string) { this.#v = v; } set(v: string) { this.#v = v; } toJSON() { return { note: this.#v }; } }
    const HOLD_MS = 5_000;
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      try {
        const { wrapped } = rate ? await prod(f.e) : { wrapped: f.e };
        const lock = await lockLinks(f.e, rate === 1);
        let waited = -1;
        const timer = setTimeout(() => lock.release(), HOLD_MS);
        await wrapped.transaction(async (tx: BrainEngine) => {
          await prepareOn(tx, 'UPDATE pages SET frontmatter = frontmatter || $2::jsonb WHERE slug = $1', ['no/such-page', { note: 'prepared' }]);
          const gate = closeGate(tx);
          if (rate) await noSamplerRead(lock.reading);
          const payload = new Payload('kept');
          const t0 = performance.now();
          const call = Promise.resolve(tx.executeRaw('UPDATE pages SET frontmatter = frontmatter || $2::jsonb WHERE slug = $1', [ALICE, payload] as never)).then(() => { waited = performance.now() - t0; });
          await new Promise((r) => setTimeout(r, 0)); // the call is waiting (with sampling on) when its caller changes the object
          payload.set('changed');
          await Promise.all([gate, call]);
        });
        clearTimeout(timer); lock.release();
        await lock.locker;
        const fm = (await f.e.executeRaw<{ fm: unknown }>('SELECT frontmatter AS fm FROM pages WHERE slug = $1', [ALICE]))[0]!.fm;
        return { note: (typeof fm === 'string' ? JSON.parse(fm) : fm as Record<string, unknown>).note ?? null, waited: Math.round(waited) };
      } finally { await f.close(); }
    };
    const off = await run(0); const on = await run(1);
    console.log(`P7S3 off=${JSON.stringify(off)} on=${JSON.stringify(on)}`);
    expect(off.note).toBe('kept');
    expect(off.waited).toBeLessThan(500);
    // Master: with sampling on the change reached the write (the named residual) after a wait of up to the read's limit. Nothing in a transaction waits now.
    expect(on.note).toBe('kept');
    expect(on.waited).toBeLessThan(500);
  }, 120_000);

  // Review p11 (ruling EMBER-lane12:1810-PST A): with sampling on, a saved write is the same as with sampling off, with no caller action.
  test('(p11-3) a held driver statement whose JSONB parameter has a getter runs that getter once, as with sampling off, and saves the same value', async () => {
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      try {
        const { wrapped } = rate ? await prod(f.e) : { wrapped: f.e };
        const lock = await lockLinks(f.e, rate === 1);
        let reads = 0;
        await wrapped.transaction(async (tx: BrainEngine) => {
          const gate = closeGate(tx);
          if (rate) await noSamplerRead(lock.reading);
          const payload = { get n() { reads += 1; return reads; } };
          const call = Promise.resolve((tx as unknown as { sql: { unsafe: (t: string, p: unknown[]) => Promise<unknown> } }).sql.unsafe('UPDATE pages SET frontmatter = frontmatter || $2::jsonb WHERE slug = $1', [ALICE, payload]));
          await new Promise((r) => setTimeout(r, 0));
          lock.release();
          await Promise.all([gate, call]);
        });
        await lock.locker;
        const fm = (await f.e.executeRaw<{ fm: unknown }>('SELECT frontmatter AS fm FROM pages WHERE slug = $1', [ALICE]))[0]!.fm;
        return { n: (typeof fm === 'string' ? JSON.parse(fm) : fm as Record<string, unknown>).n ?? null, reads };
      } finally { await f.close(); }
    };
    const off = await run(0); const on = await run(1);
    expect(off).toEqual({ n: 1, reads: 1 });
    expect(on).toEqual(off);
  }, 120_000);

  test('(p11-4) a held driver statement whose JSONB parameter holds a typed array with an own named key saves that key, as with sampling off; nothing the shadow side does drops it', async () => {
    const tagged = () => { const u = Uint8Array.of(7); (u as unknown as { unit: string }).unit = 'ms'; const b = Buffer.from([7]); (b as unknown as { unit: string }).unit = 'ms'; return { u, b }; };
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      try {
        const { wrapped } = rate ? await prod(f.e) : { wrapped: f.e };
        const lock = await lockLinks(f.e, rate === 1);
        await wrapped.transaction(async (tx: BrainEngine) => {
          const gate = closeGate(tx);
          if (rate) await noSamplerRead(lock.reading);
          const call = tx.executeRaw('UPDATE pages SET frontmatter = frontmatter || $2::jsonb WHERE slug = $1', [ALICE, { blob: tagged().u }] as never);
          await new Promise((r) => setTimeout(r, 0));
          lock.release();
          await Promise.all([gate, call]);
        });
        await lock.locker;
        const fm = (await f.e.executeRaw<{ fm: unknown }>('SELECT frontmatter AS fm FROM pages WHERE slug = $1', [ALICE]))[0]!.fm;
        return (typeof fm === 'string' ? JSON.parse(fm) : fm as Record<string, unknown>).blob ?? null;
      } finally { await f.close(); }
    };
    const off = await run(0); const on = await run(1);
    expect(off).toEqual({ 0: 7, unit: 'ms' });
    expect(on).toEqual(off);
  }, 120_000);

  test('(p11-1) a sampled removeLinksByPagesAndSource whose page list its caller changes right after the call removes the links sampling off removes, outside and inside a transaction', async () => {
    const run = async (rate: 0 | 1, inTx: boolean) => {
      const f = await fresh();
      try {
        await f.e.addLink(ALICE, ACME, 'alice to acme', 'knows', 'manual');
        await f.e.addLink(ACME, ALICE, 'acme to alice', 'knows', 'manual');
        const { wrapped, inbox } = rate ? await prod(f.e) : { wrapped: f.e, inbox: [] as WriteEvent[] };
        let removed = -1;
        const write = async (e: BrainEngine) => { const pages = [{ slug: ALICE, source_id: 'default' }]; const call = e.removeLinksByPagesAndSource(pages, { linkSource: 'manual' }); pages[0]!.slug = ACME; removed = await call; };
        if (inTx) await wrapped.transaction(write); else await write(wrapped);
        if (rate) await until(() => ofOp(inbox, 'removeLinksByPagesAndSource').length >= 1);
        const left = await f.e.executeRaw<{ f: string }>(`SELECT f.slug AS f FROM links l JOIN pages f ON f.id = l.from_page_id WHERE l.link_source = 'manual' ORDER BY 1`);
        return { removed, left: left.map((r) => r.f) };
      } finally { await f.close(); }
    };
    for (const inTx of [false, true]) {
      const off = await run(0, inTx); const on = await run(1, inTx);
      expect({ inTx, off }).toEqual({ inTx, off: { removed: 1, left: [ALICE] } });
      expect({ inTx, on }).toEqual({ inTx, on: off });
    }
  }, 120_000);

  test('(p11-5) a sampled putPage in a transaction whose caller changes opts.inline right after the call keeps the savepoint sampling off opens: a failed write it catches leaves the transaction usable', async () => {
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      try {
        await f.e.executeRaw(`ALTER TABLE pages ADD CONSTRAINT p11_refused_title CHECK (title <> 'refused title')`);
        const { wrapped } = rate ? await prod(f.e) : { wrapped: f.e };
        let caught = ''; let failed = '';
        try {
          await wrapped.transaction(async (tx: BrainEngine) => {
            const opts = { inline: false };
            const call = tx.putPage(ALICE, { type: 'person', title: 'refused title', compiled_truth: 'body', timeline: '' } as never, opts as never);
            opts.inline = true;
            try { await call; } catch (error) { caught = String((error as Error)?.message).slice(0, 40); }
            await tx.executeRaw('UPDATE pages SET emotional_weight = 0.5 WHERE slug = $1', [ACME]);
          });
        } catch (error) { failed = String((error as Error)?.message).slice(0, 60); }
        return { caught: caught !== '', failed, weights: await weightsOf(f.e) };
      } finally { await f.close(); }
    };
    const off = await run(0); const on = await run(1);
    expect(off.caught).toBe(true);
    expect(off.failed).toBe('');
    expect(on).toEqual(off);
  }, 120_000);

  test('(r4) a frontmatter date of a Date subclass is stored as the caller\'s own class writes it, and the sample is unreadable_args', async () => {
    class DayDate extends Date { override toJSON(): string { return this.toISOString().slice(0, 10); } }
    const run = async (rate: 0 | 1) => {
      const f = await fresh();
      try {
        const { wrapped, inbox } = rate ? await prod(f.e) : { wrapped: f.e, inbox: [] as WriteEvent[] };
        await wrapped.putPage('people/dora-example', { ...(page('Dora Example') as object), frontmatter: { met: new DayDate('2026-11-28T00:00:00.000Z') } } as never);
        if (rate) await until(() => ofOp(inbox, 'putPage').length >= 1);
        return { met: ((await f.e.getPage('people/dora-example'))!.frontmatter as Record<string, unknown>).met, samples: ofOp(inbox, 'putPage').map((e) => [e.outcome ?? 'sample', e.reason ?? '']) };
      } finally { await f.close(); }
    };
    const off = await run(0); const on = await run(1);
    expect(off.met).toBe('2026-11-28');
    expect(on.met).toEqual(off.met);
    expect(on.samples).toEqual([['uncomparable', 'unreadable_args']]);
  }, 120_000);

  test('(r5) a setPageEmbeddingSignature that stamps the signature the page already has changes nothing and is never comparable (capture_unowned on Postgres: a void root write)', async () => {
    await primary().setPageEmbeddingSignature(ALICE, { sourceId: 'default', signature: 'model-a:1536' } as never);
    const { inbox, wrapped } = await prod();
    await wrapped.setPageEmbeddingSignature(ALICE, { sourceId: 'default', signature: 'model-a:1536' } as never);
    await until(() => inbox.length >= 1);
    const tally = await compare(inbox);
    expect({ comparable: tally.comparable, unowned: tally.uncomparable_by_reason.capture_unowned }).toEqual({ comparable: 0, unowned: 1 }); // a void root write: never compared on Postgres
  }, 120_000);

  test('(r10) a sampled write that leaves every compared value as it was is never comparable (nothing_to_compare), whatever row count it returns (outside-voice p15 finding 7)', async () => {
    // Red before the fix: both repeats were comparable (comparable 2, nothing 0), so repeated same-value stamps could fill the criterion 5 write bar.
    // Each repeat runs right after the same stamp on the primary (an extraction stamp clears the attendance block, so the two are not interleaved).
    const ts = '2026-11-01T00:00:00.000Z';
    await primary().markPagesExtractedBatch([{ slug: ALICE, source_id: 'default' }], ts);
    const { inbox, sampler, wrapped } = await prod();
    // Each repeat matches its row, so the primary returns a count of 1, and changes no compared value.
    expect(await wrapped.markPagesExtractedBatch([{ slug: ALICE, source_id: 'default' }], ts)).toBe(1);
    await until(() => inbox.length >= 1);
    const revision = (await primary().getPage(ALICE))!.knowledge_revision!;
    await primary().markPagesAttendanceBlocked([{ slug: ALICE, source_id: 'default', revision }]);
    await sampler.prepare(primary()); // a setup write within one capture tick of the sampled call would make the sample capture_ambiguous
    expect(await wrapped.markPagesAttendanceBlocked([{ slug: ALICE, source_id: 'default', revision }])).toBe(1);
    await until(() => inbox.length >= 2);
    const same = await compare(inbox);
    expect({ comparable: same.comparable, nothing: same.uncomparable_by_reason.nothing_to_compare ?? 0 }).toEqual({ comparable: 0, nothing: 2 });
    // A write that changes a compared value is still compared.
    const changed = await prod();
    expect(await changed.wrapped.markPagesExtractedBatch([{ slug: ALICE, source_id: 'default' }], '2026-11-02T00:00:00.000Z')).toBe(1);
    await until(() => changed.inbox.length >= 1);
    const moved = await compare(changed.inbox);
    expect({ comparable: moved.comparable, nothing: moved.uncomparable_by_reason.nothing_to_compare ?? 0 }).toEqual({ comparable: 1, nothing: 0 });
  }, 120_000);

  test('(r6) softDeletePages is not sampled since ruling C2: the slug list it returned is the caller\'s own, and its event is capability_missing with no return in it', async () => {
    await primary().putPage('people/bob-example', page('Bob Example'));
    const { inbox, wrapped } = await prod();
    const hid = await wrapped.softDeletePages(['people/bob-example'], { sourceId: 'default' });
    expect(hid).toEqual(['people/bob-example']);
    hid.pop();
    await until(() => inbox.length >= 1);
    expect(inbox.map((e) => [e.op, e.outcome, e.family, e.returned])).toEqual([['softDeletePages', 'capability_missing', 'pages:softDeletePages', undefined]]);
    const tally = await compare(inbox);
    expect({ comparable: tally.comparable, capability_missing: tally.capability_missing }).toEqual({ comparable: 0, capability_missing: 1 });
  }, 120_000);

  test('(r7) a replay that returns no row count where the primary returned one is an unexplained difference, never comparable', async () => {
    const { inbox, wrapped } = await prod();
    expect(await wrapped.setEmotionalWeightBatch([{ slug: ALICE, source_id: 'default', weight: 0.75 }])).toBe(1);
    await until(() => inbox.length >= 1);
    const { openRustEngine } = await import('../../src/core/rust-engine.ts');
    const countless = (addon: unknown, path: string) => {
      const e = openRustEngine({ addon: addon as never, databasePath: path }) as unknown as Record<string, any>;
      return new Proxy(e, { get(t, prop) {
        const v = Reflect.get(t, prop, t);
        if (prop === 'setEmotionalWeightBatch') return async (...a: unknown[]) => { await v.apply(t, a); return undefined; };
        return typeof v === 'function' ? v.bind(t) : v;
      } });
    };
    const dir = tempDir(); const on = tallyOn(dir);
    await settle(createWriteComparer({ dir, tally: on.tally, alive: () => true, load: { ok: true, addon: rust } as never, scratchRoot: tempDir(), openEngine: countless as never }), inbox);
    const tally = on.counts();
    expect({ comparable: tally.comparable, unexplained_difference: tally.unexplained_difference }).toEqual({ comparable: 0, unexplained_difference: 1 });
  }, 120_000);

  test('(r8) the read-back after a sampled write reads in one REPEATABLE READ snapshot: its first statement sets the isolation, and it reads the written rows', async () => {
    const { boundedReadBack } = await import('../../src/shadow/write-capture.ts') as { boundedReadBack?: (e: BrainEngine, op: string, t: unknown[], s: unknown[]) => Promise<{ pages: unknown[] }> };
    expect(typeof boundedReadBack).toBe('function');
    const seen: string[] = [];
    const proto = Object.getPrototypeOf(primary());
    const realBegin = proto.transaction as (fn: (tx: BrainEngine) => unknown, o?: unknown) => Promise<unknown>;
    const realRaw = proto.executeRaw as (q: string, p?: unknown[]) => Promise<unknown>;
    let inside = false;
    const begin = spyOn(proto, 'transaction').mockImplementation(async function (this: unknown, fn: (tx: BrainEngine) => unknown, o?: unknown) { return realBegin.call(this, async (tx: BrainEngine) => { inside = true; try { return await fn(tx); } finally { inside = false; } }, o); } as never);
    const raw = spyOn(proto, 'executeRaw').mockImplementation(function (this: unknown, q: string, p?: unknown[]) { if (inside) seen.push(q.replace(/\s+/g, ' ').slice(0, 60)); return realRaw.call(this, q, p); } as never);
    try {
      const refs = [{ slug: ALICE, source: 'default' }];
      const back = await boundedReadBack!(primary(), 'setEmotionalWeightBatch', refs, refs);
      expect(back.pages.length).toBe(1);
    } finally { raw.mockRestore(); begin.mockRestore(); }
    expect(seen[0]).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    expect(seen.length).toBeGreaterThan(2);
  }, 120_000);

  test('(r9) a soft delete of a page with a link is never sampled since ruling C2, so no read looks for its links: each is booked capability_missing under its family', async () => {
    const { inbox, wrapped } = await prod();
    expect(await wrapped.softDeletePage(ALICE, { sourceId: 'default' })).toEqual({ slug: ALICE }); // Alice has a member_of link to Acme
    expect(await wrapped.softDeletePages([ACME], { sourceId: 'default' })).toEqual([ACME]);
    await until(() => inbox.length >= 2);
    expect(inbox.map((e) => [e.op, e.outcome ?? 'sample', e.family ?? '', e.pre])).toEqual([['softDeletePage', 'capability_missing', 'pages:softDeletePage', undefined], ['softDeletePages', 'capability_missing', 'pages:softDeletePages', undefined]]);
  }, 120_000);

  test('#4 (p5) a sampled write that changed no row on the primary is uncomparable (zero_effect on Postgres), never comparable; one that changed a row still compares', async () => {
    const none = await prod();
    expect(await none.wrapped.markPagesAttendanceBlocked([{ slug: ALICE, source_id: 'default', revision: randomUUID() }])).toBe(0); // a revision the page is not at: skipped
    await until(() => none.inbox.length >= 1);
    const tally = await compare(none.inbox);
    expect({ comparable: tally.comparable, zero: tally.uncomparable_by_reason.zero_effect }).toEqual({ comparable: 0, zero: 1 }); // a write that changed no row is zero_effect on Postgres
    const one = await prod();
    expect(await one.wrapped.markPagesAttendanceBlocked([{ slug: ALICE, source_id: 'default', revision: (await primary().getPage(ALICE))!.knowledge_revision! }])).toBe(1);
    await until(() => one.inbox.length >= 1);
    expect((await compare(one.inbox)).comparable).toBe(1);
  }, 120_000);

  test('#3 (p5) a soft delete is not compared since ruling C2: whatever it returns, the first time or again on a page already soft-deleted, it is booked capability_missing', async () => {
    const [BOB, CAROL] = ['people/bob-example', 'people/carol-example'];
    for (const slug of [BOB, CAROL]) await primary().putPage(slug, page(slug));
    const { inbox, wrapped } = await prod();
    expect(await wrapped.softDeletePage(BOB, { sourceId: 'default' })).toEqual({ slug: BOB });
    expect(await wrapped.softDeletePages([CAROL], { sourceId: 'default' })).toEqual([CAROL]);
    await until(() => inbox.length >= 2);
    const tally = await compare(inbox);
    expect({ comparable: tally.comparable, unexplained_difference: tally.unexplained_difference, uncomparable: tally.uncomparable, capability_missing: tally.capability_missing }).toEqual({ comparable: 0, unexplained_difference: 0, uncomparable: 0, capability_missing: 2 });
    const again = await prod();
    expect(await again.wrapped.softDeletePage(BOB, { sourceId: 'default' })).toBeNull();
    expect(await again.wrapped.softDeletePages([CAROL], { sourceId: 'default' })).toEqual([]);
    await until(() => again.inbox.length >= 2);
    const againTally = await compare(again.inbox);
    expect({ comparable: againTally.comparable, capability_missing: againTally.capability_missing }).toEqual({ comparable: 0, capability_missing: 2 });
  }, 120_000);

  test('#5 (p5) a sampled deletePage of a slug in another case deletes the page that slug names exactly, as the delete matches it; on Postgres the delete is a void root write, capture_unowned (outside-voice p15 finding 7)', async () => {
    const UPPER = 'People/Alice-Example';
    await primary().executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline) VALUES ($1, 'default', 'person', 'Alice Upper', 'Upper case.', '')`, [UPPER]);
    const { inbox, wrapped } = await prod();
    await wrapped.deletePage(UPPER);
    await until(() => ofOp(inbox, 'deletePage').length >= 1);
    expect(await primary().getPage(ALICE)).not.toBeNull(); // the delete matched the exact slug only
    // deletePage is a void root write: the capture books it capture_unowned and copies nothing, so the exact-slug match of the delete (checked above on the primary) is the whole test.
    const sample = ofOp(inbox, 'deletePage')[0]!;
    expect([sample.outcome, sample.reason]).toEqual(['uncomparable', 'capture_unowned']);
    expect(Number((await primary().executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM pages WHERE slug = $1', [UPPER]))[0]!.n)).toBe(0); // the page the slug names was the one deleted
  }, 120_000);

  test('#6 (p5) a sampled deletePage of a page that authored a link between two other pages clears the origin of that link; on Postgres it is a void root write, capture_unowned', async () => {
    for (const slug of ['people/bob-example', 'people/carol-example', 'notes/origin-example']) await primary().putPage(slug, page(slug));
    await primary().addLink('people/bob-example', 'people/carol-example', 'knows', 'knows', 'manual', 'notes/origin-example'); // the origin page has no link of its own
    const { inbox, wrapped } = await prod();
    await wrapped.deletePage('notes/origin-example');
    await until(() => ofOp(inbox, 'deletePage').length >= 1);
    // A void root write: capture_unowned, nothing copied or compared. The delete still clears the origin of the link the page authored, on the primary.
    const sample = ofOp(inbox, 'deletePage')[0]!;
    expect([sample.outcome, sample.reason, Boolean(sample.moved)]).toEqual(['uncomparable', 'capture_unowned', false]);
    const [after] = await primary().executeRaw<{ origin: string | null }>(`SELECT l.origin_page_id::text AS origin FROM links l JOIN pages f ON f.id = l.from_page_id WHERE f.slug = 'people/bob-example'`);
    expect(after!.origin).toBeNull();
  }, 120_000);

  /*
   * A root addLink (review finding F3, lane-owner ruling EMBER-swapgap-plan-doit:1828-PST): it returns no count, but its SQL is one unconditional upsert
   * of one row, so the transaction that wrote a links image of exactly that row (its from page, its to page, its origin) is the write's. Nothing
   * else names it: not a page image of its ends, not a link with only one of its ends, the reverse link, or the same ends in another source.
   */
  const addLinkOwners = async (args: unknown[], mark: CaptureMark): Promise<string[]> =>
    candidates((sql, params) => primary().executeRaw(sql, params as never), mark, { op: 'addLink', seen: args, encoded: [], kept: { said: {} } }, pageRefs('addLink', args), []);
  const freshMark = async (): Promise<CaptureMark> => { const r = captureReader(primary()); await r.start(); await r.start(); return r.mark()!; };

  test('F3 a root addLink is owned only by a links image of its exact row: page images, one-end links, the reverse link and another source name no owner; two writers of the row are two', async () => {
    await primary().executeRaw("INSERT INTO sources (id, name) VALUES ('src-b', 'src-b') ON CONFLICT DO NOTHING");
    for (const slug of [ALICE, ACME]) await primary().putPage(slug, page(`${slug} in src-b`), { sourceId: 'src-b' } as never);
    await primary().putPage('notes/origin-example', page('origin'));
    await primary().putPage('people/bob-example', page('bob'));
    const mark = await freshMark();
    const own = [ALICE, ACME, 'again', 'member_of'];
    await primary().executeRaw(`UPDATE pages SET title = title || ' (renamed)' WHERE slug = ANY($1::text[]) AND source_id = 'default'`, [[ALICE, ACME]]); // a page image of both ends
    await primary().addLink(ALICE, 'people/bob-example', 'one end', 'member_of'); // a link with only the from end
    await primary().addLink(ACME, ALICE, 'reverse', 'member_of'); // the reverse link
    await primary().addLink(ALICE, ACME, 'src-b', 'member_of', undefined, undefined, undefined, { fromSourceId: 'src-b', toSourceId: 'src-b' }); // the same slugs in another source
    await primary().addLink(ALICE, ACME, 'with an origin', 'member_of', 'manual', 'notes/origin-example'); // the same ends, another row (its origin)
    const noise = { owners: await addLinkOwners(own, mark), mixedCase: await addLinkOwners([ALICE.toUpperCase(), ACME, 'x', 'member_of'], mark) };
    await primary().addLink(ALICE, ACME, 'again', 'member_of');
    const one = await addLinkOwners(own, mark);
    const withOrigin = await addLinkOwners([ALICE, ACME, 'with an origin', 'member_of', 'manual', 'notes/origin-example'], mark);
    const otherSource = await addLinkOwners([ALICE, ACME, 'src-b', 'member_of', undefined, undefined, undefined, { fromSourceId: 'src-b', toSourceId: 'src-b' }], mark);
    await primary().addLink(ALICE, ACME, 'and again', 'member_of'); // a second transaction writes the same row
    const two = await addLinkOwners(own, mark);
    expect({ noise, one: one.length, withOrigin: withOrigin.length, otherSource: otherSource.length, distinct: new Set([...one, ...withOrigin, ...otherSource]).size, two: two.length, twoHoldsOne: two.includes(one[0]!) })
      .toEqual({ noise: { owners: [], mixedCase: [] }, one: 1, withOrigin: 1, otherSource: 1, distinct: 3, two: 2, twoHoldsOne: true });
  }, 120_000);

  test('F3 a sampled root addLink of a type with no temporal state reaches the real Rust replay: a new link compares, a repeat is nothing_to_compare, and another writer of the row makes it capture_ambiguous', async () => {
    await primary().putPage('people/bob-example', page('bob'));
    const { inbox, wrapped } = await prod();
    await wrapped.addLink(ALICE, 'people/bob-example', 'knows Bob', 'member_of'); // a new row
    await until(() => inbox.length >= 1);
    await wrapped.addLink(ALICE, 'people/bob-example', 'knows Bob', 'member_of'); // the same row again: an upsert that changes nothing
    await until(() => inbox.length >= 2);
    const raw = primary().addLink.bind(primary());
    const other = spyOn(primary(), 'addLink').mockImplementationOnce(async (...args: Parameters<BrainEngine['addLink']>) => {
      await primary().executeRaw(`UPDATE links SET context = 'another writer' WHERE context = 'knows Bob'`); // another transaction writes the row after the mark
      return raw(...args);
    });
    try { await wrapped.addLink(ALICE, 'people/bob-example', 'knows Bob, again', 'member_of'); } finally { other.mockRestore(); }
    await until(() => inbox.length >= 3);
    expect(inbox.map((e) => [e.op, e.outcome ?? (e.pre !== undefined ? 'sample' : undefined), e.reason])).toEqual([['addLink', 'sample', undefined], ['addLink', 'sample', undefined], ['addLink', 'uncomparable', 'capture_ambiguous']]);
    const first = await compare(inbox.slice(0, 1));
    const repeat = await compare(inbox.slice(1, 2));
    expect({ first: [first.comparable, first.unexplained_difference], repeat: repeat.uncomparable_by_reason }).toEqual({ first: [1, 0], repeat: { nothing_to_compare: 1 } });
  }, 120_000);
});

const ROOT = join(import.meta.dir, '..', '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const PAGES = 60;
const BURST_PAGES = 250;
const BURST_IN_FLIGHT = 4;
/** Every sample the child has settled: compared, differing, uncomparable (any reason) or capability_missing. */
const totalOf = (w: Record<string, any>): number => (w.comparable ?? 0) + (w.unexplained_difference ?? 0) + (w.uncomparable ?? 0) + (w.capability_missing ?? 0);

(hasDatabase() && HAVE_ADDON ? describe : describe.skip)('write samples across an MCP stdio serve exit on Postgres', () => {
  let home = '';
  let env: Record<string, string> = {};
  let database = '';
  let admin: ReturnType<typeof postgres> | undefined;
  const cli = (args: string[]) => spawnSync('bun', ['--no-env-file', CLI, ...args], { cwd: ROOT, env, encoding: 'utf8', timeout: 120_000 });
  const status = (): Record<string, any> => {
    const r = cli(['engine', 'shadow', 'status', '--json']);
    expect(r.status).toBe(0);
    return JSON.parse(r.stdout);
  };

  beforeAll(async () => {
    const base = process.env.DATABASE_URL!;
    assertSafeE2eDatabaseUrl(base);
    database = `gbrain_test_serve_drain_${randomUUID().replace(/-/g, '')}`;
    admin = postgres(base, { max: 1, prepare: false });
    await admin.unsafe(`CREATE DATABASE ${database}`);
    const url = new URL(base); url.pathname = `/${database}`;
    home = mkdtempSync(join(tmpdir(), 'gbrain-serve-drain-'));
    env = keylessBrainEnv(process.env, home, { DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined, GBRAIN_RUST_ENGINE_ADDON: BUILT });
    const init = cli(['init', '--url', url.toString(), '--no-embedding', '--non-interactive', '--db-only']);
    expect(init.status).toBe(0);
    expect(cli(['engine', 'shadow', 'seed']).status).toBe(0);
    const plan = cli(['engine', 'shadow', 'start', '--plan', '--write-sample-rate', '1']);
    const hash = /plan_hash:?\s+(\S+)/.exec(plan.stdout + plan.stderr)?.[1];
    expect(hash).toBeTruthy();
    expect(cli(['engine', 'shadow', 'start', '--yes', '--expect', hash!, '--write-sample-rate', '1']).status).toBe(0);
  }, 300_000);

  afterAll(async () => {
    if (home) cli(['engine', 'shadow', 'stop', '--delete']);
    if (admin) { await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => {}); await admin.end(); }
    if (home) rmSync(home, { recursive: true, force: true });
  }, 120_000);

  test('a burst of page writes then a client close loses no owed write sample', async () => {
    const dir = String(status().directory);
    const log = openSync(join(home, 'serve.log'), 'a');
    const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', CLI, 'serve'], cwd: ROOT, env, stderr: log });
    const client = new Client({ name: 'gbrain-serve-drain-test', version: '1.0.0' }, { capabilities: {} });
    try {
      await client.connect(transport);
      for (let i = 0; i < PAGES; i++) {
        const content = `---\ntitle: Drain ${i}\ntype: concept\ntags: [drain]\n---\n\n# Drain ${i}\n\nA placeholder page. See [[drain/page-${(i + 1) % PAGES}]].\n\n## Timeline\n\n- **2026-03-01** | placeholder event ${i}\n`;
        const r = await client.callTool({ name: 'put_page', arguments: { slug: `drain/page-${i}`, content } }) as { isError?: boolean };
        expect(r.isError ?? false).toBe(false);
      }
    } finally {
      await client.close().catch(() => {}); // ends stdin, then SIGTERM after 2 s and SIGKILL after 2 s more: what an MCP client does
      closeSync(log);
    }
    // The child settles the session's owed file at the end of its input and removes it.
    const owedLeft = () => readdirSync(dir).filter((f) => f.startsWith('write-owed.') || f.startsWith('write-pending.'));
    const until = Date.now() + 120_000;
    while (owedLeft().length && Date.now() < until) await Bun.sleep(500);
    const w = status().write_comparisons as Record<string, any>;
    const lost = {
      pipe_unflushed: w.uncomparable_by_reason?.pipe_unflushed ?? 0,
      pipe_unflushed_nonqualifying: w.capability_missing_by_family?.pipe_unflushed_nonqualifying ?? 0,
      line_unreadable: w.uncomparable_by_reason?.line_unreadable ?? 0,
      child_exit_deadline: w.uncomparable_by_reason?.child_exit_deadline ?? 0,
    };
    expect(lost).toEqual({ pipe_unflushed: 0, pipe_unflushed_nonqualifying: 0, line_unreadable: 0, child_exit_deadline: 0 });
    expect(owedLeft()).toEqual([]);
    // The serve process samples through the capture the real `shadow start` installed (lane-owner ruling EMBER-pgcapture-plan:2143-PST): every page write reaches the
    // tally with whatever verdict the capture gives it, and none is booked postgres_sampling_off or in_transaction (a PGLite booking).
    expect(totalOf(w)).toBeGreaterThanOrEqual(PAGES);
    expect(w.uncomparable_by_reason?.postgres_sampling_off ?? 0).toBe(0);
    expect(w.uncomparable_by_reason?.in_transaction ?? 0).toBe(0);
  }, 300_000);

  // A longer burst with several page writes in flight at once: about 40 write samples per put_page, so some 10,000 samples reach the child
  // (a 1,000-page run of the same burst took about a minute on 8 cores and lost none; that run is too slow for this file's E2E time cap).
  test('a longer burst of concurrent page writes then a client close loses no owed write sample', async () => {
    const dir = String(status().directory);
    const before = status().write_comparisons as Record<string, any>;
    const log = openSync(join(home, 'serve-burst.log'), 'a');
    const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', CLI, 'serve'], cwd: ROOT, env, stderr: log });
    const client = new Client({ name: 'gbrain-serve-burst-test', version: '1.0.0' }, { capabilities: {} });
    let next = 0;
    const writer = async () => {
      for (let i = next++; i < BURST_PAGES; i = next++) {
        const content = `---\ntitle: Burst ${i}\ntype: concept\ntags: [burst]\n---\n\n# Burst ${i}\n\nA placeholder page. See [[burst/page-${(i + 1) % BURST_PAGES}]].\n\n## Timeline\n\n- **2026-03-02** | placeholder event ${i}\n`;
        const r = await client.callTool({ name: 'put_page', arguments: { slug: `burst/page-${i}`, content } }) as { isError?: boolean };
        expect(r.isError ?? false).toBe(false);
      }
    };
    try {
      await client.connect(transport);
      await Promise.all(Array.from({ length: BURST_IN_FLIGHT }, writer));
    } finally {
      await client.close().catch(() => {}); // ends stdin, then SIGTERM after 2 s and SIGKILL after 2 s more: what an MCP client does
      closeSync(log);
    }
    const owedLeft = () => readdirSync(dir).filter((f) => f.startsWith('write-owed.') || f.startsWith('write-pending.'));
    const until = Date.now() + 120_000;
    while (owedLeft().length && Date.now() < until) await Bun.sleep(500);
    const w = status().write_comparisons as Record<string, any>;
    const lost = {
      pipe_unflushed: w.uncomparable_by_reason?.pipe_unflushed ?? 0,
      pipe_unflushed_nonqualifying: w.capability_missing_by_family?.pipe_unflushed_nonqualifying ?? 0,
      line_unreadable: w.uncomparable_by_reason?.line_unreadable ?? 0,
      child_exit_deadline: w.uncomparable_by_reason?.child_exit_deadline ?? 0,
    };
    expect(lost).toEqual({ pipe_unflushed: 0, pipe_unflushed_nonqualifying: 0, line_unreadable: 0, child_exit_deadline: 0 });
    expect(owedLeft()).toEqual([]);
    expect(totalOf(w) - totalOf(before)).toBeGreaterThanOrEqual(BURST_PAGES); // every page write reached the tally, with whatever verdict the capture gave it (about 40 samples per put_page, so far more than one each)
  }, 300_000);
});
