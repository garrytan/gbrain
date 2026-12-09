/**
 * A member key's page snapshot read inside a transaction it holds on the served wire.
 * A member may read a page only when the brain's page policy lets it: not a page marked `visibility: private`, and not a
 * page whose `readable_by` names someone else. In process the read applies that policy unless it runs in a transaction
 * opened for writing, where a write reads back the row it just saved (store-members/pages.ts pageScope). Over the served
 * wire a remote caller cannot write inside a transaction it holds, yet a `begin` frame without `read_only` opens one for
 * writing on the brain server. So the server applies the page policy to a remote member's snapshot read itself
 * (served/remote-member-policy.ts), whatever kind of transaction the caller opened and whatever flag it sent.
 *
 * Mode: the owner opens with GBRAIN_RUST_MULTIUSER=1 set in-run (after the preload); the test asserts its store reports
 * `multiuser: true`. The member wire switch is injected open (`memberWire`), as the member-key test does.
 *
 * 1. Protects (a key with read scope and a key with read and write scope, bound to the same member):
 *    - an ordinary call frame, a read-only transaction, a transaction opened for writing, and each transaction after it
 *      pins a snapshot (beginSnapshotRead) all answer null for the owner's private page and for a page readable by
 *      another member only, and answer the member's own page and an open page;
 *    - the same holds when the client sends `excludePrivate: false`;
 *    - the engine client's three transaction shapes (read-only snapshot, plain transaction, nested read-only) answer the same;
 *    - the owner's own local read answers all four pages (the control: the policy, not the data, hides them).
 * 2. Fails on: a server that answers a remote member's snapshot read from the raw row because the transaction that
 *    carries it was opened for writing.
 * 3. Seam: none below the engine: a real owner, a real v3 listener, real served connections. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { connectServed } from '../src/core/rust-engine/served/client.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { createRustSource, loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { remoteMemberPolicy } from '../src/core/rust-engine/served/remote-member-policy.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { withMemberClaim } from '../src/core/member-claim.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const SLUGS = ['notes/secret', 'notes/bob', 'notes/alice', 'notes/open'];
/** What alice may read of SLUGS: not the owner's private page, not bob's page. */
const MEMBER_VIEW = [null, null, 'notes/alice', 'notes/open'];
const NOTE = (title: string, frontmatter: Record<string, unknown>) => ({ type: 'note', title, compiled_truth: `${title} body`, timeline: '', frontmatter }) as never;
/** The slug a snapshot read answered, null for no page, else the refusal. */
const slugOf = (p: Promise<unknown>) => p.then(v => (v === null ? null : (v as { page?: { slug?: string } }).page?.slug ?? 'no slug'),
  (e: { code?: string; reason?: string; message?: string }) => `${e.code ?? String(e.message)}${e.reason ? `:${e.reason}` : ''}`);

let dir = '';
let owner: RustEngine;
let listener: ServedListener;
const keys: Record<string, string> = {};

for (const arm of ['pglite', ...(process.env.DATABASE_URL ? ['postgres'] : []), ...(HAVE_ADDON ? ['rust'] : [])]) {
  test(`${arm}: snapshot source narrowing matches an explicit member source scope`, async () => {
    const opened = arm === 'postgres' ? await isolatedPersistencePostgres(process.env.DATABASE_URL!) : null;
    const rustDir = arm === 'rust' ? mkdtempSync(join(tmpdir(), 'gbrain-snapshot-source-')) : '';
    const engine = opened?.engine ?? (rustDir ? openRustEngine({ addon: await loadRustArmAddon(), databasePath: rustDir }) as unknown as BrainEngine : new PGLiteEngine());
    try {
      if (!opened) { await engine.connect(rustDir ? { engine: 'rust', database_path: rustDir } as never : {}); await engine.initSchema(); }
      if (rustDir) await createRustSource(engine, 'ungranted', {});
      else await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('ungranted', 'ungranted')", []);
      await engine.putPage('notes/outside-grant', NOTE('Outside grant', {}), { sourceId: 'ungranted' });
      await engine.putPage('notes/granted', NOTE('Granted', {}));
      await engine.putPage('notes/granted', NOTE('Hidden twin', {}), { sourceId: 'ungranted' });
      const asMember = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () =>
        withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, () =>
          withMemberClaim({ clientId: 'member-client', sourceId: 'default', allowedSources: null }, fn)));
      const read = async (reader: BrainEngine) => {
        const seen: unknown[][] = [];
        const guarded = remoteMemberPolicy(reader, 'readPageSnapshot', function(this: BrainEngine, ...args: unknown[]) {
          seen.push(args);
          return this.readPageSnapshot(...args as Parameters<BrainEngine['readPageSnapshot']>);
        });
        const reference = await asMember(() => reader.readPageSnapshot('notes/outside-grant', { sourceId: 'default', excludePrivate: true }));
        expect(reference).toBeNull();
        for (const opts of [{}, { sourceId: 'ungranted' }, { sourceIds: ['ungranted'] },
          { sourceIds: ['ungranted', 'default'], excludePrivate: false }, { sourceIds: [] }]) {
          expect(await asMember(() => guarded('notes/outside-grant', opts))).toEqual(reference);
        }
        expect(seen).toHaveLength(2);
        for (const args of seen) expect(args[1]).toEqual({ sourceIds: ['default'], excludePrivate: true });
        const page = await asMember(() => guarded('notes/granted', {})) as { page: { source_id: string; compiled_truth: string } };
        expect(page.page.source_id).toBe('default');
        expect(page.page.compiled_truth).toBe('Granted body');
        for (const allowedSources of [[], null] as const) {
          const call = () => withRemoteCaller(true, () => withMemberClaim(allowedSources === null ? null : {
            clientId: 'member-client', sourceId: 'default', allowedSources,
          }, () => guarded('notes/granted', {})));
          const count = seen.length;
          expect(await call()).toBeNull();
          expect(seen).toHaveLength(count);
        }
      };
      await read(engine);
      await engine.transaction(read, { readOnly: true });
      await engine.transaction(async tx => { await read(tx); await tx.transaction(read, { readOnly: true }); });
    } finally {
      if (opened) await opened.close(); else await engine.disconnect();
      if (rustDir) rmSync(rustDir, { recursive: true, force: true });
    }
  }, 120_000);
}

describeAddon('a member key reads page snapshots inside a transaction it holds on the served wire', () => {
  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    dir = mkdtempSync(join(tmpdir(), 'gbrain-served-member-txn-page-read-'));
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: { verify: { memberWire: () => true } } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    const e = owner as unknown as BrainEngine;
    for (const id of ['owner-example', 'alice-example', 'bob-example']) await addMember(e, id, { kind: 'person', groups: [] });
    await setOwner(e, 'owner-example');
    await e.putPage('notes/secret', NOTE('Secret', { visibility: 'private' }));
    await e.putPage('notes/bob', NOTE('Bob', { readable_by: ['member:bob-example'] }));
    await e.putPage('notes/alice', NOTE('Alice', { readable_by: ['member:alice-example'] }));
    await e.putPage('notes/open', NOTE('Open', {}));
    await createRustSource(owner, 'ungranted', {});
    await e.putPage('notes/outside-grant', NOTE('Outside grant', {}), { sourceId: 'ungranted' });
    for (const [name, scopes] of [['read', ['read']], ['write', ['read', 'write']]] as const) {
      const key = await mintLegacyToken(e, { name: `alice-${name}`, scopes: [...scopes], takesHolders: ['world'] });
      await bindCredential(e, { kind: 'token', id: key.id }, { member: 'alice-example' });
      keys[name] = key.token;
    }
    const granted = await mintLegacyToken(e, { name: 'alice-granted', scopes: ['read'], takesHolders: ['world'], sourceGrant: ['ungranted'] });
    await bindCredential(e, { kind: 'token', id: granted.id }, { member: 'alice-example' });
    keys.granted = granted.token;
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
  }, 120_000);

  afterAll(async () => {
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  });

  test('the brain runs multi-user and its owner reads all four pages locally', async () => {
    expect(owner.openStore('control').multiuser).toBe(true);
    expect(await Promise.all(SLUGS.map(s => slugOf((owner as unknown as BrainEngine).readPageSnapshot(s, {}))))).toEqual(SLUGS);
  });

  test('a member cannot read an open page outside its source grant through any snapshot route', async () => {
    const optsList = [{}, { sourceId: 'ungranted' }, { sourceIds: ['ungranted'] },
      { sourceIds: ['default', 'ungranted'], excludePrivate: false }, { sourceIds: [], excludePrivate: false }];
    expect(await slugOf((owner as unknown as BrainEngine).readPageSnapshot('notes/outside-grant', {}))).toBe('notes/outside-grant');
    for (const name of ['read', 'write']) {
      const c = await connectServed(`gbrain+tcp://127.0.0.1:${listener.port}`, { token: keys[name]! });
      const out: Record<string, unknown> = {};
      const want: Record<string, unknown> = {};
      try {
        const read = (txn?: string) => Promise.all(optsList.map(opts => slugOf(c.request('call', 'readPageSnapshot',
          ['notes/outside-grant', opts], txn ? { txn } : undefined))));
        const expected = optsList.map(() => null);
        out.frame = await read(); want.frame = expected;
        for (const begin of [{ readOnly: true }, {}]) {
          const txn = await c.txn('begin', begin) as string;
          try {
            out[JSON.stringify(begin)] = await read(txn); want[JSON.stringify(begin)] = expected;
            await c.request('call', 'beginSnapshotRead', [{ readOnly: true }], { txn });
            out[`${JSON.stringify(begin)} pinned`] = await read(txn); want[`${JSON.stringify(begin)} pinned`] = expected;
          } finally { await c.txn('rollback', { txn }).catch(() => undefined); }
        }
      } finally { c.close(); }
      const client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir,
        served: { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: keys[name]! } });
      try {
        await client.connect({ engine: 'rust', database_path: dir } as never);
        out.nested = await (client as unknown as BrainEngine).transaction(tx => tx.transaction(inner =>
          slugOf(inner.readPageSnapshot('notes/outside-grant', { sourceId: 'ungranted', excludePrivate: false })),
        { readOnly: true }));
        want.nested = null;
      } finally { await client.disconnect().catch(() => undefined); }
      expect(out).toEqual(want);
    }
    const granted = await connectServed(`gbrain+tcp://127.0.0.1:${listener.port}`, { token: keys.granted! });
    try {
      expect(await slugOf(granted.request('call', 'readPageSnapshot', ['notes/outside-grant', {}]))).toBe('notes/outside-grant');
    } finally { granted.close(); }
  }, 120_000);

  for (const name of ['read', 'write']) {
    for (const opts of [{}, { excludePrivate: false }]) {
      test(`a ${name}-scope member key sending ${JSON.stringify(opts)} reads only its own pages on every call path`, async () => {
        const c = await connectServed(`gbrain+tcp://127.0.0.1:${listener.port}`, { token: keys[name]! });
        const out: Record<string, unknown> = {};
        const want: Record<string, unknown> = { frame: MEMBER_VIEW };
        try {
          const all = (extra?: { txn: string }) => Promise.all(SLUGS.map(s => slugOf(c.request('call', 'readPageSnapshot', [s, opts], extra))));
          out.frame = await all();
          for (const [kind, begin] of [['read-only transaction', { readOnly: true }], ['transaction opened for writing', {}]] as const) {
            const ref = await c.txn('begin', begin) as string;
            try {
              out[kind] = await all({ txn: ref });
              await c.request('call', 'beginSnapshotRead', [{ readOnly: true }], { txn: ref });
              out[`${kind}, snapshot pinned`] = await all({ txn: ref });
            } finally { await c.txn('rollback', { txn: ref }).catch(() => undefined); }
            want[kind] = MEMBER_VIEW;
            want[`${kind}, snapshot pinned`] = MEMBER_VIEW;
          }
        } finally { c.close(); }
        expect(out).toEqual(want);
      }, 120_000);
    }

    test(`the engine client of a ${name}-scope member key reads only its own pages in every transaction shape`, async () => {
      const client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, served: { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: keys[name]! } });
      const out: Record<string, unknown> = {};
      try {
        await client.connect({ engine: 'rust', database_path: dir } as never);
        for (const mode of ['snapshot', 'principal', 'nested'] as const) {
          out[mode] = await (client as unknown as BrainEngine).transaction(async tx => {
            if (mode !== 'principal') await tx.beginSnapshotRead({ readOnly: true });
            const rows = (reader: BrainEngine) => Promise.all(SLUGS.map(s => slugOf(reader.readPageSnapshot(s, {}))));
            return mode === 'nested' ? tx.transaction(rows, { readOnly: true }) : rows(tx);
          }, mode === 'snapshot' ? { readOnly: true } : undefined);
        }
      } finally { await client.disconnect().catch(() => undefined); }
      expect(out).toEqual({ snapshot: MEMBER_VIEW, principal: MEMBER_VIEW, nested: MEMBER_VIEW });
    }, 120_000);
  }
});
