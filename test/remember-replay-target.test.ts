/**
 * GBRA-2454: a fact refused while its page's file awaited import is saved again by the run that imports the file, as it was
 * first saved; one that only its own member can save says so instead. Managed brain with a durable Git repo, PGLite and Postgres, no providers.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { performSync } from '../src/commands/sync.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { lostCallerWrites } from '../src/core/repair/failed-writes.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const ALICE = 'alice-example', BOB = 'bob-example';
const ALICE_PAGE = `memory/members/${ALICE}`, BOB_PAGE = `people/${BOB}`, ACME = 'companies/acme-example';
const setup = ({ root }: { root: string }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); };
const sync = (engine: BrainEngine, root: string) => performSync(engine, { repoPath: root, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 });
const saved = async (engine: BrainEngine, fact: string) => await engine.executeRaw<{ visibility: string; page: string | null; entity_slug: string | null }>(
  'SELECT visibility, source_markdown_slug AS page, entity_slug FROM facts WHERE fact=$1 AND expired_at IS NULL', [fact]);

/** A member credential's `remember`, and pages a local writer seeds; `commitElsewhere` leaves a commit sync has not imported. */
async function callers({ engine, ctx, root }: ManagedBrain) {
  __resetPrivateVisibilityCacheForTests();
  for (const id of [ALICE, BOB]) await addMember(engine, id);
  for (const [slug, title] of [[ACME, 'Acme Example'], [BOB_PAGE, 'Bob Example']] as const) {
    await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: randomUUID(), content: `---\ntype: note\ntitle: ${title}\n---\n\nBody.\n` } });
  }
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const client = await provider.registerClientManual(`alice-${randomUUID().slice(0, 8)}`, ['client_credentials'], 'read write', [], 'default');
  await bindCredential(engine, { kind: 'client', id: client.clientId }, { member: ALICE });
  const token = (await provider.exchangeClientCredentials(client.clientId, client.clientSecret ?? '')).access_token;
  const remember = async (fact: string, extra: Record<string, unknown> = {}) => {
    const out = await dispatchToolCall(engine, 'remember', { fact, provenance: 'test', wait_ms: 30_000, ...extra }, { remote: true, transport: 'http',
      auth: await provider.verifyAccessToken(token) as unknown as AuthInfo, sourceId: 'default', takesHoldersAllowList: ['world'] });
    return { isError: out.isError === true, text: out.content.map(part => part.text).join('\n') };
  };
  const commitElsewhere = async (slug: string) => {
    await settleManagedGitEffects(engine);
    const file = join(root, `${slug}.md`);
    writeFileSync(file, `${readFileSync(file, 'utf8').trimEnd()}\n\nAdded through Git.\n`);
    git(root, 'add', '--', `${slug}.md`); git(root, 'commit', '-q', '-m', 'a commit not imported yet');
  };
  return { remember, commitElsewhere };
}

for (const backend of testBackends()) describe(`[${backend}] the page of a remember saved again after an import`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  test('a fact kept on a member\'s own page is not promised a replay, and its member saves it again', () => managedBrain(async brain => {
    const { engine, root } = brain, { remember, commitElsewhere } = await callers(brain);
    expect((await remember('Alice starts at nine', { entity: ACME })).isError).toBe(false);
    await commitElsewhere(ALICE_PAGE);
    const refused = await remember('Alice prefers the corner desk', { entity: ACME });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('pending_import');
    expect(refused.text).toContain('not eligible for automatic');
    expect(refused.text).not.toContain('do not save it again');
    expect((await sync(engine, root)).replayedRemembers).toMatchObject({ examined: 1, replayed: 0, skipped: 1 });
    expect(await lostCallerWrites(engine, ['default'])).toMatchObject({ lost: [], not_replayable: { unpinned_target: 1 } });
    expect(await saved(engine, 'Alice prefers the corner desk')).toEqual([]);
    expect((await remember('Alice prefers the corner desk', { entity: ACME })).isError).toBe(false);
    expect(await saved(engine, 'Alice prefers the corner desk')).toEqual([{ visibility: 'private', page: ALICE_PAGE, entity_slug: ACME }]);
    expect(readFileSync(join(root, `${ACME}.md`), 'utf8')).not.toContain('Alice');
  }, { databaseUrl, setup }), 180_000);

  test('a shared fact that waits for the owner still waits for the owner', () => managedBrain(async brain => {
    const { engine, root } = brain, { remember, commitElsewhere } = await callers(brain);
    const proposals = async () => (await engine.executeRaw<{ status: string }>("SELECT status FROM trust_proposals WHERE proposer='remember.share_held'")).map(row => row.status);
    await commitElsewhere(BOB_PAGE);
    expect((await remember('Bob moves to the harbor office', { entity: BOB_PAGE, share: true })).isError).toBe(true);
    expect((await sync(engine, root)).replayedRemembers).toMatchObject({ examined: 1, replayed: 1 });
    expect(await saved(engine, 'Bob moves to the harbor office')).toEqual([{ visibility: 'private', page: BOB_PAGE, entity_slug: BOB_PAGE }]);
    expect(await proposals()).toEqual(['pending']);
  }, { databaseUrl, setup }), 180_000);

  test('a fact saved with the default visibility follows a page the import made private', () => managedBrain(async brain => {
    const { engine, ctx, root } = brain, { commitElsewhere } = await callers(brain);
    await commitElsewhere(ACME);
    const local = (fact: string, visibility?: string) => dispatchToolCall(engine, 'remember', { fact, provenance: 'test', entity: ACME, ...(visibility ? { visibility } : {}) },
      { remote: false, sourceId: ctx.sourceId!, writeWaitMs: 30_000 } as never);
    expect([(await local('Acme ships on Mondays')).isError, (await local('Acme has two docks', 'world')).isError]).toEqual([true, true]);
    const file = join(root, `${ACME}.md`);
    writeFileSync(file, readFileSync(file, 'utf8').replace('type: note\n', 'type: note\nvisibility: private\n'));
    git(root, 'add', '--', `${ACME}.md`); git(root, 'commit', '-q', '-m', 'made private');
    expect((await sync(engine, root)).replayedRemembers).toMatchObject({ examined: 2, replayed: 2 });
    expect((await saved(engine, 'Acme ships on Mondays')).map(row => row.visibility)).toEqual(['private']);
    expect((await saved(engine, 'Acme has two docks')).map(row => row.visibility)).toEqual(['world']);
  }, { databaseUrl, setup }), 180_000);
});
