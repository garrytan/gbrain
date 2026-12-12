/**
 * A served member that refuses one option of a CLI command must be on an exact list, and stay on it only while it refuses.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: test/rust-cli-parity.serial.test.ts names every command the Rust engine refuses for an option of a member
 *    it serves, so a newly refused command, or one that is served now, cannot go unnoticed.
 * 2. Fails when: a refusal of a served member is not on the list for that command, or a listed entry is no longer
 *    raised (the option is served, the command answers, or no case runs the command).
 * 3. Existing coverage: test/rust-cli-parity-refusals.test.ts covers a refusal that names no member.
 * 4. Seams: none. Fabricated CLI runs and table rows; no addon, no database.
 */
import { describe, expect, test } from 'bun:test';
import { classifyRustRun, staleOptionRefusals, type OptionRefusal, type Run } from './rust-cli-parity-compare.ts';
import { OPTION_REFUSALS } from './rust-cli-parity-option-refusals.ts';
import { rustRefusal } from './engine-parity/rust-arm.ts';

const run = (stdout: string, exitCode = 0): Run => ({ exitCode, stdout, stderr: '' });
const refusal = (member: string, option?: string) =>
  run(JSON.stringify({ code: 'engine_capability_missing', detail: `member=${member}${option ? ` (option ${option})` : ''} capability=pages` }), 1);

const entry: OptionRefusal = { command: 'list --json', member: 'listPages', option: 'filter', code: 'engine_capability_missing', reason: 'the store does not take it' };
const options = {
  setupSelectedRust: true, isUnsupportedMember: (member: string) => member === 'executeRaw', command: 'list --json', optionRefusals: [entry],
  unsupportedRefusals: [{ command: 'list --json', member: 'executeRaw', reason: 'raw SQL, which the store never serves' }],
};

describe('a served member that refuses an option of a command', () => {
  test('a listed refusal passes', () => {
    expect(classifyRustRun(refusal('listPages', 'filter'), options)).toEqual({ state: 'refused', member: 'listPages', option: 'filter', failure: null });
  });

  test('NEGATIVE: the listed member refused for a different option is not listed', () => {
    const verdict = classifyRustRun(refusal('listPages', 'type'), options);
    expect(verdict.failure).toContain('option-refusal list');
    expect(verdict.failure).toContain('type');
  });

  test('NEGATIVE: the listed member refused with no option is not listed when the entry names one', () => {
    expect(classifyRustRun(refusal('listPages'), options).failure).toContain('option-refusal list');
  });

  test('an entry for the member itself (no option) matches only a refusal that names no option', () => {
    const whole: OptionRefusal = { ...entry, option: '(none: the member itself)' };
    expect(classifyRustRun(refusal('listPages'), { ...options, optionRefusals: [whole] }).failure).toBeNull();
    expect(classifyRustRun(refusal('listPages', 'filter'), { ...options, optionRefusals: [whole] }).failure).toContain('option-refusal list');
  });

  test('NEGATIVE: a refusal that is not on the list fails and says so', () => {
    const verdict = classifyRustRun(refusal('getLinks'), options);
    expect(verdict.state).toBe('refused');
    expect(verdict.failure).toContain('option-refusal list');
  });

  test('NEGATIVE: the same member refused for a different command is not listed', () => {
    const verdict = classifyRustRun(refusal('listPages'), { ...options, command: 'list --type person --json' });
    expect(verdict.failure).toContain('option-refusal list');
  });

  test('a documented unsupported member needs no option entry (the unsupported-refusal list holds it)', () => {
    expect(classifyRustRun(refusal('executeRaw'), options).failure).toBeNull();
  });
});

describe('an entry that nothing raises any more', () => {
  test('an entry that a run raised is not stale', () => {
    expect(staleOptionRefusals([entry], [{ command: 'list --json', state: 'refused', member: 'listPages', option: 'filter' }])).toEqual([]);
  });

  test('NEGATIVE: the command refuses the member for another option: the entry is stale', () => {
    expect(staleOptionRefusals([entry], [{ command: 'list --json', state: 'refused', member: 'listPages', option: 'type' }])).toHaveLength(1);
  });

  test('NEGATIVE: the command now answers (the option is served): the entry is stale', () => {
    const stale = staleOptionRefusals([entry], [{ command: 'list --json', state: 'equal' }]);
    expect(stale).toHaveLength(1);
    expect(stale[0]).toContain('list --json');
  });

  test('NEGATIVE: the command now fails another way, never as a silent empty result: the entry is stale', () => {
    expect(staleOptionRefusals([entry], [{ command: 'list --json', state: 'diverged' }])).toHaveLength(1);
  });

  test('NEGATIVE: the command refuses a different member: the entry is stale', () => {
    expect(staleOptionRefusals([entry], [{ command: 'list --json', state: 'refused', member: 'getLinks' }])).toHaveLength(1);
  });

  test('NEGATIVE: no case runs the command: the entry is stale', () => {
    const stale = staleOptionRefusals([entry], [{ command: 'find acme --json', state: 'equal' }]);
    expect(stale).toHaveLength(1);
    expect(stale[0]).toContain('no case');
  });
});

describe('the list itself', () => {
  test('it holds the nine refusals the serial CLI test finds on this build', () => {
    expect(OPTION_REFUSALS.map((e) => `${e.command} -> ${e.member}`).sort()).toEqual([
      'backlinks companies/acme-example --json -> getBacklinks',
      'graph people/alice-example --depth 2 --json -> traverseGraph',
      'links people/alice-example --json -> getLinks',
      'list --json -> listPages',
      'list --tag search --json -> listPages',
      'list --type person --json -> listPages',
      'query "keyword ranking" --no-expand --json -> countEmbeddingHeldPages',
      'search "graph memory" --match keyword --json -> countEmbeddingHeldPages',
      'search keyword --match keyword --json -> countEmbeddingHeldPages',
    ]);
  });

  test('every entry names its command, member, option and reason, once, for a member the store serves', () => {
    const keys = OPTION_REFUSALS.map((e) => `${e.command}|${e.member}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const e of OPTION_REFUSALS) {
      expect(e.code).toBe('engine_capability_missing');
      for (const text of [e.command, e.member, e.option, e.reason]) expect(text.trim().length).toBeGreaterThan(0);
      expect(rustRefusal(e.member)).toBeNull();
    }
  });
});

describe('a refusal that names a longer option than the entry lists', () => {
  const held: OptionRefusal = { command: 'list --json', member: 'countEmbeddingHeldPages', option: '(none: the member itself)', code: 'engine_capability_missing', reason: 'a SQL-only helper' };
  const withHeld = { ...options, optionRefusals: [held] };
  const text = (detail: string) => run(JSON.stringify({ code: 'engine_capability_missing', detail }), 1);

  test('NEGATIVE: an option of several words does not pass as the member refusing itself', () => {
    const verdict = classifyRustRun(text('member=countEmbeddingHeldPages (option custom scope) capability=raw_sql'), withHeld);
    expect(verdict.failure).toContain('option-refusal list');
  });

  test('NEGATIVE: a parenthesised description that is not an option does not pass as the member refusing itself', () => {
    expect(classifyRustRun(text('member=countEmbeddingHeldPages (custom scope) capability=raw_sql'), withHeld).failure).toContain('option-refusal list');
  });

  test('the member refusing itself, with no option, still passes', () => {
    expect(classifyRustRun(text('member=countEmbeddingHeldPages capability=raw_sql'), withHeld).failure).toBeNull();
  });
});
