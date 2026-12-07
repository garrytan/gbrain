/**
 * MF6 (reviewer finding, gemini-4-neon/carbon at bd7be94ff5): a remote core put_page's publication took the
 * registered sources FOR SHARE (coordinator.ts lockRegisteredSourceIds) and then the same rows FOR UPDATE
 * (lockSourceForUpdate / lockCoreSources) in the same transaction. A FOR SHARE holder that later asks FOR UPDATE
 * on rows another waiter holds deadlocks (Postgres 40P01): two writers both holding the SHARE each wait for the
 * other's SHARE before either can take the UPDATE — and the upgrade also jumped the plain id order
 * lockCoreSources keeps. The fix locks each source row once, in plain id order, at the strongest mode the write
 * needs.
 *
 * Arms: the trace pin runs on PGLite (mechanism pin; one connection cannot deadlock, so the sequence itself is
 * the evidence) and on Postgres. The concurrent deadlock test is Postgres only: PGLite is one connection (writes
 * serialize) and the Rust store admits one write transaction at a time, so neither can deadlock. The Rust arms
 * are not covered here.
 *
 * Real Postgres only (a second engine pool on the same database makes the concurrency real), like
 * test/access-folder-lock-order.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';

const SRC = 'work';
const SKIP_PG = !process.env.DATABASE_URL;

/** The sources-row row locks one engine took, in call order. */
interface SourceLockEvent { mode: 'share' | 'update'; ids: string[] }

/**
 * Records every sources-row lock the engine takes, through the typed lock members and the batched raw
 * statement lockCoreSources sends. The wrappers are installed on the engine instance, so the transaction
 * clones (Object.create of the engine) answer through them.
 */
function traceSourceLocks(engine: BrainEngine): { events: SourceLockEvent[]; restore: () => void } {
  const target = engine as unknown as Record<string, (...args: unknown[]) => unknown>;
  const events: SourceLockEvent[] = [];
  const originals: Array<[string, (...args: unknown[]) => unknown]> = [];
  const wrap = (name: string, record: (args: unknown[], result: unknown) => void) => {
    const original = target[name] as (...args: unknown[]) => unknown;
    originals.push([name, original]);
    target[name] = function (this: unknown, ...args: unknown[]) {
      const result = original.apply(this, args);
      if (result instanceof Promise) return result.then(resolved => { record(args, resolved); return resolved; });
      record(args, result);
      return result;
    };
  };
  wrap('lockRegisteredSourceIds', args => { events.push({ mode: 'share', ids: [...(args[0] as readonly string[])] }); });
  wrap('lockSourceForUpdate', args => { events.push({ mode: 'update', ids: [args[0] as string] }); });
  wrap('executeRaw', (args, result) => {
    const sql = args[0] as string;
    if (!/FROM sources\b/.test(sql) || !/FOR (SHARE|UPDATE)\b/.test(sql)) return;
    const params = args[1] as unknown[] | undefined;
    const first = params?.[0];
    const ids = Array.isArray(first) ? (first as string[]) : [first as string];
    // Only the coordinator's registered-sources statement is the SHARE that can upgrade (the preparation's
    // `WHERE id=$1 FOR SHARE` incarnation read is its own autocommit transaction, never the publication's).
    if (/FOR SHARE/.test(sql) && !/ANY\(\$1::text\[\]\)/.test(sql)) return;
    events.push({ mode: /FOR UPDATE/.test(sql) ? 'update' : 'share', ids: [...ids] });
  });
  return { events, restore: () => { for (const [name, original] of originals) target[name] = original; } };
}

/** A remote member token bound to `member` with a write grant on SRC, verified the way the transport does. */
async function remoteAuth(engine: BrainEngine, member: string): Promise<AuthInfo> {
  const minted = await mintLegacyToken(engine, { name: `k-${member}-mf6-${randomUUID().slice(0, 8)}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [SRC] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  return await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(minted.token) as unknown as AuthInfo;
}

/**
 * A remote caller cannot change a core marking (core_mark_owner_only), so the write is a content update
 * to an existing core page: the marking is carried unchanged and the publication still locks the core
 * write's sources (its own source and default, FOR UPDATE).
 */
async function seedCorePage(engine: BrainEngine, slug: string): Promise<string | null> {
  await engine.putPage(slug, { type: 'note', title: `Core ${slug}`, compiled_truth: `Core page ${slug}.`, timeline: '', frontmatter: { always_load: true } } as never, { sourceId: SRC });
  return (await engine.getPage(slug, { sourceId: SRC }) as unknown as { knowledge_revision?: string } | null)?.knowledge_revision ?? null;
}

/** A remote core put_page (a content update to the core page at `slug`) by the caller behind `auth`: 'written' or the error code. */
async function remoteCorePutPage(engine: BrainEngine, auth: AuthInfo, slug: string, baseRevision: string | null): Promise<string> {
  return await dispatchToolCall(engine, 'put_page',
    { slug, content: `---\ntitle: Core ${slug}\nalways_load: true\n---\nCore page ${slug}, revised.`, ...(baseRevision ? { expected_revision: baseRevision } : {}) },
    { remote: true, transport: 'http', auth, sourceId: SRC, takesHoldersAllowList: ['world'] })
    .then(out => out.isError ? String((JSON.parse(out.content.map(c => c.text).join('')) as { code?: unknown }).code) : 'written',
      (e: { code?: string }) => String(e.code));
}

async function seed(engine: BrainEngine): Promise<void> {
  await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [SRC]);
  await addMember(engine, 'bob-example');
}

describe('MF6: a remote core put_page locks its source rows once, in id order, at the strongest mode it needs', () => {
  test('the publication never takes a sources row FOR SHARE and then FOR UPDATE on it (trace, PGLite)', async () => {
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' } as never);
    await engine.initSchema();
    try {
      await seed(engine);
      const baseRevision = await seedCorePage(engine, 'core/one');
      const auth = await remoteAuth(engine, 'bob-example');
      const trace = traceSourceLocks(engine);
      let outcome: string;
      try { outcome = await remoteCorePutPage(engine, auth, 'core/one', baseRevision); } finally { trace.restore(); }
      expect(outcome).toBe('written');
      const lockEvents = trace.events.filter(e => e.ids.length > 0);
      expect(lockEvents.length).toBeGreaterThan(0);
      // Every sources-row lock names its ids in plain id order, and no id is locked FOR SHARE and then
      // FOR UPDATE later in the same publication (the upgrade that deadlocks two concurrent writers).
      const seenShare = new Set<string>();
      for (const event of lockEvents) {
        expect([...event.ids].sort()).toEqual(event.ids);
        if (event.mode === 'update') expect(event.ids.filter(id => seenShare.has(id))).toEqual([]);
        else for (const id of event.ids) seenShare.add(id);
      }
      // The core write takes its source and default FOR UPDATE (the strongest mode the write needs).
      expect(lockEvents.filter(e => e.mode === 'update').some(e => e.ids.includes(SRC) && e.ids.includes('default'))).toBe(true);
    } finally { await engine.disconnect(); }
  }, 120_000);

  const pg = SKIP_PG ? [] : [{ run: true }];
  test.skipIf(pg.length === 0)('two concurrent remote core put_page calls on Postgres land without a deadlock (40P01)', async () => {
    const { engine, databaseUrl, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 4, { collation: 'en_US' });
    const second = new PostgresEngine();
    await second.connect({ engine: 'postgres', database_url: databaseUrl, poolSize: 2 } as never);
    try {
      await seed(engine);
      const attempts = 6;
      const baseRevisions = new Map<string, string | null>();
      for (let i = 0; i < attempts; i++) for (const stem of [`pair-${i}-a`, `pair-${i}-b`]) baseRevisions.set(`core/${stem}`, await seedCorePage(engine, `core/${stem}`));
      const auth = await remoteAuth(engine, 'bob-example');
      // A bounded loop of concurrent pairs: both put_pages run at once on two pools. At the base the two
      // publications could each hold the registered sources FOR SHARE and then wait for the other's SHARE
      // to take the FOR UPDATE — 40P01. The fix takes the UPDATE-class lock once, in id order, so the pair
      // serializes and both land.
      let deadlocks = 0;
      for (let i = 0; i < attempts; i++) {
        const outcomes = await Promise.all([
          remoteCorePutPage(engine, auth, `core/pair-${i}-a`, baseRevisions.get(`core/pair-${i}-a`) ?? null),
          remoteCorePutPage(second, auth, `core/pair-${i}-b`, baseRevisions.get(`core/pair-${i}-b`) ?? null),
        ]);
        deadlocks += outcomes.filter(o => o.includes('deadlock')).length;
        expect(outcomes.every(o => o === 'written')).toBe(true);
      }
      expect(deadlocks).toBe(0);
    } finally { await second.disconnect(); await close(); }
  }, 300_000);
});
