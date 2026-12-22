/**
 * #12694: `runHarvest` reports and rolls back only what the run wrote.
 * `copyArtifacts` skips every existing target, so a file gbrain already had is
 * never the harvest's to delete, whichever way the run fails.
 */

import { afterEach, describe, expect, it } from 'bun:test';
import {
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

  it('--overwrite-local with a private added file removes only that file', () => {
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
    expect(result.lintHits[0]).toContain(join('refs', 'agenda.md'));
  });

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
    const home = tree({});
    const run = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, '..', 'src', 'cli.ts'),
        'skillpack', 'harvest', 'standup', '--from', tree(skill), '--overwrite-local',
      ],
      { cwd: gbrain, env: { ...process.env, HOME: home, GBRAIN_HOME: home } },
    );

    expect(run.stdout.toString()).toContain('files: 0 copied');
    expect(run.exitCode).toBe(0);
    expect(readFileSync(join(gbrain, 'skills', 'standup', 'SKILL.md'), 'utf-8')).toContain('alice@example.com');
  }, 30_000);
});

describe('runHarvest that throws after writing (#12694)', () => {
  const hostWithSource = (body = 'Generic.\n') =>
    tree({
      'skills/standup/SKILL.md': skillMd('standup', body, ['src/blocked/standup.ts']),
      'src/blocked/standup.ts': 'export const v = 1;\n',
    });

  it('a write that fails part-way through the paired sources rolls back every file written before it', () => {
    const gbrain = gbrainTree();
    symlinkSync(join(gbrain, 'no-such-dir'), join(gbrain, 'src', 'blocked'));
    const before = snapshot(gbrain);
    const host = tree({
      'skills/standup/SKILL.md': skillMd('standup', 'Generic.\n', ['src/first/ok.ts', 'src/blocked/standup.ts']),
      'src/first/ok.ts': 'export const ok = 1;\n',
      'src/blocked/standup.ts': 'export const v = 1;\n',
    });

    expect(() => harvest('standup', host, gbrain)).toThrow(/write failed/);
    expect(snapshot(gbrain)).toEqual(before);
  });

  it('a refused paired target rolls the new skill folder back', () => {
    const gbrain = gbrainTree({ 'src/blocked/standup.ts': 'existing\n' });
    linkSync(join(gbrain, 'src', 'blocked', 'standup.ts'), join(gbrain, 'src', 'other-name.ts'));
    const before = snapshot(gbrain);

    expect(() => harvest('standup', hostWithSource(), gbrain)).toThrow(/multiply linked/);
    expect(snapshot(gbrain)).toEqual(before);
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

  it('a paired target that is a dangling link is refused: the link stays and nothing is written through it', () => {
    const gbrain = gbrainTree({ 'src/blocked/.keep': '' });
    symlinkSync(join(gbrain, 'src', 'link-target.ts'), join(gbrain, 'src', 'blocked', 'standup.ts'));
    const before = snapshot(gbrain);

    expect(() => harvest('standup', hostWithSource(), gbrain)).toThrow(/write failed/);
    expect(snapshot(gbrain)).toEqual(before);
  });

  it('a manifest that cannot be written rolls the copied skill back', () => {
    const gbrain = gbrainTree();
    linkSync(join(gbrain, 'openclaw.plugin.json'), join(gbrain, 'manifest-other-name.json'));
    const before = snapshot(gbrain);

    expect(() => harvest('standup', tree({ 'skills/standup/SKILL.md': skillMd('standup', 'Generic.\n') }), gbrain)).toThrow(
      /multiply linked/,
    );
    expect(snapshot(gbrain)).toEqual(before);
  });

  it('rollback keeps a file another writer changed, and still removes a copy whose host file changed', () => {
    const gbrain = gbrainTree();
    const skillDir = join(gbrain, 'skills', 'standup');
    const host = tree({
      'skills/standup/SKILL.md': skillMd('standup', 'First paragraph.\n\nSecond paragraph.\n'),
      'skills/standup/agenda.md': 'Generic agenda.\n',
      'patterns.txt': '([unclosed\n',
    });
    const shortened = skillMd('standup', 'First paragraph.\n');

    expect(() =>
      harvest('standup', host, gbrain, {
        // Read between the copy and the lint, which is when the other writers save.
        get privatePatternsPath() {
          if (existsSync(skillDir)) {
            writeFileSync(join(skillDir, 'SKILL.md'), shortened);
            writeFileSync(join(host, 'skills', 'standup', 'agenda.md'), 'Edited on the host.\n');
          }
          return join(host, 'patterns.txt');
        },
      }),
    ).toThrow(/Malformed regex/);
    expect(readFileSync(join(skillDir, 'SKILL.md'), 'utf-8')).toBe(shortened);
    expect(existsSync(join(skillDir, 'agenda.md'))).toBe(false);
  });
});
