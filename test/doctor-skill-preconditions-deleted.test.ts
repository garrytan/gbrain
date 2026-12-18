/**
 * doctor's skill_preconditions check: `requires: dir:<path>` and `pages:<n>`
 * counted soft-deleted pages, while bare `source` counts live pages only
 * (#4278). A skill whose corpus had been deleted was reported "all met", the
 * exact case preconditions exist to catch (a skill running on an empty corpus).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { skillPreconditionsCheck } from '../src/commands/doctor/skill-checks.ts';

describe('skill preconditions count live pages only', () => {
  let engine: import('../src/core/pglite-engine.ts').PGLiteEngine;
  const dirs: string[] = [];
  beforeAll(async () => {
    const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });
  afterAll(async () => {
    await engine.disconnect();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });

  function skillsDir(requires: string[]): string {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-precond-deleted-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'needs-conversations'));
    writeFileSync(join(dir, 'needs-conversations', 'SKILL.md'),
      `---\nname: needs-conversations\ndescription: test skill\nrequires:\n${requires.map(r => `  - ${r}`).join('\n')}\n---\n\n# needs-conversations\n`);
    return dir;
  }

  test('a dir: and a pages: precondition met only by deleted pages are not met', async () => {
    await engine.putPage('notes/keep', { type: 'note', title: 'Keep', compiled_truth: 'other corpus' }, { sourceId: 'default' });
    for (const slug of ['conversations/a', 'conversations/b']) {
      await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'chat' }, { sourceId: 'default' });
    }
    const dirCheck = skillsDir(['dir:conversations/']);
    const pagesCheck = skillsDir(['pages:3']);
    expect((await skillPreconditionsCheck(dirCheck, engine as never)).message).toContain('all met');
    expect((await skillPreconditionsCheck(pagesCheck, engine as never)).message).toContain('all met');

    for (const slug of ['conversations/a', 'conversations/b']) await engine.softDeletePage(slug, { sourceId: 'default' });

    const afterDir = await skillPreconditionsCheck(dirCheck, engine as never);
    expect(afterDir.message).not.toContain('all met');
    expect(afterDir.message).toContain('needs-conversations: dir:conversations/');
    const afterPages = await skillPreconditionsCheck(pagesCheck, engine as never);
    expect(afterPages.message).not.toContain('all met');
    expect(afterPages.message).toContain('needs-conversations: pages:3');
  }, 60_000);
});
