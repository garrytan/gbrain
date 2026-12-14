/**
 * A typed refusal in a Rust CLI run must name a member the engine does not serve, and only for a command that is listed
 * for that member (test/rust-cli-parity-unsupported-refusals.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: test/rust-cli-parity.serial.test.ts cannot pass a command that was newly refused.
 * 2. Fails when: a capability refusal names a member the unsupported list does not hold, or a member the store serves, or a
 *    member that is unsupported everywhere (executeRaw) for a command the list does not name, or when a listed command
 *    no longer refuses.
 * 3. Existing coverage: test/rust-cli-parity-refusals.test.ts covers the other ways a run can fail to answer.
 * 4. Seams: none. Fabricated CLI runs; no addon, no database.
 */
import { describe, expect, test } from 'bun:test';
import { classifyRustRun, staleUnsupportedRefusals, type Run, type UnsupportedRefusal } from './rust-cli-parity-compare.ts';
import { UNSUPPORTED_REFUSALS } from './rust-cli-parity-unsupported-refusals.ts';
import { rustRefusal } from './engine-parity/rust-arm.ts';

const run = (stdout: string, exitCode = 0): Run => ({ exitCode, stdout, stderr: '' });

describe('what the CLI parity test does with a refusal that names a member', () => {
  const refusal = (detail: string) => run(JSON.stringify({ code: 'engine_capability_missing', detail }), 1);
  // `executeRaw` is a member the Rust engine does not serve; `getPage` is one it does.
  const listed: UnsupportedRefusal = { command: 'wanted --json', member: 'executeRaw', reason: 'raw SQL, which the store never serves' };
  const options = { setupSelectedRust: true, isUnsupportedMember: (member: string) => member === 'executeRaw', command: 'wanted --json', unsupportedRefusals: [listed] };

  test('a member of the documented unsupported list passes for the command that is listed for it', () => {
    expect(classifyRustRun(refusal('member=executeRaw'), options).failure).toBeNull();
  });

  test('NEGATIVE: a command that newly refuses through executeRaw fails, though executeRaw is unsupported everywhere', () => {
    const verdict = classifyRustRun(refusal('member=executeRaw'), { ...options, command: 'get people/alice-example --json' });
    expect(verdict.state).toBe('refused');
    expect(verdict.failure).toContain('get people/alice-example --json');
  });

  test('NEGATIVE: the listed command refusing through another unsupported member fails', () => {
    const verdict = classifyRustRun(refusal('member=replaceDerivedAliases'), { ...options, isUnsupportedMember: () => true });
    expect(verdict.failure).toContain('replaceDerivedAliases');
  });

  test('NEGATIVE: with no command named, no refusal is listed', () => {
    expect(classifyRustRun(refusal('member=executeRaw'), { ...options, command: undefined }).failure).not.toBeNull();
  });

  describe('the stale-entry check', () => {
    test('an entry the command still raises is not stale', () => {
      expect(staleUnsupportedRefusals([listed], [{ command: 'wanted --json', state: 'refused', member: 'executeRaw' }])).toEqual([]);
    });

    test('NEGATIVE: a listed command that now answers is stale', () => {
      const stale = staleUnsupportedRefusals([listed], [{ command: 'wanted --json', state: 'equal' }]);
      expect(stale).toHaveLength(1);
      expect(stale[0]).toContain('wanted --json');
    });

    test('NEGATIVE: a listed command that refuses through another member is stale', () => {
      expect(staleUnsupportedRefusals([listed], [{ command: 'wanted --json', state: 'refused', member: 'getPage' }])).toHaveLength(1);
    });

    test('NEGATIVE: a listed command that no case runs is stale', () => {
      expect(staleUnsupportedRefusals([listed], [{ command: 'find acme --json', state: 'equal' }])[0]).toContain('no case');
    });
  });

  test('NEGATIVE: a refusal that names a member the documented list does not hold', () => {
    const verdict = classifyRustRun(refusal('member=notAMember'), options);
    expect(verdict.failure).not.toBeNull();
  });

  test('NEGATIVE: a claimed command newly refused (the refusal names a member the store serves)', () => {
    const verdict = classifyRustRun(refusal('member=getPage'), options);
    expect(verdict.state).toBe('refused');
    expect(verdict.failure).not.toBeNull();
  });
});

describe('the unsupported-refusal list itself', () => {
  test('it holds the two setup writes and nine commands the serial CLI test finds refused on this build', () => {
    expect(UNSUPPORTED_REFUSALS.map((e) => `${e.command} -> ${e.member}`).sort()).toEqual([
      'entity "Alice Example" --json -> executeRaw',
      'extract all --source db --json -> executeRaw',
      'extraction-pending --json -> executeRaw',
      'import <fixture> --no-embed --json -> replaceDerivedAliases',
      'orphans --json -> executeRaw',
      'rank-entities --json -> executeRaw',
      'recall people/alice-example --json -> executeRaw',
      'search-exact "graph memory" --json -> executeRaw',
      'sources list --json -> executeRaw',
      'wanted --json -> executeRaw',
      'whois alice --json -> executeRaw',
    ]);
  });

  test('every entry names its command, member and reason, once, for a member the store does not serve', () => {
    const commands = UNSUPPORTED_REFUSALS.map((e) => e.command);
    expect(new Set(commands).size).toBe(commands.length);
    for (const e of UNSUPPORTED_REFUSALS) {
      for (const text of [e.command, e.member, e.reason]) expect(text.trim().length).toBeGreaterThan(0);
      expect(rustRefusal(e.member)).not.toBeNull();
    }
  });
});
