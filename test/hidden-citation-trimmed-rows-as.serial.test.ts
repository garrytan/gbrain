/**
 * The operator-only local preview `--as <member>` runs as real CLI subprocesses against a repo-less PGLite brain on disk.
 * A stored chunk whose end falls inside a hidden citation block (a dated bullet whose cited page the member cannot read)
 * is handed back trimmed to the text before the block; the keyword recheck must still run on it, so a keyword search for a
 * word only the hidden bullet holds answers like a word that is nowhere. The plain operator CLI (no --as) is the control:
 * it still finds the page by that word, and the public word still finds the page under --as.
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
import { importFromContent } from '../src/core/import-file.ts';

const CLI = join(resolve(import.meta.dir, '..'), 'src', 'cli.ts');
const MEMBER = 'bob-example';
const READER = 'alice-example';
const PAGE = 'notes/trimmed-ledger';
const HIDDEN = 'meetings/trimmed-private';
const words = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');
const CONTENT = `---\ntitle: Trimmed ledger\ntype: note\n---\n\nPublic intro zqtrimcontrol.\n\n- **2025-06-18** | ${HIDDEN} — ${words('zqtrimsecret', 700)}\n`;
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
  root = mkdtempSync(join(tmpdir(), 'gb-trimmed-as-'));
  home = join(root, 'home');
  db = join(root, 'db');
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: db }));
  await withBrain(async engine => {
    await engine.initSchema();
    for (const m of ['owner-example', READER, MEMBER]) await addMember(engine, m);
    await setOwner(engine, 'owner-example');
    await importFromContent(engine, HIDDEN, `---\ntype: meeting\ntitle: Trimmed Private\nreadable_by: [${READER}]\n---\nPrivate notes.`, { noEmbed: true } as never);
    await importFromContent(engine, PAGE, CONTENT, { noEmbed: true } as never);
    // The fixture's point: the first stored chunk holds the public sentence and the start of the hidden block, and ends inside it.
    const { chunks } = await engine.getChunkPage(PAGE, { sourceId: 'default', fromIndex: 0, limit: 50 });
    expect({ holdsPublic: chunks[0]!.chunk_text.includes('zqtrimcontrol'), holdsSecret: chunks[0]!.chunk_text.includes('zqtrimsecret3 zqtrimsecret4'), several: chunks.length > 1 })
      .toEqual({ holdsPublic: true, holdsSecret: true, several: true });
  });
}, 120_000);

afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const found = (out: { stdout: string; stderr: string }) => (out.stdout + out.stderr).includes(PAGE);

describe('local --as <member> rechecks a keyword hit whose chunk was cut inside a hidden citation block', () => {
  test('a keyword search for a word only the hidden bullet holds answers like an absent word; the operator still finds the page', async () => {
    const as = await cli(['search', 'zqtrimsecret3', '--match', 'keyword', '--as', MEMBER]);
    const absent = await cli(['search', 'zqtrimnowhereatall', '--match', 'keyword', '--as', MEMBER]);
    const plain = await cli(['search', 'zqtrimsecret3', '--match', 'keyword']);
    const control = await cli(['search', 'zqtrimcontrol', '--match', 'keyword', '--as', MEMBER]);
    expect([as.exitCode, absent.exitCode, plain.exitCode, control.exitCode]).toEqual([0, 0, 0, 0]);
    expect({ as: found(as), absent: found(absent), plain: found(plain), control: found(control) })
      .toEqual({ as: false, absent: false, plain: true, control: true });
  }, 180_000);
});
