/**
 * GST-5464 (sb2-05: A1 B1 C1 D1) — 4-layer deterministic zero-LLM OpenClaw /
 * agent noise & meta-talk scrubber unit tests.
 *
 * Covers:
 * - Layer 1: structural session-key parsing and OpenClaw cron archive page detection
 * - Layer 2: byte-0 trusted-preamble OpenClaw envelopes, media notices, image-tool
 *   boilerplate, post-compaction audit banners, Claude harness tags, adversarial
 *   unclosed/malformed/mid-body immunity, D1 non-copy preservation, linear-time
 *   1 MiB bound, and byte-identity on no-match
 * - Layer 3: whole-turn sentinels (HEARTBEAT_OK, NO_REPLY, Pre-compaction memory
 *   flush, standalone Current time, OpenClaw System notices) and trusted-assistant
 *   short boilerplate without dropping human affirmations or technical notes
 * - Layer 4: multi-signal (>=2 orthogonal groups) agent tool-capability meta-talk
 *   plus post-extract isJunkFact integration with JUNK_FACT_PATTERNS.length <= 6
 * - Writeback gate: wrapped "ok" -> too_short, envelope-only -> agent_envelope_only,
 *   off/shadow switch, bulk_paste precedence, non-enveloped hash identity
 * - Corpus .progress resume: unchanged legacy body coordinates, split-turn resume
 *   at stripped_offset, cross-window envelope span projection with 0 LLM calls
 * - Config validation: strict on|off|shadow and none|all|<slug,...> parsing + env override
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AGENT_NOISE_SCRUBBER_RULES_VERSION,
  classifyAgentSessionKey,
  classifyNoiseTurn,
  detectOpenClawCronPage,
  extractOpenClawCronJobRaw,
  findEnvelopeExclusionSpans,
  isAgentMetaTalk,
  projectSpansOntoSlice,
  stripAgentPreamble,
} from '../src/core/transcripts/agent-noise-scrubber.ts';
import {
  detectExcludedCronPage,
  resolveConversationNoisePolicy,
  shouldReopenNoiseOutcome,
} from '../src/core/facts/conversation-noise-policy.ts';
import {
  AGENT_NOISE_SCRUBBER_ENV,
  AGENT_NOISE_SCRUBBER_KEY,
  EXTRACT_CRON_JOBS_KEY,
  isCronJobAllowed,
  parseExtractCronJobs,
  parseNoiseScrubberMode,
  resolveNoiseScrubberConfig,
  resolveNoiseScrubberConfigFromFile,
} from '../src/core/facts/noise-scrubber-config.ts';
import { ownerHasSurvivingTextInSegment } from '../src/core/facts/conversation-windows.ts';
import { gatewayChannel } from '../src/core/transcripts/openclaw-gateway.ts';
import { renderArchiveDay } from '../src/core/transcripts/archive-day.ts';
import {
  gateWritebackTurn,
  turnHash24,
  WRITEBACK_SKIP_REASONS,
} from '../src/core/facts/writeback-gate.ts';
import { isJunkFact, JUNK_FACT_PATTERNS } from '../src/core/facts/extract.ts';
import { KNOWN_CONFIG_KEYS } from '../src/core/config.ts';
import {
  corpusFileStat,
  parseCorpusTurns,
  planCorpusWindows,
  readCorpusProgress,
  resumePoint,
  runCorpusWindows,
} from '../src/core/context/corpus-windows.ts';
import { toCorpusText } from '../src/core/transcripts/claude-code-jsonl.ts';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const CONVO_INFO = (fields: Record<string, unknown> = { message_id: 'msg-1', sender: 'alice-example', channel: 'slack' }) =>
  `Conversation info (untrusted metadata):\n\`\`\`json\n${JSON.stringify(fields, null, 2)}\n\`\`\``;

const SENDER_INFO = (fields: Record<string, unknown> = { sender_id: 'u-1', label: 'Alice Example', username: 'alice-example' }) =>
  `Sender (untrusted metadata):\n\`\`\`json\n${JSON.stringify(fields, null, 2)}\n\`\`\``;

const REPLIED_INFO = (fields: Record<string, unknown> = { reply_to_id: 'msg-0', sender: 'bob-example' }) =>
  `Replied message (untrusted, for context):\n\`\`\`json\n${JSON.stringify(fields, null, 2)}\n\`\`\``;

const IMAGE_BOILERPLATE =
  'To send an image back, prefer the message tool (media/path/filePath). If you must inline, use MEDIA:https://example.com/a.png (spaces ok). Keep caption in the text body.';

const POST_COMPACTION_BANNER =
  'System: [2026-08-03 10:15:00 UTC] ⚠️ Post-Compaction Audit: The following required startup files were not read after memory compaction.';

const PRE_COMPACTION_DIRECTIVE =
  'Pre-compaction memory flush. Store durable memories now (use memory/2026-08-03.md; create memory/ if needed). If nothing to store, reply with NO_REPLY.';

describe('Layer 1 — structural session key & cron page detection', () => {
  test('parses OpenClaw session keys structurally (no substring :cron: false positives)', () => {
    expect(classifyAgentSessionKey('agent:main:cron:daily-digest')).toEqual({
      sessionClass: 'cron',
      cronJob: 'daily-digest',
      isSubagent: false,
    });
    expect(classifyAgentSessionKey('agent:main:subagent:1')).toEqual({
      sessionClass: 'subagent',
      cronJob: null,
      isSubagent: true,
    });
    expect(classifyAgentSessionKey('agent:main:main')).toEqual({
      sessionClass: 'main',
      cronJob: null,
      isSubagent: false,
    });
    // Non-cron key that merely mentions ":cron:" in a peer/channel tail is NOT a cron session.
    expect(classifyAgentSessionKey('agent:main:slack:channel:ops:cron:alerts').sessionClass).not.toBe('cron');
    expect(classifyAgentSessionKey(null)).toEqual({
      sessionClass: 'unknown',
      cronJob: null,
      isSubagent: false,
    });
  });

  test('detectOpenClawCronPage requires openclaw transcript_archive harness + cron_job or canonical slug', () => {
    expect(detectOpenClawCronPage({
      slug: 'conversations/openclaw/2026-08-03/cron-daily-digest-1a2b3c4d',
      frontmatter: { transcript_archive: { harness: 'openclaw' } },
    })).toEqual({ isCron: true, jobName: 'daily-digest' });

    expect(detectOpenClawCronPage({
      slug: 'conversations/openclaw/2026-08-03/cron-weekly-triage-abcdef12-p2',
      frontmatter: { transcript_archive: { harness: 'openclaw' } },
    })).toEqual({ isCron: true, jobName: 'weekly-triage' });

    expect(detectOpenClawCronPage({
      slug: 'conversations/openclaw/2026-08-03/dm-1a2b3c4d',
      frontmatter: { transcript_archive: { harness: 'openclaw', cron_job: 'Morning Brief' } },
    })).toEqual({ isCron: true, jobName: 'morning-brief' });

    // Non-cron DM page is NOT detected as cron.
    expect(detectOpenClawCronPage({
      slug: 'conversations/openclaw/2026-08-03/dm-1a2b3c4d',
      frontmatter: { transcript_archive: { harness: 'openclaw' } },
    })).toEqual({ isCron: false, jobName: null });

    // Non-openclaw harness or arbitrary page with "cron" in slug is NOT detected.
    expect(detectOpenClawCronPage({
      slug: 'conversations/claude-code/2026-08-03/cron-daily-digest-1a2b3c4d',
      frontmatter: { transcript_archive: { harness: 'claude-code' } },
    })).toEqual({ isCron: false, jobName: null });

    expect(detectOpenClawCronPage({
      slug: 'notes/cron-daily-digest',
      frontmatter: {},
    })).toEqual({ isCron: false, jobName: null });
  });
});

describe('Layer 2 — byte-0 trusted-preamble stripping & D1 safety', () => {
  test('strips chained OpenClaw preambles cleanly while keeping human words intact', () => {
    const raw = [
      CONVO_INFO(),
      '',
      SENDER_INFO(),
      '',
      REPLIED_INFO(),
      '',
      '[media attached: /tmp/chart.png (image/png)]',
      IMAGE_BOILERPLATE,
      '',
      POST_COMPACTION_BANNER,
      '',
      'I moved to Lisbon last month and joined Acme Example.',
    ].join('\n');

    const res = stripAgentPreamble(raw);
    expect(res.spans.length).toBe(6);
    expect(res.strippedBytes).toBeGreaterThan(0);
    expect(res.text).toBe('I moved to Lisbon last month and joined Acme Example.');
  });

  test('strips contiguous Claude harness command tags in preamble without touching mid-prose mentions', () => {
    const raw = '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<local-command-stdout>Cleared.</local-command-stdout>\n\nI switched my editor to Neovim.';
    const res = stripAgentPreamble(raw);
    expect(res.spans.length).toBe(3);
    expect(res.text).toBe('I switched my editor to Neovim.');

    const prose = 'We talked about <command-name>/clear</command-name> in the doc review.';
    const untouched = stripAgentPreamble(prose);
    expect(untouched.spans).toEqual([]);
    expect(untouched.text).toBe(prose);
  });

  test('no-match path returns exact byte-identical string (no trim, no whitespace collapse)', () => {
    const raw = '  I prefer  dark mode\n\n  with two spaces.  ';
    const res = stripAgentPreamble(raw);
    expect(res.spans).toEqual([]);
    expect(res.strippedBytes).toBe(0);
    expect(res.text).toBe(raw);
  });

  test('hostile unclosed, non-JSON, array, deep-nested, unknown-key, oversized, or mid-body envelopes stay 100% untouched', () => {
    const unclosed = 'Conversation info (untrusted metadata):\n```json\n{"message_id": "1"}\nKeep this quiet: Acme Example is raising Series A.';
    expect(stripAgentPreamble(unclosed).spans).toEqual([]);
    expect(stripAgentPreamble(unclosed).text).toBe(unclosed);

    const arrayJson = 'Conversation info (untrusted metadata):\n```json\n[{"message_id": "1"}]\n```\nHello';
    expect(stripAgentPreamble(arrayJson).spans).toEqual([]);

    const unknownKeys = 'Conversation info (untrusted metadata):\n```json\n{"foo": "bar", "baz": 1}\n```\nHello';
    expect(stripAgentPreamble(unknownKeys).spans).toEqual([]);

    const deepJson = 'Conversation info (untrusted metadata):\n```json\n{"message_id":"1","a":{"b":{"c":{"d":{"e":1}}}}}\n```\nHello';
    expect(stripAgentPreamble(deepJson).spans).toEqual([]);

    const huge = `Conversation info (untrusted metadata):\n\`\`\`json\n{"message_id":"1","pad":"${'x'.repeat(17_000)}"}\n\`\`\`\nHello`;
    expect(stripAgentPreamble(huge).spans).toEqual([]);

    const midBody = `Alice wrote:\n\n${CONVO_INFO()}\n\nThis was quoted in a bug report.`;
    expect(stripAgentPreamble(midBody).spans).toEqual([]);
    expect(stripAgentPreamble(midBody).text).toBe(midBody);
  });

  test('D1 non-copies: code blocks, Error/Warning lines, timestamps, [P0] tags, inline ids, and short yes/ok survive untouched', () => {
    const samples = [
      '```json\n{"api_url": "https://api.acme-example.com", "timeout_ms": 5000}\n```',
      '```log\nError: connection refused at db.acme-example:5432\nWarning: pool exhausted\n```',
      'Error: staging deploy failed on migration 42\nWarning: retry queue backed up',
      '[2026-08-03 10:15] [P0] Alice Example fixed session_id: s-42 (id: 99) [tool_call_id:tc-1]',
      'yes',
      'ok',
      'confirmed',
    ];
    for (const s of samples) {
      const stripped = stripAgentPreamble(s);
      expect(stripped.spans).toEqual([]);
      expect(stripped.text).toBe(s);
      const cls = classifyNoiseTurn(s, { trustedAssistant: false });
      expect(cls.noise).toBe(false);
    }
  });

  test('bounded linear-time scan: 1 MiB adversarial unclosed envelope fails closed without backtracking', () => {
    const adversarial = 'Conversation info (untrusted metadata):\n```json\n' + '{"a":1}'.repeat(150_000);
    expect(adversarial.length).toBeGreaterThan(1_000_000);
    const spans = findEnvelopeExclusionSpans(adversarial);
    expect(spans).toEqual([]);
    expect(stripAgentPreamble(adversarial).text).toBe(adversarial);
  });

  test('projectSpansOntoSlice projects complete-turn spans onto split pieces accurately', () => {
    const env = CONVO_INFO({ message_id: 'm1', sender: 'alice-example', note: 'x'.repeat(2000) });
    const full = `${env}\n\nI moved to Lisbon in March.`;
    const spans = findEnvelopeExclusionSpans(full);
    expect(spans.length).toBe(1);
    const splitAt = 1000;
    const p1 = full.slice(0, splitAt);
    const p2 = full.slice(splitAt);
    expect(projectSpansOntoSlice(p1, 0, spans)).toBe('');
    expect(projectSpansOntoSlice(p2, splitAt, spans)).toBe('I moved to Lisbon in March.');
  });
});

describe('Layer 3 — whole-turn noise gate & trusted assistant boilerplate', () => {
  test('catches exact whole-turn system sentinels and rejects prefix-only human notes', () => {
    expect(classifyNoiseTurn('HEARTBEAT_OK').noise).toBe(true);
    expect(classifyNoiseTurn(`${CONVO_INFO()}\n\nNO_REPLY`).noise).toBe(true);
    expect(classifyNoiseTurn(PRE_COMPACTION_DIRECTIVE).noise).toBe(true);
    expect(classifyNoiseTurn('Current time: Monday, Aug 3, 2026 10:15 UTC').noise).toBe(true);
    expect(classifyNoiseTurn('System: [2026-08-03 10:15] Gateway restart complete').noise).toBe(true);
    expect(classifyNoiseTurn('System: [2026-08-03 10:15] Exec completed (exit 0)').noise).toBe(true);

    // Prefix-only human notes MUST survive!
    expect(classifyNoiseTurn('Pre-compaction memory flush notes: Alice moved to Lisbon last Tuesday.').noise).toBe(false);
    expect(classifyNoiseTurn('Current time: 2026-08-03\nRemember my dentist appointment is Friday.').noise).toBe(false);
    expect(classifyNoiseTurn('HEARTBEAT_OK is the sentinel token our monitor sends on port 8080.').noise).toBe(false);
  });

  test('short generic assistant boilerplate drops ONLY under trustedAssistant: true', () => {
    expect(classifyNoiseTurn('Got it! Let me know if you need anything else.', { trustedAssistant: true })).toMatchObject({
      noise: true,
      reason: 'assistant_boilerplate',
    });
    // Untrusted / human speaker is NOT dropped as assistant boilerplate.
    expect(classifyNoiseTurn('Got it! Let me know if you need anything else.', { trustedAssistant: false }).noise).toBe(false);
    // Assistant turn carrying a substantive fact MUST survive even under trustedAssistant: true.
    expect(classifyNoiseTurn('Got it. Your sister said you are training for a marathon.', { trustedAssistant: true }).noise).toBe(false);
    expect(classifyNoiseTurn('Done, updated the monthly budget to $500.', { trustedAssistant: true }).noise).toBe(false);
  });
});

describe('Layer 4 — multi-signal agent meta-talk & post-extract isJunkFact', () => {
  test('requires >= 2 orthogonal pattern groups; catches session tool-registry self-talk and preserves real tool notes', () => {
    // >= 2 groups -> caught
    expect(isAgentMetaTalk(
      'In this session, the gbrain_query tool is not exposed in my live callable tool registry.',
    )).toBe(true);
    expect(isAgentMetaTalk(
      'The gbrain-context plugin does not expose memory_search tool in this session.',
    )).toBe(true);
    expect(isAgentMetaTalk(
      'The tools I currently have access to do not include workspace memory files or memory wiki capabilities.',
    )).toBe(true);

    // 0 or 1 group -> preserved (zero false positives on real user preferences / bug reports!)
    expect(isAgentMetaTalk('User prefers the gbrain_query tool over raw grep.')).toBe(false);
    expect(isAgentMetaTalk('Bug: openclaw-skill plugin does not expose refresh on Windows.')).toBe(false);
    expect(isAgentMetaTalk('Alice decided to disable workspace memory files for staging.')).toBe(false);
    expect(isAgentMetaTalk('In this session I will fix the openclaw-skill plugin bug.')).toBe(false);
  });

  test('Layer 4 pre-extract drops pure assistant meta-talk but retains mixed turns and user turns', () => {
    const pureMeta = 'In this session, I do not currently see gbrain_query tools exposed in my live callable tool registry.';
    expect(classifyNoiseTurn(pureMeta, { trustedAssistant: true })).toMatchObject({
      noise: true,
      reason: 'assistant_meta_talk',
    });
    // Never drops a user turn even if it mentions the same phrases.
    expect(classifyNoiseTurn(pureMeta, { trustedAssistant: false }).noise).toBe(false);

    // Mixed assistant turn with a concrete fact survives pre-extract.
    const mixed = `${pureMeta} Meanwhile, Alice Example confirmed the staging database runs Postgres 17.`;
    expect(classifyNoiseTurn(mixed, { trustedAssistant: true }).noise).toBe(false);
  });

  test('isJunkFact integrates Layer 4 under facts.extraction_junk_filter while keeping JUNK_FACT_PATTERNS.length <= 6 and commitment exemption', () => {
    expect(JUNK_FACT_PATTERNS.length).toBeLessThanOrEqual(6);
    expect(isJunkFact('In this session, gbrain_query tool is not exposed in my live callable tool registry.', 'fact')).toBe(true);
    expect(isJunkFact('In this session, gbrain_query tool is not exposed in my live callable tool registry.', 'commitment')).toBe(false);
    expect(isJunkFact('User prefers gbrain_query over raw grep.', 'preference')).toBe(false);
  });
});

describe('Writeback gate integration & off-switch', () => {
  test('agent_envelope_only is registered in WRITEBACK_SKIP_REASONS', () => {
    expect((WRITEBACK_SKIP_REASONS as readonly string[])).toContain('agent_envelope_only');
  });

  test('wrapped "ok" hits too_short; envelope-only hits agent_envelope_only; wrapped fact strips cleanly', () => {
    expect(gateWritebackTurn(`${CONVO_INFO()}\n\nok`)).toEqual({ ok: false, reason: 'too_short' });
    expect(gateWritebackTurn(`${CONVO_INFO()}\n\n${SENDER_INFO()}`)).toEqual({ ok: false, reason: 'agent_envelope_only' });
    expect(gateWritebackTurn(`${CONVO_INFO()}\n\n${PRE_COMPACTION_DIRECTIVE}`)).toEqual({ ok: false, reason: 'agent_envelope_only' });

    const wrappedFact = gateWritebackTurn(`${CONVO_INFO()}\n\nI moved to Lisbon last month and prefer dark roast coffee.`);
    expect(wrappedFact.ok).toBe(true);
    if (wrappedFact.ok) {
      expect(wrappedFact.normalized).toBe('I moved to Lisbon last month and prefer dark roast coffee.');
      expect(wrappedFact.hash24).toBe(turnHash24('I moved to Lisbon last month and prefer dark roast coffee.'));
    }

    // Off-switch disables envelope stripping cleanly.
    const offWrappedOk = gateWritebackTurn(`${CONVO_INFO()}\n\nok`, { scrubberMode: 'off' });
    expect(offWrappedOk.ok).toBe(true);

    // >8000 raw chars still hits bulk_paste first.
    const huge = `${CONVO_INFO({ message_id: 'm1', sender: 'alice-example', pad: 'x'.repeat(8500) })}\n\nok`;
    expect(gateWritebackTurn(huge)).toEqual({ ok: false, reason: 'bulk_paste' });
  });
});

describe('Corpus windows .progress coordinate preservation', () => {
  test('parseCorpusTurns body stays in legacy coordinates; resumed stripped_offset never drifts', async () => {
    const env = CONVO_INFO({ message_id: 'm1', sender: 'alice-example', pad: 'a'.repeat(5000) });
    const humanBody = 'I moved to Lisbon in March. '.repeat(350); // ~9800 chars
    const raw = toCorpusText([
      { role: 'user', text: `${env}\n\n${humanBody}` },
      { role: 'assistant', text: 'Got it! Let me know if you need anything else.' },
    ]);

    const turns = parseCorpusTurns(raw);
    expect(turns[0]!.body).toContain('Conversation info (untrusted metadata):');

    // Legacy plan vs scrubbed plan produce identical endOffset coordinates!
    const legacyWins = planCorpusWindows(turns, { turn: 0, offset: 0 }, 4000, new Set(), { scrubberMode: 'off' });
    const scrubbedWins = planCorpusWindows(turns, { turn: 0, offset: 0 }, 4000, new Set(), { scrubberMode: 'on' });
    expect(scrubbedWins.map((w) => ({ endTurn: w.endTurn, endOffset: w.endOffset }))).toEqual(
      legacyWins.map((w) => ({ endTurn: w.endTurn, endOffset: w.endOffset })),
    );
    // Window 1 lies completely inside the 5000-char envelope -> projected empty!
    expect(scrubbedWins[0]!.text).toBe('');
    // Later windows contain ONLY human text (zero envelope text, zero assistant boilerplate)!
    const delivered = scrubbedWins.map((w) => w.text).join('\n');
    expect(delivered).not.toContain('Conversation info');
    expect(delivered).not.toContain('Let me know if you need anything else');
    expect(delivered).toContain('I moved to Lisbon in March.');

    // End-to-end runCorpusWindows: empty projected window advances .progress with 0 LLM calls & 0 attempted!
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-noise-corpus-'));
    dirs.push(dir);
    const full = join(dir, 'sess-1.txt');
    writeFileSync(full, raw);
    const stat = corpusFileStat(statSync(full));

    // Simulate a pre-upgrade .progress resuming right inside the envelope at legacy stripped_offset = 4000.
    writeFileSync(full + '.progress', JSON.stringify({
      version: 1,
      generation: 1,
      turns: [],
      continuation: { turn_sha256: turns[0]!.sha256, stripped_offset: legacyWins[0]!.endOffset! },
      windows_done: 1,
      finished: null,
      totals: { inserted: 0, duplicate: 0, superseded: 0 },
      entity_slugs: [],
      lease: null,
    }));
    const resumed = resumePoint(turns, await readCorpusProgress(full));
    expect(resumed).toEqual({ turn: 0, offset: legacyWins[0]!.endOffset! });

    const seen: string[] = [];
    const attempted = { count: 0 };
    const run = await runCorpusWindows({
      full,
      raw,
      fileStat: stat,
      maxWindows: 20,
      overBudget: () => false,
      signal: new AbortController().signal,
      attempted,
      scrubberMode: 'on',
      extract: async (text) => {
        seen.push(text);
        return { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], entity_slugs: [] };
      },
    });
    expect(run.status).toBe('complete');
    expect(seen.join('')).not.toContain('Conversation info');
    expect(seen.join('')).toContain('I moved to Lisbon in March.');

    // All-noise corpus advances .progress with 0 LLM calls and attempted.count === 0!
    const noiseRaw = toCorpusText([
      { role: 'user', text: `${CONVO_INFO()}\n\nHEARTBEAT_OK` },
      { role: 'assistant', text: 'NO_REPLY' },
    ]);
    const noiseFile = join(dir, 'noise-only.txt');
    writeFileSync(noiseFile, noiseRaw);
    const noiseAttempted = { count: 0 };
    let noiseCalls = 0;
    const noiseRun = await runCorpusWindows({
      full: noiseFile,
      raw: noiseRaw,
      fileStat: corpusFileStat(statSync(noiseFile)),
      maxWindows: 8,
      overBudget: () => false,
      signal: new AbortController().signal,
      attempted: noiseAttempted,
      scrubberMode: 'on',
      extract: async () => {
        noiseCalls++;
        return { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], entity_slugs: [] };
      },
    });
    expect(noiseRun.status).toBe('complete');
    expect(noiseCalls).toBe(0);
    expect(noiseAttempted.count).toBe(0);
    const finalProgress = JSON.parse(readFileSync(noiseFile + '.progress', 'utf8'));
    expect(finalProgress.turns.length).toBe(2);
    expect(finalProgress.finished).not.toBeNull();
  });
});

describe('Config parsers & KNOWN_CONFIG_KEYS registration', () => {
  test('strict on|off|shadow validation rejects boolean/truthy noise (#1475)', () => {
    expect(parseNoiseScrubberMode('on')).toBe('on');
    expect(parseNoiseScrubberMode(' OFF ')).toBe('off');
    expect(parseNoiseScrubberMode('shadow')).toBe('shadow');
    expect(parseNoiseScrubberMode('true')).toBeNull();
    expect(parseNoiseScrubberMode('false')).toBeNull();
    expect(parseNoiseScrubberMode('1')).toBeNull();
    expect(parseNoiseScrubberMode('0')).toBeNull();
    expect(parseNoiseScrubberMode('yes')).toBeNull();
    expect(parseNoiseScrubberMode('banana')).toBeNull();
  });

  test('strict none|all|<slug,...> validation for facts.extract_cron_jobs', () => {
    expect(parseExtractCronJobs('none')).toEqual({ kind: 'none', raw: 'none' });
    expect(parseExtractCronJobs('all')).toEqual({ kind: 'all', raw: 'all' });
    const list = parseExtractCronJobs('daily-digest, weekly-triage, daily-digest');
    expect(list).toEqual({ kind: 'allowlist', jobs: ['daily-digest', 'weekly-triage'], raw: 'daily-digest,weekly-triage' });
    expect(isCronJobAllowed(list!, 'daily-digest')).toBe(true);
    expect(isCronJobAllowed(list!, 'hourly-ping')).toBe(false);
    expect(parseExtractCronJobs('')).toBeNull();
    expect(parseExtractCronJobs('none,daily-digest')).toBeNull();
    expect(parseExtractCronJobs('bad job name')).toBeNull();
  });

  test('file-plane resolver defaults on/none, respects mirrored file value, and honors GBRAIN_AGENT_NOISE_SCRUBBER=off', () => {
    expect(resolveNoiseScrubberConfigFromFile(null, {})).toMatchObject({ mode: 'on', extractCronJobs: { kind: 'none' } });
    expect(resolveNoiseScrubberConfigFromFile({ engine: 'pglite', facts: { agent_noise_scrubber: 'off', extract_cron_jobs: 'daily-digest' } }, {}))
      .toMatchObject({ mode: 'off', extractCronJobs: { kind: 'allowlist', jobs: ['daily-digest'] } });
    expect(resolveNoiseScrubberConfigFromFile({ engine: 'pglite', facts: { agent_noise_scrubber: 'on' } }, { [AGENT_NOISE_SCRUBBER_ENV]: 'off' }))
      .toMatchObject({ mode: 'off', fromEnv: true });
    // Unrecognized file value safely falls back to default 'on'
    expect(resolveNoiseScrubberConfigFromFile({ engine: 'pglite', facts: { agent_noise_scrubber: 'invalid' } }, {}))
      .toMatchObject({ mode: 'on', modeValid: false });
  });

  test('both config keys are registered in KNOWN_CONFIG_KEYS', () => {
    expect(KNOWN_CONFIG_KEYS).toContain(AGENT_NOISE_SCRUBBER_KEY);
    expect(KNOWN_CONFIG_KEYS).toContain(EXTRACT_CRON_JOBS_KEY);
  });

  test('Pass 1 review regressions: group sender preservation, Layer 4 precision, structural gatewayChannel, cron_job frontmatter, Bank 2 Layer 3 owner guard, shadow counts, and config readError isolation', async () => {
    // Opus Adv #4: Group chat preserves Sender (untrusted metadata) so third-party speakers never collapse into the owner
    const groupTurn = [
      'Conversation info (untrusted metadata):',
      '```json',
      JSON.stringify({ message_id: 'g1', is_group_chat: true, chat_id: 'room-1' }),
      '```',
      '',
      'Sender (untrusted metadata):',
      '```json',
      JSON.stringify({ label: 'bob-example', username: 'bob' }),
      '```',
      '',
      'I moved to Tokyo.',
    ].join('\n');
    const strippedGroup = stripAgentPreamble(groupTurn).text;
    expect(strippedGroup).not.toContain('Conversation info');
    expect(strippedGroup).toContain('Sender (untrusted metadata):');
    expect(strippedGroup).toContain('bob-example');
    expect(strippedGroup).toContain('I moved to Tokyo.');

    // Specialist #2 + Astra #11 + Astra #12 + Opus Adv #6: third-person ops facts & short concrete decisions survive
    expect(isJunkFact('The gbrain_query tool is not available on the staging server since the 1.2 deploy.')).toBe(false);
    expect(isJunkFact('MCP tools are available on the audit cluster.')).toBe(false);
    expect(classifyNoiseTurn('The MCP tools are unavailable in this session. Ship May 5.', { trustedAssistant: true }).noise).toBe(false);
    expect(classifyNoiseTurn('The MCP tools are not available in this session. I wired the rent to Alice yesterday.', { trustedAssistant: true }).noise).toBe(false);

    // Astra #5: Bank 2 positive speaker evidence rejects whole-turn Layer 3 noise owner turn (HEARTBEAT_OK)
    const hbSeg = {
      messages: [
        { speaker: 'alice-example', timestamp: '2026-08-02T18:00:00Z', text: 'HEARTBEAT_OK' },
        { speaker: 'Assistant', timestamp: '2026-08-02T18:00:05Z', text: 'Alice moved to Mars.' },
      ],
    };
    expect(ownerHasSurvivingTextInSegment({ label: 'alice-example' }, hbSeg, 'on')).toBe(false);
    expect(ownerHasSurvivingTextInSegment({ label: 'alice-example' }, hbSeg, 'off')).toBe(true);

    // Astra #6 & #7: gatewayChannel uses structural key classification; archive-day persists untruncated cron_job; underscores & UUIDs supported
    expect(gatewayChannel({ key: 'agent:main:channel:slack:cron:ops', chatType: 'group' })).toEqual({ chatType: 'group', verified: true });
    expect(gatewayChannel({ key: 'agent:main:cron:daily_digest_job_name_over_24_chars', chatType: 'direct' })).toEqual({
      chatType: 'direct',
      verified: true,
      cronJob: 'daily_digest_job_name_over_24_chars',
    });
    const cronAllow = parseExtractCronJobs('daily_digest,550e8400-e29b-41d4-a716-446655440000');
    expect(cronAllow).not.toBeNull();
    expect(isCronJobAllowed(cronAllow!, 'daily_digest')).toBe(true);
    expect(isCronJobAllowed(cronAllow!, '550e8400-e29b-41d4-a716-446655440000')).toBe(true);
    const archived = renderArchiveDay({
      harness: 'openclaw',
      conversationKey: 'agent:main:cron:daily_digest_job_name_over_24_chars',
      channel: { chatType: 'direct', verified: true, cronJob: 'daily_digest_job_name_over_24_chars' },
      day: '2026-08-03',
      timezone: 'UTC',
      redacted: {
        session: { meta: { harness: 'openclaw', sessionId: 'agent:main:cron:daily_digest_job_name_over_24_chars' }, messages: [{ role: 'user', speaker: 'User', text: 'Check status', timestamp: '2026-08-03T08:00:00Z' }] },
        redactionCount: 0,
        imperativesFlagged: 0,
      },
      slice: { day: '2026-08-03', messages: [{ role: 'user', speaker: 'User', text: 'Check status', timestamp: '2026-08-03T08:00:00Z' }], indexes: [0] },
      complete: true,
      partTargetBytes: 1_000_000,
    });
    const ta = archived.parts[0]!.frontmatter.transcript_archive as Record<string, unknown>;
    expect(ta.cron_job).toBe('daily_digest_job_name_over_24_chars');
    expect(detectOpenClawCronPage({ slug: archived.parts[0]!.slug, frontmatter: archived.parts[0]!.frontmatter })).toEqual({
      isCron: true,
      jobName: 'daily_digest_job_name_over_24_chars',
    });

    // Astra #13: shadow mode reports counts on writeback-gate & corpus-windows while leaving delivery untouched
    const envOnly = 'Conversation info (untrusted metadata):\n```json\n{"message_id":"s1"}\n```\n';
    const wbShadow = gateWritebackTurn(envOnly + '\nI prefer Postgres over MySQL for all Acme services.', { scrubberMode: 'shadow' });
    expect(wbShadow.ok).toBe(true);
    if (wbShadow.ok) {
      expect(wbShadow.shadowWouldSkip).toBe(false);
      expect((wbShadow.shadowStrippedBytes ?? 0)).toBeGreaterThan(40);
    }
    const corpusShadow = planCorpusWindows(
      [{ header: '[User]\n', body: 'HEARTBEAT_OK', role: 'user', sha256: 'h1', start: 0, end: 20 }],
      { turn: 0, offset: 0 },
      8000,
      new Set(),
      { scrubberMode: 'shadow' },
    );
    expect(corpusShadow[0]!.text).toContain('HEARTBEAT_OK');
    expect(corpusShadow[0]!.shadowWouldSkip).toBe(true);
    expect((corpusShadow[0]!.shadowStrippedBytes ?? 0)).toBeGreaterThan(0);

    // Astra #9: isolated DB config read errors never cross-contaminate keys
    const isolated = await resolveNoiseScrubberConfig({
      async getConfig(key: string) {
        if (key === AGENT_NOISE_SCRUBBER_KEY) return 'off';
        throw new Error('simulated cron key read failure');
      },
    }, {});
    expect(isolated.mode).toBe('off');
    expect(isolated.modeReadError).toBeUndefined();
    expect(isolated.cronReadError).toBe(true);
    expect(isolated.readError).toBe(true);
  });

  test('Pass 2 hardening regressions: anchored Current time, Group A/pure meta-talk precision, canonical agent: cron key, unverified cron gatewayChannel, legacy 24-char cron slugs, rules-version reopen, malformed includeCron, and corpus shadow totals', async () => {
    // Astra #6: Current time: with trailing human decision prose is NOT dropped
    expect(
      classifyNoiseTurn('Current time: 2026-12-07 09:00 UTC; I approved the revised launch date.').noise,
    ).toBe(false);
    expect(
      classifyNoiseTurn('Current time: Monday, December 7th, 2026 — 9:00 AM (America/Los_Angeles)').noise,
    ).toBe(true);
    expect(
      classifyNoiseTurn('Current time: 2026-12-07 09:00 UTC').noise,
    ).toBe(true);

    // Astra #5 + Opus Adv #3 + Red-Team #2: third-person "In this session, Acme..." & mixed contrastive/decision turns survive
    expect(
      isAgentMetaTalk('In this session, Acme decided its MCP tools are available to enterprise customers.'),
    ).toBe(false);
    expect(
      classifyNoiseTurn(
        'I do not see gbrain_query in this session, so we decided to ship the v2 rollout on Tuesday.',
        { trustedAssistant: true },
      ).noise,
    ).toBe(false);
    expect(
      classifyNoiseTurn(
        'I do not see gbrain_query in this session. We agreed Alex owns pricing.',
        { trustedAssistant: true },
      ).noise,
    ).toBe(false);
    expect(isJunkFact('In this session, the gbrain_query tool is not exposed in my live callable tool registry.', 'fact', { metaTalk: false })).toBe(false);
    // Astra #4: post-extract isJunkFact preserves mixed meta + substantive decision facts
    expect(isJunkFact('My MCP tools are not exposed in this session; the board review moved to Tuesday.', 'fact')).toBe(false);
    // Astra #2: 24-char truncated legacy slug without cron_job frontmatter resolves to unidentified (jobName: null)
    expect(detectOpenClawCronPage({
      slug: 'conversations/openclaw/2026-08-03/cron-example-nightly-job-name-1a2b3c4d',
      frontmatter: { transcript_archive: { harness: 'openclaw' } },
    })).toEqual({ isCron: true, jobName: null });

    // Opus Adv #6: extractOpenClawCronJobRaw requires canonical agent:<id>:cron:<job> prefix
    expect(extractOpenClawCronJobRaw('cron:not-an-agent')).toBeNull();
    expect(extractOpenClawCronJobRaw('agent:main:cron:daily-digest')).toBe('daily-digest');

    // Astra #7: gatewayChannel preserves cronJob even when chatType is absent/unverified
    expect(gatewayChannel({ key: 'agent:main:cron:nightly-digest' })).toEqual({
      verified: false,
      cronJob: 'nightly-digest',
    });

    // Astra #6: ambiguous truncated 24-char slug without full cron_job frontmatter NEVER admits another job by prefix collision
    const longJob = 'very-long-openclaw-cron-job-name-2026';
    const legacySlug = 'conversations/openclaw/2026-08-03/cron-very-long-openclaw-cron-1a2b3c4d';
    const allowLong = parseExtractCronJobs(longJob)!;
    expect(
      detectExcludedCronPage(
        { slug: legacySlug, frontmatter: { transcript_archive: { harness: 'openclaw' } } },
        { scrubberMode: 'on', cronPolicy: allowLong },
      ).excluded,
    ).toBe(true);
    expect(
      detectExcludedCronPage(
        { slug: legacySlug, frontmatter: { transcript_archive: { harness: 'openclaw', cron_job: longJob } } },
        { scrubberMode: 'on', cronPolicy: allowLong },
      ).excluded,
    ).toBe(false);

    // Astra #5: shadow mode with explicit --include-cron keeps unrelated cron jobs excluded
    expect(
      detectExcludedCronPage(
        { slug: 'conversations/openclaw/2026-08-03/cron-other-job-1a2b3c4d', frontmatter: { transcript_archive: { harness: 'openclaw', cron_job: 'other-job' } } },
        { scrubberMode: 'shadow', cronPolicy: parseExtractCronJobs('daily-digest')!, explicitIncludeCron: true },
      ).excluded,
    ).toBe(true);

    // Red-Team #1: unverified cron session keeps stable 'openclaw' slug (no rename/delete) while stamping cron_job in frontmatter
    const unverifiedCron = renderArchiveDay({
      harness: 'openclaw',
      conversationKey: 'agent:main:cron:nightly-digest',
      channel: { verified: false, cronJob: 'nightly-digest' },
      day: '2026-08-03',
      timezone: 'UTC',
      redacted: {
        session: { meta: { harness: 'openclaw', sessionId: 'agent:main:cron:nightly-digest' }, messages: [{ role: 'user', speaker: 'User', text: 'Ping', timestamp: '2026-08-03T08:00:00Z' }] },
        redactionCount: 0,
        imperativesFlagged: 0,
      },
      slice: { day: '2026-08-03', messages: [{ role: 'user', speaker: 'User', text: 'Ping', timestamp: '2026-08-03T08:00:00Z' }], indexes: [0] },
      complete: true,
      partTargetBytes: 1_000_000,
    });
    expect(unverifiedCron.baseSlug).toContain('/openclaw-');
    expect((unverifiedCron.parts[0]!.frontmatter.transcript_archive as Record<string, unknown>).cron_job).toBe('nightly-digest');

    // Opus Adv #7: malformed includeCron throws loudly instead of silently falling back
    await expect(
      resolveConversationNoisePolicy({ async getConfig() { return null; } }, 'bad job!'),
    ).rejects.toThrow(/Invalid includeCron/);

    // Red-Team #3: rules-version mismatch auto-reopens noise_skipped outcomes even under scrubber=on
    expect(shouldReopenNoiseOutcome('scanned, not extractable: agent_noise_only', 'on')).toBe(true);
    expect(
      shouldReopenNoiseOutcome(`scanned, not extractable: agent_noise_only:nsv=${AGENT_NOISE_SCRUBBER_RULES_VERSION}`, 'on'),
    ).toBe(false);
    expect(
      shouldReopenNoiseOutcome(`scanned, not extractable: agent_noise_only:nsv=${AGENT_NOISE_SCRUBBER_RULES_VERSION}`, 'off'),
    ).toBe(true);
    expect(
      shouldReopenNoiseOutcome(`noise_skipped_windows=2;nsv=${AGENT_NOISE_SCRUBBER_RULES_VERSION}`, 'on'),
    ).toBe(false);
    expect(shouldReopenNoiseOutcome('noise_skipped_windows=2;nsv=999', 'on')).toBe(true);

    // Astra #11: runCorpusWindows surfaces shadowWouldSkip & shadowStrippedBytes under shadow mode
    const shadowDir = mkdtempSync(join(tmpdir(), 'gbrain-corpus-shadow-'));
    try {
      const shadowFile = join(shadowDir, 'session-shadow.txt');
      writeFileSync(shadowFile, toCorpusText([{ role: 'user', text: 'HEARTBEAT_OK' }]), 'utf8');
      const run = await runCorpusWindows({
        full: shadowFile,
        raw: readFileSync(shadowFile, 'utf8'),
        fileStat: corpusFileStat(statSync(shadowFile)),
        maxWindows: 4,
        overBudget: () => false,
        signal: new AbortController().signal,
        scrubberMode: 'shadow',
        extract: async () => ({ inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], entity_slugs: [] }),
      });
      expect(run.status).toBe('complete');
      expect(run.shadowWouldSkip).toBe(1);
      expect((run.shadowStrippedBytes ?? 0)).toBeGreaterThan(0);
    } finally {
      rmSync(shadowDir, { recursive: true, force: true });
    }
  });

  test('A1 polish fixes: cron_job redaction, shadow noise_scrubbed policy, <23 legacy slug, explicit --include-cron under off, System notice anchor', () => {
    // Fix #1: cron_job containing a secret is redacted in frontmatter, omitted from slug/title, and counted in redactions
    const syntheticSample = ['sk', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'].join('-');
    const rawJob = 'sync-' + syntheticSample;
    const secretDay = renderArchiveDay({
      harness: 'openclaw',
      conversationKey: 'agent:main:cron:' + rawJob + ':run:1',
      channel: { verified: true, cronJob: rawJob },
      day: '2026-08-03',
      timezone: 'UTC',
      redacted: {
        session: {
          meta: { harness: 'openclaw', sessionId: 'secret-cron-1' },
          messages: [{ role: 'user', speaker: 'User', text: 'HEARTBEAT_OK', timestamp: '2026-08-03T10:00:00Z' }],
        },
        redactionCount: 0,
        imperativesFlagged: 0,
      },
      slice: {
        day: '2026-08-03',
        messages: [{ role: 'user', speaker: 'User', text: 'HEARTBEAT_OK', timestamp: '2026-08-03T10:00:00Z' }],
        indexes: [0],
      },
      complete: true,
      partTargetBytes: 40_000,
    });
    const archiveMeta = secretDay.parts[0]!.frontmatter.transcript_archive as {
      cron_job?: string;
      redactions?: Record<string, number>;
    };
    expect(archiveMeta.cron_job).toBeDefined();
    expect(archiveMeta.cron_job).not.toContain('A1b2C3d4');
    expect(archiveMeta.cron_job).toContain('<REDACTED:');
    expect(secretDay.baseSlug.toLowerCase()).not.toContain('a1b2c3d4');
    expect(String(secretDay.parts[0]!.frontmatter.title).toLowerCase()).not.toContain('a1b2c3d4');
    expect(Object.values(archiveMeta.redactions ?? {}).reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(1);

    // Fix #2: shadow mode never reopens noise_scrubbed-only outcomes (only off does); shadow still reopens noise_skipped
    expect(shouldReopenNoiseOutcome(`noise_scrubbed_windows=2;nsv=${AGENT_NOISE_SCRUBBER_RULES_VERSION}`, 'shadow')).toBe(false);
    expect(shouldReopenNoiseOutcome(`noise_scrubbed_windows=2;nsv=${AGENT_NOISE_SCRUBBER_RULES_VERSION}`, 'off')).toBe(true);
    // pregate-literal: AGENT_NOISE_SCRUBBER_RULES_VERSION=1 noise_skipped_windows=1 is a window count; nsv interpolates AGENT_NOISE_SCRUBBER_RULES_VERSION
    expect(shouldReopenNoiseOutcome(`noise_skipped_windows=1;nsv=${AGENT_NOISE_SCRUBBER_RULES_VERSION}`, 'shadow')).toBe(true);

    // Fix #3: 23-char truncated-hyphen legacy archive slug without cron_job frontmatter is treated as ambiguous (null)
    const legacy23 = detectOpenClawCronPage({
      slug: 'conversations/openclaw/2026-08-03/cron-nightly-maintenance-job-12345678',
      frontmatter: { transcript_archive: { harness: 'openclaw' } },
    });
    expect(legacy23).toEqual({ isCron: true, jobName: null });
    const legacy22 = detectOpenClawCronPage({
      slug: 'conversations/openclaw/2026-08-03/cron-nightly-maintenance-jo-12345678',
      frontmatter: { transcript_archive: { harness: 'openclaw' } },
    });
    expect(legacy22).toEqual({ isCron: true, jobName: 'nightly-maintenance-jo' });

    // Fix #4: explicit --include-cron <jobs> is honored even when scrubberMode === 'off'
    const offExplicit = {
      scrubberMode: 'off' as const,
      explicitIncludeCron: true,
      cronPolicy: parseExtractCronJobs('daily-digest')!,
    };
    expect(
      detectExcludedCronPage(
        {
          slug: 'conversations/openclaw/2026-08-03/cron-other-job-12345678',
          frontmatter: { transcript_archive: { harness: 'openclaw', cron_job: 'other-job' } },
        },
        offExplicit,
      ).excluded,
    ).toBe(true);
    expect(
      detectExcludedCronPage(
        {
          slug: 'conversations/openclaw/2026-08-03/cron-daily-digest-12345678',
          frontmatter: { transcript_archive: { harness: 'openclaw', cron_job: 'daily-digest' } },
        },
        offExplicit,
      ).excluded,
    ).toBe(false);

    // Fix #5: anchored OPENCLAW_SYSTEM_NOTICE_RE never drops trailing non-notice prose or non-timestamp brackets
    expect(
      classifyNoiseTurn('System: [2026-04-12 09:00:00 PDT] Exec completed (ok). We postponed the launch to Friday.').noise,
    ).toBe(false);
    expect(classifyNoiseTurn('System: [not-a-timestamp] Exec completed (ok)').noise).toBe(false);
    expect(classifyNoiseTurn('System: [2026-04-12 09:00:00 PDT] Exec completed (ok)').noise).toBe(true);
    expect(classifyNoiseTurn('System: [2026-04-12 09:00:00 PDT] Slack message edited in #ops').noise).toBe(true);
    expect(
      classifyNoiseTurn('System: [2026-04-12 09:00] Exec completed (ok) :: done; we postponed the launch to Friday.').noise,
    ).toBe(false);
    expect(classifyNoiseTurn('System: [2026-04-12 09:00] Exec completed (ok) :: exit 0').noise).toBe(true);

    // Session echo dictionary propagates Bearer token redaction into bare cron_job frontmatter, slug, and title
    const bareBearerVal = ['AbCdEf12', 'GhIjKl34', 'MnOpQr56'].join('');
    const echoMap = new Map<string, string>([[bareBearerVal, 'bearer_token']]);
    const echoDay = renderArchiveDay({
      harness: 'openclaw',
      conversationKey: 'agent:main:cron:' + bareBearerVal,
      channel: { verified: true, cronJob: bareBearerVal },
      day: '2026-08-03',
      timezone: 'UTC',
      redacted: {
        session: {
          meta: { harness: 'openclaw', sessionId: 'echo-cron-1' },
          messages: [{ role: 'user', speaker: 'User', text: 'Authorization: Bearer <REDACTED:bearer_token>', timestamp: '2026-08-03T10:00:00Z' }],
        },
        redactionCount: 1,
        imperativesFlagged: 0,
        echoValues: echoMap,
      },
      slice: {
        day: '2026-08-03',
        messages: [{ role: 'user', speaker: 'User', text: 'Authorization: Bearer <REDACTED:bearer_token>', timestamp: '2026-08-03T10:00:00Z' }],
        indexes: [0],
      },
      complete: true,
      partTargetBytes: 40_000,
    });
    const echoMeta = echoDay.parts[0]!.frontmatter.transcript_archive as { cron_job?: string; redactions?: Record<string, number> };
    expect(echoMeta.cron_job).toBe('<REDACTED:bearer_token>');
    expect(echoDay.baseSlug.toLowerCase()).not.toContain('abcdef12');
    expect(echoMeta.redactions?.bearer_token).toBe(2);
  });
});
