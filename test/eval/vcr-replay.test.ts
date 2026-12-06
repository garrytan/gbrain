import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HarnessError, type Arm } from '../../eval/runner/cat40/loop.ts';
import {
  canonicalJson,
  computeRequestFingerprint,
  loadVcrCassette,
  parseAndVerifyVcrCassette,
  serializeVcrCassette,
  VCR_CASSETTE_SCHEMA,
  VcrError,
  VcrRecorder,
  VcrReplayer,
  verifyVcrCassetteFile,
} from '../../eval/runner/vcr-replay.ts';

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'vcr-replay-test-'));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('VCR saved-tool-response replay (vcr-replay.ts)', () => {
  test('canonicalJson and computeRequestFingerprint are key-order invariant and reject non-JSON values', () => {
    const a = computeRequestFingerprint({
      tool: 'query',
      namespace: 'blm-w01',
      scope: 'q1',
      args: { limit: 20, query: 'harbor freightway', filters: { b: 2, a: 1, ignored: undefined } },
    });
    const b = computeRequestFingerprint({
      tool: 'query',
      namespace: 'blm-w01',
      scope: 'q1',
      args: { filters: { a: 1, b: 2 }, query: 'harbor freightway', limit: 20 },
    });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);

    // Different namespace or scope changes fingerprint
    const diffNs = computeRequestFingerprint({
      tool: 'query',
      namespace: 'blm-w02',
      scope: 'q1',
      args: { limit: 20, query: 'harbor freightway', filters: { a: 1, b: 2 } },
    });
    expect(diffNs).not.toBe(a);

    // Non-finite numbers and circular references fail closed
    expect(() => canonicalJson({ x: Number.NaN })).toThrow(VcrError);
    expect(() => canonicalJson({ x: Number.POSITIVE_INFINITY })).toThrow(VcrError);
    const circ: Record<string, unknown> = {};
    circ.self = circ;
    expect(() => canonicalJson(circ)).toThrow(VcrError);
  });

  test('records JSONL cassette with SHA-256 digest and replays verbatim responses and errors at $0 live calls', async () => {
    const dir = makeTmpDir();
    const cassettePath = join(dir, 'ablation.vcr.jsonl');
    let clock = 100;

    const recorder = new VcrRecorder({
      cassetteId: 'blm-m23-test',
      namespace: 'blm-w01',
      metadata: { arm: 'gbrain-f6' },
      filePath: cassettePath,
      nowIso: () => '2026-12-06T03:10:00.000Z',
      clockMs: () => {
        clock += 12.5;
        return clock;
      },
    });

    const r1 = await recorder.recordCall('query', { q: 'warehouse code', limit: 10 }, () => '{"results":[{"slug":"chat/s1"}]}');
    const r2 = await recorder.recordCall('get_page', { slug: 'chat/s1' }, () => 'Warehouse moved to K9.');
    // Repeated identical call records occurrence 1 cleanly
    const r3 = await recorder.recordCall('query', { limit: 10, q: 'warehouse code' }, () => '{"results":[{"slug":"chat/s1"},{"slug":"chat/s2"}]}');
    // Erroring tool call is captured verbatim and rethrown
    await expect(
      recorder.recordCall('get_page', { slug: 'chat/missing' }, () => {
        throw new Error('page not found: chat/missing');
      }),
    ).rejects.toThrow('page not found: chat/missing');

    expect(r1).toBe('{"results":[{"slug":"chat/s1"}]}');
    expect(r2).toBe('Warehouse moved to K9.');
    expect(r3).toBe('{"results":[{"slug":"chat/s1"},{"slug":"chat/s2"}]}');

    const cassette = recorder.finalize();
    expect(cassette.header.schema).toBe(VCR_CASSETTE_SCHEMA);
    expect(cassette.footer.entry_count).toBe(4);
    expect(cassette.footer.cassette_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(cassette.entries[2]!.occurrence).toBe(1);
    expect(cassette.entries[3]!.is_error).toBe(true);
    expect(cassette.entries[0]!.latency_ms).toBe(12.5);

    // Verify JSONL file on disk
    const verified = verifyVcrCassetteFile(cassettePath);
    expect(verified.ok).toBe(true);

    // Strict replay from disk (key-order permutation still matches exact fingerprint)
    const replayer = VcrReplayer.fromFile(cassettePath, { strict: true });
    expect(await replayer.call('get_page', { slug: 'chat/s1' })).toBe('Warehouse moved to K9.');
    expect(await replayer.call('query', { limit: 10, q: 'warehouse code' })).toBe('{"results":[{"slug":"chat/s1"}]}');
    expect(await replayer.call('query', { q: 'warehouse code', limit: 10 })).toBe('{"results":[{"slug":"chat/s1"},{"slug":"chat/s2"}]}');
    await expect(replayer.call('get_page', { slug: 'chat/missing' })).rejects.toThrow('page not found: chat/missing');

    const stats = replayer.stats();
    expect(stats.hits).toBe(4);
    expect(stats.misses).toBe(0);
    expect(stats.unrecorded_refusals).toBe(0);
    expect(stats.recorded_latency_ms_total).toBe(50);

    // Strict replay refuses a 3rd occurrence when only 2 were recorded
    await expect(replayer.call('query', { q: 'warehouse code', limit: 10 })).rejects.toThrow(/OCCURRENCE_EXHAUSTED|only 2 occurrence/i);
  });

  test('strict replay refuses unrecorded tool calls and request-hash mismatches without calling live fallback', async () => {
    const recorder = new VcrRecorder({
      cassetteId: 'strict-test',
      namespace: 'ns1',
      nowIso: () => '2026-12-06T03:10:00.000Z',
      clockMs: () => 0,
    });
    await recorder.recordCall('query', { q: 'alpha', limit: 5 }, () => 'resp-alpha');
    await recorder.recordCall('get_page', { slug: 'chat/s1' }, () => 'resp-s1');
    const cassette = recorder.finalize();

    let liveCalls = 0;
    const liveFallback = () => {
      liveCalls += 1;
      return 'LIVE-SHOULD-NEVER-RUN';
    };

    // 1. by-fingerprint strict mode refuses unrecorded tool and mutated args
    const byFp = VcrReplayer.fromCassette(cassette, { strict: true, fallbackCall: liveFallback });
    let err1: unknown;
    try {
      await byFp.call('unknown_tool', { q: 'alpha' });
    } catch (e) {
      err1 = e;
    }
    expect(err1).toBeInstanceOf(VcrError);
    expect((err1 as VcrError).code).toBe('UNRECORDED_TOOL_CALL');

    let err2: unknown;
    try {
      await byFp.call('query', { q: 'alpha', limit: 6 }); // mutated arg -> different request_sha256
    } catch (e) {
      err2 = e;
    }
    expect(err2).toBeInstanceOf(VcrError);
    expect((err2 as VcrError).code).toBe('UNRECORDED_TOOL_CALL');
    expect(liveCalls).toBe(0);

    // 2. strict-sequence mode detects request-hash mismatch on reordered or altered call
    const bySeq = VcrReplayer.fromCassette(cassette, {
      strict: true,
      matchOrder: 'strict-sequence',
      fallbackCall: liveFallback,
    });
    let seqErr: unknown;
    try {
      // seq 0 expects query(alpha, 5), not get_page(chat/s1)
      await bySeq.call('get_page', { slug: 'chat/s1' });
    } catch (e) {
      seqErr = e;
    }
    expect(seqErr).toBeInstanceOf(VcrError);
    expect((seqErr as VcrError).code).toBe('REQUEST_HASH_MISMATCH');
    expect(liveCalls).toBe(0);

    // 3. Explicit strict: false WITH fallbackCall allows fallback and records miss
    const nonStrict = VcrReplayer.fromCassette(cassette, { strict: false, fallbackCall: liveFallback });
    expect(await nonStrict.call('unrecorded', {})).toBe('LIVE-SHOULD-NEVER-RUN');
    expect(liveCalls).toBe(1);
    expect(nonStrict.stats().misses).toBe(1);
  });

  test('tamper detection catches modified responses, args, truncated footers, and bad digests', async () => {
    const dir = makeTmpDir();
    const path = join(dir, 'tamper.vcr.jsonl');
    const recorder = new VcrRecorder({
      cassetteId: 'tamper-test',
      filePath: path,
      nowIso: () => '2026-12-06T03:10:00.000Z',
      clockMs: () => 0,
    });
    await recorder.recordCall('query', { q: 'secret' }, () => 'original-response');
    recorder.finalize();

    const raw = readFileSync(path, 'utf8');
    const lines = raw.trimEnd().split('\n');

    // Tamper entry response text
    const badRespLines = [...lines];
    badRespLines[1] = badRespLines[1]!.replace('original-response', 'tampered-response');
    expect(() => parseAndVerifyVcrCassette(badRespLines.join('\n'))).toThrow(/ENTRY_HASH_MISMATCH|response_sha256 mismatch/);

    // Tamper entry args
    const badArgsLines = [...lines];
    badArgsLines[1] = badArgsLines[1]!.replace('"secret"', '"forged"');
    expect(() => parseAndVerifyVcrCassette(badArgsLines.join('\n'))).toThrow(/ENTRY_HASH_MISMATCH|request_sha256 mismatch/);

    // Truncated cassette missing footer
    expect(() => parseAndVerifyVcrCassette(lines.slice(0, 2).join('\n'))).toThrow(/record_type="footer"/);

    // Tampered footer cassette_sha256
    const badFooterLines = [...lines];
    const footer = JSON.parse(badFooterLines[2]!);
    footer.cassette_sha256 = '0'.repeat(64);
    badFooterLines[2] = JSON.stringify(footer);
    expect(() => parseAndVerifyVcrCassette(badFooterLines.join('\n'))).toThrow(/cassette_sha256 mismatch/);

    // Missing file on disk
    expect(() => loadVcrCassette(join(dir, 'does-not-exist.vcr.jsonl'))).toThrow(VcrError);
    const badPath = join(dir, 'corrupt.vcr.jsonl');
    writeFileSync(badPath, badFooterLines.join('\n') + '\n');
    const badCheck = verifyVcrCassetteFile(badPath);
    expect(badCheck.ok).toBe(false);
    if (!badCheck.ok) expect(badCheck.code).toBe('CASSETTE_DIGEST_MISMATCH');
  });

  test('wrapArm records and replays Cat 40 Arm calls with deterministic post-replay compaction transform', async () => {
    let liveArmCalls = 0;
    const liveArm: Arm = {
      name: 'gbrain-f6',
      systemHint: () => 'hint',
      tools: () => [{ name: 'query', description: 'search', input_schema: { type: 'object' } }],
      writeTools: () => [],
      call: async (_tool, args) => {
        liveArmCalls += 1;
        return JSON.stringify({ rows: ['row-1', 'row-2', 'row-3'], query: args.query });
      },
    };

    const recorder = new VcrRecorder({ cassetteId: 'arm-ablation', namespace: 'w1', nowIso: () => '2026-12-06T00:00:00.000Z', clockMs: () => 0 });
    const recArm = recorder.wrapArm(liveArm, { scope: () => 'q1' });
    const liveOut = await recArm.call('query', { query: 'alias chain' });
    expect(liveArmCalls).toBe(1);
    const cassette = recorder.finalize();
    expect(serializeVcrCassette(cassette)).toContain('alias chain');

    // Replay with packing/compaction transform at $0 live DB/tool calls
    const replayer = VcrReplayer.fromCassette(cassette, { strict: true });
    const compactedArm = replayer.wrapArm(liveArm, {
      scope: () => 'q1',
      transformResponse: (resp) => {
        const parsed = JSON.parse(resp) as { rows: string[]; query: string };
        return JSON.stringify({ rows: parsed.rows.slice(0, 1), query: parsed.query, compacted: true });
      },
    });
    const replayedOut = await compactedArm.call('query', { query: 'alias chain' });
    expect(liveArmCalls).toBe(1); // Live arm was NEVER invoked during replay!
    expect(liveOut).toContain('row-3');
    expect(JSON.parse(replayedOut)).toEqual({ rows: ['row-1'], query: 'alias chain', compacted: true });
  });

  test('handles concurrent calls in invocation order, refuses finalize while in flight, preserves HarnessError & immutability, and writes 0600 files', async () => {
    const dir = makeTmpDir();
    const cassettePath = join(dir, 'concurrent.vcr.jsonl');
    const recorder = new VcrRecorder({ cassetteId: 'conc-01', namespace: 'w1', nowIso: () => '2026-12-06T00:00:00.000Z', clockMs: () => 0 });

    // Two concurrent identical calls finishing out-of-order + one distinct call
    let releaseFirst!: () => void;
    const firstDone = new Promise<void>(r => { releaseFirst = r; });
    const p0 = recorder.recordCall('query', { q: 'dup' }, async () => { await firstDone; return 'first-invoked'; });
    const p1 = recorder.recordCall('query', { q: 'dup' }, async () => 'second-invoked');
    const p2 = recorder.recordCall('query', { q: 'harness-fail' }, async () => { throw new HarnessError('transient 503'); }).catch(e => e);

    // Finalize must refuse while calls are still in flight (RECORDER_IN_FLIGHT)
    expect(() => recorder.finalize(cassettePath)).toThrow(/in flight/i);
    releaseFirst();
    const [r0, r1, r2] = await Promise.all([p0, p1, p2]);
    expect(r0).toBe('first-invoked');
    expect(r1).toBe('second-invoked');
    expect(r2).toBeInstanceOf(HarnessError);

    // Finalize after in-flight drains succeeds with 0600 mode and valid strict-sequence ordering
    const cassette = recorder.finalize(cassettePath);
    expect(cassette.entries.map(e => [e.seq, e.occurrence])).toEqual([[0, 0], [1, 1], [2, 0]]);
    const mode = statSync(cassettePath).mode & 0o777;
    expect(mode).toBe(0o600);

    // Replay in strict-sequence verifies invocation order, immutability, and HarnessError rehydration
    const replayer = VcrReplayer.fromFile(cassettePath, { strict: true, matchOrder: 'strict-sequence' });
    const e0 = await replayer.replayEntry('query', { q: 'dup' });
    expect(e0.response).toBe('first-invoked');
    // Mutating returned entry must NOT corrupt cached verified entry on reset()
    if (e0.entry) e0.entry.response = 'CORRUPTED';
    expect(await replayer.call('query', { q: 'dup' })).toBe('second-invoked');
    await expect(replayer.call('query', { q: 'harness-fail' })).rejects.toBeInstanceOf(HarnessError);

    replayer.reset();
    expect(await replayer.call('query', { q: 'dup' })).toBe('first-invoked');

    // filterExcludingNamespaces physically removes excluded namespaces
    const filtered = replayer.filterExcludingNamespaces(new Set(['w1']));
    expect(filtered.cassette.entries).toHaveLength(0);
    await expect(filtered.call('query', { q: 'dup' })).rejects.toThrow(VcrError);
  });
});
