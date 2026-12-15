/**
 * v0.18.0 Step 6 — sources CLI subcommand tests.
 *
 * Pure unit tests that exercise the subcommand dispatcher via a
 * stub BrainEngine. No DB required — we just confirm the SQL
 * shape, validation, and flag parsing.
 */

import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { join } from 'path';
import { runSources } from '../src/commands/sources.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { readScopeSourceConfigs } from '../src/core/engine-sql/access-credentials.ts';
import * as sourceAddSql from '../src/core/engine-sql/source-add.ts';
import { listSourceRecords } from '../src/core/engine-sql/cli-reads-import.ts';
import { countSourcePages, getSource } from '../src/core/engine-sql/sources.ts';
import { listSourceOAuthClients, readSourceDeleteImpact } from '../src/core/engine-sql/part7b-7375-p.ts';

// ── Stub engine that records queries ───────────────────────

interface RecordedCall {
  sql: string;
  params: unknown[];
}

function makeStub(rowsByPattern: Record<string, unknown[]> = {}): {
  engine: BrainEngine;
  calls: RecordedCall[];
  configSet: Array<{ key: string; value: string }>;
} {
  const calls: RecordedCall[] = [];
  const configSet: Array<{ key: string; value: string }> = [];

  const executeRaw = async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params: params ?? [] });
    // Match by substring so tests are robust against whitespace.
    for (const [pattern, rows] of Object.entries(rowsByPattern)) {
      if (sql.includes(pattern)) return rows as never;
    }
    if (sql.includes('FROM persistence_brain')) return [{ enabled: false }] as never; // #6482: the strict mode reader needs one well-formed unmanaged row.
    return [] as never;
  };

  const setConfig = async (key: string, value: string) => {
    configSet.push({ key, value });
  };

  // Minimal BrainEngine stub — only the methods sources.ts touches.
  const engine = {
    kind: 'pglite' as const,
    executeRaw,
    // The strict mode reader is a typed method; it answers from the same fake rows as executeRaw.
    readManagedModeRows: () => executeRaw('SELECT enabled FROM persistence_brain WHERE singleton=1'),
    // The scope-source check (access/attest-sources.ts) reads through the typed readScopeSourceConfigs member; it runs
    // the real engine-sql member over the recording executeRaw, so it sends and answers the statement the raw path did.
    readScopeSourceConfigs: (ids: readonly string[], lock?: 'share' | 'update') => readScopeSourceConfigs({ executeRaw } as never, ids, lock),
    // `sources add` reads and writes through the typed source-add members; like readScopeSourceConfigs they run the
    // real engine-sql member over the recording executeRaw, so the recorded statements are the ones the raw path sent.
    readSourceIdAndPath: (id: string) => sourceAddSql.readSourceIdAndPath({ executeRaw } as never, id),
    listOtherSourcePaths: (id: string) => sourceAddSql.listOtherSourcePaths({ executeRaw } as never, id),
    insertPathSource: (row: sourceAddSql.PathSourceInsert) => sourceAddSql.insertPathSource({ executeRaw } as never, row),
    attachSourceLocalPath: (id: string, path: string, name: string | null, federated: boolean | null) =>
      sourceAddSql.attachSourceLocalPath({ executeRaw } as never, id, path, name, federated),
    readAddedSourceRow: (id: string) => sourceAddSql.readAddedSourceRow({ executeRaw } as never, id),
    readClientOpUsageRows: (days: number) => sourceAddSql.readClientOpUsageRows({ executeRaw } as never, days),
    // fetchSource (sources.ts:135) and the default-search choice (source-default-search.ts:39) read one source through
    // getSource; it runs the real engine-sql member over the recording executeRaw, so it answers from the same fake rows.
    getSource: (id: string) => getSource({ executeRaw } as never, id),
    // `sources list` and `sources remove` read through typed members (source-rows.ts loadAllSources, countSourcePages, and
    // destructive-guard.ts readSourceDeleteImpact / listSourceOAuthClients). Each runs the real engine-sql member over the
    // recording executeRaw, so the recorded statements are the ones those members send.
    listSourceRecords: () => listSourceRecords({ executeRaw } as never),
    countSourcePages: (id: string, opts?: { includeDeleted?: boolean }) => countSourcePages({ executeRaw } as never, id, opts),
    readSourceDeleteImpact: (id: string) => readSourceDeleteImpact(executeRaw as never, id),
    listSourceOAuthClients: (id: string) => listSourceOAuthClients(executeRaw as never, id),
    setConfig,
    transaction: async (fn: (tx: BrainEngine) => Promise<unknown>) => fn(engine),
    // Unused methods throw if called accidentally during these tests.
    getConfig: async () => null,
  } as unknown as BrainEngine;

  return { engine, calls, configSet };
}

// ── add ─────────────────────────────────────────────────────

// Intercept process.exit so unit tests under bun:test don't actually
// exit. Each test that might trigger process.exit() wraps its call in
// `withExitCapture`. We only return when the function under test returns
// or throws; process.exit() is turned into a recoverable throw.
async function withExitCapture(fn: () => Promise<void>): Promise<number | null> {
  const origExit = process.exit;
  let captured: number | null = null;
  process.exit = ((code?: number) => {
    captured = code ?? 0;
    throw new Error('__process_exit__');
  }) as never;
  try {
    await fn();
  } catch (e) {
    if (!(e instanceof Error) || !e.message.includes('__process_exit__')) throw e;
  } finally {
    process.exit = origExit;
  }
  return captured;
}

describe('sources add', () => {
  test('rejects invalid ids', async () => {
    const { engine } = makeStub();
    const code = await withExitCapture(() => runSources(engine, ['add']));
    expect(code).toBe(2);
  });

  test('rejects uppercase / invalid chars in id', async () => {
    const { engine } = makeStub();
    await expect(runSources(engine, ['add', 'BadId', '--path', '/tmp/x'])).rejects.toThrow(/Invalid source id/);
  });

  test('rejects id longer than 32 chars', async () => {
    const { engine } = makeStub();
    const long = 'a'.repeat(33);
    await expect(runSources(engine, ['add', long, '--path', '/tmp/x'])).rejects.toThrow(/Invalid source id/);
  });

  test('inserts a valid source with defaults (a single-user brain federates it, GST-2732)', async () => {
    const { engine, calls } = makeStub({
      'SELECT id, name, local_path, last_commit, last_sync_at, config, created_at': [{
        id: 'gstack',
        name: 'gstack',
        local_path: '/tmp/gstack',
        last_commit: null,
        last_sync_at: null,
        config: '{}',
        created_at: new Date(),
      }],
    });
    await runSources(engine, ['add', 'gstack', '--path', '/tmp/gstack']);
    const insert = calls.find(c => c.sql.includes('INSERT INTO sources'));
    expect(insert).toBeDefined();
    expect(insert!.params[0]).toBe('gstack');
    expect(insert!.params[1]).toBe('gstack'); // name defaults to id
    expect(insert!.params[2]).toBe('/tmp/gstack');
    // A shared brain keeps the old unset default: test/sources-add-default-search.test.ts.
    expect(insert!.params[3]).toBe('{"federated":true}');
  });

  test('--federated sets config.federated = true', async () => {
    const { engine, calls } = makeStub({
      'SELECT id, name, local_path, last_commit, last_sync_at, config, created_at': [{
        id: 'wiki',
        name: 'wiki',
        local_path: '/tmp/wiki',
        last_commit: null,
        last_sync_at: null,
        config: '{"federated":true}',
        created_at: new Date(),
      }],
    });
    await runSources(engine, ['add', 'wiki', '--path', '/tmp/wiki', '--federated']);
    const insert = calls.find(c => c.sql.includes('INSERT INTO sources'));
    expect(insert!.params[3]).toBe('{"federated":true}');
  });

  test('--no-federated sets config.federated = false (isolation opt-in)', async () => {
    const { engine, calls } = makeStub({
      'SELECT id, name, local_path, last_commit, last_sync_at, config, created_at': [{
        id: 'yc-media',
        name: 'yc-media',
        local_path: '/tmp/yc',
        last_commit: null,
        last_sync_at: null,
        config: '{"federated":false}',
        created_at: new Date(),
      }],
    });
    await runSources(engine, ['add', 'yc-media', '--path', '/tmp/yc', '--no-federated']);
    const insert = calls.find(c => c.sql.includes('INSERT INTO sources'));
    expect(insert!.params[3]).toBe('{"federated":false}');
  });

  test('rejects overlapping paths (per eng review finding 4.1)', async () => {
    const { engine } = makeStub({
      'SELECT id, local_path FROM sources WHERE local_path': [
        { id: 'gstack', local_path: '/tmp/gstack' },
      ],
    });
    // New source at /tmp/gstack/plans is inside existing gstack at /tmp/gstack.
    await expect(runSources(engine, ['add', 'plans', '--path', '/tmp/gstack/plans']))
      .rejects.toThrow(/overlaps with existing source "gstack"/);
  });
});

// ── add — #2707 git-repo validation (CLI wiring) ───────────────
//
// Uses a REAL on-disk temp dir (unlike the fake-path tests above) so the
// core addSource git check actually runs; the stub engine still fakes the
// DB round-trip. Confirms --force parses through to opsAddSource.

describe('sources add — #2707 --force flag wiring', () => {
  let plainDir: string;

  beforeEach(() => {
    plainDir = mkdtempSync(join(tmpdir(), 'gbrain-sources-cli-2707-'));
    // GST-2732: a folder outside any repository registers as plain; the refusal is for a repository with nothing committed.
    execFileSync('git', ['-C', plainDir, 'init', '-q']);
  });
  afterEach(() => {
    rmSync(plainDir, { recursive: true, force: true });
  });

  test('rejects a git repository with nothing committed by default', async () => {
    const { engine } = makeStub();
    await expect(runSources(engine, ['add', 'cli-plain', '--path', plainDir]))
      .rejects.toThrow(/not a git repository/);
  });

  test('--force registers the same directory anyway', async () => {
    const { engine, calls } = makeStub({
      'SELECT id, name, local_path, last_commit, last_sync_at, config, created_at': [{
        id: 'cli-forced',
        name: 'cli-forced',
        local_path: plainDir,
        last_commit: null,
        last_sync_at: null,
        config: '{}',
        created_at: new Date(),
      }],
    });
    await runSources(engine, ['add', 'cli-forced', '--path', plainDir, '--force']);
    const insert = calls.find(c => c.sql.includes('INSERT INTO sources'));
    expect(insert).toBeDefined();
    expect(insert!.params[2]).toBe(plainDir);
  });
});

// ── list ────────────────────────────────────────────────────

describe('sources list', () => {
  test('orders default source first, then alphabetical', async () => {
    const { engine, calls } = makeStub({
      'SELECT id, name, local_path, last_commit, last_sync_at, config, created_at': [
        { id: 'default', name: 'default', local_path: null, last_commit: null, last_sync_at: null, config: '{"federated":true}', created_at: new Date() },
      ],
      'COUNT(*)::int AS n FROM pages': [{ n: 0 }],
    });
    await runSources(engine, ['list']);
    const select = calls.find(c => c.sql.includes('ORDER BY (id = \'default\') DESC'));
    expect(select).toBeDefined();
  });

  test('counts only visible pages', async () => {
    const { engine, calls } = makeStub({
      'SELECT id, name, local_path, last_commit, last_sync_at, config, created_at': [
        { id: 'default', name: 'default', local_path: null, last_commit: null, last_sync_at: null, config: '{"federated":true}', created_at: new Date() },
      ],
      'COUNT(*)::int AS n FROM pages': [{ n: 1 }],
    });

    await runSources(engine, ['list']);

    const count = calls.find(c => c.sql.includes('COUNT(*)::int AS n FROM pages'));
    expect(count?.sql).toContain('deleted_at IS NULL');
  });

  test('distinguishes explicit false / absent key / explicit true in the human-readable label', async () => {
    const { engine } = makeStub({
      'SELECT id, name, local_path, last_commit, last_sync_at, config, created_at': [
        { id: 'wiki', name: 'wiki', local_path: '/tmp/wiki', last_commit: null, last_sync_at: null, config: '{"federated":true}', created_at: new Date() },
        { id: 'yc-media', name: 'yc-media', local_path: '/tmp/yc', last_commit: null, last_sync_at: null, config: '{"federated":false}', created_at: new Date() },
        { id: 'gstack', name: 'gstack', local_path: '/tmp/gstack', last_commit: null, last_sync_at: null, config: '{}', created_at: new Date() },
      ],
      'COUNT(*)::int AS n FROM pages': [{ n: 0 }],
    });
    const lines: string[] = [];
    const logSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
    try {
      await runSources(engine, ['list']);
    } finally {
      logSpy.mockRestore();
    }
    const wikiLine = lines.find(l => l.includes('wiki'))!;
    const ycLine = lines.find(l => l.includes('yc-media'))!;
    const gstackLine = lines.find(l => l.includes('gstack'))!;
    // Explicit `federated: true` — unchanged.
    expect(wikiLine).toContain('federated');
    // Explicit `federated: false` (`sources unfederate`) — fully isolated.
    expect(ycLine).toContain('isolated');
    // Absent key (bare `sources add`, config={}) is NOT the same as explicit
    // false: it doesn't appear in others' federated reads, but its own
    // unqualified reads still widen outward (#1434/#2561/#2928). The label
    // must say something other than "isolated", which overstates it.
    expect(gstackLine).not.toContain('isolated');
    expect(gstackLine).toContain('unset');
  });
});

// ── remove ──────────────────────────────────────────────────

describe('sources remove', () => {
  test("refuses to remove the 'default' source", async () => {
    const { engine } = makeStub();
    const code = await withExitCapture(() => runSources(engine, ['remove', 'default', '--yes']));
    expect(code).toBe(2); // agent contract v1 A3: invalid input exits 2 (3 is confirmation_required)
  });

  test('refuses without --yes', async () => {
    const { engine } = makeStub({
      'SELECT id, name, local_path, last_commit, last_sync_at, config, created_at': [
        { id: 'gstack', name: 'gstack', local_path: '/tmp/g', last_commit: null, last_sync_at: null, config: '{}', created_at: new Date() },
      ],
      'COUNT(*)::int AS n FROM pages': [{ n: 10 }],
    });
    const code = await withExitCapture(() => runSources(engine, ['remove', 'gstack']));
    expect(code).toBe(5);
  });

  test('--dry-run reports but does not DELETE', async () => {
    const { engine, calls } = makeStub({
      'SELECT id, name, local_path, last_commit, last_sync_at, config, created_at': [
        { id: 'gstack', name: 'gstack', local_path: '/tmp/g', last_commit: null, last_sync_at: null, config: '{}', created_at: new Date() },
      ],
      'COUNT(*)::int AS n FROM pages': [{ n: 10 }],
    });
    await runSources(engine, ['remove', 'gstack', '--dry-run']);
    const del = calls.find(c => c.sql.startsWith('DELETE FROM sources'));
    expect(del).toBeUndefined();
  });
});

// ── default ─────────────────────────────────────────────────

describe('sources default', () => {
  test("stores id in config key 'sources.default'", async () => {
    const { engine, configSet } = makeStub({
      'SELECT id, name, local_path, last_commit, last_sync_at, config, created_at': [
        { id: 'gstack', name: 'gstack', local_path: null, last_commit: null, last_sync_at: null, config: '{}', created_at: new Date() },
      ],
    });
    await runSources(engine, ['default', 'gstack']);
    expect(configSet).toEqual([{ key: 'sources.default', value: 'gstack' }]);
  });
});

// ── federate / unfederate ──────────────────────────────────

describe('sources federate / unfederate', () => {
  test('federate sets config.federated = true', async () => {
    const { engine, calls } = makeStub({
      'SELECT id, name, local_path, last_commit, last_sync_at, config, created_at': [
        { id: 'gstack', name: 'gstack', local_path: null, last_commit: null, last_sync_at: null, config: '{}', created_at: new Date() },
      ],
    });
    await runSources(engine, ['federate', 'gstack']);
    const upd = calls.find(c => c.sql.includes('UPDATE sources SET config'));
    expect(upd).toBeDefined();
    expect(JSON.parse(upd!.params[0] as string)).toEqual({ federated: true });
  });

  test('unfederate preserves other config keys', async () => {
    const { engine, calls } = makeStub({
      'SELECT id, name, local_path, last_commit, last_sync_at, config, created_at': [
        { id: 'gstack', name: 'gstack', local_path: null, last_commit: null, last_sync_at: null, config: '{"ttl_days":90,"federated":true}', created_at: new Date() },
      ],
    });
    await runSources(engine, ['unfederate', 'gstack']);
    const upd = calls.find(c => c.sql.includes('UPDATE sources SET config'));
    const parsed = JSON.parse(upd!.params[0] as string);
    // Must preserve ttl_days while flipping federated.
    expect(parsed.ttl_days).toBe(90);
    expect(parsed.federated).toBe(false);
  });
});
