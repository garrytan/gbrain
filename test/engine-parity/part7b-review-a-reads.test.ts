/**
 * Part 7b review fixes, reads and writes of the repair and purge paths: strict parity with the SQL engines for the
 * inputs they refuse. Every rejection is compared as `{ code, message }`, never as a code alone, and every answer is
 * compared as the bytes the SQL arms return.
 */
import { afterAll, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { scanLostFenceRows } from '../../src/core/repair/lost-fence-rows.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rejectionOf } from '../helpers/parity-rejections.ts';
import { seedPageLifetime } from '../helpers/part7b-7375-seed.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['readReplayedPage', 'readLivePageIdText', 'listHeldFactRows', 'lockFactRows', 'factRelinkAttemptsTableExists', 'readPurgeReplaySchema', 'listAccessReaderDrift'] as const;

/** Runs one call: its value, or the rejection as `{ code, message }` (a panic, a typed refusal or a JavaScript runtime error fails the case). */
async function settle<T>(b: string, member: (typeof MEMBERS)[number], run: () => Promise<T>): Promise<{ value: T } | { code: string | null; message: string }> {
  try {
    const value = await run();
    reached.add(`${b}:${member}`);
    return { value };
  } catch (error) {
    const { code } = rejectionOf(error);
    reached.add(`${b}:${member}`);
    return { code, message: error instanceof Error ? error.message : String(error) };
  }
}
afterAll(() => { for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: title, timeline: '' });

parityTest('readReplayedPage casts every recorded lifetime to a uuid whatever the scope, and refuses a NUL byte as the SQL engines do', { methods: ['readReplayedPage', 'putPage'] }, async (e, b) => {
  const stored = await e.putPage('notes/a', note('A'));
  const hash = (await e.getPage('notes/a'))!.content_hash!;
  const ask = (intent: { source_id: string; content_hashes: string[]; lifetimes: string[]; slug?: string }, ledger: boolean) =>
    settle(b, 'readReplayedPage', () => e.readReplayedPage(intent, ledger));
  const out = {
    // Positive: a hash that names the page finds it, with and without a ledger.
    byHash: await ask({ source_id: 'default', content_hashes: [hash], lifetimes: [], slug: 'notes/a' }, false),
    byHashWithLedger: await ask({ source_id: 'default', content_hashes: [hash], lifetimes: [], slug: 'notes/a' }, true),
    // Controls: a well-formed lifetime that names nothing is no error.
    goodLifetimeNoLedger: await ask({ source_id: 'default', content_hashes: ['h1'], lifetimes: ['00000000-0000-4000-8000-000000000001'], slug: 'notes/a' }, false),
    // The cast is in the statement whatever the scope: a bad lifetime is 22P02 with or without a ledger.
    badLifetimeNoLedger: await ask({ source_id: 'default', content_hashes: ['h1'], lifetimes: ['not-a-uuid'], slug: 'notes/a' }, false),
    badLifetimeLedger: await ask({ source_id: 'default', content_hashes: ['h1'], lifetimes: ['not-a-uuid'], slug: 'notes/a' }, true),
    badSecondLifetime: await ask({ source_id: 'default', content_hashes: [], lifetimes: ['00000000-0000-4000-8000-000000000001', '1234'], slug: 'notes/a' }, false),
    nulSlug: await ask({ source_id: 'default', content_hashes: ['h1'], lifetimes: [], slug: 'notes/a\u0000b' }, false),
    nulHash: await ask({ source_id: 'default', content_hashes: ['h\u00001'], lifetimes: [], slug: 'notes/a' }, false),
    nulSource: await ask({ source_id: 'de\u0000fault', content_hashes: ['h1'], lifetimes: [], slug: 'notes/a' }, false),
  };
  expect(Number((out.byHash as { value: { id: unknown } }).value.id)).toBe(Number(stored.id));
  expect(out.byHashWithLedger).toEqual(out.byHash);
  expect(out.goodLifetimeNoLedger).toEqual({ value: null });
  for (const label of ['badLifetimeNoLedger', 'badLifetimeLedger'] as const) expect(out[label], label).toEqual({ code: '22P02', message: 'invalid input syntax for type uuid: "not-a-uuid"' });
  expect(out.badSecondLifetime).toEqual({ code: '22P02', message: 'invalid input syntax for type uuid: "1234"' });
  for (const label of ['nulSlug', 'nulHash', 'nulSource'] as const) expect(out[label], label).toMatchObject({ code: '22021' });
  // Page ids differ across the arms, so the found pages are compared by slug.
  const slugOf = (found: unknown) => (found as { value: { slug: string } }).value.slug;
  return { ...out, byHash: slugOf(out.byHash), byHashWithLedger: slugOf(out.byHashWithLedger) };
});

parityTest('readReplayedPage reads a lifetime in every spelling the uuid input takes (braces, no hyphens, capitals, a hyphen after any four digits) and refuses the rest with the SQL message', { methods: ['readReplayedPage', 'putPage'] }, async (e, b) => {
  const stored = await e.putPage('notes/spelled', note('Spelled'));
  const lifetime = await seedPageLifetime(e, b, 'default', 'notes/spelled', Number(stored.id));
  const bare = lifetime.replace(/-/g, '');
  const quads = bare.match(/.{4}/g)!;
  const ask = (lifetimes: string[], ledger: boolean) => settle(b, 'readReplayedPage', () => e.readReplayedPage({ source_id: 'default', content_hashes: [], lifetimes, slug: 'notes/spelled' }, ledger));
  const slugOf = (answer: unknown) => ('value' in (answer as object) ? (answer as { value: { slug: string } | null }).value?.slug ?? null : answer);
  const accepted: Record<string, string[]> = {
    hyphenated: [lifetime], capitals: [lifetime.toUpperCase()], braced: [`{${lifetime}}`], bare: [bare], 'bare capitals': [bare.toUpperCase()], 'braced bare': [`{${bare}}`],
    'a hyphen after every four digits': [quads.join('-')], 'a hyphen after two groups': [`${quads[0]}${quads[1]}-${quads.slice(2).join('')}`], 'two spellings': [lifetime.toUpperCase(), `{${bare}}`],
  };
  const found: Record<string, unknown> = {};
  for (const [label, lifetimes] of Object.entries(accepted)) {
    found[`${label} (ledger)`] = slugOf(await ask(lifetimes, true));
    found[`${label} (no ledger)`] = slugOf(await ask(lifetimes, false));
  }
  expect(Object.fromEntries(Object.entries(found).filter(([label]) => label.endsWith('(ledger)')))).toEqual(Object.fromEntries(Object.keys(accepted).map(label => [`${label} (ledger)`, 'notes/spelled'])));
  expect(Object.fromEntries(Object.entries(found).filter(([label]) => label.endsWith('(no ledger)')))).toEqual(Object.fromEntries(Object.keys(accepted).map(label => [`${label} (no ledger)`, null])));
  const refusedSpellings: Record<string, string> = {
    'an opening brace only': `{${lifetime}`, 'a closing brace only': `${lifetime}}`, 'a leading space': ` ${lifetime}`, 'a trailing space': `${lifetime} `, 'two pairs of braces': `{{${lifetime}}}`,
    'a thirty-third digit': `${lifetime}0`, 'thirty-one digits': bare.slice(1), 'a hyphen after five digits': `${bare.slice(0, 5)}-${bare.slice(5)}`, 'a doubled hyphen': `${lifetime.slice(0, 8)}--${lifetime.slice(9)}`,
    'a leading hyphen': `-${bare}`, 'empty braces': '{}', 'an empty text': '', 'a character that is no hex digit': bare.replace(/.$/, 'g'),
  };
  // The lifetime differs on every engine, so the answer keeps the message with the spelled text taken out.
  const refused: Record<string, unknown> = {};
  for (const [label, text] of Object.entries(refusedSpellings)) {
    const answer = await ask([text], true);
    expect(answer, label).toEqual({ code: '22P02', message: `invalid input syntax for type uuid: "${text}"` });
    refused[label] = { code: (answer as { code: string }).code, message: (answer as { message: string }).message.split(text).join('<text>') };
  }
  return { found, refused };
});

parityTest('listHeldFactRows casts the days text only for a row it produces, so a source with no held row answers an empty list whatever the text', { methods: ['listHeldFactRows', 'putPage', 'insertFacts'] }, async (e, b) => {
  const ask = (days: string) => settle(b, 'listHeldFactRows', () => e.listHeldFactRows('default', days));
  // No held row: the cast and the subtraction never run, whatever the text.
  const empty = { huge: await ask('1000000'), fraction: await ask('0.1234567'), nan: await ask('NaN'), word: await ask('soon') };
  for (const label of Object.keys(empty) as Array<keyof typeof empty>) expect(empty[label], label).toEqual({ value: [] });
  // One held row: the first row is where a bad text fails, with the SQL engines' own message.
  await e.putPage('memory/unattributed', note('Held'));
  await e.insertFacts([{ fact: 'held', row_num: 1, source_markdown_slug: 'memory/unattributed', entity_slug: 'people/live', kind: 'fact', visibility: 'world', source: 'fence', embedding: null }] as never, { source_id: 'default' });
  const held = { nan: await ask('NaN'), word: await ask('soon'), plain: await ask('30'), wide: await ask('1000000') };
  expect(held.nan).toMatchObject({ code: '22007' });
  expect(held.word).toMatchObject({ code: '22007' });
  expect((held.plain as { value: Array<{ old: boolean }> }).value.map(r => r.old)).toEqual([false]);
  return { empty, held: { ...held, plain: (held.plain as { value: unknown[] }).value.length, wide: (held.wide as { value: unknown[] }).value?.length ?? held.wide } };
});

parityTest('listHeldFactRows reads the days text as the interval cast does: a sign, spaces around the number, a bare fraction and a trailing point are days, and a text with no day number is refused', { methods: ['listHeldFactRows', 'putPage', 'insertFacts'] }, async (e, b) => {
  await e.putPage('memory/unattributed', note('Held'));
  await e.insertFacts([{ fact: 'held', row_num: 1, source_markdown_slug: 'memory/unattributed', entity_slug: 'people/live', kind: 'fact', visibility: 'world', source: 'fence', embedding: null }] as never, { source_id: 'default' });
  const olds = async (days: string) => {
    const got = await settle(b, 'listHeldFactRows', () => e.listHeldFactRows('default', days));
    return 'value' in got ? { old: got.value.map(r => r.old) } : got;
  };
  const spellings = ['30', '+30', '+0.5', ' 30 ', '\t30\n', '.5', '30.', '-30.', '- 3', '+ 30', '-1', '- 1', '-0.5', '.', '0.0', '1000000'];
  const accepted = Object.fromEntries(await Promise.all(spellings.map(async days => [days, await olds(days)])));
  for (const days of spellings) expect(accepted[days], JSON.stringify(days)).toHaveProperty('old');
  // A day count with a sign and no digit before the point, two bare numbers, an exponent, a word and a non-breaking space are not intervals.
  const refused = ['+.5', '-.5', '3 4', '1 2 3', '1e+21', '1.5e-7', 'Infinity', '-Infinity', '', ' ', '+', '30\u00a0', '\u00a030', 'hour', 'ago', '++3', '-+3', '+-3'];
  const errors = Object.fromEntries(await Promise.all(refused.map(async days => [days, await olds(days)])));
  for (const days of refused) expect(errors[days], JSON.stringify(days)).toMatchObject({ code: '22007' });
  expect(accepted['+30'], 'a plus sign reads as the same days').toEqual(accepted['30']);
  expect(accepted['-1'], 'a negative day count moves the cutoff into the future').toEqual({ old: [true] });
  return { accepted, errors };
});

/** The four members the Rust adapters answered without touching the store. */
const calls = (e: BrainEngine, b: string, text = 'default') => ({
  lockFactRows: () => settle(b, 'lockFactRows', () => e.lockFactRows(text, [1])),
  factRelinkAttemptsTableExists: () => settle(b, 'factRelinkAttemptsTableExists', () => e.factRelinkAttemptsTableExists()),
  readPurgeReplaySchema: () => settle(b, 'readPurgeReplaySchema', () => e.readPurgeReplaySchema([text === 'default' ? 'pages' : text])),
  listAccessReaderDrift: () => settle(b, 'listAccessReaderDrift', () => e.listAccessReaderDrift([text], 0)),
});

parityTest('lockFactRows, factRelinkAttemptsTableExists, readPurgeReplaySchema and listAccessReaderDrift refuse a NUL byte in a text argument as the SQL engines do', { methods: ['lockFactRows', 'factRelinkAttemptsTableExists', 'readPurgeReplaySchema', 'listAccessReaderDrift'] }, async (e, b) => {
  const clean = Object.fromEntries(await Promise.all(Object.entries(calls(e, b)).map(async ([name, run]) => [name, await run()])));
  const nul = Object.fromEntries(await Promise.all(Object.entries(calls(e, b, 'de\u0000fault')).filter(([name]) => name !== 'factRelinkAttemptsTableExists').map(async ([name, run]) => [name, await run()])));
  for (const name of Object.keys(nul)) expect(nul[name], name).toMatchObject({ code: '22021' });
  for (const name of Object.keys(clean)) expect(clean[name], name).not.toHaveProperty('code');
  return { clean, nul };
});

parityTest('the four members fail on a closed engine rather than answer, and lockFactRows refuses inside a read-only transaction', { methods: ['lockFactRows', 'factRelinkAttemptsTableExists', 'readPurgeReplaySchema', 'listAccessReaderDrift', 'transaction'] }, async (e, b, ctx) => {
  const { engine: closed, config } = ctx.unconnectedEngine();
  await closed.connect(config);
  await closed.disconnect();
  const afterClose = Object.fromEntries(await Promise.all(Object.entries(calls(closed, b)).map(async ([name, run]) => [name, await run()])));
  // The SQL engines name a closed connection their own way; what must agree is that every call is refused, and the Rust engine names it.
  for (const name of Object.keys(afterClose)) expect(afterClose[name], name).toHaveProperty('code');
  if (b === 'rust') for (const name of Object.keys(afterClose)) expect(afterClose[name], name).toMatchObject({ code: 'engine_closed' });
  // PGLite's `transaction` ignores `{ readOnly }`, so there the mode is set with SQL inside the transaction; the other arms take the option.
  const readOnly = await settle(b, 'lockFactRows', () => b === 'pglite'
    ? e.transaction(async tx => { await tx.executeRaw('SET TRANSACTION READ ONLY'); return tx.lockFactRows('default', [1]); })
    : e.transaction(tx => tx.lockFactRows('default', [1]), { readOnly: true }));
  expect(readOnly).toEqual({ code: '25006', message: 'cannot execute SELECT FOR UPDATE in a read-only transaction' });
  const writing = await settle(b, 'lockFactRows', () => e.transaction(tx => tx.lockFactRows('default', [1])));
  expect(writing).toEqual({ value: undefined });
  return { refusedAfterClose: Object.keys(afterClose), writing };
});

parityTest('the lost-fence-rows scan finds a retired row\'s live page by its exact source and slug, as the SQL always did', { methods: ['putPage', 'readLivePageIdText'] }, async (e, b) => {
  await e.putPage('people/alice', note('Alice'));
  await e.putPage('people/\u00e9a', note('Ea'));
  // A ledger that names a page by a spelling the page does not have: another case, another Unicode form, an empty source.
  const retiredAt = (slug: string, sourceId: string) => ({ kind: 'fact_fence' as const, source_id: sourceId, slug, retired_at: '2026-01-01T00:00:00Z',
    preimage: { id: 1, fact: 'Alice is a person', visibility: 'world', row_num: 1, expired_at: null, entity_slug: null } });
  const scan = async (slug: string, sourceId: string) => {
    const reading = new Proxy(e, { get: (target, key) => key === 'listRetiredFenceItems' ? async () => [retiredAt(slug, sourceId)] : (target as never as Record<PropertyKey, unknown>)[key] instanceof Function ? ((target as never as Record<PropertyKey, (...a: unknown[]) => unknown>)[key] as (...a: unknown[]) => unknown).bind(target) : (target as never as Record<PropertyKey, unknown>)[key] });
    const out = await scanLostFenceRows(reading as BrainEngine, ['default']);
    return { pages: out.pages.length, residuals: out.residuals };
  };
  const out = {
    // The control: the exact spelling names the page.
    exact: { found: (await e.readLivePageIdText('default', 'people/alice')) !== null },
    otherCase: await scan('People/Alice', 'default'),
    otherUnicodeForm: await scan('people/e\u0301a', 'default'),
    emptySource: await scan('people/alice', ''),
  };
  reached.add(`${b}:readLivePageIdText`);
  // Master read `WHERE source_id = $1 AND slug = $2`: a spelling the page does not have names no live page.
  for (const label of ['otherCase', 'otherUnicodeForm', 'emptySource'] as const) expect(out[label], label).toEqual({ pages: 0, residuals: { no_history: 0, page_missing: 1, fence_unreadable: 0 } });
  expect(out.exact).toEqual({ found: true });
  return out;
});
