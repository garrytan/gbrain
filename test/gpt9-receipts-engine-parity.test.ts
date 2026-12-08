/**
 * GPT finding 7 runs through real PGLite, isolated Postgres, and the Rust
 * addon. Finding 9 runs where memory_proposals exists (PGLite and Postgres).
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { linkMember } from '../src/core/access/actor.ts';
import { approveMemoryProposal } from '../src/core/persistence/memory-proposals.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { withMemberClaim } from '../src/core/member-claim.ts';
import { remoteMemberPolicy } from '../src/core/rust-engine/served/remote-member-policy.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { openRustBrain, closeRustBrain, createRustSource } from './engine-parity/rust-arm.ts';

const arms = ['pglite', 'postgres', 'rust'] as const;
type Arm = typeof arms[number];
const RECEIPT_OPS = ['get_write_request', 'cancel_write_request', 'list_write_requests'];
const ATTEST_OPS = [...RECEIPT_OPS, 'memory_propose'];
const ALICE = 'alice@receipt.test';
const BOB = 'bob@receipt.test';

// One PGLite engine for the file, wiped before each case that takes it (test/helpers/reset-pglite.ts).
let pglite: PGLiteEngine;
beforeAll(async () => {
  pglite = new PGLiteEngine();
  await pglite.connect({}); await pglite.initSchema();
}, 120_000);
afterAll(async () => { await pglite.disconnect(); });
async function open(arm: Arm): Promise<{ engine: BrainEngine; close(): Promise<void> }> {
  if (arm === 'postgres') return isolatedPersistencePostgres(process.env.GBRAIN_TEST_DATABASE_URL!);
  if (arm === 'rust') {
    const { engine, dir } = await openRustBrain();
    return { engine: engine as unknown as BrainEngine, close: async () => { await closeRustBrain(engine); rmSync(dir, { recursive: true, force: true }); } };
  }
  await resetPgliteState(pglite);
  return { engine: pglite, close: async () => {} };
}

const reader = <T>(claim: object, fn: () => Promise<T>) => withRemoteCaller(true, () =>
  withCallerAccess({ identity: [], audience: null, audienceIdentities: [], hidePrivate: true }, () => withMemberClaim(claim as never, fn)));

for (const arm of arms) {
  test(`${arm}: scalar source claim refuses retrieval events outside its source`, async () => {
    const { engine, close } = await open(arm);
    try {
      if (arm === 'rust') await createRustSource(engine, 'other', {});
      else await engine.executeRaw("INSERT INTO sources(id, name) VALUES('other', 'other')");
      await engine.putPage('notes/outside', { type: 'note', title: 'Outside', compiled_truth: 'Public body', timeline: '', frontmatter: {} }, { sourceId: 'other' });
      const event = { id: 'ans_01ARZ3NDEKTSV4RRFFQ69G5FB0', client_id: 'gpt9-client', op: 'query',
        pages: [{ source_id: 'other', slug: 'notes/outside', content_hash: null, rank: 0, cited: true }], links: [] };
      const invoke = (member: string, ...args: unknown[]) => remoteMemberPolicy(engine, member,
        async function(this: any, ...a: unknown[]) { return this[member](...a); })(...args);
      const outcome = await reader({ clientId: 'gpt9-client', sourceId: 'default', allowedSources: null }, () =>
        invoke('insertRetrievalEvents', [event])).then(() => 'accepted', (e: any) => e.code);
      expect({ outcome, stored: (await engine.readRetrievalEvent(event.id)) !== null }).toEqual({ outcome: 'permission_denied', stored: false });
    } finally { await close(); }
  }, 180_000);

  if (arm === 'rust') {
    test.skip('rust: approved proposal receipt listing — capability gap: Rust has no memory_proposals persistence model', () => {});
    continue;
  }
  test(`${arm}: approved memory proposal appears only in its proposer's receipt list after grant revoke`, async () => {
    const { engine, close } = await open(arm);
    try {
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine,
        transaction: (fn: (sql: ReturnType<typeof sqlQueryForEngine>) => Promise<unknown>) => engine.transaction(tx => fn(sqlQueryForEngine(tx))) } as never);
      await addMember(engine, 'alice-example'); await addMember(engine, 'bob-example');
      await linkMember(engine, 'alice-example', 'qm', ALICE); await linkMember(engine, 'bob-example', 'qm', BOB);
      await importFromContent(engine, 'companies/acme-example', '---\ntype: company\ntitle: C\n---\n# C\n', { sourceId: 'default', noEmbed: true });
      const qm = await provider.registerClientManual('qm-t', ['client_credentials'], 'read write', [], 'default');
      await bindCredential(engine, { kind: 'client', id: qm.clientId }, { attestActor: 'qm', attestOps: ATTEST_OPS });
      await engine.executeRaw('UPDATE oauth_clients SET allowed_operations=$2, attest_ops=$3 WHERE client_id=$1', [qm.clientId, ['memory_propose'], ATTEST_OPS]);
      const bearer = (await provider.exchangeClientCredentials(qm.clientId, qm.clientSecret!)).access_token;
      const call = async (actor: string, op: string, params: Record<string, unknown>) => JSON.parse((await dispatchToolCall(engine, op, params,
        { remote: true, transport: 'http', auth: await provider.verifyAccessToken(bearer), sourceId: 'default', actor: { header: actor }, takesHoldersAllowList: ['world'] } as never)).content[0]!.text) as any;
      const propose = (actor: string, key: string) => call(actor, 'memory_propose',
        { idempotency_key: key, kind: 'timeline', target: 'companies/acme-example', date: '2026-10-30', summary: key, source: 's' });
      const approved = (await propose(ALICE, `approved-${arm}`)).request_id;
      const held = (await propose(ALICE, `held-${arm}`)).request_id;
      await approveMemoryProposal({ engine, config: { engine: engine.kind }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never, approved, { decidedBy: 'owner', waitMs: 30_000 });
      const memoryWrite = (await call(ALICE, 'memory_write', { idempotency_key: `write-${arm}`, facts: [{ fact: 'A receipt scope control.', provenance: 'test' }] })).request_id;
      await engine.executeRaw('UPDATE oauth_clients SET allowed_operations=$2, attest_ops=$3 WHERE client_id=$1', [qm.clientId, RECEIPT_OPS, ATTEST_OPS]);
      const mine = await call(ALICE, 'list_write_requests', { source_id: 'default' });
      const page = await call(ALICE, 'list_write_requests', { source_id: 'default', limit: 1 });
      const other = await call(BOB, 'list_write_requests', { source_id: 'default' });
      const ids = (mine.requests as Array<{ request_id: string }>).map(row => row.request_id);
      expect(ids).toContain(approved);
      expect(ids).not.toContain(held);
      expect(ids).not.toContain(memoryWrite);
      expect({ ids: (page.requests as Array<{ request_id: string }>).map(row => row.request_id), next: page.next })
        .toEqual({ ids: [approved], next: null });
      expect((other.requests as Array<{ request_id: string }>).map(row => row.request_id)).not.toContain(approved);
    } finally { await disposePersistenceConsumer(engine); await close(); }
  }, 180_000);
}
