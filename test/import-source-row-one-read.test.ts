/**
 * One Markdown file import reads its source row once before the write.
 *
 * Protects: the configured root, the owner trust default and the stored
 * contextual-retrieval mode of a file import come from a single read of the
 * `sources` row. Each used to read the row again, one round trip apiece on a
 * remote Postgres. The strict-source guard keeps its own read.
 * Fails when: a preparation step goes back to its own source-row read, or the
 * row outlives its file (a mode changed between two files must reach the
 * second one).
 * Seams: the PGLite statement counter; Postgres through the wire trace.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromFile } from '../src/core/import-file.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { countPgliteStatements, readSqlTrace, type StatementRecord } from './helpers/statement-counter.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const dir = mkdtempSync(join(tmpdir(), 'gbrain-import-source-row-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Statements up to the write transaction's BEGIN: what the file costs before anything is written. */
function beforeWrite(records: StatementRecord[]): StatementRecord[] {
  const ordered = [...records].sort((a, b) => a.t - b.t);
  const begin = ordered.findIndex(record => /^\s*begin\b/i.test(record.sql));
  expect(begin).toBeGreaterThan(0);
  return ordered.slice(0, begin).filter(record => record.kind === 'execute' || record.kind === 'simple');
}
const readsSourceRow = (record: StatementRecord) => /\bFROM\s+sources\s+WHERE\s+id\s*=\s*\$1/i.test(record.sql) && !/\bAS strict\b/.test(record.sql);

for (const backend of testBackends()) {
  describe(`file import source-row reads (${backend})`, () => {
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
        const pg = await withEnv({ GBRAIN_SQL_TRACE: trace }, () => isolatedPersistencePostgres(requirePostgresTestDatabase()));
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
      writeFileSync(join(dir, backend, relative), `---\ntitle: ${name}\ntype: note\n---\n\nThe ${name} note has a body of its own.\n`);
      const result = await importFromFile(engine, join(dir, backend, relative), relative, { noEmbed: true });
      expect(result.status).toBe('imported');
    };
    const storedMode = async (name: string) => {
      const [row] = await engine.executeRaw<{ mode: string | null }>('SELECT contextual_retrieval_mode AS mode FROM pages WHERE slug = $1', [`notes/${name}`]);
      return row?.mode;
    };

    test('the source row is read once before the write transaction', async () => {
      await importNote('warm');
      const records = beforeWrite(await counted(() => importNote('counted')));
      expect(records.filter(readsSourceRow).map(record => record.sql.replace(/\s+/g, ' ').trim())).toHaveLength(1);
    }, 120_000);

    test('a source mode changed between two files applies to the second', async () => {
      await engine.executeRaw(`UPDATE sources SET contextual_retrieval_mode = 'none' WHERE id = 'default'`);
      await importNote('plain');
      expect(await storedMode('plain')).toBe('none');
      await engine.executeRaw(`UPDATE sources SET contextual_retrieval_mode = 'title' WHERE id = 'default'`);
      await importNote('titled');
      expect(await storedMode('titled')).toBe('title');
    }, 120_000);
  });
}
