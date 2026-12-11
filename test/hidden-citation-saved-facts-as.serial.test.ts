/**
 * The operator-only local preview `--as <member>` runs as real CLI subprocesses against a repo-less PGLite brain on disk.
 * A preview shows what the member really sees, so a saved fact whose text quotes a dated bullet
 * `- **DATE** | <slug> — text` of a page the member cannot read stays out of the "Saved facts" block and the fact rows
 * of `search` and `query`. The plain operator CLI (no --as) is each row's control: it still prints the fact unchanged;
 * and a fact quoting a public bullet still shows under --as.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createEngine } from '../src/core/engine-factory.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { SF, savedFactSeed } from './helpers/saved-fact-citations.ts';

const CLI = join(resolve(import.meta.dir, '..'), 'src', 'cli.ts');
let root: string, home: string, db: string;

function env(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) out[key] = value;
  for (const key of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY']) delete out[key];
  return { ...out, HOME: home, GBRAIN_HOME: home, GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0' };
}

async function cli(args: string[]) {
  const proc = Bun.spawn(['bun', 'run', CLI, ...args], { cwd: root, env: env(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode };
}

async function withBrain<T>(run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  const config = { engine: 'pglite' as const, database_path: db };
  const engine = await createEngine(config);
  await engine.connect(config);
  try { return await run(engine); } finally { await disposePersistenceConsumer(engine); await engine.disconnect(); }
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gb-sf-as-'));
  home = join(root, 'home');
  db = join(root, 'db');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: db }));
  await withBrain(async engine => {
    await engine.initSchema();
    for (const m of ['owner-example', SF.READER, SF.MEMBER]) await addMember(engine, m);
    await setOwner(engine, 'owner-example');
    await savedFactSeed(engine);
  });
}, 120_000);

afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const view = (out: { stdout: string; stderr: string }) => {
  const text = out.stdout + out.stderr;
  return { secret: text.includes(SF.SECRET), date: text.includes(SF.HIDDEN_DATE), open: text.includes(SF.OPEN) };
};

describe('local --as <member> keeps a saved fact\'s hidden citation bullet out of the preview', () => {
  for (const tool of ['search', 'query'] as const) {
    test(`${tool} --as: a fact that quotes a hidden bullet is not printed; the operator still reads it`, async () => {
      const as = await cli([tool, `${SF.SECRET} plan`, '--as', SF.MEMBER]);
      const plain = await cli([tool, `${SF.SECRET} plan`]);
      expect([as.exitCode, plain.exitCode]).toEqual([0, 0]);
      expect({ as: view(as), plain: view(plain) }).toEqual({
        as: { secret: false, date: false, open: false },
        plain: { secret: true, date: true, open: false },
      });
    }, 180_000);

    test(`${tool} --as: a fact that quotes a public bullet still shows`, async () => {
      const as = await cli([tool, `${SF.OPEN} demo`, '--as', SF.MEMBER]);
      const plain = await cli([tool, `${SF.OPEN} demo`]);
      expect([as.exitCode, plain.exitCode]).toEqual([0, 0]);
      expect([view(as).open, view(plain).open]).toEqual([true, true]);
    }, 180_000);

    test(`${tool} --as: the facts of a named entity keep the public line and lose the hidden bullet`, async () => {
      // `query` prints a fact row on one line; its JSON carries the whole row.
      const json = tool === 'query' ? ['--json'] : [];
      const as = await cli([tool, 'Gerda Example', ...json, '--as', SF.MEMBER]);
      const plain = await cli([tool, 'Gerda Example', ...json]);
      expect([as.exitCode, plain.exitCode]).toEqual([0, 0]);
      expect({ as: view(as), plain: view(plain) }).toEqual({
        as: { secret: false, date: false, open: true },
        plain: { secret: true, date: true, open: true },
      });
    }, 180_000);
  }
});
