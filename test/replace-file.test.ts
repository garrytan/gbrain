/**
 * #13494: replacing or removing a canonical file never loses a save made in that instant (replace-file.ts), and a crash
 * right behind the swap is settled by recovery's staging cleanup (staging.ts).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from '../src/core/persistence/digest.ts';
import { removeCheckedFile, replaceCheckedFile, replaceFileSeams, swapFiles } from '../src/core/persistence/replace-file.ts';
import { cleanupRecoveryStaging, recoveryStagingFile, restoreBeforeStage } from '../src/core/persistence/staging.ts';
import { beforeStagePath, startsWithFile } from '../src/core/persistence/large-file.ts';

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
  delete replaceFileSeams.before; delete replaceFileSeams.swapped; delete replaceFileSeams.unsupported;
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
    expect([read(path), read(stage)]).toEqual(['second', 'first']);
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
    expect([read(path), read(stage)]).toEqual(['second', 'first']);
  });
});

describe('a crash right behind the swap', () => {
  const record = (over: { before?: string | null; after?: string | null } = {}) => {
    const before = over.before === undefined ? 'before' : over.before, after = over.after === undefined ? 'after, longer' : over.after;
    return { path, root, mode: null, beforeHash: before === null ? null : sha256(before), afterHash: after === null ? null : sha256(after),
      staging: { ...(after === null ? {} : { publication: recoveryStagingFile(path, after) }), ...(before === null ? {} : { restoration: recoveryStagingFile(path, before) }) } };
  };

  test('the replaced version under the staging name is removed, on the way forward and back', () => {
    const r = record();
    writeFileSync(path, 'after, longer'); writeFileSync(r.staging.publication!.path, 'before');
    cleanupRecoveryStaging(r);
    expect([read(path), readdirSync(root)]).toEqual(['after, longer', ['page.md']]);
    writeFileSync(path, 'before'); writeFileSync(r.staging.restoration!.path, 'after, longer');
    cleanupRecoveryStaging(r);
    expect([read(path), readdirSync(root)]).toEqual(['before', ['page.md']]);
  });

  test('a save under the staging name goes back to its path', () => {
    const r = record();
    writeFileSync(path, 'after, longer'); writeFileSync(r.staging.publication!.path, 'saved');
    // Not once the write is decided: then nothing at the path is touched.
    expect(() => cleanupRecoveryStaging(r)).toThrow(/unexpected bytes/);
    expect([read(path), read(r.staging.publication!.path)]).toEqual(['after, longer', 'saved']);
    cleanupRecoveryStaging(r, { live: true });
    expect([read(path), readdirSync(root)]).toEqual(['saved', ['page.md']]);
  });

  test('a stage cut short while it was written is refused and never becomes the page', () => {
    const r = record();
    writeFileSync(path, 'before'); writeFileSync(r.staging.restoration!.path, 'bef');
    expect(() => cleanupRecoveryStaging(r, { live: true })).toThrow(/unexpected bytes/);
    expect([read(path), read(r.staging.restoration!.path)]).toEqual(['before', 'bef']);
  });

  test('unknown bytes beside a file that is not ours stay where they are', () => {
    const r = record();
    writeFileSync(path, 'edited later'); writeFileSync(r.staging.publication!.path, 'saved');
    expect(() => cleanupRecoveryStaging(r, { live: true })).toThrow(/unexpected bytes/);
    expect([read(path), read(r.staging.publication!.path)]).toEqual(['edited later', 'saved']);
  });

  test('a large prior file is put back only over the version it replaces, and a save a crash left there is kept', () => {
    const before = { path: beforeStagePath(path), hash: sha256('before'), bytes: 6 };
    const r = { ...record(), staging: { before } };
    writeFileSync(path, 'after, longer'); writeFileSync(before.path, 'before');
    replaceFileSeams.before = () => writeFileSync(path, 'saved');
    expect(() => restoreBeforeStage(r, checked('after, longer'))).toThrow('changed');
    expect([read(path), read(before.path)]).toEqual(['saved', 'before']);
    delete replaceFileSeams.before;
    // The crash: the prior file is back at the path and the save under its staging name.
    swapFiles(before.path, path);
    cleanupRecoveryStaging(r, { priorIntact: true, live: true });
    expect([read(path), readdirSync(root)]).toEqual(['saved', ['page.md']]);
  });

  test('startsWithFile', () => {
    const at = (content: string) => { const file = join(root, `f${readdirSync(root).length}`); writeFileSync(file, content); return file; };
    expect(startsWithFile(at('abc'), at('ab'))).toBe(true);
    expect(startsWithFile(at('abc'), at('abc'))).toBe(true);
    expect(startsWithFile(at('abc'), at('abcd'))).toBe(false);
    expect(startsWithFile(at('abc'), at('b'))).toBe(false);
  });
});

test('the page keeps its permissions when a save in that instant is put back', () => {
  if (process.platform === 'win32') return;
  writeFileSync(path, 'checked'); writeFileSync(stage, 'ours'); chmodSync(path, 0o640);
  replaceFileSeams.before = () => writeFileSync(path, 'saved');
  expect(() => replace('checked')).toThrow('changed');
  expect(statSync(path).mode & 0o777).toBe(0o640);
});
