/** Two separate PostgreSQL databases on one server, one the main brain and one mounted, driven by real `gbrain` processes. */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import postgres from '#postgres';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { runCli } from './cli-spawn.ts';
import { assertSafeE2eDatabaseUrl } from './db-guard.ts';

export const TEAM = 'example-team';
const CLI = join(import.meta.dir, '..', '..', 'src', 'cli.ts');
type Env = Record<string, string | undefined>;

/** One hash per file under `dir`, so an untouched folder compares equal. */
export function fileHashes(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  const files = readdirSync(dir, { recursive: true }).map(name => join(dir, String(name))).filter(path => statSync(path).isFile()).sort();
  return Object.fromEntries(files.map(path => [relative(dir, path), createHash('sha256').update(readFileSync(path)).digest('hex')]));
}

export class TwoPostgresBrains {
  own!: PostgresEngine;
  team!: PostgresEngine;
  ownUrl!: string;
  teamUrl!: string;
  root!: string;
  private admin!: ReturnType<typeof postgres>;
  private readonly databases: string[] = [];

  constructor(private readonly serverUrl: string) {}

  async open(): Promise<void> {
    assertSafeE2eDatabaseUrl(this.serverUrl);
    this.admin = postgres(this.serverUrl, { max: 1, prepare: false });
    ({ url: this.ownUrl, engine: this.own } = await this.createDatabase());
    ({ url: this.teamUrl, engine: this.team } = await this.createDatabase());
  }

  async close(): Promise<void> {
    await this.own?.disconnect();
    await this.team?.disconnect();
    for (const name of this.databases) await this.admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await this.admin?.end();
  }

  private async createDatabase(): Promise<{ url: string; engine: PostgresEngine }> {
    const name = `gbrain_test_named_${randomUUID().replaceAll('-', '')}`;
    await this.admin.unsafe(`CREATE DATABASE ${name}`);
    this.databases.push(name);
    const url = new URL(this.serverUrl);
    url.pathname = `/${name}`;
    const engine = new PostgresEngine();
    await engine.connect({ database_url: url.toString(), poolSize: 2 });
    await engine.initSchema();
    return { url: url.toString(), engine };
  }

  /** A fresh home for each test: the main brain in config.json and the team brain mounted. */
  async reset(): Promise<void> {
    this.root = mkdtempSync(join(tmpdir(), 'two-brains-'));
    this.folder('.gbrain');
    this.writeSettings();
    this.mount(true);
    for (const engine of [this.own, this.team]) {
      await engine.executeRaw('DELETE FROM files');
      await engine.executeRaw('DELETE FROM pages');
      await engine.executeRaw('DELETE FROM minion_jobs');
      await engine.executeRaw("DELETE FROM config WHERE key LIKE 'sync.%'");
    }
  }

  /** The main brain's config.json. */
  writeSettings(settings: Record<string, unknown> = {}): void {
    writeFileSync(join(this.root, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: this.ownUrl, embedding_disabled: true, ...settings }), { mode: 0o600 });
  }

  removeHome(): void { rmSync(this.root, { recursive: true, force: true }); }

  mount(enabled: boolean, url = this.teamUrl): void {
    writeFileSync(join(this.root, '.gbrain', 'mounts.json'), JSON.stringify({ version: 1, mounts: [
      { id: TEAM, path: this.folder('team-clone'), engine: 'postgres', database_url: url, enabled },
    ] }), { mode: 0o600 });
  }

  folder(name: string, pin?: string): string {
    const dir = join(this.root, name);
    mkdirSync(dir, { recursive: true });
    if (pin !== undefined) writeFileSync(join(dir, '.gbrain-mount'), pin);
    return dir;
  }

  notes(name: string, count: number): { dir: string; slugs: string[] } {
    const dir = this.folder(name);
    const slugs = Array.from({ length: count }, (_, i) => `${name}-${i}`);
    for (const slug of slugs) writeFileSync(join(dir, `${slug}.md`), `---\ntype: note\ntitle: ${slug}\n---\n# ${slug}\n\nExample note ${slug}.\n`);
    return { dir, slugs };
  }

  git(repo: string, ...args: string[]): Buffer {
    return execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=example@example.com', ...args], { cwd: repo, stdio: 'pipe' });
  }

  async slugs(engine: PostgresEngine): Promise<string[]> {
    return (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages ORDER BY slug')).map(row => row.slug);
  }

  async jobStates(engine: PostgresEngine): Promise<string[]> {
    return (await engine.executeRaw<{ status: string }>('SELECT status FROM minion_jobs ORDER BY id')).map(row => row.status);
  }

  /** One hash per table, so an untouched brain compares equal whatever a command might have written. */
  async contents(engine: PostgresEngine): Promise<Record<string, string>> {
    const tables = await engine.executeRaw<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
    const hashes: Record<string, string> = {};
    for (const { name } of tables) {
      const [row] = await engine.executeRaw<{ hash: string }>(`SELECT count(*) || ':' || coalesce(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS hash FROM "${name}" t`);
      hashes[name] = row!.hash;
    }
    return hashes;
  }

  /** A real stdio server and a client connected to it. */
  async serve(cwd: string): Promise<Client> {
    const env = Object.fromEntries(Object.entries({ ...process.env, ...this.environment() }).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const client = new Client({ name: 'two-brains', version: '1' }, { capabilities: {} });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--no-env-file', CLI, 'serve'], env, cwd, stderr: 'ignore' }));
    return client;
  }

  private environment(extra: Env = {}): Env {
    return { HOME: this.root, GBRAIN_HOME: this.root, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined,
      GBRAIN_DIRECT_DATABASE_URL: undefined, GBRAIN_MOUNTS_PATH: undefined, ...extra };
  }

  gbrain(args: string[], opts: { cwd?: string; env?: Env; timeoutMs?: number } = {}) {
    return runCli(args, { cwd: opts.cwd ?? this.root, timeoutMs: opts.timeoutMs ?? 120_000, env: this.environment(opts.env) });
  }

  /** Starts a long-running command, waits until either brain's job has finished, then stops it. */
  async runUntilAJobFinishes(args: string[], cwd = this.root, extra: Record<string, string> = {}): Promise<number | null> {
    const env = Object.fromEntries(Object.entries({ ...process.env, GBRAIN_SKIP_STARTUP_HOOKS: '1', ...this.environment(extra) }).filter(([, value]) => value !== undefined)) as Record<string, string>;
    const child = Bun.spawn([process.execPath, '--no-env-file', CLI, ...args], { cwd, env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && child.exitCode === null) {
      if ([...await this.jobStates(this.own), ...await this.jobStates(this.team)].some(status => status !== 'waiting' && status !== 'active')) break;
      await Bun.sleep(250);
    }
    child.kill('SIGTERM');
    await child.exited;
    return child.exitCode;
  }
}
