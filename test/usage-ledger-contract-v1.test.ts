/**
 * Wave 1B (GST-5756): Golden fixture conformance, SQLite sidecar invariants,
 * canonical pricing, unknown-model null cost, unknown-legacy cache counters,
 * bounded crash-safe spool, WAL-snapshot idempotent AlphaClaw import, and
 * CLI --contract v1 + per-subcommand fail-closed flag allowlists.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CANONICAL_PRICING, CANONICAL_PRICING_VERSION } from '../src/core/model-pricing.ts';
import {
  USAGE_CONTRACT_VERSION,
  USAGE_SCHEMA_VERSION,
  UsageLedgerError,
  appendSpoolEvent,
  drainHarnessSpool,
  importAlphaClawUsageDb,
  ingestUsageRecords,
  openUsageLedger,
  priceUsageEvent,
  queryCacheHealth,
  queryRuns,
  querySessionDetail,
  querySessionTimeSeries,
  querySessions,
  queryStatus,
  querySummary,
  resolveUsageDbPath,
} from '../src/core/usage-ledger/index.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { WAVE1B_FIXTURES as FIXTURES, WAVE1B_FIXTURES_SHA256 } from './fixtures/usage-ledger/wave1b-contract-v1.fixtures.ts';

const TS_DEC07_00 = Date.parse('2026-12-07T00:00:00.000Z');
const TS_DEC07_CUTOFF = Date.parse('2026-12-07T13:26:40.000Z');
const TS_DEC08_00 = Date.parse('2026-12-08T00:00:00.000Z');
const TS_DEC08_01 = Date.parse('2026-12-08T00:01:00.000Z');
const TS_DEC08_05 = Date.parse('2026-12-08T00:05:00.000Z');

const ROOT = mkdtempSync(join(tmpdir(), 'gbrain-usage-ledger-v1-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

function makeHome(name: string): string {
  const dir = join(ROOT, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('Wave 1B canonical pricing conformance (--contract v1)', () => {
  test('frozen golden fixture object matches canonical SHA-256 byte-for-byte', () => {
    const digest = createHash('sha256').update(`${JSON.stringify(FIXTURES, null, 2)}\n`).digest('hex');
    expect(digest).toBe(WAVE1B_FIXTURES_SHA256);
  });

  test('CANONICAL_PRICING_VERSION and canonical_pricing_subset match src/core/model-pricing.ts', () => {
    expect(CANONICAL_PRICING_VERSION).toBe(FIXTURES.pricing_version);
    for (const [key, expectedRow] of Object.entries(FIXTURES.canonical_pricing_subset as Record<string, Record<string, unknown>>)) {
      const actual = CANONICAL_PRICING[key] as unknown as Record<string, unknown>;
      expect(actual, `missing canonical pricing key: ${key}`).toBeDefined();
      for (const [field, expVal] of Object.entries(expectedRow)) {
        if (typeof expVal === 'number') {
          expect(Math.abs((actual[field] as number) - expVal), `${key}.${field}`).toBeLessThan(1e-9);
        } else if (expVal && typeof expVal === 'object') {
          const actualNested = actual[field] as Record<string, number>;
          for (const [nf, nv] of Object.entries(expVal as Record<string, number>)) {
            expect(Math.abs(actualNested[nf] - nv), `${key}.${field}.${nf}`).toBeLessThan(1e-9);
          }
        }
      }
    }
  });

  for (const tc of FIXTURES.pricing_cases) {
    test(`golden pricing case: ${tc.name}`, () => {
      const priced = priceUsageEvent({
        provider: tc.event.provider,
        model: tc.event.model,
        resolved_ref: tc.event.resolved_ref,
        input_tokens: tc.event.input_tokens,
        output_tokens: tc.event.output_tokens,
        cache_read_tokens: tc.event.cache_read_tokens,
        cache_write_tokens: tc.event.cache_write_tokens,
      });

      expect(priced.pricing_version).toBe(tc.expected.pricing_version);
      expect(priced.pricing_status).toBe(tc.expected.pricing_status);
      if (tc.expected.rates_per_mtok === null) {
        expect(priced.rates_per_mtok).toBeNull();
      } else {
        expect(priced.rates_per_mtok).toMatchObject(tc.expected.rates_per_mtok);
      }

      for (const field of ['input_cost_usd', 'output_cost_usd', 'cache_read_cost_usd', 'cache_write_cost_usd', 'cost_usd'] as const) {
        const exp = tc.expected[field];
        if (exp === null) {
          expect(priced[field]).toBeNull();
        } else {
          expect(typeof priced[field]).toBe('number');
          expect(Math.abs((priced[field] as number) - exp)).toBeLessThan(1e-9);
        }
      }
    });
  }

  test('router/proxy prefixes never reprice onto native vendor rows', () => {
    for (const [provider, model] of [
      ['openrouter', 'anthropic/claude-opus-5-5'],
      ['litellm', 'claude-opus-5-5'],
      ['together', 'claude-sonnet-5-5'],
    ] as const) {
      const priced = priceUsageEvent({
        provider,
        model,
        input_tokens: 10000,
        output_tokens: 2000,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
      });
      expect(priced.pricing_status).toBe('unknown');
      expect(priced.cost_usd).toBeNull();
      expect(priced.rates_per_mtok).toBeNull();
    }

    // Omitted provider + recognizable bare model + explicit router resolved_ref -> unknown, never native!
    const routedViaRef = priceUsageEvent({
      provider: '',
      model: 'claude-opus-5-5',
      resolved_ref: 'openrouter/anthropic/claude-opus-5-5',
      input_tokens: 10000,
      output_tokens: 2000,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
    });
    expect(routedViaRef.pricing_status).toBe('unknown');
    expect(routedViaRef.cost_usd).toBeNull();
    expect(routedViaRef.rates_per_mtok).toBeNull();
  });
});

describe('Wave 1B storage invariants & degraded schema handling', () => {
  test('usage.sqlite uses 0600 mode, WAL, busy_timeout=5000, secure_delete=ON, user_version=1', () => {
    const home = makeHome('storage-invariants');
    const db = openUsageLedger({ gbrainHome: home });
    try {
      const dbPath = resolveUsageDbPath({ gbrainHome: home });
      expect(dbPath).toBe(join(home, '.gbrain', 'usage.sqlite'));
      expect(existsSync(dbPath)).toBe(true);
      if (process.platform !== 'win32') {
        expect(statSync(dbPath).mode & 0o777).toBe(0o600);
      }
      const journalMode = (db.query('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode.toLowerCase();
      const userVersion = (db.query('PRAGMA user_version').get() as { user_version: number }).user_version;
      const secureDelete = (db.query('PRAGMA secure_delete').get() as { secure_delete: number }).secure_delete;
      expect(journalMode).toBe('wal');
      expect(userVersion).toBe(USAGE_SCHEMA_VERSION);
      expect(secureDelete).toBe(1);
    } finally {
      db.close();
    }
  });

  test('refuses newer PRAGMA user_version with usage_schema_too_new envelope', () => {
    const home = makeHome('schema-too-new');
    const dbPath = resolveUsageDbPath({ gbrainHome: home });
    mkdirSync(join(home, '.gbrain'), { recursive: true, mode: 0o700 });
    const raw = new Database(dbPath);
    raw.exec('PRAGMA user_version = 99;');
    raw.close();

    let caught: unknown = null;
    try {
      openUsageLedger({ gbrainHome: home });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UsageLedgerError);
    const env = (caught as UsageLedgerError).toEnvelope();
    expect(env).toMatchObject({
      ok: false,
      contract_version: USAGE_CONTRACT_VERSION,
      degraded: true,
      code: 'usage_schema_too_new',
      retryable: false,
    });
  });
});

describe('Wave 1B golden idempotency & cache-health conformance', () => {
  test('golden idempotency case 1: legacy unknown-legacy + (source_db_id, source_row_id) overlap dedupe', () => {
    const tc = FIXTURES.idempotency_cases[0];
    const home = makeHome('idempotency-1');

    const first = ingestUsageRecords(tc.first_batch, { gbrainHome: home });
    expect(first.inserted).toBe(2);
    expect(first.deduplicated).toBe(0);

    const overlap = ingestUsageRecords(tc.overlap_reimport_batch, { gbrainHome: home });
    expect(overlap.inserted).toBe(0);
    expect(overlap.deduplicated).toBe(tc.expected.deduplicated_count);

    const summary = querySummary({ gbrainHome: home, days: 30, timeZone: 'UTC', nowMs: TS_DEC08_05 });
    expect(summary.summary.totals.turnCount).toBe(tc.expected.stored_event_count);
    expect(summary.summary.totals.totalTokens).toBe(tc.expected.total_tokens);
    expect(Math.abs(summary.summary.totals.knownCostUsd - tc.expected.known_cost_usd)).toBeLessThan(1e-9);
    expect(summary.summary.totals.costUsd).not.toBeNull();
    expect(Math.abs((summary.summary.totals.costUsd as number) - tc.expected.cost_usd)).toBeLessThan(1e-9);
    expect(summary.summary.totals.measuredCacheEvents).toBe(tc.expected.measured_cache_events);
    expect(summary.summary.totals.unknownLegacyCacheEvents).toBe(tc.expected.unknown_legacy_events);

    const cacheHealth = queryCacheHealth({ gbrainHome: home, days: 30, timeZone: 'UTC', nowMs: TS_DEC08_05 });
    expect(cacheHealth.cache_health.measured_events).toBe(tc.expected.measured_cache_events);
    expect(cacheHealth.cache_health.unknown_legacy_events).toBe(tc.expected.unknown_legacy_events);
    expect(cacheHealth.cache_health.measured_cache_hit_rate).not.toBeNull();
    expect(Math.abs((cacheHealth.cache_health.measured_cache_hit_rate as number) - tc.expected.measured_cache_hit_rate)).toBeLessThan(1e-9);
  });

  test('golden idempotency case 2: independent second harness (claude_code) cross-observer dedupe', () => {
    const tc = FIXTURES.idempotency_cases[1];
    const home = makeHome('idempotency-2');

    const first = ingestUsageRecords(tc.first_batch, { gbrainHome: home });
    expect(first.inserted).toBe(1);
    const second = ingestUsageRecords(tc.duplicate_observer_batch, { gbrainHome: home });
    expect(second.inserted).toBe(0);
    expect(second.deduplicated).toBe(tc.expected.deduplicated_count);

    const summary = querySummary({ gbrainHome: home, days: 30, timeZone: 'UTC', nowMs: TS_DEC08_05 });
    expect(summary.summary.totals.turnCount).toBe(tc.expected.stored_event_count);
    expect(summary.summary.totals.totalTokens).toBe(tc.expected.total_tokens);
    expect(Math.abs(summary.summary.totals.knownCostUsd - tc.expected.known_cost_usd)).toBeLessThan(1e-9);
    expect(Math.abs((summary.summary.totals.costUsd as number) - tc.expected.cost_usd)).toBeLessThan(1e-9);
  });

  test('golden CLI response example: summary_with_unknown_model & status', () => {
    const home = makeHome('summary-unknown-model');
    const opusEvent = FIXTURES.pricing_cases[0].event;
    const unknownEvent = FIXTURES.pricing_cases[3].event;

    ingestUsageRecords([opusEvent, unknownEvent], { gbrainHome: home });
    const summaryRes = querySummary({ gbrainHome: home, days: 30, timeZone: 'UTC', nowMs: TS_DEC08_05 });
    const expected = FIXTURES.cli_response_examples.summary_with_unknown_model;

    expect(summaryRes.ok).toBe(true);
    expect(summaryRes.contract_version).toBe('v1');
    expect(summaryRes.pricing_version).toBe(expected.pricing_version);
    expect(summaryRes.summary.days).toBe(expected.summary.days);
    expect(summaryRes.summary.timeZone).toBe(expected.summary.timeZone);
    expect(summaryRes.summary.totals).toMatchObject(expected.summary.totals);
    expect(summaryRes.summary.harnesses[0]).toMatchObject(expected.summary.harnesses[0]);
    expect(summaryRes.summary.clients).toHaveLength(2);
    expect(summaryRes.summary.clients.find(c => c.client === 'ghome')).toMatchObject(expected.summary.clients[0]);
    expect(summaryRes.summary.clients.find(c => c.client === 'web')).toMatchObject(expected.summary.clients[1]);
  });
});

describe('Wave 1B bounded spool + WAL-snapshot idempotent import-alphaclaw', () => {
  test('bounded spool evicts oldest records deterministically and surfaces dropped_events/dropped_bytes in status', () => {
    const home = makeHome('bounded-spool');
    const spoolDir = join(home, '.gbrain', 'usage-spool', 'openclaw');
    const baseEvent = FIXTURES.pricing_cases[0].event;

    for (let i = 1; i <= 5; i++) {
      appendSpoolEvent(
        {
          ...baseEvent,
          event_id: `oc:spool-cap:usage_events:${i}`,
          source_db_id: 'spool-cap',
          source_row_id: i,
          timestamp_ms: TS_DEC08_00 + i * 1000,
        },
        { spoolDir, maxBytes: 1200, maxAgeDays: 7, nowMs: TS_DEC08_00 + 10_000 },
      );
    }

    const drained = drainHarnessSpool('openclaw', { gbrainHome: home, spoolDir });
    expect(drained.dropped_events).toBeGreaterThan(0);
    expect(drained.dropped_bytes).toBeGreaterThan(0);
    expect(drained.inserted).toBeGreaterThan(0);
    expect(drained.inserted).toBeLessThan(5);

    const status = queryStatus({ gbrainHome: home });
    expect(status.harnesses.openclaw.dropped_events).toBe(drained.dropped_events);
    expect(status.harnesses.openclaw.dropped_bytes).toBe(drained.dropped_bytes);
    expect(status.harnesses.openclaw.usage_events).toBe(drained.inserted);
  });

  test('appendSpoolEvent arriving mid-drain is preserved in fresh segment and ingested on next drain', () => {
    const home = makeHome('spool-drain-race');
    const spoolDir = join(home, '.gbrain', 'usage-spool', 'openclaw');
    const baseEvent = FIXTURES.pricing_cases[0].event;
    const recA = { ...baseEvent, event_id: 'oc:race:usage_events:1', source_db_id: 'race', source_row_id: 1, timestamp_ms: TS_DEC08_00 };
    const recB = { ...baseEvent, event_id: 'oc:race:usage_events:2', source_db_id: 'race', source_row_id: 2, timestamp_ms: TS_DEC08_01 };

    appendSpoolEvent(recA, { spoolDir, nowMs: TS_DEC08_01 });
    const first = drainHarnessSpool('openclaw', {
      gbrainHome: home,
      spoolDir,
      nowMs: TS_DEC08_01,
      onBeforeIngest: () => {
        // Simulate concurrent writer appending while first drain is ingesting claimed segment
        appendSpoolEvent(recB, { spoolDir, nowMs: TS_DEC08_01 + 500 });
      },
    });
    expect(first.inserted).toBe(1);

    const second = drainHarnessSpool('openclaw', { gbrainHome: home, spoolDir, nowMs: TS_DEC08_01 + 1000 });
    expect(second.inserted).toBe(1);
    expect(queryStatus({ gbrainHome: home }).harnesses.openclaw.usage_events).toBe(2);
  });

  test('rotated spool segments use rotation-time currentNow filename so day-6 records are not evicted early', () => {
    const home = makeHome('spool-rotation-now');
    const spoolDir = join(home, '.gbrain', 'usage-spool', 'openclaw');
    const baseEvent = FIXTURES.pricing_cases[0].event;
    const dayMs = 24 * 60 * 60 * 1000;
    const day6RecordTs = TS_DEC08_00 - 6 * dayMs;
    const rotateNowMs = TS_DEC08_00;

    // Append with low rotateBytes to force immediate rotation at rotateNowMs
    appendSpoolEvent(
      { ...baseEvent, event_id: 'oc:rot:usage_events:1', source_db_id: 'rot', source_row_id: 1, timestamp_ms: day6RecordTs },
      { spoolDir, maxBytes: 100_000, rotateBytes: 256, maxAgeDays: 7, nowMs: rotateNowMs },
    );

    // 2 days later (record timestamp would be 8 days old, but rotation timestamp is only 2 days old!)
    const laterNowMs = rotateNowMs + 2 * dayMs;
    appendSpoolEvent(
      { ...baseEvent, event_id: 'oc:rot:usage_events:2', source_db_id: 'rot', source_row_id: 2, timestamp_ms: laterNowMs },
      { spoolDir, maxBytes: 100_000, rotateBytes: 100_000, maxAgeDays: 7, nowMs: laterNowMs },
    );

    const drained = drainHarnessSpool('openclaw', { gbrainHome: home, spoolDir, nowMs: laterNowMs });
    expect(drained.inserted).toBe(2);
    expect(drained.dropped_events).toBe(0);
  });

  test('poison spool line is quarantined without wedging later segments and arbitrary *.jsonl files are never renamed', () => {
    const home = makeHome('spool-poison-isolation');
    const spoolDir = join(home, '.gbrain', 'usage-spool', 'openclaw');
    mkdirSync(spoolDir, { recursive: true, mode: 0o700 });
    const baseEvent = FIXTURES.pricing_cases[0].event;
    const goodEv = { ...baseEvent, event_id: 'oc:poison-ok:usage_events:1', source_db_id: 'poison-ok', source_row_id: 1, timestamp_ms: TS_DEC08_00 };

    // Segment 1 has one valid line + one torn/corrupt line + one bogus record_type
    const seg1 = join(spoolDir, `seg-${TS_DEC08_00}-0000.jsonl`);
    writeFileSync(
      seg1,
      [
        JSON.stringify(goodEv),
        JSON.stringify({ ...goodEv, event_id: 'oc:poison-obj:1', source_db_id: { bad: true } }),
        '{"contract_version":"v1","record_type":',
        '{"contract_version":"v1","record_type":"usage_evnt"}',
      ].join('\n') + '\n',
      'utf8',
    );
    // Segment 2 has a valid record that must still drain cleanly!
    const goodEv2 = { ...baseEvent, event_id: 'oc:poison-ok:usage_events:2', source_db_id: 'poison-ok', source_row_id: 2, timestamp_ms: TS_DEC08_01 };
    writeFileSync(join(spoolDir, `seg-${TS_DEC08_01}-0000.jsonl`), JSON.stringify(goodEv2) + '\n', 'utf8');
    // Unrelated *.jsonl file must NEVER be renamed or touched by drain
    const unrelated = join(spoolDir, 'not-a-spool-transcript.jsonl');
    writeFileSync(unrelated, '{"type":"user"}\n', 'utf8');

    const drained = drainHarnessSpool('openclaw', { gbrainHome: home, spoolDir, nowMs: TS_DEC08_05 });
    expect(drained.usage_events.inserted).toBe(2);
    expect(drained.dropped_events).toBe(3);

    // Legacy events.jsonl is never touched or unlinked by appendSpoolEvent (so a legacy writer
    // holding an open fd cannot lose appends), and drainHarnessSpool consumes both files cleanly.
    const legacyFile = join(spoolDir, 'events.jsonl');
    const legacyEv = { ...baseEvent, event_id: 'oc:legacy-claim:1', source_db_id: 'leg', source_row_id: 1, timestamp_ms: TS_DEC08_05 };
    writeFileSync(legacyFile, JSON.stringify(legacyEv) + '\n', 'utf8');
    appendSpoolEvent(
      { ...baseEvent, event_id: 'oc:legacy-claim:2', source_db_id: 'leg', source_row_id: 2, timestamp_ms: TS_DEC08_05 + 1000 },
      { spoolDir, nowMs: TS_DEC08_05 + 1000 },
    );
    expect(existsSync(legacyFile)).toBe(true);
    const drainedLegacy = drainHarnessSpool('openclaw', { gbrainHome: home, spoolDir, nowMs: TS_DEC08_05 + 2000 });
    expect(drainedLegacy.usage_events.inserted).toBe(2);
    expect(existsSync(legacyFile)).toBe(false);

    // SQLite constraint rejection inside a multi-row segment falls back to per-row quarantine so
    // valid rows in the same segment still commit rather than rolling back as retryable.
    const trigHome = makeHome('spool-constraint-fallback');
    const trigSpool = join(trigHome, '.gbrain', 'usage-spool', 'openclaw');
    mkdirSync(trigSpool, { recursive: true, mode: 0o700 });
    const trigDb = openUsageLedger({ gbrainHome: trigHome });
    trigDb.exec(`
      CREATE TRIGGER reject_poison_ev BEFORE INSERT ON usage_events
      WHEN NEW.event_id = 'oc:trigger-bad:1'
      BEGIN SELECT RAISE(ABORT, 'poison row rejected'); END;
    `);
    trigDb.close();
    const trigSeg = join(trigSpool, `seg-${TS_DEC08_05}-0000.jsonl`);
    writeFileSync(
      trigSeg,
      [
        JSON.stringify({ ...baseEvent, event_id: 'oc:trigger-good:1', source_db_id: 'tr', source_row_id: 1, timestamp_ms: TS_DEC08_05 }),
        JSON.stringify({ ...baseEvent, event_id: 'oc:trigger-bad:1', source_db_id: 'tr', source_row_id: 2, timestamp_ms: TS_DEC08_05 + 1000 }),
        JSON.stringify({ ...baseEvent, event_id: 'oc:trigger-good:2', source_db_id: 'tr', source_row_id: 3, timestamp_ms: TS_DEC08_05 + 2000 }),
      ].join('\n') + '\n',
      'utf8',
    );
    const trigDrained = drainHarnessSpool('openclaw', { gbrainHome: trigHome, spoolDir: trigSpool, nowMs: TS_DEC08_05 + 5000 });
    expect(trigDrained.usage_events.inserted).toBe(2);
    expect(trigDrained.dropped_events).toBe(1);
    expect(existsSync(`${trigSeg}.rejected`)).toBe(true);
    expect(drained.dropped_bytes).toBeGreaterThan(0);
    expect(existsSync(seg1)).toBe(false);
    expect(existsSync(`${seg1}.rejected`)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    expect(readdirSync(spoolDir).some((f) => f.endsWith('.draining'))).toBe(false);

    // appendSpoolEvent rejects invalid records up front so the writer cannot emit poison
    expect(() =>
      appendSpoolEvent({ ...goodEv, model: '' }, { spoolDir, nowMs: TS_DEC08_05 }),
    ).toThrow(UsageLedgerError);
    expect(() =>
      ingestUsageRecords([{ ...goodEv, event_id: 'oc:bad-ts:1', timestamp_ms: 0 }], { gbrainHome: home }),
    ).toThrow(UsageLedgerError);
    expect(() =>
      ingestUsageRecords([{ ...goodEv, event_id: 'oc:bad-tok:1', input_tokens: -5 }], { gbrainHome: home }),
    ).toThrow(UsageLedgerError);

    // Bounded quarantine retention: repeated malformed drains never exceed maxBytes,
    // and expired *.rejected files (>maxAgeDays) are aged out on both drain and append.
    const qHome = makeHome('spool-quarantine-retention');
    const qSpool = join(qHome, '.gbrain', 'usage-spool', 'openclaw');
    mkdirSync(qSpool, { recursive: true, mode: 0o700 });
    const badLine = JSON.stringify({ contract_version: 'v1', record_type: 'usage_evnt', pad: 'x'.repeat(220) }) + '\n';
    const dayMs = 24 * 60 * 60 * 1000;
    for (let i = 0; i < 4; i++) {
      writeFileSync(join(qSpool, `seg-${TS_DEC08_00 + i * 1000}-0000.jsonl`), badLine, 'utf8');
      drainHarnessSpool('openclaw', { gbrainHome: qHome, spoolDir: qSpool, maxBytes: 400, maxAgeDays: 7, nowMs: TS_DEC08_00 + i * 1000 });
    }
    const afterCapFiles = readdirSync(qSpool).filter((f) => f.endsWith('.rejected'));
    const afterCapBytes = afterCapFiles.reduce((acc, f) => acc + statSync(join(qSpool, f)).size, 0);
    expect(afterCapFiles.length).toBeGreaterThan(0);
    expect(afterCapBytes).toBeLessThanOrEqual(400);

    // 8 days later, expired *.rejected files are evicted on append without dropping fresh valid events.
    const afterExpiryNow = TS_DEC08_00 + 8 * dayMs;
    appendSpoolEvent(
      { ...baseEvent, event_id: 'oc:after-q-expiry:1', source_db_id: 'q', source_row_id: 1, timestamp_ms: afterExpiryNow },
      { spoolDir: qSpool, maxBytes: 2048, maxAgeDays: 7, nowMs: afterExpiryNow },
    );
    expect(readdirSync(qSpool).filter((f) => f.endsWith('.rejected'))).toEqual([]);
  });

  test('WAL-snapshot import-alphaclaw handles legacy unknown-legacy cutoff, high-water mark, and live overlap', () => {
    const home = makeHome('alphaclaw-import');
    const sourcePath = join(ROOT, 'alphaclaw-source.db');
    const srcDb = new Database(sourcePath);
    srcDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE usage_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        session_id TEXT,
        session_key TEXT,
        run_id TEXT,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE tool_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp INTEGER NOT NULL,
        session_id TEXT,
        session_key TEXT,
        tool_name TEXT NOT NULL,
        success INTEGER NOT NULL DEFAULT 1,
        duration_ms INTEGER
      );
      INSERT INTO usage_events (id, timestamp, session_id, session_key, run_id, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens)
      VALUES
        (7, ${TS_DEC07_00}, 'sess-legacy-1', 'agent:main:telegram:direct:1001', 'oc-legacy-7', 'anthropic', 'claude-sonnet-5-5', 12000, 3000, 0, 0, 15000),
        (101, ${TS_DEC08_00}, 'sess-ghome-1', 'agent:main:ghome:direct:owner', 'oc-run-101', 'anthropic', 'claude-opus-5-5', 10000, 2000, 80000, 5000, 97000);
      INSERT INTO tool_events (id, timestamp, session_id, session_key, tool_name, success, duration_ms)
      VALUES
        (1, ${TS_DEC08_00 + 1500}, 'sess-ghome-1', 'agent:main:ghome:direct:owner', 'read', 1, 42);
    `);

    // Pre-ingest row 101 via live spool to prove (source_db_id, source_row_id) overlap deduplicates!
    ingestUsageRecords([FIXTURES.pricing_cases[0].event], { gbrainHome: home });

    // Import while srcDb still holds an open WAL handle (uncheckpointed WAL).
    const imp1 = importAlphaClawUsageDb(sourcePath, {
      gbrainHome: home,
      sourceDbId: 'incarnation-001',
      legacyCacheBeforeMs: TS_DEC07_CUTOFF,
    });
    expect(imp1.import.usage_events.inserted).toBe(1); // row 7 inserted; row 101 deduplicated via (source_db_id, source_row_id)
    expect(imp1.import.usage_events.deduplicated).toBe(1);
    expect(imp1.import.usage_events.unknown_legacy_marked).toBe(1);
    expect(imp1.import.tool_events.inserted).toBe(1);

    // Repeat import of exact same snapshot -> 0 inserted, high-water mark skips already imported rows.
    const imp2 = importAlphaClawUsageDb(sourcePath, {
      gbrainHome: home,
      sourceDbId: 'incarnation-001',
      legacyCacheBeforeMs: TS_DEC07_CUTOFF,
    });
    expect(imp2.import.usage_events.inserted).toBe(0);
    expect(imp2.import.usage_events.deduplicated).toBe(2);
    expect(imp2.import.usage_events.skipped_by_watermark).toBe(2);
    expect(imp2.import.tool_events.inserted).toBe(0);
    expect(imp2.import.tool_events.deduplicated).toBe(1);

    // Append row 102 and re-import -> only row 102 inserted.
    srcDb.exec(`
      INSERT INTO usage_events (id, timestamp, session_id, session_key, run_id, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens)
      VALUES (102, ${TS_DEC08_01}, 'sess-tg-1', 'agent:main:telegram:direct:1001', 'oc-run-102', 'anthropic', 'claude-haiku-5-5', 20000, 4000, 80000, 0, 104000);
    `);
    const imp3 = importAlphaClawUsageDb(sourcePath, {
      gbrainHome: home,
      sourceDbId: 'incarnation-001',
      legacyCacheBeforeMs: TS_DEC07_CUTOFF,
    });
    srcDb.close();

    expect(imp3.import.usage_events.inserted).toBe(1);
    expect(imp3.import.usage_events.skipped_by_watermark).toBe(2);

    // Verify session detail + timeseries + cache-health exclude row 7 from hit-rate denominator!
    const detail = querySessionDetail('agent:main:ghome:direct:owner', { gbrainHome: home });
    expect(detail.session).not.toBeNull();
    expect(detail.session!.toolUsage).toHaveLength(1);
    expect(detail.session!.toolUsage[0].toolName).toBe('read');

    const series = querySessionTimeSeries('agent:main:ghome:direct:owner', { gbrainHome: home, maxPoints: 50 });
    expect(series.series.points).toHaveLength(1);
    expect(series.series.points[0].cumulativeTokens).toBe(97000);

    const sessions = querySessions({ gbrainHome: home, limit: 10 });
    expect(sessions.sessions.length).toBe(2);
    const tgSession = sessions.sessions.find((s) => s.sessionId === 'agent:main:telegram:direct:1001');
    expect(tgSession?.turnCount).toBe(2);

    const ch = queryCacheHealth({ gbrainHome: home, days: 30, timeZone: 'UTC', nowMs: TS_DEC08_05 });
    expect(ch.cache_health.unknown_legacy_events).toBe(1);
    expect(ch.cache_health.measured_events).toBe(2);
    // (80000 + 80000) / ((10000+80000+5000) + (20000+80000+0)) = 160000 / 195000
    expect(Math.abs((ch.cache_health.measured_cache_hit_rate as number) - (160000 / 195000))).toBeLessThan(1e-9);
  });
});

describe('Wave 1B CLI --contract v1 & fail-closed per-subcommand flags', () => {
  test('gbrain usage ingest|record|summary|sessions|session|timeseries|cache-health|runs|status --json --contract v1', async () => {
    const home = makeHome('cli-e2e');
    const ndjsonPath = join(ROOT, 'cli-events.ndjson');
    const nowTs = Date.now();
    const ocRunRef = 'openclaw:oc-run-101';
    const ocSessRef = 'agent:main:ghome:direct:owner';
    const lines = [
      JSON.stringify({ ...FIXTURES.pricing_cases[0].event, timestamp_ms: nowTs - 60_000 }),
      JSON.stringify({ ...FIXTURES.pricing_cases[3].event, timestamp_ms: nowTs - 30_000 }),
      JSON.stringify({
        contract_version: 'v1',
        record_type: 'agent_run',
        run_key: ocRunRef,
        harness: 'openclaw',
        client: 'ghome',
        agent_id: 'main',
        session_key: ocSessRef,
        trigger_kind: 'chat',
        status: 'completed',
        started_at_ms: nowTs - 65_000,
        ended_at_ms: nowTs - 60_000,
        duration_ms: 5000,
        error_code: null,
        input_tokens: 10000,
        output_tokens: 2000,
      }),
    ];
    writeFileSync(ndjsonPath, `${lines.join('\n')}\n`, 'utf8');

    const ingestRes = await runCli(['usage', 'ingest', '--file', ndjsonPath, '--json', '--contract', 'v1'], { home });
    expect(ingestRes.exitCode).toBe(0);
    const ingested = JSON.parse(ingestRes.stdout);
    expect(ingested.ok).toBe(true);
    expect(ingested.contract_version).toBe('v1');
    expect(ingested.ingested.usage_events.inserted).toBe(2);
    expect(ingested.ingested.agent_runs.upserted).toBe(1);

    // record alias deduplicates cleanly on re-ingest
    const recordRes = await runCli(['usage', 'record', '--file', ndjsonPath, '--json', '--contract=v1'], { home });
    expect(recordRes.exitCode).toBe(0);
    expect(JSON.parse(recordRes.stdout).ingested.usage_events.deduplicated).toBe(2);

    const summaryRes = await runCli(['usage', 'summary', '--days', '30', '--tz', 'UTC', '--json', '--contract', 'v1'], { home });
    expect(summaryRes.exitCode).toBe(0);
    const summaryJson = JSON.parse(summaryRes.stdout);
    expect(summaryJson.summary.totals.hasUnknownPricing).toBe(true);
    expect(summaryJson.summary.totals.costUsd).toBeNull();
    expect(Math.abs(summaryJson.summary.totals.knownCostUsd - 0.121)).toBeLessThan(1e-9);

    const runsRes = await runCli(['usage', 'runs', '--limit', '10', '--harness', 'openclaw', '--status', 'completed', '--json', '--contract', 'v1'], { home });
    expect(runsRes.exitCode).toBe(0);
    const runsJson = JSON.parse(runsRes.stdout);
    expect(runsJson.runs).toHaveLength(1);
    expect(runsJson.runs[0].run_key).toBe('openclaw:oc-run-101');

    const statusRes = await runCli(['usage', 'status', '--json', '--contract', 'v1'], { home });
    expect(statusRes.exitCode).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout);
    expect(statusJson.schema_version).toBe(1);
    expect(statusJson.harnesses.openclaw.usage_events).toBe(2);
    expect(statusJson.harnesses.openclaw.agent_runs).toBe(1);

    // Unsupported contract fails closed with canonical exit 1 + usage_contract_mismatch
    const badContract = await runCli(['usage', 'summary', '--json', '--contract', 'v99'], { home });
    expect(badContract.exitCode).toBe(1);
    expect(JSON.parse(badContract.stdout)).toMatchObject({
      ok: false,
      contract_version: 'v1',
      degraded: true,
      code: 'usage_contract_mismatch',
    });

    // Per-subcommand fail-closed flag allowlist: status must reject --days with canonical exit 1
    const wrongSubFlag = await runCli(['usage', 'status', '--days', '7', '--json', '--contract', 'v1'], { home });
    expect(wrongSubFlag.exitCode).toBe(1);
    expect(JSON.parse(wrongSubFlag.stdout)).toMatchObject({
      ok: false,
      contract_version: 'v1',
      degraded: true,
      code: 'usage_contract_mismatch',
    });
  });

  test('runs query filters by harness and status', () => {
    const home = makeHome('runs-filter');
    const ccRun1 = 'claude_code:run-1';
    const ccSess1 = 'claude_code:session:s1';
    const ccRun2 = 'claude_code:run-2';
    const ccSess2 = 'claude_code:session:s2';
    ingestUsageRecords([
      {
        contract_version: 'v1',
        record_type: 'agent_run',
        run_key: ccRun1,
        harness: 'claude_code',
        client: 'cli',
        agent_id: 'claude-code',
        session_key: ccSess1,
        trigger_kind: 'cli',
        status: 'completed',
        started_at_ms: TS_DEC08_00,
        ended_at_ms: TS_DEC08_00 + 5000,
        duration_ms: 5000,
        error_code: null,
        input_tokens: 1000,
        output_tokens: 200,
      },
      {
        contract_version: 'v1',
        record_type: 'agent_run',
        run_key: ccRun2,
        harness: 'claude_code',
        client: 'cli',
        agent_id: 'claude-code',
        session_key: ccSess2,
        trigger_kind: 'cli',
        status: 'failed',
        started_at_ms: TS_DEC08_00 + 100_000,
        ended_at_ms: TS_DEC08_00 + 103_000,
        duration_ms: 3000,
        error_code: 'rate_limit',
        input_tokens: 500,
        output_tokens: 0,
      },
    ], { gbrainHome: home });

    const failed = queryRuns({ gbrainHome: home, harness: 'claude_code', status: 'failed' });
    expect(failed.runs).toHaveLength(1);
    expect(failed.runs[0].run_key).toBe('claude_code:run-2');
    expect(failed.runs[0].error_code).toBe('rate_limit');
  });

  test('timeseries downsampling respects strict maxPoints cap and preserves final cumulative total on colliding timestamps', () => {
    const home = makeHome('downsample-bounds');
    const baseEvent = FIXTURES.pricing_cases[0].event;
    const events = Array.from({ length: 25 }, (_, idx) => ({
      ...baseEvent,
      event_id: `oc:ds:usage_events:${idx + 1}`,
      source_db_id: 'ds',
      source_row_id: idx + 1,
      // Last 3 events share the exact same millisecond timestamp!
      timestamp_ms: idx >= 22 ? TS_DEC08_01 : TS_DEC08_00 + idx * 1000,
      input_tokens: 1000,
      output_tokens: 500,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      total_tokens: 1500,
    }));
    ingestUsageRecords(events, { gbrainHome: home });

    const series = querySessionTimeSeries('agent:main:ghome:direct:owner', { gbrainHome: home, maxPoints: 10 });
    expect(series.series.points.length).toBeLessThanOrEqual(10);
    expect(series.series.points.length).toBe(10);
    expect(series.series.points[series.series.points.length - 1].cumulativeTokens).toBe(25 * 1500);
  });

  test('session detail and timeseries fail closed when a session ref spans multiple harnesses without --harness', () => {
    const home = makeHome('ambiguous-harness-ref');
    const sharedRef = 'shared-session-42';
    const baseEvent = FIXTURES.pricing_cases[0].event;
    ingestUsageRecords([
      { ...baseEvent, event_id: 'amb:oc:1', source_db_id: null, source_row_id: null, harness: 'openclaw', session_id: sharedRef, session_key: sharedRef },
      { ...baseEvent, event_id: 'amb:cc:1', source_db_id: null, source_row_id: null, harness: 'claude_code', session_id: sharedRef, session_key: sharedRef },
    ], { gbrainHome: home });

    expect(() => querySessionDetail(sharedRef, { gbrainHome: home })).toThrow(UsageLedgerError);
    expect(() => querySessionTimeSeries(sharedRef, { gbrainHome: home })).toThrow(UsageLedgerError);

    const ocOnly = querySessionDetail(sharedRef, { gbrainHome: home, harness: 'openclaw' });
    expect(ocOnly.session?.harness).toBe('openclaw');
    expect(ocOnly.session?.turnCount).toBe(1);
    const ccSeries = querySessionTimeSeries(sharedRef, { gbrainHome: home, harness: 'claude_code' });
    expect(ccSeries.series.points).toHaveLength(1);
  });

  test('store and spool reject invalid required numeric fields and CLI ingest bounds open non-TTY stdin', async () => {
    const home = makeHome('numeric-and-stdin-bounds');
    const baseEvent = FIXTURES.pricing_cases[0].event;
    expect(() => ingestUsageRecords([
      { ...baseEvent, event_id: 'bad:ts', timestamp_ms: Number.NaN },
    ], { gbrainHome: home })).toThrow(UsageLedgerError);
    expect(() => ingestUsageRecords([
      { ...baseEvent, event_id: 'bad:tok', input_tokens: -5 },
    ], { gbrainHome: home })).toThrow(UsageLedgerError);
    expect(() => appendSpoolEvent(
      { ...baseEvent, event_id: 'bad:spool', timestamp_ms: 0 },
      { gbrainHome: home },
    )).toThrow(UsageLedgerError);

    const proc = Bun.spawn(
      ['bun', 'run', 'src/cli.ts', 'usage', 'ingest', '--json', '--contract', 'v1'],
      {
        cwd: join(import.meta.dir, '..'),
        env: { ...process.env, GBRAIN_HOME: home, GBRAIN_STDIN_TIMEOUT_MS: '150' },
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const exitCode = await proc.exited;
    const stdout = await new Response(proc.stdout).text();
    expect(exitCode).toBe(1);
    expect(JSON.parse(stdout).code).toBe('usage_contract_mismatch');
  });
});
