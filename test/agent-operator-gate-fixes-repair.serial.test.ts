/**
 * Point 3 of test/agent-operator-gate-fixes.serial.test.ts, in a file of its own so that each stays well under the pool's
 * per-file time limit: a brain whose automatic PGLite repair failed is never opened again. Every command exits 3 with the
 * consented repair, and the data dir stays byte-identical (zero writes) until the user runs the repair.
 *
 * Serial: real subprocesses, a PGLite brain in a temp home.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { body, call, gb, mcp, oneDocument } from './helpers/agent-journey.ts';
import { writeNotes } from './helpers/agent-journey-tier2.ts';

/** Every file under the data dir, hashed (pg_control and postmaster.pid included: the gate allows zero writes). */
function manifest(dir: string, rel = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(join(dir, rel))) {
    const r = rel ? `${rel}/${name}` : name;
    const full = join(dir, r);
    if (statSync(full).isDirectory()) Object.assign(out, manifest(dir, r));
    else out[r] = `${statSync(full).size}:${createHash('sha256').update(readFileSync(full)).digest('hex')}`;
  }
  return out;
}

/** Overwrite the tuple area of every pg_class page in the user database: the catalog no longer opens and WAL repair cannot fix it. */
function corruptCatalog(dataDir: string): void {
  for (const db of readdirSync(join(dataDir, 'base'))) {
    if (db === '1') continue;
    const file = join(dataDir, 'base', db, '1259');
    if (!existsSync(file)) continue;
    const bytes = readFileSync(file);
    for (let i = 0; i < bytes.length; i += 8192) bytes.fill(0xff, i + 24, i + 600);
    writeFileSync(file, bytes);
  }
}

describe('a brain whose automatic repair failed is not opened or written', () => {
  let home = '';
  const cli = (args: string[]) => gb(home, args, { timeoutMs: 180_000 });
  const dataDir = () => join(home, '.gbrain', 'brain.pglite');
  const marker = () => join(dataDir(), '.repair-failed.json');

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-gate-repair-'));
    expect((await cli(['init', '--pglite', '--no-embedding', '--json'])).exitCode).toBe(0);
    expect((await cli(['import', writeNotes(join(home, 'notes'), 3), '--no-embed'])).exitCode).toBe(0);
    corruptCatalog(dataDir());
  }, 300_000);

  afterAll(() => { rmSync(home, { recursive: true, force: true }); });

  test('the failed automatic repair leaves a marker; every later command exits 3 with the consented repair and writes nothing', async () => {
    const first = await cli(['list', '--json']);
    expect(first.exitCode, first.stderr).toBe(3);
    expect(existsSync(marker())).toBe(true);
    const firstPayload = oneDocument(first, 'first refusal');
    expect(firstPayload).toMatchObject({ code: 'confirmation_required', effects: ['destructive'] });

    const before = manifest(dataDir());
    for (const args of [['stats'], ['doctor', '--json'], ['list'], ['search', 'heron'], ['doctor', '--only', 'brain_score', '--json'], ['status', '--json']]) {
      const r = await cli(args);
      expect(r.exitCode, `gbrain ${args.join(' ')}: ${r.stderr.slice(-500)}`).toBe(3);
      expect(r.stdout + r.stderr).toContain('Do not copy, rebuild, move or modify the brain.pglite files yourself');
    }
    const json = oneDocument(await cli(['stats', '--json']), 'stats --json refusal');
    expect(json).toMatchObject({ status: 'confirmation_required', code: 'confirmation_required', effects: ['destructive'], actor: 'agent' });
    expect(json.fix.next).toBe('ask_user');
    expect(json.fix.argv.slice(0, 4)).toEqual(['gbrain', 'pglite-repair', '--yes', '--expect']);
    expect(json.preview.argv).toEqual(['gbrain', 'pglite-repair', '--dry-run', '--json']);
    expect(json.user_message).toBeTruthy();

    // The repair lane still works and changes nothing on --dry-run; engine-free doctor checks run.
    const dry = await cli(['pglite-repair', '--dry-run', '--json']);
    expect(dry.exitCode).toBe(0);
    const diag = JSON.parse(dry.stdout);
    expect(diag.repair_failed).toBeTruthy();
    expect(diag.plan_hash).toBe(json.plan_hash);
    expect((await cli(['doctor', '--only', 'embedding_key_source', '--json'])).exitCode).toBe(0);

    expect(manifest(dataDir())).toEqual(before);
  }, 600_000);

  test('stdio serve completes the handshake in status-only mode naming the failed repair, without touching the data dir', async () => {
    const before = manifest(dataDir());
    const session = await mcp(home, []);
    try {
      expect((await session.client.listTools()).tools.map(t => t.name)).toEqual(['gbrain_status']);
      const status = body(await call(session, 'gbrain_status'));
      expect(status).toMatchObject({ status: 'unavailable', reason: 'repair_failed' });
      expect(status.fix.next).toBe('tell_user_to_run');
      expect(status.fix.why).toContain('Do not copy, rebuild, move or modify');
    } finally {
      await session.close();
    }
    expect(manifest(dataDir())).toEqual(before);
  }, 180_000);

  test('the consented repair clears the marker', async () => {
    const plan = JSON.parse((await cli(['pglite-repair', '--dry-run', '--json'])).stdout);
    const run = await cli(['pglite-repair', '--yes', '--expect', plan.plan_hash, '--json']);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(existsSync(marker())).toBe(false);
  }, 180_000);
});
