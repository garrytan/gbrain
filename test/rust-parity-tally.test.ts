/**
 * The Rust arm's per-case pin (test/engine-parity/rust-tally.ts): every parity case has a row naming its outcome, and a
 * case that does anything else fails, whether it got worse or better. The cases the per-file counts could not tell
 * apart (one case turning refused while another turns equal) are the ones tested first.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  allowsSetupRefusal, finishLedger, isEmptyAnswer, openLedger, parsePins, readSetupRefusals, renderPins, RUST_CASE_PINS_PATH, RUST_TALLY_REGEN, settleCase,
  type CaseLedger, type CaseRow,
} from './engine-parity/rust-tally.ts';

const FILE = 'test/engine-parity/search.test.ts';
const row = (name: string, over: Partial<CaseRow> = {}): CaseRow =>
  ({ file: FILE, name, outcome: 'equal', answer: 'data', methods: 'searchKeyword', refusing: '-', ...over });
const pinned = (...rows: CaseRow[]) => parsePins(renderPins(rows));
const ledgerFor = (...rows: CaseRow[]): CaseLedger => openLedger(FILE, pinned(...rows), {})!;
const observe = (r: CaseRow) => ({ name: r.name, outcome: r.outcome, answer: r.answer, methods: r.methods, refusing: r.refusing });
const message = (run: () => unknown): string | null => {
  try {
    run();
    return null;
  } catch (error) {
    return (error as Error).message;
  }
};

describe('Rust parity case pin', () => {
  test('a case that does what its row says passes quietly', () => {
    const a = row('a');
    const b = row('b', { outcome: 'refused', answer: '-', refusing: 'executeRaw' });
    const ledger = ledgerFor(a, b);
    expect([message(() => settleCase(ledger, observe(a))), message(() => settleCase(ledger, observe(b))), message(() => finishLedger(ledger, 2))])
      .toEqual([null, null, null]);
  });

  test('BEFORE/AFTER: one case turning refused while another turns equal no longer cancels out', () => {
    // The per-file counts this pin replaced read 1 equal and 1 refused both before and after the swap.
    const wasEqual = row('wasEqual');
    const wasRefused = row('wasRefused', { outcome: 'refused', answer: '-', refusing: 'executeRaw' });
    const ledger = ledgerFor(wasEqual, wasRefused);
    const regressed = message(() => settleCase(ledger, { ...observe(wasEqual), outcome: 'refused', answer: '-', refusing: 'executeRaw' }));
    const improved = message(() => settleCase(ledger, { ...observe(wasRefused), outcome: 'equal', answer: 'data', refusing: '-' }));
    expect(regressed).toContain('"wasEqual" was equal with data and now stops on a typed refusal (executeRaw)');
    expect(improved).toContain('"wasRefused" was pinned refused and now is equal with data: an improvement that is not pinned yet');
    // Both messages name the regenerate command, not just a warning.
    expect(regressed).toContain(RUST_TALLY_REGEN);
    expect(improved).toContain(RUST_TALLY_REGEN);
  });

  test('an equal case that turns empty fails; an empty case that fills in is an unpinned improvement', () => {
    const full = row('full');
    const bare = row('bare', { answer: 'empty' });
    const ledger = ledgerFor(full, bare);
    expect(message(() => settleCase(ledger, { ...observe(full), answer: 'empty' }))).toContain('was equal with data and now answers with nothing');
    expect(message(() => settleCase(ledger, { ...observe(bare), answer: 'data' }))).toContain('an improvement that is not pinned yet');
  });

  test('an equal case that turns diverged, a changed member list, and a new refusing member each fail and name the command', () => {
    const pins = [row('a'), row('b'), row('c', { outcome: 'refused', answer: '-', refusing: 'executeRaw' })];
    const ledger = ledgerFor(...pins);
    expect(message(() => settleCase(ledger, { ...observe(pins[0]!), outcome: 'diverged' }))).toContain(RUST_TALLY_REGEN);
    expect(message(() => settleCase(ledger, { ...observe(pins[1]!), methods: 'searchKeyword,getPage' }))).toContain('declares searchKeyword,getPage where the pin has searchKeyword');
    expect(message(() => settleCase(ledger, { ...observe(pins[2]!), refusing: 'executeRaw,getConfig' })))
      .toContain('refuses on executeRaw,getConfig where the pin has executeRaw');
  });

  test('a case with no row, a case named twice, and a row whose case is gone each fail', () => {
    const a = row('a');
    const ledger = ledgerFor(a, row('gone'));
    expect(message(() => settleCase(ledger, observe(row('new'))))).toContain(`"new" has no row`);
    settleCase(ledger, observe(a));
    expect(message(() => settleCase(ledger, observe(a)))).toContain('two cases are named "a"');
    expect(message(() => finishLedger(ledger, 2))).toContain('1 row(s) for cases the file no longer has ("gone")');
  });

  test('an incomplete run (a filter or a failed case) does not trip the stale-row check', () => {
    const ledger = ledgerFor(row('a'), row('b'));
    settleCase(ledger, observe(row('a')));
    expect(message(() => finishLedger(ledger, 2))).toBeNull();
  });

  test('a listed setup refusal that no longer ends that way fails, and the list is read by file', () => {
    const list = `file\tcase\tkind\n${FILE}\tseeded\tseed-raw-sql\ntest/engine-parity/other.test.ts\tother\tseed-raw-sql\n`;
    expect([...readSetupRefusals(FILE, list)]).toEqual(['seeded']);
    const ledger = openLedger(FILE, pinned(row('seeded'), row('a')), {}, readSetupRefusals(FILE, list))!;
    settleCase(ledger, observe(row('seeded')));
    settleCase(ledger, observe(row('a')));
    expect(allowsSetupRefusal(ledger, 'a')).toBe(false);
    expect(message(() => finishLedger(ledger, 2))).toContain('lists 1 case(s) that no longer end refused on a setup step ("seeded")');
    expect(allowsSetupRefusal(ledger, 'seeded')).toBe(true);
    expect(message(() => finishLedger(ledger, 2))).toBeNull();
  });

  test('a file outside test/engine-parity/ (no parity file name) has no ledger', () => {
    expect(openLedger('', new Map(), {})).toBeNull();
  });

  test('regenerating records each case instead of checking it, and the rows parse back', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rust-tally-test-'));
    try {
      const out = join(dir, 'rows.tsv');
      const ledger = openLedger(FILE, undefined, { GBRAIN_TEST_PARITY_TALLY_OUT: out })!;
      settleCase(ledger, observe(row('a')));
      settleCase(ledger, { name: 'b', outcome: 'skipped', answer: '-', methods: '', refusing: '' });
      const written = readFileSync(out, 'utf8');
      expect(written).toBe(`${FILE}\ta\tequal\tdata\tsearchKeyword\t-\n${FILE}\tb\tskipped\t-\t-\t-\n`);
      expect([...parsePins(`header\n${written}`).keys()]).toEqual([`${FILE}\ta`, `${FILE}\tb`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a case name the pin cannot store is refused, and a malformed row is not read', () => {
    expect(() => renderPins([row('tab\there')])).toThrow('tab or newline');
    expect(() => parsePins('h\nonly\ttwo')).toThrow('not a pin row');
    expect(() => parsePins(`h\n${FILE}\ta\tmaybe\tdata\tm\t-`)).toThrow('not a pin row');
    expect(() => parsePins(`h\n${FILE}\ta\tequal\tdata\tm\t-\n${FILE}\ta\tequal\tdata\tm\t-`)).toThrow('a second row');
  });

  test('isEmptyAnswer: only nothing is empty', () => {
    expect([null, undefined, '', [], {}, [[], { a: null }], new Map(), new Set(), new Uint8Array(0)].map(isEmptyAnswer)).toEqual(Array(9).fill(true));
    expect([0, false, 'x', [0], { a: false }, [[], 1], new Date(0), new Uint8Array(1)].map(isEmptyAnswer)).toEqual(Array(8).fill(false));
  });

  test('the checked-in pin has rows for every parity file, none for a file that is gone, and round-trips', () => {
    const text = readFileSync(RUST_CASE_PINS_PATH, 'utf8');
    const files = readdirSync(join(import.meta.dir, 'engine-parity')).filter((f) => f.endsWith('.test.ts') && f !== 'coverage.test.ts')
      .map((f) => `test/engine-parity/${f}`).sort();
    const rows = [...parsePins(text).values()];
    const pinnedFiles = [...new Set(rows.map((r) => r.file))].sort();
    expect({ missing: files.filter((f) => !pinnedFiles.includes(f)), stale: pinnedFiles.filter((f) => !files.includes(f)) }).toEqual({ missing: [], stale: [] });
    expect(renderPins(rows)).toBe(text);
  });
});
