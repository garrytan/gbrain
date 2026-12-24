import { expect, test } from 'bun:test';
import { GmailClient } from '../src/core/google/google-clients.ts';
import { renderThreadPage } from '../src/core/google/google-render.ts';

function part(mimeType: string, text: string) {
  return { mimeType, body: { data: Buffer.from(text).toString('base64url') } };
}

const blank = part('text/plain', '\r\n');
const html = part('text/html', '<p>From markup</p>');
const plain = part('text/plain', 'From plain text');

test.each([
  { name: 'blank plain part before HTML', parts: [blank, html], expected: 'From markup' },
  { name: 'blank plain part after HTML', parts: [html, blank], expected: 'From markup' },
  { name: 'nonblank plain part after HTML', parts: [html, plain], expected: 'From plain text' },
  { name: 'blank plain part alone', parts: [blank], expected: '_empty message_' },
])('rendered Gmail body with $name', async ({ parts, expected }) => {
  const tokens = { getAccessToken: async () => 'synthetic', forceRefresh: async () => 'synthetic' };
  const client = new GmailClient(tokens, async () => Response.json({
    id: 'abcdef',
    messages: [{ id: '123abc', payload: { mimeType: 'multipart/alternative', parts } }],
  }));
  const thread = await client.getThread('abcdef', '');
  expect(renderThreadPage(thread)?.markdown).toContain(expected);
});
