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
import { attestRightFrom } from '../src/core/access/actor-model.ts';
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

    test('a token that may only read goes on reading its other sources', () => withEnv({ GBRAIN_HOME: home }, async () => {
      await add('first'); await page('first');
      const { token: key } = await mintLegacyToken(engine, { name: 'only-reads', scopes: ['read'], takesHolders: ['world'], sourceGrant: ['first', 'other'] });
      await deleteSourceRow(engine, 'first');
      await add('first'); await page('first');
      expect([await reads(engine, key, 'first'), await reads(engine, key, 'other')]).toEqual([false, true]);
      const [row] = await engine.executeRaw<Record<string, unknown>>("SELECT * FROM access_tokens WHERE name = 'only-reads'");
      expect(grantFromTokenRow(row!)).toMatchObject({ sources: { kind: 'federated', readSources: ['other'] }, drift: [] });
    }), 60_000);

    test('a personal source belongs to the member bound to this one', () => withEnv({ GBRAIN_HOME: home }, async () => {
      for (const id of ['alice-example', 'bob-example', 'charlie-example']) await addMember(engine, id);
      await add('notes');
      await bindMemberSource(engine, 'alice-example', 'notes');
      expect((await bindMemberSource(engine, 'charlie-example', 'notes')).owners).toEqual(['alice-example', 'charlie-example']);
      await deleteSourceRow(engine, 'notes');
      await add('notes');
      expect((await bindMemberSource(engine, 'bob-example', 'notes')).owners).toEqual(['bob-example']);
      await bindMemberSource(engine, 'alice-example', 'notes');
      await deleteSourceRow(engine, 'notes');
      await add('notes');
      expect((await bindMemberSource(engine, 'alice-example', 'notes', { dryRun: true })).owners).toEqual(['alice-example']);
      expect(await bindMemberSource(engine, 'alice-example', 'notes')).toMatchObject({ owners: ['alice-example'], applied: true });
      expect(await bindMemberSource(engine, 'alice-example', 'notes')).toMatchObject({ owners: ['alice-example'], changed: false });
      await engine.executeRaw("INSERT INTO access_member_sources (member_id, source_id, created_at) VALUES ('charlie-example', 'notes', now() - interval '1 day')");
      expect(await bindMemberSource(engine, 'alice-example', 'notes')).toMatchObject({ owners: ['alice-example'], applied: true });
      expect((await engine.executeRaw("SELECT member_id FROM access_member_sources WHERE source_id = 'notes'")).length).toBe(1);
    }), 60_000);

    test('a token whose stored grants disagree about sources is left with none, and any other token loses only this one', () => withEnv({ GBRAIN_HOME: home }, async () => {
      await add('gone');
      for (const name of ['drift-sources', 'drift-takes', 'drift-copy']) await token(engine, name, ['other', 'gone']);
      const edit = (name: string, axis: string, value: string) => engine.executeRaw('UPDATE access_tokens SET permissions = permissions || jsonb_build_object($2::text, $3::text::jsonb) WHERE name = $1', [name, axis, value]);
      await edit('drift-sources', 'source_id', '["other"]');
      await edit('drift-takes', 'takes_holders', '["world","alice-example"]');
      await edit('drift-copy', 'source_id', '["gone","other"]');
      await deleteSourceRow(engine, 'gone');
      const rows = await engine.executeRaw<Record<string, any>>("SELECT * FROM access_tokens WHERE name LIKE 'drift-%' ORDER BY name");
      expect(rows.map(row => [row.federated_read, row.permissions.source_id])).toEqual([[[], []], [[], []], [['other'], ['other']]]);
      expect(rows.map(row => grantFromTokenRow(row).drift)).toEqual([[], [], ['takes-holders']]);
      expect(rows.map(row => grantFromTokenRow(row).sources.kind)).toEqual(['none', 'none', 'federated']);
      expect(rows[2]!.permissions.takes_holders).toEqual(['world', 'alice-example']);
    }), 60_000);

    test('a scope source leaves the key that wrote its memory, and that key gains nothing', () => withEnv({ GBRAIN_HOME: home }, async () => {
      for (const id of ['scope-a', 'scope-b']) await add(id);
      await token(engine, 'scope-one', ['scope-a']); await token(engine, 'scope-two', ['other', 'scope-a', 'scope-b']);
      await engine.executeRaw(`UPDATE access_tokens SET attest_actor = 'qm', attest_ops = ARRAY['memory_write','search'], attest_read = 'person',
        attest_sources = CASE WHEN name = 'scope-one' THEN ARRAY['scope-a'] ELSE ARRAY['scope-a','scope-b'] END WHERE name LIKE 'scope-%'`);
      const right = async (name: string) => { const [row] = await engine.executeRaw<Record<string, unknown>>('SELECT * FROM access_tokens WHERE name = $1', [name]); return attestRightFrom(row, 'legacy', null); };
      const before = await right('scope-one');
      await deleteSourceRow(engine, 'scope-a');
      expect(await right('scope-one')).toEqual({ ...before!, sources: null });
      expect(await right('scope-two')).toEqual({ system: 'qm', ops: ['memory_write'], sources: ['scope-b'] });
    }), 60_000);

    if (backend === 'postgres') for (const first of ['key', 'source'] as const) test(`${first === 'key' ? 'a grant change' : 'a write'} under way at the same time leaves no key on the removed source`, () => withEnv({ GBRAIN_HOME: home }, async () => {
      const source = `busy-${first}`;
      await add(source);
      const { token: key } = await token(engine, source, ['other', source]);
      const steps = [`SELECT id FROM access_tokens WHERE name = '${source}' FOR ${first === 'key' ? 'UPDATE' : 'SHARE'}`, `SELECT id FROM sources WHERE id = '${source}' FOR SHARE`];
      if (first === 'source') steps.reverse();
      let locked!: () => void;
      const underWay = new Promise<void>(resolve => { locked = resolve; });
      const other = engine.transaction(async tx => {
        await tx.executeRaw(steps[0]!);
        locked();
        await Bun.sleep(400);
        await tx.executeRaw(steps[1]!);
      });
      await underWay;
      const [change, removal] = await Promise.allSettled([other, deleteSourceRow(engine, source)]);
      if (first === 'source') expect([change.status, removal]).toEqual(['fulfilled', { status: 'fulfilled', value: true }]);
      // Postgres ends one of the two and undoes it whole; the same command again finishes a removal it ended.
      if (removal.status === 'rejected') {
        expect(change.status).toBe('fulfilled');
        expect(await deleteSourceRow(engine, source)).toBe(true);
      }
      await add(source); await page(source);
      expect(await reads(engine, key, source)).toBe(false);
    }), 60_000);

    test('a client on a brain whose upgrade is not finished gains no source', () => withEnv({ GBRAIN_HOME: home }, async () => {
      await engine.executeRaw("UPDATE access_members SET disabled_at = now()");
      for (const id of ['late', 'early']) await add(id);
      const one = await client(engine, 'late-one', 'early', ['late']), two = await client(engine, 'late-two', 'other', ['other', 'late']);
      await engine.executeRaw('ALTER TABLE oauth_clients DROP COLUMN source_grant');
      await deleteSourceRow(engine, 'late');
      // serve --http refuses every call of a client left without scopes.
      expect((await provider(engine).verifyAccessToken(one)).scopes).toEqual([]);
      expect(await reads(engine, two, 'other')).toBe(true);
      const rows = await engine.executeRaw<{ federated_read: string[] }>("SELECT federated_read FROM oauth_clients WHERE client_name LIKE 'late-%' ORDER BY client_name");
      expect(rows.map(row => row.federated_read)).toEqual([['late'], ['other']]);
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
