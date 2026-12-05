/**
 * The source registry and config reads a member key sends over the served wire (multi-user trunk; ruling
 * EMBER-mu2-srcconfig-A:0335-PST, with the added wire cases of EMBER-mu2-srcconfig-A-add:0337-PST).
 *
 * A member key may send any read on the remote read list as a raw frame. Before this fix, a key granted `default`
 * read another source's registry row, local path, strictness and guest bit, the owner token list and another source's
 * config keys. The brain server now cuts them for a member key (served/remote-registry-guard.ts,
 * served/remote-config-classes.ts).
 *
 * Mode: the owner opens with GBRAIN_RUST_MULTIUSER=1 set in-run (after the preload); the test asserts its store reports
 * `multiuser: true`. The member wire switch is injected open (`memberWire`), as the member-key test does.
 *
 * 1. Protects (both served call paths: an ordinary call frame and a call in a transaction the caller holds; a member
 *    key with a trust floor and one without):
 *    - readSourceRow and getSourceStrictness answer a source outside the grant as missing (null, false) and a granted
 *      source as the owner reads it; listSourceLocalPaths lists only granted sources' paths; hasGuestSource answers
 *      for the member's sources (false for a grant with no guest source, true for a key granted the guest source);
 *    - getConfig of rust_server.owner_token_ids, of a policy approval, of the mention exclusion slugs and of a default
 *      source set to a source outside the grant, and getConfigValues of a per-source key of a
 *      source outside the grant, refuse permission_denied/read_out_of_scope; listConfigKeys leaves those keys out; a
 *      granted per-source key and a member key stay readable;
 *    - the refusal reaches the client with its one shape;
 *    - an owner token over the wire, and the owner in process, read every one of these as before.
 * 2. Fails on: a brain server that answers a member key's source-registry or config read outside its grant.
 * 3. Seam: none below the engine: a real owner, a real v3 listener, real served connections. Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { connectServed, type ServedConnection } from '../src/core/rust-engine/served/client.ts';
import { withOwnerProof } from '../src/core/policy/authority.ts';
import { mintOwnerServerToken } from '../src/core/rust-engine/served/owner-token.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { setMinTrust } from '../src/core/trust/min-trust.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { createRustSource, loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const OWNER = 'alice-example';
const MEMBER = 'bob-example';
const REFUSED = 'permission_denied:read_out_of_scope';
const OPEN_PATH: string = '/srv/team-open-checkout';
const SECRET_PATH: string = '/srv/team-secret-checkout';
const AUDIENCE = 'transcripts.archive.audience.';
const APPROVAL = 'policy.approved.owner';

type Outcome = { code: string; value: unknown };
const settle = (p: Promise<unknown>): Promise<Outcome> => p.then(value => ({ code: 'ok', value }), (e: { code?: string; reason?: string; message?: string }) => ({ code: `${e.code ?? String(e.message)}${e.reason ? `:${e.reason}` : ''}`, value: e.message }));

let dir = '';
let owner: RustEngine;
let listener: ServedListener;
let approvalSeeded = false;
const keys = { floored: '', plain: '', guest: '', owner: '' };
const open: ServedConnection[] = [];

/** `member(args)` sent with `token` on an ordinary frame and inside a transaction the caller holds. */
async function send(token: string, member: string, args: unknown[]): Promise<{ frame: Outcome; txn: Outcome }> {
  const c = await connectServed(`gbrain+tcp://127.0.0.1:${listener.port}`, { token });
  open.push(c);
  const frame = await settle(c.request('call', member, args));
  const ref = await c.txn('begin', { readOnly: true }) as string;
  try {
    return { frame, txn: await settle(c.request('call', member, args, { txn: ref })) };
  } finally { await c.txn('rollback', { txn: ref }).catch(() => undefined); }
}
const both = (answer: unknown) => ({ frame: answer, txn: answer });
const each = (out: { frame: Outcome; txn: Outcome }, read: (o: Outcome) => unknown) => ({ frame: read(out.frame), txn: read(out.txn) });
const value = (o: Outcome) => (o.code === 'ok' ? o.value : o.code);
const rowId = (o: Outcome) => (o.code !== 'ok' ? o.code : (o.value as { id?: string } | null)?.id ?? null);
const sorted = (o: Outcome) => (o.code !== 'ok' ? o.code : [...(o.value as string[])].sort());
const valueKeys = (o: Outcome) => (o.code !== 'ok' ? o.code : (o.value as Array<{ key: string; value: string }>).map(r => `${r.key}=${r.value}`).sort());

/** The source-registry and config reads, as one key sees them. */
async function reads(token: string) {
  return {
    rowSecret: each(await send(token, 'readSourceRow', ['team-secret']), rowId),
    rowOpen: each(await send(token, 'readSourceRow', ['team-open']), rowId),
    strictSecret: each(await send(token, 'getSourceStrictness', ['team-secret']), value),
    strictOpen: each(await send(token, 'getSourceStrictness', ['team-open']), value),
    paths: each(await send(token, 'listSourceLocalPaths', []), o => (o.code !== 'ok' ? o.code : (o.value as string[]).filter(p => p === OPEN_PATH || p === SECRET_PATH).sort())),
    guest: each(await send(token, 'hasGuestSource', []), value),
    ownerTokens: each(await send(token, 'getConfig', ['rust_server.owner_token_ids']), o => (o.code === 'ok' ? (o.value ? 'listed' : null) : o.code)),
    secretAudience: each(await send(token, 'getConfigValues', [[`${AUDIENCE}team-secret`]]), valueKeys),
    openAudience: each(await send(token, 'getConfigValues', [[`${AUDIENCE}team-open`, 'search.mode']]), valueKeys),
    openAudienceOne: each(await send(token, 'getConfig', [`${AUDIENCE}team-open`]), value),
    listedAudience: each(await send(token, 'listConfigKeys', [AUDIENCE]), sorted),
    listedServer: each(await send(token, 'listConfigKeys', ['rust_server.']), o => (o.code !== 'ok' ? o.code : (o.value as string[]).length > 0 ? 'some' : 'none')),
    approval: each(await send(token, 'getConfig', [APPROVAL]), o => (o.code === 'ok' ? (o.value ? 'read' : null) : o.code)),
    excludedSlugs: each(await send(token, 'getConfig', ['mentions.exclude_slugs']), value),
    defaultSource: each(await send(token, 'getConfig', ['sources.default']), value),
    listedDefault: each(await send(token, 'listConfigKeys', ['sources.default']), sorted),
    defaultSourceValues: each(await send(token, 'getConfigValues', [['sources.default', 'search.mode']]), valueKeys),
  };
}

describeAddon('a member key\'s source-registry and config reads on the served wire', () => {
  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    dir = mkdtempSync(join(tmpdir(), 'gbrain-member-source-config-'));
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: { verify: { memberWire: () => true } } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    const e = owner as unknown as BrainEngine;
    await addMember(e, OWNER);
    await setOwner(e, OWNER);
    await addMember(e, MEMBER);
    await createRustSource(owner, 'team-open', { canonical: 'git' }, OPEN_PATH);
    await createRustSource(owner, 'team-secret', { canonical: 'git', guest: true }, SECRET_PATH);
    const mint = async (name: string, sourceGrant: string[]) => {
      const minted = await mintLegacyToken(e, { name, scopes: ['read'], takesHolders: ['world'], sourceGrant });
      await bindCredential(e, { kind: 'token', id: minted.id }, { member: MEMBER });
      return minted;
    };
    const floored = await mint('bob-floored', ['default', 'team-open']);
    await setMinTrust(e, floored.id, 'agent_written');
    keys.floored = floored.token;
    keys.plain = (await mint('bob-plain', ['default', 'team-open'])).token;
    keys.guest = (await mint('bob-guest', ['default', 'team-secret'])).token;
    keys.owner = (await mintOwnerServerToken(e, 'owner-remote')).token;
    await e.setConfig(`${AUDIENCE}team-secret`, 'shared');
    await e.setConfig(`${AUDIENCE}team-open`, 'personal');
    await e.setConfig('search.mode', 'balanced');
    await e.setConfig('mentions.exclude_slugs', 'plans/team-secret-plan');
    await e.setConfig('sources.default', 'team-secret');
    // A policy approval is written only under the owner's proof; the fixture writes the row in that scope directly.
    await withOwnerProof({ method: 'terminal', by: OWNER, at: '2026-12-05T00:00:00.000Z' } as never, () => e.setConfig(APPROVAL, '{"scope":"owner"}'));
    approvalSeeded = (await e.getConfig(APPROVAL)) !== null;
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
  }, 120_000);

  afterAll(async () => {
    for (const c of open.splice(0)) c.close();
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  });

  test('the owner runs multi-user, and the policy approval row is seeded', () => {
    expect(owner.openStore('member-source-config').multiuser).toBe(true);
    expect(approvalSeeded).toBe(true);
  });

  test('the owner in process reads every source and key (the fixture holds what the member must not see)', async () => {
    const e = owner as unknown as BrainEngine;
    expect({
      rowSecret: (await e.readSourceRow('team-secret'))?.id ?? null,
      strictSecret: await e.getSourceStrictness('team-secret'),
      paths: (await e.listSourceLocalPaths()).filter(p => p === OPEN_PATH || p === SECRET_PATH).sort(),
      guest: await e.hasGuestSource(),
      ownerTokens: (await e.getConfig('rust_server.owner_token_ids')) ? 'listed' : null,
      secretAudience: (await e.getConfigValues([`${AUDIENCE}team-secret`])).map(r => `${r.key}=${r.value}`),
      listedAudience: [...await e.listConfigKeys(AUDIENCE)].sort(),
      approval: (await e.getConfig(APPROVAL)) ? 'read' : null,
    }).toEqual({
      rowSecret: 'team-secret', strictSecret: true, paths: [OPEN_PATH, SECRET_PATH].sort(), guest: true, ownerTokens: 'listed',
      secretAudience: [`${AUDIENCE}team-secret=shared`], listedAudience: [`${AUDIENCE}team-open`, `${AUDIENCE}team-secret`], approval: 'read',
    });
  });

  for (const which of ['floored', 'plain'] as const) {
    test(`a member key (${which === 'floored' ? 'with' : 'without'} a trust floor) reads only its granted sources and member keys`, async () => {
      expect(await reads(keys[which])).toEqual({
        rowSecret: both(null), rowOpen: both('team-open'),
        strictSecret: both(false), strictOpen: both(true),
        paths: both([OPEN_PATH]), guest: both(false),
        ownerTokens: both(REFUSED), secretAudience: both(REFUSED),
        openAudience: both(['search.mode=balanced', `${AUDIENCE}team-open=personal`]), openAudienceOne: both('personal'),
        listedAudience: both([`${AUDIENCE}team-open`]), listedServer: both('none'), approval: both(REFUSED), excludedSlugs: both(REFUSED),
        defaultSource: both(REFUSED), defaultSourceValues: both(REFUSED), listedDefault: both([]),
      });
    }, 60_000);
  }

  test('a member key granted the guest source reads that source and its guest bit', async () => {
    const got = await reads(keys.guest);
    expect({ rowSecret: got.rowSecret, rowOpen: got.rowOpen, guest: got.guest, paths: got.paths, secretAudience: got.secretAudience, listedAudience: got.listedAudience, defaultSource: got.defaultSource })
      .toEqual({ defaultSource: both('team-secret'), rowSecret: both('team-secret'), rowOpen: both(null), guest: both(true), paths: both([SECRET_PATH]), secretAudience: both([`${AUDIENCE}team-secret=shared`]), listedAudience: both([`${AUDIENCE}team-secret`]) });
  }, 60_000);

  test('an owner token over the wire reads every source and key as the owner does in process', async () => {
    expect(await reads(keys.owner)).toEqual({
      rowSecret: both('team-secret'), rowOpen: both('team-open'),
      strictSecret: both(true), strictOpen: both(true),
      paths: both([OPEN_PATH, SECRET_PATH].sort()), guest: both(true),
      ownerTokens: both('listed'), secretAudience: both([`${AUDIENCE}team-secret=shared`]),
      openAudience: both(['search.mode=balanced', `${AUDIENCE}team-open=personal`]), openAudienceOne: both('personal'),
      listedAudience: both([`${AUDIENCE}team-open`, `${AUDIENCE}team-secret`]), listedServer: both('some'), approval: both('read'), excludedSlugs: both('plans/team-secret-plan'),
      defaultSource: both('team-secret'), defaultSourceValues: both(['search.mode=balanced', 'sources.default=team-secret']), listedDefault: both(['sources.default']),
    });
  }, 60_000);

  test('a refused config read reaches the client with its one shape', async () => {
    const c = await connectServed(`gbrain+tcp://127.0.0.1:${listener.port}`, { token: keys.plain });
    open.push(c);
    const e = await c.request('call', 'getConfig', ['rust_server.owner_token_ids']).then(() => null, (err: Record<string, unknown>) => err);
    expect({ code: e?.code, reason: e?.reason, retryable: e?.retryable, why: e?.why, detail: e?.detail }).toEqual({
      code: 'permission_denied', reason: 'read_out_of_scope', retryable: false, why: 'the config key is owner-only or names a source outside the grant',
      detail: 'member=getConfig via=served caller=member_key read=nothing',
    });
  });
});
