import { describe, test, expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { operations } from '../src/core/operations.ts';
import { OPERATION_MANIFEST } from '../src/core/operation-manifest.generated.ts';
import {
  buildCitationReceipt,
  buildDocumentLineIndex,
  computeExcerptSha256,
  computeSkillLockSha256,
  createNdjsonAuditWriter,
  createRelayAuditSink,
  createSqliteAuditWriter,
  isRelayAuditToolName,
  mapByteSpanToLines,
  mapChunkToLines,
  normalizeLf,
  RELAY_AUDIT_TABLE,
  sliceDocumentLines,
  verifyCitationReceipt,
  type RelayAuditRecord,
} from '../src/mcp/audit-receipts.ts';

describe('LF-normalized excerpt_sha256 and chunk-to-line mapping', () => {
  test('normalizeLf and computeExcerptSha256 produce identical digests across LF, CRLF, and CR', () => {
    const lf = 'line one\nline two\nline three\n';
    const crlf = 'line one\r\nline two\r\nline three\r\n';
    const cr = 'line one\rline two\rline three\r';
    expect(normalizeLf(crlf)).toBe(lf);
    expect(normalizeLf(cr)).toBe(lf);
    const hLf = computeExcerptSha256(lf);
    expect(hLf).toMatch(/^[0-9a-f]{64}$/);
    expect(computeExcerptSha256(crlf)).toBe(hLf);
    expect(computeExcerptSha256(cr)).toBe(hLf);
  });

  test('computeExcerptSha256 hashes empty and multi-byte UTF-8 strings deterministically', () => {
    expect(computeExcerptSha256('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    const a = computeExcerptSha256('Observatory αβγ — 42°N\r\nCatalog ✓');
    const b = computeExcerptSha256('Observatory αβγ — 42°N\nCatalog ✓');
    expect(a).toBe(b);
  });

  test('buildDocumentLineIndex and sliceDocumentLines handle 1-based inclusive bounds and trailing newlines', () => {
    const idx = buildDocumentLineIndex('alpha\r\nbeta\r\ngamma\r\n');
    expect(idx.total_lines).toBe(3);
    expect(idx.lines).toEqual(['alpha', 'beta', 'gamma']);
    const span = sliceDocumentLines(idx, 2, 3);
    expect(span).not.toBeNull();
    expect(span!.excerpt).toBe('beta\ngamma');
    expect(span!.excerpt_sha256).toBe(computeExcerptSha256('beta\r\ngamma'));
    expect(sliceDocumentLines(idx, 0, 1)).toBeNull();
    expect(sliceDocumentLines(idx, 3, 2)).toBeNull();
    expect(sliceDocumentLines(idx, 1, 4)).toBeNull();
  });

  test('mapByteSpanToLines handles multi-byte UTF-8 and CRLF vs LF parity', () => {
    const lfDoc = 'hdr\nαβγ line\ntail\n';
    const crlfDoc = 'hdr\r\nαβγ line\r\ntail\r\n';
    const lfStart = Buffer.byteLength('hdr\n', 'utf8');
    const lfEnd = lfStart + Buffer.byteLength('αβγ line', 'utf8');
    const crlfStart = Buffer.byteLength('hdr\r\n', 'utf8');
    const crlfEnd = crlfStart + Buffer.byteLength('αβγ line', 'utf8');
    const rLf = mapByteSpanToLines(lfDoc, lfStart, lfEnd);
    const rCrlf = mapByteSpanToLines(crlfDoc, crlfStart, crlfEnd);
    expect(rLf).not.toBeNull();
    expect(rCrlf).not.toBeNull();
    expect(rLf!.line_start).toBe(2);
    expect(rLf!.line_end).toBe(2);
    expect(rCrlf!.line_start).toBe(2);
    expect(rCrlf!.line_end).toBe(2);
    expect(rCrlf!.excerpt_sha256).toBe(rLf!.excerpt_sha256);
    expect(mapByteSpanToLines(lfDoc, -1, 2)).toBeNull();
    expect(mapByteSpanToLines(lfDoc, 5, 2)).toBeNull();
  });

  test('mapChunkToLines supports explicit lines, byte spans, unique text match, and fails closed on missing text', () => {
    const doc = 'first\nsecond repeat\nthird unique\nsecond repeat\n';
    const byLines = mapChunkToLines(doc, { line_start: 2, line_end: 3 });
    expect(byLines?.anchor).toBe('explicit_lines');
    expect(byLines?.line_start).toBe(2);
    expect(byLines?.line_end).toBe(3);

    const byUnique = mapChunkToLines(doc, { text: 'third unique' });
    expect(byUnique?.anchor).toBe('text_unique');
    expect(byUnique?.line_start).toBe(3);
    expect(byUnique?.ambiguous).toBeUndefined();

    const bySecond = mapChunkToLines(doc, { text: 'second repeat', occurrence: 1 });
    expect(bySecond?.anchor).toBe('text_occurrence');
    expect(bySecond?.line_start).toBe(4);
    expect(bySecond?.ambiguous).toBe(true);

    expect(mapChunkToLines(doc, { text: 'absent phrase' })).toBeNull();
  });

  test('buildCitationReceipt and verifyCitationReceipt verify page and skill citations across CRLF/LF', () => {
    const lfDoc = '# Dome\nStep 1: align mirror\nStep 2: verify lock\n';
    const crlfDoc = lfDoc.replace(/\n/g, '\r\n');
    const receipt = buildCitationReceipt({
      kind: 'page',
      slug: 'observatory/dome',
      source_id: 'default',
      revision: 'rev-1',
      documentText: lfDoc,
      chunk: { line_start: 2, line_end: 3 },
    });
    expect(receipt).not.toBeNull();
    expect(verifyCitationReceipt(crlfDoc, receipt!).valid).toBe(true);
    expect(verifyCitationReceipt(lfDoc + 'tampered', receipt!)).toEqual({ valid: false, reason: 'sha256_mismatch' });
    expect(verifyCitationReceipt(lfDoc, { ...receipt!, line_end: 99 })).toEqual({ valid: false, reason: 'invalid_line_range' });
    expect(verifyCitationReceipt(lfDoc, { ...receipt!, excerpt_sha256: '0'.repeat(64) })).toEqual({ valid: false, reason: 'excerpt_sha256_mismatch' });

    const lockA = computeSkillLockSha256({
      qualified_id: 'skill:b:s:i:p:dome',
      name: 'dome',
      revision: 'rev-1',
      description: 'Dome calibration',
      triggers: ['calibrate dome'],
      body: lfDoc,
    });
    const lockB = computeSkillLockSha256({
      qualified_id: 'skill:b:s:i:p:dome',
      name: 'dome',
      revision: 'rev-1',
      description: 'Dome calibration',
      triggers: ['calibrate dome'],
      body: crlfDoc,
    });
    expect(lockA).toBe(lockB);
  });
});

describe('async-batched relay_audit sink and MCP non-exposure', () => {
  test('batches high-frequency records asynchronously and flushes/closes deterministically', async () => {
    const batches: RelayAuditRecord[][] = [];
    const sink = createRelayAuditSink({
      maxBatchSize: 4,
      flushIntervalMs: 50,
      writer: {
        writeBatch(records) {
          batches.push([...records]);
        },
      },
    });
    for (let i = 0; i < 10; i++) {
      expect(sink.record({
        namespace_id: 'a'.repeat(32),
        agent_id: 'worker-1',
        grant_id: 'b'.repeat(32),
        token_sha256: 'raw-unhashed-input-gets-hashed',
        tool: 'get_page',
        outcome: 'allow',
        code: 'OK',
        latency_ms: i,
      })).toBe(true);
    }
    await sink.flush();
    expect(sink.stats().written).toBe(10);
    expect(batches.flat().every(r => /^[0-9a-f]{64}$/.test(r.token_sha256))).toBe(true);
    await sink.close();
    expect(sink.stats().closed).toBe(true);
  });

  test('NDJSON audit writer writes 0600 file and SQLite writer uses WAL with synchronous != FULL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-audit-test-'));
    try {
      const ndjsonPath = join(dir, 'audit.ndjson');
      const ndSink = createRelayAuditSink({ writer: createNdjsonAuditWriter(ndjsonPath), maxBatchSize: 2, flushIntervalMs: 20 });
      ndSink.record({
        namespace_id: 'a'.repeat(32),
        agent_id: 'worker-1',
        grant_id: 'b'.repeat(32),
        token_sha256: 'c'.repeat(64),
        tool: 'get_page',
        outcome: 'allow',
        code: 'OK',
        latency_ms: 3,
      });
      await ndSink.close();
      if (process.platform !== 'win32') {
        expect(statSync(ndjsonPath).mode & 0o777).toBe(0o600);
      }
      const lines = readFileSync(ndjsonPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(lines).toHaveLength(1);
      expect(lines[0].tool).toBe('get_page');

      const dbPath = join(dir, 'relay-audit.sqlite');
      const sqSink = createRelayAuditSink({ writer: createSqliteAuditWriter(dbPath), maxBatchSize: 2, flushIntervalMs: 20 });
      sqSink.record({
        namespace_id: 'a'.repeat(32),
        agent_id: 'worker-1',
        grant_id: 'b'.repeat(32),
        token_sha256: 'c'.repeat(64),
        tool: 'resolve_skills',
        outcome: 'allow',
        code: 'OK',
        latency_ms: 4,
      });
      await sqSink.close();
      if (process.platform !== 'win32') {
        expect(statSync(dbPath).mode & 0o777).toBe(0o600);
      }
      const db = new Database(dbPath, { readonly: true });
      try {
        const mode = db.query('PRAGMA journal_mode').get() as { journal_mode: string };
        expect(mode.journal_mode.toLowerCase()).toBe('wal');
        const count = db.query(`SELECT COUNT(*) AS n FROM ${RELAY_AUDIT_TABLE}`).get() as { n: number };
        expect(count.n).toBe(1);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('relay_audit is strictly unexposed across all registered MCP operations and manifest', () => {
    expect(isRelayAuditToolName('relay_audit')).toBe(true);
    expect(isRelayAuditToolName('get_relay_audit')).toBe(true);
    expect(isRelayAuditToolName('relay_audit_query')).toBe(true);
    expect(isRelayAuditToolName('get_page')).toBe(false);
    for (const op of operations) {
      expect(isRelayAuditToolName(op.name)).toBe(false);
    }
    for (const meta of OPERATION_MANIFEST) {
      expect(isRelayAuditToolName(meta.name)).toBe(false);
    }
  });

  test('concurrent close() calls await full drain, post-close record increments dropped, and throwing onError never crashes drain', async () => {
    let attempts = 0;
    const sink = createRelayAuditSink({
      maxBatchSize: 1,
      flushIntervalMs: 10,
      writer: {
        async writeBatch() {
          attempts++;
          if (attempts === 1) throw new Error('simulated transient write error');
          await new Promise(r => setTimeout(r, 15));
        },
      },
      onError() {
        throw new Error('observer threw');
      },
    });
    expect(sink.record({
      namespace_id: 'a'.repeat(32),
      agent_id: 'w',
      grant_id: 'b'.repeat(32),
      token_sha256: 'c'.repeat(64),
      tool: 'get_page',
      outcome: 'allow',
      code: 'OK',
      latency_ms: 1,
    })).toBe(true);
    expect(sink.record({
      namespace_id: 'a'.repeat(32),
      agent_id: 'w',
      grant_id: 'b'.repeat(32),
      token_sha256: 'c'.repeat(64),
      tool: 'get_page',
      outcome: 'allow',
      code: 'OK',
      latency_ms: 2,
    })).toBe(true);
    await Promise.all([sink.close(), sink.close()]);
    expect(sink.stats().errors).toBe(1);
    expect(sink.stats().written).toBe(1);
    expect(sink.stats().dropped).toBe(1);
    expect(sink.record({
      namespace_id: 'a'.repeat(32),
      agent_id: 'w',
      grant_id: 'b'.repeat(32),
      token_sha256: 'c'.repeat(64),
      tool: 'get_page',
      outcome: 'allow',
      code: 'OK',
      latency_ms: 3,
    })).toBe(false);
    expect(sink.stats().dropped).toBe(2);

    // Fallback stderr warning when onError is omitted and writeBatch fails (red-team#7)
    const stderrChunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write;
    try {
      const noErrSink = createRelayAuditSink({
        maxBatchSize: 2,
        flushIntervalMs: 10,
        writer: { async writeBatch() { throw new Error('disk full'); } },
      });
      noErrSink.record({
        namespace_id: 'a'.repeat(32), agent_id: 'w', grant_id: 'b'.repeat(32),
        token_sha256: 'c'.repeat(64), tool: 'get_page', outcome: 'allow', code: 'OK', latency_ms: 1,
      });
      noErrSink.record({
        namespace_id: 'a'.repeat(32), agent_id: 'w', grant_id: 'b'.repeat(32),
        token_sha256: 'c'.repeat(64), tool: 'get_page', outcome: 'allow', code: 'OK', latency_ms: 2,
      });
      await noErrSink.close();
      expect(noErrSink.stats().errors).toBe(1);
      expect(noErrSink.stats().dropped).toBe(2);
      expect(stderrChunks.join('')).toContain('2 records dropped');
      expect(stderrChunks.join('')).toContain('disk full');
    } finally {
      process.stderr.write = origWrite;
    }
  });
});
