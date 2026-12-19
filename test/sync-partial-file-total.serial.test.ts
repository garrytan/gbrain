/**
 * #12637: a first sync (the full import) stopped by Ctrl-C or --timeout reported its imported count as the total:
 * "Sync PARTIAL at <initial>: imported 116 of 116 file(s)" for a 400-file repo, `added: 116` under --json. The
 * interrupted import now carries the number of files it set out to import, and the partial uses it.
 *
 * Serial: the importFile spy is process-wide.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import * as importFiles from '../src/core/import-file.ts';
import { performSync } from '../src/commands/sync.ts';
import { printSyncResult } from '../src/commands/sync/report.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-partial-total-'));
const root = join(home, 'repo');
let engine: PGLiteEngine;
const isolated = (fn: () => Promise<void>) => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_MAX_CONNECTIONS: undefined }, fn);

beforeAll(async () => isolated(async () => {
  execFileSync('mkdir', ['-p', root, join(home, '.gbrain')]);
  for (let i = 0; i < 8; i++) writeFileSync(join(root, `page-${i}.md`), `---\ntype: note\ntitle: Page ${i}\n---\n\nA partial-total fixture body ${i}.\n`);
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'fixture']);
  engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
  await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [root]);
}), 60_000);
afterAll(async () => { await engine?.disconnect(); rmSync(home, { recursive: true, force: true }); });

test('a first sync stopped after one file reports 1 of 8 files, not 1 of 1', () => isolated(async () => {
  const controller = new AbortController();
  const original = importFiles.importFile;
  const spy = spyOn(importFiles, 'importFile').mockImplementation(async (...args) => {
    const result = await original(...args);
    controller.abort(new Error('SIGINT'));
    return result;
  });
  try {
    const result = await performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1, signal: controller.signal });
    expect(result.status).toBe('partial');
    expect(result.filesImported).toBe(1);
    expect(result.added + result.modified).toBe(8);
    let out = '';
    printSyncResult(result, { write: (s: string) => { out += s; return true; } } as unknown as NodeJS.WriteStream);
    expect(out).toContain('imported 1 of 8 file(s)');
  } finally { spy.mockRestore(); }
}), 30_000);
