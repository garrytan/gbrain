/**
 * #12637: interrupted first full sync and plain-directory sync must propagate total: files.length
 * on ImportAbortError so partial results report remaining file counts instead of imported/imported.
 *
 * Serial: importFile spy is process-wide.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import * as importFiles from '../src/core/import-file.ts';
import { performSync } from '../src/commands/sync.ts';
import { printSyncResult } from '../src/commands/sync/report.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-partial-total-12637-'));
const gitRoot = join(home, 'git-repo');
const plainRoot = join(home, 'plain-dir');
let engine: PGLiteEngine;

const isolated = (fn: () => Promise<void>) =>
  withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_MAX_CONNECTIONS: undefined }, fn);

beforeAll(async () => isolated(async () => {
  mkdirSync(gitRoot, { recursive: true });
  mkdirSync(plainRoot, { recursive: true });
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  for (let i = 0; i < 8; i++) {
    writeFileSync(join(gitRoot, `page-${i}.md`), `---\ntype: note\ntitle: Page ${i}\n---\n\nPartial-total git fixture ${i}.\n`);
  }
  for (let i = 0; i < 5; i++) {
    writeFileSync(join(plainRoot, `note-${i}.md`), `---\ntype: note\ntitle: Plain ${i}\n---\n\nPartial-total plain fixture ${i}.\n`);
  }
  execFileSync('git', ['init', '-q', gitRoot]);
  execFileSync('git', ['-C', gitRoot, 'add', '.']);
  execFileSync('git', ['-C', gitRoot, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'fixture']);
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [gitRoot]);
  await engine.executeRaw("INSERT INTO sources (id, name, local_path) VALUES ('plain-src', 'plain-src', $1)", [plainRoot]);
}), 60_000);

afterAll(async () => {
  await engine?.disconnect();
  rmSync(home, { recursive: true, force: true });
});

test('interrupted first full git sync reports imported 1 of 8 file(s), not 1 of 1', () => isolated(async () => {
  const controller = new AbortController();
  const original = importFiles.importFile;
  const spy = spyOn(importFiles, 'importFile').mockImplementation(async (...args) => {
    const res = await original(...args);
    controller.abort(new Error('SIGINT'));
    return res;
  });
  try {
    const result = await performSync(engine, {
      repoPath: gitRoot, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1, signal: controller.signal,
    });
    expect(result.status).toBe('partial');
    expect(result.filesImported).toBe(1);
    expect(result.added + result.modified).toBe(8);
    let out = '';
    printSyncResult(result, { write: (s: string) => { out += s; return true; } } as unknown as NodeJS.WriteStream);
    expect(out).toContain('imported 1 of 8 file(s)');
  } finally {
    spy.mockRestore();
  }
}), 30_000);

test('interrupted plain-directory sync reports imported 1 of 5 file(s), not 1 of 1', () => isolated(async () => {
  const controller = new AbortController();
  const original = importFiles.importFile;
  const spy = spyOn(importFiles, 'importFile').mockImplementation(async (...args) => {
    const res = await original(...args);
    controller.abort(new Error('SIGINT'));
    return res;
  });
  try {
    const result = await performSync(engine, {
      repoPath: plainRoot, sourceId: 'plain-src', noPull: true, noEmbed: true, noExtract: true, concurrency: 1, signal: controller.signal,
    });
    expect(result.status).toBe('partial');
    expect(result.filesImported).toBe(1);
    expect(result.added + result.modified).toBe(5);
    let out = '';
    printSyncResult(result, { write: (s: string) => { out += s; return true; } } as unknown as NodeJS.WriteStream);
    expect(out).toContain('imported 1 of 5 file(s)');
  } finally {
    spy.mockRestore();
  }
}), 30_000);
