/**
 * #13431: a flag that limits a run (leave files out, only check) was accepted and ignored, so the command did more than was asked.
 * Protects: a command that never reads such a flag refuses it before it runs,
 * the commands that do read it keep it, and `import --exclude` leaves the files
 * out. Serial: replaces the console for the whole file.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateCommandFlags } from '../src/cli/flag-validation.ts';
import { splitFlagEquals } from '../src/cli/flag-equals.ts';
import { ImportAbortError, runImport } from '../src/commands/import.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

describe('limit flags a command never reads are refused', () => {
  const refused = [
    'sync --check-only',
    'maintain --check-only',
    'upgrade --check-only',
    'upgrade --cost-estimate',
    'post-upgrade --check-only',
    'post-upgrade --cost-estimate',
    'reinit-pglite --exclude notes/**',
  ];
  for (const line of refused) {
    test(line, () => {
      const [command, ...args] = line.split(' ');
      expect(validateCommandFlags(command!, args)).toBe(args.find(a => /^--(check-only|cost-estimate|exclude)/.test(a))!.split('=')[0]!);
    });
  }

  const accepted = [
    'sync --exclude drafts/**',
    'import notes --exclude drafts/**',
    'lint notes --exclude drafts',
    'sources inspect repo --exclude drafts/**',
    'repos connect repo --exclude drafts/**',
    'reindex --markdown --cost-estimate',
    'self-upgrade --check-only',
    'check-update --check-only',
    'eval prune --older-than 30d --dry-run',
  ];
  for (const line of accepted) {
    test(`still accepted: ${line}`, () => {
      const [command, ...args] = line.split(' ');
      expect(validateCommandFlags(command!, args)).toBeNull();
    });
  }

  test('the other eval commands still refuse --dry-run', () => {
    expect(validateCommandFlags('eval', ['export', '--dry-run'])).toBe('--dry-run');
  });
});

describe('on a brain', () => {
  let engine: PGLiteEngine;
  let root: string;
  let notes: string;
  const err: string[] = [];
  const saved = { error: console.error, log: console.log, warn: console.warn };

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);
  afterAll(async () => { await engine.disconnect(); });
  beforeEach(async () => {
    await resetPgliteState(engine);
    root = mkdtempSync(join(tmpdir(), 'gbrain-limit-flags-'));
    notes = join(root, 'notes');
    for (const path of ['keep.md', 'drafts/one.md', 'drafts/deep/two.md', 'private/three.md']) {
      mkdirSync(join(notes, path, '..'), { recursive: true });
      writeFileSync(join(notes, path), `---\ntype: note\ntitle: ${path}\n---\n\nSynthetic body of ${path}.\n`);
    }
    err.length = 0;
    console.error = console.warn = (...a: unknown[]) => { err.push(a.map(String).join(' ')); };
    console.log = () => {};
  });
  afterEach(() => { Object.assign(console, saved); rmSync(root, { recursive: true, force: true }); });

  const importNotes = (...args: string[]) => withEnv({ GBRAIN_HOME: root }, () => runImport(engine, [...args, '--no-embed']));
  const slugs = async () => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages ORDER BY slug')).map(r => r.slug);

  test('import --exclude leaves the files out, repeated and in either position', async () => {
    await importNotes('--exclude', 'drafts/**', notes, '--exclude', 'private/**');
    expect(await slugs()).toEqual(['keep']);
  });

  test('import --exclude=<glob> works the same', async () => {
    const args = [notes, '--exclude=drafts/**'];
    const split = await splitFlagEquals('import', args);
    if ('refusal' in split) throw split.refusal;
    await importNotes(...split.args);
    expect(await slugs()).toEqual(['keep', 'private/three']);
    await resetPgliteState(engine);
    await importNotes(...args);
    expect(await slugs()).toEqual(['keep', 'private/three']);
  });

  test('a pattern that matches no file is named', async () => {
    await importNotes(notes, '--exclude', 'draft');
    expect(err.join('\n')).toContain('--exclude "draft" matched no file, so it left nothing out');
  });

  test('a single file can be left out by its name', async () => {
    await importNotes(join(notes, 'keep.md'), '--exclude', 'keep.md');
    expect(await slugs()).toEqual([]);
  });

  test('a missing value and --calls refuse with exit 2 and import nothing', async () => {
    for (const args of [[notes, '--exclude'], [notes, '--exclude', '--fresh'], [notes, '--exclude='], [notes, '--calls', '--exclude', 'drafts/**']]) {
      const e = await importNotes(...args).then(() => null, (x: unknown) => x);
      expect(e).toBeInstanceOf(ImportAbortError);
      expect((e as ImportAbortError).exitCode).toBe(2);
      expect(await slugs()).toEqual([]);
    }
  });

  test('an import with --exclude leaves the sync position alone, a full one moves it', async () => {
    const git = (...a: string[]) => execFileSync('git', ['-C', notes, '-c', 'user.name=T', '-c', 'user.email=t@example.com', ...a], { stdio: 'pipe' });
    git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'seed');
    await importNotes(notes, '--exclude', 'drafts/**');
    expect(await engine.getConfig('sync.last_commit')).toBeNull();
    expect(err.join('\n')).toContain('sync.last_commit NOT advanced: --exclude left files out');
    await importNotes(notes);
    expect(await engine.getConfig('sync.last_commit')).toBe(String(execFileSync('git', ['-C', notes, 'rev-parse', 'HEAD'])).trim());
    expect(await slugs()).toEqual(['drafts/deep/two', 'drafts/one', 'keep', 'private/three']);
  });
});
