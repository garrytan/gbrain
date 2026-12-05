/**
 * GST-5088 Bug 1: unquoted template-syntax YAML frontmatter scalars (Svelte
 * {@render ...} / {#if ...}, Liquid/Jinja {% ... %}, bracketed prose [WIP] ...)
 * must recover by quoting with zero silent data loss, while genuinely unclosed
 * flow collections and protected-key hazards stay held.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyImportHold, parseMarkdown } from '../src/core/markdown.ts';
import { isPrivatePage } from '../src/core/search/private-visibility.ts';
import { operations } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { screenImportContent } from '../src/core/import-screen.ts';
import { managedImportContent } from '../src/core/persistence/import-prepare.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { makeGitFixture } from './helpers/git-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');

const SVELTE_TEMPLATE_TITLES = [
  '{@render ...}',
  '{@html ...}',
  '{@attach ...}',
  '{@const ...}',
  '{@debug ...}',
  '{#if ...}',
  '{#each ...}',
  '{#key ...}',
  '{#await ...}',
  '{#snippet ...}',
  '{@render} tag',
  '{@render snippet({ a: 1 })}',
  '{#each items as { id, name }}',
  '{% liquid %}',
  '{{ name }} guide',
  '[WIP] Migration guide',
  '[Docs](https://example.com)',
  '{foo} and {bar}',
  '%percent value',
] as const;

const UNCLOSED_OR_BROKEN_FLOW = [
  'tags: [a, b',
  'tags: [',
  'title: [unclosed',
  'meta: {a: 1',
  'title: {@render ...',
  'tags: [a, "b" c]',
  'meta: {a: 1, b: 2: 3}',
] as const;

const doc = (block: string, body = 'Body text.\n') => `---\n${block}\n---\n\n${body}`;

async function runCli(
  args: string[],
  env: Record<string, string>,
  timeoutMs = 120_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith('GBRAIN_')),
  ) as Record<string, string>;
  const proc = Bun.spawn(['bun', 'run', `${REPO}/src/cli.ts`, ...args], {
    cwd: REPO,
    env: { ...base, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const killer = setTimeout(() => {
    try { proc.kill('SIGKILL'); } catch { /* already dead */ }
  }, timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(killer);
  }
}

describe('GST-5088 Bug 1: closed template/bracket YAML frontmatter scalars', () => {
  let memEngine: PGLiteEngine;
  let gitEngine: PGLiteEngine;
  let gitHome: string;

  beforeAll(async () => {
    memEngine = new PGLiteEngine();
    await memEngine.connect({ database_url: '' });
    await memEngine.initSchema();

    gitHome = mkdtempSync(join(tmpdir(), 'gbrain-svelte-git-'));
    gitEngine = new PGLiteEngine();
    await gitEngine.connect({ engine: 'pglite', database_path: join(gitHome, 'brain.pglite') });
    await gitEngine.initSchema();
  }, 120_000);

  afterAll(async () => {
    await disposePersistenceConsumer(gitEngine);
    await gitEngine.disconnect();
    await memEngine.disconnect();
    rmSync(gitHome, { recursive: true, force: true });
  }, 60_000);

  test('all Svelte template-syntax and closed bracket titles recover by quoting across every screen', async () => {
    for (let i = 0; i < SVELTE_TEMPLATE_TITLES.length; i++) {
      const title = SVELTE_TEMPLATE_TITLES[i]!;
      const content = doc(`title: ${title}\ntype: concept`, `Reference for ${title}.\n`);
      const path = `docs/template-${i}.md`;
      const slug = `docs/template-${i}`;

      const parsed = parseMarkdown(content, path, { validate: true });
      expect(classifyImportHold(parsed)).toBeNull();
      expect(parsed.title).toBe(title);
      expect(parsed.compiled_truth).toContain(`Reference for ${title}.`);
      expect(parsed.warnings?.some(w => w.code === 'FRONTMATTER_RECOVERED' && w.key === 'title')).toBe(true);

      const screened = screenImportContent({ content, path, expectedSlug: slug });
      expect(screened.status).toBe('importable');

      expect(() => managedImportContent(path, Buffer.from(content))).not.toThrow();

      const res = await importFromContent(memEngine, slug, content, { noEmbed: true });
      expect(res.status).toBe('imported');
      expect(res.error).toBeUndefined();
      const saved = await memEngine.getPage(slug);
      expect(saved?.title).toBe(title);
    }
  }, 60_000);

  test('genuinely unclosed flow collections and malformed flow mappings stay held', () => {
    for (const line of UNCLOSED_OR_BROKEN_FLOW) {
      const parsed = parseMarkdown(doc(`${line}\ntype: note`), 'docs/broken.md', { validate: true });
      const hold = classifyImportHold(parsed);
      expect(hold).toMatchObject({ code: 'invalid_frontmatter', reason: 'needs_interpretation' });
    }
  });

  test('protected frontmatter keys with template scalars stay held as ambiguous_protected_key, and sibling visibility stays private', async () => {
    for (const block of [
      'tags: [a, "b" c] # migrated',
      'tags: [a, "b" c] # note [x]',
      'meta: {a: 1, "b" c} # migrated',
      'tags: [one, two # ] to be closed later',
      'tags: [one, "two] three" four',
      "tags: [one, 'two] three' four",
      'tags: [one, "two\\" ] three" four',
      'title: {@render hero()} # TODO rename',
    ]) {
      const parsed = parseMarkdown(doc(block), 'docs/malformed-comment.md', { validate: true });
      expect(classifyImportHold(parsed)).toMatchObject({ code: 'invalid_frontmatter', reason: 'needs_interpretation' });
    }
    expect(parseMarkdown(doc('title: [WIP] Fix #42'), 'docs/wip-hash.md', { validate: true }).title).toBe('[WIP] Fix #42');
    expect(parseMarkdown(doc('title: [Docs](https://example.com#section)'), 'docs/anchor.md', { validate: true }).title).toBe('[Docs](https://example.com#section)');
    expect(parseMarkdown(doc("title: [Don't panic] Guide"), 'docs/apostrophe.md', { validate: true }).title).toBe("[Don't panic] Guide");

    for (const block of ['visibility: {@render ...}', 'readable_by: {#if ...}', 'access: [WIP] private']) {
      const parsed = parseMarkdown(doc(block), 'docs/protected.md', { validate: true });
      expect(classifyImportHold(parsed)).toMatchObject({ code: 'invalid_frontmatter', reason: 'ambiguous_protected_key' });
    }
    const privateRecovered = parseMarkdown(doc('title: {@render ...}\nvisibility: private'), 'docs/private-render.md', { validate: true });
    expect(classifyImportHold(privateRecovered)).toBeNull();
    expect(privateRecovered.title).toBe('{@render ...}');
    expect(isPrivatePage({ type: privateRecovered.type, frontmatter: privateRecovered.frontmatter })).toBe(true);

    const putPage = operations.find(op => op.name === 'put_page')!;
    const ctx: OperationContext = {
      engine: memEngine,
      config: { engine: 'pglite' },
      sourceId: 'default',
      remote: true,
      dryRun: false,
      logger: { info() {}, warn() {}, error() {} },
    };
    const okRes = await putPage.handler(ctx, {
      slug: 'docs/remote-render',
      content: doc('title: {@render ...}\ntype: concept', 'Remote render body.\n'),
      no_embed: true,
    }) as Record<string, unknown>;
    expect(okRes.slug).toBe('docs/remote-render');
    const saved = await memEngine.getPage('docs/remote-render');
    expect(saved?.title).toBe('{@render ...}');

    await expect(putPage.handler(ctx, {
      slug: 'docs/remote-protected',
      content: doc('visibility: {@render ...}\ntype: concept', 'Blocked.\n'),
      no_embed: true,
    })).rejects.toThrow(/Invalid YAML frontmatter/);
  }, 60_000);

  test('gbrain import exits 0 on a repo-less PGLite brain with Svelte docs and surfaces a clean non-fatal note', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-svelte-repoless-'));
    const docsDir = mkdtempSync(join(tmpdir(), 'gbrain-svelte-docs-'));
    try {
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(
        join(home, '.gbrain', 'config.json'),
        JSON.stringify({
          engine: 'pglite',
          database_path: join(home, '.gbrain', 'brain.pglite'),
          embedding_dimensions: 1536,
        }) + '\n',
      );
      mkdirSync(join(docsDir, 'template-syntax'), { recursive: true });
      writeFileSync(join(docsDir, 'overview.md'), doc('title: Overview\ntype: concept', 'Normal doc.\n'));
      for (let i = 0; i < 10; i++) {
        const title = SVELTE_TEMPLATE_TITLES[i]!;
        writeFileSync(
          join(docsDir, 'template-syntax', `${String(i).padStart(2, '0')}-tag.md`),
          doc(`title: ${title}`, `Details about ${title}.\n`),
        );
      }
      const env = { HOME: home, GBRAIN_HOME: home };
      const init = await runCli(['init', '--migrate-only'], env);
      expect(init.exitCode).toBe(0);

      const imported = await runCli(['import', docsDir, '--no-embed', '--json'], env);
      expect(imported.exitCode).toBe(0);
      expect(imported.stdout.trim().split('\n')).toHaveLength(1);
      const payload = JSON.parse(imported.stdout);
      expect(payload).toMatchObject({ status: 'success', imported: 11, errors: 0, failures: [] });
      expect(imported.stderr).toContain('recovered unquoted YAML frontmatter');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(docsDir, { recursive: true, force: true });
    }
  }, 180_000);

  test('git-backed managed sync imports Svelte docs with exact titles and zero holds', async () => {
    const repo = join(gitHome, 'repo');
    await withEnv({ GBRAIN_HOME: gitHome, GBRAIN_SYNC_FAILURES_DIR: gitHome }, async () => {
      mkdirSync(join(repo, 'docs'), { recursive: true });
      await makeGitFixture(repo);
      writeFileSync(join(repo, 'docs', 'render.md'), doc('title: {@render ...}\ntype: concept', 'Render tag docs.\n'));
      writeFileSync(join(repo, 'docs', 'if.md'), doc('title: {#if ...}\ntype: concept', 'If block docs.\n'));
      execFileSync('git', ['-C', repo, 'add', '.']);
      execFileSync('git', ['-C', repo, 'commit', '-qm', 'add template syntax docs']);
      await gitEngine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await gitEngine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", ['svelte-src', repo]);
      await claimWorktree(gitEngine, 'svelte-src', repo);
      await gitEngine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

      const result = await performManagedSync(gitEngine, { sourceId: 'svelte-src', noPull: true, noEmbed: true, noExtract: true });
      expect(result.status).not.toBe('blocked_by_failures');
      expect(result.held ?? []).toEqual([]);
      const renderPage = await gitEngine.readPageSnapshot('docs/render', { sourceId: 'svelte-src' });
      const ifPage = await gitEngine.readPageSnapshot('docs/if', { sourceId: 'svelte-src' });
      expect(renderPage?.page.title).toBe('{@render ...}');
      expect(ifPage?.page.title).toBe('{#if ...}');
    });

    // Managed git-backed gbrain import also reports recovered YAML frontmatter on stderr.
    const managedHome = mkdtempSync(join(tmpdir(), 'gbrain-svelte-managed-cli-'));
    const managedRepo = join(managedHome, 'repo');
    const importDocs = join(managedHome, 'incoming');
    try {
      mkdirSync(join(managedHome, '.gbrain'), { recursive: true });
      writeFileSync(
        join(managedHome, '.gbrain', 'config.json'),
        JSON.stringify({
          engine: 'pglite',
          database_path: join(managedHome, '.gbrain', 'brain.pglite'),
          embedding_dimensions: 1536,
        }) + '\n',
      );
      mkdirSync(managedRepo, { recursive: true });
      await makeGitFixture(managedRepo);
      mkdirSync(importDocs, { recursive: true });
      writeFileSync(join(importDocs, 'snippet.md'), doc('title: {#snippet row()}\ntype: concept', 'Snippet docs.\n'));

      const env = { HOME: managedHome, GBRAIN_HOME: managedHome };
      expect((await runCli(['init', '--migrate-only'], env)).exitCode).toBe(0);
      const setupEng = new PGLiteEngine();
      await setupEng.connect({ engine: 'pglite', database_path: join(managedHome, '.gbrain', 'brain.pglite') });
      try {
        await setupEng.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await setupEng.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", ['managed-svelte', managedRepo]);
        await setupEng.setConfig('sync.write_through', 'true');
        await withEnv({ HOME: managedHome, GBRAIN_HOME: managedHome }, () => claimWorktree(setupEng, 'managed-svelte', managedRepo));
        await setupEng.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      } finally {
        await setupEng.disconnect();
      }

      const managedImp = await runCli(['import', importDocs, '--source', 'managed-svelte', '--no-embed', '--json'], env);
      expect(managedImp.exitCode).toBe(0);
      const payload = JSON.parse(managedImp.stdout);
      expect(payload).toMatchObject({ status: 'success', imported: 1, errors: 0 });
      expect(managedImp.stderr).toContain('recovered unquoted YAML frontmatter');
    } finally {
      rmSync(managedHome, { recursive: true, force: true });
    }
  }, 180_000);
});
