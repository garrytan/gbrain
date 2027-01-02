/**
 * #14161: `gbrain git commit-push` and `--pull` dropped a local edit when another computer had made the same edit elsewhere in
 * that file, because Git's patch id ignores place and whitespace.
 *
 * Protects: a local commit is left out of a merge only when the remote holds a real copy of it, and one remote commit stands for
 * one local commit; every other edit is on the remote and in the file afterwards. Where it can't be told, and it makes a difference,
 * the command stops with `integrate_conflict` and changes nothing. Real copies stay out: one the remote reverted doesn't come back, with every Git version, also when the
 * remote's file had moved on, the change was to a file's mode, or the whole history was rewritten. It holds for a push, a pull,
 * the keep-checkout publish of a managed brain and `sources git-reconcile`.
 * Seams: GBRAIN_GIT_NO_MERGE_TREE runs the path of an older Git, GBRAIN_JOB_CHILD_CLI names git-reconcile's child; otherwise real git against a local bare remote.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { commitAndPush, pullShared } from '../src/core/git/commit-push.ts';
import { reconcileCheckout } from '../src/core/git/reconcile.ts';
import { withEnv } from './helpers/with-env.ts';

let home: string, bare: string, here: string, there: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'protocol.file.allow=always', ...args], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', env: process.env });
const note = (dir: string) => join(dir, 'note.md');
const read = (dir: string) => readFileSync(note(dir), 'utf8');
const onRemote = (path = 'note.md') => git(bare, 'show', `main:${path}`);
const lastMessage = () => git(bare, 'log', '-1', '--format=%B', 'main');

const CHORES = ['make the bed', 'feed the cat', 'open the post', 'pay the bills', 'water the garden', 'lock the shed', 'write the diary'];
/** Three days with the same seven chores each, so an edit in one day has the same surroundings in every other. */
const PLAN = ['Friday', 'Saturday', 'Sunday'].map(day => `# ${day}\n\n${CHORES.map(chore => `- [ ] ${chore}\n`).join('')}`).join('\n');
/** The line of `chore` under the `day`-th heading. */
function editDay(text: string, day: number, chore: string, to: (line: string) => string): string {
  const lines = text.split('\n');
  let heading = -1;
  return lines.map(line => { if (line.startsWith('# ')) heading++; return heading === day && line.includes(chore) ? to(line) : line; }).join('\n');
}
const done = (day: number, chore = 'pay the bills') => (text: string) => editDay(text, day, chore, line => line.replace('[ ]', '[x]'));
const say = (from: string, to: string) => (text: string) => text.replace(`status: ${from}`, `status: ${to}`);

const write = (dir: string, change: (text: string) => string) => writeFileSync(note(dir), change(read(dir)));
let written = 0;
/** Written some time ago, so taking a commit over later changes its commit date, as in real life. */
const commit = (dir: string, message: string) => { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', message, '--date', `${1_760_000_000 + written++} +0000`); return git(dir, 'rev-parse', 'HEAD').trim(); };
const push = (dir: string) => git(dir, 'push', '-q', 'origin', 'main');
const editThere = (change: (text: string) => string) => { write(there, change); commit(there, 'there'); push(there); };
const shareAttributes = (text: string) => { writeFileSync(join(here, '.gitattributes'), text); commit(here, 'attributes'); push(here); git(there, 'pull', '-q', '--ff-only'); };
/** Takes a commit made here over to the other computer, as a new commit. */
const copyThere = (sha: string) => { git(there, 'fetch', '-q', here, 'main'); git(there, 'cherry-pick', sha); };

function start(text: string): void {
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  for (const dir of [here, there]) {
    git(home, 'clone', '-q', bare, dir);
    git(dir, 'config', 'user.name', 'Alice Example'); git(dir, 'config', 'user.email', 'alice@example.com'); git(dir, 'config', 'core.fileMode', 'true');
    if (dir === there) break;
    git(dir, 'checkout', '-q', '-B', 'main');
    writeFileSync(note(dir), text); writeFileSync(join(dir, 'other.md'), 'other\n');
    commit(dir, 'start'); git(dir, 'push', '-q', '-u', 'origin', 'main');
  }
}

beforeAll(() => { process.env.GBRAIN_GIT_ALLOW_FILE_TRANSPORT = '1'; });
afterAll(() => { delete process.env.GBRAIN_GIT_ALLOW_FILE_TRANSPORT; });
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'gbrain-14161-')); bare = join(home, 'remote.git'); here = join(home, 'here'); there = join(home, 'there'); });
afterEach(() => { delete process.env.GBRAIN_GIT_NO_MERGE_TREE; rmSync(home, { recursive: true, force: true }); });

const publish = {
  'commit-push': () => expect(commitAndPush({ repo: here, paths: ['note.md'], message: 'here', cwd: here }).outcome).toBe('pushed'),
  '--pull, then a push': () => {
    commit(here, 'here');
    expect(pullShared(here)).toMatchObject({ status: 'advanced', merged: true });
    expect(commitAndPush({ repo: here, pushOnly: true, cwd: here }).outcome).toBe('pushed');
  },
  'the keep-checkout publish of a managed brain': () => {
    commit(here, 'here');
    expect(commitAndPush({ repo: here, pushOnly: true, keepCheckout: true, cwd: here }).outcome).toMatch(/^pushed/);
    git(here, 'fetch', '-q', 'origin'); git(here, 'merge', '-q', '--ff-only', 'origin/main');
  },
  'sources git-reconcile': async () => {
    commit(here, 'here');
    const cli = join(home, 'gbrain');
    writeFileSync(cli, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, '..', 'src', 'cli.ts')}' "$@"\n`, { mode: 0o755 });
    await withEnv({ GBRAIN_HOME: join(home, 'gbrain-home'), GBRAIN_JOB_CHILD_CLI: cli }, () => reconcileCheckout(here));
  },
};

/** The push and the pull both refuse, and nothing changes on the remote or in the file. */
function stops(): void {
  const theirs = onRemote(), mine = read(here), head = git(here, 'rev-parse', 'HEAD');
  expect(() => commitAndPush({ repo: here, pushOnly: true, cwd: here })).toThrow(expect.objectContaining({ code: 'integrate_conflict' }));
  expect(() => pullShared(here)).toThrow(expect.objectContaining({ code: 'integrate_conflict' }));
  expect([onRemote(), read(here), git(here, 'rev-parse', 'HEAD')]).toEqual([theirs, mine, head]);
}

describe('the same edit elsewhere in the file is not a copy', () => {
  for (const [how, run] of Object.entries(publish)) {
    test(`the same chore done on two days, ${how}: both stay, on the remote and in the file`, async () => {
      start(PLAN);
      editThere(done(0));
      write(here, done(1));
      await run();
      expect(onRemote()).toBe(done(0)(done(1)(PLAN)));
      expect(read(here)).toBe(done(0)(done(1)(PLAN)));
    }, 60_000);
  }

  test('the same line added under another day stays', () => {
    const extra = (day: number) => (text: string) => editDay(text, day, 'pay the bills', line => `${line}\n  Ask for a receipt.`);
    start(PLAN);
    editThere(extra(2));
    write(here, extra(0));
    publish['commit-push']();
    expect(onRemote()).toBe(extra(0)(extra(2)(PLAN)));
    expect(read(here)).toBe(onRemote());
  });

  test('a page closed there, and closed, opened and closed again here, is closed', () => {
    start(`status: open\n\n${PLAN}`);
    editThere(say('open', 'closed'));
    write(here, say('open', 'closed')); commit(here, 'closed');
    write(here, say('closed', 'open')); commit(here, 'open again');
    write(here, say('open', 'closed'));
    publish['commit-push']();
    expect(onRemote()).toStartWith('status: closed\n');
    expect(read(here)).toStartWith('status: closed\n');
  });

  test('a page closed there and changed elsewhere since, and closed, opened and closed again here, is closed', () => {
    start(`status: open\n\n${PLAN}`);
    editThere(done(2, 'write the diary')); editThere(say('open', 'closed')); editThere(done(0));
    for (const [from, to] of [['open', 'closed'], ['closed', 'open'], ['open', 'closed']] as const) { write(here, say(from, to)); commit(here, to); }
    expect(commitAndPush({ repo: here, pushOnly: true, cwd: here }).outcome).toBe('pushed');
    expect(onRemote()).toBe(done(2, 'write the diary')(done(0)(`status: closed\n\n${PLAN}`)));
  });

  test('one line indented differently on the two computers stops as a conflict and changes nothing', () => {
    const code = '```sh\nif true\nthen\nrun\nstop\nfi\n```\n', indent = (by: string) => (text: string) => text.replace('\nrun', `\n${by}run`);
    start(code);
    editThere(indent('  '));
    write(here, indent('    '));
    expect(() => commitAndPush({ repo: here, paths: ['note.md'], message: 'here', cwd: here })).toThrow(expect.objectContaining({ code: 'integrate_conflict' }));
    expect(read(here)).toBe(indent('    ')(code));
    expect(onRemote()).toBe(indent('  ')(code));
  });

  test('three edits here and one like them there: every edit is in the file once', () => {
    start(PLAN);
    editThere(done(0));
    for (const day of [1, 0, 2]) { write(here, done(day)); if (day !== 2) commit(here, `day ${day}`); }
    publish['commit-push']();
    expect(read(here)).toBe(done(0)(done(1)(done(2)(PLAN))));
    expect(onRemote()).toBe(read(here));
  });

  test('days with the same heading, a copy among the edits: the edit Git would take for the one in the next day is not dropped', () => {
    const alike = PLAN.replace(/^# .*$/gm, '# Day');
    start(alike);
    write(here, done(2, 'feed the cat')); const sha = commit(here, 'cat');
    write(here, done(1, 'open the post'));
    write(there, text => editDay(text, 0, 'water the garden', line => line.replace('[ ]', '[~]'))); commit(there, 'garden');
    copyThere(sha); git(there, 'revert', '--no-edit', 'HEAD');
    write(there, done(2, 'open the post')); commit(there, 'post'); write(there, done(2, 'write the diary')); commit(there, 'diary'); push(there);
    const theirs = onRemote(), mine = read(here);
    expect(() => commitAndPush({ repo: here, paths: ['note.md'], message: 'here', cwd: here })).toThrow(expect.objectContaining({ code: 'integrate_conflict' }));
    expect(read(here)).toBe(mine);
    expect(onRemote()).toBe(theirs);
  });

  for (const attributes of ['', '*.md merge\n', '*.md merge=text\n']) test(`days with the same heading: an edit two ways of merging place differently stops as a conflict (${attributes.trim() || 'no attributes'})`, () => {
    const alike = PLAN.replace(/^# .*$/gm, '# Day'), begun = (day: number, chore: string) => (text: string) => editDay(text, day, chore, line => line.replace('[ ]', '[~]'));
    start(alike);
    if (attributes) shareAttributes(attributes);
    write(here, done(2, 'feed the cat')); const sha = commit(here, 'cat');
    write(here, done(1, 'open the post')); commit(here, 'post');
    write(there, begun(0, 'water the garden')); commit(there, 'garden');
    copyThere(sha); git(there, 'revert', '--no-edit', 'HEAD');
    for (const [i, change] of [done(2, 'open the post'), done(2, 'write the diary'), begun(1, 'feed the cat')].entries()) { write(there, change); commit(there, `more ${i}`); }
    push(there);
    stops();
  });

  for (const cron of [false, true]) test(`a second list of the same chores put above the first there, one ticked in each: stops as a conflict${cron ? ', also with the same author, second and message' : ''}`, () => {
    const list = `# Chores\n\n${CHORES.map(chore => `- [ ] ${chore}\n`).join('')}\n`;
    start(list);
    const sync = (dir: string) => {
      write(dir, done(0));
      if (cron) execFileSync('git', ['-C', dir, 'commit', '-qam', 'sync notes'], { env: { ...process.env, GIT_AUTHOR_DATE: '1760000000 +0000', GIT_COMMITTER_DATE: '1760000000 +0000' } });
      else commit(dir, dir);
    };
    sync(here);
    write(there, text => list + text); commit(there, 'new list');
    sync(there); push(there);
    stops();
  });

  test('a commit taken over with -x and moved to another day there: stops as a conflict', () => {
    start(PLAN);
    write(here, done(0)); const sha = commit(here, 'here');
    git(there, 'fetch', '-q', here, 'main'); git(there, 'cherry-pick', '-x', sha);
    write(there, () => done(1)(PLAN)); git(there, 'commit', '-qa', '--amend', '--no-edit'); push(there);
    stops();
  });

  test('a file merged with merge=union keeps the lines of both next to a copy', () => {
    start('one\n');
    shareAttributes('*.md merge=union\n');
    writeFileSync(join(here, 'other.md'), 'mine\n'); const sha = commit(here, 'other');
    write(here, text => `${text}here\n`); commit(here, 'here');
    write(there, text => `${text}there\n`); commit(there, 'there');
    copyThere(sha); git(there, 'revert', '--no-edit', 'HEAD'); push(there);
    expect(commitAndPush({ repo: here, pushOnly: true, cwd: here }).outcome).toBe('pushed');
    expect(onRemote().split('\n').sort()).toEqual(['', 'here', 'one', 'there']);
    expect(onRemote('other.md')).toBe('other\n');
  });

  test('with an older Git the same edit elsewhere stops as a conflict and changes nothing', () => {
    process.env.GBRAIN_GIT_NO_MERGE_TREE = '1';
    start(PLAN);
    editThere(done(0));
    write(here, done(1));
    expect(() => commitAndPush({ repo: here, paths: ['note.md'], message: 'here', cwd: here })).toThrow(expect.objectContaining({ code: 'integrate_conflict' }));
    expect(read(here)).toBe(done(1)(PLAN));
    expect(onRemote()).toBe(done(0)(PLAN));
  });
});

for (const older of [false, true]) {
  describe(`a real copy is still left out${older ? ', with an older Git' : ''}`, () => {
    beforeEach(() => { if (older) process.env.GBRAIN_GIT_NO_MERGE_TREE = '1'; });
    const pushOnly = () => expect(commitAndPush({ repo: here, pushOnly: true, cwd: here }).outcome).toBe('pushed');

    test('taken over after other edits of the same file there, then reverted: it does not come back', () => {
      start(PLAN);
      write(here, done(1)); const sha = commit(here, 'here');
      write(there, text => `Plan of the week\n\n${done(2, 'write the diary')(text)}`); commit(there, 'more');
      copyThere(sha); git(there, 'revert', '--no-edit', 'HEAD'); push(there);
      pushOnly();
      expect(onRemote()).toBe(`Plan of the week\n\n${done(2, 'write the diary')(PLAN)}`);
      expect(read(here)).toBe(onRemote());
      expect(lastMessage()).toContain(sha.slice(0, 12));
    });

    const takenOver = { 'as is': [], 'with -x': ['-x'], reworded: ['reword'] };
    const between = { 'only its return': (_: string) => {}, 'its return and another file': (dir: string) => writeFileSync(join(dir, 'other.md'), 'mine\n'), 'its return and another line': (dir: string) => write(dir, text => `${text}\nMore.\n`) };
    for (const [how, args] of Object.entries(takenOver)) for (const [what, also] of Object.entries(between)) {
      test(`a line removed, brought back and removed again, with ${what} in between, the last removal taken over ${how} and reverted: the line stays on the remote`, () => {
        const text = `# Project\nKeep this note.\n\n${CHORES.join('\n')}\n`, drop = (from: string) => from.replace('Keep this note.\n', '');
        start(text);
        write(here, drop); commit(here, 'remove');
        write(here, () => text); also(here); commit(here, 'return');
        write(here, drop); commit(here, 'remove again');
        if (what === 'only its return') git(there, 'config', 'revert.reference', 'true');
        git(there, 'fetch', '-q', here, 'main'); git(there, 'cherry-pick', ...args.filter(arg => arg === '-x'), 'FETCH_HEAD');
        if (how === 'reworded') git(there, 'commit', '-q', '--amend', '-m', 'drop note');
        git(there, 'revert', '--no-edit', 'HEAD'); push(there);
        const theirs = onRemote();
        try { commitAndPush({ repo: here, pushOnly: true, cwd: here }); } catch (e) { expect(e).toMatchObject({ code: 'integrate_conflict' }); expect(onRemote()).toBe(theirs); }
        expect(onRemote()).toContain('Keep this note.');
      });
    }

    test('an edit made twice here, the first taken over and reverted there: stops', () => {
      start(PLAN);
      writeFileSync(join(there, 'other.md'), 'theirs\n'); commit(there, 'other');
      write(here, done(1)); const sha = commit(here, 'tick');
      write(here, () => PLAN); commit(here, 'untick');
      write(here, done(1)); commit(here, 'tick again');
      copyThere(sha); git(there, 'revert', '--no-edit', 'HEAD'); push(there);
      stops();
    });

    test('two commits taken over in the other order, one reworded and reverted: it does not come back', () => {
      start(PLAN);
      write(here, done(1)); const sha = commit(here, 'chore');
      writeFileSync(join(here, 'other.md'), 'mine\n'); const other = commit(here, 'other');
      copyThere(other); git(there, 'cherry-pick', sha); git(there, 'commit', '-q', '--amend', '-m', 'reworded'); git(there, 'revert', '--no-edit', 'HEAD'); push(there);
      pushOnly();
      expect(onRemote()).toBe(PLAN);
      expect(read(here)).toBe(PLAN);
      expect(onRemote('other.md')).toBe('mine\n');
    });

    test('a pushed commit reverted there, with a later edit of the next line here: stops instead of bringing it back', () => {
      start(PLAN);
      write(here, done(1)); commit(here, 'here'); push(here);
      git(there, 'pull', '-q', '--ff-only'); git(there, 'revert', '--no-edit', 'HEAD'); push(there);
      write(here, done(1, 'water the garden')); commit(here, 'next line');
      stops();
    });

    test('taken over next to a line indented there, then reverted, with patch ids set to count whitespace: it does not come back', () => {
      const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}\n`).join('');
      start(lines); git(here, 'config', 'patchid.verbatim', 'true');
      write(here, text => text.replace('line 2\n', '')); const sha = commit(here, 'remove');
      write(there, text => text.replace('line 4\n', '  line 4\n')); commit(there, 'indent');
      copyThere(sha); git(there, 'revert', '--no-edit', 'HEAD'); push(there);
      pushOnly();
      expect(onRemote()).toBe(lines.replace('line 4\n', '  line 4\n'));
      expect(read(here)).toBe(onRemote());
    });

    test('taken over under another author line after other edits there, then reverted: stops instead of bringing it back', () => {
      start(PLAN);
      write(here, done(1)); const sha = commit(here, 'here');
      write(there, text => `Plan of the week\n\n${text}`); commit(there, 'more');
      copyThere(sha); git(there, 'commit', '-q', '--amend', '-m', 'Merged from a pull request (#12)', '--author', 'Bob Example <bob@example.com>', '--date', '2026-01-02T03:04:05Z');
      git(there, 'revert', '--no-edit', 'HEAD'); push(there);
      stops();
    });

    test('taken over and reverted there, with a later edit of the next line here: stops instead of bringing it back', () => {
      start(PLAN);
      writeFileSync(join(there, 'other.md'), 'theirs\n'); commit(there, 'other');
      write(here, done(1)); copyThere(commit(here, 'here')); git(there, 'revert', '--no-edit', 'HEAD'); push(there);
      write(here, done(1, 'water the garden')); commit(here, 'next line');
      stops();
    });

    test('beside the same edit elsewhere: only the copy is left out', () => {
      start(PLAN);
      write(here, done(0, 'feed the cat')); const sha = commit(here, 'cat');
      copyThere(sha); git(there, 'revert', '--no-edit', 'HEAD'); write(there, done(0)); commit(there, 'there'); push(there);
      writeFileSync(join(here, 'other.md'), 'mine\n'); commit(here, 'other');
      pushOnly();
      expect(onRemote()).toBe(done(0)(PLAN));
      expect(onRemote('other.md')).toBe('mine\n');
    });

    test('a file added, a file removed and a changed mode, all taken over and reverted there', () => {
      start(PLAN);
      writeFileSync(join(here, 'new.md'), 'new\n'); rmSync(join(here, 'other.md')); chmodSync(note(here), 0o755);
      copyThere(commit(here, 'files')); git(there, 'revert', '--no-edit', 'HEAD'); push(there);
      pushOnly();
      expect(git(bare, 'ls-tree', '--format=%(objectmode) %(path)', 'main')).toBe('100644 note.md\n100644 other.md\n');
      expect(statSync(note(here)).mode & 0o111).toBe(0);
    });

    test('the whole history rewritten there from its first commit: the push waits, and goes on once the owner chose the old history too', () => {
      start(PLAN);
      write(here, done(1)); commit(here, 'here'); push(here);
      git(there, 'fetch', '-q', 'origin'); git(there, 'checkout', '-q', '-B', 'main', 'origin/main');
      git(there, '-c', 'user.name=Bob Example', 'rebase', '-q', '--root', '--reset-author-date'); git(there, 'push', '-q', '--force', 'origin', 'main');
      writeFileSync(join(here, 'other.md'), 'mine\n'); commit(here, 'other');
      const rewritten = git(bare, 'rev-parse', 'main').trim();
      expect(() => commitAndPush({ repo: here, pushOnly: true, cwd: here })).toThrow(expect.objectContaining({ code: 'upstream_rewritten' }));
      expect(git(bare, 'rev-parse', 'main').trim()).toBe(rewritten);
      expect(commitAndPush({ repo: here, pushOnly: true, cwd: here, expectRemote: rewritten }).outcome).toBe('pushed');
      expect(onRemote()).toBe(done(1)(PLAN));
      expect(onRemote('other.md')).toBe('mine\n');
    });
  });
}

test('days with the same heading, a copy that Git put under another day there, then reverted: it does not come back', () => {
  const alike = PLAN.replace(/^# .*$/gm, '# Day'), begun = (day: number, chore: string) => (text: string) => editDay(text, day, chore, line => line.replace('[ ]', '[~]'));
  start(alike);
  write(here, done(1, 'open the post')); const sha = commit(here, 'here');
  write(there, text => done(2, 'write the diary')(begun(1, 'feed the cat')(begun(0, 'water the garden')(text)))); commit(there, 'more');
  const before = read(there);
  copyThere(sha); git(there, 'revert', '--no-edit', 'HEAD'); push(there);
  expect(commitAndPush({ repo: here, pushOnly: true, cwd: here }).outcome).toBe('pushed');
  expect(onRemote()).toBe(before);
});

test('the same edit made on both computers, and developed there, is one edit', () => {
  start(PLAN);
  editThere(done(1));
  editThere(text => text.replace('- [x] pay the bills', '- [x] pay the bills, all three'));
  write(here, done(1));
  publish['commit-push']();
  expect(onRemote()).toBe(done(1)(PLAN).replace('- [x] pay the bills', '- [x] pay the bills, all three'));
  expect(read(here)).toBe(onRemote());
});
