/**
 * `gbrain sources` and `gbrain sync`, with the real engine and real Git repositories.
 *
 * 1. Protects: a folder is followed from the moment it's added, in the running engine and after a new start; nobody but the owner reads a new
 *    source until he opens it; and what can't be read, taken in or pushed is said.
 * 2. Fails when: a member reads or counts pages of a source that wasn't opened; a commit goes to a remote without --push; a refused or repeated
 *    `add` leaves something behind; or one folder that is gone keeps the others from being read.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The Rust Next Engine workflow sets it.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
if (!PROGRAM && process.env.GBRAIN_TEST_REQUIRE_RUST_NEXT === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_NEXT=1 needs GBRAIN_TEST_RUST_NEXT_BIN');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'src-')));
const dir = join(home, 'b');
const at = (name: string) => join(home, 'folders', name);

async function gbrain(args: string[], more: Record<string, string> = {}, stdin = '') {
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, ...rest } = process.env as Record<string, string>;
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: { ...rest, GBRAIN_HOME: home, ...more }, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code, all: out + err, json: () => JSON.parse(out) };
}
const git = (cwd: string, ...args: string[]) => {
  const p = Bun.spawnSync(['git', '-c', 'user.name=person', '-c', 'user.email=person@example.com', ...args], { cwd });
  expect(p.exitCode, p.stderr.toString()).toBe(0);
  return p.stdout.toString();
};
const write = (name: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(at(name), path)), { recursive: true });
    writeFileSync(join(at(name), path), text);
  }
};
const commit = (name: string, files: Record<string, string>) => { write(name, files); git(at(name), 'add', '.'); git(at(name), 'commit', '-q', '-m', 'by hand'); };
const repository = (name: string, files: Record<string, string>) => { mkdirSync(at(name), { recursive: true }); git(at(name), 'init', '-q', '-b', 'main', '.'); commit(name, files); };
/** The names of the pages that a search with these words finds. */
const found = async (word: string, who = 'olga') => {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve', '--stdio-member', who], { env: { ...process.env, GBRAIN_HOME: home } as Record<string, string>, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
  const send = (id: number, method: string, params: object) => p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  send(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex', version: '1' } });
  send(2, 'tools/call', { name: 'search', arguments: { query: word, match: 'keyword' } });
  let text = '';
  for await (const part of p.stdout) { text += new TextDecoder().decode(part); if (text.split('\n').length > 2) break; }
  p.stdin.end();
  await p.exited;
  const said = JSON.parse(text.split('\n')[1]!).result;
  expect(said.isError ?? false).toBe(false);
  const rows = JSON.parse(said.content[0].text);
  return (Array.isArray(rows) ? rows : rows.results).map((r: { slug: string }) => r.slug).sort();
};
const stop = async () => { expect(await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore' }).exited).toBe(0); };
const listed = async () => Object.fromEntries((await gbrain(['sources', 'list', '--json'])).json().sources.map((s: { id: string }) => [s.id, s]));

describe.skipIf(!PROGRAM)('sources with the real engine', () => {
  beforeAll(async () => {
    mkdirSync(join(home, '.gbrain'));
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: dir, rust_next_bin: PROGRAM }));
    repository('team', { 'older.md': '# Older\n\nThe quagswick kettle\n' });
    writeFileSync(join(home, 'sources.json'), JSON.stringify([{ source: 'team', root: at('team'), branch: 'main' }]));
    expect(await Bun.spawn([PROGRAM, 'create', dir, '--columns', '{"tiny_4":4}', '--sources', join(home, 'sources.json')], { stdout: 'ignore' }).exited).toBe(0);
    const changes = [{ PutSettings: { owner: 'olga' } }, ...['olga', 'alice'].map(id => ({ PutMember: { id, email: `${id}@example.com` } })), { PutSource: { id: 'team' } }, { PutSource: { id: 'hers', owners: ['alice'], owner_only: true } }];
    writeFileSync(join(home, 'changes.jsonl'), changes.map(c => `${JSON.stringify({ change: c })}\n`).join(''));
    writeFileSync(join(home, 'vectors.jsonl'), '');
    expect(await Bun.spawn([PROGRAM, 'load', dir, '--changes', join(home, 'changes.jsonl'), '--vectors', join(home, 'vectors.jsonl')], { stdout: 'ignore' }).exited).toBe(0);
  }, 60_000);
  afterAll(async () => { await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore' }).exited; rmSync(home, { recursive: true, force: true }); });

  test('a folder is read at once, only by the owner until he opens it, and sync takes in what is new', async () => {
    repository('notes', { 'people/bob-example.md': '# Bob\n\nThe frobnitz teapot\n', 'plain.txt': 'no page' });
    write('notes', { 'draft.md': 'The frobnitz draft\n' });
    const added = await gbrain(['sources', 'add', 'notes', '--path', at('notes'), '--json']);
    expect({ code: added.code, ...added.json() }).toMatchObject({ code: 0, id: 'notes', local_path: at('notes'), federated: false, page_count: 1, pushes: false, uncommitted_pages: 1 });
    expect(added.err).toContain('not committed');
    expect(await found('frobnitz')).toEqual(['people/bob-example']);
    expect(await found('frobnitz', 'alice')).toEqual([]);

    // The same again changes nothing, and another folder doesn't take its place.
    const again = await gbrain(['sources', 'add', 'notes', '--path', at('notes')]);
    expect([again.code, again.out]).toEqual([0, expect.stringContaining('Already following notes')]);
    const other = await gbrain(['sources', 'add', 'notes', '--path', at('team')]);
    expect(other.code).not.toBe(0);
    expect(other.all).toContain(at('notes'));

    commit('notes', { 'two.md': 'The frobnitz spoon\n', 'people/bob-example.md': '# Bob\n\nThe frobnitz teapot, again\n' });
    rmSync(join(at('notes'), 'plain.txt'));
    // How many are new depends on whether the engine looked by itself meanwhile, so that isn't checked here.
    const synced = await gbrain(['sync', '--source', 'notes', '--json']);
    expect({ code: synced.code, ...synced.json() }).toMatchObject({ code: 0, schema_version: 1, ok_count: 1, error_count: 0, sources: [{ source_id: 'notes', status: 'ok', deleted: 0, pulled: null }] });
    expect(await found('frobnitz')).toEqual(['draft', 'people/bob-example', 'two']);
    expect((await gbrain(['sync', '--repo', at('notes')])).out).toBe('notes: nothing new\n');

    expect((await gbrain(['sources', 'federate', 'notes'])).code).toBe(0);
    expect((await found('frobnitz', 'alice')).length).toBe(3);
    expect((await gbrain(['sources', 'unfederate', 'notes', '--json'])).json()).toEqual({ id: 'notes', changed: true, archived: false, federated: false });
    expect(await found('frobnitz', 'alice')).toEqual([]);
  }, 60_000);

  test('a source is saved to, hidden, shown again, and there after a new start', async () => {
    const made = await gbrain(['sources', 'add', 'diary', '--federated', '--json']);
    expect({ code: made.code, ...made.json() }).toMatchObject({ code: 0, federated: true, page_count: 0, local_path: join(dir, 'files', 'diary') });
    expect((await gbrain(['put', 'day-one', '--source', 'diary'], {}, '# One\n\nThe zibbleton gate\n')).code).toBe(0);
    await stop();
    expect(await found('zibbleton', 'alice')).toEqual(['day-one']);
    const synced = (await gbrain(['sync', '--json'])).json();
    expect(synced.sources.map((s: { source_id: string }) => s.source_id)).toEqual(['diary', 'notes', 'team']);
    expect(git(join(dir, 'files', 'diary'), 'show', 'main:day-one.md')).toContain('zibbleton');

    expect((await gbrain(['sources', 'archive', 'diary'])).code).toBe(0);
    expect(await found('zibbleton')).toEqual([]);
    expect((await listed()).diary).toMatchObject({ archived: true, page_count: 1 });
    expect((await gbrain(['sync', '--json'])).json().sources.map((s: { source_id: string }) => s.source_id)).toEqual(['notes', 'team']);
    expect((await gbrain(['sources', 'restore', 'diary'])).code).toBe(0);
    expect(await found('zibbleton', 'alice')).toEqual(['day-one']);
  }, 60_000);

  test('what is new in a remote comes, and nothing goes there without --push', async () => {
    repository('theirs', { 'a.md': 'The wumblefen lamp\n' });
    git(at('theirs'), 'config', 'receive.denyCurrentBranch', 'ignore');
    for (const [name, ...flags] of [['kept'], ['sent', '--push']] as string[][]) {
      git(home, 'clone', '-q', at('theirs'), at(name!));
      expect((await gbrain(['sources', 'add', name!, '--path', at(name!), ...flags])).code).toBe(0);
    }
    expect((await gbrain(['put', 'mine', '--source', 'kept'], {}, 'The wumblefen chair\n')).code).toBe(0);
    commit('theirs', { 'b.md': 'The wumblefen door\n' });
    const kept = (await gbrain(['sync', '--source', 'kept', '--json'])).json().sources[0];
    expect(kept).toMatchObject({ pulled: true, pushes: false, not_pulled_because: null });
    expect(await found('wumblefen door')).toContain('b');
    expect(git(at('theirs'), 'ls-tree', '--name-only', 'main')).toBe('a.md\nb.md\n');

    expect((await gbrain(['put', 'ours', '--source', 'sent'], {}, 'The wumblefen table\n')).code).toBe(0);
    expect((await gbrain(['sync', '--source', 'sent'])).code).toBe(0);
    expect(git(at('theirs'), 'ls-tree', '--name-only', 'main')).toBe('a.md\nb.md\nours.md\n');

    // Both change the same line. It's said, and the page here stays.
    commit('kept', { 'a.md': 'The wumblefen lamp, here\n' });
    git(at('theirs'), 'reset', '-q', '--hard');
    commit('theirs', { 'a.md': 'The wumblefen lamp, there\n' });
    const both = await gbrain(['sync', '--source', 'kept']);
    expect(both.err).toContain('a.md');
    expect(readFileSync(join(at('kept'), 'a.md'), 'utf8')).toBe('The wumblefen lamp, here\n');
  }, 60_000);

  test('a folder that is gone is said and keeps nobody from the others', async () => {
    renameSync(at('notes'), at('away'));
    await stop();
    const synced = await gbrain(['sync', '--json']);
    expect(synced.code).toBe(1);
    const { sources, error_count } = synced.json();
    expect(error_count).toBe(1);
    expect(sources.find((s: { source_id: string }) => s.source_id === 'notes')).toMatchObject({ status: 'error', error: expect.stringContaining(at('notes')) });
    expect(await found('quagswick', 'alice')).toEqual(['older']);
    expect((await gbrain(['sources', 'status', 'notes'])).out).toContain('trouble');
    // It was moved, and that can be said.
    expect((await gbrain(['sources', 'add', 'notes', '--path', at('away')])).code).toBe(0);
    commit('away', { 'three.md': 'The frobnitz fork\n' });
    const back = await gbrain(['sync', '--source', 'notes']);
    expect([back.code, back.err]).toEqual([0, '']);
    expect(await found('frobnitz fork')).toContain('three');
    expect((await listed()).notes).toMatchObject({ local_path: at('away'), federated: false });
    await stop();
    expect((await gbrain(['sync', '--source', 'notes'])).code).toBe(0);
  }, 60_000);

  test('an older copy of a lost folder takes no confirmed save out of the brain, unless that is asked for', async () => {
    repository('lost', { 'one.md': 'The wobblethwaite ladle\n' });
    expect((await gbrain(['sources', 'add', 'lost', '--path', at('lost')])).code).toBe(0);
    git(at('lost'), 'clone', '-q', '.', at('copy'));
    for (const page of ['two', 'three-b']) expect((await gbrain(['put', page, '--source', 'lost'], {}, 'The wobblethwaite spoon\n')).code).toBe(0);
    expect((await gbrain(['sync', '--source', 'lost'])).code).toBe(0);
    const every = ['one', 'three-b', 'two'];
    expect(await found('wobblethwaite')).toEqual(every);
    await stop();
    renameSync(at('lost'), at('elsewhere'));

    const list = readFileSync(join(dir, 'sources.json'), 'utf8');
    const older = await gbrain(['sources', 'add', 'lost', '--path', at('copy')]);
    expect([older.code === 0, older.all]).toEqual([false, expect.stringContaining('--older-copy')]);
    // A new and empty folder is older still.
    expect((await gbrain(['sources', 'add', 'lost'])).all).toContain('--older-copy');
    expect(readFileSync(join(dir, 'sources.json'), 'utf8')).toBe(list);
    // Put where the lost one was, without a word to the brain.
    renameSync(at('copy'), at('lost'));
    const synced = await gbrain(['sync', '--source', 'lost']);
    expect([synced.code, synced.all]).toEqual([1, expect.stringContaining('older_copy')]);
    expect(await found('wobblethwaite')).toEqual(every);

    git(at('lost'), 'pull', '-q', at('elsewhere'), 'main');
    expect((await gbrain(['sync', '--source', 'lost'])).code).toBe(0);
    expect(await found('wobblethwaite')).toEqual(every);

    await stop();
    git(at('lost'), 'clone', '-q', '.', at('copy'));
    expect((await gbrain(['put', 'four', '--source', 'lost'], {}, 'The wobblethwaite fork\n')).code).toBe(0);
    expect((await gbrain(['sync', '--source', 'lost'])).code).toBe(0);
    await stop();
    rmSync(at('lost'), { recursive: true });
    expect((await gbrain(['sources', 'add', 'lost', '--path', at('copy'), '--older-copy'])).code).toBe(0);
    expect(await found('wobblethwaite')).toEqual(every);
  }, 120_000);

  test('a source that is moved is pushed only if that is said again', async () => {
    renameSync(at('sent'), at('moved'));
    await stop();
    expect((await gbrain(['sources', 'add', 'sent', '--path', at('moved')])).code).toBe(0);
    await stop();
    expect((await gbrain(['sources', 'status', 'sent', '--json'])).json().sources[0]).toMatchObject({ local_path: at('moved'), pushes: false });
    // To push it now has to be asked for where it's kept, and isn't done silently.
    const push = await gbrain(['sources', 'add', 'sent', '--path', at('moved'), '--push']);
    expect([push.code === 0, push.all]).toEqual([false, expect.stringContaining('sources.json')]);
  }, 60_000);

  test('what the next start would not know is not followed, and two that add the same one both keep it', async () => {
    const list = join(dir, 'sources.json');
    const was = readFileSync(list);
    repository('later', { 'a.md': 'The dribblewick stool\n' });
    writeFileSync(list, 'not a list');
    expect((await gbrain(['sources', 'add', 'later', '--path', at('later'), '--federated'])).code).not.toBe(0);
    writeFileSync(list, was);
    expect((await listed()).later?.local_path ?? null).toBe(null);
    expect((await gbrain(['sources', 'add', 'later', '--path', at('later')])).code).toBe(0);
    expect(await found('dribblewick')).toEqual(['a']);
    expect(await found('dribblewick', 'alice')).toEqual([]);

    const both = await Promise.all([[], [], ['--push']].map(push => gbrain(['sources', 'add', 'twin', ...push])));
    expect(both.some(b => b.code === 0), both.map(b => b.all).join()).toBe(true);
    expect((await gbrain(['put', 'a-page', '--source', 'twin'], {}, 'The dribblewick bench\n')).code).toBe(0);
    expect((await gbrain(['sync', '--source', 'twin'])).code).toBe(0);
    expect(git(join(dir, 'files', 'twin'), 'show', 'main:a-page.md')).toContain('bench');
  }, 60_000);

  test('what can\'t be followed is refused with what to do, and leaves nothing behind', async () => {
    const before = await listed();
    mkdirSync(at('plain'), { recursive: true });
    mkdirSync(join(at('team'), 'inside'));
    symlinkSync(at('team'), at('link'));
    for (const [args, says] of [
      [['--path', at('plain')], 'git init'], [['--path', at('nowhere')], 'no folder'], [['--path', join(at('team'), 'inside')], 'one inside the other'], [['--path', at('link')], 'one inside the other'],
      [['--path', at('team'), '--force'], '--force'], [['--url', 'http://example.com/x.git'], 'https'], [['--url', 'https://127.0.0.1:1/x.git'], 'Nothing was added'], [['--kind', 'google'], '--kind'],
    ] as Array<[string[], string]>) {
      const said = await gbrain(['sources', 'add', 'fresh', ...args]);
      expect(said.code, said.all).not.toBe(0);
      expect(said.all).toContain(says);
    }
    for (const [args, says] of [
      [['sync', '--source', 'nobody'], 'nobody'], [['sync', '--dry-run'], '--dry-run'], [['sync', '--watch'], '--watch'], [['sync', '--source', 'team', '--all'], '--all'], [['sources', 'remove', 'team'], 'remove'],
      [['sources', 'archive', 'nobody'], 'nobody'], [['sources', 'federate', 'hers'], 'who reads it'], [['sources', 'add', 'No_Name'], 'No_Name'], [['sources', 'federate', 'team', '--as', 'alice'], '--as'],
    ] as Array<[string[], string]>) {
      const said = await gbrain(args);
      expect(said.code, said.all).not.toBe(0);
      expect(said.all).toContain(says);
    }
    expect((await gbrain(['sources', 'federate', 'team'], { GBRAIN_ENFORCED_MEMBER: 'alice' })).code).not.toBe(0);
    expect(await listed()).toEqual(before);
    expect(existsSync(join(dir, 'files', 'fresh'))).toBe(false);
  }, 90_000);

  test('a line written while gbrain corrected the note comes back with the next sync, and one that can\'t is told', async () => {
    repository('fixes', { 'one.md': '---\ntitle: One\nslug: wrong-one\n---\n\nThe wozzle lamp\n', 'two.md': '---\ntitle: Two\nslug: wrong-two\n---\n\nThe wozzle chair\n',
      'three.md': '---\ntitle: Three\nslug: wrong-three\n---\n\nThe wozzle table\n' });
    expect((await gbrain(['sources', 'add', 'fixes', '--path', at('fixes')])).code).toBe(0);
    const correctWhileOpen = async (name: string, line: string) => {
      const open = openSync(join(at('fixes'), name), 'a');
      const fixed = await gbrain(['frontmatter', 'validate', join(at('fixes'), name), '--fix', '--yes']);
      expect(readFileSync(join(at('fixes'), name), 'utf8'), fixed.all).not.toContain('slug: wrong');
      writeSync(open, line);
      closeSync(open);
    };
    await correctWhileOpen('one.md', 'A late wozzle line\n');
    const synced = await gbrain(['sync', '--source', 'fixes']);
    expect({ code: synced.code, text: readFileSync(join(at('fixes'), 'one.md'), 'utf8') }, synced.all).toEqual({ code: 0, text: expect.stringContaining('The wozzle lamp\nA late wozzle line\n') });
    expect(synced.err).not.toContain('That text is kept');

    // After `gbrain engine move` the folder still carries the mark of the brain that had it before.
    await correctWhileOpen('three.md', 'A late line before the move\n');
    writeFileSync(join(at('fixes'), '.gbrain-owner.json'), '{}');
    expect((await gbrain(['sync', '--source', 'fixes'])).code).toBe(0);
    expect(readFileSync(join(at('fixes'), 'three.md'), 'utf8')).toEndWith('The wozzle table\nA late line before the move\n');
    rmSync(join(at('fixes'), '.gbrain-owner.json'));

    await correctWhileOpen('two.md', 'Another late line\n');
    rmSync(join(at('fixes'), 'two.md'));
    const kept = await gbrain(['sync', '--source', 'fixes']);
    expect({ code: kept.code, there: existsSync(join(at('fixes'), 'two.md')) }).toEqual({ code: 0, there: false });
    expect(kept.err).toContain('That text is kept');
    expect(kept.err).toContain('gbrain doctor');
    expect((await gbrain(['sync', '--source', 'fixes', '--json'])).json().notices).toEqual([expect.objectContaining({ code: 'late_text_kept' })]);
    const check = (await gbrain(['doctor', '--json'])).json().checks.find((c: { name: string }) => c.name === 'late_text_kept');
    expect(readFileSync(check.details.files[0].file, 'utf8')).toContain('The wozzle chair\nAnother late line\n');
    rmSync(check.details.files[0].file);
  }, 60_000);
});
