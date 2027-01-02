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
const [MADE, NEW] = [['origin', 'event', 'digest', 'atom', 'concept'], ['newdigest', 'newatom', 'newevent']] as const;

const CONCEPT = ['type: concept', 'synthesized_by: gbrain', 'visibility: world'];
/** Shown to nobody but the owner in the old brain, also on a page that everybody reads. */
const HIDDEN = ['quillhiddenentry', 'quillhiddentake'];
/** The owner's own, whatever happens to the others. */
const OWN = ['quillgoesatom', 'quillgoesconcept', 'quillmine'];

/** Labels of the old brain that close only the page itself, so everybody reads what was made from it there. */
const LABELS = { access: 'access: confidential', secret: 'confidentiality: secret' };
const LABELLED = Object.keys(LABELS).flatMap(name => ['digest', 'atom'].map(what => [name, what] as const));

const slugOf = (name: string, what: string) => what.endsWith('event') ? `life/events/2026-05-01-${what}-${name}` : `${what}s/${name}`;
const word = (name: string, what: string) => `quill${name}${what}`;
const says = (name: string, what: string) => `The harbour ${name} says ${word(name, what)}. See [[${PERSON}]].`;
const wordsOf = (names: readonly string[], whats: readonly string[]) => names.flatMap(name => whats.map(what => word(name, what)));

describe.skipIf(!PROGRAM)('what was made from a page that is marked private or opened, over to the Rust engine and back', () => {
  let b: AskedBrain;
  const fieldsOf = (name: string, what: string): string[] => {
    const origin = slugOf(name, 'origin');
    if (what.endsWith('event')) return ['type: event', 'captured_via: life-chronicle:gbrain', 'event:', '  when: 2026-05-01', `  what: ${name}`, '  kind: meeting', `  depth: ${origin}`];
    if (what === 'concept') return CONCEPT;
    return what.endsWith('digest') ? ['type: note', `derived_from: [${origin}]`] : ['type: atom', 'visibility: world', `source_slug: ${origin}`];
  };
  const originFields = (isPrivate: boolean) => ['type: note', `visibility: ${isPrivate ? 'private' : 'world'}`];
  const origin = (name: string, isPrivate: boolean) => b.page(slugOf(name, 'origin'), originFields(isPrivate), says(name, 'origin'));
  const hears = (member: string) => b.hears(member, wordsOf(NAMES, [...MADE, ...NEW]), [PERSON, ...NAMES.flatMap(name => [...MADE, ...NEW].map(what => slugOf(name, what)))], NAMES.map(name => `harbour ${name}`));
  const isRead = async (open: string[], whats: readonly string[]) => {
    const [member, owner] = [await hears('bob'), await hears('alice')];
    expect(await b.hears('bob', [...HIDDEN, ...OWN], ['atoms/goes', 'concepts/goes', ...['mine', ...NAMES].map(n => `digests/${n}`)], ['harbour'])).toEqual([]);
    expect({ member, owner }).toEqual({ member: wordsOf(NAMES.filter(n => open.includes(n)), whats), owner: wordsOf(NAMES, whats) });
  };
  /** The pages with older labels, and what was made from them. */
  const labelled = () => b.hears('bob', Object.keys(LABELS).flatMap(name => ['origin', 'digest', 'atom'].map(what => word(name, what))).concat('quillweb'), [...LABELLED.map(([name, what]) => slugOf(name, what)), 'digests/web'], Object.keys(LABELS).map(name => `harbour ${name}`));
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
      for (const [name, label] of Object.entries(LABELS)) b.page(slugOf(name, 'origin'), ['type: note', label], says(name, 'origin'));
      for (const [name, what] of LABELLED) b.page(slugOf(name, what), fieldsOf(name, what), `${says(name, what)} See [[notes/goes]].`);
      // One of its two origins is no page, and the owner writes something in the other one on the engine.
      b.page('digests/web', ['type: note', `derived_from: [${slugOf('access', 'origin')}, 'https://example.com/harbour']`], 'The harbour says quillweb.');
      b.page('notes/labelled', ['type: note', LABELS.access], 'The harbour says it.');
      b.page('digests/edited', ['type: note', 'derived_from: notes/labelled'], 'The harbour says quilledited.');
      b.page('notes/goes', ['type: note'], 'It is there.');
      b.page('atoms/goes', ['type: atom', 'visibility: private'], 'The harbour says quillgoesatom.');
      b.page('concepts/goes', CONCEPT, 'The harbour says quillgoesconcept.');
      b.page('atoms/parted', ['type: atom', 'visibility: world'], 'The harbour is there.');
      b.page('concepts/parted', CONCEPT, 'The harbour was there.');
      b.page('digests/mine', ['type: note', `derived_from: ${PERSON}`, 'visibility: private'], 'The harbour says quillmine.');
    });
    await b.inOld(async engine => {
      await engine.executeRaw("INSERT INTO links (from_page_id, to_page_id, link_type, link_source) SELECT c.id, a.id, 'synthesized_from', 'concept-provenance' FROM pages c JOIN pages a ON a.slug = replace(c.slug, 'concepts/', 'atoms/') WHERE c.type = 'concept'");
      await engine.executeRaw("INSERT INTO timeline_entries (page_id, date, source, summary, event_page_id) SELECT p.id, date '2026-06-01' + p.id, 'test', 'quillhiddenentry', a.id FROM pages p, pages a WHERE p.slug LIKE 'digests/%' AND a.slug = 'atoms/goes'");
      await engine.executeRaw("INSERT INTO takes (page_id, row_num, claim, kind, holder, weight) SELECT id, 1, 'quillhiddentake', 'take', 'alice', 0.5 FROM pages WHERE slug LIKE 'digests/%'");
      await engine.executeRaw("INSERT INTO facts (source_id, source_markdown_slug, entity_slug, fact, kind, visibility, source) SELECT source_id, slug, slug, 'quilllabelled ' || slug, 'fact', 'world', 'test' FROM pages WHERE slug IN ('digests/access', 'digests/secret')");
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('side', 'side')");
    });
  }, 240_000);
  afterAll(() => b.end());

  test('it is private for as long as that page is, and no longer', async () => {
    await isRead(['again', 'closes'], MADE);
    const before = await labelled();
    expect(before).toEqual([...LABELLED.map(([name, what]) => word(name, what)), 'quillweb']);
    await b.ok(['engine', 'move', '--to', b.dir]);
    await isRead(['again', 'closes'], MADE);
    expect(await labelled()).toEqual([]);
    // Those pages lose a link with it, but nothing of their own.
    await b.ok(['delete', 'notes/goes', '--source', 'desk', '--purge', '--force']);

    // What the concept was made from goes where nobody finds it from there. And its owner opens a page that he marked himself.
    for (const slug of ['atoms/goes', 'concepts/parted']) {
      const move = ['pages', 'move', slug, '--from', 'desk', '--to', 'side', '--json'], seen = JSON.parse(await b.ok(move)) as { hash: string };
      expect(await b.ok([...move, '--apply', '--expect', seen.hash])).toStartWith('{"status":"moved"');
    }
    await isRead(['again', 'closes'], MADE);

    await mark('again', true);
    await mark('closes', true);
    await isRead([], MADE);
    // A concept that is in another source than its atom gets no mark either.
    for (const isPrivate of [true, false]) await put('atoms/parted', ['type: atom', `visibility: ${isPrivate ? 'private' : 'world'}`], 'The harbour is there.');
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

    // A mere save opens no page in the old brain, so those that were marked there are private there again, and named.
    await put('digests/mine', ['type: note', `derived_from: ${PERSON}`, 'visibility: world'], 'The harbour says it.');
    await put('notes/labelled', ['type: note', LABELS.access], 'The harbour says more.');
    const told = await b.ok(['engine', 'back']);
    for (const slug of ['origins/opens', 'digests/mine']) expect(told).toContain(`desk/${slug}: it is open there and private here`);
    expect(await b.inOld(async engine => (await engine.executeRaw<{ n: string }>("SELECT ((SELECT count(*) FROM timeline_entries WHERE summary = 'quillhiddenentry') || ' ' || (SELECT count(*) FROM takes WHERE claim = 'quillhiddentake')) AS n"))[0]!.n)).toBe('9 9');
    await isRead(['again'], all);
    // The engine closed what was made from them, but the owner changed none of that, so it is as it was.
    expect(await labelled()).toEqual(before);
    expect(told).not.toContain('it is marked private now');
    expect(told).toContain('desk/notes/labelled: it was changed on the Rust engine, where it is marked private itself');
    expect(await b.inOld(async engine => (await engine.executeRaw<{ visibility: string }>("SELECT DISTINCT visibility FROM facts WHERE fact LIKE 'quilllabelled%'")))).toEqual([{ visibility: 'world' }]);
    // Its file in Git says what its owner said on the engine, and a full sync goes by the files.
    await b.sync('--full');
    await isRead(['again', 'opens'], all);
    // Nothing but the owner's own marks came back, and the one that he was told of, so he opens and closes all of it with that one page here too.
    expect(await b.inOld(async engine => (await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE frontmatter->>'visibility' = 'private' ORDER BY slug")).map(p => p.slug))).toEqual(['atoms/goes', 'concepts/goes', 'notes/labelled', 'origins/closes', 'origins/stays']);
    await mark('again', true);
    await mark('closes', false);
    await mark('stays', false);
    await isRead(['closes', 'opens', 'stays'], all);
  }, 1_800_000);
});
