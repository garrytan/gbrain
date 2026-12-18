/**
 * #11975: plainlyPrivate reads a compound private term joined or spaced ("tradesecret", "trade secret"), but its
 * negation guard skipped only the intensifiers between the negation and the noun. "not tradesecret" was negated while
 * "not trade secret" was not: the matcher restarted on the final noun, past a modifier the compound rules accept. The
 * guard now skips those modifiers too, so both spellings agree, and a separate positive term later still warns.
 */
import { expect, test } from 'bun:test';
import { plainlyPrivate } from '../src/core/search/ignored-privacy-labels.ts';

test('a negated compound is negated in every spelling', () => {
  for (const value of ['not tradesecret', 'not trade secret', 'not mentalhealth', 'not mental health', 'not trade-secret', 'not_mental_health',
    'notTradeSecret', 'non-trade secret', 'no mental health', 'not physical therapy', 'not personal medical', 'not company secret'])
    expect([value, plainlyPrivate(value)]).toEqual([value, false]);
});

test('the same compounds without a negation, and a positive term after a negated one, still read as private', () => {
  for (const value of ['tradesecret', 'trade secret', 'mentalhealth', 'mental health', 'Trade Secret', 'physical therapy', 'company secret',
    'not trade secret, medical', 'not mental health; private', 'not public, mental health'])
    expect([value, plainlyPrivate(value)]).toEqual([value, true]);
});
