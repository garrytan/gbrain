/**
 * BrainEngine parity — the six limited, slug-keyed reads that take the page policy inside the read (slice g3, review
 * round 1): readPrefixCandidates, readPrefixTitleMatches, readSeedTitleSlugs, readEntityAnchoredPages, readPageTitle and
 * readPageReferenceDate.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: under `privacy` `caller` (or `floor`) each read answers exactly what it answers with no hidden page in
 *    the brain: a page the policy hides takes no place under the limit, moves no count or order, names no entity and
 *    has no title or date. With `privacy` left out (`none`) the read is unchanged. Every arm answers the same rows.
 *  - Regression: a read that filters its rows after the limit lets a private page that matches take the place of a
 *    readable one (so the caller sees fewer rows, or none, and learns that a hidden match exists); a read that counts
 *    links to a hidden page lets that page move the ranking; a title or date read that checks the page in one read and
 *    answers in another can answer a page that became private in between.
 *  - Why existing coverage misses it: the reads took no policy, so no case could ask for one; the served guard filtered
 *    the rows it was sent after the limit.
 *  - Seam: none. Typed methods only (no executeRaw: D18). Hidden pages are written with `visibility: private`.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

type PageInput = Parameters<BrainEngine['putPage']>[1];
const page = (type: string, title: string, frontmatter: Record<string, unknown> = {}, body = `${title} body.`): PageInput =>
  ({ type, title, compiled_truth: body, frontmatter }) as PageInput;
const hush = { visibility: 'private' };

async function put(engine: BrainEngine, slug: string, input: PageInput, sourceId = 'default'): Promise<void> {
  await engine.putPage(slug, input, { sourceId });
}

describe('engine parity: page policy inside the limited reads', () => {
  parityTest('readPrefixTitleMatches: a page the policy hides never takes one of the three places',
    { methods: ['readPrefixTitleMatches'] }, async (engine) => {
      for (const slug of ['companies/acme-a', 'companies/acme-b', 'companies/acme-c', 'companies/acme-d']) await put(engine, slug, page('company', 'Acme', hush));
      await put(engine, 'companies/acme-zz', page('company', 'ACME'));
      const patterns = ['companies/acme-%'];
      const result = {
        none: (await engine.readPrefixTitleMatches('default', patterns, 'acme')).length,
        unset: (await engine.readPrefixTitleMatches('default', patterns, 'acme', undefined)).length,
        caller: await engine.readPrefixTitleMatches('default', patterns, 'acme', 'caller'),
        floor: await engine.readPrefixTitleMatches('default', patterns, 'acme', 'floor'),
        withoutHidden: await engine.readPrefixTitleMatches('default', ['companies/acme-zz'], 'acme', 'none'),
      };
      expect(result).toEqual({
        none: 3,
        unset: 3,
        caller: [{ slug: 'companies/acme-zz', title: 'ACME' }],
        floor: [{ slug: 'companies/acme-zz', title: 'ACME' }],
        withoutHidden: [{ slug: 'companies/acme-zz', title: 'ACME' }],
      });
    });

  parityTest('readSeedTitleSlugs: a page the policy hides never takes one of the two places',
    { methods: ['readSeedTitleSlugs'] }, async (engine) => {
      await put(engine, 'companies/aaa-widget-1', page('company', 'Widget Co', hush));
      await put(engine, 'companies/aaa-widget-2', page('company', 'WIDGET CO', hush));
      await put(engine, 'companies/zzz-widget', page('company', 'widget co'));
      const result = {
        none: (await engine.readSeedTitleSlugs('default', ['company'], 'Widget Co')).length,
        caller: await engine.readSeedTitleSlugs('default', ['company'], 'Widget Co', 'caller'),
        floor: await engine.readSeedTitleSlugs('default', ['company'], 'Widget Co', 'floor'),
      };
      expect(result).toEqual({ none: 2, caller: ['companies/zzz-widget'], floor: ['companies/zzz-widget'] });
    });

  parityTest('readPrefixCandidates: the policy runs before the ranking and the limit, and a hidden or out-of-source page moves no count',
    { methods: ['readPrefixCandidates'] }, async (engine, backend) => {
      await createSource(engine, backend, 'other');
      const controls = Array.from({ length: 10 }, (_, i) => `people/carol-example-${String(i + 1).padStart(2, '0')}`);
      for (const slug of controls) await put(engine, slug, page('person', `Carol Example ${slug.slice(-2)}`));
      // The hidden page ranks first by its chunks, so a read that cut at the limit before the policy would drop control 10.
      await put(engine, 'people/carol-example-hush', page('person', 'Carol Example Hush', hush));
      await engine.upsertChunks('people/carol-example-hush', [
        { chunk_index: 0, chunk_text: 'Carol Example Hush body.', chunk_source: 'compiled_truth' },
        { chunk_index: 1, chunk_text: 'More of Carol Example Hush.', chunk_source: 'compiled_truth' },
      ], { sourceId: 'default' });
      const list = { patterns: ['people/carol-example-%'] };
      const rows = (slugs: string[]) => slugs.map(slug => ({ slug, connection_count: 0 }));
      expect({
        none: (await engine.readPrefixCandidates('default', list)).map(r => r.slug),
        caller: await engine.readPrefixCandidates('default', { ...list, privacy: 'caller' }),
        floor: await engine.readPrefixCandidates('default', { ...list, privacy: 'floor' }),
        single: await engine.readPrefixCandidates('default', { pattern: 'people/carol-example-%', privacy: 'caller' }),
      }).toEqual({
        none: ['people/carol-example-hush', ...controls.slice(0, 9)],
        caller: rows(controls),
        floor: rows(controls),
        single: rows(controls.slice(0, 5)),
      });

      // A hidden page that links to a readable one adds nothing to it, so the order stays as the readable pages alone make it.
      await put(engine, 'people/dana-member-a', page('person', 'Dana Member A'));
      await put(engine, 'people/dana-member-b', page('person', 'Dana Member B'));
      await put(engine, 'notes/dana-member-hush-note', page('note', 'Dana Member Hush Note', hush));
      await put(engine, 'notes/dana-member-open-note', page('note', 'Dana Member Open Note'));
      await engine.addLink('notes/dana-member-hush-note', 'people/dana-member-b', '', 'mentions');
      await engine.addLink('people/dana-member-b', 'notes/dana-member-hush-note', '', 'mentions');
      await engine.addLink('notes/dana-member-open-note', 'people/dana-member-a', '', 'mentions');
      const dana = { pattern: 'people/dana-member-%' };
      expect({
        none: await engine.readPrefixCandidates('default', dana),
        caller: await engine.readPrefixCandidates('default', { ...dana, privacy: 'caller' }),
        // A link counts only when its other page sits in a counted source: no page of `default` is counted here.
        otherSourcesOnly: await engine.readPrefixCandidates('default', { ...dana, privacy: 'caller', countSources: ['other'] }),
        defaultSource: await engine.readPrefixCandidates('default', { ...dana, privacy: 'caller', countSources: ['default'] }),
        sourcesWithoutPolicy: await engine.readPrefixCandidates('default', { ...dana, countSources: ['default'] }),
      }).toEqual({
        none: [{ slug: 'people/dana-member-b', connection_count: 2 }, { slug: 'people/dana-member-a', connection_count: 1 }],
        caller: [{ slug: 'people/dana-member-a', connection_count: 1 }, { slug: 'people/dana-member-b', connection_count: 0 }],
        otherSourcesOnly: [{ slug: 'people/dana-member-a', connection_count: 0 }, { slug: 'people/dana-member-b', connection_count: 0 }],
        defaultSource: [{ slug: 'people/dana-member-a', connection_count: 1 }, { slug: 'people/dana-member-b', connection_count: 0 }],
        sourcesWithoutPolicy: [{ slug: 'people/dana-member-b', connection_count: 2 }, { slug: 'people/dana-member-a', connection_count: 1 }],
      });
    });

  parityTest('readPrefixCandidates: a link counts only when its origin page is absent, or readable and in a counted source',
    { methods: ['readPrefixCandidates', 'addLink'] }, async (engine, backend) => {
      await createSource(engine, backend, 'other');
      await put(engine, 'companies/acme-example', page('company', 'Acme Example'));
      await put(engine, 'notes/alice-example-open', page('note', 'Alice Example Open'));
      await put(engine, 'notes/dana-member-open', page('note', 'Dana Member Open'));
      await put(engine, 'notes/eve', page('note', 'Eve', hush));
      await put(engine, 'notes/carol-example-away', page('note', 'Carol Example Away'), 'other');
      const from = 'notes/alice-example-open';
      await engine.addLink(from, 'companies/acme-example', '', 'mentions', 'markdown');
      await engine.addLink(from, 'companies/acme-example', '', 'mentions', 'markdown', 'notes/dana-member-open');
      await engine.addLink(from, 'companies/acme-example', '', 'mentions', 'markdown', 'notes/eve');
      await engine.addLink(from, 'companies/acme-example', '', 'mentions', 'markdown', 'notes/carol-example-away', undefined, { originSourceId: 'other' });
      const acme = { pattern: 'companies/acme-example' };
      const count = async (opts: { privacy?: 'caller'; countSources?: string[] }) =>
        (await engine.readPrefixCandidates('default', { ...acme, ...opts }))[0]!.connection_count;
      expect({
        unscoped: await count({}),
        caller: await count({ privacy: 'caller' }),
        callerDefaultOnly: await count({ privacy: 'caller', countSources: ['default'] }),
        callerBothSources: await count({ privacy: 'caller', countSources: ['default', 'other'] }),
        sourcesOnly: await count({ countSources: ['default'] }),
      }).toEqual({ unscoped: 4, caller: 3, callerDefaultOnly: 2, callerBothSources: 3, sourcesOnly: 3 });
    });

  parityTest('readEntityAnchoredPages: the policy runs before the order and the limit, and a hidden entity answers like a missing one',
    { methods: ['readEntityAnchoredPages'] }, async (engine) => {
      await put(engine, 'people/bob-example', page('person', 'Bob Example'));
      const open = ['notes/bob-example-open-1', 'notes/bob-example-open-2'];
      // The readable mentions are older than ten private ones, so a read that cut at the limit first would drop both.
      for (const slug of open) await put(engine, slug, page('note', slug, {}, 'A note that names Bob Example.'));
      const hidden = Array.from({ length: 10 }, (_, i) => `notes/bob-example-hush-${String(i + 1).padStart(2, '0')}`);
      for (const slug of hidden) await put(engine, slug, page('note', slug, hush, 'A private note that names Bob Example.'));
      const read = (privacy?: 'none' | 'caller' | 'floor') => engine.readEntityAnchoredPages('default', 'people/bob-example', privacy);
      const none = await read();
      expect(none.pages.map(p => p.slug)).toEqual([...hidden].reverse());
      const entity = { id: none.entity!.id, title: 'Bob Example' };
      const expected = { entity, pages: [...open].reverse().map(slug => expect.objectContaining({ slug })) };
      expect(await read('caller')).toEqual(expected);
      expect(await read('floor')).toEqual(expected);

      await put(engine, 'people/hush-entity', page('person', 'Hush Entity', hush));
      await put(engine, 'notes/names-hush-entity', page('note', 'Names Hush Entity', {}, 'A note that names Hush Entity.'));
      const hiddenEntity = (privacy: 'none' | 'caller') => engine.readEntityAnchoredPages('default', 'people/hush-entity', privacy);
      expect({
        none: (await hiddenEntity('none')).pages.map(p => p.slug),
        callerEntity: (await hiddenEntity('caller')).entity,
        callerPages: (await hiddenEntity('caller')).pages,
        missing: await engine.readEntityAnchoredPages('default', 'people/never-written', 'caller'),
      }).toEqual({ none: ['notes/names-hush-entity'], callerEntity: null, callerPages: [], missing: { entity: null, pages: [] } });
    });

  parityTest('readEntityAnchoredPages: a link anchors a page only when its origin page is absent, or readable and in a granted source',
    { methods: ['readEntityAnchoredPages', 'addLink'] }, async (engine, backend) => {
      await createSource(engine, backend, 'other');
      await put(engine, 'companies/acme-example', page('company', 'Acme Example'));
      // None of these names the entity, so a link is the only thing that anchors them.
      for (const slug of ['notes/alice-example-open', 'notes/bob-example-open', 'notes/carol-example-via-eve', 'notes/dana-member-open', 'notes/dana-member-via-away']) await put(engine, slug, page('note', slug, {}, 'A note.'));
      await put(engine, 'notes/eve', page('note', 'Eve', hush, 'A private note.'));
      await put(engine, 'notes/carol-example-away', page('note', 'Carol Example Away', {}, 'A note of another source.'), 'other');
      await engine.addLink('notes/alice-example-open', 'companies/acme-example', '', 'mentions', 'markdown');
      await engine.addLink('notes/bob-example-open', 'companies/acme-example', '', 'mentions', 'markdown', 'notes/dana-member-open');
      await engine.addLink('notes/carol-example-via-eve', 'companies/acme-example', '', 'mentions', 'markdown', 'notes/eve');
      await engine.addLink('notes/dana-member-via-away', 'companies/acme-example', '', 'mentions', 'markdown', 'notes/carol-example-away', undefined, { originSourceId: 'other' });
      const slugs = async (privacy: 'none' | 'caller' | 'floor', granted?: string[]) => (await engine.readEntityAnchoredPages('default', 'companies/acme-example', privacy, granted)).pages.map(p => p.slug).sort();
      const open = ['notes/alice-example-open', 'notes/bob-example-open'];
      expect({
        none: await slugs('none'), caller: await slugs('caller'), floor: await slugs('floor'),
        callerDefaultOnly: await slugs('caller', ['default']), callerBothSources: await slugs('caller', ['default', 'other']),
      }).toEqual({
        none: [...open, 'notes/carol-example-via-eve', 'notes/dana-member-via-away'],
        caller: [...open, 'notes/dana-member-via-away'],
        floor: [...open, 'notes/dana-member-via-away'],
        callerDefaultOnly: open,
        callerBothSources: [...open, 'notes/dana-member-via-away'],
      });
    });

  parityTest('readEntityAnchoredPages: a title with regular-expression characters names a page only as written, with and without a policy',
    { methods: ['readEntityAnchoredPages'] }, async (engine) => {
      // The statement under a policy builds the word pattern from the stored title, so every special character must be escaped there.
      const title = 'Acme+ [Example] (Co) \\ end';
      await put(engine, 'people/acme-plus', page('person', title));
      await put(engine, 'notes/acme-plus-literal', page('note', 'Literal', {}, `We met ${title} today.`));
      await put(engine, 'notes/acme-plus-wild', page('note', 'Wild', {}, 'We met Acmeee E (Co) \\ end today.'));
      await put(engine, 'notes/acme-plus-hush', page('note', 'Hush', hush, `A private note about ${title}.`));
      const read = (privacy: 'none' | 'caller') => engine.readEntityAnchoredPages('default', 'people/acme-plus', privacy);
      expect({
        none: (await read('none')).pages.map(p => p.slug).sort(),
        caller: (await read('caller')).pages.map(p => p.slug),
      }).toEqual({ none: ['notes/acme-plus-hush', 'notes/acme-plus-literal'], caller: ['notes/acme-plus-literal'] });
    });

  parityTest('readPageTitle and readPageReferenceDate answer only a live page the policy admits, in the read itself',
    { methods: ['readPageTitle', 'readPageReferenceDate'] }, async (engine) => {
      await put(engine, 'people/alice-example', page('person', 'Alice Example'));
      await put(engine, 'notes/hush-note', page('note', 'Hush Note', hush));
      await put(engine, 'people/gone-example', page('person', 'Gone Example'));
      await engine.softDeletePage('people/gone-example', { sourceId: 'default' });
      const slugs = ['people/alice-example', 'notes/hush-note', 'people/gone-example', 'people/missing-example'];
      const titles = async (privacy?: 'none' | 'caller' | 'floor') => Promise.all(slugs.map(slug => engine.readPageTitle('default', slug, privacy)));
      const dates = async (privacy?: 'none' | 'caller' | 'floor') => (await Promise.all(slugs.map(slug => engine.readPageReferenceDate('default', slug, privacy)))).map(d => d !== null);
      expect({
        titlesNone: await titles(), titlesCaller: await titles('caller'), titlesFloor: await titles('floor'),
        datesNone: await dates(), datesCaller: await dates('caller'), datesFloor: await dates('floor'),
      }).toEqual({
        titlesNone: ['Alice Example', 'Hush Note', 'Gone Example', null],
        titlesCaller: ['Alice Example', null, null, null],
        titlesFloor: ['Alice Example', null, null, null],
        datesNone: [true, true, false, false],
        datesCaller: [true, false, false, false],
        datesFloor: [true, false, false, false],
      });
    });
});
