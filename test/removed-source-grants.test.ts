/**
 * 1. Protects: removing a source takes it out of every live key that names it, on a classic and a managed brain, so a
 *    later source with the same id starts with no reader but the ones granted then. Other sources of a key stay, no
 *    source it only read becomes one it writes to, and a personal source belongs to the member bound to this one.
 * 2. Fails when: a removal path leaves the id in a grant, or narrowing a key widens it.
 * 3. Existing coverage: OAuth clients whose write source is removed (source_referenced).
 * 4. Real seams: tokens and clients made by the token service, verified by the serve --http verifier, dispatched through MCP dispatch.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { addMember } from '../src/core/access/members.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';
import { purgeExpiredSources } from '../src/core/destructive-guard.ts';
import { grantFromTokenRow } from '../src/core/grants/model.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { runManagedSourceLifecycle } from '../src/core/persistence/source-lifecycle.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { deleteSourceRow } from '../src/core/source-delete.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

const provider = (engine: BrainEngine) => new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
const token = (engine: BrainEngine, name: string, sourceGrant: string[]) => mintLegacyToken(engine, { name, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant });
async function client(engine: BrainEngine, name: string, write: string, reads: string[]) {
  const c = await provider(engine).registerClientManual(name, ['client_credentials'], 'read write', [], write, reads);
  return (await provider(engine).exchangeClientCredentials(c.clientId, c.clientSecret ?? '')).access_token;
}
async function call(engine: BrainEngine, bearer: string, op: string, params: Record<string, unknown>) {
  const auth = await provider(engine).verifyAccessToken(bearer) as unknown as AuthInfo;
  const out = await dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth, sourceId: auth.sourceId ?? 'default', takesHoldersAllowList: ['world'] } as never);
  return { ok: out.isError !== true, text: out.content.map(c => c.text).join('\n') };
}
const reads = async (engine: BrainEngine, bearer: string, source: string) => (await call(engine, bearer, 'get_page', { slug: 'notes/plan', source_id: source })).ok;

/** Keys of every shape, the removal, a new source with the old id, and what each key then does. */
async function removedAndReused(engine: BrainEngine, remove: () => Promise<unknown>, add: (id: string) => Promise<unknown>, page: (source: string) => Promise<unknown>) {
  const keys = {
    only: (await token(engine, 'only', ['team'])).token,
    writes: (await token(engine, 'writes', ['team', 'other'])).token,
    reads: (await token(engine, 'reads', ['other', 'team'])).token,
    clientReads: await client(engine, 'client-reads', 'other', ['other', 'team']),
    clientOnly: await client(engine, 'client-only', 'other', ['team']),
  };
  await page('team'); await page('other');
  for (const key of Object.values(keys)) expect(await reads(engine, key, 'team')).toBe(true);
  await remove();
  await add('team'); await page('team');
  const seen: Record<string, boolean[]> = {};
  for (const [name, key] of Object.entries(keys)) {
    const wrote = [];
    for (const source_id of ['team', 'other']) wrote.push((await call(engine, key, 'put_page', { slug: `notes/${name.toLowerCase()}`, content: '---\ntitle: New\ntype: note\n---\nNew.\n', source_id })).ok);
    seen[name] = [await reads(engine, key, 'team'), await reads(engine, key, 'other'), ...wrote];
  }
  // reads team, reads other, writes team, writes other
  expect(seen).toEqual({
    only: [false, false, false, false],
    writes: [false, false, false, false],
    reads: [false, true, false, true],
    clientReads: [false, true, false, true],
    clientOnly: [false, false, false, false],
  });
  const rows = await engine.executeRaw<Record<string, unknown>>('SELECT * FROM access_tokens ORDER BY name');
  expect(rows.map(row => grantFromTokenRow(row)).flatMap(grant => grant.drift)).toEqual([]);
}

for (const backend of testBackends()) {
  describe(`[${backend}] a removed source leaves no key behind`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const home = emptyHome();
    const add = (id: string) => engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}'::jsonb)`, [id]);
    const page = (sourceId: string) => importFromContent(engine, 'notes/plan', `---\ntitle: Plan\ntype: note\n---\nThe plan of ${sourceId}.\n`, { sourceId, noEmbed: true });

    beforeAll(async () => {
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
    }, 120_000);
    afterAll(() => close?.());

    test('removal on a classic brain', () => withEnv({ GBRAIN_HOME: home }, async () => {
      await add('team'); await add('other');
      await removedAndReused(engine, () => deleteSourceRow(engine, 'team'), add, page);
    }), 120_000);

    test('an expired archive that is purged', () => withEnv({ GBRAIN_HOME: home }, async () => {
      await add('old');
      const { token: key } = await token(engine, 'old-reader', ['old']);
      await engine.executeRaw("UPDATE sources SET archived = true, archived_at = now() - interval '9 days', archive_expires_at = now() - interval '1 day' WHERE id = 'old'");
      expect((await purgeExpiredSources(engine)).purged).toEqual(['old']);
      await add('old'); await page('old');
      expect(await reads(engine, key, 'old')).toBe(false);
    }), 60_000);

    test('a source that stays keeps its keys', () => withEnv({ GBRAIN_HOME: home }, async () => {
      await add('kept'); await page('kept');
      const { token: key } = await token(engine, 'kept-reader', ['kept']);
      expect(await deleteSourceRow(engine, 'kept', { expiredArchiveOnly: true })).toBe(false);
      expect(await reads(engine, key, 'kept')).toBe(true);
    }), 60_000);

    test('a token still on its permissions JSON', () => withEnv({ GBRAIN_HOME: home }, async () => {
      await add('json');
      for (const [name, stored] of [['json-one', 'json'], ['json-list', ['other', 'json']]] as const) {
        await token(engine, name, ['json']);
        await engine.executeRaw(`UPDATE access_tokens SET source_grant = NULL, source_id = NULL, federated_read = NULL, allowed_operations = NULL, takes_holders = NULL,
          permissions = jsonb_build_object('takes_holders', '["world"]'::jsonb, 'source_id', $2::text::jsonb) WHERE name = $1`, [name, JSON.stringify(stored)]);
      }
      await deleteSourceRow(engine, 'json');
      const rows = await engine.executeRaw<Record<string, unknown>>("SELECT * FROM access_tokens WHERE name LIKE 'json-%' ORDER BY name");
      expect(rows.map(row => grantFromTokenRow(row).sources)).toEqual([{ kind: 'federated', writeSource: 'other', readSources: ['other'] }, { kind: 'none' }]);
    }), 60_000);

    test('a personal source belongs to the member bound to this one', () => withEnv({ GBRAIN_HOME: home }, async () => {
      for (const id of ['alice-example', 'bob-example', 'charlie-example']) await addMember(engine, id);
      await add('notes');
      await bindMemberSource(engine, 'alice-example', 'notes');
      expect((await bindMemberSource(engine, 'charlie-example', 'notes')).owners).toEqual(['alice-example', 'charlie-example']);
      await deleteSourceRow(engine, 'notes');
      await add('notes');
      expect((await bindMemberSource(engine, 'bob-example', 'notes')).owners).toEqual(['bob-example']);
    }), 60_000);

    test('removal on a managed brain', () => managedBrain(async brain => {
      const home = mkdtempSync(join(tmpdir(), 'removed-source-'));
      try {
        let n = 0;
        const addManaged = (sourceId: string) => { const path = join(home, `${sourceId}-${n++}`); mkdirSync(path); return runManagedSourceLifecycle(brain.engine, { operation: 'add', sourceId, path } as never); };
        const put = async (source: string) => {
          const out = await dispatchToolCall(brain.engine, 'put_page', { slug: 'notes/plan', content: `---\ntitle: Plan\ntype: note\n---\nThe plan of ${source}.\n`, source_id: source }, { remote: false, sourceId: source } as never);
          expect(out.isError === true ? out.content[0]!.text : '').toBe('');
          await settleManagedGitEffects(brain.engine, source);
        };
        await addManaged('team'); await addManaged('other');
        await removedAndReused(brain.engine, () => runManagedSourceLifecycle(brain.engine, { operation: 'remove', sourceId: 'team', confirmDestructive: true } as never), addManaged, put);
      } finally { rmSync(home, { recursive: true, force: true }); }
    }, backend === 'postgres' ? { databaseUrl: process.env.DATABASE_URL! } : {}), 180_000);
  });
}
