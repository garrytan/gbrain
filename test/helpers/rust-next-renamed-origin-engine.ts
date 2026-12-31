/**
 * What was made from a private page, once that page has another name, on the way to the rust-next engine and back, with a made-up brain.
 *
 * 1. Protects: an event, an atom, a page with `derived_from` and a timeline entry from a private page are read by its owner alone, whatever that page is
 *    called: renamed before the move or on the engine, with its old name taken by an open page, once it is purged, and in the brain that was brought back.
 * 2. Fails when: a rename, a purge, `engine move` or `engine back` gives a member anything of theirs, or takes one from the owner or an open page from the member,
 *    or when `engine back` can't bring a page back as deleted whose file went from Git with it.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The old brain is PGLite, or Postgres with GBRAIN_TEST_COPY_DATABASE_URL.
 * 4. No production seam: the commands and the agents' servers run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AskedBrain } from './asked-brain.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN;
const PERSON = 'people/alice-example';
/** One is renamed before the move, one on the engine. */
const ORIGINS = ['before', 'after'] as const;
const MADE = ['origin', 'event', 'digest', 'atom', 'entry'] as const;

const slugOf = (name: string, what: string) => what === 'event' ? `life/events/2026-05-01-${name}` : `${what}s/${name}`;
const word = (name: string, what: string) => `quill${name}${what}`;
const OPEN = ORIGINS.map(name => word(name, 'open'));
const ALL = ORIGINS.flatMap(name => [...MADE, 'open'].map(what => word(name, what)));

describe.skipIf(!PROGRAM)('what was made from a private page that was renamed, over to the Rust engine and back', () => {
  let b: AskedBrain;
  /** Renames the page and gives its old name to one that anybody may read. */
  async function rename(from: string, to: string) {
    mkdirSync(dirname(join(b.repo, to)), { recursive: true });
    b.git('mv', `${from}.md`, `${to}.md`);
    b.git('commit', '-qm', 'rename');
    await b.sync();
    b.page(from, ['type: note'], 'A page for everybody.');
    b.commit(`${from}.md`);
    await b.sync();
  }
  const hears = (member: string) => b.hears(member, ALL, [PERSON, ...ORIGINS.flatMap(name => [`archive/${name}`, ...['origin', 'event', 'digest', 'atom', 'open'].map(what => slugOf(name, what))])], ORIGINS.map(name => `harbour ${name}`));
  const member = () => hears('bob'), owner = () => hears('alice');

  beforeAll(async () => {
    b = new AskedBrain();
    await b.start(() => {
      b.page(PERSON, ['type: person'], 'Alice is a person.');
      for (const name of ORIGINS) {
        const [origin, says] = [slugOf(name, 'origin'), (what: string) => `The harbour ${name} says ${word(name, what)}. See [[${PERSON}]].`];
        b.page(origin, ['type: note', 'visibility: private'], says('origin'));
        b.page(slugOf(name, 'event'), ['type: event', 'captured_via: life-chronicle:gbrain', 'event:', '  when: 2026-05-01', `  what: ${name}`, '  kind: meeting', `  depth: ${origin}`], says('event'));
        b.page(slugOf(name, 'digest'), ['type: note', `derived_from: [${origin}]`], says('digest'));
        b.page(slugOf(name, 'atom'), ['type: atom', 'visibility: world', `source_slug: ${origin}`], says('atom'));
        b.page(slugOf(name, 'open'), ['type: note', `derived_from: [${PERSON}]`], says('open'));
      }
    });
    await b.inOld(async engine => {
      for (const name of ORIGINS) await engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, source, summary, detail, event_page_id)
        SELECT p.id, '2026-05-01', 'life-chronicle', $3, '', e.id FROM pages p, pages e WHERE p.source_id = 'desk' AND e.source_id = 'desk' AND p.slug = $1 AND e.slug = $2`,
      [PERSON, slugOf(name, 'event'), `It says ${word(name, 'entry')}`]);
    });
  }, 240_000);
  afterAll(() => b.end());

  test('a member gets nothing of it, before, on the engine and after, and the owner gets it all', async () => {
    expect(await member()).toEqual(OPEN);
    await rename(slugOf('before', 'origin'), 'archive/before');
    expect(await member()).toEqual(OPEN);
    expect(await owner()).toEqual(ALL);

    // The engine keeps the entry of a private event beside the page, and says so.
    const kept = ALL.filter(w => !w.endsWith('entry'));
    await b.ok(['engine', 'move', '--to', b.dir]);
    expect(await member()).toEqual(OPEN);
    expect(await owner()).toEqual(kept);
    await rename(slugOf('after', 'origin'), 'archive/after');
    expect(await member()).toEqual(OPEN);
    expect(await owner()).toEqual(kept);

    // Its file goes from Git with it, in a folder that the old brain on Postgres only reads.
    await b.ok(['delete', 'archive/before', '--source', 'desk', '--purge', '--force']);
    await b.ok(['delete', slugOf('before', 'open'), '--source', 'desk', '--force']);
    const [open] = OPEN.slice(1), left = (words: string[]) => words.filter(w => w !== word('before', 'origin') && w !== OPEN[0]);
    expect(await member()).toEqual([open!]);
    expect(await owner()).toEqual(left(kept));

    await b.ok(['engine', 'back']);
    expect(await member()).toEqual([open!]);
    expect(await owner()).toEqual(left(ALL));
    await b.sync();
    expect(await member()).toEqual([open!]);
    expect(await owner()).toEqual(left(ALL));
  }, 600_000);
});
