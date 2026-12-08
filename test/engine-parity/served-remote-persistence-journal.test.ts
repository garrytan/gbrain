/**
 * BrainEngine parity: the persistence and write-journal reads a remote write's admission and receipt reach, over the
 * served wire: the source membership and ledger rows (readSourceMembership, readLedgerSource), the journal limits
 * (readJournalLimitRows), the managed-mode rows (readManagedModeRows), the worktree binding (getWorktreeBinding), the
 * write grants of a legacy token and an OAuth client (readAccessTokenWriteGrant, readOAuthClientWriteGrant), a writer's
 * slug fence (readWriterSlugFence) and the write requests a principal made (readWriteRequestsByRequestIds).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) after a remote put_page
 *    by a legacy token, each read, called by a remote caller with no identity and by the remote member alice-example, with the
 *    member claim of the credential whose rows it reads, answers what PGLite answers in process for the same caller. A call
 *    with no member claim is refused principal_not_caller over the served wire. Ids, incarnations and times differ per arm and are
 *    replaced by placeholders; write requests compare as their receipt (receipts below); everything else compares byte for byte.
 *  - Regression: a served answer that differs from the in-process one (a grant read wrong, another principal's write
 *    request returned, a membership missing, or a refusal) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: persistence, import-path, write-misc, persistence-declaration, access-tokens,
 *    journal-typed-sites and credential-grant-writes call these members on the arm's own engine, and no served case calls
 *    them with a remote caller (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. The token is minted with mintLegacyToken, the OAuth clients are written with insertOauthClient, and the
 *    write is a remote put_page through dispatchToolCall; the reads run inside withRemoteCaller.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { memberClaimOf, withMemberClaim } from '../../src/core/member-claim.ts';
import { hostIdFor } from '../../src/core/persistence/identity.ts';
import { receiptFor } from '../../src/core/persistence/journal.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';
import { publicWriteReceipt } from '../../src/core/persistence/types.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms } from './harness.ts';
import { rustServedRequested } from './rust-arm.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example; privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;
/** The tokens' source grant: the sources the case reads membership and ledger rows of. */
const GRANT = ['work', 'elsewhere'];
/**
 * `as` with the member claim the credential `clientId` sends (operation-load.ts memberClaimOf): its client id is its legacy
 * token id or OAuth client id, its verified principal is that credential (`kind`), and its token grant is GRANT. A remote
 * write reads only its own credential's rows this way: the server matches the read to the claim's principal, kind and id.
 */
const own = (as: As, clientId: string, kind: 'legacy_token' | 'oauth_client' = 'legacy_token'): As => fn =>
  as(() => withMemberClaim(memberClaimOf({ auth: { clientId, principal: { kind, id: clientId }, allowedSources: GRANT }, sourceId: 'work' }), fn));
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?/g;
/** Keys in byte order, null and absent fields made one (the Rust store omits a null column). */
function canonical(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v != null).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, canonical(v)]));
  }
  return value;
}
/** The answer with per-arm ids, incarnations and times replaced by placeholders (each distinct uuid keeps its own name). */
function scrub(value: unknown, names: Map<string, string>): unknown {
  return JSON.parse(JSON.stringify(canonical(value) ?? null).replace(UUID, u => {
    const key = u.toLowerCase();
    if (!names.has(key)) names.set(key, `<uuid${names.size + 1}>`);
    return names.get(key)!;
  }).replace(ISO, '<time>'));
}

/**
 * Write-request rows as their receipt: the serializer get_write_request and `gbrain write-request --json` answer with
 * (publicReceipt in src/core/ops/persistence.ts: publicWriteReceipt(receiptFor(row)) plus operation, source_id and slug).
 * The raw row is not a caller contract: Postgres returns its BIGINT columns (intent_bytes, recovery_bytes, sequence,
 * terminal_reservation) as bigint where PGLite returns numbers, and its claim_phase diagnostic stamp also names the last
 * raw statement (last_sql); the receipt carries none of them, and its bytes match on both engines.
 * Loss, named: this served proof compares only the public receipt (plus the set of request ids). The raw-only columns
 * intent_bytes, recovery_bytes, sequence, terminal_reservation, claim_phase and the principal fields are not compared over the served wire.
 */
const receipts = (rows: WriteRequest[]) => rows.map(row => ({
  ...publicWriteReceipt(receiptFor(row, undefined, 0)), operation: row.operation, source_id: row.source_id, slug: row.slug,
}));

parityTest('a remote caller reads the persistence rows, write grants, slug fence and write requests of a remote write as the in-process read does', {
  methods: ['putPage', 'insertOauthClient', 'readSourceMembership', 'readLedgerSource', 'readJournalLimitRows', 'readManagedModeRows', 'getWorktreeBinding',
    'readAccessTokenWriteGrant', 'readOAuthClientWriteGrant', 'readWriterSlugFence', 'readWriteRequestsByRequestIds', 'readRequestEffects'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await createSource(engine, backend, 'work');
  await createSource(engine, backend, 'elsewhere');
  const writers = [];
  for (const name of ['writer', 'other-writer']) {
    const minted = await mintLegacyToken(engine, { name, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: GRANT });
    const auth = { token: minted.token, clientId: name, clientName: name, principal: { kind: 'legacy_token', id: minted.id }, member: null,
      readsUnscoped: true, scopes: ['read', 'write'], sourceId: 'work', allowedSources: GRANT, hasSourceGrant: true, takesHoldersAllowList: ['world'], attest: null };
    const put = await dispatchToolCall(engine, 'put_page', { slug: `notes/${name}`, content: `---\ntype: note\ntitle: ${name}\n---\nWritten by ${name}.` },
      { remote: true, transport: 'http', auth, sourceId: 'work', takesHoldersAllowList: ['world'] } as never);
    expect(put.isError ?? false).toBe(false);
    const body = JSON.parse(put.content[0]!.text!) as { request_id?: string };
    expect(body.request_id).toMatch(/^[0-9a-f-]{36}$/);
    writers.push({ id: minted.id, requestId: body.request_id! });
  }
  await engine.insertOauthClient({ client_id: 'client-writer', client_name: 'writer', scope: 'read write', source_id: 'work',
    bound_slug_prefixes: ['notes/*'], delegated_slug_prefixes: ['notes/shared/*'] });
  await engine.insertOauthClient({ client_id: 'client-deleted', client_name: 'deleted', scope: 'read write', source_id: 'work', deleted_at: new Date('2026-02-01T00:00:00Z') });
  const [mine, other] = writers as [{ id: string; requestId: string }, { id: string; requestId: string }];
  // A request keeps its whole terminal reservation while an effect is unfinished and trues it down when the last one
  // commits (COMPLETE_WRITE_SQL). put_page answers before the resident consumer drains its embedding and links effects,
  // and on the Rust arm that drain is still queued when the call returns, so wait until both requests have settled.
  for (const w of writers) {
    const [row] = await engine.readWriteRequestsByRequestIds('legacy_token', w.id, [w.requestId]) as Array<{ id: string }>;
    const deadline = Date.now() + 60_000;
    while ((await engine.readRequestEffects(row!.id)).some(e => e.state !== 'committed')) {
      if (Date.now() > deadline) throw new Error(`effects of ${w.requestId} did not settle in 60 s`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  const unknown = 'c0000000-0000-4000-8000-0000000000c9';
  // Each read runs as the credential it names (the token, the OAuth client, an unknown or deleted credential reading its own
  // empty grant), as a remote write's admission and receipt read their own rows.
  const read = async (as: As) => {
    const me = own(as, mine.id);
    const them = own(as, other.id);
    const client = (id: string) => own(as, id, 'oauth_client');
    return {
      membership: { work: await me(() => engine.readSourceMembership('work')), elsewhere: await me(() => engine.readSourceMembership('elsewhere')),
        missing: await me(() => engine.readSourceMembership('no-such-source')) },
      ledger: { work: await me(() => engine.readLedgerSource('work')), batch: await me(() => engine.readLedgerSource('work', { batch: true })),
        missing: await me(() => engine.readLedgerSource('no-such-source')) },
      limits: await me(() => engine.readJournalLimitRows()),
      modes: await me(() => engine.readManagedModeRows()),
      binding: { host: await me(() => engine.getWorktreeBinding('work', hostIdFor(engine))), anyHost: await me(() => engine.getWorktreeBinding('work', null)) },
      tokenGrant: { live: await me(() => engine.readAccessTokenWriteGrant(mine.id)), unknown: await own(as, unknown)(() => engine.readAccessTokenWriteGrant(unknown)) },
      clientGrant: { live: await client('client-writer')(() => engine.readOAuthClientWriteGrant('client-writer')),
        deleted: await client('client-deleted')(() => engine.readOAuthClientWriteGrant('client-deleted')),
        unknown: await client('no-such-client')(() => engine.readOAuthClientWriteGrant('no-such-client')) },
      fence: { token: await me(() => engine.readWriterSlugFence({ kind: 'legacy_token', id: mine.id })),
        delegated: await me(() => engine.readWriterSlugFence({ kind: 'legacy_token', id: mine.id }, { delegated: true })),
        client: await client('client-writer')(() => engine.readWriterSlugFence({ kind: 'oauth_client', id: 'client-writer' })),
        clientDelegated: await client('client-writer')(() => engine.readWriterSlugFence({ kind: 'oauth_client', id: 'client-writer' }, { delegated: true })),
        clientUnknown: await client('no-such-client')(() => engine.readWriterSlugFence({ kind: 'oauth_client', id: 'no-such-client' })) },
      requests: {
        mine: receipts(await me(() => engine.readWriteRequestsByRequestIds('legacy_token', mine.id, [mine.requestId, other.requestId, unknown]))),
        other: receipts(await them(() => engine.readWriteRequestsByRequestIds('legacy_token', other.id, [other.requestId]))),
        none: receipts(await me(() => engine.readWriteRequestsByRequestIds('legacy_token', mine.id, []))),
      },
    };
  };
  const names = new Map<string, string>();
  for (const id of [mine.id, other.id, mine.requestId, other.requestId, unknown]) scrub(id, names);
  const answer = { world: scrub(await read(asWorld), names), alice: scrub(await read(asAlice), names) } as Record<string, any>;
  // The principal's own write request only: the other writer's request id names no row for it.
  expect(answer.world.requests.mine.map((r: { request_id: string }) => r.request_id)).toEqual(['<uuid3>']);
  expect(answer.world.requests.other.map((r: { request_id: string }) => r.request_id)).toEqual(['<uuid4>']);
  expect(answer.world.tokenGrant.unknown).toBeUndefined(); // no grant (null, dropped by canonical)
  expect([answer.world.fence.client, answer.world.fence.clientDelegated]).toEqual([['notes/*'], ['notes/shared/*']]);
  if (backend === 'rust' && rustServedRequested()) {
    // A call with no member claim names no credential, so the server reads no grant for it.
    let reason: unknown = 'answered';
    try { await asWorld(() => engine.readAccessTokenWriteGrant(mine.id)); } catch (e) { reason = (e as { reason?: string }).reason; }
    expect(reason).toBe('principal_not_caller');
  }
  return answer;
});
