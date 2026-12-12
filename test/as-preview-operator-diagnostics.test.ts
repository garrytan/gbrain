/**
 * A local `--as <member>` preview runs with `remote` false and the member's read policy. Operator-facing reads that
 * decided what a reader gets on the bare `remote` flag took the trusted shape under it, so the preview showed what the
 * member's own key never gets: the bulk name list, ingest log rows naming private pages and host paths, owner-only
 * ledger actions, raw loop evidence, another member's personal-source pages in the counters, write attribution, the
 * code reads, and another principal's write receipt. Each case runs one op three ways (the member's remote key, the
 * operator's `--as` preview composed as the CLI composes it, and the trusted local caller) and the preview must answer
 * as the remote member does, while the trusted local caller keeps the whole view.
 *
 * Seams: a team source the member reads, and a personal source bound to carol-example that bob-example never reads.
 * Personal source bindings are written with SQL, so this covers the PGLite and Postgres arms.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { importCodeFile } from '../src/core/import-file.ts';
import { WITHDRAWN_DETAIL_VERSION } from '../src/core/facts/withdrawal.ts';
import { upsertOpenLoop } from '../src/core/loops/loops-store.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const OTHER = 'carol-example';
const TEAM = 'team-example';
const HIDDEN_SOURCE = 'dm-carol-example';
const ALICE = 'people/alice-diag-example';
const GERDA = 'people/gerda-diag-example';
const TEAMMATE = 'people/team-diag-example';
const CAROL_PAGE = 'people/carol-diag-secret';
const PRIVATE_PAGE = 'notes/private-diag-example';
const HUB_PAGES = ['notes/hub-diag-a', 'notes/hub-diag-b', 'notes/hub-diag-c'];
const CODE_SOURCE = `export interface DispatchOptions {
  attempts: number;
  label: string;
}

export function dispatchRecord(options: DispatchOptions): string {
  const attempts = options.attempts > 0 ? options.attempts : 1;
  if (!options.label) throw new Error('dispatchRecord requires a label');
  return options.label + ':' + attempts;
}

export function retryDispatch(options: DispatchOptions, extra: number): string {
  return dispatchRecord({ ...options, attempts: options.attempts + extra });
}
`;
const HOST_PATH = '/home/opsuser/brain-checkout/inbox/notes.md';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
type Tokens = { read: Caller; admin: Caller; write: Caller; otherWrite: Caller };
type Arm = { backend: string; engine: BrainEngine; close: () => Promise<void>; tokens?: Tokens };
const arms: Arm[] = [];

beforeAll(async () => {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
  for (const backend of testBackends()) {
    if (backend === 'pglite') {
      const engine = new PGLiteEngine();
      await engine.connect({ engine: 'pglite' } as never);
      await engine.initSchema();
      arms.push({ backend, engine, close: () => engine.disconnect() });
    } else {
      arms.push({ backend, ...(await isolatedPersistencePostgres(process.env.DATABASE_URL!)) });
    }
  }
  for (const arm of arms) arm.tokens = await seed(arm.engine);
}, 180_000);

afterAll(async () => {
  resetGateway();
  for (const arm of arms) await arm.close();
});

async function mint(engine: BrainEngine, name: string, member: string, scopes: string[]): Promise<Caller> {
  const grant = ['default', TEAM];
  const minted = await mintLegacyToken(engine, { name, scopes, sourceGrant: grant, takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  return { token: '', clientId: name, principal: { kind: 'legacy_token', id: minted.id }, member: { id: member, groups: [] },
    sourceId: 'default', allowedSources: grant, hasSourceGrant: true, scopes, readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
}

async function seed(engine: BrainEngine): Promise<Tokens> {
  __resetPrivateVisibilityCacheForTests();
  for (const id of [TEAM, HIDDEN_SOURCE]) {
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`, [id]);
  }
  for (const m of [OWNER, MEMBER, OTHER]) await addMember(engine, m);
  await setOwner(engine, OWNER);
  await bindMemberSource(engine, OTHER, HIDDEN_SOURCE);
  const put = (slug: string, title: string, sourceId: string, type = 'person', frontmatter?: Record<string, unknown>) =>
    engine.putPage(slug, { type, title, compiled_truth: `${title} keeps a ledger.`, timeline: '', ...(frontmatter ? { frontmatter } : {}) } as never, { sourceId });
  await put(ALICE, 'Alice Diag Example', 'default');
  await put(GERDA, 'Gerda Diagnostic', 'default');
  await put(TEAMMATE, 'Team Diag Example', TEAM);
  await put(CAROL_PAGE, 'Carol Diag Secret', HIDDEN_SOURCE);
  await put(PRIVATE_PAGE, 'Private Diag Example', 'default', 'person', { visibility: 'private' });
  for (const slug of HUB_PAGES) await put(slug, `Hub ${slug}`, 'default', 'note');
  const link = (from: string, to: string) => engine.addLink(from, to, '', 'references', 'manual', undefined, undefined, { fromSourceId: 'default', toSourceId: 'default' });
  for (const slug of HUB_PAGES) await link(slug, PRIVATE_PAGE);
  await link(ALICE, PRIVATE_PAGE);
  return {
    read: await mint(engine, 'diag-read-token', MEMBER, ['read']),
    admin: await mint(engine, 'diag-admin-token', MEMBER, ['read', 'write', 'admin']),
    write: await mint(engine, 'diag-write-token', MEMBER, ['read', 'write']),
    otherWrite: await mint(engine, 'diag-other-write-token', OTHER, ['read', 'write']),
  };
}

function remote(engine: BrainEngine, auth: Caller, op: string, params: Record<string, unknown> = {}, transport: 'http' | 'stdio' = 'http'): Promise<string> {
  return dispatchToolCall(engine, op, { ...params }, { remote: true, transport, auth, sourceId: 'default', takesHoldersAllowList: ['world'] })
    .then(out => asText(out));
}
function local(engine: BrainEngine, op: string, params: Record<string, unknown> = {}, transport?: 'stdio'): Promise<string> {
  return dispatchToolCall(engine, op, { ...params }, { remote: false, ...(transport ? { transport } : {}), sourceId: 'default' }).then(out => asText(out));
}
const asBob = async (engine: BrainEngine, op: string, params: Record<string, unknown> = {}): Promise<string> => asText(await asCliCall(engine, MEMBER, op, params));
/** The reply's JSON: the text a call returns, whole or followed by its structured and meta lines (asText). */
function json(text: string): Record<string, unknown> {
  const lines = text.split('\n');
  for (let n = lines.length; n > 0; n--) {
    try { return JSON.parse(lines.slice(0, n).join('\n')) as Record<string, unknown>; } catch { /* a shorter prefix */ }
  }
  throw new Error(`no JSON in reply: ${text.slice(0, 200)}`);
}


describe('operator diagnostics under a --as preview', () => {
  for (const backend of testBackends()) {
    const ctx = () => { const arm = arms.find(a => a.backend === backend)!; return { engine: arm.engine, tokens: arm.tokens! }; };

    test(`known_names: a --as member is refused the bulk name list as its own key is (${backend})`, async () => {
      const { engine, tokens } = ctx();
      const refused = (t: string) => t.includes('known_names_not_granted');
      const seen = {
        remote: refused(await remote(engine, tokens.read, 'known_names')),
        as: refused(await asBob(engine, 'known_names')),
        local: refused(await local(engine, 'known_names')),
      };
      expect(seen).toEqual({ remote: true, as: true, local: false });
      expect((await local(engine, 'known_names')).includes('Gerda Diagnostic')).toBe(true);
    });

    test(`get_ingest_log: a --as member gets no row naming a private or another member's page and no host path (${backend})`, async () => {
      const { engine, tokens } = ctx();
      const log = (source_id: string, source_type: string, source_ref: string, pages_updated: string[], summary: string) =>
        engine.logIngest({ source_id, source_type, source_ref, pages_updated, summary });
      await log('default', 'email', 'msg-diag-1', [PRIVATE_PAGE], 'zqIngestPrivateRow summary');
      await log(HIDDEN_SOURCE, 'email', 'msg-diag-2', [CAROL_PAGE], 'zqIngestCarolRow summary');
      await log('default', 'email', `import ${HOST_PATH}`, [ALICE], 'zqIngestHostPathRow summary');
      await log('default', 'email', 'msg-diag-4', [ALICE], 'zqIngestPublicRow summary');
      const needles = { privateRow: 'zqIngestPrivateRow', carolRow: 'zqIngestCarolRow', hostPath: '/home/opsuser', publicRow: 'zqIngestPublicRow' };
      const view = (t: string) => Object.fromEntries(Object.entries(needles).map(([k, n]) => [k, t.includes(n)]));
      const seen = {
        remote: view(await remote(engine, tokens.read, 'get_ingest_log', { limit: 50 })),
        as: view(await asBob(engine, 'get_ingest_log', { limit: 50 })),
        local: view(await local(engine, 'get_ingest_log', { limit: 50 })),
      };
      const member = { privateRow: false, carolRow: false, hostPath: false, publicRow: true };
      expect(seen).toEqual({ remote: member, as: member, local: { privateRow: true, carolRow: true, hostPath: true, publicRow: true } });
    });

    test(`ledger and ledger_entries: a --as member reads no owner-only action (${backend})`, async () => {
      const { engine, tokens } = ctx();
      await local(engine, 'log_action', { verb: 'send', summary: 'zqOwnerOnlyAction sent a note', owner_only: true, request_id: '5c1a7f0e-0000-4000-8000-0000000000a1' });
      const seen: Record<string, { remote: number; as: number; local: number }> = {};
      for (const [op, params] of [['ledger', { since: '30d' }], ['ledger_entries', { since: '30d' }]] as const) {
        const count = (t: string): number => op === 'ledger' ? (json(t).totals as { actions: number }).actions : (json(t).entries as unknown[]).length;
        seen[op] = { remote: count(await remote(engine, tokens.read, op, params)), as: count(await asBob(engine, op, params)), local: count(await local(engine, op, params)) };
      }
      expect(seen).toEqual({ ledger: { remote: 0, as: 0, local: 1 }, ledger_entries: { remote: 0, as: 0, local: 1 } });
    });

    test(`open_loops: a --as member gets redacted evidence and no deep link, and the source_id grant check still applies (${backend})`, async () => {
      const { engine, tokens } = ctx();
      const at = new Date().toISOString();
      const base = { loopType: 'unanswered_inbound' as const, detector: 'deterministic_thread' as const, lastActivityAt: at, openedAt: at };
      await upsertOpenLoop(engine, { ...base, sourceId: 'default', dedupKey: 'thread:diagthread1:unanswered_inbound', counterpartyEmail: 'dana@example.com', summary: 'Reply owed to Dana', threadId: 'diagthread1',
        evidence: [{ message_id: 'diagmsg1', quote: 'zqLoopQuote verbatim email text' }] });
      await upsertOpenLoop(engine, { ...base, sourceId: TEAM, dedupKey: 'thread:diagthread2:unanswered_inbound', counterpartyEmail: 'erin@example.com', summary: 'zqTeamLoopSummary reply owed', threadId: 'diagthread2',
        evidence: [{ message_id: 'diagmsg2', quote: 'zqTeamQuote' }] });
      await upsertOpenLoop(engine, { ...base, sourceId: HIDDEN_SOURCE, dedupKey: 'thread:diagthread3:unanswered_inbound', counterpartyEmail: 'fay@example.com', summary: 'zqCarolLoopSummary reply owed', threadId: 'diagthread3',
        evidence: [{ message_id: 'diagmsg3', quote: 'zqCarolQuote' }] });
      // The member's key gets the loops redacted (no verbatim evidence, no deep link). A source it reads is answered, one it does not
      // (another member's personal source) is refused; the trusted local caller reads the evidence and every source.
      const read = async (call: (params: Record<string, unknown>) => Promise<string>) => {
        const all = await call({ group_by: 'none' });
        const team = await call({ group_by: 'none', source_id: TEAM });
        const hidden = await call({ group_by: 'none', source_id: HIDDEN_SOURCE });
        return { quote: all.includes('zqLoopQuote'), redacted: all.includes('"redacted":true'), team: team.includes('zqTeamLoopSummary'),
          hidden: hidden.includes('zqCarolLoopSummary'), hiddenRefused: hidden.includes('permission_denied') };
      };
      const seen = {
        remote: await read(params => remote(engine, tokens.read, 'open_loops', params)),
        as: await read(params => asBob(engine, 'open_loops', params)),
        local: await read(params => local(engine, 'open_loops', params)),
      };
      const member = { quote: false, redacted: true, team: true, hidden: false, hiddenRefused: true };
      expect(seen).toEqual({ remote: member, as: member, local: { quote: true, redacted: false, team: true, hidden: true, hiddenRefused: false } });
    });

    test(`get_stats, get_health and get_status_snapshot: a --as member's counters and most-connected list hold no page of another member's personal source or a private page (${backend})`, async () => {
      const { engine, tokens } = ctx();
      const stats = async (read: (op: string) => Promise<string>) => {
        const out = json(await read('get_stats')) as { page_count: number };
        const health = json(await read('get_health')) as { most_connected: Array<{ slug: string }> };
        const snapshot = await read('get_status_snapshot');
        return { pages: out.page_count, privateInMostConnected: health.most_connected.some(e => e.slug === PRIVATE_PAGE), personalSourceInSnapshot: snapshot.includes(HIDDEN_SOURCE) };
      };
      const seen = {
        remote: await stats(op => remote(engine, tokens.admin, op)),
        as: await stats(op => asBob(engine, op)),
        local: await stats(op => local(engine, op)),
      };
      const member = { pages: seen.remote.pages, privateInMostConnected: false, personalSourceInSnapshot: false };
      expect(seen).toEqual({ remote: member, as: member, local: { pages: seen.remote.pages + 1, privateInMostConnected: true, personalSourceInSnapshot: true } });
    });

    test(`get_versions and get_write_attribution: a --as member gets no principal record and no file path, as its own key does not (${backend})`, async () => {
      const { engine, tokens } = ctx();
      await engine.createVersion(ALICE, { sourceId: 'default' });
      await engine.executeRaw(`UPDATE pages SET write_origin = $1::text::jsonb WHERE slug = $2 AND source_id = 'default'`, [JSON.stringify({ source_uri: `file://${HOST_PATH}` }), ALICE]);
      const versions = async (read: (params: Record<string, unknown>) => Promise<string>) => {
        const metadata = await read({ slug: ALICE });
        const withBody = await read({ slug: ALICE, include_body: true });
        return { listed: metadata.includes('"snapshot_at"'), attributed: /"(written|archived)_by"/.test(metadata), attributedWithBody: /"(written|archived)_by"/.test(withBody) };
      };
      const origin = async (read: () => Promise<string>) => { const t = await read(); return { answered: t.includes('write_origin'), filePath: t.includes('/home/opsuser') }; };
      const seen = {
        remote: { versions: await versions(params => remote(engine, tokens.read, 'get_versions', params)), origin: await origin(() => remote(engine, tokens.admin, 'get_write_attribution', { slug: ALICE })) },
        as: { versions: await versions(params => asBob(engine, 'get_versions', params)), origin: await origin(() => asBob(engine, 'get_write_attribution', { slug: ALICE })) },
        local: { versions: await versions(params => local(engine, 'get_versions', params)), origin: await origin(() => local(engine, 'get_write_attribution', { slug: ALICE })) },
      };
      const member = { versions: { listed: true, attributed: false, attributedWithBody: false }, origin: { answered: true, filePath: false } };
      expect(seen).toEqual({ remote: member, as: member, local: { versions: { listed: true, attributed: true, attributedWithBody: true }, origin: { answered: true, filePath: true } } });
    });

    test(`code_def, code_refs, code_callers, code_callees, code_blast and code_flow: a --as member is refused the code reads as its own key is (${backend})`, async () => {
      const { engine, tokens } = ctx();
      await importCodeFile(engine, 'src/diag/dispatch.ts', CODE_SOURCE, { noEmbed: true, sourceId: 'default' });
      const calls: Array<[string, Record<string, unknown>]> = [
        ['code_def', { symbol: 'dispatchRecord' }], ['code_refs', { symbol: 'dispatchRecord' }], ['code_callers', { symbol: 'dispatchRecord' }],
        ['code_callees', { symbol: 'retryDispatch' }], ['code_blast', { symbol: 'dispatchRecord' }], ['code_flow', { entry_point: 'retryDispatch' }],
      ];
      // A code read is a local-only op: a member's key reaches its refusal over a stdio connection (an http one is told the tool is unknown).
      const refusal = (t: string) => (t.includes('permission_denied') ? 'permission_denied' : t.includes('"error"') ? 'other_error' : 'answered');
      const seen: Record<string, { remote: string; as: string; local: string }> = {};
      for (const [op, params] of calls) {
        seen[op] = { remote: refusal(await remote(engine, tokens.read, op, params, 'stdio')), as: refusal(await asBob(engine, op, params)), local: refusal(await local(engine, op, params, 'stdio')) };
      }
      expect(seen).toEqual(Object.fromEntries(calls.map(([op]) => [op, { remote: 'permission_denied', as: 'permission_denied', local: 'answered' }])));
      expect(json(await local(engine, 'code_def', { symbol: 'dispatchRecord' }, 'stdio')).count).toBe(1);
    });

    test(`get_write_request: a --as member reads no other principal's receipt and no local-only detail (${backend})`, async () => {
      const { engine, tokens } = ctx();
      const ids = { other: '5c1a7f0e-0000-4000-8000-0000000000b1', own: '5c1a7f0e-0000-4000-8000-0000000000b2', cli: '5c1a7f0e-0000-4000-8000-0000000000b3' };
      const entry = (summary: string) => ({ slug: ALICE, date: '2026-01-02', summary });
      await remote(engine, tokens.otherWrite, 'add_timeline_entry', { ...entry('zqOtherReceipt'), request_id: ids.other });
      await remote(engine, tokens.write, 'add_timeline_entry', { ...entry('zqOwnReceipt'), request_id: ids.own });
      await local(engine, 'add_timeline_entry', { ...entry('zqCliReceipt'), request_id: ids.cli });
      // Another principal's receipt, looked up by request_id: the member's key does not find it.
      const found = (t: string) => !t.includes('not_found') && t.includes(ids.other);
      // A receipt the reader may read, with an owner-side failure detail, a build mismatch and a withdrawal stored on it: the member's key
      // gets the timeline text quoted and none of the three; the trusted local caller gets the text as written and all three.
      const detail = { origin: 'withdrawal', withdrawn: { version: WITHDRAWN_DETAIL_VERSION, at: '2026-12-01T00:00:00.000Z', subject: 'zqWithdrawnSubject', visibility: 'world' },
        attempt: { consumer_version: '0.0.1-old' }, note: 'zqOwnerDetail' };
      for (const id of [ids.own, ids.cli]) await engine.executeRaw(`UPDATE persistence_requests SET error_detail = $1::text::jsonb WHERE request_id = $2::uuid`, [JSON.stringify(detail), id]);
      const view = (t: string) => ({ quoted: t.includes('quoted conversation excerpt'), errorDetail: t.includes('zqOwnerDetail'), ownerBuild: t.includes('"owner_build"'), withdrawn: t.includes('zqWithdrawnSubject') });
      const seen = {
        remote: { otherReceipt: found(await remote(engine, tokens.write, 'get_write_request', { request_id: ids.other })), own: view(await remote(engine, tokens.write, 'get_write_request', { request_id: ids.own })) },
        as: { otherReceipt: found(await asBob(engine, 'get_write_request', { request_id: ids.other })), own: view(await asBob(engine, 'get_write_request', { request_id: ids.cli })) },
        local: { otherReceipt: found(await local(engine, 'get_write_request', { request_id: ids.other })), own: view(await local(engine, 'get_write_request', { request_id: ids.cli })) },
      };
      const member = { otherReceipt: false, own: { quoted: true, errorDetail: false, ownerBuild: false, withdrawn: false } };
      expect(seen).toEqual({ remote: member, as: member, local: { otherReceipt: true, own: { quoted: false, errorDetail: true, ownerBuild: true, withdrawn: true } } });
    });
  }
});
