/**
 * #12344: `skillpack reference --apply-clean-hunks` ended a hunk at a removed
 * `---` line, wrote the file half old and half new, and reported it applied.
 *
 * Pins, on the parser and on both lanes that write files: an update lands
 * whole or leaves the file alone, and the report says which one happened.
 */

import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import {
  chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, writeSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { applyHunks, parseUnifiedDiff } from '../src/core/skillpack/apply-hunks.ts';
import { unifiedDiff } from '../src/core/skillpack/diff-text.ts';
import {
  applyHarnessBridge,
  planHarnessBridge,
  runHarnessReference,
  runHarnessReferenceApply,
} from '../src/core/skillpack/harness-bridge.ts';
import { runReferenceApply } from '../src/core/skillpack/reference.ts';
import { replaceUnchangedFile } from '../src/core/skillpack/replace-unchanged.ts';
import { runScaffold } from '../src/core/skillpack/scaffold.ts';
import * as writerGuard from '../src/core/skillpack/writer-guard.ts';

const HEAD = '---\nname: alpha\ndescription: fixture skill\n---\n# alpha\n\n';
const CASES: Array<[name: string, installed: string, bundled: string]> = [
  ['removed --- rule', `${HEAD}Step one.\n\n---\n\nStep two.\n`, `${HEAD}Step one.\n\nStep two, checked.\n`],
  ['removed line that starts with a flag', `${HEAD}Run it with\n--json so the output parses.\nDone.\n`, `${HEAD}Run it.\nDone, checked.\n`],
  ['added line that starts with ++', `${HEAD}Count.\nEnd.\n`, `${HEAD}Count.\n++i\nEnd, checked.\n`],
  ['final newline added', `${HEAD}Step one.`, `${HEAD}Step one.\n`],
  ['final newline removed', `${HEAD}Step one.\n`, `${HEAD}Step one.`],
  [
    'final newline added, with a change further up',
    `${HEAD}Step one.\na\nb\nc\nd\ne\nf\ng\nh`,
    `${HEAD}Step one, checked.\na\nb\nc\nd\ne\nf\ng\nh\n`,
  ],
];

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}

function fixtureRoot(skill: string): string {
  const root = tmp('gb-whole-root-');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'cli.ts'), '// stub');
  writeFileSync(
    join(root, 'openclaw.plugin.json'),
    JSON.stringify({ name: 'fixture', version: '0.0.0', skills: ['skills/alpha'], shared_deps: [] }),
  );
  mkdirSync(join(root, 'skills', 'alpha'), { recursive: true });
  writeFileSync(join(root, 'skills', 'alpha', 'SKILL.md'), skill);
  writeFileSync(
    join(root, 'skills', 'manifest.json'),
    JSON.stringify({ skills: [{ name: 'alpha', path: 'alpha/SKILL.md', description: 'fixture' }] }),
  );
  writeFileSync(
    join(root, 'skills', 'plugin-lanes.json'),
    JSON.stringify({ starter_policy: 'fixture', additions: {}, base_exclusions: {}, not_added: {}, starter_gaps: {} }),
  );
  return root;
}
const ship = (root: string, skill: string) => writeFileSync(join(root, 'skills', 'alpha', 'SKILL.md'), skill);

function harnessInstall(installed: string, bundled: string) {
  const root = fixtureRoot(installed);
  const dest = tmp('gb-whole-dest-');
  const statePath = join(tmp('gb-whole-state-'), 's.json');
  applyHarnessBridge(planHarnessBridge({ gbrainRoot: root, destDir: dest, slugs: ['alpha'], mode: 'full' }), {
    harness: 'claude-code',
    persona: null,
    gbrainVersion: '0.0.0-test',
    statePath,
    nowIso: '2026-12-22T00:00:00Z',
  });
  ship(root, bundled);
  const opts = { gbrainRoot: root, destDir: dest, slugs: ['alpha'], harness: 'claude-code' as const, statePath };
  return { opts, target: join(dest, 'alpha', 'SKILL.md') };
}

describe('parseUnifiedDiff — body lines that look like file headers', () => {
  for (const [name, installed, bundled] of CASES.slice(0, 3)) {
    test(`${name}: the hunk keeps every line its header counts`, () => {
      const parsed = parseUnifiedDiff(unifiedDiff(installed, bundled));
      expect(parsed.hunks).toHaveLength(1);
      const [hunk] = parsed.hunks;
      expect(hunk.lines.filter(l => l[0] !== '+')).toHaveLength(hunk.oldCount);
      expect(hunk.lines.filter(l => l[0] !== '-')).toHaveLength(hunk.newCount);
      expect(applyHunks(installed, parsed)).toMatchObject({ text: bundled, applied: 1, conflicted: 0 });
    });
  }

  test('the header of the next file still ends a complete hunk', () => {
    const parsed = parseUnifiedDiff('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-x\n+X\n--- a/y\n+++ b/y\n@@ -1 +1 @@\n-y\n+Y\n');
    expect(parsed.hunks.map(h => h.lines)).toEqual([['-x', '+X'], ['-y', '+Y']]);
  });
});

describe('workspace lane', () => {
  for (const [name, installed, bundled] of CASES) {
    test(`${name}: lands whole and is reported applied`, () => {
      const root = fixtureRoot(installed);
      const ws = tmp('gb-whole-ws-');
      runScaffold({ gbrainRoot: root, targetWorkspace: ws, skillSlug: 'alpha' });
      ship(root, bundled);
      const run = () => runReferenceApply({ gbrainRoot: root, targetWorkspace: ws, skillSlug: 'alpha' });
      expect(run().files.map(f => f.status)).toEqual(['applied_clean']);
      expect(readFileSync(join(ws, 'skills', 'alpha', 'SKILL.md'), 'utf-8')).toBe(bundled);
      expect(run().files.map(f => f.status)).toEqual(['identical']);
    });
  }
});

describe('harness lane', () => {
  for (const [name, installed, bundled] of CASES) {
    test(`${name}: lands whole, and the next check finds nothing to update`, () => {
      const { opts, target } = harnessInstall(installed, bundled);
      const [file] = runHarnessReferenceApply(opts).files;
      expect(file.status).toBe('applied');
      expect(readFileSync(file.previousVersion!, 'utf-8')).toBe(installed);
      expect(readFileSync(target, 'utf-8')).toBe(bundled);
      expect(runHarnessReference(opts).summary).toEqual({ identical: 1, differs: 0, missing: 0 });
    });
  }
});

describe('a hunk that matches in more than one place', () => {
  const PAD = Array.from({ length: 12 }, (_, i) => `Line ${i + 1}`).join('\n');
  const SAME = 'same\n'.repeat(12);
  const installed = `${HEAD}Top.\n${PAD}\n${SAME}${PAD}\nEnd.\n`;
  const bundled = `${HEAD}Top, checked.\n${PAD}\n${SAME.slice(0, 30)}new\n${SAME.slice(30)}${PAD}\nEnd.\n`;

  for (const dryRun of [false, true]) {
    test(`workspace lane${dryRun ? ' (dry run)' : ''}: the file stays as it was and is reported as a conflict`, () => {
      const root = fixtureRoot(installed);
      const ws = tmp('gb-whole-ws-');
      runScaffold({ gbrainRoot: root, targetWorkspace: ws, skillSlug: 'alpha' });
      ship(root, bundled);
      const result = runReferenceApply({ gbrainRoot: root, targetWorkspace: ws, skillSlug: 'alpha', dryRun });
      expect(result.files).toMatchObject([{ status: 'conflict', hunksApplied: 0, hunksConflicted: 1 }]);
      expect(result.summary).toMatchObject({ filesApplied: 0, filesConflicted: 1, totalHunksApplied: 0, totalHunksConflicted: 1 });
      expect(readFileSync(join(ws, 'skills', 'alpha', 'SKILL.md'), 'utf-8')).toBe(installed);
    });
  }

  test('harness lane: the file stays as it was and still reads as upstream drift', () => {
    const { opts, target } = harnessInstall(installed, bundled);
    const result = runHarnessReferenceApply(opts);
    expect(result.files).toMatchObject([{ status: 'conflict', hunksApplied: 0, hunksConflicted: 1 }]);
    expect(result.summary).toMatchObject({ totalHunksApplied: 0, totalHunksConflicted: 1 });
    expect(readFileSync(target, 'utf-8')).toBe(installed);
    expect(runHarnessReference(opts).files.map(f => f.differsKind)).toEqual(['upstream_drift']);
  });
});

test('harness lane: an edit saved between the comparison and the write is kept', () => {
  const { opts, target } = harnessInstall(`${HEAD}Step one.\n\nStep two.\n`, `${HEAD}Step one, checked.\n\nStep two.\n`);
  const edited = `${HEAD}Step one.\n\nStep two.\nMy own note.\n`;
  let reads = 0;
  let editAt = Infinity;
  const watched = {
    ...opts,
    get destDir() {
      reads += 1;
      if (reads === editAt) writeFileSync(target, edited);
      return opts.destDir;
    },
  };
  runHarnessReference(watched);
  editAt = reads + 1;
  reads = 0;
  const result = runHarnessReferenceApply(watched);
  expect(reads).toBeGreaterThanOrEqual(editAt);
  expect(readFileSync(target, 'utf-8')).toBe(edited);
  expect(result.files.map(f => f.status)).toEqual(['refused_local_edit']);
});

test('harness lane: an edit saved right before the write is kept', () => {
  const { opts, target } = harnessInstall(`${HEAD}Step one.\n`, `${HEAD}Step one.`);
  const edited = `${HEAD}Step one.\nMy own note.\n`;
  const check = writerGuard.assertLegacySkillFilesystemWrite;
  let checks = 0;
  const guard = spyOn(writerGuard, 'assertLegacySkillFilesystemWrite').mockImplementation(path => {
    check(path);
    if (path === target) checks += 1;
    if (path === target && checks === 2) writeFileSync(target, edited);
  });
  try {
    const result = runHarnessReferenceApply(opts);
    expect(checks).toBe(2);
    expect(readFileSync(target, 'utf-8')).toBe(edited);
    expect(result.files.map(f => f.status)).toEqual(['refused_local_edit']);
  } finally {
    guard.mockRestore();
  }
});

describe('replaceUnchangedFile', () => {
  const setup = (content: string) => {
    const dir = tmp('gb-whole-replace-');
    const path = join(dir, 'SKILL.md');
    writeFileSync(path, content);
    const keepAs = join(dir, 'kept', 'SKILL.md');
    return { path, keepAs, kept: () => readdirSync(join(dir, 'kept')) };
  };
  const read = (path: string) => readFileSync(path, 'utf-8');

  test('an unchanged file is replaced, keeps its mode, and its old version is kept', () => {
    const { path, keepAs, kept } = setup('old');
    chmodSync(path, 0o600);
    const result = replaceUnchangedFile(path, 'old', 'new', keepAs);
    expect(result.replaced).toBe(true);
    expect(read(path)).toBe('new');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(path).nlink).toBe(1);
    expect(kept()).toHaveLength(1);
    expect(read(result.keptCopy!)).toBe('old');
  });

  test('a file edited since the comparison is put back', () => {
    const { path, keepAs, kept } = setup('my edit');
    const { ino } = statSync(path);
    expect(replaceUnchangedFile(path, 'old', 'new', keepAs)).toEqual({ replaced: false, keptCopy: null });
    expect(read(path)).toBe('my edit');
    expect(statSync(path)).toMatchObject({ ino, nlink: 1 });
    expect(kept()).toEqual([]);
  });

  test('a save that lands during the swap wins', () => {
    const { path, keepAs } = setup('old');
    const result = replaceUnchangedFile(path, 'old', 'new', keepAs, { afterMove: () => writeFileSync(path, 'my edit') });
    expect(result.replaced).toBe(false);
    expect(read(path)).toBe('my edit');
  });

  test('two edits during the update are both kept', () => {
    const { path, keepAs } = setup('first edit');
    const result = replaceUnchangedFile(path, 'old', 'new', keepAs, { afterMove: () => writeFileSync(path, 'second edit') });
    expect(result.replaced).toBe(false);
    expect(read(path)).toBe('second edit');
    expect(read(result.keptCopy!)).toBe('first edit');
  });

  test('a write through a handle opened before the swap survives that update and later ones', () => {
    const { path, keepAs } = setup('old');
    const fd = openSync(path, 'a');
    let first;
    try {
      first = replaceUnchangedFile(path, 'old', 'new', keepAs);
      writeSync(fd, ' plus my edit');
    } finally {
      closeSync(fd);
    }
    replaceUnchangedFile(path, 'new', 'newer', keepAs);
    replaceUnchangedFile(path, 'newer', 'newest', keepAs, { afterMove: () => writeFileSync(path, 'saved meanwhile') });
    expect(first.replaced).toBe(true);
    expect(read(first.keptCopy!)).toBe('old plus my edit');
  });

  test('an error puts the file back', () => {
    const { path, keepAs, kept } = setup('old');
    expect(() => replaceUnchangedFile(path, 'old', 'new', keepAs, { afterMove: () => { throw new Error('disk full'); } })).toThrow('disk full');
    expect(read(path)).toBe('old');
    expect(kept()).toEqual([]);
  });

  test('an error never puts the old file over a newer save', () => {
    const { path, keepAs, kept } = setup('old');
    expect(() => replaceUnchangedFile(path, 'old', 'new', keepAs, {
      afterMove: () => { writeFileSync(path, 'my edit'); throw new Error('disk full'); },
    })).toThrow('the version before that is in');
    expect(read(path)).toBe('my edit');
    expect(kept()).toHaveLength(1);
  });
});

for (const dryRun of [false, true]) {
  test(`workspace lane${dryRun ? ' (dry run)' : ''}: two paths that lead to one file are refused before anything is written`, () => {
    const root = fixtureRoot(`${HEAD}Step one.\n`);
    writeFileSync(join(root, 'skills', 'alpha', 'notes.md'), 'Notes.\n');
    const ws = tmp('gb-whole-ws-');
    runScaffold({ gbrainRoot: root, targetWorkspace: ws, skillSlug: 'alpha' });
    const skill = join(ws, 'skills', 'alpha', 'SKILL.md');
    const before = readFileSync(skill, 'utf-8');
    rmSync(join(ws, 'skills', 'alpha', 'notes.md'));
    symlinkSync('SKILL.md', join(ws, 'skills', 'alpha', 'notes.md'));
    ship(root, `${HEAD}Step one, checked.\n`);
    expect(() => runReferenceApply({ gbrainRoot: root, targetWorkspace: ws, skillSlug: 'alpha', dryRun })).toThrow('are the same file');
    expect(readFileSync(skill, 'utf-8')).toBe(before);
  });
}
