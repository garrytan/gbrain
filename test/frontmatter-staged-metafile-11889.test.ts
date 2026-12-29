import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runFrontmatter } from '../src/commands/frontmatter.ts';
import { installHook } from '../src/commands/frontmatter-install-hook.ts';
import { currentExitCode, _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'fm-staged-meta-')); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

async function validateStaged(cwd: string): Promise<{ verdict: number; json: { files_failed: number; results: Array<{ path: string }> } }> {
  const logOrig = console.log;
  const errOrig = console.error;
  const prev = process.exitCode;
  const out: string[] = [];
  _resetCliExitVerdictForTests();
  console.log = (...a: unknown[]) => { out.push(a.map(String).join(' ')); };
  console.error = () => {};
  try { await runFrontmatter(['validate', '--staged', '--json'], { cwd }); } finally {
    console.log = logOrig;
    console.error = errOrig;
  }
  const verdict = currentExitCode();
  _resetCliExitVerdictForTests();
  process.exitCode = prev ?? 0;
  return { verdict, json: JSON.parse(out.join('\n')) };
}

test('validate --staged skips plain root AGENTS.md but still fails a malformed page', async () => {
  const dir = join(tmp, 'repo');
  mkdirSync(join(dir, 'notes'), { recursive: true });
  execFileSync('git', ['init', '-q', dir]);
  writeFileSync(join(dir, 'AGENTS.md'), '# Agents\n\nplain notes\n');
  writeFileSync(join(dir, 'notes', 'bad.md'), '---\ntitle: [unclosed\n---\nbody\n');
  execFileSync('git', ['-C', dir, 'add', 'AGENTS.md', 'notes/bad.md']);
  const r = await validateStaged(dir);
  expect(r.json.results.filter(x => x.path === 'AGENTS.md')).toEqual([]);
  expect(r.json.files_failed).toBe(1);
  expect(r.verdict).toBe(1);

  execFileSync('git', ['-C', dir, 'rm', '-q', '--cached', 'notes/bad.md']);
  const only = await validateStaged(dir);
  expect(only.verdict).toBe(0);
});

test('validate --staged skips a plain AGENTS.md at the root of a subdirectory source', async () => {
  const dir = join(tmp, 'repo2');
  mkdirSync(join(dir, 'brain', 'notes'), { recursive: true });
  execFileSync('git', ['init', '-q', dir]);
  installHook(join(dir, 'brain'), false);
  writeFileSync(join(dir, 'brain', 'AGENTS.md'), '# Agents\n\nplain notes\n');
  writeFileSync(join(dir, 'brain', 'notes', 'AGENTS.md'), '# Nested page\n');
  execFileSync('git', ['-C', dir, 'add', 'brain/AGENTS.md', 'brain/notes/AGENTS.md']);
  const r = await validateStaged(dir);
  expect(r.json.results.map(x => x.path)).toEqual(['brain/notes/AGENTS.md']);
});
