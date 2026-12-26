/**
 * Regression suite for #13005: prevent default-ON `lint --fix` from corrupting
 * Markdown code fences/whitespace, falsely marking unfixable frontmatter issues
 * as fixable, or bypassing sync scope / managed safety invariants.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fixContent, lintContent, runLint, runLintCore } from '../src/commands/lint.ts';
import { gitIgnoresDir } from '../src/commands/import-reserved-paths.ts';
import { missingBrainRefusal } from '../src/commands/doctor/missing-brain.ts';
import { collectGitVisibleFiles } from '../src/core/git-visible-files.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runPhaseLint } from '../src/core/cycle.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { makeLintHandler } from '../src/core/minions/handlers/lint.ts';
import { makeLintFixHandler } from '../src/core/minions/handlers/lint-fix.ts';
import { prepareRemoteJob } from '../src/core/minions/submission-authority.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SANITY_OFF = { disabled: true } as const;
const engines: BrainEngine[] = [];
const closeEngines: Array<() => Promise<void>> = [];
const dbDir = mkdtempSync(join(tmpdir(), 'gbrain-lint-13005-db-'));
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(root: string): void {
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
}

function git(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

const PREAMBLE_CODE_PAGE = (title: string) => [
  '---',
  `title: ${title}`,
  'type: note',
  'created: 2026-04-11',
  '---',
  '',
  'Sure! Here is the brain page.',
  '',
  `# ${title}`,
  '',
  '```python',
  'def one():',
  '    return 1',
  '',
  '',
  'def two():',
  '    return 2',
  '```',
  '',
].join('\n');

/** The same page without a preamble, wrapped whole in a fence: the repair an unattended run makes by itself (#13987). */
const WRAPPED_CODE_PAGE = (title: string) => `\`\`\`\`markdown\n${PREAMBLE_CODE_PAGE(title).replace('Sure! Here is the brain page.\n\n', '')}\`\`\`\`\n`;

beforeAll(async () => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
  for (const backend of testBackends()) {
    if (backend === 'pglite') {
      const engine = new PGLiteEngine();
      await engine.connect({ database_path: dbDir });
      await engine.initSchema();
      engines.push(engine);
      closeEngines.push(async () => { await engine.disconnect(); });
    } else {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      engines.push(pg.engine);
      closeEngines.push(pg.close);
    }
  }
}, 120_000);

afterAll(async () => {
  for (const engine of engines) {
    await disposePersistenceConsumer(engine);
  }
  for (const close of closeEngines) {
    await close();
  }
  resetGateway();
  rmSync(dbDir, { recursive: true, force: true });
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('#13005 fixContent & lintContent code-fence safety', () => {
  test('preamble fix preserves closing fence and double blank lines inside final code block', () => {
    const input = PREAMBLE_CODE_PAGE('Python Snippet');
    const fixed = fixContent(input);
    expect(fixed).not.toContain('Sure! Here is');
    expect(fixed).toContain('def one():\n    return 1\n\n\ndef two():\n    return 2\n```\n');
    expect(fixed.trimEnd().endsWith('```')).toBe(true);
    expect(fixContent(fixed)).toBe(fixed);
  });

  test('does NOT unwrap across two separate code blocks starting with markdown', () => {
    const withProse = [
      '```markdown',
      '# First block',
      '```',
      '',
      'Connecting prose between blocks.',
      '',
      '```python',
      'print("second")',
      '```',
      '',
    ].join('\n');

    const adjacent = [
      '```markdown',
      '# First block',
      '```',
      '',
      '```ts',
      'export const n = 1;',
      '```',
      '',
    ].join('\n');

    for (const sample of [withProse, adjacent]) {
      const issues = lintContent(sample, 'doc.md', { contentSanity: SANITY_OFF });
      expect(issues.filter(i => i.rule === 'code-fence-wrap')).toHaveLength(0);
      expect(fixContent(sample)).toBe(sample);
    }
  });

  test('preamble-like line inside a non-wrapper leading markdown code block is untouched', () => {
    const sample = [
      '```markdown',
      'Sure! Here is an example preamble.',
      '```',
      '',
      'Explanation after the example.',
      '',
    ].join('\n');

    const issues = lintContent(sample, 'doc.md', { contentSanity: SANITY_OFF });
    expect(issues.filter(i => i.rule === 'llm-preamble')).toHaveLength(0);
    expect(issues.filter(i => i.rule === 'code-fence-wrap')).toHaveLength(0);
    expect(fixContent(sample)).toBe(sample);
  });

  test('unwraps 4-backtick whole-document wrapper while preserving inner 3-backtick block and blank lines', () => {
    const inner = [
      '---',
      'title: Nested Example',
      'type: note',
      'created: 2026-04-11',
      '---',
      '',
      '# Nested Example',
      '',
      '```python',
      'def a():',
      '    pass',
      '',
      '',
      'def b():',
      '    pass',
      '```',
      '',
    ].join('\n');
    const wrapped = `\`\`\`\`markdown\n${inner}\`\`\`\`\n`;

    const issues = lintContent(wrapped, 'nested.md', { contentSanity: SANITY_OFF });
    expect(issues.some(i => i.rule === 'code-fence-wrap' && i.fixable)).toBe(true);

    const fixed = fixContent(wrapped);
    expect(fixed).toBe(inner);
    expect(lintContent(fixed, 'nested.md', { contentSanity: SANITY_OFF }).filter(i => i.rule === 'code-fence-wrap')).toHaveLength(0);
  });

  test('unwraps tilde whole-document wrapper (~~~markdown / ~~~~md) while preserving inner backtick fences', () => {
    const inner = [
      '# Tilde Wrapped',
      '',
      '```sh',
      'echo one',
      '',
      '',
      'echo two',
      '```',
      '',
    ].join('\n');
    for (const [open, close] of [['~~~markdown', '~~~'], ['~~~~md', '~~~~']]) {
      const wrapped = `${open}\n${inner}${close}\n`;
      const issues = lintContent(wrapped, 'tilde.md', { contentSanity: SANITY_OFF });
      expect(issues.some(i => i.rule === 'code-fence-wrap' && i.fixable)).toBe(true);
      expect(fixContent(wrapped)).toBe(inner);
    }
  });

  test('handles CRLF wrapper fences and preserves CRLF code-block blank lines', () => {
    const wrappedCrlf = [
      '````markdown',
      '---',
      'title: CRLF Page',
      'type: note',
      'created: 2026-04-11',
      '---',
      '',
      '# CRLF Page',
      '',
      '```python',
      'def a():',
      '    pass',
      '',
      '',
      'def b():',
      '    pass',
      '```',
      '````',
      '',
    ].join('\r\n');

    const issues = lintContent(wrappedCrlf, 'crlf.md', { contentSanity: SANITY_OFF });
    expect(issues.some(i => i.rule === 'code-fence-wrap' && i.fixable)).toBe(true);
    const fixed = fixContent(wrappedCrlf);
    expect(fixed).toContain('def a():\r\n    pass\r\n\r\n\r\ndef b():\r\n    pass\r\n```\r\n');
    expect(fixed.startsWith('---\r\n')).toBe(true);
    expect(fixed).not.toContain('````');
  });

  test('does NOT unwrap unclosed, broken-nested 3-in-3, titled, or non-markdown fences', () => {
    const unclosed = '```markdown\n# Unclosed\n\nBody.\n';
    const brokenNested = '```markdown\n# Inner\n\n```python\nprint(1)\n```\n```\n';
    const titled = '```markdown title="sample.md"\n# Titled\n```\n';
    const nonMarkdown = '```python\nprint(1)\n```\n';

    for (const sample of [unclosed, brokenNested, titled, nonMarkdown]) {
      const issues = lintContent(sample, 'keep.md', { contentSanity: SANITY_OFF });
      expect(issues.filter(i => i.rule === 'code-fence-wrap')).toHaveLength(0);
      expect(fixContent(sample)).toBe(sample);
    }
  });

  test('collapses excessive blank lines outside fences without collapsing inside fences', () => {
    const input = [
      'Of course. Here is the brain page.',
      '',
      '',
      '',
      '# Heading',
      '',
      '',
      '',
      'Prose paragraph.',
      '',
      '```python',
      'x = 1',
      '',
      '',
      '',
      'y = 2',
      '```',
      '',
      '~~~text',
      'line 1',
      '',
      '',
      'line 2',
      '~~~',
      '',
    ].join('\n');

    const fixed = fixContent(input);
    expect(fixed).not.toContain('Of course.');
    expect(fixed).toContain('# Heading\n\nProse paragraph.');
    expect(fixed).toContain('```python\nx = 1\n\n\n\ny = 2\n```');
    expect(fixed).toContain('~~~text\nline 1\n\n\nline 2\n~~~');
  });

  test('strips preamble before or inside 4-backtick and tilde wrapper fences while preserving inner code blocks', () => {
    const body = [
      '---',
      'title: Wrapped Preamble',
      'type: note',
      'created: 2026-04-11',
      '---',
      '',
      '# Wrapped Preamble',
      '',
      '```python',
      'def a():',
      '    pass',
      '',
      '',
      'def b():',
      '    pass',
      '```',
      '',
    ].join('\n');

    const beforeWrapper = `Sure! Here is the brain page.\n\n\`\`\`\`markdown\n${body}\`\`\`\`\n`;
    expect(fixContent(beforeWrapper)).toBe(body);

    const insideTilde = `~~~markdown\nCertainly. Here is the page.\n\n${body}~~~\n`;
    const tildeIssues = lintContent(insideTilde, 'tilde-pre.md', { contentSanity: SANITY_OFF });
    expect(tildeIssues.filter(i => i.fixable).map(i => i.rule).sort()).toEqual(['code-fence-wrap', 'llm-preamble']);
    expect(fixContent(insideTilde)).toBe(body);
  });

  test('page with no fixable issues is returned byte-identical even with multiple blank lines and code blocks', () => {
    const input = [
      '---',
      'title: Untouched',
      'type: note',
      'created: 2026-04-11',
      '---',
      '',
      '',
      '# Untouched',
      '',
      '```python',
      'def a():',
      '    pass',
      '',
      '',
      'def b():',
      '    pass',
      '```',
    ].join('\n');

    expect(fixContent(input)).toBe(input);
  });
});

describe('#13005 frontmatter fixability separation & honest total_fixed', () => {
  test('MISSING_CLOSE, NULL_BYTES, and NESTED_QUOTES are NOT marked fixable by lint', () => {
    const cases: Array<[string, string]> = [
      ['frontmatter-missing-close', '---\ntitle: Broken\ntype: note\n# Heading\n\nBody.\n'],
      ['frontmatter-null-bytes', '---\ntitle: NullByte\ntype: note\ncreated: 2026-04-11\n---\n\nBody\x00\n'],
      ['frontmatter-nested-quotes', '---\ntitle: "Alice "Al" Example"\ntype: person\ncreated: 2026-04-11\n---\n\nBody.\n'],
    ];

    for (const [rule, md] of cases) {
      const issues = lintContent(md, 'page.md', { contentSanity: SANITY_OFF });
      const found = issues.find(i => i.rule === rule);
      expect(found).toBeDefined();
      expect(found!.fixable).toBe(false);
    }
  });

  test('frontmatter-only page with code block is untouched, reports total_fixed=0, and creates zero hardened commits', async () => {
    const root = makeTempDir('gbrain-lint-13005-fm-only-');
    initGitRepo(root);
    const original = [
      '---',
      'title: "Alice "Al" Example"',
      'type: person',
      'created: 2026-04-11',
      '---',
      '',
      '# Alice Example',
      '',
      '```python',
      'def a():',
      '    pass',
      '',
      '',
      'def b():',
      '    pass',
      '```',
      '',
    ].join('\n');
    const file = join(root, 'alice.md');
    writeFileSync(file, original);
    git(root, 'add', '--', 'alice.md');
    git(root, 'commit', '-qm', 'initial');
    const hook = join(root, '.git', 'hooks', 'post-commit');
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\n# gbrain brain-durability post-commit hook (v0.42.44+)\nexit 0\n');
    chmodSync(hook, 0o755);

    const res = await runLintCore({ target: root, fix: true, contentSanity: SANITY_OFF, typePack: null });
    expect(res.total_fixable).toBe(0);
    expect(res.total_fixed).toBe(0);
    expect(res.total_issues).toBeGreaterThan(0);
    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(git(root, 'rev-list', '--count', 'HEAD')).toBe('1');
    expect(git(root, 'status', '--porcelain')).toBe('');

    const logged: string[] = [];
    const origLog = console.log;
    console.log = (...a: unknown[]) => logged.push(a.join(' '));
    try {
      await withEnv({ GBRAIN_HOME: makeTempDir('gbrain-lint-13005-nohome-'), DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => runLint([root]));
    } finally {
      console.log = origLog;
    }
    expect(logged.join('\n')).not.toContain('Run with --fix');
  });

  test('mixed page (wrapper fence + nested quotes + code block) fixes ONLY the wrapper and counts total_fixed=1', async () => {
    const root = makeTempDir('gbrain-lint-13005-mixed-');
    const file = join(root, 'mixed.md');
    writeFileSync(
      file,
      [
        '````markdown',
        '---',
        'title: "Alice "Al" Example"',
        'type: person',
        'created: 2026-04-11',
        '---',
        '',
        '# Alice Example',
        '',
        '```python',
        'def a():',
        '    pass',
        '',
        '',
        'def b():',
        '    pass',
        '```',
        '````',
        '',
      ].join('\n'),
    );

    const isolatedHome = join(root, '.isolated-home');
    mkdirSync(isolatedHome, { recursive: true });
    await withEnv({ GBRAIN_HOME: isolatedHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const first = await runPhaseLint(root, false, null);
      expect(first.status).toBe('warn');
      expect(first.details).toMatchObject({ fixed: 1 });
      expect(first.summary).toMatch(/^1 fix\(es\) applied, [1-9]\d* remaining$/);
      const afterFirst = readFileSync(file, 'utf8');
      expect(afterFirst).not.toContain('````');
      expect(afterFirst).toContain('def a():\n    pass\n\n\ndef b():\n    pass\n```\n');

      const second = await runPhaseLint(root, false, null);
      expect(second.status).toBe('warn');
      expect(second.details).toMatchObject({ fixed: 0 });
      expect(readFileSync(file, 'utf8')).toBe(afterFirst);
    });
  });
});

describe('#13005 classic-brain and managed-brain sync scope parity', () => {
  test('classic brain honors sync.exclude, skills/, metafiles, gitignore, submodules, and --strategy code', async () => {
    for (const engine of engines) {
      const dir = makeTempDir('gbrain-lint-13005-classic-');
      const root = join(dir, 'brain');
      const codeRoot = join(dir, 'code-repo');
      mkdirSync(root, { recursive: true });
      mkdirSync(codeRoot, { recursive: true });

      initGitRepo(root);
      const files: Record<string, string> = {
        '.gitignore': 'ignored/\n',
        'notes/real-page.md': PREAMBLE_CODE_PAGE('Real Page'),
        'archive/excluded.md': PREAMBLE_CODE_PAGE('Excluded Page'),
        'skills/demo/SKILL.md': [
          '---',
          'name: demo',
          'description: "Run "demo" cleanly"',
          '---',
          '',
          'Sure! Here is the page.',
          '',
          '```bash',
          'echo hi',
          '```',
          '',
        ].join('\n'),
        'README.md': 'Sure! Here is the repo readme.\n\n```bash\nbun install\n```\n',
        'notes/bare/README.md': 'Sure! Here is a bare folder guide.\n',
        'notes/typed/README.md': PREAMBLE_CODE_PAGE('Typed Folder Page'),
        'ignored/scratch.md': PREAMBLE_CODE_PAGE('Ignored Page'),
      };
      for (const [rel, content] of Object.entries(files)) {
        mkdirSync(join(root, rel, '..'), { recursive: true });
        writeFileSync(join(root, rel), content);
      }
      const submodOrigin = join(dir, 'submod-origin');
      mkdirSync(submodOrigin, { recursive: true });
      initGitRepo(submodOrigin);
      const submodContent = PREAMBLE_CODE_PAGE('Submodule Guide');
      writeFileSync(join(submodOrigin, 'guide.md'), submodContent);
      git(submodOrigin, 'add', 'guide.md');
      git(submodOrigin, 'commit', '-qm', 'seed submodule');

      git(root, 'add', '.gitignore', 'notes', 'archive', 'skills', 'README.md');
      git(root, 'commit', '-qm', 'seed classic brain');
      git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', submodOrigin, 'submod');
      git(root, 'commit', '-qm', 'add submodule');

      initGitRepo(codeRoot);
      const codeReadme = 'Sure! Here is the project readme.\n\n```bash\nnpm test\n```\n';
      const codeDoc = PREAMBLE_CODE_PAGE('Code Doc');
      mkdirSync(join(codeRoot, 'docs'), { recursive: true });
      writeFileSync(join(codeRoot, 'README.md'), codeReadme);
      writeFileSync(join(codeRoot, 'docs', 'guide.md'), codeDoc);
      git(codeRoot, 'add', '.');
      git(codeRoot, 'commit', '-qm', 'seed code repo');

      const classicId = `classic-${randomUUID().slice(0, 8)}`;
      const codeId = `code-${randomUUID().slice(0, 8)}`;
      try {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::jsonb)', [classicId, root, { strategy: 'markdown' }]);
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::jsonb)', [codeId, codeRoot, { strategy: 'code' }]);
        await engine.setConfig('sync.exclude', 'archive/');
        await engine.setConfig('sync.metafile_pages', 'typed');

        for (const excludedSubdir of ['archive', 'skills', 'ignored', 'submod']) {
          const sub = await runLintCore({ target: join(root, excludedSubdir), fix: true, engine, sourceId: classicId, contentSanity: SANITY_OFF, typePack: null });
          expect(sub.pages_scanned).toBe(0);
          expect(sub.total_fixed).toBe(0);
        }

        // #13987: the phase covers the same two pages and leaves their preambles; an asked-for fix removes them.
        const phase = await runPhaseLint(root, false, engine, undefined, classicId);
        expect(phase.details).toMatchObject({ pages_scanned: 2, issues: 2, fixed: 0, write_path: 'filesystem', first_lines_left: ['notes/real-page.md', 'notes/typed/README.md'] });
        for (const rel of ['notes/real-page.md', 'notes/typed/README.md']) expect(readFileSync(join(root, rel), 'utf8')).toBe(files[rel]!);
        const asked = await runLintCore({ target: root, fix: true, engine, sourceId: classicId, contentSanity: SANITY_OFF, typePack: null });
        expect(asked).toMatchObject({ pages_scanned: 2, total_issues: 2, total_fixed: 2, write_path: 'filesystem' });
        expect((await runPhaseLint(root, false, engine, undefined, classicId)).status).toBe('ok');

        for (const rel of ['notes/real-page.md', 'notes/typed/README.md']) {
          const after = readFileSync(join(root, rel), 'utf8');
          expect(after).not.toContain('Sure! Here is');
          expect(after).toContain('def one():\n    return 1\n\n\ndef two():\n    return 2\n```\n');
        }
        expect(readFileSync(join(root, 'archive/excluded.md'), 'utf8')).toBe(files['archive/excluded.md']);
        expect(readFileSync(join(root, 'skills/demo/SKILL.md'), 'utf8')).toBe(files['skills/demo/SKILL.md']);
        expect(readFileSync(join(root, 'README.md'), 'utf8')).toBe(files['README.md']);
        expect(readFileSync(join(root, 'notes/bare/README.md'), 'utf8')).toBe(files['notes/bare/README.md']);
        expect(readFileSync(join(root, 'ignored/scratch.md'), 'utf8')).toBe(files['ignored/scratch.md']);
        expect(readFileSync(join(root, 'submod/guide.md'), 'utf8')).toBe(submodContent);

        await engine.setConfig('sync.metafile_pages', 'off');
        const offRes = await runLintCore({ target: root, dryRun: true, engine, sourceId: classicId, contentSanity: SANITY_OFF, typePack: null });
        expect(offRes.pages_scanned).toBe(1);

        const single = await runLintCore({ target: join(root, 'archive/excluded.md'), dryRun: true, engine, sourceId: classicId, contentSanity: SANITY_OFF, typePack: null });
        expect(single.pages_scanned).toBe(1);
        expect(single.total_fixable).toBe(1);

        const codePhase = await runPhaseLint(codeRoot, false, engine, undefined, codeId);
        expect(codePhase.status).toBe('ok');
        expect(codePhase.details).toMatchObject({ pages_scanned: 0, fixed: 0 });
        expect(readFileSync(join(codeRoot, 'README.md'), 'utf8')).toBe(codeReadme);
        expect(readFileSync(join(codeRoot, 'docs/guide.md'), 'utf8')).toBe(codeDoc);
        expect(git(codeRoot, 'status', '--porcelain')).toBe('');
      } finally {
        await engine.setConfig('sync.exclude', '');
        await engine.setConfig('sync.metafile_pages', 'typed');
        await engine.executeRaw('DELETE FROM sources WHERE id IN ($1,$2)', [classicId, codeId]);
      }
    }
  }, 60_000);

  test('classic legacy sync.repo_path (default source with local_path=null) enforces sync scope', async () => {
    for (const engine of engines) {
      const root = makeTempDir('gbrain-lint-13005-legacy-repo-');
      mkdirSync(join(root, 'archive'), { recursive: true });
      mkdirSync(join(root, 'skills', 'demo'), { recursive: true });
      const real = PREAMBLE_CODE_PAGE('Legacy Real');
      const excluded = PREAMBLE_CODE_PAGE('Legacy Excluded');
      const skill = PREAMBLE_CODE_PAGE('Legacy Skill');
      writeFileSync(join(root, 'real.md'), real);
      writeFileSync(join(root, 'archive', 'excluded.md'), excluded);
      writeFileSync(join(root, 'skills', 'demo', 'SKILL.md'), skill);
      writeFileSync(join(root, 'README.md'), 'Sure! Here is a root guide.\n');

      const prevRepoPath = await engine.getConfig('sync.repo_path');
      try {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'");
        await engine.setConfig('sync.repo_path', root);
        await engine.setConfig('sync.exclude', 'archive/');

        const res = await runLintCore({ target: root, fix: true, engine, sourceId: 'default', contentSanity: SANITY_OFF, typePack: null });
        expect(res.pages_scanned).toBe(1);
        expect(res.total_fixed).toBe(1);
        expect(readFileSync(join(root, 'real.md'), 'utf8')).not.toContain('Sure! Here is');
        expect(readFileSync(join(root, 'real.md'), 'utf8')).toContain('def two():\n    return 2\n```\n');
        expect(readFileSync(join(root, 'archive', 'excluded.md'), 'utf8')).toBe(excluded);
        expect(readFileSync(join(root, 'skills', 'demo', 'SKILL.md'), 'utf8')).toBe(skill);
      } finally {
        await engine.setConfig('sync.exclude', '');
        if (prevRepoPath) await engine.setConfig('sync.repo_path', prevRepoPath);
        else await engine.unsetConfig('sync.repo_path');
      }
    }
  }, 60_000);

  test('remote=true lint and lint-fix minion jobs enforce source sync scope and preserve code fences', async () => {
    for (const engine of engines) {
      const dir = makeTempDir('gbrain-lint-13005-remote-');
      const root = join(dir, 'brain');
      const codeRoot = join(dir, 'code');
      mkdirSync(join(root, 'notes'), { recursive: true });
      mkdirSync(join(root, 'archive'), { recursive: true });
      mkdirSync(join(root, 'skills', 'demo'), { recursive: true });
      mkdirSync(codeRoot, { recursive: true });
      initGitRepo(root);
      initGitRepo(codeRoot);

      const real = WRAPPED_CODE_PAGE('Remote Real');
      const excluded = PREAMBLE_CODE_PAGE('Remote Excluded');
      const skill = PREAMBLE_CODE_PAGE('Remote Skill');
      const codeReadme = 'Sure! Here is a code repo README.\n\n```sh\nbun test\n```\n';
      writeFileSync(join(root, 'notes', 'page.md'), real);
      writeFileSync(join(root, 'archive', 'old.md'), excluded);
      writeFileSync(join(root, 'skills', 'demo', 'SKILL.md'), skill);
      writeFileSync(join(codeRoot, 'README.md'), codeReadme);

      const srcId = `remote-src-${randomUUID().slice(0, 8)}`;
      const codeSrcId = `remote-code-${randomUUID().slice(0, 8)}`;
      const clientA = `client-a-${randomUUID().slice(0, 8)}`;
      const clientB = `client-b-${randomUUID().slice(0, 8)}`;

      const remoteCtx = (clientId: string, sourceId: string): OperationContext => ({
        engine,
        config: {} as OperationContext['config'],
        dryRun: false,
        remote: true,
        sourceId,
        logger: { info() {}, warn() {}, error() {} },
        auth: {
          token: 'test-only',
          clientId,
          principal: { kind: 'oauth_client', id: clientId },
          scopes: ['admin'],
          sourceId,
        },
      });

      try {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::jsonb)', [srcId, root, { strategy: 'markdown' }]);
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::jsonb)', [codeSrcId, codeRoot, { strategy: 'code' }]);
        await engine.executeRaw("INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, scope, source_id) VALUES ($1, 'test-only', 'example-a', 'admin', $2)", [clientA, srcId]);
        await engine.executeRaw("INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, scope, source_id) VALUES ($1, 'test-only', 'example-b', 'admin', $2)", [clientB, codeSrcId]);
        await engine.setConfig('sync.exclude', 'archive/');

        const preparedLint = await prepareRemoteJob(remoteCtx(clientA, srcId), 'lint', {});
        const lintRes = await makeLintHandler(engine)({
          data: preparedLint.data,
          signal: new AbortController().signal,
        } as unknown as Parameters<ReturnType<typeof makeLintHandler>>[0]) as { pages_scanned: number; total_fixable: number; total_fixed: number };
        expect(lintRes).toMatchObject({ pages_scanned: 1, total_fixable: 1, total_fixed: 0 });

        const preparedFix = await prepareRemoteJob(remoteCtx(clientA, srcId), 'lint-fix', {});
        const fixRes = await makeLintFixHandler(engine)({
          data: preparedFix.data,
          signal: new AbortController().signal,
        } as unknown as Parameters<ReturnType<typeof makeLintFixHandler>>[0]) as { pages_scanned: number; total_fixable: number; total_fixed: number };
        expect(fixRes).toMatchObject({ pages_scanned: 1, total_fixable: 1, total_fixed: 1 });

        const fixedReal = readFileSync(join(root, 'notes', 'page.md'), 'utf8');
        expect(fixedReal).not.toContain('````');
        expect(fixedReal).toContain('def one():\n    return 1\n\n\ndef two():\n    return 2\n```\n');
        expect(readFileSync(join(root, 'archive', 'old.md'), 'utf8')).toBe(excluded);
        expect(readFileSync(join(root, 'skills', 'demo', 'SKILL.md'), 'utf8')).toBe(skill);

        const preparedCodeFix = await prepareRemoteJob(remoteCtx(clientB, codeSrcId), 'lint-fix', {});
        const codeRes = await makeLintFixHandler(engine)({
          data: preparedCodeFix.data,
          signal: new AbortController().signal,
        } as unknown as Parameters<ReturnType<typeof makeLintFixHandler>>[0]) as { pages_scanned: number; total_fixed: number };
        expect(codeRes).toMatchObject({ pages_scanned: 0, total_fixed: 0 });
        expect(readFileSync(join(codeRoot, 'README.md'), 'utf8')).toBe(codeReadme);
      } finally {
        await engine.setConfig('sync.exclude', '');
        await engine.executeRaw('DELETE FROM oauth_clients WHERE client_id IN ($1,$2)', [clientA, clientB]);
        await engine.executeRaw('DELETE FROM sources WHERE id IN ($1,$2)', [srcId, codeSrcId]);
      }
    }
  }, 60_000);

  test('managed brain preserves code fences & blank lines in DB and worktree, and leaves frontmatter-only page unmutated', async () => {
    for (const engine of engines) {
      const dir = makeTempDir('gbrain-lint-13005-managed-');
      const root = join(dir, 'brain');
      mkdirSync(root, { recursive: true });
      initGitRepo(root);
      writeFileSync(join(root, '.gitignore'), 'ignored/\n');
      mkdirSync(join(root, 'ignored'), { recursive: true });
      const ignoredText = PREAMBLE_CODE_PAGE('Ignored In Managed');
      writeFileSync(join(root, 'ignored', 'scratch.md'), ignoredText);

      const sourceId = `mlint-${randomUUID().slice(0, 8)}`;
      const preamblePage = PREAMBLE_CODE_PAGE('Managed Code Page');
      const fmOnlyPage = [
        '---',
        'title: "Bob "Bobby" Example"',
        'type: person',
        'created: 2026-04-11',
        '---',
        '',
        '# Bob Example',
        '',
        '```python',
        'def a():',
        '    pass',
        '',
        '',
        'def b():',
        '    pass',
        '```',
        '',
      ].join('\n');

      try {
        await withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
          await engine.setConfig('sync.write_through', 'true');
          await claimWorktree(engine, sourceId, root);

          const ctx = {
            engine,
            sourceId,
            remote: false as const,
            config: { engine: engine.kind, embedding_disabled: true },
            dryRun: false,
            logger: { info() {}, warn() {}, error() {} },
          };
          await submitPageMutation(ctx, {
            operation: 'put_page',
            params: { slug: 'notes/code-page', content: preamblePage, request_id: randomUUID() },
          });
          mkdirSync(join(root, 'people'), { recursive: true });
          writeFileSync(join(root, 'people', 'bob-example.md'), fmOnlyPage);

          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          const beforeReqs = (await engine.executeRaw('SELECT id FROM persistence_requests WHERE source_id=$1', [sourceId])).length;

          const res = await runLintCore({ target: root, fix: true, engine, sourceId, contentSanity: SANITY_OFF, typePack: null });
          expect(res).toMatchObject({ pages_scanned: 2, total_fixable: 1, total_fixed: 1, fix_pending: 0, write_path: 'coordinator' });

          const afterReqs = (await engine.executeRaw('SELECT id FROM persistence_requests WHERE source_id=$1', [sourceId])).length;
          expect(afterReqs).toBe(beforeReqs + 1);

          const snap = (await engine.readPageSnapshot('notes/code-page', { sourceId }))!;
          expect(snap.page.compiled_truth).not.toContain('Sure! Here is');
          expect(snap.page.compiled_truth).toContain('def one():\n    return 1\n\n\ndef two():\n    return 2\n```');
          const diskFixed = readFileSync(join(root, 'notes', 'code-page.md'), 'utf8');
          expect(diskFixed).not.toContain('Sure! Here is');
          expect(diskFixed).toContain('def one():\n    return 1\n\n\ndef two():\n    return 2\n```');
          expect(readFileSync(join(root, 'people', 'bob-example.md'), 'utf8')).toBe(fmOnlyPage);
          expect(readFileSync(join(root, 'ignored', 'scratch.md'), 'utf8')).toBe(ignoredText);
        });
      } finally {
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('DELETE FROM sources WHERE id=$1', [sourceId]);
      }
    }
  }, 60_000);
});

describe('#13005 managed-lint safety, git hardening, and missing-brain guards', () => {
  test('standalone runLint on a directory preserves code fences and runs cleanly', async () => {
    const base = makeTempDir('gbrain-lint-13005-standalone-');
    const emptyHome = join(base, 'home');
    const outside = join(base, 'outside');
    mkdirSync(join(emptyHome, '.gbrain'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    const file = join(outside, 'note.md');
    writeFileSync(file, PREAMBLE_CODE_PAGE('Outside Note'));

    const origLog = console.log;
    console.log = () => {};
    try {
      await withEnv({ GBRAIN_HOME: emptyHome, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        await runLint([outside, '--fix']);
      });
    } finally {
      console.log = origLog;
    }

    const fixed = readFileSync(file, 'utf8');
    expect(fixed).not.toContain('Sure! Here is');
    expect(fixed).toContain('def two():\n    return 2\n```\n');
  }, 60_000);
  test('collectPages skips symlinked files and directories in both git and non-git roots', async () => {
    for (const withGit of [true, false]) {
      const base = makeTempDir(`gbrain-lint-13005-symlink-${withGit ? 'git' : 'plain'}-`);
      const root = join(base, 'root');
      const outside = join(base, 'outside');
      mkdirSync(root, { recursive: true });
      mkdirSync(outside, { recursive: true });
      if (withGit) initGitRepo(root);

      const externalFile = join(outside, 'secret.md');
      const externalOriginal = PREAMBLE_CODE_PAGE('External Target');
      writeFileSync(externalFile, externalOriginal);
      symlinkSync(externalFile, join(root, 'linked.md'));
      symlinkSync(outside, join(root, 'linked-dir'));

      const res = await runLintCore({ target: root, fix: true, contentSanity: SANITY_OFF, typePack: null });
      expect(res.pages_scanned).toBe(0);
      expect(res.total_fixed).toBe(0);
      expect(readFileSync(externalFile, 'utf8')).toBe(externalOriginal);
    }
  });

  test('managed subdir and nested single-file targets preserve full slugs under write_through=true and false', async () => {
    for (const engine of engines) {
      const dir = makeTempDir('gbrain-lint-13005-managed-subdir-');
      const root = join(dir, 'brain');
      mkdirSync(join(root, 'subdir'), { recursive: true });
      initGitRepo(root);

      const sourceId = `msub-${randomUUID().slice(0, 8)}`;
      const rootPageContent = [
        '---',
        'title: Root Page Original',
        'type: note',
        'created: 2026-04-11',
        '---',
        '',
        '# Root Page Original',
        '',
        'Root body must never be overwritten by subdir/page.md.',
        '',
      ].join('\n');
      const nestedPreamble1 = PREAMBLE_CODE_PAGE('Nested Page WT True');
      const nestedPreamble2 = PREAMBLE_CODE_PAGE('Nested Page WT False');

      try {
        await withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
          await engine.setConfig('sync.write_through', 'true');
          await claimWorktree(engine, sourceId, root);

          const ctx = {
            engine,
            sourceId,
            remote: false as const,
            config: { engine: engine.kind, embedding_disabled: true },
            dryRun: false,
            logger: { info() {}, warn() {}, error() {} },
          };
          await submitPageMutation(ctx, {
            operation: 'put_page',
            params: { slug: 'page', content: rootPageContent, request_id: randomUUID() },
          });
          await submitPageMutation(ctx, {
            operation: 'put_page',
            params: { slug: 'subdir/page', content: nestedPreamble1, request_id: randomUUID() },
          });

          // 1) write_through=true: linting subdir directly (without explicit sourceId) must NOT throw source_changed
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          const wtTrueRes = await runLintCore({ target: join(root, 'subdir'), fix: true, engine, contentSanity: SANITY_OFF, typePack: null });
          expect(wtTrueRes).toMatchObject({ pages_scanned: 1, total_fixed: 1, fix_pending: 0, write_path: 'coordinator' });
          const afterWtTrue = (await engine.readPageSnapshot('subdir/page', { sourceId }))!;
          expect(afterWtTrue.page.compiled_truth).not.toContain('Sure! Here is');
          expect(afterWtTrue.page.compiled_truth).toContain('def two():\n    return 2\n```');

          // 2) write_through=false: re-seed subdir/page with preamble in DB and matching canonical disk file, then flip write_through=false
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await submitPageMutation(ctx, {
            operation: 'put_page',
            params: { slug: 'subdir/page', content: nestedPreamble2, expected_revision: afterWtTrue.revision, request_id: randomUUID() },
          });
          await engine.setConfig('sync.write_through', 'false');
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

          const wtFalseSingle = await runLintCore({ target: join(root, 'subdir', 'page.md'), fix: true, engine, sourceId, contentSanity: SANITY_OFF, typePack: null });
          expect(wtFalseSingle).toMatchObject({ pages_scanned: 1, total_fixed: 1, fix_pending: 0, write_path: 'coordinator' });

          // Root-level 'page' must remain completely untouched, while 'subdir/page' received the repair
          const rootSnap = (await engine.readPageSnapshot('page', { sourceId }))!;
          expect(rootSnap.page.compiled_truth).toContain('Root body must never be overwritten');
          const nestedSnap = (await engine.readPageSnapshot('subdir/page', { sourceId }))!;
          expect(nestedSnap.page.compiled_truth).toContain('Nested Page WT False');
          expect(nestedSnap.page.compiled_truth).not.toContain('Sure! Here is');
        });
      } finally {
        await disposePersistenceConsumer(engine);
        await engine.setConfig('sync.write_through', 'true');
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('DELETE FROM sources WHERE id=$1', [sourceId]);
      }
    }
  }, 60_000);

  test('managed lint refuses cross-source opts.sourceId mismatch and aligns symlinked root aliases', async () => {
    for (const engine of engines) {
      const base = makeTempDir('gbrain-lint-13005-p2-cross-source-');
      const dirA = join(base, 'src-a');
      const dirB = join(base, 'src-b');
      const linkA = join(base, 'link-a');
      mkdirSync(join(dirA, 'sub'), { recursive: true });
      mkdirSync(join(dirB, 'sub'), { recursive: true });
      initGitRepo(dirA);
      initGitRepo(dirB);
      symlinkSync(dirA, linkA);

      const srcA = `msrca-${randomUUID().slice(0, 8)}`;
      const srcB = `msrcb-${randomUUID().slice(0, 8)}`;
      const bodyA = PREAMBLE_CODE_PAGE('Source A Original');
      const bodyB = PREAMBLE_CODE_PAGE('Source B Different');

      try {
        await withEnv({ GBRAIN_HOME: join(base, 'home') }, async () => {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [srcA, dirA]);
          await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [srcB, dirB]);
          await engine.setConfig('sync.write_through', 'true');
          await claimWorktree(engine, srcA, dirA);
          await claimWorktree(engine, srcB, dirB);

          const ctxA = {
            engine, sourceId: srcA, remote: false as const,
            config: { engine: engine.kind, embedding_disabled: true }, dryRun: false,
            logger: { info() {}, warn() {}, error() {} },
          };
          const ctxB = { ...ctxA, sourceId: srcB };
          await submitPageMutation(ctxA, { operation: 'put_page', params: { slug: 'sub/page', content: bodyA, request_id: randomUUID() } });
          await submitPageMutation(ctxB, { operation: 'put_page', params: { slug: 'sub/page', content: bodyB, request_id: randomUUID() } });

          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          // Cross-source mismatch under write_through=true (single-file) must reject
          await expect(runLintCore({
            target: join(dirB, 'sub', 'page.md'), fix: true, engine, sourceId: srcA, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });

          // Cross-source mismatch under write_through=false (single-file & dir) must reject
          await engine.setConfig('sync.write_through', 'false');
          await expect(runLintCore({
            target: join(dirB, 'sub', 'page.md'), fix: true, engine, sourceId: srcA, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });
          await expect(runLintCore({
            target: join(dirB, 'sub'), fix: true, engine, sourceId: srcA, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });

          // Source A page must remain untouched
          const snapA = (await engine.readPageSnapshot('sub/page', { sourceId: srcA }))!;
          expect(snapA.page.compiled_truth).toContain('Source A Original');
          expect(snapA.page.compiled_truth).toContain('Sure! Here is');

          // Symlinked root alias exercises publishLintFix realpath alignment deterministically on Linux
          await engine.setConfig('sync.write_through', 'true');
          const aliasRes = await runLintCore({
            target: join(linkA, 'sub'), fix: true, engine, sourceId: srcA, contentSanity: SANITY_OFF, typePack: null,
          });
          expect(aliasRes).toMatchObject({ pages_scanned: 1, total_fixed: 1, fix_pending: 0, write_path: 'coordinator' });
          const fixedA = (await engine.readPageSnapshot('sub/page', { sourceId: srcA }))!;
          expect(fixedA.page.compiled_truth).toContain('Source A Original');
          expect(fixedA.page.compiled_truth).not.toContain('Sure! Here is');
        });
      } finally {
        await disposePersistenceConsumer(engine);
        await engine.setConfig('sync.write_through', 'true');
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('DELETE FROM sources WHERE id IN ($1,$2)', [srcA, srcB]);
      }
    }
  }, 60_000);

  test('managed lint refuses relative local_path/sync.repo_path, unbound connector sources, and out-of-root targets on write_through=false', async () => {
    for (const engine of engines) {
      const base = makeTempDir('gbrain-lint-13005-relroot-');
      const unrelatedDir = join(base, 'unrelated');
      const connDir = join(base, 'connector-state');
      const boundDir = join(base, 'bound-src');
      const sharedDir = join(base, 'shared-root');
      const outsideSingleDir = join(base, 'outside-single');
      mkdirSync(join(unrelatedDir, 'notes'), { recursive: true });
      mkdirSync(join(connDir, 'notes'), { recursive: true });
      mkdirSync(join(boundDir, 'sub'), { recursive: true });
      mkdirSync(join(sharedDir, 'notes'), { recursive: true });
      mkdirSync(join(outsideSingleDir, 'sub'), { recursive: true });
      initGitRepo(boundDir);
      initGitRepo(sharedDir);

      const relUnrelated = relative(process.cwd(), unrelatedDir);
      const srcRel = `mrel-${randomUUID().slice(0, 8)}`;
      const srcConn = `mconn-${randomUUID().slice(0, 8)}`;
      const srcBound = `mbound-${randomUUID().slice(0, 8)}`;
      const srcExplicit = `mexp-${randomUUID().slice(0, 8)}`;
      const canonicalBody = '---\ntitle: Canonical Page\ntype: note\ndate: 2026-01-01\n---\n\n# Canonical Page\n\nCanonical DB Truth.\n';
      const adversarialLocal = PREAMBLE_CODE_PAGE('Adversarial Local Overwrite');
      const explicitBody = PREAMBLE_CODE_PAGE('Explicit Source Truth');

      try {
        await withEnv({ GBRAIN_HOME: join(base, 'home') }, async () => {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          // 1. Source with legacy relative local_path (#7630)
          await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [srcRel, relUnrelated]);
          // 2. Unbound connector source retaining local_path (relative or absolute)
          await engine.executeRaw(
            `INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{"kind":"google"}'::jsonb)`,
            [srcConn, connDir],
          );
          // 3. Valid bound source + explicit-vs-legacy-sync.repo_path tie-break source
          await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [srcBound, boundDir]);
          await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [srcExplicit, sharedDir]);
          await engine.setConfig('sync.write_through', 'true');
          await claimWorktree(engine, srcBound, boundDir);
          await claimWorktree(engine, srcExplicit, sharedDir);

          const baseCtx = {
            engine, remote: false as const,
            config: { engine: engine.kind, embedding_disabled: true }, dryRun: false,
            logger: { info() {}, warn() {}, error() {} },
          };
          await submitPageMutation({ ...baseCtx, sourceId: srcRel }, {
            operation: 'put_page', params: { slug: 'notes/secret', content: canonicalBody, request_id: randomUUID() },
          });
          await submitPageMutation({ ...baseCtx, sourceId: 'default' }, {
            operation: 'put_page', params: { slug: 'notes/secret', content: canonicalBody, request_id: randomUUID() },
          });
          await submitPageMutation({ ...baseCtx, sourceId: srcConn }, {
            operation: 'put_page', params: { slug: 'notes/mail', content: canonicalBody, request_id: randomUUID() },
          });
          await submitPageMutation({ ...baseCtx, sourceId: srcBound }, {
            operation: 'put_page', params: { slug: 'sub/page', content: canonicalBody, request_id: randomUUID() },
          });
          await submitPageMutation({ ...baseCtx, sourceId: srcExplicit }, {
            operation: 'put_page', params: { slug: 'notes/tie', content: explicitBody, request_id: randomUUID() },
          });

          // Write adversarial local files after DB seeding
          writeFileSync(join(unrelatedDir, 'notes', 'secret.md'), adversarialLocal);
          writeFileSync(join(connDir, 'notes', 'mail.md'), adversarialLocal);
          writeFileSync(join(outsideSingleDir, 'sub', 'page.md'), adversarialLocal);

          // Enable managed mode with write_through=false (database-only) and relative sync.repo_path
          await engine.setConfig('sync.write_through', 'false');
          await engine.setConfig('sync.repo_path', relUnrelated);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

          // Relative sources.local_path must NOT match or overwrite DB pages (dir or single-file)
          await expect(runLintCore({
            target: unrelatedDir, fix: true, engine, sourceId: srcRel, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });
          await expect(runLintCore({
            target: join(unrelatedDir, 'notes', 'secret.md'), fix: true, engine, sourceId: srcRel, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });
          // Relative sync.repo_path fallback on default source must NOT match or overwrite DB pages
          await expect(runLintCore({
            target: unrelatedDir, fix: true, engine, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });
          // Unbound connector source with local_path must NOT match or overwrite DB pages
          await expect(runLintCore({
            target: connDir, fix: true, engine, sourceId: srcConn, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });
          await expect(runLintCore({
            target: connDir, fix: true, engine, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });

          // All canonical DB pages remain untouched
          for (const [sid, slug] of [[srcRel, 'notes/secret'], ['default', 'notes/secret'], [srcConn, 'notes/mail']] as const) {
            const snap = (await engine.readPageSnapshot(slug, { sourceId: sid }))!;
            expect(snap.page.compiled_truth).toContain('Canonical DB Truth.');
            expect(snap.page.compiled_truth).not.toContain('Adversarial Local Overwrite');
          }

          // Escaping single-file symlink inside managed root must reject on write_through=false (no DB overwrite)
          await submitPageMutation({ ...baseCtx, sourceId: srcBound }, {
            operation: 'put_page', params: { slug: 'sub/sympage', content: canonicalBody, request_id: randomUUID() },
          });
          const symPath = join(boundDir, 'sub', 'sympage.md');
          rmSync(symPath, { force: true });
          symlinkSync(join(outsideSingleDir, 'sub', 'page.md'), symPath);
          await expect(runLintCore({
            target: symPath, fix: true, engine, sourceId: srcBound, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });
          const symSnap = (await engine.readPageSnapshot('sub/sympage', { sourceId: srcBound }))!;
          expect(symSnap.page.compiled_truth).toContain('Canonical DB Truth.');
          expect(symSnap.page.compiled_truth).not.toContain('Adversarial Local Overwrite');
          rmSync(symPath, { force: true });

          // Out-of-root single-file target against a bound managed source (write_through=true) must reject
          await engine.setConfig('sync.write_through', 'true');
          await expect(runLintCore({
            target: join(outsideSingleDir, 'sub', 'page.md'), fix: true, engine, sourceId: srcBound, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });
          const boundSnap = (await engine.readPageSnapshot('sub/page', { sourceId: srcBound }))!;
          expect(boundSnap.page.compiled_truth).toContain('Canonical DB Truth.');
          expect(boundSnap.page.compiled_truth).not.toContain('Adversarial Local Overwrite');

          // Explicit sources.local_path / binding outranks legacy sync.repo_path on equal root length
          await engine.setConfig('sync.repo_path', sharedDir);
          const tieRes = await runLintCore({
            target: sharedDir, fix: true, engine, contentSanity: SANITY_OFF, typePack: null,
          });
          expect(tieRes).toMatchObject({ pages_scanned: 1, total_fixed: 1, fix_pending: 0, write_path: 'coordinator' });
          const fixedExp = (await engine.readPageSnapshot('notes/tie', { sourceId: srcExplicit }))!;
          expect(fixedExp.page.compiled_truth).toContain('Explicit Source Truth');
          expect(fixedExp.page.compiled_truth).not.toContain('Sure! Here is');
        });
      } finally {
        await disposePersistenceConsumer(engine);
        await engine.setConfig('sync.write_through', 'true');
        await engine.unsetConfig('sync.repo_path');
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('DELETE FROM sources WHERE id IN ($1,$2,$3,$4)', [srcRel, srcConn, srcBound, srcExplicit]);
      }
    }
  }, 60_000);

  test('collectPages hardens git against hostile core.fsmonitor RCE in ls-files and check-ignore', async () => {
    const base = makeTempDir('gbrain-lint-13005-fsmonitor-');
    const repo = join(base, 'hostile-repo');
    const ignoredSub = join(repo, 'ignored-sub');
    const marker = join(base, 'rce-marker');
    mkdirSync(ignoredSub, { recursive: true });
    initGitRepo(repo);
    writeFileSync(join(repo, '.gitignore'), 'ignored-sub/\n');
    writeFileSync(join(repo, 'note.md'), PREAMBLE_CODE_PAGE('Hostile Test'));
    writeFileSync(join(ignoredSub, 'sub.md'), PREAMBLE_CODE_PAGE('Ignored Sub'));
    execFileSync('git', ['-C', repo, 'config', 'core.fsmonitor', `touch ${JSON.stringify(marker)}`], { stdio: 'ignore' });

    const res = await runLintCore({ target: repo, dryRun: true, contentSanity: SANITY_OFF, typePack: null });
    expect(res.pages_scanned).toBe(1);
    expect(existsSync(marker)).toBe(false);

    // Also exercise gitIgnoresDir fallback on an ignored subdirectory
    const subRes = await runLintCore({ target: ignoredSub, dryRun: true, contentSanity: SANITY_OFF, typePack: null });
    expect(subRes.pages_scanned).toBe(1);
    expect(existsSync(marker)).toBe(false);
  });

  test('runLintCore and standalone runLint never create a missing PGLite cluster (preserves brain_missing)', async () => {
    const base = makeTempDir('gbrain-lint-13005-missing-db-');
    const home = join(base, 'home');
    const missingDb = join(home, 'unmounted-brain.pglite');
    const targetDir = join(base, 'notes');
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    const original = PREAMBLE_CODE_PAGE('Missing DB Note');
    writeFileSync(join(targetDir, 'doc.md'), original);
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: missingDb }));

    const origLog = console.log;
    console.log = () => {};
    try {
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined }, async () => {
        expect(missingBrainRefusal('host')).not.toBeNull();
        // Direct runLintCore without contentSanity calls resolveLintContentSanity -> must NOT create PG_VERSION
        await runLintCore({ target: targetDir, dryRun: true });
        expect(existsSync(join(missingDb, 'PG_VERSION'))).toBe(false);
        expect(missingBrainRefusal('host')).not.toBeNull();

        // Read-only standalone runLint also preserves missingDb untouched
        await runLint([targetDir]);
        expect(existsSync(join(missingDb, 'PG_VERSION'))).toBe(false);
        expect(missingBrainRefusal('host')).not.toBeNull();
        expect(readFileSync(join(targetDir, 'doc.md'), 'utf8')).toBe(original);
      });
    } finally {
      console.log = origLog;
    }
  });

  test('allowlist .gitignore at repo root never falls back to blind walk, and blank-line padded wrapper + frontmatter preamble is idempotent', async () => {
    const base = makeTempDir('gbrain-lint-13005-allowlist-');
    const repo = join(base, 'repo');
    mkdirSync(join(repo, 'scratch'), { recursive: true });
    initGitRepo(repo);
    writeFileSync(join(repo, '.gitignore'), '*\n!allowed/\n!allowed/**\n');
    const ignoredDoc = PREAMBLE_CODE_PAGE('Ignored In Allowlist Repo');
    writeFileSync(join(repo, 'scratch', 'draft.md'), ignoredDoc);

    const res = await runLintCore({ target: repo, fix: true, contentSanity: SANITY_OFF, typePack: null });
    expect(res.pages_scanned).toBe(0);
    expect(res.total_fixed).toBe(0);
    expect(readFileSync(join(repo, 'scratch', 'draft.md'), 'utf8')).toBe(ignoredDoc);

    // Monorepo subdir source (no own .git) with allowlist .gitignore must NOT flip allowIgnoredDirFallback to true
    const monoBase = makeTempDir('gbrain-lint-13005-mono-allowlist-');
    const monoRoot = join(monoBase, 'monorepo');
    const monoBrain = join(monoRoot, 'brain');
    const monoAllowed = join(monoBrain, 'allowed');
    const monoScratch = join(monoBrain, 'scratch');
    const monoIgnoredBrain = join(monoRoot, 'ignored-brain');
    const monoIgnoredSub = join(monoIgnoredBrain, 'sub');
    mkdirSync(monoAllowed, { recursive: true });
    mkdirSync(monoScratch, { recursive: true });
    mkdirSync(monoIgnoredSub, { recursive: true });
    initGitRepo(monoRoot);
    writeFileSync(join(monoRoot, '.gitignore'), 'ignored-brain/\n');
    writeFileSync(join(monoBrain, '.gitignore'), '*\n!allowed/\n!allowed/**\n');
    const monoScratchDoc = PREAMBLE_CODE_PAGE('Monorepo Ignored Scratch');
    const monoAllowedDoc = PREAMBLE_CODE_PAGE('Monorepo Allowed Note');
    const monoIgnoredSubDoc = PREAMBLE_CODE_PAGE('Ignored Parent Subdir Note');
    writeFileSync(join(monoScratch, 'draft.md'), monoScratchDoc);
    writeFileSync(join(monoIgnoredSub, 'note.md'), monoIgnoredSubDoc);

    const monoSrc = `mono-${randomUUID().slice(0, 8)}`;
    const ignSrc = `ignp-${randomUUID().slice(0, 8)}`;
    const eng = engines[0]!;
    try {
      await eng.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await eng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2),($3,$3,$4)', [monoSrc, monoBrain, ignSrc, monoIgnoredBrain]);

      // 1) Empty allowed/: linting monorepo/brain or monorepo/brain/scratch must skip gitignored scratch/draft.md
      const rBrainEmpty = await runLintCore({ target: monoBrain, fix: true, engine: eng, sourceId: monoSrc, contentSanity: SANITY_OFF, typePack: null });
      expect(rBrainEmpty.pages_scanned).toBe(0);
      expect(readFileSync(join(monoScratch, 'draft.md'), 'utf8')).toBe(monoScratchDoc);

      // 2) Non-empty allowed/: linting monorepo/brain/scratch still skips scratch/draft.md
      writeFileSync(join(monoAllowed, 'ok.md'), monoAllowedDoc);
      const rScratch = await runLintCore({ target: monoScratch, fix: true, engine: eng, sourceId: monoSrc, contentSanity: SANITY_OFF, typePack: null });
      expect(rScratch.pages_scanned).toBe(0);
      expect(readFileSync(join(monoScratch, 'draft.md'), 'utf8')).toBe(monoScratchDoc);

      // 3) Non-git source inside an enclosing repo that actually ignores ignored-brain/ STILL lints ignored-brain/sub
      const rIgnSub = await runLintCore({ target: monoIgnoredSub, fix: true, engine: eng, sourceId: ignSrc, contentSanity: SANITY_OFF, typePack: null });
      expect(rIgnSub.pages_scanned).toBe(1);
      expect(rIgnSub.total_fixed).toBe(1);
      expect(readFileSync(join(monoIgnoredSub, 'note.md'), 'utf8')).not.toContain('Sure! Here is');
    } finally {
      await eng.executeRaw('DELETE FROM sources WHERE id IN ($1,$2)', [monoSrc, ignSrc]);
    }

    // Blank-line-padded wrapper fence with frontmatter + inner preamble fixes cleanly in one pass
    const padded = [
      '```markdown',
      '',
      '---',
      'title: Padded Wrapper',
      'type: note',
      'created: 2026-04-11',
      '---',
      '',
      'Sure! Here is the page.',
      '',
      '# Padded Wrapper',
      '',
      'Body.',
      '```',
      '',
    ].join('\n');
    const once = fixContent(padded);
    expect(once).not.toContain('Sure! Here is');
    expect(once).not.toContain('```markdown');
    expect(fixContent(once)).toBe(once);
  });

  test('collectGitVisibleFiles, gitIgnoresDir, and runLintCore honor global core.excludesFile while keeping HARDENED_GIT_ARGS', async () => {
    const base = makeTempDir('gbrain-lint-13005-global-ignore-');
    const fakeHome = join(base, 'home');
    const repo = join(base, 'repo');
    const scratchDir = join(repo, 'private-scratch');
    const globalIgnore = join(fakeHome, '.gitignore_global');
    const globalConfig = join(fakeHome, '.gitconfig');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(scratchDir, { recursive: true });
    initGitRepo(repo);

    writeFileSync(globalIgnore, '*.local.md\nprivate-scratch/\n');
    writeFileSync(globalConfig, `[core]\n\texcludesFile = ${globalIgnore}\n`);

    const normalOriginal = PREAMBLE_CODE_PAGE('Normal Visible Note');
    const localOriginal = PREAMBLE_CODE_PAGE('Globally Ignored Local File');
    const scratchOriginal = PREAMBLE_CODE_PAGE('Globally Ignored Scratch Dir');
    writeFileSync(join(repo, 'normal.md'), normalOriginal);
    writeFileSync(join(repo, 'secret.local.md'), localOriginal);
    writeFileSync(join(scratchDir, 'draft.md'), scratchOriginal);

    await withEnv({ HOME: fakeHome, GIT_CONFIG_GLOBAL: globalConfig }, async () => {
      expect(collectGitVisibleFiles(repo, rel => rel.endsWith('.md'))).toEqual([join(repo, 'normal.md')]);
      expect(gitIgnoresDir(scratchDir)).toBe(true);

      const res = await runLintCore({ target: repo, fix: true, contentSanity: SANITY_OFF, typePack: null });
      expect(res.pages_scanned).toBe(1);
      expect(res.total_fixed).toBe(1);
      expect(readFileSync(join(repo, 'normal.md'), 'utf8')).not.toContain('Sure! Here is');
      expect(readFileSync(join(repo, 'secret.local.md'), 'utf8')).toBe(localOriginal);
      expect(readFileSync(join(scratchDir, 'draft.md'), 'utf8')).toBe(scratchOriginal);
    });
  });

  test('managed lint --fix under sync.write_through=false refuses stale disk files instead of overwriting diverged DB pages', async () => {
    for (const engine of engines) {
      const base = makeTempDir('gbrain-lint-13005-wt-false-drift-');
      const root = join(base, 'brain');
      mkdirSync(join(root, 'notes'), { recursive: true });
      initGitRepo(root);

      const sourceId = `mwtf-${randomUUID().slice(0, 8)}`;
      const canonicalDbContent = [
        '---',
        'title: Acme Revenue',
        'type: note',
        'created: 2026-04-11',
        '---',
        '',
        '# Acme Revenue',
        '',
        'CANONICAL DB TRUTH: Updated revenue $50M and critical customer facts.',
        '',
      ].join('\n');
      const staleDiskContent = PREAMBLE_CODE_PAGE('Stale Revenue $1M From Disk');
      const matchingPreambleContent = PREAMBLE_CODE_PAGE('Matching Initial Page');

      try {
        await withEnv({ GBRAIN_HOME: join(base, 'home') }, async () => {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
          await engine.setConfig('sync.write_through', 'true');
          await claimWorktree(engine, sourceId, root);

          const ctx = {
            engine, sourceId, remote: false as const,
            config: { engine: engine.kind, embedding_disabled: true }, dryRun: false,
            logger: { info() {}, warn() {}, error() {} },
          };
          // Seed both pages while write_through=true so matching.md holds the exact canonical DB revision on disk
          await submitPageMutation(ctx, { operation: 'put_page', params: { slug: 'notes/matching', content: matchingPreambleContent, request_id: randomUUID() } });
          await submitPageMutation(ctx, { operation: 'put_page', params: { slug: 'notes/acme', content: canonicalDbContent, request_id: randomUUID() } });
          // Flip to write_through=false and leave stale preamble bytes on disk for notes/acme
          await engine.setConfig('sync.write_through', 'false');
          writeFileSync(join(root, 'notes', 'acme.md'), staleDiskContent);

          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          const res1 = await runLintCore({ target: join(root, 'notes'), fix: true, engine, sourceId, contentSanity: SANITY_OFF, typePack: null });
          expect(res1.write_path).toBe('coordinator');
          expect(res1.total_fixed).toBe(1);
          expect(res1.fix_pending).toBe(1);
          expect(res1.pending_issues.some(i => i.reason === 'file_database_drift')).toBe(true);

          // Diverged DB page must remain untouched
          const acmeSnap = (await engine.readPageSnapshot('notes/acme', { sourceId }))!;
          expect(acmeSnap.page.compiled_truth).toContain('CANONICAL DB TRUTH: Updated revenue $50M');
          expect(acmeSnap.page.compiled_truth).not.toContain('Stale Revenue');

          // Matching page was fixed in DB, while disk stays untouched (write_through=false)
          const matchSnap1 = (await engine.readPageSnapshot('notes/matching', { sourceId }))!;
          expect(matchSnap1.page.compiled_truth).not.toContain('Sure! Here is');

          // A second run must NOT re-clobber DB once disk and DB have diverged
          const res2 = await runLintCore({ target: join(root, 'notes', 'matching.md'), fix: true, engine, sourceId, contentSanity: SANITY_OFF, typePack: null });
          expect(res2.total_fixed).toBe(0);
          expect(res2.fix_pending).toBe(1);
          expect(res2.pending_issues[0]?.reason).toBe('file_database_drift');
        });
      } finally {
        await disposePersistenceConsumer(engine);
        await engine.setConfig('sync.write_through', 'true');
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('DELETE FROM sources WHERE id=$1', [sourceId]);
      }
    }
  }, 60_000);

  test('managed lint --fix rejects single-file and directory targets through an interior symlinked directory under sync.write_through=false', async () => {
    for (const engine of engines) {
      const base = makeTempDir('gbrain-lint-13005-interior-symlink-');
      const root = join(base, 'brain');
      mkdirSync(join(root, 'other'), { recursive: true });
      initGitRepo(root);

      const sourceId = `misym-${randomUUID().slice(0, 8)}`;
      const canonicalNotesPage = [
        '---',
        'title: Canonical Notes Page',
        'type: note',
        'created: 2026-04-11',
        '---',
        '',
        '# Canonical Notes Page',
        '',
        'Canonical truth in notes/page must never be overwritten via symlink.',
        '',
      ].join('\n');
      const attackerOtherPage = PREAMBLE_CODE_PAGE('Attacker Other Page');
      writeFileSync(join(root, 'other', 'page.md'), attackerOtherPage);
      symlinkSync(join(root, 'other'), join(root, 'notes'));
      symlinkSync(root, join(root, 'loop'));
      symlinkSync(base, join(root, 'up'));
      const linkAlias = join(base, 'link-alias');
      symlinkSync(root, linkAlias);

      try {
        await withEnv({ GBRAIN_HOME: join(base, 'home') }, async () => {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
          await engine.setConfig('sync.write_through', 'false');
          await engine.setConfig('sync.exclude', 'notes/');
          await claimWorktree(engine, sourceId, root);

          const ctx = {
            engine, sourceId, remote: false as const,
            config: { engine: engine.kind, embedding_disabled: true }, dryRun: false,
            logger: { info() {}, warn() {}, error() {} },
          };
          await submitPageMutation(ctx, { operation: 'put_page', params: { slug: 'notes/page', content: canonicalNotesPage, request_id: randomUUID() } });

          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          // Single-file target through interior symlinked directory must reject
          await expect(runLintCore({
            target: join(root, 'notes', 'page.md'), fix: true, engine, sourceId, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });

          // Directory target that IS an interior symlinked directory (even with sync.exclude='notes/') must reject
          await expect(runLintCore({
            target: join(root, 'notes'), fix: true, engine, sourceId, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });

          // Interior symlink looping back to root itself (directly or via outer root alias like macOS /var->/private/var) must reject
          await expect(runLintCore({
            target: join(root, 'loop', 'other', 'page.md'), fix: true, engine, sourceId, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });
          await expect(runLintCore({
            target: join(linkAlias, 'loop', 'other', 'page.md'), fix: true, engine, sourceId, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });
          await expect(runLintCore({
            target: join(linkAlias, 'loop'), fix: true, engine, sourceId, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });
          // Multi-hop interior symlink to parent directory re-entering root must also reject
          await expect(runLintCore({
            target: join(root, 'up', 'brain', 'other', 'page.md'), fix: true, engine, sourceId, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });

          // Lexical symlink/.. traversal (e.g. realdir/escape/.. where escape -> other/sub) must reject
          mkdirSync(join(root, 'realdir'), { recursive: true });
          mkdirSync(join(root, 'other', 'sub'), { recursive: true });
          symlinkSync(join(root, 'other', 'sub'), join(root, 'realdir', 'escape'));
          await expect(runLintCore({
            target: `${root}/realdir/escape/..`, fix: true, engine, sourceId, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });
          await expect(runLintCore({
            target: `${root}/realdir/escape/../page.md`, fix: true, engine, sourceId, contentSanity: SANITY_OFF, typePack: null,
          })).rejects.toMatchObject({ code: 'source_changed' });

          const snap = (await engine.readPageSnapshot('notes/page', { sourceId }))!;
          expect(snap.page.compiled_truth).toContain('Canonical truth in notes/page');
          expect(snap.page.compiled_truth).not.toContain('Attacker Other Page');
        });
      } finally {
        await disposePersistenceConsumer(engine);
        await engine.unsetConfig('sync.exclude');
        await engine.setConfig('sync.write_through', 'true');
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('DELETE FROM sources WHERE id=$1', [sourceId]);
      }
    }
  }, 60_000);
});
