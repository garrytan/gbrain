/**
 * BASENAME-SWALLOW-1: the global-basename index a link preparation builds must not turn an engine refusal into an
 * empty index. On an engine without raw SQL (Rust) the index is built from the served getAllSlugs set, which equals the
 * raw `array_agg(slug) FROM pages WHERE source_id=$1` set the SQL engines index (soft-deleted pages included, hard-deleted
 * pages gone); a capability refusal or a store failure reaches the caller instead of resolving nothing.
 */
import { afterAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms, createSource, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { resetGateway } from '../../src/core/ai/gateway.ts';
import { buildBasenameIndex, makeResolver } from '../../src/core/link-extraction.ts';
import { prepareAutomaticLinks, sourceBasenameIndex } from '../../src/core/persistence/links-preparation.ts';

afterAll(() => resetGateway());
const { arms, resetArm } = parityArms(testBackends());
const backends: ParityBackend[] = [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust' as const] : [])];
const armOf = (backend: ParityBackend) => arms().find(a => a.backend === backend)!;
const page = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body.`, timeline: '' });
const sorted = (index: Map<string, string[]>) => [...index.entries()].map(([k, v]) => [k, [...v].sort()]).sort((a, b) => String(a[0]) < String(b[0]) ? -1 : 1);
const capability = () => Object.assign(new Error('raw_sql unavailable'), { code: 'engine_capability_missing' });

/** Pages: live, soft-deleted and hard-deleted in `default`, and a same-tail page in `other` that must stay out. */
async function seed(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await createSource(engine, backend, 'other');
  await engine.setConfig('schema_pack', 'company-brain');
  await engine.setConfig('link_resolution.global_basename', 'true');
  await engine.putPage('projects/struktura', page('Zeta Program'));
  await engine.putPage('archive/old-plan', page('Old plan'));
  await engine.putPage('archive/gone-plan', page('Gone plan'));
  await engine.putPage('concepts/struktura', page('Other source twin'), { sourceId: 'other' });
  await engine.softDeletePage('archive/old-plan', { sourceId: 'default' });
  await engine.deletePage('archive/gone-plan', { sourceId: 'default' });
}

const observed: Record<string, { slugs: string[]; index: unknown }> = {};
for (const backend of backends) {
  test(`basename index ${backend}: served slug set equals the raw SQL set and resolves a bare wikilink`, async () => {
    const arm = armOf(backend); await resetArm(arm); const engine = arm.engine;
    await seed(engine, backend);
    const slugs = [...await engine.getAllSlugs({ sourceId: 'default' })].sort();
    expect(slugs).toEqual(['archive/old-plan', 'projects/struktura']);
    if (backend !== 'rust') {
      const [raw] = await engine.executeRaw<{ slugs: string[] }>(`SELECT coalesce(array_agg(slug), '{}') AS slugs FROM pages WHERE source_id=$1`, ['default']);
      expect([...raw!.slugs].sort()).toEqual(slugs);
    }
    const index = await sourceBasenameIndex(engine, 'default');
    expect(sorted(index)).toEqual(sorted(buildBasenameIndex(new Set(slugs))));
    const resolver = makeResolver(engine, { mode: 'live', sourceId: 'default', basenameIndex: () => sourceBasenameIndex(engine, 'default') });
    expect(await resolver.resolveBasenameMatches!('struktura')).toEqual(['projects/struktura']);
    const prepared = await prepareAutomaticLinks(engine, 'notes/origin',
      { type: 'note', compiled_truth: 'See [[struktura]].', timeline: '', frontmatter: {} }, 'default');
    expect(prepared.pageKeys).toContainEqual({ sourceId: 'default', slug: 'projects/struktura' });
    expect(prepared.pageKeys).not.toContainEqual({ sourceId: 'other', slug: 'concepts/struktura' });
    observed[backend] = { slugs, index: sorted(index) };
  }, 60_000);

  test(`basename index ${backend}: refusals and store failures reach the caller, other errors stay fail-open`, async () => {
    const arm = armOf(backend); await resetArm(arm); const engine = arm.engine;
    await seed(engine, backend);
    const refusal = capability();
    const refused = makeResolver(engine, { mode: 'live', sourceId: 'default', basenameIndex: async () => { throw refusal; } });
    await expect(refused.resolveBasenameMatches!('struktura')).rejects.toBe(refusal);
    const broken = makeResolver(engine, { mode: 'live', sourceId: 'default', basenameIndex: async () => { throw new Error('index unavailable'); } });
    expect(await broken.resolveBasenameMatches!('struktura')).toEqual([]);
    const original = engine.getAllSlugs;
    try {
      engine.getAllSlugs = async () => { throw refusal; };
      await expect(makeResolver(engine, { mode: 'live', sourceId: 'default' }).resolveBasenameMatches!('struktura')).rejects.toBe(refusal);
      engine.getAllSlugs = async () => { throw new Error('slug read failed'); };
      expect(await makeResolver(engine, { mode: 'live', sourceId: 'default' }).resolveBasenameMatches!('struktura')).toEqual([]);
    } finally { engine.getAllSlugs = original; }
    if (backend === 'rust') {
      const { brain } = (engine as unknown as import('../../src/core/rust-engine.ts').RustEngine).openStore('getAllSlugs');
      const native = brain.getAllSlugs;
      brain.getAllSlugs = async () => { throw Object.assign(new Error('fixture store failure'), { code: 'store_io' }); };
      try {
        const error = await prepareAutomaticLinks(engine, 'notes/origin',
          { type: 'note', compiled_truth: 'See [[struktura]].', timeline: '', frontmatter: {} }, 'default').then(() => null, e => e);
        expect(error?.code).toBe('rust_store_unreadable'); expect(error?.message).toContain('fixture store failure');
      } finally { brain.getAllSlugs = native; }
    }
  }, 60_000);
}

test('basename index: every arm builds the same slug set and index', () => {
  const runs = Object.entries(observed);
  expect(runs.length).toBe(backends.length);
  for (const [, run] of runs) expect(JSON.stringify(run)).toBe(JSON.stringify(runs[0]![1]));
});
