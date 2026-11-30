/**
 * Community small-fix wave 2026-11-30: schema packs, embeddings, skill catalogs.
 * #10773 several inference rules per link verb, #9877 voyage-multimodal-3.5,
 * #9559 Claude Code directory catalogs read only <root>/<name>/SKILL.md.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeInheritedManifest, type BorrowedTypes } from '../src/core/schema-pack/merge.ts';
import { inferLinkTypeFromPack } from '../src/core/schema-pack/link-inference.ts';
import { undeclaredLinkTypeSuggestion } from '../src/core/schema-pack/write-vocabulary.ts';
import type { ResolvedPack } from '../src/core/schema-pack/registry.ts';
import type { PackLinkType, SchemaPackManifest } from '../src/core/schema-pack/manifest-v1.ts';
import { SCHEMA_PACK_API_VERSION } from '../src/core/schema-pack/manifest-v1.ts';
import { getRecipe } from '../src/core/ai/recipes/index.ts';
import { resolveSchemaMultimodalDim } from '../src/core/embedding-dim-check.ts';
import { EMBEDDING_PRICING } from '../src/core/embedding-pricing.ts';
import { readDirSources } from '../src/core/skills/resolver/sources.ts';
import { buildSkillIndex, catalogStatus } from '../src/core/skills/resolver/build.ts';

function mk(name: string, over: Partial<SchemaPackManifest> = {}): SchemaPackManifest {
  return {
    api_version: SCHEMA_PACK_API_VERSION, name, version: '1.0.0', description: '', gbrain_min_version: '0.38.0',
    extends: null, borrow_from: [], page_types: [], link_types: [], frontmatter_links: [],
    takes_kinds: ['fact', 'take', 'bet', 'hunch'], enrichable_types: [], filing_rules: [],
    ...over,
  } as SchemaPackManifest;
}
const rule = (name: string, page_type: string, target_type: string): PackLinkType => ({ name, inference: { page_type, target_type } });
const pairs = (rules: PackLinkType[], verb: string) => rules.filter(r => r.name === verb).map(r => `${r.inference?.page_type}->${r.inference?.target_type}`);
const noBorrow: BorrowedTypes = { page_types: [], link_types: [] };

describe('link_types keep every rule a layer declares for a verb (#10773)', () => {
  test('a single pack keeps both rules of a verb, and the second still infers', () => {
    const merged = mergeInheritedManifest([], mk('solo', {
      link_types: [rule('supports', 'system', 'process'), rule('supports', 'system', 'capability'), rule('located_at', 'project', 'facility')],
    }), noBorrow);
    expect(pairs(merged.link_types, 'supports')).toEqual(['system->process', 'system->capability']);
    expect(inferLinkTypeFromPack(merged, 'system', 'plain prose', undefined, 'capability')).toBe('supports');
  });

  test('a child that declares a verb replaces every parent rule for it and keeps all of its own', () => {
    const parent = mk('parent', { link_types: [rule('supports', 'tool', 'task'), rule('supports', 'tool', 'goal'), rule('founded', 'person', 'company')] });
    const child = mk('child', { extends: 'parent', link_types: [rule('supports', 'system', 'process'), rule('supports', 'system', 'capability')] });
    const merged = mergeInheritedManifest([parent], child, noBorrow);
    expect(pairs(merged.link_types, 'supports')).toEqual(['system->process', 'system->capability']);
    expect(pairs(merged.link_types, 'founded')).toEqual(['person->company']);
    expect(inferLinkTypeFromPack(merged, 'tool', 'plain prose', undefined, 'task')).toBeNull();
  });

  test('borrowed rules stay together and still yield to the child', () => {
    const merged = mergeInheritedManifest([], mk('child', { link_types: [rule('cites', 'paper', 'paper')] }), {
      page_types: [], link_types: [rule('cites', 'note', 'paper'), rule('derived_from', 'atom', 'source'), rule('derived_from', 'atom', 'meeting')],
    });
    expect(pairs(merged.link_types, 'cites')).toEqual(['paper->paper']);
    expect(pairs(merged.link_types, 'derived_from')).toEqual(['atom->source', 'atom->meeting']);
  });

  test('the undeclared-verb hint names each verb once', () => {
    const pack = { manifest: { name: 'p', page_types: [], link_types: [rule('supports', 'a', 'b'), rule('supports', 'a', 'c'), rule('cites', 'a', 'b')] } } as unknown as ResolvedPack;
    expect(undeclaredLinkTypeSuggestion(pack)).toContain('(cites, supports)');
  });
});

describe('voyage-multimodal-3.5 (#9877)', () => {
  test('is in the Voyage multimodal allow-list and passes the dimension check', () => {
    expect(getRecipe('voyage')!.touchpoints.embedding!.multimodal_models).toContain('voyage-multimodal-3.5');
    const got = resolveSchemaMultimodalDim({ embedding_multimodal_model: 'voyage:voyage-multimodal-3.5' });
    expect(got.ok).toBe(true);
    if (got.ok) expect(got.dim).toBe(1024);
  });

  test('has the same list price as voyage-multimodal-3', () => {
    expect(EMBEDDING_PRICING['voyage:voyage-multimodal-3.5']).toEqual(EMBEDDING_PRICING['voyage:voyage-multimodal-3']);
  });
});

describe('Claude Code directory catalogs (#9559)', () => {
  const root = mkdtempSync(join(tmpdir(), 'gb-native-depth-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const skills = join(root, 'skills');
  const skill = (path: string, name: string) => {
    mkdirSync(join(skills, path), { recursive: true });
    writeFileSync(join(skills, path, 'SKILL.md'), `---\nname: ${name}\ndescription: Deploy the widget service safely\n---\nSteps.\n`);
  };
  skill('router', 'router');
  skill('router/nested-helper', 'nested-helper');
  skill('router/test/fixtures/alpha', 'alpha');
  skill('router/linked-helper', 'linked-helper');
  symlinkSync(join(skills, 'router', 'linked-helper'), join(skills, 'linked-helper'));
  const ids = (harness?: string) => readDirSources([skills], [], harness).skills.map(s => s.id).sort();

  test('claude-code reads only immediate <name>/SKILL.md entries, links into the root included', () => {
    expect(ids('claude-code')).toEqual(['linked-helper', 'router']);
  });

  test('other harnesses keep recursive discovery', () => {
    expect(ids('hermes')).toEqual(['alpha', 'linked-helper', 'nested-helper', 'router']);
    expect(ids()).toEqual(['alpha', 'linked-helper', 'nested-helper', 'router']);
  });

  test('a claude-code catalog stays fresh when only a nested copy changes, and goes stale on a new top-level skill', async () => {
    const home = join(root, 'home');
    const receipt = await buildSkillIndex({ catalog: 'native', dirs: [skills], harness: 'claude-code' }, { home, env: {} });
    expect(receipt.catalog.skill_count).toBe(2);
    skill('router/test/fixtures/alpha', 'alpha-changed');
    expect((await catalogStatus('native', { home })).fresh).toBe(true);
    skill('brand-new', 'brand-new');
    expect((await catalogStatus('native', { home })).fresh).toBe(false);
  }, 120_000);
});
