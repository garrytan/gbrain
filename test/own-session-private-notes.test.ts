/**
 * Whose session gets private notes in context_pack, delta and the Claude Code and Codex hook blocks.
 *
 * 1. Protects: the brain owner's own sessions (the local CLI, the owner's remote credential, a hook that claims the
 *    owner's session on a serve bound to the owner or to nobody on a brain nobody else uses) get private pages and
 *    facts by default. Another member, a guest or unbound token, a member-bound, read-only or HTTP serve, a hook
 *    without the claim (an older hook, OpenClaw) and any session whose owner cannot be read keep the world view. An
 *    explicit no and context.private_notes off count for every one of the owner's sessions, and another member's
 *    readable_by page stays closed to the owner's hook.
 * 2. Fails when: any of those callers sees a canary it must not, or the owner's session misses one it must have.
 * 3. Real seams: credentials minted by the token service and dispatched through MCP dispatch, the serve's real
 *    context_pack and turn_context handlers; no model and no embeddings.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { noGrantFederatedScope } from '../src/core/source-resolver.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { makeContextPackIpcHandler } from '../src/mcp/context-pack-handler.ts';
import { turnContextWithBrief } from '../src/mcp/resolve-ipc-binding.ts';
import { stdioFirstSessionLane } from '../src/mcp/server.ts';
import { __resetPrivateVisibilityCacheForTests, currentCallerAccess, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { __resetHotMemoryCacheForTests, getBrainHotMemoryMeta } from '../src/core/facts/meta-hook.ts';
import { TURN_CONTEXT_ENVELOPE } from '../src/core/context/turn-context-envelope.ts';
import { proposeRevision } from '../src/core/access/policy.ts';
import type { FolderRule } from '../src/core/access/folder-rules.ts';
import { clearOwner, setOwner } from '../src/core/access/owner.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { ownSessionAccess, PRIVATE_NOTES_KEY, privateNotesEnabled, withPackPrivacy } from '../src/core/context/own-session.ts';
import { readProcessAncestry, whoseSession, type AncestorProcess, type CodexTerminal, type SessionOwner } from '../src/core/context/session-speaker.ts';
import type { OwnSessionClaim } from '../src/core/context/own-session.ts';
import type { FirstSessionLane } from '../src/core/onboard/first-session.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { withEnv } from './helpers/with-env.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { readsUnscopedOnPurpose } from './helpers/reads-unscoped.ts';

const SRC = 'default';
const OWNER = 'owner-example';
const BOB = 'bob-example';
const WORLD_PAGE = 'canaryworldpage';
const PRIVATE_PAGE = 'canaryprivatepage';
const PRIVATE_FACT = 'canaryprivatefact';
const PRIVATE_CORE = 'canaryprivatecore';
const BOBS_PAGE = 'canarybobspage';
const CANARIES = [WORLD_PAGE, PRIVATE_PAGE, PRIVATE_FACT, PRIVATE_CORE, BOBS_PAGE];
/** What a private-notes session must show, on a surface that carries pages and facts. */
const OWN = [WORLD_PAGE, PRIVATE_PAGE, PRIVATE_FACT];
const WORLD = [WORLD_PAGE];
const OWN_PULL = [...OWN, PRIVATE_CORE];
const ENTITIES = 'people/dana-example,people/pat-example,people/kim-example';
const WINDOW = 'What do we know about Dana Example, Pat Example and Kim Example?';

const seen = (text: string) => CANARIES.filter((c) => text.includes(c));
/** delta lists a page by slug, never its body, so there the slug stands for the page's canary. */
const DELTA_PAGES: Record<string, string> = { 'people/dana-example': WORLD_PAGE, 'people/pat-example': PRIVATE_PAGE, 'core/profile': PRIVATE_CORE, 'people/kim-example': BOBS_PAGE };
const seenInDelta = (text: string) => {
  const reply = JSON.parse(text) as { pages: Array<{ slug: string }>; facts: unknown[]; text: string };
  const pages = reply.pages.map((p) => DELTA_PAGES[p.slug]);
  for (const [slug, canary] of Object.entries(DELTA_PAGES)) if (reply.text.includes(`\`${slug}\``) && !pages.includes(canary)) pages.push(canary);
  return CANARIES.filter((c) => pages.includes(c) || JSON.stringify(reply.facts).includes(c) || reply.text.includes(c));
};
const both = (pack: string[], delta = pack) => ({ context_pack: pack, delta });
const person = (title: string, canary: string, fm: string[] = []) =>
  ['---', 'type: person', `title: ${title}`, ...fm, '---', `# ${title}`, '', `${title} runs the harbor project ${canary}.`].join('\n');

for (const kind of testBackends()) {
  describe(`private notes in the owner's own sessions (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const tokens: Record<string, string> = {};
    let session = 0;

    const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: (fn) => engine.transaction((tx) => fn(sqlQueryForEngine(tx))) });
    const text = (out: { content: Array<{ text?: string }> }) => out.content.map((c) => c.text ?? '').join('\n');

    async function remote(who: string, op: string, params: Record<string, unknown>, header?: string): Promise<string> {
      const auth = await provider().verifyAccessToken(tokens[who]!) as unknown as AuthInfo;
      const sourceId = auth.sourceId ?? SRC;
      const localFederated = await noGrantFederatedScope(engine, auth.hasSourceGrant, sourceId);
      return text(await dispatchToolCall(engine, op, params, {
        remote: true, transport: 'http', auth, sourceId, takesHoldersAllowList: ['world'],
        ...(localFederated ? { localFederatedSourceIds: localFederated } : {}), ...(header ? { onBehalfOf: { header } } : {}),
      }));
    }
    const local = async (op: string, params: Record<string, unknown>) => text(await dispatchToolCall(engine, op, params, { remote: false, sourceId: SRC }));
    /** An MCP call over a stdio serve nobody is bound to. */
    const stdio = async (op: string, params: Record<string, unknown>) => text(await dispatchToolCall(engine, op, params, { remote: true, transport: 'stdio', sourceId: SRC }));
    const PULLS: Array<[string, Record<string, unknown>]> = [['context_pack', { entities: ENTITIES }], ['delta', { since: '2000-01-01T00:00:00Z' }]];
    /** What each pull verb shows, read apart: an empty delta must not hide behind a full pack. */
    async function pulls(call: (op: string, params: Record<string, unknown>) => Promise<string>, extra: Record<string, unknown> = {}): Promise<Record<string, string[]>> {
      const out: Record<string, string[]> = {};
      for (const [op, params] of PULLS) { const reply = await call(op, { ...params, ...extra }); out[op] = op === 'delta' ? seenInDelta(reply) : seen(reply); }
      return out;
    }

    /** The two blocks a Claude Code or Codex hook gets from the serve: session start and one prompt. */
    type Lane = FirstSessionLane | undefined;
    async function hooks(lane: Lane, claim: OwnSessionClaim | null = {}): Promise<{ start: string[]; prompt: string[] }> {
      const { start, prompt } = await hookTexts(lane, claim);
      return { start: seen(start), prompt: seen(prompt) };
    }
    async function hookTexts(lane: Lane, claim: OwnSessionClaim | null = {}, says = WINDOW, sections?: string[]): Promise<{ start: string; prompt: string }> {
      const sessionId = `own-${kind}-${++session}`;
      const window = [{ role: 'user' as const, text: says }];
      const pack = await makeContextPackIpcHandler(engine, SRC, { ...(lane ? { firstSessionLane: lane } : {}), deadlineMs: 30_000 })(
        { kind: 'context_pack', protocol: 2, secret: 's', sessionId, window, trigger: 'session-start:startup', ...(sections ? { sections } : {}), ...(claim ? { ownSession: claim } : {}) });
      const turn = await turnContextWithBrief(engine, SRC, { kind: 'turn_context', protocol: 2, secret: 's', sessionId, window, channel: 'claude-code', ...(claim ? { ownSession: claim } : {}) }, undefined, 30_000, undefined, lane);
      return { start: JSON.stringify(pack), prompt: JSON.stringify(turn) };
    }
    /** The line a session start adds when GBrain can't tell whose session it is, undefined without one. */
    async function note(lane: Lane, fields: { ownSession?: OwnSessionClaim; ownSessionUnsure?: true }, harness: 'claude-code' | 'codex' = 'claude-code'): Promise<string | undefined> {
      fresh();
      const reply = await makeContextPackIpcHandler(engine, SRC, { ...(lane ? { firstSessionLane: lane } : {}), deadlineMs: 30_000 })(
        { kind: 'context_pack', protocol: 2, secret: 's', sessionId: `note-${kind}-${++session}`, harness, window: [{ role: 'user', text: WINDOW }], trigger: 'session-start:startup', ...fields });
      expect(seen(JSON.stringify(reply)).includes(PRIVATE_PAGE)).toBe(!fields.ownSessionUnsure && !reply!.ownSessionNote && fields.ownSession?.member !== BOB && fields.ownSession !== undefined && await privateNotesEnabled(engine));
      return reply!.ownSessionNote;
    }
    const UNSURE = "GBrain can't tell whose session this is, so it left the owner's private notes out.";
    /** The lane of the stdio serve that answers, bound to `stdioMember` or to nobody. */
    const serveOf = (stdioMember?: string, readOnly = false): Promise<Lane> => stdioFirstSessionLane(engine, { readOnly, ...(stdioMember ? { stdioMember } : {}) });
    const OWN_HOOKS = { start: [...OWN, PRIVATE_CORE], prompt: OWN };
    const WORLD_HOOKS = { start: WORLD, prompt: WORLD };

    const closeFolders = (rules: FolderRule[]) => proposeRevision(engine, SRC, rules, { origin: 'cli', store: 'database' });
    async function addPeople(): Promise<void> {
      for (const id of [OWNER, BOB]) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [id]);
      const mint = async (name: string, member?: string, mayActFor?: string[]) => {
        const minted = await mintLegacyToken(engine, { name, scopes: ['read'], takesHolders: ['world'], sourceGrant: [SRC] });
        tokens[name] = minted.token;
        if (member) await bindCredential(engine, { kind: 'token', id: minted.id }, { member, ...(mayActFor ? { mayActFor } : {}) });
        else await readsUnscopedOnPurpose(engine, minted.id);
      };
      await mint('owner', OWNER, [`member:${OWNER}`, `member:${BOB}`]);
      await mint('bob', BOB);
      await mint('guest');
      await setOwner(engine, OWNER);
    }

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      await engine.setConfig('memory.core.enabled', 'true');
      const put = (slug: string, content: string) => importFromContent(engine, slug, content, { sourceId: SRC, noEmbed: true });
      await put('people/dana-example', person('Dana Example', WORLD_PAGE));
      await put('people/pat-example', person('Pat Example', PRIVATE_PAGE, ['visibility: private']));
      await put('core/profile', ['---', 'type: note', 'title: Profile', 'visibility: private', 'always_load: true', '---', '# Profile', '', `Prefers short mornings ${PRIVATE_CORE}.`].join('\n'));
      await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, confidence)
        VALUES ($1, 'people/dana-example', $2, 'fact', 'private', 'fixture', 0.9)`, [SRC, `Dana plans to move the harbor project ${PRIVATE_FACT}`]);
    }, 240_000);
    afterAll(async () => { await close?.(); }, 60_000);
    const fresh = () => { __resetPrivateVisibilityCacheForTests(); __resetHotMemoryCacheForTests(); };
    beforeEach(fresh);
    afterEach(async () => { await engine.unsetConfig(PRIVATE_NOTES_KEY).catch(() => undefined); fresh(); });

    describe('a brain one person uses', () => {
      test('local commands and the owner\'s hooks include private notes by default', async () => {
        expect(await pulls(local)).toEqual(both(OWN_PULL));
        expect(await hooks(await serveOf())).toEqual(OWN_HOOKS);
      }, 60_000);

      test('a session whose connection is bound to nobody is told that its tools cannot open the private ones', async () => {
        const line = "This is the owner's own session: these are the owner's notes";
        const { start, prompt } = await hookTexts(await serveOf(), {});
        for (const text of [start, prompt]) expect(text).toContain(line);
        expect(prompt.indexOf(line)).toBeLessThan(prompt.indexOf(TURN_CONTEXT_ENVELOPE));
        expect(prompt).not.toContain('before relying on details');
        expect(prompt).not.toContain('abstain');
        for (const text of Object.values(await hookTexts(await serveOf(), null))) expect(text).not.toContain(line);
      }, 60_000);

      test('a hook that does not claim the owner\'s session gets the world view: an older hook, OpenClaw, a launched worker', async () => {
        expect(await hooks(await serveOf(), null)).toEqual(WORLD_HOOKS);
        expect(await hooks(await serveOf(), true as never)).toEqual(WORLD_HOOKS);
      }, 60_000);

      test('an HTTP, read-only or unknown serve gets the world view although the hook claims the owner', async () => {
        for (const lane of [undefined, 'read_only' as const, 'member' as const]) expect({ lane, ...await hooks(lane) }).toEqual({ lane, ...WORLD_HOOKS });
        expect(await serveOf(undefined, true)).toBe('read_only');
      }, 60_000);

      test('one line says so when GBrain cannot tell whose session it is; the owner\'s, a worker\'s and a session with the setting off say nothing', async () => {
        expect(await note(await serveOf(), { ownSessionUnsure: true })).toBe(UNSURE);
        expect(await note('read_only', { ownSession: {} })).toBe(UNSURE);
        expect(await note(await serveOf(), { ownSession: {} })).toBeUndefined();
        expect(await note(await serveOf(), {})).toBeUndefined();
        await engine.setConfig(PRIVATE_NOTES_KEY, 'off');
        for (const fields of [{ ownSessionUnsure: true as const }, { ownSession: {} }]) expect(await note(await serveOf(), fields)).toBeUndefined();
      }, 60_000);

      test('an MCP call nobody signed gets the world view, also when it asks for private notes', async () => {
        for (const extra of [{}, { include_private: true }]) expect({ extra, seen: await pulls(stdio, extra) }).toEqual({ extra, seen: both(WORLD) });
      }, 60_000);

      test('context.private_notes off keeps private notes out of the local commands and the hooks; an explicit yes still counts locally', async () => {
        await engine.setConfig(PRIVATE_NOTES_KEY, 'off');
        fresh();
        expect(await pulls(local)).toEqual(both(WORLD));
        expect(await hooks(await serveOf())).toEqual(WORLD_HOOKS);
        expect(await pulls(local, { include_private: true })).toEqual(both(OWN_PULL));
      }, 60_000);

      test('include_private: false keeps private notes out of one local call', async () => {
        expect(await pulls(local, { include_private: false })).toEqual(both(WORLD));
      }, 60_000);

      test('a command OpenClaw runs keeps the world view unless it asks for private notes', async () => {
        await withEnv({ OPENCLAW_SHELL: 'exec', OPENCLAW_CLI: '1' }, async () => {
          expect(await pulls(local)).toEqual(both(WORLD));
          expect(await pulls(local, { include_private: true })).toEqual(both(OWN_PULL));
        });
      }, 60_000);

      test('declining keeps the sources a call may not see hidden', async () => {
        const ctx = { engine, config: {}, logger: console, dryRun: false, remote: true, sourceId: SRC } as unknown as OperationContext;
        const seenHidden = await withCallerAccess({ identity: [`member:${OWNER}`], owner: true, hiddenSources: ['bobs-notes'] }, () =>
          withPackPrivacy(ctx, false, async () => ({ hidden: currentCallerAccess().hiddenSources, owner: currentCallerAccess().owner })));
        expect(seenHidden).toEqual({ hidden: ['bobs-notes'], owner: false });
      });

      test('the setting and include_private: false cover the profile and its private facts too', async () => {
        await local('remember', { fact: 'Allergic to walnuts canaryallergy', facet: 'allergy', provenance: 'fixture' });
        const profile = (extra: Record<string, unknown> = {}) => local('context_pack', { profile: true, ...extra });
        expect(await profile()).toContain('canaryallergy');
        expect(await profile({ include_private: false })).not.toContain('canaryallergy');
        await engine.setConfig(PRIVATE_NOTES_KEY, 'off');
        fresh();
        const off = await profile();
        expect(off).not.toContain('canaryallergy');
        expect(off).not.toContain('profile_private_hidden');
        expect(await profile({ include_private: true })).toContain('canaryallergy');
      }, 60_000);

      test('a world-view session after the owner\'s reads nothing the owner\'s warmed', async () => {
        expect(await hooks(await serveOf())).toEqual(OWN_HOOKS);
        expect(await hooks(await serveOf(), null)).toEqual(WORLD_HOOKS);
        expect(await pulls(stdio)).toEqual(both(WORLD));
      }, 60_000);

      test('a setting or a member list that cannot be read keeps private notes out', async () => {
        const failing = (match: (key: string | symbol, args: unknown[]) => boolean) => new Proxy(engine, {
          get(target, key) {
            const value = Reflect.get(target, key, target) as unknown;
            return typeof value === 'function'
              ? (...args: unknown[]) => { if (match(key, args)) throw new Error('unreadable'); return (value as (...a: unknown[]) => unknown).apply(target, args); }
              : value;
          },
        });
        const noSetting = failing((key, args) => key === 'getConfig' && args[0] === PRIVATE_NOTES_KEY);
        expect(await privateNotesEnabled(noSetting)).toBe(false);
        expect(await ownSessionAccess(noSetting, {}, 'owner')).toBeNull();
        expect(await ownSessionAccess(failing((key, args) => key === 'executeRaw' && String(args[0]).includes('access_members')), {}, 'owner')).toBe('unsure');
        expect(await ownSessionAccess(engine, {}, 'owner')).toMatchObject({ owner: true, hidePrivate: false });
      });
    });

    describe('a brain two people use', () => {
      beforeAll(async () => {
        await addPeople();
        await importFromContent(engine, 'people/kim-example', person('Kim Example', BOBS_PAGE, [`readable_by: [${BOB}]`]), { sourceId: SRC, noEmbed: true });
      }, 60_000);

      test('over a remote connection the owner gets private notes, the other member and a guest token do not', async () => {
        expect(await pulls((op, p) => remote('owner', op, p))).toEqual(both(OWN_PULL));
        expect(await pulls((op, p) => remote('guest', op, p))).toEqual(both(WORLD));
        expect(await pulls((op, p) => remote('bob', op, p))).toEqual(both([WORLD_PAGE, BOBS_PAGE]));
        expect(await pulls((op, p) => remote('guest', op, p), { include_private: true })).toEqual(both(WORLD));
        expect(await pulls((op, p) => remote('bob', op, p), { include_private: true })).toEqual(both([WORLD_PAGE, BOBS_PAGE]));
      }, 90_000);

      test('an explicit no, and the setting, give the remote owner the world view; so does speaking for a channel', async () => {
        expect(await pulls((op, p) => remote('owner', op, p), { include_private: false })).toEqual(both(WORLD));
        expect(await pulls((op, p) => remote('owner', op, p, `member:${OWNER},member:${BOB}`))).toEqual(both(WORLD));
        await engine.setConfig(PRIVATE_NOTES_KEY, 'off');
        fresh();
        for (const extra of [{}, { include_private: true }]) expect({ extra, seen: await pulls((op, p) => remote('owner', op, p), extra) }).toEqual({ extra, seen: both(WORLD) });
      }, 90_000);

      test('the remote owner\'s profile without private notes keeps the facts everyone may read', async () => {
        await local('remember', { fact: 'Allergic to walnuts canaryallergy', facet: 'allergy', provenance: 'fixture' });
        await local('remember', { fact: 'Prefers tea canarytea', facet: 'diet', provenance: 'fixture', visibility: 'world' });
        const seen = async (extra: Record<string, unknown>) => {
          const text = await remote('owner', 'context_pack', { profile: true, ...extra });
          return { private: text.includes('canaryallergy'), world: text.includes('canarytea'), told: text.includes('profile_private_hidden') };
        };
        expect(await seen({})).toEqual({ private: true, world: true, told: false });
        expect(await seen({ include_private: false })).toEqual({ private: false, world: true, told: false });
      }, 60_000);

      test('a hook whose harness is bound to the owner gets the owner\'s private notes, never the other member\'s page', async () => {
        for (const lane of [await serveOf(OWNER), await serveOf()]) expect(await hooks(lane, { member: OWNER })).toEqual(OWN_HOOKS);
        await engine.setConfig('mcp.stdio_member', OWNER);
        try {
          expect(await hooks(await serveOf())).toEqual(OWN_HOOKS);
        } finally {
          await engine.unsetConfig('mcp.stdio_member');
        }
      }, 60_000);

      test('a hook whose harness is bound to the other member, or to nobody, gets no private notes, even from the owner\'s serve', async () => {
        for (const claim of [{ member: BOB }, {}, { member: 'nobody-example' }]) {
          for (const lane of [await serveOf(OWNER), await serveOf()]) expect({ claim, lane, ...await hooks(lane, claim) }).toEqual({ claim, lane, ...WORLD_HOOKS });
        }
        expect(await hooks(await serveOf(BOB), { member: OWNER })).toEqual(WORLD_HOOKS);
      }, 60_000);

      test('the at_risk section shows the owner\'s private records, never one another member closed to the owner', async () => {
        const bill = (slug: string, fm: Record<string, unknown>) => engine.executeRaw(
          "INSERT INTO pages (source_id, slug, type, title, frontmatter) VALUES ($1, $2, 'household', $3, $4::jsonb)",
          [SRC, slug, `Bill ${slug.split('/').pop()}`, JSON.stringify({ type: 'household', household_schema: 1, kind: 'bill', status: 'active', due: '2020-01-01', household_audience: 'adults', ...fm })]);
        await bill('household/money/bill/open-example', { readable_by: ['group:household-adults', OWNER] });
        await bill('household/money/bill/private-example', { visibility: 'private', readable_by: ['group:household-adults', OWNER] });
        await bill('household/money/bill/bobs-example', { visibility: 'private', readable_by: [BOB] });
        await bill('household/closed/folder-example', { visibility: 'private' });
        await closeFolders([{ id: 'closed', prefix: 'household/closed/', readable_by: [`member:${BOB}`] }]);
        fresh();
        try {
          const bills = async (lane: Lane, claim: OwnSessionClaim | null) => {
            const { start } = await hookTexts(lane, claim, 'Good morning.', ['at_risk']);
            return ['open-example', 'private-example', 'bobs-example', 'folder-example'].filter((b) => start.includes(b));
          };
          expect(await bills(await serveOf(OWNER), { member: OWNER })).toEqual(['open-example', 'private-example']);
          expect(await bills(await serveOf(OWNER), null)).toEqual(['open-example']);
          const pulled = await remote('owner', 'context_pack', { at_risk: true });
          expect(pulled).toContain('private-example');
          for (const closed of ['bobs-example', 'folder-example']) expect(pulled).not.toContain(closed);
          expect(await remote('owner', 'context_pack', { at_risk: true, include_private: false })).not.toContain('private-example');
          expect(await remote('guest', 'context_pack', { at_risk: true })).not.toContain('private-example');
        } finally {
          await engine.executeRaw("DELETE FROM pages WHERE slug LIKE 'household/%'");
          await closeFolders([]);
        }
      }, 60_000);

      test('the recent facts beside the owner\'s pack leave out what the pack leaves out', async () => {
        const auth = await provider().verifyAccessToken(tokens.owner!) as unknown as AuthInfo;
        const beside = async (op: string, params: Record<string, unknown>) => {
          fresh();
          const reply = await dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth, sourceId: SRC, takesHoldersAllowList: ['world'], metaHook: getBrainHotMemoryMeta, includeMeta: true });
          expect(reply.isError).toBeFalsy();
          return JSON.stringify((reply._meta as Record<string, unknown> | undefined)?.brain_hot_memory ?? null).includes(PRIVATE_FACT);
        };
        for (const [op, params] of PULLS) expect([op, await beside(op, params), await beside(op, { ...params, include_private: false })]).toEqual([op, true, false]);
        await engine.setConfig(PRIVATE_NOTES_KEY, 'off');
        for (const [op, params] of PULLS) expect([op, await beside(op, params)]).toEqual([op, false]);
      }, 60_000);

      test('a call the owner makes on someone\'s behalf keeps its own delta cursor while private notes are off', async () => {
        await engine.setConfig(PRIVATE_NOTES_KEY, 'off');
        fresh();
        const session_id = `cursor-${kind}`;
        await remote('owner', 'delta', { session_id });
        await remote('owner', 'delta', { session_id }, `member:${OWNER}`);
        const rows = await engine.executeRaw<{ client_id: string }>('SELECT client_id FROM session_context_state WHERE session_id = $1 ORDER BY client_id', [session_id]);
        expect(rows.map((r) => r.client_id.replace(/#id:.*/, '#id'))).toEqual(['owner', 'owner#id']);
      }, 60_000);

      test('on a brain only the named owner uses, a serve bound to nobody reads what the owner\'s credential reads', async () => {
        await importFromContent(engine, 'people/lee-example', person('Lee Example', 'canaryownersonly', [`readable_by: [${OWNER}]`]), { sourceId: SRC, noEmbed: true });
        const says = 'What do we know about Lee Example and Kim Example?';
        const blocks = async (lane: Lane, claim?: OwnSessionClaim) => { fresh(); return Object.values(await hookTexts(lane, claim, says)); };
        const nothing = async (lane: Lane, claim?: OwnSessionClaim) => { for (const block of await blocks(lane, claim)) expect(block).not.toContain('canaryownersonly'); };
        const bob = (set: string) => engine.executeRaw(`UPDATE access_members SET ${set} WHERE id = $1`, [BOB]);
        await nothing(await serveOf());
        try {
          // A harness of a member who left may still hold his connection.
          for (const left of ['disabled_at = now()', 'tombstoned_at = now()']) { await bob(left); await nothing(await serveOf()); await nothing(await serveOf(), { member: BOB }); }
          await engine.executeRaw('DELETE FROM access_members WHERE id = $1', [BOB]);
          for (const block of await blocks(await serveOf())) {
            expect(block).toContain('canaryownersonly');
            expect(block).not.toContain(BOBS_PAGE);
          }
          for (const member of [BOB, 'nobody-example']) await nothing(await serveOf(), { member });
          await engine.setConfig('mcp.stdio_member', BOB);
          await nothing('owner');
        } finally {
          await engine.unsetConfig('mcp.stdio_member');
          await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1) ON CONFLICT (id) DO UPDATE SET disabled_at = NULL, tombstoned_at = NULL', [BOB]);
        }
      }, 60_000);

      test('a connection bound to nobody, on a brain others use, is told the command that binds it; the owner\'s and another member\'s are not', async () => {
        const lane = await serveOf();
        expect(await note(lane, { ownSession: {} })).toBe(`${UNSURE} If this is the owner's session, bind its connection once: \`gbrain setup claude-code --stdio-member <owner>\`.`);
        expect(await note(lane, { ownSession: {} }, 'codex')).toContain('gbrain setup codex --stdio-member <owner>');
        expect(await note(lane, { ownSession: { member: OWNER } })).toBeUndefined();
        expect(await note(lane, { ownSession: { member: BOB } })).toBeUndefined();
      }, 60_000);

      test('with no owner named, no hook gets private notes', async () => {
        await clearOwner(engine);
        fresh();
        try {
          expect(await ownSessionAccess(engine, { member: OWNER }, 'owner')).toBeNull();
          expect(await ownSessionAccess(engine, {}, 'owner')).toBe('unsure');
        } finally {
          await setOwner(engine, OWNER);
        }
      }, 60_000);
    });
  });
}

describe('which hook sessions claim to be the owner\'s own', () => {
  const p = (...args: string[]): AncestorProcess => ({ pid: 100, args, terminal: true });
  const piped = (...args: string[]): AncestorProcess => ({ pid: 100, args, terminal: false });
  const shell = p('/bin/zsh');
  const CLI = { CLAUDE_CODE_ENTRYPOINT: 'cli' };
  const whose = (ancestry: AncestorProcess[], env: Record<string, string | undefined> = CLI, attached = true) => whoseSession({ env, ancestry: () => ancestry, attached: () => attached });
  const PIPED = ['claude', '--output-format', 'stream-json', '--input-format', 'stream-json'];
  const EDITOR = piped('/usr/share/code/code', '--type=utility', '--utility-sub-type=node.mojom.NodeService');

  test('a session the owner types in', () => {
    expect(whose([p('sh', '-c', 'gbrain hook user-prompt'), p('/usr/local/bin/claude'), shell])).toBe('owner');
    expect(whose([p('bash', '/home/a/.gbrain/bin/hook'), p('/home/a/.bun/bin/bun', '/home/a/gbrain/src/cli.ts'), p('claude'), shell])).toBe('owner');
    expect(whose([p('claude', '--resume', 'abc'), shell], { ...CLI, GBRAIN_SESSION_AGENT: 'owner' })).toBe('owner');
    expect(whose([p('claude', 'why does openclaw drop messages?'), shell])).toBe('owner');
    expect(whose([p('codex'), p('node', '/lib/@openai/codex/bin/codex.js'), shell], {})).toBe('owner');
    expect(whose([piped(...PIPED), EDITOR], { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' })).toBe('owner');
    expect(whose([piped(...PIPED), piped('node', '/home/a/.vscode-server/out/bootstrap-fork', '--type=extensionHost')], { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' })).toBe('owner');
    expect(whose([piped(...PIPED), piped('/Applications/Claude.app/Contents/MacOS/Claude')], { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' })).toBe('owner');
    expect(whose([piped('claude', '--print', '--sdk-url', 'wss://example'), p('claude', 'remote-control'), shell])).toBe('owner');
    expect(whose([piped('claude', '--print', '--sdk-url', 'wss://example'), piped('node', '/x/@anthropic-ai/claude-code/cli.js', '--print', '--sdk-url', 'wss://example'), p('claude', 'remote-control'), shell])).toBe('owner');
  });

  test('a program that starts Claude Code or Codex for someone else never does', () => {
    const bot = piped('node', 'bot.js');
    const vscode = { CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' };
    for (const [why, ancestry, env, expected = 'other'] of [
      ['a bot reading its output', [piped('claude', '--dangerously-skip-permissions', 'hi'), bot], { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }],
      ['a bot reading its output, with the owner\'s value inherited', [piped('claude', 'hi'), bot], CLI, 'unsure'],
      ['a host that names no entry point', [p('claude'), shell], {}, 'unsure'],
      ['an SDK bot started from an editor session', [piped(...PIPED), bot, shell, piped(...PIPED), EDITOR], vscode, 'unsure'],
      ['the same bot, detached', [piped(...PIPED), bot], vscode, 'unsure'],
      ['the SDK\'s own entry script under the owner\'s session', [piped('node', '/x/@anthropic-ai/claude-agent-sdk/cli.js', '--input-format', 'stream-json'), bot, p('claude'), shell], CLI],
      ['the same script in a terminal, without the flag', [p('node', '/x/@anthropic-ai/claude-agent-sdk/cli.js'), bot, p('claude'), shell], CLI],
      ['the SDK\'s own binary in a terminal', [p('/x/@anthropic-ai/claude-agent-sdk-linux-x64/claude'), bot, p('claude'), shell], CLI],
      ['the SDK under remote control', [piped('node', '/x/@anthropic-ai/claude-agent-sdk/cli.js', '--sdk-url', 'wss://example'), p('claude', 'remote-control'), shell], CLI],
      ['a bot started from a remote-control session', [piped('claude', '--print', '--sdk-url', 'wss://other.example'), bot, piped('claude', '--print', '--sdk-url', 'wss://example'), p('claude', 'remote-control'), shell], CLI],
      ['a desktop value without the app', [piped(...PIPED), bot], { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }, 'unsure'],
      ['a bot whose Claude Code runs under its installed path, below the owner\'s session', [p('sh', '-c', 'gbrain hook user-prompt'), piped('/home/a/.local/share/claude/versions/2.1.357', 'hi'), bot, shell, piped(...PIPED), EDITOR], vscode, 'unsure'],
      ['connections named on the command line', [p('claude', '--mcp-config', 'bob.json'), shell], CLI, 'unsure'],
      ['a Codex connection named on the command line', [p('codex', '-c', 'mcp_servers.gbrain.args=["serve"]'), shell], {}, 'unsure'],
      ['Codex reading a pipe', [piped('codex', 'hi'), bot], {}, 'unsure'],
    ] as Array<[string, AncestorProcess[], Record<string, string>, SessionOwner?]>) expect({ why, whose: whose(ancestry, env) }).toEqual({ why, whose: expected });
  });

  test('a terminal a script opened, or a tmux or screen nobody looks at, leaves GBrain unsure', () => {
    const claude = p('claude');
    const tmux = piped('tmux', 'new-session', '-d');
    const init: AncestorProcess = { pid: 1, args: ['/sbin/init'] };
    for (const [why, ancestry, attached, expected] of [
      ['a Node script', [claude, shell, piped('node', 'drive-claude.js')], true, 'unsure'],
      ['a Python script, without a shell', [claude, piped('/usr/bin/python3.12', 'bot.py')], true, 'unsure'],
      ['expect', [claude, p('expect', 'run.exp')], true, 'unsure'],
      ['a terminal in the browser', [claude, shell, piped('ttyd', 'bash')], true, 'unsure'],
      ['tmux with nobody attached', [claude, shell, tmux], false, 'unsure'],
      ['screen with nobody attached', [claude, shell, piped('SCREEN', '-dmS', 'work')], false, 'unsure'],
      ['tmux with someone attached', [claude, shell, tmux], true, 'owner'],
      ['the VS Code server\'s terminal', [claude, shell, piped('node', '/x/bootstrap-fork', '--type=ptyHost')], true, 'owner'],
      ['a terminal written in Python', [claude, shell, piped('python3', '/usr/bin/terminator')], true, 'owner'],
      ['a remote login', [claude, shell, piped('sshd:', 'alice@pts/0')], true, 'owner'],
      ['a compiled program', [claude, shell, piped('/opt/chat-bridge/bridge')], true, 'unsure'],
      ['a script under the runtime\'s other name', [claude, shell, piped('nodejs', 'drive-claude.js')], true, 'unsure'],
      ...['zellij', 'dtach', 'abduco', 'tmate', 'script', 'unbuffer'].map((name): [string, AncestorProcess[], boolean, SessionOwner] => [name, [claude, shell, piped(name)], true, 'unsure']),
      ['a program that has ended', [claude, shell, init], true, 'unsure'],
      ['a container that runs its agent first', [claude, { pid: 1, args: ['claude'] }], true, 'unsure'],
      ...['alacritty', '/usr/libexec/gnome-terminal-server', 'wezterm-gui', '/usr/bin/konsole', '/usr/share/code/code', 'nvim', 'agetty', 'sshd: alice@pts/0', 'sshd-session: alice@pts/0'].map((name): [string, AncestorProcess[], boolean, SessionOwner] => [name, [claude, shell, piped(name)], true, 'owner']),
      ['a macOS app', [claude, shell, p('login', '-pf', 'alice'), piped('/Applications/Visual', 'Studio', 'Code.app/Contents/MacOS/Electron')], true, 'owner'],
      ['iTerm\'s own server', [claude, shell, p('login'), piped('/Users/alice/Library/Application', 'Support/iTerm2/iTermServer-3.6.1', '/socket')], true, 'owner'],
      ['a login at the console', [claude, shell, p('/bin/login', '-p', '--'), init], true, 'owner'],
      ['a shell Windows opened in WSL', [claude, shell, { pid: 9, args: ['/init'] }, init], true, 'owner'],
      ['a shell opened in a running container', [claude, shell, { ...init, args: ['node', 'server.js'], entered: true }], true, 'owner'],
      ...[['-lc', 'claude'], ['-ce', 'claude'], ['--command', 'claude'], ['/app/run-bot.sh']].map((given): [string, AncestorProcess[], boolean, SessionOwner] => [`a shell in a running container that was given ${given}`, [claude, p('bash', ...given), { ...init, entered: true }], true, 'unsure']),
      ['a login shell in a running container', [claude, p('bash', '-il', '--login'), { ...init, entered: true }], true, 'owner'],
      ['a program that names a macOS terminal', [claude, shell, piped('/usr/bin/bridge', '--app=/Applications/Terminal.app/Contents/MacOS/Terminal')], true, 'unsure'],
      ['a macOS app GBrain does not know', [claude, shell, piped('/Applications/Chat', 'Bridge.app/Contents/MacOS/bridge')], true, 'unsure'],
      ['a script inside a macOS app', [claude, shell, piped('/Applications/Terminal.app.d/bridge')], true, 'unsure'],
      ['another macOS terminal', [claude, shell, piped('/Applications/iTerm.app/Contents/MacOS/iTerm2')], true, 'owner'],
      ['a terminal kept open for a client that has left', [claude, shell, piped('wezterm-mux-server')], true, 'unsure'],
      ['an agent started in a running container without a shell', [claude, { ...init, entered: true }], true, 'unsure'],
    ] as Array<[string, AncestorProcess[], boolean, SessionOwner]>) {
      expect({ why, whose: whose(ancestry, CLI, attached) }).toEqual({ why, whose: expected });
      const codex = ancestry.map((a) => (a === claude ? p('codex') : a));
      expect({ why, whose: whose(codex, {}, attached) }).toEqual({ why, whose: expected });
    }
  });

  test('the owner can vouch for a terminal GBrain does not know, never for one a script opened or nobody looks at', () => {
    const vouched = { ...CLI, GBRAIN_SESSION_AGENT: 'owner' };
    for (const [host, attached, expected] of [['/opt/new-terminal', true, 'owner'], ['node', true, 'unsure'], ['expect', true, 'unsure'], ['tmux', false, 'unsure']] as const) {
      expect({ host, whose: whose([p('claude'), shell, piped(host, 'x')], vouched, attached) }).toEqual({ host, whose: expected });
    }
  });

  test('a Codex session its background server runs goes by the client that opened it, and by every terminal Codex running then', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-codex-client-'));
    const daemon = [piped('/home/a/.codex/packages/app-server-daemon/bin/codex', 'app-server', '--listen', 'unix://', '--managed-daemon'), { pid: 1, args: ['/sbin/init'] }];
    const mine: CodexTerminal = { ancestry: [p('codex'), shell], env: { PATH: '/bin' } };
    const tmux = (...env: string[][]): CodexTerminal => ({ ancestry: [p('codex'), shell, piped('tmux')], env: { PATH: '/bin', ...Object.fromEntries(env) } });
    const rollout = (payload: Record<string, unknown> | null) => {
      const path = join(dir, 'rollout.jsonl');
      writeFileSync(path, payload ? JSON.stringify({ type: 'session_meta', payload: { id: 'x', source: 'vscode', thread_source: 'user', ...payload } }) + '\n{}\n' : 'not json\n');
      return path;
    };
    const tui = { originator: 'codex-tui' };
    try {
      for (const [why, payload, terminals, expected] of [
        ['the owner\'s terminal', tui, [mine], 'owner'],
        ['two of the owner\'s terminals', tui, [mine, mine], 'owner'],
        ['a worker in a tmux nobody looks at', tui, [tmux()], 'unsure'],
        ['the owner\'s terminal beside such a worker', tui, [mine, tmux()], 'unsure'],
        ['a terminal that names its agent', tui, [{ ...mine, env: { PATH: '/bin', GBRAIN_SESSION_AGENT: 'fleet-worker' } }], 'unsure'],
        ['a terminal OpenClaw started', tui, [{ ...mine, env: { PATH: '/bin', OPENCLAW_SHELL: 'exec' } }], 'unsure'],
        ['a terminal whose environment cannot be read', tui, [{ ...mine, env: null }], 'unsure'],
        ['no terminal to be found', tui, [], 'unsure'],
        ['a bot over the same server', { originator: 'my-bot' }, [mine], 'other'],
        ['a thread another session opened', { ...tui, source: { subagent: { thread_spawn: {} } } }, [mine], 'other'],
        ['a scheduled thread', { ...tui, thread_source: 'automation' }, [mine], 'other'],
        ['the desktop app', { originator: 'Codex Desktop' }, [mine], 'unsure'],
        ['a first line too long to read to its end', { ...tui, instructions: 'x'.repeat(300_000), thread_source: 'automation' }, [mine], 'unsure'],
        ['a rollout that names no client', {}, [mine], 'unsure'],
        ['a rollout that is none', null, [mine], 'unsure'],
      ] as Array<[string, Record<string, unknown> | null, CodexTerminal[], SessionOwner]>) {
        expect({ why, whose: whoseSession({ env: {}, ancestry: () => daemon, attached: () => false, transcript: rollout(payload), terminals: () => terminals }) }).toEqual({ why, whose: expected });
      }
      expect(whoseSession({ env: {}, ancestry: () => daemon, attached: () => true, transcript: rollout(tui), terminals: () => [mine, tmux()] })).toBe('owner');
      expect(whoseSession({ env: {}, ancestry: () => daemon, transcript: join(dir, 'missing.jsonl'), terminals: () => [mine] })).toBe('unsure');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test.skipIf(!existsSync('/proc/self/stat'))('a real process: its output decides whether it has a terminal', () => {
    const [self] = readProcessAncestry(process.pid);
    expect(self!.terminal).toBe(process.stdout.isTTY === true);
  });

  test('a worker, a chat channel, OpenClaw, an enforced member or an unknown ancestry never does', () => {
    const terminal = [p('claude'), shell];
    for (const [why, ancestry, env, expected = 'other'] of [
      ['headless claude', [p('claude', '-p', 'brief'), shell], {}],
      ['codex exec', [p('codex', 'exec', 'brief'), shell], {}],
      ['codex app-server without a rollout to name its client', [p('codex', 'app-server'), p('node', 'bot.js')], {}, 'unsure'],
      ['an SDK host', [p('claude', '--output-format', 'stream-json', '--input-format', 'stream-json'), p('node', 'bot.js')], { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' }],
      ['an SDK host that names itself nothing', [p('claude', '--input-format=stream-json')], {}, 'unsure'],
      ['hosted by something else', [p('claude', '--sdk-url', 'wss://example'), shell], {}],
      ['a chat channel', [p('claude', '--channels', 'plugin:telegram@example'), shell], {}],
      ['a development channel', [p('claude', '--dangerously-load-development-channels', 'server:chat'), shell], {}],
      ['under OpenClaw', [...terminal, p('node', '/usr/lib/node_modules/openclaw/dist/index.js', 'gateway')], {}],
      ['the Codex that OpenClaw ships', [p('node', '/opt/openclaw/node_modules/@openai/codex/bin/codex.js')], {}],
      ['OpenClaw as the init process', [p('claude'), { pid: 1, args: ['openclaw-gateway'] }], {}],
      ['started by OpenClaw, detached', terminal, { OPENCLAW_SHELL: 'exec' }],
      ['OpenClaw child marker', terminal, { OPENCLAW_CLI: '1' }],
      ['a named agent', terminal, { GBRAIN_SESSION_AGENT: 'fleet-worker' }],
      ['capture off', terminal, { GBRAIN_SESSION_AGENT: 'off' }],
      ['an enforced member', terminal, { GBRAIN_ENFORCED_MEMBER: 'bob-example' }],
      ['an empty enforced member', terminal, { GBRAIN_ENFORCED_MEMBER: '' }],
      ['no harness above the hook', [shell], {}, 'unsure'],
      ['no ancestry', [], {}, 'unsure'],
    ] as Array<[string, AncestorProcess[], Record<string, string>, SessionOwner?]>) expect({ why, whose: whose(ancestry, { ...CLI, ...env }) }).toEqual({ why, whose: expected });
  });
});
