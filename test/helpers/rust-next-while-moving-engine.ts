/**
 * `gbrain engine move` and `gbrain engine back` while seven others save: commands, facts, a sync of a repository, and agents with one `gbrain serve` each that
 * nobody restarts.
 *
 * 1. Protects: every save that was confirmed is in the brain that is in use afterwards. One that comes too late is refused, and says so.
 * 2. Fails when: an engine that waited for the brain opens it after it was left, or anything else confirms a save into the brain that nobody uses any more.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The brain is PGLite, or the empty database GBRAIN_TEST_COPY_DATABASE_URL names.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ask } from '../../src/cli/rust-next/client.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
const url = process.env.GBRAIN_TEST_COPY_DATABASE_URL;
const ROUNDS = Number(process.env.GBRAIN_TEST_RACE_ROUNDS ?? 2);
const home = realpathSync(mkdtempSync(join(tmpdir(), 'wm-'))), vault = join(home, 'vault');
const folder = (round: number) => join(home, `r${round}`);
const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_SOURCE: _c, ...rest } = process.env as Record<string, string>;
const env = { ...rest, HOME: home, GBRAIN_HOME: home, GBRAIN_SEARCH_ARMS: 'keyword', GBRAIN_RUST_NEXT_BIN: PROGRAM };

async function gbrain(args: string[], stdin = '') {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}
async function done(args: string[], stdin = '') {
  const { out, err, code } = await gbrain(args, stdin);
  expect(code, `gbrain ${args.join(' ')}\n${out}\n${err}`).toBe(0);
}
const git = (...args: string[]) => Bun.spawnSync(['git', '-C', vault, ...args], { env }).exitCode === 0;

interface Save { who: string; page?: string; text: string; from: number; ok: boolean; said: string }
type Writer = (id: string) => Promise<Omit<Save, 'who' | 'from'>>;
let n = 0;
const page = (id: string, source = 'default') => ({ page: `${source}/race/${id}`, slug: `race/${id}`, source, text: `Made-up text ${id}.`, content: `# ${id}\n\nMade-up text ${id}.\n` });
const tea = (id: string) => `Zed likes tea number ${id}`;
/** 10 is a save that is accepted and waits. */
const isSaved = (code: number | null) => code === 0 || code === 10;
const put = (source: string): Writer => async id => {
  const { page: at, slug, text, content } = page(id, source), { code, err, out } = await gbrain(['put', slug, '--source', source], content);
  return { page: at, text, ok: isSaved(code), said: err + out };
};
const remember: Writer = async id => {
  const { code, err, out } = await gbrain(['remember', tea(id), '--entity', 'people/zed-example', '--provenance', 'made up', '--source-id', 'default']);
  return { text: tea(id), ok: isSaved(code), said: err + out };
};
const commitAndSync: Writer = async id => {
  const { page: at, slug, text, content } = page(id, 'vault'), file = `${slug}.md`;
  mkdirSync(join(vault, 'race'), { recursive: true });
  writeFileSync(join(vault, file), content);
  // The brain commits there too.
  for (let i = 0; !(git('add', '--', file) && git('commit', '-qm', 'By hand', '--', file)); i++) { expect(i).toBeLessThan(100); await Bun.sleep(100); }
  const { code, err, out } = await gbrain(['sync', '--source', 'vault', '--no-embed']);
  return { page: at, text, ok: code === 0, said: err + out };
};

/** An agent with a session of its own. */
function agent() {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve'], { env, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
  const lines = p.stdout.getReader();
  let text = '', id = 0;
  const say = (message: object) => p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const request = async (method: string, params: object) => {
    say({ id: ++id, method, params });
    for (;;) {
      while (!text.includes('\n')) {
        const { value, done: isOver } = await lines.read();
        if (isOver) throw new Error('gbrain serve ended');
        text += new TextDecoder().decode(value);
      }
      const [line] = text.split('\n', 1);
      text = text.slice(line!.length + 1);
      const answer = JSON.parse(line!) as { id?: number; result: { isError?: boolean; content: Array<{ text: string }> } };
      if (answer.id === id) return answer.result;
    }
  };
  const ready = request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1' } }).then(() => { say({ method: 'notifications/initialized' }); });
  let isFact = false;
  const saves: Writer = async at => {
    isFact = !isFact;
    const { page: there, slug, text: words, content } = page(at);
    const { isError, content: [said] } = await request('tools/call', isFact
      ? { name: 'remember', arguments: { fact: tea(at), entity: 'people/zed-example', provenance: 'made up', source_id: 'default' } }
      : { name: 'put_page', arguments: { slug, content, source_id: 'default' } });
    await Bun.sleep(100 + Math.random() * 300);
    return isFact ? { text: tea(at), ok: !isError, said: said!.text } : { page: there, text: words, ok: !isError, said: said!.text };
  };
  return { ready, saves, end: async () => { p.stdin.end(); await p.exited; } };
}
/** Everybody saves one after the other until he is told to stop. */
function everybody(writers: Record<string, Writer>) {
  const saves: Save[] = [];
  let isOn = true;
  const all = Object.entries(writers).map(async ([who, writer]) => {
    while (isOn) { const id = `${who}-${++n}`, from = Date.now(); saves.push({ who, from, ...await writer(id) }); }
  });
  return { saves, stop: async () => { isOn = false; await Promise.all(all); } };
}
const missing = (saves: Save[], pages: Map<string, string>, facts: Set<string>) =>
  saves.filter(s => s.ok && !(s.page ? pages.get(s.page)?.includes(s.text) : facts.has(s.text))).map(({ who, page: at, text }) => `${who}: ${at ?? text}`);
async function inOld<T>(what: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const engine = url ? new PostgresEngine() : new PGLiteEngine(), config = JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as { database_path?: string };
  await engine.connect(url ? { engine: 'postgres', database_url: url } : { engine: 'pglite', database_path: config.database_path });
  try { return await what(engine); } finally { await engine.disconnect(); }
}
async function lostInOld(saves: Save[]) {
  const [pages, facts] = await inOld(async e => [await e.executeRaw<{ page: string; text: string }>("SELECT source_id || '/' || slug AS page, compiled_truth AS text FROM pages WHERE deleted_at IS NULL"),
    await e.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE expired_at IS NULL')] as const);
  return missing(saves, new Map(pages.map(p => [p.page, p.text])), new Set(facts.map(f => f.fact)));
}
async function lostInRust(saves: Save[], dir: string) {
  const pages = new Map<string, string>(), facts = new Set<string>(), config = { dir, bin: PROGRAM };
  for (const { page: at, text } of saves.filter(s => s.ok)) {
    if (!at) {
      const said = JSON.stringify(await ask(config, { op: 'recall', caller: { local: true }, ask: { entity: 'people/zed-example', grep: text, limit: 100 } }));
      if (said.includes(text)) facts.add(text);
      continue;
    }
    const [source_id] = at.split('/', 1), slug = at.slice(source_id!.length + 1);
    const said = await ask(config, { op: 'do', caller: { local: true }, key: {}, name: 'get_page', params: { slug, source_id, include_content: true } }) as { answer?: { content: string } };
    if (said.answer) pages.set(at, said.answer.content);
  }
  return missing(saves, pages, facts);
}
/** Others are in the way of it now and then, and then it's run again. */
async function engine(...args: string[]) {
  for (let i = 1; ; i++) {
    const { code, err, out } = await gbrain(['engine', ...args]);
    if (code === 0) return;
    expect(i, `gbrain engine ${args.join(' ')}\n${out}\n${err}`).toBeLessThan(8);
    await Bun.sleep(500);
  }
}

describe.skipIf(!PROGRAM)('saves while a brain goes to the Rust engine and back', () => {
  afterAll(() => {
    for (let round = 1; round <= ROUNDS; round++) Bun.spawnSync([PROGRAM, 'stop', folder(round)]);
    rmSync(home, { recursive: true, force: true });
  });

  test('every confirmed one is in the brain that is in use afterwards, and one that comes too late is refused', async () => {
    mkdirSync(vault);
    writeFileSync(join(home, '.gitconfig'), '[user]\nname = Alice Example\nemail = alice@example.com\n');
    writeFileSync(join(vault, 'plain.md'), '# Plain\n\nNothing happens to it.\n');
    expect([git('init', '-q', '-b', 'main'), git('add', '-A'), git('commit', '-qm', 'First')]).toEqual([true, true, true]);
    if (url) {
      const e = new PostgresEngine();
      await e.connect({ engine: 'postgres', database_url: url });
      try { await e.executeRaw('DROP SCHEMA public CASCADE'); await e.executeRaw('CREATE SCHEMA public'); } finally { await e.disconnect(); }
    }
    await done(['init', ...(url ? ['--url', url] : ['--pglite']), '--no-embedding', '--non-interactive']);
    for (let i = 1; (await gbrain(['sources', 'add', 'vault', '--path', vault])).code !== 0; i++) { expect(i).toBeLessThan(10); await Bun.sleep(1000); }
    await done(['sync', '--source', 'vault', '--no-embed']);
    await done(['put', 'people/zed-example', '--source', 'default'], '# Zed Example\n\nA made-up person.\n');

    for (let round = 1; round <= ROUNDS; round++) {
      const dir = folder(round);
      // What came in with the last sync, and wasn't committed or read.
      git('add', '-A');
      git('commit', '-qm', 'The rest');
      await done(['sync', '--source', 'vault', '--no-embed']);
      // PGLite has room for one process, so there no agent has it open while others work.
      const before = url ? agent() : null;
      await before?.ready;
      const over = everybody({ clia: put('default'), clif: remember, ...(before ? { old: before.saves } : {}) });
      await Bun.sleep(1000 + Math.random() * 2000);
      await engine('move', '--to', dir, '--leave-out', 'tasks,proposals');
      await Bun.sleep(1500);
      await over.stop();
      await before?.end();
      expect([round, await lostInRust(over.saves, dir)]).toEqual([round, []]);

      const [a, b] = [agent(), agent()];
      await Promise.all([a.ready, b.ready]);
      const back = everybody({ clia: put('default'), clib: put('vault'), clif: remember, clig: remember, agenta: a.saves, agentb: b.saves, sync: commitAndSync });
      await Bun.sleep(2000 + Math.random() * 2000);
      await engine('back');
      const ended = Date.now();
      await Bun.sleep(4000);
      await back.stop();
      await Promise.all([a.end(), b.end()]);
      await done(['sync', '--source', 'vault', '--no-embed']);
      expect([round, await lostInOld([...over.saves, ...back.saves])]).toEqual([round, []]);
      const late = back.saves.filter(s => s.who.startsWith('agent') && s.from > ended);
      expect(late.length).toBeGreaterThan(0);
      for (const { ok, said } of late) expect([ok, said]).toEqual([false, expect.stringContaining('Restart this gbrain serve')]);
    }
  }, 1_800_000);
});
