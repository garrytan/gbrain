import { expect, test } from 'bun:test';

import { plainFactText } from '../src/core/ops/qm-memory.ts';

test('plainFactText drops thematic breaks written with spaces', () => {
  for (const line of ['* * *', '- - -', '_ _ _', '-  - -', '_\t_ _ _', '***', '---']) {
    expect(plainFactText('Pine\n' + line + '\nOak')).toBe('Pine Oak');
  }
});

test('plainFactText keeps inline stars and a two-star line', () => {
  expect(plainFactText('Pine * * * Oak')).toBe('Pine * * * Oak');
  expect(plainFactText('Pine\n* *\nOak')).toBe('Pine * * Oak');
});
