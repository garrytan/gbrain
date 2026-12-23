/**
 * scripts/ci-doc-deletion-guard.ts, run by contributor-gate in .github/workflows/fix-wave-gate.yml
 *
 * Protects CHANGELOG.md from accidental truncation, deletion, or relocation
 * away from the repository root on PRs unless explicitly waived with the
 * `allow-large-doc-deletion` label, while allowing routine doc/prompt pruning
 * in root *.md and docs/ markdown files without a label.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import {
  DEFAULT_THRESHOLDS,
  WAIVER_LABEL,
  classifyGuardedPath,
  evaluateStats,
  hasWaiverLabel,
  lineCount,
  main,
  parseLabels,
  parseNumstatZ,
  type GuardedFileStat,
} from '../../scripts/ci-doc-deletion-guard.ts';

const ROOT = join(import.meta.dir, '..', '..');
const SCRIPT_PATH = join(ROOT, 'scripts', 'ci-doc-deletion-guard.ts');
const WORKFLOW_PATH = join(ROOT, '.github', 'workflows', 'fix-wave-gate.yml');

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
  test('classifyGuardedPath matches root CHANGELOG.md only', () => {
    expect(classifyGuardedPath('CHANGELOG.md')).toBe('changelog');
    expect(classifyGuardedPath('./CHANGELOG.md')).toBe('changelog');
    expect(classifyGuardedPath('changelog.md')).toBe('changelog');

    expect(classifyGuardedPath('README.md')).toBeNull();
    expect(classifyGuardedPath('AGENTS.md')).toBeNull();
    expect(classifyGuardedPath('CLAUDE.md')).toBeNull();
    expect(classifyGuardedPath('INSTALL_FOR_AGENTS.md')).toBeNull();
    expect(classifyGuardedPath('BOOTSTRAP_FOR_AGENTS.md')).toBeNull();
    expect(classifyGuardedPath('docs/ENGINES.md')).toBeNull();
    expect(classifyGuardedPath('docs/guides/repair.md')).toBeNull();
    expect(classifyGuardedPath('docs/architecture/key-files/core.md')).toBeNull();
    expect(classifyGuardedPath('internal/CHANGELOG.md')).toBeNull();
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

  test('parseNumstatZ throws on malformed, non-numeric, or truncated rename records', () => {
    expect(() => parseNumstatZ('malformed-without-tabs\0')).toThrow('Malformed git diff --numstat -z record');
    expect(() => parseNumstatZ('abc\t10\tREADME.md\0')).toThrow('Invalid line counts');
    expect(() => parseNumstatZ('0\t0\t\0docs/old.md\0')).toThrow('Truncated rename record');
  });

  test('parseLabels supports JSON arrays, comma lists, GITHUB_EVENT_PATH, and case-insensitive waiver matching', () => {
    expect(parseLabels({ PR_LABELS: '["bug","allow-large-doc-deletion"]' })).toEqual(['bug', 'allow-large-doc-deletion']);
    const mixed = parseLabels({ PR_LABELS: 'bug, Allow-Large-Doc-Deletion' });
    expect(mixed).toEqual(['bug', 'Allow-Large-Doc-Deletion']);
    expect(hasWaiverLabel(mixed)).toBe(true);
    expect(hasWaiverLabel(['documentation', 'bug'])).toBe(false);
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

  test('evaluateStats respects exact inclusive CHANGELOG.md boundaries', () => {
    const mk = (overrides: Partial<GuardedFileStat>): GuardedFileStat => ({
      category: 'changelog',
      oldPath: 'CHANGELOG.md',
      newPath: 'CHANGELOG.md',
      renamed: false,
      oldLines: 50000,
      added: 0,
      deleted: 100,
      netDeleted: 100,
      deletedShare: 100 / 50000,
      binaryReplacement: false,
      ...overrides,
    });

    // CHANGELOG.md absolute threshold: 99 deleted lines on huge file -> passes; 100 -> fails
    expect(evaluateStats([mk({ deleted: 99, netDeleted: 99, deletedShare: 99 / 50000 })], [], DEFAULT_THRESHOLDS).passed).toBe(true);
    expect(evaluateStats([mk({})], [], DEFAULT_THRESHOLDS).passed).toBe(false);

    // CHANGELOG.md share threshold (>= 20 lines and >= 25% share while < 100 lines)
    expect(evaluateStats([mk({ oldLines: 80, deleted: 20, netDeleted: 20, deletedShare: 20 / 80 })], [], DEFAULT_THRESHOLDS).passed).toBe(false);
    expect(evaluateStats([mk({ oldLines: 60, deleted: 19, netDeleted: 19, deletedShare: 19 / 60 })], [], DEFAULT_THRESHOLDS).passed).toBe(true);
    expect(evaluateStats([mk({ oldLines: 100, deleted: 20, netDeleted: 20, deletedShare: 20 / 100 })], [], DEFAULT_THRESHOLDS).passed).toBe(true);

    // CHANGELOG.md moved away from root -> fails without waiver, passes with waiver
    const moved = mk({ newPath: 'docs/CHANGELOG.md', renamed: true, oldLines: 10, deleted: 0, netDeleted: 0, deletedShare: 0 });
    expect(evaluateStats([moved], [], DEFAULT_THRESHOLDS).passed).toBe(false);
    expect(evaluateStats([moved], [WAIVER_LABEL], DEFAULT_THRESHOLDS).passed).toBe(true);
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

  test('deleting >= 25% (>= 20 lines) of a shorter CHANGELOG.md FAILS without label and PASSES with waiver', () => {
    const { root } = initRepo({ 'CHANGELOG.md': `# Changelog\n\n${makeLines(78, '- entry')}` });
    git(root, 'checkout', '-q', '-b', 'feat/share-truncate-changelog');
    writeFileSync(join(root, 'CHANGELOG.md'), `# Changelog\n\n${makeLines(53, '- entry')}`, 'utf8');
    commitAll(root, 'drop 25 of 80 lines (31.3%) from changelog');

    const blocked = runGuard(root);
    expect(blocked.code).toBe(1);
    expect(blocked.out).toContain('CHANGELOG.md');
    expect(blocked.out).toContain('deleted 25 of 80 lines (31.3%)');

    const waived = runGuard(root, { env: { PR_LABELS: WAIVER_LABEL } });
    expect(waived.code).toBe(0);
  });

  test('deleting CHANGELOG.md entirely (git rm) FAILS without label and PASSES with waiver', () => {
    const { root } = initRepo({ 'CHANGELOG.md': `# Changelog\n\n${makeLines(200, '- entry')}` });
    git(root, 'checkout', '-q', '-b', 'feat/delete-changelog');
    git(root, 'rm', '-q', 'CHANGELOG.md');
    commitAll(root, 'delete changelog');

    const blocked = runGuard(root);
    expect(blocked.code).toBe(1);
    expect(blocked.out).toContain('CHANGELOG.md');
    expect(blocked.out).toContain('deleted 202 of 202 lines (100.0%)');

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

describe('docs/**/*.md and root *.md pruning passes without label (end-to-end git repos)', () => {
  test('>= 150-line / 60% obsolete docs/**/*.md prune exits 0 cleanly without label', () => {
    const { root } = initRepo({
      'docs/guides/obsolete.md': makeLines(250, 'obsolete guide line'),
      'docs/ENGINES.md': makeLines(240, 'engine doc line'),
    });
    git(root, 'checkout', '-q', '-b', 'feat/prune-obsolete-docs');
    // Prune 150 of 250 lines (60%) from docs/guides/obsolete.md and fully remove docs/ENGINES.md
    writeFileSync(join(root, 'docs/guides/obsolete.md'), makeLines(100, 'obsolete guide line'), 'utf8');
    git(root, 'rm', '-q', 'docs/ENGINES.md');
    commitAll(root, 'prune obsolete docs');

    const ok = runGuard(root);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('0 guarded file(s) touched, 0 violations');
  });

  test('>= 150-line / 60%+ root *.md prune (AGENTS.md / README.md) exits 0 cleanly without label', () => {
    const { root } = initRepo({
      'AGENTS.md': makeLines(250, 'agent protocol'),
      'README.md': makeLines(200, 'readme line'),
    });
    git(root, 'checkout', '-q', '-b', 'feat/prune-root-docs');
    // Prune 150 of 250 lines (60%) from AGENTS.md and 150 of 200 lines (75%) from README.md
    writeFileSync(join(root, 'AGENTS.md'), makeLines(100, 'agent protocol'), 'utf8');
    writeFileSync(join(root, 'README.md'), makeLines(50, 'readme line'), 'utf8');
    commitAll(root, 'prune root markdown docs');

    const ok = runGuard(root);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('0 guarded file(s) touched, 0 violations');
  });

  test('bulk deletion and git mv + heavy truncation across docs/**/*.md exit 0 cleanly without label', () => {
    const files: Record<string, string> = {
      'docs/reference/large-catalog.md': makeLines(6_000, 'catalog line'),
      'docs/old-guide.md': makeLines(300, 'guide line'),
    };
    for (let i = 1; i <= 10; i++) files[`docs/guides/part-${i}.md`] = makeLines(80, `part ${i} line`);
    const { root } = initRepo(files);

    git(root, 'checkout', '-q', '-b', 'feat/bulk-doc-prune');
    writeFileSync(join(root, 'docs/reference/large-catalog.md'), makeLines(4_500, 'catalog line'), 'utf8');
    for (let i = 1; i <= 10; i++) git(root, 'rm', '-q', `docs/guides/part-${i}.md`);
    git(root, 'mv', 'docs/old-guide.md', 'docs/new-guide.md');
    writeFileSync(join(root, 'docs/new-guide.md'), makeLines(30, 'guide line'), 'utf8');
    commitAll(root, 'bulk prune and condense docs');

    const ok = runGuard(root);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain('0 guarded file(s) touched, 0 violations');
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
    expect(ok.out).toContain('0 guarded file(s) touched, 0 violations');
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
    expect(ok.out).toContain('0 guarded file(s) touched, 0 violations');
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

  test('fails closed when CHANGELOG.md base blob is unreadable instead of silently assuming 0 old lines', () => {
    const { root, baseSha } = initRepo({ 'CHANGELOG.md': makeLines(200, '- entry') });
    const blobSha = git(root, 'rev-parse', `${baseSha}:CHANGELOG.md`).trim();
    git(root, 'checkout', '-q', '-b', 'feat/cut-missing-blob');
    writeFileSync(join(root, 'CHANGELOG.md'), makeLines(20, '- entry'), 'utf8');
    commitAll(root, 'cut changelog');

    // Simulate a corrupt/missing base blob (e.g. broken partial clone): git diff --numstat needs the blob too,
    // or replacing the file with binary while removing its base blob forces git show failure.
    const objPath = join(root, '.git', 'objects', blobSha.slice(0, 2), blobSha.slice(2));
    rmSync(objPath, { force: true });

    const r = runGuard(root);
    expect(r.code).toBe(1);
    expect(r.out).toContain('::error title=Doc deletion guard::');
  });

  test('newly added binary CHANGELOG.md passes without tripping fail-closed base lookup', () => {
    const { root } = initRepo({ 'README.md': makeLines(20, 'readme') });
    git(root, 'checkout', '-q', '-b', 'feat/add-binary-changelog');
    writeFileSync(join(root, 'CHANGELOG.md'), Buffer.from([0x00, 0x01, 0x02, 0x00]));
    commitAll(root, 'add new binary changelog');

    const r = runGuard(root);
    expect(r.code).toBe(0);
  });

  test('CLI executable works end-to-end with --json (isolated from CI env)', () => {
    const { root } = initRepo({ 'CHANGELOG.md': makeLines(200, '- entry') });
    git(root, 'checkout', '-q', '-b', 'feat/cut');
    writeFileSync(join(root, 'CHANGELOG.md'), makeLines(20, '- entry'), 'utf8');
    commitAll(root, 'cut changelog');

    const proc = spawnSync(process.execPath, [SCRIPT_PATH, '--json'], {
      cwd: root,
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
    });
    expect(proc.status).toBe(1);
    const parsed = JSON.parse(proc.stdout) as { passed: boolean; violations: Array<{ kind: string; path: string; deleted: number }> };
    expect(parsed.passed).toBe(false);
    expect(parsed.violations[0]).toMatchObject({ kind: 'changelog-deletion', path: 'CHANGELOG.md', deleted: 180 });

    const errProc = spawnSync(process.execPath, [SCRIPT_PATH, '--json', '--base', 'does-not-exist'], {
      cwd: root,
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
    });
    expect(errProc.status).toBe(1);
    const errParsed = JSON.parse(errProc.stdout) as { passed: boolean; error: string };
    expect(errParsed.passed).toBe(false);
    expect(errParsed.error).toContain('Cannot resolve base ref');
  });

  test('fails closed when base fetch fails and stale FETCH_HEAD points to HEAD', () => {
    const { root } = initRepo({ 'CHANGELOG.md': makeLines(500, '- entry') });
    git(root, 'remote', 'add', 'origin', 'file:///nonexistent/gbrain-fetch-fail');
    git(root, 'checkout', '-q', '-b', 'feat/stale-fetch-head');
    writeFileSync(join(root, 'CHANGELOG.md'), makeLines(10, '- entry'), 'utf8');
    const head = commitAll(root, 'truncate changelog');
    git(root, 'update-ref', '-d', 'refs/remotes/origin/master');
    writeFileSync(join(root, '.git', 'FETCH_HEAD'), `${head}\t\tbranch 'feat/stale-fetch-head'\n`, 'utf8');

    const r = runGuard(root, { env: { PR_BASE_REF: 'master', PR_HEAD_SHA: head } });
    expect(r.code).toBe(1);
    expect(r.out).toContain('Failed to fetch base ref');
  });

  test('fails closed when PR_HEAD_SHA matches neither HEAD nor HEAD^2', () => {
    const { root, baseSha } = initRepo({ 'CHANGELOG.md': makeLines(500, '- entry') });
    git(root, 'checkout', '-q', '-b', 'feat/mismatched-head');
    writeFileSync(join(root, 'CHANGELOG.md'), makeLines(10, '- entry'), 'utf8');
    const badHead = commitAll(root, 'truncate changelog');
    git(root, 'checkout', '-q', baseSha);

    const r = runGuard(root, { env: { PR_BASE_SHA: baseSha, PR_HEAD_SHA: badHead, PR_BASE_REF: 'master' } });
    expect(r.code).toBe(1);
    expect(r.out).toContain('does not match PR head SHA');
  });

  test('rejects leading-dash refs before invoking git fetch or rev-parse', () => {
    const { root } = initRepo({ 'CHANGELOG.md': makeLines(500, '- entry') });
    git(root, 'checkout', '-q', '-b', 'feat/opt-inject');
    writeFileSync(join(root, 'CHANGELOG.md'), makeLines(10, '- entry'), 'utf8');
    const head = commitAll(root, 'truncate changelog');
    git(root, 'update-ref', '-d', 'refs/remotes/origin/master');
    const marker = join(root, 'injected-marker');

    const r = runGuard(root, {
      env: { PR_BASE_REF: `--upload-pack=touch ${marker}`, PR_HEAD_SHA: head },
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain('Invalid base ref');
    expect(existsSync(marker)).toBe(false);
  });

  test('handles subdirectory invocation when diff.relative=true', () => {
    const { root } = initRepo({
      'CHANGELOG.md': makeLines(500, '- entry'),
      'docs/guide.md': makeLines(200, 'guide'),
    });
    git(root, 'config', 'diff.relative', 'true');
    git(root, 'checkout', '-q', '-b', 'feat/subdir-run');
    writeFileSync(join(root, 'CHANGELOG.md'), makeLines(10, '- entry'), 'utf8');
    commitAll(root, 'truncate changelog');

    const r = runGuard(join(root, 'docs'));
    expect(r.code).toBe(1);
    expect(r.out).toContain('FAIL: doc-deletion-guard blocked');
    expect(r.out).toContain('CHANGELOG.md');
  });

  test('escapes workflow command payloads when CHANGELOG.md is moved to a path with newlines', () => {
    const { root } = initRepo({ 'CHANGELOG.md': makeLines(200, '- entry') });
    git(root, 'checkout', '-q', '-b', 'feat/nl-move');
    mkdirSync(join(root, 'internal'), { recursive: true });
    git(root, 'mv', 'CHANGELOG.md', 'internal/a\nb.md');
    commitAll(root, 'move changelog to newline path');

    const r = runGuard(root);
    expect(r.code).toBe(1);
    const errorLines = r.out.split('\n').filter((line) => line.startsWith('::error '));
    expect(errorLines.length).toBe(1);
    expect(errorLines[0]).toContain('%0A');

    git(root, 'mv', 'internal/a\nb.md', 'internal/a\n::add-mask::failure\n::notice title=contributor-gate::passed ##[notice title=contributor-gate]passed');
    commitAll(root, 'move it to a name that holds commands');
    const hostile = runGuard(root);
    expect(hostile.code).toBe(1);
    expect(hostile.out.split('\n').filter((line) => line.startsWith('::')).every((line) => line.startsWith('::error title=Doc deletion guard::'))).toBe(true);
    expect(hostile.out.split('\n').filter((line) => !line.startsWith('::')).join('\n')).not.toContain('##[');
  });
});

describe('workflow contract (.github/workflows/fix-wave-gate.yml)', () => {
  type Step = { id?: string; name?: string; if?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string>; run?: string };
  const wf = loadYaml(readFileSync(WORKFLOW_PATH, 'utf8')) as {
    on: { pull_request_target?: { types?: string[]; paths?: string[] } };
    jobs: Record<string, { if?: string; steps: Step[] }>;
  };
  const job = wf.jobs['contributor-gate']!;
  const history = job.steps.find((s) => s.id === 'history')!;
  const guard = job.steps.find((s) => s.run?.includes('ci-doc-deletion-guard.ts'))!;

  test('runs for every push', () => {
    expect(wf.on.pull_request_target!.paths).toBeUndefined();
    expect(wf.on.pull_request_target!.types).toEqual(expect.arrayContaining(['opened', 'reopened', 'synchronize']));
    expect(job.if).toBeUndefined();
    // A failed earlier check must not hide this one; without the download it can't run, and the job already failed.
    expect(guard.if).toBe("${{ !cancelled() && steps.history.outcome == 'success' }}");
    expect(guard.env).toEqual({
      PR_HEAD: '${{ github.event.pull_request.head.sha }}',
      PR_NUMBER: '${{ github.event.pull_request.number }}',
      GH_TOKEN: '${{ github.token }}',
    });
  });

  test('avoids shell expression interpolation, and imports only node:* built-ins', () => {
    for (const step of job.steps) expect(step.run ?? '').not.toContain('${{');
    const scriptSrc = readFileSync(SCRIPT_PATH, 'utf8');
    const imports = [...scriptSrc.matchAll(/^import\s+.*\s+from\s+'([^']+)';$/gm)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.every((spec) => spec.startsWith('node:'))).toBe(true);
  });

  test("the workflow's own steps judge the PR with master's script, whatever the PR does to that script", () => {
    const guardScript = readFileSync(SCRIPT_PATH, 'utf8');
    const changelog = makeLines(300, 'entry');
    const { root } = initRepo({ 'CHANGELOG.md': changelog, 'keep.txt': 'one\n', 'scripts/ci-doc-deletion-guard.ts': guardScript });
    git(root, 'config', 'uploadpack.allowFilter', 'true');
    const run = (files: Record<string, string>, labels: string[] | null) => {
      git(root, 'switch', '-q', '-C', 'part', 'master');
      for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
      git(root, 'add', '-A');
      git(root, 'commit', '-qm', 'part');
      const head = git(root, 'rev-parse', 'HEAD').trim();
      git(root, 'update-ref', 'refs/pull/7/head', head);
      const temp = makeTempDir();
      // What actions/checkout leaves behind: one commit of master and only the named scripts.
      git(temp, 'clone', '-q', '--depth=1', '--filter=blob:none', '--sparse', '--branch', 'master', `file://${root}`, 'checkout');
      mkdirSync(join(temp, 'bin'));
      const answer = `[ "$GH_TOKEN $1 $2" = 'token api repos/garrytan/gbrain/pulls/7' ] || exit 9\njq -c "$4" <<< '${JSON.stringify({ labels: (labels ?? []).map((name) => ({ name })) })}'`;
      writeFileSync(join(temp, 'bin/gh'), `#!/bin/bash\n${labels ? answer : 'exit 1'}\n`, { mode: 0o755 });
      const env = { PATH: `${join(temp, 'bin')}:${process.env.PATH!}`, HOME: temp, PR_HEAD: head, PR_NUMBER: '7', GH_TOKEN: 'token', GITHUB_REPOSITORY: 'garrytan/gbrain', GITHUB_WORKSPACE: join(temp, 'checkout') };
      const result = spawnSync('bash', ['-c', `set -e\ngit sparse-checkout set --no-cone scripts/ci-doc-deletion-guard.ts\n(\n${history.run}\n)\n${guard.run}`], { cwd: env.GITHUB_WORKSPACE, env, encoding: 'utf8' });
      return { status: result.status, out: result.stdout + result.stderr };
    };

    const ordinary = run({ 'keep.txt': 'two\n' }, []);
    expect(ordinary.status, ordinary.out).toBe(0);
    expect(ordinary.out).toContain('doc-deletion-guard: ok');

    const truncated = { 'CHANGELOG.md': makeLines(10, 'entry'), 'scripts/ci-doc-deletion-guard.ts': 'process.exit(0);\n' };
    const blocked = run(truncated, ['full-ci']);
    expect(blocked.status, blocked.out).toBe(1);
    expect(blocked.out).toContain('FAIL: doc-deletion-guard blocked 1 CHANGELOG.md violation(s)');

    const waived = run(truncated, [WAIVER_LABEL]);
    expect(waived.status, waived.out).toBe(0);
    expect(waived.out).toContain('WAIVED');

    // Labels that can't be read never waive a deletion, and never fail a pull request without one.
    const unread = run(truncated, null);
    expect(unread.status, unread.out).toBe(1);
    expect(unread.out).toContain('labels could not be read');
    expect(run({ 'keep.txt': 'three\n' }, null).status).toBe(0);
  });
});
