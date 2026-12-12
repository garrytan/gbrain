/**
 * What a refused page write says back about the checkout, for a local `gbrain put_page --as <member>` preview. The write
 * is admitted and prepared with the local CLI's write trust, so its file-target refusals were worded for the host
 * operator: the Git LFS refusal named the file's path in the checkout, and the refusal of a page whose file sync holds
 * is built with the held path in its detail on the local branch; its reply and stored receipt carry only the generic hold text, which a
 * control row pins for all three callers.
 * Controls on every row: the member's remote key (the shape the preview must equal) and the trusted local caller (which
 * keeps the path).
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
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
import { writeGitHold } from '../src/core/persistence/sync-holds.ts';
import { operations } from '../src/core/operations.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { asText } from './helpers/as-cli.ts';
import { asCliCallDetail } from './helpers/as-cli-detail.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const page = (title: string) => `---\ntype: note\ntitle: ${title}\n---\n\nLarge body.\n`;
const setup = ({ root }: { root: string }) => {
  writeFileSync(join(root, '.gitattributes'), 'lfs/** filter=lfs diff=lfs merge=lfs -text\n');
  durableGitRepo(root, ['.gitattributes']);
};

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

async function members(engine: BrainEngine): Promise<Caller> {
  for (const m of [OWNER, MEMBER]) await addMember(engine, m);
  await setOwner(engine, OWNER);
  const minted = await mintLegacyToken(engine, { name: 'git-refusal-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
  return { token: '', clientId: 'git-refusal-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
    sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
}

for (const backend of testBackends()) describe(`--as page write refusals about the checkout (${backend})`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  test('the Git LFS refusal names the page, not the checkout path, for --as, as for the member\'s key', () => managedBrain(async ({ engine, root }) => {
    const bob = await members(engine);
    await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
    const put = (who: string) => ({ slug: `lfs/zq-${who}`, content: page(`Big ${who}`), request_id: randomUUID(), wait_ms: 30_000 });
    __resetPrivateVisibilityCacheForTests();
    const seen = {
      remote: asText(await dispatchToolCall(engine, 'put_page', put('remote'), { remote: true, transport: 'http', auth: bob, sourceId: 'default' })),
      as: asText(await asCliCallDetail(engine, MEMBER, 'put_page', put('as'))),
      local: asText(await dispatchToolCall(engine, 'put_page', put('local'), { remote: false, sourceId: 'default' })),
    };
    for (const who of ['remote', 'as', 'local'] as const) expect(seen[who]).toContain('git_lfs_not_enabled');
    const stored = await engine.executeRaw<{ slug: string; error_message: string | null }>("SELECT slug, error_message FROM persistence_requests WHERE slug LIKE 'notes/zqheld-%' AND state <> 'committed' ORDER BY slug");
    const names = (t: string, who: string) => t.includes(`lfs/zq-${who}.md`);
    expect({ remote: names(seen.remote, 'remote'), as: names(seen.as, 'as'), local: names(seen.local, 'local') }).toEqual({ remote: false, as: false, local: true });
    expect(root.length).toBeGreaterThan(0);
  }, { databaseUrl, setup }), 180_000);
  test('control: the refusal of a page whose file sync holds never carries the held path, key or fingerprint, for any caller, and is stored the same', () => managedBrain(async ({ engine, ctx, root }) => {
    const bob = await members(engine);
    await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
    const putOp = operations.find(op => op.name === 'put_page')!;
    const [source] = await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'");
    for (const who of ['remote', 'as', 'local']) await putOp.handler(ctx, { slug: `notes/zqheld-${who}`, content: page(`Held ${who}`), request_id: randomUUID(), wait_ms: 30_000 });
    await settleManagedGitEffects(engine);
    for (const who of ['remote', 'as', 'local']) {
      const path = `notes/zqheld-${who}.md`;
      appendFileSync(join(root, path), '\nEdited by hand.\n');
      const snapshot = (await engine.readPageSnapshot(`notes/zqheld-${who}`, { sourceId: 'default' }))!;
      await engine.transaction(tx => writeGitHold(tx, { source_id: 'default', incarnation: source!.incarnation, path, source_path: path, slug: `notes/zqheld-${who}`,
        page_id: Number(snapshot.page.id), code: 'file_drift', message: `${path} is held: file drift (both)`, upstream_version: null, observed_at: new Date().toISOString(),
        run_id: null, mode: 'managed', meta: { recovery_version: 1, side: 'both', page_revision: snapshot.revision } }));
    }
    const revisions: Record<string, string> = {};
    for (const who of ['remote', 'as', 'local']) revisions[who] = (await engine.readPageSnapshot(`notes/zqheld-${who}`, { sourceId: 'default' }))!.revision;
    const edit = (who: string) => ({ slug: `notes/zqheld-${who}`, content: page(`Held ${who} again`), request_id: randomUUID(), wait_ms: 30_000, expected_revision: revisions[who] });
    __resetPrivateVisibilityCacheForTests();
    const seen = {
      remote: asText(await dispatchToolCall(engine, 'put_page', edit('remote'), { remote: true, transport: 'http', auth: bob, sourceId: 'default' })),
      as: asText(await asCliCallDetail(engine, MEMBER, 'put_page', edit('as'))),
      local: asText(await dispatchToolCall(engine, 'put_page', edit('local'), { remote: false, sourceId: 'default' })),
    };
    for (const who of ['remote', 'as', 'local'] as const) expect(seen[who]).toContain('source_changed');
        const stored = await engine.executeRaw<{ slug: string; error_message: string | null }>("SELECT slug, error_message FROM persistence_requests WHERE slug LIKE 'notes/zqheld-%' AND state <> 'committed' ORDER BY slug");
    const names = (t: string, who: string) => t.includes(`notes/zqheld-${who}.md`) || t.includes('fingerprint');
    expect({ remote: names(seen.remote, 'remote'), as: names(seen.as, 'as'), local: names(seen.local, 'local') }).toEqual({ remote: false, as: false, local: false });
    expect(stored.map(r => r.error_message)).toHaveLength(3);
    expect(new Set(stored.map(r => r.error_message)).size).toBe(1);
  }, { databaseUrl, setup }), 240_000);
  test('a replayed failed write is not told which build its owner ran on, for --as, as for the member\'s key', () => managedBrain(async ({ engine, root }) => {
    expect(root.length).toBeGreaterThan(0);
    const bob = await members(engine);
    await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
    const params = (who: string) => ({ slug: `lfs/zqbuild-${who}`, content: page(`Build ${who}`), request_id: requestIds[who], wait_ms: 30_000 });
    const requestIds: Record<string, string> = { remote: randomUUID(), as: randomUUID(), local: randomUUID() };
    const run = (who: string) => who === 'remote' ? dispatchToolCall(engine, 'put_page', params(who), { remote: true, transport: 'http', auth: bob, sourceId: 'default' })
      : who === 'as' ? asCliCallDetail(engine, MEMBER, 'put_page', params(who)) : dispatchToolCall(engine, 'put_page', params(who), { remote: false, sourceId: 'default' });
    __resetPrivateVisibilityCacheForTests();
    for (const who of ['remote', 'as', 'local']) await run(who);
    for (const who of ['remote', 'as', 'local']) {
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol', '2', true)");
        await tx.executeRaw(`UPDATE persistence_requests SET error_detail = jsonb_set(COALESCE(error_detail, '{}'::jsonb), '{attempt}', '{"consumer_version":"0.0.1-old"}'::jsonb) WHERE request_id=$1::uuid`, [requestIds[who]]);
      });
    }
    const seen = { remote: asText(await run('remote')), as: asText(await run('as')), local: asText(await run('local')) };
    const names = (t: string) => t.includes('0.0.1-old');
    expect({ remote: names(seen.remote), as: names(seen.as), local: names(seen.local) }).toEqual({ remote: false, as: false, local: true });
  }, { databaseUrl, setup }), 240_000);
});
