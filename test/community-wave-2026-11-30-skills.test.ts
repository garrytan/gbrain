/**
 * Community small-fix wave 2026-11-30: embeddings and skill catalogs.
 * #9877 voyage-multimodal-3.5,
 * #9559 Claude Code directory catalogs read only <root>/<name>/SKILL.md.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRecipe } from '../src/core/ai/recipes/index.ts';
import { resolveSchemaMultimodalDim } from '../src/core/embedding-dim-check.ts';
import { EMBEDDING_PRICING } from '../src/core/embedding-pricing.ts';
import { readDirSources } from '../src/core/skills/resolver/sources.ts';
import { buildSkillIndex, catalogStatus } from '../src/core/skills/resolver/build.ts';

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
