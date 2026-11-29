/**
 * Postgres twin of test/shadow-write-compare.test.ts: the preimage read, the scratch replay with the real addon, the counts that
 * must never be comparable and the promise that the pilot never changes a primary write (scenarios in
 * test/helpers/shadow-write-compare-scenarios.ts), from a real Postgres primary. Needs DATABASE_URL and the addon
 * `bun run rust:build` writes for the replay scenarios; skips without a database (a missing addon skips only the replay,
 * and GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes it an error).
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
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { defineFenceNegatives, defineWriteCompareScenarios } from '../helpers/shadow-write-compare-scenarios.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { keylessBrainEnv } from '../helpers/provider-env.ts';
import postgres from '#postgres';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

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

(hasDatabase() ? describe : describe.skip)('write comparisons on Postgres', () => {
  beforeAll(async () => {
    template = await persistencePostgresTemplate(process.env.DATABASE_URL!);
    if (HAVE_ADDON) addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  }, 120_000);
  afterAll(async () => { await template.dispose(); });
  beforeEach(async () => { ({ engine, close } = await template.clone()); }, 60_000);
  afterEach(async () => {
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

const ROOT = join(import.meta.dir, '..', '..');
const CLI = join(ROOT, 'src', 'cli.ts');
const PAGES = 60;
const BURST_PAGES = 250;
const BURST_IN_FLIGHT = 4;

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
    expect(w.comparable).toBeGreaterThan(0);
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
    expect(w.comparable).toBeGreaterThan(before.comparable);
  }, 300_000);
});

/**
 * Chunk, tag and alias samples on a real Postgres primary (the pass-4 review of 62060d9aec). Each test is red on 62060d9aec and green after the fix.
 * 1. Protects: every family preimage read uses the page's index (blocker 7); and a family answer another process changed is never a match or a false
 *    difference: outside a transaction there is no fence (family_unfenced), and inside one the generation fence makes it moved or uncomparable (blocker 6).
 * 2. Regression it catches: a text cast on an integer key (a sequential scan of content_chunks per sample), or a read-back that trusts what it reads.
 * 3. The PGLite twin (test/shadow-write-compare-families.test.ts) cannot show either: one process, no planner choice on a small table.
 * 4. Seams: a proxy over the engine records the preimage statements; a spy runs the foreign write on its own connection.
 */
(hasDatabase() ? describe : describe.skip)('family samples on Postgres (p4 review)', () => {
  let other: ReturnType<typeof postgres> | undefined;
  beforeAll(async () => {
    template = await persistencePostgresTemplate(process.env.DATABASE_URL!);
    if (HAVE_ADDON) addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  }, 120_000);
  afterAll(async () => { await template.dispose(); });
  beforeEach(async () => {
    ({ engine, close } = await template.clone());
    const [{ db }] = await engine.executeRaw<{ db: string }>('SELECT current_database() AS db');
    const url = new URL(process.env.DATABASE_URL!); url.pathname = `/${db}`;
    other = postgres(url.toString(), { max: 1, prepare: false });
  }, 60_000);
  afterEach(async () => {
    await other?.end(); other = undefined;
    await close();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), 'gbrain-write-families-pg-')); dirs.push(dir); return dir; };
  const page = (title: string) => ({ type: 'person', title, compiled_truth: `${title} works here.`, timeline: '' }) as never;
  async function rig() {
    const { createWriteSampler } = await import('../../src/shadow/write-capture.ts');
    const { wrapShadowEngine } = await import('../../src/shadow/wrapper.ts');
    const { newMirrorCounters } = await import('../../src/shadow/mirror.ts');
    const inbox: Array<Record<string, unknown>> = [];
    // Tag and alias compares ship turned off (tag_alias_family_deferred); these tests keep the code the follow-up turns back on honest.
    const sampler = createWriteSampler({ rate: 1, send: (line: string) => { inbox.push(JSON.parse(line)); return true; }, active: () => true, tagAliasFamily: true } as never);
    const wrapped = wrapShadowEngine(engine, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler }) as typeof engine;
    return { inbox, wrapped, settle: () => sampler.settle(10_000) };
  }
  const evidence = (inbox: Array<Record<string, unknown>>) => inbox.map((e) => [e.op, e.outcome ?? 'sampled', e.reason ?? e.family ?? null]);
  async function replay(events: Array<Record<string, unknown>>, tamper?: (e: Record<string, unknown>) => void) {
    const { createWriteComparer } = await import('../../src/shadow/write-compare-child.ts');
    const { tallyOn } = await import('../helpers/shadow-write-compare-scenarios.ts');
    for (const e of events) tamper?.(e);
    const dir = tmp(); const on = tallyOn(dir);
    const comparer = createWriteComparer({ dir, tally: on.tally, alive: () => true, load: { ok: true, addon: addon! } as never, scratchRoot: tmp() });
    for (const e of events) comparer.handle(e as never);
    await comparer.idle();
    return on.counts() as { family_comparable?: Record<string, number>; family_unexplained_difference?: Record<string, number>; uncomparable_by_reason: Record<string, number> };
  }

  test('every family preimage statement on content_chunks, tags and pages uses an index, never a sequential scan (blocker 7)', async () => {
    const { familyTarget, readFamilyPreimage } = await import('../../src/shadow/write-families.ts');
    const PAGES = 400; const PER = 50;
    for (let i = 0; i < PAGES; i++) await engine.putPage(`b1/page-${i}`, page(`B1 Page ${i}`));
    await engine.executeRaw(`INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source) SELECT p.id, g, 'chunk ' || g || ' of ' || p.slug || repeat(' filler', 40), 'compiled_truth' FROM pages p, generate_series(0, ${PER - 1}) g WHERE p.slug LIKE 'b1/%' ON CONFLICT DO NOTHING`);
    await engine.executeRaw(`INSERT INTO tags (page_id, tag) SELECT p.id, 'b1-tag-' || g FROM pages p, generate_series(0, ${PER - 1}) g WHERE p.slug LIKE 'b1/%' ON CONFLICT DO NOTHING`);
    for (const rel of ['content_chunks', 'tags', 'pages']) await engine.executeRaw(`ANALYZE ${rel}`);
    const seen: Array<[string, unknown[]]> = [];
    const spyTx = (tx: object): object => new Proxy(tx, { get(t, k) { const v = Reflect.get(t, k); if (k === 'executeRaw') return (sql: string, params?: unknown[]) => { seen.push([sql, params ?? []]); return (v as Function).call(t, sql, params); }; return typeof v === 'function' ? v.bind(t) : v; } });
    const root = new Proxy(engine, { get(t, k) { const v = Reflect.get(t, k); if (k === 'transaction') return (fn: (tx: object) => unknown, o?: unknown) => (v as Function).call(t, (tx: object) => fn(spyTx(tx)), o); return typeof v === 'function' ? v.bind(t) : v; } }) as typeof engine;
    const slug = `b1/page-${PAGES - 1}`;
    await readFamilyPreimage(root, familyTarget('deleteChunks', [slug]), 2_000);
    await readFamilyPreimage(root, familyTarget('addTag', [slug, 'x']), 2_000);
    const reads = seen.filter(([sql]) => sql.includes('shadow write preimage') && /\b(content_chunks|tags|pages)\b/.test(sql) && !/pg_current_snapshot/.test(sql));
    expect(reads.length).toBeGreaterThan(0);
    const scans: Array<{ sql: string; plan: string }> = [];
    for (const [sql, params] of reads) {
      const plan = (await engine.executeRaw<Record<string, string>>(`EXPLAIN (COSTS OFF) ${sql.replace('/* shadow write preimage */', '')}`, params)).map((r) => Object.values(r)[0]).join('\n');
      if (/Seq Scan on (content_chunks|tags|pages)\b/.test(plan)) scans.push({ sql, plan });
    }
    expect(scans).toEqual([]);
  }, 240_000);

  test('a tag write outside a transaction is family_unfenced: another process could change the answer between the preimage and the read-back unseen (blocker 6)', async () => {
    await engine.putPage('b2/page', page('B2 Page'));
    const { inbox, wrapped, settle } = await rig();
    await wrapped.addTag('b2/page', 'b2-new'); await settle();
    expect(evidence(inbox)).toEqual([['addTag', 'uncomparable', 'family_unfenced']]);
  }, 120_000);

  (HAVE_ADDON ? test : test.skip)('another connection removes the added tag between the commit and the read-back: moved or uncomparable, never a family difference, and a Rust add that did nothing is never a match (blocker 6)', async () => {
    await engine.putPage('b2/page', page('B2 Page'));
    await engine.addTag('b2/page', 'keep');
    const [{ id }] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'b2/page'`);
    const { inbox, wrapped, settle } = await rig();
    // The spy sits on the root engine, and a transaction engine inherits it (Object.create): a call from inside a transaction (a savepoint) goes on to the real member.
    const real = Object.getPrototypeOf(engine).transaction as (...a: unknown[]) => Promise<unknown>; let committed = false; let raced = 0;
    const spy = spyOn(engine, 'transaction').mockImplementation((async function (this: unknown, fn: never, o?: { readOnly?: boolean }) {
      if (this !== engine) return real.call(this, fn, o);
      if (!o?.readOnly) { const out = await real.call(engine, fn, o); committed = true; return out; } // the write transaction
      if (committed && raced++ === 0) await other!.unsafe(`DELETE FROM tags WHERE page_id = $1 AND tag = 'b2-new'`, [id]); // a second process, after the commit, before the read-back
      return real.call(engine, fn, o);
    }) as never);
    try {
      await wrapped.transaction(async (tx) => { await tx.addTag('b2/page', 'b2-new'); });
      await settle();
    } finally { spy.mockRestore(); }
    expect(raced).toBeGreaterThan(0);
    const sampled = inbox.filter((e) => e.outcome === undefined);
    const honest = await replay(JSON.parse(JSON.stringify(sampled)));
    const noop = await replay(JSON.parse(JSON.stringify(sampled)), (e) => { const a = e.args as unknown[]; e.args = [a[0], 'keep', ...a.slice(2)]; });
    expect(honest.family_unexplained_difference ?? {}).toEqual({});
    expect(honest.family_comparable ?? {}).toEqual({});
    expect(noop.family_comparable ?? {}).toEqual({});
  }, 240_000);

  (HAVE_ADDON ? test : test.skip)('control: with no other writer, a tag write inside a transaction passes the fence and compares (its own savepoints are not a foreign write) (blocker 6)', async () => {
    await engine.putPage('b2/page', page('B2 Page'));
    const { inbox, wrapped, settle } = await rig();
    await wrapped.transaction(async (tx) => { await tx.addTag('b2/page', 'b2-new'); });
    await settle();
    expect(evidence(inbox).map(([op, outcome]) => [op, outcome])).toEqual([['addTag', 'sampled']]);
    const counts = await replay(JSON.parse(JSON.stringify(inbox)));
    expect(counts.family_comparable ?? {}).toEqual({ tags: 1 });
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
  }, 120_000);

  test('another connection commits a write while the transaction is open: family_concurrent_write, never compared (blocker 6)', async () => {
    await engine.putPage('b2/page', page('B2 Page'));
    await engine.putPage('b2/other', page('B2 Other'));
    const [{ id }] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'b2/other'`);
    const { inbox, wrapped, settle } = await rig();
    await wrapped.transaction(async (tx) => {
      await tx.addTag('b2/page', 'b2-new');
      await other!.unsafe(`INSERT INTO tags (page_id, tag) VALUES ($1, 'foreign')`, [id]); // commits on its own connection before this transaction does (another page: no lock wait on this one)
    });
    await settle();
    expect(evidence(inbox)).toEqual([['addTag', 'uncomparable', 'family_concurrent_write']]);
  }, 120_000);
  /**
   * Pass-5 review fixes on a real Postgres primary (Ember ruling EMBER-lane14:1413-PST); the first test of each pair is red on 3cd23eba13.
   * B15: the commit fence ran before the pin, so a commit by another process between the two was pinned with a clear fence and read back as a
   * match the Rust replay could not make (a false family difference). B26: the preimage measured its rows in one statement and read them in a
   * second, so in a READ COMMITTED transaction rows another process added between the two were read past the caps.
   * Seams: a spy on executeRaw runs the foreign write on its own connection at the named statement.
   */
  (HAVE_ADDON ? test : test.skip)('B15: another process commits a same-norm alias on another page just after the fence: moved, never a family difference', async () => {
    await engine.putPage('b2/page', page('B2 Page'));
    await engine.putPage('b2/other', page('B2 Other'));
    const { inbox, wrapped, settle } = await rig();
    const realRaw = Object.getPrototypeOf(engine).executeRaw as (...a: unknown[]) => Promise<unknown>; let raced = 0;
    const spy = spyOn(engine, 'executeRaw').mockImplementation((async function (this: unknown, sql: string, params?: unknown[]) {
      const out = await realRaw.call(this, sql, params);
      if (typeof sql === 'string' && sql.includes('shadow write fence') && raced++ === 0) await other!.unsafe(`INSERT INTO page_aliases (source_id, alias_norm, slug, origin) VALUES ('default', 'shared', 'b2/other', 'frontmatter')`);
      return out;
    }) as never);
    try {
      await wrapped.transaction(async (tx) => { await tx.setPageAliases('b2/page', 'default', ['shared']); });
      await settle();
    } finally { spy.mockRestore(); }
    expect(raced).toBe(1);
    const counts = await replay(JSON.parse(JSON.stringify(inbox.filter((e) => e.outcome === undefined))));
    expect(counts.family_unexplained_difference ?? {}).toEqual({});
    expect(counts.family_comparable ?? {}).toEqual({});
  }, 240_000);
  test('B15 control: a commit by another process just before the fence (after the pin) is family_concurrent_write', async () => {
    await engine.putPage('b2/page', page('B2 Page'));
    await engine.putPage('b2/other', page('B2 Other'));
    const { inbox, wrapped, settle } = await rig();
    const realRaw = Object.getPrototypeOf(engine).executeRaw as (...a: unknown[]) => Promise<unknown>; let raced = 0;
    const spy = spyOn(engine, 'executeRaw').mockImplementation((async function (this: unknown, sql: string, params?: unknown[]) {
      if (typeof sql === 'string' && sql.includes('shadow write fence') && raced++ === 0) await other!.unsafe(`INSERT INTO page_aliases (source_id, alias_norm, slug, origin) VALUES ('default', 'shared', 'b2/other', 'frontmatter')`);
      return realRaw.call(this, sql, params);
    }) as never);
    try {
      await wrapped.transaction(async (tx) => { await tx.setPageAliases('b2/page', 'default', ['shared']); });
      await settle();
    } finally { spy.mockRestore(); }
    expect(raced).toBe(1);
    expect(evidence(inbox)).toEqual([['setPageAliases', 'uncomparable', 'family_concurrent_write']]);
  }, 120_000);
  test('B26: rows another process adds between the measure and the read never pass the caps: the preimage holds what it measured', async () => {
    const { familyTarget, readFamilyPreimage, MAX_FAMILY_READ_BYTES, MAX_FAMILY_SCOPE_BYTES } = await import('../../src/shadow/write-families.ts');
    await engine.putPage('b2/page', page('B2 Page'));
    const [{ id }] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'b2/page'`);
    await engine.executeRaw(`INSERT INTO tags (page_id, tag) SELECT $1, 'b26-' || g || '-' || repeat('x', 2000) FROM generate_series(1, 240) g`, [id]); // about 500 KB as row text: under the 512 KiB read cap
    let raced = 0;
    const spyTx = (tx: object): object => new Proxy(tx, { get(t, k) {
      const v = Reflect.get(t, k);
      if (k === 'transaction') return (fn: (inner: object) => unknown, o?: unknown) => (v as Function).call(t, (inner: object) => fn(spyTx(inner)), o); // the preimage reads in a savepoint of `within`
      if (k === 'executeRaw') return async (sql: string, params?: unknown[]) => {
        const out = await (v as Function).call(t, sql, params);
        if (typeof sql === 'string' && sql.includes('octet_length') && /\btags\b/.test(sql) && raced++ === 0) await other!.unsafe(`INSERT INTO tags (page_id, tag) SELECT ${Number(id)}, 'b26-late-' || g || '-' || repeat('y', 2000) FROM generate_series(1, 40) g`); // about 80 KB more: past the cap
        return out;
      };
      return typeof v === 'function' ? v.bind(t) : v;
    } });
    let got: { tags: unknown[] } | undefined; let failed: string | undefined;
    await engine.transaction(async (tx) => {
      try { got = await readFamilyPreimage(engine, familyTarget('addTag', ['b2/page', 'x']), 30_000, { aborted: false }, spyTx(tx) as typeof engine, { bytes: 0, budget: MAX_FAMILY_SCOPE_BYTES }); } catch (error) { failed = (error as Error).message; }
    });
    expect(raced).toBe(1);
    if (failed !== undefined) { expect(failed).toBe('preimage_too_large'); return; }
    expect(got!.tags.length).toBe(240);
    expect(JSON.stringify(got!.tags).length).toBeLessThan(MAX_FAMILY_READ_BYTES + 64 * 1024);
    expect(JSON.stringify(got!.tags)).not.toContain('b26-late-');
  }, 120_000);
});
