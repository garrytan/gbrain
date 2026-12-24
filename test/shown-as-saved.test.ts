/**
 * What search, recall and page reads show of a credential in people's own text.
 *
 * Protects: by default every read shows the text as it was saved, to everyone who can read it; `secrets.on_write redact`
 * (or block, or a value nobody knows) hides it in what's shown, on the next read; and the setting changes only that.
 * A token without a source, without its private pages or not named as a reader gets the same rows either way and never one it couldn't
 * read before. GBrain's own errors and warnings stay scanned by default, because they can hold a key GBrain uses.
 * Fails when: a read hides or cuts saved text by default, keeps hiding or showing it after a switch, or returns other
 * rows under one setting than under the other.
 * Every credential is made up and built at run time.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addGroup, addMember, bindCredential } from '../src/core/access/members.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { loadSensitivityConfig, scanSensitive } from '../src/core/context/sensitivity-scan.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { redactQueryForDiagnostics, redactRetrievalOutput } from '../src/core/search/output-redaction.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { withOnWrite } from './helpers/on-write.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const TEAM = 'shown-team';
const ALICE = 'shown-alice';
const key = (tail: string) => ['AKIA', tail].join('');
const TEAM_KEY = key('ABCDEFGHIJKLMNOP');
const ALICE_KEY = key('QRSTUVWXYZABCDEF');
const PRIVATE_KEY = key('GHIJKLMNOPQRSTUV');
const READERS_KEY = key('WXYZABCDEFGHIJKL');
const KEYS = [TEAM_KEY, ALICE_KEY, PRIVATE_KEY, READERS_KEY];
const ROOM = 'group:team-a';
const PASSWORD = ['Gx7', 'tangerine', '4401', 'orchard'].join('');

const page = (who: string, value: string, extra = '') => `---\ntype: note\ntitle: Quarry deploy ${who} ${value}\n${extra}---\n# Quarry deploy ${who}\n\nThe quarry deploy uses ${value} and DB_PASSWORD="${PASSWORD}" for ${who}.`;
const person = (value: string, extra = '') => `---\ntype: person\ntitle: Carol Example\n${extra}---\n# Carol Example\n\nCarol Example keeps the quarry deploy login ${value}.`;

/** Each read, with the arguments that reach the pages; `own` ones already returned stored text before. */
const READS: Array<[string, Record<string, unknown>, 'own'?]> = [
  ['search', { query: 'quarry deploy', fields: 'full' }],
  ['search', { query: 'quarry deploy', match: 'keyword', fields: 'full' }],
  ['query', { query: 'quarry deploy', expand: false, fields: 'full' }],
  ['search_exact', { phrase: 'quarry deploy' }],
  ['recall', { query: 'quarry deploy' }],
  ['entity', { name: 'Carol Example' }],
  ['entity', { names: ['Carol Example'] }],
  ['context_pack', { entities: ['people/carol-example'], counterparty: 'people/carol-example' }],
  ['list_pages', { slug_prefix: 'notes/' }],
  ['get_timeline', { slug: 'notes/deploy' }],
  ['get_backlinks', { slug: 'people/carol-example' }],
  ['get_links', { slug: 'notes/deploy' }],
  ['get_page', { slug: 'notes/deploy' }, 'own'],
  ['get_chunks', { slug: 'notes/deploy' }, 'own'],
];

const BLOCK = '\n\u0000\n';
/** Which rows an answer holds: every slug, source and row id in it, and whether the room may see it, in order, with no text. */
function rows(text: string): string[] {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v)) {
      if (/^(?:slug|source_id|page_id|id|chunk_id|fact_id|from_slug|to_slug|readable)$/.test(k) && typeof x !== 'object') out.push(`${k}=${x}`);
      else walk(x);
    }
  };
  // Every content block is one JSON line; a notice block behind the answer isn't JSON and names no rows.
  for (const block of text.split(BLOCK)) { try { walk(JSON.parse(block)); } catch { /* a notice */ } }
  return out;
}

for (const kind of testBackends()) {
  describe(`shown as saved (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const tokens: Record<string, string> = {};
    const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });

    async function call(who: 'local' | 'alice' | 'alice in a room' | 'guest', op: string, args: Record<string, unknown>): Promise<string> {
      const auth = who === 'local' ? undefined : await provider().verifyAccessToken(tokens[who.split(' ')[0]!]!) as unknown as AuthInfo;
      const out = await dispatchToolCall(engine, op, { ...args }, (auth
        ? { remote: true, transport: 'http', auth, sourceId: auth.sourceId ?? 'default', takesHoldersAllowList: ['world'], ...(who === 'alice in a room' ? { room: { header: ROOM } } : {}) }
        : { remote: false, sourceId: ALICE }) as never);
      const text = out.content.map(c => c.text).join(BLOCK);
      expect({ who, op, isError: out.isError === true, text: out.isError ? text : '' }).toEqual({ who, op, isError: false, text: '' });
      return text;
    }

    beforeAll(async () => {
      configureGateway({ env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      for (const [source, value] of [[TEAM, TEAM_KEY], [ALICE, ALICE_KEY]] as const) {
        await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [source]);
        await importFromContent(engine, 'notes/deploy', page(source, value), { sourceId: source, noEmbed: true });
        await importFromContent(engine, 'people/carol-example', person(value), { sourceId: source, noEmbed: true });
        await engine.addLink('notes/deploy', 'people/carol-example', `login ${value}`, 'mentions', 'manual', undefined, undefined, { fromSourceId: source, toSourceId: source });
        await engine.addTimelineEntry('notes/deploy', { date: '2026-09-01', summary: `Quarry deploy key ${value}` }, { sourceId: source });
        await engine.insertFact({ fact: `The quarry deploy key is ${value}`, kind: 'fact', entity_slug: 'people/carol-example', source: 'test', visibility: 'world' }, { source_id: source });
      }
      await importFromContent(engine, 'notes/deploy-private', page('private', PRIVATE_KEY, 'visibility: private\n'), { sourceId: ALICE, noEmbed: true });
      await engine.insertFact({ fact: `The private quarry deploy key is ${PRIVATE_KEY}`, kind: 'fact', entity_slug: 'people/carol-example', source: 'test', visibility: 'private' }, { source_id: ALICE });
      // A page in the guest's own source that names its readers, and a room the owner of the other token answers into.
      for (const member of ['alice-example', 'bob-example']) await addMember(engine, member);
      await addGroup(engine, 'team-a', ['bob-example']);
      await importFromContent(engine, 'notes/deploy-readers', page('readers', READERS_KEY, 'readable_by: [alice-example]\n'), { sourceId: TEAM, noEmbed: true });
      for (const [name, member, grant] of [['alice', 'alice-example', [ALICE, TEAM]], ['guest', 'bob-example', [TEAM]]] as const) {
        const minted = await mintLegacyToken(engine, { name, scopes: ['read'], takesHolders: ['world'], sourceGrant: [...grant] });
        await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
        tokens[name] = minted.token;
      }
    }, 240_000);
    afterAll(async () => { resetGateway(); await close?.(); }, 60_000);

    for (const [op, args, how] of READS) {
      test(`${op} ${JSON.stringify(args)}: shown as saved, hidden with the setting on, the same rows for everyone`, async () => {
        for (const [who, mine] of [['guest', TEAM_KEY], ['alice', ALICE_KEY], ['alice in a room', ALICE_KEY], ['local', ALICE_KEY]] as const) {
          const shown = await withOnWrite(undefined, () => call(who, op, args));
          const hidden = await withOnWrite('redact', () => call(who, op, args));
          const again = await withOnWrite(undefined, () => call(who, op, args));
          expect({ who, shown: shown.includes(mine), marked: shown.includes('<REDACTED') }).toEqual({ who, shown: true, marked: false });
          expect({ who, again: again.includes(mine) }).toEqual({ who, again: true });
          if (how !== 'own' && who !== 'local') for (const k of KEYS) expect({ who, k: hidden.includes(k) }).toEqual({ who, k: false });
          expect({ who, rows: rows(shown) }).toEqual({ who, rows: rows(hidden) });
          expect(rows(shown).length).toBeGreaterThan(0);
          // What this caller can't read never shows up, whatever the setting is.
          for (const text of [shown, hidden, again]) {
            if (who !== 'local') expect({ who, private: text.includes(PRIVATE_KEY) || text.includes('deploy-private') }).toEqual({ who, private: false });
            if (who === 'guest') expect({ alice: [ALICE_KEY, ALICE, READERS_KEY, 'deploy-readers'].some(k => text.includes(k)) }).toEqual({ alice: false });
          }
        }
      }, 120_000);
    }

    test('a page a guest cannot read stays not found, and nothing of it is in the answer', async () => {
      for (const mode of [undefined, 'redact']) {
        const auth = await provider().verifyAccessToken(tokens.guest!) as unknown as AuthInfo;
        for (const [op, args] of [['get_page', { slug: 'notes/deploy-private' }], ['get_page', { slug: 'notes/deploy', source_id: ALICE }], ['get_page', { slug: 'notes/deploy-readers' }], ['search', { query: 'quarry deploy', source_id: ALICE }]] as const) {
          const out = await withOnWrite(mode, () => dispatchToolCall(engine, op, { ...args }, { remote: true, transport: 'http', auth, sourceId: TEAM, takesHoldersAllowList: ['world'] } as never));
          const text = out.content.map(c => c.text).join('\n');
          expect({ op, args, isError: out.isError === true, seen: [ALICE_KEY, PRIVATE_KEY, READERS_KEY].some(k => text.includes(k)) }).toEqual({ op, args, isError: true, seen: false });
        }
      }
    }, 120_000);

    test('the local CLI is asked with a password in the query and still learns which words matched', async () => {
      const text = await withOnWrite(undefined, () => call('local', 'search', { query: `quarry ${ALICE_KEY}`, match: 'keyword', fields: 'full' }));
      expect(text).toContain(ALICE_KEY);
    }, 60_000);
  });
}

describe('the shared response copy', () => {
  const row = { slug: 'notes/a', chunk_text: `use ${TEAM_KEY}`, frontmatter: { error: `the page says ${TEAM_KEY}` } };
  const meta = { warnings: [`provider said ${TEAM_KEY}`], error_text: `failed with ${TEAM_KEY}`, nested: { last_error: { message: TEAM_KEY } }, answer: `use ${TEAM_KEY}` };

  test('by default people\'s text comes back as saved and whole, while GBrain\'s own errors and warnings stay scanned', async () => {
    const long = `${'x'.repeat(70_000)} ${TEAM_KEY}`;
    const out = await withOnWrite(undefined, () => redactRetrievalOutput([{ ...row, body: long }], meta));
    expect(out.results).toEqual([{ ...row, body: long }]);
    expect(out.meta.answer).toBe(meta.answer);
    expect(JSON.stringify([out.meta.warnings, out.meta.error_text, out.meta.nested])).not.toContain(TEAM_KEY);
  });

  test('an ordinary link that looks like a provider key comes back whole (#13744)', async () => {
    const link = `https://example.com/reports/pa-${'quarterly-review-of-everything'}`;
    expect(await withOnWrite(undefined, () => redactRetrievalOutput([{ chunk_text: link }], {}).results[0]!.chunk_text)).toBe(link);
    expect(await withOnWrite('redact', () => redactRetrievalOutput([{ chunk_text: link }], {}).results[0]!.chunk_text)).toContain('<REDACTED:voyage>');
  });

  for (const mode of ['redact', 'block', 'sometimes']) {
    test(`secrets.on_write ${mode} hides credentials in every field, and in the query a search explains`, async () => {
      await withOnWrite(mode, () => {
        expect(JSON.stringify(redactRetrievalOutput([row], meta))).not.toContain(TEAM_KEY);
        expect(redactQueryForDiagnostics(`quarry ${TEAM_KEY}`)).toBe('');
      });
      await withOnWrite(undefined, () => expect(redactQueryForDiagnostics(`quarry ${TEAM_KEY}`)).toBe(`quarry ${TEAM_KEY}`));
    });
  }

  test('compiled context and core pages leave a page out only for the operator\'s own patterns, unless the setting is on', async () => {
    const families = (text: string) => scanSensitive(text, loadSensitivityConfig({ blocklist: 'FORBIDDEN_WORD' })).map(f => f.family);
    const text = `use ${TEAM_KEY}, mail alice@example.com`;
    await withOnWrite(undefined, () => {
      expect(families(text)).toEqual([]);
      expect(families('BLUEFALCON-7 and FORBIDDEN_WORD')).toEqual(['blocklist', 'pattern-file']);
    }, ['BLUEFALCON-[0-9]+']);
    await withOnWrite('redact', () => expect(families(text)).toContain('pii:email'));
    await withOnWrite('redact', () => expect(families(text).some(f => f.startsWith('secret:'))).toBe(true));
  });
});
