/**
 * Contract: the attendance lookup of frontmatter link extraction (`listAttendanceMatches`) answers the same rows on
 * every engine: the email match (email and emails, a string or an array, trimmed, `mailto:` dropped, any case), the
 * exact match (a candidate slug, the title or a frontmatter alias by lower case or by the folded name, a stored page
 * alias), the first-name prefix, the has-email flag, live person pages of the one source only, and the order (email
 * matches, then exact ones, then slug) with at most four rows.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { AttendanceLookup } from '../../src/core/engine-sql/attendance-pages.ts';
import { attendanceNameKey } from '../../src/core/attendance-extraction.ts';
import { createSource, parityArms, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

async function seed(engine: BrainEngine, backend: ParityBackend): Promise<void> {
  await createSource(engine, backend, 'acme-b');
  const page = (slug: string, title: string, frontmatter: Record<string, unknown> = {}, sourceId = 'default', type = 'person') =>
    engine.putPage(slug, { type, title, compiled_truth: 'Synthetic page.', timeline: '', frontmatter } as never, { sourceId });
  await page('people/alice-example', 'Alice Example', { email: ' mailto:ALICE@Acme-Example.com ' });
  await page('people/alice-jones', 'Alice Jones', { emails: ['alice.j@acme-example.com', 7, null] });
  await page('people/alice-kim', 'Alice Kim');
  await page('people/alice-lee', 'Alice Lee');
  await page('people/alice-moss', 'Alice Moss');
  await page('people/alice-gone', 'Alice Example', { email: 'alice@acme-example.com' });
  await engine.softDeletePage('people/alice-gone', { sourceId: 'default' });
  await page('people/alice-example', 'Alice Example', { email: 'alice@acme-example.com' }, 'acme-b');
  await page('notes/alice-example', 'Alice Example', { email: 'alice@acme-example.com' }, 'default', 'note');
  await page('people/jose-example', 'José  Álvarez', { aliases: ['Pepe', 'Ñandú Ünder'] });
  await page('people/strasse-example', 'Straße Œuvre');
  await page('people/bob-example', 'Bob Example', { aliases: 'Bobby B' });
  await engine.setPageAliases('people/bob-example', 'default', ['robert example']);
  await page('people/carol-example', 'Carol Example', { emails: 'carol@acme-example.com' });
  await page('people/carol-other', 'Carol Example', { email: 'no-at-sign' });
}

const lookup = (name: string, extra: Partial<AttendanceLookup> = {}): AttendanceLookup => {
  const foldedName = name && !name.includes('/') ? attendanceNameKey(name) : '';
  return { slugs: [], lookupName: name, email: '', firstPrefix: '', foldedName, ...extra };
};

parityTest('listAttendanceMatches ranks and flags the same person pages alike', {
  methods: ['listAttendanceMatches', 'putPage', 'softDeletePage', 'setPageAliases'],
  timeout: 60_000,
}, async (engine, backend) => {
  await seed(engine, backend);
  const read = (l: AttendanceLookup, sourceId = 'default') => engine.listAttendanceMatches(sourceId, l);
  const answers = {
    title: await read(lookup('alice example')),
    slug: await read(lookup('', { slugs: ['people/alice-kim', 'people/alice-gone'] })),
    email: await read(lookup('', { email: 'alice@acme-example.com' })),
    emailArray: await read(lookup('Alice J', { email: 'alice.j@acme-example.com' })),
    prefix: await read(lookup('Alice', { firstPrefix: 'alice %' })),
    folded: await read(lookup('jose alvarez')),
    alias: await read(lookup('pepe')),
    aliasFolded: await read(lookup('nandu under')),
    aliasString: await read(lookup('BOBBY b')),
    pageAlias: await read(lookup('Robert Example')),
    strasse: await read(lookup('Strasse Oeuvre')),
    hasEmail: await read(lookup('Carol Example', { email: 'carol@elsewhere-example.com' })),
    otherSource: await read(lookup('alice example'), 'acme-b'),
    nothing: await read(lookup('')),
  };
  const row = (slug: string, by_email: boolean, exact: boolean, has_email: boolean) => ({ slug, by_email, exact, has_email });
  expect(answers).toEqual({
    title: [row('people/alice-example', false, true, true)],
    slug: [row('people/alice-kim', false, true, false)],
    email: [row('people/alice-example', true, false, true)],
    emailArray: [row('people/alice-jones', true, false, true)],
    prefix: [
      row('people/alice-example', false, false, true), row('people/alice-jones', false, false, true),
      row('people/alice-kim', false, false, false), row('people/alice-lee', false, false, false),
    ],
    folded: [row('people/jose-example', false, true, false)],
    alias: [row('people/jose-example', false, true, false)],
    aliasFolded: [row('people/jose-example', false, true, false)],
    aliasString: [row('people/bob-example', false, true, false)],
    pageAlias: [row('people/bob-example', false, true, false)],
    strasse: [row('people/strasse-example', false, true, false)],
    hasEmail: [row('people/carol-example', false, true, true), row('people/carol-other', false, true, false)],
    otherSource: [row('people/alice-example', false, true, true)],
    nothing: [],
  });
});
