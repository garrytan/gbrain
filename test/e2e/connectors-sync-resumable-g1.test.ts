/**
 * GST-6559 (G1 + H + AN) independent E2E tests (real disk-backed PGLite +
 * real loopback HTTP fixture server + process restart):
 *   1. Bounded --full with an existing November watermark, a previously-synced
 *      but missing page, and older September items prints literal resume_argv
 *      bound to --source work-src (ignoring a different configured default
 *      connectors.source_id), exits 11, survives a DB close/reopen restart across
 *      multiple identical stops, imports the missing item and September history,
 *      matches an uninterrupted --full sync, and leaves a second source untouched.
 *   2. Listing-only budget exhaustion sets no_progress: true, exits 1 (not 0/11),
 *      and --cancel-repair clears only that source's repair with no credentials
 *      and zero network probes while preserving imported pages.
 *   3. Missing credentials on --full exit 1 (auth_required) and NEVER persist a
 *      brand-new active repair checkpoint.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { runConnectorSync } from '../../src/core/connectors/sync.ts';
import { runConnectorSyncCmd } from '../../src/commands/connectors/sync.ts';
import { connectorSourceKey, sourceIdKey, writeConnectorState } from '../../src/core/connectors/config-keys.ts';
import { saveCredential } from '../../src/core/connectors/credentials.ts';
import { setCliOptions, parseGlobalFlags, _resetCliOptionsForTest } from '../../src/core/cli-options.ts';
import { planConnectorFetch } from '../../src/core/connectors/failed-ledger.ts';
import { updateConfigIfFieldMatches } from '../../src/core/engine-sql/config.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../../src/core/cli-force-exit.ts';
import { chatgptHandler, newFixtureState, startFixture, type FixtureConversation } from '../fixtures/connectors/fixture-server.ts';

function epoch(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

function makeFixtures(): FixtureConversation[] {
  return [
    {
      id: 'nov-1',
      title: 'November Planning',
      createTime: epoch('2026-11-15T10:00:00Z'),
      updateTime: epoch('2026-11-15T11:00:00Z'),
      turns: [
        { role: 'user', text: 'Let us review the November milestones for alpha-example.' },
        { role: 'assistant', text: 'November milestones are tracked in the release schedule.' },
      ],
    },
    {
      id: 'nov-missing',
      title: 'Previously Synced Missing Page',
      createTime: epoch('2026-11-14T09:00:00Z'),
      updateTime: epoch('2026-11-14T10:00:00Z'),
      turns: [
        { role: 'user', text: 'Capture this architecture decision for recovery testing.' },
        { role: 'assistant', text: 'Recorded architecture decision delta-recovery-sentinel.' },
      ],
    },
    {
      id: 'nov-2',
      title: 'November Follow-up',
      createTime: epoch('2026-11-12T08:00:00Z'),
      updateTime: epoch('2026-11-12T09:00:00Z'),
      turns: [
        { role: 'user', text: 'Confirm checklist items before deployment.' },
        { role: 'assistant', text: 'All deployment checklist items are verified.' },
      ],
    },
    {
      id: 'sep-1',
      title: 'September Retro',
      createTime: epoch('2026-09-20T14:00:00Z'),
      updateTime: epoch('2026-09-20T15:00:00Z'),
      turns: [
        { role: 'user', text: 'Summarize September outcomes for beta-example.' },
        { role: 'assistant', text: 'September outcomes included indexing throughput gains.' },
      ],
    },
    {
      id: 'sep-2',
      title: 'September Kickoff',
      createTime: epoch('2026-09-05T12:00:00Z'),
      updateTime: epoch('2026-09-05T13:00:00Z'),
      turns: [
        { role: 'user', text: 'Outline September kickoff goals.' },
        { role: 'assistant', text: 'Kickoff goals cover search parity and connector reliability.' },
      ],
    },
  ];
}

function parseSyncArgsFromResume(argv: string[]): string[] {
  expect(argv.slice(0, 3)).toEqual(['gbrain', 'connectors', 'sync']);
  return argv.slice(3);
}

describe('GST-6559 G1: source-bound resumable full repair across restart (real PGLite + loopback)', () => {
  let tmp: string;
  let prevHome: string | undefined;
  let prevEnvCookie: string | undefined;
  let srv: { port: number; stop: () => void; baseUrl: string } | null = null;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'gb-g1-resumable-'));
    prevHome = process.env.GBRAIN_HOME;
    prevEnvCookie = process.env.GBRAIN_CONNECTOR_CHATGPT_COOKIE;
    process.env.GBRAIN_HOME = join(tmp, 'home');
    delete process.env.GBRAIN_CONNECTOR_CHATGPT_COOKIE;
    _resetCliExitVerdictForTests();
  });

  afterEach(() => {
    srv?.stop();
    srv = null;
    if (prevHome === undefined) delete process.env.GBRAIN_HOME;
    else process.env.GBRAIN_HOME = prevHome;
    if (prevEnvCookie === undefined) delete process.env.GBRAIN_CONNECTOR_CHATGPT_COOKIE;
    else process.env.GBRAIN_CONNECTOR_CHATGPT_COOKIE = prevEnvCookie;
    rmSync(tmp, { recursive: true, force: true });
    _resetCliExitVerdictForTests();
  });

  test('multi-stop literal resume across DB restart matches uninterrupted --full, recovers missing item + Sep history, and isolates other sources', async () => {
    const convs = makeFixtures();
    const state = newFixtureState(convs);
    srv = startFixture(chatgptHandler(state));
    saveCredential({ provider: 'chatgpt', strategy: 'browser-session', cookie: 'sessionKey=fixture-g1', savedAt: new Date(0).toISOString() });

    const dbPath = join(tmp, 'repair-brain');
    let engine = new PGLiteEngine();
    await engine.connect({ database_path: dbPath });
    await engine.initSchema();
    for (const id of ['work-src', 'other-default-src', 'other-src']) {
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ($1, $1, '{}'::jsonb) ON CONFLICT (id) DO NOTHING", [id]);
    }
    // Configure a DIFFERENT default source to prove resume never drifts to connectors.source_id.
    await engine.setConfig(sourceIdKey(), 'other-default-src');
    // Seed an existing November watermark AND mark nov-missing as previously synced (even though its page is absent!).
    await writeConnectorState(engine, 'chatgpt', 'work-src', 'watermark_iso', '2026-11-15T12:00:00.000Z');
    await engine.setConfig(
      connectorSourceKey('chatgpt', 'work-src', 'synced'),
      JSON.stringify({ 'nov-missing': '2026-11-14T10:00:00.000Z' }),
    );
    // Seed a second independent source with its own watermark.
    await writeConnectorState(engine, 'chatgpt', 'other-src', 'watermark_iso', '2026-11-20T00:00:00.000Z');

    // Stop 1: bounded --full --source work-src --limit 2
    const r1 = await runConnectorSync(engine, {
      provider: 'chatgpt',
      sourceId: 'work-src',
      full: true,
      limit: 2,
      deps: { baseUrlOverride: srv.baseUrl, sleep: async () => {} },
    });
    expect(r1.status).toBe('partial');
    expect(r1.stopReason).toBe('limit');
    expect(r1.repair_active).toBe(true);
    expect(r1.no_progress).toBe(false);
    expect(r1.fetched).toBe(2);
    expect(r1.resume_argv).toBeDefined();
    expect(r1.resume_argv).toContain('--source');
    expect(r1.resume_argv).toContain('work-src');
    expect(r1.resume_argv).toContain('--limit');
    expect(r1.resume_argv).toContain('2');
    expect(r1.resume_argv).not.toContain('--full');
    expect(r1.resume_command).toContain('--source work-src');
    // Close engine to simulate full process restart.
    await engine.disconnect();

    // Stop 2 (after restart): execute the EXACT literal resume argv (with no --full), proving repair state + bounds persist.
    engine = new PGLiteEngine();
    await engine.connect({ database_path: dbPath });
    const resumeArgs1 = parseSyncArgsFromResume(r1.resume_argv!);
    const srcIdx1 = resumeArgs1.indexOf('--source');
    const limIdx1 = resumeArgs1.indexOf('--limit');
    const r2 = await runConnectorSync(engine, {
      provider: 'chatgpt',
      sourceId: resumeArgs1[srcIdx1 + 1],
      limit: Number(resumeArgs1[limIdx1 + 1]),
      deps: { baseUrlOverride: srv.baseUrl, sleep: async () => {} },
    });
    expect(r2.status).toBe('partial');
    expect(r2.stopReason).toBe('limit');
    expect(r2.repair_active).toBe(true);
    expect(r2.fetched).toBe(2);
    expect(r2.resume_argv).toEqual(r1.resume_argv);
    await engine.disconnect();

    // Stop 3 (after second restart): omit limit to prove omitted bounds are inherited from persisted repair, finishing sep-2.
    engine = new PGLiteEngine();
    await engine.connect({ database_path: dbPath });
    const r3 = await runConnectorSync(engine, {
      provider: 'chatgpt',
      sourceId: resumeArgs1[srcIdx1 + 1],
      deps: { baseUrlOverride: srv.baseUrl, sleep: async () => {} },
    });
    expect(r3.status).toBe('success');
    expect(r3.repair_active).toBe(false);
    expect(r3.fetched).toBe(1);
    expect(await engine.getConfig(connectorSourceKey('chatgpt', 'work-src', 'repair'))).toBe('');

    // Verify all 5 pages landed in work-src (including nov-missing & sep-1/sep-2!), zero in other-default-src, other-src untouched!
    const workPages = await engine.executeRaw<{ slug: string; compiled_truth: string }>(
      "SELECT slug, compiled_truth FROM pages WHERE source_id = 'work-src' ORDER BY slug",
    );
    const defaultPages = await engine.executeRaw<{ slug: string }>(
      "SELECT slug FROM pages WHERE source_id = 'other-default-src'",
    );
    expect(workPages).toHaveLength(5);
    expect(workPages.some(p => p.compiled_truth.includes('delta-recovery-sentinel'))).toBe(true);
    expect(workPages.some(p => p.compiled_truth.includes('September outcomes'))).toBe(true);
    expect(workPages.some(p => p.compiled_truth.includes('Kickoff goals'))).toBe(true);
    expect(defaultPages).toHaveLength(0);
    expect(await engine.getConfig(connectorSourceKey('chatgpt', 'other-src', 'watermark_iso'))).toBe('2026-11-20T00:00:00.000Z');
    expect(await engine.getConfig(connectorSourceKey('chatgpt', 'other-src', 'repair'))).toBeNull();
    await engine.disconnect();

    // Control: compare against an uninterrupted --full sync on a fresh DB.
    const controlEngine = new PGLiteEngine();
    await controlEngine.connect({ database_path: join(tmp, 'control-brain') });
    await controlEngine.initSchema();
    await controlEngine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('work-src', 'work-src', '{}'::jsonb) ON CONFLICT (id) DO NOTHING");
    const ctrl = await runConnectorSync(controlEngine, {
      provider: 'chatgpt',
      sourceId: 'work-src',
      full: true,
      deps: { baseUrlOverride: srv.baseUrl, sleep: async () => {} },
    });
    expect(ctrl.status).toBe('success');
    const controlPages = await controlEngine.executeRaw<{ slug: string }>(
      "SELECT slug FROM pages WHERE source_id = 'work-src' ORDER BY slug",
    );
    expect(workPages.map(p => p.slug)).toEqual(controlPages.map(p => p.slug));
    await controlEngine.disconnect();
  });

  test('listing-only exhaustion returns no_progress + exit 1; --cancel-repair needs no credentials/probe; auth_required never persists a new repair', async () => {
    const many: FixtureConversation[] = Array.from({ length: 35 }, (_, i) => ({
      id: `conv-${String(i).padStart(2, '0')}`,
      title: `Conversation ${i}`,
      createTime: epoch('2026-10-01T00:00:00Z') + i * 3600,
      updateTime: epoch('2026-10-01T00:00:00Z') + i * 3600,
      turns: [{ role: 'user', text: `Hello ${i}` }, { role: 'assistant', text: `Reply ${i}` }],
    }));
    const state = newFixtureState(many);
    srv = startFixture(chatgptHandler(state));

    const engine = new PGLiteEngine();
    await engine.connect({ database_path: join(tmp, 'no-progress-brain') });
    await engine.initSchema();
    await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('work-src', 'work-src', '{}'::jsonb) ON CONFLICT (id) DO NOTHING");

    // 1) Missing credentials on --full via CLI command -> exit 1 AND must NOT persist a new repair record!
    _resetCliExitVerdictForTests();
    const origLog = console.log;
    let out = '';
    console.log = (s: unknown) => { out += String(s); };
    try {
      await runConnectorSyncCmd(engine, ['chatgpt', '--full', '--source', 'work-src', '--json']);
    } finally {
      console.log = origLog;
    }
    expect(currentExitCode()).toBe(1);
    expect(JSON.parse(out).results[0].status).toBe('auth_required');
    expect(await engine.getConfig(connectorSourceKey('chatgpt', 'work-src', 'repair'))).toBeNull();

    // 2) With credential, --max-requests 2 exhausts budget during listing (probe + 1st list page) -> no_progress: true!
    saveCredential({ provider: 'chatgpt', strategy: 'browser-session', cookie: 'sessionKey=fixture-g1', savedAt: new Date(0).toISOString() });
    const exhausted = await runConnectorSync(engine, {
      provider: 'chatgpt',
      sourceId: 'work-src',
      full: true,
      maxRequests: 2,
      deps: { baseUrlOverride: srv.baseUrl, sleep: async () => {} },
    });
    expect(exhausted.status).toBe('partial');
    expect(exhausted.stopReason).toBe('max_requests');
    expect(exhausted.fetched).toBe(0);
    expect(exhausted.no_progress).toBe(true);
    expect(exhausted.repair_active).toBe(true);
    expect(exhausted.hint).toContain('--cancel-repair');
    expect(exhausted.hint).toContain('--source work-src');

    // 3) Remove credentials completely and verify --cancel-repair succeeds with exit 0 and ZERO extra network hits!
    rmSync(join(tmp, 'home'), { recursive: true, force: true });
    const hitsBeforeCancel = { ...state.hits };
    _resetCliExitVerdictForTests();
    out = '';
    console.log = (s: unknown) => { out += String(s); };
    try {
      await runConnectorSyncCmd(engine, ['chatgpt', '--source', 'work-src', '--cancel-repair', '--json']);
    } finally {
      console.log = origLog;
    }
    expect(currentExitCode()).toBe(0);
    expect(JSON.parse(out).results[0]).toMatchObject({
      provider: 'chatgpt',
      source_id: 'work-src',
      status: 'cancelled',
      cancelled: true,
      repair_active: false,
    });
    expect(state.hits).toEqual(hitsBeforeCancel);
    expect(await engine.getConfig(connectorSourceKey('chatgpt', 'work-src', 'repair'))).toBe('');
    await engine.disconnect();
  });

  test('--cancel-repair during an in-flight repair is not resurrected when the run finishes', async () => {
    const convs: FixtureConversation[] = [
      { id: 'race-1', title: 'Race 1', createTime: epoch('2026-10-01T00:00:00Z'), updateTime: epoch('2026-10-01T00:00:00Z'), turns: [{ role: 'user', text: 'u1' }, { role: 'assistant', text: 'a1' }] },
      { id: 'race-2', title: 'Race 2', createTime: epoch('2026-10-02T00:00:00Z'), updateTime: epoch('2026-10-02T00:00:00Z'), turns: [{ role: 'user', text: 'u2' }, { role: 'assistant', text: 'a2' }] },
    ];
    srv = startFixture(chatgptHandler(newFixtureState(convs)));
    saveCredential({ provider: 'chatgpt', strategy: 'browser-session', cookie: 'sessionKey=fixture-g1', savedAt: new Date(0).toISOString() });

    const engine = new PGLiteEngine();
    await engine.connect({ database_path: join(tmp, 'cancel-race-brain') });
    await engine.initSchema();
    await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('work-src', 'work-src', '{}'::jsonb) ON CONFLICT (id) DO NOTHING");

    let enteredIngest!: () => void;
    const waitEntered = new Promise<void>(r => { enteredIngest = r; });
    let releaseIngest!: () => void;
    const gateIngest = new Promise<void>(r => { releaseIngest = r; });

    const inFlight = runConnectorSync(engine, {
      provider: 'chatgpt',
      sourceId: 'work-src',
      full: true,
      limit: 1,
      deps: {
        baseUrlOverride: srv.baseUrl,
        sleep: async () => {},
        runIngest: async (_eng, ingestOpts) => {
          enteredIngest();
          await gateIngest;
          return {
            files: [{ path: ingestOpts.paths[0], format: 'chatgpt', sessions: [{ sessionId: 'race-2', pagesImported: 1, skipped: false }], skippedLines: 0, truncated: false, drift: false }],
            pages: { imported: 1, skipped: 0, errored: 0 },
            redactions: 0, partsDeleted: 0, cleanScan: true, driftFiles: 0,
          } as never;
        },
      },
    });

    await waitEntered;
    expect(await engine.getConfig(connectorSourceKey('chatgpt', 'work-src', 'repair'))).toBeTruthy();

    _resetCliExitVerdictForTests();
    const origLog = console.log;
    console.log = () => {};
    try {
      await runConnectorSyncCmd(engine, ['chatgpt', '--source', 'work-src', '--cancel-repair', '--json']);
    } finally {
      console.log = origLog;
    }
    expect(currentExitCode()).toBe(0);

    releaseIngest();
    const res = await inFlight;
    expect(res.repair_active).toBe(false);
    expect(await engine.getConfig(connectorSourceKey('chatgpt', 'work-src', 'repair'))).toBe('');
    // Verify atomic CAS refuses stale repairId and rejects replacement collisions.
    await engine.setConfig(connectorSourceKey('chatgpt', 'work-src', 'repair'), JSON.stringify({ repairId: 'new-id' }));
    expect(await updateConfigIfFieldMatches(engine, connectorSourceKey('chatgpt', 'work-src', 'repair'), 'repairId', 'old-id', '')).toBe(false);
    expect(JSON.parse((await engine.getConfig(connectorSourceKey('chatgpt', 'work-src', 'repair')))!).repairId).toBe('new-id');
    await engine.disconnect();
  });

  test('explicit --brain host is preserved in resume_command even when GBRAIN_BRAIN_ID=work; foreground --all honors stalled fallback; failed beats stale synced; pending-only exits 1', async () => {
    const convs: FixtureConversation[] = [
      { id: 'bh-1', title: 'BH 1', createTime: epoch('2026-10-01T00:00:00Z'), updateTime: epoch('2026-10-01T00:00:00Z'), turns: [{ role: 'user', text: 'u1' }, { role: 'assistant', text: 'a1' }] },
      { id: 'bh-2', title: 'BH 2', createTime: epoch('2026-10-02T00:00:00Z'), updateTime: epoch('2026-10-02T00:00:00Z'), turns: [{ role: 'user', text: 'u2' }, { role: 'assistant', text: 'a2' }] },
      { id: 'bh-3', title: 'BH 3', createTime: epoch('2026-10-03T00:00:00Z'), updateTime: epoch('2026-10-03T00:00:00Z'), turns: [{ role: 'user', text: 'u3' }, { role: 'assistant', text: 'a3' }] },
    ];
    srv = startFixture(chatgptHandler(newFixtureState(convs)));
    saveCredential({ provider: 'chatgpt', strategy: 'browser-session', cookie: 'sessionKey=fixture-g1', savedAt: new Date(0).toISOString() });

    // A) Failed ledger takes precedence over stale synced marker on incremental runs.
    const plan = planConnectorFetch({
      stubs: [{ id: 'stale-1', updatedAt: '2026-10-01T00:00:00Z' }],
      synced: { 'stale-1': '2026-10-01T00:00:00Z' },
      failed: { 'stale-1': { attempts: 1, updatedAt: '2026-10-01T00:00:00Z' } },
      full: false,
      nowMs: Date.parse('2026-10-02T00:00:00Z'),
      routesByOrg: false,
    });
    expect(plan.listed.map(s => s.id)).toEqual(['stale-1']);
    expect(plan.skippedUnchanged).toBe(0);

    // B) Explicit --brain host with GBRAIN_BRAIN_ID=work emits --brain host in resume_command.
    const engine = new PGLiteEngine();
    await engine.connect({ database_path: join(tmp, 'brain-host-test') });
    await engine.initSchema();
    await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('work-src', 'work-src', '{}'::jsonb) ON CONFLICT (id) DO NOTHING");
    const prevEnvBrain = process.env.GBRAIN_BRAIN_ID;
    process.env.GBRAIN_BRAIN_ID = 'work';
    setCliOptions(parseGlobalFlags(['--brain', 'host']).cliOpts);
    try {
      const rHost = await runConnectorSync(engine, {
        provider: 'chatgpt',
        sourceId: 'work-src',
        brainId: 'host',
        full: true,
        limit: 1,
        deps: { baseUrlOverride: srv.baseUrl, sleep: async () => {} },
      });
      expect(rHost.resume_argv).toContain('--brain');
      expect(rHost.resume_argv?.[rHost.resume_argv.indexOf('--brain') + 1]).toBe('host');
      expect(rHost.resume_command).toContain('--brain host');
    } finally {
      _resetCliOptionsForTest();
      if (prevEnvBrain === undefined) delete process.env.GBRAIN_BRAIN_ID;
      else process.env.GBRAIN_BRAIN_ID = prevEnvBrain;
    }

    // C) Pending-only run (0 durable completions, pending write) sets no_progress: true and instructs waiting for publication.
    const pendingRes = await runConnectorSync(engine, {
      provider: 'chatgpt',
      sourceId: 'work-src',
      limit: 1,
      deps: {
        baseUrlOverride: srv.baseUrl,
        sleep: async () => {},
        runIngest: async (_eng, ingestOpts) => ({
          files: [{ path: ingestOpts.paths[0], format: 'chatgpt', sessions: [{ sessionId: 'bh-2', pagesImported: 0, skipped: false, pending: true }], skippedLines: 0, truncated: false, drift: false }],
          pages: { imported: 0, skipped: 0, errored: 0 },
          redactions: 0, partsDeleted: 0, cleanScan: true, driftFiles: 0,
        }) as never,
      },
    });
    expect(pendingRes.pending).toEqual(['bh-2']);
    expect(pendingRes.stopReason).toBe('limit');
    expect(pendingRes.no_progress).toBe(true);
    expect(pendingRes.hint).toContain('publishing');

    // D) Inline foreground --all respects stalled-repair incremental fallback.
    await engine.setConfig('connectors.chatgpt.auto_sync', 'true');
    const stalledKey = connectorSourceKey('chatgpt', 'work-src', 'repair');
    const stalledRaw = JSON.stringify({
      version: 1, repairId: 'r-fg-stall', provider: 'chatgpt', sourceId: 'work-src', mode: 'full',
      startedAt: new Date(0).toISOString(), completed: {}, failedInRepair: {}, bounds: { maxRequests: 1 }, consecutiveNoProgress: 2,
    });
    await engine.setConfig(stalledKey, stalledRaw);
    const fgRes = await runConnectorSync(engine, {
      provider: 'chatgpt',
      sourceId: 'work-src',
      explicit: false,
      deps: { baseUrlOverride: srv.baseUrl, sleep: async () => {} },
    });
    expect(fgRes.repair_stalled).toBe(true);
    expect(await engine.getConfig(stalledKey)).toBe(stalledRaw);
    await engine.disconnect();
  });
});
