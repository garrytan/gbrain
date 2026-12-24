import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { emptyHome } from './helpers/with-env.ts';

let home: string;
const cli = (...args: string[]) => runCli([...args, '--json'], {
  home, cwd: home,
  env: { GBRAIN_DISABLE_UPDATE_CHECK: '1', GBRAIN_NO_BANNER: '1', GBRAIN_BACKUP_CHECK: '0' },
});

async function success(...args: string[]) {
  const result = await cli(...args);
  expect(result.exitCode, result.stderr || result.stdout).toBe(0);
  return JSON.parse(result.stdout);
}

async function refused(word: string, ...args: string[]) {
  const result = await cli(...args);
  expect(result.exitCode).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({
    code: 'invalid_params', message: expect.stringContaining(`'${word}'`), suggestion: expect.stringContaining('quotes'),
  });
}

beforeAll(async () => {
  home = emptyHome();
  const dir = join(home, '.gbrain');
  mkdirSync(dir);
  const database_path = join(dir, 'pglite');
  const brain = await connectTemplateBrain(database_path);
  await brain.disconnect();
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ engine: 'pglite', database_path, embedding_model: 'none' }));
}, 120_000);
afterAll(() => rmSync(home, { recursive: true, force: true }));

test('correct refuses a split flag value before changing either the fact or the rule', async () => {
  const original = 'The review happens on Monday.';
  const rule = 'Schedule the review on Friday.';
  const { id } = await success('remember', original, '--provenance', 'test fixture');
  const target = ['--fact-id', String(id), '--corrected-fact'];
  await refused('Friday', 'correct', rule, ...target, 'Every', 'Friday', '--scope', 'me');
  await refused('note', 'correct', '--provenance', 'review', 'note', rule);
  await refused('day', 'correct', rule, '--question', 'Which', 'day');
  await refused('Friday', 'correct', 'Review', '--scope', 'me', 'Friday');
  expect((await success('rules', 'list')).rules).toEqual([]);
  expect((await success('trust', 'explain', `f${id}`)).items[0].text).toBe(original);

  const replacement = 'Every Friday';
  const { effect } = await success('correct', ...rule.split(' '), ...target, replacement, '--scope', 'me');
  expect((await success('trust', 'explain', `f${effect.new_fact_id}`)).items[0].text).toBe(replacement);
  expect((await success('rules', 'list')).rules).toMatchObject([{ rule }]);
}, 120_000);

test('ledger add refuses a split summary or counterparty before logging the action', async () => {
  const spend = ['ledger', 'add', 'spend', '--spent', '12', '--currency', 'USD', '--estimated', '--summary'];
  await refused('beans', ...spend, 'Coffee', 'beans');
  await refused('-', ...spend, 'Coffee', '-', 'beans');
  await refused('market', ...spend, 'Coffee beans', '--counterparty', 'Local', 'market');
  expect((await success('ledger', 'entries')).entries).toEqual([]);
  await success(...spend, 'Coffee beans', '--counterparty', 'Local market');
  expect((await success('ledger', 'entries')).entries).toMatchObject([{ summary: 'Coffee beans', counterparty: 'Local market' }]);
}, 120_000);

test('household add refuses a split title and accepts an amount with a separate currency', async () => {
  const add = ['household', 'add', 'bill', '--amount', '12', 'USD', '--recurs', 'monthly', '--due', '2027-01-03', '--title'];
  await refused('and', ...add, 'Water', 'and', 'power');
  expect((await success('household', 'list')).items).not.toContainEqual(expect.objectContaining({ title: 'Water' }));
  await success(...add, 'Water and power');
  expect((await success('household', 'list')).items).toContainEqual(expect.objectContaining({ title: 'Water and power' }));
}, 120_000);

test('household mark refuses a split note before appending the event', async () => {
  const { slug } = await success('household', 'add', 'supply', '--title', 'Coffee beans', '--cadence', '14d', '--last-done', '2026-12-01');
  const mark = ['household', 'mark', slug, 'bought', '--note'];
  await refused('bags', ...mark, 'two', 'bags');
  expect((await success('get', slug)).timeline).not.toContain('bought:');
  await success(...mark, 'two bags');
  expect((await success('get', slug)).timeline).toContain('bought: two bags');
}, 120_000);

test('questions pin refuses a split question before creating a pin', async () => {
  const question = 'When is the review?';
  await refused('is', 'questions', 'pin', ...question.split(' '), '--defer');
  expect((await success('questions', 'list')).questions).toEqual([]);
  const pinned = await cli('questions', 'pin', question, '--defer');
  expect(JSON.parse(pinned.stdout).created).toBe(true);
  expect((await success('questions', 'list')).questions).toMatchObject([{ question }]);
}, 120_000);
