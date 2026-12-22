/** A brain with a page folder in Git and a home of its own, driven only by the real command line, with a real backup and restore. */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import postgres from '#postgres';
import type { BrainEngine } from '../../src/core/engine.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './persistence-postgres.ts';
import { withoutOriginal } from './purge-restored.ts';
import type { TestBackend } from './test-backends.ts';
import { withEnv } from './with-env.ts';

export type Answer = Record<string, any>;
export interface Ran { exit: number | null; out: string; err: string; answer: Answer }
export type Cli = (args: string[], env?: Record<string, string>) => Ran;
export const NOTES = ['--source', 'notes'];
export const notePage = (slug: string, body: string) => `---\ntype: note\ntitle: ${slug}\n---\n# ${slug}\n\n${body}\n`;

/** `subfolder`: the page folder lies inside the repository; `shared`: the source has no folder of its own and uses its place under `sync.repo_path`. */
export async function cliBrain(kind: TestBackend, layout: 'own' | 'subfolder' | 'shared' = 'own') {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-purge-cli-')), repo = join(home, 'content'), database = join(home, '.gbrain', 'brain.pglite');
  const folder = layout === 'subfolder' ? join(repo, 'brain') : layout === 'shared' ? join(repo, '.sources', 'notes') : repo;
  mkdirSync(join(home, '.gbrain'), { recursive: true, mode: 0o700 });
  mkdirSync(folder, { recursive: true });
  const git = (...args: string[]) => spawnSync('git', ['-C', repo, ...args], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.name', 'Example'], ['config', 'user.email', 'owner@example.com'], ['commit', '-q', '--allow-empty', '-m', 'start']]) git(...args);
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));
  for (const name of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'OPENAI_API_KEY', 'VOYAGE_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY']) delete env[name];
  Object.assign(env, { HOME: home, GBRAIN_HOME: home });
  const iso = kind === 'postgres' ? await isolatedPersistencePostgres(process.env.DATABASE_URL!) : null;
  const config = iso ? { engine: 'postgres', database_url: iso.databaseUrl, embedding_disabled: true } : { engine: 'pglite', database_path: database, embedding_disabled: true };
  const configPath = join(home, '.gbrain', 'config.json');
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
  /** The brain's database, while no command runs. */
  const open = <T>(fn: (engine: BrainEngine) => Promise<T>) => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    if (iso) return fn(iso.engine);
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: database });
    try { return await fn(engine); } finally { await disposePersistenceConsumer(engine); await engine.disconnect(); }
  });
  await open(async engine => {
    if (!iso) await engine.initSchema();
    if (layout === 'shared') { await engine.executeRaw("INSERT INTO sources(id,name) VALUES('notes','notes')"); await engine.setConfig('sync.repo_path', repo); }
    else { await engine.executeRaw("INSERT INTO sources(id,name,local_path) VALUES('notes','notes',$1)", [folder]); await claimWorktree(engine, 'notes', folder); }
  });
  const cliAt = (at: string): Cli => (args, over = {}) => {
    const ran = spawnSync(process.execPath, ['--no-env-file', resolve(import.meta.dir, '../../src/cli.ts'), ...args], { cwd: at, env: { ...env, HOME: at, GBRAIN_HOME: at, ...over }, encoding: 'utf8', timeout: 170_000 });
    let answer: Answer = {};
    try { answer = JSON.parse(ran.stdout) as Answer; } catch { try { answer = JSON.parse(ran.stderr.trim().split('\n').at(-1)!) as Answer; } catch { /* plain text */ } }
    return { exit: ran.status, out: ran.stdout, err: ran.stderr, answer };
  };
  const cli = cliAt(home), copies: string[] = [];
  const admin = async (fn: (sql: ReturnType<typeof postgres>) => Promise<unknown>) => { const sql = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false }); try { await fn(sql); } finally { await sql.end(); } };
  /**
   * Takes a backup now. The function it returns brings it back: `backup restore` on PGLite, which replays what the record beside
   * the original brain has unless that record and its database are hidden from it, and a copy of the database and the page folder on PostgreSQL, where nothing is replayed yet.
   */
  const backup = async (): Promise<(opts?: { withoutRecord?: boolean }) => Promise<{ cli: Cli; folder: string; at: string; home: string; restore: Ran | null }>> => {
    const at = new Date().toISOString();
    if (!iso) {
      const archive = join(home, `${randomUUID()}.gbrain-backup`), made = cli(['backup', 'create', '--output', archive, '--json']);
      if (made.exit !== 0) throw new Error(`backup create: ${made.out}${made.err}`);
      return async (opts = {}) => {
        const into = join(home, `restored-${randomUUID()}`), run = async () => cli(['backup', 'restore', archive, '--into', into, ...(opts.withoutRecord ? ['--purge-mirror', join(home, 'no-record.jsonl')] : []), '--json']);
        const restore = await (opts.withoutRecord ? withoutOriginal(home, run) : run());
        return { cli: cliAt(into), folder: join(into, 'content'), at, home: into, restore };
      };
    }
    const name = new URL(iso.databaseUrl).pathname.slice(1), to = `${name}_b${copies.length}`;
    await admin(async sql => { await sql.unsafe(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${name}' AND pid<>pg_backend_pid()`); await sql.unsafe(`CREATE DATABASE ${to} WITH TEMPLATE ${name}`); });
    copies.push(to);
    const pages = join(home, `pages-${copies.length}`);
    cpSync(repo, pages, { recursive: true });
    return async () => {
      // The folder itself stays: its owner knows it by its inode.
      for (const name of readdirSync(repo)) rmSync(join(repo, name), { recursive: true });
      cpSync(pages, repo, { recursive: true });
      writeFileSync(configPath, JSON.stringify({ ...config, database_url: iso.databaseUrl.replace(name, to) }), { mode: 0o600 });
      return { cli, folder, at, home, restore: null };
    };
  };
  const commitAll = () => { git('add', '-A'); git('commit', '-q', '-m', 'pages'); };
  return { home, repo, folder, env, cli, git, open, backup, commitAll, configPath,
    put: (slug: string, body: string, on: Cli = cli) => on(['put', slug, ...NOTES, '--force', '--content', notePage(slug, body)]),
    /** Whether the last commit of the repository has `word`. */
    inLastCommit: (word: string) => git('grep', '-l', word, 'HEAD').status === 0,
    hasPage: (slug: string, word: string, on: Cli = cli) => { const r = on(['get', slug, ...NOTES]); return r.exit === 0 && r.out.includes(word); },
    exists: (path: string) => existsSync(join(folder, path)),
    close: async () => { await admin(async sql => { for (const copy of copies) await sql.unsafe(`DROP DATABASE IF EXISTS ${copy} WITH (FORCE)`); }).catch(error => { if (iso) throw error; }); await iso?.close(); rmSync(home, { recursive: true, force: true }); } };
}
export type CliBrain = Awaited<ReturnType<typeof cliBrain>>;
