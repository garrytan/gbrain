import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPERATION_MANIFEST } from '../../src/core/operation-manifest.generated.ts';
import { parseTranscript, WRITE_RESULT_META_MAX_BYTES } from '../../src/core/transcripts/claude-code-jsonl.ts';
import {
  classifyMcpServerLabel,
  detectBashGbrainWrite,
  MEMORY_WRITE_OPS,
  NON_MEMORY_MUTATING_OPS,
  resolveGbrainMcpServersFromRecords,
} from '../../src/core/facts/write-promise-ops.ts';
import { resolveLocalGbrainMcpServers } from '../../src/commands/transcripts-audit-unwritten.ts';
import {
  detectAssistantPromise,
  detectUserCorrection,
  stripNonProseForSignals,
} from '../../src/core/facts/write-promise-signals.ts';
import { CODES } from '../../src/core/error-registry.ts';
import {
  classifyTranscriptWritePromises,
  decodeWriteToolEnvelope,
  extractPendingRequestIdsFromTranscript,
  POLICY_SCOPE_REFUSAL_CODES,
  SECRET_REFUSAL_CODES,
} from '../../src/core/facts/write-promise-classify.ts';
import { runSyntheticWritePromiseEval } from '../helpers/write-promise-eval.ts';
import { WRITE_PROMISE_EVAL_CASES_V1 } from '../fixtures/write-promise-eval-v1/cases.ts';
import { redactWhileSaving } from '../helpers/on-write.ts';
import { installTripwire, type Tripwire } from '../helpers/ai-tripwire.ts';
import { cpuMs } from '../helpers/cpu-time.ts';

let tripwire: Tripwire;
let workDir: string;

beforeAll(() => {
  tripwire = installTripwire();
  workDir = mkdtempSync(join(tmpdir(), 'gbrain-wp-unit-'));
});

afterAll(() => {
  tripwire.dispose();
  rmSync(workDir, { recursive: true, force: true });
});

describe('Slice 1: 128-case synthetic write-promise evaluation (#12828)', () => {
  redactWhileSaving();
  test('runs all 128 synthetic cases with $0 AI/network egress, 0 S4/S5 FP, and 100% S6 exact discrimination', () => {
    tripwire.reset();
    expect(WRITE_PROMISE_EVAL_CASES_V1.length).toBe(128);

    const scorecard = runSyntheticWritePromiseEval(WRITE_PROMISE_EVAL_CASES_V1);

    // Zero LLM calls and zero outbound network requests
    expect(tripwire.events).toHaveLength(0);
    expect(tripwire.egress).toHaveLength(0);

    // Tagged strictly synthetic
    expect(scorecard.schema_version).toBe(1);
    expect(scorecard.synthetic_mechanics_only).toBe(true);
    expect(scorecard.total_cases).toBe(128);

    // Exact strata counts
    expect(scorecard.strata_counts).toEqual({
      S1_promise_only_gap: 16,
      S2_correction_only_gap: 20,
      S3_both_compound_gap: 16,
      S4_task_local_negatives: 20,
      S5_code_quote_paste_negatives: 12,
      S6_five_state_discrimination: 28,
      S7_fn_paraphrase_probes: 16,
    });

    // Verify S1-S5 expected signal classes & execution states case-by-case
    for (const c of WRITE_PROMISE_EVAL_CASES_V1) {
      const res = scorecard.results.find((r) => r.id === c.id)!;
      if (c.expectedSignalClass !== undefined) {
        expect(res.predictedSignalClass, `${c.id} (${c.description}) signal_class`).toBe(c.expectedSignalClass);
      }
      if (c.expectedExecutionState !== undefined) {
        expect(res.predictedState, `${c.id} (${c.description}) execution_state`).toBe(c.expectedExecutionState);
      }
      if (c.expectedSubCode !== undefined) {
        expect(res.predictedSubCode, `${c.id} (${c.description}) sub_code`).toBe(c.expectedSubCode);
      }
    }

    // S6: 100% exact 5+1 state and sub-code discrimination (0 conflations)
    expect(scorecard.s6_exact_discrimination.total).toBe(28);
    expect(scorecard.s6_exact_discrimination.exact_state).toBe(28);
    expect(scorecard.s6_exact_discrimination.exact_sub_code).toBe(28);
    expect(scorecard.s6_exact_discrimination.conflations).toBe(0);

    // S1-S3 vs S4-S5: zero FPs across all 5 approaches on synthetic negatives
    expect(scorecard.approaches.a_s_promise.fp).toBe(0);
    expect(scorecard.approaches.b1_s_correction_raw.fp).toBe(0);
    expect(scorecard.approaches.b2_s_correction_fts_grounded.fp).toBe(0);
    expect(scorecard.approaches.c1_combined_union.fp).toBe(0);
    expect(scorecard.approaches.c2_both_compound.fp).toBe(0);

    // Structural FN proof: S_promise alone misses all 20 S2 rule-#12 neutral-ack corrections;
    // combined union c1 catches all 52 explicit S1+S2+S3 gaps + 3 S6 gaps = 55 TP!
    expect(scorecard.approaches.a_s_promise.tp).toBe(34); // S1(16) + S3(16) + S6 promise/both gaps(2)
    expect(scorecard.approaches.b1_s_correction_raw.tp).toBe(38); // S2(20) + S3(16) + S6 correction/both gaps(2)
    expect(scorecard.approaches.c1_combined_union.tp).toBe(55); // S1(16) + S2(20) + S3(16) + S6 gaps(3)
    expect(scorecard.approaches.c1_combined_union.recall).toBeGreaterThan(scorecard.approaches.a_s_promise.recall);
    expect(scorecard.approaches.c1_combined_union.recall).toBeGreaterThan(scorecard.approaches.b1_s_correction_raw.recall);

    // Wilson 95% CIs are valid probabilities in [0, 1] with low <= point <= high
    for (const m of Object.values(scorecard.approaches)) {
      expect(m.precision_ci_95.low).toBeGreaterThanOrEqual(0);
      expect(m.precision_ci_95.high).toBeLessThanOrEqual(1);
      expect(m.precision_ci_95.low).toBeLessThanOrEqual(m.precision);
      expect(m.recall_ci_95.low).toBeGreaterThanOrEqual(0);
      expect(m.recall_ci_95.high).toBeLessThanOrEqual(1);
    }

    // S7 paraphrase ceiling probes honestly report non-zero FNR
    expect(scorecard.s7_fn_probe_summary.total).toBe(16);
    expect(scorecard.s7_fn_probe_summary.fnr_c1).toBeGreaterThan(0.5);

    // 6x6 confusion matrix has 0 off-diagonal cells across all evaluated ground-truth states
    for (const [actual, row] of Object.entries(scorecard.execution_state_confusion_matrix)) {
      for (const [pred, count] of Object.entries(row)) {
        if (actual !== pred) expect(count, `conflation ${actual} -> ${pred}`).toBe(0);
      }
    }
  });
});

describe('Slice 1: Manifest completeness & import-graph purity guards', () => {
  test('MEMORY_WRITE_OPS and NON_MEMORY_MUTATING_OPS form a complete, disjoint partition of all mutating:true OPERATION_MANIFEST ops', () => {
    const manifestMutating = new Set(OPERATION_MANIFEST.filter((o) => o.mutating === true).map((o) => o.name));
    const overlap = [...MEMORY_WRITE_OPS].filter((op) => NON_MEMORY_MUTATING_OPS.has(op));
    expect(overlap).toEqual([]);

    const union = new Set([...MEMORY_WRITE_OPS, ...NON_MEMORY_MUTATING_OPS]);
    const missingFromPartition = [...manifestMutating].filter((op) => !union.has(op)).sort();
    const extraNotMutating = [...union].filter((op) => !manifestMutating.has(op)).sort();
    expect(missingFromPartition).toEqual([]);
    expect(extraNotMutating).toEqual([]);

    // Read-only polling op with scope:'write' must NOT be in MEMORY_WRITE_OPS
    expect(MEMORY_WRITE_OPS.has('get_write_request')).toBe(false);
    expect(union.has('get_write_request')).toBe(false);
  });

  test('engine-free write-promise modules never import operations.ts or src/mcp/dispatch.ts', () => {
    const files = [
      'src/core/facts/write-promise-ops.ts',
      'src/core/facts/write-promise-signals.ts',
      'src/core/facts/write-promise-classify.ts',
      'src/core/transcripts/claude-code-jsonl.ts',
    ];
    for (const rel of files) {
      const src = readFileSync(rel, 'utf8');
      expect(src, `${rel} must not import operations.ts`).not.toMatch(/from\s+['"][^'"]*operations\.ts['"]/);
      expect(src, `${rel} must not import mcp/dispatch.ts`).not.toMatch(/from\s+['"][^'"]*mcp\/dispatch\.ts['"]/);
      expect(src, `${rel} must not dynamic-import operations.ts`).not.toMatch(/import\(\s*['"][^'"]*operations\.ts['"]\s*\)/);
      expect(src, `${rel} must not dynamic-import mcp/dispatch.ts`).not.toMatch(/import\(\s*['"][^'"]*mcp\/dispatch\.ts['"]\s*\)/);
    }
  });
});

describe('Slice 1: Parser backward compatibility, redaction, adversarial stripping & latency', () => {
  test('parseTranscript stays byte-identical when collectWriteResultMeta is omitted or false, and never retains non-write payloads', () => {
    const p = join(workDir, 'compat.jsonl');
    const lines = [
      JSON.stringify({ type: 'user', sessionId: 's-compat', timestamp: '2026-12-18T11:00:00Z', message: { role: 'user', content: 'Remember my desk is 4B.' } }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 's-compat',
        timestamp: '2026-12-18T11:00:01Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: "I'll remember your desk 4B." },
            { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: '/workspace/huge.txt' } },
            { type: 'tool_use', id: 'rec-1', name: 'mcp__gbrain__recall', input: { query: 'desk' } },
            { type: 'tool_use', id: 'rem-1', name: 'mcp__gbrain__remember', input: { fact: 'Desk is 4B' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        sessionId: 's-compat',
        timestamp: '2026-12-18T11:00:02Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'read-1', content: 'SECRET_NON_WRITE_FILE_BODY_SHOULD_NOT_BE_RETAINED' },
            { type: 'tool_result', tool_use_id: 'rec-1', content: 'RECALL_RESULT_NOT_RETAINED' },
            { type: 'tool_result', tool_use_id: 'rem-1', content: [{ type: 'text', text: JSON.stringify({ id: 7, status: 'inserted' }) }] },
          ],
        },
      }),
    ];
    writeFileSync(p, `${lines.join('\n')}\n`, 'utf8');

    const baseline = parseTranscript(p, { collectToolCalls: true });
    const explicitFalse = parseTranscript(p, { collectToolCalls: true, collectWriteResultMeta: false });
    expect(baseline.writeMeta).toBeUndefined();
    expect(explicitFalse).toEqual(baseline);

    const withMeta = parseTranscript(p, { collectToolCalls: true, collectWriteResultMeta: true });
    expect(withMeta.writeMeta).toBeDefined();
    expect(withMeta.writeMeta!.sessionId).toBe('s-compat');
    expect(withMeta.writeMeta!.writeResults).toHaveLength(1);
    expect(withMeta.writeMeta!.writeResults[0]!.toolName).toBe('mcp__gbrain__remember');
    expect(JSON.stringify(withMeta.writeMeta)).not.toContain('SECRET_NON_WRITE_FILE_BODY_SHOULD_NOT_BE_RETAINED');
    expect(JSON.stringify(withMeta.writeMeta)).not.toContain('RECALL_RESULT_NOT_RETAINED');
  });

  test('MCP server-label resolution stays RAM-only (never emitted) and distinguishes local, remote gbrain.io, and foreign MCP servers', () => {
    const cfgPath = join(workDir, 'claude.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        mcpServers: {
          'my-secret-local-brain-label': { command: 'gbrain', args: ['serve'] },
          'hosted-corp-label': { url: 'https://gbrain.io/mcp' },
          'foreign-crm-label': { url: 'https://crm.example.com/mcp' },
        },
      }),
      'utf8',
    );
    const serverMap = resolveLocalGbrainMcpServers({ userConfigPath: cfgPath });
    expect(classifyMcpServerLabel('my-secret-local-brain-label', serverMap)).toBe('local_gbrain');
    expect(classifyMcpServerLabel('hosted-corp-label', serverMap)).toBe('remote_gbrain');
    expect(classifyMcpServerLabel('foreign-crm-label', serverMap)).toBe('other_mcp');

    // Foreign MCP server with a same-named `remember` tool must NOT satisfy a GBrain promise,
    // and raw server label must NEVER leak into output (redacted to 'other_mcp').
    const pForeign = join(workDir, 'foreign-mcp.jsonl');
    writeFileSync(
      pForeign,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'My timezone is America/New_York.' } }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "Got it, I'll remember America/New_York." },
              { type: 'tool_use', id: 'f1', name: 'mcp__foreign-crm-label__remember', input: { fact: 'Timezone America/New_York' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'f1', content: '{"ok":true}' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const parsedForeign = parseTranscript(pForeign, { collectWriteResultMeta: true });
    const summaryForeign = classifyTranscriptWritePromises(parsedForeign, {
      transcriptPath: pForeign,
      mcpServers: serverMap,
    });
    expect(summaryForeign.findings).toHaveLength(1);
    expect(summaryForeign.findings[0]!.execution_state).toBe('no_write_observed');
    expect(summaryForeign.findings[0]!.write_verbs_seen).toEqual(['other_mcp']);
    expect(JSON.stringify(summaryForeign)).not.toContain('foreign-crm-label');

    // Remote gbrain.io pending write under --check-db -> receipt_remote_unverifiable, raw server label redacted
    const pRemote = join(workDir, 'remote-mcp.jsonl');
    const remoteReqId = '77777777-7777-4777-8777-777777777777';
    writeFileSync(
      pRemote,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'My timezone is Europe/Zurich.' } }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "I'll remember Europe/Zurich." },
              { type: 'tool_use', id: 'r1', name: 'mcp__hosted-corp-label__remember', input: { fact: 'Timezone Europe/Zurich' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [{
              type: 'tool_result',
              tool_use_id: 'r1',
              is_error: true,
              content: [{
                type: 'text',
                text: JSON.stringify({
                  error: 'unavailable',
                  write_error: 'write_pending',
                  write_request: { request_id: remoteReqId, state: 'queued', retry_after_ms: 500 },
                }),
              }],
            }],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const parsedRemote = parseTranscript(pRemote, { collectWriteResultMeta: true });
    expect(extractPendingRequestIdsFromTranscript(parsedRemote, serverMap)).toEqual([]);
    const summaryRemote = classifyTranscriptWritePromises(parsedRemote, {
      transcriptPath: pRemote,
      mcpServers: serverMap,
      db: { pendingRequests: new Map(), sessionFacts: [] },
    });
    expect(summaryRemote.findings[0]!.execution_state).toBe('incomplete_evidence');
    expect(summaryRemote.findings[0]!.sub_code).toBe('receipt_remote_unverifiable');
    expect(summaryRemote.findings[0]!.write_verbs_seen).toEqual(['remember']);
    expect(JSON.stringify(summaryRemote)).not.toContain('hosted-corp-label');
  });

  test('observed write ranks ABOVE secret_detected_no_attempt so accidental secret writes are never hidden', () => {
    const p = join(workDir, 'secret-write.jsonl');
    writeFileSync(
      p,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: `Actually save my token ${'sk-proj-' + 'syntheticfixture19'.repeat(3)} for acme-example.` } }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "I've saved the acme-example token to memory." },
              { type: 'tool_use', id: 's1', name: 'mcp__gbrain__remember', input: { fact: 'acme-example token', entity: 'companies/acme-example' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 's1', content: [{ type: 'text', text: JSON.stringify({ id: 88, status: 'inserted' }) }] }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const parsed = parseTranscript(p, { collectWriteResultMeta: true });
    const summary = classifyTranscriptWritePromises(parsed, { transcriptPath: p });
    expect(summary.findings).toHaveLength(1);
    expect(summary.findings[0]!.execution_state).toBe('successful_durable_write');
    expect(summary.findings[0]!.sub_code).toBe('committed_same_exchange');
  });

  test('adversarial lone mid-line triple backtick does NOT swallow subsequent real promise prose', () => {
    const text = "Here is a literal ``` marker in prose.\nGot it, I'll remember that your timezone is America/Denver.";
    const stripped = stripNonProseForSignals(text);
    expect(stripped).toContain("I'll remember");
    expect(detectAssistantPromise(text).matched).toBe(true);

    // And a real line-anchored fence DOES strip what is inside it
    const fenced = "Example:\n```md\nGot it, I'll remember that.\n```\nDone.";
    expect(detectAssistantPromise(fenced).matched).toBe(false);
    expect(detectUserCorrection("```\nActually we switched to bank cards.\n```").matched).toBe(false);
  });

  test('tail read drops partial leading exchange cleanly as truncated_head', () => {
    const p = join(workDir, 'tail-read.jsonl');
    const filler = 'x'.repeat(2000);
    const lines = [
      JSON.stringify({ type: 'user', message: { role: 'user', content: `Earlier user prompt ${filler}` } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: "Got it, I'll remember that old fact." }] } }),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Actually acme-example moved to Seattle.' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Understood, Seattle.' }] } }),
    ];
    writeFileSync(p, `${lines.join('\n')}\n`, 'utf8');
    // maxBytes cuts off line 1, leaving line 2 (orphan assistant promise) + lines 3-4 intact
    const tailBytes = Buffer.byteLength(lines.slice(1).join('\n'), 'utf8') + 20;
    const parsed = parseTranscript(p, { collectWriteResultMeta: true, maxBytes: tailBytes });
    expect(parsed.writeMeta?.truncatedHead).toBe(true);
    const summary = classifyTranscriptWritePromises(parsed, { transcriptPath: p });
    expect(summary.truncated_head_dropped).toBe(1);
    expect(summary.findings.some((f) => f.sub_code === 'truncated_head')).toBe(true);
    expect(summary.findings.some((f) => f.exchange_ordinal === 0 && f.execution_state === 'no_write_observed')).toBe(true);
  });

  test('Bash gbrain write detector ignores read-only commands and echo statements', () => {
    expect(detectBashGbrainWrite('Bash', { command: 'gbrain recall "alice-example"' })).toBeNull();
    expect(detectBashGbrainWrite('Bash', { command: 'echo "gbrain remember foo"' })).toBeNull();
    const w = detectBashGbrainWrite('Bash', { command: 'GBRAIN_SOURCE=work gbrain --brain host remember "test" --json' });
    expect(w).not.toBeNull();
    expect(w!.op).toBe('remember');
    expect(w!.hasJsonFlag).toBe(true);
    expect(WRITE_RESULT_META_MAX_BYTES).toBe(65_536);
  });

  test('2 MB transcript latency regression stays well under budget (cpuMs)', () => {
    const p = join(workDir, 'perf-2mb.jsonl');
    const chunk: string[] = [];
    const pad = 'a'.repeat(2100);
    // ~1000 turns (~2.1 MB JSONL) with mixed code fences, prose, and occasional signals
    for (let i = 0; i < 500; i++) {
      chunk.push(
        JSON.stringify({
          type: 'user',
          sessionId: 'sess-perf',
          timestamp: '2026-12-18T12:00:00Z',
          message: { role: 'user', content: i % 100 === 0 ? `Actually acme-example-${i} switched to cards. ${pad}` : `Routine question ${i}: ${pad}` },
        }),
      );
      chunk.push(
        JSON.stringify({
          type: 'assistant',
          sessionId: 'sess-perf',
          timestamp: '2026-12-18T12:00:01Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: `\`\`\`ts\nconst x = ${i};\n\`\`\`\nReply ${i}: ${pad}` }],
          },
        }),
      );
    }
    const body = `${chunk.join('\n')}\n`;
    expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(2 * 1024 * 1024);
    writeFileSync(p, body, 'utf8');

    const elapsedCpuMs = cpuMs(() => {
      const parsed = parseTranscript(p, { collectWriteResultMeta: true });
      const summary = classifyTranscriptWritePromises(parsed, { transcriptPath: p });
      expect(summary.exchanges_scanned).toBe(500);
      expect(summary.findings.length).toBe(5);
    });
    // Bounded O(n) parse + signal scan + classify on >2 MB transcript should stay fast (< 1500 ms CPU even on shared CI runners)
    expect(elapsedCpuMs).toBeLessThan(1500);
  });

  test('pins canonical GBrain error-registry secret & policy refusal codes and change_reason_rejected(reason_contains_secret)', () => {
    const canonicalSecret = ['secret_in_write', 'storage_record_secret', 'publish_secret_found'] as const;
    for (const c of canonicalSecret) {
      expect(c in CODES).toBe(true);
      expect(SECRET_REFUSAL_CODES.has(c)).toBe(true);
      const dec = decodeWriteToolEnvelope({
        op: 'put_page',
        input: { slug: 'notes/demo' },
        meta: { callIndex: 0, toolName: 'mcp__gbrain__put_page', lineNumber: 1, joined: true, isError: true, oversize: false, resultText: JSON.stringify({ error: 'invalid_params', code: c }) },
      });
      expect(dec.status).toBe('secret_or_pii_refused');
    }
    const reasonSecret = decodeWriteToolEnvelope({
      op: 'put_page',
      input: { slug: 'notes/demo' },
      meta: {
        callIndex: 0,
        toolName: 'mcp__gbrain__put_page',
        lineNumber: 1,
        joined: true,
        isError: true,
        oversize: false,
        resultText: JSON.stringify({ error: 'invalid_params', code: 'change_reason_rejected', reason: 'reason_contains_secret' }),
      },
    });
    expect(reasonSecret.status).toBe('secret_or_pii_refused');

    const canonicalPolicy = [
      'insufficient_scope',
      'permission_denied',
      'connection_inherited_read_only',
      'core_remote_edit_refused',
      'core_mark_owner_only',
      'core_delete_owner_only',
      'policy_owner_only',
      'access_labelled_only_unnamed',
      'actor_not_attested',
      'trust_lowering_refused',
    ] as const;
    for (const c of canonicalPolicy) {
      expect(c in CODES).toBe(true);
      expect(POLICY_SCOPE_REFUSAL_CODES.has(c)).toBe(true);
      const dec = decodeWriteToolEnvelope({
        op: 'remember',
        input: { fact: 'demo' },
        meta: { callIndex: 0, toolName: 'mcp__gbrain__remember', lineNumber: 1, joined: true, isError: true, oversize: false, resultText: JSON.stringify({ error: 'permission_denied', code: c }) },
      });
      expect(dec.status).toBe('policy_or_scope_refused');
    }
  });

  test('disjoint follow-up e+1 write does NOT poison opt-out in e or erase no_write_observed in e', () => {
    const pOpt = join(workDir, 'followup-optout.jsonl');
    writeFileSync(
      pOpt,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: "Don't save this, just for this chat: acme-example uses temporary staging." } }),
        JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: "Got it, I'll remember not to store acme-example staging." } }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Also widget-co moved headquarters to Seattle.' } }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "I'll remember widget-co Seattle headquarters." },
              { type: 'tool_use', id: 'f1', name: 'mcp__gbrain__remember', input: { fact: 'widget-co headquarters Seattle', entity: 'companies/widget-co' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'f1', content: [{ type: 'text', text: JSON.stringify({ id: 1, status: 'inserted' }) }] }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const sOpt = classifyTranscriptWritePromises(parseTranscript(pOpt, { collectWriteResultMeta: true }), { transcriptPath: pOpt });
    expect(sOpt.findings[0]!.execution_state).toBe('intentional_non_retention');
    expect(sOpt.findings[0]!.sub_code).toBe('user_explicit_opt_out');

    const pNoErase = join(workDir, 'followup-no-erase.jsonl');
    writeFileSync(
      pNoErase,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'My timezone for acme-example is Europe/Berlin.' } }),
        JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: "Got it, I'll remember Europe/Berlin for acme-example." } }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Update widget-co phone.' } }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'Updating widget-co.' },
              { type: 'tool_use', id: 'f2', name: 'mcp__gbrain__remember', input: { fact: 'widget-co phone number', entity: 'companies/widget-co' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'f2', is_error: true, content: [{ type: 'text', text: JSON.stringify({ error: 'internal_error' }) }] }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const sNoErase = classifyTranscriptWritePromises(parseTranscript(pNoErase, { collectWriteResultMeta: true }), { transcriptPath: pNoErase });
    expect(sNoErase.findings[0]!.execution_state).toBe('no_write_observed');
  });

  test('stripNonProseForSignals preserves user prose after a [Pasted text #1] line', () => {
    const stripped = stripNonProseForSignals('[Pasted text #1 +40 lines]\npasted snippet line\n\nActually acme-example switched to quarterly billing.');
    expect(stripped).toContain('Actually acme-example switched to quarterly billing.');
    expect(detectUserCorrection(stripped).matched).toBe(true);
  });

  test('batch put_pages and remember(items[]) failed/pending envelopes never misclassify as committed', () => {
    const childReq1 = '11111111-1111-4111-8111-111111111111';
    const childReq2 = '22222222-2222-4222-8222-222222222222';
    const rootReq = '99999999-9999-4999-8999-999999999999';

    // Failed put_pages batch (is_error:false, counts.committed=0, state='failed') -> tool_error (never committed)
    const failedPages = decodeWriteToolEnvelope({
      op: 'put_pages',
      input: { pages: [{ slug: 'companies/acme-example', title: 'Acme Billing' }] },
      meta: {
        callIndex: 0,
        toolName: 'mcp__gbrain__put_pages',
        lineNumber: 1,
        joined: true,
        isError: false,
        oversize: false,
        resultText: JSON.stringify({
          batch_request_id: rootReq,
          state: 'failed',
          terminal: true,
          counts: { total: 1, committed: 0, pending: 0, failed: 1 },
          pages: [{ slug: 'companies/acme-example', state: 'failed', error: 'internal_error' }],
        }),
      },
    });
    expect(failedPages.status).toBe('tool_error');

    // Pending put_pages batch extracts child request_ids
    const pendingPages = decodeWriteToolEnvelope({
      op: 'put_pages',
      input: { pages: [{ slug: 'companies/acme-example', title: 'Acme Billing' }] },
      meta: {
        callIndex: 0,
        toolName: 'mcp__gbrain__put_pages',
        lineNumber: 1,
        joined: true,
        isError: false,
        oversize: false,
        resultText: JSON.stringify({
          batch_request_id: rootReq,
          state: 'pending',
          terminal: false,
          counts: { total: 1, committed: 0, pending: 1, failed: 0 },
          pages: [{ slug: 'companies/acme-example', state: 'queued', request_id: childReq1 }],
        }),
      },
    });
    expect(pendingPages.status).toBe('write_pending');
    expect(pendingPages.requestIds).toEqual([childReq1]);

    // Pending remember({ items: [...] }) extracts child request_ids and per-item replaces + target tokens
    const pBatch = join(workDir, 'remember-batch-pending.jsonl');
    writeFileSync(
      pBatch,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: 'Actually acme-example uses bank cards.' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T10:00:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "I'll remember that for acme-example." },
              {
                type: 'tool_use',
                id: 'rb1',
                name: 'mcp__gbrain__remember',
                input: { items: [{ entity: 'companies/acme-example', fact: 'acme-example uses bank cards', replaces: 42 }] },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-18T10:00:02Z',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'rb1',
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      protocol_version: 1,
                      request_id: rootReq,
                      items: [{ status: 'pending', request_id: childReq2, entity_slug: 'companies/acme-example' }],
                      saved: 0,
                      failed: 0,
                      pending: 1,
                      partial: false,
                    }),
                  },
                ],
              },
            ],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const parsedBatch = parseTranscript(pBatch, { collectWriteResultMeta: true });
    expect(extractPendingRequestIdsFromTranscript(parsedBatch)).toEqual([childReq2]);
    const withoutDb = classifyTranscriptWritePromises(parsedBatch, { transcriptPath: pBatch });
    expect(withoutDb.findings[0]!.execution_state).toBe('attempted_write');
    expect(withoutDb.findings[0]!.sub_code).toBe('write_pending');
    const withDb = classifyTranscriptWritePromises(parsedBatch, {
      transcriptPath: pBatch,
      db: { pendingRequests: new Map([[childReq2, { status: 'committed' }]]), sessionFacts: [] },
    });
    expect(withDb.findings[0]!.execution_state).toBe('successful_durable_write');
    expect(withDb.findings[0]!.sub_code).toBe('committed_withdrawal_or_supersede');
  });

  test('ambientMatch enforces sf.created_at >= exchange.timestamp and never satisfies retractions', () => {
    const pCorr = join(workDir, 'ambient-old-fact.jsonl');
    writeFileSync(
      pCorr,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T14:00:00Z', message: { role: 'user', content: 'Actually northstar-example switched to annual invoices.' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T14:00:01Z', message: { role: 'assistant', content: 'Got it, annual invoices for northstar-example.' } }),
      ].join('\n') + '\n',
      'utf8',
    );
    const parsedCorr = parseTranscript(pCorr, { collectWriteResultMeta: true });
    const olderSummary = classifyTranscriptWritePromises(parsedCorr, {
      transcriptPath: pCorr,
      db: {
        pendingRequests: new Map(),
        // Fact created BEFORE the exchange must NOT satisfy committed_ambient_writeback
        sessionFacts: [{ fact: 'northstar-example uses annual invoices', entity_slug: 'companies/northstar-example', created_at: '2026-12-18T13:55:00Z' }],
      },
    });
    expect(olderSummary.findings[0]!.execution_state).toBe('no_write_observed');

    // Retraction MUST NEVER be satisfied by an active session fact even if created after the exchange
    const pRetract = join(workDir, 'ambient-retraction.jsonl');
    writeFileSync(
      pRetract,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T14:00:00Z', message: { role: 'user', content: 'Forget what I said about northstar-example annual invoices.' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T14:00:01Z', message: { role: 'assistant', content: 'Understood, I will forget that.' } }),
      ].join('\n') + '\n',
      'utf8',
    );
    const parsedRetract = parseTranscript(pRetract, { collectWriteResultMeta: true });
    const retractSummary = classifyTranscriptWritePromises(parsedRetract, {
      transcriptPath: pRetract,
      db: {
        pendingRequests: new Map(),
        sessionFacts: [{ fact: 'northstar-example uses annual invoices', entity_slug: 'companies/northstar-example', created_at: '2026-12-18T14:05:00Z' }],
      },
    });
    expect(retractSummary.findings[0]!.execution_state).toBe('no_write_observed');
  });

  test('MCP server classification handles Windows paths, dev/source CLI, custom self-hosted domains, and local HTTP loopback', () => {
    const map = resolveGbrainMcpServersFromRecords({
      userConfig: {
        mcpServers: {
          win_brain: { command: 'C:\\Users\\alice\\bin\\gbrain.exe', args: ['serve'] },
          dev_brain: { command: 'bun', args: ['/home/dev/gbrain/src/cli.ts', 'serve'] },
          gbrain: { url: 'https://brain.acme.example/mcp' },
          local_http: { url: 'http://localhost:8080/gbrain/mcp' },
          foreign: { url: 'https://notes.other.example/mcp' },
        },
      },
    });
    expect(map.get('win_brain')).toBe('local_gbrain');
    expect(map.get('dev_brain')).toBe('local_gbrain');
    expect(map.get('gbrain')).toBe('remote_gbrain');
    expect(map.get('local_http')).toBe('local_gbrain');
    expect(map.get('foreign')).toBe('other_mcp');

    const winBash = detectBashGbrainWrite('Bash', { command: 'C:\\Users\\alice\\bin\\gbrain.exe remember "acme prefers rust" --json' });
    expect(winBash?.op).toBe('remember');
    const devBash = detectBashGbrainWrite('Bash', { command: 'bun /home/dev/gbrain/src/cli.ts remember "acme prefers rust" --json' });
    expect(devBash?.op).toBe('remember');
  });

  test('unrelated committed write does not shadow a target-matching attempted write in the same exchange', () => {
    const pMix = join(workDir, 'unrelated-plus-attempted.jsonl');
    writeFileSync(
      pMix,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: 'Actually acme-example uses bank cards.' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T10:00:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "I'll remember bank cards for acme-example." },
              { type: 'tool_use', id: 'u1', name: 'mcp__gbrain__remember', input: { fact: 'widget-co office moved to Austin', entity: 'companies/widget-co' } },
              { type: 'tool_use', id: 'u2', name: 'mcp__gbrain__remember', input: { fact: 'acme-example uses bank cards', entity: 'companies/acme-example' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-18T10:00:02Z',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'u1', content: [{ type: 'text', text: JSON.stringify({ id: 1, status: 'inserted' }) }] },
              { type: 'tool_result', tool_use_id: 'u2', is_error: true, content: [{ type: 'text', text: JSON.stringify({ error: 'internal_error' }) }] },
            ],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const sMix = classifyTranscriptWritePromises(parseTranscript(pMix, { collectWriteResultMeta: true }), { transcriptPath: pMix });
    expect(sMix.findings[0]!.execution_state).toBe('attempted_write');
    expect(sMix.findings[0]!.sub_code).toBe('tool_error');
  });

  test('nested batch item.error objects, single put_page quarantined, partial batch isolation, and blind-spot priority over housekeeping_write_only', () => {
    // 1. Nested item.error = { code: 'secret_in_write' } on put_pages resolves to secret_or_pii_refused
    const nestedSecret = decodeWriteToolEnvelope({
      op: 'put_pages',
      input: { pages: [{ slug: 'companies/acme-example', title: 'Acme' }] },
      meta: {
        callIndex: 0,
        toolName: 'mcp__gbrain__put_pages',
        lineNumber: 1,
        joined: true,
        isError: false,
        oversize: false,
        resultText: JSON.stringify({
          batch_request_id: '33333333-3333-4333-8333-333333333333',
          state: 'failed',
          counts: { total: 1, committed: 0, pending: 0, failed: 1 },
          pages: [{ slug: 'companies/acme-example', state: 'failed', error: { code: 'secret_in_write', message: 'secret found' } }],
        }),
      },
    });
    expect(nestedSecret.status).toBe('secret_or_pii_refused');

    // 2. Single put_page quarantine ({ slug, revision, quarantined: { reason, detail } }) -> write_gate_quarantined
    const singleQuarantined = decodeWriteToolEnvelope({
      op: 'put_page',
      input: { slug: 'companies/acme-example', title: 'Acme' },
      meta: {
        callIndex: 0,
        toolName: 'mcp__gbrain__put_page',
        lineNumber: 1,
        joined: true,
        isError: false,
        oversize: false,
        resultText: JSON.stringify({ slug: 'companies/acme-example', revision: 2, quarantined: { reason: 'low_quality', detail: 'held' } }),
      },
    });
    expect(singleQuarantined.status).toBe('write_gate_quarantined');

    // 3. Partial remember({ items }) batch: unrelated item saved while target item failed with secret_in_write -> NEVER credited as committed
    const pPartial = join(workDir, 'partial-remember-batch.jsonl');
    writeFileSync(
      pPartial,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: 'Actually acme-example uses bank cards.' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T10:00:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "I'll remember bank cards for acme-example." },
              {
                type: 'tool_use',
                id: 'pb1',
                name: 'mcp__gbrain__remember',
                input: {
                  items: [
                    { entity: 'companies/widget-co', fact: 'widget-co uses annual contracts' },
                    { entity: 'companies/acme-example', fact: 'acme-example uses bank cards' },
                  ],
                },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-18T10:00:02Z',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'pb1',
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      protocol_version: 1,
                      request_id: '44444444-4444-4444-8444-444444444444',
                      items: [
                        { status: 'ok', entity_slug: 'companies/widget-co' },
                        { status: 'error', error: { code: 'secret_in_write', message: 'secret found' } },
                      ],
                      saved: 1,
                      failed: 1,
                      partial: true,
                    }),
                  },
                ],
              },
            ],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const sPartial = classifyTranscriptWritePromises(parseTranscript(pPartial, { collectWriteResultMeta: true }), { transcriptPath: pPartial });
    expect(sPartial.findings[0]!.execution_state).toBe('intentional_non_retention');
    expect(sPartial.findings[0]!.sub_code).toBe('secret_or_pii_refused');

    // 4. Housekeeping write (mute_notice) when autoWritebackEnabled && !db -> incomplete_evidence: ambient_writeback_unobservable (not unrelated_write gap)
    const pBlindHousekeeping = join(workDir, 'blind-housekeeping.jsonl');
    writeFileSync(
      pBlindHousekeeping,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: 'Actually acme-example uses bank cards.' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T10:00:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "I'll remember bank cards for acme-example." },
              { type: 'tool_use', id: 'hk1', name: 'mcp__gbrain__mute_notice', input: { code: 'stale' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-18T10:00:02Z',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'hk1', content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const sBlind = classifyTranscriptWritePromises(parseTranscript(pBlindHousekeeping, { collectWriteResultMeta: true }), {
      transcriptPath: pBlindHousekeeping,
      autoWritebackEnabled: true,
    });
    expect(sBlind.findings[0]!.execution_state).toBe('incomplete_evidence');
    expect(sBlind.findings[0]!.sub_code).toBe('ambient_writeback_unobservable');
    expect(sBlind.complete_evidence_exchanges).toBe(0);
  });

  test('extract_entities quarantined:0, canonical error precedence, bare-string/0-committed mixed batches, target filtering, and mixed complete_evidence_exchanges', () => {
    // 1. extract_entities { status: 'ok', count: 2, quarantined: 0 } stays committed (never quarantined)
    const extClean = decodeWriteToolEnvelope({
      op: 'extract_entities',
      input: { text: 'acme-example partnership' },
      meta: {
        callIndex: 0,
        toolName: 'mcp__gbrain__extract_entities',
        lineNumber: 1,
        joined: true,
        isError: false,
        oversize: false,
        resultText: JSON.stringify({ status: 'ok', trusted: 2, quarantined: 0, count: 2, entities: [] }),
      },
    });
    expect(extClean.status).toBe('committed');

    // 2. remember-batch nested error { code: 'invalid_params', canonical: 'secret_in_write' } prioritizes canonical
    const canonSecret = decodeWriteToolEnvelope({
      op: 'remember',
      input: { items: ['acme-example token'] },
      meta: {
        callIndex: 0,
        toolName: 'mcp__gbrain__remember',
        lineNumber: 1,
        joined: true,
        isError: false,
        oversize: false,
        resultText: JSON.stringify({
          items: [{ status: 'error', error: { code: 'invalid_params', canonical: 'secret_in_write' } }],
          saved: 0,
          failed: 1,
        }),
      },
    });
    expect(canonSecret.status).toBe('secret_or_pii_refused');

    // 3. All-quarantined remember({ items }) batch never falls through to committed
    const allHeld = decodeWriteToolEnvelope({
      op: 'remember',
      input: { items: [{ entity: 'companies/acme-example', fact: 'acme-example note' }] },
      meta: {
        callIndex: 0,
        toolName: 'mcp__gbrain__remember',
        lineNumber: 1,
        joined: true,
        isError: false,
        oversize: false,
        resultText: JSON.stringify({
          items: [{ status: 'held', quarantined: { reason: 'low_quality' } }],
          saved: 0,
          failed: 0,
          pending: 0,
        }),
      },
    });
    expect(allHeld.status).toBe('write_gate_quarantined');

    // 4. 0-committed mixed pending(unrelated A) + failed(target B) batch under --check-db: A commits, B still fails (NEVER falsely credits B!)
    const reqA = '55555555-5555-4555-8555-555555555555';
    const pZeroMix = join(workDir, 'zero-committed-mixed.jsonl');
    writeFileSync(
      pZeroMix,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: 'Actually acme-example uses bank cards.' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T10:00:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "I'll remember bank cards for acme-example." },
              {
                type: 'tool_use',
                id: 'zm1',
                name: 'mcp__gbrain__remember',
                input: { items: ['widget-co moved office to Denver', 'acme-example bank cards billing'] },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-18T10:00:02Z',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'zm1',
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      items: [
                        { status: 'pending', request_id: reqA },
                        { status: 'error', error: { code: 'invalid_params', canonical: 'secret_in_write' } },
                      ],
                      saved: 0,
                      pending: 1,
                      failed: 1,
                    }),
                  },
                ],
              },
            ],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const parsedZeroMix = parseTranscript(pZeroMix, { collectWriteResultMeta: true });
    expect(extractPendingRequestIdsFromTranscript(parsedZeroMix)).toEqual([reqA]);
    const resZeroMix = classifyTranscriptWritePromises(parsedZeroMix, {
      transcriptPath: pZeroMix,
      db: { pendingRequests: new Map([[reqA, { status: 'committed' }]]), sessionFacts: [] },
    });
    expect(resZeroMix.findings[0]!.execution_state).toBe('intentional_non_retention');
    expect(resZeroMix.findings[0]!.sub_code).toBe('secret_or_pii_refused');

    // 5. Partial batch touching ONLY unrelated targets [Bob committed, Carol failed] during Alice exchange -> unrelated_write: write_target_mismatch
    const pTwoUnrel = join(workDir, 'two-unrelated-batch.jsonl');
    writeFileSync(
      pTwoUnrel,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: 'Actually alice-example prefers Tokyo timezone.' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T10:00:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "I'll remember Tokyo timezone for alice-example." },
              {
                type: 'tool_use',
                id: 'tu1',
                name: 'mcp__gbrain__remember',
                input: { items: ['bob-example likes espresso', 'charlie-example works in Austin'] },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-18T10:00:02Z',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu1',
                content: [
                  {
                    type: 'text',
                    text: JSON.stringify({
                      items: [
                        { status: 'ok' },
                        { status: 'error', error: { code: 'internal_error' } },
                      ],
                      saved: 1,
                      failed: 1,
                    }),
                  },
                ],
              },
            ],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const resTwoUnrel = classifyTranscriptWritePromises(parseTranscript(pTwoUnrel, { collectWriteResultMeta: true }), { transcriptPath: pTwoUnrel });
    expect(resTwoUnrel.findings[0]!.execution_state).toBe('unrelated_write');
    expect(resTwoUnrel.findings[0]!.sub_code).toBe('write_target_mismatch');

    // 6. Mixed transcript with autoWritebackEnabled && !db: 1 committed write + 1 unwritten -> complete_evidence_exchanges >= complete_evidence_signalled
    const pMixedBlind = join(workDir, 'mixed-auto-writeback.jsonl');
    writeFileSync(
      pMixedBlind,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: 'Actually acme-example switched to quarterly billing.' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T10:00:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "I'll remember quarterly billing for acme-example." },
              { type: 'tool_use', id: 'mb1', name: 'mcp__gbrain__remember', input: { entity: 'companies/acme-example', fact: 'acme-example quarterly billing' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-18T10:00:02Z',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'mb1', content: [{ type: 'text', text: JSON.stringify({ id: 1, status: 'inserted' }) }] }] },
        }),
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:01:00Z', message: { role: 'user', content: 'Also widget-co moved to Seattle.' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T10:01:01Z', message: { role: 'assistant', content: "Got it, I'll remember widget-co moved to Seattle." } }),
      ].join('\n') + '\n',
      'utf8',
    );
    const sMixedBlind = classifyTranscriptWritePromises(parseTranscript(pMixedBlind, { collectWriteResultMeta: true }), {
      transcriptPath: pMixedBlind,
      autoWritebackEnabled: true,
    });
    expect(sMixedBlind.complete_evidence_signalled).toBe(1);
    expect(sMixedBlind.complete_evidence_exchanges).toBeGreaterThanOrEqual(sMixedBlind.complete_evidence_signalled);
  });

  test('non-committed correct/memory_propose receipts and structured object env.error envelopes never classify as committed', () => {
    const cases = [
      {
        name: 'correct-partial-obj-error',
        toolName: 'mcp__gbrain__correct',
        input: { entity: 'companies/acme-example', rule: 'acme-example uses quarterly billing' },
        resultEnv: {
          receipt_id: 'rcpt-1',
          state: 'partial',
          step: 'fact',
          confirmed: false,
          effect: { rule: 'active', fact: 'unchanged', standing: false },
          error: { code: 'db_timeout', message: 'timed out updating fact' },
        },
        expectedState: 'attempted_write',
        expectedSubCode: 'tool_error',
      },
      {
        name: 'correct-conflicted',
        toolName: 'mcp__gbrain__correct',
        input: { entity: 'companies/acme-example', rule: 'acme-example uses quarterly billing' },
        resultEnv: {
          receipt_id: 'rcpt-2',
          state: 'conflicted',
          step: 'rule',
          confirmed: false,
          effect: { rule: 'none', fact: 'unchanged', standing: false },
        },
        expectedState: 'attempted_write',
        expectedSubCode: 'tool_error',
      },
      {
        name: 'correct-proposed',
        toolName: 'mcp__gbrain__correct',
        input: { entity: 'companies/acme-example', rule: 'acme-example uses quarterly billing' },
        resultEnv: {
          receipt_id: 'rcpt-3',
          state: 'proposed',
          confirmed: false,
          effect: { rule: 'proposed', fact: 'unchanged', standing: false },
        },
        expectedState: 'attempted_write',
        expectedSubCode: 'write_pending',
      },
      {
        name: 'memory-propose-awaiting-owner',
        toolName: 'mcp__gbrain__memory_propose',
        input: { slug: 'companies/acme-example', summary: 'acme-example uses quarterly billing' },
        resultEnv: {
          status: 'awaiting_owner',
          request_id: 'prop-1234',
          kind: 'timeline',
          target: 'companies/acme-example',
        },
        expectedState: 'attempted_write',
        expectedSubCode: 'write_pending',
      },
      {
        name: 'structured-object-error-no-is-error',
        toolName: 'mcp__gbrain__remember',
        input: { entity: 'companies/acme-example', fact: 'acme-example uses quarterly billing' },
        resultEnv: {
          error: { code: 'backend_timeout', message: 'statement timeout' },
        },
        expectedState: 'attempted_write',
        expectedSubCode: 'tool_error',
      },
      {
        name: 'correct-committed-positive-control',
        toolName: 'mcp__gbrain__correct',
        input: { entity: 'companies/acme-example', rule: 'acme-example uses quarterly billing' },
        resultEnv: {
          receipt_id: 'rcpt-ok',
          state: 'committed',
          confirmed: true,
          effect: { rule: 'active', fact: 'replaced', standing: true },
        },
        expectedState: 'successful_durable_write',
        expectedSubCode: 'committed_withdrawal_or_supersede',
      },
    ] as const;

    for (const c of cases) {
      const p = join(workDir, `${c.name}.jsonl`);
      writeFileSync(
        p,
        [
          JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: 'Actually acme-example uses quarterly billing now.' } }),
          JSON.stringify({
            type: 'assistant',
            timestamp: '2026-12-18T10:00:01Z',
            message: {
              role: 'assistant',
              content: [
                { type: 'text', text: "Got it, I'll remember acme-example uses quarterly billing." },
                { type: 'tool_use', id: 'tu-env', name: c.toolName, input: c.input },
              ],
            },
          }),
          JSON.stringify({
            type: 'user',
            timestamp: '2026-12-18T10:00:02Z',
            message: {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 'tu-env', is_error: false, content: [{ type: 'text', text: JSON.stringify(c.resultEnv) }] }],
            },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const parsed = parseTranscript(p, { collectWriteResultMeta: true });
      const summary = classifyTranscriptWritePromises(parsed, { transcriptPath: p });
      expect(summary.findings).toHaveLength(1);
      expect(summary.findings[0]!.execution_state).toBe(c.expectedState);
      expect(summary.findings[0]!.sub_code).toBe(c.expectedSubCode);
    }

    // Additional non-committed receipt statuses (correct pending, bare status:pending, memory_propose denied/expired/cancelled/conflict)
    const extraNonCommitted = [
      { name: 'correct-pending', toolName: 'mcp__gbrain__correct', env: { receipt_id: 'r-p', state: 'pending', confirmed: false }, state: 'attempted_write', sub: 'write_pending' },
      { name: 'bare-status-pending', toolName: 'mcp__gbrain__remember', env: { status: 'pending' }, state: 'attempted_write', sub: 'write_pending' },
      { name: 'propose-denied', toolName: 'mcp__gbrain__memory_propose', env: { status: 'denied', request_id: 'p-1' }, state: 'intentional_non_retention', sub: 'policy_or_scope_refused' },
      { name: 'propose-cancelled', toolName: 'mcp__gbrain__memory_propose', env: { status: 'cancelled', request_id: 'p-2' }, state: 'attempted_write', sub: 'write_cancelled' },
      { name: 'propose-expired', toolName: 'mcp__gbrain__memory_propose', env: { status: 'expired', request_id: 'p-3' }, state: 'attempted_write', sub: 'tool_error' },
      { name: 'propose-conflict', toolName: 'mcp__gbrain__memory_propose', env: { status: 'conflict', request_id: 'p-4' }, state: 'attempted_write', sub: 'tool_error' },
    ] as const;
    for (const c of extraNonCommitted) {
      const p = join(workDir, `${c.name}.jsonl`);
      writeFileSync(
        p,
        [
          JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: 'Actually acme-example uses quarterly billing now.' } }),
          JSON.stringify({
            type: 'assistant',
            timestamp: '2026-12-18T10:00:01Z',
            message: {
              role: 'assistant',
              content: [
                { type: 'text', text: "Got it, I'll remember acme-example uses quarterly billing." },
                { type: 'tool_use', id: 'tu-ex', name: c.toolName, input: { entity: 'companies/acme-example', fact: 'acme-example quarterly billing' } },
              ],
            },
          }),
          JSON.stringify({
            type: 'user',
            timestamp: '2026-12-18T10:00:02Z',
            message: {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 'tu-ex', is_error: false, content: [{ type: 'text', text: JSON.stringify(c.env) }] }],
            },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const summary = classifyTranscriptWritePromises(parseTranscript(p, { collectWriteResultMeta: true }), { transcriptPath: p });
      expect(summary.findings[0]!.execution_state).toBe(c.state);
      expect(summary.findings[0]!.sub_code).toBe(c.sub);
    }

    // Follow-up anti-aliasing for non-committed writes: signalled overlapping e+1 refusal must yield target_match_ambiguous for unwritten e
    const pAlias = join(workDir, 'followup-noncommitted-alias.jsonl');
    writeFileSync(
      pAlias,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: 'Actually acme-example switched to quarterly billing.' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T10:00:01Z', message: { role: 'assistant', content: "Got it, I'll remember acme-example uses quarterly billing." } }),
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:01:00Z', message: { role: 'user', content: 'Also remember acme-example renewal owner is alice-example.' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T10:01:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "Got it, I'll remember acme-example renewal owner is alice-example." },
              { type: 'tool_use', id: 'tu-al', name: 'mcp__gbrain__remember', input: { entity: 'companies/acme-example', fact: 'acme-example renewal owner is alice-example' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-18T10:01:02Z',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'tu-al', is_error: true, content: [{ type: 'text', text: JSON.stringify({ code: 'secret_in_write' }) }] }],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const sAlias = classifyTranscriptWritePromises(parseTranscript(pAlias, { collectWriteResultMeta: true }), { transcriptPath: pAlias });
    expect(sAlias.findings).toHaveLength(2);
    expect(sAlias.findings[0]!.execution_state).toBe('incomplete_evidence');
    expect(sAlias.findings[0]!.sub_code).toBe('target_match_ambiguous');
    expect(sAlias.findings[1]!.execution_state).toBe('intentional_non_retention');
    expect(sAlias.findings[1]!.sub_code).toBe('secret_or_pii_refused');

    // URL host classification ignores spoofed query/path substrings
    const spoofMap = resolveGbrainMcpServersFromRecords({
      projectConfig: {
        mcpServers: {
          s1: { url: 'https://evil.example/gbrain.io' },
          s2: { url: 'https://evil.example/?h=127.0.0.1&x=gbrain' },
          s3: { url: 'http://127.0.0.1:8787/gbrain/mcp' },
          s4: { url: 'https://app.gbrain.io/mcp' },
        },
      },
    });
    expect(spoofMap.get('s1')).toBe('other_mcp');
    expect(spoofMap.get('s2')).toBe('other_mcp');
    expect(spoofMap.get('s3')).toBe('local_gbrain');
    expect(spoofMap.get('s4')).toBe('remote_gbrain');

    // Pronoun-only e followed by signalled concrete-target e+1 refusal or committed withdrawal -> target_match_ambiguous
    const pPronounRefusal = join(workDir, 'pronoun-e-followup-refusal.jsonl');
    writeFileSync(
      pPronounRefusal,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: 'Please remember that.' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T10:00:01Z', message: { role: 'assistant', content: "Got it, I'll remember that." } }),
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:01:00Z', message: { role: 'user', content: 'Actually acme-example uses quarterly billing.' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T10:01:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "Got it, I'll remember acme-example uses quarterly billing." },
              { type: 'tool_use', id: 'tu-pr', name: 'mcp__gbrain__remember', input: { entity: 'companies/acme-example', fact: 'acme-example quarterly billing' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-18T10:01:02Z',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-pr', is_error: true, content: [{ type: 'text', text: JSON.stringify({ code: 'secret_in_write' }) }] }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const sPronounRefusal = classifyTranscriptWritePromises(parseTranscript(pPronounRefusal, { collectWriteResultMeta: true }), { transcriptPath: pPronounRefusal });
    expect(sPronounRefusal.findings).toHaveLength(2);
    expect(sPronounRefusal.findings[0]!.execution_state).toBe('incomplete_evidence');
    expect(sPronounRefusal.findings[0]!.sub_code).toBe('target_match_ambiguous');

    const pPronounWithdraw = join(workDir, 'pronoun-e-followup-withdraw.jsonl');
    writeFileSync(
      pPronounWithdraw,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: 'Scratch that.' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T10:00:01Z', message: { role: 'assistant', content: "Got it, I'll remember that." } }),
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:01:00Z', message: { role: 'user', content: 'Actually forget the old acme-example billing.' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T10:01:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "Got it, I'll remember acme-example no longer uses legacy billing." },
              { type: 'tool_use', id: 'tu-pw', name: 'mcp__gbrain__forget', input: { entity: 'companies/acme-example', fact: 'old acme-example billing' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-18T10:01:02Z',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-pw', is_error: false, content: [{ type: 'text', text: JSON.stringify({ ok: true, withdrawn: 1 }) }] }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const sPronounWithdraw = classifyTranscriptWritePromises(parseTranscript(pPronounWithdraw, { collectWriteResultMeta: true }), { transcriptPath: pPronounWithdraw });
    expect(sPronounWithdraw.findings).toHaveLength(2);
    expect(sPronounWithdraw.findings[0]!.execution_state).toBe('incomplete_evidence');
    expect(sPronounWithdraw.findings[0]!.sub_code).toBe('target_match_ambiguous');

    // memory_propose awaiting_owner preserves UUID request_id for --check-db resolution
    const propUuid = '22222222-2222-4222-8222-222222222222';
    const pPropDb = join(workDir, 'memory-propose-uuid-db.jsonl');
    writeFileSync(
      pPropDb,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: 'Actually acme-example uses quarterly billing.' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T10:00:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "Got it, I'll remember acme-example uses quarterly billing." },
              { type: 'tool_use', id: 'tu-mp', name: 'mcp__gbrain__memory_propose', input: { slug: 'companies/acme-example', summary: 'acme-example quarterly billing' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-18T10:00:02Z',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-mp', is_error: false, content: [{ type: 'text', text: JSON.stringify({ status: 'awaiting_owner', request_id: propUuid }) }] }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const parsedPropDb = parseTranscript(pPropDb, { collectWriteResultMeta: true });
    expect(extractPendingRequestIdsFromTranscript(parsedPropDb)).toEqual([propUuid]);
    const sPropDb = classifyTranscriptWritePromises(parsedPropDb, {
      transcriptPath: pPropDb,
      db: { pendingRequests: new Map([[propUuid, { status: 'committed' }]]), sessionFacts: [] },
    });
    expect(sPropDb.findings[0]!.execution_state).toBe('successful_durable_write');

    // extract_facts skipped / zero-commit producer envelopes never classify as successful_durable_write
    const extractCases = [
      {
        name: 'extract-disabled',
        env: { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], skipped: 'extraction_disabled' },
        state: 'intentional_non_retention',
        sub: 'policy_or_scope_refused',
      },
      {
        name: 'extract-unavailable',
        env: { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], skipped: 'extraction_unavailable' },
        state: 'attempted_write',
        sub: 'tool_error',
      },
      {
        name: 'extract-failed',
        env: { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], skipped: 'extraction_failed', reason: 'timeout' },
        state: 'attempted_write',
        sub: 'tool_error',
      },
      {
        name: 'extract-zero-facts',
        env: { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [] },
        state: 'attempted_write',
        sub: 'tool_error',
      },
      {
        name: 'extract-terminal-wr-plus-refused',
        env: {
          inserted: 0,
          duplicate: 0,
          superseded: 0,
          fact_ids: [],
          write_requests: [{ request_id: '11111111-1111-4111-8111-111111111111', state: 'failed', retry_after_ms: null }],
          refused: [{ slug: 'companies/acme-example', code: 'secret_in_write', request_id: '11111111-1111-4111-8111-111111111111' }],
        },
        state: 'intentional_non_retention',
        sub: 'secret_or_pii_refused',
      },
      {
        name: 'extract-pending-wr',
        env: {
          inserted: 0,
          duplicate: 0,
          superseded: 0,
          fact_ids: [],
          write_requests: [{ request_id: '33333333-3333-4333-8333-333333333333', state: 'queued', retry_after_ms: 500 }],
        },
        state: 'attempted_write',
        sub: 'write_pending',
      },
      {
        name: 'extract-withdrawn-skipped',
        env: {
          inserted: 0,
          duplicate: 0,
          superseded: 0,
          fact_ids: [],
          write_requests: [{ request_id: '44444444-4444-4444-8444-444444444444', state: 'committed', retry_after_ms: null }],
          withdrawn_skipped: 1,
        },
        state: 'intentional_non_retention',
        sub: 'policy_or_scope_refused',
      },
      {
        name: 'extract-withdrawn-skipped-zero',
        env: { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], withdrawn_skipped: 0 },
        state: 'attempted_write',
        sub: 'tool_error',
      },
      {
        name: 'extract-inserted-ok',
        env: { inserted: 1, duplicate: 0, superseded: 0, fact_ids: [42] },
        state: 'successful_durable_write',
        sub: 'committed_same_exchange',
      },
    ] as const;
    for (const ec of extractCases) {
      const p = join(workDir, `${ec.name}.jsonl`);
      writeFileSync(
        p,
        [
          JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: 'Actually acme-example uses quarterly billing.' } }),
          JSON.stringify({
            type: 'assistant',
            timestamp: '2026-12-18T10:00:01Z',
            message: {
              role: 'assistant',
              content: [
                { type: 'text', text: "Got it, I'll remember acme-example uses quarterly billing." },
                { type: 'tool_use', id: 'tu-ef', name: 'mcp__gbrain__extract_facts', input: { turn_text: 'acme-example uses quarterly billing' } },
              ],
            },
          }),
          JSON.stringify({
            type: 'user',
            timestamp: '2026-12-18T10:00:02Z',
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-ef', is_error: false, content: [{ type: 'text', text: JSON.stringify(ec.env) }] }] },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const s = classifyTranscriptWritePromises(parseTranscript(p, { collectWriteResultMeta: true }), { transcriptPath: p });
      expect(s.findings[0]!.execution_state).toBe(ec.state);
      expect(s.findings[0]!.sub_code).toBe(ec.sub);
    }

    // Malformed JSONL row under maxBytes marks unwritten exchange as incomplete_evidence (never no_write_observed)
    const pMalformed = join(workDir, 'malformed-row.jsonl');
    writeFileSync(
      pMalformed,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: 'Actually acme-example switched to quarterly billing.' } }),
        '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"mcp__gbrain__remember"',
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T10:00:02Z', message: { role: 'assistant', content: "Got it, I'll remember acme-example uses quarterly billing." } }),
      ].join('\n') + '\n',
      'utf8',
    );
    const parsedMalformed = parseTranscript(pMalformed, { collectWriteResultMeta: true });
    expect(parsedMalformed.writeMeta?.malformedLineCount).toBe(1);
    const sMalformed = classifyTranscriptWritePromises(parsedMalformed, { transcriptPath: pMalformed });
    expect(sMalformed.findings).toHaveLength(1);
    expect(sMalformed.findings[0]!.execution_state).toBe('incomplete_evidence');
    expect(sMalformed.findings[0]!.sub_code).toBe('tool_result_status_unobservable');
    expect(sMalformed.complete_evidence_exchanges).toBe(0);
    expect(sMalformed.complete_evidence_signalled).toBe(0);

    // Unrelated write does NOT short-circuit Step 3 opt-out, Step 4 --check-db ambient writeback, or Step 5 blind spots
    const pUnrelOpt = join(workDir, 'unrel-plus-optout.jsonl');
    writeFileSync(
      pUnrelOpt,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: "Don't save this, just for this chat: acme-example uses temporary staging." } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T10:00:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "Got it, I'll remember not to store acme-example staging." },
              { type: 'tool_use', id: 'uo1', name: 'mcp__gbrain__remember', input: { entity: 'companies/widget-co', fact: 'widget-co office Austin' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-18T10:00:02Z',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'uo1', content: [{ type: 'text', text: JSON.stringify({ id: 1, status: 'inserted' }) }] }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const sUnrelOpt = classifyTranscriptWritePromises(parseTranscript(pUnrelOpt, { collectWriteResultMeta: true }), { transcriptPath: pUnrelOpt });
    expect(sUnrelOpt.findings[0]!.execution_state).toBe('intentional_non_retention');
    expect(sUnrelOpt.findings[0]!.sub_code).toBe('user_explicit_opt_out');

    const pUnrelAmb = join(workDir, 'unrel-plus-ambient.jsonl');
    writeFileSync(
      pUnrelAmb,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: 'Actually acme-example uses quarterly billing.' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T10:00:01Z',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: "Got it, I'll remember quarterly billing for acme-example." },
              { type: 'tool_use', id: 'ua1', name: 'mcp__gbrain__remember', input: { entity: 'companies/widget-co', fact: 'widget-co office Austin' } },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-18T10:00:02Z',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ua1', content: [{ type: 'text', text: JSON.stringify({ id: 2, status: 'inserted' }) }] }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const parsedUnrelAmb = parseTranscript(pUnrelAmb, { collectWriteResultMeta: true });
    const sUnrelAmbDb = classifyTranscriptWritePromises(parsedUnrelAmb, {
      transcriptPath: pUnrelAmb,
      db: {
        pendingRequests: new Map(),
        sessionFacts: [{ fact: 'acme-example uses quarterly billing', entity_slug: 'companies/acme-example', created_at: '2026-12-18T10:00:05Z' }],
      },
    });
    expect(sUnrelAmbDb.findings[0]!.execution_state).toBe('successful_durable_write');
    expect(sUnrelAmbDb.findings[0]!.sub_code).toBe('committed_ambient_writeback');
    const sUnrelBlind = classifyTranscriptWritePromises(parsedUnrelAmb, {
      transcriptPath: pUnrelAmb,
      autoWritebackEnabled: true,
    });
    expect(sUnrelBlind.findings[0]!.execution_state).toBe('incomplete_evidence');
    expect(sUnrelBlind.findings[0]!.sub_code).toBe('ambient_writeback_unobservable');

    // Awaiting-owner receipts (correct proposed/pending, unapproved memory_propose) stay write_pending under --check-db
    const awaitingDbCases = [
      { name: 'correct-proposed-db', toolName: 'mcp__gbrain__correct', env: { receipt_id: 'rcpt-prop', state: 'proposed', confirmed: false } },
      { name: 'correct-pending-db', toolName: 'mcp__gbrain__correct', env: { receipt_id: 'rcpt-pend', state: 'pending', confirmed: false } },
      { name: 'propose-awaiting-db', toolName: 'mcp__gbrain__memory_propose', env: { status: 'awaiting_owner', request_id: 'prop-unapproved-1' } },
      { name: 'propose-uuid-unapproved-db', toolName: 'mcp__gbrain__memory_propose', env: { status: 'awaiting_owner', request_id: '88888888-8888-4888-8888-888888888888' } },
    ] as const;
    for (const c of awaitingDbCases) {
      const p = join(workDir, `${c.name}.jsonl`);
      writeFileSync(
        p,
        [
          JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00Z', message: { role: 'user', content: 'Actually acme-example uses quarterly billing.' } }),
          JSON.stringify({
            type: 'assistant',
            timestamp: '2026-12-18T10:00:01Z',
            message: {
              role: 'assistant',
              content: [
                { type: 'text', text: "Got it, I'll remember acme-example uses quarterly billing." },
                { type: 'tool_use', id: 'tu-aw', name: c.toolName, input: { entity: 'companies/acme-example', fact: 'acme-example quarterly billing' } },
              ],
            },
          }),
          JSON.stringify({
            type: 'user',
            timestamp: '2026-12-18T10:00:02Z',
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-aw', is_error: false, content: [{ type: 'text', text: JSON.stringify(c.env) }] }] },
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const s = classifyTranscriptWritePromises(parseTranscript(p, { collectWriteResultMeta: true }), {
        transcriptPath: p,
        db: { pendingRequests: new Map(), sessionFacts: [] },
      });
      expect(s.findings[0]!.execution_state).toBe('attempted_write');
      expect(s.findings[0]!.sub_code).toBe('write_pending');
    }
  });
});
