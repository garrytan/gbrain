import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import { withEnv } from '../helpers/with-env.ts';
import { enableEpisodes, purgeEpisodes, queryEpisodes } from '../../src/core/episodes/service.ts';
import { syncEpisodes } from '../../src/core/episodes/sync.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import type { AuthInfo } from '../../src/core/operations.ts';
import { archiveMessageId } from '../../src/core/transcripts/archive-message-id.ts';
import {
  VOICE_REF_RAW_SOURCE,
  backfillVoiceRefLinks,
  lookupPageVoiceRefs,
  lookupVoiceRefOnSource,
  makeVoiceRef,
  upsertPageVoiceRefLinks,
} from '../../src/core/voice-ref/index.ts';

(hasDatabase() ? describe : describe.skip)('PostgreSQL voice_ref round-trip (episodes + two-way transcript linkage)', () => {
  afterAll(teardownDB);

  test('create, query, correction preservation, idempotent backfill, MCP gate, and delete/purge scrub on PostgreSQL', async () => {
    const engine = await setupDB();
    const homeDir = mkdtempSync(join(tmpdir(), 'gb-pg-voice-'));
    try {
      await withEnv({ GBRAIN_HOME: homeDir }, async () => {
        const origin1 = { channel: 'telegram', chat_id: 'pg-chat-01', topic_id: 'pg-topic-05', message_id: 'pg-msg-701' };
        const origin2 = { channel: 'telegram', chat_id: 'pg-chat-01', topic_id: 'pg-topic-05', message_id: 'pg-msg-702' };
        const ref1 = makeVoiceRef(origin1);
        const ref2 = makeVoiceRef(origin2);

        // 1. Seed a private transcript source + page and a separate episode source.
        await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('pg-voice-tr', 'PG Voice Tr') ON CONFLICT DO NOTHING");
        await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('pg-voice-ep', 'PG Voice Ep') ON CONFLICT DO NOTHING");
        const slug = 'conversations/sessions/2026-06-01-pg-synth';
        await engine.putPage(slug, { type: 'note', title: 'Synthetic Session', compiled_truth: 'synthetic transcript turn', timeline: '' }, { sourceId: 'pg-voice-tr' });

        const turnV1 = archiveMessageId({ role: 'user', timestamp: '2026-06-01T10:00:00Z', text: 'first wording' });
        const turnV2 = archiveMessageId({ role: 'user', timestamp: '2026-06-01T10:00:00Z', text: 'corrected wording' });
        const turn2 = archiveMessageId({ role: 'user', timestamp: '2026-06-01T10:05:00Z', text: 'second turn' });

        // 2. Link initial turn, apply correction, verify version bump + previous_turn_ids preservation.
        const first = await upsertPageVoiceRefLinks(engine, {
          sourceId: 'pg-voice-tr',
          slug,
          links: [{ voice_ref: ref1, turn_id: turnV1, channel: 'telegram', identity_fields: ['channel', 'chat_id', 'topic_id', 'message_id'] }],
        });
        expect(first.created).toBe(1);

        const edited = await upsertPageVoiceRefLinks(engine, {
          sourceId: 'pg-voice-tr',
          slug,
          links: [{ voice_ref: ref1, turn_id: turnV2, channel: 'telegram', identity_fields: ['channel', 'chat_id', 'topic_id', 'message_id'] }],
        });
        expect(edited.updated).toBe(1);

        // 3. Idempotent backfill with 4-bucket zero-inference coverage.
        const backfillOpts = {
          sourceId: 'pg-voice-tr',
          originals: [
            { original_id: 'pg-o1', originating_event: origin1 },
            { original_id: 'pg-o2', originating_event: origin2 },
            { original_id: 'pg-o3-missing' },
          ],
          archivedTurns: [
            { slug, turn_id: turnV2, originating_event: origin1 },
            { slug, turn_id: turn2, originating_event: origin2 },
          ],
        };
        const run1 = await backfillVoiceRefLinks(engine, { ...backfillOpts, dryRun: false });
        expect(run1.created).toBe(1);
        expect(run1.unchanged).toBe(1);
        expect(run1.coverage.counts_by_label['Exact unique association']).toBe(2);
        expect(run1.coverage.counts_by_label['Missing originating-event metadata']).toBe(1);

        const run2 = await backfillVoiceRefLinks(engine, { ...backfillOpts, dryRun: false });
        expect(run2.created).toBe(0);
        expect(run2.updated).toBe(0);
        expect(run2.unchanged).toBe(2);

        // 4. Enroll and sync episodes carrying opaque voice_ref and verify two-way lookup + MCP gate.
        const jsonlPath = join(homeDir, 'pg-episodes.jsonl');
        writeFileSync(jsonlPath, '');
        await enableEpisodes(engine, {
          source_id: 'pg-voice-ep',
          tenant: 'acme-example',
          project: 'proj-pg',
          room: 'room-pg',
          dictionary: ['bash'],
          readers: ['oauth_client:pg-reader'],
          inputs: [{ id: 'in1', origin: 'portable', producer: 'prod1', principal: 'prin1', path: jsonlPath }],
        });
        writeFileSync(
          jsonlPath,
          JSON.stringify({
            schema_version: 'engineering-event/v1',
            source_id: 'pg-voice-ep',
            tenant: 'acme-example',
            project: 'proj-pg',
            room: 'room-pg',
            event_id: 'e1',
            producer_stream: 'in1',
            seq: 1,
            occurred_at: '2026-06-01T10:01:00Z',
            kind: 'tool_result',
            status: 'ok',
            provenance: 'observed',
            run_id: 'r1',
            tool: 'bash',
            tool_exit_ok: true,
            voice_ref: ref1,
            cited_event_ids: [],
            unknown_fields: [],
          }) + '\n',
        );
        const synced = await syncEpisodes(engine, 'pg-voice-ep', 'proj-pg');
        expect('inserted' in synced ? synced.inserted : -1).toBe(1);

        const twoWay = await lookupVoiceRefOnSource(engine, {
          sourceId: 'pg-voice-tr',
          voiceRef: ref1,
          episodeSourceId: 'pg-voice-ep',
          project: 'proj-pg',
        });
        expect(twoWay.status).toBe('unique');
        expect(twoWay.transcripts[0]!.turn_version).toBe(2);
        expect(twoWay.transcripts[0]!.previous_turn_ids).toEqual([turnV1]);
        expect(twoWay.episode_event_ids).toEqual(['e1']);

        // Reverse lookup resolves both old and new turn IDs.
        expect((await lookupPageVoiceRefs(engine, { sourceId: 'pg-voice-tr', slug, turnId: turnV1 }))[0]?.voice_ref).toBe(ref1);

        // Zero raw platform IDs in stored raw_data.
        const rawRows = await engine.getRawData(slug, VOICE_REF_RAW_SOURCE, { sourceId: 'pg-voice-tr' });
        expect(JSON.stringify(rawRows[0]!.data)).not.toContain('pg-chat-01');

        // MCP publish gate enforced on PostgreSQL.
        const clientAuth: AuthInfo = {
          token: 'demo',
          clientId: 'pg-reader',
          clientName: 'PG Reader',
          principal: { kind: 'oauth_client', id: 'pg-reader' },
          scopes: ['read'],
          sourceId: 'pg-voice-ep',
          allowedSources: ['pg-voice-ep'],
          hasSourceGrant: true,
          allowedOperations: ['episode_query', 'whoami'],
          privatePages: { mode: 'granted_sources', sources: ['pg-voice-ep'] },
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        };
        const blockedRaw = await dispatchToolCall(
          engine,
          'episode_query',
          { source_id: 'pg-voice-ep', project: 'proj-pg', voice_ref: ref1 },
          { remote: true, transport: 'http', sourceId: 'pg-voice-ep', auth: clientAuth },
        );
        expect(blockedRaw.isError).toBe(true);
        expect(JSON.parse(blockedRaw.content[0]!.text).code).toBe('episodes_disabled');

        await engine.setConfig('mcp.publish_episodes', 'true');
        const allowedRaw = await dispatchToolCall(
          engine,
          'episode_query',
          { source_id: 'pg-voice-ep', project: 'proj-pg', voice_ref: ref1 },
          { remote: true, transport: 'http', sourceId: 'pg-voice-ep', auth: clientAuth },
        );
        expect(allowedRaw.isError).not.toBe(true);
        expect(JSON.parse(allowedRaw.content[0]!.text).items[0]?.voice_ref).toBe(ref1);

        // 5. Delete transcript page & purge episodes -> complete cascade scrub.
        await engine.deletePages([slug], { sourceId: 'pg-voice-tr' });
        expect((await lookupVoiceRefOnSource(engine, { sourceId: 'pg-voice-tr', voiceRef: ref1 })).status).toBe('unmatched');

        const prev = await purgeEpisodes(engine, { source_id: 'pg-voice-ep', project: 'proj-pg' }, 'preview');
        const prg = await purgeEpisodes(engine, { source_id: 'pg-voice-ep', project: 'proj-pg' }, prev.token as string);
        expect(prg.purged).toBe(true);
        await expect(queryEpisodes(engine, { view: 'timeline', source_id: 'pg-voice-ep', project: 'proj-pg', voice_ref: ref1 })).rejects.toThrow();
      });
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  }, 90000);
});
