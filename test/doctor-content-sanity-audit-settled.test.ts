/**
 * #11492: historical pure PAGE_OVERSIZE_WARN audit rows settle in
 * `content_sanity_audit_recent` once the live page shrinks to <= bytes_warn
 * or is deleted/purged on this brain, while preserving hard/soft/bypass/mixed
 * and malformed warnings, shared GBRAIN_AUDIT_DIR safety, SQL octet_length D2
 * parity (never shrunk by withdrawal overlays), segmented `body_bytes`
 * (fail-closed when NULL), batched metadata reads, and Postgres statement
 * deadline cancellation.
 *
 * Runs on PGLite and, when DATABASE_URL is set, on real PostgreSQL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { assessContentSanity } from '../src/core/content-sanity.ts';
import { configDir, configPath } from '../src/core/config.ts';
import { logContentSanityAssessment } from '../src/core/audit/content-sanity-audit.ts';
import { contentSanityEntry } from '../src/commands/doctor/checks/content-quality.ts';
import type { Check } from '../src/commands/doctor.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { deadlineBoundEngine, deadlineFailure, withStatementDeadline, type StatementDeadline } from '../src/core/statement-deadline.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';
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

function logPureOversizeWarns(slug: string, sourceId: string, count: number, bytes = 60_000, bytes_warn?: number): void {
  const sanity = assessContentSanity({ compiled_truth: 'x'.repeat(bytes), timeline: '', title: 'Example', bytes_warn });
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

  async function withAuditDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), 'cs-audit-11492-'));
    try {
      return await withEnv({
        GBRAIN_HOME: dir,
        GBRAIN_AUDIT_DIR: dir,
        GBRAIN_NO_SANITY: undefined,
        GBRAIN_PAGE_WARN_BYTES: undefined,
      }, () => fn(dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test('inline settlement counts the timeline separator and retains uncertain withdrawal views', () => withAuditDir(async () => {
    const content = { compiled_truth: 'a'.repeat(49_999), timeline: 't', title: 'Shrunk' };
    const sanity = assessContentSanity(content);
    expect(sanity.bytes).toBe(50_001);
    expect(sanity.reasons).toContain('oversize_warn');
    for (let i = 0; i < 12; i++) {
      logContentSanityAssessment('notes/shrunk', 'default', sanity, { disposition: 'warn' });
    }
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, title, type, compiled_truth, timeline, content_hash)
       VALUES ('notes/shrunk', 'default', 'Shrunk', 'note', $1, $2, 'h1')`,
      [content.compiled_truth, content.timeline],
    );
    const overByTimeline = await runAuditRecent(engine);
    expect(overByTimeline.status).toBe('warn');
    expect(overByTimeline.message).toMatch(/^12 events /);

    await engine.executeRaw(`UPDATE pages SET compiled_truth = repeat('a', 50000) WHERE slug = 'notes/shrunk' AND source_id = 'default'`);
    expect((await runAuditRecent(engine)).status).toBe('warn');
    await engine.executeRaw(
      `UPDATE pages SET compiled_truth = $1, timeline = 't' WHERE slug = 'notes/shrunk' AND source_id = 'default'`,
      ['a'.repeat(49_998)],
    );
    const settled = await runAuditRecent(engine);
    expect(settled.status).toBe('ok');
    expect(settled.message).toMatch(/12 historical oversize warn/i);

    await engine.executeRaw(
      `UPDATE pages SET compiled_truth = $1, timeline = '' WHERE slug = 'notes/shrunk' AND source_id = 'default'`,
      ['a'.repeat(50_000)],
    );
    expect((await runAuditRecent(engine)).status).toBe('ok');
    await engine.executeRaw(`INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
      VALUES ('default', 'world', 'notes/shrunk', gbrain_fact_fingerprint('Example claim'))`);
    expect((await runAuditRecent(engine)).status).toBe('warn');
  }));

  test('#14818: the size of a page gbrain keeps facts on is told, not warned about; every other event on it still counts', () => withAuditDir(async () => {
    const ledgers = ['memory/unattributed', 'people/memory/unattributed', 'memory/scope', 'memory/members/alice-example'];
    for (const slug of ledgers) {
      logPureOversizeWarns(slug, 'default', 30);
      await engine.executeRaw(`INSERT INTO pages (slug, source_id, title, type, compiled_truth, timeline, content_hash)
        VALUES ($1, 'default', 'Facts', 'note', repeat('a', 60000), '', 'h')`, [slug]);
    }
    const facts = await runAuditRecent(engine);
    expect(facts.status).toBe('ok');
    expect(facts.message).toContain('Not counted: 120 size notice(s)');

    logPureOversizeWarns('notes/big', 'default', 12);
    const mixed = await runAuditRecent(engine);
    expect(mixed.status).toBe('ok');
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, title, type, compiled_truth, timeline, content_hash)
      VALUES ('notes/big', 'default', 'Big', 'note', repeat('a', 60000), '', 'h')`);
    const big = await runAuditRecent(engine);
    expect(big.status).toBe('warn');
    expect(big.message).toMatch(/^12 events /);

    const refused = assessContentSanity({ compiled_truth: 'x'.repeat(600_000), timeline: '', title: 'Facts' });
    logContentSanityAssessment('memory/scope', 'default', refused, { disposition: 'soft_block' });
    expect((await runAuditRecent(engine)).message).toMatch(/^13 events /);
  }));

  test('only 64 distinct inline boundary pages are probed per run; the rest remain active', () => withAuditDir(async () => {
    await engine.setConfig('content_sanity.bytes_warn', '100');
    for (let i = 1; i <= 74; i++) logPureOversizeWarns(`notes/cap-${i}`, 'default', 1, 101, 100);
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, title, type, compiled_truth, timeline, content_hash)
      SELECT 'notes/cap-' || i, 'default', 'Example', 'note', repeat('a', 100), '', 'h' || i FROM generate_series(1, 74) i`);
    const check = await runAuditRecent(engine);
    expect(check.status).toBe('warn');
    expect(check.message).toMatch(/^10 events /);
    expect(check.message).toMatch(/64 historical oversize warn/i);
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

  test('raising content_sanity.bytes_warn settles warn rows; GBRAIN_NO_SANITY=1 preserves otherwise settleable warnings', () => withAuditDir(async () => {
    logPureOversizeWarns('notes/still-big', 'default', 12, 70_000);
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, title, type, compiled_truth, timeline, content_hash)
       VALUES ('notes/still-big', 'default', 'Big', 'note', $1, '', 'h2')`,
      ['c'.repeat(70_000)],
    );

    expect((await runAuditRecent(engine)).status).toBe('warn');

    // Raise threshold above 70_000 so the events ARE settleable when enabled;
    // GBRAIN_NO_SANITY=1 must keep them unsettled (warn) while active.
    await engine.setConfig('content_sanity.bytes_warn', '80000');
    await withEnv({ GBRAIN_NO_SANITY: '1' }, async () => {
      const whileDisabled = await runAuditRecent(engine);
      expect(whileDisabled.status).toBe('warn');
      expect(whileDisabled.message).toMatch(/^12 events /);
    });

    const raised = await runAuditRecent(engine);
    expect(raised.status).toBe('ok');
    expect(raised.message).toMatch(/12 historical oversize warn/i);
  }));

  async function seedCustomWarning(): Promise<void> {
    await engine.setConfig('content_sanity.bytes_warn', '20000');
    logPureOversizeWarns('notes/custom', 'default', 12, 30_000, 20_000);
    await engine.executeRaw(`INSERT INTO pages (slug, source_id, title, type, compiled_truth, timeline, content_hash)
      VALUES ('notes/custom', 'default', 'Example', 'note', repeat('x', 30000), '', 'hc')`);
  }

  test('failed config reads cannot settle warnings under a lower DB threshold or disabled sanity', () => withAuditDir(async () => {
    await seedCustomWarning();
    let reads = 0;
    const failing = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'getConfigValues') return async () => { reads++; throw new Error('config unavailable'); };
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    for (const disabled of [false, true]) {
      if (disabled) {
        await engine.setConfig('content_sanity.disabled', 'true');
        await engine.executeRaw(`UPDATE pages SET compiled_truth = repeat('x', 10000) WHERE slug = 'notes/custom'`);
      }
      for (const reader of [engine, failing]) {
        const check = await runAuditRecent(reader);
        expect(check.status).toBe('warn');
        expect(check.message).toMatch(/^12 events /);
      }
    }
    expect(reads).toBe(2);
  }));

  test('env and file settings win per key, including explicit false and config-less env', () => withAuditDir(async () => {
    await seedCustomWarning();
    await withEnv({ DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_PAGE_WARN_BYTES: '40000' }, async () => {
      expect((await runAuditRecent(engine)).status).toBe('ok');
      await engine.setConfig('content_sanity.disabled', 'true');
      expect((await runAuditRecent(engine)).status).toBe('warn');
    });
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(configPath(), JSON.stringify({ content_sanity: { bytes_warn: 40_000, disabled: false } }));
    expect((await runAuditRecent(engine)).status).toBe('ok');
    await withEnv({ GBRAIN_PAGE_WARN_BYTES: '25000' }, async () => {
      expect((await runAuditRecent(engine)).status).toBe('warn');
    });
    await withEnv({ GBRAIN_NO_SANITY: '1' }, async () => {
      expect((await runAuditRecent(engine)).status).toBe('warn');
    });
  }));

  test('malformed DB settings or an unreadable local config never settle warnings', () => withAuditDir(async () => {
    logPureOversizeWarns('notes/missing', 'default', 12);
    await engine.setConfig('content_sanity.bytes_warn', '40000oops');
    expect((await runAuditRecent(engine)).status).toBe('warn');
    await engine.setConfig('content_sanity.bytes_warn', '40000');
    await engine.setConfig('content_sanity.disabled', 'unknown');
    expect((await runAuditRecent(engine)).status).toBe('warn');
    await engine.setConfig('content_sanity.disabled', 'false');
    expect((await runAuditRecent(engine)).status).toBe('ok');
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(configPath(), '{');
    expect((await runAuditRecent(engine)).status).toBe('warn');
    rmSync(configPath());
    mkdirSync(configPath());
    expect((await runAuditRecent(engine)).status).toBe('warn');
  }));

  test('bypass, hard, soft, flag, mixed-reason, and malformed JSONL rows never settle or crash the check', () => withAuditDir(async (dir) => {
    const oversize = assessContentSanity({ compiled_truth: 'd'.repeat(60_000), timeline: '', title: 'Bypass' });
    for (let i = 0; i < 12; i++) {
      logContentSanityAssessment('notes/purged-bypass', 'default', oversize, { bypass: true });
    }
    const bypassCheck = await runAuditRecent(engine);
    expect(bypassCheck.status).toBe('warn');

    // Append a malformed warn row missing reason_messages: must be treated as ineligible without throwing.
    const auditFile = readdirSync(dir).find(f => f.startsWith('content-sanity-') && f.endsWith('.jsonl'));
    expect(auditFile).toBeDefined();
    appendFileSync(
      join(dir, auditFile!),
      JSON.stringify({
        ts: new Date().toISOString(),
        event_type: 'warn',
        slug: 'notes/malformed',
        source_id: 'default',
        junk_pattern_matches: [],
        literal_substring_matches: [],
      }) + '\n',
    );
    const withMalformed = await runAuditRecent(engine);
    expect(withMalformed.status).toBe('warn');
    expect(withMalformed.message).toMatch(/^13 events /);

    // Also verify hard_block/quarantine stays fail even when page is absent and malformed row exists
    const junk = assessContentSanity({ compiled_truth: 'Checking your browser before accessing', timeline: '', title: 'Just a moment...' });
    logContentSanityAssessment('notes/purged-junk', 'default', junk, { disposition: 'quarantine' });
    const hardCheck = await runAuditRecent(engine);
    expect(hardCheck.status).toBe('fail');
  }));

  test('segmented pages settle from body_bytes, retain exact-boundary rows with nonempty timeline, and stay unsettled when > bytes_warn or non-finite', () => withAuditDir(async () => {
    // String-imported segmented page with nonempty timeline whose truth+timeline == bytes_warn
    // is assessed as bytes_warn + 1 because assessContentSanity counts the '\n' separator,
    // while stageBody stores body_bytes without that separator.
    const boundaryAssessment = assessContentSanity({ compiled_truth: 's'.repeat(49_999), timeline: 't', title: 'Segmented Boundary' });
    expect(boundaryAssessment.bytes).toBe(50_001);
    expect(boundaryAssessment.reasons).toEqual(['oversize_warn']);
    for (let i = 0; i < 12; i++) {
      logContentSanityAssessment('notes/seg', 'default', boundaryAssessment);
    }
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, title, type, compiled_truth, timeline, content_hash, body_storage, body_bytes, truth_bytes)
       VALUES ('notes/seg', 'default', 'Segmented', 'note', NULL, NULL, 'h-seg', 'segmented', 60000, 59999)`,
    );
    expect((await runAuditRecent(engine)).status).toBe('warn');

    // Defensive fail-closed guard if a row reports null/non-finite bytes
    const nullBytesEngine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'readPageSizeRows') {
          return async () => [{ slug: 'notes/seg', bytes: null as unknown as number, segmented: true, frontmatter: {}, state: null, reason: null }];
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as BrainEngine;
    expect((await runAuditRecent(nullBytesEngine)).status).toBe('warn');

    // Exact boundary (body_bytes === bytes_warn) with nonempty timeline must stay unsettled (fail closed)
    await engine.executeRaw(`UPDATE pages SET body_bytes = 50000, truth_bytes = 49999 WHERE slug = 'notes/seg' AND source_id = 'default'`);
    expect((await runAuditRecent(engine)).status).toBe('warn');

    // Below bytes_warn (even +1 separator <= bytes_warn) settles cleanly
    await engine.executeRaw(`UPDATE pages SET body_bytes = 49999, truth_bytes = 49998 WHERE slug = 'notes/seg' AND source_id = 'default'`);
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

  test('multi-batch metadata settlement inspects later batches and keeps still-oversized pages in batch 2 active', () => withAuditDir(async () => {
    // 500 small slugs (batch 1) + 1 still-oversized slug with 10 warns (batch 2)
    for (let i = 0; i < 500; i++) {
      logPureOversizeWarns(`notes/batch-small-${i}`, 'default', 1, 60_000);
    }
    logPureOversizeWarns('notes/batch-still-big', 'default', 10, 60_000);
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, title, type, compiled_truth, timeline, content_hash)
       VALUES ('notes/batch-still-big', 'default', 'Big Batch 2', 'note', $1, '', 'hb2')`,
      ['q'.repeat(60_000)],
    );
    let calls = 0;
    const wrapped = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'readPageSizeRows') {
          return (...args: Parameters<BrainEngine['readPageSizeRows']>) => {
            calls++;
            return target.readPageSizeRows(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as BrainEngine;

    const check = await runAuditRecent(wrapped);
    expect(calls).toBe(2);
    expect(check.status).toBe('warn');
    expect(check.message).toMatch(/^10 events /);
    expect(check.message).toMatch(/500 historical oversize warn/i);
  }));

  test('settlement read errors fail closed without dropping warnings or crashing the check', () => withAuditDir(async () => {
    logPureOversizeWarns('notes/error-case', 'default', 12);
    const wrapped = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'readPageSizeRows') {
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

describe('#11492 doctor settlement typed reads respect the Postgres statement deadline', () => {
  const never = () => new Promise<never>(() => {});
  const DEADLINE_MS = 150;
  const SETTLE_MS = 1_000;

  test('listSourceIds stalled under the doctor statement deadline aborts and discards its connection', async () => {
    const counts = { discards: 0, releases: 0 };
    const fake = makeFakeSql(stmt => (/FROM sources/i.test(stmt.text) ? never() : undefined));
    const reserve = fake.sql.reserve;
    fake.sql.reserve = async () => {
      const r = await reserve();
      r.discard = () => { counts.discards++; };
      const release = r.release;
      r.release = () => { counts.releases++; release(); };
      return r;
    };
    const pg = new PostgresEngine();
    (pg as unknown as { _sql: unknown })._sql = fake.sql;
    const scope: StatementDeadline = { startedAt: Date.now(), deadlineAt: Date.now() + DEADLINE_MS, expired: false };
    const wrapped = deadlineBoundEngine(pg as unknown as BrainEngine);
    const started = Date.now();
    let caught: unknown;
    await withStatementDeadline(scope, async () => {
      try { await wrapped.listSourceIds(); } catch (err) { caught = err; }
    });
    expect(Date.now() - started).toBeLessThan(SETTLE_MS);
    expect(deadlineFailure(caught)).toBe(true);
    expect(scope.expired).toBe(true);
    expect(counts.discards).toBe(1);
    expect(counts.releases).toBe(0);
  });

  for (const [read, sql] of [
    ['block config', /FROM config WHERE key NOT LIKE/i],
    ['getConfigValues', /FROM config WHERE key = ANY/i],
    ['readPageSizeRows', /page_embedding_budget/i],
    ['readPageSnapshot', /snapshot_withdrawals/i],
  ] as const) test(`contentSanityEntry stalled ${read} aborts, marks scope expired, and discards its connection`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-audit-deadline-'));
    try {
      await withEnv({ GBRAIN_HOME: dir, GBRAIN_AUDIT_DIR: dir, GBRAIN_NO_SANITY: undefined, GBRAIN_PAGE_WARN_BYTES: undefined }, async () => {
        logPureOversizeWarns('notes/stalled', 'default', 12, 60_000);
        const counts = { reserved: 0, discards: 0, releases: 0 };
        const fake = makeFakeSql((stmt) => {
          if (sql.test(stmt.text)) return never();
          if (/SELECT id FROM sources/i.test(stmt.text)) return [{ id: 'default' }];
          if (/page_embedding_budget/i.test(stmt.text)) return [{ slug: 'notes/stalled', bytes: '50000', segmented: false }];
          return [];
        });
        const reserve = fake.sql.reserve;
        fake.sql.reserve = async () => {
          counts.reserved++;
          const r = await reserve();
          r.discard = () => { counts.discards++; };
          const release = r.release;
          r.release = () => { counts.releases++; release(); };
          return r;
        };
        const pg = new PostgresEngine();
        (pg as unknown as { _sql: unknown })._sql = fake.sql;
        const scope: StatementDeadline = { startedAt: Date.now(), deadlineAt: Date.now() + DEADLINE_MS, expired: false };
        const wrapped = deadlineBoundEngine(pg as unknown as BrainEngine);
        const started = Date.now();
        const check = await withStatementDeadline(scope, () => runAuditRecent(wrapped));
        expect(Date.now() - started).toBeLessThan(SETTLE_MS);
        expect(fake.statements().some(stmt => sql.test(stmt.text))).toBe(true);
        expect(scope.expired).toBe(true);
        expect(counts.discards).toBe(1);
        expect(counts.discards + counts.releases).toBe(counts.reserved);
        // Failing closed on deadline keeps the 12 warnings visible (never silently clears them)
        expect(check.status).toBe('warn');
        expect(check.message).toMatch(/^12 events /);
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
