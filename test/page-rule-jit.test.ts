/**
 * #13166: Postgres JIT is off for every statement that carries the private-page rule.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: remote reads on a Postgres with JIT on (the stock default), which compiled eleven of them on every call,
 *    1.6 to 13 s each at 5,000 pages; and the server's setting, which must not reach the next statement, a caller's
 *    transaction or, through a transaction-mode pooler, another client.
 * 2. Fails when: a form of the rule or one of the reads is no longer recognised, an adapter path runs it with JIT on, or
 *    `jit = off` outlives its statement.
 * 3. Existing coverage: test/e2e/jit-off-reads-postgres.test.ts covers reads that ask for `jitOff` themselves.
 * 4. Seam: none. The recogniser and the reads run on PGLite; the setting is read on Postgres when DATABASE_URL is set
 *    (test/postgres-unit-arms.txt lane) and behind PgBouncer when GBRAIN_PGBOUNCER_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { sqlFragment, trustedSql } from '../src/core/engine-sql/fragment.ts';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { carriesPageRule } from '../src/core/postgres-engine/page-rule-jit.ts';
import { type CallerAccess, privatePagesFilterFastForCaller, privatePagesFilterForCaller, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { withReadDeadline } from '../src/core/read-deadline.ts';
import { parseFindPattern } from '../src/core/page-find.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { readsUnscopedOnPurpose } from './helpers/reads-unscoped.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const alice = ['member:alice-example'];
const CALLERS: Record<string, Partial<CallerAccess>> = {
  guest: {}, member: { identity: alice }, 'nothing restricted': { restricted: false },
  audience: { audience: ['member:alice-example', 'guest'], audienceIdentities: [alice, []] },
  owner: { identity: alice, owner: true, ownerReads: true, lineage: true },
  'owner reads restricted': { identity: alice, owner: true, lineage: true, ownerReadsRestricted: true, restricted: false },
  'labelled only': { identity: alice, labelledOnly: true }, 'privacy relaxed': { identity: alice, hidePrivate: false },
};
const READS: Array<[string, Record<string, unknown>]> = [
  ['traverse_graph', { slug: 'notes/a', depth: 1 }], ['list_link_sources', {}], ['get_stats', { by: 'type' }], ['find_pages', { pattern: 'notes/*' }],
  ['get_recent_salience', {}], ['find_conflicts', { slug: 'notes/a' }], ['find_anomalies', {}], ['extraction_pending', {}], ['schema_stats', {}],
  ['schema_review_orphans', {}], ['list_pages', { limit: 5 }], ['find_orphans', {}], ['known_names', {}],
];

describe('the private-page rule is recognised in a statement', () => {
  for (const [caller, access] of Object.entries(CALLERS)) {
    test(`as written for: ${caller}`, () => withCallerAccess({ hidePrivate: true, ...access }, () => {
      for (const rule of [privatePagesFilterForCaller('p'), privatePagesFilterFastForCaller('pf')]) {
        expect(carriesPageRule(`SELECT 1 FROM pages p WHERE ${rule}`)).toBe(true);
        expect(carriesPageRule(`\n  WITH a AS (SELECT 1 FROM pages p WHERE ${rule}) SELECT * FROM a`)).toBe(true);
        expect(carriesPageRule(`-- a remote read\n(SELECT 1 FROM pages p WHERE ${rule})`)).toBe(true);
        expect(carriesPageRule(`UPDATE pages p SET title = title WHERE ${rule}`)).toBe(false);
        expect(carriesPageRule(`WITH u AS (UPDATE pages p SET title = title WHERE ${rule} RETURNING id) SELECT id FROM u`)).toBe(false);
        expect(carriesPageRule(`SELECT 1 FROM pages p WHERE ${rule} FOR UPDATE`)).toBe(false);
        expect(carriesPageRule(`SELECT 1 FROM pages p WHERE ${rule}; SELECT 2`)).toBe(false);
      }
      expect(carriesPageRule(`SELECT 'p.page_readers' AS a /* p.page_readers */`)).toBe(false);
    }));
  }

  test('and in every remote read that applies it to all pages', async () => {
    const { engine, close } = await isolatedSharedSkillsEngine();
    try {
      await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ('default', 'notes/a', 'note', 'A', 'Body.', '', '{}')`);
      const db = (engine as PGLiteEngine).db as unknown as { query: (sql: string, ...rest: unknown[]) => Promise<unknown> };
      const query = db.query.bind(db);
      let sent: string[] = [];
      db.query = (sql, ...rest) => { sent.push(sql); return query(sql, ...rest); };
      for (const [name, args] of READS) {
        sent = [];
        const result = await dispatchToolCall(engine, name, args, { remote: true, transport: 'http', sourceId: 'default', auth: { token: 't', clientId: 'c', scopes: ['read', 'admin'], allowedSources: ['default'] } } as never);
        expect(result.isError, `${name}: ${result.content[0]?.text}`).toBeFalsy();
        const hiding = sent.filter(sql => sql.includes('derived_origin.frontmatter'));
        expect(hiding.length, name).toBeGreaterThan(0);
        expect(hiding.filter(sql => !carriesPageRule(sql)), name).toEqual([]);
      }
    } finally { await close(); }
  }, 120_000);
});

const jitUnderRule = () => `SELECT current_setting('jit') AS jit FROM (SELECT 1) one LEFT JOIN pages p ON ${withCallerAccess({ hidePrivate: true }, () => privatePagesFilterForCaller('p'))} LIMIT 1`;
type Jit = Array<{ jit: string }>;
const executor = (engine: BrainEngine) => (engine as unknown as { engineSql: SqlExecutor }).engineSql;
const plainJit = async (engine: BrainEngine) => (await engine.executeRaw<{ jit: string }>(`SELECT current_setting('jit') AS jit`))[0]!.jit;

if (testBackends().includes('postgres')) describe('postgres: the setting', () => {
  let engine: BrainEngine; let databaseUrl: string; let close: () => Promise<void>;
  beforeAll(async () => {
    const isolated = await isolatedPersistencePostgres(requirePostgresTestDatabase());
    close = async () => { await engine?.disconnect(); await isolated.close(); };
    const url = new URL(isolated.databaseUrl); // a known baseline: JIT on, whatever the server or the test URL says
    await isolated.engine.executeRaw(`ALTER DATABASE ${url.pathname.slice(1)} SET jit = on`);
    url.searchParams.delete('jit'); databaseUrl = url.toString();
    engine = new PostgresEngine(); await engine.connect({ engine: 'postgres', database_url: databaseUrl, poolSize: 4 } as never);
  }, 120_000);
  afterAll(async () => { await close?.(); });

  test('is off for the statement on both adapter paths and back on for the next one', async () => {
    expect(await plainJit(engine)).toBe('on');
    expect(await engine.executeRaw(jitUnderRule())).toMatchObject([{ jit: 'off' }]);
    expect((await executor(engine).run(sqlFragment`${trustedSql(jitUnderRule())}`)).rows).toMatchObject([{ jit: 'off' }]);
    expect((await executor(engine).query(jitUnderRule())).rows).toMatchObject([{ jit: 'off' }]);
    expect(await executor(engine).executeRaw(jitUnderRule())).toMatchObject([{ jit: 'off' }]);
    expect((await executor(engine).run(sqlFragment`${trustedSql(jitUnderRule())}`, { jitOff: false })).rows).toMatchObject([{ jit: 'on' }]);
    expect(await Promise.all(Array.from({ length: 12 }, () => plainJit(engine)))).toEqual(Array(12).fill('on'));
  });

  test('stays what a caller\'s transaction set', async () => {
    await engine.transaction(async tx => {
      expect(await tx.executeRaw(jitUnderRule())).toMatchObject([{ jit: 'on' }]);
      expect(await plainJit(tx)).toBe('on');
      await tx.executeRaw('SET LOCAL jit = off');
      expect(await tx.executeRaw(jitUnderRule())).toMatchObject([{ jit: 'off' }]);
      expect(await plainJit(tx)).toBe('off');
    });
    expect(await plainJit(engine)).toBe('on');
  });

  test('changes no answer: the owner, another member and a caller without a member get the same from every read, with it and without it', async () => {
    const pages: Array<[string, Record<string, unknown>]> = [
      ['notes/a', {}], ['notes/b', {}], ['notes/marked-private', { visibility: 'private' }], ['notes/marked-for-alice', { readable_by: ['member:alice-example'] }],
      ['notes/marked-for-bob', { readable_by: ['member:bob-example'] }], ['people/carol-example', {}], ['people/marked-private-person', { visibility: 'private' }],
    ];
    for (const [slug, frontmatter] of pages) await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, frontmatter) VALUES ('default', $1, $2, $1, 'Body.', '', $3::text::jsonb)`,
      [slug, slug.startsWith('people/') ? 'person' : 'note', JSON.stringify(frontmatter)]);
    await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source) SELECT f.id, t.id, 'mentions', '', 'markdown' FROM pages f, pages t WHERE f.slug = 'notes/a' AND t.slug LIKE 'notes/marked-%'`);
    const tokens: Record<string, string> = {};
    for (const who of ['alice-example', 'bob-example', 'unbound']) {
      const minted = await mintLegacyToken(engine, { name: who, scopes: ['read', 'admin'], takesHolders: ['world'], sourceGrant: ['default'] });
      tokens[who] = minted.token;
      if (who === 'unbound') { await readsUnscopedOnPurpose(engine, minted.id); continue; }
      await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [who]);
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: who });
    }
    await setOwner(engine, 'alice-example');
    const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
    const marked: Record<string, string[]> = {};
    for (const [who, token] of Object.entries(tokens)) {
      const auth = await provider.verifyAccessToken(token);
      const seen = new Set<string>();
      for (const [name, args] of READS) {
        const read = async (on: BrainEngine) => {
          const out = await dispatchToolCall(on, name, args, { remote: true, transport: 'http', sourceId: 'default', auth } as never);
          expect(out.isError, `${who} ${name}: ${out.content[0]?.text}`).toBeFalsy();
          // The recency score falls with every millisecond between two calls.
          return out.content.map(c => c.text).join('\n').replace(/"score":([\d.]+)/g, (_, score) => `"score":${Number(score).toFixed(3)}`);
        };
        const withSetting = await read(engine);
        // A read inside a caller's transaction keeps the server's setting, as every read did before.
        expect(withSetting, `${who} ${name}`).toEqual(await engine.transaction(tx => read(tx)));
        for (const [slug] of pages) if (slug.includes('marked') && withSetting.includes(slug)) seen.add(slug);
      }
      marked[who] = [...seen].sort();
    }
    expect(marked).toEqual({
      'alice-example': ['notes/marked-for-alice', 'notes/marked-private', 'people/marked-private-person'], 'bob-example': ['notes/marked-for-bob'], unbound: [],
    });
  }, 180_000);

  test('is off in the read transaction of a source-scope binding (RLS), and back on after it', async () => {
    const seen: string[] = [];
    const proto = PostgresEngine.prototype as unknown as { runUnsafe: (conn: { unsafe: (sql: string) => Promise<Jit> }, sql: string, ...rest: unknown[]) => Promise<unknown> };
    const run = proto.runUnsafe;
    proto.runUnsafe = async function (conn, sql, ...rest) {
      if (carriesPageRule(sql)) seen.push((await conn.unsafe(`SELECT current_setting('jit') AS jit`))[0]!.jit);
      return run.call(this, conn, sql, ...rest);
    };
    try {
      await withEnv({ GBRAIN_RLS_SCOPE_BINDING: '1' }, async () => {
        const bound = new PostgresEngine();
        await bound.connect({ engine: 'postgres', database_url: databaseUrl, poolSize: 1 } as never);
        try {
          await bound.listPages({ sourceIds: ['default'], excludePrivate: true, limit: 5 });
          await bound.findPages({ sourceIds: ['default'], pattern: parseFindPattern('notes/*'), limit: 5, excludeSlugPrefixes: [], untrusted: { excludePrivate: true } });
          await withReadDeadline(Date.now() + 30_000, () => bound.listPages({ sourceIds: ['default'], excludePrivate: true, limit: 5 }));
          expect(seen).toEqual(['off', 'off', 'off']);
          expect(await plainJit(bound)).toBe('on');
        } finally { await bound.disconnect(); }
      });
    } finally { proto.runUnsafe = run; }
  }, 60_000);
});

const pooled = process.env.GBRAIN_PGBOUNCER_URL;
describe.skipIf(!pooled)('behind a transaction-mode PgBouncer', () => {
  test('the setting never reaches another client of the same server connection', async () => {
    const url = new URL(pooled!); url.search = '?prepare=false';
    const open = async () => { const e = new PostgresEngine(); await e.connect({ engine: 'postgres', database_url: url.toString(), poolSize: 1 }); return e; };
    const [reader, other] = [await open(), await open()];
    const statement = `SELECT current_setting('jit') AS jit, pg_backend_pid() AS pid, NULL::text AS page_readers FROM (SELECT NULL::text AS page_readers) p WHERE p.page_readers IS NULL`;
    const setting = `SELECT current_setting('jit') AS jit, pg_backend_pid() AS pid`;
    try {
      const pids = new Set<number>(), others = new Set<number>();
      for (let i = 0; i < 20; i++) {
        const [[ruled], [next]] = await Promise.all([reader.executeRaw<{ jit: string; pid: number }>(statement), other.executeRaw<{ jit: string; pid: number }>(setting)]);
        const [after] = await other.executeRaw<{ jit: string; pid: number }>(setting);
        expect([ruled!.jit, next!.jit, after!.jit]).toEqual(['off', 'on', 'on']);
        pids.add(ruled!.pid); others.add(after!.pid);
      }
      expect([...others].some(pid => pids.has(pid))).toBe(true);
    } finally { await reader.disconnect(); await other.disconnect(); }
  }, 60_000);
});
