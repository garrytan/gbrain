/**
 * A local stdio server that names a member (serve --stdio-member, or config mcp.stdio_member) works only while that
 * member is enabled.
 * 1. Protects: every read, write and on_behalf_of call of a server whose named member is disabled, removed, unknown or
 *    ill-formed is refused with access_member_disabled and a message that says which, and so is a write it queued
 *    before the change and the facts extraction of a page it wrote; whoami still explains the binding, without the hot memory other answers carry; enabling the
 *    member restores the server; a server that names nobody is unchanged.
 * 2. Fails when: a call of a server whose member is not enabled is answered, a config value that could
 *    not be read counts as unset, or the check reaches an unbound server or the owner's own local agent job.
 * 3. Real seams: dispatchToolCall with remote: true and transport stdio, the access CLI, the persistence admission and
 *    stored-write checks, PGLite and (with DATABASE_URL) Postgres.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { runAccess } from '../src/commands/access.ts';
import { remoteCallerAccess, requireStdioMember, STDIO_MEMBER_KEY } from '../src/core/access/caller.ts';
import { setOwner } from '../src/core/access/owner.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { authorizeStoredRequest, submissionAuthority } from '../src/core/persistence/authority.ts';
import { readFactsBackstopJobPage } from '../src/core/persistence/effect-facts.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { admitWrite } from '../src/core/persistence/journal.ts';
import { pipelined } from '../src/core/page-state/transactions.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { dispatchToolCall, type DispatchOpts } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const OWNER = 'alice-example';
const BOB = 'bob-example';
const CAROL = 'carol-example';
const GONE = 'dana-example';
const OPEN = 'notes/open-example';
const MINE = 'notes/carol-example-notes';
const CANARY = 'canarystdiomember';
const page = (title: string, fm: string[] = []) => ['---', 'type: note', `title: ${title}`, ...fm, '---', '', `Harbor ledger planning ${CANARY}.`, ''].join('\n');

async function access(engine: BrainEngine, ...args: string[]): Promise<void> {
  const spy = spyOn(console, 'log').mockImplementation(() => {});
  try { await runAccess(engine, [...args, '--json']); } finally { spy.mockRestore(); }
}

test('a statement that fails beside the member check in one transaction is the error reported, so its caller can retry it', async () => {
  const aborted = Object.assign(new Error('current transaction is aborted'), { code: '25P02' });
  const engine = { kind: 'postgres', getConfig: async () => CAROL, readLiveMember: () => Promise.reject(aborted), readAccessMembers: () => Promise.reject(aborted) };
  const locked = Object.assign(new Error('lock timeout'), { code: '55P03' });
  await expect(pipelined(engine, [() => requireStdioMember(engine as never), () => Promise.reject(locked)])).rejects.toMatchObject({ code: '55P03' });
});

for (const kind of testBackends()) {
  describe(`the member a stdio server names (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    const call = async (op: string, params: Record<string, unknown>, opts: Partial<DispatchOpts> = {}) => {
      const out = await dispatchToolCall(engine, op, params, { remote: true, transport: 'stdio', sourceId: 'default', takesHoldersAllowList: ['world'], inboundFrameBytes: 4 << 20, ...opts });
      const text = out.content.map(c => c.text).join('\n');
      let json: Record<string, any> = {};
      try { json = JSON.parse(text); } catch { /* prose */ }
      return { isError: out.isError === true, text, json, meta: (out as { _meta?: Record<string, unknown> })._meta ?? {} };
    };
    const ops: Array<[string, () => Record<string, unknown>]> = [
      ['get_page', () => ({ slug: OPEN, include_content: true })],
      ['list_pages', () => ({ limit: 20 })],
      ['search', () => ({ query: 'harbor ledger', match: 'keyword' })],
      ['query', () => ({ query: 'harbor ledger' })],
      ['recall', () => ({ query: 'harbor ledger' })],
      ['episode_query', () => ({ query: 'harbor' })],
      ['put_page', () => ({ slug: `notes/new-${randomUUID().slice(0, 8)}`, content: page('New') })],
      ['remember', () => ({ fact: 'The harbor ledger closes on Friday.', entity: 'people/bob-example', provenance: 'chat' })],
    ];
    const refusedEverywhere = async (opts: Partial<DispatchOpts>, reason: string) => {
      const [before] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM persistence_requests');
      for (const [op, params] of ops) {
        const out = await call(op, params(), opts);
        expect({ op, isError: out.isError, code: out.json.code, reason: out.json.reason, canary: out.text.includes(CANARY) })
          .toEqual({ op, isError: true, code: 'access_member_disabled', reason, canary: false });
      }
      const [after] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM persistence_requests');
      expect(after!.n).toBe(before!.n);
    };

    beforeAll(async () => {
      if (kind === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine; close = pg.close;
      } else {
        const lite = new PGLiteEngine();
        await lite.connect({ engine: 'pglite' } as never);
        await lite.initSchema();
        engine = lite; close = () => lite.disconnect();
      }
      await importFromContent(engine, OPEN, page('Open'), { noEmbed: true });
    }, 120_000);
    afterAll(async () => { await disposePersistenceConsumer(engine); await close(); }, 60_000);

    test('on a brain with no members or restrictions, a server naming nobody works and one naming an unknown member is refused', async () => {
      expect((await call('get_page', { slug: OPEN, include_content: true })).text).toContain(CANARY);
      const typo = await call('get_page', { slug: OPEN }, { stdioMember: 'carl-example' });
      expect(typo.json).toMatchObject({ code: 'access_member_disabled', reason: 'missing', fix: { actor: 'user', command: expect.stringContaining('gbrain access member list --all') } });
      expect(typo.json.message).toContain('--stdio-member "carl-example"');
      expect(typo.json.message).toContain('may be misspelled');
    }, 60_000);

    describe('with members', () => {
      beforeAll(async () => {
        for (const m of [OWNER, BOB, CAROL, GONE]) await access(engine, 'member', 'add', m);
        await setOwner(engine, OWNER);
        await access(engine, 'member', 'labelled-only', CAROL, 'on');
        await importFromContent(engine, MINE, page('Carol', [`readable_by: [${CAROL}]`]), { noEmbed: true });
        await access(engine, 'member', 'rm', GONE, '--yes');
      }, 60_000);

      test('a disabled, removed or unknown --stdio-member is refused on every read and write, and enabling the member restores it', async () => {
        const opts = { stdioMember: CAROL };
        expect((await call('get_page', { slug: MINE, include_content: true }, opts)).text).toContain(CANARY);
        await access(engine, 'member', 'disable', CAROL);
        try {
          await refusedEverywhere(opts, 'disabled');
          const out = await call('get_page', { slug: OPEN }, opts);
          expect(out.json.message).toContain(`--stdio-member "${CAROL}", and that member is disabled`);
          expect(out.json.fix).toMatchObject({ actor: 'user', command: expect.stringContaining(`gbrain access member enable ${CAROL}`) });
        } finally { await access(engine, 'member', 'enable', CAROL); }
        expect((await call('get_page', { slug: MINE, include_content: true }, opts)).text).toContain(CANARY);
        await refusedEverywhere({ stdioMember: GONE }, 'removed');
        await refusedEverywhere({ stdioMember: 'ghost-example' }, 'missing');
      }, 120_000);

      test('config mcp.stdio_member is checked the same way, an ill-formed value included; blank means unset', async () => {
        try {
          for (const [value, reason] of [[GONE, 'removed'], ['ghost-example', 'missing'], ['Carol Example', 'malformed']] as const) {
            await engine.setConfig(STDIO_MEMBER_KEY, value);
            await refusedEverywhere({}, reason);
            expect((await call('whoami', {})).json.access.note).toContain(`mcp.stdio_member names "${value}", which is not an enabled member`);
            expect((await call('get_page', { slug: OPEN })).json.message).toContain(`Config ${STDIO_MEMBER_KEY} ties this stdio server to member ${JSON.stringify(value)}`);
          }
          expect((await call('get_page', { slug: MINE, include_content: true }, { stdioMember: CAROL })).text).toContain(CANARY);
          await engine.setConfig(STDIO_MEMBER_KEY, '  ');
          expect((await call('get_page', { slug: OPEN, include_content: true })).text).toContain(CANARY);
        } finally { await engine.setConfig(STDIO_MEMBER_KEY, ''); }
      }, 120_000);

      test('a call on behalf of an enabled member is refused while the server\'s own member is disabled', async () => {
        await engine.setConfig('mcp.stdio_may_act_for', `member:${BOB}`);
        const opts = { stdioMember: CAROL, onBehalfOf: { requestMeta: { on_behalf_of: [`member:${BOB}`] } } } as Partial<DispatchOpts>;
        await access(engine, 'member', 'disable', CAROL);
        try {
          await refusedEverywhere(opts, 'disabled');
        } finally {
          await access(engine, 'member', 'enable', CAROL);
        }
        expect((await call('get_page', { slug: OPEN }, opts)).json.code).not.toBe('access_member_disabled');
        await engine.setConfig('mcp.stdio_may_act_for', '');
      }, 60_000);

      test('whoami explains the binding and carries hot memory only while the member is enabled', async () => {
        const metaHook = async () => ({ brain_hot_memory: { canary: CANARY } });
        const opts = { stdioMember: CAROL, metaHook, hotMemoryOn: true, includeMeta: true } as unknown as Partial<DispatchOpts>;
        const before = await call('whoami', {}, opts);
        expect(before.json.access).toMatchObject({ member: CAROL });
        expect(JSON.stringify(before.meta)).toContain(CANARY);
        await access(engine, 'member', 'disable', CAROL);
        try {
          const out = await call('whoami', {}, opts);
          expect(out.isError).toBe(false);
          expect(out.json.access).toMatchObject({ member: null, bound_by: 'none' });
          expect(out.json.access.note).toContain('not an enabled member');
          expect(out.json.access.note).toContain('access_member_disabled');
          expect(JSON.stringify(out.meta)).not.toContain(CANARY);
        } finally { await access(engine, 'member', 'enable', CAROL); }
      }, 60_000);

      test('a write queued while the member was enabled is refused at publication once it is disabled', async () => {
        await registerLocalWriter(engine, 'stdio');
        const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation FROM sources WHERE id = 'default'");
        const stored = async (over: Partial<OperationContext>) => {
          const ctx = { engine, config: { engine: kind }, sourceId: 'default', remote: true, transport: 'stdio', dryRun: false, takesHoldersAllowList: ['world'],
            logger: { info() {}, warn() {}, error() {} }, ...over } as unknown as OperationContext;
          const authority = await withCallerAccess(await remoteCallerAccess(engine, undefined, undefined, 'stdio', null, over.stdioMember),
            () => submissionAuthority(ctx, 'add_tag', 'default', source!.incarnation, over.stdioMember ? MINE : OPEN));
          return admitWrite(engine, { principal: authority.principal, authority, operation: 'add_tag', sourceId: 'default', sourceIncarnation: source!.incarnation,
            slug: over.stdioMember ? MINE : OPEN, requestId: randomUUID(), callerIntent: {}, intent: {} });
        };
        const named = await stored({ stdioMember: CAROL });
        const unnamed = await stored({});
        const agentJob = await stored({ viaSubagent: true, subagentId: 7, allowedSlugPrefixes: ['notes/*'] } as Partial<OperationContext>);
        const publish = (row: Awaited<ReturnType<typeof stored>>) => engine.transaction(tx => authorizeStoredRequest(tx as never, row, true));
        for (const row of [named, unnamed, agentJob]) await publish(row);
        await access(engine, 'member', 'disable', CAROL);
        try {
          await expect(publish(named)).rejects.toMatchObject({ code: 'access_member_disabled', reason: 'disabled' });
          await publish(unnamed);
          await engine.setConfig(STDIO_MEMBER_KEY, CAROL);
          await expect(publish(unnamed)).rejects.toMatchObject({ code: 'access_member_disabled' });
          await publish(agentJob);
        } finally {
          await engine.setConfig(STDIO_MEMBER_KEY, '');
          await access(engine, 'member', 'enable', CAROL);
        }
        await publish(named);
      }, 60_000);

      test('facts of a page the server wrote are not extracted once its member is disabled, a server naming nobody aside', async () => {
        const job = async (opts: Partial<DispatchOpts>) => {
          const slug = `notes/facts-${randomUUID().slice(0, 8)}`;
          const out = await call('put_page', { slug, content: page('Facts') }, opts);
          expect({ isError: out.isError, text: out.isError ? out.text : '' }).toEqual({ isError: false, text: '' });
          const [request] = await engine.executeRaw<{ id: string; state: string }>("SELECT id::text AS id, state FROM persistence_requests WHERE slug = $1 AND operation = 'put_page'", [slug]);
          expect(request?.state).toBe('committed');
          const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
          return { slug, sourceId: 'default', persistence_request_id: request!.id, page_id: snapshot.page.id, revision: snapshot.revision };
        };
        const named = await job({ stdioMember: BOB });
        const unnamed = await job({});
        expect(await readFactsBackstopJobPage(engine, named)).toHaveProperty('page');
        await access(engine, 'member', 'disable', BOB);
        try {
          expect(await readFactsBackstopJobPage(engine, named)).toEqual({ skipped: 'access_member_disabled' });
          expect(await readFactsBackstopJobPage(engine, unnamed)).toHaveProperty('page');
        } finally { await access(engine, 'member', 'enable', BOB); }
        expect(await readFactsBackstopJobPage(engine, named)).toHaveProperty('page');
      }, 60_000);

      test('a binding that cannot be read is never treated as unset', async () => {
        const failing = Object.create(engine) as BrainEngine;
        failing.getConfig = async (key: string) => {
          if (key === STDIO_MEMBER_KEY) throw Object.assign(new Error('injected config failure'), { code: 'XX000' });
          return engine.getConfig(key);
        };
        const read = async (stdioMember?: string) => {
          const out = await dispatchToolCall(failing, 'get_page', { slug: OPEN, include_content: true }, { remote: true, transport: 'stdio', sourceId: 'default', takesHoldersAllowList: ['world'], ...(stdioMember ? { stdioMember } : {}) });
          return { isError: out.isError === true, canary: out.content.map(c => c.text).join('\n').includes(CANARY) };
        };
        expect(await read()).toEqual({ isError: true, canary: false });
        expect(await read(BOB)).toEqual({ isError: false, canary: true });
      }, 60_000);
    });
  });
}
