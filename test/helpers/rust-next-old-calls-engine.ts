/** A call that an agent sends again with its old request_id changes nothing, also after `gbrain engine move` and `gbrain engine back`. Made-up pages, real commands. GBRAIN_TEST_RUST_NEXT_BIN is the absolute path of a built gbrain-engine. */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { emptyDatabase } from './empty-database.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!, url = process.env.GBRAIN_TEST_COPY_DATABASE_URL, homes: string[] = [];
const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_SOURCE: _c, ...rest } = process.env as Record<string, string>;
const envOf = (home: string) => ({ ...rest, HOME: home, GBRAIN_HOME: home, GBRAIN_RUST_NEXT_BIN: PROGRAM });
async function gbrain(home: string, args: string[], stdin = '') {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: envOf(home), stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}
async function ok(home: string, args: string[], stdin?: string): Promise<string> {
  const { out, err, code } = await gbrain(home, args, stdin);
  expect(code, `gbrain ${args.join(' ')}\n${out}${err}`).toBe(0);
  return out;
}
async function brain(): Promise<string> {
  const home = mkdtempSync(join(tmpdir(), 'mc-'));
  homes.push(home);
  if (url) await emptyDatabase(url);
  await ok(home, ['init', ...(url ? ['--url', url] : ['--pglite']), '--no-embedding', '--non-interactive']);
  return home;
}
const move = (home: string) => ok(home, ['engine', 'move', '--to', join(home, 'rust'), '--leave-out', 'proposals']);
/** An agent over `gbrain serve`. A refusal comes back as text. */
async function agent<T>(home: string, what: (call: (tool: string, args: Record<string, unknown>) => Promise<any>) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'an-agent', version: '1' });
  await client.connect(new StdioClientTransport({ command: 'bun', args: ['--no-env-file', 'src/cli.ts', 'serve'], env: envOf(home), stderr: 'ignore' }));
  try {
    return await what(async (name, args) => { const said = await client.callTool({ name, arguments: args }) as { content: Array<{ text: string }> }; try { return JSON.parse(said.content[0]!.text); } catch { return said.content[0]!.text; } });
  } finally { await client.close(); }
}
afterAll(async () => { for (const home of homes) { await Bun.spawn([PROGRAM, 'stop', join(home, 'rust')], { stdout: 'ignore', stderr: 'ignore' }).exited; rmSync(home, { recursive: true, force: true }); } });

const page = (title: string, text: string) => `---\ntitle: ${title}\ntype: note\n---\n\n${text}\n`;
async function now(home: string) {
  const read = async (slug: string) => { const { out, code } = await gbrain(home, ['get', slug]); return code ? 'not there' : out.trim().split('\n').at(-1); };
  const facts = JSON.parse(await ok(home, ['recall', '--entity', 'people/ben', '--json'])).facts as Array<{ fact: string }>;
  return { ben: facts.map(f => f.fact).sort(), harbour: await read('notes/harbour'), lighthouse: await read('notes/lighthouse'), pier: await read('notes/pier') };
}

type Call = Parameters<Parameters<typeof agent>[1]>[0];
/** On a busy machine a save can be accepted and still be pending when its answer comes. The same call with the same request_id then gets the result. */
async function settled(call: Call, [name, args]: [string, Record<string, unknown>]) {
  const same = { request_id: crypto.randomUUID(), ...args };
  for (let n = 0; ; n++) {
    const said = await call(name, same);
    if (n === 90 || !['write_pending', 'unavailable'].includes(said?.code)) return said;
    await Bun.sleep(1000);
  }
}
async function done(call: Call, name: string, args: Record<string, unknown>) {
  const said = await settled(call, [name, args]);
  expect(typeof said?.status, `${name}: ${JSON.stringify(said)}`).toBe('string');
  return said;
}

describe.skipIf(!PROGRAM)('an old call sent again changes nothing', () => {
  for (const when of ['in a brain that never moved', 'after engine move', 'after engine back']) test(when, async () => {
    const home = await brain();
    if (when === 'after engine back') await move(home);
    const old: Array<[string, Record<string, unknown>]> = [
      ['remember', { fact: 'Ben has his birthday on 3 March', entity: 'people/ben', provenance: 'chat', request_id: 'old-call-1' }],
      ['put_page', { slug: 'notes/harbour', content: page('Harbour', 'It opens at six.'), force: true, request_id: 'old-call-2' }],
      ['put_page', { slug: 'notes/lighthouse', content: page('Lighthouse', 'A lighthouse.'), force: true, request_id: 'old-call-3' }],
      ['delete_page', { slug: 'notes/pier', force: true, request_id: 'old-call-4' }],
    ];
    await agent(home, async call => {
      await done(call, 'put_page', { slug: 'people/ben', content: page('Ben', 'A friend.') });
      await done(call, 'put_page', { slug: 'notes/pier', content: page('Pier', 'The old pier.') });
      const { id } = await done(call, ...old[0]!);
      for (const one of old.slice(1)) await done(call, ...one);
      // Somebody changes the same things since.
      await done(call, 'remember', { fact: 'Ben has his birthday on 5 May', entity: 'people/ben', provenance: 'chat', replaces: String(id) });
      await done(call, 'put_page', { slug: 'notes/harbour', content: page('Harbour', 'It opens at seven.'), force: true });
      await done(call, 'delete_page', { slug: 'notes/lighthouse', force: true });
      await done(call, 'put_page', { slug: 'notes/pier', content: page('Pier', 'The new pier.'), force: true });
    });
    if (when === 'after engine move') await move(home);
    if (when === 'after engine back') await ok(home, ['engine', 'back']);
    const newest = { ben: ['Ben has his birthday on 5 May'], harbour: 'It opens at seven.', lighthouse: 'not there', pier: 'The new pier.' };
    expect(await now(home)).toEqual(newest);
    await agent(home, async call => {
      for (const one of old) await settled(call, one);
      // Whoever asks first isn't told to send it again.
      for (const [, { request_id }] of old) expect(JSON.stringify(await call('get_write_request', { request_id }))).not.toContain('not_found');
    });
    expect(await now(home)).toEqual(newest);
  }, 600_000);
});
