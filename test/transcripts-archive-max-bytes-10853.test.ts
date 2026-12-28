/**
 * #10853 — transcripts.archive.max_bytes config, --max-bytes CLI override,
 * single-snapshot Hermes archive runs (Guard 1), safe upper ceiling + tmpdir
 * free-space guard (Guard 2), and SQLite vs JSONL cap separation (Guard 3).
 *
 * All fixtures are synthetic (alice-example, acme-example, fund-a). PGLite, repo-less.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { closeSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { keylessBrainEnv } from './helpers/provider-env.ts';
import {
  ARCHIVE_ENABLED_KEY,
  ARCHIVE_MAX_BYTES_KEY,
  ARCHIVE_TIMEZONE_KEY,
  archiveStatus,
  runTranscriptArchive,
} from '../src/core/transcripts/archive.ts';
import { readArchiveMaintenance, runArchiveMaintenance } from '../src/core/transcripts/archive-maintenance.ts';
import { fileReader, parseFile } from '../src/core/transcripts/archive-readers.ts';
import {
  TRANSCRIPT_MAX_BYTES_CEILING,
  effectiveArchiveMaxBytes,
  parseTranscriptMaxBytes,
} from '../src/core/transcripts/byte-cap.ts';
import { createHermesSnapshotPool } from '../src/core/transcripts/hermes-snapshot.ts';
import { hermesAdapter } from '../src/core/transcripts/hermes.ts';
import { TRANSCRIPT_JSONL_HARD_CAP } from '../src/core/transcripts/types.ts';
import { parseIngestArgs } from '../src/commands/transcripts.ts';
import { KNOWN_CONFIG_KEYS } from '../src/core/config.ts';

const NOW = new Date('2026-11-15T14:00:00.000Z');
const BASE_SEC = Math.floor(Date.parse('2026-11-15T10:00:00.000Z') / 1000);
const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');

let engine: PGLiteEngine;
let workDir: string;

function createHermesStore(
  dir: string,
  sessionCount: number,
  opts: { padToBytes?: number; walLive?: boolean; fileName?: string } = {},
): { dbPath: string; liveWriter?: Database } {
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, opts.fileName ?? 'state.db');
  const db = new Database(dbPath, { create: true });
  if (opts.walLive) {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
  }
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, display_name TEXT, started_at REAL, cwd TEXT, model TEXT, source TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL);
  `);
  const insertSession = db.query('INSERT INTO sessions (id, title, started_at, cwd, source) VALUES (?, ?, ?, ?, ?)');
  const insertMsg = db.query('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)');
  for (let i = 0; i < sessionCount; i++) {
    const sid = `hermes-alice-example-${String(i + 1).padStart(3, '0')}`;
    const ts = BASE_SEC + i * 60;
    insertSession.run(sid, `Acme example session ${i + 1}`, ts, '/home/alice-example/acme-example', 'cli');
    insertMsg.run(sid, 'user', `Question ${i + 1} about fund-a milestones`, ts + 1);
    insertMsg.run(sid, 'assistant', `Answer ${i + 1} for acme-example`, ts + 2);
  }
  if (opts.walLive) {
    return { dbPath, liveWriter: db };
  }
  db.close(true);
  if (opts.padToBytes) {
    const fd = openSync(dbPath, 'r+');
    try {
      ftruncateSync(fd, opts.padToBytes);
    } finally {
      closeSync(fd);
    }
  }
  return { dbPath };
}

function createSparseJsonl(path: string, sizeBytes: number, headerLine: string): void {
  const fd = openSync(path, 'w');
  try {
    writeSync(fd, headerLine + '\n');
    ftruncateSync(fd, sizeBytes);
  } finally {
    closeSync(fd);
  }
}

beforeAll(async () => {
  workDir = mkdtempSync(join(tmpdir(), 'gbrain-10853-'));
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(workDir, { recursive: true, force: true });
});

beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.setConfig(ARCHIVE_ENABLED_KEY, 'true');
  await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
  await engine.setConfig('brain.audience', 'personal');
});

describe('#10853 — config key transcripts.archive.max_bytes + CLI --max-bytes + maintenance', () => {
  test('registers transcripts.archive.max_bytes in KNOWN_CONFIG_KEYS', () => {
    expect(KNOWN_CONFIG_KEYS).toContain(ARCHIVE_MAX_BYTES_KEY);
    expect(ARCHIVE_MAX_BYTES_KEY).toBe('transcripts.archive.max_bytes');
  });

  test('Hermes store > 512 MiB fails visibly under default cap and succeeds with transcripts.archive.max_bytes config and CLI maxBytes override', async () => {
    const dir = join(workDir, 'hermes-over-512');
    createHermesStore(dir, 2, { padToBytes: 520 * 1024 * 1024 });
    const reader = fileReader({ format: 'hermes', root: dir, extension: '.db' });

    // 1. Default cap (512 MiB) surfaces clear actionable error (never silent 0 sessions).
    const underDefault = await runTranscriptArchive(engine, {
      mode: 'run',
      now: NOW,
      readers: [reader],
    });
    expect(underDefault.written).toBe(0);
    expect(underDefault.errors.length).toBe(1);
    expect(underDefault.errors[0]!.harness).toBe('hermes');
    expect(underDefault.errors[0]!.code).toBe('archive_reader_failed');
    expect(underDefault.errors[0]!.message).toContain('too large');
    expect(underDefault.errors[0]!.message).toContain('transcripts.archive.max_bytes');
    expect(underDefault.info.some((line) => line.includes('no readable sessions for hermes'))).toBe(false);

    // Status also exposes the last error clearly.
    const statusBefore = await archiveStatus(engine, { readers: [reader] });
    expect(statusBefore.errors.length).toBe(1);
    expect(statusBefore.errors[0]!.message).toContain('too large');

    // 2. CLI maxBytes option overrides unset (or lower) config and succeeds.
    await engine.setConfig(ARCHIVE_MAX_BYTES_KEY, '100mb');
    const viaOverride = await runTranscriptArchive(engine, {
      mode: 'run',
      dryRun: true,
      maxBytes: 1024 ** 3,
      now: NOW,
      readers: [reader],
    });
    expect(viaOverride.errors).toEqual([]);
    expect(viaOverride.planned).toBe(2);

    // 3. Config key transcripts.archive.max_bytes enables real archive writes and clears status error.
    await engine.setConfig(ARCHIVE_MAX_BYTES_KEY, '1gb');
    const viaConfig = await runTranscriptArchive(engine, {
      mode: 'run',
      now: NOW,
      readers: [reader],
    });
    expect(viaConfig.errors).toEqual([]);
    expect(viaConfig.written).toBe(2);

    const statusAfter = await archiveStatus(engine, { readers: [reader] });
    expect(statusAfter.errors).toEqual([]);
    expect(statusAfter.archived_entries).toBe(2);
  }, 60_000);

  test('unattended runArchiveMaintenance honors transcripts.archive.max_bytes for > 512 MiB Hermes stores', async () => {
    const dir = join(workDir, 'hermes-maint-over-512');
    createHermesStore(dir, 2, { padToBytes: 520 * 1024 * 1024 });
    const reader = fileReader({ format: 'hermes', root: dir, extension: '.db' });

    // Without config: maintenance records the cap failure cleanly without crashing.
    const failPass = await runArchiveMaintenance(engine, {
      runner: 'autopilot',
      now: NOW,
      readers: [reader],
    });
    expect(failPass.status).toBe('ran');
    expect(failPass.record?.errors.length).toBeGreaterThan(0);
    expect(failPass.record?.errors[0]!.message).toContain('too large');

    // With config set: next maintenance pass succeeds and archives all sessions.
    await engine.setConfig(ARCHIVE_MAX_BYTES_KEY, '1gb');
    const okPass = await runArchiveMaintenance(engine, {
      runner: 'autopilot',
      now: new Date(NOW.getTime() + 7 * 3_600_000),
      readers: [reader],
    });
    expect(okPass.status).toBe('ran');
    expect(okPass.record?.status).toBe('ok');
    expect(okPass.record?.errors).toEqual([]);
    expect(okPass.record?.written).toBe(2);
    const saved = await readArchiveMaintenance(engine);
    expect(saved?.status).toBe('ok');
  }, 60_000);

  test('malformed or over-ceiling transcripts.archive.max_bytes config fails closed with invalid_params', async () => {
    const dir = join(workDir, 'hermes-bad-config');
    createHermesStore(dir, 1);
    const reader = fileReader({ format: 'hermes', root: dir, extension: '.db' });

    await engine.setConfig(ARCHIVE_MAX_BYTES_KEY, 'not-a-size');
    await expect(
      runTranscriptArchive(engine, { mode: 'run', now: NOW, readers: [reader] }),
    ).rejects.toThrow(/transcripts.archive.max_bytes/);

    await engine.setConfig(ARCHIVE_MAX_BYTES_KEY, '32gb');
    await expect(
      runTranscriptArchive(engine, { mode: 'run', now: NOW, readers: [reader] }),
    ).rejects.toThrow(/16gb/i);

    // Explicit CLI --max-bytes overrides bad config cleanly.
    const overridden = await runTranscriptArchive(engine, {
      mode: 'run',
      dryRun: true,
      maxBytes: 64 * 1024 * 1024,
      now: NOW,
      readers: [reader],
    });
    expect(overridden.errors).toEqual([]);
    expect(overridden.planned).toBe(1);
  });

  test('CLI gbrain config set + transcripts archive run|backfill --max-bytes work end to end and reject bad values', async () => {
    const home = mkdtempSync(join(workDir, 'cli-home-'));
    const gbrain = async (args: string[]) => {
      const env = keylessBrainEnv(process.env, home, {
        DATABASE_URL: undefined,
        GBRAIN_DATABASE_URL: undefined,
        GBRAIN_SOURCE: undefined,
        HERMES_HOME: join(home, '.hermes'),
        GROK_HOME: join(home, '.grok'),
        GBRAIN_OPENCLAW_GATEWAY_URL: undefined,
        TZ: 'UTC',
        GBRAIN_NON_INTERACTIVE: '1',
        GBRAIN_SKIP_STARTUP_HOOKS: '1',
        GBRAIN_NO_BANNER: '1',
        NO_COLOR: '1',
      });
      const proc = Bun.spawn([process.execPath, '--no-env-file', CLI, ...args], {
        cwd: home,
        env,
        stdin: Bun.file('/dev/null'),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { exitCode, stdout, stderr };
    };

    const init = await gbrain(['init', '--pglite', '--no-embedding', '--json']);
    expect(init.exitCode).toBe(0);

    // Reject invalid & over-ceiling values at config set time.
    const badCfg = await gbrain(['config', 'set', 'transcripts.archive.max_bytes', 'not-a-size']);
    expect(badCfg.exitCode).not.toBe(0);
    const overCfg = await gbrain(['config', 'set', 'transcripts.archive.max_bytes', '32gb']);
    expect(overCfg.exitCode).not.toBe(0);

    // Reject invalid & over-ceiling CLI --max-bytes on archive run & backfill.
    const badFlag = await gbrain(['transcripts', 'archive', 'run', '--dry-run', '--max-bytes', 'lots', '--json']);
    expect(badFlag.exitCode).toBe(2);
    const overFlag = await gbrain(['transcripts', 'archive', 'backfill', '--from', '2026-11-01', '--dry-run', '--max-bytes', '32gb', '--json']);
    expect(overFlag.exitCode).toBe(2);

    // Create a > 512 MiB Hermes store in HERMES_HOME with a recent session.
    const nowSec = Math.floor(Date.now() / 1000) - 3600;
    const hermesDir = join(home, '.hermes');
    mkdirSync(hermesDir, { recursive: true });
    const dbPath = join(hermesDir, 'state.db');
    const db = new Database(dbPath, { create: true });
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, display_name TEXT, started_at REAL, cwd TEXT, model TEXT, source TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, content TEXT, timestamp REAL);
    `);
    db.query('INSERT INTO sessions (id, title, started_at, cwd, source) VALUES (?, ?, ?, ?, ?)').run(
      'cli-hermes-1',
      'CLI test session',
      nowSec,
      '/home/alice-example/acme-example',
      'cli',
    );
    db.query('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(
      'cli-hermes-1',
      'user',
      'Synthetic CLI question for acme-example',
      nowSec + 1,
    );
    db.query('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)').run(
      'cli-hermes-1',
      'assistant',
      'Synthetic CLI answer for acme-example',
      nowSec + 2,
    );
    db.close(true);
    const fd = openSync(dbPath, 'r+');
    try {
      ftruncateSync(fd, 520 * 1024 * 1024);
    } finally {
      closeSync(fd);
    }

    // Dry-run with --max-bytes 1gb succeeds even before config is set.
    const runDry = await gbrain(['transcripts', 'archive', 'run', '--dry-run', '--max-bytes', '1gb', '--json']);
    expect(runDry.exitCode).toBe(0);
    const runDryDoc = JSON.parse(runDry.stdout) as { planned: number; errors: unknown[] };
    expect(runDryDoc.errors).toEqual([]);
    expect(runDryDoc.planned).toBe(1);

    // Backfill with --max-bytes 1gb also accepts the flag.
    const sessionDay = new Date(nowSec * 1000).toISOString().slice(0, 10);
    const backfillDry = await gbrain([
      'transcripts',
      'archive',
      'backfill',
      '--from',
      sessionDay,
      '--to',
      sessionDay,
      '--dry-run',
      '--max-bytes',
      '1gb',
      '--json',
    ]);
    expect(backfillDry.exitCode).toBe(0);
    const backfillDoc = JSON.parse(backfillDry.stdout) as { planned: number; errors: unknown[] };
    expect(backfillDoc.errors).toEqual([]);
    expect(backfillDoc.planned).toBe(1);

    // Config set accepts valid size without --force, and archive run works with no flag.
    const setOk = await gbrain(['config', 'set', 'transcripts.archive.max_bytes', '1gb']);
    expect(setOk.exitCode).toBe(0);
    const runCfg = await gbrain(['transcripts', 'archive', 'run', '--quiet-minutes', '0', '--json']);
    expect(runCfg.exitCode).toBe(0);
    const runCfgDoc = JSON.parse(runCfg.stdout) as { written: number; errors: unknown[] };
    expect(runCfgDoc.errors).toEqual([]);
    expect(runCfgDoc.written).toBe(1);
  }, 180_000);
});

describe('#10853 Guard 1 — single Hermes snapshot per archive run & guaranteed cleanup', () => {
  test('multi-session live WAL Hermes store takes ONLY 1 snapshot across scan + all loads and cleans up temp files', async () => {
    const dir = join(workDir, 'hermes-wal-multi');
    const snapTmp = join(workDir, 'snap-tmp-ok');
    mkdirSync(snapTmp, { recursive: true });
    const { liveWriter } = createHermesStore(dir, 12, { walLive: true });
    try {
      const pool = createHermesSnapshotPool({ tmpRoot: snapTmp });
      const reader = fileReader({ format: 'hermes', root: dir, extension: '.db' });
      const res = await runTranscriptArchive(engine, {
        mode: 'run',
        now: NOW,
        readers: [reader],
        snapshotPool: pool,
      });
      expect(res.errors).toEqual([]);
      expect(res.written).toBe(12);
      expect(pool.stats.snapshotsCreated).toBe(1);
      expect(pool.stats.cacheHits).toBe(12);
      expect(readdirSync(snapTmp)).toEqual([]);
    } finally {
      liveWriter?.close();
    }
  });

  test('cleans up Hermes temp snapshot even when archive run throws mid-run', async () => {
    const dir = join(workDir, 'hermes-wal-abort');
    const snapTmp = join(workDir, 'snap-tmp-fail');
    mkdirSync(snapTmp, { recursive: true });
    const { liveWriter } = createHermesStore(dir, 5, { walLive: true });
    try {
      const pool = createHermesSnapshotPool({ tmpRoot: snapTmp });
      const reader = fileReader({ format: 'hermes', root: dir, extension: '.db' });
      let threw = false;
      try {
        await runTranscriptArchive(engine, {
          mode: 'run',
          now: NOW,
          readers: [reader],
          snapshotPool: pool,
          // Trigger an unhandled run-scoped throw during flush by simulating audience change via abort
          redact: () => {
            throw new Error('simulated redaction failure');
          },
        });
      } catch {
        threw = true;
      }
      expect(threw).toBe(false); // redaction failure holds days rather than throwing
      expect(pool.stats.snapshotsCreated).toBe(1);
      expect(readdirSync(snapTmp)).toEqual([]);

      // Now force an actual run-abort throw mid-run (EMFILE during entry load).
      const pool2 = createHermesSnapshotPool({ tmpRoot: snapTmp });
      const inner = fileReader({ format: 'hermes', root: dir, extension: '.db' });
      let loadCalls = 0;
      const throwingReader = {
        ...inner,
        async *scan(o: Parameters<NonNullable<typeof inner.scan>>[0]) {
          for await (const e of inner.scan!(o)) {
            yield {
              ...e,
              load: async () => {
                loadCalls++;
                if (loadCalls === 2) {
                  throw Object.assign(new Error('EMFILE: synthetic run abort'), { code: 'EMFILE' });
                }
                return e.load();
              },
            };
          }
        },
      };
      // Reset ledger so entries are loaded again
      await resetPgliteState(engine);
      await engine.setConfig(ARCHIVE_ENABLED_KEY, 'true');
      await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
      await engine.setConfig('brain.audience', 'personal');

      const abortRes = await runTranscriptArchive(engine, {
        mode: 'run',
        now: NOW,
        readers: [throwingReader],
        snapshotPool: pool2,
      });
      expect(abortRes.errors.length).toBeGreaterThan(0);
      expect(pool2.stats.snapshotsCreated).toBe(1);
      expect(readdirSync(snapTmp)).toEqual([]);

      // Also verify an unhandled run-scoped rejection (EMFILE from a sibling reader after
      // Hermes snapshot creation) still triggers finally cleanup with zero leaked temp dirs.
      const pool3 = createHermesSnapshotPool({ tmpRoot: snapTmp });
      const siblingAbortReader = {
        harness: 'claude-code' as const,
        name: 'claude-abort',
        async *scan() {
          throw Object.assign(new Error('EMFILE: synthetic run-scoped abort'), { code: 'EMFILE' });
        },
      };
      await expect(
        runTranscriptArchive(engine, {
          mode: 'run',
          now: NOW,
          readers: [fileReader({ format: 'hermes', root: dir, extension: '.db' }), siblingAbortReader],
          snapshotPool: pool3,
        }),
      ).rejects.toThrow(/EMFILE/);
      expect(pool3.stats.snapshotsCreated).toBe(1);
      expect(readdirSync(snapTmp)).toEqual([]);
    } finally {
      liveWriter?.close();
    }
  });
});

describe('#10853 Guard 2 — safe upper ceiling & tmpdir free-space guard', () => {
  test('enforces 16 GiB hard upper ceiling in shared parser, ingest CLI, archive run, and direct Hermes parse', async () => {
    expect(TRANSCRIPT_MAX_BYTES_CEILING).toBe(16 * 1024 ** 3);
    expect(parseTranscriptMaxBytes('16gb')).toEqual({ ok: true, bytes: 16 * 1024 ** 3 });
    expect(parseTranscriptMaxBytes('16.1gb').ok).toBe(false);
    expect(parseTranscriptMaxBytes('32gb').ok).toBe(false);
    expect(parseTranscriptMaxBytes('999999999999').ok).toBe(false);

    const ingestOver = parseIngestArgs(['state.db', '--max-bytes', '32gb']);
    expect('error' in ingestOver && ingestOver.error).toContain('16gb');

    const dir = join(workDir, 'hermes-ceiling');
    const { dbPath } = createHermesStore(dir, 1);
    const reader = fileReader({ format: 'hermes', root: dir, extension: '.db' });
    await expect(
      runTranscriptArchive(engine, { mode: 'run', maxBytes: 32 * 1024 ** 3, now: NOW, readers: [reader] }),
    ).rejects.toThrow(/16gb/i);

    await expect(async () => {
      for await (const _ of hermesAdapter.parse(dbPath, { maxBytes: 32 * 1024 ** 3 })) {
        // should reject before snapshotting
      }
    }).toThrow(/16gb/i);
  });

  test('fails closed with actionable error before creating temp files when tmpdir free space is insufficient or unreadable', async () => {
    const dir = join(workDir, 'hermes-low-space');
    const snapTmp = join(workDir, 'snap-tmp-low');
    mkdirSync(snapTmp, { recursive: true });
    const { dbPath } = createHermesStore(dir, 2);

    // 1. Low free space (10 MiB free < 64 MiB reserve + 1.25x store) fails closed BEFORE mkdtempSync.
    const lowStatfs = () => ({ bavail: 2560, bsize: 4096 }); // 10 MiB
    await expect(async () => {
      for await (const _ of hermesAdapter.parse(dbPath, { statfs: lowStatfs, tmpRoot: snapTmp })) {
        // should fail before creating snapshot
      }
    }).toThrow(/insufficient free space.*TMPDIR/i);
    expect(readdirSync(snapTmp)).toEqual([]);

    // 2. Unreadable statfs fails closed (never assumes enough space).
    const brokenStatfs = () => {
      throw Object.assign(new Error('EACCES: statfs denied'), { code: 'EACCES' });
    };
    await expect(async () => {
      for await (const _ of hermesAdapter.parse(dbPath, { statfs: brokenStatfs, tmpRoot: snapTmp })) {
        // should fail closed
      }
    }).toThrow(/free space.*TMPDIR/i);
    expect(readdirSync(snapTmp)).toEqual([]);

    // 3. In runTranscriptArchive, insufficient tmpdir space surfaces cleanly for hermes while sibling JSONL still archives.
    const claudeDir = join(workDir, 'claude-sibling-low-space');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(
      join(claudeDir, 'healthy.jsonl'),
      [
        { type: 'user', sessionId: 'claude-ok-1', timestamp: '2026-11-15T12:00:00.000Z', message: { role: 'user', content: 'Hello from alice-example' } },
        { type: 'assistant', sessionId: 'claude-ok-1', timestamp: '2026-11-15T12:00:05.000Z', message: { role: 'assistant', content: 'Hi from acme-example' } },
      ].map(r => JSON.stringify(r)).join('\n') + '\n',
    );
    const res = await runTranscriptArchive(engine, {
      mode: 'run',
      now: NOW,
      readers: [
        fileReader({ format: 'claude-code', root: claudeDir, extension: '.jsonl' }),
        fileReader({ format: 'hermes', root: dir, extension: '.db' }),
      ],
      snapshotPool: createHermesSnapshotPool({ statfs: lowStatfs, tmpRoot: snapTmp }),
    });
    expect(res.written).toBe(1);
    expect(res.errors.length).toBe(1);
    expect(res.errors[0]!.harness).toBe('hermes');
    expect(res.errors[0]!.message).toMatch(/insufficient free space/i);
    expect(readdirSync(snapTmp)).toEqual([]);
  });
});

describe('#10853 Guard 3 — SQLite vs JSONL cap separation (no JSONL RAM OOM widening)', () => {
  test('effectiveArchiveMaxBytes raises SQLite (hermes) cap without widening JSONL formats read whole past 50 MiB, or limiting those read in pieces', () => {
    const twoGb = 2 * 1024 ** 3;
    expect(effectiveArchiveMaxBytes('hermes', twoGb)).toBe(twoGb);
    expect(effectiveArchiveMaxBytes('claude-code', twoGb)).toBeUndefined();
    expect(effectiveArchiveMaxBytes('openclaw', twoGb)).toBe(TRANSCRIPT_JSONL_HARD_CAP);
    expect(effectiveArchiveMaxBytes('codex', twoGb)).toBeUndefined();
    expect(effectiveArchiveMaxBytes('grok', twoGb)).toBe(TRANSCRIPT_JSONL_HARD_CAP);
    expect(effectiveArchiveMaxBytes('gemini-cli', twoGb)).toBe(TRANSCRIPT_JSONL_HARD_CAP);
    expect(effectiveArchiveMaxBytes('claude-code', 1024)).toBe(1024);
    expect(effectiveArchiveMaxBytes('hermes', undefined)).toBeUndefined();
  });

  test('raising transcripts.archive.max_bytes to 2gb allows >512 MiB Hermes store while rejecting >50 MiB JSONL files without reading them into RAM', async () => {
    const hermesDir = join(workDir, 'hermes-guard3');
    const openclawDir = join(workDir, 'openclaw-guard3');
    mkdirSync(openclawDir, { recursive: true });
    createHermesStore(hermesDir, 1, { padToBytes: 520 * 1024 * 1024 });

    // 51 MiB sparse JSONL file (> 50 MiB TRANSCRIPT_JSONL_HARD_CAP, << 2 GiB SQLite cap)
    const oversizedJsonl = join(openclawDir, 'oversized.jsonl');
    createSparseJsonl(
      oversizedJsonl,
      51 * 1024 * 1024,
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'openclaw-huge-1',
        timestamp: '2026-11-15T12:00:00.000Z',
        cwd: '/repo',
      }),
    );

    // Sibling healthy JSONL file in the same directory
    writeFileSync(
      join(openclawDir, 'small.jsonl'),
      [
        { type: 'session', version: 3, id: 'openclaw-small-1', timestamp: '2026-11-15T12:01:00.000Z', cwd: '/repo' },
        { type: 'message', id: 'm0', parentId: null, timestamp: '2026-11-15T12:01:00.000Z', message: { role: 'user', timestamp: '2026-11-15T12:01:00.000Z', content: [{ type: 'text', text: 'Normal question' }] } },
        { type: 'message', id: 'm1', parentId: 'm0', timestamp: '2026-11-15T12:01:05.000Z', message: { role: 'assistant', timestamp: '2026-11-15T12:01:05.000Z', content: [{ type: 'text', text: 'Normal answer' }] } },
      ].map(r => JSON.stringify(r)).join('\n') + '\n',
    );

    // Direct strict parseFile confirms the 50 MiB cap is enforced even when 2 GiB is passed.
    await expect(async () => {
      for await (const _ of parseFile(oversizedJsonl, 'openclaw', { strict: true, maxBytes: 2 * 1024 ** 3 })) {
        // should reject at 50 MiB cap before reading
      }
    }).toThrow(new RegExp(`cap ${TRANSCRIPT_JSONL_HARD_CAP}`));

    // Archive run with transcripts.archive.max_bytes = 2gb archives Hermes (520 MiB) + small JSONL, skips 51 MiB JSONL.
    await engine.setConfig(ARCHIVE_MAX_BYTES_KEY, '2gb');
    const res = await runTranscriptArchive(engine, {
      mode: 'run',
      now: NOW,
      readers: [
        fileReader({ format: 'hermes', root: hermesDir, extension: '.db' }),
        fileReader({ format: 'openclaw', root: openclawDir, extension: '.jsonl' }),
      ],
    });
    expect(res.errors).toEqual([]);
    expect(res.written).toBe(2);
    expect(res.days.filter(d => d.harness === 'hermes' && d.status === 'written')).toHaveLength(1);
    expect(res.days.filter(d => d.harness === 'openclaw' && d.status === 'written')).toHaveLength(1);
  }, 60_000);
});
