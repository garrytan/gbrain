/**
 * #14386: `gbrain autopilot` ends its own process with SIGKILL when it froze. On PGLite the database runs inside that
 * process, so this ends a real one in the middle of a write and reads everything that was confirmed before.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-autopilot-stop-pglite-'));
mkdirSync(join(root, '.gbrain'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function run(mode: string, dataDir: string) {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'fixtures', 'autopilot-stop-pglite.ts'), mode, dataDir, join(root, 'confirmed')], { env: { ...process.env, GBRAIN_HOME: root }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const killer = setTimeout(() => proc.kill('SIGTERM'), 100_000);
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited; clearTimeout(killer);
  return { stdout, stderr, signal: proc.signalCode };
}

test('a brain whose autopilot was ended in the middle of a write opens with everything confirmed and nothing half-written', async () => {
  const dataDir = join(root, 'mid-write.pglite');
  const { stdout, stderr, signal } = await run('mid-write', dataDir);
  expect(signal, stderr).toBe('SIGKILL');
  expect(stdout).toContain('and no write to the database. Ending this process');
  const confirmed = readFileSync(join(root, 'confirmed'), 'utf8').trim().split('\n');
  expect(confirmed.length).toBe(60);
  const engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite', database_path: dataDir });
  try {
    for (const [i, slug] of confirmed.entries()) expect((await engine.getPage(slug))?.compiled_truth.trim()).toBe(`Made-up text ${i}. `.repeat(200).trim());
    expect(await engine.executeRaw(`SELECT key FROM config WHERE key LIKE 'unconfirmed.%' LIMIT 1`)).toEqual([]);
    await engine.putPage('notes/after', { type: 'note', title: 'After', compiled_truth: 'Saved after the stop.', timeline: '', frontmatter: {} });
    expect((await engine.getPage('notes/after'))?.compiled_truth).toBe('Saved after the stop.');
  } finally { await engine.disconnect(); }
}, 180_000);

test.each(['long-step', 'long-script'])('building a vector index, which writes nothing until it is done, is not taken for a freeze (%s)', async mode => {
  const { stdout, stderr, signal } = await run(mode, join(root, `${mode}.pglite`));
  expect(signal, stderr).toBeNull();
  expect(stdout.trim().endsWith('DONE')).toBe(true);
  const silent = [...stdout.matchAll(/one long step on the database for (\d+)s, building or cleaning up a table or an index\./g)].map(m => Number(m[1]));
  expect(Math.max(0, ...silent), 'the build took longer than the stop allows').toBeGreaterThan(1);
}, 180_000);
