/**
 * Offline unit tests for eval/runner/transcript-context-metrics.ts (GST-5402).
 *
 * Covers:
 *   - Residual Context Occupancy (RCO): multi-turn tool residence, gbrain vs other
 *     split, compaction/explicit eviction, provider usage vs structural fallback,
 *     and strict isolation of assistant redacted/empty thinking gaps.
 *   - Explore Sufficiency: subsequent-turn reaction classification
 *     (answered_or_moved_on, queried_again, read_file_or_grep, unresolved),
 *     strict exclusion of same-turn parallel tool calls, and thinking-gap isolation.
 *   - Allocation Efficiency: byte share from grounded citations, matched spans,
 *     and distinctive identifiers, duplicate re-delivery accounting, multi-unit
 *     JSON/text splitting, and refusal to credit error/empty tool responses.
 *   - Multi-dialect parsing, aggregation, deterministic JSON/Markdown formatters,
 *     and CLI execution. $0, zero network.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  TRANSCRIPT_CONTEXT_AGGREGATE_SCHEMA,
  TRANSCRIPT_CONTEXT_METRICS_SCHEMA,
  TranscriptParseError,
  aggregateTranscriptContextMetrics,
  classifyToolCall,
  computeTranscriptContextMetrics,
  defaultTokenCounter,
  estimateTokensCharDiv4,
  formatTranscriptContextMetricsJson,
  formatTranscriptContextMetricsMarkdown,
  parseStreamJsonTranscript,
} from '../../eval/runner/transcript-context-metrics.ts';

function jsonl(...events: unknown[]): string {
  return `${events.map(e => JSON.stringify(e)).join('\n')}\n`;
}

// Deterministic 1-token-per-4-chars counter for exact math assertions where helpful.
const fixedCounter = (s: string) => estimateTokensCharDiv4(s);

describe('transcript-context-metrics: Residual Context Occupancy (RCO)', () => {
  test('computes resident gbrain and non-gbrain tool tokens and provider RCO ratio across turns', () => {
    const gbrainPayload = JSON.stringify({
      results: [
        { slug: 'people/ada-lin', content: 'Ada Lin leads core storage engineering and owns the WAL migration schedule.' },
      ],
    });
    const readPayload = 'export const MAX_RETRIES = 4;\nexport function computeBackoff(attempt: number) { return attempt * 250; }\n';

    const log = jsonl(
      { type: 'system', subtype: 'init', session_id: 'sess-rco-1', model: 'claude-opus-5-5' },
      {
        type: 'user',
        message: { role: 'user', content: 'Who owns the WAL migration and what is MAX_RETRIES?' },
      },
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_1', name: 'mcp__gbrain__query', input: { query: 'WAL migration owner' } }],
          usage: { input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 0, output_tokens: 30 },
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: gbrainPayload }],
        },
      },
      {
        type: 'assistant',
        message: {
          id: 'msg_2',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_2', name: 'Read', input: { file_path: 'src/retry.ts' } }],
          usage: { input_tokens: 150, cache_creation_input_tokens: 50, cache_read_input_tokens: 300, output_tokens: 25 },
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: readPayload }],
        },
      },
      {
        type: 'assistant',
        message: {
          id: 'msg_3',
          role: 'assistant',
          content: [{ type: 'text', text: 'Ada Lin (people/ada-lin) owns the WAL migration, and MAX_RETRIES is 4 in src/retry.ts.' }],
          usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 900, output_tokens: 40 },
        },
      },
    );

    const report = computeTranscriptContextMetrics(log, { tokenCounter: fixedCounter });
    const expectedGbrainTok = fixedCounter(gbrainPayload);
    const expectedReadTok = fixedCounter(readPayload);
    const expectedTotalTok = expectedGbrainTok + expectedReadTok;

    expect(report.schema).toBe(TRANSCRIPT_CONTEXT_METRICS_SCHEMA);
    expect(report.session_id).toBe('sess-rco-1');
    expect(report.model).toBe('claude-opus-5-5');
    expect(report.rco.resident_gbrain_tool_tokens).toBe(expectedGbrainTok);
    expect(report.rco.resident_other_tool_tokens).toBe(expectedReadTok);
    expect(report.rco.resident_tool_tokens).toBe(expectedTotalTok);
    const finalTextTok = fixedCounter('Ada Lin (people/ada-lin) owns the WAL migration, and MAX_RETRIES is 4 in src/retry.ts.');
    const expectedTurnEndCtx = 1000 + finalTextTok;
    expect(report.rco.evicted_tool_tokens).toBe(0);
    expect(report.rco.turn_end_context_tokens).toBe(expectedTurnEndCtx);
    expect(report.rco.context_tokens_source).toBe('provider_usage');
    expect(report.rco.rco_ratio).toBeCloseTo(expectedTotalTok / expectedTurnEndCtx, 5);
    expect(report.rco.gbrain_rco_ratio).toBeCloseTo(expectedGbrainTok / expectedTurnEndCtx, 5);
    expect(report.rco.per_turn).toHaveLength(3);
    expect(report.rco.per_turn[0]!.resident_tool_tokens_entering).toBe(0);
    expect(report.rco.per_turn[0]!.resident_tool_tokens_at_turn_end).toBe(expectedGbrainTok);
    expect(report.rco.per_turn[1]!.resident_tool_tokens_entering).toBe(expectedGbrainTok);
    expect(report.rco.per_turn[1]!.resident_tool_tokens_at_turn_end).toBe(expectedTotalTok);
    expect(report.rco.per_turn[2]!.resident_tool_tokens_at_turn_end).toBe(expectedTotalTok);
  });

  test('strictly isolates redacted_thinking and empty thinking gaps so tool results are never mischarged', () => {
    const toolPayload = JSON.stringify({ slug: 'projects/aurora', content: 'Aurora launches on 2026-09-15.' });
    const hugeRedactedBlob = 'R'.repeat(8000); // 2000 estimated tokens of opaque redacted_thinking

    const log = jsonl(
      { type: 'system', subtype: 'init', session_id: 'sess-thinking-gaps' },
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          role: 'assistant',
          content: [{ type: 'thinking', thinking: '' }],
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          role: 'assistant',
          content: [
            { type: 'redacted_thinking', data: hugeRedactedBlob },
            { type: 'tool_use', id: 'toolu_1', name: 'mcp__gbrain__get_page', input: { slug: 'projects/aurora' } },
          ],
          usage: { input_tokens: 400, output_tokens: 20 },
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: toolPayload }],
        },
      },
      // Standalone redacted_thinking gap between tool_result and substantive answer!
      {
        type: 'assistant',
        message: {
          id: 'msg_gap_1',
          role: 'assistant',
          content: [{ type: 'redacted_thinking', data: hugeRedactedBlob }],
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
      // Standalone empty content gap!
      {
        type: 'assistant',
        message: {
          id: 'msg_gap_2',
          role: 'assistant',
          content: [{ type: 'text', text: '   \n  ' }],
        },
      },
      // Real substantive answer turn (split: thinking frame holds usage, text frame omits usage)
      {
        type: 'assistant',
        message: {
          id: 'msg_2',
          role: 'assistant',
          content: [{ type: 'thinking', thinking: 'Checking launch date for Aurora.' }],
          usage: { input_tokens: 600, output_tokens: 15 },
        },
      },
      {
        type: 'assistant',
        message: {
          id: 'msg_2',
          role: 'assistant',
          content: [{ type: 'text', text: 'Aurora (projects/aurora) launches on 2026-09-15.' }],
        },
      },
      // Trailing zero-usage redacted gap after final turn must NOT clobber turn_end_context_tokens or final answer
      {
        type: 'assistant',
        message: {
          id: 'msg_trailing_gap',
          role: 'assistant',
          content: [{ type: 'redacted_thinking', data: hugeRedactedBlob }],
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
    );

    const report = computeTranscriptContextMetrics(log, { tokenCounter: fixedCounter });
    const expectedToolTokens = fixedCounter(toolPayload);

    expect(report.turns_count).toBe(2);
    expect(report.rco.resident_tool_tokens).toBe(expectedToolTokens);
    expect(report.rco.resident_gbrain_tool_tokens).toBe(expectedToolTokens);
    expect(report.rco.isolated_thinking_gap_events).toBe(5);
    expect(report.rco.isolated_thinking_tokens).toBeGreaterThanOrEqual(6000);
    // Turn-end context uses msg_2's real 600 prompt tokens + visible completion tokens, never clobbered by trailing 0-usage gap or redacted thinking
    const visibleFinalTok = fixedCounter('Aurora (projects/aurora) launches on 2026-09-15.');
    expect(report.rco.turn_end_context_tokens).toBe(600 + visibleFinalTok);
    expect(report.rco.context_tokens_source).toBe('provider_usage');
    // Thinking gap did NOT swallow the answer
    expect(report.allocation_efficiency.final_answer_source).toBe('last_assistant_text');
    expect(report.allocation_efficiency.allocation_efficiency).toBe(1);
    expect(report.explore_sufficiency.counts.answered_or_moved_on).toBe(1);
  });

  test('evicts pre-compaction and explicitly cleared tool results from resident RCO', () => {
    const oldPayload = 'old pre-compaction context payload '.repeat(20);
    const clearedPayload = 'explicitly cleared tool output '.repeat(15);
    const freshPayload = 'fresh post-compaction payload for final answer';

    const log = jsonl(
      {
        type: 'assistant',
        message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'mcp__gbrain__query', input: { query: 'old' } }] },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: oldPayload }] },
      },
      { type: 'system', subtype: 'compact_boundary' },
      {
        type: 'assistant',
        message: { id: 'm2', role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'Read', input: { file_path: 'a.ts' } }] },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: clearedPayload, cleared: true }] },
      },
      {
        type: 'assistant',
        message: { id: 'm3', role: 'assistant', content: [{ type: 'tool_use', id: 't3', name: 'mcp__gbrain__get_page', input: { slug: 'notes/fresh' } }] },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't3', content: freshPayload }] },
      },
      {
        type: 'assistant',
        message: { id: 'm4', role: 'assistant', content: [{ type: 'text', text: 'Done with notes/fresh.' }] },
      },
    );

    const report = computeTranscriptContextMetrics(log, { tokenCounter: fixedCounter });
    expect(report.rco.compaction_events).toBe(1);
    expect(report.rco.resident_tool_tokens).toBe(fixedCounter(freshPayload));
    expect(report.rco.evicted_tool_tokens).toBe(fixedCounter(oldPayload) + fixedCounter(clearedPayload));
    expect(report.rco.total_delivered_tool_tokens).toBe(
      fixedCounter(oldPayload) + fixedCounter(clearedPayload) + fixedCounter(freshPayload),
    );
    expect(report.rco.context_tokens_source).toBe('estimated_from_transcript');
    expect(report.rco.rco_ratio).toBeGreaterThan(0);
    expect(report.rco.rco_ratio!).toBeLessThanOrEqual(1);
  });

  test('ignores child subagent events by default and handles tiktoken special tokens safely', () => {
    const specialPayload = 'contains <|endoftext|> and <|fim_prefix|> tokens safely';
    const subagentPayload = 'subagent private payload '.repeat(40);
    const log = jsonl(
      {
        type: 'assistant',
        message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'mcp__gbrain__query', input: { query: 'special' } }] },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: specialPayload }] },
      },
      {
        type: 'assistant',
        parent_tool_use_id: 'toolu_sub_parent',
        message: { id: 'sub1', role: 'assistant', content: [{ type: 'tool_use', id: 'sub_t1', name: 'Read', input: { file_path: 'x.ts' } }] },
      },
      {
        type: 'user',
        parent_tool_use_id: 'toolu_sub_parent',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'sub_t1', content: subagentPayload }] },
      },
      {
        type: 'assistant',
        message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Handled special token payload.' }] },
      },
    );

    const report = computeTranscriptContextMetrics(log); // uses defaultTokenCounter (@dqbd/tiktoken)
    expect(report.rco.skipped_subagent_events).toBe(2);
    expect(report.rco.resident_tool_tokens).toBe(defaultTokenCounter(specialPayload));
    expect(report.explore_sufficiency.counts.answered_or_moved_on).toBe(1);
  });
});

describe('transcript-context-metrics: Explore Sufficiency', () => {
  test('strictly ignores parallel tool calls in the same assistant turn (single event and split frames)', () => {
    const log = jsonl(
      // Turn 0: gbrain lookup + Read + second gbrain lookup issued in PARALLEL in the same assistant turn
      // (split across two assistant stream-json events with a redacted_thinking gap between them, no intervening user/tool_result)
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 't_gb1', name: 'mcp__gbrain__query', input: { query: 'auth middleware' } },
            { type: 'tool_use', id: 't_read_parallel', name: 'Read', input: { file_path: 'src/auth.ts' } },
          ],
        },
      },
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          role: 'assistant',
          content: [{ type: 'redacted_thinking', data: 'parallel gap' }],
        },
      },
      {
        type: 'assistant',
        message: {
          id: 'msg_1',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't_gb2', name: 'mcp__gbrain__get_page', input: { slug: 'arch/auth' } }],
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't_gb1', content: '{"results":[{"slug":"arch/auth","content":"JWT verification"}]}' },
            { type: 'tool_result', tool_use_id: 't_read_parallel', content: 'export function verifyJwt() {}' },
            { type: 'tool_result', tool_use_id: 't_gb2', content: '{"slug":"arch/auth","content":"Auth uses RS256."}' },
          ],
        },
      },
      // Turn 1: subsequent assistant turn answers directly -> both parallel gbrain lookups are answered_or_moved_on!
      {
        type: 'assistant',
        message: {
          id: 'msg_2',
          role: 'assistant',
          content: [{ type: 'text', text: 'Auth uses RS256 JWT verification per arch/auth.' }],
        },
      },
    );

    const report = computeTranscriptContextMetrics(log, { tokenCounter: fixedCounter });
    expect(report.explore_sufficiency.total_gbrain_lookups).toBe(2);
    expect(report.explore_sufficiency.resolved_lookups).toBe(2);
    expect(report.explore_sufficiency.counts.answered_or_moved_on).toBe(2);
    expect(report.explore_sufficiency.counts.queried_again).toBe(0);
    expect(report.explore_sufficiency.counts.read_file_or_grep).toBe(0);
    expect(report.explore_sufficiency.sufficiency_rate).toBe(1);
    expect(report.explore_sufficiency.ignored_same_turn_parallel_calls).toBe(2);
    expect(report.explore_sufficiency.lookups[0]!.same_turn_parallel_tools).toEqual(['Read', 'mcp__gbrain__get_page']);
  });

  test('classifies queried_again, read_file_or_grep (through thinking gaps), answered_or_moved_on, and unresolved', () => {
    const log = jsonl(
      // Lookup 1 -> followed by another gbrain lookup -> queried_again
      {
        type: 'assistant',
        message: { id: 'm0', role: 'assistant', content: [{ type: 'tool_use', id: 'l1', name: 'mcp__gbrain__query', input: { query: 'deploy' } }] },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'l1', content: '{"results":[{"slug":"ops/deploy","content":"summary"}]}' }] },
      },
      // Lookup 2 -> followed by redacted thinking gap, then Bash rg -> read_file_or_grep
      {
        type: 'assistant',
        message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'l2', name: 'mcp__gbrain__get_page', input: { slug: 'ops/deploy' } }] },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'l2', content: '{"slug":"ops/deploy","content":"see scripts/deploy.sh"}' }] },
      },
      {
        type: 'assistant',
        message: { id: 'gap', role: 'assistant', content: [{ type: 'redacted_thinking', data: 'still checking' }] },
      },
      {
        type: 'assistant',
        message: { id: 'm2', role: 'assistant', content: [{ type: 'tool_use', id: 'sh1', name: 'Bash', input: { command: 'rg "RELEASE_CHANNEL" scripts/' } }] },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'sh1', content: 'scripts/deploy.sh:12:RELEASE_CHANNEL=stable' }] },
      },
      // Lookup 3 -> followed by Edit (moved on to action) -> answered_or_moved_on
      {
        type: 'assistant',
        message: { id: 'm3', role: 'assistant', content: [{ type: 'tool_use', id: 'l3', name: 'recall', input: { query: 'release owner' } }] },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'l3', content: '{"results":[{"slug":"ops/owners","content":"Mateo owns releases"}]}' }] },
      },
      {
        type: 'assistant',
        message: { id: 'm4', role: 'assistant', content: [{ type: 'tool_use', id: 'ed1', name: 'Edit', input: { file_path: 'README.md' } }] },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ed1', content: 'ok' }] },
      },
      // gbrain write tool (put_page) is NOT a retrieval lookup
      {
        type: 'assistant',
        message: { id: 'm5', role: 'assistant', content: [{ type: 'tool_use', id: 'w1', name: 'mcp__gbrain__put_page', input: { slug: 'ops/log' } }] },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'w1', content: '{"ok":true}' }] },
      },
      // Lookup 4 at end with only a trailing empty thinking gap -> unresolved (not answered_or_moved_on!)
      {
        type: 'assistant',
        message: { id: 'm6', role: 'assistant', content: [{ type: 'tool_use', id: 'l4', name: 'mcp__gbrain__search', input: { query: 'rollback' } }] },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'l4', content: '{"results":[]}' }] },
      },
      {
        type: 'assistant',
        message: { id: 'm7_empty', role: 'assistant', content: [{ type: 'thinking', thinking: '' }] },
      },
    );

    const report = computeTranscriptContextMetrics(log, { tokenCounter: fixedCounter });
    expect(report.explore_sufficiency.total_gbrain_lookups).toBe(4);
    expect(report.explore_sufficiency.resolved_lookups).toBe(3);
    expect(report.explore_sufficiency.unresolved_lookups).toBe(1);
    expect(report.explore_sufficiency.counts).toEqual({
      answered_or_moved_on: 1,
      queried_again: 1,
      read_file_or_grep: 1,
      unresolved: 1,
    });
    expect(report.explore_sufficiency.sufficiency_rate).toBeCloseTo(1 / 3, 5);
    expect(report.explore_sufficiency.lookups.map(l => l.reaction)).toEqual([
      'queried_again',
      'read_file_or_grep',
      'answered_or_moved_on',
      'unresolved',
    ]);
  });

  test('classifies mixed subsequent turn (gbrain + Read) as read_file_or_grep with mixed_followup=true', () => {
    const log = jsonl(
      {
        type: 'assistant',
        message: { id: 'm0', role: 'assistant', content: [{ type: 'tool_use', id: 'l1', name: 'mcp__gbrain__query', input: { query: 'x' } }] },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'l1', content: '{"results":[]}' }] },
      },
      {
        type: 'assistant',
        message: {
          id: 'm1',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'l2', name: 'mcp__gbrain__get_page', input: { slug: 'a' } },
            { type: 'tool_use', id: 'r1', name: 'Grep', input: { pattern: 'foo' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'l2', content: '{"slug":"a","content":"alpha"}' },
            { type: 'tool_result', tool_use_id: 'r1', content: 'src/a.ts:1:foo' },
          ],
        },
      },
      {
        type: 'assistant',
        message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
      },
    );

    const report = computeTranscriptContextMetrics(log, { tokenCounter: fixedCounter });
    expect(report.explore_sufficiency.lookups[0]!.reaction).toBe('read_file_or_grep');
    expect(report.explore_sufficiency.lookups[0]!.mixed_followup).toBe(true);
    expect(report.explore_sufficiency.lookups[1]!.reaction).toBe('answered_or_moved_on');
  });
});

describe('transcript-context-metrics: Allocation Efficiency', () => {
  test('measures byte share across citation, matched span, identifier, unused chunks, duplicates, and errors', () => {
    const chunkCited = { slug: 'people/nadia-chen', content: 'Nadia Chen directs infrastructure reliability.' };
    const chunkSpan = { slug: 'notes/q4-migration', content: 'The cluster cutover finishes before Friday midnight Pacific time.' };
    const chunkIdent = { slug: 'code/retry-policy', content: 'Set exponentialBackoffWindowMs to 1500 during drain.' };
    const chunkUnused = { slug: 'notes/catering', content: 'Ordered oat milk, espresso beans, and sparkling water for Tuesday.' };

    const queryResult = JSON.stringify({
      results: [chunkCited, chunkSpan, chunkIdent, chunkUnused],
    });
    // Exact duplicate re-delivery of chunkCited in a later turn (exposes duplicate allocation waste)
    const dupGetPage = JSON.stringify(chunkCited);
    const failedResult = JSON.stringify({ error: 'page not found: people/nadia-chen' });
    const emptyResult = JSON.stringify({ results: [] });

    const log = jsonl(
      {
        type: 'assistant',
        message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'mcp__gbrain__query', input: { query: 'cutover' } }] },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: queryResult }] },
      },
      {
        type: 'assistant',
        message: {
          id: 'm2',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 't2', name: 'mcp__gbrain__get_page', input: { slug: 'people/nadia-chen' } },
            { type: 'tool_use', id: 't3', name: 'mcp__gbrain__get_page', input: { slug: 'people/nadia-chen' } },
            { type: 'tool_use', id: 't4', name: 'mcp__gbrain__search', input: { query: 'missing' } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't2', content: dupGetPage },
            { type: 'tool_result', tool_use_id: 't3', content: failedResult, is_error: true },
            { type: 'tool_result', tool_use_id: 't4', content: emptyResult },
          ],
        },
      },
      {
        type: 'result',
        subtype: 'success',
        result: 'Per people/nadia-chen, the cluster cutover finishes before Friday midnight Pacific time using `exponentialBackoffWindowMs`.',
      },
    );

    const report = computeTranscriptContextMetrics(log, { tokenCounter: fixedCounter });
    const ae = report.allocation_efficiency;

    const bCited = Buffer.byteLength(JSON.stringify(chunkCited), 'utf8');
    const bSpan = Buffer.byteLength(JSON.stringify(chunkSpan), 'utf8');
    const bIdent = Buffer.byteLength(JSON.stringify(chunkIdent), 'utf8');
    const bUnused = Buffer.byteLength(JSON.stringify(chunkUnused), 'utf8');
    const bErr = Buffer.byteLength(failedResult, 'utf8');
    const bEmpty = Buffer.byteLength(emptyResult, 'utf8');

    expect(ae.final_answer_source).toBe('result_event');
    expect(ae.units_total).toBe(7); // 4 query results + 1 dup get_page + 1 error + 1 empty
    expect(ae.units_used).toBe(4); // chunkCited, chunkSpan, chunkIdent, and dup chunkCited
    expect(ae.units_unused).toBe(3); // chunkUnused, failedResult, emptyResult

    expect(ae.units[0]!.match_kind).toBe('citation');
    expect(ae.units[1]!.match_kind).toBe('span');
    expect(ae.units[2]!.match_kind).toBe('identifier');
    expect(ae.units[3]!.match_kind).toBe('none');
    expect(ae.units[4]!.duplicate_of).toBe(ae.units[0]!.unit_key);
    expect(ae.units[5]!.used).toBe(false); // is_error must NOT be credited
    expect(ae.units[6]!.used).toBe(false); // empty results:[] must NOT be credited

    const expectedTotal = bCited + bSpan + bIdent + bUnused + bCited + bErr + bEmpty;
    const expectedUsed = bCited + bSpan + bIdent + bCited;
    const expectedUniqueUsed = bCited + bSpan + bIdent;

    expect(ae.total_delivered_bytes).toBe(expectedTotal);
    expect(ae.used_bytes).toBe(expectedUsed);
    expect(ae.unique_used_bytes).toBe(expectedUniqueUsed);
    expect(ae.duplicate_delivered_bytes).toBe(bCited);
    expect(ae.allocation_efficiency).toBeCloseTo(expectedUsed / expectedTotal, 5);
    expect(ae.unique_allocation_efficiency).toBeCloseTo(expectedUniqueUsed / expectedTotal, 5);
    expect(ae.unique_allocation_efficiency!).toBeLessThan(ae.allocation_efficiency!);
  });

  test('splits multi-file grep output and supports submit_answer + [K] card citations', () => {
    const grepOut = [
      'src/auth/verify.ts:14:export function verifySignature(token: string) {',
      'src/auth/verify.ts:18:  return checkHmacDigest(token);',
      'src/utils/unrelated.ts:9:export const UNRELATED_FLAG = false;',
      'src/utils/unrelated.ts:10:export function noopHelper() { return null; }',
    ].join('\n');

    const log = jsonl(
      {
        type: 'assistant',
        message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'g1', name: 'Grep', input: { pattern: 'verifySignature' } }] },
      },
      {
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'g1', content: grepOut }] },
      },
      {
        type: 'assistant',
        message: {
          id: 'm2',
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'ans1', name: 'submit_answer', input: { answer: 'Signature verification lives in [1] via verifySignature.' } }],
        },
      },
    );

    const report = computeTranscriptContextMetrics(log, { tokenCounter: fixedCounter });
    expect(report.allocation_efficiency.final_answer_source).toBe('submit_answer');
    expect(report.allocation_efficiency.units_total).toBe(2);
    expect(report.allocation_efficiency.units_used).toBe(1);
    expect(report.allocation_efficiency.units[0]!.unit_id).toBe('src/auth/verify.ts');
    expect(report.allocation_efficiency.units[0]!.used).toBe(true);
    expect(report.allocation_efficiency.units[1]!.unit_id).toBe('src/utils/unrelated.ts');
    expect(report.allocation_efficiency.units[1]!.used).toBe(false);
  });
});

describe('transcript-context-metrics: Dialects, Aggregation, Formatters & CLI', () => {
  test('parses agent-runtime stream-json dialect and handles malformed lines cleanly', () => {
    const raw = [
      'not valid json at all',
      JSON.stringify({ type: 'message', message_type: 'reasoning_message', reasoning: 'Thinking privately' }),
      JSON.stringify({ type: 'message', message_type: 'tool_call_message', tool_call: { tool_call_id: 'c1', name: 'query', arguments: '{"q":"budget"}' } }),
      JSON.stringify({ type: 'message', message_type: 'tool_return_message', tool_call_id: 'c1', status: 'success', tool_return: '{"results":[{"slug":"fin/plan","content":"Quarterly roadmap approved."}]}' }),
      JSON.stringify({ type: 'message', message_type: 'assistant_message', content: 'See fin/plan: quarterly roadmap approved.' }),
      JSON.stringify({ type: 'result', subtype: 'success', result: 'See fin/plan: quarterly roadmap approved.' }),
    ].join('\n');

    expect(() => parseStreamJsonTranscript(raw, { strict: true })).toThrow(TranscriptParseError);

    const report = computeTranscriptContextMetrics(raw, { tokenCounter: fixedCounter });
    expect(report.malformed_lines).toBe(1);
    expect(report.rco.isolated_thinking_gap_events).toBe(1);
    expect(report.explore_sufficiency.counts.answered_or_moved_on).toBe(1);
    expect(report.allocation_efficiency.allocation_efficiency).toBe(1);
  });

  test('classifies gbrain CLI, MCP, and honest bash commands accurately', () => {
    expect(classifyToolCall('mcp__gbrain__query')).toBe('gbrain_lookup');
    expect(classifyToolCall('mcp__gbrain__put_page')).toBe('gbrain_write');
    expect(classifyToolCall('Bash', { command: 'rg "gbrain" src/' })).toBe('read_file_or_grep');
    expect(classifyToolCall('Bash', { command: 'gbrain query "roadmap"' })).toBe('gbrain_lookup');
    expect(classifyToolCall('Bash', { command: 'bun test test/eval/foo.test.ts' })).toBe('other');
  });

  test('produces byte-identical deterministic JSON and Markdown for single and aggregated runs + CLI', () => {
    const tA = computeTranscriptContextMetrics(
      jsonl(
        { type: 'assistant', message: { id: 'a1', role: 'assistant', content: [{ type: 'tool_use', id: 'u1', name: 'mcp__gbrain__query', input: { query: 'a' } }] } },
        { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u1', content: '{"results":[{"slug":"doc/a","content":"Alpha detail"}]}' }] } },
        { type: 'assistant', message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'From doc/a.' }], usage: { input_tokens: 200, output_tokens: 10 } } },
      ),
      { transcriptId: 'run-a', tokenCounter: fixedCounter },
    );
    const tB = computeTranscriptContextMetrics(
      jsonl(
        { type: 'assistant', message: { id: 'b1', role: 'assistant', content: [{ type: 'tool_use', id: 'u2', name: 'mcp__gbrain__query', input: { query: 'b' } }] } },
        { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u2', content: '{"results":[{"slug":"doc/b","content":"Beta detail"}]}' }] } },
        { type: 'assistant', message: { id: 'b2', role: 'assistant', content: [{ type: 'tool_use', id: 'u3', name: 'Read', input: { file_path: 'b.ts' } }], usage: { input_tokens: 250, output_tokens: 10 } } },
        { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u3', content: 'const beta = 2;' }] } },
        { type: 'assistant', message: { id: 'b3', role: 'assistant', content: [{ type: 'text', text: 'Unrelated answer.' }], usage: { input_tokens: 300, output_tokens: 10 } } },
      ),
      { transcriptId: 'run-b', tokenCounter: fixedCounter },
    );

    const agg1 = aggregateTranscriptContextMetrics([tA, tB]);
    const agg2 = aggregateTranscriptContextMetrics([tB, tA]);
    expect(agg1.schema).toBe(TRANSCRIPT_CONTEXT_AGGREGATE_SCHEMA);
    expect(formatTranscriptContextMetricsJson(agg1)).toBe(formatTranscriptContextMetricsJson(agg2));
    expect(formatTranscriptContextMetricsMarkdown(agg1)).toBe(formatTranscriptContextMetricsMarkdown(agg2));

    const mdSingle = formatTranscriptContextMetricsMarkdown(tA);
    expect(mdSingle).toContain('Residual Context Occupancy (RCO)');
    expect(mdSingle).toContain('Explore Sufficiency');
    expect(mdSingle).toContain('Allocation Efficiency');

    // Verify CLI works end-to-end on a temp file
    const dir = mkdtempSync(join(tmpdir(), 'tcm-cli-'));
    try {
      const f = join(dir, 'sample.jsonl');
      writeFileSync(
        f,
        jsonl(
          { type: 'assistant', message: { id: 'c1', role: 'assistant', content: [{ type: 'tool_use', id: 'tc1', name: 'mcp__gbrain__query', input: { query: 'k' } }] } },
          { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc1', content: '{"results":[{"slug":"kb/k","content":"Key detail"}]}' }] } },
          { type: 'assistant', message: { id: 'c2', role: 'assistant', content: [{ type: 'text', text: 'From kb/k.' }], usage: { input_tokens: 100, output_tokens: 5 } } },
        ),
      );
      const res = spawnSync('bun', ['eval/runner/transcript-context-metrics.ts', '--input', f, '--format', 'json'], {
        encoding: 'utf8',
      });
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.schema).toBe(TRANSCRIPT_CONTEXT_METRICS_SCHEMA);
      expect(parsed.explore_sufficiency.sufficiency_rate).toBe(1);

      // CLI exits non-zero on unrecognized/empty transcript input
      const emptyFile = join(dir, 'empty.jsonl');
      writeFileSync(emptyFile, '{"foo":"bar"}\n');
      const emptyRes = spawnSync('bun', ['eval/runner/transcript-context-metrics.ts', '--input', emptyFile], {
        encoding: 'utf8',
      });
      expect(emptyRes.status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Pass-1 regressions: non-gbrain MCP isolation, message-id grouping, JSON wrappers, Codex, submit_answer.sources, usage_statistics, clear preservation, historical RCO, compaction boundary, [K] precision', () => {
    // 1. Non-gbrain MCP tools must NOT be classified as gbrain; claude_ai_GBrain MUST be
    expect(classifyToolCall('mcp__exa__search', {})).toBe('other');
    expect(classifyToolCall('mcp__docs__search', {})).toBe('other');
    expect(classifyToolCall('mcp__fetch__fetch', {})).toBe('other');
    expect(classifyToolCall('mcp__postgres__query', {})).toBe('other');
    expect(classifyToolCall('mcp__notes__remember', {})).toBe('other');
    expect(classifyToolCall('mcp__claude_ai_GBrain__get_skill', {})).toBe('gbrain_lookup');
    expect(classifyToolCall('mcp__files__read_file', {})).toBe('read_file_or_grep');

    // 2. Interleaved tool_result between split frames of the same assistant message.id stays one turn
    const interleavedLog = jsonl(
      { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu_a', name: 'mcp__gbrain__query', input: { q: 'a' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_a', content: '{"results":[{"slug":"doc/a","content":"Alpha"}]}' }] } },
      { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu_b', name: 'Read', input: { file_path: 'a.ts' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_b', content: 'export const a = 1;' }] } },
      { type: 'assistant', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Done with doc/a.' }], usage: { input_tokens: 200, output_tokens: 10 } } },
    );
    const interleaved = computeTranscriptContextMetrics(interleavedLog, { tokenCounter: fixedCounter });
    expect(interleaved.turns_count).toBe(2);
    expect(interleaved.explore_sufficiency.counts.answered_or_moved_on).toBe(1);
    expect(interleaved.explore_sufficiency.counts.read_file_or_grep).toBe(0);
    expect(interleaved.explore_sufficiency.ignored_same_turn_parallel_calls).toBe(1);

    // 3. Compact trailing-newline and pretty-printed { messages: [...] } JSON wrappers decode cleanly
    const wrapperObj = {
      messages: [
        { role: 'user', content: 'Who owns WAL?' },
        { role: 'assistant', id: 'w1', content: [{ type: 'tool_use', id: 'wt1', name: 'mcp__gbrain__get_page', input: { slug: 'people/ada' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'wt1', content: '{"slug":"people/ada","content":"Ada owns WAL."}' }] },
        { role: 'assistant', id: 'w2', content: [{ type: 'text', text: 'Ada owns WAL (people/ada).' }] },
      ],
    };
    const compactWithNewline = computeTranscriptContextMetrics(`${JSON.stringify(wrapperObj)}\n`, { tokenCounter: fixedCounter });
    const prettyPrinted = computeTranscriptContextMetrics(JSON.stringify(wrapperObj, null, 2), { tokenCounter: fixedCounter });
    expect(compactWithNewline.turns_count).toBe(2);
    expect(prettyPrinted.turns_count).toBe(2);
    expect(compactWithNewline.explore_sufficiency.sufficiency_rate).toBe(1);
    expect(prettyPrinted.allocation_efficiency.allocation_efficiency).toBe(1);

    // 4. Token counter provenance and RCO ratio basis
    expect(compactWithNewline.token_counter).toBe('custom');
    expect(compactWithNewline.rco.rco_ratio_basis).toBe('same_tokenizer_estimated');
    expect(interleaved.rco.rco_ratio_basis).toBe('cross_tokenizer_approx');

    // 5. Later [tool result cleared] preserves original bytes for Allocation Efficiency and pre-clear RCO
    const bigPayload = JSON.stringify({ slug: 'docs/wal', content: 'WAL checkpoint interval is 30 seconds. ' + 'x'.repeat(900) });
    const clearedLog = jsonl(
      { type: 'assistant', message: { id: 'c1', role: 'assistant', content: [{ type: 'tool_use', id: 'ct1', name: 'mcp__gbrain__get_page', input: { slug: 'docs/wal' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ct1', content: bigPayload }] } },
      { type: 'assistant', message: { id: 'c2', role: 'assistant', content: [{ type: 'text', text: 'Checked docs/wal.' }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ct1', content: '[tool result cleared]' }] } },
      { type: 'assistant', message: { id: 'c3', role: 'assistant', content: [{ type: 'text', text: 'WAL interval from docs/wal is 30 seconds.' }] } },
    );
    const clearedReport = computeTranscriptContextMetrics(clearedLog, { tokenCounter: fixedCounter });
    expect(clearedReport.allocation_efficiency.total_delivered_bytes).toBeGreaterThan(900);
    expect(clearedReport.allocation_efficiency.used_bytes).toBeGreaterThan(900);
    expect(clearedReport.rco.resident_tool_tokens).toBe(0);
    expect(clearedReport.rco.evicted_tool_tokens).toBe(fixedCounter(bigPayload));
    expect(clearedReport.rco.per_turn[0]!.resident_tool_tokens_at_turn_end).toBe(fixedCounter(bigPayload));
    expect(clearedReport.rco.per_turn[2]!.resident_tool_tokens_at_turn_end).toBe(0);

    // 6. submit_answer.sources and structured fields ground Allocation Efficiency
    const submitSourcesLog = jsonl(
      { type: 'assistant', message: { id: 's1', role: 'assistant', content: [{ type: 'tool_use', id: 'st1', name: 'mcp__gbrain__get_page', input: { slug: 'staff/lead' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'st1', content: '{"slug":"staff/lead","content":"Lead engineer profile."}' }] } },
      { type: 'assistant', message: { id: 's2', role: 'assistant', content: [{ type: 'tool_use', id: 'st2', name: 'submit_answer', input: { answer: 'Ada', fields: { team: 'Core' }, sources: ['staff/lead'] } }] } },
    );
    const submitRes = computeTranscriptContextMetrics(submitSourcesLog, { tokenCounter: fixedCounter });
    expect(submitRes.allocation_efficiency.final_answer_source).toBe('submit_answer');
    expect(submitRes.allocation_efficiency.allocation_efficiency).toBe(1);

    // 7. Agent-runtime per-step usage_statistics attaches provider usage while skipping cumulative multi-step totals
    const runtimeUsageLog = jsonl(
      { type: 'message', message_type: 'tool_call_message', id: 'r1', tool_call: { tool_call_id: 'rt1', name: 'mcp__gbrain__get_page', arguments: '{"slug":"kb/x"}' } },
      { type: 'message', message_type: 'tool_return_message', tool_call_id: 'rt1', tool_return: '{"slug":"kb/x","content":"Fact X."}' },
      { type: 'message', message_type: 'assistant_message', id: 'r2', content: 'Answer from kb/x.' },
      { type: 'message', message_type: 'usage_statistics', prompt_tokens: 450, completion_tokens: 12, step_count: 1 },
      { type: 'message', message_type: 'usage_statistics', prompt_tokens: 99999, completion_tokens: 500, step_count: 4 },
    );
    const runtimeUsage = computeTranscriptContextMetrics(runtimeUsageLog, { tokenCounter: fixedCounter });
    expect(runtimeUsage.rco.context_tokens_source).toBe('provider_usage');
    expect(runtimeUsage.rco.turn_end_context_tokens).toBe(450 + fixedCounter('Answer from kb/x.'));

    // 8. Historical per-turn RCO is invariant to future user prompts
    const baseTurns = [
      { type: 'user', message: { role: 'user', content: 'Short question.' } },
      { type: 'assistant', message: { id: 'h1', role: 'assistant', content: [{ type: 'tool_use', id: 'ht1', name: 'mcp__gbrain__get_page', input: { slug: 'p/1' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ht1', content: '{"slug":"p/1","content":"Payload one."}' }] } },
    ];
    const withoutFuture = computeTranscriptContextMetrics(jsonl(...baseTurns), { tokenCounter: fixedCounter });
    const withFuture = computeTranscriptContextMetrics(
      jsonl(
        ...baseTurns,
        { type: 'user', message: { role: 'user', content: 'Huge later follow-up prompt '.repeat(200) } },
        { type: 'assistant', message: { id: 'h2', role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
      ),
      { tokenCounter: fixedCounter },
    );
    expect(withFuture.rco.per_turn[0]!.rco_ratio).toBe(withoutFuture.rco.per_turn[0]!.rco_ratio);

    // 9. Turn-end context accounts for visible completion length (long answer > short answer at same prompt_tokens)
    const shortAns = computeTranscriptContextMetrics(
      jsonl({ type: 'assistant', message: { id: 'v1', role: 'assistant', content: [{ type: 'text', text: 'Yes.' }], usage: { input_tokens: 500, output_tokens: 2 } } }),
      { tokenCounter: fixedCounter },
    );
    const longAns = computeTranscriptContextMetrics(
      jsonl({ type: 'assistant', message: { id: 'v2', role: 'assistant', content: [{ type: 'text', text: 'Detailed explanation '.repeat(80) }], usage: { input_tokens: 500, output_tokens: 400 } } }),
      { tokenCounter: fixedCounter },
    );
    expect(longAns.rco.turn_end_context_tokens).toBeGreaterThan(shortAns.rco.turn_end_context_tokens);

    // 10. Explore Sufficiency never crosses compaction boundary; [1] does not overcount unrelated multi-result card #1
    const compactedLog = jsonl(
      { type: 'assistant', message: { id: 'k1', role: 'assistant', content: [{ type: 'tool_use', id: 'kt1', name: 'mcp__gbrain__query', input: { q: 'x' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'kt1', content: '{"results":[{"slug":"a/1","content":"system config data"}]}' }] } },
      { type: 'system', subtype: 'compact_boundary' },
      { type: 'assistant', message: { id: 'k2', role: 'assistant', content: [{ type: 'tool_use', id: 'kt2', name: 'mcp__gbrain__query', input: { q: 'y' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'kt2', content: '{"results":[{"slug":"b/1","content":"system nebula orbital telemetry"}]}' }] } },
      { type: 'assistant', message: { id: 'k3', role: 'assistant', content: [{ type: 'text', text: 'Per [1], the nebula orbital telemetry is nominal.' }] } },
    );
    const compacted = computeTranscriptContextMetrics(compactedLog, { tokenCounter: fixedCounter });
    expect(compacted.explore_sufficiency.counts.unresolved).toBe(1);
    expect(compacted.explore_sufficiency.counts.answered_or_moved_on).toBe(1);
    expect(compacted.explore_sufficiency.counts.queried_again).toBe(0);
    const usedIds = compacted.allocation_efficiency.units.filter(u => u.used).map(u => u.unit_id);
    expect(usedIds).toEqual(['b/1']);

    // 11. Codex exec --json dialect parses command_execution, mcp_tool_call, reasoning, agent_message, turn.completed
    const codexLog = jsonl(
      { type: 'thread.started', thread_id: 'codex-thr-1' },
      { type: 'item.completed', item: { type: 'reasoning', text: 'Need to look up architecture.' } },
      { type: 'item.completed', item: { id: 'm1', type: 'mcp_tool_call', server: 'gbrain', tool: 'get_page', arguments: { slug: 'arch/core' }, result: { content: [{ type: 'text', text: '{"slug":"arch/core","content":"Core uses WAL."}' }] } } },
      { type: 'item.completed', item: { id: 'a1', type: 'agent_message', text: 'Architecture in arch/core uses WAL.' } },
      { type: 'turn.completed', usage: { input_tokens: 300, cached_input_tokens: 100, output_tokens: 20 } },
    );
    const codexRes = computeTranscriptContextMetrics(codexLog, { tokenCounter: fixedCounter });
    expect(codexRes.session_id).toBe('codex-thr-1');
    expect(codexRes.rco.isolated_thinking_gap_events).toBe(1);
    expect(codexRes.explore_sufficiency.counts.answered_or_moved_on).toBe(1);
    expect(codexRes.allocation_efficiency.allocation_efficiency).toBe(1);
    expect(codexRes.rco.context_tokens_source).toBe('provider_usage');
    // Codex cached_input_tokens is a subset of input_tokens (never double-counted: 300 + visible answer, NOT 400 + visible answer)
    expect(codexRes.rco.turn_end_context_tokens).toBe(300 + fixedCounter('Architecture in arch/core uses WAL.'));
  });

  test('Pass-2 regressions: Codex parallel item.started, OpenAI Responses assistant message, provider RCO later user prompt, idempotent double clear, plain-text duplicate fingerprinting, Anthropic mcp_tool_use server_name', () => {
    // 1. Two Codex lookups starting before either completes stay in ONE parallel turn (not lookup -> queried_again)
    const codexParallel = jsonl(
      { type: 'thread.started', thread_id: 'codex-par' },
      { type: 'item.started', item: { id: 'm1', type: 'mcp_tool_call', server: 'gbrain', tool: 'get_page', arguments: { slug: 'a/1' } } },
      { type: 'item.started', item: { id: 'm2', type: 'mcp_tool_call', server: 'gbrain', tool: 'get_page', arguments: { slug: 'a/2' } } },
      { type: 'item.completed', item: { id: 'm1', type: 'mcp_tool_call', server: 'gbrain', tool: 'get_page', arguments: { slug: 'a/1' }, result: { content: [{ type: 'text', text: '{"slug":"a/1","content":"A1"}' }] } } },
      { type: 'item.completed', item: { id: 'm2', type: 'mcp_tool_call', server: 'gbrain', tool: 'get_page', arguments: { slug: 'a/2' }, result: { content: [{ type: 'text', text: '{"slug":"a/2","content":"A2"}' }] } } },
      { type: 'item.completed', item: { id: 'ans1', type: 'agent_message', text: 'Combined a/1 and a/2.' } },
    );
    const parRes = computeTranscriptContextMetrics(codexParallel, { tokenCounter: fixedCounter });
    expect(parRes.turns_count).toBe(2);
    expect(parRes.explore_sufficiency.counts.answered_or_moved_on).toBe(2);
    expect(parRes.explore_sufficiency.counts.queried_again).toBe(0);

    // 2. OpenAI Responses { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }
    const responsesLog = jsonl(
      { type: 'function_call', call_id: 'fc1', name: 'mcp__gbrain__get_page', arguments: '{"slug":"kb/resp"}' },
      { type: 'function_call_output', call_id: 'fc1', output: '{"slug":"kb/resp","content":"Responses native answer."}' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'From kb/resp: Responses native answer.' }] },
    );
    const respRes = computeTranscriptContextMetrics(responsesLog, { tokenCounter: fixedCounter });
    expect(respRes.allocation_efficiency.final_answer_source).toBe('last_assistant_text');
    expect(respRes.allocation_efficiency.allocation_efficiency).toBe(1);
    expect(respRes.explore_sufficiency.counts.answered_or_moved_on).toBe(1);

    // 3. Provider-usage RCO includes user prompts arriving after the last usage snapshot
    const charCounter = (s: string) => s.length;
    const laterUserLog = jsonl(
      { type: 'assistant', message: { id: 'u1', role: 'assistant', content: [{ type: 'text', text: 'A' }], usage: { input_tokens: 100, output_tokens: 1 } } },
      { type: 'user', message: { role: 'user', content: 'X'.repeat(1000) } },
      { type: 'assistant', message: { id: 'u2', role: 'assistant', content: [{ type: 'text', text: 'B' }] } },
    );
    const laterUserRes = computeTranscriptContextMetrics(laterUserLog, { tokenCounter: charCounter });
    expect(laterUserRes.rco.turn_end_context_tokens).toBe(1102);

    // 4. Repeated [tool result cleared] markers are idempotent and preserve delivered bytes + pre-clear RCO
    const payload = JSON.stringify({ slug: 'docs/idem', content: 'Idempotent payload ' + 'z'.repeat(400) });
    const doubleClearLog = jsonl(
      { type: 'assistant', message: { id: 'd1', role: 'assistant', content: [{ type: 'tool_use', id: 'dt1', name: 'mcp__gbrain__get_page', input: { slug: 'docs/idem' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'dt1', content: payload }] } },
      { type: 'assistant', message: { id: 'd2', role: 'assistant', content: [{ type: 'text', text: 'Read docs/idem.' }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'dt1', content: '[tool result cleared]' }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'dt1', content: '[tool result cleared]' }] } },
      { type: 'assistant', message: { id: 'd3', role: 'assistant', content: [{ type: 'text', text: 'Final answer citing docs/idem.' }] } },
    );
    const dcRes = computeTranscriptContextMetrics(doubleClearLog, { tokenCounter: fixedCounter });
    expect(dcRes.allocation_efficiency.total_delivered_bytes).toBeGreaterThan(400);
    expect(dcRes.rco.evicted_tool_tokens).toBe(fixedCounter(payload));
    expect(dcRes.rco.per_turn[0]!.resident_tool_tokens_at_turn_end).toBe(fixedCounter(payload));

    // 5. Plain-text duplicate responses without slug/path are deduplicated cleanly
    const plainBody = 'Repeated search hit without a slug field.';
    const dupPlainLog = jsonl(
      { type: 'assistant', message: { id: 'p1', role: 'assistant', content: [{ type: 'tool_use', id: 'pt1', name: 'mcp__gbrain__search', input: { q: 'hit' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'pt1', content: plainBody }] } },
      { type: 'assistant', message: { id: 'p2', role: 'assistant', content: [{ type: 'tool_use', id: 'pt2', name: 'mcp__gbrain__search', input: { q: 'hit' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'pt2', content: plainBody }] } },
      { type: 'assistant', message: { id: 'p3', role: 'assistant', content: [{ type: 'text', text: plainBody }] } },
    );
    const dupPlain = computeTranscriptContextMetrics(dupPlainLog, { tokenCounter: fixedCounter });
    expect(dupPlain.allocation_efficiency.duplicate_delivered_bytes).toBe(Buffer.byteLength(plainBody, 'utf8'));

    // 6. Anthropic mcp_tool_use preserves server_name namespace
    const mcpBlockLog = jsonl(
      { type: 'assistant', message: { id: 'mb1', role: 'assistant', content: [{ type: 'mcp_tool_use', id: 'mbt1', server_name: 'gbrain', name: 'get_skill', input: { name: 'deploy' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'mbt1', content: '{"slug":"skills/deploy","content":"Deploy instructions."}' }] } },
      { type: 'assistant', message: { id: 'mb2', role: 'assistant', content: [{ type: 'text', text: 'See skills/deploy.' }] } },
    );
    const mcpBlock = computeTranscriptContextMetrics(mcpBlockLog, { tokenCounter: fixedCounter });
    expect(mcpBlock.explore_sufficiency.total_gbrain_lookups).toBe(1);
    expect(mcpBlock.explore_sufficiency.counts.answered_or_moved_on).toBe(1);
  });

  test('Pass-3 regressions: Anthropic mcp_tool_result blocks, nested bash -lc gbrain classification, terminal result_event_text explore sufficiency, post-snapshot eviction deduction, strict wrapper error propagation, and cached visible_tokens consistency', () => {
    const fixedCounter = (s: string) => Math.ceil(s.length / 4);

    // 10. Anthropic native mcp_tool_use + mcp_tool_result inside assistant message content
    const mcpResultBody = JSON.stringify({
      slug: 'docs/native-mcp',
      content: 'Native connector architecture uses mcp_tool_use and mcp_tool_result blocks.',
    });
    const nativeMcpLog = jsonl(
      {
        type: 'assistant',
        message: {
          id: 'nm1',
          role: 'assistant',
          content: [
            { type: 'mcp_tool_use', id: 'mcptu_1', server_name: 'gbrain', name: 'get_page', input: { slug: 'docs/native-mcp' } },
            { type: 'mcp_tool_result', tool_use_id: 'mcptu_1', content: [{ type: 'text', text: mcpResultBody }] },
          ],
          usage: { input_tokens: 1000, output_tokens: 40 },
        },
      },
      {
        type: 'assistant',
        message: {
          id: 'nm2',
          role: 'assistant',
          content: [{ type: 'text', text: 'Per docs/native-mcp, native connectors use mcp_tool_use and mcp_tool_result.' }],
          usage: { input_tokens: 1300, output_tokens: 30 },
        },
      },
    );
    const nativeMcpRes = computeTranscriptContextMetrics(nativeMcpLog, { tokenCounter: fixedCounter });
    expect(nativeMcpRes.rco.resident_gbrain_tool_tokens).toBe(fixedCounter(mcpResultBody));
    expect(nativeMcpRes.allocation_efficiency.total_delivered_bytes).toBe(Buffer.byteLength(mcpResultBody, 'utf8'));
    expect(nativeMcpRes.allocation_efficiency.used_bytes).toBe(Buffer.byteLength(mcpResultBody, 'utf8'));
    expect(nativeMcpRes.explore_sufficiency.total_gbrain_lookups).toBe(1);
    expect(nativeMcpRes.explore_sufficiency.counts.answered_or_moved_on).toBe(1);

    // 10b. Single-message Anthropic native connector response [mcp_tool_use, mcp_tool_result, text]
    const singleMsgMcpLog = jsonl({
      type: 'assistant',
      message: {
        id: 'sm1',
        role: 'assistant',
        content: [
          { type: 'mcp_tool_use', id: 'mcptu_single', server_name: 'gbrain', name: 'get_page', input: { slug: 'docs/native-mcp' } },
          { type: 'mcp_tool_result', tool_use_id: 'mcptu_single', content: [{ type: 'text', text: mcpResultBody }] },
          { type: 'text', text: 'Answered inline citing docs/native-mcp.' },
        ],
      },
    });
    const singleMsgMcp = computeTranscriptContextMetrics(singleMsgMcpLog, { tokenCounter: fixedCounter });
    expect(singleMsgMcp.explore_sufficiency.total_gbrain_lookups).toBe(1);
    expect(singleMsgMcp.explore_sufficiency.counts.answered_or_moved_on).toBe(1);
    expect(singleMsgMcp.allocation_efficiency.used_bytes).toBe(Buffer.byteLength(mcpResultBody, 'utf8'));

    // 11. Nested login shell wrappers (`bash -lc "gbrain query ..."`, Codex argv arrays) classify as gbrain_lookup / gbrain_write
    expect(classifyToolCall('Bash', { command: 'bash -lc "gbrain query billing"' })).toBe('gbrain_lookup');
    expect(classifyToolCall('Bash', { command: ['zsh', '-lc', 'gbrain put docs/new'] })).toBe('gbrain_write');
    expect(classifyToolCall('Bash', { command: ['sh', '-c', 'rg billing src/'] })).toBe('read_file_or_grep');

    const codexWrappedLog = jsonl(
      { type: 'thread.started', thread_id: 'cx_wrap' },
      { type: 'item.started', item: { id: 'cw1', type: 'command_execution', command: ['bash', '-lc', 'gbrain query billing'] } },
      { type: 'item.completed', item: { id: 'cw1', type: 'command_execution', command: ['bash', '-lc', 'gbrain query billing'], aggregated_output: '{"slug":"docs/billing","content":"Billing lives in ledger.ts."}' } },
      { type: 'item.completed', item: { id: 'cw2', type: 'agent_message', text: 'Per docs/billing, billing lives in ledger.ts.' } },
    );
    const codexWrapped = computeTranscriptContextMetrics(codexWrappedLog, { tokenCounter: fixedCounter });
    expect(codexWrapped.explore_sufficiency.total_gbrain_lookups).toBe(1);
    expect(codexWrapped.explore_sufficiency.counts.answered_or_moved_on).toBe(1);
    expect(codexWrapped.rco.resident_gbrain_tool_tokens).toBeGreaterThan(0);

    // 12. Terminal result_event_text counts final lookup as answered_or_moved_on (not unresolved)
    const terminalResultLog = jsonl(
      { type: 'assistant', message: { id: 'tr1', role: 'assistant', content: [{ type: 'tool_use', id: 'trt1', name: 'mcp__gbrain__query', input: { q: 'deploy' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'trt1', content: '{"slug":"ops/deploy","content":"Run bun run deploy."}' }] } },
      { type: 'result', subtype: 'success', result: 'Deploy using bun run deploy (ops/deploy).' },
    );
    const termRes = computeTranscriptContextMetrics(terminalResultLog, { tokenCounter: fixedCounter });
    expect(termRes.explore_sufficiency.total_gbrain_lookups).toBe(1);
    expect(termRes.explore_sufficiency.counts.answered_or_moved_on).toBe(1);
    expect(termRes.explore_sufficiency.counts.unresolved).toBe(0);

    // 13. Post-snapshot explicit eviction deducts cleared tool tokens from provider turn_end_context_tokens
    const hugePayload = 'X'.repeat(4000); // 1000 tokens under fixedCounter
    const postEvictLog = jsonl(
      { type: 'assistant', message: { id: 'pe1', role: 'assistant', content: [{ type: 'tool_use', id: 'pet1', name: 'mcp__gbrain__get_page', input: { slug: 'docs/huge' } }], usage: { input_tokens: 500, output_tokens: 20 } } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'pet1', content: hugePayload }] } },
      { type: 'assistant', message: { id: 'pe2', role: 'assistant', content: [{ type: 'text', text: 'Read huge page.' }], usage: { input_tokens: 1600, output_tokens: 20 } } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'pet1', content: '[tool result cleared]' }] } },
    );
    const postEvict = computeTranscriptContextMetrics(postEvictLog, { tokenCounter: fixedCounter });
    expect(postEvict.rco.resident_tool_tokens).toBe(0);
    expect(postEvict.rco.evicted_tool_tokens).toBe(1000);
    expect(postEvict.rco.turn_end_context_tokens).toBeLessThan(800);
    expect(postEvict.rco.per_turn[1]!.turn_context_tokens).toBeLessThan(800);

    // 14a. Strict mode propagates TranscriptParseError on malformed wrapper object (does not silently swallow)
    const badWrapper = JSON.stringify({ events: [{ type: 'assistant' }, 'not-an-object'] });
    expect(() => parseStreamJsonTranscript(badWrapper, { strict: true })).toThrow(TranscriptParseError);

    // 14b. Custom tokenCounter supplied at parse time is reused by computeTranscriptContextMetrics via cached visible_tokens
    const customCounter = (s: string) => s.length * 2;
    const customLog = jsonl(
      { type: 'user', message: { role: 'user', content: 'hello' } },
      { type: 'assistant', message: { id: 'c1', role: 'assistant', content: [{ type: 'text', text: 'world!' }] } },
    );
    const parsedCustom = parseStreamJsonTranscript(customLog, { tokenCounter: customCounter });
    expect(parsedCustom.turns[0]!.visible_tokens).toBe(customCounter('world!'));
    const metricsFromParsed = computeTranscriptContextMetrics(parsedCustom);
    expect(metricsFromParsed.rco.turn_end_context_tokens).toBe(customCounter('hello') + customCounter('world!'));
  });
});
