/**
 * #10993: `gbrain extract --stale --limit N` must bound total pages processed
 * across link/timeline and mention subpasses (both unmanaged and managed brains),
 * reflect the selected cohort in --dry-run preview, and reject invalid values.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { runExtract } from '../src/commands/extract.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => { await engine.disconnect(); }, 30_000);

beforeEach(async () => {
  await resetPgliteState(engine);
  for (let i = 0; i < 5; i++) {
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline)
       VALUES ($1, 'default', 'note', $2, 'Plain page mentioning ExampleCo.', '')`,
      [`notes/p${i}`, `Note ${i}`],
    );
  }
});

async function stampedCount(): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number }>(
    'SELECT count(*)::int AS n FROM pages WHERE links_extracted_at IS NOT NULL',
  );
  return row!.n;
}

async function mentionScannedCount(): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number }>(
    'SELECT count(*)::int AS n FROM page_mention_state WHERE mentions_scanned_at IS NOT NULL',
  );
  return row!.n;
}

async function captureRun(args: string[]): Promise<string> {
  let stdout = '';
  const origWrite = process.stdout.write.bind(process.stdout);
  const origLog = console.log;
  (process.stdout as unknown as { write: (s: unknown) => boolean }).write = (s: unknown) => { stdout += String(s); return true; };
  console.log = (...parts: unknown[]) => { stdout += parts.join(' ') + '\n'; };
  try {
    await runExtract(engine, args);
  } finally {
    (process.stdout as unknown as { write: typeof origWrite }).write = origWrite;
    console.log = origLog;
  }
  return stdout;
}

describe('extract --stale --limit (#10993)', () => {
  test('unmanaged: processes at most --limit N pages across link and mention passes', async () => {
    await captureRun(['--stale', '--limit', '2']);
    expect(await stampedCount()).toBe(2);
    expect(await mentionScannedCount()).toBe(0);
  });

  test('unmanaged: supports --limit=N syntax and allocates remaining budget to mentions', async () => {
    await engine.executeRaw(
      `UPDATE pages SET links_extracted_at = now() + interval '1 hour' WHERE slug IN ('notes/p2','notes/p3','notes/p4')`,
    );
    await captureRun(['--stale', '--limit=3']);
    // 2 stale pages stamped + at most 1 page reconciled in mention pass = 3 total
    expect(await stampedCount()).toBe(5);
    expect(await mentionScannedCount()).toBeLessThanOrEqual(1);
  });

  test('dry-run preview reports selected cohort separately from total remaining stale pages', async () => {
    const out = await captureRun(['--stale', '--limit', '2', '--dry-run', '--json']);
    const parsed = JSON.parse(out.trim()) as Record<string, unknown>;
    expect(parsed.stale_pages).toBe(5);
    expect(parsed.limit).toBe(2);
    expect(parsed.selected_stale_pages).toBe(2);
    expect(await stampedCount()).toBe(0);
  });

  test('managed brain: honors --limit N ceiling', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    await captureRun(['--stale', '--limit', '2']);
    expect(await stampedCount()).toBe(2);
    expect(await mentionScannedCount()).toBe(0);
  });

  test('rejects invalid --limit values explicitly without stamping pages', async () => {
    for (const badArgs of [['--stale', '--limit', '0'], ['--stale', '--limit', '-3'], ['--stale', '--limit=abc'], ['--stale', '--limit']]) {
      let err: unknown;
      try { await captureRun(badArgs); } catch (e) { err = e; }
      expect(String((err as Error)?.message ?? err)).toContain('--limit');
    }
    expect(await stampedCount()).toBe(0);
  });
});
