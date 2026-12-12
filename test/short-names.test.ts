import { expect, test } from 'bun:test';

import { entityNames, textClaims } from '../src/core/paragraphs.ts';

test('two-letter entity names anchor the same moves as explicit names', () => {
  const moves = (names: string[]) => textClaims('VX moved to Lima. VX moved to Bern.', names).map(c => c.display);
  expect(moves(['VX'])).toEqual(['Lima', 'Bern']);
  expect(moves(entityNames('teams/vx', 'VX'))).toEqual(['Lima', 'Bern']);
  expect(entityNames('teams/moss', 'Moss', ['VX', ' '])).toEqual(['Moss', 'moss', 'VX']);
  expect(entityNames('teams/x', '\u{1D400}')).toEqual([]);
});
