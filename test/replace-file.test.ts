/**
 * What a person writes into a page's file while gbrain replaces it (src/core/replace-file.ts). Each case forces one order of
 * events with an open handle or an edit at the last moment; the text must end up in the page's file, or be held and told.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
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
  const told: Notice[] = [], engine = { executeRaw: async () => [{ local_path: sourceRoot }] } as never;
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

inHome('added text follows into a page that was saved again meanwhile, and not a second time when the page already has it', async () => {
  const first = openSync(page, 'a');
  save();
  writeSync(first, 'late\n'); closeSync(first);
  writePageFile(page, `${NEW}Second save.\n`, sha256(NEW));
  await sweepReplacedFiles();
  expect(read()).toBe(`${NEW}Second save.\nlate\n`);
  const second = openSync(page, 'a'), was = read();
  writePageFile(page, `${was}Third save.\n`, sha256(was));
  writeSync(second, 'again\n'); closeSync(second);
  appendFileSync(page, 'again\n');
  await sweepReplacedFiles();
  expect([read(), heldNames()]).toEqual([`${was}Third save.\nagain\n`, []]);
});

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
  const append = ['a.md', 'b.md'].map(name => openSync(join(copy, name), 'a')), rewrite = openSync(join(copy, 'c.md'), 'r+');
  await withEnv({ GBRAIN_GIT_ALLOW_FILE_TRANSPORT: '1' }, () => pullRepo(copy));
  expect([readFileSync(join(copy, 'a.md'), 'utf8'), existsSync(join(copy, 'b.md'))]).toEqual([NEW, false]);
  for (const fd of append) { writeSync(fd, 'late\n'); closeSync(fd); }
  ftruncateSync(rewrite, 0); writeSync(rewrite, 'Rewritten.\n', 0); closeSync(rewrite);
  await sweepReplacedFiles(); await sweepReplacedFiles();
  expect(['a.md', 'b.md', 'c.md', 'd.md'].map(name => readFileSync(join(copy, name), 'utf8'))).toEqual([`${NEW}late\n`, `${OLD}late\n`, 'Rewritten.\n', NEW]);
  expect([heldNames(), statSync(join(copy, 'd.md')).nlink]).toEqual([[], 1]);
});

inHome('text written during a move of a process that died is brought back or told by the next one', async () => {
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
