/**
 * Three summary surfaces (V1, V2, V3) under the operator-only local preview `--as <member>` runs as real CLI subprocesses against a
 * repo-less PGLite brain on disk. A preview shows what the member really sees, so a dated bullet
 * `- **DATE** | <slug> — text` whose cited page the member cannot read stays out of every row:
 *   V1 volunteer-context (recall pointer synopsis), V2 context-pack --counterparty (brief narrative), V3 get.
 * Each row has the plain operator CLI (no --as) as its control: it still quotes the bullet; and the public text
 * (the open bullet, the line a revision added) still shows under --as.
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
import { SUMMARY, seedSummarySurfaces } from './helpers/hidden-citation-summary-surfaces.ts';

const CLI = join(resolve(import.meta.dir, '..'), 'src', 'cli.ts');
let root: string, home: string, db: string;

function env(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) out[key] = value;
  for (const key of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'VOYAGE_API_KEY']) delete out[key];
  return { ...out, HOME: home, GBRAIN_HOME: home, GBRAIN_SELF_UPGRADE_MODE: 'off', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0' };
}

async function cli(args: string[], stdin?: string, extra: Record<string, string> = {}) {
  const proc = Bun.spawn(['bun', 'run', CLI, ...args], { cwd: root, env: { ...env(), ...extra }, stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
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
  root = mkdtempSync(join(tmpdir(), 'gb-summary-surfaces-as-'));
  home = join(root, 'home');
  db = join(root, 'db');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: db }));
  await withBrain(async engine => {
    await engine.initSchema();
    for (const m of ['owner-example', SUMMARY.READER, SUMMARY.MEMBER]) await addMember(engine, m);
    await setOwner(engine, 'owner-example');
    await seedSummarySurfaces(engine);
  });
}, 120_000);

afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const view = (out: { stdout: string; stderr: string }) => {
  const text = out.stdout + out.stderr;
  return { secret: text.includes(SUMMARY.SECRET), open: text.includes(SUMMARY.OPEN), added: text.includes('joined the board'), date: text.includes('2027-07-02') };
};

describe('local --as <member> keeps a hidden citation bullet out of the preview', () => {
  test('V1: volunteer-context --as quotes no hidden bullet in the pointer synopsis; the operator still does', async () => {
    const as = await cli(['volunteer-context', '--as', SUMMARY.MEMBER], SUMMARY.POINTER_WINDOW);
    const plain = await cli(['volunteer-context'], SUMMARY.POINTER_WINDOW);
    expect([as.exitCode, plain.exitCode]).toEqual([0, 0]);
    expect({ as: view(as), plain: view(plain) }).toEqual({
      as: { secret: false, open: true, added: false, date: false },
      plain: { secret: true, open: false, added: false, date: true },
    });
  }, 180_000);

  test('V2: context-pack --counterparty --as quotes no hidden bullet in the brief; the operator still does', async () => {
    const as = await cli(['context-pack', '--counterparty', SUMMARY.BRIEF_PAGE, '--json', '--as', SUMMARY.MEMBER]);
    const plain = await cli(['context-pack', '--counterparty', SUMMARY.BRIEF_PAGE, '--json', '--include-private']);
    expect([as.exitCode, plain.exitCode]).toEqual([0, 0]);
    expect({ as: view(as), plain: view(plain) }).toEqual({
      as: { secret: false, open: false, added: true, date: false },
      plain: { secret: true, open: false, added: true, date: true },
    });
  }, 180_000);

  test('V3: get --as shows the page the way get_page shows the member (no hidden bullet); the operator reads it whole', async () => {
    const as = await cli(['get', SUMMARY.POINTER_PAGE, '--as', SUMMARY.MEMBER]);
    const enforced = await cli(['get', SUMMARY.POINTER_PAGE], undefined, { GBRAIN_ENFORCED_MEMBER: SUMMARY.MEMBER });
    const plain = await cli(['get', SUMMARY.POINTER_PAGE]);
    expect([as.exitCode, enforced.exitCode, plain.exitCode]).toEqual([0, 0, 0]);
    const member = { secret: false, open: true, added: false, date: false };
    expect({ as: view(as), enforced: view(enforced), plain: view(plain) }).toEqual({ as: member, enforced: member, plain: { secret: true, open: true, added: false, date: true } });
  }, 180_000);

  test('V3: get --as --json drops the hidden bullet from the body and the timeline too', async () => {
    const as = await cli(['get', SUMMARY.POINTER_PAGE, '--as', SUMMARY.MEMBER, '--json']);
    const plain = await cli(['get', SUMMARY.POINTER_PAGE, '--json']);
    expect([as.exitCode, plain.exitCode]).toEqual([0, 0]);
    expect({ as: view(as), plain: view(plain) }).toEqual({ as: { secret: false, open: true, added: false, date: false }, plain: { secret: true, open: true, added: false, date: true } });
  }, 180_000);
});
