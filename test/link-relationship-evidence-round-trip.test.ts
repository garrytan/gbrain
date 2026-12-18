/**
 * A relationship-state refresh reads its evidence in one round trip.
 *
 * Protects: inside a transaction on Postgres, the three independent reads of
 * `refreshRelationships` (assertions, transitions, stored state rows) are sent
 * together. A stale link pass refreshes once or twice per page, so reading
 * them one after another cost two extra round trips per refresh against a
 * remote database. PGLite has no network and runs them in order; both engines
 * write the same state.
 * Fails when: one of the reads waits for the answer to another.
 * Seams: the wire trace, whose records carry each statement's send time and
 * the time to its answer.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { refreshRelationships, type RelationshipKey } from '../src/core/link-relationships.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { countPgliteStatements, readSqlTrace, type StatementRecord } from './helpers/statement-counter.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const dir = mkdtempSync(join(tmpdir(), 'gbrain-relationship-round-trip-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The three evidence reads, recognised by their select lists (the trace keeps the head of each statement). */
const isEvidenceRead = (record: StatementRecord) => record.kind === 'execute'
  && /^\s*SELECT (?:v\.from_page_id, v\.to_page_id, v\.link_type,\s+(?:COALESCE\(l\.origin_page_id|lt\.origin_page_id AS origin_id)|lr\.from_page_id, lr\.to_page_id)/.test(record.sql);

for (const backend of testBackends()) {
  describe(`relationship evidence reads (${backend})`, () => {
    const trace = join(dir, `trace-${backend}.jsonl`);
    let engine: BrainEngine;
    let close: () => Promise<void> = async () => {};
    let counted: (run: () => Promise<void>) => Promise<StatementRecord[]>;
    let keys: RelationshipKey[] = [];

    beforeAll(async () => {
      writeFileSync(trace, '');
      if (backend === 'pglite') {
        const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema();
        engine = lite; close = () => lite.disconnect();
        counted = async run => { const counter = countPgliteStatements(lite); try { await run(); } finally { counter.stop(); } return counter.records; };
      } else {
        // One connection, so the warm-up prepares the statements on the connection the measured refresh uses.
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
      for (const [slug, type] of [['people/ana-example', 'person'], ['companies/acme-example', 'company']] as const) {
        await engine.putPage(slug, { type, title: slug, compiled_truth: 'fixture', timeline: '', frontmatter: {} });
      }
      const rows = await engine.executeRaw<{ id: number; slug: string }>('SELECT id, slug FROM pages');
      const id = (slug: string) => Number(rows.find(row => row.slug === slug)!.id);
      keys = [{ from_page_id: id('people/ana-example'), to_page_id: id('companies/acme-example'), link_type: 'works_at' }];
      await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'works_at', 'markdown')`, [keys[0]!.from_page_id, keys[0]!.to_page_id]);
    }, 300_000);
    afterAll(() => close());

    const refresh = () => engine.transaction(async tx => { await refreshRelationships(tx, keys); });

    test('the refresh writes both scopes of the relationship', async () => {
      await refresh();
      const state = await engine.executeRaw<{ scope: string; status_now: string }>('SELECT scope, status_now FROM link_relationships ORDER BY scope');
      expect(state.map(row => row.scope)).toEqual(['all', 'world']);
    }, 120_000);

    test('its three evidence reads share a round trip on Postgres', async () => {
      await refresh();
      const reads = (await counted(refresh)).filter(isEvidenceRead).sort((a, b) => a.t - b.t);
      expect(reads).toHaveLength(3);
      if (backend === 'postgres') {
        const firstAnswer = reads[0]!.t + reads[0]!.ms!;
        expect(reads[1]!.t).toBeLessThan(firstAnswer);
        expect(reads[2]!.t).toBeLessThan(firstAnswer);
      }
    }, 120_000);
  });
}
