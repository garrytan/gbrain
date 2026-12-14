/**
 * Remote MCP callers reach a Rust engine once it reports `access_control` (src/mcp/engine-access-refusal.ts no longer
 * refuses one): every scenario here dispatches a real tool call through `dispatchToolCall` with `{ remote: true }`
 * over BOTH the stdio and the HTTP transport markers, against a real Rust engine (the built addon) and, where the
 * scenario is cheap to mirror, against a PGLite engine whose payload the Rust answer must match, so the Rust
 * expectations are pinned to the SQL engine and not invented. Payloads are compared as parsed content, never as raw
 * JSON-RPC envelopes.
 *
 * What is covered end to end on the Rust store today:
 *  - whoami answers with the credential's member binding (readLiveMember), over a legacy token (http) and over the
 *    stdio config binding (mcp.stdio_member);
 *  - an asserted audience (X-Gbrain-On-Behalf-Of / request-level _meta.on_behalf_of) is accepted from a credential's
 *    may_act_for (readMayActFor) and resolved through readAudiencePrincipals, on http and (via
 *    mcp.stdio_may_act_for) on stdio;
 *  - audience refusals before any read: outside may_act_for, an unknown or disabled member, an audience in tool
 *    arguments;
 *  - an attested actor: the x-qm-actor id is resolved through the store's member link (readLinkedMember), a
 *    credential without the attest right is refused before any work;
 *  - request-to-request revocation: a revoked token or a disabled member reads as nobody on the very next request;
 *  - the requester-scope gate (a brain that serves several people refuses a read bound to nobody before any work);
 *  - folder rules: the store's rule writes and its isFolderRestricted / readFolderAccess reads match PGLite byte
 *    for byte, and the remote page read narrows by the same rule on both engines.
 *
 * Product gaps found while authoring (the store refuses these with `engine_capability_missing` today; the last test
 * pins the refusals so a store that starts serving them fails loudly and gains real assertions). readPageSnapshot and
 * searchKeywordPages take `excludePrivate` and judge a caller's record; the operation bodies after them still refuse:
 *  - page reads serve: get_page and list_pages answer each remote caller as the SQL engine does (two tests compare
 *    the raw answers). Keyword search serves a caller whose policy only narrows; for a caller whose member pages
 *    widen the policy it stops at findPagesByTitles (excludePrivate), which the store refuses.
 *  - writes refuse: put_page and remember run the persistence admission path (src/core/persistence/journal.ts
 *    admitWrite), which is raw SQL the Rust engine refuses; so no remote write runs end to end on Rust yet;
 *  - an attested read's hot-memory hop (memory_recall) refuses on the same raw-SQL path (the actor resolution itself
 *    succeeds, which the actor test pins);
 *  - a labelled-only member cannot be created on the Rust store: the write that sets access_members.labelled_only is
 *    raw SQL, so that scenario is absent from this file rather than weakened (the read lookup itself is served);
 *  - the real HTTP transport (src/mcp/http-transport.ts) cannot front a Rust engine without product changes: its
 *    bearer verifier reads access_tokens through sqlQueryForEngine (raw SQL), so every request would be refused
 *    401 before dispatch. HTTP is therefore covered through dispatchToolCall with `transport: 'http'`, the same
 *    shared dispatch the transport calls.
 *
 * The missing-capability guard (an engine without `access_control` refused before any work) is pinned in
 * test/rust-remote-dispatch-refusal.test.ts and not duplicated here.
 *
 * Gated like test/rust-engine-private-reads.test.ts: the tests skip silently without the built addon, and
 * GBRAIN_TEST_RUST_ARM=1 with no addon fails the run instead of skipping it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { addGroup, addMember, bindCredential, disableMember } from '../src/core/access/members.ts';
import { STDIO_MEMBER_KEY } from '../src/core/access/caller.ts';
import { OWNER_MEMBER_KEY } from '../src/core/search/private-visibility.ts';
import { DEFAULT_ATTEST_OPS, type AttestRight } from '../src/core/access/actor-model.ts';
import { STDIO_MAY_ACT_FOR_KEY } from '../src/core/access/audience.ts';
import type { AuthInfo } from '../src/core/operations.ts';
import { dispatchToolCall, type ToolResult } from '../src/mcp/dispatch.ts';
import { loadRustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { chunk, installChunks } from './engine-parity/chunk-fixtures.ts';

const TARGET = detectAddonTarget();
const BUILT = process.env.GBRAIN_TEST_RUST_ENGINE_ADDON
  ?? join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
// An arm that was asked for never skips: any of the three require flags with no addon is a failed run. The
// GBRAIN_TEST_REQUIRE_RUST_ADDON reference stays literal (not `process.env[name]`): the stress gate's skip
// exemption reads it to know this file runs where its owning workflow builds the addon.
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1'
  || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1'
  || process.env.GBRAIN_TEST_RUST_ARM === '1')) {
  throw new Error(`an addon-requiring arm was set (GBRAIN_TEST_REQUIRE_RUST_ADDON, GBRAIN_TEST_RUST_ADDON_REQUIRED or GBRAIN_TEST_RUST_ARM) but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

const SRC_A = 'remote-mcp-a';
const SRC_B = 'remote-mcp-b';
/** A world page in the granted source. */
const OPEN = { slug: 'notes/open', canary: 'canaryrmcpopen' };
/** A page that names its reader, a group page, and a private page, in the granted source. */
const ALICE_PAGE = { slug: 'notes/alice-plan', canary: 'canaryrmcpalice' };
const GROUP_PAGE = { slug: 'notes/team-plan', canary: 'canaryrmcpgroup' };
const PRIVATE_PAGE = { slug: 'notes/quiet-plan', canary: 'canaryrmcpquiet' };
/** A world page in the other source. */
const OTHER = { slug: 'notes/open-other', canary: 'canaryrmcpother' };
/** A page under the folder rule (ruleFolder). */
const RULED = { slug: 'partners/alice-example/plan', canary: 'canaryrmcpruled' };

const MEMBERS = ['alice-example', 'bob-example', 'eve-example'] as const;

type EngineKind = 'pglite' | 'rust';
type Json = Record<string, unknown>;

const body = (result: ToolResult): Json => JSON.parse(result.content[0]!.text) as Json;
const text = (result: ToolResult): string => result.content.map(c => c.text).join('\n');

/** The stable part of whoami's access view (token ids, readiness and feature flags are engine-run specific). */
const accessView = (json: Json) => {
  const access = json.access as Json;
  const applied = (access.applied ?? {}) as Json;
  return {
    member: access.member,
    groups: access.groups,
    may_act_for: access.may_act_for,
    bound_by: access.bound_by,
    applied: {
      member: applied.member,
      groups: applied.groups,
      audience: applied.audience,
      relaxation: applied.relaxation,
    },
  };
};

const errored = (result: ToolResult): boolean => result.isError === true;

/** A comparable view of a tool answer: the parsed JSON payload, volatile ids (dates, ids, counts of pages seen) aside. */
const strip = (json: Record<string, unknown>): unknown => {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (/^(updated_at|created_at|recorded_at|seen_at|revision|id)$/.test(k)) continue;
        out[k] = walk(v);
      }
      return out;
    }
    return value;
  };
  return walk(json);
};

/** The error envelope's code: refusals carry `code` (newer) or `error` (older). */
const codeOf = (result: ToolResult): string => {
  for (const block of result.content) {
    try {
      const json = JSON.parse(block.text) as Json;
      if (json.code !== undefined || json.error !== undefined) return String(json.code ?? json.error);
    } catch { /* a prose block: keep looking */ }
  }
  return '';
};

describe('remote MCP access on a Rust engine', () => {
  let dir: string;
  let pg: PGLiteEngine;
  let rust: RustEngine;
  /** Token row ids per engine, by scenario name. */
  const tokens: Record<EngineKind, Record<string, string>> = { pglite: {}, rust: {} };

  const rustStore = () => rust.openStore('rust-remote-mcp-access').brain;

  /** The credential a legacy-token caller carries, as the verifier builds it for the HTTP transport. */
  const httpAuth = (kind: EngineKind, name: string, over: Record<string, unknown> = {}): AuthInfo =>
    ({ token: 'test-token-text', clientId: tokens[kind][name]!, principal: { kind: 'legacy_token', id: tokens[kind][name]! },
      scopes: ['read', 'write'], sourceId: SRC_A, allowedSources: [SRC_A, SRC_B], ...over }) as unknown as AuthInfo;

  async function call(engine: BrainEngine, op: string, params: Record<string, unknown>, opts: Record<string, unknown> = {}): Promise<ToolResult> {
    return await dispatchToolCall(engine, op, params, {
      remote: true, sourceId: SRC_A, takesHoldersAllowList: ['world'], ...opts,
    } as Parameters<typeof dispatchToolCall>[3]);
  }

  const putPage = (engine: BrainEngine, sourceId: string, slug: string, title: string, canary: string, frontmatter: Record<string, unknown> = {}) =>
    engine.putPage(slug, { type: 'note', title, compiled_truth: `body of ${title}: ${canary}`, timeline: '', frontmatter } as never, { sourceId } as never);

  /** The parts of seeding that have one typed form on both engines, and the store/raw switch for the rest. */
  async function seedMembersAndTokens(kind: EngineKind, engine: BrainEngine): Promise<void> {
    for (const id of MEMBERS) {
      if (kind === 'rust') await (engine as RustEngine).insertAccessMember({ id, displayName: null, email: null, kind: 'person', groups: [], bindTokenId: null });
      else await addMember(engine, id);
    }
    if (kind === 'rust') {
      await (engine as RustEngine).addAccessGroupMembers('team-a', ['alice-example', 'bob-example']);
      const mint = async (name: string, extra: Record<string, unknown> = {}) => {
        const out = await (engine as RustEngine).insertAccessToken({
          name, token_hash: Buffer.from(`rust-remote-mcp:${name}`).toString('hex').padEnd(64, '0').slice(0, 64),
          scopes: ['read', 'write'], permissions: {}, source_grant: 'federated', source_id: SRC_A,
          federated_read: [SRC_A, SRC_B], allowed_operations: null, takes_holders: ['world'],
          revoked_at: null, created_at: new Date(), ...extra,
        });
        return String(out.id);
      };
      tokens.rust.alice = await mint('alice-token', { member_id: 'alice-example' });
      tokens.rust.bob = await mint('bob-token', { member_id: 'bob-example' });
      tokens.rust.eve = await mint('eve-token', { member_id: 'eve-example' });
      tokens.rust.unbound = await mint('unbound-token');
      tokens.rust.may = await mint('may-token', { member_id: null, may_act_for: ['member:alice-example', 'member:eve-example', 'group:team-a'] });
      tokens.rust.attest = await mint('attest-token');
      tokens.rust.wild = await mint('wild-token', { member_id: null, may_act_for: ['*'] });
    } else {
      await addGroup(engine, 'team-a', ['alice-example', 'bob-example']);
      const mint = async (name: string, member: string | null, mayActFor: string[] | null) => {
        const minted = await mintLegacyToken(engine, { name, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [SRC_A, SRC_B] });
        await bindCredential(engine, { kind: 'token', id: minted.id }, { member, mayActFor });
        return minted.id;
      };
      tokens.pglite.alice = await mint('alice-token', 'alice-example', null);
      tokens.pglite.bob = await mint('bob-token', 'bob-example', null);
      tokens.pglite.eve = await mint('eve-token', 'eve-example', null);
      tokens.pglite.unbound = await mint('unbound-token', null, null);
      tokens.pglite.may = await mint('may-token', null, ['member:alice-example', 'member:eve-example', 'group:team-a']);
      tokens.pglite.attest = await mint('attest-token', null, null);
      tokens.pglite.wild = await mint('wild-token', null, ['*']);
    }
  }

  beforeAll(async () => {
    if (!HAVE_ADDON) return;
    dir = mkdtempSync(join(tmpdir(), 'gbrain-rust-remote-mcp-'));
    pg = new PGLiteEngine();
    await pg.connect({ engine: 'pglite' } as never);
    await pg.initSchema();
    for (const source of [SRC_A, SRC_B]) await pg.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [source]);

    const addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    rust = openRustEngine({ addon, databasePath: dir });
    await rust.connect({ engine: 'pglite', database_path: dir } as never);
    await rust.initSchema();
    for (const source of [SRC_A, SRC_B]) await rustStore().upsertSource({ id: source, name: source, config: {}, local_path: null });

    for (const [kind, engine] of [['pglite', pg], ['rust', rust]] as const) await seedMembersAndTokens(kind, engine);

    for (const [slug, title, canary, frontmatter, source] of [
      [OPEN.slug, 'Open plan', OPEN.canary, {}, SRC_A],
      [ALICE_PAGE.slug, 'Alice plan', ALICE_PAGE.canary, { readable_by: ['member:alice-example'] }, SRC_A],
      [GROUP_PAGE.slug, 'Team plan', GROUP_PAGE.canary, { readable_by: ['group:team-a'] }, SRC_A],
      [PRIVATE_PAGE.slug, 'Quiet plan', PRIVATE_PAGE.canary, { visibility: 'private' }, SRC_A],
      [OTHER.slug, 'Other plan', OTHER.canary, {}, SRC_B],
      [RULED.slug, 'Ruled plan', RULED.canary, {}, SRC_A],
    ] as Array<[string, string, string, Record<string, unknown>, string]>) {
      await putPage(pg, source, slug, title, canary, frontmatter);
      await putPage(rust, source, slug, title, canary, frontmatter);
    }

    // The brains serve several people, with no grace window: an unbound read is refused on both engines.
    // (mcp.stdio_member, the stdio binding, is set per test that needs it.)
    for (const engine of [pg, rust] as BrainEngine[]) {
      await engine.setConfig('access.serves', 'several');
      await engine.setConfig('access.serves_since', '');
    }
  }, 240_000);

  afterAll(async () => {
    if (!HAVE_ADDON) return;
    await rust?.disconnect().catch(() => undefined);
    await pg?.disconnect().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  withAddon('the access_control capability lets a remote caller through: whoami answers with the credential member binding', async () => {
    // HTTP: a legacy token bound to a member, the identity read on the store (readLiveMember).
    const rustHttp = await call(rust, 'whoami', {}, { transport: 'http', auth: httpAuth('rust', 'alice') });
    const pgHttp = await call(pg, 'whoami', {}, { transport: 'http', auth: httpAuth('pglite', 'alice') });
    expect(errored(rustHttp)).toBe(false);
    expect(accessView(body(rustHttp))).toEqual(accessView(body(pgHttp)));
    expect(accessView(body(rustHttp))).toEqual({
      member: 'alice-example', groups: ['team-a'], may_act_for: null, bound_by: 'credential',
      applied: { member: 'alice-example', groups: ['team-a'], audience: null, relaxation: 'none' },
    });
    // stdio: the server's own config binding (mcp.stdio_member), resolved on the store, no credential at all.
    await rust.setConfig(STDIO_MEMBER_KEY, 'alice-example');
    await pg.setConfig(STDIO_MEMBER_KEY, 'alice-example');
    try {
      const rustStdio = await call(rust, 'whoami', {}, { transport: 'stdio' });
      const pgStdio = await call(pg, 'whoami', {}, { transport: 'stdio' });
      expect(errored(rustStdio)).toBe(false);
      expect(accessView(body(rustStdio))).toEqual(accessView(body(pgStdio)));
      expect(accessView(body(rustStdio))).toMatchObject({ member: 'alice-example', groups: ['team-a'], bound_by: 'stdio_config' });
    } finally {
      await rust.setConfig(STDIO_MEMBER_KEY, '');
      await pg.setConfig(STDIO_MEMBER_KEY, '');
    }
  }, 120_000);

  withAddon('a credential bound to the brain owner reads as the owner', async () => {
    // The owner is a config-named live member (access.owner_member); the identity match happens on the store's
    // member read, and the owner's privacy relaxation shows in the applied view on both engines.
    await rust.setConfig(OWNER_MEMBER_KEY, 'alice-example');
    await pg.setConfig(OWNER_MEMBER_KEY, 'alice-example');
    try {
      const rustOwner = await call(rust, 'whoami', {}, { transport: 'http', auth: httpAuth('rust', 'alice') });
      const pgOwner = await call(pg, 'whoami', {}, { transport: 'http', auth: httpAuth('pglite', 'alice') });
      expect(errored(rustOwner)).toBe(false);
      expect(accessView(body(rustOwner))).toEqual(accessView(body(pgOwner)));
      expect(accessView(body(rustOwner)).applied).toMatchObject({ member: 'alice-example', relaxation: 'owner' });
    } finally {
      await rust.setConfig(OWNER_MEMBER_KEY, '');
      await pg.setConfig(OWNER_MEMBER_KEY, '');
    }
  }, 120_000);

  withAddon('an asserted audience within may_act_for is accepted and the answer reads as the audience', async () => {
    // One member: the answer carries that member's identity (member and groups) and the audience.
    for (const [label, channels] of [['header', { header: 'alice-example' }], ['requestMeta', { requestMeta: { on_behalf_of: ['alice-example'] } }]] as const) {
      const rustOut = await call(rust, 'whoami', {}, { transport: 'http', auth: httpAuth('rust', 'may'), onBehalfOf: channels });
      const pgOut = await call(pg, 'whoami', {}, { transport: 'http', auth: httpAuth('pglite', 'may'), onBehalfOf: channels });
      expect({ label, errored: errored(rustOut) }).toEqual({ label, errored: false });
      expect({ label, ...accessView(body(rustOut)) }).toEqual({ label, ...accessView(body(pgOut)) });
      expect(accessView(body(rustOut)).applied).toEqual({ member: 'alice-example', groups: ['team-a'], audience: ['member:alice-example'], relaxation: 'none' });
    }
    // A group audience: the group is one principal, the credential's own member never leaks into the view.
    const rustGroup = await call(rust, 'whoami', {}, { transport: 'http', auth: httpAuth('rust', 'may'), onBehalfOf: { header: 'group:team-a' } });
    const pgGroup = await call(pg, 'whoami', {}, { transport: 'http', auth: httpAuth('pglite', 'may'), onBehalfOf: { header: 'group:team-a' } });
    expect(accessView(body(rustGroup))).toEqual(accessView(body(pgGroup)));
    expect(accessView(body(rustGroup)).applied).toEqual({ member: null, groups: ['team-a'], audience: ['group:team-a'], relaxation: 'none' });
    // stdio: the audience is bounded by config mcp.stdio_may_act_for, read on the store, and re-read per call.
    await rust.setConfig(STDIO_MAY_ACT_FOR_KEY, 'alice-example,group:team-a');
    await pg.setConfig(STDIO_MAY_ACT_FOR_KEY, 'alice-example,group:team-a');
    try {
      const rustStdio = await call(rust, 'whoami', {}, { transport: 'stdio', onBehalfOf: { requestMeta: { on_behalf_of: ['alice-example'] } } });
      const pgStdio = await call(pg, 'whoami', {}, { transport: 'stdio', onBehalfOf: { requestMeta: { on_behalf_of: ['alice-example'] } } });
      expect(errored(rustStdio)).toBe(false);
      expect(accessView(body(rustStdio))).toEqual(accessView(body(pgStdio)));
      expect(accessView(body(rustStdio)).applied).toMatchObject({ audience: ['member:alice-example'] });
    } finally {
      await rust.setConfig(STDIO_MAY_ACT_FOR_KEY, '');
      await pg.setConfig(STDIO_MAY_ACT_FOR_KEY, '');
    }
  }, 120_000);

  withAddon('an audience outside may_act_for, in tool arguments, or naming nobody live is refused before any read', async () => {
    // Not permitted: the unbound credential lists nobody in may_act_for.
    const notPermitted = async (kind: EngineKind, engine: BrainEngine) =>
      await call(engine, 'whoami', {}, { transport: 'http', auth: httpAuth(kind, 'unbound'), onBehalfOf: { header: 'alice-example' } });
    const rustRefused = await notPermitted('rust', rust);
    const pgRefused = await notPermitted('pglite', pg);
    expect(errored(rustRefused)).toBe(true);
    expect(codeOf(rustRefused)).toBe('on_behalf_of_not_permitted');
    expect(codeOf(rustRefused)).toBe(codeOf(pgRefused));
    for (const refused of [rustRefused, pgRefused]) expect(text(refused)).not.toContain(OPEN.canary);

    // Tool arguments never choose the audience, even beside a valid header.
    const inArguments = await call(rust, 'whoami', { on_behalf_of: ['alice-example'] }, { transport: 'http', auth: httpAuth('rust', 'may'), onBehalfOf: { header: 'alice-example' } });
    expect(errored(inArguments)).toBe(true);
    expect(codeOf(inArguments)).toBe('on_behalf_of_in_arguments');

    // A member nobody live names (an unknown id) is refused rather than read as a guest.
    const unknown = async (kind: EngineKind, engine: BrainEngine) =>
      await call(engine, 'whoami', {}, { transport: 'http', auth: httpAuth(kind, 'wild'), onBehalfOf: { header: 'ghost-example' } });
    const rustUnknown = await unknown('rust', rust);
    expect(codeOf(rustUnknown)).toBe('on_behalf_of_unknown_member');
    expect(codeOf(rustUnknown)).toBe(codeOf(await unknown('pglite', pg)));
  }, 120_000);

  withAddon('an attested actor resolves through the store member link, and a credential without the attest right is refused', async () => {
    // No attest right (as the verifier reports a credential without one): refused before anything runs.
    const noRight = async (kind: EngineKind, engine: BrainEngine) =>
      await call(engine, 'whoami', {}, { transport: 'http', auth: httpAuth(kind, 'unbound', { attest: null }), actor: { header: 'U0ALICE' } });
    const rustNoRight = await noRight('rust', rust);
    expect(errored(rustNoRight)).toBe(true);
    expect(codeOf(rustNoRight)).toBe('actor_not_attested');
    expect(text(rustNoRight)).toContain('may not name the person it acts for');
    expect(codeOf(rustNoRight)).toBe(codeOf(await noRight('pglite', pg)));

    // A malformed actor id is refused before membership is checked.
    const invalid = await call(rust, 'whoami', {}, { transport: 'http', auth: httpAuth('rust', 'attest', { attest: null }), actor: { header: 'not a valid id' } });
    expect(codeOf(invalid)).toBe('actor_not_attested');
    expect(text(invalid)).toContain('canonical person id');

    // The attest right (as the verifier derives it from the token row) plus the store's member link: the person is
    // resolved through readLinkedMember on the Rust store. The attested read's hot-memory hop then meets the raw-SQL
    // write-admission gap (see the header comment) and refuses with engine_capability_missing -- never with an
    // actor refusal, which would mean the link lookup did not run.
    await rustStore().insertAccessMemberLink('qm', 'U0ALICE', 'alice-example');
    await pg.executeRaw("INSERT INTO access_member_links (system, external_id, member_id) VALUES ('qm', 'U0ALICE', 'alice-example')");
    const attest: AttestRight = { system: 'qm', ops: [...DEFAULT_ATTEST_OPS], sources: null };
    const rustAttested = await call(rust, 'memory_recall', { query: 'anything' }, { transport: 'http', auth: httpAuth('rust', 'attest', { attest }), actor: { header: 'U0ALICE' } });
    expect(errored(rustAttested)).toBe(true);
    expect(codeOf(rustAttested)).toBe('engine_capability_missing');
    expect(text(rustAttested)).not.toContain('actor_');
    // The same call on the SQL engine is answered (its hot-memory lane runs there): the Rust refusal is the store gap.
    const pgAttested = await call(pg, 'memory_recall', { query: 'anything' }, { transport: 'http', auth: httpAuth('pglite', 'attest', { attest }), actor: { header: 'U0ALICE' } });
    expect(errored(pgAttested)).toBe(false);
    // An unlinked id reads as nobody: memory_recall answers actor_unlinked as the empty result the turn goes on
    // with (GST-359 D), its code in _meta.access, on the store link read too.
    const rustUnlinked = await call(rust, 'memory_recall', { query: 'anything' }, { transport: 'http', auth: httpAuth('rust', 'attest', { attest }), actor: { header: 'U0GHOST' } });
    expect(errored(rustUnlinked)).toBe(false);
    expect(text(rustUnlinked)).toBe('');
    expect(((rustUnlinked._meta?.access as Json | undefined)?.code)).toBe('actor_unlinked');
  }, 120_000);

  withAddon('revoking the token or disabling its member takes effect on the very next request', async () => {
    // A member's audience is accepted, then the member is disabled, then the same audience is refused: no
    // authorization state outlives its request.
    const eveAudience = async (kind: EngineKind, engine: BrainEngine) =>
      await call(engine, 'whoami', {}, { transport: 'http', auth: httpAuth(kind, 'may'), onBehalfOf: { header: 'eve-example' } });
    expect(errored(await eveAudience('rust', rust))).toBe(false);
    expect(errored(await eveAudience('pglite', pg))).toBe(false);
    await rust.setAccessMemberDisabled('eve-example', true);
    await disableMember(pg, 'eve-example');
    const rustDisabled = await eveAudience('rust', rust);
    expect(errored(rustDisabled)).toBe(true);
    expect(codeOf(rustDisabled)).toBe('on_behalf_of_unknown_member');
    expect(codeOf(rustDisabled)).toBe(codeOf(await eveAudience('pglite', pg)));
    // The disabled member's own credential reads as nobody on the next whoami, on both engines.
    const eveSelf = async (kind: EngineKind, engine: BrainEngine) =>
      await call(engine, 'whoami', {}, { transport: 'http', auth: httpAuth(kind, 'eve') });
    expect(accessView(body(await eveSelf('rust', rust)))).toEqual(accessView(body(await eveSelf('pglite', pg))));
    expect(accessView(body(await eveSelf('rust', rust)))).toMatchObject({ member: null, bound_by: 'none' });

    // A revoked token reads as nobody on the next request too: the binding is re-read per request from the store.
    // Dedicated tokens, so the other tests' credentials stay live.
    const mintRevokeToken = async (kind: EngineKind, engine: BrainEngine): Promise<string> => {
      if (kind === 'rust') {
        return String((await (engine as RustEngine).insertAccessToken({
          name: 'revoke-token', token_hash: Buffer.from('rust-remote-mcp:revoke-token').toString('hex').padEnd(64, '0').slice(0, 64),
          scopes: ['read', 'write'], permissions: {}, source_grant: 'federated', source_id: SRC_A,
          federated_read: [SRC_A, SRC_B], allowed_operations: null, takes_holders: ['world'],
          revoked_at: null, created_at: new Date(), member_id: 'alice-example',
        })).id);
      }
      const minted = await mintLegacyToken(engine, { name: 'revoke-token', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [SRC_A, SRC_B] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: 'alice-example' });
      return minted.id;
    };
    const revokeSelf = (kind: EngineKind, engine: BrainEngine, id: string) =>
      call(engine, 'whoami', {}, { transport: 'http', auth: httpAuth(kind, 'revoke', { clientId: id, principal: { kind: 'legacy_token', id } }) });
    const rustRevokeId = await mintRevokeToken('rust', rust);
    const pgRevokeId = await mintRevokeToken('pglite', pg);
    expect(accessView(body(await revokeSelf('rust', rust, rustRevokeId))).member).toBe('alice-example');
    await rust.revokeAccessToken(rustRevokeId);
    await pg.executeRaw('UPDATE access_tokens SET revoked_at = now() WHERE id = $1::uuid', [pgRevokeId]);
    const rustRevoked = await revokeSelf('rust', rust, rustRevokeId);
    expect(accessView(body(rustRevoked))).toEqual(accessView(body(await revokeSelf('pglite', pg, pgRevokeId))));
    expect(accessView(body(rustRevoked))).toMatchObject({ member: null, groups: [], bound_by: 'none' });
  }, 120_000);

  withAddon('a read bound to nobody is refused requester_scope_required before any work, and a bound read passes the gate', async () => {
    // The brain serves several people (set at seed, no grace window): the unbound credential's read is refused
    // before the engine is asked for anything, on both transports.
    for (const [label, opts] of [['http', { transport: 'http', auth: httpAuth('rust', 'unbound') }], ['stdio', { transport: 'stdio' }]] as const) {
      const out = await call(rust, 'get_timeline', { slug: OPEN.slug }, opts);
      expect(errored(out)).toBe(true);
      expect(codeOf(out)).toBe('requester_scope_required');
      expect(text(out)).not.toContain(OPEN.canary);
      const pgOut = await call(pg, 'get_timeline', { slug: OPEN.slug }, opts);
      expect({ label, code: codeOf(pgOut) }).toEqual({ label, code: 'requester_scope_required' });
    }
    // A credential bound to a member passes the gate and its read answers: the timeline entries the SQL engine
    // answers with, byte for byte in the payload.
    const opts = { transport: 'http' as const, auth: httpAuth('rust', 'bob') };
    const pgOpts = { transport: 'http' as const, auth: httpAuth('pglite', 'bob') };
    const bound = await call(rust, 'get_timeline', { slug: OPEN.slug }, opts);
    expect(errored(bound)).toBe(false);
    const pgBound = await call(pg, 'get_timeline', { slug: OPEN.slug }, pgOpts);
    expect(errored(pgBound)).toBe(false);
    expect(strip(body(bound))).toEqual(strip(body(pgBound)));
  }, 120_000);

  /**
   * The folder rule, written once per file run by whichever test needs it first (each test also runs alone by name):
   * pages under partners/ read only for member:alice-example. The SQL arm writes the rows through raw SQL
   * (test/engine-parity/harness.ts restrictFolder) and stamps the one ruled page with its source-qualified rule id, as
   * the apply path does; the Rust arm writes the rule through the store and writes the page again under it.
   */
  let folderRuled: Promise<void> | undefined;
  const ruleFolder = () => folderRuled ??= (async () => {
    await rustStore().putAccessPolicyState(SRC_A);
    await rustStore().putAccessRule({ source_id: SRC_A, rule_id: 'remote-mcp-rule', prefix: 'partners/', readable_by: ['member:alice-example'], revision: 1 });
    await pg.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [SRC_A]);
    await pg.executeRaw(`INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, 'remote-mcp-rule', 'partners/', ARRAY['member:alice-example'], 1)`, [SRC_A]);
    await pg.executeRaw(`UPDATE pages SET folder_rule_ids = ARRAY[$1::text] WHERE source_id = $2 AND slug = $3`,
      [`${SRC_A}:remote-mcp-rule`, SRC_A, RULED.slug]);
    await putPage(rust, SRC_A, RULED.slug, 'Ruled plan', RULED.canary);
  })();

  withAddon('folder rules narrow the store reads the same as the SQL engine, and the remote page read they gate narrows the same on Rust', async () => {
    await ruleFolder();

    // Typed reads, byte-identical: the prefix is restricted, everything outside it is not, and the rulebook the
    // caller's record is judged by names the same rule on both engines.
    expect({ rust: await rust.isFolderRestricted(SRC_A, RULED.slug), pg: await pg.isFolderRestricted(SRC_A, RULED.slug) })
      .toEqual({ rust: true, pg: true });
    expect({ rust: await rust.isFolderRestricted(SRC_A, OPEN.slug), pg: await pg.isFolderRestricted(SRC_A, OPEN.slug) })
      .toEqual({ rust: false, pg: false });
    const rules = (rows: Awaited<ReturnType<BrainEngine['readFolderAccess']>>) =>
      rows.rules.map(r => ({ source_id: r.source_id, rule_id: r.rule_id, readable_by: [...r.readable_by] })).sort((a, b) => a.rule_id.localeCompare(b.rule_id));
    expect(rules(await rust.readFolderAccess(['member:alice-example']))).toEqual(rules(await pg.readFolderAccess(['member:alice-example'])));
    expect(rules(await rust.readFolderAccess(['member:bob-example']))).toEqual(rules(await pg.readFolderAccess(['member:bob-example'])));
    expect(rules(await rust.readFolderAccess(['member:bob-example']))).toEqual([]);

    // The SQL engine's remote read narrows by the rule: the reader reads the page, the other member does not.
    const pgAlice = await call(pg, 'get_page', { slug: RULED.slug }, { transport: 'http', auth: httpAuth('pglite', 'alice') });
    expect(errored(pgAlice)).toBe(false);
    expect(text(pgAlice)).toContain(RULED.canary);
    const pgBob = await call(pg, 'get_page', { slug: RULED.slug }, { transport: 'http', auth: httpAuth('pglite', 'bob') });
    expect(errored(pgBob)).toBe(true);
    expect(text(pgBob)).not.toContain(RULED.canary);

    // The same three denials a timeline read makes: a page that names a reader the caller is not, a private page,
    // and a folder-ruled page all answer nothing for this member. Positive control: alice's timeline on the page
    // that names her carries the entry's canary on the SQL engine (the Rust engine's get_timeline with entries
    // still stops at its readRowTrustRows gap), so the deny assertions below are real on the SQL arm, never vacuous.
    // A timeline entry on every denied page, on BOTH engines: the denials below are real (each engine's privacy
    // filter drops an entry that exists), never vacuous, and the canary would show if a filter broke.
    for (const page of [ALICE_PAGE, PRIVATE_PAGE, RULED]) {
      await pg.addTimelineEntry(page.slug, { date: '2026-01-01', summary: `${page.canary} entry` }, { sourceId: SRC_A });
      await rust.addTimelineEntry(page.slug, { date: '2026-01-01', summary: `${page.canary} entry` }, { sourceId: SRC_A });
    }
    await pg.addTimelineEntry(OPEN.slug, { date: '2026-01-01', summary: `${OPEN.canary} entry` }, { sourceId: SRC_A });
    await rust.addTimelineEntry(OPEN.slug, { date: '2026-01-01', summary: `${OPEN.canary} entry` }, { sourceId: SRC_A });
    // Positive control: alice reads the timeline of the page that names her, and sees her entry's canary.
    const pgAliceTimeline = await call(pg, 'get_timeline', { slug: ALICE_PAGE.slug }, { transport: 'http', auth: httpAuth('pglite', 'alice') });
    expect(text(pgAliceTimeline)).toContain(ALICE_PAGE.canary);
    const bobDenies: Array<[typeof ALICE_PAGE, string]> = [[ALICE_PAGE, 'readable_by'], [PRIVATE_PAGE, 'private'], [RULED, 'folder_ruled']];
    let identical = 0;
    const rustStops: Record<string, number> = {};
    for (const [page, kind] of bobDenies) {
      const rustOut = await call(rust, 'get_timeline', { slug: page.slug }, { transport: 'http', auth: httpAuth('rust', 'bob') });
      const pgOut = await call(pg, 'get_timeline', { slug: page.slug }, { transport: 'http', auth: httpAuth('pglite', 'bob') });
      expect({ kind, canary: text(pgOut).includes(page.canary) }).toEqual({ kind, canary: false });
      expect({ kind, canary: text(rustOut).includes(page.canary) }).toEqual({ kind, canary: false });
      // Byte-identical when both engines answer (an empty timeline is: stampRowTrust on zero rows stays empty, so a
      // denied read never reaches the readRowTrustRows gap); where the Rust engine stops, the exact named stop is
      // pinned and counted, so a change in either direction fails this test.
      if (codeOf(rustOut) === '') {
        expect(strip(body(rustOut))).toEqual(strip(body(pgOut)));
        identical++;
      } else {
        expect(codeOf(rustOut)).toBe('engine_capability_missing');
        expect(text(rustOut)).toContain('readRowTrustRows');
        rustStops[kind] = (rustStops[kind] ?? 0) + 1;
      }
    }
    // The pinned tally for the three deny reads: all three compare byte-identical (each engine's empty answer to a
    // denied page with a live entry). If the gap ever stops one, the stop moves into rustStops and this goes red.
    expect({ identical, rustStops }).toEqual({ identical: 3, rustStops: {} });
    // The Rust engine's remote read narrows by the same rule: the reader reads the page, the other member is refused
    // with the SQL engine's code. (The get_page test compares every answer byte for byte.)
    const rustRead = await call(rust, 'get_page', { slug: RULED.slug }, { transport: 'http', auth: httpAuth('rust', 'alice') });
    expect(errored(rustRead)).toBe(false);
    expect(text(rustRead)).toContain(RULED.canary);
    const rustBob = await call(rust, 'get_page', { slug: RULED.slug }, { transport: 'http', auth: httpAuth('rust', 'bob') });
    expect(errored(rustBob)).toBe(true);
    expect(text(rustBob)).not.toContain(RULED.canary);
    expect(codeOf(rustBob)).toBe(codeOf(pgBob));
  }, 120_000);

  withAddon('a widening caller\'s search and the write operations refuse on the Rust engine today (documented product gaps)', async () => {
    // Pinned so a store that starts serving these fails loudly and gains real allowed/denied read and write
    // assertions. The refusals are the product's own typed ones (see the header comment for the product-code origin
    // of each):
    //  - reads: get_page and list_pages serve (the next tests compare their answers with the SQL engine). Keyword search
    //    serves a caller whose policy only narrows (bob); for a caller whose member pages widen the policy (alice) the
    //    op stops at findPagesByTitles with excludePrivate, which the store does not serve.
    //  - writes: the persistence admission path (src/core/persistence/journal.ts) is raw SQL, which the Rust engine
    //    refuses, so put_page and remember never run end to end (remember's refusal is classified `unavailable`).
    // The folder rule names alice, so it widens her policy; seeded here so the pin does not hang on test order.
    await ruleFolder();
    const caller = { transport: 'http', auth: httpAuth('rust', 'bob') };
    const cases: Array<[string, Record<string, unknown>, Record<string, unknown>, string]> = [
      ['search', { query: OPEN.canary, match: 'keyword', fields: 'full', limit: 10 }, { transport: 'http', auth: httpAuth('rust', 'alice') }, 'engine_capability_missing'],
      ['put_page', { slug: 'notes/written-remote', content: '---\ntype: note\ntitle: Written\n---\n\nWritten remotely.' }, caller, 'engine_capability_missing'],
      ['remember', { fact: 'Alice likes canaryrmcpfacts', provenance: 'test' }, caller, 'unavailable'],
    ];
    for (const [op, params, opts, code] of cases) {
      const out = await call(rust, op, params, opts);
      expect({ op, errored: errored(out) }).toEqual({ op, errored: true });
      expect({ op, code: codeOf(out) }).toEqual({ op, code });
    }
    // The search refusal names its member; the same search by a narrowing caller (bob) answers with the open page,
    // as the SQL engine does. OPEN's text is installed as a sealed (searchable) projection on both engines first, so
    // an empty answer cannot pass.
    for (const engine of [pg, rust] as BrainEngine[]) {
      await installChunks(engine, OPEN.slug, [chunk(0, `body of Open plan: ${OPEN.canary}`)], { sourceId: SRC_A });
    }
    const search = { query: OPEN.canary, match: 'keyword', fields: 'full', limit: 10 };
    expect(text(await call(rust, 'search', search, { transport: 'http', auth: httpAuth('rust', 'alice') }))).toContain('member=findPagesByTitles');
    const rustBob = await call(rust, 'search', search, caller);
    const pgBob = await call(pg, 'search', search, { transport: 'http', auth: httpAuth('pglite', 'bob') });
    expect({ rust: errored(rustBob), pg: errored(pgBob) }).toEqual({ rust: false, pg: false });
    const slugs = (out: ToolResult) => [...new Set([...text(out).matchAll(/"slug":\s*"([^"]+)"/g)].map((m) => m[1]))].sort();
    expect(slugs(pgBob)).toEqual([OPEN.slug]);
    expect(slugs(rustBob)).toEqual(slugs(pgBob));
    expect(text(rustBob)).toContain(OPEN.canary);
  }, 120_000);

  withAddon('get_page answers each remote caller as the SQL engine does: the same page or the same refusal, same keys in the same order', async () => {
    await ruleFolder();
    // Every page this file seeds, read by alice and by bob. Each answer, allowed or denied, compares with the SQL
    // engine's as raw JSON with every key in its order; only each engine's own timestamp digits, row ids and revision uuids
    // (a random id per write) go.
    const view = (out: ToolResult) => out.content.map((c) => c.text).join('\n')
      .replace(/("(?:updated_at|updated_at_iso|created_at|effective_date)":\s*")([^"]*)"/g, (_m, head: string, ts: string) => `${head}${ts.replace(/\d/g, 'd')}"`)
      .replace(/("(?:id|page_id)":\s*)\d+/g, '$1<id>')
      .replace(/("(?:revision|knowledge_revision|text_projection_revision)":\s*")[0-9a-f-]{36}"/g, '$1<uuid>"');
    const read: Record<string, string[]> = { alice: [], bob: [] };
    for (const who of ['alice', 'bob'] as const) {
      for (const page of [OPEN, GROUP_PAGE, ALICE_PAGE, PRIVATE_PAGE, RULED]) {
        const rustOut = await call(rust, 'get_page', { slug: page.slug }, { transport: 'http', auth: httpAuth('rust', who) });
        const pgOut = await call(pg, 'get_page', { slug: page.slug }, { transport: 'http', auth: httpAuth('pglite', who) });
        expect({ who, slug: page.slug, rust: errored(rustOut) }).toEqual({ who, slug: page.slug, rust: errored(pgOut) });
        expect({ who, slug: page.slug, rust: view(rustOut) }).toEqual({ who, slug: page.slug, rust: view(pgOut) });
        if (text(rustOut).includes(page.canary)) read[who]!.push(page.slug);
      }
    }
    // Bob is denied Alice's page (readable_by), the private page and the folder-ruled page; Alice reads her own page
    // and the page her folder rule grants. Both read the open page.
    expect(read.bob).toContain(OPEN.slug);
    for (const denied of [ALICE_PAGE, PRIVATE_PAGE, RULED]) expect(read.bob).not.toContain(denied.slug);
    expect(read.alice).toEqual(expect.arrayContaining([OPEN.slug, ALICE_PAGE.slug, RULED.slug]));
  }, 120_000);

  withAddon('list_pages answers each remote caller as the SQL engine does: same pages, same keys in the same order', async () => {
    // The listColumnsOnly projection (store-members/pages.ts) feeds list_pages; the caller's page policy still narrows it.
    const seen: Record<string, string[]> = {};
    for (const who of ['alice', 'bob'] as const) {
      const rustOut = await call(rust, 'list_pages', { slug_prefix: 'notes/' }, { transport: 'http', auth: httpAuth('rust', who) });
      const pgOut = await call(pg, 'list_pages', { slug_prefix: 'notes/' }, { transport: 'http', auth: httpAuth('pglite', who) });
      expect({ who, rust: errored(rustOut), pg: errored(pgOut) }).toEqual({ who, rust: false, pg: false });
      // JSON.stringify keeps every key in its order, so a missing, extra or reordered key fails here, not only a different
      // value. Each engine stamps its own write time (PGLite's clock ticks in milliseconds) and numbers its own rows, so
      // only the digits of a timestamp string and of a row id go; the timestamp's spelling and every key stay.
      const view = (out: ToolResult) => JSON.stringify(body(out))
        .replace(/("(?:updated_at|updated_at_iso|created_at)":")([^"]*)"/g, (_m, head: string, ts: string) => `${head}${ts.replace(/\d/g, 'd')}"`)
        .replace(/("id":)\d+/g, '$1<id>');
      expect(view(rustOut)).toBe(view(pgOut));
      seen[who] = (JSON.stringify(body(rustOut)).match(/notes\/[a-z-]+/g) ?? []).sort();
    }
    // Bob is denied Alice's page (readable_by) and the private page; Alice reads her own page.
    expect(seen.bob).toContain(OPEN.slug);
    expect(seen.bob).not.toContain(ALICE_PAGE.slug);
    expect(seen.bob).not.toContain(PRIVATE_PAGE.slug);
    expect(seen.alice).toContain(ALICE_PAGE.slug);
  }, 120_000);
});
