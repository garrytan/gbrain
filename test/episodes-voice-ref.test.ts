import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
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
          { original_id: 'orig-8-self-conflict', originating_event: originExact, voice_ref: refUnmatched },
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
                yield {
                  harness: 'openclaw',
                  via: 'file',
                  sessionId: 'sess-tr-1',
                  conversationKey: 'openclaw:sess-tr-1',
                  days: ['2026-06-01'],
                  newest: '2026-06-01T10:01:30Z',
                  async load() {
                    return {
                      harness: 'openclaw',
                      sessionId: 'sess-tr-1',
                      conversationKey: 'openclaw:sess-tr-1',
                      channel: { chatType: 'direct' as const, verified: true },
                      session: parsedSessions[0]!,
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
  });
});
