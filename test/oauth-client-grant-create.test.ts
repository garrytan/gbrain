/**
 * A connection registered with a full grant (provisionHarnessGrant, POST /admin/api/grants) stores every axis of it:
 * the preview, the stored row and the register audit row hold one grant, and the token is verified against it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { provisionHarnessGrant } from '../src/commands/mcp-provision.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { ClientGrant, GrantPatch } from '../src/core/grants/model.ts';
import { readClientGrant } from '../src/core/grants/service.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'grant-create-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

for (const kind of process.env.DATABASE_URL ? ['pglite', 'postgres'] as const : ['pglite'] as const) {
  describe(`a new connection stores its whole grant (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        const lite = new PGLiteEngine();
        await lite.connect({});
        await lite.initSchema();
        engine = lite; close = () => lite.disconnect();
      }
      const page = await engine.putPage('people/alice-example', { type: 'person', title: 'Alice', compiled_truth: 'Alice', timeline: '', frontmatter: {} }, { sourceId: 'default' });
      await engine.addTakesBatch([
        { page_id: page.id, row_num: 1, claim: 'Runs Acme Example', kind: 'fact', holder: 'world', weight: 1 },
        { page_id: page.id, row_num: 2, claim: 'Likes Widget Co', kind: 'take', holder: 'brain', weight: 1 },
      ]);
    }, 120_000);
    afterAll(async () => { await disposePersistenceConsumer(engine); await close(); });

    const make = (name: string, patch: GrantPatch, dryRun = false) => withEnv({ GBRAIN_HOME: home }, () =>
      provisionHarnessGrant(engine, { name, harness: 'codex', url: 'https://brain.example.com/mcp', profile: 'memory-writer', patch, dryRun }, 'test'));
    const axes = (g: Partial<ClientGrant>) => ({ sourceId: g.sourceId, federatedRead: g.federatedRead, sourcesNone: g.sourcesNone ?? false,
      takesHolders: g.takesHolders ?? null, privatePages: g.privatePages ?? 'none', privateFacts: g.privateFacts ?? 'none' });
    async function created(name: string, patch: GrantPatch) {
      const preview = axes((await make(name, patch, true)).grant);
      const made = await make(name, patch);
      const clientId = made.grant.clientId;
      const [audit] = await engine.executeRaw<{ after_grant: Partial<ClientGrant> }>("SELECT after_grant FROM oauth_grant_audit WHERE client_id = $1 AND action = 'register'", [clientId]);
      expect(axes(await readClientGrant(engine, clientId))).toEqual(preview);
      expect(axes(audit.after_grant)).toEqual(preview);
      expect(preview).toMatchObject(patch);
      const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine) }).verifyAccessToken(made.credentials!.access_token!) as unknown as AuthInfo;
      return { auth, call: async (op: string, args: Record<string, unknown>) => (await dispatchToolCall(engine, op, args, { remote: true, transport: 'http',
        sourceId: auth.sourceId, auth, takesHoldersAllowList: auth.takesHoldersAllowList ?? ['world'] })).content[0].text };
    }

    test('takes holders: none, a list and the default', async () => {
      const list = { page_slug: 'people/alice-example' };
      const none = await created('holders-none', { takesHolders: [] });
      expect(none.auth.takesHoldersAllowList).toEqual([]);
      expect(await none.call('takes_list', list)).not.toContain('claim');
      const brain = await (await created('holders-brain', { takesHolders: ['brain'] })).call('takes_list', list);
      expect(brain).toContain('Likes Widget Co');
      expect(brain).not.toContain('Runs Acme Example');
      const plain = await (await created('holders-default', {})).call('takes_list', list);
      expect(plain).toContain('Runs Acme Example');
      expect(plain).not.toContain('Likes Widget Co');
    }, 120_000);

    test('no sources', async () => {
      const none = await created('sources-none', { sourcesNone: true, sourceId: null, federatedRead: [] });
      for (const [op, args] of [['get_page', { slug: 'people/alice-example' }], ['search', { query: 'Alice' }], ['put_page', { slug: 'notes/new-example', content: 'x' }]] as const) {
        expect({ op, error: JSON.parse(await none.call(op, args)).error }).toEqual({ op, error: 'permission_denied' });
      }
    }, 120_000);

    test('a switch that is not true or false is refused before anything is stored', async () => {
      for (const field of ['sourcesNone', 'readShared']) for (const dryRun of [true, false]) {
        await expect(make('switch-text', { [field]: 'true' } as unknown as GrantPatch, dryRun)).rejects.toMatchObject({ code: 'invalid_grant' });
      }
      expect(await engine.executeRaw("SELECT client_id FROM oauth_clients WHERE client_name = 'switch-text'")).toEqual([]);
    }, 60_000);

    test('private pages and private facts', async () => {
      const both = await created('private-both', { privatePages: 'granted_sources', privateFacts: 'granted_sources' });
      expect(both.auth).toMatchObject({ privatePages: { sources: ['default'] }, privateFacts: { sources: ['default'] } });
    }, 120_000);
  });
}
