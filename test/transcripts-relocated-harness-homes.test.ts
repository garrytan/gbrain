/**
 * Claude Code keeps its sessions in <config dir>/projects, where the config dir is CLAUDE_CONFIG_DIR when set, and
 * Codex keeps its rollouts in <codex home>/sessions, where the home is CODEX_HOME when set. gbrain resolves both
 * (claudeProjectsDir, codexSessionsDir) for the hook lanes and onboarding's history import, but transcript discovery and
 * the conversation archive read ~/.claude/projects and ~/.codex/sessions only: with either variable set, `transcripts
 * status` found nothing and the archive's passes never saw a session. Pinned here: the discovery roots follow both
 * variables and fall back to the home folders; discovery, status and the archive read the relocated stores.
 * PGLite, and Postgres with DATABASE_URL; synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { harnessRoots, type HarnessRoot } from '../src/core/transcripts/detect.ts';
import { buildStatusRows, discoverTranscriptFiles } from '../src/core/transcripts/discover.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { fileArchiveReaders } from '../src/core/transcripts/archive-readers.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

const CLAUDE_SESSION = '8c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const CODEX_THREAD = '01a0a1b2-c3d4-4e5f-8a6b-7c8d9e0f1a2b';
const line = (o: unknown) => JSON.stringify(o) + '\n';
const claudeLine = (n: number, type: 'user' | 'assistant', text: string, timestamp: string) => line({
  parentUuid: n === 1 ? null : `u-${n - 1}`, isSidechain: false, userType: 'external', cwd: '/home/alice-example/project', sessionId: CLAUDE_SESSION,
  version: '2.1.330', entrypoint: 'cli', type, message: { role: type, content: type === 'user' ? text : [{ type: 'text', text }] }, uuid: `u-${n}`, timestamp,
});

/** A Claude Code config dir and a Codex home outside the home folder, each holding one session of 10 November 2026. */
function relocatedStores(base: string): { claudeConfigDir: string; codexHome: string } {
  const claudeConfigDir = join(base, 'claude-config');
  const codexHome = join(base, 'codex-home');
  const project = join(claudeConfigDir, 'projects', '-home-alice-example-project');
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, CLAUDE_SESSION + '.jsonl'),
    claudeLine(1, 'user', 'claude question in the relocated store', '2026-11-10T09:00:00.000Z')
    + claudeLine(2, 'assistant', 'claude answer in the relocated store', '2026-11-10T09:00:05.000Z'));
  const day = join(codexHome, 'sessions', '2026', '11', '10');
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, `rollout-2026-11-10T10-00-00-${CODEX_THREAD}.jsonl`),
    line({ timestamp: '2026-11-10T10:00:00.000Z', type: 'session_meta', payload: { id: CODEX_THREAD, timestamp: '2026-11-10T10:00:00.000Z', cwd: '/home/alice-example/project', cli_version: '0.160.0', source: 'cli' } })
    + line({ timestamp: '2026-11-10T10:00:01.000Z', type: 'event_msg', payload: { type: 'user_message', message: 'codex question in the relocated store' } })
    + line({ timestamp: '2026-11-10T10:00:05.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'codex answer in the relocated store' }] } }));
  return { claudeConfigDir, codexHome };
}

/** The discovery roots of the two harnesses, as the archive and `transcripts status` take them. */
const claudeAndCodexRoots = (): HarnessRoot[] => harnessRoots().filter(r => r.format === 'claude-code' || r.format === 'codex');

describe('discovery roots follow CLAUDE_CONFIG_DIR and CODEX_HOME', () => {
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gbrain-harness-homes-'));
    return () => rmSync(base, { recursive: true, force: true });
  });

  test('the roots are <config dir>/projects and <codex home>/sessions, else the home folders', async () => {
    const { claudeConfigDir, codexHome } = relocatedStores(base);
    await withEnv({ CLAUDE_CONFIG_DIR: claudeConfigDir, CODEX_HOME: codexHome }, () => {
      expect(claudeAndCodexRoots().map(r => r.root)).toEqual([join(claudeConfigDir, 'projects'), join(codexHome, 'sessions')]);
    });
    await withEnv({ CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: '  ', HOME: base }, () => {
      const [claude, codex] = claudeAndCodexRoots();
      expect(claude!.root).toBe(join(base, '.claude', 'projects'));
      expect(codex!.root.endsWith(join('.codex', 'sessions'))).toBe(true);
    });
  });

  test('discovery and `transcripts status` find the sessions of the relocated stores', async () => {
    const { claudeConfigDir, codexHome } = relocatedStores(base);
    await withEnv({ CLAUDE_CONFIG_DIR: claudeConfigDir, CODEX_HOME: codexHome }, () => {
      const roots = claudeAndCodexRoots();
      const files = discoverTranscriptFiles(roots);
      expect(files.map(f => f.format).sort()).toEqual(['claude-code', 'codex']);
      expect(buildStatusRows(files, { byHarness: new Map(), pagesScanned: 0 }, roots).map(r => [r.format, r.found])).toEqual([['claude-code', 1], ['codex', 1]]);
    });
  });
});

for (const backend of testBackends()) describe(`[${backend}] the archive reads the relocated stores`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let reset: () => Promise<void>;
  let base: string;

  beforeAll(async () => {
    if (backend === 'postgres') {
      ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      reset = async () => {
        await truncateCascade(engine, ['sources']);
        await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('default', 'default', '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`);
        await engine.executeRaw(`DELETE FROM config WHERE key LIKE 'transcripts.archive.%'`);
      };
    } else {
      const pg = new PGLiteEngine();
      await pg.connect({ engine: 'pglite' } as never);
      await pg.initSchema();
      engine = pg;
      close = () => pg.disconnect();
      reset = () => resetPgliteState(pg);
    }
  }, 180_000);

  afterAll(async () => { await close?.(); }, 120_000);

  beforeEach(async () => {
    await reset();
    base = mkdtempSync(join(tmpdir(), 'gbrain-harness-homes-db-'));
    return () => rmSync(base, { recursive: true, force: true });
  });

  test("a maintenance pass writes both sessions' day pages", async () => {
    const { claudeConfigDir, codexHome } = relocatedStores(base);
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    await withEnv({ CLAUDE_CONFIG_DIR: claudeConfigDir, CODEX_HOME: codexHome }, async () => {
      const readers = fileArchiveReaders(claudeAndCodexRoots()).filter(r => r.name !== 'openclaw-gateway');
      const result = await runTranscriptArchive(engine, { mode: 'run', now: new Date('2026-11-10T12:00:00Z'), readers });
      expect(result.errors).toEqual([]);
    });
    const text = (await archivedPages(engine)).filter(p => /^conversations\/(claude-code|codex)\//.test(p.slug)).map(p => p.body).join('\n');
    expect(text).toContain('claude question in the relocated store');
    expect(text).toContain('codex question in the relocated store');
  }, 120_000);
});
