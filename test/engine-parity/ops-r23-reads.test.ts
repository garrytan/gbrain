/**
 * BrainEngine parity: op-level reads that took the engine's raw SQL path (round 23, ops lane). Each case runs the op
 * over the arm's engine and compares the answer, so a Rust arm that refused the raw statement is a failure.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the `__all__` entity source walk (entitySources with a trusted local caller and no source parameter)
 *    returns every live source, `default` and the others in byte order of id, and leaves out an archived source, on
 *    every arm.
 *  - Contract: findTrajectory leaves out profile.<facet> claims inside the read, so a full page of tied profile rows newer
 *    than a metric point does not hide that point, and a label that only looks like a profile facet stays a point.
 *  - Contract: a CJK keyword page search and count read `A OR B` as an OR of AND groups (cjkMatchGroups), as the SQL
 *    statement does, so a page holding only one alternative is found and counted.
 *  - Regression (CJK): the Rust member flattened the alternatives into one AND, so `東京 OR 大阪` found neither page that held
 *    only one of the two words.
 *  - Regression (trajectory): the Rust member read the newest 500 rows, dropped profile claims afterwards and repeated the
 *    same tied timestamp, so with 500 tied profile rows the older metric was never reached and `points` came back empty.
 *  - Regression (sources): the walk read the sources with `executeRaw('SELECT id FROM sources ...')`, which the Rust engine
 *    refuses (engine_capability_missing), so a local or `--as` entity lookup across all sources failed on Rust.
 *  - Why existing coverage misses it: test/as-preview-historical-source-reads.test.ts runs on PGLite and Postgres only.
 *  - Seam: none. Sources are made with the harness helpers; the op is called as the trusted local caller.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { entitySources } from '../../src/core/verbs/entity-source.ts';
import { archiveSource, createSource, parityArms } from './harness.ts';
import { chunk, seedPage } from './chunk-fixtures.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const at = (s: string) => new Date(s);

const quietLogger = { info() {}, warn() {}, error() {} };

describe('engine parity: ops r23 reads', () => {
  parityTest('the __all__ entity source walk reads the live sources through listAllSources, in byte order, without an archived one',
    { methods: ['listAllSources'] }, async (engine, backend) => {
      for (const id of ['team-b', 'team-a', 'a1', 'gone']) await createSource(engine, backend, id, { federated: true });
      await archiveSource(engine, backend, 'gone');
      const walked = await entitySources({ engine: engine as BrainEngine, sourceId: '__all__', remote: false, dryRun: false, config: { engine: engine.kind } as never, logger: quietLogger as never } as OperationContext, {}, 'entity');
      expect(walked.sources.slice().sort()).toEqual(['a1', 'default', 'team-a', 'team-b']);
      return walked;
    });

  parityTest('findTrajectory skips profile.<facet> claims before it applies the limit, so 500 tied profile rows never hide a metric point',
    { methods: ['insertFact', 'findTrajectory'] }, async engine => {
      const ent = 'people/trajectory-example';
      const put = (fact: string, claim_metric: string, valid_from: string, claim_value: number) =>
        engine.insertFact({ entity_slug: ent, source: 'mcp:remember', fact, claim_metric, claim_value, valid_from: at(valid_from), visibility: 'world' }, { source_id: 'default' });
      await put('size without an item', 'profile.size', '2025-11-01T00:00:00Z', 1);
      await put('not a facet', 'profile.bogus', '2025-12-01T00:00:00Z', 2);
      await put('MRR 10k', 'mrr', '2026-01-01T00:00:00Z', 10000);
      for (let i = 0; i < 500; i++) await put(`diet ${i}`, i % 2 === 0 ? 'profile.diet' : 'Profile.Size.Shoe', '2026-06-01T00:00:00Z', i);
      const texts = (rows: Awaited<ReturnType<BrainEngine['findTrajectory']>>) => rows.map(p => p.text);
      const newest = texts(await engine.findTrajectory({ entitySlug: ent, remote: false, limit: 1 }));
      const all = texts(await engine.findTrajectory({ entitySlug: ent, remote: false }));
      const remote = texts(await engine.findTrajectory({ entitySlug: ent, limit: 2 }));
      expect({ newest, all, remote }).toEqual({ newest: ['MRR 10k'], all: ['size without an item', 'not a facet', 'MRR 10k'], remote: ['not a facet', 'MRR 10k'] });
      return { newest, all, remote };
    });

  parityTest('a CJK keyword page search reads OR as alternatives of AND-ed words: countKeywordPages and searchKeywordPages agree with the statement',
    { methods: ['putPage', 'countKeywordPages', 'searchKeywordPages'] }, async engine => {
      const page = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '' });
      await seedPage(engine, { slug: 'notes/tokyo', input: page('Tokyo'), chunks: [chunk(0, '東京の天気は晴れです')] });
      await seedPage(engine, { slug: 'notes/osaka', input: page('Osaka'), chunks: [chunk(0, '大阪の天気は雨です')] });
      await seedPage(engine, { slug: 'notes/both', input: page('Both'), chunks: [chunk(0, '東京と大阪の天気')] });
      await seedPage(engine, { slug: 'notes/kyoto', input: page('Kyoto'), chunks: [chunk(0, '京都の天気は曇りです')] });
      const slugs = async (q: string) => (await engine.searchKeywordPages(q, undefined, { limit: 10 })).map(r => r.slug).sort();
      const first = await engine.searchKeywordPages('東京 OR 大阪', undefined, { limit: 1 });
      const out = {
        orCount: await engine.countKeywordPages('東京 OR 大阪'),
        orPages: await slugs('東京 OR 大阪'),
        andCount: await engine.countKeywordPages('東京 大阪'),
        andPages: await slugs('東京 大阪'),
        mixedPages: await slugs('東京 大阪 OR 京都'),
        firstPage: first.length,
      };
      expect(out).toEqual({
        orCount: 3, orPages: ['notes/both', 'notes/osaka', 'notes/tokyo'], andCount: 1, andPages: ['notes/both'],
        mixedPages: ['notes/both', 'notes/kyoto'], firstPage: 1,
      });
      return out;
    });
});
