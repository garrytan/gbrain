/**
 * C1 carry (EMBER-c1-156, row 2c-1): BrainEngine parity for the entity card's backlink count, incoming edges and
 * active-fact count (countInboundLinks, readEntityInboundEdges, countWorldFacts), which verbs/entity-card.ts read
 * through `executeRaw`. The cases are byte copies of rust-engine/main 31dafce26a test/engine-parity/link-reads.test.ts
 * (:278-315, :427-473, the countInboundLinks part of :474-504, :506-537) and facts-cycle.test.ts (:284-358), with
 * their fixtures (link-reads :39-45, facts-cycle :26-43; fact-callers.ts is a byte copy).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: each read returns the same answer on PGLite, Postgres and Rust; `excludePrivate` applies the caller
 *    page policy (reader identity and private-readable grant), an owner-only source's referrers and origins drop out,
 *    and the fact count keeps the card's visibility, privacy and trust-floor predicate.
 *  - Regression: the card read these through `executeRaw`, which the Rust engine refuses, so a found entity on a Rust
 *    brain stopped with `engine_capability_missing` (raw_sql) and no card.
 *  - Why existing coverage misses it: the carry has none of these members; the card's verb cases run them only
 *    inside the whole card, where a Rust refusal is allowed (c1-carry-entity-card-rows.test.ts).
 *  - Seam: none. Real engines and typed members only.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PageInput, PageType } from '../../src/core/types.ts';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';
import { noteSchemaVersion } from '../../src/core/migrate-pending.ts';
import { LATEST_SCHEMA_VERSION } from '../../src/core/schema-migrations/latest.generated.ts';
import { CALLER_ENTITIES, callerFactRows, putCallerPages, readAsCallers } from './fact-callers.ts';

const { parityTest } = parityArms(testBackends());

function page(title: string, extra: Partial<PageInput> = {}): PageInput {
  return { type: 'note', title, compiled_truth: `${title} body`, timeline: '', ...extra };
}

async function put(engine: BrainEngine, slug: string, type: PageType, frontmatter: Record<string, unknown> = {}, sourceId?: string, title?: string) {
  return engine.putPage(slug, page(title ?? slug, { type, frontmatter }), sourceId ? { sourceId } : undefined);
}

const note = (title: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note' as const, title, compiled_truth: title, frontmatter });
const LONG_AGO = new Date('2020-01-01T00:00:00Z');

/**
 * Fixture: one unfenced fact through the typed `insertFact`; `expired` closes it through the typed `expireFact`
 * (`insertFact` itself stores neither `expired_at` nor a page coordinate).
 */
async function fact(engine: BrainEngine, text: string, extra: Record<string, unknown> = {}, sourceId = 'default'): Promise<number> {
  const { expired, ...input } = extra;
  const out = await engine.insertFact({ fact: text, entity_slug: null, visibility: 'world', source: 't', embedding: null, ...input } as never, { source_id: sourceId });
  if (expired) expect(await engine.expireFact(out.id)).toBe(true);
  return Number(out.id);
}

/** Fixture: fenced rows (a row number on a page) through the typed `insertFacts`. */
async function fenced(engine: BrainEngine, rows: Array<Record<string, unknown>>, sourceId = 'default'): Promise<void> {
  await engine.insertFacts(rows.map((r) => ({ kind: 'fact', visibility: 'world', source: 'fence', embedding: null, entity_slug: null, ...r })) as never, { source_id: sourceId });
}

describe('C1 carry: the entity card backlink count, incoming edges and active-fact count', () => {
  parityTest(
    'countInboundLinks: same-source live referrers, mentions left out, origins live and readable',
    { methods: ['putPage', 'addLink', 'addLinksBatch', 'softDeletePage', 'countInboundLinks'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'other');
      for (const slug of ['notes/a', 'notes/b', 'notes/c', 'notes/d', 'notes/e', 'notes/origin-gone', 'notes/origin-open']) await put(engine, slug, 'note');
      await put(engine, 'people/target', 'person');
      await put(engine, 'notes/private', 'note', { visibility: 'private' });
      await put(engine, 'notes/origin-private', 'note', { visibility: 'private' });
      await put(engine, 'notes/far', 'note', {}, 'other');
      await put(engine, 'notes/far-origin', 'note', {}, 'other');
      await engine.addLink('notes/a', 'people/target', '', 'cites', 'manual');
      await engine.addLink('notes/b', 'people/target', '', 'mentions', 'mentions');
      await engine.addLink('notes/private', 'people/target', '', 'cites', 'manual');
      await engine.addLink('notes/far', 'people/target', '', 'cites', 'manual', undefined, undefined, { fromSourceId: 'other', toSourceId: 'default' });
      await engine.addLink('notes/e', 'people/target', '', 'cites', 'manual');
      await engine.addLinksBatch([
        { from_slug: 'notes/c', to_slug: 'people/target', link_type: 'cites', link_source: 'frontmatter', origin_slug: 'notes/origin-gone', origin_field: 'refs' },
        { from_slug: 'notes/c', to_slug: 'people/target', link_type: 'cites', link_source: 'frontmatter', origin_slug: 'notes/origin-open', origin_field: 'refs' },
        { from_slug: 'notes/d', to_slug: 'people/target', link_type: 'cites', link_source: 'frontmatter', origin_slug: 'notes/origin-private', origin_field: 'refs' },
        { from_slug: 'notes/d', to_slug: 'people/target', link_type: 'cites', link_source: 'frontmatter', origin_slug: 'notes/far-origin', origin_source_id: 'other', origin_field: 'refs' },
      ]);
      await engine.softDeletePage('notes/origin-gone');
      await engine.softDeletePage('notes/e');
      const counts: Record<string, number> = {};
      for (const excludePrivate of [false, true]) {
        for (const originSameSource of [false, true]) {
          counts[`${excludePrivate}:${originSameSource}`] = await engine.countInboundLinks('people/target', 'default', { excludePrivate, originSameSource });
        }
      }
      counts.other = await engine.countInboundLinks('people/target', 'other', { excludePrivate: false, originSameSource: false });
      counts.missing = await engine.countInboundLinks('people/missing', 'default', { excludePrivate: false, originSameSource: false });
      expect(counts['false:false']).toBe(5);
      expect(counts['true:true']).toBe(2);
      return counts;
    },
  );

  parityTest(
    'readEntityInboundEdges: the links countInboundLinks counts, by link id, with the scope relationship\'s temporal columns',
    { methods: ['putPage', 'addLink', 'addLinksBatch', 'softDeletePage', 'countInboundLinks', 'readEntityInboundEdges'] },
    async (engine, backend) => {
      await createSource(engine, backend, 'other');
      for (const slug of ['notes/a', 'notes/b', 'notes/origin-gone', 'notes/origin-open']) await put(engine, slug, 'note');
      await put(engine, 'people/alice-example', 'person');
      await put(engine, 'companies/acme-example', 'company');
      await put(engine, 'notes/private', 'note', { visibility: 'private' });
      await put(engine, 'notes/far', 'note', {}, 'other');
      await put(engine, 'notes/far-origin', 'note', {}, 'other');
      const ACME = 'companies/acme-example';
      await engine.addLink('people/alice-example', ACME, 'works at Acme', 'works_at', 'manual');
      await engine.addLink('notes/a', ACME, 'cites Acme', 'cites', 'manual');
      await engine.addLink('notes/b', ACME, '', 'mentions', 'mentions');
      await engine.addLink('notes/private', ACME, 'private note', 'cites', 'manual');
      await engine.addLink('notes/far', ACME, '', 'cites', 'manual', undefined, undefined, { fromSourceId: 'other', toSourceId: 'default' });
      await engine.addLinksBatch([
        { from_slug: 'notes/b', to_slug: ACME, link_type: 'cites', link_source: 'frontmatter', origin_slug: 'notes/origin-gone', origin_field: 'refs' },
        { from_slug: 'notes/b', to_slug: ACME, link_type: 'invested_in', link_source: 'frontmatter', origin_slug: 'notes/origin-open', origin_field: 'refs' },
        { from_slug: 'notes/a', to_slug: ACME, link_type: 'advises', link_source: 'frontmatter', origin_slug: 'notes/far-origin', origin_source_id: 'other', origin_field: 'refs' },
      ]);
      await engine.softDeletePage('notes/origin-gone');
      // recorded_at is the write time on each arm: compare whether it is set, not its value.
      const view = (rs: Awaited<ReturnType<BrainEngine['readEntityInboundEdges']>>) =>
        rs.map(r => ({ ...r, temporal_recorded_at: r.temporal_recorded_at == null ? null : 'set' }));
      const out: Record<string, unknown> = {};
      for (const excludePrivate of [false, true]) {
        for (const originSameSource of [false, true]) {
          const opts = { excludePrivate, originSameSource };
          const rows = await engine.readEntityInboundEdges(ACME, 'default', opts);
          expect(rows.length).toBe(await engine.countInboundLinks(ACME, 'default', opts));
          out[`${excludePrivate}:${originSameSource}`] = view(rows);
        }
      }
      out.other = view(await engine.readEntityInboundEdges(ACME, 'other', { excludePrivate: false, originSameSource: false }));
      out.missing = await engine.readEntityInboundEdges('companies/missing', 'default', { excludePrivate: false, originSameSource: false });
      const local = out['false:false'] as Array<{ from_slug: string; link_type: string; temporal_semantics: string | null }>;
      expect(local.map(r => `${r.from_slug}:${r.link_type}`)).toEqual([
        'people/alice-example:works_at', 'notes/a:cites', 'notes/private:cites', 'notes/b:invested_in', 'notes/a:advises',
      ]);
      expect(local[0]!.temporal_semantics).toBe('state');
      expect((out['true:true'] as unknown[]).length).toBe(3);
      return out;
    },
  );

  parityTest(
    'countInboundLinks under excludePrivate applies a caller\'s reader identity and private-readable grant',
    { methods: ['putPage', 'addLink', 'countInboundLinks'] },
    async (engine) => {
      const pages: Array<[string, Record<string, unknown>]> = [
        ['notes/open', {}], ['notes/private', { visibility: 'private' }], ['notes/readers', { readable_by: ['alice-example'] }],
        ['notes/team', { readable_by: 'group:team-a' }], ['notes/bob-only', { readable_by: ['bob-example'] }],
        ['notes/pinned', { visibility: 'private', pinned_question: true }],
      ];
      await put(engine, 'people/target', 'person', {}, undefined, 'Target Example');
      for (const [slug, frontmatter] of pages) {
        await put(engine, slug, 'note', frontmatter, undefined, `Widget ${slug.slice(6)}`);
        await engine.addLink(slug, 'people/target', '', 'cites', 'manual');
      }
      const read = (access: Parameters<typeof withCallerAccess>[0]) => withCallerAccess(access, async () => ({
        inbound: await engine.countInboundLinks('people/target', 'default', { excludePrivate: true, originSameSource: false }),
      }));
      const member = await read({ identity: ['member:alice-example', 'group:team-a'], hidePrivate: true });
      const granted = await read({ identity: ['member:alice-example'], privateReadableSources: ['default'], hidePrivate: true });
      const stranger = await read({ identity: ['member:carol-example'], hidePrivate: true });
      expect([stranger.inbound, member.inbound, granted.inbound]).toEqual([1, 3, 3]);
      return { member, granted, stranger };
    },
  );

  parityTest(
    'countInboundLinks under excludePrivate drops an owner-only source\'s referrers and origins, and under the closed form every referrer while one exists',
    { methods: ['putPage', 'addLink', 'addLinksBatch', 'countInboundLinks'] },
    async (engine, backend) => {
      for (const [slug, type] of [['people/target', 'person'], ['notes/a', 'note'], ['notes/b', 'note'], ['concepts/synthesis', 'concept'], ['notes/c', 'note']] as const) {
        await put(engine, slug, type);
      }
      for (const slug of ['notes/a', 'notes/b', 'concepts/synthesis']) await engine.addLink(slug, 'people/target', '', 'cites', 'manual');
      const read = async (excludePrivate: boolean) => ({
        open: await engine.countInboundLinks('people/target', 'default', { excludePrivate, originSameSource: false }),
        chat: await engine.countInboundLinks('people/chat-target', 'chat', { excludePrivate, originSameSource: false }),
      });
      const before = await read(true);
      // An owner-only source: its page cites a page of its own, is the origin of one default-source edge and the lineage input of a concept.
      await createSource(engine, backend, 'chat', { kind: 'imessage' });
      await put(engine, 'people/chat-target', 'person', {}, 'chat');
      await put(engine, 'notes/chat-a', 'note', {}, 'chat');
      await put(engine, 'notes/chat-origin', 'note', {}, 'chat');
      await engine.addLink('notes/chat-a', 'people/chat-target', '', 'cites', 'manual', undefined, undefined, { fromSourceId: 'chat', toSourceId: 'chat' });
      await engine.addLinksBatch([{ from_slug: 'notes/c', to_slug: 'people/target', link_type: 'cites', link_source: 'frontmatter', origin_slug: 'notes/chat-origin', origin_source_id: 'chat', origin_field: 'refs' }]);
      await engine.addLink('concepts/synthesis', 'notes/chat-a', '', 'synthesized_from', 'concept-provenance', undefined, undefined, { fromSourceId: 'default', toSourceId: 'chat' });
      const unfiltered = await read(false);
      const closed = await read(true);
      noteSchemaVersion(engine, LATEST_SCHEMA_VERSION);
      const fn = await withEngineScope(engine, () => read(true));
      expect(before).toEqual({ open: 3, chat: 0 });
      expect(unfiltered).toEqual({ open: 4, chat: 1 });
      expect(closed).toEqual({ open: 0, chat: 0 });
      expect(fn).toEqual({ open: 2, chat: 0 });
      return { before, unfiltered, closed, fn };
    },
  );

  parityTest('countWorldFacts counts unexpired entity facts, hiding deleted and quarantined pages', { methods: ['countWorldFacts'] }, async (engine) => {
    for (const slug of ['people/a-example', 'people/q-example', 'people/d-example']) await engine.putPage(slug, note(slug));
    await engine.putPage('notes/quarantined', note('Q', { quarantine: { reason: 'x' } }));
    await engine.putPage('notes/private', note('P', { visibility: 'private' }));
    await engine.softDeletePage('people/d-example');
    const about = (text: string, entity: string, extra: Record<string, unknown> = {}) => fact(engine, text, { entity_slug: entity, ...extra });
    await about('w', 'people/a-example');
    await about('p', 'people/a-example', { visibility: 'private' });
    await about('lapsed', 'people/a-example', { valid_until: LONG_AGO });
    await about('expired', 'people/a-example', { expired: true });
    await fenced(engine, [
      { fact: 'q', entity_slug: 'people/q-example', source_markdown_slug: 'notes/quarantined', row_num: 1 },
      { fact: 'from a private page', entity_slug: 'people/a-example', source_markdown_slug: 'notes/private', row_num: 1 },
    ]);
    await about('d', 'people/d-example');
    await about('no page', 'people/none-example');
    const count = (entitySlugs: string[], worldOnly: boolean) =>
      engine.countWorldFacts({ sourceId: 'default', entitySlugs, worldOnly, excludePrivate: false });
    const result = {
      one: await count(['people/a-example'], false),
      worldOnly: await count(['people/a-example', 'people/a-example'], true),
      several: await count(['people/a-example', 'people/q-example', 'people/d-example', 'people/none-example'], false),
      empty: await count([], false),
    };
    expect(result).toEqual({ one: 4, worldOnly: 3, several: 5, empty: 0 });
    return result;
  });

  parityTest('countWorldFacts under a trust floor drops a fact below the floor', { methods: ['countWorldFacts'] }, async (engine) => {
    await engine.putPage('people/a-example', note('A'));
    await fact(engine, 'w', { entity_slug: 'people/a-example' });
    const floored = await engine.countWorldFacts({ sourceId: 'default', entitySlugs: ['people/a-example'], worldOnly: false, excludePrivate: false, eligibility: { floor: 'user_confirmed' } });
    expect(floored).toBe(0);
    return floored;
  });

  parityTest('countWorldFacts with excludePrivate applies a caller\'s reader identity and private-readable grant', { methods: ['countWorldFacts'] }, async (engine) => {
    await putCallerPages(engine);
    await fenced(engine, callerFactRows());
    // One count per entity: the open entity holds one fact per provenance page, each other entity one fact.
    const kept = await readAsCallers(async () => {
      const out: Record<string, number> = {};
      for (const [slug] of CALLER_ENTITIES) {
        out[slug] = await engine.countWorldFacts({ sourceId: 'default', entitySlugs: [slug], worldOnly: false, excludePrivate: true });
      }
      return out;
    });
    const none = { 'people/open-example': 2, 'people/private-example': 0, 'people/readers-example': 0, 'people/team-example': 0, 'people/bob-only-example': 0 };
    expect(kept.none).toEqual(none);
    expect(kept.stranger).toEqual(none);
    // This policy reads no identity on the provenance page, the caller's own member page included.
    expect(kept.member).toEqual({ ...none, 'people/readers-example': 1, 'people/team-example': 1 });
    expect(kept.granted).toEqual({ ...none, 'people/readers-example': 1, 'people/private-example': 1 });
    return kept;
  });

  parityTest('countWorldFacts with excludePrivate drops facts of a private-provenance page', { methods: ['countWorldFacts'] }, async (engine) => {
    await engine.putPage('people/a-example', note('A'));
    await engine.putPage('notes/private', note('P', { visibility: 'private' }));
    await fact(engine, 'w', { entity_slug: 'people/a-example' });
    await fenced(engine, [{ fact: 'from a private page', entity_slug: 'people/a-example', source_markdown_slug: 'notes/private', row_num: 1 }]);
    const all = await engine.countWorldFacts({ sourceId: 'default', entitySlugs: ['people/a-example'], worldOnly: false, excludePrivate: false });
    const noPrivate = await engine.countWorldFacts({ sourceId: 'default', entitySlugs: ['people/a-example'], worldOnly: false, excludePrivate: true });
    expect({ all, noPrivate }).toEqual({ all: 2, noPrivate: 1 });
    return { all, noPrivate };
  });
});

test('the Rust arm compares every case of this file and refuses none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-entity-card-reads.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 8, refused: 0, diverged: 0 });
});
