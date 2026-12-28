/**
 * #10881: Bulk config reads (`getAllConfig`, `preparationConfigView`) must
 * exclude `transcripts.archive.ledger.*` rows in SQL so megabyte-scale
 * conversation archive ledgers never cross the wire from hosted Postgres.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Protects: `getAllConfig()` (PGLite + Postgres SQL text), `preparationConfigView`,
 *    `withRequestConfigSnapshot`, `snapshotConfigReader`, and `preparationReads`
 *    exclude `transcripts.archive.ledger.*` from bulk config reads while keeping
 *    single-key `getConfig`, `getConfigValues`, `listConfigKeys`, `readArchiveLedger`,
 *    `copyMigrationConfig`, and `quarantineRestoredExecution` intact.
 *  - Fails when: any bulk config read pulls `transcripts.archive.ledger.*` rows,
 *    a snapshot wrapper hides single-key reads of a ledger key (returning false null),
 *    or engine migration drops archive ledger rows.
 *  - Why existing coverage misses it: existing config snapshot tests only write
 *    tiny non-ledger keys and never assert exclusion of `transcripts.archive.ledger.*`.
 *  - Seam: `PostgresEngine` SQL-text check uses `makeFakeSql`; live Postgres server-side
 *    filtering is proven in `test/e2e/config-bulk-exclude-archive-ledger-postgres.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { snapshotConfigReader, withRequestConfigSnapshot } from '../src/core/config-snapshot.ts';
import { preparationConfigView } from '../src/core/persistence/config-snapshot.ts';
import { preparationReads } from '../src/core/persistence/group-publish.ts';
import { readArchiveLedger } from '../src/core/transcripts/archive.ts';
import { copyMigrationConfig } from '../src/commands/migrate-engine.ts';
import { quarantineRestoredExecution } from '../src/core/backup/quarantine.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

const LEDGER_A = 'transcripts.archive.ledger.conversations.claude-code.0123456789abcdef.2026-12-01';
const LEDGER_B = 'transcripts.archive.ledger.conversations.codex.fedcba9876543210.2026-12-02';
const BIG_IDS = Array.from({ length: 1_500 }, (_, i) => `msg-${String(i).padStart(4, '0')}-abcdef123456`);
const BIG_LEDGER_VALUE = JSON.stringify({
  hash: 'sha256-example-a',
  slug: 'conversations/claude-code/2026-12-01/0123456789abcdef',
  complete: true,
  ids: BIG_IDS,
});
const SMALL_LEDGER_VALUE = JSON.stringify({
  hash: 'sha256-example-b',
  slug: 'conversations/codex/2026-12-02/fedcba9876543210',
  complete: true,
  ids: ['msg-0001'],
});

let engine: PGLiteEngine;
let migrationTarget: PGLiteEngine;
let restoreEngine: PGLiteEngine;
const capturedSql: string[] = [];
const restoreSql: string[] = [];

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();

  await engine.setConfig('transcripts.archive.enabled', 'true');
  await engine.setConfig('transcripts.archive.source', 'conversations');
  await engine.setConfig('transcripts.archive.timezone', 'America/Los_Angeles');
  await engine.setConfig('transcripts.archive.audience.conversations', 'personal');
  await engine.setConfig('search.mode', 'balanced');
  await engine.setConfig(LEDGER_A, BIG_LEDGER_VALUE);
  await engine.setConfig(LEDGER_B, SMALL_LEDGER_VALUE);

  const db = (engine as unknown as { db: { query: (sql: string, params?: unknown[]) => Promise<unknown> } }).db;
  const origQuery = db.query.bind(db);
  db.query = (sql: string, params?: unknown[]) => {
    if (/\bFROM\s+config\b/i.test(sql)) capturedSql.push(sql.replace(/\s+/g, ' ').trim());
    return origQuery(sql, params);
  };

  migrationTarget = new PGLiteEngine();
  await migrationTarget.connect({});
  await migrationTarget.initSchema();

  restoreEngine = new PGLiteEngine();
  await restoreEngine.connect({});
  await restoreEngine.initSchema();
  await restoreEngine.setConfig(LEDGER_A, BIG_LEDGER_VALUE);
  await restoreEngine.setConfig('connectors.chatgpt.auto_sync', 'true');
  const restoreDb = (restoreEngine as unknown as { db: { query: (sql: string, params?: unknown[]) => Promise<unknown> } }).db;
  const origRestoreQuery = restoreDb.query.bind(restoreDb);
  restoreDb.query = (sql: string, params?: unknown[]) => {
    if (/\bFROM\s+config\b/i.test(sql)) restoreSql.push(sql.replace(/\s+/g, ' ').trim());
    return origRestoreQuery(sql, params);
  };
}, 60_000);

afterAll(async () => {
  await restoreEngine?.disconnect();
  await migrationTarget?.disconnect();
  await engine?.disconnect();
});

describe('bulk config reads exclude transcripts.archive.ledger.* (#10881)', () => {
  test('PGLiteEngine.getAllConfig filters archive ledgers in SQL while keeping adjacent archive settings', async () => {
    capturedSql.length = 0;
    const all = await engine.getAllConfig();

    expect(all[LEDGER_A]).toBeUndefined();
    expect(all[LEDGER_B]).toBeUndefined();
    expect(Object.keys(all).filter(k => k.startsWith('transcripts.archive.ledger.'))).toEqual([]);
    expect(all['transcripts.archive.enabled']).toBe('true');
    expect(all['transcripts.archive.source']).toBe('conversations');
    expect(all['transcripts.archive.timezone']).toBe('America/Los_Angeles');
    expect(all['transcripts.archive.audience.conversations']).toBe('personal');
    expect(all['search.mode']).toBe('balanced');

    expect(capturedSql).toEqual([
      "SELECT key, value FROM config WHERE key NOT LIKE 'transcripts.archive.ledger.%'",
    ]);
  });

  test('PostgresEngine.getAllConfig sends server-side NOT LIKE filter in SQL', async () => {
    const fake = makeFakeSql(() => [
      { key: 'search.mode', value: 'balanced' },
      { key: 'transcripts.archive.enabled', value: 'true' },
    ]);
    const pg = new PostgresEngine();
    (pg as unknown as { _sql: unknown })._sql = fake.sql;

    const all = await pg.getAllConfig();
    expect(all).toEqual({
      'search.mode': 'balanced',
      'transcripts.archive.enabled': 'true',
    });
    const texts = fake.statements().map(s => s.text.replace(/\s+/g, ' ').trim());
    expect(texts).toEqual([
      "SELECT key, value FROM config WHERE key NOT LIKE 'transcripts.archive.ledger.%'",
    ]);
  });

  test('preparationConfigView excludes ledger rows in SQL and falls through live for single-key ledger reads', async () => {
    capturedSql.length = 0;
    const view = await preparationConfigView(engine);

    expect(capturedSql).toEqual([
      "SELECT key,value FROM config WHERE key NOT LIKE 'transcripts.archive.ledger.%'",
    ]);

    const bulk = await view.getAllConfig();
    expect(bulk[LEDGER_A]).toBeUndefined();
    expect(bulk['search.mode']).toBe('balanced');

    // Normal key comes from the snapshot without hitting the DB again.
    capturedSql.length = 0;
    expect(await view.getConfig('search.mode')).toBe('balanced');
    expect(await view.executeRaw<{ value: string }>('SELECT value FROM config WHERE key=$1', ['search.mode'])).toEqual([
      { value: 'balanced' },
    ]);
    expect(capturedSql).toEqual([]);

    // Single-key read of an excluded ledger key falls through live instead of returning a false null.
    expect(await view.getConfig(LEDGER_A)).toBe(BIG_LEDGER_VALUE);
    expect(await view.executeRaw<{ value: string }>('SELECT value FROM config WHERE key=$1', [LEDGER_B])).toEqual([
      { value: SMALL_LEDGER_VALUE },
    ]);
    expect(capturedSql.length).toBe(2);
  });

  test('withRequestConfigSnapshot, snapshotConfigReader, and preparationReads exclude ledgers from bulk reads without hiding single-key ledger reads', async () => {
    const liveKey = 'transcripts.archive.ledger.conversations.claude-code.aaaaaaaaaaaaaaaa.2026-12-02';
    const liveVal = JSON.stringify({ hash: 'sha-live', complete: true });

    await withRequestConfigSnapshot(engine, async () => {
      const bulk = await engine.getAllConfig();
      expect(bulk[LEDGER_A]).toBeUndefined();
      expect(bulk['search.mode']).toBe('balanced');

      // Existing ledger row is still readable via getConfig inside the snapshot.
      expect(await engine.getConfig(LEDGER_A)).toBe(BIG_LEDGER_VALUE);

      // Writing a new ledger key inside a request snapshot does not pollute getAllConfig,
      // and single-key getConfig sees the written value live.
      await engine.setConfig(liveKey, liveVal);
      expect((await engine.getAllConfig())[liveKey]).toBeUndefined();
      expect(await engine.getConfig(liveKey)).toBe(liveVal);
    });
    await engine.unsetConfig(liveKey);

    const reader = await snapshotConfigReader(engine);
    expect(reader).not.toBeNull();
    expect(await reader!.getConfig('search.mode')).toBe('balanced');
    expect(await reader!.getConfig(LEDGER_A)).toBe(BIG_LEDGER_VALUE);

    const groupView = preparationReads(engine);
    expect((await groupView.getAllConfig())[LEDGER_A]).toBeUndefined();
    expect(await groupView.getConfig('search.mode')).toBe('balanced');
    expect(await groupView.getConfig(LEDGER_A)).toBe(BIG_LEDGER_VALUE);
  });

  test('readArchiveLedger, getConfig, getConfigValues, and listConfigKeys still read archive ledgers intact', async () => {
    const entries = await readArchiveLedger(engine, 'conversations');
    expect(entries.map(e => `${e.harness}.${e.conversation_key_hash}.${e.day}`).sort()).toEqual([
      'claude-code.0123456789abcdef.2026-12-01',
      'codex.fedcba9876543210.2026-12-02',
    ]);
    expect(await engine.getConfig(LEDGER_A)).toBe(BIG_LEDGER_VALUE);
    expect(await engine.listConfigKeys('transcripts.archive.ledger.')).toEqual([LEDGER_A, LEDGER_B]);
    expect(await engine.getConfigValues([LEDGER_A, 'search.mode'])).toEqual([
      { key: 'search.mode', value: 'balanced' },
      { key: LEDGER_A, value: BIG_LEDGER_VALUE },
    ]);
  });

  test('copyMigrationConfig preserves transcripts.archive.ledger.* rows in full (data-loss guard)', async () => {
    await copyMigrationConfig(engine, migrationTarget);
    expect(await migrationTarget.getConfig(LEDGER_A)).toBe(BIG_LEDGER_VALUE);
    expect(await migrationTarget.getConfig(LEDGER_B)).toBe(SMALL_LEDGER_VALUE);
    expect(await migrationTarget.getConfig('search.mode')).toBe('balanced');
    expect((await migrationTarget.getAllConfig())[LEDGER_A]).toBeUndefined();
  });

  test('quarantineRestoredExecution filters archive ledger rows out of its settings scan and leaves them untouched', async () => {
    restoreSql.length = 0;
    await quarantineRestoredExecution(restoreEngine, {
      sources: [{ id: 'default', local_path: null, managed_relative_path: null }],
      originalRoot: '/tmp/orig-home',
      root: '/tmp/new-home',
      managedPaths: [],
      restoreId: 'restore-10881',
    });
    expect(restoreSql).toContain("SELECT key, value FROM config WHERE key NOT LIKE 'transcripts.archive.ledger.%'");
    expect(await restoreEngine.getConfig(LEDGER_A)).toBe(BIG_LEDGER_VALUE);
    expect(await restoreEngine.getConfig('connectors.chatgpt.auto_sync')).toBe('false');
  });

  test('live ledger fallthrough forwards timeoutMs options across preparationConfigView, preparationReads, and snapshotConfigReader', async () => {
    const seen: Array<{ key: string; opts: { timeoutMs?: number } | undefined }> = [];
    const spy = new Proxy(engine, {
      get(target, prop) {
        if (prop === 'getConfig') {
          return (key: string, opts?: { timeoutMs?: number }) => {
            seen.push({ key, opts });
            return target.getConfig(key, opts);
          };
        }
        const member = Reflect.get(target, prop, target);
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });

    const prepView = await preparationConfigView(spy);
    expect(await prepView.getConfig(LEDGER_A, { timeoutMs: 500 })).toBe(BIG_LEDGER_VALUE);

    const groupView = preparationReads(spy);
    expect(await groupView.getConfig(LEDGER_A, { timeoutMs: 750 })).toBe(BIG_LEDGER_VALUE);

    const snapReader = await snapshotConfigReader(spy);
    expect(await snapReader!.getConfig(LEDGER_A, { timeoutMs: 900 })).toBe(BIG_LEDGER_VALUE);

    expect(seen).toEqual([
      { key: LEDGER_A, opts: { timeoutMs: 500 } },
      { key: LEDGER_A, opts: { timeoutMs: 750 } },
      { key: LEDGER_A, opts: { timeoutMs: 900 } },
    ]);
  });
});
