/**
 * The refusal of a fact no holding page can carry (`git_home_required`, reason `facts_lane`), on a strict git-canonical
 * source whose page rule keeps an entity to its own readers. The trusted local CLI is told that "a page rule keeps it to
 * its own readers"; a member's key is not, since that tells it a rule exists on a page it may not read. A local
 * `gbrain remember --as <member>` must say what the member's key says. Three rows: the member's remote key (share: true
 * is what reaches the check; without it a member's fact goes to its own member page), the --as preview, and the
 * trusted local caller, who keeps the fuller sentence.
 */
import { spyOn, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { noGrantFederatedScope } from '../src/core/source-resolver.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { runAccessRules } from '../src/commands/access-rules.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain, type ManagedBrain } from './helpers/managed-brain.ts';
import { asCliCall } from './helpers/as-cli.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const ENTITY = 'people/zqstrict-example';
const MEMBER = 'alice-example';
const gitRepo = ({ root }: { root: string }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); };

async function addPageRule(engine: BrainEngine) {
  const spy = spyOn(console, 'log').mockImplementation(() => {});
  try { await runAccessRules(engine, 'rule', ['add', '--source', 'default', '--slug', ENTITY, '--readers', MEMBER, '--yes', '--json'], true); }
  finally { spy.mockRestore(); }
}

/** The member's own key, as test/strict-fallback-refusal-gst2635.test.ts builds it. */
async function memberKey(engine: BrainEngine) {
  await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1) ON CONFLICT DO NOTHING', [MEMBER]);
  const minted = await mintLegacyToken(engine, { name: `${MEMBER}-${randomUUID().slice(0, 6)}`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['default'] });
  await engine.executeRaw('UPDATE access_tokens SET member_id = $2 WHERE id = $1::uuid', [minted.id, MEMBER]);
  __resetPrivateVisibilityCacheForTests();
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  return async (op: string, params: Record<string, unknown>) => {
    const auth = await provider.verifyAccessToken(minted.token) as unknown as AuthInfo;
    const localFederated = await noGrantFederatedScope(engine, auth.hasSourceGrant, 'default');
    const out = await dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'],
      ...(localFederated ? { localFederatedSourceIds: localFederated } : {}) });
    return out.content.map(c => c.text).join('\n');
  };
}

const refusalOf = (text: string): { code: string | null; message: string | null } => ({
  code: /"(?:error|code)":\s*"([^"]+)"/.exec(text)?.[1] ?? null, message: /"message":\s*"((?:[^"\\]|\\.)*)"/.exec(text)?.[1] ?? null });

for (const backend of testBackends()) describe(`[${backend}] --as memory refusal of a fact with no holding page (${backend})`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const brain = (run: (brain: ManagedBrain) => Promise<void>) => managedBrain(async b => {
    await b.engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
    await run(b);
  }, { databaseUrl, setup: gitRepo });

  test('facts_lane: the --as preview is not told that a page rule keeps the entity to its own readers, as the member\'s key is not; the local caller is', () => brain(async b => {
    await addPageRule(b.engine);
    const remote = await memberKey(b.engine);
    const params = (who: string) => ({ request_id: randomUUID(), fact: `Zqstrict ${who} claim.`, provenance: 'chat 2026-11-13', entity: ENTITY });
    const seen = {
      remote: refusalOf(await remote('remember', { ...params('remote'), share: true })),
      as: refusalOf(JSON.stringify(await asCliCall(b.engine, MEMBER, 'remember', params('as')))),
      local: refusalOf(JSON.stringify(await operationsByName.remember!.handler(b.ctx, params('local')).catch((e: unknown) => ({ error: (e as { code?: string }).code, message: (e as Error).message })))),
    };
    expect(seen.remote.message).toContain('has no page, so no file in Git can hold its fact yet');
    expect(seen.local.message).toContain('so no file in Git can hold its fact yet');
    expect(seen.local.message).toContain('page rule keeps it to its own readers');
    expect(seen.remote.message).not.toContain('page rule keeps it');
    expect(seen.as.message).toBe(seen.remote.message);
  }), 300_000);
});
