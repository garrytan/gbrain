/**
 * An incremental `gbrain sync` killed between its page commits and the end of
 * its inline link/timeline extraction must not leave the old edges in place:
 * the next sync re-derives the pages of the range that were never extracted.
 *
 * Each case SIGKILLs a child process at a fixed engine call:
 *  - `logIngest`: the first call after the bookmark write on master;
 *  - `getPage` of the second changed page: one page committed, the rest not.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';
import { performSync } from '../src/commands/sync.ts';
import { extractStaleFromDB } from '../src/commands/extract.ts';

const REPO = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const root = mkdtempSync(join(tmpdir(), 'gbrain-sync-resume-links-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const NAMES = ['alpha', 'bravo', 'charlie', 'delta'];
function write(vault: string, target: string, event: string): void {
  mkdirSync(join(vault, 'people'), { recursive: true });
  for (const name of NAMES) {
    writeFileSync(join(vault, 'people', `${name}-example.md`),
      `---\ntype: person\ntitle: ${name} example\n---\n${name} works with [the target](${target}-example.md).\n\n<!-- timeline -->\n- **2024-03-05** | ${name} ${event}\n`);
  }
  for (const name of ['old', 'new']) {
    writeFileSync(join(vault, 'people', `${name}-example.md`), `---\ntype: person\ntitle: ${name} example\n---\nThe ${name} target.\n`);
  }
}
function commit(vault: string): void {
  const git = (...args: string[]) => execFileSync('git', ['-C', vault, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { stdio: 'pipe' });
  git('add', '-A');
  git('commit', '-q', '-m', 'edit');
}

const CHILD = `
  import { PGLiteEngine } from '${REPO}/src/core/pglite-engine.ts';
  import { performSync } from '${REPO}/src/commands/sync.ts';
  const method = process.env.TEST_KILL_AT, original = PGLiteEngine.prototype[method], changed = new Set();
  PGLiteEngine.prototype[method] = function (...args) {
    if (method === 'getPage') {
      if (/^people\\/(alpha|bravo|charlie|delta)-example$/.test(String(args[0]))) changed.add(String(args[0]));
      if (changed.size < 2) return original.apply(this, args);
    }
    process.kill(process.pid, 'SIGKILL');
    return new Promise(() => {});
  };
  const engine = new PGLiteEngine();
  await engine.connect({ database_path: process.env.TEST_DB });
  await performSync(engine, { repoPath: process.env.TEST_VAULT, noPull: true, noEmbed: true });
`;

async function killedThenRerun(id: string, killAt: string) {
  const dir = join(root, id), vault = join(dir, 'vault'), home = join(dir, 'home'), db = join(dir, 'brain.pglite');
  mkdirSync(home, { recursive: true });
  write(vault, 'old', 'joined the old team');
  execFileSync('git', ['init', '-q', '-b', 'main', vault]);
  commit(vault);
  const sync = (engine: PGLiteEngine) => withEnv({ GBRAIN_HOME: home }, () => performSync(engine, { repoPath: vault, noPull: true, noEmbed: true }));
  let engine = new PGLiteEngine();
  await engine.connect({ database_path: db });
  await engine.initSchema();
  await sync(engine);
  await withEnv({ GBRAIN_HOME: home }, () => extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true }));
  await engine.disconnect();

  write(vault, 'new', 'moved to the new team');
  commit(vault);
  const child = Bun.spawn(['bun', '-e', CHILD], {
    cwd: REPO, stdout: 'ignore', stderr: 'ignore',
    env: { ...process.env, GBRAIN_HOME: home, TEST_DB: db, TEST_VAULT: vault, TEST_KILL_AT: killAt },
  });
  await child.exited;
  expect(child.signalCode).toBe('SIGKILL');

  engine = new PGLiteEngine();
  await engine.connect({ database_path: db });
  try {
    // A sync lock row left by the dead process belongs to nobody.
    await engine.executeRaw('DELETE FROM gbrain_cycle_locks').catch(() => {});
    await sync(engine);
    const links = await engine.executeRaw<{ edge: string }>(
      `SELECT f.slug || ' -> ' || t.slug AS edge FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id ORDER BY 1`);
    const timeline = await engine.executeRaw<{ summary: string }>('SELECT summary FROM timeline_entries ORDER BY summary');
    expect(links.map(r => r.edge)).toEqual(NAMES.map(n => `people/${n}-example -> people/new-example`));
    expect(timeline.map(r => r.summary)).toEqual(NAMES.map(n => `${n} moved to the new team`));
  } finally {
    await engine.disconnect();
  }
}

describe('incremental sync rerun after a kill', () => {
  test('re-derives links and timeline when the kill came after the last page commit', async () => {
    await killedThenRerun('after-imports', 'logIngest');
  }, 180_000);

  test('re-derives links and timeline of the pages committed before a mid-import kill', async () => {
    await killedThenRerun('mid-import', 'getPage');
  }, 180_000);
});
