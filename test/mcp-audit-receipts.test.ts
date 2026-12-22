import { afterEach, describe, expect, test } from 'bun:test';
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { OPERATION_MANIFEST } from '../src/core/operation-manifest.generated.ts';
import {
  computeExcerptSha256,
  createNdjsonAuditWriter,
  createRelayAuditSink,
  createSqliteAuditWriter,
  GENESIS_AUDIT_CHAIN_HASH,
  isRelayAuditToolName,
  normalizeLf,
  readSqliteAuditRecords,
  RELAY_AUDIT_TABLE,
  verifyAuditReceiptChain,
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

describe('Tamper-evident audit receipt hash chaining, restart recovery, and eviction safety (B4)', () => {
  test('chains records per run stream, verifies optional HMAC, resumes across SQLite/NDJSON restarts, and detects tampering and bad anchors', async () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, 'chain.sqlite');
    const ndjsonPath = join(dir, 'chain.ndjson');
    const hmacSecret = 'hmac-secret-audit-chain-test-key-32b';

    const sink1 = createRelayAuditSink({
      writer: createSqliteAuditWriter(dbPath),
      maxBatchSize: 1,
      flushIntervalMs: 10,
      hmacSecret,
    });
    sink1.record({
      namespace_id: 'ns1', agent_id: 'w1', worker_id: 'w1', grant_id: 'g1',
      token_sha256: '1'.repeat(64), tool: 'get_page', outcome: 'allow', code: 'OK',
      latency_ms: 4, run_id: 'run-chain', gbrain_source_id: 'src-a',
    });
    sink1.record({
      namespace_id: 'ns1', agent_id: 'w1', worker_id: 'w1', grant_id: 'g1',
      token_sha256: '1'.repeat(64), tool: 'search', outcome: 'allow', code: 'OK',
      latency_ms: 5, run_id: 'run-chain', gbrain_source_id: 'src-a',
    });
    await sink1.close();

    // Reopen fresh sink on same SQLite file: seq resumes at 3 chained to seq 2
    const sink2 = createRelayAuditSink({
      writer: createSqliteAuditWriter(dbPath),
      maxBatchSize: 1,
      flushIntervalMs: 10,
      hmacSecret,
    });
    sink2.record({
      namespace_id: 'ns1', agent_id: 'w1', worker_id: 'w1', grant_id: 'g1',
      token_sha256: '1'.repeat(64), tool: 'query', outcome: 'allow', code: 'OK',
      latency_ms: 6, run_id: 'run-chain', gbrain_source_id: 'src-a',
    });
    await sink2.close();

    const rows = readSqliteAuditRecords(dbPath, { runId: 'run-chain' });
    expect(rows).toHaveLength(3);
    expect(rows.map(r => r.seq)).toEqual([1, 2, 3]);
    expect(rows[0]!.prev_receipt_sha256).toBe(GENESIS_AUDIT_CHAIN_HASH);
    expect(rows[1]!.prev_receipt_sha256).toBe(rows[0]!.receipt_sha256);
    expect(rows[2]!.prev_receipt_sha256).toBe(rows[1]!.receipt_sha256);
    expect(verifyAuditReceiptChain(rows, { hmacSecret }).ok).toBe(true);
    expect(verifyAuditReceiptChain(rows, { hmacSecret: 'wrong-key' }).ok).toBe(false);

    // Tampering a field fails hash verification
    const tampered = structuredClone(rows);
    tampered[1]!.gbrain_source_id = 'src-evil';
    const tamVer = verifyAuditReceiptChain(tampered, { hmacSecret });
    expect(tamVer.ok).toBe(false);
    expect(tamVer.errors.some(e => e.reason === 'hash_mismatch')).toBe(true);

    // Invalid expectedPrevHash or expectedStartSeq fails closed without throwing
    expect(verifyAuditReceiptChain(rows, { expectedPrevHash: 'not-hex' }).ok).toBe(false);
    expect(verifyAuditReceiptChain(rows, { expectedPrevHash: 'Z'.repeat(64) }).ok).toBe(false);
    expect(verifyAuditReceiptChain(rows, { expectedStartSeq: 0 }).ok).toBe(false);
    expect(verifyAuditReceiptChain([], { expectedPrevHash: 'bad' }).ok).toBe(false);

    // NDJSON restart continuity
    const nSink1 = createRelayAuditSink({ writer: createNdjsonAuditWriter(ndjsonPath), maxBatchSize: 1, flushIntervalMs: 10 });
    nSink1.record({ namespace_id: 'ns1', agent_id: 'w1', grant_id: 'g1', token_sha256: '2'.repeat(64), tool: 'search', outcome: 'allow', code: 'OK', latency_ms: 1, run_id: 'run-nd' });
    await nSink1.close();
    const nSink2 = createRelayAuditSink({ writer: createNdjsonAuditWriter(ndjsonPath), maxBatchSize: 1, flushIntervalMs: 10 });
    nSink2.record({ namespace_id: 'ns1', agent_id: 'w1', grant_id: 'g1', token_sha256: '2'.repeat(64), tool: 'fetch', outcome: 'allow', code: 'OK', latency_ms: 1, run_id: 'run-nd' });
    await nSink2.close();
    const ndRecs = readFileSync(ndjsonPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as RelayAuditRecord);
    expect(ndRecs.map(r => r.seq)).toEqual([1, 2]);
    expect(verifyAuditReceiptChain(ndRecs).ok).toBe(true);
  });

  test('B4: preserves hash-chain continuity across in-flight batch stream eviction at 4096+ streams (NDJSON and memory writers)', async () => {
    const dir = makeTmpDir();
    const file = join(dir, 'audit-inflight.ndjson');
    const baseWriter = createNdjsonAuditWriter(file);
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstStartedP = new Promise<void>(r => { firstStarted = r; });
    const firstGateP = new Promise<void>(r => { releaseFirst = r; });
    let call = 0;
    const delayedWriter: RelayAuditWriter = {
      writeBatch: async (batch) => {
        call++;
        if (call === 1) {
          firstStarted();
          await firstGateP;
        }
        await baseWriter.writeBatch(batch);
      },
      lastChainTipForStream: (s) => baseWriter.lastChainTipForStream?.(s) ?? null,
    };

    const sink = createRelayAuditSink({ writer: delayedWriter, maxBatchSize: 1, maxQueueSize: 10_000, flushIntervalMs: 1 });
    sink.record({
      namespace_id: 'ns1', agent_id: 'a1', worker_id: 'w1', grant_id: 'g1',
      token_sha256: '1'.repeat(64), tool: 'search', outcome: 'allow', status: 200,
      code: 'OK', latency_ms: 1, run_id: 'run-target',
    });
    await firstStartedP;
    for (let i = 0; i < 4096; i++) {
      sink.record({
        namespace_id: 'ns1', agent_id: 'a1', worker_id: 'w1', grant_id: 'g1',
        token_sha256: '1'.repeat(64), tool: 'search', outcome: 'allow', status: 200,
        code: 'OK', latency_ms: 1, run_id: `run-other-${i}`,
      });
    }
    sink.record({
      namespace_id: 'ns1', agent_id: 'a1', worker_id: 'w1', grant_id: 'g1',
      token_sha256: '1'.repeat(64), tool: 'search', outcome: 'allow', status: 200,
      code: 'OK', latency_ms: 1, run_id: 'run-target',
    });
    releaseFirst();
    await sink.close();

    const targetRecs = readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l) as RelayAuditRecord)
      .filter(r => r.run_id === 'run-target');
    expect(targetRecs).toHaveLength(2);
    expect(targetRecs.map(r => r.seq)).toEqual([1, 2]);
    expect(verifyAuditReceiptChain(targetRecs).ok).toBe(true);
    expect(sink.stats().dropped).toBe(0);

    // Also verify post-eviction NDJSON tip recovery on run-other-0 (evicted past 4096 cap)
    const tip0 = baseWriter.lastChainTipForStream?.('run:run-other-0');
    expect(tip0?.seq).toBe(1);

    // Memory writer without lastChainTipForStream never evicts active stream tips
    const memRecs: RelayAuditRecord[] = [];
    const memSink = createRelayAuditSink({
      writer: { writeBatch: (b) => { memRecs.push(...b); } },
      maxBatchSize: 256,
      maxQueueSize: 10_000,
      flushIntervalMs: 10,
    });
    memSink.record({
      namespace_id: 'ns1', agent_id: 'a1', grant_id: 'g1', token_sha256: '3'.repeat(64),
      tool: 'search', outcome: 'allow', code: 'OK', latency_ms: 1, run_id: 'run-mem-first',
    });
    await memSink.flush();
    for (let i = 0; i < 4200; i++) {
      memSink.record({
        namespace_id: 'ns1', agent_id: 'a1', grant_id: 'g1', token_sha256: '3'.repeat(64),
        tool: 'search', outcome: 'allow', code: 'OK', latency_ms: 1, run_id: `run-mem-${i}`,
      });
    }
    await memSink.flush();
    memSink.record({
      namespace_id: 'ns1', agent_id: 'a1', grant_id: 'g1', token_sha256: '3'.repeat(64),
      tool: 'search', outcome: 'allow', code: 'OK', latency_ms: 1, run_id: 'run-mem-first',
    });
    await memSink.close();
    const memFirst = memRecs.filter(r => r.run_id === 'run-mem-first');
    expect(memFirst.map(r => r.seq)).toEqual([1, 2]);
    expect(verifyAuditReceiptChain(memFirst).ok).toBe(true);
  });

  test('tracks SQLite duplicate event_id (changes===0) drops and avoids charging global __overflow__ to clean runs', async () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, 'dup.sqlite');
    const dropReasons: string[] = [];
    const sink = createRelayAuditSink({
      writer: createSqliteAuditWriter(dbPath),
      maxBatchSize: 1,
      flushIntervalMs: 10,
      onDrop: (_e, reason) => { dropReasons.push(reason); },
    });
    const fixedEventId = 'a'.repeat(32);
    sink.record({
      event_id: fixedEventId, namespace_id: 'ns1', agent_id: 'w1', grant_id: 'g1',
      token_sha256: '4'.repeat(64), tool: 'search', outcome: 'allow', code: 'OK',
      latency_ms: 1, run_id: 'run-dup',
    });
    await sink.flush();
    sink.record({
      event_id: fixedEventId, namespace_id: 'ns1', agent_id: 'w1', grant_id: 'g1',
      token_sha256: '4'.repeat(64), tool: 'search', outcome: 'allow', code: 'OK',
      latency_ms: 1, run_id: 'run-dup',
    });
    await sink.close();
    expect(sink.stats().written).toBe(1);
    expect(sink.stats().dropped).toBe(1);
    expect(sink.droppedForRun('run-dup')).toBe(1);
    expect(dropReasons).toEqual(['duplicate']);

    // Overflow Bloom: after >4096 dropped runs, unrelated clean run reports 0 while overflowed run reports >0
    const closedSink = createRelayAuditSink({ writer: { writeBatch: () => {} } });
    await closedSink.close();
    for (let i = 0; i < 4100; i++) {
      closedSink.record({
        namespace_id: 'ns1', agent_id: 'w1', grant_id: 'g1', token_sha256: '5'.repeat(64),
        tool: 'search', outcome: 'allow', code: 'OK', latency_ms: 1, run_id: `dropped-run-${i}`,
      });
    }
    expect(closedSink.stats().dropped_by_run.__overflow__).toBe(4);
    expect(closedSink.droppedForRun('dropped-run-4099')).toBeGreaterThan(0);
    expect(closedSink.droppedForRun('unrelated-clean-run-xyz')).toBe(0);
  });

  test('duplicate event_id (across flushes and within batch) never breaks hash chain for subsequent records', async () => {
    const dir = makeTmpDir();
    const dbPath = join(dir, 'dup-chain.sqlite');
    const dropReasons: string[] = [];
    const sink = createRelayAuditSink({
      writer: createSqliteAuditWriter(dbPath),
      maxBatchSize: 4,
      flushIntervalMs: 10,
      onDrop: (_e, reason) => { dropReasons.push(reason); },
    });
    const base = {
      namespace_id: 'ns1',
      agent_id: 'w1',
      grant_id: 'g1',
      token_sha256: '4'.repeat(64),
      tool: 'search',
      outcome: 'allow' as const,
      code: 'OK',
      latency_ms: 1,
      run_id: 'run-dup-chain',
    };
    // First record persists as seq 1
    sink.record({ ...base, event_id: 'e'.repeat(32) });
    await sink.flush();
    // Duplicate across flushes + intra-batch duplicate + new valid record
    sink.record({ ...base, event_id: 'e'.repeat(32) });
    sink.record({ ...base, event_id: 'f'.repeat(32) });
    sink.record({ ...base, event_id: 'f'.repeat(32) });
    sink.record({ ...base, event_id: 'd'.repeat(32) });
    await sink.close();

    const rows = readSqliteAuditRecords(dbPath, { runId: 'run-dup-chain' });
    expect(rows.map(r => r.seq)).toEqual([1, 2, 3]);
    expect(verifyAuditReceiptChain(rows).ok).toBe(true);
    expect(dropReasons).toEqual(['duplicate', 'duplicate']);
  });

  test('transient writeBatch failure does not break hash chain for subsequent persisted records', async () => {
    const persisted: RelayAuditRecord[] = [];
    let attempt = 0;
    const sink = createRelayAuditSink({
      writer: {
        async writeBatch(batch) {
          attempt++;
          if (attempt === 2) throw new Error('simulated SQLITE_BUSY');
          persisted.push(...batch);
        },
        lastChainTipForStream(stream) {
          const runId = stream.startsWith('run:') ? stream.slice(4) : undefined;
          const matching = persisted.filter(r => r.run_id === runId);
          const last = matching[matching.length - 1];
          return last ? { seq: last.seq!, receipt_sha256: last.receipt_sha256! } : null;
        },
      },
      maxBatchSize: 1,
      flushIntervalMs: 10,
      onError: () => {},
    });
    const base = {
      namespace_id: 'ns1',
      agent_id: 'w1',
      grant_id: 'g1',
      token_sha256: '6'.repeat(64),
      tool: 'search',
      outcome: 'allow' as const,
      code: 'OK',
      latency_ms: 1,
      run_id: 'run-transient-err',
    };
    sink.record({ ...base, event_id: '1'.repeat(32) });
    await sink.flush();
    sink.record({ ...base, event_id: '2'.repeat(32) });
    await sink.flush();
    sink.record({ ...base, event_id: '3'.repeat(32) });
    await sink.close();

    expect(persisted.map(r => r.event_id)).toEqual(['1'.repeat(32), '3'.repeat(32)]);
    expect(persisted.map(r => r.seq)).toEqual([1, 2]);
    expect(verifyAuditReceiptChain(persisted).ok).toBe(true);
    expect(sink.stats().errors).toBe(1);
    expect(sink.stats().dropped).toBe(1);
  });

  test('burst of 5000 distinct run_ids performs zero synchronous tip lookups in record() and NDJSON Bloom skips unseen rescans', async () => {
    const dir = makeTmpDir();
    const ndFile = join(dir, 'bloom-ndjson.ndjson');
    const ndWriter = createNdjsonAuditWriter(ndFile);
    let tipLookups = 0;
    const trackedWriter: RelayAuditWriter = {
      writeBatch: (b) => ndWriter.writeBatch(b),
      lastChainTipForStream: (s) => {
        tipLookups++;
        return ndWriter.lastChainTipForStream?.(s) ?? null;
      },
    };
    const sink = createRelayAuditSink({
      writer: trackedWriter,
      maxBatchSize: 64,
      maxQueueSize: 10_000,
      flushIntervalMs: 60_000,
    });
    // Record 4200 distinct run_ids synchronously; only the first batch (<=64) may start draining while the remaining 4136+ record() calls do O(1) push with zero tip lookups
    for (let i = 0; i < 4200; i++) {
      expect(sink.record({
        namespace_id: 'ns1',
        agent_id: 'w1',
        grant_id: 'g1',
        token_sha256: '7'.repeat(64),
        tool: 'search',
        outcome: 'allow',
        code: 'OK',
        latency_ms: 1,
        run_id: `burst-run-${i}`,
      })).toBe(true);
    }
    expect(tipLookups).toBeLessThanOrEqual(64);
    await sink.close();
    expect(sink.stats().written).toBe(4200);

    // Evicted stream burst-run-0 IS recovered from NDJSON via evictedTipBloom
    const recovered = ndWriter.lastChainTipForStream?.('run:burst-run-0');
    expect(recovered?.seq).toBe(1);

    // Append an un-evicted external sentinel line on disk; Bloom filter skips full-file rescan for unseen stream
    const sentinelRec = {
      run_id: 'never-evicted-sentinel-stream',
      seq: 99,
      receipt_sha256: 'a'.repeat(64),
    };
    appendFileSync(ndFile, JSON.stringify(sentinelRec) + '\n', 'utf8');
    expect(ndWriter.lastChainTipForStream?.('run:never-evicted-sentinel-stream')).toBeNull();
  });

  test('createSqliteAuditWriter rejects reserved basenames, symlinks, and foreign relay_audit schemas without mutating them', () => {
    const dir = makeTmpDir();
    expect(() => createSqliteAuditWriter(join(dir, 'relay.sqlite'))).toThrow(RangeError);
    expect(() => createSqliteAuditWriter(join(dir, 'relay-v2.sqlite'))).toThrow(RangeError);

    // Symlink dbPath and -wal sidecar rejected
    const target = join(dir, 'real-target.sqlite');
    writeFileSync(target, '');
    const symDb = join(dir, 'sym-audit.sqlite');
    symlinkSync(target, symDb);
    expect(() => createSqliteAuditWriter(symDb)).toThrow(RangeError);

    const walBase = join(dir, 'wal-sym.sqlite');
    symlinkSync(target, `${walBase}-wal`);
    expect(() => createSqliteAuditWriter(walBase)).toThrow(RangeError);

    // Pre-existing Relay v1 incompatible relay_audit table is rejected WITHOUT mutating its columns
    const foreignDb = join(dir, 'foreign-v1.sqlite');
    const setup = new Database(foreignDb, { create: true });
    setup.run('CREATE TABLE relay_audit (id INTEGER PRIMARY KEY, action TEXT, detail TEXT)');
    setup.close();

    expect(() => createSqliteAuditWriter(foreignDb)).toThrow(RangeError);
    const check = new Database(foreignDb, { readonly: true });
    const cols = (check.query('PRAGMA table_info(relay_audit)').all() as Array<{ name: string }>).map(c => c.name);
    check.close();
    expect(cols).toEqual(['id', 'action', 'detail']);

    // P2-7: foreign marker tables (Relay v1, Relay v2, BrainEngine, OAuth) refused before mutating DB
    for (const marker of ['relay_tokens', 'relay_requests', 'relay_v2_grants', 'relay_v2_sessions', 'relay_v2_mailbox_routes', 'pages', 'oauth_clients']) {
      const markerPath = join(dir, `foreign-${marker}.sqlite`);
      const mdb = new Database(markerPath, { create: true });
      mdb.run(`CREATE TABLE ${marker} (id TEXT PRIMARY KEY)`);
      mdb.close();
      expect(() => createSqliteAuditWriter(markerPath)).toThrow(RangeError);
      const verify = new Database(markerPath, { readonly: true });
      const tables = (verify.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(r => r.name);
      verify.close();
      expect(tables).toEqual([marker]);
    }
  });

  test('P2-1 / P2-4: propagates existingEventIds/lastChainTipForStream errors and closed SQLite writer errors as write_error', async () => {
    const dir = makeTmpDir();
    const baseRec = {
      namespace_id: 'ns-err-prop',
      agent_id: 'w1',
      grant_id: 'g1',
      token_sha256: '1'.repeat(64),
      tool: 'search',
      outcome: 'allow' as const,
      code: 'OK',
      latency_ms: 1,
    };

    // P2-1a: existingEventIds() throwing SQLITE_BUSY fails closed without breaking chain
    const dbPath = join(dir, 'p2-1-dedup.sqlite');
    const baseW = createSqliteAuditWriter(dbPath);
    let dedupCalls = 0;
    const flakyDedup: RelayAuditWriter = {
      writeBatch: (b) => baseW.writeBatch(b),
      lastChainTipForStream: (s) => baseW.lastChainTipForStream?.(s) ?? null,
      existingEventIds: (ids) => {
        dedupCalls++;
        if (dedupCalls === 2) throw new Error('SQLITE_BUSY');
        return baseW.existingEventIds!(ids);
      },
      close: () => baseW.close?.(),
    };
    const dedupDrops: string[] = [];
    const sink1 = createRelayAuditSink({
      writer: flakyDedup,
      maxBatchSize: 4,
      flushIntervalMs: 10,
      onError: () => {},
      onDrop: (_r, reason) => dedupDrops.push(reason),
    });
    sink1.record({ ...baseRec, run_id: 'run-p2-1', event_id: 'a'.repeat(32) });
    await sink1.flush();
    sink1.record({ ...baseRec, run_id: 'run-p2-1', event_id: 'a'.repeat(32) });
    sink1.record({ ...baseRec, run_id: 'run-p2-1', event_id: 'b'.repeat(32) });
    await sink1.close();
    const rows1 = readSqliteAuditRecords(dbPath, { runId: 'run-p2-1' });
    expect(verifyAuditReceiptChain(rows1).ok).toBe(true);
    expect(sink1.stats().errors).toBe(1);
    expect(dedupDrops).toContain('write_error');

    // P2-1b: lastChainTipForStream() throwing EMFILE fails closed without chaining blind from seq=1
    let writeCalls = 0;
    const flakyTipSink = createRelayAuditSink({
      writer: {
        writeBatch: () => { writeCalls++; },
        lastChainTipForStream: () => { throw new Error('EMFILE'); },
      },
      maxBatchSize: 2,
      flushIntervalMs: 10,
      onError: () => {},
    });
    flakyTipSink.record({ ...baseRec, run_id: 'run-tip-err', event_id: 'c'.repeat(32) });
    await flakyTipSink.close();
    expect(writeCalls).toBe(0);
    expect(flakyTipSink.stats().errors).toBe(1);
    expect(flakyTipSink.stats().dropped).toBe(1);

    // P2-4: closed SQLite audit writer throws RangeError on all operations and records write_error
    const closedDbPath = join(dir, 'p2-4-closed.sqlite');
    const writer = createSqliteAuditWriter(closedDbPath);
    const closedDrops: string[] = [];
    const closedSink = createRelayAuditSink({
      writer,
      maxBatchSize: 10,
      flushIntervalMs: 60_000,
      onDrop: (_r, reason) => closedDrops.push(reason),
      onError: () => {},
    });
    closedSink.record({ ...baseRec, run_id: 'run-closed', event_id: 'd'.repeat(32) });
    await writer.close?.();
    expect(() => writer.existingEventIds?.(['x'])).toThrow(RangeError);
    expect(() => writer.lastChainTipForStream?.('run:run-closed')).toThrow(RangeError);
    expect(() => writer.writeBatch([])).toThrow(RangeError);
    await closedSink.flush();
    await closedSink.close();
    expect(closedSink.stats().errors).toBe(1);
    expect(closedDrops).toEqual(['write_error']);
  });

  test('P2-2a / P2-2b: generic ignored-batch safety and atomic multi-writer SQLite WAL chaining with unique stream seq', async () => {
    const dir = makeTmpDir();
    const baseRec = {
      namespace_id: 'ns-chain',
      agent_id: 'w1',
      grant_id: 'g1',
      token_sha256: '2'.repeat(64),
      tool: 'search',
      outcome: 'allow' as const,
      code: 'OK',
      latency_ms: 1,
    };

    // P2-2a: generic writer without existingEventIds returning { ignored } on [dup, fresh] keeps strict [1, 2, 3]
    const seen = new Set<string>();
    const persisted: RelayAuditRecord[] = [];
    const customW: RelayAuditWriter = {
      writeBatch(batch) {
        const ignored: RelayAuditRecord[] = [];
        for (const r of batch) {
          if (seen.has(r.event_id)) ignored.push(r);
          else { seen.add(r.event_id); persisted.push(r); }
        }
        return ignored.length > 0 ? { ignored } : undefined;
      },
    };
    const gSink = createRelayAuditSink({ writer: customW, maxBatchSize: 4, flushIntervalMs: 10 });
    gSink.record({ ...baseRec, run_id: 'run-p2-2a', event_id: '1'.repeat(32) });
    await gSink.flush();
    gSink.record({ ...baseRec, run_id: 'run-p2-2a', event_id: '1'.repeat(32) });
    gSink.record({ ...baseRec, run_id: 'run-p2-2a', event_id: '2'.repeat(32) });
    await gSink.flush();
    gSink.record({ ...baseRec, run_id: 'run-p2-2a', event_id: '3'.repeat(32) });
    await gSink.close();
    expect(persisted.map(r => r.seq)).toEqual([1, 2, 3]);
    expect(verifyAuditReceiptChain(persisted).ok).toBe(true);

    // P2-2b: two SQLite audit sinks sharing one WAL DB (interleaved + concurrent flushes) maintain one unbroken chain
    const sharedDb = join(dir, 'shared-wal.sqlite');
    const hmacSecret = 'shared-wal-hmac-key-32-bytes-min';
    const s1 = createRelayAuditSink({ writer: createSqliteAuditWriter(sharedDb), maxBatchSize: 2, flushIntervalMs: 10, hmacSecret });
    const s2 = createRelayAuditSink({ writer: createSqliteAuditWriter(sharedDb), maxBatchSize: 2, flushIntervalMs: 10, hmacSecret });
    for (let i = 0; i < 6; i++) {
      s1.record({ ...baseRec, run_id: 'run-shared-wal', event_id: `1${String(i).padStart(31, '0')}` });
      s2.record({ ...baseRec, run_id: 'run-shared-wal', event_id: `2${String(i).padStart(31, '0')}` });
    }
    await Promise.all([s1.flush(), s2.flush()]);
    await Promise.all([s1.close(), s2.close()]);
    const walRows = readSqliteAuditRecords(sharedDb, { runId: 'run-shared-wal' });
    expect(walRows).toHaveLength(12);
    expect(walRows.map(r => r.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(verifyAuditReceiptChain(walRows, { hmacSecret }).ok).toBe(true);

    // UNIQUE index on (COALESCE(run_id, ''), seq) rejects direct conflicting seq writes on writeBatch
    const directW = createSqliteAuditWriter(sharedDb);
    try {
      expect(() => directW.writeBatch([{
        ...walRows[0]!,
        event_id: 'f'.repeat(32),
        seq: 1,
      }])).toThrow();
    } finally {
      await directW.close?.();
    }
  });

  test('P2-5 / P2-6: NDJSON refuses symlinks & unreadable tip recovery, and lone UTF-16 surrogates verify cleanly in SQLite + HMAC', async () => {
    const dir = makeTmpDir();
    const baseRec = {
      namespace_id: 'ns-nd-utf',
      agent_id: 'w1',
      grant_id: 'g1',
      token_sha256: '3'.repeat(64),
      tool: 'search',
      outcome: 'allow' as const,
      code: 'OK',
      latency_ms: 1,
    };

    // P2-5a: symlink refused at construction and on TOCTOU replacement before write
    const realFile = join(dir, 'real.ndjson');
    writeFileSync(realFile, '');
    const symFile = join(dir, 'sym.ndjson');
    symlinkSync(realFile, symFile);
    expect(() => createNdjsonAuditWriter(symFile)).toThrow(RangeError);

    // P2-5b: unreadable NDJSON fails closed without latching tipsLoaded, then recovers cleanly once readable
    const permPath = join(dir, 'perm.ndjson');
    const s1 = createRelayAuditSink({ writer: createNdjsonAuditWriter(permPath), maxBatchSize: 1, flushIntervalMs: 10 });
    s1.record({ ...baseRec, run_id: 'run-perm', event_id: '1'.repeat(32) });
    s1.record({ ...baseRec, run_id: 'run-perm', event_id: '2'.repeat(32) });
    await s1.close();

    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      chmodSync(permPath, 0o200);
      const s2 = createRelayAuditSink({ writer: createNdjsonAuditWriter(permPath), maxBatchSize: 1, flushIntervalMs: 10, onError: () => {} });
      try {
        s2.record({ ...baseRec, run_id: 'run-perm', event_id: '3'.repeat(32) });
        await s2.flush();
        expect(s2.stats().errors).toBe(1);
      } finally {
        chmodSync(permPath, 0o600);
      }
      // Because tipsLoaded was not latched on the failed scan, subsequent write loads seq=2 and appends seq=3 cleanly
      s2.record({ ...baseRec, run_id: 'run-perm', event_id: '4'.repeat(32) });
      await s2.close();
      const recs = readFileSync(permPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as RelayAuditRecord);
      expect(recs.map(r => r.seq)).toEqual([1, 2, 3]);
      expect(verifyAuditReceiptChain(recs).ok).toBe(true);
    }

    // P2-6: lone UTF-16 surrogates across string fields normalize via toWellFormed() before hashing
    const surDb = join(dir, 'surrogate.sqlite');
    const hmacSecret = 'surrogate-hmac-secret-32-bytes-ok';
    const surSink = createRelayAuditSink({
      writer: createSqliteAuditWriter(surDb),
      maxBatchSize: 1,
      flushIntervalMs: 10,
      hmacSecret,
    });
    surSink.record({
      ...baseRec,
      run_id: 'run-surrogate',
      reason: 'high \ud800 and low \udfff lone surrogates',
      gbrain_slug: 'notes/bad-\ud800-slug',
    });
    await surSink.close();
    const surRows = readSqliteAuditRecords(surDb, { runId: 'run-surrogate' });
    expect(surRows).toHaveLength(1);
    expect(surRows[0]!.reason).toBe('high \ufffd and low \ufffd lone surrogates');
    expect(verifyAuditReceiptChain(surRows, { hmacSecret }).ok).toBe(true);
  });

  test('NDJSON appendChainedBatch serializes concurrent calls, deduplicates intra-batch event_id, and isolates truncated trailing lines', async () => {
    const dir = makeTmpDir();
    const baseRec = {
      namespace_id: 'ns-nd-r2',
      agent_id: 'w-nd-r2',
      grant_id: 'g-nd-r2',
      token_sha256: '4'.repeat(64),
      tool: 'search',
      outcome: 'allow' as const,
      code: 'OK',
      latency_ms: 1,
    };

    // 1. Concurrent appendChainedBatch calls on same writer serialize without forking seq/chain
    const concPath = join(dir, 'concurrent.ndjson');
    const concWriter = createNdjsonAuditWriter(concPath);
    const makeRaw = (eventId: string, runId: string): RelayAuditRecord => ({
      event_id: eventId,
      ts_ms: Date.now(),
      namespace_id: baseRec.namespace_id,
      agent_id: baseRec.agent_id,
      worker_id: baseRec.agent_id,
      grant_id: baseRec.grant_id,
      token_sha256: baseRec.token_sha256,
      tool: baseRec.tool,
      outcome: baseRec.outcome,
      ok: true,
      status: 200,
      code: baseRec.code,
      latency_ms: baseRec.latency_ms,
      run_id: runId,
    });
    await Promise.all([
      concWriter.appendChainedBatch!([makeRaw('a'.repeat(32), 'run-conc')]),
      concWriter.appendChainedBatch!([makeRaw('b'.repeat(32), 'run-conc')]),
      concWriter.appendChainedBatch!([makeRaw('c'.repeat(32), 'run-conc')]),
    ]);
    const concRecs = readFileSync(concPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as RelayAuditRecord);
    expect(concRecs.map(r => r.seq)).toEqual([1, 2, 3]);
    expect(verifyAuditReceiptChain(concRecs).ok).toBe(true);

    // 2. Intra-batch duplicate event_id deduplicates and reports duplicate drop
    const dupPath = join(dir, 'dedup.ndjson');
    const drops: string[] = [];
    const dupSink = createRelayAuditSink({
      writer: createNdjsonAuditWriter(dupPath),
      maxBatchSize: 8,
      flushIntervalMs: 10,
      onDrop: (_e, reason) => drops.push(reason),
    });
    const dupId = 'd'.repeat(32);
    dupSink.record({ ...baseRec, run_id: 'run-dup', event_id: dupId });
    dupSink.record({ ...baseRec, run_id: 'run-dup', event_id: dupId });
    dupSink.record({ ...baseRec, run_id: 'run-dup', event_id: 'e'.repeat(32) });
    await dupSink.close();
    const dupRecs = readFileSync(dupPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as RelayAuditRecord);
    expect(dupRecs.map(r => r.seq)).toEqual([1, 2]);
    expect(drops).toEqual(['duplicate']);
    expect(verifyAuditReceiptChain(dupRecs).ok).toBe(true);

    // 3. Truncated trailing NDJSON fragment without newline is isolated with leading '\n' on recovery
    const truncPath = join(dir, 'truncated.ndjson');
    const w1 = createNdjsonAuditWriter(truncPath);
    await w1.appendChainedBatch!([makeRaw('1'.repeat(32), 'run-trunc')]);
    appendFileSync(truncPath, '{"event_id":"partial-crash-line","seq":2');
    const w2 = createNdjsonAuditWriter(truncPath);
    await w2.appendChainedBatch!([makeRaw('2'.repeat(32), 'run-trunc')]);
    await w2.appendChainedBatch!([makeRaw('3'.repeat(32), 'run-trunc')]);
    const validTruncRecs = readFileSync(truncPath, 'utf8').split('\n').filter(Boolean).flatMap(l => {
      try { return [JSON.parse(l) as RelayAuditRecord]; } catch { return []; }
    });
    expect(validTruncRecs.map(r => r.seq)).toEqual([1, 2, 3]);
    expect(verifyAuditReceiptChain(validTruncRecs).ok).toBe(true);
  });
});
