/**
 * What is saved through `gbrain` and its MCP server is found by meaning, with the real engine and a stand-in for the embedding model's server.
 *
 * 1. Protects: a saved or edited page is found by what it means without anybody doing anything, also after the model was away, and each passage is
 *    paid for once however many commands and servers run.
 * 2. Fails when: a page that was saved is only ever found by its words, an old text's meaning stays after an edit, or a passage is sent twice.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
if (!PROGRAM && process.env.GBRAIN_TEST_REQUIRE_RUST_NEXT === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_NEXT=1 needs GBRAIN_TEST_RUST_NEXT_BIN');
const home = mkdtempSync(join(tmpdir(), 'ee-'));
const [dir, repo] = [join(home, 'b'), join(home, 'pages')];
/** Water, or tea, or neither. */
const MEANINGS: Array<[RegExp, number[]]> = [[/boat|sail|harbour/, [1, 0.1, 0]], [/kettle|teapot|drink/, [0.1, 1, 0]]];
let server: { port: number; stop(force?: boolean): void };
let up = true;
/** How often each text was sent. */
const sent = new Map<string, number>();

async function gbrain(args: string[], stdin = '') {
  const { out, err, code } = await started(args, stdin).ended;
  if (code !== 0) throw new Error(`${args.join(' ')}: ${code}\n${err}\n${out}`);
  return out;
}
function started(args: string[], stdin?: string) {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, GBRAIN_EMBEDDING_MODEL: _e, ...rest } = process.env as Record<string, string>;
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: { ...rest, GBRAIN_HOME: home, LLAMA_SERVER_BASE_URL: `http://127.0.0.1:${server.port}/v1` }, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  if (stdin !== undefined) { p.stdin.write(stdin); p.stdin.end(); }
  return { p, ended: Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]).then(([out, err, code]) => ({ out, err, code })) };
}
/** The best page by meaning alone. */
const nearest = async (words: string) => (JSON.parse(await gbrain(['query', words, '--json'])) as Array<{ slug: string; votes?: unknown }>)[0]?.slug;
async function soon<T>(ask: () => Promise<T>, good: (said: T) => boolean): Promise<T> {
  for (const until = Date.now() + 30_000; ;) {
    const said = await ask();
    if (good(said) || Date.now() > until) return said;
    await Bun.sleep(200);
  }
}
const waiting = async () => JSON.parse(await gbrain(['embed', '--dry-run', '--json'])).left.passages as number;

describe.skipIf(!PROGRAM)('embedding with the real engine', () => {
  beforeAll(async () => {
    server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
      const texts = [((await req.json()) as { input: string | string[] }).input].flat();
      if (!up) return Response.json({ error: { message: 'gone' } }, { status: 401 });
      for (const t of texts) sent.set(t, (sent.get(t) ?? 0) + 1);
      return Response.json({ object: 'list', model: 'tiny', data: texts.map((t, index) => ({ object: 'embedding', index, embedding: MEANINGS.find(([of]) => of.test(t))?.[1] ?? [0, 0, 1] })), usage: { prompt_tokens: 1, total_tokens: 1 } });
    } }) as typeof server;
    mkdirSync(join(home, '.gbrain'));
    mkdirSync(repo);
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: dir, rust_next_bin: PROGRAM, embedding_model: 'llama-server:tiny', embedding_dimensions: 3, search_arms: 'vector' }));
    expect(Bun.spawnSync(['git', 'init', '-q', '-b', 'main', '.'], { cwd: repo }).exitCode).toBe(0);
    writeFileSync(join(home, 'sources.json'), JSON.stringify([{ source: 'default', root: repo, branch: 'main' }]));
    expect(await Bun.spawn([PROGRAM, 'create', dir, '--columns', '{"llama_server_tiny_3":3}', '--sources', join(home, 'sources.json')], { stdout: 'ignore' }).exited).toBe(0);
    writeFileSync(join(home, 'changes.jsonl'), `${JSON.stringify({ change: { PutSource: { id: 'default' } } })}\n`);
    writeFileSync(join(home, 'vectors.jsonl'), '');
    expect(await Bun.spawn([PROGRAM, 'load', dir, '--changes', join(home, 'changes.jsonl'), '--vectors', join(home, 'vectors.jsonl')], { stdout: 'ignore', stderr: 'inherit' }).exited).toBe(0);
  }, 60_000);
  afterAll(async () => { await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore', stderr: 'ignore' }).exited; server.stop(true); rmSync(home, { recursive: true, force: true }); });

  test('a saved page is found by meaning soon after, and so is an edited one', async () => {
    await gbrain(['put', 'boats'], '# Mine\n\nThe boat is red.\n');
    const put = JSON.parse(await gbrain(['put', 'things'], '# Other\n\nThe kettle is blue.\n'));
    expect(await soon(waiting, n => n === 0)).toBe(0);
    expect([await nearest('a harbour'), await nearest('something to drink')]).toEqual(['boats', 'things']);
    await gbrain(['edit', 'things', '--expected-revision', put.revision, '--edits', JSON.stringify([{ old_text: 'The kettle is blue.', new_text: 'Nothing here.' }])]);
    await gbrain(['put', 'pots'], '# Pots\n\nA teapot.\n');
    expect(await soon(waiting, n => n === 0)).toBe(0);
    expect(await nearest('something to drink')).toBe('pots');
  }, 120_000);

  test('while the model is away pages are saved, and said to be missing from the search, and then it catches up', async () => {
    up = false;
    await gbrain(['put', 'late'], '# Late\n\nWe sail at noon.\n');
    expect(await soon(async () => JSON.parse(await gbrain(['embed', '--dry-run', '--json'])).last_run.state, s => s === 'failed')).toBe('failed');
    expect(await waiting()).toBe(1);
    up = true;
    const asked = await started(['query', 'a harbour'], '').ended;
    expect(asked.err).toContain('[gbrain degraded: ');
    expect(await gbrain(['embed'])).toBe('Embedded: 1. Nothing is missing.\n');
    expect((JSON.parse(await gbrain(['query', 'a harbour', '--json'])) as Array<{ slug: string }>).slice(0, 2).map(r => r.slug).sort()).toEqual(['boats', 'late']);
  }, 120_000);

  test('servers and commands at once send each passage once', async () => {
    const servers = [started(['serve']), started(['serve'])];
    const rpc = (method: string, params: object, id?: number) => `${JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params })}\n`;
    servers.forEach(({ p }, s) => {
      p.stdin.write(rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1' } }, 1));
      for (let i = 0; i < 6; i++) p.stdin.write(rpc('tools/call', { name: 'put_page', arguments: { slug: `many/${s}-${i}`, content: `# Many\n\nServer ${s} wrote number ${i}.\n` } }, i + 2));
      p.stdin.flush();
    });
    await Promise.all([0, 1, 2].map(i => gbrain(['put', `many/cli-${i}`], `# Many\n\nA command wrote number ${i}.\n`)));
    const many = () => [...sent].filter(([text]) => / wrote number /.test(text));
    expect(await soon(async () => many().length, n => n === 15)).toBe(15);
    expect(await soon(waiting, n => n === 0)).toBe(0);
    for (const { p } of servers) p.stdin.end();
    for (const { ended } of servers) expect((await ended).code).toBe(0);
    expect(many().filter(([, times]) => times !== 1)).toEqual([]);
  }, 120_000);
});
