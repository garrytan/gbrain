/**
 * A made-up brain with one Git folder, its owner alice and a member bob, for tests that take it to the rust-next engine and back and ask at every step what
 * each of them gets. The commands and the agents' servers run as their own processes. The old brain is PGLite, or Postgres with GBRAIN_TEST_COPY_DATABASE_URL.
 */
import { expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { emptyDatabase } from './empty-database.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!, POSTGRES = process.env.GBRAIN_TEST_COPY_DATABASE_URL;
type Row = Record<string, unknown>;
export type Ask = [string, Row];

export class AskedBrain {
  readonly home = realpathSync(mkdtempSync(join(tmpdir(), 'ab-')));
  readonly repo = join(this.home, 'desk');
  /** The brain on the Rust engine. */
  readonly dir = join(this.home, 'r');
  private readonly old = join(this.home, 'old');
  private readonly env: Record<string, string>;
  constructor() {
    const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_SOURCE: _c, ...rest } = process.env as Record<string, string>;
    this.env = { ...rest, HOME: this.home, GBRAIN_HOME: this.home, GBRAIN_SEARCH_ARMS: 'keyword', GBRAIN_RUST_NEXT_BIN: PROGRAM };
  }
  private run(args: string[], stdin: 'ignore' | 'pipe' = 'ignore') { return Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: this.env, stdin, stdout: 'pipe', stderr: 'pipe' }); }
  async ok(args: string[], input?: string): Promise<string> {
    const p = this.run(args, input === undefined ? 'ignore' : 'pipe');
    if (input !== undefined) { p.stdin!.write(input); p.stdin!.end(); }
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    expect(code, `gbrain ${args.join(' ')}\n${out}${err}`).toBe(0);
    return out + err;
  }
  git(...args: string[]) { return execFileSync('git', ['-C', this.repo, '-c', 'user.name=person', '-c', 'user.email=person@example.com', ...args], { stdio: 'pipe' }); }
  sync(...more: string[]) { return this.ok(['sync', '--source', 'desk', '--no-embed', '--yes', ...more]); }
  textOf(slug: string, fields: string[], text: string) { return `---\ntitle: ${slug}\n${fields.join('\n')}\n---\n\n${text}\n`; }
  page(slug: string, fields: string[], text: string) {
    mkdirSync(dirname(join(this.repo, slug)), { recursive: true });
    writeFileSync(join(this.repo, `${slug}.md`), this.textOf(slug, fields, text));
  }
  commit(...paths: string[]) { this.git('add', ...paths); this.git('commit', '-qm', 'pages'); }
  async inOld<T>(work: (engine: BrainEngine) => Promise<T>): Promise<T> {
    const engine = POSTGRES ? new PostgresEngine() : new PGLiteEngine();
    await engine.connect(POSTGRES ? { engine: 'postgres', database_url: POSTGRES } : { engine: 'pglite', database_path: this.old });
    try { return await work(engine); } finally { await engine.disconnect(); }
  }
  /** `pages` writes the first files of the folder. */
  async start(pages: () => void): Promise<void> {
    if (POSTGRES) await emptyDatabase(POSTGRES);
    mkdirSync(join(this.home, '.gbrain'));
    mkdirSync(this.repo);
    this.git('init', '-q', '-b', 'main');
    pages();
    this.commit('.');
    await this.inOld(async engine => {
      await engine.initSchema();
      await engine.executeRaw("INSERT INTO config (key, value) VALUES ('access.owner_member', 'alice') ON CONFLICT (key) DO UPDATE SET value = excluded.value");
      await engine.executeRaw("INSERT INTO access_members (id) VALUES ('alice'), ('bob')");
    });
    writeFileSync(join(this.home, '.gbrain', 'config.json'), JSON.stringify(POSTGRES ? { engine: 'postgres', database_url: POSTGRES } : { engine: 'pglite', database_path: this.old }));
    await this.ok(['sources', 'add', 'desk', '--path', this.repo, '--federated']);
    await this.sync();
    await this.inOld(engine => engine.executeRaw("INSERT INTO access_member_sources (member_id, source_id) VALUES ('bob', 'desk')"));
  }
  async end(): Promise<void> {
    await Bun.spawn([PROGRAM, 'stop', this.dir], { stdout: 'ignore', stderr: 'ignore' }).exited;
    rmSync(this.home, { recursive: true, force: true });
  }
  /** Those of the words that turn up in anything this agent gets, of all that it can ask for them. */
  async hears(member: string, words: string[], slugs: string[], queries: string[]): Promise<string[]> {
    const asks: Ask[] = [
      ...slugs.flatMap((slug): Ask[] => [['get_page', { slug, include_content: true }], ['get_backlinks', { slug }], ['get_timeline', { slug }], ['get_versions', { slug }], ['entity', { name: slug }], ['entity_timeline', { slug }]]),
      ...queries.flatMap((query): Ask[] => [['search', { query, limit: 50 }], ['query', { query, limit: 50 }]]),
      ['list_pages', { limit: 100 }], ['delta', { since: '2020-01-01' }], ['context_pack', { entities: slugs.filter(s => s.startsWith('people/')) }],
    ];
    const all = (await this.answers(member, asks)).join('');
    return words.filter(w => all.includes(w));
  }
  /** What this agent is told, in its own session. */
  async answers(member: string, asks: Ask[]): Promise<string[]> {
    const p = this.run(['serve', '--stdio-member', member], 'pipe');
    const reader = p.stdout.getReader(), decoder = new TextDecoder(), got = new Map<number, string>();
    let rest = '';
    const send = (message: Row) => { p.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`); p.stdin!.flush(); };
    const answer = async (id: number) => {
      while (!got.has(id)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`The server ended: ${await new Response(p.stderr).text()}`);
        const lines = (rest + decoder.decode(value, { stream: true })).split('\n');
        rest = lines.pop()!;
        for (const line of lines.filter(l => l.startsWith('{'))) got.set((JSON.parse(line) as { id: number }).id, line);
      }
      return got.get(id)!;
    };
    try {
      send({ id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent', version: '1' } } });
      await answer(0);
      send({ method: 'notifications/initialized' });
      const all: string[] = [];
      for (const [i, [name, args]] of asks.entries()) {
        send({ id: i + 1, method: 'tools/call', params: { name, arguments: args } });
        all.push(await answer(i + 1));
      }
      return all;
    } finally { p.kill(); await p.exited; }
  }
}
