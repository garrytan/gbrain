/**
 * Regression suite for PR 2 (#13005 follow-up):
 * - PersistenceConsumer & prepared-maintenance cross-brain datastore guard
 * - Standalone CLI `gbrain lint <dir|file> [--fix]` DB/mount/thin-client routing
 * - Non-blocking PR 1 p3 follow-ups (self-ignoring subdir vs allowlist gitignore,
 *   concurrent parent-dir ENOENT, shared parseSourceConfig, list/blockquote fences)
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixContent, runLint, runLintCore } from '../src/commands/lint.ts';
import { resolveStandaloneOwner } from '../src/commands/lint-brain.ts';
import { collapseBlankLinesOutsideFences } from '../src/commands/lint-fences.ts';
import { gitIgnoresDir } from '../src/commands/import-reserved-paths.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { DEFAULT_CLI_OPTIONS, getCliOptions, setCliOptions, THIN_CLIENT_BRAIN_FLAG_MESSAGE } from '../src/core/cli-options.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { createEngine } from '../src/core/engine-factory.ts';
import { assertManagedFilesystemWrite } from '../src/core/persistence/filesystem-guard.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { maintenancePreflight, publishMaintenancePage } from '../src/core/persistence/prepared-maintenance.ts';
import { canonicalFilesystemPath, registeredManagedRootRecords } from '../src/core/persistence/root-registry.ts';
import { disposePersistenceConsumer, persistenceConsumerConfig } from '../src/core/persistence/service.ts';
import { acquireLock, releaseLock } from '../src/core/pglite-lock.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

function initGitRepo(root: string): void {
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
}

function writeJson(filePath: string, data: unknown): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2));
}

const PREAMBLE_PAGE = (title: string) => [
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

async function seedManagedPage(engine: BrainEngine, sourceId: string, slug: string, content: string): Promise<void> {
  const ctx = {
    engine,
    sourceId,
    remote: false as const,
    config: { engine: engine.kind, embedding_disabled: true },
    dryRun: false,
    logger: { info() {}, warn() {}, error() {} },
  };
  const current = await engine.readPageSnapshot(slug, { sourceId });
  await submitPageMutation(ctx, {
    operation: 'put_page',
    params: {
      slug,
      content,
      request_id: randomUUID(),
      ...(current ? { expected_revision: current.revision } : {}),
    },
  });
}

async function initPgliteDatastore(dbPath: string): Promise<BrainEngine> {
  const engine = await createEngine({ engine: 'pglite', database_path: dbPath });
  await engine.connect({ engine: 'pglite', database_path: dbPath });
  await engine.initSchema();
  return engine;
}

async function captureStderr<T>(fn: () => Promise<T>): Promise<{ value: T; stderr: string }> {
  const lines: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    lines.push(args.map(a => String(a)).join(' '));
  };
  try {
    const value = await fn();
    return { value, stderr: lines.join('\n') };
  } finally {
    console.error = origError;
  }
}

async function withCliOptions<T>(opts: Partial<typeof DEFAULT_CLI_OPTIONS>, fn: () => Promise<T>): Promise<T> {
  const prev = getCliOptions();
  setCliOptions({ ...DEFAULT_CLI_OPTIONS, ...opts });
  try {
    return await fn();
  } finally {
    setCliOptions(prev);
  }
}

describe('PR 1 p3 follow-ups: gitIgnoresDir, list/blockquote fences, parseSourceConfig, concurrent parent-dir deletion', () => {
  const dirs: string[] = [];
  const mkDir = (prefix: string) => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  };
  let sharedEngine: PGLiteEngine;
  let sharedDbDir: string;

  beforeAll(async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
    sharedDbDir = mkDir('gbrain-pr2-p3-db-');
    sharedEngine = new PGLiteEngine();
    await sharedEngine.connect({ database_path: sharedDbDir });
    await sharedEngine.initSchema();
  }, 120_000);

  afterAll(async () => {
    await disposePersistenceConsumer(sharedEngine);
    await sharedEngine.disconnect();
    resetGateway();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test('gitIgnoresDir distinguishes bare self-ignoring subdir from allowlist subdir and repo root', () => {
    const repo = mkDir('gbrain-pr2-gitig-');
    initGitRepo(repo);
    writeFileSync(join(repo, '.gitignore'), 'parent_ignored/\n');

    const parentIgnored = join(repo, 'parent_ignored');
    mkdirSync(parentIgnored);
    writeFileSync(join(parentIgnored, 'note.md'), '# Note\n');

    const bareStar = join(repo, 'brain');
    mkdirSync(bareStar);
    writeFileSync(join(bareStar, '.gitignore'), '*\n');
    writeFileSync(join(bareStar, 'note.md'), '# Note\n');

    const allowlist = join(repo, 'allowlist_sub');
    mkdirSync(allowlist);
    writeFileSync(join(allowlist, '.gitignore'), '*\n!allowed/\n!allowed/**\n');
    writeFileSync(join(allowlist, 'secret.md'), '# Secret\n');

    const rootOnly = mkDir('gbrain-pr2-gitig-root-');
    initGitRepo(rootOnly);
    writeFileSync(join(rootOnly, '.gitignore'), '*\n');
    writeFileSync(join(rootOnly, 'note.md'), '# Note\n');

    expect(gitIgnoresDir(repo)).toBe(false);
    expect(gitIgnoresDir(rootOnly)).toBe(false);
    expect(gitIgnoresDir(parentIgnored)).toBe(true);
    expect(gitIgnoresDir(bareStar)).toBe(true);
    expect(gitIgnoresDir(allowlist)).toBe(false);
  });

  test('collapseBlankLinesOutsideFences preserves blank lines inside list- and blockquote-indented fences', () => {
    const listIndented = [
      'Sure! Here are the steps.',
      '',
      '- Step 1:',
      '',
      '    ```python',
      '    def one():',
      '        return 1',
      '',
      '',
      '    def two():',
      '        return 2',
      '    ```',
      '',
      '',
      '',
      'After list.',
      '',
    ].join('\n');
    const fixedList = fixContent(listIndented);
    expect(fixedList).toContain('        return 1\n\n\n    def two():');
    expect(fixedList).toContain('    ```\n\nAfter list.');

    const inlineListMarker = [
      'Sure! Here is an inline list fence.',
      '',
      '- ```python',
      '  def one():',
      '      return 1',
      '',
      '',
      '  def two():',
      '      return 2',
      '  ```',
      '',
      '',
      '',
      'Done.',
      '',
    ].join('\n');
    const fixedInline = fixContent(inlineListMarker);
    expect(fixedInline).toContain('      return 1\n\n\n  def two():');
    expect(fixedInline).toContain('  ```\n\nDone.');

    // Blockquote-indented fences: closed, list-inside-blockquote, and unclosed container exit
    const closedBq = [
      '> ```python',
      '> def a(): pass',
      '>',
      '>',
      '> def b(): pass',
      '> ```',
      '',
      '',
      '',
      'After.',
      '',
    ].join('\n');
    expect(collapseBlankLinesOutsideFences(closedBq)).toEqual({
      text: '> ```python\n> def a(): pass\n>\n>\n> def b(): pass\n> ```\n\nAfter.\n',
      endsInFence: false,
    });

    const listInBq = [
      '> - ```python',
      '>   x = 1',
      '>',
      '>',
      '>   y = 2',
      '>   ```',
      '',
      '',
      '',
      'After list-in-bq.',
      '',
    ].join('\n');
    expect(collapseBlankLinesOutsideFences(listInBq)).toEqual({
      text: '> - ```python\n>   x = 1\n>\n>\n>   y = 2\n>   ```\n\nAfter list-in-bq.\n',
      endsInFence: false,
    });

    const exitedBq = '> ```python\n> x = 1\n\nOutside.\n\n\n\nNext.\n';
    expect(collapseBlankLinesOutsideFences(exitedBq)).toEqual({
      text: '> ```python\n> x = 1\n\nOutside.\n\nNext.\n',
      endsInFence: false,
    });

    const unclosedExample = [
      'To open a fence, write:',
      '',
      '    ```python',
      '',
      'Then add code.',
      '',
      '',
      '',
      'Another paragraph.',
      '',
    ].join('\n');
    const collapsed = collapseBlankLinesOutsideFences(unclosedExample);
    expect(collapsed.endsInFence).toBe(false);
    expect(collapsed.text).toContain('Then add code.\n\nAnother paragraph.');

    const topLevelWithIndentedFence = [
      '```markdown',
      '    ```',
      '',
      '',
      'still inside top-level fence',
      '```',
      '',
    ].join('\n');
    const topCollapsed = collapseBlankLinesOutsideFences(topLevelWithIndentedFence);
    expect(topCollapsed.endsInFence).toBe(false);
    expect(topCollapsed.text).toBe(topLevelWithIndentedFence);

    const deeplyNestedListFence = [
      'Sure! Here is a nested list example.',
      '',
      '- a',
      '  - b',
      '    - ```sh',
      '      foo',
      '      ```',
      '',
      '```',
      'x',
      '',
      '',
      '',
      'y',
      '```',
      '',
    ].join('\n');
    expect(collapseBlankLinesOutsideFences(deeplyNestedListFence)).toEqual({
      text: deeplyNestedListFence,
      endsInFence: false,
    });
    expect(fixContent(deeplyNestedListFence)).toContain('```\nx\n\n\n\ny\n```');

    const unclosedIndentedBeforeTopFence = [
      '    ```',
      '',
      '```',
      'x',
      '',
      '',
      '',
      'y',
      '```',
      '',
    ].join('\n');
    expect(collapseBlankLinesOutsideFences(unclosedIndentedBeforeTopFence)).toEqual({
      text: unclosedIndentedBeforeTopFence,
      endsInFence: false,
    });

    // p5 red-team & outside-voice regressions: 1-3 column fences after deeper unclosed examples,
    // plus 4-space indented code blocks and unclosed trailing blank lines at EOF
    const redTeamOneSpace = 'Sure! Here is a nested list example.\n\n    - ```sh\n\n ```\nx\n\n\n\ny\n ```\n';
    expect(fixContent(redTeamOneSpace)).toContain(' ```\nx\n\n\n\ny\n ```\n');

    const outsideCaseA = [
      'Sure! Here is the page.',
      '',
      '1. Start a block:',
      '',
      '       ```',
      '',
      '   Then write the body:',
      '',
      '   ```',
      '   x',
      '',
      '',
      '',
      '   y',
      '   ```',
      '',
    ].join('\n');
    expect(fixContent(outsideCaseA)).toContain('   ```\n   x\n\n\n\n   y\n   ```');

    const outsideCaseB = 'Sure! Here is the page.\n\n    ```\n\n  ```\n  x\n\n\n\n  y\n  ```\n';
    expect(fixContent(outsideCaseB)).toContain('  ```\n  x\n\n\n\n  y\n  ```');

    const outsideCaseC = 'Sure! Here is the page.\n\n  - ```sh\n\n  ```\n  x\n\n\n\n  y\n  ```\n';
    expect(fixContent(outsideCaseC)).toContain('  ```\n  x\n\n\n\n  y\n  ```');

    const indentedCodeBlock = 'Sure! Here is code.\n\n    def a():\n        pass\n\n\n    def b():\n        pass\n';
    expect(fixContent(indentedCodeBlock)).toContain('        pass\n\n\n    def b():');

    const unclosedNestedListTrailingBlanks = 'Sure! Here is a draft.\n\n- item\n   ```sh\n   foo\n\n\n';
    expect(fixContent(unclosedNestedListTrailingBlanks)).toEndWith('   foo\n\n\n');

    // p6 red-team regressions: empty frontmatter (---\n---) or leading thematic break (---\n\n)
    // before a fenced YAML block containing `---` must not swallow the code opener or corrupt its body
    const emptyFmYaml = 'Sure! Here is a draft.\n\n---\n---\n\n```yaml\n---\nfoo: |\n  x\n\n\n\n  y\n```\n';
    expect(fixContent(emptyFmYaml)).toBe('---\n---\n\n```yaml\n---\nfoo: |\n  x\n\n\n\n  y\n```\n');

    const emptyFmYamlLiteralPreamble = '---\n---\n\n```yaml\n---\nSure! Here is your page.\n\nfoo: hello\n```\n';
    expect(fixContent(emptyFmYamlLiteralPreamble)).toBe(emptyFmYamlLiteralPreamble);

    const thematicBreakYaml = 'Sure! Here is a draft.\n\n---\n\n```yaml\n---\nfoo: |\n  x\n\n\n\n  y\n```\n';
    expect(fixContent(thematicBreakYaml)).toBe('---\n\n```yaml\n---\nfoo: |\n  x\n\n\n\n  y\n```\n');

    const thematicBreakYamlLiteralPreamble = '---\n\n```yaml\n---\nSure! Here is your page.\n\nfoo: hello\n```\n';
    expect(fixContent(thematicBreakYamlLiteralPreamble)).toBe(thematicBreakYamlLiteralPreamble);

    const thematicBreakListYaml = 'Sure! Here is a draft.\n\n---\n\n- ```yaml\n  ---\n  foo: |\n    x\n\n\n\n    y\n  ```\n\n---\nSure! Here is a quoted line.\n';
    expect(fixContent(thematicBreakListYaml)).toContain('    x\n\n\n\n    y');
    expect(fixContent(thematicBreakListYaml)).toContain('Sure! Here is a quoted line.');

    const listFenceWithGreaterThan = 'Sure! Here is a draft.\n\n- ```python\n  > line\n\n\n\n  y\n  ```\n';
    expect(fixContent(listFenceWithGreaterThan)).toContain('  > line\n\n\n\n  y');

    const bqListFenceWithGreaterThan = 'Sure! Here is a draft.\n\n> - ```python\n>   > line\n>\n>\n>\n>   y\n>   ```\n';
    expect(fixContent(bqListFenceWithGreaterThan)).toContain('>   > line\n>\n>\n>\n>   y');

    // p7 outside-voice & red-team regressions: valid YAML frontmatter containing a fenced example
    // (paired or unclosed inside a literal scalar) must preserve both YAML blank lines and body code blocks
    const fmWithFencedPrompt = [
      'Sure! Here is the page.',
      '',
      '---',
      'title: Prompt page',
      'type: note',
      'created: 2026-04-11',
      'prompt: |',
      '  Intro paragraph.',
      '',
      '',
      '',
      '  Second paragraph.',
      '  ```python',
      '  x = 1',
      '  ```',
      '---',
      '',
      '# Body',
      '',
    ].join('\n');
    expect(fixContent(fmWithFencedPrompt)).toContain('  Intro paragraph.\n\n\n\n  Second paragraph.\n  ```python');

    const fmWithUnclosedScalarFence = 'Sure! Here is a draft.\n\n---\ntitle: Fences\nexample: |\n  ```python\n---\n\n# Page\n\n```\nx\n\n\n\ny\n```\n';
    expect(fixContent(fmWithUnclosedScalarFence)).toBe('---\ntitle: Fences\nexample: |\n  ```python\n---\n\n# Page\n\n```\nx\n\n\n\ny\n```\n');

    const wrappedFmUnclosedScalarFence = '````markdown\n---\ntitle: Fences\nexample: |\n  ```python\n---\n\n# Page\n\n```\nx\n\n\n\ny\n```\n````\n';
    expect(fixContent(wrappedFmUnclosedScalarFence)).toBe('---\ntitle: Fences\nexample: |\n  ```python\n---\n\n# Page\n\n```\nx\n\n\n\ny\n```\n');

    // p8 red-team regressions: BOM-prefixed, leading-blank, and tagged (---yaml / --- yml / ---json)
    // frontmatter openers recognized by scanDataFrontmatter must preserve literal-scalar blank lines
    for (const opener of ['---yaml', '--- yml', '---YAML', '---json', '\uFEFF---', '\uFEFF\n---', '\uFEFF\n---yaml']) {
      const inner = opener + '\ntitle: Prompt\ntype: note\nprompt: |\n - ```python\n   print(1)\n   ```\n first\n\n\n\n second\n---\n\n# Body\n';
      expect(fixContent('````markdown\n' + inner + '````\n')).toBe(inner);
      const afterPreamble = fixContent('Sure! Here is a draft.\n\n' + inner);
      if (opener.startsWith('\uFEFF')) {
        expect(afterPreamble).toContain(' first\n\n\n\n second');
      } else {
        expect(afterPreamble).toBe(inner);
      }
    }
  });

  test('double-encoded JSON string source config still enforces strategy=code via shared parseSourceConfig', async () => {
    const base = mkDir('gbrain-pr2-double-cfg-');
    const repo = join(base, 'repo');
    initGitRepo(repo);
    mkdirSync(join(repo, 'docs'), { recursive: true });
    writeFileSync(join(repo, 'README.md'), PREAMBLE_PAGE('Root Readme'));
    writeFileSync(join(repo, 'docs', 'guide.md'), PREAMBLE_PAGE('Guide'));
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });
    const sourceId = `dbl-${randomUUID().slice(0, 8)}`;

    await withEnv({ GBRAIN_HOME: join(base, 'home') }, async () => {
      await sharedEngine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      // Store a historical double-encoded JSON string scalar in sources.config (real PGLite round-trip)
      await sharedEngine.executeRaw(
        "INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,to_jsonb($3::text))",
        [sourceId, repo, JSON.stringify({ strategy: 'code' })],
      );

      const result = await runLintCore({
        target: repo,
        fix: true,
        engine: sharedEngine,
        sourceId,
        contentSanity: { disabled: true },
        typePack: null,
      });
      // strategy='code' skips all Markdown files (both README.md and docs/guide.md)
      expect(result.pages_scanned).toBe(0);
      expect(result.total_fixed).toBe(0);
      expect(readFileSync(join(repo, 'README.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      expect(readFileSync(join(repo, 'docs', 'guide.md'), 'utf8')).toContain('Sure! Here is the brain page.');
    });
  });

  test('concurrent parent-directory deletion during managed lint reports canonical_file_missing / file_removed_during_scan, not outside_source', async () => {
    const base = mkDir('gbrain-pr2-enoent-parent-');
    const root = join(base, 'brain');
    mkdirSync(root, { recursive: true });
    const sourceId = `enoent-${randomUUID().slice(0, 8)}`;

    await withEnv({ GBRAIN_HOME: join(base, 'home') }, async () => {
      await sharedEngine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await sharedEngine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
      await sharedEngine.setConfig('sync.write_through', 'true');
      await claimWorktree(sharedEngine, sourceId, root);
      await seedManagedPage(sharedEngine, sourceId, 'nested/sub/alice-example', PREAMBLE_PAGE('Alice Example'));
      await sharedEngine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

      const issues: Array<{ code?: string; message: string }> = [];
      await runLintCore({
        target: root,
        fix: true,
        engine: sharedEngine,
        sourceId,
        contentSanity: { disabled: true },
        typePack: null,
        onPagesCollected: () => {
          rmSync(join(root, 'nested'), { recursive: true, force: true });
        },
        onPageIssues: (_rel, pageIssues) => {
          for (const i of pageIssues) issues.push({ code: i.code, message: i.message });
        },
      });
      await disposePersistenceConsumer(sharedEngine);
      await sharedEngine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');

      expect(issues.length).toBeGreaterThan(0);
      expect(issues.some(i => i.message.includes('outside source'))).toBe(false);
      expect(issues.some(i => i.code === 'managed_write_pending' && i.message.includes('canonical'))).toBe(true);
    });
  });

  test('symlink/.. lexical escape is refused as outside_source', async () => {
    const base = mkDir('gbrain-pr2-symlink-escape-');
    const root = join(base, 'brain');
    const outside = join(base, 'outside');
    mkdirSync(join(root, 'notes'), { recursive: true });
    mkdirSync(join(outside, 'nested'), { recursive: true });
    symlinkSync(join(outside, 'nested'), join(root, 'escape_link'));
    const sourceId = `esc-${randomUUID().slice(0, 8)}`;

    await withEnv({ GBRAIN_HOME: join(base, 'home') }, async () => {
      await sharedEngine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await sharedEngine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
      await sharedEngine.setConfig('sync.write_through', 'true');
      await claimWorktree(sharedEngine, sourceId, root);
      await seedManagedPage(sharedEngine, sourceId, 'victim', PREAMBLE_PAGE('Victim'));
      await sharedEngine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

      const outsideVictim = join(outside, 'victim.md');
      writeFileSync(outsideVictim, PREAMBLE_PAGE('Outside Victim'));
      const escapeTarget = `${root}/escape_link/../victim.md`;

      await expect(runLintCore({
        target: escapeTarget,
        fix: true,
        engine: sharedEngine,
        sourceId,
        contentSanity: { disabled: true },
        typePack: null,
      })).rejects.toMatchObject({ code: 'source_changed' });
      await disposePersistenceConsumer(sharedEngine);
      await sharedEngine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');

      expect(readFileSync(outsideVictim, 'utf8')).toContain('Sure! Here is the brain page.');
    });
  });
});

describe('PR 2 standalone CLI runLint DB/mount scope & PersistenceConsumer datastore guard', () => {
  const dirs: string[] = [];
  const mkDir = (prefix: string) => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  };
  const closeExtra: Array<() => Promise<void>> = [];

  beforeAll(() => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
  });

  afterAll(async () => {
    for (const close of closeExtra.splice(0)) await close().catch(() => {});
    resetGateway();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test('Fixture 1: standalone classic runLint honors sync.exclude, strategy=code, metafiles, and skills/ on PGLite and Postgres', async () => {
    for (const backend of testBackends()) {
      const base = mkDir(`gbrain-pr2-classic-${backend}-`);
      const home = join(base, 'home');
      const mdRepo = join(base, 'md-repo');
      const codeRepo = join(base, 'code-repo');
      initGitRepo(mdRepo);
      mkdirSync(join(mdRepo, 'docs'), { recursive: true });
      mkdirSync(join(mdRepo, 'excluded'), { recursive: true });
      mkdirSync(join(mdRepo, 'skills', 'demo-skill'), { recursive: true });
      writeFileSync(join(mdRepo, 'README.md'), PREAMBLE_PAGE('Root Readme'));
      writeFileSync(join(mdRepo, 'docs', 'guide.md'), PREAMBLE_PAGE('Guide'));
      writeFileSync(join(mdRepo, 'excluded', 'skip.md'), PREAMBLE_PAGE('Excluded'));
      writeFileSync(join(mdRepo, 'skills', 'demo-skill', 'SKILL.md'), PREAMBLE_PAGE('Skill Doc'));
      execFileSync('git', ['add', '.'], { cwd: mdRepo });
      execFileSync('git', ['commit', '-qm', 'init'], { cwd: mdRepo });

      initGitRepo(codeRepo);
      mkdirSync(join(codeRepo, 'docs'), { recursive: true });
      writeFileSync(join(codeRepo, 'README.md'), PREAMBLE_PAGE('Code Readme'));
      writeFileSync(join(codeRepo, 'docs', 'api.md'), PREAMBLE_PAGE('Code Docs'));
      execFileSync('git', ['add', '.'], { cwd: codeRepo });
      execFileSync('git', ['commit', '-qm', 'init'], { cwd: codeRepo });

      let closeBackend: (() => Promise<void>) | undefined;
      if (backend === 'pglite') {
        const dbPath = join(base, 'host-db');
        const engine = await initPgliteDatastore(dbPath);
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::jsonb)', [
          'md-src',
          mdRepo,
          { strategy: 'markdown' },
        ]);
        await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::jsonb)', [
          'code-src',
          codeRepo,
          { strategy: 'code' },
        ]);
        await engine.setConfig('sync.exclude', 'excluded/**');
        await engine.disconnect();
        writeJson(join(home, '.gbrain', 'config.json'), { engine: 'pglite', database_path: dbPath, embedding_disabled: true });
      } else {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        closeBackend = pg.close;
        await pg.engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::jsonb)', [
          'md-src',
          mdRepo,
          { strategy: 'markdown' },
        ]);
        await pg.engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::jsonb)', [
          'code-src',
          codeRepo,
          { strategy: 'code' },
        ]);
        await pg.engine.setConfig('sync.exclude', 'excluded/**');
        writeJson(join(home, '.gbrain', 'config.json'), { engine: 'postgres', database_url: pg.databaseUrl, embedding_disabled: true });
      }

      try {
        await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          await runLint([mdRepo, '--fix']);
          await runLint([codeRepo, '--fix']);
        });
      } finally {
        await closeBackend?.();
      }

      // strategy='markdown': fixes in-scope docs/guide.md, preserves code fence, skips metafile README.md, sync.exclude, and skills/
      expect(readFileSync(join(mdRepo, 'docs', 'guide.md'), 'utf8')).not.toContain('Sure! Here is the brain page.');
      expect(readFileSync(join(mdRepo, 'docs', 'guide.md'), 'utf8')).toContain('    return 1\n\n\ndef two():');
      expect(readFileSync(join(mdRepo, 'README.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      expect(readFileSync(join(mdRepo, 'excluded', 'skip.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      expect(readFileSync(join(mdRepo, 'skills', 'demo-skill', 'SKILL.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      // strategy='code': skips all Markdown files
      expect(readFileSync(join(codeRepo, 'README.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      expect(readFileSync(join(codeRepo, 'docs', 'api.md'), 'utf8')).toContain('Sure! Here is the brain page.');
    }
  }, 120_000);

  test('Fixture 2: standalone managed runLint publishes through coordinator on PGLite and Postgres', async () => {
    for (const backend of testBackends()) {
      const base = mkDir(`gbrain-pr2-managed-${backend}-`);
      const home = join(base, 'home');
      const root = join(base, 'brain');
      mkdirSync(root, { recursive: true });
      const sourceId = `mng-${randomUUID().slice(0, 8)}`;

      let dbPath: string | undefined;
      let pgHandle: Awaited<ReturnType<typeof isolatedPersistencePostgres>> | undefined;
      const pgBaseUrl = backend === 'postgres' ? process.env.DATABASE_URL! : undefined;
      await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        let verifyEngine: BrainEngine | undefined;
        let verifyDisconnected = false;
        try {
          if (backend === 'pglite') {
            dbPath = join(base, 'host-db');
            const engine = await initPgliteDatastore(dbPath);
            try {
              await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
              await engine.setConfig('sync.write_through', 'true');
              await claimWorktree(engine, sourceId, root);
              await seedManagedPage(engine, sourceId, 'notes/alpha', PREAMBLE_PAGE('Alpha'));
              await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
              await disposePersistenceConsumer(engine);
            } finally {
              await engine.disconnect();
            }
            writeJson(join(home, '.gbrain', 'config.json'), { engine: 'pglite', database_path: dbPath, embedding_disabled: true });
          } else {
            pgHandle = await isolatedPersistencePostgres(pgBaseUrl!);
            await pgHandle.engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
            await pgHandle.engine.setConfig('sync.write_through', 'true');
            await claimWorktree(pgHandle.engine, sourceId, root);
            await seedManagedPage(pgHandle.engine, sourceId, 'notes/alpha', PREAMBLE_PAGE('Alpha'));
            await pgHandle.engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
            await disposePersistenceConsumer(pgHandle.engine);
            writeJson(join(home, '.gbrain', 'config.json'), { engine: 'postgres', database_url: pgHandle.databaseUrl, embedding_disabled: true });
          }

          await runLint([root, '--fix']);

          verifyEngine = backend === 'pglite'
            ? await initPgliteDatastore(dbPath!)
            : pgHandle!.engine;
          const snap = await verifyEngine.readPageSnapshot('notes/alpha', { sourceId });
          expect(snap?.page.compiled_truth).not.toContain('Sure! Here is the brain page.');
          expect(readFileSync(join(root, 'notes', 'alpha.md'), 'utf8')).not.toContain('Sure! Here is the brain page.');
          const reqs = await verifyEngine.executeRaw<{ id: string }>(
            'SELECT id FROM persistence_requests WHERE source_id=$1 AND operation=$2',
            [sourceId, 'submit_job'],
          );
          expect(reqs.length).toBeGreaterThan(0);

          // Also verify write_through=false drift refusal and interior symlink rejection via standalone runLint
          await seedManagedPage(verifyEngine, sourceId, 'notes/drifted', '---\ntitle: Drifted\ntype: note\ncreated: 2026-04-11\n---\n\n# Drifted\n\nCanonical DB body.\n');
          await verifyEngine.setConfig('sync.write_through', 'false');
          await disposePersistenceConsumer(verifyEngine);
          if (backend === 'pglite') {
            await verifyEngine.disconnect();
            verifyDisconnected = true;
          }

          // Overwrite disk file with diverged preamble content (drifted from DB)
          writeFileSync(join(root, 'notes', 'drifted.md'), PREAMBLE_PAGE('Drifted Stale Disk'));
          const extDir = join(base, 'ext-symlink-target');
          mkdirSync(extDir, { recursive: true });
          writeFileSync(join(extDir, 'evil.md'), PREAMBLE_PAGE('Evil'));
          symlinkSync(extDir, join(root, 'notes', 'linked-dir'));

          await runLint([root, '--fix']);
          await expect(runLint([join(root, 'notes', 'linked-dir', 'evil.md'), '--fix'])).rejects.toMatchObject({ code: 'source_changed' });

          const checkDriftEngine = backend === 'pglite'
            ? await initPgliteDatastore(dbPath!)
            : pgHandle!.engine;
          try {
            const driftedSnap = await checkDriftEngine.readPageSnapshot('notes/drifted', { sourceId });
            expect(driftedSnap?.page.compiled_truth).toContain('Canonical DB body.');
            expect(driftedSnap?.page.compiled_truth).not.toContain('Drifted Stale Disk');
          } finally {
            if (backend === 'pglite') await checkDriftEngine.disconnect();
          }
        } finally {
          if (backend === 'pglite' && verifyEngine && !verifyDisconnected) {
            await verifyEngine.disconnect().catch(() => {});
          }
          if (backend === 'postgres') await pgHandle?.close();
        }
      });
    }
  }, 120_000);

  test('Fixture 3: mounted managed PGLite maintenance & runLint never poison classic host datastore', async () => {
    const base = mkDir('gbrain-pr2-mount-poison-');
    const home = join(base, 'home');
    const hostDb = join(base, 'host-db');
    const workDb = join(base, 'work-db');
    const workRepo = join(base, 'work-repo');
    mkdirSync(workRepo, { recursive: true });

    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      // Classic host PGLite
      const hostEngine = await initPgliteDatastore(hostDb);
      await hostEngine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await hostEngine.disconnect();
      writeJson(join(home, '.gbrain', 'config.json'), { engine: 'pglite', database_path: hostDb, embedding_disabled: true });

      // Managed mount "work" PGLite with 5 preamble pages
      const workEngine = await initPgliteDatastore(workDb);
      await workEngine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['work-src', workRepo]);
      await workEngine.setConfig('sync.write_through', 'true');
      await claimWorktree(workEngine, 'work-src', workRepo);
      await seedManagedPage(workEngine, 'work-src', 'notes/direct-maint', PREAMBLE_PAGE('Direct Maint'));
      await seedManagedPage(workEngine, 'work-src', 'notes/direct-maint-2', PREAMBLE_PAGE('Direct Maint 2'));
      await seedManagedPage(workEngine, 'work-src', 'notes/page-1', PREAMBLE_PAGE('Page One'));
      await seedManagedPage(workEngine, 'work-src', 'notes/page-2', PREAMBLE_PAGE('Page Two'));
      await seedManagedPage(workEngine, 'work-src', 'notes/page-3', PREAMBLE_PAGE('Page Three'));
      await workEngine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      await disposePersistenceConsumer(workEngine);

      // 3a. Direct maintenancePreflight + publishMaintenancePage WITHOUT explicit config (protects non-lint callers too!)
      const authority = (await maintenancePreflight(workEngine, 'work-src', workRepo))!;
      for (const slug of ['notes/direct-maint', 'notes/direct-maint-2']) {
        const snap = (await workEngine.readPageSnapshot(slug, { sourceId: 'work-src' }))!;
        await publishMaintenancePage(workEngine, authority, slug, fixContent(readFileSync(join(workRepo, `${slug}.md`), 'utf8')), {
          expectedRevision: snap.revision,
        });
      }
      // Wait until PersistenceConsumer's refresh_roots tick actually stamps and registers workDb
      // so the negative hostDb assertions below prove consumer.ts guarded the target datastore.
      const canonWorkDb = canonicalFilesystemPath(workDb);
      const canonHostDb = canonicalFilesystemPath(hostDb);
      const pollDeadline = Date.now() + 5_000;
      while (
        Date.now() < pollDeadline &&
        !(existsSync(join(workDb, '.gbrain-managed')) && registeredManagedRootRecords().some(r => r.root === canonWorkDb))
      ) {
        // gstack-timing-ok: bounded poll interval waiting for PersistenceConsumer refresh_roots tick to stamp and register workDb
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(existsSync(join(workDb, '.gbrain-managed'))).toBe(true);
      expect(registeredManagedRootRecords().some(r => r.root === canonWorkDb)).toBe(true);
      await disposePersistenceConsumer(workEngine);
      await workEngine.disconnect();

      expect(existsSync(join(hostDb, '.gbrain-managed'))).toBe(false);
      expect(registeredManagedRootRecords().some(r => r.root === canonHostDb)).toBe(false);
      expect(() => assertManagedFilesystemWrite(hostDb)).not.toThrow();

      // Register mount "work"
      writeJson(join(home, '.gbrain', 'mounts.json'), {
        version: 1,
        mounts: [{ id: 'work', path: workRepo, engine: 'pglite', database_path: workDb, enabled: true }],
      });

      // 3b. Explicit --brain work (CLI global option) fixes page-1, page-2, page-3 without poisoning hostDb
      await withCliOptions({ brain: 'work' }, async () => {
        await runLint([workRepo, '--fix']);
      });

      for (const name of ['page-1', 'page-2', 'page-3']) {
        expect(readFileSync(join(workRepo, 'notes', `${name}.md`), 'utf8')).not.toContain('Sure! Here is the brain page.');
      }
      expect(existsSync(join(hostDb, '.gbrain-managed'))).toBe(false);
      expect(registeredManagedRootRecords().some(r => r.root === canonHostDb)).toBe(false);
      expect(() => assertManagedFilesystemWrite(hostDb)).not.toThrow();

      // 3c. Re-seed two pages and verify ambient .gbrain-mount & GBRAIN_BRAIN_ID=work also never poison hostDb
      const w2 = await initPgliteDatastore(workDb);
      await seedManagedPage(w2, 'work-src', 'notes/page-4', PREAMBLE_PAGE('Page Four'));
      await seedManagedPage(w2, 'work-src', 'notes/page-5', PREAMBLE_PAGE('Page Five'));
      await disposePersistenceConsumer(w2);
      await w2.disconnect();

      writeFileSync(join(workRepo, '.gbrain-mount'), 'work\n');
      await runLint([join(workRepo, 'notes', 'page-4.md'), '--fix']);
      expect(readFileSync(join(workRepo, 'notes', 'page-4.md'), 'utf8')).not.toContain('Sure! Here is the brain page.');

      await withEnv({ GBRAIN_BRAIN_ID: 'work' }, async () => {
        await runLint([join(workRepo, 'notes', 'page-5.md'), '--fix']);
      });
      expect(readFileSync(join(workRepo, 'notes', 'page-5.md'), 'utf8')).not.toContain('Sure! Here is the brain page.');
      expect(existsSync(join(hostDb, '.gbrain-managed'))).toBe(false);
      expect(registeredManagedRootRecords().some(r => r.root === canonHostDb)).toBe(false);
      expect(() => assertManagedFilesystemWrite(hostDb)).not.toThrow();
    });
  }, 120_000);

  test('Fixture 4: CWD inside mount work does not hijack explicit host target (classic strategy=code & managed root), and symlink file resolves to mount', async () => {
    const base = mkDir('gbrain-pr2-cwd-target-');
    const home = join(base, 'home');
    const hostDb = join(base, 'host-db');
    const workDb = join(base, 'work-db');
    const hostCodeRepo = join(base, 'host-code');
    const hostManagedRoot = join(base, 'host-managed');
    const workRepo = join(base, 'work-repo');
    mkdirSync(hostManagedRoot, { recursive: true });
    mkdirSync(workRepo, { recursive: true });
    initGitRepo(hostCodeRepo);
    mkdirSync(join(hostCodeRepo, 'docs'), { recursive: true });
    writeFileSync(join(hostCodeRepo, 'README.md'), PREAMBLE_PAGE('Host Readme'));
    writeFileSync(join(hostCodeRepo, 'docs', 'guide.md'), PREAMBLE_PAGE('Host Guide'));
    execFileSync('git', ['add', '.'], { cwd: hostCodeRepo });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: hostCodeRepo });

    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      // Host brain starts classic owning hostCodeRepo (strategy=code) and hostManagedRoot
      const hostEngine = await initPgliteDatastore(hostDb);
      await hostEngine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::jsonb)', [
        'host-code',
        hostCodeRepo,
        { strategy: 'code' },
      ]);
      await hostEngine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['host-managed', hostManagedRoot]);
      await hostEngine.setConfig('sync.write_through', 'true');
      await claimWorktree(hostEngine, 'host-managed', hostManagedRoot);
      await seedManagedPage(hostEngine, 'host-managed', 'notes/host-page', PREAMBLE_PAGE('Host Managed'));
      await hostEngine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await disposePersistenceConsumer(hostEngine);
      await hostEngine.disconnect();
      writeJson(join(home, '.gbrain', 'config.json'), { engine: 'pglite', database_path: hostDb, embedding_disabled: true });

      // Managed mount "work"
      const workEngine = await initPgliteDatastore(workDb);
      await workEngine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['work-src', workRepo]);
      await workEngine.setConfig('sync.write_through', 'true');
      await claimWorktree(workEngine, 'work-src', workRepo);
      await seedManagedPage(workEngine, 'work-src', 'notes/work-page', PREAMBLE_PAGE('Work Page'));
      await workEngine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      await disposePersistenceConsumer(workEngine);
      await workEngine.disconnect();
      writeFileSync(join(workRepo, '.gbrain-mount'), 'work\n');
      writeJson(join(home, '.gbrain', 'mounts.json'), {
        version: 1,
        mounts: [{ id: 'work', path: workRepo, engine: 'pglite', database_path: workDb, enabled: true }],
      });

      const origCwd = process.cwd();
      process.chdir(workRepo);
      try {
        // 4a. Classic host target from CWD inside mount work: resolves to host and honors strategy=code
        await runLint([hostCodeRepo, '--fix']);
        expect(readFileSync(join(hostCodeRepo, 'README.md'), 'utf8')).toContain('Sure! Here is the brain page.');
        expect(readFileSync(join(hostCodeRepo, 'docs', 'guide.md'), 'utf8')).toContain('Sure! Here is the brain page.');

        // Enable managed mode on host brain and verify CWD inside mount work still routes hostManagedRoot to host coordinator
        const h2 = await initPgliteDatastore(hostDb);
        await h2.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        await h2.disconnect();

        // 4b. Managed host target from CWD inside mount work: routes through host coordinator without writer_coordinator_required
        await runLint([hostManagedRoot, '--fix']);
        expect(readFileSync(join(hostManagedRoot, 'notes', 'host-page.md'), 'utf8')).not.toContain('Sure! Here is the brain page.');
      } finally {
        process.chdir(origCwd);
      }

      // Single-file symlink outside workRepo pointing into managed mount work resolves to work and refuses symlink write
      const linkPath = join(base, 'link-to-work-page.md');
      symlinkSync(join(workRepo, 'notes', 'work-page.md'), linkPath);
      await expect(runLint([linkPath, '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      expect(readFileSync(join(workRepo, 'notes', 'work-page.md'), 'utf8')).toContain('Sure! Here is the brain page.');
    });
  }, 120_000);

  test('Fixture 5: thin-client ignores ambient .gbrain-mount & GBRAIN_BRAIN_ID on read-only lint, refuses explicit --brain', async () => {
    const base = mkDir('gbrain-pr2-thin-');
    const home = join(base, 'home');
    const thinDir = join(base, 'thin-notes');
    mkdirSync(thinDir, { recursive: true });
    writeFileSync(join(thinDir, '.gbrain-mount'), 'work\n');
    writeFileSync(join(thinDir, 'note.md'), PREAMBLE_PAGE('Thin Note'));
    writeJson(join(home, '.gbrain', 'config.json'), {
      engine: 'postgres',
      remote_mcp: { mcp_url: 'https://gbrain.example/mcp' },
    });

    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: 'work', DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      // Ambient GBRAIN_BRAIN_ID + .gbrain-mount must NOT trigger UnknownBrainError on thin client
      await expect(runLint([thinDir])).resolves.toBeUndefined();

      // Explicit --brain via CLI options must refuse with THIN_CLIENT_BRAIN_FLAG_MESSAGE
      await withCliOptions({ brain: 'work' }, async () => {
        await expect(runLint([thinDir])).rejects.toMatchObject({
          code: 'invalid_params',
          message: THIN_CLIENT_BRAIN_FLAG_MESSAGE,
        });
      });

      // Explicit --brain via direct args must also refuse with THIN_CLIENT_BRAIN_FLAG_MESSAGE
      await expect(runLint(['--brain', 'work', thinDir])).rejects.toMatchObject({
        code: 'invalid_params',
        message: THIN_CLIENT_BRAIN_FLAG_MESSAGE,
      });
    });
  });

  test('Fixture 6: missing configured PGLite brain refuses --fix without creating PG_VERSION and warns on read-only', async () => {
    const base = mkDir('gbrain-pr2-missing-brain-');
    const home = join(base, 'home');
    const missingDb = join(base, 'unmounted-drive', 'brain.pglite');
    const repo = join(base, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, 'note.md'), PREAMBLE_PAGE('Missing Brain Note'));
    writeJson(join(home, '.gbrain', 'config.json'), { engine: 'pglite', database_path: missingDb });

    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      // --fix must fail closed with brain_missing and NEVER create PG_VERSION
      await expect(runLint([repo, '--fix'])).rejects.toMatchObject({ code: 'brain_missing' });
      expect(existsSync(join(missingDb, 'PG_VERSION'))).toBe(false);
      expect(readFileSync(join(repo, 'note.md'), 'utf8')).toContain('Sure! Here is the brain page.');

      // Read-only warns to stderr and runs report-only without creating PG_VERSION
      const { stderr } = await captureStderr(() => runLint([repo]));
      expect(stderr).toContain('[lint] warning:');
      expect(existsSync(join(missingDb, 'PG_VERSION'))).toBe(false);

      // Configured-but-missing mount via --brain work also refuses --fix and never creates PG_VERSION
      const missingMountDb = join(base, 'unmounted-drive', 'work.pglite');
      writeJson(join(home, '.gbrain', 'mounts.json'), {
        version: 1,
        mounts: [{ id: 'work', path: repo, engine: 'pglite', database_path: missingMountDb, enabled: true }],
      });
      await expect(runLint(['--brain', 'work', repo, '--fix'])).rejects.toMatchObject({ code: 'brain_missing' });
      expect(existsSync(join(missingMountDb, 'PG_VERSION'))).toBe(false);
    });
  });

  test('Fixture 7: unreachable DB fails closed on --fix and warns report-only on read-only / --dry-run', async () => {
    const base = mkDir('gbrain-pr2-unreachable-db-');
    const home = join(base, 'home');
    const repo = join(base, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, 'note.md'), PREAMBLE_PAGE('Unreachable DB Note'));
    writeJson(join(home, '.gbrain', 'config.json'), {
      engine: 'postgres',
      database_url: 'postgres://127.0.0.1:1/nonexistent?connect_timeout=1',
    });

    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      // --fix must fail closed and leave the file untouched
      await expect(runLint([repo, '--fix'])).rejects.toThrow();
      expect(readFileSync(join(repo, 'note.md'), 'utf8')).toContain('Sure! Here is the brain page.');

      // Read-only warns to stderr and scans report-only
      const ro = await captureStderr(() => runLint([repo]));
      expect(ro.stderr).toContain('[lint] warning:');

      // --fix --dry-run also warns to stderr and scans report-only without mutating
      const dry = await captureStderr(() => runLint([repo, '--fix', '--dry-run']));
      expect(dry.stderr).toContain('[lint] warning:');
      expect(readFileSync(join(repo, 'note.md'), 'utf8')).toContain('Sure! Here is the brain page.');

      // Live gbrain serve holding PGLite lock fails closed on --fix (LiveServeLockError) and warns on read-only
      const liveDb = join(base, 'live-serve-db');
      const liveEngine = await initPgliteDatastore(liveDb);
      await liveEngine.disconnect();
      writeJson(join(home, '.gbrain', 'config.json'), { engine: 'pglite', database_path: liveDb });
      const lock = await acquireLock(liveDb, { timeoutMs: 1000 });
      try {
        // Stamp owner metadata with subcommand='serve' so the real kernel lock represents a live gbrain serve.
        const ownerMeta = { pid: process.pid, startedAt: new Date().toISOString(), command: 'gbrain serve', argv: ['gbrain', 'serve'], subcommand: 'serve' };
        writeJson(`${liveDb}.gbrain-owner.json`, ownerMeta);
        if (lock.lockDir) writeJson(join(lock.lockDir, 'lock'), ownerMeta);
        await withEnv({ GBRAIN_NO_RETRY_CONNECT: '1' }, async () => {
          await expect(runLint([repo, '--fix'])).rejects.toMatchObject({ name: 'LiveServeLockError' });
          expect(readFileSync(join(repo, 'note.md'), 'utf8')).toContain('Sure! Here is the brain page.');
          const roLocked = await captureStderr(() => runLint([repo]));
          expect(roLocked.stderr).toContain('[lint] warning:');
        });
      } finally {
        await releaseLock(lock);
      }
    });
  });

  test('review security regressions: root-level symlink/.., external symlink/.. into mount, default pglite path, redaction, cross-brain & enclosing dir', async () => {
    const base = mkDir('gbrain-pr2-security-regressions-');
    const home = join(base, 'home');
    const defaultDb = join(home, '.gbrain', 'brain.pglite');
    const codeRepo = join(base, 'code-repo');
    initGitRepo(codeRepo);
    writeFileSync(join(codeRepo, 'README.md'), PREAMBLE_PAGE('Code Repo Readme'));

    // 1. Host config.json with { engine: "pglite" } omitting database_path must open default ~/.gbrain/brain.pglite
    const defEng = await initPgliteDatastore(defaultDb);
    await defEng.executeRaw(
      'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3)',
      ['code-src', codeRepo, JSON.stringify({ strategy: 'code' })],
    );
    await defEng.disconnect();
    writeJson(join(home, '.gbrain', 'config.json'), { engine: 'pglite', embedding_disabled: true });

    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      await runLint([codeRepo, '--fix']);
      expect(readFileSync(join(codeRepo, 'README.md'), 'utf8')).toContain('Sure! Here is the brain page.');
    });

    // 2. Root-level symlink/.. escape on managed source without .gbrain-managed stamp (legacy sync.repo_path, write_through=false)
    const managedRoot = join(base, 'managed-legacy-root');
    const outside = join(base, 'outside');
    const outsideNested = join(outside, 'nested');
    mkdirSync(managedRoot, { recursive: true });
    mkdirSync(outsideNested, { recursive: true });
    writeFileSync(join(outside, 'victim.md'), PREAMBLE_PAGE('Outside Victim'));
    symlinkSync(outsideNested, join(managedRoot, 'escape_link'));
    const legacyDb = join(base, 'legacy-managed-db');
    const legacyEng = await initPgliteDatastore(legacyDb);
    await legacyEng.setConfig('sync.repo_path', managedRoot);
    await legacyEng.setConfig('sync.write_through', 'false');
    await legacyEng.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await legacyEng.disconnect();
    writeJson(join(home, '.gbrain', 'config.json'), { engine: 'pglite', database_path: legacyDb, embedding_disabled: true });

    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      // Read-only lint must suppress managed-root stamping (suppressConnectRootRefresh)
      await runLint([managedRoot]);
      expect(existsSync(join(legacyDb, '.gbrain-managed'))).toBe(false);

      // Root-level symlink/.. escape must be attributed to managedRoot and refused with source_changed
      await expect(runLint([`${managedRoot}/escape_link/../victim.md`, '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      expect(readFileSync(join(outside, 'victim.md'), 'utf8')).toContain('Sure! Here is the brain page.');
    });

    // 3. External directory symlink + .. reaching into a mounted managed worktree + cross-brain GBRAIN_BRAIN_ID / --brain mismatch
    const hostDb = join(base, 'host-db');
    const workDb = join(base, 'work-db');
    const hostRepo = join(base, 'host-repo');
    const workRepo = join(base, 'work-repo');
    initGitRepo(hostRepo);
    initGitRepo(workRepo);
    mkdirSync(join(workRepo, 'notes'), { recursive: true });
    mkdirSync(join(workRepo, 'excluded'), { recursive: true });
    writeFileSync(join(hostRepo, 'host.md'), PREAMBLE_PAGE('Host Page'));
    writeFileSync(join(workRepo, 'protected.md'), PREAMBLE_PAGE('Protected Work Page'));
    writeFileSync(join(workRepo, 'excluded', 'secret.md'), PREAMBLE_PAGE('Excluded Work Secret'));
    writeFileSync(join(workRepo, '.gbrain-mount'), 'work\n');
    symlinkSync(join(workRepo, 'notes'), join(outside, 'link-to-notes'));

    const hEng = await initPgliteDatastore(hostDb);
    await hEng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['host-src', hostRepo]);
    await hEng.disconnect();

    const wEng = await initPgliteDatastore(workDb);
    await wEng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['work-src', workRepo]);
    await wEng.setConfig('sync.write_through', 'false');
    await wEng.setConfig('sync.exclude', JSON.stringify(['excluded/**']));
    await seedManagedPage(wEng, 'work-src', 'protected', PREAMBLE_PAGE('Protected Work Page'));
    await wEng.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await wEng.disconnect();

    writeJson(join(home, '.gbrain', 'config.json'), { engine: 'pglite', database_path: hostDb, embedding_disabled: true });
    writeJson(join(home, '.gbrain', 'mounts.json'), {
      version: 1,
      mounts: [{ id: 'work', path: workRepo, engine: 'pglite', database_path: workDb, enabled: true }],
    });

    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      // External directory symlink + .. into mounted managed worktree must route to mount and refuse write
      await expect(runLint([`${outside}/link-to-notes/../protected.md`, '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      expect(readFileSync(join(workRepo, 'protected.md'), 'utf8')).toContain('Sure! Here is the brain page.');

      // Explicit --brain host against mounted managed workRepo must fail closed
      await expect(runLint(['--brain', 'host', workRepo, '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      expect(readFileSync(join(workRepo, 'protected.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      expect(readFileSync(join(workRepo, 'excluded', 'secret.md'), 'utf8')).toContain('Sure! Here is the brain page.');

      // Ambient GBRAIN_BRAIN_ID=host against mounted managed workRepo must fail closed on --fix
      await withEnv({ GBRAIN_BRAIN_ID: 'host' }, async () => {
        await expect(runLint([workRepo, '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
        expect(readFileSync(join(workRepo, 'protected.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      });

      // Ambient GBRAIN_BRAIN_ID=work against hostRepo must fail closed on --fix, while allowing genuinely unowned scratch dir
      const scratch = join(base, 'unowned-scratch');
      mkdirSync(scratch, { recursive: true });
      writeFileSync(join(scratch, 'note.md'), PREAMBLE_PAGE('Scratch Note'));
      await withEnv({ GBRAIN_BRAIN_ID: 'work' }, async () => {
        await expect(runLint([hostRepo, '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
        expect(readFileSync(join(hostRepo, 'host.md'), 'utf8')).toContain('Sure! Here is the brain page.');
        await runLint([scratch, '--fix']);
        expect(readFileSync(join(scratch, 'note.md'), 'utf8')).not.toContain('Sure! Here is the brain page.');
      });

      // Empty / missing --brain value refuses with invalid_params
      await expect(runLint(['--brain=', hostRepo])).rejects.toMatchObject({ code: 'invalid_params' });
      await expect(runLint(['--brain', '--fix', hostRepo])).rejects.toMatchObject({ code: 'invalid_params' });
    });

    // 4. Enclosing monorepo parent directory over subpath registered source without nested .git
    const mono = join(base, 'monorepo');
    initGitRepo(mono);
    const subBrain = join(mono, 'brain');
    mkdirSync(join(subBrain, 'excluded'), { recursive: true });
    mkdirSync(join(subBrain, 'skills', 's1'), { recursive: true });
    writeFileSync(join(subBrain, 'excluded', 'secret.md'), PREAMBLE_PAGE('Mono Excluded'));
    writeFileSync(join(subBrain, 'skills', 's1', 'SKILL.md'), PREAMBLE_PAGE('Mono Skill'));
    const monoDb = join(base, 'mono-db');
    const monoEng = await initPgliteDatastore(monoDb);
    await monoEng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['mono-src', subBrain]);
    await monoEng.setConfig('sync.exclude', JSON.stringify(['excluded/**']));
    await monoEng.disconnect();
    writeJson(join(home, '.gbrain', 'config.json'), { engine: 'pglite', database_path: monoDb, embedding_disabled: true });

    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      await expect(runLint([mono, '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      expect(readFileSync(join(subBrain, 'excluded', 'secret.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      expect(readFileSync(join(subBrain, 'skills', 's1', 'SKILL.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      const roMono = await captureStderr(() => runLint([mono]));
      expect(roMono.stderr).toContain('[lint] warning:');
    });

    // 5. maintenanceConsumerConfig strips Postgres host database_url and survives malformed host config.json
    const mountDirectDb = join(base, 'mount-direct-db');
    const mountDirectRepo = join(base, 'mount-direct-repo');
    initGitRepo(mountDirectRepo);
    mkdirSync(join(mountDirectRepo, 'notes'), { recursive: true });
    const mdEng = await initPgliteDatastore(mountDirectDb);
    try {
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        await mdEng.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [mountDirectRepo, 'default']);
        await mdEng.setConfig('sync.write_through', 'true');
        await claimWorktree(mdEng, 'default', mountDirectRepo);
        await seedManagedPage(mdEng, 'default', 'notes/p1', PREAMBLE_PAGE('Mount Direct 1'));
        await seedManagedPage(mdEng, 'default', 'notes/p2', PREAMBLE_PAGE('Mount Direct 2'));
        await mdEng.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        await disposePersistenceConsumer(mdEng);

        // Postgres host config must not leak database_url / remote_mcp into mounted PGLite consumer config
        writeJson(join(home, '.gbrain', 'config.json'), {
          engine: 'postgres',
          database_url: ['postgres://', 'user', ':', 'testpass', '@10.20.30.40:5432/hostdb'].join(''),
          remote_mcp: { url: 'https://example.test/mcp' },
        });
        await runLintCore({ target: join(mountDirectRepo, 'notes', 'p1.md'), fix: true, engine: mdEng, sourceId: 'default' });
        const cfg = persistenceConsumerConfig(mdEng);
        expect(cfg?.engine).toBe('pglite');
        expect(cfg?.database_path).toBe(mountDirectDb);
        expect(cfg?.database_url).toBeUndefined();
        expect(cfg?.remote_mcp).toBeUndefined();
        await disposePersistenceConsumer(mdEng);

        // Malformed host config.json must not break mounted PGLite maintenance
        writeFileSync(join(home, '.gbrain', 'config.json'), '{malformed json');
        await runLintCore({ target: join(mountDirectRepo, 'notes', 'p2.md'), fix: true, engine: mdEng, sourceId: 'default' });
        expect(readFileSync(join(mountDirectRepo, 'notes', 'p2.md'), 'utf8')).not.toContain('Sure! Here is the brain page.');
        await disposePersistenceConsumer(mdEng);
      });
    } finally {
      await disposePersistenceConsumer(mdEng).catch(() => {});
      await mdEng.disconnect();
    }

    // 6. Malformed config.json fails closed on --fix and warns on read-only; read-only DB warning redacts IPv4 and credentials
    const plainRepo = join(base, 'plain-repo');
    mkdirSync(plainRepo, { recursive: true });
    writeFileSync(join(plainRepo, 'note.md'), PREAMBLE_PAGE('Plain Note'));
    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      writeFileSync(join(home, '.gbrain', 'config.json'), '{bad json');
      await expect(runLint([plainRepo, '--fix'])).rejects.toThrow();
      const roBad = await captureStderr(() => runLint([plainRepo]));
      expect(roBad.stderr).toContain('[lint] warning:');

      const fakeCred = 'syntheticTestToken';
      writeJson(join(home, '.gbrain', 'config.json'), {
        engine: 'postgres',
        database_url: ['postgres://', 'u', ':', fakeCred, '@10.20.30.40:1/db?connect_timeout=1'].join(''),
      });
      const roRedact = await captureStderr(() => runLint([plainRepo]));
      expect(roRedact.stderr).toContain('[lint] warning:');
      expect(roRedact.stderr).not.toContain('10.20.30.40');
      expect(roRedact.stderr).not.toContain(fakeCred);
    });
  }, 120_000);

  test('p2 review security regressions: empty database_path, cross-brain symlinks from classic mount/source, unowned mount clones, and parent source enclosing child source/mount', async () => {
    const base = mkDir('gbrain-pr2-p2-regressions-');
    const home = join(base, 'home');
    const plainRepo = join(base, 'plain-repo');
    mkdirSync(plainRepo, { recursive: true });
    writeFileSync(join(plainRepo, 'note.md'), PREAMBLE_PAGE('Plain Note'));

    // 1. Explicit invalid database_path: "" or null must fail closed and never create ~/.gbrain/brain.pglite
    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      for (const badVal of ['', null]) {
        writeJson(join(home, '.gbrain', 'config.json'), { engine: 'pglite', database_path: badVal });
        await expect(runLint([plainRepo, '--fix'])).rejects.toThrow();
        const ro = await captureStderr(() => runLint([plainRepo]));
        expect(ro.stderr).toContain('[lint] warning:');
        expect(existsSync(join(home, '.gbrain', 'brain.pglite', 'PG_VERSION'))).toBe(false);
        expect(readFileSync(join(plainRepo, 'note.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      }
    });

    // 2. Symlinks & symlink/.. inside a classic mount pointing into managed/strategy=code host or mount B;
    //    and dir/file symlinks inside a classic host source pointing into managed mount under --brain / GBRAIN_BRAIN_ID
    const hostDb = join(base, 'host-db');
    const workADb = join(base, 'work-a-db');
    const workBDb = join(base, 'work-b-db');
    const hostClassicRepo = join(base, 'host-classic');
    const hostManagedRepo = join(base, 'host-managed');
    const workARepo = join(base, 'work-a-repo');
    const workBRepo = join(base, 'work-b-repo');
    for (const d of [hostClassicRepo, hostManagedRepo, workARepo, workBRepo]) initGitRepo(d);
    mkdirSync(join(hostManagedRepo, 'nested'), { recursive: true });
    mkdirSync(join(workBRepo, 'nested'), { recursive: true });
    writeFileSync(join(hostManagedRepo, 'protected.md'), PREAMBLE_PAGE('Host Managed Protected'));
    writeFileSync(join(workBRepo, 'protected.md'), PREAMBLE_PAGE('WorkB Managed Protected'));

    symlinkSync(join(hostManagedRepo, 'nested'), join(workARepo, 'escape_host'));
    symlinkSync(hostManagedRepo, join(workARepo, 'link-to-host'));
    symlinkSync(join(workBRepo, 'nested'), join(workARepo, 'escape_workb'));
    symlinkSync(workBRepo, join(workARepo, 'link-to-workb'));
    symlinkSync(workBRepo, join(hostClassicRepo, 'link-to-workb'));
    symlinkSync(join(workBRepo, 'protected.md'), join(hostClassicRepo, 'link-file.md'));

    const hEng = await initPgliteDatastore(hostDb);
    await hEng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['host-classic', hostClassicRepo]);
    await hEng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['host-managed', hostManagedRepo]);
    await hEng.setConfig('sync.write_through', 'false');
    await seedManagedPage(hEng, 'host-managed', 'protected', PREAMBLE_PAGE('Host Managed Protected'));
    await hEng.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await hEng.disconnect();

    const waEng = await initPgliteDatastore(workADb);
    await waEng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['work-a-src', workARepo]);
    await waEng.disconnect();

    const wbEng = await initPgliteDatastore(workBDb);
    await wbEng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['work-b-src', workBRepo]);
    await wbEng.setConfig('sync.write_through', 'false');
    await seedManagedPage(wbEng, 'work-b-src', 'protected', PREAMBLE_PAGE('WorkB Managed Protected'));
    await wbEng.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await wbEng.disconnect();

    // Also test classic host owning hostClassicRepo for explicit --brain host / GBRAIN_BRAIN_ID=host
    const hostClassicDb = join(base, 'host-classic-db');
    const hcEng = await initPgliteDatastore(hostClassicDb);
    await hcEng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['host-classic', hostClassicRepo]);
    await hcEng.disconnect();

    writeJson(join(home, '.gbrain', 'config.json'), { engine: 'pglite', database_path: hostDb, embedding_disabled: true });
    writeJson(join(home, '.gbrain', 'mounts.json'), {
      version: 1,
      mounts: [
        { id: 'worka', path: workARepo, engine: 'pglite', database_path: workADb, enabled: true },
        { id: 'workb', path: workBRepo, engine: 'pglite', database_path: workBDb, enabled: true },
      ],
    });

    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      await expect(runLint([`${workARepo}/escape_host/../protected.md`, '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      await expect(runLint([join(workARepo, 'link-to-host'), '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      await expect(runLint([`${workARepo}/escape_workb/../protected.md`, '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      await expect(runLint([join(workARepo, 'link-to-workb'), '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      expect(readFileSync(join(hostManagedRepo, 'protected.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      expect(readFileSync(join(workBRepo, 'protected.md'), 'utf8')).toContain('Sure! Here is the brain page.');

      // Classic host source with directory symlink and single-file symlink into managed workb
      writeJson(join(home, '.gbrain', 'config.json'), { engine: 'pglite', database_path: hostClassicDb, embedding_disabled: true });
      await expect(runLint(['--brain', 'host', join(hostClassicRepo, 'link-to-workb'), '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      await expect(runLint(['--brain', 'host', join(hostClassicRepo, 'link-file.md'), '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      await withEnv({ GBRAIN_BRAIN_ID: 'host' }, async () => {
        await expect(runLint([join(hostClassicRepo, 'link-to-workb'), '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
        await expect(runLint([join(hostClassicRepo, 'link-file.md'), '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      });
      // Direct runLintCore on classic engine must also refuse single-file escaping symlink on --fix
      const directClassic = await initPgliteDatastore(hostClassicDb);
      try {
        await expect(runLintCore({ target: join(hostClassicRepo, 'link-file.md'), fix: true, engine: directClassic })).rejects.toMatchObject({ code: 'source_changed' });
      } finally {
        await directClassic.disconnect();
      }
      expect(readFileSync(join(workBRepo, 'protected.md'), 'utf8')).toContain('Sure! Here is the brain page.');
    });

    // 3. Unowned mounted clone & host source beneath enclosing mount path prefix
    const teamClone = join(base, 'team-clone');
    const sharedDir = join(base, 'shared');
    const sharedWorkKb = join(sharedDir, 'work-kb');
    const sharedHostKb = join(sharedDir, 'host-kb');
    mkdirSync(teamClone, { recursive: true });
    mkdirSync(sharedWorkKb, { recursive: true });
    mkdirSync(sharedHostKb, { recursive: true });
    writeFileSync(join(teamClone, 'protected.md'), PREAMBLE_PAGE('Team Clone Protected'));
    writeFileSync(join(sharedHostKb, 'protected.md'), PREAMBLE_PAGE('Shared Host KB Protected'));

    const teamDb = join(base, 'team-db');
    const tEng = await initPgliteDatastore(teamDb);
    await tEng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['team-src', '/other-host/team-clone']);
    await tEng.setConfig('sync.write_through', 'false');
    await tEng.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await tEng.disconnect();

    const sharedWorkDb = join(base, 'shared-work-db');
    const swEng = await initPgliteDatastore(sharedWorkDb);
    await swEng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['sw-src', sharedWorkKb]);
    await swEng.disconnect();

    const sharedHostDb = join(base, 'shared-host-db');
    const shEng = await initPgliteDatastore(sharedHostDb);
    await shEng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['sh-src', sharedHostKb]);
    await shEng.setConfig('sync.write_through', 'false');
    await shEng.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await shEng.disconnect();

    writeJson(join(home, '.gbrain', 'config.json'), { engine: 'pglite', database_path: sharedHostDb, embedding_disabled: true });
    writeJson(join(home, '.gbrain', 'mounts.json'), {
      version: 1,
      mounts: [
        { id: 'team', path: teamClone, engine: 'pglite', database_path: teamDb, enabled: true },
        { id: 'shared-work', path: sharedDir, engine: 'pglite', database_path: sharedWorkDb, enabled: true },
      ],
    });

    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      await expect(runLint([teamClone, '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      await withEnv({ GBRAIN_BRAIN_ID: 'team' }, async () => {
        await expect(runLint([teamClone, '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      });
      await expect(runLint([sharedHostKb, '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      expect(readFileSync(join(teamClone, 'protected.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      expect(readFileSync(join(sharedHostKb, 'protected.md'), 'utf8')).toContain('Sure! Here is the brain page.');
    });

    // 4. Registered parent classic markdown source enclosing nested strategy=code source & mount without nested .git
    const mono = join(base, 'registered-mono');
    initGitRepo(mono);
    const codeSub = join(mono, 'code-sub');
    const mountSub = join(mono, 'team-kb');
    mkdirSync(join(codeSub, 'docs'), { recursive: true });
    mkdirSync(mountSub, { recursive: true });
    writeFileSync(join(codeSub, 'docs', 'guide.md'), PREAMBLE_PAGE('Nested Code Guide'));
    writeFileSync(join(mountSub, 'protected.md'), PREAMBLE_PAGE('Nested Mount Protected'));

    const monoHostDb = join(base, 'mono-host-db');
    const mhEng = await initPgliteDatastore(monoHostDb);
    await mhEng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['mono-root', mono]);
    await mhEng.executeRaw(
      'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3)',
      ['code-sub', codeSub, JSON.stringify({ strategy: 'code' })],
    );
    await mhEng.disconnect();

    writeJson(join(home, '.gbrain', 'config.json'), { engine: 'pglite', database_path: monoHostDb, embedding_disabled: true });
    writeJson(join(home, '.gbrain', 'mounts.json'), {
      version: 1,
      mounts: [{ id: 'mono-mount', path: mountSub, engine: 'pglite', database_path: teamDb, enabled: true }],
    });

    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      await expect(runLint([mono, '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      expect(readFileSync(join(codeSub, 'docs', 'guide.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      expect(readFileSync(join(mountSub, 'protected.md'), 'utf8')).toContain('Sure! Here is the brain page.');
    });
  }, 120_000);

  test('p3 review security regressions: component-walking symlink boundary, unsafe mount propagation, same-brain cross-source, explicit host on enclosed mount, direct runLintCore escape, unknown/invalid --brain', async () => {
    const base = mkDir('gbrain-pr2-p3-sec-');
    const home = join(base, 'home');
    const hostDb = join(base, 'host-db');
    const workADb = join(base, 'work-a-db');
    const workBDb = join(base, 'work-b-db');
    const hostSrcA = join(base, 'host-src-a');
    const hostSrcB = join(base, 'host-src-b');
    const mono = join(base, 'mono');
    const monoMount = join(mono, 'team-kb');
    const workARepo = join(base, 'work-a-repo');
    const workBRepo = join(base, 'work-b-repo');
    const outside = join(base, 'outside');
    const outsideNested = join(outside, 'nested');
    const unsafeDocs = join(home, 'docs');

    for (const d of [hostSrcA, hostSrcB, mono, monoMount, workARepo, join(workBRepo, 'notes'), outsideNested, unsafeDocs]) {
      mkdirSync(d, { recursive: true });
    }
    initGitRepo(hostSrcA);
    initGitRepo(hostSrcB);
    initGitRepo(mono);
    initGitRepo(workARepo);
    initGitRepo(workBRepo);

    writeFileSync(join(hostSrcA, 'code-doc.md'), PREAMBLE_PAGE('Host Src A Code Protected'));
    writeFileSync(join(hostSrcB, 'protected.md'), PREAMBLE_PAGE('Host Src B Protected'));
    writeFileSync(join(workBRepo, 'notes', 'b1.md'), PREAMBLE_PAGE('Work B Protected'));
    writeFileSync(join(monoMount, 'protected.md'), PREAMBLE_PAGE('Mono Enclosed Mount Protected'));
    writeFileSync(join(outside, 'victim.md'), PREAMBLE_PAGE('Outside Victim'));
    writeFileSync(join(unsafeDocs, 'note.md'), PREAMBLE_PAGE('Unsafe Home Docs'));

    const hEng = await initPgliteDatastore(hostDb);
    await hEng.executeRaw(
      'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3)',
      ['host-src-a', hostSrcA, JSON.stringify({ strategy: 'code' })],
    );
    await hEng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['host-src-b', hostSrcB]);
    await hEng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['mono-root', mono]);
    await hEng.disconnect();

    const waEng = await initPgliteDatastore(workADb);
    await waEng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['worka-src', workARepo]);
    await waEng.disconnect();

    const wbEng = await initPgliteDatastore(workBDb);
    await wbEng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['workb-src', workBRepo]);
    await wbEng.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['mono-mount-src', monoMount]);
    await wbEng.setConfig('sync.write_through', 'false');
    await wbEng.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await wbEng.disconnect();

    writeFileSync(join(workBRepo, '.gbrain-mount'), 'workb\n');
    symlinkSync(workBRepo, join(workARepo, 'link-to-workb'));
    symlinkSync(workBRepo, join(hostSrcA, 'link-to-workb'));
    symlinkSync(hostSrcB, join(hostSrcA, 'link-to-srcb'));
    symlinkSync(hostSrcB, join(workARepo, 'link-to-host-srcb'));
    symlinkSync(join(hostSrcB, 'protected.md'), join(workARepo, 'link-to-host-file.md'));
    symlinkSync(outsideNested, join(hostSrcA, 'escape-dir'));
    symlinkSync(unsafeDocs, join(outside, 'link-to-unsafe'));

    writeJson(join(home, '.gbrain', 'config.json'), { engine: 'pglite', database_path: hostDb, embedding_disabled: true });
    writeJson(join(home, '.gbrain', 'mounts.json'), {
      version: 1,
      mounts: [
        { id: 'worka', path: workARepo, engine: 'pglite', database_path: workADb, enabled: true },
        { id: 'workb', path: workBRepo, engine: 'pglite', database_path: workBDb, enabled: true },
        { id: 'mono-mount', path: monoMount, engine: 'pglite', database_path: workBDb, enabled: true },
      ],
    });

    await withEnv({ GBRAIN_HOME: home, HOME: home, GBRAIN_BRAIN_ID: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      // 1. Cross-brain symlink into mount carrying .gbrain-mount & nested path beneath symlink
      await expect(runLint([join(workARepo, 'link-to-workb'), '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      await expect(runLint([join(hostSrcA, 'link-to-workb', 'notes', 'b1.md'), '--fix'])).rejects.toMatchObject({ code: 'source_changed' });

      // 2. Same-brain cross-source directory symlink (dir & nested file)
      await expect(runLint([join(hostSrcA, 'link-to-srcb'), '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      await expect(runLint([join(hostSrcA, 'link-to-srcb', 'protected.md'), '--fix'])).rejects.toMatchObject({ code: 'source_changed' });

      // 3. Cross-brain symlinks even when GBRAIN_BRAIN_ID or --brain selects the destination brain
      await withEnv({ GBRAIN_BRAIN_ID: 'host' }, async () => {
        await expect(runLint([join(workARepo, 'link-to-host-srcb'), '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
        await expect(runLint([join(workARepo, 'link-to-host-file.md'), '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      });
      await expect(runLint(['--brain', 'host', join(workARepo, 'link-to-host-srcb'), '--fix'])).rejects.toMatchObject({ code: 'source_changed' });

      // 4. Explicit --brain host or GBRAIN_BRAIN_ID=host on mount enclosed by parent host source
      await expect(runLint(['--brain', 'host', monoMount, '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      await withEnv({ GBRAIN_BRAIN_ID: 'host' }, async () => {
        await expect(runLint([join(monoMount, 'protected.md'), '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      });

      // 5. Unknown and invalid --brain IDs fail closed even on read-only lint
      await expect(runLint(['--brain', 'no-such-brain', outside])).rejects.toMatchObject({ reason: 'unknown_brain' });
      await expect(runLint(['--brain', 'Bad_Id!', outside])).rejects.toMatchObject({ reason: 'invalid_brain_id' });

      // 6. Direct runLintCore on classic engine refuses parent-dir symlink/.. escape on --fix
      const directClassic = await createEngine({ engine: 'pglite', database_path: hostDb });
      await directClassic.connect({ engine: 'pglite', database_path: hostDb });
      try {
        await expect(runLintCore({
          target: hostSrcA + '/escape-dir/../victim.md',
          fix: true,
          engine: directClassic,
        })).rejects.toMatchObject({ code: 'source_changed' });

        // 8. DB error in findOwner / listAllSources propagates fail-closed instead of becoming owner=null (unscoped)
        await expect(resolveStandaloneOwner(
          hostSrcA,
          false,
          hostSrcA,
          () => Promise.reject(new Error('statement timeout')),
        )).rejects.toThrow('statement timeout');
        const origListAllSources = directClassic.listAllSources.bind(directClassic);
        directClassic.listAllSources = async () => { throw new Error('statement timeout'); };
        try {
          await expect(runLintCore({
            target: hostSrcA,
            fix: true,
            engine: directClassic,
            sourceId: 'host-src-a',
          })).rejects.toThrow('statement timeout');
        } finally {
          directClassic.listAllSources = origListAllSources;
        }

        // 10. DB error reading sync.metafile_pages on --fix must fail closed instead of defaulting to 'typed'
        await directClassic.setConfig('sync.metafile_pages', 'off');
        const nestedMetaDir = join(hostSrcB, 'meta-sub');
        const nestedReadme = join(nestedMetaDir, 'README.md');
        mkdirSync(nestedMetaDir, { recursive: true });
        const readmeOriginal = '---\ntitle: Meta\ntype: note\n---\n\nSure! Here is a draft.\n\n# Meta\n';
        writeFileSync(nestedReadme, readmeOriginal);
        // Healthy control: sync.metafile_pages=off skips nested typed README.md
        const healthyMeta = await runLintCore({ target: nestedMetaDir, fix: true, engine: directClassic, sourceId: 'host-src-b' });
        expect(healthyMeta.total_fixed).toBe(0);
        expect(readFileSync(nestedReadme, 'utf8')).toBe(readmeOriginal);
        // Fault probe: getConfig('sync.metafile_pages') throwing must reject --fix and never mutate README.md
        const origGetConfig = directClassic.getConfig.bind(directClassic);
        directClassic.getConfig = async (key: string) => {
          if (key === 'sync.metafile_pages') throw new Error('statement timeout');
          return origGetConfig(key);
        };
        try {
          await expect(runLintCore({
            target: nestedMetaDir,
            fix: true,
            engine: directClassic,
            sourceId: 'host-src-b',
          })).rejects.toThrow('statement timeout');
          expect(readFileSync(nestedReadme, 'utf8')).toBe(readmeOriginal);
        } finally {
          directClassic.getConfig = origGetConfig;
        }
      } finally {
        await directClassic.disconnect();
      }

      // 9. POSIX paths containing literal backslashes still inspect every symlink hop (cross-source & cross-brain)
      if (process.platform !== 'win32') {
        const slashDir = join(hostSrcA, 'dir\\slash');
        mkdirSync(slashDir, { recursive: true });
        symlinkSync(join(outside, 'victim.md'), join(slashDir, 'escape.md'));
        symlinkSync(join(workBRepo, 'notes', 'b1.md'), join(workARepo, 'link\\to-workb.md'));
        await expect(runLint([join(slashDir, 'escape.md'), '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
        await expect(runLint([join(workARepo, 'link\\to-workb.md'), '--fix'])).rejects.toMatchObject({ code: 'source_changed' });
      }

      // 7. Symlink from outside into an unsafe mount ($HOME) propagates unsafe_mount_boundary fail-closed
      writeJson(join(home, '.gbrain', 'mounts.json'), {
        version: 1,
        mounts: [{ id: 'unsafe-home', path: home, engine: 'pglite', database_path: workADb, enabled: true }],
      });
      await expect(runLint([join(outside, 'link-to-unsafe'), '--fix'])).rejects.toMatchObject({ reason: 'unsafe_mount_boundary' });

      // Verify zero protected files were mutated
      expect(readFileSync(join(hostSrcA, 'code-doc.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      expect(readFileSync(join(workBRepo, 'notes', 'b1.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      expect(readFileSync(join(hostSrcB, 'protected.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      expect(readFileSync(join(monoMount, 'protected.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      expect(readFileSync(join(outside, 'victim.md'), 'utf8')).toContain('Sure! Here is the brain page.');
      expect(readFileSync(join(unsafeDocs, 'note.md'), 'utf8')).toContain('Sure! Here is the brain page.');
    });
  }, 120_000);
});
