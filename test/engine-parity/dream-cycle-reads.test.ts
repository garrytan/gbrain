/**
 * BrainEngine parity: the synthesize family's page reads (engine-sql/dream-cycle.ts), called directly:
 * listDreamAtomPages (the atoms synthesize-concepts groups) and listSynthesisPageBodies (the bodies
 * synthesize-generations reads).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1)
 *    listDreamAtomPages returns the source's live, non-imported atom pages with their text, frontmatter, whether each is
 *    private and the revision it was read at (a held concept's rebuild refuses if it moved); listSynthesisPageBodies
 *    returns the title and `compiled_truth, a newline, the timeline` of each live inline page of the named slugs, by slug.
 *  - Regression: an engine that lists an imported, soft-deleted, other-source or non-atom page as an atom, calls a
 *    private atom world, drops the revision, or reads a segmented or deleted page as a synthesis body changes which
 *    concepts the cycle synthesizes, with which visibility, and what the generation pins as its input.
 *  - Why existing coverage misses it: these statements ran through `executeRaw`, which the parity cases cannot call.
 *  - Seam: none. Pages are seeded through putPage and the segmented-page fixture (publishSegmentedPage). Revisions differ per arm and are compared by
 *    relation (present, a uuid, moved by an edit), never by value.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { publishSegmentedPage, segmentText } from '../helpers/page-body-fixtures.ts';
import { createSource, parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

type PageInput = Parameters<BrainEngine['putPage']>[1];
const page = (type: string, title: string, body: string, frontmatter: Record<string, unknown> = {}, timeline = ''): PageInput =>
  ({ type, title, compiled_truth: body, timeline, frontmatter }) as PageInput;

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('engine parity: the synthesize page reads, called directly', () => {
  parityTest('listDreamAtomPages lists a source\'s live, non-imported atoms with their privacy and the revision they were read at',
    { methods: ['listDreamAtomPages'], timeout: 60_000 },
    async (engine, backend) => {
      await createSource(engine, backend, 'acme2', {});
      await engine.putPage('atoms/one', page('atom', 'One', 'One text.', { concepts: ['x', 'y'] }));
      await engine.putPage('atoms/priv', page('atom', 'Priv', 'Private text.', { concepts: ['y'], visibility: 'private' }));
      await engine.putPage('atoms/world', page('atom', 'World', 'Public by declaration.', { concepts: ['z'], visibility: 'world' }));
      await engine.putPage('atoms/imported', page('atom', 'Imported', 'Imported text.', { concepts: ['z'], imported_from: 'elsewhere' }));
      await engine.putPage('atoms/gone', page('atom', 'Gone', 'Soft deleted.', { concepts: ['x'] }));
      await engine.softDeletePage('atoms/gone');
      await engine.putPage('atoms/no-concepts', page('atom', 'Plain', 'No concept refs.'));
      await engine.putPage('notes/not-an-atom', page('note', 'Note', 'Not an atom.', { concepts: ['n'] }));
      await engine.putPage('atoms/elsewhere', page('atom', 'Elsewhere', 'Only in acme2.', { concepts: ['q'] }), { sourceId: 'acme2' });
      const read = async (sourceId: string) => (await engine.listDreamAtomPages(sourceId))
        .map(r => ({ slug: r.slug, title: r.title, compiled_truth: r.compiled_truth, frontmatter: r.frontmatter, private: r.private, revision: UUID_SHAPE.test(String(r.revision)) }))
        .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
      const before = await engine.listDreamAtomPages('default');
      const atoms = await read('default');
      const other = await read('acme2');
      const none = await read('nowhere');
      await engine.putPage('atoms/one', page('atom', 'One', 'One text, edited.', { concepts: ['x', 'y'] }));
      const after = await engine.listDreamAtomPages('default');
      const revisionOf = (rows: typeof before, slug: string) => rows.find(r => r.slug === slug)?.revision;
      const moved = {
        edited: revisionOf(after, 'atoms/one') !== revisionOf(before, 'atoms/one'),
        untouched: revisionOf(after, 'atoms/priv') === revisionOf(before, 'atoms/priv'),
      };
      expect(atoms.map(a => a.slug)).toEqual(['atoms/no-concepts', 'atoms/one', 'atoms/priv', 'atoms/world']);
      expect(other.map(a => a.slug)).toEqual(['atoms/elsewhere']);
      expect(none).toEqual([]);
      expect(atoms.every(a => a.revision)).toBe(true);
      expect(moved).toEqual({ edited: true, untouched: true });
      // An atom is a derived page: the privacy filter reads it as private unless it declares itself world.
      expect(atoms.find(a => a.slug === 'atoms/one')!.private).toBe(true);
      expect(atoms.find(a => a.slug === 'atoms/priv')!.private).toBe(true);
      return { atoms, other, none, moved };
    });

  parityTest('listSynthesisPageBodies returns the live inline pages of the named slugs by slug, with their text and timeline',
    { methods: ['listSynthesisPageBodies', 'readSegmentedLivePage'], timeout: 60_000 },
    async (engine, backend) => {
      await createSource(engine, backend, 'acme2', {});
      await engine.putPage('synth/b', page('note', 'B', 'B body', {}, 'B timeline'));
      await engine.putPage('synth/a', page('note', 'A', 'A body', {}, 'A timeline'));
      await engine.putPage('synth/c', page('note', 'C', 'C body only'));
      await engine.putPage('synth/gone', page('note', 'Gone', 'Gone body', {}, 'Gone timeline'));
      await engine.softDeletePage('synth/gone');
      await engine.putPage('synth/a', page('note', 'A elsewhere', 'A body in acme2', {}, 'acme2 timeline'), { sourceId: 'acme2' });
      // A page stored in segments is not a synthesis body.
      const { pageId } = await publishSegmentedPage(engine, 'synth/long-log', [segmentText('Synthesis input line.\n')], { chunkTexts: true });
      await engine.sealSegmentedPage(pageId, { timelineLead: '' });
      expect((await engine.readSegmentedLivePage(pageId))?.body_storage).toBe('segmented');
      const bodies = await engine.listSynthesisPageBodies('default', ['synth/c', 'synth/b', 'synth/a', 'synth/missing', 'synth/gone', 'synth/long-log']);
      const result = {
        bodies: bodies.map(r => ({ slug: r.slug, title: r.title, body: r.body })),
        other: await engine.listSynthesisPageBodies('acme2', ['synth/a', 'synth/b']),
        none: await engine.listSynthesisPageBodies('nowhere', ['synth/a']),
        noSlugs: await engine.listSynthesisPageBodies('default', []),
        duplicate: (await engine.listSynthesisPageBodies('default', ['synth/a', 'synth/a'])).map(r => r.slug),
      };
      expect(result.bodies.map(r => r.slug)).toEqual(['synth/a', 'synth/b', 'synth/c']);
      expect(result.bodies.map(r => r.title)).toEqual(['A', 'B', 'C']);
      expect(result.bodies[0]!.body).toBe('A body\nA timeline');
      expect(result.bodies[2]!.body).toBe('C body only\n');
      expect(result.other).toEqual([{ slug: 'synth/a', title: 'A elsewhere', body: 'A body in acme2\nacme2 timeline' }]);
      expect([result.none, result.noSlugs]).toEqual([[], []]);
      expect(result.duplicate).toEqual(['synth/a']);
      return result;
    });
});

// The synthesize reads must be served by the Rust store: a typed refusal or a divergence on either fails here.
test('the Rust arm compares every synthesize page read case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/dream-cycle-reads.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 0, diverged: 0 });
});
