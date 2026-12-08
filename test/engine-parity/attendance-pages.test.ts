/**
 * BrainEngine parity: the attendance lookup of frontmatter link extraction (`listAttendanceMatches`, SQL in
 * engine-sql/attendance-pages.ts), which src/core/link-extraction.ts `makeResolver().resolveAttendance` used to run
 * through `engine.executeRaw`. A meeting page's `attendees` frontmatter resolves through it when the page is saved.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: an attendee name resolves to the one live `person` page of the source whose slug is the name (or the
 *    name's slug form under the field's folder), whose title is the name under `lower()`, or whose frontmatter `aliases`
 *    holds the name under `lower()` — and, since GST-5469, a string `aliases` value coerces to one
 *    entry (`jbArr`), so it matches too. Two such pages leave the name unresolved, and so do a soft-deleted person, a page of
 *    another type, a person of another source and a non-array `aliases`. The meeting's extracted attendance edges and
 *    unresolved names are the same on every arm. Each case asserts the exact answer, so one arm alone also checks it.
 *  - Regression: an engine that refuses the lookup as raw SQL (the Rust engine did, so saving a meeting with attendees
 *    refused), compares case-sensitively, resolves an ambiguous name to one of its pages, or matches deleted, non-person
 *    or other-source pages, writes wrong attendance edges.
 *  - Why existing coverage misses it: test/attendance-*.test.ts run on PGLite only or stub the statement.
 *  - Order: ASCII names only (and the accent folds of master's GST-5469 lookup, which the Rust store reproduces from
 *    `normalize(x, NFKD)`), so `lower()` and the slug order agree on every database collation.
 *  - Seam: none. The real resolver and frontmatter extraction over the typed member.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PageInput } from '../../src/core/types.ts';
import { extractPageLinks, makeResolver } from '../../src/core/link-extraction.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const page = (type: string, title: string, frontmatter: Record<string, unknown> = {}): PageInput =>
  ({ type: type as never, title, compiled_truth: `${title} notes`, timeline: '', frontmatter });

const ATTENDEES = [
  'people/alice-example', // the exact slug
  'Alice Example', // the slug form under the attendees folder
  'CAROL example', // a title under lower()
  'bobby', // an alias under lower()
  'Sam Example', // two person pages hold this title
  'Dana Example', // a soft-deleted person
  'Erin Example', // a note, not a person
  'Fay Example', // a person of another source
  'Gus Example', // a string aliases value coerces to one entry (GST-5469 jbArr), so it matches
];

describe('engine parity: attendance pages', () => {
  parityTest('a meeting\'s attendees resolve to one live person page by slug, lower(title) or a lower(alias), and an ambiguous name stays unresolved',
    { methods: ['putPage', 'softDeletePage', 'listAttendanceMatches'] },
    async (engine: BrainEngine, backend) => {
      await createSource(engine, backend, 'other');
      await engine.putPage('people/alice-example', page('person', 'Alice Example'));
      await engine.putPage('people/c-example-1', page('person', 'Carol Example'));
      await engine.putPage('people/bob-example', page('person', 'Robert Example', { aliases: ['Bob Example', 'Bobby'] }));
      await engine.putPage('people/sam-a-example', page('person', 'Sam Example'));
      await engine.putPage('people/sam-b-example', page('person', 'sam example'));
      await engine.putPage('people/dana-example', page('person', 'Dana Example'));
      await engine.softDeletePage('people/dana-example');
      await engine.putPage('notes/erin-example', page('note', 'Erin Example'));
      await engine.putPage('people/fay-example', page('person', 'Fay Example'), { sourceId: 'other' });
      await engine.putPage('people/g-example', page('person', 'Gustav Example', { aliases: 'Gus Example' }));

      const resolver = makeResolver(engine, { mode: 'live', sourceId: 'default' });
      const resolved: Record<string, string | null> = {};
      for (const name of ATTENDEES) resolved[name] = await resolver.resolveAttendance!(name, 'people');
      const extracted = await extractPageLinks('meetings/2026-01-02-sync', 'Weekly sync notes.', { attendees: ATTENDEES }, 'meeting' as never,
        makeResolver(engine, { mode: 'live', sourceId: 'default' }));
      const result = {
        resolved,
        edges: extracted.candidates.map(c => `${c.fromSlug ?? ''} ${c.linkType} ${c.targetSlug}`).sort(),
        unresolved: extracted.unresolved.map(u => (u as { name?: string }).name ?? JSON.stringify(u)).sort(),
        complete: extracted.attendanceComplete,
      };
      expect(result.resolved).toEqual({
        'people/alice-example': 'people/alice-example',
        'Alice Example': 'people/alice-example',
        'CAROL example': 'people/c-example-1',
        bobby: 'people/bob-example',
        'Sam Example': null,
        'Dana Example': null,
        'Erin Example': null,
        'Fay Example': null,
        // a string `aliases` is a one-element array (GST-5469)
        'Gus Example': 'people/g-example',
      });
      expect({ edges: result.edges, unresolved: result.unresolved, complete: result.complete }).toEqual({
        edges: [
          'people/alice-example attended meetings/2026-01-02-sync',
          'people/bob-example attended meetings/2026-01-02-sync',
          'people/c-example-1 attended meetings/2026-01-02-sync',
        'people/g-example attended meetings/2026-01-02-sync',
        ],
        unresolved: ['Dana Example', 'Erin Example', 'Fay Example', 'Sam Example'],
        // GST-5469: frontmatter attendees that do not resolve are reported unresolved but do not break
        // attendanceComplete (completeness is the body attendance evidence's verdict).
        complete: true,
      });
      return result;
    });

  parityTest('an attendee resolves by email, accent-folded title, page alias, first name or explicit slug, and the lookup rows are the same on every arm',
    { methods: ['putPage', 'setPageAliases', 'listAttendanceMatches'] },
    async (engine: BrainEngine) => {
      await engine.putPage('people/alice-email', page('person', 'Alice Email', { email: ' MAILTO:Alice@Acme.Example ' }));
      await engine.putPage('people/jose-folded', page('person', 'José  Ñandú æther Straße'));
      await engine.putPage('people/kris-long', page('person', 'Kristopher Long'));
      await engine.setPageAliases('people/kris-long', 'default', ['kris long']);
      await engine.putPage('people/marlow-smith', page('person', 'Marlow Smith'));
      await engine.putPage('people/dev-one', page('person', 'Dev One', { emails: ['dev@acme.example', 'x@acme.example'] }));
      await engine.putPage('people/dev-two', page('person', 'Dev Two'));
      await engine.putPage('people/dev-three', page('person', 'Dev Three', { email: 'dev@acme.example' }));
      await engine.putPage('people/zoe-star', page('person', 'Zoe Star', { aliases: ['Žoë Straße'] }));

      const resolver = makeResolver(engine, { mode: 'live', sourceId: 'default' });
      const names = [
        'alice@acme.example', // an email alone
        'Alice Email <alice@other.example>', // a conflicting email refuses the name
        'Alice Email <ALICE@acme.example>', // the same email in another case
        'Jose Naxdu Aether Strasse', // not a fold of any title
        'Jose Nandu Aether Strasse', // an accent-folded title
        'Zoe Strasse', // an accent-folded frontmatter alias
        'Kris Long', // a page alias (alias_norm)
        'Marlow', // a single first name: prefix-only, so unresolved
        'Dev', // a first name two pages start with
        'Dev <dev@acme.example>', // two pages carry the email
        '[[people/marlow-smith]]', // an explicit slug
        'people/dev-two', // a slug-shaped name
      ];
      const resolved: Record<string, string | null> = {};
      for (const name of names) resolved[name] = await resolver.resolveAttendance!(name, 'people');
      const rows = {
        email: await engine.listAttendanceMatches('default', [], { name: '', email: 'dev@acme.example', firstPrefix: '', foldedName: '' }),
        firstName: await engine.listAttendanceMatches('default', [], { name: 'Dev', email: '', firstPrefix: 'dev %', foldedName: 'dev' }),
        folded: await engine.listAttendanceMatches('default', ['people/x/y'],
          { name: 'Jose Nandu Aether Strasse', email: '', firstPrefix: '', foldedName: 'jose nandu aether strasse' }),
        pageAlias: await engine.listAttendanceMatches('default', [], { name: 'Kris Long', email: '', firstPrefix: 'kris %', foldedName: 'kris long' }),
        wildcard: await engine.listAttendanceMatches('default', [], { name: 'Dev', email: '', firstPrefix: '%', foldedName: 'dev' }),
      };
      expect(resolved).toEqual({
        'alice@acme.example': 'people/alice-email',
        'Alice Email <alice@other.example>': null,
        'Alice Email <ALICE@acme.example>': 'people/alice-email',
        'Jose Naxdu Aether Strasse': null,
        'Jose Nandu Aether Strasse': 'people/jose-folded',
        'Zoe Strasse': 'people/zoe-star',
        'Kris Long': 'people/kris-long',
        Marlow: null, // a first name alone never resolves a page it only prefixes (exact is false)
        Dev: null,
        'Dev <dev@acme.example>': null,
        '[[people/marlow-smith]]': 'people/marlow-smith',
        'people/dev-two': 'people/dev-two',
      });
      expect(rows.email).toEqual([
        { slug: 'people/dev-one', by_email: true, exact: false, has_email: true },
        { slug: 'people/dev-three', by_email: true, exact: false, has_email: true },
      ]);
      expect(rows.firstName.map(r => r.slug)).toEqual(['people/dev-one', 'people/dev-three', 'people/dev-two']);
      expect(rows.folded).toEqual([{ slug: 'people/jose-folded', by_email: false, exact: true, has_email: false }]);
      expect(rows.wildcard.map(r => r.slug)).toEqual(['people/alice-email', 'people/dev-one', 'people/dev-three', 'people/dev-two']);
      expect(rows.pageAlias).toEqual([{ slug: 'people/kris-long', by_email: false, exact: true, has_email: false }]);
      return { resolved, rows };
    });
});
