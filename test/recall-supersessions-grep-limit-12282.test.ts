/**
 * #12282: `recall --supersessions --grep` filters before the limit.
 *
 * Protects: the supersessions read applies `grep` in SQL, before ORDER BY and
 * LIMIT, like the other fact lists (facts-recall-grep-sql.test.ts), on both
 * recall paths: the `recall` op (MCP, thin client) and the local CLI read
 * (`gbrain recall`). A newer supersession that does not match never takes the
 * slot of an older one that does.
 * Fails when: either path fetches the newest `limit` supersessions and filters
 * them afterwards (master: orchid superseded first, amber second, `--grep
 * orchid --limit 1` returns no fact and total 0 on both).
 *
 * Runs on PGLite and, when DATABASE_URL is set, on real PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { runRecall } from '../src/commands/recall.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const ENTITY = 'people/alice-example';

for (const kind of testBackends()) describe(`#12282 supersessions grep before the limit (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const home = mkdtempSync(join(tmpdir(), 'gbrain-recall-12282-'));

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
    // orchid is superseded first (two hours ago), amber second (one hour ago); slate is current.
    const insert = (fact: string, supersedeId?: number) => engine.insertFact(
      { valid_from: new Date(), fact, kind: 'preference', entity_slug: ENTITY, source: 'test' },
      { source_id: 'default', ...(supersedeId ? { supersedeId } : {}) });
    const orchid = await insert('alice-example favorite color is orchid');
    const amber = await insert('alice-example favorite color is amber', orchid.id);
    await insert('alice-example favorite color is slate', amber.id);
    await engine.executeRaw(`UPDATE facts SET expired_at = now() - interval '2 hours' WHERE id = $1`, [orchid.id]);
    await engine.executeRaw(`UPDATE facts SET expired_at = now() - interval '1 hour' WHERE id = $1`, [amber.id]);
  }, 120_000);

  afterAll(async () => {
    await close();
    rmSync(home, { recursive: true, force: true });
  }, 60_000);

  async function recall(params: Record<string, unknown>) {
    const result = await dispatchToolCall(engine, 'recall', params, { remote: false, sourceId: 'default' });
    expect(result.isError).toBeFalsy();
    return JSON.parse(result.content[0].text) as { facts: Array<{ fact: string }>; total: number };
  }

  /** The local CLI read (`gbrain recall ... --json`), its stdout parsed. */
  async function cli(args: string[]) {
    let out = '';
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => { out += chunk.toString(); return true; }) as typeof process.stdout.write;
    try {
      await withEnv({ GBRAIN_HOME: home }, () => runRecall(engine, args));
    } finally {
      process.stdout.write = write;
    }
    return JSON.parse(out) as { facts: Array<{ fact: string }>; total: number };
  }

  test('an older matching supersession keeps the only slot a newer non-matching one would take', async () => {
    const hit = await recall({ source_id: 'default', supersessions: true, grep: 'orchid', limit: 1 });
    expect(hit.facts.map(f => f.fact)).toEqual(['alice-example favorite color is orchid']);
    expect(hit.total).toBe(1);
  });

  test('without a grep the newest supersession still wins the slot', async () => {
    const newest = await recall({ source_id: 'default', supersessions: true, limit: 1 });
    expect(newest.facts.map(f => f.fact)).toEqual(['alice-example favorite color is amber']);
    expect(newest.total).toBe(1);
  });

  test('gbrain recall --supersessions --grep --limit 1 (the local CLI read) returns the older match', async () => {
    const hit = await cli(['--source-id', 'default', '--supersessions', '--grep', 'orchid', '--limit', '1', '--json']);
    expect(hit.facts.map(f => f.fact)).toEqual(['alice-example favorite color is orchid']);
    expect(hit.total).toBe(1);
    const newest = await cli(['--source-id', 'default', '--supersessions', '--limit', '1', '--json']);
    expect(newest.facts.map(f => f.fact)).toEqual(['alice-example favorite color is amber']);
  });

  test('the engine list filters before its limit, case-insensitively and with LIKE wildcards literal', async () => {
    expect((await engine.listSupersessions('default', { limit: 1, grep: 'ORCHID' })).map(f => f.fact))
      .toEqual(['alice-example favorite color is orchid']);
    expect(await engine.listSupersessions('default', { limit: 5, grep: 'color is %' })).toEqual([]);
    expect((await engine.listSupersessions('default', { limit: 5, grep: '  ' })).map(f => f.fact))
      .toEqual(['alice-example favorite color is amber', 'alice-example favorite color is orchid']);
  });
});
