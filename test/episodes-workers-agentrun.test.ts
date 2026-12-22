import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { opaqueId } from '../src/core/episodes/identity.ts';
import type { EpisodeRead, EpisodeScope } from '../src/core/episodes/types.ts';
import { readWorker } from '../src/core/episodes/workers.ts';

const dirs: string[] = [];
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-ep-agentrun-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const SCOPE: EpisodeScope = {
  source_id: 'src-agentrun',
  tenant: 'acme-example',
  project: 'demo-project',
  room: 'room-eng',
};

const DICT = [
  'bash',
  'read_file',
  'google/gemini-4-neon',
  'anthropic/claude-opus-5-5',
  'approval',
  'human_input',
  'timeout',
];

function makeReq(path: string, overrides: Partial<EpisodeRead> = {}): EpisodeRead {
  return {
    scope: SCOPE,
    input: {
      id: 'in-ar-1',
      origin: 'agentrun',
      producer: 'agentrun-prod',
      principal: 'operator-a',
      path,
      ...(overrides.input ?? {}),
    },
    cursor: overrides.cursor ?? {},
    dictionary: overrides.dictionary ?? DICT,
    maxBytes: overrides.maxBytes ?? 1024 * 1024,
    maxEvents: overrides.maxEvents ?? 100,
    deadline: overrides.deadline ?? Date.now() + 30_000,
    since: overrides.since ?? '',
    until: overrides.until ?? '',
    live: overrides.live ?? false,
  };
}

describe('AgentRun native worker export adapter', () => {
  test('maps GET /v2/runs/{id} snapshots (run_id, status, pending.kind only), tracks updates across files, and leaks zero extra fields', async () => {
    const dir = makeDir();
    writeFileSync(
      join(dir, '001-snap-running.json'),
      JSON.stringify({
        run_id: 'ar_run_01',
        status: 'running',
        pending: null,
        prompt: 'CANARY_PROMPT_SECRET',
        output: 'CANARY_OUTPUT_SECRET',
        error: 'CANARY_ERROR_TEXT',
      }),
    );
    writeFileSync(
      join(dir, '002-snap-pending.json'),
      JSON.stringify({
        run_id: 'ar_run_01',
        status: 'waiting',
        pending: { kind: 'approval', detail: 'CANARY_PENDING_DETAIL' },
      }),
    );
    writeFileSync(
      join(dir, '003-snap-unmapped-pending.json'),
      JSON.stringify({
        run_id: 'ar_run_01',
        status: 'running',
        pending: { kind: 'CANARY_UNKNOWN_PENDING_KIND' },
      }),
    );
    writeFileSync(
      join(dir, '004-snap-completed.json'),
      JSON.stringify({
        run_id: 'ar_run_01',
        status: 'completed',
      }),
    );

    const slice = await readWorker(
      makeReq(dir, {
        since: '2026-12-01T00:00:00.000Z',
        until: '2026-12-02T00:00:00.000Z',
        input: {
          id: 'in-ar-snap',
          origin: 'agentrun',
          producer: 'agentrun-prod',
          principal: 'operator-a',
          path: dir,
          session_key: 'ar_run_01',
        },
      }),
    );

    expect(JSON.stringify(slice)).not.toContain('CANARY_');
    expect(slice.more).toBe(false);
    expect(slice.events).toHaveLength(4);
    expect(slice.gaps.unmapped_pending_kind).toBe(1);

    const expectedRunId = opaqueId('run', 'agentrun-prod', 'ar_run_01');
    const [e1, e2, e3, e4] = slice.events;
    expect(e1!.run_id).toBe(expectedRunId);
    expect(e1!.status).toBe('running');
    expect(e1!.occurred_at).toBeNull();
    expect(e1!.unknown_fields).toEqual(expect.arrayContaining(['occurred_at', 'task_verified_ok']));

    expect(e2!.status).toBe('waiting');
    expect(e2!.reason).toBe('approval');
    expect(e2!.result).toEqual({ has_pending: true });
    expect(e2!.event_id).not.toBe(e1!.event_id);

    expect(e3!.status).toBe('waiting');
    expect(e3!.reason).toBeUndefined();
    expect(e3!.result).toEqual({ has_pending: true });
    expect(e3!.unknown_fields).toContain('reason');

    expect(e4!.status).toBe('completed');
    expect(e4!.task_verified_ok).toBeUndefined();
  });

  test('maps exported OTLP JSON AgentRun traces: invoke_agent claim != completed, chat tokens/model, execute_tool status/errors, parent-child span links, and zero canary leakage', async () => {
    const dir = makeDir();
    const otlpFile = join(dir, 'trace-001.json');

    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
    const invokeSpanId = '00f067aa0ba902b7';
    const chatSpanId = '11f067aa0ba902b8';
    const toolOkSpanId = '22f067aa0ba902b9';
    const toolErrSpanId = '33f067aa0ba902ba';
    const unknownOpSpanId = '44f067aa0ba902bb';

    const baseMs = Date.parse('2026-12-07T10:00:00.000Z');
    const ns = (offsetMs: number) => String(BigInt(baseMs + offsetMs) * 1_000_000n);

    writeFileSync(
      otlpFile,
      JSON.stringify({
        resourceSpans: [
          {
            resource: {
              attributes: [{ key: 'service.name', value: { stringValue: 'CANARY_SERVICE_NAME' } }],
            },
            scopeSpans: [
              {
                scope: { name: 'agentrun-tracer' },
                spans: [
                  {
                    traceId,
                    spanId: invokeSpanId,
                    parentSpanId: '',
                    name: 'invoke_agent CANARY_AGENT_NAME',
                    startTimeUnixNano: ns(0),
                    endTimeUnixNano: ns(5000),
                    status: { code: 1 },
                    attributes: [
                      { key: 'gen_ai.operation.name', value: { stringValue: 'invoke_agent' } },
                      { key: 'gen_ai.agent.name', value: { stringValue: 'CANARY_AGENT_NAME' } },
                      { key: 'gen_ai.agent.id', value: { stringValue: 'agt_01ALPHA' } },
                      { key: 'agentrun.harness', value: { stringValue: 'claude-agent-sdk' } },
                      { key: 'agentrun.run.id', value: { stringValue: 'ar_run_OTLP_1' } },
                      { key: 'gen_ai.conversation.id', value: { stringValue: 'ar_run_OTLP_1' } },
                      { key: 'session.id', value: { stringValue: 'ar_run_OTLP_1' } },
                    ],
                  },
                  {
                    traceId,
                    spanId: chatSpanId,
                    parentSpanId: invokeSpanId,
                    name: 'chat google/gemini-4-neon',
                    startTimeUnixNano: ns(100),
                    endTimeUnixNano: ns(1600),
                    status: { code: 'STATUS_CODE_OK' },
                    attributes: [
                      { key: 'gen_ai.operation.name', value: { stringValue: 'chat' } },
                      { key: 'gen_ai.agent.id', value: { stringValue: 'agt_01ALPHA' } },
                      { key: 'agentrun.harness', value: { stringValue: 'claude-agent-sdk' } },
                      { key: 'agentrun.run.id', value: { stringValue: 'ar_run_OTLP_1' } },
                      { key: 'gen_ai.request.model', value: { stringValue: 'google/gemini-4-neon' } },
                      { key: 'server.address', value: { stringValue: 'CANARY_OPENROUTER_HOST' } },
                      { key: 'gen_ai.usage.input_tokens', value: { intValue: '1200' } },
                      { key: 'gen_ai.usage.output_tokens', value: { intValue: 350 } },
                      { key: 'gen_ai.usage.cache_read.input_tokens', value: { intValue: '800' } },
                      { key: 'gen_ai.usage.cache_creation.input_tokens', value: { intValue: '100' } },
                    ],
                  },
                  {
                    traceId,
                    spanId: toolOkSpanId,
                    parentSpanId: invokeSpanId,
                    name: 'execute_tool bash',
                    startTimeUnixNano: ns(1700),
                    endTimeUnixNano: ns(2200),
                    status: { code: 1 },
                    attributes: [
                      { key: 'gen_ai.operation.name', value: { stringValue: 'execute_tool' } },
                      { key: 'gen_ai.tool.name', value: { stringValue: 'bash' } },
                      { key: 'gen_ai.tool.call.id', value: { stringValue: 'call_otlp_01' } },
                      { key: 'agentrun.harness', value: { stringValue: 'claude-agent-sdk' } },
                      { key: 'agentrun.run.id', value: { stringValue: 'ar_run_OTLP_1' } },
                      { key: 'gen_ai.tool.arguments', value: { stringValue: 'CANARY_TOOL_ARGS' } },
                    ],
                  },
                  {
                    traceId,
                    spanId: toolErrSpanId,
                    parentSpanId: invokeSpanId,
                    name: 'execute_tool CANARY_SECRET_TOOL',
                    startTimeUnixNano: ns(2300),
                    endTimeUnixNano: ns(4300),
                    status: { code: 2, message: 'CANARY_ERROR_MSG' },
                    attributes: [
                      { key: 'gen_ai.operation.name', value: { stringValue: 'execute_tool' } },
                      { key: 'gen_ai.tool.name', value: { stringValue: 'CANARY_SECRET_TOOL' } },
                      { key: 'agentrun.harness', value: { stringValue: 'CANARY_BAD_HARNESS' } },
                      { key: 'agentrun.run.id', value: { stringValue: 'ar_run_OTLP_1' } },
                      { key: 'error.type', value: { stringValue: 'timeout' } },
                    ],
                    events: [
                      {
                        timeUnixNano: ns(4299),
                        name: 'exception',
                        attributes: [
                          { key: 'exception.message', value: { stringValue: 'CANARY_EXCEPTION_STACK' } },
                        ],
                      },
                    ],
                  },
                  {
                    traceId,
                    spanId: unknownOpSpanId,
                    parentSpanId: invokeSpanId,
                    name: 'CANARY_UNKNOWN_OP',
                    startTimeUnixNano: ns(4400),
                    endTimeUnixNano: ns(4500),
                    attributes: [
                      { key: 'gen_ai.operation.name', value: { stringValue: 'custom_internal_op' } },
                      { key: 'agentrun.run.id', value: { stringValue: 'ar_run_OTLP_1' } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );

    const slice = await readWorker(makeReq(otlpFile));
    expect(JSON.stringify(slice)).not.toContain('CANARY_');
    expect(slice.events).toHaveLength(4);
    expect(slice.gaps.unsupported_span_operation).toBe(1);
    expect(slice.gaps.unmapped_tool).toBe(1);
    expect(slice.gaps.unmapped_runtime).toBe(1);

    const expectedRun = opaqueId('run', 'agentrun-prod', 'ar_run_OTLP_1');
    const expectedWorker = opaqueId('worker', 'agentrun-prod', 'agt_01ALPHA');

    const [invokeEv, chatEv, toolOkEv, toolErrEv] = slice.events;

    expect(invokeEv!.kind).toBe('run');
    expect(invokeEv!.status).toBe('unknown');
    expect(invokeEv!.run_id).toBe(expectedRun);
    expect(invokeEv!.worker_id).toBe(expectedWorker);
    expect(invokeEv!.runtime).toBe('claude-agent-sdk');
    expect(invokeEv!.duration_ms).toBe(5000);
    expect(invokeEv!.occurred_at).toBe('2026-12-07T10:00:00.000Z');
    expect(invokeEv!.task_verified_ok).toBeUndefined();
    expect(invokeEv!.unknown_fields).toContain('task_verified_ok');

    expect(chatEv!.kind).toBe('run');
    expect(chatEv!.status).toBe('ok');
    expect(chatEv!.parent_event_id).toBe(invokeEv!.event_id);
    expect(chatEv!.model).toBe('google/gemini-4-neon');
    expect(chatEv!.duration_ms).toBe(1500);
    expect(chatEv!.turn_id).toBe(opaqueId('turn', 'agentrun-prod', traceId, chatSpanId));
    expect(chatEv!.result).toEqual({
      input_tokens: 1200,
      output_tokens: 350,
      cache_read_tokens: 800,
      cache_creation_tokens: 100,
    });

    expect(toolOkEv!.kind).toBe('tool_call');
    expect(toolOkEv!.parent_event_id).toBe(invokeEv!.event_id);
    expect(toolOkEv!.tool).toBe('bash');
    expect(toolOkEv!.call_id).toBe(opaqueId('call', 'agentrun-prod', 'call_otlp_01'));
    expect(toolOkEv!.status).toBe('ok');
    expect(toolOkEv!.tool_exit_ok).toBe(true);
    expect(toolOkEv!.duration_ms).toBe(500);
    expect(toolOkEv!.args).toBeUndefined();

    expect(toolErrEv!.kind).toBe('tool_call');
    expect(toolErrEv!.status).toBe('timeout');
    expect(toolErrEv!.tool_exit_ok).toBe(false);
    expect(toolErrEv!.error_code).toBe('timeout');
    expect(toolErrEv!.tool).toBeUndefined();
    expect(toolErrEv!.runtime).toBeUndefined();
    expect(toolErrEv!.unknown_fields).toEqual(expect.arrayContaining(['tool', 'runtime']));
  });

  test('supports workflow OTLP runs without invoke_agent parent, receipt-only timestamps, and JSONL OTLP streaming with oversized record discard', async () => {
    const dir = makeDir();
    const ndjsonFile = join(dir, 'otlp-stream.jsonl');
    const baseMs = Date.parse('2026-12-07T14:00:00.000Z');
    const ns = String(BigInt(baseMs) * 1_000_000n);

    const line1 = JSON.stringify({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                  spanId: '1111111111111111',
                  name: 'chat anthropic/claude-opus-5-5',
                  startTimeUnixNano: ns,
                  status: { code: 0 },
                  attributes: [
                    { key: 'gen_ai.operation.name', value: { stringValue: 'chat' } },
                    { key: 'agentrun.harness', value: { stringValue: 'workflow' } },
                    { key: 'agentrun.run.id', value: { stringValue: 'wf_run_01' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    const oversizedLine = JSON.stringify({
      resourceSpans: [{ blob: 'X'.repeat(70 * 1024) }],
    });

    const line3 = JSON.stringify({
      resourceSpans: [
        {
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                  spanId: '2222222222222222',
                  name: 'chat google/gemini-4-neon',
                  startTimeUnixNano: ns,
                  endTimeUnixNano: ns,
                  status: { code: 2 },
                  attributes: [
                    { key: 'gen_ai.operation.name', value: { stringValue: 'chat' } },
                    { key: 'agentrun.harness', value: { stringValue: 'workflow' } },
                    { key: 'agentrun.run.id', value: { stringValue: 'wf_run_01' } },
                    { key: 'error.type', value: { stringValue: 'CANARY_UNSAFE_ERR_CODE' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    writeFileSync(ndjsonFile, [line1, oversizedLine, line3].join('\n') + '\n');

    const slice = await readWorker(makeReq(ndjsonFile));
    expect(JSON.stringify(slice)).not.toContain('CANARY_');
    expect(slice.more).toBe(false);
    expect(slice.gaps.oversized_record).toBe(1);
    expect(slice.gaps.unmapped_error_code).toBe(1);
    expect(slice.events).toHaveLength(2);

    const [wf1, wf2] = slice.events;
    expect(wf1!.runtime).toBe('workflow');
    expect(wf1!.model).toBe('anthropic/claude-opus-5-5');
    expect(wf1!.status).toBe('unknown');
    expect(wf1!.duration_ms).toBeUndefined();
    expect(wf1!.unknown_fields).toContain('duration_ms');

    expect(wf2!.runtime).toBe('workflow');
    expect(wf2!.status).toBe('error');
    expect(wf2!.error_code).toBeUndefined();
    expect(wf2!.unknown_fields).toContain('error_code');
  });

  test('preserves parent-child OTLP span linkage across maxEvents pagination slices and detects file shrink as generation_changed', async () => {
    const dir = makeDir();
    const otlpFile = join(dir, 'split-trace.json');
    const traceId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const parentSpanId = 'aaaa000000000001';
    const childSpanId = 'aaaa000000000002';
    const ns0 = String(BigInt(Date.parse('2026-12-07T15:00:00.000Z')) * 1_000_000n);
    const ns1 = String(BigInt(Date.parse('2026-12-07T15:00:01.000Z')) * 1_000_000n);

    writeFileSync(
      otlpFile,
      JSON.stringify({
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId,
                    spanId: parentSpanId,
                    name: 'invoke_agent',
                    startTimeUnixNano: ns0,
                    endTimeUnixNano: ns1,
                    attributes: [
                      { key: 'gen_ai.operation.name', value: { stringValue: 'invoke_agent' } },
                      { key: 'agentrun.harness', value: { stringValue: 'pi' } },
                      { key: 'agentrun.run.id', value: { stringValue: 'ar_split_1' } },
                    ],
                  },
                  {
                    traceId,
                    spanId: childSpanId,
                    parentSpanId,
                    name: 'execute_tool read_file',
                    startTimeUnixNano: ns0,
                    endTimeUnixNano: ns1,
                    status: { code: 1 },
                    attributes: [
                      { key: 'gen_ai.operation.name', value: { stringValue: 'execute_tool' } },
                      { key: 'gen_ai.tool.name', value: { stringValue: 'read_file' } },
                      { key: 'agentrun.harness', value: { stringValue: 'pi' } },
                      { key: 'agentrun.run.id', value: { stringValue: 'ar_split_1' } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );

    const s1 = await readWorker(makeReq(otlpFile, { maxEvents: 1 }));
    expect(s1.events).toHaveLength(1);
    expect(s1.more).toBe(true);
    const parentEv = s1.events[0]!;

    const s2 = await readWorker(makeReq(otlpFile, { maxEvents: 1, cursor: s1.cursor }));
    expect(s2.events).toHaveLength(1);
    expect(s2.more).toBe(false);
    const childEv = s2.events[0]!;
    expect(childEv.parent_event_id).toBe(parentEv.event_id);

    writeFileSync(otlpFile, JSON.stringify({ resourceSpans: [] }));
    const shrunk = await readWorker(makeReq(otlpFile, { cursor: s2.cursor }));
    expect(shrunk.retry).toBe('generation_changed');
    expect(shrunk.gaps.generation_changed).toBe(1);
  });

  test('links OTLP spans across separate directory files, maps invoke_agent ERROR status, supports snapshot JSONL, and rejects session_key mismatch', async () => {
    const dir = makeDir();
    const traceId = 'cccccccccccccccccccccccccccccccc';
    const invokeSpan = 'cccc000000000001';
    const childToolSpan = 'cccc000000000002';
    const ns0 = String(BigInt(Date.parse('2026-12-07T16:00:00.000Z')) * 1_000_000n);
    const ns1 = String(BigInt(Date.parse('2026-12-07T16:00:02.000Z')) * 1_000_000n);

    writeFileSync(
      join(dir, '001-invoke-err.json'),
      JSON.stringify({
        resourceSpans: [
          {
            scopeSpans: [
              {
                spans: [
                  {
                    traceId,
                    spanId: invokeSpan,
                    name: 'invoke_agent',
                    startTimeUnixNano: ns0,
                    endTimeUnixNano: ns1,
                    status: { code: 2, message: 'CANARY_INVOKE_ERR' },
                    attributes: [
                      { key: 'gen_ai.operation.name', value: { stringValue: 'invoke_agent' } },
                      { key: 'agentrun.harness', value: { stringValue: 'codex-cli' } },
                      { key: 'agentrun.run.id', value: { stringValue: 'ar_cross_1' } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );

    const s1 = await readWorker(
      makeReq(dir, {
        input: {
          id: 'in-ar-cross',
          origin: 'agentrun',
          producer: 'agentrun-prod',
          principal: 'operator-a',
          path: dir,
          session_key: 'ar_cross_1',
        },
      }),
    );
    expect(s1.events).toHaveLength(1);
    expect(s1.events[0]!.status).toBe('error');
    expect(s1.events[0]!.runtime).toBe('codex-cli');

    writeFileSync(
      join(dir, '002-child-and-snaps.jsonl'),
      [
        JSON.stringify({
          resourceSpans: [
            {
              scopeSpans: [
                {
                  spans: [
                    {
                      traceId,
                      spanId: childToolSpan,
                      parentSpanId: invokeSpan,
                      name: 'execute_tool bash',
                      startTimeUnixNano: ns0,
                      endTimeUnixNano: ns1,
                      status: { code: 1 },
                      attributes: [
                        { key: 'gen_ai.operation.name', value: { stringValue: 'execute_tool' } },
                        { key: 'gen_ai.tool.name', value: { stringValue: 'bash' } },
                        { key: 'agentrun.harness', value: { stringValue: 'codex-cli' } },
                        { key: 'agentrun.run.id', value: { stringValue: 'ar_cross_1' } },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        }),
        JSON.stringify({ run_id: 'ar_cross_1', status: 'failed' }),
        JSON.stringify({ run_id: 'ar_OTHER_RUN', status: 'completed' }),
      ].join('\n') + '\n',
    );

    const s2 = await readWorker(
      makeReq(dir, {
        cursor: s1.cursor,
        input: {
          id: 'in-ar-cross',
          origin: 'agentrun',
          producer: 'agentrun-prod',
          principal: 'operator-a',
          path: dir,
          session_key: 'ar_cross_1',
        },
      }),
    );
    expect(JSON.stringify(s2)).not.toContain('CANARY_');
    expect(s2.gaps.context_mismatch).toBe(1);
    expect(s2.events).toHaveLength(2);
    expect(s2.events[0]!.kind).toBe('tool_call');
    expect(s2.events[0]!.parent_event_id).toBe(s1.events[0]!.event_id);
    expect(s2.events[1]!.kind).toBe('run');
    expect(s2.events[1]!.status).toBe('failed');
  });
});
