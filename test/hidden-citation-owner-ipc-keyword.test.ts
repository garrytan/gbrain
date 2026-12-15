/**
 * A remote keyword search through a second-process Rust owner must work and must not leak hidden citation text
 * (src/core/search/visible-keyword.ts, src/core/rust-engine/owner-ipc/client.ts, server.ts).
 *
 * 1. Protects: a remote caller's keyword and hybrid lexical reads on a client of a brain owner still answer, and answer
 *    exactly what the same read on the owner's own engine answers: the policy that hides a citation line whose source page the caller
 *    cannot read crosses the socket as a request for that policy, not as functions the socket refuses.
 * 2. Fails on: a client that forwards the function-valued visibleKeyword hook (engine_capability_missing), a client that drops
 *    the hook so the owner decides on raw rows, or an owner that rebuilds a hook that does not hide the citation.
 * 3. Existing coverage: hidden-citation-keyword-recall.test.ts runs the same reads on a local engine, rust-owner-ipc-remote.test.ts
 *    checks the remote read list on a recording fake; neither sends a policy-carrying keyword read over a real owner socket.
 * 4. Seam: a real owner socket serving a real engine; the client is a layer over that engine whose members go through
 *    installOwnerClient, as a second Rust process's are. No Rust addon is needed: the refusal under test is in the client codec.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { visibleKeywordFor } from '../src/core/search/visible-keyword.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import type { SearchOpts } from '../src/core/types.ts';
import { connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { serveOwnerEngine, type OwnerEngineServer } from '../src/core/rust-engine/owner-ipc/server.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';

const OWNER = 'owner-example', UNLISTED = 'unlisted-example', READER = 'reader-example';
const HIDDEN = 'notes/ipc-keyword-private', PARENT = 'people/ipc-keyword-parent';
const HIDDEN_WORD = 'canaryipchiddenword', PUBLIC_WORD = 'canaryipcpublicword', ABSENT_WORD = 'canaryipcabsentword';
type Auth = { token: string; principal: { kind: 'legacy_token'; id: string }; member: { id: string; groups: string[] }; scopes: string[]; sourceId: string; allowedSources: string[] };

for (const kind of testBackends()) {
  let engine: BrainEngine; let close: () => Promise<void>; let unlisted: Auth;
  let dir: string; let server: OwnerEngineServer; let client: BrainEngine; let undo: () => void;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const e = new PGLiteEngine(); await e.connect({ engine: 'pglite' } as never); await e.initSchema(); engine = e; close = () => e.disconnect(); }
    for (const member of [OWNER, READER, UNLISTED]) await addMember(engine, member);
    await setOwner(engine, OWNER); __resetPrivateVisibilityCacheForTests();
    const t = await mintLegacyToken(engine, { name: 'ipc-keyword-unlisted', scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: t.id }, { member: UNLISTED });
    unlisted = { token: t.token, principal: { kind: 'legacy_token', id: t.id }, member: { id: UNLISTED, groups: [] }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    await engine.putPage(HIDDEN, { type: 'note', title: 'Ipc keyword hidden', compiled_truth: 'hidden source', timeline: '', frontmatter: { readable_by: [OWNER, READER] } }, { sourceId: 'default' });
    const body = `${PUBLIC_WORD} xy\n\n- **2026-12-01** | ${HIDDEN} — ${HIDDEN_WORD}`;
    await engine.putPage(PARENT, { type: 'person', title: 'Ipc keyword parent', compiled_truth: body, timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await installFixtureChunks(engine, PARENT, [{ chunk_index: 0, chunk_text: body, chunk_source: 'compiled_truth', token_count: 20 }]);
    dir = mkdtempSync(join(tmpdir(), 'gbrain-owner-ipc-keyword-'));
    server = (await serveOwnerEngine(engine, join(dir, 'owner.sock')))!;
    // The client is the owner's engine with every forwarded member sent over the socket, as a second Rust process's engine is.
    client = Object.create(engine) as BrainEngine;
    undo = installOwnerClient(client, await connectOwner(server.socketPath));
  }, 180_000);
  afterAll(async () => { undo?.(); await server?.close(); rmSync(dir, { recursive: true, force: true }); await close(); });

  const read = async (on: BrainEngine, args: Record<string, unknown>, word: string) => {
    const out = await dispatchToolCall(on, 'search', { limit: 10, ...args, query: String(args.query).split('WORD').join(word) },
      { remote: true, transport: 'http', auth: unlisted, sourceId: 'default', takesHoldersAllowList: ['world'] } as never);
    return { error: out.isError === true, text: out.content.map(x => x.text).join('\n') };
  };

  // A remote search on a client that gets a row back still stops at members a remote caller may not send (readPageTrustRows on
  // master, listPageRefsByIds here), and its keyword count is unavailable, whatever this change does. So the whole-tool reads below
  // are the ones the policy on the owner empties: a word only a hidden citation holds must read as a word nothing holds.
  // The hybrid read's keyword count runs on the client, where it is unavailable for a word that has a hidden row to count (a remote
  // caller may not send the page reads the count needs), so only the rows are compared there.
  const shapes: Array<[string, Record<string, unknown>, boolean]> = [
    ['hybrid lexical arm', { query: 'WORD' }, false],
    ['an identifier probe', { query: 'WORD #412', match: 'keyword' }, true],
  ];
  for (const [label, args, sameAsAbsent] of shapes) {
    test(`${label}: a client of an owner answers a hidden-only word as it answers a word nothing holds (${kind})`, async () => {
      const viaOwner = await read(client, args, HIDDEN_WORD);
      expect(viaOwner.error ? viaOwner.text : false).toBe(false);
      expect(viaOwner.text).not.toContain(HIDDEN_WORD);
      const absent = await read(client, args, ABSENT_WORD);
      expect(absent.error).toBe(false);
      expect(viaOwner.text.startsWith('[]')).toBe(true);
      if (sameAsAbsent) expect(viaOwner.text.split(HIDDEN_WORD).join('WORD')).toBe(absent.text.split(ABSENT_WORD).join('WORD'));
    }, 180_000);
  }

  // The members themselves, under the hook a remote caller's search builds on the client: what comes back is what the owner's own
  // engine returns under the same hook, with the parent's readable text kept and the hidden citation line cut out of it.
  const hookOn = (on: BrainEngine) => visibleKeywordFor({ engine: on, remote: true } as unknown as OperationContext).visibleKeyword!;
  const asUnlisted = <T>(fn: () => Promise<T>): Promise<T> => withRemoteCaller(true, () => withCallerAccess({ identity: [UNLISTED], privateReadableSources: [], privateFactSources: [] }, fn));
  const searchOpts = (on: BrainEngine): SearchOpts => ({ limit: 10, excludePrivate: true, requireSafeChunks: true, visibleKeyword: hookOn(on) });

  test(`searchKeyword through a client returns the owner's rows under the policy, the hidden citation cut out (${kind})`, async () => {
    const viaOwner = await asUnlisted(() => client.searchKeyword(PUBLIC_WORD, searchOpts(client)));
    const direct = await asUnlisted(() => engine.searchKeyword(PUBLIC_WORD, searchOpts(engine)));
    expect(viaOwner.map(r => r.slug)).toContain(PARENT);
    expect(JSON.stringify(viaOwner)).not.toContain(HIDDEN_WORD);
    expect(viaOwner).toEqual(direct);
    // Without the policy the same read holds the hidden word: the policy is what removed it.
    expect(JSON.stringify(await engine.searchKeyword(PUBLIC_WORD, { limit: 10 }))).toContain(HIDDEN_WORD);
    expect(await asUnlisted(() => client.searchKeyword(HIDDEN_WORD, searchOpts(client)))).toEqual(await asUnlisted(() => client.searchKeyword(ABSENT_WORD, searchOpts(client))));
  }, 180_000);

  test(`searchKeywordPages through a client accepts the policy a remote caller's search carries (${kind})`, async () => {
    const pages = await asUnlisted(() => client.searchKeywordPages(PUBLIC_WORD, searchOpts(client), { limit: 11 }));
    expect(pages.map(r => r.slug)).toContain(PARENT);
    expect(pages).toEqual(await asUnlisted(() => engine.searchKeywordPages(PUBLIC_WORD, searchOpts(engine), { limit: 11 })));
  }, 180_000);
}
