/**
 * Fix wave 13 P1.15-P1.16 (lane E).
 * Protects: `pollCommand` renders a server-supplied
 * `fix.argv` shell-quoted, so `$(…)` and spaces paste inert; `parseRepoBase` emits
 * the URL it validated (parser-normalized), not the raw string, and refuses a bare
 * `?`/`#` the parser would drop.
 * Seams: none.
 */
import { describe, expect, test } from 'bun:test';
import { pollCommand } from '../src/core/persistence/write-wait.ts';
import { parseRepoBase } from '../src/core/repo-base.ts';

describe('P1.15 pollCommand quoting', () => {
  test('a fix.argv element with a space or $(…) is single-quoted', () => {
    const id = 'req 1$(touch /tmp/pwned)';
    expect(pollCommand(id, { argv: ['gbrain', 'write-request', '--brain', 'my brain', '--', id] }))
      .toBe("gbrain write-request --brain 'my brain' -- 'req 1$(touch /tmp/pwned)'");
    expect(pollCommand('0b1c-uuid')).toBe('gbrain write-request -- 0b1c-uuid');
  });
});

describe('P1.16 parseRepoBase returns the parsed URL', () => {
  test('a value the parser normalizes is emitted normalized', () => {
    expect(parseRepoBase('https://Docs.Example.test:443/fork/./gbrain/x/../main/')).toBe('https://docs.example.test/fork/gbrain/main');
    expect(parseRepoBase('https://raw.githubusercontent.com/fork-org/gbrain/main')).toBe('https://raw.githubusercontent.com/fork-org/gbrain/main');
  });
  test('an empty query or fragment marker is refused rather than silently dropped', () => {
    expect(parseRepoBase('https://docs.example.test/x?')).toEqual({ invalid: 'https://docs.example.test/x?' });
    expect(parseRepoBase('https://docs.example.test/x#')).toEqual({ invalid: 'https://docs.example.test/x#' });
  });
});
