/**
 * What a person writes into a page's file while gbrain replaces it (src/core/replace-file.ts). Each case forces one order of
 * events with an open handle or an edit at the last moment; the text must end up in the page's file, or be held and told.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { atomicStagingPath } from '../src/core/atomic-write.ts';
import { __setLeasesForTest } from '../src/core/custody/alone.ts';
import { __setPlainRenamesForTest } from '../src/core/custody/libc.ts';
import { __setNetworkDiskForTest } from '../src/core/custody/owner-only.ts';
import { pullRepo } from '../src/core/git-remote.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { withEnv } from './helpers/with-env.ts';
import type { Notice } from '../src/core/agent-output.ts';
import { emitKeptFilesNotice, keptFilesNotice } from '../src/core/kept-files.ts';
import { askUnfinished, atOnce, holdFiles, keptFiles, replaceFile, sweepReplacedFiles, writePageFile } from '../src/core/replace-file.ts';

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
  home = realpathSync(mkdtempSync(join(tmpdir(), 'replace-file-')));
  page = join(home, 'brain', 'notes', 'plan.md');
  mkdirSync(dirname(page), { recursive: true });
  writeFileSync(page, OLD);
});
afterEach(() => {
  __setPlainRenamesForTest(false); __setLeasesForTest(true); __setNetworkDiskForTest(null);
  rmSync(home, { recursive: true, force: true });
});

inHome('a save with nobody writing leaves nothing behind', async () => {
  save();
  if (process.platform === 'darwin') await sweepReplacedFiles();
  expect([read(), heldNames(), readdirSync(dirname(page))]).toEqual([NEW, [], ['plan.md']]);
});

inHome('text a script appends through a file it opened before the save follows in the page', async () => {
  const fd = openSync(page, 'a');
  save();
  writeSync(fd, 'a late line\n');
  closeSync(fd);
  await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual([`${NEW}a late line\n`, []]);
});

inHome('text appended in several pieces, with the file kept open, follows piece by piece and once', async () => {
  const fd = openSync(page, 'a');
  save();
  writeSync(fd, 'one\n');
  await sweepReplacedFiles();
  expect(read()).toBe(NEW);
  quiet(fd);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect(read()).toBe(`${NEW}one\n`);
  writeSync(fd, 'two\n');
  closeSync(fd);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual([`${NEW}one\ntwo\n`, []]);
});

inHome('an editor that writes in place through its open file wins over the save, as it would have a moment later', async () => {
  const fd = openSync(page, 'r+');
  save();
  ftruncateSync(fd, 0);
  writeSync(fd, '# Plan\n\nMy own words.\n', 0);
  closeSync(fd);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual(['# Plan\n\nMy own words.\n', []]);
});

inHome('an editor between emptying the file and writing it is waited for', async () => {
  const fd = openSync(page, 'r+');
  save();
  ftruncateSync(fd, 0);
  quiet(fd);
  await sweepReplacedFiles();
  expect([read(), heldNames().length]).toEqual([NEW, 2]);
  writeSync(fd, 'done\n', 0);
  closeSync(fd);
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
  const fd = openSync(page, 'a');
  replaceFile(page, null, sha256(OLD));
  expect(existsSync(page)).toBe(false);
  writeSync(fd, 'still here\n');
  closeSync(fd);
  await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual([`${OLD}still here\n`, []]);
  replaceFile(page, null, sha256(`${OLD}still here\n`));
  await sweepReplacedFiles();
  expect([existsSync(page), heldNames()]).toEqual([false, []]);
});

inHome('text that can not go back by itself is kept, told, and gone from the list once the person deletes it', async () => {
  const fd = openSync(page, 'r+');
  save();
  ftruncateSync(fd, 0); writeSync(fd, 'Rewritten in the editor.\n', 0); closeSync(fd);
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
  const fd = openSync(page, 'r+');
  save();
  ftruncateSync(fd, 0); writeSync(fd, 'Rewritten.\n', 0); closeSync(fd);
  writeFileSync(page, 'Somebody else.\n');
  await sweepReplacedFiles();
  expect(keptFiles().length).toBe(1);
  writeFileSync(page, 'Rewritten.\n');
  await sweepReplacedFiles();
  expect(heldNames()).toEqual([]);
});

inHome('added text follows into a page that was saved again meanwhile, also when the new page happens to hold the same words', async () => {
  const first = openSync(page, 'a');
  save();
  writeSync(first, 'ok\n'); closeSync(first);
  writePageFile(page, `${NEW}status: ok\nSecond save.\n`, sha256(NEW));
  await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual([`${NEW}status: ok\nSecond save.\nok\n`, []]);
});

inHome('an editor whose next save already has the late text does not get it twice', async () => {
  const fd = openSync(page, 'r+');
  save();
  ftruncateSync(fd, 0); writeSync(fd, `${OLD}typed\n`, 0); closeSync(fd);
  writeFileSync(page, `${OLD}typed\nand more\n`);
  await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual([`${OLD}typed\nand more\n`, []]);
});

inHome('added text of a try that was cut short is told, as nobody knows whether it is there', async () => {
  const fd = openSync(page, 'a');
  save();
  writeSync(fd, 'one\n');
  const note = join(notes(), heldNames().find(name => name.endsWith('.json'))!);
  writeFileSync(note, JSON.stringify({ ...JSON.parse(readFileSync(note, 'utf8')), adding: true }));
  appendFileSync(page, 'one\n');
  writeSync(fd, 'two\n'); closeSync(fd);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect([read(), ...keptFiles().map(kept => [kept.why, readFileSync(kept.file, 'utf8')])]).toEqual([`${NEW}one\n`, ['maybe_added', `${OLD}one\ntwo\n`]]);
});

for (const inGit of [true, false]) inHome(`late text follows when gbrain's folder and the brain${inGit ? ' in Git' : ''} are two mounts of one disk`, () => {
  if (inGit) mkdirSync(join(home, 'brain', '.git'));
  const script = `
    const fs = require('node:fs'), { dirname, join } = require('node:path'), brain = join(process.env.HOME, 'brain');
    const isIn = path => String(path).startsWith(brain + '/'), refuse = (from, to) => { if (isIn(from) !== isIn(to)) throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' }); };
    for (const name of ['renameSync', 'linkSync']) { const real = fs[name]; fs[name] = (from, to) => { refuse(from, to); return real(from, to); }; }
    require('node:module').syncBuiltinESMExports?.();
    const { atOnce, holdFiles, writePageFile, sweepReplacedFiles } = await import(process.argv[1]);
    const page = process.argv[2], next = process.argv[3], sha = text => require('node:crypto').createHash('sha256').update(text).digest('hex'), read = () => fs.readFileSync(page, 'utf8'), old = read();
    const seen = [];
    let fd = fs.openSync(page, 'a');
    writePageFile(page, next, sha(old));
    fs.writeSync(fd, 'late\\n'); fs.closeSync(fd);
    await sweepReplacedFiles();
    seen.push(read() === next + 'late\\n');
    fd = fs.openSync(page, 'a');
    const done = atOnce(holdFiles([page]));
    fs.unlinkSync(page); fs.writeFileSync(page, old);
    fs.writeSync(fd, 'later\\n'); fs.closeSync(fd);
    atOnce(done(() => sha(old)));
    await sweepReplacedFiles();
    seen.push(read() === old + 'later\\n', fs.readdirSync(dirname(page)).join());
    process.stdout.write(JSON.stringify(seen));`;
  const run = spawnSync(process.execPath, ['-e', script, join(import.meta.dir, '../src/core/replace-file.ts'), page, NEW], { env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home }, encoding: 'utf8' });
  expect([run.stdout, run.stderr]).toEqual(['[true,true,"plan.md"]', '']);
});

for (const inGit of [true, false]) inHome(`a drive that goes away after Git replaced a page${inGit ? '' : ', without a Git folder,'} does not end what was typed there`, () => {
  if (inGit) mkdirSync(join(home, 'brain', '.git'));
  const script = `
    const fs = require('node:fs'), { dirname, join } = require('node:path'), brain = join(process.env.HOME, 'brain'), page = process.argv[2], gone = join(dirname(page), 'gone.md');
    const isIn = path => String(path).startsWith(brain + '/');
    for (const name of ['renameSync', 'linkSync']) { const real = fs[name]; fs[name] = (from, to) => { if (isIn(from) !== isIn(to)) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); return real(from, to); }; }
    require('node:module').syncBuiltinESMExports?.();
    const { atOnce, holdFiles, keptFiles, sweepReplacedFiles } = await import(process.argv[1]), now = Date.now, notes = join(process.env.GBRAIN_HOME, '.gbrain', 'replaced'), left = () => fs.readdirSync(notes).filter(name => name !== 'lock').length;
    const pull = (away, typed) => {
      fs.writeFileSync(page, 'old'); fs.writeFileSync(gone, 'old');
      const fd = fs.openSync(page, 'a'), done = atOnce(holdFiles([page, gone]));
      fs.unlinkSync(page); fs.writeFileSync(page, 'new'); fs.unlinkSync(gone);
      fs.writeSync(fd, typed); fs.closeSync(fd);
      if (away) fs.renameSync(brain, brain + '-away');
      atOnce(done(() => null));
      if (away) fs.renameSync(brain + '-away', brain);
    };
    pull(false, '');
    Date.now = () => now() + 3_600_000;
    await sweepReplacedFiles();
    const untouched = left();
    Date.now = now;
    pull(true, ' typed by a person');
    Date.now = () => now() + 3_600_000;
    await sweepReplacedFiles();
    process.stdout.write(JSON.stringify([untouched, fs.readFileSync(page, 'utf8'), keptFiles().map(kept => fs.readFileSync(kept.file, 'utf8')), left()]));`;
  const run = spawnSync(process.execPath, ['-e', script, join(import.meta.dir, '../src/core/replace-file.ts'), page], { env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home }, encoding: 'utf8' });
  expect([run.stdout, run.stderr]).toEqual([JSON.stringify([0, 'new', ['old typed by a person'], 1]), '']);
});

inHome('processes that replace notes in one folder do not take the private folder there from each other', async () => {
  const script = `
    const fs = require('node:fs'), brain = process.env.HOME + '/brain/', isIn = path => String(path).startsWith(brain);
    for (const name of ['renameSync', 'linkSync']) { const real = fs[name]; fs[name] = (from, to) => { if (isIn(from) !== isIn(to)) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' }); return real(from, to); }; }
    require('node:module').syncBuiltinESMExports?.();
    const { writePageFile } = await import(process.argv[1]), page = process.argv[2], sha = text => require('node:crypto').createHash('sha256').update(text).digest('hex');
    let text = '', failed = 0;
    fs.writeFileSync(page, text);
    while (Date.now() < Number(process.argv[3])) await new Promise(next => setTimeout(next, 1));
    for (let n = 0; n < 300; n++) {
      try { writePageFile(page, text + n + '\\n', sha(text)); text += n + '\\n'; } catch (error) { failed++; console.error(error.message); }
    }
    process.stdout.write(JSON.stringify([failed, fs.readFileSync(page, 'utf8') === text]));`;
  const start = String(Date.now() + 1_500);
  const runs = await Promise.all([1, 2, 3, 4].map(async n => {
    const run = Bun.spawn([process.execPath, '-e', script, join(import.meta.dir, '../src/core/replace-file.ts'), join(dirname(page), `${n}.md`), start], { env: { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: home }, stdout: 'pipe', stderr: 'pipe' });
    return [await new Response(run.stdout).text(), (await new Response(run.stderr).text()).slice(0, 300)];
  }));
  expect(runs).toEqual(Array.from({ length: 4 }, () => ['[0,true]', '']));
}, 60_000);

inHome('a save that is still going on is left alone by a sweep of another process', async () => {
  const staged = atomicStagingPath(page), held = join(notes(), 'going-on');
  await sweepReplacedFiles();
  mkdirSync(notes(), { recursive: true });
  writeFileSync(staged, NEW); renameSync(staged, held);
  for (const text of ['', JSON.stringify({ path: page, file: held, at: Date.now(), before: sha256(OLD), size: OLD.length, wrote: sha256(NEW) })]) {
    writeFileSync(join(notes(), 'going-on.json'), text);
    await sweepReplacedFiles();
    expect(readFileSync(held, 'utf8')).toBe(NEW);
  }
});

for (const [what, ending, record] of [
  ['kept text', '.json', (note: object) => ({ ...note, wrote: sha256(NEW), placed: true, kept: 'page_changed' })],
  ['the list of a pull that was killed', '.json.list', (note: object) => [['late', note]]],
] as Array<[string, string, (note: object) => unknown]>) inHome(`a drive that is away during a sweep does not end ${what}; a file deleted on it does`, async () => {
  const brain = join(home, 'brain'), held = join(dirname(page), '.gbrain-replaced', 'late'), at = new Date(Date.now() - 3_600_000);
  await sweepReplacedFiles();
  mkdirSync(notes(), { recursive: true }); mkdirSync(dirname(held));
  writeFileSync(page, NEW); writeFileSync(held, 'Typed by a person.\n'); utimesSync(held, at, at);
  const file = join(notes(), `late${ending}`);
  writeFileSync(file, JSON.stringify(record({ path: page, file: held, at: at.getTime(), before: sha256(OLD), size: OLD.length }))); utimesSync(file, at, at);
  renameSync(brain, `${brain}-away`);
  await sweepReplacedFiles();
  renameSync(`${brain}-away`, brain);
  await sweepReplacedFiles();
  expect([read(), ...keptFiles().map(kept => [kept.why, readFileSync(kept.file, 'utf8')])]).toEqual([NEW, ['page_changed', 'Typed by a person.\n']]);
  unlinkSync(held);
  await sweepReplacedFiles();
  expect(heldNames()).toEqual([]);
});

inHome('a pull that Git refuses leaves no second name of an edited page', async () => {
  const steps = holdFiles([page]);
  steps.next();
  writeFileSync(`${page}~`, `${OLD}draft\n`); renameSync(`${page}~`, page);
  atOnce(atOnce(steps)(() => sha256(NEW)));
  writeFileSync(`${page}~`, `${OLD}final\n`); renameSync(`${page}~`, page);
  await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual([`${OLD}final\n`, []]);
});

inHome('text written into an empty file is a whole text, never taken for a part of the save', async () => {
  writeFileSync(page, '');
  const fd = openSync(page, 'a');
  save('status: ok\n', sha256(''));
  writeSync(fd, 'ok\n'); closeSync(fd);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual(['ok\n', []]);
});

inHome('a move that never happened leaves the page as it is, whatever was written and taken out again since', async () => {
  atOnce(holdFiles([page]));
  const long = new Date(Date.now() - 3_600_000), list = join(notes(), heldNames().find(name => name.endsWith('.list'))!);
  utimesSync(list, long, long);
  appendFileSync(page, 'draft\n');
  await sweepReplacedFiles();
  writeFileSync(`${page}~`, `${OLD}final\n`); renameSync(`${page}~`, page);
  await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual([`${OLD}final\n`, []]);
});

inHome('what a program writes later never takes the place of what a person wrote into the page since', async () => {
  const program = openSync(page, 'r+');
  save();
  writeSync(program, `${OLD}line 1\n`, 0); quiet(program);
  writeFileSync(page, 'A person wrote this.\n');
  await sweepReplacedFiles();
  expect(read()).toBe('A person wrote this.\nline 1\n');
  ftruncateSync(program, 0); writeSync(program, 'Rewritten.\n', 0); closeSync(program);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect([read(), ...keptFiles().map(kept => readFileSync(kept.file, 'utf8'))]).toEqual(['A person wrote this.\nline 1\n', 'Rewritten.\n']);
});

inHome('a second program does not replace what the first one brought back', async () => {
  const first = openSync(page, 'r+');
  save();
  const second = openSync(page, 'r+');
  ftruncateSync(first, 0); writeSync(first, 'The first.\n', 0); closeSync(first);
  await sweepReplacedFiles();
  expect(read()).toBe('The first.\n');
  ftruncateSync(second, 0); writeSync(second, 'The second.\n', 0); closeSync(second);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect([read(), ...keptFiles().map(kept => readFileSync(kept.file, 'utf8'))]).toEqual(['The first.\n', 'The second.\n']);
});

inHome('a save somebody undid stays undone', async () => {
  const fd = openSync(page, 'r+');
  save();
  ftruncateSync(fd, 0); writeSync(fd, 'Rewritten.\n', 0); closeSync(fd);
  writeFileSync(page, OLD);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect([read(), ...keptFiles().map(kept => readFileSync(kept.file, 'utf8'))]).toEqual([OLD, 'Rewritten.\n']);
});

test('a program that writes at any moment while its late text is brought back leaves nothing torn', () => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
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
  const fd = openSync(page, 'a');
  save('# Plan\n\nNo break');
  writeSync(fd, 'late\n'); closeSync(fd);
  await sweepReplacedFiles();
  expect(read()).toBe('# Plan\n\nNo break\nlate\n');
});

for (const [name, set] of [
  ['without exchange', () => __setPlainRenamesForTest(true)],
  ['that can not say who has a file open', () => __setLeasesForTest(false)],
  ['on the network', () => __setNetworkDiskForTest(() => true)],
] as [string, () => void][]) inHome(`on a disk ${name}, late text follows or is told`, async () => {
  set();
  const fd = openSync(page, 'a');
  save();
  expect(read()).toBe(NEW);
  writeSync(fd, 'late\n'); quiet(fd); closeSync(fd);
  await sweepReplacedFiles();
  expect(read()).toBe(`${NEW}late\n`);
  const rewrite = openSync(page, 'r+');
  save('Next.\n', sha256(`${NEW}late\n`));
  ftruncateSync(rewrite, 0); writeSync(rewrite, 'Rewritten.\n', 0);
  closeSync(rewrite);
  await Bun.sleep(2_100);
  await sweepReplacedFiles();
  expect([read(), ...keptFiles().map(kept => readFileSync(kept.file, 'utf8'))]).toEqual(name === 'without exchange' ? ['Next.\n', 'Rewritten.\n'] : ['Rewritten.\n']);
});

inHome('a process that goes on brings late text back by itself, but not while recovery may still need the page as it is', async () => {
  let asked = 0, leave = [page];
  const brain = {}, another = {};
  askUnfinished(brain, async () => { asked++; return path => leave.includes(path); });
  askUnfinished(another, async () => () => false);
  const until = async (done: () => boolean) => { while (!done()) await Bun.sleep(50); };
  try {
    const fd = openSync(page, 'a');
    save();
    writeSync(fd, 'late\n'); closeSync(fd);
    await until(() => asked > 0);
    await Bun.sleep(200);
    expect(read()).toBe(NEW);
    leave = [];
    await until(() => read() !== NEW);
    expect(read()).toBe(`${NEW}late\n`);
  } finally { askUnfinished(brain, null); askUnfinished(another, null); }
}, 120_000);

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
  let ended = false, kills = 0, unsure = 0;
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
    expect([n, late || keptFiles().length], text).toEqual([n, wasHeld || wasThere ? 1 : 0]);
    expect(late).toBeLessThan(2);
    expect([OLD, `${OLD}agent\n`]).toContain(text.replace('LATE\n', ''));
    // Cut short between adding the text and noting that: told, with the text in both places or only in the kept file.
    const told = keptFiles();
    expect(told.map(kept => [kept.why, readFileSync(kept.file, 'utf8')]), String(n)).toEqual(told.length ? [['maybe_added', `${OLD}LATE\n`]] : []);
    if (told.length) unsure++;
  }
  expect(unsure).toBeLessThan(5);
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
  const append = ['a.md', 'b.md'].map(name => openSync(join(copy, name), 'a')), rewrite = openSync(join(copy, 'c.md'), 'r+');
  await withEnv({ GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, () => pullRepo(copy));
  expect([readFileSync(join(copy, 'a.md'), 'utf8'), existsSync(join(copy, 'b.md'))]).toEqual([NEW, false]);
  for (const fd of append) { writeSync(fd, 'late\n'); closeSync(fd); }
  ftruncateSync(rewrite, 0); writeSync(rewrite, 'Rewritten.\n', 0); closeSync(rewrite);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect(['a.md', 'b.md', 'c.md', 'd.md'].map(name => readFileSync(join(copy, name), 'utf8'))).toEqual([`${NEW}late\n`, `${OLD}late\n`, 'Rewritten.\n', NEW]);
  expect([heldNames(), statSync(join(copy, 'd.md')).nlink]).toEqual([[], 1]);
});

inHome('text written during a move of a process that died is told by the next one', async () => {
  const gone = join(dirname(page), 'gone.md'), same = join(dirname(page), 'same.md');
  writeFileSync(gone, OLD); writeFileSync(same, OLD);
  const append = openSync(page, 'a'), rewrite = openSync(gone, 'r+');
  atOnce(holdFiles([page, gone, same]));
  unlinkSync(page); writeFileSync(page, NEW); unlinkSync(gone);
  writeSync(append, 'late\n'); closeSync(append);
  ftruncateSync(rewrite, 0); writeSync(rewrite, 'Rewritten.\n', 0); closeSync(rewrite);
  await sweepReplacedFiles();
  expect(read()).toBe(NEW);
  const long = new Date(Date.now() - 3_600_000);
  for (const name of heldNames().filter(name => name.endsWith('.list'))) {
    const list = join(notes(), name);
    writeFileSync(list, readFileSync(list, 'utf8').replace(/"at":\d+/g, `"at":${long.getTime()}`)); utimesSync(list, long, long);
  }
  await sweepReplacedFiles();
  expect([read(), readFileSync(same, 'utf8'), statSync(same).nlink]).toEqual([NEW, OLD, 1]);
  expect(keptFiles().map(kept => [kept.path, kept.why, readFileSync(kept.file, 'utf8')]).sort()).toEqual([[gone, 'page_deleted', 'Rewritten.\n'], [page, 'page_changed', `${OLD}late\n`]]);
});

inHome('a folder that can not be read never stops a sync', async () => {
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(notes(), 'not a folder');
  await sweepReplacedFiles();
  save();
  expect(read()).toBe(NEW);
});
