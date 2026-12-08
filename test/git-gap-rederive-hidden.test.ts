import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { exportBodyLedger, inlineExportMarkdown, readExportPage, readExportWithdrawals } from '../src/core/export-snapshot.ts';
import { censusGitGap, type GitGapPage } from '../src/commands/sources-git-gap.ts';

// A live page marked in needs_rederive (a page purge) is hidden from export reads; the git-gap census must skip it, not abort.

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' } });
}

describe('git-gap census with a rederive-hidden live page', () => {
  let engine: PGLiteEngine;
  let root = '';
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'git-gap-rederive-')));
  }, 60000);
  afterAll(async () => { await engine.disconnect(); rmSync(root, { recursive: true, force: true }); });

  test('the hidden page is skipped and the census completes', async () => {
    git(root, 'init', '-q');
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    for (const slug of ['notes/plain', 'notes/hidden']) {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `Body of ${slug}.`, timeline: '' });
      const markdown = await engine.transaction(async tx => {
        const [key] = await tx.executeRaw<{ id: string; source_id: string; slug: string }>("SELECT id::text, source_id, slug FROM pages WHERE source_id='default' AND slug=$1", [slug]);
        return inlineExportMarkdown(await readExportPage(tx, key!, await readExportWithdrawals(tx, 'default')));
      });
      mkdirSync(dirname(join(root, `${slug}.md`)), { recursive: true });
      writeFileSync(join(root, `${slug}.md`), markdown);
    }
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'first');
    await engine.executeRaw("INSERT INTO needs_rederive(derived_table, derived_id, source_id, reason) SELECT 'pages', id::text, 'default', 'page purge' FROM pages WHERE slug='notes/hidden'");
    const pages: GitGapPage[] = [];
    let error: unknown = null;
    let census: unknown = null;
    try { census = await censusGitGap(engine, 'default', { sample: 0, evidence: true, collect: page => { pages.push(page); } }); } catch (e) { error = e; }
    expect(error).toBeNull();
    expect(census).toMatchObject({ complete: true });
  }, 120000);
});
