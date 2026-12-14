import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { operations } from '../src/core/operations.ts';
import { OPERATION_MANIFEST } from '../src/core/operation-manifest.generated.ts';
import {
  buildCitationReceipt,
  buildDocumentLineIndex,
  computeExcerptSha256,
  createNdjsonAuditWriter,
  createRelayAuditSink,
  createSqliteAuditWriter,
  isRelayAuditToolName,
  mapByteSpanToLines,
  mapChunkToLines,
  normalizeLf,
  sliceDocumentLines,
  verifyCitationReceipt,
  type RelayAuditRecord,
} from '../src/mcp/audit-receipts.ts';

describe('LF-normalized excerpt_sha256 and chunk-to-line mapping', () => {
  test('normalizeLf and computeExcerptSha256 produce identical digests across LF, CRLF, and CR', () => {
    const lf = '# Observatory Checklist\nVerify dome shutter\nLog barometric pressure\n';
    const crlf = lf.replace(/\n/g, '\r\n');
    const cr = lf.replace(/\n/g, '\r');
    const mixed = '# Observatory Checklist\r\nVerify dome shutter\rLog barometric pressure\n';

    expect(normalizeLf(crlf)).toBe(lf);
    expect(normalizeLf(cr)).toBe(lf);
    expect(normalizeLf(mixed)).toBe(lf);

    const hLf = computeExcerptSha256(lf);
    expect(hLf).toMatch(/^[0-9a-f]{64}$/);
    expect(computeExcerptSha256(crlf)).toBe(hLf);
    expect(computeExcerptSha256(cr)).toBe(hLf);
    expect(computeExcerptSha256(mixed)).toBe(hLf);
  });

  test('computeExcerptSha256 hashes empty and multi-byte UTF-8 strings deterministically', () => {
    expect(computeExcerptSha256('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    const cjkLf = '植物園の点検\n時刻表の確認\n';
    const cjkCrlf = '植物園の点検\r\n時刻表の確認\r\n';
    expect(computeExcerptSha256(cjkCrlf)).toBe(computeExcerptSha256(cjkLf));
  });

  test('buildDocumentLineIndex and sliceDocumentLines handle 1-based inclusive bounds and trailing newlines', () => {
    const doc = 'line one\nline two\nline three\n';
    const idx = buildDocumentLineIndex(doc);
    expect(idx.total_lines).toBe(3);
    expect(buildDocumentLineIndex('').total_lines).toBe(0);
    expect(buildDocumentLineIndex('single').total_lines).toBe(1);

    const slice = sliceDocumentLines(idx, 2, 3);
    expect(slice).not.toBeNull();
    expect(slice!.line_start).toBe(2);
    expect(slice!.line_end).toBe(3);
    expect(slice!.excerpt).toBe('line two\nline three');
    expect(slice!.excerpt_sha256).toBe(computeExcerptSha256('line two\nline three'));

    expect(sliceDocumentLines(idx, 0, 1)).toBeNull();
    expect(sliceDocumentLines(idx, 3, 2)).toBeNull();
    expect(sliceDocumentLines(idx, 1, 4)).toBeNull();
  });

  test('mapByteSpanToLines handles multi-byte UTF-8 and CRLF vs LF parity', () => {
    const lf = 'α: greenhouse\nβ: irrigation\nγ: telemetry\n';
    const crlf = lf.replace(/\n/g, '\r\n');

    const lfBuf = Buffer.from(lf, 'utf8');
    const lfStart = lfBuf.indexOf(Buffer.from('β: irrigation', 'utf8'));
    const lfEnd = lfStart + Buffer.byteLength('β: irrigation\n', 'utf8');
    const mappedLf = mapByteSpanToLines(lf, lfStart, lfEnd);

    const crlfBuf = Buffer.from(crlf, 'utf8');
    const crlfStart = crlfBuf.indexOf(Buffer.from('β: irrigation', 'utf8'));
    const crlfEnd = crlfStart + Buffer.byteLength('β: irrigation\r\n', 'utf8');
    const mappedCrlf = mapByteSpanToLines(crlf, crlfStart, crlfEnd);

    expect(mappedLf).not.toBeNull();
    expect(mappedCrlf).not.toBeNull();
    expect(mappedLf!.line_start).toBe(2);
    expect(mappedLf!.line_end).toBe(2);
    expect(mappedCrlf!.line_start).toBe(2);
    expect(mappedCrlf!.line_end).toBe(2);
    expect(mappedCrlf!.excerpt_sha256).toBe(mappedLf!.excerpt_sha256);
    expect(mapByteSpanToLines(lf, -1, 5)).toBeNull();
    expect(mapByteSpanToLines(lf, 10, 5)).toBeNull();
    expect(mapByteSpanToLines(lf, 0, lfBuf.length + 1)).toBeNull();
  });

  test('mapChunkToLines supports explicit lines, byte spans, unique text match, and fails closed on missing text', () => {
    const doc = [
      '# Railway Timetable Protocol',
      'Track 1 departs 06:15',
      'Track 2 departs 07:30',
      'Track 3 departs 08:45',
    ].join('\r\n');

    const byLines = mapChunkToLines(doc, { line_start: 2, line_end: 3 });
    expect(byLines?.anchor).toBe('explicit_lines');
    expect(byLines?.line_start).toBe(2);
    expect(byLines?.line_end).toBe(3);

    const byText = mapChunkToLines(doc, { text: 'Track 2 departs 07:30\nTrack 3 departs 08:45' });
    expect(byText?.anchor).toBe('text_unique');
    expect(byText?.line_start).toBe(3);
    expect(byText?.line_end).toBe(4);
    expect(byText?.excerpt_sha256).toBe(computeExcerptSha256('Track 2 departs 07:30\nTrack 3 departs 08:45'));

    expect(mapChunkToLines(doc, { text: 'nonexistent platform 99' })).toBeNull();
  });

  test('buildCitationReceipt and verifyCitationReceipt verify page and skill citations across CRLF/LF', () => {
    const pageCrlf = '---\r\ntitle: Library Catalog\r\n---\r\nCall number QA76\r\nShelf B4\r\n';
    const pageLf = normalizeLf(pageCrlf);

    const receipt = buildCitationReceipt({
      kind: 'page',
      slug: 'library/catalog-qa76',
      source_id: 'botanical-ops',
      revision: 'rev-001',
      documentText: pageCrlf,
      chunk: { line_start: 4, line_end: 5 },
    });
    expect(receipt).not.toBeNull();
    expect(receipt!.slug).toBe('library/catalog-qa76');
    expect(receipt!.revision).toBe('rev-001');
    expect(receipt!.line_start).toBe(4);
    expect(receipt!.line_end).toBe(5);

    expect(verifyCitationReceipt(pageLf, receipt!)).toEqual({ valid: true });
    expect(verifyCitationReceipt(pageLf + 'tampered', receipt!)).toEqual({ valid: false, reason: 'sha256_mismatch' });
    expect(verifyCitationReceipt(pageLf, { ...receipt!, excerpt_sha256: '0'.repeat(64) })).toEqual({
      valid: false,
      reason: 'excerpt_sha256_mismatch',
    });
    expect(verifyCitationReceipt(pageLf, { ...receipt!, line_end: 99 })).toEqual({
      valid: false,
      reason: 'invalid_line_range',
    });

    const skillDoc = '---\nname: observatory-check\ndescription: Dome checks\n---\nInspect mirror\n';
    const skillReceipt = buildCitationReceipt({
      kind: 'skill',
      qualified_id: 'skill:b1:obs:inc1:pack1:observatory-check',
      source_id: 'obs',
      revision: '11111111-1111-1111-1111-111111111111',
      documentText: skillDoc,
      chunk: { text: 'Inspect mirror' },
    });
    expect(skillReceipt?.qualified_id).toBe('skill:b1:obs:inc1:pack1:observatory-check');
    expect(verifyCitationReceipt(skillDoc, skillReceipt!)).toEqual({ valid: true });
  });
});

describe('async-batched relay_audit sink and MCP non-exposure', () => {
  test('batches high-frequency records asynchronously and flushes/closes deterministically', async () => {
    const batches: RelayAuditRecord[][] = [];
    let closed = false;
    const sink = createRelayAuditSink({
      maxBatchSize: 10,
      flushIntervalMs: 5000,
      writer: {
        async writeBatch(records) {
          await Bun.sleep(2);
          batches.push([...records]);
        },
        close() {
          closed = true;
        },
      },
    });

    for (let i = 0; i < 25; i++) {
      const ok = sink.record({
        namespace_id: 'a'.repeat(32),
        agent_id: 'worker-1',
        grant_id: 'b'.repeat(32),
        token_sha256: 'c'.repeat(64),
        tool: 'get_page',
        outcome: 'allow',
        code: 'OK',
        latency_ms: i,
        result_bytes: 128,
      });
      expect(ok).toBe(true);
    }

    await Promise.all([sink.flush(), sink.flush()]);
    expect(sink.stats().written).toBe(25);
    expect(sink.stats().queued).toBe(0);
    expect(batches.flat().length).toBe(25);
    expect(batches.length).toBeGreaterThanOrEqual(2);
    expect(batches.length).toBeLessThan(25);

    await sink.close();
    expect(closed).toBe(true);
    expect(sink.stats().closed).toBe(true);
    expect(
      sink.record({
        namespace_id: 'a'.repeat(32),
        agent_id: 'worker-1',
        grant_id: 'b'.repeat(32),
        token_sha256: 'c'.repeat(64),
        tool: 'get_page',
        outcome: 'allow',
        code: 'OK',
        latency_ms: 1,
      }),
    ).toBe(false);
  });

  test('NDJSON audit writer writes 0600 file and SQLite writer uses WAL with synchronous != FULL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-relay-audit-'));
    try {
      const ndjsonPath = join(dir, 'audit.ndjson');
      const ndjsonSink = createRelayAuditSink({ writer: createNdjsonAuditWriter(ndjsonPath), maxBatchSize: 4 });
      ndjsonSink.record({
        namespace_id: '1'.repeat(32),
        agent_id: 'worker-ndjson',
        grant_id: '2'.repeat(32),
        token_sha256: '3'.repeat(64),
        tool: 'resolve_skills',
        outcome: 'allow',
        code: 'OK',
        latency_ms: 4,
      });
      await ndjsonSink.close();
      if (process.platform !== 'win32') {
        expect(statSync(ndjsonPath).mode & 0o777).toBe(0o600);
      }
      const lines = readFileSync(ndjsonPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
      expect(lines).toHaveLength(1);
      expect(lines[0].tool).toBe('resolve_skills');

      const sqlitePath = join(dir, 'relay-audit.sqlite');
      const sqliteWriter = createSqliteAuditWriter(sqlitePath);
      const sqliteSink = createRelayAuditSink({ writer: sqliteWriter, maxBatchSize: 4 });
      for (let i = 0; i < 6; i++) {
        sqliteSink.record({
          namespace_id: '4'.repeat(32),
          agent_id: 'worker-sqlite',
          grant_id: '5'.repeat(32),
          token_sha256: '6'.repeat(64),
          tool: 'get_page',
          outcome: i % 2 === 0 ? 'allow' : 'deny',
          code: i % 2 === 0 ? 'OK' : 'DENIED',
          latency_ms: i + 1,
        });
      }
      await sqliteSink.flush();
      if (process.platform !== 'win32') {
        expect(statSync(sqlitePath).mode & 0o777).toBe(0o600);
        for (const sidecar of [`${sqlitePath}-wal`, `${sqlitePath}-shm`]) {
          if (existsSync(sidecar)) expect(statSync(sidecar).mode & 0o777).toBe(0o600);
        }
      }
      await sqliteSink.close();
      const db = new Database(sqlitePath, { readonly: true });
      try {
        const mode = db.query('PRAGMA journal_mode').get() as { journal_mode: string };
        expect(mode.journal_mode.toLowerCase()).toBe('wal');
        const row = db.query('SELECT COUNT(*) AS cnt FROM relay_audit').get() as { cnt: number };
        expect(row.cnt).toBe(6);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('relay_audit is strictly unexposed across all registered MCP operations and manifest', () => {
    const exposedOps = operations.filter(op => isRelayAuditToolName(op.name));
    const exposedManifest = OPERATION_MANIFEST.filter(op => isRelayAuditToolName(op.name));
    expect(exposedOps).toEqual([]);
    expect(exposedManifest).toEqual([]);
    expect(isRelayAuditToolName('relay_audit')).toBe(true);
    expect(isRelayAuditToolName('get_relay_audit')).toBe(true);
    expect(isRelayAuditToolName('query_relay_audit')).toBe(true);
    expect(isRelayAuditToolName('get_page')).toBe(false);
  });

  test('concurrent close() calls await full drain, post-close record increments dropped, and throwing onError never crashes drain', async () => {
    let writerClosed = false;
    let writtenCount = 0;
    let firstBatch = true;
    const sink = createRelayAuditSink({
      maxBatchSize: 2,
      flushIntervalMs: 5000,
      writer: {
        async writeBatch(records) {
          await Bun.sleep(20);
          if (firstBatch) {
            firstBatch = false;
            throw new Error('transient writer failure');
          }
          writtenCount += records.length;
        },
        async close() {
          await Bun.sleep(10);
          writerClosed = true;
        },
      },
      onError() {
        throw new Error('observer boom');
      },
    });
    for (let i = 0; i < 4; i++) {
      sink.record({
        namespace_id: 'a'.repeat(32),
        agent_id: 'worker-drain',
        grant_id: 'b'.repeat(32),
        token_sha256: 'c'.repeat(64),
        tool: 'get_page',
        outcome: 'allow',
        code: 'OK',
        latency_ms: i,
      });
    }
    const [c1, c2] = [sink.close(), sink.close()];
    let c2ResolvedEarly = false;
    void c2.then(() => {
      if (!writerClosed) c2ResolvedEarly = true;
    });
    await Promise.all([c1, c2]);
    expect(writerClosed).toBe(true);
    expect(c2ResolvedEarly).toBe(false);
    expect(writtenCount).toBe(2);
    expect(sink.stats().errors).toBe(1);
    const beforeDrop = sink.stats().dropped;
    expect(sink.record({
      namespace_id: 'a'.repeat(32),
      agent_id: 'worker-drain',
      grant_id: 'b'.repeat(32),
      token_sha256: 'c'.repeat(64),
      tool: 'get_page',
      outcome: 'allow',
      code: 'OK',
      latency_ms: 1,
    })).toBe(false);
    expect(sink.stats().dropped).toBe(beforeDrop + 1);
  });
});
