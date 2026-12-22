import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { runExport } from '../src/commands/export.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { addMember } from '../src/core/access/members.ts';
import type { AuthInfo } from '../src/core/operations.ts';
import { enableEpisodes, purgeEpisodes, queryEpisodes, stopEpisodes } from '../src/core/episodes/service.ts';
import { syncEpisodes } from '../src/core/episodes/sync.ts';
import { sanitizeEvent } from '../src/core/episodes/validate.ts';
import { projectEpisodes } from '../src/core/episodes/projection.ts';
import { readOpenClawFile } from '../src/core/episodes/openclaw-file.ts';
import { readOpenClawGateway } from '../src/core/episodes/openclaw-gateway.ts';
import { openclawAdapter } from '../src/core/transcripts/openclaw.ts';
import { openclawGatewayReader } from '../src/core/transcripts/openclaw-gateway.ts';
import { archiveMessageId } from '../src/core/transcripts/archive-message-id.ts';
import { runTranscriptArchive } from '../src/core/transcripts/archive.ts';
import { fileReader } from '../src/core/transcripts/archive-readers.ts';
import type { EpisodeEvent, EpisodeObservation, EpisodeRead } from '../src/core/episodes/types.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';
import {
  VOICE_REF_COVERAGE_BUCKETS,
  VOICE_REF_RAW_SOURCE,
  assessVoiceRefCoverage,
  backfillVoiceRefLinks,
  extractExplicitVoiceIdentity,
  isVoiceRef,
  lookupPageVoiceRefs,
  lookupVoiceRefOnSource,
  makeVoiceRef,
  mergeVoiceRefPageLinks,
  parseVoiceOriginatingEvent,
  upsertPageVoiceRefLinks,
} from '../src/core/voice-ref/index.ts';

function makeBaseEvent(overrides: Partial<EpisodeEvent> = {}): EpisodeEvent {
  return {
    schema_version: 'engineering-event/v1',
    source_id: 'ep-voice',
    tenant: 'acme-example',
    project: 'proj-alpha',
    room: 'room-a',
    event_id: 'e1',
    producer_stream: 'in1',
    seq: 1,
    occurred_at: '2026-06-01T10:00:00Z',
    kind: 'tool_result',
    status: 'ok',
    provenance: 'observed',
    run_id: 'r1',
    tool: 'bash',
    tool_exit_ok: true,
    cited_event_ids: [],
    unknown_fields: [],
    ...overrides,
  };
}

function makeReadCtx(): EpisodeRead {
  return {
    scope: { source_id: 'ep-voice', tenant: 'acme-example', project: 'proj-alpha', room: 'room-a' },
    input: {
      id: 'in1',
      origin: 'portable',
      producer: 'prod1',
      principal: 'prin1',
      path: '/tmp/synthetic.jsonl',
    },
    cursor: {},
    dictionary: ['bash', 'deploy', 'voice-demo'],
    maxBytes: 1048576,
    maxEvents: 100,
    deadline: Date.now() + 5000,
    since: '2026-06-01T00:00:00Z',
    until: '2026-06-02T00:00:00Z',
    live: false,
  };
}

describe('voice_ref identity, zero-inference 4-bucket reconciliation, and episode/transcript linkage', () => {
  describe('opaque voice_ref derivation & strict validation', () => {
    test('derives deterministic voice:v1:<64-hex> from exact structured originating event', () => {
      const refA = makeVoiceRef({
        channel: 'telegram',
        chat_id: 'chat-synth-01',
        topic_id: 'topic-synth-07',
        message_id: 'msg-synth-101',
      });
      const refB = makeVoiceRef({
        channel: 'TELEGRAM',
        chat_id: 'chat-synth-01',
        topic_id: 'topic-synth-07',
        message_id: 'msg-synth-101',
      });
      const refNoTopic = makeVoiceRef({
        channel: 'telegram',
        chat_id: 'chat-synth-01',
        message_id: 'msg-synth-101',
      });

      expect(isVoiceRef(refA)).toBe(true);
      expect(refA).toBe(refB);
      expect(refA).not.toBe(refNoTopic);
      // Zero raw platform IDs or URLs leak into the opaque reference.
      expect(refA).not.toContain('chat-synth-01');
      expect(refA).not.toContain('topic-synth-07');
      expect(refA).not.toContain('msg-synth-101');
    });

    test('rejects partial, URL, credential, whitespace, or prototype-polluting inputs', () => {
      expect(parseVoiceOriginatingEvent({ channel: 'telegram', chat_id: 'chat-1' })).toBeNull();
      expect(parseVoiceOriginatingEvent({ channel: 'telegram', message_id: 'msg-1' })).toBeNull();
      expect(parseVoiceOriginatingEvent({ chat_id: 'chat-1', message_id: 'msg-1' })).toBeNull();
      expect(parseVoiceOriginatingEvent({ channel: '__proto__', chat_id: 'c1', message_id: 'm1' })).toBeNull();
      expect(parseVoiceOriginatingEvent({ channel: 'telegram', chat_id: 'https://t.me/c/123', message_id: 'm1' })).toBeNull();
      expect(parseVoiceOriginatingEvent({ channel: 'telegram', chat_id: 'c1', topic_id: '', message_id: 'm1' })).toBeNull();
      expect(parseVoiceOriginatingEvent({ channel: 'telegram', chat_id: 'c1', message_id: 'msg 1' })).toBeNull();
      expect(() => makeVoiceRef({ channel: 'telegram', chat_id: '', message_id: 'm1' })).toThrow();

      expect(isVoiceRef('voice:v1:not-hex')).toBe(false);
      expect(isVoiceRef('https://storage.example/audio.ogg')).toBe(false);
      expect(isVoiceRef('chat-synth-01:msg-synth-101')).toBe(false);
    });

    test('extractExplicitVoiceIdentity ignores text/timestamps and fails closed on partial or conflicting fields', () => {
      const origin = { channel: 'telegram', chat_id: 'chat-synth-02', topic_id: '9', message_id: '202' };
      const ref = makeVoiceRef(origin);
      const otherRef = makeVoiceRef({ channel: 'telegram', chat_id: 'chat-synth-02', topic_id: '9', message_id: '203' });

      expect(extractExplicitVoiceIdentity({ text: ref, timestamp: '2026-06-01T10:00:00Z' })).toEqual({ status: 'absent' });
      expect(extractExplicitVoiceIdentity({ originatingEvent: { channel: 'telegram', chat_id: 'chat-synth-02' } })).toEqual({
        status: 'partial',
        presentFields: ['channel', 'chat_id'],
      });
      expect(extractExplicitVoiceIdentity({ originatingEvent: origin, voiceRef: otherRef }).status).toBe('conflict');
      const ok = extractExplicitVoiceIdentity({ originatingEvent: origin, voiceRef: ref });
      expect(ok.status).toBe('ok');
      if (ok.status === 'ok') {
        expect(ok.value.voiceRef).toBe(ref);
        expect(ok.value.identityFields).toEqual(['channel', 'chat_id', 'topic_id', 'message_id']);
      }
    });
  });

  describe('disjoint 4-bucket zero-inference historical coverage assessment', () => {
    test('classifies every original into exactly one coverage bucket with zero timestamp/text inference', () => {
      const originExact = { channel: 'telegram', chat_id: 'chat-a', topic_id: 't1', message_id: 'm10' };
      const originUnmatched = { channel: 'telegram', chat_id: 'chat-a', topic_id: 't1', message_id: 'm11' };
      const originMultiTurn = { channel: 'telegram', chat_id: 'chat-a', topic_id: 't1', message_id: 'm12' };
      const originDupOrig = { channel: 'telegram', chat_id: 'chat-a', topic_id: 't1', message_id: 'm13' };
      const originConflictedTurn = { channel: 'telegram', chat_id: 'chat-a', topic_id: 't1', message_id: 'm14' };

      const refExact = makeVoiceRef(originExact);
      const refUnmatched = makeVoiceRef(originUnmatched);
      const refMultiTurn = makeVoiceRef(originMultiTurn);
      const refDupOrig = makeVoiceRef(originDupOrig);
      const refConflictedTurn = makeVoiceRef(originConflictedTurn);
      const refOtherConflict = makeVoiceRef({ channel: 'telegram', chat_id: 'chat-a', topic_id: 't1', message_id: 'm15' });

      const report = assessVoiceRefCoverage({
        originals: [
          { original_id: 'orig-1', originating_event: originExact },
          // Identical timestamp/text in real life would NEVER allow inference without metadata:
          { original_id: 'orig-2-no-meta' },
          { original_id: 'orig-3-partial', originating_event: { channel: 'telegram', chat_id: 'chat-a' } },
          { original_id: 'orig-4-invalid', voice_ref: 'https://example.invalid/audio.ogg' },
          { original_id: 'orig-5-unmatched', originating_event: originUnmatched },
          { original_id: 'orig-6-multi-turn', originating_event: originMultiTurn },
          { original_id: 'orig-7a-dup-ref', originating_event: originDupOrig },
          { original_id: 'orig-7b-dup-ref', voice_ref: refDupOrig },
          {
            original_id: 'orig-8-self-conflict',
            originating_event: { channel: 'telegram', chat_id: 'chat-a', message_id: 'self-c-1' },
            voice_ref: makeVoiceRef({ channel: 'telegram', chat_id: 'chat-a', message_id: 'self-c-2' })!,
          },
          { original_id: 'orig-9-turn-conflict', originating_event: originConflictedTurn },
        ],
        archivedTurns: [
          { slug: 'conversations/sessions/2026-06-01-alpha', turn_id: 'turn-10', originating_event: originExact },
          // Duplicate exact same (slug, turn_id) for orig-1 deduplicates cleanly:
          { slug: 'conversations/sessions/2026-06-01-alpha', turn_id: 'turn-10', voice_ref: refExact },
          // Two distinct turns claiming same voice_ref -> ambiguous:
          { slug: 'conversations/sessions/2026-06-01-alpha', turn_id: 'turn-12a', voice_ref: refMultiTurn },
          { slug: 'conversations/sessions/2026-06-01-alpha', turn_id: 'turn-12b', voice_ref: refMultiTurn },
          // Single turn for dup originals -> both originals ambiguous:
          { slug: 'conversations/sessions/2026-06-01-alpha', turn_id: 'turn-13', voice_ref: refDupOrig },
          // Archived turn with internally conflicting originating_event vs voice_ref:
          { slug: 'conversations/sessions/2026-06-01-alpha', turn_id: 'turn-14', originating_event: originConflictedTurn, voice_ref: refOtherConflict },
          // Unlinked turn without originating metadata (never fuzzy-matched to orig-2-no-meta):
          { slug: 'conversations/sessions/2026-06-01-alpha', turn_id: 'turn-unlinked' },
        ],
      });

      expect(report.total_originals).toBe(10);
      expect(report.disjoint_verified).toBe(true);
      expect(report.inferred_joins).toBe(0);
      expect(report.synthetic_timestamps).toBe(0);

      // Exact 4 mutually exclusive historical coverage bucket labels:
      expect(Object.keys(report.counts_by_label)).toEqual([
        VOICE_REF_COVERAGE_BUCKETS.exact_unique_association,
        VOICE_REF_COVERAGE_BUCKETS.missing_originating_event_metadata,
        VOICE_REF_COVERAGE_BUCKETS.ambiguous_association,
        VOICE_REF_COVERAGE_BUCKETS.verified_original_without_archived_transcript,
      ]);
      expect(report.counts_by_label['Exact unique association']).toBe(1);
      expect(report.counts_by_label['Missing originating-event metadata']).toBe(3);
      expect(report.counts_by_label['Ambiguous association']).toBe(5);
      expect(report.counts_by_label['Verified original without a corresponding archived transcript']).toBe(1);

      const sum =
        report.counts.exact_unique_association +
        report.counts.missing_originating_event_metadata +
        report.counts.ambiguous_association +
        report.counts.verified_original_without_archived_transcript;
      expect(sum).toBe(report.total_originals);

      expect(report.buckets.exact_unique_association).toEqual([
        {
          original_id: 'orig-1',
          voice_ref: refExact,
          slug: 'conversations/sessions/2026-06-01-alpha',
          turn_id: 'turn-10',
          channel: 'telegram',
          identity_fields: ['channel', 'chat_id', 'topic_id', 'message_id'],
        },
      ]);
      expect(report.buckets.verified_original_without_archived_transcript[0]?.voice_ref).toBe(refUnmatched);
    });
  });

  describe('episode sanitization, conflict reconciliation, and OpenClaw adapters', () => {
    test('sanitizeEvent keeps valid voice_ref and strips raw IDs, URLs, or transcript text', () => {
      const ctx = makeReadCtx();
      const validRef = makeVoiceRef({ channel: 'telegram', chat_id: 'c-1', message_id: 'm-1' });

      const good = sanitizeEvent(makeBaseEvent({ voice_ref: validRef }), ctx);
      expect(good).not.toBeNull();
      expect(good!.voice_ref).toBe(validRef);
      expect(good!.redacted).toBe(false);

      for (const badVal of [
        'https://private.example/voice.ogg',
        'chat-synth-01:msg-synth-101',
        'raw transcript words from audio',
        'voice:v1:short',
      ]) {
        const stripped = sanitizeEvent(makeBaseEvent({ voice_ref: badVal }), ctx);
        expect(stripped).not.toBeNull();
        expect(stripped!.voice_ref).toBeUndefined();
        expect(stripped!.redacted).toBe(true);
        expect(stripped!.unknown_fields).toContain('voice_ref');
      }
    });

    test('projection filters strictly by voice_ref and flags conflicting voice_ref across observations', () => {
      const ref1 = makeVoiceRef({ channel: 'telegram', chat_id: 'c-1', message_id: 'm-1' });
      const ref2 = makeVoiceRef({ channel: 'telegram', chat_id: 'c-1', message_id: 'm-2' });
      const baseObs: Omit<EpisodeObservation, 'event_id' | 'voice_ref'> = {
        ...makeBaseEvent(),
        origin: 'portable',
        producer: 'prod1',
        principal: 'prin1',
        verifier: false,
        input_id: 'in1',
        first_available_at: '2026-06-01T10:00:01Z',
        redacted: false,
      };
      const rows: EpisodeObservation[] = [
        { ...baseObs, event_id: 'e1', voice_ref: ref1 },
        { ...baseObs, event_id: 'e2', voice_ref: ref2 },
        // Conflicting voice_ref claim on same event_id e3:
        { ...baseObs, event_id: 'e3', voice_ref: ref1 },
        { ...baseObs, event_id: 'e3', producer: 'prod2', voice_ref: ref2 },
      ];

      const filtered = projectEpisodes(
        rows,
        { view: 'timeline', source_id: 'ep-voice', project: 'proj-alpha', voice_ref: ref1 },
        '2026-06-01T12:00:00Z',
      );
      expect(filtered.items.map((i) => i.event_id)).toEqual(['e1', 'e3']);
      const conflicted = filtered.items.find((i) => i.event_id === 'e3');
      expect(conflicted?.conflict).toBe(true);
      expect(conflicted?.conflict_fields).toContain('voice_ref');
    });

    test('OpenClaw file and gateway episode adapters attach voice_ref strictly from explicit metadata', async () => {
      const origin = { channel: 'telegram', chat_id: 'chat-oc-1', topic_id: '4', message_id: '88' };
      const expectedRef = makeVoiceRef(origin);
      const dir = mkdtempSync(join(tmpdir(), 'gb-voice-oc-'));
      try {
        const file = join(dir, 'session.jsonl');
        const lines = [
          JSON.stringify({ type: 'session', id: 'sess-oc-1', timestamp: '2026-06-01T10:00:00Z' }),
          JSON.stringify({
            type: 'message',
            id: 'entry-1',
            timestamp: '2026-06-01T10:00:05Z',
            originatingEvent: origin,
            message: {
              role: 'assistant',
              timestamp: '2026-06-01T10:00:05Z',
              content: [{ type: 'toolCall', id: 'call-1', name: 'bash', arguments: { cmd: 'echo secret-audio-text' } }],
            },
          }),
          // Partial metadata must NOT attach voice_ref:
          JSON.stringify({
            type: 'message',
            id: 'entry-2',
            timestamp: '2026-06-01T10:00:06Z',
            originatingEvent: { channel: 'telegram', chat_id: 'chat-oc-1' },
            message: {
              role: 'assistant',
              timestamp: '2026-06-01T10:00:06Z',
              content: [{ type: 'toolCall', id: 'call-2', name: 'bash', arguments: {} }],
            },
          }),
        ];
        writeFileSync(file, lines.join('\n') + '\n');

        const req: EpisodeRead = {
          ...makeReadCtx(),
          input: { id: 'in-oc', origin: 'openclaw-file', producer: 'oc1', principal: 'prin1', path: file },
        };
        const fileSlice = await readOpenClawFile(req);
        const toolCalls = fileSlice.events.filter((e) => e.kind === 'tool_call');
        expect(toolCalls).toHaveLength(2);
        expect(toolCalls[0]!.voice_ref).toBe(expectedRef);
        expect(toolCalls[1]!.voice_ref).toBeUndefined();
        expect(JSON.stringify(fileSlice.events)).not.toContain('secret-audio-text');
        expect(JSON.stringify(fileSlice.events)).not.toContain('chat-oc-1');

        const gwReq: EpisodeRead = {
          ...makeReadCtx(),
          input: { id: 'in-gw', origin: 'openclaw-gateway', producer: 'oc1', principal: 'prin1', session_key: 'sk-synth-1' },
          cursorKey: Buffer.alloc(32, 7),
        };
        const gwEvents: EpisodeEvent[] = [];
        let gwCursor: Record<string, unknown> = {};
        for (let step = 0; step < 8; step++) {
          const gwSlice = await readOpenClawGateway({ ...gwReq, cursor: gwCursor }, {
            includeChatHistoryRefs: true,
            now: () => Date.parse('2026-06-01T10:05:00Z'),
            transport: {
              async call(method) {
                if (method === 'audit.activity.list') return { events: [], hasMore: false };
                if (method === 'sessions.list') return { sessions: [], hasMore: false };
                if (method === 'chat.history') {
                  return {
                    sessionId: 'sess-gw-1',
                    messages: [
                      {
                        role: 'assistant',
                        timestamp: Date.parse('2026-06-01T10:00:05Z'),
                        __openclaw: { id: 'gw-m1', originatingEvent: origin },
                        content: [{ type: 'toolCall', id: 'call-gw-1', name: 'bash' }],
                      },
                    ],
                    hasMore: false,
                  };
                }
                return {};
              },
            },
          });
          gwEvents.push(...gwSlice.events);
          gwCursor = gwSlice.cursor;
          if (!gwSlice.more) break;
        }
        const gwCalls = gwEvents.filter((e) => e.kind === 'tool_call');
        expect(gwCalls).toHaveLength(1);
        expect(gwCalls[0]!.voice_ref).toBe(expectedRef);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('owner-local PGLite full round-trip: archive, correction preservation, backfill, MCP gates, export, delete/scrub', () => {
    let engine: PGLiteEngine;
    let homeDir: string;

    beforeAll(async () => {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }, 120_000);

    afterAll(async () => {
      await engine.disconnect();
    });

    beforeEach(async () => {
      await resetPgliteState(engine);
      homeDir = mkdtempSync(join(tmpdir(), 'gb-voice-home-'));
    });

    afterEach(() => {
      if (homeDir) rmSync(homeDir, { recursive: true, force: true });
    });

    test('OpenClaw transcript adapters preserve originatingEvent independently of mutable text; archive + correction + backfill + export + delete/scrub', async () => {
      await withEnv({ GBRAIN_HOME: homeDir }, async () => {
        const origin1 = { channel: 'telegram', chat_id: 'chat-priv-01', topic_id: 'topic-03', message_id: 'msg-501' };
        const origin2 = { channel: 'telegram', chat_id: 'chat-priv-01', topic_id: 'topic-03', message_id: 'msg-502' };
        const ref1 = makeVoiceRef(origin1);
        const ref2 = makeVoiceRef(origin2);

        // 1. OpenClaw JSONL transcript adapter preserves explicit originatingEvent without leaking when absent.
        const sessionPath = join(homeDir, 'oc-session.jsonl');
        writeFileSync(
          sessionPath,
          [
            JSON.stringify({ type: 'session', id: 'sess-tr-1', timestamp: '2026-06-01T10:00:00Z' }),
            JSON.stringify({
              type: 'message',
              timestamp: '2026-06-01T10:01:00Z',
              originatingEvent: origin1,
              message: { role: 'user', timestamp: '2026-06-01T10:01:00Z', content: 'initial voice note draft' },
            }),
            JSON.stringify({
              type: 'message',
              timestamp: '2026-06-01T10:01:30Z',
              message: { role: 'assistant', timestamp: '2026-06-01T10:01:30Z', content: 'acknowledged without voice metadata' },
            }),
          ].join('\n') + '\n',
        );

        const parsedSessions: ParsedSession[] = [];
        for await (const s of openclawAdapter.parse(sessionPath)) parsedSessions.push(s);
        expect(parsedSessions).toHaveLength(1);
        expect(parsedSessions[0]!.messages[0]!.voiceRef).toBe(ref1);
        expect(parsedSessions[0]!.messages[0]!.originatingEvent).toEqual(origin1);
        expect(parsedSessions[0]!.messages[1]!.voiceRef).toBeUndefined();

        // 2. OpenClaw Gateway transcript reader also preserves explicit originatingEvent.
        const gwReader = openclawGatewayReader({
          transport: {
            async call(method) {
              if (method === 'sessions.list') {
                return { sessions: [{ key: 'agent:main:direct', sessionId: 'sess-gw-tr', chatType: 'direct', updatedAt: Date.parse('2026-06-01T10:05:00Z') }] };
              }
              if (method === 'chat.history') {
                return {
                  sessionId: 'sess-gw-tr',
                  messages: [
                    { role: 'user', timestamp: Date.parse('2026-06-01T10:02:00Z'), content: 'gateway voice note', __openclaw: { id: 'm-gw-1', originatingEvent: origin2 } },
                  ],
                };
              }
              return {};
            },
          },
        });
        const gwConvs = await gwReader.list();
        expect(gwConvs).toHaveLength(1);
        expect(gwConvs[0]!.session.messages[0]!.voiceRef).toBe(ref2);

        // 3. Archive run writes transcript page + owner-private voice-ref:v1 raw_data (zero raw IDs/audio/text).
        await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('personal-voice', 'Personal Voice') ON CONFLICT DO NOTHING");
        const initialTurnId = archiveMessageId(parsedSessions[0]!.messages[0]!);
        const archiveRes = await runTranscriptArchive(engine, {
          mode: 'run',
          sourceId: 'personal-voice',
          now: new Date('2026-06-01T12:00:00Z'),
          readers: [
            {
              harness: 'openclaw',
              name: 'test-oc',
              async *scan() {
                const ck = ['openclaw', 'sess-tr-1'].join(':');
                yield {
                  harness: 'openclaw',
                  via: 'file',
                  sessionId: 'sess-tr-1',
                  conversationKey: ck,
                  days: ['2026-06-01'],
                  newest: '2026-06-01T10:01:30Z',
                  async load() {
                    const s0 = parsedSessions[0]!;
                    return {
                      harness: 'openclaw',
                      sessionId: 'sess-tr-1',
                      conversationKey: ck,
                      channel: { chatType: 'direct' as const, verified: true },
                      session: s0,
                    };
                  },
                };
              },
            },
          ],
        });
        expect(archiveRes.errors).toEqual([]);
        const writtenDay = archiveRes.days.find((d) => d.status === 'written');
        expect(writtenDay?.slug).toBeDefined();
        const slug = writtenDay!.slug!;

        // Verify raw_data holds ONLY opaque voice_ref metadata (never raw chat_id/topic_id/message_id or transcript text).
        const rawRows = await engine.getRawData(slug, VOICE_REF_RAW_SOURCE, { sourceId: 'personal-voice' });
        expect(rawRows).toHaveLength(1);
        const rawJson = JSON.stringify(rawRows[0]!.data);
        expect(rawJson).toContain(ref1);
        expect(rawJson).not.toContain('chat-priv-01');
        expect(rawJson).not.toContain('topic-03');
        expect(rawJson).not.toContain('msg-501');
        expect(rawJson).not.toContain('initial voice note draft');

        // Verify voice_ref and raw private IDs are NOT indexed in pages or search chunks (zero shared/FTS indexing).
        const chunkLeaks = await engine.executeRaw<{ n: number }>(
          "SELECT count(*)::int AS n FROM content_chunks WHERE chunk_text LIKE '%voice:v1:%' OR chunk_text LIKE '%chat-priv-01%'",
        );
        const pageLeaks = await engine.executeRaw<{ n: number }>(
          "SELECT count(*)::int AS n FROM pages WHERE compiled_truth LIKE '%voice:v1:%' OR compiled_truth LIKE '%chat-priv-01%'",
        );
        expect(Number(chunkLeaks[0]!.n)).toBe(0);
        expect(Number(pageLeaks[0]!.n)).toBe(0);

        // 4. Correction preservation: editing transcript text changes archiveMessageId, bumps turn_version, preserves voice_ref + previous_turn_ids.
        const correctedTurnId = archiveMessageId({
          role: 'user',
          timestamp: '2026-06-01T10:01:00Z',
          text: 'corrected voice note wording after review',
        });
        expect(correctedTurnId).not.toBe(initialTurnId);

        const correctionRes = await upsertPageVoiceRefLinks(engine, {
          sourceId: 'personal-voice',
          slug,
          links: [{ voice_ref: ref1, turn_id: correctedTurnId, channel: 'telegram', identity_fields: ['channel', 'chat_id', 'topic_id', 'message_id'] }],
        });
        expect(correctionRes.updated).toBe(1);
        expect(correctionRes.created).toBe(0);

        // Forward and reverse two-way lookups resolve BOTH current and pre-correction turn IDs.
        const fwd = await lookupVoiceRefOnSource(engine, { sourceId: 'personal-voice', voiceRef: ref1 });
        expect(fwd.status).toBe('unique');
        expect(fwd.transcripts).toEqual([
          {
            slug,
            turn_id: correctedTurnId,
            turn_version: 2,
            previous_turn_ids: [initialTurnId],
            channel: 'telegram',
            identity_fields: ['channel', 'chat_id', 'topic_id', 'message_id'],
          },
        ]);
        const revOld = await lookupPageVoiceRefs(engine, { sourceId: 'personal-voice', slug, turnId: initialTurnId });
        const revNew = await lookupPageVoiceRefs(engine, { sourceId: 'personal-voice', slug, turnId: correctedTurnId });
        expect(revOld).toHaveLength(1);
        expect(revOld[0]!.voice_ref).toBe(ref1);
        expect(revNew[0]!.turn_version).toBe(2);

        // 5. Idempotent backfill: dryRun writes nothing; first apply links only exact unique; second apply is 100% no-op.
        const turn2Id = archiveMessageId({ role: 'user', timestamp: '2026-06-01T10:02:00Z', text: 'gateway voice note' });
        const backfillInput = {
          sourceId: 'personal-voice',
          originals: [
            { original_id: 'o1', originating_event: origin1 },
            { original_id: 'o2', originating_event: origin2 },
            { original_id: 'o3-missing' },
            { original_id: 'o4-unmatched', originating_event: { channel: 'telegram', chat_id: 'chat-priv-01', message_id: 'msg-999' } },
          ],
          archivedTurns: [
            { slug, turn_id: correctedTurnId, originating_event: origin1 },
            { slug, turn_id: turn2Id, originating_event: origin2 },
          ],
        };
        const dry = await backfillVoiceRefLinks(engine, { ...backfillInput, dryRun: true });
        expect(dry.dry_run).toBe(true);
        expect(dry.created).toBe(1);
        expect(dry.unchanged).toBe(1);
        expect(dry.skipped_non_unique).toBe(2);
        expect(await lookupVoiceRefOnSource(engine, { sourceId: 'personal-voice', voiceRef: ref2 })).toMatchObject({ status: 'unmatched' });

        const apply1 = await backfillVoiceRefLinks(engine, { ...backfillInput, dryRun: false });
        expect(apply1.created).toBe(1);
        expect(apply1.updated).toBe(0);
        expect(apply1.unchanged).toBe(1);
        expect(await lookupVoiceRefOnSource(engine, { sourceId: 'personal-voice', voiceRef: ref2 })).toMatchObject({ status: 'unique' });

        const apply2 = await backfillVoiceRefLinks(engine, { ...backfillInput, dryRun: false });
        expect(apply2.created).toBe(0);
        expect(apply2.updated).toBe(0);
        expect(apply2.unchanged).toBe(2);

        // 6. Export privacy check: exported Markdown and any .raw sidecar contain zero raw private chat/topic/message IDs.
        const exportDir = mkdtempSync(join(tmpdir(), 'gb-voice-export-'));
        try {
          await runExport(engine, ['--dir', exportDir, '--source', 'personal-voice']);
          const mdText = readFileSync(join(exportDir, slug + '.md'), 'utf8');
          expect(mdText).not.toContain('chat-priv-01');
          expect(mdText).not.toContain('topic-03');
          expect(mdText).not.toContain('msg-501');
          expect(mdText).not.toContain(ref1);
          const sidecarPath = join(exportDir, '.raw', slug + '.json');
          if (await Bun.file(sidecarPath).exists()) {
            const sidecarText = readFileSync(sidecarPath, 'utf8');
            expect(sidecarText).toContain(ref1);
            expect(sidecarText).not.toContain('chat-priv-01');
            expect(sidecarText).not.toContain('msg-501');
          }
        } finally {
          rmSync(exportDir, { recursive: true, force: true });
        }

        // 7. Page delete cascades & scrubs voice-ref:v1 raw_data completely.
        await engine.deletePages([slug], { sourceId: 'personal-voice' });
        const afterDelete = await lookupVoiceRefOnSource(engine, { sourceId: 'personal-voice', voiceRef: ref1 });
        expect(afterDelete.status).toBe('unmatched');
        expect(afterDelete.transcripts).toEqual([]);
      });
    });

    test('episode_query --voice-ref enforces publish_episodes, requesterScopeGate, readers, revocation, and purge scrub', async () => {
      await withEnv({ GBRAIN_HOME: homeDir }, async () => {
        const ref1 = makeVoiceRef({ channel: 'telegram', chat_id: 'chat-ep-01', topic_id: '2', message_id: '301' });
        const ref2 = makeVoiceRef({ channel: 'telegram', chat_id: 'chat-ep-01', topic_id: '2', message_id: '302' });

        await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('ep-voice', 'Ep Voice') ON CONFLICT DO NOTHING");
        const jsonlPath = join(homeDir, 'episodes.jsonl');
        writeFileSync(jsonlPath, '');
        await enableEpisodes(engine, {
          source_id: 'ep-voice',
          tenant: 'acme-example',
          project: 'proj-alpha',
          room: 'room-a',
          dictionary: ['bash'],
          readers: ['oauth_client:client-alpha'],
          inputs: [{ id: 'in1', origin: 'portable', producer: 'prod1', principal: 'prin1', path: jsonlPath }],
        });
        const ev1 = makeBaseEvent({ event_id: 'e1', voice_ref: ref1 });
        const ev2 = makeBaseEvent({ event_id: 'e2', voice_ref: ref2 });
        writeFileSync(jsonlPath, [JSON.stringify(ev1), JSON.stringify(ev2)].join('\n') + '\n');
        const syncRes = await syncEpisodes(engine, 'ep-voice', 'proj-alpha');
        expect('inserted' in syncRes ? syncRes.inserted : -1).toBe(2);

        // Owner-local query filters strictly by voice_ref.
        const localRes = await queryEpisodes(engine, {
          view: 'timeline',
          source_id: 'ep-voice',
          project: 'proj-alpha',
          voice_ref: ref1,
        });
        expect((localRes.items as Array<{ event_id: string; voice_ref?: string }>)).toEqual([
          expect.objectContaining({ event_id: 'e1', voice_ref: ref1 }),
        ]);

        const makeAuth = (over: Partial<AuthInfo> = {}): AuthInfo => ({
          token: 'demo',
          clientId: 'client-alpha',
          clientName: 'Client Alpha',
          principal: { kind: 'oauth_client', id: 'client-alpha' },
          scopes: ['read'],
          sourceId: 'ep-voice',
          allowedSources: ['ep-voice'],
          hasSourceGrant: true,
          allowedOperations: ['episode_query', 'whoami'],
          privatePages: { mode: 'granted_sources', sources: ['ep-voice'] },
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
          ...over,
        });
        const callMcp = async (params: Record<string, unknown>, auth: AuthInfo = makeAuth()) => {
          const res = await dispatchToolCall(engine, 'episode_query', params, {
            remote: true,
            transport: 'http',
            sourceId: 'ep-voice',
            auth,
          });
          return { isError: res.isError === true, body: JSON.parse(res.content[0]!.text) as Record<string, any> };
        };

        // Remote MCP default-OFF: mcp.publish_episodes is off -> episodes_disabled.
        const offRes = await callMcp({ source_id: 'ep-voice', project: 'proj-alpha', voice_ref: ref1 });
        expect(offRes.isError).toBe(true);
        expect(offRes.body.code).toBe('episodes_disabled');

        // Enable mcp.publish_episodes -> invalid voice_ref fails strict validation.
        await engine.setConfig('mcp.publish_episodes', 'true');
        const badParamRes = await callMcp({ source_id: 'ep-voice', project: 'proj-alpha', voice_ref: 'not-a-voice-ref' });
        expect(badParamRes.isError).toBe(true);
        expect(badParamRes.body.code).toBe('invalid_params');

        // Authorized reader gets ONLY matching voice_ref item (zero raw audio/text).
        const okRes = await callMcp({ source_id: 'ep-voice', project: 'proj-alpha', voice_ref: ref1 });
        expect(okRes.isError).toBe(false);
        const items = okRes.body.items as Array<{ event_id: string; voice_ref?: string }>;
        expect(items).toHaveLength(1);
        expect(items[0]!.event_id).toBe('e1');
        expect(items[0]!.voice_ref).toBe(ref1);

        // Unauthorized principal holding the exact voice_ref gets episodes_unavailable (reference grants NO access!).
        const ungrantedRes = await callMcp(
          { source_id: 'ep-voice', project: 'proj-alpha', voice_ref: ref1 },
          makeAuth({ clientId: 'client-other', principal: { kind: 'oauth_client', id: 'client-other' } }),
        );
        expect(ungrantedRes.isError).toBe(true);
        expect(ungrantedRes.body.code).toBe('episodes_unavailable');

        // Revoking enrollment immediately blocks reads even with valid voice_ref and authorized client.
        await stopEpisodes(engine, { source_id: 'ep-voice', project: 'proj-alpha' }, 'revoked');
        const revokedRes = await callMcp({ source_id: 'ep-voice', project: 'proj-alpha', voice_ref: ref1 });
        expect(revokedRes.isError).toBe(true);
        expect(revokedRes.body.code).toBe('episodes_unavailable');

        // Multi-member requesterScopeGate (post-grace): unbound caller receives requester_scope_required before episode admission.
        await addMember(engine, 'alice-example', { name: 'Alice Example' });
        await addMember(engine, 'bob-example', { name: 'Bob Example' });
        await engine.setConfig('access.serves_since', new Date(Date.now() - 15 * 24 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'));
        const unboundRes = await callMcp(
          { source_id: 'ep-voice', project: 'proj-alpha', voice_ref: ref1 },
          makeAuth({ createdAt: Math.floor(Date.now() / 1000) + 60 }),
        );
        expect(unboundRes.isError).toBe(true);
        expect(unboundRes.body.code).toBe('requester_scope_required');

        // Purging enrollment physically deletes all episode_evidence rows carrying voice_ref.
        const preview = await purgeEpisodes(engine, { source_id: 'ep-voice', project: 'proj-alpha' }, 'preview');
        const purged = await purgeEpisodes(engine, { source_id: 'ep-voice', project: 'proj-alpha' }, preview.token as string);
        expect(purged.purged).toBe(true);
        const remaining = await engine.executeRaw('SELECT count(*)::int AS n FROM episode_evidence');
        expect(Number((remaining[0] as { n: number }).n)).toBe(0);
      });
    });

    test('dual-alias conflict, partial vs invalid classification, 2-to-1 turn ambiguity, and batch/history merge invariants', () => {
      const originA = { channel: 'telegram', chat_id: 'c-10', message_id: 'm-1' };
      const originB = { channel: 'telegram', chat_id: 'c-10', message_id: 'm-2' };
      const refA = makeVoiceRef(originA);
      const refB = makeVoiceRef(originB);

      // Sibling alias keys that disagree fail closed with status 'conflict'.
      expect(extractExplicitVoiceIdentity({ voiceRef: refA, voice_ref: refB }).status).toBe('conflict');
      expect(extractExplicitVoiceIdentity({ voiceRef: refA, voice_ref: 'https://bad.example' }).status).toBe('conflict');
      expect(extractExplicitVoiceIdentity({ originatingEvent: originA, originating_event: originB }).status).toBe('conflict');
      expect(extractExplicitVoiceIdentity({ originatingEvent: { channel: 'telegram', chat_id: '1', chatId: '2', message_id: '3' } }).status).toBe('conflict');
      expect(parseVoiceOriginatingEvent({ channel: 'telegram', chat_id: '1', chatId: '2', message_id: '3' })).toBeNull();
      expect(parseVoiceOriginatingEvent({ channel: 'telegram', chat_id: '1', topic_id: null, topicId: '77', message_id: '3' })).toEqual({
        channel: 'telegram',
        chat_id: '1',
        topic_id: '77',
        message_id: '3',
      });

      // 3-field partial ({ channel, chat_id, topic_id }) is partial, while 2-field invalid value is invalid.
      expect(extractExplicitVoiceIdentity({ originating_event: { channel: 'telegram', chat_id: 'c1', topic_id: 't1' } })).toEqual({
        status: 'partial',
        presentFields: ['channel', 'chat_id', 'topic_id'],
      });
      expect(extractExplicitVoiceIdentity({ originating_event: { channel: 'telegram', chat_id: 'https://bad' } }).status).toBe('invalid');

      // 2-to-1 archived (slug, turn_id) collision classifies both originals as ambiguous_association; invalid turn_id also fails closed.
      const refC = makeVoiceRef({ channel: 'telegram', chat_id: 'c-10', message_id: 'm-3' });
      const report = assessVoiceRefCoverage({
        originals: [
          { original_id: 'oA', voice_ref: refA },
          { original_id: 'oB', voice_ref: refB },
          { original_id: 'oC', voice_ref: refC },
        ],
        archivedTurns: [
          { slug: 'conversations/s/1', turn_id: 'turn-shared', voice_ref: refA },
          { slug: 'conversations/s/1', turn_id: 'turn-shared', voice_ref: refB },
          { slug: 'conversations/s/1', turn_id: 'bad turn with spaces', voice_ref: refC },
        ],
      });
      expect(report.counts.exact_unique_association).toBe(0);
      expect(report.counts.ambiguous_association).toBe(3);

      // Same-batch duplicate voice_ref with distinct turn_ids fails closed with zero turn_version churn.
      const batch1 = mergeVoiceRefPageLinks(null, [
        { voice_ref: refA, turn_id: 'turn-1' },
        { voice_ref: refA, turn_id: 'turn-2' },
      ]);
      expect(batch1.created).toBe(0);
      expect(batch1.updated).toBe(0);
      expect(batch1.conflicts.every((c) => c.reason === 'ambiguous_voice_ref_in_batch')).toBe(true);

      // Same-batch 2-to-1 collision (two voice_refs claiming one unowned turn_id) fails closed in both orderings.
      for (const batch of [
        [{ voice_ref: refA, turn_id: 'shared-turn' }, { voice_ref: refB, turn_id: 'shared-turn' }],
        [{ voice_ref: refB, turn_id: 'shared-turn' }, { voice_ref: refA, turn_id: 'shared-turn' }],
      ]) {
        const res = mergeVoiceRefPageLinks(null, batch);
        expect(res.created).toBe(0);
        expect(res.updated).toBe(0);
        expect(res.payload.links).toEqual([]);
        expect(res.conflicts).toHaveLength(2);
        expect(res.conflicts.every((c) => c.reason === 'ambiguous_voice_ref_in_batch')).toBe(true);
      }

      // Mixed 1-to-2 + 2-to-1 intra-batch collision fails closed for every claimant (none binds t1).
      const mixed = mergeVoiceRefPageLinks(null, [
        { voice_ref: refA, turn_id: 't1' },
        { voice_ref: refA, turn_id: 't2' },
        { voice_ref: refB, turn_id: 't1' },
      ]);
      expect(mixed.created).toBe(0);
      expect(mixed.payload.links).toEqual([]);
      expect(mixed.conflicts).toHaveLength(3);
      expect(mixed.conflicts.every((c) => c.reason === 'ambiguous_voice_ref_in_batch')).toBe(true);

      // Correction preserves previous_turn_ids ownership (blocks hijack by refB) and revert deduplicates cur.turn_id.
      const step1 = mergeVoiceRefPageLinks(null, [{ voice_ref: refA, turn_id: 't-v1' }]);
      const step2 = mergeVoiceRefPageLinks(step1.payload, [{ voice_ref: refA, turn_id: 't-v2' }]);
      expect(step2.payload.links[0]!.turn_version).toBe(2);
      expect(step2.payload.links[0]!.previous_turn_ids).toEqual(['t-v1']);

      const hijack = mergeVoiceRefPageLinks(step2.payload, [{ voice_ref: refB, turn_id: 't-v1' }]);
      expect(hijack.created).toBe(0);
      expect(hijack.conflicts).toHaveLength(1);
      expect(hijack.conflicts[0]!.reason).toBe('turn_claimed_by_other_voice_ref');

      const revert = mergeVoiceRefPageLinks(step2.payload, [{ voice_ref: refA, turn_id: 't-v1' }]);
      expect(revert.payload.links[0]!.turn_id).toBe('t-v1');
      expect(revert.payload.links[0]!.turn_version).toBe(3);
      expect(revert.payload.links[0]!.previous_turn_ids).toEqual(['t-v2']);
    });

    test('cross-producer reconciliation preserves gateway-only voice_ref, detects file-vs-gateway conflict, and gateway history/audit record conflict gaps', async () => {
      const origin1 = { channel: 'telegram', chat_id: 'c-20', message_id: 'm-1' };
      const origin2 = { channel: 'telegram', chat_id: 'c-20', message_id: 'm-2' };
      const ref1 = makeVoiceRef(origin1);
      const ref2 = makeVoiceRef(origin2);

      const baseEvent: EpisodeEvent = makeBaseEvent({
        event_id: 'e-file-1',
        session_id: 'sess-reconcile',
        call_id: 'call-1',
        run_id: 'run-1',
        tool: 'bash',
      });
      const fileObs: EpisodeObservation = {
        ...baseEvent,
        event_id: 'e-file-1',
        input_id: 'in-file',
        origin: 'openclaw-file',
        producer: 'prod-shared',
        principal: 'prin-1',
        verifier: false,
        first_available_at: '2026-06-01T10:00:01Z',
        redacted: false,
      };
      const gwObsOnlyVoice: EpisodeObservation = {
        ...baseEvent,
        event_id: 'e-gw-1',
        input_id: 'in-gw',
        origin: 'openclaw-gateway',
        producer: 'prod-shared',
        principal: 'prin-1',
        verifier: false,
        first_available_at: '2026-06-01T10:00:02Z',
        redacted: false,
        voice_ref: ref1,
      };

      const merged = projectEpisodes(
        [fileObs, gwObsOnlyVoice],
        { view: 'timeline', source_id: 'ep-voice', project: 'proj-alpha', voice_ref: ref1, format: 'full' },
        '2026-06-01T12:00:00Z',
      );
      expect(merged.items).toHaveLength(1);
      expect((merged.items[0] as { event_id?: string }).event_id).toBe('e-file-1');
      expect((merged.items[0] as { reconciliation_status?: string }).reconciliation_status).toBe('reconciled');
      expect((merged.items[0] as { voice_ref?: string }).voice_ref).toBe(ref1);

      // File vs gateway disagreeing voice_ref records cross-producer conflict.
      const fileObsConflict: EpisodeObservation = {
        ...fileObs,
        voice_ref: ref2,
      };
      const conflicted = projectEpisodes(
        [fileObsConflict, gwObsOnlyVoice],
        { view: 'timeline', source_id: 'ep-voice', project: 'proj-alpha', format: 'full' },
        '2026-06-01T12:00:00Z',
      );
      expect(conflicted.items).toHaveLength(2);
      expect(conflicted.items.every((i) => (i as { conflict?: boolean; conflict_fields?: string[] }).conflict === true && (i as { conflict_fields?: string[] }).conflict_fields?.includes('voice_ref'))).toBe(true);

      // File flagging unknown_fields: ['voice_ref'] vs gateway carrying voice_ref also surfaces cross-producer conflict.
      const fileUnknownVoice: EpisodeObservation = {
        ...fileObs,
        unknown_fields: ['voice_ref'],
      };
      const unknownConflicted = projectEpisodes(
        [fileUnknownVoice, gwObsOnlyVoice],
        { view: 'timeline', source_id: 'ep-voice', project: 'proj-alpha', format: 'full' },
        '2026-06-01T12:00:00Z',
      );
      expect(unknownConflicted.items).toHaveLength(2);
      expect(unknownConflicted.items.every((i) => (i as { conflict_fields?: string[] }).conflict_fields?.includes('voice_ref'))).toBe(true);

      // Gateway history reset + run-failed + conflict gap, and audit event ok + conflict gap.
      const gwReq: EpisodeRead = {
        ...makeReadCtx(),
        input: { id: 'gw-1', origin: 'openclaw-gateway', producer: 'prod-gw', principal: 'prin-1', session_key: 's2' },
        cursorKey: Buffer.alloc(32, 9),
      };
      const gwEvents: EpisodeEvent[] = [];
      const gwGaps: Record<string, number> = {};
      let gwCursor: Record<string, unknown> = {};
      for (let step = 0; step < 8; step++) {
        const gwSlice = await readOpenClawGateway({ ...gwReq, cursor: gwCursor }, {
          includeChatHistoryRefs: true,
          now: () => Date.parse('2026-06-01T10:15:00Z'),
          transport: {
            async call(method, params) {
              if (method === 'sessions.list') return { sessions: [], hasMore: false };
              if (method === 'audit.activity.list') {
                if ((params as { kind?: string } | undefined)?.kind !== 'tool_action') return { events: [] };
                return {
                  events: [
                    {
                      schemaVersion: 1,
                      eventType: 'tool_action',
                      eventId: 'aud-1',
                      sequence: 10,
                      sourceSequence: 10,
                      sessionKey: 's2',
                      kind: 'tool_action',
                      action: 'call',
                      status: 'started',
                      agentId: 'agent-1',
                      runId: 'run-aud-1',
                      actor: { kind: 'agent', id: 'agent-1' },
                      redaction: { mode: 'strict' },
                      occurredAt: Date.parse('2026-06-01T10:01:00Z'),
                      tool: { name: 'bash' },
                      originatingEvent: origin1,
                    },
                    {
                      schemaVersion: 1,
                      eventType: 'tool_action',
                      eventId: 'aud-2',
                      sequence: 11,
                      sourceSequence: 11,
                      sessionKey: 's2',
                      kind: 'tool_action',
                      action: 'call',
                      status: 'started',
                      agentId: 'agent-1',
                      runId: 'run-aud-1',
                      actor: { kind: 'agent', id: 'agent-1' },
                      redaction: { mode: 'strict' },
                      occurredAt: Date.parse('2026-06-01T10:02:00Z'),
                      tool: { name: 'bash' },
                      originatingEvent: origin1,
                      voice_ref: ref2,
                    },
                  ],
                };
              }
              if (method === 'chat.history') {
                return {
                  sessionId: 'sess-gw-2',
                  messages: [
                    { role: 'system', timestamp: Date.parse('2026-06-01T10:03:00Z'), __openclaw: { id: 'm-reset', kind: 'reset', originatingEvent: origin1 } },
                    { role: 'custom', customType: 'run-failed-before-reply', timestamp: Date.parse('2026-06-01T10:04:00Z'), __openclaw: { id: 'm-fail', originatingEvent: origin2 } },
                    {
                      role: 'assistant',
                      timestamp: Date.parse('2026-06-01T10:05:00Z'),
                      content: [{ type: 'toolCall', id: 'tc-1', name: 'bash', arguments: {} }],
                      __openclaw: { id: 'm-conflict', originatingEvent: origin1, voice_ref: ref2 },
                    },
                  ],
                  hasMore: false,
                };
              }
              return {};
            },
          },
        });
        gwEvents.push(...gwSlice.events);
        for (const [k, v] of Object.entries(gwSlice.gaps)) gwGaps[k] = (gwGaps[k] ?? 0) + v;
        gwCursor = gwSlice.cursor;
        if (!gwSlice.more) break;
      }
      expect(gwEvents.some((e) => e.kind === 'restart' && e.voice_ref === ref1)).toBe(true);
      expect(gwEvents.some((e) => e.kind === 'run' && e.status === 'failed' && e.voice_ref === ref2)).toBe(true);
      expect(gwEvents.some((e) => e.kind === 'tool_call' && e.status === 'running' && e.voice_ref === ref1)).toBe(true);
      expect(gwGaps.conflicting_voice_ref).toBeGreaterThanOrEqual(2);

      // OpenClaw file adapter records conflicting_voice_ref gap and strips voice_ref.
      const dir = mkdtempSync(join(tmpdir(), 'gb-voice-file-conflict-'));
      try {
        const fp = join(dir, 'sess.jsonl');
        writeFileSync(
          fp,
          [
            JSON.stringify({ type: 'session', id: 'sess-conflict-1', timestamp: '2026-06-01T09:59:00Z' }),
            JSON.stringify({
              type: 'message',
              id: 'm-c1',
              timestamp: '2026-06-01T10:00:00Z',
              originatingEvent: origin1,
              voice_ref: ref2,
              message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: {} }] },
            }),
          ].join('\n') + '\n',
        );
        const fileRes = await readOpenClawFile({
          ...makeReadCtx(),
          input: { id: 'file-1', origin: 'openclaw-file', producer: 'prod-file', principal: 'prin-1', path: fp },
        });
        expect(fileRes.gaps.conflicting_voice_ref).toBe(1);
        const callEv = fileRes.events.find((e) => e.kind === 'tool_call');
        expect(callEv).toBeDefined();
        expect(callEv!.voice_ref).toBeUndefined();
        expect(callEv!.unknown_fields).toContain('voice_ref');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('backfill and direct upsert preserve soft-deleted raw_data, skip missing slugs, and multi-file mergeScanEntries stays failed-closed on voiceRef conflict', async () => {
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('personal-voice', 'Personal Voice') ON CONFLICT DO NOTHING");
      const refLive = makeVoiceRef({ channel: 'telegram', chat_id: 'c-30', message_id: 'm-live' });
      const refDel = makeVoiceRef({ channel: 'telegram', chat_id: 'c-30', message_id: 'm-del' });
      const refMiss = makeVoiceRef({ channel: 'telegram', chat_id: 'c-30', message_id: 'm-miss' });

      await engine.putPage(
        'conversations/live-day',
        { title: 'Live Day', type: 'transcript', compiled_truth: 'live transcript text' },
        { sourceId: 'personal-voice' },
      );
      await engine.putPage(
        'conversations/deleted-day',
        { title: 'Deleted Day', type: 'transcript', compiled_truth: 'deleted transcript text' },
        { sourceId: 'personal-voice' },
      );
      // Seed prior voice-ref:v1 raw_data on deleted-day before soft-deleting it.
      await upsertPageVoiceRefLinks(engine, {
        sourceId: 'personal-voice',
        slug: 'conversations/deleted-day',
        links: [{ voice_ref: refDel, turn_id: 'prior-turn-v1', channel: 'telegram' }],
      });
      await engine.executeRaw("UPDATE pages SET deleted_at = NOW() WHERE source_id = 'personal-voice' AND slug = 'conversations/deleted-day'");

      const bfDry = await backfillVoiceRefLinks(engine, {
        sourceId: 'personal-voice',
        dryRun: true,
        originals: [
          { original_id: 'o-live', voice_ref: refLive },
          { original_id: 'o-del', voice_ref: refDel },
          { original_id: 'o-miss', voice_ref: refMiss },
        ],
        archivedTurns: [
          { slug: 'conversations/live-day', turn_id: 't-live', voice_ref: refLive },
          { slug: 'conversations/deleted-day', turn_id: 't-del-new', voice_ref: refDel },
          { slug: 'conversations/missing-day', turn_id: 't-miss', voice_ref: refMiss },
        ],
      });
      expect(bfDry.created).toBe(1);
      expect(bfDry.conflicts.filter((c) => c.reason === 'target_page_missing_or_deleted')).toHaveLength(2);

      const bfApply = await backfillVoiceRefLinks(engine, {
        sourceId: 'personal-voice',
        dryRun: false,
        originals: [
          { original_id: 'o-live', voice_ref: refLive },
          { original_id: 'o-del', voice_ref: refDel },
          { original_id: 'o-miss', voice_ref: refMiss },
        ],
        archivedTurns: [
          { slug: 'conversations/live-day', turn_id: 't-live', voice_ref: refLive },
          { slug: 'conversations/deleted-day', turn_id: 't-del-new', voice_ref: refDel },
          { slug: 'conversations/missing-day', turn_id: 't-miss', voice_ref: refMiss },
        ],
      });
      expect(bfApply.created).toBe(1);
      expect(bfApply.conflicts.filter((c) => c.reason === 'target_page_missing_or_deleted')).toHaveLength(2);

      // Direct upsertPageVoiceRefLinks on a soft-deleted page must ALSO refuse/no-op without wiping prior raw_data.
      const directOnDeleted = await upsertPageVoiceRefLinks(engine, {
        sourceId: 'personal-voice',
        slug: 'conversations/deleted-day',
        links: [{ voice_ref: refLive, turn_id: 'should-not-overwrite' }],
      });
      expect(directOnDeleted.created).toBe(0);
      expect(directOnDeleted.updated).toBe(0);

      // Soft-deleted page's raw_data was NOT overwritten (still holds prior-turn-v1 when queried with includeDeleted).
      const rawDel = await engine.getRawData('conversations/deleted-day', VOICE_REF_RAW_SOURCE, {
        sourceId: 'personal-voice',
        includeDeleted: true,
      });
      expect(rawDel).toHaveLength(1);
      expect((rawDel[0]!.data as { links: Array<{ turn_id: string }> }).links[0]!.turn_id).toBe('prior-turn-v1');
      // Live page was linked cleanly, and empty-string turnId returns [] rather than all links.
      const foundLive = await lookupVoiceRefOnSource(engine, { sourceId: 'personal-voice', voiceRef: refLive });
      expect(foundLive.status).toBe('unique');
      expect(foundLive.transcripts[0]!.slug).toBe('conversations/live-day');
      expect(await lookupPageVoiceRefs(engine, { sourceId: 'personal-voice', slug: 'conversations/live-day', turnId: '' })).toEqual([]);

      // Remote MCP put_raw_data refuses voice-ref:v1 writes and get_raw_data hides voice-ref:v1 rows (scoped and unscoped).
      await engine.putRawData('conversations/live-day', 'other-source', { ok: true }, { sourceId: 'personal-voice' });
      const testAuthValue = 'demo';
      const remoteAuth: AuthInfo = {
        token: testAuthValue,
        clientId: 'client-raw',
        clientName: 'Client Raw',
        scopes: ['read', 'write'],
        sourceId: 'personal-voice',
        allowedSources: ['personal-voice'],
        hasSourceGrant: true,
        privatePages: { mode: 'granted_sources', sources: ['personal-voice'] },
        principal: { kind: 'oauth_client', id: 'client-raw' },
        createdAt: Math.floor(Date.now() / 1000),
      };
      const remotePut = await dispatchToolCall(
        engine,
        'put_raw_data',
        { slug: 'conversations/live-day', source: VOICE_REF_RAW_SOURCE, data: { schema_version: 'voice-ref/v1', links: [] } },
        { auth: remoteAuth, remote: true, sourceId: 'personal-voice', transport: 'http' },
      );
      expect(remotePut.isError).toBe(true);
      expect(JSON.parse(remotePut.content[0]!.text).code).toBe('permission_denied');
      const remoteGetScoped = await dispatchToolCall(
        engine,
        'get_raw_data',
        { slug: 'conversations/live-day', source: VOICE_REF_RAW_SOURCE },
        { auth: remoteAuth, remote: true, sourceId: 'personal-voice', transport: 'http' },
      );
      expect(remoteGetScoped.isError).toBeFalsy();
      expect(JSON.parse(remoteGetScoped.content[0]!.text)).toEqual([]);
      const remoteGetAll = await dispatchToolCall(
        engine,
        'get_raw_data',
        { slug: 'conversations/live-day' },
        { auth: remoteAuth, remote: true, sourceId: 'personal-voice', transport: 'http' },
      );
      const allRows = JSON.parse(remoteGetAll.content[0]!.text) as Array<{ source: string }>;
      expect(allRows.some((r) => r.source === VOICE_REF_RAW_SOURCE)).toBe(false);
      expect(allRows.some((r) => r.source === 'other-source')).toBe(true);

      // Multi-file mergeScanEntries: gateway has refLive, file1 has refDel, file2 has refDel -> stays stripped (failed-closed).
      await withEnv({ GBRAIN_HOME: homeDir }, async () => {
        const makeMsg = (voiceRef: string) => ({
          role: 'user' as const,
          timestamp: '2026-06-02T10:00:00Z',
          text: 'ambiguous multi-source voice note',
          voiceRef,
        });
        const makeEntry = (via: 'gateway' | 'file', voiceRef: string) => ({
          harness: 'openclaw' as const,
          via,
          sessionId: 'sess-3way',
          conversationKey: 'openclaw:sess-3way',
          days: ['2026-06-02'],
          newest: '2026-06-02T10:00:00Z',
          async load() {
            return {
              harness: 'openclaw' as const,
              sessionId: 'sess-3way',
              conversationKey: 'openclaw:sess-3way',
              channel: { chatType: 'direct' as const, verified: true },
              session: {
                messages: [makeMsg(voiceRef)],
                meta: {
                  harness: 'openclaw' as const,
                  sessionId: 'sess-3way',
                  startedAt: '2026-06-02T10:00:00Z',
                },
              },
            };
          },
        });
        await runTranscriptArchive(engine, {
          mode: 'run',
          sourceId: 'personal-voice',
          now: new Date('2026-06-03T12:00:00Z'),
          readers: [
            {
              harness: 'openclaw',
              name: 'multi-source-conflict',
              async *scan() {
                yield makeEntry('gateway', refLive);
                yield makeEntry('file', refDel);
                yield makeEntry('file', refDel);
              },
            },
          ],
        });
        expect((await lookupVoiceRefOnSource(engine, { sourceId: 'personal-voice', voiceRef: refDel })).status).toBe('unmatched');
      });
    });

    test('conflict markers survive gateway/file normalization, multi-file loadSession dedupe, and turn-level coverage reconciliation', async () => {
      const originA = { channel: 'telegram', chat_id: 'chat-r1', message_id: 'msg-r1-a' };
      const originB = { channel: 'telegram', chat_id: 'chat-r1', message_id: 'msg-r1-b' };
      const originC = { channel: 'telegram', chat_id: 'chat-r1', message_id: 'msg-r1-c' };
      const refA = makeVoiceRef(originA)!;
      const refB = makeVoiceRef(originB)!;
      const refC = makeVoiceRef(originC)!;

      // (1) Gateway message with conflicting originatingEvent (B) vs voice_ref (A) must NOT be filled by a file copy carrying A.
      const gwReader = openclawGatewayReader({
        transport: {
          async call(method) {
            if (method === 'sessions.list') {
              return { sessions: [{ key: 's-r1-gw', updatedAt: Date.parse('2026-06-05T10:00:00Z') }], hasMore: false };
            }
            if (method === 'chat.history') {
              return {
                sessionId: 'sess-r1-gw',
                hasMore: false,
                messages: [
                  {
                    role: 'user',
                    timestamp: '2026-06-05T10:00:00Z',
                    content: 'conflicted gateway voice note',
                    originatingEvent: originB,
                    voice_ref: refA,
                    __openclaw: { id: 'gw-r1-1' },
                  },
                ],
              };
            }
            return {};
          },
        },
      });
      const gwConvs = await gwReader.list();
      expect(gwConvs).toHaveLength(1);
      expect(gwConvs[0]!.session.messages[0]!.voiceRef).toBeUndefined();
      expect(gwConvs[0]!.session.messages[0]!.voiceRefConflict).toBe(true);

      const dir = mkdtempSync(join(tmpdir(), 'gb-voice-r1-'));
      try {
        const conflictFile = join(dir, 'sess-r1-conflict.jsonl');
        writeFileSync(conflictFile, [
          JSON.stringify({ type: 'session', id: 'sess-r1-conflict', timestamp: '2026-06-05T10:00:00Z' }),
          JSON.stringify({
            type: 'message',
            timestamp: '2026-06-05T10:00:00Z',
            message: {
              role: 'user',
              timestamp: '2026-06-05T10:00:00Z',
              content: 'conflicted file voice note',
              originatingEvent: originB,
              voice_ref: refA,
            },
          }),
        ].join('\n') + '\n');
        const parsedConflict: ParsedSession[] = [];
        for await (const s of openclawAdapter.parse(conflictFile)) parsedConflict.push(s);
        expect(parsedConflict[0]!.messages[0]!.voiceRef).toBeUndefined();
        expect(parsedConflict[0]!.messages[0]!.voiceRefConflict).toBe(true);

        const homeDir = mkdtempSync(join(tmpdir(), 'gb-voice-r1-home-'));
        try {
          await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('personal-voice', 'Personal') ON CONFLICT DO NOTHING`);
          await withEnv({ GBRAIN_HOME: homeDir }, async () => {
            await runTranscriptArchive(engine, {
              mode: 'run',
              sourceId: 'personal-voice',
              now: new Date('2026-06-06T12:00:00Z'),
              readers: [
                {
                  harness: 'openclaw',
                  name: 'gw-conflict-vs-file',
                  async *scan() {
                    const ck = ['openclaw', 'sess-r1-gw'].join(':');
                    yield {
                      harness: 'openclaw',
                      via: 'gateway',
                      sessionId: 'sess-r1-gw',
                      conversationKey: ck,
                      days: ['2026-06-05'],
                      newest: '2026-06-05T10:00:00Z',
                      async load() {
                        return gwConvs[0]!;
                      },
                    };
                    yield {
                      harness: 'openclaw',
                      via: 'file',
                      sessionId: 'sess-r1-gw',
                      conversationKey: ck,
                      days: ['2026-06-05'],
                      newest: '2026-06-05T10:00:00Z',
                      async load() {
                        return {
                          harness: 'openclaw',
                          sessionId: 'sess-r1-gw',
                          conversationKey: ck,
                          channel: { chatType: 'direct' as const, verified: true },
                          session: {
                            meta: { harness: 'openclaw', sessionId: 'sess-r1-gw', startedAt: '2026-06-05T10:00:00Z' },
                            messages: [
                              {
                                role: 'user',
                                timestamp: '2026-06-05T10:00:00Z',
                                text: 'conflicted gateway voice note',
                                voiceRef: refA,
                                originatingEvent: originA,
                              },
                            ],
                          },
                        };
                      },
                    };
                  },
                },
              ],
            });
            expect((await lookupVoiceRefOnSource(engine, { sourceId: 'personal-voice', voiceRef: refA })).status).toBe('unmatched');
          });

          // (2) Multi-file loadSession deduplication: live + reset files for the same session with identical role/timestamp/text
          //     but conflicting originatingEvent (A vs B) must fail closed rather than keeping the first file's voiceRef.
          const rotRoot = join(dir, 'rot-sessions');
          const { mkdirSync } = await import('node:fs');
          mkdirSync(rotRoot, { recursive: true });
          writeFileSync(join(rotRoot, 'sess-rot.jsonl'), [
            JSON.stringify({ type: 'session', id: 'sess-rot', timestamp: '2026-06-05T11:00:00Z' }),
            JSON.stringify({
              type: 'message',
              timestamp: '2026-06-05T11:00:00Z',
              message: {
                role: 'user',
                timestamp: '2026-06-05T11:00:00Z',
                content: 'rotated duplicate turn',
                originatingEvent: originA,
              },
            }),
          ].join('\n') + '\n');
          writeFileSync(join(rotRoot, 'sess-rot.jsonl.reset.2026-06-05T11-05-00Z'), [
            JSON.stringify({ type: 'session', id: 'sess-rot', timestamp: '2026-06-05T11:00:00Z' }),
            JSON.stringify({
              type: 'message',
              timestamp: '2026-06-05T11:00:00Z',
              message: {
                role: 'user',
                timestamp: '2026-06-05T11:00:00Z',
                content: 'rotated duplicate turn',
                originatingEvent: originB,
              },
            }),
          ].join('\n') + '\n');

          const reader = fileReader({ format: 'openclaw', root: rotRoot, extension: '.jsonl' });
          const entries = [];
          for await (const entry of reader.scan!({ dayOf: (ts) => ts.slice(0, 10) })) entries.push(entry);
          expect(entries).toHaveLength(1);
          const loaded = await entries[0]!.load();
          expect(loaded).not.toBeNull();
          expect(loaded!.session.messages).toHaveLength(1);
          expect(loaded!.session.messages[0]!.voiceRef).toBeUndefined();
          expect(loaded!.session.messages[0]!.voiceRefConflict).toBe(true);
        } finally {
          rmSync(homeDir, { recursive: true, force: true });
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }

      // (3) Conflicted archived row on (slug S, turn T) invalidates another claim A on that same (slug S, turn T).
      const turnId = archiveMessageId({ role: 'user', timestamp: '2026-06-05T12:00:00Z', text: 'shared turn' });
      const report = assessVoiceRefCoverage({
        originals: [{ original_id: 'orig-r1-a', voice_ref: refA }],
        archivedTurns: [
          { slug: 'conversations/shared-turn', turn_id: turnId, voice_ref: refA },
          { slug: 'conversations/shared-turn', turn_id: turnId, originating_event: originB, voice_ref: refC },
        ],
      });
      expect(report.counts.exact_unique_association).toBe(0);
      expect(report.counts.ambiguous_association).toBe(1);
      expect(report.buckets.ambiguous_association[0]).toEqual({
        original_id: 'orig-r1-a',
        voice_ref: refA,
        reason: 'conflicting_archived_identity',
      });
      const bf = await backfillVoiceRefLinks(engine, {
        sourceId: 'personal-voice',
        originals: [{ original_id: 'orig-r1-a', voice_ref: refA }],
        archivedTurns: [
          { slug: 'conversations/shared-turn', turn_id: turnId, voice_ref: refA },
          { slug: 'conversations/shared-turn', turn_id: turnId, originating_event: originB, voice_ref: refC },
        ],
      });
      expect(bf.created).toBe(0);
      expect(bf.updated).toBe(0);
      expect(bf.skipped_non_unique).toBe(1);
      expect((await lookupVoiceRefOnSource(engine, { sourceId: 'personal-voice', voiceRef: refA })).status).toBe('unmatched');
      expect(bf.coverage.counts.exact_unique_association).toBe(0);
      expect(bf.coverage.counts.ambiguous_association).toBe(1);
    });

    test('poisons conflicted original refs, fills pre-upgrade same-id voice_ref forward, handles voice_ref_conflict flag, multi-page gateway conflict, and day-level ref poisoning', async () => {
      const originA = { channel: 'telegram', chat_id: 'chat-r2', message_id: 'msg-r2-a' };
      const originB = { channel: 'telegram', chat_id: 'chat-r2', message_id: 'msg-r2-b' };
      const refA = makeVoiceRef(originA)!;
      const refB = makeVoiceRef(originB)!;
      const turn1 = archiveMessageId({ role: 'user', timestamp: '2026-06-07T10:00:00Z', text: 'turn one' });

      // (1) Red-team CRITICAL: conflicted original poisons both its explicit voice_ref and derived origin ref against sibling originals.
      const origConflictReport = assessVoiceRefCoverage({
        originals: [
          { original_id: 'orig-bad', voice_ref: refA, originating_event: originB },
          { original_id: 'orig-sib-a', voice_ref: refA },
          { original_id: 'orig-sib-b', originating_event: originB },
        ],
        archivedTurns: [
          { slug: 'conversations/orig-c', turn_id: turn1, voice_ref: refA },
          { slug: 'conversations/orig-c2', turn_id: turn1, voice_ref: refB },
        ],
      });
      expect(origConflictReport.counts.exact_unique_association).toBe(0);
      expect(origConflictReport.counts.ambiguous_association).toBe(3);
      expect(origConflictReport.buckets.ambiguous_association.every((i) => i.reason === 'conflicting_original_identity')).toBe(true);

      // (2) Direct voice_ref_conflict: true on ArchivedTranscriptTurnRef invalidates sibling claim on the same (slug, turn_id).
      const flagReport = assessVoiceRefCoverage({
        originals: [{ original_id: 'orig-flag', voice_ref: refA }],
        archivedTurns: [
          { slug: 'conversations/flag-turn', turn_id: turn1, voice_ref: refA },
          { slug: 'conversations/flag-turn', turn_id: turn1, voice_ref_conflict: true },
        ],
      });
      expect(flagReport.counts.exact_unique_association).toBe(0);
      expect(flagReport.counts.ambiguous_association).toBe(1);
      expect(flagReport.buckets.ambiguous_association[0]?.reason).toBe('conflicting_archived_identity');

      // (3) Pre-upgrade same-event_id observation (no voice_ref) + post-upgrade re-read (with voice_ref) merges forward without disputing.
      const upgradeBase: Omit<EpisodeObservation, 'event_id' | 'voice_ref'> = {
        ...makeBaseEvent(),
        origin: 'openclaw-gateway',
        producer: 'prod-up',
        principal: 'prin-up',
        verifier: false,
        input_id: 'in-up',
        first_available_at: '2026-06-07T10:00:01Z',
        redacted: false,
      };
      const preUpgradeObs: EpisodeObservation = {
        ...upgradeBase,
        event_id: 'ev-upgrade-1',
      };
      const postUpgradeObs: EpisodeObservation = {
        ...upgradeBase,
        event_id: 'ev-upgrade-1',
        voice_ref: refA,
      };
      const upgradeProj = projectEpisodes(
        [preUpgradeObs, postUpgradeObs],
        { view: 'timeline', source_id: 'ep-voice', project: 'proj-alpha', format: 'full' },
        '2026-06-07T12:00:00Z',
      );
      expect(upgradeProj.items).toHaveLength(1);
      expect(upgradeProj.items[0]!.voice_ref).toBe(refA);
      expect(upgradeProj.items[0]!.conflict).toBe(false);
      expect(upgradeProj.items[0]!.disputed).toBe(false);

      // (4) Multi-page chat.history duplicate __openclaw.id with disagreeing originatingEvent fails closed.
      const multiPageGw = openclawGatewayReader({
        transport: {
          async call(method, params) {
            if (method === 'sessions.list') {
              return { sessions: [{ key: 's-mp', updatedAt: Date.parse('2026-06-07T10:00:00Z') }], hasMore: false };
            }
            if (method === 'chat.history') {
              const offset = Number((params as { offset?: number } | undefined)?.offset ?? 0);
              if (offset === 0) {
                return {
                  sessionId: 'sess-mp',
                  hasMore: true,
                  nextOffset: 1,
                  messages: [
                    { role: 'user', timestamp: '2026-06-07T10:00:00Z', content: 'paged voice note', originatingEvent: originA, __openclaw: { id: 'mp-1' } },
                  ],
                };
              }
              return {
                sessionId: 'sess-mp',
                hasMore: false,
                messages: [
                  { role: 'user', timestamp: '2026-06-07T10:00:00Z', content: 'paged voice note', originatingEvent: originB, __openclaw: { id: 'mp-1' } },
                ],
              };
            }
            return {};
          },
        },
      });
      const mpConvs = await multiPageGw.list();
      expect(mpConvs).toHaveLength(1);
      expect(mpConvs[0]!.session.messages).toHaveLength(1);
      expect(mpConvs[0]!.session.messages[0]!.voiceRef).toBeUndefined();
      expect(mpConvs[0]!.session.messages[0]!.voiceRefConflict).toBe(true);

      // (5) Day-level ref poisoning in collectDayVoiceLinks: turn1 conflicts between refA and refB, so turn2 on the same day cannot link refA.
      const homeDir = mkdtempSync(join(tmpdir(), 'gb-voice-r2-home-'));
      try {
        await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('personal-voice', 'Personal') ON CONFLICT DO NOTHING`);
        await withEnv({ GBRAIN_HOME: homeDir }, async () => {
          await runTranscriptArchive(engine, {
            mode: 'run',
            sourceId: 'personal-voice',
            now: new Date('2026-06-08T12:00:00Z'),
            readers: [
              {
                harness: 'openclaw',
                name: 'day-ref-poison',
                async *scan() {
                  const ck = ['openclaw', 'sess-day-poison'].join(':');
                  yield {
                    harness: 'openclaw',
                    via: 'gateway',
                    sessionId: 'sess-day-poison',
                    conversationKey: ck,
                    days: ['2026-06-07'],
                    newest: '2026-06-07T10:05:00Z',
                    async load() {
                      return {
                        harness: 'openclaw',
                        sessionId: 'sess-day-poison',
                        conversationKey: ck,
                        channel: { chatType: 'direct' as const, verified: true },
                        session: {
                          meta: { harness: 'openclaw', sessionId: 'sess-day-poison', startedAt: '2026-06-07T10:00:00Z' },
                          messages: [
                            { role: 'user', timestamp: '2026-06-07T10:00:00Z', text: 'same turn conflict', voiceRef: refA, originatingEvent: originA },
                            { role: 'user', timestamp: '2026-06-07T10:00:00Z', text: 'same turn conflict', voiceRef: refB, originatingEvent: originB },
                            { role: 'user', timestamp: '2026-06-07T10:05:00Z', text: 'later turn reusing poisoned ref', voiceRef: refA, originatingEvent: originA },
                          ],
                        },
                      };
                    },
                  };
                },
              },
            ],
          });
          expect((await lookupVoiceRefOnSource(engine, { sourceId: 'personal-voice', voiceRef: refA })).status).toBe('unmatched');
          expect((await lookupVoiceRefOnSource(engine, { sourceId: 'personal-voice', voiceRef: refB })).status).toBe('unmatched');
        });
      } finally {
        rmSync(homeDir, { recursive: true, force: true });
      }
    });

    test('upstream voiceRefConflictRefs poisons sibling turns/originals across mergeScanEntries, loadSession, alias conflicts, foldSameEventIdGroup, and backfill contention', async () => {
      const originA = { channel: 'telegram', chat_id: 'chat-r3', message_id: 'msg-r3-a' };
      const originB = { channel: 'telegram', chat_id: 'chat-r3', message_id: 'msg-r3-b' };
      const refA = makeVoiceRef(originA)!;
      const refB = makeVoiceRef(originB)!;

      // (1) extractExplicitVoiceIdentity exposes conflictedVoiceRefs for both cross-field and alias-pair conflicts.
      const crossExt = extractExplicitVoiceIdentity({ originatingEvent: originA, voice_ref: refB });
      expect(crossExt.status).toBe('conflict');
      if (crossExt.status === 'conflict') {
        expect(crossExt.conflictedVoiceRefs).toEqual([refA, refB].sort());
      }
      const aliasExt = extractExplicitVoiceIdentity({
        originatingEvent: { channel: 'telegram', chat_id: 'chat-r3', message_id: 'msg-r3-a', messageId: 'msg-r3-b' },
      });
      expect(aliasExt.status).toBe('conflict');
      if (aliasExt.status === 'conflict') {
        expect(aliasExt.conflictedVoiceRefs).toEqual([refA, refB].sort());
      }

      // (2) Gateway+file mergeScanEntries conflict on Turn 1 (refA vs refB) poisons Turn 2 carrying refA on the same day!
      const homeDir = mkdtempSync(join(tmpdir(), 'gb-voice-r3-home-'));
      const rotDir = mkdtempSync(join(tmpdir(), 'gb-voice-r3-rot-'));
      try {
        await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('personal-voice', 'Personal') ON CONFLICT DO NOTHING`);
        await withEnv({ GBRAIN_HOME: homeDir }, async () => {
          const ck = ['openclaw', 'sess-r3-merge'].join(':');
          await runTranscriptArchive(engine, {
            mode: 'run',
            sourceId: 'personal-voice',
            now: new Date('2026-06-10T12:00:00Z'),
            readers: [
              {
                harness: 'openclaw',
                name: 'r3-gw-file-poison',
                async *scan() {
                  yield {
                    harness: 'openclaw',
                    via: 'gateway',
                    sessionId: 'sess-r3-merge',
                    conversationKey: ck,
                    days: ['2026-06-09'],
                    newest: '2026-06-09T10:05:00Z',
                    async load() {
                      return {
                        harness: 'openclaw',
                        sessionId: 'sess-r3-merge',
                        conversationKey: ck,
                        channel: { chatType: 'direct' as const, verified: true },
                        session: {
                          meta: { harness: 'openclaw', sessionId: 'sess-r3-merge', startedAt: '2026-06-09T10:00:00Z' },
                          messages: [
                            { role: 'user', timestamp: '2026-06-09T10:00:00Z', text: 'turn 1 merged conflict', voiceRef: refA, originatingEvent: originA },
                            { role: 'user', timestamp: '2026-06-09T10:05:00Z', text: 'turn 2 sibling claiming refA', voiceRef: refA, originatingEvent: originA },
                          ],
                        },
                      };
                    },
                  };
                  yield {
                    harness: 'openclaw',
                    via: 'file',
                    sessionId: 'sess-r3-merge',
                    conversationKey: ck,
                    days: ['2026-06-09'],
                    newest: '2026-06-09T10:05:00Z',
                    async load() {
                      return {
                        harness: 'openclaw',
                        sessionId: 'sess-r3-merge',
                        conversationKey: ck,
                        channel: { chatType: 'direct' as const, verified: true },
                        session: {
                          meta: { harness: 'openclaw', sessionId: 'sess-r3-merge', startedAt: '2026-06-09T10:00:00Z' },
                          messages: [
                            { role: 'user', timestamp: '2026-06-09T10:00:00Z', text: 'turn 1 merged conflict', voiceRef: refB, originatingEvent: originB },
                            { role: 'user', timestamp: '2026-06-09T10:05:00Z', text: 'turn 2 sibling claiming refA', voiceRef: refA, originatingEvent: originA },
                          ],
                        },
                      };
                    },
                  };
                },
              },
            ],
          });
          expect((await lookupVoiceRefOnSource(engine, { sourceId: 'personal-voice', voiceRef: refA })).status).toBe('unmatched');
          expect((await lookupVoiceRefOnSource(engine, { sourceId: 'personal-voice', voiceRef: refB })).status).toBe('unmatched');
        });

        // (3) Multi-file loadSession conflict propagates voiceRefConflictRefs onto the deduplicated message.
        writeFileSync(join(rotDir, 'sess-r3-rot.jsonl'), [
          JSON.stringify({ type: 'session', id: 'sess-r3-rot', timestamp: '2026-06-09T11:00:00Z' }),
          JSON.stringify({ type: 'message', timestamp: '2026-06-09T11:00:00Z', message: { role: 'user', timestamp: '2026-06-09T11:00:00Z', content: 'rot turn 1', originatingEvent: originA } }),
        ].join('\n') + '\n');
        writeFileSync(join(rotDir, 'sess-r3-rot.jsonl.reset.2026-06-09T11-05-00Z'), [
          JSON.stringify({ type: 'session', id: 'sess-r3-rot', timestamp: '2026-06-09T11:00:00Z' }),
          JSON.stringify({ type: 'message', timestamp: '2026-06-09T11:00:00Z', message: { role: 'user', timestamp: '2026-06-09T11:00:00Z', content: 'rot turn 1', originatingEvent: originB } }),
        ].join('\n') + '\n');
        const rotEntries = [];
        for await (const e of fileReader({ format: 'openclaw', root: rotDir, extension: '.jsonl' }).scan!({ dayOf: (ts) => ts.slice(0, 10) })) {
          rotEntries.push(e);
        }
        const rotLoaded = await rotEntries[0]!.load();
        expect(rotLoaded!.session.messages[0]!.voiceRefConflict).toBe(true);
        expect(rotLoaded!.session.messages[0]!.voiceRefConflictRefs).toEqual([refA, refB].sort());

        // (4) assessVoiceRefCoverage poisons sibling turn/original via voice_ref_conflict_refs AND alias-conflicted originating_event.
        const t1 = archiveMessageId({ role: 'user', timestamp: '2026-06-09T12:00:00Z', text: 't1' });
        const t2 = archiveMessageId({ role: 'user', timestamp: '2026-06-09T12:01:00Z', text: 't2' });
        const covUpstream = assessVoiceRefCoverage({
          originals: [{ original_id: 'orig-up-a', voice_ref: refA }],
          archivedTurns: [
            { slug: 'conversations/up-1', turn_id: t1, voice_ref_conflict: true, voice_ref_conflict_refs: [refA, refB] },
            { slug: 'conversations/up-2', turn_id: t2, voice_ref: refA },
          ],
        });
        expect(covUpstream.counts.exact_unique_association).toBe(0);
        expect(covUpstream.counts.ambiguous_association).toBe(1);

        const covAlias = assessVoiceRefCoverage({
          originals: [
            { original_id: 'orig-alias-bad', originating_event: { channel: 'telegram', chat_id: 'chat-r3', message_id: 'msg-r3-a', messageId: 'msg-r3-b' } as unknown as { channel: string; chat_id: string; message_id: string } },
            { original_id: 'orig-alias-sib', voice_ref: refA },
          ],
          archivedTurns: [{ slug: 'conversations/alias-1', turn_id: t2, voice_ref: refA }],
        });
        expect(covAlias.counts.exact_unique_association).toBe(0);
        expect(covAlias.counts.ambiguous_association).toBe(2);

        // (5) foldSameEventIdGroup refuses to fold when unknown_fields includes 'voice_ref', and preserves distinct[0] metadata on clean pre-upgrade fold.
        const foldBase: Omit<EpisodeObservation, 'event_id' | 'voice_ref'> = {
          ...makeBaseEvent(),
          origin: 'openclaw-gateway',
          producer: 'prod-fold-early',
          principal: 'prin-fold',
          verifier: false,
          input_id: 'in-fold-1',
          first_available_at: '2026-06-09T10:00:01Z',
          redacted: false,
        };
        const craftedConflict = projectEpisodes(
          [
            { ...foldBase, event_id: 'ev-fold-bad', unknown_fields: ['voice_ref'] },
            { ...foldBase, event_id: 'ev-fold-bad', voice_ref: refA, unknown_fields: ['voice_ref'] },
          ],
          { view: 'timeline', source_id: 'ep-voice', project: 'proj-alpha', format: 'full' },
          '2026-06-09T12:00:00Z',
        );
        expect(craftedConflict.items).toHaveLength(2);
        expect(craftedConflict.items.every((i) => i.conflict === true)).toBe(true);

        const cleanFold = projectEpisodes(
          [
            { ...foldBase, event_id: 'ev-fold-ok', first_available_at: '2026-06-09T10:00:01Z', producer: 'prod-fold-early' },
            { ...foldBase, event_id: 'ev-fold-ok', first_available_at: '2026-06-09T10:05:00Z', producer: 'prod-fold-late', voice_ref: refA },
          ],
          { view: 'timeline', source_id: 'ep-voice', project: 'proj-alpha', format: 'full' },
          '2026-06-09T12:00:00Z',
        );
        expect(cleanFold.items).toHaveLength(1);
        expect(cleanFold.items[0]!.voice_ref).toBe(refA);
        expect(cleanFold.items[0]!.producer).toBe('prod-fold-early');
        expect(cleanFold.items[0]!.first_available_at).toBe('2026-06-09T10:00:01Z');

        // (6) backfillVoiceRefLinks cross-page conflict + upsertPageVoiceRefLinks missing target conflict + lock contention.
        await engine.putPage('conversations/r3-page-a', { title: 'Page A', type: 'transcript', compiled_truth: 'a' }, { sourceId: 'personal-voice' });
        await engine.putPage('conversations/r3-page-b', { title: 'Page B', type: 'transcript', compiled_truth: 'b' }, { sourceId: 'personal-voice' });
        const refCross = makeVoiceRef({ channel: 'telegram', chat_id: 'chat-r3', message_id: 'msg-r3-cross' })!;
        await upsertPageVoiceRefLinks(engine, {
          sourceId: 'personal-voice',
          slug: 'conversations/r3-page-a',
          links: [{ voice_ref: refCross, turn_id: t1 }],
        });
        const bfCross = await backfillVoiceRefLinks(engine, {
          sourceId: 'personal-voice',
          originals: [{ original_id: 'orig-cross', voice_ref: refCross }],
          archivedTurns: [{ slug: 'conversations/r3-page-b', turn_id: t2, voice_ref: refCross }],
        });
        expect(bfCross.created).toBe(0);
        expect(bfCross.conflicts.some((c) => c.reason === 'voice_ref_already_linked_to_other_page')).toBe(true);

        const missingUpsert = await upsertPageVoiceRefLinks(engine, {
          sourceId: 'personal-voice',
          slug: 'conversations/r3-does-not-exist',
          links: [{ voice_ref: refCross, turn_id: t2 }],
        });
        expect(missingUpsert.created).toBe(0);
        expect(missingUpsert.conflicts).toEqual([{ voice_ref: refCross, turn_id: t2, reason: 'target_page_missing_or_deleted' }]);

        const { withRefreshingLock } = await import('../src/core/db-lock.ts');
        await withRefreshingLock(engine, 'transcripts-archive:personal-voice', async () => {
          await expect(
            backfillVoiceRefLinks(engine, {
              sourceId: 'personal-voice',
              originals: [],
              archivedTurns: [],
            }),
          ).rejects.toThrow();
        });
      } finally {
        rmSync(homeDir, { recursive: true, force: true });
        rmSync(rotDir, { recursive: true, force: true });
      }
    });
  });
});
