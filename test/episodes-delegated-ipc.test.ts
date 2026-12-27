import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { createPersistenceIpcProvider } from '../src/core/persistence/provider.ts';
import {
  currentVerifiedLocalWriter,
  registerLocalWriter,
  withVerifiedLocalRegistration,
  type LocalRegistration,
} from '../src/core/persistence/identity.ts';
import {
  persistenceSocketPathForConfig,
  requestPersistenceOperation,
  startPersistenceIpcServer,
  type PersistenceIpcBinding,
} from '../src/core/persistence/ipc.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { callerAccessRecord, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { isRemoteCaller, withRemoteCaller } from '../src/core/remote-caller.ts';
import { ownerWriteAgentMarker, withDelegatedAgentMarker } from '../src/core/interaction.ts';
import { requestSignal, withRequestSignal } from '../src/core/request-signal.ts';
import { readDeadline, withReadDeadline } from '../src/core/read-deadline.ts';
import { currentStatementDeadline, withStatementDeadline } from '../src/core/statement-deadline.ts';
import { hasRequestConfigSnapshot, withRequestConfigSnapshot } from '../src/core/config-snapshot.ts';
import { OperationTimeoutError } from '../src/core/timeout.ts';
import { HOST_BRAIN_ID } from '../src/core/brain-registry.ts';
import {
  PERSONAL_EPISODES_DEFAULT_PROJECT,
  PERSONAL_EPISODES_DEFAULT_SOURCE,
  PERSONAL_EPISODES_RETENTION_DAYS_KEY,
  ensurePersonalDefaultEpisodesEnrollment,
  personalDefaultStreamPath,
  queryPersonalEpisodes,
  recordPersonalEpisodeEvents,
} from '../src/core/episodes/personal-default.ts';
import {
  drainPersonalEpisodeHooks,
  recordDelegatedLocalCliEpisodeOutcome,
  recordLiveArchiveVoiceEpisodes,
  recordLiveTurnContextEpisodeFireAndForget,
} from '../src/core/episodes/live-hooks.ts';
import {
  localPolicy,
  localPolicyDir,
  reconcilePersonalDefaultPolicyRetention,
} from '../src/core/episodes/service.ts';
import { episodesDue, syncEpisodes } from '../src/core/episodes/sync.ts';
import { digest, parsePolicy } from '../src/core/episodes/validate.ts';
import { makeVoiceRef } from '../src/core/voice-ref/identity.ts';
import { withEnv } from './helpers/with-env.ts';

describe('PR 2b: Delegated PGLite IPC owner grant-ceiling, ALS isolation, post-COMMIT reconciliation, and disconnect/timestamp hardening', () => {
  let rootDir: string;
  let dbPath: string;
  let engine: PGLiteEngine;
  let socketPath: string;
  let brainId: string;
  let binding: PersistenceIpcBinding | null = null;
  let cliReg: LocalRegistration;
  let stdioReg: LocalRegistration;
  let cfg: { engine: 'pglite'; database_path: string };

  beforeAll(async () => {
    rootDir = mkdtempSync(join(tmpdir(), 'gbrain-ep-pr2b-'));
    mkdirSync(join(rootDir, '.gbrain'), { recursive: true });
    dbPath = join(rootDir, 'brain.pglite');
    cfg = { engine: 'pglite', database_path: dbPath };
    writeFileSync(join(rootDir, '.gbrain', 'config.json'), JSON.stringify(cfg, null, 2), { mode: 0o600 });
    await withEnv({ HOME: rootDir, GBRAIN_HOME: rootDir, GBRAIN_BRAIN_ID: HOST_BRAIN_ID, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      engine = new PGLiteEngine();
      await engine.connect(cfg);
      await engine.initSchema();
      const provider = await createPersistenceIpcProvider(engine, cfg);
      brainId = provider.brainId;
      socketPath = persistenceSocketPathForConfig(cfg)!;
      binding = await startPersistenceIpcServer(socketPath, provider);
      cliReg = await registerLocalWriter(engine, 'cli');
      stdioReg = await registerLocalWriter(engine, 'stdio');
    });
  }, 120_000);

  afterAll(async () => {
    await drainPersonalEpisodeHooks(2000);
    if (binding) {
      const closed = once(binding.server, 'close');
      binding.close();
      await closed;
    }
    await disposePersistenceConsumer(engine);
    await engine.disconnect();
    rmSync(rootDir, { recursive: true, force: true });
  }, 60_000);

  beforeEach(async () => {
    await drainPersonalEpisodeHooks(2000);
    await engine.executeRaw('DELETE FROM episode_replay_seals');
    await engine.executeRaw('DELETE FROM episode_evidence');
    await engine.executeRaw('DELETE FROM episode_enrollments');
    await engine.executeRaw('DELETE FROM config');
    await engine.executeRaw('DELETE FROM pages');
    await engine.executeRaw('DELETE FROM access_members').catch(() => undefined);
    await engine.executeRaw('DELETE FROM brain_members').catch(() => undefined);
    writeFileSync(join(rootDir, '.gbrain', 'config.json'), JSON.stringify(cfg, null, 2), { mode: 0o600 });
    rmSync(join(rootDir, '.gbrain', 'episode-inputs'), { recursive: true, force: true });
  });

  async function callIpc(registration: LocalRegistration, operation: 'get_page' | 'get_stats' | 'remember', params: Record<string, unknown>) {
    return requestPersistenceOperation(socketPath, {
      version: 1,
      kind: 'operation',
      brain_id: brainId,
      operation,
      params,
      registration,
      routing: { source: null, cwd: rootDir },
    });
  }

  test('delegated PGLite IPC enforces strict owner grant-ceiling, captures failures/corrections, skips reads/write_pending/dry_run, and fails closed on live config flips', async () => {
    await withEnv({ HOME: rootDir, GBRAIN_HOME: rootDir, GBRAIN_BRAIN_ID: HOST_BRAIN_ID, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      await engine.setConfig('brain.audience', 'personal');

      // 1. Negative controls: stdio (remote), restricted sourceIds, restricted operations, restricted slugPrefixes, read-only scopes emit ZERO enrollments.
      await callIpc(stdioReg, 'get_page', { slug: 'missing-stdio-page' }).catch(() => undefined);
      await drainPersonalEpisodeHooks(2000);
      expect(await engine.executeRaw('SELECT 1 FROM episode_enrollments')).toHaveLength(0);

      const [origGrantRow] = await engine.executeRaw<{ grant_ceiling: unknown }>(
        'SELECT grant_ceiling FROM persistence_local_writers WHERE id = $1',
        [cliReg.id],
      );
      const restrictedGrants = [
        { sourceIds: ['default'], operations: null, scopes: ['read', 'write'], slugPrefixes: null },
        { sourceIds: ['*'], operations: ['get_page', 'remember'], scopes: ['read', 'write'], slugPrefixes: null },
        { sourceIds: ['*'], operations: null, scopes: ['read', 'write'], slugPrefixes: ['notes/'] },
        { sourceIds: ['*'], operations: null, scopes: ['read'], slugPrefixes: null },
      ];
      try {
        for (const grant of restrictedGrants) {
          await engine.executeRaw(
            'UPDATE persistence_local_writers SET grant_ceiling = $2::text::jsonb WHERE id = $1',
            [cliReg.id, JSON.stringify(grant)],
          );
          await callIpc(cliReg, 'get_page', { slug: 'notes/missing-restricted' }).catch(() => undefined);
          await drainPersonalEpisodeHooks(2000);
          expect(await engine.executeRaw('SELECT 1 FROM episode_enrollments')).toHaveLength(0);
        }
      } finally {
        await engine.executeRaw(
          'UPDATE persistence_local_writers SET grant_ceiling = $2::text::jsonb WHERE id = $1',
          [cliReg.id, JSON.stringify(origGrantRow!.grant_ceiling)],
        );
      }

      // 2. Live config fail-closed: corrupt config.json and thin-client flip emit ZERO enrollments even though provider was created with valid cfg.
      writeFileSync(join(rootDir, '.gbrain', 'config.json'), '{broken-json', { mode: 0o600 });
      await callIpc(cliReg, 'get_page', { slug: 'missing-corrupt-cfg' }).catch(() => undefined);
      await drainPersonalEpisodeHooks(2000);
      expect(await engine.executeRaw('SELECT 1 FROM episode_enrollments')).toHaveLength(0);

      writeFileSync(join(rootDir, '.gbrain', 'config.json'), JSON.stringify({
        engine: 'pglite',
        remote_mcp: { mcp_url: 'https://remote.example/mcp' },
      }), { mode: 0o600 });
      await callIpc(cliReg, 'get_page', { slug: 'missing-thin-client' }).catch(() => undefined);
      await drainPersonalEpisodeHooks(2000);
      expect(await engine.executeRaw('SELECT 1 FROM episode_enrollments')).toHaveLength(0);

      writeFileSync(join(rootDir, '.gbrain', 'config.json'), JSON.stringify(cfg, null, 2), { mode: 0o600 });

      // 3. Routine successful read via unrestricted owner CLI emits ZERO enrollments (no read spam).
      await callIpc(cliReg, 'get_stats', {});
      await drainPersonalEpisodeHooks(2000);
      expect(await engine.executeRaw('SELECT 1 FROM episode_enrollments')).toHaveLength(0);

      // 4. dry_run and write_pending emit ZERO enrollments.
      await callIpc(cliReg, 'get_page', { slug: 'missing-dry-run', dry_run: true }).catch(() => undefined);
      recordDelegatedLocalCliEpisodeOutcome({
        engine,
        config: cfg,
        opName: 'remember',
        params: { replaces: 1 },
        startedAtMs: Date.now() - 5,
        ok: false,
        body: { error: 'write_pending', write_error: 'write_pending' },
      });
      await drainPersonalEpisodeHooks(2000);
      expect(await engine.executeRaw('SELECT 1 FROM episode_enrollments')).toHaveLength(0);

      // 5. Unrestricted owner local_cli failure auto-enrolls and records a warm-cli failed tool_result.
      await callIpc(cliReg, 'get_page', { slug: 'missing-owner-page' }).catch(() => undefined);
      await drainPersonalEpisodeHooks(2000);
      const sync1 = await syncEpisodes(engine, PERSONAL_EPISODES_DEFAULT_SOURCE, PERSONAL_EPISODES_DEFAULT_PROJECT);
      expect(sync1.code).toBe('ok');

      type Item = { kind: string; status: string; tool?: string; runtime?: string; subject?: string; tool_exit_ok?: boolean };
      const q1 = await queryPersonalEpisodes(engine, { format: 'full', limit: 20 }, { remote: false, config: cfg, brainId: HOST_BRAIN_ID });
      const items1 = q1.items as Item[];
      expect(items1).toHaveLength(1);
      expect(items1[0]).toMatchObject({
        kind: 'tool_result',
        status: 'failed',
        tool: 'get_page',
        runtime: 'warm-cli',
        tool_exit_ok: false,
      });

      // 6. Delegated remember --replaces correction records kind='correction', status='completed', subject='correction'.
      recordDelegatedLocalCliEpisodeOutcome({
        engine,
        config: cfg,
        opName: 'remember',
        params: { replaces: 42 },
        startedAtMs: Date.now() - 5,
        ok: true,
        body: { ok: true },
      });
      await drainPersonalEpisodeHooks(2000);
      await syncEpisodes(engine, PERSONAL_EPISODES_DEFAULT_SOURCE, PERSONAL_EPISODES_DEFAULT_PROJECT);
      const q2 = await queryPersonalEpisodes(engine, { format: 'full', limit: 20 }, { remote: false, config: cfg, brainId: HOST_BRAIN_ID });
      const items2 = q2.items as Item[];
      expect(items2).toHaveLength(2);
      expect(items2.find((ev) => ev.kind === 'correction')).toMatchObject({
        kind: 'correction',
        status: 'completed',
        tool: 'remember',
        runtime: 'warm-cli',
        subject: 'correction',
        tool_exit_ok: true,
      });
    });
  });

  test('per-task ALS isolation prevents caller visibility, remote flag, verified writer, agent marker, config snapshot, abort signal, and read deadline from bleeding into queued live hooks', async () => {
    await withEnv({
      HOME: rootDir,
      GBRAIN_HOME: rootDir,
      GBRAIN_BRAIN_ID: HOST_BRAIN_ID,
      CLAUDECODE: undefined,
      CLAUDE_CODE: undefined,
      CODEX_CI: undefined,
      AGENT_ID: undefined,
      GBRAIN_AGENT: undefined,
      OPENCLAW_SESSION: undefined,
    }, async () => {
      await engine.setConfig('brain.audience', 'personal');

      const observed: Array<{
        writer: unknown;
        callerAccess: unknown;
        remoteCaller: boolean;
        agentMarker: string | null;
        signal: unknown;
        deadline: unknown;
        stmtDeadline: unknown;
        hasCfgSnapshot: boolean;
      }> = [];

      const spyEngine = new Proxy(engine as BrainEngine, {
        get(target, prop, receiver) {
          if (prop === 'executeRaw') {
            return (...args: unknown[]) => {
              observed.push({
                writer: currentVerifiedLocalWriter(),
                callerAccess: callerAccessRecord(),
                remoteCaller: isRemoteCaller(),
                agentMarker: ownerWriteAgentMarker(),
                signal: requestSignal(),
                deadline: readDeadline(),
                stmtDeadline: currentStatementDeadline(),
                hasCfgSnapshot: hasRequestConfigSnapshot(spyEngine),
              });
              return (target.executeRaw as (...a: unknown[]) => unknown)(...args);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      const aborted = new AbortController();
      aborted.abort(new Error('caller disconnected'));

      await withVerifiedLocalRegistration(engine, cliReg, async () => {
        await withCallerAccess({ hidePrivate: true, restricted: true }, async () => {
          await withRemoteCaller(true, async () => {
            await withDelegatedAgentMarker('claude-code', async () => {
              await withRequestSignal(aborted.signal, async () => {
                await withReadDeadline(Date.now() - 5000, async () => {
                  await withStatementDeadline({ startedAt: Date.now() - 5000, deadlineAt: Date.now() - 1000, expired: true }, async () => {
                    await withRequestConfigSnapshot(spyEngine, async () => {
                      expect(hasRequestConfigSnapshot(spyEngine)).toBe(true);
                      // Enqueue two tasks back-to-back inside tainted ALS contexts and drain while contexts remain active.
                      recordDelegatedLocalCliEpisodeOutcome({
                        engine: spyEngine,
                        config: cfg,
                        opName: 'get_page',
                        params: { slug: 'als-test-1' },
                        startedAtMs: Date.now() - 5,
                        ok: false,
                        body: { error: 'not_found' },
                      });
                      recordLiveTurnContextEpisodeFireAndForget({
                        engine: spyEngine,
                        remote: false,
                        brainId: HOST_BRAIN_ID,
                        kind: 'turn_context',
                        channel: 'codex',
                        sessionId: 'als-isolated-session-1',
                        deliveredCount: 2,
                      });
                      await drainPersonalEpisodeHooks(2000);
                    }, { 'brain.audience': 'shared' });
                  });
                });
              });
            });
          });
        });
      });

      expect(observed.length).toBeGreaterThan(0);
      for (const snap of observed) {
        expect(snap.writer).toBeUndefined();
        expect(snap.callerAccess).toBeNull();
        expect(snap.remoteCaller).toBe(false);
        expect(snap.agentMarker).toBeNull();
        expect(snap.signal).toBeUndefined();
        expect(snap.deadline).toBeUndefined();
        expect(snap.stmtDeadline).toBeUndefined();
        expect(snap.hasCfgSnapshot).toBe(false);
      }

      const synced = await syncEpisodes(engine, PERSONAL_EPISODES_DEFAULT_SOURCE, PERSONAL_EPISODES_DEFAULT_PROJECT);
      expect(synced.code).toBe('ok');
      const q = await queryPersonalEpisodes(engine, { format: 'full', limit: 20 }, { remote: false, config: cfg, brainId: HOST_BRAIN_ID });
      expect(q.items).toHaveLength(2);
    });
  });

  test('reconcilePersonalDefaultPolicyRetention is strictly post-COMMIT: DB commit failure never mutates <epoch>.json, post-COMMIT pre-rename crash self-heals, and tampered policy fails closed', async () => {
    await withEnv({ HOME: rootDir, GBRAIN_HOME: rootDir, GBRAIN_BRAIN_ID: HOST_BRAIN_ID }, async () => {
      await engine.setConfig('brain.audience', 'personal');
      const enrolled = await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: cfg, brainId: HOST_BRAIN_ID });
      expect(enrolled.enrolled).toBe(true);
      const epoch = enrolled.epoch!;
      const policyFile = join(localPolicyDir(), `${epoch}.json`);
      const beforeBytes = readFileSync(policyFile, 'utf8');

      // 1. Simulate a DB COMMIT failure AFTER callback work finishes: <epoch>.json MUST remain byte-identical and zero .tmp files remain.
      const commitFailEngine = new Proxy(engine as BrainEngine, {
        get(target, prop, receiver) {
          if (prop === 'transaction') {
            return async (fn: (tx: unknown) => Promise<unknown>) => {
              await target.transaction(async (tx) => {
                await fn(tx);
                throw new Error('simulated_commit_failure');
              });
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      await expect(
        reconcilePersonalDefaultPolicyRetention(
          commitFailEngine,
          { source_id: PERSONAL_EPISODES_DEFAULT_SOURCE, project: PERSONAL_EPISODES_DEFAULT_PROJECT },
          14,
          10000,
        ),
      ).rejects.toThrow('simulated_commit_failure');

      expect(readFileSync(policyFile, 'utf8')).toBe(beforeBytes);
      const leftovers = readdirSync(localPolicyDir()).filter((name) => name.includes('.tmp.') || name.includes('.restore.'));
      expect(leftovers).toHaveLength(0);

      // 2. Simulate crash AFTER DB COMMIT and BEFORE rename(tmpPath, filePath):
      // DB already holds nextHash & retention=14, while <epoch>.json still holds retention=30.
      const oldPolicy = await localPolicy(epoch);
      const nextPolicy = parsePolicy({ ...oldPolicy, retention_days: 14, retained_events: 10000 });
      const nextHash = digest(JSON.stringify(nextPolicy));
      await engine.setConfig(PERSONAL_EPISODES_RETENTION_DAYS_KEY, '14');
      await engine.setConfig('episodes.personal_default.retained_events', '10000');
      await engine.executeRaw(
        `UPDATE episode_enrollments
         SET policy_hash = $1,
             state = jsonb_set(jsonb_set(state, '{retention}', '14'::jsonb), '{retained_events}', '10000'::jsonb)
         WHERE epoch = $2`,
        [nextHash, epoch],
      );

      // 2a. episodesDue() MUST report due and direct syncEpisodes() MUST self-heal post-COMMIT pre-rename crash!
      expect(await episodesDue(engine, new Date())).toBe(true);
      const directHealSync = await syncEpisodes(engine, PERSONAL_EPISODES_DEFAULT_SOURCE, PERSONAL_EPISODES_DEFAULT_PROJECT);
      expect(directHealSync.code).toBe('ok');
      const healedPolicy = await localPolicy(epoch);
      expect(healedPolicy.retention_days).toBe(14);
      expect(healedPolicy.retained_events).toBe(10000);
      expect(digest(JSON.stringify(healedPolicy))).toBe(nextHash);

      // 2b. Simulate a SECOND retention config change (14 -> 7) AFTER a post-COMMIT pre-rename crash:
      // write old 30-day file back while DB holds committed 14-day policy_hash, then set config to 7 days.
      writeFileSync(policyFile, beforeBytes, { mode: 0o600 });
      await engine.setConfig(PERSONAL_EPISODES_RETENTION_DAYS_KEY, '7');
      expect(await episodesDue(engine, new Date())).toBe(true);
      const healedSecond = await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: cfg, brainId: HOST_BRAIN_ID });
      expect(healedSecond.enrolled).toBe(true);
      const policy7 = await localPolicy(epoch);
      expect(policy7.retention_days).toBe(7);

      // 3. Tampered <epoch>.json (unrelated field edited) MUST fail closed with episodes_generation_changed and never be silently overwritten.
      const tamperedRaw = JSON.stringify({ ...JSON.parse(readFileSync(policyFile, 'utf8')), daily_events: 9999 });
      writeFileSync(policyFile, tamperedRaw, { mode: 0o600 });
      await expect(
        reconcilePersonalDefaultPolicyRetention(
          engine,
          { source_id: PERSONAL_EPISODES_DEFAULT_SOURCE, project: PERSONAL_EPISODES_DEFAULT_PROJECT },
          7,
          10000,
        ),
      ).rejects.toMatchObject({ code: 'episodes_generation_changed' });
      await expect(
        syncEpisodes(engine, PERSONAL_EPISODES_DEFAULT_SOURCE, PERSONAL_EPISODES_DEFAULT_PROJECT),
      ).rejects.toMatchObject({ code: 'episodes_generation_changed' });
      expect(readFileSync(policyFile, 'utf8')).toBe(tamperedRaw);

      // 4. Corrupt/unparseable <epoch>.json does NOT spin episodesDue() or throw on ensure when retention config is unchanged.
      writeFileSync(policyFile, '{corrupt json', { mode: 0o600 });
      expect(await episodesDue(engine, new Date())).toBe(false);
      const ensureCorrupt = await ensurePersonalDefaultEpisodesEnrollment(engine, { remote: false, config: cfg, brainId: HOST_BRAIN_ID });
      expect(ensureCorrupt.enrolled).toBe(true);

      // 5. Invalid/traversal scope MUST be rejected before touching any lockfile.
      await expect(
        reconcilePersonalDefaultPolicyRetention(engine, { source_id: '../escape', project: 'personal' }, 7, 10000),
      ).rejects.toMatchObject({ code: 'episodes_invalid' });
    });
  });

  test('disconnect timeout releases dropped queued and concurrent inFlightTurnKeys, and malformed year>=10000 archive turns never drop valid sibling voice turns', async () => {
    await withEnv({ HOME: rootDir, GBRAIN_HOME: rootDir, GBRAIN_BRAIN_ID: HOST_BRAIN_ID }, async () => {
      await engine.setConfig('brain.audience', 'personal');

      // 1. Block activeTask with a slow proxy engine, queue turn A, start disconnect drain with 15ms timeout while turn B arrives,
      // then unblock activeTask and assert both turn A and turn B record cleanly afterward (no leaked inFlightTurnKeys).
      let releaseBlocker!: () => void;
      const blocker = new Promise<void>((resolve) => { releaseBlocker = resolve; });
      let blockedOnce = false;
      const slowEngine = new Proxy(engine as BrainEngine, {
        get(target, prop, receiver) {
          if (prop === 'executeRaw') {
            return async (...args: unknown[]) => {
              if (!blockedOnce) {
                blockedOnce = true;
                await blocker;
              }
              return (target.executeRaw as (...a: unknown[]) => unknown)(...args);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      // Active task occupies the single worker slot
      recordLiveTurnContextEpisodeFireAndForget({
        engine: slowEngine,
        remote: false,
        brainId: HOST_BRAIN_ID,
        kind: 'turn_context',
        channel: 'claude-code',
        sessionId: 'sess-active-blocker',
        deliveredCount: 1,
      });
      // Queued turn A enters pendingQueue while activeTask is blocked
      recordLiveTurnContextEpisodeFireAndForget({
        engine,
        remote: false,
        brainId: HOST_BRAIN_ID,
        kind: 'turn_context',
        channel: 'claude-code',
        sessionId: 'sess-queued-dropped',
        deliveredCount: 1,
      });

      const drainPromise = drainPersonalEpisodeHooks(20, 'disconnect');
      // Concurrent turn B arrives while disconnectingDepth > 0
      recordLiveTurnContextEpisodeFireAndForget({
        engine,
        remote: false,
        brainId: HOST_BRAIN_ID,
        kind: 'turn_context',
        channel: 'claude-code',
        sessionId: 'sess-concurrent-disconnect',
        deliveredCount: 1,
      });
      const drainRes = await drainPromise;
      expect(drainRes.unfinished).toBe(1);

      releaseBlocker();
      await drainPersonalEpisodeHooks(2000);

      // Re-fire both turn A and turn B after disconnect completes: neither key may be stuck in inFlightTurnKeys!
      recordLiveTurnContextEpisodeFireAndForget({
        engine,
        remote: false,
        brainId: HOST_BRAIN_ID,
        kind: 'turn_context',
        channel: 'claude-code',
        sessionId: 'sess-queued-dropped',
        deliveredCount: 1,
      });
      recordLiveTurnContextEpisodeFireAndForget({
        engine,
        remote: false,
        brainId: HOST_BRAIN_ID,
        kind: 'turn_context',
        channel: 'claude-code',
        sessionId: 'sess-concurrent-disconnect',
        deliveredCount: 1,
      });
      await drainPersonalEpisodeHooks(2000);
      await syncEpisodes(engine, PERSONAL_EPISODES_DEFAULT_SOURCE, PERSONAL_EPISODES_DEFAULT_PROJECT);

      const qTurns = await queryPersonalEpisodes(engine, { format: 'full', limit: 20 }, { remote: false, config: cfg, brainId: HOST_BRAIN_ID });
      expect(qTurns.items).toHaveLength(3);

      // 2. recordLiveArchiveVoiceEpisodes skips out-of-range year >= 10000 without dropping valid sibling voice turns.
      const validVoiceRef = makeVoiceRef({ channel: 'telegram', chat_id: 'archive-ts-chat', message_id: 'm-valid' });
      const badYearVoiceRef = makeVoiceRef({ channel: 'telegram', chat_id: 'archive-ts-chat', message_id: 'm-year-10000' });
      const recorded = await recordLiveArchiveVoiceEpisodes({
        engine,
        remote: false,
        brainId: HOST_BRAIN_ID,
        mode: 'run',
        sourceId: 'conversations',
        slug: 'conversations/2026-12-20',
        harness: 'openclaw',
        voiceTurns: [
          { voice_ref: badYearVoiceRef, turn_id: 't-bad-year', occurred_at: '+010000-01-01T00:00:00.000Z' },
          { voice_ref: validVoiceRef, turn_id: 't-valid', occurred_at: new Date(Date.now() + 60_000).toISOString() },
        ],
      });
      expect(recorded).toBe(1);
      expect(statSync(personalDefaultStreamPath()).size).toBeGreaterThan(0);
      await syncEpisodes(engine, PERSONAL_EPISODES_DEFAULT_SOURCE, PERSONAL_EPISODES_DEFAULT_PROJECT);
      const qVoice = await queryPersonalEpisodes(
        engine,
        { format: 'full', voice_ref: validVoiceRef },
        { remote: false, config: cfg, brainId: HOST_BRAIN_ID },
      );
      expect(qVoice.items).toHaveLength(1);
    });
  });

  test('delegated correct filtering matches cold CLI (skips status reads and pending, marks partial/conflicted failed) and handles timeouts / pending / in-band errors', async () => {
    await withEnv({ HOME: rootDir, GBRAIN_HOME: rootDir, GBRAIN_BRAIN_ID: HOST_BRAIN_ID }, async () => {
      await engine.setConfig('brain.audience', 'personal');

      // 1. Delegated correct status read ({ receipt_id }) MUST be skipped (not recorded as a correction).
      recordDelegatedLocalCliEpisodeOutcome({
        engine,
        config: cfg,
        opName: 'correct',
        params: { receipt_id: 'rcpt-status-1' },
        startedAtMs: Date.now() - 4,
        ok: true,
        body: { receipt_id: 'rcpt-status-1', state: 'committed' },
      });
      // 2. Delegated correct pending state MUST be skipped.
      recordDelegatedLocalCliEpisodeOutcome({
        engine,
        config: cfg,
        opName: 'correct',
        params: { rule: 'use bun', scope: 'me' },
        startedAtMs: Date.now() - 4,
        ok: true,
        body: { state: 'pending', receipt_id: 'rcpt-pending-1' },
      });
      // 3. Delegated correct partial state MUST record as failed correction.
      recordDelegatedLocalCliEpisodeOutcome({
        engine,
        config: cfg,
        opName: 'correct',
        params: { rule: 'use bun', scope: 'me' },
        startedAtMs: Date.now() - 5,
        ok: true,
        body: { state: 'partial', error: { code: 'partial_apply' } },
      });
      // 4. Delegated correct committed state MUST record as completed correction.
      recordDelegatedLocalCliEpisodeOutcome({
        engine,
        config: cfg,
        opName: 'correct',
        params: { rule: 'use bun', scope: 'me' },
        startedAtMs: Date.now() - 5,
        ok: true,
        body: { state: 'committed' },
      });
      // 5. Thrown OperationTimeoutError records status=timeout with error_code=timed_out.
      recordDelegatedLocalCliEpisodeOutcome({
        engine,
        config: cfg,
        opName: 'get_page',
        params: { slug: 'slow-page' },
        startedAtMs: Date.now() - 50,
        ok: false,
        error: new OperationTimeoutError('get_page', 50),
      });
      // 6. Thrown pending receipt error MUST be skipped.
      recordDelegatedLocalCliEpisodeOutcome({
        engine,
        config: cfg,
        opName: 'put_page',
        params: { slug: 'queued-page' },
        startedAtMs: Date.now() - 5,
        ok: false,
        error: Object.assign(new Error('queued'), {
          code: 'write_pending',
          toJSON: () => ({
            error: 'write_pending',
            write_request: {
              request_id: '11111111-1111-4111-8111-111111111111',
              state: 'queued',
              retry_after_ms: 500,
            },
          }),
        }),
      });
      // 7. In-band ok=true status='error' records as failed.
      recordDelegatedLocalCliEpisodeOutcome({
        engine,
        config: cfg,
        opName: 'put_page',
        params: { slug: 'bad-page' },
        startedAtMs: Date.now() - 5,
        ok: true,
        body: { status: 'error', code: 'invalid_frontmatter' },
      });

      await drainPersonalEpisodeHooks(2000);
      await syncEpisodes(engine, PERSONAL_EPISODES_DEFAULT_SOURCE, PERSONAL_EPISODES_DEFAULT_PROJECT);

      const q = await queryPersonalEpisodes(engine, { format: 'full', limit: 20 }, { remote: false, config: cfg, brainId: HOST_BRAIN_ID });
      expect(q.items).toHaveLength(4);
      const items = q.items as Array<{ tool?: string; kind?: string; status?: string; error_code?: string }>;
      const byToolStatus = items.map((i) => [i.tool, i.kind, i.status, i.error_code ?? ''].join(':')).sort();
      expect(byToolStatus).toEqual([
        'correct:correction:completed:',
        'correct:correction:failed:tool_failed',
        'get_page:tool_result:timeout:timed_out',
        'put_page:tool_result:failed:tool_failed',
      ]);
    });
  });
});
