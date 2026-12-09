import { expect, test } from 'bun:test';
import { canonicalLookup } from '../src/core/model-pricing.ts';

test('GPT-5 follows its standard input and output prices', () => {
  expect(canonicalLookup('openai:gpt-5')).toMatchObject({ input: 1.25, output: 10.0 });
});

test('GPT-5.2 follows its standard input and output prices', () => {
  expect(canonicalLookup('openai:gpt-5.2')).toMatchObject({ input: 1.75, output: 14.0 });
});
