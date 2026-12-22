/**
 * Pack-declared custom chain signatures and question phrases.
 *
 * Protects the schema-driven path end to end: a pack can make custom verbs
 * valid explicit `traverse_graph` hops and teach the precision-gated
 * multi-hop planner enough vocabulary to answer a proof chain. Regression it
 * catches: signatures accepted but never loaded into graph ops, or planner
 * lexicon additions parsed but chain execution still using only built-ins.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { buildRelationalArm } from '../src/core/search/relational-recall.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { withEnv } from './helpers/with-env.ts';

let dir: string;
let engine: PGLiteEngine;
let home: string;

const PACK = `api_version: gbrain-schema-pack-v1
name: chain-question-fixture
version: 0.1.0
description: chain question fixture
extends: gbrain-base-v2
link_types:
  - name: built
    inverse: built_by
    temporal: event
    chain:
      subject_types: [company]
      object_types: [project]
      question:
        verbs: [built, build, builds]
  - name: reference_for
    inverse: evidenced_by
    temporal: state
    chain:
      subject_types: [project]
      object_types: [deal]
      question:
        verbs: [support, supports]
frontmatter_links: []
`;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gbrain-chain-question-'));
  home = join(dir, 'home');
  mkdirSync(join(home, '.gbrain', 'schema-packs', 'chain-question-fixture'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'schema-packs', 'chain-question-fixture', 'pack.yaml'), PACK);
  await withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('schema_pack', 'chain-question-fixture');
    for (const [slug, type] of [['companies/acme-example', 'company'], ['projects/widget-tool', 'project'], ['deals/widget-deal', 'deal']] as const) {
      await engine.putPage(slug, { type: type as never, title: slug, compiled_truth: `${slug} body`, timeline: '' });
      await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: `${slug} body` }]);
    }
    await engine.addLink('companies/acme-example', 'projects/widget-tool', 'acme built the tool', 'built', 'markdown');
    await engine.addLink('projects/widget-tool', 'deals/widget-deal', 'the tool is proof for the deal', 'reference_for', 'markdown');
  });
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(dir, { recursive: true, force: true });
});

function ctx(): OperationContext {
  return {
    engine: engine as never, config: {} as never, dryRun: false, remote: false, sourceId: 'default',
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
}

describe('schema-pack custom chain signatures', () => {
  test('explicit traverse_graph hops accept pack chain verbs and walk the proof chain', () => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
    const res = await operationsByName.traverse_graph.handler(ctx(), {
      slug: 'companies/acme-example',
      hops: [{ link_type: 'built', toward: 'object' }, { link_type: 'reference_for', toward: 'object' }],
    }) as any;
    expect(res.diagnostics.status).toBe('fired');
    expect(res.answers.map((a: any) => a.slug)).toEqual(['deals/widget-deal']);
    expect(res.paths[0].nodes).toEqual(['companies/acme-example', 'projects/widget-tool', 'deals/widget-deal']);
  }));

  test('pack question phrases drive the natural-language multi-hop planner', () => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
    let meta: any;
    const rows = await buildRelationalArm(engine, 'Which deals do the projects Acme Example built support?', {
      planner: true,
      onMeta: m => { meta = m; },
    });
    expect(rows.find(r => r.relational?.role === 'answer')?.slug).toBe('deals/widget-deal');
    expect(meta.plan).toMatchObject({
      status: 'fired', anchor: 'Acme Example', answers: 1,
      hops: [
        { link_types: ['built'], toward: 'object' },
        { link_types: ['reference_for'], toward: 'object' },
      ],
    });
  }));
});
