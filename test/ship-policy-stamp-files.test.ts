import { afterAll, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { unitScope, type Policy, type PrFile } from '../scripts/ci-unit-suite-gate.ts';
import { STAMPS, nextPatchVersion } from '../scripts/lib/restamp.ts';
import { GENERATED_STAMP_ROOTS, stampOnly } from '../scripts/release-restamp.ts';

const REPO = join(import.meta.dir, '..');
const roots: string[] = [];

afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/\\/g, '/')
    .replace(/[.+^$()|[\]{}]/g, '\\$&')
    .replace(/\*\*\//g, '(?:.+/)?')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]+');
  return new RegExp(`^${escaped}$`);
}

function matchesAny(globs: readonly string[], rel: string): boolean {
  const norm = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  return globs.some((g) => globToRegExp(g).test(norm));
}

function copyStampedTree(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-ship-policy-stamp-'));
  roots.push(dir);
  for (const stamp of STAMPS) {
    const src = join(REPO, stamp.file);
    const dst = join(dir, stamp.file);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(src, dst);
  }
  for (const rel of GENERATED_STAMP_ROOTS) {
    const src = join(REPO, rel);
    if (!existsSync(src)) continue;
    const dst = join(dir, rel);
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(src, dst, { recursive: true });
  }
  return dir;
}

function lineDiffPatch(before: string, after: string): string {
  const a = before.split('\n');
  const b = after.split('\n');
  expect(b.length).toBe(a.length);
  const hunks: string[] = [];
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      hunks.push(`@@ -${i + 1},1 +${i + 1},1 @@\n-${a[i]}\n+${b[i]}`);
    }
  }
  expect(hunks.length).toBeGreaterThan(0);
  return hunks.join('\n');
}

describe('.gstack/ship-policy.json stamp_files coverage', () => {
  const policy = JSON.parse(readFileSync(join(REPO, '.gstack/ship-policy.json'), 'utf8')) as Policy;
  const stampFiles = policy.stamp_files ?? [];

  test('every file written by release-restamp --stamp-only is covered by stamp_files', () => {
    const dir = copyStampedTree();
    const currentVersion = readFileSync(join(REPO, 'VERSION'), 'utf8').trim();
    const nextVersion = nextPatchVersion(currentVersion);

    const written = stampOnly(dir, nextVersion);
    expect(written.length).toBeGreaterThanOrEqual(STAMPS.length);
    expect(written).toContain('plugins/gbrain-context-engine/openclaw.plugin.json');
    expect(written).not.toContain('plugins/gbrain-context-engine/index.js');
    expect(written).not.toContain('plugins/gbrain-context-engine/package.json');

    const allStamped = [...new Set([...STAMPS.map((s) => s.file), ...written])].sort();
    const uncovered = allStamped.filter((rel) => !matchesAny(stampFiles, rel));
    expect(uncovered).toEqual([]);
  });

  test('unitScope treats a release PR touching every stampOnly output as release-only (skip)', () => {
    const dir = copyStampedTree();
    const currentVersion = readFileSync(join(REPO, 'VERSION'), 'utf8').trim();
    const nextVersion = nextPatchVersion(currentVersion);
    const written = stampOnly(dir, nextVersion);

    const files: PrFile[] = [
      ...written.map((filename) => ({
        filename,
        status: 'modified',
        patch: lineDiffPatch(readFileSync(join(REPO, filename), 'utf8'), readFileSync(join(dir, filename), 'utf8')),
      })),
      {
        filename: 'CHANGELOG.md',
        status: 'modified',
        patch: `@@ -1,3 +1,6 @@\n+## [${nextVersion}]\n+\n+- Release summary.`,
      },
      {
        filename: 'changelog.d/alice-example-fix.md',
        status: 'removed',
        patch: '@@ -1,2 +0,0 @@\n-bump: patch\n-- Release summary.',
      },
    ];

    expect(unitScope(files, files.length, policy)).toEqual({
      unit: 'skip',
      why: 'release-only: only release stamps and changelog entries change',
    });

    const withoutSlim: Policy = {
      ...policy,
      stamp_files: stampFiles.filter((g) => !matchesAny([g], 'plugins/gbrain-context-engine/openclaw.plugin.json')),
    };
    expect(unitScope(files, files.length, withoutSlim)).toEqual({
      unit: 'run',
      why: 'plugins/gbrain-context-engine/openclaw.plugin.json changes more than a release stamp',
    });
  });

  test('unitScope refuses to skip when slim or root OpenClaw manifest stamps move out of sync', () => {
    const bumpJson = (from: string, to: string) => `@@ -4,1 +4,1 @@\n-  "version": "${from}",\n+  "version": "${to}",`;
    const bumpVer = (from: string, to: string) => `@@ -1,1 +1,1 @@\n-${from}\n+${to}`;
    const verFile: PrFile = { filename: 'VERSION', status: 'modified', patch: bumpVer('0.60.823.0', '0.60.824.0') };
    const rootFile: PrFile = { filename: 'openclaw.plugin.json', status: 'modified', patch: bumpJson('0.60.823.0', '0.60.824.0') };
    const slimFile: PrFile = { filename: 'plugins/gbrain-context-engine/openclaw.plugin.json', status: 'modified', patch: bumpJson('0.60.823.0', '0.60.824.0') };

    const synced = [verFile, rootFile, slimFile];
    expect(unitScope(synced, synced.length, policy).unit).toBe('skip');

    // Slim-only bump without root openclaw.plugin.json / VERSION must run the unit suite.
    expect(unitScope([slimFile], 1, policy).unit).toBe('run');
    // Slim + VERSION without root openclaw.plugin.json must run.
    expect(unitScope([verFile, slimFile], 2, policy).unit).toBe('run');
    // Root + VERSION without slim openclaw.plugin.json must run.
    expect(unitScope([verFile, rootFile], 2, policy).unit).toBe('run');
    // Root + slim without VERSION must run.
    expect(unitScope([rootFile, slimFile], 2, policy).unit).toBe('run');
    // Target version mismatch between root and slim must run.
    const slimMismatchTo: PrFile = { filename: slimFile.filename, status: 'modified', patch: bumpJson('0.60.823.0', '0.60.825.0') };
    expect(unitScope([verFile, rootFile, slimMismatchTo], 3, policy).unit).toBe('run');
    // Base version mismatch between root and slim must run.
    const slimMismatchFrom: PrFile = { filename: slimFile.filename, status: 'modified', patch: bumpJson('0.60.822.0', '0.60.824.0') };
    expect(unitScope([verFile, rootFile, slimMismatchFrom], 3, policy).unit).toBe('run');
    // Multiple version-pattern edits in slim manifest must run.
    const slimMultiHunk: PrFile = {
      filename: slimFile.filename,
      status: 'modified',
      patch: `${bumpJson('0.60.823.0', '0.60.824.0')}\n@@ -99,1 +99,1 @@\n-  "version": "0.60.823.0",\n+  "version": "0.60.824.0",`,
    };
    expect(unitScope([verFile, rootFile, slimMultiHunk], 3, policy).unit).toBe('run');
  });

  test('history is no-rewrite so PR branches never rewrite while landings squash cleanly (GST-6963)', () => {
    const raw = JSON.parse(readFileSync(join(REPO, '.gstack/ship-policy.json'), 'utf8')) as { history?: string };
    expect(raw.history).toBe('no-rewrite');
  });
});
