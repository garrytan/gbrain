/**
 * #10105 / #10109: captured session files whose named source was removed are
 * skipped by sweeps as corpus_source_missing, so doctor memory_writeback must
 * count them separately from the extractable backlog, omit sweep advice when
 * nothing extractable remains, and resolve sources in one batched query (no N+1).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withEnv } from './helpers/with-env.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildMemoryWritebackCheck } from '../src/commands/doctor/checks/memory-writeback.ts';

const DAY = 24 * 60 * 60 * 1000;
let tmp: string;
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'gb-src-missing-10105-'));
  await engine.executeRaw("DELETE FROM sources WHERE id <> 'default'");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function aged(dir: string, name: string, ageDays: number): void {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, '[user]\nan old turn\n');
  const t = new Date(Date.now() - ageDays * DAY);
  utimesSync(p, t, t);
}

describe('#10105 doctor memory_writeback removed-source corpus files', () => {
  test('removed-source files are separated from extractable backlog and do not advise sweep', async () => {
    await withEnv({ GBRAIN_HOME: tmp }, async () => {
      await engine.setConfig('memory.auto_writeback', 'salient');
      mkdirSync(join(tmp, '.gbrain'), { recursive: true });
      writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', memory: { auto_writeback: 'salient' } }) + '\n');
      const spool = join(tmp, '.gbrain', 'transcripts', 'corpus', 'sourced');
      aged(spool, 'sess-gone-1.src-removed-source.txt', 40);
      aged(spool, 'sess-gone-2.src-removed-source.txt', 45);
      aged(spool, 'sess-gone-3.src-other-gone.txt', 35);
      const sourceQueries: string[] = [];
      const origExec = engine.executeRaw.bind(engine);
      const spy = new Proxy(engine, {
        get(target, prop, receiver) {
          if (prop === 'executeRaw') {
            return (sql: string, params?: unknown[]) => {
              if (/FROM\s+sources\b/i.test(sql)) sourceQueries.push(sql);
              return origExec(sql, params);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const check = await buildMemoryWritebackCheck(spy);
      const message = check.message ?? '';
      expect(check.status).toBe('warn');
      expect(check.details?.corpus_backlog).toMatchObject({ pending: 0, past_retention: 0, source_missing: 3 });
      expect(message).toContain('corpus_source_missing');
      expect(message).not.toContain('gbrain sweep --once');
      // Batched source lookup: no N+1 query per corpus file.
      expect(sourceQueries.length).toBeLessThanOrEqual(1);
    });
  });

  test('mixed extractable and removed-source files advise sweep for extractable backlog and note removed-source separately', async () => {
    await withEnv({ GBRAIN_HOME: tmp }, async () => {
      await engine.setConfig('memory.auto_writeback', 'salient');
      mkdirSync(join(tmp, '.gbrain'), { recursive: true });
      writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', memory: { auto_writeback: 'salient' } }) + '\n');
      const spool = join(tmp, '.gbrain', 'transcripts', 'corpus', 'sourced');
      aged(spool, 'sess-live.src-default.txt', 40);
      aged(spool, 'sess-gone.src-removed-source.txt', 40);
      const check = await buildMemoryWritebackCheck(engine);
      const message = check.message ?? '';
      expect(check.status).toBe('warn');
      expect(check.details?.corpus_backlog).toMatchObject({ pending: 1, past_retention: 1, source_missing: 1 });
      expect(message).toContain('gbrain sweep --once');
      expect(message).toContain('corpus_source_missing');
    });
  });

  test('archived source is not counted as corpus_source_missing', async () => {
    await engine.executeRaw("INSERT INTO sources (id, name, archived) VALUES ('arch-src', 'arch-src', true)");
    await withEnv({ GBRAIN_HOME: tmp }, async () => {
      await engine.setConfig('memory.auto_writeback', 'salient');
      mkdirSync(join(tmp, '.gbrain'), { recursive: true });
      writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', memory: { auto_writeback: 'salient' } }) + '\n');
      const spool = join(tmp, '.gbrain', 'transcripts', 'corpus', 'sourced');
      aged(spool, 'sess-arch.src-arch-src.txt', 40);
      const check = await buildMemoryWritebackCheck(engine);
      expect(check.details?.corpus_backlog).toMatchObject({ pending: 1, past_retention: 1, source_missing: 0 });
    });
  });
});
