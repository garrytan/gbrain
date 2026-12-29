/**
 * A forgotten fact is not given back as a current one by the answers that are cut from a page's stored text
 * (search/evidence-delivery.ts): `search`, `query` with each return unit, and `recall` with words.
 *
 * 1. Protects: a row taken back by `forget`, on this page or on every page of the source, is struck or gone there too,
 *    as it is in `get_page`. A fact nobody forgot stays.
 * 2. Fails when: such an answer shows the forgotten claim unstruck, or loses the other fact.
 * 3. Real seams: `put_page`, `remember` and `forget` through MCP dispatch as a remote caller, then the real reads, on
 *    PGLite and, with DATABASE_URL, on Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { operations } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall, type DispatchOpts } from '../src/mcp/dispatch.ts';
import { allowedOpNames } from '../src/mcp/surface.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const REMOTE = { remote: true, transport: 'http', surface: 'full', allowedOps: allowedOpNames(operations, 'full'), sourceId: 'default' } as DispatchOpts;
const READS: Array<[string, Record<string, unknown>]> = [['search', {}], ['recall', {}], ['query', { expand: false }], ['query', { expand: false, return_unit: 'section' }], ['query', { expand: false, return_unit: 'page' }]];
/** A page kept whole, long enough to be answered with parts of it, and one answered whole. */
const SIZES = { short: 2, long: 48 };
/** `ONLY`: taken back on this page. `EVERYWHERE`: taken back in the whole source. `GONE`: purged. `KEPT`: still a fact. */
const CLAIMS = { ONLY: 'gives a rebate of 24 percent', EVERYWHERE: 'gives a bonus pallet each spring', GONE: 'gives the gate code 4417', KEPT: 'gives a discount of 9 percent' };

for (const kind of testBackends()) {
  describe(`forgotten facts in answers (${kind})`, () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-forgotten-facts-'));
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const call = (tool: string, args: Record<string, unknown>) => withEnv({ GBRAIN_HOME: home }, async () => {
      const r = await dispatchToolCall(engine, tool, args, REMOTE) as { content: Array<{ text: string }>; isError?: boolean };
      expect({ tool, error: r.isError ? r.content[0]!.text : false }).toEqual({ tool, error: false });
      return JSON.parse(r.content[0]!.text) as Record<string, any>;
    });
    const slugOf = (size: string) => `companies/${size}-example`;
    /** The claims an answer gives as facts: one struck through is no longer one. */
    const shown = (answer: unknown, size: string) => {
      const text = JSON.stringify(answer).replaceAll(/~~[^~]*~~/g, '');
      return Object.entries(CLAIMS).flatMap(([name, claim]) => text.includes(`Widget-co ${size} ${claim}`) ? [name] : []);
    };

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
      for (const [size, sentences] of Object.entries(SIZES)) {
        const prose = Array.from({ length: sentences }, (_, i) => `${i % 8 ? '' : `\n\n## Week ${i / 8 + 1}\n\n`}On day ${i + 1} supplier ${i + 1} sent pallet ${i + 1}, and we counted the crates, the seals and the invoice before we stored it.`).join(' ');
        await call('put_page', { slug: slugOf(size), content: `---\ntype: company\ntitle: Widget-co ${size}\n---\n# Widget-co ${size}\n${prose}\n` });
        for (const claim of Object.values(CLAIMS)) await call('remember', { fact: `Widget-co ${size} ${claim}`, entity: slugOf(size), provenance: 'test', visibility: 'world' });
      }
    }, 240_000);
    afterAll(async () => { await close?.(); rmSync(home, { recursive: true, force: true }); });

    const claims = (size: string) => Promise.all(READS.map(async ([tool, args]) => [`${tool} ${args.return_unit ?? ''}`, shown(await call(tool, { query: `What does Widget-co ${size} give: rebate, bonus pallet, gate code, discount?`, limit: 20, ...args }), size)]));
    const each = (names: string[]) => READS.map(([tool, args]) => [`${tool} ${args.return_unit ?? ''}`, names]);

    for (const size of Object.keys(SIZES)) {
      test(`${size} page: no answer gives a forgotten fact back`, async () => {
        expect(await claims(size)).toEqual(each(Object.keys(CLAIMS)));
        const [fact] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact = $1', [`Widget-co ${size} ${CLAIMS.ONLY}`]);
        await call('forget', { id: String(fact!.id), reason: 'wrong' });
        expect(await claims(size)).toEqual(each(['EVERYWHERE', 'GONE', 'KEPT']));
      }, 120_000);
    }

    test('long page: nor one that was taken back in the whole source, or purged', async () => {
      await engine.executeRaw("INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ('default', 'world', '*', gbrain_fact_fingerprint($1))", [`Widget-co long ${CLAIMS.EVERYWHERE}`]);
      await engine.executeRaw("INSERT INTO fact_purges (source_id, visibility, subject, fact_hash) VALUES ('default', 'world', $1, gbrain_fact_fingerprint($2))", [slugOf('long'), `Widget-co long ${CLAIMS.GONE}`]);
      await engine.executeRaw('DELETE FROM facts WHERE fact = ANY($1::text[])', [[`Widget-co long ${CLAIMS.EVERYWHERE}`, `Widget-co long ${CLAIMS.GONE}`]]);
      expect(await claims('long')).toEqual(each(['KEPT']));
    }, 120_000);
  });
}
