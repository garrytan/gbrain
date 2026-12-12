/**
 * What a refused fact withdrawal says back about the checkout, for a local `gbrain forget_fact <id> --as <member>`
 * preview. Striking a fact edits the file of the page that carries it, and the write keeps the CLI's trust, so the
 * file-target refusal (here: the page's file falls under a Git LFS rule that is not opted in) was worded for the host
 * operator and named the file's path in the checkout, where the member's key is told only the page.
 * Controls on every row: the member's remote key (the shape the preview must equal) and the trusted local caller
 * (which keeps the path).
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { asText } from './helpers/as-cli.ts';
import { asCliCallDetail } from './helpers/as-cli-detail.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const PAGE = `people/${MEMBER}`;
const setup = ({ root }: { root: string }) => {
  writeFileSync(join(root, '.gitattributes'), 'people/** filter=lfs diff=lfs merge=lfs -text\n');
  durableGitRepo(root, ['.gitattributes']);
};

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

async function members(engine: BrainEngine): Promise<Caller> {
  for (const m of [OWNER, MEMBER]) await addMember(engine, m);
  await setOwner(engine, OWNER);
  const minted = await mintLegacyToken(engine, { name: 'forget-file-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'forget-file-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
}

for (const backend of testBackends()) describe(`--as fact withdrawal refusals about the checkout (${backend})`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  test('the Git LFS refusal of a withdrawal names the page, not the checkout path, for --as, as for the member\'s key', () => managedBrain(async ({ engine }) => {
    const bob = await members(engine);
    const remoteCtx = { remote: true, transport: 'http' as const, auth: bob, sourceId: 'default' };
    const put = await dispatchToolCall(engine, 'put_page', { slug: PAGE, content: '---\ntype: person\ntitle: Bob\n---\n\nBob.\n', request_id: randomUUID(), wait_ms: 30_000 }, { remote: false, sourceId: 'default' });
    expect(asText(put)).toContain('committed');
    __resetPrivateVisibilityCacheForTests();
    const saved = asText(await dispatchToolCall(engine, 'remember', { fact: 'Bob keeps a zqforgetfact beehive', entity: PAGE, share: true, provenance: 'test', request_id: randomUUID() }, remoteCtx));
    expect(saved).toContain('committed');
    await settleManagedGitEffects(engine);
    const [fact] = await engine.executeRaw<{ id: number | string }>("SELECT id FROM facts WHERE fact LIKE '%zqforgetfact%' AND expired_at IS NULL");
    expect(fact).toBeDefined();
    await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
    const forget = () => ({ id: Number(fact!.id), request_id: randomUUID() });
    __resetPrivateVisibilityCacheForTests();
    const seen = {
      remote: asText(await dispatchToolCall(engine, 'forget_fact', forget(), remoteCtx)),
      as: asText(await asCliCallDetail(engine, MEMBER, 'forget_fact', forget())),
      local: asText(await dispatchToolCall(engine, 'forget_fact', forget(), { remote: false, sourceId: 'default' })),
    };
    for (const who of ['remote', 'as', 'local'] as const) expect({ who, text: seen[who].slice(0, 160) }).toMatchObject({ who, text: expect.stringContaining('git_lfs_not_enabled') });
    const names = (t: string) => t.includes(`${PAGE}.md`);
    expect({ remote: names(seen.remote), as: names(seen.as), local: names(seen.local) }).toEqual({ remote: false, as: false, local: true });
  }, { databaseUrl, setup }), 240_000);
});
