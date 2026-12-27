/**
 * GST-359 C2: member facts and member-scoped reads.
 *
 * 1. Protects: a fact a member saves remotely (as an attested actor or through a credential bound to the member)
 *    lands on that member's own page, memory/members/<member> (readable_by the member alone, created by the first
 *    fact, the entity kept as metadata), as a private row. Only that member reads it back: recall, hot memory and
 *    delta admit it for its owner, and no other member, the bare attest client or an unbound credential reads it by
 *    any path, the operator hatch included. Caches and session state keyed on the caller (hot memory, the delta
 *    cursor, write receipts) never cross from one person to another behind one credential and one session id.
 *    Dedup never merges two members' facts. A fence rebuild, relink and consolidation keep the fact on its page.
 * 2. Fails when: a member fact lands on the entity page or as a world row, another member or the bare client reads
 *    it, a hot-memory payload, delta cursor or receipt warmed by Alice is served to Bob, Bob's identical fact
 *    deduplicates into Alice's, a re-import widens the row, or consolidation writes it as a take on the entity page.
 * 3. Existing coverage: test/access-qm-actor.test.ts (C1) pins the actor itself; test/member-read-access.test.ts
 *    the page matrix. The all-ops sweep is test/access-member-sweep.test.ts.
 * 4. Real seams: OAuth clients issued tokens by the provider's client-credentials grant, verified by the provider,
 *    dispatched through MCP dispatch on a repo-less brain; remember goes through the persistence coordinator;
 *    embeddings stubbed.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { dispatchToolCall, type ToolResult } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { __resetHotMemoryCacheForTests, getBrainHotMemoryMeta } from '../src/core/facts/meta-hook.ts';
import { withTrustPromotion } from '../src/core/persistence/context.ts';
import { addGroup, addMember, bindCredential } from '../src/core/access/members.ts';
import { linkMember } from '../src/core/access/actor.ts';
import { memberPageSlug } from '../src/core/access/member-facts.ts';
import { decideSingleFact, type SingleFactIntent } from '../src/core/facts/single-prepare.ts';
import { prepareMemoryMutation } from '../src/core/persistence/memory-prepare.ts';
import { runFactsRelink } from '../src/core/facts/relink.ts';
import { runPhaseConsolidate } from '../src/core/cycle/phases/consolidate.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { lintContent } from '../src/commands/lint.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';
import { readingEveryName, untimed } from './helpers/card-every-name.ts';
import { readsUnscopedOnPurpose } from './helpers/reads-unscoped.ts';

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

const SRC = 'qm-members';
const ALICE_ID = 'U0ALICE';
const BOB_ID = 'bob-example@acme.test';
const ACME = 'companies/acme-example';
const CANARY = { alice: 'canaryfactalice', bob: 'canaryfactbob' } as const;
const ATTEST_OPS = ['cancel_write_request', 'context_pack', 'delta', 'get_page', 'get_write_request', 'list_write_requests', 'recall', 'remember', 'search', 'whoami'];

for (const kind of testBackends()) {
  describe('member facts and member-scoped reads (' + kind + ', repo-less)', () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const provider = () => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    const tokens: Record<string, string> = {};
    const verify = async (bearer: string) => await provider().verifyAccessToken(bearer) as unknown as AuthInfo;

    type Who = { token: string; actor?: string };
    const who = {
      alice: (): Who => ({ token: 'qm', actor: ALICE_ID }),
      bob: (): Who => ({ token: 'qm', actor: BOB_ID }),
      bobToken: (): Who => ({ token: 'bob' }),
      bare: (): Who => ({ token: 'qm' }),
      unbound: (): Who => ({ token: 'plain' }),
    };
    async function call(as: Who, op: string, params: Record<string, unknown>, extra: { sessionId?: string } = {}) {
      const out: ToolResult = await dispatchToolCall(engine, op, { ...params }, {
        remote: true, transport: 'http', auth: await verify(tokens[as.token]!), sourceId: SRC, takesHoldersAllowList: ['world'],
        ...(as.actor !== undefined ? { actor: { header: as.actor } } : {}),
        ...(extra.sessionId ? { sessionId: extra.sessionId } : {}),
        metaHook: (name, ctx) => getBrainHotMemoryMeta(name, ctx),
        includeMeta: true,
      });
      const text = out.content.map(c => c.text).join('\n');
      let json: Record<string, any> = {};
      try { json = JSON.parse(out.content[0]?.text ?? ''); } catch { /* prose */ }
      const stripTermEvidence = (res: ToolResult): Record<string, unknown> => {
        const copy: Record<string, unknown> = { ...(res as unknown as Record<string, unknown>) };
        if (copy._meta && typeof copy._meta === 'object') {
          const metaCopy = { ...(copy._meta as Record<string, unknown>) };
          if (metaCopy.retrieval && typeof metaCopy.retrieval === 'object') {
            const retCopy = { ...(metaCopy.retrieval as Record<string, unknown>) };
            delete retCopy.term_evidence;
            metaCopy.retrieval = retCopy;
          }
          copy._meta = metaCopy;
        }
        return copy;
      };
      return {
        isError: out.isError === true,
        text,
        json,
        meta: out._meta,
        raw: JSON.stringify(out),
        all: text + JSON.stringify(out._meta ?? {}) + JSON.stringify(out.structuredContent ?? {}),
        allWithoutTermEvidence: JSON.stringify(stripTermEvidence(out)),
      };
    }
    const remember = (as: Who, fact: string, extra: Record<string, unknown> = {}) => call(as, 'remember', { fact, provenance: 'qm test', ...extra });

    beforeAll(async () => {
      configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test' } });
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(vectorFor) })) as never);
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      __resetHotMemoryCacheForTests();
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SRC]);
      for (const id of ['alice-example', 'bob-example']) await addMember(engine, id);
      await importFromContent(engine, ACME, '---\ntype: company\ntitle: Acme Example\n---\n# Acme Example\n\nAcme example builds harbor ledgers.', { sourceId: SRC });
      const register = async (name: string) => {
        const c = await provider().registerClientManual('c2-' + name + '-' + randomUUID().slice(0, 8), ['client_credentials'], 'read write', [], SRC);
        return { id: c.clientId, secret: c.clientSecret ?? '' };
      };
      const qm = await register('qm');
      await bindCredential(engine, { kind: 'client', id: qm.id }, { attestActor: 'qm', attestOps: ATTEST_OPS });
      const bob = await register('bob');
      await bindCredential(engine, { kind: 'client', id: bob.id }, { member: 'bob-example' });
      const plain = await register('plain');
      for (const c of [qm, plain]) await readsUnscopedOnPurpose(engine, c.id, 'client');
      for (const [name, c] of [['qm', qm], ['bob', bob], ['plain', plain]] as const) tokens[name] = (await provider().exchangeClientCredentials(c.id, c.secret)).access_token;
      await linkMember(engine, 'alice-example', 'qm', ALICE_ID);
      await linkMember(engine, 'bob-example', 'qm', BOB_ID);
    }, 120_000);

    afterAll(async () => { __setEmbedTransportForTests(null); resetGateway(); await close?.(); });

    test('an attested member fact lands private on the member page, created by it, with the entity kept as metadata', async () => {
      const out = await remember(who.alice(), 'Alice prefers oolong for harbor reviews ' + CANARY.alice, { entity: ACME });
      expect(out.isError).toBe(false);
      expect(out.json.status).toBe('inserted');
      const [row] = await engine.executeRaw<Record<string, unknown>>('SELECT visibility, source_markdown_slug, entity_slug, row_num FROM facts WHERE fact LIKE $1', ['%' + CANARY.alice + '%']);
      expect(row).toMatchObject({ visibility: 'private', source_markdown_slug: 'memory/members/alice-example', entity_slug: ACME });
      const [pageRow] = await engine.executeRaw<{ page_readers: string[]; compiled_truth: string }>('SELECT page_readers, compiled_truth FROM pages WHERE source_id = $1 AND slug = $2', [SRC, 'memory/members/alice-example']);
      expect(pageRow!.page_readers).toEqual(['member:alice-example']);
      expect(pageRow!.compiled_truth).toContain(CANARY.alice);
      // #9945: the page the first fact creates carries its capture time, so a content lint finds temporal provenance.
      const created = await engine.readPageSnapshot('memory/members/alice-example', { sourceId: SRC });
      expect(lintContent(serializePageToMarkdown(created!.page, created!.tags), 'memory/members/alice-example.md').map(i => i.rule)).not.toContain('missing-created');
      expect(Date.now() - Date.parse(String(created!.page.frontmatter.captured_at))).toBeLessThan(600_000);
      const acme = await engine.executeRaw<{ compiled_truth: string }>('SELECT compiled_truth FROM pages WHERE source_id = $1 AND slug = $2', [SRC, ACME]);
      expect(acme[0]!.compiled_truth).not.toContain(CANARY.alice);
    }, 60_000);

    test('a member-bound credential writes to its own member page too', async () => {
      const out = await remember(who.bobToken(), 'Bob keeps the harbor keys ' + CANARY.bob, { entity: ACME });
      expect(out.isError).toBe(false);
      const [row] = await engine.executeRaw<Record<string, unknown>>('SELECT visibility, source_markdown_slug FROM facts WHERE fact LIKE $1', ['%' + CANARY.bob + '%']);
      expect(row).toMatchObject({ visibility: 'private', source_markdown_slug: 'memory/members/bob-example' });
    }, 60_000);

    test('an entity with no world fact: its card lists the member\'s own saved fact and nobody else\'s, as reading every name does', async () => {
      const [world] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM facts WHERE entity_slug = $1 AND visibility = 'world'", [ACME]);
      expect(world!.n).toBe(0);
      for (const [name, own] of [['alice', 'alice'], ['bobToken', 'bob'], ['bob', 'bob'], ['bare', null], ['unbound', null]] as const) {
        for (const [op, params] of [['entity', { name: ACME }], ['context_pack', { entities: [ACME] }]] as const) {
          if (op === 'entity' && !['bobToken', 'unbound'].includes(name)) continue;
          const read = () => call(who[name](), op, params);
          const out = await read();
          expect({ name, op, isError: out.isError, alice: out.text.includes(CANARY.alice), bob: out.text.includes(CANARY.bob) })
            .toEqual({ name, op, isError: false, alice: own === 'alice', bob: own === 'bob' });
          expect(untimed(out.text)).toBe(untimed((await readingEveryName(engine, read)).text));
        }
      }
    }, 60_000);

    test('each member recalls only its own facts; the bare client and an unbound credential recall neither', async () => {
      const mine = await call(who.alice(), 'recall', { query: 'harbor' });
      expect(mine.all).toContain(CANARY.alice);
      expect(mine.all).not.toContain(CANARY.bob);
      const bobs = await call(who.bobToken(), 'recall', { query: 'harbor' });
      expect(bobs.all).toContain(CANARY.bob);
      expect(bobs.all).not.toContain(CANARY.alice);
      for (const as of [who.bob(), who.bare(), who.unbound()]) {
        for (const params of [{ query: 'harbor' }, { entity: ACME }, { since: '2000-01-01' }]) {
          const out = await call(as, 'recall', params);
          expect(out.all).not.toContain(CANARY.alice);
        }
      }
    }, 60_000);

    test('a member forget gives one fixed answer for a claim saved elsewhere', async () => {
      const page = 'memory/members/bob-example';
      await importFromContent(engine, 'notes/board-example', '---\ntype: note\nvisibility: private\n---\n# Board\n', { sourceId: SRC });
      const forget = async (id: number) => {
        const out = await call(who.bobToken(), 'forget', { id: String(id) });
        return { isError: out.isError, text: out.text.replaceAll(`#${id}`, '#ID') };
      };
      const answers: string[] = [];
      for (const [where, source, context] of [['notes/board-example', 'owner', null], [page, 'mcp:put_page', 'notes/board-example']] as const) {
        for (const confirmed of [true, false]) {
          const claim = `Bob chairs the harbor board (${where}, ${confirmed})`;
          const saved = await remember(who.bobToken(), claim);
          expect(saved.isError).toBe(false);
          const own = Number(saved.json.id);
          const [hidden] = await engine.executeRaw<{ id: number }>(`INSERT INTO facts (source_id, fact, kind, visibility, source, context, entity_slug, source_markdown_slug)
            VALUES ($1, $2, 'fact', 'private', $3, $4, $5, $6) RETURNING id`, [SRC, claim, source, context, page, where]);
          if (confirmed) await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw("UPDATE facts SET trust_tier = 'user_confirmed' WHERE id = $1", [hidden!.id])));
          const out = await forget(own);
          expect(out.isError).toBe(true);
          expect(out.text).toContain('claim_linked');
          answers.push(out.text.replaceAll(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'UUID'));
          const rows = await engine.executeRaw<{ expired_at: unknown }>('SELECT expired_at FROM facts WHERE id = ANY($1::bigint[])', [[own, hidden!.id]]);
          expect(rows.map(r => r.expired_at)).toEqual([null, null]);
          await engine.expireFactsByIds(SRC, [Number(hidden!.id)]);
          expect((await forget(own)).isError).toBe(false);
        }
      }
      expect(new Set(answers).size).toBe(1);
    }, 120_000);

    test('a member fact is read only while its member page itself is readable: a page an operator marked private hides its facts too', async () => {
      const page = 'memory/members/alice-example';
      expect((await call(who.alice(), 'recall', { query: 'harbor' })).all).toContain(CANARY.alice);
      for (const marker of [{ visibility: 'private' }, { derived_from: 'notes/private-origin-example' }]) {
        if ('derived_from' in marker) await importFromContent(engine, 'notes/private-origin-example', '---\ntype: note\nvisibility: private\n---\n# Private origin\n', { sourceId: SRC });
        await engine.executeRaw('UPDATE pages SET frontmatter = frontmatter || jsonb_build_object($3::text, $4::text) WHERE source_id = $1 AND slug = $2', [SRC, page, ...Object.entries(marker)[0]!]);
        try {
          __resetPrivateVisibilityCacheForTests();
          __resetHotMemoryCacheForTests();
          expect((await call(who.alice(), 'get_page', { slug: page })).all).not.toContain(CANARY.alice);
          for (const params of [{ query: 'harbor' }, { entity: ACME }, { since: '2000-01-01' }]) {
            expect((await call(who.alice(), 'recall', params)).all).not.toContain(CANARY.alice);
          }
          expect((await call(who.alice(), 'context_pack', { query: 'harbor oolong', entities: [ACME] })).all).not.toContain(CANARY.alice);
          const [bobFact] = await engine.executeRaw<{ id: number | string }>('SELECT id FROM facts WHERE fact LIKE $1 AND expired_at IS NULL', ['%' + CANARY.bob + '%']);
          const bobPage = 'memory/members/bob-example';
          await engine.executeRaw('UPDATE pages SET frontmatter = frontmatter || jsonb_build_object($3::text, $4::text) WHERE source_id = $1 AND slug = $2', [SRC, bobPage, ...Object.entries(marker)[0]!]);
          try {
            const forgot = await call(who.bobToken(), 'forget_fact', { id: Number(bobFact!.id) });
            expect({ isError: forgot.isError, code: forgot.json.code }).toEqual({ isError: true, code: 'fact_not_found' });
            const [still] = await engine.executeRaw<{ expired_at: unknown }>('SELECT expired_at FROM facts WHERE id = $1', [bobFact!.id]);
            expect(still!.expired_at).toBeNull();
          } finally {
            await engine.executeRaw('UPDATE pages SET frontmatter = frontmatter - $3::text WHERE source_id = $1 AND slug = $2', [SRC, bobPage, Object.keys(marker)[0]]);
          }
        } finally {
          await engine.executeRaw('UPDATE pages SET frontmatter = frontmatter - $3::text WHERE source_id = $1 AND slug = $2', [SRC, page, Object.keys(marker)[0]]);
          __resetPrivateVisibilityCacheForTests();
          __resetHotMemoryCacheForTests();
        }
      }
      expect((await call(who.alice(), 'recall', { query: 'harbor' })).all).toContain(CANARY.alice);
    }, 120_000);

    test('another member never reads the fact through the member page, the entity page, search or context_pack', async () => {
      for (const as of [who.bob(), who.bobToken(), who.bare(), who.unbound()]) {
        for (const [op, params] of [['get_page', { slug: 'memory/members/alice-example' }], ['get_page', { slug: ACME }], ['search', { query: CANARY.alice }],
          ['search', { query: 'oolong harbor' }], ['context_pack', { query: 'harbor oolong', entities: [ACME] }], ['whoami', {}]] as const) {
          const out = await call(as, op, params as Record<string, unknown>);
          if (op === 'search' && params.query === CANARY.alice) {
            expect(out.allWithoutTermEvidence).not.toContain(CANARY.alice);
            expect(out.allWithoutTermEvidence.toLowerCase()).not.toContain(CANARY.alice.toLowerCase());
            const absent = await call(as, 'search', { query: 'canaryfactabsent' });
            expect(absent.raw).not.toContain(CANARY.alice);
            expect(absent.raw.toLowerCase()).not.toContain(CANARY.alice.toLowerCase());
            const te = (out.meta?.retrieval as Record<string, unknown> | undefined)?.term_evidence;
            const absentTe = (absent.meta?.retrieval as Record<string, unknown> | undefined)?.term_evidence;
            if (Array.isArray(out.json) && out.json.length === 0) expect(te).toBeUndefined();
            if (Array.isArray(absent.json) && absent.json.length === 0) expect(absentTe).toBeUndefined();
            const expectedTe = absentTe === undefined
              ? undefined
              : JSON.parse(JSON.stringify(absentTe).replaceAll('canaryfactabsent', CANARY.alice.toLowerCase()));
            expect(te).toEqual(expectedTe);
          } else {
            expect(out.all).not.toContain(CANARY.alice);
            expect(out.all.toLowerCase()).not.toContain(CANARY.alice.toLowerCase());
          }
        }
      }
      expect((await call(who.alice(), 'get_page', { slug: 'memory/members/alice-example' })).all).toContain(CANARY.alice);
    }, 120_000);

    test('a member reads only private facts on its own live member page, never an operator\'s private fact or a page-less member slug', async () => {
      const operator = 'canaryoperatorprivate harbor ledger budget';
      const orphan = 'canaryorphanmember harbor ledger budget';
      await engine.insertFact({ fact: operator, kind: 'fact', entity_slug: ACME, source: 'test', visibility: 'private' }, { source_id: SRC });
      await engine.insertFact({ fact: orphan, kind: 'fact', entity_slug: ACME, source: 'test', visibility: 'private' }, { source_id: SRC });
      await engine.executeRaw('UPDATE facts SET source_markdown_slug = $1 WHERE fact = $2', ['memory/members/carol-example', orphan]);
      for (const hatch of [undefined, '1']) {
        await withEnv({ GBRAIN_REMOTE_PRIVATE_PAGES: hatch }, async () => {
          __resetPrivateVisibilityCacheForTests();
          for (const as of [who.alice(), who.bob(), who.bobToken(), who.bare(), who.unbound()]) {
            for (const params of [{ query: 'harbor ledger budget' }, { entity: ACME }, { since: '2000-01-01' }]) {
              const out = await call(as, 'recall', params);
              expect(out.all).not.toContain('canaryoperatorprivate');
              expect(out.all).not.toContain('canaryorphanmember');
            }
          }
        });
      }
      __resetPrivateVisibilityCacheForTests();
    }, 60_000);

    test('a world fact on another member page stays hidden from a caller its readers name, as on master', async () => {
      const page = 'memory/members/quinn-example';
      await importFromContent(engine, page, '---\ntype: note\ntitle: Quinn notes\nreadable_by:\n  - member:bob-example\n---\n# Quinn notes\n', { sourceId: SRC });
      await engine.insertFact({ fact: 'canaryhandwrittenmember harbor ledger', kind: 'fact', entity_slug: ACME, source: 'test', visibility: 'world' }, { source_id: SRC });
      await engine.executeRaw('UPDATE facts SET source_markdown_slug = $1 WHERE fact LIKE $2', [page, 'canaryhandwrittenmember%']);
      __resetPrivateVisibilityCacheForTests();
      __resetHotMemoryCacheForTests();
      for (const params of [{ query: 'harbor ledger' }, { entity: ACME }, { since: '2000-01-01' }]) {
        expect((await call(who.bobToken(), 'recall', params)).all).not.toContain('canaryhandwrittenmember');
      }
    }, 60_000);

    test('a member stops reading its own facts once its page\'s readers no longer name it', async () => {
      const bobPage = 'memory/members/bob-example';
      await engine.executeRaw(`UPDATE pages SET frontmatter = jsonb_set(frontmatter, '{readable_by}', '["group:team-a"]'::jsonb) WHERE source_id = $1 AND slug = $2`, [SRC, bobPage]);
      __resetPrivateVisibilityCacheForTests();
      const [narrowed] = await engine.executeRaw<{ page_readers: string[] }>('SELECT page_readers FROM pages WHERE source_id = $1 AND slug = $2', [SRC, bobPage]);
      expect(narrowed!.page_readers).toEqual(['group:team-a']);
      try {
        for (const hatch of [undefined, '1']) {
          await withEnv({ GBRAIN_REMOTE_PRIVATE_PAGES: hatch }, async () => {
            __resetPrivateVisibilityCacheForTests();
            for (const params of [{ query: 'harbor' }, { entity: ACME }, { since: '2000-01-01' }]) expect((await call(who.bobToken(), 'recall', params)).all).not.toContain(CANARY.bob);
          });
        }
      } finally {
        await engine.executeRaw("UPDATE pages SET frontmatter = jsonb_set(frontmatter, '{readable_by}', jsonb_build_array('member:bob-example')) WHERE source_id = $1 AND slug = $2", [SRC, bobPage]);
        __resetPrivateVisibilityCacheForTests();
      }
      expect((await call(who.bobToken(), 'recall', { query: 'harbor' })).all).toContain(CANARY.bob);
    }, 60_000);

    test('the operator hatch on: an attested or member-bound caller still never reads another member\'s fact', async () => {
      await withEnv({ GBRAIN_REMOTE_PRIVATE_PAGES: '1' }, async () => {
        __resetPrivateVisibilityCacheForTests();
        __resetHotMemoryCacheForTests();
        for (const as of [who.bob(), who.bobToken(), who.bare(), who.unbound()]) {
          for (const [op, params] of [['recall', { query: 'harbor' }], ['recall', { entity: ACME }], ['get_page', { slug: 'memory/members/alice-example' }], ['search', { query: CANARY.alice }]] as const) {
            const out = await call(as, op, params as Record<string, unknown>);
            if (op === 'search' && params.query === CANARY.alice) {
              expect(out.allWithoutTermEvidence).not.toContain(CANARY.alice);
              expect(out.allWithoutTermEvidence.toLowerCase()).not.toContain(CANARY.alice.toLowerCase());
              const absent = await call(as, 'search', { query: 'canaryfactabsent' });
              expect(absent.raw).not.toContain(CANARY.alice);
              expect(absent.raw.toLowerCase()).not.toContain(CANARY.alice.toLowerCase());
              const te = (out.meta?.retrieval as Record<string, unknown> | undefined)?.term_evidence;
              const absentTe = (absent.meta?.retrieval as Record<string, unknown> | undefined)?.term_evidence;
              if (Array.isArray(out.json) && out.json.length === 0) expect(te).toBeUndefined();
              if (Array.isArray(absent.json) && absent.json.length === 0) expect(absentTe).toBeUndefined();
              const expectedTe = absentTe === undefined
                ? undefined
                : JSON.parse(JSON.stringify(absentTe).replaceAll('canaryfactabsent', CANARY.alice.toLowerCase()));
              expect(te).toEqual(expectedTe);
            } else {
              expect(out.all).not.toContain(CANARY.alice);
              expect(out.all.toLowerCase()).not.toContain(CANARY.alice.toLowerCase());
            }
          }
        }
      });
      __resetPrivateVisibilityCacheForTests();
    }, 60_000);

    test('hot memory: Alice then Bob on one session id never share a payload', async () => {
      __resetHotMemoryCacheForTests();
      const session = 'shared-session-' + randomUUID().slice(0, 6);
      const a = await call(who.alice(), 'get_page', { slug: ACME }, { sessionId: session });
      expect(JSON.stringify(a.meta?.brain_hot_memory ?? {})).toContain(CANARY.alice);
      const b = await call(who.bob(), 'get_page', { slug: ACME }, { sessionId: session });
      expect(JSON.stringify(b.meta ?? {})).not.toContain(CANARY.alice);
      const bare = await call(who.bare(), 'get_page', { slug: ACME }, { sessionId: session });
      expect(JSON.stringify(bare.meta ?? {})).not.toContain(CANARY.alice);
    }, 60_000);

    test('delta: Alice, Bob and the bare client on one session id keep separate cursors, and only Alice sees her new fact', async () => {
      const session = 'delta-session-' + randomUUID().slice(0, 6);
      for (const as of [who.alice(), who.bob(), who.bare()]) {
        const first = await call(as, 'delta', { session_id: session });
        expect(first.isError).toBe(false);
        expect(first.all).toContain('started this session');
      }
      expect((await remember(who.alice(), 'Alice moves the harbor review to friday ' + CANARY.alice + 'delta')).isError).toBe(false);
      expect((await call(who.alice(), 'delta', { session_id: session })).all).toContain(CANARY.alice + 'delta');
      for (const as of [who.bob(), who.bare()]) {
        const later = await call(as, 'delta', { session_id: session });
        expect(later.isError).toBe(false);
        expect(later.all).not.toContain(CANARY.alice);
      }
    }, 60_000);

    test('delta: a member\'s cursor survives a change to the member\'s groups, and the bound credential keeps its pre-upgrade key', async () => {
      const session = 'delta-groups-' + randomUUID().slice(0, 6);
      expect((await call(who.bobToken(), 'delta', { session_id: session })).all).toContain('started this session');
      const [row] = await engine.executeRaw<{ client_id: string | null }>('SELECT client_id FROM session_context_state WHERE source_id = $1 AND position($2 in session_id) > 0', [SRC, session]);
      expect(row?.client_id).toBe((await verify(tokens.bob!)).clientId);
      await new Promise(r => setTimeout(r, 30));
      await importFromContent(engine, 'notes/delta-groups-example', '---\ntype: note\n---\n# Delta groups\n\ncanarydeltagroups harbor note.', { sourceId: SRC });
      await addGroup(engine, 'delta-team-example', ['bob-example']);
      const later = await call(who.bobToken(), 'delta', { session_id: session });
      expect(later.isError).toBe(false);
      expect(later.all).toContain('notes/delta-groups-example');
    }, 60_000);

    test('receipts: Alice\'s write receipt is invisible to Bob and the bare client, and her request_id never replays for Bob', async () => {
      const requestId = 'c2-receipt-' + randomUUID().slice(0, 6);
      const written = await remember(who.alice(), 'Alice signs the harbor charter ' + CANARY.alice + 'r', { request_id: requestId });
      expect(written.isError).toBe(false);
      const factId = String(written.json.id);
      expect((await call(who.alice(), 'get_write_request', { request_id: requestId })).isError).toBe(false);
      for (const as of [who.bob(), who.bare()]) {
        const got = await call(as, 'get_write_request', { request_id: requestId });
        expect(got.isError).toBe(true);
        expect(got.json.code ?? got.json.error).toMatch(/not_found/);
        const listed = await call(as, 'list_write_requests', {});
        expect(listed.all).not.toContain(requestId);
      }
      expect((await call(who.alice(), 'list_write_requests', {})).all).toContain(requestId);
      for (const as of [who.bob(), who.bare()]) {
        const cancelled = await call(as, 'cancel_write_request', { request_id: requestId });
        expect({ isError: cancelled.isError, code: cancelled.json.code ?? cancelled.json.error }).toEqual({ isError: true, code: 'not_found' });
      }
      const own = await call(who.alice(), 'cancel_write_request', { request_id: requestId });
      expect(own.json.code ?? own.json.error ?? own.json.state).not.toBe('not_found');
      const replay = await remember(who.bob(), 'Alice signs the harbor charter ' + CANARY.alice + 'r', { request_id: requestId });
      expect(replay.isError).toBe(true);
      expect(replay.all).not.toContain('"id":"' + factId + '"');
      // GST-2249 W1: a write on a page both can read is no longer made for a person at all, so it leaves no receipt.
      const shared = 'c2-shared-' + randomUUID().slice(0, 6);
      await importFromContent(engine, 'notes/' + shared, '---\ntype: note\ntitle: Shared harbor plan\n---\n# Shared harbor plan\n\nShared plan ' + shared + '.', { sourceId: SRC });
      const tag = await call(who.alice(), 'add_tag', { slug: 'notes/' + shared, tag: 'harbor', request_id: shared });
      expect({ isError: tag.isError, code: tag.json.code ?? tag.json.error }).toEqual({ isError: true, code: 'actor_not_attested' });
      for (const as of [who.alice(), who.bob(), who.bare()]) {
        const got = await call(as, 'get_write_request', { request_id: shared });
        expect({ isError: got.isError, code: got.json.code ?? got.json.error }).toEqual({ isError: true, code: 'not_found' });
      }
      expect(await engine.executeRaw('SELECT 1 FROM tags t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1 AND p.slug = $2', [SRC, 'notes/' + shared])).toHaveLength(0);
    }, 60_000);

    test('Wakeshift watches are kept to the credential, so an attested person never runs one', async () => {
      const reg = await provider().registerClientManual('c2-watch-' + randomUUID().slice(0, 8), ['client_credentials'], 'read write', [], SRC);
      const ops = ['watch_write_request', 'list_watches', 'unwatch', 'accept_wakeshift_terms'];
      await bindCredential(engine, { kind: 'client', id: reg.clientId }, { attestActor: 'qm', attestOps: ['get_page', ...ops] });
      await readsUnscopedOnPurpose(engine, reg.clientId, 'client');
      tokens.watch = (await provider().exchangeClientCredentials(reg.clientId, reg.clientSecret!)).access_token;
      const calls: Array<[string, Record<string, unknown>]> = [['watch_write_request', { request_id: 'req-alice-example' }], ['list_watches', {}], ['unwatch', { job: 1 }], ['accept_wakeshift_terms', { terms_version: 'v1' }]];
      for (const [op, params] of calls) {
        const out = await call({ token: 'watch', actor: ALICE_ID }, op, params);
        expect({ op, isError: out.isError, code: out.json.code ?? out.json.error?.code ?? out.json.error, reason: out.json.reason ?? out.json.error?.reason }).toEqual({ op, isError: true, code: 'actor_not_attested', reason: 'op_not_attested' });
      }
      const [row] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM wake_subscriptions');
      expect(row!.n).toBe(0);
    });

    test('agent jobs: Alice\'s job is hers alone, and two people\'s identical submissions never share a job', async () => {
      const reg = await provider().registerClientManual('c2-agent-' + randomUUID().slice(0, 8), ['client_credentials'], 'read write', [], SRC);
      await engine.executeRaw("UPDATE oauth_clients SET scope = 'read write agent', bound_tools = $2, bound_source_id = source_id, federated_read = ARRAY[source_id], delegated_namespace = 'job', delegated_slug_prefixes = NULL, bound_max_concurrent = 5 WHERE client_id = $1", [reg.clientId, ['get_page', 'search']]);
      await bindCredential(engine, { kind: 'client', id: reg.clientId }, { attestActor: 'qm', attestOps: ['get_agent_job', 'get_page', 'submit_agent'] });
      await readsUnscopedOnPurpose(engine, reg.clientId, 'client');
      tokens.agent = (await provider().exchangeClientCredentials(reg.clientId, reg.clientSecret!)).access_token;
      const as = { alice: { token: 'agent', actor: ALICE_ID }, bob: { token: 'agent', actor: BOB_ID }, bare: { token: 'agent' } };
      const prompt = 'Summarize the harbor ledger notes';
      const ids: Record<string, number> = {};
      for (const [name, caller] of Object.entries(as)) {
        const out = await call(caller, 'submit_agent', { prompt });
        expect(out.isError, out.text).toBe(false);
        expect(out.json.coalesced).toBeUndefined();
        ids[name] = Number(out.json.id);
      }
      expect(new Set(Object.values(ids)).size).toBe(3);
      const canary = 'canaryagentjobalice';
      await engine.executeRaw("UPDATE minion_jobs SET status = 'completed', result = jsonb_build_object('text', $2::text), finished_at = now() WHERE id = $1", [ids.alice, canary]);
      expect((await call(as.alice, 'get_agent_job', { id: ids.alice })).all).toContain(canary);
      for (const caller of [as.bob, as.bare]) {
        const got = await call(caller, 'get_agent_job', { id: ids.alice });
        expect({ isError: got.isError, code: got.json.code ?? got.json.error }).toEqual({ isError: true, code: 'not_found' });
        expect(got.all).not.toContain(canary);
      }
      expect((await call(as.bob, 'get_agent_job', { id: ids.bob })).isError).toBe(false);
      expect((await call(as.bare, 'get_agent_job', { id: ids.bare })).isError).toBe(false);
      // The agent-scoped job reads and cancel (no header: the client's own lane) never reach a person's job.
      for (const [op, params] of [['get_job', {}], ['wait_job', { timeout_s: 1 }], ['get_job_progress', {}], ['cancel_job', {}]] as const) {
        const got = await call(as.bare, op, { id: ids.alice, ...params });
        expect({ op, isError: got.isError, code: got.json.code ?? got.json.error }).toMatchObject({ op, isError: true });
        expect(got.all).not.toContain(canary);
        expect(got.all).not.toContain(prompt);
      }
      for (const params of [{}, { status: 'completed' }, { finished_since: '0:0' }]) {
        const listed = await call(as.bare, 'list_jobs', params);
        expect(listed.isError, listed.text).toBe(false);
        expect(listed.all).not.toContain(canary);
        expect(listed.all).not.toContain('"id":' + ids.alice + ',');
      }
      expect((await call(as.bare, 'get_job', { id: ids.bare })).isError).toBe(false);
      expect((await call(as.bare, 'list_jobs', {})).all).toContain('"id":' + ids.bare + ',');
      const [state] = await engine.executeRaw<{ status: string }>('SELECT status FROM minion_jobs WHERE id = $1', [ids.alice]);
      expect(state!.status).toBe('completed');
      const [bobState] = await engine.executeRaw<{ status: string }>('SELECT status FROM minion_jobs WHERE id = $1', [ids.bob]);
      expect((await call(as.bare, 'cancel_job', { id: ids.bob })).isError).toBe(true);
      expect((await engine.executeRaw<{ status: string }>('SELECT status FROM minion_jobs WHERE id = $1', [ids.bob]))[0]!.status).toBe(bobState!.status);
    }, 60_000);

    test('member pages: nobody else writes one remotely, and a squatted or widened page takes no member fact', async () => {
      const CAROL_ID = 'U0CAROL';
      const DAVE_ID = 'U0DAVE';
      for (const [id, ext] of [['carol-example', CAROL_ID], ['dave-example', DAVE_ID]] as const) {
        await addMember(engine, id);
        await linkMember(engine, id, 'qm', ext);
      }
      const carol = { token: 'qm', actor: CAROL_ID };
      const dave = { token: 'qm', actor: DAVE_ID };
      const squat = '---\ntype: note\ntitle: Memory of carol-example\nreadable_by:\n  - member:bob-example\n  - member:carol-example\n---\n# Memory of carol-example\n';
      for (const as of [who.bob(), who.bobToken(), who.bare()]) {
        // GST-1158 F9 and GST-2249 W1: an attested caller may not put, edit or delete pages at all, so its refusal comes first.
        const pageWriteRefusal = as.actor ? 'actor_not_attested' : 'permission_denied';
        const put = await call(as, 'put_page', { slug: 'memory/members/carol-example', content: '---\ntype: note\ntitle: Squat\n---\n# Squat\n' });
        expect({ isError: put.isError, code: put.json.code ?? put.json.error }).toEqual({ isError: true, code: pageWriteRefusal });
        const edit = await call(as, 'edit_page', { slug: 'memory/members/alice-example', expected_revision: '00000000-0000-0000-0000-000000000000', edits: [{ old_text: 'Memory', new_text: 'Mine' }] });
        expect({ isError: edit.isError, code: edit.json.code ?? edit.json.error }).toEqual({ isError: true, code: pageWriteRefusal });
        const del = await call(as, 'delete_page', { slug: 'memory/members/alice-example' });
        expect({ isError: del.isError, code: del.json.code ?? del.json.error }).toEqual({ isError: true, code: pageWriteRefusal });
      }
      const [alicePage] = await engine.executeRaw<{ deleted_at: unknown; page_readers: string[] }>('SELECT deleted_at, page_readers FROM pages WHERE source_id = $1 AND slug = $2', [SRC, 'memory/members/alice-example']);
      expect(alicePage).toMatchObject({ deleted_at: null, page_readers: ['member:alice-example'] });
      expect(await engine.executeRaw('SELECT 1 FROM pages WHERE source_id = $1 AND slug = $2', [SRC, 'memory/members/carol-example'])).toHaveLength(0);
      // A page squatted before Carol's first fact (readers Bob and Carol) takes none of her facts.
      await importFromContent(engine, 'memory/members/carol-example', squat, { sourceId: SRC });
      const squatId = 'c2-squat-' + randomUUID().slice(0, 6);
      const squatted = await remember(carol, 'Carol keeps the harbor ledger key canarycarolsquat', { request_id: squatId });
      // remember answers in its verb contract: an authorization refusal is scope_denied.
      expect({ isError: squatted.isError, code: squatted.json.code, message: squatted.json.message }).toMatchObject({ isError: true, code: 'scope_denied', message: expect.stringContaining('does not name its member alone') });
      expect(await engine.executeRaw('SELECT 1 FROM facts WHERE fact LIKE $1', ['%canarycarolsquat%'])).toHaveLength(0);
      // Refused at submission: nothing was accepted, so there is no receipt.
      expect((await call(carol, 'get_write_request', { request_id: squatId })).json.code).toBe('not_found');
      // Dave's page later made world: his next fact is refused, never saved where every reader recalls it.
      expect((await remember(dave, 'Dave books the harbor dock canarydaveone')).isError).toBe(false);
      await importFromContent(engine, 'memory/members/dave-example', '---\ntype: note\ntitle: Memory of dave-example\n---\n# Memory of dave-example\n', { sourceId: SRC });
      const widened = await remember(dave, 'Dave books the harbor crane canarydavetwo');
      expect({ isError: widened.isError, code: widened.json.code, message: widened.json.message }).toMatchObject({ isError: true, code: 'scope_denied', message: expect.stringContaining('does not name its member alone') });
      expect(await engine.executeRaw('SELECT 1 FROM facts WHERE fact LIKE $1', ['%canarydavetwo%'])).toHaveLength(0);
    }, 120_000);

    test('preparation refuses a member fact once its page no longer names that member alone', async () => {
      const slug = 'memory/members/erin-example';
      await importFromContent(engine, slug, '---\ntype: note\ntitle: Memory of erin-example\nreadable_by:\n  - member:bob-example\n  - member:erin-example\n---\n# Memory of erin-example\n', { sourceId: SRC });
      const row = { operation: 'remember', request_id: 'c2-prepare-' + randomUUID().slice(0, 6), source_id: SRC, slug, page_id: null,
        intent: { fact: 'Erin signs the harbor lease canaryerinprep', kind: 'fact', visibility: 'private', entity_slug: null, fence: true, member_page: true, valid_from: new Date().toISOString() } };
      await expect(prepareMemoryMutation(engine, row as never, {} as never)).rejects.toMatchObject({ code: 'permission_denied' });
    }, 60_000);

    test('a member id whose page slug a repo brain would rename holds no member facts', async () => {
      for (const id of ['frank--example', 'gina-']) {
        await addMember(engine, id);
        await linkMember(engine, id, 'qm', 'U0' + id.replace(/[^a-z]/g, '').toUpperCase());
        const out = await remember({ token: 'qm', actor: 'U0' + id.replace(/[^a-z]/g, '').toUpperCase() }, 'A harbor fact canaryslug' + id.length);
        expect({ isError: out.isError, code: out.json.code ?? out.json.error }).toEqual({ isError: true, code: 'invalid_params' });
        expect(await engine.executeRaw('SELECT 1 FROM pages WHERE source_id = $1 AND slug LIKE $2', [SRC, 'memory/members/' + id.slice(0, 4) + '%'])).toHaveLength(0);
      }
    }, 60_000);

    test('two members saving the same words get two facts, each on its own page', async () => {
      const words = 'I like jasmine tea at the harbor canarydupword';
      const a = await remember(who.alice(), words);
      const b = await remember(who.bobToken(), words);
      expect(a.json.status).toBe('inserted');
      expect(b.json.status).toBe('inserted');
      expect(b.json.id).not.toBe(a.json.id);
      const rows = await engine.executeRaw<{ source_markdown_slug: string }>('SELECT source_markdown_slug FROM facts WHERE fact = $1 AND expired_at IS NULL ORDER BY id', [words]);
      expect(rows.map(r => r.source_markdown_slug)).toEqual(['memory/members/alice-example', 'memory/members/bob-example']);
      expect((await remember(who.alice(), words)).json.id).toBe(a.json.id);
    }, 60_000);

    test('a member fact never supersedes or dedups against another page\'s fact about the same entity', async () => {
      const model = 'synthetic:c2-member';
      await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ [`${model}@${DIMS}`]: 0.95 }));
      const embedding = new Float32Array(DIMS);
      embedding[0] = 1;
      const fact = 'Acme example renews its harbor ledger contract for two more years';
      await engine.insertFact({ fact, kind: 'fact', entity_slug: ACME, source: 'test', visibility: 'private', embedding, embedding_model: model }, { source_id: SRC });
      await engine.executeRaw('UPDATE facts SET source_markdown_slug = $1 WHERE fact = $2', [ACME, fact]);
      const intent = { fact: fact + ' again', kind: 'fact', entity_slug: ACME, visibility: 'private', page_slug: memberPageSlug('alice-example') } as SingleFactIntent;
      expect((await decideSingleFact(engine, SRC, intent, embedding, model)).status).toBe('inserted');
      expect((await decideSingleFact(engine, SRC, { ...intent, page_slug: undefined }, embedding, model)).status).not.toBe('inserted');
    }, 60_000);

    test('a fence rebuild keeps the member fact private on its page; relink and consolidation leave it there', async () => {
      const snap = await engine.readPageSnapshot('memory/members/alice-example', { sourceId: SRC });
      const markdown = serializePageToMarkdown(snap!.page, snap!.tags);
      expect((await importFromContent(engine, 'memory/members/alice-example', markdown.replace('# Memory of alice-example', '# Memory of alice-example\n\nEdited by hand.'), { sourceId: SRC })).status).toBe('imported');
      const [row] = await engine.executeRaw<Record<string, unknown>>('SELECT visibility, source_markdown_slug FROM facts WHERE fact LIKE $1 AND expired_at IS NULL', ['%oolong%' + CANARY.alice]);
      expect(row).toMatchObject({ visibility: 'private', source_markdown_slug: 'memory/members/alice-example' });
      __resetHotMemoryCacheForTests();
      expect((await call(who.bob(), 'recall', { query: 'harbor' })).all).not.toContain(CANARY.alice);
      expect((await call(who.alice(), 'recall', { query: 'harbor' })).all).toContain(CANARY.alice);
      await withEnv({ ANTHROPIC_API_KEY: undefined, OPENAI_API_KEY: undefined }, () => runFactsRelink(engine, { sourceId: SRC, llm: false, config: {} as never }));
      const after = await engine.executeRaw<Record<string, unknown>>('SELECT source_markdown_slug FROM facts WHERE fact LIKE $1', ['%' + CANARY.alice + '%']);
      expect(after.every(r => r.source_markdown_slug === 'memory/members/alice-example')).toBe(true);
    }, 60_000);

    test('consolidation never turns member facts into takes on the entity page', async () => {
      const BETA = 'companies/beta-example';
      await importFromContent(engine, BETA, '---\ntype: company\ntitle: Beta Example\n---\n# Beta Example\n\nBeta example ships ledgers.', { sourceId: SRC });
      expect((await remember(who.alice(), 'Beta example ledger launch slips to spring quarter ' + CANARY.alice + 'take', { entity: BETA })).isError).toBe(false);
      const local = await dispatchToolCall(engine, 'remember', { fact: 'Beta example ledger launch slips to spring quarter controltake', provenance: 'operator', entity: BETA }, { remote: false, sourceId: SRC });
      expect(local.isError).not.toBe(true);
      // Two more copies of each (the write path would dedup them), so each page holds a cluster of three.
      for (let n = 0; n < 2; n++) {
        await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, notability, source, source_markdown_slug, confidence, embedding, embedding_model, embedded_text_hash, valid_from)
          SELECT source_id, entity_slug, fact, kind, visibility, notability, source, source_markdown_slug, confidence, embedding, embedding_model, embedded_text_hash, valid_from - interval '1 day'
          FROM facts WHERE entity_slug = $1 AND row_num IS NOT NULL`, [BETA]);
      }
      await engine.executeRaw("UPDATE facts SET valid_from = valid_from - interval '3 days' WHERE entity_slug = $1", [BETA]);
      const result = await runPhaseConsolidate(engine, { sourceId: SRC, minOldestAgeMs: 0, minFactsPerBucket: 2 });
      expect(result.status).not.toBe('fail');
      const takes = (await engine.executeRaw<{ claim: string }>('SELECT t.claim FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1', [SRC])).map(t => t.claim).join('\n');
      expect(takes).toContain('controltake');
      expect(takes).not.toContain(CANARY.alice);
    }, 60_000);
  });
}
