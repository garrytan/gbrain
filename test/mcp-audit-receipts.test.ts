import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { OPERATION_MANIFEST } from '../src/core/operation-manifest.generated.ts';
import {
  computeExcerptSha256,
  createNdjsonAuditWriter,
  createRelayAuditSink,
  createSqliteAuditWriter,
  isRelayAuditToolName,
  normalizeLf,
  RELAY_AUDIT_TABLE,
  type RelayAuditRecord,
  type RelayAuditWriter,
} from '../src/mcp/audit-receipts.ts';
import { isToolAllowedByScopedGrant, type ScopedCapabilityGrant } from '../src/mcp/scope-middleware.ts';

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-audit-receipts-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('audit-receipts helpers & non-exposure invariant', () => {
  test('normalizeLf and computeExcerptSha256 canonicalize CRLF, CR, and LF identically', () => {
    const lf = 'alpha\nbeta\ngamma\n';
    const crlf = 'alpha\r\nbeta\r\ngamma\r\n';
    const cr = 'alpha\rbeta\rgamma\r';
    expect(normalizeLf(crlf)).toBe(lf);
    expect(normalizeLf(cr)).toBe(lf);
    expect(computeExcerptSha256(crlf)).toBe(computeExcerptSha256(lf));
    expect(computeExcerptSha256(cr)).toBe(computeExcerptSha256(lf));
    expect(computeExcerptSha256(lf)).toMatch(/^[0-9a-f]{64}$/);
  });

  test('isRelayAuditToolName blocks relay_audit variants and OPERATION_MANIFEST never exposes relay_audit', () => {
    for (const bad of ['relay_audit', 'get_relay_audit', 'relay_audit_export', 'RELAY_AUDIT', ' read_relay_audit ']) {
      expect(isRelayAuditToolName(bad)).toBe(true);
    }
    for (const ok of ['search', 'query', 'get_page', 'fetch']) {
      expect(isRelayAuditToolName(ok)).toBe(false);
    }
    expect(OPERATION_MANIFEST.some(op => isRelayAuditToolName(op.name))).toBe(false);

    const forgedGrant: ScopedCapabilityGrant = {
      grant_id: 'g-1',
      token_sha256: 'a'.repeat(64),
      namespace_id: 'ns-1',
      agent_id: 'worker-1',
      allowed_tools: ['relay_audit', 'get_page'],
      source_id: 'src-a',
      read_only: true,
      expires_at_ms: Date.now() + 60_000,
    };
    expect(isToolAllowedByScopedGrant('relay_audit', forgedGrant)).toBe(false);
    expect(isToolAllowedByScopedGrant('get_page', forgedGrant)).toBe(true);
  });
});

describe('NDJSON and SQLite trusted retrieval audit writers (GSKI-323)', () => {
  test('createNdjsonAuditWriter persists GSKI-323 fields with 0600 permissions', async () => {
    const dir = makeTmpDir();
    const outPath = join(dir, 'nested', 'relay-audit.ndjson');
    const sink = createRelayAuditSink({
      writer: createNdjsonAuditWriter(outPath),
      maxBatchSize: 2,
      flushIntervalMs: 50,
    });

    const canarySlug = 'ops/canary';
    sink.record({
      namespace_id: 'ns-synth',
      agent_id: 'worker-qa-01',
      grant_id: 'grant-01',
      token_sha256: 'b'.repeat(64),
      tool: 'get_page',
      outcome: 'allow',
      code: 'OK',
      latency_ms: 12,
      result_bytes: 512,
      run_id: 'run-synth-01',
      assignment_id: 'asgn-01',
      question_id: 'q-01',
      gbrain_slug: canarySlug,
      gbrain_lookup_key: canarySlug,
    });
    sink.record({
      namespace_id: 'ns-synth',
      agent_id: 'worker-qa-02',
      worker_id: 'worker-qa-explicit',
      grant_id: 'grant-02',
      token_sha256: 'c'.repeat(64),
      tool: 'fetch',
      outcome: 'deny',
      status: 403,
      code: 'DENIED',
      latency_ms: 3,
      run_id: 'run-synth-01',
      assignment_id: 'asgn-02',
      question_id: 'q-02',
    });
    await sink.close();

    const lines = readFileSync(outPath, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    const r1 = JSON.parse(lines[0]!) as RelayAuditRecord;
    const r2 = JSON.parse(lines[1]!) as RelayAuditRecord;

    expect(r1.event_id).toMatch(/^[0-9a-f]{32}$/);
    expect(typeof r1.ts_ms).toBe('number');
    expect(r1.ok).toBe(true);
    expect(r1.status).toBe(200);
    expect(r1.worker_id).toBe('worker-qa-01');
    expect(r1.byte_length).toBe(512);
    expect(r1.result_bytes).toBe(512);
    expect(r1.run_id).toBe('run-synth-01');
    expect(r1.assignment_id).toBe('asgn-01');
    expect(r1.question_id).toBe('q-01');
    expect(r1.gbrain_slug).toBe('ops/canary');
    expect(r1.gbrain_lookup_key).toBe('ops/canary');

    expect(r2.ok).toBe(false);
    expect(r2.status).toBe(403);
    expect(r2.worker_id).toBe('worker-qa-explicit');
    expect(r2.gbrain_slug).toBeUndefined();

    if (process.platform !== 'win32') {
      expect(statSync(outPath).mode & 0o777).toBe(0o600);
    }
    const stats = sink.stats();
    expect(stats.written).toBe(2);
    expect(stats.dropped).toBe(0);
    expect(stats.errors).toBe(0);
  });

  test('createSqliteAuditWriter creates schema, writes idempotently, and migrates legacy table', async () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, 'audit.sqlite');

    // Seed legacy relay_audit table missing new GSKI-323 columns to prove safe migration
    const legacyDb = new Database(dbPath, { create: true });
    legacyDb.exec(`
      CREATE TABLE ${RELAY_AUDIT_TABLE} (
        event_id TEXT PRIMARY KEY,
        ts_ms INTEGER NOT NULL,
        namespace_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        token_sha256 TEXT NOT NULL,
        tool TEXT NOT NULL,
        outcome TEXT NOT NULL,
        code TEXT NOT NULL,
        latency_ms INTEGER NOT NULL,
        result_bytes INTEGER
      );
    `);
    legacyDb.close();

    const writer = createSqliteAuditWriter(dbPath);
    const dbCanarySlug = 'ops/db-canary';
    const rec: RelayAuditRecord = {
      event_id: 'd'.repeat(32),
      ts_ms: 1_750_000_000_000,
      namespace_id: 'ns-db',
      agent_id: 'worker-db-1',
      worker_id: 'worker-db-1',
      grant_id: 'grant-db-1',
      token_sha256: 'e'.repeat(64),
      tool: 'query',
      outcome: 'allow',
      ok: true,
      status: 200,
      code: 'OK',
      latency_ms: 9,
      result_bytes: 1024,
      byte_length: 1024,
      run_id: 'run-db-1',
      assignment_id: 'asgn-db-1',
      question_id: 'q-db-1',
      gbrain_slug: dbCanarySlug,
      gbrain_lookup_key: dbCanarySlug,
    };
    await writer.writeBatch([rec, rec]); // duplicate event_id is ignored idempotently
    await writer.close?.();

    const verifyDb = new Database(dbPath, { readonly: true });
    const rows = verifyDb.query(`SELECT * FROM ${RELAY_AUDIT_TABLE}`).all() as Array<Record<string, unknown>>;
    verifyDb.close();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.run_id).toBe('run-db-1');
    expect(rows[0]!.assignment_id).toBe('asgn-db-1');
    expect(rows[0]!.question_id).toBe('q-db-1');
    expect(rows[0]!.worker_id).toBe('worker-db-1');
    expect(rows[0]!.ok).toBe(1);
    expect(rows[0]!.status).toBe(200);
    expect(rows[0]!.byte_length).toBe(1024);
    expect(rows[0]!.gbrain_slug).toBe('ops/db-canary');
    expect(rows[0]!.gbrain_lookup_key).toBe('ops/db-canary');
    if (process.platform !== 'win32') {
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    }
  });

  test('sink backpressure drops oldest, survives writer failure, handles NaN options, and stops after close', async () => {
    const written: RelayAuditRecord[] = [];
    let failOnce = true;
    const flakyWriter: RelayAuditWriter = {
      async writeBatch(records) {
        if (failOnce) {
          failOnce = false;
          throw new Error('disk_full_simulated');
        }
        written.push(...records);
      },
    };
    const sink = createRelayAuditSink({
      writer: flakyWriter,
      maxBatchSize: Number.NaN,
      flushIntervalMs: Number.NaN,
      maxQueueSize: 3,
    });
    // maxBatchSize falls back to 64, maxQueueSize clamps to max(maxBatchSize, 3) = 64
    // Now test tight bounded queue with valid small sizes:
    await sink.close();

    const written2: RelayAuditRecord[] = [];
    const gate = { release: () => {} };
    let firstStarted = false;
    const slowWriter: RelayAuditWriter = {
      async writeBatch(records) {
        if (!firstStarted) {
          firstStarted = true;
          await new Promise<void>(r => { gate.release = r; });
        }
        written2.push(...records);
      },
    };
    const bounded = createRelayAuditSink({ writer: slowWriter, maxBatchSize: 2, maxQueueSize: 3, flushIntervalMs: 500 });
    for (let i = 0; i < 6; i++) {
      bounded.record({
        namespace_id: 'ns-q',
        agent_id: 'worker-q',
        grant_id: 'g-q',
        token_sha256: 'f'.repeat(64),
        tool: 'search',
        outcome: 'allow',
        code: `C${i}`,
        latency_ms: i,
      });
    }
    gate.release();
    await bounded.close();
    expect(bounded.stats().dropped).toBeGreaterThan(0);
    expect(written2.length).toBeGreaterThan(0);

    // Post-close record is safely ignored
    const beforeCount = written2.length;
    bounded.record({
      namespace_id: 'ns-q',
      agent_id: 'worker-q',
      grant_id: 'g-q',
      token_sha256: 'f'.repeat(64),
      tool: 'search',
      outcome: 'allow',
      code: 'AFTER_CLOSE',
      latency_ms: 0,
    });
    await bounded.flush();
    expect(written2.length).toBe(beforeCount);

    // Writer error increments errors and per-run dropped_by_run without throwing
    const dropEvents: Array<{ run_id?: string; reason: string }> = [];
    const errSink = createRelayAuditSink({
      writer: flakyWriter,
      maxBatchSize: 1,
      flushIntervalMs: 10,
      onDrop(entry, reason) { dropEvents.push({ run_id: entry.run_id, reason }); },
    });
    errSink.record({
      namespace_id: 'ns-err',
      agent_id: 'worker-err',
      grant_id: 'g-err',
      run_id: 'run-drop-01',
      token_sha256: '1'.repeat(64),
      tool: 'get_page',
      outcome: 'allow',
      code: 'OK',
      latency_ms: Number.NaN,
    });
    await errSink.flush();
    expect(errSink.stats().errors).toBe(1);
    expect(errSink.stats().dropped).toBe(1);
    expect(errSink.droppedForRun('run-drop-01')).toBe(1);
    expect(errSink.stats().dropped_by_run['run-drop-01']).toBe(1);
    expect(dropEvents).toEqual([{ run_id: 'run-drop-01', reason: 'write_error' }]);
    await errSink.close();
    expect(errSink.record({
      namespace_id: 'ns-err',
      agent_id: 'worker-err',
      grant_id: 'g-err',
      run_id: 'run-drop-01',
      token_sha256: '1'.repeat(64),
      tool: 'get_page',
      outcome: 'allow',
      code: 'AFTER_CLOSE',
      latency_ms: Number.POSITIVE_INFINITY,
    })).toBe(false);
    expect(errSink.droppedForRun('run-drop-01')).toBe(2);
  });
});
