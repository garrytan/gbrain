/** The chat list sync sends must skip the per-chat preview lookup the sync never reads. */
import { describe, expect, test } from 'bun:test';
import { imessageHelper } from '../src/core/apple/helper-client.ts';
import type { ConnectorFetch } from '../src/core/connectors/client.ts';

describe('imessage threads request', () => {
  test('asks the helper not to compute last-message previews', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as ConnectorFetch;
    await imessageHelper({ sourceId: 'test', port: 47001, token: 'tok', fetchImpl }).threads();
    expect(urls.length).toBe(1);
    expect(new URL(urls[0]!).searchParams.get('include_last_message')).toBe('false');
  });
});
