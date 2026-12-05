/**
 * #10993: `gbrain extract --stale --limit N` must bound total pages processed
 * across link/timeline and mention subpasses (both unmanaged and managed brains),
 * reflect the selected cohort in --dry-run preview, and reject invalid values.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { runExtract } from '../src/commands/extract.ts';
import { parseStaleLimitArg } from '../src/commands/extract-stale-options.ts';
import { cliOnlyFlagArgs } from '../src/cli/main.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { MENTION_EXTRACTOR_VERSION, runMentionPass } from '../src/core/mentions/pass.ts';
import { recordLinkExtractionFailures, LINK_HOLD_THRESHOLD_RUNS } from '../src/core/persistence/links-extraction-holds.ts';
import { effectiveLinkExtractorWatermark } from '../src/core/link-extraction-watermark.ts';
import { withEnv } from './helpers/with-env.ts';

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
  test('unmanaged: processes at most --limit N pages across link and mention passes without false budget_hit', async () => {
    const out = await captureRun(['--stale', '--limit', '2', '--json']);
    const parsed = JSON.parse(out.trim()) as Record<string, unknown>;
    expect(parsed.budget_hit).toBe(false);
    expect(parsed.pages_processed).toBe(2);
    expect(parsed.stale_remaining).toBe(8); // 3 unstamped link pages + 5 unscanned mention pages
    expect(await stampedCount()).toBe(2);
    expect(await mentionScannedCount()).toBe(0);
  });

  test('unmanaged: supports --limit=N syntax and allocates remaining budget to mentions', async () => {
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline, links_extracted_at)
       VALUES ('companies/exampleco', 'default', 'company', 'ExampleCo', 'Entity page.', '', now() + interval '1 hour')`,
    );
    await engine.executeRaw(
      `UPDATE pages SET links_extracted_at = now() + interval '1 hour' WHERE slug IN ('notes/p2','notes/p3','notes/p4')`,
    );
    await captureRun(['--stale', '--limit=3']);
    // 2 stale pages stamped + exactly 1 page reconciled in mention pass = 3 total
    expect(await stampedCount()).toBe(6);
    expect(await mentionScannedCount()).toBe(1);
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

  test('CLI equals gate preserves --limit=N for extract --stale and parseStaleLimitArg validates every occurrence', async () => {
    const res = await cliOnlyFlagArgs('extract', ['--stale', '--limit=3']);
    expect('args' in res && res.args).toEqual(['--stale', '--limit=3']);
    expect(parseStaleLimitArg(['--stale', '--limit', '5', '--limit=2'])).toBe(2);
    expect(() => parseStaleLimitArg(['--stale', '--limit', '5', '--limit', '0'])).toThrow('--limit');
  });

  test('owner-delegated writer_extract_stale validates and forwards limit', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    const tmpHome = mkdtempSync(join(tmpdir(), 'gb-extract-admin-10993-'));
    try {
      await withEnv({ GBRAIN_HOME: tmpHome }, async () => {
        const reg = await registerLocalWriter(engine, 'cli');
        await withVerifiedLocalRegistration(engine, reg, async () => {
          for (const bad of [0, -2, 1.5, '2']) {
            await expect(runPersistenceAdministration(engine, 'writer_extract_stale', { limit: bad })).rejects.toThrow('--limit');
          }
          const res = await runPersistenceAdministration(engine, 'writer_extract_stale', { limit: 2 });
          expect(res.pages).toBe(2);
          expect(await stampedCount()).toBe(2);
        });
      });
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  test('runMentionPass with maxPages=0 reports index-due alias backlog as pending (matching --dry-run)', async () => {
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline, links_extracted_at)
       VALUES ('companies/acme-example', 'default', 'company', 'Acme Example', 'Company page.', '', now() + interval '1 hour')`,
    );
    // Mark every page's mention_revision current, leaving only the entity's alias_revision stale (NULL).
    await engine.executeRaw(
      `INSERT INTO page_mention_state (page_id, source_id, mention_revision, mention_version, mentions_scanned_at)
       SELECT id, source_id, knowledge_revision, $1, now() FROM pages`,
      [MENTION_EXTRACTOR_VERSION],
    );
    const res = await runMentionPass(engine, { sourceId: 'default', maxPages: 0 });
    expect(res.remaining).toBeGreaterThanOrEqual(1);
    expect(res.state).toBe('pending');
  });

  test('managed dry-run excludes held link failures unless --retry-held is passed', async () => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    // Leave only notes/p0 stale for link extraction, and hold it via LINK_HOLD_THRESHOLD_RUNS failures.
    await engine.executeRaw(
      `UPDATE pages SET links_extracted_at = now() + interval '1 hour' WHERE slug <> 'notes/p0'`,
    );
    const generation = await effectiveLinkExtractorWatermark(engine);
    for (let i = 0; i < LINK_HOLD_THRESHOLD_RUNS; i++) {
      await recordLinkExtractionFailures(engine, generation, [
        { slug: 'notes/p0', source_id: 'default', revision: null, code: 'parse_error', message: 'broken' },
      ]);
    }

    const dry = JSON.parse((await captureRun(['--stale', '--limit', '1', '--dry-run', '--json'])).trim()) as Record<string, unknown>;
    expect(dry.stale_pages).toBe(0);
    expect(dry.selected_stale_pages).toBe(0);
    expect(dry.selected_mention_due_pages).toBe(1);

    const retryDry = JSON.parse((await captureRun(['--stale', '--limit', '1', '--retry-held', '--dry-run', '--json'])).trim()) as Record<string, unknown>;
    expect(retryDry.stale_pages).toBe(1);
    expect(retryDry.selected_stale_pages).toBe(1);
    expect(retryDry.selected_mention_due_pages).toBe(0);
  });
});
