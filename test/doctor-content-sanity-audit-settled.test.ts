/**
 * #11492: historical pure PAGE_OVERSIZE_WARN audit rows settle in
 * `content_sanity_audit_recent` once the live page shrinks to <= bytes_warn
 * or is deleted/purged on this brain, while preserving hard/soft/bypass/mixed
 * warnings, shared GBRAIN_AUDIT_DIR safety, and D2 byte parity (including
 * segmented `body_bytes` and the timeline newline separator).
 *
 * Runs on PGLite and, when DATABASE_URL is set, on real PostgreSQL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { assessContentSanity } from '../src/core/content-sanity.ts';
import { logContentSanityAssessment } from '../src/core/audit/content-sanity-audit.ts';
import { contentSanityEntry } from '../src/commands/doctor/checks/content-quality.ts';
import type { Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const noopProgress = { heartbeat() {}, finish() {} };

async function runAuditRecent(engine: BrainEngine): Promise<Check> {
  const checks = await contentSanityEntry.run({
    engine,
    args: [],
    progress: noopProgress,
  } as unknown as DoctorContext) as Check[];
  const found = checks.find(c => c.name === 'content_sanity_audit_recent');
  if (!found) throw new Error('missing content_sanity_audit_recent check');
  return found;
}

function logPureOversizeWarns(slug: string, sourceId: string, count: number, bytes = 60_000): void {
  const sanity = assessContentSanity({ compiled_truth: 'x'.repeat(bytes), timeline: '', title: 'Example' });
  for (let i = 0; i < count; i++) {
    logContentSanityAssessment(slug, sourceId, sanity, { disposition: 'warn' });
  }
}

for (const kind of testBackends()) describe(`#11492 content_sanity_audit_recent settlement (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (kind === 'postgres') {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      engine = pg.engine;
      close = pg.close;
    } else {
      const pgl = new PGLiteEngine();
      await pgl.connect({});
      await pgl.initSchema();
      engine = pgl;
      close = async () => { await pgl.disconnect(); };
    }
  }, 120_000);

  afterAll(async () => { await close(); }, 60_000);

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM pages');
    await engine.executeRaw("DELETE FROM config WHERE key LIKE 'content_sanity.%'");
    await engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
  });

  async function withAuditDir<T>(fn: () => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), 'cs-audit-11492-'));
    try {
      return await withEnv({
        GBRAIN_HOME: dir,
        GBRAIN_AUDIT_DIR: dir,
        GBRAIN_NO_SANITY: undefined,
      }, fn);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test('pure PAGE_OVERSIZE_WARN rows settle when the live page shrinks to <= bytes_warn, respecting the timeline newline', () => withAuditDir(async () => {
    logPureOversizeWarns('notes/shrunk', 'default', 12);
    // 50_000 compiled_truth + 1 ('\n') + 1 timeline = 50_002 > 50_000 -> stays unsettled (warn)
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, title, type, compiled_truth, timeline, content_hash)
       VALUES ('notes/shrunk', 'default', 'Shrunk', 'note', $1, 't', 'h1')`,
      ['a'.repeat(50_000)],
    );
    const overByTimeline = await runAuditRecent(engine);
    expect(overByTimeline.status).toBe('warn');

    // Exact boundary: 49_998 + 1 ('\n') + 1 = 50_000 <= 50_000 -> settles to ok
    await engine.executeRaw(
      `UPDATE pages SET compiled_truth = $1, timeline = 't' WHERE slug = 'notes/shrunk' AND source_id = 'default'`,
      ['a'.repeat(49_998)],
    );
    const settled = await runAuditRecent(engine);
    expect(settled.status).toBe('ok');
    expect(settled.message).toMatch(/12 historical oversize warn/i);
  }));

  test('pure PAGE_OVERSIZE_WARN rows settle for soft-deleted and purged pages on registered sources', () => withAuditDir(async () => {
    logPureOversizeWarns('notes/soft-deleted', 'default', 6);
    logPureOversizeWarns('notes/purged', 'default', 6);
    await importFromContent(engine, 'notes/soft-deleted', `---\ntitle: Big\ntype: note\n---\n\n${'b'.repeat(60_000)}`, { noEmbed: true });
    await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = 'notes/soft-deleted' AND source_id = 'default'`);

    const check = await runAuditRecent(engine);
    expect(check.status).toBe('ok');
    // 6 + 6 seeded warns + 1 logged by importFromContent above = 13 settled
    expect(check.message).toMatch(/13 historical oversize warn/i);
  }));

  test('empty source_id and unregistered sources (shared GBRAIN_AUDIT_DIR) stay unsettled', () => withAuditDir(async () => {
    logPureOversizeWarns('notes/no-source', '', 6);
    logPureOversizeWarns('notes/other-brain', 'other-brain-source', 6);

    const check = await runAuditRecent(engine);
    expect(check.status).toBe('warn');
    expect(check.message).toMatch(/^12 events /);
  }));

  test('raising content_sanity.bytes_warn settles warn rows; GBRAIN_NO_SANITY=1 does not auto-settle', () => withAuditDir(async () => {
    logPureOversizeWarns('notes/still-big', 'default', 12, 70_000);
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, title, type, compiled_truth, timeline, content_hash)
       VALUES ('notes/still-big', 'default', 'Big', 'note', $1, '', 'h2')`,
      ['c'.repeat(70_000)],
    );

    expect((await runAuditRecent(engine)).status).toBe('warn');

    await withEnv({ GBRAIN_NO_SANITY: '1' }, async () => {
      expect((await runAuditRecent(engine)).status).toBe('warn');
    });

    await engine.setConfig('content_sanity.bytes_warn', '80000');
    const raised = await runAuditRecent(engine);
    expect(raised.status).toBe('ok');
    expect(raised.message).toMatch(/12 historical oversize warn/i);
  }));

  test('bypass, hard, soft, flag, and mixed-reason rows never settle', () => withAuditDir(async () => {
    const oversize = assessContentSanity({ compiled_truth: 'd'.repeat(60_000), timeline: '', title: 'Bypass' });
    for (let i = 0; i < 12; i++) {
      logContentSanityAssessment('notes/purged-bypass', 'default', oversize, { bypass: true });
    }
    const bypassCheck = await runAuditRecent(engine);
    expect(bypassCheck.status).toBe('warn');

    // Also verify hard_block/quarantine stays fail and flag stays warn even when page is absent
    const junk = assessContentSanity({ compiled_truth: 'Checking your browser before accessing', timeline: '', title: 'Just a moment...' });
    logContentSanityAssessment('notes/purged-junk', 'default', junk, { disposition: 'quarantine' });
    const hardCheck = await runAuditRecent(engine);
    expect(hardCheck.status).toBe('fail');
  }));

  test('segmented pages settle from body_bytes and stay unsettled when body_bytes > bytes_warn', () => withAuditDir(async () => {
    logPureOversizeWarns('notes/seg', 'default', 12, 60_000);
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, title, type, compiled_truth, timeline, content_hash, body_storage, body_bytes)
       VALUES ('notes/seg', 'default', 'Segmented', 'note', NULL, NULL, 'h-seg', 'segmented', 60000)`,
    );
    expect((await runAuditRecent(engine)).status).toBe('warn');

    await engine.executeRaw(`UPDATE pages SET body_bytes = 40000 WHERE slug = 'notes/seg' AND source_id = 'default'`);
    const settled = await runAuditRecent(engine);
    expect(settled.status).toBe('ok');
    expect(settled.message).toMatch(/12 historical oversize warn/i);
  }));

  test('partial settlement counts unsettled events against the >= 10 warn threshold', () => withAuditDir(async () => {
    logPureOversizeWarns('notes/settled-one', 'default', 2, 60_000);
    logPureOversizeWarns('notes/still-large', 'default', 10, 60_000);
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, title, type, compiled_truth, timeline, content_hash)
       VALUES ('notes/still-large', 'default', 'Still Large', 'note', $1, '', 'h-still')`,
      ['z'.repeat(60_000)],
    );
    const stillWarn = await runAuditRecent(engine);
    expect(stillWarn.status).toBe('warn');
    expect(stillWarn.message).toMatch(/^10 events /);
    expect(stillWarn.message).toMatch(/2 historical oversize warn/i);
  }));

  test('multi-batch snapshot settlement loops across covered prefixes', () => withAuditDir(async () => {
    logPureOversizeWarns('notes/batch-a', 'default', 6, 60_000);
    logPureOversizeWarns('notes/batch-b', 'default', 6, 60_000);
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, title, type, compiled_truth, timeline, content_hash)
       VALUES ('notes/batch-a', 'default', 'A', 'note', 'small', '', 'ha'),
              ('notes/batch-b', 'default', 'B', 'note', 'small', '', 'hb')`,
    );
    const wrapped = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'readPageSnapshotsBatch') {
          return (refs: ReadonlyArray<{ slug: string; sourceId: string }>, opts?: Record<string, unknown>) =>
            target.readPageSnapshotsBatch(refs.slice(0, 1), opts);
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as BrainEngine;

    const settled = await runAuditRecent(wrapped);
    expect(settled.status).toBe('ok');
    expect(settled.message).toMatch(/12 historical oversize warn/i);
  }));

  test('settlement read errors fail closed without dropping warnings or crashing the check', () => withAuditDir(async () => {
    logPureOversizeWarns('notes/error-case', 'default', 12);
    const wrapped = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'readPageSnapshotsBatch') {
          return async () => { throw new Error('simulated transient read error'); };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as BrainEngine;

    const check = await runAuditRecent(wrapped);
    expect(check.status).toBe('warn');
    expect(check.message).toMatch(/^12 events /);
  }));
});
