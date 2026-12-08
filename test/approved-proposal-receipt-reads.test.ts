/**
 * An approved memory proposal's receipt stays readable by its proposer, and a disabled coworker never breaks the list.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: after the owner approves a memory_propose request, the person who proposed it reads it with
 *    get_write_request under a credential that now holds only receipt operations (the original memory_propose grant is
 *    gone), and still reads it after memory_propose is dropped from the credential's attest operations (the same OV8
 *    rule that already keeps a held proposal readable). list_write_requests never throws when another person's request
 *    belongs to a member that was disabled, and shows the caller nothing of that person's requests.
 *  - Regression: the receipt check replayed the approved write's memory_propose authority against the credential's
 *    current grants, so a proposer got not_found (receipt-only grant) or actor_not_attested (attest revoked) for their own
 *    approved request, and a disabled coworker's row made the list throw actor_unlinked.
 *  - Why existing coverage misses it: qm-memory-propose pins the held-proposal read after a revoke and the list under a
 *    grant that still names memory_propose, never the approved receipt under a receipt-only grant or a disabled coworker.
 *  - Seam: none. PGLite, the MCP dispatcher, the OAuth provider, the member store and the owner approval.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { addMember, bindCredential, disableMember } from '../src/core/access/members.ts';
import { linkMember } from '../src/core/access/actor.ts';
import { approveMemoryProposal } from '../src/core/persistence/memory-proposals.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';

const RECEIPT_OPS = ['get_write_request', 'cancel_write_request', 'list_write_requests'];
const ATTEST_OPS = ['cancel_write_request', 'get_write_request', 'list_write_requests', 'memory_propose'];
const ALICE = 'alice@acme.test';
const BOB = 'bob@acme.test';

let engine: PGLiteEngine;
let clientId: string;
let bearer: string;
let aliceRequest: string;
let bobRequest: string;

const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine,
  transaction: (fn: (sql: ReturnType<typeof sqlQueryForEngine>) => Promise<unknown>) => engine.transaction(tx => fn(sqlQueryForEngine(tx))) } as never);
const setGrants = (allowed: string[] | null, attest: string[]) => engine.executeRaw(
  'UPDATE oauth_clients SET allowed_operations = $2, attest_ops = $3 WHERE client_id = $1', [clientId, allowed, attest]);

/** One call as the QM system: the bearer authenticates the credential, `actor` names the person it speaks for. */
async function callQm(actor: string, op: string, params: Record<string, unknown>) {
  const out = await dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth: await provider().verifyAccessToken(bearer),
    sourceId: 'default', actor: { header: actor }, takesHoldersAllowList: ['world'] } as never);
  return JSON.parse(out.content[0]!.text) as Record<string, any>;
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await addMember(engine, 'alice-example');
  await addMember(engine, 'bob-example');
  await linkMember(engine, 'alice-example', 'qm', ALICE);
  await linkMember(engine, 'bob-example', 'qm', BOB);
  for (const slug of ['companies/acme-example', 'companies/globex-example']) {
    await importFromContent(engine, slug, '---\ntype: company\ntitle: C\n---\n# C\n\n## Timeline\n- 2026-01-01 Init\n', { sourceId: 'default', noEmbed: true });
  }
  const qm = await provider().registerClientManual('qm-t', ['client_credentials'], 'read write', [], 'default');
  clientId = qm.clientId;
  await bindCredential(engine, { kind: 'client', id: clientId }, { attestActor: 'qm', attestOps: ATTEST_OPS });
  await setGrants(['memory_propose'], ATTEST_OPS);
  bearer = (await provider().exchangeClientCredentials(clientId, qm.clientSecret!)).access_token;
  const propose = (actor: string, key: string, target: string) => callQm(actor, 'memory_propose',
    { idempotency_key: key, kind: 'timeline', target, date: '2026-10-30', summary: key, source: 's' });
  aliceRequest = (await propose(ALICE, 'k1', 'companies/acme-example')).request_id;
  bobRequest = (await propose(BOB, 'k2', 'companies/globex-example')).request_id;
  const owner = { engine, config: { engine: 'pglite' }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never;
  for (const id of [aliceRequest, bobRequest]) await approveMemoryProposal(owner, id, { decidedBy: 'owner', waitMs: 30_000 });
}, 180_000);
afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine?.disconnect();
});

describe('approved proposal receipts', () => {
  test('the proposer reads their approved request under a receipt-only grant, and nobody else does', async () => {
    await setGrants(RECEIPT_OPS, ATTEST_OPS);
    const own = await callQm(ALICE, 'get_write_request', { request_id: aliceRequest });
    expect({ code: own.code, id: own.request_id, state: own.state }).toEqual({ code: undefined, id: aliceRequest, state: 'committed' });
    expect((await callQm(BOB, 'get_write_request', { request_id: aliceRequest })).code).toBe('not_found');
    expect((await callQm(ALICE, 'list_write_requests', { source_id: 'default' })).requests
      .map((row: { request_id: string }) => row.request_id)).toContain(aliceRequest);
  }, 60_000);

  test('the proposer still reads it after memory_propose leaves the credential\'s attest operations', async () => {
    await setGrants(null, ['get_write_request', 'list_write_requests']);
    const own = await callQm(ALICE, 'get_write_request', { request_id: aliceRequest });
    expect({ code: own.code, id: own.request_id, state: own.state }).toEqual({ code: undefined, id: aliceRequest, state: 'committed' });
    expect((await callQm(BOB, 'get_write_request', { request_id: aliceRequest })).code).toBe('not_found');
    // An actor whose attest right is gone entirely still gets the typed refusal, never a receipt.
    await setGrants(null, ['memory_recall']);
    expect((await callQm(ALICE, 'get_write_request', { request_id: aliceRequest })).code).toBe('actor_not_attested');
  }, 60_000);

  test('list_write_requests answers while a coworker\'s member is disabled and shows nothing of their requests', async () => {
    await setGrants(null, ['get_write_request', 'list_write_requests', 'memory_propose']);
    const before = await callQm(ALICE, 'list_write_requests', { source_id: 'default' });
    expect(before.code).toBeUndefined();
    await disableMember(engine, 'bob-example');
    const during = await callQm(ALICE, 'list_write_requests', { source_id: 'default' });
    expect(during.code).toBeUndefined();
    const ids = (during.requests as Array<{ request_id: string }>).map(r => r.request_id);
    expect(ids).not.toContain(bobRequest);
    expect(ids).toEqual((before.requests as Array<{ request_id: string }>).map(r => r.request_id));
  }, 60_000);
});
