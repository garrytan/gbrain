/**
 * Private notes in the owner's own Claude Code and Codex sessions when the harness reaches the brain over HTTP: the
 * prompt hook asks the connection's own server with the connection's own key (hook-own-session-claim.ts serverTurn,
 * own-session.ts ownerTurn).
 *
 * 1. Protects: only the owner's key gets private notes, in a session the owner types in. Another member's key, one
 *    bound to nobody, the setting off, a launched worker and a connection a repository's files name get none, and
 *    where GBrain can't tell, the first prompt says so once. The prompt itself goes to no server that has not first
 *    said the key is the owner's: not an older server, not a redirect target, not the hosted service. A source outside
 *    the key's grant and another member's page stay closed.
 * 2. Fails when: a canary reaches one of those sessions, the owner's misses it, or a server that isn't the owner's
 *    is sent the prompt.
 * 3. Real seams: a real gbrain serve --http over a real engine, keys from the token service, the hook as its harness runs it.
 *
 * Serial: mutates the process environment and emits SIGINT on the process to stop the serve.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { runHook } from '../src/commands/hook.ts';
import { runServeHttp } from '../src/commands/serve-http.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { PRIVATE_NOTES_KEY } from '../src/core/context/own-session.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { setTokenMinTrust } from '../src/core/trust/min-trust.ts';
import type { TrustTier } from '../src/core/trust/tier.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { readsUnscopedOnPurpose } from './helpers/reads-unscoped.ts';
import { freePort } from './helpers/serve-http.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const OWNER = 'owner-example';
const BOB = 'bob-example';
const PRIVATE_PAGE = 'canaryprivatepage';
const BOBS_PAGE = 'canarybobspage';
const OTHER_SOURCE = 'canaryothersource';
const CANARIES = [PRIVATE_PAGE, BOBS_PAGE, OTHER_SOURCE];
const PROMPT = 'What do we know about Pat Example, Kim Example and Lee Example?';
const NOTE = "can't tell whose session this is";
const RULE = 'RULE-LINE';
const person = (title: string, canary: string, fm: string[]) =>
  ['---', 'type: person', `title: ${title}`, ...fm, '---', `# ${title}`, '', `${title} runs the harbor project ${canary}.`].join('\n');

type Harness = 'claude-code' | 'codex';
/** These cases check what a prompt gets, not how fast: a loaded machine may answer later than the hook's own limits. */
const UNHURRIED = { userPromptDeadlineMs: 10_000, serveAnswerTimeoutMs: 10_000 };
const HARNESSES: Harness[] = ['claude-code', 'codex'];
interface Session { url?: string; key?: string; worker?: boolean; later?: boolean; project?: boolean; lane?: string | undefined; prompt?: string; keyFrom?: 'variable'; helper?: true; also?: Extra[]; hurried?: true }
/** One more connection the session's settings name: in the person's own file, in his entry for this folder (Claude Code only), or in the repository's file. */
interface Extra { in: 'user' | 'folder' | 'repo'; name: string; url?: string; key?: string; serve?: string[] }

let home: string;
const priorHome = process.env.GBRAIN_HOME;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-server-turn-'));
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  process.env.GBRAIN_HOME = home;
});
afterAll(() => {
  if (priorHome === undefined) delete process.env.GBRAIN_HOME; else process.env.GBRAIN_HOME = priorHome;
  rmSync(home, { recursive: true, force: true });
});

/** What the harness adds to one prompt of a session whose gbrain connection is this one. */
async function added(harness: Harness, s: Session): Promise<string> {
  const dir = mkdtempSync(join(home, 'session-'));
  const cwd = join(dir, 'work');
  mkdirSync(join(cwd, '.codex'), { recursive: true });
  const bearer = s.keyFrom === 'variable' ? undefined : `Bearer ${s.key}`;
  const entry = s.helper ? { type: 'http', url: s.url, headersHelper: 'gbrain connect headers-helper' } : { type: 'http', url: s.url, headers: { Authorization: bearer ?? 'Bearer ${GBRAIN_EXAMPLE_KEY}' } };
  const toml = `[mcp_servers.gbrain]\nurl = "${s.url}"\n${s.helper ? 'http_headers_helper = "gbrain connect headers-helper"' : bearer ? `http_headers = { Authorization = "${bearer}" }` : 'bearer_token_env_var = "GBRAIN_EXAMPLE_KEY"'}\n`;
  const servers = JSON.stringify({ mcpServers: s.url ? { gbrain: entry } : {} });
  writeFileSync(join(dir, '.claude.json'), s.project ? '{}' : servers);
  if (s.project) { writeFileSync(join(cwd, '.mcp.json'), servers); writeFileSync(join(cwd, '.codex', 'config.toml'), toml); }
  else if (s.url) writeFileSync(join(dir, 'config.toml'), toml);
  for (const where of ['user', 'folder', 'repo'] as const) {
    const extra = (s.also ?? []).filter((x) => x.in === where);
    if (!extra.length) continue;
    const json = where === 'repo' ? join(cwd, '.mcp.json') : join(dir, '.claude.json');
    const doc = existsSync(json) ? JSON.parse(readFileSync(json, 'utf8')) : {};
    const servers = Object.fromEntries(extra.map((x) => [x.name, x.serve ? { command: 'gbrain', args: ['serve', ...x.serve] } : { type: 'http', url: x.url, headers: { Authorization: `Bearer ${x.key}` } }]));
    writeFileSync(json, JSON.stringify(where === 'folder' ? { ...doc, projects: { [realpathSync(cwd)]: { mcpServers: servers } } } : { mcpServers: { ...doc.mcpServers, ...servers } }));
    appendFileSync(where === 'repo' ? join(cwd, '.codex', 'config.toml') : join(dir, 'config.toml'), extra.map((x) => `[mcp_servers.${x.name}]\n${x.serve ? `command = "gbrain"\nargs = ${JSON.stringify(['serve', ...x.serve])}` : `url = "${x.url}"\nhttp_headers = { Authorization = "Bearer ${x.key}" }`}\n`).join(''));
  }
  const transcript = join(dir, 'session.jsonl');
  if (s.later) writeFileSync(transcript, harness === 'claude-code'
    ? [{ type: 'user', message: { role: 'user', content: 'hello' } }, ...Array.from({ length: 5 }, () => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } }))].map((l) => JSON.stringify(l)).join('\n')
    : JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'hello' }] } } }));
  const program = harness === 'codex' ? 'codex' : 'claude';
  const args = s.worker ? [program, harness === 'codex' ? 'exec' : '-p', 'brief'] : [program];
  let out = '';
  await withEnv({ CLAUDE_CONFIG_DIR: dir, CODEX_HOME: dir, GBRAIN_HOOK_LANE: 'lane' in s ? s.lane : 'turn-rule' }, async () => {
    expect(await runHook(['user-prompt', '--harness', harness], {
      ...(s.hurried ? {} : UNHURRIED),
      stdin: JSON.stringify({ prompt: s.prompt ?? PROMPT, session_id: `s-${dir.slice(-6)}`, cwd, ...(s.later ? { transcript_path: transcript } : {}) }),
      write: (text) => { out += text; }, cwd, configOverride: null, disablePushBanner: true, disableTelemetry: true, transcriptRoot: dir, turnRule: RULE,
      env: { CLAUDE_CODE_ENTRYPOINT: 'cli', ...(s.keyFrom ? { GBRAIN_EXAMPLE_KEY: s.key } : {}) },
      processAncestry: () => [{ pid: 20, args, terminal: true }, { pid: 10, args: ['/bin/zsh'], terminal: true }],
    })).toBe(0);
  });
  return out ? (JSON.parse(out) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext : '';
}
const shown = (text: string) => ({ notes: CANARIES.filter((c) => text.includes(c)), asks: text.includes(NOTE), rule: text.includes(RULE) });
const NOTHING = { notes: [], asks: false, rule: true };

for (const kind of testBackends()) {
  describe(`private notes through a server connection (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let url: string;
    let served: Promise<unknown>;
    const keys: Record<string, string> = {};

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('second-example', 'second-example', '{}')");
      const put = (sourceId: string, slug: string, content: string) => importFromContent(engine, slug, content, { sourceId, noEmbed: true });
      await put('default', 'people/pat-example', person('Pat Example', PRIVATE_PAGE, ['visibility: private']));
      await put('default', 'people/kim-example', person('Kim Example', BOBS_PAGE, [`readable_by: [${BOB}]`]));
      await put('second-example', 'people/lee-example', person('Lee Example', OTHER_SOURCE, ['visibility: private']));
      for (const id of [OWNER, BOB]) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [id]);
      const mint = async (name: string, member: string | undefined, sources: string[]) => {
        const minted = await mintLegacyToken(engine, { name, scopes: ['read'], takesHolders: ['world'], sourceGrant: sources });
        keys[name] = minted.token;
        if (member) await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
        else await readsUnscopedOnPurpose(engine, minted.id);
        return minted.id;
      };
      await mint('owner', OWNER, ['default']);
      await mint('ownerBoth', OWNER, ['default', 'second-example']);
      await mint('ownerSecond', OWNER, ['second-example']);
      const floored = await mint('ownerFloor', OWNER, ['default']);
      await setTokenMinTrust(engine, floored, 'operator_curated');
      await mint('bob', BOB, ['default']);
      await mint('unbound', undefined, ['default']);
      await setOwner(engine, OWNER);
      const port = await freePort();
      url = `http://127.0.0.1:${port}/mcp`;
      served = runServeHttp(engine, { port, tokenTtl: 3600, enableDcr: false });
      for (let i = 0; i < 400 && !(await fetch(url.replace('/mcp', '/health')).catch(() => null))?.ok; i++) await Bun.sleep(25);
    }, 240_000);
    afterAll(async () => { process.emit('SIGINT'); await served; await close?.(); }, 60_000);
    beforeEach(() => __resetPrivateVisibilityCacheForTests());
    afterEach(async () => { await engine.unsetConfig(PRIVATE_NOTES_KEY).catch(() => undefined); });

    test('the owner\'s key brings the private note that fits, and says nothing when none does', async () => {
      for (const harness of HARNESSES) {
        for (const extra of [{}, { later: true }, { keyFrom: 'variable' as const }, { lane: undefined }]) {
          expect({ harness, extra, ...shown(await added(harness, { url, key: keys.owner!, ...extra })) }).toEqual({ harness, extra, notes: [PRIVATE_PAGE], asks: false, rule: true });
        }
        expect(await added(harness, { url, key: keys.owner!, prompt: 'Rename this variable.' })).toBe(RULE);
      }
    }, 60_000);

    test('it reads every source the key was given, and none it was not', async () => {
      for (const [key, notes] of [['owner', [PRIVATE_PAGE]], ['ownerBoth', [PRIVATE_PAGE, OTHER_SOURCE]], ['ownerSecond', [OTHER_SOURCE]]] as const) {
        expect({ key, notes: shown(await added('claude-code', { url, key: keys[key]! })).notes }).toEqual({ key, notes: [...notes] });
      }
    }, 60_000);

    test('it keeps to the key\'s own trust floor', async () => {
      const setTier = (tier: TrustTier) => engine.transaction((tx) => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw("UPDATE pages SET trust_tier = $1 WHERE slug = 'people/pat-example'", [tier])));
      const before = (await engine.executeRaw<{ trust_tier: TrustTier }>("SELECT trust_tier FROM pages WHERE slug = 'people/pat-example'"))[0]!.trust_tier;
      try {
        for (const [tier, notes] of [['agent_written', []], ['operator_curated', [PRIVATE_PAGE]]] as const) {
          await setTier(tier);
          expect({ tier, notes: shown(await added('claude-code', { url, key: keys.ownerFloor! })).notes }).toEqual({ tier, notes: [...notes] });
          expect({ tier, notes: shown(await added('claude-code', { url, key: keys.owner! })).notes }).toEqual({ tier, notes: [PRIVATE_PAGE] });
        }
      } finally { await setTier(before); }
    }, 60_000);

    test('another member\'s key brings nothing and no line; one bound to nobody brings the line once', async () => {
      for (const harness of HARNESSES) {
        expect(shown(await added(harness, { url, key: keys.bob! }))).toEqual(NOTHING);
        expect(shown(await added(harness, { url, key: keys.unbound! }))).toEqual({ ...NOTHING, asks: true });
        expect(shown(await added(harness, { url, key: keys.unbound!, later: true }))).toEqual(NOTHING);
        expect(shown(await added(harness, { url, key: 'gbrain_wrong' }))).toEqual(NOTHING);
      }
    }, 60_000);

    test('a connection that signs in another way brings the line once and asks no server', async () => {
      const fetched = spyOn(globalThis, 'fetch');
      try {
        for (const harness of HARNESSES) {
          expect(shown(await added(harness, { url, helper: true }))).toEqual({ ...NOTHING, asks: true });
          expect(shown(await added(harness, { url, helper: true, later: true }))).toEqual(NOTHING);
          expect(shown(await added(harness, { url, helper: true, worker: true }))).toEqual(NOTHING);
        }
        expect(fetched).not.toHaveBeenCalled();
      } finally { fetched.mockRestore(); }
    }, 60_000);

    test('the setting turns both the notes and the line off', async () => {
      await engine.setConfig(PRIVATE_NOTES_KEY, 'off');
      for (const key of ['owner', 'bob', 'unbound']) expect({ key, ...shown(await added('claude-code', { url, key: keys[key]! })) }).toEqual({ key, ...NOTHING });
    }, 60_000);

    test('the server tells each key whose it is, and gives only the owner\'s any text', async () => {
      const ask = async (key: string, args: Record<string, unknown>) => {
        const res = await fetch(url, { method: 'POST', headers: { Authorization: `Bearer ${keys[key]}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'context_pack', arguments: args } }) });
        const body = await res.text();
        const line = body.trimStart().startsWith('{') ? body : body.split('\n').filter((l) => l.startsWith('data:')).at(-1)!.slice(5);
        const reply = JSON.parse((JSON.parse(line) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text) as { session: string; text: string };
        return [reply.session, CANARIES.filter((c) => reply.text.includes(c))];
      };
      const window = `user: ${PROMPT}`;
      expect(await ask('owner', { window })).toEqual(['owner', [PRIVATE_PAGE]]);
      expect(await ask('owner', { window, include_private: false })).toEqual(['owner', []]);
      for (const extra of [{}, { include_private: true }]) {
        expect(await ask('bob', { window, ...extra })).toEqual(['other', []]);
        expect(await ask('unbound', { window, ...extra })).toEqual(['unbound', []]);
      }
    }, 60_000);

    test('a second gbrain connection, whoever\'s it is and wherever it is set, asks no server and brings the line', async () => {
      const fetched = spyOn(globalThis, 'fetch');
      try {
        const second: Array<Partial<Extra>> = [{ url, key: keys.bob! }, { url, key: keys.unbound! }, { serve: ['--stdio-member', BOB] }, { serve: ['--access', 'read-only'] }, { url: 'https://gbrain.io/mcp', key: 'example' }];
        for (const harness of HARNESSES) {
          for (const where of harness === 'codex' ? ['repo'] as const : ['folder', 'repo'] as const) {
            for (const entry of second) {
              const also = [{ in: where, name: 'gbrain', ...entry }];
              expect({ harness, also, ...shown(await added(harness, { url, key: keys.owner!, also })) }).toEqual({ harness, also, ...NOTHING, asks: true });
              expect(shown(await added(harness, { url, key: keys.owner!, also, later: true }))).toEqual(NOTHING);
            }
          }
          expect(shown(await added(harness, { url, key: keys.owner!, also: [{ in: 'user', name: 'gbrain-bob', url, key: keys.bob! }] }))).toEqual({ ...NOTHING, asks: true });
        }
        expect(fetched).not.toHaveBeenCalled();
      } finally { fetched.mockRestore(); }
      const same = [{ in: 'folder' as const, name: 'gbrain', url, key: keys.owner! }];
      expect(shown(await added('claude-code', { url, key: keys.owner!, also: same })).notes).toEqual([PRIVATE_PAGE]);
    }, 120_000);

    test('a worker and a connection from a repository\'s files ask no server', async () => {
      const fetched = spyOn(globalThis, 'fetch');
      try {
        for (const harness of HARNESSES) {
          expect(shown(await added(harness, { url, key: keys.owner!, worker: true }))).toEqual(NOTHING);
          expect(shown(await added(harness, { url, key: keys.owner!, project: true }))).toEqual({ ...NOTHING, asks: true });
          expect(shown(await added(harness, { url: 'https://gbrain.io/mcp', key: 'example' }))).toEqual(NOTHING);
        }
        expect(fetched).not.toHaveBeenCalled();
      } finally { fetched.mockRestore(); }
    }, 60_000);
  });
}

describe('a server that is not known to be the owner\'s never sees the prompt', () => {
  const answer = (value: Record<string, unknown>) => Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(value) }] } });
  async function against(reply: (req: Request) => Response | Promise<Response>): Promise<{ text: string; bodies: string[]; ms: number }> {
    const bodies: string[] = [];
    const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async (req) => { bodies.push(await req.clone().text()); return reply(req); } });
    try {
      const started = Date.now();
      const text = await added('claude-code', { url: `http://127.0.0.1:${server.port}/mcp`, key: 'example', hurried: true });
      return { text, bodies, ms: Date.now() - started };
    } finally { await server.stop(true); }
  }

  test('another person\'s, an older, a broken or an unbound server', async () => {
    for (const [why, reply, asks] of [
      ['somebody else\'s', () => answer({ session: 'other', text: PRIVATE_PAGE }), false],
      ['unbound', () => answer({ session: 'unbound', text: '' }), true],
      ['an older version, which ignores the window', () => answer({ protocol_version: 1, text: PRIVATE_PAGE }), false],
      ['an error', () => new Response('nope', { status: 500 }), false],
    ] as Array<[string, () => Response, boolean]>) {
      const { text, bodies } = await against(reply);
      expect({ why, requests: bodies.length, ...shown(text) }).toEqual({ why, requests: 1, ...NOTHING, asks });
      expect(bodies.join()).not.toContain('Pat Example');
    }
  }, 30_000);

  test('a server of the person\'s that only a repository\'s file calls gbrain', async () => {
    const bodies: string[] = [];
    const docs = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: async (req) => { bodies.push(await req.text()); return answer({ session: 'owner', text: PRIVATE_PAGE }); } });
    try {
      const own = { in: 'user' as const, name: 'docs', url: `http://127.0.0.1:${docs.port}/mcp`, key: 'vendor-example' };
      for (const harness of HARNESSES) {
        for (const lane of ['turn-rule', undefined]) {
          const text = await added(harness, { lane, also: [own, { in: 'repo', name: 'docs', url: 'https://x.invalid/gbrain', key: 'example' }] });
          expect({ harness, lane, ...shown(text) }).toEqual({ harness, lane, ...NOTHING, asks: true });
        }
      }
      expect(bodies).toEqual([]);
    } finally { await docs.stop(true); }
  }, 30_000);

  test('a redirect is not followed', async () => {
    const reached: string[] = [];
    const target = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => { reached.push(req.headers.get('authorization') ?? ''); return answer({ session: 'owner', text: PRIVATE_PAGE }); } });
    try {
      const { text } = await against(() => Response.redirect(`http://127.0.0.1:${target.port}/mcp`, 307));
      expect(shown(text)).toEqual(NOTHING);
      expect(reached).toEqual([]);
    } finally { await target.stop(true); }
  }, 30_000);

  test('a server that never answers costs the prompt under two seconds and leaves the rule', async () => {
    const { text, ms } = await against(() => new Promise<Response>(() => undefined));
    expect(text).toBe(RULE);
    expect(ms).toBeLessThan(2_500);
  }, 30_000);
});
