/**
 * #12694: `runHarvest` checks the host files in a private temp folder before it
 * writes to gbrain, and never deletes anything there, whichever way it fails.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import { loadSkillSources } from '../src/core/skillpack/bundle.ts';
import { runHarvest } from '../src/core/skillpack/harvest.ts';

const created: string[] = [];
afterEach(() => {
  for (const p of created.splice(0)) rmSync(p, { recursive: true, force: true });
});

const PRIVATE = 'Contact alice@example.com for access.\n';
const skillMd = (slug: string, body: string, sources: string[] = []) =>
  `---\nname: ${slug}\ntriggers:\n  - trigger\n${
    sources.length ? `sources:\n${sources.map(s => `  - ${s}\n`).join('')}` : ''
  }---\n# ${slug}\n\n${body}`;

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'sp-harvest-existing-'));
  created.push(root);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

const listing = (...slugs: string[]) => ({
  'openclaw.plugin.json': JSON.stringify({ name: 'gbrain', version: '0.0.0', shared_deps: [], skills: slugs.map(s => `skills/${s}`) }, null, 2) + '\n',
});
const gbrainTree = (files: Record<string, string> = {}) =>
  tree({ 'src/cli.ts': '// stub\n', ...listing(), ...files });

/** Every file, link and folder under `root`, so an assertion covers what must NOT change too. */
function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of readdirSync(root, { recursive: true }) as string[]) {
    const stat = lstatSync(join(root, rel));
    out[rel] = stat.isDirectory() ? '<dir>' : stat.isSymbolicLink() ? '<link>' : readFileSync(join(root, rel), 'utf-8');
  }
  return out;
}

function harvest(slug: string, host: string, gbrain: string, extra: Partial<Parameters<typeof runHarvest>[0]> = {}) {
  const opts = { slug, hostRepoRoot: host, gbrainRoot: gbrain, privatePatternsPath: join(host, 'no-such-patterns.txt') };
  return runHarvest(Object.defineProperties(opts, Object.getOwnPropertyDescriptors(extra)));
}

describe('runHarvest over files gbrain already has (#12694)', () => {
  it('--overwrite-local from an identical host neither lints nor deletes the existing skill', () => {
    const skill = { 'skills/standup/SKILL.md': skillMd('standup', PRIVATE), 'skills/standup/notes.md': 'notes\n' };
    const gbrain = gbrainTree({ ...skill, ...listing('standup') });
    const before = snapshot(gbrain);

    const result = harvest('standup', tree(skill), gbrain, { overwriteLocal: true });

    expect(snapshot(gbrain)).toEqual(before);
    expect(result.status).toBe('harvested');
    expect(result.lintHits).toEqual([]);
    expect(result.filesCopied).toEqual([]);
  });

  it('--overwrite-local with a private added file is refused and changes nothing', () => {
    const sources = ['src/commands/standup.ts'];
    const existing = {
      'skills/standup/SKILL.md': skillMd('standup', 'Generic.\n', sources),
      'skills/standup/local-only.md': 'uncommitted work\n',
      'src/commands/standup.ts': 'export const v = 1;\n',
    };
    const gbrain = gbrainTree(existing);
    const before = snapshot(gbrain);
    const host = tree({
      'skills/standup/SKILL.md': existing['skills/standup/SKILL.md'],
      'skills/standup/refs/agenda.md': PRIVATE,
      'src/commands/standup.ts': 'export const v = 2;\n',
    });

    const result = harvest('standup', host, gbrain, { overwriteLocal: true });

    expect(snapshot(gbrain)).toEqual(before);
    expect(result.status).toBe('lint_failed');
    expect(result.lintHits).toHaveLength(1);
    expect(result.lintHits[0]).toContain(join(host, 'skills', 'standup', 'refs', 'agenda.md'));
  });

  for (const slug of ['google-loops', 'context-audit', 'resolve-before-asking', 'skillpack-harvest', 'two-tier-extraction']) {
    it(`the bundled skill ${slug} survives a harvest from an identical host`, () => {
      const repo = join(import.meta.dir, '..');
      const paths = [`skills/${slug}`, ...loadSkillSources(repo, `skills/${slug}`).sources];
      const [host, gbrain] = [tree({}), gbrainTree(listing(slug))];
      for (const root of [host, gbrain]) for (const p of paths) cpSync(join(repo, p), join(root, p), { recursive: true });
      const before = snapshot(gbrain);

      const result = harvest(slug, host, gbrain, { overwriteLocal: true });

      expect(snapshot(gbrain)).toEqual(before);
      expect(result.status).toBe('harvested');
    });
  }

  it('a new skill with a private SKILL.md keeps the paired source gbrain already had', () => {
    const gbrain = gbrainTree({ 'src/commands/meeting-prep.ts': 'export const existing = true;\n' });
    const before = snapshot(gbrain);
    const host = tree({
      'skills/standup/SKILL.md': skillMd('standup', PRIVATE, ['src/commands/meeting-prep.ts', 'src/extra/new.ts']),
      'src/commands/meeting-prep.ts': 'export const host = true;\n',
      'src/extra/new.ts': 'export const added = true;\n',
    });

    const result = harvest('standup', host, gbrain);

    expect(snapshot(gbrain)).toEqual(before);
    expect(result.status).toBe('lint_failed');
  });

  // Listing a skill, or giving a listed folder its first SKILL.md, makes scaffold
  // hand out files gbrain already had, so the lint covers those as well.
  for (const [name, existing, hostSources] of [
    ['its SKILL.md', { 'skills/standup/SKILL.md': skillMd('standup', PRIVATE) }, []],
    ['a note only gbrain has', { 'skills/standup/SKILL.md': skillMd('standup', 'Generic.\n'), 'skills/standup/local.md': PRIVATE }, []],
    [
      'a source only its own SKILL.md declares',
      { 'skills/standup/SKILL.md': skillMd('standup', 'Generic.\n', ['src/own.ts']), 'src/own.ts': `// ${PRIVATE}` },
      [],
    ],
    [
      'a source of a listed folder without SKILL.md',
      { ...listing('standup'), 'skills/standup/notes.md': 'notes\n', 'src/own.ts': `// ${PRIVATE}` },
      ['src/own.ts'],
    ],
  ] as Array<[string, Record<string, string>, string[]]>) {
    it(`a skill gbrain does not ship yet is refused, and kept, when ${name} is private`, () => {
      const gbrain = gbrainTree(existing);
      const before = snapshot(gbrain);
      const host = tree({
        'skills/standup/SKILL.md': skillMd('standup', 'Generic.\n', hostSources),
        'skills/standup/agenda.md': 'Generic agenda.\n',
        ...Object.fromEntries(hostSources.map(s => [s, 'export const host = 1;\n'])),
      });

      const result = harvest('standup', host, gbrain, { overwriteLocal: true });

      expect(snapshot(gbrain)).toEqual(before);
      expect(result.status).toBe('lint_failed');
      expect(result.manifestUpdated).toBe(false);
    });
  }

  it('is refused when a sibling skill it completes would start handing out a private source', () => {
    const gbrain = gbrainTree({
      ...listing('standup', 'retro'),
      'skills/standup/SKILL.md': skillMd('standup', 'Generic.\n'),
      'skills/retro/notes.md': 'notes\n',
      'src/own.ts': `// ${PRIVATE}`,
    });
    const before = snapshot(gbrain);
    const host = tree({
      'skills/standup/SKILL.md': skillMd('standup', 'Generic.\n', ['skills/retro/SKILL.md', 'src/own.ts']),
      'skills/retro/SKILL.md': skillMd('retro', 'Generic.\n', ['src/own.ts']),
      'src/own.ts': 'export const host = 1;\n',
    });

    const result = harvest('standup', host, gbrain, { overwriteLocal: true });

    expect(snapshot(gbrain)).toEqual(before);
    expect(result.status).toBe('lint_failed');
    expect(result.lintHits[0]).toContain(join(gbrain, 'src', 'own.ts'));
  });

  it('is refused when the private SKILL.md sits in a folder that cannot be listed', () => {
    const gbrain = gbrainTree({ 'skills/standup/SKILL.md': skillMd('standup', PRIVATE) });
    const before = snapshot(gbrain);
    const skillDir = join(gbrain, 'skills', 'standup');
    chmodSync(skillDir, 0o311);
    try {
      const result = harvest('standup', tree({ 'skills/standup/SKILL.md': skillMd('standup', 'Generic.\n') }), gbrain, {
        overwriteLocal: true,
      });
      expect(result.status).toBe('lint_failed');
      expect(result.manifestUpdated).toBe(false);
    } finally {
      chmodSync(skillDir, 0o755);
    }
    expect(snapshot(gbrain)).toEqual(before);
  });

  it('supplies a source gbrain\'s own SKILL.md declares but lacks, and refuses when one is still missing', () => {
    const existing = { 'skills/standup/SKILL.md': skillMd('standup', 'Generic.\n', ['src/own.ts']) };
    const gbrain = gbrainTree(existing);
    const before = snapshot(gbrain);
    const without = tree({ 'skills/standup/SKILL.md': skillMd('standup', 'Generic.\n'), 'skills/standup/new.md': 'new\n' });
    const supplying = tree({ ...existing, 'src/own.ts': 'export const own = 1;\n' });

    expect(() => harvest('standup', without, gbrain, { overwriteLocal: true })).toThrow(/declares "src\/own.ts" but the file is missing/);
    expect(snapshot(gbrain)).toEqual(before);
    expect(harvest('standup', supplying, gbrain, { overwriteLocal: true }).filesCopied).toEqual([join(gbrain, 'src', 'own.ts')]);
  });

  it('filesCopied lists only written files, and the dry run previews the same list', () => {
    const existing = { 'skills/standup/SKILL.md': skillMd('standup', 'Generic.\n') };
    const gbrain = gbrainTree(existing);
    const host = tree({ ...existing, 'skills/standup/agenda.md': 'Generic agenda.\n' });
    const added = [join(gbrain, 'skills', 'standup', 'agenda.md')];

    expect(harvest('standup', host, gbrain, { overwriteLocal: true, dryRun: true }).filesCopied).toEqual(added);
    expect(existsSync(added[0])).toBe(false);
    expect(harvest('standup', host, gbrain, { overwriteLocal: true }).filesCopied).toEqual(added);
    expect(readFileSync(added[0], 'utf-8')).toBe('Generic agenda.\n');
  });
});

describe('gbrain skillpack harvest over an identical skill (#12694)', () => {
  it('says nothing was copied and exits 0 with the skill intact', () => {
    const skill = { 'skills/standup/SKILL.md': skillMd('standup', PRIVATE) };
    const gbrain = gbrainTree({ ...skill, ...listing('standup') });
    const home = tree({ 'tmp/.keep': '' });
    const run = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, '..', 'src', 'cli.ts'),
        'skillpack', 'harvest', 'standup', '--from', tree(skill), '--overwrite-local',
      ],
      { cwd: gbrain, env: { ...process.env, HOME: home, GBRAIN_HOME: home, TMPDIR: join(home, 'tmp') } },
    );

    expect(run.stdout.toString()).toContain('files: 0 copied');
    expect(run.exitCode).toBe(0);
    expect(readFileSync(join(gbrain, 'skills', 'standup', 'SKILL.md'), 'utf-8')).toContain('alice@example.com');
    expect(readdirSync(join(home, 'tmp')).filter(name => name.startsWith('gbrain-harvest-'))).toEqual([]);
  }, 30_000);
});

describe('runHarvest that cannot finish (#12694)', () => {
  const hostWithSource = (body = 'Generic.\n') =>
    tree({
      'skills/standup/SKILL.md': skillMd('standup', body, ['src/blocked/standup.ts']),
      'src/blocked/standup.ts': 'export const v = 1;\n',
    });

  for (const [name, link] of [
    ['target', ['src', 'blocked', 'standup.ts']],
    ['target folder', ['src', 'blocked']],
  ] as const) {
    it(`a paired ${name} that is a dangling link is refused before anything is written`, () => {
      const gbrain = gbrainTree(name === 'target' ? { 'src/blocked/.keep': '' } : {});
      symlinkSync(join(gbrain, 'no-such-target'), join(gbrain, ...link));
      const before = snapshot(gbrain);

      expect(() => harvest('standup', hostWithSource(), gbrain)).toThrow(/is a dangling link/);
      expect(snapshot(gbrain)).toEqual(before);
    });
  }

  it('an existing hard-linked paired target is skipped like any other existing file', () => {
    const gbrain = gbrainTree({ 'src/blocked/standup.ts': 'existing\n' });
    linkSync(join(gbrain, 'src', 'blocked', 'standup.ts'), join(gbrain, 'src', 'other-name.ts'));
    const { 'openclaw.plugin.json': _manifest, ...before } = snapshot(gbrain);

    const result = harvest('standup', hostWithSource(), gbrain);

    expect(result.filesCopied).toEqual([join(gbrain, 'skills', 'standup', 'SKILL.md')]);
    expect(snapshot(gbrain)).toMatchObject(before);
  });

  it('a malformed private-patterns file leaves no unscanned files behind', () => {
    const gbrain = gbrainTree();
    const before = snapshot(gbrain);
    const host = tree({ 'skills/standup/SKILL.md': skillMd('standup', PRIVATE), 'patterns.txt': '([unclosed\n' });

    expect(() => harvest('standup', host, gbrain, { privatePatternsPath: join(host, 'patterns.txt') })).toThrow(
      /Malformed regex/,
    );
    expect(snapshot(gbrain)).toEqual(before);
  });

  it('the scan runs before any write, so a file saved meanwhile is kept', () => {
    const gbrain = gbrainTree();
    const saved = join(gbrain, 'skills', 'standup', 'SKILL.md');
    const host = tree({ 'skills/standup/SKILL.md': skillMd('standup', PRIVATE) });
    let atScan: Record<string, string> | undefined;
    const before = snapshot(gbrain);

    const result = harvest('standup', host, gbrain, {
      // Read when the scan starts, which is when the other writer saves.
      get privatePatternsPath() {
        atScan = snapshot(gbrain);
        mkdirSync(dirname(saved), { recursive: true });
        writeFileSync(saved, 'saved by another writer\n');
        return join(host, 'no-such-patterns.txt');
      },
    });

    expect(atScan).toEqual(before);
    expect(result.status).toBe('lint_failed');
    expect(readFileSync(saved, 'utf-8')).toBe('saved by another writer\n');
  });

  const standupMd = (...sources: string[]) => ({ 'skills/standup/SKILL.md': skillMd('standup', 'Generic.\n', sources) });
  for (const [name, saved, existing, hostSources] of [
    ['a new skill\'s SKILL.md', 'skills/standup/SKILL.md', {}, []],
    ['a new skill\'s source', 'src/first.ts', {}, ['src/first.ts']],
    [
      'a source of a listed folder without SKILL.md',
      'src/first.ts',
      { ...listing('standup'), 'skills/standup/notes.md': 'notes\n' },
      ['src/first.ts'],
    ],
    [
      'a sibling SKILL.md that a listed folder starts declaring',
      'skills/retro/SKILL.md',
      { ...listing('standup'), 'skills/standup/notes.md': 'notes\n' },
      ['skills/retro/SKILL.md'],
    ],
    [
      'one of two sources a listed skill lacks',
      'src/first.ts',
      { ...listing('standup'), ...standupMd('src/first.ts', 'src/second.ts') },
      ['src/first.ts', 'src/second.ts'],
    ],
  ] as Array<[string, string, Record<string, string>, string[]]>) {
    it(`${name} saved during the scan is kept, and harvest adds nothing`, () => {
      const gbrain = gbrainTree(existing);
      const host = tree({ ...standupMd(...hostSources), ...Object.fromEntries(hostSources.map(s => [s, 'generic\n'])) });
      const files = () => Object.fromEntries(Object.entries(snapshot(gbrain)).filter(([, content]) => content !== '<dir>'));
      const before = files();

      expect(() =>
        harvest('standup', host, gbrain, {
          overwriteLocal: true,
          get privatePatternsPath() {
            mkdirSync(dirname(join(gbrain, saved)), { recursive: true });
            writeFileSync(join(gbrain, saved), PRIVATE);
            return join(host, 'no-such-patterns.txt');
          },
        }),
      ).toThrow(/saved while harvest ran/);
      expect(files()).toEqual({ ...before, [saved]: PRIVATE });
    });
  }

  // Root writes through a read-only folder, so the failure cannot be staged there.
  it.skipIf(process.getuid?.() === 0)('a write that fails part-way leaves only checked files, and a retry completes it', () => {
    const gbrain = gbrainTree({ 'src/blocked/.keep': '' });
    const before = snapshot(gbrain);
    const host = hostWithSource();
    const copied = { 'skills': '<dir>', 'skills/standup': '<dir>', 'skills/standup/SKILL.md': readFileSync(join(host, 'skills/standup/SKILL.md'), 'utf-8') };
    chmodSync(join(gbrain, 'src', 'blocked'), 0o555);
    try {
      expect(() => harvest('standup', host, gbrain)).toThrow(/write failed/);
    } finally {
      chmodSync(join(gbrain, 'src', 'blocked'), 0o755);
    }
    expect(snapshot(gbrain)).toEqual({ ...before, ...copied });

    const retry = harvest('standup', host, gbrain, { overwriteLocal: true });
    expect(retry.filesCopied).toEqual([join(gbrain, 'src', 'blocked', 'standup.ts')]);
    expect(retry.manifestUpdated).toBe(true);
  });

  it('a manifest that cannot be written leaves the checked skill unlisted, and a retry lists it', () => {
    const gbrain = gbrainTree();
    const otherName = join(gbrain, 'manifest-other-name.json');
    linkSync(join(gbrain, 'openclaw.plugin.json'), otherName);
    const before = snapshot(gbrain);
    const host = tree({ 'skills/standup/SKILL.md': skillMd('standup', 'Generic.\n') });

    expect(() => harvest('standup', host, gbrain)).toThrow(/multiply linked/);
    expect(snapshot(gbrain)).toMatchObject(before);

    rmSync(otherName);
    const retry = harvest('standup', host, gbrain, { overwriteLocal: true });
    expect(retry.filesCopied).toEqual([]);
    expect(retry.manifestUpdated).toBe(true);
  });
});
