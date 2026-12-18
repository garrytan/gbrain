/**
 * A process started without GBRAIN_FTS_LANGUAGE searches a non-English brain in the language the brain was stamped
 * with, not in 'english'.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: on a brain created with GBRAIN_FTS_LANGUAGE=portuguese, `gbrain search` run with no variable (as an
 *    MCP client's `gbrain serve`, the autopilot daemon or cron run) finds a page by a word it contains
 *    (`brincavam`) and by another form of it (`brincar`). An explicit GBRAIN_FTS_LANGUAGE still wins.
 *    adoptBrainFtsLanguage takes the stamped configuration only when the variable is unset, and leaves a database
 *    without the schema on the default.
 * 2. Fails when: the CLI startup leaves the process on the 'english' default, so the query is tokenized with the
 *    English parser against Portuguese vectors and the search answers "No results ... a true negative".
 * 3. Existing coverage: test/fts-language*.test.ts and reindex tests set the variable in the process under test;
 *    none reads a stamped brain from a process without it.
 * 4. Seams: none. Real CLI subprocesses with a hermetic GBRAIN_HOME; in-memory PGLite engines whose schemas are built
 *    under each language (GBRAIN_PGLITE_SNAPSHOT off: the stress runner's snapshot is an 'english' schema).
 */
import { afterAll, beforeAll, describe, expect, test as testRaw } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import * as fts from '../src/core/fts-language.ts';
import { withEnv } from './helpers/with-env.ts';

// PGLite cold start + initSchema in a subprocess takes 5-20 s on a loaded machine.
function test(name: string, fn: () => void | Promise<unknown>): void {
  testRaw(name, fn, 240_000);
}

const REPO_ROOT = join(import.meta.dir, '..');

async function runCli(args: string[], home: string, extraEnv: Record<string, string> = {}, stdin?: string) {
  const proc = Bun.spawn(['bun', 'run', join(REPO_ROOT, 'src', 'cli.ts'), ...args], {
    env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home, ...extraEnv },
    cwd: home,
    stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode };
}

const PT = { GBRAIN_FTS_LANGUAGE: 'portuguese' };

let ptEngine: PGLiteEngine; // schema built under GBRAIN_FTS_LANGUAGE=portuguese
let enEngine: PGLiteEngine; // schema built without the variable
let bareEngine: PGLiteEngine; // no schema

beforeAll(async () => {
  ptEngine = new PGLiteEngine();
  enEngine = new PGLiteEngine();
  bareEngine = new PGLiteEngine();
  for (const [engine, lang] of [[ptEngine, 'portuguese'], [enEngine, undefined]] as const) {
    await withEnv({ GBRAIN_FTS_LANGUAGE: lang, GBRAIN_PGLITE_SNAPSHOT: undefined }, async () => {
      fts.resetFtsLanguageCache();
      await engine.connect({});
      await engine.initSchema();
    });
  }
  await withEnv({ GBRAIN_PGLITE_SNAPSHOT: undefined }, () => bareEngine.connect({}));
  fts.resetFtsLanguageCache();
}, 240_000);

afterAll(async () => {
  fts.resetFtsLanguageCache();
  await ptEngine.disconnect();
  await enEngine.disconnect();
  await bareEngine.disconnect();
});

describe('a brain stamped with a non-English FTS language', () => {
  test('a process without GBRAIN_FTS_LANGUAGE finds its words; an explicit variable still wins', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-fts-stamped-'));
    try {
      expect((await runCli(['init', '--pglite', '--no-embedding'], home, PT)).exitCode).toBe(0);
      const put = await runCli(['put', 'notes/parque', '--content-origin', 'user_said'], home, PT,
        '---\ntitle: Parque\n---\nAs criancas brincavam no parque central.\n');
      expect(put.exitCode, put.stderr).toBe(0);

      for (const word of ['brincavam', 'brincar']) {
        const r = await runCli(['search', word], home);
        expect(r.exitCode, r.stderr).toBe(0);
        expect(r.stdout).toContain('notes/parque');
      }
      // Control: the variable is still the operator's override (reindex-search-vector reads its target from it).
      const explicit = await runCli(['search', 'brincavam'], home, { GBRAIN_FTS_LANGUAGE: 'english' });
      expect(explicit.stdout).not.toContain('notes/parque');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('without the variable the process adopts the stamped language; an explicit variable wins', async () => {
    expect(typeof fts.adoptBrainFtsLanguage).toBe('function');
    for (const [engine, expected] of [[ptEngine, 'portuguese'], [enEngine, 'english'], [bareEngine, 'english']] as const) {
      await withEnv({ GBRAIN_FTS_LANGUAGE: undefined }, async () => {
        fts.resetFtsLanguageCache();
        await fts.adoptBrainFtsLanguage(engine, process.env.GBRAIN_FTS_LANGUAGE);
        expect(fts.getFtsLanguage()).toBe(expected);
      });
    }
    await withEnv({ GBRAIN_FTS_LANGUAGE: 'english' }, async () => {
      fts.resetFtsLanguageCache();
      await fts.adoptBrainFtsLanguage(ptEngine, process.env.GBRAIN_FTS_LANGUAGE);
      expect(fts.getFtsLanguage()).toBe('english');
    });
  });
});
