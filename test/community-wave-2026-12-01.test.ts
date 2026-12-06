/**
 * 2026-12-01 daily community small-fix wave regression tests.
 *
 * Covers five rebuilt code fixes (#10820/#10823, #10825/#10827, #10839/#10845,
 * #10824, #10826) and two human-facing doc fixes (#9510/#9873, #10841).
 * Every test below is verified red-first against unmodified origin/master.
 * Seams: PGLite in-memory engine, mocked chat transport, synthetic temp files.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { closeSync, ftruncateSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { fileReader } from '../src/core/transcripts/archive-readers.ts';
import { hermesAdapter } from '../src/core/transcripts/hermes.ts';
import { classifyItemFailure } from '../src/core/item-failure.ts';
import { runTranscriptArchive, scanReader } from '../src/core/transcripts/archive.ts';
import { findPagesOperations } from '../src/core/ops/find-pages.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { recordPeopleLabelConsent, synthesizePeopleCyclePhase } from '../src/core/people/synthesize.ts';
import { checkSubagentHealth } from '../src/commands/doctor/checks/calibration.ts';
import { PAIR_SCAN_CAP, personTitleDuplicatesEntry } from '../src/commands/doctor/checks/entity-duplicates.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';

let engine: PGLiteEngine;
let legacyEngine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  legacyEngine = new PGLiteEngine();
  await legacyEngine.connect({ database_url: '' });
  await legacyEngine.initSchema();
  await legacyEngine.executeRaw('DROP TABLE minion_lease_pressure_log');
});

afterAll(async () => {
  __setChatTransportForTests(null);
  resetGateway();
  await engine.disconnect();
  await legacyEngine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

describe('#10820 / #10823 — Hermes oversized store surfaces in conversation archive', () => {
  test('surfaces the 512 MiB cap error in archive run errors instead of reporting no readable sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-wave-hermes-'));
    try {
      const dbPath = join(dir, 'state.db');
      const fd = openSync(dbPath, 'w');
      writeSyncOrTruncate(fd, 513 * 1024 * 1024);
      closeSync(fd);

      const reader = fileReader({ format: 'hermes', root: dir, extension: '.db' });
      let scanErr = '';
      try {
        for await (const _ of scanReader(reader, { dayOf: (ts) => ts.slice(0, 10) })) {
          // should throw before yielding
        }
      } catch (err) {
        scanErr = err instanceof Error ? err.message : String(err);
      }
      expect(scanErr).toContain('too large');

      await engine.setConfig('transcripts.archive.enabled', 'true');
      const res = await runTranscriptArchive(engine, {
        mode: 'run',
        dryRun: true,
        readers: [reader],
      });
      expect(res.errors.length).toBe(1);
      expect(res.errors[0]!.harness).toBe('hermes');
      expect(res.errors[0]!.message).toContain('too large');
      expect(res.info.some((line) => line.includes('no readable sessions for hermes'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('multi-file harnesses still skip a corrupt file rather than failing the reader', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-wave-claude-'));
    try {
      const badPath = join(dir, 'corrupt.jsonl');
      writeFileSync(badPath, '{not json\n');
      const reader = fileReader({ format: 'claude-code', root: dir, extension: '.jsonl' });
      const entries: unknown[] = [];
      for await (const entry of scanReader(reader, { dayOf: (ts) => ts.slice(0, 10) })) {
        entries.push(entry);
      }
      expect(entries).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('isolates a malformed Hermes session so both earlier and later valid sessions archive while surfacing the error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-wave-hermes-partial-'));
    try {
      const dbPath = join(dir, 'state.db');
      const db = new Database(dbPath);
      db.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, display_name TEXT, started_at REAL, cwd TEXT, model TEXT, source TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL);
      `);
      const fixedNow = new Date('2026-11-15T13:00:00.000Z');
      const baseSec = Math.floor(Date.parse('2026-11-15T12:00:00.000Z') / 1000);
      db.query('INSERT INTO sessions (id, title, started_at) VALUES (?, ?, ?)').run('sess-good-1', 'Good 1', baseSec);
      db.query('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run('sess-good-1', 'user', 'Hello from good session one', baseSec + 1);
      db.query('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run('sess-good-1', 'assistant', 'Reply in good session one', baseSec + 2);
      db.query('INSERT INTO sessions (id, title, started_at) VALUES (?, ?, ?)').run('sess-bad-ts', 'Bad TS', baseSec + 100);
      db.query('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run('sess-bad-ts', 'user', 'Out of range ts', 1e18);
      db.query('INSERT INTO sessions (id, title, started_at) VALUES (?, ?, ?)').run('sess-good-2', 'Good 2', baseSec + 200);
      db.query('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run('sess-good-2', 'user', 'Hello from good session two', baseSec + 201);
      db.query('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run('sess-good-2', 'assistant', 'Reply in good session two', baseSec + 202);
      db.close();

      await engine.setConfig('transcripts.archive.enabled', 'true');
      await engine.setConfig('transcripts.archive.timezone', 'UTC');
      const reader = fileReader({ format: 'hermes', root: dir, extension: '.db' });
      const res = await runTranscriptArchive(engine, {
        mode: 'run',
        dryRun: false,
        now: fixedNow,
        readers: [reader],
      });
      expect(res.errors.length).toBe(1);
      expect(res.errors[0]!.harness).toBe('hermes');
      expect(res.errors[0]!.code).toBe('archive_reader_failed');
      expect(res.errors[0]!.message).toContain('sess-bad-ts');
      expect(res.written).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('surfaces Hermes sessions schema failure as a reader error while treating genuinely empty store as ok', async () => {
    const badDir = mkdtempSync(join(tmpdir(), 'gbrain-wave-hermes-schema-'));
    const emptyDir = mkdtempSync(join(tmpdir(), 'gbrain-wave-hermes-empty-'));
    try {
      const badDb = new Database(join(badDir, 'state.db'));
      badDb.exec('CREATE TABLE unrelated (id TEXT)');
      badDb.close();

      const emptyDb = new Database(join(emptyDir, 'state.db'));
      emptyDb.exec(`
        CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, display_name TEXT, started_at REAL, cwd TEXT, model TEXT, source TEXT);
        CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL);
      `);
      emptyDb.close();

      await engine.setConfig('transcripts.archive.enabled', 'true');
      const badRes = await runTranscriptArchive(engine, {
        mode: 'run',
        dryRun: true,
        readers: [fileReader({ format: 'hermes', root: badDir, extension: '.db' })],
      });
      expect(badRes.errors.length).toBe(1);
      expect(badRes.errors[0]!.harness).toBe('hermes');
      expect(badRes.errors[0]!.message).toContain('schema mismatch');
      expect(badRes.info.some((line) => line.includes('no readable sessions for hermes'))).toBe(false);

      const emptyRes = await runTranscriptArchive(engine, {
        mode: 'run',
        dryRun: true,
        readers: [fileReader({ format: 'hermes', root: emptyDir, extension: '.db' })],
      });
      expect(emptyRes.errors).toEqual([]);
    } finally {
      rmSync(badDir, { recursive: true, force: true });
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  test('preserves run-scoped EMFILE errors while keeping item-scoped Hermes errors isolated from sibling harnesses', async () => {
    const hermesDir = mkdtempSync(join(tmpdir(), 'gbrain-wave-hermes-scope-'));
    const claudeDir = mkdtempSync(join(tmpdir(), 'gbrain-wave-claude-ok-'));
    const origParse = hermesAdapter.parse;
    try {
      const db = new Database(join(hermesDir, 'state.db'));
      db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY)');
      db.close();

      const fixedNow = new Date('2026-11-15T13:00:00.000Z');
      const claudeSession = [
        JSON.stringify({ type: 'user', sessionId: 'claude-sibling-1', timestamp: '2026-11-15T12:00:00.000Z', message: { role: 'user', content: 'Sibling question' } }),
        JSON.stringify({ type: 'assistant', sessionId: 'claude-sibling-1', timestamp: '2026-11-15T12:00:05.000Z', message: { role: 'assistant', content: 'Sibling answer' } }),
      ].join('\n') + '\n';
      writeFileSync(join(claudeDir, 'session.jsonl'), claudeSession);

      await engine.setConfig('transcripts.archive.enabled', 'true');
      await engine.setConfig('transcripts.archive.timezone', 'UTC');
      const claudeReader = fileReader({ format: 'claude-code', root: claudeDir, extension: '.jsonl' });
      const hermesReader = fileReader({ format: 'hermes', root: hermesDir, extension: '.db' });

      // Process-wide resource errors stay run-scoped per item-failure.ts.
      hermesAdapter.parse = async function* () {
        throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      };
      let thrown: unknown;
      try {
        await runTranscriptArchive(engine, {
          mode: 'run',
          dryRun: false,
          now: fixedNow,
          readers: [claudeReader, hermesReader],
        });
      } catch (err) {
        thrown = err;
      }
      expect(classifyItemFailure(thrown).scope).toBe('run');

      // Item-scoped Hermes failures (e.g. SQLITE_BUSY or oversized store) stay isolated from sibling harnesses.
      hermesAdapter.parse = async function* () {
        throw Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
      };
      const res = await runTranscriptArchive(engine, {
        mode: 'run',
        dryRun: false,
        now: fixedNow,
        readers: [claudeReader, hermesReader],
      });
      expect(res.errors.length).toBe(1);
      expect(res.errors[0]!.harness).toBe('hermes');
      expect(res.errors[0]!.message).toContain('SQLITE_BUSY');
      expect(res.written).toBe(1);
    } finally {
      hermesAdapter.parse = origParse;
      rmSync(hermesDir, { recursive: true, force: true });
      rmSync(claudeDir, { recursive: true, force: true });
    }
  });
});

function writeSyncOrTruncate(fd: number, sizeBytes: number): void {
  const header = Buffer.from('SQLite format 3\u0000', 'latin1');
  writeSync(fd, header);
  ftruncateSync(fd, sizeBytes);
}

describe('#10825 / #10827 — find_pages rejects explicit blank type selectors', () => {
  const findOp = findPagesOperations[0]!;
  const makeCtx = (remote: boolean) => ({
    engine,
    config: {} as never,
    logger: { info() {}, warn() {}, error() {} },
    dryRun: false,
    remote,
    sourceId: 'default',
  } as unknown as OperationContext);

  beforeEach(async () => {
    await engine.putPage('fixture/wave-probe-note', {
      title: 'Wave Probe Note', type: 'note', compiled_truth: 'Synthetic note.',
    } as never, { sourceId: 'default' });
    await engine.putPage('fixture/wave-probe-person', {
      title: 'Wave Probe Person', type: 'person', compiled_truth: 'Synthetic person.',
    } as never, { sourceId: 'default' });
  });

  test('rejects blank types/type selectors on both local and remote callers while keeping omitted/empty-array unfiltered', async () => {
    const controlOmitted = await findOp.handler(makeCtx(false), { pattern: 'fixture/wave-probe*' }) as { pages: Array<{ type: string }> };
    expect(controlOmitted.pages.map((p) => p.type).sort()).toEqual(['note', 'person']);

    const controlEmptyArray = await findOp.handler(makeCtx(false), { pattern: 'fixture/wave-probe*', types: [] }) as { pages: Array<{ type: string }> };
    expect(controlEmptyArray.pages.map((p) => p.type).sort()).toEqual(['note', 'person']);

    const controlFiltered = await findOp.handler(makeCtx(false), { pattern: 'fixture/wave-probe*', types: ['person'] }) as { pages: Array<{ type: string }> };
    expect(controlFiltered.pages.map((p) => p.type)).toEqual(['person']);

    for (const remote of [false, true]) {
      for (const bad of [{ types: [''] }, { types: ['   ', ''] }, { type: '' }, { type: ' , ' }]) {
        let caught: unknown;
        try {
          await findOp.handler(makeCtx(remote), { pattern: 'fixture/wave-probe*', ...bad });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(OperationError);
        expect((caught as OperationError).code).toBe('invalid_params');
      }
    }
  });
});

describe('#10839 / #10845 — synthesize_people honors pricing.overrides (loaded once per phase)', () => {
  const CUSTOM_MODEL = 'litellm:custom-wave-labeler';
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

  async function seedCandidate(slug: string) {
    for (const [i, n] of [12, 12, 8, 8, 2].entries()) {
      await engine.executeRaw(
        `INSERT INTO facts(source_id,entity_slug,fact,kind,source,visibility,confidence,source_markdown_slug,created_at)
         VALUES('default',$1,$2,'fact','cli:extract-conversation-facts','private',0.9,$3,$4::timestamptz)`,
        [slug, `${slug} synthetic note ${i}`, `conversations/day-${n}/chat-example`, daysAgo(n)],
      );
    }
  }

  test('labels multiple candidates using pricing.overrides and loads overrides once per phase', async () => {
    let chatCalls = 0;
    const answer = JSON.stringify({ label: 'person', aliases: [] });
    configureGateway({ env: { ANTHROPIC_API_KEY: 'sk-test-wave-people' } });
    __setChatTransportForTests(async (opts) => {
      chatCalls++;
      return {
        text: answer,
        blocks: [{ type: 'text', text: answer }],
        stopReason: 'end',
        model: opts.model ?? CUSTOM_MODEL,
        providerId: 'litellm',
        usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0 },
      };
    });

    await seedCandidate('alice-example');
    await seedCandidate('bob-example');
    await engine.setConfig('cycle.synthesize_people.model', CUSTOM_MODEL);
    await engine.setConfig('pricing.overrides', JSON.stringify({ [CUSTOM_MODEL]: { input: 1, output: 1 } }));
    await engine.setConfig('cycle.synthesize_people.enabled', 'true');
    await recordPeopleLabelConsent(engine);

    let overrideReads = 0;
    const origGetConfig = engine.getConfig.bind(engine);
    engine.getConfig = async (key: string) => {
      if (key === 'pricing.overrides') overrideReads++;
      return origGetConfig(key);
    };

    try {
      const result = await synthesizePeopleCyclePhase(engine, false);
      expect(result.status).toBe('ok');
      expect(result.details?.stopped).toBeUndefined();
      expect(result.details).toMatchObject({ labelled: 2 });
      expect(chatCalls).toBe(2);
      expect(overrideReads).toBe(1);
    } finally {
      engine.getConfig = origGetConfig;
    }

    // Control: without pricing.overrides, an unpriced custom model still stops with no_pricing.
    await seedCandidate('carol-example');
    await engine.unsetConfig('pricing.overrides');
    const unpriced = await synthesizePeopleCyclePhase(engine, false);
    expect(unpriced.status).toBe('fail');
    expect(unpriced.details?.stopped).toBe('no_pricing');
    expect(chatCalls).toBe(2);
  });
});

describe('#10824 — subagent_health warns on non-42P01 lease-query errors and skips only missing table', () => {
  test('returns warn on transient ECONNRESET and unrelated missing-table errors', async () => {
    const connErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const failingEngine = Object.create(engine) as PGLiteEngine;
    failingEngine.executeRaw = async () => { throw connErr; };

    const check = await checkSubagentHealth(failingEngine);
    expect(check.status).toBe('warn');
    expect(check.message).toContain('ECONNRESET');

    const otherTableErr = Object.assign(new Error('relation "other_table" does not exist'), { code: '42P01' });
    failingEngine.executeRaw = async () => { throw otherTableErr; };
    const otherCheck = await checkSubagentHealth(failingEngine);
    expect(otherCheck.status).toBe('warn');
  });

  test('returns warn when minion_jobs query fails after lease-pressure bounces exist', async () => {
    for (const bounces of ['5', '100']) {
      const connErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      const failingJobsEngine = Object.create(engine) as PGLiteEngine;
      failingJobsEngine.executeRaw = (async (sql: string) => {
        if (sql.includes('minion_lease_pressure_log')) return [{ count: bounces }];
        throw connErr;
      }) as PGLiteEngine['executeRaw'];
      // The lease-pressure count and the completed-jobs count are typed members, not executeRaw: the first answers the
      // bounces, the second fails the same way.
      failingJobsEngine.countLeasePressure = (async () => Number(bounces)) as PGLiteEngine['countLeasePressure'];
      failingJobsEngine.countRecentCompletedJobs = (async () => { throw connErr; }) as PGLiteEngine['countRecentCompletedJobs'];

      const check = await checkSubagentHealth(failingJobsEngine);
      expect(check.status).toBe('warn');
      expect(check.message).toContain('ECONNRESET');
      expect(check.message).not.toContain('throughput is healthy');
      expect(check.message).not.toContain('cap is too tight');
    }
  });

  test('control: genuine missing minion_lease_pressure_log table still returns ok skip', async () => {
    const check = await checkSubagentHealth(legacyEngine);
    expect(check.status).toBe('ok');
    expect(check.message).toContain('minion_lease_pressure_log unavailable');
  });
});

describe('#10826 — person_title_duplicates warns with boundUnknownDetails when scan cap hides unchecked pages', () => {
  test('returns warn and bound-unknown details when 200+ unmatched titled pages precede a matching pair', async () => {
    const values: string[] = [];
    const params: string[] = [];
    for (let i = 1; i <= PAIR_SCAN_CAP + 1; i++) {
      const idx = String(i).padStart(3, '0');
      const base = params.length;
      values.push(`('default', $${base + 1}, $${base + 2}, 'person', 'Synthetic stub.')`);
      params.push(`people/dr-synth-${idx}`, `Dr. Synth ${idx}`);
    }
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, title, type, compiled_truth) VALUES ${values.join(', ')}`,
      params,
    );
    await engine.putPage('people/z-example', { title: 'Z Example', type: 'person', compiled_truth: 'Canonical.' } as never);
    await engine.putPage('people/mayor-z-example', { title: 'Mayor Z Example', type: 'person', compiled_truth: 'Duplicate.' } as never);

    const ctx = { engine, orphanRatioSourceId: 'default', progress: { heartbeat() {} } } as unknown as DoctorContext;
    const [check] = await personTitleDuplicatesEntry.run(ctx) as Array<{
      name: string; status: string; message: string; fix_unavailable_reason?: string; details?: Record<string, unknown>;
    }>;

    expect(check!.status).toBe('warn');
    expect(check!.details).toMatchObject({
      scanned: PAIR_SCAN_CAP,
      capped: true,
      pairs: [],
      health: 'unknown',
      reason: 'bound',
      bound: 'pair_scan_cap',
      exact: false,
    });
    expect(check!.fix_unavailable_reason).toBe('operator_judgement');
    expect(check!.message).not.toContain('rerun with --source <id> to cover the rest');
  });

  test('multi-source capped scan also warns with bound-unknown details and notes per-source --source narrowing', async () => {
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('source-b', 'source-b')");
    const values: string[] = [];
    const params: string[] = [];
    for (let i = 1; i <= PAIR_SCAN_CAP + 1; i++) {
      const idx = String(i).padStart(3, '0');
      const base = params.length;
      values.push(`('default', $${base + 1}, $${base + 2}, 'person', 'Synthetic stub.')`);
      params.push(`people/dr-multi-${idx}`, `Dr. Multi ${idx}`);
    }
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, title, type, compiled_truth) VALUES ${values.join(', ')}`,
      params,
    );
    const ctx = { engine, orphanRatioSourceId: undefined, progress: { heartbeat() {} } } as unknown as DoctorContext;
    const [check] = await personTitleDuplicatesEntry.run(ctx) as Array<{
      name: string; status: string; message: string; fix_unavailable_reason?: string; details?: Record<string, unknown>;
    }>;
    expect(check!.status).toBe('warn');
    expect(check!.details).toMatchObject({ scanned: PAIR_SCAN_CAP, capped: true, pairs: [], health: 'unknown', reason: 'bound', bound: 'pair_scan_cap', exact: false });
    expect(check!.message).toContain('--source <id>');
  });

  test('stays ok when one source has exactly PAIR_SCAN_CAP titled pages and remaining sources have none', async () => {
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('source-empty', 'source-empty')");
    const values: string[] = [];
    const params: string[] = [];
    for (let i = 1; i <= PAIR_SCAN_CAP; i++) {
      const idx = String(i).padStart(3, '0');
      const base = params.length;
      values.push(`('default', $${base + 1}, $${base + 2}, 'person', 'Synthetic stub.')`);
      params.push(`people/dr-exact-${idx}`, `Dr. Exact ${idx}`);
    }
    await engine.executeRaw(
      `INSERT INTO pages (source_id, slug, title, type, compiled_truth) VALUES ${values.join(', ')}`,
      params,
    );
    const ctx = { engine, orphanRatioSourceId: undefined, progress: { heartbeat() {} } } as unknown as DoctorContext;
    const [okCheck] = await personTitleDuplicatesEntry.run(ctx) as Array<{
      name: string; status: string; details?: Record<string, unknown>;
    }>;
    expect(okCheck!.status).toBe('ok');
    expect(okCheck!.details).toEqual({ scanned: PAIR_SCAN_CAP, capped: false, pairs: [] });

    await engine.putPage('people/dr-overflow-example', { title: 'Dr. Overflow Example', type: 'person', compiled_truth: 'Overflow.' } as never, { sourceId: 'source-empty' });
    const [warnCheck] = await personTitleDuplicatesEntry.run(ctx) as Array<{
      name: string; status: string; details?: Record<string, unknown>;
    }>;
    expect(warnCheck!.status).toBe('warn');
    expect(warnCheck!.details).toMatchObject({ scanned: PAIR_SCAN_CAP, capped: true, health: 'unknown', bound: 'pair_scan_cap' });
  });

  test('control: uncapped scan with zero pairs stays ok', async () => {
    await engine.putPage('people/dr-solo-example', { title: 'Dr. Solo Example', type: 'person', compiled_truth: 'Alone.' } as never);
    const ctx = { engine, orphanRatioSourceId: undefined, progress: { heartbeat() {} } } as unknown as DoctorContext;
    const [check] = await personTitleDuplicatesEntry.run(ctx) as Array<{
      name: string; status: string; details?: Record<string, unknown>;
    }>;
    expect(check!.status).toBe('ok');
    expect(check!.details).toEqual({ scanned: 1, capped: false, pairs: [] });
  });
});
