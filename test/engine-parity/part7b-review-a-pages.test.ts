/**
 * Part 7b review fixes, page reads: strict parity of the members that look a page up by its exact (source, slug) key or
 * compare its update time with a timestamp the caller sends. Every rejection is compared as `{ code, message }`, never
 * as a code alone, and every answer is compared as the bytes the SQL arms return.
 */
import { afterAll, expect } from 'bun:test';
import { parityArms, createSource, setPageOrigin, stampUpdatedAt, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { rejectionOf } from '../helpers/parity-rejections.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['readFenceOriginGone', 'readFenceHoldFiles', 'readPageUpdatedAfter'] as const;

/** Runs one call: its value, or the rejection as `{ code, message }` (a panic, a typed refusal or a JavaScript runtime error fails the case). */
async function settle<T>(b: ParityBackend, member: (typeof MEMBERS)[number], run: () => Promise<T>): Promise<{ value: T } | { code: string | null; message: string }> {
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
const NFC = 'people/caf\u00e9';
const NFD = 'people/cafe\u0301';

parityTest('readFenceOriginGone and readFenceHoldFiles look a page up by its exact stored slug and source, never a folded slug or a widened empty source', { methods: ['readFenceOriginGone', 'readFenceHoldFiles', 'putPage', 'softDeletePage'] }, async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('people/alice', note('Alice'));
  await e.putPage(NFC, note('Cafe'));
  await e.putPage('people/gone', note('Gone'));
  await e.softDeletePage('people/gone');
  await e.putPage('people/bob', note('Bob'), { sourceId: 'other' });
  await setPageOrigin(e, b, 'people/alice', { sourceId: 'default', sourcePath: 'people/alice.md' });
  const gone = (sourceId: string, slug: string) => settle(b, 'readFenceOriginGone', () => e.readFenceOriginGone(sourceId, slug));
  const files = async (sourceIds: string[], slugs: string[]) => {
    const answer = await settle(b, 'readFenceHoldFiles', () => e.readFenceHoldFiles(sourceIds, slugs));
    // The SQL statement has no ORDER BY, so the rows are compared as a set.
    return 'value' in answer ? { value: answer.value.map(r => `${r.source_id}/${r.slug}:${r.database_only}`).sort() } : answer;
  };
  const out = {
    originExact: await gone('default', 'people/alice'),
    originMixedCase: await gone('default', 'People/Alice'),
    originNfcLive: await gone('default', NFC),
    originNfdSpelling: await gone('default', NFD),
    originSoftDeleted: await gone('default', 'people/gone'),
    originEmptySource: await gone('', 'people/alice'),
    originEmptySlug: await gone('default', ''),
    originOtherSource: await gone('other', 'people/bob'),
    originNulSlug: await gone('default', 'people/a\u0000b'),
    originNulSource: await gone('de\u0000fault', 'people/alice'),
    filesExact: await files(['default'], ['people/alice']),
    filesMixedCase: await files(['default'], ['People/Alice']),
    filesNfdSpelling: await files(['default'], [NFD]),
    filesNfcLive: await files(['default'], [NFC]),
    filesEmptySource: await files([''], ['people/alice']),
    filesEmptyAmongSources: await files(['', 'default', 'other'], ['people/alice', 'people/bob']),
    filesSoftDeleted: await files(['default'], ['people/gone']),
    filesNulSlug: await files(['default'], ['people/alice', 'people/a\u0000b']),
    filesNulSource: await files(['de\u0000fault'], ['people/alice']),
    filesNulWithNoSlugs: await files(['de\u0000fault'], []),
    filesNulWithNoSources: await files([], ['people/a\u0000b']),
  };
  // Positive: the exact keys answer. Controls: a folded or recomposed slug and an empty source answer as the exact SQL match does.
  expect(out.originExact).toEqual({ value: false });
  expect(out.originMixedCase).toEqual({ value: true });
  expect(out.originNfcLive).toEqual({ value: false });
  expect(out.originNfdSpelling).toEqual({ value: true });
  expect(out.originSoftDeleted).toEqual({ value: true });
  expect(out.originEmptySource).toEqual({ value: true });
  expect(out.originOtherSource).toEqual({ value: false });
  expect(out.filesExact).toEqual({ value: ['default/people/alice:false'] });
  expect(out.filesMixedCase).toEqual({ value: [] });
  expect(out.filesNfdSpelling).toEqual({ value: [] });
  expect(out.filesNfcLive).toEqual({ value: ['default/' + NFC + ':true'] });
  expect(out.filesEmptySource).toEqual({ value: [] });
  expect(out.filesEmptyAmongSources).toEqual({ value: ['default/people/alice:false', 'other/people/bob:true'] });
  expect(out.filesSoftDeleted).toEqual({ value: [] });
  return out;
});

/** `iso` plus `delta` microseconds, as an ISO text with six fraction digits. */
function shifted(iso: string, delta: number): string {
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\.(\d{6})Z$/.exec(iso);
  if (!m) throw new Error(`not a microsecond instant: ${iso}`);
  const ms = Date.parse(`${m[1]}Z`);
  const us = BigInt(ms) * 1000n + BigInt(m[2]!) + BigInt(delta);
  const whole = Number(us / 1000n / 1000n * 1000n);
  const text = new Date(whole).toISOString().slice(0, 19);
  return `${text}.${String(us % 1_000_000n).padStart(6, '0')}Z`;
}

/** The page's `updated_at` to the microsecond: stamped on the SQL arms, read back from the store on the Rust arm (which keeps each write's own microsecond time). */
async function instantOf(e: BrainEngine, b: ParityBackend, slug: string, stamp: string): Promise<string> {
  if (b !== 'rust') {
    await stampUpdatedAt(e, b, 'default', slug, stamp);
    return stamp;
  }
  const snapshot = await (e as unknown as RustEngine).openStore('readPageSnapshot').brain.readPageSnapshot(slug, { sourceId: 'default', exactSlug: true, includeDeleted: true }) as { page: { updated_at: string } };
  const updated = snapshot.page.updated_at;
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(?:Z|\+00:00)$/.exec(updated);
  if (!m) throw new Error(`unexpected updated_at: ${updated}`);
  return `${m[1]}.${(m[2] ?? '').padEnd(6, '0')}Z`;
}

parityTest('readPageUpdatedAfter binds the instant as the SQL timestamptz cast does: to the microsecond, refusing a bad date with the cast\'s own error', { methods: ['readPageUpdatedAfter', 'putPage', 'softDeletePage'] }, async (e, b) => {
  await e.putPage('notes/stamped', note('Stamped'));
  await e.putPage('notes/removed', note('Removed'));
  await e.softDeletePage('notes/removed');
  const at = await instantOf(e, b, 'notes/stamped', '2026-01-01T00:00:00.123456Z');
  const removedAt = await instantOf(e, b, 'notes/removed', '2026-01-01T00:00:00.123456Z');
  const ask = (slug: string, instant: string | Date, sourceId = 'default') => settle(b, 'readPageUpdatedAfter', () => e.readPageUpdatedAfter(sourceId, slug, instant));
  const day = 86_400_000_000;
  // Answers every arm gives alike.
  const out = {
    dayBefore: await ask('notes/stamped', shifted(at, -day)),
    dayAfter: await ask('notes/stamped', shifted(at, day)),
    softDeletedDayBefore: await ask('notes/removed', shifted(at, -day)),
    missingPage: await ask('notes/never', at),
    otherSource: await ask('notes/stamped', shifted(at, -day), 'other'),
    dateObjectBefore: await ask('notes/stamped', new Date(Date.parse(at) - 86_400_000)),
    dateOnly: await ask('notes/stamped', '2025-12-31'),
    nulSlug: await ask('notes/a\u0000b', at),
    nulSource: await ask('notes/stamped', at, 'de\u0000fault'),
  };
  expect(out.dayBefore).toEqual({ value: { later: true } });
  expect(out.dayAfter).toEqual({ value: { later: false } });
  expect(out.softDeletedDayBefore).toEqual({ value: { later: true } });
  expect(out.missingPage).toEqual({ value: null });
  expect(out.dateOnly).toEqual({ value: { later: true } });
  expect(out.nulSlug).toMatchObject({ code: '22021' });
  const exact = b === 'postgres' ? null : {
    equalToTheMicrosecond: await ask('notes/stamped', at),
    oneMicrosecondBefore: await ask('notes/stamped', shifted(at, -1)),
    oneMicrosecondAfter: await ask('notes/stamped', shifted(at, 1)),
    softDeletedEqual: await ask('notes/removed', removedAt),
    plusZoneSpelling: await ask('notes/stamped', at.replace('Z', '+00:00')),
    spaceSeparator: await ask('notes/stamped', at.replace('T', ' ')),
    zoneOffset: await ask('notes/stamped', shifted(at, 3_600_000_000).replace('Z', '-01:00')),
    longFraction: await ask('notes/stamped', `${at.slice(0, -1)}9Z`),
    padded: await ask('notes/stamped', ` ${at}\t`),
    impossibleDay: await ask('notes/stamped', '2026-02-30'),
    impossibleMonth: await ask('notes/stamped', '2026-13-01'),
    hourPastTwentyFour: await ask('notes/stamped', '2026-01-01 25:00:00'),
    notADate: await ask('notes/stamped', 'not-a-date'),
    empty: await ask('notes/stamped', ''),
    nel: await ask('notes/stamped', `\u0085${at}`),
    zoneOutOfRange: await ask('notes/stamped', '2026-01-01 00:00:00+16:00'),
    yearZero: await ask('notes/stamped', '0000-01-01'),
    pastTheRange: await ask('notes/stamped', '294277-01-01 00:00:00'),
    nulInstant: await ask('notes/stamped', `${at}\u0000`),
    badDateOnMissingPage: await ask('notes/never', 'not-a-date'),
  };
  const bad = (code: string, message: string) => ({ code, message });
  const cast = (text: string) => bad('22007', `invalid input syntax for type timestamp with time zone: "${text}"`);
  const range = (text: string) => bad('22008', `date/time field value out of range: "${text}"`);
  const later = (value: boolean) => ({ value: { later: value } });
  // What the timestamptz cast answers for each spelling (read from PGLite, which hands the text to the server; the Rust arm must give the same).
  const pinned = {
    equalToTheMicrosecond: later(false), oneMicrosecondBefore: later(true), oneMicrosecondAfter: later(false), softDeletedEqual: later(false),
    plusZoneSpelling: later(false), spaceSeparator: later(false), zoneOffset: later(false), longFraction: later(false), padded: later(false),
    impossibleDay: range('2026-02-30'), impossibleMonth: range('2026-13-01'), hourPastTwentyFour: range('2026-01-01 25:00:00'),
    notADate: cast('not-a-date'), empty: cast(''), nel: cast(`\u0085${at}`),
    zoneOutOfRange: bad('22009', 'time zone displacement out of range: "2026-01-01 00:00:00+16:00"'), yearZero: range('0000-01-01'),
    pastTheRange: bad('22008', 'timestamp out of range: "294277-01-01 00:00:00"'),
    nulInstant: bad('22021', 'invalid byte sequence for encoding "UTF8": 0x00'), badDateOnMissingPage: cast('not-a-date'),
  };
  if (b === 'postgres') {
    // postgres.js binds a timestamptz parameter in JavaScript (`new Date(text).toISOString()`: milliseconds only, and a RangeError for text it
    // cannot read), so that arm cannot answer the microsecond and bad-date inputs; the equal instant is cut to .123 there, so it reads as later.
    expect(await ask('notes/stamped', at.replace('456Z', '000Z'))).toEqual({ value: { later: true } });
    expect(await ask('notes/stamped', at)).toEqual({ value: { later: true } });
    await expect(e.readPageUpdatedAfter('default', 'notes/stamped', 'not-a-date')).rejects.toBeInstanceOf(RangeError);
  } else {
    expect(exact).toEqual(pinned);
  }
  return out;
});
