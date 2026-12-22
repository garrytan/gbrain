import { expect, test } from 'bun:test';
import { detectThreadLoop } from '../src/core/google/loop-detect.ts';
import type { GmailMessageMeta } from '../src/core/google/types.ts';

const sent = new Date('2026-06-01T12:00:00Z');
const fourDaysLater = new Date('2026-06-05T12:00:00Z');

function waitingOn(bodyText: string) {
  const message: GmailMessageMeta = {
    id: '1', threadId: '1', from: 'owner', fromAddress: 'owner',
    to: ['recipient'], cc: [], labelIds: ['SENT'], listUnsubscribe: false,
    dateIso: sent.toISOString(), internalDateMs: sent.getTime(), subject: 'Budget', bodyText,
  };
  const thread = { account: 'owner', threadId: message.threadId, messages: [message] };
  const verdict = detectThreadLoop(thread, new Set([thread.account]), fourDaysLater);
  return verdict.open.map(loop => [loop.loopType, loop.counterpartyEmail]);
}

test.each(['確認できますか？', 'هل يمكنك التأكيد؟'])('unanswered outbound question: %s', question => {
  expect(waitingOn(question)).toEqual([['unanswered_outbound', 'recipient']]);
  expect(waitingOn(`FYI\n\nBegin forwarded message:\n${question}`)).toEqual([]);
});
