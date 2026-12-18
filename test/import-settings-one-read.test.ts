/**
 * One Markdown file import reads the brain's settings in one statement.
 *
 * Protects: the settings a file's preparation needs (the configured root, the
 * content-sanity lift, the contextual-retrieval mode, `brain.timezone`, the
 * mention policy) come from a single config read before the write transaction
 * opens. Read one by one they cost five round trips per file, which is what an
 * import against a remote Postgres waits on.
 * Fails when: a per-file settings read goes to the database on its own again,
 * or the snapshot outlives its file (a setting changed between two files must
 * reach the second one).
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

const dir = mkdtempSync(join(tmpdir(), 'gbrain-import-settings-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Statements up to the write transaction's BEGIN: what the file costs before anything is written. */
function beforeWrite(records: StatementRecord[]): StatementRecord[] {
  const ordered = [...records].sort((a, b) => a.t - b.t);
  const begin = ordered.findIndex(record => /^\s*begin\b/i.test(record.sql));
  expect(begin).toBeGreaterThan(0);
  return ordered.slice(0, begin).filter(record => record.kind === 'execute' || record.kind === 'simple');
}
const readsConfig = (record: StatementRecord) => /\bFROM\s+config\b/i.test(record.sql);

for (const backend of testBackends()) {
  describe(`file import settings reads (${backend})`, () => {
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
      writeFileSync(join(dir, backend, relative), `---\ntitle: ${name}\ntype: note\ndate: "2026-03-01T23:30:00"\ntags: [alpha]\n---\n\nThe ${name} note has a body of its own.\n`);
      const result = await importFromFile(engine, join(dir, backend, relative), relative, { noEmbed: true });
      expect(result.status).toBe('imported');
    };
    const effectiveDate = async (name: string) => {
      const [row] = await engine.executeRaw<{ at: string }>(
        `SELECT to_char(effective_date AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI') AS at FROM pages WHERE slug = $1`, [`notes/${name}`]);
      return row?.at;
    };

    test('the settings reads before the write transaction are one statement', async () => {
      await importNote('warm');
      const records = beforeWrite(await counted(() => importNote('counted')));
      expect(records.filter(readsConfig).map(record => record.sql.replace(/\s+/g, ' ').trim()))
        .toEqual([expect.stringContaining('key NOT LIKE')]);
    }, 120_000);

    test('a setting changed between two files applies to the second', async () => {
      await importNote('utc');
      expect(await effectiveDate('utc')).toBe('2026-03-01T23:30');
      await engine.setConfig('brain.timezone', 'America/Los_Angeles');
      await importNote('pacific');
      expect(await effectiveDate('pacific')).toBe('2026-03-02T07:30');
    }, 120_000);
  });
}
