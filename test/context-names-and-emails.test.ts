/**
 * Core memory and `gbrain compile-context` give the user's agent pages as they are written: a name or an email address
 * never holds a page back or changes its text. A key, and a pattern or word the user set, still does.
 *
 * Fails when: a page that holds a name or address is left out or masked; a key or the user's own pattern gets through; or a
 * reader is given text of a page `get_page` does not give him.
 * Real seams: minted tokens through MCP dispatch, the core loader and the compile command, on PGLite and Postgres.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCompileContext } from '../src/commands/compile-context.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { loadCoreBlock } from '../src/core/core-memory.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { noGrantFederatedScope } from '../src/core/source-resolver.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { readsUnscopedOnPurpose } from './helpers/reads-unscoped.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const SRC = 'garden-src';
const OTHER = 'other-src';
const AGENT = 'Winter' + 'mute';
const KEY = `ghp_${'a1B2c3D4e5F6g7H8i9J0'.repeat(2)}`;
const OWN_WORD = 'zinniaplan';
const mail = (key: string) => `${key}-example@example.invalid`;
/** Each names the agent and its own address, once as an always-loaded page (core memory) and once as an ordinary one (a compiled entry). */
const PAGES = {
  open: { source: SRC, fm: [] as string[] },
  flagged: { source: SRC, fm: ['visibility: private'] },
  bobs: { source: SRC, fm: ['readable_by: [bob-example]'] },
  ungranted: { source: OTHER, fm: [] as string[] },
} as const;
type Key = keyof typeof PAGES;
const KEYS = Object.keys(PAGES) as Key[];
const slug = (key: string) => `concepts/${key}-plan`;
const entry = (key: string) => `originals/${key}-plan`;
const text = (title: string, body: string, fm: readonly string[]) => ['---', 'type: note', `title: ${title}`, ...fm, '---', body].join('\n');

for (const kind of testBackends()) describe(`names and addresses in context (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let home: string;
  const tokens: Record<string, string> = {};
  const own = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, HOME: home, AGENT_VOICE_PII_BLOCKLIST: undefined, GBRAIN_SOURCE: undefined }, run);

  async function call(who: string, op: string, params: Record<string, unknown>): Promise<string> {
    const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    const auth = await provider.verifyAccessToken(tokens[who]!) as unknown as AuthInfo;
    const sourceId = auth.sourceId ?? 'default';
    const localFederatedSourceIds = await noGrantFederatedScope(engine, auth.hasSourceGrant, sourceId);
    const out = await dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth, sourceId, takesHoldersAllowList: ['world'],
      ...(localFederatedSourceIds ? { localFederatedSourceIds } : {}) });
    return out.content.map(c => c.text).join('\n');
  }
  async function compile(...flags: string[]): Promise<{ text: string; drops: Array<{ slug: string; family: string }> }> {
    const out: string[] = [];
    const so = spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write);
    const se = spyOn(process.stderr, 'write').mockImplementation((() => true) as typeof process.stderr.write);
    try { expect(await runCompileContext(engine, ['--target', 'claude-code', '--stdout', '--json', '--source', SRC, ...flags], { cwd: home })).toBe(0); } finally { so.mockRestore(); se.mockRestore(); }
    const parsed = JSON.parse(out.join(''));
    return { text: parsed.text, drops: parsed.scan_drops };
  }
  const shown = (given: string) => KEYS.filter(key => given.includes(`${AGENT} writes to ${mail(key)}`));

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'context-names-'));
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
    __resetPrivateVisibilityCacheForTests();
    await engine.setConfig('memory.core.enabled', 'true');
    for (const id of [SRC, OTHER]) await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [id]);
    const save = async (key: string, body: string, fm: readonly string[], sourceId: string) => {
      await importFromContent(engine, slug(key), text(`${key} core`, body, ['always_load: true', ...fm]), { sourceId, noEmbed: true });
      await importFromContent(engine, entry(key), text(`${key} entry`, body, fm), { sourceId, noEmbed: true });
    };
    for (const key of KEYS) await save(key, `${AGENT} writes to ${mail(key)} about the beds.`, PAGES[key].fm, PAGES[key].source);
    await save('key', `Deploy key ${KEY}`, [], SRC);
    await save('own', `The ${OWN_WORD} stays here.`, [], SRC);
    for (const id of ['owner-example', 'bob-example']) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
    for (const [name, member] of [['owner', 'owner-example'], ['bob', 'bob-example'], ['unbound', undefined]] as const) {
      const minted = await mintLegacyToken(engine, { name, scopes: ['read'], takesHolders: ['world'], sourceGrant: [SRC] });
      tokens[name] = minted.token;
      if (member) await bindCredential(engine, { kind: 'token', id: minted.id }, { member }); else await readsUnscopedOnPurpose(engine, minted.id);
    }
    await setOwner(engine, 'owner-example');
  }, 240_000);
  afterAll(async () => { await close?.(); rmSync(home, { recursive: true, force: true }); }, 60_000);

  test('each reader gets the pages he may read, with names and addresses, and nothing get_page does not give him', () => own(async () => {
    const got: Record<string, Key[]> = {};
    for (const who of ['owner', 'bob', 'unbound']) {
      const pack = await call(who, 'context_pack', {});
      got[who] = shown(pack);
      for (const key of got[who]) expect(await call(who, 'get_page', { slug: slug(key), source_id: PAGES[key].source })).toContain(mail(key));
      for (const key of KEYS.filter(k => !got[who]!.includes(k))) expect([who, key, pack.includes(mail(key))]).toEqual([who, key, false]);
      expect(pack).not.toContain(KEY);
    }
    expect(got).toEqual({ owner: ['open', 'flagged'], bob: ['open', 'bobs'], unbound: ['open'] });
    const session = await loadCoreBlock(engine, { sessionSourceId: SRC, excludePrivate: true });
    expect(shown(session.text)).toEqual(['open']);
    expect(session.text).not.toContain('redacted email');
    expect(session.text).toContain(`[core page ${SRC}:${slug('key')} withheld: secret:`);
  }), 120_000);

  test('compile-context keeps them too, and still gives no private page and no key', () => own(async () => {
    const entries = await compile();
    expect(shown(entries.text)).toEqual(['open']);
    expect(entries.drops).toEqual([]);
    expect(entries.text).toContain('Deploy key <REDACTED:');
    const withCore = await compile('--include-core');
    expect(shown(withCore.text)).toEqual(['open']);
    expect(withCore.text.split(mail('open'))).toHaveLength(3);
    for (const given of [entries.text, withCore.text]) expect(given).not.toContain(KEY);
  }), 60_000);

  test('text that only looks like an address, and a password typed beside one, stays out', () => own(async () => {
    const note = (name: string, body: string, fm: string[] = []) => importFromContent(engine, `originals/${name}`, text(name, body, fm), { sourceId: SRC, noEmbed: true });
    await note('mail', 'The mail server is smtp://sam:hunter2-tulip@mail.example.invalid:587\nunzip -Phunter2-leek@mail.example.invalid a.zip\nTry hunter2-leek@mail.example.invalid again.', ['always_load: true']);
    await note('shop', 'The shop account is sam-example@example.invalid with password Tulip2026');
    await note('table', '| sam-example@example.invalid | Tulip2027 |');
    await note('team', 'Sam (sam-example@example.invalid) handles password resets, GBRA-12 and the Q3-2026 plan.');
    const names = ['originals/mail', 'originals/shop', 'originals/table'];
    try {
      const { text: compiled, drops } = await compile('--include-core');
      expect(drops.map(d => d.slug).sort()).toEqual(names.slice(1));
      expect(compiled).toContain('Sam (sam-example@example.invalid) handles');
      const { text: core } = await loadCoreBlock(engine, { sessionSourceId: SRC, excludePrivate: true });
      expect(core).toContain('smtp://sam:[redacted email]:587');
      expect(core).toContain('Try [redacted email] again.');
      for (const given of [compiled, core]) for (const word of ['hunter2', 'Tulip202']) expect(given).not.toContain(word);
    } finally { for (const name of [...names, 'originals/team']) await engine.deletePage(name, { sourceId: SRC }); }
  }), 60_000);

  test("a pattern of the user's own that matches part of an address hides the whole address", () => own(async () => {
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    const patterns = join(home, '.gbrain', 'harvest-private-patterns.txt');
    await importFromContent(engine, 'concepts/two-plan', text('two', 'Ask sam.rivera@acme-example.invalid or rivera@acme-example.invalid.', ['always_load: true']), { sourceId: SRC, noEmbed: true });
    try {
      writeFileSync(patterns, '\\w+@acme-example\\.invalid\n');
      const { text: core } = await loadCoreBlock(engine, { sessionSourceId: SRC, excludePrivate: true });
      expect(core).toContain('Ask [redacted email] or [redacted email].');
    } finally { rmSync(patterns); await engine.deletePage('concepts/two-plan', { sourceId: SRC }); }
  }), 60_000);

  test("the user's own patterns still hold a page back, also one for an address", () => own(async () => {
    mkdirSync(join(home, '.gbrain'), { recursive: true });
    const patterns = join(home, '.gbrain', 'harvest-private-patterns.txt');
    try {
      writeFileSync(patterns, `${OWN_WORD}\nopen-example@example\\.invalid\n`);
      const { text: compiled, drops } = await compile('--include-core');
      expect(drops.map(d => d.slug).sort()).toEqual([entry('open'), entry('own')].sort());
      const { text: core } = await loadCoreBlock(engine, { sessionSourceId: SRC, excludePrivate: true });
      expect(core).toContain('writes to [redacted email] about');
      expect(core).toContain(`${slug('own')} withheld: pattern-file`);
      for (const given of [compiled, core]) { expect(given).not.toContain(OWN_WORD); expect(given).not.toContain(mail('open')); }
    } finally { rmSync(patterns); }
  }), 60_000);
});
