/** A brain with a page folder in Git and a home of its own, for tests that run the real command line on it. */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { operations } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer, startPersistenceConsumer } from '../../src/core/persistence/service.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { brainApi } from './belief-ledger.ts';
import { isolatedPersistencePostgres } from './persistence-postgres.ts';
import type { TestBackend } from './test-backends.ts';
import { withEnv } from './with-env.ts';

export const purgePage = (slug: string) => `---\ntype: person\ntitle: ${slug}\n---\n# ${slug}\n\nBody.\n`;
export const FACTS = ['ALPHATOKEN', 'BETATOKEN', 'GAMMATOKEN'] as const;

export interface FileBrain { home: string; root: string; env: Record<string, string>; ids: Record<string, number>; lock: string; close: () => Promise<void> }

/** A brain with a page folder in Git, in a home of its own: alice-example with three facts, the first with a linked timeline entry, and bob-example, carol-example and dave-example. `durable`: Git durability is on. `attached`: storage paths of files attached to the page they are under. No process has it open. */
export async function fileBrain(kind: TestBackend, durable = false, attached: string[] = []): Promise<FileBrain> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-purge-server-')), root = join(home, 'content'), databasePath = join(home, '.gbrain', 'brain.pglite');
  mkdirSync(join(home, '.gbrain'), { recursive: true, mode: 0o700 });
  mkdirSync(root);
  const git = (...args: string[]) => spawnSync('git', ['-C', root, ...args], { env: { ...process.env, HOME: home } });
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.name', 'Example'], ['config', 'user.email', 'owner@example.com'], ['commit', '-q', '--allow-empty', '-m', 'start']]) git(...args);
  if (durable) writeFileSync(join(root, '.git', 'hooks', 'post-commit'), '#!/bin/sh\n# gbrain brain-durability post-commit hook (v0.42.44+)\n', { mode: 0o755 });
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
  for (const name of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'OPENAI_API_KEY', 'VOYAGE_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY']) delete env[name];
  Object.assign(env, { HOME: home, GBRAIN_HOME: home });
  const iso = kind === 'postgres' ? await isolatedPersistencePostgres(process.env.DATABASE_URL!) : null;
  const engine: BrainEngine = iso?.engine ?? new PGLiteEngine();
  const config = iso ? { engine: 'postgres', database_url: iso.databaseUrl, embedding_disabled: true } : { engine: 'pglite', database_path: databasePath, embedding_disabled: true };
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(config), { mode: 0o600 });
  const ids: Record<string, number> = {};
  let lock = '';
  await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    if (!iso) { await (engine as PGLiteEngine).connect({ engine: 'pglite', database_path: databasePath }); await engine.initSchema(); }
    await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('notes','notes',$1)", [root]);
    lock = (await claimWorktree(engine, 'notes', root)).coordination_path!;
    const ctx = { engine, config, sourceId: 'notes', remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
    const brain = brainApi(engine, ctx, root, 'notes');
    for (const slug of ['alice', 'bob', 'carol', 'dave'].map(name => `people/${name}-example`)) await brain.put(slug, purgePage(slug));
    for (const token of FACTS) {
      const fact = { entity: 'people/alice-example', fact: `Acme stored ${token} offsite.`, provenance: 'test', visibility: 'world', request_id: randomUUID() };
      // A machine under load can report the write as pending: the same request then gives its result.
      const remember = () => operations.find(o => o.name === 'remember')!.handler(ctx, fact) as Promise<Record<string, any>>;
      const saved = await remember().catch(async error => { if (error.writeError !== 'write_pending') throw error; await Bun.sleep(5_000); return remember(); });
      ids[token] = Number(saved.fact_id ?? saved.id);
    }
    await engine.addTimelineEntriesBatch([{ slug: 'people/alice-example', date: '2026-12-22', source: 'event_fact', summary: 'Files moved.', detail: `fact_id=${ids.ALPHATOKEN}`, source_id: 'notes' }]);
    for (const path of attached) {
      const slug = path.slice(0, path.lastIndexOf('/'));
      await engine.executeRaw(`INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, metadata)
        SELECT 'notes', $1, id, $2, $3, 'hash', '{"storage":"local","attached_sha256":"hash"}' FROM pages WHERE source_id='notes' AND slug=$1`, [slug, path.slice(slug.length + 1), path]);
    }
    startPersistenceConsumer(engine, config as never);
    for (const until = Date.now() + 30_000; (await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE state<>'committed'")).length && Date.now() < until;) await Bun.sleep(50);
    await disposePersistenceConsumer(engine);
    if (!iso) await engine.disconnect();
  });
  return { home, root, env, ids, lock, close: async () => { await iso?.close(); rmSync(home, { recursive: true, force: true }); } };
}
