/**
 * Wave 1B (GST-5756): Independent second harness — Local Claude Code native
 * JSONL transcript + OTel log ingestor, run_key / event_id cross-observer
 * deduplication, and closed-window reconciliation against synthetic fixtures.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  importClaudeCodeUsage,
  reconcileClaudeCodeWindow,
  queryCacheHealth,
  queryRuns,
  querySessionDetail,
  querySummary,
} from '../src/core/usage-ledger/index.ts';
import { runCli } from './helpers/cli-spawn.ts';

const ROOT = mkdtempSync(join(tmpdir(), 'gbrain-usage-cc-'));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

function makeDir(name: string): string {
  const dir = join(ROOT, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe('Wave 1B local Claude Code ingestor & closed-window reconciliation', () => {
  test('collapses streaming duplicate chunks, dedupes JSONL + OTel overlap via run_key/event_id, and reconciles closed window to 0 drift', () => {
    const home = makeDir('cc-home');
    const projectsDir = makeDir('cc-projects/acme-example');
    const otelDir = makeDir('cc-otel');

    // Synthetic Claude Code JSONL transcript (100% generic synthetic fixture)
    // Includes streaming partial chunk + final chunk sharing message.id / requestId!
    const transcriptLines = [
      JSON.stringify({
        type: 'user',
        uuid: 'u-1',
        sessionId: 'cc-sess-100',
        timestamp: '2026-12-08T00:01:00.000Z',
        message: { role: 'user', content: 'Inspect acme-example module layout' },
      }),
      // Partial streaming chunk for req_01 (must NOT be double-counted with final chunk below!)
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-1-partial',
        sessionId: 'cc-sess-100',
        requestId: 'req-cc-001',
        timestamp: '2026-12-08T00:01:02.000Z',
        message: {
          id: 'msg-cc-001',
          role: 'assistant',
          model: 'claude-haiku-5-5',
          content: [{ type: 'text', text: 'Checking...' }],
          usage: {
            input_tokens: 25000,
            output_tokens: 500,
            cache_read_input_tokens: 80000,
            cache_creation_input_tokens: 0,
          },
        },
      }),
      // Final chunk for req-cc-001 (haiku-5-5 > 100k long prompt tier: $0.0265)
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-1-final',
        sessionId: 'cc-sess-100',
        requestId: 'req-cc-001',
        timestamp: '2026-12-08T00:01:05.000Z',
        message: {
          id: 'msg-cc-001',
          role: 'assistant',
          model: 'claude-haiku-5-5',
          content: [{ type: 'tool_use', id: 'tu-cc-1', name: 'Read', input: { path: 'src/app.ts' } }],
          usage: {
            input_tokens: 25000,
            output_tokens: 4000,
            cache_read_input_tokens: 80000,
            cache_creation_input_tokens: 0,
          },
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u-2',
        sessionId: 'cc-sess-100',
        timestamp: '2026-12-08T00:01:06.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-cc-1', is_error: false, content: 'ok' }],
        },
      }),
      // Second turn: opus-5-5 ($0.121)
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-2-final',
        sessionId: 'cc-sess-100',
        requestId: 'req-cc-002',
        timestamp: '2026-12-08T00:01:15.000Z',
        message: {
          id: 'msg-cc-002',
          role: 'assistant',
          model: 'claude-opus-5-5',
          content: [{ type: 'tool_use', id: 'tu-cc-2', name: 'Bash', input: { command: 'bun test' } }],
          usage: {
            input_tokens: 10000,
            output_tokens: 2000,
            cache_read_input_tokens: 80000,
            cache_creation_input_tokens: 5000,
          },
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u-3',
        sessionId: 'cc-sess-100',
        timestamp: '2026-12-08T00:01:17.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-cc-2', is_error: true, content: 'exit 1' }],
        },
      }),
    ];
    writeFileSync(join(projectsDir, 'cc-sess-100.jsonl'), `${transcriptLines.join('\n')}\n`, 'utf8');

    // Synthetic OTel log export containing:
    //  - OVERLAPPING req-cc-001 (must deduplicate cleanly!)
    //  - NEW req-cc-003 (sonnet-5-5: 12000 in, 3000 out -> $0.054)
    const otelPayload = {
      resourceLogs: [
        {
          scopeLogs: [
            {
              logRecords: [
                {
                  timeUnixNano: String(Date.parse('2026-12-08T00:01:05.000Z') * 1_000_000),
                  body: { stringValue: 'claude_code.api_request' },
                  attributes: [
                    { key: 'event.name', value: { stringValue: 'claude_code.api_request' } },
                    { key: 'session.id', value: { stringValue: 'cc-sess-100' } },
                    { key: 'request.id', value: { stringValue: 'req-cc-001' } },
                    { key: 'model', value: { stringValue: 'claude-haiku-5-5' } },
                    { key: 'input_tokens', value: { intValue: '25000' } },
                    { key: 'output_tokens', value: { intValue: '4000' } },
                    { key: 'cache_read_tokens', value: { intValue: '80000' } },
                    { key: 'cache_creation_tokens', value: { intValue: '0' } },
                  ],
                },
                {
                  timeUnixNano: String(Date.parse('2026-12-08T00:02:00.000Z') * 1_000_000),
                  body: { stringValue: 'claude_code.api_request' },
                  attributes: [
                    { key: 'event.name', value: { stringValue: 'claude_code.api_request' } },
                    { key: 'session.id', value: { stringValue: 'cc-sess-100' } },
                    { key: 'request.id', value: { stringValue: 'req-cc-003' } },
                    { key: 'model', value: { stringValue: 'claude-sonnet-5-5' } },
                    { key: 'input_tokens', value: { intValue: '12000' } },
                    { key: 'output_tokens', value: { intValue: '3000' } },
                    { key: 'cache_read_tokens', value: { intValue: '0' } },
                    { key: 'cache_creation_tokens', value: { intValue: '0' } },
                  ],
                },
                {
                  timeUnixNano: String(Date.parse('2026-12-08T00:02:01.000Z') * 1_000_000),
                  body: { stringValue: 'claude_code.tool_result' },
                  attributes: [
                    { key: 'event.name', value: { stringValue: 'claude_code.tool_result' } },
                    { key: 'session.id', value: { stringValue: 'cc-sess-100' } },
                    { key: 'tool_call_id', value: { stringValue: 'tu-cc-3' } },
                    { key: 'tool_name', value: { stringValue: 'Edit' } },
                    { key: 'success', value: { boolValue: true } },
                    { key: 'duration_ms', value: { intValue: '38' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    };
    const otelFile = join(otelDir, 'claude-code-otel.json');
    writeFileSync(otelFile, JSON.stringify(otelPayload, null, 2), 'utf8');

    // Step 1: Import JSONL transcript
    const impJsonl = importClaudeCodeUsage(projectsDir, { gbrainHome: home, format: 'jsonl' });
    expect(impJsonl.import.usage_events.inserted).toBe(2);
    expect(impJsonl.import.tool_events.inserted).toBe(2);
    expect(impJsonl.import.agent_runs.upserted).toBe(1);

    // Step 2: Re-import same JSONL transcript -> idempotent no-op
    const impJsonlAgain = importClaudeCodeUsage(projectsDir, { gbrainHome: home, format: 'jsonl' });
    expect(impJsonlAgain.import.usage_events.inserted).toBe(0);
    expect(impJsonlAgain.import.usage_events.deduplicated).toBe(2);

    // Step 3: Import overlapping OTel export -> req-cc-001 deduped, req-cc-003 inserted!
    const impOtel = importClaudeCodeUsage(otelFile, { gbrainHome: home, format: 'otel' });
    expect(impOtel.import.usage_events.inserted).toBe(1);
    expect(impOtel.import.usage_events.deduplicated).toBe(1);
    expect(impOtel.import.tool_events.inserted).toBe(1);

    // Step 4: Closed-window reconciliation against expected source-of-truth totals
    const fromMs = Date.parse('2026-12-08T00:00:00.000Z');
    const toMs = Date.parse('2026-12-08T00:05:00.000Z');
    const recon = reconcileClaudeCodeWindow({
      gbrainHome: home,
      fromMs,
      toMs,
      expected: {
        turn_count: 3,
        input_tokens: 25000 + 10000 + 12000,
        output_tokens: 4000 + 2000 + 3000,
        cache_read_tokens: 80000 + 80000 + 0,
        cache_write_tokens: 0 + 5000 + 0,
        total_tokens: 109000 + 97000 + 15000,
        known_cost_usd: 0.0265 + 0.121 + 0.054,
      },
    });
    expect(recon.reconciled).toBe(true);
    expect(recon.token_drift).toBe(0);
    expect(recon.turn_drift).toBe(0);
    expect(Math.abs(recon.cost_drift_usd)).toBeLessThan(1e-9);

    // Verify runs + session detail + zero prompt text stored
    const runs = queryRuns({ gbrainHome: home, harness: 'claude_code' });
    expect(runs.runs).toHaveLength(1);
    expect(runs.runs[0].run_key).toBe('claude_code:cc-sess-100');
    expect(JSON.stringify(runs)).not.toContain('Inspect acme-example module layout');

    const detail = querySessionDetail('claude_code:session:cc-sess-100', { gbrainHome: home, harness: 'claude_code' });
    expect(detail.session).not.toBeNull();
    expect(detail.session!.toolUsage).toHaveLength(3);
    const bashTool = detail.session!.toolUsage.find(t => t.toolName === 'Bash');
    expect(bashTool?.errorCount).toBe(1);

    const summary = querySummary({ gbrainHome: home, harness: 'claude_code', days: 30, timeZone: 'UTC', nowMs: toMs });
    expect(summary.summary.totals.turnCount).toBe(3);
    expect(Math.abs((summary.summary.totals.costUsd as number) - 0.2015)).toBeLessThan(1e-9);
  });

  test('CLI gbrain usage import-claude-code works end-to-end', async () => {
    const home = makeDir('cc-cli-home');
    const dir = makeDir('cc-cli-src');
    const ts = new Date().toISOString();
    writeFileSync(
      join(dir, 'sess-cli.jsonl'),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-cli-1',
        sessionId: 'sess-cli',
        requestId: 'req-cli-1',
        timestamp: ts,
        message: {
          id: 'msg-cli-1',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [],
          usage: { input_tokens: 10000, output_tokens: 2000, cache_read_input_tokens: 5000, cache_creation_input_tokens: 0 },
        },
      }) + '\n',
      'utf8',
    );

    const res = await runCli(['usage', 'import-claude-code', dir, '--json', '--contract', 'v1'], { home });
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.import.usage_events.inserted).toBe(1);
  });

  test('re-importing active transcript reconciles partial tokens/cost and defers pending tool calls until resolved', () => {
    const home = makeDir('cc-active-home');
    const dir = makeDir('cc-active-src');
    const transcriptFile = join(dir, 'sess-active.jsonl');

    const partialLines = [
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-part',
        sessionId: 'sess-active',
        requestId: 'req-active-1',
        timestamp: '2026-12-08T00:01:00.000Z',
        message: {
          id: 'msg-active-1',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'tool_use', id: 'tu-active-1', name: 'Bash', input: { command: 'test' } }],
          usage: { input_tokens: 10000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }),
    ];
    writeFileSync(transcriptFile, partialLines.join('\n') + '\n', 'utf8');

    const first = importClaudeCodeUsage(transcriptFile, { gbrainHome: home, format: 'jsonl' });
    expect(first.import.usage_events.inserted).toBe(1);
    expect(first.import.tool_events.inserted).toBe(0);

    const completedLines = [
      ...partialLines,
      JSON.stringify({
        type: 'assistant',
        uuid: 'a-final',
        sessionId: 'sess-active',
        requestId: 'req-active-1',
        timestamp: '2026-12-08T00:01:05.000Z',
        message: {
          id: 'msg-active-1',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'done' }],
          usage: { input_tokens: 10000, output_tokens: 3000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }),
      JSON.stringify({
        type: 'user',
        uuid: 'u-tool-res',
        sessionId: 'sess-active',
        timestamp: '2026-12-08T00:01:06.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-active-1', is_error: true, content: 'fail' }],
        },
      }),
    ];
    writeFileSync(transcriptFile, completedLines.join('\n') + '\n', 'utf8');

    const second = importClaudeCodeUsage(transcriptFile, { gbrainHome: home, format: 'jsonl' });
    expect(second.import.usage_events.inserted).toBe(0);
    expect(second.import.usage_events.deduplicated).toBe(1);
    expect(second.import.tool_events.inserted).toBe(1);

    const summary = querySummary({ gbrainHome: home, harness: 'claude_code', days: 30, timeZone: 'UTC', nowMs: Date.parse('2026-12-08T00:05:00.000Z') });
    expect(summary.summary.totals.outputTokens).toBe(3000);
    expect(Math.abs((summary.summary.totals.costUsd as number) - 0.05)).toBeLessThan(1e-9);

    const detail = querySessionDetail('claude_code:session:sess-active', { gbrainHome: home, harness: 'claude_code' });
    expect(detail.session?.toolUsage).toHaveLength(1);
    expect(detail.session?.toolUsage[0].errorCount).toBe(1);
  });

  test('parses multi-batch NDJSON OTLP resourceLogs, marks absent cache counters unavailable, and skips uncorrelated OTel overlap', () => {
    const home = makeDir('cc-otel-ndjson-home');
    const dir = makeDir('cc-otel-ndjson-src');

    const batch1 = {
      resourceLogs: [{
        scopeLogs: [{
          logRecords: [{
            timeUnixNano: String(Date.parse('2026-12-08T00:01:00.000Z') * 1_000_000),
            body: { stringValue: 'claude_code.api_request' },
            attributes: [
              { key: 'event.name', value: { stringValue: 'claude_code.api_request' } },
              { key: 'session.id', value: { stringValue: 'sess-ndjson' } },
              { key: 'request.id', value: { stringValue: 'req-nd-1' } },
              { key: 'model', value: { stringValue: 'claude-sonnet-5-5' } },
              { key: 'input_tokens', value: { intValue: '10000' } },
              { key: 'output_tokens', value: { intValue: '1000' } },
              { key: 'cache_read_tokens', value: { intValue: '10000' } },
              { key: 'cache_creation_tokens', value: { intValue: '0' } },
            ],
          }],
        }],
      }],
    };
    const batch2 = {
      resourceLogs: [{
        scopeLogs: [{
          logRecords: [{
            timeUnixNano: String(Date.parse('2026-12-08T00:02:00.000Z') * 1_000_000),
            body: { stringValue: 'claude_code.api_request' },
            attributes: [
              { key: 'event.name', value: { stringValue: 'claude_code.api_request' } },
              { key: 'session.id', value: { stringValue: 'sess-ndjson' } },
              { key: 'request.id', value: { stringValue: 'req-nd-2' } },
              { key: 'model', value: { stringValue: 'claude-sonnet-5-5' } },
              { key: 'input_tokens', value: { intValue: '5000' } },
              { key: 'output_tokens', value: { intValue: '500' } },
            ],
          }],
        }],
      }],
    };
    const ndjsonOtelPath = join(dir, 'batches.jsonl');
    writeFileSync(ndjsonOtelPath, [JSON.stringify(batch1), JSON.stringify(batch2)].join('\n') + '\n', 'utf8');

    const imp = importClaudeCodeUsage(ndjsonOtelPath, { gbrainHome: home, format: 'otel' });
    expect(imp.import.usage_events.inserted).toBe(2);

    const ch = queryCacheHealth({ gbrainHome: home, harness: 'claude_code', days: 30, timeZone: 'UTC', nowMs: Date.parse('2026-12-08T00:05:00.000Z') });
    expect(ch.cache_health.measured_events).toBe(1);
    expect(ch.cache_health.unavailable_events).toBe(1);
    expect(Math.abs((ch.cache_health.measured_cache_hit_rate as number) - 0.5)).toBeLessThan(1e-9);

    // Import a JSONL transcript for sess-ndjson so explicit transcript provenance is recorded
    const transcriptNdjsonPath = join(dir, 'sess-ndjson.jsonl');
    writeFileSync(
      transcriptNdjsonPath,
      JSON.stringify({
        type: 'assistant',
        uuid: 'nd-t-1',
        sessionId: 'sess-ndjson',
        requestId: 'req-nd-1',
        timestamp: '2026-12-08T00:01:00.000Z',
        message: { id: 'm-nd-1', role: 'assistant', model: 'claude-sonnet-5-5', content: [], usage: { input_tokens: 10000, output_tokens: 1000, cache_read_input_tokens: 10000, cache_creation_input_tokens: 0 } },
      }) + '\n',
      'utf8',
    );
    importClaudeCodeUsage(transcriptNdjsonPath, { gbrainHome: home, format: 'jsonl' });

    const idlessOtelPath = join(dir, 'idless.jsonl');
    writeFileSync(
      idlessOtelPath,
      JSON.stringify({
        event_name: 'claude_code.api_request',
        timestamp: '2026-12-08T00:01:00.000Z',
        session_id: 'sess-ndjson',
        model: 'claude-sonnet-5-5',
        input_tokens: 10000,
        output_tokens: 1000,
      }) + '\n',
      'utf8',
    );
    const idlessImp = importClaudeCodeUsage(idlessOtelPath, { gbrainHome: home, format: 'otel' });
    expect(idlessImp.import.usage_events.inserted).toBe(0);
    expect(idlessImp.import.uncorrelated_otel_skipped).toBe(1);
  });

  test('time-windowed and multi-fragment imports project agent_runs strictly from deduplicated destination events', () => {
    const home = makeDir('cc-window-home');
    const dir = makeDir('cc-window-src');

    const frag1 = join(dir, 'frag1.jsonl');
    writeFileSync(
      frag1,
      [
        JSON.stringify({
          type: 'assistant',
          uuid: 'w-1',
          sessionId: 'sess-win',
          requestId: 'req-w-1',
          timestamp: '2026-12-08T00:00:30.000Z',
          message: { id: 'm-1', role: 'assistant', model: 'claude-sonnet-5-5', content: [], usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'w-2',
          sessionId: 'sess-win',
          requestId: 'req-w-2',
          timestamp: '2026-12-08T00:02:00.000Z',
          message: { id: 'm-2', role: 'assistant', model: 'claude-sonnet-5-5', content: [], usage: { input_tokens: 2000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const imp1 = importClaudeCodeUsage(frag1, {
      gbrainHome: home,
      format: 'jsonl',
      sinceMs: Date.parse('2026-12-08T00:01:00.000Z'),
      untilMs: Date.parse('2026-12-08T00:03:00.000Z'),
    });
    expect(imp1.import.usage_events.inserted).toBe(1);
    expect(imp1.import.agent_runs.upserted).toBe(1);
    const runs1 = queryRuns({ gbrainHome: home, harness: 'claude_code' });
    expect(runs1.runs).toHaveLength(1);
    expect(runs1.runs[0].input_tokens).toBe(2000);
    expect(runs1.runs[0].output_tokens).toBe(200);

    const frag2 = join(dir, 'frag2.jsonl');
    writeFileSync(
      frag2,
      JSON.stringify({
        type: 'assistant',
        uuid: 'w-3',
        sessionId: 'sess-win',
        requestId: 'req-w-3',
        timestamp: '2026-12-08T00:02:30.000Z',
        message: { id: 'm-3', role: 'assistant', model: 'claude-sonnet-5-5', content: [], usage: { input_tokens: 3000, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
      }) + '\n',
      'utf8',
    );
    const imp2 = importClaudeCodeUsage(frag2, { gbrainHome: home, format: 'jsonl' });
    expect(imp2.import.usage_events.inserted).toBe(1);
    const runs2 = queryRuns({ gbrainHome: home, harness: 'claude_code' });
    expect(runs2.runs[0].input_tokens).toBe(5000);
    expect(runs2.runs[0].output_tokens).toBe(500);
  });

  test('Pass 2 invariants: OTel-only cc:req does not drop ID-less OTel, OTel-first-then-JSONL supersedes cc:otel, split-file tools join, duration preserved, and bucket drift fails reconciliation', () => {
    const home = makeDir('cc-p2-invariants');
    const dir = makeDir('cc-p2-src');

    // 1. OTel-only session: request-ID-bearing event + two same-ms ID-less events -> ALL 3 imported (none skipped or collapsed!)
    const otelOnly = join(dir, 'otel-only.jsonl');
    writeFileSync(
      otelOnly,
      [
        JSON.stringify({ event_name: 'claude_code.api_request', timestamp: '2026-12-08T00:01:00.000Z', session_id: 'sess-otel-only', request_id: 'req-otel-1', model: 'claude-sonnet-5-5', input_tokens: 1000, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 0 }),
        JSON.stringify({ event_name: 'claude_code.api_request', timestamp: '2026-12-08T00:01:05.000Z', session_id: 'sess-otel-only', model: 'claude-sonnet-5-5', input_tokens: 1000, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 0 }),
        JSON.stringify({ event_name: 'claude_code.api_request', timestamp: '2026-12-08T00:01:05.000Z', session_id: 'sess-otel-only', model: 'claude-sonnet-5-5', input_tokens: 1000, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 0 }),
      ].join('\n') + '\n',
      'utf8',
    );
    const r1 = importClaudeCodeUsage(otelOnly, { gbrainHome: home, format: 'otel' });
    expect(r1.import.usage_events.inserted).toBe(3);
    expect(r1.import.uncorrelated_otel_skipped).toBe(0);

    // Re-importing the exact same OTel file is 100% idempotent
    const r1Again = importClaudeCodeUsage(otelOnly, { gbrainHome: home, format: 'otel' });
    expect(r1Again.import.usage_events.inserted).toBe(0);
    expect(r1Again.import.usage_events.deduplicated).toBe(3);

    // 2. OTel-first then JSONL supersedes cc:otel:% rows and preserves user->tool_result duration + cross-file split tools!
    const otelFirstFile = join(dir, 'otel-first.jsonl');
    writeFileSync(
      otelFirstFile,
      JSON.stringify({ event_name: 'claude_code.api_request', timestamp: '2026-12-08T00:02:02.000Z', session_id: 'sess-order', model: 'claude-sonnet-5-5', input_tokens: 5000, output_tokens: 500 }) + '\n',
      'utf8',
    );
    expect(importClaudeCodeUsage(otelFirstFile, { gbrainHome: home, format: 'otel' }).import.usage_events.inserted).toBe(1);

    const splitDir = makeDir('cc-p2-split');
    writeFileSync(
      join(splitDir, 'part-a.jsonl'),
      [
        JSON.stringify({ type: 'user', uuid: 'su-1', sessionId: 'sess-order', timestamp: '2026-12-08T00:02:00.000Z', message: { role: 'user', content: 'hi' } }),
        JSON.stringify({
          type: 'assistant', uuid: 'sa-1', sessionId: 'sess-order', requestId: 'req-order-1', timestamp: '2026-12-08T00:02:02.000Z',
          message: { id: 'm-ord-1', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', id: 'tu-split-1', name: 'Read', input: {} }], usage: { input_tokens: 5000, output_tokens: 500, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 } },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    writeFileSync(
      join(splitDir, 'part-b.jsonl'),
      JSON.stringify({
        type: 'user', uuid: 'su-2', sessionId: 'sess-order', timestamp: '2026-12-08T00:02:08.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-split-1', is_error: false, content: 'ok' }] },
      }) + '\n',
      'utf8',
    );
    const impSplit = importClaudeCodeUsage(splitDir, { gbrainHome: home, format: 'jsonl' });
    expect(impSplit.import.usage_events.inserted).toBe(1);
    expect(impSplit.import.tool_events.inserted).toBe(1);

    // OTel row was superseded -> sess-order has exactly 1 turn (5000 in, 500 out, 1000 cache_read) and 8000ms run duration!
    const runs = queryRuns({ gbrainHome: home, harness: 'claude_code' });
    const orderRun = runs.runs.find(r => r.run_key === 'claude_code:sess-order');
    expect(orderRun).toBeDefined();
    expect(orderRun!.input_tokens).toBe(5000);
    expect(orderRun!.output_tokens).toBe(500);
    expect(orderRun!.duration_ms).toBe(8000);

    // 3. Reconciling an OTel event with missing cache attrs + higher output must NEVER wipe measured cache counters
    const otelNoCache = join(dir, 'otel-nocache-upgrade.jsonl');
    writeFileSync(
      otelNoCache,
      JSON.stringify({ event_name: 'claude_code.api_request', timestamp: '2026-12-08T00:02:03.000Z', session_id: 'sess-order', request_id: 'req-order-1', model: 'claude-sonnet-5-5', input_tokens: 5000, output_tokens: 700 }) + '\n',
      'utf8',
    );
    importClaudeCodeUsage(otelNoCache, { gbrainHome: home, format: 'otel' });
    const reconGood = reconcileClaudeCodeWindow({
      gbrainHome: home,
      fromMs: Date.parse('2026-12-08T00:02:00.000Z'),
      toMs: Date.parse('2026-12-08T00:03:00.000Z'),
      expected: { turn_count: 1, input_tokens: 5000, output_tokens: 700, cache_read_tokens: 1000, cache_write_tokens: 0, total_tokens: 6700, known_cost_usd: 0.0171 },
    });
    expect(reconGood.reconciled).toBe(true);

    // 4. Offsetting component bucket error (same total_tokens) must fail reconciliation!
    const reconBadBuckets = reconcileClaudeCodeWindow({
      gbrainHome: home,
      fromMs: Date.parse('2026-12-08T00:02:00.000Z'),
      toMs: Date.parse('2026-12-08T00:03:00.000Z'),
      expected: { turn_count: 1, input_tokens: 4900, output_tokens: 800, cache_read_tokens: 1000, cache_write_tokens: 0, total_tokens: 6700, known_cost_usd: 0.0171 },
    });
    expect(reconBadBuckets.reconciled).toBe(false);
  });

  test('R51 waiver fixes: windowed JSONL keeps out-of-window OTel rows, spanId/run.id never collapse turns, structural format sniff ignores prompt text, and CLAUDE_CONFIG_DIR is honored', async () => {
    const home = makeDir('cc-waiver-home');
    const dir = makeDir('cc-waiver-src');

    // Bug #2: Windowed JSONL import must NOT delete out-of-window OTel rows or block out-of-window replay
    const otelWindowFile = join(dir, 'otel-win.jsonl');
    writeFileSync(
      otelWindowFile,
      [
        JSON.stringify({ event_name: 'claude_code.api_request', timestamp: '2026-12-07T00:00:00.000Z', session_id: 'sess-win-otel', model: 'claude-sonnet-5-5', input_tokens: 50000, output_tokens: 5000 }),
        JSON.stringify({ event_name: 'claude_code.api_request', timestamp: '2026-12-08T00:02:00.000Z', session_id: 'sess-win-otel', model: 'claude-sonnet-5-5', input_tokens: 2000, output_tokens: 200 }),
      ].join('\n') + '\n',
      'utf8',
    );
    expect(importClaudeCodeUsage(otelWindowFile, { gbrainHome: home, format: 'otel' }).import.usage_events.inserted).toBe(2);

    const jsonlWinFile = join(dir, 'sess-win-otel.jsonl');
    writeFileSync(
      jsonlWinFile,
      [
        // Bug #4d: prompt text mentions "timeUnixNano" — structural auto-detect must STILL treat this as JSONL!
        JSON.stringify({ type: 'user', uuid: 'u-sniff', sessionId: 'sess-win-otel', timestamp: '2026-12-08T00:01:55.000Z', message: { role: 'user', content: 'why is timeUnixNano missing from logs?' } }),
        // Bug #4c: partial chunk has measured cache, final chunk omits cache — field-wise merge must preserve measured cache!
        JSON.stringify({ type: 'assistant', uuid: 'a-m1', sessionId: 'sess-win-otel', requestId: 'req-wo-1', timestamp: '2026-12-08T00:02:00.000Z', message: { id: 'm-wo-1', role: 'assistant', model: 'claude-sonnet-5-5', content: [], usage: { input_tokens: 2000, output_tokens: 100, cache_read_input_tokens: 8000, cache_creation_input_tokens: 0 } } }),
        JSON.stringify({ type: 'assistant', uuid: 'a-m2', sessionId: 'sess-win-otel', requestId: 'req-wo-1', timestamp: '2026-12-08T00:02:02.000Z', message: { id: 'm-wo-1', role: 'assistant', model: 'claude-sonnet-5-5', content: [], usage: { input_tokens: 2000, output_tokens: 200 } } }),
        // Bug #4b: timestamp-less metadata entry must NOT inflate run duration to nowMs!
        JSON.stringify({ type: 'last-prompt', sessionId: 'sess-win-otel', lastPrompt: 'done' }),
      ].join('\n') + '\n',
      'utf8',
    );

    const impWin = importClaudeCodeUsage(jsonlWinFile, {
      gbrainHome: home,
      format: 'auto',
      sinceMs: Date.parse('2026-12-08T00:01:00.000Z'),
      untilMs: Date.parse('2026-12-08T00:03:00.000Z'),
      nowMs: Date.parse('2026-12-10T00:00:00.000Z'),
    });
    expect(impWin.import.usage_events.inserted).toBe(1);

    // Out-of-window Dec 7 OTel row (50k in, 5k out) MUST still be present alongside Dec 8 JSONL row (2k in, 200 out, 8k cache_read)!
    const summary = querySummary({ gbrainHome: home, harness: 'claude_code', days: 30, timeZone: 'UTC', nowMs: Date.parse('2026-12-08T00:05:00.000Z') });
    expect(summary.summary.totals.turnCount).toBe(2);
    expect(summary.summary.totals.inputTokens).toBe(52000);
    expect(summary.summary.totals.outputTokens).toBe(5200);
    expect(summary.summary.totals.cacheReadTokens).toBe(8000);

    // Run end time must NOT be inflated to Dec 10 by timestamp-less last-prompt metadata!
    const runs = queryRuns({ gbrainHome: home, harness: 'claude_code' });
    const winRun = runs.runs.find((r) => r.run_key === 'claude_code:sess-win-otel');
    expect(winRun?.ended_at_ms).toBe(Date.parse('2026-12-08T00:02:02.000Z'));

    // Bug #4a: Two OTel requests sharing run.id / spanId without request.id must NOT collapse into 1 turn
    const sharedSpanOtel = join(dir, 'shared-span.json');
    writeFileSync(
      sharedSpanOtel,
      JSON.stringify({
        resourceLogs: [{
          scopeLogs: [{
            logRecords: [
              { traceId: 'tr-1', spanId: 'sp-1', timeUnixNano: String(Date.parse('2026-12-08T00:03:00.000Z') * 1_000_000), body: { stringValue: 'claude_code.api_request' }, attributes: [{ key: 'event.name', value: { stringValue: 'claude_code.api_request' } }, { key: 'session.id', value: { stringValue: 'sess-span' } }, { key: 'run.id', value: { stringValue: 'run-shared' } }, { key: 'model', value: { stringValue: 'claude-sonnet-5-5' } }, { key: 'input_tokens', value: { intValue: '1000' } }, { key: 'output_tokens', value: { intValue: '100' } }] },
              { traceId: 'tr-1', spanId: 'sp-1', timeUnixNano: String(Date.parse('2026-12-08T00:03:05.000Z') * 1_000_000), body: { stringValue: 'claude_code.api_request' }, attributes: [{ key: 'event.name', value: { stringValue: 'claude_code.api_request' } }, { key: 'session.id', value: { stringValue: 'sess-span' } }, { key: 'run.id', value: { stringValue: 'run-shared' } }, { key: 'model', value: { stringValue: 'claude-sonnet-5-5' } }, { key: 'input_tokens', value: { intValue: '1000' } }, { key: 'output_tokens', value: { intValue: '100' } }] },
            ],
          }],
        }],
      }),
      'utf8',
    );
    expect(importClaudeCodeUsage(sharedSpanOtel, { gbrainHome: home, format: 'auto' }).import.usage_events.inserted).toBe(2);

    // Bug #4d: Tool-result-only AND dotted "event.name" flat OTel NDJSON auto-detect as otel
    const toolOnlyOtel = join(dir, 'tool-only.jsonl');
    writeFileSync(
      toolOnlyOtel,
      JSON.stringify({ event_name: 'claude_code.tool_result', timestamp_ms: Date.parse('2026-12-08T00:03:10.000Z'), session_id: 'sess-span', tool_call_id: 'tc-flat-1', tool_name: 'Read', success: true, duration_ms: 12 }) + '\n',
      'utf8',
    );
    expect(importClaudeCodeUsage(toolOnlyOtel, { gbrainHome: home, format: 'auto' }).import.tool_events.inserted).toBe(1);

    const dottedEventOtel = join(dir, 'dotted-event-name.jsonl');
    writeFileSync(
      dottedEventOtel,
      JSON.stringify({ 'event.name': 'claude_code.api_request', timestamp_ms: Date.parse('2026-12-08T00:03:12.000Z'), session_id: 'sess-dotted', model: 'claude-sonnet-5-5', input_tokens: 400, output_tokens: 40 }) + '\n',
      'utf8',
    );
    expect(importClaudeCodeUsage(dottedEventOtel, { gbrainHome: home, format: 'auto' }).import.usage_events.inserted).toBe(1);

    // Distinct spanIds across separate single-record exports at the same millisecond must NOT collapse
    const spanFile1 = join(dir, 'distinct-span-1.json');
    const spanFile2 = join(dir, 'distinct-span-2.json');
    const sameTsNano = String(Date.parse('2026-12-08T00:03:20.000Z') * 1_000_000);
    const makeSpanPayload = (spanId: string) => JSON.stringify({
      resourceLogs: [{
        scopeLogs: [{
          logRecords: [{
            spanId,
            timeUnixNano: sameTsNano,
            body: { stringValue: 'claude_code.api_request' },
            attributes: [
              { key: 'event.name', value: { stringValue: 'claude_code.api_request' } },
              { key: 'session.id', value: { stringValue: 'sess-distinct-span' } },
              { key: 'model', value: { stringValue: 'claude-sonnet-5-5' } },
              { key: 'input_tokens', value: { intValue: '10' } },
              { key: 'output_tokens', value: { intValue: '5' } },
            ],
          }],
        }],
      }],
    });
    writeFileSync(spanFile1, makeSpanPayload('span-alpha'), 'utf8');
    writeFileSync(spanFile2, makeSpanPayload('span-beta'), 'utf8');
    const spanHome = makeDir('cc-distinct-span-home');
    expect(importClaudeCodeUsage(spanFile1, { gbrainHome: spanHome, format: 'auto' }).import.usage_events.inserted).toBe(1);
    expect(importClaudeCodeUsage(spanFile2, { gbrainHome: spanHome, format: 'auto' }).import.usage_events.inserted).toBe(1);
    expect(importClaudeCodeUsage(spanFile2, { gbrainHome: spanHome, format: 'auto' }).import.usage_events.inserted).toBe(0);
    const spanSummary = querySummary({ gbrainHome: spanHome, harness: 'claude_code', days: 30, timeZone: 'UTC', nowMs: Date.parse('2026-12-08T00:05:00.000Z') });
    expect(spanSummary.summary.totals.turnCount).toBe(2);
    expect(spanSummary.summary.totals.inputTokens).toBe(20);

    // Bug #5: Default import-claude-code honors CLAUDE_CONFIG_DIR
    const customConfig = makeDir('custom-claude-cfg');
    const customProjects = join(customConfig, 'projects');
    mkdirSync(customProjects, { recursive: true });
    writeFileSync(
      join(customProjects, 'sess-cfg.jsonl'),
      JSON.stringify({ type: 'assistant', uuid: 'cfg-1', sessionId: 'sess-cfg', requestId: 'req-cfg-1', timestamp: '2026-12-08T00:04:00.000Z', message: { id: 'm-cfg-1', role: 'assistant', model: 'claude-sonnet-5-5', content: [], usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }) + '\n',
      'utf8',
    );
    const cliCfg = await runCli(['usage', 'import-claude-code', '--json', '--contract', 'v1'], {
      home: makeDir('cc-cfg-gbrain-home'),
      env: { CLAUDE_CONFIG_DIR: customConfig },
    });
    expect(cliCfg.exitCode).toBe(0);
    expect(JSON.parse(cliCfg.stdout).import.usage_events.inserted).toBe(1);

    // Result-first separate fragment import reconciles symmetrically when tool_use arrives later
    const rfHome = makeDir('cc-result-first-home');
    const rfDir = makeDir('cc-result-first-src');
    const resultFrag = join(rfDir, 'frag-result.jsonl');
    const useFrag = join(rfDir, 'frag-use.jsonl');
    writeFileSync(
      resultFrag,
      JSON.stringify({
        type: 'user',
        uuid: 'rf-u1',
        sessionId: 'sess-rf',
        timestamp: '2026-12-08T00:05:10.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-rf-1', is_error: true, content: 'failed' }] },
      }) + '\n',
      'utf8',
    );
    writeFileSync(
      useFrag,
      JSON.stringify({
        type: 'assistant',
        uuid: 'rf-a1',
        sessionId: 'sess-rf',
        requestId: 'req-rf-1',
        timestamp: '2026-12-08T00:05:06.000Z',
        message: {
          id: 'm-rf-1',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'tool_use', id: 'tu-rf-1', name: 'Bash', input: {} }],
          usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }) + '\n',
      'utf8',
    );
    const rf1 = importClaudeCodeUsage(resultFrag, { gbrainHome: rfHome, format: 'jsonl' });
    expect(rf1.import.tool_events.inserted).toBe(0);
    const rf2 = importClaudeCodeUsage(useFrag, { gbrainHome: rfHome, format: 'jsonl' });
    expect(rf2.import.tool_events.inserted).toBe(1);
    const rfDetail = querySessionDetail('claude_code:session:sess-rf', { gbrainHome: rfHome, harness: 'claude_code' });
    expect(rfDetail.session?.toolUsage).toHaveLength(1);
    expect(rfDetail.session?.toolUsage[0]).toMatchObject({
      toolName: 'Bash',
      callCount: 1,
      errorCount: 1,
      avgDurationMs: 4000,
    });
    // Re-importing the use fragment stays idempotent
    expect(importClaudeCodeUsage(useFrag, { gbrainHome: rfHome, format: 'jsonl' }).import.tool_events.inserted).toBe(0);
  });
});
