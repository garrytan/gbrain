import { expect, test } from 'bun:test';
import { computeConversationFormatCoverageCheck } from '../src/commands/doctor/checks/conversation-coverage.ts';
import type { BrainEngine } from '../src/core/engine.ts';

async function coverage(newerExcluded: number, olderEligible: boolean) {
  const meetings = Array.from({ length: newerExcluded + Number(olderEligible) }, (_, i) => ({
    type: 'meeting',
    frontmatter: { conversation_parseable: i === newerExcluded },
  }));
  const reader = {
    getConfig: async () => 'true',
    listPages: async ({ type, limit }: { type: string; limit: number }) =>
      type === 'meeting' ? meetings.slice(0, limit) : [],
  };
  return computeConversationFormatCoverageCheck(reader as unknown as BrainEngine);
}

test('a full window of excluded pages reports unknown health, not inapplicable', async () => {
  expect(await coverage(49, false)).toMatchObject({ status: 'ok' });
  expect(await coverage(50, true)).toMatchObject({
    status: 'warn',
    details: { health: 'unknown', sampled: 0, limit: 50, exact: false },
  });
});
