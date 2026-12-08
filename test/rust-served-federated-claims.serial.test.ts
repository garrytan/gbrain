/**
 * The member claim of a caller on a brain with federated sources (multi-user lane L3, ruling EMBER-L3-noclaim item 2,
 * docs/designs/rust-engine/multi-user-server.md "Slice g2"): a served client sends the claim member-claim.ts memberClaimOf
 * builds, and the brain server narrows each member's source argument to that claim. The claim must be no narrower and no
 * wider than the sources the same operation reads in process (ops/context.ts sourceScopeOpts, federatedSearchScope).
 *
 * Mode: the owner opens multi-user on each route, `env` (GBRAIN_RUST_MULTIUSER=1 set in-run) and `config` (the brain's
 * `engine.multiuser` row, the variable unset); the test asserts the store reports `multiuser: true`.
 *
 * 1. Protects (the same operation through the served client and in process, on both routes):
 *    - a caller with no source grant reads a federated source unqualified and by name, and never a source that opted out
 *      of federation;
 *    - a guarded read with an explicit empty source grant reads no sources, even
 *      when its credential reports no grant and the transport threads the federated set;
 *    - served scoped reads equal in-process answers; the unsupported unqualified twin read stays refused;
 *    - a guarded member (listOpenLoops) sent under each caller's claim reads exactly the sources the caller's operations
 *      read in process (federatedSearchScope), since get_page and list_pages read through unguarded members.
 * 2. Fails on: a claim that leaves the federated set out for a caller with no grant (the served answer reads less), or
 *    adds it for an empty grant (the served answer reads more).
 * 3. Seam: none below the engine: a real owner, a real v3 listener, a real served client, the real dispatch on both.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { noGrantFederatedScope } from '../src/core/source-resolver.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { federatedSearchScope } from '../src/core/ops/context.ts';
import { memberClaimOf, withMemberClaim } from '../src/core/member-claim.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { createRustSource, loadRustArmAddon, rustArmAddonPath, RUST_MULTIUSER_CONFIG_KEY } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const TOKEN = 'federated-claims-owner-token';
const NOTE = (title: string) => ({ type: 'note', title, compiled_truth: `${title} text.`, timeline: '', frontmatter: {} }) as never;
let dir = '';
let owner: RustEngine;
let listener: ServedListener;
let client: RustEngine;

type Row = Record<string, unknown>;
/** A remote caller's auth: no source grant, or an empty one. */
const NO_GRANT = { token: '', clientId: 'fed-client', principal: { kind: 'oauth_client', id: 'fed-client' }, scopes: ['read'], sourceId: 'default', hasSourceGrant: false };
const EMPTY_GRANT = { ...NO_GRANT, allowedSources: [], hasSourceGrant: true };
/** An empty grant on a credential that reports no grant, so the transport still threads the federated set. */
const EMPTY_LIST = { ...NO_GRANT, allowedSources: [] };
type Auth = typeof NO_GRANT | typeof EMPTY_GRANT | typeof EMPTY_LIST;
const READS: ReadonlyArray<[string, string, Row]> = [
  ['a federated page by name', 'get_page', { slug: 'notes/fed', source_id: 'fed' }],
  ['an opted-out page by name', 'get_page', { slug: 'notes/alone', source_id: 'alone' }],
  ['a federated page unqualified', 'get_page', { slug: 'notes/fed' }],
  ['every page unqualified', 'list_pages', {}],
];

/** One read as a remote caller with `auth` on `engine`: the page's source and slug, the listed pages, or the error code. */
async function read(engine: RustEngine, op: string, params: Row, auth: Auth): Promise<unknown> {
  const localFederatedSourceIds = await noGrantFederatedScope(owner as unknown as BrainEngine, auth.hasSourceGrant, auth.sourceId);
  const out = await dispatchToolCall(engine as unknown as BrainEngine, op, { ...params }, { remote: true, transport: 'http', auth, sourceId: auth.sourceId,
    takesHoldersAllowList: ['world'], ...(localFederatedSourceIds ? { localFederatedSourceIds } : {}) } as never);
  const text = out.content.map(c => c.text).join('\n');
  let json: unknown = null;
  // An error is pretty-printed JSON; a page answer is one JSON line, and a first call can append a notice line after it.
  for (const candidate of [text, text.split('\n')[0]!]) {
    try { json = JSON.parse(candidate); break; } catch { /* the next form */ }
  }
  const j = (json ?? {}) as Row;
  if (out.isError === true) return `error:${String(j.code ?? j.error ?? text.slice(0, 80))}`;
  if (op === 'get_page') return `${String(j.source_id)}/${String(j.slug)}`;
  const rows = (Array.isArray(json) ? json : (j.pages ?? [])) as Row[];
  return rows.map(r => `${String(r.source_id ?? '?')}/${String(r.slug)}`).sort();
}
const readAll = async (engine: RustEngine, auth: Auth) => {
  const got: Record<string, unknown> = {};
  for (const [label, op, params] of READS) got[label] = await read(engine, op, params, auth);
  return got;
};

for (const route of ['env', 'config'] as const) describeAddon(`the member claim on a brain with federated sources (${route} route)`, () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), `gbrain-federated-claims-${route}-`));
    if (route === 'env') process.env.GBRAIN_RUST_MULTIUSER = '1';
    else {
      delete process.env.GBRAIN_RUST_MULTIUSER;
      const seed = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir });
      await seed.connect({ engine: 'rust', database_path: dir } as never);
      await seed.setConfig(RUST_MULTIUSER_CONFIG_KEY, 'true');
      await seed.disconnect();
    }
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: {
      verify: {
        verify: async (_engine, t) => { if (t !== TOKEN) throw new Error('Invalid token'); return { principal: { kind: 'legacy_token', id: 'owner' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null }; },
        ownerIds: async () => new Set(['owner']),
      },
    } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    expect(owner.multiuser).toBe(true);
    await createRustSource(owner, 'fed', { federated: true });
    await createRustSource(owner, 'alone', { federated: false });
    await owner.putPage('notes/home', NOTE('Home'), { sourceId: 'default' });
    await owner.putPage('notes/fed', NOTE('Fed'), { sourceId: 'fed' });
    await owner.putPage('notes/alone', NOTE('Alone'), { sourceId: 'alone' });
    for (const sourceId of ['default', 'fed', 'alone']) {
      await owner.upsertOpenLoop({ sourceId, dedupKey: `loop-${sourceId}`, loopType: 'unanswered_inbound', summary: `A ${sourceId} loop`, evidence: [], detector: 'manual' });
    }
    await owner.insertOauthClient({ client_id: 'fed-client', client_name: 'fed-client', scope: 'read', source_id: 'default' } as never);
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
    client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, served: { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: TOKEN } });
    await client.connect({ engine: 'rust', database_path: dir } as never);
  }, 120_000);

  afterAll(async () => {
    await client?.disconnect().catch(() => undefined);
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('served answers retain scoped denials and refuse the unsupported unqualified twin read', async () => {
    const local = { noGrant: await readAll(owner, NO_GRANT), emptyGrant: await readAll(owner, EMPTY_GRANT), emptyList: await readAll(owner, EMPTY_LIST) };
    const served = { noGrant: await readAll(client, NO_GRANT), emptyGrant: await readAll(client, EMPTY_GRANT), emptyList: await readAll(client, EMPTY_LIST) };
    expect(served).toEqual({ ...local, noGrant: { ...local.noGrant, 'a federated page unqualified': 'error:engine_capability_missing' } });
    // The in-process answers the claim must match: no grant reads the federated set, an empty grant its own source only.
    expect(local).toEqual({
      noGrant: { 'a federated page by name': 'fed/notes/fed', 'an opted-out page by name': 'error:permission_denied', 'a federated page unqualified': 'fed/notes/fed', 'every page unqualified': ['default/notes/home', 'fed/notes/fed'] },
      emptyGrant: { 'a federated page by name': 'error:permission_denied', 'an opted-out page by name': 'error:permission_denied', 'a federated page unqualified': 'error:page_not_found', 'every page unqualified': ['default/notes/home'] },
      emptyList: { 'a federated page by name': 'error:permission_denied', 'an opted-out page by name': 'error:permission_denied', 'a federated page unqualified': 'error:page_not_found', 'every page unqualified': ['default/notes/home'] },
    });
  }, 120_000);

  // get_page and list_pages read through members that keep their a1-arg-guards.tsv rows (readPageSnapshot, listPages), so
  // the claim does not narrow them; a guarded member shows the claim itself. Each caller's claim must admit exactly the
  // sources its claim admits: a missing grant uses federation; an explicit empty grant admits none.
  test('a guarded member reads the federated set without a grant and no sources for an explicit empty grant', async () => {
    const ALL = ['default', 'fed', 'alone'];
    const got: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    const claims: Record<string, unknown> = {};
    for (const [label, auth] of [['no grant', NO_GRANT], ['empty grant', EMPTY_GRANT], ['empty list, federated set threaded', EMPTY_LIST]] as const) {
      const localFederatedSourceIds = await noGrantFederatedScope(owner as unknown as BrainEngine, auth.hasSourceGrant, auth.sourceId);
      const ctx = { remote: true, auth, sourceId: auth.sourceId, ...(localFederatedSourceIds ? { localFederatedSourceIds } : {}) };
      const scope = federatedSearchScope(ctx as never);
      const inProcess = scope.sourceIds ?? (scope.sourceId !== undefined ? [scope.sourceId] : []);
      const claim = memberClaimOf(ctx);
      claims[label] = claim?.allowedSources;
      const loops = await withRemoteCaller(true, () => withCallerAccess({ identity: [], audience: null, audienceIdentities: [] } as never,
        () => withMemberClaim(claim, () => client.listOpenLoops({ sourceIds: ALL }))));
      got[label] = loops.map(r => r.source_id).sort();
      want[label] = 'allowedSources' in auth ? [] : ALL.filter(id => inProcess.includes(id)).sort();
    }
    expect(got).toEqual(want);
    expect(want).toEqual({ 'no grant': ['default', 'fed'], 'empty grant': [], 'empty list, federated set threaded': [] });
    expect(claims).toEqual({ 'no grant': ['default', 'fed'], 'empty grant': [], 'empty list, federated set threaded': [] });
  }, 120_000);
});
