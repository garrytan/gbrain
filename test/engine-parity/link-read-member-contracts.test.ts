/** Populated referrer/metadata/preparation contracts; IDs and generated clocks are not cross-engine identities. */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PageInput } from '../../src/core/types.ts';
import type { ReferrerRow, ReferrerRowScope } from '../../src/core/engine-sql/link-temporal.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const page = (title: string, extra: Partial<PageInput> = {}): PageInput => ({ type: 'note', title,
  compiled_truth: `${title} body`, timeline: '', effective_date: new Date('2026-04-01T00:00:00Z'), effective_date_source: 'date', ...extra });
async function served<T>(body: () => Promise<T>): Promise<T> {
  try { return await body(); } catch (cause) { throw new Error('link read success contract failed', { cause }); }
}
const target = { sources: ['default'], slugs: ['target'] };
const scope: ReferrerRowScope = { referrerSources: ['default', 'a-z', 'ab'], storedTypes: ['meeting'], canonicalTypes: ['record'], excludePrivate: false, type: null };
const refs = (rows: ReferrerRow[]) => rows.map(r => `${r.source_id}:${r.slug}:${r.canonical_type}`);
async function referrerSeed(engine: BrainEngine, backend: ParityBackend) {
  for (const source of ['a-z', 'ab']) await createSource(engine, backend, source);
  await engine.putPage('target', page('Target'));
  await engine.putPage('target', page('Hidden twin', { frontmatter: { visibility: 'private' } }), { sourceId: 'ab' });
  for (const [source, slug, type, privatePage] of [
    ['default', 'a-z', 'note', false], ['default', 'a/z', 'meeting', false], ['default', 'ab', 'note', false],
    ['a-z', 'shared', 'meeting', false], ['ab', 'shared', 'note', false], ['default', 'secret', 'note', true], ['default', 'gone', 'note', false],
  ] as const) {
    await engine.putPage(slug, page(slug, { type: type as PageInput['type'], frontmatter: privatePage ? { visibility: 'private' } : {} }), { sourceId: source });
    await engine.addLinksBatch([{ from_slug: slug, from_source_id: source, to_slug: 'target', to_source_id: 'default', link_type: 'mentions', link_source: 'manual' }]);
  }
  await engine.softDeletePage('gone');
}

parityTest('R1 positive referrer counts/types/source resolution and byte-ordered cursor concatenation',
  { methods: ['countReferrerRows', 'readReferrerRows', 'readReferrerTypes', 'listReferrerTargetSources'] },
  async (engine, backend) => served(async () => {
    await referrerSeed(engine, backend);
    expect(await engine.countReferrerRows(target, scope)).toBe(6);
    const all = await engine.readReferrerRows(target, { ...scope, cursor: null, limit: 20 });
    const want = ['a-z:shared:record', 'ab:shared:note', 'default:a-z:note', 'default:a/z:record', 'default:ab:note', 'default:secret:note'];
    expect(refs(all)).toEqual(want);
    expect(all.every(r => r.d === '2026-04-01T00:00:00.000000Z')).toBe(true);
    const paged: ReferrerRow[] = [];
    let cursor: readonly [string | null, string, string] | null = null;
    for (let n = 0; n < 5; n++) {
      const rows = await engine.readReferrerRows(target, { ...scope, cursor, limit: 2 });
      if (!rows.length) break;
      paged.push(...rows);
      const last = rows.at(-1)!;
      cursor = [last.d, last.source_id, last.slug];
    }
    expect(refs(paged)).toEqual(want);
    expect(new Set(paged.map(r => r.id)).size).toBe(6);
    const types = (await engine.readReferrerTypes(target, scope)).map(r => [r.canonical_type, r.type]).sort();
    expect(types).toEqual([['note', 'note'], ['record', 'meeting']]);
    const sources = (await engine.listReferrerTargetSources('target', scope.referrerSources)).sort();
    expect(sources).toEqual(['ab', 'default']);
    const missing = { sources: ['default'], slugs: ['missing'] };
    expect(await engine.countReferrerRows(missing, scope)).toBe(0);
    expect(await engine.readReferrerRows(missing, { ...scope, cursor: null, limit: 5 })).toEqual([]);
    expect(await engine.readReferrerTypes(missing, scope)).toEqual([]);
    expect(await engine.listReferrerTargetSources('missing', scope.referrerSources)).toEqual([]);
    return { refs: refs(paged), types, sources };
  }));

parityTest('R2 privacy, hidden target twins, canonical type and source filters apply to all referrer members',
  { methods: ['countReferrerRows', 'readReferrerRows', 'readReferrerTypes', 'listReferrerTargetSources'] },
  async (engine, backend) => served(async () => {
    await referrerSeed(engine, backend);
    const world = { ...scope, excludePrivate: true };
    expect(await engine.countReferrerRows(target, world)).toBe(5);
    const rows = refs(await engine.readReferrerRows(target, { ...world, cursor: null, limit: 20 }));
    expect(rows).toEqual(['a-z:shared:record', 'ab:shared:note', 'default:a-z:note', 'default:a/z:record', 'default:ab:note']);
    const typed = { ...world, type: 'record', referrerSources: ['default'] };
    expect(await engine.countReferrerRows(target, typed)).toBe(1);
    expect(refs(await engine.readReferrerRows(target, { ...typed, cursor: null, limit: 10 }))).toEqual(['default:a/z:record']);
    const typeRows = (await engine.readReferrerTypes(target, { ...world, referrerSources: ['a-z'] })).map(r => [r.canonical_type, r.type]);
    expect(typeRows).toEqual([['record', 'meeting']]);
    expect(await engine.listReferrerTargetSources('target', scope.referrerSources, { excludePrivate: true })).toEqual(['default']);
    const hidden = { sources: ['ab'], slugs: ['target'] };
    await engine.addLinksBatch([{ from_slug: 'a-z', to_slug: 'target', from_source_id: 'default', to_source_id: 'ab', link_source: 'manual' }]);
    expect(await engine.countReferrerRows(hidden, scope)).toBe(1);
    expect(await engine.countReferrerRows(hidden, world)).toBe(0);
    expect(await engine.readReferrerRows(hidden, { ...world, cursor: null, limit: 10 })).toEqual([]);
    expect(await engine.readReferrerTypes(hidden, world)).toEqual([]);
    return { rows, typeRows };
  }));

parityTest('R3 page details/status and record metadata retain populated values, targets and temporal since',
  { methods: ['readReferrerPageDetails', 'listPageStatusByRef', 'listRecordMetadataRows'] }, async engine => served(async () => {
    const root = await engine.putPage('record', page('Record title', { frontmatter: { status: 'done', custom: 3 } }));
    await engine.putPage('amended', page('Amended'));
    await engine.putPage('superseded', page('Superseded'));
    await engine.putPage('private-target', page('Private', { frontmatter: { visibility: 'private' } }));
    const plain = await engine.putPage('plain', page('Plain'));
    await engine.addLink('record', 'amended', '', 'amends', 'manual');
    await engine.addLink('record', 'superseded', '', 'supersedes', 'manual');
    await engine.addLink('record', 'private-target', '', 'supersedes', 'manual');
    const transition = await engine.writeManualLinkTransitions({ from: 'record', to: 'amended', linkType: 'amends', sourceId: 'default' }, [{ kind: 'start', occurred_on: '2021-02-03' }]);
    const evidence = await engine.readLinkRelationshipEvidence([transition.key!]);
    const { buildRelationshipStateWrite } = await import('../../src/core/link-relationships.ts');
    const { setPackRelationSemantics } = await import('../../src/core/link-validity.ts');
    // A pack may declare amends as a state relation; the default reference has no temporal state.
    const write = (() => {
      setPackRelationSemantics(new Map([['amends', 'state']]));
      try { return buildRelationshipStateWrite([transition.key!], evidence); }
      finally { setPackRelationSemantics(new Map()); }
    })();
    await engine.writeLinkRelationshipState(write);
    const details = await engine.readReferrerPageDetails([root.id, 2_000_000_000]);
    expect(details).toHaveLength(1);
    expect(details[0]).toMatchObject({ id: root.id, title: 'Record title', body: 'Record title body', date_source: 'date', flagged: false,
      frontmatter: { status: 'done', custom: 3 } });
    expect(typeof details[0]!.trust_tier).toBe('string');
    expect(details[0]!.trust_tier.length).toBeGreaterThan(0);
    const status = await engine.listPageStatusByRef(['record', 'plain', 'missing'].map(slug => ({ source_id: 'default', slug })), { excludePrivate: false });
    expect(status).toEqual([{ source_id: 'default', slug: 'record', status: 'done' }]);
    const metadata = await engine.listRecordMetadataRows([root.id, plain.id], { referrerSources: ['default'], excludePrivate: false });
    const statusView = metadata.status.map(r => [r.id === root.id ? 'record' : 'plain', r.status]).sort();
    expect(statusView).toEqual([['plain', null], ['record', 'done']]);
    const links = metadata.links.map(r => ({ slug: r.slug, type: r.link_type, since: r.since, fromRoot: r.from_id === root.id }));
    expect(links).toEqual([{ slug: 'amended', type: 'amends', since: '2021-02-03', fromRoot: true },
      { slug: 'private-target', type: 'supersedes', since: null, fromRoot: true }, { slug: 'superseded', type: 'supersedes', since: null, fromRoot: true }]);
    const world = await engine.listRecordMetadataRows([root.id], { referrerSources: ['default'], excludePrivate: true });
    expect(world.links.map(r => r.slug)).toEqual(['amended', 'superseded']);
    expect(await engine.listPageStatusByRef([], { excludePrivate: true })).toEqual([]);
    expect(await engine.listRecordMetadataRows([], { referrerSources: [], excludePrivate: true })).toEqual({ status: [], links: [] });
    return { detail: { ...details[0]!, id: 'record' }, status, statusView, links };
  }));

parityTest('P1 endpoint rows prefer own live pages and include only missing or explicitly foreign matches',
  { methods: ['listLinkEndpointPages'] }, async (engine, backend) => served(async () => {
    await createSource(engine, backend, 'other');
    for (const slug of ['own', 'shared', 'gone']) await engine.putPage(slug, page(slug));
    for (const slug of ['shared', 'foreign', 'gone']) await engine.putPage(slug, page(slug), { sourceId: 'other' });
    await engine.softDeletePage('gone');
    await engine.softDeletePage('gone', { sourceId: 'other' });
    const view = async (cross: string[]) => {
      const rows = await engine.listLinkEndpointPages('default', ['own', 'shared', 'foreign', 'gone', 'missing'], cross);
      const ownN = rows.filter(r => r.source_id === 'default').length;
      expect(rows.slice(0, ownN).every(r => r.source_id === 'default')).toBe(true);
      for (const r of rows) {
        expect(r.knowledge_revision).toMatch(/^[0-9a-f-]{36}$/i);
        if (r.source_id === 'default') expect(r.updated_at_iso).toMatch(/^\d{4}-.*\.\d{6}Z$/);
        else expect(r.updated_at_iso).toBeNull();
      }
      return rows.map(r => `${r.source_id}:${r.slug}:${r.type}`).sort();
    };
    const plain = await view([]), cross = await view(['shared']);
    expect(plain).toEqual(['default:own:note', 'default:shared:note', 'other:foreign:note']);
    expect(cross).toEqual([...plain, 'other:shared:note'].sort());
    expect(await engine.listLinkEndpointPages('default', [], [])).toEqual([]);
    return { plain, cross };
  }));

parityTest('P2 live slug aliases come from served renames and exclude shadows, deleted canonicals and other sources',
  { methods: ['readLiveSlugAliases'] }, async (engine, backend) => served(async () => {
    await createSource(engine, backend, 'other');
    for (const slug of ['old', 'shadow', 'dead']) {
      await engine.putPage(slug, page(slug));
      expect(await engine.updateSlug(slug, `${slug}-canonical`)).toBe(1);
    }
    await engine.putPage('shadow', page('Shadow page'));
    await engine.softDeletePage('dead-canonical');
    await engine.putPage('foreign-old', page('Foreign'), { sourceId: 'other' });
    await engine.updateSlug('foreign-old', 'foreign-canonical', { sourceId: 'other' });
    const rows = await engine.readLiveSlugAliases('default', ['old', 'old', 'shadow', 'dead', 'foreign-old', 'missing']);
    expect(rows).toEqual([{ alias_slug: 'old', canonical_slug: 'old-canonical' }]);
    expect(await engine.readLiveSlugAliases('default', [])).toEqual([]);
    expect(await engine.readLiveSlugAliases('missing', ['old'])).toEqual([]);
    expect(await engine.readLiveSlugAliases('other', ['foreign-old'])).toEqual([{ alias_slug: 'foreign-old', canonical_slug: 'foreign-canonical' }]);
    return rows;
  }));

parityTest('P3 source slug probes count deleted pages and expose additive within-engine hash/after-id deltas',
  { methods: ['readSourceSlugProbe'] }, async (engine, backend) => served(async () => {
    await createSource(engine, backend, 'other');
    await engine.putPage('first', page('First'));
    await engine.putPage('second', page('Second'));
    await engine.putPage('other-only', page('Other'), { sourceId: 'other' });
    const initial = await engine.readSourceSlugProbe('default', 0);
    expect(initial.count).toBe(2);
    expect(initial.added.sort()).toEqual(['first', 'second']);
    expect(initial.addedHash).toBe(initial.hash);
    const added = await engine.putPage('third', page('Third'));
    const next = await engine.readSourceSlugProbe('default', initial.maxId);
    expect(next.count).toBe(3);
    expect(next.maxId).toBe(added.id);
    expect(next.maxId).toBeGreaterThan(initial.maxId);
    expect(next.added).toEqual(['third']);
    const additive = BigInt(next.hash) === BigInt(initial.hash) + BigInt(next.addedHash);
    expect(additive).toBe(true);
    expect(next.addedHash).not.toBe('0');
    await engine.softDeletePage('third');
    expect(await engine.readSourceSlugProbe('default', initial.maxId)).toEqual(next);
    const other = await engine.readSourceSlugProbe('other', 0);
    expect(other.count).toBe(1);
    expect(other.added).toEqual(['other-only']);
    const none = await engine.readSourceSlugProbe('missing', 0);
    expect(none).toEqual({ count: 0, hash: '0', maxId: 0, added: [], addedHash: '0' });
    expect((await engine.readSourceSlugProbe('default', next.maxId)).added).toEqual([]);
    return { count: next.count, added: next.added, additive, other: other.added, none };
  }));
