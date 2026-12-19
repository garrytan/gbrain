import { expect, test } from 'bun:test';
import { operations, type OperationContext } from '../src/core/operations.ts';

const operation = operations.find(item => item.name === 'get_write_attribution')!;

async function refusal(params: Record<string, unknown>) {
  let thrown: unknown;
  try {
    await operation.handler({ remote: false } as unknown as OperationContext, params);
  } catch (error) {
    thrown = error;
  }
  return thrown as { code?: string; fix?: { argv?: string[] } } | undefined;
}

test('the retry attributes the first selector supplied', async () => {
  const takeFirst = await refusal({ slug: 'notes/reference-example', take: 7, fact: 3 });
  expect(takeFirst?.fix?.argv).toEqual(['gbrain', 'attribution', 'notes/reference-example', '--take', '7']);
  const factFirst = await refusal({ slug: 'notes/reference-example', fact: 3, take: 7 });
  expect(factFirst?.fix?.argv).toEqual(['gbrain', 'attribution', 'notes/reference-example', '--fact', '3']);
});
