/** A credential rebound from one member must not authorize a stale snapshot as its replacement. */
import { expect, test, beforeAll, afterAll } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

const ALICE = 'alice-example';
const BOB = 'bob-example';
const TARGET = 'notes/bob-restricted';
const RECEIPT_PAGE = 'notes/alice-receipt';

type Auth = {
  token: string;
  principal: { kind: 'legacy_token'; id: string };
  member: { id: string; groups: string[] };
  scopes: string[];
  sourceId: string;
  allowedSources: string[];
};

// One shared PGLite engine for the file's PGLite arm (created in beforeAll,
// disconnected in afterAll); each test gets fresh per-test data via
// resetPgliteState. Each PostgreSQL test gets its own isolated database.
let pgliteEngine: PGLiteEngine;

beforeAll(async () => {
  pgliteEngine = new PGLiteEngine();
  await pgliteEngine.connect({ engine: 'pglite' } as never);
  await pgliteEngine.initSchema();
}, 180_000);

afterAll(async () => {
  await pgliteEngine?.disconnect();
});

async function open(kind: 'pglite' | 'postgres'): Promise<{ engine: BrainEngine; close(): Promise<void> }> {
  if (kind === 'postgres') return isolatedPersistencePostgres(process.env.DATABASE_URL!);
  await resetPgliteState(pgliteEngine);
  return { engine: pgliteEngine, close: async () => {} };
}

async function call(engine: BrainEngine, auth: Auth, name: string, params: Record<string, unknown>) {
  const out = await dispatchToolCall(engine, name, params, {
    remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'],
  } as never);
  const text = out.content.map(part => part.text).join('\n');
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text); } catch { /* text result */ }
  return { isError: out.isError === true, text, body };
}

for (const kind of testBackends()) {
  test(`stale member snapshot cannot add tags after a credential rebind (${kind})`, async () => {
    const { engine, close } = await open(kind);
    try {
      await addMember(engine, ALICE);
      await addMember(engine, BOB);
      const minted = await mintLegacyToken(engine, { name: `stale-rebind-${kind}`, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: ALICE });
      const stale: Auth = {
        token: minted.token, principal: { kind: 'legacy_token', id: minted.id }, member: { id: ALICE, groups: [] },
        scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'],
      };
      await engine.putPage(TARGET, {
        type: 'note', title: 'Bob restricted', compiled_truth: 'Bob only body.', timeline: '', frontmatter: { readable_by: [BOB] },
      }, { sourceId: 'default' });
      // A separate, honestly bound Bob credential creates a real receipt before
      // the stale Alice snapshot is rebound to Bob.
      const bobToken = await mintLegacyToken(engine, { name: `receipt-owner-${kind}`, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: bobToken.id }, { member: BOB });
      const bob: Auth = { token: bobToken.token, principal: { kind: 'legacy_token', id: bobToken.id }, member: { id: BOB, groups: [] }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
      const receipt = await call(engine, bob, 'add_tag', { slug: TARGET, tag: 'bob-receipt' });
      expect(receipt.isError).toBe(false);
      const receiptId = String(receipt.body.request_id);
      expect(receiptId.length).toBeGreaterThan(10);
      // A receipt the same credential made while it was honestly bound to Alice, on a page anyone may edit.
      await engine.putPage('notes/stale-rebind-open', {
        type: 'note', title: 'Open page', compiled_truth: 'Open body.', timeline: '', frontmatter: {},
      }, { sourceId: 'default' });
      const own = await call(engine, stale, 'add_tag', { slug: 'notes/stale-rebind-open', tag: 'alice-receipt' });
      expect(own.isError).toBe(false);
      const ownId = String(own.body.request_id);
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: BOB });

      // After the rebind, the stale snapshot cannot read its own pre-rebind receipt, and the listing omits it.
      const readOwn = await call(engine, stale, 'get_write_request', { request_id: ownId });
      const listed = await call(engine, stale, 'list_write_requests', {});
      expect({ request: [readOwn.isError, readOwn.body.code], listsOwn: listed.text.includes(ownId) })
        .toEqual({ request: [true, 'not_found'], listsOwn: false });

      const readRequest = await call(engine, stale, 'get_write_request', { request_id: receiptId });
      const listRequests = await call(engine, stale, 'list_write_requests', {});
      expect({ request: [readRequest.isError, readRequest.body.code], list: [listRequests.isError, listRequests.body.code] })
        .toEqual({ request: [true, 'not_found'], list: [false, undefined] });

      // Every write from the stale Alice snapshot is refused by name, before anything lands on Bob's page.
      const before = await engine.readPageSnapshot(TARGET, { sourceId: 'default' });
      const addTag = await call(engine, stale, 'add_tag', { slug: TARGET, tag: 'stale-rebind-tag' });
      const edit = await call(engine, stale, 'edit_page', { slug: TARGET, expected_revision: before!.revision, edits: [{ old_text: 'Bob only body.', new_text: 'Changed.' }] });
      const remove = await call(engine, stale, 'delete_page', { slug: TARGET, expected_revision: before!.revision });
      expect({ tag: [addTag.isError, addTag.body.code], edit: [edit.isError, edit.body.code], delete: [remove.isError, remove.body.code] })
        .toEqual({ tag: [true, 'permission_denied'], edit: [true, 'permission_denied'], delete: [true, 'permission_denied'] });
      const [tag] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM tags t JOIN pages p ON p.id = t.page_id WHERE p.slug = $1 AND t.tag = $2', [TARGET, 'stale-rebind-tag']);
      expect(tag?.n).toBe(0);
      const after = await engine.getPage(TARGET, { sourceId: 'default' });
      expect({ revision: (await engine.readPageSnapshot(TARGET, { sourceId: 'default' }))!.revision, body: after?.compiled_truth })
        .toEqual({ revision: before!.revision, body: 'Bob only body.' });

      // The same credential with an honest Bob snapshot still writes.
      const honest: Auth = { ...stale, member: { id: BOB, groups: [] } };
      const allowed = await call(engine, honest, 'add_tag', { slug: TARGET, tag: 'honest-rebind-tag' });
      expect({ isError: allowed.isError, code: allowed.body.code }).toEqual({ isError: false, code: undefined });
    } finally {
      await close();
    }
  }, 180_000);
}

for (const kind of testBackends()) {
  test(`an honest unbound credential snapshot still writes (${kind})`, async () => {
    const { engine, close } = await open(kind);
    try {
      const minted = await mintLegacyToken(engine, { name: `unbound-${kind}`, scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      const unbound = { token: minted.token, principal: { kind: 'legacy_token', id: minted.id }, member: null, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
      await engine.putPage('notes/open-page', { type: 'note', title: 'Open', compiled_truth: 'Open body.', timeline: '' }, { sourceId: 'default' });
      const out = await call(engine, unbound as never, 'add_tag', { slug: 'notes/open-page', tag: 'unbound-tag' });
      expect({ isError: out.isError, code: out.body.code }).toEqual({ isError: false, code: undefined });
      // A snapshot that claims a member for an unbound credential is refused.
      await addMember(engine, ALICE);
      const claims = await call(engine, { ...unbound, member: { id: ALICE, groups: [] } } as never, 'add_tag', { slug: 'notes/open-page', tag: 'claimed-tag' });
      expect({ isError: claims.isError, code: claims.body.code }).toEqual({ isError: true, code: 'permission_denied' });
    } finally {
      await close();
    }
  }, 180_000);
}
