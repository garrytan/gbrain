import { expect, test } from 'bun:test';
import { parseConversation } from '../../src/core/conversation-parser/parse.ts';
import { parseMarkdown } from '../../src/core/markdown.ts';
import { renderSlackDay } from '../../src/core/slack/render.ts';
import { slackTs } from '../helpers/slack-fixture.ts';

function timestamps(markdown: string) {
  const page = {
    ...parseMarkdown(markdown),
    id: 1, source_id: 'default', created_at: new Date(0), updated_at: new Date(0),
  };
  return parseConversation(page.compiled_truth, { page, noPolish: true, noFallback: true })
    .messages.map(message => message.timestamp);
}

test.each([
  ['America/Los_Angeles', '2026-06-15T17:30:00Z'],
  ['Asia/Tokyo', '2026-06-15T01:30:00Z'],
  ['UTC', '2026-06-15T10:30:00Z'],
])('Slack day in %s preserves the message instant', (timezone, instant) => {
  const markdown = renderSlackDay({
    day: '2026-06-15', timezone,
    channel: { id: 'C1', name: 'general', isPrivate: false, isArchived: false },
    account: { teamId: 'T1', enterpriseId: null, team: 'Example', botUserId: 'B1' },
    messages: [{ ts: slackTs(Date.parse(instant)), text: 'Review tomorrow.' }],
    replies: new Map(), users: {}, privateOnly: false, skip: [],
  });
  expect(timestamps(markdown)).toEqual([instant]);
});

test('iMessage anchors in the same format retain local time', () => {
  const markdown = [
    '---', 'type: imessage', 'connector: imessage', 'timezone: Asia/Tokyo', '---',
    '**Participant** (2026-06-15 10:30 AM): Review tomorrow.',
  ].join('\n');
  expect(timestamps(markdown)).toEqual(['2026-06-15T01:30:00Z']);
});
