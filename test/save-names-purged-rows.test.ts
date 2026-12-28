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
import { FACTS_FENCE_BEGIN as FB, FACTS_FENCE_END as FE } from '../src/core/facts-fence.ts';
import { operationsByName } from '../src/core/operations.ts';
import { TAKES_FENCE_BEGIN as TB, TAKES_FENCE_END as TE } from '../src/core/takes-fence.ts';
import { managedBrain } from './helpers/managed-brain.ts';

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
      expect(said).toMatchObject({ fact_rows: [1, 2], fix: { argv: ['gbrain', 'pages', 'unpurge', slug, '--source', 'default'], actor: 'user' } });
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
