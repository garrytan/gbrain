/**
 * #11486 (GST-6514): SessionEnd-first corpus rows stay corpus_source_unresolved
 * and starve batchLimit during corpus drain.
 *
 * Two coupled bugs reported by @robinsinghvi:
 *   1. SessionEnd-first sessions (no prior SessionStart / PreCompact / Stop)
 *      wrote `<sid>.source.json` with `source_id: null` and never contacted
 *      the live serve over resolve IPC to freeze their source record.
 *   2. `selectCorpusCandidates` filled `batchLimit` with source-held files
 *      before `resolveCorpusFileSource` ran in the main loop, so >=batchLimit
 *      lexicographically-earlier held files starved every healthy file behind
 *      them across every sweep tick.
 *
 * Covers both PGLite and real Postgres (via
 * test/e2e/corpus-session-end-drain-starvation-11486-postgres.test.ts),
 * preserving Tier-4 local_path priority, #7868 archived holds, #7850 read-only
 * precheck, #6091 capture-off retirement, #6785 parked deferral, #5413
 * self-capture / dream_output retirement, [A6] single-file resumed SessionEnd,
 * multi-serve Postgres ambiguity protection, mid-scan overBudget cursor
 * advancement, and replay idempotency.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runHook } from '../src/commands/hook.ts';
import { __setChatTransportForTests, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import type { CapabilityReport } from '../src/core/capability.ts';
import { configDir } from '../src/core/config.ts';
import { applyCaptureGate, captureLaneForFile, resolveCaptureGate } from '../src/core/context/capture-consent.ts';
import {
  CORPUS_PROGRESS_SUFFIX,
  CORPUS_SPOOL_SUBDIR,
  CORPUS_UNRESOLVED_STAMP,
  corpusFileCompletion,
  corpusFileFinished,
  corpusFileSessionId,
  corpusSpoolDir,
  ensureCorpusSpoolDir,
  segmentFileName,
  selfCaptureSidecarJson,
  sessionCorpusFileName,
  sessionSourceFileName,
  wbFileName,
} from '../src/core/context/corpus-segments.ts';
import {
  createCorpusSourceClassifier,
  freezeSessionSource,
  freezeSessionSourceFromServe,
  listCorpusSourceHolds,
  openSessionSource,
  readSessionSource,
  resolveCorpusFileSource,
} from '../src/core/context/corpus-source.ts';
import {
  collectCorpusPassCandidates, corpusScanCursorFor, handleHeldCorpusFiles,
  markCorpusCursorYieldFirst, selectCorpusCandidates,
} from '../src/core/context/corpus-windows.ts';
import {
  ensureIpcSecretForConfig,
  requestContextPack,
  resolveSocketPathForConfig,
  startResolveIpcServer,
  type IpcPathConfig,
} from '../src/core/context/resolve-ipc.ts';
import { getSessionContextState, upsertSessionContextState } from '../src/core/context/session-state.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { _resetCorpusScanCursorForTests, runMaintenanceSweep } from '../src/core/sweep.ts';
import { heartbeatPath } from '../src/core/context/hook-heartbeat.ts';
import { makeContextPackIpcHandler, makeFreezeSessionSourceIpcHandler } from '../src/mcp/context-pack-handler.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const CORPUS_INGESTED_SUFFIX = '.ingested';

function cursorPath(base: string): string {
  return join(configDir(), 'run', `corpus-scan-cursor-${createHash('sha256').update(base).digest('hex').slice(0, 12)}.json`);
}

const KEYED: CapabilityReport = {
  embeddings: { available: false },
  extraction: { available: true, provider: 'anthropic' },
  search: 'keyword-only',
  mode: 'keyed',
};

const KEYLESS: CapabilityReport = {
  embeddings: { available: false },
  extraction: { available: false },
  search: 'keyword-only',
  mode: 'keyless',
};

const EXTRACTED_FACT_JSON = JSON.stringify({
  facts: [{
    fact: 'Alice Example prefers weekly architecture reviews at Acme Example',
    kind: 'preference',
    entity: null,
    confidence: 1,
    notability: 'high',
  }],
});

function chatResult(text = EXTRACTED_FACT_JSON): ChatResult {
  return {
    text,
    blocks: [],
    stopReason: 'end',
    usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
    model: 'anthropic:claude-sonnet-4-6',
    providerId: 'anthropic',
  };
}

function skipCount(report: { skipped: Array<{ reason: string; count: number }> }, reason: string): number {
  return report.skipped.find(s => s.reason === reason)?.count ?? 0;
}

function jsonlTranscript(turns: Array<{ user: string; assistant: string }>): string {
  const lines: string[] = [];
  for (const t of turns) {
    lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: t.user } }));
    lines.push(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: t.assistant } }));
  }
  return lines.join('\n') + '\n';
}

function corpusTurnText(marker: string): string {
  return `[user]\nAlice Example documented ${marker} at Acme Example.\n\n[assistant]\nRecorded ${marker}.\n`;
}

async function seedSources(engine: BrainEngine, extra: Array<{ id: string; localPath?: string; archived?: boolean }> = []): Promise<void> {
  await engine.executeRaw('DELETE FROM facts');
  await engine.executeRaw('DELETE FROM pages');
  await engine.executeRaw('DELETE FROM session_context_state');
  await engine.executeRaw(`DELETE FROM sources WHERE id <> 'default'`);
  await engine.executeRaw(`UPDATE sources SET archived = false, local_path = NULL WHERE id = 'default'`);
  await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('work', 'work') ON CONFLICT (id) DO NOTHING`);
  for (const s of extra) {
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, archived) VALUES ($1, $1, $2, $3) ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, archived = EXCLUDED.archived`,
      [s.id, s.localPath ?? null, s.archived === true],
    );
  }
  await engine.setConfig('facts.extraction_enabled', 'true');
  await engine.unsetConfig('memory.auto_writeback');
}

for (const backend of testBackends()) {
  describe(`#11486 SessionEnd-first corpus freeze and drain starvation [${backend}]`, () => {
    let engine: BrainEngine;
    let closePostgres: (() => Promise<void>) | undefined;
    let pgUrl: string | undefined;
    let rootTmp: string;
    let llmCalls = 0;

    beforeAll(async () => {
      if (backend === 'pglite') {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
      } else {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        pgUrl = pg.databaseUrl;
        closePostgres = pg.close;
      }
      await engine.setConfig('llm.provider', 'anthropic');
      await engine.setConfig('llm.model', 'claude-haiku-4-5-20251001');
    }, 120_000);

    afterAll(async () => {
      __setChatTransportForTests(null);
      resetGateway();
      if (engine) {
        await _resetCorpusScanCursorForTests(engine);
        await disposePersistenceConsumer(engine);
        if (backend === 'pglite') await engine.disconnect();
      }
      if (closePostgres) await closePostgres();
    });

    beforeEach(async () => {
      rootTmp = mkdtempSync(join(tmpdir(), `gbrain-11486-${backend}-`));
      llmCalls = 0;
      await _resetCorpusScanCursorForTests(engine);
      await seedSources(engine);
      __setChatTransportForTests(async (): Promise<ChatResult> => {
        llmCalls += 1;
        return chatResult();
      });
    });

    afterEach(async () => {
      __setChatTransportForTests(null);
      resetGateway();
      if (engine) await _resetCorpusScanCursorForTests(engine);
      rmSync(rootTmp, { recursive: true, force: true });
    });

    function makeEnvFixture(name: string): {
      home: string;
      cfgDir: string;
      claudeProjects: string;
      corpusDir: string;
      dbPath: string;
      ipcCfg: IpcPathConfig;
      env: Record<string, string | undefined>;
    } {
      const base = join(rootTmp, name);
      const home = join(base, 'gbrain-home');
      const cfgDir = join(home, '.gbrain');
      const claudeProjects = join(base, 'claude-projects');
      const corpusDir = join(cfgDir, 'transcripts', 'corpus');
      const dbPath = join(base, 'pglite-db');
      mkdirSync(cfgDir, { recursive: true });
      mkdirSync(claudeProjects, { recursive: true });
      mkdirSync(corpusDir, { recursive: true });
      mkdirSync(dbPath, { recursive: true });
      const ipcCfg: IpcPathConfig = backend === 'pglite'
        ? { engine: 'pglite', database_path: dbPath }
        : { engine: 'postgres', database_url: pgUrl! };
      writeFileSync(join(cfgDir, 'config.json'), JSON.stringify({
        ...ipcCfg,
        dream: { synthesize: { session_corpus_dir: corpusDir } },
      }));
      return {
        home,
        cfgDir,
        claudeProjects,
        corpusDir,
        dbPath,
        ipcCfg,
        env: {
          GBRAIN_HOME: home,
          DATABASE_URL: backend === 'postgres' ? pgUrl : undefined,
          GBRAIN_DATABASE_URL: undefined,
          GBRAIN_SOURCE: undefined,
          GBRAIN_HOOKS: undefined,
          GBRAIN_SESSION_AGENT: undefined,
        },
      };
    }

    async function startServeForSource(
      ipcCfg: IpcPathConfig,
      boundSource: string,
      opts: { bindLegacy?: boolean } = {},
    ): Promise<{ socketPath: string; close: () => void }> {
      const secret = ensureIpcSecretForConfig(ipcCfg)!;
      const handler = makeContextPackIpcHandler(engine, boundSource, { ipcConfig: ipcCfg });
      const handlers = {
        resolve: async () => ({ text: '', pointers: [], mode: 'pointers' as const }),
        context_pack: handler,
        freeze_session_source: makeFreezeSessionSourceIpcHandler(engine, boundSource, { ipcConfig: ipcCfg }),
      };
      const servers: Array<{ close: () => void }> = [];
      const keyed = resolveSocketPathForConfig(ipcCfg, 'resolve', boundSource)!;
      const keyedServer = await startResolveIpcServer(keyed, handlers, { boundSourceId: boundSource, secret });
      if (!keyedServer) throw new Error(`failed to bind keyed IPC socket ${keyed}`);
      servers.push(keyedServer);
      const legacy = resolveSocketPathForConfig(ipcCfg)!;
      if (opts.bindLegacy !== false && legacy !== keyed) {
        const legacyServer = await startResolveIpcServer(legacy, handlers, { boundSourceId: boundSource, secret });
        if (!legacyServer) throw new Error(`failed to bind legacy IPC socket ${legacy}`);
        servers.push(legacyServer);
      }
      return {
        socketPath: keyed,
        close: () => {
          for (const s of servers) {
            try { s.close(); } catch { /* cleanup */ }
          }
        },
      };
    }

    test('SessionEnd-first row freezes through live serve IPC instead of staying corpus_source_unresolved', async () => {
      const f = makeEnvFixture('se-first');
      await engine.setConfig('dream.synthesize.session_corpus_dir', f.corpusDir);
      const workspace = join(rootTmp, 'unregistered-workspace');
      mkdirSync(workspace, { recursive: true });
      const transcript = join(f.claudeProjects, 'proj', 'sess-se-first.jsonl');
      mkdirSync(join(f.claudeProjects, 'proj'), { recursive: true });
      writeFileSync(transcript, jsonlTranscript([
        { user: 'Alice Example finalized the architecture plan for Acme Example.', assistant: 'Noted.' },
      ]));

      await withEnv(f.env, async () => {
        const serve = await startServeForSource(f.ipcCfg, 'work');
        try {
          const code = await runHook(['session-end'], {
            write: () => {},
            stdin: JSON.stringify({
              session_id: 'sess-se-first',
              transcript_path: transcript,
              cwd: workspace,
            }),
            cwd: workspace,
            transcriptRoot: f.claudeProjects,
            spawnPush: () => {},
            spawnBackupCheck: () => {},
          });
          expect(code).toBe(0);
        } finally {
          serve.close();
        }

        const spool = corpusSpoolDir(f.corpusDir);
        const rec = readSessionSource(spool, 'sess-se-first');
        expect(rec?.source_id).toBe('work');
        expect(rec?.tier).toBe('serve');
        expect(listCorpusSourceHolds(f.corpusDir, false).unresolved).toBe(0);

        const report = await runMaintenanceSweep(engine, {
          sourceId: 'default',
          capabilities: KEYED,
          batchLimit: 5,
        });
        expect(report.corpusIngested).toBe(1);
        expect(skipCount(report, 'corpus_source_unresolved')).toBe(0);
        const facts = await engine.executeRaw<{ source_id: string }>('SELECT source_id FROM facts');
        expect(facts.length).toBeGreaterThan(0);
        expect(facts.every(r => r.source_id === 'work')).toBe(true);
      });
    });

    test('[A6] resumed SessionEnd reuses existing unresolved basename and preserves single-file dedup', async () => {
      const f = makeEnvFixture('se-resume');
      await engine.setConfig('dream.synthesize.session_corpus_dir', f.corpusDir);
      const workspace = join(rootTmp, 'resume-workspace');
      mkdirSync(workspace, { recursive: true });
      const transcript = join(f.claudeProjects, 'proj', 'sess-resume-a6.jsonl');
      mkdirSync(join(f.claudeProjects, 'proj'), { recursive: true });
      writeFileSync(transcript, jsonlTranscript([
        { user: 'Turn one offline for Alice Example at Acme Example.', assistant: 'Saved turn one.' },
      ]));

      await withEnv(f.env, async () => {
        // Run 1: offline (no serve) -> writes .src-_unresolved.txt and keeps source_id: null
        const c1 = await runHook(['session-end'], {
          write: () => {},
          stdin: JSON.stringify({ session_id: 'sess-resume-a6', transcript_path: transcript, cwd: workspace }),
          cwd: workspace,
          transcriptRoot: f.claudeProjects,
          spawnPush: () => {},
          spawnBackupCheck: () => {},
        });
        expect(c1).toBe(0);
        const spool = corpusSpoolDir(f.corpusDir);
        expect(readSessionSource(spool, 'sess-resume-a6')?.source_id).toBeNull();

        // Run 2: serve online, transcript grew -> freezes to 'work' and overwrites the SAME file (no duplicate .src-work.txt)
        writeFileSync(transcript, jsonlTranscript([
          { user: 'Turn one offline for Alice Example at Acme Example.', assistant: 'Saved turn one.' },
          { user: 'Turn two online for Alice Example at Acme Example.', assistant: 'Saved turn two.' },
        ]));
        const serve = await startServeForSource(f.ipcCfg, 'work');
        try {
          const c2 = await runHook(['session-end'], {
            write: () => {},
            stdin: JSON.stringify({ session_id: 'sess-resume-a6', transcript_path: transcript, cwd: workspace }),
            cwd: workspace,
            transcriptRoot: f.claudeProjects,
            spawnPush: () => {},
            spawnBackupCheck: () => {},
          });
          expect(c2).toBe(0);
          // Run 3: already frozen to 'work', resumed again -> STILL reuses the single existing basename
          writeFileSync(transcript, jsonlTranscript([
            { user: 'Turn one offline for Alice Example at Acme Example.', assistant: 'Saved turn one.' },
            { user: 'Turn two online for Alice Example at Acme Example.', assistant: 'Saved turn two.' },
            { user: 'Turn three resumed for Alice Example at Acme Example.', assistant: 'Saved turn three.' },
          ]));
          const c3 = await runHook(['session-end'], {
            write: () => {},
            stdin: JSON.stringify({ session_id: 'sess-resume-a6', transcript_path: transcript, cwd: workspace }),
            cwd: workspace,
            transcriptRoot: f.claudeProjects,
            spawnPush: () => {},
            spawnBackupCheck: () => {},
          });
          expect(c3).toBe(0);
        } finally {
          serve.close();
        }

        const txtFiles = readdirSync(spool).filter(n => n.endsWith('.txt'));
        expect(txtFiles).toEqual([sessionCorpusFileName('sess-resume-a6', CORPUS_UNRESOLVED_STAMP)]);
        expect(readSessionSource(spool, 'sess-resume-a6')?.source_id).toBe('work');

        const report = await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, batchLimit: 5 });
        expect(report.corpusIngested).toBe(1);
        expect(llmCalls).toBe(1);
      });
    });

    test('Tier-4 active local_path wins over serve binding; archived-only local_path stays held (#7868)', async () => {
      const repoB = join(rootTmp, 'repo-client-b');
      const repoOld = join(rootTmp, 'repo-old-client');
      mkdirSync(join(repoB, 'sub'), { recursive: true });
      mkdirSync(repoOld, { recursive: true });
      await seedSources(engine, [
        { id: 'client-b', localPath: repoB, archived: false },
        { id: 'old-client', localPath: repoOld, archived: true },
      ]);

      const f = makeEnvFixture('tier4-vs-serve');
      await engine.setConfig('dream.synthesize.session_corpus_dir', f.corpusDir);
      const tActive = join(f.claudeProjects, 'proj', 'sess-tier4-active.jsonl');
      const tArchived = join(f.claudeProjects, 'proj', 'sess-tier4-archived.jsonl');
      mkdirSync(join(f.claudeProjects, 'proj'), { recursive: true });
      writeFileSync(tActive, jsonlTranscript([{ user: 'Client B note from Alice Example.', assistant: 'Noted.' }]));
      writeFileSync(tArchived, jsonlTranscript([{ user: 'Archived repo note from Alice Example.', assistant: 'Noted.' }]));

      await withEnv(f.env, async () => {
        const serve = await startServeForSource(f.ipcCfg, 'work');
        try {
          await runHook(['session-end'], {
            write: () => {},
            stdin: JSON.stringify({ session_id: 'sess-tier4-active', transcript_path: tActive, cwd: join(repoB, 'sub') }),
            cwd: join(repoB, 'sub'),
            transcriptRoot: f.claudeProjects,
            spawnPush: () => {},
            spawnBackupCheck: () => {},
          });
          await runHook(['session-end'], {
            write: () => {},
            stdin: JSON.stringify({ session_id: 'sess-tier4-archived', transcript_path: tArchived, cwd: repoOld }),
            cwd: repoOld,
            transcriptRoot: f.claudeProjects,
            spawnPush: () => {},
            spawnBackupCheck: () => {},
          });
        } finally {
          serve.close();
        }

        const spool = corpusSpoolDir(f.corpusDir);
        const recActive = readSessionSource(spool, 'sess-tier4-active');
        expect(recActive?.source_id).toBe('client-b');
        expect(recActive?.tier).toBe('engine');

        const recArchived = readSessionSource(spool, 'sess-tier4-archived');
        expect(recArchived?.source_id).toBeNull();
        expect(recArchived?.tier).toBeNull();
      });
    });

    test('empty bankOnly SessionEnd freeze does not mutate session_context_state, ignores unknown, and never falls back on DB error', async () => {
      const f = makeEnvFixture('freeze-invariants');
      await engine.setConfig('dream.synthesize.session_corpus_dir', f.corpusDir);
      const workspace = join(rootTmp, 'inv-workspace');
      mkdirSync(workspace, { recursive: true });
      await openSessionSource(f.corpusDir, 'sess-state-clean', { cwd: workspace, harness: 'claude-code' });
      await upsertSessionContextState(engine, 'work', null, 'sess-state-clean', {
        standingEntities: ['entity-1', 'entity-2', 'entity-3', 'entity-4', 'entity-5', 'entity-6', 'entity-7', 'entity-8', 'entity-9', 'entity-10'],
      });
      const before = await getSessionContextState(engine, 'work', null, 'sess-state-clean');

      const handler = makeContextPackIpcHandler(engine, 'work', { ipcConfig: f.ipcCfg });
      const res = await handler({ kind: 'context_pack', protocol: 2, secret: 'test-secret', sessionId: 'sess-state-clean', bankOnly: true, trigger: 'session-end' });
      expect(res?.text).toBe('');
      expect(readSessionSource(corpusSpoolDir(f.corpusDir), 'sess-state-clean')?.source_id).toBe('work');
      const after = await getSessionContextState(engine, 'work', null, 'sess-state-clean');
      expect(after?.standing_entities).toEqual(before?.standing_entities);

      // Replaying freeze from a different serve never overwrites an already-frozen record
      const defaultHandler = makeContextPackIpcHandler(engine, 'default', { ipcConfig: f.ipcCfg });
      await defaultHandler({ kind: 'context_pack', protocol: 2, secret: 'test-secret', sessionId: 'sess-state-clean', bankOnly: true, trigger: 'session-end' });
      expect(readSessionSource(corpusSpoolDir(f.corpusDir), 'sess-state-clean')?.source_id).toBe('work');

      // sessionId === 'unknown' is never frozen
      await openSessionSource(f.corpusDir, 'unknown', { cwd: workspace, harness: 'claude-code' });
      expect(await freezeSessionSourceFromServe(engine, f.corpusDir, 'unknown', 'work')).toBeNull();
      expect(readSessionSource(corpusSpoolDir(f.corpusDir), 'unknown')?.source_id).toBeNull();

      // DB failure during Tier-4 lookup never silently falls through to serveSource
      await openSessionSource(f.corpusDir, 'sess-db-err', { cwd: workspace, harness: 'claude-code' });
      const failingEngine = Object.create(engine) as BrainEngine;
      failingEngine.executeRaw = async () => { throw new Error('simulated_db_failure'); };
      await expect(freezeSessionSourceFromServe(failingEngine, f.corpusDir, 'sess-db-err', 'work')).rejects.toThrow('simulated_db_failure');
      expect(readSessionSource(corpusSpoolDir(f.corpusDir), 'sess-db-err')?.source_id).toBeNull();
    });

    test('offline SessionEnd keeps heartbeat ok and leaves legitimate hold intact', async () => {
      const f = makeEnvFixture('se-offline');
      await engine.setConfig('dream.synthesize.session_corpus_dir', f.corpusDir);
      const workspace = join(rootTmp, 'offline-workspace');
      mkdirSync(workspace, { recursive: true });
      const transcript = join(f.claudeProjects, 'proj', 'sess-offline.jsonl');
      mkdirSync(join(f.claudeProjects, 'proj'), { recursive: true });
      writeFileSync(transcript, jsonlTranscript([{ user: 'Offline Alice Example note.', assistant: 'Saved.' }]));

      await withEnv(f.env, async () => {
        const code = await runHook(['session-end'], {
          write: () => {},
          stdin: JSON.stringify({ session_id: 'sess-offline', transcript_path: transcript, cwd: workspace }),
          cwd: workspace,
          transcriptRoot: f.claudeProjects,
          spawnPush: () => {},
          spawnBackupCheck: () => {},
        });
        expect(code).toBe(0);
        const hb = readFileSync(await heartbeatPath(), 'utf8').trim().split('\n').pop()!;
        expect(JSON.parse(hb).outcome).toBe('ok');
        expect(readSessionSource(corpusSpoolDir(f.corpusDir), 'sess-offline')?.source_id).toBeNull();
      });
    });

    test('held files across all hold classes never starve healthy spool or legacy files out of batchLimit', async () => {
      const archivedPath = join(rootTmp, 'archived-src');
      mkdirSync(archivedPath, { recursive: true });
      await seedSources(engine, [
        { id: 'archived-src', localPath: archivedPath, archived: true },
        { id: 'recreated-src', archived: false },
      ]);

      const corpusDir = join(rootTmp, 'starvation-corpus');
      const spool = ensureCorpusSpoolDir(corpusDir);
      await engine.setConfig('dream.synthesize.session_corpus_dir', corpusDir);

      // Lexicographically earlier held files covering every CorpusSourceHold reason:
      // 1-2. corpus_source_unresolved
      for (let i = 0; i < 2; i++) {
        const sid = `aaa-01-unresolved-${i}`;
        await openSessionSource(corpusDir, sid, { cwd: null, harness: 'claude-code' });
        writeFileSync(join(spool, sessionCorpusFileName(sid, CORPUS_UNRESOLVED_STAMP)), corpusTurnText(sid));
      }
      // 3. corpus_source_missing
      writeFileSync(join(spool, sessionCorpusFileName('aaa-02-missing', 'nonexistent-src')), corpusTurnText('missing'));
      // 4. corpus_source_archived
      writeFileSync(join(spool, sessionCorpusFileName('aaa-03-archived', 'archived-src')), corpusTurnText('archived'));
      // 5. corpus_source_incarnation_changed (bound to stale incarnation)
      freezeSessionSource(corpusDir, 'aaa-04-incarnation', 'recreated-src', 'serve');
      const incRecPath = join(spool, 'aaa-04-incarnation.source.json');
      const incRec = JSON.parse(readFileSync(incRecPath, 'utf8'));
      incRec.source_incarnation = 'stale-incarnation-000';
      writeFileSync(incRecPath, JSON.stringify(incRec) + '\n');
      writeFileSync(join(spool, sessionCorpusFileName('aaa-04-incarnation', 'recreated-src')), corpusTurnText('incarnation'));
      // 6. corpus_stamp_missing
      writeFileSync(join(spool, 'aaa-05-unstamped-in-spool.txt'), corpusTurnText('stamp-missing'));
      // 7. legacy unstamped
      writeFileSync(join(corpusDir, 'aaa-06-legacy-unstamped.txt'), corpusTurnText('legacy-unstamped'));

      // 4 healthy spool files + 1 healthy legacy file with a frozen session record behind the held prefix
      for (let i = 0; i < 4; i++) {
        const sid = `zzz-healthy-spool-${i}`;
        freezeSessionSource(corpusDir, sid, 'work', 'serve');
        writeFileSync(join(spool, sessionCorpusFileName(sid, 'work')), corpusTurnText(sid));
      }
      freezeSessionSource(corpusDir, 'zzz-healthy-legacy', 'work', 'serve');
      writeFileSync(join(corpusDir, 'zzz-healthy-legacy.txt'), corpusTurnText('legacy-healthy'));

      // Pass 1: batchLimit=5 drains ALL 5 healthy files despite 7 held files ahead of them
      const r1 = await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, batchLimit: 5 });
      expect(r1.corpusIngested).toBe(5);
      expect(skipCount(r1, 'corpus_source_unresolved')).toBe(2);
      expect(skipCount(r1, 'corpus_source_missing')).toBe(1);
      expect(skipCount(r1, 'corpus_source_archived')).toBe(1);
      expect(skipCount(r1, 'corpus_source_incarnation_changed')).toBe(1);
      expect(skipCount(r1, 'corpus_stamp_missing')).toBe(1);
      expect(skipCount(r1, 'corpus_legacy_unstamped')).toBe(1);

      // Held files stayed untouched (no .ingested sidecar)
      expect(existsSync(join(spool, sessionCorpusFileName('aaa-01-unresolved-0', CORPUS_UNRESOLVED_STAMP) + CORPUS_INGESTED_SUFFIX))).toBe(false);
      expect(existsSync(join(corpusDir, 'aaa-06-legacy-unstamped.txt' + CORPUS_INGESTED_SUFFIX))).toBe(false);

      // Pass 2 (replay / idempotency): 0 re-extractions, all 5 healthy files already_ingested, holds still intact
      const callsBefore = llmCalls;
      const r2 = await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, batchLimit: 5 });
      expect(r2.corpusIngested).toBe(0);
      expect(llmCalls).toBe(callsBefore);
      expect(skipCount(r2, 'already_ingested')).toBe(5);
      expect(skipCount(r2, 'corpus_source_unresolved')).toBe(2);
      expect(skipCount(r2, 'corpus_legacy_unstamped')).toBe(1);
    });

    test('#6091 capture-off retires held-only corpus files (keyed and keyless), and dream_output retires without starving healthy files', async () => {
      const f = makeEnvFixture('held-retire');
      const spool = ensureCorpusSpoolDir(f.corpusDir);
      await engine.setConfig('dream.synthesize.session_corpus_dir', f.corpusDir);

      // Dream output in legacy dir (unstamped -> classified as held) ahead of a healthy legacy file
      const dreamFile = join(f.corpusDir, 'aaa-dream-note.txt');
      writeFileSync(dreamFile, '---\ntitle: Dream Note\ndream_generated: true\n---\nGenerated summary.\n');
      freezeSessionSource(f.corpusDir, 'zzz-healthy-legacy', 'work', 'serve');
      writeFileSync(join(f.corpusDir, 'zzz-healthy-legacy.txt'), corpusTurnText('healthy-legacy'));

      await withEnv(f.env, async () => {
        const rDream = await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, batchLimit: 1 });
        expect(rDream.corpusIngested).toBe(1);
        expect(skipCount(rDream, 'dream_output')).toBe(1);
        expect(existsSync(dreamFile + CORPUS_INGESTED_SUFFIX)).toBe(true);

        // Now ONLY held unresolved files remain, and capture is explicitly turned OFF (#6091)
        const sidKeyless = 'held-off-keyless';
        await openSessionSource(f.corpusDir, sidKeyless, { cwd: null, harness: 'claude-code' });
        const fileKeyless = join(spool, sessionCorpusFileName(sidKeyless, CORPUS_UNRESOLVED_STAMP));
        writeFileSync(fileKeyless, corpusTurnText(sidKeyless));

        await engine.setConfig('memory.auto_writeback', 'off');
        writeFileSync(join(f.cfgDir, 'config.json'), JSON.stringify({
          ...f.ipcCfg,
          memory: { auto_writeback: 'off' },
          dream: { synthesize: { session_corpus_dir: f.corpusDir } },
        }));

        const rOffKeyless = await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYLESS, batchLimit: 5 });
        expect(skipCount(rOffKeyless, 'writeback_off')).toBe(1);
        expect(existsSync(fileKeyless + CORPUS_INGESTED_SUFFIX)).toBe(true);

        const sidKeyed = 'held-off-keyed';
        await openSessionSource(f.corpusDir, sidKeyed, { cwd: null, harness: 'claude-code' });
        const fileKeyed = join(spool, sessionCorpusFileName(sidKeyed, CORPUS_UNRESOLVED_STAMP));
        writeFileSync(fileKeyed, corpusTurnText(sidKeyed));

        const rOffKeyed = await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, batchLimit: 5 });
        expect(skipCount(rOffKeyed, 'writeback_off')).toBe(1);
        expect(existsSync(fileKeyed + CORPUS_INGESTED_SUFFIX)).toBe(true);
      });
    });

    test('#7850 read-only precheck and budget_exhausted:corpus count only extractable candidates', async () => {
      const repoB = join(rootTmp, 'repo-budget-b');
      mkdirSync(repoB, { recursive: true });
      await seedSources(engine, [{ id: 'client-b', localPath: repoB, archived: false }]);

      const corpusDir = join(rootTmp, 'budget-corpus');
      const spool = ensureCorpusSpoolDir(corpusDir);
      await engine.setConfig('dream.synthesize.session_corpus_dir', corpusDir);

      // 4 held unresolved files (no cwd)
      for (let i = 0; i < 4; i++) {
        const sid = `aaa-held-${i}`;
        await openSessionSource(corpusDir, sid, { cwd: null, harness: 'claude-code' });
        writeFileSync(join(spool, sessionCorpusFileName(sid, CORPUS_UNRESOLVED_STAMP)), corpusTurnText(sid));
      }
      // 2 extractable candidates: first stamped 'work', second deferred Tier-4 under repoB
      freezeSessionSource(corpusDir, 'mmm-first-healthy', 'work', 'serve');
      writeFileSync(join(spool, sessionCorpusFileName('mmm-first-healthy', 'work')), corpusTurnText('first'));
      await openSessionSource(corpusDir, 'zzz-deferred-tier4', { cwd: repoB, harness: 'claude-code' });
      writeFileSync(join(spool, sessionCorpusFileName('zzz-deferred-tier4', CORPUS_UNRESOLVED_STAMP)), corpusTurnText('second'));

      // Advance clock past budget right after the 1st LLM call finishes
      let t = 1_000;
      __setChatTransportForTests(async (): Promise<ChatResult> => {
        llmCalls += 1;
        t += 50_000;
        return chatResult();
      });

      const report = await runMaintenanceSweep(engine, {
        sourceId: 'default',
        capabilities: KEYED,
        batchLimit: 5,
        budgetMs: 5_000,
        now: () => t,
      });
      expect(report.corpusIngested).toBe(1);
      // Only the 1 unstarted extractable candidate counts as budget_exhausted:corpus (NOT the 4 held files!)
      expect(skipCount(report, 'budget_exhausted:corpus')).toBe(1);
      expect(skipCount(report, 'corpus_source_unresolved')).toBe(4);
      // #7850: precheck stayed read-only so the unreached Tier-4 session was NOT frozen yet
      expect(readSessionSource(spool, 'zzz-deferred-tier4')?.source_id).toBeNull();
    });

    test('mid-scan overBudget advances scan cursor so a huge held prefix cannot wedge healthy files across ticks', async () => {
      const corpusDir = join(rootTmp, 'cursor-corpus');
      const spool = ensureCorpusSpoolDir(corpusDir);
      await engine.setConfig('dream.synthesize.session_corpus_dir', corpusDir);

      for (let i = 0; i < 8; i++) {
        const sid = `aaa-prefix-${String(i).padStart(2, '0')}`;
        await openSessionSource(corpusDir, sid, { cwd: null, harness: 'claude-code' });
        writeFileSync(join(spool, sessionCorpusFileName(sid, CORPUS_UNRESOLVED_STAMP)), corpusTurnText(sid));
      }
      freezeSessionSource(corpusDir, 'zzz-tail-healthy', 'work', 'serve');
      writeFileSync(join(spool, sessionCorpusFileName('zzz-tail-healthy', 'work')), corpusTurnText('tail-healthy'));

      // Every tick exhausts budget after ~5 checks inside Pass 3 (fewer than the 8 held files,
      // enough to extract zzz-tail-healthy once the cursor advances to it). Without a scan cursor
      // each tick would re-scan aaa-prefix-00..04 forever; with the cursor, ticks reach zzz-tail-healthy.
      const runShortBudgetTick = async () => {
        let clockReads = 0;
        return runMaintenanceSweep(engine, {
          sourceId: 'default',
          capabilities: KEYED,
          batchLimit: 1,
          budgetMs: 100,
          now: () => (++clockReads > 11 ? 10_000 : 0),
        });
      };

      const r1 = await runShortBudgetTick();
      expect(r1.corpusIngested).toBe(0);
      expect(skipCount(r1, 'corpus_source_unresolved')).toBeGreaterThan(0);
      expect(skipCount(r1, 'corpus_source_unresolved')).toBeLessThan(8);

      let ingested = 0;
      for (let tick = 0; tick < 5 && ingested === 0; tick++) {
        const r = await runShortBudgetTick();
        ingested += r.corpusIngested;
      }
      expect(ingested).toBe(1);
    });

    test('default batchLimit drains one healthy file among many holds (prefix wrap AND held tail) without starving extraction', async () => {
      // Layout A: 8 held files before 1 healthy file with DEFAULT batchLimit (20) and tight 5-check budget.
      const corpusA = join(rootTmp, 'cursor-default-batch-prefix');
      const spoolA = ensureCorpusSpoolDir(corpusA);
      await engine.setConfig('dream.synthesize.session_corpus_dir', corpusA);

      for (let i = 0; i < 8; i++) {
        const sid = `aaa-hold-${String(i).padStart(2, '0')}`;
        await openSessionSource(corpusA, sid, { cwd: null, harness: 'claude-code' });
        writeFileSync(join(spoolA, sessionCorpusFileName(sid, CORPUS_UNRESOLVED_STAMP)), corpusTurnText(sid));
      }
      freezeSessionSource(corpusA, 'zzz-healthy', 'work', 'serve');
      writeFileSync(join(spoolA, sessionCorpusFileName('zzz-healthy', 'work')), corpusTurnText('healthy-default-batch'));

      let ingestedA = 0;
      for (let tick = 0; tick < 8 && ingestedA === 0; tick++) {
        let clockReads = 0;
        const r = await runMaintenanceSweep(engine, {
          sourceId: 'default',
          capabilities: KEYED,
          budgetMs: 100,
          now: () => (++clockReads > 11 ? 10_000 : 0),
        });
        ingestedA += r.corpusIngested;
      }
      expect(ingestedA).toBe(1);

      // Layout B: 1 healthy file FOLLOWED BY 8 held files (huge held tail, no wrap) with default batchLimit (20).
      const corpusB = join(rootTmp, 'cursor-default-batch-tail');
      const spoolB = ensureCorpusSpoolDir(corpusB);
      await engine.setConfig('dream.synthesize.session_corpus_dir', corpusB);
      await _resetCorpusScanCursorForTests(engine);

      freezeSessionSource(corpusB, 'aaa-healthy-first', 'work', 'serve');
      writeFileSync(join(spoolB, sessionCorpusFileName('aaa-healthy-first', 'work')), corpusTurnText('healthy-before-tail'));
      for (let i = 0; i < 8; i++) {
        const sid = `zzz-hold-${String(i).padStart(2, '0')}`;
        await openSessionSource(corpusB, sid, { cwd: null, harness: 'claude-code' });
        writeFileSync(join(spoolB, sessionCorpusFileName(sid, CORPUS_UNRESOLVED_STAMP)), corpusTurnText(sid));
      }

      let ingestedB = 0;
      for (let tick = 0; tick < 6 && ingestedB === 0; tick++) {
        let clockReads = 0;
        const r = await runMaintenanceSweep(engine, {
          sourceId: 'default',
          capabilities: KEYED,
          budgetMs: 100,
          now: () => (++clockReads > 11 ? 10_000 : 0),
        });
        ingestedB += r.corpusIngested;
      }
      expect(ingestedB).toBe(1);

      // Layout C: real linear clock where scan budget stops at 50% of remaining time so capture-off retirement still runs!
      const fOff = makeEnvFixture('cursor-capture-off-budget');
      const spoolC = ensureCorpusSpoolDir(fOff.corpusDir);
      await engine.setConfig('dream.synthesize.session_corpus_dir', fOff.corpusDir);
      await engine.setConfig('memory.auto_writeback', 'off');
      writeFileSync(join(fOff.cfgDir, 'config.json'), JSON.stringify({
        ...fOff.ipcCfg,
        memory: { auto_writeback: 'off' },
        dream: { synthesize: { session_corpus_dir: fOff.corpusDir } },
      }));
      await _resetCorpusScanCursorForTests(engine);
      try {
        for (let i = 0; i < 8; i++) {
          const sid = `aaa-off-${String(i).padStart(2, '0')}`;
          await openSessionSource(fOff.corpusDir, sid, { cwd: null, harness: 'claude-code' });
          writeFileSync(join(spoolC, sessionCorpusFileName(sid, CORPUS_UNRESOLVED_STAMP)), corpusTurnText(sid));
        }
        await withEnv(fOff.env, async () => {
          let linearMs = 0;
          const rOff = await runMaintenanceSweep(engine, {
            sourceId: 'default',
            capabilities: KEYED,
            budgetMs: 100,
            now: () => (linearMs += 10),
          });
          expect(skipCount(rOff, 'writeback_off')).toBeGreaterThan(0);
        });
      } finally {
        await engine.executeRaw("DELETE FROM config WHERE key = 'memory.auto_writeback'");
      }
    });

    test('single default-bound serve keeps serving unpinned SessionStart + UserPromptSubmit inside a registered local_path repo without source_mismatch', async () => {
      const repoWork = join(rootTmp, 'single-serve-work');
      mkdirSync(repoWork, { recursive: true });
      await seedSources(engine, [{ id: 'work', localPath: repoWork, archived: false }]);
      const f = makeEnvFixture('single-serve-live');
      await engine.setConfig('dream.synthesize.session_corpus_dir', f.corpusDir);

      // Unpinned SessionStart (no GBRAIN_SOURCE, no .gbrain-source) in registered repo 'work'
      // with only a 'default'-bound serve running must NOT freeze to 'work' + break subsequent turns.
      await openSessionSource(f.corpusDir, 'sess-live-default', { cwd: repoWork, harness: 'claude-code' });
      await withEnv(f.env, async () => {
        const serve = await startServeForSource(f.ipcCfg, 'default', { bindLegacy: true });
        try {
          const secret = ensureIpcSecretForConfig(f.ipcCfg)!;
          const resp1 = await requestContextPack(serve.socketPath, {
            secret,
            sessionId: 'sess-live-default',
            trigger: 'session-start',
            entities: ['people/alice-example'],
          }, { timeoutMs: 1500 });
          expect(typeof resp1 === 'object' && resp1 !== null && 'ok' in resp1 && resp1.ok).toBe(true);
          const rec = readSessionSource(corpusSpoolDir(f.corpusDir), 'sess-live-default');
          expect(rec?.source_id).toBe('default');
          expect(rec?.source_incarnation).toBeTruthy();

          // Subsequent hook request using the frozen session record ('default') succeeds with zero source_mismatch
          const resp2 = await requestContextPack(serve.socketPath, {
            secret,
            sessionId: 'sess-live-default',
            sourceId: rec!.source_id!,
            trigger: 'session-start:resume',
            entities: ['people/alice-example'],
          }, { timeoutMs: 1500 });
          expect(typeof resp2 === 'object' && resp2 !== null && 'ok' in resp2 && resp2.ok).toBe(true);
        } finally {
          serve.close();
        }
      });
    });

    test('version skew: SessionEnd against a pre-upgrade v2 serve without freeze_session_source leaves registered repo B unresolved for sweep', async () => {
      const repoB = join(rootTmp, 'legacy-skew-repo-b');
      mkdirSync(repoB, { recursive: true });
      await seedSources(engine, [{ id: 'work', localPath: repoB, archived: false }]);
      const f = makeEnvFixture('legacy-skew');
      await engine.setConfig('dream.synthesize.session_corpus_dir', f.corpusDir);

      // Simulated pre-upgrade v2 serve: has context_pack (which blindly freezes to 'default'), NO freeze_session_source handler!
      const secret = ensureIpcSecretForConfig(f.ipcCfg)!;
      const legacySock = resolveSocketPathForConfig(f.ipcCfg)!;
      const keyedSock = resolveSocketPathForConfig(f.ipcCfg, 'resolve', 'default')!;
      const legacyHandlers = {
        resolve: async () => ({ text: '', pointers: [], mode: 'pointers' as const }),
        context_pack: async (req: { sessionId?: string }) => {
          if (req.sessionId) freezeSessionSource(f.corpusDir, req.sessionId, 'default', 'serve');
          return { text: '', pointers: [], factsCount: 0, mode: 'pack' as const };
        },
      };
      const servers: Array<{ close: () => void }> = [];
      const s1 = await startResolveIpcServer(keyedSock, legacyHandlers, { boundSourceId: 'default', secret });
      if (s1) servers.push(s1);
      if (legacySock !== keyedSock) {
        const s2 = await startResolveIpcServer(legacySock, legacyHandlers, { boundSourceId: 'default', secret });
        if (s2) servers.push(s2);
      }
      try {
        const tPath = join(f.claudeProjects, 'proj', 'sess-legacy-skew.jsonl');
        mkdirSync(join(f.claudeProjects, 'proj'), { recursive: true });
        writeFileSync(tPath, jsonlTranscript([{ user: 'Alice Example updated repo B architecture.', assistant: 'Saved.' }]));
        await withEnv(f.env, async () => {
          await runHook(['session-end'], {
            write: () => {},
            stdin: JSON.stringify({ session_id: 'sess-legacy-skew', transcript_path: tPath, cwd: repoB }),
            cwd: repoB,
            transcriptRoot: f.claudeProjects,
            spawnPush: () => {},
            spawnBackupCheck: () => {},
          });
        });
        // Legacy serve rejected unknown_kind:freeze_session_source WITHOUT freezing to 'default'!
        expect(readSessionSource(corpusSpoolDir(f.corpusDir), 'sess-legacy-skew')?.source_id).toBeNull();

        // Next sweep resolves via Tier-4 local_path to 'work' (never misattributed to 'default')!
        const report = await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, batchLimit: 20 });
        expect(report.corpusIngested).toBe(1);
        expect(readSessionSource(corpusSpoolDir(f.corpusDir), 'sess-legacy-skew')?.source_id).toBe('work');
      } finally {
        for (const s of servers) { try { s.close(); } catch { /* cleanup */ } }
      }
    });

    test('pre-upgrade two-file session keeps using existing stamped file so turns retired under writeback off are never revived', async () => {
      const f = makeEnvFixture('two-file-off-upgrade');
      await engine.setConfig('dream.synthesize.session_corpus_dir', f.corpusDir);
      const spool = ensureCorpusSpoolDir(f.corpusDir);

      // Pre-upgrade state: BOTH an older unresolved file AND a newer stamped file exist on disk,
      // and turn 1 was captured under memory.auto_writeback = off (its capture-off sidecar lives beside the stamped file).
      const sid = 'sess-two-file-off';
      freezeSessionSource(f.corpusDir, sid, 'work', 'serve');
      const unresolvedPath = join(spool, sessionCorpusFileName(sid, CORPUS_UNRESOLVED_STAMP));
      const stampedPath = join(spool, sessionCorpusFileName(sid, 'work'));
      writeFileSync(unresolvedPath, corpusTurnText('old-turn-0'));
      writeFileSync(unresolvedPath + CORPUS_INGESTED_SUFFIX, JSON.stringify({ ingested_at: new Date().toISOString() }) + '\n');

      const tPath = join(f.claudeProjects, 'proj', sid + '.jsonl');
      mkdirSync(join(f.claudeProjects, 'proj'), { recursive: true });
      const offTurn = { user: 'CONFIDENTIAL OFF TURN DO NOT EXTRACT', assistant: 'Understood.' };
      writeFileSync(tPath, jsonlTranscript([offTurn]));

      await engine.setConfig('memory.auto_writeback', 'off');
      writeFileSync(join(f.cfgDir, 'config.json'), JSON.stringify({
        ...f.ipcCfg,
        memory: { auto_writeback: 'off' },
        dream: { synthesize: { session_corpus_dir: f.corpusDir } },
      }));
      try {
        writeFileSync(stampedPath, '[user]\n' + offTurn.user + '\n\n[assistant]\n' + offTurn.assistant + '\n');
        await withEnv(f.env, async () => {
          const rOff = await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, batchLimit: 20 });
          expect(skipCount(rOff, 'writeback_off')).toBeGreaterThanOrEqual(1);
        });

        await engine.unsetConfig('memory.auto_writeback');
        writeFileSync(join(f.cfgDir, 'config.json'), JSON.stringify({
          ...f.ipcCfg,
          dream: { synthesize: { session_corpus_dir: f.corpusDir } },
        }));
        const onTurn = { user: 'Alice Example shipped the Q4 milestone for Acme Example.', assistant: 'Great.' };
        writeFileSync(tPath, jsonlTranscript([offTurn, onTurn]));

        const extractedTexts: string[] = [];
        __setChatTransportForTests(async (req): Promise<ChatResult> => {
          llmCalls += 1;
          extractedTexts.push(JSON.stringify(req.messages));
          return chatResult();
        });

        await withEnv(f.env, async () => {
          await runHook(['session-end'], {
            write: () => {},
            stdin: JSON.stringify({ session_id: sid, transcript_path: tPath, cwd: rootTmp }),
            cwd: rootTmp,
            transcriptRoot: f.claudeProjects,
            spawnPush: () => {},
            spawnBackupCheck: () => {},
          });
          expect(readFileSync(stampedPath, 'utf8')).toContain('Q4 milestone');
          expect(readFileSync(unresolvedPath, 'utf8')).not.toContain('Q4 milestone');

          const rOn = await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, batchLimit: 20 });
          expect(rOn.corpusIngested).toBe(1);
          expect(extractedTexts.join('\n')).toContain('Q4 milestone');
          expect(extractedTexts.join('\n')).not.toContain('CONFIDENTIAL OFF TURN');
        });
      } finally {
        await engine.unsetConfig('memory.auto_writeback');
      }
    });

    test('standalone sweep --once advances persisted scan cursor across fresh engine instances and unsets it once drained', async () => {
      const corpusDir = join(rootTmp, 'persisted-cursor-corpus');
      const spool = ensureCorpusSpoolDir(corpusDir);
      await engine.setConfig('dream.synthesize.session_corpus_dir', corpusDir);

      for (let i = 0; i < 8; i++) {
        const sid = 'aaa-persist-' + String(i).padStart(2, '0');
        await openSessionSource(corpusDir, sid, { cwd: null, harness: 'claude-code' });
        writeFileSync(join(spool, sessionCorpusFileName(sid, CORPUS_UNRESOLVED_STAMP)), corpusTurnText(sid));
      }
      freezeSessionSource(corpusDir, 'zzz-persist-healthy', 'work', 'serve');
      writeFileSync(join(spool, sessionCorpusFileName('zzz-persist-healthy', 'work')), corpusTurnText('persist-healthy'));

      // Reset in-memory cursor before EVERY tick (simulating a brand-new standalone sweep --once process each time)
      let ingested = 0;
      let sawPersistedHint = false;
      for (let tick = 0; tick < 8 && ingested === 0; tick++) {
        corpusScanCursorFor(engine).clear();
        let clockReads = 0;
        const r = await runMaintenanceSweep(engine, {
          sourceId: 'default',
          capabilities: KEYED,
          budgetMs: 100,
          now: () => (++clockReads > 11 ? 10_000 : 0),
        });
        if (existsSync(cursorPath(spool))) sawPersistedHint = true;
        expect(await engine.getConfig('sweep.corpus_scan_cursor')).toBeNull();
        ingested += r.corpusIngested;
      }
      expect(sawPersistedHint).toBe(true);
      expect(ingested).toBe(1);

      corpusScanCursorFor(engine).clear();
      await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, budgetMs: 5000 });
      expect(existsSync(cursorPath(spool))).toBe(false);
      expect(await engine.getConfig('sweep.corpus_scan_cursor')).toBeNull();
    });

    test('cursor hints are private per directory, contain only a basename, and reset removes both', async () => {
      const f = makeEnvFixture('cursor-hints');
      await withEnv(f.env, async () => {
        const bases = [f.corpusDir, corpusSpoolDir(f.corpusDir)];
        await Promise.all(bases.map((base, i) => markCorpusCursorYieldFirst(engine, base, `${i}.txt`)));
        expect(statSync(join(f.cfgDir, 'run')).mode & 0o777).toBe(0o700);
        for (const [i, base] of bases.entries()) {
          const file = cursorPath(base);
          expect(statSync(file).mode & 0o777).toBe(0o600);
          expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ version: 1, after: `${i}.txt`, yieldFirst: true });
        }
        await _resetCorpusScanCursorForTests(engine);
        expect(bases.some(base => existsSync(cursorPath(base)))).toBe(false);
      });
    });

    test('missing, empty and finished-only directories do not initialize a classifier', async () => {
      const dir = join(rootTmp, 'empty');
      let calls = 0;
      const collect = () => collectCorpusPassCandidates(engine, {
        dir, spoolDir: corpusSpoolDir(dir), spoolSubdir: CORPUS_SPOOL_SUBDIR, batchLimit: 2,
        overBudget: () => false, scanOverBudget: () => false, parkedAt: 0, fingerprint: null, skip: () => {},
        createCorpusSourceClassifier: async () => { calls++; return async () => null; },
      });
      await collect();
      const spool = ensureCorpusSpoolDir(dir);
      await collect();
      const done = join(spool, 'a.txt');
      writeFileSync(done, 'done');
      writeFileSync(done + CORPUS_INGESTED_SUFFIX, '{}');
      await collect();
      expect(calls).toBe(0);
      writeFileSync(join(spool, 'b.txt'), 'pending');
      writeFileSync(join(dir, 'c.txt'), 'pending');
      await collect();
      expect(calls).toBe(1);
    });

    test('a malformed cwd cannot erase the incarnation on a stamped session', async () => {
      const spool = ensureCorpusSpoolDir(rootTmp);
      const record = freezeSessionSource(rootTmp, 'bound', 'work', 'serve', { sourceIncarnation: 'previous' });
      writeFileSync(join(spool, sessionSourceFileName('bound')), JSON.stringify({ ...record, cwd: 42 }));
      const result = await resolveCorpusFileSource(engine, rootTmp, sessionCorpusFileName('bound', 'work'), 'spool');
      expect(result).toEqual({ ok: false, reason: 'corpus_source_incarnation_changed' });
      expect(readSessionSource(spool, 'bound')?.cwd).toBeNull();
    });

    test('a corrupt source record holds a stamped file while an absent record still allows it', async () => {
      const spool = ensureCorpusSpoolDir(rootTmp);
      const name = sessionCorpusFileName('corrupt', 'work');
      expect((await resolveCorpusFileSource(engine, rootTmp, name, 'spool')).ok).toBe(true);
      writeFileSync(join(spool, sessionSourceFileName('corrupt')), '{');
      expect(await resolveCorpusFileSource(engine, rootTmp, name, 'spool')).toEqual({ ok: false, reason: 'corpus_source_unresolved' });
      expect(await (await createCorpusSourceClassifier(engine, rootTmp))(name, 'spool')).toBe('corpus_source_unresolved');
    });

    test('damaged progress cannot override a registered cwd or hold a re-playable window as changed', async () => {
      const spool = ensureCorpusSpoolDir(rootTmp);
      await seedSources(engine, [{ id: 'work', localPath: rootTmp }]);
      await openSessionSource(rootTmp, 'damaged', { cwd: rootTmp, harness: 'claude-code' });
      const [source] = await engine.executeRaw("SELECT id, incarnation::text FROM sources WHERE id = 'default'");
      const name = sessionCorpusFileName('damaged', CORPUS_UNRESOLVED_STAMP);
      writeFileSync(join(spool, name + CORPUS_PROGRESS_SUFFIX), JSON.stringify({ version: 1, source }));
      const result = await freezeSessionSourceFromServe(engine, rootTmp, 'damaged', 'default');
      expect(result?.source_id).toBeNull();
      expect(await (await createCorpusSourceClassifier(engine, rootTmp))(name, 'spool')).toBeNull();
      expect(await resolveCorpusFileSource(engine, rootTmp, name, 'spool')).toMatchObject({ ok: true, sourceId: 'work' });
    });

    for (const conflict of [false, true]) {
      test(`serve freeze honors prior segment progress and holds conflicting writeback evidence (conflict=${conflict})`, async () => {
        const spool = ensureCorpusSpoolDir(rootTmp);
        const sid = 'prior-segment';
        await openSessionSource(rootTmp, sid, { cwd: null, harness: 'claude-code' });
        const rows = await engine.executeRaw("SELECT id, incarnation::text FROM sources ORDER BY id");
        const progress = (source: unknown) => JSON.stringify({
          version: 1, generation: 1, turns: [], continuation: null, finished: null, windows_done: 1,
          totals: { inserted: 0, duplicate: 0 }, entity_slugs: [], source,
        });
        const seg = segmentFileName(sid, 'a'.repeat(24), CORPUS_UNRESOLVED_STAMP);
        writeFileSync(join(spool, seg + CORPUS_PROGRESS_SUFFIX), progress(rows[0]));
        const wb = wbFileName(sid, 'b'.repeat(24), CORPUS_UNRESOLVED_STAMP);
        writeFileSync(join(spool, wb + CORPUS_PROGRESS_SUFFIX), progress(conflict ? rows[1] : null));
        const result = await freezeSessionSourceFromServe(engine, rootTmp, sid, 'work');
        expect(result?.source_id).toBe(conflict ? null : 'default');
      });
    }

    test('a normal transcript replacing dream output before the claim stays held', async () => {
      const name = 'held.txt';
      const file = join(rootTmp, name);
      writeFileSync(file, 'dream');
      const reasons: string[] = [];
      await handleHeldCorpusFiles(engine, [{ base: rootTmp, name, reason: 'corpus_source_unresolved' }], {
        claimSuffix: '.in-progress', ingestedSuffix: CORPUS_INGESTED_SUFFIX,
        acquireCorpusClaim: async () => { writeFileSync(file, corpusTurnText('replacement')); return true; },
        writeCorpusSkipSidecar: async (full, reason) => writeFileSync(full + CORPUS_INGESTED_SUFFIX, reason),
        gate: await resolveCaptureGate(engine), overBudget: () => false, selfProjectDirs: [],
        applyCaptureGate, captureLaneForFile, isDreamOutput: text => text === 'dream',
        isClaudeCliSelfSessionId: () => false, corpusFileSessionId, corpusFileCompletion, corpusFileFinished,
        selfCaptureSidecarJson, skip: reason => reasons.push(reason),
      });
      expect(readFileSync(file, 'utf8')).toBe(corpusTurnText('replacement'));
      expect(reasons).toEqual(['corpus_source_unresolved']);
      expect(existsSync(file + CORPUS_INGESTED_SUFFIX)).toBe(false);
    });

    test('completed files count against the scan budget and advance the resume point', async () => {
      const names = ['a.txt', 'b.txt', 'c.txt'];
      for (const name of names.slice(0, 2)) {
        writeFileSync(join(rootTmp, name), 'done');
        writeFileSync(join(rootTmp, name + CORPUS_INGESTED_SUFFIX), '{}');
      }
      const entries = new Set(readdirSync(rootTmp));
      const first = await selectCorpusCandidates(rootTmp, names, entries, 1, () => true, undefined, () => null);
      expect(first).toMatchObject({ alreadyIngested: 1, resumeAfter: names[0], candidates: [] });
      const next = await selectCorpusCandidates(rootTmp, names, entries, 1, () => false, undefined, () => null, first.resumeAfter);
      expect(next).toMatchObject({ candidates: ['c.txt'], beforeFirstCandidate: 'b.txt' });
    });

    test('full batches behind held files resume at the next pending name on consecutive ticks', async () => {
      const names = ['a.txt', 'b.txt', 'c.txt', 'd.txt'];
      const pick = (after?: string) => selectCorpusCandidates(rootTmp, names, new Set(names), 1, () => false,
        undefined, name => name === 'a.txt' ? 'held' : null, after);
      const first = await pick();
      expect(first.resumeAfter).toBe('b.txt');
      const second = await pick(first.resumeAfter);
      expect(second.resumeAfter).toBe('c.txt');
      expect((await pick(second.resumeAfter)).candidates).toEqual(['d.txt']);
    });

    test('an inactive writer never takes the last slot ahead of a writable source', async () => {
      const checkout = join(rootTmp, 'checkout');
      mkdirSync(checkout);
      await seedSources(engine, [{ id: 'work', localPath: checkout }]);
      await claimWorktree(engine, 'work', checkout);
      const dir = join(rootTmp, 'writer');
      const spool = ensureCorpusSpoolDir(dir);
      await engine.setConfig('dream.synthesize.session_corpus_dir', dir);
      const refused = join(spool, sessionCorpusFileName('aaa', 'work'));
      const writable = join(spool, sessionCorpusFileName('zzz', 'default'));
      writeFileSync(refused, corpusTurnText('refused'));
      writeFileSync(writable, corpusTurnText('writable'));
      const logs: string[] = [];
      const run = (capabilities: CapabilityReport) => runMaintenanceSweep(engine, {
        sourceId: 'default', capabilities, batchLimit: 1, log: line => logs.push(line),
      });
      expect(skipCount(await run(KEYLESS), 'keyless')).toBeGreaterThan(0);
      await engine.setConfig('facts.extraction_enabled', 'false');
      expect(skipCount(await run(KEYED), 'extraction_disabled')).toBeGreaterThan(0);
      expect(logs.join('\n')).not.toContain('writer_coordinator_required');
      await engine.setConfig('facts.extraction_enabled', 'true');
      const report = await run(KEYED);
      expect(skipCount(report, 'writer_coordinator_required')).toBe(1);
      expect(logs.join('\n')).toContain('gbrain sources writer status work');
      expect(report.corpusIngested).toBe(1);
      expect(existsSync(writable + CORPUS_INGESTED_SUFFIX)).toBe(true);
      expect(existsSync(refused + CORPUS_INGESTED_SUFFIX)).toBe(false);
    });

    test('keyless writeback-off retirement stops immediately when sweep aborts or hits deadline between held files', async () => {
      const fOff = makeEnvFixture('keyless-off-abort');
      const spool = ensureCorpusSpoolDir(fOff.corpusDir);
      await engine.setConfig('dream.synthesize.session_corpus_dir', fOff.corpusDir);
      await engine.setConfig('memory.auto_writeback', 'off');
      writeFileSync(join(fOff.cfgDir, 'config.json'), JSON.stringify({
        ...fOff.ipcCfg,
        memory: { auto_writeback: 'off' },
        dream: { synthesize: { session_corpus_dir: fOff.corpusDir } },
      }));
      try {
        for (let i = 0; i < 6; i++) {
          const sid = 'aaa-keyless-off-' + i;
          await openSessionSource(fOff.corpusDir, sid, { cwd: null, harness: 'claude-code' });
          writeFileSync(join(spool, sessionCorpusFileName(sid, CORPUS_UNRESOLVED_STAMP)), corpusTurnText(sid));
        }
        await withEnv(fOff.env, async () => {
          let reads = 0;
          const r = await runMaintenanceSweep(engine, {
            sourceId: 'default',
            capabilities: KEYLESS,
            batchLimit: 1,
            budgetMs: 100,
            now: () => (++reads > 13 ? 10_000 : 0),
          });
          expect(skipCount(r, 'writeback_off')).toBeGreaterThanOrEqual(0);
          expect(skipCount(r, 'writeback_off')).toBeLessThan(6);
          expect(skipCount(r, 'writeback_off') + skipCount(r, 'keyless')).toBeGreaterThan(0);
        });
      } finally {
        await engine.unsetConfig('memory.auto_writeback');
      }
    });

    test('recreating a source after SessionEnd serve-freeze before first sweep holds corpus_source_incarnation_changed (both serve and Tier-4 paths)', async () => {
      const repoAlpha = join(rootTmp, 'incarnation-repo-alpha');
      const repoAlphaNew = join(rootTmp, 'incarnation-repo-alpha-new');
      mkdirSync(repoAlpha, { recursive: true });
      mkdirSync(repoAlphaNew, { recursive: true });
      await seedSources(engine, [{ id: 'alpha', localPath: repoAlpha, archived: false }]);
      const f = makeEnvFixture('incarnation-freeze');
      await engine.setConfig('dream.synthesize.session_corpus_dir', f.corpusDir);
      const spool = ensureCorpusSpoolDir(f.corpusDir);

      // 1. Serve-binding freeze (unregistered cwd, bound to 'alpha')
      await openSessionSource(f.corpusDir, 'sess-inc-serve', { cwd: null, harness: 'claude-code' });
      writeFileSync(join(spool, sessionCorpusFileName('sess-inc-serve', CORPUS_UNRESOLVED_STAMP)), corpusTurnText('inc-serve'));
      const recServe = await freezeSessionSourceFromServe(engine, f.corpusDir, 'sess-inc-serve', 'alpha', { ipcConfig: f.ipcCfg });
      expect(recServe?.source_id).toBe('alpha');
      expect(recServe?.source_incarnation).toBeTruthy();

      // 2. Tier-4 freeze (registered cwd matching 'alpha', called through 'default' serve)
      await openSessionSource(f.corpusDir, 'sess-inc-tier4', { cwd: repoAlpha, harness: 'claude-code' });
      writeFileSync(join(spool, sessionCorpusFileName('sess-inc-tier4', CORPUS_UNRESOLVED_STAMP)), corpusTurnText('inc-tier4'));
      const recTier4 = await freezeSessionSourceFromServe(engine, f.corpusDir, 'sess-inc-tier4', 'default', { ipcConfig: f.ipcCfg });
      expect(recTier4?.source_id).toBe('alpha');
      expect(recTier4?.tier).toBe('engine');
      expect(recTier4?.source_incarnation).toBe(recServe?.source_incarnation);

      // Delete and recreate 'alpha' BEFORE the first sweep runs (new incarnation!)
      await engine.executeRaw("DELETE FROM sources WHERE id = 'alpha'");
      await engine.executeRaw(
        `INSERT INTO sources (id, name, local_path, archived, incarnation)
         VALUES ('alpha', 'alpha', $1, false, gen_random_uuid())`,
        [repoAlphaNew],
      );

      const report = await runMaintenanceSweep(engine, {
        sourceId: 'default',
        capabilities: KEYED,
        batchLimit: 20,
      });
      expect(report.corpusIngested).toBe(0);
      expect(skipCount(report, 'corpus_source_incarnation_changed')).toBe(2);
      expect(existsSync(join(spool, sessionCorpusFileName('sess-inc-serve', CORPUS_UNRESOLVED_STAMP) + CORPUS_INGESTED_SUFFIX))).toBe(false);
      expect(existsSync(join(spool, sessionCorpusFileName('sess-inc-tier4', CORPUS_UNRESOLVED_STAMP) + CORPUS_INGESTED_SUFFIX))).toBe(false);
    });

    test('sole-source progress binding reconciles on multi-source serve freeze and pre-existing .progress conflicts never starve batchLimit', async () => {
      const f = makeEnvFixture('progress-reconcile');
      await engine.setConfig('dream.synthesize.session_corpus_dir', f.corpusDir);
      const spool = ensureCorpusSpoolDir(f.corpusDir);

      // Phase 1: Sole-source brain ('default' only) extracts an offline unresolved session -> writes .progress.source = default, record stays unresolved
      await engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
      const soleCwd = join(rootTmp, 'sole-cwd');
      mkdirSync(soleCwd, { recursive: true });
      await openSessionSource(f.corpusDir, 'sess-sole-resumed', { cwd: soleCwd, harness: 'claude-code' });
      const unresolvedFile = join(spool, sessionCorpusFileName('sess-sole-resumed', CORPUS_UNRESOLVED_STAMP));
      const turn1 = corpusTurnText('sole-turn-1');
      writeFileSync(unresolvedFile, turn1);

      const rSole = await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, batchLimit: 20 });
      expect(rSole.corpusIngested).toBe(1);
      expect(readSessionSource(spool, 'sess-sole-resumed')?.source_id).toBeNull();
      expect(existsSync(unresolvedFile + CORPUS_PROGRESS_SUFFIX)).toBe(true);

      // Phase 2: Add second source 'work', resume the same session with a 2nd turn, and freeze via 'work' serve
      await seedSources(engine, [{ id: 'work', archived: false }]);
      writeFileSync(unresolvedFile, turn1 + '\n' + corpusTurnText('sole-turn-2'));
      const reconciled = await freezeSessionSourceFromServe(engine, f.corpusDir, 'sess-sole-resumed', 'work', { ipcConfig: f.ipcCfg });
      expect(reconciled?.source_id).toBe('default');
      expect(reconciled?.source_incarnation).toBeTruthy();

      const rResumed = await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, batchLimit: 20 });
      expect(rResumed.corpusIngested).toBe(1);
      expect(skipCount(rResumed, 'corpus_source_changed')).toBe(0);

      // Phase 3: Pre-existing .progress.source conflict on a lexicographically earlier file is classified held and never starves healthy files!
      const corpusConflict = join(rootTmp, 'progress-conflict-starve');
      const spoolConflict = ensureCorpusSpoolDir(corpusConflict);
      await engine.setConfig('dream.synthesize.session_corpus_dir', corpusConflict);
      await _resetCorpusScanCursorForTests(engine);

      for (let i = 0; i < 4; i++) {
        const sid = `aaa-conflict-${i}`;
        freezeSessionSource(corpusConflict, sid, 'work', 'serve');
        const cFile = join(spoolConflict, sessionCorpusFileName(sid, 'work'));
        writeFileSync(cFile, corpusTurnText(`conflict-${i}`));
        writeFileSync(cFile + CORPUS_PROGRESS_SUFFIX, JSON.stringify({
          version: 1,
          generation: 1,
          turns: [],
          continuation: null,
          windows_done: 0,
          finished: null,
          source: { id: 'default', incarnation: 'stale-incarnation' },
          totals: { inserted: 0, duplicate: 0, entity_slugs: [] },
          entity_slugs: [],
          lease: null,
        }) + '\n');
      }
      freezeSessionSource(corpusConflict, 'zzz-healthy-after-conflict', 'work', 'serve');
      writeFileSync(join(spoolConflict, sessionCorpusFileName('zzz-healthy-after-conflict', 'work')), corpusTurnText('healthy-after-conflict'));

      const rConflict = await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, batchLimit: 2 });
      expect(rConflict.corpusIngested).toBe(1);
      expect(skipCount(rConflict, 'corpus_source_changed')).toBe(4);
      expect(existsSync(join(spoolConflict, sessionCorpusFileName('zzz-healthy-after-conflict', 'work') + CORPUS_INGESTED_SUFFIX))).toBe(true);
    });

    test('malformed session record cwd (non-string or NUL byte) is isolated as per-file hold and never aborts corpus pass', async () => {
      const repoWork = join(rootTmp, 'malformed-cwd-repo');
      mkdirSync(repoWork, { recursive: true });
      await seedSources(engine, [{ id: 'work', localPath: repoWork, archived: false }]);
      const corpusDir = join(rootTmp, 'malformed-cwd-corpus');
      const spool = ensureCorpusSpoolDir(corpusDir);
      await engine.setConfig('dream.synthesize.session_corpus_dir', corpusDir);

      // Write corrupted session records with non-string cwd and NUL-byte cwd
      writeFileSync(join(spool, sessionSourceFileName('aaa-bad-num')), JSON.stringify({
        version: 1, session_id: 'aaa-bad-num', source_id: null, tier: null, cwd: 12345, harness: 'claude-code',
        created_at: new Date().toISOString(), resolved_at: null, source_incarnation: null,
      }) + '\n');
      writeFileSync(join(spool, sessionCorpusFileName('aaa-bad-num', CORPUS_UNRESOLVED_STAMP)), corpusTurnText('bad-num'));

      writeFileSync(join(spool, sessionSourceFileName('aaa-bad-nul')), JSON.stringify({
        version: 1, session_id: 'aaa-bad-nul', source_id: null, tier: null, cwd: '/tmp/bad\0path', harness: 'claude-code',
        created_at: new Date().toISOString(), resolved_at: null, source_incarnation: null,
      }) + '\n');
      writeFileSync(join(spool, sessionCorpusFileName('aaa-bad-nul', CORPUS_UNRESOLVED_STAMP)), corpusTurnText('bad-nul'));

      freezeSessionSource(corpusDir, 'zzz-healthy-after-malformed', 'work', 'serve');
      writeFileSync(join(spool, sessionCorpusFileName('zzz-healthy-after-malformed', 'work')), corpusTurnText('healthy-after-malformed'));

      const report = await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, batchLimit: 2 });
      expect(skipCount(report, 'corpus_error')).toBe(0);
      expect(report.corpusIngested).toBe(1);
      expect(skipCount(report, 'corpus_source_unresolved')).toBe(2);
      expect(existsSync(join(spool, sessionCorpusFileName('zzz-healthy-after-malformed', 'work') + CORPUS_INGESTED_SUFFIX))).toBe(true);
    });

    test('held dream-output file with multibyte frontmatter past 2560 bytes is still detected and retired', async () => {
      const corpusDir = join(rootTmp, 'multibyte-dream-corpus');
      const spool = ensureCorpusSpoolDir(corpusDir);
      await engine.setConfig('dream.synthesize.session_corpus_dir', corpusDir);

      await openSessionSource(corpusDir, 'aaa-mb-dream', { cwd: null, harness: 'claude-code' });
      const mbFile = join(spool, sessionCorpusFileName('aaa-mb-dream', CORPUS_UNRESOLVED_STAMP));
      // 900 CJK chars = 2700 UTF-8 bytes (> old 2560-byte read) but < 2000 JS chars so DREAM_OUTPUT_MARKER_RE matches.
      writeFileSync(mbFile, `---\nnote: ${'漢'.repeat(900)}\ndream_generated: true\n---\nDream output body\n`);

      const report = await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, batchLimit: 5 });
      expect(skipCount(report, 'dream_output')).toBe(1);
      expect(existsSync(mbFile + CORPUS_INGESTED_SUFFIX)).toBe(true);
    });

    if (backend === 'postgres') {
      test('Postgres multi-serve ambiguity guard refuses to guess between competing non-default serves, while default serve or Tier-4 still resolves', async () => {
        const repoB = join(rootTmp, 'pg-repo-client-b');
        mkdirSync(repoB, { recursive: true });
        await seedSources(engine, [
          { id: 'client-a', archived: false },
          { id: 'client-b', localPath: repoB, archived: false },
        ]);

        const f = makeEnvFixture('pg-multi-serve');
        await engine.setConfig('dream.synthesize.session_corpus_dir', f.corpusDir);
        const unregCwd = join(rootTmp, 'pg-unreg');
        mkdirSync(unregCwd, { recursive: true });

        await withEnv(f.env, async () => {
          const serveA = await startServeForSource(f.ipcCfg, 'client-a', { bindLegacy: true });
          const serveB = await startServeForSource(f.ipcCfg, 'client-b', { bindLegacy: false });
          try {
            // 1. Unregistered cwd with two competing non-default serves (no default serve) -> MUST stay held!
            const tAmbig = join(f.claudeProjects, 'proj', 'sess-pg-ambig.jsonl');
            mkdirSync(join(f.claudeProjects, 'proj'), { recursive: true });
            writeFileSync(tAmbig, jsonlTranscript([{ user: 'Ambiguous Postgres session for Alice Example.', assistant: 'Ok.' }]));
            await runHook(['session-end'], {
              write: () => {},
              stdin: JSON.stringify({ session_id: 'sess-pg-ambig', transcript_path: tAmbig, cwd: unregCwd }),
              cwd: unregCwd,
              transcriptRoot: f.claudeProjects,
              spawnPush: () => {},
              spawnBackupCheck: () => {},
            });
            expect(readSessionSource(corpusSpoolDir(f.corpusDir), 'sess-pg-ambig')?.source_id).toBeNull();

            // 2. Registered Tier-4 local_path STILL resolves deterministically to client-b!
            const tTier4 = join(f.claudeProjects, 'proj', 'sess-pg-tier4.jsonl');
            writeFileSync(tTier4, jsonlTranscript([{ user: 'Tier 4 Postgres session for Alice Example.', assistant: 'Ok.' }]));
            await runHook(['session-end'], {
              write: () => {},
              stdin: JSON.stringify({ session_id: 'sess-pg-tier4', transcript_path: tTier4, cwd: repoB }),
              cwd: repoB,
              transcriptRoot: f.claudeProjects,
              spawnPush: () => {},
              spawnBackupCheck: () => {},
            });
            const recTier4 = readSessionSource(corpusSpoolDir(f.corpusDir), 'sess-pg-tier4');
            expect(recTier4?.source_id).toBe('client-b');
            expect(recTier4?.tier).toBe('engine');

            // 3. Once a 'default' serve is also live, default's keyed socket answers deterministically -> freezes to 'default'!
            const serveDefault = await startServeForSource(f.ipcCfg, 'default', { bindLegacy: false });
            try {
              const tDefault = join(f.claudeProjects, 'proj', 'sess-pg-default.jsonl');
              writeFileSync(tDefault, jsonlTranscript([{ user: 'Default Postgres session for Alice Example.', assistant: 'Ok.' }]));
              await runHook(['session-end'], {
                write: () => {},
                stdin: JSON.stringify({ session_id: 'sess-pg-default', transcript_path: tDefault, cwd: unregCwd }),
                cwd: unregCwd,
                transcriptRoot: f.claudeProjects,
                spawnPush: () => {},
                spawnBackupCheck: () => {},
              });
              const recDef = readSessionSource(corpusSpoolDir(f.corpusDir), 'sess-pg-default');
              expect(recDef?.source_id).toBe('default');
              expect(recDef?.tier).toBe('serve');
            } finally {
              serveDefault.close();
            }
          } finally {
            serveB.close();
            serveA.close();
          }
        });
      });
    }
  });
}
