/**
 * Remote callers on a client of a Rust brain's owner (src/core/rust-engine/owner-ipc/client.ts, src/core/remote-caller.ts):
 * the owner socket does not carry a caller's remote flag, submission authority or verified writer, so a client sends
 * only the read members of OWNER_IPC_REMOTE_READS for a remote caller and refuses every other member before it is
 * sent. A local caller's calls are unchanged.
 *
 * 1. Protects: an agent-facing MCP caller of a second process (or a remote job, or a remote verified writer) never runs
 *    a write on the owner with the owner's authority; its reads still work.
 * 2. Fails on: a client that forwards every member whatever the caller, a read list naming a member that is not
 *    forwarded, or a dispatch that does not mark its handler's scope remote.
 * 3. Existing coverage: rust-owner-ipc.test.ts checks whole operations refuse a non-application authority; nothing
 *    checked single member calls or the MCP dispatch path.
 * 4. Seam: a recording fake owner engine on a real owner socket; the MCP check spies on a PGLite engine's members.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { serveOwnerEngine, type OwnerEngineServer } from '../src/core/rust-engine/owner-ipc/server.ts';
import { connectOwner, installOwnerClient } from '../src/core/rust-engine/owner-ipc/client.ts';
import { OWNER_IPC_REMOTE_READS, OWNER_IPC_ROUTES } from '../src/core/rust-engine/owner-ipc/routes.ts';
import { OWNER_IPC_LOCAL_ONLY_READS } from '../src/core/rust-engine/owner-ipc/confirming-reads.ts';
import { forwardWholeOperation } from '../src/core/rust-engine/owner-ipc/whole-op.ts';
import { isRemoteCaller, withRemoteCaller } from '../src/core/remote-caller.ts';
import { currentSubmissionAuthority, withSubmissionAuthority, APPLICATION_AUTHORITY, type SubmissionAuthority } from '../src/core/minions/submission-authority.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { withVerifiedLocalRegistration, type LocalRegistration, type LocalWriterEngine } from '../src/core/persistence/identity.ts';
import { sha256 } from '../src/core/persistence/digest.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine } from '../src/core/rust-engine.ts';

let dir: string;
let server: OwnerEngineServer;
const ran: string[] = [];
let client: Record<string, (...args: unknown[]) => Promise<unknown>>;
let undo: () => void;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gbrain-owner-remote-'));
  const owner = {
    // The owner reports persistence_journal: a whole operation is sent only to an owner that does (whole-op.ts).
    kind: 'pglite', capabilities: new Set<string>(['persistence_journal']),
    getPage: async (slug: unknown) => { ran.push(`getPage:${String(slug)}`); return { slug }; },
    putPage: async (slug: unknown) => { ran.push(`putPage:${String(slug)}`); return { slug }; },
    readChatUsage: async () => { ran.push('readChatUsage'); return { rows: [], logged_since: null }; },
    probePageTypes: async () => { ran.push('probePageTypes'); return { present: [], available: null }; },
    readLongPageSizes: async () => { ran.push('readLongPageSizes'); return []; },
    listPageStatusByRef: async () => { ran.push('listPageStatusByRef'); return []; },
    readPageReferenceDate: async () => { ran.push('readPageReferenceDate'); return null; },
    readVolunteerUsage: async () => { ran.push('readVolunteerUsage'); return []; },
    executeRaw: async () => { ran.push('executeRaw'); return []; },
    listLocalWriters: async () => { ran.push('listLocalWriters'); return []; },
    readSourcesNotReadable: async () => { ran.push('readSourcesNotReadable'); return false; },
    importFromContent: async () => { ran.push('importFromContent'); return {}; },
    getLatestCalibrationProfile: async () => { ran.push('getLatestCalibrationProfile'); return null; },
  } as unknown as BrainEngine;
  server = (await serveOwnerEngine(owner, join(dir, 'owner.sock'), {
    wholeOperations: { importFromContent: async () => { ran.push('fn:importFromContent'); return { ok: true }; } },
  }))!;
  const engine = { kind: 'rust', capabilities: new Set<string>() };
  undo = installOwnerClient(engine, await connectOwner(server.socketPath));
  client = engine as unknown as typeof client;
});

afterAll(async () => {
  undo?.();
  await server?.close();
  rmSync(dir, { recursive: true, force: true });
});

const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, e => e as OperationError);
  expect(error).toBeInstanceOf(OperationError);
  return { code: error?.code, message: error?.message };
};

describe('a client of the owner, for a remote caller', () => {
  test('every member of the remote read list is a forwarded member, and no write is on it', () => {
    const routes = OWNER_IPC_ROUTES as Record<string, string>;
    expect([...OWNER_IPC_REMOTE_READS].filter(member => routes[member] !== 'forward')).toEqual([]);
    for (const write of ['putPage', 'deletePage', 'executeRaw', 'executeRawDirect', 'setConfig', 'acquireCycleLock', 'resolveTake', 'applyTransactionSettings',
      'countBrainLivePages', 'readSegmentRegions', 'readLedgerSource', 'writerReleaseStore', 'groupPublishStore', 'persistenceUpkeepStore', 'topologyStore', 'gitDurabilityStore', 'chronicleStore']) {
      expect(OWNER_IPC_REMOTE_READS.has(write)).toBe(false);
    }
    for (const factory of ['writerReleaseStore', 'groupPublishStore', 'persistenceUpkeepStore', 'topologyStore', 'gitDurabilityStore', 'chronicleStore']) {
      expect(routes[factory]).toBe('refuse');
    }
  });

  // Value: protects=Part 6's remote-safe typed reads cross the owner socket, while diagnostics remain local-only;
  // fails_when=the owner-client route forgets a newly served read or broadens diagnostic access; why_new=the Part 6
  // methods were added after the original owner IPC list; seam=a recording owner on the real socket; no_claim=page
  // policy enforcement inside each read
  test('Part 6 remote reads cross the owner socket, while a diagnostic read is refused before it reaches the owner', async () => {
    ran.length = 0;
    const members = ['readChatUsage', 'probePageTypes', 'readLongPageSizes', 'listPageStatusByRef', 'readPageReferenceDate', 'readVolunteerUsage'] as const;
    for (const member of members) {
      expect(OWNER_IPC_REMOTE_READS.has(member)).toBe(true);
      expect(OWNER_IPC_ROUTES[member as keyof typeof OWNER_IPC_ROUTES]).toBe('forward');
    }
    await withRemoteCaller(true, async () => {
      await client.readChatUsage!(1);
      await client.probePageTypes!([['note']], {});
      await client.readLongPageSizes!([], {}, { includeTimeline: false });
      await client.listPageStatusByRef!([], { excludePrivate: true });
      await client.readPageReferenceDate!('default', 'notes/a');
      await client.readVolunteerUsage!(['default'], 1);
    });
    expect(ran).toEqual([...members]);
    ran.length = 0;
    expect(OWNER_IPC_REMOTE_READS.has('readDoctorSources')).toBe(false);
    expect(await refusal(withRemoteCaller(true, () => client.readDoctorSources!('all_ids')))).toMatchObject({ code: 'engine_capability_missing' });

    expect(ran).toEqual([]);
  });

  test('writes, transaction-opening reads, and managed store factories are refused with engine_capability_missing and the owner never runs them', async () => {
    ran.length = 0;
    const remote = (member: string, args: unknown[] = []) => withRemoteCaller(true, () => client[member]!(...args));
    for (const [member, args] of [
      ['putPage', ['remote/page', {}]], ['executeRaw', ['DELETE FROM pages']], ['countBrainLivePages', []],
      ['readSegmentRegions', [[{ page_id: 1, chunk_id: 1 }]]], ['readLedgerSource', ['default']],
      ['writerReleaseStore', []], ['groupPublishStore', []], ['persistenceUpkeepStore', []], ['topologyStore', []], ['gitDurabilityStore', []], ['chronicleStore', []],
    ] as const) {
      const out = await refusal(remote(member, [...args]));
      expect(out.code).toBe('engine_capability_missing');
      expect(out.message).toContain(member.endsWith('Store') ? 'transactions, reserved connections and engine callbacks do not cross the owner socket' : "a remote caller's write is not sent to the brain owner");
    }
    expect(ran).toEqual([]);
  });

  test('a local caller is refused the chronicle store factory too, since its statements run on the engine that made it', async () => {
    ran.length = 0;
    expect(OWNER_IPC_ROUTES.chronicleStore).toBe('refuse');
    const out = await refusal(withRemoteCaller(false, () => client.chronicleStore!()));
    expect(out.code).toBe('engine_capability_missing');
    expect(out.message).toContain('transactions, reserved connections and engine callbacks do not cross the owner socket');
    expect(ran).toEqual([]);
  });

  test('the local writer list is a local-only read: a local caller is sent it, a remote caller is refused it', async () => {
    // Administration output about writer credentials; a remote (MCP/HTTP) caller never reaches it through the owner.
    expect(OWNER_IPC_REMOTE_READS.has('listLocalWriters')).toBe(false);
    expect((OWNER_IPC_ROUTES as Record<string, string>).listLocalWriters).toBe('forward');
    ran.length = 0;
    expect(await withRemoteCaller(true, () => refusal(client.listLocalWriters!({ before: null, limit: 2 })))).toMatchObject({ code: 'engine_capability_missing' });
    expect(ran).toEqual([]);
    expect(await withRemoteCaller(false, () => client.listLocalWriters!({ before: null, limit: 2 }))).toEqual([]);
    expect(ran).toEqual(['listLocalWriters']);
  });

  // Value: protects=a remote get_calibration_profile on a Rust brain reaches the owner, as the read-scoped op allows;
  // fails_when=the read is on the local-only list or missing from the remote read list, so the client refuses it with
  // engine_capability_missing before it is sent; why_new=part9-412/414, the read became served without a remote route;
  // seam=a recording owner on the real socket; no_claim=the profile row parity (calibration-profiles-direct covers it)
  test('the calibration profile read is a remote read: a remote caller is sent it and gets the owner answer', async () => {
    ran.length = 0;
    expect(OWNER_IPC_REMOTE_READS.has('getLatestCalibrationProfile')).toBe(true);
    expect(OWNER_IPC_LOCAL_ONLY_READS.has('getLatestCalibrationProfile')).toBe(false);
    expect(await withRemoteCaller(true, () => client.getLatestCalibrationProfile!({ holder: 'world', sourceId: 'default' }))).toBeNull();
    expect(ran).toEqual(['getLatestCalibrationProfile']);
  });

  test('a read is sent and answered', async () => {
    ran.length = 0;
    expect(await withRemoteCaller(true, () => client.getPage!('remote/page'))).toEqual({ slug: 'remote/page' });
    expect(ran).toEqual(['getPage:remote/page']);
  });

  test('readSourcesNotReadable is a remote read, while writes remain refused', async () => {
    ran.length = 0;
    await withRemoteCaller(true, () => client.readSourcesNotReadable!(['default'], { facts: false, excludePrivate: true }));
    expect(ran.map(call => call.split(':')[0])).toEqual(['readSourcesNotReadable']);
    expect(await refusal(withRemoteCaller(true, () => client.markSourceSynced!('default')))).toMatchObject({ code: 'engine_capability_missing' });
  });

  test('a job whose submission authority is not the application is a remote caller too', async () => {
    ran.length = 0;
    const remoteJob = { version: 1, kind: 'remote_generic' } as unknown as SubmissionAuthority;
    expect(await refusal(withSubmissionAuthority(remoteJob, () => client.putPage!('job/page', {})))).toMatchObject({ code: 'engine_capability_missing' });
    expect(await withSubmissionAuthority(APPLICATION_AUTHORITY, () => client.putPage!('app/page', {}))).toEqual({ slug: 'app/page' });
    expect(ran).toEqual(['putPage:app/page']);
  });

  test('a whole operation from a remote caller is refused; a local one is sent', async () => {
    ran.length = 0;
    expect(await refusal(withRemoteCaller(true, () => forwardWholeOperation(client, 'importFromContent', ['s', 'c'])!))).toMatchObject({ code: 'engine_capability_missing' });
    expect(await forwardWholeOperation<unknown>(client, 'importFromContent', ['s', 'c'])).toEqual({ ok: true });
    expect(ran).toEqual(['fn:importFromContent']);
  });
});

describe('a client of the owner, for a remote verified writer with no other remote marker', () => {
  const registration = (lane: 'cli' | 'stdio'): LocalRegistration => ({ id: '20000000-0000-4000-8000-000000000001', credential: 'c'.repeat(64), lane });
  const writerEngine = (lane: 'cli' | 'stdio') => ({
    readLocalWriterRow: async () => ({ credential_hash: sha256(registration(lane).credential), lane, revoked_at: null,
      grant_ceiling: { sourceIds: ['*'], operations: null, scopes: ['read', 'write'], slugPrefixes: null } }),
  }) as unknown as LocalWriterEngine;

  // Value: protects=a remote verified writer alone keeps a write and whole op off the owner; fails_when=callerIsRemote ignores the writer's remote flag; why_new=other tests set the remote-caller flag or submission authority, never the writer alone; seam=none; no_claim=other remote markers
  test('a remote verified writer alone refuses a write and a whole operation, and a cli writer sends both', async () => {
    ran.length = 0;
    const out = await withVerifiedLocalRegistration(writerEngine('stdio'), registration('stdio'), async writer => {
      // The writer's flag is the only marker: no remote-caller scope and no submission authority.
      expect({ writer: writer.remote, flag: isRemoteCaller(), authority: currentSubmissionAuthority() ?? null }).toEqual({ writer: true, flag: false, authority: null });
      return {
        write: await refusal(client.putPage!('writer/page', {})),
        whole: await refusal(forwardWholeOperation(client, 'importFromContent', ['s', 'c'])!),
        read: await client.getPage!('writer/page'),
      };
    });
    expect(out.write.code).toBe('engine_capability_missing');
    expect(out.write.message).toContain("a remote caller's write is not sent to the brain owner");
    expect(out.whole.code).toBe('engine_capability_missing');
    expect(out.whole.message).toContain("a remote caller's whole operation is not sent to the brain owner");
    expect(out.read).toEqual({ slug: 'writer/page' });
    expect(ran).toEqual(['getPage:writer/page']);
    // Control: a cli writer is not remote, so the same write and whole operation are sent.
    ran.length = 0;
    await withVerifiedLocalRegistration(writerEngine('cli'), registration('cli'), async writer => {
      expect(writer.remote).toBe(false);
      expect(await client.putPage!('cli/page', {})).toEqual({ slug: 'cli/page' });
      expect(await forwardWholeOperation<unknown>(client, 'importFromContent', ['s', 'c'])).toEqual({ ok: true });
    });
    expect(ran).toEqual(['putPage:cli/page', 'fn:importFromContent']);
  });
});

describe('a client of the owner, for a local caller', () => {
  test('a write is sent as before, outside any scope and inside a local one', async () => {
    ran.length = 0;
    expect(await client.putPage!('local/page', {})).toEqual({ slug: 'local/page' });
    expect(await withRemoteCaller(false, () => client.putPage!('local/scoped', {}))).toEqual({ slug: 'local/scoped' });
    expect(ran).toEqual(['putPage:local/page', 'putPage:local/scoped']);
  });
});

const nativeAddonTarget = detectAddonTarget();
const nativeAddonPath = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${nativeAddonTarget ?? 'unsupported'}.node`);
const nativeAddonRequired = process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ARM === '1';
if (nativeAddonRequired && !existsSync(nativeAddonPath)) throw new Error(`required Rust addon missing at ${nativeAddonPath}`);

describe('a real Rust owner and client', () => {
  // Value: protects=the actual Rust owner election, store members, socket codec and remote-call gate carry each of the
  // six Part 6 reads end to end; fails_when=a route only works against a recording fake or a native member is absent;
  // why_new=the unit socket test intentionally uses a fake to observe non-delivery; seam=none beyond the public addon
  // and engine APIs; no_claim=the SQL/Rust result parity (the three-arm Part 6 proofs cover that separately)
  test.skipIf(!existsSync(nativeAddonPath))('a remote client transports every permitted Part 6 read through a live owner store', async () => {
    expect(existsSync(nativeAddonPath)).toBe(true);
    const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: nativeAddonPath } });
    const databasePath = mkdtempSync(join(tmpdir(), 'gbrain-owner-live-part6-'));
    const owner = openRustEngine({ addon, databasePath });
    const client = openRustEngine({ addon, databasePath });
    try {
      await owner.connect({ engine: 'pglite', database_path: databasePath } as never);
      await client.connect({ engine: 'pglite', database_path: databasePath } as never);
      expect(owner.ownerRole).toBe('owner');
      expect(client.ownerRole).toBe('client');

      // Part 6b access reads a remote caller needs: whoami resolves the caller's member binding through
      // readLiveMember, and a reader-only read (findPagesByTitles) carries the caller's page scope. Both must serve
      // on the client; a client that refuses them breaks every remote whoami (carbon MUST 3).
      const token = await owner.insertAccessToken({ name: 'ipc-member', token_hash: 'x'.repeat(64), scopes: ['read'], permissions: {}, source_grant: 'federated', source_id: 'default', federated_read: ['default'], allowed_operations: null, takes_holders: ['world'] } as never);
      await owner.insertAccessMember({ id: 'ipc-member-example', displayName: null, email: null, kind: 'person', groups: [], bindTokenId: token.id } as never);
      await owner.putPage('ipc/plan', { type: 'note', title: 'Plan', compiled_truth: 'plan body', timeline: '', frontmatter: {} }, { sourceId: 'default' } as never);
      // readAccessMembers exposes every member's email, so it stays local-only: a remote client call must refuse.
      expect(OWNER_IPC_REMOTE_READS.has('readAccessMembers')).toBe(false);
      const memberRows = await withRemoteCaller(true, () => client.readAccessMembers!({ includeRemoved: true })).then(() => 'served', (e: unknown) => (e as { code?: string }).code);
      expect(memberRows).toBe('engine_capability_missing');
      const whoami = await withRemoteCaller(true, () => client.readLiveMember!('legacy_token', token.id));
      expect(whoami).toEqual({ id: 'ipc-member-example', groups: [] });
      const titles = await withRemoteCaller(true, () => client.findPagesByTitles!(['plan'], ['default'], ['note'], { excludePrivate: true }));
      expect(titles.map(t => t.slug)).toEqual(['ipc/plan']);
      const page = await owner.putPage('ipc/live', {
        type: 'note', title: 'Owner transport', compiled_truth: 'body', timeline: '',
        effective_date: new Date('2026-12-09T12:00:00.000Z'), frontmatter: { status: 'live' },
      });
      await owner.logChatUsage({ model: 'ipc', provider: 'test', phase: null, input_tokens: 1, output_tokens: 2,
        cache_read_tokens: 3, cache_write_tokens: 4, cost_usd: 0.5, created_at: new Date().toISOString() });

      const direct = await Promise.all([
        owner.readChatUsage(30), owner.probePageTypes([['note']], { sourceId: 'default', excludePrivate: true }),
        owner.readLongPageSizes([page.id], { sourceId: 'default', excludePrivate: true }, { includeTimeline: true }),
        owner.listPageStatusByRef([{ source_id: 'default', slug: page.slug }], { excludePrivate: true }),
        owner.readPageReferenceDate('default', page.slug), owner.readVolunteerUsage(['default'], 30),
      ]);
      const remote = await withRemoteCaller(true, () => Promise.all([
        client.readChatUsage(30), client.probePageTypes([['note']], { sourceId: 'default', excludePrivate: true }),
        client.readLongPageSizes([page.id], { sourceId: 'default', excludePrivate: true }, { includeTimeline: true }),
        client.listPageStatusByRef([{ source_id: 'default', slug: page.slug }], { excludePrivate: true }),
        client.readPageReferenceDate('default', page.slug), client.readVolunteerUsage(['default'], 30),
      ]));
      expect(remote).toEqual(direct);
      expect(remote[0].rows).toHaveLength(1);
      expect(remote[1]).toMatchObject({ present: [true] });
      expect(remote[3]).toEqual([{ source_id: 'default', slug: 'ipc/live', status: 'live' }]);
      expect(remote[4]).toBe('2026-12-09T12:00:00.000000Z');
      // part9-412/414: the calibration profile read crosses the live owner socket for a remote caller.
      const calibration = { holder: 'world', sourceId: 'default' };
      expect(await withRemoteCaller(true, () => client.getLatestCalibrationProfile(calibration))).toEqual(await owner.getLatestCalibrationProfile(calibration as never));
    } finally {
      await client.disconnect().catch(() => undefined);
      await owner.disconnect().catch(() => undefined);
      rmSync(databasePath, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('the MCP dispatch marks its handler remote or local', () => {
  let engine: PGLiteEngine;
  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);
  afterAll(async () => { await engine?.disconnect(); });

  test('engine members a remote get_page calls see a remote caller, and a local one does not', async () => {
    const seen: boolean[] = [];
    const record = engine as unknown as Record<string, unknown>;
    for (const [member, route] of Object.entries(OWNER_IPC_ROUTES)) {
      const original = record[member];
      if (route !== 'forward' || typeof original !== 'function') continue;
      Object.defineProperty(record, member, {
        configurable: true, writable: true,
        value: (...args: unknown[]) => { seen.push(isRemoteCaller()); return (original as (...a: unknown[]) => unknown).apply(engine, args); },
      });
    }
    await dispatchToolCall(engine, 'get_page', { slug: 'missing/page' }, { remote: true, transport: 'stdio', sourceId: 'default', takesHoldersAllowList: ['world'] });
    expect(seen).toContain(true);
    seen.length = 0;
    await dispatchToolCall(engine, 'get_page', { slug: 'missing/page' }, { remote: false, transport: 'stdio', sourceId: 'default' });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).not.toContain(true);
  });
});
