/**
 * scripts/ci-doc-deletion-guard.ts + .github/workflows/doc-deletion-guard.yml
 *
 * Protects CHANGELOG.md, root *.md docs, and docs/ markdown files from
 * accidental truncation or bulk deletion on PRs unless explicitly waived with
 * the `allow-large-doc-deletion` label, while allowing normal edits, small-file
 * rewrites, and pure `git mv` renames.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import {
  DEFAULT_THRESHOLDS,
  WAIVER_LABEL,
  classifyGuardedPath,
  evaluateStats,
  lineCount,
  main,
  parseLabels,
  parseNumstatZ,
  type GuardedFileStat,
} from '../../scripts/ci-doc-deletion-guard.ts';

const ROOT = join(import.meta.dir, '..', '..');
const SCRIPT_PATH = join(ROOT, 'scripts', 'ci-doc-deletion-guard.ts');
const WORKFLOW_PATH = join(ROOT, '.github', 'workflows', 'doc-deletion-guard.yml');

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix = 'gbrain-doc-del-guard-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function makeLines(count: number, prefix = 'line'): string {
  const out: string[] = [];
  for (let i = 1; i <= count; i++) out.push(`${prefix} ${i}: sample documentation content for test case`);
  return `${out.join('\n')}\n`;
}

function initRepo(files: Record<string, string>): { root: string; baseSha: string } {
  const root = makeTempDir();
  git(root, 'init', '-q', '-b', 'master');
  git(root, 'config', 'user.email', 'test@example.invalid');
  git(root, 'config', 'user.name', 'Test User');
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'base commit');
  git(root, 'update-ref', 'refs/remotes/origin/master', 'HEAD');
  const baseSha = git(root, 'rev-parse', 'HEAD').trim();
  return { root, baseSha };
}

function commitAll(root: string, message: string): string {
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', message);
  return git(root, 'rev-parse', 'HEAD').trim();
}

function runGuard(
  cwd: string,
  opts: { env?: Record<string, string | undefined>; argv?: string[] } = {},
): { code: number; out: string; summary: string } {
  const lines: string[] = [];
  const summary: string[] = [];
  const code = main({
    cwd,
    env: opts.env ?? {},
    argv: opts.argv ?? [],
    log: (line) => lines.push(line),
    writeSummary: (md) => summary.push(md),
  });
  return { code, out: lines.join('\n'), summary: summary.join('') };
}

describe('unit helpers', () => {
  test('classifyGuardedPath matches CHANGELOG.md, root *.md, and docs/**/*.md only', () => {
    expect(classifyGuardedPath('CHANGELOG.md')).toBe('changelog');
    expect(classifyGuardedPath('README.md')).toBe('root-doc');
    expect(classifyGuardedPath('AGENTS.md')).toBe('root-doc');
    expect(classifyGuardedPath('CLAUDE.md')).toBe('root-doc');
    expect(classifyGuardedPath('INSTALL_FOR_AGENTS.md')).toBe('root-doc');
    expect(classifyGuardedPath('BOOTSTRAP_FOR_AGENTS.md')).toBe('root-doc');
    expect(classifyGuardedPath('docs/ENGINES.md')).toBe('docs');
    expect(classifyGuardedPath('docs/guides/repair.md')).toBe('docs');
    expect(classifyGuardedPath('docs/architecture/key-files/core.md')).toBe('docs');

    expect(classifyGuardedPath('changelog.d/my-feature.md')).toBeNull();
    expect(classifyGuardedPath('internal/docs/designs/plan.md')).toBeNull();
    expect(classifyGuardedPath('skills/foo/SKILL.md')).toBeNull();
    expect(classifyGuardedPath('test/fixtures/sample.md')).toBeNull();
    expect(classifyGuardedPath('src/core/engine.ts')).toBeNull();
    expect(classifyGuardedPath('docs/assets/diagram.png')).toBeNull();
  });

  test('parseNumstatZ handles normal files, renames, binary files, and paths with spaces', () => {
    const raw = [
      '12\t3\tdocs/guide with spaces.md',
      '0\t0\t',
      'docs/designs/OLD.md',
      'internal/docs/designs/OLD.md',
      '-\t-\tdocs/image.png',
      '0\t47000\tCHANGELOG.md',
      '',
    ].join('\0');

    expect(parseNumstatZ(raw)).toEqual([
      { added: 12, deleted: 3, binary: false, oldPath: 'docs/guide with spaces.md', newPath: 'docs/guide with spaces.md', renamed: false },
      { added: 0, deleted: 0, binary: false, oldPath: 'docs/designs/OLD.md', newPath: 'internal/docs/designs/OLD.md', renamed: true },
      { added: 0, deleted: 0, binary: true, oldPath: 'docs/image.png', newPath: 'docs/image.png', renamed: false },
      { added: 0, deleted: 47000, binary: false, oldPath: 'CHANGELOG.md', newPath: 'CHANGELOG.md', renamed: false },
    ]);
  });

  test('parseLabels supports JSON arrays, comma lists, GITHUB_EVENT_PATH, and case-insensitive waiver matching', () => {
    expect(parseLabels({ PR_LABELS: '["bug","allow-large-doc-deletion"]' })).toEqual(['bug', 'allow-large-doc-deletion']);
    expect(parseLabels({ PR_LABELS: 'bug, Allow-Large-Doc-Deletion' })).toEqual(['bug', 'Allow-Large-Doc-Deletion']);
    expect(parseLabels({ PR_LABELS: '' })).toEqual([]);

    const eventDir = makeTempDir('gbrain-doc-del-event-');
    const eventPath = join(eventDir, 'event.json');
    writeFileSync(
      eventPath,
      JSON.stringify({ pull_request: { labels: [{ name: 'documentation' }, { name: WAIVER_LABEL }] } }),
      'utf8',
    );
    expect(parseLabels({ GITHUB_EVENT_PATH: eventPath })).toEqual(['documentation', WAIVER_LABEL]);
  });

  test('lineCount handles trailing newline, missing trailing newline, CRLF, and empty strings', () => {
    expect(lineCount('')).toBe(0);
    expect(lineCount('a\nb\n')).toBe(2);
    expect(lineCount('a\nb')).toBe(2);
    expect(lineCount('a\r\nb\r\nc\r\n')).toBe(3);
  });

  test('evaluateStats respects exact inclusive boundaries', () => {
    const mk = (overrides: Partial<GuardedFileStat>): GuardedFileStat => ({
      category: 'docs',
      oldPath: 'docs/sample.md',
      newPath: 'docs/sample.md',
      renamed: false,
      oldLines: 200,
      added: 0,
      deleted: 100,
      netDeleted: 100,
      deletedShare: 0.5,
      netDeletedShare: 0.5,
      binaryReplacement: false,
      ...overrides,
    });

    // Exactly at per-file doc threshold (100 net lines, 50.0%) -> fails
    expect(evaluateStats([mk({})], [], DEFAULT_THRESHOLDS).passed).toBe(false);
    // 1 line under per-file threshold (99 net lines, 49.5%) -> passes
    expect(evaluateStats([mk({ deleted: 99, netDeleted: 99, deletedShare: 99 / 200, netDeletedShare: 99 / 200 })], [], DEFAULT_THRESHOLDS).passed).toBe(true);
    // CHANGELOG.md at 99 deleted lines on huge file -> passes; at 100 -> fails
    expect(evaluateStats([mk({ category: 'changelog', oldPath: 'CHANGELOG.md', newPath: 'CHANGELOG.md', oldLines: 50000, deleted: 99, netDeleted: 99, deletedShare: 99 / 50000, netDeletedShare: 99 / 50000 })], [], DEFAULT_THRESHOLDS).passed).toBe(true);
    expect(evaluateStats([mk({ category: 'changelog', oldPath: 'CHANGELOG.md', newPath: 'CHANGELOG.md', oldLines: 50000, deleted: 100, netDeleted: 100, deletedShare: 100 / 50000, netDeletedShare: 100 / 50000 })], [], DEFAULT_THRESHOLDS).passed).toBe(false);
  });
});

describe('CHANGELOG.md protection (end-to-end git repos)', () => {
  test('simulated 47K-line CHANGELOG.md truncation FAILS without label and PASSES with allow-large-doc-deletion', () => {
    const initial = `# Changelog\n\n${makeLines(50_000, '- changelog entry')}`;
    const { root } = initRepo({ 'CHANGELOG.md': initial });

    git(root, 'checkout', '-q', '-b', 'feat/truncate-changelog');
    // Truncate 47,000 lines, leaving only ~3,000 lines (the November incident)
    writeFileSync(join(root, 'CHANGELOG.md'), `# Changelog\n\n${makeLines(3_000, '- changelog entry')}`, 'utf8');
    commitAll(root, 'accidentally truncate changelog');

    const blocked = runGuard(root);
    expect(blocked.code).toBe(1);
    expect(blocked.out).toContain('::error title=Doc deletion guard::');
    expect(blocked.out).toContain('CHANGELOG.md');
    expect(blocked.out).toContain('47000');
    expect(blocked.out).toContain('50002');
    expect(blocked.out).toContain('94.0%');
    expect(blocked.out).toContain(WAIVER_LABEL);
    expect(blocked.summary).toContain('### Doc deletion guard: fail');

    const waived = runGuard(root, { env: { PR_LABELS: JSON.stringify([WAIVER_LABEL]) } });
    expect(waived.code).toBe(0);
    expect(waived.out).toContain('::notice title=Doc deletion guard waived::');
    expect(waived.out).toContain('CHANGELOG.md');
    expect(waived.out).toContain('47000');
    expect(waived.summary).toContain(`waived (${WAIVER_LABEL})`);
  });

  test('deleting CHANGELOG.md body lines while keeping every release heading still FAILS (closes check:changelog-headings gap)', () => {
    const sections: string[] = ['# Changelog', ''];
    for (let i = 1; i <= 50; i++) {
      sections.push(`## [0.60.${i}.0] - 2026-11-01`);
      for (let j = 1; j <= 10; j++) sections.push(`- release ${i} bullet ${j}`);
      sections.push('');
    }
    const { root } = initRepo({ 'CHANGELOG.md': `${sections.join('\n')}\n` });

    git(root, 'checkout', '-q', '-b', 'feat/strip-bodies');
    const headingsOnly = sections.filter((line) => line === '# Changelog' || line.startsWith('## ['));
    writeFileSync(join(root, 'CHANGELOG.md'), `${headingsOnly.join('\n')}\n`, 'utf8');
    commitAll(root, 'keep headings but drop all bodies');

    const blocked = runGuard(root);
    expect(blocked.code).toBe(1);
    expect(blocked.out).toContain('CHANGELOG.md');
    expect(blocked.out).toContain(WAIVER_LABEL);
  });

  test('normal CHANGELOG.md release append and small typo fix PASS without label', () => {
    const base = `# Changelog\n\n## [0.60.1.0] - 2026-11-01\n\n${makeLines(400, '- entry')}`;
    const { root } = initRepo({ 'CHANGELOG.md': base });

    git(root, 'checkout', '-q', '-b', 'release/next');
    const updated = `# Changelog\n\n## [0.60.2.0] - 2026-11-02\n\n${makeLines(80, '- new release note')}\n${base.slice('# Changelog\n\n'.length)}`;
    writeFileSync(join(root, 'CHANGELOG.md'), updated.replace('- entry 1:', '- fixed typo entry 1:'), 'utf8');
    commitAll(root, 'release entry + 1 typo fix');

    const ok = runGuard(root);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('0 violations');
  });

  test('dropping >= 100 lines of CHANGELOG.md even while adding >= 150 new lines FAILS', () => {
    const { root } = initRepo({ 'CHANGELOG.md': `# Changelog\n\n${makeLines(500, '- old entry')}` });
    git(root, 'checkout', '-q', '-b', 'feat/replace-changelog');
    writeFileSync(
      join(root, 'CHANGELOG.md'),
      `# Changelog\n\n${makeLines(150, '- new entry')}${makeLines(380, '- old entry')}`,
      'utf8',
    );
    commitAll(root, 'add 150 lines but drop 120 old lines');

    const blocked = runGuard(root);
    expect(blocked.code).toBe(1);
    expect(blocked.out).toContain('deleted 120 of 502 lines');
  });

  test('moving CHANGELOG.md away from the repo root FAILS without label', () => {
    const { root } = initRepo({ 'CHANGELOG.md': `# Changelog\n\n${makeLines(300, '- entry')}` });
    git(root, 'checkout', '-q', '-b', 'feat/move-changelog');
    mkdirSync(join(root, 'internal'), { recursive: true });
    git(root, 'mv', 'CHANGELOG.md', 'internal/CHANGELOG.md');
    commitAll(root, 'move changelog out of root');

    const blocked = runGuard(root);
    expect(blocked.code).toBe(1);
    expect(blocked.out).toContain('CHANGELOG.md was moved to internal/CHANGELOG.md');

    const waived = runGuard(root, { env: { PR_LABELS: WAIVER_LABEL } });
    expect(waived.code).toBe(0);
  });

  test('overwriting CHANGELOG.md with binary content FAILS without label', () => {
    const { root } = initRepo({ 'CHANGELOG.md': `# Changelog\n\n${makeLines(300, '- entry')}` });
    git(root, 'checkout', '-q', '-b', 'feat/binary-changelog');
    writeFileSync(join(root, 'CHANGELOG.md'), Buffer.from([0x00, 0x01, 0x02, 0x03, 0x00]));
    commitAll(root, 'replace changelog with binary bytes');

    const blocked = runGuard(root);
    expect(blocked.code).toBe(1);
    expect(blocked.out).toContain('replaced with binary content');
  });
});

describe('docs/**/*.md and root *.md protection (end-to-end git repos)', () => {
  test('normal doc edits, section reordering, and small-file rewrites PASS without label', () => {
    const { root } = initRepo({
      'README.md': makeLines(200, 'readme line'),
      'docs/guides/large.md': makeLines(300, 'guide line'),
      'docs/guides/small.md': makeLines(70, 'small doc line'),
    });

    git(root, 'checkout', '-q', '-b', 'feat/normal-doc-edits');
    // Normal edit: trim 30 lines from 200-line README (15%)
    writeFileSync(join(root, 'README.md'), makeLines(170, 'readme line'), 'utf8');
    // Full rewrite/reorder of 300-line guide (net 0 lines deleted)
    writeFileSync(join(root, 'docs/guides/large.md'), makeLines(305, 'rewritten guide line'), 'utf8');
    // Small-file rewrite: 70 -> 15 lines (55 net lines deleted < 100 floor)
    writeFileSync(join(root, 'docs/guides/small.md'), makeLines(15, 'concise small doc'), 'utf8');
    commitAll(root, 'normal edits and small doc rewrite');

    const ok = runGuard(root);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('0 violations');
  });

  test('large docs/*.md truncation FAILS without label and PASSES with allow-large-doc-deletion', () => {
    const { root } = initRepo({ 'docs/ENGINES.md': makeLines(240, 'engine doc') });
    git(root, 'checkout', '-q', '-b', 'feat/truncate-engines');
    writeFileSync(join(root, 'docs/ENGINES.md'), makeLines(20, 'engine doc'), 'utf8');
    commitAll(root, 'truncate engines doc');

    const blocked = runGuard(root);
    expect(blocked.code).toBe(1);
    expect(blocked.out).toContain('docs/ENGINES.md');
    expect(blocked.out).toContain('net deleted 220 of 240 lines (91.7%)');
    expect(blocked.out).toContain(WAIVER_LABEL);

    const waived = runGuard(root, { env: { PR_LABELS: `["documentation","${WAIVER_LABEL}"]` } });
    expect(waived.code).toBe(0);
    expect(waived.out).toContain('::notice title=Doc deletion guard waived::');
  });

  test('large root *.md truncation (README.md / AGENTS.md) FAILS without label', () => {
    const { root } = initRepo({ 'AGENTS.md': makeLines(200, 'agent protocol') });
    git(root, 'checkout', '-q', '-b', 'feat/truncate-agents');
    writeFileSync(join(root, 'AGENTS.md'), makeLines(50, 'agent protocol'), 'utf8');
    commitAll(root, 'truncate AGENTS.md');

    const blocked = runGuard(root);
    expect(blocked.code).toBe(1);
    expect(blocked.out).toContain('AGENTS.md');
    expect(blocked.out).toContain('net deleted 150 of 200 lines (75.0%)');
  });

  test('bulk deletion of many small docs triggers the PR-wide aggregate rule without denominator dilution', () => {
    const files: Record<string, string> = {
      'CONTRIBUTING.md': makeLines(1_500, 'contributing line'),
    };
    for (let i = 1; i <= 10; i++) files[`docs/guides/part-${i}.md`] = makeLines(60, `part ${i} line`);
    const { root } = initRepo(files);

    git(root, 'checkout', '-q', '-b', 'feat/bulk-small-delete');
    // Touch a huge unrelated root doc (+1 / -1, net 0) so denominator dilution would hide the deletion if unguarded
    writeFileSync(
      join(root, 'CONTRIBUTING.md'),
      files['CONTRIBUTING.md']!.replace('contributing line 1:', 'updated contributing line 1:'),
      'utf8',
    );
    for (let i = 1; i <= 10; i++) git(root, 'rm', '-q', `docs/guides/part-${i}.md`);
    commitAll(root, 'delete 10 small docs');

    const blocked = runGuard(root);
    expect(blocked.code).toBe(1);
    expect(blocked.out).toContain('aggregate net deleted 600 of 600 lines (100.0%) across 10 doc(s)');

    const waived = runGuard(root, { env: { PR_LABELS: WAIVER_LABEL } });
    expect(waived.code).toBe(0);
  });

  test('pure git mv renames from docs/ to internal/docs/ PASS without label (like #11000)', () => {
    const files: Record<string, string> = {};
    for (let i = 1; i <= 10; i++) files[`docs/designs/plan-${i}.md`] = makeLines(200, `design ${i} line`);
    const { root } = initRepo(files);

    git(root, 'checkout', '-q', '-b', 'feat/move-internal');
    mkdirSync(join(root, 'internal', 'docs', 'designs'), { recursive: true });
    for (let i = 1; i <= 10; i++) {
      git(root, 'mv', `docs/designs/plan-${i}.md`, `internal/docs/designs/plan-${i}.md`);
    }
    commitAll(root, 'move internal designs out of docs/');

    const ok = runGuard(root);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('0 violations');
  });

  test('git mv combined with heavy truncation still FAILS without label', () => {
    const { root } = initRepo({ 'docs/old-guide.md': makeLines(300, 'guide line') });
    git(root, 'checkout', '-q', '-b', 'feat/mv-and-truncate');
    git(root, 'mv', 'docs/old-guide.md', 'docs/new-guide.md');
    writeFileSync(join(root, 'docs/new-guide.md'), makeLines(30, 'guide line'), 'utf8');
    commitAll(root, 'rename and drop 90% of content');

    const blocked = runGuard(root);
    expect(blocked.code).toBe(1);
    expect(blocked.out).toContain('docs/old-guide.md');
  });

  test('deleting non-guarded files (changelog.d/*.md, src/**, test/fixtures/*.md) PASSES', () => {
    const { root } = initRepo({
      'changelog.d/old-entry.md': makeLines(200, 'fragment'),
      'test/fixtures/sample.md': makeLines(500, 'fixture'),
      'src/old-module.ts': makeLines(1000, '// code'),
    });
    git(root, 'checkout', '-q', '-b', 'feat/cleanup-non-docs');
    git(root, 'rm', '-q', 'changelog.d/old-entry.md', 'test/fixtures/sample.md', 'src/old-module.ts');
    commitAll(root, 'delete non-guarded files');

    const ok = runGuard(root);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('0 guarded doc(s) touched, 0 violations');
  });
});

describe('GitHub Actions PR merge-commit & stale-base behavior', () => {
  test('depth-2 synthetic PR merge commit diffs HEAD^1..HEAD accurately even when master grew', () => {
    const { root: origin } = initRepo({
      'CHANGELOG.md': `# Changelog\n\n${makeLines(400, '- base entry')}`,
      'docs/guide.md': makeLines(300, 'guide line'),
    });

    // Feature branch touches an unrelated file only
    git(origin, 'checkout', '-q', '-b', 'feat/unrelated');
    writeFileSync(join(origin, 'src-note.txt'), 'hello\n', 'utf8');
    const prHeadSha = commitAll(origin, 'unrelated change');

    // Meanwhile master adds 500 lines to CHANGELOG.md and a new 400-line doc
    git(origin, 'checkout', '-q', 'master');
    writeFileSync(
      join(origin, 'CHANGELOG.md'),
      `# Changelog\n\n${makeLines(500, '- newer master entry')}${makeLines(400, '- base entry')}`,
      'utf8',
    );
    writeFileSync(join(origin, 'docs/new-master-doc.md'), makeLines(400, 'new master doc'), 'utf8');
    const masterTipSha = commitAll(origin, 'master moves ahead');

    // Synthesize GitHub's refs/pull/1/merge commit (HEAD^1 = master tip, HEAD^2 = PR head)
    git(origin, 'checkout', '-q', '--detach', masterTipSha);
    git(origin, 'merge', '-q', '--no-ff', prHeadSha, '-m', 'Merge PR into master');
    git(origin, 'update-ref', 'refs/heads/pr-merge-ref', 'HEAD');

    // Clone with --depth=2 (exact actions/checkout fetch-depth: 2 simulation)
    const runnerDir = makeTempDir('gbrain-doc-del-shallow-');
    git(runnerDir, 'clone', '-q', '--depth=2', '--branch', 'pr-merge-ref', `file://${origin}`, '.');

    const ok = runGuard(runnerDir, {
      env: { PR_BASE_SHA: masterTipSha, PR_HEAD_SHA: prHeadSha, PR_BASE_REF: 'master', PR_LABELS: '[]' },
    });
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('[pr-merge-commit]');
    expect(ok.out).toContain('0 guarded doc(s) touched, 0 violations');
  });

  test('depth-2 synthetic PR merge commit catches a 47K-line CHANGELOG truncation offline', () => {
    const { root: origin } = initRepo({
      'CHANGELOG.md': `# Changelog\n\n${makeLines(48_000, '- entry')}`,
    });
    git(origin, 'checkout', '-q', '-b', 'feat/bad-truncate');
    writeFileSync(join(origin, 'CHANGELOG.md'), `# Changelog\n\n${makeLines(1_000, '- entry')}`, 'utf8');
    const prHeadSha = commitAll(origin, 'truncate changelog');

    git(origin, 'checkout', '-q', 'master');
    writeFileSync(join(origin, 'other.txt'), 'master moved\n', 'utf8');
    const masterTipSha = commitAll(origin, 'master commit');

    git(origin, 'checkout', '-q', '--detach', masterTipSha);
    git(origin, 'merge', '-q', '--no-ff', prHeadSha, '-m', 'Merge PR into master');
    git(origin, 'update-ref', 'refs/heads/pr-merge-ref', 'HEAD');

    const runnerDir = makeTempDir('gbrain-doc-del-shallow-bad-');
    git(runnerDir, 'clone', '-q', '--depth=2', '--branch', 'pr-merge-ref', `file://${origin}`, '.');

    const blocked = runGuard(runnerDir, {
      env: { PR_BASE_SHA: masterTipSha, PR_HEAD_SHA: prHeadSha, PR_BASE_REF: 'master', PR_LABELS: '[]' },
    });
    expect(blocked.code).toBe(1);
    expect(blocked.out).toContain('[pr-merge-commit]');
    expect(blocked.out).toContain('CHANGELOG.md');
    expect(blocked.out).toContain('47000');
  });

  test('CLI exits 1 with an actionable error on invalid ref or bad argument', () => {
    const { root } = initRepo({ 'README.md': makeLines(20, 'readme') });
    const badRef = runGuard(root, { argv: ['--base', 'nonexistent-ref-xyz'] });
    expect(badRef.code).toBe(1);
    expect(badRef.out).toContain('Cannot resolve base ref');

    const badArg = runGuard(root, { argv: ['--unknown-flag'] });
    expect(badArg.code).toBe(1);
    expect(badArg.out).toContain('Unknown or incomplete argument');
  });

  test('CLI executable works end-to-end with --json', () => {
    const { root } = initRepo({ 'docs/guide.md': makeLines(200, 'guide') });
    git(root, 'checkout', '-q', '-b', 'feat/cut');
    writeFileSync(join(root, 'docs/guide.md'), makeLines(20, 'guide'), 'utf8');
    commitAll(root, 'cut guide');

    const proc = spawnSync(process.execPath, [SCRIPT_PATH, '--json'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(proc.status).toBe(1);
    const parsed = JSON.parse(proc.stdout) as { passed: boolean; violations: Array<{ path: string; netDeleted: number }> };
    expect(parsed.passed).toBe(false);
    expect(parsed.violations[0]).toMatchObject({ path: 'docs/guide.md', netDeleted: 180 });
  });
});

describe('workflow contract (.github/workflows/doc-deletion-guard.yml)', () => {
  const wfText = readFileSync(WORKFLOW_PATH, 'utf8');
  const wf = loadYaml(wfText) as {
    name: string;
    on: { pull_request?: { branches?: string[]; types?: string[]; paths?: string[] } };
    permissions: Record<string, string>;
    concurrency: { group: string; 'cancel-in-progress': boolean };
    jobs: Record<
      string,
      {
        'runs-on': string;
        'timeout-minutes': number;
        steps: Array<{ name?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string>; run?: string }>;
      }
    >;
  };

  test('runs on free ubuntu-latest for all pull_request lifecycle and label events with cancel-in-progress', () => {
    expect(wf.on.pull_request).toBeDefined();
    expect(wf.on.pull_request!.paths).toBeUndefined();
    expect([...(wf.on.pull_request!.types ?? [])].sort()).toEqual([
      'labeled',
      'opened',
      'reopened',
      'synchronize',
      'unlabeled',
    ]);
    expect(wf.permissions).toEqual({ contents: 'read' });
    expect(wf.concurrency['cancel-in-progress']).toBe(true);

    const job = wf.jobs['doc-deletion-guard']!;
    expect(job['runs-on']).toBe('ubuntu-latest');
    expect(job['timeout-minutes']).toBeGreaterThan(0);
    expect(job['timeout-minutes']).toBeLessThanOrEqual(10);
  });

  test('pins all actions by full SHA, avoids shell expression interpolation, and imports only node:* built-ins', () => {
    const job = wf.jobs['doc-deletion-guard']!;
    for (const step of job.steps) {
      if (step.uses) expect(step.uses).toMatch(/@[0-9a-f]{40}$/);
      expect(step.run ?? '').not.toContain('${{');
    }
    const checkout = job.steps.find((s) => s.uses?.startsWith('actions/checkout@'))!;
    expect(checkout.with?.['fetch-depth']).toBe(2);

    const scriptSrc = readFileSync(SCRIPT_PATH, 'utf8');
    const imports = [...scriptSrc.matchAll(/^import\s+.*\s+from\s+'([^']+)';$/gm)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.every((spec) => spec.startsWith('node:'))).toBe(true);
  });
});
