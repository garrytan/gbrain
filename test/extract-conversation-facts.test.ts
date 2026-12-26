/**
 * Tests for `gbrain extract-conversation-facts` — deterministic parsing,
 * segmenting, rendering, checkpoint encoding, and core wiring contracts.
 *
 * Hermetic via __setChatTransportForTests + __setEmbedTransportForTests
 * stubs so the suite stays offline. Real-LLM extraction quality is the
 * job of test/eval/conversation-extraction-quality.eval.ts (env-gated).
 *
 * Test-isolation invariants (per CLAUDE.md R3+R4):
 *   - One PGLite engine per file, created in beforeAll, disposed in afterAll
 *   - Per-test state reset via TRUNCATE inside beforeEach (canonical pattern)
 */

import { describe, expect, test, beforeAll, afterAll, beforeEach } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withEnv } from './helpers/with-env.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  __setChatTransportForTests,
  __setEmbedTransportForTests,
  configureGateway,
  resetGateway,
  type ChatResult,
} from '../src/core/ai/gateway.ts';
import {
  parseConversationMessages,
  splitIntoSegments,
  renderSegmentForExtraction,
  runExtractConversationFactsCore,
  extractConversationFactsFingerprint,
  encodeCheckpointEntry,
  decodeCheckpointEntry,
  DEFAULT_SEGMENT_GAP_MINUTES,
  DEFAULT_SEGMENT_MAX_MESSAGES,
  SEGMENT_TEXT_CHAR_LIMIT,
  MAX_PAGE_BODY_BYTES,
  MAX_PAGE_SEGMENT_GAP_MINUTES,
  TERMINAL_AUDIT_SOURCE,
  NON_EXTRACTABLE_AUDIT_SOURCE,
  PER_SEGMENT_SOURCE_PREFIX,
  ALLOWED_TYPES,
  pageTypesForAllowed,
  ALLOWED_TYPE_ALIASES,
} from '../src/commands/extract-conversation-facts.ts';
import { _resetLlmCacheForTests } from '../src/core/conversation-parser/llm-base.ts';
import { BudgetExhausted } from '../src/core/budget/budget-tracker.ts';
import { loadOpCheckpoint } from '../src/core/op-checkpoint.ts';
import { runIngestFacts } from '../src/core/transcripts/ingest-facts.ts';
import { runTranscripts } from '../src/commands/transcripts.ts';
import { makeExtractConversationFactsHandler } from '../src/core/minions/handlers/extract-conversation-facts.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { SLOT_TAG_SYSTEM } from '../src/core/facts/slot-tagging.ts';

// ---------------------------------------------------------------------------
// pageTypesForAllowed — logical→concrete page-type expansion.
// ---------------------------------------------------------------------------

describe('pageTypesForAllowed', () => {
  test('expands slack to canonical + granular collector types', () => {
    expect(pageTypesForAllowed(['slack'])).toEqual(['slack', 'slack-dm-day', 'slack-thread']);
  });

  test('expands email to canonical + granular collector types', () => {
    expect(pageTypesForAllowed(['email'])).toEqual(['email', 'email-digest']);
  });

  test('canonical-only types pass through unchanged', () => {
    expect(pageTypesForAllowed(['meeting'])).toEqual(['meeting']);
    expect(pageTypesForAllowed(['conversation'])).toEqual(['conversation']);
  });

  test('canonical name is always first so consolidated brains keep working', () => {
    expect(pageTypesForAllowed(['slack'])[0]).toBe('slack');
    expect(pageTypesForAllowed(['email'])[0]).toBe('email');
  });

  test('multiple logical types flatten and de-duplicate', () => {
    const got = pageTypesForAllowed(['slack', 'email', 'meeting']);
    expect(got).toEqual(['slack', 'slack-dm-day', 'slack-thread', 'email', 'email-digest', 'meeting']);
    // no duplicates
    expect(new Set(got).size).toBe(got.length);
  });

  test('every ALLOWED_TYPE_ALIASES entry lists its canonical name first', () => {
    for (const [canonical, concretes] of Object.entries(ALLOWED_TYPE_ALIASES)) {
      expect(concretes[0]).toBe(canonical);
    }
  });

  test('empty input yields empty output', () => {
    expect(pageTypesForAllowed([])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Fixture helpers.
// ---------------------------------------------------------------------------

function fmt(name: string, date: string, time: string, body: string): string {
  return `**${name}** (${date} ${time}): ${body}`;
}

// ---------------------------------------------------------------------------
// parseConversationMessages — PR's 5 cases verbatim.
// ---------------------------------------------------------------------------

describe('parseConversationMessages', () => {
  test('parses a single message line', () => {
    const msgs = parseConversationMessages(fmt('Alice Example', '2024-03-15', '6:07 PM', 'hello'));
    expect(msgs).toHaveLength(1);
    expect(msgs[0].speaker).toBe('Alice Example');
    expect(msgs[0].text).toBe('hello');
    expect(msgs[0].timestamp).toMatch(/^2024-03-15T18:07:00Z$/);
  });

  test('handles AM/PM and midnight/noon', () => {
    const body = [
      fmt('Bob Demo', '2024-03-15', '12:00 AM', 'midnight'),
      fmt('Bob Demo', '2024-03-15', '12:30 PM', 'noon'),
    ].join('\n');
    const msgs = parseConversationMessages(body);
    expect(msgs[0].timestamp).toBe('2024-03-15T00:00:00Z');
    expect(msgs[1].timestamp).toBe('2024-03-15T12:30:00Z');
  });

  test('treats unmatched lines as continuations of the prior message', () => {
    const body = [
      fmt('Alice Example', '2024-03-15', '9:00 AM', 'first line'),
      'still part of the first message',
      fmt('Bob Demo', '2024-03-15', '9:01 AM', 'separate message'),
    ].join('\n');
    const msgs = parseConversationMessages(body);
    expect(msgs).toHaveLength(2);
    expect(msgs[0].text).toBe('first line\nstill part of the first message');
    expect(msgs[1].text).toBe('separate message');
  });

  test('ignores leading orphan lines (no anchor message yet)', () => {
    const body = ['orphan one', 'orphan two', fmt('Alice Example', '2024-03-15', '9:00 AM', 'real')].join('\n');
    const msgs = parseConversationMessages(body);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].text).toBe('real');
  });

  test('empty body returns empty array', () => {
    expect(parseConversationMessages('')).toEqual([]);
  });
});

test('conversation-facts allowlist includes native iMessage page types (#2756)', () => {
  expect(ALLOWED_TYPES).toContain('imessage');
  expect(ALLOWED_TYPES).toContain('imessage-daily');
});

test('the conversation-facts allowlist is exactly six types and cannot be changed at run time', () => {
  expect([...ALLOWED_TYPES]).toEqual(['conversation', 'meeting', 'slack', 'email', 'imessage', 'imessage-daily']);
  expect(() => (ALLOWED_TYPES as unknown as string[]).push('sms')).toThrow();
  expect(ALLOWED_TYPES).toHaveLength(6);
});

test('parses a markdown-heading turn body (## User / ## Assistant)', () => {
  const body = [
    '## User',
    'What is the capital of France?',
    '## Assistant',
    'The capital of France is Paris.',
    'It is also its largest city.',
  ].join('\n');
  const msgs = parseConversationMessages(body, { fallbackDate: '2026-08-11' });
  expect(msgs).toHaveLength(2);
  expect(msgs[0].speaker).toBe('User');
  expect(msgs[0].text).toBe('What is the capital of France?');
  expect(msgs[1].speaker).toBe('Assistant');
  expect(msgs[1].text).toBe(
    'The capital of France is Paris.\nIt is also its largest city.',
  );
});

// ---------------------------------------------------------------------------
// splitIntoSegments — PR's 5 cases verbatim plus tuning regression.
// ---------------------------------------------------------------------------

describe('splitIntoSegments', () => {
  test('cuts on time gap larger than gapMinutes', () => {
    const msgs = parseConversationMessages([
      fmt('Alice Example', '2024-03-15', '9:00 AM', 'a'),
      fmt('Bob Demo', '2024-03-15', '9:05 AM', 'b'),
      // Gap of 90 minutes > default 30 → new segment.
      fmt('Alice Example', '2024-03-15', '10:35 AM', 'c'),
      fmt('Bob Demo', '2024-03-15', '10:36 AM', 'd'),
    ].join('\n'));
    const segs = splitIntoSegments(msgs);
    expect(segs).toHaveLength(2);
    expect(segs[0].messages).toHaveLength(2);
    expect(segs[1].messages).toHaveLength(2);
  });

  test('cuts when segment reaches maxMessages cap', () => {
    const lines: string[] = [];
    for (let i = 0; i < 7; i++) {
      const mm = String(i).padStart(2, '0');
      lines.push(fmt('Alice Example', '2024-03-15', `9:${mm} AM`, `msg ${i}`));
    }
    const msgs = parseConversationMessages(lines.join('\n'));
    const segs = splitIntoSegments(msgs, { maxMessages: 3 });
    // 7 messages / 3 per segment → 2 full + 1 leftover (dropped: <2 messages).
    expect(segs.length).toBeGreaterThanOrEqual(2);
    for (const s of segs) expect(s.messages.length).toBeLessThanOrEqual(3);
  });

  test('drops segments shorter than the minimum', () => {
    const msgs = parseConversationMessages(
      fmt('Alice Example', '2024-03-15', '9:00 AM', 'only one'),
    );
    expect(splitIntoSegments(msgs)).toHaveLength(0);
  });

  test('participants array preserves first-seen order', () => {
    const msgs = parseConversationMessages([
      fmt('Bob Demo', '2024-03-15', '9:00 AM', 'b1'),
      fmt('Alice Example', '2024-03-15', '9:05 AM', 'a1'),
      fmt('Bob Demo', '2024-03-15', '9:06 AM', 'b2'),
    ].join('\n'));
    const segs = splitIntoSegments(msgs);
    expect(segs[0].participants).toEqual(['Bob Demo', 'Alice Example']);
  });

  test('sinceIso filters out messages older than the watermark', () => {
    const msgs = parseConversationMessages([
      fmt('Alice Example', '2024-03-15', '9:00 AM', 'old'),
      fmt('Bob Demo', '2024-03-15', '9:05 AM', 'old'),
      fmt('Alice Example', '2024-03-16', '9:00 AM', 'new'),
      fmt('Bob Demo', '2024-03-16', '9:05 AM', 'new'),
    ].join('\n'));
    const segs = splitIntoSegments(msgs, { sinceIso: '2024-03-15T23:00:00Z' });
    expect(segs).toHaveLength(1);
    expect(segs[0].startIso).toBe('2024-03-16T09:00:00Z');
  });

  test('tuned defaults: 30/30 (Eng-v2 T5)', () => {
    expect(DEFAULT_SEGMENT_GAP_MINUTES).toBe(30);
    expect(DEFAULT_SEGMENT_MAX_MESSAGES).toBe(30);
    expect(SEGMENT_TEXT_CHAR_LIMIT).toBe(6500);
  });
});

// ---------------------------------------------------------------------------
// renderSegmentForExtraction.
// ---------------------------------------------------------------------------

describe('renderSegmentForExtraction', () => {
  test('prepends topical/temporal context header', () => {
    const msgs = parseConversationMessages([
      fmt('Alice Example', '2024-03-15', '9:00 AM', 'hello'),
      fmt('Bob Demo', '2024-03-15', '9:05 AM', 'hi back'),
    ].join('\n'));
    const seg = splitIntoSegments(msgs)[0];
    const text = renderSegmentForExtraction('imessage: Alice Example', seg);
    expect(text).toContain('Page: imessage: Alice Example');
    expect(text).toContain('Conversation between Alice Example and Bob Demo');
    expect(text).toContain('2024-03-15T09:00:00Z');
    expect(text).toContain('2024-03-15T09:05:00Z');
  });

  test('truncates oversize segments but keeps the header intact', () => {
    const big = Array.from({ length: 500 }, (_, i) => {
      const mm = String(i % 60).padStart(2, '0');
      const hh = String(9 + Math.floor(i / 60)).padStart(2, '0');
      return `**Alice Example** (2024-03-15 ${hh}:${mm} AM): ${'x'.repeat(50)}`;
    }).join('\n');
    const msgs = parseConversationMessages(big);
    const seg = splitIntoSegments(msgs, { maxMessages: 500 })[0];
    const text = renderSegmentForExtraction('big-page', seg);
    expect(text.length).toBeLessThanOrEqual(SEGMENT_TEXT_CHAR_LIMIT + 32);
    expect(text.startsWith('Page: big-page')).toBe(true);
    expect(text).toContain('Conversation between');
  });
});

// ---------------------------------------------------------------------------
// Fingerprint + checkpoint encoding.
// ---------------------------------------------------------------------------

describe('extractConversationFactsFingerprint (Eng-v2 A3)', () => {
  test('same sourceId yields same fingerprint', () => {
    expect(extractConversationFactsFingerprint({ sourceId: 'default' }))
      .toBe(extractConversationFactsFingerprint({ sourceId: 'default' }));
  });

  test('different sourceId yields different fingerprint', () => {
    expect(extractConversationFactsFingerprint({ sourceId: 'a' }))
      .not.toBe(extractConversationFactsFingerprint({ sourceId: 'b' }));
  });
});

describe('checkpoint entry encoding', () => {
  test('round-trips sourceId | slug | iso', () => {
    const entry = encodeCheckpointEntry('default', 'conversations/imessage/alice-example', '2024-03-16T08:05:00Z');
    const decoded = decodeCheckpointEntry(entry);
    expect(decoded).toEqual({
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      endIso: '2024-03-16T08:05:00Z',
    });
  });

  test('decodes null for malformed entries', () => {
    expect(decodeCheckpointEntry('no-pipes-here')).toBeNull();
    expect(decodeCheckpointEntry('only-one|pipe')).toBeNull();
  });

  test('slug with forward slashes survives encoding (no pipe collision)', () => {
    const entry = encodeCheckpointEntry('src-a', 'conversations/group/2024/march/team-x', '2024-03-16T08:05:00Z');
    const decoded = decodeCheckpointEntry(entry);
    expect(decoded?.slug).toBe('conversations/group/2024/march/team-x');
  });
});

// ---------------------------------------------------------------------------
// runExtractConversationFactsCore — engine-wired contract tests.
// ---------------------------------------------------------------------------

const SAMPLE_BODY = [
  fmt('Alice Example', '2024-03-15', '9:00 AM', 'Hi, I just signed the offer letter for Acme Corp.'),
  fmt('Bob Demo', '2024-03-15', '9:01 AM', "Congrats! What's the title?"),
  fmt('Alice Example', '2024-03-15', '9:02 AM', 'Staff engineer on the platform team.'),
  fmt('Bob Demo', '2024-03-15', '9:03 AM', 'Nice.'),
  // Big time gap → new segment.
  fmt('Alice Example', '2024-03-16', '8:00 AM', 'Update: I started at Acme Corp this morning.'),
  fmt('Bob Demo', '2024-03-16', '8:05 AM', 'Day one! How is it?'),
].join('\n');

describe('runExtractConversationFactsCore', () => {
  let engine: PGLiteEngine;
  let repoDir: string;
  let chatFailure: Error | null = null;
  let chatHook: (() => Promise<void>) | null = null;
  let mainChatCalls = 0;
  let chatStopReason: ChatResult['stopReason'] = 'end';
  let chatTextOverride: string | null = null;
  let chatMalformedOnCall: number | null = null;
  let embeddedTexts: string[] = [];
  let fallbackCalls = 0;
  let fallbackContents: string[] = [];
  let fallbackControlError: Error | null = null;
  let fallbackOnCall: (() => void) | null = null;
  let fallbackSingleMessage = false;
  let fallbackUsage = { input_tokens: 100, output_tokens: 50 };

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    repoDir = mkdtempSync(join(tmpdir(), 'gbrain-convo-facts-'));

    // Deterministic chat-transport stub. Records calls + returns one
    // fact per turn. Real-LLM extraction quality is the eval suite's job.
    let callIndex = 0;
    __setChatTransportForTests(async (opts): Promise<ChatResult> => {
      if (String(opts.system).includes('You parse messages out of a chat-log body')) {
        fallbackCalls++;
        const content = String(opts.messages[0]?.content ?? '');
        fallbackContents.push(content);
        fallbackOnCall?.();
        if (fallbackControlError) throw fallbackControlError;
        const messages = content.includes('chunk-line-200')
          ? [
              { speaker: 'Tail Alpha', timestamp: '2026-06-02T10:00:00Z', text: 'tail first' },
              { speaker: 'Tail Beta', timestamp: '2026-06-02T10:05:00Z', text: 'tail second' },
            ]
          : content.includes('chunk-line-000')
            ? [
                { speaker: 'Head Alpha', timestamp: '2026-06-02T09:00:00Z', text: 'head first' },
                { speaker: 'Head Beta', timestamp: '2026-06-02T09:05:00Z', text: 'head second' },
              ]
            : content.includes('chunk-line-080')
              ? []
              : [
                { speaker: 'Alpha Example', timestamp: '2026-06-02T09:00:00Z', text: 'first' },
                { speaker: 'Beta Example', timestamp: '2026-06-02T09:05:00Z', text: 'second' },
              ];
        return {
          text: JSON.stringify(fallbackSingleMessage ? messages.slice(0, 1) : messages),
          blocks: [],
          stopReason: 'end',
          usage: {
            input_tokens: fallbackUsage.input_tokens,
            output_tokens: fallbackUsage.output_tokens,
            cache_read_tokens: 0,
            cache_creation_tokens: 0,
          },
          model: opts.model!,
          providerId: 'stub',
        };
      }
      // GBRA-574: the stub's company gets a name key, so each window also makes a slot-tagging call; it tags nothing.
      if (opts.system === SLOT_TAG_SYSTEM) {
        return { text: '{"slots":[]}', blocks: [], stopReason: 'end', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
          model: 'stub:stub', providerId: 'stub' };
      }
      mainChatCalls++;
      if (chatFailure) throw chatFailure;
      const hook = chatHook;
      chatHook = null;
      if (hook) await hook();
      callIndex++;
      const malformedCall = chatMalformedOnCall !== null &&
        (mainChatCalls === chatMalformedOnCall || mainChatCalls === chatMalformedOnCall + 1);
      return {
        text: malformedCall ? JSON.stringify({ facts: [{ fact: 123, kind: 'fact' }] }) : chatTextOverride ?? JSON.stringify({
          facts: [{
            fact: `synthetic fact #${callIndex}`,
            kind: 'event',
            entity: 'companies/acme-corp',
            confidence: 1.0,
            notability: 'high',
          }],
        }),
        blocks: [],
        stopReason: chatStopReason,
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
        },
        model: 'stub:stub',
        providerId: 'stub',
      };
    });

    // Deterministic embedding stub.
    __setEmbedTransportForTests(
      (async ({ values }: { values: string[] }) => {
        embeddedTexts.push(...values);
        return { embeddings: values.map(() => Array.from({ length: 1536 }, () => 0.1)) };
      }) as never,
    );
  });

  afterAll(async () => {
    __setChatTransportForTests(null);
    __setEmbedTransportForTests(null);
    resetGateway();
    await engine.disconnect();
    rmSync(repoDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    chatFailure = null;
    chatHook = null;
    mainChatCalls = 0;
    chatStopReason = 'end';
    chatTextOverride = null;
    chatMalformedOnCall = null;
    embeddedTexts = [];
    fallbackCalls = 0;
    fallbackContents = [];
    fallbackControlError = null;
    fallbackOnCall = null;
    fallbackSingleMessage = false;
    fallbackUsage = { input_tokens: 100, output_tokens: 50 };
    _resetLlmCacheForTests();
    // Clean state per test. Use executeRaw because PGLite uses different
    // truncation semantics than the canonical reset helper.
    await engine.executeRaw(`DELETE FROM facts WHERE source LIKE 'cli:extract-conversation-facts%'`);
    await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op = 'extract-conversation-facts'`);
    await engine.executeRaw(`DELETE FROM extract_rollup_7d`);
    await engine.executeRaw(`DELETE FROM conversation_parser_llm_cache`);
    await engine.executeRaw(`DELETE FROM pages WHERE slug LIKE 'conversations/%' OR slug LIKE 'people/alice%'`);
    // Set facts.extraction_enabled=true so kill-switch doesn't refuse.
    await engine.setConfig('facts.extraction_enabled', 'true');
    await engine.unsetConfig('facts.default_visibility');
    await engine.setConfig('conversation_parser.llm_fallback_enabled', 'false');
    await engine.setConfig('sync.repo_path', repoDir);
    // Seed test pages.
    await engine.putPage('conversations/imessage/alice-example', {
      type: 'conversation',
      title: 'iMessage: Alice Example',
      compiled_truth: SAMPLE_BODY,
      timeline: '',
      frontmatter: {},
    });
    await engine.putPage('conversations/imessage/native-example', {
      type: 'imessage',
      title: 'Native iMessage export',
      compiled_truth: SAMPLE_BODY,
      timeline: '',
      frontmatter: {},
    });
    await engine.putPage('conversations/novel-format-example', {
      type: 'conversation',
      title: 'Novel chat export',
      compiled_truth: [
        'Alpha Example ~~ 09:00 ~~ first',
        'Beta Example ~~ 09:05 ~~ second',
      ].join('\n'),
      timeline: '',
      frontmatter: { date: '2026-06-02' },
    });
    await engine.putPage('conversations/long-novel-format-example', {
      type: 'conversation',
      title: 'Long novel chat export',
      compiled_truth: Array.from(
        { length: 205 },
        (_, i) => `opaque chunk-line-${String(i).padStart(3, '0')}`,
      ).join('\n'),
      timeline: '',
      frontmatter: { date: '2026-06-02' },
    });
    await engine.putPage('people/alice-example', {
      type: 'person',
      title: 'Alice Example',
      compiled_truth: 'Profile content for Alice Example.',
      timeline: '',
      frontmatter: {},
    });
    const rawDir = join(repoDir, 'meetings/raw-speaker-example.raw');
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(
      join(rawDir, 'transcript.txt'),
      [
        'Speaker A: We finally shipped the parser fix.',
        'Speaker B: Good. Now rerun extraction.',
        'Speaker A: I also turned the fallback flag on.',
        'Speaker B: Perfect.',
      ].join('\n'),
      'utf8',
    );
    await engine.putPage('meetings/raw-speaker-example', {
      type: 'meeting',
      title: 'Raw speaker transcript example',
      compiled_truth: [
        '## Executive Summary',
        '- This is a polished meeting note, not the transcript.',
      ].join('\n'),
      timeline: '',
      frontmatter: {
        date: '2026-06-01',
        raw_transcript: 'meetings/raw-speaker-example.raw/transcript.txt',
      },
    });
  });

  test('dry-run reports segmentation without writing facts', async () => {
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      dryRun: true,
      sleepMs: 0,
    });
    expect(result.pages_considered).toBe(1);
    expect(result.pages_processed).toBe(1);
    expect(result.facts_inserted).toBe(0);
    expect(result.segments_processed).toBeGreaterThanOrEqual(1);
  });

  test('#5918 a page\'s conversation_segment_gap_minutes frontmatter sets its segmentation gap', async () => {
    // Four messages, 40 minutes apart in the middle: the 30-minute default
    // splits them in two; the page's own 60-minute gap keeps one segment.
    const body = [
      fmt('Alice Example', '2024-05-01', '9:00 AM', 'Kickoff for the widget-co pilot.'),
      fmt('Bob Demo', '2024-05-01', '9:05 AM', 'I will draft the plan.'),
      fmt('Alice Example', '2024-05-01', '9:45 AM', 'Plan received, looks good.'),
      fmt('Bob Demo', '2024-05-01', '9:50 AM', 'Shipping it Friday.'),
    ].join('\n');
    const put = (slug: string, frontmatter: Record<string, unknown>) => engine.putPage(slug, {
      type: 'conversation', title: 'Custom gap', compiled_truth: body, timeline: '', frontmatter,
    });
    const segmentsFor = async (slug: string, sinceIso?: string) => (await runExtractConversationFactsCore(engine, {
      sourceId: 'default', slug, dryRun: true, sleepMs: 0, ...(sinceIso ? { sinceIso } : {}),
    })).segments_processed;

    await put('conversations/custom-gap', { conversation_segment_gap_minutes: 60 });
    expect(await segmentsFor('conversations/custom-gap')).toBe(1);
    expect(await segmentsFor('conversations/custom-gap', '2024-05-01T08:00:00Z')).toBe(1);
    await put('conversations/default-gap', {});
    expect(await segmentsFor('conversations/default-gap')).toBe(2);

    const warnings: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: (c: string) => boolean }).write = (c: string) => { warnings.push(String(c)); return true; };
    try {
      for (const bad of [0, -5, 1.5, '60', MAX_PAGE_SEGMENT_GAP_MINUTES + 1]) {
        warnings.length = 0;
        await put('conversations/bad-gap', { conversation_segment_gap_minutes: bad });
        expect(await segmentsFor('conversations/bad-gap')).toBe(2);
        const warning = warnings.find(w => w.includes('conversation_segment_gap_minutes'));
        expect(warning).toContain(`ignoring frontmatter conversation_segment_gap_minutes=${JSON.stringify(bad)}`);
        expect(warning).toContain(`a whole number of minutes from 1 to ${MAX_PAGE_SEGMENT_GAP_MINUTES}`);
        expect(warning).toContain('rerun gbrain extract-conversation-facts --slug conversations/bad-gap');
      }
    } finally {
      (process.stderr as unknown as { write: unknown }).write = origWrite;
    }
  });

  test('#5364 speaker objects preserve provenance and isolate same-slug sources', async () => {
    const slug = 'conversations/speaker-object-example';
    const body = "{'source': 'microphone', 'attribution': 'me'}: hello\n{'source': 'speaker', 'name': 'alice-example', 'attribution': 'them'}: hi";
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('speaker-other', 'speaker-other') ON CONFLICT DO NOTHING`);
    for (const sourceId of ['default', 'speaker-other']) {
      await engine.putPage(slug, { type: 'meeting', title: 'Speaker object example', compiled_truth: body, timeline: '', frontmatter: { date: '2026-06-02' } }, { sourceId });
    }
    const turns: string[] = [];
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default', slug, sleepMs: 0,
      extractor: async input => {
        turns.push(input.turnText);
        return [{ fact: 'alice-example said hi', kind: 'event', confidence: 1, entity_slug: null, source: 'test', context: input.turnText }];
      },
    });
    expect(result.pages_processed).toBe(1);
    expect(result.facts_inserted).toBe(1);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toContain('me (2026-06-02T00:00:00Z): hello');
    expect(turns[0]).toContain('alice-example (2026-06-02T00:00:00Z): hi');
    expect(turns[0]).not.toContain('them (');
    const rows = await engine.executeRaw<{ source_id: string; source_markdown_slug: string; source_session: string; context: string }>(
      `SELECT source_id, source_markdown_slug, source_session, context FROM facts WHERE source_markdown_slug = $1 AND source = $2`, [slug, PER_SEGMENT_SOURCE_PREFIX],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source_id: 'default', source_markdown_slug: slug, source_session: `${PER_SEGMENT_SOURCE_PREFIX}:${slug}`, context: turns[0] });
    expect(mainChatCalls).toBe(0);
    expect(fallbackCalls).toBe(0);
    const replay = await runExtractConversationFactsCore(engine, { sourceId: 'default', slug, sleepMs: 0 });
    expect(replay.pages_skipped_completed).toBe(1);
    expect(replay.pages_skipped).toBe(0);
    const other = await runExtractConversationFactsCore(engine, { sourceId: 'speaker-other', slug, dryRun: true, sleepMs: 0 });
    expect(other.pages_processed).toBe(1);
    expect(other.pages_skipped_completed).toBe(0);
  });

  test('#5364 dry-run on recognized turns never invokes extraction or changes durable state', async () => {
    await engine.setConfig('conversation_parser.llm_fallback_enabled', 'true');
    const before = await engine.executeRaw(`SELECT (SELECT count(*) FROM facts) AS facts, (SELECT count(*) FROM op_checkpoints) AS checkpoints, (SELECT count(*) FROM pages) AS pages, (SELECT count(*) FROM extract_rollup_7d) AS rollups`);
    let calls = 0;
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default', slug: 'conversations/imessage/alice-example', dryRun: true, sleepMs: 0,
      extractor: async () => { calls++; return []; },
    });
    expect(result.pages_processed).toBe(1);
    expect(result.segments_processed).toBeGreaterThan(0);
    expect(calls).toBe(0);
    expect(mainChatCalls).toBe(0);
    expect(fallbackCalls).toBe(0);
    expect(embeddedTexts).toEqual([]);
    expect(await engine.executeRaw(`SELECT (SELECT count(*) FROM facts) AS facts, (SELECT count(*) FROM op_checkpoints) AS checkpoints, (SELECT count(*) FROM pages) AS pages, (SELECT count(*) FROM extract_rollup_7d) AS rollups`)).toEqual(before);
  });

  test('#5364 skip reasons are additive subsets and no-match remains retryable', async () => {
    const singleton = 'conversations/single-speaker-object-example';
    await engine.putPage(singleton, { type: 'conversation', title: 'Single turn', compiled_truth: fmt('Alice Example', '2024-03-15', '9:00 AM', 'hello'), timeline: '', frontmatter: {} });
    const slugs = ['conversations/novel-format-example', singleton, 'people/alice-example'];
    for (const dryRun of [true, false]) {
      const result = await runExtractConversationFactsCore(engine, { sourceId: 'default', slugs, dryRun, sleepMs: 0 });
      expect(result).toMatchObject({ pages_skipped: 3, pages_skipped_unparsed: 1, pages_skipped_type_mismatch: 1, pages_skipped_insufficient_turns: 1, pages_skipped_since: 0, pages_marked_non_extractable: dryRun ? 0 : 1 });
    }
    const retry = await runExtractConversationFactsCore(engine, { sourceId: 'default', slugs, sleepMs: 0 });
    expect(retry).toMatchObject({ pages_skipped: 2, pages_skipped_unparsed: 1, pages_skipped_type_mismatch: 1, pages_skipped_insufficient_turns: 0, pages_skipped_non_extractable: 1 });
    expect(await engine.executeRaw(`SELECT id FROM facts WHERE source_markdown_slug = 'conversations/novel-format-example'`)).toEqual([]);
    expect(mainChatCalls).toBe(0);
    expect(fallbackCalls).toBe(0);
  });

  test('#5364 explicit since filtering is distinct from insufficient turns and checkpoints', async () => {
    const result = await runExtractConversationFactsCore(engine, { sourceId: 'default', slug: 'conversations/imessage/alice-example', sinceIso: '2099-01-01T00:00:00Z', sleepMs: 0 });
    expect(result).toMatchObject({ pages_skipped: 1, pages_skipped_since: 1, pages_skipped_insufficient_turns: 0, pages_skipped_unparsed: 0, pages_skipped_completed: 0, pages_marked_non_extractable: 0 });
    expect(mainChatCalls).toBe(0);
  });

  test('#5364 repairing the same no-match page extracts once without touching another source', async () => {
    const slug = 'conversations/repairable-speaker-object-example';
    const sourceId = 'default';
    const otherSourceId = 'speaker-other';
    const title = 'Repairable speaker object example';
    const unsupported = 'An unsupported transcript without speaker anchors.';
    const supported = "{'source': 'microphone', 'attribution': 'me'}: hello\n{'attribution': 'them', 'name': 'alice-example', 'source': 'speaker'}: hi";
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING', [otherSourceId]);
    for (const id of [sourceId, otherSourceId]) {
      await engine.putPage(slug, { type: 'meeting', title, compiled_truth: unsupported, timeline: '', frontmatter: { date: '2026-06-02' } }, { sourceId: id });
    }
    const otherPage = await engine.getPage(slug, { sourceId: otherSourceId });
    const checkpoint = (id: string) => ({ op: 'extract-conversation-facts', fingerprint: extractConversationFactsFingerprint({ sourceId: id }) });
    const assertOtherUntouched = async () => {
      expect(await engine.getPage(slug, { sourceId: otherSourceId })).toEqual(otherPage);
      expect(await engine.executeRaw('SELECT id FROM facts WHERE source_id = $1', [otherSourceId])).toEqual([]);
      expect(await loadOpCheckpoint(engine, checkpoint(otherSourceId))).toEqual([]);
    };
    const turns: string[] = [];
    const extractor = async (input: { turnText: string }) => {
      turns.push(input.turnText);
      return [{ fact: 'alice-example said hi', kind: 'event' as const, confidence: 1, entity_slug: null, source: 'test', context: input.turnText }];
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await runExtractConversationFactsCore(engine, { sourceId, slug, extractor, sleepMs: 0 });
      expect(result).toMatchObject({ pages_considered: 1, pages_processed: 0, pages_skipped: 1, pages_skipped_unparsed: 1, pages_skipped_completed: 0, pages_skipped_non_extractable: 0, pages_marked_non_extractable: 0, facts_inserted: 0 });
      expect(await engine.executeRaw('SELECT id FROM facts WHERE source_markdown_slug = $1', [slug])).toEqual([]);
      expect(await loadOpCheckpoint(engine, checkpoint(sourceId))).toEqual([]);
      expect(turns).toEqual([]);
      expect(mainChatCalls).toBe(0);
      expect(fallbackCalls).toBe(0);
      expect(embeddedTexts).toEqual([]);
      await assertOtherUntouched();
    }

    await engine.putPage(slug, { type: 'meeting', title, compiled_truth: supported, timeline: '', frontmatter: { date: '2026-06-02' } }, { sourceId });
    const repaired = await runExtractConversationFactsCore(engine, { sourceId, slug, extractor, sleepMs: 0 });
    expect(repaired).toMatchObject({ pages_processed: 1, pages_skipped: 0, pages_skipped_unparsed: 0, segments_processed: 1, facts_inserted: 1 });
    const expectedTurn = `Page: ${title}\nConversation between me and alice-example from 2026-06-02T00:00:00Z to 2026-06-02T00:00:00Z\n---\nme (2026-06-02T00:00:00Z): hello\nalice-example (2026-06-02T00:00:00Z): hi`;
    expect(turns).toEqual([expectedTurn]);
    const facts = await engine.executeRaw<{ source_id: string; source: string; source_session: string; source_markdown_slug: string; context: string; row_num: number }>(
      'SELECT source_id, source, source_session, source_markdown_slug, context, row_num FROM facts WHERE source_markdown_slug = $1 ORDER BY row_num', [slug],
    );
    expect(facts).toHaveLength(2);
    expect(facts[0]).toEqual({ source_id: sourceId, source: PER_SEGMENT_SOURCE_PREFIX, source_session: `${PER_SEGMENT_SOURCE_PREFIX}:${slug}`, source_markdown_slug: slug, context: expectedTurn, row_num: 0 });
    expect(facts[1]).toMatchObject({ source_id: sourceId, source: TERMINAL_AUDIT_SOURCE, source_markdown_slug: slug, row_num: 1 });
    expect(await loadOpCheckpoint(engine, checkpoint(sourceId))).toEqual([encodeCheckpointEntry(sourceId, slug, '2026-06-02T00:00:00Z')]);
    await assertOtherUntouched();

    const replay = await runExtractConversationFactsCore(engine, { sourceId, slug, extractor, sleepMs: 0 });
    expect(replay).toMatchObject({ pages_considered: 1, pages_processed: 0, pages_skipped: 0, pages_skipped_completed: 1, facts_inserted: 0 });
    expect(turns).toEqual([expectedTurn]);
    expect(await engine.executeRaw('SELECT source_id, source, source_session, source_markdown_slug, context, row_num FROM facts WHERE source_markdown_slug = $1 ORDER BY row_num', [slug])).toEqual(facts);
    expect(mainChatCalls).toBe(0);
    expect(fallbackCalls).toBe(0);
    expect(embeddedTexts).toEqual([]);
    await assertOtherUntouched();
  });

  test('#5364 wrapper-contained speakers never reach extraction or certify an outcome', async () => {
    const first = "{'source': 'microphone', 'attribution': 'me'}: hello";
    const second = "{'source': 'speaker', 'name': 'alice-example', 'attribution': 'them'}: hi";
    const wrappers = [
      `{'example': '''\n${first}\n${second}\n'''}`,
      `{'example': {\n${first}\n${second}\n}}`,
      `[\n${first}\n${second}\n]`,
      `payload = (\n${first}\n${second}\n)`,
      `{'example': '''\n## Transcript\n${first}\n${second}\n'''}`,
      `## Summary\npayload(\n## Transcript\n${first}\n${second}`,
      `## Summary\nr'\n## Transcript\n${first}\n${second}`,
    ];
    let extractorCalls = 0;
    for (const [index, wrapper] of wrappers.entries()) {
      for (const [position, prefix] of [['bare', ''], ['section', '## Transcript\n'], ['after-turn', `${first}\n`]] as const) {
        const slug = `conversations/wrapper-${index}-${position}`;
        await engine.putPage(slug, { type: 'meeting', title: 'Wrapped speaker examples', compiled_truth: prefix + wrapper, timeline: '', frontmatter: { date: '2026-06-02' } });
        const result = await runExtractConversationFactsCore(engine, {
          sourceId: 'default', slug, sleepMs: 0,
          extractor: async () => {
            extractorCalls++;
            return [{ fact: 'invented speaker context', kind: 'event', confidence: 1, entity_slug: null, source: 'test' }];
          },
        });
        expect(result).toMatchObject({ pages_considered: 1, pages_processed: 0, pages_skipped: 1, pages_skipped_unparsed: 1, pages_marked_non_extractable: 0, pages_skipped_completed: 0, segments_processed: 0, facts_inserted: 0 });
        expect(await engine.executeRaw('SELECT id FROM facts WHERE source_markdown_slug = $1', [slug])).toEqual([]);
        expect(await loadOpCheckpoint(engine, { op: 'extract-conversation-facts', fingerprint: extractConversationFactsFingerprint({ sourceId: 'default' }) })).toEqual([]);
        expect(extractorCalls).toBe(0);
        expect(mainChatCalls).toBe(0);
        expect(fallbackCalls).toBe(0);
        expect(embeddedTexts).toEqual([]);
      }
    }
  });

  test('#5364 summary punctuation and following notes preserve genuine transcript extraction', async () => {
    const turns = "{'source': 'microphone', 'attribution': 'me'}: hello\n{'source': 'speaker', 'name': 'alice-example', 'attribution': 'them'}: hi";
    const bodies = [
      `## Summary\nThe founders' update is ready. Good job :)\n## Transcript\n${turns}`,
      `## Transcript\n${turns}\n## Action Items\nFollow up next week.`,
    ];
    const extracted: string[] = [];
    for (const [index, body] of bodies.entries()) {
      const slug = `conversations/section-boundary-${index}`;
      await engine.putPage(slug, { type: 'meeting', title: 'Sectioned transcript', compiled_truth: body, timeline: '', frontmatter: { date: '2026-06-02' } });
      const result = await runExtractConversationFactsCore(engine, {
        sourceId: 'default', slug, sleepMs: 0,
        extractor: async ({ turnText }) => {
          extracted.push(turnText);
          // #7043: each body states its own claim; the very same claim on the second page is skipped as a duplicate.
          return [{ fact: `alice-example said hi in body ${index}`, kind: 'event', confidence: 1, entity_slug: null, source: 'test' }];
        },
      });
      expect(result).toMatchObject({ pages_processed: 1, pages_skipped_unparsed: 0, segments_processed: 1, facts_inserted: 1 });
      expect(await engine.executeRaw('SELECT id FROM facts WHERE source_markdown_slug = $1 AND source = $2', [slug, TERMINAL_AUDIT_SOURCE])).toHaveLength(1);
    }
    expect(extracted).toHaveLength(2);
    for (const text of extracted) {
      expect(text).toContain('me (2026-06-02T00:00:00Z): hello');
      expect(text).toContain('alice-example (2026-06-02T00:00:00Z): hi');
      expect(text).not.toContain('founders');
      expect(text).not.toContain('Follow up');
    }
    expect(mainChatCalls).toBe(0);
    expect(fallbackCalls).toBe(0);
  });

  test('#5364 oversized pages stop before extraction without touching another source', async () => {
    const slug = 'conversations/oversized-speaker-example';
    const otherSourceId = 'oversized-other';
    const turns = `${fmt('Alice Example', '2026-06-02', '9:00 AM', 'hello')}\n${fmt('Bob Example', '2026-06-02', '9:01 AM', 'hi')}\n`;
    const body = turns + 'x'.repeat(MAX_PAGE_BODY_BYTES + 1 - Buffer.byteLength(turns));
    expect(Buffer.byteLength(body)).toBe(MAX_PAGE_BODY_BYTES + 1);
    await engine.putPage(slug, { type: 'meeting', title: 'Oversized transcript', compiled_truth: body, timeline: '', frontmatter: { date: '2026-06-02' } });
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING', [otherSourceId]);
    await engine.putPage(slug, { type: 'meeting', title: 'Other source transcript', compiled_truth: turns, timeline: '', frontmatter: { date: '2026-06-02' } }, { sourceId: otherSourceId });
    const otherPage = await engine.getPage(slug, { sourceId: otherSourceId });
    let extractorCalls = 0;
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default', slug, sleepMs: 0,
      extractor: async () => { extractorCalls++; return []; },
    });
    expect(result).toMatchObject({ pages_considered: 1, pages_processed: 0, pages_skipped: 0, pages_skipped_too_large: 1, pages_skipped_unparsed: 0, pages_skipped_insufficient_turns: 0, pages_marked_non_extractable: 0, pages_skipped_completed: 0, segments_processed: 0, facts_inserted: 0 });
    expect(extractorCalls).toBe(0);
    expect(mainChatCalls).toBe(0);
    expect(fallbackCalls).toBe(0);
    expect(embeddedTexts).toEqual([]);
    expect(await engine.executeRaw('SELECT id FROM facts WHERE source_markdown_slug = $1', [slug])).toEqual([]);
    for (const sourceId of ['default', otherSourceId]) {
      expect(await loadOpCheckpoint(engine, { op: 'extract-conversation-facts', fingerprint: extractConversationFactsFingerprint({ sourceId }) })).toEqual([]);
    }
    expect(await engine.getPage(slug, { sourceId: otherSourceId })).toEqual(otherPage);
  });

  test('historical backfill embeds and retains high, medium, low, and absent-tier facts', async () => {
    // Regression target: passing high-only admission into the historical
    // extractor call would suppress low (and absent-tier) facts before embed.
    chatTextOverride = JSON.stringify({
      facts: [
        { fact: 'historical-high', kind: 'event', notability: 'high' },
        { fact: 'historical-medium', kind: 'fact', notability: 'medium' },
        { fact: 'historical-low', kind: 'fact', notability: 'low' },
        { fact: 'historical-absent', kind: 'fact' },
      ],
    });
    configureGateway({
      embedding_model: 'openai:text-embedding-3-small',
      embedding_dimensions: 1536,
      env: { OPENAI_API_KEY: 'test' },
    });
    await engine.putPage('conversations/historical-tier-coverage', {
      type: 'conversation',
      title: 'Historical tier coverage',
      compiled_truth: [
        fmt('Alice Example', '2024-03-15', '9:00 AM', 'first message'),
        fmt('Bob Demo', '2024-03-15', '9:05 AM', 'second message'),
      ].join('\n'),
      timeline: '',
      frontmatter: {},
    });

    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/historical-tier-coverage',
      sleepMs: 0,
    });
    const rows = await engine.executeRaw<{ fact: string; notability: string; has_embedding: boolean }>(
      `SELECT fact, notability, embedding IS NOT NULL AS has_embedding
       FROM facts WHERE source = $1 ORDER BY row_num`,
      [PER_SEGMENT_SOURCE_PREFIX],
    );

    expect(result.facts_extracted).toBe(4);
    expect(result.facts_inserted).toBe(4);
    expect(embeddedTexts).toEqual([
      'historical-high',
      'historical-medium',
      'historical-low',
      'historical-absent',
    ]);
    expect(rows).toEqual([
      { fact: 'historical-high', notability: 'high', has_embedding: true },
      { fact: 'historical-medium', notability: 'medium', has_embedding: true },
      { fact: 'historical-low', notability: 'low', has_embedding: true },
      { fact: 'historical-absent', notability: 'medium', has_embedding: true },
    ]);
  });

  test('dry-run does not write the extract_rollup_7d cache row', async () => {
    // Regression: --dry-run promises "no DB writes" but writeRunReceiptAndRollup
    // upsert-ed extract_rollup_7d unconditionally. A preview must not mutate the DB.
    await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      dryRun: true,
      sleepMs: 0,
    });
    const rows = await engine.executeRaw<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM extract_rollup_7d WHERE kind = 'facts.conversation' AND source_id = 'default'`,
    );
    expect(Number(rows[0]?.count ?? 0)).toBe(0);
  });

  test('non-conversation pages are skipped', async () => {
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'people/alice-example',
      dryRun: true,
      sleepMs: 0,
    });
    // pages_considered counts only pages whose type matches the allowlist.
    expect(result.pages_considered).toBe(0);
  });

  test('native imessage page types are eligible by default', async () => {
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/native-example',
      dryRun: true,
      sleepMs: 0,
    });
    expect(result.pages_considered).toBe(1);
    expect(result.pages_processed).toBe(1);
  });

  test('the background job accepts the native imessage page types by name', async () => {
    const handler = makeExtractConversationFactsHandler(engine);
    const run = (types: string[]) => handler({
      data: { sourceId: 'default', slug: 'conversations/imessage/native-example', types, dryRun: true, sleepMs: 0 },
      signal: new AbortController().signal,
    } as unknown as MinionJobContext) as Promise<{ pages_considered: number; pages_processed: number }>;
    expect(await run(['imessage', 'imessage-daily'])).toMatchObject({ pages_considered: 1, pages_processed: 1 });
    expect(await run(['imessage-daily'])).toMatchObject({ pages_considered: 0 });
    await engine.executeRaw("UPDATE pages SET type = 'imessage-daily' WHERE slug = 'conversations/imessage/native-example'");
    expect(await run(['imessage-daily'])).toMatchObject({ pages_considered: 1, pages_processed: 1 });
  });

  test('LLM fallback is privacy-gated off by default', async () => {
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/novel-format-example',
      sleepMs: 0,
    });
    expect(result.pages_llm_fallback).toBe(0);
    expect(result.pages_skipped).toBe(1);
    expect(fallbackCalls).toBe(0);
  });

  test('dry-run never calls the provider even when fallback is enabled', async () => {
    await engine.setConfig('conversation_parser.llm_fallback_enabled', 'true');
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/novel-format-example',
      dryRun: true,
      sleepMs: 0,
    });
    expect(result.pages_llm_fallback).toBe(0);
    expect(result.pages_skipped).toBe(1);
    expect(fallbackCalls).toBe(0);
  });

  test('opt-in fallback receives page date and advances the page checkpoint', async () => {
    await engine.setConfig('conversation_parser.llm_fallback_enabled', 'true');
    await withEnv({ ANTHROPIC_API_KEY: 'sk-test' }, async () => {
      const first = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: 'conversations/novel-format-example',
        sleepMs: 0,
      });
      expect(first.pages_llm_fallback).toBe(1);
      expect(first.pages_processed).toBe(1);
      expect(first.segments_processed).toBe(1);
      expect(fallbackCalls).toBe(1);
      expect(fallbackContents[0]).toContain(
        '<conversation-date>2026-06-02</conversation-date>',
      );

      const second = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: 'conversations/novel-format-example',
        sleepMs: 0,
      });
      expect(second.pages_processed).toBe(0);
      // The durable completion outcome skips the replay before any parse.
      expect(second.pages_skipped_completed).toBe(1);
      expect(fallbackCalls).toBe(1);
    });
  });

  test('opt-in fallback processes and checkpoints transcript lines after 200', async () => {
    await engine.setConfig('conversation_parser.llm_fallback_enabled', 'true');
    await withEnv({ ANTHROPIC_API_KEY: 'sk-test' }, async () => {
      const first = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: 'conversations/long-novel-format-example',
        sleepMs: 0,
      });
      expect(first.pages_llm_fallback).toBe(1);
      expect(first.pages_processed).toBe(1);
      expect(first.segments_processed).toBe(2);
      expect(fallbackCalls).toBe(3);
      expect(fallbackContents[2]).toContain('chunk-line-200');

      const second = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: 'conversations/long-novel-format-example',
        sleepMs: 0,
      });
      expect(second.pages_processed).toBe(0);
      // The durable completion outcome skips the replay before any parse.
      expect(second.pages_skipped_completed).toBe(1);
      expect(fallbackCalls).toBe(3);
    });
  });

  test('opt-in fallback preserves the extraction budget-stop outcome', async () => {
    await engine.setConfig('conversation_parser.llm_fallback_enabled', 'true');
    fallbackControlError = new BudgetExhausted('test budget stop', {
      reason: 'cost',
      spent: 1,
      cap: 1,
    });
    await withEnv({ ANTHROPIC_API_KEY: 'sk-test' }, async () => {
      const result = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: 'conversations/novel-format-example',
        sleepMs: 0,
      });
      expect(result.budget_exhausted).toBe(true);
      expect(result.pages_processed).toBe(0);
      expect(result.pages_llm_fallback).toBe(0);
      expect(fallbackCalls).toBe(1);
    });
  });

  test('final fallback call reports a post-record budget overage', async () => {
    await engine.setConfig('conversation_parser.llm_fallback_enabled', 'true');
    fallbackSingleMessage = true;
    fallbackUsage = { input_tokens: 10_000_000, output_tokens: 1_000_000 };
    await withEnv({ ANTHROPIC_API_KEY: 'sk-test' }, async () => {
      const result = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: 'conversations/novel-format-example',
        sleepMs: 0,
        maxCostUsd: 1,
      });
      expect(result.budget_exhausted).toBe(true);
      expect(result.pages_processed).toBe(0);
      expect(result.pages_skipped).toBe(1);
      expect(result.spent_usd).toBeGreaterThan(1);
      expect(fallbackCalls).toBe(1);
    });
  });

  test('extraction BudgetExhausted halts the run after one attempt (#3669)', async () => {
    // Regression: extractFactsFromTurnWithOutcome folds a BudgetExhausted
    // thrown by the provider into `{ ok: false, error }`; the per-segment
    // failure branch used to wrap it in a plain Error, stripping the
    // BUDGET_EXHAUSTED tag. The worker pool's D13 must-abort check never
    // fired, so every remaining page burned a doomed reserve-denied attempt
    // instead of the run halting with budget_exhausted = true.
    chatFailure = new BudgetExhausted('reserve denied', {
      reason: 'cost',
      spent: 5,
      cap: 5,
    });
    await withEnv({ ANTHROPIC_API_KEY: 'sk-test' }, async () => {
      const result = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        sleepMs: 0,
      });
      // Halted-with-receipt, not a per-page failure loop: exactly ONE
      // extraction attempt (not one per eligible page), and the partial
      // result reports the budget stop.
      expect(result.budget_exhausted).toBe(true);
      expect(mainChatCalls).toBe(1);
      expect(result.pages_failed).toBe(0);
    });
  });

  test('provider AbortError fails open while the caller signal is live', async () => {
    await engine.setConfig('conversation_parser.llm_fallback_enabled', 'true');
    fallbackControlError = Object.assign(new Error('provider timeout'), { name: 'AbortError' });
    const controller = new AbortController();
    await withEnv({ ANTHROPIC_API_KEY: 'sk-test' }, async () => {
      const result = await runExtractConversationFactsCore(
        engine,
        {
          sourceId: 'default',
          slug: 'conversations/novel-format-example',
          sleepMs: 0,
        },
        controller.signal,
      );
      expect(result.pages_skipped).toBe(1);
      expect(result.pages_llm_fallback).toBe(0);
      expect(fallbackCalls).toBe(1);
    });
  });

  test('caller cancellation propagates through the fallback promptly', async () => {
    await engine.setConfig('conversation_parser.llm_fallback_enabled', 'true');
    fallbackControlError = Object.assign(new Error('caller cancelled'), { name: 'AbortError' });
    const controller = new AbortController();
    controller.abort();
    await withEnv({ ANTHROPIC_API_KEY: 'sk-test' }, async () => {
      await expect(
        runExtractConversationFactsCore(
          engine,
          {
            sourceId: 'default',
            slug: 'conversations/novel-format-example',
            sleepMs: 0,
          },
          controller.signal,
        ),
      ).rejects.toMatchObject({ name: 'AbortError' });
    });
  });

  test('caller cancellation propagates from a final pooled batch', async () => {
    await engine.setConfig('conversation_parser.llm_fallback_enabled', 'true');
    const cancellation = Object.assign(new Error('caller cancelled in pool'), {
      name: 'AbortError',
    });
    const controller = new AbortController();
    fallbackOnCall = () => controller.abort(cancellation);
    fallbackControlError = cancellation;
    await withEnv({ ANTHROPIC_API_KEY: 'sk-test' }, async () => {
      await expect(
        runExtractConversationFactsCore(
          engine,
          {
            sourceId: 'default',
            types: ['conversation'],
            workers: 1,
            sleepMs: 0,
          },
          controller.signal,
        ),
      ).rejects.toBe(cancellation);
      expect(fallbackCalls).toBe(1);
    });
  });

  test('sinceIso filters already-processed history', async () => {
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      dryRun: true,
      sleepMs: 0,
      sinceIso: '2099-01-01T00:00:00Z',
    });
    expect(result.pages_processed).toBe(0);
    expect(result.pages_skipped).toBe(1);
  });

  test('meeting page reads raw_transcript sidecar instead of polished summary body', async () => {
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'meetings/raw-speaker-example',
      dryRun: true,
      sleepMs: 0,
    });
    expect(result.pages_processed).toBe(1);
    expect(result.segments_processed).toBeGreaterThanOrEqual(1);
    expect(result.pages_skipped).toBe(0);
  });

  test('writes facts with per-segment source_session AND terminal audit row (E16)', async () => {
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });
    expect(result.pages_processed).toBe(1);
    expect(result.facts_inserted).toBeGreaterThan(0);

    // Per-segment facts present.
    const perSegFacts = await engine.executeRaw<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM facts WHERE source = $1 AND source_session = $2`,
      [PER_SEGMENT_SOURCE_PREFIX, `${PER_SEGMENT_SOURCE_PREFIX}:conversations/imessage/alice-example`],
    );
    expect(Number(perSegFacts[0]?.count ?? 0)).toBeGreaterThan(0);

    const validTimes = await engine.executeRaw<{ valid_from: Date }>(
      `SELECT valid_from FROM facts
       WHERE source = $1 AND source_session = $2
       ORDER BY valid_from ASC`,
      [PER_SEGMENT_SOURCE_PREFIX, `${PER_SEGMENT_SOURCE_PREFIX}:conversations/imessage/alice-example`],
    );
    expect(validTimes.map((row) => new Date(row.valid_from).toISOString())).toEqual([
      '2024-03-15T09:00:00.000Z',
      '2024-03-16T08:00:00.000Z',
    ]);

    // Terminal audit row present.
    const terminalRows = await engine.executeRaw<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM facts
        WHERE source = $1 AND source_session LIKE $2`,
      [TERMINAL_AUDIT_SOURCE, `${TERMINAL_AUDIT_SOURCE}:conversations/imessage/alice-example:page-%`],
    );
    expect(Number(terminalRows[0]?.count ?? 0)).toBe(1);
  });

  // #5430 item E.3: completion means every in-scope segment was processed.
  // A page with exactly --segment-limit segments is complete; a page cut
  // short by the limit is a partial run that advances its checkpoint but
  // never writes the terminal audit row.
  test.each([
    { name: 'unlimited (0) on a two-segment page', slug: 'conversations/imessage/alice-example', limit: 0, segments: 2, terminal: 1 },
    { name: 'limit 1 on a two-segment page (partial)', slug: 'conversations/imessage/alice-example', limit: 1, segments: 1, terminal: 0 },
    { name: 'limit 2 on a two-segment page (exact boundary)', slug: 'conversations/imessage/alice-example', limit: 2, segments: 2, terminal: 1 },
    { name: 'limit 3 on a two-segment page', slug: 'conversations/imessage/alice-example', limit: 3, segments: 2, terminal: 1 },
    { name: 'limit 1 on a one-segment page (exact boundary)', slug: 'conversations/imessage/one-segment-example', limit: 1, segments: 1, terminal: 1 },
  ])('segment limit: $name (#5430)', async (c) => {
    await engine.putPage('conversations/imessage/one-segment-example', {
      type: 'conversation',
      title: 'iMessage: One segment example',
      compiled_truth: [
        fmt('Alice Example', '2024-03-15', '9:00 AM', 'Shipping the report today.'),
        fmt('Bob Demo', '2024-03-15', '9:02 AM', 'Thanks, I will review it.'),
      ].join('\n'),
      timeline: '',
      frontmatter: {},
    });
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: c.slug,
      segmentLimit: c.limit,
      sleepMs: 0,
    });
    expect(result).toMatchObject({ pages_processed: 1, pages_failed: 0, segments_processed: c.segments });
    const terminalRows = await engine.executeRaw<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM facts WHERE source = $1 AND source_markdown_slug = $2`,
      [TERMINAL_AUDIT_SOURCE, c.slug],
    );
    expect(Number(terminalRows[0]?.count ?? 0)).toBe(c.terminal);
    const checkpoint = await loadOpCheckpoint(engine, {
      op: 'extract-conversation-facts',
      fingerprint: extractConversationFactsFingerprint({ sourceId: 'default' }),
    });
    expect(checkpoint.filter(entry => entry.includes(c.slug))).toHaveLength(1);
  });

  // facts.default_visibility applies to extracted conversation facts, never
  // to the terminal or non-extractable audit rows.
  async function visibilitiesBySource(slug: string): Promise<Record<string, string[]>> {
    const rows = await engine.executeRaw<{ source: string; visibility: string }>(
      `SELECT source, visibility FROM facts WHERE source_markdown_slug = $1 ORDER BY source, row_num`,
      [slug],
    );
    const out: Record<string, string[]> = {};
    for (const row of rows) (out[row.source] ??= []).push(row.visibility);
    return out;
  }

  test.each([
    { name: 'world', value: 'world', expected: 'world' },
    { name: 'unset', value: null, expected: 'private' },
    { name: 'invalid', value: 'everyone', expected: 'private' },
  ])('facts.default_visibility $name: extracted rows are $expected, the terminal row stays private', async (c) => {
    if (c.value !== null) await engine.setConfig('facts.default_visibility', c.value);
    const slug = 'conversations/imessage/alice-example';
    const result = await runExtractConversationFactsCore(engine, { sourceId: 'default', slug, sleepMs: 0 });
    expect(result.facts_inserted).toBe(2);
    expect(await visibilitiesBySource(slug)).toEqual({
      [PER_SEGMENT_SOURCE_PREFIX]: [c.expected, c.expected],
      [TERMINAL_AUDIT_SOURCE]: ['private'],
    });
  });

  test('facts.default_visibility world: the non-extractable audit row stays private', async () => {
    await engine.setConfig('facts.default_visibility', 'world');
    const slug = 'conversations/imessage/one-message-example';
    await engine.putPage(slug, {
      type: 'conversation',
      title: 'iMessage: One message example',
      compiled_truth: fmt('Alice Example', '2024-03-15', '9:00 AM', 'Only one message here.'),
      timeline: '',
      frontmatter: {},
    });
    const result = await runExtractConversationFactsCore(engine, { sourceId: 'default', slug, sleepMs: 0 });
    expect(result.pages_marked_non_extractable).toBe(1);
    expect(await visibilitiesBySource(slug)).toEqual({ [NON_EXTRACTABLE_AUDIT_SOURCE]: ['private'] });
  });

  test('canonicalizes a raw LLM entity display name before writing facts.entity_slug', async () => {
    chatTextOverride = JSON.stringify({
      facts: [{
        fact: 'Alice Example signed the offer letter.',
        kind: 'event',
        entity: 'Alice Example',
        confidence: 1.0,
        notability: 'high',
      }],
    });

    await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });

    const rows = await engine.executeRaw<{ entity_slug: string | null }>(
      `SELECT entity_slug FROM facts
        WHERE source = $1 AND source_markdown_slug = $2`,
      [PER_SEGMENT_SOURCE_PREFIX, 'conversations/imessage/alice-example'],
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.entity_slug === 'people/alice-example')).toBe(true);
  });

  test('preserves an already-canonical LLM entity slug', async () => {
    chatTextOverride = JSON.stringify({
      facts: [{
        fact: 'Alice Example started the new role.',
        kind: 'event',
        entity: 'people/alice-example',
        confidence: 1.0,
        notability: 'high',
      }],
    });

    await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });

    const rows = await engine.executeRaw<{ entity_slug: string | null }>(
      `SELECT entity_slug FROM facts
        WHERE source = $1 AND source_markdown_slug = $2`,
      [PER_SEGMENT_SOURCE_PREFIX, 'conversations/imessage/alice-example'],
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((row) => row.entity_slug === 'people/alice-example')).toBe(true);
  });

  test('terminal outcome skips a completed page after checkpoint GC', async () => {
    await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });
    await engine.executeRaw(
      `DELETE FROM op_checkpoints WHERE op = 'extract-conversation-facts'`,
    );

    const second = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });
    expect(second.pages_skipped_completed).toBe(1);
    expect(second.pages_processed).toBe(0);
    expect(second.segments_processed).toBe(0);
  });

  test('page edits make an older terminal outcome stale', async () => {
    await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });
    await engine.putPage('conversations/imessage/alice-example', {
      type: 'conversation',
      title: 'iMessage: Alice Example',
      compiled_truth: SAMPLE_BODY + '\n' + [
        fmt('Alice Example', '2024-03-17', '9:00 AM', 'new tail'),
        fmt('Bob Demo', '2024-03-17', '9:01 AM', 'new response'),
      ].join('\n'),
      timeline: '',
      frontmatter: {},
    });

    const second = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });
    expect(second.pages_skipped_completed).toBe(0);
    expect(second.pages_processed).toBe(1);
  });

  test('records and then skips a definitive scan with no eligible segment', async () => {
    await engine.putPage('conversations/single-message', {
      type: 'slack',
      title: 'Single message',
      compiled_truth: fmt('Alice Example', '2024-03-15', '9:00 AM', 'only one'),
      timeline: '',
      frontmatter: {},
    });
    const first = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/single-message',
      types: ['slack'],
      sleepMs: 0,
    });
    expect(first.pages_marked_non_extractable).toBe(1);
    const markers = await engine.executeRaw<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM facts
        WHERE source = $1 AND source_session LIKE $2`,
      [
        NON_EXTRACTABLE_AUDIT_SOURCE,
        `${NON_EXTRACTABLE_AUDIT_SOURCE}:conversations/single-message:page-%`,
      ],
    );
    expect(Number(markers[0]?.count ?? 0)).toBe(1);

    const second = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/single-message',
      types: ['slack'],
      sleepMs: 0,
    });
    expect(second.pages_skipped_non_extractable).toBe(1);
    expect(second.pages_marked_non_extractable).toBe(0);
  });

  test('does not classify an unrecognized parser miss as non-extractable', async () => {
    await engine.putPage('meetings/unrecognized-format', {
      type: 'meeting',
      title: 'Unrecognized meeting format',
      compiled_truth: 'Alice spoke first. Bob answered later.',
      timeline: '',
      frontmatter: {},
    });
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'meetings/unrecognized-format',
      types: ['meeting'],
      sleepMs: 0,
    });
    expect(result.pages_marked_non_extractable).toBe(0);
    const markers = await engine.executeRaw<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM facts WHERE source = $1 AND source_markdown_slug = $2`,
      [NON_EXTRACTABLE_AUDIT_SOURCE, 'meetings/unrecognized-format'],
    );
    expect(Number(markers[0]?.count ?? 0)).toBe(0);
  });

  test('same-timestamp text edits replay instead of trusting a stale checkpoint', async () => {
    await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });
    await engine.putPage('conversations/imessage/alice-example', {
      type: 'conversation',
      title: 'iMessage: Alice Example',
      compiled_truth: SAMPLE_BODY.replace(
        'Staff engineer on the platform team.',
        'Principal engineer on the infrastructure team.',
      ),
      timeline: '',
      frontmatter: {},
    });

    const second = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });
    expect(second.pages_skipped_completed).toBe(0);
    expect(second.segments_processed).toBe(2);
  });

  test('an edit during extraction cannot mint a terminal for the old snapshot', async () => {
    chatHook = async () => {
      await engine.putPage('conversations/imessage/alice-example', {
        type: 'conversation',
        title: 'iMessage: Alice Example',
        compiled_truth: SAMPLE_BODY.replace('Nice.', 'Updated while extraction ran.'),
        timeline: '',
        frontmatter: {},
      });
    };
    const first = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });
    // #4869: an unfinished page is a failed claim, not a processed one —
    // pages_failed is what drives CLI exit 1 / the cycle 'warn' status.
    expect(first.pages_processed).toBe(0);
    expect(first.pages_failed).toBe(1);
    const terminals = await engine.executeRaw<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM facts WHERE source = $1`,
      [TERMINAL_AUDIT_SOURCE],
    );
    expect(Number(terminals[0]?.count ?? 0)).toBe(0);
    // Partial facts stay durable for the delete-first replay; no completion
    // checkpoint key is minted for the old snapshot.
    const partial = await engine.executeRaw<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM facts WHERE source = $1 AND source_markdown_slug = $2`,
      [PER_SEGMENT_SOURCE_PREFIX, 'conversations/imessage/alice-example'],
    );
    expect(Number(partial[0]?.count ?? 0)).toBe(2);
    const cpKeys = await engine.executeRaw<{ ckey: string }>(
      `SELECT jsonb_array_elements_text(completed_keys) AS ckey FROM op_checkpoints
        WHERE op = 'extract-conversation-facts'`,
    );
    expect(cpKeys.some((r) => r.ckey.startsWith('default|conversations/imessage/alice-example|'))).toBe(false);

    const retry = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });
    expect(retry.pages_skipped_completed).toBe(0);
    expect(retry.pages_processed).toBe(1);
    expect(retry.pages_failed).toBe(0);
    expect(retry.orphan_facts_cleaned).toBe(2);
  });

  test('raw transcript sidecar edits invalidate the durable outcome', async () => {
    await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'meetings/raw-speaker-example',
      types: ['meeting'],
      sleepMs: 0,
    });
    writeFileSync(
      join(repoDir, 'meetings/raw-speaker-example.raw/transcript.txt'),
      [
        'Speaker A: The sidecar changed after the first extraction.',
        'Speaker B: Then the snapshot hash must force a replay.',
      ].join('\n'),
      'utf8',
    );
    const second = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'meetings/raw-speaker-example',
      types: ['meeting'],
      sleepMs: 0,
    });
    expect(second.pages_skipped_completed).toBe(0);
    expect(second.pages_processed).toBe(1);
  });

  test('provider failure leaves no terminal and retries on the next run', async () => {
    chatFailure = new Error('synthetic provider outage');
    await expect(
      runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: 'conversations/imessage/alice-example',
        sleepMs: 0,
      }),
    ).rejects.toThrow('provider_error');
    const terminals = await engine.executeRaw<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM facts WHERE source = $1`,
      [TERMINAL_AUDIT_SOURCE],
    );
    expect(Number(terminals[0]?.count ?? 0)).toBe(0);

    chatFailure = null;
    const retry = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });
    expect(retry.pages_processed).toBe(1);
  });

  test('non-terminal model stop leaves no terminal outcome', async () => {
    chatStopReason = 'other';
    await expect(
      runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: 'conversations/imessage/alice-example',
        sleepMs: 0,
      }),
    ).rejects.toThrow('non_terminal_stop');
    const terminals = await engine.executeRaw<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM facts WHERE source = $1`,
      [TERMINAL_AUDIT_SOURCE],
    );
    expect(Number(terminals[0]?.count ?? 0)).toBe(0);
  });

  test('schema-invalid model facts leave no terminal outcome', async () => {
    chatTextOverride = JSON.stringify({ facts: [{ fact: 123, kind: 'fact' }] });
    await expect(
      runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: 'conversations/imessage/alice-example',
        sleepMs: 0,
      }),
    ).rejects.toThrow('malformed_output');
    const terminals = await engine.executeRaw<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM facts WHERE source = $1`,
      [TERMINAL_AUDIT_SOURCE],
    );
    expect(Number(terminals[0]?.count ?? 0)).toBe(0);
  });

  // #6033: one failed page in an explicit slug batch is contained, counted
  // and left unfinished; the rest of the batch still runs.
  async function seedBatch(slugs: string[]): Promise<void> {
    for (const slug of slugs) {
      await engine.putPage(slug, {
        type: 'conversation',
        title: slug,
        compiled_truth: [
          fmt('Alice Example', '2024-03-15', '9:00 AM', 'We signed the contract.'),
          fmt('Bob Demo', '2024-03-15', '9:01 AM', 'The contract is signed.'),
        ].join('\n'),
        timeline: '',
        frontmatter: {},
      });
    }
  }

  async function captureStderr<T>(fn: () => Promise<T>): Promise<{ value: T; err: string }> {
    const writes: string[] = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    try {
      return { value: await fn(), err: writes.join('') };
    } finally {
      process.stderr.write = originalWrite;
    }
  }

  test('explicit slugs continue after a malformed page and leave it unfinished (#6033)', async () => {
    const slugs = ['conversations/batch-first', 'conversations/batch-malformed', 'conversations/batch-last'];
    await seedBatch(slugs);
    chatMalformedOnCall = 2;

    const { value: result, err } = await captureStderr(() =>
      runExtractConversationFactsCore(engine, { sourceId: 'default', slugs, sleepMs: 0 }));
    expect(result.pages_failed).toBe(1);
    expect(result.pages_processed).toBe(2);
    expect(err).toContain('conversations/batch-malformed failed (malformed_output) and stays unfinished; ' +
      'retry: gbrain extract-conversation-facts --source-id default --slug conversations/batch-malformed');
    const terminal = await engine.executeRaw<{ slug: string }>(
      `SELECT source_markdown_slug AS slug FROM facts WHERE source = $1 ORDER BY source_markdown_slug`,
      [TERMINAL_AUDIT_SOURCE],
    );
    expect(terminal.map(r => r.slug)).toEqual(['conversations/batch-first', 'conversations/batch-last']);

    chatMalformedOnCall = null;
    const retry = await runExtractConversationFactsCore(engine, { sourceId: 'default', slugs, sleepMs: 0 });
    expect(retry.pages_processed).toBe(1);
    expect(retry.pages_skipped_completed).toBe(2);
    expect(retry.pages_failed).toBe(0);
  });

  test('explicit-slug failure log omits provider error details (#6033)', async () => {
    chatFailure = new Error('provider response included api_key=private-value');
    const { value: result, err } = await captureStderr(() => runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slugs: ['conversations/imessage/alice-example'],
      sleepMs: 0,
    }));
    expect(result.pages_failed).toBe(1);
    expect(err).toContain('conversations/imessage/alice-example failed (provider_error)');
    expect(err).not.toContain('private-value');
  });

  test('a budget stop in an explicit slug batch halts the batch instead of counting failures (#6033)', async () => {
    const slugs = ['conversations/batch-first', 'conversations/batch-last'];
    await seedBatch(slugs);
    chatFailure = new BudgetExhausted('reserve denied', { reason: 'cost', spent: 5, cap: 5 });
    await withEnv({ ANTHROPIC_API_KEY: 'sk-test' }, async () => {
      const result = await runExtractConversationFactsCore(engine, { sourceId: 'default', slugs, sleepMs: 0 });
      expect(result.budget_exhausted).toBe(true);
      expect(result.pages_failed).toBe(0);
      expect(mainChatCalls).toBe(1);
    });
  });

  test('caller cancellation in an explicit slug batch stops the batch (#6033)', async () => {
    const slugs = ['conversations/batch-first', 'conversations/batch-last'];
    await seedBatch(slugs);
    const controller = new AbortController();
    const cancellation = Object.assign(new Error('caller cancelled'), { name: 'AbortError' });
    chatHook = async () => { controller.abort(cancellation); };
    await expect(
      runExtractConversationFactsCore(engine, { sourceId: 'default', slugs, sleepMs: 0 }, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(mainChatCalls).toBe(1);
  });

  test('transcript ingest reports failed explicit-slug extraction (#6033)', async () => {
    chatTextOverride = JSON.stringify({ facts: [{ fact: 123, kind: 'fact' }] });
    const result = await runIngestFacts(engine, {
      sourceId: 'default',
      slugs: ['conversations/imessage/alice-example'],
      quiet: true,
    });
    expect(result).toMatchObject({ pages: 1, pagesFailed: 1 });
  });

  test('transcript ingest reports a budget stop and skipped pages instead of reading complete (#8722)', async () => {
    const slugs = ['conversations/batch-first', 'conversations/batch-last'];
    await seedBatch(slugs);
    chatFailure = new BudgetExhausted('reserve denied', { reason: 'cost', spent: 5, cap: 5 });
    await withEnv({ ANTHROPIC_API_KEY: 'sk-test' }, async () => {
      const result = await runIngestFacts(engine, { sourceId: 'default', slugs, quiet: true });
      expect(result).toMatchObject({ pages: 2, pagesFailed: 0, budgetExhausted: true, budgetReason: 'cost', pagesSkippedTooLarge: 0, pagesLockSkipped: 0 });
    });
  });

  test.each([
    { name: 'a failed page exits 1', malformed: true, exit: 1, failed: 1 },
    { name: 'no failed page exits 0', malformed: false, exit: 0, failed: 0 },
  ])('transcripts ingest --facts: $name (#6033)', async (c) => {
    if (c.malformed) chatTextOverride = JSON.stringify({ facts: [{ fact: 123, kind: 'fact' }] });
    const fixture = join(import.meta.dir, 'fixtures', 'transcripts', 'codex-rollout.jsonl');
    const out: string[] = [];
    const originalLog = console.log;
    console.log = (...a: unknown[]) => { out.push(a.map(String).join(' ')); };
    _resetCliExitVerdictForTests();
    try {
      await captureStderr(() => runTranscripts(engine, ['ingest', fixture, '--facts', '--source-id', 'default', '--json']));
      const doc = JSON.parse(out.join('\n')) as { facts: { pages: number; pagesFailed: number } };
      expect(doc.facts).toMatchObject({ pages: 1, pagesFailed: c.failed });
      expect(currentExitCode()).toBe(c.exit);
    } finally {
      console.log = originalLog;
      _resetCliExitVerdictForTests();
      process.exitCode = 0;
    }
  });

  test('insert failure leaves no terminal and retries from a clean replay', async () => {
    const engineAny = engine as any;
    const originalInsertFacts = engineAny.insertFacts;
    engineAny.insertFacts = async function(this: PGLiteEngine, facts: Array<{ source?: string }>, opts: unknown) {
      if (facts.some((fact) => fact.source === PER_SEGMENT_SOURCE_PREFIX)) {
        throw new Error('synthetic insert outage');
      }
      return originalInsertFacts.call(this, facts, opts);
    };
    try {
      await expect(
        runExtractConversationFactsCore(engine, {
          sourceId: 'default',
          slug: 'conversations/imessage/alice-example',
          sleepMs: 0,
        }),
      ).rejects.toThrow('synthetic insert outage');
    } finally {
      engineAny.insertFacts = originalInsertFacts;
    }
    const terminals = await engine.executeRaw<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM facts WHERE source = $1`,
      [TERMINAL_AUDIT_SOURCE],
    );
    expect(Number(terminals[0]?.count ?? 0)).toBe(0);
    const retry = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });
    expect(retry.pages_processed).toBe(1);
  });

  test('terminal insert failure is reported as unfinished in bulk mode', async () => {
    const engineAny = engine as any;
    const originalInsertFacts = engineAny.insertFacts;
    engineAny.insertFacts = async function(this: PGLiteEngine, facts: Array<{ source?: string }>, opts: unknown) {
      if (facts.some((fact) => fact.source === TERMINAL_AUDIT_SOURCE)) {
        throw new Error('synthetic terminal insert outage');
      }
      return originalInsertFacts.call(this, facts, opts);
    };
    try {
      const result = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        types: ['conversation'],
        sleepMs: 0,
      });
      expect(result.pages_failed).toBe(1);
      expect(result.pages_processed).toBe(0);
    } finally {
      engineAny.insertFacts = originalInsertFacts;
    }
    const terminals = await engine.executeRaw<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM facts WHERE source = $1`,
      [TERMINAL_AUDIT_SOURCE],
    );
    expect(Number(terminals[0]?.count ?? 0)).toBe(0);
  });

  test('cleanup failure cannot mint a non-extractable marker', async () => {
    await engine.putPage('conversations/cleanup-failure', {
      type: 'slack',
      title: 'Cleanup failure',
      compiled_truth: fmt('Alice Example', '2024-03-15', '9:00 AM', 'one message'),
      timeline: '',
      frontmatter: {},
    });
    const engineAny = engine as any;
    // The full-page cleanup (no windows) runs through the typed member, not executeRaw, so the outage is injected there.
    const originalClear = engineAny.clearConversationPageFacts;
    let cleanupCalls = 0;
    engineAny.clearConversationPageFacts = async function(this: PGLiteEngine, ...args: unknown[]) {
      if (args[2] === undefined) { cleanupCalls++; throw new Error('synthetic cleanup outage'); }
      return originalClear.apply(this, args);
    };
    try {
      await expect(
        runExtractConversationFactsCore(engine, {
          sourceId: 'default',
          slug: 'conversations/cleanup-failure',
          types: ['slack'],
          sleepMs: 0,
        }),
      ).rejects.toThrow('synthetic cleanup outage');
    } finally {
      engineAny.clearConversationPageFacts = originalClear;
    }
    expect(cleanupCalls).toBe(1);
    const markers = await engine.executeRaw<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM facts WHERE source = $1`,
      [NON_EXTRACTABLE_AUDIT_SOURCE],
    );
    expect(Number(markers[0]?.count ?? 0)).toBe(0);
  });

  test('--limit counts pending work after completed pages are filtered', async () => {
    for (const slug of ['conversations/a-complete', 'conversations/b-pending']) {
      await engine.putPage(slug, {
        type: 'slack',
        title: slug,
        compiled_truth: SAMPLE_BODY,
        timeline: '',
        frontmatter: {},
      });
    }
    await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/a-complete',
      types: ['slack'],
      sleepMs: 0,
    });
    const bulk = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      types: ['slack'],
      limit: 1,
      sleepMs: 0,
    });
    expect(bulk.pages_skipped_completed).toBe(1);
    expect(bulk.pages_processed).toBe(1);
    const pendingTerminal = await engine.executeRaw<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM facts
        WHERE source = $1 AND source_markdown_slug = $2`,
      [TERMINAL_AUDIT_SOURCE, 'conversations/b-pending'],
    );
    expect(Number(pendingTerminal[0]?.count ?? 0)).toBe(1);
  });

  test('bulk mode reports provider failures instead of returning a clean result', async () => {
    chatFailure = new Error('synthetic bulk provider outage');
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      types: ['conversation'],
      sleepMs: 0,
    });
    expect(result.pages_failed).toBe(1);
    expect(result.pages_processed).toBe(0);
  });

  test('content identity reopens a page even when updated_at is unchanged', async () => {
    await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });
    const original = await engine.executeRaw<{ updated_at: Date }>(
      `SELECT updated_at FROM pages
        WHERE source_id = 'default' AND slug = 'conversations/imessage/alice-example'`,
    );
    await engine.putPage('conversations/imessage/alice-example', {
      type: 'conversation',
      title: 'iMessage: Alice Example',
      compiled_truth: SAMPLE_BODY.replace('Nice.', 'Changed at the same timestamp.'),
      timeline: '',
      frontmatter: {},
    });
    await engine.executeRaw(
      `UPDATE pages SET updated_at = $1
        WHERE source_id = 'default' AND slug = 'conversations/imessage/alice-example'`,
      [original[0]!.updated_at],
    );
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });
    expect(result.pages_skipped_completed).toBe(0);
    expect(result.pages_processed).toBe(1);
  });

  test('effective_date survives locked refetch and invalidates completion', async () => {
    await engine.putPage('meetings/effective-date', {
      type: 'meeting',
      title: 'Effective date meeting',
      compiled_truth: [
        'Speaker A: We approved the proposal.',
        'Speaker B: I will publish it tomorrow.',
      ].join('\n'),
      timeline: '',
      frontmatter: {},
    });
    await engine.executeRaw(
      `UPDATE pages SET effective_date = '2026-01-01T00:00:00Z'
        WHERE source_id = 'default' AND slug = 'meetings/effective-date'`,
    );
    const first = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'meetings/effective-date',
      types: ['meeting'],
      sleepMs: 0,
    });
    expect(first.pages_processed).toBe(1);
    const firstTerminal = await engine.executeRaw<{ source_session: string }>(
      `SELECT source_session FROM facts
        WHERE source = $1 AND source_markdown_slug = 'meetings/effective-date'`,
      [TERMINAL_AUDIT_SOURCE],
    );
    expect(firstTerminal[0]!.source_session.endsWith('-2026-01-01')).toBe(true);

    await engine.executeRaw(
      `UPDATE pages SET effective_date = '2026-01-02T00:00:00Z'
        WHERE source_id = 'default' AND slug = 'meetings/effective-date'`,
    );
    const second = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'meetings/effective-date',
      types: ['meeting'],
      sleepMs: 0,
    });
    expect(second.pages_skipped_completed).toBe(0);
    expect(second.pages_processed).toBe(1);
  });

  test('legacy terminal rows do not suppress strict v2 replay', async () => {
    await engine.executeRaw(
      `INSERT INTO facts (
         fact, kind, source, source_session, confidence, notability,
         row_num, source_markdown_slug, source_id
       ) VALUES (
         'EXTRACTION_COMPLETE', 'fact', $1, $2, 1.0, 'low', 0, $3, 'default'
       )`,
      [
        'cli:extract-conversation-facts:terminal',
        'cli:extract-conversation-facts:terminal:conversations/imessage/alice-example',
        'conversations/imessage/alice-example',
      ],
    );
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });
    expect(result.pages_skipped_completed).toBe(0);
    expect(result.pages_processed).toBe(1);
  });

  test('row_num accumulator: segment 2 facts start after segment 1 (Codex C1)', async () => {
    await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });
    const rows = await engine.executeRaw<{ row_num: number }>(
      `SELECT row_num FROM facts
        WHERE source = $1 AND source_markdown_slug = $2
        ORDER BY row_num ASC`,
      [PER_SEGMENT_SOURCE_PREFIX, 'conversations/imessage/alice-example'],
    );
    // Each row_num must be unique (no per-segment collision on row 0).
    const nums = rows.map((r) => Number(r.row_num));
    expect(new Set(nums).size).toBe(nums.length);
    // Strictly monotonic + zero-based.
    for (let i = 0; i < nums.length; i++) {
      expect(nums[i]).toBe(i);
    }
  });

  test('--force clears resume entry, allowing re-run', async () => {
    const first = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });
    expect(first.pages_processed).toBe(1);
    // Re-run without force: no new segments (sinceIso > newest segment endIso).
    const second = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
    });
    expect(second.pages_skipped_completed).toBe(1);
    // Re-run with force: re-processes.
    const third = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
      force: true,
    });
    expect(third.pages_processed).toBe(1);
    expect(third.segments_processed).toBeGreaterThanOrEqual(1);
  });

  test('honors facts.extraction_enabled kill-switch (F2)', async () => {
    await engine.setConfig('facts.extraction_enabled', 'false');
    await expect(
      runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: 'conversations/imessage/alice-example',
        sleepMs: 0,
      }),
    ).rejects.toThrow(/extraction_enabled=false/);
  });

  test('--override-disabled bypasses kill-switch', async () => {
    await engine.setConfig('facts.extraction_enabled', 'false');
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/imessage/alice-example',
      sleepMs: 0,
      overrideDisabled: true,
    });
    expect(result.pages_processed).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Body cap (Eng A2 / E17) — pin the cap constant; integration via reads
// in seeded huge pages would require >25MB fixture, not viable in unit suite.
// ---------------------------------------------------------------------------

describe('body cap constant (Eng A2)', () => {
  test('MAX_PAGE_BODY_BYTES is 25MB', () => {
    expect(MAX_PAGE_BODY_BYTES).toBe(25 * 1024 * 1024);
  });
});

// ---------------------------------------------------------------------------
// #4136 — folded speaker headings: decline gate, counter, non-terminal skip.
// Self-contained engine + transport (the main describe resets both in its
// afterAll, so this block installs its own).
// ---------------------------------------------------------------------------

describe('#4136 folded speaker headings — decline gate is non-terminal', () => {
  let engine: PGLiteEngine;

  const FOLDED_BODY = [
    '## User', '', 'What is the deploy command?', '',
    '## Claude', '', 'Run the deploy script from the repo root.', '',
    '## User', '', 'Thanks.',
  ].join('\n');

  const NOTES_BODY = [
    '## User', '', 'Journal entry one.', '',
    '## Notes', '', 'unfenced doc heading inside my own page', '',
    '## User', '', 'Journal entry two.',
  ].join('\n');

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('facts.extraction_enabled', 'true');
    await engine.setConfig('conversation_parser.llm_fallback_enabled', 'false');
    __setChatTransportForTests(async (): Promise<ChatResult> => ({
      text: '{"facts":[]}',
      blocks: [{ type: 'text', text: '{"facts":[]}' }],
      stopReason: 'end',
      usage: { input_tokens: 5, output_tokens: 2, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'anthropic:claude-haiku-4-5-20251001',
      providerId: 'anthropic',
    }));
    await engine.putPage('conversations/folded-claude-example', {
      type: 'conversation',
      title: 'Folded transcript',
      compiled_truth: FOLDED_BODY,
      timeline: '',
      frontmatter: { date: '2026-06-02' },
    });
    await engine.putPage('conversations/notes-journal-example', {
      type: 'conversation',
      title: 'Single-speaker journal with a Notes heading',
      compiled_truth: NOTES_BODY,
      timeline: '',
      frontmatter: { date: '2026-06-02' },
    });
  });

  afterAll(async () => {
    __setChatTransportForTests(null);
    resetGateway();
    await engine.disconnect();
  });

  test('a folded speaker-shaped heading with degenerate speakers DECLINES: counter bumped, zero facts, NO durable audit row', async () => {
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/folded-claude-example',
      sleepMs: 0,
    });
    expect(result.pages_skipped_unrecognized_speaker).toBe(1);
    expect(result.facts_inserted).toBe(0);
    // The single highest-risk line (#4136): a decline must NOT write the
    // EXTRACTION_NOT_APPLICABLE row — that row is versionToken-keyed and
    // would skip the page forever, even after the parser learns the label.
    expect(result.pages_marked_non_extractable).toBe(0);
    const markers = await engine.executeRaw<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM facts WHERE source = $1 AND source_session LIKE $2`,
      [NON_EXTRACTABLE_AUDIT_SOURCE, `${NON_EXTRACTABLE_AUDIT_SOURCE}:conversations/folded-claude-example:%`],
    );
    expect(Number(markers[0]?.count ?? 0)).toBe(0);
  });

  test('RETRYABLE: a second run re-considers the declined page instead of short-circuiting at the outcome gate', async () => {
    const second = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/folded-claude-example',
      sleepMs: 0,
    });
    expect(second.pages_considered).toBe(1);
    expect(second.pages_skipped_completed).toBe(0);
    expect(second.pages_skipped_non_extractable).toBe(0);
    expect(second.pages_skipped_unrecognized_speaker).toBe(1); // declined again — visibly, not silently
  });

  test('WARN-ONLY branch: a speaker-shaped fold BETWEEN alternating speakers proceeds with the stderr warn (residual risk, visible)', async () => {
    await engine.putPage('conversations/folded-multispeaker-example', {
      type: 'conversation',
      title: 'Folded heading between alternating speakers',
      compiled_truth: [
        '## User', '', 'Question one?', '',
        '## Assistant', '', 'Answer one.', '',
        '## Claude', '', 'A folded reply.', '',
        '## User', '', 'Question two?', '',
        '## Assistant', '', 'Answer two.',
      ].join('\n'),
      timeline: '',
      frontmatter: { date: '2026-06-02' },
    });
    const warns: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    (process.stderr as unknown as { write: (c: string) => boolean }).write = (c: string) => {
      warns.push(String(c));
      return origWrite(c);
    };
    try {
      const result = await runExtractConversationFactsCore(engine, {
        sourceId: 'default',
        slug: 'conversations/folded-multispeaker-example',
        sleepMs: 0,
      });
      // Speakers alternate (User + Assistant = 2 distinct) → NOT declined,
      // extraction proceeds, and the warn names the folded label.
      expect(result.pages_skipped_unrecognized_speaker).toBe(0);
      expect(result.pages_processed).toBe(1);
      expect(warns.some((w) => w.includes('folded unrecognized heading(s) [Claude]') && w.includes('proceeding'))).toBe(true);
    } finally {
      (process.stderr as unknown as { write: unknown }).write = origWrite;
    }
  });

  test('NO REGRESSION: a single-speaker page with an unfenced doc heading (## Notes) is warn-only and still extracts', async () => {
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default',
      slug: 'conversations/notes-journal-example',
      sleepMs: 0,
    });
    // 'Notes' is stoplisted → not speaker-shaped → no decline, extraction
    // proceeds through the normal pipeline (eng F3: the bare
    // "non-empty + degenerate speakers" rule would have false-declined this).
    expect(result.pages_skipped_unrecognized_speaker).toBe(0);
    expect(result.pages_processed).toBe(1);
    expect(result.segments_processed).toBeGreaterThanOrEqual(1);
  });
});
