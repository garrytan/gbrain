/**
 * The opening reads of a page's link replacement share their round trips.
 *
 * Protects: on Postgres, a stale link pass opens each page's transaction by
 * sending together (1) the two pack-declaration reads and the lock_timeout
 * read, and (2) the FOR SHARE read of the extraction generation and the read
 * of the origin page. Awaited one by one these cost three more round trips
 * per page against a remote database. PGLite has no network and runs them in
 * order; both engines write the same links.
 * Fails when: one of those reads waits for the answer to another.
 * Seams: the wire trace, whose records carry each statement's send time and
 * the time to its answer.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractStaleFromDB } from '../src/commands/extract.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { countPgliteStatements, readSqlTrace, type StatementRecord } from './helpers/statement-counter.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const dir = mkdtempSync(join(tmpdir(), 'gbrain-link-preamble-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PACK_KEYS = /^\s*SELECT key FROM config WHERE key LIKE/;
const GENERATION = /^\s*SELECT value FROM config WHERE key = \$1 FOR SHARE/;
const PACK_NAME = /^\s*SELECT value FROM config WHERE key = \$1\s*$/;
const LOCK_TIMEOUT = /FROM pg_settings WHERE name='lock_timeout'/;
const PAGE_READ = /^\s*WITH chosen AS/;

for (const backend of testBackends()) {
  describe(`link replacement opening reads (${backend})`, () => {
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
        // One connection, so the warm-up prepares the statements on the connection the measured pass uses.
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
      await engine.putPage('companies/acme-example', { type: 'company', title: 'Acme Example', compiled_truth: 'fixture', timeline: '', frontmatter: {} });
    }, 300_000);
    afterAll(() => close());

    const addAndExtract = async (name: string) => {
      await engine.putPage(`notes/${name}`, { type: 'note', title: name, compiled_truth: `The ${name} note mentions [[companies/acme-example|Acme]].`, timeline: '', frontmatter: {} });
      await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true, mentions: false });
    };

    test('the pass writes each page\'s link', async () => {
      await addAndExtract('first');
      await addAndExtract('second');
      const links = await engine.executeRaw<{ slug: string }>(
        `SELECT f.slug FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
          WHERE t.slug = 'companies/acme-example' ORDER BY f.slug`);
      expect(links.map(row => row.slug)).toEqual(['notes/first', 'notes/second']);
    }, 120_000);

    test('the opening reads are sent together on Postgres', async () => {
      const records = (await counted(() => addAndExtract('counted')))
        .filter(record => record.kind === 'execute' || record.kind === 'simple').sort((a, b) => a.t - b.t);
      const keys = records.findIndex(record => PACK_KEYS.test(record.sql));
      expect(keys).toBeGreaterThan(-1);
      const from = records.slice(keys);
      const find = (pattern: RegExp) => from.find(record => pattern.test(record.sql))!;
      const generation = find(GENERATION);
      const origin = from.slice(from.indexOf(generation) + 1).find(record => PAGE_READ.test(record.sql))!;
      expect(origin).toBeDefined();
      if (backend === 'postgres') {
        const answered = (record: StatementRecord) => record.t + record.ms!;
        expect(find(PACK_NAME).t).toBeLessThan(answered(from[0]!));
        expect(find(LOCK_TIMEOUT).t).toBeLessThan(answered(from[0]!));
        expect(origin.t).toBeLessThan(answered(generation));
      }
    }, 120_000);
  });
}
