import { expect, test } from 'bun:test';
import { parseSubjects } from '../src/core/facts/relink-model.ts';

const first = '{"subjects":[{"i":0,"subject":"Finch"}]}';

test('a second subjects key truncated before [ invalidates the earlier answer', () => {
  for (const allowTruncated of [true, false]) {
    expect(parseSubjects(first, 1, { allowTruncated })?.get(0)).toBe('Finch');
    for (const suffix of ['{"subjects":', '{ "subjects" :  ', '{"subjects"']) {
      expect(parseSubjects(first + '\nRevision\n' + suffix, 1, { allowTruncated })).toBeNull();
    }
  }
});
