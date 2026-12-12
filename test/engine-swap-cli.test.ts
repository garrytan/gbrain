
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { renderCliError } from '../src/core/agent-output.ts';
import { runEngineSwap, serviceDefinitions, type EngineSwapCliDeps } from '../src/commands/engine-swap.ts';
import { withEnv } from './helpers/with-env.ts';
import { isGraduationRunInProcess } from '../src/core/persistence/graduation-custody.ts';
import { CODES } from '../src/core/error-registry.ts';
import { SWAP_RECOVERY, SWAP_REFUSAL_REASONS } from '../src/core/engine-swap/refusals.ts';
import { WRITE_BOOKKEEPING_TABLES, WRITE_COVERAGE_LIMIT, WRITE_COVERAGE_LOSS, WRITE_COVERAGE_NAMED, WRITE_NOT_VERIFIED, WRITE_SIDE_TABLES, WRITE_TABLE_LOSS, type ShadowStatus } from '../src/core/engine-swap/readiness.ts';
import { PILOT_WRITES, writeFamily } from '../src/shadow/write-compare.ts';
import { sampledStatements } from '../src/shadow/write-capture.ts';
import { WRITE_MAP } from '../src/shadow/write-map.ts';
import { createWriteSampler } from '../src/shadow/write-capture.ts';
import { tallyOn } from './helpers/shadow-write-compare-scenarios.ts';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let engine: PGLiteEngine;
let home: string;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  home = mkdtempSync(join(tmpdir(), 'gbrain-swap-home-'));
  mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
  writeFileSync(join(home, 'Library', 'LaunchAgents', 'com.gbrain.serve.plist'), '<key>GBRAIN_DATABASE_URL</key><string>postgresql://h/db?app=VALUECANARY</string>');
  writeFileSync(join(home, 'Library', 'LaunchAgents', 'com.other.app.plist'), 'DATABASE_URL');
}, 120_000);
afterAll(async () => { await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });

async function run(args: string[], extra: Partial<EngineSwapCliDeps> = {}) {
  let stdout = '';
  let error = '';
  const code = await runEngineSwap(args, {
    openEngine: async () => Object.assign(Object.create(engine), { disconnect: async () => undefined }) as BrainEngine,
    env: { GBRAIN_DATABASE_URL: 'postgresql://db.example/brain?app=VALUECANARY', HOME: home },
    home, dataDir: home, resolveBrain: () => 'host', cliBrain: null,
    out: t => { stdout += t; },
    writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? r.stderr ?? ''; return r.exitCode; },
    ...extra,
  });
  return { code, stdout, error };
}

describe('engine swap --plan', () => {
  test('a running swap refuses an ambient DATABASE_URL before opening any engine', async () => {
    let opened = false;
    let error = '';
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(home, 'brain.pglite') }));
    const code = await withEnv({ GBRAIN_HOME: home }, () => runEngineSwap(['--to', 'rust', '--resume', '--json'], {
      env: { DATABASE_URL: 'postgresql://ambient.example/prod', HOME: home }, home, resolveBrain: () => 'host',
      openEngine: async () => { opened = true; return engine; },
      writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? ''; return r.exitCode; },
    }));
    expect(code).not.toBe(0);
    // This must be checked before the refusal payload: a bypass must prove it reached the injected opener.
    expect(opened).toBe(false);
    expect(JSON.parse(error)).toMatchObject({ code: 'engine_swap_refused', reason: 'route_override' });
  });

  test('a service definition that cannot be read is marked unread, not listed as setting nothing', async () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'gbrain-swap-svc-'));
    try {
      const dir = join(fakeHome, '.config', 'systemd', 'user');
      mkdirSync(dir, { recursive: true });
      // A directory where a unit file is expected: readFileSync throws EISDIR, the same as an unreadable file.
      mkdirSync(join(dir, 'gbrain-serve.service'));
      writeFileSync(join(dir, 'gbrain-sync.service'), 'Environment=GBRAIN_DATABASE_URL=postgresql://x/y\n');
      expect(serviceDefinitions(fakeHome)).toEqual([
        { name: 'gbrain-serve.service', kind: 'systemd', sets: [], unread: 'read_failed' },
        { name: 'gbrain-sync.service', kind: 'systemd', sets: ['GBRAIN_DATABASE_URL'] },
      ]);
      const human = await run(['--to', 'rust', '--dry-run'], { home: fakeHome, env: { HOME: fakeHome } });
      expect(human.stdout).toContain('gbrain-serve.service (systemd; unreadable, names unknown)');
      expect(human.stdout).toContain('gbrain-sync.service (systemd; sets GBRAIN_DATABASE_URL)');
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test('prints one JSON plan with names only, never values', async () => {
    const r = await run(['--to', 'rust', '--plan', '--json']);
    expect(r.code).toBe(0);
    const plan = JSON.parse(r.stdout);
    expect(plan.schema_version).toBe(1);
    expect(plan.to).toBe('rust');
    expect(plan.from).toBe('pglite');
    expect(plan.verdict).toBe('NOT READY');
    expect(plan.shadow).toBe(false);
    expect(plan.criteria).toHaveLength(11);
    expect(plan.routes.env).toEqual(['GBRAIN_DATABASE_URL']);
    expect(plan.routes.services).toEqual([{ name: 'com.gbrain.serve.plist', kind: 'launchd', sets: ['GBRAIN_DATABASE_URL'] }]);
    expect(typeof plan.disk.free_bytes).toBe('number');
    // The policy in force at the real clock: the opt-in override's 2 days until the end of Dec 13 PST, 14 days after.
    expect(plan.policy.text).toMatch(/minimum shadow duration (2 days until 2026-12-14T08:00:00\.000Z|14 days)/);
    expect(plan.policy.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(Array.isArray(plan.capability_report.served)).toBe(true);
    expect(plan.write_pause.seconds).toBeGreaterThanOrEqual(1);
    expect(plan.blockers).toEqual([]);
    expect(plan.plan_hash).toMatch(/^[0-9a-f]{16}$/);
    expect(r.stdout).not.toContain('VALUECANARY');
  });

  test('the human plan states the way back, its known limits, what failback does not carry and the fingerprint rule', async () => {
    const r = await run(['--to', 'rust', '--plan']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Way back: After a swap, the old engine is not kept current; failback');
    expect(r.stdout).toContain('Known limit: The Rust store\'s shadow digests are written only by the seed and the follower');
    expect(r.stdout).toContain('Failback accepted losses (counted by its plan): page_version_collapse, new_row_ids');
    expect(r.stdout).toMatch(/Failback does not carry \(no Rust read call returns it, or failback does not write it back\), \d+ table\(s\): .*page_versions/);
    expect(r.stdout).toContain('Fingerprint rule (the probe\'s own rule, both directions)');
    const json = JSON.parse((await run(['--to', 'rust', '--plan', '--json'])).stdout);
    expect(json.way_back.losses.not_carried_tables).toContain('page_versions');
    expect(json.way_back.known_limits.length).toBe(3);
    expect(r.stdout).toContain('Named loss for remote callers: On a Rust brain a labelled-only member with an audience of several identities, and an audience of several identities of ordinary members, refuse by name');
    expect(r.stdout).toContain('Named loss for remote callers: On Rust, OAuth apps must sign in again each time their access token expires, until refresh-token family revoke ships on Rust.');
    expect(json.way_back.remote_limits.length).toBe(2);
  });

  test('the human plan matches the master canonical form: no readiness policy line', async () => {
    const r = await run(['--to', 'rust', '--dry-run']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('verdict: NOT READY (no_shadow)');
    expect(r.stdout).toContain('Readiness:\n   1. [missing] shadow duration, follower lag and clean reconciles:');
    expect(r.stdout).toContain('8. [reported] speed (reported, not gating: D23)');
    expect(r.stdout).toContain('Capability report: ');
    expect(r.stdout).toContain('Expected write pause: about ');
    expect(r.stdout).not.toContain('Readiness policy:');
    expect(r.stdout).toContain('Nothing was written.');
    expect(r.stdout).not.toContain('VALUECANARY');
  });

  test('the human plan prints the minimum in force under criterion 1: the 2-day override until the end of Dec 13 PST, then 14 days', async () => {
    const before = await run(['--to', 'rust', '--dry-run'], { now: new Date('2026-12-14T07:59:59Z') });
    expect(before.stdout).toContain(' 1. [missing] shadow duration, follower lag and clean reconciles: ');
    expect(before.stdout).toContain('\n       minimum in force: 2 days, from override c1-dec1-swap until 2026-12-14T08:00:00.000Z\n');
    const after = await run(['--to', 'rust', '--dry-run'], { now: new Date('2026-12-14T08:00:00Z') });
    expect(after.stdout).toContain('\n       minimum in force: 14 days, the default (override c1-dec1-swap does not apply: it has expired)\n');
  });

  test('the plan hash ignores volatile readings and moves with the routes', async () => {
    const a = JSON.parse((await run(['--to', 'rust', '--plan', '--json'], { now: new Date('2026-11-21T00:00:00Z') })).stdout);
    const b = JSON.parse((await run(['--to', 'rust', '--plan', '--json'], { now: new Date('2026-11-22T00:00:00Z'), dataDir: tmpdir() })).stdout);
    expect(b.plan_hash).toBe(a.plan_hash);
    const c = JSON.parse((await run(['--to', 'rust', '--plan', '--json'], { now: new Date('2026-11-21T00:00:00Z'), env: { HOME: home, DATABASE_URL: 'x' } })).stdout);
    expect(c.plan_hash).not.toBe(a.plan_hash);
  });

  test('the plan hash moves when the minimum in force changes, even when every criterion state stays the same', async () => {
    const plan = async (now: string) => JSON.parse((await run(['--to', 'rust', '--plan', '--json'], { now: new Date(now) })).stdout);
    const before = await plan('2026-12-14T07:59:59Z');
    const after = await plan('2026-12-14T08:00:00Z');
    expect(after.criteria.map((c: { n: number; state: string }) => [c.n, c.state])).toEqual(before.criteria.map((c: { n: number; state: string }) => [c.n, c.state]));
    expect(after.plan_hash).not.toBe(before.plan_hash);
  });

  test.each([
    [['--to', 'rust', '--yes'], '--yes needs --expect'],
    [['--to', 'rust', '--plan', '--resume'], 'Use one of'],
    // Failback resumes on the hash its record approved, so a supplied hash would be ignored: refuse it instead.
    [['--to', 'pglite', '--resume', '--expect', 'abcd1234abcd1234'], '--resume --expect'],
    [['--to', 'postgres', '--resume', '--expect', 'abcd1234abcd1234'], '--resume --expect'],
    [['--to', 'rust', '--bogus'], 'Not a flag of engine swap: --bogus'],
    [['--to', 'mysql', '--plan'], '--to mysql is not an engine'],
    [['--plan'], '--to (missing) is not an engine'],
  ])('%j is refused as usage, before the brain is opened', async (args, text) => {
    let opened = false;
    const r = await run(args as string[], { openEngine: async () => { opened = true; throw new Error('opened'); } });
    expect(r.code).toBe(2);
    expect(opened).toBe(false);
    expect(r.error).toContain(text);
  });
});

describe('engine swap --plan opens only the host brain, and only if it exists', () => {
  test('a mounted brain is refused before anything is opened', async () => {
    let opened = false;
    const r = await run(['--to', 'rust', '--plan', '--json'], { resolveBrain: () => 'team-x', openEngine: async () => { opened = true; throw new Error('opened'); } });
    expect(opened).toBe(false);
    expect(r.code).toBe(3);
    const env = JSON.parse(r.error);
    expect(env.code).toBe('engine_swap_refused');
    expect(env.reason).toBe('team_brain');
    expect(env.message).toContain('team-x is a mounted brain');
  });

  test('--brain reaches the brain resolver', async () => {
    const asked: Array<string | null> = [];
    await run(['--to', 'rust', '--plan', '--brain', 'mount-a', '--json'], { resolveBrain: e => { asked.push(e); return 'mount-a'; } });
    expect(asked).toEqual(['mount-a']);
  });

  test('the global --brain flag (stripped before dispatch) reaches the resolver', async () => {
    const asked: Array<string | null> = [];
    const r = await run(['--to', 'rust', '--plan', '--json'], { cliBrain: 'team-x', resolveBrain: e => { asked.push(e); return e ?? 'host'; } });
    expect(asked).toEqual(['team-x']);
    expect(JSON.parse(r.error).reason).toBe('team_brain');
  });

  test('an existing empty directory is not a brain: refused, and nothing is created in it', async () => {
    const gh = mkdtempSync(join(tmpdir(), 'gbrain-swap-cfg-'));
    const empty = join(gh, 'empty-brain');
    mkdirSync(empty);
    mkdirSync(join(gh, '.gbrain'), { recursive: true });
    writeFileSync(join(gh, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: empty }));
    try {
      let error = '';
      const code = await withEnv({ GBRAIN_HOME: gh, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined }, () => runEngineSwap(['--to', 'rust', '--plan', '--json'], {
        resolveBrain: () => 'host', env: {}, home: '', out: () => undefined,
        writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? ''; return r.exitCode; },
      }));
      expect(code).not.toBe(0);
      expect(JSON.parse(error).code).toBe('no_brain');
      expect(readdirSync(empty)).toEqual([]);
    } finally { rmSync(gh, { recursive: true, force: true }); }
  }, 60_000);

  test('a configured PGLite path that does not exist is refused and never created', async () => {
    const gh = mkdtempSync(join(tmpdir(), 'gbrain-swap-cfg-'));
    const missing = join(gh, 'no-such-brain');
    mkdirSync(join(gh, '.gbrain'), { recursive: true });
    writeFileSync(join(gh, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: missing }));
    try {
      let error = '';
      const code = await withEnv({ GBRAIN_HOME: gh, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined }, () => runEngineSwap(['--to', 'rust', '--plan', '--json'], {
        resolveBrain: () => 'host', env: {}, home: '', out: () => undefined,
        writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? ''; return r.exitCode; },
      }));
      expect(code).not.toBe(0);
      expect(JSON.parse(error).code).toBe('no_brain');
      expect(existsSync(missing)).toBe(false);
    } finally { rmSync(gh, { recursive: true, force: true }); }
  });

  test('a resume from the Rust route whose recorded PGLite primary is gone is refused, creates nothing, and leaves no custody behind', async () => {
    const gh = mkdtempSync(join(tmpdir(), 'gbrain-swap-resume-gone-'));
    const missing = join(gh, 'gone-brain.pglite');
    const store = join(gh, 'shadow', 'store');
    const runId = '00000000-0000-4000-8000-0000000000aa';
    mkdirSync(join(gh, '.gbrain', 'engine-swap', 'pglite-gone'), { recursive: true });
    writeFileSync(join(gh, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust', database_path: store }));
    const at = new Date().toISOString();
    writeFileSync(join(gh, '.gbrain', 'engine-swap', 'pglite-gone', 'run.json'), JSON.stringify({
      version: 1, run_id: runId, plan_hash: 'p', policy_hash: 'q', brain: { key: 'pglite-gone', engine: 'pglite', database_path: missing },
      rust_store: store, shadow_dir: join(gh, 'shadow'), state: 'switched', started_at: at, updated_at: at, error: null,
      switch: { previous: { engine: 'pglite', database_path: missing }, at },
    }));
    try {
      let error = '';
      const code = await withEnv({ GBRAIN_HOME: gh, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined }, () => runEngineSwap(['--to', 'rust', '--resume', '--json'], {
        resolveBrain: () => 'host', env: {}, home: '', out: () => undefined, run: { brainInUse: () => false },
        writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? ''; return r.exitCode; },
      }));
      expect(code).not.toBe(0);
      expect(JSON.parse(error).code).toBe('no_brain');
      expect(existsSync(missing)).toBe(false);
      expect(isGraduationRunInProcess(runId)).toBe(false);
    } finally { rmSync(gh, { recursive: true, force: true }); }
  });
});

describe('a resume from the Rust route reads its run record again once the old primary is locked', () => {
  // One initialised PGLite brain, copied as each test's old primary.
  let template = '';
  let seed: PGLiteEngine;
  beforeAll(async () => {
    template = mkdtempSync(join(tmpdir(), 'gbrain-swap-resume-template-'));
    seed = new PGLiteEngine();
    await seed.connect({ engine: 'pglite', database_path: join(template, 'brain.pglite') });
    await seed.initSchema();
    await seed.disconnect();
  });
  afterAll(async () => { await seed.disconnect(); rmSync(template, { recursive: true, force: true }); });

  /** A real PGLite old primary, a Rust config and a `switched` record; `race` rewrites the record between the first read and the lock. */
  async function resumeWith(race: (record: Record<string, unknown>) => Record<string, unknown>) {
    const gh = mkdtempSync(join(tmpdir(), 'gbrain-swap-resume-race-'));
    const old = join(gh, 'old-brain.pglite');
    cpSync(join(template, 'brain.pglite'), old, { recursive: true });
    const store = join(gh, 'shadow', 'store');
    const runId = '00000000-0000-4000-8000-0000000000bb';
    const recordPath = join(gh, '.gbrain', 'engine-swap', 'pglite-race', 'run.json');
    mkdirSync(join(gh, '.gbrain', 'engine-swap', 'pglite-race'), { recursive: true });
    writeFileSync(join(gh, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust', database_path: store }));
    const at = new Date().toISOString();
    const record = {
      version: 1, run_id: runId, plan_hash: 'p', policy_hash: 'q', brain: { key: 'pglite-race', engine: 'pglite', database_path: old },
      rust_store: store, shadow_dir: join(gh, 'shadow'), state: 'switched', started_at: at, updated_at: at, error: null,
      switch: { previous: { engine: 'pglite', database_path: old }, at },
    };
    writeFileSync(recordPath, JSON.stringify(record));
    let stdout = '';
    let error = '';
    try {
      const code = await withEnv({ GBRAIN_HOME: gh, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined }, () => runEngineSwap(['--to', 'rust', '--resume', '--json'], {
        resolveBrain: () => 'host', env: {}, home: '', out: t => { stdout += t; },
        run: { brainInUse: () => { writeFileSync(recordPath, JSON.stringify(race({ ...record }))); return false; } },
        writeError: (e, o) => { const r = renderCliError(e, { json: o.json, command: 'engine swap', tty: false }); error = r.stdout ?? ''; return r.exitCode; },
      }));
      return { code, stdout, error, onDisk: JSON.parse(readFileSync(recordPath, 'utf8')), custody: isGraduationRunInProcess(runId) };
    } finally { rmSync(gh, { recursive: true, force: true }); }
  }

  test('a run another process finished in between is reported finished, and its record is not rewritten', async () => {
    const r = await resumeWith(rec => ({ ...rec, state: 'succeeded', updated_at: 'finished-elsewhere' }));
    expect(r.error).toBe('');
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout).run.state).toBe('succeeded');
    expect(r.onDisk.state).toBe('succeeded');
    expect(r.onDisk.updated_at).toBe('finished-elsewhere');
    expect(r.custody).toBe(false);
  }, 120_000);

  test('a record another run replaced in between is refused brain_in_use and left as the other run wrote it', async () => {
    const r = await resumeWith(rec => ({ ...rec, run_id: '00000000-0000-4000-8000-0000000000cc', state: 'planned' }));
    expect(r.code).not.toBe(0);
    expect(JSON.parse(r.error).reason).toBe('brain_in_use');
    expect(r.onDisk.run_id).toBe('00000000-0000-4000-8000-0000000000cc');
    expect(r.onDisk.state).toBe('planned');
    expect(r.custody).toBe(false);
  }, 120_000);
});

describe('engine_swap_refused recovery table', () => {
  const guide = readFileSync(join(import.meta.dir, '..', 'docs', 'guides', 'engine-swap.md'), 'utf8');
  test('the registry entry lists exactly the recovery table reasons', () => {
    const entry = CODES.engine_swap_refused as import('../src/core/error-registry.ts').CodeEntry;
    expect([...entry.reasons!]).toEqual([...SWAP_REFUSAL_REASONS]);
    for (const reason of SWAP_REFUSAL_REASONS) {
      const row = SWAP_RECOVERY[reason];
      const override = entry.reason_overrides?.[reason];
      expect(override?.class ?? entry.class).toBe(row.class);
      expect(override?.exit ?? 1).toBe(row.exit);
    }
  });
  test.each([...SWAP_REFUSAL_REASONS])('%s has a complete row and a guide anchor', reason => {
    const row = SWAP_RECOVERY[reason];
    for (const k of ['blocker', 'authority', 'side_effects', 'retry'] as const) expect(row[k].length).toBeGreaterThan(10);
    expect(row.anchor).toBe(`docs/guides/engine-swap.md#${reason}`);
    expect(guide).toContain(`<a id="${reason}"></a>`);
  });
});

describe('the swap report names each write type criterion 5 does not compare', () => {
  const NAMED_LOSS = 'Named loss: only putPage, deletePage, addLink, addLinksBatch, removeLink, refreshPageBody, setEmotionalWeightBatch, removeLinksByPagesAndSource, markPagesExtractedBatch, markPagesAttendanceBlocked and setPageEmbeddingSignature are compared, so these other page and link writes are counted capability_missing and are not compared: pages:deletePages, pages:softDeletePage, pages:softDeletePages, pages:restorePage, pages:purgeDeletedPages, pages:updateSlug, pages:refreshPageOrigin, pages:updatePageContextualRetrievalState, pages:stripStaleFrontmatterKeys, pages:setChunkerVersion, pages:writeTextProjectionSeal, pages:sealImportedPage, pages:revertToVersion, pages:invalidateWithdrawnPages, pages:createSegmentedPageShell, pages:sealSegmentedPage, pages:flipBodyGeneration, pages:fillProvenAttribution, links:replaceDerivedLinks, links:replaceDerivedLinksBatch. A write that touches several tables is counted under its first table only, so the side effects of deletePages, purgeDeletedPages and updateSlug (aliases, open loops, owner-only marks, fact withdrawals) land under pages:* keys, and a type\'s line above reads only the writes whose first table it is. fillProvenAttribution writes one table per call and is counted under that table, so its page_versions and facts writes land under those keys, as the raw statements it replaced did.';
  const NOT_VERIFIED = 'named, not verified: each count on these lines is a sampled write that was not compared; none counts toward the comparable count or the write bar';
  const TABLE_LOSS = 'Named loss: raw SQL statements and typed members outside the write map are counted under the first table they write, named, not verified: timeline_entries, takes, fact_withdrawals and sources (their lines above); the side tables wanted_links, link_transitions, page_retrievals, mention_index_status, page_mention_state and memory_proposals; the process bookkeeping tables persistence_effects, persistence_requests, persistence_counters, persistence_consumers, op_checkpoints, op_checkpoint_paths, sync_notifier_leases, sync_notifier_sources, sync_wanted_markers, session_context_state and write_gate_receipts; and a typed member that only sets transaction settings or takes locks, under no_row: and its name (no_row:declarePersistence); a raw statement that writes no row is not sampled. A raw statement the parser cannot read stays raw_sql, and a typed member with no known statements is counted under unmapped: and its name.';
  const sampled = (byFamily: Record<string, unknown>) => ({
    write_comparisons: { state: 'measured', sample_rate: 1, comparable: 5, unexplained_difference: 0, uncomparable: 0, capability_missing: 0, capability_missing_by_family: byFamily,
      // The write bar's call history (write-bar.ts); empty here, so the bar is its floor and 5 compared writes fail it.
      qualifying_writes: { by_day: {}, first_seen: null } },
  }) as unknown as ShadowStatus;
  const plan = async (doc: ShadowStatus, json: boolean) => {
    const r = await run(['--to', 'rust', '--plan', ...(json ? ['--json'] : [])], { readShadowStatus: async () => doc });
    return json ? JSON.parse(r.stdout) as { criteria: Array<Record<string, unknown>> } : r.stdout;
  };
  const MIXED = { content_chunks: 3, tags: 1, decide_state: 2, decide_spend: 1, 'pages:updateSlug': 4, 'pages:softDeletePage': 1, raw_sql: 2, takes: 0, facts: 'x', other: 5,
    timeline_entries: 2, wanted_links: 3, page_retrievals: 1, persistence_effects: 4, 'no_row:declarePersistence': 6, 'unmapped:insertFactPurge': 1 };
  const MIXED_LINES = [
    'chunks: sampled 3 (content_chunks 3)',
    'tags: sampled 1 (tags 1)',
    'aliases: not sampled',
    'timeline entries: sampled 2 (timeline_entries 2)',
    'takes: not sampled',
    'facts: not sampled',
    'fact withdrawals: not sampled',
    'open loops: not sampled',
    'sources: not sampled',
    'owner-only marks: not sampled',
    'decide store: sampled 3 (decide_state 2, decide_spend 1)',
    'side tables: sampled 4 (wanted_links 3, page_retrievals 1)',
    'process bookkeeping: sampled 4 (persistence_effects 4)',
    'no row written: sampled 6 (no_row:declarePersistence 6)',
    'other write families sampled: pages:updateSlug 4, pages:softDeletePage 1, raw_sql 2, other 5, unmapped:insertFactPurge 1',
    NOT_VERIFIED,
    NAMED_LOSS,
    TABLE_LOSS,
  ];

  test('some families sampled and some not give exactly these lines, in the JSON row and in the text report', async () => {
    const row = ((await plan(sampled(MIXED), true)) as { criteria: Array<Record<string, unknown>> }).criteria.find(c => c.n === 5)!;
    expect(row.lines).toEqual(MIXED_LINES);
    const text = (await plan(sampled(MIXED), false)) as string;
    expect(text).toContain(`\n${MIXED_LINES.map(l => `       ${l}`).join('\n')}\n`);
  });

  test('forget\'s raw fact withdrawal insert lands in fact_withdrawals, and the fact withdrawals line reads that family', async () => {
    // The statement src/core/facts/withdrawal.ts runs for forget, as the shadow samples it.
    expect(writeFamily('executeRaw', ['INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash,withdrawn_at) VALUES ($1,$2,$4,gbrain_fact_fingerprint($3),now()) ON CONFLICT DO NOTHING RETURNING fact_hash'])).toBe('fact_withdrawals');
    const row = ((await plan(sampled({ fact_withdrawals: 2, 'pages:updateSlug': 4 }), true)) as { criteria: Array<Record<string, unknown>> }).criteria.find(c => c.n === 5)!;
    const lines = row.lines as string[];
    expect(lines).toContain('fact withdrawals: sampled 2 (fact_withdrawals 2)'); // was "not sampled separately (counted under pages:updateSlug 4)"
    expect(lines).toContain('other write families sampled: pages:updateSlug 4'); // a slug change is a page write, on its own key
  });

  test('with nothing sampled every named type reads not sampled and the other line reads none', async () => {
    const row = ((await plan(sampled({}), true)) as { criteria: Array<Record<string, unknown>> }).criteria.find(c => c.n === 5)!;
    expect(row.lines).toEqual([
      'chunks: not sampled', 'tags: not sampled', 'aliases: not sampled', 'timeline entries: not sampled', 'takes: not sampled', 'facts: not sampled',
      'fact withdrawals: not sampled',
      'open loops: not sampled', 'sources: not sampled', 'owner-only marks: not sampled', 'decide store: not sampled',
      'side tables: not sampled', 'process bookkeeping: not sampled', 'no row written: not sampled',
      'other write families sampled: none', NOT_VERIFIED, NAMED_LOSS, TABLE_LOSS,
    ]);
  });

  test('the JSON row only gains lines: the old keys and the old sentence are unchanged, and only criterion 1 also has lines', async () => {
    const doc = (await plan(sampled(MIXED), true)) as { criteria: Array<Record<string, unknown>> };
    const row = doc.criteria.find(c => c.n === 5)!;
    expect(Object.keys(row).sort()).toEqual(['detail', 'gating', 'lines', 'n', 'name', 'state']);
    expect(row.state).toBe('fail');
    expect(String(row.detail).endsWith(WRITE_COVERAGE_NAMED)).toBe(true);
    expect(String(row.detail)).toContain('sampled so far: content_chunks 3, tags 1, decide_state 2, decide_spend 1, pages:updateSlug 4, pages:softDeletePage 1, raw_sql 2, other 5, timeline_entries 2, wanted_links 3, page_retrievals 1, persistence_effects 4, no_row:declarePersistence 6, unmapped:insertFactPurge 1');
    expect(String(row.detail)).not.toContain('Named loss');
    expect(doc.criteria.filter(c => c.n !== 1 && c.n !== 5 && 'lines' in c)).toEqual([]);
    expect(doc.criteria.find(c => c.n === 1)!.lines).toEqual([expect.stringMatching(/^minimum in force: /)]);
  });

  test('the sentence, the guide and the named loss are pinned', () => {
    expect(WRITE_COVERAGE_NAMED).toBe('Criterion 5 covers the pilot page and link writes (putPage, deletePage, addLink, addLinksBatch, removeLink, refreshPageBody, setEmotionalWeightBatch, removeLinksByPagesAndSource, markPagesExtractedBatch, markPagesAttendanceBlocked, setPageEmbeddingSignature) only (#10350, #10360, #10382, #10390). These write types are not compared and get named lines in the swap report: chunks, tags, aliases, timeline entries, takes, facts, fact withdrawals, open loops, sources, owner-only marks and the decide store.');
    const guide = readFileSync(join(import.meta.dir, '..', 'docs', 'guides', 'engine-swap.md'), 'utf8');
    expect(guide).toContain(WRITE_COVERAGE_NAMED);
    expect(guide).toContain(NAMED_LOSS);
    expect(WRITE_NOT_VERIFIED).toBe(NOT_VERIFIED);
    expect(WRITE_TABLE_LOSS).toBe(TABLE_LOSS);
    expect(guide).toContain(TABLE_LOSS);
    expect(guide).toContain('The next line says `named, not verified`');
  });

  test('the table loss names exactly the tables the side and bookkeeping lines read, plus the named types raw writes reach', () => {
    const named = TABLE_LOSS.match(/\b[a-z]+(?:_[a-z]+)+\b/g)!.filter(t => !['raw_sql', 'no_row'].includes(t));
    expect(new Set(named)).toEqual(new Set(['timeline_entries', 'takes', 'fact_withdrawals', 'sources', ...WRITE_SIDE_TABLES, ...WRITE_BOOKKEEPING_TABLES].filter(t => t.includes('_'))));
    expect(TABLE_LOSS).toContain('timeline_entries, takes, fact_withdrawals and sources');
    expect(WRITE_SIDE_TABLES.filter(t => WRITE_BOOKKEEPING_TABLES.includes(t))).toEqual([]);
  });

  test('classifying raw_sql and unmapped samples moves no comparable count: state, the bar part of the detail and the bar are unchanged', async () => {
    // Run A on PG17 (575 comparable, 2,559 raw and 4,263 unmapped samples): the same totals, before and after naming them.
    const before = { raw_sql: 2559, unmapped: 4263 };
    const named: Record<string, number> = { timeline_entries: 600, takes: 200, wanted_links: 400, sources: 6, persistence_effects: 1000, persistence_requests: 752, persistence_counters: 685,
      page_retrievals: 60, 'no_row:declarePersistence': 1773, 'no_row:lockEffectGuard': 600, 'pages:sealImportedPage': 200, 'unmapped:insertFactPurge': 1 };
    const after = { ...named, raw_sql: 2559 + 4263 - Object.values(named).reduce((a, b) => a + b, 0) };
    expect(after.raw_sql).toBeGreaterThan(0);
    const doc = (byFamily: Record<string, number>) => ({
      write_comparisons: { state: 'measured', sample_rate: 1, comparable: 575, unexplained_difference: 0, uncomparable: 0, capability_missing: 6822, capability_missing_by_family: byFamily },
    }) as unknown as ShadowStatus;
    const rows = await Promise.all([before, after].map(async b => ((await plan(doc(b), true)) as { criteria: Array<Record<string, unknown>> }).criteria.find(c => c.n === 5)!));
    for (const row of rows) {
      expect(row.state).toBe('fail');
      expect(String(row.detail).startsWith('575 of 1000 comparable write comparisons; ')).toBe(true);
      // Only the not-verified line speaks of the comparable count or the bar, and it says none of these counts toward them.
      expect((row.lines as string[]).filter(l => /comparable|write bar|toward/.test(l))).toEqual([NOT_VERIFIED]);
    }
    expect(rows[0]!.gating).toEqual(rows[1]!.gating);
  });

  test('the named loss names every page and link write that is not a pilot write, and no other', () => {
    // The set the code counts as capability_missing under pages:<op> or links:<op>: the family writeFamily gives each non-pilot WRITE_MAP member.
    const fromCode = Object.keys(WRITE_MAP).filter(op => !PILOT_WRITES.has(op)).map(op => writeFamily(op)).filter(f => /^(pages|links):/.test(f));
    // A typed member outside the map whose statements write pages is named the same way (sealImportedPage).
    fromCode.push(writeFamily('sealImportedPage', sampledStatements('sealImportedPage', [])));
    expect(fromCode.length).toBe(20); // the 25 non-pilot members on master, less the six now compared, plus fillProvenAttribution (the attribution fill, now a typed member)
    const guide = readFileSync(join(import.meta.dir, '..', 'docs', 'guides', 'engine-swap.md'), 'utf8');
    // WRITE_COVERAGE_LOSS is the evaluated string, so the guide holds the same text with no source escape.
    // The guide mentions pages:updateSlug elsewhere (the fact withdrawals key), so read only its named-loss paragraph.
    const guideLoss = guide.slice(guide.indexOf('Named loss:')).split('\n')[0]!;
    expect(guideLoss).toBe(WRITE_COVERAGE_LOSS);
    for (const text of [WRITE_COVERAGE_LOSS, guideLoss]) {
      const named = text.match(/\b(?:pages|links):[A-Za-z]\w*/g) ?? [];
      expect(named.length).toBe(fromCode.length);
      expect(new Set(named)).toEqual(new Set(fromCode));
    }
    // The sentence names exactly the five pilot writes.
    const pilot = /the pilot page and link writes \(([^)]*)\) only/.exec(WRITE_COVERAGE_NAMED)![1]!.split(', ');
    expect(new Set(pilot)).toEqual(new Set(PILOT_WRITES));
    expect(WRITE_COVERAGE_NAMED).not.toContain('covers page and link writes only');
  });

  test('the short coverage sentence says the pilot writes, in the report, the status line, the guide and engines-internals.md', () => {
    expect(WRITE_COVERAGE_LIMIT).toBe('a criterion 5 pass covers the pilot page and link writes only');
    const docs = ['docs/guides/engine-swap.md', 'docs/reference/engines-internals.md', 'llms-full.txt'].map(f => readFileSync(join(import.meta.dir, '..', f), 'utf8'));
    expect(docs[0]).toContain(`**A criterion 5 pass covers the pilot page and link writes only.**`);
    expect(docs[0]).toContain('so a criterion 5 pass still covers the pilot page and link writes only');
    expect(docs[1]).toContain('`write_comparisons` (the pilot page and link writes only;');
    expect(docs[1]).toContain('write comparisons cover the pilot page and link writes only');
    for (const doc of docs) expect(doc).not.toMatch(/(?:covers?|\() ?page and link writes only/);
  });

  test('every write family a non-pilot write is counted under is named, a pages or links key, or on the other line', () => {
    const named = new Set(['content_chunks', 'tags', 'page_aliases', 'timeline_entries', 'takes', 'facts', 'open_loops', 'sources', 'owner_only_marks',
      'decide_state', 'decide_spend', 'decision_receipts', 'decide_calibrations', 'decide_proposals', 'decide_review_proposals', 'decide_review_queue', 'decide_sweep_deferred']);
    // The other line carries these, so the lines name them as sampled and no count is dropped.
    // The side tables and bookkeeping lines carry these.
    const grouped = new Set([...WRITE_SIDE_TABLES, ...WRITE_BOOKKEEPING_TABLES]);
    // take_horizons: upsertTakeHorizon and deleteTakeHorizon, which replaced the raw horizon writes that master counted under the same key on this line.
    const other = new Set(['raw_sql', 'unmapped', 'other', 'config', 'entity_identities', 'raw_data', 'files', 'page_versions', 'synthesis_evidence', 'code_edges_chunk', 'take_horizons',
      // The trunk's chronicle ledger row (upsertChronicleRow, src/shadow/write-map.ts) is a non-pilot write counted on the other line.
      'chronicle_page_state',
      // The guest-source record, guest marks and trust allow rules (src/shadow/write-map.ts) are non-pilot writes counted on the other line.
      'guest_sources', 'guest_marks', 'trust_allow_rules',
      // remove_link's manual transition cleanup (removeManualLinkTransitions, src/shadow/write-map.ts) writes link_transitions only: a side table, on the side tables line.
      // The guest promotion link (linkGuestPromotion, src/shadow/write-map.ts) is a non-pilot write counted on the other line.
      'guest_promotions',
      // A consumer's worktree heartbeat stamp (stampWorktreeHeartbeats, src/shadow/write-map.ts) is counted on the other line, as its raw statement was.
      'persistence_worktrees',
      // The link relationship-state writes (writeLinkRelationshipState and the link temporal writers, src/shadow/write-map.ts) are counted on the other line.
      'link_relationships']);
    const stray = Object.keys(WRITE_MAP).filter(op => !PILOT_WRITES.has(op)).map(op => writeFamily(op))
      .filter(f => !named.has(f) && !grouped.has(f) && !other.has(f) && !/^(pages|links):[A-Za-z]+$/.test(f));
    expect(stray).toEqual([]);
    // No named type is also on the other line, and no write-map member lands in fact_withdrawals (only forget's raw insert does).
    expect([...other].filter(f => named.has(f) || grouped.has(f))).toEqual([]);
    expect([...grouped].filter(f => named.has(f))).toEqual([]);
    expect(Object.keys(WRITE_MAP).map(op => writeFamily(op))).not.toContain('fact_withdrawals');
  });

  // Master's attribution backfill wrote each phase with one raw UPDATE (src/core/repair/attribution-backfill.ts fillBatch at 1cbb948a85;
  // the proof subquery is shortened here, the sampler reads only the first table a statement writes). Each phase was counted
  // under its own table. The typed member that replaced it takes the table as its first argument and must count the same way.
  test('the attribution fill counts each phase on the line the raw backfill counted it on', async () => {
    const proven = 'SELECT target_id, (array_agg(request_id))[1] AS request_id FROM (SELECT t.id AS target_id FROM x t) proof GROUP BY target_id HAVING count(*) = 1';
    const masterUpdate = (table: string, cols: [string, string, string]) =>
      `UPDATE ${table} t SET ${cols[0]} = c.request_id::uuid, ${cols[1]} = c.principal_kind, ${cols[2]} = c.principal_id FROM (${proven}) c WHERE t.id = c.target_id AND t.${cols[0]} IS NULL AND t.${cols[1]} IS NULL RETURNING t.id`;
    const phases = [
      ['pages', ['revision_write_request_id', 'revision_principal_kind', 'revision_principal_id'], 2],
      ['page_versions', ['write_request_id', 'write_principal_kind', 'write_principal_id'], 3],
      ['facts', ['write_request_id', 'write_principal_kind', 'write_principal_id'], 4],
    ] as const;
    const familiesOf = async (calls: Array<[string, unknown[]]>) => {
      const byFamily: Record<string, number> = {};
      const sampler = createWriteSampler({ rate: 1, active: () => true, send: (line: string) => { const f = (JSON.parse(line) as { family: string }).family; byFamily[f] = (byFamily[f] ?? 0) + 1; return true; } });
      for (const [name, args] of calls) await (sampler.wrap(name, async () => [], { engine: {} as never, inTransaction: false, mayWrite: () => true }) as (...a: unknown[]) => Promise<unknown>)(...args);
      return byFamily;
    };
    const master = await familiesOf(phases.flatMap(([table, cols, n]) => Array.from({ length: n }, (): [string, unknown[]] => ['executeRaw', [masterUpdate(table, [...cols]), [['default'], 1, 10]]])));
    const typed = await familiesOf(phases.flatMap(([table, , n]) => Array.from({ length: n }, (): [string, unknown[]] => ['fillProvenAttribution', [table, ['default'], 1, 10]])));
    expect(master).toEqual({ 'pages:executeRaw': 2, page_versions: 3, facts: 4 });
    expect(typed).toEqual({ 'pages:fillProvenAttribution': 2, page_versions: 3, facts: 4 });
    const lines = async (byFamily: Record<string, number>) => ((await plan(sampled(byFamily), true)) as { criteria: Array<Record<string, unknown>> }).criteria.find(c => c.n === 5)!.lines as string[];
    const [was, now] = [await lines(master), await lines(typed)];
    expect(was).toContain('facts: sampled 4 (facts 4)');
    expect(now).toContain('facts: sampled 4 (facts 4)');
    expect(was).toContain('other write families sampled: pages:executeRaw 2, page_versions 3');
    expect(now).toContain('other write families sampled: pages:fillProvenAttribution 2, page_versions 3');
    // Every line counts the same as master's; only the page phase's key names the member instead of executeRaw.
    expect(now).toEqual(was.map(l => l.replace('pages:executeRaw', 'pages:fillProvenAttribution')));
  });

  // Every sampled write outside the pilot can name its own family (each table it writes, no_row:, unmapped:, pages: and links: per
  // member), so the tally caps the families no line names at 128. A family a line above names keeps its own key past that cap: folded
  // into other, its line would read "not sampled" for writes that were sampled.
  test.each([1, 2])('after 129 unnamed families, a fact_withdrawals sample prints on its own line (saved in %i batches)', async (batches) => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-swap-families-'));
    try {
      const { tally, counts } = tallyOn(dir);
      for (let i = 0; i < 129; i++) tally.note('capability_missing', `unnamed_${i}`, 1);
      if (batches === 2) expect(tally.save()).toBe(true);
      tally.note('capability_missing', 'fact_withdrawals', 3);
      tally.note('capability_missing', 'wanted_links', 2);
      tally.note('capability_missing', 'unnamed_late', 1);
      expect(tally.save()).toBe(true);
      const saved = counts();
      expect([saved.comparable, saved.unexplained_difference, saved.uncomparable, saved.capability_missing]).toEqual([0, 0, 0, 135]);
      const byFamily = saved.capability_missing_by_family;
      expect(byFamily.fact_withdrawals).toBe(3); // was undefined: it folded into other
      expect(byFamily.wanted_links).toBe(2);
      // The cap still bounds the unnamed families: unnamed_0 to unnamed_127 keep their keys, unnamed_128 and unnamed_late fold into other.
      expect(byFamily.other).toBe(2);
      expect(Object.keys(byFamily)).toHaveLength(131);
      const row = ((await plan(sampled(byFamily), true)) as { criteria: Array<Record<string, unknown>> }).criteria.find(c => c.n === 5)!;
      const lines = row.lines as string[];
      expect(lines).toContain('fact withdrawals: sampled 3 (fact_withdrawals 3)'); // was "fact withdrawals: not sampled"
      expect(lines).toContain('side tables: sampled 2 (wanted_links 2)');
      const otherLine = lines.find(l => l.startsWith('other write families sampled: '))!;
      expect(otherLine).not.toContain('fact_withdrawals');
      expect(otherLine).toContain('other 2');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test.each([1, 2])('after 129 unnamed families, every key a report line names keeps its own count (saved in %i batches)', async (batches) => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-swap-families-'));
    try {
      const { tally, counts } = tallyOn(dir);
      for (let i = 0; i < 129; i++) tally.note('capability_missing', `unnamed_${i}`, 1);
      if (batches === 2) expect(tally.save()).toBe(true);
      const kept: Array<[string, number]> = [
        ['raw_sql', 1], ['no_row:declarePersistence', 2], ['unmapped:renewEffectClaim', 3], ['pages:sealImportedPage', 4], ['links:replaceDerivedLinks', 5],
        ['wanted_links', 6], ['persistence_effects', 7], ['pipe_unflushed_nonqualifying', 8],
      ];
      for (const [key, n] of kept) tally.note('capability_missing', key, n);
      tally.note('capability_missing', 'unmapped:notAMember', 1); // a member no engine has: still bounded by the cap
      tally.note('capability_missing', 'unnamed_late', 1);
      expect(tally.save()).toBe(true);
      const saved = counts();
      // Nothing moves toward the write bar: every one of these is capability_missing.
      expect([saved.comparable, saved.unexplained_difference, saved.uncomparable, saved.capability_missing]).toEqual([0, 0, 0, 167]);
      const byFamily = saved.capability_missing_by_family;
      for (const [key, n] of kept) expect([key, byFamily[key]]).toEqual([key, n]); // no_row:declarePersistence was undefined: it folded into other
      expect(byFamily['unmapped:notAMember']).toBeUndefined();
      expect(byFamily.other).toBe(3); // unnamed_128, unmapped:notAMember and unnamed_late
      expect(Object.keys(byFamily)).toHaveLength(137);
      const row = ((await plan(sampled(byFamily), true)) as { criteria: Array<Record<string, unknown>> }).criteria.find(c => c.n === 5)!;
      const lines = row.lines as string[];
      expect(lines).toContain('no row written: sampled 2 (no_row:declarePersistence 2)'); // was "no row written: not sampled"
      expect(lines).toContain('side tables: sampled 6 (wanted_links 6)');
      expect(lines).toContain('process bookkeeping: sampled 7 (persistence_effects 7)');
      const otherLine = lines.find(l => l.startsWith('other write families sampled: '))!;
      for (const key of ['raw_sql 1', 'unmapped:renewEffectClaim 3', 'pages:sealImportedPage 4', 'links:replaceDerivedLinks 5', 'pipe_unflushed_nonqualifying 8', 'other 3']) expect(otherLine).toContain(key);
      expect(otherLine).not.toContain('notAMember');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('A1: the swap check waits a bounded 60 s for a moment when every sample is settled', () => {
  const BUSY = 'brain busy: no 60 s lull with all samples settled; retry when idle';
  const doc = (unresolved: number) => ({
    write_comparisons: { state: unresolved ? 'capability_missing' : 'measured', sample_rate: 1, comparable: 5000, unexplained_difference: 0, uncomparable: 0, capability_missing: 0, ...(unresolved ? { unresolved_replays: unresolved } : {}),
      // The write bar's call history (write-bar.ts), which criterion 5 needs on the trunk (06a7470ab9); empty, so the bar is its floor.
      qualifying_writes: { by_day: {}, first_seen: null } },
  }) as unknown as ShadowStatus;
  /** A clock the fake sleep advances: the wait costs no real time. */
  function clockRig() { let t = 1_000_000; const sleeps: number[] = []; return { sleeps, clock: () => t, sleep: async (ms: number) => { sleeps.push(ms); t += ms; } }; }
  const crit5 = (stdout: string) => (JSON.parse(stdout) as { criteria: Array<{ n: number; state: string; detail: string }> }).criteria.find((c) => c.n === 5)!;

  test('a brain that is never settled for 60 s refuses criterion 5 with exactly "brain busy: no 60 s lull with all samples settled; retry when idle", after waiting 60 s and no longer', async () => {
    const rig = clockRig(); let reads = 0;
    const r = await run(['--to', 'rust', '--plan', '--json'], { readShadowStatus: async () => { reads++; return doc(2); }, clock: rig.clock, sleep: rig.sleep });
    const c = crit5(r.stdout);
    expect(c.state).toBe('missing');
    expect(c.detail.startsWith(BUSY)).toBe(true); // verbatim
    expect(c.detail).toContain('the child keeps up only below ~19 samples/s on this VM'); // the limit is named in the report
    expect(rig.sleeps.reduce((a, b) => a + b, 0)).toBe(60_000); // a constant 60 s, not a setting
    expect(reads).toBe(61);
  });

  test('a brain with a lull passes on its first settled read: it stops waiting at once and reads criterion 5 from that read', async () => {
    const rig = clockRig(); let reads = 0;
    const r = await run(['--to', 'rust', '--plan', '--json'], { readShadowStatus: async () => doc(++reads < 3 ? 1 : 0), clock: rig.clock, sleep: rig.sleep });
    const c = crit5(r.stdout);
    expect(reads).toBe(3); // the first read with nothing unsettled
    expect(rig.sleeps).toHaveLength(2);
    expect(c.detail).not.toContain('brain busy');
    expect(c.state).toBe('pass');
  });

  test('a settled status, or no shadow at all, is read once and never waits', async () => {
    const rig = clockRig(); let reads = 0;
    await run(['--to', 'rust', '--plan', '--json'], { readShadowStatus: async () => { reads++; return doc(0); }, clock: rig.clock, sleep: rig.sleep });
    expect([reads, rig.sleeps.length]).toEqual([1, 0]);
    await run(['--to', 'rust', '--plan', '--json'], { readShadowStatus: async () => null, clock: rig.clock, sleep: rig.sleep });
    expect(rig.sleeps.length).toBe(0);
  });
});
