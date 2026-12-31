/**
 * What was made from a page that is marked private or opened on the rust-next engine, and what is saved there of a private page, over and back, with a
 * made-up brain.
 *
 * 1. Protects: while a page is marked private, its owner alone reads what was made from it, on the engine as in the old brain: also when he marks it after the
 *    move, and what is saved there without a mark. Once he takes the mark off, everybody reads it all again. The way back keeps both, and no page has a mark
 *    afterwards that its owner didn't set.
 * 2. Fails when: a member gets anything that was made from a private page, or doesn't get it once that page is open, on the engine or in the brain that was
 *    brought back.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The old brain is PGLite, or Postgres with GBRAIN_TEST_COPY_DATABASE_URL.
 * 4. No production seam: the commands and the agents' servers run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { AskedBrain } from './asked-brain.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN;
const PERSON = 'people/alice-example';
/** Whether its owner has marked each before the move. On the engine he marks the first two and opens `again` and `opens`. */
const ORIGINS = { again: false, closes: false, opens: true, stays: true } as const;
const NAMES = Object.keys(ORIGINS) as Array<keyof typeof ORIGINS>;
const [MADE, NEW] = [['origin', 'event', 'digest', 'atom'], ['newdigest', 'newatom', 'newevent']] as const;

const slugOf = (name: string, what: string) => what.endsWith('event') ? `life/events/2026-05-01-${what}-${name}` : `${what}s/${name}`;
const word = (name: string, what: string) => `quill${name}${what}`;
const says = (name: string, what: string) => `The harbour ${name} says ${word(name, what)}. See [[${PERSON}]].`;
const wordsOf = (names: readonly string[], whats: readonly string[]) => names.flatMap(name => whats.map(what => word(name, what)));

describe.skipIf(!PROGRAM)('what was made from a page that is marked private or opened, over to the Rust engine and back', () => {
  let b: AskedBrain;
  const fieldsOf = (name: string, what: string): string[] => {
    const origin = slugOf(name, 'origin');
    if (what.endsWith('event')) return ['type: event', 'captured_via: life-chronicle:gbrain', 'event:', '  when: 2026-05-01', `  what: ${name}`, '  kind: meeting', `  depth: ${origin}`];
    return what.endsWith('digest') ? ['type: note', `derived_from: [${origin}]`] : ['type: atom', 'visibility: world', `source_slug: ${origin}`];
  };
  const originFields = (isPrivate: boolean) => ['type: note', `visibility: ${isPrivate ? 'private' : 'world'}`];
  const origin = (name: string, isPrivate: boolean) => b.page(slugOf(name, 'origin'), originFields(isPrivate), says(name, 'origin'));
  const hears = (member: string) => b.hears(member, wordsOf(NAMES, [...MADE, ...NEW]), [PERSON, ...NAMES.flatMap(name => [...MADE, ...NEW].map(what => slugOf(name, what)))], NAMES.map(name => `harbour ${name}`));
  const isRead = async (open: string[], whats: readonly string[]) => {
    const [member, owner] = [await hears('bob'), await hears('alice')];
    expect({ member, owner }).toEqual({ member: wordsOf(NAMES.filter(n => open.includes(n)), whats), owner: wordsOf(NAMES, whats) });
  };
  const put = (slug: string, fields: string[], text: string) => b.ok(['put', slug, '--source', 'desk', '--force'], b.textOf(slug, fields, text));
  /** On the engine a commit doesn't open a private page, only a save does. */
  const open = async (name: string) => { await put(slugOf(name, 'origin'), originFields(false), says(name, 'origin')); await b.sync(); };
  /** Its owner marks it, or takes the mark off, in its file. */
  const mark = async (name: string, isPrivate: boolean) => { origin(name, isPrivate); b.commit('.'); await b.sync(); };

  beforeAll(async () => {
    b = new AskedBrain();
    await b.start(() => {
      b.page(PERSON, ['type: person'], 'Alice is a person.');
      for (const name of NAMES) {
        b.page(slugOf(name, 'origin'), ['type: note', ...(ORIGINS[name] ? ['visibility: private'] : [])], says(name, 'origin'));
        for (const what of MADE.slice(1)) b.page(slugOf(name, what), fieldsOf(name, what), says(name, what));
      }
    });
  }, 240_000);
  afterAll(() => b.end());

  test('it is private for as long as that page is, and no longer', async () => {
    await isRead(['again', 'closes'], MADE);
    await b.ok(['engine', 'move', '--to', b.dir]);
    await isRead(['again', 'closes'], MADE);

    await mark('again', true);
    await mark('closes', true);
    await isRead([], MADE);
    for (const name of NAMES) for (const what of NEW) await put(slugOf(name, what), fieldsOf(name, what), says(name, what));
    const all = [...MADE, ...NEW];
    await isRead([], all);
    // To him a page that is closed with another is one like any private page: he can't write over it, and isn't told more of it.
    const [marked, ...made] = (await b.answers('bob', all.map(what => ['put_page', { slug: slugOf('closes', what), content: b.textOf('x', ['type: note'], 'It is his.') }]))).map((a, i) => a.replace(/"id":\d+/, '').replaceAll(slugOf('closes', all[i]!), 'it'));
    expect(marked).toContain('That name can\'t be used in this source');
    expect(made).toEqual(made.map(() => marked!));
    await isRead([], all);
    await open('again');
    await open('opens');
    await isRead(['again', 'opens'], all);

    // A mere save opens no page in the old brain, so that one is private there again, and named.
    expect(await b.ok(['engine', 'back'])).toContain('desk/origins/opens: it is open there and private here');
    await isRead(['again'], all);
    // Its file in Git says what its owner said on the engine, and a full sync goes by the files.
    await b.sync('--full');
    await isRead(['again', 'opens'], all);
    // Nothing but the owner's own marks came back, so he opens and closes all of it with that one page here too.
    expect(await b.inOld(async engine => (await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE frontmatter->>'visibility' = 'private' ORDER BY slug")).map(p => p.slug))).toEqual(['origins/closes', 'origins/stays']);
    await mark('again', true);
    await mark('closes', false);
    await mark('stays', false);
    await isRead(['closes', 'opens', 'stays'], all);
  }, 900_000);
});
