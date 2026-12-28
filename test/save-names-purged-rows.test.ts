/**
 * A save whose Markdown carries a purged fact or take leaves that row out. Its receipt must say so, by row number and
 * never by claim (a receipt is stored), and name `gbrain pages unpurge` only when a purge of that page is the reason.
 *
 * Synthetic data, no provider calls. PGLite, or Postgres when DATABASE_URL is set.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { FACTS_FENCE_BEGIN as FB, FACTS_FENCE_END as FE } from '../src/core/facts-fence.ts';
import { operationsByName } from '../src/core/operations.ts';
import { TAKES_FENCE_BEGIN as TB, TAKES_FENCE_END as TE } from '../src/core/takes-fence.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { readsUnscopedOnPurpose } from './helpers/reads-unscoped.ts';

const PG = process.env.DATABASE_URL;
const slug = 'people/alice-example';
const FACTS = ['Alice works at Acme', 'Alice likes tea'], TAKE = 'Acme will grow';
const page = (prose: string) => `---\ntitle: Alice Example\ntype: person\n---\n# Alice Example\n\n${prose}\n\n## Takes\n\n${TB}
| # | claim | kind | who | weight | since | source |
|---|---|---|---|---|---|---|
| 1 | ${TAKE} | bet | world | 0.70 | 2026-01 | memo |
${TE}\n\n## Facts\n\n${FB}
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|---|---|---|---|---|---|---|---|---|
| 1 | ${FACTS[0]} | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |
| 2 | ${FACTS[1]} | fact | 1.0 | world | medium | 2026-01-02 |  | manual |  |
${FE}\n`;
/** The page without its takes: a remote put_page may not carry any. */
const factsOnly = (text: string) => text.replace(/## Takes[\s\S]*(?=## Facts)/, '');

type Out = Record<string, any>;
const call = async (ctx: OperationContext, op: string, params: Out) =>
  operationsByName[op]!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Out>;
const revision = async (engine: BrainEngine) => (await engine.readPageSnapshot(slug, { sourceId: 'default' }))?.revision;
const save = async (engine: BrainEngine, ctx: OperationContext, content: string) =>
  call(ctx, 'put_page', { slug, content, expected_revision: await revision(engine) });
const live = async (engine: BrainEngine) =>
  (await engine.executeRaw<{ text: string }>('SELECT compiled_truth AS text FROM pages WHERE slug=$1', [slug]))[0]!.text;
const holds = async (engine: BrainEngine) => { const text = await live(engine); return [...FACTS, TAKE].map(claim => text.includes(claim)); };

async function purgePage(engine: BrainEngine, ctx: OperationContext): Promise<void> {
  expect((await call(ctx, 'delete_page', { slug, purge: true, expected_revision: await revision(engine) })).state).toBe('committed');
}

for (const remote of [false, true]) {
  test(`a page saved again after its purge names the rows left out (remote: ${remote})`, () => managedBrain(async ({ engine, ctx }) => {
    const writer = { ...ctx, remote } as OperationContext;
    const sent = (prose: string) => remote ? factsOnly(page(prose)) : page(prose);
    await save(engine, ctx, page('First text.'));
    await purgePage(engine, ctx);

    for (const prose of ['Second text.', 'Second text.', 'Third text.']) {
      const receipt = await save(engine, writer, sent(prose));
      const said = receipt.purged_rows_left_out;
      expect(said).toMatchObject({ fact_rows: [1, 2], fix: remote ? { argv: ['gbrain', 'get', slug, '--source-id', 'default'], actor: 'agent' }
        : { argv: ['gbrain', 'pages', 'unpurge', slug, '--source', 'default'], actor: 'user' } });
      expect(said.take_rows).toEqual(remote ? undefined : [1]);
      expect(said.message).toContain('fact rows 1, 2');
      for (const claim of [...FACTS, TAKE]) expect(JSON.stringify(receipt)).not.toContain(claim);
    }
    expect(await holds(engine)).toEqual([false, false, false]);

    await operationsByName.unpurge_page!.handler(ctx, { slug, source_id: 'default' });
    const back = await save(engine, ctx, page('Fourth text.'));
    expect(back.purged_rows_left_out).toBeUndefined();
    expect(await holds(engine)).toEqual([true, true, true]);
  }, { databaseUrl: PG }), 180_000);
}

test('only the owner learns that the page was purged; every other remote caller reads the same words either way', () => managedBrain(async ({ engine, ctx }) => {
  for (const id of ['owner-example', 'bob-example']) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
  await setOwner(engine, 'owner-example');
  const tokens: Out = {};
  for (const [name, member] of [['owner', 'owner-example'], ['bob', 'bob-example'], ['unbound', undefined]] as const) {
    const minted = await mintLegacyToken(engine, { name, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['default'] });
    tokens[name] = minted.token;
    if (member) await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
    else await readsUnscopedOnPurpose(engine, minted.id);
  }
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const said = async (who: string, prose: string) => {
    const auth = await provider.verifyAccessToken(tokens[who]) as unknown as AuthInfo;
    const out = await dispatchToolCall(engine, 'put_page', { slug, content: factsOnly(page(prose)), expected_revision: await revision(engine), request_id: randomUUID() },
      { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] });
    const text = out.content.map(c => c.text).join('\n');
    expect(out.isError, text.slice(0, 300)).toBeFalsy();
    for (const claim of FACTS) expect(text).not.toContain(claim);
    return JSON.parse(out.content[0]!.text).purged_rows_left_out as Out;
  };
  await save(engine, ctx, page('First text.'));
  for (const fact of FACTS) {
    const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1', [fact]);
    const dry = await call(ctx, 'purge_fact', { id: Number(row!.id), dry_run: true });
    expect((await call(ctx, 'purge_fact', { id: Number(row!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision })).state).toBe('committed');
  }
  const facts: Out = { bob: await said('bob', 'Second text.'), unbound: await said('unbound', 'Third text.') };
  expect(JSON.stringify(await said('owner', 'Fourth text.'))).not.toContain('unpurge');
  await engine.executeRaw('DELETE FROM fact_purges');
  await save(engine, ctx, page('Fifth text.'));
  await purgePage(engine, ctx);
  await save(engine, ctx, page('Back without its rows.'));
  for (const who of ['bob', 'unbound']) {
    const after = await said(who, `Text of ${who}.`);
    expect(after).toEqual(facts[who]);
    expect(after.fact_rows).toEqual([1, 2]);
    expect(JSON.stringify(after)).not.toContain('unpurge');
  }
  expect(await said('owner', 'Sixth text.')).toMatchObject({ fact_rows: [1, 2], fix: { argv: ['gbrain', 'pages', 'unpurge', slug, '--source', 'default'], actor: 'user' } });
}, { databaseUrl: PG }), 180_000);

test('a fact purged on its own is named without the unpurge command, also in a batch', () => managedBrain(async ({ engine, ctx }) => {
  const first = await save(engine, ctx, page('First text.'));
  expect(first.purged_rows_left_out).toBeUndefined();
  const [fact] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1', [FACTS[1]]);
  const purge = (params: Out) => call(ctx, 'purge_fact', { id: Number(fact!.id), ...params });
  const dry = await purge({ dry_run: true });
  expect((await purge({ confirm: dry.confirm_token, expected_revision: dry.expected_revision })).state).toBe('committed');

  const said = (await save(engine, ctx, page('Second text.'))).purged_rows_left_out;
  expect(said.fact_rows).toEqual([2]);
  expect(said.take_rows).toBeUndefined();
  expect(JSON.stringify(said)).not.toContain('unpurge');
  expect(await holds(engine)).toEqual([true, false, true]);

  const batch = await call(ctx, 'put_pages', { pages: [{ slug, content: page('Third text.'), expected_revision: await revision(engine) }] });
  expect(batch.pages[0]).toMatchObject({ state: 'committed', purged_rows_left_out: { fact_rows: [2] } });
}, { databaseUrl: PG }), 180_000);

test('after a purge of a fact and then of its page, the receipt does not promise that fact back', () => managedBrain(async ({ engine, ctx }) => {
  await save(engine, ctx, page('First text.'));
  const [fact] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1', [FACTS[1]]);
  const purge = (params: Out) => call(ctx, 'purge_fact', { id: Number(fact!.id), ...params });
  const dry = await purge({ dry_run: true });
  expect((await purge({ confirm: dry.confirm_token, expected_revision: dry.expected_revision })).state).toBe('committed');
  await purgePage(engine, ctx);

  const said = (await save(engine, ctx, page('Second text.'))).purged_rows_left_out;
  expect(said.fact_rows).toEqual([1, 2]);
  for (const text of [said.message, said.fix.user_message]) {
    expect(text).toContain('A row purged on its own stays out');
    expect(text).not.toContain('To have them back');
  }
  expect(said.fix.user_message).toContain('everything else that was purged with the page');

  await operationsByName.unpurge_page!.handler(ctx, { slug, source_id: 'default' });
  const back = await save(engine, ctx, page('Second text.'));
  expect(back.purged_rows_left_out.fact_rows).toEqual([2]);
  expect(JSON.stringify(back.purged_rows_left_out)).not.toContain('unpurge');
  expect(await holds(engine)).toEqual([true, false, true]);
}, { databaseUrl: PG }), 180_000);

test('the rows are numbered as the writer sent them, though the save renumbers the table', () => managedBrain(async ({ engine, ctx }) => {
  const table = (...rows: string[]) => `${FB}
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|---|---|---|---|---|---|---|---|---|
${rows.map((row, i) => `| ${i + 1} | ${row} | medium | 2026-01-01 |  | manual |  |`).join('\n')}
${FE}\n`;
  const world = (claim: string) => `${claim} | fact | 1.0 | world`;
  const text = (prose: string, facts: string, timeline = '') =>
    `---\ntitle: Alice Example\ntype: person\n---\n# Alice Example\n\n${prose}\n\n## Facts\n\n${facts}${timeline && `\n<!-- timeline -->\n\n${timeline}`}`;
  const purgeClaim = async (claim: string) => {
    const [fact] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1', [claim]);
    const purge = (params: Out) => call(ctx, 'purge_fact', { id: Number(fact!.id), ...params });
    const dry = await purge({ dry_run: true });
    expect((await purge({ confirm: dry.confirm_token, expected_revision: dry.expected_revision })).state).toBe('committed');
  };
  await save(engine, ctx, text('First text.', table('Alice keeps bees | fact | 1.0 | private', world(FACTS[1]!))));
  await purgeClaim(FACTS[1]!);

  const remote = await save(engine, { ...ctx, remote: true } as OperationContext, text('Second text.', table(world(FACTS[1]!), world(FACTS[0]!), world('Alice sails'))));
  expect(remote.purged_rows_left_out.fact_rows).toEqual([1]);
  expect(remote.purged_rows_left_out.message).toContain('fact row 1,');
  expect(await live(engine)).toContain('Alice keeps bees');

  const local = await save(engine, ctx, text('Third text.', table(world(FACTS[0]!), world('Alice sails')), table(world(FACTS[1]!))));
  expect(local.purged_rows_left_out.fact_rows).toEqual([1]);
}, { databaseUrl: PG }), 180_000);
