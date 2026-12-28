/**
 * Inline `--flag=value` parsing and validation must handle values containing newlines (#11157).
 */
import { describe, expect, test } from 'bun:test';
import { parseAppendArgs } from '../src/cli/commands/append.ts';
import { findUnknownOpFlag } from '../src/cli/flag-validation.ts';
import type { OperationMeta } from '../src/core/ops/contract.ts';

const fixtureOp = {
  name: 'fixture',
  params: { limit: { type: 'number' } },
} as unknown as OperationMeta;

describe('inline --flag=value handling with embedded newlines (#11157)', () => {
  test('parseAppendArgs accepts inline --file value containing a newline', () => {
    const filePath = 'notes/part-one\npart-two.md';
    expect(parseAppendArgs(['notes/example', `--file=${filePath}`]).file).toBe(filePath);
    expect(parseAppendArgs(['notes/example', '--file', filePath]).file).toBe(filePath);
  });

  test('parseAppendArgs still rejects unknown inline flags with newline values', () => {
    expect(() => parseAppendArgs(['notes/example', '--bogus-opt=a\nb'])).toThrow(/unknown flag --bogus-opt/);
  });

  test('findUnknownOpFlag detects unknown and invalid inline flags even when values contain newlines', () => {
    expect(findUnknownOpFlag(fixtureOp, ['needle', '--limti=10'])).toBe('--limti');
    expect(findUnknownOpFlag(fixtureOp, ['needle', '--limti=10\n20'])).toBe('--limti');
    expect(findUnknownOpFlag(fixtureOp, ['needle', '--LIMIT=10\n20'])).toBe('--LIMIT');
    expect(findUnknownOpFlag(fixtureOp, ['needle', '--explain=a\nb'])).toBe('--explain');
    expect(findUnknownOpFlag(fixtureOp, ['needle', '--limit=10\n20'])).toBeNull();
  });
});
