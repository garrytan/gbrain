/** GBrain on PostgreSQL or PGLite, driven through its command line, its HTTP MCP server and its page files. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Adapter, Answer, Brain, Caller, OwnerPage, SavedPage } from '../types.ts';
import { startModelStub } from './model-stub.ts';

export interface GbrainOptions {
  engine: 'postgres' | 'pglite';
  version: string;
  /** The checkout whose command line is tested. */
  checkout?: string;
  /** Makes an empty PostgreSQL database and returns its URL. */
  createDatabase?: () => Promise<{ url: string; drop(): Promise<void> }>;
}

const MEMBERS: Record<Caller, string> = { alice: 'alice-example', bob: 'bob-example' };
const OWNER = 'owner-example';
const SERVER_START_MS = 60_000;
const COMMAND_MS = 180_000;
const READ_ATTEMPTS = 5;
const PART_CHARACTERS = 100_000;
const JOBS_MS = 120_000;
/** Commands run side by side. */
const PARALLEL = 6;

const parsed = (text: string): any => { try { return JSON.parse(text); } catch { return null; } };
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer().once('error', fail);
    probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as AddressInfo; probe.close(() => done(port)); });
  });
}

class GbrainBrain implements Brain {
  readonly saveRoutes = ['put_page', 'put_pages', 'upload', 'capture'];
  private readonly root = mkdtempSync(join(tmpdir(), 'storage-contract-'));
  private readonly files = join(this.root, 'files');
  private readonly stub = startModelStub();
  private readonly keys = new Map<Caller, string>();
  private worker: Bun.Subprocess | null = null;
  private starting: Promise<number> | null = null;
  private server: { process: Bun.Subprocess; port: number } | null = null;
  private database: { url: string; drop(): Promise<void> } | null = null;
  private sources = new Map<string, string>();

  constructor(private readonly options: GbrainOptions) {}

  private get env(): Record<string, string> {
    const home = join(this.root, 'home');
    return {
      PATH: process.env.PATH ?? '', HOME: home, GBRAIN_HOME: home, TZ: 'UTC', LANG: 'C.UTF-8',
      GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SELF_UPGRADE_MODE: 'off', OLLAMA_BASE_URL: this.stub.url,
      GIT_AUTHOR_NAME: 'contract', GIT_AUTHOR_EMAIL: 'contract@example.com', GIT_COMMITTER_NAME: 'contract', GIT_COMMITTER_EMAIL: 'contract@example.com',
    };
  }

  private async run(command: string[], cwd = this.root): Promise<{ out: string; err: string; code: number }> {
    const child = Bun.spawn(command, { cwd, env: this.env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const timer = setTimeout(() => child.kill('SIGKILL'), COMMAND_MS);
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    clearTimeout(timer);
    return { out, err, code };
  }

  private get command() { return [process.execPath, '--no-env-file', join(this.options.checkout ?? resolve(import.meta.dir, '../../..'), 'src/cli.ts')]; }
  private cli(...args: string[]) { return this.run([...this.command, ...args]); }
  private spawn(log: string, ...args: string[]) {
    const out = Bun.file(join(this.root, log));
    return Bun.spawn([...this.command, ...args], { cwd: this.root, env: this.env, stdin: 'ignore', stdout: out, stderr: out });
  }

  /** A setup step has to work; otherwise the scenario could not run. */
  private async must(...args: string[]): Promise<string> {
    const { out, err, code } = await this.cli(...args);
    if (code !== 0) throw new Error(`gbrain ${args.join(' ')} exited ${code}\n${err.slice(-3000)}\n${out.slice(-2000)}`);
    return out;
  }

  private async git(dir: string, ...args: string[]) {
    const { out, err, code } = await this.run(['git', ...args], dir);
    if (code !== 0) throw new Error(`git ${args.join(' ')} exited ${code}\n${err}`);
    return out;
  }

  async start(): Promise<this> {
    mkdirSync(join(this.root, 'home'));
    this.database = this.options.engine === 'postgres' ? await this.options.createDatabase!() : null;
    await this.must('init', ...(this.database ? ['--url', this.database.url] : ['--pglite']), '--no-embedding', '--non-interactive', '--content-root', this.files, '--git', '--json');
    this.sources.set('default', this.files);
    for (const member of [...Object.values(MEMBERS), OWNER]) await this.must('access', 'member', 'add', member);
    await this.must('access', 'owner', 'set', OWNER);
    for (const [caller, member] of Object.entries(MEMBERS)) {
      const key = (await this.must('auth', 'create', `${caller}-key`, '--member', member)).match(/gbrain_[0-9a-f]{64}/)?.[0];
      if (!key) throw new Error(`no key was printed for ${member}`);
      this.keys.set(caller as Caller, key);
    }
    await this.must('config', 'set', 'brain.timezone', 'UTC'); // Unset, a notice about it comes and goes.
    await this.must('config', 'set', 'facts.extraction_model', 'ollama:contract-stub');
    return this;
  }

  /** Callers that ask at the same time share one server. */
  private async port(): Promise<number> {
    if (this.server && this.server.process.exitCode === null && !this.starting) return this.server.port;
    this.starting ??= this.startServer().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async startServer(): Promise<number> {
    const port = await freePort();
    const log = join(this.root, 'serve.log');
    const child = this.spawn('serve.log', 'serve', '--http', '--bind', '127.0.0.1', '--port', String(port), '--surface', 'full');
    this.server = { process: child, port };
    for (const deadline = Date.now() + SERVER_START_MS; Date.now() < deadline; await Bun.sleep(100)) {
      if (child.exitCode !== null) break;
      if ((await fetch(`http://127.0.0.1:${port}/health`).catch(() => null))?.ok) return port;
    }
    throw new Error(`gbrain serve did not start\n${readFileSync(log, 'utf8').slice(-3000)}`);
  }

  /** PGLite lets one process at its data, so sync, maintenance and some reads need the server stopped. */
  private async release() { if (this.options.engine === 'pglite') await this.stopServer(); }

  private async stopServer() {
    this.server?.process.kill('SIGTERM');
    await this.server?.process.exited;
    this.server = null;
  }

  private async rpc(caller: Caller, method: string, params: unknown): Promise<any> {
    const response = await fetch(`http://127.0.0.1:${await this.port()}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.keys.get(caller)}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const body = await response.text();
    const message = parsed(body) ?? parsed(body.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? '');
    if (!message) throw new Error(`${method} answered ${response.status}: ${body.slice(0, 500)}`);
    return message;
  }

  async call(caller: Caller, tool: string, args: Record<string, unknown>): Promise<Answer> {
    const message = await this.rpc(caller, 'tools/call', { name: tool, arguments: args });
    const text = JSON.stringify(message.result ?? message.error);
    const data = parsed(message.result?.content?.[0]?.text ?? '');
    const ok = !!message.result && message.result.isError !== true;
    return { ok, code: ok ? null : data?.code ?? data?.error ?? String(message.error?.code ?? 'error'), data, text };
  }

  async save(caller: Caller, route: string, page: SavedPage): Promise<Answer> {
    const { slug, content, revision } = page;
    switch (route) {
      case 'put_page': return this.call(caller, 'put_page', { slug, content, expected_revision: revision });
      case 'capture': return this.call(caller, 'capture', { slug, content, expected_revision: revision });
      case 'put_pages': {
        const answer = await this.call(caller, 'put_pages', { request_id: crypto.randomUUID(), pages: [{ slug, content, expected_revision: revision }] });
        const item = answer.data?.results?.[0] ?? answer.data?.pages?.[0];
        return item?.error || item?.code ? { ...answer, ok: false, code: item.code ?? item.error.code ?? item.error } : answer;
      }
      case 'upload': {
        const begun = await this.call(caller, 'begin_page_upload', { slug, mode: 'replace', total_bytes: Buffer.byteLength(content), sha256: sha256(content), expected_revision: revision, request_id: crypto.randomUUID() });
        if (!begun.ok) return begun;
        const upload_id = begun.data.upload_id;
        const characters = [...content];
        for (let part = 0; part * PART_CHARACTERS < characters.length; part++) {
          const text = characters.slice(part * PART_CHARACTERS, (part + 1) * PART_CHARACTERS).join('');
          const sent = await this.call(caller, 'upload_page_part', { upload_id, part, text, part_sha256: sha256(text) });
          if (!sent.ok) return sent;
        }
        return this.call(caller, 'commit_page_upload', { upload_id });
      }
    }
    throw new Error(`no save route ${route}`);
  }

  editWord(caller: Caller, slug: string, revision: string, from: string, to: string) {
    return this.call(caller, 'edit_page', { slug, expected_revision: revision, edits: [{ old_text: from, new_text: to }] });
  }

  async partialReads(caller: Caller, slug: string) {
    const window = await this.call(caller, 'get_page', { slug, lines: { from: 1, count: 20 } });
    const view = await this.call(caller, 'get_page', { slug });
    return [{ kind: 'a window', content: window.data?.window?.text }, { kind: 'the reading view', content: view.data?.compiled_truth ?? view.data?.window?.text }];
  }

  shorten(caller: Caller, { slug, content, revision }: SavedPage) {
    return this.call(caller, 'put_page', { slug, content, expected_revision: revision, allow_shrink: true });
  }

  append(caller: Caller, slug: string, text: string, requestId: string) {
    return this.call(caller, 'append_page', { slug, text, request_id: requestId });
  }

  async settled(caller: Caller, answer: Answer): Promise<Answer> {
    const unfinished = (a: Answer) => a.ok && a.data?.state && !['committed', 'completed'].includes(a.data.state) && a.data.request_id;
    for (const deadline = Date.now() + JOBS_MS; unfinished(answer) && Date.now() < deadline; await Bun.sleep(200)) {
      const now = await this.call(caller, 'get_write_request', { request_id: answer.data.request_id });
      answer = ['failed', 'conflict', 'cancelled'].includes(now.data?.state) ? { ...now, ok: false, code: now.data?.error?.code ?? now.data.write_error ?? now.data.state } : now;
    }
    if (unfinished(answer)) throw new Error(`a write never ended: ${answer.text.slice(0, 500)}`);
    return answer;
  }

  async ownerLinks(slug: string) {
    const out = await this.ownerRead('get_links', { slug }), into = await this.ownerRead('get_backlinks', { slug });
    const card = (await this.ownerRead('entity', { name: slug }))?.card;
    return [
      ...out.map((l: any) => `to ${l.to_slug}, ${l.link_type}`), ...into.map((l: any) => `from ${l.from_slug}, ${l.link_type}`),
      ...(card?.edges ?? []).filter((e: any) => e.since || e.until).map((e: any) => `dated ${e.direction} ${e.slug}, ${e.type}, ${e.since} to ${e.until}`),
    ].sort();
  }

  async ownerVersions(slug: string) { return (await this.ownerRead('get_versions', { slug, limit: 100 }) ?? []).length; }

  async ownerCall(tool: string, args: Record<string, unknown>): Promise<Answer> {
    const { out, err, code } = await this.cli('call', tool, JSON.stringify(args));
    const data = parsed(out) ?? parsed(out.slice(out.indexOf('{')));
    return { ok: code === 0, code: code === 0 ? null : data?.code ?? err.match(/\[([a-z_]+)\]/)?.[1] ?? `exit ${code}`, data, text: code === 0 ? out : `${out}${err}` };
  }

  /** A read the scenarios rely on: "busy" is tried again, and only "no such page" counts as no answer. */
  private async ownerRead(tool: string, args: Record<string, unknown>): Promise<any> {
    for (let attempt = 1; ; attempt++) {
      const { ok, code, data, text } = await this.ownerCall(tool, args);
      if (ok) return data;
      if (code === 'page_not_found') return null;
      if (attempt === READ_ATTEMPTS) throw new Error(`gbrain call ${tool} ${JSON.stringify(args)} failed with ${code}\n${text.slice(0, 2000)}`);
      await Bun.sleep(500 * attempt);
    }
  }

  async ownerPage(slug: string, source?: string) { return (await this.ownerPages([slug], source))[0]; }
  async ownerPages(slugs: readonly string[], source?: string): Promise<(OwnerPage | null)[]> {
    const where = source ? { source_id: source } : {};
    await this.release();
    const takes = Object.groupBy(await this.ownerRead('takes_list', { limit: 500, ...where }) as any[], take => take.page_slug as string);
    await this.port(); // With a server running, PGLite answers the remaining commands side by side.
    const pages: (OwnerPage | null)[] = [];
    let next = 0;
    const reader = async () => {
      for (let i = next++; i < slugs.length; i = next++) {
        const slug = slugs[i];
        const own = await this.ownerRead('get_page', { slug, ...where, include_content: true });
        if (!own) { pages[i] = null; continue; }
        const { facts } = await this.ownerRead('recall', { entity: slug, ...where });
        const events = await this.ownerRead('get_timeline', { slug });
        pages[i] = {
          text: own.content, tags: [...own.tags].sort(),
          facts: facts.map((f: any) => `${f.visibility}: ${f.fact}`).sort(),
          takes: (takes[slug] ?? []).map((t: any) => `${t.holder}: ${t.claim}`).sort(),
          events: events.map((e: any) => `${String(e.date).slice(0, 10)}: ${e.summary}`).sort(),
        };
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, slugs.length) }, reader));
    return pages;
  }

  async writeFile(path: string, bytes: string, source = 'default') {
    const target = join(this.sources.get(source)!, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  async readFile(path: string, source = 'default') {
    const target = join(this.sources.get(source)!, path);
    return existsSync(target) ? readFileSync(target, 'utf8') : null;
  }

  async removeFile(path: string, source = 'default') { rmSync(join(this.sources.get(source)!, path), { force: true }); }
  async listFiles() { return [...new Bun.Glob('**/*.md').scanSync(this.files)].sort(); }
  async touchFiles() { for (const path of await this.listFiles()) utimesSync(join(this.files, path), new Date(), new Date()); }

  async sync(): Promise<string> {
    await this.release();
    let said = '';
    for (const [source, dir] of this.sources) {
      await this.git(dir, 'add', '-A', '--', '*.md');
      const staged = await this.git(dir, 'diff', '--cached', '--name-only');
      if (staged.trim()) await this.git(dir, 'commit', '-qm', 'edit by hand');
      const { out, err, code } = await this.cli('sync', '--source', source, '--no-pull', '--json');
      if (parsed(out)?.class === 'host_only') throw new Error(`gbrain sync exited ${code}\n${out.slice(-3000)}`);
      said += `exit ${code}\n${out}\n${err}\n`;
    }
    await this.extract();
    return said;
  }

  private async extract() {
    if (this.options.engine === 'pglite') { await this.dream('--phase', 'facts_drain'); return; }
    this.worker ??= this.spawn('worker.log', 'jobs', 'work');
    for (const deadline = Date.now() + JOBS_MS; Date.now() < deadline; await Bun.sleep(250)) {
      const { queue_health: queue } = parsed((await this.cli('jobs', 'stats', '--json')).out) ?? {};
      if (queue && queue.waiting + queue.active === 0) return;
      if (this.worker.exitCode !== null) break;
    }
    throw new Error(`the job queue did not empty\n${readFileSync(join(this.root, 'worker.log'), 'utf8').slice(-3000)}`);
  }

  private async dream(...args: string[]) {
    await this.release();
    const { out, err, code } = await this.cli('dream', ...args, '--json');
    if (!parsed(out)?.phases) throw new Error(`gbrain dream ${args.join(' ')} exited ${code}\n${err.slice(-2000)}\n${out.slice(-2000)}`);
  }
  async maintain() { await this.dream(); await this.extract(); }

  async addSource(name: string) {
    const dir = join(this.root, name);
    mkdirSync(dir);
    await this.git(dir, 'init', '-q');
    writeFileSync(join(dir, 'README.md'), '# Second folder\n'); // A folder without committed content is refused.
    await this.git(dir, 'add', 'README.md');
    await this.git(dir, 'commit', '-qm', 'start');
    await this.must('sources', 'add', name, '--path', dir);
    this.sources.set(name, dir);
  }

  async close() {
    await this.starting?.catch(() => {});
    await this.stopServer();
    this.worker?.kill('SIGTERM');
    await this.worker?.exited;
    this.stub.stop();
    await this.database?.drop();
    if (!process.env.STORAGE_CONTRACT_KEEP) rmSync(this.root, { recursive: true, force: true });
    else console.error(`kept ${this.root}`);
  }
}

export function gbrain(options: GbrainOptions): Adapter {
  return {
    engine: options.engine, version: options.version,
    capabilities: new Set(['members', 'file-sync', 'extraction', 'maintenance'] as const),
    async open() {
      const brain = new GbrainBrain(options);
      try { return await brain.start(); } catch (error) { await brain.close(); throw error; }
    },
  };
}
