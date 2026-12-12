/**
 * Where the operator relaxed privacy (`search.remote_private_pages: visible`) and no member-access rule flag is set,
 * a remote member's key reads private pages, so the pinned-question owner check lets it through. The operator's local
 * `--as <member>` preview read the question service's page policy off the bare `remote` flag (false under a preview),
 * so it kept hiding private pages and refused the pin list the member's own key is handed. Each case compares the
 * three callers on the same op: the member's remote key, the `--as` preview (composed the way the real CLI composes it,
 * test/helpers/as-cli.ts) and the trusted local caller.
 *
 * Controls: with privacy not relaxed, the member's key and the preview are refused with the same error code, the
 * owner's own key and `--as <owner>` read the list, and the trusted local caller reads it either way. An unattributed
 * fact (extraction_pending) comes back quoted to the member and the preview alike and raw to the local caller, relaxed
 * or not: a read that already followed the helpers must not move.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { ACCESS_RESTRICTIONS_KEY, REMOTE_PRIVATE_PAGES_KEY, __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { FIXTURE_OWNER } from './engine-parity/bound-key.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';

const MEMBER = 'bob-example';
const UNATTRIBUTED = 'Acme-example keeps a public ledger of orchard sales.';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };
type Entry = { backend: string; engine: BrainEngine; close: () => Promise<void>; bob?: Caller; owner?: Caller };
const engines: Entry[] = [];

beforeAll(async () => {
  for (const backend of testBackends()) {
    if (backend === 'pglite') {
      const engine = new PGLiteEngine();
      await engine.connect({ database_url: '' });
      await engine.initSchema();
      engines.push({ backend, engine, close: () => engine.disconnect() });
    } else {
      engines.push({ backend, ...(await isolatedPersistencePostgres(process.env.DATABASE_URL!)) });
    }
  }
  for (const e of engines) await seed(e);
}, 120_000);

afterAll(async () => { for (const e of engines) await e.close(); });

async function caller(engine: BrainEngine, member: string, name: string): Promise<Caller> {
  const minted = await mintLegacyToken(engine, { name, scopes: ['read'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  return { token: '', clientId: name, clientName: name, principal: { kind: 'legacy_token', id: minted.id }, member: { id: member, groups: [] },
    sourceId: 'default', allowedSources: ['default'], scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60,
    allowedOperations: ['questions_list', 'extraction_pending'] } as Caller;
}

async function seed(e: Entry): Promise<void> {
  const { engine } = e;
  await addMember(engine, FIXTURE_OWNER);
  await addMember(engine, MEMBER);
  await setOwner(engine, FIXTURE_OWNER);
  await engine.insertFact({ fact: UNATTRIBUTED, entity_slug: null, visibility: 'world', source: 'fixture', embedding: null } as never, { source_id: 'default' });
  e.bob = await caller(engine, MEMBER, 'relaxed-bob');
  e.owner = await caller(engine, FIXTURE_OWNER, 'relaxed-owner');
  // Adding a member trips the brain-wide "member-access rules exist" flag, which already hides private pages from every
  // remote caller whatever privacy says. Clear it so the only thing left deciding is the relaxed-privacy setting.
  await engine.unsetConfig(ACCESS_RESTRICTIONS_KEY);
}

async function relaxed(e: Entry, on: boolean): Promise<void> {
  if (on) await e.engine.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
  else await e.engine.unsetConfig(REMOTE_PRIVATE_PAGES_KEY);
  __resetPrivateVisibilityCacheForTests();
}

const REMOTE = { remote: true as const, transport: 'http' as const, sourceId: 'default', takesHoldersAllowList: ['world'] };
const remote = async (e: Entry, who: Caller | undefined, op: string, params: Record<string, unknown>) =>
  asText(await dispatchToolCall(e.engine, op, { ...params }, { ...REMOTE, auth: who! }));
const local = async (e: Entry, op: string, params: Record<string, unknown>) =>
  asText(await dispatchToolCall(e.engine, op, { ...params }, { remote: false, sourceId: 'default' }));
const as = async (e: Entry, member: string, op: string, params: Record<string, unknown>) => asText(await asCliCall(e.engine, member, op, params));
const refused = (text: string) => /question_owner_only/.test(text);

describe('--as <member> reads the question service as the member\'s key does, where privacy is relaxed', () => {
  for (const backend of testBackends()) {
    const entry = () => engines.find(e => e.backend === backend)!;

    test(`fixture holds no member-access rule flag (${backend})`, async () => {
      expect(await entry().engine.getConfig(ACCESS_RESTRICTIONS_KEY)).toBeNull();
    });

    test(`questions_list, privacy relaxed: the member's key, the preview and local all read the list (${backend})`, async () => {
      const e = entry();
      await relaxed(e, true);
      const out = { remote: await remote(e, e.bob, 'questions_list', {}), as: await as(e, MEMBER, 'questions_list', {}), local: await local(e, 'questions_list', {}) };
      expect({ remote: refused(out.remote), as: refused(out.as), local: refused(out.local) }).toEqual({ remote: false, as: false, local: false });
      for (const text of Object.values(out)) expect(text).toContain('"questions"');
    });

    test(`questions_list, privacy not relaxed: the member's key and the preview are refused alike; the owner's key, --as owner and local read (${backend})`, async () => {
      const e = entry();
      await relaxed(e, false);
      const member = { remote: await remote(e, e.bob, 'questions_list', {}), as: await as(e, MEMBER, 'questions_list', {}) };
      expect({ remote: refused(member.remote), as: refused(member.as) }).toEqual({ remote: true, as: true });
      const owner = { remote: await remote(e, e.owner, 'questions_list', {}), as: await as(e, FIXTURE_OWNER, 'questions_list', {}), local: await local(e, 'questions_list', {}) };
      expect({ remote: refused(owner.remote), as: refused(owner.as), local: refused(owner.local) }).toEqual({ remote: false, as: false, local: false });
      for (const text of Object.values(owner)) expect(text).toContain('"questions"');
    });

    for (const on of [true, false]) {
      test(`extraction_pending, privacy ${on ? '' : 'not '}relaxed: an unattributed fact is quoted for the member's key and the preview, raw for local (${backend})`, async () => {
        const e = entry();
        await relaxed(e, on);
        const params = { include: ['unattributed'] };
        const out = { remote: await remote(e, e.bob, 'extraction_pending', params), as: await as(e, MEMBER, 'extraction_pending', params), local: await local(e, 'extraction_pending', params) };
        const quoted = (t: string) => /"quoted":\s*"transcript"/.test(t);
        expect({ remote: quoted(out.remote), as: quoted(out.as), local: quoted(out.local) }).toEqual({ remote: true, as: true, local: false });
        for (const text of Object.values(out)) expect(text).toContain('orchard sales');
        expect(out.local).toContain(UNATTRIBUTED);
      });
    }
  }
});
