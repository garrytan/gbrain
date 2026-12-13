import { DerivedLinkEndpointChangedError } from '../../src/core/derived-links.ts';
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { LINK_ENDPOINTS_SQL, prepareAutomaticLinks } from '../../src/core/persistence/links-preparation.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import type { Invalidation } from '../../src/shadow/invalidations.ts';
import { memberKind } from '../../src/shadow/write-map.ts';
import { followerEffect } from './shadow-follower-effect.ts';
import { parityArms, createSource } from './harness.ts';
import { withEnv } from '../helpers/with-env.ts';
import { testBackends } from '../helpers/test-backends.ts';

type Row = { slug: string; source_id: string; type: string; knowledge_revision: string; updated_at_iso: string | null };
const { arms, resetArm } = parityArms(testBackends());
const KEYS = ['notes/deleted', 'notes/foreign', 'notes/shared', 'notes/unknown'];
const ordered = (rows: Row[]) => [...rows].sort((a,b) => `${a.source_id}:${a.slug}`.localeCompare(`${b.source_id}:${b.slug}`));
const endpoint = (engine: BrainEngine, cross: string[] = []) => engine.listLinkEndpointPages('default', KEYS, cross);

for (const backend of [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]) {
  test(`link endpoint read ${backend}: source precedence, explicit foreign, deletion and UTC revision fields`, async () => {
    const arm = arms().find(a => a.backend === backend)!; await resetArm(arm); const engine = arm.engine;
    await createSource(engine, arm.backend, 'other');
    for (const [sourceId, slug] of [['default','notes/shared'], ['default','notes/deleted'], ['other','notes/shared'], ['other','notes/deleted'], ['other','notes/foreign']]) {
      await engine.putPage(slug!, { type: 'note', title: slug!, compiled_truth: 'Endpoint fixture.', timeline: '' }, { sourceId });
    }
    await engine.softDeletePage('notes/deleted', { sourceId: 'default' });
    const rows = ordered(await endpoint(engine));
    expect(rows.map(r => `${r.source_id}:${r.slug}`)).toEqual(['default:notes/shared','other:notes/deleted','other:notes/foreign']);
    expect(rows[0]!.updated_at_iso).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/);
    const snapshot = (await engine.readPageSnapshot('notes/shared', { sourceId: 'default' }))!;
    expect(rows[0]!.knowledge_revision).toBe(snapshot.revision);
    expect(new Date(rows[0]!.updated_at_iso!).getTime()).toBe(new Date(snapshot.page.updated_at).getTime());
    expect(rows.slice(1).every(r => r.updated_at_iso === null)).toBe(true);
    const explicit = ordered(await endpoint(engine, ['notes/shared']));
    expect(explicit.map(r => `${r.source_id}:${r.slug}`)).toEqual(['default:notes/shared','other:notes/deleted','other:notes/foreign','other:notes/shared']);
    expect(await engine.listLinkEndpointPages('default', [], [])).toEqual([]);
    if (backend !== 'rust') expect(explicit).toEqual(ordered(await engine.executeRaw<Row>(LINK_ENDPOINTS_SQL, ['default', KEYS, ['notes/shared']])));
  }, 60_000);
  test(`link endpoint shadow ${backend}: the new member has exactly the raw SELECT follower effect`, async () => {
    const arm = arms().find(a => a.backend === backend)!; await resetArm(arm); const engine = arm.engine;
    const batches: Array<{ items: Invalidation[] }> = [];
    expect(memberKind('listLinkEndpointPages')).toBe('read_name');
    const wrap = (target: BrainEngine, output: Array<{ items: Invalidation[] }>) => wrapShadowEngine(target,
      { counters: newMirrorCounters(), offer() {}, active: () => true } as never,
      { sampleRate: 0, follow: { sink: { publish: (batch: { items: Invalidation[] }) => output.push(batch) } } } as never);
    const shadow = wrap(engine, batches);
    expect(await endpoint(shadow)).toEqual([]);
    await new Promise(resolve => setImmediate(resolve));
    expect(batches).toEqual([]);
    expect(await followerEffect(batches, { pages: ['pages'] })).toEqual(await followerEffect([], { pages: ['pages'] }));
    const twin = backend === 'rust' ? new Proxy(engine, { get(target,key,receiver) { if (key === 'executeRaw') return async () => []; const v=Reflect.get(target,key,receiver); return typeof v === 'function' ? v.bind(target) : v; } }) : engine;
    const rawBatches: Array<{ items: Invalidation[] }> = [];
    await wrap(twin, rawBatches).executeRaw(LINK_ENDPOINTS_SQL,['default',KEYS,[]]);
    await new Promise(resolve => setImmediate(resolve));
    expect(rawBatches).toEqual([]);
    expect(await followerEffect(batches, { pages: ['pages'] })).toEqual(await followerEffect(rawBatches, { pages: ['pages'] }));
  }, 60_000);
}

for (const backend of [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]) {
  test(`automatic link preparation ${backend}: SQL stale fence; Rust names the earlier alias blocker`, () => withEnv({ GBRAIN_LINK_RESOLUTION_CROSS_SOURCE: '1' }, async () => {
    const arm = arms().find(a => a.backend === backend)!; await resetArm(arm); const engine = arm.engine;
    await createSource(engine, arm.backend, 'other');
    await engine.setConfig('schema_pack', 'company-brain');
    await engine.setConfig('link_resolution.global_basename', 'false');
    await engine.putPage('notes/target', { type: 'note', title: 'Target', compiled_truth: 'Target.', timeline: '' }, { sourceId: 'other' });
    await engine.putPage('notes/origin', { type: 'note', title: 'Origin', compiled_truth: 'See [[other:notes/target]].', timeline: '', frontmatter: {} });
    const snapshot = (await engine.readPageSnapshot('notes/origin', { sourceId: 'default' }))!;
    if (backend === 'rust') {
      // Named unfinished path: authored links hit the older alias SELECT before this endpoint read.
      const error = await prepareAutomaticLinks(engine, 'notes/origin', snapshot.page, 'default').then(() => null, error => error);
      expect(error?.code).toBe('engine_capability_missing');
      expect(error?.message).toContain('raw_sql');
      expect(error?.stack).toContain('liveSlugAliases');
      return;
    }
    const prepared = await prepareAutomaticLinks(engine, 'notes/origin', snapshot.page, 'default');
    expect(prepared.pageKeys).toContainEqual({ sourceId: 'other', slug: 'notes/target' });
    await engine.putPage('notes/target', { type: 'note', title: 'Target', compiled_truth: 'Changed after preparation.', timeline: '' }, { sourceId: 'other' });
    const result = await engine.transaction(async tx => { await tx.lockPageKeys(prepared.pageKeys); return prepared.apply(tx); });
    expect(result).toMatchObject({ created: 0, removed: 0, errors: 1 });
  }), 60_000);
}

for (const backend of testBackends()) {
  test(`endpoint SQL ${backend}: facade sends the unchanged statement and all three parameters`, async () => {
    const arm = arms().find(a => a.backend === backend)!; await resetArm(arm); const engine = arm.engine;
    const slot = backend === 'pglite' ? 'engineSql' : 'autocommitSql';
    const own = Object.getOwnPropertyDescriptor(engine, slot);
    const base = (engine as unknown as Record<string, unknown>)[slot] as Record<string, (...args: never[]) => unknown>;
    const seen: unknown[] = [];
    const wrapped = new Proxy(base, { get(target,key) {
      if (key === 'executeRaw') return (sql: string, params: unknown[], ...rest: never[]) => {
        seen.push({sql,params}); return target.executeRaw(sql as never, params as never, ...rest);
      };
      const value = Reflect.get(target,key); return typeof value === 'function' ? value.bind(target) : value;
    } });
    Object.defineProperty(engine, slot, { configurable: true, get: () => wrapped });
    try { await endpoint(engine, ['notes/shared']); }
    finally { if (own) Object.defineProperty(engine, slot, own); else delete (engine as unknown as Record<string, unknown>)[slot]; }
    expect(seen).toEqual([{ sql: LINK_ENDPOINTS_SQL, params: ['default', KEYS, ['notes/shared']] }]);
  }, 60_000);
}

for (const backend of [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]) {
  test(`endpoint capture fence ${backend}: captured foreign revision rejects a stale link installation`, async () => {
    const arm = arms().find(a => a.backend === backend)!; await resetArm(arm); const engine = arm.engine;
    await createSource(engine, arm.backend, 'other');
    await engine.putPage('notes/shared', { type: 'note', title: 'Target', compiled_truth: 'Target.', timeline: '' }, { sourceId: 'other' });
    await engine.putPage('notes/origin', { type: 'note', title: 'Origin', compiled_truth: 'Origin.', timeline: '' });
    const [target] = await engine.listLinkEndpointPages('default', ['notes/shared'], ['notes/shared']);
    const origin = (await engine.readPageSnapshot('notes/origin', { sourceId: 'default' }))!;
    await engine.putPage('notes/shared', { type: 'note', title: 'Target', compiled_truth: 'Changed.', timeline: '' }, { sourceId: 'other' });
    const error = await engine.replaceDerivedLinks({ slug: 'notes/origin', sourceId: 'default', expectedRevision: origin.revision,
      sourceIncarnation: origin.sourceIncarnation }, [{ from_slug: 'notes/origin', to_slug: 'notes/shared', from_source_id: 'default',
      to_source_id: 'other', link_type: 'mentions', link_source: 'markdown', context: 'fixture' }], {
      expectedEndpoints: [{ slug: target!.slug, sourceId: target!.source_id, revision: target!.knowledge_revision }],
    }).then(() => null, error => error);
    expect(error).toBeInstanceOf(DerivedLinkEndpointChangedError);
    expect(error?.code).toBe('revision_conflict');
    expect(await engine.getLinks('notes/origin', { sourceId: 'default' })).toEqual([]);
  }, 60_000);
}
