/** A brain with a member, a nightly cleanup and the pages command, for the tests of the owner's kept copies (src/core/persistence/kept-pages.ts). */
import { spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { runPages } from '../../src/commands/pages.ts';
import { bindCredential } from '../../src/core/access/members.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { runCycle } from '../../src/core/cycle.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import { operations } from '../../src/core/operations.ts';
import type { AuthInfo, OperationContext } from '../../src/core/ops/contract.ts';
import { withTrustPromotion } from '../../src/core/persistence/context.ts';
import { __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { age, unmanagedWhile } from './concept-rebuild-9653.ts';
import { managedBrain, settleManagedGitEffects } from './managed-brain.ts';
import { requirePostgresTestDatabase, type TestBackend } from './test-backends.ts';
import { withEnv } from './with-env.ts';

export const PAGE = 'notes/plan', OTHER = 'notes/other', PERSON = 'people/alice-example', CLAIM = 'Vault combination is QX7731';
export const note = (body: string, ...labels: string[]) => ['---', 'title: Plan', 'type: note', ...labels, 'tags: [alpha]', '---', body].join('\n');
export const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' });
export const gitSetup = ({ root }: { root: string }) => { git(root, 'init', '-q', '-b', 'main'); git(root, 'commit', '-q', '--allow-empty', '-m', 'start'); };

export interface Kept { id: number; slug: string; closed: boolean; limited: boolean; rows: Record<string, Array<Record<string, unknown>>> }
export interface KeptBrain {
  engine: BrainEngine; ctx: OperationContext; root: string;
  call(name: string, params: Record<string, unknown>): Promise<Record<string, any>>;
  put(slug: string, content: string): Promise<void>;
  raw<T = Record<string, unknown>>(fn: () => Promise<T>): Promise<T>;
  id(slug: string): Promise<number>;
  remove(slug: string): Promise<void>;
  night(): Promise<Record<string, any>>;
  cli(...args: string[]): Promise<Record<string, any>>;
  copies(slug?: string): Promise<Kept[]>;
  member(tool: string, params: Record<string, unknown>): Promise<string>;
}

async function member(engine: BrainEngine): Promise<AuthInfo> {
  for (const id of ['bob-example', 'owner-example']) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
  await setOwner(engine, 'owner-example');
  const minted = await mintLegacyToken(engine, { name: 'bob', scopes: ['read'], takesHolders: ['world'], sourceGrant: ['default'] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member: 'bob-example' });
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  return await provider.verifyAccessToken(minted.token) as unknown as AuthInfo;
}

export const keptBrain = (backend: TestBackend, managed: boolean, run: (at: KeptBrain) => Promise<void>) => managedBrain(async ({ engine, ctx, root }) => {
  const raw = <T>(fn: () => Promise<T>) => unmanagedWhile(engine, true, fn), as = <T>(fn: () => Promise<T>) => unmanagedWhile(engine, !managed, fn);
  const bob = await raw(() => member(engine));
  // Without a managed write owner the folder stays claimed, so a brain that never had one starts without it.
  if (!managed) await raw(() => engine.executeRaw("UPDATE sources SET local_path = NULL WHERE id = 'default'"));
  const at: KeptBrain = { engine, ctx, root, raw,
    call: (name, params) => as(async () => {
      const revision = typeof params.slug === 'string' && !('expected_revision' in params) ? (await engine.readPageSnapshot(params.slug, { sourceId: 'default', includeDeleted: true }))?.revision : undefined;
      return await operations.find(op => op.name === name)!.handler({ ...ctx, viaSubagent: false } as OperationContext, { request_id: randomUUID(), ...(revision ? { expected_revision: revision } : {}), ...params }) as Record<string, any>;
    }),
    put: async (slug, content) => { await at.call('put_page', { slug, content }); },
    id: async slug => Number((await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'default' AND slug = $1", [slug]))[0]!.id),
    remove: async slug => { await at.call('delete_page', { slug }); if (managed) await settleManagedGitEffects(engine); await age(engine, slug, 100); },
    night: () => as(() => withEnv({ GBRAIN_CONSENT: undefined }, () => runCycle(engine, { brainDir: root, phases: ['purge'], sourceId: 'default' }))) as Promise<Record<string, any>>,
    cli: (...args) => as(async () => {
      const lines: string[] = [], log = spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { lines.push(parts.join(' ')); });
      try { await runPages(engine, [...args, '--json']); } finally { log.mockRestore(); }
      return JSON.parse(lines.join('\n')) as Record<string, any>;
    }),
    copies: async slug => {
      const { kept } = await at.cli('kept', ...(slug ? [slug] : [])) as { kept: Kept[] };
      const full: Kept[] = [];
      for (const copy of kept) full.push(await at.cli('kept', 'show', String(copy.id)) as unknown as Kept);
      return full;
    },
    member: async (tool, params) => {
      __resetPrivateVisibilityCacheForTests();
      return (await dispatchToolCall(engine, tool, params, { remote: true, transport: 'http', auth: bob, sourceId: 'default', takesHoldersAllowList: ['world'] })).content.map(part => part.text).join(' ');
    } };
  await run(at);
}, { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined, setup: gitSetup });

/** A page with an older version, a take held by someone, a timeline entry, raw data, a fact, a stored file and a link to it. */
export const fill = async (at: KeptBrain, ...labels: string[]): Promise<number> => {
  const { engine, raw } = at;
  await at.put(PAGE, note('The first draft.', ...labels));
  await at.put(PAGE, note(`The plan. ${CLAIM}.`, ...labels));
  await at.put(OTHER, `---\ntitle: Other\ntype: note\n---\nSee [[${PAGE}]].`);
  const id = await at.id(PAGE), other = await at.id(OTHER);
  await raw(async () => {
    await engine.addTakesBatch([{ page_id: id, row_num: 1, claim: 'A take on the plan', kind: 'take', holder: 'people/bob-example', weight: 0.7 }]);
    await engine.transaction(tx => withTrustPromotion(tx, 'user_confirmed', () => tx.executeRaw("UPDATE takes SET trust_tier = 'user_confirmed', write_principal_kind = 'local_cli', write_principal_id = 'writer-example' WHERE page_id = $1", [id])));
    await engine.addTimelineEntry(PAGE, { date: '2026-04-20', summary: 'The plan was made', source: 'test' }, { sourceId: 'default' });
    await engine.putRawData(PAGE, 'crm', { stage: 'raw canary' }, { sourceId: 'default' });
    const fact = await engine.insertFact({ fact: CLAIM, kind: 'fact', source: 'test', entity_slug: PERSON } as never, { source_id: 'default' });
    await engine.executeRaw('UPDATE facts SET source_markdown_slug = $2 WHERE id = $1', [fact.id, PAGE]);
    await engine.executeRaw(`INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash, metadata) VALUES ('default', $1, $2, 'plan.pdf', 'default/plan.pdf', 'abc', '{"storage":"local","attached_sha256":"abc"}')`, [PAGE, id]);
    await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context) VALUES ($1, $2, 'mentions', 'See the plan') ON CONFLICT DO NOTHING`, [other, id]);
  });
  return id;
};
