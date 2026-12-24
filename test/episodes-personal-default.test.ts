/**
 * Disposable isolated-fixture E2E proof for private-by-default execution history
 * on eligible personal brains + automatic linkage of already-authorized private
 * voice references and archived conversations (PGLite).
 *
 * Uses strictly synthetic data, isolated temp GBRAIN_HOME per test, zero external
 * spend, zero network calls, and zero raw audio.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/operations.ts';
import { operationsByName } from '../src/core/operations.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { sourceGuardBlocksWrite } from '../src/core/source-resolver.ts';
import { ensureSoloDeclaredAudience } from '../src/core/facts/writeback-audience.ts';
import {
  PERSONAL_EPISODES_DEFAULT_PROJECT,
  PERSONAL_EPISODES_DEFAULT_SOURCE,
  PERSONAL_EPISODES_DICTIONARY,
  PERSONAL_EPISODES_ENABLED_KEY,
  PERSONAL_EPISODES_RETAINED_EVENTS_KEY,
  PERSONAL_EPISODES_RETENTION_DAYS_KEY,
  PERSONAL_EPISODES_SOURCE_KEY,
  ensurePersonalDefaultEpisodesEnrollment,
  personalDefaultStreamPath,
  queryPersonalEpisodes,
  recordPersonalEpisodeEvents,
  resolvePersonalArchiveVoiceLinks,
  resolvePersonalEpisodesEligibility,
  stopPersonalDefaultEpisodes,
} from '../src/core/episodes/personal-default.ts';
import { episodesDue, syncDueEpisodes, syncEpisodes } from '../src/core/episodes/sync.ts';
import { MAX_PERSONAL_DEFAULT_STREAM_BYTES, appendLocalEpisodeStreamLines, enableEpisodes, episodeStatus, localPolicy, localPolicyDir, purgeEpisodes, queryEpisodes, stopEpisodes } from '../src/core/episodes/service.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive } from '../src/core/transcripts/archive.ts';
import { archiveMessageId } from '../src/core/transcripts/archive-message-id.ts';
import {
  VOICE_REF_RAW_SOURCE,
  lookupVoiceRefOnSource,
  makeVoiceRef,
  upsertPageVoiceRefLinks,
} from '../src/core/voice-ref/index.ts';
import { collectStoredVoiceRefLinksBounded } from '../src/core/voice-ref/linkage.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { staticReader } from './helpers/transcript-archive.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

async function withDisposableHome<T>(fn: (homeDir: string) => Promise<T>): Promise<T> {
  const homeDir = mkdtempSync(join(tmpdir(), 'gb-personal-ep-'));
  try {
    return await withEnv({ GBRAIN_HOME: homeDir, HOME: homeDir }, () => fn(homeDir));
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
}

function makeRemoteReaderAuth(sourceId: string): AuthInfo {
  return {
    token: 'synth-token',
    clientId: 'remote-reader-a',
    clientName: 'Remote Reader A',
    principal: { kind: 'oauth_client', id: 'remote-reader-a' },
    scopes: ['read'],
    sourceId,
    allowedSources: [sourceId],
    hasSourceGrant: true,
    allowedOperations: ['episode_query', 'whoami'],
    privatePages: { mode: 'granted_sources', sources: [sourceId] },
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  };
}

describe('Personal-brain private-by-default execution history + voice-ref linkage (PGLite E2E)', () => {
  test('fresh eligible personal brain: auto-enrolls, captures failed attempt + linked correction, retrieves locally while remote MCP stays OFF, and auto-links private voice_ref + archived conversation', async () => {
    await withDisposableHome(async () => {
      // 1. Fresh solo personal brain initialization stamps brain.audience=personal.
      const cfg = { engine: 'pglite' as const };
      const stamped = await ensureSoloDeclaredAudience(engine, cfg, { fresh: true, brainId: 'host' });
      expect(stamped).toBe(true);
      expect(await engine.getConfig('mcp.publish_episodes')).toBeNull();

      // Single-source eligibility confirms eligible personal host brain.
      const elig = await resolvePersonalEpisodesEligibility(engine, { remote: false, config: cfg, brainId: 'host' });
      expect(elig).toMatchObject({ eligible: true, source: 'default', audience: 'personal' });

      // Maintenance probe sees initial personal-default enrollment is due, and syncDueEpisodes enrolls it.
      expect(await episodesDue(engine, new Date())).toBe(true);
      const initialTick = await syncDueEpisodes(engine, new Date(), Date.now() + 5000);
      expect(initialTick.code).toBe('ok');

      // Dedicated source & enabled enrollment exist with ZERO remote readers and mcp.publish_episodes still OFF.
      const status = await episodeStatus(engine, {
        source_id: PERSONAL_EPISODES_DEFAULT_SOURCE,
        project: PERSONAL_EPISODES_DEFAULT_PROJECT,
      });
      expect(status.mode).toBe('enabled');
      expect(status.count).toBe(0);
      expect(await engine.getConfig('mcp.publish_episodes')).toBeNull();

      // 2. Archive an already-authorized private conversation with an explicit voice turn (zero raw audio).
      await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
      const voiceOrigin = {
        channel: 'telegram',
        chat_id: 'synth-chat-101',
        topic_id: 'synth-topic-7',
        message_id: 'synth-msg-9001',
      };
      const expectedVoiceRef = makeVoiceRef(voiceOrigin);
      const voiceTurnText = 'Please retry the migration check after fixing the parser bug.';
      const voiceTurnTs = '2026-06-15T10:00:00Z';
      const voiceTurnId = archiveMessageId({ role: 'user', timestamp: voiceTurnTs, text: voiceTurnText });

      const conv = {
        harness: 'openclaw' as const,
        conversationKey: 'sess-voice-01',
        channel: { chatType: 'direct' as const, verified: true },
        session: {
          meta: { harness: 'openclaw' as const, sessionId: 'sess-voice-01', startedAt: voiceTurnTs },
          messages: [
            {
              role: 'user' as const,
              timestamp: voiceTurnTs,
              text: voiceTurnText,
              voiceRef: expectedVoiceRef,
              originatingEvent: voiceOrigin,
            },
            {
              role: 'assistant' as const,
              timestamp: '2026-06-15T10:00:10Z',
              text: 'Running the check now.',
            },
          ],
        },
      };
      const archived = await runTranscriptArchive(engine, {
        mode: 'run',
        now: new Date('2026-06-15T12:00:00Z'),
        readers: [staticReader('openclaw', [conv])],
      });
      expect(archived.enabled).toBe(true);
      expect(archived.written).toBe(1);
      const archivedSlug = archived.days[0]!.slug!;

      // 3. (a) Failed attempt + (b) linked correction captured forward-only under private-by-default enrollment.
      const recorded = await recordPersonalEpisodeEvents(
        engine,
        [
          {
            event_id: 'e1',
            kind: 'tool_result',
            status: 'failed',
            provenance: 'observed',
            run_id: 'r1',
            seq: 1,
            occurred_at: '2026-06-15T10:01:00Z',
            tool: 'bash',
            tool_exit_ok: false,
            error_code: 'tool_failed',
            originating_event: voiceOrigin,
            cited_event_ids: [],
          },
          {
            event_id: 'e2',
            kind: 'correction',
            status: 'completed',
            provenance: 'observed',
            run_id: 'r1',
            seq: 2,
            occurred_at: '2026-06-15T10:02:00Z',
            tool: 'edit',
            reason: 'fixed',
            target_id: 'e1',
            originating_event: voiceOrigin,
            cited_event_ids: ['e1'],
          },
        ],
        { remote: false, config: cfg, brainId: 'host', sync: true },
      );
      expect(recorded.enrolled).toBe(true);
      expect(recorded.recorded).toBe(2);
      expect((recorded.synced as { inserted?: number })?.inserted).toBe(2);

      // 4. (c) Later local owner retrieval returns failed attempt + linked correction + automatic voice/conversation link.
      const localRes = await queryPersonalEpisodes(
        engine,
        { view: 'timeline', format: 'full' },
        { remote: false, config: cfg, brainId: 'host' },
      );
      const items = localRes.items as Array<Record<string, unknown>>;
      expect(items.map((i) => i.event_id)).toEqual(['e1', 'e2']);
      expect(items[0]).toMatchObject({
        event_id: 'e1',
        kind: 'tool_result',
        status: 'failed',
        tool: 'bash',
        error_code: 'tool_failed',
        voice_ref: expectedVoiceRef,
      });
      expect(items[1]).toMatchObject({
        event_id: 'e2',
        kind: 'correction',
        status: 'completed',
        target_id: 'e1',
        cited_event_ids: ['e1'],
        voice_ref: expectedVoiceRef,
      });

      // (d) Automatic owner-private voice_ref + archived conversation linkage verified!
      const voiceLinks = localRes.voice_links as Record<string, { status: string; source_id: string; transcripts: Array<{ slug: string; turn_id: string; turn_version: number }> }>;
      expect(voiceLinks[expectedVoiceRef]).toMatchObject({
        status: 'unique',
        source_id: 'conversations',
        transcripts: [{ slug: archivedSlug, turn_id: voiceTurnId, turn_version: 1 }],
      });

      // Local CLI operation (episode_query with remote: false) also succeeds while mcp.publish_episodes is OFF and attaches voice_links.
      const cliOpRes = await operationsByName.episode_query!.handler(
        { engine, config: cfg, remote: false, transport: 'cli' } as never,
        { source_id: PERSONAL_EPISODES_DEFAULT_SOURCE, project: PERSONAL_EPISODES_DEFAULT_PROJECT, voice_ref: expectedVoiceRef },
      ) as Record<string, unknown>;
      expect((cliOpRes.items as Array<{ event_id: string }>).map((i) => i.event_id)).toEqual(['e1', 'e2']);
      expect((cliOpRes.voice_links as Record<string, unknown>)[expectedVoiceRef]).toBeDefined();

      // Two-way lookup via voice-ref module agrees and handles transcript correction version bumps.
      const correctedTurnId = archiveMessageId({ role: 'user', timestamp: voiceTurnTs, text: 'Corrected voice transcript text.' });
      const bump = await upsertPageVoiceRefLinks(engine, {
        sourceId: 'conversations',
        slug: archivedSlug,
        links: [{ voice_ref: expectedVoiceRef, turn_id: correctedTurnId, channel: 'telegram', identity_fields: ['channel', 'chat_id', 'topic_id', 'message_id'] }],
      });
      expect(bump.updated).toBe(1);
      const twoWay = await lookupVoiceRefOnSource(engine, {
        sourceId: 'conversations',
        voiceRef: expectedVoiceRef,
        episodeSourceId: PERSONAL_EPISODES_DEFAULT_SOURCE,
        project: PERSONAL_EPISODES_DEFAULT_PROJECT,
      });
      expect(twoWay.status).toBe('unique');
      expect(twoWay.transcripts[0]).toMatchObject({
        slug: archivedSlug,
        turn_id: correctedTurnId,
        turn_version: 2,
        previous_turn_ids: [voiceTurnId],
      });
      expect(twoWay.episode_event_ids).toEqual(['e1', 'e2']);

      // ZERO raw platform IDs or raw audio anywhere in raw_data or episode_evidence.
      const rawDataRows = await engine.getRawData(archivedSlug, VOICE_REF_RAW_SOURCE, { sourceId: 'conversations' });
      expect(JSON.stringify(rawDataRows)).not.toContain('synth-chat-101');
      expect(JSON.stringify(rawDataRows)).not.toContain('synth-msg-9001');
      const evidenceRows = await engine.executeRaw<{ data: unknown }>('SELECT data FROM episode_evidence');
      expect(JSON.stringify(evidenceRows)).not.toContain('synth-chat-101');
      expect(JSON.stringify(evidenceRows)).not.toContain('synth-msg-9001');

      // Remote MCP publication remains strictly OFF & refused!
      const remoteAuth = makeRemoteReaderAuth(PERSONAL_EPISODES_DEFAULT_SOURCE);
      const remoteBlocked = await dispatchToolCall(
        engine,
        'episode_query',
        { source_id: PERSONAL_EPISODES_DEFAULT_SOURCE, project: PERSONAL_EPISODES_DEFAULT_PROJECT, voice_ref: expectedVoiceRef },
        { remote: true, transport: 'http', sourceId: PERSONAL_EPISODES_DEFAULT_SOURCE, auth: remoteAuth },
      );
      expect(remoteBlocked.isError).toBe(true);
      expect(JSON.parse(remoteBlocked.content[0]!.text).code).toBe('episodes_disabled');

      // Even if mcp.publish_episodes were explicitly flipped on, personal-default has readers: [] so remote still refuses!
      await engine.setConfig('mcp.publish_episodes', 'true');
      const remoteStillDenied = await dispatchToolCall(
        engine,
        'episode_query',
        { source_id: PERSONAL_EPISODES_DEFAULT_SOURCE, project: PERSONAL_EPISODES_DEFAULT_PROJECT },
        { remote: true, transport: 'http', sourceId: PERSONAL_EPISODES_DEFAULT_SOURCE, auth: remoteAuth },
      );
      expect(remoteStillDenied.isError).toBe(true);
      expect(JSON.parse(remoteStillDenied.content[0]!.text).code).toBe('episodes_unavailable');

      // Remote voice-link resolution also returns empty (zero remote exposure).
      expect(await resolvePersonalArchiveVoiceLinks(engine, [expectedVoiceRef], { remote: true })).toEqual({});
    });
  });

  test('negative controls: shared brain (declared or >=2 enabled members) stays OFF with zero auto-capture', async () => {
    await withDisposableHome(async () => {
      // Case A: declared brain.audience = shared
      await engine.setConfig('brain.audience', 'shared');
      expect(await resolvePersonalEpisodesEligibility(engine, { remote: false, config: null, brainId: 'host' })).toMatchObject({
        eligible: false,
        source: 'shared',
        audience: 'shared',
      });
      expect(await episodesDue(engine, new Date())).toBe(false);
      expect((await syncDueEpisodes(engine, new Date(), Date.now() + 5000)).code).toBe('not_due');
      expect((await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: null, brainId: 'host' })).enrolled).toBe(false);
      expect(await engine.executeRaw('SELECT 1 FROM episode_enrollments')).toHaveLength(0);

      // Case B: brain.audience = personal BUT >=2 enabled access_members
      await engine.setConfig('brain.audience', 'personal');
      await engine.executeRaw("INSERT INTO access_members (id, display_name) VALUES ('alice-example', 'Alice'), ('bob-example', 'Bob')");
      expect(await resolvePersonalEpisodesEligibility(engine, { remote: false, config: null, brainId: 'host' })).toMatchObject({
        eligible: false,
        source: 'shared',
        audience: 'shared',
      });
      expect(await episodesDue(engine, new Date())).toBe(false);
      expect((await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e1', kind: 'tool_result', status: 'failed', run_id: 'r1', tool: 'bash' },
      ], { remote: false, config: null, brainId: 'host' })).recorded).toBe(0);
      expect(await engine.executeRaw('SELECT 1 FROM episode_enrollments')).toHaveLength(0);
    });
  });

  test('audience members without a credential do not turn it off; one with a credential, or a second person, does', async () => {
    await withDisposableHome(async () => {
      const eligibility = () => resolvePersonalEpisodesEligibility(engine, { remote: false, config: null, brainId: 'host' });
      await engine.setConfig('brain.audience', 'personal');
      await engine.setConfig('access.owner_member', 'owner-example');
      await engine.executeRaw("INSERT INTO access_members (id, display_name) VALUES ('owner-example', 'Owner')");
      await engine.executeRaw("INSERT INTO access_members (id, display_name, kind) VALUES ('group-one-example', 'Group One', 'audience'), ('group-two-example', 'Group Two', 'audience')");
      expect(await eligibility()).toMatchObject({ eligible: true, source: 'default', audience: 'personal' });
      expect((await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e1', kind: 'tool_result', status: 'failed', run_id: 'r1', tool: 'get_page' },
      ], { remote: false, config: null, brainId: 'host', sync: true })).recorded).toBe(1);
      const ownerRead = await queryPersonalEpisodes(engine, {}, { remote: false, config: null, brainId: 'host' });
      expect((ownerRead.items as Array<{ tool?: string }>).map(i => i.tool)).toEqual(['get_page']);

      await engine.setConfig('access.serves', 'several');
      expect(await eligibility()).toMatchObject({ eligible: false, source: 'shared' });
      await engine.setConfig('access.serves', 'one');
      expect(await eligibility()).toMatchObject({ eligible: true });

      const tokenId = (await engine.executeRaw<{ id: string }>("INSERT INTO access_tokens (name, token_hash, member_id) VALUES ('group-token-example', 'hash-example', 'group-one-example') RETURNING id::text AS id"))[0]!.id;
      expect(await eligibility()).toMatchObject({ eligible: false, source: 'shared' });
      // The group chat asks over a remote connection for what was recorded before it had a login: refused, with publication off and on.
      const groupAuth: AuthInfo = { ...makeRemoteReaderAuth(PERSONAL_EPISODES_DEFAULT_SOURCE), principal: { kind: 'legacy_token', id: tokenId }, member: { id: 'group-one-example', groups: [] } };
      const askAsGroup = async () => {
        const res = await dispatchToolCall(engine, 'episode_query', { source_id: PERSONAL_EPISODES_DEFAULT_SOURCE, project: PERSONAL_EPISODES_DEFAULT_PROJECT },
          { remote: true, transport: 'http', sourceId: PERSONAL_EPISODES_DEFAULT_SOURCE, auth: groupAuth });
        expect(res.content[0]!.text).not.toContain('get_page');
        return { isError: res.isError, code: JSON.parse(res.content[0]!.text).code };
      };
      expect(await askAsGroup()).toEqual({ isError: true, code: 'episodes_disabled' });
      await engine.setConfig('mcp.publish_episodes', 'true');
      expect(await askAsGroup()).toEqual({ isError: true, code: 'episodes_unavailable' });
      await engine.executeRaw("UPDATE access_tokens SET revoked_at = now() WHERE name = 'group-token-example'");
      expect(await eligibility()).toMatchObject({ eligible: true });

      await engine.executeRaw("INSERT INTO oauth_clients (client_id, client_name, redirect_uris, member_id) VALUES ('group-client-example', 'Group Client', '{}', 'group-two-example')");
      expect(await eligibility()).toMatchObject({ eligible: false, source: 'shared' });
      await engine.executeRaw("UPDATE oauth_clients SET deleted_at = now() WHERE client_id = 'group-client-example'");
      expect(await eligibility()).toMatchObject({ eligible: true });

      await engine.executeRaw("INSERT INTO access_members (id, display_name) VALUES ('alice-example', 'Alice')");
      expect(await eligibility()).toMatchObject({ eligible: false, source: 'shared' });
    });
  });

  test('negative controls: unknown audience brain (unset, invalid, unreadable) stays OFF with zero auto-capture', async () => {
    await withDisposableHome(async () => {
      // Case A: brain.audience unset
      expect(await resolvePersonalEpisodesEligibility(engine, { remote: false, config: null, brainId: 'host' })).toMatchObject({
        eligible: false,
        source: 'unknown',
        audience: 'unknown',
      });
      expect(await episodesDue(engine, new Date())).toBe(false);
      expect((await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: null, brainId: 'host' })).enrolled).toBe(false);
      expect(await engine.executeRaw('SELECT 1 FROM episode_enrollments')).toHaveLength(0);

      // Case B: invalid/unknown brain.audience
      await engine.setConfig('brain.audience', 'unknown');
      expect(await resolvePersonalEpisodesEligibility(engine, { remote: false, config: null, brainId: 'host' })).toMatchObject({
        eligible: false,
        source: 'unknown',
        audience: 'unknown',
      });
      expect(await engine.executeRaw('SELECT 1 FROM episode_enrollments')).toHaveLength(0);

      // Case C: config read throws (unreadable)
      const broken = {
        getConfig: async (key: string) => {
          if (key === 'brain.audience') throw new Error('config read failed');
          return null;
        },
      } as unknown as BrainEngine;
      expect(await resolvePersonalEpisodesEligibility(broken, { remote: false, config: null, brainId: 'host' })).toMatchObject({
        eligible: false,
        source: 'unknown',
        audience: 'unknown',
      });
    });
  });

  test('negative controls: mounted brain, unsafe mount boundary, thin client, and remote caller stay OFF', async () => {
    await withDisposableHome(async (homeDir) => {
      await engine.setConfig('brain.audience', 'personal');

      // Mounted brain (non-host)
      expect(await resolvePersonalEpisodesEligibility(engine, { remote: false, config: null, brainId: 'work-mount' })).toMatchObject({
        eligible: false,
        source: 'mount',
      });
      expect((await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: null, brainId: 'work-mount' })).enrolled).toBe(false);
      expect(await engine.executeRaw('SELECT 1 FROM episode_enrollments')).toHaveLength(0);

      // Thin client
      expect(await resolvePersonalEpisodesEligibility(engine, {
        remote: false,
        config: { remote_mcp: { issuer_url: 'https://brain.example.invalid' } } as never,
        brainId: 'host',
      })).toMatchObject({ eligible: false, source: 'thin_client' });

      // Remote caller
      expect(await resolvePersonalEpisodesEligibility(engine, { config: null, brainId: 'host', remote: true })).toMatchObject({
        eligible: false,
        source: 'remote',
      });

      // Unsafe home mount (#12818/#12870): mounts.json covering $HOME causes resolveBrainId to fail closed -> mount refusal.
      const gbrainDir = join(homeDir, '.gbrain');
      mkdirSync(gbrainDir, { recursive: true });
      writeFileSync(
        join(gbrainDir, 'mounts.json'),
        JSON.stringify({ version: 1, mounts: [{ brain_id: 'unsafe-home', path: homeDir }] }),
      );
      expect(await resolvePersonalEpisodesEligibility(engine, { remote: false, config: null })).toMatchObject({
        eligible: false,
        source: 'mount',
      });
      expect(await engine.executeRaw('SELECT 1 FROM episode_enrollments')).toHaveLength(0);
    });
  });

  test('negative control: explicit opt-out stays OFF and is never overridden', async () => {
    await withDisposableHome(async () => {
      await engine.setConfig('brain.audience', 'personal');
      await engine.setConfig(PERSONAL_EPISODES_ENABLED_KEY, 'false');

      expect(await resolvePersonalEpisodesEligibility(engine, { remote: false, config: null, brainId: 'host' })).toMatchObject({
        eligible: false,
        source: 'explicit_off',
      });
      expect(await episodesDue(engine, new Date())).toBe(false);
      expect((await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: null, brainId: 'host' })).enrolled).toBe(false);
      expect((await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e1', kind: 'tool_result', status: 'failed', run_id: 'r1', tool: 'bash' },
      ], { remote: false, config: null, brainId: 'host' })).recorded).toBe(0);
      expect(await engine.executeRaw('SELECT 1 FROM episode_enrollments')).toHaveLength(0);
    });
  });

  test('lifecycle control: ZERO retroactive capture — pre-existing historical events untouched on activation', async () => {
    await withDisposableHome(async () => {
      await engine.setConfig('brain.audience', 'personal');

      // Seed pre-existing historical lines in the stream BEFORE activation/enrollment.
      mkdirSync(localPolicyDir(), { recursive: true, mode: 0o700 });
      const streamPath = personalDefaultStreamPath();
      const historicalLine = JSON.stringify({
        schema_version: 'engineering-event/v1',
        source_id: PERSONAL_EPISODES_DEFAULT_SOURCE,
        tenant: 'personal',
        project: PERSONAL_EPISODES_DEFAULT_PROJECT,
        room: 'local',
        event_id: 'e1',
        producer_stream: 'personal-local',
        seq: 1,
        occurred_at: '2025-01-01T00:00:00Z',
        kind: 'tool_result',
        status: 'failed',
        provenance: 'observed',
        run_id: 'r1',
        tool: 'bash',
        tool_exit_ok: false,
        cited_event_ids: [],
        unknown_fields: [],
      }) + '\n';
      writeFileSync(streamPath, historicalLine);

      // Activate enrollment -> fences pre-existing bytes!
      const ensured = await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: null, brainId: 'host' });
      expect(ensured.enrolled).toBe(true);
      expect(ensured.created).toBe(true);

      // Sync right after activation captures 0 historical events.
      const firstSync = await syncEpisodes(engine, PERSONAL_EPISODES_DEFAULT_SOURCE, PERSONAL_EPISODES_DEFAULT_PROJECT);
      expect('inserted' in firstSync ? firstSync.inserted : -1).toBe(0);
      expect(((await queryPersonalEpisodes(engine, {}, { remote: false, config: null, brainId: 'host' })).items as unknown[]).length).toBe(0);

      // Post-activation forward event IS captured cleanly.
      const liveRec = await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e2', kind: 'tool_result', status: 'failed', run_id: 'r2', tool: 'bash', tool_exit_ok: false },
      ], { remote: false, config: null, brainId: 'host', sync: true });
      expect(liveRec.recorded).toBe(1);
      const after = await queryPersonalEpisodes(engine, {}, { remote: false, config: null, brainId: 'host' });
      expect((after.items as Array<{ event_id: string }>).map((i) => i.event_id)).toEqual(['e2']);
    });
  });

  test('lifecycle control: bounded retention window (expiry + prune) and retained_events limit enforced cleanly', async () => {
    await withDisposableHome(async () => {
      await engine.setConfig('brain.audience', 'personal');
      await engine.setConfig(PERSONAL_EPISODES_RETENTION_DAYS_KEY, '1');
      await engine.setConfig(PERSONAL_EPISODES_RETAINED_EVENTS_KEY, '2');

      // Record 2 events (within retained_events=2).
      const r1 = await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e1', kind: 'tool_result', status: 'failed', run_id: 'r1', tool: 'bash' },
        { event_id: 'e2', kind: 'correction', status: 'completed', run_id: 'r1', target_id: 'e1', cited_event_ids: ['e1'] },
      ], { remote: false, config: null, brainId: 'host', sync: true });
      expect((r1.synced as { inserted?: number })?.inserted).toBe(2);

      // 3rd event hits retained_events limit cleanly and surfaces coverage.retained_events_reached!
      const r2 = await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e3', kind: 'tool_result', status: 'ok', run_id: 'r2', tool: 'test' },
      ], { remote: false, config: null, brainId: 'host', sync: true });
      expect((r2.synced as { code?: string; limit_kind?: string })).toMatchObject({
        code: 'episodes_limit',
        limit_kind: 'retained_events',
      });
      const qLimited = await queryPersonalEpisodes(engine, {}, { remote: false, config: null, brainId: 'host' });
      expect((qLimited.coverage as { retained_events_reached?: boolean; retained_events_limit?: number })).toMatchObject({
        retained_events_limit: 2,
        retained_events_reached: true,
      });

      // Retention window expiry: expire e1 past clock -> excluded from queries and pruned + replay-sealed on next sync!
      await engine.executeRaw("UPDATE episode_evidence SET expires_at = clock_timestamp() - interval '1 hour' WHERE event_id = 'e1'");
      const afterExpire = await queryPersonalEpisodes(engine, {}, { remote: false, config: null, brainId: 'host' });
      expect((afterExpire.items as Array<{ event_id: string }>).map((i) => i.event_id)).toEqual(['e2']);

      // Sync prunes expired e1 and creates its replay seal.
      const pruneSync = await syncEpisodes(engine, PERSONAL_EPISODES_DEFAULT_SOURCE, PERSONAL_EPISODES_DEFAULT_PROJECT);
      expect(pruneSync.code).toBe('ok');
      const seals = await engine.executeRaw<{ c: number }>('SELECT count(*)::int AS c FROM episode_replay_seals');
      expect(Number(seals[0]!.c)).toBeGreaterThanOrEqual(1);
    });
  });

  test('lifecycle control: explicit stop halts further capture cleanly and never auto-re-enrolls', async () => {
    await withDisposableHome(async () => {
      await engine.setConfig('brain.audience', 'personal');
      const r1 = await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e1', kind: 'tool_result', status: 'failed', run_id: 'r1', tool: 'bash' },
      ], { remote: false, config: null, brainId: 'host', sync: true });
      expect(r1.recorded).toBe(1);

      // Explicit stop disables enrollment + persists opt-out.
      const stopped = await stopPersonalDefaultEpisodes(engine, 'disabled', { remote: false });
      expect(stopped.stopped).toBe(true);
      expect(stopped.mode).toBe('disabled');

      // Further capture, due checks, sync, and re-ensure all halt cleanly.
      expect(await episodesDue(engine, new Date())).toBe(false);
      expect((await syncDueEpisodes(engine, new Date(), Date.now() + 5000)).code).toBe('not_due');
      expect((await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: null, brainId: 'host' })).enrolled).toBe(false);
      const r2 = await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e2', kind: 'correction', status: 'completed', run_id: 'r1', target_id: 'e1', cited_event_ids: ['e1'] },
      ], { remote: false, config: null, brainId: 'host', sync: true });
      expect(r2.recorded).toBe(0);
      expect(r2.enrolled).toBe(false);

      // Existing owner-local history remains readable when disabled (vs revoked), with only e1 present.
      const q = await queryEpisodes(engine, {
        view: 'timeline',
        source_id: PERSONAL_EPISODES_DEFAULT_SOURCE,
        project: PERSONAL_EPISODES_DEFAULT_PROJECT,
      });
      expect((q.items as Array<{ event_id: string }>).map((i) => i.event_id)).toEqual(['e1']);

      // Wrong project scope still fails closed.
      await expect(queryEpisodes(engine, {
        view: 'timeline',
        source_id: PERSONAL_EPISODES_DEFAULT_SOURCE,
        project: 'other-project',
      })).rejects.toMatchObject({ code: 'episodes_unavailable' });
    });
  });

  test('upgraded existing personal brain (.868 -> PR): activates forward-only on upgrade with 0 retroactive capture, links pre-existing authorized conversation + voice_ref, keeps remote OFF, and honors prior opt-out', async () => {
    await withDisposableHome(async () => {
      // Simulate an existing v0.60.868.0 personal brain: declared personal audience,
      // existing content page, existing archived conversation with voice-ref:v1,
      // pre-existing historical stream bytes, ZERO episode_enrollments, mcp.publish_episodes unset.
      await engine.setConfig('brain.audience', 'personal');
      await engine.setConfig('_internal.brain.audience_origin', 'auto');
      await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
      await engine.putPage('notes/pre-upgrade-note', {
        type: 'note',
        title: 'Pre-Upgrade Note',
        compiled_truth: 'Existing personal brain note from prior version.',
        timeline: '',
      });

      const voiceOrigin = {
        channel: 'telegram',
        chat_id: 'upgrade-chat-22',
        topic_id: 'upgrade-topic-3',
        message_id: 'upgrade-msg-501',
      };
      const voiceRef = makeVoiceRef(voiceOrigin);
      const turnTs = '2026-06-14T18:00:00Z';
      const turnText = 'Check the upgrade path and keep voice reference linked.';
      const turnId = archiveMessageId({ role: 'user', timestamp: turnTs, text: turnText });
      const conv = {
        harness: 'openclaw' as const,
        conversationKey: 'sess-upgrade-01',
        channel: { chatType: 'direct' as const, verified: true },
        session: {
          meta: { harness: 'openclaw' as const, sessionId: 'sess-upgrade-01', startedAt: turnTs },
          messages: [
            { role: 'user' as const, timestamp: turnTs, text: turnText, voiceRef, originatingEvent: voiceOrigin },
            { role: 'assistant' as const, timestamp: '2026-06-14T18:00:10Z', text: 'Verified.' },
          ],
        },
      };
      const preArch = await runTranscriptArchive(engine, {
        mode: 'run',
        now: new Date('2026-06-14T19:00:00Z'),
        readers: [staticReader('openclaw', [conv])],
      });
      expect(preArch.written).toBe(1);
      const preSlug = preArch.days[0]!.slug!;

      // Pre-existing historical stream lines from before upgrade must NOT be backfilled.
      mkdirSync(localPolicyDir(), { recursive: true, mode: 0o700 });
      writeFileSync(
        personalDefaultStreamPath(),
        JSON.stringify({
          schema_version: 'engineering-event/v1',
          source_id: PERSONAL_EPISODES_DEFAULT_SOURCE,
          tenant: 'personal',
          project: PERSONAL_EPISODES_DEFAULT_PROJECT,
          room: 'local',
          event_id: 'e868',
          producer_stream: 'personal-local',
          seq: 1,
          occurred_at: '2026-06-01T00:00:00Z',
          kind: 'tool_result',
          status: 'failed',
          provenance: 'observed',
          run_id: 'r868',
          tool: 'bash',
          cited_event_ids: [],
          unknown_fields: [],
        }) + '\n',
      );
      expect(await engine.executeRaw('SELECT 1 FROM episode_enrollments')).toHaveLength(0);

      // Post-upgrade maintenance tick auto-enrolls forward-only with 0 retroactive capture.
      expect(await episodesDue(engine, new Date())).toBe(true);
      const upgradeTick = await syncDueEpisodes(engine, new Date(), Date.now() + 5000);
      expect(upgradeTick.code).toBe('ok');
      expect(await engine.getConfig('mcp.publish_episodes')).toBeNull();
      expect(((await queryPersonalEpisodes(engine, {}, { remote: false, config: null, brainId: 'host' })).items as unknown[]).length).toBe(0);

      // New post-upgrade failed attempt + correction capture cleanly and auto-link to the pre-existing archived conversation.
      const rec = await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e1', kind: 'tool_result', status: 'failed', run_id: 'r1', seq: 1, occurred_at: '2026-06-15T11:00:00Z', tool: 'test', error_code: 'test_failed', originating_event: voiceOrigin },
        { event_id: 'e2', kind: 'correction', status: 'completed', run_id: 'r1', seq: 2, occurred_at: '2026-06-15T11:01:00Z', tool: 'edit', reason: 'fixed', target_id: 'e1', cited_event_ids: ['e1'], originating_event: voiceOrigin },
      ], { remote: false, config: null, brainId: 'host', sync: true });
      expect(rec.recorded).toBe(2);

      const postUpgrade = await queryPersonalEpisodes(engine, { format: 'full' }, { remote: false, config: null, brainId: 'host' });
      expect((postUpgrade.items as Array<{ event_id: string }>).map((i) => i.event_id)).toEqual(['e1', 'e2']);
      const vLinks = postUpgrade.voice_links as Record<string, { status: string; transcripts: Array<{ slug: string; turn_id: string }> }>;
      expect(vLinks[voiceRef]).toMatchObject({ status: 'unique', transcripts: [{ slug: preSlug, turn_id: turnId }] });

      // Remote MCP remains strictly OFF after upgrade.
      const remoteBlocked = await dispatchToolCall(
        engine,
        'episode_query',
        { source_id: PERSONAL_EPISODES_DEFAULT_SOURCE, project: PERSONAL_EPISODES_DEFAULT_PROJECT },
        { remote: true, transport: 'http', sourceId: PERSONAL_EPISODES_DEFAULT_SOURCE, auth: makeRemoteReaderAuth(PERSONAL_EPISODES_DEFAULT_SOURCE) },
      );
      expect(remoteBlocked.isError).toBe(true);
      expect(JSON.parse(remoteBlocked.content[0]!.text).code).toBe('episodes_disabled');
    });
  });

  test('mid-lifecycle transition to shared halts personal-default capture immediately and rejects secrets/raw payloads', async () => {
    await withDisposableHome(async () => {
      await engine.setConfig('brain.audience', 'personal');
      const r1 = await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e1', kind: 'tool_result', status: 'failed', run_id: 'r1', tool: 'bash' },
      ], { remote: false, config: null, brainId: 'host', sync: true });
      expect(r1.recorded).toBe(1);

      // Brain transitions to shared (second enabled member added).
      await engine.executeRaw("INSERT INTO access_members (id, display_name) VALUES ('alice-example', 'Alice'), ('bob-example', 'Bob')");
      expect(await resolvePersonalEpisodesEligibility(engine, { remote: false, config: null, brainId: 'host' })).toMatchObject({
        eligible: false,
        source: 'shared',
      });
      expect(await episodesDue(engine, new Date())).toBe(false);
      await expect(syncEpisodes(engine, PERSONAL_EPISODES_DEFAULT_SOURCE, PERSONAL_EPISODES_DEFAULT_PROJECT)).rejects.toMatchObject({
        code: 'episodes_disabled',
      });
      const r2 = await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e2', kind: 'tool_result', status: 'ok', run_id: 'r2', tool: 'bash' },
      ], { remote: false, config: null, brainId: 'host', sync: true });
      expect(r2.recorded).toBe(0);
    });
  });

  test('upgraded personal brain with prior explicit opt-out stays OFF, and secrets/raw-audio/hidden-reasoning fields never enter episode_evidence', async () => {
    await withDisposableHome(async () => {
      // Upgraded personal brain that already opted out stays OFF on upgrade.
      await engine.setConfig('brain.audience', 'personal');
      await engine.setConfig(PERSONAL_EPISODES_ENABLED_KEY, 'off');
      expect(await episodesDue(engine, new Date())).toBe(false);
      expect((await syncDueEpisodes(engine, new Date(), Date.now() + 5000)).code).toBe('not_due');
      expect(await engine.executeRaw('SELECT 1 FROM episode_enrollments')).toHaveLength(0);

      // Re-enable on eligible personal brain and prove raw secrets / audio / hidden reasoning are rejected or stripped.
      await engine.setConfig(PERSONAL_EPISODES_ENABLED_KEY, 'on');
      const secretCanary = 'sk-synth-secret-canary-99999';
      const audioCanary = 'data:audio/ogg;base64,T2dnUwACAAAAAAAAAA==';
      const reasoningCanary = 'hidden-chain-of-thought-canary';
      const rec = await recordPersonalEpisodeEvents(engine, [
        {
          event_id: 'e1',
          kind: 'tool_result',
          status: 'failed',
          run_id: 'r1',
          tool: 'bash',
          error_code: secretCanary,
          reason: reasoningCanary,
          // Extra unapproved raw_audio field must never survive sanitizeEvent.
          ...({ raw_audio: audioCanary, secret_token: secretCanary } as Record<string, unknown>),
        },
      ], { remote: false, config: null, brainId: 'host', sync: true });
      expect(rec.recorded).toBe(1);
      const rows = await engine.executeRaw<{ data: unknown }>('SELECT data FROM episode_evidence');
      const serialized = JSON.stringify(rows);
      expect(serialized).not.toContain(secretCanary);
      expect(serialized).not.toContain(audioCanary);
      expect(serialized).not.toContain(reasoningCanary);
      expect(serialized).toContain('"unknown_fields":["error_code","reason"]');
    });
  });

  test('review hardening: corrupt config.json fails closed, occupied/soft-deleted/git source refused, manual remote-reader enrollment refused, disable+purge stays off, and voice_links honors mount/opt-out/archive-off/ambiguity', async () => {
    await withDisposableHome(async (homeDir) => {
      await engine.setConfig('brain.audience', 'personal');

      // 1. Corrupt config.json fails closed as config_unreadable even when DB brain.audience=personal.
      const gbrainDir = join(homeDir, '.gbrain');
      mkdirSync(gbrainDir, { recursive: true });
      writeFileSync(join(gbrainDir, 'config.json'), '{not-valid-json');
      expect(await resolvePersonalEpisodesEligibility(engine, { remote: false, brainId: 'host' })).toMatchObject({
        eligible: false,
        source: 'config_unreadable',
      });
      rmSync(join(gbrainDir, 'config.json'));

      // 2. Custom configured source that is missing, occupied (including soft-deleted page), git-backed, or special-role is refused.
      await engine.setConfig(PERSONAL_EPISODES_SOURCE_KEY, 'custom-ep');
      expect(await episodesDue(engine, new Date())).toBe(false);
      expect((await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: null, brainId: 'host' })).enrolled).toBe(false);
      await engine.executeRaw("INSERT INTO sources (id, name, local_path) VALUES ('custom-ep', 'User Repo', '/tmp/user-repo')");
      expect(await episodesDue(engine, new Date())).toBe(false);
      expect((await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: null, brainId: 'host' })).enrolled).toBe(false);
      await engine.executeRaw("UPDATE sources SET local_path = NULL, config = '{\"role\":\"storage_manifest\"}'::jsonb WHERE id = 'custom-ep'");
      expect(await episodesDue(engine, new Date())).toBe(false);
      expect((await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: null, brainId: 'host' })).enrolled).toBe(false);
      await engine.executeRaw("UPDATE sources SET config = '{}'::jsonb WHERE id = 'custom-ep'");
      await engine.putPage('notes/soft-del', { type: 'note', title: 'Soft Del', compiled_truth: 'x', timeline: '' }, { sourceId: 'custom-ep' });
      await engine.executeRaw("UPDATE pages SET deleted_at = now() WHERE source_id = 'custom-ep' AND slug = 'notes/soft-del'");
      expect(await episodesDue(engine, new Date())).toBe(false);
      expect((await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: null, brainId: 'host' })).enrolled).toBe(false);
      await engine.executeRaw("DELETE FROM pages WHERE source_id = 'custom-ep'");
      await engine.executeRaw("DELETE FROM sources WHERE id = 'custom-ep'");
      await engine.setConfig(PERSONAL_EPISODES_SOURCE_KEY, '');

      // 3. Manual enrollment with remote readers on episodes/personal is never treated as personal-default.
      const manualJsonl = join(homeDir, 'manual.jsonl');
      writeFileSync(manualJsonl, '');
      await enableEpisodes(engine, {
        source_id: PERSONAL_EPISODES_DEFAULT_SOURCE,
        tenant: 'personal',
        project: PERSONAL_EPISODES_DEFAULT_PROJECT,
        room: 'local',
        dictionary: ['bash'],
        readers: ['oauth_client:manual-reader'],
        inputs: [{ id: 'm1', origin: 'portable', producer: 'p1', principal: 'pr1', path: manualJsonl }],
      });
      expect((await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: null, brainId: 'host' })).enrolled).toBe(false);
      expect((await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e1', kind: 'tool_result', status: 'ok', run_id: 'r1', tool: 'bash' },
      ], { remote: false, config: null, brainId: 'host' })).recorded).toBe(0);
      const prevManual = await purgeEpisodes(engine, { source_id: PERSONAL_EPISODES_DEFAULT_SOURCE, project: PERSONAL_EPISODES_DEFAULT_PROJECT }, 'preview');
      await purgeEpisodes(engine, { source_id: PERSONAL_EPISODES_DEFAULT_SOURCE, project: PERSONAL_EPISODES_DEFAULT_PROJECT }, prevManual.token as string);

      // 4. Personal-default enrollment disabled via standard stopEpisodes + purged stays OFF (never auto-re-enrolls!).
      const enr = await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: null, brainId: 'host' });
      expect(enr.enrolled).toBe(true);
      await stopEpisodes(engine, { source_id: PERSONAL_EPISODES_DEFAULT_SOURCE, project: PERSONAL_EPISODES_DEFAULT_PROJECT }, 'disabled');
      expect(await engine.getConfig(PERSONAL_EPISODES_ENABLED_KEY)).toBe('false');
      const prevPd = await purgeEpisodes(engine, { source_id: PERSONAL_EPISODES_DEFAULT_SOURCE, project: PERSONAL_EPISODES_DEFAULT_PROJECT }, 'preview');
      await purgeEpisodes(engine, { source_id: PERSONAL_EPISODES_DEFAULT_SOURCE, project: PERSONAL_EPISODES_DEFAULT_PROJECT }, prevPd.token as string);
      expect(await episodesDue(engine, new Date())).toBe(false);

      // 5. voice_links isolation: mounted brain (even with transcripts.archive.enabled=on), opted-out brain, archive-disabled brain all return {}; ambiguous 2-turn match returns status='ambiguous'.
      await engine.setConfig(PERSONAL_EPISODES_ENABLED_KEY, 'on');
      await engine.setConfig('transcripts.archive.enabled', 'on');
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('conversations', 'Conversations') ON CONFLICT DO NOTHING");
      await engine.putPage('conversations/day-1', { type: 'note', title: 'Day 1', compiled_truth: 't1', timeline: '' }, { sourceId: 'conversations' });
      await engine.putPage('conversations/day-2', { type: 'note', title: 'Day 2', compiled_truth: 't2', timeline: '' }, { sourceId: 'conversations' });
      const ambigRef = makeVoiceRef({ channel: 'telegram', chat_id: 'ambig-c', message_id: 'ambig-m' });
      await upsertPageVoiceRefLinks(engine, { sourceId: 'conversations', slug: 'conversations/day-1', links: [{ voice_ref: ambigRef, turn_id: 'turn-a', channel: 'telegram' }] });
      await upsertPageVoiceRefLinks(engine, { sourceId: 'conversations', slug: 'conversations/day-2', links: [{ voice_ref: ambigRef, turn_id: 'turn-b', channel: 'telegram' }] });

      // Mounted brain gets {} even when transcripts.archive.enabled=on!
      expect(await resolvePersonalArchiveVoiceLinks(engine, [ambigRef], { remote: false, config: null, brainId: 'work-mount' })).toEqual({});
      // Host personal brain sees sorted ambiguous match!
      const ambigRes = await resolvePersonalArchiveVoiceLinks(engine, [ambigRef], { remote: false, config: null, brainId: 'host' });
      expect(ambigRes[ambigRef]).toMatchObject({
        status: 'ambiguous',
        transcripts: [
          { slug: 'conversations/day-1', turn_id: 'turn-a' },
          { slug: 'conversations/day-2', turn_id: 'turn-b' },
        ],
      });
      // Opted-out personal episodes returns {}!
      await engine.setConfig(PERSONAL_EPISODES_ENABLED_KEY, 'false');
      expect(await resolvePersonalArchiveVoiceLinks(engine, [ambigRef], { remote: false, config: null, brainId: 'host' })).toEqual({});
      // Archive disabled returns {}!
      await engine.setConfig(PERSONAL_EPISODES_ENABLED_KEY, 'on');
      await engine.setConfig('transcripts.archive.enabled', 'false');
      expect(await resolvePersonalArchiveVoiceLinks(engine, [ambigRef], { remote: false, config: null, brainId: 'host' })).toEqual({});
    });
  });

  test('p2 hardening: preserves one-source brain (--source-guard & readSoleSourceId), concurrent enrollment race, non-starvation of other partitions, direct purge stream cleanup, expired-row pruning after opt-out, manual re-enable, brainShared single non-owner member, and episode_query mounted brainId', async () => {
    await withDisposableHome(async (homeDir) => {
      await engine.setConfig('brain.audience', 'personal');

      // 1. Auto-enrollment on default source keeps a one-source brain as a one-source brain!
      expect(await engine.readSoleSourceId()).toBe('default');
      expect(await sourceGuardBlocksWrite(engine, 'seed_default')).toBe(false);
      const [rA, rB] = await Promise.all([
        ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: null, brainId: 'host' }),
        ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: null, brainId: 'host' }),
      ]);
      expect(rA.enrolled).toBe(true);
      expect(rB.enrolled).toBe(true);
      expect(await engine.readSoleSourceId()).toBe('default');
      expect(await sourceGuardBlocksWrite(engine, 'seed_default')).toBe(false);

      // 2. Direct purgeEpisodes on an ACTIVE personal-default enrollment (without calling stopEpisodes first)
      // persists opt-out AND unlinks the GBrain-owned JSONL stream file from disk.
      const streamFile = personalDefaultStreamPath();
      expect(existsSync(streamFile)).toBe(true);
      const activePrev = await purgeEpisodes(engine, {
        source_id: PERSONAL_EPISODES_DEFAULT_SOURCE,
        project: PERSONAL_EPISODES_DEFAULT_PROJECT,
      }, 'preview');
      await purgeEpisodes(engine, {
        source_id: PERSONAL_EPISODES_DEFAULT_SOURCE,
        project: PERSONAL_EPISODES_DEFAULT_PROJECT,
      }, activePrev.token as string);
      expect(await engine.getConfig(PERSONAL_EPISODES_ENABLED_KEY)).toBe('false');
      expect(await episodesDue(engine, new Date())).toBe(false);
      expect(existsSync(streamFile)).toBe(false);

      // 3. Expired rows are STILL pruned even after opt-out (bounded retention enforced).
      await engine.setConfig(PERSONAL_EPISODES_ENABLED_KEY, 'on');
      const rec = await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e10', kind: 'tool_result', status: 'ok', run_id: 'r10', tool: 'bash' },
      ], { remote: false, config: null, brainId: 'host', sync: true });
      expect(rec.recorded).toBe(1);
      await engine.executeRaw("UPDATE episode_evidence SET expires_at = clock_timestamp() - interval '1 hour' WHERE event_id = 'e10'");
      await engine.setConfig(PERSONAL_EPISODES_ENABLED_KEY, 'false');
      expect(await syncDueEpisodes(engine, new Date(), Date.now() + 5000)).toMatchObject({ code: 'ok', more: false });
      expect(await engine.executeRaw("SELECT 1 FROM episode_evidence WHERE event_id = 'e10'")).toHaveLength(0);

      // 4. Manual re-enable after stopEpisodes clears state.personal_default so explicit operator re-enable syncs cleanly.
      await stopPersonalDefaultEpisodes(engine, 'disabled', { remote: false });
      const manualReenablePolicy = {
        source_id: PERSONAL_EPISODES_DEFAULT_SOURCE,
        tenant: 'personal',
        project: PERSONAL_EPISODES_DEFAULT_PROJECT,
        room: 'local',
        readers: [] as string[],
        dictionary: [...PERSONAL_EPISODES_DICTIONARY],
        inputs: [{ id: 'personal-local', origin: 'portable' as const, producer: 'gbrain-local', principal: 'owner-local', path: streamFile }],
        retention_days: 30,
        retained_events: 50000,
      };
      await enableEpisodes(engine, manualReenablePolicy);
      const syncManual = await syncEpisodes(engine, PERSONAL_EPISODES_DEFAULT_SOURCE, PERSONAL_EPISODES_DEFAULT_PROJECT);
      expect(syncManual.code).toBe('ok');

      // 5. stopPersonalDefaultEpisodes does NOT touch an explicit operator enrollment (state.personal_default !== true).
      const stopRes = await stopPersonalDefaultEpisodes(engine, 'revoked', { remote: false });
      expect(stopRes.epoch).toBeUndefined();
      expect((await episodeStatus(engine, {
        source_id: PERSONAL_EPISODES_DEFAULT_SOURCE,
        project: PERSONAL_EPISODES_DEFAULT_PROJECT,
      })).mode).toBe('enabled');

      // Clean up manual enrollment on default.
      const prevClean = await purgeEpisodes(engine, {
        source_id: PERSONAL_EPISODES_DEFAULT_SOURCE,
        project: PERSONAL_EPISODES_DEFAULT_PROJECT,
      }, 'preview');
      await purgeEpisodes(engine, {
        source_id: PERSONAL_EPISODES_DEFAULT_SOURCE,
        project: PERSONAL_EPISODES_DEFAULT_PROJECT,
      }, prevClean.token as string);

      // 6. syncDueEpisodes does NOT starve an explicitly enrolled partition even when personal-default enrollment errors.
      await engine.setConfig(PERSONAL_EPISODES_ENABLED_KEY, 'on');
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('other-ep', 'Other Episodes') ON CONFLICT DO NOTHING");
      const otherStream = join(homeDir, 'other.jsonl');
      writeFileSync(otherStream, '');
      await enableEpisodes(engine, {
        source_id: 'other-ep',
        tenant: 'lab',
        project: 'other',
        room: 'dev',
        readers: [],
        dictionary: ['bash'],
        inputs: [{ id: 'o1', origin: 'portable', producer: 'p1', principal: 'pr1', path: otherStream }],
      });
      // Point personal-default stream path to a directory so ensureLocalEpisodeStreamFile throws EISDIR/episodes_invalid.
      rmSync(streamFile, { recursive: true, force: true });
      mkdirSync(streamFile, { recursive: true });
      const dueRes = await syncDueEpisodes(engine, new Date(), Date.now() + 5000);
      expect(dueRes.code).toBe('ok');
      rmSync(streamFile, { recursive: true, force: true });

      // 7. episode_query handler forwards ctx.brainId and omits voice_links on mounted brains.
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('conversations', 'Conversations') ON CONFLICT DO NOTHING");
      await engine.putPage('conversations/day-m', { type: 'note', title: 'Day M', compiled_truth: 'tm', timeline: '' }, { sourceId: 'conversations' });
      const mOrigin = { channel: 'telegram', chat_id: 'm-chat', message_id: 'm-msg' };
      const mRef = makeVoiceRef(mOrigin);
      await upsertPageVoiceRefLinks(engine, { sourceId: 'conversations', slug: 'conversations/day-m', links: [{ voice_ref: mRef, turn_id: 'turn-m', channel: 'telegram' }] });
      await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e20', kind: 'tool_result', status: 'ok', run_id: 'r20', tool: 'bash', originating_event: mOrigin },
      ], { remote: false, config: null, brainId: 'host', sync: true });
      const mountedRes = await operationsByName.episode_query!.handler(
        { engine, config: null, remote: false, transport: 'cli', brainId: 'work-mount' } as never,
        { source_id: PERSONAL_EPISODES_DEFAULT_SOURCE, project: PERSONAL_EPISODES_DEFAULT_PROJECT, voice_ref: mRef },
      ) as Record<string, unknown>;
      expect(mountedRes.voice_links).toBeUndefined();
      const hostRes = await operationsByName.episode_query!.handler(
        { engine, config: null, remote: false, transport: 'cli', brainId: 'host' } as never,
        { source_id: PERSONAL_EPISODES_DEFAULT_SOURCE, project: PERSONAL_EPISODES_DEFAULT_PROJECT, voice_ref: mRef },
      ) as Record<string, unknown>;
      expect((hostRes.voice_links as Record<string, { status: string }>)[mRef]?.status).toBe('unique');

      // 8. Bounded voice-ref scan truncation & invalid voice_ref negative path + explicit undefined query defaults.
      await engine.putPage('conversations/day-m2', { type: 'note', title: 'Day M2', compiled_truth: 'tm2', timeline: '' }, { sourceId: 'conversations' });
      await upsertPageVoiceRefLinks(engine, { sourceId: 'conversations', slug: 'conversations/day-m2', links: [{ voice_ref: mRef, turn_id: 'turn-m2', channel: 'telegram' }] });
      const truncScan = await collectStoredVoiceRefLinksBounded(engine, 'conversations', [mRef], 1);
      expect(truncScan.truncated).toBe(true);
      expect(truncScan.links).toHaveLength(1);
      const nanScan = await collectStoredVoiceRefLinksBounded(engine, 'conversations', [mRef], Number.NaN);
      expect(nanScan.truncated).toBe(false);
      expect(nanScan.links).toHaveLength(2);
      await expect(recordPersonalEpisodeEvents(engine, [
        { event_id: 'e21', kind: 'tool_result', status: 'ok', run_id: 'r21', tool: 'bash', voice_ref: 'not-a-valid-voice-ref' },
      ], { remote: false, config: null, brainId: 'host' })).rejects.toMatchObject({ code: 'episodes_invalid' });
      const qUndef = await queryPersonalEpisodes(engine, { source_id: undefined, project: undefined }, { remote: false, config: null, brainId: 'host' });
      expect(Array.isArray(qUndef.items)).toBe(true);

      // 9. Concurrent enableEpisodes(..., { personalDefault: true }) never re-enables a disabled partition.
      await stopPersonalDefaultEpisodes(engine, 'disabled', { remote: false });
      await expect(enableEpisodes(engine, manualReenablePolicy, { personalDefault: true })).rejects.toMatchObject({ code: 'episodes_generation_changed' });
      expect((await episodeStatus(engine, { source_id: PERSONAL_EPISODES_DEFAULT_SOURCE, project: PERSONAL_EPISODES_DEFAULT_PROJECT })).mode).toBe('disabled');

      // 10. Single non-owner access member makes brainShared === true -> personal episodes ineligible (shared)!
      await engine.setConfig(PERSONAL_EPISODES_ENABLED_KEY, 'on');
      await engine.executeRaw("INSERT INTO access_members (id, display_name) VALUES ('teammate-a', 'Teammate A')");
      expect(await resolvePersonalEpisodesEligibility(engine, { remote: false, config: null, brainId: 'host' })).toMatchObject({
        eligible: false,
        source: 'shared',
      });
    });
  });

  test('Capy R1 hardening: fail-closed omitted remote, retention config reconciliation after enrollment, and bounded stream compaction', async () => {
    await withDisposableHome(async () => {
      await engine.setConfig('brain.audience', 'personal');
      const cfg = { url: 'pglite://local', apiKey: '', brain: 'host' } as never;

      // 1. Fail-closed when `remote` is omitted (undefined !== false) on every personal-episode boundary.
      expect(await resolvePersonalEpisodesEligibility(engine)).toMatchObject({ eligible: false, source: 'remote' });
      expect(await resolvePersonalEpisodesEligibility(engine, { config: cfg, brainId: 'host' })).toMatchObject({
        eligible: false,
        source: 'remote',
      });
      expect(await ensurePersonalDefaultEpisodesEnrollment(engine, { config: cfg, brainId: 'host' })).toMatchObject({
        enrolled: false,
        eligibility: { source: 'remote' },
      });
      expect(await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e-omitted', kind: 'tool_result', status: 'ok', run_id: 'r-omitted', tool: 'bash' },
      ], { config: cfg, brainId: 'host', sync: true })).toMatchObject({ recorded: 0, enrolled: false });
      await expect(queryPersonalEpisodes(engine, {}, { config: cfg, brainId: 'host' })).rejects.toMatchObject({
        code: 'episodes_unavailable',
      });
      await expect(stopPersonalDefaultEpisodes(engine, 'disabled')).rejects.toMatchObject({
        code: 'episodes_unavailable',
      });

      const voiceRef = makeVoiceRef({ channel: 'telegram', chat_id: 'r1-chat', message_id: 'r1-msg' });
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('conversations', 'Conversations') ON CONFLICT DO NOTHING`);
      await engine.putPage(
        'conversations/r1-voice',
        { type: 'note', title: 'R1 voice transcript', compiled_truth: 'r1', timeline: '' },
        { sourceId: 'conversations' },
      );
      await upsertPageVoiceRefLinks(engine, {
        sourceId: 'conversations',
        slug: 'conversations/r1-voice',
        links: [{ voice_ref: voiceRef, turn_id: 't-r1', channel: 'telegram' }],
      });
      expect(await resolvePersonalArchiveVoiceLinks(engine, [voiceRef], { config: cfg, brainId: 'host' })).toEqual({});
      expect(await resolvePersonalArchiveVoiceLinks(engine, [voiceRef], { remote: false, config: cfg, brainId: 'host' })).toHaveProperty(voiceRef);

      // 2. Auto-enroll with default retention (30d / 50000), record 2 events, and verify stream compaction to 0 bytes.
      const r1 = await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e1', kind: 'tool_result', status: 'failed', run_id: 'r1', tool: 'bash' },
        { event_id: 'e2', kind: 'correction', status: 'completed', run_id: 'r1', target_id: 'e1', cited_event_ids: ['e1'] },
      ], { remote: false, config: cfg, brainId: 'host', sync: true });
      expect(r1.recorded).toBe(2);
      expect((r1.synced as { inserted?: number })?.inserted).toBe(2);

      const streamFile = personalDefaultStreamPath();
      expect(existsSync(streamFile)).toBe(true);
      expect(statSync(streamFile).size).toBe(0);

      // Backdate e1's first_available_at to 3 days ago so reducing retention_days to 1 expires it immediately.
      await engine.executeRaw(
        `UPDATE episode_evidence
         SET data = jsonb_set(data, '{first_available_at}', to_jsonb((clock_timestamp() - interval '3 days')::text))
         WHERE event_id = 'e1'`,
      );

      // 3. Lower retention_days (30 -> 1) and retained_events (50000 -> 2) AFTER auto-enrollment.
      await engine.setConfig(PERSONAL_EPISODES_RETENTION_DAYS_KEY, '1');
      await engine.setConfig(PERSONAL_EPISODES_RETAINED_EVENTS_KEY, '2');

      // episodesDue sees retention drift and syncDueEpisodes reconciles policy + state + clamps/prunes existing rows.
      expect(await episodesDue(engine, new Date())).toBe(true);
      await syncDueEpisodes(engine, new Date(), Date.now() + 5000);

      const [enrRow] = await engine.executeRaw<{ epoch: string; state: { retention: number; retained_events: number } }>(
        `SELECT epoch, state FROM episode_enrollments WHERE project = 'personal'`,
      );
      expect(enrRow!.state.retention).toBe(1);
      expect(enrRow!.state.retained_events).toBe(2);
      const savedPolicy = await localPolicy(enrRow!.epoch);
      expect(savedPolicy.retention_days).toBe(1);
      expect(savedPolicy.retained_events).toBe(2);

      // e1 was clamped & pruned past the 1-day window; e2 remains with expiry <= ~1 day (not 30 days).
      const afterClamp = await queryPersonalEpisodes(engine, {}, { remote: false, config: cfg, brainId: 'host' });
      expect((afterClamp.items as Array<{ event_id: string }>).map((i) => i.event_id)).toEqual(['e2']);
      const [midRow] = await engine.executeRaw<{ days_left: number }>(
        `SELECT EXTRACT(EPOCH FROM (expires_at - clock_timestamp())) / 86400.0 AS days_left FROM episode_evidence WHERE event_id = 'e2'`,
      );
      expect(Number(midRow!.days_left)).toBeLessThanOrEqual(1.1);

      // Newly captured row gets the reconciled 1-day expiry (not 30 days) and compacts stream back to 0 bytes.
      const r2 = await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e3', kind: 'tool_result', status: 'ok', run_id: 'r2', tool: 'test' },
      ], { remote: false, config: cfg, brainId: 'host', sync: true });
      expect((r2.synced as { inserted?: number })?.inserted).toBe(1);
      expect(statSync(streamFile).size).toBe(0);
      const [newRow] = await engine.executeRaw<{ days_left: number }>(
        `SELECT EXTRACT(EPOCH FROM (expires_at - clock_timestamp())) / 86400.0 AS days_left FROM episode_evidence WHERE event_id = 'e3'`,
      );
      expect(Number(newRow!.days_left)).toBeLessThanOrEqual(1.1);

      // 4. Hitting episodes_limit compacts rejected events out of the owned stream too (zero unbounded file growth).
      const rLimit = await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e4', kind: 'tool_result', status: 'ok', run_id: 'r3', tool: 'test' },
      ], { remote: false, config: cfg, brainId: 'host', sync: true });
      expect((rLimit.synced as { code?: string; limit_kind?: string })).toMatchObject({
        code: 'episodes_limit',
        limit_kind: 'retained_events',
      });
      expect(statSync(streamFile).size).toBe(0);

      // Lowering retained_events below active count trims excess oldest rows so reads keep working without episodes_limit.
      await engine.setConfig(PERSONAL_EPISODES_RETAINED_EVENTS_KEY, '1');
      await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: cfg, brainId: 'host' });
      const afterTrim = await queryPersonalEpisodes(engine, {}, { remote: false, config: cfg, brainId: 'host' });
      expect((afterTrim.items as Array<{ event_id: string }>).length).toBe(1);

      // Syncing after compaction + trim succeeds cleanly with zero generation_changed errors.
      const nextSync = await syncEpisodes(engine, PERSONAL_EPISODES_DEFAULT_SOURCE, PERSONAL_EPISODES_DEFAULT_PROJECT);
      expect(nextSync.code).toBe('ok');

      // 5. Re-enabling after temporary opt-out + ineligible prune/truncate resumes cleanly (no generation_changed stall).
      await engine.setConfig(PERSONAL_EPISODES_RETAINED_EVENTS_KEY, '10');
      await engine.setConfig(PERSONAL_EPISODES_ENABLED_KEY, 'false');
      expect((await syncDueEpisodes(engine, new Date(), Date.now() + 5000)).code).toBe('not_due');
      await engine.setConfig(PERSONAL_EPISODES_ENABLED_KEY, 'on');
      const afterReenable = await recordPersonalEpisodeEvents(engine, [
        { event_id: 'e5', kind: 'tool_result', status: 'ok', run_id: 'r4', tool: 'test' },
      ], { remote: false, config: cfg, brainId: 'host', sync: true });
      expect((afterReenable.synced as { code?: string; inserted?: number })).toMatchObject({ code: 'ok', inserted: 1 });
      expect(statSync(streamFile).size).toBe(0);

      // 6. Simulating a crash between stream rename and DB cursor update self-heals from offset 0 instead of wedging due=-1.
      const prevTmp = `${streamFile}.replace-test`;
      writeFileSync(prevTmp, JSON.stringify({
        schema_version: 'engineering-event/v1',
        source_id: PERSONAL_EPISODES_DEFAULT_SOURCE,
        tenant: 'personal',
        project: PERSONAL_EPISODES_DEFAULT_PROJECT,
        room: 'local',
        event_id: 'e6',
        producer_stream: 'personal-local',
        seq: null,
        occurred_at: new Date().toISOString(),
        kind: 'tool_result',
        status: 'ok',
        provenance: 'observed',
        run_id: 'r5',
        tool: 'test',
        cited_event_ids: [],
        unknown_fields: [],
      }) + '\n', { mode: 0o600 });
      const { renameSync } = await import('node:fs');
      renameSync(prevTmp, streamFile);
      const healedSync = await syncEpisodes(engine, PERSONAL_EPISODES_DEFAULT_SOURCE, PERSONAL_EPISODES_DEFAULT_PROJECT);
      expect(healedSync).toMatchObject({ code: 'ok', inserted: 1 });
      expect(statSync(streamFile).size).toBe(0);

      // Unsynced appends obey the cumulative stream byte cap (MAX_PERSONAL_DEFAULT_STREAM_BYTES).
      await expect(
        appendLocalEpisodeStreamLines(streamFile, 'x'.repeat(1024), 512),
      ).rejects.toMatchObject({ code: 'episodes_limit' });
      expect(MAX_PERSONAL_DEFAULT_STREAM_BYTES).toBeGreaterThan(0);
    });
  });

  test('auto-enrolled personal_default never preempts explicit enrollments on initial or upgrade ticks, reports more across partitions, and never starves', async () => {
    const { appendFileSync, renameSync } = await import('node:fs');
    const makeBuildEvent = (eventId: string, runId: string, occurredAt: string) => JSON.stringify({
      schema_version: 'engineering-event/v1',
      source_id: 'build',
      tenant: 'lab',
      project: 'demo',
      room: 'dev',
      event_id: eventId,
      producer_stream: 'ci-main',
      seq: 1,
      occurred_at: occurredAt,
      kind: 'tool_result',
      status: 'ok',
      provenance: 'observed',
      run_id: runId,
      tool: 'test',
      cited_event_ids: [],
      unknown_fields: [],
    }) + '\n';

    // Case A: fresh explicit enrollment (due=0) with lexicographically highest UUID must NOT lose to newly auto-enrolled personal_default.
    await withDisposableHome(async (homeDir) => {
      await engine.setConfig('brain.audience', 'personal');
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('build', 'Build') ON CONFLICT DO NOTHING");
      const buildStream = join(homeDir, 'build.jsonl');
      writeFileSync(buildStream, '');
      const enrolled = await enableEpisodes(engine, {
        source_id: 'build',
        tenant: 'lab',
        project: 'demo',
        room: 'dev',
        readers: [],
        dictionary: ['test'],
        inputs: [{ id: 'ci-main', origin: 'portable', producer: 'ci', principal: 'ci', path: buildStream }],
      });
      const highEpoch = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      renameSync(join(localPolicyDir(), `${enrolled.epoch}.json`), join(localPolicyDir(), `${highEpoch}.json`));
      await engine.executeRaw(
        `UPDATE episode_enrollments SET epoch = '${highEpoch}' WHERE epoch = '${enrolled.epoch}'`,
      );

      const now = new Date();
      appendFileSync(buildStream, makeBuildEvent('eb1', 'rb1', new Date(now.getTime() + 1_000).toISOString()));

      const tick1 = await syncDueEpisodes(engine, now, Date.now() + 5000);
      expect(tick1).toMatchObject({ code: 'ok', input: 'ci-main', more: true });
      expect((await episodeStatus(engine, { source_id: 'build', project: 'demo' })).count).toBe(1);

      // Second tick drains the newly auto-enrolled personal_default partition and clears more.
      const tick2 = await syncDueEpisodes(engine, now, Date.now() + 5000);
      expect(tick2).toMatchObject({ code: 'ok', input: 'personal-local', more: false });
      expect((await episodeStatus(engine, {
        source_id: PERSONAL_EPISODES_DEFAULT_SOURCE,
        project: PERSONAL_EPISODES_DEFAULT_PROJECT,
      })).mode).toBe('enabled');

      // Case C: once personal_default has an older scheduled due timestamp than build, personal_default runs first (no starvation) with more=true.
      const laterNow = new Date();
      const personalDue = laterNow.getTime() - 10_000;
      const buildDue = laterNow.getTime() - 2_000;
      await engine.executeRaw(
        `UPDATE episode_enrollments SET state = jsonb_set(state, '{inputs,personal-local,due}', '${personalDue}'::jsonb)
         WHERE source_incarnation = (SELECT incarnation FROM sources WHERE id = '${PERSONAL_EPISODES_DEFAULT_SOURCE}')`,
      );
      await engine.executeRaw(
        `UPDATE episode_enrollments SET state = jsonb_set(state, '{inputs,ci-main,due}', '${buildDue}'::jsonb)
         WHERE source_incarnation = (SELECT incarnation FROM sources WHERE id = 'build')`,
      );
      await recordPersonalEpisodeEvents(engine, [
        { event_id: 'ep1', kind: 'tool_result', status: 'ok', run_id: 'rp1', tool: 'test', occurred_at: new Date(laterNow.getTime() + 1_000).toISOString() },
      ], { remote: false, config: null, brainId: 'host', sync: false });
      appendFileSync(buildStream, makeBuildEvent('eb2', 'rb2', new Date(laterNow.getTime() + 2_000).toISOString()));

      const tick3 = await syncDueEpisodes(engine, laterNow, Date.now() + 5000);
      expect(tick3).toMatchObject({ code: 'ok', input: 'personal-local', more: true });
      expect((await episodeStatus(engine, {
        source_id: PERSONAL_EPISODES_DEFAULT_SOURCE,
        project: PERSONAL_EPISODES_DEFAULT_PROJECT,
      })).count).toBe(1);

      const tick4 = await syncDueEpisodes(engine, laterNow, Date.now() + 5000);
      expect(tick4).toMatchObject({ code: 'ok', input: 'ci-main', more: false });
      expect((await episodeStatus(engine, { source_id: 'build', project: 'demo' })).count).toBe(2);
    });

    // Case B: upgraded personal brain with an already-synced overdue explicit enrollment (due = now - 5s) must NOT be preempted by fresh personal_default (due = 0).
    await resetPgliteState(engine);
    await withDisposableHome(async (homeDir) => {
      await engine.setConfig('brain.audience', 'personal');
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('build', 'Build') ON CONFLICT DO NOTHING");
      const buildStream = join(homeDir, 'build-upgrade.jsonl');
      writeFileSync(buildStream, '');
      await enableEpisodes(engine, {
        source_id: 'build',
        tenant: 'lab',
        project: 'demo',
        room: 'dev',
        readers: [],
        dictionary: ['test'],
        inputs: [{ id: 'ci-main', origin: 'portable', producer: 'ci', principal: 'ci', path: buildStream }],
      });
      const now = new Date();
      const overdueDue = now.getTime() - 5_000;
      await engine.executeRaw(
        `UPDATE episode_enrollments SET state = jsonb_set(state, '{inputs,ci-main,due}', '${overdueDue}'::jsonb)
         WHERE source_incarnation = (SELECT incarnation FROM sources WHERE id = 'build')`,
      );
      appendFileSync(buildStream, makeBuildEvent('eu1', 'ru1', new Date(now.getTime() + 1_000).toISOString()));

      const tick = await syncDueEpisodes(engine, now, Date.now() + 5000);
      expect(tick).toMatchObject({ code: 'ok', input: 'ci-main', more: true });
      expect((await episodeStatus(engine, { source_id: 'build', project: 'demo' })).count).toBe(1);

      // Case D (5-minute autopilot interval, zero manual due edits): on the next tick >60s later,
      // build.due is clock+60s while fresh personal_default stays anchored at enrolled (~T0 < clock+60s),
      // so personal_default MUST run on tick 2 and never starve behind explicit enrollments.
      await recordPersonalEpisodeEvents(engine, [
        { event_id: 'ep2', kind: 'tool_result', status: 'ok', run_id: 'rp2', tool: 'test', occurred_at: new Date(now.getTime() + 2_000).toISOString() },
      ], { remote: false, config: null, brainId: 'host', sync: false });
      const fiveMinLater = new Date(now.getTime() + 300_000);
      const tickAfter5Min = await syncDueEpisodes(engine, fiveMinLater, Date.now() + 5000);
      expect(tickAfter5Min).toMatchObject({ code: 'ok', input: 'personal-local', more: true });
      expect((await episodeStatus(engine, {
        source_id: PERSONAL_EPISODES_DEFAULT_SOURCE,
        project: PERSONAL_EPISODES_DEFAULT_PROJECT,
      })).count).toBe(1);
    });

    // Case E: equal effectiveDue tie-breaker prefers explicit enrollment over personal_default even with higher UUID,
    // and per-input normalization preserves an overdue personal_default input alongside an uninitialized extraInput.
    await resetPgliteState(engine);
    await withDisposableHome(async (homeDir) => {
      await engine.setConfig('brain.audience', 'personal');
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('build', 'Build') ON CONFLICT DO NOTHING");
      const buildStream = join(homeDir, 'build-tie.jsonl');
      const extraStream = join(homeDir, 'extra-personal.jsonl');
      writeFileSync(buildStream, '');
      writeFileSync(extraStream, '');
      const buildEnr = await enableEpisodes(engine, {
        source_id: 'build',
        tenant: 'lab',
        project: 'demo',
        room: 'dev',
        readers: [],
        dictionary: ['test'],
        inputs: [{ id: 'ci-main', origin: 'portable', producer: 'ci', principal: 'ci', path: buildStream }],
      });
      const highEpoch = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      renameSync(join(localPolicyDir(), `${buildEnr.epoch}.json`), join(localPolicyDir(), `${highEpoch}.json`));
      await engine.executeRaw(
        `UPDATE episode_enrollments SET epoch = '${highEpoch}' WHERE epoch = '${buildEnr.epoch}'`,
      );
      const personalEnr = await ensurePersonalDefaultEpisodesEnrollment(engine, {
        remote: false,
        config: null,
        brainId: 'host',
        extraInputs: [{ id: 'extra-local', origin: 'portable', producer: 'gbrain-local', principal: 'owner-local', path: extraStream }],
      });
      expect(personalEnr.enrolled).toBe(true);
      const [pRow] = await engine.executeRaw<{ state: { enrolled: string } }>(
        `SELECT state FROM episode_enrollments WHERE epoch = '${personalEnr.epoch}'`,
      );
      const enrolledMs = Date.parse(pRow!.state.enrolled);
      // Set build due === personal_default's enrolledMs (exact effectiveDue tie) with higher UUID -> explicit must win.
      await engine.executeRaw(
        `UPDATE episode_enrollments SET state = jsonb_set(state, '{inputs,ci-main,due}', '${enrolledMs}'::jsonb) WHERE epoch = '${highEpoch}'`,
      );
      const tieNow = new Date(enrolledMs + 10_000);
      const tieTick = await syncDueEpisodes(engine, tieNow, Date.now() + 5000);
      expect(tieTick).toMatchObject({ code: 'ok', input: 'ci-main', more: true });

      // Now make personal-local overdue (now - 10s) while extra-local stays due=0, and build due = now - 2s:
      // per-input normalization must NOT let extra-local's due=0 mask personal-local's overdue timestamp.
      const overdueNow = new Date();
      await engine.executeRaw(
        `UPDATE episode_enrollments SET state = jsonb_set(state, '{inputs,personal-local,due}', '${overdueNow.getTime() - 10_000}'::jsonb)
         WHERE epoch = '${personalEnr.epoch}'`,
      );
      await engine.executeRaw(
        `UPDATE episode_enrollments SET state = jsonb_set(state, '{inputs,ci-main,due}', '${overdueNow.getTime() - 2_000}'::jsonb)
         WHERE epoch = '${highEpoch}'`,
      );
      const overdueTick = await syncDueEpisodes(engine, overdueNow, Date.now() + 5000);
      expect(overdueTick).toMatchObject({ code: 'ok', input: 'personal-local', more: true });
    });
  });
});
