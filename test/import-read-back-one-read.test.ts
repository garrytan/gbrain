/**
 * The text seal and the post-write read-back of a file import share one read.
 *
 * Protects: after its last page write, an import transaction reads the page
 * row once: the seal needs the row's revision and the read-back needs its
 * content hash, from the same row in the same transaction. Reading it twice
 * cost a round trip per page on a remote Postgres.
 * Fails when: the read-back goes back to its own read, or stops failing the
 * import when the stored row is not what was written.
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

const dir = mkdtempSync(join(tmpdir(), 'gbrain-import-read-back-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Page-row reads from the text seal's read up to COMMIT. */
function readsAfterLastWrite(records: StatementRecord[]): number {
  const ordered = records.filter(record => record.kind === 'execute' || record.kind === 'simple').sort((a, b) => a.t - b.t);
  const commit = ordered.findIndex(record => /^\s*commit\b/i.test(record.sql));
  const inTx = ordered.slice(0, commit);
  const isRead = (record: StatementRecord) => /^\s*WITH chosen AS/.test(record.sql);
  let lastWrite = -1;
  inTx.forEach((record, i) => {
    if (!isRead(record) && /^\s*(?:WITH\b[\s\S]*?\b)?(?:INSERT INTO|DELETE FROM|UPDATE)\s+(?:pages|tags|content_chunks)\b/i.test(record.sql) && !/text_projection_revision\s*=\s*knowledge_revision/.test(record.sql)) lastWrite = i;
  });
  expect(lastWrite).toBeGreaterThan(-1);
  expect(inTx.some(record => /text_projection_revision\s*=\s*knowledge_revision/.test(record.sql))).toBe(true);
  return inTx.slice(lastWrite + 1).filter(isRead).length;
}

for (const backend of testBackends()) {
  describe(`file import read-back (${backend})`, () => {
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

    const importNote = (name: string) => {
      const relative = `notes/${name}.md`;
      mkdirSync(join(dir, backend, 'notes'), { recursive: true });
      writeFileSync(join(dir, backend, relative), `---\ntitle: ${name}\ntype: note\ntags: [alpha]\n---\n\nThe ${name} note has a body of its own.\n`);
      return importFromFile(engine, join(dir, backend, relative), relative, { noEmbed: true });
    };

    test('the seal and the read-back read the page row once', async () => {
      expect((await importNote('warm')).status).toBe('imported');
      const records = await counted(async () => { expect((await importNote('counted')).status).toBe('imported'); });
      expect(readsAfterLastWrite(records)).toBe(1);
    }, 120_000);

    test('a row that does not hold the written hash still fails the import', async () => {
      await engine.executeRaw(`CREATE FUNCTION gbrain_test_tamper() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.slug = 'notes/tampered' THEN NEW.content_hash := 'tampered'; END IF; RETURN NEW; END $$`);
      await engine.executeRaw('CREATE TRIGGER gbrain_test_tamper BEFORE INSERT ON pages FOR EACH ROW EXECUTE FUNCTION gbrain_test_tamper()');
      try {
        await expect(importNote('tampered')).rejects.toThrow(/post-write read-back failed: page 'notes\/tampered' has stale content_hash/);
        expect(await engine.getPage('notes/tampered')).toBeNull();
      } finally {
        await engine.executeRaw('DROP TRIGGER gbrain_test_tamper ON pages');
        await engine.executeRaw('DROP FUNCTION gbrain_test_tamper()');
      }
    }, 120_000);
  });
}
