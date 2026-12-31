/**
 * What a person writes into a page's file while gbrain replaces it (src/core/replace-file.ts). Each case forces one order of
 * events with an open handle or an edit at the last moment; the text must end up in the page's file, or be held and told.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { atomicStagingPath } from '../src/core/atomic-write.ts';
import { __setLeasesForTest } from '../src/core/custody/alone.ts';
import { __setPlainRenamesForTest } from '../src/core/custody/libc.ts';
import { __setNetworkDiskForTest } from '../src/core/custody/owner-only.ts';
import { pullRepo } from '../src/core/git-remote.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { closeElsewhere, openElsewhere } from './helpers/open-elsewhere.ts';
import { withEnv } from './helpers/with-env.ts';
import type { Notice } from '../src/core/agent-output.ts';
import { emitKeptFilesNotice, keptFilesNotice } from '../src/core/kept-files.ts';
import { atOnce, holdFiles, keptFiles, replaceFile, sweepReplacedFiles, writePageFile } from '../src/core/replace-file.ts';

const OLD = '# Plan\n\nFirst.\n', NEW = '# Plan\n\nFirst.\n\nThe agent added this.\n';
let home: string, page: string;
const inHome = (name: string, run: () => void | Promise<void>, timeout?: number) => test(name, () => withEnv({ GBRAIN_HOME: home }, async () => run()), timeout);
const notes = () => join(home, '.gbrain', 'replaced');
const heldNames = () => existsSync(notes()) ? readdirSync(notes()).filter(name => name !== 'lock') : [];
const read = () => readFileSync(page, 'utf8');
const save = (text = NEW, expected: string | null = sha256(OLD)) => writePageFile(page, text, expected);
/** A handle that wrote and is quiet for longer than the pause gbrain waits for. */
const quiet = (fd: number) => { const name = `/proc/self/fd/${fd}`; const at = new Date(Date.now() - 10_000); utimesSync(existsSync(name) ? name : heldFile(), at, at); };
const heldFile = () => join(notes(), heldNames().find(name => !name.includes('.'))!);
/** A program saves right before the replacement itself: after gbrain's last look, with the staged file ready. */
function saveMeanwhile(edit: () => void, text: string | null = NEW): void {
  const staged = text === null ? null : atomicStagingPath(page);
  if (staged) writeFileSync(staged, text!);
  const expected = sha256(OLD);
  edit();
  replaceFile(page, staged, expected);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'replace-file-'));
  page = join(home, 'brain', 'notes', 'plan.md');
  mkdirSync(dirname(page), { recursive: true });
  writeFileSync(page, OLD);
});
afterEach(() => {
  __setPlainRenamesForTest(false); __setLeasesForTest(true); __setNetworkDiskForTest(null);
  rmSync(home, { recursive: true, force: true });
});

inHome('a save with nobody writing leaves nothing behind', () => {
  save();
  expect([read(), heldNames(), readdirSync(dirname(page))]).toEqual([NEW, [], ['plan.md']]);
});

inHome('text a script appends through a file it opened before the save follows in the page', async () => {
  const fd = openElsewhere(page, 'a');
  save();
  writeSync(fd, 'a late line\n');
  closeElsewhere(fd);
  await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual([`${NEW}a late line\n`, []]);
});

inHome('text appended in several pieces, with the file kept open, follows piece by piece and once', async () => {
  const fd = openElsewhere(page, 'a');
  save();
  writeSync(fd, 'one\n');
  await sweepReplacedFiles();
  expect(read()).toBe(NEW);
  quiet(fd);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect(read()).toBe(`${NEW}one\n`);
  writeSync(fd, 'two\n');
  closeElsewhere(fd);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual([`${NEW}one\ntwo\n`, []]);
});

inHome('an editor that writes in place through its open file wins over the save, as it would have a moment later', async () => {
  const fd = openElsewhere(page, 'r+');
  save();
  ftruncateSync(fd, 0);
  writeSync(fd, '# Plan\n\nMy own words.\n', 0);
  closeElsewhere(fd);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual(['# Plan\n\nMy own words.\n', []]);
});

inHome('an editor between emptying the file and writing it is waited for', async () => {
  const fd = openElsewhere(page, 'r+');
  save();
  ftruncateSync(fd, 0);
  quiet(fd);
  await sweepReplacedFiles();
  expect([read(), heldNames().length]).toEqual([NEW, 2]);
  writeSync(fd, 'done\n', 0);
  closeElsewhere(fd);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual(['done\n', []]);
});

inHome('an editor that saves by rename at the last moment keeps its save', async () => {
  saveMeanwhile(() => { writeFileSync(`${page}~`, 'Saved by an editor.\n'); renameSync(`${page}~`, page); });
  expect(read()).toBe(NEW);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual(['Saved by an editor.\n', []]);
});

inHome('a line appended at the last moment follows in the page', async () => {
  saveMeanwhile(() => appendFileSync(page, 'just in time\n'));
  await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual([`${NEW}just in time\n`, []]);
});

inHome('a file somebody creates while gbrain creates it is kept as theirs', async () => {
  unlinkSync(page);
  const staged = atomicStagingPath(page);
  writeFileSync(staged, NEW);
  writeFileSync(page, 'Mine.\n');
  replaceFile(page, staged, null);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual(['Mine.\n', []]);
});

inHome('a page deleted while somebody writes into it comes back with the text; one nobody touched stays deleted', async () => {
  const fd = openElsewhere(page, 'a');
  replaceFile(page, null, sha256(OLD));
  expect(existsSync(page)).toBe(false);
  writeSync(fd, 'still here\n');
  closeElsewhere(fd);
  await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual([`${OLD}still here\n`, []]);
  replaceFile(page, null, sha256(`${OLD}still here\n`));
  await sweepReplacedFiles();
  expect([existsSync(page), heldNames()]).toEqual([false, []]);
});

inHome('text that can not go back by itself is kept, told, and gone from the list once the person deletes it', async () => {
  const fd = openElsewhere(page, 'r+');
  save();
  ftruncateSync(fd, 0); writeSync(fd, 'Rewritten in the editor.\n', 0); closeElsewhere(fd);
  writePageFile(page, `${NEW}More from the agent.\n`, sha256(NEW));
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect(read()).toBe(`${NEW}More from the agent.\n`);
  const [kept] = keptFiles();
  expect(kept).toMatchObject({ path: page, why: 'page_changed' });
  expect(readFileSync(kept!.file, 'utf8')).toBe('Rewritten in the editor.\n');
  expect(keptFilesNotice(keptFiles())).toMatchObject({ code: 'late_text_kept', fix: { argv: ['diff', '-u', page, kept!.file] } });
  const told: Notice[] = [], engine = { readSourceLocalPath: async () => sourceRoot } as never;
  let sourceRoot = join(home, 'brain');
  await emitKeptFilesNotice({ engine, remote: true, emitNotice: notice => told.push(notice) }, 'default');
  sourceRoot = join(home, 'other');
  await emitKeptFilesNotice({ engine, remote: true, emitNotice: notice => told.push(notice) }, 'default');
  await emitKeptFilesNotice({ engine, emitNotice: notice => told.push(notice) }, 'default');
  expect([told.length, JSON.stringify(told).includes(home), JSON.stringify(told).includes('plan')]).toEqual([1, false, false]);
  unlinkSync(kept!.file);
  expect(keptFiles()).toEqual([]);
  await sweepReplacedFiles();
  expect(heldNames()).toEqual([]);
});

inHome('kept text ends by itself once the page holds the same', async () => {
  const fd = openElsewhere(page, 'r+');
  save();
  ftruncateSync(fd, 0); writeSync(fd, 'Rewritten.\n', 0); closeElsewhere(fd);
  writeFileSync(page, 'Somebody else.\n');
  await sweepReplacedFiles();
  expect(keptFiles().length).toBe(1);
  writeFileSync(page, 'Rewritten.\n');
  await sweepReplacedFiles();
  expect(heldNames()).toEqual([]);
});

inHome('added text follows into a page that was saved again meanwhile, also when the new page happens to hold the same words', async () => {
  const first = openElsewhere(page, 'a');
  save();
  writeSync(first, 'ok\n'); closeElsewhere(first);
  writePageFile(page, `${NEW}status: ok\nSecond save.\n`, sha256(NEW));
  await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual([`${NEW}status: ok\nSecond save.\nok\n`, []]);
});

inHome('an editor whose next save already has the late text does not get it twice', async () => {
  const fd = openElsewhere(page, 'r+');
  save();
  ftruncateSync(fd, 0); writeSync(fd, `${OLD}typed\n`, 0); closeElsewhere(fd);
  writeFileSync(page, `${OLD}typed\nand more\n`);
  await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual([`${OLD}typed\nand more\n`, []]);
});

inHome('added text of a try that was cut short follows once, or is told when the page was changed since', async () => {
  const cutShort = async (held: string, was: string, now: string, then: string) => {
    writeFileSync(page, held);
    const fd = openElsewhere(page, 'a');
    save(was, sha256(held));
    writeSync(fd, 'ok\n'); closeElsewhere(fd);
    const id = heldNames().find(name => name.endsWith('.json'))!, note = join(notes(), id);
    writeFileSync(note, JSON.stringify({ ...JSON.parse(readFileSync(note, 'utf8')), adding: { before: sha256(was), after: sha256(`${was}ok\n`) } }));
    writeFileSync(page, now);
    await sweepReplacedFiles();
    expect(read()).toBe(then);
  };
  await cutShort(OLD, 'status: ok\n', 'status: ok\n', 'status: ok\nok\n');
  await cutShort('ok\n', NEW, `${NEW}ok\n`, `${NEW}ok\n`);
  expect(keptFiles()).toEqual([]);
  await cutShort(OLD, NEW, 'Somebody else.\n', 'Somebody else.\n');
  expect(keptFiles().map(kept => readFileSync(kept.file, 'utf8'))).toEqual([`${OLD}ok\n`]);
});

inHome('what a program writes later never takes the place of what a person wrote into the page since', async () => {
  const program = openElsewhere(page, 'r+');
  save();
  writeSync(program, `${OLD}line 1\n`, 0); quiet(program);
  writeFileSync(page, 'A person wrote this.\n');
  await sweepReplacedFiles();
  expect(read()).toBe('A person wrote this.\nline 1\n');
  ftruncateSync(program, 0); writeSync(program, 'Rewritten.\n', 0); closeElsewhere(program);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect([read(), ...keptFiles().map(kept => readFileSync(kept.file, 'utf8'))]).toEqual(['A person wrote this.\nline 1\n', 'Rewritten.\n']);
});

inHome('a second program does not replace what the first one brought back', async () => {
  const first = openElsewhere(page, 'r+');
  save();
  const second = openElsewhere(page, 'r+');
  ftruncateSync(first, 0); writeSync(first, 'The first.\n', 0); closeElsewhere(first);
  await sweepReplacedFiles();
  expect(read()).toBe('The first.\n');
  ftruncateSync(second, 0); writeSync(second, 'The second.\n', 0); closeElsewhere(second);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect([read(), ...keptFiles().map(kept => readFileSync(kept.file, 'utf8'))]).toEqual(['The first.\n', 'The second.\n']);
});

inHome('a save somebody undid stays undone', async () => {
  const fd = openElsewhere(page, 'r+');
  save();
  ftruncateSync(fd, 0); writeSync(fd, 'Rewritten.\n', 0); closeElsewhere(fd);
  writeFileSync(page, OLD);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect([read(), ...keptFiles().map(kept => readFileSync(kept.file, 'utf8'))]).toEqual([OLD, 'Rewritten.\n']);
});

test.skipIf(process.platform !== 'linux')('a program that writes at any moment while its late text is brought back leaves nothing torn', () => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
  const script = `
    const fs = require('node:fs'), n = Number(process.argv[1]); let calls = -1e9, fd;
    for (const name of ['readSync','fstatSync','lstatSync','openSync','writeFileSync','renameSync']) { const real = fs[name];
      fs[name] = (...args) => { if (++calls === n) { fs.ftruncateSync(fd, 0); fs.writeSync(fd, 'Written once more by the program, all of it.\\n', 0); fs.closeSync(fd); } return real(...args); }; }
    require('node:module').syncBuiltinESMExports?.();
    const { writePageFile, sweepReplacedFiles } = await import(process.argv[2]);
    const page = process.argv[3], old = fs.readFileSync(page, 'utf8');
    fd = fs.openSync(page, 'r+');
    writePageFile(page, process.argv[4], require('node:crypto').createHash('sha256').update(old).digest('hex'));
    fs.writeSync(fd, 'late\\n', old.length); fs.futimesSync(fd, 1, 1);
    calls = 0;
    await sweepReplacedFiles();
    if (calls < n) { calls = -1e9; process.stdout.write('end'); fs.closeSync(fd); }
    await sweepReplacedFiles(); await sweepReplacedFiles();`;
  let ended = false, n = 1;
  for (; !ended && n < 80; n++) {
    rmSync(notes(), { recursive: true, force: true });
    writeFileSync(page, OLD);
    const run = spawnSync(process.execPath, ['-e', script, String(n), join(import.meta.dir, '../src/core/replace-file.ts'), page, NEW], { env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home }, encoding: 'utf8', timeout: 10_000 });
    ended = run.stdout === 'end';
    expect([n, run.status, run.stderr]).toEqual([n, 0, '']);
    const all = [read(), ...keptFiles().map(kept => readFileSync(kept.file, 'utf8'))], written = 'Written once more by the program, all of it.\n';
    for (const text of all) expect([n, text]).toEqual([n, [NEW, `${NEW}late\n`, written].find(known => known === text) ?? 'torn']);
    expect([n, ended || all.includes(written)]).toEqual([n, true]);
  }
  expect([ended, n > 10]).toEqual([true, true]);
}), 120_000);

inHome('a line does not run into the last one when the save ended without a line break', async () => {
  const fd = openElsewhere(page, 'a');
  save('# Plan\n\nNo break');
  writeSync(fd, 'late\n'); closeElsewhere(fd);
  await sweepReplacedFiles();
  expect(read()).toBe('# Plan\n\nNo break\nlate\n');
});

for (const [name, set] of [
  ['without exchange', () => __setPlainRenamesForTest(true)],
  ['that can not say who has a file open', () => __setLeasesForTest(false)],
  ['on the network', () => __setNetworkDiskForTest(() => true)],
] as [string, () => void][]) inHome(`on a disk ${name}, late text follows or is told`, async () => {
  set();
  const fd = openElsewhere(page, 'a');
  save();
  expect(read()).toBe(NEW);
  writeSync(fd, 'late\n'); quiet(fd); closeElsewhere(fd);
  await sweepReplacedFiles();
  expect(read()).toBe(`${NEW}late\n`);
  const rewrite = openElsewhere(page, 'r+');
  save('Next.\n', sha256(`${NEW}late\n`));
  ftruncateSync(rewrite, 0); writeSync(rewrite, 'Rewritten.\n', 0);
  closeElsewhere(rewrite);
  await Bun.sleep(2_100);
  await sweepReplacedFiles();
  expect([read(), ...keptFiles().map(kept => readFileSync(kept.file, 'utf8'))]).toEqual(name === 'without exchange' ? ['Next.\n', 'Rewritten.\n'] : ['Rewritten.\n']);
});

inHome('a kill at any moment loses nothing, adds nothing twice and is finished by the next process', async () => {
  const script = `
    const fs = require('node:fs'), n = Number(process.argv[1]); let calls = 0;
    for (const name of ['writeFileSync','renameSync','unlinkSync','linkSync','writeSync','fsyncSync','mkdirSync']) { const real = fs[name];
      fs[name] = (...args) => { if (++calls === n) process.kill(process.pid, 'SIGKILL'); return real(...args); }; }
    require('node:module').syncBuiltinESMExports?.();
    const { writePageFile, sweepReplacedFiles } = await import(process.argv[2]);
    const page = process.argv[3], { createHash } = require('node:crypto'), sha = text => createHash('sha256').update(text).digest('hex');
    const old = fs.readFileSync(page, 'utf8'), fd = fs.openSync(page, 'a');
    writePageFile(page, old + 'agent\\n', sha(old));
    fs.appendFileSync(fd, 'LATE\\n'); fs.closeSync(fd);
    await sweepReplacedFiles();
    process.stdout.write('end');`;
  let ended = false, kills = 0;
  for (let n = 1; !ended && n < 60; n++) {
    rmSync(notes(), { recursive: true, force: true });
    writeFileSync(page, OLD);
    const run = spawnSync(process.execPath, ['-e', script, String(n), join(import.meta.dir, '../src/core/replace-file.ts'), page], { env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home }, encoding: 'utf8' });
    ended = run.stdout === 'end';
    if (!ended) { expect(run.signal, run.stderr).toBe('SIGKILL'); kills++; }
    for (const name of heldNames().filter(name => name.endsWith('.json'))) try {
      const note = JSON.parse(readFileSync(join(notes(), name), 'utf8'));
      writeFileSync(join(notes(), name), JSON.stringify({ ...note, at: note.at - 120_000 }));
    } catch { /* cut short */ }
    const wasHeld = heldNames().some(name => !name.includes('.') && readFileSync(join(notes(), name), 'utf8').includes('LATE')), wasThere = read().includes('LATE');
    await sweepReplacedFiles(); await sweepReplacedFiles();
    const text = read(), late = text.split('LATE').length - 1;
    expect([n, late], text).toEqual([n, wasHeld || wasThere ? 1 : 0]);
    expect([OLD, `${OLD}agent\n`]).toContain(text.replace('LATE\n', ''));
    expect(keptFiles()).toEqual([]);
  }
  expect(ended).toBe(true);
  expect(kills).toBeGreaterThan(5);
}, 120_000);

inHome('text written into a page while a pull replaces or removes it is not lost', async () => {
  const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=E', '-c', 'user.email=e@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const origin = join(home, 'origin'), copy = join(home, 'copy');
  mkdirSync(origin);
  git(origin, 'init', '-q', '-b', 'main');
  for (const name of ['a.md', 'b.md', 'c.md', 'd.md']) writeFileSync(join(origin, name), OLD);
  git(origin, 'add', '-A'); git(origin, 'commit', '-qm', 'one');
  execFileSync('git', ['clone', '-q', origin, copy]);
  writeFileSync(join(origin, 'a.md'), NEW); writeFileSync(join(origin, 'c.md'), NEW); writeFileSync(join(origin, 'd.md'), NEW); unlinkSync(join(origin, 'b.md'));
  git(origin, 'add', '-A'); git(origin, 'commit', '-qm', 'two');
  const append = ['a.md', 'b.md'].map(name => openElsewhere(join(copy, name), 'a')), rewrite = openElsewhere(join(copy, 'c.md'), 'r+');
  await withEnv({ GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, () => pullRepo(copy));
  expect([readFileSync(join(copy, 'a.md'), 'utf8'), existsSync(join(copy, 'b.md'))]).toEqual([NEW, false]);
  for (const fd of append) { writeSync(fd, 'late\n'); closeElsewhere(fd); }
  ftruncateSync(rewrite, 0); writeSync(rewrite, 'Rewritten.\n', 0); closeElsewhere(rewrite);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect(['a.md', 'b.md', 'c.md', 'd.md'].map(name => readFileSync(join(copy, name), 'utf8'))).toEqual([`${NEW}late\n`, `${OLD}late\n`, 'Rewritten.\n', NEW]);
  expect([heldNames(), statSync(join(copy, 'd.md')).nlink]).toEqual([[], 1]);
});

inHome('text written during a move of a process that died is brought back or told by the next one', async () => {
  const gone = join(dirname(page), 'gone.md'), same = join(dirname(page), 'same.md');
  writeFileSync(gone, OLD); writeFileSync(same, OLD);
  const append = openElsewhere(page, 'a'), rewrite = openElsewhere(gone, 'r+');
  atOnce(holdFiles([page, gone, same]));
  unlinkSync(page); writeFileSync(page, NEW); unlinkSync(gone);
  writeSync(append, 'late\n'); closeElsewhere(append);
  ftruncateSync(rewrite, 0); writeSync(rewrite, 'Rewritten.\n', 0); closeElsewhere(rewrite);
  await sweepReplacedFiles();
  expect(read()).toBe(NEW);
  const long = new Date(Date.now() - 3_600_000);
  for (const name of heldNames().filter(name => name.endsWith('.list'))) {
    const list = join(notes(), name);
    writeFileSync(list, readFileSync(list, 'utf8').replace(/"at":\d+/g, `"at":${long.getTime()}`)); utimesSync(list, long, long);
  }
  await sweepReplacedFiles();
  expect([read(), readFileSync(same, 'utf8'), statSync(same).nlink]).toEqual([`${NEW}late\n`, OLD, 1]);
  expect(keptFiles().map(kept => [kept.path, kept.why, readFileSync(kept.file, 'utf8')])).toEqual([[gone, 'page_deleted', 'Rewritten.\n']]);
});

inHome('a folder that can not be read never stops a sync', async () => {
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(notes(), 'not a folder');
  await sweepReplacedFiles();
  save();
  expect(read()).toBe(NEW);
});
