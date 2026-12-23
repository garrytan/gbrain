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
page_types:
  - name: artifact
    primitive: concept
    path_prefixes: [artifacts/]
  - name: lab
    primitive: entity
    path_prefixes: [labs/]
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
  - name: validates
    inverse: validated_by
    temporal: event
    chain:
      subject_types: [project]
      object_types: [artifact]
      question:
        verbs: [validate, validates]
  - name: commissioned
    inverse: commissioned_by
    temporal: event
    chain:
      subject_types: [lab]
      object_types: [project]
      question:
        verbs: [commissioned]
frontmatter_links: []
`;



const COMBINED_PACK = `api_version: gbrain-schema-pack-v1
name: chain-combined-fixture
version: 0.1.0
description: combined chain fixture
extends: gbrain-base-v2
link_types:
  - name: built
    inverse: built_by
    temporal: event
    chain:
      subject_types: [company]
      object_types: [project]
      question:
        verbs: [built]
  - name: source_reference_for
    inverse: source_evidenced_by
    temporal: state
    chain:
      subject_types: [project]
      object_types: [deal]
      question:
        verbs: [prove]
frontmatter_links: []
`;

const SOURCE_PACK = `api_version: gbrain-schema-pack-v1
name: chain-source-fixture
version: 0.1.0
description: source chain fixture
extends: gbrain-base-v2
link_types:
  - name: source_built
    inverse: source_built_by
    temporal: event
    chain:
      subject_types: [company]
      object_types: [project]
      question:
        verbs: [assembled]
  - name: source_reference_for
    inverse: source_evidenced_by
    temporal: state
    chain:
      subject_types: [project]
      object_types: [deal]
      question:
        verbs: [prove, proves]
frontmatter_links: []
`;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gbrain-chain-question-'));
  home = join(dir, 'home');
  mkdirSync(join(home, '.gbrain', 'schema-packs', 'chain-question-fixture'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'schema-packs', 'chain-question-fixture', 'pack.yaml'), PACK);
  mkdirSync(join(home, '.gbrain', 'schema-packs', 'chain-source-fixture'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'schema-packs', 'chain-source-fixture', 'pack.yaml'), SOURCE_PACK);
  mkdirSync(join(home, '.gbrain', 'schema-packs', 'chain-combined-fixture'), { recursive: true });
  writeFileSync(join(home, '.gbrain', 'schema-packs', 'chain-combined-fixture', 'pack.yaml'), COMBINED_PACK);
  await withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('schema_pack', 'chain-question-fixture');
    for (const [slug, type] of [['companies/acme-example', 'company'], ['projects/widget-tool', 'project'], ['deals/widget-deal', 'deal']] as const) {
      await engine.putPage(slug, { type: type as never, title: slug, compiled_truth: `${slug} body`, timeline: '' });
      await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: `${slug} body` }]);
    }
    await engine.addLink('projects/widget-tool', 'companies/acme-example', 'the tool names acme as builder', 'built', 'frontmatter');
    await engine.addLink('projects/widget-tool', 'deals/widget-deal', 'the tool is proof for the deal', 'reference_for', 'markdown');
    // projects/river-lab is a deliberate same-title fuzzy-resolution decoy: the typed lab anchor must win it.
    for (const [slug, type, title] of [['artifacts/widget-artifact', 'artifact', 'Widget Artifact'], ['labs/river-lab', 'lab', 'River Lab'], ['projects/river-lab', 'project', 'River Lab']] as const) {
      await engine.putPage(slug, { type: type as never, title, compiled_truth: `${title} body`, timeline: '' });
      await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: `${title} body` }]);
    }
    await engine.addLink('projects/widget-tool', 'artifacts/widget-artifact', 'the tool validates the artifact', 'validates', 'markdown');
    await engine.addLink('labs/river-lab', 'projects/widget-tool', 'the lab commissioned the tool', 'commissioned', 'markdown');
    for (const [slug, type, title] of [
      ['people/alice-example', 'person', 'Alice E. Example'],
      ['people/alice-example-2', 'person', 'Alice Example'],
      ['people/first-founder-example', 'person', 'First Founder Example'],
      ['people/second-founder-example', 'person', 'Second Founder Example'],
      ['companies/alice-first-example', 'company', 'Alice First Example'],
      ['companies/alice-second-example', 'company', 'Alice Second Example'],
    ] as const) {
      await engine.putPage(slug, { type: type as never, title, compiled_truth: `${title} body`, timeline: '' });
      await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: `${title} body` }]);
    }
    await engine.addLink('people/alice-example', 'companies/alice-first-example', 'alice backed the first company', 'invested_in', 'manual');
    await engine.addLink('people/alice-example-2', 'companies/alice-second-example', 'the other alice backed the second company', 'invested_in', 'manual');
    await engine.addLink('people/first-founder-example', 'companies/alice-first-example', 'founded the first company', 'founded', 'manual');
    await engine.addLink('people/second-founder-example', 'companies/alice-second-example', 'founded the second company', 'founded', 'manual');
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('projects', 'projects') ON CONFLICT (id) DO NOTHING`);
    await engine.setConfig('schema_pack.source.projects', 'chain-source-fixture');
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('combined', 'combined') ON CONFLICT (id) DO NOTHING`);
    await engine.setConfig('schema_pack.source.combined', 'chain-combined-fixture');
    for (const [slug, type] of [['companies/source-acme-example', 'company'], ['projects/source-widget-tool', 'project'], ['deals/source-widget-deal', 'deal']] as const) {
      await engine.putPage(slug, { type: type as never, title: slug, compiled_truth: `${slug} body`, timeline: '' }, { sourceId: 'projects' } as never);
      await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: `${slug} body` }], { sourceId: 'projects' });
    }
    await engine.addLink('companies/source-acme-example', 'projects/source-widget-tool', 'source acme assembled the tool', 'source_built', 'markdown', undefined, undefined, { fromSourceId: 'projects', toSourceId: 'projects' } as never);
    await engine.addLink('projects/source-widget-tool', 'deals/source-widget-deal', 'the source tool proves the deal', 'source_reference_for', 'markdown', undefined, undefined, { fromSourceId: 'projects', toSourceId: 'projects' } as never);
    for (const [slug, type, title, frontmatter] of [
      ['projects/weekly-review-example', 'source', 'Weekly Review Example Transcript', { subtype: 'meeting' }],
      ['meetings/weekly-review-example', 'meeting', 'Weekly Review Example', undefined],
      ['people/weekly-attendee-example', 'person', 'Weekly Attendee Example', undefined],
      ['companies/weekly-company-example', 'company', 'Weekly Company Example', undefined],
    ] as const) {
      await engine.putPage(slug, { type: type as never, title, compiled_truth: `${title} body`, timeline: '', ...(frontmatter ? { frontmatter } : {}) });
      await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: `${title} body` }]);
    }
    await engine.addLink('people/weekly-attendee-example', 'meetings/weekly-review-example', 'attended the weekly review', 'attended', 'manual');
    await engine.addLink('people/weekly-attendee-example', 'companies/weekly-company-example', 'founded the weekly company', 'founded', 'manual');
    for (const sourceId of ['default', 'projects'] as const) {
      const pageOpts = sourceId === 'default' ? undefined : { sourceId } as never;
      const linkOpts = sourceId === 'default' ? undefined : { fromSourceId: sourceId, toSourceId: sourceId } as never;
      for (const [slug, type, title] of [
        ['people/merged-owner-example', 'person', 'Merged Owner Example'],
        ['people/merged-employee-example', 'person', 'Merged Employee Example'],
        ['companies/merged-company-example', 'company', 'Merged Company Example'],
      ] as const) {
        await engine.putPage(slug, { type: type as never, title, compiled_truth: `${title} body`, timeline: '' }, pageOpts as never);
        await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: `${title} body` }], { sourceId });
      }
      await engine.addLink('people/merged-owner-example', 'companies/merged-company-example', 'founded the merged company', 'founded', 'manual', undefined, undefined, linkOpts);
      await engine.addLink('people/merged-employee-example', 'companies/merged-company-example', 'works at the merged company', 'works_at', 'manual', undefined, undefined, linkOpts);
      const ownerSlug = sourceId === 'default' ? 'people/federated-owner-example' : 'people/project-owner-example';
      const employeeSlug = sourceId === 'default' ? 'people/federated-employee-example' : 'people/project-employee-example';
      const companySlug = sourceId === 'default' ? 'companies/federated-company-example' : 'companies/project-company-example';
      for (const [slug, type, title] of [
        [ownerSlug, 'person', 'Federated Owner Example'],
        [employeeSlug, 'person', sourceId === 'default' ? 'Federated Employee Example' : 'Project Employee Example'],
        [companySlug, 'company', sourceId === 'default' ? 'Federated Company Example' : 'Project Company Example'],
      ] as const) {
        await engine.putPage(slug, { type: type as never, title, compiled_truth: `${title} body`, timeline: '' }, pageOpts as never);
        await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_source: 'compiled_truth', chunk_text: `${title} body` }], { sourceId });
      }
      await engine.addLink(ownerSlug, companySlug, 'founded the federated company', 'founded', 'manual', undefined, undefined, linkOpts);
      await engine.addLink(employeeSlug, companySlug, 'works at the federated company', 'works_at', 'manual', undefined, undefined, linkOpts);
    }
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

  test('pack endpoint types classify custom answer nouns', () => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
    const rows = await buildRelationalArm(engine, 'Which artifacts do the projects Acme Example built validate?', {
      planner: true,
    });
    expect(rows.find(r => r.relational?.role === 'answer')?.slug).toBe('artifacts/widget-artifact');
  }));

  test('typed exact-title resolution seeds a pack-defined anchor type', () => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
    const rows = await buildRelationalArm(engine, 'Which deals do the projects River Lab commissioned support?', {
      planner: true,
    });
    expect(rows.find(r => r.relational?.role === 'answer')?.slug).toBe('deals/widget-deal');
  }));

  test('an exact basename seed beats another page carrying the queried title', () => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
    const rows = await buildRelationalArm(engine, 'Who founded the companies Alice Example invested in?', {
      planner: true,
    });
    const answers = rows.filter(r => r.relational?.role === 'answer').map(r => r.slug);
    expect(answers).toContain('people/first-founder-example');
    expect(answers).not.toContain('people/second-founder-example');
  }));

  test('chain seed eligibility uses the executor stored meeting type rather than legacy transcript metadata', () => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
    const rows = await buildRelationalArm(engine, 'Which companies did the attendees of Weekly Review Example found?', {
      planner: true,
    });
    expect(rows.find(r => r.relational?.role === 'answer')?.slug).toBe('companies/weekly-company-example');
  }));

  test('date-bounded custom chains orient reverse frontmatter rows', () => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
    const rows = await buildRelationalArm(engine, 'Which deals do the projects Acme Example built support?', {
      planner: true,
      beforeDate: '2999-01-01T00:00:00Z', beforeDateInclusive: true,
    });
    expect(rows.find(r => r.relational?.role === 'answer')?.slug).toBe('deals/widget-deal');
  }));

  test('explicit hops validate against a selected remote source pack', () => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
    const remoteCtx = { ...ctx(), remote: true, sourceId: 'default', localFederatedSourceIds: ['default', 'projects'] };
    const res = await operationsByName.traverse_graph.handler(remoteCtx, {
      slug: 'companies/source-acme-example',
      source_id: 'projects',
      hops: [{ link_type: 'source_built', toward: 'object' }, { link_type: 'source_reference_for', toward: 'object' }],
    }) as any;
    expect(res.diagnostics.status).toBe('fired');
    expect(res.answers.map((a: any) => a.slug)).toEqual(['deals/source-widget-deal']);
    await expect(operationsByName.traverse_graph.handler(remoteCtx, {
      slug: 'companies/source-acme-example',
      source_id: 'projects',
      hops: [{ link_type: 'built', toward: 'object' }],
    })).rejects.toMatchObject({ code: 'invalid_params' });
  }));

  test('explicit federated hops reject a chain no one selected pack can walk', () => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
    const remoteCtx = { ...ctx(), remote: true, sourceId: 'default', localFederatedSourceIds: ['default', 'projects'] };
    for (const slug of ['companies/acme-example', 'companies/missing-example']) {
      await expect(operationsByName.traverse_graph.handler(remoteCtx, {
        slug,
        all_sources: true,
        hops: [{ link_type: 'built', toward: 'object' }, { link_type: 'source_reference_for', toward: 'object' }],
      })).rejects.toMatchObject({ code: 'invalid_params' });
    }
  }));

  test('local all-sources validation considers live packs without a matching anchor', () => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
    const res = await operationsByName.traverse_graph.handler(ctx(), {
      slug: 'companies/acme-example',
      all_sources: true,
      hops: [{ link_type: 'built', toward: 'object' }, { link_type: 'source_reference_for', toward: 'object' }],
    }) as any;
    expect(res.diagnostics.status).toBe('no_edges');
    expect(res.answers).toEqual([]);
  }));

  test('source_ids planning uses the selected source pack', () => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
    let meta: any;
    for (const sourceIds of [['projects'], ['default', 'projects']]) {
      const rows = await buildRelationalArm(engine, 'Which deals do the projects Source Acme Example assembled prove?', {
        planner: true,
        sourceIds,
        onMeta: m => { meta = m; },
      });
      expect(rows.find(r => r.relational?.role === 'answer')?.slug).toBe('deals/source-widget-deal');
      expect(meta.plan).toMatchObject({ status: 'fired', anchor: 'Source Acme Example', answers: 1 });
    }
  }));

  test('federated answers keep the seed that produced their path', () => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
    const rows = await buildRelationalArm(engine, 'Who works at the companies that Federated Owner Example founded?', {
      planner: true,
      sourceIds: ['default', 'projects'],
    });
    const answers = rows.filter(r => r.relational?.role === 'answer' && r.slug.includes('employee-example'));
    const seedBySource = new Map(answers.map(r => [r.source_id, r.relational?.seed]));
    const fanoutSeedBySource = new Map(answers.map(r => [r.source_id, r.relational_seed]));
    expect(seedBySource.get('default')).toBe('people/federated-owner-example');
    expect(seedBySource.get('projects')).toBe('people/project-owner-example');
    expect(fanoutSeedBySource.get('default')).toBe('people/federated-owner-example');
    expect(fanoutSeedBySource.get('projects')).toBe('people/project-owner-example');
  }));

  test('federated planning merges answers across sources grouped by pack', () => withEnv({ GBRAIN_HOME: home, HOME: home }, async () => {
    let meta: any;
    const rows = await buildRelationalArm(engine, 'Who works at the companies that Merged Owner Example founded?', {
      planner: true,
      sourceIds: ['default', 'projects'],
      onMeta: m => { meta = m; },
    });
    const answers = rows.filter(r => r.relational?.role === 'answer' && r.slug === 'people/merged-employee-example');
    expect(new Set(answers.map(r => r.source_id))).toEqual(new Set(['default', 'projects']));
    expect(meta.plan).toMatchObject({ status: 'fired', answers: 2 });
  }));
});
