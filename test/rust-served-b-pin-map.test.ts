/**
 * The B pin map guard (multi-user lane L3, master-blocker M12; coordinator ruling EMBER-L3-S5ckpt): every hand read of
 * test/fixtures/served-member-lists/a1-hand-reads.tsv names the B flow (B0 config scoped form and get_page, B1 search and
 * query, B2 list_pages and the link, tag, timeline and version reads, B3 recall) that will carry its per-user guard, or
 * is UNPLACED, in test/fixtures/served-member-lists/a1-hand-reads-b-pins.tsv.
 *
 * 1. Protects: the map has exactly one row per hand read, each row's class equals the class in a1-hand-reads.tsv, each
 *    b_pin is one of B0, B1, B2, B3 or UNPLACED, each B0-B3 placement is marked `inferred` (it came from a name match
 *    against the B flow lists, not from a trace of the flow), UNPLACED rows carry placement `none`, and the rows are
 *    sorted (LC_ALL=C) and unique. An UNPLACED a1 row must be placed or closed before multi-user lands on master.
 * 2. Fails on: a hand read with no map row (a main merge or a new class row adds one), a map row for a member that is not in
 *    a1-hand-reads.tsv, a class that differs from a1-hand-reads.tsv, a b_pin outside the five values, a B0-B3 row not
 *    marked inferred, an UNPLACED row not marked none, an unsorted or duplicate row, or a row with a missing column.
 * 3. Seam: none; the two files as they are. A second block feeds the same checker one broken input per failure kind, so
 *    the checker is shown to catch each of them.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const HAND_FILE = 'test/fixtures/served-member-lists/a1-hand-reads.tsv';
const MAP_FILE = 'test/fixtures/served-member-lists/a1-hand-reads-b-pins.tsv';
const MAP_HEADER = 'member\tclass\tb_pin\tplacement\tbasis';
const B_PINS = ['B0', 'B1', 'B2', 'B3', 'UNPLACED'];

interface Row { member: string; cls: string; pin: string; placement: string; basis: string; columns: number }

/** The data lines of a fixture; a missing file reads as empty, so the first test names it instead of the whole file failing to load. */
const dataLines = (rel: string) => (existsSync(join(ROOT, rel)) ? readFileSync(join(ROOT, rel), 'utf8') : '').split('\n').filter(line => line !== '' && !line.startsWith('#'));
const handRows = dataLines(HAND_FILE).slice(1).map(line => { const [member = '', cls = ''] = line.split('\t'); return { member, cls }; });
const mapLines = dataLines(MAP_FILE);
const mapRows: Row[] = mapLines.slice(1).map(line => {
  const cols = line.split('\t');
  return { member: cols[0] ?? '', cls: cols[1] ?? '', pin: cols[2] ?? '', placement: cols[3] ?? '', basis: (cols[4] ?? '').trim(), columns: cols.length };
});

const byteOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Every way the map disagrees with the hand-read file, one line each; empty when the map is right. */
function problems(hand: Array<{ member: string; cls: string }>, rows: Row[]): string[] {
  const handClass = new Map(hand.map(r => [r.member, r.cls]));
  const mapped = new Set(rows.map(r => r.member));
  const names = rows.map(r => r.member);
  return [
    ...hand.filter(h => !mapped.has(h.member)).map(h => `${h.member}: hand read with no map row`),
    ...rows.flatMap(r => [
      ...(handClass.has(r.member) ? [] : [`${r.member}: not a member of a1-hand-reads.tsv`]),
      ...(handClass.has(r.member) && handClass.get(r.member) !== r.cls ? [`${r.member}: class ${r.cls} differs from a1-hand-reads.tsv (${handClass.get(r.member)})`] : []),
      ...(B_PINS.includes(r.pin) ? [] : [`${r.member}: b_pin ${r.pin || '(empty)'} is not one of ${B_PINS.join(', ')}`]),
      ...(B_PINS.includes(r.pin) && r.pin !== 'UNPLACED' && r.placement !== 'inferred' ? [`${r.member}: ${r.pin} placement is ${r.placement || '(empty)'}, not inferred`] : []),
      ...(r.pin === 'UNPLACED' && r.placement !== 'none' ? [`${r.member}: UNPLACED placement is ${r.placement || '(empty)'}, not none`] : []),
      ...(r.basis === '' ? [`${r.member}: no basis`] : []),
      ...(r.columns !== 5 ? [`${r.member}: ${r.columns} columns, not five`] : []),
    ]),
    ...(new Set(names).size !== names.length ? ['a member appears on more than one row'] : []),
    ...(names.some((n, i) => i > 0 && byteOrder(names[i - 1]!, n) >= 0) ? ['rows are not sorted (LC_ALL=C)'] : []),
  ];
}

describe('the B pin map of the A1 hand reads', () => {
  test('has the header and no disagreement with a1-hand-reads.tsv', () => {
    expect(mapLines[0]).toBe(MAP_HEADER);
    expect(handRows.length).toBeGreaterThan(0);
    expect(problems(handRows, mapRows)).toEqual([]);
  });

  test('the checker catches each kind of broken map', () => {
    const hand = [{ member: 'alpha', cls: 'a1 row' }, { member: 'beta', cls: 'denied' }];
    const good: Row[] = [
      { member: 'alpha', cls: 'a1 row', pin: 'B1', placement: 'inferred', basis: 'name match', columns: 5 },
      { member: 'beta', cls: 'denied', pin: 'UNPLACED', placement: 'none', basis: 'no B flow names it', columns: 5 },
    ];
    expect(problems(hand, good)).toEqual([]);
    const [alpha, beta] = good as [Row, Row];
    expect(problems(hand, [alpha])).toEqual(['beta: hand read with no map row']);
    expect(problems(hand, [...good, { ...alpha, member: 'gamma' }])).toEqual(['gamma: not a member of a1-hand-reads.tsv']);
    expect(problems(hand, [{ ...alpha, cls: 'denied' }, beta])).toEqual(['alpha: class denied differs from a1-hand-reads.tsv (a1 row)']);
    expect(problems(hand, [{ ...alpha, pin: 'B4' }, beta])).toEqual([`alpha: b_pin B4 is not one of ${B_PINS.join(', ')}`]);
    expect(problems(hand, [{ ...alpha, placement: 'traced' }, beta])).toEqual(['alpha: B1 placement is traced, not inferred']);
    expect(problems(hand, [alpha, { ...beta, placement: 'inferred' }])).toEqual(['beta: UNPLACED placement is inferred, not none']);
    expect(problems(hand, [beta, alpha])).toEqual(['rows are not sorted (LC_ALL=C)']);
    expect(problems(hand, [alpha, alpha, beta])).toEqual(['a member appears on more than one row', 'rows are not sorted (LC_ALL=C)']);
  });
});
