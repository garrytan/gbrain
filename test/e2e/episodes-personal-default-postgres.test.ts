import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';
import { withEnv } from '../helpers/with-env.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import type { AuthInfo } from '../../src/core/operations.ts';
import { ensureSoloDeclaredAudience } from '../../src/core/facts/writeback-audience.ts';
import {
  PERSONAL_EPISODES_DEFAULT_PROJECT,
  PERSONAL_EPISODES_DEFAULT_SOURCE,
  PERSONAL_EPISODES_ENABLED_KEY,
  ensurePersonalDefaultEpisodesEnrollment,
  personalDefaultStreamPath,
  queryPersonalEpisodes,
  recordPersonalEpisodeEvents,
  resolvePersonalEpisodesEligibility,
  stopPersonalDefaultEpisodes,
} from '../../src/core/episodes/personal-default.ts';
import { episodesDue, syncDueEpisodes, syncEpisodes } from '../../src/core/episodes/sync.ts';
import {
  drainPersonalEpisodeHooks,
  recordLiveCliOpEpisodeFireAndForget,
  recordLiveTurnContextEpisodeFireAndForget,
} from '../../src/core/episodes/live-hooks.ts';
import { runScheduledEpisodesTick } from '../../src/core/episodes/schedule.ts';
import { localPolicyDir } from '../../src/core/episodes/service.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive } from '../../src/core/transcripts/archive.ts';
import { archiveMessageId } from '../../src/core/transcripts/archive-message-id.ts';
import { VOICE_REF_RAW_SOURCE, makeVoiceRef } from '../../src/core/voice-ref/index.ts';
import { staticReader } from '../helpers/transcript-archive.ts';

(hasDatabase() ? describe : describe.skip)('PostgreSQL private-by-default personal execution history + voice_ref E2E', () => {
  afterAll(teardownDB);

  test('full personal-brain default flow, voice_ref linkage, remote refusal, no retroactive capture, shared/opt-out/stop controls on Postgres', async () => {
    const engine = await setupDB();
    const homeDir = mkdtempSync(join(tmpdir(), 'gb-pg-personal-ep-'));
    try {
      await withEnv({ GBRAIN_HOME: homeDir, HOME: homeDir }, async () => {
        // 1. Unknown audience (unset) stays OFF.
        expect(await resolvePersonalEpisodesEligibility(engine, { remote: false, config: null, brainId: 'host' })).toMatchObject({
          eligible: false,
          source: 'unknown',
        });
        expect(await episodesDue(engine, new Date())).toBe(false);

        // 2. Pre-existing content + fresh solo personal init (covers fresh & upgraded personal brains).
        await engine.putPage('notes/pre-existing', {
          type: 'note',
          title: 'Pre-existing Note',
          compiled_truth: 'Pre-existing note before personal episodes activation.',
          timeline: '',
        });
        const cfg = { engine: 'postgres' as const };
        expect(await ensureSoloDeclaredAudience(engine, cfg, { fresh: true, brainId: 'host' })).toBe(true);

        // Seed pre-existing historical line BEFORE activation -> must NOT be captured!
        mkdirSync(localPolicyDir(), { recursive: true, mode: 0o700 });
        writeFileSync(
          personalDefaultStreamPath(),
          JSON.stringify({
            schema_version: 'engineering-event/v1',
            source_id: PERSONAL_EPISODES_DEFAULT_SOURCE,
            tenant: 'personal',
            project: PERSONAL_EPISODES_DEFAULT_PROJECT,
            room: 'local',
            event_id: 'e99',
            producer_stream: 'personal-local',
            seq: 1,
            occurred_at: '2025-01-01T00:00:00Z',
            kind: 'tool_result',
            status: 'failed',
            provenance: 'observed',
            run_id: 'r99',
            tool: 'bash',
            cited_event_ids: [],
            unknown_fields: [],
          }) + '\n',
        );

        // Auto-enroll via maintenance syncDueEpisodes.
        expect(await episodesDue(engine, new Date())).toBe(true);
        const tick = await syncDueEpisodes(engine, new Date(), Date.now() + 5000);
        expect(tick.code).toBe('ok');
        expect(((await queryPersonalEpisodes(engine, {}, { remote: false, config: cfg, brainId: 'host' })).items as unknown[]).length).toBe(0);

        // 3. Archive private conversation with explicit voice turn.
        await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
        const origin = { channel: 'telegram', chat_id: 'pg-personal-chat', topic_id: 'pg-topic-1', message_id: 'pg-msg-42' };
        const voiceRef = makeVoiceRef(origin);
        const turnTs = '2026-06-20T09:00:00Z';
        const turnText = 'Verify the failing test and record the fix.';
        const turnId = archiveMessageId({ role: 'user', timestamp: turnTs, text: turnText });
        const conv = {
          harness: 'openclaw' as const,
          conversationKey: 'pg-sess-1',
          channel: { chatType: 'direct' as const, verified: true },
          session: {
            meta: { harness: 'openclaw' as const, sessionId: 'pg-sess-1', startedAt: turnTs },
            messages: [
              { role: 'user' as const, timestamp: turnTs, text: turnText, voiceRef, originatingEvent: origin },
              { role: 'assistant' as const, timestamp: '2026-06-20T09:00:05Z', text: 'Checking now.' },
            ],
          },
        };
        const arch = await runTranscriptArchive(engine, {
          mode: 'run',
          now: new Date('2026-06-20T10:00:00Z'),
          readers: [staticReader('openclaw', [conv])],
        });
        expect(arch.written).toBe(1);
        const slug = arch.days[0]!.slug!;

        // 4. Record failed attempt + linked correction carrying voice_ref and sync.
        const rec = await recordPersonalEpisodeEvents(engine, [
          { event_id: 'e1', kind: 'tool_result', status: 'failed', run_id: 'r1', seq: 1, occurred_at: '2026-06-20T09:01:00Z', tool: 'bash', tool_exit_ok: false, error_code: 'tool_failed', originating_event: origin },
          { event_id: 'e2', kind: 'correction', status: 'completed', run_id: 'r1', seq: 2, occurred_at: '2026-06-20T09:02:00Z', tool: 'edit', reason: 'fixed', target_id: 'e1', cited_event_ids: ['e1'], originating_event: origin },
        ], { remote: false, config: cfg, brainId: 'host', sync: true });
        expect(rec.recorded).toBe(2);

        // Local owner query retrieves both + auto-linked voice_links; zero raw IDs.
        const res = await queryPersonalEpisodes(engine, { format: 'full' }, { remote: false, config: cfg, brainId: 'host' });
        expect((res.items as Array<{ event_id: string }>).map((i) => i.event_id)).toEqual(['e1', 'e2']);
        const links = res.voice_links as Record<string, { status: string; transcripts: Array<{ slug: string; turn_id: string }> }>;
        expect(links[voiceRef]).toMatchObject({ status: 'unique', transcripts: [{ slug, turn_id: turnId }] });
        const rawRows = await engine.getRawData(slug, VOICE_REF_RAW_SOURCE, { sourceId: 'conversations' });
        expect(JSON.stringify(rawRows)).not.toContain('pg-personal-chat');

        // Remote MCP stays strictly OFF & refused.
        const auth: AuthInfo = {
          token: 'pg-tok',
          clientId: 'pg-c1',
          clientName: 'PG Client',
          principal: { kind: 'oauth_client', id: 'pg-c1' },
          scopes: ['read'],
          sourceId: PERSONAL_EPISODES_DEFAULT_SOURCE,
          allowedSources: [PERSONAL_EPISODES_DEFAULT_SOURCE],
          hasSourceGrant: true,
          allowedOperations: ['episode_query', 'whoami'],
          privatePages: { mode: 'granted_sources', sources: [PERSONAL_EPISODES_DEFAULT_SOURCE] },
          expiresAt: Math.floor(Date.now() / 1000) + 3600,
        };
        const denied = await dispatchToolCall(
          engine,
          'episode_query',
          { source_id: PERSONAL_EPISODES_DEFAULT_SOURCE, project: PERSONAL_EPISODES_DEFAULT_PROJECT },
          { remote: true, transport: 'http', sourceId: PERSONAL_EPISODES_DEFAULT_SOURCE, auth },
        );
        expect(denied.isError).toBe(true);
        expect(JSON.parse(denied.content[0]!.text).code).toBe('episodes_disabled');

        // Group chats (audience members without a credential) keep it on; a group chat's own credential turns it off and still reads nothing.
        const eligibility = () => resolvePersonalEpisodesEligibility(engine, { remote: false, config: cfg, brainId: 'host' });
        await engine.setConfig('access.owner_member', 'owner-example');
        await engine.executeRaw("INSERT INTO access_members (id, display_name) VALUES ('owner-example', 'Owner')");
        await engine.executeRaw("INSERT INTO access_members (id, display_name, kind) VALUES ('group-one-example', 'Group One', 'audience'), ('group-two-example', 'Group Two', 'audience')");
        expect(await eligibility()).toMatchObject({ eligible: true, source: 'default' });
        const tokenId = (await engine.executeRaw<{ id: string }>("INSERT INTO access_tokens (name, token_hash, member_id) VALUES ('group-token-example', 'hash-example', 'group-one-example') RETURNING id::text AS id"))[0]!.id;
        expect(await eligibility()).toMatchObject({ eligible: false, source: 'shared' });
        await engine.setConfig('mcp.publish_episodes', 'true');
        const groupDenied = await dispatchToolCall(
          engine,
          'episode_query',
          { source_id: PERSONAL_EPISODES_DEFAULT_SOURCE, project: PERSONAL_EPISODES_DEFAULT_PROJECT },
          { remote: true, transport: 'http', sourceId: PERSONAL_EPISODES_DEFAULT_SOURCE, auth: { ...auth, principal: { kind: 'legacy_token', id: tokenId }, member: { id: 'group-one-example', groups: [] } } },
        );
        expect(groupDenied.isError).toBe(true);
        expect(JSON.parse(groupDenied.content[0]!.text).code).toBe('episodes_unavailable');
        await engine.setConfig('mcp.publish_episodes', 'false');
        await engine.executeRaw("DELETE FROM access_tokens WHERE name = 'group-token-example'");
        expect(await eligibility()).toMatchObject({ eligible: true });

        // 5. Mounted brain refused, retention expiry prunes, and explicit stop halts further capture.
        expect(await resolvePersonalEpisodesEligibility(engine, { remote: false, config: cfg, brainId: 'mounted-x' })).toMatchObject({ eligible: false, source: 'mount' });
        await engine.executeRaw("UPDATE episode_evidence SET expires_at = clock_timestamp() - interval '1 hour' WHERE event_id = 'e1'");
        await syncEpisodes(engine, PERSONAL_EPISODES_DEFAULT_SOURCE, PERSONAL_EPISODES_DEFAULT_PROJECT);
        expect(((await queryPersonalEpisodes(engine, {}, { remote: false, config: cfg, brainId: 'host' })).items as Array<{ event_id: string }>).map((i) => i.event_id)).toEqual(['e2']);

        // Live runtime hooks capture local turn + CLI correction on real Postgres 16.
        recordLiveTurnContextEpisodeFireAndForget({
          engine,
          remote: false,
          brainId: 'host',
          config: cfg,
          kind: 'turn_context',
          channel: 'claude-code',
          sessionId: 'pg-live-sess-1',
          deliveredCount: 2,
        });
        recordLiveCliOpEpisodeFireAndForget({
          engine,
          remote: false,
          brainId: 'host',
          config: cfg,
          opName: 'correct',
          runtime: 'cold-cli',
          ok: true,
          durationMs: 31,
          isCorrection: true,
        });
        await drainPersonalEpisodeHooks(2000);
        await syncEpisodes(engine, PERSONAL_EPISODES_DEFAULT_SOURCE, PERSONAL_EPISODES_DEFAULT_PROJECT);
        const liveQ = await queryPersonalEpisodes(engine, { format: 'full', limit: 20 }, { remote: false, config: cfg, brainId: 'host' });
        const liveItems = liveQ.items as Array<{ kind: string; tool?: string }>;
        expect(liveItems.some((i) => i.kind === 'run' && i.tool === 'turn_context')).toBe(true);
        expect(liveItems.some((i) => i.kind === 'correction' && i.tool === 'correct')).toBe(true);

        await stopPersonalDefaultEpisodes(engine, 'disabled', { remote: false });
        expect(await engine.getConfig(PERSONAL_EPISODES_ENABLED_KEY)).toBe('false');
        expect((await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: cfg, brainId: 'host' })).enrolled).toBe(false);
        expect((await recordPersonalEpisodeEvents(engine, [
          { event_id: 'e3', kind: 'tool_result', status: 'ok', run_id: 'r2', tool: 'test' },
        ], { remote: false, config: cfg, brainId: 'host', sync: true })).recorded).toBe(0);

        // Read-only expired-row wake through runScheduledEpisodesTick prunes disabled partition on Postgres 16.
        await engine.executeRaw("UPDATE episode_evidence SET expires_at = clock_timestamp() - interval '1 hour' WHERE event_id = 'e2'");
        expect(await episodesDue(engine, new Date())).toBe(true);
        const pruneTick = await runScheduledEpisodesTick(engine, {
          now: new Date(),
          budgetMs: 5000,
          service: { episodesDue, syncDueEpisodes },
        });
        expect(pruneTick.ran).toBe(true);
        const rem = await engine.executeRaw<{ c: number }>("SELECT count(*)::int AS c FROM episode_evidence WHERE event_id = 'e2'");
        expect(Number(rem[0]!.c)).toBe(0);
      });
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
