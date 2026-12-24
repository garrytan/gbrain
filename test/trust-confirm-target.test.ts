/**
 * `confirm_memory` answers a connection about the facts, takes and pages it reads, on PGLite and Postgres.
 *
 * 1. Protects: a remote connection gets one answer, the missing-ref answer, for every ref outside its reads, whether it
 *    calls plainly or with dry_run, and with or without memory_confirm. A ref it reads keeps the owner-only refusal
 *    (or the confirmation, with memory_confirm), and the trusted local call keeps its summary. A connection whose
 *    reads are closed, by its operation list, its trust floor or because it speaks for nobody on a shared brain, reads no ref.
 * 2. Fails when: the answer for a ref outside the connection's reads differs from the answer for a ref that names
 *    nothing, or a readable ref answers as a missing one.
 * 3. Existing coverage: test/trust-owner-actions.test.ts pins who may confirm; its refs are all readable or in another source.
 * 4. Real seams: member-bound tokens verified by the OAuth provider, called through MCP dispatch.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { parseRescopeTokenArgs, rescopeLegacyToken } from '../src/core/grants/legacy-token.ts';
import { setTokenMinTrust } from '../src/core/trust/min-trust.ts';
import { addMember } from '../src/core/access/members.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const OPEN = 'people/alice-example';
const page = (title: string, extra: string, body: string) => `---\ntitle: ${title}\ntype: note\n${extra}---\n# ${title}\n\n${body}\n`;

for (const kind of testBackends()) {
  describe(`confirm_memory targets (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let local: OperationContext;
    const tokens: Record<string, string> = {};
    const outside: Record<string, string> = {};
    const readable: Record<string, string> = {};
    const shared: Record<string, string> = {};

    let federated: string[] | undefined;
    let ownSource: string | undefined;
    const send = async (who: string, op: string, params: Record<string, unknown>) => {
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const auth = await provider.verifyAccessToken(tokens[who]!) as unknown as AuthInfo;
      if (ownSource) auth.sourceId = ownSource;
      return dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth, sourceId: auth.sourceId ?? 'default', takesHoldersAllowList: ['world'],
        ...(federated ? { localFederatedSourceIds: federated } : {}) });
    };
    const run = async (who: string, op: string, params: Record<string, unknown>) => {
      const out = await send(who, op, params);
      return { isError: out.isError === true, text: out.content.map(c => c.text).join('\n') };
    };
    const call = (who: string, params: Record<string, unknown>) => run(who, 'confirm_memory', params);
    const missingRef = (ref: string) => ref.startsWith('p:') ? 'p:default/notes/none-example' : `${ref[0]}999999`;
    const sameAsMissing = async (who: string, ref: string, extra: Record<string, unknown>) => {
      const none = missingRef(ref);
      const [got, missing] = [await call(who, { ref, ...extra }), await call(who, { ref: none, ...extra })];
      expect(missing.isError).toBe(true);
      expect(missing.text).toContain('not_found');
      expect({ ...got, text: got.text.replaceAll(ref, '<ref>') }).toEqual({ ...missing, text: missing.text.replaceAll(none, '<ref>') });
    };

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
      local = { engine, config: { engine: kind, embedding_disabled: true }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId: 'default' } as unknown as OperationContext;
      await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('other-example', 'other-example', '{}'), ('team-example', 'team-example', '{\"federated\": true}')");
      for (const id of ['alice-example', 'bob-example']) await addMember(engine, id);
      await engine.executeRaw("INSERT INTO access_member_sources (member_id, source_id) VALUES ('alice-example', 'other-example')");
      const put = (slug: string, content: string, sourceId = 'default') => operationsByName['put_page']!.handler({ ...local, sourceId }, { slug, content });
      await put(OPEN, page('Alice Example', '', 'Likes tea.'));
      await put('notes/closed-example', page('Closed Example', 'visibility: private\n', 'One line.'));
      await put('notes/alice-only', page('Alice Only', 'readable_by: [alice-example]\n', 'One line.'));
      await put('notes/other-example', page('Other Example', '', 'One line.'), 'other-example');
      await put('notes/team-example', page('Team Example', '', 'One line.'), 'team-example');

      const fact = async (text: string, entity: string, visibility: string, extra = '') => {
        const [row] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO facts (source_id, entity_slug, source_markdown_slug, fact, kind, visibility, source) VALUES ($1, $2, $2, $3, 'fact', $4, 'test') RETURNING id`,
          [{ 'notes/other-example': 'other-example', 'notes/team-example': 'team-example' }[entity] ?? 'default', entity, text, visibility]);
        if (extra) await engine.executeRaw(`UPDATE facts SET ${extra} WHERE id = $1`, [row!.id]);
        return `f${row!.id}`;
      };
      outside.privateFact = await fact('kept fact one', OPEN, 'private');
      outside.endedPrivateFact = await fact('kept fact two', OPEN, 'private', 'expired_at = now()');
      outside.factOnClosedPage = await fact('kept fact three', 'notes/closed-example', 'world');
      outside.factOnReadersPage = await fact('kept fact four', 'notes/alice-only', 'world');
      outside.factElsewhere = await fact('kept fact five', 'notes/other-example', 'world');
      readable.fact = await fact('Alice likes tea', OPEN, 'world');
      let rowNum = 0;
      const take = async (claim: string, slug: string, holder: string, active = true) => {
        const [row] = await engine.executeRaw<{ id: number }>(
          `INSERT INTO takes (page_id, row_num, claim, kind, holder, active) SELECT id, $2, $3, 'take', $4, $5 FROM pages WHERE slug = $1 RETURNING id`,
          [slug, ++rowNum, claim, holder, active]);
        return `t${row!.id}`;
      };
      outside.takeOfHolder = await take('kept take one', OPEN, 'brain');
      outside.endedTakeOfHolder = await take('kept take two', OPEN, 'brain', false);
      outside.takeOnClosedPage = await take('kept take three', 'notes/closed-example', 'world');
      outside.takeOnReadersPage = await take('kept take four', 'notes/alice-only', 'world');
      outside.takeElsewhere = await take('kept take five', 'notes/other-example', 'world');
      readable.take = await take('Alice will keep tea', OPEN, 'world');
      shared.fact = await fact('team fact', 'notes/team-example', 'world');
      shared.take = await take('team take', 'notes/team-example', 'world');
      shared.page = 'p:team-example/notes/team-example';
      outside.closedPage = 'p:default/notes/closed-example';
      outside.readersPage = 'p:default/notes/alice-only';
      outside.pageElsewhere = 'p:other-example/notes/other-example';
      readable.page = `p:default/${OPEN}`;

      for (const [name, member, scopes] of [['bob', 'bob-example', ['read', 'write']], ['bobConfirms', 'bob-example', ['read', 'write', 'memory_confirm']], ['alice', 'alice-example', ['read', 'write']]] as const) {
        const minted = await mintLegacyToken(engine, { name, scopes: [...scopes], sourceGrant: ['default'], takesHolders: ['world'] });
        tokens[name] = minted.token;
        await engine.executeRaw('UPDATE access_tokens SET member_id = $2 WHERE id = $1::uuid', [minted.id, member]);
      }
      const writes = await mintLegacyToken(engine, { name: 'bobWrites', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'], allowedOperations: ['remember', 'confirm_memory'] });
      const floor = await mintLegacyToken(engine, { name: 'bobFloor', scopes: ['read', 'write'], takesHolders: ['world'] });
      const floorConfirms = await mintLegacyToken(engine, { name: 'bobFloorConfirms', scopes: ['read', 'write', 'memory_confirm'], takesHolders: ['world'] });
      tokens.bobFloorConfirms = floorConfirms.token;
      const granted = await mintLegacyToken(engine, { name: 'bobGranted', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await rescopeLegacyToken(engine, parseRescopeTokenArgs(['bobGranted', '--private-facts', 'granted-sources']));
      const trusted = await mintLegacyToken(engine, { name: 'bobTrusted', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await setTokenMinTrust(engine, trusted.id, 'user_confirmed');
      for (const { id } of [writes, floor, floorConfirms, granted, trusted]) await engine.executeRaw("UPDATE access_tokens SET member_id = 'bob-example' WHERE id = $1::uuid", [id]);
      tokens.bobGranted = granted.token;
      tokens.bobTrusted = trusted.token;
      tokens.bobWrites = writes.token;
      tokens.bobFloor = floor.token;
      tokens.unbound = (await mintLegacyToken(engine, { name: 'unbound', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] })).token;
    }, 240_000);
    afterAll(async () => { await close?.(); });

    test('a ref outside the connection\'s reads answers like a ref that names nothing', async () => {
      expect(Object.keys(outside)).toHaveLength(13);
      for (const who of ['bob', 'bobConfirms']) {
        for (const ref of Object.values(outside)) {
          await sameAsMissing(who, ref, {});
          await sameAsMissing(who, ref, { dry_run: true });
        }
      }
      const [facts] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM facts WHERE trust_tier = 'user_confirmed'");
      const [takes] = await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM takes WHERE trust_tier = 'user_confirmed'");
      expect([facts!.n, takes!.n]).toEqual([0, 0]);
    }, 240_000);

    test('a connection whose reads show nothing gets the missing answer for every ref', async () => {
      for (const who of ['unbound', 'bobWrites', 'bobTrusted']) {
        // The first answer of a connection also carries its one-time notices.
        await call(who, { ref: 'f999999' });
        for (const ref of [...Object.values(readable), outside.privateFact!, outside.closedPage!]) await sameAsMissing(who, ref, {});
        for (const ref of Object.values(readable)) await sameAsMissing(who, ref, { dry_run: true });
      }
    }, 240_000);

    test('a connection without a source list keeps to its own source', async () => {
      federated = ['default', 'other-example', 'team-example'];
      try {
        expect((await call('bobFloor', { ref: readable.fact! })).text).toContain('insufficient_scope');
        for (const who of ['bobFloor', 'bobFloorConfirms']) {
          for (const ref of [outside.factElsewhere!, outside.takeElsewhere!, outside.pageElsewhere!, ...Object.values(shared)]) {
            await sameAsMissing(who, ref, { dry_run: true });
            await sameAsMissing(who, ref, {});
          }
        }
        ownSource = 'other-example';
        for (const ref of [...Object.values(readable), ...Object.values(shared)]) await sameAsMissing('bobFloorConfirms', ref, {});
      } finally { federated = undefined; ownSource = undefined; }
      const [raised] = await engine.executeRaw<{ n: number }>(`SELECT (SELECT count(*) FROM facts WHERE trust_tier = 'user_confirmed')::int + (SELECT count(*) FROM takes WHERE trust_tier = 'user_confirmed')::int
        + (SELECT count(*) FROM pages WHERE trust_tier = 'user_confirmed')::int AS n`);
      expect(raised!.n).toBe(0);
    }, 240_000);

    test('a ref the connection reads keeps its answer', async () => {
      for (const ref of Object.values(readable)) {
        const refused = await call('bob', { ref });
        expect(refused.isError).toBe(true);
        expect(refused.text).toContain('insufficient_scope');
        expect(JSON.parse((await call('bob', { ref, dry_run: true })).text)).toMatchObject({ dry_run: true, ref, raises: true });
      }
      expect((await call('alice', { ref: outside.readersPage! })).text).toContain('insufficient_scope');
      for (const ref of [readable.fact!, readable.take!]) {
        expect(JSON.parse((await call('bobConfirms', { ref })).text)).toMatchObject({ status: 'confirmed', tier: 'user_confirmed' });
      }
    }, 240_000);

    test('the answer agrees with recall and takes_list for each caller', async () => {
      const slugs = [OPEN, 'notes/closed-example', 'notes/alice-only', 'notes/other-example'];
      const seen: Record<string, string[]> = {};
      for (const who of ['alice', 'bob', 'bobGranted']) {
        const listed = new Set<string>();
        for (const slug of slugs) {
          for (const f of JSON.parse((await send(who, 'recall', { entity: slug, include_expired: true })).content[0]!.text).facts) listed.add(`f${f.id ?? f.fact_id}`);
          for (const t of JSON.parse((await send(who, 'takes_list', { page_slug: slug })).content[0]!.text)) listed.add(`t${t.id}`);
        }
        seen[who] = [...listed].sort();
        for (const ref of Object.values({ ...outside, ...readable }).filter(r => !r.startsWith('p:'))) {
          expect({ who, ref, answered: !(await call(who, { ref, dry_run: true })).text.includes('not_found') }).toEqual({ who, ref, answered: listed.has(ref) });
        }
      }
      expect(seen.bob).toEqual([readable.fact!, readable.take!].sort());
      expect(seen.bobGranted).toEqual([readable.fact!, readable.take!, outside.privateFact!, outside.endedPrivateFact!].sort());
      expect(seen.alice).toContain(outside.takeOnReadersPage!);
    }, 240_000);

    test('the trusted local call previews every ref', async () => {
      for (const ref of [outside.privateFact!, outside.takeOfHolder!, outside.closedPage!]) {
        const preview = await operationsByName['confirm_memory']!.handler({ ...local, dryRun: true }, { ref }) as { dry_run: boolean; ref: string; summary: string };
        expect(preview).toMatchObject({ dry_run: true, ref });
        expect(preview.summary).toContain('confirmed by you');
      }
    }, 60_000);
  });
}
