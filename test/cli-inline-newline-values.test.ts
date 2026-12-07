import { expect, test } from 'bun:test';
import { parseAppendArgs } from '../src/cli/commands/append.ts';
import { findUnknownOpFlag } from '../src/cli/flag-validation.ts';
import type { OperationMeta } from '../src/core/ops/contract.ts';

const op = { name: 'fixture', params: { limit: { type: 'number' } } } as unknown as OperationMeta;

test('append accepts an inline file path containing a newline', () => {
  const path = 'first\nsecond';
  let inline: unknown;
  let error: unknown;
  try { inline = parseAppendArgs(['test', `--file=${path}`]).file; } catch (caught) { error = caught; }
  expect(error).toBeUndefined();
  expect(inline).toBe(path);
  expect(parseAppendArgs(['test', '--file', path]).file).toBe(path);
});

test('strict operation validation reports an unknown inline flag with a newline value', () => {
  expect(findUnknownOpFlag(op, ['needle', '--limti=10'])).toBe('--limti');
  expect(findUnknownOpFlag(op, ['needle', '--limti=10\n20'])).toBe('--limti');
  expect(findUnknownOpFlag(op, ['needle', '--limit=10\n20'])).toBeNull();
});
