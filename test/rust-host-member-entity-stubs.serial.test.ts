/**
 * Multi-user Rust brain, the brain host's own `gbrain serve --http`: the stub pages extract_entities creates for a
 * member's key.
 *
 * Mode: the brain is created and seeded with the switch off (members, the owner member, tokens, the source page), then
 * reopened with GBRAIN_RUST_MULTIUSER=1 set in-run, as test/rust-host-member-reads.serial.test.ts does.
 *
 * 1. Protects: a member's new stub takes the readers put_page gives a page that member creates (the member alone), so
 *    the member reads it back and another member does not; and a stub never replaces a private page the owner writes
 *    at its slug while the call runs, after the call's own checks: before the import writes, or before the direct-write
 *    fallback writes. A member's reads hide that page, so only the store's check of the stored row can refuse it.
 * 2. Fails when: the stub carries no readers or other readers, the member cannot read it back, another member can, the
 *    raced page's text or label changes, or the raced name reports anything but a skip as not found.
 * 3. Existing coverage: test/extract-entities-member-stubs.test.ts covers the same contract on PGLite, whose reads in a
 *    member's call are not filtered by the store; the engine-parity served arm stops member keys before the handler.
 * 4. Seam: the real app (buildServeHttpApp), the real bearer check, the real store session. The owner's page is written
 *    from inside the member's call, in the async context captured before the call (outside the member's session).
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import express from 'express';
import type { Server } from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServeHttpApp } from '../src/commands/serve-http.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { hashToken } from '../src/core/utils.ts';
import { drainProjections } from '../src/core/page-state/projections.ts';
import { loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const SOURCE = 'notes/lunch';
const saved = process.env.GBRAIN_RUST_MULTIUSER;
let dir = '';
let engine: RustEngine;
let http: Server;
let port = 0;

async function token(name: string, secret: string, member: string, scopes: string[]): Promise<void> {
  const row = { name, token_hash: hashToken(secret), scopes, permissions: {}, member_id: member };
  await (engine as unknown as { insertAccessToken(r: unknown): Promise<unknown> }).insertAccessToken(row);
}

async function callMcp(bearer: string, name: string, args: Record<string, unknown>) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST',
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
  const raw = await response.text();
  let body: { result?: { isError?: boolean; content?: Array<{ text: string }> }; error?: { message?: string } } = {};
  try { body = JSON.parse(raw.startsWith('event:') ? raw.split('\ndata: ')[1]!.split('\n')[0]! : raw); } catch { /* not JSON */ }
  const text = body.result?.content?.map(c => c.text).join('') ?? body.error?.message ?? '';
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* plain */ }
  return { isError: body.result?.isError === true || body.error !== undefined, text, json };
}

const entitiesOf = (r: { json: any; text: string }) =>
  Array.isArray(r.json?.entities) ? r.json.entities.map((e: any) => ({ slug: e.slug, action: e.action, skipped: e.skipped_reason ?? null })) : r.text;

/** The stub-relevant part of a page as stored, read by this process (the brain's owner, outside any member session). */
async function stored(slug: string) {
  const p = await engine.getPage(slug);
  return p && { text: p.compiled_truth, visibility: p.frontmatter?.visibility ?? null, readers: p.frontmatter?.readable_by ?? null };
}

/**
 * The owner writes a private page at `slug` right after the import's own read of the slug (the read before its write
 * transaction), from the async context captured here, outside the member's session. `failImport` then fails that
 * import, so the direct-write fallback runs.
 */
function ownerPageAppearsAfterImportRead(slug: string, text: string, title: string, failImport: boolean) {
  const asOwner = AsyncLocalStorage.snapshot();
  const original = engine.getPage;
  const state = { raced: false };
  const spy = spyOn(engine, 'getPage').mockImplementation(async function (this: unknown, s: string, opts?: any) {
    const found = await original.call(this, s, opts);
    if (state.raced || this !== engine || s !== slug || opts?.includeDeleted !== true) return found;
    state.raced = true;
    await asOwner(() => engine.putPage(slug, { type: 'person', title, compiled_truth: text, timeline: '', frontmatter: { visibility: 'private' } } as never));
    if (failImport) throw new Error('injected import pipeline failure');
    return found;
  });
  return { state, restore: () => spy.mockRestore() };
}

describeAddon('the brain host\'s own serve --http on a multi-user Rust brain: a member\'s extract_entities stubs', () => {
  beforeAll(async () => {
    delete process.env.GBRAIN_RUST_MULTIUSER;
    const addon = await loadRustArmAddon();
    dir = mkdtempSync(join(tmpdir(), 'gbrain-rust-host-stubs-'));
    engine = openRustEngine({ addon, databasePath: join(dir, 'db') });
    await engine.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
    for (const id of ['owner-example', 'alice-example', 'bob-example']) {
      await engine.insertAccessMember({ id, displayName: null, email: null, kind: 'person' as never, groups: [], bindTokenId: null });
    }
    await engine.setConfig('access.owner_member', 'owner-example');
    await token('owner-key', 'secret-owner', 'owner-example', ['read', 'write']);
    await token('alice-key', 'secret-alice', 'alice-example', ['read', 'write']);
    await token('bob-key', 'secret-bob', 'bob-example', ['read', 'write']);
    await engine.putPage(SOURCE, { type: 'note', title: 'Lunch', compiled_truth: 'Lunch notes.', timeline: '', frontmatter: {} } as never);
    await drainProjections(engine as never);
    await engine.disconnect();
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    await engine.connect({ engine: 'rust', database_path: join(dir, 'db') } as never);
    const app = express();
    http = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
    port = (http.address() as { port: number }).port;
    await buildServeHttpApp(app, engine as never, { port, tokenTtl: 3600, enableDcr: false, publicUrl: `http://127.0.0.1:${port}` } as never);
  }, 120_000);

  afterAll(async () => {
    http?.closeAllConnections();
    await new Promise<void>(r => (http ? http.close(() => r()) : r()));
    await engine?.disconnect().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  });

  test('the store is multi-user and the source page reads for alice-example', async () => {
    const open = await callMcp('secret-alice', 'get_page', { slug: SOURCE });
    expect({ multiuser: engine.openStore('host-member-stubs').multiuser, source: open.text.includes('Lunch notes.') }).toEqual({ multiuser: true, source: true });
  });

  test('alice-example\'s new stub is readable by her alone: she reads it back and bob-example does not', async () => {
    const slug = 'people/ada-example';
    const reply = await callMcp('secret-alice', 'extract_entities', { text: 'Lunch with Ada Example went well.', source_slug: SOURCE });
    const alice = await callMcp('secret-alice', 'get_page', { slug });
    const bob = await callMcp('secret-bob', 'get_page', { slug });
    expect({ reply: entitiesOf(reply), readers: (await stored(slug))?.readers ?? null, alice: alice.text.includes('Ada Example'), bob: bob.text.includes('Ada Example') })
      .toEqual({ reply: [{ slug, action: 'created', skipped: null }], readers: ['member:alice-example'], alice: true, bob: false });
  }, 120_000);

  for (const [label, failImport, slug, name] of [
    ['before the import writes', false, 'people/una-example', 'Una Example'],
    ['before the direct-write fallback writes', true, 'people/vic-example', 'Vic Example'],
  ] as const) {
    test(`an owner's private page written ${label} keeps its text and its label`, async () => {
      const text = `${name} private notes the owner wrote`;
      const race = ownerPageAppearsAfterImportRead(slug, text, name, failImport);
      try {
        const reply = await callMcp('secret-alice', 'extract_entities', { text: `Lunch with ${name} went well.`, source_slug: SOURCE });
        expect(race.state.raced).toBe(true);
        expect({ reply: entitiesOf(reply), page: await stored(slug) }).toEqual({
          reply: [{ slug, action: 'skipped', skipped: 'page_not_found' }],
          page: { text, visibility: 'private', readers: null } });
      } finally { race.restore(); }
    }, 120_000);
  }
});
