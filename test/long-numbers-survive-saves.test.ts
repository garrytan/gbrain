/**
 * The ID of a post has 19 digits, and JavaScript keeps about 16. A page's long number comes back digit for digit from reading, tagging, saving,
 * syncing and its file, and a page that nobody changed isn't saved again.
 *
 * PGLite, and Postgres when DATABASE_URL is set (test/e2e/long-numbers-survive-saves-postgres.test.ts).
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import { dumpFrontmatterYaml, parseDataFrontmatter } from '../src/core/data-frontmatter.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { readJson, withDigitsOf } from '../src/core/exact-json.ts';
import { operations } from '../src/core/operations.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withFileDigits } from '../src/core/persistence/kept-frontmatter.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const POST = '1234567890123456789';
const THREAD = '-98765432109876543210';

test('only a whole number that JavaScript would change is read as text', () => {
  expect(readJson(`{"a": ${POST}, "b": [${THREAD}, {"c": 12345678901234567000}]}`)).toEqual({ a: POST, b: [THREAD, { c: 12345678901234567000 }] });
  expect(readJson('[9007199254740991, 9007199254740992, 9007199254740993]')).toEqual([9007199254740991, 9007199254740992, '9007199254740993']);
  // Rounded by an earlier gbrain, or a double as Postgres writes it: these are what JavaScript itself would write.
  for (const text of ['1234567890123456800', '1000000000000000000000', '100000000000000000000000', '-0', '1e30']) expect(readJson(`[${text}]`)).toEqual([Number(text)]);
  // SQL's averages have 20 digits, and code counts with them.
  expect(readJson('{"average": 2.33333333333333333333}')).toEqual({ average: 7 / 3 });
  const said = { quote: `he said "${POST}\\": ${POST}, [${POST}]`, [POST]: null, yes: true };
  expect(readJson(JSON.stringify(said))).toEqual(said);
  expect(parseDataFrontmatter(`---json\n{"post_id": ${POST}}\n---\nText`).data).toEqual({ post_id: POST });
});

test("a file's right digits replace rounded ones, and nothing else", () => {
  const file = (yaml: string) => `---\n${yaml}\n---\n\nText ${POST}.\n`;
  const rounded = String(Number(POST)), near = '1234567890123456788';
  const written = (own: string, page: string) => withFileDigits(own, file(page));
  expect(written(file(`post_id: ${POST}`), `title: 'A: b'\npost_id: ${rounded}\nlikes: 42`)).toBe(file(`title: 'A: b'\npost_id: '${POST}'\nlikes: 42`));
  expect(written(`---json\n{"post_id": ${POST}, "in": {"reply": ${POST}}}\n---\nText`, `post_id: ${rounded}\nin:\n  reply: '${rounded}'`)).toBe(file(`post_id: '${POST}'\nin:\n  reply: '${POST}'`));
  // A list that grew at the front still finds its number; two numbers that round alike stay apart by their place, and are left alone without it.
  expect(written(file(`threads:\n  - ${POST}`), `threads:\n  - 7\n  - ${rounded}`)).toBe(file(`threads:\n  - 7\n  - '${POST}'`));
  expect(written(file(`threads:\n  - ${POST}\n  - ${near}`), `threads:\n  - ${rounded}\n  - ${rounded}`)).toBe(file(`threads:\n  - '${POST}'\n  - '${near}'`));
  expect(written(file(`threads:\n  - ${POST}\n  - ${near}`), `threads:\n  - 1\n  - 2\n  - ${rounded}`)).toBe(file(`threads:\n  - 1\n  - 2\n  - ${rounded}`));
  // Another number, a removed one, and right digits over a rounded file are what the write says.
  for (const [own, page] of [[POST, `post_id: '${near}'`], [POST, 'post_id: 5'], [POST, 'title: A'], [rounded, `post_id: '${POST}'`], ['5', `post_id: ${rounded}`]] as const) expect(written(file(`post_id: ${own}`), page)).toBe(file(page));
});

test('a number that JavaScript keeps whole stays a number, whatever else changes', () => {
  const events = (done: boolean, post: unknown = POST) => ({ post, events: [1735689600000000, 1735689700000000, 1234567890123456800].map(at_us => ({ at_us, done })) });
  const edited = events(true, Number(POST));
  expect(withDigitsOf(events(false), edited)).toEqual(events(true));
  expect(withDigitsOf(events(false), events(true))).toEqual(events(true));
});

test('entries under names of their own keep every digit when another one is added or edited, and are not guessed when one is removed', () => {
  const number = (i: number) => String(89390100001234567801n + BigInt(i));
  for (const owned of [false, true]) {
    const all = Array.from({ length: 40 }, (_, i) => [`phone-${i}`, { iccid: number(i), seen: 'monday', ...(owned ? { owner: `p${i}` } : {}) }] as const);
    const rounded = all.map(([name, phone]) => [name, { ...phone, iccid: Number(phone.iccid) }] as const), file = { title: 'Phones', devices: Object.fromEntries(all) };
    const added = ['phone-40', { iccid: number(40), seen: 'monday' }] as const, seen = <T extends readonly (readonly [string, object])[]>(phones: T) => phones.map(([name, phone], i) => [name, i === 3 ? { ...phone, seen: 'tuesday' } : phone] as const);
    for (const [name, page, saved] of [
      ['added', [...rounded, added], [...all, added]],
      ['removed', rounded.slice(1), rounded.slice(1)],
      ['edited', seen(rounded), seen(all)],
      ['edited, and another one added', [...seen(rounded), added], [...seen(all), added]],
    ] as const) expect(withDigitsOf<unknown>(file, { title: 'Phones', devices: Object.fromEntries(page) }), `${name}, owned ${owned}`).toEqual({ title: 'Phones', devices: Object.fromEntries(saved) });
    if (owned) expect(withDigitsOf<unknown>({ cards: all.map(([, card]) => card) }, { cards: [...seen(rounded), added].map(([, card]) => card) })).toEqual({ cards: [...seen(all), added].map(([, card]) => card) });
  }
  const [A, B] = [number(0), number(1)], people = { people: { a: { id: A, by: 'x' }, b: { id: B, by: 'y' } } };
  for (const page of [{ people: { a: { id: Number(B), by: 'y' } } }, { people: { a: { id: Number(B), by: 'y' }, b: { id: Number(B), by: 'y' } } }]) expect(withDigitsOf<typeof page>(people, page).people.a).toEqual(page.people.a);
});

// What the file has, what the page says after the change (rounded here as an older gbrain left it in the database), and whether the change says for certain which number is which, and the numbers sent with all their digits.
const SIM = (i: number) => String(89390100001234567801n + BigInt(i));
const sims = (...of: number[]) => Object.fromEntries(of.map(i => [`phone-${i}`, SIM(i)])), cards = (provider: string, ...of: number[]) => ({ provider, cards: of.map(SIM) });
const phone = (i: number, seen = 'monday', more = {}) => ({ iccid: SIM(i), seen, ...more }), owned = (i: number, seen?: string) => phone(i, seen, { owner: `p${i}` });
const CHANGES: Array<[name: string, file: Record<string, unknown>, page: Record<string, unknown>, certain: boolean, sentWhole?: string[]]> = [
  ['a number added under a name', { sims: sims(1, 2, 3, 4, 5, 6) }, { sims: sims(1, 2, 3, 4, 5, 6, 7) }, true],
  ['a number under a name removed', { sims: sims(1, 2, 3, 4, 5, 6) }, { sims: sims(1, 2, 4, 5, 6) }, false],
  ['the spare number made the main one', { phone: { main: SIM(1), spare: SIM(2) } }, { phone: { main: SIM(2) } }, false],
  ['the same at the top of the page', { main: SIM(1), spare: SIM(2) }, { main: SIM(2) }, false],
  ['the number of an entry that left given to another one', { phones: { a: phone(1), b: phone(2), c: phone(3) } }, { phones: { b: phone(1), c: phone(3) } }, false],
  ['a name removed beside an entry of a list, and the whole number under another name', { spare: SIM(3), list: [{ owner: 'x', id: SIM(2) }] }, { retired: SIM(2), list: [{ owner: 'x', id: SIM(3) }] }, false, [SIM(2)]],
  ['the same with the whole number in a new entry', { spare: SIM(3), list: [{ owner: 'x', id: SIM(2) }] }, { list: [{ owner: 'x', id: SIM(3) }, { owner: 'z', id: SIM(2) }] }, false, [SIM(2)]],
  ['another post in the same field', { pinned: { id: SIM(1), text: 'a' }, posts: [{ id: SIM(2), text: 'b', likes: 2 }] }, { pinned: { id: SIM(2), text: 'b' }, posts: [{ id: SIM(2), text: 'b', likes: 2 }] }, false],
  ['an entry that went to another list', { open: [owned(1)], done: [owned(2)] }, { open: [], done: [owned(2), owned(1)] }, false],
  ['a name removed whose number is unlike the others', { sims: sims(1, 2, 3), other: '2234567890123456789' }, { sims: sims(1, 2, 3) }, true],
  ['a number added beside another page field with the same names', { sims: sims(1, 2), spare: { 'phone-1': SIM(8), 'phone-2': SIM(9) } }, { sims: sims(1, 2, 7), spare: { 'phone-1': SIM(8), 'phone-2': SIM(9) } }, true],
  ['a card added to a list beside a plain field', { office: cards('x', 1, 2, 3, 4, 5, 6) }, { office: cards('x', 1, 2, 3, 4, 5, 6, 7) }, true],
  ['a card added in one of two offices', { offices: { rome: cards('x', 1, 2), oslo: cards('y', 3, 4) } }, { offices: { rome: cards('x', 1, 2, 7), oslo: cards('y', 3, 4) } }, true],
  ['a card added in one of two offices in a list', { offices: [cards('x', 1, 2), cards('y', 3, 4)] }, { offices: [cards('x', 1, 2, 7), cards('y', 3, 4)] }, true],
  ['a field added to an entry', { phones: { a: phone(1), b: phone(2) } }, { phones: { a: phone(1, 'monday', { lost: true }), b: phone(2) } }, true],
  ['two entries edited in one save', { phones: { a: phone(1), b: phone(2), c: phone(3) } }, { phones: { a: phone(1, 'friday'), b: phone(2, 'friday'), c: phone(3) } }, true],
  ['two entries edited, one to what the other was', { phones: { a: owned(1), b: owned(2, 'friday'), c: owned(3) } }, { phones: { a: owned(1, 'friday'), b: owned(2, 'sunday'), c: owned(3) } }, true],
  ['two entries of a list edited in one save', { phones: [owned(1), owned(2), owned(3), owned(4)] }, { phones: [owned(1, 'friday'), owned(2), owned(3, 'friday'), owned(4)] }, true],
  ['two entries of a list edited and one added', { phones: [owned(1), owned(2), owned(3)] }, { phones: [owned(1, 'friday'), owned(2), owned(3, 'friday'), owned(7)] }, true],
  ['one of two alike numbers taken out of a list', { sims: [SIM(1), SIM(2)] }, { sims: [SIM(2)] }, false],
  ['two entries of a list that look the same edited', { phones: [phone(1), phone(2), phone(3)] }, { phones: [phone(1), phone(2, 'friday'), phone(3)] }, false],
  ['the first office removed, the next one edited and a new one put behind', { offices: [{ cards: [SIM(1), 5] }, { cards: [SIM(2), 6] }] }, { offices: [{ cards: [SIM(2), 6, 7] }, { cards: [8] }] }, false],
  ['a number that moved to the field beside it', { current: SIM(1), previous: SIM(2) }, { current: SIM(7), previous: SIM(1) }, false],
  ['the same inside a field', { line: { current: SIM(1), previous: SIM(2) } }, { line: { current: null, previous: SIM(1) } }, false],
  ['the same with entries', { line: { current: { id: SIM(1) }, previous: { id: SIM(2) } } }, { line: { current: { id: SIM(7) }, previous: { id: SIM(1) } } }, false],
  ['another post in the same field, and an edit to the one it was', { pinned: { id: SIM(1), text: 'a', likes: 0 }, posts: [{ id: SIM(2), text: 'b', likes: 1 }] }, { pinned: { id: SIM(2), text: 'b', likes: 0 }, posts: [{ id: SIM(2), text: 'b', likes: 0 }] }, false],
  ['the same with an entry that got a field', { line: { current: { id: SIM(1) }, previous: { id: SIM(2) } } }, { line: { current: { id: SIM(7) }, previous: { id: SIM(1), retired: true } } }, false],
  ['a new number in one entry, and its old one in another', { phones: { a: { id: SIM(1), x: 1, y: 1 }, b: { id: SIM(2), x: 2, y: 2 } } }, { phones: { a: { id: SIM(2), x: 1, y: 2 }, b: { id: SIM(7), x: 9, y: 9 } } }, false],
  ['a new card in one office of a list, and its old one in another', { offices: [cards('x', 1, 2), cards('y', 3)] }, { offices: [cards('x', 1, 7), cards('y', 2)] }, false],
  ['the next of a row taken out of it', { current: SIM(1), next: [SIM(2)] }, { current: SIM(2), next: [] }, false],
  ['one of two taken out of a list, and both are elsewhere too', { a: SIM(1), b: SIM(2), ids: [SIM(1), SIM(2)] }, { a: SIM(1), b: SIM(2), ids: [SIM(2)] }, false],
  ['an office removed, and the number of another one given to an entry of another list', { offices: [{ provider: 'x', id: SIM(1) }, { provider: 'z' }], active: [{ owner: 'a', id: SIM(2) }] }, { offices: [{ provider: 'x', id: SIM(7) }], active: [{ owner: 'a', id: SIM(1) }] }, false],
  ['the spare one of a list given to an entry of another list', { next: [{ tag: 'spare', id: SIM(2) }], active: [{ owner: 'a', id: SIM(1) }] }, { next: [], active: [{ owner: 'a', id: SIM(2) }] }, false],
  ['two entries that changed places, and an edit to one', { offices: { a: cards('x', 1, 2), b: cards('y', 3, 4) } }, { offices: { a: { ...cards('y', 3, 4), note: 'moved' }, b: cards('x', 1, 2) } }, false],
];
/** As an older gbrain left it in the database, except for a number that only the change brings. */
const roundedOf = (file: unknown, page: unknown, whole: string[] = []): any => JSON.parse(JSON.stringify(page), (_key, item) => typeof item === 'string' && /^\d{16,}$/.test(item) && JSON.stringify(file).includes(item) && !whole.includes(item) ? Number(item) : item);

for (const [name, file, page, certain, whole] of CHANGES) test(`${name}: ${certain ? 'every number stays whole' : 'no number is guessed, and the save can tell'}`, () => {
  const changed = withDigitsOf<unknown>(file, roundedOf(file, page, whole));
  if (certain) expect(changed).toEqual(page);
  else {
    const numbers = (value: unknown): unknown[] => typeof value === 'object' && value !== null ? Object.values(value).flatMap(numbers) : [value];
    const right = numbers(page);
    numbers(changed).forEach((number, i) => expect([right[i], Number(right[i])]).toContain(number as never));
    expect(numbers(changed)).not.toEqual(right);
  }
  for (const [value, whole] of [[changed, certain], [page, true]] as const) expect(withDigitsOf<unknown>(file, value, () => undefined) === value).toBe(whole);
});

test('a number that comes whole into a list does not hide the one that left it', () => {
  for (const came of [SIM(3), SIM(2)]) {
    const page = { primary: Number(SIM(3)), cards: [SIM(7), SIM(2), came] };
    expect(withDigitsOf<unknown>({ primary: came, cards: [SIM(1), SIM(2)] }, page)).toEqual(page);
  }
});

test('a field may have the name of something every object can do', () => {
  const page = (note: string, one: unknown, two: unknown) => ({ toString: 'x', valueOf: 'y', note, ids: [one, two], of: { toString: 'x', id: one } });
  expect(withDigitsOf<unknown>(page('old', SIM(1), SIM(2)), page('new', Number(SIM(1)), Number(SIM(2))))).toEqual(page('new', SIM(1), SIM(2)));
  const moved = { id: { toString: 'x' }, ids: [Number(SIM(2))] };
  expect(withDigitsOf<unknown>({ id: SIM(1), ids: [SIM(2)] }, moved)).toEqual({ id: { toString: 'x' }, ids: [Number(SIM(2))] });
});

test('an edit on a page with many alike numbers is quick', () => {
  const page = (seen: string) => ({ devices: Object.fromEntries(Array.from({ length: 1500 }, (_, i) =>
    [`phone-${i}`, { iccid: String(89390100001234560000n + BigInt(i)), team: `team ${i % 7}`, seen: i ? 'monday' : seen }])) });
  const edited = page('tuesday'), cards = (exact: boolean) => ({ cards: [...Object.values(page('monday').devices).map((card, i) => ({ ...card, iccid: exact ? card.iccid : Number(card.iccid), owner: i })), { iccid: 5 }] });
  const start = performance.now();
  expect(withDigitsOf(page('monday'), edited)).toBe(edited);
  expect(withDigitsOf<unknown>(cards(true), cards(false))).toEqual(cards(true));
  expect(performance.now() - start).toBeLessThan(2000);
});

test('an edit to every one of many alike entries keeps their numbers and is quick', () => {
  const page = (seen: string, exact: boolean) => ({ cards: Array.from({ length: 1000 }, (_, i) => ({ iccid: exact ? SIM(i) : Number(SIM(i)), seen, owner: `p${i}` })) });
  const [file, edited] = [page('monday', true), page('tuesday', false)], start = performance.now(), changed = withDigitsOf<unknown>(file, edited);
  expect(performance.now() - start).toBeLessThan(5000);
  expect(changed).toEqual(page('tuesday', true));
});

test('when two numbers of the file fit, a changed list keeps the rounded one', () => {
  const A = POST, B = '1234567890123456788', R = Number(POST), C = '2234567890123456789', near = (digits: string) => String(BigInt(digits) - 1n);
  const both = { posts: [{ id: A, text: 'a', likes: 1 }, { id: B, text: 'b', likes: 2 }] };
  const post = (id: unknown, text: string, likes: number) => ({ likes, text, id });
  for (const [name, file, page, saved] of [
    ['one of two removed', { ids: [A, B] }, { ids: [R] }, { ids: [R] }],
    ['one of three removed', { ids: [A, B, C] }, { ids: [R, Number(C)] }, { ids: [R, C] }],
    ['one added in front of two', { ids: [A, B] }, { ids: [42, R, R] }, { ids: [42, A, B] }],
    ['one added behind two', { ids: [A, B] }, { ids: [R, R, 42] }, { ids: [A, B, 42] }],
    ['the whole second number moved in front', { ids: [A, B] }, { ids: [B, R] }, { ids: [B, R] }],
    ['a number of the file that ends in zeros is one that fits', { ids: [String(R), A] }, { ids: [R] }, { ids: [R] }],
    ['the same number twice in the file', { ids: [A, A] }, { ids: [R] }, { ids: [A] }],
    ['two posts in another order with new likes', both, { posts: [post(R, 'b', 9), post(R, 'a', 8)] }, { posts: [post(R, 'b', 9), post(R, 'a', 8)] }],
    ['two posts in another order', both, { posts: [post(R, 'b', 2), post(R, 'a', 1)] }, { posts: [post(R, 'b', 2), post(R, 'a', 1)] }],
    ['the same posts with their fields in another order', both, { posts: [post(R, 'a', 1), post(R, 'b', 2)] }, { posts: [post(A, 'a', 1), post(B, 'b', 2)] }],
    ['two posts with whole numbers in another order', { posts: [{ id: A, by: C }, { id: B, by: near(C) }] }, { posts: [{ id: B, by: Number(C) }, { id: A, by: Number(C) }] }, { posts: [{ id: B, by: Number(C) }, { id: A, by: Number(C) }] }],
    ['a number in the place of a text', { posts: [{ id: A, n: 1 }, { id: B, n: '1' }] }, { posts: [{ id: R, n: '1' }, { id: R, n: 1 }] }, { posts: [{ id: R, n: '1' }, { id: R, n: 1 }] }],
    ['a mark that moved', { posts: [{ id: A, done: true }, { id: B, done: false }] }, { posts: [{ id: R, done: false }, { id: R, done: true }] }, { posts: [{ id: R, done: false }, { id: R, done: true }] }],
    ['a number of 16 digits that JavaScript keeps', { at: 1700000000000000, all: [1700000000000000, 1] }, { at: 1700000000000000, all: [1700000000000000] }, { at: 1700000000000000, all: [1700000000000000] }],
    ['one of two posts removed, or the other one after an edit', both, { posts: [post(R, 'b', 2)] }, { posts: [post(R, 'b', 2)] }],
    ['a post edited into the words of the other', both, { posts: [post(R, 'a', 1), post(R, 'a', 1)] }, { posts: [post(R, 'a', 1), post(R, 'a', 1)] }],
    ['the same in a list in each', { posts: [{ n: 1, replies: [A] }, { n: 2, replies: [B] }] }, { posts: [{ n: 1, replies: [R] }, { n: 1, replies: [R] }] }, { posts: [{ n: 1, replies: [R] }, { n: 1, replies: [R] }] }],
    ['a third post that changed beside two', { posts: [{ id: A, by: C }, { id: B, by: C }, { id: '42', likes: 1 }] }, { posts: [{ id: R, by: Number(C) }, { id: R, by: Number(C) }, { id: '42', likes: 2 }] }, { posts: [{ id: A, by: C }, { id: B, by: C }, { id: '42', likes: 2 }] }],
    ['new likes of one of two posts', both, { posts: [post(R, 'a', 10), post(R, 'b', 2)] }, { posts: [post(A, 'a', 10), post(B, 'b', 2)] }],
    ['likes and replies of one of two posts', { posts: [{ id: A, likes: 1, replies: 3 }, { id: B, likes: 2, replies: 4 }] }, { posts: [{ id: R, likes: 10, replies: 5 }, { id: R, likes: 2, replies: 4 }] }, { posts: [{ id: A, likes: 10, replies: 5 }, { id: B, likes: 2, replies: 4 }] }],
    ['one of two posts that gets as many likes as the other', { posts: [{ id: A, likes: 1, replies: 3 }, { id: B, likes: 2, replies: 4 }] }, { posts: [{ id: R, likes: 2, replies: 3 }, { id: R, likes: 2, replies: 4 }] }, { posts: [{ id: A, likes: 2, replies: 3 }, { id: B, likes: 2, replies: 4 }] }],
    ['new likes of both posts', both, { posts: [post(R, 'a', 10), post(R, 'b', 20)] }, { posts: [post(A, 'a', 10), post(B, 'b', 20)] }],
    ['a new post behind two', both, { posts: [post(R, 'a', 1), post(R, 'b', 2), post('7', 'c', 3)] }, { posts: [post(A, 'a', 1), post(B, 'b', 2), post('7', 'c', 3)] }],
    ['new likes of one of two posts and a reply behind them', both, { posts: [post(R, 'a', 10), post(R, 'b', 2), post('7', 'c', 3)] }, { posts: [post(A, 'a', 10), post(B, 'b', 2), post('7', 'c', 3)] }],
    ['new likes of one of two posts and of a third', { posts: [...both.posts, { id: C, text: 'c', likes: 5 }] }, { posts: [post(R, 'a', 1), post(R, 'b', 20), post(Number(C), 'c', 6)] }, { posts: [post(A, 'a', 1), post(B, 'b', 20), post(C, 'c', 6)] }],
    ['the next number of a row', { ids: [A, B] }, { ids: [R, R, near(B)] }, { ids: [A, B, near(B)] }],
    ['the next number of a row in the place of one', { ids: [A, B] }, { ids: [R, near(B)] }, { ids: [R, near(B)] }],
    ['the next post with the same words', { cards: [{ id: A, state: 'new' }, { id: B, state: 'new' }] }, { cards: [{ id: near(B), state: 'new' }, { id: R, state: 'new' }, { id: R, state: 'new' }] }, { cards: [{ id: near(B), state: 'new' }, { id: A, state: 'new' }, { id: B, state: 'new' }] }],
    ['likes that changed places, and a new post', both, { posts: [post('7', 'c', 3), { id: R, likes: 2 }, { id: R, likes: 1 }] }, { posts: [post('7', 'c', 3), { id: R, likes: 2 }, { id: R, likes: 1 }] }],
    ['one of two taken out and a new one put behind', { ids: [A, B] }, { ids: [R, C] }, { ids: [R, C] }],
    ['a post that got done and went to the end', { posts: [{ id: A, done: false }, { id: B, done: false }] }, { posts: [{ id: R, done: false }, { id: R, done: true }] }, { posts: [{ id: R, done: false }, { id: R, done: true }] }],
    ['a post that got done and went behind another done one', { posts: [{ id: A, done: false }, { id: B, done: true }] }, { posts: [{ id: R, done: true }, { id: R, done: true }] }, { posts: [{ id: R, done: true }, { id: R, done: true }] }],
    ['an item between two alike ones that moved', { ids: [A, 5, B] }, { ids: [5, R, R] }, { ids: [5, R, R] }],
    ['one edit deep in a list of lists', { days: [{ day: 1, posts: both.posts }, { day: 2, posts: [{ id: C, likes: 1 }] }] }, { days: [{ day: 1, posts: [post(R, 'a', 1), post(R, 'b', 3)] }, { day: 2, posts: [{ id: Number(C), likes: 1 }] }] }, { days: [{ day: 1, posts: [post(A, 'a', 1), post(B, 'b', 3)] }, { day: 2, posts: [{ id: C, likes: 1 }] }] }],
    ['a changed post whose number nobody shares', { posts: [{ id: A, likes: 1 }, { id: C, likes: 2 }] }, { posts: [{ id: 7 }, { id: R, likes: 5 }, { id: Number(C), likes: 6 }] }, { posts: [{ id: 7 }, { id: A, likes: 5 }, { id: C, likes: 6 }] }],
    ['lists in two changed posts', { posts: [{ n: 1, replies: [A] }, { n: 2, replies: [B] }] }, { posts: [{ n: 3, replies: [R] }] }, { posts: [{ n: 3, replies: [R] }] }],
    ['a post that went to another list', { open: [post(A, 'a', 1)], done: [post(B, 'b', 2)] }, { open: [], done: [post(R, 'b', 2), post(R, 'a', 1)] }, { open: [], done: [post(R, 'b', 2), post(R, 'a', 1)] }],
    ['another post in the same field', { pinned: { id: A, text: 'a' }, ...{ posts: [post(B, 'b', 2)] } }, { pinned: { id: R, text: 'b' }, posts: [post(R, 'b', 2)] }, { pinned: { id: R, text: 'b' }, posts: [post(R, 'b', 2)] }],
    ['the number of a field put in a list', { featured: A, posts: [B] }, { featured: null, posts: [R, R] }, { featured: null, posts: [R, R] }],
    ['a post copied from another day', { days: [{ day: 1, posts: [post(A, 'a', 1)] }, { day: 2, posts: [post(B, 'b', 2)] }] }, { days: [{ day: 1, posts: [post(R, 'b', 2)] }, { day: 2, posts: [post(R, 'b', 2)] }] }, { days: [{ day: 1, posts: [post(R, 'b', 2)] }, { day: 2, posts: [post(R, 'b', 2)] }] }],
    ['a post in the place of another, with its whole number', { posts: [{ id: A, by: C, text: 'a' }, { id: B, by: near(C), text: 'b' }] }, { posts: [{ id: B, by: Number(C), text: 'b edited' }, { id: R, by: Number(C), text: 'b' }] }, { posts: [{ id: B, by: Number(C), text: 'b edited' }, { id: R, by: Number(C), text: 'b' }] }],
    ['another post in the place of one', { posts: [{ id: C, by: A, text: 'a' }, { id: '2222222222222222222', by: B, text: 'b' }] }, { posts: [{ id: '3333333333333333333', by: R, text: 'c' }, { id: '2222222222222222222', by: R, text: 'b' }] }, { posts: [{ id: '3333333333333333333', by: R, text: 'c' }, { id: '2222222222222222222', by: R, text: 'b' }] }],
    ['a copied post whose 22-digit number is whole in the file', { posts: [{ id: A, tx: '1111111111111111111111' }, { id: B, tx: '2222222222222222222222' }] }, { posts: [{ id: R, tx: 2222222222222222222222 }, { id: R, tx: 2222222222222222222222 }] }, { posts: [{ id: R, tx: '2222222222222222222222' }, { id: R, tx: '2222222222222222222222' }] }],
    ['a field beside a changed list', { featured: A, ids: [B] }, { featured: R, ids: [R, 42] }, { featured: A, ids: [B, 42] }],
    ['another number in the same field', { post_id: A }, { post_id: 5 }, { post_id: 5 }],
    ['a 1 beside a code padded with zeros', { material: '000000000000000001', stock: 5, lines: [{ qty: 2 }] }, { material: '000000000000000001', stock: 1, priority: 1, lines: [{ qty: 2 }, { qty: 1 }] }, { material: '000000000000000001', stock: 1, priority: 1, lines: [{ qty: 2 }, { qty: 1 }] }],
    ['a rounded number that the file has rounded too', { post_id: String(R), ids: [String(R), 7] }, { post_id: R, ids: [R, 7] }, { post_id: String(R), ids: [String(R), 7] }],
  ] as const) expect(withDigitsOf(file, page) as unknown, name).toEqual(saved);
});

const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { encoding: 'utf8' }).trim();

for (const backend of testBackends()) {
  describe(`a page's long numbers (${backend})`, () => {
    let engine: BrainEngine, close: () => Promise<void>, home: string, checkout: string;

    beforeAll(async () => {
      home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-long-numbers-')));
      checkout = join(home, 'checkout');
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      mkdirSync(join(checkout, 'posts'), { recursive: true });
      for (const name of ['one', 'two', 'three']) writeFileSync(join(checkout, `posts/${name}.md`), `---\ntitle: Post ${name}\ntype: note\npost_id: ${POST}\nthreads:\n  - ${THREAD}\nlikes: 42\n---\n\nA post, ${name}.\n`);
      git(checkout, 'init', '-q');
      git(checkout, 'add', '-A');
      git(checkout, 'commit', '-qm', 'posts');
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ('posts', 'posts', $1)`, [checkout]);
      await sync();
      // Postgres writes a source's files only through its owner.
      await withEnv({ GBRAIN_HOME: home }, () => claimWorktree(engine, 'posts', checkout));
      await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
    }, 120_000);
    afterAll(async () => { await disposePersistenceConsumer(engine); await close?.(); rmSync(home, { recursive: true, force: true }); });

    const sync = (more: Record<string, unknown> = {}) => withEnv({ GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home }, () =>
      performSync(engine, { repoPath: checkout, sourceId: 'posts', noPull: true, noEmbed: true, noExtract: true, concurrency: 1, ...more } as never));
    const call = (name: string, params: Record<string, unknown>, remote = false) => withEnv({ GBRAIN_HOME: home }, () => operations.find(op => op.name === name)!.handler(
      { engine, config: { engine: backend, embedding_disabled: true }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote, sourceId: 'posts' } as never, params)) as Promise<any>;
    /** What another program, or an earlier gbrain, wrote into the database: numbers. */
    const store = (fields: string, slug = '%') => engine.transaction(async tx => {
      await tx.executeRaw('SET LOCAL session_replication_role = replica');
      await tx.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '${fields}'::jsonb WHERE source_id = 'posts' AND slug LIKE $1`, [slug]);
    });
    const asNumbers = (post = POST, thread = THREAD) => store(`{"post_id": ${post}, "threads": [${thread}], "likes": 42}`);
    const inFile = (name: string) => parseDataFrontmatter(readFileSync(join(checkout, `posts/${name}.md`), 'utf8')).data;
    const stored = async (slug: string) => (await engine.executeRaw<{ post: string; threads: string; likes: string }>(
      `SELECT frontmatter->>'post_id' AS post, frontmatter->'threads'->>0 AS threads, frontmatter->>'likes' AS likes FROM pages WHERE source_id = 'posts' AND slug = $1`, [slug]))[0];
    const exact = { post: POST, threads: THREAD, likes: '42' };
    const state = () => engine.executeRaw(`SELECT slug, content_hash, knowledge_revision::text AS revision, updated_at::text AS updated, (SELECT count(*)::int FROM page_versions v WHERE v.page_id = p.id) AS versions
      FROM pages p WHERE source_id = 'posts' ORDER BY slug`);

    test('a sync of files that nobody changed saves no page and writes no commit', async () => {
      await asNumbers();
      const before = await state();
      expect(before).toHaveLength(3);
      const head = git(checkout, 'rev-parse', 'HEAD');
      await sync();
      await sync({ full: true });
      expect(await state()).toEqual(before);
      expect(await stored('posts/one')).toEqual(exact);
      expect([git(checkout, 'rev-parse', 'HEAD'), git(checkout, 'status', '--porcelain')]).toEqual([head, '']);
    });

    test('reading, a tag and a save keep every digit', async () => {
      await asNumbers();
      expect((await call('get_page', { slug: 'posts/one' })).frontmatter).toMatchObject({ post_id: POST, threads: [THREAD], likes: 42 });
      await call('add_tag', { slug: 'posts/one', tag: 'kept' });
      expect(await stored('posts/one')).toEqual(exact);

      await save('two');
      expect(await stored('posts/two')).toEqual(exact);
      expect(inFile('two')).toMatchObject({ post_id: POST, threads: [THREAD], likes: 42 });
    });

    const save = async (name: string) => {
      const { content, revision } = await call('get_page', { slug: `posts/${name}`, include_content: true });
      await call('put_page', { slug: `posts/${name}`, content: `${content}\nOne more line.\n`, expected_revision: revision });
    };

    test('a page whose number is rounded in its file too takes a tag and a save', async () => {
      const whole = String(Number(POST)), path = join(checkout, 'posts/whole.md');
      writeFileSync(path, `---\ntitle: Post whole\ntype: note\npost_id: ${whole}\nthreads:\n  - "${whole}"\nlikes: 42\n---\n\nA post, whole.\n`);
      git(checkout, 'add', '-A');
      git(checkout, 'commit', '-qm', 'whole');
      await sync();
      await store(`{"post_id": ${whole}, "threads": [${whole}]}`, 'posts/whole');
      await call('add_tag', { slug: 'posts/whole', tag: 'kept' });
      await store(`{"post_id": ${whole}, "threads": [${whole}]}`, 'posts/whole');
      await save('whole');
      expect(inFile('whole')).toMatchObject({ post_id: whole, threads: [whole], likes: 42 });
      expect(readFileSync(path, 'utf8')).toContain('One more line.');
      rmSync(path);
      git(checkout, 'add', '-A');
      git(checkout, 'commit', '-qm', 'without it');
      await sync();
    });

    test('a number an earlier gbrain rounded in the database never replaces the right one in the file', async () => {
      await asNumbers(String(Number(POST)), String(Number(THREAD)));
      await call('add_tag', { slug: 'posts/one', tag: 'rounded' });
      await save('two');
      await sync({ full: true });
      for (const name of ['one', 'two', 'three']) expect(inFile(name)).toMatchObject({ post_id: POST, threads: [THREAD], likes: 42 });
      expect(readFileSync(join(checkout, 'posts/two.md'), 'utf8')).toContain('One more line.\n\nOne more line.');
    });

    test('a save that takes one of two alike numbers out of a list stops, and goes through with the whole number', async () => {
      const near = '1234567890123456788', path = join(checkout, 'posts/two.md');
      const { content } = await call('get_page', { slug: 'posts/two', include_content: true });
      const threads = (...numbers: string[]) => content.replace(/post_id: .*/, `post_id: '${POST}'`).replace(/threads:\n(?:\s+- .*\n)+/, `threads:\n${numbers.map(number => `  - '${number}'\n`).join('')}`);
      await call('put_page', { slug: 'posts/two', content: threads(POST, near), force: true });
      expect(inFile('two').threads).toEqual([POST, near]);
      await store(`{"threads": [${Number(POST)}, ${Number(near)}]}`, 'posts/two');
      for (const remote of [false, true]) {
        const page = await call('get_page', { slug: 'posts/two', include_content: true });
        const list = /threads:\n((?:\s+- .*\n)+)/.exec(page.content)![1]!, before = [readFileSync(path, 'utf8'), await state(), git(checkout, 'rev-parse', 'HEAD')];
        const error = await call('put_page', { slug: 'posts/two', content: page.content.replace(list, list.split(/(?<=\n)/).slice(1).join('')), expected_revision: page.revision }, remote).then(() => null, error => error);
        expect(error?.code).toBe('invalid_params');
        for (const part of ['posts/two', 'gbrain repair long-numbers', 'whole numbers in quotes']) expect(error.message).toContain(part);
        // A caller that may write but not read learns no number.
        expect(JSON.stringify([error.message, error.suggestion, error.detail])).not.toMatch(/1234567890|9876543210/);
        expect([readFileSync(path, 'utf8'), await state(), git(checkout, 'rev-parse', 'HEAD')]).toEqual(before);
      }
      const { revision } = await call('get_page', { slug: 'posts/two' });
      await call('put_page', { slug: 'posts/two', content: threads(near), expected_revision: revision }, true);
      expect(inFile('two')).toMatchObject({ post_id: POST, threads: [near] });
      expect((await stored('posts/two'))!.threads).toBe(near);
    });

    test('a save whose change is certain keeps every number of the file, and one that is not stops', async () => {
      for (const [name, file, page, certain, whole] of CHANGES) {
        const text = (fields: unknown) => `---\n${dumpFrontmatterYaml({ title: 'Sims', type: 'note', ...fields as object })}---\n\nSims.\n`;
        await call('put_page', { slug: 'posts/sims', content: text(file), force: true });
        expect(inFile('sims'), name).toMatchObject(file);
        await store(JSON.stringify(roundedOf(file, file)), 'posts/sims');
        const { revision } = await call('get_page', { slug: 'posts/sims' });
        const save = (content: string) => call('put_page', { slug: 'posts/sims', content, expected_revision: revision }, true).then(() => 'saved', error => error.code);
        expect(await save(text(roundedOf(file, page, whole))), name).toBe(certain ? 'saved' : 'invalid_params');
        if (!certain) {
          expect(inFile('sims'), name).toMatchObject(file);
          expect(await save(text(page)), name).toBe('saved');
          // Where the database has them whole, nothing stops.
          await call('put_page', { slug: 'posts/sims', content: text(file), force: true });
          expect(await call('put_page', { slug: 'posts/sims', content: text(page), expected_revision: (await call('get_page', { slug: 'posts/sims' })).revision }, true).then(() => 'saved', error => error.code), name).toBe('saved');
        }
        expect(inFile('sims'), name).toMatchObject(page);
      }
      await call('delete_page', { slug: 'posts/sims', force: true });
    }, 120_000);

    test('a round number that the file has beside the one it stands for can be kept alone', async () => {
      const round = String(Number(POST)), text = (...ids: unknown[]) => `---\ntitle: Round\ntype: note\nids:\n${ids.map(id => `  - ${id}\n`).join('')}---\n\nRound.\n`;
      await call('put_page', { slug: 'posts/round', content: text(round, `'${POST}'`), force: true });
      await store(`{"ids": [${round}, ${round}]}`, 'posts/round');
      const save = async (content: string) => call('put_page', { slug: 'posts/round', content, expected_revision: (await call('get_page', { slug: 'posts/round' })).revision });
      const error = await save(text(round)).then(() => null, error => error);
      expect(error?.code).toBe('invalid_params');
      await save(text(round, `'${POST}'`));
      await save(text(round));
      expect((inFile('round').ids as unknown[]).map(String)).toEqual([round]);
      // As gbrain repair long-numbers leaves it: the round number is still a number, and the other one is whole.
      await call('put_page', { slug: 'posts/round', content: text(`'${round}'`, `'${POST}'`), force: true });
      await store(`{"ids": [${round}, "${POST}"]}`, 'posts/round');
      await save(text(`'${round}'`));
      expect((inFile('round').ids as unknown[]).map(String)).toEqual([round]);
      await call('delete_page', { slug: 'posts/round', force: true });
      // A long number as the title is no field of the row, so taking it out is no reason to stop.
      const titled = (title: string) => `---\ntitle: ${title}\ntype: note\nmain: '${round}'\n---\n\nRound.\n`;
      await call('put_page', { slug: 'posts/round', content: titled(`'${POST}'`), force: true });
      await save(titled('New'));
      expect(inFile('round')).toMatchObject({ title: 'New', main: round });
      await call('delete_page', { slug: 'posts/round', force: true });
    });

    test('a page that is rounded elsewhere takes a round number for one of two it shows whole, and an earlier version never does', async () => {
      const text = (ids: string[], other = THREAD) => `---\ntitle: New\ntype: note\nids:\n${ids.map(id => `  - ${id}\n`).join('')}other: ${other}\n---\n\nNew.\n`;
      const near = '1234567890123456788', round = `'${Number(POST)}'`, both = [`'${POST}'`, `'${near}'`];
      const save = async (content: string) => call('put_page', { slug: 'posts/new', content, expected_revision: (await call('get_page', { slug: 'posts/new' })).revision }, true);
      await call('put_page', { slug: 'posts/new', content: text([round]), force: true });
      await call('put_page', { slug: 'posts/new', content: text(both), force: true });
      const { revision } = await call('get_page', { slug: 'posts/new' }), version = (await call('get_versions', { slug: 'posts/new' })).at(-1);
      expect((await call('revert_version', { slug: 'posts/new', version_id: version.id, expected_revision: revision }).then(() => null, error => error))?.code).toBe('invalid_params');
      expect(inFile('new')).toMatchObject({ ids: [POST, near], other: THREAD });
      // Whole in one field and rounded in the list: the list was not shown whole.
      await call('put_page', { slug: 'posts/new', content: text(both).replace('other:', `first: '${POST}'\nsecond: '${near}'\nother:`), force: true });
      await store(`{"ids": [${Number(POST)}, ${Number(near)}]}`, 'posts/new');
      expect(await save(text([round]).replace('other:', `first: '${POST}'\nsecond: '${near}'\nother:`)).then(() => 'saved', error => error.code)).toBe('invalid_params');
      await call('put_page', { slug: 'posts/new', content: text(both), force: true });
      await store(`{"other": ${Number(THREAD)}}`, 'posts/new');
      await save(text([round], String(Number(THREAD))));
      expect(inFile('new')).toMatchObject({ ids: [String(Number(POST))], other: THREAD });
      await call('delete_page', { slug: 'posts/new', force: true });
    });

    test('a changed file and an earlier version keep every digit', async () => {
      await asNumbers();
      const path = join(checkout, 'posts/three.md');
      writeFileSync(path, readFileSync(path, 'utf8').replace('A post, three.', 'A post, changed.'));
      git(checkout, 'add', '-A');
      git(checkout, 'commit', '-qm', 'changed');
      await sync();
      expect(await stored('posts/three')).toEqual(exact);
      const versions = await call('get_versions', { slug: 'posts/three' });
      expect(versions.length).toBeGreaterThan(0);
      for (const version of versions) expect(version.frontmatter).toMatchObject({ post_id: POST, threads: [THREAD] });
    });

    test('a filter finds the number with these digits, saved as number or as text', async () => {
      const found = async (where: Record<string, unknown>) => (await call('list_pages', { where }) as Array<{ slug: string }>).map(page => page.slug).sort();
      const all = ['posts/one', 'posts/three', 'posts/two'];
      await asNumbers();
      expect(await found({ post_id: POST })).toEqual(all);
      expect(await found({ threads: THREAD })).toEqual(all);
      expect(await found({ post_id: '1234567890123456788' })).toEqual([]);
      await store(`{"post_id": "${POST}"}`, 'posts/one');
      expect(await found({ post_id: POST })).toEqual(all);
    });
  });
}
