/**
 * GST-3747: the CLI and a real serve --http agree on personal sources: quin's --as preview and a real serve --http.
 *
 * 1. Protects: `gbrain <read> --as quin-example` previews exactly what quin's key reads over a real `gbrain serve --http`:
 *    another member's personal source is out of get (named and unnamed), search, query, find and --source __all__, the
 *    member's own personal source stays, and the owner's and pat's keys read what their members preview. Naming another
 *    member's personal source over HTTP is refused with permission_denied unless the key's grant names it.
 * 2. Fails when: --as shows a personal source quin's key does not read (or hides one it does), or a member key reads another
 *    member's personal source over HTTP.
 * 3. Existing coverage: test/access-member-personal-sources.test.ts (in-process dispatch, PGLite and Postgres),
 *    test/access-as.serial.test.ts (--as readers and privacy). The three access-member-personal-sources*.serial files
 *    split one suite so each stays well under the serial runner's per-file cap (GST-3002).
 * 4. Real seams: src/cli.ts as subprocesses on a keyless repo-less PGLite brain set up with the documented commands
 *    (test/helpers/personal-sources-cli.ts), then a real `gbrain serve --http` answering MCP tools/call over fetch.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { PERSONAL_KEYS, PERSONAL_PAGES, personalReads, readNames, readingExactly, type PersonalKey } from './helpers/personal-sources-fixture.ts';
import { CLI, personalSourcesBrain, type PersonalSourcesBrain } from './helpers/personal-sources-cli.ts';

let brain: PersonalSourcesBrain;
const previewSeen: Record<string, Record<string, PersonalKey[]>> = {};

beforeAll(async () => { brain = await personalSourcesBrain({ tokens: true }); }, 300_000);
afterAll(() => brain?.cleanup());

describe('--as previews personal sources the way member keys read them (repo-less PGLite)', () => {
  test('--as quin-example reads its own personal source and never another member\'s', async () => {
    previewSeen['quin-example'] = await brain.previewSeenBy('quin-example');
    expect(previewSeen['quin-example']).toEqual(readingExactly(['quin', 'team']));
  }, 300_000);
});

describe('a real serve --http reads personal sources the way --as previewed them', () => {
  let server: ChildProcess | undefined;
  let base = '';

  async function call(token: string, name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const body = await res.text();
    const data = body.split('\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6)).pop() ?? body;
    const result = (JSON.parse(data) as { result?: { isError?: boolean; content?: Array<{ text: string }> } }).result ?? {};
    return { isError: result.isError === true, text: (result.content ?? []).map(c => c.text).join('\n') };
  }

  async function keySeenBy(token: string): Promise<Record<string, PersonalKey[]>> {
    const out: Record<string, PersonalKey[]> = {};
    for (const key of PERSONAL_KEYS) {
      for (const [label, op, params] of personalReads(key)) {
        const { text } = await call(token, op, params);
        (out[label] ??= []);
        if (readNames(label, text, key)) out[label]!.push(key);
      }
    }
    return out;
  }

  beforeAll(async () => {
    const port = await new Promise<number>((done, fail) => {
      const s = createServer();
      s.once('error', fail);
      s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => done(p)); });
    });
    base = `http://127.0.0.1:${port}`;
    server = spawn('bun', ['run', CLI, 'serve', '--http', '--bind', '127.0.0.1', '--port', String(port), '--public-url', base], { cwd: brain.root, env: brain.env(), stdio: ['ignore', 'pipe', 'pipe'] });
    let serr = '';
    server.stderr?.on('data', (d: Buffer) => { serr += d.toString(); });
    for (let i = 0; i < 240; i++) {
      try { if ((await fetch(`${base}/health`)).ok) return; } catch { /* not up yet */ }
      await Bun.sleep(500);
    }
    throw new Error(`serve --http did not become ready:\n${serr}`);
  }, 180_000);

  afterAll(async () => {
    if (!server) return;
    server.kill('SIGTERM');
    await new Promise(done => { if (server!.exitCode !== null) done(null); else server!.once('exit', done); });
  });

  test('each member key reads exactly what --as previews for its member', async () => {
    const quin = await keySeenBy(brain.tokens['quin-key']!);
    expect(quin).toEqual(readingExactly(['quin', 'team']));
    expect(await keySeenBy(brain.tokens['pat-key']!)).toEqual(readingExactly(['pat', 'team']));
    expect(await keySeenBy(brain.tokens['owner-key']!)).toEqual(readingExactly(PERSONAL_KEYS));
    if (previewSeen['quin-example']) expect(quin).toEqual(previewSeen['quin-example']);
  }, 300_000);

  test('a member key naming another member\'s personal source is refused; a grant that names it keeps it', async () => {
    const named = await call(brain.tokens['quin-key']!, 'get_page', { slug: PERSONAL_PAGES.pat.slug, source_id: PERSONAL_PAGES.pat.source });
    expect(named.isError).toBe(true);
    expect(named.text).toContain('permission_denied');
    expect(named.text).not.toContain(PERSONAL_PAGES.pat.canary);
    const granted = await call(brain.tokens['quin-named']!, 'get_page', { slug: PERSONAL_PAGES.pat.slug, source_id: PERSONAL_PAGES.pat.source });
    expect(granted.text).toContain(PERSONAL_PAGES.pat.canary);
  }, 120_000);
});
