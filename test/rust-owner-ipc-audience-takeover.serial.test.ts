/**
 * An on-behalf-of audience (the caller access record's `audience`) must reach the process that runs the call, on the
 * first try and after the brain's owner went away and this process took over or joined the next owner. The audience
 * is not a context key of a remote whole operation (served/remote-whole-ops.ts REMOTE_CONTEXT_KEYS): it rides in the
 * caller access record the client attaches to every frame, so a retry must attach it again.
 *
 * 1. Protects: a typed read and a remote whole operation sent to an owner carry the caller's audience; the same call
 *    sent again to the next owner (after the first owner closed) carries it too; a retry that dropped it would read as
 *    the member alone instead of the person the agent speaks for.
 * 2. Fails on: a retry (`rerun`, viaOwner) that runs outside the caller's access record.
 * 3. Seam: two real owner sockets over one fake brain whose reads and `runOperation` answer with the audience the owner
 *    side saw; a real client connection re-pointed to the second owner as RustEngine's takeover does.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { serveOwnerEngine } from '../src/core/rust-engine/owner-ipc/server.ts';
import { ownerSocketPath } from '../src/core/rust-engine/owner-ipc/protocol.ts';
import { registerServedConnection } from '../src/core/rust-engine/served/store-returning.ts';
import { ownerHandoff } from '../src/core/rust-engine/owner-ipc/routes.ts';
import { forwardRemoteWholeOperation } from '../src/core/rust-engine/owner-ipc/whole-op.ts';
import { callerAccessRecord, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { connectServed } from '../src/core/rust-engine/served/client.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { OWNER_TOKEN_IDS_CONFIG_KEY } from '../src/core/rust-engine/served/auth.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const AUDIENCE = ['member:bob-example'] as const;
const person = { identity: ['member:alice-example'], audience: [...AUDIENCE], hidePrivate: true } as never;
const seen = () => (callerAccessRecord()?.audience ?? null) as readonly string[] | null;

let dir = '';
const closers: Array<() => Promise<void> | void> = [];
const ran: Record<string, Array<readonly string[] | null>> = { first: [], second: [] };

let sockets = 0;
async function owner(name: 'first' | 'second') {
  const engine = { kind: 'rust', capabilities: new Set<string>(),
    getRecentSalience: async () => { ran[name]!.push(seen()); return []; } } as unknown as BrainEngine;
  const server = await serveOwnerEngine(engine, ownerSocketPath(join(dir, `${name}-${sockets++}.rust`)), {
    wholeOperations: { runOperation: async () => { ran[name]!.push(seen()); return { result: name, notices: [], logs: [] }; } },
    forwardedOperations: ['put_page'],
  } as never);
  if (!server) throw new Error('no socket');
  closers.push(() => server.close());
  return server;
}

/** A client engine on `first`'s socket that joins `second` when it finds the first closed, as the election does. */
async function clientWithTakeover(first: Awaited<ReturnType<typeof owner>>, second: Awaited<ReturnType<typeof owner>>) {
  const engine = { kind: 'rust', capabilities: new Set<string>() } as unknown as BrainEngine;
  const connection = await connectOwner(first.socketPath);
  let uninstall = () => {};
  const rejoin = async () => {
    const next = await connectOwner(second.socketPath);
    uninstall();
    uninstall = installOwnerClient(engine, next, { rejoin });
  };
  uninstall = installOwnerClient(engine, connection, { rejoin });
  closers.push(() => uninstall());
  return { engine, connection };
}

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-audience-takeover-')); });
afterAll(async () => {
  for (const close of closers.splice(0).reverse()) await Promise.resolve(close()).catch(() => undefined);
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('an on-behalf-of audience on a call sent to the brain owner', () => {
  test('a typed read carries the audience on the first try, and again to the next owner after the first one closed', async () => {
    ran.first = []; ran.second = [];
    const first = await owner('first');
    const second = await owner('second');
    const { engine, connection } = await clientWithTakeover(first, second);
    await withCallerAccess(person, () => (engine as unknown as { getRecentSalience(o: object): Promise<unknown> }).getRecentSalience({ excludePrivate: true }));
    await first.close();
    for (let i = 0; i < 500 && !connection.closed; i++) await Bun.sleep(10);
    await withCallerAccess(person, () => (engine as unknown as { getRecentSalience(o: object): Promise<unknown> }).getRecentSalience({ excludePrivate: true }));
    expect({ first: ran.first, second: ran.second }).toEqual({ first: [[...AUDIENCE]], second: [[...AUDIENCE]] });
  }, 30_000);

  test('a remote whole operation carries the audience to the owner on the first try', async () => {
    ran.first = []; ran.second = [];
    const first = await owner('first');
    const second = await owner('second');
    const { engine, connection } = await clientWithTakeover(first, second);
    const ctx = { engine, remote: true, transport: 'http', sourceId: 'default', auth: { clientId: 'bob-key', scopes: ['read', 'write'] } } as never;
    const send = () => withCallerAccess(person, () => forwardRemoteWholeOperation(ctx, 'put_page', { slug: 'notes/x', content: 'x' }));
    const before = await send().then(r => ({ ok: true as const, result: r.result }), (e: { code?: string; reason?: string }) => ({ ok: false as const, code: e.code, reason: e.reason }));
    await first.close();
    for (let i = 0; i < 500 && !connection.closed; i++) await Bun.sleep(10);
    expect({ before, firstSaw: ran.first }).toEqual({ before: { ok: true, result: 'first' }, firstSaw: [[...AUDIENCE]] });
  }, 30_000);

  /** A connection that answers its first request as an owner that is handing the brain over, and its second as the next owner. */
  function handingOver(seenBy: Array<readonly string[] | null>) {
    let calls = 0;
    return {
      hello: { t: 'hello', version: 3, pid: 1, kind: 'rust', capabilities: ['multi_writer'], serve: false },
      get closed() { return calls > 0; },
      request: async () => { calls++; seenBy.push(seen()); if (calls === 1) throw ownerHandoff('runOperation', 1); return { result: 'next', notices: [], logs: [] }; },
      pending: () => 0, close: () => {},
    };
  }

  test('a remote whole operation the owner handed over is sent again with the audience (the handoff retry)', async () => {
    const seenBy: Array<readonly string[] | null> = [];
    const engine = { kind: 'rust', capabilities: new Set(['served', 'multi_writer']) } as unknown as BrainEngine;
    registerServedConnection(engine, handingOver(seenBy));
    const ctx = { engine, remote: true, transport: 'http', sourceId: 'default', auth: { clientId: 'bob-key', scopes: ['read', 'write'] } } as never;
    const got = await withCallerAccess(person, () => forwardRemoteWholeOperation(ctx, 'put_page', { slug: 'notes/x', content: 'x' }));
    expect({ result: got.result, seenBy }).toEqual({ result: 'next', seenBy: [[...AUDIENCE], [...AUDIENCE]] });
  });

  test('a typed read the owner handed over is sent again with the audience (the viaOwner retry)', async () => {
    const seenBy: Array<readonly string[] | null> = [];
    const engine = { kind: 'rust', capabilities: new Set<string>() } as unknown as BrainEngine;
    const connection = handingOver(seenBy) as never;
    let uninstall = () => {};
    const rejoin = async () => {
      uninstall();
      (engine as unknown as Record<string, unknown>).getRecentSalience = async () => { seenBy.push(seen()); return ['next']; };
    };
    uninstall = installOwnerClient(engine, connection, { rejoin });
    const got = await withCallerAccess(person, () => (engine as unknown as { getRecentSalience(o: object): Promise<unknown> }).getRecentSalience({ excludePrivate: true }));
    expect({ got, seenBy }).toEqual({ got: ['next'], seenBy: [[...AUDIENCE], [...AUDIENCE]] });
  });
});

// ---- the real path: RustEngine takeovers over a real store ----

const ALICE = 'member:alice-example';
const BOB = 'member:bob-example';
/** An audience of two people: it reads a page only when each of them may (the store judges one readers test per identity). */
const twoPeople = { audience: [ALICE, BOB], audienceIdentities: [[ALICE], [BOB]] } as never;
const NOTE = (frontmatter: Record<string, unknown>) => ({ type: 'note', title: 'Note', compiled_truth: 'Body.', timeline: '', frontmatter }) as never;
const PAGES: Record<string, Record<string, unknown>> = {
  'people/both': { readable_by: [ALICE, BOB] }, 'people/alice': { readable_by: [ALICE] }, 'people/bob': { readable_by: [BOB] },
  'people/stranger': { readable_by: ['member:carol-example'] }, 'people/open': {},
};

/** The slugs the caller `access` reads as page snapshots on `engine`, null for one it may not read. */
async function snapshots(engine: RustEngine, access: object): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const slug of Object.keys(PAGES)) {
    out[slug] = await withCallerAccess(access as never, async () => (await engine.readPageSnapshot(slug, { sourceId: 'default', excludePrivate: true }))?.page.slug ?? null);
  }
  return out;
}

describeAddon('an on-behalf-of audience over a real store when the brain owner goes away and a process takes over', () => {
  const saved = process.env.GBRAIN_RUST_MULTIUSER;
  const engines: RustEngine[] = [];
  const dirs: string[] = [];
  afterAll(async () => {
    for (const e of engines.splice(0)) await e.disconnect().catch(() => undefined);
    for (const d of dirs) { rmSync(d, { recursive: true, force: true }); rmSync(`${d}.gbrain-owner.lock`, { force: true }); }
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  });

  async function brainProcess(dir: string): Promise<RustEngine> {
    const engine = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir });
    await engine.connect({ engine: 'rust', database_path: dir } as never);
    engines.push(engine);
    return engine;
  }

  for (const multiuser of ['1', '0'] as const) {
    test(`a typed read narrowed to an audience gives the first-try answer on a process that took the brain over and on one that joined it (multi-user ${multiuser === '1' ? 'on' : 'off'})`, async () => {
      process.env.GBRAIN_RUST_MULTIUSER = multiuser;
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-audience-real-'));
      dirs.push(dir);
      const first = await brainProcess(dir);
      const taker = await brainProcess(dir);
      const joiner = await brainProcess(dir);
      expect({ first: first.ownerRole, taker: taker.ownerRole, joiner: joiner.ownerRole }).toEqual({ first: 'owner', taker: 'client', joiner: 'client' });
      for (const [slug, frontmatter] of Object.entries(PAGES)) await first.putPage(slug, NOTE(frontmatter));
      // First try, through the first owner's socket: the audience reads only what both of its people may, so a page for one alone stays closed.
      const tried = await snapshots(joiner, twoPeople);
      expect(tried).toEqual({ 'people/both': 'people/both', 'people/alice': null, 'people/bob': null, 'people/stranger': null, 'people/open': 'people/open' });
      // A control that tells an audience from no audience: one person alone reads their own page.
      expect((await snapshots(joiner, { identity: [ALICE] }))['people/alice']).toBe('people/alice');
      expect((await snapshots(joiner, {}))['people/both']).toBeNull(); // a call that lost its audience would read this
      // The owner goes away. One process takes the brain over and runs the call itself; the other finds the first owner closed and joins the new one.
      await first.disconnect();
      const afterTakeover = await snapshots(taker, twoPeople);
      expect(taker.ownerRole).toBe('owner');
      const afterJoin = await snapshots(joiner, twoPeople);
      expect(joiner.ownerRole).toBe('client');
      expect({ afterTakeover, afterJoin }).toEqual({ afterTakeover: tried, afterJoin: tried });
    }, 120_000);
  }

  test('reads in flight when the owner exits (handed over, or lost) run again on the next owner under the same audience, none under another', async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-audience-inflight-'));
    dirs.push(dir);
    const first = await brainProcess(dir);
    const taker = await brainProcess(dir);
    const joiner = await brainProcess(dir);
    for (const [slug, frontmatter] of Object.entries(PAGES)) await first.putPage(slug, NOTE(frontmatter));
    const slugs = Object.keys(PAGES);
    const read = (engine: RustEngine, slug: string) => withCallerAccess(twoPeople, async () => ({ slug, got: (await engine.readPageSnapshot(slug, { sourceId: 'default', excludePrivate: true }))?.page.slug ?? null }));
    const calls = Array.from({ length: 60 }, (_, i) => read(i % 2 ? taker : joiner, slugs[i % slugs.length]!));
    const exited = first.disconnect();
    const answers = await Promise.all(calls);
    await exited;
    const allowed = new Set(['people/both', 'people/open']);
    // Every answer is what the audience reads: a page for one person alone is never in it, whichever owner answered.
    expect(answers.filter(a => a.got !== (allowed.has(a.slug) ? a.slug : null))).toEqual([]);
    expect(new Set([taker.ownerRole, joiner.ownerRole])).toEqual(new Set(['owner', 'client']));
  }, 120_000);

  // The served wire (protocol v3): the brain server a served client reaches goes away and a new one comes up at the same
  // address. The client's connection comes back by itself (served/client.ts reconnect); a whole operation the old
  // server handed over is sent again (forwardRemoteWholeOperation's rerun) and must reach the new one under the audience.
  test('a remote whole operation handed over by the brain server is sent again to the next server under the same audience', async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    const TOKEN = 'gbrain_audience_owner_token';
    let tokenId = '';
    const verify = { verify: async (_e: unknown, token: string) => {
      if (token !== TOKEN) throw new Error('Invalid token');
      return { principal: { kind: 'legacy_token', id: tokenId }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null } as never;
    } };
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-audience-served-'));
    dirs.push(dir);
    const seenBy: Record<string, Array<{ member: string; audience: readonly string[] | null }>> = { one: [], two: [] };
    const watch = (engine: RustEngine, name: 'one' | 'two') => {
      const record = engine as unknown as Record<string, unknown>;
      for (const member of ['getPage', 'readPageSnapshot', 'getTags', 'addTag', 'getPageMeta', 'listPageSlugs']) {
        const real = record[member];
        if (typeof real !== 'function') continue;
        record[member] = function (this: unknown, ...args: unknown[]) { seenBy[name]!.push({ member, audience: (callerAccessRecord()?.audience ?? null) as readonly string[] | null }); return (real as (...a: unknown[]) => unknown).apply(this, args); };
      }
    };
    const serving = async (name: 'one' | 'two', port: number, beforeConfig?: (engine: RustEngine) => Promise<void>) => {
      const engine = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: { verify } as never });
      await engine.connect({ engine: 'rust', database_path: dir } as never);
      engines.push(engine);
      expect(engine.ownerRole).toBe('owner');
      await beforeConfig?.(engine);
      await engine.setConfig(OWNER_TOKEN_IDS_CONFIG_KEY, JSON.stringify([tokenId]));
      watch(engine, name);
      return { engine, listener: await listenServed(engine.ownerServer()!, { host: '127.0.0.1', port }) };
    };
    // An agent key that may speak for two people (its stored may_act_for): the brain owner's server token, so its frames carry a narrowing record.
    const mintOn = async (engine: RustEngine) => {
      tokenId = (await mintLegacyToken(engine as never, { name: 'agent-key', scopes: ['read', 'write', 'admin'], takesHolders: ['world'], sourceGrant: ['default'] })).id;
      for (const id of ['alice-example', 'bob-example']) await addMember(engine as never, id);
      await bindCredential(engine as never, { kind: 'token', id: tokenId }, { mayActFor: [ALICE, BOB] });
    };
    const one = await serving('one', 0, mintOn);
    for (const [slug, frontmatter] of Object.entries(PAGES)) await one.engine.putPage(slug, NOTE(frontmatter));
    const port = one.listener.port;
    const url = `gbrain+tcp://127.0.0.1:${port}`;
    const stall = await connectServed(url, { token: TOKEN });
    const wire = await connectServed(url, { token: TOKEN });
    closers.push(() => { stall.close(); wire.close(); });
    const client = { kind: 'rust', capabilities: new Set<string>(['served', 'multi_writer']) } as unknown as BrainEngine;
    // What the connection answered each whole operation with, so the test can see the old server hand one over.
    const answered: string[] = [];
    registerServedConnection(client, {
      get hello() { return wire.hello; }, get caps() { return wire.caps; }, get closed() { return wire.closed; }, pending: () => wire.pending(), close: () => wire.close(),
      request: (kind: 'call' | 'fn', member: string, args: unknown[]) => wire.request(kind, member, args).then(
        r => { answered.push('ok'); return r; }, (e: { reason?: string; code?: string }) => { answered.push(e.reason ?? e.code ?? 'error'); throw e; }),
    });
    const ctx = { engine: client, remote: true, transport: 'http', sourceId: 'default', auth: { clientId: 'agent-key', principal: { kind: 'legacy_token', id: tokenId }, scopes: ['read', 'write'], sourceId: 'default' } } as never;
    type Outcome = { ok: true } | { ok: false; code?: string; reason?: string };
    // A whole write under the audience. (Its refusal of a readers list the writer may not set does not depend on the audience, so the\n    // test reads the audience the owner-side handler's engine reads saw: the spy in `watch`.)
    const put = (slug: string, readers: string[], access: object = twoPeople): Promise<Outcome> => withCallerAccess(access as never, () => forwardRemoteWholeOperation(ctx, 'put_page', { slug, content: `---\ntitle: Note\nreadable_by: [${readers.join(', ')}]\n---\nBody.` }))
      .then(() => ({ ok: true as const }), (e: { code?: string; reason?: string }) => ({ ok: false as const, code: e.code, reason: e.reason }));
    const first = { both: await put('people/new-first-both', [ALICE, BOB]), aliceOnly: await put('people/new-first-alice', [ALICE]) };
    expect(first.both).toEqual({ ok: true });
    const sawFirst = seenBy.one.filter(s => s.audience !== null).map(s => s.audience);
    seenBy.one = [];
    answered.length = 0;
    // A read the old server cannot finish keeps its drain open, so the next calls reach it while it hands over.
    let release = () => {};
    const gate = new Promise<void>(resolve => { release = resolve; });
    const realGetPage = (one.engine as unknown as { getPage(...a: unknown[]): Promise<unknown> }).getPage;
    (one.engine as unknown as Record<string, unknown>).getPage = async function (this: unknown, slug: unknown, ...rest: unknown[]) { if (slug === 'stall') await gate; return realGetPage.call(this, slug, ...rest); };
    const stalled = stall.request('call', 'getPage', ['stall', {}]).catch(() => undefined);
    await Bun.sleep(50);
    const closing = one.engine.disconnect();
    await Bun.sleep(100);
    const handedOver = [put('people/new-second-both', [ALICE, BOB]), put('people/new-second-alice', [ALICE])];
    await Bun.sleep(100);
    release();
    await stalled;
    await closing;
    await one.listener.close().catch(() => undefined);
    const two = await serving('two', port);
    const second = { both: await handedOver[0]!, aliceOnly: await handedOver[1]! };
    const sawSecond = seenBy.two.filter(s => s.audience !== null).map(s => s.audience);
    // The old server handed the calls over (they never ran there) and the next server ran them: same answers, and its handler read under the audience.
    expect({ handoffs: answered.filter(a => a === 'owner_handoff').length, ranOnNext: await two.engine.getPage('people/new-second-both') !== null, ranOnFirst: seenBy.one.some(s => s.audience !== null) })
      .toEqual({ handoffs: 2, ranOnNext: true, ranOnFirst: false });
    expect(second).toEqual(first);
    expect({ sawFirst: sawFirst.length > 0, sawSecond: sawSecond.length > 0 }).toEqual({ sawFirst: true, sawSecond: true });
    expect(new Set(sawSecond.map(a => JSON.stringify(a)))).toEqual(new Set(sawFirst.map(a => JSON.stringify(a))));
  }, 120_000);
});
