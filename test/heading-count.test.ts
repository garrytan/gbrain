import { expect, test } from 'bun:test';

import { textClaims } from '../src/core/paragraphs.ts';

test('a scoped pronoun retains a right-hand headcount unit', () => {
  const read = (s: string, headingEntity = true) =>
    textClaims(s, ['Cobalt'], { headingEntity }).map(c => [c.attribute, c.value]);
  expect(read('It has 36.')).toEqual([]);
  const direct = read('Cobalt has 36 employees.');
  expect(direct.length).toBe(1);
  expect(read('It has 36 employees.')).toEqual(direct);
});
