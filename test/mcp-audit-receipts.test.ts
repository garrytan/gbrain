import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { SCOPED_ALLOWED_READ_OPS, hashBearerToken } from '../src/mcp/scope-middleware.ts';
import { OPERATION_MANIFEST } from '../src/core/operation-manifest.generated.ts';

describe('Scoped MCP LF-normalized citation receipts', () => {
  test('normalizes CRLF and bare CR identically to LF and preserves exact excerpt sha256', () => {
    const lf = 'alpha\nbeta\ngamma\ndelta\n';
    const crlf = 'alpha\r\nbeta\r\ngamma\r\ndelta\r\n';
    const cr = 'alpha\rbeta\rgamma\rdelta\r';

    expect(normalizeLf(crlf)).toBe(lf);
    expect(normalizeLf(cr)).toBe(lf);

    const rLf = buildCitationReceipt({
      kind: 'page', slug: 'notes/demo', revision: 'rev-1', documentText: lf, chunk: { line_start: 2, line_end: 3 },
    });
    const rCrlf = buildCitationReceipt({
      kind: 'page', slug: 'notes/demo', revision: 'rev-1', documentText: crlf, chunk: { line_start: 2, line_end: 3 },
    });
    const rCr = buildCitationReceipt({
      kind: 'page', slug: 'notes/demo', revision: 'rev-1', documentText: cr, chunk: { line_start: 2, line_end: 3 },
    });

    expect(rLf).not.toBeNull();
    expect(rCrlf).toEqual(rLf);
    expect(rCr).toEqual(rLf);
    expect(rLf!.excerpt_sha256).toBe(computeExcerptSha256('beta\r\ngamma'));
    expect(verifyCitationReceipt(lf, rLf!).valid).toBe(true);
    expect(verifyCitationReceipt(crlf, rLf!).valid).toBe(true);
    expect(verifyCitationReceipt(cr, rLf!).valid).toBe(true);
  });

  test('fails closed on out-of-range lines, invalid line spans, and tampered receipts', () => {
    const doc = 'line1\nline2\nline3';
    const idx = buildDocumentLineIndex(doc);
    expect(idx.total_lines).toBe(3);
    expect(sliceDocumentLines(idx, 0, 1)).toBeNull();
    expect(sliceDocumentLines(idx, 3, 2)).toBeNull();
    expect(sliceDocumentLines(idx, 1, 4)).toBeNull();
    expect(buildCitationReceipt({
      kind: 'page', slug: 'notes/demo', revision: 'rev-1', documentText: doc, chunk: { line_start: 2, line_end: 9 },
    })).toBeNull();

    const valid = buildCitationReceipt({
      kind: 'page', slug: 'notes/demo', revision: 'rev-1', documentText: doc, chunk: { line_start: 1, line_end: 2 },
    })!;
    expect(verifyCitationReceipt(doc, valid).valid).toBe(true);

    const tamperedDoc = 'line1\nCHANGED\nline3';
    const vTampered = verifyCitationReceipt(tamperedDoc, valid);
    expect(vTampered.valid).toBe(false);
    expect(vTampered.reason).toBe('sha256_mismatch');

    const vBadExcerpt = verifyCitationReceipt(doc, { ...valid, excerpt_sha256: '0'.repeat(64) });
    expect(vBadExcerpt.valid).toBe(false);
    expect(vBadExcerpt.reason).toBe('excerpt_sha256_mismatch');

    const vBadSpan = verifyCitationReceipt(doc, { ...valid, line_end: 99 });
    expect(vBadSpan.valid).toBe(false);
    expect(vBadSpan.reason).toBe('invalid_line_range');
  });

  test('maps UTF-8 byte spans and chunk locators deterministically across CRLF/LF documents', () => {
    const doc = 'intro\r\nsecond line café\r\nthird line\r\n';
    const start = Buffer.byteLength('intro\r\n', 'utf8');
    const end = start + Buffer.byteLength('second line café', 'utf8');
    const span = mapByteSpanToLines(doc, start, end);
    expect(span).not.toBeNull();
    expect(span!.line_start).toBe(2);
    expect(span!.line_end).toBe(2);

    const mapped = mapChunkToLines(doc, { text: 'second line café' });
    expect(mapped).not.toBeNull();
    expect(mapped!.line_start).toBe(2);
    expect(mapped!.line_end).toBe(2);
    expect(mapped!.excerpt).toBe('second line café');

    expect(mapChunkToLines(doc, { byte_start: start, byte_end: end })?.line_start).toBe(2);
    expect(mapChunkToLines(doc, { text: 'does-not-exist-anywhere' })).toBeNull();
  });

  test('computeSkillLockSha256 is deterministic across CRLF/LF and sensitive to revision and body', () => {
    const base = {
      qualified_id: 'brain-1:default:inc-1:core:ops-guide',
      name: 'ops-guide',
      revision: 'rev-abc',
      description: 'Operational checklist',
      triggers: ['deploy', 'canary'],
      body: 'Line 1\nLine 2\n',
    };
    const h1 = computeSkillLockSha256(base);
    const h2 = computeSkillLockSha256({ ...base, body: 'Line 1\r\nLine 2\r\n' });
    const h3 = computeSkillLockSha256({ ...base, revision: 'rev-def' });
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('Scoped MCP unexposed async relay_audit sink', () => {
  test('relay_audit is strictly unexposed over MCP and rejected by scoped tool checks', () => {
    expect(RELAY_AUDIT_TABLE).toBe('relay_audit');
    expect(isRelayAuditToolName('relay_audit')).toBe(true);
    expect(isRelayAuditToolName('relay_audit_read')).toBe(true);
    expect(isRelayAuditToolName('search')).toBe(false);

    for (const op of OPERATION_MANIFEST) {
      expect(isRelayAuditToolName(op.name)).toBe(false);
    }
    for (const tool of SCOPED_ALLOWED_READ_OPS) {
      expect(isRelayAuditToolName(tool)).toBe(false);
    }
  });

  test('async NDJSON sink records token_sha256 only, never raw tokens, and drains cleanly on close', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-audit-ndjson-'));
    try {
      const logPath = join(dir, 'relay-audit.ndjson');
      const rawSecret = 'raw-super-secret-bearer-token-value-123456';
      const tokenHash = hashBearerToken(rawSecret);

      const sink = createRelayAuditSink({
        writer: createNdjsonAuditWriter(logPath),
        maxBatchSize: 2,
      });

      expect(sink.record({
        namespace_id: 'ns-alpha',
        agent_id: 'worker-1',
        grant_id: 'grant-01',
        token_sha256: tokenHash,
        tool: 'search',
        outcome: 'allow',
        code: 'OK',
        latency_ms: 12,
        result_bytes: 512,
      })).toBe(true);

      // Raw non-hex token passed into token_sha256 must be hashed before persistence (never stored raw)
      expect(sink.record({
        namespace_id: 'ns-alpha',
        agent_id: 'worker-1',
        grant_id: 'grant-01',
        token_sha256: rawSecret,
        tool: 'get_page',
        outcome: 'deny',
        code: 'UNAUTHORIZED',
        latency_ms: 2,
      })).toBe(true);

      await sink.flush();
      await sink.close();
      expect(sink.record({
        namespace_id: 'ns-alpha',
        agent_id: 'worker-1',
        grant_id: 'grant-01',
        token_sha256: tokenHash,
        tool: 'query',
        outcome: 'allow',
        code: 'OK',
        latency_ms: 1,
      })).toBe(false);

      const rawFile = readFileSync(logPath, 'utf8');
      expect(rawFile).not.toContain(rawSecret);
      const rows = rawFile.trim().split('\n').map(l => JSON.parse(l) as RelayAuditRecord);
      expect(rows).toHaveLength(2);
      expect(rows[0]!.token_sha256).toBe(tokenHash);
      expect(rows[1]!.token_sha256).toBe(tokenHash);
      expect(rows[1]!.token_sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(sink.stats().written).toBe(2);
      expect(sink.stats().dropped).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('SQLite sink writes exclusively to relay_audit table and bounded queue handles overflow + writer errors safely', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-audit-sqlite-'));
    try {
      const dbPath = join(dir, 'audit.sqlite');
      const writer = createSqliteAuditWriter(dbPath);
      const sink = createRelayAuditSink({ writer });
      const tokenHash = hashBearerToken('tok-sqlite-test');

      sink.record({
        namespace_id: 'ns-1',
        agent_id: 'agent-1',
        grant_id: 'g-1',
        token_sha256: tokenHash,
        tool: 'resolve_skills',
        outcome: 'allow',
        code: 'OK',
        latency_ms: 5,
        result_bytes: 256,
      });
      await sink.flush();
      await sink.close();
      expect(sink.stats().written).toBe(1);

      const { Database } = await import('bun:sqlite');
      const db = new Database(dbPath, { readonly: true });
      const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
      expect(tables.map(t => t.name)).toContain('relay_audit');
      expect(tables.map(t => t.name)).not.toContain('pages');
      expect(tables.map(t => t.name)).not.toContain('facts');
      const rows = db.query('SELECT tool, outcome, token_sha256 FROM relay_audit').all() as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.tool).toBe('resolve_skills');
      expect(rows[0]!.outcome).toBe('allow');
      expect(rows[0]!.token_sha256).toBe(tokenHash);
      db.close();

      let releaseWrite!: () => void;
      const blocked = new Promise<void>(r => { releaseWrite = r; });
      let calls = 0;
      const flakySink = createRelayAuditSink({
        maxQueueSize: 2,
        maxBatchSize: 1,
        writer: {
          writeBatch: async () => {
            calls++;
            if (calls === 1) await blocked;
            throw new Error('simulated disk error');
          },
        },
      });
      flakySink.record({ namespace_id: 'n', agent_id: 'a', grant_id: 'g', token_sha256: tokenHash, tool: 'search', outcome: 'allow', code: 'OK', latency_ms: 1 });
      flakySink.record({ namespace_id: 'n', agent_id: 'a', grant_id: 'g', token_sha256: tokenHash, tool: 'search', outcome: 'allow', code: 'OK', latency_ms: 1 });
      flakySink.record({ namespace_id: 'n', agent_id: 'a', grant_id: 'g', token_sha256: tokenHash, tool: 'search', outcome: 'allow', code: 'OK', latency_ms: 1 });
      const dropped = flakySink.record({ namespace_id: 'n', agent_id: 'a', grant_id: 'g', token_sha256: tokenHash, tool: 'search', outcome: 'allow', code: 'OK', latency_ms: 1 });
      expect(dropped).toBe(false);
      expect(flakySink.stats().dropped).toBeGreaterThanOrEqual(1);
      releaseWrite();
      await flakySink.flush();
      await flakySink.close();
      expect(flakySink.stats().errors).toBeGreaterThanOrEqual(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
