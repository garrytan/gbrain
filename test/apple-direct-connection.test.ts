/**
 * Every call to GBrain Helper goes straight to the address it is given, whatever the environment says, and a redirect is
 * never followed. Each test runs the real client against two local servers; every id, token and contact is made up.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { appleContactsHelper } from '../src/core/apple/contacts-client.ts';
import { CONTACTS_WRITE_ROUTE, sendContactsBatch } from '../src/core/apple/contacts-write-client.ts';
import { directFetch } from '../src/core/apple/direct-fetch.ts';
import { imessageHelper } from '../src/core/apple/helper-client.ts';
import { withEnv } from './helpers/with-env.ts';

const TOKEN = ['tok', 'fixture', 'direct'].join('-');
const elsewhere: string[] = [];
const seen: Array<{ method: string; path: string; authorization: string; body: string }> = [];
let helper: ReturnType<typeof Bun.serve>;
let other: ReturnType<typeof Bun.serve>;
let answer: () => Response;

beforeAll(() => {
  other = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) { elsewhere.push(req.url); return Response.json({ data: [], meta: {} }); } });
  helper = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    seen.push({ method: req.method, path: new URL(req.url).pathname, authorization: req.headers.get('authorization') ?? '', body: await req.text() });
    return answer();
  } });
});
afterAll(() => { helper.stop(true); other.stop(true); });
beforeEach(() => { elsewhere.length = 0; seen.length = 0; });

const cfg = () => ({ helperHost: '127.0.0.1', helperPort: helper.port as number, proxy: undefined });
const calls: Record<string, { ok: unknown; path: string; run: () => Promise<unknown> }> = {
  'iMessage sync': { ok: { data: [], meta: {} }, path: '/v1/imessage/threads',
    run: () => imessageHelper({ sourceId: 's', port: helper.port as number, token: TOKEN }).threads() },
  'reading Contacts': { ok: { data: [], meta: { next_cursor: 'c1', more: false, full: true } }, path: '/v1/contacts/changes',
    run: () => appleContactsHelper({ sourceId: 's', cfg: cfg(), token: TOKEN, retryDelaysMs: [] }).changes(null) },
  'changing Contacts': { ok: { data: { batch: 'b-1', journal: 'j-1', results: [{ key: 'k1', op: 'fill', status: 'applied', id: 'card-a', reason: null }], stopped: null, side_effects: 'all', next: null } }, path: CONTACTS_WRITE_ROUTE,
    run: () => sendContactsBatch({ sourceId: 's', cfg: cfg(), batch: 'b-1', countryCode: '1', retryDelaysMs: [], auth: { kind: 'enrich', token: TOKEN },
      changes: [{ op: 'fill', key: 'k1', emails: [{ label: 'work', value: 'alice@example.invalid' }] }] as never }) },
};

function detour(): Record<string, string | undefined> {
  const url = `http://127.0.0.1:${other.port}`;
  return { HTTP_PROXY: url, http_proxy: url, HTTPS_PROXY: url, https_proxy: url, ALL_PROXY: url, all_proxy: url, NO_PROXY: undefined, no_proxy: undefined };
}

for (const [name, call] of Object.entries(calls)) {
  describe(name, () => {
    test('connects straight to the helper', async () => {
      answer = () => Response.json(call.ok);
      const failure = await withEnv(detour(), () => call.run()).then(() => null, (error: unknown) => error);
      expect(elsewhere).toEqual([]);
      expect(failure).toBeNull();
      expect(seen).toHaveLength(1);
      expect(seen[0]!.path).toBe(call.path);
      expect(seen[0]!.authorization).toBe(`Bearer ${TOKEN}`);
    });

    test('does not follow a redirect', async () => {
      answer = () => new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${other.port}/` } });
      const failure = await call.run().then(() => null, (error: unknown) => error);
      expect(failure).not.toBeNull();
      expect(elsewhere).toEqual([]);
      expect(seen).toHaveLength(1);
    });
  });
}

test('a caller that gives up stops the request, before the answer and during it', async () => {
  const address = `http://127.0.0.1:${helper.port}/`;
  const gone = new AbortController();
  gone.abort(new Error('gave up'));
  await expect(directFetch(address, { signal: gone.signal })).rejects.toThrow('gave up');
  expect(seen).toHaveLength(0);
  answer = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('first')); } }));
  const during = new AbortController();
  const response = await directFetch(address, { signal: during.signal });
  const reader = response.body!.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
  during.abort(new Error('gave up'));
  await expect(reader.read()).rejects.toThrow('gave up');
});

describe('on a Mac, a request to the Mac itself', () => {
  let folder: string;
  beforeAll(() => { folder = mkdtempSync(join(tmpdir(), 'apple-listener-')); });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const init = { headers: { authorization: `Bearer ${TOKEN}` } };
  /** A stand-in for lsof that prints `lines` when it is asked about this user and the helper's port, and nothing otherwise. */
  const mac = (lines: string, platform = 'darwin') => {
    const lsof = join(folder, 'lsof');
    writeFileSync(lsof, `#!/bin/sh\ncase "$*" in *"-u ${process.getuid!()} -iTCP:${helper.port} -sTCP:LISTEN"*) printf '${lines}';; *) exit 1;; esac\n`, { mode: 0o755 });
    return { platform, lsof };
  };

  test('is sent when this user\'s program listens at that address', async () => {
    answer = () => Response.json({ ok: true });
    for (const host of ['127.0.0.1', 'localhost']) {
      const response = await directFetch(`http://${host}:${helper.port}/`, init, mac(`p1\\nf3\\nn127.0.0.1:${helper.port}\\n`));
      expect(response.status).toBe(200);
    }
    expect(seen.map(s => s.authorization)).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
  });

  test('is not sent when this user has no program there, only at another address, or it cannot be checked', async () => {
    for (const setup of [() => mac(''), () => mac(`p1\\nf3\\nn*:${helper.port}\\n`), () => ({ platform: 'darwin', lsof: join(folder, 'missing') })]) {
      await expect(directFetch(`http://127.0.0.1:${helper.port}/`, init, setup())).rejects.toThrow('no program of the current macOS user is listening');
    }
    expect(seen).toHaveLength(0);
  });

  test('a helper on another Mac, and other systems, are not checked', async () => {
    answer = () => Response.json({ ok: true });
    expect((await directFetch(`http://127.0.0.1:${helper.port}/`, init, mac('', 'linux'))).status).toBe(200);
    await expect(directFetch(`http://0.0.0.0:1/`, init, mac(''))).rejects.not.toThrow('current macOS user');
  });
});
