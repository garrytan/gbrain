/**
 * The brain of the owner-only tests (test/imessage-owner-only*.test.ts): an imessage source synced from a synthetic
 * helper, a source flagged `owner_only: true`, an open source with pages, facts, takes and timeline rows derived from
 * them, and a token per kind of caller. `seenBy` returns the owner-only canaries a caller sees on every read path.
 */
import { afterAll, beforeAll, describe } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../../src/core/ai/gateway.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { noGrantFederatedScope } from '../../src/core/source-resolver.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { bindCredential } from '../../src/core/access/members.ts';
import { linkMember } from '../../src/core/access/actor.ts';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import { runIMessageSync } from '../../src/core/imessage/imessage-source.ts';
import { parseIMessageSourceConfig } from '../../src/core/imessage/source-config.ts';
import { imessageHelper } from '../../src/core/apple/helper-client.ts';
import { imessageChatKey, imessagePagePath } from '../../src/core/imessage/render.ts';
import { slugifyPath } from '../../src/core/sync.ts';
import { HELPER_TEST_TOKEN, helperFetch } from './imessage-helper-fixture.ts';
import { options } from './connector-fixture.ts';
import { testBackends } from './test-backends.ts';
import { isolatedPersistencePostgres } from './persistence-postgres.ts';
import { readsUnscopedOnPurpose } from './reads-unscoped.ts';
import { OWNER_ONLY_FLAG, OWNER_ONLY_KINDS, ownerOnlyFactSql, ownerOnlyPageSql, type OwnerOnlyForm } from '../../src/core/access/owner-only.ts';
import { v320 } from '../../src/core/schema-migrations/v320-owner-only-lineage.ts';

const DIMS = 1536;
function vectorFor(text: string): number[] {
  const v = new Array<number>(DIMS).fill(0);
  for (const w of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    let h = 0;
    for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    v[h % DIMS] += 1;
  }
  const n = Math.hypot(...v) || 1;
  return v.map(x => x / n);
}

export const OPEN_SRC = 'own-src';
export const IMSG = 'messages';
export const FLAGGED = 'flagged-src';
export const OWNER = 'owner-example';
const NOW = Date.parse('2026-06-15T12:00:00Z');
const PHRASE = 'harbor ledger planning notes';
const CHAT_CANARY = 'canaryooday';
export const CHAT_SLUG = slugifyPath(imessagePagePath(imessageChatKey('+15555550100'), '2026-06-14'));
/** Owner-only pages, by how they reach an owner-only source. */
export const HIDDEN = {
  chat: { slug: CHAT_SLUG, canary: CHAT_CANARY },
  plain: { slug: 'notes/plain-in-messages', canary: 'canaryooplain' },
  flagged: { slug: 'notes/flagged-plan', canary: 'canaryooflag' },
  derived: { slug: 'notes/derived-from-chat', canary: 'canaryooderived' },
  derived2: { slug: 'notes/derived-twice', canary: 'canaryooderived2' },
  concept: { slug: 'concepts/harbor-chat', canary: 'canaryooconcept' },
} as const;
type Hidden = keyof typeof HIDDEN;
export const OPEN = { slug: 'notes/open-plan', canary: 'canaryooopen' };
const FACT_IN_SOURCE = 'canaryoofact';
export const FACT_DERIVED = 'canaryoofactderived';
export const TIMELINE = 'canaryootimeline';
/** Rows on the open page whose own recorded inputs reach the chat: a meeting-style timeline fan-out and a consolidated take (GST-3032). */
export const TIMELINE_FANNED = 'canaryoofanned';
export const TAKE_DERIVED = 'canaryootake';
export const ALL_CANARIES = [...Object.values(HIDDEN).map(h => h.canary), FACT_IN_SOURCE, FACT_DERIVED, TIMELINE, TIMELINE_FANNED, TAKE_DERIVED];

export const pageText = (title: string, canary: string, fm: readonly string[] = []) =>
  ['---', ...(fm.some(l => l.startsWith('type:')) ? [] : ['type: note']), `title: ${title}`, ...fm, '---', `# ${title}`, '', `Harbor ledger planning notes ${canary} for the roadmap.`].join('\n');

/** Every read path a non-owner might reach an owner-only artifact through. */
function reads(): Array<[string, string, Record<string, unknown>]> {
  return [
    ...Object.entries(HIDDEN).map(([key, h]) => [`get_page ${key}`, 'get_page', { slug: h.slug }] as [string, string, Record<string, unknown>]),
    ['get_timeline', 'get_timeline', { slug: CHAT_SLUG }],
    ['get_page open', 'get_page', { slug: OPEN.slug }],
    ['get_timeline open', 'get_timeline', { slug: OPEN.slug }],
    ['takes_list', 'takes_list', { page_slug: OPEN.slug }],
    ['takes_search', 'takes_search', { query: `Harbor ledger planning notes ${TAKE_DERIVED}` }],
    ['search', 'search', { query: PHRASE, fields: 'full', limit: 50 }],
    ['search keyword', 'search', { query: 'planning notes', match: 'keyword', fields: 'full', limit: 50 }],
    ['query', 'query', { query: PHRASE, expand: false, fields: 'full', limit: 50 }],
    ['recall', 'recall', { query: PHRASE }],
    ['recall question', 'recall', { question: `Harbor ledger planning notes ${FACT_DERIVED}` }],
    ['list_pages', 'list_pages', { limit: 100 }],
    ['delta', 'delta', { since: '2000-01-01T00:00:00Z' }],
  ];
}

export interface OwnerOnlyBrain {
  readonly engine: BrainEngine;
  tokens: Record<string, string>;
  call(who: string, op: string, params: Record<string, unknown>, ch?: { header?: string; actor?: string }): Promise<{ isError: boolean; text: string }>;
  seenBy(who: string, ch?: { header?: string; actor?: string }): Promise<Record<string, string[]>>;
  withoutSchemaVersion<T>(fn: () => Promise<T>): Promise<T>;
  derivedSeenBy(who: string): Promise<string[]>;
}

/** Describes `tests` once per backend, on a brain of its own with the owner-only sources, the rows derived from them and every caller's token. */
export function describeOwnerOnlyBrain(tests: (brain: OwnerOnlyBrain) => void): void {
  for (const kind of testBackends()) {
    describe(`owner-only sources (${kind}, repo-less)`, () => {
      let engine: BrainEngine;
      let close: () => Promise<void>;
      const tokens: Record<string, string> = {};
      const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });

      async function call(who: string, op: string, params: Record<string, unknown>, ch: { header?: string; actor?: string } = {}): Promise<{ isError: boolean; text: string }> {
        const auth = await provider().verifyAccessToken(tokens[who]!) as unknown as AuthInfo;
        const sourceId = auth.sourceId ?? OPEN_SRC;
        const localFederated = await noGrantFederatedScope(engine, auth.hasSourceGrant, sourceId);
        const out = await dispatchToolCall(engine, op, { ...params }, {
          remote: true, transport: 'http', auth, sourceId, takesHoldersAllowList: who === 'owner-client' ? auth.takesHoldersAllowList : auth.takesHoldersAllowList ?? ['world'],
          ...(localFederated ? { localFederatedSourceIds: localFederated } : {}), ...(ch.header ? { onBehalfOf: { header: ch.header } } : {}),
          ...(ch.actor ? { actor: { header: ch.actor } } : {}),
        });
        return { isError: out.isError === true, text: out.content.map(c => c.text).join('\n') };
      }

      /** The owner-only canaries `who` sees on each read path, in every source its grant names. */
      async function seenBy(who: string, ch: { header?: string; actor?: string } = {}): Promise<Record<string, string[]>> {
        const out: Record<string, string[]> = {};
        await Promise.all([OPEN_SRC, IMSG, FLAGGED].map(async sourceId => {
          for (const [label, op, params] of reads()) {
            const { text } = await call(who, op, { ...params, ...(op === 'get_page' || op === 'get_timeline' ? {} : { source_id: sourceId }) }, ch);
            const seen = ALL_CANARIES.filter(c => text.includes(c));
            if (seen.length) out[label] = [...new Set([...(out[label] ?? []), ...seen])].sort();
          }
        }));
        return out;
      }

      beforeAll(async () => {
        configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test' } });
        __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(vectorFor) })) as never);
        if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
        else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        __resetPrivateVisibilityCacheForTests();
        await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [OPEN_SRC]);
        await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"kind":"imessage","federated":true}'::jsonb)`, [IMSG]);
        await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"owner_only":true,"federated":true}'::jsonb)`, [FLAGGED]);

        // The chat day, written by the sync from a synthetic helper.
        const fake = { token: HELPER_TEST_TOKEN, calls: [], chats: [{ threadId: '+15555550100', displayName: 'Alice Example', participants: ['+15555550100'],
          messages: [{ rowid: 1, at: Date.parse('2026-06-14T09:00:00Z'), text: `Harbor ledger planning notes ${CHAT_CANARY} for the roadmap.` }] }] };
        const synced = await runIMessageSync(engine, IMSG, parseIMessageSourceConfig({ kind: 'imessage' }), { ...options, noEmbed: false },
          { helper: imessageHelper({ sourceId: IMSG, port: 47001, token: HELPER_TEST_TOKEN, fetchImpl: helperFetch(fake) }), now: () => NOW });
        if (synced.added !== 1) throw new Error(`fixture sync added ${synced.added}`);
        // A page in the imessage source that is not marked private is owner-only all the same.
        await importFromContent(engine, HIDDEN.plain.slug, pageText('Plain', HIDDEN.plain.canary), { sourceId: IMSG });
        await importFromContent(engine, HIDDEN.flagged.slug, pageText('Flagged', HIDDEN.flagged.canary), { sourceId: FLAGGED });
        await importFromContent(engine, OPEN.slug, pageText('Open', OPEN.canary), { sourceId: OPEN_SRC });
        await importFromContent(engine, HIDDEN.derived.slug, pageText('Derived', HIDDEN.derived.canary), { sourceId: OPEN_SRC });
        await importFromContent(engine, HIDDEN.derived2.slug, pageText('Derived twice', HIDDEN.derived2.canary), { sourceId: OPEN_SRC });
        await importFromContent(engine, HIDDEN.concept.slug, pageText('Harbor chat', HIDDEN.concept.canary, ['type: concept']), { sourceId: OPEN_SRC });
        const id = async (slug: string, sourceId: string) => String((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1 AND source_id=$2', [slug, sourceId]))[0]!.id);
        const chatId = await id(CHAT_SLUG, IMSG);
        const derivedId = await id(HIDDEN.derived.slug, OPEN_SRC);
        await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES
          ('pages', $1, 'pages', $2, $4), ('pages', $3, 'pages', $1, $4)`, [derivedId, chatId, await id(HIDDEN.derived2.slug, OPEN_SRC), OPEN_SRC]);
        await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, link_source) VALUES ($1, $2, 'synthesized_from', 'concept-provenance')`,
          [Number(await id(HIDDEN.concept.slug, OPEN_SRC)), Number(chatId)]);
        await engine.executeRaw(`INSERT INTO timeline_entries (page_id, date, summary) VALUES ($1, '2026-06-14', $2)`, [Number(chatId), `Harbor ledger planning notes ${TIMELINE}`]);
        const [factInSource] = await engine.executeRaw<{ id: number }>(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source) VALUES ($1, $2, $3, 'fact', 'world', 'fixture') RETURNING id`,
          [IMSG, OPEN.slug, `Harbor ledger planning notes ${FACT_IN_SOURCE}`]);
        // Rows on the open page derived from owner-only rows, seeded the way older extractors wrote them: a meeting's
        // timeline row fanned onto an attendee page in another source, and a take consolidated from an owner-only fact.
        const openId = Number(await id(OPEN.slug, OPEN_SRC));
        const [fanned] = await engine.executeRaw<{ id: number }>(`INSERT INTO timeline_entries (page_id, date, summary, source) VALUES ($1, '2026-06-14', $2, 'extract-timeline-from-meetings:fixture') RETURNING id`,
          [openId, `Harbor ledger planning notes ${TIMELINE_FANNED}`]);
        const [take] = await engine.executeRaw<{ id: number }>(`INSERT INTO takes (page_id, row_num, claim, kind, holder) VALUES ($1, 1, $2, 'take', 'world') RETURNING id`,
          [openId, `Harbor ledger planning notes ${TAKE_DERIVED}`]);
        await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES
          ('timeline_entries', $1, 'pages', $2, $4), ('takes', $3, 'facts', $5, $4)`, [String(fanned!.id), chatId, String(take!.id), OPEN_SRC, String(factInSource!.id)]);
        const [fact] = await engine.executeRaw<{ id: number }>(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source) VALUES ($1, $2, $3, 'fact', 'world', 'fixture') RETURNING id`,
          [OPEN_SRC, OPEN.slug, `Harbor ledger planning notes ${FACT_DERIVED}`]);
        await engine.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id) VALUES ('facts', $1, 'pages', $2, $3)`, [String(fact!.id), chatId, OPEN_SRC]);

        for (const member of [OWNER, 'bob-example']) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [member]);
        const grant = [OPEN_SRC, IMSG, FLAGGED];
        const mint = async (name: string, bind: Parameters<typeof bindCredential>[2] | null, scopes = ['read'], sourceGrant = grant) => {
          const minted = await mintLegacyToken(engine, { name, scopes, takesHolders: ['world'], sourceGrant });
          tokens[name] = minted.token;
          if (bind) await bindCredential(engine, { kind: 'token', id: minted.id }, bind);
          else await readsUnscopedOnPurpose(engine, minted.id);
        };
        await mint('owner', { member: OWNER, mayActFor: [`member:${OWNER}`, 'member:bob-example', 'guest'] }, ['read', 'write']);
        await mint('delegate', { member: OWNER });
        // The owner's own OAuth client (client_credentials, no holders list), bound to the owner like a remote agent of theirs.
        const registered = await provider().registerClientManual('owner-agent-example', ['client_credentials'], 'read', [], OPEN_SRC, grant);
        await bindCredential(engine, { kind: 'client', id: registered.clientId }, { member: OWNER });
        tokens['owner-client'] = (await provider().exchangeClientCredentials(registered.clientId, registered.clientSecret!, 'read')).access_token;
        await mint('bob', { member: 'bob-example' }, ['read', 'write']);
        await mint('unbound', null);
        // Writers whose write floor (the grant's first source) is an owner-only source.
        await mint('owner-writes-messages', { member: OWNER }, ['read', 'write'], [IMSG, OPEN_SRC]);
        await mint('bob-writes-messages', { member: 'bob-example' }, ['read', 'write'], [IMSG, OPEN_SRC]);
        await mint('bob-writes-flagged', { member: 'bob-example' }, ['read', 'write'], [FLAGGED, OPEN_SRC]);
        await mint('unbound-writes-messages', null, ['read', 'write'], [IMSG, OPEN_SRC]);
        await mint('attested', { attestActor: 'qm', attestOps: ['get_page', 'list_pages', 'search', 'query', 'recall', 'get_timeline', 'delta'], readsUnscoped: true });
        await linkMember(engine, OWNER, 'qm', 'U0OWNER');
        // Every relaxation a token can carry: private pages and private facts of its granted sources.
        await engine.executeRaw(`UPDATE access_tokens SET private_pages = 'granted_sources', private_facts = 'granted_sources'`);
        await setOwner(engine, OWNER);
      }, 240_000);

      afterAll(async () => {
        __setEmbedTransportForTests(null);
        resetGateway();
        await close?.();
      }, 60_000);

      /** Runs `fn` while the brain's schema version cannot be read (the config row is unparseable), so reads take the closed form. */
      async function withoutSchemaVersion<T>(fn: () => Promise<T>): Promise<T> {
        const [{ v }] = await engine.executeRaw<{ v: string }>(`SELECT value AS v FROM config WHERE key = 'version'`);
        await engine.executeRaw(`UPDATE config SET value = 'unreadable' WHERE key = 'version'`);
        __resetPrivateVisibilityCacheForTests();
        try { return await fn(); } finally {
          await engine.executeRaw(`UPDATE config SET value = $1 WHERE key = 'version'`, [v]);
          __resetPrivateVisibilityCacheForTests();
        }
      }
      /** The derived take and timeline canaries `who` reads on any path. */
      const derivedSeenBy = async (who: string) => { const seen = new Set(Object.values(await seenBy(who)).flat()); return [TIMELINE_FANNED, TAKE_DERIVED].filter(c => seen.has(c)); };

      tests({ get engine() { return engine; }, tokens, call, seenBy, withoutSchemaVersion, derivedSeenBy });
    });
  }
}
