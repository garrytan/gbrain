/**
 * #12768, #12725: on a managed brain too, a session page purged under its old speaker labels does not come back when the
 * session is imported again under the new ones. The coordinator writes `source_kind` and `ingested_via` into the page's
 * header, so the purge record is the hash of a page with them. A session that was never purged is imported. PGLite, and
 * Postgres with DATABASE_URL; synthetic sessions only.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { makeContext } from '../src/cli/main.ts';
import { operations } from '../src/core/operations.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { claudeCodeAdapter } from '../src/core/transcripts/claude-code.ts';
import { codexAdapter } from '../src/core/transcripts/codex.ts';
import { runTranscriptsIngest, submitTranscriptPart } from '../src/core/transcripts/ingest.ts';
import { redactSession, renderSessionParts, withSavedSpeakers } from '../src/core/transcripts/render.ts';
import type { TranscriptAdapter } from '../src/core/transcripts/types.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

setDefaultTimeout(120_000);
const SOURCE = 'sessions-managed', at = (i: number) => `2026-03-02T10:0${i}:00.000Z`;
const claude = (type: string, i: number, content: string) => ({ parentUuid: null, isSidechain: false, sessionId: 'team-lead', cwd: '/tmp/example', version: '2.1.306', userType: 'external', entrypoint: 'cli', type, timestamp: at(i), message: { role: type, content } });
const TEAMMATE = '<teammate-message teammate_id="researcher">\nI moved the build to example-city.\n</teammate-message>';
const SESSIONS: Array<[string, TranscriptAdapter, unknown[]]> = [
  ['a lead session with a teammate\'s message', claudeCodeAdapter, [claude('user', 0, 'Please split this between two helpers.'), claude('user', 1, TEAMMATE), claude('assistant', 2, 'Both finished.')]],
  ['a Codex thread another program opened', codexAdapter, [
    { type: 'session_meta', timestamp: at(0), payload: { id: 'plugin', cwd: '/tmp/example', timestamp: at(0), cli_version: '0.159.3', source: 'vscode', originator: 'Claude Code' } },
    { type: 'event_msg', timestamp: at(1), payload: { type: 'user_message', message: 'You are reviewing a change. List the risks.' } },
    { type: 'response_item', timestamp: at(2), payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Two risks.' }] } }]],
];

for (const backend of testBackends()) describe(`[${backend}] a purged session on a managed brain`, () => {
  let engine: BrainEngine, close: () => Promise<void>, dir: string;
  const env = () => ({ GBRAIN_HOME: dir, GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined });
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gb-purged-managed-'));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pg = new PGLiteEngine(); await pg.connect({ engine: 'pglite' } as never); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
    mkdirSync(join(dir, 'brain'));
    await withEnv(env(), async () => {
      await addMember(engine, 'alice-example', { name: 'Alice Example' });
      await setOwner(engine, 'alice-example');
      await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [SOURCE, join(dir, 'brain')]);
      await registerLocalWriter(engine, 'cli');
      await claimWorktree(engine, SOURCE, join(dir, 'brain'));
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    });
  });
  afterAll(async () => { await disposePersistenceConsumer(engine); await close?.(); rmSync(dir, { recursive: true, force: true }); });

  for (const [i, [name, adapter, lines]] of SESSIONS.entries()) test(`${name} purged under its old speakers does not come back`, () => withEnv(env(), async () => {
    const path = join(dir, `${i ? 'rollout-plugin' : 'team-lead'}.jsonl`);
    writeFileSync(path, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
    const context = async () => makeContext(engine, { source: SOURCE, dry_run: false });
    const session = (await adapter.parse(path).next()).value as Parameters<typeof withSavedSpeakers>[0];
    const [part] = renderSessionParts(redactSession(withSavedSpeakers(session)!), { sourcePath: path, owner: { member: 'alice-example' } }).parts;
    const saved = await submitTranscriptPart((await context()) as never, engine, SOURCE, part!, { source_kind: `transcript:${session.meta.harness}`, source_uri: path, ingested_via: 'cli:transcripts-ingest' });
    expect(saved).toEqual({ slug: part!.slug, status: 'imported' });
    const purge = async (args: Record<string, unknown>) => (operations.find(op => op.name === 'delete_page')!.handler(await context() as never, { slug: part!.slug, source_id: SOURCE, purge: true, ...args })) as Promise<{ expected_revision?: string }>;
    const { expected_revision } = await (async () => { const ctx = { ...(await context()) as object, dryRun: true }; return operations.find(op => op.name === 'delete_page')!.handler(ctx as never, { slug: part!.slug, source_id: SOURCE, purge: true }) as Promise<{ expected_revision: string }>; })();
    await purge({ expected_revision });
    const live = () => engine.executeRaw('SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND slug = $2', [SOURCE, part!.slug]);
    expect(await live()).toEqual([]);
    const run = await runTranscriptsIngest(engine, { paths: [path], sourceId: SOURCE, userPatternsPath: '/nonexistent-patterns.txt', context: await context() as never });
    expect(run.files[0]!.sessions.map(s => s.code)).toEqual(['purged_content']);
    expect(await live()).toEqual([]);
  }));
});
