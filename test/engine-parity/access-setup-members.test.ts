/**
 * BrainEngine parity — the member-key setup members of engine-sql/access-setup.ts that `gbrain access serves` calls:
 * listUnboundClientIds, readLiveAccessToken, recordTokenSetupReads, listKeysReadingSource, countCompanyPages and
 * revokeAccessTokenById.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the member-key setup reads answer the same on every engine arm (PGLite always; Postgres with DATABASE_URL;
 *    the Rust arm with GBRAIN_TEST_RUST_ARM=1). A brain with no access tokens has no unbound client, no live key and no
 *    key reading a source, and a token write on it changes none of that. With minted tokens and registered clients the
 *    unbound client ids sort by id (plain letters that sort alike in bytes and en_US; each engine's own text order for
 *    ids with punctuation is pinned in test/engine-parity/text-order-pin.test.ts), the live key by name
 *    carries its hash and grant, the setup read list lands in its permissions beside the other fields, and a revoke by
 *    id takes the key out of every read. The company counts are the live pages of the source and those under
 *    company/calls/.
 *  - Regression: a member that differs changes what `gbrain access setup` offers to bind, rewrites a key's permissions,
 *    or counts the wrong company pages.
 *  - Why existing coverage misses it: the callers ran every statement through `executeRaw`, which the Rust engine
 *    refuses and the parity cases cannot call, so no case compared these reads.
 *  - Seam: none. A plain parity case passes when the Rust arm stops on a typed refusal, so each case here hands that
 *    refusal back as its value: a member Rust does not serve fails the case instead of passing it.
 */
import { describe, expect, test } from 'bun:test';
import { createSource, parityArms, type ParityBackend, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { hashToken } from '../../src/core/utils.ts';

const { parityTest } = parityArms(testBackends());

/** A case body whose typed refusal comes back as a value, so an arm that refuses differs from the arm that serves. */
const served = <T>(run: (engine: BrainEngine, backend: ParityBackend) => Promise<T>) => async (engine: BrainEngine, backend: ParityBackend) => {
  try {
    return await run(engine, backend);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') return { refusedWith: 'engine_capability_missing' };
    throw error;
  }
};

const page = (engine: BrainEngine, slug: string, sourceId: string) =>
  engine.putPage(slug, { type: 'note', title: slug, compiled_truth: `body of ${slug}`, timeline: '' }, { sourceId });

describe('member-key setup members (engine-sql/access-setup.ts)', () => {
  parityTest('a brain with no access tokens has no unbound client, no live key and no key reading a source', { methods: ['listUnboundClientIds', 'readLiveAccessToken', 'listKeysReadingSource', 'recordTokenSetupReads', 'revokeAccessTokenById'] }, served(async (engine) => {
    const read = async () => ({
      clients: await engine.listUnboundClientIds(),
      live: await engine.readLiveAccessToken('alice-key'), reading: await engine.listKeysReadingSource('default'),
    });
    const before = await read();
    await engine.recordTokenSetupReads('alice-key', ['default']);
    await engine.revokeAccessTokenById('00000000-0000-0000-0000-000000000000');
    const after = await read();
    const none = { clients: [], live: null, reading: [] };
    expect(before).toEqual(none);
    expect(after).toEqual(none);
    return { before, after };
  }));

  parityTest('minted keys and registered clients: unbound client ids by id, the live key by name, its setup reads and a revoke by id', { methods: ['insertAccessToken', 'insertOauthClient', 'listUnboundTokenNames', 'listUnboundClientIds', 'readLiveAccessToken', 'listKeysReadingSource', 'recordTokenSetupReads', 'revokeAccessTokenById', 'revokeAccessTokensNamed'] }, served(async (engine) => {
    const grant = { source_grant: 'federated', source_id: 'default', federated_read: ['default', 'b-c'], allowed_operations: null, takes_holders: ['world'] };
    const mint = (name: string, extra: Record<string, unknown> = {}) =>
      engine.insertAccessToken({ name, token_hash: hashToken(`h-${name}`), scopes: ['read', 'write'], permissions: { keep: 1 }, ...grant, ...extra });
    for (const name of ['ab', 'a_b', 'a-z']) await mint(name);
    const dotted = await mint('a.b');
    await mint('gone');
    await engine.revokeAccessTokensNamed('gone');
    await mint('elsewhere', { source_id: 'b-c', federated_read: ['default'] });
    for (const id of ['b', 'ab', 'az']) await engine.insertOauthClient({ client_id: id, client_name: `Client ${id}` });
    await engine.insertOauthClient({ client_id: 'a-deleted', client_name: 'Deleted', deleted_at: new Date('2026-01-01T00:00:00.000Z') });
    await engine.insertOauthClient({ client_id: 'a-bound', client_name: 'Bound', member_id: 'alice-example' });
    const live = async (name: string) => {
      const row = await engine.readLiveAccessToken(name);
      return row && { ...row, federated_read: Array.isArray(row.federated_read) ? row.federated_read : String(row.federated_read) };
    };
    const before = {
      tokens: await engine.listUnboundTokenNames(), clients: await engine.listUnboundClientIds(),
      key: await live('a-z'), gone: await live('gone'), reading: await engine.listKeysReadingSource('b-c'),
    };
    expect(before.tokens).toEqual(['a-z', 'a.b', 'a_b', 'ab', 'elsewhere']);
    expect(before.clients).toEqual(['ab', 'az', 'b']);
    expect(before.key).toEqual({ member_id: null, token_hash: hashToken('h-a-z'), source_grant: 'federated', source_id: 'default', federated_read: ['default', 'b-c'], permissions: { keep: 1 } });
    expect(before.gone).toBeNull();
    expect(before.reading).toEqual([]);
    await engine.recordTokenSetupReads('a-z', ['default', 'b-c']);
    await engine.recordTokenSetupReads('gone', ['default']);
    await engine.revokeAccessTokenById(dotted.id);
    const after = { tokens: await engine.listUnboundTokenNames(), key: await live('a-z'), dotted: await live('a.b'), gone: await live('gone') };
    expect(after.tokens).toEqual(['a-z', 'a_b', 'ab', 'elsewhere']);
    expect(after.key?.permissions).toEqual({ keep: 1, setup_reads: ['default', 'b-c'] });
    expect(after.dotted).toBeNull();
    expect(after.gone).toBeNull();
    return { before, after };
  }));

  parityTest('the company counts are the live pages of the source and those under company/calls/', { methods: ['countCompanyPages'] }, served(async (engine, backend) => {
    await createSource(engine, backend, 'company');
    await createSource(engine, backend, 'other');
    for (const slug of ['company/acme-example', 'company/calls/2026-04-03', 'company/calls/2026-04-10', 'company/callsheet', 'people/alice-example']) await page(engine, slug, 'company');
    await engine.softDeletePage('company/calls/2026-04-10', { sourceId: 'company' });
    await page(engine, 'company/calls/elsewhere', 'other');
    const counts = { company: await engine.countCompanyPages('company'), other: await engine.countCompanyPages('other'), empty: await engine.countCompanyPages('missing') };
    expect(counts).toEqual({ company: { pages: 4, calls: 1 }, other: { pages: 1, calls: 1 }, empty: { pages: 0, calls: 0 } });
    return counts;
  }));
});

// A plain parity case passes on a typed refusal, so the Rust arm must compare every case here: a refusal is the regression.
test('the Rust arm compares every access-setup-member case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/access-setup-members.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged })
    .toEqual({ compared: 3, refused: 0, diverged: 0 });
});
