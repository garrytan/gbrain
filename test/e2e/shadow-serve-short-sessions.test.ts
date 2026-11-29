/**
 * Short MCP stdio serve sessions and the shadow coverage watermark, on a real Postgres primary with the real addon.
 *
 * MCP clients start `gbrain serve` for a few seconds at a time. Each session must be able to finish a full reconcile
 * pass (or carry a clean one over from the session before it), so `engine shadow status` shows a valid coverage
 * watermark and clean full passes counting up. Without that the swap check stays at follower_behind for ever.
 * Carrying evidence over must fail closed: a write the follower never saw between two sessions (a line another
 * process left in follower-invalidations.jsonl, or a direct SQL write the writer hooks recorded) must not be trusted.
 *
 * Every session here is about 10 s long, well under the 60 s the reconciler used to wait before its first check. A manual
 * `engine shadow reconcile` that finishes quickly seals too, though its own pool connection was used moments ago.
 * Needs DATABASE_URL and the addon `bun run rust:build` writes; skips without either
 * (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes a missing addon an error).
 * GBRAIN_TEST_REQUIRE_RUST_ADDON=1, set by the Rust engine workflow's shadow-follow-pg lane that runs this file, makes a
 * missing addon or database an error too.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { keylessBrainEnv } from '../helpers/provider-env.ts';
import { hasDatabase } from './helpers.ts';

const ROOT = join(import.meta.dir, '..', '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const TARGET = detectAddonTarget();
const BUILT = join(ROOT, 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}
// The Rust engine workflow's shadow-follow-pg lane owns this file (the stress gate leaves it to that lane) and sets
// GBRAIN_TEST_REQUIRE_RUST_ADDON=1 there: a missing addon or database fails the file at load instead of skipping it.
if (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' && !HAVE_ADDON) {
  throw new Error(`GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but ${BUILT} does not exist; run bun run rust:build`);
}
if (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' && !hasDatabase()) {
  throw new Error('GBRAIN_TEST_REQUIRE_RUST_ADDON=1 but no test database is set; set DATABASE_URL (and GBRAIN_TEST_ALLOW_DATABASE_URL=1)');
}
const SESSION_MS = 10_000;

interface Pass { kind: string; started_at: string; finished_at?: string; repaired_rows?: number; error?: unknown }
interface Snapshot { valid: boolean; reason: string | null; through: string | null; clean: number; passes: Pass[]; seal: { outcome: string; reason: string | null } | null }

let home = '';
let dir = '';
let env: Record<string, string> = {};
let database = '';
let brainUrl = '';
let admin: ReturnType<typeof postgres> | undefined;

const cli = (args: string[], input?: string) => spawnSync('bun', ['--no-env-file', CLI, ...args], { cwd: ROOT, env, encoding: 'utf8', timeout: 120_000, input });

function snapshot(): Snapshot {
  const r = cli(['engine', 'shadow', 'status', '--json']);
  expect(r.status).toBe(0);
  const s = JSON.parse(r.stdout) as { directory: string; follower?: { coverage_watermark?: { valid: boolean; through: string | null; invalidated_reason: string | null }; seal?: { outcome: string; reason: string | null } }; reconcile?: { consecutive_clean_full_passes?: number } };
  dir = s.directory;
  let passes: Pass[] = [];
  try { passes = readFileSync(join(dir, 'reconcile', 'passes.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Pass); } catch { /* no pass yet */ }
  const w = s.follower?.coverage_watermark;
  return { valid: w?.valid === true, reason: w?.invalidated_reason ?? null, through: w?.through ?? null, clean: s.reconcile?.consecutive_clean_full_passes ?? 0, passes, seal: s.follower?.seal ? { outcome: s.follower.seal.outcome, reason: s.follower.seal.reason } : null };
}

/** Full passes that started inside [from, to]. */
const fullPassesIn = (s: Snapshot, from: number, to: number): Pass[] =>
  s.passes.filter((p) => p.kind === 'full' && Date.parse(p.started_at) >= from && Date.parse(p.started_at) <= to);

/** Waits (bounded) until no shadow child for this brain is running, so follower.json holds what the session ended with. */
async function childGone(): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    let running = false;
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      let cmd = '';
      try { cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
      if (cmd.includes('__child') && cmd.includes(dir)) { running = true; break; }
    }
    if (!running) return;
    await Bun.sleep(200);
  }
  throw new Error('the shadow child did not exit within 15 s of the serve session');
}

/**
 * One MCP stdio serve session of about `ms`: connect, list pages (optionally save once, `writeAfterMs` in: a whole page,
 * or a tag on `tagPage`; and optionally read status once, `peekAtMs` in), idle, close.
 */
async function serve(tag: string, o: { write?: boolean; ms?: number; writeAfterMs?: number; tagPage?: string; peekAtMs?: number } = {}): Promise<{ from: number; to: number; saveMs: number | null; peek: Snapshot | null }> {
  const log = openSync(join(home, `serve-${tag}.log`), 'a');
  const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', CLI, 'serve'], cwd: ROOT, env, stderr: log });
  const client = new Client({ name: 'short-sessions', version: '1.0.0' }, { capabilities: {} });
  const from = Date.now();
  let saveMs: number | null = null;
  let peek: Snapshot | null = null;
  const at = async (ms: number): Promise<void> => { const wait = ms - (Date.now() - from); if (wait > 0) await Bun.sleep(wait); };
  const save = async (): Promise<void> => {
    await at(o.writeAfterMs ?? 0);
    const t = performance.now();
    const r = o.tagPage
      ? await client.callTool({ name: 'add_tag', arguments: { slug: o.tagPage, tag } })
      : await client.callTool({ name: 'put_page', arguments: { slug: `sessions/${tag}`, content: `---\ntitle: Session ${tag}\ntype: concept\n---\n\n# Session ${tag}\n\nbody\n` } });
    expect(r.isError ?? false).toBe(false);
    saveMs = Math.round(performance.now() - t);
  };
  const look = async (): Promise<void> => { await at(o.peekAtMs!); peek = snapshot(); };
  try {
    await client.connect(transport);
    const steps = [...(o.write ? [{ ms: o.writeAfterMs ?? 0, run: save }] : []), ...(o.peekAtMs !== undefined ? [{ ms: o.peekAtMs, run: look }] : [])];
    for (const step of steps.sort((a, b) => a.ms - b.ms)) await step.run();
    await client.callTool({ name: 'list_pages', arguments: {} });
    await at(o.ms ?? SESSION_MS);
  } finally {
    await client.close().catch(() => undefined);
    closeSync(log);
  }
  await childGone();
  return { from, to: Date.now(), saveMs, peek };
}

const describeIf = hasDatabase() && HAVE_ADDON ? describe : describe.skip;

/** A fresh database with a seeded, started shadow brain; `extra` adds to every command's environment. */
async function setUp(extra: Record<string, string> = {}): Promise<void> {
  const base = process.env.DATABASE_URL!;
  assertSafeE2eDatabaseUrl(base);
  database = `gbrain_test_short_sessions_${randomUUID().replace(/-/g, '')}`;
  admin = postgres(base, { max: 1, prepare: false });
  await admin.unsafe(`CREATE DATABASE ${database}`);
  const url = new URL(base);
  url.pathname = `/${database}`;
  brainUrl = url.toString();
  home = mkdtempSync(join(tmpdir(), 'gbrain-short-sessions-'));
  env = keylessBrainEnv(process.env, home, { DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined, GBRAIN_RUST_ENGINE_ADDON: BUILT });
  for (const [k, v] of Object.entries(extra)) env[k] = v.replace('$BRAIN_URL', brainUrl);
  expect(cli(['init', '--url', brainUrl, '--no-embedding', '--non-interactive', '--db-only']).status).toBe(0);
  expect(cli(['engine', 'shadow', 'seed']).status).toBe(0);
  const plan = cli(['engine', 'shadow', 'start', '--plan']);
  const hash = /plan_hash:?\s+(\S+)/.exec(plan.stdout + plan.stderr)?.[1];
  expect(hash).toBeDefined();
  expect(cli(['engine', 'shadow', 'start', '--yes', '--expect', hash!]).status).toBe(0);
  snapshot();
}

async function tearDown(): Promise<void> {
  if (home) cli(['engine', 'shadow', 'stop', '--delete']);
  if (admin) { await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => undefined); await admin.end(); }
  if (home) rmSync(home, { recursive: true, force: true });
  home = ''; admin = undefined;
}

describeIf('short MCP serve sessions on Postgres', () => {
  beforeAll(() => setUp(), 120_000);
  afterAll(tearDown, 60_000);

  test('each short session reaches a valid watermark, and a quiet session keeps it without a new pass', async () => {
    const s1 = await serve('one');
    const a = snapshot();
    expect({ valid: a.valid, reason: a.reason }).toEqual({ valid: true, reason: null });
    expect(fullPassesIn(a, s1.from, s1.to).filter((p) => !p.error && (p.repaired_rows ?? 0) === 0).length).toBe(1);
    expect(a.clean).toBe(1);

    // Nothing wrote between the sessions and nothing in this one invalidated coverage: the clean evidence carries over.
    const s2 = await serve('two');
    const b = snapshot();
    expect({ valid: b.valid, reason: b.reason }).toEqual({ valid: true, reason: null });
    expect(fullPassesIn(b, s2.from, s2.to)).toEqual([]);
    expect(b.clean).toBe(1);
  }, 90_000);

  test('a session that writes still ends with a clean full pass that started after its write', async () => {
    const s = await serve('three', { write: true });
    const after = snapshot();
    const passes = fullPassesIn(after, s.from, s.to).filter((p) => !p.error && (p.repaired_rows ?? 0) === 0);
    expect(passes.length).toBeGreaterThanOrEqual(1);
    expect(after.clean).toBeGreaterThanOrEqual(2);
  }, 60_000);

  test('a line another process left between sessions is not trusted: the next session runs a full pass', async () => {
    // Make sure the session before ended valid, so only the line can be the reason for the pass.
    const before = snapshot();
    if (!before.valid) await serve('settle');
    expect(snapshot().valid).toBe(true);
    appendFileSync(join(dir, 'follower-invalidations.jsonl'), `${JSON.stringify({ at: Date.now(), pid: 1, reason: 'test_foreign_write' })}\n`);
    const s = await serve('four');
    const after = snapshot();
    expect(fullPassesIn(after, s.from, s.to).length).toBeGreaterThanOrEqual(1);
    expect(after.valid).toBe(true);
  }, 60_000);

  test('a direct SQL write between sessions is not trusted: the next session repairs it and the clean count starts over', async () => {
    if (!snapshot().valid) await serve('settle-2');
    expect(snapshot().valid).toBe(true);
    // A connection that is not a gbrain process adds a page alias behind the follower's back, then goes away. (Not a
    // pages row: every pages update queues a projection job, and the serving process's worker then rewrites that page,
    // so the follower re-reads it on its own. Nothing in gbrain reacts to a new alias row.)
    const direct = postgres(brainUrl, { max: 1, prepare: false });
    try {
      const [{ n }] = await direct.unsafe(`WITH u AS (INSERT INTO page_aliases (source_id, alias_norm, slug, alias_text) VALUES ('default', 'behind the follower', 'sessions/three', 'Behind the follower') RETURNING 1) SELECT count(*)::int AS n FROM u`) as unknown as [{ n: number }];
      expect(n).toBe(1);
    } finally { await direct.end(); }
    const s = await serve('five');
    const after = snapshot();
    const passes = fullPassesIn(after, s.from, s.to);
    expect(passes.length).toBeGreaterThanOrEqual(1);
    expect((passes[0] as Pass & { repaired_by_relation?: Record<string, number> }).repaired_by_relation?.page_aliases ?? 0).toBeGreaterThanOrEqual(1);
    expect(after.clean).toBe(0);
  }, 60_000);

  /**
   * Own-write credit measured through real serve sessions (docs/designs/SHADOW_OWN_WRITE_CREDIT.md). What this test
   * answers, in the four questions of test/TESTING.md:
   *  1. Behavior: back-to-back writing sessions (a page save, quiet sessions, tag saves early and late in a session)
   *     each end with a valid watermark, and a session ends sealed only when a full pass of its own ran after its
   *     writes.
   *  2. Breaks if: a session ends valid on a stale carried seal, or seals over a write that no full pass and no
   *     credited transaction covered.
   *  3. Kind: a measurement run against a real database, the real addon and real `gbrain serve` children; it asserts
   *     the outcome measured today and logs the rest as `own-write seal measurement`.
   *  4. Not covered: other pool sizes, a slow primary, and the per-write credit (seal-token and census tests).
   *
   * The measured outcome is narrower than the design's goal of each next session confirming a carried seal. Two
   * writes of a real session get no credit under the rule: the persistence maintenance record every consumer writes
   * about 0.2 s after connect (`engine.setConfig` at top level, compaction-pass.ts, an autocommit write), and a tag
   * save through the serving process (measured below; why it gets no credit is not established here: the save runs
   * through the persistence write path and may not be a followed outermost `engine.transaction`). So a session that confirmed the carried seal still ends `not_sealed:writes_since_verified`,
   * and the session after it runs a full pass. The late tag saves below are the clean case: the start-up write is
   * before their full pass, so the refusal can only come from the save. Flip these expectations when those writes
   * are credited.
   */
  test('writing sessions in a row: every session ends valid, a session seals only over a full pass of its own, and a save after the pass leaves the seal refused', async () => {
    if (!snapshot().valid) await serve('settle-3');
    expect(snapshot().valid).toBe(true);
    const plan: Array<{ tag: string; o: Parameters<typeof serve>[1] }> = [
      { tag: 'page-save', o: { write: true, writeAfterMs: 0 } },
      { tag: 'quiet-after-page', o: {} },
      { tag: 'tag-save-0', o: { write: true, writeAfterMs: 7_000, tagPage: 'sessions/page-save' } },
      { tag: 'tag-save-1', o: { write: true, writeAfterMs: 7_000, tagPage: 'sessions/page-save' } },
      { tag: 'tag-save-2', o: { write: true, writeAfterMs: 0, tagPage: 'sessions/page-save' } },
      { tag: 'quiet-after-tags', o: {} },
    ];
    const runs: Array<{ session: string; start: string; valid_at_4s: boolean; end: string; valid: boolean; full_passes: number; save_ms: number | null; lag_ms: number | null }> = [];
    const outcome = (s: Snapshot | null): string => s?.seal ? `${s.seal.outcome}${s.seal.reason ? `:${s.seal.reason}` : ''}` : 'none';
    for (const { tag, o } of plan) {
      const s = await serve(tag, { ...o, peekAtMs: 4_000 });
      const snap = snapshot();
      runs.push({ session: tag, start: outcome(s.peek), valid_at_4s: s.peek?.valid === true, end: outcome(snap), valid: snap.valid, full_passes: fullPassesIn(snap, s.from, s.to).length, save_ms: s.saveMs, lag_ms: snap.through ? s.to - Date.parse(snap.through) : null });
    }
    console.log(`own-write seal measurement ${JSON.stringify(runs)}`);
    expect(runs.map((r) => r.valid)).toEqual(plan.map(() => true));
    // A seal at close rests on a full pass of the session's own: nothing credits a save made through the serving process.
    for (const r of runs) if (r.end === 'sealed') expect({ session: r.session, full_passes: r.full_passes >= 1 }).toEqual({ session: r.session, full_passes: true });
    // The first saves of a session, before its pass, are covered by that pass: the session seals.
    expect(runs.filter((r) => r.session === 'tag-save-2' || r.session === 'page-save').map((r) => r.end)).toEqual(['sealed', 'sealed']);
    // A save made after the session's verified point is not credited: the close refuses.
    expect(runs.filter((r) => r.session.startsWith('tag-save-') && r.session !== 'tag-save-2').map((r) => r.end)).toEqual(['not_sealed:writes_since_verified', 'not_sealed:writes_since_verified']);
  }, 150_000);
  test('a quick clean manual reconcile seals, and the next quiet session confirms it without a full pass', async () => {
    // The command opens the primary (a startup query on its pool) and finishes its pass well inside the pool's idle
    // timeout, so that connection is still open and was used moments ago when it seals. It is the command's own, so
    // it must not refuse the seal as another writer (other_backend_recent).
    const from = Date.now();
    const r = cli(['engine', 'shadow', 'reconcile', '--json']);
    expect(r.status).toBe(0);
    expect(Date.now() - from).toBeLessThan(20_000);
    const sealed = snapshot();
    expect(sealed.seal).toEqual({ outcome: 'sealed', reason: null });
    expect(sealed.clean).toBeGreaterThanOrEqual(1);
    const s = await serve('six');
    const after = snapshot();
    expect({ valid: after.valid, reason: after.reason }).toEqual({ valid: true, reason: null });
    expect(fullPassesIn(after, s.from, s.to)).toEqual([]);
    expect(after.clean).toBe(sealed.clean);
  }, 90_000);
});

describeIf('short MCP serve sessions on a Postgres brain with a separate direct pool', () => {
  // An explicit direct URL to the same server, as a Supabase brain derives one: the serving process opens a second pool,
  // and its persistence heartbeat renews on that lane every 10 s, so a direct connection always wrote moments before the
  // close. Until the driver proves every direct connection, only the one the pool's probe proved is the process's own
  // (the lane owner's ruling readiness-10635:1356-PST). The direct pool is pinned at 3 connections (readiness-10635:1503-PST).
  // The test shows the close refuses the seal while the pool holds unproven connections, and the next session reaches
  // valid only through its own full pass; it does not prove which backend caused the refusal.
  beforeAll(() => setUp({ GBRAIN_DIRECT_DATABASE_URL: '$BRAIN_URL', GBRAIN_DIRECT_POOL_SIZE: '3' }), 120_000);
  afterAll(tearDown, 60_000);

  test('a quiet session with a full pass does not seal at close while its direct pool holds connections the probe did not prove, so the next quiet session runs its own pass', async () => {
    const s1 = await serve('dual-one');
    const a = snapshot();
    expect(fullPassesIn(a, s1.from, s1.to).filter((p) => !p.error).length).toBeGreaterThanOrEqual(1);
    expect(a.seal?.outcome).toBe('not_sealed');
    expect(['other_writer_live', 'other_backend_recent']).toContain(a.seal?.reason ?? '');
    const s2 = await serve('dual-two');
    const b = snapshot();
    expect({ valid: b.valid, reason: b.reason }).toEqual({ valid: true, reason: null });
    expect(fullPassesIn(b, s2.from, s2.to).filter((p) => !p.error).length).toBeGreaterThanOrEqual(1);
  }, 90_000);
});
