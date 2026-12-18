/**
 * A transaction's settings restores cost no round trip of their own.
 *
 * Protects: on Postgres, the restore of the write-attribution settings at the
 * end of a file import's transaction is sent with its COMMIT, and the restore
 * of `lock_timeout` after a link replacement's page guards is sent with the
 * reads that follow it, as a coordinated write's restore already is
 * (`settleAtCommit`). Awaited, each was one more round trip per page against
 * a remote database. PGLite has no network; both engines write the same rows.
 * Fails when: the statement after a restore waits for the restore's answer.
 * Seams: the wire trace, whose records carry each statement's send time and
 * the time to its answer.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractStaleFromDB } from '../src/commands/extract.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromFile } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { countPgliteStatements, readSqlTrace, type StatementRecord } from './helpers/statement-counter.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const dir = mkdtempSync(join(tmpdir(), 'gbrain-settings-restore-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const answered = (record: StatementRecord) => record.t + record.ms!;

for (const backend of testBackends()) {
  describe(`transaction settings restores (${backend})`, () => {
    const trace = join(dir, `trace-${backend}.jsonl`);
    let engine: BrainEngine;
    let close: () => Promise<void> = async () => {};
    let counted: (run: () => Promise<void>) => Promise<StatementRecord[]>;

    beforeAll(async () => {
      writeFileSync(trace, '');
      if (backend === 'pglite') {
        const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema();
        engine = lite; close = () => lite.disconnect();
        counted = async run => { const counter = countPgliteStatements(lite); try { await run(); } finally { counter.stop(); } return counter.records; };
      } else {
        // One connection, so the warm-up prepares the statements on the connection the measured run uses.
        const pg = await withEnv({ GBRAIN_SQL_TRACE: trace }, () => isolatedPersistencePostgres(requirePostgresTestDatabase(), 'instance', 1));
        engine = pg.engine; close = pg.close;
        counted = async run => {
          const started = performance.timeOrigin + performance.now();
          await run();
          const ended = performance.timeOrigin + performance.now();
          await Bun.sleep(1200); // the trace flushes every second
          return readSqlTrace(trace).filter(record => record.t >= started && record.t <= ended);
        };
      }
    }, 300_000);
    afterAll(() => close());

    const importNote = async (name: string) => {
      const relative = `notes/${name}.md`;
      mkdirSync(join(dir, backend, 'notes'), { recursive: true });
      writeFileSync(join(dir, backend, relative), `---\ntitle: ${name}\ntype: note\n---\n\nThe ${name} note mentions [[notes/first|the first note]].\n`);
      expect((await importFromFile(engine, join(dir, backend, relative), relative, { noEmbed: true })).status).toBe('imported');
    };
    const extract = async () => { await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true, mentions: false }); };
    const ordered = (records: StatementRecord[]) => records.filter(record => record.kind === 'execute' || record.kind === 'simple').sort((a, b) => a.t - b.t);

    test('the attribution restore of an import is sent with its COMMIT', async () => {
      await importNote('first');
      await importNote('second');
      const records = ordered(await counted(() => importNote('counted')));
      const commit = records.findIndex(record => /^\s*commit\b/i.test(record.sql));
      const restore = records[commit - 1]!;
      expect(restore.sql).toContain('set_config(t.name, t.value, true)');
      if (backend === 'postgres') expect(records[commit]!.t).toBeLessThan(answered(restore));
      const [row] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pages WHERE slug = 'notes/counted'`);
      expect(row!.n).toBe(1);
    }, 120_000);

    test('the lock_timeout restore of a link replacement is sent with the reads after it', async () => {
      await extract();
      await importNote('linked');
      const records = ordered(await counted(extract));
      const generation = records.findIndex(record => /^\s*SELECT value FROM config WHERE key = \$1 FOR SHARE/.test(record.sql));
      expect(generation).toBeGreaterThan(0);
      if (backend === 'postgres') {
        const restore = records[generation - 1]!;
        expect(restore.sql).toContain("set_config('lock_timeout',$1,true)");
        expect(records[generation]!.t).toBeLessThan(answered(restore));
      }
      const links = await engine.executeRaw<{ slug: string }>(
        `SELECT f.slug FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
          WHERE t.slug = 'notes/first' AND f.slug = 'notes/linked'`);
      expect(links).toHaveLength(1);
    }, 120_000);
  });
}
