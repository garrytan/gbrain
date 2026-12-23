/**
 * #13494: replacing or removing a canonical file never loses a save made in that instant (replace-file.ts), and a crash
 * in between is undone by recovery (staging.ts) without guessing what a file is.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from '../src/core/persistence/digest.ts';
import { atomicWriteFileSync } from '../src/core/atomic-write.ts';
import { exchangePath, removalPath, removeCheckedFile, replaceCheckedFile, replaceFileSeams, swapFiles } from '../src/core/persistence/replace-file.ts';
import { cleanupRecoveryStaging, recoveryStagingFile, reservedStage, restoreBeforeStage, undoInterruptedReplacement, type RecoveryStaging } from '../src/core/persistence/staging.ts';
import { beforeStagePath } from '../src/core/persistence/large-file.ts';

let root: string, path: string, stage: string;
const read = (file: string) => existsSync(file) ? readFileSync(file, 'utf8') : null;
const changed = () => new Error('changed');
const checked = (content: string | null) => ({ hash: content === null ? null : sha256(content), changed });
const replace = (expected: string | null) => replaceCheckedFile(stage, sha256('ours'), path, checked(expected));
/** An editor that writes a new file and renames it over the page. */
const saveByRename = (content: string) => { writeFileSync(join(root, 'editor'), content); renameSync(join(root, 'editor'), path); };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'replace-file-'));
  path = join(root, 'page.md'); stage = join(root, 'stage');
});
afterEach(() => {
  delete replaceFileSeams.before; delete replaceFileSeams.swapped; delete replaceFileSeams.back; delete replaceFileSeams.unsupported;
  rmSync(root, { recursive: true, force: true });
});

describe('replaceCheckedFile', () => {
  beforeEach(() => { writeFileSync(path, 'checked'); writeFileSync(stage, 'ours'); });

  test('this system can trade two names, so the tests below cover the swap', () => {
    if (process.platform === 'win32') return;
    expect(swapFiles(stage, path)).toBe(true);
    expect([read(path), read(stage)]).toEqual(['ours', 'checked']);
    expect(swapFiles(stage, join(root, 'missing'))).toBe(false);
  });

  test('puts the prepared file in place of the checked one and leaves nothing behind', () => {
    replace('checked');
    expect([read(path), readdirSync(root)]).toEqual(['ours', ['page.md']]);
  });

  for (const [how, save] of [['in place', (content: string) => writeFileSync(path, content)], ['by renaming a new file over it', saveByRename]] as const) {
    test(`a save made ${how} in that instant stays, and the caller hears of it`, () => {
      replaceFileSeams.before = () => save('saved');
      expect(() => replace('checked')).toThrow('changed');
      expect([read(path), read(stage)]).toEqual(['saved', 'ours']);
    });
  }

  test('a second save while the first is put back stays at the path, and the first is kept', () => {
    replaceFileSeams.before = () => saveByRename('first');
    replaceFileSeams.swapped = () => saveByRename('second');
    expect(() => replace('checked')).toThrow('changed');
    expect([read(path), read(exchangePath(stage))]).toEqual(['second', 'first']);
  });

  test('a second save into our file, right before it is taken back, is not deleted with it', () => {
    if (process.platform === 'win32') return;
    replaceFileSeams.before = () => writeFileSync(path, 'first');
    // Shorter than ours and its beginning, as a stage cut short would be.
    replaceFileSeams.back = () => writeFileSync(path, 'ou');
    expect(() => atomicWriteFileSync(path, 'ours', { replace: tmp => { stage = tmp; replaceCheckedFile(tmp, sha256('ours'), path, checked('checked')); } })).toThrow('changed');
    expect([read(path), read(exchangePath(stage))]).toEqual(['ou', 'first']);
  });

  test('a link to the same bytes that took the place of the page stays a link', () => {
    if (process.platform === 'win32') return;
    writeFileSync(join(root, 'sibling'), 'checked');
    const link = () => { unlinkSync(path); symlinkSync(join(root, 'sibling'), path); };
    for (const unsupported of [false, true]) {
      for (const early of [false, true]) {
        replaceFileSeams.unsupported = unsupported;
        for (const run of [() => replace('checked'), () => removeCheckedFile(path, stage, checked('checked'))]) {
          writeFileSync(join(root, 'page.new'), 'checked'); renameSync(join(root, 'page.new'), path);
          if (early) link(); else replaceFileSeams.before = link;
          expect(run).toThrow('changed');
          replaceFileSeams.before = undefined;
          expect([lstatSync(path).isSymbolicLink(), read(stage)]).toEqual([true, 'ours']);
        }
      }
    }
  });

  test('a pipe that took the place of the page is not read, and stays', () => {
    if (process.platform === 'win32') return;
    replaceFileSeams.before = () => { unlinkSync(path); execFileSync('mkfifo', [path]); };
    expect(() => replace('checked')).toThrow('changed');
    expect([lstatSync(path).isFIFO(), read(stage)]).toEqual([true, 'ours']);
  });

  test('a file removed or replaced by a link or a directory in that instant is left as it is', () => {
    replaceFileSeams.before = () => unlinkSync(path);
    expect(() => replace('checked')).toThrow('changed');
    expect([read(path), read(stage)]).toEqual([null, 'ours']);
    replaceFileSeams.before = () => symlinkSync(join(root, 'nowhere'), path);
    expect(() => replace('checked')).toThrow('changed');
    expect([lstatSync(path).isSymbolicLink(), read(stage)]).toEqual([true, 'ours']);
    replaceFileSeams.before = () => { unlinkSync(path); mkdirSync(path); };
    expect(() => replace('checked')).toThrow('changed');
    expect([lstatSync(path).isDirectory(), read(stage)]).toEqual([true, 'ours']);
  });

  test('a new page never replaces a file that appeared meanwhile', () => {
    unlinkSync(path);
    replaceFileSeams.before = () => writeFileSync(path, 'saved');
    expect(() => replace(null)).toThrow('changed');
    expect([read(path), read(stage)]).toEqual(['saved', 'ours']);
    delete replaceFileSeams.before; unlinkSync(path);
    replace(null);
    expect([read(path), read(stage)]).toEqual(['ours', null]);
  });

  test('a system that cannot trade names compares right before the rename', () => {
    replaceFileSeams.unsupported = true;
    replaceFileSeams.before = () => writeFileSync(path, 'saved');
    expect(() => replace('checked')).toThrow('changed');
    expect([read(path), read(stage)]).toEqual(['saved', 'ours']);
    delete replaceFileSeams.before;
    replace('saved');
    expect([read(path), read(stage)]).toEqual(['ours', null]);
  });
});

describe('removeCheckedFile', () => {
  const remove = () => removeCheckedFile(path, stage, checked('checked'));
  beforeEach(() => writeFileSync(path, 'checked'));

  test('removes the checked file, and an absent one is no error', () => {
    remove(); expect(readdirSync(root)).toEqual([]);
    remove(); expect(readdirSync(root)).toEqual([]);
  });
  test('a save made in that instant stays', () => {
    replaceFileSeams.before = () => writeFileSync(path, 'saved');
    expect(remove).toThrow('changed');
    expect([read(path), read(stage)]).toEqual(['saved', null]);
  });
  test('a later save at the path stays too, and the earlier one is kept', () => {
    replaceFileSeams.before = () => writeFileSync(path, 'first');
    replaceFileSeams.swapped = () => writeFileSync(path, 'second');
    expect(remove).toThrow('changed');
    expect([read(path), read(removalPath(stage))]).toEqual(['second', 'first']);
  });
});

describe('a crash in between', () => {
  const large = 'before, a large prior file';
  const record = (over: { before?: string | null; after?: string | null; large?: boolean } = {}) => {
    const before = over.before === undefined ? large : over.before, after = over.after === undefined ? 'after' : over.after;
    return { path, root, mode: null, beforeHash: before === null ? null : sha256(before), afterHash: after === null ? null : sha256(after),
      staging: <RecoveryStaging>{ ...(after === null ? {} : { publication: recoveryStagingFile(path, after) }),
        ...(before === null ? {} : over.large ? { before: { path: beforeStagePath(path), hash: sha256(before), bytes: before.length } } : { restoration: recoveryStagingFile(path, before) }) } };
  };
  const stop = () => { throw new Error('stopped'); };
  /** Everything beside the page, by content. */
  const beside = () => readdirSync(root).filter(name => name !== 'page.md').map(name => read(join(root, name)));
  // The last one is the start of the file that takes its place, as a file cut short would be.
  const SAVES = [null, 'saved', 'bef'] as const;

  for (const save of SAVES) for (const isLarge of [false, true]) {
    const what = `${save === null ? 'an untouched file' : `the save "${save}"`}${isLarge ? ' (large prior file)' : ''}`;

    test(`while replacing: ${what} is at its path again`, () => {
      const r = record({ large: isLarge }), slot = r.staging.publication!;
      writeFileSync(path, large); writeFileSync(slot.path, 'after');
      if (save !== null) replaceFileSeams.before = () => writeFileSync(path, save);
      replaceFileSeams.swapped = stop;
      expect(() => replaceCheckedFile(slot.path, slot.hash, path, checked(large))).toThrow('stopped');
      undoInterruptedReplacement(r);
      expect([read(path), read(slot.path), beside()]).toEqual([save ?? large, 'after', ['after']]);
    });

    test(`while putting the prior file back: ${what} is at its path again`, () => {
      const r = record({ large: isLarge }), slot = (r.staging.before ?? r.staging.restoration)!;
      writeFileSync(path, 'after'); writeFileSync(slot.path, large);
      if (save !== null) replaceFileSeams.before = () => writeFileSync(path, save);
      replaceFileSeams.swapped = stop;
      expect(() => isLarge ? restoreBeforeStage(r, checked('after')) : replaceCheckedFile(slot.path, slot.hash, path, checked('after'))).toThrow('stopped');
      // An older gbrain's cleanup finds nothing to remove under the names it knows.
      cleanupRecoveryStaging(r, { priorIntact: true });
      expect(beside()).toEqual([save ?? 'after']);
      undoInterruptedReplacement(r);
      expect([read(path), read(slot.path), beside()]).toEqual([save ?? 'after', large, [large]]);
    });

    test(`while removing: ${what} is at its path again`, () => {
      const r = record({ after: null, large: isLarge });
      writeFileSync(path, large);
      if (save !== null) replaceFileSeams.before = () => writeFileSync(path, save);
      replaceFileSeams.swapped = stop;
      expect(() => removeCheckedFile(path, reservedStage(r), checked(large))).toThrow('stopped');
      expect(read(path)).toBeNull();
      undoInterruptedReplacement(r);
      expect([read(path), beside()]).toEqual([save ?? large, []]);
    });
  }

  test('while taking a new page away again, also with a record from before staging', () => {
    for (const r of [record({ before: null }), { ...record({ before: null }), staging: {} }]) {
      writeFileSync(path, 'after');
      replaceFileSeams.before = () => writeFileSync(path, 'saved'); replaceFileSeams.swapped = stop;
      expect(() => removeCheckedFile(path, reservedStage(r), checked('after'))).toThrow('stopped');
      undoInterruptedReplacement(r);
      expect([read(path), beside()]).toEqual(['saved', []]);
    }
  });

  test('a directory or a link that a replacement took from the path is back there', () => {
    if (process.platform === 'win32') return;
    for (const put of [() => { mkdirSync(path); writeFileSync(join(path, 'note'), 'inside'); }, () => symlinkSync(join(root, 'nowhere'), path)]) {
      const r = record(), slot = r.staging.publication!;
      writeFileSync(path, large); writeFileSync(slot.path, 'after');
      replaceFileSeams.before = () => { unlinkSync(path); put(); }; replaceFileSeams.swapped = stop;
      expect(() => replaceCheckedFile(slot.path, slot.hash, path, checked(large))).toThrow('stopped');
      undoInterruptedReplacement(r);
      const leaf = lstatSync(path);
      expect([leaf.isDirectory() || leaf.isSymbolicLink(), read(slot.path)]).toEqual([true, 'after']);
      rmSync(path, { recursive: true }); unlinkSync(slot.path);
    }
  });

  test('before the files traded places: the stage gets its name back', () => {
    const r = record(), slot = r.staging.publication!;
    writeFileSync(path, large); writeFileSync(exchangePath(slot.path), 'after');
    undoInterruptedReplacement(r);
    expect([read(path), read(slot.path), beside()]).toEqual([large, 'after', ['after']]);
    // The stage was written again before recovery ran.
    writeFileSync(exchangePath(slot.path), 'after');
    undoInterruptedReplacement(r);
    expect([read(path), read(slot.path), beside()]).toEqual([large, 'after', ['after']]);
  });

  test('a link to the bytes of our own file is not taken for it', () => {
    if (process.platform === 'win32') return;
    writeFileSync(join(root, 'sibling'), 'after');
    for (const stagedAgain of [false, true]) {
      const r = record(), slot = r.staging.publication!;
      writeFileSync(path, large); writeFileSync(slot.path, 'after');
      replaceFileSeams.before = () => { unlinkSync(path); symlinkSync(join(root, 'sibling'), path); }; replaceFileSeams.swapped = stop;
      expect(() => replaceCheckedFile(slot.path, slot.hash, path, checked(large))).toThrow('stopped');
      if (stagedAgain) writeFileSync(slot.path, 'after');
      undoInterruptedReplacement(r);
      expect([lstatSync(path).isSymbolicLink(), lstatSync(slot.path).isFile(), beside()]).toEqual([true, true, ['after', 'after']]);
      unlinkSync(path); unlinkSync(slot.path);
    }
  });

  test('a stage from an older gbrain whose name is almost as long as a name can be', () => {
    const r = record(), name = `${'n'.repeat(210)}.md`.slice(-210), long = join(root, name), slot = `${long}.tmp.00000000-1111-4222-8333-444444444444`;
    r.path = long; r.staging = { restoration: { ...r.staging.restoration!, path: slot } };
    writeFileSync(long, 'after'); writeFileSync(slot, large);
    replaceFileSeams.before = file => writeFileSync(file, 'saved'); replaceFileSeams.swapped = stop;
    expect(() => replaceCheckedFile(slot, sha256(large), long, checked('after'))).toThrow('stopped');
    undoInterruptedReplacement(r);
    expect([read(long), read(slot)]).toEqual(['saved', large]);
    replaceFileSeams.before = replaceFileSeams.swapped = undefined;
    replaceCheckedFile(slot, sha256(large), long, checked('saved'));
    removeCheckedFile(long, reservedStage(r), checked(large));
    expect(readdirSync(root)).toEqual([]);
  });

  test('a file saved after the crash stays, and so does the one from before', () => {
    const r = record(), slot = r.staging.publication!;
    writeFileSync(path, 'edited later'); writeFileSync(exchangePath(slot.path), 'saved');
    undoInterruptedReplacement(r);
    expect([read(path), beside()]).toEqual(['edited later', ['saved']]);
    writeFileSync(removalPath(slot.path), 'removed');
    undoInterruptedReplacement(r);
    expect([read(path), beside().sort()]).toEqual(['edited later', ['removed', 'saved']]);
  });

  test('a file saved in the instant recovery puts the one from before back stays at the path', () => {
    if (process.platform === 'win32') return;
    for (const before of [null, 'first']) {
      const r = record(), slot = r.staging.publication!;
      writeFileSync(path, large); writeFileSync(slot.path, 'after');
      if (before) replaceFileSeams.before = () => writeFileSync(path, before);
      replaceFileSeams.swapped = stop;
      expect(() => replaceCheckedFile(slot.path, slot.hash, path, checked(large))).toThrow('stopped');
      replaceFileSeams.back = () => saveByRename('newest');
      undoInterruptedReplacement(r);
      replaceFileSeams.back = undefined; undoInterruptedReplacement(r);
      expect([read(path), beside()]).toEqual(['newest', [before ?? large]]);
      unlinkSync(exchangePath(slot.path));
    }
  });

  test('foreign bytes under a staging name are refused and never become the page', () => {
    for (const isLarge of [false, true]) {
      const r = record({ large: isLarge }), slot = (r.staging.before ?? r.staging.restoration)!;
      writeFileSync(path, large); writeFileSync(slot.path, 'foreign');
      undoInterruptedReplacement(r);
      expect(() => cleanupRecoveryStaging(r)).toThrow(/unexpected bytes/);
      expect([read(path), read(slot.path)]).toEqual([large, 'foreign']);
      unlinkSync(slot.path);
    }
  });
});

test('the page keeps its permissions when a save in that instant is put back', () => {
  if (process.platform === 'win32') return;
  writeFileSync(path, 'checked'); writeFileSync(stage, 'ours'); chmodSync(path, 0o640);
  replaceFileSeams.before = () => writeFileSync(path, 'saved');
  expect(() => replace('checked')).toThrow('changed');
  expect(statSync(path).mode & 0o777).toBe(0o640);
});
