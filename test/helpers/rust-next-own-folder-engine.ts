/**
 * `gbrain engine move` and `gbrain engine back` for the brain that `gbrain init` makes: gbrain keeps its pages as files too, in a folder that it made itself.
 *
 * 1. Protects: the brain everybody starts with can be moved and brought back, and afterwards its files say what its pages say.
 * 2. Fails when: such a brain is refused, a page saved on the Rust engine doesn't come back, or a file is missing, left behind or says something else.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The brain is PGLite, or the empty database GBRAIN_TEST_COPY_DATABASE_URL names.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { writeRows } from '../../src/core/brain-copy/bring-close.ts';
import { letThrough, readClosed } from '../../src/core/brain-copy/closed.ts';
import { parseMarkdown } from '../../src/core/markdown.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { admitPageMutation } from '../../src/core/persistence/page-mutations.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
const url = process.env.GBRAIN_TEST_COPY_DATABASE_URL;
const root = realpathSync(mkdtempSync(join(tmpdir(), 'of-')));
const homes: string[] = [];
type Row = Record<string, any>;

async function gbrain(home: string, args: string[], stdin = '', killAfter?: number) {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_SOURCE: _c, ...rest } = process.env as Record<string, string>;
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: { ...rest, HOME: home, GBRAIN_HOME: home, GBRAIN_SEARCH_ARMS: 'keyword', GBRAIN_RUST_NEXT_BIN: PROGRAM }, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const kill = killAfter === undefined ? undefined : setTimeout(() => p.kill('SIGKILL'), killAfter);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(kill);
  return { out, err, code };
}
async function done(home: string, args: string[], stdin = ''): Promise<string> {
  const { out, err, code } = await gbrain(home, args, stdin);
  expect(code, `gbrain ${args.join(' ')}\n${out}\n${err}`).toBe(0);
  return out;
}
const put = (home: string, slug: string, text: string, source = 'default') => done(home, ['put', slug, '--force', '--source', source], text);
const folder = (home: string) => [...new Bun.Glob('*/default').scanSync({ cwd: join(home, '.gbrain', 'content'), onlyFiles: false, absolute: true })][0]!;
const configOf = (home: string) => JSON.parse(readFileSync(join(home, '.gbrain', 'config.json'), 'utf8')) as Row;
async function inOld<T>(home: string, what: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const engine = url ? new PostgresEngine() : new PGLiteEngine(), config = configOf(home);
  await engine.connect(url ? { engine: 'postgres', database_url: url } : { engine: 'pglite', database_path: (config.moved_from ?? config).database_path });
  try { return await withEngineScope(engine, () => what(engine)); } finally { await engine.disconnect(); }
}

async function empty(...how: string[]): Promise<string> {
  const home = join(root, `h${homes.length + 1}`);
  homes.push(home);
  mkdirSync(home);
  if (url) {
    const engine = new PostgresEngine();
    await engine.connect({ engine: 'postgres', database_url: url });
    try { await engine.executeRaw('DROP SCHEMA public CASCADE'); await engine.executeRaw('CREATE SCHEMA public'); } finally { await engine.disconnect(); }
  }
  await done(home, ['init', ...(url ? ['--url', url] : ['--pglite']), '--no-embedding', '--non-interactive', ...how]);
  return home;
}
async function brain(): Promise<string> {
  const home = await empty();
  await done(home, ['sources', 'add', 'desk']);
  await put(home, 'people/alice-example', '---\ntitle: Alice\ntype: person\n---\n\nAlice works at Acme.\n\n<!-- timeline -->\n\n- 2026-01-01 | Met.\n');
  await done(home, ['remember', 'Alice likes tea', '--entity', 'people/alice-example', '--provenance', 'chat', '--source', 'default']);
  for (const slug of ['same', 'changes', 'closes', 'goes', 'purged', 'moves', 'returns', 'gone']) await put(home, `notes/${slug}`, `# ${slug}\n\nThe page ${slug}.\n`);
  for (const slug of ['secret', 'opens']) await put(home, `notes/${slug}`, `---\nvisibility: private\n---\n# ${slug}\n\nThe page ${slug}.\n`);
  await put(home, 'notes/arrives', '# arrives\n\nThe page arrives.\n', 'desk');
  await done(home, ['delete', 'notes/gone', '--force', '--source', 'default']);
  return home;
}
const over = (home: string, killAfter?: number) => gbrain(home, ['engine', 'move', '--to', join(home, 'rust')], '', killAfter);

async function move(home: string, slug: string, from: string, to: string): Promise<void> {
  const seen = JSON.parse(await done(home, ['pages', 'move', slug, '--from', from, '--to', to, '--json'])) as Row;
  expect(seen.blocked ?? []).toEqual([]);
  await done(home, ['pages', 'move', slug, '--from', from, '--to', to, '--apply', '--expect', seen.hash ?? seen.expect]);
}
async function work(home: string): Promise<void> {
  await put(home, 'notes/changes', '# changes\n\nIt says something else.\n');
  await put(home, 'notes/closes', '---\nvisibility: private\n---\n# closes\n\nThe page closes.\n');
  await put(home, 'notes/opens', '---\nvisibility: world\n---\n# opens\n\nThe page opens.\n');
  await put(home, 'notes/new', '# new\n\nThe page new.\n');
  await put(home, 'notes/new-secret', '---\nvisibility: private\n---\n# new-secret\n\nThe page new-secret.\n');
  await put(home, 'people/alice-example', '---\ntitle: Alice\ntype: person\n---\n\nAlice works at Acme, still.\n\n<!-- timeline -->\n\n- 2026-01-01 | Met.\n');
  await done(home, ['remember', 'Alice plays chess', '--entity', 'people/alice-example', '--provenance', 'chat', '--source', 'default']);
  await done(home, ['delete', 'notes/goes', '--force', '--source', 'default']);
  await done(home, ['delete', 'notes/purged', '--purge', '--force', '--source', 'default']);
  await done(home, ['delete', 'notes/returns', '--force', '--source', 'default']);
  await done(home, ['restore', 'notes/returns', '--source', 'default']);
  await move(home, 'notes/moves', 'default', 'desk');
  await move(home, 'notes/arrives', 'desk', 'default');
}

/** The files of the folder say what the pages of its source say, and there are no others. */
async function expectTheWork(home: string): Promise<void> {
  const { pages, facts } = await inOld(home, async e => ({
    pages: await e.executeRaw<Row>("SELECT source_id, slug, title, compiled_truth, timeline, frontmatter, source_path FROM pages WHERE deleted_at IS NULL AND type <> 'skill' ORDER BY source_id, slug"),
    facts: await e.executeRaw<Row>('SELECT fact FROM facts WHERE expired_at IS NULL ORDER BY fact'),
  }));
  const names = pages.map(p => `${p.source_id}/${p.slug}`);
  expect(names).toEqual([...['arrives', 'changes', 'closes', 'new', 'new-secret', 'opens', 'returns', 'same', 'secret'].map(n => `default/notes/${n}`), 'default/people/alice-example', 'desk/notes/moves']);
  expect(facts.map(f => f.fact)).toEqual(['Alice likes tea', 'Alice plays chess']);
  const text = (slug: string) => pages.find(p => p.slug === slug)!;
  expect(text('notes/changes').compiled_truth).toContain('something else');
  expect(text('people/alice-example').compiled_truth).toContain('Acme, still.');
  expect(['closes', 'new-secret', 'secret', 'opens', 'new'].map(n => text(`notes/${n}`).frontmatter.visibility === 'private')).toEqual([true, true, true, false, false]);
  const files = [...new Bun.Glob('{notes,people}/**/*.md').scanSync(folder(home))].map(f => f.replace(/\.md$/, '')).sort();
  expect(files).toEqual(pages.filter(p => p.source_id === 'default').map(p => p.slug).sort());
  for (const p of pages.filter(x => x.source_id === 'default')) {
    const said = parseMarkdown(readFileSync(join(folder(home), `${p.slug}.md`), 'utf8'));
    expect([p.slug, said.compiled_truth.trim(), said.timeline.trim(), said.frontmatter.visibility]).toEqual([p.slug, p.compiled_truth.trim(), p.timeline.trim(), p.frontmatter.visibility]);
  }
}

describe.skipIf(!PROGRAM)('the brain that gbrain init makes', () => {
  afterAll(() => {
    for (const home of homes) Bun.spawnSync([PROGRAM, 'stop', join(home, 'rust')]);
    rmSync(root, { recursive: true, force: true });
  });

  test('goes over and back, and its files say what its pages say', async () => {
    const home = await brain();
    const set = (key: string, value: string) => done(home, ['config', 'set', key, value]);
    await set('search.reranker.enabled', 'false');
    await set('search.mode', 'conservative');
    await set('search.reranker.top_n_in', '7');
    const before = configOf(home);
    const there = await over(home);
    expect([there.code, there.err]).toEqual([0, expect.any(String)]);
    expect(configOf(home).engine).toBe('rust-next');
    expect(configOf(home).search).toMatchObject({ mode: 'conservative', reranker: { enabled: false, top_n_in: 7 } });
    await set('search.mode', 'tokenmax');
    await set('context.private_notes', 'false');
    await done(home, ['config', 'unset', 'search.reranker.top_n_in']);
    await work(home);
    const back = await gbrain(home, ['engine', 'back']);
    expect([back.code, back.out, back.err]).toEqual([0, expect.stringContaining('is in this brain'), expect.any(String)]);
    await expectTheWork(home);
    const said = await inOld(home, async e => Promise.all(['search.reranker.enabled', 'search.mode', 'search.reranker.top_n_in', 'context.private_notes'].map(key => e.getConfig(key))));
    expect(said).toEqual(['false', 'tokenmax', null, 'false']);
    expect([configOf(home).engine, configOf(home).search?.mode, configOf(home).context?.private_notes]).toEqual([before.engine, undefined, undefined]);
    // Every file is as gbrain left it, so the next save takes it.
    for (const slug of ['same', 'changes', 'closes', 'opens', 'arrives', 'returns']) await put(home, `notes/${slug}`, `# ${slug}\n\nSaved again.\n`);
    await done(home, ['restore', 'notes/gone', '--force', '--source', 'default']);
    expect(existsSync(join(folder(home), 'notes/gone.md'))).toBe(true);
  }, 300_000);

  test('a private fact that was replaced there is struck out of its page and its file once, also when the way back was stopped', async () => {
    const home = await brain();
    const about = ['--entity', 'people/alice-example', '--provenance', 'chat', '--visibility', 'private', '--source-id', 'default'];
    await done(home, ['remember', 'Alice wants to leave quietly', ...about]);
    expect((await over(home)).code).toBe(0);
    const facts = JSON.parse(await done(home, ['recall', '--entity', 'people/alice-example', '--source', 'default', '--json'])).facts as Row[];
    await done(home, ['remember', 'Alice wants to stay', ...about, '--replaces', String(facts.find(f => f.fact === 'Alice wants to leave quietly')!.id)]);
    let stopped = 0;
    for (let after = 400; ; after += 200, stopped++) {
      const { code, err } = await gbrain(home, ['engine', 'back'], '', after);
      if (code === 0 || configOf(home).engine !== 'rust-next') break;
      expect(after, err).toBeLessThan(60_000);
    }
    expect(stopped).toBeGreaterThan(1);
    const check = async () => {
      const { page, valid } = await inOld(home, async e => ({
        page: (await e.executeRaw<Row>("SELECT compiled_truth AS text FROM pages WHERE slug = 'people/alice-example'"))[0]!.text as string,
        valid: (await e.executeRaw<Row>("SELECT fact, visibility FROM facts WHERE expired_at IS NULL ORDER BY fact")).map(f => [f.fact, f.visibility]),
      }));
      expect(valid).toEqual([['Alice likes tea', 'world'], ['Alice wants to stay', 'private']]);
      expect(page.match(/leave quietly/g)).toEqual(['leave quietly']);
      expect(page).toMatch(/\| ~~Alice wants to leave quietly~~ \|.*\| private \|.*superseded on the Rust engine/);
      expect(page.match(/superseded on the Rust engine/g)).toHaveLength(1);
      expect(parseMarkdown(readFileSync(join(folder(home), 'people/alice-example.md'), 'utf8')).compiled_truth.trim()).toBe(page.trim());
    };
    await check();
    await done(home, ['append', 'people/alice-example', '--source', 'default'], 'She rows too.\n');
    await check();
  }, 300_000);

  test('comes back too when the folder was changed by hand, and what was in it is kept beside', async () => {
    const home = await brain();
    expect((await over(home)).code).toBe(0);
    await work(home);
    const at = (slug: string) => join(folder(home), `${slug}.md`);
    const edited = ['notes/changes', 'notes/closes', 'notes/goes', 'notes/purged', 'notes/moves', 'notes/new', 'notes/arrives'];
    for (const slug of edited) writeFileSync(at(slug), `# By hand\n\nSomebody wrote this into ${slug}.\n`);
    rmSync(at('people/alice-example'));
    const back = await gbrain(home, ['engine', 'back']);
    expect([back.code, back.out, back.err]).toEqual([0, expect.stringContaining('is in this brain'), expect.any(String)]);
    await expectTheWork(home);
    const beside = join(home, '.gbrain', 'moved-back');
    const kept = [...new Bun.Glob('**/*.md').scanSync(beside)].map(f => readFileSync(join(beside, f), 'utf8')).sort();
    expect(kept).toEqual(edited.map(slug => `# By hand\n\nSomebody wrote this into ${slug}.\n`).sort());
    for (const slug of edited) expect(back.err).toContain(`default/${slug}: its file was changed in the folder`);
  }, 300_000);

  test('keeps a field that somebody wrote into the file of a page that moves away, and a save that was set aside', async () => {
    const home = await brain();
    expect((await over(home)).code).toBe(0);
    await move(home, 'notes/moves', 'default', 'desk');
    const file = join(folder(home), 'notes/moves.md');
    writeFileSync(file, readFileSync(file, 'utf8').replace(/^---\n/, '---\nsummary: Written by hand\n'));
    expect(readFileSync(file, 'utf8')).toContain('Written by hand');
    // Somebody's editor puts the older text back over a save, so the save is set aside.
    const repo = join(home, 'rust', 'files', 'default'), git = (...args: string[]) => {
      const p = Bun.spawnSync(['git', '-c', 'user.name=A', '-c', 'user.email=a@example.com', '-C', repo, ...args]);
      expect(p.exitCode, p.stderr.toString()).toBe(0);
      return p.stdout.toString();
    };
    const older = readFileSync(join(repo, 'notes/same.md'), 'utf8');
    await put(home, 'notes/same', '# same\n\nThis was set aside.\n');
    for (let i = 0; i < 100 && !git('show', 'HEAD:notes/same.md').includes('set aside'); i++) await Bun.sleep(100);
    writeFileSync(join(repo, 'notes/same.md'), older);
    git('commit', '-qm', 'by hand', '--', 'notes/same.md');
    const back = await gbrain(home, ['engine', 'back']);
    expect([back.code, back.out, back.err]).toEqual([0, expect.stringContaining('is in this brain'), expect.any(String)]);
    const beside = join(home, '.gbrain', 'moved-back');
    const kept = [...new Bun.Glob('**/*.md').scanSync(beside)].sort();
    expect(kept.map(f => f.replace(/\.[0-9a-f]{8}\.md$/, ''))).toEqual(['default/notes/moves', 'default/notes/same']);
    const texts = kept.map(f => readFileSync(join(beside, f), 'utf8'));
    expect(texts).toEqual([expect.stringContaining('summary: Written by hand'), expect.stringContaining('This was set aside.')]);
    expect(existsSync(file)).toBe(false);
    expect(back.err).toContain('default/notes/same: a save of it was set aside on the Rust engine');
  }, 300_000);

  for (const [where, how] of [['in the database alone', ['--db-only']], ['with a folder', []]] as const) test(`a fact that was forgotten before the move stays forgotten, ${where}`, async () => {
    const home = await empty(...how), page = 'companies/widget-co', text = 'Widget gives an 8% discount';
    await put(home, page, '---\ntitle: Widget\ntype: company\n---\n\nWidget sells paper.\n');
    await done(home, ['remember', text, '--entity', page, '--provenance', 'chat', '--source', 'default']);
    const all = () => inOld(home, e => e.executeRaw<Row>('SELECT id, fact, visibility, expired_at IS NOT NULL AS ended FROM facts ORDER BY id'));
    await done(home, ['forget', String((await all())[0]!.id)]);
    const before = await all();
    expect(before).toEqual([expect.objectContaining({ fact: text, visibility: 'world', ended: true })]);
    expect((await over(home)).code).toBe(0);
    const there = (await done(home, ['get', page])).replace(/^\[gbrain\].*\n/gm, '');
    expect(there).toContain(`~~${text}~~`);
    await put(home, page, there.replace('sells paper.', 'sells paper and ink.'));
    const back = await gbrain(home, ['engine', 'back']);
    expect([back.code, back.err]).toEqual([0, expect.not.stringContaining(page)]);
    expect(await all()).toEqual(before);
    const now = await done(home, ['get', page]);
    expect(now).toContain('sells paper and ink.');
    expect(now).toContain(`| 1 | ~~${text}~~ | fact | 1.0 | world |`);
    expect(await done(home, ['recall', '--entity', page])).not.toContain('discount');
  }, 300_000);

  test('an older text that somebody saves on the Rust engine brings no forgotten fact back, and pages of a known kind come back', async () => {
    const home = await empty('--db-only'), page = 'companies/widget-co', text = 'Widget gives an 8% discount';
    await put(home, page, '---\ntitle: Widget\ntype: company\n---\n\nWidget sells paper.\n');
    const later = ['Widget closes on Sundays', 'Widget moves in May'];
    for (const fact of [text, ...later]) await done(home, ['remember', fact, '--entity', page, '--provenance', 'chat', '--source', 'default']);
    const older = (await done(home, ['get', page])).replace(/^\[gbrain\].*\n/gm, '');
    const all = () => inOld(home, e => e.executeRaw<Row>('SELECT id, fact, visibility, expired_at IS NOT NULL AS ended FROM facts ORDER BY id'));
    await done(home, ['forget', String((await all())[0]!.id)]);
    const before = await all();
    expect((await over(home)).code).toBe(0);
    expect(older).toContain(`| 1 | ${text} |`);
    await put(home, page, older.replace('sells paper.', 'sells paper and ink.'));
    // Two more are forgotten there, and an older text has one of them again, with something new beside it.
    for (const fact of later) {
      const { facts } = JSON.parse(await done(home, ['recall', '--entity', page, '--json'])) as { facts: Array<{ id: string; fact: string }> };
      await done(home, ['forget', String(facts.find(f => f.fact === fact)!.id)]);
    }
    const now2 = (await done(home, ['get', page])).replace(/^\[gbrain\].*\n/gm, '');
    expect(now2).toContain(`~~${later[1]}~~`);
    await put(home, page, now2.replace(new RegExp(`.*~~${later[0]}~~.*`), `| 2 | ${later[0]} | fact | 1.0 | world | medium |  |  | chat | since June |`));
    expect(await done(home, ['recall', '--entity', page])).not.toContain('Widget');
    await put(home, 'companies/acme-example', '---\ntitle: Acme\ntype: company\n---\n\nAcme buys paper.\n');
    await put(home, 'companies/bare', 'Buys ink.\n');
    const back = await gbrain(home, ['engine', 'back']);
    expect([back.code, back.err]).toEqual([0, expect.not.stringContaining('companies/')]);
    expect((await all()).filter(f => f.id === before[0]!.id)).toEqual([before[0]]);
    expect((await all()).every(f => f.ended === true)).toBe(true);
    const now = await done(home, ['get', page]);
    expect(now).toContain('sells paper and ink.');
    expect(now).toContain('since June');
    for (const fact of [text, ...later]) {
      expect(now).toContain(`| ~~${fact}~~ |`);
      const again = await gbrain(home, ['remember', fact, '--entity', page, '--provenance', 'chat', '--source', 'default']);
      expect([again.code === 0, again.err + again.out]).toEqual([false, expect.stringContaining('fact_withdrawn')]);
    }
    expect(await done(home, ['get', 'companies/acme-example'])).toContain('Acme buys paper.');
  }, 300_000);

  test.each(['closed there and struck out', 'forgotten here, then written there as alive for its owner', 'forgotten here, then written there as alive for everybody', 'forgotten here, then written there as alive for its owner and struck out', 'forgotten here on a private page that opens there', 'forgotten here as a private one, then written there as alive for everybody', 'forgotten here, then written there as alive with another number for everybody'])('a fact that is private on the Rust engine comes back private though its row there is an open one: %s', async (how) => {
    const home = await empty(), page = 'companies/widget-co', text = 'Widget gives an 8% discount', secret = 'told in confidence';
    const isForgotten = how.startsWith('forgotten'), opens = how.endsWith('opens there'), ends = how.endsWith('struck out'), isOpen = how.endsWith('everybody');
    await put(home, page, '---\ntitle: Widget\ntype: company\n---\n\nWidget sells paper.\n');
    await done(home, ['remember', text, '--entity', page, '--provenance', 'chat', '--source', 'default', ...(how.includes('as a private one') ? ['--visibility', 'private'] : [])]);
    const shown = async () => (await done(home, ['get', page])).replace(/^\[gbrain\].*\n/gm, '');
    if (isForgotten) {
      const [fact] = await inOld(home, e => e.executeRaw<Row>('SELECT id FROM facts'));
      await done(home, ['forget', String(fact!.id)]);
    }
    if (opens) await put(home, page, (await shown()).replace(/^---\n/, '---\nvisibility: private\n'));
    expect((await over(home)).code).toBe(0);
    const repo = join(home, 'rust', 'files', 'default'), file = join(repo, `${page}.md`);
    const row = (all: string) => all.split('\n').find(l => l.includes(text))!;
    const byHand = async (change: (row: string) => string) => {
      const was = readFileSync(file, 'utf8'), had = row(was) as string | undefined, now = change(had ?? `| 1 | ~~${text}~~ | fact | 1.0 | world | medium |  |  | chat |  |`);
      expect(now).not.toBe(had!);
      writeFileSync(file, had === undefined ? was.replace(/^(\|--.*\n)/m, `$1${now}\n`) : was.replace(had, now));
      const p = Bun.spawnSync(['git', '-c', 'user.name=A', '-c', 'user.email=a@example.com', '-C', repo, 'commit', '-qm', 'by hand', '--', `${page}.md`]);
      expect(p.exitCode, p.stderr.toString()).toBe(0);
      for (let i = 0; i < 100 && !(await shown()).includes(now); i++) await Bun.sleep(200);
      expect(await shown()).toContain(now);
    };
    if (opens) {
      await put(home, page, (await shown()).replace(/visibility: private/, 'visibility: world'));
      expect(row(await shown())).toContain(`~~${text}~~`);
    } else {
      await byHand(r => r.replace(`~~${text}~~`, text).replace('| world |', isOpen ? '| world |' : '| private |').replace(/\|[^|]*\|$/, `| ${secret} |`).replace(/^\| 1 \|/, how.includes('another number') ? '| 2 |' : '| 1 |'));
      if (ends) await byHand(r => r.replace(text, `~~${text}~~`).replace('| private |', '| world |'));
    }
    const back = await gbrain(home, ['engine', 'back']);
    expect([back.code, back.err]).toEqual([0, expect.any(String)]);
    const [now] = await inOld(home, e => e.executeRaw<Row>(`SELECT compiled_truth AS text, frontmatter->>'visibility' AS visibility FROM pages WHERE slug = '${page}'`));
    expect(now!.visibility).not.toBe('private');
    const rows = String(now!.text).split('\n').filter(l => l.includes(text));
    expect(rows.filter(l => !l.includes('| private |'))).toEqual([]);
    if (!opens) expect(rows.some(l => l.includes(secret))).toBe(true);
    expect(rows.every(l => l.includes('~~'))).toBe(isForgotten || ends);
  }, 300_000);

  const factsOf = (home: string) => inOld(home, e => e.executeRaw<Row>('SELECT id, fact, visibility, source_id, expired_at IS NOT NULL AS ended FROM facts ORDER BY id'));
  const forgetThere = async (home: string, page: string, text: string) => {
    const { facts } = JSON.parse(await done(home, ['recall', '--entity', page, '--json'])) as { facts: Array<{ id: string; fact: string }> };
    await done(home, ['forget', String(facts.find(f => f.fact === text)!.id)]);
  };
  const remember = (page: string, text: string, ...more: string[]) => ['remember', text, '--entity', page, '--provenance', 'chat', '--source', 'default', ...more];
  const shownOf = async (home: string, page: string, ...more: string[]) => (await done(home, ['get', page, ...more])).replace(/^\[gbrain\].*\n/gm, '');

  test('what was forgotten on the Rust engine is forgotten for good, although its row was taken out or its file here was changed by hand', async () => {
    const home = await empty(), page = 'companies/widget-co', other = 'companies/acme-example';
    for (const slug of [page, other]) await put(home, slug, `---\ntitle: ${slug}\ntype: company\n---\n\nSells paper.\n`);
    await done(home, remember(page, 'Widget moves in May'));
    await done(home, remember(other, 'Acme closes on Sundays'));
    expect((await over(home)).code).toBe(0);
    await done(home, remember(page, 'Widget hires in June'));
    for (const text of ['Widget moves in May', 'Widget hires in June']) await forgetThere(home, page, text);
    await done(home, remember('alice', 'Works at Acme'));
    await forgetThere(home, 'alice', 'Works at Acme');
    await put(home, page, (await shownOf(home, page)).replace(/^.*~~Widget.*\n/gm, ''));
    await forgetThere(home, other, 'Acme closes on Sundays');
    await put(home, other, (await shownOf(home, other)).replace(/^.*~~Acme.*$/m, '| 1 | Acme closes on Sundays | fact | 1.0 | world | medium |  |  | chat | since June |'));
    writeFileSync(join(folder(home), `${other}.md`), '# By hand\n\nSomebody wrote this.\n');
    const back = await gbrain(home, ['engine', 'back']);
    expect([back.code, back.err]).toEqual([0, expect.any(String)]);
    expect((await factsOf(home)).filter(f => !f.ended)).toEqual([]);
    await put(home, 'people/alice', '# Alice\n');
    for (const [slug, text] of [['people/alice', 'Works at Acme'], [page, 'Widget moves in May'], [page, 'Widget hires in June'], [other, 'Acme closes on Sundays']] as const) {
      const again = await gbrain(home, remember(slug, text));
      expect([text, again.code === 0, again.err + again.out]).toEqual([text, false, expect.stringContaining('fact_withdrawn')]);
    }
  }, 300_000);

  /** Somebody writes a row into the page's file there and commits it. */
  const tableByHand = async (home: string, page: string, sells: string, text: string, between = '') => {
    const repo = join(home, 'rust', 'files', 'default'), file = join(repo, `${page}.md`);
    const start = readFileSync(file, 'utf8').split('## Facts')[0]!.replace(/sells \w+/, `sells ${sells}`);
    writeFileSync(file, `${start}\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n`
      + `| 2 | ${text} | fact | 1.0 | world | medium |  |  | chat | told in confidence |\n${between}<!--- gbrain:facts:end -->\n`);
    const p = Bun.spawnSync(['git', '-c', 'user.name=A', '-c', 'user.email=a@example.com', '-C', repo, 'commit', '-qm', 'by hand', '--', `${page}.md`]);
    expect(p.exitCode, p.stderr.toString()).toBe(0);
    for (let i = 0; i < 100 && !(await shownOf(home, page)).includes(`sells ${sells}`); i++) await Bun.sleep(200);
    expect(await shownOf(home, page)).toContain(`sells ${sells}`);
  };

  test('a fact that was made and forgotten on the Rust engine stays forgotten, whomever it was about and whatever its page says now', async () => {
    const home = await empty(), page = 'companies/widget-co', twin = 'companies/acme-example', torn = 'companies/torn', text = 'Works at Acme';
    for (const slug of [page, twin, torn]) await put(home, slug, `---\ntitle: ${slug}\n---\n\nIt sells paper.\n`);
    await done(home, remember(twin, 'Acme closes on Sundays'));
    await done(home, remember(twin, 'Acme closes on Sundays', '--visibility', 'private'));
    expect((await factsOf(home)).map(f => f.visibility)).toEqual(['world', 'private']);
    const older = await shownOf(home, twin);
    expect((await over(home)).code).toBe(0);
    await done(home, remember('alice', text));
    await forgetThere(home, 'alice', text);
    await done(home, remember(torn, 'It hires in June'));
    await forgetThere(home, torn, 'It hires in June');
    const log = () => Bun.spawnSync(['git', '-C', join(home, 'rust', 'files', 'default'), 'show', `HEAD:${torn}.md`]).stdout.toString();
    for (let i = 0; i < 100 && !log().includes('~~It hires in June~~'); i++) await Bun.sleep(200);
    await tableByHand(home, torn, 'glue', 'It hires in June', `| 3 | ${text} | fact | 1.0 | world | medium |  |  | chat |  |\nA note between the rows.\n`);
    const facts = (JSON.parse(await done(home, ['recall', '--entity', twin, '--json'])) as { facts: Row[] }).facts;
    await done(home, ['forget', String(facts.find(f => f.visibility === 'world')!.id)]);
    await put(home, twin, older.split('\n').filter(l => !l.includes('| private |')).join('\n').replace('sells paper', 'sells ink'));
    const back = await gbrain(home, ['engine', 'back']);
    expect([back.code, back.err]).toEqual([0, expect.stringContaining(`default/${torn}: this brain doesn't take it`)]);
    expect((await factsOf(home)).filter(f => !f.ended).map(f => [f.fact, f.visibility])).toEqual([['Acme closes on Sundays', 'private']]);
    // The page that this brain didn't take says it about somebody else, so nobody is kept from saying it.
    expect((await inOld(home, e => e.executeRaw<Row>('SELECT subject FROM fact_withdrawals'))).map(w => w.subject).sort()).toEqual(['alice', twin, torn].sort());
    for (const [slug, said] of [[torn, 'It hires in June'], [twin, 'Acme closes on Sundays']] as const) {
      const again = await gbrain(home, remember(slug, said));
      expect([said, again.code === 0, again.err + again.out]).toEqual([said, false, expect.stringContaining('fact_withdrawn')]);
    }
  }, 300_000);

  test('what was forgotten on a private page stays forgotten, and what a page took along is not forgotten where it went', async () => {
    const home = await empty(), [gone, opens, stays, leaves, about, open] = ['notes/gone', 'notes/opens', 'notes/stays', 'notes/meeting', 'companies/acme-example', 'companies/widget-co'] as const, text = 'It hires in June';
    await done(home, ['sources', 'add', 'desk']);
    for (const slug of [gone, opens, stays, leaves, about, open]) await put(home, slug, `---\ntitle: ${slug}\n${slug === leaves || slug.startsWith('companies/') ? '' : 'visibility: private\n'}---\n\nIt sells paper.\n`);
    for (const [slug, said] of [[gone, 'It moves in May'], [opens, 'It moves in July'], [stays, 'It moves in August'], [leaves, text], [open, 'It rests on Mondays']] as const) await done(home, remember(slug, said));
    // As older brains have them: open facts on a page that is private, and one about another page than its own.
    await inOld(home, e => writeRows(e, async tx => {
      await tx.executeRaw("UPDATE facts SET visibility = 'world'");
      await tx.executeRaw('UPDATE facts SET entity_slug = $1 WHERE source_markdown_slug = $2', [about, leaves]);
    }));
    expect((await factsOf(home)).filter(f => !f.ended).map(f => f.visibility)).toEqual(['world', 'world', 'world', 'world', 'world']);
    expect((await over(home)).code).toBe(0);
    for (const [slug, said] of [[gone, 'It moves in May'], [opens, 'It moves in July']] as const) {
      await forgetThere(home, slug, said);
      const now = await shownOf(home, slug);
      // Without its row; the one that opens has to keep the empty table.
      await put(home, slug, slug === opens ? now.replace(/^\| *\d+ *\|.*\n/gm, '').replace('visibility: private', 'visibility: world') : now.split('## Facts')[0]!);
    }
    // About nobody, so for every page, also one that nobody touched.
    const { id } = JSON.parse(await done(home, ['remember', 'It moves in August', '--provenance', 'chat', '--source', 'default', '--visibility', 'private', '--json'])) as { id: string };
    await done(home, ['forget', id]);
    // The private twin of one that is open is forgotten, and that one is only taken out of its page.
    const twin = JSON.parse(await done(home, [...remember(open, 'It rests on Mondays', '--visibility', 'private'), '--json'])) as { id: string };
    await done(home, ['forget', twin.id]);
    await put(home, open, (await shownOf(home, open)).replace(/^\| *\d+ *\|.*\n/gm, ''));
    await move(home, leaves, 'default', 'desk');
    await done(home, remember(about, text));
    await forgetThere(home, about, text);
    // One that is replaced where its page went, and forgotten for everybody where it came from.
    await done(home, ['remember', 'It closes in June', '--entity', leaves, '--provenance', 'chat', '--source', 'desk']);
    const all = JSON.parse(await done(home, ['remember', 'It closes in June', '--provenance', 'chat', '--source', 'default', '--json'])) as { id: string };
    await done(home, ['forget', all.id]);
    const back = await gbrain(home, ['engine', 'back']);
    expect([back.code, back.err]).toEqual([0, expect.any(String)]);
    expect((await factsOf(home)).filter(f => !f.ended).map(f => [f.source_id, f.fact])).toEqual([['desk', text], ['desk', 'It closes in June']]);
    expect(await inOld(home, e => e.executeRaw("SELECT 1 FROM fact_withdrawals WHERE source_id = 'desk'"))).toEqual([]);
    // Everybody could have read them here, so nobody may say them openly again either.
    expect(await shownOf(home, stays)).toContain('~~It moves in August~~');
    for (const [slug, said] of [[gone, 'It moves in May'], [opens, 'It moves in July'], [stays, 'It moves in August']] as const) {
      const again = await gbrain(home, remember(slug, said));
      expect([said, again.code === 0, again.err + again.out]).toEqual([said, false, expect.stringContaining('fact_withdrawn')]);
    }
    await done(home, remember(open, 'It rests on Mondays'));
  }, 300_000);

  test('a fact that the old brain doesn\'t take is held and named, and the way back ends all the same', async () => {
    const home = await empty(), page = 'companies/acme-example', text = 'It opens in May';
    await put(home, page, '# Acme\n\nIt sells paper.\n');
    expect((await over(home)).code).toBe(0);
    await done(home, remember(page, text));
    await done(home, remember(page, 'It sells ink'));
    // Nobody forgot it there, but this brain keeps everybody from saying it.
    await inOld(home, e => writeRows(e, async tx => {
      await tx.executeRaw('ALTER TABLE fact_withdrawals DISABLE TRIGGER USER');
      await tx.executeRaw("INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ('default', 'world', '*', gbrain_fact_fingerprint($1))", [text]);
      await tx.executeRaw('ALTER TABLE fact_withdrawals ENABLE TRIGGER USER');
    }));
    const back = await gbrain(home, ['engine', 'back']);
    expect([back.code, back.out, back.err]).toEqual([0, expect.stringContaining('except for the'), expect.stringContaining(`default/${page}: its fact "${text}" `)]);
    expect(readFileSync(join(home, '.gbrain', 'moved-back', 'held.md'), 'utf8')).toContain(`default/${page}: its fact "${text}" `);
    expect((await factsOf(home)).filter(f => !f.ended).map(f => f.fact)).toEqual(['It sells ink']);
  }, 300_000);

  test('a private fact that was forgotten before the move doesn\'t open by a table that can\'t be read whole', async () => {
    const home = await empty(), page = 'companies/widget-co', text = 'Widget gives an 8% discount';
    await put(home, page, '---\ntitle: Widget\ntype: company\n---\n\nWidget sells paper.\n');
    await done(home, remember(page, text, '--visibility', 'private'));
    await done(home, ['forget', String((await factsOf(home))[0]!.id)]);
    expect((await over(home)).code).toBe(0);
    // The first one takes the number away that the fact had there, and the second one can't be read whole.
    await tableByHand(home, page, 'ink', text);
    await tableByHand(home, page, 'glue', text, 'A note between the rows.\n');
    const back = await gbrain(home, ['engine', 'back']);
    expect([back.code, back.err]).toEqual([0, expect.stringContaining(`default/${page}: this brain doesn't take it`)]);
    const [now] = await inOld(home, e => e.executeRaw<Row>(`SELECT compiled_truth AS text FROM pages WHERE slug = '${page}'`));
    expect(now!.text).not.toContain('told in confidence');
    expect(String(now!.text).split('\n').filter(l => l.includes(text) && !l.includes('| private |'))).toEqual([]);
    expect((await factsOf(home)).filter(f => !f.ended)).toEqual([]);
  }, 300_000);

  test('a fact that got another number while its page took the place of another one isn\'t forgotten', async () => {
    const home = await empty('--db-only'), page = 'companies/widget-co', text = 'Widget moves in May';
    for (const id of ['desk', 'shelf']) await done(home, ['sources', 'add', id]);
    await put(home, page, '---\ntitle: Widget\ntype: company\n---\n\nWidget sells paper.\n');
    await done(home, remember(page, text));
    await put(home, page, '---\ntitle: Widget\ntype: company\n---\n\nWidget sells ink.\n', 'desk');
    expect((await over(home)).code).toBe(0);
    await move(home, page, 'desk', 'shelf');
    await move(home, page, 'default', 'desk');
    await put(home, page, (await shownOf(home, page, '--source', 'desk')).replace('| 1 |', '| 2 |'), 'desk');
    const back = await gbrain(home, ['engine', 'back']);
    expect([back.code, back.err]).toEqual([0, expect.any(String)]);
    expect((await factsOf(home)).filter(f => !f.ended)).toEqual([expect.objectContaining({ fact: text, source_id: 'desk' })]);
    expect(await inOld(home, e => e.executeRaw('SELECT 1 FROM fact_withdrawals'))).toEqual([]);
  }, 300_000);

  test('comes back at the first try when the one before was killed with a save still to be done', async () => {
    const home = await brain();
    expect((await over(home)).code).toBe(0);
    await done(home, ['delete', 'notes/purged', '--purge', '--force', '--source', 'default']);
    await inOld(home, async e => {
      const moved = (await readClosed(e))!;
      await letThrough(e, { ...moved, state: 'returning' }, moved);
      const ctx = { engine: e, config: configOf(home).moved_from, logger: console, dryRun: false, remote: false, sourceId: 'default' } as unknown as OperationContext;
      await admitPageMutation(ctx, { operation: 'delete_page', params: { slug: 'notes/purged', source_id: 'default', request_id: 'move-back-killed-1', purge: true, force: true, brought_back: true } } as never);
      expect(await e.executeRaw("SELECT state FROM persistence_requests WHERE state NOT IN ('committed', 'conflict', 'failed', 'cancelled')")).toEqual([{ state: 'queued' }]);
    });
    const back = await gbrain(home, ['engine', 'back']);
    expect([back.code, back.err]).toEqual([0, expect.any(String)]);
    expect(await inOld(home, e => e.executeRaw("SELECT 1 FROM pages WHERE slug = 'notes/purged'"))).toEqual([]);
  }, 180_000);

  test('comes back the same when it is killed on the way', async () => {
    const home = await brain();
    expect((await over(home)).code).toBe(0);
    await work(home);
    let kills = 0;
    for (let after = 600; ; after += 250) {
      const back = await gbrain(home, ['engine', 'back'], '', after);
      // It can be killed after everything was done. Then there is nothing to bring back any more.
      if (back.code === 0 || configOf(home).engine !== 'rust-next') break;
      expect(back.err).not.toContain('Fix:');
      kills++;
    }
    expect(kills).toBeGreaterThan(2);
    await expectTheWork(home);
  }, 600_000);
});
